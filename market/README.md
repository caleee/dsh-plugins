# 插件市场索引

`index.json` 是 DSH 插件市场 format 1 索引（单插件 `@caleee/dsh-pipeline`，通过 **Git source** 安装，不发布 npm 包）。

- 在 DSH 插件市场（experimental；需启用 Custom plugin indexes）添加 Git source：

  ```text
  git+https://github.com/caleee/dsh-plugins.git?path=market%2Findex.json&ref=main
  ```

- 每个版本条目的 `source` 固定到仓库 commit + `path: packages/dsh-pipeline`；`icon` 为内联 `data:image/svg+xml;base64,...`（Git 索引要求绝对 HTTPS 或 data URL，解码 ≤32 KiB）。
- 发布新版本时**不要手工编辑本文件**：按 [`docs/RELEASING.md`](../docs/RELEASING.md) / `dsh-plugin-release` skill 走 `scripts/release.mjs plan/publish` 或 GitHub Action `release.yml`；脚本会自动生成/刷新 `plugins[].versions`（`version`、`publishTimestamp`、`source.commit`、`engines.dsh`）并提交推送，随后 `pnpm release:check --strict` 校验版本/tag/市场一致性。仅在故障恢复时按 RELEASING「失败恢复」手工补条目。
- 本文件仅描述索引；插件元数据/版本的单一真源仍是 `packages/dsh-pipeline/package.json`。
