/**
 * @caleee/dsh-knowledge — DSH wiring for the agent-native project knowledge base.
 *
 * Registers 8 `knowledge_*` tools, a bundled `knowledge` skill, and the turn-stopping
 * reminder hook. Tools and the reminder are gated by `enabledProjects`; the bundled skill
 * stays discoverable and explains how to enable a project. All storage/query logic lives
 * in `lib.js` and is shared with the `knowledge` CLI.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import {
  KnowledgeError, captureKnowledge, consolidateKnowledge, exportKnowledge, findExistingKnowledgeRoot,
  embedTexts, getKnowledge, getStatus, historyKnowledge, importDocsKnowledge, initKnowledge, isPathWithin, isProjectEnabled,
  normalizeEmbeddingConfig, normalizeProjectList, purgeKnowledge, reindexKnowledge, searchKnowledge, writeKnowledge,
} from './lib.js'

export const name = 'dsh-knowledge'

export const Config = Schema.object({
  enabledProjects: Schema.array(Schema.string())
    .default([])
    .description('启用知识库的项目目录（绝对路径；目录内子目录同属该项目）。默认空 = 不暴露 knowledge_* 工具与捕获提醒；knowledge skill 仍可发现并说明需先启用项目。')
    .volatile(),
  embeddingBaseUrl: Schema.string()
    .default('')
    .description('embedding 服务的 OpenAI 兼容 base URL（如 http://127.0.0.1:11434/v1）；CLI 用 KNOWLEDGE_EMBEDDING_BASE_URL。')
    .volatile(),
  embeddingApiKey: Schema.string()
    .default('')
    .description('embedding API key（仅存于 profile 配置，不进入项目库/日志、不下发到浏览器；CLI 用 KNOWLEDGE_EMBEDDING_API_KEY）。')
    .volatile()
    .role('secret'),
  embeddingModel: Schema.string()
    .default('')
    .description('embedding 模型 id（如 <embedding-model>；选择当前端点实际启用的模型）。')
    .volatile(),
  embeddingDimensions: Schema.union([Schema.number(), Schema.string()])
    .default('')
    .description('可选：期望向量维度（空=按首次响应探测并 pin；修改后需重建索引）。')
    .volatile(),
})

const HERE = dirname(fileURLToPath(import.meta.url))
export const SKILL_FILE = join(HERE, 'skill', 'SKILL.md')
export const SKILL_NAME = 'knowledge'
export const SKILL_DESCRIPTION = 'DSH 原生项目知识库：用 knowledge_* 工具与 SQLite+FTS5 保存/检索经确认的决策、约束、根因与事实（双时态、来源、语义关系、候选审核）；代码结构/调用链请用 codegraph。'
export const SKILL_RANK = 0
export const REMOTE_NAMESPACE = 'knowledgeBrowser'
export const REMOTE_MARKER = '@deepseek-ai/dsh-typert-protocol/remote-methods'
export const TOOL_NAMES = [
  'knowledge_search', 'knowledge_get', 'knowledge_write', 'knowledge_capture',
  'knowledge_consolidate', 'knowledge_history', 'knowledge_export', 'knowledge_reindex',
]
export const REMINDER_COOLDOWN_MS = 15 * 60 * 1000
const ACTION_TOOL_NAMES = new Set([
  'write', 'edit', 'apply_patch', 'multi_edit', 'notebook_edit', 'create_file', 'delete_file', 'move_file', 'str_replace_editor',
  'bash', 'shell', 'exec', 'run_shell', 'run_command', 'terminal', 'execute_command',
])
const KNOWLEDGE_ACTION_TOOLS = new Set(['knowledge_write', 'knowledge_capture', 'knowledge_consolidate'])

function localWarn(ctx, message) {
  const text = `knowledge: ${message}`
  try {
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(text)
    else console.warn(text)
  } catch {}
}

function configValue(config, key) {
  const raw = config && typeof config === 'object' ? config[key] : undefined
  if (raw && typeof raw === 'object' && typeof raw.get === 'function') {
    try { return raw.get() } catch { return undefined }
  }
  return raw
}

export function enabledProjectsOf(config) {
  return normalizeProjectList(configValue(config, 'enabledProjects'))
}

export function embeddingConfigOf(config) {
  try {
    return normalizeEmbeddingConfig({
      baseUrl: configValue(config, 'embeddingBaseUrl') ?? '',
      apiKey: configValue(config, 'embeddingApiKey') ?? '',
      model: configValue(config, 'embeddingModel') ?? '',
      dimensions: configValue(config, 'embeddingDimensions') ?? '',
    })
  } catch (err) {
    localWarn(null, `embedding config ignored: ${String(err?.message ?? err)}`)
    return null
  }
}

export function isSubagentSession(session) {
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}

export function sessionCwd(ctx, session) {
  try {
    const value = ctx?.get?.('workingDirectory')?.get?.(session)
    if (typeof value === 'string' && value) return value
  } catch {}
  return session?.header?.cwd ?? session?.cwd ?? null
}

function sessionEnabled(ctx, session, getConfig) {
  const cwd = sessionCwd(ctx, session)
  return cwd ? isProjectEnabled(cwd, enabledProjectsOf(getConfig())) : false
}

function findProjectRoot(cwd, projects = []) {
  const base = resolve(cwd)
  // An explicitly enabled project entry defines the project boundary: prefer the
  // most specific covering entry over an existing outer DB or an enclosing .git.
  const explicit = normalizeProjectList(projects)
    .filter((entry) => isPathWithin(entry, base))
    .sort((a, b) => b.length - a.length)
  if (explicit.length) return explicit[0]
  const existing = findExistingKnowledgeRoot(base)
  if (existing) return existing
  let dir = base
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return base
    dir = parent
  }
}

export { findProjectRoot }

function existingProjectRoot(getConfig, cwd) {
  const root = findProjectRoot(cwd, enabledProjectsOf(getConfig()))
  return existsSync(join(root, '.agents', 'knowledge', 'knowledge.db')) ? root : null
}

function skillBody() {
  const content = readFileSync(SKILL_FILE, 'utf8')
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
}

function sourceOfSession(session) {
  const id = typeof session?.id === 'string' ? session.id : ''
  return { kind: 'session', locator: id ? `session:${id}` : 'session:unknown' }
}

function okJson(value) { return JSON.stringify(value) }
function errorJson(err, fallbackCode = 'KNOWLEDGE_ERROR') {
  if (err instanceof KnowledgeError) return okJson({ ok: false, code: err.code, error: err.message })
  return okJson({ ok: false, code: fallbackCode, error: String(err?.message ?? err) })
}

const CONFIG_NOTE = 'knowledge 未在当前项目启用：请在插件设置页勾选该项目。'

async function executeGated(ctx, getConfig, exec, failureCode, fn) {
  try {
    const session = exec?.agent?.session
    const cwd = sessionCwd(ctx, session) || process.cwd()
    if (!isProjectEnabled(cwd, enabledProjectsOf(getConfig()))) return okJson({ ok: false, error: CONFIG_NOTE })
    return await fn({ session, cwd })
  } catch (err) {
    return errorJson(err, failureCode)
  }
}

function baseToolConfig() {
  return {
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : okJson(value) }],
    },
  }
}

// defineTool takes the authoring property-map DSL (not a raw root JSON Schema). Complex
// nested payloads stay validated by lib.js; primitives/enums remain schema-checked.
function toolParametersFromJsonSchema(schema) {
  const required = new Set(Array.isArray(schema?.required) ? schema.required : [])
  const out = {}
  for (const [key, prop] of Object.entries(schema?.properties ?? {})) {
    let spec
    if (prop && ['string', 'number', 'integer', 'boolean'].includes(prop.type)) {
      spec = { type: prop.type }
      if (Array.isArray(prop.enum)) spec.enum = prop.enum
    } else if (prop?.type === 'array' && prop.items && ['string', 'number', 'integer', 'boolean'].includes(prop.items.type)) {
      spec = { type: 'array', items: { type: prop.items.type } }
    } else {
      spec = { type: 'json' }
    }
    if (prop?.description) spec.description = prop.description
    if (required.has(key)) spec.required = true
    out[key] = spec
  }
  return out
}

function makeSearchTool(ctx, getConfig) {
  return {
    name: 'knowledge_search',
    description: '在项目知识库中检索经确认的决策/约束/根因/事实（FTS5，配置 embedding 时用 RRF 混合向量召回）。代码结构、符号、调用链请用 codegraph。返回事实、来源摘要、实体与向量状态。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词' },
        mode: { type: 'string', enum: ['auto', 'fts', 'vector', 'hybrid'], description: 'auto（默认）/fts/vector/hybrid' },
        limit: { type: 'number', description: '最多返回条数（1–50，默认 10）' },
        entity: { description: '按实体筛选：id 或实体名' },
        type: { type: 'string', description: '按实体 type 筛选' },
        status: { type: 'string', description: '逗号分隔状态，如 active,contested' },
        includeHistory: { type: 'boolean', description: '包含 superseded/retracted' },
        asOf: { type: 'string', description: '事务时间视图：recorded_at <= 该 ISO 时间' },
        validAt: { type: 'string', description: '真实世界有效时间视图：valid_from/to 覆盖该时间' },
        withRelations: { type: 'boolean', description: '附带一跳语义关系' },
      },
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'SEARCH_FAILED', async ({ cwd }) => {
        const root = existingProjectRoot(getConfig, cwd)
        if (!root) return okJson({ ok: false, code: 'NOT_INITIALIZED', error: '知识库尚未初始化：先执行 knowledge init（或由 agent 用 knowledge_write/knowledge_capture 首次创建）。' })
        return okJson(await searchKnowledge(root, args, { embedding: embeddingConfigOf(getConfig()) }))
      })
    },
  }
}

function makeGetTool(ctx, getConfig) {
  return {
    name: 'knowledge_get',
    description: '读取知识库中一个实体或事实的完整详情：来源摘要/定位、版本链、语义关系、状态与别名。id 为 fact_/ent_ 开头；entity 用 {name,type?} 或 id。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'fact id 或 entity id' },
        entity: { description: '实体引用：{name,type?}、name 或 id' },
        include: { type: 'array', items: { type: 'string' }, description: 'sources / links / history / aliases / relations' },
        relationDepth: { type: 'number', description: '0–4（默认 1）' },
        asOf: { type: 'string', description: '事务时间视图（recorded_at <= 时间）' },
        validAt: { type: 'string', description: '有效时间视图' },
        includeAudit: { type: 'boolean', description: '附带审计摘要（事务/审核记录）' },
      },
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'GET_FAILED', async ({ cwd }) => {
        const root = existingProjectRoot(getConfig, cwd)
        if (!root) return okJson({ ok: false, code: 'NOT_INITIALIZED', error: '知识库尚未初始化：先执行 knowledge init。' })
        return okJson(getKnowledge(root, args))
      })
    },
  }
}

function makeWriteTool(ctx, getConfig) {
  return {
    name: 'knowledge_write',
    description: '原子写入一批实体/事实/语义关系或软撤回一条事实。每条事实必须有来源；默认用当前 session 作来源。事实默认按 entity+predicate+value 去重，mode=supersede 归档旧版本、contested 标记冲突。retract 需 confirm=true；>20 条或 dryRun 可先预览。不用于一次性进度、代码结构或凭据。',
    parameters: {
      type: 'object',
      properties: {
        entity: { description: '实体：{type,name,summary?,aliases?}（可单个或数组）' },
        entities: { type: 'array', items: { type: 'object' }, description: '批量实体' },
        fact: { description: '事实：{entityId|entity:{type,name},predicate,value,detail?,source:{kind,locator,excerpt?},validFrom?,validTo?,confidence?,mode?,supersedes?}（可单个或数组）' },
        facts: { type: 'array', items: { type: 'object' }, description: '批量事实' },
        links: { type: 'array', items: { type: 'object' }, description: '语义关系：{from:{type,id},relation,to:{type,id}}' },
        mode: { type: 'string', enum: ['coexist', 'supersede', 'contested'], description: '事实写入模式（默认 coexist）' },
        retract: { description: '软撤回：事实 id 或 {id,reason}' },
        dryRun: { type: 'boolean', description: '只预览将写入的 id 与冲突，不真正改库' },
        confirm: { type: 'boolean', description: 'retract 或大批量写入必须显式确认' },
      },
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'WRITE_FAILED', async ({ session, cwd }) => {
        const root = findProjectRoot(cwd, enabledProjectsOf(getConfig()))
        const retracts = args.retract ? (Array.isArray(args.retract) ? args.retract : [args.retract]) : []
        if (retracts.length && args.confirm !== true) return okJson({ ok: false, code: 'CONFIRM_REQUIRED', error: '撤回（retract）会改变事实状态，需要 confirm=true；可先 dryRun=true 预览。' })
        const total = (Array.isArray(args.fact) ? args.fact.length : (args.fact ? 1 : 0)) + (Array.isArray(args.facts) ? args.facts.length : 0) + (Array.isArray(args.entity) ? args.entity.length : (args.entity ? 1 : 0)) + (Array.isArray(args.entities) ? args.entities.length : 0)
        if (total > 20 && args.confirm !== true && args.dryRun !== true) return okJson({ ok: false, code: 'CONFIRM_REQUIRED', error: '一次写入超过 20 条，需要 confirm=true 或先用 dryRun=true 预览。' })
        try { initKnowledge(root) } catch (err) {
          // If the directory exists but DB is partly initialized, writeKnowledge gives the detailed error.
          if (!(err instanceof KnowledgeError) || err.code !== 'SCHEMA_TOO_NEW') throw err
        }
        return okJson(writeKnowledge(root, args, { defaultSource: sourceOfSession(session), actor: 'agent' }))
      })
    },
  }
}

function makeCaptureTool(ctx, getConfig) {
  return {
    name: 'knowledge_capture',
    description: '把待审的原子知识候选投入收件箱（不直接成为事实）：一次最多 20 条，必须有来源，只用于值得长期保存的决策/约束/根因/事实；先用 knowledge_search 查重。随后用 knowledge_consolidate list 审核。',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array', maxItems: 20,
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['fact', 'entity', 'relation', 'question'] },
              text: { type: 'string', description: '候选的短文本（≤2000 字符）' },
              payload: { type: 'object', description: '可选：建议的 fact/entity/links' },
              source: { type: 'object', description: '来源：{kind,locator,title?,excerpt?}（缺省用当前 session）' },
            },
            required: ['text'],
            additionalProperties: true,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'CAPTURE_FAILED', async ({ session, cwd }) => {
        const root = findProjectRoot(cwd, enabledProjectsOf(getConfig()))
        initKnowledge(root)
        return okJson(captureKnowledge(root, args, { defaultSource: sourceOfSession(session), actor: 'agent' }))
      })
    },
  }
}

function makeConsolidateTool(ctx, getConfig) {
  return {
    name: 'knowledge_consolidate',
    description: '审核 knowledge_capture 的待审候选：action=list 返回 pending 候选及相似现存事实；action=resolve 按 decisions 应用 create/merge/supersede/reject/defer（可选带修正后的 fact/entity/links），并写审计。agent 自主审核。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'resolve', 'merge_entities'], description: 'list（列出待审候选）、resolve（审核候选）、merge_entities（实体软合并）' },
        limit: { type: 'number', description: 'list 返回数（1–100，默认 20）' },
        dryRun: { type: 'boolean', description: 'resolve/merge_entities 只预览影响并回滚，不落库' },
        confirm: { type: 'boolean', description: 'resolve 超过 20 条或 merge_entities 正式执行时必须显式 confirm=true' },
        targetId: { type: 'string', description: 'merge_entities：保留的规范实体 id' },
        sourceIds: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'merge_entities：并入 targetId 的同类型实体 id（最多 20 个）' },
        reason: { type: 'string', description: 'merge_entities：合并原因（写入审计）' },
        decisions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              candidateId: { type: 'string' },
              action: { type: 'string', enum: ['create', 'merge', 'supersede', 'reject', 'defer'] },
              targetId: { type: 'string', description: 'merge 时的目标事实 id' },
              fact: { type: 'object' }, entity: { type: 'object' }, links: { type: 'array' }, reason: { type: 'string' },
            },
            required: ['candidateId', 'action'],
            additionalProperties: true,
          },
        },
      },
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'CONSOLIDATE_FAILED', async ({ cwd }) => {
        const root = existingProjectRoot(getConfig, cwd)
        if (!root) return okJson({ ok: false, code: 'NOT_INITIALIZED', error: '知识库尚未初始化：先执行 knowledge init。' })
        return okJson(consolidateKnowledge(root, args, { actor: 'agent' }))
      })
    },
  }
}

function makeHistoryTool(ctx, getConfig) {
  return {
    name: 'knowledge_history',
    description: '查看一个事实或实体的版本链与审计摘要：状态变化、supersede/retract 原因、来源、有效/记录时间。',
    parameters: {
      type: 'object',
      properties: {
        factId: { type: 'string', description: '事实 id' },
        entityId: { type: 'string', description: '实体 id' },
        asOf: { type: 'string', description: '只看 recorded_at <= 时间的版本' },
        limit: { type: 'number', description: '最多返回条数（1–500，默认 50）' },
      },
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'HISTORY_FAILED', async ({ cwd }) => {
        const root = existingProjectRoot(getConfig, cwd)
        if (!root) return okJson({ ok: false, code: 'NOT_INITIALIZED', error: '知识库尚未初始化：先执行 knowledge init。' })
        return okJson(historyKnowledge(root, args))
      })
    },
  }
}

function makeExportTool(ctx, getConfig) {
  return {
    name: 'knowledge_export',
    description: '把知识库导出为确定性 Markdown 快照（默认一个 knowledge-export.md，按实体分组，含来源与关系）；必须显式给 out（项目内相对路径或绝对路径）；不写 docs 站点、不提交 git、不是双向同步。',
    parameters: {
      type: 'object',
      properties: {
        out: { type: 'string', description: '输出目录或 .md 文件（如 .agents/knowledge/export）' },
        scope: { type: 'string', enum: ['active', 'all'], description: '默认 active（active+contested）；all 含历史' },
        entityIds: { type: 'array', items: { type: 'string' }, description: '只导出指定实体 id' },
        includeSources: { type: 'boolean', description: '是否包含来源定位（默认 true）' },
      },
      required: ['out'],
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'EXPORT_FAILED', async ({ cwd }) => {
        const root = existingProjectRoot(getConfig, cwd)
        if (!root) return okJson({ ok: false, code: 'NOT_INITIALIZED', error: '知识库尚未初始化：先执行 knowledge init。' })
        return okJson(exportKnowledge(root, args))
      })
    },
  }
}

function makeReindexTool(ctx, getConfig) {
  return {
    name: 'knowledge_reindex',
    description: '查看/补齐/重建知识库向量索引（FTS5 始终可用）：action=status 报告覆盖与 pin 的模型/维度；action=embeddings 为 pending/stale 事实补向量；action=rebuild 需 confirm=true 并删除调用 embedding 重建全部 active+contested 事实向量。embedding 配置来自 profile 设置；换模型/维度必须 rebuild，不会混用空间。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'embeddings', 'rebuild'], description: 'status（默认）/embeddings/rebuild' },
        confirm: { type: 'boolean', description: 'rebuild 必须显式 confirm=true' },
      },
      additionalProperties: false,
    },
    ...baseToolConfig(),
    async execute(args, exec) {
      return executeGated(ctx, getConfig, exec, 'REINDEX_FAILED', async ({ cwd }) => {
        const root = existingProjectRoot(getConfig, cwd)
        if (!root) return okJson({ ok: false, code: 'NOT_INITIALIZED', error: '知识库尚未初始化：先执行 knowledge init。' })
        return okJson(await reindexKnowledge(root, args, { embedding: embeddingConfigOf(getConfig()) }))
      })
    },
  }
}

function resolveBrowserProject(request, getConfig) {
  const raw = typeof request?.project === 'string' ? request.project.trim() : ''
  if (!raw) return { ok: false, code: 'INVALID_ARGS', error: 'project 必填（项目目录绝对路径）' }
  const project = resolve(raw)
  if (!isProjectEnabled(project, enabledProjectsOf(getConfig()))) {
    return { ok: false, code: 'PROJECT_NOT_ENABLED', error: '该项目尚未在 knowledge 插件设置中启用。' }
  }
  const root = findProjectRoot(project, enabledProjectsOf(getConfig()))
  const initialized = existsSync(join(root, '.agents', 'knowledge', 'knowledge.db'))
  return { ok: true, project, root, initialized }
}

async function browserEmbedding(request, getConfig, info) {
  const config = embeddingConfigOf(getConfig())
  if (!info.initialized) {
    return { status: { pinnedModel: null, pinnedDim: null, configuredModel: config?.model ?? null, configuredDim: config?.dimensions ?? null, modelMatch: true, dimensionsMatch: true, requiresRebuild: false, lastIndexedAt: null }, counts: null, vector: null }
  }
  const status = await getStatus(info.root)
  const modelMatch = !status.pinnedModel || !config?.model || status.pinnedModel === config.model
  const dimensionsMatch = !status.pinnedDim || !config?.dimensions || status.pinnedDim === config.dimensions
  return {
    status: {
      pinnedModel: status.pinnedModel ?? null,
      pinnedDim: status.pinnedDim ?? null,
      configuredModel: config?.model ?? null,
      configuredDim: config?.dimensions ?? null,
      modelMatch,
      dimensionsMatch,
      requiresRebuild: !modelMatch || !dimensionsMatch,
      lastIndexedAt: status.lastIndexedAt ?? null,
    },
    counts: status.counts,
    vector: status.vector,
  }
}

/**
 * Host methods consumed by the settings-page knowledge browser through DSH's public
 * Typert remote protocol. No method writes facts, vectors or audit rows. `state` and
 * `testEmbedding` let the browser check saved-key state and probe the endpoint without
 * ever receiving the API key; when the request omits a key the Host uses its profile key.
 * The project path is always checked against enabledProjects before opening SQLite.
 */
export class KnowledgeBrowserService {
  constructor(getConfig, options = {}) {
    this.getConfig = getConfig
    this.fetchImpl = options?.fetchImpl
  }

  async state(request) {
    try {
      const config = embeddingConfigOf(this.getConfig())
      return { ok: true, apiKeyConfigured: Boolean(config?.apiKey) }
    } catch (err) {
      return { ok: false, code: err instanceof KnowledgeError ? err.code : 'BROWSER_FAILED', error: String(err?.message ?? err) }
    }
  }

  async testEmbedding(request) {
    try {
      const req = request ?? {}
      const configured = embeddingConfigOf(this.getConfig())
      const baseUrl = String(req.baseUrl ?? configured?.baseUrl ?? '').trim()
      const model = String(req.model ?? configured?.model ?? '').trim()
      const dimRaw = req.dimensions ?? configured?.dimensions ?? ''
      const dimensions = typeof dimRaw === 'string'
        ? (dimRaw.trim() === '' ? null : Number(dimRaw.trim()))
        : dimRaw
      const apiKey = (typeof req.apiKey === 'string' ? req.apiKey.trim() : '') || (configured?.apiKey ?? '')
      const cfg = normalizeEmbeddingConfig({ baseUrl, apiKey, model, dimensions })
      if (!cfg) return { ok: false, code: 'CONFIG_REQUIRED', error: '填写 Base URL 与模型后再测试连接。' }
      const started = Date.now()
      const vectors = await embedTexts(cfg, ['knowledge connection test'], {
        fetchImpl: this.fetchImpl ?? globalThis.fetch,
        timeoutMs: 15000,
      })
      return { ok: true, dimensions: vectors[0].length, latencyMs: Math.max(0, Date.now() - started) }
    } catch (err) {
      return {
        ok: false,
        code: err instanceof KnowledgeError ? err.code : 'EMBEDDING_FAILED',
        error: String(err?.message ?? err),
      }
    }
  }

  async overview(request) {
    try {
      const info = resolveBrowserProject(request ?? {}, this.getConfig)
      if (!info.ok) return { ok: false, code: info.code, error: info.error }
      const embedding = await browserEmbedding(request ?? {}, this.getConfig, info)
      return {
        ok: true, initialized: info.initialized, projectRoot: info.root ?? info.project,
        enabledProjects: enabledProjectsOf(this.getConfig()), embedding: embedding.status, counts: embedding.counts, vector: embedding.vector,
      }
    } catch (err) {
      return { ok: false, code: err instanceof KnowledgeError ? err.code : 'BROWSER_FAILED', error: String(err?.message ?? err) }
    }
  }

  async browse(request) {
    try {
      const req = request ?? {}
      const info = resolveBrowserProject(req, this.getConfig)
      if (!info.ok) return { ok: false, code: info.code, error: info.error }
      const embedding = await browserEmbedding(req, this.getConfig, info)
      if (!info.initialized) {
        return { ok: true, initialized: false, projectRoot: info.project, query: '', total: 0, results: [], entities: [], embedding: embedding.status, counts: null, vector: null }
      }
      const query = String(req.query ?? '').trim()
      const limitRaw = Number(req.limit ?? 20)
      const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 20, 1), 50)
      const found = await searchKnowledge(info.root, {
        query, mode: 'fts', limit, includeHistory: req.includeHistory === true,
      }, {})
      return {
        ok: true, initialized: true, projectRoot: info.root, query,
        total: found.total, results: found.results, entities: found.entities, vector: found.vector,
        embedding: embedding.status, counts: embedding.counts,
      }
    } catch (err) {
      return { ok: false, code: err instanceof KnowledgeError ? err.code : 'BROWSER_FAILED', error: String(err?.message ?? err) }
    }
  }

  async detail(request) {
    try {
      const req = request ?? {}
      const info = resolveBrowserProject(req, this.getConfig)
      if (!info.ok) return { ok: false, code: info.code, error: info.error }
      if (!info.initialized) return { ok: true, initialized: false, projectRoot: info.project }
      const id = String(req.id ?? '').trim()
      if (!id) return { ok: false, code: 'INVALID_ARGS', error: 'id 必填' }
      const detail = getKnowledge(info.root, {
        id, include: ['sources', 'links', 'history', 'aliases'], relationDepth: 2, includeAudit: true,
      })
      return { ok: true, initialized: true, projectRoot: info.root, ...detail }
    } catch (err) {
      return { ok: false, code: err instanceof KnowledgeError ? err.code : 'BROWSER_FAILED', error: String(err?.message ?? err) }
    }
  }
}

export function apply(ctx, config = {}, options = {}) {
  const getConfig = () => config
  const warn = (message) => localWarn(ctx, message)
  let invalidateSkills = null
  let resync = () => {}

  // Read-only browser remote service. The manual marker + typertRemote binding is the
  // same public SRC/source-mode protocol used by DSH's built-in plugin surface.
  try {
    const service = new KnowledgeBrowserService(getConfig, { fetchImpl: options?.fetchImpl })
    try {
      Object.defineProperty(KnowledgeBrowserService.prototype, REMOTE_MARKER, {
        value: {
          version: 1,
          methods: [
            { method: 'overview', invocation: { kind: 'direct' } },
            { method: 'browse', invocation: { kind: 'direct' } },
            { method: 'detail', invocation: { kind: 'direct' } },
            { method: 'state', invocation: { kind: 'direct' } },
            { method: 'testEmbedding', invocation: { kind: 'direct' } },
          ],
        },
        enumerable: false, configurable: true, writable: false,
      })
    } catch (err) { warn(`remote marker failed: ${String(err?.message ?? err)}`) }
    try {
      Object.defineProperty(service, 'typertRemote', {
        value: { service, serviceKey: `remote:${REMOTE_NAMESPACE}`, namespace: REMOTE_NAMESPACE },
        enumerable: false, configurable: true, writable: false,
      })
    } catch (err) { warn(`remote binding failed: ${String(err?.message ?? err)}`) }
    if (typeof ctx?.provide === 'function') ctx.provide(`remote:${REMOTE_NAMESPACE}`, service)
  } catch (err) { warn(`remote service setup failed: ${String(err?.message ?? err)}`) }

  ctx.inject(['tools'], (toolCtx) => {
    let registry = null
    try { registry = new AgentToolRegistry() } catch (err) {
      warn(`agent tool registry unavailable: ${String(err?.message ?? err)}`)
      return
    }
    try {
      const tools = [
        makeSearchTool(ctx, getConfig), makeGetTool(ctx, getConfig), makeWriteTool(ctx, getConfig), makeCaptureTool(ctx, getConfig),
        makeConsolidateTool(ctx, getConfig), makeHistoryTool(ctx, getConfig), makeExportTool(ctx, getConfig), makeReindexTool(ctx, getConfig),
      ].map((tool) => defineTool({ ...tool, parameters: toolParametersFromJsonSchema(tool.parameters) }))
      for (const tool of tools) toolCtx.effect(() => registry.register(tool), `dsh-knowledge: ${tool.name} tool`)
      toolCtx.tools.include(registry)
    } catch (err) {
      warn(`tool setup failed: ${String(err?.message ?? err)}`)
    }

    const enabledAgents = () => {
      const agents = []
      try {
        const list = typeof toolCtx.agents?.list === 'function' ? toolCtx.agents.list() : []
        for (const agent of list ?? []) agents.push(agent)
      } catch (err) { warn(`agent list failed: ${String(err?.message ?? err)}`) }
      return agents
    }
    const syncAgent = (agent) => {
      try {
        const session = agent?.session
        if (!session) return
        registry.set(agent, sessionEnabled(toolCtx, session, getConfig) ? TOOL_NAMES : [])
      } catch (err) { warn(`agent sync failed: ${String(err?.message ?? err)}`) }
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
      } catch (err) { warn(`session event sync failed: ${String(err?.message ?? err)}`) }
    })
    resync()
  })

  // Bundled skill: discoverable globally, while its body explains the project switch and
  // the tools stay hidden for disabled projects.
  try {
    const body = skillBody()
    if (body) {
      const invocation = { modelInvocable: true, userInvocable: true }
      const provider = {
        name,
        async list(listOptions) {
          return [{ name: SKILL_NAME, description: SKILL_DESCRIPTION, invocation, source: 'bundled', provider: name, rank: SKILL_RANK, locator: { name: SKILL_NAME } }]
        },
        async get(candidate, getOptions) {
          if (candidate?.name !== SKILL_NAME) return undefined
          return { path: SKILL_FILE, name: SKILL_NAME, description: SKILL_DESCRIPTION, invocation, source: 'bundled', provider: name, rank: SKILL_RANK, locator: { name: SKILL_NAME }, content: body }
        },
      }
      ctx.inject(['skills'], (skillCtx) => {
        try {
          skillCtx.effect(() => skillCtx.skills.registerProvider((control) => {
            invalidateSkills = () => { try { control.invalidate() } catch {} }
            return provider
          }), 'dsh-knowledge: skill provider')
        } catch (err) { warn(`skill registration failed: ${String(err?.message ?? err)}`) }
      })
    }
  } catch (err) { warn(`skill load failed: ${String(err?.message ?? err)}`) }

  // Volatile config changes can add/remove projects and embedding settings.
  if (typeof ctx.on === 'function') {
    ctx.on('loader/volatile-update', () => { try { resync() } catch (err) { warn(`volatile resync failed: ${String(err?.message ?? err)}`) } })
  }

  // Turn-stopping reminder: one short steer per cooldown; never auto-writes facts.
  const states = new WeakMap()
  const stateFor = (session) => {
    let current = states.get(session)
    if (!current) {
      current = { acted: false, knowledgeUsed: false, remindedTurn: null, lastReminderAt: 0 }
      states.set(session, current)
    }
    return current
  }
  if (typeof ctx.on === 'function') {
    ctx.on('tools/result', (exec, result) => {
      try {
        const session = exec?.agent?.session
        if (!session || isSubagentSession(session)) return
        const state = stateFor(session)
        const toolName = exec?.name
        if (KNOWLEDGE_ACTION_TOOLS.has(toolName)) {
          if (result?.isError !== true) state.knowledgeUsed = true
          return
        }
        if (ACTION_TOOL_NAMES.has(toolName)) state.acted = true
      } catch (err) { warn(`tools/result failed: ${String(err?.message ?? err)}`) }
    })

    ctx.on('agent/turn-stopping', async ({ agent, turn } = {}) => {
      try {
        const session = agent?.session
        if (!session || isSubagentSession(session)) return
        const state = stateFor(session)
        const turnId = typeof turn === 'number' ? turn : null
        const cwd = sessionCwd(ctx, session)
        const enabled = cwd ? isProjectEnabled(cwd, enabledProjectsOf(getConfig())) : false
        const hasDb = enabled && !!existingProjectRoot(getConfig, cwd)
        const now = Date.now()
        if (enabled && hasDb && state.acted && !state.knowledgeUsed && state.remindedTurn !== turnId && now - state.lastReminderAt >= REMINDER_COOLDOWN_MS) {
          const text = '若本轮产生了值得长期保留的决策、约束、根因或事实，请先用 knowledge_search 查重，再用 knowledge_capture 或 knowledge_consolidate 入库（见 knowledge skill）；过程性进度不要写入，没有则忽略。'
          try {
            agent.steer(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'knowledge' } }))
            state.remindedTurn = turnId
            state.lastReminderAt = now
          } catch (err) { warn(`reminder steer failed: ${String(err?.message ?? err)}`) }
        }
        // Prepare the next turn. remindedTurn/lastReminderAt persist to prevent loops and spam.
        state.acted = false
        state.knowledgeUsed = false
      } catch (err) { warn(`turn-stopping failed: ${String(err?.message ?? err)}`) }
    })
  }
}

// Helpers exported for the CLI/tests and for callers that reuse the kernel directly.
export { KnowledgeError, captureKnowledge, consolidateKnowledge, exportKnowledge, findExistingKnowledgeRoot, getKnowledge, historyKnowledge, importDocsKnowledge, initKnowledge, isPathWithin, normalizeEmbeddingConfig, normalizeProjectList, purgeKnowledge, reindexKnowledge, searchKnowledge, writeKnowledge }
