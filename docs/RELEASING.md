# 版本与发布（Versioning & Releasing）

本仓是 pnpm monorepo，当前只有一个可发布包 `packages/dsh-pipeline`（npm 名 `@caleee/dsh-pipeline`）。**只通过 GitHub 分发，不发布 npm 包**。

## 1. 版本控制模型

- **语义化版本（SemVer 2.0.0）**：`MAJOR.MINOR.PATCH`；`0.x` 阶段 minor 可包含行为变更，patch 为修复/文档/兼容性调整；`1.0.0` 起按 SemVer 严格解释。预发布用 `-rc.N` 等后缀。
- **单一真源**：`packages/dsh-pipeline/package.json` 的 `version`。其他位置不得另存版本号（`CHANGELOG.md`、Git tag、市场索引、GitHub Release 均引用它，由 `pnpm release:check` 校验一致）。
- **兼容性范围不是版本号**：`engines.dsh`（如 `>=0.4.0-rc.2 <0.5.0`）声明可运行的 DSH 版本范围；`peerDependencies` 的 `@deepseek-ai/dsh-tools` 保持同范围；`engines.node` 与 DSH 自身要求一致。**不写 `workspace:`**。
- **Tag 约定**：仓库级 annotated tag `v<version>`（当前单包；例如 `v0.2.0`）。将来若新增第二个对外包，改为 `<package>@<version>`（或引入 changesets）并同步更新本文件、`scripts/release-check.mjs` 与市场索引。
- **分发与安装**：GitHub tag / commit + `path:/packages/dsh-pipeline`：
  ```sh
  # 固定 release tag（推荐）
  dsh plugin --profile <profile> add "github:caleee/dsh-plugins#v0.2.0&path:/packages/dsh-pipeline"
  # 或固定 commit sha（最严格可复现）
  dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<40-hex-sha>&path:/packages/dsh-pipeline"
  # 或跟随 main（不固定版本，升级方便；供尝鲜）
  dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-pipeline"
  ```
  GitHub 安装是**快照**：升级/回滚 = 改 ref 后 remove + add（或重装）并重启宿主（禁 HMR 的 profile 必须重启进程）。
- **市场索引**：`market/index.json`（format 1）的 `plugins[].versions[]` 是**已发布版本清单**；每个版本的 `version`/`engines.dsh`/`source.commit` 必须与该 commit 下的包一致；`source` 为 `git`（`https://github.com/caleee/dsh-plugins.git`、40 位 commit sha、`path: "packages/dsh-pipeline"`），不发 npm。
- **GitHub Release**：每个 `v<version>` 对应一个 Release；正文来自 `CHANGELOG.md` 对应章节；附件可带 `@caleee/dsh-pipeline-<version>.tgz`（`npm pack` 产物，仅离线安装/归档用，不是 npm 发布）。
- **CHANGELOG**：每次对外可见变更都写 `CHANGELOG.md`（Keep a Changelog 风格）；发布前把 `## [Unreleased]` 内容移到 `## [<version>] - YYYY-MM-DD`。
- **一致性校验**：`pnpm release:check`（`node scripts/release-check.mjs`）校验：
  - 包 `version` 是合法 SemVer；
  - `CHANGELOG.md` 有对应版本章节；
  - 市场索引 format 1、含该包；最新版本的 `version` / `engines.dsh` / `source`（git url + commit + path）与包一致；对应 commit 下 `package.json` 的 version/engines 一致（浅克隆下跳过并警告）；
  - tag `v<version>` 存在，且指向 `source.commit`（CI 用 `fetch-depth: 0` 取全历史与 tag）；
  - `--strict` 要求当前工作树版本已发布（市场 + tag 齐全）；默认模式允许开发中版本高于最新发布（仅警告，便于下一个版本的开发提交）。
- **自动/手动边界**：版本号本身仍由人工决定并修改 `package.json`（没有自动 bump 机器人）；一致性校验、GitHub Release 与市场索引由维护者按下面清单执行。不要自动改版本号或自动发布。

## 2. 发布清单（Release Checklist）

以 `0.2.0 → 0.2.1` 为例：

1. **准备代码与测试**：`pnpm install && pnpm -r test && pnpm pack:check`；`release:check` 在发布前应通过（`--strict` 会在未发布前报当前版本未发布，属预期）。
2. **写 CHANGELOG**：把 `## [Unreleased]` 下内容移到 `## [0.2.1] - YYYY-MM-DD`；保留空 `## [Unreleased]`；更新底部 compare 链接。
3. **改版本号**：只改 `packages/dsh-pipeline/package.json` 的 `version` 为 `0.2.1`；如 DSH 兼容范围变化，同步 `engines.dsh` / peerDependencies / 市场新条目的 `engines.dsh`。
4. **提交**：按 `git commit --only <精确 pathspec>` 提交（例如 `chore(release): 发布 v0.2.1`）；建议版本变更与功能/修复分 commit，tag 打在包含 `CHANGELOG.md` + 版本号的提交上。
5. **打 tag 并 push**：
   ```sh
   git tag -a v0.2.1 -m "v0.2.1"
   git push origin main v0.2.1
   ```
6. **建 GitHub Release**：
   ```sh
   cd packages/dsh-pipeline && npm pack --pack-destination /tmp/release
   cd ../..
   gh release create v0.2.1 /tmp/release/caleee-dsh-pipeline-0.2.1.tgz \
     --repo caleee/dsh-plugins --title "v0.2.1 — @caleee/dsh-pipeline" \
     --notes-file <(sed -n '/^## \[0.2.1\]/,/^## \[/p' CHANGELOG.md | sed '$d')
   ```
7. **更新市场索引**：在 `market/index.json` 的 `plugins[0].versions` 数组**头部**加入新版本（版本按 SemVer 降序）：
   ```json
   {
     "version": "0.2.1",
     "publishTimestamp": <Unix 秒；发布时刻>,
     "source": { "type": "git", "url": "https://github.com/caleee/dsh-plugins.git", "commit": "<v0.2.1 指向的 40 位 commit sha>", "path": "packages/dsh-pipeline" },
     "engines": { "dsh": ">=0.4.0-rc.2 <0.5.0" }
   }
   ```
   提交 `chore(market): 发布 @caleee/dsh-pipeline v0.2.1` 并 `git push origin main`。`icon` 保持 base64 data URL（Git 索引要求绝对 HTTPS 或 data URL，≤32 KiB 解码）。
8. **校验**：`pnpm release:check --strict`；等 GitHub Actions CI 绿；`gh release view v0.2.1`；`git ls-remote origin refs/tags/v0.2.1`；用 tag 在测试 profile 安装验证：
   ```sh
   dsh plugin --profile <test-profile> add "github:caleee/dsh-plugins#v0.2.1&path:/packages/dsh-pipeline"
   dsh --profile <test-profile> --dump-config | grep -A2 "@caleee/dsh-pipeline"
   ```
9. **市场消费**：DSH 插件市场（experimental）启用 Custom plugin indexes 后添加 Git source：
   `git+https://github.com/caleee/dsh-plugins.git?path=market%2Findex.json&ref=main`
   （Git 索引要求 icon 为绝对 HTTPS 或 data URL；本项目用内联 data URL。）

## 3. 兼容性与回滚

- **DSH 版本**：`engines.dsh` 随 DSH release 更新；升级时先跑测试，并在真实 profile 用 headless/桌面实测；不兼容变更提高范围并记录 CHANGELOG。
- **Node 版本**：与 DSH 对齐（当前 `^24.22.3 || >=26.13.1`）。
- **回滚**：`dsh plugin --profile <p> remove @caleee/dsh-pipeline` 后安装旧 tag/commit；GitHub Release 不删除历史 tag；市场索引把旧版本保留在 `versions`（客户端可安装任一列出精确版本，市场按 SemVer 展示最新）。
- **不自动做的事**：不 `npm publish`、不自动 push/tag/Release（负责人按清单明确执行）、不自动改版本号、不删除历史 tag。

## 4. 当前状态（2026-12-31）

- 包版本：`0.2.0`；tag：`v0.2.0`；GitHub Release：见 Releases；市场索引：`market/index.json`。
- CI：`.github/workflows/ci.yml`（tests + pack dry-run + `release:check` 非严格）。
- 历史：首个六环内置化版本直接作为 `0.2.0`（与旧 brain 插件 `0.1.0` 区分）；无更早的正式 tag。
