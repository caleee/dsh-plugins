// Round 3: adversarial portability, filesystem safety, credential sequencing,
// stale LAN state and recovery from transient host failures.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import dgram from 'node:dgram'
import net from 'node:net'
import * as lib from '../lib.js'
import { tempHome, writeAt, makeCreds, setup, ok, failCode } from './helpers.mjs'

const buf = (text) => Buffer.from(text)

function bundleWith(files, { namespace = 'round3-ws', credentials, passphrase } = {}) {
  const map = {}
  for (const [rel, content] of Object.entries(files)) {
    map[rel] = { data: Buffer.from(content), mtime: 1000 }
  }
  return lib.buildBundle({
    namespace, deviceId: 'round3-device', files: map,
    credentials: credentials ?? null, passphrase: passphrase ?? null,
  })
}

/** Craft a bundle without buildBundle's own portability checks. */
function craftBundle(files, mutateManifest) {
  const entries = {}
  for (const [rel, content] of Object.entries(files)) entries[rel] = Buffer.from(content)
  const meta = lib.filesMeta(entries)
  const manifest = {
    format: lib.FORMAT, namespace: 'crafted-ws', deviceId: 'crafter', rev: '', parentRev: null,
    createdAt: 1, files: meta,
  }
  if (mutateManifest) mutateManifest(manifest)
  manifest.rev = lib.computeRev(manifest.namespace, manifest.files, manifest.credentials?.sha256 ?? '')
  const payload = {}
  for (const [rel, content] of Object.entries(entries)) payload[rel] = content.toString('base64')
  return { manifest, encrypted: false, files: payload }
}

function trySymlink(t, target, path, type) {
  try {
    symlinkSync(target, path, type)
    return true
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      t.skip('creating symlinks is not permitted on this host')
      return false
    }
    throw error
  }
}

test('lib: portable path validation rejects Windows-illegal and ambiguous names', () => {
  for (const rel of [
    'skills/CON', 'skills/con.txt', 'skills/NUL', 'skills/COM1', 'skills/LPT9',
    'skills/dot.', 'skills/space ', 'skills/colon:name', 'skills/a?b', 'skills/__proto__',
    `skills/${'a'.repeat(256)}`,
  ]) {
    assert.throws(() => lib.assertSafeRelPath(rel), (error) => error.code === 'unsafe-path', rel)
  }
  for (const rel of [
    'skills/.hidden/SKILL.md', 'skills/console/SKILL.md', 'skills/带 空格/说明 中文.md',
    'profiles/desktop/package.json',
  ]) {
    assert.equal(lib.assertSafeRelPath(rel), rel)
  }
  assert.throws(() => lib.normalizeProfiles(['CON']), (error) => error.code === 'invalid-profile')
  assert.deepEqual(lib.normalizeProfiles(['.hidden', 'desktop', 'ok.name-1']), ['.hidden', 'desktop', 'ok.name-1'])
})

test('lib: bundle-oriented portability checks reject collisions before and after decoding', () => {
  const notColliding = { 'skills/Foo/a.txt': 'a', 'skills/bar.txt': 'b' }
  assert.deepEqual(lib.assertPortableTree(Object.keys(notColliding)), Object.keys(notColliding))
  assert.throws(
    () => lib.buildBundle({
      namespace: 'w', deviceId: 'd',
      files: { 'skills/A.txt': { data: buf('a') }, 'skills/a.txt': { data: buf('b') } },
    }),
    (error) => error.code === 'path-collision',
  )
  for (const paths of [
    ['skills/A.txt', 'skills/a.txt'],
    ['skills/é.txt', 'skills/e\u0301.txt'],
    ['skills/Foo/a.txt', 'skills/foo/b.txt'],
    ['skills/foo', 'skills/foo/bar.txt'],
  ]) {
    assert.throws(() => lib.assertPortableTree(paths), (error) => error.code === 'path-collision')
  }

  const collided = craftBundle({ 'skills/A.txt': 'a', 'skills/a.txt': 'b' })
  assert.throws(
    () => lib.parseBundle(lib.encodeBundle(collided)),
    (error) => error.code === 'path-collision',
  )

  const nonCanonical = craftBundle({ 'skills/a.txt': 'a' })
  assert.equal(nonCanonical.files['skills/a.txt'], 'YQ==')
  nonCanonical.files['skills/a.txt'] = 'YR=='
  assert.throws(
    () => lib.parseBundle(lib.encodeBundle(nonCanonical)),
    (error) => error.code === 'invalid-bundle',
  )

  const hostileMtime = craftBundle({ 'skills/a.txt': 'a' }, (manifest) => {
    manifest.files['skills/a.txt'].mtime = 1e300
  })
  const parsed = lib.parseBundle(lib.encodeBundle(hostileMtime))
  assert.equal(parsed.files['skills/a.txt'].mtime, 0)
})

test('index: a symlinked settings file is never read or followed during import', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-symlinkfile-')
  const outside = tempHome(t, 'dsh-sync-r3-outside-')
  const outsideFile = join(outside, 'secret.txt')
  writeFileSync(outsideFile, 'original-outside')
  const h = setup({ home })
  t.after(() => h.dispose())
  if (!trySymlink(t, outsideFile, join(home, 'settings.yaml'), 'file')) return

  const bundle = bundleWith({ 'settings.yaml': 'remote-settings' })
  await failCode(
    h.service.importBundle({ contentBase64: bundle.toString('base64'), mode: 'merge' }),
    'unsafe-path',
  )
  assert.equal(readFileSync(outsideFile, 'utf8'), 'original-outside')
  assert.equal(lstatSync(join(home, 'settings.yaml')).isSymbolicLink(), true)
  const status = ok(await h.service.status())
  assert.equal(status.base[status.namespace]?.rev ?? null, null)
})

test('index: a symlinked skills directory is ignored by scanning and cannot be written through', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-symlinkdir-')
  const outside = tempHome(t, 'dsh-sync-r3-symlinkouts-')
  writeAt(outside, 'secret.txt', 'outside-secret', 1000)
  const h = setup({ home })
  t.after(() => h.dispose())
  if (!trySymlink(t, outside, join(home, 'skills'), 'dir')) return

  // Export must not leak files reachable only by following the symlink.
  const exported = ok(await h.service.exportBundle({ dir: 'out' }))
  const exportedBundle = lib.parseBundle(readFileSync(exported.file))
  assert.deepEqual(Object.keys(exportedBundle.files), [])

  const bundle = bundleWith({ 'skills/link/SKILL.md': 'evil' })
  await failCode(
    h.service.importBundle({ contentBase64: bundle.toString('base64'), mode: 'merge' }),
    'unsafe-path',
  )
  assert.equal(existsSync(join(outside, 'link')), false)
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'outside-secret')
  const status = ok(await h.service.status())
  assert.equal(status.base[status.namespace]?.rev ?? null, null)
})

test('index: symlinked profile parents are ignored rather than traversed', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-symlinkprofile-')
  const outside = tempHome(t, 'dsh-sync-r3-symlinkprofile-out-')
  writeAt(outside, 'package.json', '{"name":"outside"}', 1000)
  mkdirSync(join(home, 'profiles'), { recursive: true })
  const h = setup({ home })
  t.after(() => h.dispose())
  if (!trySymlink(t, outside, join(home, 'profiles', 'desktop'), 'dir')) return

  const exported = ok(await h.service.exportBundle({ dir: 'out' }))
  const exportedBundle = lib.parseBundle(readFileSync(exported.file))
  assert.equal(Object.prototype.hasOwnProperty.call(exportedBundle.files, 'profiles/desktop/package.json'), false)
})

test('index: same merge switches file <-> directory only when the merge deletes the old shape', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-switch-')
  const h = setup({ home })
  t.after(() => h.dispose())

  let res = ok(await h.service.importBundle({
    contentBase64: bundleWith({ 'skills/foo': 'as-file' }).toString('base64'), mode: 'overwrite',
  }))
  assert.equal(res.status, 'applied')
  assert.equal(readFileSync(join(home, 'skills/foo'), 'utf8'), 'as-file')

  res = ok(await h.service.importBundle({
    contentBase64: bundleWith({ 'skills/foo/bar/SKILL.md': 'as-dir' }).toString('base64'), mode: 'overwrite',
  }))
  assert.equal(res.status, 'applied')
  assert.equal(readFileSync(join(home, 'skills/foo/bar/SKILL.md'), 'utf8'), 'as-dir')
  assert.equal(lstatSync(join(home, 'skills/foo')).isDirectory(), true)

  res = ok(await h.service.importBundle({
    contentBase64: bundleWith({ 'skills/foo': 'file-again' }).toString('base64'), mode: 'overwrite',
  }))
  assert.equal(res.status, 'applied')
  assert.equal(readFileSync(join(home, 'skills/foo'), 'utf8'), 'file-again')
  assert.equal(lstatSync(join(home, 'skills/foo')).isFile(), true)
})

test('index: case-only collisions fail cleanly without touching local files or base', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-case-')
  writeAt(home, 'skills/Local/SKILL.md', 'local-skill', 1000)
  const h = setup({ home })
  t.after(() => h.dispose())

  await failCode(
    h.service.importBundle({
      contentBase64: bundleWith({ 'skills/local/SKILL.md': 'remote-skill' }).toString('base64'),
      mode: 'merge',
    }),
    'path-collision',
  )
  assert.equal(readFileSync(join(home, 'skills/Local/SKILL.md'), 'utf8'), 'local-skill')
  assert.deepEqual(readdirSync(join(home, 'skills')), ['Local'])
  const status = ok(await h.service.status())
  assert.equal(status.base[status.namespace]?.rev ?? null, null)
})

test('index: an unmanaged directory blocks a file replacement with zero partial writes', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-occupied-')
  writeAt(home, 'skills/foo/node_modules/pkg/index.js', 'module.exports = 1', 1000)
  const h = setup({ home })
  t.after(() => h.dispose())

  await failCode(
    h.service.importBundle({
      contentBase64: bundleWith({ 'AGENTS.md': 'new-agents', 'skills/foo': 'wants-to-be-file' }).toString('base64'),
      mode: 'merge',
    }),
    'path-collision',
  )
  assert.equal(existsSync(join(home, 'AGENTS.md')), false)
  assert.equal(readFileSync(join(home, 'skills/foo/node_modules/pkg/index.js'), 'utf8'), 'module.exports = 1')
  assert.equal(lstatSync(join(home, 'skills/foo')).isDirectory(), true)
  const status = ok(await h.service.status())
  assert.equal(status.base[status.namespace]?.rev ?? null, null)
})

test('index: pending credentials survive failed imports and lock clears them', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-creds-')
  const credentials = makeCreds()
  const h = setup({
    home, creds: credentials,
    config: { credentialsEnabled: true, credentialRefs: ['REF_A', 'REF_B'], credentialRecords: [] },
  })
  t.after(() => h.dispose())

  // Import with credentials only queues them; an explicit apply writes them.
  const first = bundleWith(
    { 'AGENTS.md': 'first' },
    { credentials: { refs: { REF_A: 'first-secret' }, records: [] }, passphrase: 'pw' },
  )
  const r1 = ok(await h.service.importBundle({
    contentBase64: first.toString('base64'), mode: 'overwrite', passphrase: 'pw',
  }))
  assert.equal(r1.status, 'applied')
  assert.equal(r1.credentialsPending, true)
  assert.deepEqual(ok(await h.service.status()).pendingCredentials, { refs: 1, records: 0 })
  assert.equal(credentials.refs.has('REF_A'), false)
  ok(await h.service.applyPendingCredentials({}))
  assert.equal(credentials.refs.get('REF_A'), 'first-secret')
  assert.equal(ok(await h.service.status()).pendingCredentials, null)

  // A successful import with applyCredentials writes and clears pending.
  const second = bundleWith(
    { 'AGENTS.md': 'remote-auto' },
    { credentials: { refs: { REF_A: 'auto-secret', REF_B: 'auto-secret' }, records: [] }, passphrase: 'pw' },
  )
  const r2 = ok(await h.service.importBundle({
    contentBase64: second.toString('base64'), mode: 'merge', passphrase: 'pw', applyCredentials: true,
  }))
  assert.equal(r2.status, 'applied')
  assert.equal(r2.credentialsPending, false)
  assert.equal(credentials.refs.get('REF_A'), 'first-secret')
  assert.equal(credentials.refs.get('REF_B'), 'auto-secret')
  assert.equal(r2.credentials.refs.skipped.some((item) => item.ref === 'REF_A' && item.reason === 'exists'), true)
  assert.equal(r2.credentials.refs.written.includes('REF_B'), true)
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), 'remote-auto')
  assert.equal(ok(await h.service.status()).pendingCredentials, null)

  // A failed import must not alter the previous pending state or files.
  writeAt(home, 'skills/foo/node_modules/x.js', '1', 1000)
  const blocked = bundleWith(
    { 'skills/foo': 'file' },
    { credentials: { refs: { REF_A: 'blocked-secret', REF_B: 'blocked-secret' }, records: [] }, passphrase: 'pw' },
  )
  await failCode(h.service.importBundle({
    contentBase64: blocked.toString('base64'), mode: 'merge', passphrase: 'pw', applyCredentials: true, overwrite: true,
  }), 'path-collision')
  assert.equal(credentials.refs.get('REF_A'), 'first-secret')
  assert.equal(credentials.refs.get('REF_B'), 'auto-secret')
  assert.equal(ok(await h.service.status()).pendingCredentials, null)
  assert.equal(existsSync(join(home, 'skills/foo/x.js')), false)
  assert.equal(readFileSync(join(home, 'skills/foo/node_modules/x.js'), 'utf8'), '1')

  // A conflicted import keeps local files, does not apply credentials, and
  // updates the pending credentials only after the conflict is recorded.
  writeAt(home, 'AGENTS.md', 'local-edit', 2000)
  const conflict = bundleWith(
    { 'AGENTS.md': 'remote-edit' },
    { credentials: { refs: { REF_A: 'conflict-secret' }, records: [] }, passphrase: 'pw' },
  )
  const rc = ok(await h.service.importBundle({
    contentBase64: conflict.toString('base64'), mode: 'merge', passphrase: 'pw', applyCredentials: true, overwrite: true,
  }))
  assert.equal(rc.status, 'conflicts')
  assert.equal(rc.credentialsPending, true)
  assert.equal(rc.credentials, undefined)
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), 'local-edit')
  assert.equal(credentials.refs.get('REF_A'), 'first-secret')
  assert.deepEqual(ok(await h.service.status()).pendingCredentials, { refs: 1, records: 0 })
  ok(await h.service.applyPendingCredentials({ overwrite: true }))
  assert.equal(credentials.refs.get('REF_A'), 'conflict-secret')
  assert.deepEqual(ok(await h.service.status()).pendingCredentials, null)

  // lock() discards any queued credentials.
  ok(await h.service.resolveConflict({ id: rc.conflicts[0].id, choice: 'local' }))
  const lockBundle = bundleWith(
    { 'AGENTS.md': 'locked-out' },
    { credentials: { refs: { REF_A: 'locked-secret' }, records: [] }, passphrase: 'pw' },
  )
  const rl = ok(await h.service.importBundle({
    contentBase64: lockBundle.toString('base64'), mode: 'overwrite', passphrase: 'pw',
  }))
  assert.equal(rl.credentialsPending, true)
  ok(await h.service.lock())
  assert.equal(ok(await h.service.status()).pendingCredentials, null)
  await failCode(h.service.applyPendingCredentials({}), 'no-pending-credentials')
  assert.equal(credentials.refs.get('REF_A'), 'conflict-secret')
})

test('index: LAN host recovers after its initial listen fails due to occupied ports', async (t) => {
  const home = tempHome(t, 'dsh-sync-r3-lanretry-')
  let base = 0
  let blockers = null
  for (let attempt = 0; attempt < 20 && !blockers; attempt += 1) {
    base = 20000 + Math.floor(Math.random() * 30000)
    const sockets = []
    let available = true
    for (let port = base; port < base + 20; port += 1) {
      const socket = net.createServer()
      try {
        await new Promise((resolve, reject) => {
          socket.once('error', reject)
          socket.listen(port, '0.0.0.0', resolve)
        })
        sockets.push(socket)
      } catch {
        available = false
        break
      }
    }
    if (available) blockers = sockets
    else for (const socket of sockets) socket.close()
  }
  assert.ok(blockers, 'unable to reserve 20 consecutive ports')
  let closed = false
  const closeAll = () => new Promise((resolve) => {
    let left = blockers.length
    for (const socket of blockers) {
      const done = () => { left -= 1; if (left === 0) resolve() }
      try { socket.close(done) } catch { done() }
    }
  })
  t.after(async () => { if (!closed) await closeAll() })

  const h = setup({
    home,
    config: { lanEnabled: true, lanPort: base, lanDiscoveryPort: 0, workspaceId: 'r3-lan-retry' },
    lanOptions: { broadcastAddr: '127.0.0.1', announceMs: 600000 },
  })
  t.after(() => h.dispose())

  await failCode(h.service.lanPeers(), 'no-port')
  assert.equal(ok(await h.service.status()).lan.httpPort, null)
  await closeAll()
  closed = true

  const peers = ok(await h.service.lanPeers())
  assert.equal(Array.isArray(peers.peers), true)
  const port = ok(await h.service.status()).lan.httpPort
  assert.ok(port >= base && port < base + 20, `unexpected recovered LAN port ${port}`)
})

test('index: a revoked LAN pairing stops working immediately', async (t) => {
  const root = tempHome(t, 'dsh-sync-r3-revoke-')
  const homeHost = join(root, 'host')
  const homeClient = join(root, 'client')
  const udp = dgram.createSocket('udp4')
  await new Promise((resolve) => udp.bind(0, '127.0.0.1', resolve))
  const discoveryPort = udp.address().port
  udp.close()

  const hostCreds = makeCreds()
  const clientCreds = makeCreds()
  const host = setup({
    home: homeHost, creds: hostCreds,
    lanOptions: { httpPort: 0, discoveryPort, broadcastAddr: '127.0.0.1', announceMs: 600000 },
    config: {
      workspaceId: 'r3-revoke', lanEnabled: true, lanPort: 0, lanDiscoveryPort: discoveryPort, lanName: 'Host-R3',
    },
  })
  const client = setup({
    home: homeClient, creds: clientCreds,
    lanOptions: { discoverTimeoutMs: 800, discoverTargets: ['127.0.0.1'] },
    config: { workspaceId: 'r3-revoke', lanEnabled: false, lanDiscoveryPort: discoveryPort },
  })
  t.after(() => { host.dispose(); client.dispose() })
  writeAt(homeHost, 'AGENTS.md', 'host-rules', 1000)
  writeAt(homeClient, 'AGENTS.md', 'client-rules', 1000)

  const { code } = ok(await host.service.generateLanCode())
  ok(await host.service.lanPeers())
  const peers = ok(await client.service.lanPeers()).peers
  const found = peers.find((peer) => peer.name === 'Host-R3')
  assert.ok(found, `host was not discovered: ${JSON.stringify(peers)}`)
  const paired = ok(await client.service.pairLan({ host: found.host, port: found.port, code }))
  assert.equal(paired.verified, true)
  assert.equal(clientCreds.records.has('dsh-sync/lan-pairing'), true)

  // Simulate logout / credential loss: the next probe must not reuse a
  // previously cached pairing copy.
  clientCreds.records.delete('dsh-sync/lan-pairing')
  const probes = ok(await client.service.probeChannels())
  assert.equal(probes.lan.configured, false)
  assert.equal(probes.lan.error.code, 'lan-not-configured')
  const synced = ok(await client.service.syncNow({ channel: 'lan' }))
  assert.equal(synced.results.length, 1)
  assert.equal(synced.results[0].ok, false)
  assert.equal(synced.results[0].error.code, 'lan-not-configured')
})
