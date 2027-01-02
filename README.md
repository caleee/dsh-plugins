# dsh-plugins

[caleee](https://github.com/caleee) 维护的 DeepSeek Harness（DSH）插件集合，pnpm monorepo。

## 插件类型（两大类）

| 类型 | 判定（`package.json`） | 插件市场 | 版本控制与待遇 |
|---|---|---|---|
| **市场型** | 未设 `private` 或 `private: false` | 进入 `market/index.json`，市场可查 | SemVer / CHANGELOG / tag / GitHub Release / tarball / 发版自动化 / `release-check` 校验 / 测试与文档 |
| **自用型** | `"private": true` | **不进入** `market/index.json`，市场查不到 | **与市场型相同**；仅发布时跳过市场索引与市场提交 |

自用型插件同样通过 GitHub tag/commit + `path:` 或本地 `link:` 安装，同样创建 tag、GitHub Release 与 tarball；**两类都不发布 npm 包**。规则详见 [docs/RELEASING.md](docs/RELEASING.md)。

## 插件

| 包 | 类型 | 说明 |
|---|---|---|
| [`@caleee/dsh-pipeline`](packages/dsh-pipeline/README.md) | 市场型 | 显式触发的六环工作流水线（align → plan → execute → simplify → review → finish）：内置协议、宿主硬门、自动子代理调度 |
| [`@caleee/dsh-brain-capture`](packages/dsh-brain-capture/README.md) | 自用型 | brain-capture 提醒插件：会话用过写入/执行类工具后，回合结束注入一次节流提醒，提示 agent 向 brain 投线索；不进市场 |
| [`@caleee/dsh-feedback`](packages/dsh-feedback/README.md) | 自用型 | 反馈线索钩子：监控自研 skill / 插件 / CLI / MCP 的使用与失败信号，提醒 agent 评估并把缺陷/优化需求以 GitHub Issue 投递到对应仓库；处理线索时生成调查简报与二次确认清单；不进市场 |
| [`@caleee/dsh-repo-guard`](packages/dsh-repo-guard/README.md) | 市场型 | 项目仓库治理：大小仓（nested-repos）与外部只读参考仓（ext-repo-guard）合一，含 `repo_guard` 工具、`repo-guard` CLI、运行时 skill 与按项目启用的设置页开关 |
| [`@caleee/dsh-commit-message`](packages/dsh-commit-message/README.md) | 市场型 | 提交规范 + 提交后自动推送：内置 `commit-message` 运行时 skill（Conventional Commits 判据），隐藏观察成功的 shell `git commit`，在设置页按目录列表配置是否自动执行 `git push`（默认全关） |
| [`@caleee/dsh-project-steward`](packages/dsh-project-steward/README.md) | 市场型 | 工程文件系统管家：管理非代码治理文件（根与关键目录 `AGENTS.md` / `README.md` / `index.md`、`.agents/plans`、`.agents/steward.json`、`.gitignore` 受管区块），官方脚手架 recipe/记录，`project_steward` / `project_plan` 工具、内置 skill、续作提醒与按项目启用的设置页开关（默认全关） |
| [`@caleee/dsh-llm-wiki`](packages/dsh-llm-wiki/README.md) | 市场型 | llm-wiki 知识治理：内置瘦身后的 `llm-wiki` 运行时 skill，按项目启用 `llm_wiki` 工具（lint：P1 目录预算/断链/可选语义与孤儿页；drift：上游与分析篇 git 时间比较；clean/move/export：默认预览、显式 `apply` 才写盘）；不含站点/导航，站点工具链归 `brain site` |
| [`@caleee/dsh-rtk`](packages/dsh-rtk/README.md) | 市场型 | RTK 输出压缩：按 agent 遮蔽 shell 工具经 `rtk rewrite` 改写命令（prefix，带独立校验与账本隔离），可选的 `rtk pipe` 结果压缩（含本地清理/窗口/测试通过行裁剪与完整原文 spill 回读），内置 `rtk` 运行时 skill、设置卡与统计页；依赖可选的系统 `rtk` CLI ≥1.4.0，缺失时自动降级 |
| [`@caleee/dsh-sync`](packages/dsh-sync/README.md) | 市场型 | DSH 配置同步：私有 Git、SSH、局域网 P2P 与本地导出/导入；同步配置与 skills，可选白名单凭据加密；文件级三方合并与冲突处理；排除会话、插件运行数据与设备绑定登录态；按需调用系统 `git`/`ssh` |
| [`@caleee/dsh-knowledge`](packages/dsh-knowledge/README.md) | 市场型 | Agent 原生的项目知识库：按项目启用 `.agents/knowledge/knowledge.db`（SQLite + FTS5，`sqlite-vec` 可选向量），记录实体/双时态事实/来源/关系/候选；`knowledge_*` 工具、`knowledge` CLI、运行时 skill 与设置页/只读知识浏览器；默认关闭、不进 git、写入需显式调用 |

## 安装（GitHub 分发，不发 npm 包）

安装到某个 DSH profile（`<profile>` 换成实际 profile 名，如 `acp-enhanced`）：

```sh
# 市场型：从 GitHub 仓库（推荐：固定 release tag；最新见 Releases）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-pipeline@0.2.3&path:/packages/dsh-pipeline"
# 或固定 commit（<commit-sha> 取 main / tag 对应提交；最严格可复现）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-pipeline"

# 或跟踪 main（不固定版本，升级方便；按需选）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-pipeline"

# 自用型：从 GitHub 固定 release tag（当前 0.1.1；进不了市场，不影响安装）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-brain-capture@0.1.1&path:/packages/dsh-brain-capture"
# 或本地 link（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-brain-capture

# 自用型 @caleee/dsh-feedback（当前 0.1.1；自用型，不进市场）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-feedback@0.1.1&path:/packages/dsh-feedback"
# 或本地 link（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-feedback

# 市场型 @caleee/dsh-commit-message（当前开发版 0.0.0；首次发版后用固定 release tag）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-commit-message@<version>&path:/packages/dsh-commit-message"
# 固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-commit-message"
# 或跟踪 main / 本地 link（开发）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-commit-message"
dsh plugin --profile <profile> add link:$PWD/packages/dsh-commit-message

# 市场型 @caleee/dsh-project-steward（当前开发版 0.0.0；首次发版后用固定 release tag）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-project-steward@<version>&path:/packages/dsh-project-steward"
# 固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-project-steward"
# 或跟踪 main / 本地 link（开发）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-project-steward"
dsh plugin --profile <profile> add link:$PWD/packages/dsh-project-steward

# 市场型 @caleee/dsh-rtk（当前开发版 0.0.0；首次发版后用固定 release tag）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-rtk@<version>&path:/packages/dsh-rtk"
# 固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-rtk"
# 或跟踪 main / 本地 link（开发）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-rtk"
dsh plugin --profile <profile> add link:$PWD/packages/dsh-rtk

# 市场型 @caleee/dsh-sync（首次发布 0.1.0）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-sync@0.1.0&path:/packages/dsh-sync"
# 固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-sync"
# 或跟踪 main / 本地 link（开发）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-sync"
dsh plugin --profile <profile> add link:$PWD/packages/dsh-sync

# 市场型 @caleee/dsh-llm-wiki（当前开发版 0.0.0；首次发版后用固定 release tag）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-llm-wiki@<version>&path:/packages/dsh-llm-wiki"
# 固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-llm-wiki"
# 或跟踪 main / 本地 link（开发）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-llm-wiki"
dsh plugin --profile <profile> add link:$PWD/packages/dsh-llm-wiki

# 市场型 @caleee/dsh-knowledge（首次发布后用固定 release tag）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-knowledge@<version>&path:/packages/dsh-knowledge"
# 固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-knowledge"
# 或跟踪 main / 本地 link（开发）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-knowledge"
dsh plugin --profile <profile> add link:$PWD/packages/dsh-knowledge

# 从本地检出（开发；市场型同样可用）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-pipeline

# 移除
dsh plugin --profile <profile> remove @caleee/dsh-pipeline
dsh plugin --profile <profile> remove @caleee/dsh-brain-capture
dsh plugin --profile <profile> remove @caleee/dsh-feedback
dsh plugin --profile <profile> remove @caleee/dsh-repo-guard
dsh plugin --profile <profile> remove @caleee/dsh-commit-message
dsh plugin --profile <profile> remove @caleee/dsh-project-steward
dsh plugin --profile <profile> remove @caleee/dsh-rtk
dsh plugin --profile <profile> remove @caleee/dsh-sync
dsh plugin --profile <profile> remove @caleee/dsh-llm-wiki
dsh plugin --profile <profile> remove @caleee/dsh-knowledge
```

切换/移除后重启对应 DSH 会话（或新建会话）使插件生效。配置核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config
```

> 说明：本仓是 monorepo，Git 安装必须用 `path:` 指向 `packages/<dir>`；直接 `github:caleee/dsh-plugins` 装到的是根包，不会启用插件。`acp-enhanced` 等禁用 HMR 的 profile 需要重启宿主进程。**本项目只通过 GitHub 分发，不发布 npm 包**；升级/回滚改 spec 里的 commit ref 后重装（快照式安装，不随 main 自动更新）。自用型插件在插件市场里查不到，但在已安装插件/DSH Desktop 插件界面可见；它没有市场索引，安装只能走 GitHub spec 或本地 link。

## 开发

```sh
pnpm install
pnpm test             # 全包单测 + 发布脚本单测
pnpm pack:check       # 所有包 npm pack --dry-run，校验发布文件清单
pnpm release:check    # 版本/CHANGELOG/tag/市场索引一致性（--strict 用于发布校验）
```

- Node ESM；Node `^24.22.3 || >=26.13.1`（与 DSH 0.4.0-rc.2 要求一致）。
- 包目录：`packages/dsh-pipeline/`、`packages/dsh-repo-guard/`、`packages/dsh-commit-message/`、`packages/dsh-project-steward/`、`packages/dsh-knowledge/`、`packages/dsh-llm-wiki/`、`packages/dsh-rtk/`、`packages/dsh-sync/`（市场型）、`packages/dsh-brain-capture/`、`packages/dsh-feedback/`（自用型）；每个包源码 `lib.js`（纯函数）+ `index.js`（插件接线），`dsh-rtk` 另有 `runner.js`（rtk 子进程封装），`dsh-sync` 另有 `adapters.js`（git/SSH/局域网/本地通道）与 `client.js`（浏览器 UI），`dsh-knowledge` 另有 `bin/knowledge.js` CLI 与 `client.js` 设置页/只读知识浏览器，测试 `tests/`。
- 运行时依赖边界：DSH 服务与 peer 只使用官方包（`@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` / `@deepseek-ai/schemastery`），不依赖第三方插件或本机 skills。`dsh-knowledge` 另以 Node 内置 `node:sqlite` 与 npm 依赖 `sqlite-vec` 实现本地存储/可选向量检索（无外部服务；embedding 端点由用户配置）；市场型 `dsh-commit-message`、`dsh-project-steward`、`dsh-llm-wiki` 与 `dsh-repo-guard` 按设计调用系统 `git` 命令（需在 `PATH`；这是官方约定允许的系统工具，其他本机 CLI/服务不使用）；`dsh-rtk` 按设计调用可选的系统 `rtk` CLI（≥1.4.0，经 `PATH`，缺失/过旧时 fail-open）；`dsh-sync` 按设计调用系统 `git` 与 `ssh`（需在 `PATH`，仅对应通道启用时调用，失败只影响该通道）；`dsh-feedback` 按自用型设计调用本机 `gh`（解压回退 `zstd`）、`git`（只读 `rev-parse --short HEAD`）、读取本机会话日志（`~/.dsh/sessions/`）与目标仓本机克隆的声明源（默认 `~/Documents/repository/{skills,dsh-plugins}`）。
- 贡献约定见 [AGENTS.md](AGENTS.md)；新增插件见 [docs/ADDING_PLUGIN.md](docs/ADDING_PLUGIN.md)。

## 版本、Tag 与市场索引

- **语义化版本**：版本真源是各插件 `packages/<dir>/package.json` 的 `version`；`engines.dsh` 是 DSH 兼容范围（不是插件版本）。当前版本见 [CHANGELOG.md](CHANGELOG.md)。
- **Tag / Release（两类都有）**：每个发布版本对应 annotated tag `<package>@<version>`（历史 `0.2.0` 保留 `v0.2.0`）与 GitHub Release（含 `npm pack` 的 tarball 附件；**不发 npm 包**）。安装时建议 pin tag 或 commit sha：
  ```sh
  dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-pipeline@0.2.3&path:/packages/dsh-pipeline"
  ```
- **插件市场（仅市场型）**：`market/index.json` 是 DSH 插件市场 format 1 索引（Git source、内联 icon、GitHub-only）。在 DSH 插件市场（experimental）启用 Custom plugin indexes 后添加：
  ```text
  git+https://github.com/caleee/dsh-plugins.git?path=market%2Findex.json&ref=main
  ```
  市场按版本列出可安装的精确 commit，不会触发 npm 安装。自用型（`private: true`）不会出现在该索引中；`publish` 与 `release-check` 会拒绝自用型进入市场。
- **发版自动化（agent-LLM 驱动，多插件通用，支持两类）**：
  - 项目 skill [`.dsh/skills/dsh-plugin-release/SKILL.md`](.dsh/skills/dsh-plugin-release/SKILL.md) 是发版 SOP：LLM 生成版本/CHANGELOG 计划（`node scripts/release.mjs plan --plugin <pkg> --llm --json`）→ agent 审核 → 发布。
  - 发布由 [`.github/workflows/release.yml`](.github/workflows/release.yml)（调用可复用 composite action [`.github/actions/release/action.yml`](.github/actions/release/action.yml)）或 `node scripts/release.mjs publish --plugin <pkg> --plan <file>` 完成：bump → CHANGELOG → commit → tag →（市场型才更新 `market/index.json` 并产生市场提交）→ push → GitHub Release + tarball → `release:check --strict`。
  - 版本/CHANGELOG/tag/Release/源 commit/市场索引一致性由 `pnpm release:check`（`--strict` 发布校验）强制；自用型对称校验 tag/CHANGELOG/commit 且禁止出现在市场索引；CI 运行 `pnpm test` + `pnpm pack:check` + `pnpm release:check`。
  - 新插件放在 `packages/<dir>/`（带 `dsh.bundle.patch`）即自动纳入发版与校验；类型由 `package.json.private` 决定；清单见 [docs/ADDING_PLUGIN.md](docs/ADDING_PLUGIN.md)，完整规则见 [docs/RELEASING.md](docs/RELEASING.md)。
- **兼容提示（`dsh-pipeline`）**：`align` 实答门与 `plan` 审批兜底依赖 `ask_user_question` 的 answerer；官方 `dsh-acp` 不提供 `ask_user_question`（`unknown tool`），headless 等无 answerer 环境可能返回 `NO_PROVIDER`；此时需改用 Desktop/Web 或带 elicitation 的 ACP 桥，或由用户明确逃生语后 `override`。

## License

[Apache-2.0](LICENSE)
