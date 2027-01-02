# @caleee/dsh-knowledge

![Agent 原生的项目知识库：启用项目、FTS 检索、来源与可选 embedding](docs/preview.svg)

DeepSeek Harness（DSH）**市场型**插件：项目本地的、agent 原生的知识库。把**值得长期保留的决策、约束、根因与事实**及来源存进 `.agents/knowledge/knowledge.db`（SQLite），通过 `knowledge_*` 工具与 `knowledge` CLI 查询；**不**维护人工 Markdown 知识文档树，也不替代 codegraph 的代码结构图谱。

- **嵌入式内核**：`node:sqlite` + FTS5（trigram；短词走 LIKE 回退）+ `sqlite-vec` 扩展；无需常驻服务。
- **agent 写入、可审计**：事实必须有来源（`kind` + `locator`，摘录 ≤500 字符）；`supersede` / `contested` / `retract` 全部留审计；`capture` 只入候选，审核（create / merge / supersede / reject / defer）后可追溯。
- **双时态**：`recorded_at`（事务时间）与 `valid_from` / `valid_to`（真实有效时间）分开；`asOf` / `validAt` 可看历史视图。
- **混合检索**：FTS5 始终可用；配置 profile 级 embedding 后 `search` 可做向量 + FTS 的 RRF 融合。embedding 未配置/失败时明确返回 `disabled` / `degraded` / `model_mismatch`，绝不静默混用不同模型的向量空间。
- **按项目启用**：设置页（Plugins → Knowledge）勾选工作区目录或其父目录；默认**全部关闭**，未启用项目不暴露 `knowledge_*` 工具，`turn-stopping` 提醒也静默。`knowledge` skill 始终可发现，正文说明需要先启用项目。
- **只提醒，不自动写**：`agent/turn-stopping` 在同一冷却期（15 分钟）内最多发一条 steer 提醒；仅当本轮调用过写/执行类工具且未调用 knowledge 写工具时；**永远不自动写入事实**。
- **共享 CLI**：`knowledge` 命令与插件共用 `lib.js`；CLI 只读环境变量（或参数）的 embedding 配置，不读/不改 DSH profile。

> **取代前身 `@caleee/dsh-llm-wiki`**：旧包从未发布市场条目或 release tag；新项目请直接安装本插件，旧 Markdown 文档按[迁移](#从旧-llm-wiki-迁移)一次性导入为候选。

## 安装（GitHub 分发，不发 npm 包）

```sh
# 固定 release tag（首次发布后）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-knowledge@<version>&path:/packages/dsh-knowledge"
# 固定 commit
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-knowledge"
# 本地开发 link
dsh plugin --profile <profile> add link:$PWD/packages/dsh-knowledge
# 移除
dsh plugin --profile <profile> remove @caleee/dsh-knowledge
```

安装/切换后重启对应 DSH 会话（或新建会话）。本仓是 monorepo，Git 安装必须带 `path:/packages/dsh-knowledge`。运行要求：`engines.node` `^24.22.3 || >=26.13.1`（需要 `node:sqlite`）、DSH `>=0.4.0-rc.2 <0.5.0`；`sqlite-vec@0.1.9` 是普通 npm 依赖，原生二进制不在插件 tarball 内，而是由 `sqlite-vec` 的 `optionalDependencies` 按 `os`/`cpu` 自动安装（缺失时降级为纯 FTS5，见[兼容性与平台](#兼容性与平台)）；本插件自身**不**调用系统 `git`（`knowledge` CLI 的 `import-docs` / `export` 只读写文件）。

## 30 秒上手

1. 在设置页（Plugins → Knowledge）勾选项目目录（或其父目录）并保存；默认不启用任何项目。
2. 初始化知识库（可选，首次 `knowledge_write` / `capture` 也会自动建库）：
   ```sh
   knowledge init --root <project>
   ```
3. 让 agent 查重后用 `knowledge_write` 写入已确认事实，或 `knowledge_capture` 投入候选后 `knowledge_consolidate` 审核。每个事实必须带来源；缺省来源可用当前 session（由工具自动补）。
4. 代码结构/符号/调用链/影响面问题走 **codegraph**，不要写进知识库；本库只存“为什么/约束/事实”，`links` 是语义关系（`depends_on`、`constrains`、`supersedes` 等），不是 AST 调用边。
5. 可选配置 profile 级 embedding（见下）；未配置也可用 FTS5 检索。

## 配置（profile 级，volatile）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabledProjects` | `[]` | 项目目录绝对路径数组；父目录覆盖子目录；空 = 不暴露工具与捕获提醒（`knowledge` skill 仍可发现） |
| `embeddingBaseUrl` | `''` | OpenAI 兼容 `POST {baseURL}/embeddings`；空 = 不用向量；示例 `http://127.0.0.1:11434/v1` |
| `embeddingApiKey` | `''` | 仅保存在 profile 配置中（`.role('secret')`，不下发浏览器），不写项目库/审计/日志 |
| `embeddingModel` | `''` | 模型 id，如 `<embedding-model>`（选择当前端点实际启用的模型） |
| `embeddingDimensions` | `''` | 可选期望维度（数字或数字字符串）；空 = 首次响应探测并 pin |

- embedding 配置是 **profile 级一份全局配置**（所有启用项目共享指向同一服务/模型配置）；每个项目库自己在 `meta` pin `embedding_model` + `embedding_dim`。换模型或换维度后旧向量不会被悄悄重算：检索返回 `model_mismatch` 并降级到 FTS；必须显式 `knowledge_reindex { action: "rebuild", confirm: true }`（或 `knowledge reindex --rebuild --yes`）。
- 设置页保存/测试连接：已保存的 API key 不回显到界面、也不下发到浏览器（`.role('secret')`），输入框留空保持旧 key，可显式清除。测试连接由 DSH Host 使用已保存 key（或本次输入的一次性 key）执行，只发一次 `POST {baseURL}/embeddings`，不经过浏览器直连、不受 CORS 影响；成功显示维度、成功/失败均显示耗时（`· N ms`），仅用于验证 URL/key/模型并不写库/不保存 key，失败不影响保存的配置。
- CLI 的 embedding 只读环境变量或参数：`KNOWLEDGE_EMBEDDING_BASE_URL`、`KNOWLEDGE_EMBEDDING_API_KEY`、`KNOWLEDGE_EMBEDDING_MODEL`、`KNOWLEDGE_EMBEDDING_DIMENSIONS`（或 `--embedding-base-url` 等）。CLI **不**读取/写入 DSH profile。
- 向量缺失时：配置了 embedding 且查询非空（`mode` 非 `fts`）的 `search` 会先惰性补齐单批最多 8 条缺失/stale/failed 事实的向量（内部上限 32，不作为 Config/CLI 选项暴露；单批默认 8 秒超时）；失败会把相关行标为 `failed` 并继续返回 FTS 结果，不阻塞检索。`reindex embeddings` 也补齐缺失/stale/failed，`rebuild` 删除并重建全部 active+contested 事实向量（需 `confirm: true`）。`status` 显示 `vector.status` 与各项计数。

## `knowledge_*` 工具（8 个）

所有工具按会话工作目录匹配 `enabledProjects`（父目录覆盖子目录）；未启用项目返回可读结果 `{"ok":false,"error":"knowledge 未在当前项目启用：请在插件设置页勾选该项目。"}`（`CONFIG_NOTE` 原文）而非抛错。工具输出为 JSON 字符串（`output.schema = {type:"string"}`）。

| 工具 | 作用 | 关键参数 / 备注 |
|---|---|---|
| `knowledge_search` | FTS5 / 向量 / RRF 混合检索 | `query`、`mode`（`auto`/`fts`/`vector`/`hybrid`）、`limit`、`entity`、`type`、`status`、`includeHistory`、`asOf`、`validAt`、`withRelations` |
| `knowledge_get` | 一个事实/实体的详情（来源、别名、关系、版本链、审计） | `id` 或 `entity`；`include`、`relationDepth`（0–4）、`asOf`、`validAt`、`includeAudit` |
| `knowledge_write` | 原子写入实体/事实/语义关系/软撤回 | `entity`/`entities`、`fact`/`facts`、`links`、`mode`（`coexist`/`supersede`/`contested`）、`retract`、`dryRun`、`confirm`；`retract` 或 >20 条需 `confirm:true`（可先 `dryRun`） |
| `knowledge_capture` | 把待审候选投入收件箱（不直接成为事实） | `items`（≤20 条，每条 `text` ≤2000、必须有来源、可选 `kind`/`payload`）；按 `dedupe_key` 幂等去重 |
| `knowledge_consolidate` | 审核候选 / 实体合并 | `action:"list"` 返回 `{total,pending,candidates}` 并附相似现存事实；`action:"resolve"` 接收 `decisions`（`create`/`merge`/`supersede`/`reject`/`defer`），写审计；`action:"merge_entities"` 用 `targetId` + `sourceIds`（≤20）软合并同类型实体，先 `dryRun:true`、执行需 `confirm:true`，迁移事实/链接/别名并写审计 |
| `knowledge_history` | 事实或实体的版本链与审计摘要 | `factId` 或 `entityId`；`asOf`、`limit` |
| `knowledge_export` | 确定性 Markdown 快照（按实体分组，含来源与关系） | 必填 `out`（目录或 `.md` 路径）；`scope:"active"|"all"`、`entityIds`、`includeSources`；不是双向同步 |
| `knowledge_reindex` | 查看/补齐/重建向量索引 | `action:"status"|"embeddings"|"rebuild"`；`status` 含 `root`/`dbPath`/`lastIndexedAt`；`rebuild` 需 `confirm:true` |

写入约定（工具描述与 skill 都会提示）：

- 事实字段：`entityId | entity:{type,name}`、`predicate`、`value`、`detail?`、`source | sources`（kind/locator/excerpt ≤500；缺省用当前 session）、`validFrom/validTo?`、`confidence?`（0..1）、`mode`、`supersedes?`。
- 默认按 `entity + predicate + value` 去重并合并来源；`mode:"supersede"` 把旧 active 版本置为 `superseded`；`mode:"contested"` 把冲突事实双方标记 `contested`；`retract` 为软撤回（保留审计）。
- `knowledge_capture` 只入候选；`consolidate` 的 `create`/`merge`/`supersede` 若 base 校验失败（缺来源等）返回 `INVALID_DECISION` 并保留 pending；`reject`/`defer` 不需要额外确认。一次写入 >20 条或 `retract` 需要 `confirm=true`。
- 工具永远不自动执行 `apply` 式的写库：除显式 tool 调用的 action 外，只有 `turn-stopping` 提醒 steer（不写库）。

## `knowledge` CLI（与插件共用内核）

```sh
knowledge init [--root <dir>]
knowledge status [--json]
knowledge search <query> [--mode auto|fts|vector|hybrid] [--limit N] [--status s1,s2]
                 [--entity <ref>] [--type <type>] [--include-history] [--as-of TIME] [--valid-at TIME]
                 [--with-relations] [--json]
knowledge get <id|entity:type/name> [--include sources,links,history,aliases] [--relation-depth N]
              [--as-of TIME] [--valid-at TIME] [--json]
knowledge write --input <json|-> [--dry-run] [--json]
knowledge capture --input <json|-> [--json]
knowledge consolidate list [--limit N] [--json]
knowledge consolidate resolve --input <json|-> [--yes] [--json]
knowledge consolidate merge-entities --input <json|-> | --target <entityId> --source <entityId>... [--reason <text>] [--dry-run] [--yes] [--json]
knowledge history <factId|entityId> [--as-of TIME] [--limit N] [--json]
knowledge export --out <dir|file.md> [--scope active|all] [--entity <id>]... [--no-sources] [--json]
knowledge reindex [--embeddings] [--rebuild --yes] [--json]
knowledge import-docs <path...> [--limit N] [--dry-run] [--json]
knowledge purge --yes [--json]
```

- `--root` 指定项目根；不传时从 cwd 向上查找 `.agents/knowledge/knowledge.db`。
- `--input` 接受文件路径或 `-`（stdin JSON）；不是内联 JSON 字符串。
- `--json` 输出机器可读 JSON；默认文本摘要。退出码：0 成功、1 错误、2 参数/用法错误（详见 `docs/DETAIL.md`）。
- `import-docs <path...>` 只读取 Markdown 标题/段落/链接，向 `candidates` 写入 `doc_import` 候选（`file:line` 作为来源），**不调用 LLM、不直接生成事实**；幂等（内容 hash 去重）；忽略 `.vitepress/`、`node_modules/`、`.git/` 等。
- `export` 只写显式 `--out`；`purge --yes` 清空库内实体/事实/候选/向量/来源等数据并保留 SQLite 文件、schema 与一条 `purge` 审计记录，需 `--yes`（普通删除/撤回请用 write 的 `retract`）。
- CLI 不读取 DSH profile；`import-docs`/`export` 不改 `.gitignore`、不提交、不推送（`.agents/knowledge/` 默认由 Project Steward 的 `knowledge=local` 策略忽略）。

## 设置页 UI 与只读浏览器

设置页（`plugins.bundle.config` / `plugins.row.config`）包含：

1. **启用的项目**：工作区路径快速勾选 + 已配置目录列表与移除 + 目录选择器添加；父目录条目覆盖子目录（取消勾选子项不会误删父级条目；若父条目覆盖工作区则显示其覆盖状态）。
2. **Embedding（profile 级全局）**：Base URL、API key（password 输入）、模型 id、可选维度；保存与“测试连接”。API key 不回显到界面：已保存时显示“已配置”，输入框初始为空，留空保存保持原 key；可点“清除已保存的 key”。测试连接优先用输入框中的 key，否则用已保存 key，只发一次 `POST {baseURL}/embeddings`，成功显示维度、成功/失败均显示耗时（`· N ms`），不写库/不保存 key。
3. **只读知识浏览器**：见下。

**只读知识浏览器**：设置页通过 DSH 公开的 Typert remote 协议（`ctx.remote.$mount` → `remote:knowledgeBrowser`）读取 Host 的 `KnowledgeBrowserService`，不启动自建 HTTP 服务。可在启用项目之间切换、输入关键词（空 = 最近事实）、勾选是否包含 superseded/retracted 历史；结果列表只走只读 FTS5 检索，点击事实查看详情、来源、语义关系与版本历史；同时显示库 pin 的 embedding 模型/维度与当前配置是否匹配（不匹配提示需 `knowledge_reindex rebuild`）及上次索引完成时间（`Last indexed`，从未索引显示 `—`）。Host 的 `overview/browse/detail` 三个只读方法只接受已启用项目（`enabledProjects` 校验，父目录覆盖子目录），未初始化库时显示提示，所有返回不写事实/向量/审计；另有 `state`（仅返回 API key 是否已配置，不回传 key）与 `testEmbedding`（Host 侧测试连接，不回传/不记录 key）。若宿主缺少该远程服务或未注入 `@deepseek-ai/dsh-api-gateway`，面板显示 `browserUnavailable` 并附 `knowledge status/search/get` CLI 指引。

## 从旧 llm-wiki 迁移

旧 `llm-wiki`（skill、CLI 与 `@caleee/dsh-llm-wiki` 插件）已退役，由本插件取代；它**从未发布**市场条目或 release tag，不支持市场安装或版本回滚。旧 docs 站点不自动同步：

```sh
knowledge init --root <project>
knowledge import-docs <old-docs-dir>...   # 只生成候选，不调用 LLM、不直接写事实
knowledge consolidate list --root <project>
# 让 agent 用 knowledge_consolidate 审核 create / merge / supersede / reject / defer
```

导入是幂等的（按内容 hash 去重），来源记录为 `file:line`；站点构建/导航继续由 `brain site`（VitePress）负责，知识库不管理 docs 站点、导航或 MkDocs。

## 兼容性与平台

- **DSH**：`>=0.4.0-rc.2 <0.5.0`（`engines.dsh` 与两个 DSH peer 依赖范围一致）；**Node**：`^24.22.3 || >=26.13.1`（需要内置 `node:sqlite` 与扩展加载能力）。
- **sqlite-vec**：`sqlite-vec@0.1.9` 是普通 npm 依赖；原生二进制不在插件 tarball 内，由 `sqlite-vec` 的 `optionalDependencies` 按 `os`/`cpu` 安装。`sqlite-vec@0.1.9` 提供的 5 个平台二进制：`darwin-x64`、`darwin-arm64`、`linux-x64`、`linux-arm64`、`win32-x64`（对应 `sqlite-vec-*` 平台包）。
- **降级行为**：在不支持的平台/架构，或原生平台包缺失（如 `npm install --omit=optional`、安装不完整）时，插件不会崩溃：初始化、事实写入、FTS5 检索、`status` 继续可用；`search`（含 `mode=vector` / `hybrid`）仍返回 FTS5 结果并在 `vector.status=unavailable` 中给出原因，`mode=vector` 另附“向量不可用，已降级 FTS5”；`reindex --embeddings` / `--rebuild` 返回 `VECTOR_UNAVAILABLE` 错误且不发起 embedding 请求。未配置 embedding 时向量状态为 `disabled`。
- **已知缺口**：`win32-arm64`、`darwin-ia32`、`linux-ia32`、Linux armv7、FreeBSD/OpenBSD/SunOS/Android 等组合没有预编译二进制；平台包只声明 `os`/`cpu`、无 `libc` 字段，Alpine/musl 等非 glibc 环境未声明支持、未实测。
- **验证范围**：实机验证环境为 **macOS arm64（Darwin arm64）/ Node v26.15.1 / npm 11.21.3 / pnpm 10.34.5**（tarball 全新安装 + 原生加载）；不支持平台与缺少平台包为隔离模拟；`darwin-x64`、`linux-x64`、`linux-arm64`、`win32-x64` 仅按上游包元数据静态核对，**未逐平台实机验证**。CLI 是纯 Node ESM，不依赖 POSIX shell 命令；Windows 上可直接 `node bin/knowledge.js ...` 或使用包管理器生成的 shim（PowerShell/cmd 中 GitHub 安装 URL 的 `<`、`>`、`#`、`&` 注意加引号），但 Windows 端到端未实测。
- 插件版本以 GitHub tag/commit 发布，**不发 npm 包**；升级后重启 DSH 会话使新版本生效。

## 与其它插件的边界

- **codegraph**：代码结构、符号、文件、调用路径、影响面 = codegraph；决策/约束/根因/事实/来源 = knowledge。knowledge 不存 AST/调用图/源码，不依赖 codegraph。
- **Project Steward**：负责 AGENTS/README/index、`.agents/plans`、官方脚手架记录、Git 策略；`.agents/knowledge/` 默认加入其 `knowledge=local` 忽略类（整目录忽略）。steward 不读取/不调用知识库。
- **dsh-pipeline**：开发流程与门禁；知识库不属于流程状态机。`turn-stopping` 提醒只给主会话，子代理静默，绝不阻塞/自动写入。
- **dsh-llm-wiki / llm-wiki skill**：已退役，由本插件取代；旧 docs 站点不自动迁移/同步。一次性迁移用 `knowledge import-docs <docs/...>` 入候选，再由 agent 审核写入；站点构建/导航由 `brain site`（VitePress）负责，知识库不管理 docs 站点、导航或 MkDocs。
- **前身 `@caleee/dsh-llm-wiki`**：从未发布市场条目或 release tag，不提供回滚；源码仅作为历史参考，新项目请安装本插件。

## 数据位置与 Git

- 每个项目独立库：`<project>/.agents/knowledge/knowledge.db`（+ SQLite `-wal`/`-shm` 与派生 `vec0` 影子表）。项目根优先取 `enabledProjects` 中覆盖 cwd 的最具体条目；未命中时由已有 `.agents/knowledge/knowledge.db` 或 `.git` 决定，回退 cwd；不在 `.agents/knowledge/` 之外的路径写入。
- `.agents/knowledge/` 默认被视为**本机数据**：Project Steward 的 `gitPolicy.knowledge` 默认 `local`（忽略 `/.agents/knowledge/`）；要跨机共享请用 `knowledge export` 生成确定性 Markdown 快照，而不是提交 SQLite 文件。可通过 `set_git_policy key="knowledge" value="track"` 显式改为 track（不推荐，向量索引不可移植）。
- 知识库自身不写 `.gitignore`、不调用 git、不 commit/push。

## 安全与限制

- embedding API key 以 `.role('secret')` 只存 profile 配置，Host 不下发到浏览器/配置快照；设置页只收到是否已配置，测试连接由 Host 使用已存 key 或一次性输入执行；CLI 只读环境变量；错误信息脱敏（不打印 key/Authorization/baseURL 凭据）。
- 来源摘录 ≤500 字符（`MAX_EXCERPT`）；候选一次 ≤20 条（`MAX_CAPTURE_ITEMS`）；`capture` 文本 ≤2000 字符。
- 检索默认只返回 `active` + `contested`；`includeHistory:true` 才含 `superseded`/`retracted`；`asOf` 是事务时间视图，`validAt` 是有效时间视图（同时给则都是条件）。只读浏览器列表固定使用 `mode:'fts'` 以保证只读且不受 embedding 请求影响。
- FTS5 使用 trigram tokenizer；索引文本与查询共享 NFKC + 小写归一化（`normalizeSearchText`，schema v2 会自动重建已有 FTS 索引），因此全角/大小写差异可命中。任一查询词长度 <3（或整句 <3）时回退为 JS 侧归一化文本包含匹配（不是 SQL LIKE）；`similarFacts` 仍用 LIKE 做候选相似提示。`search mode:"hybrid"` 需要 embedding 可用，否则返回可用 FTS 结果并标明降级；`vector` 不可用时不返回空结果假象。
- 已知限制：只读浏览器依赖宿主提供公开的 Typert remote 服务（缺失时降级为提示+CLI 指引，不伪造数据）；不提供跨项目全局库；不提供多人合并/同步；默认不自动 rerank——库级 `searchKnowledge(root, params, { rerank })` 提供可选钩子（接收 RRF 融合后的候选，可重排或改 score，须返回候选/ID 数组，未知 ID 抛 `INVALID_ARGS`），工具与 CLI 不启用；一条事实的语义关系只支持 entity/fact 节点；`knowledge_get` 的 `relationDepth` 为 0–4；SQLite 单写并发靠 `BEGIN IMMEDIATE` + `busy_timeout=5000`。
- 插件不依赖第三方插件或外部 skills；运行时只依赖 DSH 官方 peer 包与 `sqlite-vec`；`node:sqlite` 来自 Node。

## 测试

```sh
node --test packages/dsh-knowledge/tests/*.test.mjs
```

`tests/lib.test.mjs`（核心库 13 项，临时真实 SQLite，含多连接并发 WAL 与 schema 过新拒绝、查询归一化与 rerank 钩子；embedding 用本地 mock HTTP）、`tests/plugin.test.mjs`（mock ctx 8 项，工具门控、skill/README 枚举与工具 schema 一致性、hook、工具全流程含嵌套 cwd reindex、启用项目根优先与未初始化子项目读侧不回落外层库、只读 remote 服务、Host-only secret 与已保存 key 连接测试、neutral embedding 示例）、`tests/cli.test.mjs`（5 项，含 `status` 的 root/dbPath/lastIndexedAt）与 `tests/ui.test.mjs`（7 项，含 remote descriptor、设置页行为、API key 不回显/仅显示已配置/测试连接走 Host/耗时/上次索引时间）共 33 项。全仓门禁：`pnpm test`、`pnpm pack:check`、`pnpm release:check`。

## 相关文档

- [docs/DETAIL.md](docs/DETAIL.md)：数据模型、函数与状态、工具/CLI/钩子实现、Typert 只读远程浏览器与详细限制。
- [skill/SKILL.md](skill/SKILL.md)：给 agent 的使用规范（查重→写入/候选→审核/来源/版本/边界）。
