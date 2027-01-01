import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Pure helpers for @caleee/dsh-feedback (no filesystem, process or DSH wiring).
 * index.js owns the hooks/tools/gh/session-log wiring; decisions live here so they
 * can be unit-tested. See docs/DETAIL.md for the full behaviour.
 */

/** Default local clones and declaration sources of the monitored repositories. */
export const DEFAULT_REPOS = {
  'caleee/skills': { path: '~/Documents/repository/skills', source: 'skills.json' },
  'caleee/dsh-plugins': { path: '~/Documents/repository/dsh-plugins', source: 'packages' },
}

/** Submission value levels. high/medium auto-create; low requires user confirmation. */
export const VALUE_LEVELS = ['high', 'medium', 'low']

/** Expand a leading `~` against the given home directory. */
export function expandHome(path, home = homedir()) {
  if (typeof path !== 'string') return path
  if (path === '~') return home
  if (path.startsWith('~/')) return join(home, path.slice(2))
  return path
}

/** Resolve plugin config into concrete paths/options (defaults use env/home). */
export function resolveOptions(config = {}, { home = homedir(), env = process.env } = {}) {
  const input = config && typeof config === 'object' ? config : {}
  const dshHome = env.DSH_HOME || join(home, '.dsh')
  const cacheDir = typeof input.cacheDir === 'string' && input.cacheDir.trim() ? input.cacheDir : (env.XDG_CACHE_HOME || join(home, '.cache'))
  const stateDir = typeof input.stateDir === 'string' && input.stateDir.trim() ? input.stateDir : join(dshHome, 'feedback')
  const sessionRoot = typeof input.sessionRoot === 'string' && input.sessionRoot.trim() ? input.sessionRoot : join(dshHome, 'sessions')
  const maxAgeMs = typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0 ? input.maxAgeMs : 7 * 24 * 60 * 60 * 1000
  const maxEvidenceBytes = typeof input.maxEvidenceBytes === 'number' && Number.isFinite(input.maxEvidenceBytes) && input.maxEvidenceBytes > 0 ? input.maxEvidenceBytes : 2048
  return {
    cacheDir,
    markDir: join(cacheDir, 'dsh-feedback'),
    stateDir,
    sessionRoot,
    maxAgeMs,
    maxEvidenceBytes,
    ghBin: typeof input.ghBin === 'string' && input.ghBin.trim() ? input.ghBin : 'gh',
    ghRunner: typeof input.ghRunner === 'function' ? input.ghRunner : null,
    reposInput: input.repos && typeof input.repos === 'object' ? input.repos : {},
    configMonitors: Array.isArray(input.monitors) ? input.monitors : [],
  }
}

/** Compact drift summary for tool JSON output. */
export function summarizeDrift(drift = {}) {
  const map = (m) => ({ id: m.id, name: m.name, repo: m.repo })
  return { added: (drift?.added ?? []).map(map), removed: (drift?.removed ?? []).map(map) }
}

/** Textual hints that a tool result represents a failure (used to flag candidates). */
export const ERROR_HINT_PATTERNS = [
  [/Traceback \(most recent call last\)/, 'python-traceback'],
  [/(?:^|\n)\s*(?:Error|TypeError|ReferenceError|SyntaxError|ValueError|KeyError|ModuleNotFoundError|AttributeError|Exception|AssertionError):/, 'error-line'],
  [/(?:^|\n)\s*✖/, 'test-fail-mark'],
  [/(?:^|\n)\s*FAIL(?:ED|URE)?\b/, 'fail-line'],
  [/(?:\bexit code|exited with code)\s+[1-9]\d*/i, 'nonzero-exit'],
  [/command not found/, 'command-not-found'],
  [/\b(?:ENOENT|EACCES|EPERM|ERR_[A-Z_]{3,})\b/, 'error-code'],
]

export function safeText(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value ?? null) ?? '' } catch { return '' }
}

function toolArgsOf(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return null }
  }
  return value && typeof value === 'object' ? value : null
}

function toolNameOf(use) {
  return typeof use?.name === 'string' ? use.name : (typeof use?.tool === 'string' ? use.tool : '')
}

/** Plain text blocks of a DSH tool result (never chat text or images). */
export function extractResultText(result) {
  if (typeof result === 'string') return result
  if (!result || typeof result !== 'object') return ''
  const content = result.content
  if (Array.isArray(content)) {
    return content.filter((block) => block && typeof block.text === 'string').map((block) => block.text).join('\n')
  }
  if (typeof result.value === 'string') return result.value
  if (typeof result.error === 'string') return result.error
  if (typeof result.error?.message === 'string') return result.error.message
  return ''
}

/** Failure codes carried inside a structured JSON tool result (e.g. pipeline's `{ok:false,error}`). */
const STRUCTURED_FAILURE_CODE = /(?:FAIL(?:ED|URE)?|EXCEEDED|INVALID|TIMEOUT|UNAVAILABLE|CRASH|ERROR)/i

function structuredPayloadOf(result, text) {
  if (result && typeof result === 'object' && !Array.isArray(result) && typeof result.ok === 'boolean') return result
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch { return null }
}

/** Detect a failure/异常 signal in a tool result (contract fields + failure hints + structured failure payloads). */
export function detectFailure(result) {
  const signals = []
  if (result && typeof result === 'object') {
    if (result.isError === true) signals.push('isError')
    if (result.error !== undefined) signals.push('error')
  }
  const text = extractResultText(result)
  for (const [pattern, name] of ERROR_HINT_PATTERNS) {
    if (pattern.test(text)) signals.push(name)
  }
  // 工具可能把失败放在成功结果（isError=false）的 JSON 正文里：pipeline 的
  // `{ok:false,blocked:true,error:'REVIEW_MAX_ATTEMPTS_EXCEEDED'}` 实测不会命中上面的
  // 文本提示，因此补一条结构化失败信号；常规门禁码（如 PIPELINE_ALIGN_GATE）不误报。
  const payload = structuredPayloadOf(result, text)
  if (payload && payload.ok === false) {
    const code = typeof payload.error === 'string' ? payload.error : (typeof payload.code === 'string' ? payload.code : '')
    if (code === '') signals.push('structured-not-ok')
    else if (STRUCTURED_FAILURE_CODE.test(code)) signals.push(`structured-error:${code}`)
  }
  return { flagged: signals.length > 0, signals: [...new Set(signals)] }
}

const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]'],
  [/\b([A-Za-z0-9_.-]*?(?:api[_-]?key|token|secret|password|passwd))\b(["']?\s*[=:]\s*)(["']?)([^\s"',;&}\]]+)\3/gi, '$1$2[REDACTED]'],
  [/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[REDACTED]'],
]

/** Redact obvious secrets before evidence leaves memory / is written to an issue. */
export function redactText(text) {
  let out = String(text ?? '')
  for (const [pattern, replacement] of SECRET_RULES) out = out.replace(pattern, replacement)
  return out
}

/** Recursively redact every string in an evidence object (agent/other fields included). */
function redactDeep(value) {
  if (typeof value === 'string') return redactText(value)
  if (Array.isArray(value)) return value.map(redactDeep)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      if (typeof val === 'string' && /(?:api[_-]?key|token|secret|password|passwd)$/i.test(key)) out[key] = '[REDACTED]'
      else out[key] = redactDeep(val)
    }
    return out
  }
  return value
}

/**
 * Compact a large JSON evidence result before it enters an issue/brief: arrays become
 * `[N items]`, long strings are clipped, deep objects collapse to `{…}`. Keeps scalar
 * summary fields (ok/error/drift/…) readable without dumping monitor lists.
 */
function compactJsonValue(value, depth = 0) {
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 120)}…` : value
  if (Array.isArray(value)) {
    if (value.length === 0) return []
    if (depth >= 2 || value.length > 5 || value.some((item) => item && typeof item === 'object')) return `[${value.length} items]`
    return value.map((item) => compactJsonValue(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    if (depth >= 3) return '{…}'
    const out = {}
    for (const [key, val] of Object.entries(value)) out[key] = compactJsonValue(val, depth + 1)
    return out
  }
  return value
}

/** Redact + bound a tool result; large JSON results are structurally compacted. */
export function summarizeEvidenceResult(text, maxBytes = 2048) {
  const redacted = redactText(text)
  const clipped = clipText(redacted, maxBytes)
  if (Buffer.byteLength(redacted, 'utf8') <= 512) return clipped
  try {
    const data = JSON.parse(redacted)
    if (!data || typeof data !== 'object') return clipped
    const compact = JSON.stringify(compactJsonValue(data, 0))
    return Buffer.byteLength(compact, 'utf8') < Buffer.byteLength(clipped, 'utf8') ? clipText(compact, maxBytes) : clipped
  } catch {
    return clipped
  }
}

/** Bound text by UTF-8 byte size (keeps valid code points). */
export function clipText(text, maxBytes = 2048) {
  const s = String(text ?? '')
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 2048
  if (Buffer.byteLength(s, 'utf8') <= limit) return s
  const suffix = '\n…[truncated]'
  const budget = Math.max(0, limit - Buffer.byteLength(suffix, 'utf8'))
  let out = ''
  let bytes = 0
  for (const ch of s) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > budget) break
    out += ch
    bytes += size
  }
  return out + suffix
}

/** Compact, redacted summary of tool arguments (key fields first). */
export function summarizeArgs(args, maxBytes = 2048) {
  const value = toolArgsOf(args)
  if (!value) {
    const raw = typeof args === 'string' ? args : safeText(args)
    return clipText(redactText(raw), maxBytes)
  }
  const picked = {}
  for (const key of ['command', 'cmd', 'code', 'file_path', 'path', 'filePath', 'pattern', 'name', 'url', 'query']) {
    if (value[key] !== undefined) picked[key] = value[key]
  }
  const source = Object.keys(picked).length ? picked : value
  const text = Object.entries(source).map(([key, val]) => `${key}=${typeof val === 'string' ? val : safeText(val)}`).join(' ')
  return clipText(redactText(text), maxBytes)
}

/** Build one captured evidence item from a tools/result event. */
export function evidenceFromExec(monitorId, exec, result, maxBytes = 2048, context = {}) {
  const use = exec && typeof exec === 'object' ? exec : {}
  const tool = toolNameOf(use)
  const args = summarizeArgs(use.arguments ?? use.args, maxBytes)
  const failure = detectFailure(result)
  return {
    at: new Date().toISOString(),
    monitorId: String(monitorId ?? ''),
    tool,
    args,
    result: summarizeEvidenceResult(extractResultText(result), maxBytes),
    flagged: failure.flagged,
    signals: failure.signals,
    ...(context?.sessionId ? { sessionId: String(context.sessionId) } : {}),
    ...(context?.cwd ? { cwd: String(context.cwd) } : {}),
  }
}

/** Merge agent-supplied evidence with captured session evidence; keep the latest 10. */
export function normalizeEvidence(input, captured = [], maxBytes = 2048) {
  const out = []
  const push = (item) => {
    if (item === undefined || item === null || item === '') return
    if (typeof item === 'string') {
      out.push({ at: new Date().toISOString(), tool: 'agent', result: clipText(redactText(item), maxBytes) })
      return
    }
    if (typeof item !== 'object') return
    const next = redactDeep(item)
    if (next.args !== undefined) next.args = clipText(String(next.args), maxBytes)
    if (next.result !== undefined) next.result = clipText(String(next.result), maxBytes)
    out.push(next)
  }
  if (Array.isArray(input)) for (const item of input) push(item)
  else push(input)
  if (Array.isArray(captured)) for (const item of captured) push(item)
  return out.slice(-10)
}

/** Match a tool use against the watchlist. Returns the first matching monitor or null. */
export function matchMonitor(monitors, use) {
  if (!Array.isArray(monitors) || !use || typeof use !== 'object') return null
  const tool = toolNameOf(use)
  const args = toolArgsOf(use.arguments ?? use.args)
  if (tool === 'skill') {
    const name = args?.name ?? args?.skill
    if (typeof name !== 'string' || !name) return null
    // A plugin's runtime skill wins over the same-named skill in the skills repo.
    for (const monitor of monitors) {
      const runtimeSkills = monitor?.match?.runtimeSkills
      if (Array.isArray(runtimeSkills) && runtimeSkills.includes(name)) return monitor
    }
    for (const monitor of monitors) {
      if (monitor?.match?.skill === name) return monitor
    }
    return null
  }
  for (const monitor of monitors) {
    const tools = monitor?.match?.tools
    if (Array.isArray(tools) && tools.includes(tool)) return monitor
  }
  if (tool.startsWith('mcp__')) {
    const server = tool.split('__')[1]
    for (const monitor of monitors) {
      const want = monitor?.match?.mcp
      if (Array.isArray(want) ? want.includes(server) : want === server) return monitor
    }
  }
  const command = args?.command ?? args?.cmd
  if (typeof command === 'string' && command.trim()) {
    const first = command.trim()
    for (const monitor of monitors) {
      const commands = monitor?.match?.commands
      if (!Array.isArray(commands)) continue
      for (const candidate of commands) {
        if (typeof candidate !== 'string' || !candidate) continue
        if (candidate.startsWith('re:')) {
          try { if (new RegExp(candidate.slice(3)).test(first)) return monitor } catch {}
        } else if (first === candidate || first.startsWith(candidate)) {
          return monitor
        }
      }
    }
  }
  return null
}

/** Effective watchlist = baseline - override.removed + override.added + config overrides (by id). */
export function mergeMonitors(base = [], override = null, configMonitors = []) {
  const removed = new Set(Array.isArray(override?.removed) ? override.removed : [])
  const byId = new Map()
  for (const monitor of base ?? []) if (monitor?.id && !removed.has(monitor.id)) byId.set(monitor.id, monitor)
  for (const monitor of override?.added ?? []) if (monitor?.id) byId.set(monitor.id, monitor)
  for (const monitor of configMonitors ?? []) if (monitor?.id) byId.set(monitor.id, monitor)
  return [...byId.values()]
}

/** Record confirmed drift into the local override file state (additions/removals by id). */
export function applyDriftToOverride(override, diff) {
  const added = new Map((override?.added ?? []).filter((m) => m?.id).map((m) => [m.id, m]))
  const removed = new Set(override?.removed ?? [])
  for (const monitor of diff?.added ?? []) {
    if (!monitor?.id) continue
    removed.delete(monitor.id)
    added.set(monitor.id, monitor)
  }
  for (const item of diff?.removed ?? []) {
    const id = typeof item === 'string' ? item : item?.id
    if (!id) continue
    added.delete(id)
    removed.add(id)
  }
  return { version: 1, added: [...added.values()], removed: [...removed] }
}

/** Derive monitored skill entries from caleee/skills' derived skills.json. */
export function monitorsFromSkillsJson(repo, text) {
  let data
  try { data = JSON.parse(String(text ?? '')) } catch { return null }
  const skills = Array.isArray(data?.skills) ? data.skills : null
  if (!skills) return null
  return skills.filter((skill) => skill && typeof skill.name === 'string').map((skill) => ({
    id: `skill:${skill.name}`,
    kind: 'skill',
    name: skill.name,
    repo,
    match: { skill: skill.name },
    ...(skill.path ? { path: skill.path } : {}),
    ...(skill.version ? { version: skill.version } : {}),
  }))
}

/** Derive monitored plugin entries from dsh-plugins packages/* (packages with dsh.bundle.patch). */
export function monitorsFromPackages(repo, packages) {
  if (!Array.isArray(packages)) return null
  return packages
    .filter(({ pkg }) => pkg && pkg.dsh?.bundle?.patch)
    .map(({ dir, pkg }) => ({
      id: `plugin:${dir}`,
      kind: 'plugin',
      name: pkg.name,
      repo,
      match: {},
      ...(pkg.version ? { version: pkg.version } : {}),
    }))
}

/**
 * Compare the effective watchlist with discovery results.
 * `reposScanned` lists repos whose declaration source was read successfully; entries of
 * other repos (unreadable source) are never reported as removed.
 */
export function diffMonitors(monitors, discovered, reposScanned = null) {
  const scanned = reposScanned
    ? new Set(reposScanned)
    : new Set((discovered ?? []).map((m) => m?.repo).filter(Boolean))
  const known = new Set((monitors ?? []).filter((m) => m?.id).map((m) => m.id))
  const found = new Set((discovered ?? []).filter((m) => m?.id).map((m) => m.id))
  const added = (discovered ?? []).filter((m) => m?.id && !known.has(m.id))
  // Only kinds expressible by the declaration sources (skill/plugin) can be removed by
  // drift; cli/mcp entries are maintained by config/override and never auto-removed.
  const removed = (monitors ?? []).filter((m) => m?.id && (!m.kind || ['skill', 'plugin'].includes(m.kind)) && scanned.has(m.repo) && !found.has(m.id))
  return { added, removed }
}

/** Value confirmation gate: high/medium auto-create; low and duplicates require confirmation. */
export function submissionGate({ value, confirmed = false, duplicateCount = 0, evidenceCount = null } = {}) {
  if (!VALUE_LEVELS.includes(value)) return { allowed: false, reason: 'invalid_value' }
  if (duplicateCount > 0 && !confirmed) return { allowed: false, reason: 'possible_duplicates' }
  if (value === 'low' && !confirmed) return { allowed: false, reason: 'needs_user_confirmation' }
  if (value === 'high' && evidenceCount === 0 && !confirmed) return { allowed: false, reason: 'insufficient_evidence' }
  return { allowed: true, reason: null }
}

export function renderIssueTitle(monitor, title) {
  const raw = String(title ?? '').trim()
  const prefix = `[feedback:${monitor?.id ?? 'unknown'}]`
  return `${prefix} ${raw}`.slice(0, 256)
}

/** Render the GitHub issue body with a parseable metadata comment and evidence JSON block. */
export function renderIssueBody({ monitor, meta = {}, summary = '', impact = '', suggestion = '', evidence = [], value = 'medium', valueReason = '' }) {
  const cleanMeta = { version: 1, monitor: monitor?.id ?? null, repo: monitor?.repo ?? null, kind: monitor?.kind ?? null, value, ...meta }
  const lines = [
    '<!-- dsh-feedback:meta',
    JSON.stringify(cleanMeta),
    '-->',
    '',
    '## 目标',
    `- 受监控对象：\`${monitor?.name ?? monitor?.id ?? 'unknown'}\`（${monitor?.kind ?? 'unknown'}）`,
    `- 目标仓库：\`${monitor?.repo ?? 'unknown'}\``,
    '',
    '## 价值评估',
    `- 等级：**${value}**`,
    `- 理由：${String(valueReason || meta.valueReason || '（未提供）')}`,
    '',
    '## 问题描述',
    String(summary ?? '').trim() || '（未提供）',
  ]
  if (impact && String(impact).trim()) lines.push('', '## 影响', String(impact).trim())
  if (suggestion && String(suggestion).trim()) lines.push('', '## 建议', String(suggestion).trim())
  const sourceLines = []
  if (meta.project) sourceLines.push(`- 项目：${meta.project}`)
  if (meta.session) sourceLines.push(`- 来源会话：${meta.session}`)
  if (meta.createdAt) sourceLines.push(`- 时间：${meta.createdAt}`)
  sourceLines.push(`- DSH：${meta.dshVersion ?? '未知'}`)
  if (meta.node) sourceLines.push(`- Node：${meta.node}`)
  lines.push('', '## 来源', ...sourceLines)
  if (Array.isArray(evidence) && evidence.length) {
    lines.push('', '## 原始证据（已脱敏/截断）', '', '```json', JSON.stringify(evidence, null, 2), '```')
  }
  return lines.join('\n') + '\n'
}

/** Parse the metadata comment and evidence JSON block out of an issue body. */
export function parseIssueBody(body) {
  const text = String(body ?? '')
  let meta = null
  const metaMatch = text.match(/<!--\s*dsh-feedback:meta\s*\r?\n([\s\S]*?)\r?\n-->/)
  if (metaMatch) {
    try { meta = JSON.parse(metaMatch[1]) } catch { meta = null }
  }
  let evidence = []
  const evidenceMatch = text.match(/##\s*原始证据[^\n]*\r?\n+```json\s*\r?\n([\s\S]*?)\r?\n```/)
  if (evidenceMatch) {
    try {
      const parsed = JSON.parse(evidenceMatch[1])
      if (Array.isArray(parsed)) evidence = parsed
    } catch {}
  }
  const section = (heading) => {
    const match = text.match(new RegExp(`##\\s*${heading}\\s*\\r?\\n+([\\s\\S]*?)(?=\\r?\\n##\\s|$)`))
    return match ? match[1].trim() : ''
  }
  const sections = { summary: section('问题描述'), impact: section('影响'), suggestion: section('建议') }
  return { meta, evidence, sections }
}

/** Keyword query used for the open-issue duplicate check. */
export function buildDuplicateQuery(monitor, title) {
  const clean = String(title ?? '').replace(/^\[feedback:[^\]]+\]\s*/, '').trim()
  const name = String(monitor?.name ?? '').split('/').pop()
  return [name, clean].filter(Boolean).join(' ').slice(0, 200)
}

/** Parse an issue URL, `owner/repo#number`, or a plain number (with repo). */
export function parseIssueRef(input, repo = null) {
  const text = String(input ?? '').trim()
  const url = text.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/)
  if (url) return { repo: url[1], number: Number(url[2]) }
  const hash = text.match(/^([\w.-]+\/[\w.-]+)#(\d+)$/)
  if (hash) return { repo: hash[1], number: Number(hash[2]) }
  if (/^#?\d+$/.test(text) && repo) return { repo, number: Number(text.replace('#', '')) }
  return null
}

/**
 * Extract matched tool calls (and their results) from a session.v4.jsonl text.
 * Matching uses the same monitor rules as live hooks; only matched calls are returned.
 */
export function parseSessionLog(text, { monitor = null, limit = 20, maxBytes = 2048 } = {}) {
  if (!monitor) return { entries: [], total: 0 }
  const calls = new Map()
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    if (event?.type === 'tool/call') {
      const data = event.data ?? {}
      if (!matchMonitor([monitor], { name: data.name, arguments: data.arguments })) continue
      const callId = data.callId ?? `seq:${event.seq}`
      calls.set(callId, {
        at: typeof event.time === 'number' ? event.time : null,
        tool: typeof data.name === 'string' ? data.name : '',
        args: summarizeArgs(data.arguments, maxBytes),
        result: '',
        flagged: false,
        callId,
      })
    } else if (event?.type === 'tool/result') {
      const data = event.data ?? {}
      const message = data.message ?? {}
      const entry = calls.get(message.toolCallId ?? data.toolCallId)
      if (!entry) continue
      const content = Array.isArray(message.content) ? message.content : []
      const resultText = extractResultText({ content })
      const errorText = extractResultText({ error: data.error })
      entry.result = summarizeEvidenceResult([resultText, errorText].filter(Boolean).join('\n'), maxBytes)
      const failureInput = { content }
      if (message.isError === true) failureInput.isError = true
      if (data.error !== undefined) failureInput.error = data.error
      entry.flagged = detectFailure(failureInput).flagged
    }
  }
  const entries = [...calls.values()]
  const bounded = Number.isFinite(limit) && limit > 0 ? entries.slice(-limit) : entries
  return { entries: bounded, total: entries.length }
}

/** Render the investigation brief returned by feedback_start. */
export function renderInvestigationBrief({ issue, parsed, monitor, repoPath, target = null, sessionInfo, sessionId }) {
  const meta = parsed?.meta ?? null
  const evidence = Array.isArray(parsed?.evidence) ? parsed.evidence : []
  const lines = []
  const pushEvidenceDetail = (item) => {
    if (item.args) lines.push(`  - 参数摘要：${String(item.args).replace(/\n/g, ' ')}`)
    if (item.result) lines.push(`  - 结果摘录：${clipText(String(item.result).replace(/\n/g, ' '), 600)}`)
  }
  lines.push(`# 调查简报 — ${issue?.title ?? '（未取到标题）'}`, '')
  lines.push('## Issue', '')
  lines.push(`- 仓库：#${issue?.number ?? '?'} ${issue?.repo ?? ''}（${issue?.url ?? '无 URL'}）`)
  lines.push(`- 状态：${issue?.state ?? 'unknown'}；作者：${issue?.author ?? 'unknown'}；创建：${issue?.createdAt ?? 'unknown'}`)
  if (Array.isArray(issue?.labels) && issue.labels.length) {
    lines.push(`- 标签：${issue.labels.map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean).join('、')}`)
  }
  lines.push(`- 投递价值（issue 元数据）：${meta?.value ?? 'unknown'}${meta?.valueReason ? `（${meta.valueReason}）` : ''}`)
  lines.push(`- 受监控对象：${monitor ? `${monitor.name ?? monitor.id}（${monitor.kind ?? 'unknown'}）` : '（无法从 issue 解析元数据）'}`)
  if (repoPath) {
    const extras = []
    if (target?.version) extras.push(`版本 ${target.version}`)
    if (target?.commit) extras.push(`commit ${target.commit}`)
    lines.push(`- 目标仓库本地路径：${repoPath}${extras.length ? `（${extras.join('，')}）` : ''}`)
  }
  if (sessionId) lines.push(`- 来源会话：${sessionId}`)
  const sections = parsed?.sections ?? {}
  lines.push('', '## 问题描述', '', sections.summary || '（issue 正文未包含问题描述）')
  if (sections.impact) lines.push('', '## 影响', '', sections.impact)
  if (sections.suggestion) lines.push('', '## 建议', '', sections.suggestion)
  const comments = Array.isArray(issue?.comments) ? issue.comments : []
  lines.push('', '## 已有评论', '')
  if (comments.length) {
    for (const comment of comments.slice(-10)) {
      const author = comment?.author?.login ?? comment?.author ?? 'unknown'
      const body = clipText(redactText(String(comment?.body ?? '').replace(/\n/g, ' ')), 400)
      lines.push(`- ${author}（${comment?.createdAt ?? 'unknown'}）：${body}`)
    }
  } else {
    lines.push('- （暂无评论）')
  }
  lines.push('', '## 二次确认清单（先复核，再决定是否进入计划/实施）', '')
  lines.push('- [ ] 问题当前仍可复现（对照目标仓当前版本/提交，必要时复跑原始命令）')
  lines.push('- [ ] 尚未被修复（查看目标仓近期提交、CHANGELOG、已关闭 issue/PR）')
  lines.push('- [ ] 不与已有 issue/PR 重复（可再跑一次查重）')
  lines.push('- [ ] 归因确属受监控对象（排除项目用法、环境、其他依赖）')
  lines.push('- [ ] 价值仍成立（high/medium/low）→ 值得进入计划或实施')
  lines.push('- [ ] 已把复核结论用 `feedback_update` 评论到 issue（或说明关闭理由）')
  lines.push('', '## 投递时证据', '')
  if (evidence.length) {
    for (const item of evidence) {
      lines.push(`- 工具：\`${item.tool ?? 'unknown'}\`；时间：${item.at ?? 'unknown'}${item.flagged ? '；**异常信号**' : ''}`)
      pushEvidenceDetail(item)
    }
  } else {
    lines.push('- （issue 正文未包含结构化证据）')
  }
  lines.push('', '## 本机会话日志摘录', '')
  if (sessionInfo?.found && sessionInfo.entries?.length) {
    for (const entry of sessionInfo.entries) {
      const at = typeof entry.at === 'number' ? new Date(entry.at).toISOString() : 'unknown'
      lines.push(`- 时间：${at}；工具：\`${entry.tool ?? 'unknown'}\`${entry.flagged ? '；**异常信号**' : ''}`)
      pushEvidenceDetail(entry)
    }
  } else {
    lines.push(`- 未找到可用会话日志摘录${sessionInfo?.reason ? `：${sessionInfo.reason}` : ''}`)
  }
  lines.push('', '## 建议下一步', '')
  lines.push('1. 按上方清单复核；复核认为仍成立且有价值 → 在目标仓进入计划流程（plan-persist / pipeline）或直接修复，并用 `feedback_update` 记录结论。')
  lines.push('2. 认为无价值/重复/已修复 → 用 `feedback_update` 评论理由并关闭。')
  lines.push('', '> 本简报由 dsh-feedback 按 issue 元数据与本机会话日志自动整理，仅供调查参考；结论由处理者复核。')
  return lines.join('\n') + '\n'
}

/** Steer reminder text for flagged candidates (one per session). */
export function reminderText(candidates = []) {
  const lines = (Array.isArray(candidates) ? candidates : []).map((candidate) => {
    const name = candidate.name ?? candidate.monitorId ?? 'unknown'
    const tool = candidate.tool ? `；工具 \`${candidate.tool}\`` : ''
    const signals = Array.isArray(candidate.signals) && candidate.signals.length ? `；信号 ${candidate.signals.join('/')}` : ''
    return `- ${name}（${candidate.monitorId ?? ''}${tool}${signals}）`
  })
  return [
    '[dsh-feedback] 本会话使用了受监控的自研工具并出现异常/失败信号：',
    ...lines,
    '请评估是否值得向对应仓库投递线索：先看内置 `dsh-feedback` skill 的价值分级口径，再用 `feedback_submit` 工具（high/medium 自动投，low 需用户确认；投递前工具会查重）。没有价值则忽略本条提示。',
  ].join('\n')
}

/** Steer reminder text when the watchlist drifts from the target repo declaration sources. */
export function driftReminderText(drift = {}) {
  const added = (drift.added ?? []).map((m) => m.id ?? m)
  const removed = (drift.removed ?? []).map((m) => m.id ?? m)
  const parts = []
  if (added.length) parts.push(`新增：${added.join('、')}`)
  if (removed.length) parts.push(`移除：${removed.join('、')}`)
  return `[dsh-feedback] 检测到受监控清单与目标仓声明不一致（${parts.join('；')}）。请用 \`feedback_list\` 查看详情；确认后用 \`feedback_sync\`（先 check 再 apply，需用户确认）同步本地 override，并把差异回写 \`packages/dsh-feedback/monitors.json\` 基线。`
}

/** Safe marker filename for a session id (plain ids keep their name; others are encoded). */
export function markerFileName(sessionId) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!raw) return null
  if (/^[A-Za-z0-9_-]+$/.test(raw)) return raw
  return encodeURIComponent(raw).replace(/\./g, '%2E')
}

/**
 * Bound session evidence: per-monitor cap (default 10) then a session-wide cap (default 30),
 * evicting the oldest entry by `at` first. `hits` is a Map/iterable of `{ evidence: [] }`.
 * Mutates the evidence arrays in place and returns the resulting total count.
 */
export function trimSessionEvidence(hits, { perMonitor = 10, maxSession = 30 } = {}) {
  const list = hits && typeof hits.values === 'function' ? [...hits.values()] : Array.isArray(hits) ? hits : []
  let total = 0
  for (const hit of list) {
    if (!Array.isArray(hit?.evidence)) continue
    while (hit.evidence.length > perMonitor) hit.evidence.shift()
    total += hit.evidence.length
  }
  while (total > maxSession) {
    let oldest = null
    for (const hit of list) {
      if (!hit?.evidence?.length) continue
      if (!oldest || (hit.evidence[0].at ?? '') < (oldest[0].at ?? '')) oldest = hit.evidence
    }
    if (!oldest) break
    oldest.shift()
    total -= 1
  }
  return total
}
