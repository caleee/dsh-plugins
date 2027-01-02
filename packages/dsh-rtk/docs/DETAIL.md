# @caleee/dsh-rtk 设计细节

本插件把外部 `rtk`（Rust Token Killer）CLI 接入 DeepSeek Harness（DSH），在**不破坏工具契约**的前提下节省上下文。它有两种独立形态：

- **prefix**：在 `bash`/`pwsh` 工具的 shadow 执行层，把简单 shell 命令改写成 `rtk <cmd>` 再执行。
- **pipe**：在 `tools/post-execute` 层，对已完成的 shell 输出做带护栏的压缩，有损压缩前把完整原文写入 spill 文件，只替换模型可见文本。

设计参考了 `@jayyuen66/dsh-rtk`（MIT）的若干思路（按 agent 遮蔽、独立校验改写、裁剪链、诚实收益账、模型说明）；本实现为本仓手写 ESM，不引入其共享包或构建链，也不依赖任何第三方插件。

## 1. 兼容性与依赖

- `engines.dsh`: `>=0.4.0-rc.2 <0.5.0`（以本机 DSH 0.4.0-rc.2 为最低线）；`engines.node`: `^24.22.3 || >=26.13.1`。
- 运行时 peer：`@deepseek-ai/schemastery`（仅用于 `Config` schema）。工具经 DSH 的 `ctx.tools` 服务使用，不直接 import 官方工具包。
- **外部 CLI 例外**：本插件按设计调用系统 `PATH` 上的可选 `rtk` 二进制（`rtk --version` 需 ≥ 1.4.0）。这与 `dsh-repo-guard`/`dsh-commit-message` 调用系统 `git` 同属市场型规范允许的外部 CLI 口子（需在 `AGENTS.md` 的运行时依赖边界中声明）。`rtk` 缺失、过旧或出错时**自动降级**：prefix 不挂载，pipe 直接返回原结果，统计页照常可用（只显示不可用状态），不阻塞任何工具。
- 数据目录：`$DSH_HOME/rtk/`（`DSH_HOME` 默认取 `process.env.DSH_HOME`，缺失时回退 `~/.dsh`；测试可经 `options.homeDir` 覆盖）。插件把 `RTK_DB_PATH`、`RTK_RECALL_DB`、`RTK_CONFIG_DIR` 显式指向该目录以隔离账本；`RTK_RECALL=0`、`RTK_TEE=0`、`RTK_TELEMETRY_DISABLED=1` 传给 rtk 子进程。读不到账本（如只读沙箱）时如实上报 `ledger.ok=false` 或跳过记录，不影响工具。

## 2. prefix：按 agent 遮蔽 + 独立校验的改写

### 2.1 遮蔽方式

- 只在有原 `bash`（agent 无 bash 时用 `pwsh`）可见注册的 agent 上安装 shadow；通过 `agent.ctx.tools.getRegistration(name, agent)` 读取该 agent 的可见定义，用 `agent.ctx.tools.register(shadow)` 注册**只对该 agent 生效**的同名定义（DSH 官方支持的同名遮蔽）。
- shadow 是原定义浅拷贝，**只覆盖 `execute`**：保留原 `parameters` schema、`description`、`output`、`presentCall/presentResult`、`finalizeContent`、`timeoutMs` 等全部契约字段；通过 `exec.arguments`（只读副本）读取命令，调用 `orig.execute` 时传入新的参数对象。
- 首次 `agent/created`、`tools/change` 与 `loader/volatile-update`（设置保存后热更新）时重新同步；卸载时逐一释放。只有在 probe 为 `ready` 时才安装 shadow；是否真正改写由每次调用时读取的 volatile 配置决定。`rtk` 就绪但用户在配置里未设置 `enabled` 时按 `enabledForms`（默认同时含 `prefix` 与 `pipe`）启用；显式 `enabled: true/false` 可强制开/关；关闭 prefix 或从 `enabledForms` 移除 `prefix` 后，已安装的影子随热更新撤下并恢复原工具。
- 不改 `tools/pre-execute` 的参数：**审批/沙箱/守卫看到的是原始命令**。因此本插件只改写「不会被审批策略误判为另一件事」的命令子集；`rm -rf`、`git push --force` 这类危险命令不在改写面。

### 2.2 改写流程与校验（不信任 `rtk rewrite` 输出）

1. `splitShellSegments` 拆分 `;`、`&&`、`||`、`|`、`|&`、换行；遇到命令替换（`$()`、反引号）、重定向（`<`/`>`）、后台 `&`、分组（`(`、`)`、`{`、`}`）、注释、引号不配对时整条原样执行。
2. 每段用 `tokenizeShellSegment` 分词；`findHeadIndex` 跳过前置环境赋值（`FOO=1`）与安全装饰词 `env`/`command`/`time`/`nohup`；命令头为 `rtk` 的已改写段跳过；`sudo`/`uv run`/`timeout`/`nice`/`xargs` 及未知危险头拒绝整条改写；`npm run`/`pnpm run`/`yarn run`（脚本运行）拒绝（rtk 会把脚本名映射成工具，例如 `npm run lint` → `rtk lint` 会跑 ESLint 而不是 npm 脚本）；详情 flag（`-v`/`-vv`/`-vvv`/`--verbose`/`--nocapture`/`--collect-only`/`--reporter(...)`/`--tb(...)`/`--capture=no`/`-s`/`-rA`）命中拒绝（会改变输出详略）。
3. 对每段调用 `rtk rewrite -- <command>`，解析退出码：`0` 或 `3` = 有改写建议；`1` = 无改写；`2` = rtk 规则拒绝（带说明：直接抛出 `rtk-deny` 终止；无说明：调用宿主 `approval.request`，仅 `allowed-once` 按原命令执行，其余抛出 `rtk-deny-rejected`）；其他 = 错误，原样执行。
4. **独立校验** `validateAndApplyRewrite`：改写后的每段必须是以下两种之一——① 在命令头前加一个 `rtk ` 前缀；② RTK 1.4.0 的已知规范化改写：`cat …` → `rtk read …`（参数原序保留）、`head`/`tail [-n N|-N|--lines=N] <file>` → `rtk read <file> --head-lines/--tail-lines N`（`head <file>` 缺省 10 行；`tail` 必须显式给出行数）、`[npx|pnpm [exec]] vitest [run] …` → `rtk vitest …`（只去掉已知包装与 `run` 子命令）。规范化改写按 token 值逐一比对：参数丢失、增加、重排或超出上述已知形式都判无效。未改写段逐字符不变、分隔符序列与原命令逐一相同、段数一致、不得丢词。篡改参数、删词、多前缀、改分隔符、无意义改写一律整条放弃，原样执行。被拒绝的段只还原该段，其余通过校验的段仍可采用（逐段原则；单段命令被拒即整条原样）。
5. 配置了 `denyCommands` 的命令头：整条命令只含被拒绝段（没有其他可改写段）时，在调用 `rtk rewrite` 之前前置短路返回 `deny`，不改写也不提交判定；混合命令中这些段照常提交给 rtk，但**校验时强制还原**，不采用改写；因此这些头保持原样执行，且不影响同一条命令里其他段。
6. 改写通过后再交给原 `bash`/`pwsh` 的 `execute`，退出码/摘要在内的一切行为由原工具完成。注入的 `RTK_DB_PATH`/`RTK_RECALL_DB`/`RTK_CONFIG_DIR` 通过命令前缀环境赋值完成（`FOO=1 rtk git status`），不改变原段的内容等价性（仅 `bash` 注入，PowerShell 无此前缀语法）。每个 agent 只遮蔽一个 shell 工具：有 `bash` 用 `bash`，否则用 `pwsh`。

### 2.3 统计

- 每次 prefix 决策写入一行事件（`form='prefix'`）：`status='applied'`（改写已采用）或 `'skipped'` + `reason`。实际原因字面量包括：前置检查的 `empty`、`complex-shell:*`（如 `quote`/`comment`/`redirection`/`grouping`/`background`/`assignment`/`substitution`）、`log-target`、`unsafe-head`、`detail-flag`、`script-run`、`already-rtk`、`deny`；rtk 判定阶段的 `rtk-error`、`rtk-deny`、`rtk-deny-approved`、`rtk-deny-<outcome>`、`no-rewrite`；校验阶段的 `unchanged`、`structure`、`separators`、`segment-invalid`、`rewrite-complex`，以及 `validateAndApplyRewrite` 透传的 `complex-shell:*`。
- prefix 的 token 节省**不在此处估算**：使用 `rtk gain -f json -d` 读取 rtk 自身账本（`prefixDaily`），所以 prefix 卡片的「节省」是 rtk 的真实统计；`ledger.ok=false` 时只累计成功改写次数。prefix 与 pipe 的统计**分开**，不混算。

## 3. pipe：post-execute 输出压缩

### 3.1 接入点与前提

- 监听 `tools/post-execute`，先 `await next()`；只在决策为 `accept` 且下游没有替换 `content`/`value` 时参与。只处理 `bash`/`pwsh` 的**成功**结果（`isError === false`）、`value.kind === 'foreground'`、`stdout` 非空、`stdout.truncated !== true` 且没有 `stdout.spillPath`（宿主已经截断/落盘的结果不再压缩）。
- 只替换模型可见的 `content`：用工具自身的 `output.render`（`exec.definition.output.render(exec.arguments, nextValue)`，其中 `nextValue` 把 `stdout.text` 换成新文本）重渲染出 bash 的渲染格式（含退出码等），返回 `{kind:'accept', content}`；结构化 `value` 不动。`exec.definition` 缺失、重渲染抛错或结果为空时放弃压缩（`render-failed`）。保留 `additionalContexts`。
- 对 shell 输出，空/不可见结果不动；任何被采纳的压缩都先通过 `ctx.spillStore.saveText({owner:{sessionId}, source:{kind:'tool', toolName, callId, label, suggestedName}, content: 原文})` 落盘完整原文，其中 `label` 由命令家族与过滤器派生：`` `${family || 'shell'} ${compressed.filter ?? 'stdout'}`.trim() ``，`suggestedName` 为 `` `${family || 'shell'}-stdout.txt` ``（`warnHint` 只决定是否附加提示行）；落盘失败/不可用则放弃压缩（`spill-unavailable`），绝不丢弃原文。提示行形如：`[rtk: compressed stdout; full original (N bytes) saved at <locator>. Use read with offset/limit or grep on that path to retrieve.]`。

### 3.2 过滤器与优先级

`enabledFilters` 默认全开：`git-log`、`git-diff`、`git-status`、`grep`、`find`、`vitest`、`window`、`hook`。命令与过滤器的对应由 `filterSpecFor` 决定（`rg`→`grep`、`cargo test`→`cargo-test`、`pytest`→`pytest` 等）。执行顺序：

1. `isReadingTarget(command)`：读源码/文档类命令（操作数无日志扩展名、无重定向）→ **不压缩**（`reading-target`）。
2. 日志类目标：文件读取命令的操作数带日志扩展名（`.log`/`.out`/`.err`/`.jsonl`/`.ndjson`/`.trace`/`.dump`），或命令命中 `LOG_COMMAND_RE`（如 `tail -f`、`journalctl`、`dmesg`、`kubectl logs`、`docker logs`、`npm/pnpm/yarn dev|start`、`vite`、`webpack serve`、`next dev`、`uvicorn`、`gunicorn`、`rails server` 等）。日志类只做本地 `cleanOutput`（去 ANSI、去进度帧、连续 ≥3 行折叠为 `[xN]`）与 `windowOutput`（保留头 `windowHeadLines`、尾 `windowTailLines`，中段 `[+N lines omitted]`）。`logFilterMode` 只有 `off|skip` 两个值，不参与日志分类：`skip` 时从启用的过滤器中移除 `window` 与 `hook`（日志类目标因此得到 `no-filter` 原样返回；prefix 也不改写日志类命令，原因 `log-target`）。
3. `vitest` 以及映射到 `vitest` 过滤器（`filterSpecFor`）的 `pnpm`/`npm`/`yarn test` 等测试命令：只本地 `stripVitestPassingLines` 删除 `✓` 通过行（保留失败/摘要/堆栈），不 spawn `rtk pipe`；有删除才继续。
4. 其余非日志命令：只对 `filterSpecFor` 给出的过滤器调用 `rtk pipe -f <filter>`（stdin 传 stdout）；未启用对应过滤器、`no-filter`、rtk 不可用/超时（`pipeTimeoutMs`）→ 原样返回。
5. 候选统一走 `guardCandidate(original, candidate, {filter, mode})`，拒绝原因包括：`empty-output`、`fabricated-success`（原文无成功证据而候选有）、`lost-failure`（原文的失败证据在候选中缺失）、`marker-lost`（原文的 `[+N hidden: rtk recall <hash>]` 指针被删/改）、`lost-hash`（git-log/git-diff 的 commit hash 丢失）、`listing-fold`（候选引入原文没有的 `[+N more …]`）。
6. `finalizePipeCandidate` 把候选与 hint 拼装为最终文本，按最终可见面计价（候选字节 + hint 字节 + stderr 字节 + 64 常量），要求：最终字节严格小于原始字节 × `minGainRatio`（默认 0.95）且 ≤ `stdoutCapBytes`（默认 64000）；否则放弃（`low-gain` / `cap-overflow` / `empty-output`）。
7. 采纳后写事件行（`form='pipe'`，含 `filter`、`originalTokens`/`compressedTokens`/`savedTokens`=字节/4 估算、`latencyMs`）。

### 3.3 明确不做的事

- 不改 stdout 以外的 stderr；不发新请求；不改退出码；不伪造成功；不删 `[+N hidden …]` 指针；不在原文已经有 spillPath 时再压缩。
- 不碰工具定义、不重新派发工具；不新增 HTTP 路由、自定义会话事件或 CLI 子命令。前端只通过 `rtkStats` remote 读取统计。

## 4. 远端统计与设置

### 4.1 `rtkStats` remote（Host → Client）

- Host 在插件 `apply` 中 `ctx.provide('rtkStats', new RtkStatsService())`。`RtkStatsService` 有三个零参数方法：`overview()`（窗口 90 天的聚合：per-day prefix/pipe 桶、skipReasons Top、families Top、最近 25 条事件、rtk 状态与 `rtk gain` 账本）、`status()`（当前 probe 快照）、`detect()`（强制重新探测 rtk）。
- 服务类原型上声明 `'@deepseek-ai/dsh-typert-protocol/remote-methods'` 标记（`version: 1`，三个方法均为 `invocation.kind='direct'`）；服务实例定义不可枚举 `typertRemote = {service, serviceKey:'rtkStats', namespace:'rtkStats'}`。网关据此生成 client 可调用的 `remote:rtkStats` 命名空间，无需手写 HTTP 路由。
- 客户端 `client.js` 通过 `ctx.remote.$mount({package:'@caleee/dsh-rtk', descriptors:[…]})` 挂载同命名空间的 `overview`/`status`/`detect`（`result: {mode:'src-json'}`，零参数）。调用返回 `{ok:true, value}` 或 `{ok:false, error}`。

### 4.2 设置卡（configForms）

- 注册到 `plugins.bundle.config`（key `@caleee/dsh-rtk`）与 `plugins.row.config`（key `@caleee/dsh-rtk#dsh-rtk`），组件通过 inject 注入 `hooks.settings`（即 `ctx.configForms.get('dsh-rtk')`）。
- 表单草稿全部来自 `snapshot.value`；保存时只对与快照不同的字段调用 `settings.set`，`enabled='auto'` 且用户层存在该字段时调用 `settings.unset('enabled')`。保存状态显示 `保存中/已保存/保存失败`，只读时禁用控件。
- 设置卡另通过 `rtkStats` remote 注入 `readStatus`/`readOverview`/`detect`：展示 rtk 就绪状态（版本/路径/状态行）、提供「重新检测」按钮（调用 `detect` 强制重新探测）、展示今日摘要（prefix 改写/跳过与 pipe 压缩/跳过/节省 token 分开统计），并提供「撤销未保存修改」按钮回到当前快照草稿。
- **配置字段**（`Config`）：

| 字段 | 默认 | 读取时机 | 说明 |
| --- | --- | --- | --- |
| `enabled` | 无默认（跟随 rtk 就绪） | volatile | `true` 强制开、`false` 强制关；自动模式下 rtk≥1.4.0 即按 `enabledForms` 启用（默认 prefix 与 pipe 都开） |
| `enabledForms` | `['prefix', 'pipe']` | volatile | 启用的形态：`prefix`、`pipe`（默认两者都开启） |
| `enabledFilters` | 8 个默认过滤器 | volatile | 参与 pipe 的过滤器子集 |
| `denyCommands` | `[]` | volatile | 永不改写的命令头（如 `aws`） |
| `minBytes` | `256` | volatile | stdout 小于该字节数不压缩 |
| `minGainRatio` | `0.95` | volatile | 最终可见字节严格小于原始 × 该值才采纳 |
| `stdoutCapBytes` | `64000` | volatile | 候选最终字节超过则放弃 |
| `windowHeadLines` | `50` | volatile | 日志窗口保留头行数 |
| `windowTailLines` | `200` | volatile | 日志窗口保留尾行数 |
| `warnHint` | `true` | volatile | 是否附加回读提示行（完整原文总是先落盘） |
| `logFilterMode` | `'off'` | 每次压缩时（volatile） | 日志命令处理模式：`off` 用 window/hook，`skip` 跳过日志过滤 |
| `pipeTimeoutMs` | `3000` | 装配时（runner） | `rtk pipe` 超时 |
| `rewriteTimeoutMs` | `2000` | 装配时（runner） | `rtk rewrite` 超时 |
| `rewriteCacheSize` | `256` | 装配时（runner） | 改写结果 LRU 缓存条数 |

- 设置卡中「装配时读取的高级参数」字段（`pipeTimeoutMs`、`rewriteTimeoutMs`、`rewriteCacheSize`）说明了改后需重载插件生效；其余字段热更新后即时生效（`logFilterMode` 在每次压缩时从运行时配置读取；`enabled`/`enabledForms` 经 `loader/volatile-update` 触发影子重新同步）。

### 4.3 统计页（settings.section）

- 注册 `settings.section`（id `rtk`，order 31，label 本地化）与 `settings.section.icon`（同 id 的 RtkIcon）。页面通过 inject 的 `refresh`/`refreshStatus` 调用 remote，并提供「概览」与「事件明细」两个页签。
- 展示：rtk 状态（ready/missing/too-old/error + 版本）、prefix 改写/跳过次数、prefix 节省（`rtk gain` 账本，`ledger.ok=false` 时提示不可用）、pipe 压缩/跳过、pipe 原始/压缩后/节省 token、节省率、近 14 天 pipe 节省柱图（按日）、两形态各自的跳过原因 Top 与命令家族 Top、最近事件表（时间/形态/结果/命令家族与过滤器/原因/节省/耗时/工作目录）。prefix 与 pipe 的数字始终分开列出，不合并成一个“总节省”。
- prefix 行只计次数，节省 token 来自 rtk 账本；pipe 行按最终可见字节/4 估算。所有事件落 `$DSH_HOME/rtk/dsh-events.db` 的 `dsh_rtk_events` 表（`node:sqlite`，与 rtk 自身的 `history.db` 分开），超过保留窗口（保留 90 天，按 `pruneLedger` 每小时一次）自动清理，事件查询 `LIMIT 5000`；数据库不可用时退化为内存队列（最多 200 行），并在 `logger.warn` 里说明。

## 5. 模型可见说明

- 常驻 system prompt 摘要（`systemPrompt.section`，name `rtk-usage`，order 1565）由 `buildUsageText({activeForms,ready})` 按当前生效形态与就绪状态动态生成，告诉模型存在 RTK 压缩、账本路径（`$DSH_HOME/rtk/history.db`）、当前生效形态及最短绕开方式（`rtk bypass`）。
- 虚拟 skill `rtk`（内容即 `skill/SKILL.md`）说明各类省略标记的读法、回读方式（`rtk recall <hash>`、读 spill 路径、重跑窄命令）和不会压缩的材料。它只在模型需要时加载，不占用常驻上下文。skill 正文缺失时只 warn，不注册。
- 已知边界（如实记录）：shadow 层在 execute 中改参数，位于 `tools/pre-execute` 之后，因此通用审批策略与用户看到的审批提示是**原始命令**而实际执行改写后的 `rtk <cmd>`；沙箱升档审批发生在原 `execute` 内部。`rm -rf`、`git push --force` 等危险命令不在改写面，降低但不等同于完全消除此风险；对审批语义敏感的命令可用 `denyCommands` 或关闭 prefix。

## 6. 验证与测试

- `node --test tests/*.test.mjs`：`tests/lib.test.mjs`（纯函数与护栏）、`tests/plugin.test.mjs`（用 mock ctx 覆盖 shadow 安装/卸载、prefix 改写与拒绝、pipe 替换与 spill、事件记录与统计、remote 标记、配置解析）、`tests/client.test.mjs`（用最小 window/ModuleLoader 与 mock React 加载 client.js，校验注册表项、settings persist 差异写、stats 渲染路径与 remote 调用）。
- 不使用真实 `rtk` 的集成测试默认用 stub runner；本机 `rtk 1.4.0` 的探测/改写/pipe/gain 已在开发时手工验证（`rtk --version`、`rtk rewrite -- 'git status'`、`rtk pipe -f git-status`、`rtk gain -f json -d`）。
- 仓库门禁：`pnpm test`、`pnpm pack:check`、`pnpm release:check`（0.0.0 未发布版为非严格警告）。
