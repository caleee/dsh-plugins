/**
 * Pure helpers for the release automation (no network / no git side effects here).
 * Used by scripts/release.mjs, scripts/release-check.mjs and their tests.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function semverParts(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? ''))
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}

export function compareSemver(a, b) {
  const pa = semverParts(a)
  const pb = semverParts(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i]
  if (pa.pre === pb.pre) return 0
  if (pa.pre === null) return 1
  if (pb.pre === null) return -1
  const as = pa.pre.split('.')
  const bs = pb.pre.split('.')
  for (let i = 0; i < Math.max(as.length, bs.length); i++) {
    if (as[i] === undefined) return -1
    if (bs[i] === undefined) return 1
    const an = /^\d+$/.test(as[i])
    const bn = /^\d+$/.test(bs[i])
    if (an && bn) { if (Number(as[i]) !== Number(bs[i])) return Number(as[i]) - Number(bs[i]) }
    else if (an !== bn) return an ? -1 : 1
    else if (as[i] !== bs[i]) return as[i] < bs[i] ? -1 : 1
  }
  return 0
}

/** Compute the next version from a SemVer bump. Fails on invalid input. */
export function bumpVersion(current, bump) {
  const parts = semverParts(current)
  if (!parts || parts.pre) throw new Error(`bumpVersion 需要稳定的当前版本：${String(current)}`)
  const [major, minor, patch] = parts.core
  if (bump === 'major') return `${major + 1}.0.0`
  if (bump === 'minor') return `${major}.${minor + 1}.0`
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`
  throw new Error(`未知 bump：${String(bump)}（应为 patch|minor|major）`)
}

export function normalizeVersion(value) {
  return String(value ?? '').trim().replace(/^v/, '')
}

export function loadConfig(root) {
  let raw
  try {
    raw = JSON.parse(readFileSync(join(root, 'release.config.json'), 'utf8'))
  } catch (error) {
    throw new Error(`无法读取或解析 release.config.json：${String(error?.message || error)}`)
  }
  return {
    repo: raw.repo,
    repoUrl: raw.repoUrl || `https://github.com/${raw.repo}`,
    defaultBranch: raw.defaultBranch || 'main',
    pluginsDir: raw.pluginsDir || 'packages',
    changelog: raw.changelog || 'CHANGELOG.md',
    marketIndex: raw.marketIndex || 'market/index.json',
    gitUrl: raw.gitUrl || `https://github.com/${raw.repo}.git`,
    tagFormat: raw.tagFormat || '{name}@{version}',
    changelogHeadingFormat: raw.changelogHeadingFormat || '{name}@{version}',
    legacyTags: raw.legacyTags || {},
    legacyChangelogHeadings: raw.legacyChangelogHeadings || {},
    releaseCommitMessage: raw.releaseCommitMessage || 'chore(release): 发布 {name}@{version}',
    marketCommitMessage: raw.marketCommitMessage || 'chore(market): 发布 {name}@{version}',
    tagMessage: raw.tagMessage || '{tag} — 发布 {name} {version}',
    market: raw.market || {},
    llm: raw.llm || {},
  }
}

/** Discover releasable plugins: packages/* with a dsh.bundle.patch manifest. */
export function listPlugins(root, config) {
  const base = join(root, config.pluginsDir)
  if (!existsSync(base)) return []
  const plugins = []
  for (const entry of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue
    const absDir = join(base, entry.name)
    const manifestPath = join(absDir, 'package.json')
    if (!existsSync(manifestPath)) continue
    let pkg
    try { pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { continue }
    if (!pkg?.dsh?.bundle?.patch) continue
    plugins.push({
      name: pkg.name,
      version: pkg.version,
      pkg,
      private: pkg.private === true,
      absDir,
      dir: `${config.pluginsDir}/${entry.name}`,
    })
  }
  return plugins
}

/**
 * Plugin distribution class. `private: true` means self-use: it still gets
 * SemVer/CHANGELOG/tag/GitHub Release validation, but never enters the market index.
 */
export function pluginType(plugin) {
  const isPrivate = typeof plugin?.private === 'boolean' ? plugin.private : plugin?.pkg?.private === true
  return isPrivate ? 'private' : 'market'
}

export function isPrivatePlugin(plugin) {
  return pluginType(plugin) === 'private'
}

export function pickPlugin(plugins, wanted) {
  if (!wanted) {
    if (plugins.length === 1) return plugins[0]
    throw new Error(`仓库有 ${plugins.length} 个插件，请用 --plugin 指定：${plugins.map((p) => p.name).join(', ')}`)
  }
  const found = plugins.find((p) => p.name === wanted || p.dir === wanted)
  if (!found) throw new Error(`找不到插件 ${wanted}（可选：${plugins.map((p) => p.name).join(', ')}）`)
  return found
}

/** Canonical tag for a release (tagFormat, e.g. @caleee/dsh-pipeline@0.2.1). */
export function tagFor(config, name, version) {
  return config.tagFormat.replaceAll('{name}', name).replaceAll('{version}', version)
}

/** Legacy tag for an already published version, if configured (e.g. v0.2.0). */
export function legacyTagFor(config, name, version) {
  return config.legacyTags?.[name]?.[version] ?? null
}

/** Tag candidates in priority order: canonical, then legacy mapping. */
export function tagCandidates(config, name, version) {
  const list = [tagFor(config, name, version)]
  const legacy = legacyTagFor(config, name, version)
  if (legacy && !list.includes(legacy)) list.push(legacy)
  return list
}

/**
 * Existing release tags for a plugin, newest SemVer first. Canonical tags are parsed
 * through config.tagFormat; configured legacy tags are included only when present.
 */
export function releasedVersionsFromTags(config, name, tagList = []) {
  const tags = new Set((Array.isArray(tagList) ? tagList : String(tagList ?? '').split(/\r?\n/))
    .map((tag) => String(tag).trim()).filter(Boolean))
  const found = new Map()
  const format = config.tagFormat || '{name}@{version}'
  const marker = '{version}'
  const at = format.indexOf(marker)
  if (at !== -1) {
    const prefix = format.slice(0, at).replaceAll('{name}', name)
    const suffix = format.slice(at + marker.length).replaceAll('{name}', name)
    for (const tag of tags) {
      if (!tag.startsWith(prefix) || (suffix && !tag.endsWith(suffix))) continue
      const version = suffix ? tag.slice(prefix.length, tag.length - suffix.length) : tag.slice(prefix.length)
      if (SEMVER.test(version) && !found.has(version)) found.set(version, tag)
    }
  }
  for (const [version, tag] of Object.entries(config.legacyTags?.[name] || {})) {
    if (tags.has(tag) && SEMVER.test(version) && !found.has(version)) found.set(version, tag)
  }
  return [...found.entries()]
    .map(([version, tag]) => ({ version, tag }))
    .sort((a, b) => compareSemver(b.version, a.version))
}

/** Highest released version of a plugin according to existing tags, or null. */
export function latestReleasedVersion(config, name, tagList = []) {
  return releasedVersionsFromTags(config, name, tagList)[0]?.version ?? null
}

export function changelogHeadingFor(config, name, version) {
  return config.changelogHeadingFormat.replaceAll('{name}', name).replaceAll('{version}', version)
}

/** Changelog heading labels for a plugin version: canonical, legacy mapping, then bare version (old releases). */
export function changelogHeadingCandidates(config, name, version) {
  const list = [changelogHeadingFor(config, name, version)]
  const legacy = config.legacyChangelogHeadings?.[name]?.[version]
  if (legacy && !list.includes(legacy)) list.push(legacy)
  if (!list.includes(version)) list.push(version)
  return list
}

// ---------------------------------------------------------------------------
// CHANGELOG helpers (Keep a Changelog style)
// ---------------------------------------------------------------------------

/** Split a changelog into `## [...]` sections (preserving preamble/trailer). */
export function parseChangelog(text) {
  const src = String(text ?? '')
  const lines = src.split(/\r?\n/)
  const sections = []
  let current = null
  for (const line of lines) {
    const m = /^##\s+\[([^\]]+)\]\s*(?:-\s*(\d{4}-\d{2}-\d{2}))?\s*$/.exec(line)
    if (m) {
      if (current) sections.push(current)
      current = { label: m[1], date: m[2] ?? null, heading: line, lines: [] }
    } else if (/^##\s+/.test(line)) {
      if (current) sections.push(current)
      current = null
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current) sections.push(current)
  return sections.map((s) => ({ ...s, body: s.lines.join('\n').trim() }))
}

/** Find a changelog section by any candidate label. */
export function findChangelogSection(text, labels) {
  const wanted = new Set(labels)
  const sections = parseChangelog(text)
  const found = sections.find((s) => wanted.has(s.label))
  return found ? { ...found, matchedLabel: found.label } : null
}

export function extractChangelogBody(text, labels) {
  return findChangelogSection(text, labels)?.body ?? ''
}

/** Insert/replace a release section idempotently, moving Unreleased content into it when present. */
export function upsertReleaseSection(text, { label, date, body }) {
  const src = String(text ?? '')
  const lines = src.split(/\r?\n/)
  const newBodyInput = String(body ?? '').trim()
  let start = -1
  let end = lines.length
  let unreleasedStart = -1
  let unreleasedEnd = -1
  for (let i = 0; i < lines.length; i++) {
    const m = /^##\s+\[([^\]]+)\]\s*(?:-\s*(\d{4}-\d{2}-\d{2}))?\s*$/.exec(lines[i])
    if (m) {
      if (m[1] === 'Unreleased') {
        unreleasedStart = i
        let j = i + 1
        while (j < lines.length && !/^##\s+/.test(lines[j])) j++
        unreleasedEnd = j
      }
      if (m[1] === label && start === -1) {
        start = i
        let j = i + 1
        while (j < lines.length && !/^##\s+/.test(lines[j])) j++
        end = j
      }
    }
  }
  let effectiveBody = newBodyInput
  let unreleasedBody = ''
  if (unreleasedStart !== -1) {
    unreleasedBody = lines.slice(unreleasedStart + 1, unreleasedEnd).join('\n').trim()
  }
  // Existing Unreleased content authored by the agent/human wins over generated copy.
  if (unreleasedBody !== '') effectiveBody = unreleasedBody
  if (!effectiveBody) throw new Error('CHANGELOG 新版本 body 为空')
  const heading = `## [${label}]${date ? ` - ${date}` : ''}`
  const sectionLines = [heading, '', ...effectiveBody.split(/\r?\n/), '']

  if (start !== -1) {
    const out = [...lines.slice(0, start), ...sectionLines, ...lines.slice(end)]
    return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n', usedUnreleased: false }
  }
  // Insert right after the Unreleased section (or at the top before the first version section).
  if (unreleasedStart !== -1) {
    const before = lines.slice(0, unreleasedEnd)
    // clear unreleased body (keep heading + blank line)
    const cleared = [before[unreleasedStart], '']
    while (cleared.length > 1 && cleared[cleared.length - 1] === '') cleared.pop()
    const head = [...before.slice(0, unreleasedStart), ...cleared, '']
    const tail = lines.slice(unreleasedEnd)
    const out = [...head, ...sectionLines, ...tail]
    return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n', usedUnreleased: unreleasedBody !== '' }
  }
  // No Unreleased heading: insert before the first `## [` heading, or at end.
  const firstVersion = lines.findIndex((line) => /^##\s+\[/.test(line))
  if (firstVersion !== -1) {
    const out = [...lines.slice(0, firstVersion), ...sectionLines, ...lines.slice(firstVersion)]
    return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n', usedUnreleased: false }
  }
  const out = [...lines, '', ...sectionLines]
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '') + '\n', usedUnreleased: false }
}

export function formatChangelogParts({ added = [], changed = [], fixed = [] } = {}) {
  const clean = (list) => (Array.isArray(list) ? list.map((v) => String(v).trim()).filter(Boolean) : [])
  const groups = [
    ['Added', clean(added)],
    ['Changed', clean(changed)],
    ['Fixed', clean(fixed)],
  ].filter(([, items]) => items.length > 0)
  if (groups.length === 0) throw new Error('changelog 条目为空')
  const lines = []
  for (const [title, items] of groups) {
    if (lines.length > 0) lines.push('')
    lines.push(`### ${title}`, '')
    for (const item of items) lines.push(`- ${item}`)
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Market index helpers
// ---------------------------------------------------------------------------

export function emptyMarketIndex(config) {
  const market = config.market || {}
  return {
    format: 1,
    title: market.title || { en: 'DSH plugins' },
    ...(market.description ? { description: market.description } : {}),
    metadata: market.metadata || {},
    plugins: [],
  }
}

const DISPLAY_FIELDS = ['title', 'description', 'icon', 'author', 'homepage', 'repository']

/** Copy the known display fields (title/description/icon/author/homepage/repository) onto an entry. */
function applyDisplayFields(target, helpers) {
  const clean = {}
  for (const key of DISPLAY_FIELDS) {
    if (helpers[key] !== undefined && helpers[key] !== null) clean[key] = helpers[key]
  }
  return clean
}

export function ensureMarketPlugin(index, config, plugin, helpers = {}) {
  const existing = index.plugins.find((entry) => entry.name === plugin.name)
  const metadata = helpers.metadata || { keywords: [], labels: [] }
  if (existing) {
    // Refresh display metadata from the current package; keep versions.
    Object.assign(existing, applyDisplayFields(existing, helpers))
    existing.metadata = { ...(existing.metadata || {}), ...metadata }
    if (!Array.isArray(existing.versions)) existing.versions = []
    return existing
  }
  const entry = {
    name: plugin.name,
    ...applyDisplayFields({}, helpers),
    metadata,
    versions: [],
  }
  index.plugins.push(entry)
  return entry
}

/** Add a version entry (idempotent for the same commit; rejects reusing a version at another commit). */
export function addMarketVersion(entry, versionEntry, config) {
  const existing = entry.versions.find((v) => v.version === versionEntry.version)
  if (existing) {
    if (existing.source?.commit !== versionEntry.source?.commit) {
      throw new Error(`市场索引已存在 ${versionEntry.version} 且指向不同 commit（${existing.source?.commit} ≠ ${versionEntry.source?.commit}）`)
    }
    return { entry, added: false }
  }
  entry.versions.push(versionEntry)
  entry.versions.sort((a, b) => compareSemver(b.version, a.version))
  return { entry, added: true }
}

// ---------------------------------------------------------------------------
// Commit parsing / deterministic release plan
// ---------------------------------------------------------------------------

const COMMIT_TYPES = {
  feat: 'added',
  fix: 'fixed',
  docs: 'changed',
  refactor: 'changed',
  perf: 'changed',
  style: 'changed',
  test: 'changed',
  build: 'changed',
  ci: 'changed',
  chore: 'changed',
  revert: 'changed',
}

/**
 * Parse `git log --format=%H%x1f%s%x1f%b%x1e` output into commit records.
 * Returns { sha, subject, body, type, scope, breaking, summary }.
 */
export function parseCommitLog(raw) {
  const commits = []
  for (const record of String(raw ?? '').split('\x1e')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const [sha = '', subject = '', body = ''] = trimmed.split('\x1f')
    if (!sha) continue
    const m = /^([A-Za-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/s.exec(subject.trim())
    const type = m ? m[1].toLowerCase() : null
    const scope = m ? (m[2] || '') : ''
    const breaking = Boolean(m && m[3]) || /BREAKING(?: |-)?CHANGE/i.test(body)
    const summary = m ? m[4].trim() : subject.trim()
    commits.push({ sha: sha.trim(), subject: subject.trim(), body: body.trim(), type, scope, breaking, summary })
  }
  return commits
}

/** Files that only affect docs/metadata (a change touching only these is a patch release). */
export function isDocsOnlyFile(file) {
  const path = String(file ?? '').replace(/\\/g, '/')
  // Runtime prompt/instructions are behavior, even though they are markdown.
  if (/(?:^|\/)(?:skill|protocol)\//i.test(path)) return false
  if (/^(?:packages\/[^/]+\/)?(?:README|CHANGELOG|LICENSE|AGENTS|CLAUDE)(?:\.[^/]+)?$/i.test(path)) return true
  if (/(?:^|\/)(?:docs?|locale|licenses?)\//i.test(path)) return true
  if (/\.(?:md|mdx|txt)$/i.test(path)) return true
  if (/(?:^|\/)icon\.(?:svg|png|jpe?g|webp)$/i.test(path)) return true
  return false
}

export function isDocsOnlyChange(files) {
  return Array.isArray(files) && files.length > 0 && files.every((f) => isDocsOnlyFile(f))
}

/**
 * Decide a SemVer bump: docs/metadata-only changes → patch even if a repo-level feat
 * commit is present; otherwise 0.x: BREAKING/feat → minor, 1.x+: BREAKING → major,
 * feat → minor, else patch.
 */
export function suggestedBump(currentVersion, commits, changedFiles = []) {
  if (isDocsOnlyChange(changedFiles)) return 'patch'
  const major = semverParts(currentVersion)?.core[0] ?? 0
  if (commits.some((c) => c.breaking)) return major === 0 ? 'minor' : 'major'
  if (commits.some((c) => c.type === 'feat')) return 'minor'
  return 'patch'
}

/** Deterministic release notes body from commits when no LLM is available/desired. */
export function deterministicChangelogBody(commits) {
  const groups = { added: [], changed: [], fixed: [] }
  for (const c of commits) {
    if (!c.type) { groups.changed.push(c.summary); continue }
    const key = COMMIT_TYPES[c.type] || 'changed'
    groups[key].push(c.summary)
  }
  if (Object.values(groups).every((list) => list.length === 0)) {
    return '- 更新插件文档、元数据与发布流程。'
  }
  return formatChangelogParts(groups)
}

/** Validate that a planned release version is a SemVer strictly above the current version and latest release. */
export function validateNextVersion({ currentVersion, nextVersion, marketLatest = null, latestLabel = '市场最新版本' }) {
  const next = normalizeVersion(nextVersion)
  if (!SEMVER.test(next)) throw new Error(`目标版本不是合法 SemVer：${String(nextVersion)}`)
  if (compareSemver(next, currentVersion) <= 0) {
    throw new Error(`目标版本 ${next} 必须大于当前包版本 ${currentVersion}`)
  }
  if (marketLatest && compareSemver(next, marketLatest) <= 0) {
    throw new Error(`目标版本 ${next} 必须大于${latestLabel} ${marketLatest}（不允许回退/重发已发布版本）`)
  }
  return next
}

/**
 * Format and validate a generated release commit subject/body. Commit convention:
 * English type + Chinese subject, subject <= 72 chars (recommended <= 50), body carries why.
 */
export function formatCommitMessage(template, vars = {}, { maxSubject = 72 } = {}) {
  const text = String(template ?? '')
    .replaceAll('{name}', vars.name ?? '')
    .replaceAll('{version}', vars.version ?? '')
    .replaceAll('{tag}', vars.tag ?? '')
    .trim()
  if (!text) throw new Error('发布提交信息模板为空')
  if (text.includes('\n') || text.includes('\r')) throw new Error('发布提交信息 subject 必须是单行')
  if (text.length > maxSubject) {
    throw new Error(`发布提交 subject 过长（${text.length} > ${maxSubject}）：${text}；请缩短 release.config.json 的提交模板（如 chore(release): 发布 {version}）`)
  }
  if (!/[一-鿿]/.test(text)) throw new Error(`发布提交 subject 需包含中文描述：${text}`)
  return text
}

/** Build the Markdown release-notes document (install section + changelog body). */
export function buildReleaseNotes({ config, plugin, version, tag, commit, body, marketIndexPath }) {
  const installTag = `github:${config.repo}#${tag}&path:/${plugin.dir}`
  const installSha = `github:${config.repo}#${commit}&path:/${plugin.dir}`
  const selfUse = isPrivatePlugin(plugin)
  return [
    `# ${plugin.name} ${version}`,
    '',
    '通过 GitHub tag/commit 安装（**不发布 npm 包**）：',
    '',
    '```sh',
    `# 固定 release tag（Release 发布、tag 推送后可用）`,
    `dsh plugin --profile <profile> add "${installTag}"`,
    `# 或固定 commit（始终可用）：${installSha}`,
    '```',
    '',
    ...(selfUse
      ? ['- 类型：自用型插件（`private: true`，**不进入插件市场索引**，插件市场查不到）']
      : [`- 市场索引：\`git+${config.repoUrl}.git?path=${encodeURIComponent(marketIndexPath)}&ref=${config.defaultBranch}\``]),
    `- 变更记录（CHANGELOG）：\`${config.changelog}\``,
    '',
    '---',
    '',
    String(body ?? '').trim(),
    '',
  ].join('\n')
}

/** GitHub Release title, e.g. `@caleee/dsh-pipeline@0.2.1 — 六环内置流水线`. */
export function releaseTitle(plugin, version) {
  return `${plugin.name}@${version}`
}
