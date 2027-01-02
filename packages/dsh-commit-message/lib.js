/**
 * @caleee/dsh-commit-message — core logic (Node stdlib + git only, no DSH dependency).
 *
 * The plugin ships the commit-message skill (format guidance) and, when a repository is
 * opted in through the plugin settings, observes successful shell `git commit` tool
 * results and pushes that repository afterwards.
 *
 * Everything here is injectable/offline-testable: `runner(args, options)` runs `git`
 * and resolves to `{ ok, stdout, stderr, error }`; tests pass a fake runner.
 */
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Shell tool names whose arguments may contain a `git commit` command. */
export const SHELL_TOOL_NAMES = new Set([
  'bash', 'shell', 'exec', 'run_shell', 'run_command', 'terminal', 'execute_command',
])

/** Coarse check for a shell command string containing a `git … commit` invocation. */
export const GIT_COMMIT_RE = /\bgit\b[^\n]*\bcommit\b/

function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

/** Expand `~`, resolve relative to `base`, and drop a trailing separator (except root). */
export function normalizeDir(value, { base = process.cwd() } = {}) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const abs = resolve(base, expandHome(trimmed))
  const stripped = abs.replace(/[\\/]+$/, '')
  return stripped || abs
}

/**
 * Normalize the `pushRepos` config value. Tolerates the live volatile ref (`{ get() }`),
 * a plain array, a single string, non-string entries and duplicates.
 * Default is empty: no repository gets auto-pushed.
 */
export function normalizeRepoList(raw, options = {}) {
  const value = raw && typeof raw.get === 'function' ? raw.get() : raw
  const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  const out = []
  for (const item of list) {
    const p = normalizeDir(typeof item === 'string' ? item : (item?.path ?? item?.cwd ?? ''), options)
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

/** Compare two paths, tolerating symlinks (e.g. /tmp -> /private/tmp on macOS). */
export function samePath(a, b) {
  const pa = normalizeDir(a)
  const pb = normalizeDir(b)
  if (!pa || !pb) return false
  if (pa === pb) return true
  return realPathOrSelf(pa) === realPathOrSelf(pb)
}

/** The arguments of a shell tool execution (same contract as the built-in shell tools). */
export function extractCommand(exec) {
  const args = exec?.arguments
  if (!args || typeof args !== 'object') return ''
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof args[key] === 'string') return args[key]
  }
  return ''
}

/** Coarse test used before the shell-aware parse. */
export function isGitCommitCommand(command) {
  return typeof command === 'string' && GIT_COMMIT_RE.test(command)
}

/** Default `git` runner: never rejects; failures resolve to `{ ok:false, ... }`. */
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

// --------------------------------------------------------------------------- shell parsing

/**
 * Split a shell command string on top-level control operators (`&&`, `||`, `;`, `|`, `&`,
 * newline), respecting single/double quotes and backslash escapes. Not a full shell parser —
 * sufficient to find the sequential `git` invocations an agent typically runs.
 */
export function splitShellSegments(command) {
  if (typeof command !== 'string') return []
  const segments = []
  let buf = ''
  let quote = null
  let esc = false
  const push = () => { const s = buf.trim(); if (s) segments.push(s); buf = '' }
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i]
    if (esc) { buf += c; esc = false; continue }
    if (quote === "'") { buf += c; if (c === "'") quote = null; continue }
    if (quote === '"') {
      if (c === '\\') { buf += c; esc = true; continue }
      buf += c
      if (c === '"') quote = null
      continue
    }
    if (c === '\\') { buf += c; esc = true; continue }
    if (c === "'" || c === '"') { quote = c; buf += c; continue }
    if (c === '&' || c === '|') {
      push()
      if (command[i + 1] === c || (c === '|' && command[i + 1] === '&')) i += 1
      continue
    }
    if (c === ';' || c === '\n') { push(); continue }
    buf += c
  }
  push()
  return segments
}

function tokenizeSegment(segment) {
  const tokens = []
  let buf = ''
  let quote = null
  let esc = false
  let has = false
  const flush = () => { if (has) { tokens.push(buf); buf = ''; has = false } }
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i]
    if (esc) { buf += c; esc = false; has = true; continue }
    if (quote === "'") { if (c === "'") quote = null; else { buf += c; has = true } continue }
    if (quote === '"') {
      if (c === '"') { quote = null; continue }
      if (c === '\\') { esc = true; continue }
      buf += c; has = true; continue
    }
    if (c === '\\') { esc = true; continue }
    if (c === "'" || c === '"') { quote = c; has = true; continue }
    if (/\s/.test(c)) { flush(); continue }
    buf += c; has = true
  }
  flush()
  return tokens
}

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_WRAPPERS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'eval', 'xargs'])

function baseCommand(token) {
  if (typeof token !== 'string' || !token) return ''
  const name = basename(token)
  return name.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase()
}

/** Index of the first token after leading `VAR=value`, `command` and `env` prefixes. */
function skipCommandPrefix(tokens) {
  let i = 0
  while (i < tokens.length && (ENV_ASSIGNMENT_RE.test(tokens[i]) || tokens[i] === 'command' || tokens[i] === 'env')) i += 1
  return i
}

/**
 * Parse every `git commit` invocation in a shell command and return the target directories
 * (absolute). Understands `git -C <dir> commit`, `cd <dir> && git commit`, `-c k=v`,
 * `--no-pager`, and ignores quoted mentions (`grep "git commit"`, `echo`). A conservative
 * fallback to the session cwd applies only to shell wrappers (`bash -c`, `xargs`, ...).
 */
export function parseCommitTargets(command, cwd = process.cwd()) {
  if (typeof command !== 'string' || !command.trim()) return []
  const baseCwd = normalizeDir(cwd) || process.cwd()
  let current = baseCwd
  const targets = []
  const add = (dir) => {
    const p = normalizeDir(dir)
    if (p && !targets.includes(p)) targets.push(p)
  }

  const segments = splitShellSegments(command)
  for (const segment of segments) {
    const tokens = tokenizeSegment(segment)
    if (!tokens.length) continue
    const i = skipCommandPrefix(tokens)
    if (i >= tokens.length) continue
    const exe = baseCommand(tokens[i])
    if (exe === 'cd' || exe === 'pushd') {
      const target = tokens[i + 1]
      if (target && target !== '-' && !target.startsWith('-')) current = normalizeDir(target, { base: current })
      continue
    }
    if (exe === 'popd') { current = baseCwd; continue }
    if (exe !== 'git') continue

    let targetDir = null
    let j = i + 1
    while (j < tokens.length) {
      const t = tokens[j]
      if (t === '-C') {
        if (tokens[j + 1]) { targetDir = normalizeDir(tokens[j + 1], { base: current }); j += 2; continue }
        j += 1; continue
      }
      if (t === '-c' || t === '--git-dir' || t === '--work-tree' || t === '--namespace') { j += 2; continue }
      if (t.startsWith('-')) { j += 1; continue }
      break
    }
    if (j < tokens.length && tokens[j] === 'commit') add(targetDir ?? current)
  }

  // Only fall back for wrapper invocations whose inner command cannot be parsed here.
  if (!targets.length && GIT_COMMIT_RE.test(command)) {
    const wrapper = segments.some((segment) => {
      const tokens = tokenizeSegment(segment)
      const i = skipCommandPrefix(tokens)
      return i < tokens.length && SHELL_WRAPPERS.has(baseCommand(tokens[i]))
    })
    if (wrapper) add(baseCwd)
  }
  return targets
}

// --------------------------------------------------------------------------- git queries

async function safeRun(runner, args, options) {
  try {
    const res = await runner(args, options)
    return {
      ok: res?.ok === true,
      stdout: String(res?.stdout ?? ''),
      stderr: String(res?.stderr ?? ''),
      error: res?.error ?? null,
    }
  } catch (err) {
    return { ok: false, stdout: '', stderr: String(err?.message ?? err), error: err }
  }
}

/** Resolve the git repository root that contains `dir`; '' when not a git work tree. */
export async function resolveRepoRoot(dir, runner) {
  const start = normalizeDir(dir)
  if (!start || typeof runner !== 'function') return ''
  const res = await safeRun(runner, ['-C', start, 'rev-parse', '--show-toplevel'], { timeoutMs: 15_000 })
  if (!res.ok) return ''
  return normalizeDir(res.stdout)
}

/**
 * Configured entries → unique repository roots (via `git rev-parse --show-toplevel`).
 * Entries that are not inside a git work tree are ignored; entries inside a repository
 * (even a workspace subdirectory) opt that whole repository in.
 */
export async function resolveEnabledRepoRoots(rawPushRepos, runner) {
  const entries = normalizeRepoList(rawPushRepos)
  const roots = []
  for (const entry of entries) {
    const root = await resolveRepoRoot(entry, runner)
    if (!root) continue
    if (!roots.some((existing) => samePath(existing, root))) roots.push(root)
  }
  return roots
}

/** Whether `repoRoot` is opted in by the raw `pushRepos` config value. */
export async function repoPushEnabled(repoRoot, rawPushRepos, runner) {
  const root = normalizeDir(repoRoot)
  if (!root) return false
  const roots = await resolveEnabledRepoRoots(rawPushRepos, runner)
  return roots.some((existing) => samePath(existing, root))
}

function gitErrorSummary(res) {
  const stderr = String(res?.stderr ?? '').trim()
  if (stderr) {
    const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    return lines.slice(0, 4).join(' / ').slice(0, 500)
  }
  const message = String(res?.error?.message ?? res?.error ?? '').trim()
  return message ? message.slice(0, 500) : 'git 执行失败'
}

/**
 * Push a repository that just had a successful commit.
 *  - Existing upstream → `git push` (honours push.default / upstream tracking).
 *  - No upstream, `origin` exists → `git push -u origin HEAD` (also publishes a new branch).
 *  - No upstream and no `origin` → `{ ok:false, error:'未配置 origin 远端' }`.
 * Never throws; returns `{ ok, repo, branch, pushedNew, stdout, stderr, error? }`.
 */
export async function pushRepo(repoRoot, runner, { timeoutMs = 120_000 } = {}) {
  const repo = normalizeDir(repoRoot)
  const result = { ok: false, repo, branch: '', pushedNew: false, stdout: '', stderr: '' }
  if (!repo) return { ...result, error: '仓库路径为空' }
  if (typeof runner !== 'function') return { ...result, error: '缺少 git runner' }

  const branchRes = await safeRun(runner, ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs: 15_000 })
  result.branch = branchRes.ok ? branchRes.stdout.trim() : ''

  const upstream = await safeRun(runner, ['-C', repo, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { timeoutMs: 15_000 })
  let pushArgs
  if (upstream.ok && upstream.stdout.trim()) {
    pushArgs = ['-C', repo, 'push']
  } else {
    const remotes = await safeRun(runner, ['-C', repo, 'remote'], { timeoutMs: 15_000 })
    const names = remotes.ok ? remotes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : []
    if (!names.includes('origin')) {
      return { ...result, error: remotes.ok ? '未配置 origin 远端' : gitErrorSummary(remotes) }
    }
    result.pushedNew = true
    pushArgs = ['-C', repo, 'push', '-u', 'origin', 'HEAD']
  }

  const res = await safeRun(runner, pushArgs, { timeoutMs })
  result.stdout = res.stdout.trim()
  result.stderr = res.stderr.trim()
  if (!res.ok) return { ...result, error: gitErrorSummary(res) }
  return { ...result, ok: true }
}

/** Human-readable reminder when an opted-in repository could not be pushed. */
export function formatPushFailureNotice(result) {
  const repo = result?.repo ? String(result.repo) : '仓库'
  const branch = result?.branch ? `（分支 ${result.branch}）` : ''
  const detail = String(result?.error || result?.stderr || '').trim() || '未知错误'
  return `commit-message：${repo}${branch} 的提交已完成，但自动推送失败：${detail}。请检查远端/上游分支后手动推送；提交本身未受影响。`
}

/** Optional success wording (used by tests/logging; not surfaced as a chat reminder). */
export function formatPushSuccessNotice(result) {
  const repo = result?.repo ? String(result.repo) : '仓库'
  const branch = result?.branch ? `（${result.branch}）` : ''
  const created = result?.pushedNew ? '，已设置上游跟踪 origin' : ''
  return `commit-message：已自动推送 ${repo}${branch}${created}。`
}
