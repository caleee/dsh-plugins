![Agent 原生的项目知识库：启用项目、FTS 检索、来源与可选 embedding](preview.svg)

# @caleee/dsh-knowledge — 实现细节

本文记录 `@caleee/dsh-knowledge` 的实际实现、边界与限制，对应设计文档 `.agents/plans/14-agent-knowledge-design.md`（未入仓）与实现计划 `.agents/plans/15-agent-knowledge-implementation.md`。

## 1. 定位

面向 DeepSeek Harness 的 **agent 原生项目知识库**：存“为什么/约束/根因/事实 + 来源”，而非代码结构。代码结构（符号、调用链、影响面）由 codegraph 提供；本插件不索引源码、不存 AST/调用图，`links` 是语义关系而非调用边。

## 2. 文件与依赖

| 路径 | 职责 |
|---|---|
| `lib.js` | 单文件内核：SQLite schema/migration、写入/版本/来源/关系、FTS5 + 向量检索、RRF、embedding client、候选审核、导出、import-docs、purge（便于 CLI/插件共用与打包；未拆 `lib/` 目录，见 §13） |
| `index.js` | DSH 接线：Config、8 个工具、skill provider、工具门控/resync、`tools/result`、`agent/turn-stopping` |
| `bin/knowledge.js` | CLI（ESM，`#!/usr/bin/env node`），参数解析、输出与退出码 |
| `client.js` | 设置页（`dsh.client` lazy factory + React 手写组件）；只读知识浏览器经 Typert remote（`remote:knowledgeBrowser`）读取 Host |
| `skill/SKILL.md` | 运行时 skill `knowledge`（rank 0，始终可发现） |
| `tests/*.test.mjs` | `lib` / `plugin` / `cli` / `ui` 四组 node --test |
| `locale/{en,zh}.json` | 市场元数据 `meta.title/description/detail` |

运行时依赖：Node 内置 `node:sqlite`（需要 Node `^24.22.3 || >=26.13.1`），`sqlite-vec@0.1.9`（普通 npm 依赖；平台原生二进制由 `sqlite-vec` 的 `optionalDependencies` 按 `os`/`cpu` 安装，不在本插件 tarball 中），DSH 官方 peer `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`（仅类型/运行时服务约定，不直接调用 LLM 网络）、`@deepseek-ai/schemastery`。**不**依赖第三方插件、外部 skills，也**不**调用系统 `git`/Python。embedding 请求用 `globalThis.fetch`，由配置的 OpenAI 兼容端点发起，普通 HTTPS 请求。缺少 `sqlite-vec` 平台包时自动降级为 FTS5（详见 README“兼容性与平台”）。

## 3. 数据位置与定位

- 数据库固定为 `<projectRoot>/.agents/knowledge/knowledge.db`；目录常量 `KNOWLEDGE_DIR_REL='.agents/knowledge'`。
- `findExistingKnowledgeRoot(startDir)` 从 cwd 向上逐级查找 `/.agents/knowledge/knowledge.db`；`--root` 或 `enabledProjects` 显式给项目根（目录）时直接使用该根；工具层在 enabled 项目根上调用 `findProjectRoot(cwd, enabledProjects)`：先取包含 cwd 的最具体启用条目作为项目根，否则才按已有库 → 向上 `.git` → cwd 定位（不把库建到未启用的外层目录）。
- `openKnowledgeDb(root,{create})`：默认 `create=false`，未初始化时抛出 `KnowledgeError`（`NOT_INITIALIZED`）；`writeKnowledge`/`captureKnowledge` 本身不建库，插件工具与 CLI 的 `write`/`capture` 入口在调用它们前先调用 `initKnowledge(root)` 按需创建目录与库。
- `PRAGMA journal_mode=WAL`、`foreign_keys=ON`、`busy_timeout=5000`；写事务显式 `BEGIN IMMEDIATE` + `COMMIT/ROLLBACK`。

## 4. Schema（`SCHEMA_VERSION = 2`）

- `meta(key, value)`：`schema_version`、`embedding_model`、`embedding_dim`、`embedding_text_version`、`last_indexed_at` 等。打开旧库（schema_version < 2）时会在事务内重建 FTS 索引并更新 `schema_version`；高于当前版本的库拒绝打开。
- `entities(id, type, name, summary, status, created_at, updated_at, ...)`；`entity_aliases(entity_id, alias)`；实体 ID 前缀 `ent_` + UUID。
- `facts(id, entity_id, predicate, value, detail, status, recorded_at, created_by, valid_from, valid_to, confidence, supersedes?, ...)`；`status ∈ active | superseded | retracted | contested`；ID 前缀 `fact_`。`recorded_at` 是事务时间，`valid_from/valid_to` 是真实有效时间。
- `sources(id, kind, locator, title, excerpt, content_hash, fetched_at, stale, ...)` + `fact_sources(fact_id, source_id)`；`SOURCE_KINDS = session, message, file, url, command, plan, commit, doc-import, codegraph, manual`。每条事实至少一个来源；`excerpt` 超过 `MAX_EXCERPT=500` 会被截断。
- `links(id, from_type, from_id, relation, to_type, to_id, created_at, created_by)`；`LINK_RELATIONS = decided_by, depends_on, part_of, implements, constrains, supersedes, contradicts, related_to, superseded_by, explains, verified_by`；端点不存在时报错。
- `candidates(id, kind, text, source_kind/source_locator/source_excerpt/source_hash, payload, dedupe_key, status, created_at, resolved_at, resolution, resolved_by, reason)`；`CANDIDATE_KINDS = fact, entity, relation, question, doc_import`；状态 `pending | resolved | rejected | deferred`。
- `audit_log(id, at, actor, action, target_type, target_id, before, after, reason)`。
- FTS5：`facts_fts`/`entities_fts` 使用 `tokenize='trigram'`，由 `syncFactFts`/`syncEntityFts` 在写路径中随实体/事实 insert/update/delete 程序化维护（无 SQL TRIGGER）。索引文本与查询共享 `normalizeSearchText`（NFKC + 小写）；任一查询词 <3 字符（或整句 <3）时不用 trigram MATCH，而回退为 JS 侧归一化文本包含匹配（`facts`/`entities` 原文列保留展示）；`similarFacts` 的候选相似提示仍用 LIKE。
- 向量：`vector_state(fact_id primary key, status, model, dimension, text_hash, error, updated_at)`，`status ∈ pending | ready | stale | failed`；`vec_rows(rowid, fact_id)` 映射；`vec_facts` 为 sqlite-vec `vec0` 虚表（`float[DIM]`），在首次得知维度/显式维度时创建；维度不可混用。

## 5. 写入、版本与审核

`writeKnowledge(root, payload, options)`：

- 支持顶层实体（`entity`/`entities`）、事实（`fact`/`facts`；单条 `fact` 的标准结构 `entity | entityId | entityType+entityName` 决定归属）、`links`、`mode`（`coexist` 默认 / `supersede` / `contested`）、`retract`、`dryRun`、`confirm`。
- 来源必须是 `{kind,locator,...}` 或 `{kind,locator,excerpt}`；缺失来源且没有 `options.defaultSource` 时抛 `SOURCE_REQUIRED`。工具层会把当前 session 作为默认来源（`session` + session id）；CLI 不自动补。
- 去重：同一实体 + predicate + value（规范化后）且 active/contested 的事实视为重复，合并新来源并返回 `duplicates`。`supersede` 将同实体同 predicate 的旧 active 事实置 `superseded`；`contested` 将冲突活跃事实标成 `contested`；`retract` 软撤回（`retracted`，保留审计），必须 `confirm:true`。
- `dryRun` 在事务内写入后 `ROLLBACK`，返回与真实写入相同形状的 `created`/`updated`，标 `dryRun:true`。
- 所有写（create/supersede/contested/retract/link）都写 `audit_log`；`sources.excerpt` 与候选 text 有长度上限（来源摘录 ≤500 字符，候选 text ≤2000 字符，items ≤20）。
- `captureKnowledge`：只入候选（不建事实）；按 `dedupe_key`（缺省 sha256(kind+text+source+payload)）幂等；重复项进入 `duplicates`。
- `consolidateList`：返回 pending 候选与 `similarFacts`（最多 5 条基于文本 term 的 LIKE 相似事实）；`consolidateResolve`：`create|merge|supersede|reject|defer`，逐条写审计；`merge` 需要 `targetId` 且把候选来源挂到目标事实；`create/supersede` 用候选 payload 的 `fact`/`entity`/`links`，若 fact 缺来源则自动补候选来源；`reject/defer` 仅改状态。单次 resolve 最多 100 条、超过 20 条必须 `confirm:true` 或先 `dryRun:true`（事务内回滚）；`reject/defer` 本身不需确认。`consolidateKnowledge({action:'merge_entities'})`/`mergeEntities`（CLI `consolidate merge-entities`）软合并同类型实体（`targetId` + 最多 20 个 `sourceIds`）：必须 `dryRun:true` 或 `confirm:true`，迁移事实/FTS/链接/别名到规范实体、清旧向量并置 pending、写 `entity.merge` 审计；旧实体保留为 `status='merged'` + `merged_into_id`。

## 6. 检索与 embedding

- `searchKnowledge(root, params, {embedding, fetchImpl, rerank})`：`mode=auto|fts|vector|hybrid`（默认 auto），`limit` 1..50（默认 10），过滤 `status`（默认 active+contested）、`entity`、`type`、`asOf`（`recorded_at <=`）、`validAt`（有效时间窗口）。`query` 先经 `normalizeSearchText`，FTS 与短词回退结果一致。
- FTS5 BM25 取前 40；向量取 KNN 前 40（`k=40`），两者都存在时按 **RRF k=60** 融合：`score = Σ 1/(60+rank)`；结果 `matchedBy ∈ fts | vector | both`。
- 可选 `rerank` 钩子：融合后若 `options.rerank` 是函数，会以 `(query, candidates)` 调用；candidates 为 `factSummary` + `score` + `matchedBy`。钩子必须返回数组（候选对象或 ID 字符串均可；对象可带覆盖 `score`，重复 ID 去重，未知 ID 抛 `INVALID_ARGS`），返回后仍应用 `limit`。工具/CLI 不传该钩子，默认不自动 rerank。
- `vectorStatusFor`：未配置 embedding → `disabled`；`sqlite-vec` 未加载 → `unavailable`；库 pin 模型/维度与当前配置不符 → `model_mismatch`；没有 ready 向量 → `degraded`（`尚未建立向量…`）；否则 `ready`。`mode=vector` 且不可用时仍返回 FTS 结果并附 `note: 向量不可用，已降级 FTS5`（不返回空假象）；`mode=fts` 或未配置时 `vector.status=disabled`。
- 惰性补齐：非空 `query` 且 `mode` 非 `fts`、配置了 embedding 且 sqlite-vec 加载时，`searchKnowledge` 先查最多 `limit`（默认 8、上限 32）条缺失/过期/failed 向量（按 `vector_state`/`facts.updated_at` 最旧优先，跳过 model/dimension mismatch），单批调用 `embedTexts`（默认 8 秒超时，`lazyEmbedTimeoutMs` 可调）；成功则写向量并在同一查询中参与 RRF，失败将相关行标 `failed` 且继续返回 FTS 结果。`meta.lazyBackfill` 返回 `{attempted, embedded, error?}`；`mode:'fts'` 或空查询不触发。
- `normalizeEmbeddingConfig` 接受 `{baseUrl, model, apiKey?, dimensions?}`，缺 baseUrl 或 model 返回 `null`（即关闭向量）；无协议时补 `http://`，去尾斜杠；维度必须为正整数；`apiKey` 不写入 DB/日志，错误信息经 `sanitizeError` 去除 Authorization/key/baseURL 凭据。
- `embedTexts(config, inputs, {fetchImpl,timeoutMs=30000})`：POST `{baseUrl}/embeddings`，OpenAI 兼容 body `{model, input, dimensions?}`；5xx/超时/网络错误重试 **1 次**，4xx（如 401/403）不重试；响应校验 `data[].embedding` 数组长度与非零；批量每批最多 16 条。
- `reindexKnowledge(root, params, {embedding, fetchImpl})`：`status`（只读统计）、`embeddings`（补齐缺失/stale/failed；model/dimension mismatch 拒绝并提示 rebuild）、`rebuild`（需要 `confirm:true`，清空并重建所有 active/contested 事实的向量、按 pin 模型/维度）。三个 action 都返回 `root`、`dbPath`、`lastIndexedAt`，status 另含 `vector.loaded/error`、`pinnedModel/pinnedDim`、`counts{facts, activeContested, ready, pending, stale, failed, missing}`、`coverage`。`meta.last_indexed_at` 在一轮向量写入完全成功后更新（`reindex embeddings`/`rebuild` 需 `failed === 0`；`search` 的惰性补齐批次成功时也更新），有失败的 reindex 不会刷新该时间；`meta.embedding_model`/`embedding_dim` 在首次成功嵌入/显式 rebuild 时 pin。
- `search` 历史默认隐藏 superseded/retracted（需 `includeHistory`）；`get` 的 `include` 支持 `sources,links,history,aliases,relations`（默认全部基础字段；`history` 才带同 entity+predicate 版本链）。

## 7. 工具与门控（`index.js`）

- `Config = Schema.object({ enabledProjects, embeddingBaseUrl, embeddingApiKey, embeddingModel, embeddingDimensions })`，全部 `.volatile()`；`embeddingDimensions` 接受数字或数字字符串；各字段用 `.default(...)`；读取时每个字段 `.get()`。
- 工具名（`TOOL_NAMES`）：`knowledge_search`, `knowledge_get`, `knowledge_write`, `knowledge_capture`, `knowledge_consolidate`, `knowledge_history`, `knowledge_export`, `knowledge_reindex`。全部 `host:'independent'`，`defineTool` 的 JSON-Schema 参数经 `toolParametersFromJsonSchema` 转成 DSH 的参数声明；`output.schema = {type:'string'}`。
- 每个工具在 `execute` 内：当前 session cwd 经 `sessionCwd` 取 `workingDirectory.get(session)` 回退 header.cwd；`isProjectEnabled(cwd, enabledProjects)` 不通过则返回 JSON `{"ok":false,"error":"knowledge 未在当前项目启用：请在插件设置页勾选该项目。"}`（无 `code`；`PROJECT_NOT_ENABLED` 仅由只读浏览器 remote 的 `resolveBrowserProject` 返回）；未初始化库返回 `NOT_INITIALIZED`（`knowledge_write`/`capture` 自动 init）。所有异常捕获后转 JSON（`{ok:false,code,error}`）并 `localWarn`（无 logger 时 console.warn）；不向宿主抛未捕获错误。
- `AgentToolRegistry` 按 agent 设置可见工具：`set(agent, tools)` / `remove(agent)`；`toolCtx.tools.include(registry)`；`resync()` 在 `agent/created`、`session/event`（仅 `workspace-root/change`）、`loader/volatile-update` 时重新计算；cwd 变化后未启用项目立即隐藏工具。
- skill provider（`ctx.inject(['skills'])` → `registerProvider`）：`name='knowledge'`、`rank=0`、`source='bundled'`、`invocation={modelInvocable:true,userInvocable:true}`；`list()` 始终返回该 candidate（不按项目隐藏），`get(name)` 返回去掉 YAML frontmatter 的 `SKILL.md` 正文与 `path=SKILL_FILE`；工具描述/正文均说明“需先在设置页启用项目”。
- `tools/result`：记录本轮 `acted`（shell/写类工具；按计划口径本 turn 调用即记录，即使 `result.isError === true` 也不回滚）与 `knowledgeUsed`（`knowledge_write|capture|consolidate` 且 `result.isError !== true`）。`agent/turn-stopping`：仅主会话、enabled、已有库、`acted && !knowledgeUsed`、本 turn 未提醒、距上次提醒 ≥ `REMINDER_COOLDOWN_MS=15min` 才 `agent.steer(createUserMessage({content:[{type:'text',text}],source:{kind:'knowledge'}}))`；同 turn 只提醒一次；提醒后清 turn 标志并记冷却时间；**从不**调用任何写入。子代理不提醒；steer 失败只 warn。
- `apply` 捕获工具 setup 错误（缺依赖）只 warn，不阻塞其它插件；工具依赖 `@deepseek-ai/dsh-tools` 可用时才注册。

## 8. CLI（`bin/knowledge.js`）

- 通用参数：`--root <dir>`、`--json`、`--help`、`--version`（先于空位置参数处理）；`--input <file|->` 只接受文件路径或 stdin `-`（不支持内联 JSON）；`--yes` 用于 `write` 的 confirm（retract / >20 条，与 `writeKnowledge` 和工具层一致）、`consolidate resolve`（>20 条）与 `purge`/`reindex --rebuild`。
- 子命令：`init`、`status`、`search`、`get`、`write`、`capture`、`consolidate list|resolve [--yes]`、`history`、`export --out`、`reindex [--embeddings|--rebuild --yes]`、`import-docs <path...>`、`purge --yes`；`write`/`capture` 在已有库的上层目录或当前目录自动初始化，其余命令需先 `init`（或 `--root` 指向已初始化项目根）。
- embedding：`--embedding-base-url/--embedding-api-key/--embedding-model/--embedding-dimensions` 或 `KNOWLEDGE_EMBEDDING_*` 环境变量；CLI 不读/写 DSH profile；只对使用 embedding 的命令（`search`、`reindex --embeddings|--rebuild`）生效。
- 退出码：0 成功；1 数据/依赖/知识库错误（含 `NOT_INITIALIZED`、无 embedding 时 `reindex --embeddings` 的 `CONFIG_REQUIRED`、`reindex` 有失败项时打印 JSON/摘要后 `exitCode=1`）；2 参数用法错误（空命令、未知命令/选项、缺少必填参数、`--rebuild` 无 `--yes`、`purge` 无 `--yes` 等）。参数校验（缺 `--input`、缺 `--out`、缺 query/id 等）在打开 DB 前执行。
- 文本输出为摘要（`search` 列事实 id/实体/predicate/value/status/matchedBy/score/来源/向量状态；`status` 顺序输出 `ok`、`root=…`、`db=…`、`lastIndexedAt=…` 与计数；`reindex status` 也会输出 root/db/lastIndexedAt；`write` 计数）；`--json` 输出完整 JSON。

## 9. 设置页与只读知识浏览器（Typert remote）

- 设置页（`plugins.bundle.config` / `plugins.row.config`，key 分别 `@caleee/dsh-knowledge` 与 `@caleee/dsh-knowledge#dsh-knowledge`）用 `configForms.get('dsh-knowledge')` 读写 volatile 字段，`workspaces.list` 列工作区，`uiWorkspace.pickDirectory()` 选择目录。
- 项目区：勾选工作区（`enabledProjects`）；覆盖语义同 `isPathWithin`（父目录条目覆盖子目录）；勾选子项时若已有祖先条目则保持覆盖，不新增重复；取消勾选只移除**精确匹配**的配置条目，不会误删覆盖该路径的父目录条目（由 `withProjectRemoved` 与 UI 测试保证）；已配置目录另列可移除；只读状态（`snapshot.writable===false`）禁用保存。要停用被父条目覆盖的子目录，需先移除父条目、再添加希望保留的子项。
- Embedding 区：baseUrl、apiKey（password）、model、可选 dimensions；apiKey 在 schemastery 与配置投影中都是 **`.volatile().role('secret')`**（Host 持有真值，`ConfigFormSnapshot`/浏览器都收不到明文）；已保存时 UI 只显示“已配置”，输入框初始为空并提示“留空保留已保存的 key”，保存时仅在输入非空时带 `embeddingApiKey` 更新，输入框空白保持原 key，成功后清空输入；已配置时另有“清除已保存的 key”按钮调用 `clearKey()`（`settings.unset('embeddingApiKey')`）。保存按字段 `settings.set(key, value)`。
- 测试连接由 Host 远程 `testEmbedding` 执行：`KnowledgeBrowserService` 读 `embeddingConfigOf(getConfig())`，用 profile 中已存 key（或本次输入的一次性 key 覆盖）调用 `embedTexts` 只发一次 `POST {baseURL}/embeddings`，不写库、不保存 key、不在响应中返回 key；成功显示维度、成功/失败均附 Host 返回的 `latencyMs`（`· N ms`），失败只提示且不影响已保存配置；无浏览器直连/CORS 要求。UI 另经远程 `state` 获取 `apiKeyConfigured` 布尔值。
- 只读浏览器：**已实现**，走 DSH 公开 Typert remote 协议。Host 导出 `KnowledgeBrowserService`（`overview/browse/detail/state/testEmbedding`，均单参数 `request` 且无默认值；其中 `overview/browse/detail` 是只读知识读取方法），用 manual marker `@deepseek-ai/dsh-typert-protocol/remote-methods` 声明 direct 方法，`typertRemote = { service, serviceKey:'remote:knowledgeBrowser', namespace:'knowledgeBrowser' }`，`ctx.provide('remote:knowledgeBrowser', service)`；Client `ctx.remote.$mount` 挂载五个 descriptor，参数用 strict `REQUEST_CODEC`（plain JSON-safe object，深度≤32），`inject` 声明 `@deepseek-ai/dsh-api-gateway` 与 `remote`。面板读取选中已启用项目的库：`overview` 返回初始化状态、项目根、embedding pin/匹配/计数/`lastIndexedAt`；`browse` 只用 `mode:'fts'` 检索（支持 `query`、`limit` 1..50、`includeHistory`）；`detail` 读取单条事实/实体详情（含来源、链接、版本链、别名与审计，`relationDepth:2`）。面板同时显示 embedding 匹配状态与 `Last indexed`（`lastIndexedAt`，无则 `—`）。`overview/browse/detail` 三个只读方法都先经 `resolveBrowserProject` 校验 `enabledProjects`，不写事实/向量/审计；`state` 仅返回 `{ok:true, apiKeyConfigured}`；`testEmbedding` 按 `request` 校验 baseUrl/model/dimensions 并测试连接，响应不回传 key。缺失 remote 服务时显示 `browserUnavailable` 与 CLI 提示。

## 10. 导出与 import-docs

- `exportKnowledge(root,{out,scope='active',entityIds,includeSources=true})`：按 `entities ORDER BY type,name,id` 与每实体 `facts ORDER BY predicate,recorded_at,id` 输出确定性 Markdown；头 `# Knowledge Export`、schema/embedding/scope 元信息；实体节含 `type/status`、每条 `predicate: value — detail [来源: locator; locator] [status] [valid: …→…]`；`scope='all'` 含历史状态；`## Relations` 列两端都在导出范围内的事实/实体链接。只写显式 `out`（目录→`knowledge-export.md`，`.md` 文件路径原样），返回绝对/相对路径与 bytes；重复调用字节一致（幂等）。
- `importDocsKnowledge(root, paths, {limit=200,dryRun,actor})`：递归扫描 `.md/.markdown`，忽略目录 `node_modules,.git,.vitepress,dist,build,.next,coverage`；按 ATX 标题切 section（保留 fenced code block 状态，跳过空 h3+ 子节），每节一条 `kind='doc_import'` 候选，`source={kind:'file',locator:'file:<rel>:<startLine>',title:heading,excerpt:≤500}`，`text` 为 heading + 前 500 字符正文（≤2000）；`dedupeKey=sha256('doc_import\0fileHash\0heading\0startLine\0body前200')`；不调用 LLM、不直接生成事实/实体；`--dry-run` 在事务内入队后 ROLLBACK 只返回预览；同一 docs 第二次 `added=[]`、`duplicates` 对应第一次。limit 最大 2000。

## 11. Project Steward 集成

- `packages/dsh-project-steward/lib.js`：`GIT_POLICY_KEYS` 新增 `knowledge`，`defaultGitPolicyFor` 默认 `local`；`buildGitIgnoreRules` 对 `knowledge=local` 生成 `/.agents/knowledge/`（整目录忽略；向量索引不可移植，共享请用 `knowledge export` 快照）；tracked 时纳入 `groupTracked`/`gitPolicyConflicts`（如 `knowledge.db` 被跟踪则提示）。
- steward 的 `set_git_policy`/`project_steward` inspect/check 列出第 6 类 `knowledge`；`enabledProjects` 等不受影响。steward 不调用知识库，只负责忽略规则。

## 12. 旧 `dsh-llm-wiki` 退役

- 旧包 `@caleee/dsh-llm-wiki` 保留于仓库供历史回滚，不删除已发布版本/tag；README/CHANGELOG/locale 标注 **Deprecated**，说明由 `@caleee/dsh-knowledge` 取代；市场下架/新版本需用户另行授权，本轮不发版。
- 旧 `llm-wiki` skill 不再作为工作流入口；旧 docs 仅人工/一次性 `knowledge import-docs <docs/...>` 抽取候选，不自动同步、不写事实；docs 站点/导航归 `brain site`，知识治理不再由 llm-wiki 承接。
- 新知识库不读取 `.llm-wiki.toml` 的 site/clean/nav 配置；语义相关的历史文档可保留为只读资料。

## 13. 安全、限制与已知偏差

- `lib.js` 单文件（约 1700 行）而非计划中设想的 `lib/*` 模块；实现与测试共用单一导出入口，后续可机械拆分。`README` 未宣称模块目录。
- 向量填充默认在 `search`（非空查询、非 fts、已配置 embedding）中惰性补齐：单批最多 8 条（上限 32，默认 8 秒超时），不改变只读语义（向量索引是事实的派生数据）；失败行记 `failed` 不阻塞 FTS 返回；后台 worker/跨批队列仍不存在，显式 `knowledge_reindex action="embeddings"` / CLI `reindex --embeddings` 可继续补齐。
- 只读浏览器通过公开 Typert remote（`remote:knowledgeBrowser`）实现，无自建 HTTP 服务、不改 profile、不写库；宿主未挂载该服务或缺少 `@deepseek-ai/dsh-api-gateway` 时面板降级为不可用提示与 CLI 指引。
- 向量不跨模型/维度混用；`model_mismatch` / `DIMENSIONS_MISMATCH` 明确报错，需 `rebuild --confirm`。
- 单写者/并发：WAL + `BEGIN IMMEDIATE` + busy_timeout 5000；无跨进程队列/锁表；极高并发写入可能 `SQLITE_BUSY` 并转为 `KnowledgeError`。
- embedding `apiKey` 以 `.role('secret')` 存在 profile 配置中（`~/.dsh/profiles/...`），`configForms` 快照、DOM、脚本与浏览器状态都不含已保存 key；已配置状态只以布尔值下发，CLI 只从环境/参数读取；设置页不把已保存 key 放进输入框/DOM，空白保存保留原 key，可显式清除；代码/日志/审计/导出不含 key；`testEmbedding` 由 Host 使用已保存 key 或一次性输入执行并显示 Host 返回的维度/耗时，不在浏览器直连、无 CORS 约束。
- 来源摘录 500 字符上限、候选 20 条/次、候选 text 2000 字符上限；FTS trigram 查询/索引做 NFKC+小写归一化，<3 字改为 JS 归一化包含匹配（短词召回可能较宽；`similarFacts` 仍用 LIKE）。
- 语义关系端点只支持 entity/fact 节点；关系遍历深度最大 4；无跨项目全局库、无多人合并；默认不自动 rerank，仅库级 `searchKnowledge` 支持可选 `rerank` 钩子（工具与 CLI 不启用）。
- `knowledge export` 仅当前项目 SQLite 的确定性快照，不与 Markdown 双向同步；编辑导出文件不会回写知识库。
- `knowledge_get`/`search` 的 `asOf`（recorded_at≤）与 `validAt`（valid_from≤t 且 (valid_to 为空或 >t)）语义不同；`asOf` 不用于“当时有效”，请用 `validAt`。
- CLI 与插件不调用系统 `git`；`.agents/knowledge/` 的忽略交给 Project Steward；purge 清空实体/事实/候选/来源/向量等数据表，保留 DB 文件、schema 与唯一一条 `purge` 审计（之前的历史审计随清空被移除）。测试覆盖以真实临时 SQLite 进行，无外部网络依赖（embedding 用 mock HTTP）。
- 安装/配置只在 profile 中进行，插件不改用户 profile；首次发版前市场安装 spec 需等 release tag。

## 14. 测试

```sh
node --test packages/dsh-knowledge/tests/*.test.mjs
```

- `tests/lib.test.mjs`（13 项）：init/发现/门控、WAL/schema 过新拒绝/路径边界、写/合并/supersede/双时态/短查询、links/retract 审计、candidate/consolidate resolve 批量确认/100 上限/dryRun、实体软合并迁移/审计/异类拒绝、embedding 客户端（mock HTTP 5xx 重试、401/维度不符/模型切换/降级）、惰性向量补齐成功与失败、export/import-docs、purge 保留 DB 与审计、查询 NFKC/大小写归一化 + 可选 rerank 钩子（排序/未知 ID 失败）+ reindex status 的 root/dbPath/lastIndexedAt 与 `last_indexed_at` 写入。
- `tests/plugin.test.mjs`（8 项）：Config/skill、项目门控/resync、工具写入-检索流（含嵌套 cwd `knowledge_reindex` 回归、未初始化启用子项目六个读侧工具与 remote 浏览器不回落外层库）、skill/README 枚举与工具 schema 一致性及 neutral embedding 示例、capture/consolidate 工具流、turn-stopping hook（冷却/不写库/子代理跳过）、只读 remote 服务（`remote:knowledgeBrowser` 绑定、方法集合含 overview/browse/detail/state/testEmbedding、启用项目门控与读回详情）、Host-only secret 与已保存 key 连接测试（meta.role=secret、state 只报告布尔值、测试使用已存/覆盖 key 且响应不回显）。
- `tests/cli.test.mjs`（5 项）：help/version/usage/NOT_INITIALIZED、init/status（含 root/dbPath/lastIndexedAt 的 JSON 与文本输出）、write/search/get/history/dry-run、capture/consolidate/export/import-docs/purge 全流程、embedding env 降级/退出码。
- `tests/ui.test.mjs`（7 项）：client 仅用公开 UI 面/只读浏览器/无写操作/无自建路由、remote descriptor 与 strict codec/callRemote 解包、项目开关父子条目、locale 元数据、入口写入边界与文件存在/语法检查、保存的 key 不进 DOM/仅经 Host `state` 显示已配置/测试连接经 Host `testEmbedding` 并使用 `latencyMs`、空白保留与上次索引时间断言。
- 全仓门禁：`pnpm test`（含其它包）、`pnpm pack:check`、`pnpm release:check`；真实隔离 profile e2e（headless + 浏览器）见执行记录。

## 15. 设计依据

- 用户已确认决策：`.agents/plans/14-agent-knowledge-design.md` §1–§13（方案 A、Q1–Q22、数据模型、embedding/搜索、工具/审核、UI、迁移、Phase A/B/C、风险）。
- 实现计划：`.agents/plans/15-agent-knowledge-implementation.md`（含验证目标与前置风险）。
- DSH 公共协议：`agent/turn-stopping`（`dsh-agent` runtime types）；Typert remote 依据 DSH 官方 `@deepseek-ai/dsh-typert-protocol` 与 `@deepseek-ai/dsh-api-gateway` 公开协议：Host 使用 `typertRemote` 与 manual marker 声明 direct 方法、`ctx.provide('remote:<namespace>', service)` 注册，Client 用 `ctx.remote.$mount` 挂载 descriptor；网关要求 Host `serviceKey` 与注册服务键一致（`remote:<namespace>`）、输入 codec 为 `strict`、SRC 方法不接受默认参数且参数名必须与请求字段一致（本包统一 `request`，网关按 Host 形参派生 wire 名），client 收到的 `RemoteResult` 需解包 `{ok,value}`。
- 相邻插件实现：`packages/dsh-project-steward/{index,lib,client}.js`（工具注册、volatile 配置、AgentToolRegistry、skill provider、settings UI）；`packages/dsh-commit-message/{package.json,client.js}`（manifest、inject、settings 表单）。
