# @caleee/dsh-feedback — 详情

> 自用型插件（`private: true`）：不进入 `market/index.json`，插件市场查不到；其余版本、CHANGELOG、tag、GitHub Release、tarball 与校验待遇与市场型插件一致。

`@caleee/dsh-feedback` 把「自研 agent 辅助在使用中暴露的缺陷/优化需求」回流到对应仓库：钩子监听受监控对象的使用与失败信号并提醒 agent 评估；`feedback_submit` 以 GitHub Issue 投递（本机 `gh` CLI）；`feedback_start` 在处理线索时生成调查简报与二次确认清单；`feedback_sync` 感知并处理目标仓新增/移除条目。

## 为什么需要它

自研 skill、DSH 插件、CLI、MCP 只有在多个项目的真实使用中持续收到反馈才能成长；但没有中间桥梁时，发现的问题停留在会话里，处理线索时也缺少原始上下文。本插件做三件事：

1. **捕获与提醒**：轻量钩子记录受监控对象的使用与失败信号，回合结束提醒一次，不打断工作、不调 LLM。
2. **评估与投递**：agent 按内置 `dsh-feedback` skill 的价值分级判断，`feedback_submit` 负责查重、确认门、脱敏、模板化正文与创建 issue。
3. **复核与资料整理**：`feedback_start` 汇聚 issue 证据与本机会话日志摘录，给出二次确认清单，帮助处理者在进入计划/修复前再次确认价值与归因。

## 数据流

```
tools/result ──matchMonitor──▶ session hits ──▶ agent/turn-stopping ──▶ steer（每会话一次）
                                   │
                                   └─ evidence（脱敏/截断）──▶ feedback_submit ──▶ gh issue create
                                                                       │
目标仓声明源（skills.json / packages/*）──▶ drift ──▶ feedback_sync ──▶ 本地 override
                                                                       │
issue（meta 注释 + 证据 JSON）──▶ feedback_start ──▶ 会话日志摘录 ──▶ 调查简报 + 二次确认清单
                                                                    └─▶ feedback_update（评论/关闭/认领）
```

## 钩子行为

### `tools/result`

- **匹配**（`matchMonitor`，按清单顺序首次命中）：
  - `skill` 工具：`arguments.name` 先匹配各条目的 `match.runtimeSkills`（插件注册的 runtime skill 优先），再匹配 `match.skill`（skills 仓条目）。
  - 普通工具：`match.tools` 精确匹配工具名（如 `pipeline`、`feedback_list`）。
  - MCP：工具名 `mcp__<server>__<tool>` → `match.mcp`（字符串或数组）。
  - CLI：`bash`/`pwsh` 等工具的 `command`/`cmd` 参数 → `match.commands`（字符串前缀，或 `re:<regex>` 正则）。
- 命中后记录到该 session 的内存状态（`WeakMap<session, …>`，随 session 回收）：候选 `{ monitor, tool, evidence[], flagged, signals[] }`。
- 每次命中的证据：`{ at, monitorId, tool, args, result, flagged, signals, sessionId?, cwd? }`（`evidenceFromExec` 从 session 传入 sessionId 与 cwd）；`args` 由关键字段摘要（command/code/file_path/path/pattern/name/url/query 等）组成，`result` 取结果文本块；较大 JSON 结果进入证据前做结构摘要（数组折叠为 `[N items]`、长字符串截断到 120 字符、深层对象折叠；受 `maxEvidenceBytes` 上限约束；非 JSON 仍按原文截断）。每个监控对象最多保留 10 条，每会话累计最多 30 条（`trimSessionEvidence` 纯函数在 `lib.js`，超出按 `at` 淘汰最早证据）。
- **失败信号**：`result.isError === true`、`result.error !== undefined`，或结果文本命中 `ERROR_HINT_PATTERNS`（Python traceback、行首 `Error:`/`ValueError:` 等、`✖`、`FAIL`、非零 `exit code`、`command not found`、`ENOENT/EACCES/ERR_*`）；另解析结构化 JSON 结果（结果对象本身或 `content` 文本 JSON）：`ok === false` 且错误码含 `FAIL/FAILED/FAILURE/EXCEEDED/INVALID/TIMEOUT/UNAVAILABLE/CRASH/ERROR` 时记 `structured-error:<code>`（如 pipeline 的 `REVIEW_RUN_FAILED`、`REVIEW_MAX_ATTEMPTS_EXCEEDED`），无错误码记 `structured-not-ok`；常规门禁拒绝（`PIPELINE_ALIGN_GATE`、`PIPELINE_REVIEW_RUN_REQUIRED` 等）不误报。
- 证据脱敏（私钥块、`Bearer`/`Basic`、`token/password/secret/api_key/...=...`、`sk-*`/`ghp_*`/`github_pat_*`）并按 `maxEvidenceBytes` 截断；每个候选最多保留最近 10 条。
- 只匹配实际工具调用参数与结果，不扫描用户/助手聊天正文。

### `agent/turn-stopping`

- **失败提醒**：会话内存在 `flagged` 候选且未提醒 → 清理过期 marker → 以 `wx` 原子创建 `<cacheDir>/dsh-feedback/<session-id>` → `agent.steer(createUserMessage({ content:[{type:'text',text:reminderText(...)}], source:{kind:'dsh-feedback'} }))`；`steer` 失败回滚 marker，下一回合可重试；`EEXIST` 视为已提醒；每 session 一次。
- **漂移提醒**：`computeDrift()` 有新增/移除且未提醒 → 同样创建 `<session-id>.drift` marker 并 steer 一条 `driftReminderText(...)`（独立节流，每 session 一次）。
- marker 写失败（非 `EEXIST`）时 warn 并仍尝试 steer 一次（与 brain-capture 一致）；steer 失败时仅回滚已创建的 marker，下一回合可重试。
- marker 文件名经 `markerFileName` 安全编码（仅 `[A-Za-z0-9_-]` 保持原名，其余 `encodeURIComponent` 并转义 `.`，防路径穿越）；每次进程首次写 marker 前清理超过 `maxAgeMs`（默认 7 天）的旧 marker。
- 所有异常只 `ctx.logger.warn("dsh-feedback: ...")`，不向会话抛出。

## 监控清单 `monitors.json`

```json
{
  "version": 1,
  "repos": {
    "caleee/skills": { "path": "~/Documents/repository/skills", "source": "skills.json" },
    "caleee/dsh-plugins": { "path": "~/Documents/repository/dsh-plugins", "source": "packages" }
  },
  "monitors": [
    { "id": "skill:http-probe", "kind": "skill", "name": "http-probe", "repo": "caleee/skills", "match": { "skill": "http-probe" } },
    { "id": "plugin:dsh-pipeline", "kind": "plugin", "name": "@caleee/dsh-pipeline", "repo": "caleee/dsh-plugins", "match": { "tools": ["pipeline"], "runtimeSkills": ["pipeline"] } }
  ]
}
```

- 初始注册：`caleee/skills` 全部 16 个 skill（来自其派生清单 `skills.json`）+ `caleee/dsh-plugins` 全部带 `dsh.bundle.patch` 的插件（含自监控；完整清单以 `packages/dsh-feedback/monitors.json` 为准，随插件新增同步登记）。
- 条目字段：`id`（`skill:<name>` / `plugin:<dir>` / 预留 `cli:`、`mcp:`）、`kind`、`name`、`repo`、`match`（`skill`、`runtimeSkills`、`tools`、`mcp`、`commands`）；可选 `path`/`version`。
- **生效清单** = 基线 − `override.removed` + `override.added` + config `monitors`（同 id 后者覆盖前者，见 `mergeMonitors`）。`repos` 配置按仓合并：`{ ...默认/基线, ...config }`，只给 `path` 时保留默认 `source`；缺失/未知 `source` 记 `notes` 并 warn，不静默跳过。
- **漂移发现**：`caleee/skills` 读 `skills.json` 的 `skills[]`（`name`/`version`/`path`）；`caleee/dsh-plugins` 扫描 `packages/*/package.json`，只保留带 `dsh.bundle.patch` 的包（与发布脚本 `listPlugins` 规则一致）。只有声明源读取成功的仓库参与 removed 判断；源不可读时在 `notes` 中说明，不误报 removed。单个 `package.json` 不可读/解析失败记入 `notes` 并 warn，该 repo 跳过 removed 判定。removed 仅覆盖声明源可发现的 `skill`/`plugin`（或未标 kind）条目，`cli`/`mcp` 条目由 config/override 维护、不会被自动移除。
- **同步**：`feedback_sync` 的 `apply` 需要 `confirmed: true`，把差异合并进 `$DSH_HOME/feedback/monitors.local.json`（`{ version: 1, added: [...], removed: [ids] }`），**不修改**包内 `monitors.json`；基线更新由维护者把同一差异回写 `packages/dsh-feedback/monitors.json` 并提交。`loadOverride` 校验结构（`added` 为带 `id` 的对象数组、`removed` 为字符串数组）；损坏或结构不合法时 warn 一次并回退基线。

## 工具

所有工具通过 `ctx.inject(['tools'])` + `defineTool` 注册，返回 JSON 字符串；`gh` 在 `execFileSync(ghBin, args)` 中调用（`ghRunner` 仅供测试注入）。

### `feedback_list`

参数：`repo?`、`kind?`。返回 `{ ok, monitors, drift: { added:[{id,name,repo}], removed:[{id,name,repo}] }, notes }`。

### `feedback_sync`

参数：`action: "check" | "apply"`、`confirmed?: boolean`。

- `check`：返回 `drift` 与 `needsConfirmation`。
- `apply` 未带 `confirmed: true`：`{ ok:false, blocked:true, reason:"needs_confirmation", drift }`，不写文件。
- `apply` + `confirmed: true`：写本地 override；返回 `applied`、`overridePath`、`override` 与回写基线提示。

### `feedback_submit`

参数：`monitor`（必填）、`title`、`summary`、`value`（`high|medium|low`）、`valueReason?`、`evidence?`（文本）、`impact?`、`suggestion?`、`confirmed?`、`dryRun?`。

1. 校验 monitor、标题/描述、value。
2. 证据 = 入参证据（字符串，或 JSON 数组字符串）+ 本会话该 monitor 捕获的证据（最多 10 条，脱敏/截断）。
3. 无论是否 `dryRun`，都执行只读 `gh issue list --repo <repo> --state open --limit 10 --search "<monitor.name + title>" --json number,title,url,state` 查重；查重失败（gh 非零退出，或 stdout 为空/非 JSON/非数组）时 warn 并在正式提交时阻断创建（`duplicate_check_failed`，fail-closed）。
4. `submissionGate`：`low` 需 `confirmed: true`；`duplicates.length > 0` 需 `confirmed: true`；`high` 无任何证据需 `confirmed: true`（否则 `insufficient_evidence`）；`medium` 无证据允许但结果带 `evidenceWarning: "insufficient_evidence_for_medium"`。查重失败优先于门禁返回 `duplicate_check_failed`。
5. 渲染标题 `[feedback:<monitor id>] <title>`（≤256 字符）与正文（`<!-- dsh-feedback:meta {JSON} -->` + 目标 + 价值评估 + 问题描述 + 影响 + 建议 + `## 来源`（项目/会话/时间/DSH 版本（取 `DSH_APP_VERSION`/`DSH_CLIENT_VERSION`，缺失显示未知）/Node）+ `## 原始证据（已脱敏/截断）` 的 ```json 代码块）。
6. 未通过门禁：返回 `{ ok:false, blocked:true, reason, title, body, evidence, duplicates }`（`needs_user_confirmation` / `possible_duplicates`），不创建 issue。
7. 通过：`gh issue create --repo <repo> --title ... --body ...`；从 stdout 解析 `url` 与 `number` 返回。

### `feedback_start`

参数：`issue`（URL / `owner/repo#number` / 纯数字 + `repo`）、`repo?`、`claim?`、`limit?`。

1. `gh issue view <number> --repo <repo> --json number,title,body,url,state,labels,comments,author,createdAt`。
2. `parseIssueBody` 取 meta 与证据；按 meta.monitor 匹配生效清单条目；按 meta.session 读取本机会话日志。
3. `claim: true` 时 `gh issue edit <number> --repo <repo> --add-assignee @me`。
4. 返回 `{ ok, issue, monitor, parsed:{meta,evidenceCount,sections}, session:{id,found,entries,reason}, claimed, claimError?, brief }`。

`brief`（`renderInvestigationBrief`）包含：issue 元数据、问题描述/影响/建议、已有评论、投递价值、目标与本地路径（版本/commit）、来源会话、**二次确认清单**（仍可复现 / 已被修复 / 重复 / 归因 / 价值仍成立 / 已记录结论）、投递证据、本机会话日志摘录、建议下一步与免责说明。

### `feedback_update`

参数：`issue`、`repo?`、`comment?`、`close?`、`reopen?`、`assign?`。分别执行 `gh issue comment` / `gh issue close` / `gh issue reopen` / `gh issue edit --add-assignee`；返回每一步结果。

## 会话日志读取与隐私

- 仅 `feedback_start` 读取，定位：`<sessionRoot>/*/<session-id>/session.v4.jsonl.zstd`（目录名等于 session header 的 id：当前 DSH 为纯 UUID、旧会话为 `session-<uuid>`；查找同时兼容 `<id>` 与 `session-<id>` 两种形式；session id 只允许 `[A-Za-z0-9_-]+`）；解压优先 `node:zlib` 的 `zstdDecompressSync`，失败回退本机 `zstd -dc` 子进程。
- 解析 JSONL：只取 `type=tool/call`（`data.name`/`data.arguments`）与 `type=tool/result`（`data.message.toolCallId` 关联调用、`data.message.content[].text` 取结果、`data.message.isError` 与 `data.error` 判失败；兼容 `data.toolCallId`），按与钩子相同的 `matchMonitor` 规则过滤受监控对象；`arguments` 是 JSON 字符串；结果按 `detectFailure` 标记。
- 仅本地读取；摘录在进入回复/issue 前经 `redactText` 脱敏与 `clipText` 截断；不整段上传会话，不读取聊天正文。
- 会话 id 不合法、目录不可读、文件缺失、解压失败都会给出 `reason`，调查简报仍生成（注明未找到摘录）。

## 配置

| 配置项 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `repos` | — | `DEFAULT_REPOS`（`~/Documents/repository/skills`、`~/Documents/repository/dsh-plugins`） | 按仓合并覆盖 `{ path, source }`：只覆盖给出的字段并保留默认/基线 `source`；未知/缺失 source 记 `notes` 并 warn |
| `stateDir` | `DSH_HOME`（默认 `~/.dsh`） | `~/.dsh/feedback` | 本地 override 目录（`monitors.local.json`） |
| `sessionRoot` | `DSH_HOME`（缺省 `~/.dsh`） | `$DSH_HOME/sessions`（缺省 `~/.dsh/sessions`） | 会话日志根目录 |
| `ghBin` | — | `gh` | gh 可执行文件 |
| `monitors` | — | `[]` | 追加/覆盖清单条目 |
| `cacheDir` | `XDG_CACHE_HOME` | `~/.cache` | marker 父目录（实际 `dsh-feedback/`） |
| `maxAgeMs` | — | 7 天 | 旧 marker 清理阈值 |
| `maxEvidenceBytes` | — | `2048` | 单条证据截断上限 |
| `ghRunner` | — | — | 仅测试注入的 gh 执行器 |

## 内置 runtime skill 与依赖边界

- `skill/SKILL.md` 通过 `ctx.inject(['skills'])` 注册为 runtime skill `dsh-feedback`（`source: 'runtime'`，`modelInvocable` 与 `userInvocable` 均为 true）。
- 运行时只依赖官方 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/dsh-llm`（peer，`devDependencies` 钉 `0.4.0-rc.2`）；按自用型设计调用本机 `gh`（可能回退 `zstd`）、`git`（只读 `rev-parse --short HEAD`，失败 warn）、读取本机会话日志与目标仓本机克隆的声明源（默认 `~/Documents/repository/{skills,dsh-plugins}`）；不加载外部 skills、不依赖第三方插件、不联网调用 LLM。

## 兼容性与限制

- DSH `>=0.4.0-rc.2 <0.5.0`；Node `^24.22.3 || >=26.13.1`。
- `gh` 未登录/网络失败时工具返回 `gh_failed` 与 stderr 摘要；不抛出到会话。
- 查重为 `gh issue list --search` 关键词启发式，查重失败 fail-closed（不创建，返回 `duplicate_check_failed`）；issue 结构解析依赖 meta 注释与证据 JSON 块。
- 同一会话每类提醒最多一次（异常/漂移各自独立 marker）；长会话后续新候选不会再次提醒（会话级语义）。如果需要再次触发，可主动调用工具投递。
- 会话日志摘录只在本机可用；换机/清理后缺失。
- 脱敏为正则式（含 JSON 引号键、下划线复合环境变量、对象嵌套字符串字段），不保证覆盖所有敏感形态；issue 公开仓库可见，正文撰写时仍需自觉脱敏。

## 安装与升级

```sh
# 当前已发布（0.1.1）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-feedback@0.1.1&path:/packages/dsh-feedback"

# 或本地 link（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-feedback

dsh plugin --profile <profile> remove @caleee/dsh-feedback
```

Git 安装是快照式，升级/回滚改 ref 后重装并重启宿主；自用型不发布 npm、不进市场。安装/切换后需完全退出并重启对应宿主进程。

## 测试

```sh
pnpm --filter @caleee/dsh-feedback test
```

覆盖：清单匹配（skill/runtime skill/plugin tool/MCP/CLI）、失败信号、脱敏/截断、issue 渲染/解析、价值确认门、查重门、证据自动附带、漂移 diff/override、调查简报、会话日志解析；插件级 mock ctx + fake gh：注册、钩子提醒/节流/回滚、5 个工具、漂移提醒与同步确认门。
