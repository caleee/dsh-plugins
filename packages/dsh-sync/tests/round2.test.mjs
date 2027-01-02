// Round 2: functional and protocol boundaries — limits, merge matrix, credential
// allow-lists, encrypted round-trips, import modes, concurrency, timers, UI helpers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import dgram from 'node:dgram'
import net from 'node:net'
import * as lib from '../lib.js'
import { createRunner, createLanTransport, LAN_MAX_PEERS } from '../adapters.js'
import { tempHome, writeAt, makeCreds, setup, memoryAdapter, ok, failCode, sleep } from './helpers.mjs'

let loaded
globalThis.window = { __ModuleLoader__: { load(mod) { loaded = mod } } }
await import('../client.js')
const ReactStub = {
  createElement: (...args) => args,
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
}
const plugin = loaded.factory((id) => {
  if (id === 'react') return ReactStub
  throw new Error(`unexpected require: ${id}`)
})

function fakeMeta(count, bytes = 1) {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`skills/f${i}.txt`, { sha256: 'a'.repeat(64), bytes, mtime: 1 }]))
}

test('lib: hard limits at exact boundaries and merge matrix', () => {
  assert.equal(lib.assertLimits(fakeMeta(1000)), 1000)
  assert.throws(() => lib.assertLimits(fakeMeta(1001)), (e) => e.code === 'too-many-files')
  assert.equal(lib.assertLimits({ 'skills/big': { sha256: 'x', bytes: lib.MAX_FILE_BYTES, mtime: 1 } }), lib.MAX_FILE_BYTES)
  assert.throws(() => lib.assertLimits({ 'skills/big': { sha256: 'x', bytes: lib.MAX_FILE_BYTES + 1, mtime: 1 } }), (e) => e.code === 'file-too-large')
  assert.equal(lib.assertLimits(fakeMeta(8, lib.MAX_FILE_BYTES)), lib.MAX_TOTAL_BYTES)
  const over = { ...fakeMeta(8, lib.MAX_FILE_BYTES), 'skills/one-more': { sha256: 'x', bytes: 1, mtime: 1 } }
  assert.throws(() => lib.assertLimits(over), (e) => e.code === 'bundle-too-large')

  const b = Buffer.from('base'), x = Buffer.from('local'), y = Buffer.from('remote')
  let r = lib.mergeFile({ base: b, local: null, remote: null })
  assert.equal(r.status, 'unchanged'); assert.equal(r.content, null)
  r = lib.mergeFile({ base: b, local: null, remote: y, mtimeLocal: 100, mtimeRemote: 200 })
  assert.equal(r.status, 'conflict'); assert.equal(r.recommended, 'remote')
  r = lib.mergeFile({ base: b, local: x, remote: null, mtimeLocal: 300, mtimeRemote: 200 })
  assert.equal(r.status, 'conflict'); assert.equal(r.recommended, 'local')
  r = lib.mergeFile({ base: null, local: x, remote: Buffer.from('local') })
  assert.equal(r.status, 'unchanged')
  r = lib.mergeFile({ base: null, local: x, remote: Buffer.from('other'), mtimeLocal: 500, mtimeRemote: 500 })
  assert.equal(r.status, 'conflict'); assert.equal(r.recommended, 'local')
  r = lib.mergeFile({ base: b, local: null, remote: b })
  assert.equal(r.status, 'local'); assert.equal(r.content, null)
  r = lib.mergeFile({ base: b, local: b, remote: null })
  assert.equal(r.status, 'remote'); assert.equal(r.content, null)
  r = lib.mergeFile({ base: b, local: b, remote: y, mtimeRemote: 200 })
  assert.equal(r.status, 'remote'); assert.equal(r.content, y)

  const { merged, conflicts, summary } = lib.mergeTrees({
    base: { 'settings.yaml': { data: b, mtime: 1 } },
    local: { 'settings.yaml': { data: x, mtime: 2 }, 'skills/a/SKILL.md': { data: Buffer.from('a'), mtime: 2 } },
    remote: { 'settings.yaml': { data: y, mtime: 3 }, 'AGENTS.md': { data: Buffer.from('ag'), mtime: 3 } },
  })
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].path, 'settings.yaml')
  assert.equal(conflicts[0].recommended, 'remote')
  assert.equal(merged['skills/a/SKILL.md'].data.toString(), 'a')
  assert.equal(merged['AGENTS.md'].data.toString(), 'ag')
  assert.deepEqual(summary, { unchanged: 0, local: 1, remote: 1, conflict: 1 })
  assert.equal(lib.computeRev('a', { 'x': { sha256: 'a'.repeat(64), bytes: 1, mtime: 1 } }) !== lib.computeRev('b', { 'x': { sha256: 'a'.repeat(64), bytes: 1, mtime: 1 } }), true)
})

test('lib: secret scanning and credential deny-list precision', () => {
  const files = {
    'settings.yaml': { data: Buffer.from('Authorization: Bearer abcdefghijklmnopqrstu\napi_key: sk-1234567890abcdef\n-----BEGIN OPENSSH PRIVATE KEY-----\napi-key: abcdefghijklmnop\ntoken: $MY_TOKEN\npassword: <redacted>\napi_key: "{{SECRET_demo}}"\n') },
    'plain.yaml': { data: Buffer.from('name: demo\napi_key: null\ntoken: true\n') },
  }
  const kinds = lib.scanSecrets(files).filter((f) => f.path === 'settings.yaml').map((f) => f.kind)
  assert.ok(kinds.includes('private-key'))
  assert.ok(kinds.includes('bearer-token'))
  assert.ok(kinds.includes('credential-assignment'))
  assert.ok(kinds.includes('api-key-header'))
  assert.deepEqual(lib.scanSecrets({ 'plain.yaml': files['plain.yaml'] }), [])

  const sanitized = lib.sanitizeCredentials({
    refs: { MAGPIE_GATEWAY_KEY: 'v', DSH_SYNC_KEY: 'x', 'dsh-sync/private': 'y', GITHUB_TOKEN: 't', EMPTY: undefined, DENIED_EMPTY: '' },
    records: [
      { key: 'llm-pi-ai/api-key', record: { value: 'k' } },
      { key: 'dsh-sync/git-token-https', record: { token: 't' } },
      { key: 'ds-harness-remote/server', record: {} },
      { key: 'host-authentication-token/host-1', record: {} },
      { key: 'client-connection/browser-session', record: {} },
      { key: 'client-remote-connection/browser-session', record: {} },
      { key: 'acme/device-credentials-1', record: {} },
      { key: 'acme/browser-session', record: {} },
      { key: 'acme/device.json', record: {} },
      { key: 'acme/device.key', record: {} },
      { key: 'noslash', record: {} },
      { key: 'llm-pi-ai/other', record: null },
    ],
  })
  assert.deepEqual(Object.keys(sanitized.refs), ['MAGPIE_GATEWAY_KEY', 'GITHUB_TOKEN'])
  assert.deepEqual(sanitized.records, [{ key: 'llm-pi-ai/api-key', record: { value: 'k' } }])
  assert.deepEqual(sanitized.skipped.refs, ['DSH_SYNC_KEY', 'dsh-sync/private'])
  assert.equal(sanitized.skipped.records.length, 10)
  assert.equal(lib.isDeniedRef('DSH_SYNC_TOKEN'), true)
  assert.equal(lib.isDeniedRef('dsh-sync/anything'), true)
  assert.equal(lib.isDeniedRef(''), true)
  assert.equal(lib.isDeniedRef('GITHUB_TOKEN'), false)
})

test('lib: malformed structures, decompression bombs and oversized credentials are rejected', () => {
  const arrayManifest = lib.encodeBundle({
    manifest: { format: lib.FORMAT, namespace: 'w-test', deviceId: 'd', rev: 'x', files: [] },
    encrypted: false, files: {},
  })
  assert.throws(() => lib.parseBundle(arrayManifest), (e) => e.code === 'invalid-manifest')

  const bomb = gzipSync(Buffer.alloc(lib.MAX_BUNDLE_JSON_BYTES + 1024, 0x20))
  assert.throws(() => lib.decodeBundle(bomb), (e) => e.code === 'bundle-too-large')

  const huge = 'x'.repeat(lib.MAX_CREDENTIALS_BYTES + 1)
  assert.throws(
    () => lib.buildBundle({ namespace: 'w-creds', deviceId: 'd', files: {}, credentials: { refs: { BIG: huge } }, passphrase: 'pw' }),
    (e) => e.code === 'credentials-too-large',
  )

  const ns = 'w-creds'
  const creds = { refs: { BIG: huge }, records: [] }
  const digest = lib.credentialsDigest(creds)
  const files = {}
  const rev = lib.computeRev(ns, files, digest)
  const envelope = lib.encryptBuffer(Buffer.from(JSON.stringify(creds), 'utf8'), 'pw', `${lib.FORMAT}|credentials|${ns}|${rev}`)
  const bundle = lib.encodeBundle({
    manifest: {
      format: lib.FORMAT, namespace: ns, deviceId: 'd', rev, parentRev: null, createdAt: 1, files,
      credentials: { sha256: digest, refs: 1, records: 0, encrypted: true },
    },
    encrypted: false, files: {}, credentials: envelope,
  })
  assert.throws(() => lib.parseBundle(bundle, 'pw'), (e) => e.code === 'credentials-too-large')
})

test('client: formatChannel shows string lastError and profile filter matches Host charset', () => {
  const { formatChannel, draftToFields, draftFromSnapshot } = plugin.__internal
  assert.equal(formatChannel('git', null), 'git')
  assert.match(formatChannel('git', { lastError: 'authentication failed' }), /authentication failed/)
  assert.match(formatChannel('git', { lastError: { code: 'git-push-failed' } }), /!git-push-failed/)
  assert.doesNotMatch(formatChannel('git', { lastError: 'auth failed' }), /undefined/)
  const draft = draftFromSnapshot({ profiles: ['desktop'] })
  const fields = draftToFields({
    ...draft,
    profiles: 'desktop, has space, 中文, bad/slash, ok.name-1, .., .hidden',
  })
  assert.deepEqual(fields.profiles, ['desktop', 'ok.name-1', '.hidden'])
})

test('index: importBundle rejects applyCredentials before mutating files when credentials are disabled', async (t) => {
  const sourceHome = tempHome(t, 'dsh-sync-src-')
  const targetHome = tempHome(t, 'dsh-sync-dst-')
  writeAt(sourceHome, 'settings.yaml', 'remote-settings', 1000)
  writeAt(sourceHome, 'profiles/desktop/package.json', '{"name":"remote"}', 1000)
  const source = setup({
    home: sourceHome,
    config: { credentialsEnabled: true, credentialRefs: ['MAGPIE_GATEWAY_KEY'] },
    creds: makeCreds({ refs: { MAGPIE_GATEWAY_KEY: 'gw-secret' } }),
  })
  t.after(() => source.dispose())
  ok(await source.service.unlock({ passphrase: 'pw' }))
  const exported = ok(await source.service.exportBundle({ dir: 'out' }))
  assert.equal(exported.credentialsIncluded, true)
  const bytes = readFileSync(exported.file)

  writeAt(targetHome, 'settings.yaml', 'local-settings', 1000)
  writeAt(targetHome, 'profiles/desktop/package.json', '{"name":"local"}', 1000)
  const target = setup({ home: targetHome, config: { profiles: ['desktop'] } })
  t.after(() => target.dispose())
  await failCode(target.service.importBundle({ contentBase64: bytes.toString('base64'), mode: 'overwrite', applyCredentials: true, passphrase: 'pw' }), 'credentials-disabled')
  assert.equal(readFileSync(join(targetHome, 'settings.yaml'), 'utf8'), 'local-settings')
  assert.equal(readFileSync(join(targetHome, 'profiles/desktop/package.json'), 'utf8'), '{"name":"local"}')
  const status = ok(await target.service.status())
  assert.equal(status.pendingCredentials, null)
})

test('index: credentialsEnabled without a credentials service fails export instead of silently dropping secrets', async (t) => {
  const home = tempHome(t, 'dsh-sync-nocreds-')
  writeAt(home, 'settings.yaml', 'plain', 1000)
  const h = setup({ home, creds: null, config: { credentialsEnabled: true, credentialRefs: ['MAGPIE_GATEWAY_KEY'] } })
  t.after(() => h.dispose())
  ok(await h.service.unlock({ passphrase: 'pw' }))
  await failCode(h.service.exportBundle({}), 'credentials-unavailable')
})

test('index: corrupt state.json is backed up before a fresh workspace id is created', async (t) => {
  const home = tempHome(t, 'dsh-sync-state-')
  const stateDir = join(home, 'dsh-sync')
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(stateDir, 'state.json'), '{broken json')
  const h = setup({ home })
  t.after(() => h.dispose())
  const first = ok(await h.service.status())
  assert.match(first.namespace, /^w-[0-9a-f]{16}$/)
  const files = readdirSync(stateDir)
  const backup = files.find((name) => name.startsWith('state.json.corrupt-'))
  assert.ok(backup, `missing backup: ${files.join(', ')}`)
  assert.equal(readFileSync(join(stateDir, backup), 'utf8'), '{broken json')
  const saved = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'))
  assert.equal(typeof saved.workspaceId, 'string')
  const second = ok(await h.service.status())
  assert.equal(second.namespace, first.namespace)
})

test('index: unlock/lock, encrypted export, wrong passphrase and encrypted import round-trip', async (t) => {
  const sourceHome = tempHome(t, 'dsh-sync-enc-src-')
  const targetHome = tempHome(t, 'dsh-sync-enc-dst-')
  writeAt(sourceHome, 'settings.yaml', 'encrypted-settings', 1000)
  const source = setup({ home: sourceHome, config: { encryptConfig: true } })
  t.after(() => source.dispose())
  await failCode(source.service.exportBundle({}), 'passphrase-required')
  ok(await source.service.unlock({ passphrase: 'correct horse' }))
  const exported = ok(await source.service.exportBundle({}))
  assert.equal(exported.encrypted, true)
  assert.equal(exported.credentialsIncluded, false)
  const bytes = readFileSync(exported.file)
  assert.equal(bytes.includes(Buffer.from('encrypted-settings')), false)
  ok(await source.service.lock())
  await failCode(source.service.exportBundle({}), 'passphrase-required')

  writeAt(targetHome, 'settings.yaml', 'target-settings', 1000)
  const target = setup({ home: targetHome })
  t.after(() => target.dispose())
  await failCode(target.service.importBundle({ contentBase64: bytes.toString('base64'), mode: 'overwrite', passphrase: 'wrong' }), 'bad-passphrase')
  assert.equal(readFileSync(join(targetHome, 'settings.yaml'), 'utf8'), 'target-settings')
  const applied = ok(await target.service.importBundle({ contentBase64: bytes.toString('base64'), mode: 'overwrite', passphrase: 'correct horse' }))
  assert.equal(applied.status, 'applied')
  assert.equal(readFileSync(join(targetHome, 'settings.yaml'), 'utf8'), 'encrypted-settings')
})

test('index: import merge preserves local files, conflicts stay non-destructive, overwrite clears extras', async (t) => {
  const home = tempHome(t, 'dsh-sync-imp-')
  writeAt(home, 'settings.yaml', 'local-only', 1000)
  writeAt(home, 'skills/demo/SKILL.md', 'local skill', 1000)
  const h = setup({ home, config: { profiles: ['desktop'] } })
  t.after(() => h.dispose())

  const bundle1 = lib.buildBundle({ namespace: 'w-import', deviceId: 'd', files: { 'AGENTS.md': { data: Buffer.from('remote agents'), mtime: 2000 } } })
  const res1 = ok(await h.service.importBundle({ contentBase64: bundle1.toString('base64'), mode: 'merge' }))
  assert.equal(res1.status, 'applied')
  assert.equal(readFileSync(join(home, 'settings.yaml'), 'utf8'), 'local-only')
  assert.equal(readFileSync(join(home, 'skills/demo/SKILL.md'), 'utf8'), 'local skill')
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), 'remote agents')

  writeAt(home, 'AGENTS.md', 'local agents', 3000)
  const bundle2 = lib.buildBundle({
    namespace: 'w-import', deviceId: 'd',
    files: { 'AGENTS.md': { data: Buffer.from('remote agents 2'), mtime: 4000 } },
  })
  const res2 = ok(await h.service.importBundle({ contentBase64: bundle2.toString('base64'), mode: 'merge' }))
  assert.equal(res2.status, 'conflicts')
  assert.equal(res2.conflicts.length, 1)
  assert.equal(res2.conflicts[0].path, 'AGENTS.md')
  assert.equal(res2.conflicts[0].recommended, 'remote')
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), 'local agents')
  await failCode(h.service.importBundle({ contentBase64: bundle2.toString('base64'), mode: 'merge' }), 'conflicts-pending')
  const resolved = ok(await h.service.resolveConflict({ id: res2.conflicts[0].id, choice: 'remote' }))
  assert.equal(resolved.remaining, 0)
  assert.equal(readFileSync(join(home, 'AGENTS.md'), 'utf8'), 'remote agents 2')
  assert.equal(readFileSync(join(home, 'settings.yaml'), 'utf8'), 'local-only')

  const bundle3 = lib.buildBundle({ namespace: 'w-import', deviceId: 'd', files: { 'settings.yaml': { data: Buffer.from('overwritten'), mtime: 5000 } } })
  const res3 = ok(await h.service.importBundle({ contentBase64: bundle3.toString('base64'), mode: 'overwrite' }))
  assert.equal(res3.status, 'applied')
  assert.equal(readFileSync(join(home, 'settings.yaml'), 'utf8'), 'overwritten')
  assert.equal(existsSync(join(home, 'AGENTS.md')), false)
  assert.equal(existsSync(join(home, 'skills/demo/SKILL.md')), false)

  await failCode(h.service.importBundle({ file: 'missing.dshsync.gz' }), 'import-file-missing')
  await failCode(h.service.importBundle({ contentBase64: 'not base64!' }), 'invalid-input')
})

test('index: concurrent remote calls are serialized; probeChannels reports configuration state', async (t) => {
  const home = tempHome(t, 'dsh-sync-conc-')
  writeAt(home, 'settings.yaml', 'v1', 1000)
  const inner = memoryAdapter()
  let active = 0
  let maxActive = 0
  const adapter = {
    async probe() { return { ok: true } },
    async pull() {
      active += 1
      maxActive = Math.max(maxActive, active)
      await sleep(30)
      const out = await inner.pull()
      active -= 1
      return out
    },
    async push(bytes, opts) { return inner.push(bytes, opts) },
  }
  const h = setup({ home, adapters: { git: adapter } })
  t.after(() => h.dispose())
  const [a, b] = await Promise.all([h.service.syncNow({ channel: 'git' }), h.service.syncNow({ channel: 'git' })])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(maxActive, 1)
  assert.equal(inner.store.pushes, 1)

  const probes = ok(await h.service.probeChannels())
  assert.deepEqual(probes.git, { configured: true, ok: true })
  assert.equal(probes.ssh.configured, false)
  assert.equal(probes.ssh.error.code, 'ssh-disabled')
  assert.equal(probes.lan.configured, false)
  assert.equal(probes.lan.error.code, 'lan-not-configured')
})

test('index: supervisor recreates the auto-sync timer when the interval changes', async (t) => {
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const created = []
  const cleared = new Set()
  globalThis.setInterval = (fn, ms) => {
    const handle = { fn, ms, unref() {} }
    created.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => { cleared.add(handle) }
  t.after(() => {
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
  })
  const home = tempHome(t, 'dsh-sync-timer-')
  const config = { profiles: ['desktop'], autoSync: true, autoSyncIntervalSec: 1 }
  const h = setup({ home, config, background: true })
  try {
    const auto1 = created.find((item) => item.ms === 1000)
    const supervisor = created.find((item) => item.ms === 5000)
    assert.ok(auto1, 'initial auto timer missing')
    assert.ok(supervisor, 'supervisor timer missing')
    h.config.autoSyncIntervalSec = 5
    supervisor.fn()
    assert.equal(cleared.has(auto1), true)
    const auto2 = created.find((item) => item.ms === 5000 && item !== supervisor)
    assert.ok(auto2, 'recreated 5s auto timer missing')
    h.config.autoSync = false
    supervisor.fn()
    assert.equal(cleared.has(auto2), true)
    h.config.autoSync = true
    h.config.autoSyncIntervalSec = 2
    supervisor.fn()
    const auto3 = created.find((item) => item.ms === 2000)
    assert.ok(auto3, 'recreated 2s auto timer missing')
  } finally {
    h.dispose()
  }
})

test('adapters: runner resolves cleanly when the child exits before reading stdin (EPIPE)', async () => {
  const events = []
  const onUncaught = (error) => events.push(error)
  process.on('uncaughtException', onUncaught)
  try {
    const runner = createRunner()
    const res = await runner.run(process.execPath, ['-e', 'process.exit(0)'], {
      input: Buffer.alloc(4 * 1024 * 1024, 65), buffer: true,
    })
    await sleep(80)
    assert.equal(res.code, 0)
    assert.deepEqual(events.map((e) => e.code ?? e.message), [])
  } finally {
    process.off('uncaughtException', onUncaught)
  }
})

test('adapters: LAN discovery ignores invalid device ids and bounds peers with oldest-eviction', async (t) => {
  const home = tempHome(t, 'dsh-sync-lanpeers-')
  const server = createLanTransport({
    namespace: 'lanpeers-ns', deviceId: 'host-1', name: 'Host', stateDir: home,
    httpPort: 0, discoveryPort: 0, broadcastAddr: '127.0.0.1', announceMs: 600000,
  })
  await server.start()
  t.after(() => server.stop())
  const sock = dgram.createSocket('udp4')
  t.after(() => { try { sock.close() } catch { /* closed */ } })
  const port = server.discoveryPort
  const base = { t: 'dsh-sync', v: 1, ns: 'lanpeers-ns' }
  const send = (msg) => new Promise((resolve) => sock.send(Buffer.from(JSON.stringify(msg)), port, '127.0.0.1', resolve))
  await send({ ...base, deviceId: 'x'.repeat(129), name: 'oversized', port: 40000 })
  await send({ ...base, deviceId: '', name: 'empty', port: 40001 })
  await send({ ...base, deviceId: 'host-1', name: 'self', port: 40002 })
  await send({ ...base, deviceId: 'bad-port', name: 'bad', port: 70000 })
  await sleep(80)
  assert.equal(server.listPeers().length, 0)

  const total = LAN_MAX_PEERS + 20
  const idOf = (i) => `peer-${String(i).padStart(4, '0')}`
  for (let i = 0; i < total; i += 1) {
    await send({ ...base, deviceId: idOf(i), name: `P${i}`, port: 41000 + i })
  }
  await sleep(150)
  const listed = server.listPeers()
  assert.equal(listed.length, LAN_MAX_PEERS)
  assert.equal(listed.some((p) => p.deviceId === idOf(0)), false)
  assert.equal(listed.some((p) => p.deviceId === idOf(total - 1)), true)

  const before = listed.map((p) => p.deviceId).sort()
  await send({ ...base, deviceId: idOf(total - 1), name: 'Renamed', port: 42000 })
  await sleep(80)
  const updated = server.listPeers()
  assert.equal(updated.length, LAN_MAX_PEERS)
  assert.deepEqual(updated.map((p) => p.deviceId).sort(), before)
  assert.equal(updated.find((p) => p.deviceId === idOf(total - 1))?.name, 'Renamed')
})

test('adapters: LAN start failure releases partial state so a later start succeeds', async (t) => {
  const home = tempHome(t, 'dsh-sync-lanretry-')
  let base = 0
  let blockers = null
  for (let attempt = 0; attempt < 20 && !blockers; attempt += 1) {
    base = 20000 + Math.floor(Math.random() * 30000)
    const sockets = []
    let ok = true
    for (let p = base; p < base + 20; p += 1) {
      const s = net.createServer()
      try {
        await new Promise((resolve, reject) => { s.once('error', reject); s.listen(p, '0.0.0.0', resolve) })
        sockets.push(s)
      } catch { ok = false; break }
    }
    if (ok) blockers = sockets
    else for (const s of sockets) s.close()
  }
  assert.ok(blockers, 'unable to reserve 20 consecutive ports')
  const held = blockers
  let closed = false
  const closeAll = () => new Promise((resolve) => {
    let left = held.length
    for (const s of held) {
      const done = () => { left -= 1; if (left === 0) resolve() }
      try { s.close(() => { done() }) } catch { done() }
    }
  })
  t.after(async () => { if (!closed) await closeAll() })

  const server = createLanTransport({
    namespace: 'lanretry-ns', deviceId: 'host-retry', stateDir: home,
    httpPort: base, discoveryPort: 0, broadcastAddr: '127.0.0.1', announceMs: 600000,
  })
  await assert.rejects(server.start(), (error) => error?.code === 'no-port')
  assert.equal(server.httpPort, null)
  await closeAll()
  closed = true

  const started = await server.start()
  assert.ok(started.httpPort >= base && started.httpPort < base + 20, `unexpected retry port ${started.httpPort}`)
  assert.ok(started.discoveryPort > 0)
  await server.stop()
})
