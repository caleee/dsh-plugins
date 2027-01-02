/**
 * @caleee/dsh-llm-wiki — DSH wiring for llm-wiki knowledge governance.
 *
 * Registers:
 *   - read-only tool `llm_wiki`: lint / drift (gated per project by `enabledProjects`)
 *   - bundled skill `llm-wiki` (rank 0, source bundled; knowledge guidance is always available)
 *
 * The tool never writes files, never builds sites and never invokes Python. The project switch
 * is `enabledProjects` (default empty = all projects silent). A configured directory enables
 * the tool for a session when its working directory is that directory or below it.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import {
  createGitRunner, formatDrift, formatLint, isPathWithin, isProjectEnabled, loadWikiConfig,
  normalizeEnabledProjects, resolveWikiRoot, runDrift, runLint,
} from './lib.js'

export const name = 'dsh-llm-wiki'

export const Config = Schema.object({
  enabledProjects: Schema.array(Schema.string())
    .default([])
    .description('启用 llm-wiki 只读工具的目录（绝对路径；目录本身及其子目录都算已启用）。默认空 = 所有项目静默（工具不暴露）。可在插件设置页勾选工作区。')
    .volatile(),
})

const HERE = dirname(fileURLToPath(import.meta.url))
export const SKILL_FILE = join(HERE, 'skill', 'SKILL.md')
export const SKILL_NAME = 'llm-wiki'
export const SKILL_DESCRIPTION = '知识库体系与知识治理工具链 — 三层模型（源/编译/出口）· 目录预算四理念 · 落库分流 · 目录预算与断链体检 · 标记密度 · 漂移检测 · 出口清洗；站点构建/导航由 brain site（VitePress）负责'
export const SKILL_RANK = 0

const TOOL_NAMES = ['llm_wiki']

function localWarn(ctx, message) {
  const text = `llm-wiki: ${message}`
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
  return normalizeEnabledProjects(getConfig?.()?.enabledProjects)
}

function sessionEnabled(ctx, session, getConfig) {
  const cwd = sessionCwd(ctx, session)
  return cwd ? isProjectEnabled(cwd, enabledProjectsOf(getConfig)) : false
}

function canonicalPath(value) {
  const abs = resolve(value)
  try { return realpathSync(abs) } catch { return abs }
}

function json(value) {
  return JSON.stringify(value)
}

function skillBody() {
  const content = readFileSync(SKILL_FILE, 'utf8')
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
}

function makeLlmWikiTool(ctx, getConfig, gitRunner) {
  return defineTool({
    name: 'llm_wiki',
    description: '只读的 llm-wiki 知识治理工具：lint=按 .llm-wiki.toml 检查 P1 目录预算、断链、可选孤儿页与可选语义标记密度；drift=比较 [[drift.watch]] 中上游仓与本地分析篇的 git 提交时间。只读，不写文件、不做站点/导航构建、不调用 Python CLI；须先在插件设置页启用当前项目（enabledProjects）。站点构建/导航请用 brain site（VitePress）。',
    parameters: {
      action: { type: 'string', required: true, description: 'lint | drift' },
      semantic: { type: 'boolean', description: 'lint：同时检查待确认/过期标记密度（默认取配置 lint.semantic，通常 false）' },
      orphans: { type: 'boolean', description: 'lint：同时检查孤儿页（无页面链接；默认取配置 lint.orphans，通常 false）' },
      maxChildren: { type: 'number', description: 'lint：覆盖配置 lint.max_children 的 P1 目录预算' },
    },
    host: 'independent',
    async execute(args, exec) {
      try {
        const session = exec?.agent?.session
        const cwd = sessionCwd(ctx, session) || process.cwd()
        const projects = enabledProjectsOf(getConfig)
        if (!isProjectEnabled(cwd, projects)) {
          return json({ ok: false, error: 'llm-wiki 未在当前项目启用（请在插件设置页勾选该项目后重试）' })
        }
        const action = typeof args?.action === 'string' ? args.action.trim() : ''
        if (!['lint', 'drift'].includes(action)) {
          return json({ ok: false, error: `未知 action '${action}'（可用：lint | drift）` })
        }
        const root = canonicalPath(resolveWikiRoot(cwd))
        const loaded = loadWikiConfig(root)
        if (loaded.parseError) {
          return json({ ok: false, action, root, error: `解析 .llm-wiki.toml 失败：${loaded.parseError}` })
        }
        if (action === 'lint') {
          const result = runLint({
            root,
            config: loaded.config,
            semantic: args?.semantic === true,
            orphans: args?.orphans === true,
            maxChildren: finiteNumber(args?.maxChildren),
          })
          return json({ ok: result.ok, action, root, report: formatLint(result), ...result })
        }
        const result = runDrift({ root, watches: loaded.watches, runner: gitRunner })
        return json({ ok: result.ok, action, root, report: formatDrift(result), ...result })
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

/** JSON schema only treats finite numbers as valid `number` values; ignore other junk. */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function apply(ctx, config = {}, options = {}) {
  const getConfig = () => config
  const runner = options.gitRunner ?? createGitRunner()
  const warn = (message) => localWarn(ctx, message)

  ctx.inject(['tools'], (toolCtx) => {
    let registry = null
    try {
      registry = new AgentToolRegistry()
    } catch (err) {
      warn(`agent tool registry unavailable: ${String(err?.message ?? err)}`)
      return
    }
    try {
      const tool = makeLlmWikiTool(ctx, getConfig, runner)
      toolCtx.effect(() => registry.register(tool), 'dsh-llm-wiki: llm_wiki tool')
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
        registry.set(agent, sessionEnabled(toolCtx, session, getConfig) ? TOOL_NAMES : [])
      } catch (err) {
        warn(`agent sync failed: ${String(err?.message ?? err)}`)
      }
    }
    const resync = () => { for (const agent of enabledAgents()) syncAgent(agent) }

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

    try {
      ctx.on('loader/volatile-update', () => {
        try { resync() } catch (err) { warn(`config resync failed: ${String(err?.message ?? err)}`) }
      })
    } catch {}
  })

  // Bundled skill: knowledge guidance is always available (the read-only tool is gated above).
  try {
    const body = skillBody()
    if (body) {
      const invocation = { modelInvocable: true, userInvocable: true }
      const provider = {
        name,
        async list() {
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
        async get(candidate) {
          if (candidate?.name !== SKILL_NAME) return undefined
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
          skillCtx.effect(() => skillCtx.skills.registerProvider(() => provider), 'dsh-llm-wiki: embedded skill')
        } catch (err) {
          warn(`skill register failed: ${String(err?.message ?? err)}`)
        }
      })
    }
  } catch (err) {
    warn(`skill register failed: ${String(err?.message ?? err)}`)
  }
}
