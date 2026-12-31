# @caleee/dsh-brain-capture

DeepSeek Harness（DSH）的 **brain-capture 提醒插件**：替代 Claude Code 的 `brain-capture.sh` Stop hook，在会话用了写入/执行类工具后，于回合结束**注入一次节流提醒**，让 agent 按 brain 三分法判断是否把可沉淀的事实 / 教训 / 配置凭据线索投递到 brain inbox。

- **自用型插件**：`package.json` 设 `"private": true`，**不进入插件市场索引**（市场里查不到）；版本、CHANGELOG、tag、GitHub Release、tarball、发版自动化与 `release-check` 校验与市场型插件同等待遇。
- **只提醒、不代写**：插件自己不写 inbox、不运行 brain CLI；是否投递由 agent 判断。
- **零第三方依赖**：运行时只依赖 DSH 官方 `@deepseek-ai/dsh-llm`（peer，`createUserMessage`）；提醒文案会引导 agent 使用本机 brain CLI，但插件自身不执行、不依赖该可执行文件。

要求：DSH `>=0.4.0-rc.2 <0.5.0`；Node `^24.22.3 || >=26.13.1`。

## 安装（GitHub 分发，不发 npm 包）

```sh
# 从 GitHub 固定 release tag（当前 0.1.0；最新见 Releases）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-brain-capture@0.1.0&path:/packages/dsh-brain-capture"
# 或固定 commit
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-brain-capture"

# 本地检出（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-brain-capture

# 移除
dsh plugin --profile <profile> remove @caleee/dsh-brain-capture
```

安装/切换后需**完全重启对应宿主进程**（DSH Desktop / ACP 宿主）再新建会话生效。`github:caleee/dsh-plugins` 是 monorepo 根包，Git 安装必须带 `path:/packages/dsh-brain-capture`。本插件不发布 npm 包，也不在插件市场展示；DSH Desktop 的插件界面能看到已安装 bundle，但插件市场里搜不到。

核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config | grep -n dsh-brain-capture
```

## 行为

| 时机 | 行为 |
|---|---|
| `tools/result` | 记录本会话是否用过写入/执行类工具（`write`、`edit`、`apply_patch`、`str_replace_editor`、`bash`、`pwsh`、`exec_command`、`write_stdin`、`run_code`、`cua_run_code`、`terminal_open`、`terminal_send`、`terminal_signal`）；并检查**工具参数**与**结果文本块**是否命中配置/凭据特征（`.env`、`credentials`、`secret`、`token`、`password`、`passwd`、`id_rsa`、`.pem`、`api_key` 等） |
| `agent/turn-stopping` | 若本会话有工具动作且尚未提醒过，通过 `agent.steer(createUserMessage(...))` 注入提醒并让 driver 再跑一步；`source.kind = "brain-capture"` |

提醒文案有两种：

- **普通动作**：提示按 brain 三分法判断是否有「换个项目仍成立」的可沉淀物，有则运行 `brain inbox add ...`。
- **命中配置/凭据**：提示**直接跑** `brain center intake <path>`（不自行判断是否野生），其余可沉淀物再按三分法投 inbox。

节流与健壮性：

- **同一 session 只提醒一次**：标记文件在 `$XDG_CACHE_HOME/brain-capture/<session-id>`（与 Claude Code 钩子同目录约定）；用 `wx` 原子创建，`EEXIST` 视为已提醒；进程内用 `WeakMap` 按 session 对象存状态，可被 GC。
- **7 天旧标记清理**：每次进程首次准备写标记前清理超过 7 天的旧标记。
- **失败不打断会话**：标记写入失败、`steer` 失败等只 `ctx.logger.warn`；`steer` 失败会回滚刚创建的标记，下一回合可重试。
- **不扫描对话文字**：只读取工具参数与结果文本块，不依赖 transcript 文件（与 CC 钩子扫描 transcript 尾部不同）。
- **会话级语义**：动作标记与配置/凭据命中状态（`acted`/`sensitive`）在整个 session 内累积，不按 turn 重置。
- **跳过子代理会话**：`origin=subagent` 的子代理（如 dsh-pipeline 的 simplify / review 子代理）不提醒、不写 marker；子代理的最终文本会被父流程当作报告，提醒注入会污染报告。

## 配置

默认无需配置。可通过插件配置（在 profile 的 patch 层给 `dsh-brain-capture` 行加 `config`）或环境变量覆盖：

| 配置项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `brainRoot` | `BRAIN_ROOT` | `~/Documents/repository/brain` | 注入提醒文案的 brain 根路径（只用于拼 CLI 命令，不读取该目录） |
| `cacheDir` | `XDG_CACHE_HOME` | `~/.cache` | 节流标记目录为 `<cacheDir>/brain-capture/` |
| `maxAgeMs` | — | 7 天 | 旧标记清理阈值（毫秒） |

示例配置（仅示例；安装/切换走 `dsh plugin` CLI）：

```yaml
- id: dsh-brain-capture
  config:
    brainRoot: /path/to/brain
```

## 与 Claude Code 钩子的差异

- 原生 Cordis 插件，不使用 Claude Code 的 hooks 配置，也不依赖 `~/.agents/hooks`。
- 以 `tools/result` + `agent/turn-stopping` 两个事件替代 transcript 尾部扫描；因此用户/助手正文里顺口提到的 `password`/`token` 不会触发配置提醒，但工具参数和结果文本块会。
- 节流标记与 CC 版共用 `~/.cache/brain-capture/` 目录约定，但 `dsh-brain-capture` 使用清理阈值 7 天与原子创建。

## 测试

```sh
pnpm --filter @caleee/dsh-brain-capture test
```

- `tests/lib.test.mjs`：纯函数（工具名单、配置/凭据探测、提醒文案、marker 文件名安全）。
- `tests/plugin.test.mjs`：mock `ctx` 验证事件接线、一次提醒、配置/凭据分支、旧标记清理、标记冲突、`steer` 失败回滚与重试、非法 payload。

## 版本与发布（自用型）

本包遵循本仓统一的 SemVer / CHANGELOG / tag / GitHub Release 流程，唯一区别是 **`private: true` 不写 `market/index.json`**：

```sh
node scripts/release.mjs plan --plugin @caleee/dsh-brain-capture --bump minor --llm --json > /tmp/plan.json
node scripts/release.mjs publish --plugin @caleee/dsh-brain-capture --plan /tmp/plan.json
```

初始版本 `0.0.0`（未发布开发版），首次发布用 `--bump minor` 得到 `0.1.0`。发布前检查与市场型一致：`nextVersion > 当前包版本` 且 `> 最近已发布版本`、干净工作区、默认分支、`engines.dsh`、重复 tag 检查；发布后 tag = `@caleee/dsh-brain-capture@<version>`，并创建 GitHub Release 与 tarball（附件仅归档/离线安装，不是 npm 发布）。详见 [`docs/RELEASING.md`](../../docs/RELEASING.md) 与 [`docs/DETAIL.md`](docs/DETAIL.md)。

## License

[Apache-2.0](LICENSE)
