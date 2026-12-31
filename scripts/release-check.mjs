#!/usr/bin/env node
/**
 * Multi-plugin version / release consistency gate for dsh-plugins.
 *
 * For every plugin package (packages/* with dsh.bundle.patch) it checks:
 *   - package version is SemVer, engines.dsh present, CHANGELOG has the version entry;
 *   - market plugins (`private` not true): the plugin market index has an entry whose
 *     versions are valid/sorted and each version's git commit exists and carries the
 *     same package version/engines/name; the release tag points at that commit;
 *   - self-use plugins (`private: true`): symmetric tag/commit-package checks plus
 *     CHANGELOG-at-tag-commit checks for every existing release tag, the release tag
 *     must be a version-bump commit (anchor against moving a tag), and the plugin must
 *     NOT appear in the market index;
 *   - the current tree version is released, or is a newer unreleased dev version
 *     (warning; error with --strict).
 *
 * Usage: node scripts/release-check.mjs [--strict] [--json]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  changelogHeadingCandidates, compareSemver, findChangelogSection, listPlugins, loadConfig,
  isPrivatePlugin, releasedVersionsFromTags, SEMVER, tagCandidates,
} from './release/lib.mjs'

const ROOT = process.env.RELEASE_ROOT ? resolve(process.env.RELEASE_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '..')
const flags = new Set(process.argv.slice(2))
const strict = flags.has('--strict')
const jsonOut = flags.has('--json')
const errors = []
const warnings = []
const pluginsInfo = []

function err(message) { errors.push(message) }
function warn(message) { warnings.push(message) }

function git(args) {
  try {
    return execFileSync('git', ['-C', ROOT, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
    }).replace(/[ \t\r\n]+$/, '')
  } catch { return '' }
}

function isShallow() {
  return git(['rev-parse', '--is-shallow-repository']) === 'true'
}

function readJson(path, label, { optional = false } = {}) {
  let text
  try { text = readFileSync(path, 'utf8') } catch {
    if (optional) return null
    err(`无法读取 ${label}`)
    return null
  }
  try { return JSON.parse(text) } catch (error) {
    err(`${label} 不是合法 JSON：${String(error.message || error)}`)
    return null
  }
}

let config
try {
  config = loadConfig(ROOT)
} catch (error) {
  err(String(error?.message || error))
}
if (!config) {
  if (jsonOut) console.log(JSON.stringify({ ok: false, strict, plugins: [], errors, warnings }, null, 2))
  else {
    console.log(`release-check${strict ? ' (strict)' : ''}: 配置错误`)
    for (const message of errors) console.log(`  ERROR ${message}`)
    console.log(`  FAIL（${errors.length} 个错误）`)
  }
  process.exit(1)
}
const changelog = (() => { try { return readFileSync(join(ROOT, config.changelog), 'utf8') } catch { err(`无法读取 ${config.changelog}`); return '' } })()
const marketPath = join(ROOT, config.marketIndex)
// The market index is required only when a market plugin exists; a self-use-only repo
// can omit it entirely (self-use plugins must still not appear in it when present).
const market = readJson(marketPath, config.marketIndex, { optional: true })
const shallow = isShallow()
const plugins = listPlugins(ROOT, config)

if (plugins.length === 0) err('没有发现可发布插件（packages/* 含 dsh.bundle.patch）')
if (plugins.some((plugin) => !isPrivatePlugin(plugin)) && !existsSync(marketPath)) err(`无法读取 ${config.marketIndex}`)
if (market) {
  if (market.format !== 1) err(`${config.marketIndex} format 必须为 1`)
  if (!Array.isArray(market.plugins)) err(`${config.marketIndex} plugins 必须为数组`)
}

/** Find the existing release tag for (name, version) among canonical + configured legacy tags. */
function findReleaseTag(name, version) {
  for (const tag of tagCandidates(config, name, version)) {
    const sha = git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`])
    if (sha) return { tag, sha }
  }
  return null
}

for (const plugin of plugins) {
  const isPrivate = isPrivatePlugin(plugin)
  const type = isPrivate ? 'private' : 'market'
  const pkg = plugin.pkg
  const info = { plugin: plugin.name, dir: plugin.dir, version: plugin.version, type, published: false, marketLatest: null, tag: null }
  pluginsInfo.push(info)
  if (!SEMVER.test(String(plugin.version))) err(`${plugin.name}: package.json version 非法：${String(plugin.version)}`)
  if (!pkg.engines?.dsh) err(`${plugin.name}: 缺少 engines.dsh`)
  if (pkg.name !== plugin.name) err(`${plugin.name}: 包名与目录发现结果不一致`)

  const headingMissingMessage = `${plugin.name}: ${config.changelog} 缺少版本 ${plugin.version} 的条目（期望标签 ${changelogHeadingCandidates(config, plugin.name, plugin.version).map((v) => `[${v}]`).join(' 或 ')}）`
  const hasHeading = Boolean(findChangelogSection(changelog, changelogHeadingCandidates(config, plugin.name, plugin.version)))

  const marketPlugin = market?.plugins?.find((entry) => entry?.name === plugin.name)
  if (isPrivate) {
    // Self-use plugins: same release/tag/CHANGELOG rigor as market plugins, never in the market.
    if (marketPlugin) {
      err(`${plugin.name}: 自用型插件（private: true）不应出现在 ${config.marketIndex}；插件市场不应能查到它`)
    }
    const tags = git(['tag', '--list']).split(/\r?\n/).filter(Boolean)
    const released = releasedVersionsFromTags(config, plugin.name, tags)
    info.releasedVersions = released.map((item) => item.version)
    const currentTag = findReleaseTag(plugin.name, plugin.version)
    // The current version must be documented at HEAD too (same treatment as market
    // plugins); released versions additionally get the tag-commit anchor check below.
    if (!hasHeading) {
      if (currentTag || strict) err(headingMissingMessage)
      else warn(headingMissingMessage)
    }
    for (const { version: v, tag } of released) {
      const sha = git(['rev-parse', '--verify', `refs/tags/${tag}^{commit}`])
      if (!sha) {
        if (!shallow) err(`${plugin.name}@${v}: release tag ${tag} 无法解析为 commit`)
        continue
      }
      const raw = git(['show', `${sha}:${plugin.dir}/package.json`])
      if (!raw) {
        err(`${plugin.name}@${v}: 无法读取 tag ${tag} 下的 package.json`)
      } else {
        try {
          const at = JSON.parse(raw)
          if (at.version !== v) err(`${plugin.name}@${v}: tag ${tag} 下的包版本是 ${String(at.version)}`)
          if (at.name !== plugin.name) err(`${plugin.name}@${v}: tag ${tag} 下的包名是 ${String(at.name)}`)
          if (v === plugin.version && at.engines?.dsh !== pkg.engines?.dsh) {
            err(`${plugin.name}@${v}: tag ${tag} 下 engines.dsh (${String(at.engines?.dsh)}) 与当前包不一致`)
          }
        } catch { err(`${plugin.name}@${v}: tag ${tag} 下的 package.json 无法解析`) }
      }
      // A self-use tag must sit on the commit that bumped the package version; this is
      // the anchor that stops a release tag from being moved to a later same-version
      // docs commit (self-use plugins have no market source.commit to pin them).
      const parentSha = git(['rev-parse', '--verify', `${sha}^`])
      if (parentSha) {
        const parentRaw = git(['show', `${parentSha}:${plugin.dir}/package.json`])
        if (parentRaw) {
          try {
            const previous = JSON.parse(parentRaw)
            if (previous.version === v) {
              err(`${plugin.name}@${v}: tag ${tag} 所在 commit 未变更包版本（父提交已是 ${v}），疑似移动 tag`)
            }
          } catch {}
        }
      }
      // Changelog is also anchored to the tag commit, not just the current HEAD.
      // If the current version is already missing at HEAD, that single error above
      // is enough; avoid reporting the same omission twice.
      if (!(v === plugin.version && !hasHeading)) {
        const taggedChangelog = git(['show', `${sha}:${config.changelog}`])
        if (!taggedChangelog) {
          if (!shallow) err(`${plugin.name}@${v}: 无法读取 tag ${tag} 下的 ${config.changelog}`)
        } else {
          const cdHeading = findChangelogSection(taggedChangelog, changelogHeadingCandidates(config, plugin.name, v))
          if (!cdHeading) err(`${plugin.name}@${v}: tag ${tag} 下的 ${config.changelog} 缺少该版本的条目`)
        }
      }
    }
    const latest = released[0]?.version ?? null
    info.latest = latest
    if (!latest) {
      const message = `${plugin.name}@${plugin.version} 尚未发布（尚无 release tag）`
      if (strict) err(message)
      else warn(message)
    } else if (compareSemver(plugin.version, latest) < 0) {
      err(`${plugin.name}: 当前包版本 ${plugin.version} 低于最近已发布版本 ${latest}`)
    } else if (compareSemver(plugin.version, latest) > 0) {
      const message = `${plugin.name}@${plugin.version} 尚未发布（最近已发布 ${latest}，无对应 tag）`
      if (strict) err(message)
      else warn(message)
    }
    if (currentTag) {
      info.published = true
      info.tag = currentTag.tag
    }
    continue
  }

  if (!marketPlugin) {
    const tag = findReleaseTag(plugin.name, plugin.version)
    const message = `${plugin.name}: ${config.marketIndex} 缺少插件条目（当前版本 ${plugin.version} 尚未发布）`
    if (strict) err(message)
    else warn(message)
    if (tag) err(`${plugin.name}: 已存在 tag ${tag.tag} 但市场索引缺少条目`)
    if (!hasHeading) {
      if (strict || tag) err(headingMissingMessage)
      else warn(headingMissingMessage)
    }
    continue
  }
  const entries = Array.isArray(marketPlugin.versions) ? marketPlugin.versions : []
  if (entries.length === 0) { err(`${plugin.name}: 市场条目 versions 不能为空`); continue }
  const released = entries.some((entry) => entry?.version === plugin.version)
  if (!hasHeading) {
    if (released || strict) err(headingMissingMessage)
    else warn(headingMissingMessage)
  }
  const sorted = [...entries].sort((a, b) => compareSemver(b?.version, a?.version))
  if (entries.map((e) => e?.version).join(',') !== sorted.map((e) => e?.version).join(',')) {
    err(`${plugin.name}: 市场 versions 必须按 SemVer 降序`)
  }
  info.marketLatest = entries[0]?.version ?? null

  for (const entry of entries) {
    const v = entry?.version
    if (!SEMVER.test(String(v))) { err(`${plugin.name}: 市场条目 version 非法：${String(v)}`); continue }
    if (!Number.isInteger(entry.publishTimestamp) || entry.publishTimestamp < 0) {
      err(`${plugin.name}@${v}: market publishTimestamp 必须是非负整数 Unix 秒`)
    }
    if (!entry.source || entry.source.type !== 'git') {
      err(`${plugin.name}@${v}: market source.type 必须为 git（本项目不发 npm 包）`)
      continue
    }
    if (entry.source.url !== config.gitUrl) err(`${plugin.name}@${v}: market source.url 必须为 ${config.gitUrl}`)
    if (!/^[0-9a-f]{40}$/.test(String(entry.source.commit))) { err(`${plugin.name}@${v}: source.commit 必须是 40 位小写 hex`); continue }
    if (entry.source.path !== plugin.dir) err(`${plugin.name}@${v}: market source.path 必须为 ${plugin.dir}`)
    if (!entry.engines || typeof entry.engines.dsh !== 'string' || !entry.engines.dsh) {
      err(`${plugin.name}@${v}: market 条目缺少 engines.dsh`)
    } else if (entry.engines.dsh !== pkg.engines?.dsh && v === plugin.version) {
      err(`${plugin.name}@${v}: market engines.dsh=${entry.engines.dsh} 与当前包 ${pkg.engines?.dsh} 不一致`)
    }
    const commit = entry.source.commit
    const resolved = git(['rev-parse', '--verify', `${commit}^{commit}`])
    if (!resolved) {
      if (shallow) warn(`浅克隆看不到 commit ${String(commit).slice(0, 12)}…（${plugin.name}@${v}），跳过内容核对`)
      else err(`${plugin.name}@${v}: source.commit ${commit} 在本地 git 中不存在`)
    } else {
      const raw = git(['show', `${commit}:${plugin.dir}/package.json`])
      if (!raw) err(`${plugin.name}@${v}: 无法读取 source.commit 下的 package.json`)
      else {
        try {
          const at = JSON.parse(raw)
          if (at.version !== v) err(`${plugin.name}@${v}: source.commit 下的包版本是 ${String(at.version)}`)
          if (at.name !== plugin.name) err(`${plugin.name}@${v}: source.commit 下的包名是 ${String(at.name)}`)
          if (entry.engines?.dsh && at.engines?.dsh !== entry.engines.dsh) {
            err(`${plugin.name}@${v}: source.commit 下 engines.dsh (${String(at.engines?.dsh)}) 与市场条目不一致`)
          }
        } catch { err(`${plugin.name}@${v}: source.commit 下的 package.json 无法解析`) }
      }
    }
    const releaseTag = findReleaseTag(plugin.name, v)
    if (!releaseTag) {
      if (shallow) warn(`浅克隆看不到 ${plugin.name}@${v} 的 release tag，跳过 tag 核对`)
      else err(`${plugin.name}@${v}: 缺少 release tag（${tagCandidates(config, plugin.name, v).join(' 或 ')}）`)
    } else if (resolved && releaseTag.sha !== resolved) {
      err(`${plugin.name}@${v}: tag ${releaseTag.tag} 指向 ${releaseTag.sha}，但市场 source.commit 是 ${commit}`)
    } else {
      if (v === plugin.version) info.tag = releaseTag.tag
    }
    const cdHeading = findChangelogSection(changelog, changelogHeadingCandidates(config, plugin.name, v))
    if (!cdHeading) err(`${plugin.name}@${v}: ${config.changelog} 缺少该版本的条目`)
  }

  const current = entries.find((entry) => entry?.version === plugin.version)
  if (current) {
    info.published = true
  } else {
    const latest = entries[0]?.version
    if (latest && compareSemver(plugin.version, latest) > 0) {
      const message = `${plugin.name}@${plugin.version} 尚未发布（市场最新 ${latest}，无对应 tag）`
      if (strict) err(message)
      else warn(message)
    } else if (latest && compareSemver(plugin.version, latest) < 0) {
      err(`${plugin.name}: 当前包版本 ${plugin.version} 低于市场最新 ${latest}`)
    } else {
      err(`${plugin.name}: 市场索引缺少当前版本 ${plugin.version}`)
    }
  }
  if (current && !info.tag) {
    const releaseTag = findReleaseTag(plugin.name, plugin.version)
    if (releaseTag) info.tag = releaseTag.tag
    else if (strict) err(`${plugin.name}: 缺少当前版本 ${plugin.version} 的 release tag`)
  }
}

if (jsonOut) {
  console.log(JSON.stringify({ ok: errors.length === 0, strict, plugins: pluginsInfo, errors, warnings }, null, 2))
} else {
  console.log(`release-check${strict ? ' (strict)' : ''}: ${plugins.map((p) => `${p.name}@${p.version}${isPrivatePlugin(p) ? ' [自用]' : ' [市场]'}`).join(', ') || '无插件'}`)
  for (const info of pluginsInfo) {
    console.log(`  - ${info.plugin}: ${info.version}${info.published ? ' 已发布' : ' 未发布'}${info.marketLatest ? `（市场最新 ${info.marketLatest}）` : info.type === 'private' && info.latest ? `（最近已发布 ${info.latest}）` : ''}${info.tag ? ` tag=${info.tag}` : ''}${info.type === 'private' ? ' [自用型，不进入市场]' : ''}`)
  }
  for (const message of warnings) console.log(`  WARN  ${message}`)
  for (const message of errors) console.log(`  ERROR ${message}`)
  console.log(errors.length === 0 ? '  PASS' : `  FAIL（${errors.length} 个错误）`)
}
process.exit(errors.length > 0 ? 1 : 0)
