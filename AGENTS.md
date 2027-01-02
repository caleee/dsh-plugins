# dsh-plugins — Agent 指南

本仓是 caleee 维护的 DeepSeek Harness（DSH）插件 monorepo（pnpm workspace）。插件分两大类：**市场型**（`packages/dsh-pipeline`、`packages/dsh-repo-guard`、`packages/dsh-commit-message`、`packages/dsh-project-steward`、`packages/dsh-rtk`、`packages/dsh-sync`、`packages/dsh-knowledge`、`packages/dsh-llm-wiki`，包名 `@caleee/dsh-pipeline`、`@caleee/dsh-repo-guard`、`@caleee/dsh-commit-message`、`@caleee/dsh-project-steward`、`@caleee/dsh-rtk`、`@caleee/dsh-sync`、`@caleee/dsh-knowledge`、`@caleee/dsh-llm-wiki`，进入 `market/index.json`）与**自用型**（`packages/dsh-brain-capture`、`packages/dsh-feedback`，包名 `@caleee/dsh-brain-capture`、`@caleee/dsh-feedback`，`private: true`，不进入市场但版本/CHANGELOG/tag/GitHub Release/发版自动化/校验与市场型同待遇）。

## 工程约定

- **Node ESM + pnpm workspace**：包在 `packages/*`；改包后跑 `pnpm install` 更新 lockfile。
- **门禁**：`pnpm test`（包测试 + 发布脚本测试）必须全绿；改动后跑 `pnpm pack:check`；发版相关改动跑 `pnpm release:check`。
- **运行时依赖边界**：插件只依赖 DSH 官方 base 服务与官方 peer 包（`dsh-pipeline` 用 `@deepseek-ai/dsh-tools`；`dsh-brain-capture` 用 `@deepseek-ai/dsh-llm`；`dsh-feedback` 用 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/dsh-llm`；`dsh-repo-guard` 用 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`；`dsh-commit-message` 用 `@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`；`dsh-project-steward` 用 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`；`dsh-llm-wiki` 用 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery`；`dsh-knowledge` 用 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`，另以 Node 内置 `node:sqlite` 与 npm 依赖 `sqlite-vec` 实现本地存储/可选向量检索；`dsh-rtk` 用 `@deepseek-ai/schemastery`，工具经 `ctx.tools` 服务使用而不直接 import 官方工具包；`dsh-sync` 用 `@deepseek-ai/schemastery`）；**不依赖**第三方插件（dsh-grill / sonata / mattpocock-skills-dsh 等）或本机 skills，也不调用 human slash 命令；功能全部内置于 `packages/`。自用型插件可按设计使用本机工具链：`dsh-brain-capture` 只在提醒文案中引导 agent 用 brain CLI（自身不执行、不依赖该二进制）；`dsh-feedback` 按设计调用本机 `gh`（解压回退 `zstd`）、`git`（只读 `rev-parse --short HEAD`，失败 warn）、读取本机会话日志（`~/.dsh/sessions/`）与目标仓本机克隆的声明源（默认 `~/Documents/repository/{skills,dsh-plugins}`，不可读时降级为 notes；`dsh-feedback` 仅在调查简报/内置 skill 文案中建议目标仓按 plan-persist / pipeline 流程跟进，仅为文案引导——插件自身不加载、不依赖这些外部 skills），自身不加载外部 skills、不依赖第三方插件。市场型插件不依赖本机 skills、第三方插件或其他本机 CLI/服务；可按设计调用系统 `git` 命令（当前为 `dsh-repo-guard`、`dsh-commit-message`、`dsh-project-steward` 与 `dsh-llm-wiki`，需在 `PATH`）；`dsh-rtk` 按设计调用可选的系统 `rtk` CLI（≥1.4.0，经 `PATH`，缺失/过旧时 fail-open，不改写也不压缩）；`dsh-sync` 按设计调用系统 `git` 与 `ssh`（需在 `PATH`，仅对应通道启用时调用；缺失或失败时该通道报错，不影响其他通道，也不在插件内安装/修改 SSH 配置）。
- **测试**：每个包 `node --test`；纯函数在 `lib.js`，接线在 `index.js`（`dsh-rtk` 另有 `runner.js` 封装 rtk 子进程；`dsh-sync` 另有 `adapters.js` 封装 git/SSH/局域网/本地通道与 `client.js` 浏览器 UI；`dsh-knowledge` 另有 `bin/knowledge.js` CLI 与 `client.js` 设置页/只读知识浏览器 UI）；插件级测试用 mock ctx（见 `tests/`）。
- **文档**：包内 `README.md`（安装/类型/行为/配置）、`docs/DETAIL.md`、`locale/{en,zh}.json`（两类同规格）；跨仓文档同步仅在 M12 进行。
- **本地痕迹**：`.agents/`（计划、审查、调研）不入仓；`.gitignore` 已忽略。计划落 `.agents/plans/<slug>/NN-*.md`，审查报告落 `.agents/reviews/`。

## 工作流水线（pipeline 声明）

- **计划落点**：`.agents/plans/`，索引 `.agents/plans/index.md`
- **报告落点**：`.agents/reviews/`
- **门禁命令**：`pnpm test`
- **审查基准**：`main`
- **红线**：推送/发版（`git push` / tag / Release）须用户明确点名（用户已授权推送以支持 GitHub 安装）；**不发 npm 包**；插件运行时不依赖第三方插件或外部 skills；不手改用户 profile 文件（安装/切换走 `dsh plugin` CLI）
- **提交纪律**：`git commit --only <精确 pathspec>`；禁裸 `git add -A` / 裸 `git commit`；subject 中文、Type 英文、body 写 why；提交后 push 按用户指令（本仓默认不自动 push）

## 发版（agent-LLM 驱动，GitHub-only，多插件通用）

- **发版入口**：项目 skill `.dsh/skills/dsh-plugin-release/SKILL.md` + `docs/RELEASING.md`；脚本 `scripts/release.mjs`（`plan` / `publish`），配置 `release.config.json`。
- **类型判定**：`package.json.private === true` → 自用型（不进入 `market/index.json`，市场查不到）；未设/`false` → 市场型。两类插件其余待遇完全一致；自用型发布时跳过市场索引与市场提交，校验以最近 release tag 为已发布真源。
- **标准流程**：`node scripts/release.mjs plan --plugin <package> --llm --json`（LLM 依据上个 tag 以来触及插件目录的提交生成 bump + CHANGELOG，失败自动回退确定性计划）→ agent 对照 `git log` 审核 → 触发 GitHub Action `.github/workflows/release.yml`（composite action `.github/actions/release`，传入 `plugin`/`version` 或 `bump`/`notes`）或本机 `node scripts/release.mjs publish --plugin <package> --plan <file>`。脚本负责 bump、CHANGELOG、commit、tag、（市场型）市场索引、tarball、push、GitHub Release、`release:check --strict`。
- **多插件**：`packages/*`（含 `dsh.bundle.patch`）自动发现；**一次发布一个插件**；tag `<package>@<version>`；市场型市场条目/icon/title 自动从包 locale/icon/package.json 生成（自用型保留同规格元数据但不消费进市场）；新插件清单见 `docs/ADDING_PLUGIN.md`。历史 `v0.2.0` 通过 `release.config.json` 的 `legacyTags`/`legacyChangelogHeadings` 兼容。
- **一致性门禁**：`pnpm release:check`（`--strict` 用于发布）；市场型校验市场索引/tag/commit；自用型对称校验 tag/CHANGELOG/commit 且禁止出现在市场索引；CI 运行 `pnpm test` + `pnpm pack:check`（所有包）+ `pnpm release:check`（checkout 需 `fetch-depth: 0`）。禁止绕过脚本手改版本/手打 tag/手改市场索引。
- **红线**：只有用户明确要求发版后才 push/tag/Create Release；**不发 npm 包**（不 `npm publish`）；不移动/重打已发布 tag；不改已发布版本的 `market source.commit`；自用型插件不得进入市场索引；LLM 生成的变更文案必须经 agent 对照提交审核，不得编造。
