---
name: dsh-plugin-release
description: 发布/升级本仓的 DSH 插件（市场型与自用型；agent-LLM 驱动自动化发版：生成版本与 CHANGELOG，打 tag、建 GitHub Release、市场型更新市场索引并对齐版本；自用型不进市场；GitHub 分发，不发 npm 包）
user-invocable: true
---

# dsh-plugin-release — agent-LLM 驱动的自动化发版

本 skill 是本仓（`caleee/dsh-plugins`）的发版 SOP；**任何插件（`packages/*`，含 `dsh.bundle.patch`）都照此流程发布**。插件分两类：**市场型**（`package.json` 未设 `private`）与**自用型**（`package.json` 设 `private: true`，不进入 `market/index.json`，市场查不到）。两类除市场索引外待遇一致：SemVer、CHANGELOG、tag、GitHub Release、tarball、发版自动化与 `release-check` 校验都相同。确定性操作由 `scripts/release.mjs` 与 GitHub Action 完成；LLM/agent 负责**版本决策 + 变更文案**与最终审核。**不发布 npm 包**。

> 只有用户明确要求「发版 / 发布新版本 / 更新市场版本」时才执行发布动作（push/tag/Release）；否则只做只读 `plan` 并把计划给用户确认。

## 0. 先读与前置检查

1. 阅读 `release.config.json`（仓库、tag 模板、CHANGELOG、市场索引、LLM 端点、legacy tag 映射）与 `docs/RELEASING.md`。
2. 确认发版对象与类型：`--plugin <package>`（如市场型 `@caleee/dsh-pipeline`、自用型 `@caleee/dsh-brain-capture`）；看 `package.json.private`：`true` → 自用型（跳过市场索引/市场提交），否则市场型；多插件仓库**一次发布一个插件**。
3. 确认工作区干净、位于默认分支且与远端同步：`git status --porcelain` 为空；`git status -sb` 不落后；CI 绿。
4. 确认要发布的变更都已提交（`release plan` 只统计自上个 tag 以来**触及插件目录**的提交；未提交的改动会被视为 dirty）。
5. 检查 `CHANGELOG.md`：**`[Unreleased]` 只保留本次发布插件的条目**（发布脚本会整段搬入新版本，仓库级/其他插件条目放 `## [Repository]` 节或移出）；与 `plan.changelogBody` 对齐。

## 1. 生成发布计划（agent-LLM）

```sh
node scripts/release.mjs plan --plugin @caleee/dsh-pipeline --llm --json > /tmp/release-plan.json
```

- `--llm` 调用 OpenAI 兼容端点（固定环境变量 `RELEASE_LLM_API_BASE` / `RELEASE_LLM_API_KEY` / `RELEASE_LLM_MODEL`；本机默认走 magpie 网关 `http://127.0.0.1:3425/v1` + `opencode-go/deepseek-v4.1-flash`），基于 `上个 tag..HEAD` 的提交、插件目录实际变更文件与 diff 统计，输出：
  - `bump`（`patch|minor|major`；按插件目录**实际变更文件**判定：仅文档/元数据变更（README/CHANGELOG/docs/locale/icon 等）→ patch，即使提交类型是 feat；运行时 `skill/`、`protocol/` 视为行为变更。真实行为变更：0.x 的 BREAKING/feat → minor；1.x+ 的 BREAKING → major、feat → minor；其余 patch）
  - `changelogBody`（`### Added/Changed/Fixed` 分组的中文条目）
  - `type`（`market`/`private`）、`nextVersion`、`tag`（`<package>@<version>`）、`llm`（是否使用/模型/理由/错误）；自用型 `marketLatest` 为 `null`，另给 `latestRelease`/`latestTag`（最近已发布 tag）
  - LLM 不可用时脚本自动回退到确定性计划（按 commit type 分组），并在 `llm.error` 中说明；**不要因为 LLM 失败而编造变更**。
- 需要指定版本时：`--version X.Y.Z`；需要固定 bump：`--bump patch|minor|major`。也支持 `--no-llm` 纯确定性计划。`--llm` 与 `--notes-file` 互斥；`--json` 仅用于 `plan`（`publish` 始终输出 JSON）。

**agent 审核计划**（必做）：

- 对照 `git log <baseTag>..HEAD -- <plugin.dir>` 核对 `changelogBody`：只能写实际提交里的变更，删掉臆造/重复/内部实现噪音；补上遗漏的用户可见变更。
- 确认 `nextVersion` 符合 SemVer 与本次变更级别；如用户指定版本，以 `--version` 为准重跑/修改 `plan.json`。`publish` 会强制 `nextVersion > 当前包版本` 且 `> 已发布最新`（市场型看市场最新，自用型看最近 release tag；不允许回退/重发）。
- 需要手改时，编辑 `/tmp/release-plan.json` 的 `changelogBody`（或写一个 notes 文件，发布时用 `--notes-file`）；不要直接改 `package.json`/`CHANGELOG.md` 绕过脚本。
- 计划如有问题已改好，再进入发布。

## 2. 发布（两种路径，推荐 GitHub Action）

### A. GitHub Action（推荐：可追踪的固化学发版）

触发 `.github/workflows/release.yml`（内部调用 composite action `.github/actions/release`）：

```sh
gh workflow run release.yml --repo caleee/dsh-plugins \
  -f plugin=@caleee/dsh-pipeline \
  -f version="$(jq -r .nextVersion /tmp/release-plan.json)" \
  -f notes="$(jq -r .changelogBody /tmp/release-plan.json)"
RUN=$(gh run list --repo caleee/dsh-plugins --workflow release.yml -L 1 --json databaseId --jq '.[0].databaseId')
gh run watch "$RUN" --repo caleee/dsh-plugins --exit-status
```

- `bump` 在表单中选择（默认 `auto`）；传了 `version` 则以 `version` 为准（`bump` 仅作 `auto` 的回退）。
- 可选 `-f use_llm=true`：让 Action 自己调用 LLM 生成计划（需在仓库 Variables 配置 `RELEASE_LLM_API_BASE`、`RELEASE_LLM_MODEL`（为空时回退同名 Secrets），Secrets 配置 `RELEASE_LLM_API_KEY`（仅 Secrets）；**与 `notes` 二选一**，同时给出会被 Action 在预检前直接拒绝、不产生提交；未配置/失败会回退确定性计划）。
- 可选 `-f dry_run=true`：只输出计划，不提交/不推送/不建 Release。
- Action 会：`pnpm test` → `pnpm pack:check` → `pnpm release:check` → 调 `scripts/release.mjs publish`（bump、CHANGELOG、commit、tag、（仅市场型）市场索引、push main+tag、tarball、GitHub Release、严格校验）。

### B. 本机发布（用户在本机要求直接发布时）

```sh
node scripts/release.mjs publish --plugin @caleee/dsh-pipeline --plan /tmp/release-plan.json
# 或：--version X.Y.Z --notes-file <file>；--dry-run 只预览；--no-push/--skip-release 分段调试
```

需要干净的 git 工作区、`gh` 已登录（或 `GH_TOKEN`）；脚本会推送 `main` 与 tag 并创建 GitHub Release。自用型同样发布 tag/Release/tarball，但不写 `market/index.json`、不产生市场提交；若自用型已出现在市场索引，脚本会在写入前拒绝。

## 3. 校验与汇报

发布完成后确认并汇报：

```sh
pnpm release:check --strict        # 版本/CHANGELOG/tag/源 commit（市场型另校验市场索引；自用型校验 tag commit 内 CHANGELOG 与版本变更锚点，并确认不在市场）全一致
gh release view "<tag>" --repo caleee/dsh-plugins
git ls-remote origin "refs/tags/<tag>"
```

向用户报告：插件名、类型（市场型/自用型）、版本（旧→新）、tag、Release URL、tarball SHA256、提交 hash；市场型另报 market 最新版本，自用型注明“未进入市场索引”。**不发 npm、不手改 VERSION、不手工重打 tag**。

## 发布脚本做了什么（顺序）

1. 计算/加载计划（`--plan` 优先；否则调用 LLM 或确定性回退）。
2. 应用：`packages/<dir>/package.json` version → `nextVersion`；`CHANGELOG.md` 写入 `## [<package>@<version>] - YYYY-MM-DD` 章节（若有手写的 `[Unreleased]` 内容则优先整段搬入；因此 `[Unreleased]` 必须只含本次发布插件条目，仓库级变更放 `[Repository]` 节）。
3. 提交 A（精确 pathspec：包清单 + CHANGELOG，subject `chore(release): 发布 <version>`，body 含插件名/版本；校验单行/中文/≤72）→ annotated tag `<package>@<version>`。
4. **仅市场型**：更新 `market/index.json`（自动生成/刷新插件条目与 icon，versions 降序，`source.commit = A`）→ 提交 B（`chore(market): 发布 <version>`）；**自用型跳过此步**（无市场提交、`market/index.json` 不变）。
5. `npm pack` 生成 tarball（仅 Release 附件/归档）+ SHA256；生成 release notes（安装段 + changelog；自用型注明不进市场、不含市场索引行）。
6. `git push origin HEAD:main` + `git push origin <tag>`；`gh release create`（已存在则跳过）。
7. `node scripts/release-check.mjs --strict` 最终校验。

## 失败恢复（尽量不手工绕过）

- 发布前检查失败：修正后重跑，脚本不会产生部分提交。
- 若已提交/打 tag 但推送/Release 失败：查看输出与本 skill；tag 已存在时脚本会拒绝重复发布，按 `docs/RELEASING.md` 的恢复步骤处理（补推 tag、`gh release create`，不要重打/移动已有 tag）。
- 市场型市场索引已在提交 B 写入；若漏推：`git push origin HEAD:main` 即可；自用型没有市场索引步骤。
- **绝不** `npm publish`、不改已发布 tag、不改已发布版本的 `source.commit`。

## 新插件

新插件放进 `packages/<dir>/`（必须含 `package.json` 的 `dsh.bundle.patch` 与 `engines.dsh`、`icon.svg`、`locale/{en,zh}.json`、`README.md`）即自动纳入 `listPlugins` 与 `release-check`。**先选类型**：市场型不设 `private`；自用型设 `"private": true`（不进入市场索引，其余同待遇）。市场条目会从 `locale`/`icon`/`package.json` 自动生成（仅市场型；分类/标签可在 `release.config.json` 的 `market.plugins` 补充）。`package.json` 初始版本用 `0.0.0`；首次发布：`node scripts/release.mjs plan --plugin <package> --bump minor --llm --json`（→ 0.1.0）→ 发布。详细清单见 `docs/ADDING_PLUGIN.md`。

## 硬性禁止

- 不使用 npm 发布（本项目 GitHub-only）；不手工打/移动 tag；不跳过 `release:check`。
- LLM 计划里不得编造未发生的变更；发布计划必须由 agent 对照 `git log` 审核后才发布。
- 发布/推送必须在用户明确要求后进行；只读 `plan` 不在此限。
- 不把 `release.config.json` 的 `legacyTags` 用于新版本（仅 0.2.0 → `v0.2.0` 历史兼容）。
- 自用型插件（`private: true`）不得写入 `market/index.json`；不用 `private` 标记市场型插件。
- 不把仓库级/其他插件条目混入 `[Unreleased]`（发布时会被整段搬入当前插件版本）。
