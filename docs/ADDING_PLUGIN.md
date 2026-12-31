# 新增插件（Add a plugin）

本仓是 pnpm monorepo。**发版与市场索引自动发现 `packages/*`，无需改发布脚本**；新插件照同样的发布流程即可（摘要见下，完整版在 `docs/RELEASING.md` 与 `.dsh/skills/dsh-plugin-release/SKILL.md`）。

## 1. 目录与包清单

在 `packages/<dir>/` 创建（`<dir>` 是目录名，如 `dsh-pipeline`；`<package>` 是 scoped 包名，如 `@caleee/dsh-pipeline`）：

| 文件 | 必需 | 说明 |
|---|---|---|
| `package.json` | ✅ | `name` 用 scoped 包名（`<package>`，如 `@caleee/dsh-pipeline`）；`type: "module"`；`version` 初始用 `0.0.0`（首次发布由 `--bump minor` 升到 `0.1.0`；或从当前发布线继续）；`engines.dsh` 声明 DSH 兼容范围；可选 `engines.node`；`icon` 指向包内图标；`exports` 含 `"."`、`"./package.json"`、`"./locale/*.json"`、`"./icon"`；`files` 包含运行所需文件（含 `LICENSE`、`README.md`）；`dsh: { manifestVersion: 1, bundle: { patch: "./cordis.patch.yml" } }`；`license`、`description`、`keywords`、`repository`（`url` + `directory`）、`homepage`、`author` |
| `cordis.patch.yml` | ✅ | bundle patch：`- insert: [{ id: <row-id>, name: '<package>' }]`（可带 `config`） |
| `index.js` / 源码 | ✅ | 插件入口（`export const name` + `export function apply(ctx, config)` 或 default service class）；运行时只依赖 DSH 官方服务与 peer `@deepseek-ai/dsh-tools` |
| `README.md` | ✅ | 安装（GitHub tag/commit + `path:`）、行为、配置、兼容性 |
| `icon.svg`（或 png/jpeg/webp） | 推荐 | 自包含、透明背景、≤256 KiB；市场内联 data URL 要求 ≤32 KiB |
| `locale/en.json`、`locale/zh.json` | 推荐 | `{ "meta": { "title": "...", "description": "...", "detail": "docs/DETAIL.md" } }`；发布脚本据此生成市场标题/描述 |
| `docs/DETAIL.md` + 预览图 | 可选 | 若 locale 声明 `detail` 则必须存在 |
| `LICENSE` | 推荐 | 与仓库/包许可一致 |
| `tests/*.test.mjs` | 推荐 | `node --test`；根 `pnpm test` 会跑各包测试 |

> `packages/` 下以下划线或点开头的目录不参与发布发现（如模板/草稿）。

## 2. 接入工作区与门禁

- 无需手改 `pnpm-workspace.yaml`（`packages/*` 已覆盖）；在仓库根 `pnpm install` 更新 lockfile。
- `pnpm test` 运行全部包测试 + 发布脚本测试；`pnpm pack:check` 校验发布文件清单；`pnpm release:check` 发现并校验所有插件。
- 在 `CHANGELOG.md` 增加 **`## [<package>@<version>] - YYYY-MM-DD`** 章节（或先写 `## [Unreleased]`，发布脚本会搬入）；发布脚本负责插入/更新。
- 在 `release.config.json` 的 `market.plugins` 可补充分类/标签（可选；默认用 `market.defaultCategory` 与空标签）。市场条目的展示元数据（title/description/icon/author/homepage/repository）**自动从包内 locale/icon/package.json 生成/刷新**。

## 3. 首次发布

```sh
# 1) agent-LLM 计划（审核 changelog；无 LLM 时自动确定性回退）
node scripts/release.mjs plan --plugin <package> --bump minor --llm --json > /tmp/plan.json
# 2) 发布（GitHub Action 推荐；或本机 publish）
gh workflow run release.yml --repo caleee/dsh-plugins -f plugin=<package> -f version="$(jq -r .nextVersion /tmp/plan.json)" -f notes="$(jq -r .changelogBody /tmp/plan.json)"
RUN=$(gh run list --repo caleee/dsh-plugins --workflow release.yml -L 1 --json databaseId --jq '.[0].databaseId')
gh run watch "$RUN" --repo caleee/dsh-plugins --exit-status
# 3) 校验
pnpm release:check --strict && gh release view "<package>@$(jq -r .nextVersion /tmp/plan.json)"
```

首次发布前没有该版本的 tag：`release plan` 在当前版本没有 tag 时会回退到该插件最新的 canonical/legacy tag；若仍没有（全新插件）则读取该插件目录的全部提交（最多 100 条）作为基线。`package.json` 初始 `0.0.0`，用 `--bump minor` 得到 `0.1.0`（或 `--version <高于当前版本>`）。发布脚本强制 `nextVersion > 当前版本` 且 `> 市场最新`。

## 4. 后续版本

同 `docs/RELEASING.md` / `dsh-plugin-release` skill：每次只发布一个插件；tag = `<package>@<version>`（旧 `v0.2.0` 为历史例外）；市场 `versions` 自动按 SemVer 降序追加；`source.commit` 指向该次 release commit；`release:check --strict` 校验版本、CHANGELOG、tag、市场索引与源 commit 一致。

## 5. 给 agent 的入口

在本仓工作的 DSH agent 会自动发现 `.dsh/skills/dsh-plugin-release/SKILL.md`；用户要求发版时加载它按 SOP 执行。仓库根 `AGENTS.md` 的「发版」段也写明硬规则。
