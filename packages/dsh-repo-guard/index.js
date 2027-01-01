/**
 * @caleee/dsh-repo-guard — DSH market plugin for repo governance.
 *
 * Wires the stdlib-only core (lib.js) into DeepSeek Harness:
 *   1. tool `repo_guard` — one structured entry for both domains (snapshot / status / pin /
 *      update / prune / lock / unlock / copy); maps to the same `runAction` as the CLI.
 *   2. bundled skill `repo-guard` — the repo-guard rules (双轨 Git 提交/快照判据 + 外部只读仓判据)
 *      served from `skill/SKILL.md` so they work without any external skill directory.
 *   3. `tools/pre-execute` guard — denies path-bearing write tools (write/edit/apply_patch/…)
 *      when the target sits inside a locked external-reference tree; points to the tool's
 *      unlock / copy actions instead of a manual chmod.
 *   4. `tools/result` + `agent/turn-stopping` — when this turn ran a nested small-repo
 *      `git commit` and the big-repo snapshot is still pending, steers one reminder to run
 *      `repo_guard action="snapshot" apply=true msg="…"` before ending the turn.
 *
 * Project switch: everything above is OFF unless the session working directory belongs to a
 * project listed in `enabledProjects` (default empty = every project silent: tool hidden,
 * skill absent, no write guard, no reminder). In enabled projects the tool and skill are
 * exposed per Agent and the hooks act as usual.
 *
 * Failures are logged as warnings and never break the conversation or the tool call.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import {
  ACTIONS, extGuard, findPendingNested, isLocked, isProjectEnabled, runAction,
} from './lib.js'

export const name = 'dsh-repo-guard'

/**
 * Project switch. `enabledProjects` lists the project roots (absolute directories) where
 * repo-guard is active; any directory inside an entry counts as part of that project.
 * Default is empty — nothing is exposed or enforced. `.volatile()` makes the array a live
 * Settings form field and is read via `.get()` at every decision point.
 */
export const Config = Schema.object({
  enabledProjects: Schema.array(Schema.string())
    .default([])
    .description('启用 repo-guard 的项目目录（绝对路径；目录内的子目录也算同一项目）。只有这些项目的会话能看到 repo_guard 工具与内置 skill、受写入守卫和快照提醒约束；默认空 = 所有项目完全静默。可在本插件的设置页用开关直接勾选项目。')
    .volatile(),
})

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL_FILE = join(HERE, 'skill', 'SKILL.md')
const SKILL_NAME = 'repo-guard'
const SKILL_DESCRIPTION = '大仓/小仓双轨 Git 与外部只读参考仓治理（.repo-guard.toml、repo-guard CLI / repo_guard 工具）：双轨模型、初始化六步、提交/推送/合并确认制、小仓提交后同轮补大仓快照、版本与 tag、换行符、Zed 面板；外部仓只读锁定与精确解锁、钉生产分支、更新/修剪、可写副本'
/** Rank for a packaged skill provider (below project/runtime layers, on par with other bundled roots). */
const SKILL_RANK = 600

/** Path-bearing write tools guarded by the pre-execute hook (lower-case DSH tool names). */
export const WRITE_TOOL_NAMES = new Set([
  'write', 'edit', 'apply_patch', 'multi_edit', 'notebook_edit', 'create_file', 'delete_file', 'move_file', 'str_replace_editor',
])
/** Shell tool names scanned for nested-repo `git … commit` commands. */
export const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'exec', 'run_shell', 'run_command', 'terminal', 'execute_command'])

const GIT_COMMIT_RE = /\bgit\b[^\n]*\bcommit\b/
const PATCH_LINE_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/

export function isSubagentSession(session) {
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}

function localWarn(ctx, message) {
  try { ctx?.logger?.warn?.(`repo-guard: ${message}`) } catch {}
}

/** The live project working directory of a session (projection first, header fallback). */
function sessionCwd(ctx, session) {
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

/** Whether the session belongs to a project enabled by the plugin's live switch. */
function sessionEnabled(ctx, session, config) {
  const cwd = sessionCwd(ctx, session)
  return cwd ? isProjectEnabled(cwd, config?.enabledProjects) : false
}

/** First path-like argument of a tool call (argPath equivalent). */
export function argPath(args) {
  if (!args || typeof args !== 'object') return null
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename']) {
    if (typeof args[key] === 'string' && args[key]) return args[key]
  }
  return null
}

/** All target paths a write-tool call would touch (apply_patch extracts *** Add/Update/Delete/Move lines). */
export function extractWritePaths(exec) {
  const toolName = String(exec?.name ?? '')
  if (!WRITE_TOOL_NAMES.has(toolName)) return []
  const args = exec?.arguments
  if (toolName === 'apply_patch') {
    const text = typeof args === 'string' ? args : (args?.input ?? args?.patch ?? args?.text ?? '')
    const paths = []
    for (const line of String(text).split(/\r?\n/)) {
      const m = PATCH_LINE_RE.exec(line)
      if (m) paths.push(m[1])
    }
    return paths
  }
  const p = argPath(args)
  return p ? [p] : []
}

/** Whether a shell command string contains a `git … commit` invocation. */
export function isGitCommitCommand(command) {
  return typeof command === 'string' && GIT_COMMIT_RE.test(command)
}

function extractCommand(exec) {
  const args = exec?.arguments
  if (!args || typeof args !== 'object') return ''
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof args[key] === 'string') return args[key]
  }
  return ''
}

/**
 * Pre-execute policy: a write tool targeting a path inside a **locked** external-reference tree
 * is denied. The check uses the physical mode of the nearest existing ancestor (so a subset
 * unlocked by `pin --apply` / `unlock` is writable again). Returns `{ code, reason }` or null.
 * `cwdOverride` lets callers pass the session's live working directory.
 */
export function checkExtWrite(session, exec, cwdOverride) {
  const cwd = typeof cwdOverride === 'string' && cwdOverride ? cwdOverride : session?.header?.cwd
  if (typeof cwd !== 'string' || !cwd) return null
  const guard = extGuard(cwd)
  if (!guard) return null
  const paths = extractWritePaths(exec)
  if (!paths.length) return null
  const root = resolve(guard.root)
  for (const raw of paths) {
    const target = resolve(cwd, String(raw))
    const rel = relative(root, target)
    if (rel.startsWith('..') || isAbsolute(rel)) continue
    let cur = target
    while (!existsSync(cur) && cur !== root) {
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    if (!existsSync(cur) || !isLocked(cur)) continue
    const shown = (existsSync(target) ? relative(guard.projectRoot, target) : target) || '.'
    return {
      code: 'EXT_REPO_LOCKED',
      reason: `外部参考仓处于只读锁定状态（${shown} 位于 ${guard.rootRel}）。不要直接写入、改权限或手工 chmod：改用 repo_guard 工具 —— action="copy" 复制出可写副本（推荐）；或 action="unlock" 显式解锁后再写，写完 action="lock" 重新上锁。判据见内置 skill repo-guard。`,
    }
  }
  return null
}

function reminderText(pendingInfo) {
  const list = pendingInfo.pending.join('、')
  return `repo-guard：本轮检测到嵌套小仓提交，但大仓快照仍未补（待同步：${list}）。\n` +
    '请在结束本轮前用 repo_guard 工具补快照：action="snapshot", apply=true, msg="<与小仓提交对应的中文提交信息>"（或 CLI：repo-guard snapshot --apply --msg "…"）。小仓提交与大仓快照绑定，见内置 skill repo-guard §4.2.1。'
}

const toolDescription = '大仓/小仓双轨 Git 与外部只读参考仓治理（repo-guard）。action：snapshot=检查/补齐大仓对已提交小仓的快照（apply=true 需 msg）；status=外部仓锁定状态/分支/脏文件/落后领先；pin=切到 origin 生产分支并上锁（默认预演，apply=true 执行）；update=解锁→fetch→reset→重锁；prune=只留生产分支（本地与远程跟踪）；lock/unlock=整棵树去写位/按例外清单精确恢复；copy=把外部仓复制为可写副本。配置为项目根 .repo-guard.toml（[nested] repos；[ext] dir/assets/default_branch；[ext.branch] "<rel>" = "<branch>" 按仓覆写，嵌套表亦兼容）；判据与字段模板见内置 skill repo-guard。写操作默认预演、apply=true 才执行，dryRun=true 阻止一切变更。'

function makeTool(ctx, getConfig) {
  return defineTool({
    name: 'repo_guard',
    description: toolDescription,
    parameters: {
      action: { type: 'string', required: true, description: 'snapshot | status | pin | update | prune | lock | unlock | copy' },
      apply: { type: 'boolean', description: '真正执行写操作（pin/update/prune 缺省只预演；snapshot 需配合 msg）' },
      dryRun: { type: 'boolean', description: '只预演，不改任何状态（阻止一切变更）' },
      noFetch: { type: 'boolean', description: 'pin/update 跳过网络 fetch，沿用本地 origin ref' },
      repos: { type: 'string', description: '仓名（相对路径/目录名/去 [ext].dir 前缀；多个用英文逗号分隔）；copy 时只写一个仓名；缺省=全部外部仓' },
      msg: { type: 'string', description: 'snapshot 补大仓快照时的提交信息（apply=true 时必填，如 "feat: 同步小仓（v1.2.3）"）' },
      dest: { type: 'string', description: 'copy 的目标目录（缺省 <项目根>/.repo-guard/work/<仓名>）' },
      root: { type: 'string', description: '项目根（缺省按会话 cwd 向上找 .repo-guard.toml）；一般不需要传' },
    },
    host: 'independent',
    async execute(args, exec) {
      try {
        const session = exec?.agent?.session
        if (session && !sessionEnabled(ctx, session, getConfig())) {
          // Defensive: the tool is hidden from non-enabled Agents; never act if it is invoked anyway.
          return JSON.stringify({ ok: false, error: 'repo-guard 未在当前项目启用（在插件设置页的「项目开关」中启用该项目后再使用）', exitCode: 1 })
        }
        const action = typeof args?.action === 'string' ? args.action.trim() : ''
        if (!ACTIONS.includes(action)) {
          return JSON.stringify({ ok: false, error: `未知 action '${action}'（可用：${ACTIONS.join(' | ')}）`, exitCode: 2 })
        }
        const names = typeof args?.repos === 'string'
          ? args.repos.split(',').map((s) => s.trim()).filter(Boolean)
          : []
        const sessionCwdValue = sessionCwd(ctx, session)
        const result = runAction(action, {
          root: typeof args?.root === 'string' && args.root.trim() ? args.root.trim() : undefined,
          cwd: sessionCwdValue || process.cwd(),
          env: process.env,
          jsonMode: true,
          apply: args?.apply === true,
          dryRun: args?.dryRun === true,
          noFetch: args?.noFetch === true,
          msg: args?.msg,
          dest: args?.dest,
          names: action === 'copy' ? names.slice(0, 1) : names,
        })
        return JSON.stringify(result.data)
      } catch (err) {
        return JSON.stringify({ ok: false, error: String(err?.message ?? err) })
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
  })
}

export function apply(ctx, config = {}) {
  const warn = (message) => localWarn(ctx, message)
  const getConfig = () => config
  /** @type {WeakMap<object, { nestedCommit: boolean, remindedKeys: Set<string> }>} */
  const state = new WeakMap()
  const stateFor = (session) => {
    let current = state.get(session)
    if (!current) {
      current = { nestedCommit: false, remindedKeys: new Set() }
      state.set(session, current)
    }
    return current
  }

  // --- tools: exposed per Agent only for enabled projects (default: nobody) ---------------
  let invalidateSkills = null
  let resync = () => {}

  ctx.inject(['tools'], (toolCtx) => {
    let registry = null
    try {
      registry = new AgentToolRegistry()
    } catch (err) {
      warn(`agent tool registry unavailable: ${String(err?.message ?? err)}`)
      return
    }
    let tool = null
    try {
      tool = makeTool(ctx, getConfig)
      toolCtx.effect(() => registry.register(tool), 'dsh-repo-guard: tool')
      toolCtx.tools.include(registry)
    } catch (err) {
      warn(`tool setup failed: ${String(err?.message ?? err)}`)
    }

    const enabledAgents = () => {
      const agents = []
      try {
        const list = typeof toolCtx.agents?.list === 'function' ? toolCtx.agents.list() : []
        for (const agent of list ?? []) agents.push(agent)
      } catch (err) {
        warn(`agent list failed: ${String(err?.message ?? err)}`)
      }
      return agents
    }
    const syncAgent = (agent) => {
      try {
        const session = agent?.session
        if (!session) return
        const visible = sessionEnabled(toolCtx, session, config)
        registry.set(agent, visible ? ['repo_guard'] : [])
      } catch (err) {
        warn(`agent sync failed: ${String(err?.message ?? err)}`)
      }
    }
    resync = () => {
      for (const agent of enabledAgents()) syncAgent(agent)
      try { invalidateSkills?.() } catch (err) { warn(`skill invalidate failed: ${String(err?.message ?? err)}`) }
    }

    toolCtx.on('agent/created', async ({ agent } = {}) => { syncAgent(agent) })
    toolCtx.on('session/event', (session, event) => {
      try {
        if (event?.type !== 'workspace-root/change') return
        const agent = toolCtx.agents?.get?.(session?.id)
        if (agent) syncAgent(agent)
        else resync()
      } catch (err) {
        warn(`session event sync failed: ${String(err?.message ?? err)}`)
      }
    })
    resync()

    toolCtx.on('tools/pre-execute', async (exec, next) => {
      try {
        const session = exec?.agent?.session
        if (session && !isSubagentSession(session)) {
          if (!sessionEnabled(toolCtx, session, config)) return next()
          const blocked = checkExtWrite(session, exec, sessionCwd(toolCtx, session))
          if (blocked) return { kind: 'deny', reason: blocked.reason, info: { name: 'RepoGuard', code: blocked.code } }
        }
        return next()
      } catch (err) {
        warn(`pre-execute failed: ${String(err?.message ?? err)}`)
        return next()
      }
    }, { prepend: true })
  })

  // --- skill: a provider that only lists the skill for enabled project cwds ---------------
  try {
    const content = readFileSync(SKILL_FILE, 'utf8')
    const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
    if (body) {
      const invocation = { modelInvocable: true, userInvocable: true }
      const provider = {
        name,
        async list(options) {
          const cwd = options?.cwd
          if (!isProjectEnabled(cwd, getConfig()?.enabledProjects)) return []
          return [{
            name: SKILL_NAME,
            description: SKILL_DESCRIPTION,
            invocation,
            source: 'bundled',
            provider: name,
            rank: SKILL_RANK,
            locator: { name: SKILL_NAME },
          }]
        },
        async get(candidate, options) {
          if (candidate?.name !== SKILL_NAME) return undefined
          if (!isProjectEnabled(options?.cwd, getConfig()?.enabledProjects)) return undefined
          return {
            path: SKILL_FILE,
            name: SKILL_NAME,
            description: SKILL_DESCRIPTION,
            invocation,
            source: 'bundled',
            provider: name,
            rank: SKILL_RANK,
            locator: { name: SKILL_NAME },
            content: body,
          }
        },
      }
      ctx.inject(['skills'], (skillCtx) => {
        try {
          skillCtx.effect(() => skillCtx.skills.registerProvider((control) => {
            invalidateSkills = () => { try { control.invalidate() } catch {} }
            return provider
          }), 'dsh-repo-guard: embedded skill')
        } catch (err) {
          warn(`skill register failed: ${String(err?.message ?? err)}`)
        }
      })
    }
  } catch (err) {
    warn(`skill register failed: ${String(err?.message ?? err)}`)
  }

  // A volatile config write swaps the live enabledProjects ref; resync every Agent and catalog.
  ctx.on('loader/volatile-update', () => {
    try { resync() } catch (err) { warn(`config resync failed: ${String(err?.message ?? err)}`) }
  })

  ctx.on('tools/result', (exec) => {
    try {
      const session = exec?.agent?.session
      if (!session || isSubagentSession(session)) return
      if (!sessionEnabled(ctx, session, config)) return
      // A mutating repo_guard call (snapshot/pin/update/prune with apply, or lock/unlock/copy) changes
      // the repo state; allow the reminder to fire again for a later nested commit with the same pending list.
      // Read-only calls (status, snapshot --check, dry-run) must not reset the reminder key.
      if (String(exec?.name ?? '') === 'repo_guard') {
        const a = exec?.arguments ?? {}
        const mutating = (['snapshot', 'pin', 'update', 'prune'].includes(a.action) && a.apply === true && a.dryRun !== true)
          || (['lock', 'unlock', 'copy'].includes(a.action) && a.dryRun !== true)
        if (mutating) stateFor(session).remindedKeys.clear()
      }
      if (!SHELL_TOOL_NAMES.has(String(exec?.name ?? ''))) return
      if (isGitCommitCommand(extractCommand(exec))) stateFor(session).nestedCommit = true
    } catch (err) {
      warn(`tools/result failed: ${String(err?.message ?? err)}`)
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
    try {
      const session = agent?.session
      if (!session || isSubagentSession(session)) return
      const current = stateFor(session)
      if (!current.nestedCommit) return
      if (!sessionEnabled(ctx, session, config)) { current.nestedCommit = false; return }
      const cwd = sessionCwd(ctx, session)
      if (typeof cwd !== 'string' || !cwd) { current.nestedCommit = false; return }
      let pendingInfo = null
      try {
        pendingInfo = findPendingNested(cwd)
      } catch (err) {
        warn(`snapshot check failed: ${String(err?.message ?? err)}`)
        current.nestedCommit = false
        return
      }
      if (!pendingInfo) { current.nestedCommit = false; return }
      const key = `${pendingInfo.root}|${pendingInfo.pending.join(',')}`
      if (current.remindedKeys.has(key)) { current.nestedCommit = false; return }
      try {
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: reminderText(pendingInfo) }],
          source: { kind: 'repo-guard' },
        }))
        current.remindedKeys.add(key)
        current.nestedCommit = false
      } catch (err) {
        warn(`steer failed: ${String(err?.message ?? err)}`)
      }
    } catch (err) {
      warn(`turn-stopping failed: ${String(err?.message ?? err)}`)
    }
  })
}
