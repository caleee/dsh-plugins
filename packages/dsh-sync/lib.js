// @caleee/dsh-sync — pure sync engine helpers.
//
// Selection rules, manifest/rev hashing, scrypt+AES-256-GCM envelopes,
// credential deny-list filtering, secret scanning, and file-level three-way
// merge. No Cordis/DSH imports so this module is directly unit-testable.

import {
  createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync,
} from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'

export const FORMAT = 'dsh-sync/1'
export const MAX_FILES = 1000
export const MAX_FILE_BYTES = 8 * 1024 * 1024
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024
// Worst case bundle JSON: payload files are base64 (4/3 of raw bytes) and an
// encrypted config base64-encodes that inner JSON once more (16/9 of raw).
// decodeBundle refuses anything larger after gunzip so a small compressed bomb
// cannot expand without bound, and refuses oversized compressed input up front.
export const MAX_BUNDLE_JSON_BYTES = Math.ceil(MAX_TOTAL_BYTES * 16 / 9) + 8 * 1024 * 1024
export const MAX_BUNDLE_BYTES = MAX_BUNDLE_JSON_BYTES + 2 * 1024 * 1024
export const MAX_CREDENTIALS_BYTES = 1 * 1024 * 1024
// Upper bound for file mtimes accepted from bundles (2100-01-01T00:00:00Z);
// anything outside is treated as "no mtime" so utimesSync cannot throw.
export const MAX_MTIME_MS = 4102444800000

export const TOP_FILES = ['settings.yaml', 'AGENTS.md']
export const PROFILE_FILES = ['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml']
export const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'sessions', 'attachments', 'cache', 'logs', 'storages',
  'integrations', 'dsh-market', 'dsh-runtimes', 'ds-harness-remote', '.dsh-market',
  '.plugin-manager', 'dsh-sync',
])
export const SKIP_FILES = new Set(['.credentials.yaml', '.env', 'pnpm-lock.yaml'])
// Inside skills/ only dependency-control/VCS directories are noise; names like
// cache/logs/storages are meaningful skill assets and must not be dropped.
const SKILL_SKIP_DIRS = new Set(['.git', 'node_modules'])

export class SyncError extends Error {
  constructor(code, message) {
    super(message || code)
    this.name = 'SyncError'
    this.code = code
  }
}

// ------------------------------------------------------------------ paths

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MAX_SEGMENT_LENGTH = 255

function portableSegmentProblem(part) {
  if (part === '' || part === '.' || part === '..') return '路径包含空段或穿越段'
  if (part === '__proto__') return '路径包含保留段'
  if (part.length > MAX_SEGMENT_LENGTH) return '路径段超过 255 字符'
  if (/[\u0000-\u001f<>:"|?*]/.test(part)) return '路径包含跨平台不支持的字符'
  if (/[. ]$/.test(part)) return '路径段不能以点或空格结尾'
  if (WINDOWS_RESERVED.test(part.split('.')[0])) return '路径段是 Windows 保留名'
  return null
}

export function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.includes('\0')) {
    throw new SyncError('unsafe-path', `非法路径：${String(rel)}`)
  }
  if (rel.startsWith('/') || rel.includes('\\') || /^[A-Za-z]:/.test(rel)) {
    throw new SyncError('unsafe-path', `仅接受相对 POSIX 路径：${rel}`)
  }
  const parts = rel.split('/')
  for (const part of parts) {
    const problem = portableSegmentProblem(part)
    if (problem) throw new SyncError('unsafe-path', `${problem}：${rel}`)
  }
  return rel
}

export function normalizeProfiles(profiles) {
  const list = Array.isArray(profiles) ? profiles : typeof profiles === 'string' ? profiles.split(',') : []
  const out = []
  for (const raw of list) {
    const value = String(raw ?? '').trim()
    if (!value) continue
    if (!/^[A-Za-z0-9._-]+$/.test(value) || portableSegmentProblem(value)) {
      throw new SyncError('invalid-profile', `非法 profile 名：${value}`)
    }
    if (!out.includes(value)) out.push(value)
  }
  return out.sort()
}

/**
 * Validate a set of file paths for cross-platform materialization: every path
 * must be portable on its own, no two files/directories may differ only by
 * case or Unicode normalization, and no file may also be a directory prefix.
 * Throws SyncError('path-collision') before anything is written to disk.
 */
export function assertPortableTree(paths) {
  const list = [...paths]
  const files = new Map()
  const dirs = new Map()
  for (const rel of list) {
    assertSafeRelPath(rel)
    const key = rel.normalize('NFC').toLowerCase()
    const prev = files.get(key)
    if (prev !== undefined && prev !== rel) {
      throw new SyncError('path-collision', `路径仅大小写或 Unicode 归一化不同，无法在大小写不敏感系统上共存：${prev} ↔ ${rel}`)
    }
    files.set(key, rel)
  }
  for (const rel of list) {
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      const dirRel = parts.slice(0, i).join('/')
      const dirKey = dirRel.normalize('NFC').toLowerCase()
      const prevDir = dirs.get(dirKey)
      if (prevDir !== undefined && prevDir !== dirRel) {
        throw new SyncError('path-collision', `目录仅大小写或 Unicode 归一化不同，无法在大小写不敏感系统上共存：${prevDir} ↔ ${dirRel}`)
      }
      dirs.set(dirKey, dirRel)
      if (files.has(dirKey)) {
        throw new SyncError('path-collision', `路径同时作为文件与目录使用，无法落盘：${files.get(dirKey)} ↔ ${rel}`)
      }
    }
  }
  return list
}

export function isExcludedRel(rel) {
  assertSafeRelPath(rel)
  const parts = rel.split('/')
  if (SKIP_FILES.has(parts[parts.length - 1])) return true
  if (parts[0] === 'skills') return parts.slice(1, -1).some((part) => SKILL_SKIP_DIRS.has(part))
  if (SKIP_DIRS.has(parts[0])) return true
  return false
}

export function isAllowedRel(rel, profiles) {
  try {
    assertSafeRelPath(rel)
  } catch {
    return false
  }
  let ok = false
  if (isExcludedRel(rel)) return false
  if (TOP_FILES.includes(rel)) ok = true
  else if (rel.startsWith('skills/')) ok = true
  else {
    const match = /^profiles\/([^/]+)\/([^/]+)$/.exec(rel)
    if (match) {
      const allowed = normalizeProfiles(profiles)
      ok = allowed.includes(match[1]) && PROFILE_FILES.includes(match[2])
    }
  }
  return ok
}

export function assertAllowedRel(rel, profiles) {
  if (!isAllowedRel(rel, profiles)) throw new SyncError('path-not-allowed', `路径不在同步范围：${rel}`)
  return rel
}

/** Enumerate syncable files (relative POSIX paths) under a DSH home. */
export function scanSelection(homeDir, profiles) {
  const profileList = normalizeProfiles(profiles)
  const found = new Set()
  const isRealFile = (rel) => {
    try {
      const parts = rel.split('/')
      let current = homeDir
      for (let i = 0; i < parts.length; i += 1) {
        current = join(current, parts[i])
        const st = lstatSync(current)
        if (st.isSymbolicLink()) return false
        if (i < parts.length - 1) {
          if (!st.isDirectory()) return false
        } else {
          return st.isFile()
        }
      }
      return false
    } catch {
      return false
    }
  }
  const walk = (relDir) => {
    const dirAbs = join(homeDir, relDir)
    try {
      const st = lstatSync(dirAbs)
      if (st.isSymbolicLink() || !st.isDirectory()) return
    } catch {
      return
    }
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const rel = `${relDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (SKILL_SKIP_DIRS.has(entry.name)) continue
        walk(rel)
      } else if (entry.isFile() && !isExcludedRel(rel)) {
        found.add(rel)
      }
    }
  }
  for (const file of TOP_FILES) {
    if (isRealFile(file)) found.add(file)
  }
  walk('skills')
  for (const profile of profileList) {
    for (const file of PROFILE_FILES) {
      const rel = `profiles/${profile}/${file}`
      if (isRealFile(rel)) found.add(rel)
    }
  }
  return [...found].sort()
}

// ------------------------------------------------------------------ hashing

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

export function toBuffer(entry) {
  if (Buffer.isBuffer(entry)) return entry
  if (entry == null) return Buffer.alloc(0)
  if (typeof entry === 'object' && entry.data != null) {
    return Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data)
  }
  return Buffer.from(String(entry))
}

export function safeMtime(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0 || n > MAX_MTIME_MS) return 0
  return Math.trunc(n)
}

export function mtimeOf(entry) {
  if (entry && typeof entry === 'object' && entry.mtime != null) {
    return safeMtime(entry.mtime)
  }
  return 0
}

export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export function filesMeta(files) {
  const meta = {}
  for (const [rel, entry] of Object.entries(files || {})) {
    assertSafeRelPath(rel)
    const data = toBuffer(entry)
    meta[rel] = { sha256: sha256(data), bytes: data.length, mtime: mtimeOf(entry) }
  }
  return meta
}

export function assertLimits(meta) {
  const paths = Object.keys(meta)
  if (paths.length > MAX_FILES) throw new SyncError('too-many-files', `文件数 ${paths.length} 超过上限 ${MAX_FILES}`)
  let total = 0
  for (const rel of paths) {
    const info = meta[rel]
    if (!info || !Number.isInteger(info.bytes) || info.bytes < 0) throw new SyncError('invalid-manifest', `文件元数据损坏：${rel}`)
    if (info.bytes > MAX_FILE_BYTES) throw new SyncError('file-too-large', `文件 ${rel} 超过 ${MAX_FILE_BYTES} 字节上限`)
    total += info.bytes
  }
  if (total > MAX_TOTAL_BYTES) throw new SyncError('bundle-too-large', `同步内容 ${total} 字节超过 ${MAX_TOTAL_BYTES} 上限`)
  return total
}

export function computeRev(namespace, meta, credentialsSha = '') {
  const rows = Object.keys(meta).sort().map((rel) => [rel, meta[rel].sha256, meta[rel].bytes, meta[rel].mtime])
  return createHash('sha256')
    .update(`${FORMAT}\n${namespace}\n${credentialsSha}\n${JSON.stringify(rows)}`)
    .digest('hex')
    .slice(0, 32)
}

export function assertNamespace(namespace) {
  if (typeof namespace !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(namespace)) {
    throw new SyncError('invalid-namespace', `非法同步分区：${String(namespace)}`)
  }
  return namespace
}

export function namespaceForAccount(userId) {
  if (typeof userId !== 'string' || userId.length === 0) throw new SyncError('invalid-account', 'userId 为空')
  return `a-${sha256(`${FORMAT}:account:${userId}`).slice(0, 16)}`
}

export function namespaceForWorkspace(workspaceId) {
  if (typeof workspaceId !== 'string' || workspaceId.length === 0) throw new SyncError('invalid-workspace', 'workspaceId 为空')
  return `w-${sha256(`${FORMAT}:workspace:${workspaceId}`).slice(0, 16)}`
}

// ------------------------------------------------------------- credentials

const DENIED_RECORD_PATTERNS = [
  /^dsh-sync\//i,
  /^ds-harness-remote\//i,
  /^host-authentication-token\//i,
  /^client-connection\//i,
  /^client-remote-connection\//i,
  /device-credentials/i,
  /browser-session/i,
  /device\.(json|key)/i,
]

/** Device-bound records and this plugin's own credentials never leave the machine. */
export function isDeniedRecordKey(key) {
  if (typeof key !== 'string' || !key.includes('/')) return true
  return DENIED_RECORD_PATTERNS.some((pattern) => pattern.test(key))
}

export function isDeniedRef(ref) {
  return typeof ref !== 'string' || ref.trim() === '' || /^DSH_SYNC_/i.test(ref) || /^dsh-sync\//i.test(ref)
}

export function selectRecordKeys(keys) {
  const allowed = []
  const denied = []
  for (const key of Array.isArray(keys) ? keys : []) {
    if (isDeniedRecordKey(key)) denied.push(key)
    else if (!allowed.includes(key)) allowed.push(key)
  }
  return { allowed, denied }
}

export function sanitizeCredentials(input) {
  const refsIn = input && typeof input === 'object' && input.refs && typeof input.refs === 'object' ? input.refs : {}
  const recordsIn = input && Array.isArray(input.records) ? input.records : []
  const refs = {}
  const records = []
  const skipped = { refs: [], records: [] }
  for (const [ref, value] of Object.entries(refsIn)) {
    if (isDeniedRef(ref)) skipped.refs.push(ref)
    else if (value !== undefined && value !== null && value !== '') refs[ref] = value
  }
  for (const item of recordsIn) {
    const key = item && typeof item === 'object' ? item.key : null
    if (isDeniedRecordKey(key)) skipped.records.push(key)
    else if (item.record !== undefined && item.record !== null) records.push({ key, record: item.record })
  }
  records.sort((a, b) => a.key.localeCompare(b.key))
  return { refs, records, skipped }
}

export function credentialsDigest(creds) {
  return sha256(stableStringify({ refs: creds?.refs ?? {}, records: creds?.records ?? [] }))
}

export function hasCredentials(creds) {
  return Boolean(creds && ((creds.refs && Object.keys(creds.refs).length > 0) || (Array.isArray(creds.records) && creds.records.length > 0)))
}

// ---------------------------------------------------------------- secret scan

const SECRET_PATTERNS = [
  { kind: 'private-key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { kind: 'bearer-token', re: /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]{12,}/i },
  { kind: 'api-key-header', re: /\b(?:x-api-key|api-key)\s*:\s*[A-Za-z0-9._~+/=-]{16,}/i },
  {
    kind: 'credential-assignment',
    re: /(?:^|[\s,{])["']?(?:api[_-]?key|apikey|secret|token|password|passwd|access[_-]?key)["']?\s*[:=]\s*["']?(?!\s|#|\{|\$|<|null\b|true\b|false\b)[A-Za-z0-9._~+/=-]{8,}/im,
  },
]

/** High-confidence plaintext secrets in config content; returns [{path, kind}]. */
export function scanSecrets(files) {
  const findings = []
  for (const [rel, entry] of Object.entries(files || {})) {
    const text = toBuffer(entry).toString('utf8')
    for (const { kind, re } of SECRET_PATTERNS) {
      if (re.test(text)) findings.push({ path: rel, kind })
    }
  }
  return findings
}

// ---------------------------------------------------------------- encryption

function aadFor(namespace, rev, purpose) {
  return Buffer.from(`${FORMAT}|${purpose}|${namespace}|${rev}`)
}

export function encryptBuffer(plain, passphrase, aad = '') {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new SyncError('passphrase-required', '需要同步口令')
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  if (aad) cipher.setAAD(Buffer.from(aad))
  const data = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()])
  return {
    v: 1, kdf: 'scrypt', N: 16384, r: 8, p: 1,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
  }
}

export function decryptBuffer(envelope, passphrase, aad = '') {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new SyncError('passphrase-required', '需要同步口令')
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || envelope.kdf !== 'scrypt') {
    throw new SyncError('invalid-bundle', '密文信封格式不支持')
  }
  try {
    const salt = Buffer.from(String(envelope.salt), 'base64')
    const iv = Buffer.from(String(envelope.iv), 'base64')
    const tag = Buffer.from(String(envelope.tag), 'base64')
    const data = Buffer.from(String(envelope.data), 'base64')
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) throw new Error('bad envelope sizes')
    const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    if (aad) decipher.setAAD(Buffer.from(aad))
    return Buffer.concat([decipher.update(data), decipher.final()])
  } catch {
    throw new SyncError('bad-passphrase', '口令错误或密文被篡改')
  }
}

// ------------------------------------------------------------------ bundles

export function buildManifest({ namespace, deviceId, files, parentRev = null, createdAt = Date.now(), credentialsSha = '' }) {
  assertNamespace(namespace)
  const meta = filesMeta(files)
  assertLimits(meta)
  return {
    format: FORMAT,
    namespace,
    deviceId: String(deviceId || 'unknown'),
    rev: computeRev(namespace, meta, credentialsSha),
    parentRev: parentRev || null,
    createdAt: Number(createdAt) || 0,
    files: meta,
  }
}

export function encodeBundle(bundle) {
  return gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'))
}

export function decodeBundle(input) {
  const compressed = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (compressed.length > MAX_BUNDLE_BYTES) {
    throw new SyncError('bundle-too-large', `同步包压缩后超过 ${MAX_BUNDLE_BYTES} 字节上限`)
  }
  let raw
  try {
    raw = gunzipSync(compressed, { maxOutputLength: MAX_BUNDLE_JSON_BYTES })
  } catch (error) {
    if (error && error.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new SyncError('bundle-too-large', `同步包解压后超过 ${MAX_BUNDLE_JSON_BYTES} 字节上限`)
    }
    throw new SyncError('invalid-bundle', '不是合法的 dsh-sync 压缩包')
  }
  let parsed
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new SyncError('invalid-bundle', '压缩包内容不是合法 JSON')
  }
  if (!parsed || typeof parsed !== 'object') throw new SyncError('invalid-bundle', '压缩包内容为空')
  return parsed
}

/** Build a self-contained gzipped bundle. Credentials always require a passphrase. */
export function buildBundle({
  namespace, deviceId, files, credentials = null, parentRev = null, createdAt = Date.now(),
  passphrase = null, encryptConfig = false,
}) {
  assertNamespace(namespace)
  assertPortableTree(Object.keys(files || {}))
  const sanitized = credentials ? sanitizeCredentials(credentials) : null
  const creds = hasCredentials(sanitized) ? { refs: sanitized.refs, records: sanitized.records } : null
  const credSha = creds ? credentialsDigest(creds) : ''
  const credsJson = creds ? JSON.stringify(creds) : null
  if (credsJson && Buffer.byteLength(credsJson, 'utf8') > MAX_CREDENTIALS_BYTES) {
    throw new SyncError('credentials-too-large', `凭据数据超过 ${MAX_CREDENTIALS_BYTES} 字节上限`)
  }
  if (creds && (typeof passphrase !== 'string' || passphrase.length === 0)) {
    throw new SyncError('passphrase-required', '导出凭据需要先解锁同步口令')
  }
  if (encryptConfig && (typeof passphrase !== 'string' || passphrase.length === 0)) {
    throw new SyncError('passphrase-required', '加密整包配置需要先解锁同步口令')
  }
  const manifest = buildManifest({ namespace, deviceId, files, parentRev, createdAt, credentialsSha: credSha })
  if (creds) manifest.credentials = { sha256: credSha, refs: Object.keys(creds.refs).length, records: creds.records.length, encrypted: true }
  manifest.encrypted = Boolean(encryptConfig)
  const filePayload = {}
  for (const [rel, entry] of Object.entries(files || {})) {
    filePayload[rel] = toBuffer(entry).toString('base64')
  }
  let bundle
  if (encryptConfig) {
    const inner = Buffer.from(JSON.stringify({ files: filePayload, credentials: creds }), 'utf8')
    bundle = {
      manifest,
      encrypted: true,
      payload: encryptBuffer(inner, passphrase, aadFor(namespace, manifest.rev, 'payload')),
    }
  } else {
    bundle = { manifest, encrypted: false, files: filePayload }
    if (creds) bundle.credentials = encryptBuffer(Buffer.from(credsJson, 'utf8'), passphrase, aadFor(namespace, manifest.rev, 'credentials'))
  }
  return encodeBundle(bundle)
}

/** Parse + fully validate a bundle. Returns {manifest, files, credentials, rev}. */
export function parseBundle(input, passphrase = null, { namespace = null } = {}) {
  const bundle = decodeBundle(input)
  const manifest = bundle.manifest
  if (!manifest || manifest.format !== FORMAT) throw new SyncError('invalid-bundle', '不支持的同步包格式')
  assertNamespace(manifest.namespace)
  if (namespace && manifest.namespace !== namespace) {
    throw new SyncError('namespace-mismatch', `同步包分区 ${manifest.namespace} 与当前分区 ${namespace} 不一致`)
  }
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new SyncError('invalid-manifest', '清单缺少 files')
  }
  assertLimits(manifest.files)
  assertPortableTree(Object.keys(manifest.files))
  let filePayload
  let creds = null
  if (bundle.encrypted) {
    if (typeof passphrase !== 'string' || passphrase.length === 0) throw new SyncError('passphrase-required', '此同步包已加密，需要口令')
    const raw = decryptBuffer(bundle.payload, passphrase, aadFor(manifest.namespace, manifest.rev, 'payload'))
    let inner
    try {
      inner = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new SyncError('invalid-bundle', '加密负载不是合法 JSON')
    }
    filePayload = inner.files
    creds = inner.credentials ?? null
  } else {
    filePayload = bundle.files
    if (manifest.credentials) {
      if (!bundle.credentials) throw new SyncError('invalid-bundle', '清单声明有凭据但缺少凭据信封')
      if (typeof passphrase !== 'string' || passphrase.length === 0) throw new SyncError('passphrase-required', '此同步包凭据已加密，需要口令')
      const raw = decryptBuffer(bundle.credentials, passphrase, aadFor(manifest.namespace, manifest.rev, 'credentials'))
      try {
        creds = JSON.parse(raw.toString('utf8'))
      } catch {
        throw new SyncError('invalid-bundle', '凭据负载不是合法 JSON')
      }
    } else if (bundle.credentials !== undefined) {
      throw new SyncError('invalid-bundle', 'Sync 包包含未声明的凭据')
    }
  }
  if (creds !== null) {
    if (Buffer.byteLength(JSON.stringify(creds), 'utf8') > MAX_CREDENTIALS_BYTES) {
      throw new SyncError('credentials-too-large', `凭据数据超过 ${MAX_CREDENTIALS_BYTES} 字节上限`)
    }
    const sanitized = sanitizeCredentials(creds)
    creds = { refs: sanitized.refs, records: sanitized.records }
    const digest = credentialsDigest(creds)
    if (!manifest.credentials || manifest.credentials.sha256 !== digest) {
      throw new SyncError('bundle-hash-mismatch', '凭据摘要与清单不一致')
    }
  } else if (manifest.credentials) {
    throw new SyncError('invalid-bundle', '清单声明有凭据但无法读取')
  }
  if (!filePayload || typeof filePayload !== 'object' || Array.isArray(filePayload)) throw new SyncError('invalid-bundle', '同步包缺少 files')
  const manifestPaths = Object.keys(manifest.files).sort()
  const payloadPaths = Object.keys(filePayload).sort()
  if (manifestPaths.join('\n') !== payloadPaths.join('\n')) throw new SyncError('bundle-hash-mismatch', '文件列表与清单不一致')
  const files = {}
  for (const rel of manifestPaths) {
    assertSafeRelPath(rel)
    const info = manifest.files[rel]
    const encoded = filePayload[rel]
    if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
      throw new SyncError('invalid-bundle', `文件不是合法 base64：${rel}`)
    }
    const data = Buffer.from(encoded, 'base64')
    if (data.toString('base64') !== encoded) throw new SyncError('invalid-bundle', `文件不是规范 base64：${rel}`)
    if (data.length !== info.bytes) throw new SyncError('bundle-hash-mismatch', `文件大小与清单不一致：${rel}`)
    if (sha256(data) !== info.sha256) throw new SyncError('bundle-hash-mismatch', `文件哈希与清单不一致：${rel}`)
    files[rel] = { data, mtime: safeMtime(info.mtime) }
  }
  const expectRev = computeRev(manifest.namespace, manifest.files, manifest.credentials?.sha256 ?? '')
  if (expectRev !== manifest.rev) throw new SyncError('bundle-hash-mismatch', '同步包 rev 校验失败')
  return { manifest, files, credentials: creds, rev: manifest.rev }
}

// -------------------------------------------------------------------- merge

function mapEntries(input) {
  if (input instanceof Map) return Object.fromEntries(input)
  return input && typeof input === 'object' ? input : {}
}

export function contentEqual(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined
  if (b === null || b === undefined) return false
  return toBuffer(a).equals(toBuffer(b))
}

/**
 * One file three-way merge. base/local/remote are Buffers or null (absent).
 * Returns {status, content, mtime, mtimeLocal, mtimeRemote}.
 */
export function mergeFile({ base = null, local = null, remote = null, mtimeLocal = 0, mtimeRemote = 0 }) {
  const mtL = Number(mtimeLocal) || 0
  const mtR = Number(mtimeRemote) || 0
  if (contentEqual(local, remote)) return { status: 'unchanged', content: local, mtime: mtL || mtR, mtimeLocal: mtL, mtimeRemote: mtR }
  if (contentEqual(local, base)) return { status: 'remote', content: remote, mtime: mtR, mtimeLocal: mtL, mtimeRemote: mtR }
  if (contentEqual(remote, base)) return { status: 'local', content: local, mtime: mtL, mtimeLocal: mtL, mtimeRemote: mtR }
  return {
    status: 'conflict', content: undefined, recommended: mtL >= mtR ? 'local' : 'remote',
    mtimeLocal: mtL, mtimeRemote: mtR,
  }
}

/**
 * Three-way merge over file maps ({path: {data, mtime}} or Map).
 * Resolved results land in `merged`; conflicts are excluded from `merged` and
 * listed with both sides for the UI to resolve.
 */
export function mergeTrees({ base = {}, local = {}, remote = {} } = {}) {
  const b = mapEntries(base)
  const l = mapEntries(local)
  const r = mapEntries(remote)
  const paths = [...new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)])].sort()
  const merged = {}
  const conflicts = []
  const summary = { unchanged: 0, local: 0, remote: 0, conflict: 0 }
  for (const rel of paths) {
    assertSafeRelPath(rel)
    const bv = b[rel] ?? null
    const lv = l[rel] ?? null
    const rv = r[rel] ?? null
    const res = mergeFile({
      base: bv === null ? null : toBuffer(bv),
      local: lv === null ? null : toBuffer(lv),
      remote: rv === null ? null : toBuffer(rv),
      mtimeLocal: mtimeOf(lv),
      mtimeRemote: mtimeOf(rv),
    })
    summary[res.status] += 1
    if (res.status === 'conflict') {
      conflicts.push({
        path: rel,
        base: bv === null ? null : toBuffer(bv),
        local: lv === null ? null : toBuffer(lv),
        remote: rv === null ? null : toBuffer(rv),
        mtimeBase: mtimeOf(bv),
        mtimeLocal: res.mtimeLocal,
        mtimeRemote: res.mtimeRemote,
        recommended: res.recommended,
      })
    } else if (res.content !== null) {
      merged[rel] = { data: toBuffer(res.content), mtime: res.mtime }
    } else {
      merged[rel] = { data: null, mtime: res.mtime }
    }
  }
  return { merged, conflicts, summary }
}
