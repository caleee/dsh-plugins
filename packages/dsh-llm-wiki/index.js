/**
 * @caleee/dsh-llm-wiki — DSH wiring for llm-wiki knowledge governance.
 *
 * Registers:
 *   - tool `llm_wiki`: lint / drift / clean / move / export (gated per project by `enabledProjects`)
 *   - bundled skill `llm-wiki` (rank 0, source bundled; knowledge guidance is always available)
 *
 * Writes are preview-first (`apply` defaults to false) and limited to `clean` / `move` / `export`.
 * The tool never builds sites, never invokes Python and never calls external CLIs beyond git
 * (used only by drift and optional `git mv`). The project switch is `enabledProjects` (default
 * empty = all projects silent). A configured directory enables the tool for a session when its
 * working directory is that directory or below it.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import {
  createGitRunner, formatClean, formatDrift, formatExport, formatLint, formatMove, isPathWithin,
  isProjectEnabled, loadWikiConfig, normalizeEnabledProjects, resolveWikiRoot, runClean, runDrift,
  runExport, runLint, runMove,
} from './lib.js'

export const name = 'dsh-llm-wiki'

export const Config = Schema.object({
  enabledProjects: Schema.array(Schema.string())
    .default([])
    .description('启用 llm-wiki 工具的目录（绝对路径；目录本身及其子目录都算已启用）。默认空 = 所有项目静默（工具不暴露）。可在插件设置页勾选工作区。')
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
    description: 'llm-wiki 知识治理工具：lint=按 .llm-wiki.toml 检查 P1 目录预算、断链、可选孤儿页与可选语义标记密度；drift=比较 [[drift.watch]] 中上游仓与本地分析篇的 git 提交时间；clean=出口层清洗（预览规则命中，apply=true 才写盘）；move=移动稿件并重算相对链接（预览，apply=true 才移动）；export=生成 llms.txt（预览，apply=true 才写盘）。clean/move/export 默认只预览；必须在用户审阅预览并明确同意后才传 apply=true。所有写操作限制在项目根内；不构建站点/导航（用 brain site）、不调 Python/外部 CLI（仅 git 可用于 drift 与 git mv）。须先在插件设置页启用当前项目（enabledProjects）。',
    parameters: {
      action: { type: 'string', required: true, description: 'lint | drift | clean | move | export' },
      semantic: { type: 'boolean', description: 'lint：同时检查待确认/过期标记密度（默认取配置 lint.semantic，通常 false）' },
      orphans: { type: 'boolean', description: 'lint：同时检查孤儿页（无页面链接；默认取配置 lint.orphans，通常 false）' },
      maxChildren: { type: 'number', description: 'lint：覆盖配置 lint.max_children 的 P1 目录预算' },
      dir: { type: 'string', description: 'clean：待清洗目录（相对项目根，必须在项目根内）' },
      rules: { type: 'string', description: 'clean：规则 JSON（可选；默认取 .llm-wiki.toml clean.rules 或 docs/delivery/clean-rules.json；必须在项目根内）' },
      profile: { type: 'string', description: 'clean：external（默认，common+external）| internal（仅 common）' },
      apply: { type: 'boolean', description: 'clean/move/export：审阅预览并获用户同意后传 true 才真正写盘；默认 false 仅预览' },
      src: { type: 'string', description: 'move：源文件/目录（相对项目根或知识库根，必须在项目根内）' },
      dst: { type: 'string', description: 'move：目标路径（必须不存在且在项目根内）' },
      noGit: { type: 'boolean', description: 'move：不用 git mv，改用文件系统移动（默认先尝试 git mv）' },
      summary: { type: 'boolean', description: 'export：每条附摘要（frontmatter description 优先，其次首段）' },
      llmsTxt: { type: 'boolean', description: 'export：启用 llms.txt 出口（默认取 export.llms_txt 配置）' },
      out: { type: 'string', description: 'export：输出路径（默认 docs/llms.txt；相对项目根，必须在项目根内）' },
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
        if (!['lint', 'drift', 'clean', 'move', 'export'].includes(action)) {
          return json({ ok: false, error: `未知 action '${action}'（可用：lint | drift | clean | move | export）` })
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
        if (action === 'drift') {
          const result = runDrift({ root, watches: loaded.watches, runner: gitRunner })
          return json({ ok: result.ok, action, root, report: formatDrift(result), ...result })
        }
        if (action === 'clean') {
          const profile = typeof args?.profile === 'string' && args.profile.trim() ? args.profile.trim() : 'external'
          const result = runClean({
            root,
            config: loaded.config,
            dir: args?.dir,
            rulesPath: args?.rules,
            profile,
            apply: args?.apply === true,
          })
          return json({ ok: result.ok, action, root, report: formatClean(result), ...result })
        }
        if (action === 'move') {
          const result = runMove({
            root,
            config: loaded.config,
            src: args?.src,
            dst: args?.dst,
            apply: args?.apply === true,
            noGit: args?.noGit === true,
            gitRunner,
          })
          return json({ ok: result.ok, action, root, report: formatMove(result), ...result })
        }
        const result = runExport({
          root,
          config: loaded.config,
          summary: args?.summary === true,
          out: args?.out,
          llmsTxt: args?.llmsTxt === true,
          apply: args?.apply === true,
        })
        return json({ ok: result.ok, action, root, report: formatExport(result), ...result })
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
