---
name: knowledge
description: DSH 原生项目知识库：用 knowledge_* 工具与 SQLite+FTS5 保存/检索经确认的决策、约束、根因与事实（双时态、来源、语义关系、候选审核）；代码结构/调用链请用 codegraph。
user-invocable: true
---

# knowledge — agent 原生项目知识库

项目需要先由用户（或管理员）在 DSH 插件设置页启用；未启用时 `knowledge_*` 工具不会出现在工具列表里，本 skill 仍可被读取用于说明。

## 何时使用

- 查：开始一项任务前想确认既有决策、约束、约定、根因、环境事实；或用户问「之前为什么这么做」。
- 写：产生了**经确认的、未来其他会话仍会需要**的决策、约束、根因、事实、偏好，或用户明确要求记住。
- **不写**：一次性的进度、待办、Raw 过程日志、未验证的猜测、可从当前代码直接读出的结构事实（那属于 codegraph）、秘密/凭据/token。

工具与项目开关：

- `knowledge_search`：检索（`mode` 可 `auto` / `fts` / `vector` / `hybrid`）；未配置 embedding 走 FTS5，配置后用 RRF 混合向量召回，返回来源摘要、状态与向量状态。
- `knowledge_get`：读取实体/事实详情、来源定位、版本链、别名与语义关系。
- `knowledge_write`：直接写入已确认的实体/事实/来源/关系/别名；`mode` 可 `coexist`、`supersede`、`contested`；`retract` 需 `confirm: true`（`merge` 属于 `knowledge_consolidate` 的审核动作或 `merge_entities` 实体软合并）。
- `knowledge_capture`：把候选写入 inbox（≤20 条/次），不直接改事实。
- `knowledge_consolidate`：`action: "list"` 看待审核候选；`action: "resolve"` 用 `create` / `reject` / `defer` / `merge` / `supersede` 审核；`action: "merge_entities"` 用 `targetId` + `sourceIds` 软合并同类型实体（先 `dryRun: true`，执行需 `confirm: true`）。
- `knowledge_history`：查看事实版本链、状态变化与审计。
- `knowledge_export`：显式输出 Markdown 快照（不是事实源，不是双向同步）。
- `knowledge_reindex`：`action` 为 `status` / `embeddings` / `rebuild`；换 embedding 模型或维度必须 `rebuild` 且 `confirm: true`。

## 边界

- **codegraph**：代码符号、文件、调用链、影响面、代码结构 → codegraph。本库只存「为什么、约束是什么、发生过什么」的事实与语义关系，不存 AST/import 边/逐行源码；不要把代码结构复制进来。
- **DSH 任务树 / pipeline**：过程与进度放在任务树/计划；这里只存值得跨越会话保留的结论与事实。
- **Project Steward**：文件系统治理（AGENTS.md、README、.agents/plans、Git 策略）归 steward；知识库存放于项目 `.agents/knowledge/`，由 Project Steward 默认 localOnly 忽略，通常不进 git。
- **llm-wiki（旧）**：不再承担运行期知识工作流；旧 docs 若需一次性抽取，可由 CLI `knowledge import-docs` 导入候选，再人工/agent 审核。本库不维护 docs 站点。

## 查重与写入流程

1. 写入前先 `knowledge_search` 查重（换关键词再试一次）；有相关条目就 `knowledge_get` 看版本与来源。
2. 事实必须带来源：`kind` + `locator`；尽量把代码/文档/命令位置写具体（如 `path:line`、URL、命令），`excerpt` 只放精简摘录（≤500 字符会被截断），带 `fetched_at`。
3. 同一实体+谓词：
   - 仍成立：不重复写；需要补充时合并到同一事实/实体。
   - 新值取代旧值：`supersede`（旧值保留在版本链）。
   - 双方都有依据且未决：标 `contested`。
   - 撤回：`retract` 并写原因（需确认）。
4. 不确定、未验证或只是线索的内容 → `knowledge_capture` 进候选，由 agent 审核（`knowledge_consolidate`）后转正。`knowledge_consolidate` 的 create/merge 决策等于写入，需先看候选与来源。
5. 用语义关系（`related_to`、`depends_on`、`supersedes` 等）连接实体/事实；不要把调用边写成关系。
6. 只在写入确有把握时使用 `knowledge_write`；任何失败都返回 `{ok:false,error}`，按错误信息修正参数，不要伪造成功。

## 捕获提醒（turn-stopping）

- 会话有写入/执行类动作、且本轮没有调用 knowledge 写工具时，结束前可能收到一条简短提醒：用 `knowledge_search` 查重后，再决定是否 `knowledge_capture` / `knowledge_consolidate` / `knowledge_write`；没有值得保留的内容就忽略。
- 提醒不会自动写入，也不能自动相信模型臆测；每轮最多一次，并有冷却时间。

## 时间与视图

- `asOf` 看事务时间（当时库知道什么）；`validAt` 看真实世界有效时间（事实在那时是否成立）。
- 默认只返回 active + contested；查历史用 `includeHistory: true`（或 `knowledge_history`）。

## CLI

同一套 lib 提供 `knowledge` 命令（`node packages/dsh-knowledge/bin/knowledge.js`，安装后也可直接 `knowledge`）：

```bash
knowledge init
knowledge status --json
knowledge search "关键词" --json
knowledge write --input facts.json
knowledge capture --input candidates.json
knowledge consolidate list
knowledge export --out .agents/knowledge/export
knowledge reindex --embeddings
knowledge import-docs docs/  # 只入候选
```

CLI embedding 配置只读 `KNOWLEDGE_EMBEDDING_*` 环境变量或命令参数；不读取、不修改 DSH profile 配置。插件内 embedding 配置在 DSH 插件设置页填写。

## 嵌入与降级

- 未配置 embedding 时 FTS5 仍可用；配置后 `knowledge_search` 会在非 fts 查询时对缺失/过期向量按批惰性补齐（默认 8 条、8 秒超时），失败自动降级 FTS5；需要显式补齐或换模型/维度后重建时用 `knowledge_reindex`。embedding 服务地址、模型与维度由用户在插件设置中配置；选择该端点实际启用的模型，不要猜测。
- 向量状态会显示 `ready` / `degraded` / `model_mismatch` / `unavailable`；模型/维度不匹配不会混用向量空间，需显式重建。
