import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildBundle, parseBundle, mergeFile, mergeTrees, scanSelection, scanSecrets,
  namespaceForAccount, namespaceForWorkspace, namespaceForAccount as nsA,
  sanitizeCredentials, isDeniedRecordKey, isDeniedRef, computeRev, filesMeta,
  sha256, normalizeProfiles, isAllowedRel, SyncError, MAX_FILES, MAX_FILE_BYTES,
} from '../lib.js'

function home() {
  return mkdtempSync(join(tmpdir(), 'dsh-sync-lib-'))
}
function put(root, rel, content) {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, content)
}

test('scanSelection keeps only syncable files and skips excluded trees', () => {
  const h = home()
  try {
    put(h, 'settings.yaml', 'providers: {}')
    put(h, 'AGENTS.md', 'rules')
    put(h, 'profiles/desktop/package.json', '{}')
    put(h, 'profiles/desktop/cordis.patch.yml', '[]')
    put(h, 'profiles/desktop/node_modules/x/index.js', 'x')
    put(h, 'profiles/desktop/pnpm-lock.yaml', 'lock')
    put(h, 'profiles/acp/package.json', '{}')
    put(h, 'skills/demo/SKILL.md', 'skill')
    put(h, 'skills/demo/node_modules/y.js', 'y')
    put(h, 'skills/demo/.env', 'SECRET=1')
    put(h, 'skills/demo/cache/note.md', 'cache')
    put(h, 'skills/demo/logs/run.md', 'log')
    put(h, 'skills/demo/storages/data.json', '{}')
    put(h, 'storages/state.json', '{}')
    put(h, '.credentials.yaml', 'version: 1')
    put(h, '.env', 'TOKEN=1')
    const files = scanSelection(h, ['desktop'])
    assert.deepEqual(files, [
      'AGENTS.md',
      'profiles/desktop/cordis.patch.yml',
      'profiles/desktop/package.json',
      'settings.yaml',
      'skills/demo/SKILL.md',
      'skills/demo/cache/note.md',
      'skills/demo/logs/run.md',
      'skills/demo/storages/data.json',
    ])
  } finally {
    rmSync(h, { recursive: true, force: true })
  }
})

test('scanSelection ignores symlinks and rejects invalid profiles', () => {
  const h = home()
  try {
    put(h, 'real.txt', 'x')
    put(h, 'skills/demo/SKILL.md', 'ok')
    try { symlinkSync(join(h, 'real.txt'), join(h, 'skills/demo/link.md')) } catch { /* platform without symlink perms */ }
    assert.deepEqual(scanSelection(h, []), ['skills/demo/SKILL.md'])
    assert.throws(() => normalizeProfiles(['../evil']), (e) => e instanceof SyncError && e.code === 'invalid-profile')
  } finally {
    rmSync(h, { recursive: true, force: true })
  }
})

test('allowed paths are limited to top files, profiles, and skills', () => {
  assert.equal(isAllowedRel('settings.yaml', ['desktop']), true)
  assert.equal(isAllowedRel('profiles/desktop/cordis.patch.yml', ['desktop']), true)
  assert.equal(isAllowedRel('profiles/other/cordis.patch.yml', ['desktop']), false)
  assert.equal(isAllowedRel('skills/a/SKILL.md', ['desktop']), true)
  assert.equal(isAllowedRel('sessions/x.jsonl', ['desktop']), false)
  assert.equal(isAllowedRel('profiles/desktop/node_modules/x.js', ['desktop']), false)
  assert.equal(isAllowedRel('../escape', ['desktop']), false)
})

test('namespaces are deterministic, prefixed, and distinct', () => {
  assert.equal(namespaceForAccount('user-123'), namespaceForAccount('user-123'))
  assert.notEqual(namespaceForAccount('user-123'), namespaceForAccount('user-124'))
  assert.match(namespaceForAccount('user-123'), /^a-[0-9a-f]{16}$/)
  assert.match(namespaceForWorkspace('workspace-1'), /^w-[0-9a-f]{16}$/)
  assert.notEqual(nsA('user-123'), namespaceForWorkspace('user-123'))
})

test('bundle roundtrip and tamper detection', () => {
  const files = {
    'settings.yaml': { data: Buffer.from('a: 1\n'), mtime: 111 },
    'skills/x/SKILL.md': { data: Buffer.from('hello'), mtime: 222 },
  }
  const bytes = buildBundle({ namespace: 'w-test', deviceId: 'device-1', files, createdAt: 1 })
  const parsed = parseBundle(bytes, null, { namespace: 'w-test' })
  assert.equal(parsed.manifest.rev.length, 32)
  assert.equal(parsed.files['settings.yaml'].data.toString(), 'a: 1\n')
  assert.equal(parsed.files['settings.yaml'].mtime, 111)
  assert.equal(parsed.credentials, null)

  const tampered = Buffer.from(bytes)
  tampered[tampered.length - 5] ^= 0xff
  assert.throws(() => parseBundle(tampered), (e) => e instanceof SyncError)
  assert.throws(() => parseBundle(bytes, null, { namespace: 'w-other' }), (e) => e.code === 'namespace-mismatch')
})

test('bundle hash detects edited base64 content even if gzip stays valid', () => {
  const files = { 'AGENTS.md': { data: Buffer.from('original'), mtime: 5 } }
  const bytes = buildBundle({ namespace: 'w-x', deviceId: 'd', files })
  const parsed = parseBundle(bytes)
  const raw = JSON.parse(requireGunzip(bytes))
  raw.files['AGENTS.md'] = Buffer.from('modified').toString('base64')
  const forged = gzipJson(raw)
  assert.throws(() => parseBundle(forged), (e) => e.code === 'bundle-hash-mismatch')
  assert.equal(parsed.files['AGENTS.md'].data.toString(), 'original')
})

function requireGunzip(buffer) {
  // local helper avoiding an extra top-level import name clash
  return gunzip(buffer).toString('utf8')
}
import { gunzipSync as gunzip, gzipSync as gzip } from 'node:zlib'
function gzipJson(obj) {
  return gzip(Buffer.from(JSON.stringify(obj), 'utf8'))
}

test('full-payload encryption uses scrypt+AES-GCM and wrong passphrase fails', () => {
  const files = { 'settings.yaml': { data: Buffer.from('secret-ish'), mtime: 9 } }
  const bytes = buildBundle({ namespace: 'w-enc', deviceId: 'd', files, encryptConfig: true, passphrase: 'correct horse' })
  assert.throws(() => parseBundle(bytes), (e) => e.code === 'passphrase-required')
  assert.throws(() => parseBundle(bytes, 'wrong'), (e) => e.code === 'bad-passphrase')
  assert.equal(parseBundle(bytes, 'correct horse').files['settings.yaml'].data.toString(), 'secret-ish')
  // ciphertext envelope is visible on the wire, plaintext is not
  const raw = JSON.parse(gunzip(bytes).toString('utf8'))
  assert.equal(raw.encrypted, true)
  assert.equal(raw.payload.kdf, 'scrypt')
  assert.ok(!JSON.stringify(raw).includes(Buffer.from('secret-ish').toString('base64')))
})

test('credentials are filtered, encrypted, digest-bound, and change rev', () => {
  const files = { 'AGENTS.md': { data: Buffer.from('x'), mtime: 1 } }
  const mk = (credentials) => buildBundle({
    namespace: 'w-cred', deviceId: 'd', files, credentials, passphrase: 'pw', encryptConfig: false,
  })
  const plain = mk(null)
  const withCreds = mk({
    refs: {
      MAGPIE_GATEWAY_KEY: 'k-1',
      DSH_SYNC_INTERNAL: 'never',
      'dsh-sync/wrong-slot': 'never',
    },
    records: [
      { key: 'dsh-weixin/bot-token', record: { kind: 'token', payload: { token: 't' } } },
      { key: 'host-authentication-token/device-credentials-1', record: { secret: 'x' } },
      { key: 'ds-harness-remote/host/server-credentials', record: { secret: 'y' } },
    ],
  })
  assert.notEqual(sha256(plain), sha256(withCreds))
  const plainParsed = parseBundle(plain)
  const parsed = parseBundle(withCreds, 'pw')
  assert.notEqual(parsed.rev, plainParsed.rev)
  assert.deepEqual(parsed.credentials.refs, { MAGPIE_GATEWAY_KEY: 'k-1' })
  assert.deepEqual(parsed.credentials.records.map((r) => r.key), ['dsh-weixin/bot-token'])
  assert.throws(() => parseBundle(withCreds), (e) => e.code === 'passphrase-required')
  assert.throws(() => parseBundle(withCreds, 'wrong'), (e) => e.code === 'bad-passphrase')
})

test('credential deny list is conservative', () => {
  assert.equal(isDeniedRecordKey('host-authentication-token/device-credentials-abc'), true)
  assert.equal(isDeniedRecordKey('client-connection/browser-session'), true)
  assert.equal(isDeniedRecordKey('client-remote-connection/browser-session'), true)
  assert.equal(isDeniedRecordKey('ds-harness-remote/host/device.json'), true)
  assert.equal(isDeniedRecordKey('dsh-sync/git-token-https'), true)
  assert.equal(isDeniedRecordKey('browser-session'), true)
  assert.equal(isDeniedRecordKey('dsh-weixin/bot-token'), false)
  assert.equal(isDeniedRef('DSH_SYNC_PASSPHRASE'), true)
  assert.equal(isDeniedRef('MAGPIE_GATEWAY_KEY'), false)
  const out = sanitizeCredentials({ refs: { A: '1', DSH_SYNC_X: '2' }, records: [{ key: 'dsh-weixin/bot-token', record: {} }] })
  assert.deepEqual(out.refs, { A: '1' })
  assert.deepEqual(out.skipped.refs, ['DSH_SYNC_X'])
})

test('empty credential sets are not emitted', () => {
  const files = { 'AGENTS.md': { data: Buffer.from('x'), mtime: 1 } }
  const bytes = buildBundle({ namespace: 'w-e', deviceId: 'd', files, credentials: { refs: { DSH_SYNC_X: 'x' }, records: [] } })
  const parsed = parseBundle(bytes)
  assert.equal(parsed.credentials, null)
  assert.equal(parsed.manifest.credentials, undefined)
})

test('size and count limits are enforced on build', () => {
  const files = {}
  for (let i = 0; i < MAX_FILES + 1; i += 1) files[`skills/f${i}`] = { data: Buffer.from('x'), mtime: 1 }
  assert.throws(() => buildBundle({ namespace: 'w-l', deviceId: 'd', files }), (e) => e.code === 'too-many-files')
  assert.throws(
    () => buildBundle({ namespace: 'w-l', deviceId: 'd', files: { 'AGENTS.md': { data: Buffer.alloc(MAX_FILE_BYTES + 1, 1), mtime: 1 } } }),
    (e) => e.code === 'file-too-large',
  )
})

test('secret scan catches plaintext credentials and ignores ordinary config', () => {
  const findings = scanSecrets({
    'settings.yaml': { data: Buffer.from('x-api-key: abcdefghijklmnopqrstuvwxyz\n') },
    'profiles/desktop/cordis.patch.yml': { data: Buffer.from('headers:\n  Authorization: Bearer abcdefghijklmnopqrstuvwxyz\n') },
    'skills/key.pem': { data: Buffer.from('-----BEGIN RSA PRIVATE KEY-----\nabc\n') },
    'AGENTS.md': { data: Buffer.from('ordinary instructions') },
  })
  assert.deepEqual(findings.map((f) => `${f.path}:${f.kind}`), [
    'settings.yaml:api-key-header',
    'profiles/desktop/cordis.patch.yml:bearer-token',
    'skills/key.pem:private-key',
  ])
  assert.deepEqual(scanSecrets({ 'AGENTS.md': { data: Buffer.from('safe') } }), [])
  assert.deepEqual(scanSecrets({ 'settings.yaml': { data: Buffer.from('password: hunter2hunter2\n') } }).map((f) => f.kind), ['credential-assignment'])
  assert.deepEqual(scanSecrets({ 'settings.yaml': { data: Buffer.from('apiKey: {{SECRET_abc}}\ntoken: $TOKEN\nsecret: "${ENV}"\n') } }), [])
})

test('mergeFile implements three-way semantics including deletes', () => {
  const B = (s) => (s == null ? null : Buffer.from(s))
  const base = B('base')
  assert.equal(mergeFile({ base, local: B('base'), remote: B('new'), mtimeRemote: 50 }).status, 'remote')
  assert.equal(mergeFile({ base, local: B('mine'), remote: B('base') }).status, 'local')
  assert.equal(mergeFile({ base, local: B('same'), remote: B('same') }).status, 'unchanged')
  const c = mergeFile({ base, local: B('mine'), remote: B('theirs'), mtimeLocal: 10, mtimeRemote: 20 })
  assert.equal(c.status, 'conflict')
  assert.equal(c.recommended, 'remote')
  assert.equal(mergeFile({ base, local: B('mine'), remote: B('theirs'), mtimeLocal: 30, mtimeRemote: 20 }).recommended, 'local')
  // delete on one side while other unchanged -> applied delete
  const del = mergeFile({ base, local: null, remote: base })
  assert.equal(del.status, 'local')
  assert.equal(del.content, null)
  // add on both sides with different content -> conflict with null base
  assert.equal(mergeFile({ base: null, local: B('a'), remote: B('b') }).status, 'conflict')
  // both deleted / both unchanged
  assert.equal(mergeFile({ base, local: null, remote: null }).status, 'unchanged')
})

test('mergeTrees applies clean remote edits and leaves conflicts for review', () => {
  const files = {
    'AGENTS.md': { data: Buffer.from('base'), mtime: 100 },
    'settings.yaml': { data: Buffer.from('base-settings'), mtime: 100 },
    'skills/s/SKILL.md': { data: Buffer.from('base-skill'), mtime: 100 },
  }
  const local = {
    'AGENTS.md': { data: Buffer.from('base'), mtime: 100 },
    'settings.yaml': { data: Buffer.from('local-settings'), mtime: 200 },
    'skills/s/SKILL.md': { data: Buffer.from('base-skill'), mtime: 100 },
  }
  const remote = {
    'AGENTS.md': { data: Buffer.from('remote-agents'), mtime: 150 },
    'settings.yaml': { data: Buffer.from('remote-settings'), mtime: 300 },
    'skills/s/SKILL.md': { data: Buffer.from('remote-skill'), mtime: 120 },
  }
  const out = mergeTrees({ base: files, local, remote })
  assert.equal(out.conflicts.length, 1)
  assert.equal(out.conflicts[0].path, 'settings.yaml')
  assert.equal(out.conflicts[0].recommended, 'remote')
  assert.equal(out.merged['AGENTS.md'].data.toString(), 'remote-agents')
  assert.equal(out.merged['skills/s/SKILL.md'].data.toString(), 'remote-skill')
  assert.equal(out.merged['settings.yaml'], undefined)
  assert.deepEqual(out.summary, { unchanged: 0, local: 0, remote: 2, conflict: 1 })
  const clean = mergeTrees({
    base: files,
    local,
    remote: {
      'AGENTS.md': { data: Buffer.from('remote-agents'), mtime: 150 },
      'settings.yaml': { data: Buffer.from('base-settings'), mtime: 100 },
      'skills/s/SKILL.md': { data: Buffer.from('base-skill'), mtime: 100 },
    },
  })
  assert.equal(clean.conflicts.length, 0)
  assert.equal(clean.merged['settings.yaml'].data.toString(), 'local-settings')
  assert.equal(clean.merged['skills/s/SKILL.md'].data.toString(), 'base-skill')
})

test('computeRev changes with mtime and credentials digest', () => {
  const meta = filesMeta({ 'AGENTS.md': { data: Buffer.from('x'), mtime: 1 } })
  assert.notEqual(computeRev('w-a', meta), computeRev('w-b', meta))
  const meta2 = filesMeta({ 'AGENTS.md': { data: Buffer.from('x'), mtime: 2 } })
  assert.notEqual(computeRev('w-a', meta), computeRev('w-a', meta2))
  assert.notEqual(computeRev('w-a', meta, 'cred-a'), computeRev('w-a', meta, 'cred-b'))
})
