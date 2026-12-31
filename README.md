# dsh-plugins

[caleee](https://github.com/caleee) 维护的 DeepSeek Harness（DSH）插件集合，pnpm monorepo。

## 插件

| 包 | 说明 |
|---|---|
| [`@caleee/dsh-pipeline`](packages/dsh-pipeline/README.md) | 显式触发的六环工作流水线（align → plan → execute → simplify → review → finish）：内置协议、宿主硬门、自动子代理调度 |

## 安装（GitHub 分发，不发 npm 包）

安装到某个 DSH profile（`<profile>` 换成实际 profile 名，如 `acp-enhanced`）：

```sh
# 从 GitHub 仓库（推荐：固定 release tag；最新见 Releases）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-pipeline@0.2.1&path:/packages/dsh-pipeline"
# 或固定 commit（<commit-sha> 取 main / tag 对应提交；最严格可复现）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-pipeline"

# 或跟踪 main（不固定版本，升级方便；按需选）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-pipeline"

# 从本地检出（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-pipeline

# 移除
dsh plugin --profile <profile> remove @caleee/dsh-pipeline
```

切换/移除后重启对应 DSH 会话（或新建会话）使插件生效。配置核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config
```

> 说明：本仓是 monorepo，Git 安装必须用 `path:` 指向 `packages/dsh-pipeline`；直接 `github:caleee/dsh-plugins` 装到的是根包，不会启用插件。`acp-enhanced` 等禁用 HMR 的 profile 需要重启宿主进程。**本项目只通过 GitHub 分发，不发布 npm 包**；升级/回滚改 spec 里的 commit ref 后重装（快照式安装，不随 main 自动更新）。

## 开发

```sh
pnpm install
pnpm test             # 全包单测 + 发布脚本单测
pnpm pack:check       # 校验发布文件清单（npm pack --dry-run）
pnpm release:check    # 版本/CHANGELOG/tag/市场索引一致性（--strict 用于发布校验）
```

- Node ESM；Node `^24.22.3 || >=26.13.1`（与 DSH 0.4.0-rc.2 要求一致）。
- 单包目录：`packages/dsh-pipeline/`；源码 `lib.js`（纯函数）+ `index.js`（插件接线）；协议 `protocol/`；内嵌 skill `skill/`；测试 `tests/`。
- 运行时只依赖 DSH 官方 base 服务与 `@deepseek-ai/dsh-tools`；不依赖第三方插件或本机 skills。
- 贡献约定见 [AGENTS.md](AGENTS.md)。

## 版本、Tag 与市场索引

- **语义化版本**：版本真源是 `packages/dsh-pipeline/package.json` 的 `version`；`engines.dsh` 是 DSH 兼容范围（不是插件版本）。当前版本见 [CHANGELOG.md](CHANGELOG.md)。
- **Tag / Release**：每个发布版本对应 annotated tag `<package>@<version>`（历史 `0.2.0` 保留 `v0.2.0`）与 GitHub Release（含 `npm pack` 的 tarball 附件；**不发 npm 包**）。安装时建议 pin tag 或 commit sha：
  ```sh
  dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-pipeline@0.2.1&path:/packages/dsh-pipeline"
  ```
- **插件市场**：`market/index.json` 是 DSH 插件市场 format 1 索引（Git source、内联 icon、GitHub-only）。在 DSH 插件市场（experimental）启用 Custom plugin indexes 后添加：
  ```text
  git+https://github.com/caleee/dsh-plugins.git?path=market%2Findex.json&ref=main
  ```
  市场按版本列出可安装的精确 commit，不会触发 npm 安装。
- **发版自动化（agent-LLM 驱动，多插件通用）**：
  - 项目 skill [`.dsh/skills/dsh-plugin-release/SKILL.md`](.dsh/skills/dsh-plugin-release/SKILL.md) 是发版 SOP：LLM 生成版本/CHANGELOG 计划（`node scripts/release.mjs plan --plugin <pkg> --llm --json`）→ agent 审核 → 发布。
  - 发布由 [`.github/workflows/release.yml`](.github/workflows/release.yml)（调用可复用 composite action [`.github/actions/release/action.yml`](.github/actions/release/action.yml)）或 `node scripts/release.mjs publish --plugin <pkg> --plan <file>` 完成：bump → CHANGELOG → commit → tag → 自动更新 `market/index.json` → push → GitHub Release + tarball → `release:check --strict`。
  - 版本/CHANGELOG/tag/Release/市场索引/源 commit 一致性由 `pnpm release:check`（`--strict` 发布校验）强制；CI 运行 `pnpm test` + `pnpm pack:check` + `pnpm release:check`。
  - 新插件放在 `packages/<name>/`（带 `dsh.bundle.patch`）即自动纳入发版与市场索引；清单见 [docs/ADDING_PLUGIN.md](docs/ADDING_PLUGIN.md)，完整规则见 [docs/RELEASING.md](docs/RELEASING.md)。
- **兼容提示**：`align` 实答门与 `plan` 审批兜底依赖 `ask_user_question` 的 answerer；官方 `dsh-acp` 不提供 `ask_user_question`（`unknown tool`），headless 等无 answerer 环境可能返回 `NO_PROVIDER`；此时需改用 Desktop/Web 或带 elicitation 的 ACP 桥，或由用户明确逃生语后 `override`。

## License

[Apache-2.0](LICENSE)
