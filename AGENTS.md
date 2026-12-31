# dsh-plugins — Agent 指南

本仓是 caleee 维护的 DeepSeek Harness（DSH）插件 monorepo（pnpm workspace）。首包 `packages/dsh-pipeline`（npm 名 `@caleee/dsh-pipeline`）。

## 工程约定

- **Node ESM + pnpm workspace**：包在 `packages/*`；改包后跑 `pnpm install` 更新 lockfile。
- **门禁**：`pnpm -r test` 必须全绿；改动后跑 `pnpm pack:check` 确认发布文件清单。
- **运行时依赖边界**：插件只依赖 DSH 官方 base 服务与 `@deepseek-ai/dsh-tools`（peer）；**不依赖**第三方插件（dsh-grill / sonata / mattpocock-skills-dsh 等）或本机 skills，也不调用 human slash 命令；功能全部内置于 `packages/dsh-pipeline`。
- **测试**：每个包 `node --test`；纯函数在 `lib.js`，接线在 `index.js`；插件级测试用 mock ctx（见 `tests/`）。
- **文档**：包内 `README.md`（安装/触发/六环/配置）、`docs/DETAIL.md`（市场详情）、`locale/{en,zh}.json`；跨仓文档同步仅在 M12 进行。
- **本地痕迹**：`.agents/`（计划、审查、调研）不入仓；`.gitignore` 已忽略。计划落 `.agents/plans/<slug>/NN-*.md`，审查报告落 `.agents/reviews/`。

## 工作流水线（pipeline 声明）

- **计划落点**：`.agents/plans/`，索引 `.agents/plans/index.md`
- **报告落点**：`.agents/reviews/`
- **门禁命令**：`pnpm -r test`
- **审查基准**：`main`
- **红线**：推送/发版（`git push` / tag / Release）须用户明确点名（用户已授权推送以支持 GitHub 安装）；**不发 npm 包**；插件运行时不依赖第三方插件或外部 skills；不手改用户 profile 文件（安装/切换走 `dsh plugin` CLI）
- **提交纪律**：`git commit --only <精确 pathspec>`；禁裸 `git add -A` / 裸 `git commit`；subject 中文、Type 英文、body 写 why；提交后 push 按用户指令（本仓默认不自动 push）

## 分发（GitHub）

- 分发方式：GitHub 仓库 + `path:/packages/dsh-pipeline`（`github:caleee/dsh-plugins#<commit-sha|main>&path:/packages/dsh-pipeline`）；**不发布 npm 包**。
- 推送前核对：`pnpm -r test`、`pnpm pack:check`（仅用于校验打包清单/本地 tarball，不发布）。
- 不自动创建 tag / Release / 市场索引。
