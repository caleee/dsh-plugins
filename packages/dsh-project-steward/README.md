# @caleee/dsh-project-steward

DeepSeek Harness（DSH）**市场型**插件：工程文件系统管家，用 DSH 自己的方式维护项目的**非代码治理层与 agent 文档层**——根与关键目录的 `README.md` / `AGENTS.md` / `index.md`、`.agents/plans/` 持久化计划、`.agents/steward.json`、`.gitignore` 的 Project Steward 受管区块、`.gitattributes` / `.editorconfig`，以及官方语言脚手架的指引、记录与核对。

- **只管非代码治理文件**：代码、依赖、lockfile、构建产物归语言工具链；语言栈初始化必须使用官方脚手架与官方文档，插件只提供 recipe、记录和检查，**不执行** `pnpm` / `uv` / `cargo` 等外部命令。
- **默认全关、按项目启用**：`config.enabledProjects` 默认为空；未启用的项目不暴露工具与 skill、不注入续作上下文。
- **安全写入与确认**：`project_steward action="apply"` 必须 `confirm: true`；只创建缺失文件，不覆盖已有 `README.md` / `AGENTS.md` / `index.md` / `.gitattributes` / `.editorconfig` / `VERSION`；`.gitignore` 只替换受管区块。`apply` 检测当前项目 Git 跟踪状态后，把待处理的索引操作（`track` 未跟踪文件 / `untrack` 已跟踪的本地类）列在 `gitReconcile` 中，**不会自动执行**；用户明确确认后，agent 才调用 `project_steward action="reconcile_git" confirm=true token=…`。
- **不自动提交/推送**：插件从不执行 `git commit`、`git push`；`git add` 与 `git rm --cached` 只会在检测出待处理清单、且用户明确确认后，通过 `reconcile_git` 执行（提交规范与推送交 `dsh-commit-message`，仓库边界/快照交 `dsh-repo-guard`）。

## 安装（GitHub 分发，不发 npm 包）

```sh
# 固定 release tag（首次发布后）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-project-steward@<version>&path:/packages/dsh-project-steward"
# 固定 commit
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-project-steward"
# 本地开发 link
dsh plugin --profile <profile> add link:$PWD/packages/dsh-project-steward
# 移除
dsh plugin --profile <profile> remove @caleee/dsh-project-steward
```

安装/切换后重启对应 DSH 会话（或新建会话）使插件生效。本仓是 monorepo，Git 安装必须带 `path:/packages/dsh-project-steward`。配置核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config
```

## 类型与兼容性

- **市场型**（`package.json` 不设 `private`）：进入 `market/index.json`，首次发版后可通过市场安装。
- `engines.dsh`: `>=0.4.0-rc.2 <0.5.0`；`engines.node`: `^24.22.3 || >=26.13.1`。
- 需要 `git` 在 `PATH` 中（用于解析仓库根、查询 tracked / ignored / untracked 状态，以及执行用户明确确认后的 `git add` / `git rm --cached`；不执行 `git commit` / `git push`）。
- 运行时只依赖 DSH 官方包（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`）与 Node 标准库。

## 能力

| 能力 | 说明 |
|---|---|
| `project_steward` 工具 | `inspect` / `check` / `plan` / `apply` / `recipe` / `record_scaffold` / `set_git_policy` / `reconcile_git` |
| `project_plan` 工具 | `list` / `next` / `create` / `set_status` / `append_log`：`.agents/plans/` 计划索引、编号计划、状态与执行记录 |
| 内置 skill `project-steward` | 随包注册为 bundled runtime skill（rank `0`），与工具使用同一个项目开关；说明工作流、边界与判据 |
| 续作上下文注入 | `agent/created` 时，对已启用项目的主会话（非子代理）且有未完成计划时，注入一条简洁的目录/计划提醒（路径、状态、标题） |
| 设置页 | 勾选工作区或添加目录以启用项目（`enabledProjects`），可逐条移除；默认全关 |

### 工作流

1. `project_steward { action: "inspect" }`：盘点 keyDirs、文档完整度、逐项 Git 状态、策略冲突、检测到的语言栈与缺失的脚手架记录。
2. `project_steward { action: "check" }`：缺文档/计划索引为 `error`（`ok=false`）；缺脚手架记录、Git 策略冲突、`.gitignore` 受管区块缺失或与策略不一致为 `warn`。
3. `project_steward { action: "plan" }`：只读预览 `apply` 将创建或更新的每一项（`operations` 含 `rel` / `kind`）。
4. 得到用户确认后 `project_steward { action: "apply", confirm: true }`：创建缺失模板与 `.agents/plans/index.md`、`.agents/skills/.gitkeep`、`.agents/steward.json`；写入/替换 `.gitignore` 受管区块；已有文件保持不动。若返回的 `gitReconcile.actions` 非空，交用户确认是否处理 Git 索引。
5. 用户明确同意后，用返回的 `token` 调用 `project_steward { action: "reconcile_git", confirm: true, token }`；只执行清单中的 `git rm --cached`（保留本地文件）或 `git add`，不提交、不推送；用户拒绝/未回答则不做。
6. 需要时用 `recipe`（可传 `stack`）读取官方脚手架与官方文档入口，执行脚手架后调用 `record_scaffold` 记录。

### 托管文件

- 根：`AGENTS.md`、`README.md`（必填，缺失时 `check` 报 error）。
- 每个 keyDir：`README.md`、`AGENTS.md`、`index.md`。`keyDirs` 未配置时自动探测项目根的直接非隐藏子目录（排除 `.git`/`.agents`/`node_modules`/`dist`/`build`/`out`/`coverage`/`target`/`vendor`/`venv`/`__pycache__` 等）；`check` 要求三件套文件都存在，但生成的 AGENTS 允许只写「无局部规则则继承上级」。
- `.agents/plans/index.md`、计划文件（`NN-slug.md` 或显式 `business` 下的 `<business>/NN-slug.md`）。
- `.agents/steward.json`（本插件机器状态）、`.agents/skills/`（可选的 DSH 项目 skill 目录，`apply` 创建 `.gitkeep`）；`.agents/knowledge/`（可选的项目知识库目录，由 `dsh-knowledge` 创建，Project Steward 只按 Git 策略忽略它，默认 `local`）。
- `.gitignore` 的 Project Steward 受管区块、`.gitattributes`、`.editorconfig`；`VERSION` 仅在 `apply` 传入 `version` 且文件不存在时创建。
- **不生成** `LICENSE` 法律文本（只提示由用户选择官方模板）、不管理代码模板、不碰 `.git/` 内部与 `.env*` 值。

### 官方脚手架

内置 4 个语言栈 recipe（数据 + 指引，不含代码模板）：`node`、`python`、`go`、`rust`。`detectStacks` 在根与直接非排除子目录检测 `package.json` / `pyproject.toml` / `go.mod` / `Cargo.toml` 等标记；`check` 发现语言栈但缺记录时给 `MISSING_SCAFFOLD_RECORD` warning。

`record_scaffold` 必填 `stack` / `tool` / `command` / `docs`（http/https URL），可选 `version` / `notes` / `targetRoot`（默认 `.`），同一 `stack + root` 重复记录会覆盖；记录只是审计，不是来源证明。

### Git 纳入/忽略策略

`.agents/steward.json.gitPolicy` 控制 6 类治理/agent 文件，默认全部 `local`：

| key | 范围 | 默认 |
|---|---|---|
| `rootAgents` | 根 `AGENTS.md` | `local` |
| `nestedAgents` | 任意子目录 `AGENTS.md` | `local` |
| `plans` | `.agents/plans/` | `local` |
| `skills` | `.agents/skills/` | `local` |
| `knowledge` | `.agents/knowledge/`（项目知识库 SQLite） | `local` |
| `state` | `.agents/steward.json` | `local` |

- **已跟踪优先**：`.agents/steward.json` 不存在时，初始化按 `git ls-files` 推导——某类 agent 文件已有被跟踪的，对应默认改为 `track`；新项目默认 `local`。
- `local` → 向 `.gitignore` 的受管区块（`# >>> project-steward >>>` … `# <<< project-steward <<<`）写入该类忽略规则；`track` → 该类不写忽略规则。规则按类生成（`**/AGENTS.md`、`/AGENTS.md`、`!/AGENTS.md` 视根/嵌套组合而定、`/.agents/plans/`、`/.agents/skills/`、`/.agents/knowledge/`、`/.agents/steward.json`），**不整目录忽略 `.agents/`**。
- 常规工程文件（`README.md`、目录 `index.md`、`.gitignore` 等）默认由项目正常跟踪；插件不管理其忽略。
- 修改某类：`project_steward { action: "set_git_policy", key, value: "local" | "track" }` 先写 manifest，再 `apply confirm=true` 同步 `.gitignore`。
- **检测后由用户确认：`apply` 不静默 untrack/track**。策略为 `local` 但文件仍被跟踪时，`check` 报 `TRACKED_WHILE_LOCAL`，`apply` 在 `gitReconcile` 中列出该类文件的 `untrack` 操作；策略为 `track` 且文件处于未跟踪可见状态时，`apply` 列出 `track` 操作。用户明确同意后由 agent 调 `reconcile_git`（`untrack` 用 `git rm --cached` 保留工作区文件；`track` 用 `git add`）。策略为 `track` 却被忽略时报 `IGNORED_WHILE_TRACK`。
- **确认与过期保护**：`gitReconcile.token` 由当前 `actions` 计算；用户确认前项目状态若变化，旧 token 会让 `reconcile_git` 失败，必须重新预览并再次确认。不带 `confirm:true` 的 `reconcile_git` 只预览；用户拒绝或未回答时不执行。两种操作都不提交、不推送、不覆盖工作区文件。
- 设置页只做项目启用，不伪造逐项 Git 开关；Git 策略在项目内 manifest 配置（通过工具或由 agent 编辑，之后 apply 同步）。

### 持久化计划

- 工具：`project_plan list | next | create | set_status | append_log`。
- 状态：`待办` / `进行中` / `已完成` / `已归档` / `已废弃`；`已完成/已归档/已废弃` 开头视为终结态（兼容带附加说明的状态文本）。
- `list` 按 `## <section>` 解析 `.agents/plans/index.md`，返回条目与解析到的文件（活动文件优先、`archived/` 兜底）；索引条目格式 `NN - 标题 (状态)`。
- `create` 的 `title` 必填；默认状态 `进行中`；编号按同 section 现有最大编号 + 1，文件名 `NN-slug.md`；`business` 可选，留空为 `general`。
- `next` 返回索引顺序中最后一个未完成且文件存在的计划（长文 > 12000 字符截断并提示完整路径），供续作。
- `set_status` 更新计划头 `> 更新: YYYY-MM-DD | 状态: …`、`- **状态**：…` 与索引；`已归档` / `已废弃` 同时把文件移到 `.agents/plans/archived/`（保留 business 子目录）。
- `append_log` 向 `## 执行记录` 追加 `- YYYY-MM-DD | …`；该节不存在时在文件末尾创建。
- 自动续作注入只提醒，不自动执行计划；计划文件才是事实源，manifest 不存计划步骤。

### 与嵌套 `AGENTS.md` 的关系

DSH 的 agent-instructions 机制原生按项目根到当前工作目录加载 `AGENTS.md` 层级并在文件操作后刷新（本仓依据 DSH 0.4.x 安装包内 `@deepseek-ai/dsh-agent-instructions` 的源码与说明核实过）。因此本插件**不重复注入**子目录/folder `AGENTS.md`；它只负责生成缺失模板、校验文件存在并在 skill 与检查报告中提醒 agent 遵循。agent 应自行读取相关目录 `AGENTS.md` 与 `README.md`。

## 配置

`config.enabledProjects: string[]`，默认 `[]`。条目可为项目根或其子目录（按路径包含关系覆盖）；未启用的项目完全不暴露工具/skill、不注入续作上下文。字段 `volatile`，设置页保存后即时生效；工作目录切换（`workspace-root/change`）也会重新同步每个 agent 的工具可见性。

```yaml
- id: dsh-project-steward
  name: '@caleee/dsh-project-steward'
  config:
    enabledProjects:
      - /absolute/path/to/project
```

插件设置页（`plugins.bundle.config` / `plugins.row.config` + `configForms`）提供：工作区快速勾选（显示 label 与路径）、其他目录选择器添加、已配置条目的显式列表与逐条移除、保存/只读状态提示。由父目录条目覆盖的工作区行会显示启用它的父条目并禁用勾选，避免取消子项时误删父级配置；移除只删除精确条目。UI 只负责启用项目，不编辑 `.agents/steward.json` 的 Git 策略。

## 与其他插件的关系

- **`dsh-repo-guard`**：仓库/嵌套仓边界、外部仓只读、快照与提交纪律；本插件不替代也不调用它。
- **`dsh-commit-message`**：提交信息规范与提交后自动推送；本插件永不自动提交/推送，只在用户确认 `gitReconcile` 后处理 `git add` / `git rm --cached` 索引操作。
- **`dsh-pipeline`**：显式触发的 align/plan/execute 等流程与门禁；本插件的计划文件可作为流水线计划载体（`.agents/plans/NN-slug.md` 格式）。
- **`dsh-knowledge`**：项目知识库（agent 写入的事实/决策/来源）归它，存储在 `.agents/knowledge/`；本插件只按 Git 策略默认把该目录视为项目本机文件（`knowledge=local`），不读取、不依赖它。
- 不改 skills 仓，不引用第三方插件，不加载外部 skills；内置 `skill/SKILL.md` 走 bundled skill provider。

## 开发

```sh
pnpm install
pnpm test                 # 全仓各包 + 发布脚本测试
pnpm pack:check           # 各包 npm pack --dry-run
pnpm release:check        # 版本 / CHANGELOG / tag / 市场一致性
```

- 入口：`index.js`（插件接线）、`lib.js`（纯函数 + 可注入 git runner）、`client.js`（浏览器设置页）、`skill/SKILL.md`（bundled skill）。
- 测试：`tests/lib.test.mjs`、`tests/plugin.test.mjs`（`node --test`；仅用系统临时目录与本地 `git init` 仓库，不联网、不改用户仓库/profile）。
- 数据模型、工具参数、模板、Git 受管区块算法与安全说明见 [docs/DETAIL.md](docs/DETAIL.md)。
- 新增/改动发布流程见仓库根 [docs/ADDING_PLUGIN.md](../../docs/ADDING_PLUGIN.md) 与 [docs/RELEASING.md](../../docs/RELEASING.md)。
