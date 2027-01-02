/**
 * @caleee/dsh-commit-message — DeepSeek Harness plugin entry.
 *
 * 1. Embedded runtime skill `commit-message` (Conventional Commits guidance, same rules as
 *    the skills-repo original; self-contained, no external files/skills are loaded).
 * 2. Per-repository opt-in auto-push: after a successful shell `git commit` tool result,
 *    every opted-in repository touched by the command is pushed. The setting lives in
 *    `pushRepos` (volatile, edited from the plugin settings page) and is off by default.
 *
 * Failure of the observer/auto-push never fails the tool call (host observers are
 * fire-and-forget and every path here catches its own errors).
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  SHELL_TOOL_NAMES,
  extractCommand,
  isGitCommitCommand,
  parseCommitTargets,
  normalizeRepoList,
  resolveEnabledRepoRoots,
  resolveRepoRoot,
  samePath,
  pushRepo,
  createGitRunner,
  formatPushFailureNotice,
} from './lib.js'

export const name = 'dsh-commit-message'

/** Live per-repository auto-push switch. GUI checkbox list edits this volatile array. */
export const Config = Schema.object({
  pushRepos: Schema.array(Schema.string())
    .default([])
    .description('启用「提交后自动推送」的仓库（绝对路径；仓库内目录也可，按 git 根目录归一）。仅这些仓库在成功的 shell `git commit` 之后自动 `git push`；默认空 = 不自动推送。由插件设置页的仓库开关维护。')
    .volatile(),
})

const HERE = dirname(fileURLToPath(import.meta.url))
export const SKILL_FILE = join(HERE, 'skill', 'SKILL.md')
export const SKILL_NAME = 'commit-message'
export const SKILL_DESCRIPTION = '按 Conventional Commits 规范生成 git commit message。用户说"提交"、"commit"、"生成 commit message"、"写提交信息"时使用。Type 保持英文，描述用中文，禁止 emoji。'
// Lowest rank wins duplicate names: 0 beats runtime (250) and bundled (600) skills, so the
// plugin's self-contained copy is preferred in DSH without touching Magpie's distribution.
export const SKILL_RANK = 0

export { SHELL_TOOL_NAMES, extractCommand, isGitCommitCommand }

/** Whether a session belongs to a subagent (subagent push failures are only logged). */
export function isSubagentSession(session) {
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}

function localWarn(ctx, message) {
  try { ctx?.logger?.warn?.(`commit-message: ${message}`) } catch {}
}

/** The live project working directory of a session (projection first, header fallback). */
export function sessionCwd(ctx, session) {
  try {
    const wd = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : ctx?.workingDirectory
    if (wd && typeof wd.get === 'function') {
      const current = wd.get(session)
      if (typeof current === 'string' && current) return current
    }
  } catch {}
  const fallback = session?.header?.cwd
  return typeof fallback === 'string' && fallback ? fallback : null
}

function readSkillBody() {
  try {
    const content = readFileSync(SKILL_FILE, 'utf8')
    return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
  } catch {
    return ''
  }
}

export function apply(ctx, config = {}, options = {}) {
  const warn = (message) => localWarn(ctx, message)
  // `options.runner` is an optional test seam; production always uses the git CLI runner.
  const runner = options?.runner ?? createGitRunner()

  // Failure reminders are deduplicated per session (repo + error), so the same recurring
  // failure does not steer the conversation on every subsequent commit.
  const failureSets = new WeakMap()
  function failureSetFor(key) {
    if (!key || (typeof key !== 'object' && typeof key !== 'function')) return new Set()
    let set = failureSets.get(key)
    if (!set) { set = new Set(); failureSets.set(key, set) }
    return set
  }

  // Serialize pushes per repository so two quick commits cannot race their pushes.
  const pushChains = new Map()
  function enqueuePush(repo) {
    // `pushChains` only holds always-resolved tails, so `previous` cannot reject.
    const previous = pushChains.get(repo) ?? Promise.resolve()
    const next = previous.then(() => pushRepo(repo, runner))
    const tail = next.then(() => {}, () => {})
    pushChains.set(repo, tail)
    tail.then(() => { if (pushChains.get(repo) === tail) pushChains.delete(repo) })
    return next
  }

  // --- embedded runtime skill: always available (commit conventions are project-agnostic) --
  try {
    const body = readSkillBody()
    if (body) {
      const invocation = { modelInvocable: true, userInvocable: true }
      const skillInfo = () => ({
        name: SKILL_NAME,
        description: SKILL_DESCRIPTION,
        invocation,
        source: 'bundled',
        provider: name,
        rank: SKILL_RANK,
        locator: { name: SKILL_NAME },
      })
      const provider = {
        name,
        async list() {
          return [skillInfo()]
        },
        async get(candidate) {
          if (candidate?.name !== SKILL_NAME) return undefined
          return { path: SKILL_FILE, ...skillInfo(), content: body }
        },
      }
      ctx.inject(['skills'], (skillCtx) => {
        try {
          skillCtx.effect(() => skillCtx.skills.registerProvider(() => provider), 'dsh-commit-message: embedded skill')
        } catch (err) {
          warn(`skill register failed: ${String(err?.message ?? err)}`)
        }
      })
    } else {
      warn('skill body is empty; commit-message skill not registered')
    }
  } catch (err) {
    warn(`skill register failed: ${String(err?.message ?? err)}`)
  }

  // --- observe successful shell `git commit` results and push opted-in repositories -------
  ctx.on('tools/result', async (exec, result) => {
    try {
      // Only successful results (ToolExecutionSuccess carries isError: false).
      if (!result || result.isError !== false) return
      if (!SHELL_TOOL_NAMES.has(String(exec?.name ?? ''))) return
      const command = extractCommand(exec)
      if (!isGitCommitCommand(command)) return

      const session = exec?.agent?.session
      const cwd = sessionCwd(ctx, session)
      if (!cwd) return
      const targets = parseCommitTargets(command, cwd)
      if (!targets.length) return

      const pushRepos = normalizeRepoList(config?.pushRepos)
      if (!pushRepos.length) return
      const enabled = await resolveEnabledRepoRoots(pushRepos, runner)
      if (!enabled.length) return

      for (const target of targets) {
        const root = await resolveRepoRoot(target, runner)
        if (!root) continue
        if (!enabled.some((candidate) => samePath(candidate, root))) continue

        const outcome = await enqueuePush(root)
        if (!outcome || outcome.ok) continue

        if (!isSubagentSession(session)) {
          const key = `${outcome.repo}\u0000${outcome.error ?? ''}`
          const dedupeKey = session ?? exec?.agent ?? null
          if (dedupeKey) {
            const set = failureSetFor(dedupeKey)
            if (set.has(key)) continue
            set.add(key)
          }
          try {
            const message = createUserMessage({
              content: [{ type: 'text', text: formatPushFailureNotice(outcome) }],
              source: { kind: 'commit-message' },
            })
            const steered = exec?.agent?.steer?.(message)
            if (steered && typeof steered.catch === 'function') steered.catch(() => {})
          } catch (err) {
            warn(`push failure reminder failed: ${String(err?.message ?? err)}`)
          }
        }
        warn(`push failed for ${outcome.repo}: ${String(outcome.error ?? 'unknown')}`)
      }
    } catch (err) {
      warn(`push observer failed: ${String(err?.message ?? err)}`)
    }
  })
}
