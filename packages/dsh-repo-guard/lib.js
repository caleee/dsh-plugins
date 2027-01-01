/**
 * @caleee/dsh-repo-guard — core logic (Node stdlib only, no DSH dependency).
 *
 * Two domains sharing one config file at the project root (`.repo-guard.toml`):
 *   - nested (`[nested] repos = [...]`): 大仓/小仓双轨 Git 的快照同步（snapshot）。
 *   - ext    (`[ext] dir / assets / default_branch / [ext.branch."<rel>"]`):
 *            外部只读参考仓治理（status / pin / update / prune / lock / unlock / copy）。
 *
 * The CLI (bin/repo-guard.js), the DSH tool and the runtime skill all call this module;
 * the original judging rules live in skill/SKILL.md (embedded at runtime).
 */
import { spawnSync } from 'node:child_process'
import {
  accessSync, chmodSync, constants as fsConstants, cpSync, existsSync, lstatSync,
  mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const CONFIG_NAME = '.repo-guard.toml'
export const STATE_DIR = '.repo-guard'
export const ENV_ROOT = 'REPO_GUARD_ROOT'
/** Commands of the unified `repo-guard` CLI (also the `repo_guard` tool actions). */
export const ACTIONS = ['snapshot', 'status', 'pin', 'update', 'prune', 'lock', 'unlock', 'copy']
/** Default production branch pinned in external repos. */
export const DEFAULT_BRANCH = 'prd'
/** Default directory (relative to project root) that holds external reference repos. */
export const DEFAULT_EXT_DIR = 'ext-repos'
/** Default for `[ext] assets`: none (assets listed here are locked with the tree and shown in status). */
export const DEFAULT_ASSETS = []
const GIT_TIMEOUT_MS = 120_000
const FETCH_TIMEOUT_MS = 90_000

export class RepoGuardError extends Error {
  constructor(message, code = 'REPO_GUARD_ERROR', exitCode = 1) {
    super(message)
    this.name = 'RepoGuardError'
    this.code = code
    this.exitCode = exitCode
  }
}

// --------------------------------------------------------------------------- text / table

function toPosix(p) {
  return p.split(sep).join('/')
}

function relPosix(base, path) {
  return toPosix(relative(base, path)) || '.'
}

function stripSlashes(s) {
  return s.replace(/^\/+|\/+$/g, '')
}

function expandHome(p) {
  if (p === '~') return homedir()
  if (p.startsWith('~/')) return join(homedir(), p.slice(2))
  return p
}

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

function isDirectory(path) {
  try { return statSync(path).isDirectory() } catch { return false }
}

/** Display width: code points > U+2E80 count as 2 (CJK). Mirrors the original Python helper. */
export function displayWidth(text) {
  let width = 0
  for (const ch of String(text)) width += ch.codePointAt(0) > 0x2e80 ? 2 : 1
  return width
}

export function renderTable(headers, rows) {
  const body = rows.map((row) => row.map((c) => String(c)))
  if (!body.length) return '（无）'
  const grid = [headers.map((c) => String(c)), ...body]
  const widths = headers.map((_, i) => Math.max(...grid.map((row) => displayWidth(row[i]))))
  const lines = []
  let idx = 0
  for (const row of grid) {
    const cells = row.map((c, i) => c + ' '.repeat(widths[i] - displayWidth(c)))
    lines.push(cells.join('  ').replace(/\s+$/, ''))
    if (idx === 0) lines.push(widths.map((w) => '-'.repeat(w)).join('  '))
    idx++
  }
  return lines.join('\n')
}

function localNow(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

// --------------------------------------------------------------------------- TOML (strict subset)

function stripComment(line) {
  let inDouble = false
  let inSingle = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inDouble) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
    } else if (inSingle) {
      if (ch === "'") inSingle = false
    } else if (ch === '#') {
      return line.slice(0, i)
    } else if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
  }
  return line
}

function arrayClosed(text) {
  let depth = 0
  let inDouble = false
  let inSingle = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inDouble) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
    } else if (inSingle) {
      if (ch === "'") inSingle = false
    } else if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '[') depth++
    else if (ch === ']') depth--
  }
  return depth <= 0
}

function findEquals(line) {
  let inDouble = false
  let inSingle = false
  let escaped = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inDouble) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
    } else if (inSingle) {
      if (ch === "'") inSingle = false
    } else if (ch === '"') inDouble = true
    else if (ch === "'") inSingle = true
    else if (ch === '=') return i
  }
  return -1
}

function parseQuoted(raw, where) {
  if (raw.startsWith('"')) {
    try {
      const v = JSON.parse(raw)
      if (typeof v === 'string') return v
    } catch {}
    throw new RepoGuardError(`配置解析失败（${where}）：无法解析字符串 ${raw}`)
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1)
  throw new RepoGuardError(`配置解析失败（${where}）：无法解析字符串 ${raw}`)
}

function parseBasicString(raw, where) {
  if (!raw.startsWith('"')) return parseQuoted(raw, where)
  let i = 1
  while (i < raw.length) {
    if (raw[i] === '\\') { i += 2; continue }
    if (raw[i] === '"') break
    i++
  }
  if (i >= raw.length) throw new RepoGuardError(`配置解析失败（${where}）：字符串未闭合`)
  if (raw.slice(i + 1).trim() !== '') throw new RepoGuardError(`配置解析失败（${where}）：字符串后有多余内容`)
  return parseQuoted(raw.slice(0, i + 1), where)
}

function splitTopLevel(inner) {
  const parts = []
  let depth = 0
  let inDouble = false
  let inSingle = false
  let escaped = false
  let cur = ''
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (inDouble) {
      cur += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inDouble = false
      continue
    }
    if (inSingle) { cur += ch; if (ch === "'") inSingle = false; continue }
    if (ch === '"') { inDouble = true; cur += ch; continue }
    if (ch === "'") { inSingle = true; cur += ch; continue }
    if (ch === '[') { depth++; cur += ch; continue }
    if (ch === ']') { depth--; cur += ch; continue }
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue }
    cur += ch
  }
  parts.push(cur)
  return parts
}

function splitKeyPath(text, lineNo) {
  const parts = []
  let i = 0
  const skipWs = () => { while (i < text.length && /\s/.test(text[i])) i++ }
  skipWs()
  while (i < text.length) {
    if (text[i] === '"' || text[i] === "'") {
      const q = text[i]
      let j = i + 1
      let buf = q
      while (j < text.length) {
        if (q === '"' && text[j] === '\\') { buf += text[j] + (text[j + 1] ?? ''); j += 2; continue }
        buf += text[j]
        if (text[j] === q) { j++; break }
        j++
      }
      parts.push(parseQuoted(buf, `第 ${lineNo} 行`))
      i = j
    } else {
      let j = i
      while (j < text.length && text[j] !== '.') j++
      const seg = text.slice(i, j).trim()
      if (!seg) throw new RepoGuardError(`配置解析失败（第 ${lineNo} 行）：空键名`)
      parts.push(seg)
      i = j
    }
    skipWs()
    if (i < text.length) {
      if (text[i] !== '.') throw new RepoGuardError(`配置解析失败（第 ${lineNo} 行）：键名格式错误（${text}）`)
      i++
      skipWs()
    }
  }
  if (!parts.length) throw new RepoGuardError(`配置解析失败（第 ${lineNo} 行）：缺少键名`)
  return parts
}

function parseValue(raw, lineNo) {
  const s = raw.trim()
  const where = `第 ${lineNo} 行`
  if (!s) throw new RepoGuardError(`配置解析失败（${where}）：缺少值`)
  if (s[0] === '"') return parseBasicString(s, where)
  if (s[0] === "'") {
    const end = s.indexOf("'", 1)
    if (end < 0 || s.slice(end + 1).trim() !== '') throw new RepoGuardError(`配置解析失败（${where}）：无法解析字符串 ${s}`)
    return s.slice(1, end)
  }
  if (s[0] === '[') {
    if (!s.endsWith(']')) throw new RepoGuardError(`配置解析失败（${where}）：数组未闭合`)
    const inner = s.slice(1, -1).trim()
    if (!inner) return []
    const items = splitTopLevel(inner)
    const out = []
    for (const item of items) {
      if (item.trim() === '') continue
      out.push(parseValue(item, lineNo))
    }
    return out
  }
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^[+-]?\d+$/.test(s)) return Number(s)
  throw new RepoGuardError(`配置解析失败（${where}）：不支持的值 ${s}`)
}

/** Parse the TOML subset used by `.repo-guard.toml` (tables, dotted keys, strings, bools, ints, arrays). */
export function parseToml(text) {
  const root = {}
  let current = root
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim()
    if (!line) continue
    if (line.startsWith('[')) {
      if (line.startsWith('[[')) throw new RepoGuardError(`配置解析失败（第 ${i + 1} 行）：不支持数组表`)
      if (!line.endsWith(']')) throw new RepoGuardError(`配置解析失败（第 ${i + 1} 行）：表头未闭合`)
      const segs = splitKeyPath(line.slice(1, -1), i + 1)
      let t = root
      for (const seg of segs) {
        if (!t[seg] || typeof t[seg] !== 'object' || Array.isArray(t[seg])) t[seg] = {}
        t = t[seg]
      }
      current = t
      continue
    }
    const eq = findEquals(line)
    if (eq < 0) throw new RepoGuardError(`配置解析失败（第 ${i + 1} 行）：缺少 =`)
    const keyRaw = line.slice(0, eq).trim()
    let valRaw = line.slice(eq + 1).trim()
    if (valRaw.startsWith('[') && !arrayClosed(valRaw)) {
      while (i + 1 < lines.length && !arrayClosed(valRaw)) {
        i++
        valRaw += '\n' + stripComment(lines[i]).trim()
      }
      if (!arrayClosed(valRaw)) throw new RepoGuardError(`配置解析失败（第 ${i + 1} 行）：数组未闭合`)
    }
    const keySegs = splitKeyPath(keyRaw, i + 1)
    const value = parseValue(valRaw, i + 1)
    let t = current
    for (const seg of keySegs.slice(0, -1)) {
      if (!t[seg] || typeof t[seg] !== 'object' || Array.isArray(t[seg])) t[seg] = {}
      t = t[seg]
    }
    t[keySegs[keySegs.length - 1]] = value
  }
  return root
}

// --------------------------------------------------------------------------- config

/** Walk up from `cwd` looking for `.repo-guard.toml`; returns the project root or null. */
export function findProjectRoot(cwd) {
  let d = resolve(cwd)
  for (;;) {
    if (isFile(join(d, CONFIG_NAME))) return d
    const parent = dirname(d)
    if (parent === d) return null
    d = parent
  }
}

// --------------------------------------------------------------------------- project switch

/** Expand `~`, resolve relative to `base`, and drop a trailing separator (except root). */
export function normalizeProjectPath(value, { base = process.cwd() } = {}) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const abs = resolve(base, expandHome(trimmed))
  const stripped = abs.replace(/[\\/]+$/, '')
  return stripped || abs
}

/**
 * Normalize the `enabledProjects` config value. Tolerates the live volatile ref (`{ get() }`),
 * a plain array, a single string, non-string entries, duplicates and empty values.
 * Default is off: anything unreadable normalizes to an empty list.
 */
export function normalizeEnabledProjects(raw) {
  const value = raw && typeof raw.get === 'function' ? raw.get() : raw
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  const out = []
  for (const item of list) {
    const p = normalizeProjectPath(typeof item === 'string' ? item : (item?.path ?? item?.cwd ?? ''))
    if (p && !out.includes(p)) out.push(p)
  }
  return out
}

function realPathOrSelf(p) {
  try { return realpathSync(p) } catch { return p }
}

/** Whether `target` is `base` itself or lives under it (pure path check). */
export function isPathWithin(base, target) {
  const rel = relative(base, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * Whether a session working directory belongs to an enabled project.
 * An entry enables that directory and everything below it; the default (empty / unset) is off.
 * Real paths are compared too when possible so symlinked workspaces (e.g. /tmp on macOS) match.
 */
export function isProjectEnabled(cwd, rawProjects) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false
  const projects = normalizeEnabledProjects(rawProjects)
  if (!projects.length) return false
  const target = normalizeProjectPath(cwd)
  const targets = [target, realPathOrSelf(target)]
  for (const project of projects) {
    for (const base of [project, realPathOrSelf(project)]) {
      if (targets.some((t) => isPathWithin(base, t))) return true
    }
  }
  return false
}

/** Project root: `--root` → REPO_GUARD_ROOT → nearest config → nearest `.git` → cwd. */
export function resolveRoot({ rootArg, env = process.env, cwd = process.cwd() } = {}) {
  if (rootArg) return resolve(expandHome(String(rootArg)))
  const fromEnv = env?.[ENV_ROOT]
  if (fromEnv) return resolve(expandHome(String(fromEnv)))
  const here = resolve(cwd)
  for (let d = here; ; d = dirname(d)) {
    if (isFile(join(d, CONFIG_NAME))) return d
    if (dirname(d) === d) break
  }
  for (let d = here; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) break
  }
  return here
}

/** Read and parse `<baseDir>/.repo-guard.toml`; throws RepoGuardError with friendly messages. */
export function loadConfig(baseDir) {
  const configPath = join(baseDir, CONFIG_NAME)
  let text
  try {
    text = readFileSync(configPath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new RepoGuardError(`缺少配置 ${configPath}（在项目根写 ${CONFIG_NAME}，见 skill repo-guard 的模板）`, 'CONFIG_MISSING')
    }
    throw new RepoGuardError(`配置不可读 ${configPath}：${err?.message ?? err}`, 'CONFIG_UNREADABLE')
  }
  try {
    return { configPath, data: parseToml(text) }
  } catch (err) {
    if (err instanceof RepoGuardError) throw new RepoGuardError(`配置不可读 ${configPath}：${err.message}`, 'CONFIG_INVALID')
    throw err
  }
}

/** `[nested] repos` → list of big-repo-relative small-repo paths (unified slashes, no outer `/`). */
export function nestedRepos(data, configPath) {
  const nested = data?.nested
  const repos = nested && typeof nested === 'object' ? nested.repos : undefined
  if (!Array.isArray(repos) || repos.length === 0 || !repos.every((r) => typeof r === 'string' && r.trim())) {
    throw new RepoGuardError(`${configPath} 的 [nested] repos 须为非空字符串列表（大仓相对小仓路径）`, 'CONFIG_INVALID')
  }
  const cleaned = repos.map((r) => stripSlashes(r.trim()))
  if (cleaned.some((r) => !r)) {
    throw new RepoGuardError(`${configPath} 的 [nested] repos 含空路径`, 'CONFIG_INVALID')
  }
  return cleaned
}

/** Validate the `[ext]` section into resolved paths (no repo discovery). */
export function extPaths(data, baseDir, configPath) {
  const ext = data?.ext
  if (!ext || typeof ext !== 'object' || Array.isArray(ext)) {
    throw new RepoGuardError(`${configPath} 缺少 [ext] 段（在项目根写 [ext] dir = "${DEFAULT_EXT_DIR}"）`, 'CONFIG_INVALID')
  }
  let rootRel = DEFAULT_EXT_DIR
  if (ext.dir !== undefined) {
    if (typeof ext.dir !== 'string') throw new RepoGuardError(`${configPath} 的 [ext] dir 须为非空字符串（外部仓目录，相对项目根）`, 'CONFIG_INVALID')
    rootRel = stripSlashes(ext.dir.trim())
    if (!rootRel) throw new RepoGuardError(`${configPath} 的 [ext] dir 须为非空字符串（外部仓目录，相对项目根）`, 'CONFIG_INVALID')
  }
  let assets = DEFAULT_ASSETS.slice()
  if (ext.assets !== undefined) {
    if (!Array.isArray(ext.assets) || !ext.assets.every((a) => typeof a === 'string' && a.trim())) {
      throw new RepoGuardError(`${configPath} 的 [ext] assets 须为字符串列表（素材目录，相对 [ext] dir）`, 'CONFIG_INVALID')
    }
    assets = ext.assets.map((a) => stripSlashes(a.trim())).filter(Boolean)
  }
  let defaultBranch = DEFAULT_BRANCH
  if (ext.default_branch !== undefined) {
    if (typeof ext.default_branch !== 'string' || !ext.default_branch.trim()) {
      throw new RepoGuardError(`${configPath} 的 [ext] default_branch 须为非空字符串（生产分支，缺省 ${DEFAULT_BRANCH}）`, 'CONFIG_INVALID')
    }
    defaultBranch = ext.default_branch.trim()
  }
  const overrides = {}
  if (ext.branch !== undefined) {
    if (!ext.branch || typeof ext.branch !== 'object' || Array.isArray(ext.branch)) {
      throw new RepoGuardError(`${configPath} 的 [ext.branch] 须为按仓覆写表（"<相对路径>" = "分支名"，或 [ext.branch."<相对路径>"] branch = "分支名"）`, 'CONFIG_INVALID')
    }
    for (const [rel, entry] of Object.entries(ext.branch)) {
      // Two equivalent spellings are accepted: the documented flat mapping
      // `[ext.branch] "ext-repos/a" = "dev"` and the nested table `[ext.branch."ext-repos/a"] branch = "dev"`.
      const raw = typeof entry === 'string'
        ? entry
        : (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.branch === 'string' ? entry.branch : null)
      if (typeof raw !== 'string' || !raw.trim()) {
        throw new RepoGuardError(`${configPath} 的 [ext.branch] 条目 ${rel} 须为分支名字符串，或含非空字符串 branch 的表`, 'CONFIG_INVALID')
      }
      overrides[stripSlashes(rel)] = raw.trim()
    }
  }
  return {
    root: resolve(baseDir, rootRel),
    rootRel,
    assets,
    defaultBranch,
    overrides,
    manifest: join(baseDir, STATE_DIR, 'modes.json'),
    copyRoot: join(baseDir, STATE_DIR, 'work'),
  }
}

function walkPaths(base, warn) {
  const out = []
  let names
  try { names = readdirSync(base, { withFileTypes: true }) } catch { warn?.(`警告：无法读取 ${base}`); return out }
  for (const ent of names) out.push(join(base, ent.name))
  for (const ent of names) {
    if (ent.isDirectory()) out.push(...walkPaths(join(base, ent.name), warn))
  }
  return out
}

/** Discover repos under `root`: every directory that directly contains `.git` (dir or file); does not descend into `.git`. */
export function discoverRepos(root, warn) {
  if (!isDirectory(root)) return []
  const found = []
  const visit = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { warn?.(`警告：无法读取 ${dir}`); return }
    if (entries.some((e) => e.name === '.git')) found.push(dir)
    const dirs = entries.filter((e) => e.isDirectory() && e.name !== '.git').sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const d of dirs) visit(join(dir, d.name))
  }
  visit(root)
  return found.sort()
}

/** `[ext]` config + discovered repos with resolved production branch (default or per-repo override). */
export function extConfig(data, configPath, baseDir, { warn } = {}) {
  const paths = extPaths(data, baseDir, configPath)
  const repos = []
  for (const repoPath of discoverRepos(paths.root, warn)) {
    const rel = toPosix(relative(baseDir, repoPath))
    const branch = Object.prototype.hasOwnProperty.call(paths.overrides, rel) ? paths.overrides[rel] : paths.defaultBranch
    repos.push({ path: repoPath, rel, branch })
  }
  return { ...paths, repos }
}

/** Resolve repo selectors: relative path / dir name / path with `[ext].dir` prefix stripped; none → all. */
export function selectRepos(repos, names, rootRel = DEFAULT_EXT_DIR) {
  const list = (Array.isArray(names) ? names : names ? [names] : [])
    .map((n) => String(n).trim().replace(/\/+$/, ''))
    .filter(Boolean)
  if (!list.length) return [...repos]
  const prefix = `${rootRel}/`
  const out = []
  for (const name of list) {
    const hits = repos.filter((r) => {
      const base = r.path ? basename(r.path) : r.rel.split('/').pop()
      return name === r.rel || name === base || name === (r.rel.startsWith(prefix) ? r.rel.slice(prefix.length) : r.rel)
    })
    if (!hits.length) throw new RepoGuardError(`未找到外部仓 '${name}'（可用 repo-guard status 查看）`)
    if (hits.length > 1) {
      throw new RepoGuardError(`名称 '${name}' 命中多个仓，请改用相对路径：${hits.map((h) => h.rel).join('、')}`)
    }
    if (!out.includes(hits[0])) out.push(hits[0])
  }
  return out
}

/** Hook helper: the external-repo guard context for a session cwd (null when not configured). */
export function extGuard(cwd) {
  const projectRoot = findProjectRoot(cwd)
  if (!projectRoot) return null
  let loaded
  try { loaded = loadConfig(projectRoot) } catch { return null }
  if (!loaded.data.ext || typeof loaded.data.ext !== 'object') return null
  try {
    const paths = extPaths(loaded.data, projectRoot, loaded.configPath)
    return { projectRoot, root: paths.root, rootRel: paths.rootRel, manifest: paths.manifest }
  } catch {
    return null
  }
}

/** Hook helper: nearest project root + nested repos needing a big-repo snapshot (null when none/pending-empty). */
export function findPendingNested(cwd) {
  const projectRoot = findProjectRoot(cwd)
  if (!projectRoot) return null
  let loaded
  try { loaded = loadConfig(projectRoot) } catch { return null }
  const nested = loaded.data.nested
  if (!nested || typeof nested !== 'object') return null
  let repos
  try { repos = nestedRepos(loaded.data, loaded.configPath) } catch { return null }
  const git = makeGit()
  const { pending } = surveyNested(git, projectRoot, repos)
  return pending.length ? { root: projectRoot, pending } : null
}

// --------------------------------------------------------------------------- git

/** Build a git runner pinned to the given environment; `GIT_OPTIONAL_LOCKS=0` keeps read-only repos quiet. */
export function makeGit(env = process.env) {
  const git = (repo, args, { timeout = GIT_TIMEOUT_MS, check = true } = {}) => {
    const res = spawnSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: { ...env, GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      maxBuffer: 64 * 1024 * 1024,
    })
    const stdout = typeof res.stdout === 'string' ? res.stdout : ''
    const stderr = typeof res.stderr === 'string' ? res.stderr : ''
    if (res.error) {
      const isTimeout = res.error.code === 'ETIMEDOUT'
      const err = new RepoGuardError(isTimeout ? `git ${args[0]} 超时（${timeout}ms）` : `git ${args[0]} 无法执行：${res.error.message}`)
      err.name = isTimeout ? 'GitTimeoutError' : 'GitSpawnError'
      if (check) throw err
      return { code: res.status ?? 1, stdout, stderr: stderr || err.message }
    }
    const out = { code: res.status ?? 1, stdout, stderr }
    if (check && out.code !== 0) {
      const detail = (out.stderr || out.stdout).trim().split(/\r?\n/)
      throw new RepoGuardError(detail[0] ? detail[0].slice(0, 240) : `git ${args[0]} 失败`)
    }
    return out
  }
  return git
}

export function branchOf(git, repo) {
  return git(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], { check: false }).stdout.trim() || '?'
}

export function dirtyCount(git, repo) {
  return git(repo, ['status', '--porcelain'], { check: false }).stdout.split(/\r?\n/).filter((l) => l.trim()).length
}

export function aheadBehind(git, repo, branch) {
  if (git(repo, ['rev-parse', '--verify', '-q', `origin/${branch}`], { check: false }).code !== 0) return [null, null]
  const proc = git(repo, ['rev-list', '--count', '--left-right', `HEAD...origin/${branch}`], { check: false })
  if (proc.code !== 0) return [null, null]
  const parts = proc.stdout.trim().split(/\s+/)
  const ahead = Number(parts[0])
  const behind = Number(parts[1])
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return [null, null]
  return [behind, ahead]
}

// --------------------------------------------------------------------------- filesystem lock

export function isLocked(path) {
  if (!existsSync(path)) return false
  try {
    accessSync(path, fsConstants.W_OK)
    return false
  } catch {
    return true
  }
}

function safeLstat(path) {
  try { return lstatSync(path) } catch { return null }
}

function sameFile(a, b) {
  try {
    const sa = statSync(a)
    const sb = statSync(b)
    return sa.dev === sb.dev && sa.ino === sb.ino
  } catch {
    return false
  }
}

/** Record non-default modes before locking: group/other writable, or owner not writable (e.g. pack files 444). */
export function collectExceptions(root, warn) {
  const exc = {}
  const note = (path, rel) => {
    const st = safeLstat(path)
    if (!st || st.isSymbolicLink()) return
    const mode = st.mode & 0o7777
    if ((mode & 0o022) || !(mode & 0o200)) exc[rel] = mode
  }
  note(root, '.')
  for (const p of walkPaths(root, warn)) note(p, relPosix(root, p))
  return exc
}

function writeManifest(manifest, payload) {
  mkdirSync(dirname(manifest), { recursive: true })
  const tmp = `${manifest}.tmp`
  writeFileSync(tmp, JSON.stringify(payload, null, 1), 'utf8')
  renameSync(tmp, manifest)
}

function readExceptions(manifest) {
  if (!existsSync(manifest)) return null
  try {
    const data = JSON.parse(readFileSync(manifest, 'utf8'))
    const exc = data && typeof data === 'object' && !Array.isArray(data) ? data.exceptions : null
    if (!exc || typeof exc !== 'object' || Array.isArray(exc)) return null
    const out = {}
    for (const [k, v] of Object.entries(exc)) {
      if (typeof v !== 'number' || !Number.isInteger(v)) return null
      out[k] = v
    }
    return out
  } catch {
    return null
  }
}

function defaultManifestFor(root) {
  return join(dirname(root), STATE_DIR, 'modes.json')
}

/**
 * Remove write bits from the whole tree (workspace + `.git` + assets), persist the exception
 * manifest first, and return `[changedCount, exceptionCount]`.
 */
export function lockTree(root, manifest, { warn, now = localNow } = {}) {
  const manifestPath = manifest ?? defaultManifestFor(root)
  if (!existsSync(root)) throw new RepoGuardError(`${root} 不存在`)
  if (isLocked(root) && !existsSync(manifestPath)) {
    writeManifest(manifestPath, {
      root: String(root),
      locked_at: now(),
      exceptions: {},
      note: '锁定前无模式清单，解锁将回退为用户写位',
    })
  }
  let exc = readExceptions(manifestPath)
  if (exc === null) {
    exc = collectExceptions(root, warn)
    writeManifest(manifestPath, { root: String(root), locked_at: now(), exceptions: exc })
  }
  let changed = 0
  for (const path of [root, ...walkPaths(root, warn)]) {
    const st = safeLstat(path)
    if (!st || st.isSymbolicLink()) continue
    const mode = st.mode & 0o7777
    const target = mode & ~0o222
    if (target !== mode) {
      chmodSync(path, target)
      changed++
    }
  }
  return [changed, Object.keys(exc).length]
}

/**
 * Restore write bits; `targets` undefined = whole tree (exact restore, manifest removed);
 * `targets` given = unlock only those subtrees and keep the manifest for a later full unlock/relock.
 */
export function unlockTree(root, manifest, targets, { warn } = {}) {
  const manifestPath = manifest ?? defaultManifestFor(root)
  let exc = readExceptions(manifestPath)
  const fallback = exc === null
  exc = exc ?? {}
  let changed = 0
  const restore = (path, rel) => {
    const st = safeLstat(path)
    if (!st || st.isSymbolicLink()) return
    const mode = st.mode & 0o7777
    let target = Object.prototype.hasOwnProperty.call(exc, rel) ? exc[rel] : undefined
    if (target === undefined) {
      target = fallback || !(mode & 0o200) ? mode | 0o200 : mode
    }
    if (target !== mode) {
      chmodSync(path, target)
      changed++
    }
  }
  const walkBase = (base) => {
    restore(base, relPosix(root, base))
    for (const p of walkPaths(base, warn)) restore(p, relPosix(root, p))
  }
  if (targets === undefined || targets === null) {
    restore(root, '.')
    walkBase(root)
    if (existsSync(manifestPath)) unlinkSync(manifestPath)
  } else {
    for (const base of targets) {
      if (existsSync(base)) walkBase(base)
    }
  }
  return changed
}

function makeWritable(root, warn) {
  for (const path of [root, ...walkPaths(root, warn)]) {
    const st = safeLstat(path)
    if (!st || st.isSymbolicLink()) continue
    const mode = st.mode & 0o7777
    if (!(mode & 0o200)) chmodSync(path, mode | 0o200)
  }
}

// --------------------------------------------------------------------------- nested domain

function nestedStatus(git, repo, pathspec) {
  const args = ['status', '--porcelain']
  if (pathspec) args.push('--', pathspec)
  const proc = git(repo, args, { check: false })
  const merged = `${proc.stdout}${proc.stderr}`.trim()
  if (proc.code !== 0) throw new RepoGuardError(`git status 失败（${repo}）：${merged}`)
  return merged.split(/\r?\n/).filter((l) => l.trim())
}

/** Survey small repos: unchecked → skip; dirty small repo → process state skip; clean + big repo has snapshot diff → pending. */
export function surveyNested(git, root, repos) {
  const rows = []
  const pending = []
  for (const rel of repos) {
    const repoPath = join(root, rel)
    if (!existsSync(join(repoPath, '.git'))) {
      rows.push([rel, '未检出', '跳过'])
      continue
    }
    if (nestedStatus(git, repoPath).length) {
      rows.push([rel, '小仓有未提交改动', '跳过（过程态）'])
      continue
    }
    const dirty = nestedStatus(git, root, rel)
    if (dirty.length) {
      pending.push(rel)
      rows.push([rel, '待同步', `${dirty.length} 项`])
    } else {
      rows.push([rel, '已同步', ''])
    }
  }
  return { rows, pending }
}

/** Commit the big-repo snapshot for pending small repos: `git add -A -- …` then `git commit --only -m … -- …`. */
export function commitSnapshot(git, root, pending, msg) {
  const add = git(root, ['add', '-A', '--', ...pending], { check: false })
  if (add.code !== 0) return { ok: false, detail: `git add 失败：${`${add.stdout}${add.stderr}`.trim()}` }
  const commit = git(root, ['commit', '--only', '-m', String(msg), '--', ...pending], { check: false })
  if (commit.code !== 0) return { ok: false, detail: `git commit 失败：${`${commit.stdout}${commit.stderr}`.trim()}` }
  const head = git(root, ['log', '-1', '--oneline'], { check: false })
  return { ok: true, detail: `${head.stdout}${head.stderr}`.trim() }
}

// --------------------------------------------------------------------------- ext domain

/** Case-insensitive FS compatibility: mark colliding index entries `skip-worktree` only when `samefile` proves same inode. */
export function applyCaseGuard(git, repo) {
  const listing = git(repo, ['ls-files', '-z'], { check: false })
  if (listing.code !== 0) return []
  const groups = new Map()
  for (const path of listing.stdout.split('\0').filter(Boolean)) {
    const key = path.toLowerCase()
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(path)
  }
  const marked = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const parent = join(repo, dirname(group[0]))
    let onDisk = new Set()
    try { onDisk = new Set(readdirSync(parent)) } catch {}
    const keep = group.find((p) => onDisk.has(basename(p))) ?? group[0]
    for (const path of group) git(repo, ['update-index', '--no-skip-worktree', '--', path], { check: false })
    for (const path of group) {
      if (path === keep) continue
      if (!sameFile(join(repo, keep), join(repo, path))) continue
      git(repo, ['update-index', '--skip-worktree', '--', path], { check: false })
      marked.push(path)
    }
  }
  return marked
}

/** Converge one external repo to `origin/<branch>`; returns warnings. */
export function syncOne(git, repo, { fetch = true } = {}) {
  const { path, branch } = repo
  const warnings = []
  if (fetch) {
    try {
      const proc = git(path, ['fetch', '--prune', 'origin', branch], { timeout: FETCH_TIMEOUT_MS, check: false })
      if (proc.code !== 0) warnings.push(`fetch 失败，沿用本地 origin/${branch}`)
    } catch (err) {
      warnings.push(`fetch 超时／不可用（${err?.name ?? 'Error'}），沿用本地 origin/${branch}`)
    }
  }
  if (git(path, ['rev-parse', '--verify', '-q', `origin/${branch}`], { check: false }).code !== 0) {
    throw new RepoGuardError(`缺少 origin/${branch}（先解锁并手动 fetch）`)
  }
  git(path, ['reset', '--hard', '-q'])
  git(path, ['clean', '-fdxq'])
  git(path, ['checkout', '-B', branch, `origin/${branch}`, '-q'])
  git(path, ['reset', '--hard', '-q', `origin/${branch}`])
  for (const marked of applyCaseGuard(git, path)) {
    warnings.push(`大小写冲突：${marked} 标 skip-worktree（与另一同名异形项是同一文件）`)
  }
  const dirty = dirtyCount(git, path)
  if (dirty) throw new RepoGuardError(`同步后仍有 ${dirty} 个改动`)
  const now = branchOf(git, path)
  if (now !== branch) throw new RepoGuardError(`分支未切到 ${branch}（当前 ${now}）`)
  return warnings
}

function firstLine(proc, fallback) {
  const lines = (proc.stderr || proc.stdout).trim().split(/\r?\n/)
  return lines[0] ? lines[0].slice(0, 200) : fallback
}

function sameRefFile(repo, a, b) {
  return sameFile(join(repo, '.git', a), join(repo, '.git', b))
}

/** Keep only the local branch `branch` and remote-tracking `origin/<branch>`; returns `{ removedLocal, removedRemote, errors }`. */
export function pruneOne(git, repo, branch) {
  const errors = []
  const remotePrefix = 'refs/remotes/'
  const localRefs = git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { check: false }).stdout.split(/\s+/).filter(Boolean)
  const fold = branch.toLowerCase()
  const head = branchOf(git, repo)
  if (!localRefs.some((n) => n.toLowerCase() === fold)) {
    return { removedLocal: [], removedRemote: [], errors: [`本地分支 ${branch} 不存在（先 repo-guard pin --apply）`] }
  }
  if (head.toLowerCase() !== fold) {
    return { removedLocal: [], removedRemote: [], errors: [`当前分支 ${head} 不是 ${branch}（先 repo-guard pin --apply）`] }
  }
  const removedLocal = []
  for (const name of localRefs) {
    if (name.toLowerCase() === fold) continue
    const proc = git(repo, ['branch', '-D', name], { check: false })
    if (proc.code === 0) removedLocal.push(name)
    else errors.push(firstLine(proc, `本地分支 ${name} 删除失败`))
  }
  const keep = `refs/remotes/origin/${branch}`
  const keepFold = keep.toLowerCase()
  const remoteRefs = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { check: false }).stdout.split(/\s+/).filter(Boolean)
  const matched = remoteRefs.filter((r) => r.toLowerCase() === keepFold)
  const removedRemote = []
  for (const ref of remoteRefs) {
    if (matched.includes(ref)) continue
    const proc = git(repo, ['update-ref', '-d', ref], { check: false })
    if (proc.code === 0) removedRemote.push(ref.startsWith(remotePrefix) ? ref.slice(remotePrefix.length) : ref)
    else errors.push(firstLine(proc, `远程跟踪分支 ${ref} 删除失败`))
  }
  if (!matched.includes(keep)) {
    const source = matched.length ? matched[0] : `refs/heads/${branch}`
    const sha = git(repo, ['rev-parse', '--verify', '-q', source], { check: false }).stdout.trim()
    if (!sha) {
      errors.push(`缺少 origin/${branch}，且无法从 ${source} 补建`)
    } else if (git(repo, ['update-ref', keep, sha], { check: false }).code !== 0) {
      errors.push(`补建 origin/${branch} 失败`)
    } else if (matched.length && !sameRefFile(repo, keep, matched[0])) {
      for (const ref of matched) {
        if (git(repo, ['update-ref', '-d', ref], { check: false }).code === 0) {
          removedRemote.push(ref.startsWith(remotePrefix) ? ref.slice(remotePrefix.length) : ref)
        }
      }
    }
  }
  const leftLocal = git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { check: false }).stdout.split(/\s+/).filter(Boolean)
  const leftRemote = git(repo, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'], { check: false }).stdout.split(/\s+/).filter(Boolean)
  if (!leftLocal.some((n) => n.toLowerCase() === fold)) errors.push(`本地分支 ${branch} 不存在`)
  if (git(repo, ['rev-parse', '--verify', '-q', keep], { check: false }).code !== 0) {
    const shown = keep.startsWith(remotePrefix) ? keep.slice(remotePrefix.length) : keep
    errors.push(`规范跟踪分支 ${shown} 不存在`)
  }
  const extra = leftRemote.filter((r) => r.toLowerCase() !== keepFold)
  if (extra.length) errors.push(`仍有远程跟踪分支未删：${extra.slice(0, 3).join(', ')}`)
  return { removedLocal, removedRemote, errors }
}

// --------------------------------------------------------------------------- actions

function finalize(action, data, { text = '', stderr = '', exitCode = 0, jsonMode = false } = {}) {
  const payload = { action, ...data, ok: exitCode === 0, exitCode }
  const stdout = jsonMode ? `${JSON.stringify(payload, null, 2)}\n` : (text ? `${text}\n` : '')
  return { exitCode, stdout, stderr, data: payload }
}

/** Run one command. Returns `{ exitCode, stdout, stderr, data }` (never throws for expected failures). */
export function runAction(action, options = {}) {
  try {
    if (action === 'snapshot') return runSnapshot(options)
    if (ACTIONS.includes(action)) return runExt(action, options)
    return finalize(String(action), { error: `未知命令 '${action}'` }, { exitCode: 2, stderr: `错误：未知命令 '${action}'\n`, jsonMode: options.jsonMode })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const exitCode = err instanceof RepoGuardError ? (err.exitCode ?? 1) : 1
    return {
      exitCode,
      stdout: '',
      stderr: `错误：${message}\n`,
      data: { action: String(action), ok: false, error: message, exitCode },
    }
  }
}

function runSnapshot({ root: rootArg, cwd = process.cwd(), env = process.env, jsonMode = false, dryRun = false, apply = false, msg } = {}) {
  const root = resolveRoot({ rootArg, env, cwd })
  const { configPath, data } = loadConfig(root)
  const repos = nestedRepos(data, configPath)
  const git = makeGit()
  const { rows, pending } = surveyNested(git, root, repos)
  const base = { root, repos: rows.map(([repo, state, note]) => ({ repo, state, note })), pending }
  const text = renderTable(['小仓', '状态', '说明'], rows)
  if (!pending.length) {
    return finalize('snapshot', { ...base, message: '大仓快照已同步（无待补项）' }, { text: `${text}\n大仓快照已同步（无待补项）`, jsonMode })
  }
  if (!apply || dryRun) {
    const error = `${pending.length} 个小仓已提交但大仓快照未补：${pending.join('、')}\n  补快照：repo-guard snapshot --apply --msg "<与小仓提交对应的中文信息>"\n（小仓提交与大仓快照绑定，见内置 skill repo-guard §4.2.1）`
    return finalize('snapshot', { ...base, error }, { text, stderr: jsonMode ? '' : `错误：${error}\n`, exitCode: 1, jsonMode })
  }
  if (!msg) {
    const error = '--apply 须同时给 --msg "<提交信息>"'
    return finalize('snapshot', { ...base, error }, { text, stderr: `错误：${error}（大仓提交信息须可追溯）\n`, exitCode: 1, jsonMode })
  }
  const { ok, detail } = commitSnapshot(git, root, pending, msg)
  if (!ok) return finalize('snapshot', { ...base, error: detail }, { text, stderr: `错误：${detail}\n`, exitCode: 1, jsonMode })
  return finalize('snapshot', { ...base, committed: detail }, { text: `${text}\n已补大仓快照：${detail}`, jsonMode })
}

function displayPath(path, cwd, base) {
  const abs = resolve(path)
  for (const b of [resolve(cwd), resolve(base)]) {
    const rel = relative(b, abs)
    if (rel === '') return '.'
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel
  }
  return abs
}

function runExt(action, { root: rootArg, cwd = process.cwd(), env = process.env, jsonMode = false, dryRun = false, apply = false, noFetch = false, names = [], dest } = {}) {
  const base = resolveRoot({ rootArg, env, cwd })
  const { configPath, data } = loadConfig(base)
  const warnings = []
  const warn = (message) => { warnings.push(message) }
  const cfg = extConfig(data, configPath, base, { warn })
  if (!existsSync(cfg.root)) throw new RepoGuardError(`${cfg.rootRel} 不存在（未拉取外部仓）`)
  const git = makeGit()
  const finish = (payload, { text = '', stderr = '', exitCode = 0 } = {}) => {
    const err = [...warnings, ...(stderr ? [stderr.replace(/\n$/, '')] : [])].join('\n')
    return finalize(action, payload, { text, stderr: err ? `${err}\n` : '', exitCode, jsonMode })
  }

  if (action === 'status') {
    const rows = []
    const payload = []
    for (const r of cfg.repos) {
      const branch = branchOf(git, r.path)
      const dirty = dirtyCount(git, r.path)
      const locked = isLocked(r.path)
      const [behind, ahead] = aheadBehind(git, r.path, r.branch)
      const delta = behind === null ? '-' : `${behind}/${ahead}`
      rows.push([r.rel, branch, r.branch, dirty, locked ? '锁' : '开', delta])
      payload.push({ repo: r.rel, branch, expected: r.branch, dirty, locked, behind, ahead })
    }
    const rootLocked = isLocked(cfg.root)
    const suffix = cfg.assets.length ? `；素材目录 ${cfg.assets.join('/')} 随整棵树一起锁定` : ''
    const text = `${renderTable(['仓库', '当前分支', '生产分支', '脏文件', '锁', '落后/领先'], rows)}\n\n整棵树：${rootLocked ? '只读锁定' : '可写（未锁）'}${suffix}`
    return finish({ root_locked: rootLocked, repos: payload }, { text })
  }

  if (action === 'lock' || action === 'unlock') {
    if (action === 'lock') {
      if (dryRun) return finish({ dry_run: true }, { text: `（dry-run）将把 ${cfg.rootRel} 整棵树置为只读` })
      if (isLocked(cfg.root)) return finish({ locked: true, changed: 0, already: true }, { text: `${cfg.rootRel} 已处于只读锁定状态` })
      const [changed, exc] = lockTree(cfg.root, cfg.manifest, { warn })
      return finish({ changed, exceptions: exc, locked: true }, { text: `已上锁：${changed} 项去写，${exc} 项例外` })
    }
    if (dryRun) return finish({ dry_run: true }, { text: `（dry-run）将恢复 ${cfg.rootRel} 的写权限` })
    if (!isLocked(cfg.root)) {
      if (existsSync(cfg.manifest)) {
        unlinkSync(cfg.manifest)
        return finish({ locked: false, changed: 0, cleaned: true }, { text: `${cfg.rootRel} 未锁定（已清理残留清单）` })
      }
      return finish({ locked: false, changed: 0, cleaned: false }, { text: `${cfg.rootRel} 未锁定` })
    }
    const changed = unlockTree(cfg.root, cfg.manifest, undefined, { warn })
    return finish({ changed, locked: false }, { text: `已解锁：${changed} 项恢复写位` })
  }

  if (action === 'copy') {
    const repoArg = Array.isArray(names) ? names[0] : names
    if (!repoArg || (Array.isArray(names) && names.length > 1)) {
      throw new RepoGuardError('用法：repo-guard copy <仓> [目标目录]')
    }
    const [repo] = selectRepos(cfg.repos, [repoArg], cfg.rootRel)
    const repoPath = repo.path
    const destPath = dest ? resolve(cwd, expandHome(String(dest))) : join(cfg.copyRoot, basename(repoPath))
    const source = displayPath(repoPath, cwd, base)
    const target = displayPath(destPath, cwd, base)
    if (existsSync(destPath)) throw new RepoGuardError(`目标已存在 ${destPath}（先删除或换目标）`)
    if (dryRun) return finish({ dry_run: true, source, dest: target }, { text: `（dry-run）将复制 ${source} → ${target}` })
    mkdirSync(dirname(destPath), { recursive: true })
    cpSync(repoPath, destPath, { recursive: true, dereference: false, verbatimSymlinks: true })
    makeWritable(destPath, warn)
    return finish({ source, dest: target }, { text: `已复制到 ${target}（可写副本）` })
  }

  // pin / update / prune — shared skeleton: dry-run → unlock → per repo → relock → summary
  const runLocked = ({ dryLine, perRepo, failHeading }) => {
    const selected = selectRepos(cfg.repos, names, cfg.rootRel)
    if (!selected.length) throw new RepoGuardError(`${cfg.rootRel} 下未发现外部仓`)
    if (!apply || dryRun) {
      const textLines = selected.map(dryLine)
      textLines.push('未做任何改动；确认后加 --apply。')
      return finish({ dry_run: true, repos: selected.map((r) => ({ repo: r.rel, branch: r.branch })) }, { text: textLines.join('\n') })
    }
    const results = []
    const failures = []
    const textLines = []
    const errLines = []
    let lockInfo = {}
    let lockError = null
    try {
      unlockTree(cfg.root, cfg.manifest, selected.map((r) => r.path), { warn })
      for (const r of selected) {
        try {
          const outcome = perRepo(r, !jsonMode)
          results.push(outcome.res)
          if (!jsonMode) textLines.push(...outcome.lines)
          if (!outcome.ok) failures.push([r.rel, outcome.failMsg || '失败'])
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          failures.push([r.rel, message])
          results.push({ repo: r.rel, ok: false, error: message })
          if (!jsonMode) textLines.push(`FAIL ${r.rel}：${message}`)
        }
      }
    } finally {
      try {
        const [changed, exc] = lockTree(cfg.root, cfg.manifest, { warn })
        lockInfo = { changed, exceptions: exc }
        if (!jsonMode) textLines.push(`已重新上锁（改动 ${changed} 项，例外 ${exc} 项）`)
      } catch (err) {
        lockError = err instanceof Error ? err.message : String(err)
        errLines.push(`错误：重新上锁失败：${lockError}`)
      }
    }
    if (lockError) failures.push(['<重新上锁>', lockError])
    if (failures.length && !jsonMode) {
      textLines.push('', `${failures.length} 个仓${failHeading}：`)
      for (const [rel, err] of failures) textLines.push(`  - ${rel}: ${err}`)
    }
    return finish({ dry_run: false, repos: results, lock: lockInfo }, { text: textLines.join('\n'), stderr: errLines.join('\n'), exitCode: failures.length ? 1 : 0 })
  }

  if (action === 'pin' || action === 'update') {
    const verb = action === 'pin' ? '切换' : '更新'
    return runLocked({
      dryLine: (r) => `（dry-run）${verb} ${r.rel} → ${r.branch}`,
      failHeading: '失败',
      perRepo: (r, verbose) => {
        const warns = syncOne(git, r, { fetch: !noFetch })
        const lines = verbose ? [`OK  ${r.rel} → ${r.branch}`, ...warns.map((w) => `    ! ${w}`)] : []
        return { res: { repo: r.rel, ok: true, branch: r.branch, warnings: warns }, ok: true, failMsg: '', lines }
      },
    })
  }

  // prune
  return runLocked({
    dryLine: (r) => `（dry-run）prune ${r.rel}：只保留 ${r.branch}（本地 + origin/${r.branch}）`,
    failHeading: '未完全清理',
    perRepo: (r, verbose) => {
      const { removedLocal, removedRemote, errors } = pruneOne(git, r.path, r.branch)
      const lines = verbose
        ? [`OK  ${r.rel}：删除本地 ${removedLocal.length} 个、远程跟踪 ${removedRemote.length} 个，保留 ${r.branch}`, ...errors.map((e) => `    ! ${e}`)]
        : []
      return {
        res: { repo: r.rel, ok: !errors.length, branch: r.branch, removed_local: removedLocal, removed_remote: removedRemote, errors },
        ok: !errors.length,
        failMsg: errors.join('；'),
        lines,
      }
    },
  })
}

// --------------------------------------------------------------------------- CLI

export const USAGE = `用法：repo-guard [--root DIR] [--json] [--dry-run] <命令> [参数]

命令:
  snapshot [--check|--apply --msg M]  检查/补大仓对已提交小仓的快照（缺省 --check）
  status                 各外部仓锁定状态／当前分支／脏文件数／与 origin 生产分支的领先落后
  pin [仓…] [--apply]    舍弃工作区改动、fetch 后切到配置的生产分支，随后整棵树上锁
  update [仓…] [--apply] 解锁 → fetch → reset 到 origin/<生产分支> → clean → 重锁
  prune [仓…] [--apply]  删除除生产分支外的本地分支与 origin 远程跟踪分支
  lock [--dry-run]       对外部仓目录整棵树去写权限（含 .git）
  unlock [--dry-run]     按落盘的例外模式清单精确恢复写权限
  copy <仓> [目标目录]   把一个外部仓复制为可写副本（默认 .repo-guard/work/<仓>）

选项:
  --root DIR   项目根（缺省依次取 REPO_GUARD_ROOT → 向上找 .repo-guard.toml → 向上找 .git）
  --json       机器可读输出
  --apply      真正执行（pin／update／prune；缺省只预演；snapshot 需配合 --msg）
  --dry-run    只打印将执行的动作，不改任何状态（阻止一切变更）
  --no-fetch   pin／update 跳过网络 fetch，沿用本地 origin ref

取值: 项目根 .repo-guard.toml（[nested] repos；[ext] dir / assets / default_branch，
      [ext.branch] "<相对路径>" = "<分支>" 按仓覆写（嵌套表 [ext.branch."<相对路径>"] branch 亦兼容），
      default_branch 缺省 ${DEFAULT_BRANCH}）
状态: 锁清单 <项目根>/${STATE_DIR}/modes.json、可写副本 <项目根>/${STATE_DIR}/work/
`

function parseArgs(args, bools) {
  const pos = []
  const opts = {}
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg.startsWith('--')) {
      const name = arg.slice(2)
      const eq = name.indexOf('=')
      if (eq >= 0) {
        opts[name.slice(0, eq)] = name.slice(eq + 1)
        i += 1
      } else if (bools.has(name)) {
        opts[name] = true
        i += 1
      } else if (i + 1 < args.length && !args[i + 1].startsWith('--')) {
        opts[name] = args[i + 1]
        i += 2
      } else {
        opts[name] = true
        i += 1
      }
    } else {
      pos.push(arg)
      i += 1
    }
  }
  return { pos, opts }
}

/** CLI entry point. Writes to stdout/stderr and returns the process exit code. */
export function main(argv = process.argv.slice(2)) {
  const out = (s) => process.stdout.write(s)
  const err = (s) => process.stderr.write(s)
  const args = [...argv]
  let rootArg
  let jsonMode = false
  let dryRunGlobal = false
  while (args.length && ['--root', '--json', '--dry-run', '-h', '--help'].includes(args[0])) {
    const a = args.shift()
    if (a === '--root') {
      if (!args.length) { err('--root 缺值\n'); return 2 }
      rootArg = args.shift()
    } else if (a === '--json') {
      jsonMode = true
    } else if (a === '--dry-run') {
      dryRunGlobal = true
    } else {
      out(USAGE)
      return 0
    }
  }
  if (!args.length || args.some((a) => a === '-h' || a === '--help')) {
    out(USAGE)
    return 0
  }
  const cmd = args[0]
  const rest = args.slice(1)
  if (!ACTIONS.includes(cmd)) {
    err(`未知命令 '${cmd}'\n${USAGE}`)
    return 2
  }
  let options
  if (cmd === 'snapshot') {
    let checkFlag = false
    let applyFlag = false
    let msg
    const pos = []
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      if (a === '--check') checkFlag = true
      else if (a === '--apply') applyFlag = true
      else if (a === '--msg') {
        if (i + 1 >= rest.length) { err('--msg 缺值\n'); return 2 }
        msg = rest[++i]
      } else if (a.startsWith('--msg=')) msg = a.slice('--msg='.length)
      else if (a.startsWith('--')) { err(`错误：snapshot 不认识选项 ${a}\n`); return 2 }
      else pos.push(a)
    }
    if (pos.length) { err('错误：用法：repo-guard snapshot [--check|--apply --msg <信息>]\n'); return 1 }
    if (applyFlag && checkFlag) { err('错误：--check 与 --apply 互斥\n'); return 1 }
    options = { root: rootArg, jsonMode, dryRun: dryRunGlobal, apply: applyFlag, msg }
  } else {
    const bools = new Set(['apply', 'dry-run', 'no-fetch'])
    const allowed = {
      status: [], pin: ['apply', 'dry-run', 'no-fetch'], update: ['apply', 'dry-run', 'no-fetch'],
      prune: ['apply', 'dry-run'], lock: ['dry-run'], unlock: ['dry-run'], copy: ['dry-run'],
    }[cmd]
    const { pos, opts } = parseArgs(rest, bools)
    const unknown = Object.keys(opts).filter((k) => !allowed.includes(k)).sort()
    if (unknown.length) { err(`错误：${cmd} 不认识选项 --${unknown[0]}\n`); return 2 }
    if (['status', 'lock', 'unlock'].includes(cmd) && pos.length) {
      err(`错误：${cmd} 不接受位置参数（收到 '${pos[0]}'）\n`)
      return 2
    }
    if (cmd === 'copy' && (pos.length < 1 || pos.length > 2)) {
      err('用法：repo-guard copy <仓> [目标目录]\n')
      return 2
    }
    options = {
      root: rootArg,
      jsonMode,
      dryRun: Boolean(dryRunGlobal || opts['dry-run']),
      apply: Boolean(opts.apply),
      noFetch: Boolean(opts['no-fetch']),
      names: cmd === 'copy' ? [pos[0]] : pos,
      dest: cmd === 'copy' ? pos[1] : undefined,
    }
  }
  const result = runAction(cmd, { ...options, cwd: process.cwd(), env: process.env })
  if (result.stdout) out(result.stdout)
  if (result.stderr) err(result.stderr)
  return result.exitCode
}
