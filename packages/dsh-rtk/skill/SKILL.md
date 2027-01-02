---
name: rtk
description: 读懂并正确使用本插件产生的 RTK 压缩提示（省略标记、回读方式、绕开压缩的命令）。看到 `[+N lines omitted]`、`[xN]`、`[+N hidden: rtk recall …]` 或 `[rtk: compressed stdout; …]` 时加载。
---

# RTK 压缩输出使用说明

本插件（`@caleee/dsh-rtk`）通过外部 `rtk` CLI（≥ 1.4.0）以两种形态节省上下文。两者**独立开关、分别统计**：

- **prefix**：按 agent 遮蔽 `bash`/`pwsh`，在**执行前**把命令改为经过独立校验的 `rtk` 工具命令（默认检测到 rtk 就绪即开启）：加 `rtk ` 前缀，或 RTK 1.4.0 的已知规范化形式（`cat`/`head`/`tail` → `rtk read`、`vitest run` → `rtk vitest`）。只改写简单命令；复合命令逐段改写。改写不改变退出码语义、不丢参数、不在 `npm run <script>` 这类脚本上动手。`rtk bypass <cmd>` 是唯一干净的绕开写法。
- **pipe**：默认开启（与 prefix 一起随 rtk 就绪自动启用，可在设置卡关闭），把**已完成**的 bash/pwsh 前台输出交给 `rtk pipe -f <filter>`、本地清理或窗口处理；只有压缩后真正更小且通过护栏才采纳。有损压缩前会把完整原文写入 spill 文件。

完整口径以 `docs/DETAIL.md` 为准；本 skill 给模型看最常用的部分。

## 省略标记怎么读

| 标记 | 含义与动作 |
| --- | --- |
| `[+N lines omitted]` | 中间 N 行整行省略，不是输出为空，也不是命令失败。需要细节时用 `rtk recall <hash>`（若标记里给了 hash）、直接重跑更窄的命令（例如重新执行不带管道的原始子命令，或用 `| head` / `| grep` 收窄），或读取 hint 指向的 spill 文件。 |
| `[+N hidden: rtk recall <hash>]` | rtk 折叠的中段，用 `rtk recall <hash>` 取回原文；哈希被有意省略的行不要猜。 |
| `[xN]` | 连续 N 行相同内容合并为一行，如 `line [x4]`；不表示重复执行。 |
| `[rtk: compressed stdout; full original (N bytes) saved at <path>. …]` | 首行的提示：完整原文已落盘到 `<path>`。用 `read` 工具按 offset/limit 读取该路径，或对路径 `grep`。 |
| 退出码 / 失败块 | 守卫保证退出码非 0、失败证据（测试失败块、`FAILURES (N):`、堆栈、hash）保留；退出码仍以工具结果为准，不要只看文本。 |

## 不会主动压缩的内容

- **读源码/文档**：文件读取命令（`cat`、`head`、`tail`、`less`、`more`、`sed -n`、`nl`、`bat`、`tac`、`strings`、`od`、`xxd`、`hexdump`、`cut`）操作数是非日志扩展名文件（如 `cat README.md`、`sed -n '1,80p' file.py`）时，输出不压缩；`grep`/`rg` 走 `grep` 过滤器。
- **日志类**（`tail`/`head`/`cat` 的 `.log`/`.out`/`.err`/`.jsonl`/`.ndjson`/`.trace`/`.dump`，以及 `tail -f`/`journalctl`/`dmesg`/`kubectl logs`/`docker logs`/dev server 等日志命令）默认只做窗口/清理，不交给会重排的过滤器；`logFilterMode: skip` 表示移除 `window`/`hook` 过滤器（整段跳过），并非用来指定日志类目标。
- **复杂 shell 构造**（命令替换、重定向、后台 `&`、引号不配对、注释、分组）整条原样执行。
- **已带 `rtk` 前缀**的命令不改写；`denyCommands` 配置的命令头不改写；`sudo`、`uv run`、`timeout`、`nice`、`xargs`、详情 flag（`-v`/`--verbose`/`--nocapture`/`-s`/`-rA` 等）拒绝改写；`npm run <script>` 永不改写。
- **spill 落盘失败** 时放弃压缩，原样返回输出。

## 绕开压缩

- prefix：`rtk bypass <cmd>` 是唯一推荐的绕开方式（把命令写成不带 rtk 前缀的原命令并让 rtk 放行），不要依赖 `--no-compact` 或 `RTK_DISABLED=1`，它们不保证生效。
- pipe：想保留某次输出的完整原文时，请求偏好/设置里临时关闭 pipe 形态，或直接用 `read` 读输出里的 spill 路径（若 hint 存在）。

## 数据在哪

- 插件统计事件：`$DSH_HOME/rtk/dsh-events.db`（`dsh_rtk_events` 表；不写 rtk 自己的账本）。
- rtk 调用账本与 recall 摘要：`$DSH_HOME/rtk/history.db`（`RTK_DB_PATH`）与 `$DSH_HOME/rtk/recall.db`（`RTK_RECALL_DB`）。
- 设置与开关在 Web GUI 的 **Plugins → RTK** 卡片与 **Settings → RTK 统计** 页面；统计里 token 为估算值（字节 / 4）。
