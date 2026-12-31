# Changelog

本仓遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。
版本真源是 [`packages/dsh-pipeline/package.json`](packages/dsh-pipeline/package.json) 的 `version`；发布流程见 [`docs/RELEASING.md`](docs/RELEASING.md)。

## [Unreleased]

### Added

- 发版自动化测试：新增 `scripts/release/cli.test.mjs`（10 项 CLI/门禁集成测试：plan/bump、LLM 回退、参数与分支守卫、`--out`/配置损坏、dry-run、端到端 publish、`--plan` 缺 engines、legacy+多插件+tag 校验）与 `scripts/release/lib.test.mjs` 13 项纯函数测试；根 `pnpm test` 同时运行包测试与发布测试。

### Changed

- 发版自动化：LLM 环境变量固定为 `RELEASE_LLM_API_BASE/KEY/MODEL`（唯一定义在 `scripts/release/llm.mjs` 的 `LLM_ENV`；`release.config.json` 只放默认 API base/模型/超时，**不含变量名**）；发布提交 subject 缩短为 `chore(release|market): 发布 <version>` 并校验单行/中文/≤72；临时目录默认清理（`--keep-temp` 保留）；`--json` 仅 `plan`、`--out` 另存计划；统一 `release-check`/发布脚本的配置与 JSON 错误摘要。
- 文档：补充 `release.yml` 自检与 bot 推送不重复触发 CI；统一 `<dir>`/`<package>`/`<profile>` 占位符；补齐 `tagMessage` 消费点、Action 输入互斥（`notes` 与 `use_llm=true` 二选一）、Secrets 仅用于 `RELEASE_LLM_API_KEY` 的说明；`market/README.md` 改为自动化流程说明；SOP 说明本地 `pnpm release:plan/publish` 别名等价关系。

### Fixed

- 发版 CLI：`--llm`/`--notes-file`、`--plan`/`--llm`、`--plan`/`--notes-file` 互斥显式报错；发布前校验默认分支、`nextVersion > 当前版本` 且 `> 市场最新`、`engines.dsh`、重复 tag/脏工作区；`plan` 基线在当前版本未发布时回退最近 canonical/legacy tag；`--llm` 异常全程捕获并清洗 prompt；`isDocsOnlyFile` 区分 `skill/`、`protocol/` 与文档；`release-check` 对未发布新插件/新版本非 strict 仅 warning。
- 发布提交与市场索引：docs-only 变更即使来自 `feat` 提交也按 patch（按插件目录实际变更文件判定）；market 展示字段逻辑复用并有 existing 刷新测试；移除 `deterministicPlan` 死代码；`gh release` URL 改用 `gh release view` 读取。
- Action 输入守卫：`use_llm=true` 与 `notes` 非空在预检前直接拒绝（不产生提交），并在 action/workflow 输入说明与文档中写明二选一。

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
