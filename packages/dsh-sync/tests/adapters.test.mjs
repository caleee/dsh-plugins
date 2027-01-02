import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import * as dgram from 'node:dgram'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createGitTransport, createLanClientTransport, createLanTransport, createLocalImportTransport,
  createRunner, createSshTransport, generateLanIdentity, generatePairingCode, isValidPairingCode, normalizePairingCode, shQuote, LAN_CODE_TTL_MS,
} from '../adapters.js'
import { buildBundle, parseBundle, sha256 } from '../lib.js'

test('git transport round-trips through a bare repository and rejects stale pushes', async (t) => {
  const runner = createRunner()
  const version = await runner.run('git', ['--version'])
  if (version.code !== 0) { t.skip('git is not available'); return }
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-git-'))
  const bare = join(root, 'remote.git')
  const init = await runner.run('git', ['init', '--bare', '-q', bare])
  assert.equal(init.code, 0, init.stderr)
  try {
    const make = (namespace = 'w-test') => createGitTransport({ runner, namespace, remoteUrl: bare, branch: 'main', auth: 'none' })
    const a = make()
    assert.deepEqual(await a.probe(), { ok: true })
    const empty = await a.pull()
    assert.equal(empty.ok, true)
    assert.equal(empty.bundle, null)
    assert.equal(empty.expected, null)

    const first = Buffer.from('bundle-one')
    const pushed = await a.push(first, { rev: 'r1', expected: null })
    assert.equal(pushed.ok, true, JSON.stringify(pushed))
    const pulled = await a.pull()
    assert.equal(pulled.ok, true, JSON.stringify(pulled))
    assert.equal(pulled.bundle.toString(), 'bundle-one')
    assert.equal(pulled.expected, sha256(first))

    const second = Buffer.from('bundle-two')
    const pushed2 = await a.push(second, { rev: 'r2', expected: pulled.expected })
    assert.equal(pushed2.ok, true, JSON.stringify(pushed2))
    const stale = await a.push(Buffer.from('bundle-x'), { rev: 'rx', expected: pulled.expected })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'remote-conflict')
    assert.equal((await a.pull()).bundle.toString(), 'bundle-two')

    const other = make('w-other')
    assert.equal((await other.pull()).bundle, null)
    assert.equal((await other.probe()).ok, true)
    const missing = createGitTransport({ runner, namespace: 'w-test', remoteUrl: bare, branch: 'main', auth: 'token', getToken: () => null })
    const noToken = await missing.probe()
    assert.equal(noToken.ok, false)
    assert.equal(noToken.error.code, 'git-token-missing')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('git token auth stays out of argv and uses env-only git config', async () => {
  const calls = []
  const runner = {
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts })
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const git = createGitTransport({
    runner, namespace: 'w-test', remoteUrl: 'https://github.com/example/private.git',
    branch: 'main', auth: 'token', getToken: async () => 's3cr3t-token-value',
  })
  const res = await git.probe()
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(calls.length, 1)
  const { args, opts } = calls[0]
  assert.ok(!args.join(' ').includes('s3cr3t-token-value'))
  assert.ok(!args.join(' ').includes('extraheader'))
  assert.equal(opts.env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(opts.env.GIT_CONFIG_COUNT, '1')
  assert.equal(opts.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader')
  const basic = opts.env.GIT_CONFIG_VALUE_0.split(' ').at(-1)
  assert.ok(Buffer.from(basic, 'base64').toString().includes('s3cr3t-token-value'))
})

test('ssh file transport composes ssh argv and reads/writes the remote bundle', async () => {
  const calls = []
  const state = { bundle: null, rev: null, conflict: false, busy: false }
  const runner = {
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts })
      const script = args[args.length - 1]
      if (script.includes('dsh-sync-ok')) return { code: 0, stdout: 'dsh-sync-ok', stderr: '' }
      if (script.includes("printf 'B %s")) {
        if (!state.bundle) return { code: 0, stdout: Buffer.alloc(0), stderr: '' }
        const rev = Buffer.from(state.rev ?? '')
        const framed = Buffer.concat([
          Buffer.from(`B ${state.bundle.length}\n`), state.bundle,
          Buffer.from(`R ${rev.length}\n`), rev,
        ])
        return { code: 0, stdout: framed, stderr: '' }
      }
      if (script.includes('trap ')) {
        if (state.busy) return { code: 75, stdout: '', stderr: '' }
        if (state.conflict) return { code: 73, stdout: '', stderr: '' }
        state.bundle = Buffer.from(opts.input)
        const match = /printf '%s' '([^']+)'/.exec(script)
        state.rev = match ? match[1] : null
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 1, stdout: '', stderr: 'unexpected command' }
    },
  }
  const ssh = createSshTransport({ runner, namespace: 'w-ssh', target: 'user@host', remoteDir: '~/.dsh-sync', identityFile: '/keys/id', port: 2222 })
  assert.deepEqual(await ssh.probe(), { ok: true })
  assert.equal((await ssh.pull()).bundle, null)
  const pushed = await ssh.push(Buffer.from('ssh-bundle'), { rev: 'rev1', expected: null })
  assert.equal(pushed.ok, true, JSON.stringify(pushed))
  assert.equal(state.bundle.toString(), 'ssh-bundle')
  assert.equal(state.rev, 'rev1')
  const pulled = await ssh.pull()
  assert.equal(pulled.bundle.toString(), 'ssh-bundle')
  assert.equal(pulled.expected, 'rev1')
  const pushCall = calls.find((call) => call.args[call.args.length - 1].includes('trap '))
  assert.equal(pushCall.cmd, 'ssh')
  assert.equal(pushCall.args[0], '-o')
  assert.ok(pushCall.args.includes('BatchMode=yes'))
  assert.ok(pushCall.args.includes('StrictHostKeyChecking=yes'))
  assert.ok(pushCall.args.includes('-i'))
  assert.ok(pushCall.args.includes('/keys/id'))
  assert.ok(pushCall.args.includes('-p'))
  assert.ok(pushCall.args.includes('2222'))
  assert.ok(pushCall.args.includes('user@host'))
  assert.equal(pushCall.opts.input.toString(), 'ssh-bundle')
  assert.ok(pushCall.args.at(-1).includes(`"$HOME"/'.dsh-sync'`))
  state.conflict = true
  const conflict = await ssh.push(Buffer.from('x'), { rev: 'r2', expected: 'rev1' })
  assert.equal(conflict.ok, false)
  assert.equal(conflict.error.code, 'remote-conflict')
  state.conflict = false
  state.busy = true
  const busy = await ssh.push(Buffer.from('x'), { rev: 'r2', expected: 'rev1' })
  assert.equal(busy.ok, false)
  assert.equal(busy.error.code, 'ssh-busy')
  const missing = createSshTransport({ runner, namespace: 'w-ssh', target: '', remoteDir: '~/.dsh-sync' })
  assert.equal((await missing.probe()).ok, false)
  assert.equal(shQuote("a'b"), `'a'\\''b'`)

  // Real gzip stream must arrive byte-for-byte (no appended newline) so the
  // receiving side can parseBundle() the SSH channel's output.
  state.conflict = false
  state.busy = false
  const bundle = buildBundle({
    namespace: 'w-ssh', deviceId: 'dev-ssh',
    files: { 'settings.yaml': { data: Buffer.from('name: ssh-real\n'), mtime: 1700000000000 } },
  })
  const realPush = await ssh.push(bundle, { rev: 'rev-bundle', expected: 'rev1' })
  assert.equal(realPush.ok, true, JSON.stringify(realPush))
  const realPull = await ssh.pull()
  assert.equal(Buffer.compare(realPull.bundle, bundle), 0)
  const parsed = parseBundle(realPull.bundle, null, { namespace: 'w-ssh' })
  assert.equal(parsed.files['settings.yaml'].data.toString(), 'name: ssh-real\n')
})

test('git over SSH uses BatchMode=yes and StrictHostKeyChecking=yes', async () => {
  const calls = []
  const runner = {
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, opts })
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const transport = createGitTransport({
    runner, namespace: 'w-ssh-git', remoteUrl: 'git@github.com:example/private.git', auth: 'ssh',
    identityFile: fileURLToPath(new URL('../package.json', import.meta.url)),
  })
  const res = await transport.probe()
  assert.equal(res.ok, true, JSON.stringify(res))
  const sshEnv = calls[0].opts.env.GIT_SSH_COMMAND
  assert.match(sshEnv, /BatchMode=yes/)
  assert.match(sshEnv, /StrictHostKeyChecking=yes/)
  assert.match(sshEnv, /-i '/)
  const noKey = createGitTransport({
    runner, namespace: 'w-ssh-git', remoteUrl: 'git@github.com:example/private.git', auth: 'ssh',
  })
  await noKey.probe()
  assert.match(calls.at(-1).opts.env.GIT_SSH_COMMAND, /^ssh -o BatchMode=yes -o StrictHostKeyChecking=yes$/)
})

test('pairing codes are 8 characters (XXXX-XXXX) and normalized for entry', () => {
  for (let i = 0; i < 5; i += 1) {
    const code = generatePairingCode()
    assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    assert.equal(isValidPairingCode(code), true)
    assert.equal(normalizePairingCode(code.toLowerCase()), normalizePairingCode(code))
  }
  assert.equal(isValidPairingCode('short'), false)
  assert.equal(isValidPairingCode('ABCD-EFGH-JKLM'), false)
  assert.equal(isValidPairingCode('ABCD-EFGH'), true)
  assert.equal(normalizePairingCode('abcd efgh'), 'ABCDEFGH')
})

test('LAN transport serves bundles over an authenticated encrypted localhost channel', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-sync-lan-'))
  const code = 'TEST-CODE'
  const server = createLanTransport({
    namespace: 'w-lan', deviceId: 'dev-a', name: 'Device A', stateDir,
    httpPort: 0, discoveryPort: 0, broadcastAddr: '127.0.0.1', announceMs: 600000,
    getCode: () => code,
  })
  const bound = await server.start()
  try {
    assert.ok(bound.httpPort > 0)
    assert.ok(bound.discoveryPort > 0)
    const peer = { host: '127.0.0.1', port: bound.httpPort }
    const client = createLanClientTransport({ namespace: 'w-lan', peer, code })
    assert.deepEqual(await client.probe(), { ok: true })
    const empty = await client.pull()
    assert.equal(empty.ok, true, JSON.stringify(empty))
    assert.equal(empty.bundle, null)
    assert.equal(empty.expected, null)

    const bytes = Buffer.from('lan-bundle-body')
    const pushed = await client.push(bytes, { rev: 'revA', expected: null })
    assert.equal(pushed.ok, true, JSON.stringify(pushed))
    assert.equal(server.readLocalRemote().bytes.toString(), 'lan-bundle-body')
    assert.equal(server.readLocalRemote().rev, 'revA')

    const pulled = await client.pull()
    assert.equal(pulled.ok, true, JSON.stringify(pulled))
    assert.equal(pulled.bundle.toString(), 'lan-bundle-body')
    assert.equal(pulled.expected, 'revA')

    const stale = await client.push(Buffer.from('x'), { rev: 'revB', expected: null })
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'remote-conflict')

    const wrong = createLanClientTransport({ namespace: 'w-lan', peer, code: 'WRONG-CDX' })
    const wrongProbe = await wrong.probe()
    assert.equal(wrongProbe.ok, false)
    assert.equal(wrongProbe.error.code, 'bad-pairing-code')

    const otherNamespace = createLanClientTransport({ namespace: 'w-other', peer, code })
    const mismatched = await otherNamespace.pull()
    assert.equal(mismatched.ok, false)
    assert.equal(mismatched.error.code, 'namespace-mismatch')

    // UDP discovery answers a query with the HTTP port.
    const udp = dgram.createSocket('udp4')
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no discovery reply')), 2000)
      udp.once('message', (msg) => { clearTimeout(timer); resolve(JSON.parse(msg.toString('utf8'))) })
      udp.bind(0, () => {
        udp.send(
          JSON.stringify({ t: 'dsh-sync', v: 1, ns: 'w-lan', deviceId: 'dev-b', name: 'Device B', port: 4444, query: true }),
          bound.discoveryPort, '127.0.0.1',
        )
      })
    })
    udp.close()
    assert.equal(reply.t, 'dsh-sync')
    assert.equal(reply.deviceId, 'dev-a')
    assert.equal(reply.port, bound.httpPort)
  } finally {
    await server.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('LAN code expires after 10 minutes and locks after 5 failed attempts', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-sync-lan-lock-'))
  let current = { code: 'ABCD-EFGH', issuedAt: Date.now() - LAN_CODE_TTL_MS - 1000 }
  const server = createLanTransport({
    namespace: 'w-lan-lock', deviceId: 'dev-lock', stateDir,
    httpPort: 0, discoveryPort: 0, broadcastAddr: '127.0.0.1', announceMs: 600000,
    getCode: () => current, codeLockMs: 150,
  })
  const bound = await server.start()
  t.after(async () => { await server.stop(); rmSync(stateDir, { recursive: true, force: true }) })
  const peer = { host: '127.0.0.1', port: bound.httpPort }
  const base = `http://127.0.0.1:${bound.httpPort}`

  const expired = await createLanClientTransport({ namespace: 'w-lan-lock', peer, code: 'ABCD-EFGH' }).probe()
  assert.equal(expired.ok, false)
  assert.equal(expired.error.code, 'pairing-code-expired')

  current = { code: 'ABCD-EFGH', issuedAt: Date.now() }
  async function hello() {
    const kp = generateKeyPairSync('x25519')
    const clientPub = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const clientNonce = randomBytes(16).toString('base64')
    const res = await fetch(`${base}/dsh-sync/v1/hello`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: 1, mode: 'code', clientPub, clientNonce }),
    })
    return { res, data: await res.json(), clientPub, clientNonce }
  }
  for (let i = 0; i < 5; i += 1) {
    const h = await hello()
    assert.equal(h.res.status, 200)
    const bad = await fetch(`${base}/dsh-sync/v1/op`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1, mode: 'code', clientPub: h.clientPub, clientNonce: h.clientNonce,
        hostPub: h.data.hostPub, hostNonce: h.data.hostNonce, op: 'probe',
        sealed: { v: 1, iv: randomBytes(12).toString('base64'), tag: randomBytes(16).toString('base64'), data: Buffer.from('bad').toString('base64') },
      }),
    })
    assert.equal(bad.status, 403)
  }
  const locked = await hello()
  assert.equal(locked.res.status, 429)
  assert.equal(locked.data.error.code, 'pairing-locked')

  current = { code: 'JKLM-NPQR', issuedAt: Date.now() }
  const stillLocked = await hello()
  assert.equal(stillLocked.res.status, 429)
  await new Promise((resolve) => setTimeout(resolve, 220))
  const fresh = await hello()
  assert.equal(fresh.res.status, 200)
})

test('paired LAN client stays paired across host restart and a used code cannot be replayed', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-sync-lan-persist-'))
  const makeServer = (getCode) => createLanTransport({
    namespace: 'w-persist', deviceId: 'host-p', name: 'Host P', stateDir,
    httpPort: 0, discoveryPort: 0, broadcastAddr: '127.0.0.1', announceMs: 600000, getCode,
  })
  let server = makeServer(() => 'PAIR-CODE')
  let bound = await server.start()
  try {
    const identity = generateLanIdentity()
    const peer = { host: '127.0.0.1', port: bound.httpPort }
    const first = createLanClientTransport({
      namespace: 'w-persist', peer, code: 'PAIR-CODE', pair: true, clientKeyPub: identity.clientPub, deviceId: 'client-p',
    })
    assert.deepEqual(await first.probe(), { ok: true })

    const replayed = await createLanClientTransport({ namespace: 'w-persist', peer, code: 'PAIR-CODE' }).probe()
    assert.equal(replayed.ok, false)
    assert.equal(replayed.error.code, 'pairing-code-used')

    await server.stop()
    server = makeServer(() => 'ROTATED1')
    bound = await server.start()
    const peerAfter = { host: '127.0.0.1', port: bound.httpPort }

    // The new Host instance must load the persisted long-term key and the paired client's public key.
    const paired = createLanClientTransport({ namespace: 'w-persist', peer: peerAfter, pairing: identity, deviceId: 'client-p' })
    assert.deepEqual(await paired.probe(), { ok: true })
    const pulled = await paired.pull()
    assert.equal(pulled.ok, true)
    assert.equal(pulled.bundle, null)

    const impostor = createLanClientTransport({
      namespace: 'w-persist', peer: peerAfter, pairing: generateLanIdentity(), deviceId: 'client-p',
    })
    const rejected = await impostor.probe()
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'not-paired')

    const rotated = await createLanClientTransport({ namespace: 'w-persist', peer: peerAfter, code: 'ROTATED1' }).probe()
    assert.deepEqual(rotated, { ok: true })
  } finally {
    await server.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('local import reads a given bundle file', async () => {
  const empty = createLocalImportTransport({ file: '' })
  assert.equal((await empty.pull()).ok, false)
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-sync-import-'))
  const file = join(tmp, 'x.dshsync.gz')
  const transport = createLocalImportTransport({ file })
  assert.equal((await transport.pull()).ok, false)
  const { writeFileSync } = await import('node:fs')
  writeFileSync(file, Buffer.from('abc'))
  assert.deepEqual(await transport.probe(), { ok: true })
  assert.equal((await transport.pull()).bundle.toString(), 'abc')
  rmSync(tmp, { recursive: true, force: true })
})
