# Project Steward 细节

## 定位与边界

Project Steward 是 DSH 市场型插件，吸收原 plan-persist 的持久化计划思想，并把范围扩展到**现代 agent 驱动项目的非代码治理文件系统**。它只负责：

- agent 文档层：根与关键目录的 `AGENTS.md`、`README.md`、`index.md`；
- 工程治理层：`.agents/plans/`、`.agents/steward.json`、`.agents/skills/`、`.gitignore` 受管区块、`.gitattributes`、`.editorconfig`、可选 `VERSION`；
- 官方脚手架：recipe 指引、选择与记录（`scaffolds`）、missing-record 检查；**不执行**外部脚手架命令、不内嵌代码模板。

不管：业务/源代码本身、语言依赖与 lockfile、构建产物、构建脚本、`.env*` 值、`.git/` 内部、`LICENSE` 法律文本（只提示由用户选择官方模板）。语言文件系统以各语言官方脚手架与官方文档为准，插件只在项目/新增语言栈等节点提醒并记录。

与其它能力的关系：`dsh-repo-guard` 负责仓库边界/快照/提交纪律；`dsh-commit-message` 负责提交规范与提交后推送；`dsh-pipeline` 负责显式触发的开发流程与门禁；`dsh-knowledge` 负责项目知识库（`.agents/knowledge/`），Project Steward 不读取、不依赖它，只把该目录纳入默认 Git 本地策略。插件不加载外部 skills、不调用第三方插件；仅调用系统 `git` 的只读查询（`rev-parse`、`ls-files`、`check-ignore`，以及只读 `status` 辅助）。

## 文件布局

```
<project>/
  AGENTS.md                         # 根 agent 规则（默认 local，可切 track）
  README.md
  .gitignore                        # 仅维护受管区块
  .gitattributes
  .editorconfig
  VERSION                           # 仅 apply 显式传 version 且不存在时创建
  <keyDir>/
    README.md
    AGENTS.md
    index.md
  .agents/
    steward.json                    # 机器状态：keyDirs / gitPolicy / scaffolds
    plans/
      index.md                      # 计划索引（按 ## 业务分区）
      NN-slug.md                    # 通用分区计划；或 <business>/NN-slug.md
      archived/...                  # 已归档/已废弃计划
    skills/.gitkeep                 # 可选 DSH 项目 skill 目录占位
```

`.agents/` 与 `.agents/plans/` 目录只是一种约定；文件名、模板与检查由插件管理。已有的 `README.md`、`AGENTS.md`、`index.md` 等文件**永不覆盖**；`.agents/steward.json` 与 `.gitignore` 受管区块是机器状态，允许改写。

## 数据模型：`.agents/steward.json`

```json
{
  "version": 1,
  "keyDirs": ["src", "docs"],
  "gitPolicy": {
    "rootAgents": "local",
    "nestedAgents": "local",
    "plans": "local",
    "skills": "local",
    "knowledge": "local",
    "state": "local"
  },
  "scaffolds": [
    {
      "root": ".",
      "stack": "node",
      "tool": "pnpm",
      "command": "pnpm init",
      "docs": "https://pnpm.io/cli/init",
      "version": "10.34.5",
      "notes": "官方文档初始化",
      "recordedAt": "2027-01-02T00:00:00.000Z"
    }
  ]
}
```

- `version` 固定为 `1`。
- `keyDirs`：相对项目根的关键目录数组；为空/缺省时自动探测。
- `gitPolicy`：6 个键，取值仅 `local | track`；缺省全 `local`。
- `scaffolds`：官方脚手架记录数组，非代码模板。
- `loadManifest` 在 JSON 无效时抛 `.agents/steward.json 不是有效 JSON：...`；`saveManifest` 归一化后以 2 空格 JSON 写回。

### keyDirs 探测

显式 `keyDirs` 优先，仅接受项目内相对目录；未配置时 `detectKeyDirs` 取项目根的直接非隐藏目录，排除 `.git`、`.agents`、`.dsh`、`.github`、`.vscode`、`.idea`、`.cache`、`.next`、`.nuxt`、`.venv`、`node_modules`、`dist`、`build`、`out`、`coverage`、`target`、`vendor`、`venv`、`__pycache__`、`tmp`、`temp` 等。目录排序稳定。

### 文件模板与内容

- 根 `AGENTS.md`：标题为 `# AGENTS.md — <项目目录名>`（`apply` 可传 `name` 覆盖），注明协作边界与「上级规则优先 / 子目录规则可继承」。
- 根 `README.md`：标题 + 项目说明占位。
- keyDir `README.md`：标题 + 职责/入口占位。
- keyDir `AGENTS.md`：局部规则占位；允许「无局部规则则继承上级」。
- keyDir `index.md`：该目录入口索引占位。
- `.agents/plans/index.md`：按 `## general` 等业务分区的条目索引。
- `.gitattributes`：`* text=auto eol=lf`。
- `.editorconfig`：`root = true`，默认 2 空格缩进、LF、末尾换行。
- `.agents/skills/.gitkeep`：空文件。
- `VERSION`：仅 `apply` 传 `version` 且旧文件不存在时写入 `<version>\n`。
- 模板只是起点；agent 之后应基于目录实际职责改写（不编造与代码不符的事实）。README 面向人，AGENTS 面向 agent 的局部约束与命令，index 是导航索引。

## 项目开关与工具暴露

- `Config.enabledProjects: string[]`，默认 `[]`，Schemastery `.volatile()`，从 `Settings` 实时读取 `.get()`。
- 启用判定：项目根或 `cwd` 被任一配置条目包含（按路径前缀/同路径，支持配置父目录、条目为工作区或其它子目录）。未启用项目不向该 agent 暴露工具、不提供 skill、不注入续作上下文。
- 在 `tools` 注入内创建 `AgentToolRegistry`，注册 `project_steward` 与 `project_plan` 两个工具，`tools.include(registry)`；按 agent 的 `session-cwd` 计算工具可见集合。
- `agent/created`：同步工具可见性、失效 skill 缓存、尝试续作注入。
- `session/event`：仅 `workspace-root/change` 触发重新同步该 session 或全部 agent。
- `loader/volatile-update`：设置页/配置变化后重新同步所有 agent 并失效 skill 缓存。
- Skill 通过 `skills.registerProvider` 提供（bundled；`rank: 0` 覆盖同名文件 skill；`modelInvocable`/`userInvocable` 均为 true），同样按项目开关过滤。
- 子代理识别：`session.header.origin === 'subagent'` 或 `session.origin === 'subagent'`；子代理不注入续作上下文（工具可用性仍按其 cwd 启用情况）。
- 工具 execute 入口再次校验项目已启用；未启用返回 `{ok:false,error:'Project Steward 未在当前项目启用（请在插件设置页勾选该项目后重试）'}`。
- 根路径解析：显式 `root` 必须为当前 cwd 或其后代/祖先，且解析后必须落在 `enabledProjects` 覆盖的项目内（否则报错，如 `root 必须位于已启用的项目内`）；未传时按 `git rev-parse --show-toplevel`（仅当该 git 根仍在已启用项目内）→ 包含 cwd 的最长启用项目条目 → cwd 回退（路径比较含 `realpath` 归一，兼容 `/var` 与 `/private/var` 等符号链接）。`git` 查询失败仅视为非 git 项目（`false`/`null`），不阻断非 git 目录。

## 工具 `project_steward`

参数：

| 参数 | 说明 |
|---|---|
| `action`（必填） | `inspect` / `check` / `plan` / `apply` / `recipe` / `record_scaffold` / `set_git_policy` / `reconcile_git` |
| `confirm` | `apply` 必须为 `true`；`reconcile_git` 省略或 `false` 为只读预览，`true` 为执行用户已确认的清单 |
| `token` | `reconcile_git` 执行时必填，取自 `apply.gitReconcile.token` 或预览结果；不匹配当前项目状态时拒绝执行 |
| `root` | 可选项目根（须在 cwd 的祖先/后代/自身内，且必须位于已启用项目内；否则报错） |
| `stack` | `recipe` 的语言栈名（`node`/`python`/`go`/`rust`），省略返回全部 recipe |
| `tool`、`command`、`docs`、`version`、`notes`、`targetRoot` | `record_scaffold` 用；`stack`/`tool`/`command`/`docs` 必填，`docs` 必须 http/https URL；`targetRoot` 默认 `.`，须为项目内相对路径 |
| `key`、`value` | `set_git_policy` 用；`key` ∈ 5 个策略键，`value` ∈ `local`/`track` |

返回 JSON 字符串（`defineTool` 输出 schema 为 string，`render` 为 text block）。语义：

- `inspect`：`{ok:true, action:"inspect", report, inspect}`；report 含项目根、keyDirs、文档完整度、逐项 Git 状态、冲突、检出语言栈与缺失脚手架记录。
- `check`：`{ok:report.ok, action:"check", report, issues, inspect}`；`ok=false` 表示存在 error 级问题；每 issue 有 `severity`/`code`/`path`/`message`。
- `plan`：只读预览 `{ok:true, action:"plan", report, operations:[{rel, kind}], keyDirs, gitPolicy}`；不写盘。
- `apply`：必须 `confirm:true`；`{ok:true, root, report, created, changed, gitPolicy, keyDirs, gitReconcile}`。只创建缺失文件/更新机器状态，不覆盖用户文档。写盘后调用 `detectGitReconcile` 检测当前 Git 状态；`gitReconcile` 为 `{available, actions, token}`（`actions` 元素 `{op:"track"|"untrack", class, paths}`；`op:"untrack"` 对应当前 `local` 类里已 tracked 的文件，`op:"track"` 对应当前 `track` 类里可见未跟踪的文件）。有待处理项时报告追加 `formatGitReconcile` 的确认提示；**`apply` 不执行任何索引写操作**。
- `recipe`：不解析项目根；按 `stack` 返回内置官方脚手架指引或全部 recipe（4 个）。
- `record_scaffold`：校验记录 → 写入/替换 `scaffolds`（同 `stack + root` 为唯一）→ 返回 `{ok:true, report, record, scaffolds}`；记录不是来源证明。
- `set_git_policy`：`withGitPolicy` 写 manifest → 返回 `{ok:true, gitPolicy, report}`；**不**自动更新 `.gitignore`（需再 `apply`），**不**自动 untrack/ignore 已文件。后续 `apply` 会检测并返回 `gitReconcile`，但仍需用户确认。
- `reconcile_git`：对当前 Git 状态做检测，并**仅在用户明确确认后**执行索引操作：
  - 不带 `confirm:true`（或 `confirm:false`）：只读预览，返回 `{ok:true, action:"reconcile_git", available:true, preview:true, executed:[], actions, token, gitReconcile, report}`；非 Git 项目返回 `available:false`。
  - `confirm:true`：`token` 缺失/不匹配 → `{ok:false, error, executed:[], remaining, report}`，不改索引；无待处理项 → `ok:true` 且无操作。token 匹配时逐类执行 `git -C <root> rm --cached -- <paths>`（`untrack`，保留工作区文件）或 `git -C <root> add -- <paths>`（`track`），返回 `{ok:true, executed:[{op,class,paths,ok}], remaining, report}`。
  - 执行前入口会重新检测当前状态；清单过期由 token 校验拦截。`reconcile_git` 不执行 `commit`、`push`，也不修改文件内容，只改暂存索引（`git rm --cached` 会让文件变成未跟踪/未暂存）。
- 任一异常捕获为 `{ok:false, error}`，不把异常抛回工具调用链。

### check / inspect 问题代码

| 级别 | code | 触发 |
|---|---|---|
| error | `MISSING_DOC` | 缺少根 `AGENTS.md`/`README.md` 或任一 keyDir 的三件套文件 |
| error | `MISSING_PLANS_INDEX` | 缺少 `.agents/plans/index.md` |
| warn | `MISSING_SCAFFOLD_RECORD` | 检测到语言栈（如 `package.json`）但无对应的 `stack` 记录（根记录 `.` 覆盖全部根下栈；子目录栈需 `root` 与该目录路径精确相等的记录，不会被上级非 `.` 记录覆盖） |
| warn | `TRACKED_WHILE_LOCAL` | 策略为 `local` 但该文件仍被 git 跟踪（例如已有 tracked `AGENTS.md`） |
| warn | `IGNORED_WHILE_TRACK` | 策略为 `track` 但该类文件实际被忽略 |
| warn | `GITIGNORE_POLICY` | `.gitignore` 缺失或受管区块与当前策略所需规则不一致 |

`inspect.items` 每项含 `rel`、`kind`（根/目录文档、manifest、plans、tracked 等）、`policyClass`、`exists`、`status`（`tracked`/`ignored`/`untracked`/`missing`）、`conflict`。`formatInspect` 输出逐项 Git 状态（最多列 24 项）等。

## Git 纳入策略

受管 6 类：`rootAgents`（根 `AGENTS.md`）、`nestedAgents`（任意子目录 `AGENTS.md`）、`plans`（`.agents/plans/`）、`skills`（`.agents/skills/`）、`knowledge`（`.agents/knowledge/`，由 `dsh-knowledge` 使用的项目 SQLite 知识库）、`state`（`.agents/steward.json`）。默认全部 `local`；`knowledge=local` 时整目录忽略，`track` 时不生成该规则。

### 默认推导（已有项目）

manifest 不存在（或首次读取）时，`effectiveManifest` 用只读 `git ls-files` 推导每一类：该类已有任意文件被跟踪 → 默认 `track`，否则 `local`。这样**已经 tracked 的文件不会因为安装插件被自动忽略/取消跟踪**；新项目默认 local。manifest 存在时只对缺失/非法策略键按同一规则补全，不覆盖用户显式值。

### `.gitignore` 受管区块

固定标记：

```
# >>> project-steward >>>
...
# <<< project-steward <<<
```

`buildGitIgnoreRules(policy)` 按策略生成：

- `nestedAgents=local` → `**/AGENTS.md`；若此时 `rootAgents=track`，追加 `!/AGENTS.md`；`rootAgents=local` → `/AGENTS.md`；两者 track → 不生成 AGENTS 规则。
- `plans=local` → `/.agents/plans/`；`skills=local` → `/.agents/skills/`；`knowledge=local` → `/.agents/knowledge/`；`state=local` → `/.agents/steward.json`；为 `track` 的不生成该规则。
- **不整目录忽略 `.agents/`**，避免白名单 `!` 难以维护；`.agents/steward.json`、plans、skills、knowledge 独立控制。

`mergeGitIgnoreBlock(existing, rules)`：若存在受管区块（起止标记），替换区块内内容；否则在文件末尾追加区块（保留其他规则原样）。`.gitignore` 本身作为常规工程文件由项目正常跟踪。

### 冲突处理

- 策略 `local` 但文件已 tracked：`check` 报 `TRACKED_WHILE_LOCAL`；`apply` 在 `gitReconcile` 中列出 `untrack` 操作并等待用户确认，**不静默执行**。用户明确同意后，agent 调 `reconcile_git` 执行 `git rm --cached <path>`（保留本地文件）。
- 策略 `track` 但被忽略：`check` 报 `IGNORED_WHILE_TRACK`；`apply` 同步 `.gitignore` 移除忽略规则后，该类未跟踪且可见的文件会进入 `gitReconcile` 的 `track` 清单；同类但已 tracked 的文件不产生 `track` 操作；其他忽略来源仍由 `check` 提示。
- `apply` 只同步受管区块，并检测、返回待确认清单；**不执行任何 git 写操作**（不 add/rm --cached/commit/push）。真正的索引写操作只在 `reconcile_git` 的 `confirm:true` 且 token 匹配时发生，且必须先由 agent 向用户展示操作清单并取得明确同意；用户拒绝/未回答/稍后处理时不调用。`token` 变化说明项目状态在确认前已变化，必须重新预览、重新确认。
- 常规 `README.md`、目录 `index.md`、`.gitignore` 等不在 agent-only 6 类（含 `knowledge`）中，不受忽略策略影响。
- 设置页只启用项目，不提供逐项 Git 开关（避免 UI 与 manifest 两个真源）；Git 策略在 manifest 配置，然后 `apply`。
- 设置页对被父目录条目覆盖的工作区行显示父条目并禁用 checkbox（避免取消子项误删父配置）；取消勾选与移除按钮只删除精确条目，不会删除祖先条目。

## 官方脚手架

- `listRecipes()` 返回 4 个 recipe；`getRecipe(stack)` 返回单个或 null（未知栈报错/`{ok:false}`）。
- 每个 recipe 包含：`stack`、`name`、`markers`（文件标记列表，用于检测）、`docs`（官方文档/脚手架入口）、`guidance`、`postChecks`（检查建议）。不是可执行脚本，也不是代码模板集合。
- `detectStacks(root)`：在根与直接非排除子目录探测 markers（`package.json`、`pnpm-lock.yaml`、`pyproject.toml`、`go.mod`、`Cargo.toml` 等），聚合为 `{stack, name, roots}`。
- `record_scaffold`：`validateScaffoldRecord` 校验必填/URL/相对根；`recordScaffold` 按 `stack + root` 替换/追加；通过 `saveManifest` 落盘。`recordedAt` 为 ISO 时间。
- `check`：语言栈 root 若无 `root === '.'` 也不存在 `root === 该 root` 的记录，报 `MISSING_SCAFFOLD_RECORD`。
- 插件绝不执行 `pnpm`/`npm`/`uv`/`cargo`/`go` 等；脚手架由 agent 按 recipe/官方文档执行，执行后记录。

## 持久化计划

`.agents/plans/index.md` 使用业务分区：

```md
## general
01 - 项目初始化 (已完成)

## auth
01 - 登录改造 (进行中)
```

行格式 `NN - 标题 (状态)`（前导 `- ` 可选、编号至少两位、分隔符可为 `-`/`—`/`–`）；`parsePlanIndex` 只解析符合该格式的行，缺少结尾 `(状态)` 或格式不符的行会被忽略而不报错。计划文件默认在 `.agents/plans/<section>/NN-slug.md`（general 在 `.agents/plans/NN-slug.md`），归档在 `.agents/plans/archived/...`；只有对应业务目录/活动文件存在时才视为可执行条目，`archived/` 作为后备。

计划模板头：

```md
# NN - 标题

> 更新: YYYY-MM-DD | 状态: 进行中

- **状态**：进行中

## 执行记录

## 进度表
```

状态：`待办`、`进行中`、`已完成`、`已归档`、`已废弃`；`已完成`/`已归档`/`已废弃` 开头（兼容带后缀说明）为终结态。新计划 `create` 默认 `进行中`；编号按同 section 现有最大 + 1（两位补零）；`slug` 缺省从标题 slugify（非字母数字转 `-` 小写、裁剪）回退 `plan`。

工具 `project_plan`：

- `list`：`{ok:true, action, sections, entries}`；`entries` 含 `{section, numberRaw, number, title, status, lineIndex, raw, path, exists}`。
- `next`：`{ok:true, action, plan:null, report:'暂无未完成计划。'}` 或 `{ok:true, action, plan:{path,status,title}, content}`；取索引顺序末尾第一个未完成且文件存在者；`content` > 12000 字符截断并附完整路径提示。
- `create`：`title` 必填；可选 `business`（section，默认 `general`）、`slug`、`status`、`content`；写文件+更新索引；返回 `{path, number, title, status, section, business}` 等。
- `set_status`：`path` 必填，`status` ∈ 5 状态；更新头部 `> 更新: YYYY-MM-DD | 状态: 新` 与 `- **状态**：新`（缺则插入），并更新索引行状态；`已归档`/`已废弃` 移到 `.agents/plans/archived/`（保留业务子目录）。索引条目只更新行尾 `(状态)`，不保存路径；归档文件路径由 `list` 在 `archived/` 下解析。
- `append_log`：`path` + `line` 必填；追加 `- YYYY-MM-DD | <line>` 到 `## 执行记录` 末尾；无该节则在文件末尾创建。
- 路径安全：只允许 `.agents/plans/` 内的绝对路径或相对 `PLANS_REL` 的路径，解析后必须仍在 plans 根内；拒绝越界。

### 续作上下文注入

`agent/created` 时对 **主会话**（非子代理）、已启用项目、存在未完成计划且文件存在时，`buildResumeContext` 生成：

```
Project Steward：项目 <root> 有未完成计划，续作前请先读取该计划并核对进度表/执行记录。
- 最新未完成计划：<path>（<status>）<title>
- 当前工作目录：<cwd>
```

通过 `agent.inject(createUserMessage({content:[{type:'text',text}], source:{kind:'project-steward'}}))` 注入一次；异常仅 `logger.warn`。计划文件是唯一事实源，manifest 不存步骤；没有未完成计划不注入。同时存在多个未完成计划时取索引顺序最后一个（index 顺序即优先级提示）；未来可扩展按业务分区。

## 与嵌套 AGENTS 的关系（已核实）

DSH 的 agent-instructions 机制原生按项目根到当前工作目录加载 `AGENTS.md` 层级，并在成功文件操作后刷新。因此插件**不注册额外注入**，只生成缺失模板、校验存在并把规则写入 skill/README；根与子目录 `AGENTS.md` 的同步由 DSH 原生机制负责。agent 在修改某目录前应自行读取该目录 `AGENTS.md`（兼容工作区多根场景）。DSH 若升级后移除该能力，插件可在后续版本再加 `agent.inject` 同步提示；当前不保留条件式提示。

## 安全、原子性与限制

- 所有路径操作解析后必须位于项目根内（工具参数 `root` 允许 cwd 祖先/自身/子目录内，且必须位于已启用项目内）；不越过 symlink 写外部文件（模板仅写固定相对路径；keyDirs 明确拒绝 `..` 或绝对/逃逸路径）。
- `apply` 必须 `confirm:true`，只创建缺失文件；`.gitignore` 仅替换受管标记之间内容，标记缺失时追加；manifest 为插件自有机器状态可覆盖；`apply` 只检测并返回 `gitReconcile`，不执行 `git add` / `git rm --cached`。
- `reconcile_git` 执行必须先取得用户明确同意，并校验 `confirm:true` 与最新 `token`；只执行当前 `actions` 清单中的索引操作，不提交、不推送。
- `apply` 返回的 `created`/`changed` 列出实际变化；除 `.agents/steward.json` 每次都会重写并列入 `changed` 外，重复 `apply` 不产生其他文件变化（幂等；已有文档不覆盖，受管 `.gitignore` 区块内容稳定）。
- 所有外部 `git` 调用来自 `createGitRunner`（包装 `execFile`，可注入测试替身），有超时和错误捕获，永不把 runner 异常抛出；`git` 缺失时 `git` 状态字段保守为 false/null（不崩溃）。
- 插件不自动 commit/push；`push/tag/Release` 由用户决定。设置页只写 `enabledProjects`，不改 profile 文件内容，不要求手工编辑 profile。
- 局限：keyDirs 仅自动探测根的直接子目录；多语言 monorepo 的嵌套包按直接目录识别（更深层走记录），Git 策略按 6 类粗粒度控制、不支持任意路径级规则；计划文件为 Markdown，无步骤级 schema 校验；官方脚手架记录是审计提示，不能证明命令确实按其执行。

## 测试

- `tests/lib.test.mjs`：纯函数与临时 git 仓库行为（路径、keyDirs、模板、Git 策略/受管区块/冲突、检查、apply 幂等、plan 模板/状态/追加/续作、recipe、record、slug 等；不联网）。
- `tests/plugin.test.mjs`：mock ctx 驱动 `apply`，断言 Config/name、skill provider 门控、按 agent 工具可见性与 `loader/volatile-update`/`workspace-root/change` 同步、两工具参数与返回、确认门、错误路径、续作注入、client 源码契约（关闭态、保存/选择器接线、父目录覆盖行禁用与精确移除）。
- 测试命令：`cd packages/dsh-project-steward && node --test tests/*.test.mjs`；全仓 `pnpm test`、`pnpm pack:check`、`pnpm release:check`（未发版的新包版本 0.0.0 + CHANGELOG 开发版段允许 warning，不手改版本/市场索引）。
