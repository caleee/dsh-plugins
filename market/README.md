# 插件市场索引

`index.json` 是 DSH 插件市场 format 1 索引（单插件 `@caleee/dsh-pipeline`，通过 **Git source** 安装，不发布 npm 包）。

- 在 DSH 插件市场（experimental；需启用 Custom plugin indexes）添加 Git source：

  ```text
  git+https://github.com/caleee/dsh-plugins.git?path=market%2Findex.json&ref=main
  ```

- 每个版本条目的 `source` 固定到仓库 commit + `path: packages/dsh-pipeline`；`icon` 为内联 `data:image/svg+xml;base64,...`（Git 索引要求绝对 HTTPS 或 data URL，解码 ≤32 KiB）。
- 发布新版本时：先按 [`docs/RELEASING.md`](../docs/RELEASING.md) 打 tag 并建 GitHub Release，再在 `plugins[0].versions` 头部加入新条目（`version`、`publishTimestamp`、`source.commit` = 该 tag 的 commit、`engines.dsh`），提交并推送；`pnpm release:check --strict` 会校验版本/tag/市场一致性。
- 本文件仅描述索引；插件元数据/版本的单一真源仍是 `packages/dsh-pipeline/package.json`。
