#!/usr/bin/env node
/**
 * Version / release consistency gate for the single-package dsh-plugins repo.
 *
 * Checks the single source of truth (`packages/dsh-pipeline/package.json` version)
 * against CHANGELOG, the plugin market index, git tags and the package.json at the
 * market-listed commit. No npm registry involved: distribution is GitHub-only.
 *
 * Usage:
 *   node scripts/release-check.mjs            # allow an unreleased dev version (warn)
 *   node scripts/release-check.mjs --strict   # current tree version must be released
 *   node scripts/release-check.mjs --json
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const flags = new Set(process.argv.slice(2))
const strict = flags.has('--strict')
const jsonOut = flags.has('--json')
const errors = []
const warnings = []
const info = {}
const err = (message) => errors.push(message)
const warn = (message) => warnings.push(message)

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const COMMIT = /^[0-9a-f]{40}$/
const GIT_URL = 'https://github.com/caleee/dsh-plugins.git'
const PACKAGE_PATH = 'packages/dsh-pipeline'

function readText(path) {
  try { return readFileSync(join(ROOT, path), 'utf8') } catch { return '' }
}
function readJson(path) {
  const text = readText(path)
  if (!text) { err(`无法读取 ${path}`); return null }
  try { return JSON.parse(text) } catch (error) { err(`${path} 不是合法 JSON：${String(error.message || error)}`); return null }
}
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

function semverParts(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value ?? ''))
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? null }
}
function compareSemver(a, b) {
  const pa = semverParts(a)
  const pb = semverParts(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i]
  }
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

const pkg = readJson(`${PACKAGE_PATH}/package.json`)
const changelog = readText('CHANGELOG.md')
const market = readJson('market/index.json')

const version = pkg?.version
info.version = version ?? null
info.strict = strict

if (!pkg) {
  // errors already reported by readJson
} else {
  if (!version || !SEMVER.test(version)) err(`包 version 必须是精确 SemVer：${String(version)}`)
  if (typeof pkg.name !== 'string' || !pkg.name) err('包缺少 name')
  if (!pkg.engines?.dsh) err('包缺少 engines.dsh 兼容范围')
  if (!changelog.includes(`## [${version}]`)) err(`CHANGELOG.md 缺少 ## [${version}] 章节`)
  // Distribution stays GitHub-only; an npm-published artifact is out of scope by policy.
  if (pkg.private === true) err('package.json 不应再设 private: true（GitHub 安装需要可发布/安装的包元数据）')
}

if (market) {
  if (market.format !== 1) err('market/index.json format 必须为 1')
  const plugins = Array.isArray(market.plugins) ? market.plugins : []
  const plugin = plugins.find((entry) => entry?.name === pkg?.name)
  if (!plugin) {
    err(`market/index.json 缺少插件条目 ${pkg?.name}`)
  } else {
    const entries = Array.isArray(plugin.versions) ? plugin.versions : []
    if (entries.length === 0) err('market/index.json 插件 versions 不能为空')
    const sorted = [...entries].sort((a, b) => compareSemver(b?.version, a?.version))
    if (entries.map((entry) => entry?.version).join(',') !== sorted.map((entry) => entry?.version).join(',')) {
      err('market/index.json versions 必须按 SemVer 降序排列')
    }
    info.marketLatest = entries[0]?.version ?? null
    const shallow = isShallow()

    for (const entry of entries) {
      const v = entry?.version
      if (!SEMVER.test(String(v))) { err(`市场条目 version 非法：${String(v)}`); continue }
      if (!Number.isInteger(entry.publishTimestamp) || entry.publishTimestamp < 0) {
        err(`市场条目 ${v} publishTimestamp 必须是非负整数 Unix 秒`)
      }
      if (!entry.source || entry.source.type !== 'git') {
        err(`市场条目 ${v} source.type 必须为 git（本项目不发 npm 包）`)
      } else {
        if (entry.source.url !== GIT_URL) err(`市场条目 ${v} source.url 必须为 ${GIT_URL}`)
        if (!COMMIT.test(String(entry.source.commit))) err(`市场条目 ${v} source.commit 必须是 40 位小写 hex`)
        if (entry.source.path !== PACKAGE_PATH) err(`市场条目 ${v} source.path 必须为 ${PACKAGE_PATH}`)
      }
      if (!entry.engines || typeof entry.engines.dsh !== 'string' || !entry.engines.dsh) {
        err(`市场条目 ${v} 缺少 engines.dsh`)
      }
      if (entry.engines?.dsh && pkg?.engines?.dsh && entry.engines.dsh !== pkg.engines.dsh) {
        err(`市场条目 ${v} engines.dsh=${entry.engines.dsh} 与包 ${pkg.engines.dsh} 不一致`)
      }
      const commit = entry.source?.commit
      if (COMMIT.test(String(commit))) {
        const resolved = git(['rev-parse', '--verify', `${commit}^{commit}`])
        if (!resolved) {
          if (shallow) warn(`浅克隆看不到 commit ${commit?.slice(0, 12)}…（市场条目 ${v}），跳过内容核对`)
          else err(`市场条目 ${v} 的 source.commit ${commit} 在本地 git 中不存在`)
        } else {
          const raw = git(['show', `${commit}:${PACKAGE_PATH}/package.json`])
          if (!raw) err(`无法读取市场条目 ${v} 指向 commit 的包清单`)
          else {
            try {
              const at = JSON.parse(raw)
              if (at.version !== v) err(`市场条目 ${v} 指向 commit 的包版本是 ${String(at.version)}`)
              if (at.engines?.dsh !== entry.engines?.dsh) {
                err(`市场条目 ${v} 指向 commit 的 engines.dsh (${String(at.engines?.dsh)}) 与市场条目不一致`)
              }
            } catch { err(`市场条目 ${v} 指向 commit 的 package.json 无法解析`) }
          }
        }
        const tag = git(['rev-parse', '--verify', `refs/tags/v${v}^{commit}`])
        if (!tag) {
          if (shallow) warn(`浅克隆看不到 tag v${v}，跳过 tag 核对`)
          else err(`缺少 annotated tag v${v}（应指向 ${commit}）`)
        } else if (tag !== commit) {
          err(`tag v${v} 指向 ${tag}，但市场条目 source.commit 是 ${commit}（应一致）`)
        }
      }
    }

    if (version && SEMVER.test(version)) {
      const current = entries.find((entry) => entry?.version === version)
      if (!current) {
        const latest = entries[0]?.version
        if (latest && compareSemver(version, latest) > 0) {
          const message = `当前工作树版本 ${version} 尚未发布（市场最新 ${latest}，无 tag v${version}）`
          if (strict) err(message)
          else warn(message)
        } else if (latest && compareSemver(version, latest) < 0) {
          err(`当前包版本 ${version} 低于市场最新 ${latest}`)
        } else {
          err(`市场索引缺少当前版本 ${version}`)
        }
      } else {
        info.published = true
      }
    }
  }
}

// Tag check even if the market entry is absent: a stray tag is harmless, but a released
// current version must have its tag; --strict catches missing market/tag for current.
if (version && SEMVER.test(version)) {
  const tag = git(['rev-parse', '--verify', `refs/tags/v${version}^{commit}`])
  if (!tag && strict) err(`缺少 tag v${version}（--strict 要求当前版本已发布）`)
}

if (jsonOut) {
  console.log(JSON.stringify({ ok: errors.length === 0, ...info, errors, warnings }, null, 2))
} else {
  console.log(`release-check: ${pkg?.name ?? '?'} @ ${info.version ?? '?'}${strict ? ' (strict)' : ''}`)
  for (const message of warnings) console.log(`  WARN  ${message}`)
  for (const message of errors) console.log(`  ERROR ${message}`)
  if (errors.length === 0) console.log(`  PASS${info.marketLatest ? `（市场最新 ${info.marketLatest}）` : ''}`)
  else console.log(`  FAIL（${errors.length} 个错误）`)
}
process.exit(errors.length > 0 ? 1 : 0)
