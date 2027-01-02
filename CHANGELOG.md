# Changelog

本仓遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
版本真源是各插件 `packages/<dir>/package.json` 的 `version`；发布流程见 [`docs/RELEASING.md`](docs/RELEASING.md)。`[Unreleased]` 只放即将发布的那一个插件的条目（发布时整段搬入该版本）；不归属单个插件的仓库级变更记在 `[Repository]` 节。

## [Unreleased]

## [@caleee/dsh-knowledge@0.1.0] - 2027-01-02

### Added

- 新增 `@caleee/dsh-knowledge`：Agent 原生的项目知识库（`.agents/knowledge/knowledge.db`）。以 SQLite + FTS5 为核心、`sqlite-vec` 可选向量检索（RRF 融合），保存实体、双时态事实、来源指针、关系与待审核候选。
- 提供 8 个 `knowledge_*` 工具、`knowledge` CLI、内置运行时 skill 与设置页/只读知识浏览器（按项目启用、默认全部关闭）；支持旧文档导入候选、确定性 Markdown 导出与审计记录。
- 无需 embedding 即可使用；embedding 密钥仅保留在 Host，不在界面或配置下发中回显；`dev`/`test` 可注入 fetch 做隔离验证。

## [@caleee/dsh-sync@0.1.1] - 2027-01-02

### Changed

- 配置字段改为 volatile，桌面端可正常渲染 dsh-sync 设置表单。
- Remote 方法标记移至 SyncService 原型，并由浏览器侧声明 strict codec，使同步页可调用 Host 服务。
- 补充原型、配置表单与 codec 相关回归测试，并更新热更新说明文档。

### Fixed

- 修复 dsh-sync 设置表单不渲染的问题。
- 修复远端方法发现失败、同步页无法调用 Host 服务的问题。

## [@caleee/dsh-sync@0.1.0] - 2027-01-02

### Added

- 新增 `@caleee/dsh-sync` 市场型插件：通过私有 Git 仓库、通用 SSH 文件通道、局域网 P2P（自动发现或手动配对）与本地导出/导入，在 Windows / macOS / Linux 之间同步 DSH 配置。
- 同步 `settings.yaml`、`AGENTS.md`、`skills/**` 与所选 profile 的 `package.json` / `cordis.patch.yml` / `pnpm-workspace.yaml`；不包含会话、附件、`.env`、凭据原文件、`node_modules` 与设备绑定登录态。
- 支持可选白名单凭据与整包口令加密；提供文件级三方合并、冲突保留双方、备份与恢复、设置页、局域网配对及待应用凭据管理。

### Fixed

- 加固导入导出：校验跨平台可移植路径、符号链接、大小写与 Unicode 冲突，限制包大小并防范压缩炸弹；导入失败不留下半成品。
- 修正凭据待应用顺序、文件↔目录切换、未纳管目录保护与重复导入冲突处理。
- 改进 Git / SSH / LAN 通道的失败恢复、LAN 端口重试、配对凭据吊销后的状态刷新与管道错误处理。

## [@caleee/dsh-llm-wiki@0.0.0] - 2027-01-02

### Added

- 新增市场型插件 `@caleee/dsh-llm-wiki`（开发版 0.0.0，尚未发布）：面向 DSH 的 llm-wiki 知识治理插件。skill `llm-wiki` 随包注册（bundled、rank 0、始终可用，正文与瘦身后的 skills 仓副本一致），独立于项目启用开关。
- 只读工具 `llm_wiki`（`host: independent`）：仅对设置页 `enabledProjects` 启用目录（父目录覆盖子目录）下的会话注册；`action=lint` 按项目 `.llm-wiki.toml` 检查 P1 目录预算、相对链接断链，并可选执行语义标记密度（`semantic` 或 `lint.semantic`）与孤儿页（`orphans` 或 `lint.orphans`，默认关闭）检查，`maxChildren` 可临时覆盖预算；`action=drift` 比较 `[[drift.watch]]` 上游（可限定 `paths`）与本地分析篇的 git 最近提交时间。只读，无写文件、无站点/导航/部署能力，不调用 Python CLI 或 brain。
- 插件设置页（`plugins.bundle.config` / `plugins.row.config` + `configForms` + `uiWorkspace` 目录选择）按项目目录启用；`enabledProjects` 为 volatile（默认空，全部项目关闭工具），设置页工作区快速添加、已配置目录列表与移除、目录选择器、保存状态与只读提示；宿主监听配置/工作区事件同步每个 agent 的工具可见性。
- 自包含 lib：最小 TOML 子集解析、配置展平、根定位（`.llm-wiki.toml` → `.git`）、路径包含/忽略规则、P1/断链/语义/孤儿 lint、git 时间漂移比较（可注入 runner）；文档 `README.md`、`docs/DETAIL.md`、locale（en/zh）、icon、LICENSE 同步。
- 配套的第一阶段（本插件之外）：brain CLI 新增 VitePress-only `site` 域（MkDocs 移除）；skills 仓 `llm-wiki` 瘦身为知识治理（lint/drift/export/pdf/move/clean）；tenant 的 `tz docs` 按职责转发 brain `site` 与 llm-wiki。
- 配套测试：`packages/dsh-llm-wiki/tests/lib.test.mjs`（16 项）与 `tests/plugin.test.mjs`（6 项），覆盖 TOML、lint/drift、项目门控、只读行为、skill provider 与无写/站点工具注册。
- 第二阶段写操作（同一 0.0.0 开发版，仍未发布）：`llm_wiki` 新增 `action=clean`（按项目 `clean.rules` / 自定义规则 JSON 做出口层替换与人工报告，默认 `external`，可切 `internal`；隐藏目录项跳过，`report` 命中永不自动改）、`action=move`（移动文件/目录并重算 `docsRoot` 下相对链接，保留目录尾斜杠，优先 `git mv` 失败回退文件系统移动）与 `action=export`（生成 `llms.txt` 索引，支持 `summary`）。三者统一**默认只写预览、`apply=true` 才写盘**，并限制目标在项目根内；预览/应用均返回可读报告与机器字段。
- 第二阶段同时更新 `lib.js` 的新纯函数（Python 风格替换/正则编译、clean/export/move 运行器）、`index.js` 工具参数与分派、skill 文档的 DSH 工具说明、README/DETAIL/locale；测试扩展为 `lib.test.mjs` 23 项 + `plugin.test.mjs` 9 项（共 32 项）。PDF 仍未移植（继续用 skills CLI），站点/导航仍归 `brain site`。

## [@caleee/dsh-rtk@0.1.4] - 2027-01-02

### Changed

- 默认同时启用 prefix 与 pipe 两种形态（`enabledForms` 默认改为 `['prefix', 'pipe']`）：rtk 就绪时 pipe 输出压缩随 prefix 一起自动开启，可在设置卡随时关闭；已显式保存 `enabledForms` 的 profile 保持原配置。

## [@caleee/dsh-rtk@0.1.3] - 2027-01-02

### Fixed

- 修复首次打开统计页时未调用 openLedger() 导致跨 profile 已有事件全部显示为 0 的问题。

## [@caleee/dsh-rtk@0.1.2] - 2027-01-02

### Fixed

- 修复 RTK pipe 在真实 Cordis 上下文中因直接读取 ctx.spillStore 报错而被当作 spill-unavailable 吞掉、导致从不压缩的问题，改为通过 ctx.get 解析 spill 服务。
- 修复 prefix 校验过严：将 rtk 1.4.0 的 cat/head/tail→rtk read 与 vitest run→rtk vitest 规范化改写在按 token 精确校验后视为合法，不再误判为 segment-invalid。
- 新增针对 spill 服务解析与规范化改写的回归测试（tests/lib.test.mjs、tests/plugin.test.mjs）。

## [@caleee/dsh-rtk@0.1.1] - 2027-01-02

### Fixed

- 修复 Settings → RTK 统计在 overview 尚未返回时首屏空指针崩溃、导致 settings.section 插槽页面空白的问题。
- 为概览视图、按日统计与每日桶补充空值保护，并新增首屏渲染回归测试。

## [@caleee/dsh-rtk@0.1.0] - 2027-01-02

### Added

- **`@caleee/dsh-rtk`（开发版 0.0.0，尚未发布）** 新增市场型插件：依赖可选的系统 `rtk` CLI ≥1.4.0（经 `PATH`），缺失/过旧/出错时 fail-open；两种形态默认 `prefix` 跟随 rtk 就绪自动开启、`pipe` 默认关闭。
- **prefix**：按 agent 遮蔽 `bash`（无则 `pwsh`）工具定义，在 `execute` 内（`tools/pre-execute` 之后、原命令执行之前）对命令逐段校验后加 `rtk ` 前缀；不信任 `rtk rewrite` 输出（确保只加前缀、未动段逐字符不变、分隔符一致），`sudo`/`uv run`/`timeout`/`nice`/`xargs`、`npm run <script>`、详情 flag、`denyCommands` 与复杂 shell 构造一律跳过；改写前为 rtk 段注入隔离账本环境（`RTK_DB_PATH`/`RTK_RECALL_DB` 于 `$DSH_HOME/rtk/`），`rtk rewrite` 拒绝且无说明时向宿主申请批准。
- **pipe**：对已完成的 `bash`/`pwsh` 前台 stdout 做本地清理（去 ANSI、进度帧、连续 ≥3 行折叠）、日志窗口（头 50 / 尾 200 行，中段 `[+N lines omitted]`）、测试通过行裁剪与 `rtk pipe -f <filter>`（`git-log`/`git-diff`/`git-status`/`grep`/`find`/`vitest`/`window`/`hook` 及 cargo/pytest/go/tsc 等）；读文件命令不压缩；候选经失败证据/退出码/hash/recall 指针/虚构成功/列表折叠护栏与字节收益门槛（`minBytes`、`minGainRatio`、`stdoutCapBytes`），有损压缩前完整原文落盘 spill 并在首行给出路径，落盘失败则放弃。
- 模型可见性：常驻 `systemPrompt` RTK 摘要（order 1565，按生效形态动态生成）+ 按需加载的虚拟 skill `rtk`（省略标记含义、取回方式、`rtk bypass` 绕开）；设置卡（Plugins → RTK）14 个字段（其中 `pipeTimeoutMs`/`rewriteTimeoutMs`/`rewriteCacheSize` 为装配时读取，其余 `.volatile()`）；统计页（Settings → RTK 统计，`settings.section` id `rtk`）通过 `rtkStats` remote 读取 prefix（`rtk gain` 账本，不可用如实标注）与 pipe（压缩/跳过/节省 token/近 14 天柱图/原因与家族 Top/概览与事件明细页签，事件表含工作目录）分开报告；提供 `lib.js`/`runner.js`/`index.js`/`client.js` 与 3 组单测、locale（en/zh）、`cordis.patch.yml`、README/DETAIL/SKILL。

## [@caleee/dsh-project-steward@0.1.0] - 2027-01-02

### Added

- 新增 Project Steward 工程文件系统插件，按项目启用，统一管理非代码治理文件、持久化计划与官方脚手架记录。
- 支持可控可查的 Git 跟踪策略，并在策略变更时展示待处理的 Git 索引操作。

### Changed

- 变更 Git 跟踪策略时需用户明确确认后经 reconcile_git 执行，避免静默改动暂存区。
- project_plan 的 set_status 返回更新后的计划条目，避免 agent 读取到旧状态。

### Fixed

- 设置页父目录覆盖子工作区时禁用子勾选并标明来源，取消或移除不再误删父条目。

## [@caleee/dsh-project-steward@0.0.0] - 2027-01-02

### Added

- 新增市场型插件 `@caleee/dsh-project-steward`（开发版 0.0.0，尚未发布）：仅面向 DSH 的工程文件系统管家，管理非代码治理文件——根与关键目录的 `AGENTS.md` / `README.md` / `index.md`、`.agents/steward.json`、`.agents/plans/`（索引、编号计划、状态、归档、执行记录与续作上下文注入）、`.agents/skills/.gitkeep`、`.gitignore` Project Steward 受管区块、`.gitattributes`、`.editorconfig`，以及可选 `VERSION`；不覆盖已有用户文档，不执行外部脚手架或任何 git 写操作。
- 两个 DSH 工具：`project_steward`（`inspect` / `check` / `plan` / `apply` / `recipe` / `record_scaffold` / `set_git_policy` / `reconcile_git`）与 `project_plan`（`list` / `next` / `create` / `set_status` / `append_log`）；内置 bundled skill `project-steward`；按项目启用（`enabledProjects`，volatile，默认空），设置页可勾选工作区或添加目录、逐条移除；工具按 agent 的工作目录实时门控并在 `loader/volatile-update` / `workspace-root/change` 时重新同步。
- 按项目可定制的 Git 纳入策略：5 类 agent 文件（根/嵌套 `AGENTS.md`、plans、skills、state）各选 `local`/`track`，默认全 `local`，已有 tracked 状态优先推导；通过 `.gitignore` 受管区块生成规则（不整目录忽略 `.agents/`），`check` 报告 `TRACKED_WHILE_LOCAL` / `IGNORED_WHILE_TRACK` / `GITIGNORE_POLICY` 等冲突。`apply` 检测当前 Git 跟踪状态并返回 `gitReconcile`（`actions` + `token`），不静默处理索引；用户明确确认后由 `reconcile_git` 执行 `git rm --cached`（保留本地文件）或 `git add`，不自动提交/推送。`gitReconcile` 的 token 由当前 action 清单计算，状态变化后旧 token 会被拒绝。
- 官方脚手架 recipe（`node` / `python` / `go` / `rust`）只提供指引、探测与记录；`record_scaffold` 校验并记录 `stack`/`tool`/`command`/`docs` 等，`check` 对缺失记录告警。
- 嵌套 `AGENTS.md` 由 DSH 原生 agent-instructions 机制按根→cwd 加载并刷新，本插件只做模板生成与存在性校验，不重复注入；文档、`docs/DETAIL.md`、locale（en/zh）、icon、LICENSE 与 lib/plugin 测试（22 项）同步。

### Fixed

- 空项目实测后修复：`project_plan set_status` 现在在 `entry` 中返回更新后的计划条目（含归档后的路径与状态），不再返回更新前条目。
- 空项目实测后修复：设置页由父目录条目覆盖的工作区行显示覆盖来源并禁用勾选；取消勾选/移除只删除精确条目，不再误删父目录配置。

## [@caleee/dsh-commit-message@0.1.0] - 2027-01-02

### Added

- 新增市场型插件 `@caleee/dsh-commit-message`（开发版，尚未发布）：自包含内置 `commit-message` commit 规范判据（Conventional Commits，Type 英文 / 中文描述 / 禁 emoji；与 skills 仓同名 skill 内容一致，以更低 rank 优先注册为 bundled runtime skill，不改动其他 agent 的 skill 分发）。
- 隐藏观察者：仅对**成功**的 shell `git commit`（bash 等 shell 工具）在提交后按仓库开关自动 `git push`；支持 `git -C`、`cd` 链、多个仓库一次提交；不拦截/不改写任何工具参数或输出。
- 仓库开关 `pushRepos`（volatile，默认空 = 不自动推送）：插件设置页以显式目录列表展示已配置条目，可从工作区快速添加、通过目录选择器添加并逐条移除，保存后即时生效；宿主把每个条目用 `git rev-parse --show-toplevel` 归一到所在仓库根（子目录启用所属仓库，父目录不启用独立嵌套仓库）。
- 推送规则：有上游用 `git push`；无上游但有 `origin` 时用 `git push -u origin HEAD`；无 `origin` 或 git 失败返回缓存错误并 `steer` 主会话一次（同会话同仓库同错误去重；子代理只 `warn` 不 `steer`）；同仓库 push 串行执行；observer 自身异常只 warn，不影响工具调用。
- 附带 `client.js` 设置页（`plugins.bundle.config` / `plugins.row.config` + `configForms` + `uiWorkspace` 目录选择）、README、`docs/DETAIL.md`、locale（en/zh）、icon、LICENSE 与 lib/plugin 测试（31 项）。

## [@caleee/dsh-repo-guard@0.1.0] - 2027-01-01

### Added

- 新增市场型插件 `@caleee/dsh-repo-guard`：把自研 `nested-repos` 与 `ext-repo-guard` 合并为一个自包含插件。统一新命名（`.repo-guard.toml`、`REPO_GUARD_ROOT`、`.repo-guard/`、`repo-guard` CLI / `repo_guard` 工具 / runtime skill `repo-guard`），不兼容旧名；保留两域全部功能与判据（`snapshot`/`status`/`pin`/`update`/`prune`/`lock`/`unlock`/`copy`，Node ESM + 标准库 + `git` 重实现，零本机依赖）。
- 插件托管：`skill/SKILL.md` 随包注册为 runtime skill；`tools/pre-execute` 拒绝向已锁定外部仓树写入的路径类写工具（提示 `copy` / `unlock`）；`tools/result` + `agent/turn-stopping` 在本轮小仓提交后快照仍待同步时提醒补快照；含两段 `AGENTS.md` 常驻声明模板与迁移映射。
- 项目开关：`enabledProjects` 默认空（所有项目完全静默：不暴露工具、不出现 skill、守卫不拦截、无快照提醒）；仅启用项目及其子目录加载全部能力，配置为 volatile，GUI 插件设置页勾选工作区即保存并即时生效。
- 附带 `bin/repo-guard` CLI、README、`docs/DETAIL.md`、locale（en/zh）、icon、LICENSE 与 lib/plugin 测试。

## [@caleee/dsh-feedback@0.1.2] - 2027-01-01

### Fixed

- 结构化失败识别：工具结果中的结构化 JSON（`{ ok: false, error/code }` 或 JSON 文本）现在会被 `detectFailure` 解析；错误码含 `FAIL/EXCEEDED/INVALID/TIMEOUT/UNAVAILABLE/CRASH/ERROR` 等失败特征时记为失败（如 pipeline 的 `REVIEW_MAX_ATTEMPTS_EXCEEDED`、`REVIEW_REPORT_INVALID`、`REVIEW_RUN_FAILED`、`SUBAGENTS_UNAVAILABLE`）。无错误码的 `ok:false` 记为 `structured-not-ok`；`{ ok: true }` 与常规门禁拒绝（如 `PIPELINE_ALIGN_GATE`）不误报。

### Changed

- 同步 README 与 `docs/DETAIL.md` 对结构化失败信号的说明，并补充纯函数测试。

## [@caleee/dsh-pipeline@0.2.4] - 2027-01-01

### Fixed

- 解除重审死锁：同一工作树连续审查触顶后，按 findings 修复使工作树变化即可开启新一轮审查（attempt 重计），无需再被过期审查校验卡住；工作树未变且审查仍有效时可直接 `advance`。
- override 逃生阀放宽：认可 `override`、`覆盖放行`、`放行通过`、`覆盖门禁`、`跳过审查` 等用户原话，也认可 `ask_user_question` 中选择放行选项；仍拒绝否定句与疑问句，选项/非原话放行仅对当前回合生效。
- 审查报告校验放宽：有本轴标题的报告不再强制 `- 结论:` 行（内容非空即可）；错轴报告、提醒确认文本与空报告仍判失败。

### Changed

- 审查协议与 SKILL 明确：P0/P1 必须修复并重审，P2 记入遗留即可，不必为 P2 重开审查。
- 同步 README、DETAIL、SKILL 与角色协议文档，并补充重审死锁、override 选项放行与报告校验的测试。

## [@caleee/dsh-feedback@0.1.1] - 2027-01-01

### Added

- 新增 `summarizeEvidenceResult`：大 JSON 结果进入证据前做结构压缩（数组折叠为 `[N items]`、长字符串截断到 120 字符、深层对象折叠为 `{…}`），同时保留 `ok`/`error`/`drift` 等标量字段；`evidenceFromExec` 与 `parseSessionLog` 均已使用。
- 补充 `trimSessionEvidence`（每监控对象 10 条、会话累计 30 条、按 `at` 淘汰最早）与证据压缩的纯函数测试，以及插件级大 JSON 证据压缩用例。

### Changed

- `trimSessionEvidence` 从 `index.js` 迁回 `lib.js`（纯函数），接线层只调用。
- 依赖边界文案（`AGENTS.md`、`docs/ADDING_PLUGIN.md`）：`dsh-feedback` 仅在调查简报/内置 skill 文案中建议目标仓按 plan-persist / pipeline 流程跟进，插件自身不加载、不依赖外部 skills。
- 文档：`sessionRoot` 配置补 `DSH_HOME`（`$DSH_HOME/sessions`，缺省 `~/.dsh/sessions`）；更新已发布版本的安装示例。

### Fixed

- issue 证据不再整段带入 `feedback_list` / `feedback_submit` 等大 JSON 结果（压缩证据噪音，收口 issue #1 实测观察）。
- 收口 issue #1 三项遗留 P2（见上）。

## [@caleee/dsh-brain-capture@0.1.1] - 2027-01-01

### Fixed

- 跳过 `origin=subagent` 的子代理会话：`tools/result` 与 `agent/turn-stopping` 不再提醒、不写 marker；避免 dsh-pipeline 等父流程把子代理最终文本当作报告时被提醒确认文本替换。

## [@caleee/dsh-feedback@0.1.0] - 2027-01-01

### Added

- 首个版本 `@caleee/dsh-feedback`（自用型，不进入插件市场）：监控自研 skill / DSH 插件 / CLI / MCP 使用中的异常与可优化信号，回合结束提醒一次；`feedback_list`、`feedback_sync`、`feedback_submit`、`feedback_start`、`feedback_update` 五个工具通过本机 `gh` 完成 GitHub Issue 的查重、投递、认领、评论与关闭；`feedback_start` 汇总 issue 正文/证据与本机会话日志摘录，生成调查简报与二次确认清单。
- 版本化监控清单 `monitors.json`（16 个 skill + 3 个插件，支持 `cli` / `mcp` 条目）；从 `skills.json` 与 `packages/*` 感知新增/移除（损坏文件记 `notes` 并 warn、不误报移除；`cli`/`mcp` 不自动移除），经用户确认后写入本地 override。
- 价值分级与确认门：high/medium 自动投、low 需用户确认、查重命中需确认；查重失败 fail-closed（`duplicate_check_failed`）；high 无证据需确认（`insufficient_evidence`）、medium 无证据提示 `evidenceWarning`；证据自动脱敏（JSON 引号键/下划线环境变量/嵌套字段）并受每监控对象 10 条、每会话 30 条上限约束。
- 内置 runtime skill `dsh-feedback`（投递与处理 SOP）；README、`docs/DETAIL.md`、locale、icon、LICENSE、`cordis.patch.yml` 与 39 项测试（lib 17 + plugin 22）。

## [@caleee/dsh-pipeline@0.2.3] - 2027-01-01

### Fixed

- 审查子代理报告校验：Standards / Spec 报告必须包含角色标题（`## Standards 审查` / `## Spec 审查`）与 `- 结论:` 行；若子代理最终输出为提醒确认文本（如 brain-capture 提示导致）或缺少角色格式，则该轴判失败，不再写入无效审查报告。
- 子代理 prompt 明确要求忽略与任务无关的系统提醒（brain-capture / brain inbox 提示），不要用确认文本替换最终报告。
- 新增 `reviewMaxAttempts` 配置（默认 3）：连续重审超过上限后 `pipeline action="run"` 返回 `REVIEW_MAX_ATTEMPTS_EXCEEDED`，不再自动派发，提示将 findings 记入遗留并由用户裁决（或调高上限）。
- 中断恢复：`activeRuns` 记录 `{ ring, at }` 并按超时预算恢复孤儿守卫；`stop` / `start` 清理 in-flight 守卫；`stop` 把残留 `running` 的 simplify / review 记录标为 `failed`（`stopped by user`）。

## [@caleee/dsh-feedback@0.0.0] - 2026-12-31

### Added

- 新增自用型插件 `@caleee/dsh-feedback`（开发版 0.0.0，未发布；不进市场）：监控自研 skill / DSH 插件 / CLI / MCP 的实际使用与失败信号，回合结束提醒一次；`feedback_list`、`feedback_sync`、`feedback_submit`、`feedback_start`、`feedback_update` 五个工具通过本机 `gh` 完成 GitHub Issue 的查重与投递、认领、评论与关闭；`feedback_start` 汇总 issue 证据与本机会话日志摘录，生成调查简报与二次确认清单。
- 版本化监控清单 `monitors.json`（初始注册 `caleee/skills` 全部 skill 与 `caleee/dsh-plugins` 全部插件，数据结构支持 `cli`/`mcp` 条目）；从 `skills.json` 与 `packages/*` 感知新增/移除，经确认后写入本地 override。
- 内置 runtime skill `dsh-feedback`（价值分级：high/medium 自动投、low 需用户确认；投递与处理 SOP）；证据自动脱敏/截断；README、`docs/DETAIL.md`、locale、icon、LICENSE、`cordis.patch.yml` 与 lib/plugin 测试。

## [@caleee/dsh-brain-capture@0.1.0] - 2026-12-31

### Added

- 首个版本 `@caleee/dsh-brain-capture`（自用型，不进入插件市场）：由 brain 仓的 `dsh-brain-capture` 迁入并在本仓正规化。会话使用写入/执行类工具后，回合结束注入一次节流提醒；命中配置/凭据特征时提示先跑 `brain center intake`，只提醒、不写 inbox。
- 会话级一次提醒（`$XDG_CACHE_HOME/brain-capture/<session-id>` 原子标记 + 7 天旧标记清理 + `steer` 失败回滚重试）、配置/凭据命中分支、异常仅 warn；支持 `brainRoot`/`cacheDir`/`maxAgeMs` 配置与环境变量 `BRAIN_ROOT`/`XDG_CACHE_HOME`。
- 正规化包结构：`lib.js` 纯函数 + `index.js` 接线；写入/执行/终端控制类工具名单（`write`、`edit`、`apply_patch`、`str_replace_editor`、`bash`、`pwsh`、`exec_command`、`write_stdin`、`run_code`、`cua_run_code`、`terminal_open`、`terminal_send`、`terminal_signal`）；README、`docs/DETAIL.md`、locale、icon、LICENSE、`cordis.patch.yml`、13 项 mock 测试。

## [Repository] - 2026-12-31

### Added

- 新增自用型插件开发版 `packages/dsh-feedback`（`@caleee/dsh-feedback@0.0.0`，未发布）：根 README 插件表与安装示例、AGENTS 运行时依赖边界补充其调用本机 `gh`/读取本机会话日志的例外说明；CHANGELOG 增加 dsh-feedback 0.0.0 章节（不动 `[Unreleased]`）。
- 发布与校验支持两类插件：`package.json` 设 `private: true` 为自用型（不进入 `market/index.json`），未设/`false` 为市场型；两类共用 SemVer、CHANGELOG、tag、GitHub Release、tarball 与 `release-check`。发布脚本支持自用型 plan/publish、Release notes、tag/CHANGELOG/commit 对称校验与市场泄漏拦截；发布脚本补自用型回归测试。
- `pnpm pack:check` 覆盖所有包（`pnpm -r exec npm pack --dry-run`）；CI 使用 `pnpm pack:check`。

### Changed

- 发版 `plan` 输出 `type`；自用型 plan 额外输出最近 release tag（`latestRelease`/`latestTag`；市场型用 `marketLatest`）；`publish` 对自用型跳过 `market/index.json` 与市场提交；版本单调性对市场型看市场最新、对自用型看最近 release tag。
- 文档统一两类插件口径：README、AGENTS、`docs/RELEASING.md`、`docs/ADDING_PLUGIN.md`、`dsh-plugin-release` skill、`market/README.md`；发布 Action/Workflow 输入说明支持两类插件。

### Fixed

- `dsh-pipeline` 审查循环加固：校验子代理报告格式（缺角色标题/结论或为提醒确认文本时判失败，不写报告）；新增 `reviewMaxAttempts`（默认 3）重审上限（超限返回 `REVIEW_MAX_ATTEMPTS_EXCEEDED`）；`stop`/`start` 清理中断遗留的 in-flight 守卫与 `running` 记录（孤儿守卫按超时预算可恢复）。`dsh-brain-capture` 跳过 `origin=subagent` 的子代理会话（不提醒、不写 marker），避免其 steer 提醒替换子代理最终报告。
- `release-check` 对自用型按 tag 所在 commit 校验包信息与 CHANGELOG、拒绝非版本变更提交（防移动 tag），并允许只有自用型插件时缺省 `market/index.json`。
- 已发布 tag 解析统一遵循 `config.tagFormat`（`baseTagFor`、plan/publish 的最近 release 版本），`latestRelease`/`latestTag` 仅由自用型 plan 输出。

## [@caleee/dsh-pipeline@0.2.2] - 2026-12-31

### Added

- 发版自动化测试：新增 `scripts/release/cli.test.mjs`（11 项 CLI/门禁集成测试）与 `scripts/release/lib.test.mjs`（13 项纯函数测试）；根 `pnpm test` 同时运行包测试与发布测试。

### Changed

- 发版自动化：LLM 环境变量固定为 `RELEASE_LLM_API_BASE/KEY/MODEL`（唯一定义在 `scripts/release/llm.mjs` 的 `LLM_ENV`；`release.config.json` 只放默认端点/模型/超时）。
- 发布提交 subject 缩短为 `chore(release|market): 发布 <version>`，并校验单行、中文与 ≤72 字符。
- 发布产物的 tarball/notes 临时目录默认自动清理（`--keep-temp` 保留）。
- 发布计划支持 `--out` 另存文件、`--json` 仅用于 `plan`；`--force`/`--date`/`--title`/`--keep-temp` 等可选参数已写入文档。
- 文档与配置口径统一：占位符 `<dir>/<package>/<profile>`、`tagMessage` 消费点、`gh run watch` 非交互示例、Action 输入互斥与 Secrets 规则、`market/README.md` 自动化流程说明。
- 市场索引更新时复用展示字段逻辑，并覆盖已有条目的刷新。

### Fixed

- 发版 CLI 对 `--llm`/`--notes-file`、`--plan`/`--llm`、`--plan`/`--notes-file` 互斥显式报错；`--plan` 仍强制 `engines.dsh`。
- 发布前校验默认分支、`nextVersion > 当前版本` 且 `> 市场最新`、重复 tag 与脏工作区；`plan` 基线在当前版本未发布时回退最近 canonical/legacy tag。
- LLM 调用异常全程捕获并回退确定性计划；提交文本清洗后再送入 prompt。
- 仅文档/元数据变更（README/CHANGELOG/docs/locale/icon）按 patch 处理，即使来自 `feat` 提交；运行时 `skill/`、`protocol/` 视为行为变更。
- `release-check` 对未发布新插件/新版本在非严格模式仅提示 warning；配置或市场 JSON 读取失败统一为友好错误。
- Action 对 `use_llm=true` 与 `notes` 同时提供在预检前直接拒绝（不产生提交）。

## [@caleee/dsh-pipeline@0.2.1] - 2026-12-31

### Changed

- README 补充说明自动化发版与市场更新流程：由 LLM 生成版本与 CHANGELOG 计划，再由脚本执行 bump/tag/Release/市场索引，并支持通过 GitHub Action 一键发布。

### Fixed

- README 澄清兼容性说明：官方 dsh-acp 不暴露 ask_user_question（unknown tool），这与 headless 的 NO_PROVIDER 同属缺少 answerer 的情形，避免误导读者的兼容性判断。

## [0.2.0] - 2026-12-31

首个 GitHub 分发版本（`@caleee/dsh-pipeline`）；不发 npm 包，通过 GitHub tag / commit + `path:/packages/dsh-pipeline` 安装。

### Added

- 六环内置流水线：`align → plan → execute → simplify → review → finish` 全部由插件协议与宿主状态机驱动，默认 `idle` 不介入，仅在用户显式 `/pipeline` 或明说「走流水线 / 走 pipeline」时激活。
- 内嵌 `pipeline` runtime skill 与项目声明模板（`skill/SKILL.md`、`skill/TEMPLATE.md`），`pipeline action="template"` 可取回；同名冲突时 project > runtime > user。
- 按环系统协议注入（`pipeline:protocol`，仅 active 且非子代理）：align / plan / execute / simplify / review / finish；`agent/inbox/claimed` 提前触发，使首请求即带 align 协议。
- 内置 align 追问硬门：`PIPELINE_ALIGN_GATE` 在本轮无 `ask_user_question` 实答前拒绝非只读工具；实答计数用会话投影（`dsh-pipeline-align`）并带回退计数；`advance` 需本轮实答 ≥1 或用户 override。
- 内置 plan 审批兜底：`exit_plan_mode` 仅在 `value.approved === true` 时记录批准；`ask_user_question` 审批选项（真实用户选择/输入）亦可记录 `planApproved`。
- 内置 simplify 子代理：`subagents.startActivation({ provider:'spawn', delivery:'caller', childId, parent })` 自动派发；工具白名单遮罩（禁用 `subagent*`/`pipeline`/`ask_user_question` 等）；结果写入 `## 简化`；失败/超时拒绝 `advance`，`pipeline action="run"` 重试。
- 内置 review 双轴子代理：Standards × Spec 并行、互不可见、不合并/不重排；只读工具遮罩（`read/grep/glob/read_image` 等）；报告落项目声明报告落点并写入 `## 审查`；缺轴/失败/无报告拒绝 `advance`。
- 内置 finish：自动执行项目声明的门禁命令（超时/退出码/输出尾记录、追加 `## 执行记录`），失败阻止 `advance`，`run` 重跑；内置提交规范检查（Type 英文 + 中文 subject ≤50/72、禁 emoji、body why、`git commit --only`）；未声明门禁命令时按最小默认跳过并记录。
- 审查/门禁过期保护：review 与 finish 记录工作树内容指纹（`baselineRef` 固定为解析后的 commit sha，排除计划/报告/`.agents/`）；审查后改代码返回 `PIPELINE_REVIEW_STALE`；门禁后改代码 `advance` 自动重跑门禁；仅提交或回填计划/报告不会使结果过期。
- 项目声明解析（`AGENTS.md`，回退 `CLAUDE.md`）：计划落点、报告落点、门禁命令、审查基准、红线、提交纪律；自定义计划落点在 `planPath` 绑定前即可写。
- 插件元数据：`cordis.patch.yml`（bundle patch）、`locale/{en,zh}.json`、`docs/DETAIL.md` + `docs/preview.svg`、`icon.svg`、包内 `LICENSE`、Node/DSH `engines`、peer `@deepseek-ai/dsh-tools`。
- 仓库工程：pnpm workspace、根脚本（`test` / `pack:check` / `release:check`）、CI（Node 26、pnpm 10.34.5）、`CHANGELOG.md`、`docs/RELEASING.md`、`market/index.json` 市场索引与版本一致性校验。

### Changed

- 显式触发/退出/状态机迁移自 brain 旧插件（v2 状态、`idle`/`done` 回退、`triggerTurn`、override 仅用户原话、一次 `advance` 只进下一环、v1 状态整份重置）。
- 质量环从依赖外部 `/grill hard`、`/sonata-simplify`、`code-review`、`commit-message` 改为插件内置，不依赖第三方插件或外部 skills，也不调用 human slash 命令。
- 分发改为 **GitHub 地址安装**（`github:caleee/dsh-plugins#<ref>&path:/packages/dsh-pipeline`），不发布 npm 包。

### Fixed

- `git status --porcelain` 首行前导空格被 trim 导致 `README.md` 被解析为 `EADME.md`。
- 声明 `审查基准: main` 等分支时，finish 提交移动分支导致门禁误判过期并重跑；现固定为 commit sha（`baselineRef`）。
- 先审批后绑定首个 `planPath` 会丢失批准；现仅在替换已有计划时重置 `planApproved`。
- 审查/简化/状态行标题与格式变体（如 `## 审查基准` 前缀、`- 状态: 已完成`）误判；改用全节扫描与 `isPlanDone`。
- 子代理超时未取消已发布激活；现超时调用 `dispose()` 并返回超时失败。
- 自定义计划落点（如 `docs/plans/`）在绑定 `planPath` 前被默认目录规则误拦。
- `subagentModel` 含 `/` 的完整模型 id 被误拆 provider；现 provider 仅取 `subagentProvider` 或宿主当前 provider。
- 计划/报告写入失败被静默忽略；现返回明确失败错误。
- finish 协议先提交后回填导致被 git 跟踪的计划留下未提交改动；改为先回填计划再以精确 pathspec 提交。
- 审查/门禁结果不检测通过后的代码改动；现与工作树指纹绑定。

[Unreleased]: https://github.com/caleee/dsh-plugins/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/caleee/dsh-plugins/releases/tag/v0.2.0
