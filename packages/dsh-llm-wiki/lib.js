/**
 * @caleee/dsh-llm-wiki — pure Node helpers for read-only llm-wiki knowledge governance.
 *
 * Mirrors the knowledge-only behavior of `skills/llm-wiki/cli/llmwiki` without Python or
 * third-party dependencies: a minimal `.llm-wiki.toml` parser, project/docs root resolution,
 * P1 directory budget, broken links, optional orphan/semantic checks, and git-time drift
 * watches. No site build, no navigation generation, and no file writes live here.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const DEFAULT_LINT = {
  maxChildren: 24,
  brokenLinks: true,
  orphans: false,
  semantic: false,
  ignore: ['.tmp', 'archive', 'node_modules', '.git'],
}

export const DEFAULT_CONFIG = {
  'site.root': 'docs',
  'lint.max_children': 24,
  'lint.broken_links': true,
  'lint.orphans': false,
  'lint.semantic': false,
  'lint.ignore': [...DEFAULT_LINT.ignore],
  'export.llms_txt': false,
}

export const LINK_RE = /\[[^\]]*\]\(([^)#\s]+)(?:#[^)]*)?\)/g
export const ORPHAN_SKIP_RE = /^(AGENTS|CLAUDE)\.md$/
export const STALE_RE = /(待确认|TODO|FIXME|过期|已失效|待补)/gi

// ─────────────────────────── TOML subset ───────────────────────────

/** Remove a TOML comment while preserving `#` inside quoted strings. */
export function stripTomlComment(line) {
  let quote = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
    } else if (quote === "'") {
      if (ch === "'") quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#') {
      return line.slice(0, i)
    }
  }
  return line
}

function splitTopLevel(text, separator) {
  const parts = []
  let start = 0
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '[' || ch === '{') depth += 1
    else if (ch === ']' || ch === '}') depth -= 1
    else if (ch === separator && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function bracketBalance(text) {
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '[') depth += 1
    else if (ch === ']') depth -= 1
  }
  return depth
}

function parseScalar(raw) {
  const value = raw.trim()
  if (value === '') return ''
  if (value === 'true') return true
  if (value === 'false') return false
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return JSON.parse(value)
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1)
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    if (!inner) return []
    return splitTopLevel(inner, ',')
      .map((part) => part.trim())
      .filter((part) => part !== '')
      .map(parseScalar)
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const out = {}
    const inner = value.slice(1, -1).trim()
    if (!inner) return out
    for (const part of splitTopLevel(inner, ',')) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const eq = trimmed.indexOf('=')
      if (eq < 0) throw new Error(`TOML inline table entry missing '=': ${trimmed}`)
      const key = trimmed.slice(0, eq).trim().replace(/^["']|["']$/g, '')
      out[key] = parseScalar(trimmed.slice(eq + 1))
    }
    return out
  }
  const numeric = value.replace(/_/g, '')
  if (/^[+-]?\d[\d_]*$/.test(value)) return Number(numeric)
  if (/^[+-]?\d+\.\d+$/.test(numeric)) return Number(numeric)
  return value
}

function tableAt(doc, path, asArray = false) {
  if (!path.length) return doc
  let object = doc
  for (let i = 0; i < path.length - 1; i += 1) {
    const key = path[i]
    if (!object[key] || typeof object[key] !== 'object' || Array.isArray(object[key])) object[key] = {}
    object = object[key]
  }
  const last = path[path.length - 1]
  if (asArray) {
    if (!Array.isArray(object[last])) object[last] = []
    const entry = {}
    object[last].push(entry)
    return entry
  }
  if (!object[last] || typeof object[last] !== 'object' || Array.isArray(object[last])) object[last] = {}
  return object[last]
}

/** Minimal TOML parser covering tables, arrays of tables, scalars, arrays and inline tables. */
export function parseToml(text) {
  const doc = {}
  let current = doc
  const lines = String(text).split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    let line = stripTomlComment(lines[i]).trim()
    if (!line) continue
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const path = line.slice(2, -2).trim().split('.').map((p) => p.trim()).filter(Boolean)
      if (!path.length) throw new Error(`invalid TOML table header: ${line}`)
      current = tableAt(doc, path, true)
      continue
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const path = line.slice(1, -1).trim().split('.').map((p) => p.trim()).filter(Boolean)
      if (!path.length) throw new Error(`invalid TOML table header: ${line}`)
      current = tableAt(doc, path, false)
      continue
    }
    const eq = line.indexOf('=')
    if (eq < 0) throw new Error(`invalid TOML line: ${line}`)
    const keyText = line.slice(0, eq).trim()
    let valueText = line.slice(eq + 1).trim()
    while (bracketBalance(valueText) > 0) {
      i += 1
      if (i >= lines.length) throw new Error(`unterminated TOML array: ${keyText}`)
      valueText += ` ${stripTomlComment(lines[i]).trim()}`
    }
    const keyPath = keyText.split('.').map((p) => p.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
    if (!keyPath.length) throw new Error(`invalid TOML key: ${keyText}`)
    let target = current
    for (let j = 0; j < keyPath.length - 1; j += 1) {
      const part = keyPath[j]
      if (!target[part] || typeof target[part] !== 'object' || Array.isArray(target[part])) target[part] = {}
      target = target[part]
    }
    target[keyPath[keyPath.length - 1]] = parseScalar(valueText)
  }
  return doc
}

export function flattenConfig(doc, prefix = '') {
  const out = {}
  for (const [key, value] of Object.entries(doc || {})) {
    const full = `${prefix}${key}`
    if (value && typeof value === 'object' && !Array.isArray(value)) Object.assign(out, flattenConfig(value, `${full}.`))
    else out[full] = value
  }
  return out
}

// ─────────────────────────── roots & config ───────────────────────────

function canonical(value) {
  const abs = resolve(value)
  try { return realpathSync(abs) } catch { return abs }
}

export function normalizeEntry(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(/[\\/]+$/, '')
  return stripped || trimmed
}

export function normalizePath(value) {
  const entry = normalizeEntry(value)
  return entry ? resolve(entry) : ''
}

/** Accept the volatile config ref, a plain array, or a single path string. */
export function normalizeEnabledProjects(raw) {
  let value = raw
  if (value && typeof value === 'object' && typeof value.get === 'function') value = value.get()
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const out = []
  for (const item of list) {
    const path = normalizePath(item)
    if (path && !out.includes(path)) out.push(path)
  }
  return out
}

export function isPathWithin(base, target) {
  const from = normalizePath(base)
  const to = normalizePath(target)
  if (!from || !to) return false
  const rel = relative(from, to)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

export function isProjectEnabled(cwd, rawEnabledProjects) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false
  const projects = normalizeEnabledProjects(rawEnabledProjects)
  if (!projects.length) return false
  const target = resolve(cwd)
  const targetReal = canonical(cwd)
  return projects.some((entry) => isPathWithin(entry, target) || isPathWithin(canonical(entry), targetReal))
}

/** Upward search in marker rounds: explicit `.llm-wiki.toml` beats a nearer nested `.git`. */
export function resolveWikiRoot(startDir, fs = {}) {
  const exists = fs.existsSync ?? existsSync
  let cur = canonical(startDir || process.cwd())
  const candidates = [cur]
  for (;;) {
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
    candidates.push(cur)
  }
  for (const marker of ['.llm-wiki.toml', '.git']) {
    for (const dir of candidates) {
      if (exists(join(dir, marker))) return dir
    }
  }
  return canonical(startDir || process.cwd())
}

export function loadWikiConfig(root, fs = {}) {
  const exists = fs.existsSync ?? existsSync
  const read = fs.readFileSync ?? ((file) => readFileSync(file, 'utf8'))
  const tomlPath = join(root, '.llm-wiki.toml')
  let doc = {}
  let parseError = null
  if (exists(tomlPath)) {
    try {
      doc = parseToml(String(read(tomlPath)))
    } catch (err) {
      parseError = String(err?.message ?? err)
    }
  }
  const config = { ...DEFAULT_CONFIG, ...(parseError ? {} : flattenConfig(doc)) }
  if (!Array.isArray(config['lint.ignore'])) config['lint.ignore'] = [...DEFAULT_CONFIG['lint.ignore']]
  if (!config['lint.ignore'].includes('.vitepress')) config['lint.ignore'] = [...config['lint.ignore'], '.vitepress']
  const watches = Array.isArray(doc?.drift?.watch) ? doc.drift.watch : []
  return { root, tomlPath, exists: exists(tomlPath), config, watches, parseError }
}

export function docsRootOf(root, config) {
  return resolve(root, String(config?.['site.root'] ?? 'docs'))
}

export function skipPath(relPosix, config) {
  const patterns = Array.isArray(config?.['lint.ignore']) ? config['lint.ignore'] : DEFAULT_CONFIG['lint.ignore']
  const parts = relPosix.split('/').filter(Boolean)
  for (const raw of patterns) {
    const pattern = String(raw)
    if (!pattern) continue
    if (parts.includes(pattern) || relPosix === pattern || relPosix.startsWith(`${pattern}/`)) return true
  }
  return false
}

function readDir(fs, dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function collectMarkdown(root, config, fs) {
  const out = []
  const walk = (abs, rel) => {
    for (const entry of readDir(fs, abs)) {
      const childAbs = join(abs, entry.name)
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!skipPath(childRel, config)) walk(childAbs, childRel)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        if (!skipPath(childRel, config)) out.push({ abs: childAbs, rel: childRel })
      }
    }
  }
  walk(root, '')
  return out.sort((a, b) => a.rel.localeCompare(b.rel, 'en'))
}

function collectDirs(root, config, fs) {
  const out = [{ abs: root, rel: '.' }]
  const walk = (abs, rel) => {
    for (const entry of readDir(fs, abs)) {
      if (!entry.isDirectory()) continue
      const childAbs = join(abs, entry.name)
      const childRel = rel === '.' ? entry.name : `${rel}/${entry.name}`
      if (skipPath(childRel, config)) continue
      out.push({ abs: childAbs, rel: childRel })
      walk(childAbs, childRel)
    }
  }
  walk(root, '.')
  return out.sort((a, b) => a.rel.localeCompare(b.rel, 'en'))
}

// ─────────────────────────── lint ───────────────────────────

export function lintBudget(root, config, maxChildren, files = {}) {
  const fs = { existsSync, readFileSync, readdirSync, ...files }
  const out = []
  for (const dir of collectDirs(root, config, fs)) {
    const kids = readDir(fs, dir.abs).filter((entry) => {
      if (entry.name.startsWith('.')) return false
      if (!entry.isDirectory()) return true
      const childRel = dir.rel === '.' ? entry.name : `${dir.rel}/${entry.name}`
      return !skipPath(childRel, config)
    })
    if (kids.length > maxChildren) out.push(`[P1] ${dir.rel} 直接子项 ${kids.length} > ${maxChildren}（需分组）`)
  }
  return out
}

function eachLink(text, visit) {
  const re = new RegExp(LINK_RE.source, 'g')
  let match
  while ((match = re.exec(text)) !== null) visit(match[1])
}

export function lintLinks(root, files, fs = {}) {
  const exists = fs.existsSync ?? existsSync
  const read = fs.readFileSync
  const out = []
  for (const file of files) {
    const text = String(read ? read(file.abs, 'utf8') : readFileSync(file.abs, 'utf8'))
    eachLink(text, (target) => {
      if (target.startsWith('http://') || target.startsWith('https://') || target.startsWith('mailto:') || target.startsWith('#') || target.startsWith('/')) return
      const dest = resolve(dirname(file.abs), target.split('?')[0])
      if (!exists(dest)) out.push(`[断链] ${file.rel} → ${target}`)
    })
  }
  return out
}

export function lintSemantic(root, files) {
  const out = []
  for (const file of files) {
    const text = readFileSync(file.abs, 'utf8')
    const hits = text.match(STALE_RE)
    const count = hits ? hits.length : 0
    if (count >= 3) out.push(`[过时] ${file.rel} 含 ${count} 处待确认/过期标记（应清理或转成开放项）`)
  }
  return out
}

export function lintOrphans(root, files, fs = {}) {
  const exists = fs.existsSync ?? existsSync
  const stat = fs.statSync
  const read = fs.readFileSync
  const referenced = new Set()
  for (const file of files) {
    const text = String(read ? read(file.abs, 'utf8') : readFileSync(file.abs, 'utf8'))
    eachLink(text, (target) => {
      if (target.startsWith('http') || target.startsWith('mailto:') || target.startsWith('#') || target.startsWith('/')) return
      const dest = resolve(dirname(file.abs), target.split('?')[0])
      referenced.add(canonical(dest))
      let isDir = false
      try { isDir = stat(dest).isDirectory() } catch { isDir = false }
      if (isDir) referenced.add(canonical(join(dest, 'index.md')))
    })
  }
  const out = []
  for (const file of files) {
    if (file.rel.split('/').pop() === 'index.md') continue
    if (ORPHAN_SKIP_RE.test(file.rel.split('/').pop())) continue
    if (!referenced.has(canonical(file.abs))) out.push(`[孤儿] ${file.rel}（无页面链接它）`)
  }
  return out
}

export function formatLint(result) {
  if (result.error) return `✗ ${result.error}`
  const lines = result.problems.map((problem) => `⚠ ${problem}`)
  lines.push(`—— 扫描 ${result.scanned} 个 md / 问题 ${result.problems.length}${result.semantic ? '（含语义层）' : ''}${result.orphans ? '（含孤儿检查）' : ''}`)
  return lines.join('\n')
}

export function runLint({ root, config, semantic = false, orphans = false, maxChildren, fs = {} }) {
  const effectiveFs = { existsSync, readFileSync, readdirSync, statSync, ...fs }
  const loaded = config ? { config, parseError: null } : loadWikiConfig(root, effectiveFs)
  if (loaded.parseError) return { ok: false, error: `解析 .llm-wiki.toml 失败：${loaded.parseError}` }
  const docsRoot = docsRootOf(root, loaded.config)
  if (!effectiveFs.existsSync(docsRoot)) return { ok: false, error: `知识库根不存在：${docsRoot}`, root, docsRoot }
  const files = collectMarkdown(docsRoot, loaded.config, effectiveFs)
  const problems = []
  const max = maxChildren !== undefined && maxChildren !== null ? Number(maxChildren) : Number(loaded.config['lint.max_children'] ?? 24)
  if (Number.isFinite(max) && max) problems.push(...lintBudget(docsRoot, loaded.config, max, effectiveFs))
  if (loaded.config['lint.broken_links'] !== false) problems.push(...lintLinks(docsRoot, files, effectiveFs))
  const useSemantic = Boolean(semantic || loaded.config['lint.semantic'])
  if (useSemantic) problems.push(...lintSemantic(docsRoot, files))
  const useOrphans = Boolean(orphans || loaded.config['lint.orphans'])
  if (useOrphans) problems.push(...lintOrphans(docsRoot, files, effectiveFs))
  return { ok: problems.length === 0, root, docsRoot, scanned: files.length, problems, maxChildren: max, semantic: useSemantic, orphans: useOrphans }
}

// ─────────────────────────── drift ───────────────────────────

export function createGitRunner(execFileImpl = execFileSync) {
  return (args, options = {}) => {
    try {
      const stdout = execFileImpl('git', args, {
        encoding: 'utf8',
        timeout: options.timeoutMs ?? 15000,
        maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      })
      return { ok: true, stdout: String(stdout ?? ''), stderr: '' }
    } catch (err) {
      return {
        ok: false,
        stdout: String(err?.stdout ?? ''),
        stderr: String(err?.stderr ?? ''),
        error: String(err?.message ?? err),
      }
    }
  }
}

function gitLastCommit(path, subpath, runner) {
  const result = runner(['-C', path, 'log', '-1', '--format=%ct', '--', subpath])
  const stdout = typeof result === 'string' ? result : result?.stdout
  const text = String(stdout ?? '').trim()
  return /^\d+$/.test(text) ? Number(text) : null
}

export function formatDrift(result) {
  if (result.error) return `✗ ${result.error}`
  return [...result.lines, `—— watch ${result.watches} 项 / 漂移 ${result.drifts}`].join('\n')
}

export function runDrift({ root, watches, config, runner = createGitRunner(), fs = {} }) {
  const exists = fs.existsSync ?? existsSync
  const list = Array.isArray(watches) ? watches : Array.isArray(config?.watches) ? config.watches : []
  if (!list.length) {
    return { ok: true, root, watches: 0, drifts: 0, lines: ['（未配置 drift.watch；在 .llm-wiki.toml 里加 [[drift.watch]]）'] }
  }
  const out = []
  const lines = []
  for (const watch of list) {
    const upstream = typeof watch?.upstream === 'string' ? watch.upstream : ''
    const analysis = typeof watch?.analysis === 'string' ? watch.analysis : ''
    const up = resolve(root, upstream)
    const an = resolve(root, analysis)
    if (!upstream || !analysis || !exists(up) || !exists(an)) {
      lines.push(`⚠ 路径不存在：${upstream} 或 ${analysis}`)
      out.push({ upstream, analysis, status: 'missing' })
      continue
    }
    const paths = Array.isArray(watch.paths) ? watch.paths : []
    const subs = paths.length ? paths.map((p) => resolve(up, String(p))) : [up]
    const stamps = subs.map((sub) => gitLastCommit(sub, '.', runner)).filter((stamp) => stamp !== null)
    const tUp = stamps.length ? Math.max(...stamps) : null
    const tAn = gitLastCommit(an, '.', runner)
    if (tUp === null || tAn === null) {
      lines.push(`⚠ ${upstream}：无法读取 git 时间（非 git 仓？paths 写错？）`)
      out.push({ upstream, analysis, status: 'git-time-unavailable' })
      continue
    }
    if (tUp > tAn) {
      const days = Math.floor((tUp - tAn) / 86400)
      lines.push(`⚠ [漂移] ${analysis} 比上游 ${upstream} 落后 ${days} 天（上游有更新）`)
      out.push({ upstream, analysis, status: 'drifted', days, upstreamTime: tUp, analysisTime: tAn })
    } else {
      lines.push(`= ${analysis} 与上游同步`)
      out.push({ upstream, analysis, status: 'in-sync', upstreamTime: tUp, analysisTime: tAn })
    }
  }
  return { ok: out.every((item) => item.status === 'in-sync'), root, watches: list.length, drifts: out.filter((item) => item.status !== 'in-sync').length, lines, details: out }
}
