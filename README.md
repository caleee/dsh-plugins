# dsh-plugins

[caleee](https://github.com/caleee) 维护的 DeepSeek Harness（DSH）插件集合，pnpm monorepo。

## 插件

| 包 | 说明 |
|---|---|
| [`@caleee/dsh-pipeline`](packages/dsh-pipeline/README.md) | 显式触发的六环工作流水线（align → plan → execute → simplify → review → finish）：内置协议、宿主硬门、自动子代理调度 |

## 安装（GitHub 分发，不发 npm 包）

安装到某个 DSH profile（`<profile>` 换成实际 profile 名，如 `acp-enhanced`）：

```sh
# 从 GitHub 仓库（推荐：固定 commit；<commit-sha> 取本仓 main 上的提交）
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
pnpm -r test          # 全包单测
pnpm pack:check       # 校验发布文件清单（npm pack --dry-run）
```

- Node ESM；Node `^24.22.3 || >=26.13.1`（与 DSH 0.4.0-rc.2 要求一致）。
- 单包目录：`packages/dsh-pipeline/`；源码 `lib.js`（纯函数）+ `index.js`（插件接线）；协议 `protocol/`；内嵌 skill `skill/`；测试 `tests/`。
- 运行时只依赖 DSH 官方 base 服务与 `@deepseek-ai/dsh-tools`；不依赖第三方插件或本机 skills。
- 贡献约定见 [AGENTS.md](AGENTS.md)。

## License

[Apache-2.0](LICENSE)
