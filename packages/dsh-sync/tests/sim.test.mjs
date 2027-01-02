// End-to-end simulation tests: real processes/files where possible (git repo,
// POSIX sh for the SSH scripts, UDP discovery, HTTP pairing, file import).
// These exercise the scenarios from a real Mac↔Windows migration rather than
// in-memory adapter mocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import * as dgram from 'node:dgram'
import { apply, normalizeConfig } from '../index.js'
import {
  LAN_HTTP_BODY_LIMIT, createGitTransport, createRunner, createSshTransport,
} from '../adapters.js'
import { MAX_TOTAL_BYTES, buildBundle } from '../lib.js'

function tempHome(t, prefix = 'dsh-sim-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function writeAt(home, rel, content, mtime) {
  const abs = join(home, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  if (mtime) utimesSync(abs, new Date(mtime), new Date(mtime))
  return abs
}

function makeCreds(seed = {}) {
  const refs = new Map(Object.entries(seed.refs ?? {}))
  const records = new Map(Object.entries(seed.records ?? {}))
  return {
    refs, records,
    async resolve(ref) {
      return refs.has(ref) ? { value: refs.get(ref), source: 'file' } : undefined
    },
    async set(ref, value) { refs.set(ref, value) },
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, fn) {
      const next = await fn(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) { records.delete(key) },
  }
}

function setup({ home, config = {}, creds = makeCreds(), adapters, lanOptions, runner } = {}) {
  mkdirSync(home, { recursive: true })
  const provided = new Map()
  let dispose = null
  const ctx = {
    logger: { warn() {} },
    get(name) {
      if (name === 'credentials') return creds
      return provided.get(name)
    },
    provide(name, value) { provided.set(name, value) },
    effect(fn) { dispose = fn() },
  }
  const { service, api } = apply(ctx, { profiles: ['desktop'], ...config }, {
    homeDir: home, background: false, watchers: false, credentials: creds, adapters, lanOptions, runner,
  })
  return { service, api, ctx, credentials: creds, dispose: () => { dispose?.(); api.dispose() } }
}

function ok(res) {
  assert.equal(res.ok, true, res.error ? `${res.error.code}: ${res.error.message}` : 'expected ok')
  return res.value
}

async function sync(h, channel) {
  const out = ok(await h.service.syncNow({ channel }))
  return out.results[0]
}

test('simulation: real bare Git repo sync, concurrent edit conflict, recommended resolution, push', async (t) => {
  const root = tempHome(t, 'dsh-sim-git-')
  const bare = join(root, 'remote.git')
  mkdirSync(bare)
  execFileSync('git', ['init', '--bare', '-q', bare])

  const homeA = join(root, 'home-a')
  const homeB = join(root, 'home-b')
  const config = {
    workspaceId: 'sim-git', gitEnabled: true, gitRemoteUrl: bare, gitAuth: 'none', gitBranch: 'dsh-sync',
  }
  const a = setup({ home: homeA, config })
  const b = setup({ home: homeB, config })
  t.after(() => { a.dispose(); b.dispose() })

  const t0 = Date.now() - 120000
  writeAt(homeA, 'settings.yaml', 'theme: base\n', t0)
  writeAt(homeA, 'AGENTS.md', '# rules\n', t0)
  writeAt(homeA, 'skills/demo/cache/note.md', 'kept in skills cache\n', t0)
  writeAt(homeA, 'skills/demo/node_modules/x.js', 'skipped\n', t0)
  let r = await sync(a, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'pushed')

  r = await sync(b, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'pulled')
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'theme: base\n')
  assert.equal(readFileSync(join(homeB, 'skills/demo/cache/note.md'), 'utf8'), 'kept in skills cache\n')
  assert.equal(existsSync(join(homeB, 'skills/demo/node_modules/x.js')), false)

  // Both sides edit the same file; A pushes first, B must detect a conflict.
  writeAt(homeA, 'settings.yaml', 'theme: light\n', t0 + 1000)
  r = await sync(a, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'both')
  writeAt(homeB, 'settings.yaml', 'theme: blue\n', t0 + 2000)
  r = await sync(b, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'conflicts')
  assert.equal(r.conflicts.length, 1)
  assert.equal(r.conflicts[0].path, 'settings.yaml')
  assert.equal(r.conflicts[0].recommended, 'local', 'B local mtime is newer')
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'theme: blue\n', 'conflict must not overwrite local')
  const stB = ok(await b.service.status())
  assert.equal(stB.conflicts.length, 1)

  ok(await b.service.resolveConflict({ id: stB.conflicts[0].id, choice: 'recommended' }))
  r = await sync(b, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')
  r = await sync(a, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'pulled')
  assert.equal(readFileSync(join(homeA, 'settings.yaml'), 'utf8'), 'theme: blue\n')

  // Independent file edits merge cleanly (B adds a skill, A adds another skill).
  writeAt(homeB, 'skills/demo/SKILL.md', 'b only\n', t0 + 3000)
  r = await sync(b, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  writeAt(homeA, 'skills/demo/extra.md', 'a only\n', t0 + 3500)
  r = await sync(a, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  r = await sync(b, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(existsSync(join(homeB, 'skills/demo/extra.md')), true)
  assert.equal(readFileSync(join(homeB, 'skills/demo/extra.md'), 'utf8'), 'a only\n')

  // Now both edit the same file; B takes the remote side and pushes nothing.
  writeAt(homeA, 'AGENTS.md', 'a rules\n', t0 + 4000)
  writeAt(homeB, 'AGENTS.md', 'b rules\n', t0 + 4500)
  r = await sync(a, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  r = await sync(b, 'git')
  assert.equal(r.status, 'conflicts')
  assert.equal(r.conflicts.length, 1)
  ok(await b.service.resolveConflict({ id: r.conflicts[0].id, choice: 'remote' }))
  r = await sync(b, 'git')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(readFileSync(join(homeB, 'AGENTS.md'), 'utf8'), 'a rules\n')

  // The remote repository stores only the plugin's namespaced bundle on its own branch.
  const branchFiles = execFileSync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'refs/heads/dsh-sync'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  assert.ok(branchFiles.length >= 1)
  assert.ok(branchFiles.every((p) => /^sync\/w-[0-9a-f]{16}\/bundle\.dshsync\.gz$/.test(p)), branchFiles.join(','))
  assert.equal(branchFiles.some((p) => p.includes('node_modules') || p.includes('sessions')), false)
})

test('simulation: generic SSH channel transfers real gzip bundles through POSIX sh', { skip: process.platform === 'win32' ? 'POSIX sh required' : false }, async (t) => {
  const root = tempHome(t, 'dsh-sim-ssh-')
  const homeA = join(root, 'a')
  const homeB = join(root, 'b')
  const remoteHome = join(root, 'remote-home')
  mkdirSync(remoteHome, { recursive: true })

  const base = createRunner()
  const sshCalls = []
  const runner = {
    run(cmd, args, opts = {}) {
      if (cmd !== 'ssh') return base.run(cmd, args, opts)
      sshCalls.push(args)
      const script = args[args.length - 1]
      // The fake sshd executes the remote script on this machine with HOME
      // pointing at the "remote" account's home.
      return base.run('sh', ['-c', script], {
        ...opts, env: { ...process.env, ...(opts.env ?? {}), HOME: remoteHome },
      })
    },
  }
  const config = {
    workspaceId: 'sim-ssh', sshEnabled: true, sshTarget: 'sync@example-host',
    sshRemoteDir: '~/.dsh-sync', sshIdentityFile: join(root, 'id-ed25519'),
  }
  writeFileSync(join(root, 'id-ed25519'), 'dummy key material')
  const a = setup({ home: homeA, config, runner })
  const b = setup({ home: homeB, config, runner })
  t.after(() => { a.dispose(); b.dispose() })

  const t0 = Date.now() - 120000
  writeAt(homeA, 'settings.yaml', 'theme: base\n', t0)
  writeAt(homeA, 'AGENTS.md', '# rules\n', t0)
  let r = await sync(a, 'ssh')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'pushed')
  const ns = ok(await a.service.status()).namespace
  assert.ok(existsSync(join(remoteHome, '.dsh-sync', 'sync', ns, 'bundle.dshsync.gz')))
  assert.equal(readFileSync(join(remoteHome, '.dsh-sync', 'sync', ns, 'current.rev'), 'utf8').trim().length > 0, true)

  r = await sync(b, 'ssh')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'pulled')
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'theme: base\n')

  writeAt(homeB, 'settings.yaml', 'theme: from-b\n', t0 + 1000)
  r = await sync(b, 'ssh')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'both')
  r = await sync(a, 'ssh')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'pulled')
  assert.equal(readFileSync(join(homeA, 'settings.yaml'), 'utf8'), 'theme: from-b\n')

  // Concurrent edits: A pushes first, B resolves to remote and then edits/pushes.
  writeAt(homeA, 'AGENTS.md', 'a rules\n', t0 + 2000)
  writeAt(homeB, 'AGENTS.md', 'b rules\n', t0 + 3000)
  r = await sync(a, 'ssh')
  assert.equal(r.ok, true, JSON.stringify(r))
  r = await sync(b, 'ssh')
  assert.equal(r.status, 'conflicts')
  assert.equal(r.conflicts[0].recommended, 'local')
  ok(await b.service.resolveConflict({ id: r.conflicts[0].id, choice: 'remote' }))
  r = await sync(b, 'ssh')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(readFileSync(join(homeB, 'AGENTS.md'), 'utf8'), 'a rules\n')
  for (const args of sshCalls) {
    assert.ok(args.includes('BatchMode=yes'))
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    assert.ok(!args.includes('accept-new'))
  }
})

test('simulation: client-only LAN discovery finds host, pairs with one-time code, syncs both directions', async (t) => {
  const root = tempHome(t, 'dsh-sim-lan-')
  const homeHost = join(root, 'host')
  const homeClient = join(root, 'client')
  const udp = dgram.createSocket('udp4')
  await new Promise((resolve) => udp.bind(0, '127.0.0.1', resolve))
  const discoveryPort = udp.address().port
  udp.close()

  const lime = { httpPort: 0, discoveryPort, broadcastAddr: '127.0.0.1', announceMs: 600000 }
  const hostCreds = makeCreds()
  const clientCreds = makeCreds()
  const host = setup({
    home: homeHost, creds: hostCreds, lanOptions: lime,
    config: { workspaceId: 'sim-lan', lanEnabled: true, lanPort: 0, lanDiscoveryPort: discoveryPort, lanName: 'Host-Sim' },
  })
  const client = setup({
    home: homeClient, creds: clientCreds, lanOptions: { discoverTimeoutMs: 800, discoverTargets: ['127.0.0.1'] },
    config: { workspaceId: 'sim-lan', lanEnabled: false, lanDiscoveryPort: discoveryPort },
  })
  t.after(() => { host.dispose(); client.dispose() })

  const t0 = Date.now() - 120000
  for (const home of [homeHost, homeClient]) {
    writeAt(home, 'settings.yaml', 'theme: base\n', t0)
    writeAt(home, 'AGENTS.md', '# rules\n', t0)
  }

  const { code } = ok(await host.service.generateLanCode())
  ok(await host.service.lanPeers())
  const hostStatus = ok(await host.service.status())
  assert.ok(hostStatus.lan.httpPort > 0)

  const clientList = ok(await client.service.lanPeers())
  assert.equal(clientList.peers.length >= 1, true, JSON.stringify(clientList))
  const found = clientList.peers.find((p) => p.name === 'Host-Sim')
  assert.ok(found, 'client-only instance must discover the host over UDP')
  assert.equal(found.host, '127.0.0.1')
  assert.equal(found.port, hostStatus.lan.httpPort)

  const paired = ok(await client.service.pairLan({ host: found.host, port: found.port, code }))
  assert.equal(paired.verified, true)
  assert.equal(hostCreds.records.has('dsh-sync/lan-code'), false, 'one-time code is consumed')
  assert.equal(clientCreds.records.get('dsh-sync/lan-pairing').payload.code, undefined)

  // Client pushes first; host pulls and converges.
  let r = await sync(client, 'lan')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'pushed')
  r = await sync(host, 'lan')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')

  // Host edits and pushes; the client pulls the host's change.
  writeAt(homeHost, 'settings.yaml', 'theme: host\n', t0 + 1000)
  r = await sync(host, 'lan')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'both')
  r = await sync(client, 'lan')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.direction, 'pulled')
  assert.equal(readFileSync(join(homeClient, 'settings.yaml'), 'utf8'), 'theme: host\n')

  // Concurrent edit: client (newer) pushes; host sees conflict with remote recommended.
  writeAt(homeClient, 'settings.yaml', 'theme: client\n', t0 + 3000)
  writeAt(homeHost, 'settings.yaml', 'theme: host-2\n', t0 + 2000)
  r = await sync(client, 'lan')
  assert.equal(r.ok, true, JSON.stringify(r))
  r = await sync(host, 'lan')
  assert.equal(r.status, 'conflicts')
  assert.equal(r.conflicts[0].path, 'settings.yaml')
  assert.equal(r.conflicts[0].recommended, 'remote')
  ok(await host.service.resolveConflict({ id: r.conflicts[0].id, choice: 'recommended' }))
  assert.equal(readFileSync(join(homeHost, 'settings.yaml'), 'utf8'), 'theme: client\n')
  r = await sync(host, 'lan')
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.status, 'synced')
})

test('simulation: export -> base64 import, credential overwrite policy, and hostile bundles', async (t) => {
  const homeA = tempHome(t, 'dsh-sim-exp-a-')
  const homeB = tempHome(t, 'dsh-sim-exp-b-')
  const credsA = makeCreds({
    refs: { SYNC_TEST_KEY: 'new-ref-value' },
    records: { 'llm-pi-ai/sim': { kind: 'grant', payload: { token: 'new-token' } } },
  })
  const a = setup({
    home: homeA, creds: credsA,
    config: {
      workspaceId: 'sim-export', credentialsEnabled: true,
      credentialRefs: ['SYNC_TEST_KEY', 'DSH_SYNC_FORBIDDEN'],
      credentialRecords: ['llm-pi-ai/sim', 'host-authentication-token/device'],
    },
  })
  t.after(() => a.dispose())
  writeAt(homeA, 'settings.yaml', 'theme: exported\n', Date.now() - 60000)
  writeAt(homeA, 'profiles/desktop/package.json', '{"name":"sim"}\n', Date.now() - 60000)
  writeAt(homeA, '.env', 'NOT_SYNCED=1\n')
  ok(await a.service.unlock({ passphrase: 'sim passphrase' }))
  const exported = ok(await a.service.exportBundle())
  const base64 = readFileSync(exported.file).toString('base64').replace(/(.{60})/g, '$1\r\n')

  const credsB = makeCreds({
    refs: { SYNC_TEST_KEY: 'old-ref-value' },
    records: { 'llm-pi-ai/sim': { kind: 'grant', payload: { token: 'old-token' } } },
  })
  const b = setup({
    home: homeB, creds: credsB,
    config: {
      workspaceId: 'sim-export', credentialsEnabled: true,
      credentialRefs: ['SYNC_TEST_KEY'], credentialRecords: ['llm-pi-ai/sim'],
    },
  })
  t.after(() => b.dispose())

  // Whitespace-wrapped base64 from the browser file picker is accepted; merge
  // mode does not silently clobber the existing credential.
  let imported = ok(await b.service.importBundle({
    contentBase64: base64, mode: 'merge', passphrase: 'sim passphrase', applyCredentials: true,
  }))
  assert.equal(imported.status, 'applied')
  assert.equal(imported.credentials.refs.skipped[0].reason, 'exists')
  assert.equal(imported.credentials.records.skipped[0].reason, 'exists')
  assert.equal(credsB.refs.get('SYNC_TEST_KEY'), 'old-ref-value')
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'theme: exported\n')
  assert.equal(existsSync(join(homeB, '.env')), false)

  imported = ok(await b.service.importBundle({
    contentBase64: base64, mode: 'overwrite', passphrase: 'sim passphrase', applyCredentials: true, overwrite: true,
  }))
  assert.deepEqual(imported.credentials.refs.written, ['SYNC_TEST_KEY'])
  assert.deepEqual(imported.credentials.records.written, ['llm-pi-ai/sim'])
  assert.equal(credsB.refs.get('SYNC_TEST_KEY'), 'new-ref-value')
  assert.equal(credsB.records.has('host-authentication-token/device'), false)

  // Malformed base64 must be rejected rather than silently decoded.
  assert.equal((await b.service.importBundle({ contentBase64: 'definitely not base64!!' })).error.code, 'invalid-input')

  // A bundle may only carry allow-listed paths, even when produced elsewhere.
  const evil = buildBundle({
    namespace: 'w-any', deviceId: 'm', files: { 'sessions/steal.jsonl': { data: Buffer.from('{}'), mtime: Date.now() } },
  })
  const evilResult = await b.service.importBundle({ contentBase64: evil.toString('base64') })
  assert.equal(evilResult.ok, false)
  assert.equal(evilResult.error.code, 'path-not-allowed')
})

test('simulation: input hardening (git URL, ssh target, branch, LAN envelope sizing, ports)', async (t) => {
  const root = tempHome(t, 'dsh-sim-hard-')
  const noop = { async run() { throw new Error('must not run') } }
  for (const remoteUrl of ['ext::sh -c id', '-u--upload-pack=sh', 'file:///tmp/x y']) {
    assert.throws(
      () => createGitTransport({ runner: noop, namespace: 'w-hard', remoteUrl, auth: 'none' }),
      (e) => e.code === 'git-remote-invalid', remoteUrl,
    )
  }
  // Bad targets never reach the ssh process.
  for (const target of ['-oProxyCommand=id', 'user@host extra', '']) {
    let called = false
    const ssh = createSshTransport({
      runner: { async run() { called = true; return { code: 0, stdout: '', stderr: '' } } },
      namespace: 'w-hard', target,
    })
    const probe = await ssh.probe()
    assert.equal(probe.ok, false)
    assert.equal(called, false, target)
  }
  // The LAN JSON body limit must fit the worst-case twice-base64 wrapped bundle.
  const worstCaseWire = Math.ceil(Math.ceil(MAX_TOTAL_BYTES * 4 / 3) * 4 / 3) + 64 * 1024
  assert.ok(LAN_HTTP_BODY_LIMIT >= worstCaseWire, `${LAN_HTTP_BODY_LIMIT} < ${worstCaseWire}`)

  // Ports are clamped back to defaults rather than crashing the LAN listener.
  const clamped = normalizeConfig({ profiles: ['desktop'], lanPort: -5, lanDiscoveryPort: 70000 })
  assert.equal(clamped.lanPort, 53821)
  assert.equal(clamped.lanDiscoveryPort, 53822)
  const ephemeral = normalizeConfig({ profiles: ['desktop'], lanPort: 0, lanDiscoveryPort: 0 })
  assert.equal(ephemeral.lanPort, 0)
  assert.equal(ephemeral.lanDiscoveryPort, 0)

  // Push failures are classified by cause: authentication errors are not conflicts.
  const makeRunner = (stderr) => ({
    async run(cmd, args) {
      if (cmd === 'git' && args.includes('push')) return { code: 1, stdout: '', stderr }
      return { code: 0, stdout: '', stderr: '' }
    },
  })
  const authGit = createGitTransport({
    runner: makeRunner('fatal: Authentication failed for https://example.invalid/x.git/\nerror: failed to push some refs to https://example.invalid/x.git/'),
    namespace: 'w-hard', remoteUrl: 'https://example.invalid/x.git', auth: 'none', branch: 'main',
  })
  const authPush = await authGit.push(Buffer.from('x'), { rev: 'r1', expected: null })
  assert.equal(authPush.ok, false)
  assert.equal(authPush.error.code, 'git-push-failed')
  const conflictGit = createGitTransport({
    runner: makeRunner(' ! [rejected] HEAD -> main (fetch first)\nerror: failed to push some refs to https://example.invalid/x.git/'),
    namespace: 'w-hard', remoteUrl: 'https://example.invalid/x.git', auth: 'none', branch: 'main',
  })
  const conflictPush = await conflictGit.push(Buffer.from('x'), { rev: 'r1', expected: null })
  assert.equal(conflictPush.ok, false)
  assert.equal(conflictPush.error.code, 'remote-conflict')
})
