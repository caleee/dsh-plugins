# 版本与发布（Versioning & Releasing）

本仓是 pnpm monorepo，`packages/*` 中带 `dsh.bundle.patch` 的包都是插件。插件按分发方式分为**两大类**：

| 类型 | 判定 | 插件市场 | 其余待遇 |
|---|---|---|---|
| **市场型** | `package.json` 未设 `private` 或 `private: false` | 进入 `market/index.json`，市场可查 | 相同 |
| **自用型** | `package.json` 设 `"private": true` | **不进入** `market/index.json`，市场查不到 | **与市场型相同**：SemVer、CHANGELOG、Git tag、GitHub Release、tarball、发版自动化、`release-check` 校验、测试与文档 |

两类插件都**只通过 GitHub 分发（tag/commit + `path:` + GitHub Release）**，不发布 npm 包。发版由 **agent-LLM 驱动**：LLM 生成发布计划（版本级别 + CHANGELOG/Release notes），确定性脚本执行并校验，GitHub Action 固化发布链路；操作入口是项目 skill [`.dsh/skills/dsh-plugin-release/SKILL.md`](../.dsh/skills/dsh-plugin-release/SKILL.md)。

## 1. 版本控制模型

- **语义化版本（SemVer 2.0.0）**：`MAJOR.MINOR.PATCH`；`0.x` 阶段：`BREAKING`/`feat` → minor，其余 → patch；`1.0.0+`：`BREAKING` → major、`feat` → minor、其余 → patch。预发布用 `-rc.N` 等后缀。
- **新包初始版本**：新插件 `package.json` 初始写 `0.0.0`（未发布开发版），首次发布用 `--bump minor` 得 `0.1.0`（或 `--version <高于当前版本>`）。
- **单包单一真源**：每个插件自己的 `packages/<dir>/package.json` 的 `version`（`<dir>` 是插件目录名，如 `dsh-pipeline`；`<package>` 是 scoped 包名，如 `@caleee/dsh-pipeline`；`<profile>` 是 DSH profile）。`CHANGELOG.md`、Git tag、GitHub Release、市场型插件的 `market/index.json` 均引用它，由 `pnpm release:check` 校验一致。
- **兼容性范围不是版本号**：`engines.dsh` 声明可运行的 DSH 版本范围（当前 `>=0.4.0-rc.2 <0.5.0`），`peerDependencies` 的官方 DSH 包保持同范围；`engines.node` 与 DSH 对齐。**不写 `workspace:`**。
- **Tag 约定（多插件）**：`<package>@<version>`（例如 `@caleee/dsh-pipeline@0.2.1`、`@caleee/dsh-brain-capture@0.1.0`）；两类插件都用 canonical tag，annotated tag 的 message 模板在 `release.config.json#tagMessage`（默认 `{tag} — 发布 {name} {version}`，支持 `{tag}`/`{name}`/`{version}`；由 `scripts/release.mjs` 的 `git tag -a <tag> -m` 消费）。所有版本（含 `0.2.0`）均使用 canonical tag；`0.2.0` 的历史 tag 已迁移为 `@caleee/dsh-pipeline@0.2.0`。
- **CHANGELOG 标题**：新版本用 `## [<package>@<version>] - YYYY-MM-DD`；历史 0.2.0 的 `## [0.2.0]` 通过 `legacyChangelogHeadings` 兼容。`[Unreleased]` 是发布脚本优先搬入新版本的唯一区块；**多插件仓库中 `[Unreleased]` 只放即将发布的那一个插件的条目**（整段会被搬入），仓库级/发版工具/文档口径等不归属单个插件的变更放在 `## [Repository] - YYYY-MM-DD` 节（脚本不会搬入）。
- **市场索引（仅市场型）**：`market/index.json`（format 1，Git source）。每个市场型插件的显示元数据（title/description/icon/author/homepage/repository）自动从包内 `locale`、`icon`、`package.json` 生成/刷新；`versions[]` 按 SemVer 降序，`source.commit` 固定为该版本的 release commit（tag 指向它），`engines.dsh` 与包一致。**自用型插件（`private: true`）不得出现在 `market/index.json`**；`release.mjs publish` 与 `release-check` 都会强制这一点。
- **GitHub Release（两类都创建）**：每个 tag 一个 Release；notes 来自脚本生成的 Release notes（安装段 + 对应 CHANGELOG 正文）；市场型 notes 含市场索引行，自用型 notes 标注“自用型插件（不进入插件市场索引）”；附件是 `npm pack` 的 tarball（仅归档/离线安装用，不是 npm 发布）。
- **版本单调性**：`nextVersion` 必须 `> 当前包版本`；市场型还必须 `> 市场最新版本`；自用型还必须 `> 最近已发布 tag 版本`（仓库无对应市场条目，用 tag 当已发布版本真源）。
- **不自动改版本号**：版本级别/版本号由 LLM 计划 + agent（或用户）决定；脚本只执行已确认的计划并强制一致性。

## 2. 工程化组件

| 组件 | 作用 |
|---|---|
| [`release.config.json`](../release.config.json) | 仓库/分支、插件目录、CHANGELOG、市场索引、tag/CHANGELOG 格式、legacy 映射、市场默认元数据/分类、LLM 默认端点/模型/超时（**不含环境变量名**；变量名固定为 `scripts/release/llm.mjs` 的 `LLM_ENV`）、提交/Release 文案模板 |
| [`scripts/release.mjs`](../scripts/release.mjs) | `plan`（LLM 或确定性生成版本/CHANGELOG 计划，输出 `type`）与 `publish`（执行完整发布；市场型写市场索引，自用型跳过）CLI |
| [`scripts/release/lib.mjs`](../scripts/release/lib.mjs) + `lib.test.mjs` | 纯函数（SemVer、CHANGELOG、市场索引、类型判定、tag 解析、提交解析、Release notes）与单测 |
| [`scripts/release/llm.mjs`](../scripts/release/llm.mjs) | OpenAI 兼容 `/chat/completions` 调用（默认本机 magpie 网关）；严格 JSON 输出；失败回退 |
| [`scripts/release-check.mjs`](../scripts/release-check.mjs) | 多插件版本一致性门禁（市场型校验市场+tag+commit；自用型校验 tag commit 内包信息与 CHANGELOG、版本变更锚点且禁止进市场；`--strict` 要求当前版本已发布）；CI 执行 |
| [`.github/actions/release/action.yml`](../.github/actions/release/action.yml) | 可复用 composite Action：安装 → pre-release checks（`pnpm test` / `pnpm pack:check` / `pnpm release:check`）→ `scripts/release.mjs publish` |
| [`.github/workflows/release.yml`](../.github/workflows/release.yml) | `workflow_dispatch` 发版入口（Agent/human 触发；两类插件共用） |
| [`.dsh/skills/dsh-plugin-release/SKILL.md`](../.dsh/skills/dsh-plugin-release/SKILL.md) | agent 发版 SOP（LLM 计划→审核→发布→校验） |
| `pnpm release:plan` / `release:publish` / `release:check`（`:strict`）/ `pnpm test:packages` | 本地便捷别名（等价 `node scripts/release.mjs plan|publish`、`node scripts/release-check.mjs [--strict]`、`pnpm -r test`；本 SOP 统一用 node/`pnpm test`/`pnpm release:check`，别名供直接调用） |

## 3. Agent-LLM 驱动发版 SOP（正常流程）

> 只有用户明确要求发版/升级市场版本时才执行 push/tag/Release；只读 `plan` 可随时预览。完整步骤见 `dsh-plugin-release` skill。

1. **前置**：工作区干净、在 `main`、与远端同步、CI 绿；要发布的改动已提交（`plan` 只统计自上个 tag 以来触及插件目录的提交）。
   - **CHANGELOG 作用域**：`[Unreleased]` 只保留本次发布插件的条目（与 `plan.changelogBody` 对齐）；仓库级变更放 `[Repository]` 节，避免被整段搬进插件版本。
2. **LLM 生成计划**：
   ```sh
   node scripts/release.mjs plan --plugin @caleee/dsh-pipeline --llm --json > /tmp/release-plan.json
   # 自用型同样用法：
   node scripts/release.mjs plan --plugin @caleee/dsh-brain-capture --bump minor --llm --json > /tmp/brain-plan.json
   ```
   - 输出 `type`（`market`/`private`）、`bump`、`nextVersion`、`tag`、`changelogBody`、`llm`（模型/理由/失败回退信息）；自用型 `marketLatest` 为 `null`，`latestRelease`/`latestTag` 给出最近已发布 tag。
   - 指定版本/力度：`--version X.Y.Z` 或 `--bump patch|minor|major`；`--no-llm` 可跳过 LLM。
   - LLM 调用：默认 `http://127.0.0.1:3425/v1` + `opencode-go/deepseek-v4.1-flash`（magpie 网关）；固定环境变量接口 `RELEASE_LLM_API_BASE` / `RELEASE_LLM_API_KEY` / `RELEASE_LLM_MODEL`（CLI 与 Action 共用，不再各自定义变量名；默认值在 `release.config.json` 的 `llm.defaultApiBase/defaultModel`）。**任何失败（网络/HTTP/坏 JSON/异常）都回退确定性计划并写入 `llm.error`**，不会自动瞎编，也不会抛出未捕获异常。
   - `plan`：`--llm` 与 `--notes-file` 互斥；`--json` 打印计划 JSON，`--out <file>` 另外写入文件（可同用）；`publish` 始终输出 JSON，`--json` 仅用于 `plan`。
   - `publish`：`--plan <file>` 与 `--llm`/`--notes-file` 互斥（计划文件已含版本与文案，直接改 `plan.changelogBody`）；可选 `--dry-run` 仅预览、`--force` 在无相关变更时仍发布、`--date YYYY-MM-DD` 指定 CHANGELOG 日期、`--title <title>` 指定 Release 标题、`--keep-temp` 保留 tarball/notes 临时目录（默认自动清理）；`--no-push`/`--skip-release` 仅用于分段调试。
3. **agent 审核**：对照 `git log <baseTag>..HEAD -- <plugin.dir>` 核对 `changelogBody`（只写真实变更、不编造；必要时手改 plan JSON 的 `changelogBody`）。确认版本级别/`nextVersion`。
4. **发布（推荐 GitHub Action）**：
   ```sh
   gh workflow run release.yml --repo caleee/dsh-plugins \
     -f plugin=@caleee/dsh-pipeline \
     -f version="$(jq -r .nextVersion /tmp/release-plan.json)" \
     -f notes="$(jq -r .changelogBody /tmp/release-plan.json)"
   RUN=$(gh run list --repo caleee/dsh-plugins --workflow release.yml -L 1 --json databaseId --jq '.[0].databaseId')
   gh run watch "$RUN" --repo caleee/dsh-plugins --exit-status
   ```
   - Workflow 输入：`plugin`（必填，市场型/自用型均可）、`bump`（`auto|patch|minor|major`，表单默认 `auto`；`version` 为空时用）、`version`（可选，覆盖 bump）、`notes`（agent-LLM 审核后的 changelog/notes 正文）、`use_llm`（true 时由 Action 自身调 LLM，需配置 `RELEASE_LLM_*`；失败回退确定性）、`dry_run`。**二选一：`notes`（agent 审核后的变更文案）或 `use_llm=true`（Action 自调 LLM）**；两者同时提供时 Action 在预检前直接拒绝（不进入预检、不会产生任何提交）。
   - 也可本机执行：`node scripts/release.mjs publish --plugin @caleee/dsh-pipeline --plan /tmp/release-plan.json`（或 `--version --notes-file`；`--dry-run` 仅预览；自用型换成对应 `--plugin` 与计划文件）。
5. **发布脚本执行顺序**：
   1. `packages/<dir>/package.json` version → next；`CHANGELOG.md` 插入新版本章节（Unreleased 手写内容优先）；
   2. commit A（精确 pathspec：包清单 + CHANGELOG，subject `chore(release): 发布 <version>`，body 含插件名/版本）→ annotated tag `<package>@<version>`；
   3. **仅市场型**：更新 `market/index.json`（自动生成/刷新插件条目与 icon，追加版本，`source.commit=A`）→ commit B（`chore(market): 发布 <version>`）；**自用型跳过本步**（无市场提交、`market/index.json` 不变）；
   4. `npm pack` tarball + SHA256、生成 Release notes（按类型：自用型不含市场索引行）；
   5. `git push origin HEAD:main` + `git push origin <tag>`；
   6. `gh release create <tag> <tarball> --title <tag> --notes-file ...`（两类都创建；已存在则跳过）；
   7. `node scripts/release-check.mjs --strict` 最终校验（市场型校验市场/tag；自用型校验 tag/CHANGELOG/commit 且确认不在市场索引）。
6. **校验与汇报**：`pnpm release:check --strict`、`gh release view <tag>`、`git ls-remote origin refs/tags/<tag>`；市场型看 `market/index.json` 最新版本；向用户报告插件名、类型、版本/tag/Release URL/tarball SHA256/commit，自用型注明“未进入市场索引”。
7. **消费**：
   - 安装 pin tag：`dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<tag>&path:/packages/<dir>"`（或 pin 40 位 commit）；自用型同样安装，只是市场查不到。
   - 市场索引（仅市场型）：DSH 插件市场启用 Custom plugin indexes 后添加 `git+https://github.com/caleee/dsh-plugins.git?path=market%2Findex.json&ref=main`。

### Action 的可选 LLM 配置（GitHub 仓库 Settings）

若希望 Action 自身（`use_llm=true`）调用 LLM：在仓库 **Variables** 配置 `RELEASE_LLM_API_BASE`、`RELEASE_LLM_MODEL`（OpenAI 兼容网关地址/模型；Variables 为空时回退读取同名 Secrets），在 **Secrets** 配置 `RELEASE_LLM_API_KEY`（**key 只从 Secrets 读取**；本地网关可不设 key）。环境变量名是**固定接口**，唯一定义在 `scripts/release/llm.mjs` 的 `LLM_ENV`（CLI/Action 共用）；`release.config.json` 只提供默认 API base/模型/超时，不是变量名的真源。**默认推荐 agent 本地用 magpie 网关生成/审核计划后把 `notes` 传给 Action**（此时不要设 `use_llm=true`）；无 LLM 配置或调用失败时 `use_llm=true` 会自动回退确定性提交摘要，`llm.error` 记录在日志里。

## 4. 多插件规则（以后新插件照做）

- 新插件放进 `packages/<dir>/`（清单见 [`docs/ADDING_PLUGIN.md`](ADDING_PLUGIN.md)）；`listPlugins` 自动发现带 `dsh.bundle.patch` 的包；`release-check` 逐个校验。
- **先选类型**：对外发布到市场 → 不设 `private`（或 `false`），即市场型；自用专用、不发布到市场 → `package.json` 设 `"private": true`，即自用型。`private` 只用于表达分发类型，不是“不可安装”；自用型也能通过 GitHub/本地 link 安装、`npm pack` 归档，但永不写市场索引、不 `npm publish`。
- **一次发布一个插件**：`--plugin <package>`；各插件独立版本、独立 tag（`<package>@<version>`）、市场型独立市场 `plugins[]` 条目与 `versions[]`；自用型没有市场条目。
- 市场条目自动生成（仅市场型）：title/description 来自 `locale/{en,zh}.json`，icon 来自 `package.json#icon`（内联 data URL，≤32 KiB），author/homepage/repository 来自包元数据；分类/标签在 `release.config.json` 的 `market.plugins` 补充（可选）。自用型同样保留 locale/icon/README/DETAIL（与市场型同规格），只是不消费进市场索引。
- 提交 A 只改该插件的 `package.json` 与 `CHANGELOG.md`；市场型额外有提交 B（只改 `market/index.json`）；自用型没有提交 B。
- **CHANGELOG 作用域**：`[Unreleased]` 只放本次发布插件的条目（发布时整段搬入该版本）；仓库级变更放 `## [Repository] - YYYY-MM-DD` 节；发布前用 `plan` 的 `changelogBody` 或 `git diff` 核对，不要把仓库级/其他插件条目混入 `[Unreleased]`。
- 首次发布：无历史 tag，`plan` 读取该插件目录全部提交（最多 100 条）；新插件 `package.json` 初始版本写 `0.0.0`，首次用 `--bump minor`（→ `0.1.0`）或 `--version <高于当前>`。
- 变更只影响一个插件时，其他插件不会被 bump；`release-check` 对未发布的新插件/新版本只 warning（`--strict` 报错）。

## 5. 一致性门禁（`pnpm release:check` / `--strict`）

对每个插件（两类共同）：

- 包 `version` 合法 SemVer、有 `engines.dsh`、`CHANGELOG.md` 有当前版本章节（canonical 或 legacy；自用型已发布版本还校验 tag commit 内的章节）；
- 当前版本已发布（有 canonical/legacy release tag 且内容一致）→ 通过；更新但未发布 → 默认 warning，`--strict` error；低于已发布最新版本 → error；未发布新插件（如 `0.0.0`）默认 warning，`--strict` error（首次发布后通过）。

市场型额外：

- 市场索引存在该插件条目；`versions` 降序、版本合法、`source.type=git`、`url=https://github.com/caleee/dsh-plugins.git`、`path=packages/<dir>`、`commit` 40 位 hex、`engines.dsh` 与条目一致；
- 每个市场版本的 commit 在本地 git 中可解析（浅克隆时跳过并警告）、该 commit 下 `packages/<dir>/package.json` 的 `name/version/engines.dsh` 与市场条目一致；每个市场版本的 release tag 存在且指向 `source.commit`；对应 CHANGELOG 章节存在。

自用型额外：

- **不得出现在 `market/index.json`**（出现即 error，防止“自用变市场”或市场泄漏）；
- 对每个已存在的 release tag（canonical 或配置的 legacy）校验：tag 指向 commit 下 `package.json` 的 `name/version` 与 tag 版本一致（当前版本还校验 `engines.dsh` 与当前包一致）；tag commit 内的 `CHANGELOG.md`（不是只在 HEAD 查）有该版本章节；tag 必须位于版本变更提交（父提交包版本不同于该版本），防止把 tag 移到后续同版本 docs commit；
- 当前版本必须有对应 release tag（`--strict` 强制；非 strict 未发布仅 warning）；未发布时 HEAD 的 `CHANGELOG.md` 需有该版本章节（非 strict 仅 warning）；
- 版本单调性以最近 release tag 为已发布最新版本（无市场索引可参照）。
- 只有自用型插件的仓库可以没有 `market/index.json`；含市场型插件时仍强制要求市场索引存在。

CI：`pnpm test`（包测试 + 发布脚本单测）、`pnpm pack:check`（所有包 `npm pack --dry-run`）、`pnpm release:check`；`actions/checkout` 用 `fetch-depth: 0` 以读取全部 tag/历史。
Action 自检：`release.yml` 的 composite action 在发布前运行 `pnpm test`、`pnpm pack:check`、`pnpm release:check`，发布后脚本再跑 `release:check --strict`；用 `GITHUB_TOKEN` 推送的 bot 提交不会再触发 `ci.yml`（GitHub 防递归规则），因此发布 workflow 的自检即发布门禁。

> **发布顺序提示**：`--strict` 要求仓库内所有插件的当前版本都已发布；新建插件在首次发布前处于 `0.0.0`（无 tag），此时发布其他插件会通过发布本身但在末尾 strict 校验处失败。请**先发布新插件的首个版本**，再发布其他插件（2027-01-01 发布 0.2.3 时遇到过此顺序问题）。

## 6. 失败恢复与回滚

- 发布前（plan/审核/`dry-run`/pre-release checks）失败：无任何提交，修正后重跑。
- 发布脚本 `publish` 在写入前校验：工作区干净、在默认分支（非 GitHub Actions 环境）、`nextVersion > 当前版本` 且 `> 已发布最新`（市场型：市场最新；自用型：最近 release tag）、目标 tag 不存在、`engines.dsh` 存在、自用型不在市场索引；CLI 参数/IO/计划 JSON 错误统一以 `[release] ERROR:` 退出；tarball/notes 临时目录默认自动清理（`--keep-temp` 保留）。
- **已提交/打 tag 但 push 或 Release 失败**：查看 Actions 日志/本地输出；
  - tag 已在本地但未推：`git push origin <tag>`；
  - commit 已推但 Release 未建：`gh release create <tag> --repo caleee/dsh-plugins --title <tag> --notes-file <notes> [<tarball>]`；
  - 市场型市场索引未推：`git push origin main`；若脚本在 commit A 后中断，可手工按 `release-check` 提示补 `market/index.json`（但不要移动 tag/改 source.commit）；自用型无市场索引步骤，不存在此恢复分支。
- **绝不** `npm publish`、不重打/移动已发布 tag、不改已发布版本的 `source.commit`、不手改已发布 CHANGELOG 历史（可新增修订说明）、不让自用型插件进入市场索引。
- **回滚**：安装旧 tag/commit：`dsh plugin --profile <profile> remove <package>` → `add "github:caleee/dsh-plugins#<old-tag>&path:/packages/<dir>"` → 重启宿主；市场历史版本保留在 `versions[]`（市场型），客户端可安装任一精确版本（当前市场的版本选择以客户端为准）。
- 历史：0.2.0 是首次发布，tag 已统一为 `@caleee/dsh-pipeline@0.2.0`；所有版本均使用 canonical tag `<package>@<version>` 与 `## [<package>@<version>]` CHANGELOG 标题（0.2.0 的旧 CHANGELOG 标题仍由 `legacyChangelogHeadings` 兼容）。

## 7. 当前状态（2027-01-01）

- **市场型**：`@caleee/dsh-pipeline`，已发布 `0.2.0`、`0.2.1`、`0.2.2`、`0.2.3`（canonical tag `@caleee/dsh-pipeline@0.2.3`；见 Release 与市场索引）。
- **自用型**：`@caleee/dsh-brain-capture`（`private: true`），迁移自 brain 仓并完成正规化；已发布 `0.1.0`、`0.1.1`（tag `@caleee/dsh-brain-capture@0.1.1`、GitHub Release + tarball `caleee-dsh-brain-capture-0.1.1.tgz`），**未进入 `market/index.json`**；安装走 GitHub tag + `path:/packages/dsh-brain-capture` 或本地 link。
- **自用型**：`@caleee/dsh-feedback`（`private: true`），已发布 `0.1.0`、`0.1.1`（tag `@caleee/dsh-feedback@0.1.1`、GitHub Release + tarball `caleee-dsh-feedback-0.1.1.tgz`），**未进入 `market/index.json`**；安装走 GitHub tag + `path:/packages/dsh-feedback` 或本地 link。
- 市场索引：`market/index.json`；安装说明见根 README。
- 发版自动化：`release.config.json` + `scripts/release.mjs` + `scripts/release/llm.mjs` + `.github/actions/release` + `.github/workflows/release.yml` + `.dsh/skills/dsh-plugin-release`。
- 仍由维护者/agent 决定并审核版本级别与文案；没有自动 bump 机器人或 changesets；不发布 npm；不自动部署独立市场站点。
