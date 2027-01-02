import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { Config, REMOTE_MARKER, REMOTE_SERVICE, apply, normalizeConfig } from '../index.js'
import { parseBundle } from '../lib.js'

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-'))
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

function setup({ home, config = {}, account = null, creds = makeCreds(), adapters, lanOptions, background = false } = {}) {
  mkdirSync(home, { recursive: true })
  const provided = new Map()
  let dispose = null
  const ctx = {
    logger: { warn() {} },
    deepseekAccount: account,
    get(name) {
      if (name === 'credentials') return creds
      if (name === 'deepseekAccount') return account
      return provided.get(name)
    },
    provide(name, value) { provided.set(name, value) },
    effect(fn) { dispose = fn() },
  }
  const { service, api } = apply(ctx, { profiles: ['desktop'], ...config }, {
    homeDir: home, background, watchers: false, credentials: creds, adapters, lanOptions,
  })
  return { service, api, ctx, credentials: creds, dispose: () => { dispose?.(); api.dispose() } }
}

function memoryAdapter() {
  const store = { bytes: null, rev: null, pushes: 0 }
  return {
    store,
    async probe() { return { ok: true } },
    async pull() { return { ok: true, bundle: store.bytes, expected: store.rev } },
    async push(bytes, { rev, expected } = {}) {
      if ((expected ?? null) !== (store.rev ?? null)) return { ok: false, error: { code: 'remote-conflict', message: 'remote moved' } }
      store.bytes = Buffer.from(bytes)
      store.rev = rev
      store.pushes += 1
      return { ok: true, rev }
    },
  }
}

function ok(res) {
  assert.equal(res.ok, true, res.error ? `${res.error.code}: ${res.error.message}` : 'expected ok')
  return res.value
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('Config schema validates, normalizeConfig sanitizes', () => {
  const cfg = new Config({ gitEnabled: true, profiles: ['desktop'] })
  assert.equal(cfg.gitEnabled.get(), true)
  const normalized = normalizeConfig(cfg)
  assert.equal(normalized.gitEnabled, true)
  assert.deepEqual(normalized.profiles, ['desktop'])
  assert.equal(normalized.autoSyncIntervalSec, 30)
  assert.equal(normalized.sshPort, 22)
  assert.equal(normalized.lanPort, 53821)
  assert.ok(normalized.lanName.length > 0)
  const odd = normalizeConfig({
    profiles: ['desktop', '../x', 'desktop', 'a/b', ''], gitAuth: 'wat',
    credentialRefs: [' A ', 'A', ''], sshPort: 99999,
  })
  assert.deepEqual(odd.profiles, ['desktop'])
  assert.equal(odd.gitAuth, 'auto')
  assert.deepEqual(odd.credentialRefs, ['A'])
  assert.equal(odd.sshPort, 65535)
})

test('apply registers the Host service and status is readable', async (t) => {
  const home = tempHome(t)
  const h = setup({ home })
  t.after(() => h.dispose())
  const value = ok(await h.service.status())
  assert.equal(value.namespaceSource, 'workspace-local')
  assert.match(value.namespace, /^w-[0-9a-f]{16}$/)
  assert.match(value.deviceId, /^d-[0-9a-f]{16}$/)
  assert.equal(value.locked, true)
  const service = h.ctx.get(REMOTE_SERVICE)
  assert.ok(service)
  assert.equal(service.typertRemote.namespace, REMOTE_SERVICE)
  assert.equal(service.typertRemote.service, service)
  // The API gateway discovers Remote methods on the Service prototype, not
  // on an individual instance.
  assert.equal(Object.getOwnPropertyDescriptor(service, REMOTE_MARKER), undefined)
  const marker = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(service), REMOTE_MARKER)
  assert.ok(marker)
  assert.equal(marker.value.methods.length, 16)
  assert.ok(marker.value.methods.every((m) => m.invocation.kind === 'direct'))
  const missing = ok(await service.syncNow({ channel: 'local' }))
  assert.equal(missing.results[0].ok, false)
  assert.equal(missing.results[0].error.code, 'unsupported-channel')
})

test('every exposed Config field is volatile so the settings form can render it', () => {
  const keys = Object.keys(Config.dict)
  assert.ok(keys.length >= 23)
  for (const key of keys) {
    assert.equal(Config.dict[key].meta?.volatile, true, `${key} must be volatile`)
  }
})

test('export/import transfers whitelisted config and optional encrypted credentials', async (t) => {
  const homeA = tempHome(t)
  const homeB = tempHome(t)
  const homeC = tempHome(t)
  const files = {
    'settings.yaml': 'password: {{SECRET_x}}\nname: demo\n',
    'AGENTS.md': '# agents\n',
    'skills/a/SKILL.md': 'skill a\n',
    'profiles/desktop/cordis.patch.yml': 'insert: []\n',
    'profiles/desktop/package.json': '{"name":"profile"}\n',
    'profiles/desktop/node_modules/x/index.js': 'not synced\n',
    'profiles/desktop/pnpm-lock.yaml': 'not synced\n',
    'profiles/other/settings.yaml': 'other profile\n',
    '.credentials.yaml': 'version: 1\n',
    '.env': 'NOT_SYNCED=1\n',
    'sessions/s1.jsonl': '{}\n',
  }
  for (const [rel, text] of Object.entries(files)) writeAt(homeA, rel, text)
  const credsA = makeCreds({
    refs: { MAGPIE_GATEWAY_KEY: 'sk-secret-0619', DSH_SYNC_EXCLUDED: 'no' },
    records: {
      'llm-pi-ai/openai': { kind: 'grant', payload: { token: '{{SECRET_qk7n2w4a}}' } },
      'host-authentication-token/abc': { kind: 'device', payload: { secret: 'device-bound' } },
    },
  })
  const cfgA = setup({
    home: homeA, creds: credsA, config: {
      workspaceId: 'migrate-test', credentialsEnabled: true,
      credentialRefs: ['MAGPIE_GATEWAY_KEY', 'DSH_SYNC_EXCLUDED'],
      credentialRecords: ['llm-pi-ai/openai', 'host-authentication-token/abc'],
    },
  })
  t.after(() => cfgA.dispose())
  const stA = ok(await cfgA.service.status())
  assert.equal(stA.namespaceSource, 'workspace-config')
  assert.equal(stA.credentialsConfig.deniedRefs.length, 1)
  assert.equal(stA.credentialsConfig.deniedRecords.length, 1)
  // credentials enabled but locked: export must not silently drop them
  assert.equal((await cfgA.service.exportBundle()).error.code, 'passphrase-required')
  ok(await cfgA.service.unlock({ passphrase: 'correct horse battery staple' }))
  const exported = ok(await cfgA.service.exportBundle())
  assert.ok(existsSync(exported.file))
  assert.equal(exported.credentialsIncluded, true)
  assert.equal(exported.encrypted, false)
  const parsed = parseBundle(readFileSync(exported.file), 'correct horse battery staple')
  assert.deepEqual(Object.keys(parsed.files).sort(), [
    'AGENTS.md', 'profiles/desktop/cordis.patch.yml', 'profiles/desktop/package.json',
    'settings.yaml', 'skills/a/SKILL.md',
  ])
  assert.equal(parsed.credentials.refs.MAGPIE_GATEWAY_KEY, 'sk-secret-0619')
  assert.equal(parsed.credentials.refs.DSH_SYNC_EXCLUDED, undefined)
  assert.deepEqual(parsed.credentials.records.map((r) => r.key), ['llm-pi-ai/openai'])
  const raw = gunzipSync(readFileSync(exported.file)).toString('utf8')
  assert.ok(!raw.includes('{{SECRET_qk7n2w4a}}'), 'credential payload must not be plaintext in bundle')
  assert.ok(!raw.includes('sk-secret-0619'))
  assert.ok(!raw.includes('device-bound'))

  writeAt(homeB, 'skills/b/SKILL.md', 'stale local\n')
  const credsB = makeCreds()
  const cfgB = setup({
    home: homeB, creds: credsB, config: {
      workspaceId: 'migrate-test', credentialsEnabled: true,
      credentialRefs: ['MAGPIE_GATEWAY_KEY'], credentialRecords: ['llm-pi-ai/openai'],
    },
  })
  t.after(() => cfgB.dispose())
  const imported = ok(await cfgB.service.importBundle({
    file: exported.file, mode: 'overwrite', passphrase: 'correct horse battery staple', applyCredentials: true,
  }))
  assert.equal(imported.status, 'applied')
  assert.equal(imported.credentialsPending, false)
  assert.deepEqual(imported.credentials.refs.written, ['MAGPIE_GATEWAY_KEY'])
  assert.deepEqual(imported.credentials.records.written, ['llm-pi-ai/openai'])
  assert.equal(credsB.refs.get('MAGPIE_GATEWAY_KEY'), 'sk-secret-0619')
  assert.equal(credsB.refs.has('DSH_SYNC_EXCLUDED'), false)
  assert.ok(credsB.records.has('llm-pi-ai/openai'))
  assert.equal(credsB.records.has('host-authentication-token/abc'), false)
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), files['settings.yaml'])
  assert.equal(readFileSync(join(homeB, 'profiles/desktop/cordis.patch.yml'), 'utf8'), files['profiles/desktop/cordis.patch.yml'])
  assert.equal(existsSync(join(homeB, 'skills/b/SKILL.md')), false, 'overwrite removes selected files not in bundle')
  assert.equal(existsSync(join(homeB, 'profiles/desktop/node_modules/x/index.js')), false)
  assert.equal(existsSync(join(homeB, '.credentials.yaml')), false)
  assert.equal(existsSync(join(homeB, 'sessions/s1.jsonl')), false)

  const cfgC = setup({ home: homeC, config: { workspaceId: 'migrate-test' } })
  t.after(() => cfgC.dispose())
  assert.equal((await cfgC.service.importBundle({ file: exported.file, passphrase: 'wrong' })).error.code, 'bad-passphrase')
  assert.equal((await cfgC.service.importBundle({ file: exported.file })).error.code, 'passphrase-required')
  ok(await cfgC.service.importBundle({ file: exported.file, passphrase: 'correct horse battery staple' }))
})

test('plaintext secrets block sync/export unless the whole bundle is encrypted', async (t) => {
  const homePlain = tempHome(t)
  writeAt(homePlain, 'settings.yaml', 'api_key: sk-live-abcdef1234567890\n')
  const plain = setup({ home: homePlain, config: { workspaceId: 'secret-plain' } })
  t.after(() => plain.dispose())
  const blocked = await plain.service.exportBundle()
  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'secret-in-config')

  const home = tempHome(t)
  writeAt(home, 'settings.yaml', 'api_key: sk-live-abcdef1234567890\n')
  const h = setup({
    home, config: { workspaceId: 'secret-test', credentialsEnabled: true, encryptConfig: true },
    creds: makeCreds({ refs: { OTHER_KEY: '{{SECRET_abc}}' } }),
  })
  t.after(() => h.dispose())
  assert.equal((await h.service.exportBundle()).error.code, 'passphrase-required')
  ok(await h.service.unlock({ passphrase: 'open sesame' }))
  const result = ok(await h.service.exportBundle())
  assert.equal(result.encrypted, true)
  assert.equal(result.credentialsIncluded, false)
  assert.ok(!gunzipSync(readFileSync(result.file)).toString('utf8').includes('sk-live'))
  assert.equal(
    parseBundle(readFileSync(result.file), 'open sesame').files['settings.yaml'].data.toString('utf8'),
    'api_key: sk-live-abcdef1234567890\n',
  )
  assert.throws(
    () => parseBundle(readFileSync(result.file), 'wrong'),
    (error) => error.code === 'bad-passphrase',
  )
})

test('three-way merge over syncNow, conflict resolution by latest mtime, push after resolve', async (t) => {
  const homeA = tempHome(t)
  const homeB = tempHome(t)
  const adapter = memoryAdapter()
  const opts = { adapters: { git: adapter } }
  const cfg = { workspaceId: 'sync-test' }
  const a = setup({ home: homeA, config: cfg, adapters: opts.adapters })
  const b = setup({ home: homeB, config: cfg, adapters: opts.adapters })
  t.after(() => { a.dispose(); b.dispose() })
  const t0 = Date.now() - 60000
  const sync = async (h, channel = 'git') => {
    const value = ok(await h.service.syncNow({ channel }))
    return value.results[0]
  }
  writeAt(homeA, 'settings.yaml', 'name: a1\n', t0)
  let r = await sync(a)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'pushed')
  assert.equal(adapter.store.pushes, 1)

  writeAt(homeB, 'settings.yaml', 'name: b1\n', t0 + 5000)
  r = await sync(b)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'conflicts')
  assert.equal(r.conflicts.length, 1)
  assert.equal(r.conflicts[0].path, 'settings.yaml')
  assert.equal(r.conflicts[0].recommended, 'local')
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'name: b1\n', 'conflict must not overwrite local file')
  const stB = ok(await b.service.status())
  assert.equal(stB.conflicts.length, 1)
  assert.equal(stB.base[stB.namespace]?.files ?? 0, 0, 'conflict does not advance base')
  const blocked = ok(await b.service.syncNow({ channel: 'git' }))
  assert.equal(blocked.results[0].ok, false)
  assert.equal(blocked.results[0].error.code, 'conflicts-pending')

  const resolved = ok(await b.service.resolveConflict({ id: stB.conflicts[0].id, choice: 'remote' }))
  assert.equal(resolved.remaining, 0)
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'name: a1\n')
  r = await sync(b)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'synced')
  assert.equal(adapter.store.pushes, 1, 'taking remote does not create a redundant push')

  writeAt(homeB, 'settings.yaml', 'name: b2\n', t0 + 10000)
  r = await sync(b)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'both')
  assert.equal(adapter.store.pushes, 2)
  r = await sync(a)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'pulled')
  assert.equal(readFileSync(join(homeA, 'settings.yaml'), 'utf8'), 'name: b2\n')

  writeAt(homeA, 'settings.yaml', 'name: a3\n', t0 + 15000)
  r = await sync(a)
  assert.equal(r.direction, 'both')
  writeAt(homeB, 'settings.yaml', 'name: b3\n', t0 + 20000)
  r = await sync(b)
  assert.equal(r.status, 'conflicts')
  assert.equal(r.conflicts[0].recommended, 'local')
  ok(await b.service.resolveConflict({ id: r.conflicts[0].id, choice: 'local' }))
  assert.equal(readFileSync(join(homeB, 'settings.yaml'), 'utf8'), 'name: b3\n')
  r = await sync(b)
  assert.equal(r.ok, true)
  assert.equal(r.status, 'synced')
  assert.equal(r.direction, 'both')
  r = await sync(a)
  assert.equal(r.status, 'synced')
  assert.equal(readFileSync(join(homeA, 'settings.yaml'), 'utf8'), 'name: b3\n')
})

test('embedded LAN store + paired client sync through the engine', async (t) => {
  const homeHost = tempHome(t)
  const homeClient = tempHome(t)
  const hostCreds = makeCreds()
  const clientCreds = makeCreds()
  const lanOptions = { httpPort: 0, discoveryPort: 0, broadcastAddr: '127.0.0.1', announceMs: 500 }
  const host = setup({
    home: homeHost, creds: hostCreds, lanOptions,
    config: { workspaceId: 'lan-engine', lanEnabled: true, lanPort: 0, lanDiscoveryPort: 0 },
  })
  const client = setup({
    home: homeClient, creds: clientCreds, lanOptions,
    config: { workspaceId: 'lan-engine', lanEnabled: false },
  })
  t.after(() => { host.dispose(); client.dispose() })
  const { code } = ok(await host.service.generateLanCode())
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  ok(await host.service.lanPeers())
  const hostStatus = ok(await host.service.status())
  assert.ok(hostStatus.lan.httpPort > 0)
  const paired = ok(await client.service.pairLan({ host: '127.0.0.1', port: hostStatus.lan.httpPort, code }))
  assert.equal(paired.verified, true)
  assert.equal(hostCreds.records.has('dsh-sync/lan-code'), false)
  const storedPairing = clientCreds.records.get('dsh-sync/lan-pairing')
  assert.equal(storedPairing?.payload?.code, undefined)
  assert.equal(typeof storedPairing?.payload?.clientPub, 'string')
  const replay = setup({ home: tempHome(t), creds: makeCreds(), config: { workspaceId: 'lan-engine' } })
  t.after(() => replay.dispose())
  const reused = await replay.service.pairLan({ host: '127.0.0.1', port: hostStatus.lan.httpPort, code })
  assert.equal(reused.ok, false)
  assert.equal(reused.error.code, 'pairing-code-not-set')
  writeAt(homeClient, 'settings.yaml', 'name: from-client\n')
  writeAt(homeClient, 'skills/lan/SKILL.md', 'lan skill\n')
  let r = ok(await client.service.syncNow({ channel: 'lan' }))
  assert.equal(r.results[0].ok, true, JSON.stringify(r.results[0]))
  assert.equal(r.results[0].direction, 'pushed')
  r = ok(await host.service.syncNow({ channel: 'lan' }))
  assert.equal(r.results[0].ok, true, JSON.stringify(r.results[0]))
  assert.equal(readFileSync(join(homeHost, 'settings.yaml'), 'utf8'), 'name: from-client\n')
  assert.equal(readFileSync(join(homeHost, 'skills/lan/SKILL.md'), 'utf8'), 'lan skill\n')
  writeAt(homeHost, 'AGENTS.md', '# from host\n')
  r = ok(await host.service.syncNow({ channel: 'lan' }))
  assert.equal(r.results[0].ok, true, JSON.stringify(r.results[0]))
  r = ok(await client.service.syncNow({ channel: 'lan' }))
  assert.equal(r.results[0].ok, true, JSON.stringify(r.results[0]))
  assert.equal(readFileSync(join(homeClient, 'AGENTS.md'), 'utf8'), '# from host\n')
  ok(await host.service.unpairLan())
  const revoked = ok(await client.service.syncNow({ channel: 'lan' }))
  assert.equal(revoked.results[0].ok, false)
  assert.equal(revoked.results[0].error.code, 'not-paired')
  const wrong = setup({ home: tempHome(t), config: { workspaceId: 'other-workspace' }, creds: makeCreds() })
  t.after(() => wrong.dispose())
  const { code: freshCode } = ok(await host.service.generateLanCode())
  const bad = await wrong.service.pairLan({ host: '127.0.0.1', port: hostStatus.lan.httpPort, code: freshCode })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'namespace-mismatch')
})

test('auto sync timer pushes when background is enabled', async (t) => {
  const home = tempHome(t)
  const adapter = memoryAdapter()
  const h = setup({
    home, config: { workspaceId: 'auto-test', autoSync: true, autoSyncIntervalSec: 1 }, background: true, adapters: { git: adapter },
  })
  t.after(() => h.dispose())
  writeAt(home, 'settings.yaml', 'name: auto\n')
  await sleep(1600)
  assert.ok(adapter.store.pushes >= 1, 'auto sync should push local config')
  assert.ok(adapter.store.bytes)
  assert.equal(adapter.store.bytes.includes(Buffer.from('name: auto')), false, 'bundle is compressed')
})
