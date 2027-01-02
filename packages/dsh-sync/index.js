import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, statSync, watch, writeFileSync, utimesSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { homedir, hostname } from 'node:os'
import { randomBytes, randomUUID } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import {
  MAX_FILE_BYTES, SyncError,
  assertAllowedRel, assertPortableTree, assertSafeRelPath, buildBundle, contentEqual,
  hasCredentials, isDeniedRef, mergeTrees, namespaceForAccount,
  namespaceForWorkspace, parseBundle, sanitizeCredentials, scanSecrets, scanSelection,
  safeMtime, selectRecordKeys, sha256, toBuffer,
} from './lib.js'
import {
  GIT_TOKEN_RECORD, LAN_CODE_RECORD, LAN_PAIRING_RECORD,
  createGitTransport, createLanClientTransport, createLanTransport, createRunner, discoverLanPeers,
  createSshTransport, generateLanIdentity, generatePairingCode, isValidPairingCode, normalizePairingCode,
} from './adapters.js'

export const name = 'dsh-sync'
export const REMOTE_SERVICE = 'dshSync'
export const REMOTE_MARKER = '@deepseek-ai/dsh-typert-protocol/remote-methods'
export const SYNC_DIR = 'dsh-sync'

export const DEFAULTS = {
  profiles: ['desktop'],
  credentialsEnabled: false,
  credentialRefs: [],
  credentialRecords: [],
  encryptConfig: false,
  autoSync: false,
  autoSyncIntervalSec: 30,
  localIntervalSec: 30,
  gitEnabled: false,
  gitRemoteUrl: '',
  gitBranch: 'dsh-sync',
  gitAuth: 'auto',
  gitIdentityFile: '',
  sshEnabled: false,
  sshTarget: '',
  sshRemoteDir: '~/.dsh-sync',
  sshIdentityFile: '',
  sshPort: 22,
  lanEnabled: false,
  lanPort: 53821,
  lanDiscoveryPort: 53822,
  lanName: '',
  exportDir: '',
  workspaceId: '',
}

export const Config = Schema.object({
  profiles: Schema.array(Schema.string()).default(['desktop']).volatile().description('要同步的 profile 名称列表'),
  credentialsEnabled: Schema.boolean().default(false).volatile().description('同步用户显式列入白名单的凭据（需要先解锁同步口令）'),
  credentialRefs: Schema.array(Schema.string()).default([]).volatile().description('要导出的凭据引用名列表（如 MAGPIE_GATEWAY_KEY）'),
  credentialRecords: Schema.array(Schema.string()).default([]).volatile().description('要导出的凭据记录键列表（设备绑定记录永不导出）'),
  encryptConfig: Schema.boolean().default(false).volatile().description('整包加密配置（默认只单独加密凭据）'),
  autoSync: Schema.boolean().default(false).volatile().description('启用定时自动同步'),
  autoSyncIntervalSec: Schema.natural().min(1).default(30).volatile().description('自动同步间隔（秒）'),
  localIntervalSec: Schema.natural().min(1).default(30).volatile().description('兼容保留：本地变更检查间隔（秒）'),
  gitEnabled: Schema.boolean().default(false).volatile().description('启用私有 Git 仓库通道'),
  gitRemoteUrl: Schema.string().default('').volatile().description('Git 远端地址（HTTPS 或 SSH）'),
  gitBranch: Schema.string().default('dsh-sync').volatile().description('Git 专用分支（默认 dsh-sync，避免写入主分支）'),
  gitAuth: Schema.union(['auto', 'token', 'ssh', 'none']).default('auto').volatile().description('Git 认证方式'),
  gitIdentityFile: Schema.string().default('').volatile().description('Git SSH 私钥文件（可选）'),
  sshEnabled: Schema.boolean().default(false).volatile().description('启用通用 SSH 文件通道'),
  sshTarget: Schema.string().default('').volatile().description('SSH 目标：user@host 或 ~/.ssh/config 别名'),
  sshRemoteDir: Schema.string().default('~/.dsh-sync').volatile().description('SSH 远端存储目录'),
  sshIdentityFile: Schema.string().default('').volatile().description('SSH 私钥文件（可选）'),
  sshPort: Schema.natural().min(1).max(65535).default(22).volatile().description('SSH 端口'),
  lanEnabled: Schema.boolean().default(false).volatile().description('本机作为局域网共享源托管同步数据'),
  lanPort: Schema.natural().min(0).max(65535).default(53821).volatile().description('局域网 HTTP 端口'),
  lanDiscoveryPort: Schema.natural().min(0).max(65535).default(53822).volatile().description('局域网 UDP 发现端口'),
  lanName: Schema.string().default('').volatile().description('局域网显示名（留空用主机名）'),
  exportDir: Schema.string().default('').volatile().description('本地导出目录（留空用 <DSH_HOME>/dsh-sync/exports）'),
  workspaceId: Schema.string().default('').volatile().description('未登录时的共享工作区标识；多台设备填相同值以共享分区（留空则使用本机随机 ID）'),
})

function valueOf(raw, fallback) {
  if (raw && typeof raw.get === 'function') raw = raw.get()
  return raw === undefined ? fallback : raw
}

export function normalizeConfig(config) {
  const get = (key) => valueOf(config?.[key], DEFAULTS[key])
  const str = (key) => String(get(key) ?? '').trim()
  let profiles = get('profiles')
  if (!Array.isArray(profiles)) profiles = DEFAULTS.profiles
  profiles = [...new Set(profiles.map((p) => String(p).trim()).filter((p) => /^[A-Za-z0-9._-]+$/.test(p) && p !== '.' && p !== '..'))]
  const gitAuth = ['auto', 'token', 'ssh', 'none'].includes(get('gitAuth')) ? get('gitAuth') : 'auto'
  const namePart = str('lanName') || hostname()
  const portOf = (key, fallback, min) => {
    const value = Number(get(key))
    return Number.isInteger(value) && value >= min && value <= 65535 ? value : fallback
  }
  return {
    profiles,
    credentialsEnabled: Boolean(get('credentialsEnabled')),
    credentialRefs: [...new Set((Array.isArray(get('credentialRefs')) ? get('credentialRefs') : []).map((s) => String(s).trim()).filter(Boolean))],
    credentialRecords: [...new Set((Array.isArray(get('credentialRecords')) ? get('credentialRecords') : []).map((s) => String(s).trim()).filter(Boolean))],
    encryptConfig: Boolean(get('encryptConfig')),
    autoSync: Boolean(get('autoSync')),
    autoSyncIntervalSec: Math.max(1, Number(get('autoSyncIntervalSec')) || 30),
    localIntervalSec: Math.max(1, Number(get('localIntervalSec')) || 30),
    gitEnabled: Boolean(get('gitEnabled')),
    gitRemoteUrl: str('gitRemoteUrl'),
    gitBranch: str('gitBranch') || 'dsh-sync',
    gitAuth,
    gitIdentityFile: str('gitIdentityFile'),
    sshEnabled: Boolean(get('sshEnabled')),
    sshTarget: str('sshTarget'),
    sshRemoteDir: str('sshRemoteDir') || '~/.dsh-sync',
    sshIdentityFile: str('sshIdentityFile'),
    sshPort: Math.min(65535, Math.max(1, Number(get('sshPort')) || 22)),
    lanEnabled: Boolean(get('lanEnabled')),
    lanPort: portOf('lanPort', 53821, 0),
    lanDiscoveryPort: portOf('lanDiscoveryPort', 53822, 0),
    lanName: namePart,
    exportDir: str('exportDir'),
    workspaceId: str('workspaceId'),
  }
}

// ------------------------------------------------------------------ helpers

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function atomicWrite(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

function writeLocalFile(abs, data, mtime = 0) {
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = `${abs}.dsh-sync.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, data)
  const safe = safeMtime(mtime)
  if (safe > 0) {
    const d = new Date(safe)
    utimesSync(tmp, d, d)
  }
  renameSync(tmp, abs)
}

function safeJoin(homeDir, rel) {
  assertSafeRelPath(rel)
  const home = resolve(homeDir)
  const abs = resolve(home, rel)
  if (abs !== home && !abs.startsWith(home + sep)) throw new SyncError('unsafe-path', `路径越界：${rel}`)
  // Never let a symlink inside the sync root redirect a write outside it (or
  // follow an attacker-controlled link to overwrite another local file). Walk
  // every existing component from the root; a missing component ends the walk.
  let current = home
  for (const part of rel.split('/')) {
    current = join(current, part)
    let info
    try { info = lstatSync(current) } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') break
      throw error
    }
    if (info.isSymbolicLink()) throw new SyncError('unsafe-path', `路径包含符号链接，拒绝访问：${rel}`)
  }
  return abs
}

function getField(record, ...keys) {
  if (!record || typeof record !== 'object') return undefined
  for (const key of keys) {
    if (record[key] !== undefined) return record[key]
    if (record.payload && record.payload[key] !== undefined) return record.payload[key]
  }
  return undefined
}

function treeContentMap(tree) {
  const out = {}
  for (const [rel, entry] of Object.entries(tree || {})) {
    const data = entry?.data ?? null
    if (data !== null) out[rel] = toBuffer(entry)
  }
  return out
}

function sameContent(a, b) {
  const ma = treeContentMap(a)
  const mb = treeContentMap(b)
  const ka = Object.keys(ma).sort()
  const kb = Object.keys(mb).sort()
  if (ka.length !== kb.length) return false
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i] !== kb[i]) return false
    if (!ma[ka[i]].equals(mb[kb[i]])) return false
  }
  return true
}

function toPublicError(error) {
  if (error instanceof SyncError) return { code: error.code, message: error.message }
  const message = String(error?.message ?? error ?? '未知错误')
  return { code: 'internal', message }
}

async function settle(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error: toPublicError(error) }
  }
}

export const METHODS = [
  'status', 'probeChannels', 'lock', 'generateLanCode', 'lanPeers', 'unpairLan', 'clearGitToken',
  'syncNow', 'exportBundle', 'importBundle', 'unlock', 'applyPendingCredentials', 'pairLan',
  'resolveConflict', 'resolveAllConflicts', 'setGitToken',
]

// ------------------------------------------------------------------ engine

export function createSyncEngine({ ctx = null, config = {}, options = {} } = {}) {
  const homeDir = options.homeDir ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const stateDir = join(homeDir, SYNC_DIR)
  const stateFile = join(stateDir, 'state.json')
  const baseRoot = join(stateDir, 'base')
  const conflictsRoot = join(stateDir, 'conflicts')
  const backupsRoot = join(stateDir, 'backups')
  const logger = options.logger ?? ctx?.logger
  const runner = options.runner ?? createRunner()

  let state = null
  let sessionPassphrase = null
  let pendingCredentials = null
  let lanServer = null
  let lanServerKey = null
  let disposed = false
  let timer = null
  let timerMs = null
  let supervisor = null
  let watchTimer = null
  let ignoreWatchUntil = 0
  let watchers = []
  let chain = Promise.resolve()

  function logWarn(message) {
    try {
      if (typeof logger?.warn === 'function') logger.warn(`dsh-sync: ${message}`)
      else if (typeof logger?.warning === 'function') logger.warning(`dsh-sync: ${message}`)
      else if (typeof logger?.info === 'function') logger.info(`dsh-sync: ${message}`)
    } catch { /* logging must never fail a sync */ }
  }

  function exclusive(fn) {
    const run = chain.then(fn, fn)
    chain = run.then(() => {}, () => {})
    return run
  }

  function ensureState() {
    if (state) return state
    let loaded = null
    if (existsSync(stateFile)) {
      try { loaded = JSON.parse(readFileSync(stateFile, 'utf8')) } catch { loaded = null }
    }
    if (loaded && typeof loaded === 'object' && typeof loaded.workspaceId === 'string' && loaded.workspaceId) {
      state = loaded
      if (state.version !== 1) state.version = 1
    } else {
      if (existsSync(stateFile)) {
        // Never silently overwrite an unreadable state file: keep the bytes for
        // recovery before starting with a fresh workspace id.
        try {
          mkdirSync(stateDir, { recursive: true })
          renameSync(stateFile, `${stateFile}.corrupt-${Date.now()}`)
        } catch (error) {
          logWarn(`无法备份损坏的状态文件：${error?.message ?? error}`)
        }
      }
      state = { version: 1, workspaceId: randomUUID() }
    }
    if (!state.deviceId) state.deviceId = null
    if (!state.base || typeof state.base !== 'object') state.base = {}
    if (!state.conflicts || !Array.isArray(state.conflicts)) state.conflicts = []
    if (!state.channels || typeof state.channels !== 'object') state.channels = {}
    return state
  }

  function saveState() {
    const st = ensureState()
    mkdirSync(stateDir, { recursive: true })
    atomicWrite(stateFile, JSON.stringify(st, null, 2))
  }

  function cfgNow() {
    return normalizeConfig(config)
  }

  function credentialsService() {
    if (options.credentials) return options.credentials
    try {
      return typeof ctx?.get === 'function' ? ctx.get('credentials') ?? null : null
    } catch {
      return null
    }
  }

  async function unwrapRefValue(raw) {
    const out = await Promise.resolve(raw)
    if (out === undefined || out === null) return undefined
    if (typeof out === 'object' && 'value' in out) return out.value
    return out
  }

  async function resolveNamespaceInfo() {
    const cfg = cfgNow()
    let userId = null
    try {
      let session = null
      if (typeof options.getPlatformSession === 'function') {
        session = await options.getPlatformSession()
      } else {
        let account = null
        try {
          account = ctx?.deepseekAccount ?? (typeof ctx?.get === 'function' ? ctx.get('deepseekAccount') : null)
        } catch { /* optional service */ }
        if (account && typeof account.getPlatformSession === 'function') session = await account.getPlatformSession()
      }
      if (session && typeof session === 'object' && typeof session.userId === 'string' && session.userId) userId = session.userId
    } catch { /* fall back to workspace */ }
    if (userId) return { namespace: namespaceForAccount(userId), source: 'account' }
    if (cfg.workspaceId) return { namespace: namespaceForWorkspace(`config:${cfg.workspaceId}`), source: 'workspace-config' }
    return { namespace: namespaceForWorkspace(ensureState().workspaceId), source: 'workspace-local' }
  }

  async function resolveDeviceId() {
    const st = ensureState()
    if (typeof st.deviceId === 'string' && st.deviceId) return st.deviceId
    let identity = null
    try {
      let account = null
      try {
        account = ctx?.deepseekAccount ?? (typeof ctx?.get === 'function' ? ctx.get('deepseekAccount') : null)
      } catch { /* optional service */ }
      if (account && typeof account.getDeviceIdentity === 'function') identity = await account.getDeviceIdentity()
    } catch { /* fall back to random identity */ }
    const raw = typeof identity === 'string' ? identity : identity ? JSON.stringify(identity) : randomUUID()
    st.deviceId = `d-${sha256(`dsh-sync/1:device:${raw}`).slice(0, 16)}`
    saveState()
    return st.deviceId
  }

  function readLocalSelection(cfg) {
    const files = {}
    for (const rel of scanSelection(homeDir, cfg.profiles)) {
      assertAllowedRel(rel, cfg.profiles)
      const abs = safeJoin(homeDir, rel)
      let info
      try { info = statSync(abs) } catch { continue }
      if (!info.isFile()) continue
      if (info.size > MAX_FILE_BYTES) throw new SyncError('file-too-large', `文件超过 8 MiB 上限：${rel}`)
      files[rel] = { data: readFileSync(abs), mtime: Math.trunc(info.mtimeMs) }
    }
    return files
  }

  function baseDirFor(ns) {
    return join(baseRoot, ns)
  }

  function loadBaseFiles(st, ns) {
    const entry = st.base[ns]
    if (!entry || !entry.files) return {}
    const root = baseDirFor(ns)
    const out = {}
    for (const [rel, info] of Object.entries(entry.files)) {
      try {
        out[rel] = { data: readFileSync(safeJoin(root, rel)), mtime: safeMtime(info?.mtime) }
      } catch { /* missing base copy is treated as absent */ }
    }
    return out
  }

  function writeBase(st, ns, files, rev) {
    const root = baseDirFor(ns)
    rmSync(root, { recursive: true, force: true })
    const meta = {}
    for (const [rel, entry] of Object.entries(files)) {
      if (entry === null || entry === undefined) continue
      const data = toBuffer(entry)
      const abs = safeJoin(root, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, data)
      meta[rel] = { sha256: sha256(data), bytes: data.length, mtime: safeMtime(entry.mtime) }
    }
    st.base[ns] = { rev: rev ?? null, files: meta }
  }

  function clearConflicts(st, ns) {
    for (const item of st.conflicts.filter((c) => c.namespace === ns)) {
      rmSync(join(conflictsRoot, item.id), { recursive: true, force: true })
    }
    st.conflicts = st.conflicts.filter((c) => c.namespace !== ns)
  }

  function listConflicts(st, ns) {
    return st.conflicts.filter((c) => c.namespace === ns).map((c) => ({
      id: c.id, path: c.path, remoteRev: c.remoteRev,
      mtimeLocal: c.mtimeLocal, mtimeRemote: c.mtimeRemote,
      recommended: c.recommended, createdAt: c.createdAt,
    }))
  }

  function recordConflicts(st, ns, rev, conflicts) {
    clearConflicts(st, ns)
    for (const item of conflicts) {
      const id = sha256(`${ns}:${rev}:${item.path}`).slice(0, 16)
      const dir = join(conflictsRoot, id)
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      if (item.local !== null) writeFileSync(join(dir, 'local'), item.local)
      if (item.remote !== null) writeFileSync(join(dir, 'remote'), item.remote)
      if (item.base !== null) writeFileSync(join(dir, 'base'), item.base)
      st.conflicts.push({
        id, path: item.path, namespace: ns, remoteRev: rev,
        mtimeLocal: item.mtimeLocal, mtimeRemote: item.mtimeRemote,
        recommended: item.recommended, createdAt: Date.now(),
      })
    }
  }

  function directoryWillClear(absDir, relDir, deletions) {
    let entries
    try { entries = readdirSync(absDir, { withFileTypes: true }) } catch { return false }
    // Only a directory whose entire content is scheduled for deletion is
    // replaceable by a file. Untracked/empty directories are left alone.
    if (entries.length === 0) return false
    for (const entry of entries) {
      if (entry.isSymbolicLink()) return false
      const relChild = `${relDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (!directoryWillClear(join(absDir, entry.name), relChild, deletions)) return false
      } else if (!entry.isFile() || !deletions.has(relChild)) {
        return false
      }
    }
    return true
  }

  function pruneEmptyParents(abs, homeDir) {
    const home = resolve(homeDir)
    let dir = dirname(abs)
    while (dir !== home && dir.startsWith(home + sep)) {
      try { rmdirSync(dir) } catch { break }
      dir = dirname(dir)
    }
  }

  function applyMergeToDisk(st, ns, merged, localFiles) {
    const changed = []
    const writes = []
    const deletions = new Set()
    for (const [rel, out] of Object.entries(merged)) {
      const cur = localFiles[rel]?.data ?? null
      const target = out?.data ?? null
      if (!contentEqual(cur, target)) changed.push(rel)
      if (target === null || target === undefined) {
        if (cur !== null) deletions.add(rel)
      } else if (cur === null || !cur.equals(target)) {
        writes.push(rel)
      }
    }
    // Reject everything that cannot be materialized on a case-insensitive /
    // Windows filesystem before taking a backup or touching a local file.
    assertPortableTree(Object.keys(merged).filter((rel) => (merged[rel]?.data ?? null) !== null))
    // Validate the complete write plan up front so a collision cannot leave a
    // half-merged tree on disk.
    for (const rel of writes) {
      safeJoin(homeDir, rel)
      const parts = rel.split('/')
      let current = homeDir
      for (let i = 0; i < parts.length; i += 1) {
        current = join(current, parts[i])
        let info
        try { info = lstatSync(current) } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') break
          throw error
        }
        if (info.isSymbolicLink()) throw new SyncError('unsafe-path', `目标路径包含符号链接：${rel}`)
        const relPart = parts.slice(0, i + 1).join('/')
        const isLast = i === parts.length - 1
        if (info.isDirectory()) {
          if (!isLast) continue
          // A directory can only be replaced by a file when every entry in it
          // is a file this same merge is deleting (a base type change).
          if (!directoryWillClear(current, relPart, deletions)) {
            throw new SyncError('path-collision', `目标路径被目录占用且目录不在本次删除范围：${rel}`)
          }
        } else if (info.isFile()) {
          if (isLast) continue
          if (!deletions.has(relPart)) {
            throw new SyncError('path-collision', `目标路径的父级被未删除的文件占用：${relPart} ↔ ${rel}`)
          }
        } else {
          throw new SyncError('path-collision', `目标路径被非普通文件占用：${relPart}`)
        }
      }
    }
    for (const rel of deletions) {
      const abs = safeJoin(homeDir, rel)
      let info
      try { info = lstatSync(abs) } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
        throw error
      }
      if (!info.isFile()) throw new SyncError('path-collision', `待删除路径已不是普通文件：${rel}`)
    }
    if (changed.length > 0) {
      const backupDir = join(backupsRoot, ns, `${Date.now()}-${randomBytes(3).toString('hex')}`)
      for (const rel of changed) {
        if (!localFiles[rel]) continue
        const abs = safeJoin(backupDir, rel)
        mkdirSync(dirname(abs), { recursive: true })
        writeFileSync(abs, localFiles[rel].data)
      }
    }
    for (const rel of deletions) {
      const abs = safeJoin(homeDir, rel)
      try { rmSync(abs, { force: true }) } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      }
      pruneEmptyParents(abs, homeDir)
    }
    for (const rel of writes) {
      const abs = safeJoin(homeDir, rel)
      writeLocalFile(abs, merged[rel].data, merged[rel].mtime)
    }
    return changed.length
  }

  async function collectExportCredentials(cfg) {
    if (!cfg.credentialsEnabled) return null
    const svc = credentialsService()
    if (!svc) throw new SyncError('credentials-unavailable', '已启用凭据同步，但凭据服务不可用')
    const refs = {}
    for (const ref of cfg.credentialRefs) {
      if (isDeniedRef(ref)) continue
      try {
        const value = await unwrapRefValue(svc.resolve(ref))
        if (value !== undefined && value !== null) refs[ref] = value
      } catch { /* individual ref lookup errors do not abort the export */ }
    }
    const records = []
    for (const key of selectRecordKeys(cfg.credentialRecords).allowed) {
      try {
        const record = await Promise.resolve(svc.readRecord(key))
        if (record !== undefined && record !== null) records.push({ key, record })
      } catch { /* ignore per-record read errors */ }
    }
    const sanitized = sanitizeCredentials({ refs, records })
    return hasCredentials(sanitized) ? { refs: sanitized.refs, records: sanitized.records } : null
  }

  async function applyCredentialsToStore(creds, { overwrite, cfg }) {
    const svc = credentialsService()
    if (!svc) throw new SyncError('credentials-unavailable', '凭据服务不可用')
    const sanitized = sanitizeCredentials(creds)
    const out = { refs: { written: [], skipped: [] }, records: { written: [], skipped: [] } }
    const allowRefs = new Set(cfg.credentialRefs.filter((ref) => !isDeniedRef(ref)))
    for (const [ref, value] of Object.entries(sanitized.refs)) {
      if (!allowRefs.has(ref)) { out.refs.skipped.push({ ref, reason: 'not-allowed' }); continue }
      let existing
      try { existing = await unwrapRefValue(svc.resolve(ref)) } catch { existing = undefined }
      if (existing !== undefined && existing !== null && !overwrite) { out.refs.skipped.push({ ref, reason: 'exists' }); continue }
      if (typeof svc.set !== 'function') throw new SyncError('credentials-unavailable', '凭据服务不支持写入引用')
      await svc.set(ref, value)
      out.refs.written.push(ref)
    }
    const allowRecords = new Set(selectRecordKeys(cfg.credentialRecords).allowed)
    for (const item of sanitized.records) {
      if (!allowRecords.has(item.key)) { out.records.skipped.push({ key: item.key, reason: 'not-allowed' }); continue }
      let existing
      try { existing = await Promise.resolve(svc.readRecord(item.key)) } catch { existing = undefined }
      if (existing !== undefined && existing !== null && !overwrite) { out.records.skipped.push({ key: item.key, reason: 'exists' }); continue }
      if (typeof svc.modifyRecord !== 'function') throw new SyncError('credentials-unavailable', '凭据服务不支持写入记录')
      await svc.modifyRecord(item.key, async () => item.record)
      out.records.written.push(item.key)
    }
    return out
  }

  async function readGitToken() {
    const svc = credentialsService()
    if (!svc) return null
    try {
      const rec = await Promise.resolve(svc.readRecord(GIT_TOKEN_RECORD))
      const token = getField(rec, 'token')
      return typeof token === 'string' && token ? token : null
    } catch { return null }
  }

  async function readLanCode() {
    const svc = credentialsService()
    if (!svc) return null
    try {
      const rec = await Promise.resolve(svc.readRecord(LAN_CODE_RECORD))
      const code = normalizePairingCode(String(getField(rec, 'code') ?? ''))
      const issuedAt = Number(getField(rec, 'issuedAt'))
      if (!isValidPairingCode(code) || !Number.isFinite(issuedAt) || issuedAt <= 0) return null
      return { code, issuedAt }
    } catch { return null }
  }

  async function readLanPairing() {
    const svc = credentialsService()
    if (!svc) return null
    try {
      const rec = await Promise.resolve(svc.readRecord(LAN_PAIRING_RECORD))
      const payload = rec?.payload && typeof rec.payload === 'object' ? rec.payload : rec
      if (!payload || typeof payload !== 'object') return null
      const host = String(payload.host ?? '').trim()
      const port = Number(payload.port)
      const clientPub = String(payload.clientPub ?? '')
      const clientPrivateKey = String(payload.clientPrivateKey ?? '')
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !clientPub || !clientPrivateKey) return null
      return { host, port, clientPub, clientPrivateKey }
    } catch { return null }
  }

  async function ensureLan(cfg, nsInfo) {
    if (lanServer && lanServerKey && (lanServerKey.ns !== nsInfo.namespace || lanServerKey.port !== cfg.lanPort || lanServerKey.discoveryPort !== cfg.lanDiscoveryPort)) {
      await stopLan()
    }
    if (!lanServer) {
      const extra = options.lanOptions ?? {}
      const candidate = createLanTransport({
        namespace: nsInfo.namespace,
        deviceId: await resolveDeviceId(),
        name: cfg.lanName || hostname(),
        stateDir,
        httpPort: extra.httpPort ?? cfg.lanPort,
        discoveryPort: extra.discoveryPort ?? cfg.lanDiscoveryPort,
        announceMs: extra.announceMs ?? 5000,
        broadcastAddr: extra.broadcastAddr ?? null,
        getCode: async () => {
          try { return await readLanCode() } catch { return null }
        },
        onConsumeCode: async (code) => {
          try {
            const svc = credentialsService()
            if (!svc || typeof svc.deleteRecord !== 'function') return
            const rec = await Promise.resolve(svc.readRecord(LAN_CODE_RECORD))
            const current = normalizePairingCode(String(getField(rec, 'code') ?? ''))
            if (current === normalizePairingCode(code)) await svc.deleteRecord(LAN_CODE_RECORD)
          } catch { /* the host state also marks the code used */ }
        },
        logger,
      })
      try {
        await candidate.start()
      } catch (error) {
        try { await candidate.stop() } catch { /* ignore */ }
        throw error
      }
      lanServer = candidate
      lanServerKey = { ns: nsInfo.namespace, port: cfg.lanPort, discoveryPort: cfg.lanDiscoveryPort }
    }
    return lanServer
  }

  async function stopLan() {
    if (!lanServer) return
    try { await lanServer.stop() } catch { /* ignore */ }
    lanServer = null
    lanServerKey = null
  }

  function makeStoreAdapter(ns, server) {
    return {
      async probe() { return { ok: true } },
      async pull() {
        const cur = server.readLocalRemote()
        return { ok: true, bundle: cur.bytes ?? null, expected: cur.rev ?? null }
      },
      async push(bytes, { rev, expected } = {}) {
        const cur = server.readLocalRemote()
        if ((expected ?? null) !== (cur.rev ?? null)) {
          return { ok: false, error: { code: 'remote-conflict', message: '对端内容已变化，请先同步后再重试' } }
        }
        server.writeLocalRemote(Buffer.from(bytes), rev)
        return { ok: true, rev }
      },
    }
  }

  async function adapterFor(channel, cfg, nsInfo) {
    const injected = options.adapters?.[channel]
    if (injected) return injected
    if (channel === 'git') {
      if (!cfg.gitEnabled) throw new SyncError('git-disabled', 'Git 通道未启用')
      if (!cfg.gitRemoteUrl) throw new SyncError('git-remote-missing', '未配置 Git 远端地址')
      return createGitTransport({
        runner, namespace: nsInfo.namespace, remoteUrl: cfg.gitRemoteUrl, branch: cfg.gitBranch,
        auth: cfg.gitAuth, identityFile: cfg.gitIdentityFile, getToken: () => readGitToken(),
      })
    }
    if (channel === 'ssh') {
      if (!cfg.sshEnabled) throw new SyncError('ssh-disabled', 'SSH 通道未启用')
      if (!cfg.sshTarget) throw new SyncError('ssh-target-missing', '未配置 SSH 目标')
      return createSshTransport({
        runner, namespace: nsInfo.namespace, target: cfg.sshTarget,
        remoteDir: cfg.sshRemoteDir, identityFile: cfg.sshIdentityFile, port: cfg.sshPort,
      })
    }
    if (channel === 'lan') {
      if (cfg.lanEnabled) return makeStoreAdapter(nsInfo.namespace, await ensureLan(cfg, nsInfo))
      const pairing = await readLanPairing()
      if (!pairing) throw new SyncError('lan-not-configured', '未启用局域网托管，也未配对局域网对端（未登录时两端需配置相同 workspaceId）')
      return createLanClientTransport({
        namespace: nsInfo.namespace, peer: { host: pairing.host, port: pairing.port },
        pairing: { clientPub: pairing.clientPub, clientPrivateKey: pairing.clientPrivateKey },
        deviceId: await resolveDeviceId(),
      })
    }
    throw new SyncError('unknown-channel', `未知通道：${channel}`)
  }

  async function buildBundleFor(files, parentRev) {
    const cfg = cfgNow()
    if (!cfg.encryptConfig) {
      const findings = scanSecrets(files)
      if (findings.length > 0) {
        throw new SyncError('secret-in-config', `配置中发现明文敏感信息（${findings.map((f) => `${f.path}:${f.kind}`).join(', ')}）；请先清理或开启整包加密`)
      }
    }
    const creds = await collectExportCredentials(cfg)
    const nsInfo = await resolveNamespaceInfo()
    const bytes = buildBundle({
      namespace: nsInfo.namespace, deviceId: await resolveDeviceId(), files, credentials: creds,
      parentRev: parentRev ?? null, passphrase: sessionPassphrase, encryptConfig: cfg.encryptConfig,
    })
    const parsed = parseBundle(bytes, sessionPassphrase, { namespace: nsInfo.namespace })
    return { bytes, rev: parsed.rev, namespace: nsInfo.namespace, encrypted: cfg.encryptConfig, credentialsIncluded: Boolean(parsed.credentials) }
  }

  async function syncChannelValue(channel, cfg) {
    if (!['git', 'ssh', 'lan'].includes(channel)) throw new SyncError('unsupported-channel', `不支持的同步通道：${channel}`)
    const st = ensureState()
    const nsInfo = await resolveNamespaceInfo()
    const ns = nsInfo.namespace
    if (st.conflicts.some((c) => c.namespace === ns)) {
      throw new SyncError('conflicts-pending', '存在未解决的冲突，请先解决（可选择 local / remote / recommended）')
    }
    const adapter = await adapterFor(channel, cfg, nsInfo)
    const pull = await adapter.pull()
    if (!pull || pull.ok !== true) {
      throw new SyncError(pull?.error?.code ?? 'pull-failed', pull?.error?.message ?? '拉取失败')
    }
    if (pull.bundle) {
      const parsed = parseBundle(pull.bundle, sessionPassphrase, { namespace: ns })
      for (const rel of Object.keys(parsed.files)) assertAllowedRel(rel, cfg.profiles)
      if (parsed.credentials) pendingCredentials = parsed.credentials
      const baseFiles = loadBaseFiles(st, ns)
      const localFiles = readLocalSelection(cfg)
      const { merged, conflicts, summary } = mergeTrees({ base: baseFiles, local: localFiles, remote: parsed.files })
      if (conflicts.length > 0) {
        recordConflicts(st, ns, parsed.rev, conflicts)
        saveState()
        return { status: 'conflicts', summary, conflicts: listConflicts(st, ns), rev: parsed.rev }
      }
      ignoreWatchUntil = Date.now() + 2000
      const changed = applyMergeToDisk(st, ns, merged, localFiles)
      // Base tracks the remote snapshot that was pulled. Local-only outcomes of
      // the merge stay visible as local changes until a push succeeds.
      writeBase(st, ns, parsed.files, parsed.rev)
      if (sameContent(merged, parsed.files)) {
        st.channels[channel] = { lastSyncAt: Date.now(), lastError: null }
        saveState()
        return { status: 'synced', direction: changed > 0 ? 'pulled' : 'up-to-date', changed, summary, rev: parsed.rev }
      }
      const filesForPush = {}
      for (const [rel, out] of Object.entries(merged)) {
        if (out?.data !== null && out?.data !== undefined) filesForPush[rel] = { data: out.data, mtime: out.mtime }
      }
      let built
      try {
        built = await buildBundleFor(filesForPush, parsed.rev)
      } catch (error) {
        const err = toPublicError(error)
        st.channels[channel] = { lastSyncAt: Date.now(), lastError: err.message }
        saveState()
        return { status: 'merged', direction: 'pulled', changed, summary, rev: parsed.rev, push: { ok: false, error: err } }
      }
      ignoreWatchUntil = Date.now() + 2000
      const pushed = await adapter.push(built.bytes, { rev: built.rev, expected: pull.expected ?? null })
      if (pushed?.ok === true) {
        writeBase(st, ns, filesForPush, built.rev)
        st.channels[channel] = { lastSyncAt: Date.now(), lastError: null }
        saveState()
        ignoreWatchUntil = Date.now() + 2000
        return { status: 'synced', direction: 'both', changed, summary, rev: built.rev }
      }
      const perr = { code: pushed?.error?.code ?? 'push-failed', message: pushed?.error?.message ?? '推送失败' }
      st.channels[channel] = { lastSyncAt: Date.now(), lastError: perr.message }
      saveState()
      return { status: 'merged', direction: 'pulled', changed, summary, rev: parsed.rev, push: { ok: false, error: perr } }
    }
    const filesForPush = readLocalSelection(cfg)
    const built = await buildBundleFor(filesForPush, null)
    const pushed = await adapter.push(built.bytes, { rev: built.rev, expected: pull.expected ?? null })
    if (pushed?.ok !== true) {
      throw new SyncError(pushed?.error?.code ?? 'push-failed', pushed?.error?.message ?? '推送失败')
    }
    ignoreWatchUntil = Date.now() + 2000
    writeBase(st, ns, filesForPush, built.rev)
    st.channels[channel] = { lastSyncAt: Date.now(), lastError: null }
    saveState()
    return {
      status: 'synced', direction: 'pushed', changed: 0,
      summary: { unchanged: 0, local: Object.keys(filesForPush).length, remote: 0, conflict: 0 }, rev: built.rev,
    }
  }

  async function rawSyncChannel(channel, cfg) {
    try {
      return { channel, ok: true, ...(await syncChannelValue(channel, cfg)) }
    } catch (error) {
      return { channel, ok: false, error: toPublicError(error) }
    }
  }

  async function rawSyncAll(cfg) {
    const channels = []
    if (cfg.gitEnabled || options.adapters?.git) channels.push('git')
    if (cfg.sshEnabled || options.adapters?.ssh) channels.push('ssh')
    let pairing = null
    try { pairing = await readLanPairing() } catch { /* ignore */ }
    if (cfg.lanEnabled || options.adapters?.lan || pairing) channels.push('lan')
    const results = []
    for (const channel of channels) results.push(await rawSyncChannel(channel, cfg))
    return results
  }

  function applyResolution(st, id, choice) {
    const idx = st.conflicts.findIndex((c) => c.id === id)
    if (idx < 0) throw new SyncError('conflict-not-found', '冲突不存在或已处理')
    if (!['local', 'remote', 'recommended'].includes(choice)) throw new SyncError('invalid-choice', 'choice 必须是 local、remote 或 recommended')
    const c = st.conflicts[idx]
    const dir = join(conflictsRoot, id)
    const localBuf = existsSync(join(dir, 'local')) ? readFileSync(join(dir, 'local')) : null
    const remoteBuf = existsSync(join(dir, 'remote')) ? readFileSync(join(dir, 'remote')) : null
    const side = choice === 'recommended' ? c.recommended : choice
    const chosen = side === 'local' ? localBuf : remoteBuf
    const abs = safeJoin(homeDir, c.path)
    if (chosen === null) rmSync(abs, { force: true })
    else writeLocalFile(abs, chosen, Date.now())
    // Base takes the remote side: a kept local file then looks like a local change to push,
    // while a taken remote file equals remote and stays quiet.
    const baseFiles = loadBaseFiles(st, c.namespace)
    if (remoteBuf === null) delete baseFiles[c.path]
    else baseFiles[c.path] = { data: remoteBuf, mtime: c.mtimeRemote ?? 0 }
    writeBase(st, c.namespace, baseFiles, st.base[c.namespace]?.rev ?? null)
    rmSync(dir, { recursive: true, force: true })
    st.conflicts.splice(idx, 1)
    ignoreWatchUntil = Date.now() + 2000
    return c
  }

  // -------------------------------------------------------------- background

  function supervise() {
    if (disposed) return
    let cfg
    try { cfg = cfgNow() } catch { return }
    if (cfg.autoSync) {
      const wantMs = cfg.autoSyncIntervalSec * 1000
      if (!timer || timerMs !== wantMs) {
        if (timer) clearInterval(timer)
        timer = setInterval(() => {
          api.syncNow({}).catch((error) => logWarn(`auto sync failed: ${error?.message ?? error}`))
        }, wantMs)
        timer.unref?.()
        timerMs = wantMs
      }
    } else if (timer) {
      clearInterval(timer)
      timer = null
      timerMs = null
    }
    if (!cfg.lanEnabled && lanServer) stopLan().catch(() => {})
  }

  function onWatchEvent() {
    if (disposed || Date.now() < ignoreWatchUntil) return
    if (watchTimer) clearTimeout(watchTimer)
    watchTimer = setTimeout(() => {
      watchTimer = null
      if (disposed) return
      let cfg
      try { cfg = cfgNow() } catch { return }
      if (!cfg.autoSync) return
      api.syncNow({}).catch((error) => logWarn(`auto sync failed: ${error?.message ?? error}`))
    }, 5000)
    watchTimer.unref?.()
  }

  function addWatcher(dir) {
    try {
      if (!existsSync(dir)) return
      const watcher = watch(dir, { persistent: false }, (event, filename) => {
        if (filename && String(filename).includes(SYNC_DIR)) return
        onWatchEvent()
      })
      watcher.on?.('error', () => {})
      watchers.push(watcher)
    } catch { /* fs.watch unavailable on this platform/dir */ }
  }

  // -------------------------------------------------------------------- api

  const api = {
    async status() {
      const cfg = cfgNow()
      const nsInfo = await resolveNamespaceInfo()
      const st = ensureState()
      const dev = await resolveDeviceId()
      saveState()
      const pairing = await readLanPairing()
      const hasCode = Boolean(await readLanCode())
      return {
        namespace: nsInfo.namespace, namespaceSource: nsInfo.source, deviceId: dev, homeDir,
        locked: sessionPassphrase === null,
        config: cfg,
        channels: st.channels,
        base: Object.fromEntries(Object.entries(st.base).map(([ns, entry]) => [ns, { rev: entry?.rev ?? null, files: Object.keys(entry?.files ?? {}).length }])),
        conflicts: listConflicts(st, nsInfo.namespace),
        pendingCredentials: pendingCredentials
          ? { refs: Object.keys(pendingCredentials.refs ?? {}).length, records: Array.isArray(pendingCredentials.records) ? pendingCredentials.records.length : 0 }
          : null,
        credentialsConfig: {
          refs: cfg.credentialRefs.length, records: cfg.credentialRecords.length,
          deniedRefs: cfg.credentialRefs.filter(isDeniedRef), deniedRecords: selectRecordKeys(cfg.credentialRecords).denied,
        },
        lan: {
          hosting: cfg.lanEnabled,
          httpPort: cfg.lanEnabled ? lanServer?.httpPort ?? null : null,
          discoveryPort: cfg.lanEnabled ? lanServer?.discoveryPort ?? null : null,
          hasCode, paired: pairing ? { host: pairing.host, port: pairing.port } : null,
        },
      }
    },

    async syncNow(input = {}) {
      return exclusive(async () => {
        const cfg = cfgNow()
        const channel = input?.channel ? String(input.channel) : null
        if (channel) return { results: [await rawSyncChannel(channel, cfg)] }
        return { results: await rawSyncAll(cfg) }
      })
    },

    async probeChannels() {
      return exclusive(async () => {
        const cfg = cfgNow()
        const nsInfo = await resolveNamespaceInfo()
        const out = {}
        for (const channel of ['git', 'ssh', 'lan']) {
          try {
            const adapter = await adapterFor(channel, cfg, nsInfo)
            const probe = await adapter.probe()
            out[channel] = probe?.ok
              ? { configured: true, ok: true }
              : { configured: true, ok: false, error: probe?.error ?? { code: 'probe-failed', message: '探测失败' } }
          } catch (error) {
            const err = toPublicError(error)
            out[channel] = { configured: !/-(disabled|missing|not-configured)$/.test(err.code), ok: false, error: err }
          }
        }
        return out
      })
    },

    async unlock(input = {}) {
      return exclusive(async () => {
        const passphrase = input?.passphrase
        if (typeof passphrase !== 'string' || passphrase.length === 0) throw new SyncError('passphrase-required', '请输入同步口令')
        sessionPassphrase = passphrase
        return { unlocked: true }
      })
    },

    async lock() {
      return exclusive(async () => {
        sessionPassphrase = null
        pendingCredentials = null
        return { locked: true }
      })
    },

    async exportBundle(input = {}) {
      return exclusive(async () => {
        const cfg = cfgNow()
        const st = ensureState()
        const nsInfo = await resolveNamespaceInfo()
        const files = readLocalSelection(cfg)
        const built = await buildBundleFor(files, st.base[nsInfo.namespace]?.rev ?? null)
        const baseName = `dsh-sync-${nsInfo.namespace}-${new Date().toISOString().replace(/[:.]/g, '-')}.dshsync.gz`
        let dir = String(input?.dir ?? '').trim() || cfg.exportDir
        dir = dir ? resolve(homeDir, dir) : join(stateDir, 'exports')
        const file = join(dir, baseName)
        mkdirSync(dir, { recursive: true })
        writeFileSync(file, built.bytes, { mode: 0o600 })
        return { file, bytes: built.bytes.length, rev: built.rev, encrypted: built.encrypted, credentialsIncluded: built.credentialsIncluded, namespace: nsInfo.namespace }
      })
    },

    async importBundle(input = {}) {
      return exclusive(async () => {
        const cfg = cfgNow()
        const file = String(input?.file ?? '').trim()
        let raw
        if (typeof input?.contentBase64 === 'string' && input.contentBase64.length > 0) {
          // The settings UI uploads the picked file's bytes; the Host never
          // needs to guess where a browser-side file picker lives on disk.
          const b64 = input.contentBase64.replace(/\s+/g, '')
          if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
            throw new SyncError('invalid-input', '导入内容不是合法 base64')
          }
          raw = Buffer.from(b64, 'base64')
        } else {
          if (!file) throw new SyncError('invalid-input', '缺少导入文件路径')
          try { raw = readFileSync(resolve(homeDir, file)) } catch { throw new SyncError('import-file-missing', `无法读取导入文件：${file}`) }
        }
        const parsePass = typeof input?.passphrase === 'string' && input.passphrase.length > 0 ? input.passphrase : sessionPassphrase
        const parsed = parseBundle(raw, parsePass, { namespace: null })
        for (const rel of Object.keys(parsed.files)) assertAllowedRel(rel, cfg.profiles)
        const incomingCredentials = parsed.credentials ?? null
        if (input?.applyCredentials === true && incomingCredentials) {
          // Refuse before any file, base or pending-credential mutation.
          if (!cfg.credentialsEnabled) throw new SyncError('credentials-disabled', '请先在插件配置中启用凭据同步并列出允许的引用/记录')
          if (!credentialsService()) throw new SyncError('credentials-unavailable', '凭据服务不可用')
        }
        const nsInfo = await resolveNamespaceInfo()
        const ns = nsInfo.namespace
        const st = ensureState()
        const mode = input?.mode === 'overwrite' ? 'overwrite' : 'merge'
        let result
        if (mode === 'overwrite') {
          if (st.conflicts.some((c) => c.namespace === ns)) clearConflicts(st, ns)
          const localFiles = readLocalSelection(cfg)
          const merged = {}
          for (const rel of new Set([...Object.keys(localFiles), ...Object.keys(parsed.files)])) {
            merged[rel] = Object.prototype.hasOwnProperty.call(parsed.files, rel) ? parsed.files[rel] : { data: null, mtime: 0 }
          }
          ignoreWatchUntil = Date.now() + 2000
          const changed = applyMergeToDisk(st, ns, merged, localFiles)
          writeBase(st, ns, parsed.files, parsed.rev)
          if (incomingCredentials) pendingCredentials = incomingCredentials
          saveState()
          result = {
            mode, status: 'applied', changed, rev: parsed.rev, conflicts: [],
            summary: { unchanged: 0, local: 0, remote: 0, conflict: 0 },
            credentialsPending: Boolean(pendingCredentials),
          }
        } else {
          if (st.conflicts.some((c) => c.namespace === ns)) {
            throw new SyncError('conflicts-pending', '存在未解决的冲突，请先解决后再合并导入')
          }
          const baseFiles = loadBaseFiles(st, ns)
          const localFiles = readLocalSelection(cfg)
          const { merged, conflicts, summary } = mergeTrees({ base: baseFiles, local: localFiles, remote: parsed.files })
          if (conflicts.length > 0) {
            recordConflicts(st, ns, parsed.rev, conflicts)
            if (incomingCredentials) pendingCredentials = incomingCredentials
            saveState()
            result = { mode, status: 'conflicts', conflicts: listConflicts(st, ns), summary, rev: parsed.rev, credentialsPending: Boolean(pendingCredentials) }
          } else {
            ignoreWatchUntil = Date.now() + 2000
            const changed = applyMergeToDisk(st, ns, merged, localFiles)
            writeBase(st, ns, parsed.files, parsed.rev)
            if (incomingCredentials) pendingCredentials = incomingCredentials
            saveState()
            result = {
              mode, status: 'applied', changed, rev: parsed.rev, conflicts: [],
              summary, credentialsPending: Boolean(pendingCredentials),
            }
          }
        }
        if (input?.applyCredentials === true && result.status === 'applied' && incomingCredentials) {
          result.credentials = await applyCredentialsToStore(incomingCredentials, { overwrite: input?.overwrite === true, cfg })
          pendingCredentials = null
          result.credentialsPending = false
        }
        return result
      })
    },

    async applyPendingCredentials(input = {}) {
      return exclusive(async () => {
        const cfg = cfgNow()
        if (!cfg.credentialsEnabled) throw new SyncError('credentials-disabled', '请先在插件配置中启用凭据同步并列出允许的引用/记录')
        if (!pendingCredentials) throw new SyncError('no-pending-credentials', '没有待应用的凭据')
        const out = await applyCredentialsToStore(pendingCredentials, { overwrite: input?.overwrite === true, cfg })
        pendingCredentials = null
        return out
      })
    },

    async resolveConflict(input = {}) {
      return exclusive(async () => {
        const st = ensureState()
        const nsInfo = await resolveNamespaceInfo()
        const id = String(input?.id ?? '')
        const item = st.conflicts.find((c) => c.id === id && c.namespace === nsInfo.namespace)
        if (!item) throw new SyncError('conflict-not-found', '冲突不存在或已处理')
        const resolved = applyResolution(st, id, input?.choice)
        saveState()
        return {
          id: resolved.id, path: resolved.path,
          remaining: st.conflicts.filter((c) => c.namespace === resolved.namespace).length, next: 'sync',
        }
      })
    },

    async resolveAllConflicts(input = {}) {
      return exclusive(async () => {
        const st = ensureState()
        const nsInfo = await resolveNamespaceInfo()
        const choice = input?.choice
        if (!['local', 'remote', 'recommended'].includes(choice)) throw new SyncError('invalid-choice', 'choice 必须是 local、remote 或 recommended')
        const list = st.conflicts.filter((c) => c.namespace === nsInfo.namespace)
        for (const item of [...list]) applyResolution(st, item.id, choice)
        saveState()
        return { resolved: list.length, remaining: st.conflicts.filter((c) => c.namespace === nsInfo.namespace).length }
      })
    },

    async generateLanCode() {
      return exclusive(async () => {
        const svc = credentialsService()
        if (!svc || typeof svc.modifyRecord !== 'function') throw new SyncError('credentials-unavailable', '凭据服务不可用，无法保存配对码')
        const code = generatePairingCode()
        await svc.modifyRecord(LAN_CODE_RECORD, async () => ({ kind: 'lan-code', payload: { code, issuedAt: Date.now() } }))
        return { code }
      })
    },

    async pairLan(input = {}) {
      return exclusive(async () => {
        const host = String(input?.host ?? '').trim()
        const port = Number(input?.port)
        const code = normalizePairingCode(String(input?.code ?? ''))
        if (!host || host.length > 255 || /\s/.test(host)) throw new SyncError('invalid-peer', '无效的对端主机地址')
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SyncError('invalid-peer', '无效的对端端口')
        if (!isValidPairingCode(code)) throw new SyncError('invalid-pairing-code', '配对码格式无效（应为 XXXX-XXXX 共 8 位字符）')
        const svc = credentialsService()
        if (!svc || typeof svc.modifyRecord !== 'function') throw new SyncError('credentials-unavailable', '凭据服务不可用，无法保存配对信息')
        const nsInfo = await resolveNamespaceInfo()
        const identity = generateLanIdentity()
        const deviceId = await resolveDeviceId()
        const client = createLanClientTransport({
          namespace: nsInfo.namespace, peer: { host, port }, code,
          pair: true, clientKeyPub: identity.clientPub, deviceId,
        })
        const probe = await client.probe()
        if (!probe?.ok) throw new SyncError(probe?.error?.code ?? 'lan-probe-failed', probe?.error?.message ?? '对端探测失败')
        const pairing = { host, port, clientPub: identity.clientPub, clientPrivateKey: identity.clientPrivateKey }
        await svc.modifyRecord(LAN_PAIRING_RECORD, async () => ({ kind: 'lan-pairing', payload: pairing }))
        return { peer: { host, port }, verified: true }
      })
    },

    async unpairLan() {
      return exclusive(async () => {
        const svc = credentialsService()
        if (svc && typeof svc.deleteRecord === 'function') {
          try { await svc.deleteRecord(LAN_PAIRING_RECORD) } catch { /* already absent */ }
        }
        try { rmSync(join(stateDir, 'lan', 'paired-peers.json'), { force: true }) } catch { /* revoke host-side peers if this device hosts */ }
        return { paired: false }
      })
    },

    async lanPeers() {
      return exclusive(async () => {
        const cfg = cfgNow()
        const nsInfo = await resolveNamespaceInfo()
        if (cfg.lanEnabled) {
          const server = await ensureLan(cfg, nsInfo)
          return { peers: server.listPeers(30000) }
        }
        const extra = options.lanOptions ?? {}
        const port = Number(extra.discoveryPort ?? cfg.lanDiscoveryPort)
        if (!Number.isInteger(port) || port < 1 || port > 65535) return { peers: [] }
        const peers = await discoverLanPeers({
          namespace: nsInfo.namespace, discoveryPort: port,
          deviceId: await resolveDeviceId(), name: cfg.lanName || hostname(),
          timeoutMs: extra.discoverTimeoutMs ?? 1200, targets: extra.discoverTargets ?? null,
        })
        return { peers }
      })
    },

    async setGitToken(input = {}) {
      return exclusive(async () => {
        const token = String(input?.token ?? '').trim()
        if (!token) throw new SyncError('invalid-input', 'token 不能为空')
        const svc = credentialsService()
        if (!svc || typeof svc.modifyRecord !== 'function') throw new SyncError('credentials-unavailable', '凭据服务不可用，无法保存 Git Token')
        await svc.modifyRecord(GIT_TOKEN_RECORD, async () => ({ kind: 'token', payload: { token } }))
        return { stored: true }
      })
    },

    async clearGitToken() {
      return exclusive(async () => {
        const svc = credentialsService()
        if (svc && typeof svc.deleteRecord === 'function') {
          try { await svc.deleteRecord(GIT_TOKEN_RECORD) } catch { /* already absent */ }
        }
        return { cleared: true }
      })
    },

    startBackground() {
      if (options.background === false) return
      supervise()
      supervisor = setInterval(supervise, 5000)
      supervisor.unref?.()
      if (options.watchers !== false) {
        const cfg = cfgNow()
        addWatcher(homeDir)
        addWatcher(join(homeDir, 'skills'))
        for (const profile of cfg.profiles) addWatcher(join(homeDir, 'profiles', profile))
      }
    },

    dispose() {
      disposed = true
      sessionPassphrase = null
      pendingCredentials = null
      if (timer) { clearInterval(timer); timer = null }
      timerMs = null
      if (supervisor) { clearInterval(supervisor); supervisor = null }
      if (watchTimer) { clearTimeout(watchTimer); watchTimer = null }
      for (const watcher of watchers) {
        try { watcher.close() } catch { /* ignore */ }
      }
      watchers = []
      if (lanServer) {
        lanServer.stop().catch(() => {})
        lanServer = null
        lanServerKey = null
      }
    },
  }
  return api
}

// ------------------------------------------------------------------ service

export class SyncService {
  constructor(api) {
    this.api = api
  }

  status() { return settle(() => this.api.status()) }
  probeChannels() { return settle(() => this.api.probeChannels()) }
  lock() { return settle(() => this.api.lock()) }
  generateLanCode() { return settle(() => this.api.generateLanCode()) }
  lanPeers() { return settle(() => this.api.lanPeers()) }
  unpairLan() { return settle(() => this.api.unpairLan()) }
  clearGitToken() { return settle(() => this.api.clearGitToken()) }
  syncNow(input) { return settle(() => this.api.syncNow(input ?? {})) }
  exportBundle(input) { return settle(() => this.api.exportBundle(input ?? {})) }
  importBundle(input) { return settle(() => this.api.importBundle(input ?? {})) }
  unlock(input) { return settle(() => this.api.unlock(input ?? {})) }
  applyPendingCredentials(input) { return settle(() => this.api.applyPendingCredentials(input ?? {})) }
  pairLan(input) { return settle(() => this.api.pairLan(input ?? {})) }
  resolveConflict(input) { return settle(() => this.api.resolveConflict(input ?? {})) }
  resolveAllConflicts(input) { return settle(() => this.api.resolveAllConflicts(input ?? {})) }
  setGitToken(input) { return settle(() => this.api.setGitToken(input ?? {})) }
}

// The gateway discovers Remote methods on the service prototype (the same
// shape the official typert decorator emits), not on a single instance.
Object.defineProperty(SyncService.prototype, REMOTE_MARKER, {
  value: { version: 1, methods: METHODS.map((method) => ({ method, invocation: { kind: 'direct' } })) },
  enumerable: false, configurable: true, writable: false,
})

export function apply(ctx, config = {}, options = {}) {
  const engine = createSyncEngine({ ctx, config, options })
  const service = new SyncService(engine)
  Object.defineProperty(service, 'typertRemote', {
    value: { service, serviceKey: REMOTE_SERVICE, namespace: REMOTE_SERVICE },
    enumerable: false, configurable: true, writable: false,
  })
  try { ctx?.provide?.(REMOTE_SERVICE, service) } catch (error) {
    try { ctx?.logger?.warn?.(`dsh-sync: 注册 Host 服务失败：${error?.message ?? error}`) } catch { /* ignore */ }
  }
  engine.startBackground()
  try { ctx?.effect?.(() => () => { engine.dispose() }, 'dsh-sync') } catch { /* ignore */ }
  return { service, api: engine }
}

export default { name, Config, apply }
