# 新增插件（Add a plugin）

本仓是 pnpm monorepo。**发版与校验自动发现 `packages/*` 中带 `dsh.bundle.patch` 的包**；新插件照同样的发布流程即可（完整版在 `docs/RELEASING.md` 与 `.dsh/skills/dsh-plugin-release/SKILL.md`）。

## 0. 先选插件类型

| 类型 | `package.json` | 市场索引 | 适用 | 版本/CHANGELOG/tag/Release/tarball/发版自动化/`release-check` |
|---|---|---|---|---|
| **市场型** | 不设 `private`（或 `false`） | 进入 `market/index.json`，市场可查 | 对外发布 | 相同 |
| **自用型** | `"private": true` | **不进入**，市场查不到 | 自用定制（如 `@caleee/dsh-brain-capture`） | **相同** |

`private: true` 只表示“不发布到插件市场”，不是“不可安装”：自用型同样通过 GitHub tag/commit + `path:` 或本地 `link:` 安装，同样有 tarball 与 GitHub Release；唯一区别是发行时跳过 `market/index.json` 与市场提交。两类插件都不发布 npm 包。

## 1. 目录与包清单

在 `packages/<dir>/` 创建（`<dir>` 是目录名，如 `dsh-pipeline`；`<package>` 是 scoped 包名，如 `@caleee/dsh-pipeline`）：

| 文件 | 必需 | 说明 |
|---|---|---|
| `package.json` | ✅ | `name` 用 scoped 包名（`<package>`）；`type: "module"`；`version` 初始用 `0.0.0`（首次发布由 `--bump minor` 升到 `0.1.0`；或从当前发布线继续）；**自用型加 `"private": true`**（市场型不要设）；`engines.dsh` 声明 DSH 兼容范围；可选 `engines.node`；`icon` 指向包内图标；`exports` 含 `"."`、`"./package.json"`、`"./locale/*.json"`、`"./icon"`；`files` 包含运行所需文件（含 `LICENSE`、`README.md`）；`dsh: { manifestVersion: 1, bundle: { patch: "./cordis.patch.yml" } }`；`license`、`description`、`keywords`、`repository`（`url` + `directory`）、`homepage`、`author` |
| `cordis.patch.yml` | ✅ | bundle patch：`- insert: [{ id: <row-id>, name: '<package>' }]`（可带 `config`） |
| `index.js` / 源码 | ✅ | 插件入口（`export const name` + `export function apply(ctx, config)` 或 default service class）；运行时只依赖 DSH 官方 base 服务与官方 peer 包（如 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`）。市场型插件不依赖本机 skills、第三方插件或其他本机 CLI/服务，但可按设计调用系统 `git` 命令（需在 `PATH`；当前为 `dsh-repo-guard`、`dsh-commit-message`、`dsh-project-steward` 与 `dsh-llm-wiki`）、可选的系统 `rtk` CLI（≥1.4.0，经 `PATH`，缺失/过旧时 fail-open；当前为 `dsh-rtk`）；自用型插件（`private: true`）可按设计使用本机工具链与读取本机资源（当前例外：`dsh-brain-capture` 提醒文案引导 brain CLI；`dsh-feedback` 调本机 `gh`/`git`/`zstd`、读 `~/.dsh/sessions/` 与目标仓本机克隆声明源；调查简报/内置 skill 仅文案建议目标仓按 plan-persist / pipeline 流程跟进，插件自身不加载、不依赖这些外部 skills），但不得加载外部 skills 或依赖第三方插件 |
| `README.md` | ✅ | 安装（GitHub tag/commit + `path:`、本地 link）、类型、行为、配置、兼容性 |
| `icon.svg`（或 png/jpeg/webp） | 推荐（两类同规格） | 自包含、透明背景、≤256 KiB；市场内联 data URL 要求 ≤32 KiB（自用型也保留，方便未来转市场型） |
| `locale/en.json`、`locale/zh.json` | 推荐（两类同规格） | `{ "meta": { "title": "...", "description": "...", "detail": "docs/DETAIL.md" } }`；市场型发布脚本据此生成市场标题/描述 |
| `docs/DETAIL.md` + 预览图 | 可选 | 若 locale 声明 `detail` 则必须存在 |
| `LICENSE` | 推荐 | 与仓库/包许可一致 |
| `tests/*.test.mjs` | 推荐 | `node --test`；根 `pnpm test` 会跑各包测试 |

> `packages/` 下以下划线或点开头的目录不参与插件发现（如模板/草稿）。

## 2. 接入工作区与门禁

- 无需手改 `pnpm-workspace.yaml`（`packages/*` 已覆盖）；在仓库根 `pnpm install` 更新 lockfile。
- `pnpm test` 运行全部包测试 + 发布脚本测试；`pnpm pack:check` 对**所有包**执行 `npm pack --dry-run`；`pnpm release:check` 发现并校验所有插件（市场型 + 自用型）。
- 在 `CHANGELOG.md` 增加 **`## [<package>@<version>] - YYYY-MM-DD`** 章节（或先写 `## [Unreleased]`，发布脚本会把整段搬入）。**`[Unreleased]` 只放即将发布的那一个插件的条目**；仓库级/发版工具类变更放 `## [Repository] - YYYY-MM-DD` 节，避免被误搬进插件版本。
- 市场型可在 `release.config.json` 的 `market.plugins` 补充分类/标签（可选；默认用 `market.defaultCategory` 与空标签）；市场条目的展示元数据（title/description/icon/author/homepage/repository）**自动从包内 locale/icon/package.json 生成/刷新**。自用型不写 `market.plugins`、不生成市场条目。
- 自用型不要出现在 `market/index.json`；`release.mjs publish` 与 `release-check` 都会拒绝（防止市场泄漏）。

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

首次发布前没有该版本的 tag：`release plan` 在当前版本没有 tag 时会回退到该插件最新的 canonical/legacy tag；若仍没有（全新插件）则读取该插件目录的全部提交（最多 100 条）作为基线。`package.json` 初始 `0.0.0`，用 `--bump minor` 得到 `0.1.0`（或 `--version <高于当前版本>`）。发布脚本强制 `nextVersion > 当前版本`；市场型还强制 `> 市场最新`，自用型强制 `> 最近已发布 tag`。

- **市场型**首次发布后：`market/index.json` 出现该插件条目，Release notes 含市场索引行。
- **自用型**首次发布：`market/index.json` 不变（没有该插件），Release notes 只含安装段与 CHANGELOG 正文并标注“自用型插件（不进入市场）”；`release-check --strict` 通过。

## 4. 后续版本

同 `docs/RELEASING.md` / `dsh-plugin-release` skill：每次只发布一个插件；tag = `<package>@<version>`（旧 `v0.2.0` 为历史例外）；市场型 `versions` 自动按 SemVer 降序追加、`source.commit` 指向 release commit；自用型跳过市场更新，但保留同样的 release commit、tag、GitHub Release、tarball 与 `release-check --strict` 校验。两类插件发布后都要更新 `CHANGELOG.md` 对应版本章节并推 tag。

## 5. 给 agent 的入口

在本仓工作的 DSH agent 会自动发现 `.dsh/skills/dsh-plugin-release/SKILL.md`；用户要求发版时加载它按 SOP 执行。仓库根 `AGENTS.md` 的「发版」段也写明两类插件与硬规则。
