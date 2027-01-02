/**
 * @caleee/dsh-project-steward — stdlib-only core.
 *
 * Project filesystem stewardship for DeepSeek Harness:
 *  - non-code project governance files and root/key-directory AGENTS/README/index docs;
 *  - `.agents/plans` (index, numbered plans, statuses, archive, execution log, resume context);
 *  - official-scaffold recipes, records and checks;
 *  - per-project Git visibility policy rendered into a managed `.gitignore` block;
 *  - inspect / check / plan / apply helpers with an injectable `git` runner.
 *
 * The module never executes code scaffolds (pnpm/uv/go/cargo ...); it stores guidance,
 * records and checks only. Only `git` is invoked, through `createGitRunner`.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const STEWARD_DIR = '.agents'
export const MANIFEST_REL = '.agents/steward.json'
export const PLANS_REL = '.agents/plans'
export const PLANS_INDEX_REL = '.agents/plans/index.md'
export const SKILLS_REL = '.agents/skills'
export const KNOWLEDGE_REL = '.agents/knowledge'
export const ARCHIVED_REL = '.agents/plans/archived'
export const GITIGNORE_BEGIN = '# >>> project-steward >>>'
export const GITIGNORE_END = '# <<< project-steward <<<'
export const GIT_POLICY_KEYS = Object.freeze(['rootAgents', 'nestedAgents', 'plans', 'skills', 'knowledge', 'state'])
export const GIT_POLICY_VALUES = Object.freeze(['local', 'track'])
export const DEFAULT_GIT_POLICY = Object.freeze({
  rootAgents: 'local',
  nestedAgents: 'local',
  plans: 'local',
  skills: 'local',
  knowledge: 'local',
  state: 'local',
})
export const STATUSES = Object.freeze(['待办', '进行中', '已完成', '已归档', '已废弃'])
export const FINAL_STATUSES = Object.freeze(['已完成', '已归档', '已废弃'])
export const EXCLUDED_DIRS = new Set([
  '.git', '.agents', '.dsh', '.github', '.vscode', '.idea', '.cache', '.next', '.nuxt',
  '.venv', 'venv', '__pycache__', '.pytest_cache', '.ruff_cache', '.mypy_cache', '.turbo',
  'node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor', 'tmp', 'temp',
])

// --------------------------------------------------------------------------- small helpers

function readVolatileValue(value) {
  if (value && typeof value.get === 'function') {
    try { return value.get() } catch { return undefined }
  }
  return value
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/')
}

function relFromRoot(root, abs) {
  return toPosix(relative(root, abs))
}

function writeTextFile(abs, text) {
  mkdirSync(dirname(abs), { recursive: true })
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, abs)
}

function dateOnly(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  if (Number.isNaN(d.getTime())) {
    const d2 = new Date()
    return d2.toISOString().slice(0, 10)
  }
  return d.toISOString().slice(0, 10)
}

function isoNow(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

// --------------------------------------------------------------------------- paths/config

/** Resolve a configured project entry (drop trailing separators, keep filesystem roots). */
export function normalizePathEntry(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

/** Normalize the volatile `enabledProjects` config shape (array / string / `.get()` ref). */
export function normalizeEnabledProjects(raw) {
  const value = readVolatileValue(raw)
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  const out = []
  for (const item of list) {
    const p = normalizePathEntry(typeof item === 'string' ? item : (item?.path ?? ''))
    if (p && !out.includes(p)) out.push(p)
  }
  return out
}

/** Whether `target` is `base` itself or lives under it (pure path check). */
export function isPathWithin(base, target) {
  if (typeof base !== 'string' || typeof target !== 'string' || !base || !target) return false
  const rel = relative(resolve(base), resolve(target))
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** Whether a session working directory is covered by the plugin's project switch. */
export function isProjectEnabled(cwd, rawEnabledProjects) {
  if (typeof cwd !== 'string' || !cwd) return false
  const projects = normalizeEnabledProjects(rawEnabledProjects)
  return projects.some((project) => isPathWithin(project, cwd))
}

/** Normalize a project-relative directory (rejects absolute paths and `..`). */
export function normalizeRelDir(value) {
  if (typeof value !== 'string') return ''
  let p = toPosix(value).trim()
  if (!p) return ''
  p = p.replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (!p || p === '.') return ''
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return ''
  const parts = []
  for (const part of p.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') return ''
    parts.push(part)
  }
  return parts.join('/')
}

export function normalizeGitPolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const key of GIT_POLICY_KEYS) {
    out[key] = src[key] === 'track' ? 'track' : (src[key] === 'local' ? 'local' : DEFAULT_GIT_POLICY[key])
  }
  return out
}

export function normalizeManifest(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const keyDirs = []
  for (const item of Array.isArray(src.keyDirs) ? src.keyDirs : []) {
    const p = normalizeRelDir(item)
    if (p && !keyDirs.includes(p)) keyDirs.push(p)
  }
  const scaffolds = []
  for (const item of Array.isArray(src.scaffolds) ? src.scaffolds : []) {
    if (!item || typeof item !== 'object') continue
    const stack = typeof item.stack === 'string' ? item.stack.trim() : ''
    const root = item.root === '.' || !item.root ? '.' : normalizeRelDir(item.root)
    if (!stack || !root) continue
    scaffolds.push({
      root,
      stack,
      tool: typeof item.tool === 'string' ? item.tool : '',
      command: typeof item.command === 'string' ? item.command : '',
      docs: typeof item.docs === 'string' ? item.docs : '',
      version: typeof item.version === 'string' ? item.version : '',
      notes: typeof item.notes === 'string' ? item.notes : '',
      recordedAt: typeof item.recordedAt === 'string' ? item.recordedAt : '',
    })
  }
  const version = Number.isFinite(Number(src.version)) && Number(src.version) > 0 ? Number(src.version) : 1
  return { version, keyDirs, gitPolicy: normalizeGitPolicy(src.gitPolicy), scaffolds }
}

function readManifestRaw(root) {
  const file = join(root, MANIFEST_REL)
  if (!existsSync(file)) return undefined
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    throw new Error(`${MANIFEST_REL} 不是有效 JSON：${String(err?.message ?? err)}`)
  }
}

/** Load `.agents/steward.json`; returns null when absent (malformed JSON throws). */
export function loadManifest(root) {
  const parsed = readManifestRaw(root)
  return parsed === undefined ? null : normalizeManifest(parsed)
}

export function saveManifest(root, manifest) {
  const normalized = normalizeManifest(manifest)
  writeTextFile(join(root, MANIFEST_REL), jsonText(normalized))
  return normalized
}

/** Normalize the manifest's keyDirs: explicit list wins, else top-level non-excluded dirs. */
export function detectKeyDirs(root, manifest) {
  const explicit = manifest?.keyDirs
  if (Array.isArray(explicit) && explicit.length > 0) {
    const out = []
    for (const item of explicit) {
      const p = normalizeRelDir(item)
      if (p && !out.includes(p)) out.push(p)
    }
    return out
  }
  if (!root || !existsSync(root)) return []
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue
    out.push(entry.name)
  }
  return out.sort()
}

export function createGitRunner(execFileImpl = execFile) {
  return function runGit(args, options = {}) {
    const timeout = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 120_000
    return new Promise((resolvePromise) => {
      try {
        execFileImpl('git', args, {
          cwd: options.cwd,
          timeout,
          maxBuffer: 16 * 1024 * 1024,
          windowsHide: true,
        }, (error, stdout, stderr) => {
          resolvePromise({
            ok: !error,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            error: error ?? null,
          })
        })
      } catch (err) {
        resolvePromise({ ok: false, stdout: '', stderr: String(err?.message ?? err), error: err })
      }
    })
  }
}

/** Resolve the project root for a working directory using `git rev-parse --show-toplevel`. */
export async function resolveProjectRoot(cwd, runner = createGitRunner()) {
  if (typeof cwd !== 'string' || !cwd) return null
  const res = await runner(['-C', cwd, 'rev-parse', '--show-toplevel'])
  if (res?.ok && res.stdout.trim()) return resolve(res.stdout.trim())
  return null
}

export async function gitListTracked(root, runner) {
  const res = await runner(['-C', root, 'ls-files'])
  if (!res?.ok) return null
  return res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

/** Untracked files Git would actually add (visible after the current ignore rules). */
export async function gitListUntrackedVisible(root, runner) {
  const res = await runner(['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'])
  if (!res?.ok) return null
  return res.stdout.split('\0').filter(Boolean)
}

/** Derive defaults from existing tracked files: already tracked agent files stay tracked. */
export async function defaultGitPolicyFor(root, runner) {
  const policy = { ...DEFAULT_GIT_POLICY }
  const tracked = await gitListTracked(root, runner)
  if (!tracked || tracked.length === 0) return policy
  const has = (predicate) => tracked.some(predicate)
  if (has((p) => p === 'AGENTS.md')) policy.rootAgents = 'track'
  if (has((p) => p !== 'AGENTS.md' && p.endsWith('/AGENTS.md'))) policy.nestedAgents = 'track'
  if (has((p) => p.startsWith(`${PLANS_REL}/`))) policy.plans = 'track'
  if (has((p) => p.startsWith(`${SKILLS_REL}/`))) policy.skills = 'track'
  if (has((p) => p.startsWith(`${KNOWLEDGE_REL}/`))) policy.knowledge = 'track'
  if (has((p) => p === MANIFEST_REL)) policy.state = 'track'
  return policy
}

/** Effective manifest: fill missing keys from tracked state and auto-detected keyDirs. */
export async function effectiveManifest(root, runner) {
  const raw = readManifestRaw(root) ?? null
  const base = normalizeManifest(raw)
  const derived = await defaultGitPolicyFor(root, runner)
  if (!raw) {
    base.gitPolicy = derived
  } else {
    const rawPolicy = raw.gitPolicy && typeof raw.gitPolicy === 'object' ? raw.gitPolicy : {}
    for (const key of GIT_POLICY_KEYS) {
      if (rawPolicy[key] !== 'track' && rawPolicy[key] !== 'local') base.gitPolicy[key] = derived[key]
    }
  }
  if (!base.keyDirs.length) base.keyDirs = detectKeyDirs(root, base)
  return base
}

export function withGitPolicy(manifest, key, value) {
  if (!GIT_POLICY_KEYS.includes(key)) throw new Error(`未知 Git 策略类别 '${key}'（可用：${GIT_POLICY_KEYS.join(' / ')}）`)
  if (!GIT_POLICY_VALUES.includes(value)) throw new Error(`Git 策略值必须是 track 或 local，收到 '${value}'`)
  const next = normalizeManifest(manifest)
  next.gitPolicy = { ...next.gitPolicy, [key]: value }
  return next
}

// --------------------------------------------------------------------------- docs & stubs

export function requiredDocPaths(root, manifest) {
  const docs = [
    { rel: 'AGENTS.md', kind: 'rootAgents' },
    { rel: 'README.md', kind: 'rootReadme' },
  ]
  for (const dir of detectKeyDirs(root, manifest)) {
    docs.push({ rel: `${dir}/README.md`, kind: 'dirReadme' })
    docs.push({ rel: `${dir}/AGENTS.md`, kind: 'dirAgents' })
    docs.push({ rel: `${dir}/index.md`, kind: 'dirIndex' })
  }
  return docs
}

export function renderStub(kind, context = {}) {
  const root = context.root || ''
  const name = context.name || (root ? basename(root) : 'project')
  const rel = normalizeRelDir(context.rel || '') || (kind.startsWith('dir') ? 'directory' : '.')
  switch (kind) {
    case 'rootAgents':
      return [
        `# AGENTS.md — ${name}`,
        '',
        '> 面向在此项目工作的 DSH agent。项目说明见 `README.md`，计划索引见 `.agents/plans/index.md`；Git 可见性策略由 `.agents/steward.json` 与 `.gitignore` 的 Project Steward 受管区块维护。',
        '',
        '## 工作方式',
        '',
        '- 修改前先读相关目录的 `AGENTS.md` 与 `README.md`；局部规则优先于本文件。',
        '- 复杂任务先落计划到 `.agents/plans/`，按计划验证后再收尾。',
        '- 不要提交密钥、凭证或未确认的生成产物；提交/推送边界遵循仓库规则。',
        '',
      ].join('\n')
    case 'rootReadme':
      return [
        `# ${name}`,
        '',
        '> 项目说明（Project Steward 初始模板，请补充真实内容）。',
        '',
        '## 概览',
        '',
        '## 快速开始',
        '',
        '> 代码脚手架与运行方式必须以官方脚手架/官方文档为准；记录见 `.agents/steward.json` 的 `scaffolds`。',
        '',
        '## 目录',
        '',
        '## 许可',
        '',
      ].join('\n')
    case 'dirReadme':
      return [
        `# ${rel}`,
        '',
        '> 本目录面向人的说明（Project Steward 初始模板，请补充职责与入口）。',
        '',
        '## 职责',
        '',
        '## 入口',
        '',
      ].join('\n')
    case 'dirAgents':
      return [
        `# ${rel} — Agent 指引`,
        '',
        '> 本目录的局部规则；没有写到的部分继承上级 `AGENTS.md`。',
        '',
        '- 边界：',
        '- 变更前必读：',
        '- 验证方式：',
        '',
      ].join('\n')
    case 'dirIndex':
      return [
        `# ${rel} — 索引`,
        '',
        '> 本目录入口导航；新增重要文件或子目录时请更新本索引。',
        '',
        '| 路径 | 说明 |',
        '| --- | --- |',
        '|  |  |',
        '',
      ].join('\n')
    case 'plansIndex':
      return '# 计划索引\n\n> 由 Project Steward 维护；每条记录对应 `.agents/plans/` 下的一个计划文件。\n'
    case 'gitattributes':
      return '* text=auto eol=lf\n'
    case 'editorconfig':
      return [
        'root = true',
        '',
        '[*]',
        'charset = utf-8',
        'end_of_line = lf',
        'indent_style = space',
        'indent_size = 2',
        'insert_final_newline = true',
        'trim_trailing_whitespace = true',
        '',
        '[*.md]',
        'trim_trailing_whitespace = false',
        '',
      ].join('\n')
    default:
      return ''
  }
}

export function diffDocs(root, manifest) {
  return requiredDocPaths(root, manifest).filter((doc) => !existsSync(join(root, doc.rel)))
}

export function docCompleteness(root, manifest) {
  const required = requiredDocPaths(root, manifest)
  const missing = required.filter((doc) => !existsSync(join(root, doc.rel)))
  return { ok: missing.length === 0, total: required.length, present: required.length - missing.length, missing }
}

// --------------------------------------------------------------------------- gitignore & git

export function buildGitIgnoreRules(policyRaw) {
  const policy = normalizeGitPolicy(policyRaw)
  const lines = []
  if (policy.nestedAgents === 'local') {
    lines.push('**/AGENTS.md')
    if (policy.rootAgents === 'track') lines.push('!/AGENTS.md')
  }
  if (policy.rootAgents === 'local') lines.push('/AGENTS.md')
  if (policy.plans === 'local') lines.push('/.agents/plans/')
  if (policy.skills === 'local') lines.push('/.agents/skills/')
  if (policy.knowledge === 'local') lines.push('/.agents/knowledge/')
  if (policy.state === 'local') lines.push('/.agents/steward.json')
  return lines
}

function renderGitIgnoreBlock(rules) {
  const body = rules.length ? `${rules.join('\n')}\n` : ''
  return `${GITIGNORE_BEGIN}\n${body}${GITIGNORE_END}\n`
}

/** Replace the managed block in `.gitignore`, or append it; all other lines stay verbatim. */
export function mergeGitIgnoreBlock(existing, rules) {
  const block = renderGitIgnoreBlock(Array.isArray(rules) ? rules : [])
  const text = typeof existing === 'string' ? existing : ''
  const escapedBegin = GITIGNORE_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedEnd = GITIGNORE_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`^${escapedBegin}\\r?\\n[\\s\\S]*?^${escapedEnd}\\r?\\n?`, 'm')
  if (re.test(text)) return text.replace(re, block)
  if (!text) return block
  const prefix = text.endsWith('\n') ? text : `${text}\n`
  return `${prefix}${text.endsWith('\n\n') ? '' : '\n'}${block}`
}

export function readGitIgnore(root) {
  try { return readFileSync(join(root, '.gitignore'), 'utf8') } catch { return '' }
}

export async function gitTracked(root, relPath, runner) {
  const res = await runner(['-C', root, 'ls-files', '--', relPath])
  return Boolean(res?.ok && res.stdout.trim())
}

export async function gitIgnored(root, relPath, runner) {
  // --no-index also reports ignore-rule matches for tracked paths, which is
  // what lets check/inspect surface "tracked but policy says ignore" conflicts.
  const res = await runner(['-C', root, 'check-ignore', '--no-index', '-q', '--', relPath])
  return Boolean(res?.ok)
}

export async function gitStatus(root, relPath, runner) {
  if (await gitTracked(root, relPath, runner)) return 'tracked'
  if (await gitIgnored(root, relPath, runner)) return 'ignored'
  return 'untracked'
}

function groupTracked(tracked) {
  const groups = { rootAgents: [], nestedAgents: [], plans: [], skills: [], knowledge: [], state: [] }
  for (const p of tracked ?? []) {
    if (p === 'AGENTS.md') groups.rootAgents.push(p)
    else if (p.endsWith('/AGENTS.md')) groups.nestedAgents.push(p)
    if (p.startsWith(`${PLANS_REL}/`)) groups.plans.push(p)
    if (p.startsWith(`${SKILLS_REL}/`)) groups.skills.push(p)
    if (p.startsWith(`${KNOWLEDGE_REL}/`)) groups.knowledge.push(p)
    if (p === MANIFEST_REL) groups.state.push(p)
  }
  return groups
}

/**
 * Conflicts between the policy and Git's real state:
 *  - policy local, but class files are already tracked;
 *  - policy track, but representative class paths are ignored.
 */
export async function gitPolicyConflicts(root, manifest, runner) {
  const tracked = await gitListTracked(root, runner)
  const groups = groupTracked(tracked ?? [])
  const policy = normalizeGitPolicy(manifest?.gitPolicy)
  const conflicts = []
  for (const key of GIT_POLICY_KEYS) {
    if (policy[key] === 'local' && groups[key].length > 0) {
      conflicts.push({ class: key, kind: 'tracked-while-local', paths: groups[key] })
    }
  }
  const keyDirs = detectKeyDirs(root, manifest)
  const samples = {
    rootAgents: ['AGENTS.md'],
    nestedAgents: keyDirs.map((dir) => `${dir}/AGENTS.md`),
    plans: [PLANS_INDEX_REL],
    skills: [`${SKILLS_REL}/.gitkeep`],
    knowledge: [`${KNOWLEDGE_REL}/knowledge.db`],
    state: [MANIFEST_REL],
  }
  for (const key of GIT_POLICY_KEYS) {
    if (policy[key] !== 'track') continue
    const candidates = new Set([...(samples[key] ?? []), ...groups[key]])
    for (const rel of candidates) {
      const exists = groups[key].includes(rel) || existsSync(join(root, rel))
      if (!exists) continue
      if (await gitIgnored(root, rel, runner)) {
        conflicts.push({ class: key, kind: 'ignored-while-track', paths: [rel] })
        break
      }
    }
  }
  return conflicts
}

/** Deterministic, non-secret confirmation token for a concrete Git index reconciliation plan. */
export function gitReconcileToken(actions) {
  const canonical = (Array.isArray(actions) ? actions : [])
    .map((action) => ({
      op: String(action?.op ?? ''),
      class: String(action?.class ?? ''),
      paths: [...new Set(Array.isArray(action?.paths) ? action.paths : [])].sort(),
    }))
    .filter((action) => action.paths.length > 0)
    .sort((a, b) => a.class.localeCompare(b.class) || a.op.localeCompare(b.op))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16)
}

/**
 * Inspect the *current* Git state after a policy/.gitignore change and list index work
 * that needs explicit user confirmation:
 *  - local classes with tracked files -> untrack (`git rm --cached`, keep working tree);
 *  - track classes with visible untracked files -> track (`git add`).
 * This function is read-only; `executeGitReconcile` performs the confirmed operations.
 */
export async function detectGitReconcile(root, manifest, runner = createGitRunner()) {
  const tracked = await gitListTracked(root, runner)
  const untracked = await gitListUntrackedVisible(root, runner)
  if (!tracked || !untracked) return { available: false, actions: [], token: null }
  const policy = normalizeGitPolicy(manifest?.gitPolicy)
  const trackedGroups = groupTracked(tracked)
  const untrackedGroups = groupTracked(untracked)
  const actions = []
  for (const key of GIT_POLICY_KEYS) {
    if (policy[key] === 'local' && trackedGroups[key].length > 0) {
      actions.push({ op: 'untrack', class: key, paths: [...new Set(trackedGroups[key])].sort() })
    }
    if (policy[key] === 'track' && untrackedGroups[key].length > 0) {
      actions.push({ op: 'track', class: key, paths: [...new Set(untrackedGroups[key])].sort() })
    }
  }
  return { available: true, actions, token: actions.length ? gitReconcileToken(actions) : null }
}

export function formatGitReconcile(reconcile) {
  if (reconcile?.available === false) {
    return '当前项目不是 Git 仓库或 git 不可用，无法检测/处理 Git 索引。'
  }
  const actions = reconcile?.actions ?? []
  if (!actions.length) return 'Git 跟踪状态与当前策略一致，无需处理 Git 索引。'
  const lines = ['检测到当前项目的 Git 跟踪状态与策略存在以下待用户确认的处理（尚未执行）：']
  for (const action of actions) {
    const label = action.op === 'untrack'
      ? '取消跟踪并保留本地文件（git rm --cached）'
      : '纳入 Git（git add）'
    lines.push(`- ${label}：${action.class} → ${action.paths.join('、')}`)
  }
  lines.push(`以上操作只修改 Git 索引，不提交、不推送。请先向用户展示并询问是否处理；仅在用户明确同意后调用 action="reconcile_git", confirm=true, token="${reconcile.token}"。用户拒绝或未确认时不要调用，文件与索引保持原样。`)
  return lines.join('\n')
}

/**
 * Execute a reconciliation plan only when the caller supplies the token of the
 * *current* detection. A stale/missing token is refused before any Git write.
 * The caller (tool layer) is responsible for requiring explicit confirmation.
 */
export async function executeGitReconcile(root, manifest, runner = createGitRunner(), options = {}) {
  const current = await detectGitReconcile(root, manifest, runner)
  if (!current.available) return { ok: true, available: false, executed: [], remaining: current }
  if (current.actions.length === 0) return { ok: true, available: true, executed: [], remaining: current }
  const token = typeof options.token === 'string' ? options.token.trim() : ''
  if (!token || token !== current.token) {
    return {
      ok: false, available: true, executed: [], remaining: current,
      error: 'reconcile_git 的 token 缺失或不匹配：项目 Git 状态可能已变化，或尚未向用户确认；请重新预览并取得用户明确同意。',
    }
  }
  const executed = []
  for (const action of current.actions) {
    const args = action.op === 'untrack'
      ? ['-C', root, 'rm', '--cached', '--', ...action.paths]
      : ['-C', root, 'add', '--', ...action.paths]
    const res = await runner(args)
    const ok = Boolean(res?.ok)
    const item = {
      op: action.op, class: action.class, paths: action.paths, ok,
      ...(ok ? {} : { error: String(res?.stderr || res?.stdout || 'git 命令失败').trim() }),
    }
    executed.push(item)
    if (!ok) {
      const remaining = await detectGitReconcile(root, manifest, runner)
      return {
        ok: false, available: remaining.available, executed, remaining,
        error: `处理 ${action.class} 失败：${item.error}`,
      }
    }
  }
  const remaining = await detectGitReconcile(root, manifest, runner)
  return { ok: true, available: remaining.available, executed, remaining }
}

// --------------------------------------------------------------------------- recipes & scaffolds

export const RECIPES = Object.freeze({
  node: Object.freeze({
    stack: 'node',
    name: 'Node.js / TypeScript',
    markers: ['package.json', 'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb'],
    docs: [
      { title: 'pnpm — pnpm init', url: 'https://pnpm.io/cli/init' },
      { title: 'Node.js — Getting started', url: 'https://nodejs.org/en/learn/getting-started/introduction-to-nodejs' },
    ],
    guidance: [
      '先确定框架/包管理器，并查阅对应官方脚手架与官方文档（不确定时先查 Context7 或官方站点）。',
      '创建空项目用官方 `pnpm init` 或框架官方脚手架命令（如 create-vite、create-next-app）；不要手写生成器负责的配置。',
      '生成后核对 package.json、锁文件、脚本与 README，把实际使用的脚手架命令与官方文档入口记录到 `.agents/steward.json`。',
    ],
    postChecks: ['官方脚手架命令与版本已记录', '锁文件由包管理器生成', 'README/脚本与当前官方文档一致'],
  }),
  python: Object.freeze({
    stack: 'python',
    name: 'Python',
    markers: ['pyproject.toml', 'uv.lock', 'requirements.txt', 'Pipfile'],
    docs: [
      { title: 'uv — Working on projects', url: 'https://docs.astral.sh/uv/guides/projects/' },
    ],
    guidance: [
      '默认用官方 `uv init` / `uv add` 维护项目元数据与锁文件，或按项目官方文档使用 Poetry/其他工具；不要手拼依赖锁文件。',
      '生成后确认 pyproject.toml、uv.lock（或项目选定的锁文件）、运行入口与 README。',
      '把脚手架命令、文档入口与版本记录到 `.agents/steward.json`。',
    ],
    postChecks: ['依赖与锁文件由选定工具生成', 'pyproject.toml 与运行入口一致', 'README 的安装/运行命令可复现'],
  }),
  go: Object.freeze({
    stack: 'go',
    name: 'Go',
    markers: ['go.mod'],
    docs: [
      { title: 'Go — Create a module', url: 'https://go.dev/doc/tutorial/create-module' },
    ],
    guidance: [
      '用官方 `go mod init` 初始化模块，依赖通过 `go get` / `go mod tidy` 管理。',
      '生成后核对 go.mod/go.sum、包布局与 README 中的构建/测试命令。',
      '把命令与文档入口记录到 `.agents/steward.json`。',
    ],
    postChecks: ['go.mod 模块路径正确', 'go.sum 已提交/忽略策略明确', 'README 的 go run/test 命令可复现'],
  }),
  rust: Object.freeze({
    stack: 'rust',
    name: 'Rust',
    markers: ['Cargo.toml'],
    docs: [
      { title: 'Cargo — Creating a new project', url: 'https://doc.rust-lang.org/cargo/guide/creating-a-new-project.html' },
    ],
    guidance: [
      '用官方 `cargo new` / `cargo init` 创建项目，依赖用 `cargo add` 管理。',
      '生成后核对 Cargo.toml/Cargo.lock、edition 与 README 的构建/测试命令。',
      '把命令与文档入口记录到 `.agents/steward.json`。',
    ],
    postChecks: ['Cargo.toml 包名与 edition 正确', 'Cargo.lock 保留策略明确', 'README 的 cargo build/test 可复现'],
  }),
})

export function listRecipes() {
  return Object.values(RECIPES).map(cloneRecipe)
}

function cloneRecipe(recipe) {
  return {
    stack: recipe.stack,
    name: recipe.name,
    markers: [...recipe.markers],
    docs: recipe.docs.map((doc) => ({ ...doc })),
    guidance: [...recipe.guidance],
    postChecks: [...recipe.postChecks],
  }
}

export function getRecipe(stack) {
  const key = String(stack ?? '').trim().toLowerCase()
  const recipe = RECIPES[key]
  return recipe ? cloneRecipe(recipe) : null
}

/** Detect language stacks at root and immediate non-excluded subdirectories. */
export function detectStacks(root) {
  if (!root || !existsSync(root)) return []
  const targets = [{ rel: '.', abs: root }]
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { entries = [] }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue
    targets.push({ rel: entry.name, abs: join(root, entry.name) })
  }
  const grouped = new Map()
  for (const target of targets) {
    for (const recipe of Object.values(RECIPES)) {
      if (!recipe.markers.some((marker) => existsSync(join(target.abs, marker)))) continue
      let item = grouped.get(recipe.stack)
      if (!item) {
        item = { stack: recipe.stack, name: recipe.name, roots: [] }
        grouped.set(recipe.stack, item)
      }
      if (target.rel === '.') item.roots = ['.']
      else if (!item.roots.includes('.') && !item.roots.includes(target.rel)) item.roots.push(target.rel)
    }
  }
  return [...grouped.values()].map((item) => ({ ...item, roots: [...item.roots] }))
}

export function validateScaffoldRecord(input) {
  const errors = []
  const src = input && typeof input === 'object' ? input : {}
  const stack = typeof src.stack === 'string' ? src.stack.trim().toLowerCase() : ''
  const tool = typeof src.tool === 'string' ? src.tool.trim() : ''
  const command = typeof src.command === 'string' ? src.command.trim() : ''
  const docs = typeof src.docs === 'string' ? src.docs.trim() : ''
  const rootRaw = src.root === undefined || src.root === null || src.root === '' ? '.' : String(src.root)
  const root = rootRaw === '.' ? '.' : normalizeRelDir(rootRaw)
  if (!stack) errors.push('stack 必填（如 node / python / go / rust，或自定义栈名）')
  if (!tool) errors.push('tool 必填（使用的官方脚手架/工具名）')
  if (!command) errors.push('command 必填（实际执行的脚手架命令）')
  if (!docs) {
    errors.push('docs 必填（官方文档 URL）')
  } else {
    try {
      const url = new URL(docs)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') errors.push('docs 必须是 http(s) URL')
    } catch { errors.push('docs 必须是有效 URL') }
  }
  if (!root) errors.push('root 必须是项目内的相对目录（不能绝对路径或包含 ..）')
  return {
    ok: errors.length === 0,
    errors,
    record: {
      root,
      stack,
      tool,
      command,
      docs,
      version: typeof src.version === 'string' ? src.version.trim() : '',
      notes: typeof src.notes === 'string' ? src.notes.trim() : '',
      recordedAt: isoNow(),
    },
  }
}

export function recordScaffold(manifest, input, now = new Date()) {
  const check = validateScaffoldRecord(input)
  if (!check.ok) throw new Error(check.errors.join('；'))
  const next = normalizeManifest(manifest)
  const record = { ...check.record, recordedAt: isoNow(now) }
  const index = next.scaffolds.findIndex((item) => item.stack === record.stack && item.root === record.root)
  if (index >= 0) next.scaffolds[index] = record
  else next.scaffolds.push(record)
  return next
}

export function missingScaffoldRecords(root, manifest) {
  const stacks = detectStacks(root)
  const records = Array.isArray(manifest?.scaffolds) ? manifest.scaffolds : []
  const missing = []
  for (const item of stacks) {
    const uncovered = item.roots.filter((rootRel) => !records.some((record) => record.stack === item.stack && (record.root === rootRel || record.root === '.')))
    if (uncovered.length > 0) missing.push({ stack: item.stack, name: item.name, roots: uncovered })
  }
  return missing
}

// --------------------------------------------------------------------------- plans

export function slugify(title) {
  const text = String(title ?? '').normalize('NFKC').toLowerCase()
  const slug = text.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '')
  return slug || 'plan'
}

function planTemplate(title, status, date) {
  return [
    `# ${title}`,
    '',
    `> 更新: ${date} | 状态: ${status}`,
    '',
    `- **状态**：${status}`,
    '- **目标**：…',
    '',
    '## 目标',
    '',
    '## 进度表',
    '',
    '| 步骤 | 说明 | 状态 |',
    '| --- | --- | --- |',
    '| 1 | … | 待办 |',
    '',
    '## 验证',
    '',
    '## 执行记录',
    '',
    '## 决策与偏差',
    '',
  ].join('\n')
}

export function isFinalPlanStatus(status) {
  const text = String(status ?? '').trim()
  return FINAL_STATUSES.some((word) => text === word || text.startsWith(word))
}

/** Parse the plan index. `section` comes from `## <name>` headings; status is the last `(…)`. */
export function parsePlanIndex(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const entries = []
  const sections = []
  let section = 'general'
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading) {
      section = heading[1].trim()
      sections.push(section)
      continue
    }
    const m = /^\s*(?:-\s*)?(\d{2,})\s*[-—–]\s*(.*?)\s*\(([^()]*)\)\s*$/.exec(line)
    if (!m) continue
    entries.push({
      numberRaw: m[1],
      number: Number(m[1]),
      title: m[2],
      status: m[3],
      section,
      lineIndex: i,
      raw: line,
    })
  }
  return { entries, sections }
}

function readPlanIndex(root) {
  try { return readFileSync(join(root, PLANS_INDEX_REL), 'utf8') } catch { return '' }
}

function planCandidates(root, entry) {
  // Numbering is per business section, so never fall back from a business
  // directory to the general plans root (it may contain the same number).
  const sectionDir = entry.section && entry.section !== 'general' ? entry.section : ''
  if (sectionDir) return [join(root, PLANS_REL, sectionDir), join(root, ARCHIVED_REL, sectionDir)]
  return [join(root, PLANS_REL), join(root, ARCHIVED_REL)]
}

function findPlanFileForEntry(root, entry) {
  for (const dir of planCandidates(root, entry)) {
    if (!existsSync(dir)) continue
    let names
    try { names = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    const matches = names
      .filter((item) => item.isFile() && /^(\d+)[-._].*\.md$/i.test(item.name) && Number(item.name.match(/^(\d+)/)[1]) === entry.number)
      .map((item) => item.name)
      .sort()
    if (matches.length > 0) {
      const abs = join(dir, matches[0])
      return { abs, rel: relFromRoot(root, abs) }
    }
  }
  return null
}

/** List index entries with resolved plan files (live files first, then archived). */
export function listPlans(root) {
  const parsed = parsePlanIndex(readPlanIndex(root))
  const entries = parsed.entries.map((entry) => {
    const found = findPlanFileForEntry(root, entry)
    return { ...entry, path: found?.rel ?? null, exists: Boolean(found) }
  })
  return { sections: parsed.sections, entries }
}

export function latestActivePlan(root) {
  const { entries } = listPlans(root)
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]
    if (isFinalPlanStatus(entry.status)) continue
    if (entry.path && existsSync(join(root, entry.path))) return entry
  }
  return null
}

export function resolvePlanPath(root, input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('计划路径不能为空')
  const p = toPosix(input.trim())
  const plansAbs = resolve(root, PLANS_REL)
  let abs
  if (isAbsolute(p)) abs = resolve(p)
  else if (p.startsWith(`${PLANS_REL}/`)) abs = resolve(root, p)
  else abs = resolve(plansAbs, p)
  if (!isPathWithin(plansAbs, abs)) throw new Error(`计划路径必须位于 ${PLANS_REL}/ 内：${input}`)
  return abs
}

function nextPlanNumber(root, business) {
  const dir = join(root, PLANS_REL, business || '')
  let max = 0
  if (existsSync(dir)) {
    try {
      for (const name of readdirSync(dir)) {
        const m = /^(\d+)[-._].*\.md$/i.exec(name)
        if (m) max = Math.max(max, Number(m[1]))
      }
    } catch {}
  }
  return max + 1
}

function addIndexEntry(indexText, section, line) {
  const text = String(indexText ?? '').replace(/\r\n/g, '\n')
  const lines = text ? text.replace(/\n$/, '').split('\n') : ['# 计划索引']
  const heading = `## ${section}`
  let start = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === heading) { start = i; break }
  }
  if (start < 0) {
    const out = [...lines]
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    out.push('', heading, '', line)
    return `${out.join('\n')}\n`
  }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  let insertAt = end
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1
  const out = [...lines.slice(0, insertAt), line, ...lines.slice(insertAt)]
  return `${out.join('\n')}\n`
}

function updateIndexStatus(indexText, entry, status) {
  if (!entry) return indexText
  const lines = String(indexText ?? '').replace(/\r\n/g, '\n').split('\n')
  if (entry.lineIndex < 0 || entry.lineIndex >= lines.length) return indexText
  const line = lines[entry.lineIndex]
  const m = /^(\s*(?:-\s*)?\d{2,}\s*[-—–]\s*.*)\(([^()]*)\)(\s*)$/.exec(line)
  if (!m) return indexText
  lines[entry.lineIndex] = `${m[1]}(${status})${m[3]}`
  return `${lines.join('\n').replace(/\n$/, '')}\n`
}

export function createPlan(root, options = {}, now = new Date()) {
  const title = typeof options.title === 'string' ? options.title.trim() : ''
  if (!title) throw new Error('title 不能为空')
  let business = ''
  if (options.business !== undefined && options.business !== null && String(options.business).trim() !== '') {
    business = normalizeRelDir(String(options.business))
    if (!business) throw new Error(`business 必须是项目内相对目录：${options.business}`)
  }
  let status = STATUSES.includes(options.status) ? options.status : '进行中'
  const date = dateOnly(now)
  const slug = options.slug ? slugify(options.slug) : slugify(title)
  let num = nextPlanNumber(root, business)
  const dirRel = business ? `${PLANS_REL}/${business}` : PLANS_REL
  let fileRel = `${dirRel}/${String(num).padStart(2, '0')}-${slug}.md`
  while (existsSync(join(root, fileRel))) {
    num += 1
    fileRel = `${dirRel}/${String(num).padStart(2, '0')}-${slug}.md`
  }
  const content = typeof options.content === 'string' && options.content.length > 0
    ? options.content
    : planTemplate(title, status, date)
  writeTextFile(join(root, fileRel), content.endsWith('\n') ? content : `${content}\n`)
  const section = business || 'general'
  const entryLine = `${String(num).padStart(2, '0')} - ${title} (${status})`
  const indexAbs = join(root, PLANS_INDEX_REL)
  let indexText = existsSync(indexAbs) ? readFileSync(indexAbs, 'utf8') : '# 计划索引\n'
  indexText = addIndexEntry(indexText, section, entryLine)
  writeTextFile(indexAbs, indexText)
  return { path: fileRel, number: num, title, status, section, business }
}

export function updatePlanStatus(root, options = {}, now = new Date()) {
  const status = options.status
  if (!STATUSES.includes(status)) throw new Error(`status 必须是：${STATUSES.join(' / ')}`)
  const abs = resolvePlanPath(root, options.path)
  const beforeRel = relFromRoot(root, abs)
  const before = listPlans(root).entries.find((entry) => entry.path === beforeRel) ?? null
  let content = readFileSync(abs, 'utf8')
  const date = dateOnly(now)
  if (/^>\s*更新[:：]/m.test(content)) {
    content = content.replace(/^>\s*更新[:：].*$/m, `> 更新: ${date} | 状态: ${status}`)
  } else {
    content = `> 更新: ${date} | 状态: ${status}\n\n${content}`
  }
  if (/^- \*\*状态\*\*[:：]/m.test(content)) {
    content = content.replace(/^- \*\*状态\*\*[:：].*$/m, `- **状态**：${status}`)
  } else {
    content = content.replace(/^>\s*更新[:：].*$/m, `$&\n\n- **状态**：${status}`)
  }
  let afterRel = beforeRel
  if (status === '已归档' || status === '已废弃') {
    const inside = relFromRoot(join(root, PLANS_REL), abs)
    const segments = inside.split('/')
    const archivedDir = segments.length > 1 ? join(ARCHIVED_REL, ...segments.slice(0, -1)) : ARCHIVED_REL
    const archivedRel = `${toPosix(archivedDir)}/${basename(abs)}`
    const archivedAbs = join(root, archivedRel)
    writeTextFile(abs, content)
    mkdirSync(dirname(archivedAbs), { recursive: true })
    renameSync(abs, archivedAbs)
    afterRel = archivedRel
  } else {
    writeTextFile(abs, content)
  }
  const indexAbs = join(root, PLANS_INDEX_REL)
  if (before && existsSync(indexAbs)) {
    const updated = updateIndexStatus(readFileSync(indexAbs, 'utf8'), before, status)
    writeTextFile(indexAbs, updated)
  }
  const after = listPlans(root).entries.find((entry) => entry.path === afterRel) ?? null
  return { path: afterRel, status, entry: after }
}

export function appendPlanLog(root, options = {}, now = new Date()) {
  const abs = resolvePlanPath(root, options.path)
  const line = typeof options.line === 'string' ? options.line.trim() : ''
  if (!line) throw new Error('line 不能为空')
  const entry = `- ${dateOnly(now)} | ${line}`
  const content = readFileSync(abs, 'utf8')
  const parts = content.replace(/\r\n/g, '\n').split(/(?=^##\s)/m)
  const idx = parts.findIndex((part) => /^##\s*执行记录\s*$/m.test(part.split('\n')[0].trim()))
  let next
  if (idx >= 0) {
    parts[idx] = `${parts[idx].replace(/\s+$/, '')}\n\n${entry}\n`
    next = parts.join('\n')
  } else {
    next = `${content.replace(/\s+$/, '')}\n\n## 执行记录\n\n${entry}\n`
  }
  writeTextFile(abs, next)
  return { path: relFromRoot(root, abs), line: entry }
}

export function buildResumeContext(root, options = {}) {
  const plan = latestActivePlan(root)
  if (!plan) return ''
  const lines = [
    `Project Steward：项目 ${root} 有未完成计划，续作前请先读取该计划并核对进度表/执行记录。`,
    `- 最新未完成计划：${plan.path}（${plan.status}）${plan.title}`,
  ]
  if (typeof options.cwd === 'string' && options.cwd) lines.push(`- 当前工作目录：${options.cwd}`)
  return lines.join('\n')
}

// --------------------------------------------------------------------------- inspect/check/plan/apply

export async function inspectProject(root, manifest, runner) {
  const effective = normalizeManifest(manifest)
  if (!effective.keyDirs.length) effective.keyDirs = detectKeyDirs(root, effective)
  const tracked = await gitListTracked(root, runner)
  const groups = groupTracked(tracked ?? [])
  const conflicts = await gitPolicyConflicts(root, effective, runner)
  const gitignore = readGitIgnore(root)
  const rules = buildGitIgnoreRules(effective.gitPolicy)
  const merged = mergeGitIgnoreBlock(gitignore, rules)
  // Per-path view (tracked / ignored / untracked / missing + policy conflicts)
  // for every managed document and every already-tracked file in a class.
  const managed = []
  const seen = new Set()
  const pushItem = (rel, kind, policyClass) => {
    if (!rel || seen.has(rel)) return
    seen.add(rel)
    managed.push({ rel, kind, policyClass: policyClass ?? null })
  }
  for (const doc of requiredDocPaths(root, effective)) {
    const policyClass = doc.kind === 'rootAgents' ? 'rootAgents' : doc.kind === 'dirAgents' ? 'nestedAgents' : null
    pushItem(doc.rel, doc.kind, policyClass)
  }
  pushItem(PLANS_INDEX_REL, 'plansIndex', 'plans')
  pushItem(`${SKILLS_REL}/.gitkeep`, 'skillsKeep', 'skills')
  pushItem(MANIFEST_REL, 'state', 'state')
  for (const [cls, paths] of Object.entries(groups)) {
    for (const p of paths) pushItem(p, 'tracked', cls)
  }
  const items = []
  for (const item of managed) {
    const exists = existsSync(join(root, item.rel))
    let status = 'missing'
    let isTracked = false
    let ignored = false
    if (exists) {
      isTracked = await gitTracked(root, item.rel, runner)
      ignored = await gitIgnored(root, item.rel, runner)
      status = isTracked ? 'tracked' : ignored ? 'ignored' : 'untracked'
    }
    const conflict = conflicts.find((c) => c.class === item.policyClass && (
      (c.kind === 'tracked-while-local' && isTracked) || (c.kind === 'ignored-while-track' && ignored)
    ))
    items.push({ ...item, exists, status, conflict: conflict?.kind ?? null })
  }
  return {
    root,
    keyDirs: effective.keyDirs,
    gitPolicy: effective.gitPolicy,
    docs: docCompleteness(root, effective),
    stacks: detectStacks(root),
    missingScaffoldRecords: missingScaffoldRecords(root, effective),
    tracked: groups,
    conflicts,
    items,
    gitignore: {
      exists: existsSync(join(root, '.gitignore')),
      hasManagedBlock: gitignore.includes(GITIGNORE_BEGIN) && gitignore.includes(GITIGNORE_END),
      consistent: existsSync(join(root, '.gitignore')) && merged === gitignore,
      expectedRules: rules,
    },
  }
}

export async function checkProject(root, manifest, runner) {
  const inspect = await inspectProject(root, manifest, runner)
  const issues = []
  for (const doc of inspect.docs.missing) {
    issues.push({ severity: 'error', code: 'MISSING_DOC', path: doc.rel, message: `缺少文档 ${doc.rel}（可执行 project_steward action="plan" 预览，再用 apply confirm=true 创建模板）` })
  }
  if (!existsSync(join(root, PLANS_INDEX_REL))) {
    issues.push({ severity: 'error', code: 'MISSING_PLANS_INDEX', path: PLANS_INDEX_REL, message: `缺少计划索引 ${PLANS_INDEX_REL}（apply 可创建）` })
  }
  for (const item of inspect.missingScaffoldRecords) {
    issues.push({ severity: 'warn', code: 'MISSING_SCAFFOLD_RECORD', message: `检测到 ${item.name} 语言栈（${item.roots.join(', ')}）但缺少官方脚手架记录；请按官方文档执行脚手架后用 action="record_scaffold" 记录` })
  }
  for (const conflict of inspect.conflicts) {
    issues.push({ severity: 'warn', code: conflict.kind === 'tracked-while-local' ? 'TRACKED_WHILE_LOCAL' : 'IGNORED_WHILE_TRACK', message: `${conflict.class}：${conflict.kind === 'tracked-while-local' ? `策略为 local 但文件已被 Git 跟踪（${conflict.paths.join(', ')}）；可改为 track 或显式 git rm --cached` : `策略为 track 但路径被忽略（${conflict.paths.join(', ')}）；可改为 local 或调整 .gitignore`}` })
  }
  if (!inspect.gitignore.exists || !inspect.gitignore.consistent) {
    issues.push({ severity: 'warn', code: 'GITIGNORE_POLICY', path: '.gitignore', message: '`.gitignore` 的 Project Steward 受管区块缺失或与当前策略不一致；执行 apply confirm=true 可同步' })
  }
  return { ok: !issues.some((issue) => issue.severity === 'error'), issues, inspect }
}

/** Pure plan of files/directives apply would create or rewrite (no writes). */
export function buildApplyPlan(root, manifest, options = {}) {
  const effective = normalizeManifest(manifest)
  if (!effective.keyDirs.length) effective.keyDirs = detectKeyDirs(root, effective)
  const ops = []
  for (const doc of requiredDocPaths(root, effective)) {
    if (existsSync(join(root, doc.rel))) continue
    ops.push({ rel: doc.rel, kind: doc.kind, content: renderStub(doc.kind, { root, rel: doc.rel }), overwrite: false })
  }
  if (!existsSync(join(root, PLANS_INDEX_REL))) {
    ops.push({ rel: PLANS_INDEX_REL, kind: 'plansIndex', content: renderStub('plansIndex', { root }), overwrite: false })
  }
  if (!existsSync(join(root, SKILLS_REL, '.gitkeep'))) {
    ops.push({ rel: `${SKILLS_REL}/.gitkeep`, kind: 'skillsKeep', content: '', overwrite: false })
  }
  if (!existsSync(join(root, '.gitattributes'))) {
    ops.push({ rel: '.gitattributes', kind: 'gitattributes', content: renderStub('gitattributes', { root }), overwrite: false })
  }
  if (!existsSync(join(root, '.editorconfig'))) {
    ops.push({ rel: '.editorconfig', kind: 'editorconfig', content: renderStub('editorconfig', { root }), overwrite: false })
  }
  if (typeof options.version === 'string' && options.version.trim() && !existsSync(join(root, 'VERSION'))) {
    ops.push({ rel: 'VERSION', kind: 'version', content: `${options.version.trim()}\n`, overwrite: false })
  }
  const gitignoreAbs = join(root, '.gitignore')
  const existing = existsSync(gitignoreAbs) ? readFileSync(gitignoreAbs, 'utf8') : ''
  const merged = mergeGitIgnoreBlock(existing, buildGitIgnoreRules(effective.gitPolicy))
  if (!existsSync(gitignoreAbs) || merged !== existing) {
    ops.push({ rel: '.gitignore', kind: 'gitignore', content: merged, overwrite: true })
  }
  ops.push({ rel: MANIFEST_REL, kind: 'manifest', content: jsonText(effective), overwrite: true })
  return { manifest: effective, operations: ops }
}

export function applyStewardPlan(root, manifest, options = {}) {
  const plan = buildApplyPlan(root, manifest, options)
  const created = []
  const changed = []
  for (const op of plan.operations) {
    const abs = join(root, op.rel)
    const existed = existsSync(abs)
    if (existed && !op.overwrite) continue
    writeTextFile(abs, op.content)
    if (existed) changed.push(op.rel)
    else created.push(op.rel)
  }
  return { manifest: plan.manifest, operations: plan.operations.map((op) => ({ rel: op.rel, kind: op.kind })), created, changed }
}

function formatInspectItems(items, limit = 24) {
  const present = (items ?? []).filter((item) => item.exists)
  if (!present.length) return '（无）'
  const rendered = present.slice(0, limit).map((item) => `${item.rel}=${item.status}${item.conflict ? `(${item.conflict})` : ''}`)
  return `${rendered.join('；')}${present.length > limit ? `；…（共 ${present.length} 项）` : ''}`
}

/** Human/agent-readable report used by the tool; keeps output bounded. */
export function formatInspect(inspect) {
  return [
    `项目根：${inspect.root}`,
    `keyDirs：${inspect.keyDirs?.length ? inspect.keyDirs.join('、') : '（无）'}`,
    `文档：${inspect.docs?.present ?? 0}/${inspect.docs?.total ?? 0} 完整${inspect.docs?.missing?.length ? `；缺失：${inspect.docs.missing.map((m) => m.rel).join('、')}` : ''}`,
    `Git 策略：${Object.entries(inspect.gitPolicy ?? {}).map(([k, v]) => `${k}=${v}`).join('、')}`,
    `Git 受管区块：${inspect.gitignore?.hasManagedBlock ? '存在' : '缺失'}；${inspect.gitignore?.consistent ? '与策略一致' : '与策略不一致/未创建'}`,
    `已跟踪：rootAgents=${inspect.tracked?.rootAgents?.length ?? 0} nestedAgents=${inspect.tracked?.nestedAgents?.length ?? 0} plans=${inspect.tracked?.plans?.length ?? 0} skills=${inspect.tracked?.skills?.length ?? 0} knowledge=${inspect.tracked?.knowledge?.length ?? 0} state=${inspect.tracked?.state?.length ?? 0}`,
    `逐项 Git 状态：${formatInspectItems(inspect.items)}`,
    `检测到语言栈：${inspect.stacks?.length ? inspect.stacks.map((s) => `${s.stack}（${s.roots.join(', ')}）`).join('；') : '（无）'}`,
    `缺失脚手架记录：${inspect.missingScaffoldRecords?.length ? inspect.missingScaffoldRecords.map((s) => `${s.stack}（${s.roots.join(', ')}）`).join('；') : '（无）'}`,
    `策略冲突：${inspect.conflicts?.length ? inspect.conflicts.map((c) => `${c.class}:${c.kind}`).join('；') : '（无）'}`,
  ].join('\n')
}

export function formatCheck(report) {
  const lines = [`检查结果：${report.ok ? '通过（无 error）' : '未通过（存在 error）'}`]
  if (!report.issues?.length) lines.push('无问题。')
  else for (const issue of report.issues) lines.push(`- [${issue.severity}] ${issue.code}${issue.path ? ` ${issue.path}` : ''}：${issue.message}`)
  return lines.join('\n')
}

export function formatApplyPlan(plan) {
  const ops = plan.operations.map((op) => `${op.kind === 'manifest' || op.kind === 'gitignore' ? '更新' : '创建'} ${op.rel}（${op.kind}）`)
  return [`待执行操作（${ops.length} 项）：`, ...ops.map((line) => `- ${line}`)].join('\n')
}
