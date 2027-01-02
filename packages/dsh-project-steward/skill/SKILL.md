---
name: project-steward
description: DSH 工程文件系统管家。新建/接手项目、治理非代码工程文件（README、AGENTS.md、关键目录文档、.agents/plans、.gitignore 受管区块）、记录官方脚手架、维护计划续作时使用。
user-invocable: true
---

# project-steward — DSH 工程文件系统管家

目标：用 DSH 自己的方式维护项目的**非代码治理层与 agent 文档层**。只做 DSH，不维护 `.claude/` 软链或其他 agent 的兼容副本。管理范围包括：

- 根 `AGENTS.md`、`README.md`；
- 关键目录的 `README.md`、`AGENTS.md`、`index.md`；
- `.agents/plans/`（计划索引、编号计划、状态、归档、执行记录与续作）；
- `.agents/skills/`（可选）、`.agents/steward.json`；
- `.ignore` 系列中的 `.gitignore` 受管区块、`.gitattributes`、`.editorconfig`；
- 官方语言脚手架的指引、记录与核对（**不执行**脚手架）。

**边界**：代码、依赖、lockfile、构建产物归语言工具链和官方脚手架/官方文档；本插件不生成代码模板、从不 `git commit/push`；`git add` / `git rm --cached` 只在检测出待处理清单、用户明确确认后通过 `reconcile_git` 执行；不自动撤销已跟踪文件、不生成 LICENSE 法律文本、不改 `.git/` 内部、不碰 `.env*` 值。初始化/修改前先预览并征得用户确认。

## 工具

- `project_steward`：`inspect` / `check` / `plan` / `apply` / `recipe` / `record_scaffold` / `set_git_policy` / `reconcile_git`
- `project_plan`：`list` / `next` / `create` / `set_status` / `append_log`

工具与技能只在插件设置页启用的项目里可用（默认全部关闭）。若不可用，提示用户在 **设置 → 插件 → project-steward** 中勾选项目，不要让用户手改 profile 配置。

## 工作流

### 1. 接手或初始化项目

1. `project_steward { action: "inspect" }`：盘点 `keyDirs`、文档完整度、Git 策略/跟踪状态/冲突、语言栈、缺失的脚手架记录。
2. 需要审计时 `action: "check"`，把 error 与 warning 分开看。
3. `action: "plan"` 预览将要创建/更新的文件（只读，不会写入）。
4. 得到用户确认后 `action: "apply", confirm: true`：
   - 只创建缺失文件，不覆盖已有 `README.md`/`AGENTS.md`/`index.md` 等；
   - 创建 `.agents/steward.json`，更新 `.gitignore` 的 Project Steward 受管区块（不整目录忽略 `.agents/`）；
   - **变更 `.gitignore` 受管区块后**会检测当前项目 Git 状态，并在返回的 `gitReconcile` / 报告中列出待用户确认的索引操作（`untrack` = `git rm --cached` 保留本地文件；`track` = `git add`）。`apply` 本身不会执行这些操作；
   - 绝不提交、推送或执行脚手架。
5. 关键目录：根 `AGENTS.md` + `README.md` 必填；每个 `keyDirs` 需要 `README.md`（面向人）、`AGENTS.md`（局部规则，无局部规则可继承上级）、`index.md`（入口/子目录导航，小目录内容少时可在 README 兼索引，但 `check` 要求文件存在）。`keyDirs` 缺省自动取根下直接子目录（排除隐藏/构建目录），可在 `.agents/steward.json` 精确配置。

### 2. 语言栈：官方脚手架与官方文档

- 先用 `project_steward { action: "recipe" }`（或 `stack: "node" | "python" | "go" | "rust"`）读取对应指引；没有内置 recipe 时查官方文档（可先 Context7），不要凭记忆手写生成器配置。
- 脚手架由用户/agent 在该语言官方工具链中执行；本插件不运行 `pnpm`/`uv`/`cargo` 等命令。
- 完成后调用 `project_steward { action: "record_scaffold", stack, tool, command, docs, version?, notes?, targetRoot? }` 记录实际使用的官方脚手架、实际命令、官方文档 URL 与版本。不编造记录。
- `check` 对检测到的语言栈（`package.json`、`pyproject.toml`/`uv.lock`、`go.mod`、`Cargo.toml`）缺记录给 warning；这是核对门禁，不硬拦截代码编辑。
- 作用域：`keyDirs` 由项目配置或自动探测；`apply` 生成的模板是初始占位，后续由用户/agent 填充真实内容。

### 3. Git 纳入/忽略策略

- `.agents/steward.json` 的 `gitPolicy` 控制六类治理/agent 文件，默认全部 `local`（不进 Git）：
  - `rootAgents`（根 `AGENTS.md`）
  - `nestedAgents`（关键目录/任意子目录 `AGENTS.md`）
  - `plans`（`.agents/plans/`）
  - `skills`（`.agents/skills/`）
  - `knowledge`（`.agents/knowledge/`，项目知识库 SQLite）
  - `state`（`.agents/steward.json`）
- 常规工程文件（`README.md`、`index.md`、`LICENSE`、`VERSION`、`.gitignore`、`.gitattributes`、`.editorconfig` 等）默认由项目正常跟踪；本插件不管理其忽略。
- **已有追踪状态优先**：初始化时，若某类 agent 文件已被 Git 跟踪，默认策略推导为 `track`；不会因为插件初始化而把它们取消跟踪或加入忽略。
- 修改某类：`project_steward { action: "set_git_policy", key, value: "local" | "track" }`，然后 `apply confirm=true` 同步 `.gitignore` 受管区块。`track` = 不写该类的忽略规则；`local` = 写忽略规则。`local` 但文件已被跟踪时不会自动 untrack（会报冲突/警告）。
- **Git 索引处理必须由用户确认**：`apply` 后如果 `gitReconcile.actions` 非空，先向用户展示完整操作清单与影响（`untrack` 会从暂存索引移除但保留本地文件；`track` 会把未跟踪文件加入暂存区），然后询问用户是否处理（可用 `ask_user_question`）。只有用户明确同意后，才能调用 `project_steward { action: "reconcile_git", confirm: true, token: "<gitReconcile.token>" }`；用户拒绝、未回答或要求稍后处理时，不调用 `reconcile_git`，文件与索引保持原样。`token` 缺失/不匹配表示项目状态已变化，必须重新预览并再次确认。也可先用 `action: "reconcile_git"`（不带 confirm）获取最新清单和 token。`reconcile_git` 只执行清单中的 `git rm --cached` / `git add`，从不提交、推送或覆盖工作区文件。
- 不整目录忽略 `.agents/`：忽略区块按类生成（`**/AGENTS.md` / `!/AGENTS.md` / `/AGENTS.md` / `/.agents/plans/` / `/.agents/skills/` / `/.agents/knowledge/` / `.agents/steward.json` 视策略而定）。不要手工拆改受管区块，用插件同步。
- 不在设置页伪造逐项 Git 开关：项目内配置在 `.agents/steward.json`；工具可以读/写它并同步 `.gitignore`。

### 4. `.agents/plans` 持久化计划

- `project_plan { action: "list" }` 查看索引/文件；`next` 返回最新未完成计划路径、状态与内容（长文会截断并提示读取完整文件）；`create { title, business?, slug?, content?, status? }` 创建编号计划（默认 `进行中`，扁平 `NN-slug.md`，传 `business` 才用子目录）；`set_status { path, status }` 更新状态与索引（`已归档`/`已废弃` 移到 `.agents/plans/archived/`）；`append_log { path, line }` 向 `## 执行记录` 追加 `- YYYY-MM-DD | ...`。
- 状态：`待办` / `进行中` / `已完成` / `已归档` / `已废弃`。多个进行中可并行；续作时先读最新未完成计划的进度表与执行记录，再继续。
- 计划文件是事实源（普通 Markdown）；`.agents/steward.json` 只存机器状态、Git 策略与脚手架记录，不存计划步骤。
- `agent/created` 时，对启用项目的主会话若存在未完成计划，插件会自动注入一条简洁续作上下文（路径/状态/标题）；它只是提醒，仍以计划文件为准。子代理不注入。
- 归档/废弃只移动文件并更新状态，不做其他清理；重命名与手工编辑计划内容由 agent/用户完成。

### 5. 项目边界与协作

- 与 `dsh-repo-guard`：仓库/嵌套仓边界、暂存与快照纪律归它；本插件不替代。
- 与 `dsh-commit-message`：提交信息规范、提交后推送归它；本插件永不自动提交/推送。
- 与 `dsh-pipeline`：显式流水线的 align/plan/execute 等与门禁归它；本插件的 plan 文件可作为流水线计划载体（已是 `.agents/plans/` 格式）。
- 与 `dsh-knowledge`：项目知识库（agent 写入的事实/决策/来源）归它，位于 `.agents/knowledge/`；本插件不读取、不依赖它，只默认把该目录归为 `local` 并按策略忽略。
- `AGENTS.md`：根文件提供项目级约束；关键目录的 `AGENTS.md` 提供局部规则。DSH 的 agent-instructions 机制原生按项目根到当前工作目录加载 `AGENTS.md` 层级并在文件操作后刷新；插件只负责生成模板与校验文件存在，不重复注入 AGENTS 内容。agent 在修改某目录前应自行读取该目录 `AGENTS.md`。
- `LICENSE`：插件不生成法律文本；项目需要时由用户选择官方模板并自行添加。
- `VERSION`：仅在调用 `apply` 时传入 `version` 且文件不存在时创建。

## 安全与失败处理

- 写操作前先预览；`apply` 必须 `confirm: true`。只创建缺失文件，绝不覆盖已有非受管内容；`.gitignore` 只替换受管区块（标记 `# >>> project-steward >>>` / `# <<< project-steward <<<`）。`reconcile_git` 执行时必须 `confirm: true` 且 `token` 与当前检测一致，并且调用前必须取得用户明确同意；未确认时不得执行 Git 索引写操作。
- 路径必须留在项目根内；计划路径必须位于 `.agents/plans/` 内；`business`/`keyDirs` 拒绝绝对路径和 `..`。
- 不运行官方脚手架；`record_scaffold` 的 `docs` 必须是 http(s) URL；不编造命令/版本。
- 插件工具/注入失败只记 warning，不影响主会话；Git 命令失败时报告原因，不掩盖。
- 不手改用户 profile、不自动 push/tag/Release、不把凭据/密钥纳入治理文件。
