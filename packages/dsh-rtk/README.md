# @caleee/dsh-rtk

把 [RTK](https://github.com/rtk-ai/rtk)（Rust Token Killer）接入 DeepSeek Harness（DSH），在不破坏工具契约的前提下节省上下文。市场型插件。

- **prefix（默认形态）**：按 agent 遮蔽 `bash`（无 `bash` 时用 `pwsh`），执行前把简单命令改写为 `rtk <cmd>`。改写结果经独立校验：只允许加一个 `rtk ` 前缀，或 RTK 1.4.0 的已知规范化改写（`cat …` → `rtk read …`，`head`/`tail` → `rtk read <file> --head-lines/--tail-lines N`，`vitest run` / `npx|pnpm [exec] vitest run` → `rtk vitest …`），参数须逐一保留、未动段逐字符不变、分隔符序列一致、不得丢词；详情 flag、脚本运行、危险装饰器与复杂 shell 构造一律不改写。检测到 `rtk ≥ 1.4.0` 时默认开启，缺失或过旧时自动降级；`rtk rewrite` 拒绝时，带说明直接终止，无说明经宿主审批（仅 `allowed-once` 才执行原命令）。
- **pipe（默认开启）**：在 `tools/post-execute` 对已完成的 shell 输出做带护栏的压缩（`rtk pipe -f <filter>`、ANSI/进度帧清理、日志窗口、测试通过行剔除）。有损压缩前把完整原文写入 spill 文件（`warnHint` 只控制是否附加回读路径提示行）；只有最终可见字节严格小于原始字节 × `minGainRatio` 且通过护栏才采纳。读源码/文档的输出不压缩。
- **设置卡与统计页**：Web GUI 的 Plugins → RTK 卡片可运行时调整；Settings → RTK 统计页分形态展示改写/压缩次数与节省（token 为估算值：字节 / 4）。
- **模型说明**：常驻一行摘要 + 虚拟 skill `rtk`（按需加载），教模型读懂省略标记并回读细节。
- **数据隔离**：数据写入 `$DSH_HOME/rtk/`：插件统计事件在 `dsh-events.db`，rtk 自身账本经 `RTK_DB_PATH=history.db` 与 `RTK_RECALL_DB=recall.db` 隔离。
- 不依赖任何第三方 DSH 插件或本机 skills；按设计调用系统 `PATH` 上的可选 `rtk` CLI（与 `git` 同属规范中的外部 CLI 例外）。`rtk` 缺失时插件照常加载，只是不生效。

## 兼容性

| 项 | 版本 |
| --- | --- |
| DSH | `>=0.4.0-rc.2 <0.5.0`（最低线为本机 0.4.0-rc.2） |
| Node | `^24.22.3 \|\| >=26.13.1` |
| rtk（可选外部 CLI） | `>= 1.4.0`（检测到即启用；低于则视为过旧） |

## 安装

市场型插件通过 `dsh plugin` CLI 安装（不要手改 profile 文件）。以下 `<profile>` 替换为你的 profile 名（Web GUI 用户通常是 `web`）：

```bash
# 发布后：固定 tag（推荐）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-rtk@<version>&path:/packages/dsh-rtk"

# 或固定 commit
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit>&path:/packages/dsh-rtk"

# 本地开发：link 当前 checkout
dsh plugin --profile <profile> add link:"$PWD/packages/dsh-rtk"

# 卸载
dsh plugin --profile <profile> remove @caleee/dsh-rtk
```

> 本包当前为 `0.0.0` 开发版，尚未发布（无 tag / GitHub Release / 市场条目）；首次发版走仓库的 `dsh-plugin-release` 流程，不在本包计划范围内。

安装后重启会话生效。核对：`dsh plugin --profile <profile> list`；离线可看配置 `dsh --profile <profile> --dump-config`。配置写在该 profile 的 `cordis.patch.yml`，由插件配置界面或 `dsh plugin` 维护，例如：

```yaml
- id: dsh-rtk
  name: '@caleee/dsh-rtk'
  config:
    enabledForms: [prefix, pipe]
```

环境没有 `rtk` 时也可先安装：prefix 不会挂载，统计页状态显示 `missing`，`rtk` 装入 `PATH` 并重启 DSH 后恢复。

## 使用

### prefix

- 改写只发生在「简单命令」（普通单词、带引号参数、环境变量赋值、前缀装饰 `env`/`command`/`time`/`nohup`）上；带 `;`、`&&`、`||`、`|`、`|&`、换行的复合命令逐段判断，Windows 风格重定向、命令替换、后台 `&`、分组、不配对引号与注释整条原样执行。
- 已有 `rtk` 前缀的命令不改写；`npm run <script>`、`pnpm run`、`yarn run` 永不改写；`sudo`、`uv run`、`timeout`、`nice`、`xargs` 等改变退出码/语义的装饰器不改写；带详情 flag（`-v`/`-vv`/`--verbose`/`--nocapture`/`--collect-only`/`--reporter=...`/`--tb=...`/`--capture=no`/`-s`/`-rA`）不改写。
- 想绕过改写时使用 `rtk bypass <cmd>`；不要依赖 `--no-compact` 或 `RTK_DISABLED=1`（它们不保证生效）。也可以把命令头加入 `denyCommands`。
- 已知边界：shadow 在工具 `execute` 内替换参数（晚于 `tools/pre-execute`），审批策略和审批提示看到的是原始命令，实际执行的是改写后的 `rtk <cmd>`；沙箱升档审批仍发生在原 `execute` 内。`rm -rf`、`git push --force` 等危险命令不在改写面。对审批语义敏感时，把相关命令头写入 `denyCommands` 或直接关闭 prefix。

### pipe

默认开启（与 prefix 一起随 rtk 就绪自动启用，可在设置卡取消勾选关闭）。已经完成的 `bash`/`pwsh` 前台输出按下述顺序处理：

1. 读源码/文档类文件命令（`cat`/`head`/`tail`/`less`/`more`/`sed -n`/`nl`/`bat`/`tac`/`strings`/`od`/`xxd`/`hexdump`/`cut`，操作数为非日志扩展名文件）→ 不压缩；`grep`/`rg` 走 `grep` 过滤器；
2. 日志类目标（操作数带 `.log`/`.out`/`.err`/`.jsonl`/`.ndjson`/`.trace`/`.dump` 扩展名的读文件命令，或 `tail -f`/`journalctl`/`dmesg`/`kubectl logs`/`docker logs`/dev server 等日志命令）→ 本地 ANSI/进度帧清理 + 窗口（头 `windowHeadLines`、尾 `windowTailLines`，中段 `[+N lines omitted]`）；`logFilterMode` 仅 `off|skip`，`skip` 时移除 `window`/`hook` 过滤器（日志类直接 `no-filter`，prefix 也不改写日志类命令），不参与日志分类；
3. 测试命令（`vitest`，以及 `pnpm test`/`npm test`/`yarn test` 等映射到 `vitest` 过滤器的命令）→ 只在本地剔除 `✓` 通过行（不 spawn `rtk pipe`）；
4. 其他命令 → 仅当启用了对应过滤器且 rtk 就绪时调用 `rtk pipe -f <filter>`；
5. 候选再经护栏（不得丢失败证据/退出码/hash/recall 指针，不得虚构成功，不得凭空生成折叠行）与收益门槛（最终可见字节严格小于原始 × `minGainRatio` 且 ≤ `stdoutCapBytes`）；完整原文总是先落盘，`warnHint` 决定是否附加路径提示行，落盘失败则放弃压缩。

模型看到的省略标记含义见 `skill/SKILL.md`（模型按需加载的虚拟 skill `rtk`）。

## 配置

在 Web GUI **Plugins → RTK** 卡片（或 profile 的 `cordis.patch.yml`）中设置。卡片顶部展示 rtk 就绪状态（版本/路径/状态行）并提供「重新检测」按钮（`rtkStats.detect`）与「撤销未保存修改」按钮，另展示今日摘要（prefix 改写/跳过与 pipe 压缩/跳过/节省 token 分开统计）。除 `pipeTimeoutMs`、`rewriteTimeoutMs`、`rewriteCacheSize` 三个装配时读取的字段外，其余字段在 `Config` 中声明为 `.volatile()`，保存后对后续工具调用生效；`enabled`/`enabledForms` 变化经宿主 `loader/volatile-update` 触发影子重新同步（已存在 agent 立即装上或撤下 bash 影子，无需重载）；这三个字段改动后需重载插件。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | 未设置（自动） | `true` 强制开启、`false` 强制关闭；自动 = 检测到 rtk ≥ 1.4.0 时按 `enabledForms` 启用（默认 prefix 与 pipe 都开） |
| `enabledForms` | `['prefix', 'pipe']` | 启用的形态；默认两者都开启，移除 `pipe` 或 `prefix` 可单独关闭 |
| `enabledFilters` | 8 个默认过滤器 | 参与 pipe 的 rtk 过滤器子集：`git-log`、`git-diff`、`git-status`、`grep`、`find`、`vitest`、`window`、`hook` |
| `denyCommands` | `[]` | 永不改写的命令头（如 `aws`）；不影响同一条命令中其他段 |
| `minBytes` | `256` | stdout 小于该字节数不压缩 |
| `minGainRatio` | `0.95` | 最终可见字节严格小于原始 × 该值才采纳（0–1） |
| `stdoutCapBytes` | `64000` | 候选最终字节超过则放弃 |
| `windowHeadLines` | `50` | 日志窗口保留头行数 |
| `windowTailLines` | `200` | 日志窗口保留尾行数 |
| `warnHint` | `true` | 是否附加回读提示行（完整原文总是先落盘） |
| `logFilterMode` | `'off'` | 只有 `off`/`skip` 两值，不参与日志分类：`off` 照常启用窗口/hook 过滤器；`skip` 移除 `window`/`hook` 过滤器（日志类直接 `no-filter`，prefix 也不改写日志类命令） |
| `pipeTimeoutMs` | `3000` | `rtk pipe` 超时（装配时读取） |
| `rewriteTimeoutMs` | `2000` | `rtk rewrite` 超时（装配时读取） |
| `rewriteCacheSize` | `256` | 改写结果 LRU 缓存条数（装配时读取） |

### 统计页

**Settings → RTK 统计**（`settings.section` id `rtk`）通过 `rtkStats` remote 读取 Host 统计，提供「概览」与「事件明细」两个页签：

- rtk 状态（ready / missing / too-old / error + 版本）；
- **prefix**：改写次数、跳过次数、节省 token（来自 rtk 自身账本 `rtk gain`，不可用时如实标注，不估算）、跳过原因 Top、命令家族 Top；
- **pipe**：压缩次数、跳过次数、原始/压缩后/节省 token（字节 / 4 估算）、节省率、近 14 天每日节省柱图、跳过原因 Top、命令家族 Top；
- 最近 25 条事件（时间、形态、结果、命令家族/过滤器、原因、节省、耗时、工作目录）。

两种形态的数字**分开**展示、不混算。插件事件在 `$DSH_HOME/rtk/dsh-events.db`（表 `dsh_rtk_events`，`node:sqlite`；自动清理 90 天前的事件，事件表查询上限 5000 行；数据库不可用时退化为内存并 warn）。

## 数据与隐私

- 插件自建事件只存在 `$DSH_HOME/rtk/dsh-events.db`；rtk 自身账本通过环境变量隔离到 `$DSH_HOME/rtk/history.db`（`RTK_DB_PATH`）与 `$DSH_HOME/rtk/recall.db`（`RTK_RECALL_DB`）；传给 rtk 子进程 `RTK_TELEMETRY_DISABLED=1`、`RTK_RECALL=0`、`RTK_TEE=0`。
- spill 文件由 DSH 的 spill store 管理，路径在压缩提示首行。
- 本插件不联网、不新增 HTTP 路由；前端经 DSH 官方 remote/typert 通道读取统计。

## 开发与测试

```bash
cd packages/dsh-rtk
node --test tests/*.test.mjs          # 包测试（lib / plugin / client）
pnpm test                             # 仓库门禁（各包测试 + 发布脚本）
pnpm pack:check
pnpm release:check
```

设计细节、算法、边界与护栏见 [docs/DETAIL.md](docs/DETAIL.md)。设计参考 `@jayyuen66/dsh-rtk`（MIT）的若干思路（按 agent 遮蔽、独立校验改写、裁剪链、诚实收益账、模型说明），实现为本仓手写，不引入其共享包或构建链。

## 许可

Apache-2.0
