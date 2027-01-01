# @caleee/dsh-feedback

DeepSeek Harness（DSH）的**反馈线索钩子插件**：当自研 agent 辅助（skill / DSH 插件 / CLI / MCP，当前覆盖 `caleee/skills` 与 `caleee/dsh-plugins`）在实际使用中出现缺陷、bug 或可优化需求时，提醒 agent 评估并把有价值的线索以 **GitHub Issue** 投递到对应仓库；处理线索时生成调查简报、二次确认清单与原始资料摘录。

- **自用型插件**：`package.json` 设 `"private": true`，**不进入插件市场索引**（市场里查不到）；版本、CHANGELOG、tag、GitHub Release、tarball、发版自动化与 `release-check` 校验与市场型插件同等待遇。
- **运行时依赖**：官方 peer 包 `@deepseek-ai/dsh-tools`（`defineTool`）与 `@deepseek-ai/dsh-llm`（`createUserMessage`）；按设计调用本机 `gh` CLI（需已登录；解压回退 `zstd`）、`git`（只读 `rev-parse --short HEAD`）、读取本机会话日志（`~/.dsh/sessions/`）与目标仓本机克隆的声明源（默认 `~/Documents/repository/{skills,dsh-plugins}`）。不加载外部 skills、不依赖第三方插件、不发 npm 包。
- **不调 LLM、不静默写入**：hook 内不做 LLM 判断；是否投递由 agent 按内置 skill 的价值分级判定；高/中价值自动创建 issue，低价值须用户确认；清单漂移须确认后才写入本地 override；插件不会自动关闭/评论 issue。

要求：DSH `>=0.4.0-rc.2 <0.5.0`；Node `^24.22.3 || >=26.13.1`；本机 `gh` 已登录（`gh auth status`）。

## 安装（GitHub 分发，不发 npm 包）

当前已发布 `0.1.1`（自用型，不进市场），从 GitHub tag 安装：

```sh
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-feedback@0.1.1&path:/packages/dsh-feedback"
# 或本地 link（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-feedback

# 移除
dsh plugin --profile <profile> remove @caleee/dsh-feedback
```

安装/切换后需**完全重启对应宿主进程**（dshp / ACP 宿主）再新建会话生效。核对：

```sh
dsh plugin --profile <profile> list
```

## 行为

### 钩子自动提醒（每会话一次）

| 事件 | 行为 |
|---|---|
| `tools/result` | 按 `monitors.json` 匹配受监控对象：`skill` 工具参数 `name`（`match.skill`；插件的 `match.runtimeSkills` 优先于同名 skill）、插件/独立工具名（`match.tools`）、MCP（`mcp__<server>__*` → `match.mcp`）、CLI 命令前缀/正则（`match.commands`）。记录证据（工具名、参数摘要、结果摘录、时间、sessionId、cwd）；每个监控对象最多保留 10 条、每会话累计最多 30 条；issue 元数据记录 session id、项目 cwd、时间、DSH 版本（取 DSH_APP_VERSION/DSH_CLIENT_VERSION，缺失显示未知），并检测失败信号（`isError`/`error`/非零退出码/`Traceback`/`Error:`/`FAIL`/`✖`/`command not found`/`ERR_*` 等；以及成功结果 JSON 正文里的结构化失败 `{ok:false,error:"…_FAILED/INVALID/EXCEEDED/TIMEOUT…"}`，如 pipeline 的 `REVIEW_MAX_ATTEMPTS_EXCEEDED`） |
| `agent/turn-stopping` | 若本会话有「受监控对象被使用且 flagged」的候选且未提醒 → 原子创建 marker 后通过 `agent.steer(createUserMessage(...))` 注入一条提醒（`source.kind = "dsh-feedback"`）；每 session 一次 |

### 监控清单（list）与漂移感知

- **基线清单**：`monitors.json`（随包版本化），初始注册 `caleee/skills` 全部 16 个 skill 与 `caleee/dsh-plugins` 全部插件（`dsh-pipeline`、`dsh-brain-capture`、`dsh-feedback` 自监控）；数据结构支持 `cli`/`mcp` 类型条目。
- **生效清单** = `monitors.json` 基线 − 本地 override 的 `removed` + override 的 `added` + 插件 config `monitors`（同 id 覆盖）。
- **漂移感知**：读取目标仓声明源（`caleee/skills` 的 `skills.json`、`caleee/dsh-plugins` 的 `packages/*/package.json`，只取带 `dsh.bundle.patch` 的包）与生效清单比对；新增/移除会在 `feedback_list` 的 `drift` 中显示，并在 `agent/turn-stopping` 提醒一次（marker `<session-id>.drift`）。单个 `package.json` 不可读/解析失败记入 `notes` 并 warn，该 repo 跳过 removed 判定（不误报移除）；removed 仅覆盖声明源可发现的 `skill`/`plugin` 条目，`cli`/`mcp` 条目不会被自动判定移除。
- **同步策略**：`feedback_sync { action: "check" }` 查看差异 → 展示给用户确认 → `feedback_sync { action: "apply", confirmed: true }` 写入本地 override（`$DSH_HOME/feedback/monitors.local.json`）；不静默改写基线，基线回写 `packages/dsh-feedback/monitors.json` 由维护者提交。

### 工具

| 工具 | 用途 |
|---|---|
| `feedback_list` | 列出生效清单与漂移（`repo?`、`kind?` 过滤） |
| `feedback_sync` | `check` 查漂移；`apply` + `confirmed: true` 写入本地 override |
| `feedback_submit` | 创建 GitHub Issue（`monitor`、`title`、`summary`、`value`、`valueReason?`、`evidence?`、`impact?`、`suggestion?`、`confirmed?`、`dryRun?`）；自动附带本会话捕获的证据、脱敏、查重（查重失败阻断创建） |
| `feedback_start` | 开始处理 issue：`gh issue view` 拉取 + 解析元数据/证据 + 按 session id 读取本机会话日志摘录 → **调查简报**（含二次确认清单、建议下一步）；`claim?` 认领 |
| `feedback_update` | 评论调查结论 / 关闭 / 重开 / 指派（`comment?`、`close?`、`reopen?`、`assign?`） |

### 价值分级与确认门

- **high**：受监控对象自身导致的可复现错误/失败/数据损坏/阻塞任务；用户明确报告缺陷；证据充分。
- **medium**：明确的可优化点/能力缺口/体验问题，有具体场景与证据，非一次性/主观偏好。
- **low**：不确定、缺证据、一次性问题、通用能力问题、个人偏好、已有重复 issue。

`feedback_submit` 规则：high/medium 自动创建；low 必须 `confirmed: true`（用户确认后）；`gh issue list --search` 命中相似 open issue 时不自动创建（`possible_duplicates`），可改为评论已有 issue 或用户确认后新建。`dryRun: true` 也会执行只读查重（仅不创建 issue）；查重失败（gh 失败或输出为空/非 JSON/非数组）时停止创建并返回 `duplicate_check_failed`（fail-closed）。证据完整性：**high 无任何证据**（入参/会话捕获）时阻断并返回 `insufficient_evidence`（补证据或用户确认 `confirmed: true` 后重试）；**medium 无证据**时允许创建但返回 `evidenceWarning: "insufficient_evidence_for_medium"`。

### 处理线索（二次确认 + 资料整理）

`feedback_start` 返回：issue 元数据、issue 正文的问题描述/影响/建议/已有评论、投递时价值评估、投递证据、本机会话日志摘录（已脱敏/截断）、目标仓版本与 commit、**二次确认清单**（是否仍可复现 / 已修复 / 重复 / 归因确属受监控对象 / 价值仍成立）、建议下一步。agent 按清单深入调查后用 `feedback_update` 记录结论，再决定进入目标仓计划/直接修复/关闭。

## 配置

默认无需配置（默认路径见下）。可在 profile 的 patch 层给 `dsh-feedback` 行加 `config` 覆盖（安装/切换仍走 `dsh plugin` CLI，不手改 profile）：

| 配置项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `repos` | — | `caleee/skills` → `~/Documents/repository/skills`；`caleee/dsh-plugins` → `~/Documents/repository/dsh-plugins` | 目标仓本地克隆与声明源（`skills.json` / `packages`）；可覆盖或追加 |
| `stateDir` | `DSH_HOME` | `~/.dsh/feedback` | 本地 override 文件 `monitors.local.json` 所在目录 |
| `sessionRoot` | `DSH_HOME`（缺省 `~/.dsh`） | `$DSH_HOME/sessions`（缺省 `~/.dsh/sessions`） | 会话日志根目录（`feedback_start` 读取） |
| `ghBin` | — | `gh` | gh 可执行文件（需已登录） |
| `monitors` | — | `[]` | 追加/覆盖清单条目（同 id 覆盖基线） |
| `cacheDir` | `XDG_CACHE_HOME` | `~/.cache` | 提醒 marker 目录 `<cacheDir>/dsh-feedback/` |
| `maxAgeMs` | — | 7 天 | 旧 marker 清理阈值 |
| `maxEvidenceBytes` | — | `2048` | 单条证据片段上限（脱敏后截断） |
| `ghRunner` | — | — | 仅供测试注入的 `(args) => { ok, stdout, error }`；正常运行不配置 |

示例配置（仅示例；只覆盖 `path` 时保留该仓默认声明源 `skills.json` / `packages`）：

```yaml
- id: dsh-feedback
  config:
    repos:
      caleee/skills:
        path: /path/to/skills
```

## 已知限制

- `gh issue list --search` 查重是关键词启发式，不保证完全覆盖；`possible_duplicates` 时由 agent/用户判断是否改用评论已有 issue；查重失败 fail-closed（不创建，返回 `duplicate_check_failed`）。
- 会话日志只在本机：换机或日志被清理后 `feedback_start` 的会话摘录会缺失（仍返回 issue 正文证据与提示）。
- DSH 版本取自宿主环境变量 `DSH_APP_VERSION`/`DSH_CLIENT_VERSION`，缺失时显示「未知」；证据每监控对象 10 条、每会话累计 30 条。
- issue 的结构化解析依赖 `<!-- dsh-feedback:meta -->` 注释与 `## 原始证据` JSON 代码块；手工大改正文可能解析失败（仍会返回 issue 内容与提示）。
- 脱敏是正则式的（私钥块、Bearer/Basic、`token/password/secret/api_key=...`、`sk-*`/`ghp_*`/`github_pat_*` 等）；不保证覆盖所有敏感形态，正文由 agent 撰写时请自觉脱敏。
- 大 JSON 证据结果在进入证据前做结构压缩（数组折叠为 `[N items]`、长字符串截断到 120 字符、深层对象折叠为 `{…}`），以降低 issue/简报噪音；非 JSON 结果仍按 `maxEvidenceBytes` 截断。
- 插件不自动发送 LLM 请求，也不自动关闭/评论 issue；高/中价值「自动投」由 agent 评估 + 工具调用完成，低价值须用户确认。
- `monitors.json` 的本地 override 只影响本机；跨机/跨仓基线更新需修改并提交 `packages/dsh-feedback/monitors.json`。override 损坏或结构不合法时 warn 一次并回退基线（不丢文件、不阻断）。
- 受监控 skill 同名冲突（如 `pipeline` 既是 skills 仓条目又是 dsh-pipeline 的 runtime skill）按 `runtimeSkills` 优先归属插件。

## 测试

```sh
pnpm --filter @caleee/dsh-feedback test
```

- `tests/lib.test.mjs`：清单匹配（skill/runtime skill/plugin tool/MCP/CLI）、失败信号、脱敏/截断、issue 标题/正文渲染与解析、价值确认门、漂移 diff/override、调查简报、会话日志解析。
- `tests/plugin.test.mjs`：mock ctx + fake gh + 临时 session 日志 fixture，覆盖钩子提醒/节流/回滚、5 个工具、漂移提醒、同步确认门、调查简报与认领/评论/关闭。

## 版本与发布（自用型）

本包遵循本仓统一的 SemVer / CHANGELOG / tag / GitHub Release 流程，唯一区别是 **`private: true` 不写 `market/index.json`**。当前已发布 `0.1.1`，后续版本按 `docs/RELEASING.md` 与 `dsh-plugin-release` skill 执行（须用户明确点名才 push/tag/Release）。详见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## License

[Apache-2.0](LICENSE)
