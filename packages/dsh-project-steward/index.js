/**
 * @caleee/dsh-project-steward — DSH wiring for project filesystem stewardship.
 *
 * Registers:
 *   - tool `project_steward`: inspect / check / plan / apply / recipe / record_scaffold / set_git_policy
 *   - tool `project_plan`: list / next / create / set_status / append_log
 *   - bundled skill `project-steward` (gated by the same enabled projects as the tools)
 *   - `agent/created` resume context injection for the latest unfinished plan (main sessions only)
 *
 * Project switch: `enabledProjects` (default empty = silent). Tools and skill are exposed per
 * Agent only for enabled projects; writes never happen without explicit confirmation for
 * `project_steward action="apply"`.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import {
  appendPlanLog, applyStewardPlan, buildApplyPlan, buildResumeContext, checkProject, createGitRunner,
  createPlan, detectGitReconcile, effectiveManifest, executeGitReconcile, formatApplyPlan, formatCheck,
  formatGitReconcile, formatInspect, getRecipe, inspectProject, isPathWithin, isProjectEnabled,
  latestActivePlan, listPlans, listRecipes, normalizeEnabledProjects, recordScaffold, resolveProjectRoot,
  saveManifest, updatePlanStatus, validateScaffoldRecord, withGitPolicy,
} from './lib.js'

export const name = 'dsh-project-steward'

export const Config = Schema.object({
  enabledProjects: Schema.array(Schema.string())
    .default([])
    .description('启用 Project Steward 的项目目录（绝对路径；目录内的子目录也算同一项目）。默认空 = 所有项目静默（工具/技能不暴露、不注入续作上下文）。可在插件设置页勾选工作区。')
    .volatile(),
})

const HERE = dirname(fileURLToPath(import.meta.url))
export const SKILL_FILE = join(HERE, 'skill', 'SKILL.md')
export const SKILL_NAME = 'project-steward'
export const SKILL_DESCRIPTION = 'DSH 专属工程文件系统管家：治理非代码项目文件（AGENTS.md、README、关键目录文档、.agents/plans、.gitignore 受管区块与 Git 可见性策略），按官方脚手架/官方文档指引初始化语言栈并记录核验；支持计划索引/续作与安全 apply。'
export const SKILL_RANK = 0

const TOOL_NAMES = ['project_steward', 'project_plan']
const STEWARD_ACTIONS = ['inspect', 'check', 'plan', 'apply', 'recipe', 'record_scaffold', 'set_git_policy', 'reconcile_git']
const PLAN_ACTIONS = ['list', 'next', 'create', 'set_status', 'append_log']

function localWarn(ctx, message) {
  const text = `project-steward: ${message}`
  try {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(text)
    else console.warn(text)
  } catch {}
}

export function isSubagentSession(session) {
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}

export function sessionCwd(ctx, session) {
  try {
    const wd = ctx?.get?.('workingDirectory')
    const value = wd?.get?.(session)
    if (typeof value === 'string' && value) return value
  } catch {}
  const cwd = session?.header?.cwd ?? session?.cwd
  return typeof cwd === 'string' && cwd ? cwd : null
}

function enabledProjectsOf(getConfig) {
  const config = getConfig?.() ?? {}
  return normalizeEnabledProjects(config.enabledProjects)
}

function sessionEnabled(ctx, session, getConfig) {
  const cwd = sessionCwd(ctx, session)
  return cwd ? isProjectEnabled(cwd, enabledProjectsOf(getConfig)) : false
}

function canonicalPath(value) {
  const abs = resolve(value)
  try { return realpathSync(abs) } catch { return abs }
}

function projectEnabledForRoot(target, projects) {
  if (isProjectEnabled(target, projects)) return true
  return isProjectEnabled(canonicalPath(target), projects.map(canonicalPath))
}

function json(value) {
  return JSON.stringify(value)
}

function skillBody() {
  const content = readFileSync(SKILL_FILE, 'utf8')
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
}

/**
 * Determine the project root for a tool call: explicit `root` (cwd or its ancestor/descendant,
 * and inside an enabled project), else the git top-level when it is enabled, else the longest
 * enabled project entry containing cwd, else cwd.
 */
export async function resolveStewardRoot(cwd, rawEnabledProjects, runner, rootArg) {
  const projects = normalizeEnabledProjects(rawEnabledProjects)
  if (typeof rootArg === 'string' && rootArg.trim()) {
    const target = resolve(cwd, rootArg.trim())
    if (!isPathWithin(target, cwd) && !isPathWithin(cwd, target)) {
      throw new Error(`root 必须是当前工作目录或其祖先/子目录：${rootArg}`)
    }
    if (!projectEnabledForRoot(target, projects)) {
      throw new Error(`root 必须位于已启用的项目内：${rootArg}`)
    }
    return target
  }
  const gitRoot = await resolveProjectRoot(cwd, runner)
  if (gitRoot && projectEnabledForRoot(gitRoot, projects)) return gitRoot
  const bases = projects
    .map((entry) => resolve(entry))
    .filter((entry) => isPathWithin(entry, cwd))
    .sort((a, b) => b.length - a.length)
  return bases[0] ?? cwd
}

function formatScaffoldResult(record) {
  return `已记录官方脚手架：stack=${record.stack} root=${record.root} tool=${record.tool} command=${record.command} docs=${record.docs}`
}

function makeProjectStewardTool(ctx, getConfig, runner) {
  return defineTool({
    name: 'project_steward',
    description: '工程文件系统管家（Project Steward）：inspect=盘点项目治理文件/关键目录/Git 状态/语言栈；check=检查缺失文档、缺失官方脚手架记录与 Git 策略冲突；plan=预览将要创建/更新的文件（只读）；apply=真正应用（必须 confirm=true，只创建缺失文件，不覆盖已有内容，更新 .agents/steward.json 与 .gitignore 受管区块）；recipe=查看官方脚手架/官方文档指引（不执行）；record_scaffold=记录本次按官方指引完成的脚手架；set_git_policy=修改项目内某类 agent 文件的 Git 纳入策略（之后需 apply 同步 .gitignore）；reconcile_git=检测当前 tracked/untracked 情况并预览待处理的 Git 索引操作，执行必须 confirm=true 且带预览返回的 token，且必须先得到用户明确同意（只执行 git rm --cached / git add，不提交、不推送）。apply 变更 .gitignore 后会把待确认操作放在 gitReconcile 中返回，不会自动处理。只管非代码治理层，不生成 LICENSE 法律文本，不执行脚手架。',
    parameters: {
      action: { type: 'string', required: true, description: 'inspect | check | plan | apply | recipe | record_scaffold | set_git_policy | reconcile_git' },
      confirm: { type: 'boolean', description: 'apply / reconcile_git 真正写入时必须为 true；reconcile_git 执行前必须先向用户展示检测出的操作清单并取得明确同意' },
      token: { type: 'string', description: 'reconcile_git 执行时必填：上一次预览/apply 返回的 gitReconcile.token；缺失或与当前检测不一致会被拒绝' },
      root: { type: 'string', description: '项目根（缺省按 cwd 向上找 git root / 已启用项目目录）；一般不需要传' },
      stack: { type: 'string', description: 'recipe 查询的语言栈（node/python/go/rust）；缺省列出全部；record_scaffold 时必填' },
      tool: { type: 'string', description: 'record_scaffold：实际使用的官方脚手架/工具名' },
      command: { type: 'string', description: 'record_scaffold：实际执行的脚手架命令（只记录，不执行）' },
      docs: { type: 'string', description: 'record_scaffold：官方文档 URL（http/https）' },
      version: { type: 'string', description: 'apply：可创建 VERSION 文件；record_scaffold：工具/脚手架版本（可选）' },
      notes: { type: 'string', description: 'record_scaffold：补充说明（可选）' },
      targetRoot: { type: 'string', description: 'record_scaffold：该脚手架所在的项目内相对目录（默认 "."）' },
      key: { type: 'string', description: 'set_git_policy：rootAgents | nestedAgents | plans | skills | knowledge | state' },
      value: { type: 'string', description: 'set_git_policy：local | track' },
    },
    host: 'independent',
    async execute(args, exec) {
      try {
        const session = exec?.agent?.session
        const cwd = sessionCwd(ctx, session) || process.cwd()
        const enabled = enabledProjectsOf(getConfig)
        if (!isProjectEnabled(cwd, enabled)) {
          return json({ ok: false, error: 'Project Steward 未在当前项目启用（请在插件设置页勾选该项目后重试）' })
        }
        const action = typeof args?.action === 'string' ? args.action.trim() : ''
        if (!STEWARD_ACTIONS.includes(action)) {
          return json({ ok: false, error: `未知 action '${action}'（可用：${STEWARD_ACTIONS.join(' | ')}）` })
        }
        if (action === 'recipe') {
          const stack = typeof args?.stack === 'string' ? args.stack.trim() : ''
          if (stack) {
            const recipe = getRecipe(stack)
            if (!recipe) return json({ ok: false, error: `未知语言栈 '${stack}'（可用：${listRecipes().map((r) => r.stack).join(' / ')}）` })
            return json({ ok: true, action, recipe })
          }
          return json({ ok: true, action, recipes: listRecipes() })
        }
        const root = await resolveStewardRoot(cwd, enabled, runner, args?.root)
        const manifest = await effectiveManifest(root, runner)
        if (action === 'inspect') {
          const inspect = await inspectProject(root, manifest, runner)
          return json({ ok: true, action, report: formatInspect(inspect), inspect })
        }
        if (action === 'check') {
          const report = await checkProject(root, manifest, runner)
          return json({ ok: report.ok, action, report: formatCheck(report), issues: report.issues, inspect: report.inspect })
        }
        if (action === 'plan') {
          const plan = buildApplyPlan(root, manifest, { version: args?.version })
          return json({
            ok: true, action, report: formatApplyPlan(plan),
            operations: plan.operations.map((op) => ({ rel: op.rel, kind: op.kind })),
            keyDirs: plan.manifest.keyDirs, gitPolicy: plan.manifest.gitPolicy,
          })
        }
        if (action === 'apply') {
          if (args?.confirm !== true) {
            return json({ ok: false, error: 'apply 需要显式 confirm=true；可先用 action="plan" 预览。' })
          }
          const result = applyStewardPlan(root, manifest, { version: args?.version })
          const gitReconcile = await detectGitReconcile(root, result.manifest, runner)
          const baseReport = `已应用 Project Steward：新建 ${result.created.length} 项，更新 ${result.changed.length} 项。\n新建：${result.created.length ? result.created.join('、') : '（无）'}\n更新：${result.changed.length ? result.changed.join('、') : '（无）'}`
          const report = gitReconcile.actions.length
            ? `${baseReport}\n\n${formatGitReconcile(gitReconcile)}`
            : baseReport
          return json({
            ok: true, action, root,
            report,
            created: result.created, changed: result.changed, gitPolicy: result.manifest.gitPolicy,
            keyDirs: result.manifest.keyDirs, gitReconcile,
          })
        }
        if (action === 'record_scaffold') {
          const input = {
            stack: args?.stack,
            tool: args?.tool,
            command: args?.command,
            docs: args?.docs,
            version: args?.version,
            notes: args?.notes,
            root: args?.targetRoot ?? args?.scaffoldRoot ?? '.',
          }
          const checked = validateScaffoldRecord(input)
          if (!checked.ok) return json({ ok: false, error: checked.errors.join('；') })
          const next = recordScaffold(manifest, input)
          saveManifest(root, next)
          const record = next.scaffolds.find((item) => item.stack === checked.record.stack && item.root === checked.record.root)
          return json({ ok: true, action, report: formatScaffoldResult(record), record, scaffolds: next.scaffolds })
        }
        if (action === 'set_git_policy') {
          const key = typeof args?.key === 'string' ? args.key.trim() : ''
          const value = typeof args?.value === 'string' ? args.value.trim() : ''
          if (!key || !value) return json({ ok: false, error: 'set_git_policy 需要 key 与 value（local|track）' })
          const next = withGitPolicy(manifest, key, value)
          saveManifest(root, next)
          return json({
            ok: true, action, gitPolicy: next.gitPolicy,
            report: `已更新 gitPolicy.${key}=${value}（写入 .agents/steward.json）。执行 action="apply" confirm=true 可同步 .gitignore 受管区块；apply 后会检测当前 Git 跟踪状态，若需要 git add / git rm --cached 调整索引，会在 gitReconcile 中列出并等待用户确认，不会自动执行。`,
          })
        }
        if (action === 'reconcile_git') {
          const current = await detectGitReconcile(root, manifest, runner)
          if (!current.available) {
            return json({
              ok: true, action, available: false, preview: args?.confirm !== true,
              executed: [], actions: [], token: null, gitReconcile: current, report: formatGitReconcile(current),
            })
          }
          if (args?.confirm !== true) {
            return json({
              ok: true, action, available: true, preview: true,
              executed: [], actions: current.actions, token: current.token, gitReconcile: current,
              report: formatGitReconcile(current),
            })
          }
          if (current.actions.length === 0) {
            return json({
              ok: true, action, available: true, executed: [], actions: [], token: null,
              gitReconcile: current, report: formatGitReconcile(current),
            })
          }
          const token = typeof args?.token === 'string' ? args.token.trim() : ''
          const result = await executeGitReconcile(root, manifest, runner, { token })
          const remaining = result.remaining ?? current
          if (!result.ok) {
            return json({
              ok: false, action, error: result.error, executed: result.executed ?? [],
              actions: remaining.actions ?? [], token: remaining.token ?? null,
              gitReconcile: remaining, report: formatGitReconcile(remaining),
            })
          }
          const summary = `已按用户确认执行 ${result.executed.length} 组 Git 索引处理：${result.executed.map((item) => `${item.op === 'untrack' ? '取消跟踪' : '纳入 Git'} ${item.class}（${item.paths.join('、')}）`).join('；')}。未提交、未推送。`
          const remainingReport = remaining.actions?.length ? `\n\n${formatGitReconcile(remaining)}` : ''
          return json({
            ok: true, action, available: remaining.available !== false,
            executed: result.executed ?? [], actions: remaining.actions ?? [], token: remaining.token ?? null,
            gitReconcile: remaining, report: `${summary}${remainingReport}`,
          })
        }
        return json({ ok: false, error: `未处理的 action '${action}'` })
      } catch (err) {
        return json({ ok: false, error: String(err?.message ?? err) })
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
  })
}

function makeProjectPlanTool(ctx, getConfig, runner) {
  return defineTool({
    name: 'project_plan',
    description: '管理项目 .agents/plans/ 持久化计划（吸收 plan-persist 精华，DSH 专用）：list=列出索引与文件；next=返回最新未完成计划的路径/状态/内容供续作；create=新建编号计划（title 必填，默认 进行中，扁平 NN-slug.md，可传 business 建子目录）；set_status=更新计划与索引状态（已归档/已废弃会移入 archived/）；append_log=向「## 执行记录」追加一条带日期的记录。计划文件是事实源；不会自动执行计划或提交。',
    parameters: {
      action: { type: 'string', required: true, description: 'list | next | create | set_status | append_log' },
      root: { type: 'string', description: '项目根（缺省按 cwd 解析）' },
      title: { type: 'string', description: 'create：计划标题' },
      business: { type: 'string', description: 'create：可选业务子目录（项目内相对路径）' },
      slug: { type: 'string', description: 'create：文件名 slug（缺省由标题生成）' },
      content: { type: 'string', description: 'create：自定义 Markdown 内容（缺省生成模板）' },
      status: { type: 'string', description: 'create/set_status：待办 | 进行中 | 已完成 | 已归档 | 已废弃' },
      path: { type: 'string', description: 'set_status/append_log：计划文件路径（项目相对或相对 .agents/plans）' },
      line: { type: 'string', description: 'append_log：记录内容' },
    },
    host: 'independent',
    async execute(args, exec) {
      try {
        const session = exec?.agent?.session
        const cwd = sessionCwd(ctx, session) || process.cwd()
        const enabled = enabledProjectsOf(getConfig)
        if (!isProjectEnabled(cwd, enabled)) {
          return json({ ok: false, error: 'Project Steward 未在当前项目启用（请在插件设置页勾选该项目后重试）' })
        }
        const action = typeof args?.action === 'string' ? args.action.trim() : ''
        if (!PLAN_ACTIONS.includes(action)) {
          return json({ ok: false, error: `未知 action '${action}'（可用：${PLAN_ACTIONS.join(' | ')}）` })
        }
        const root = await resolveStewardRoot(cwd, enabled, runner, args?.root)
        if (action === 'list') {
          const listed = listPlans(root)
          return json({ ok: true, action, sections: listed.sections, entries: listed.entries })
        }
        if (action === 'next') {
          const plan = latestActivePlan(root)
          if (!plan) return json({ ok: true, action, plan: null, report: '暂无未完成计划。' })
          let content = readFileSync(join(root, plan.path), 'utf8')
          if (content.length > 12000) content = `${content.slice(0, 12000)}\n\n…（已截断，完整内容请读取 ${plan.path}）`
          return json({ ok: true, action, plan: { path: plan.path, status: plan.status, title: plan.title }, content })
        }
        if (action === 'create') {
          const created = createPlan(root, { title: args?.title, business: args?.business, slug: args?.slug, content: args?.content, status: args?.status })
          return json({ ok: true, action, ...created })
        }
        if (action === 'set_status') {
          const updated = updatePlanStatus(root, { path: args?.path, status: args?.status })
          return json({ ok: true, action, ...updated })
        }
        if (action === 'append_log') {
          const appended = appendPlanLog(root, { path: args?.path, line: args?.line })
          return json({ ok: true, action, ...appended })
        }
        return json({ ok: false, error: `未处理的 action '${action}'` })
      } catch (err) {
        return json({ ok: false, error: String(err?.message ?? err) })
      }
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
  })
}

async function maybeInjectResume(ctx, agent, getConfig, runner) {
  const session = agent?.session
  if (!session || isSubagentSession(session)) return
  const cwd = sessionCwd(ctx, session)
  const enabled = enabledProjectsOf(getConfig)
  if (!cwd || !isProjectEnabled(cwd, enabled)) return
  try {
    const root = await resolveStewardRoot(cwd, enabled, runner)
    const text = buildResumeContext(root, { cwd })
    if (!text) return
    if (typeof agent.inject !== 'function') return
    agent.inject(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'project-steward' },
    }))
  } catch (err) {
    localWarn(ctx, `resume inject failed: ${String(err?.message ?? err)}`)
  }
}

export function apply(ctx, config = {}, options = {}) {
  const getConfig = () => config
  const runner = options.gitRunner ?? createGitRunner()
  const warn = (message) => localWarn(ctx, message)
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
    try {
      const stewardTool = makeProjectStewardTool(ctx, getConfig, runner)
      const planTool = makeProjectPlanTool(ctx, getConfig, runner)
      toolCtx.effect(() => registry.register(stewardTool), 'dsh-project-steward: project_steward tool')
      toolCtx.effect(() => registry.register(planTool), 'dsh-project-steward: project_plan tool')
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
        const visible = sessionEnabled(toolCtx, session, getConfig)
        registry.set(agent, visible ? TOOL_NAMES : [])
      } catch (err) {
        warn(`agent sync failed: ${String(err?.message ?? err)}`)
      }
    }
    resync = () => {
      for (const agent of enabledAgents()) syncAgent(agent)
      try { invalidateSkills?.() } catch (err) { warn(`skill invalidate failed: ${String(err?.message ?? err)}`) }
    }

    toolCtx.on('agent/created', async ({ agent } = {}) => {
      syncAgent(agent)
      await maybeInjectResume(ctx, agent, getConfig, runner)
    })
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
  })

  // Bundled skill: gated by the same project switch as the tools.
  try {
    const body = skillBody()
    if (body) {
      const invocation = { modelInvocable: true, userInvocable: true }
      const provider = {
        name,
        async list(listOptions) {
          const cwd = listOptions?.cwd
          if (!isProjectEnabled(cwd, enabledProjectsOf(getConfig))) return []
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
        async get(candidate, getOptions) {
          if (candidate?.name !== SKILL_NAME) return undefined
          if (!isProjectEnabled(getOptions?.cwd, enabledProjectsOf(getConfig))) return undefined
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
          }), 'dsh-project-steward: embedded skill')
        } catch (err) {
          warn(`skill register failed: ${String(err?.message ?? err)}`)
        }
      })
    }
  } catch (err) {
    warn(`skill register failed: ${String(err?.message ?? err)}`)
  }

  ctx.on?.('loader/volatile-update', () => {
    try { resync() } catch (err) { warn(`config resync failed: ${String(err?.message ?? err)}`) }
  })
}
