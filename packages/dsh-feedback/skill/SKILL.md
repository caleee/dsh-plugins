---
name: dsh-feedback
description: 自研 agent 辅助（skill / DSH 插件 / CLI / MCP）的反馈线索流程：评估投递价值并提交 GitHub Issue、处理线索时的二次确认与资料整理、维护受监控清单。
---

# dsh-feedback — 自研 agent 辅助的反馈线索

当你在会话中实际使用了受监控的自研 skill / DSH 插件 / CLI / MCP，并发现**缺陷、bug 或可优化需求**时，用本流程把线索投递到对应仓库的 GitHub Issue；处理已有反馈 issue 时，用本流程做二次确认与资料整理。

受监控对象与目标仓库由 `feedback_list` 给出（`skill:*` → `caleee/skills`；`plugin:*` → `caleee/dsh-plugins`）。插件会在回合结束时对「受监控对象被使用 + 出现异常/失败信号」提醒一次；也可以随时主动投递。

## 1. 价值分级（投递前必须先判断）

- **high**：受监控对象自身导致的可复现错误/失败/数据损坏/阻塞任务；用户明确报告缺陷；证据充分（报错、命令、版本、复现步骤）。
- **medium**：明确的可优化点 / 能力缺口 / 体验问题，有具体场景与证据，不是一次性的、不是主观偏好。
- **low**：不确定、缺证据、一次性问题、通用能力问题（不归因于受监控对象）、个人偏好、已存在重复 issue。

投递门禁（由 `feedback_submit` 强制执行）：

- **high / medium**：评估成立后自动创建 issue（无需等用户）。
- **low**：必须先向用户展示草稿并获确认，再以 `confirmed: true` 提交。
- 工具会先搜索同仓库 open issue：**命中相似 issue 时不会自动新建**（`possible_duplicates`）；先看是否给已有 issue 补评论（`feedback_update`），或由用户确认后 `confirmed: true` 新建。查重失败会阻断创建（`duplicate_check_failed`），稍后重试。
- **证据完整性**（插件规则辅助）：**high 必须至少有一条证据**（入参或会话捕获）；没有证据会被阻断（`insufficient_evidence`），补证据或用户确认（`confirmed: true`）后重试；**medium 无证据**可创建但返回 `evidenceWarning`，请尽量补证。

## 2. 投递流程

1. `feedback_list` → 找到对应 `monitor` id（如 `plugin:dsh-pipeline`、`skill:http-probe`）。找不到说明不是受监控对象，不要硬投。
2. 对照上节判级，写出标题、问题描述（含具体上下文）、影响、建议、价值理由。可先 `feedback_submit { dryRun: true }` 看草稿/查重/门禁结果。
3. `feedback_submit` → 创建 issue（`--repo <目标仓>`，工具自动附带本会话捕获的证据、脱敏并渲染正文）。返回 issue URL。查重失败会阻断创建（`duplicate_check_failed`），稍后重试；`dryRun: true` 也会查重。
4. **不要把密钥/凭据写进 issue**；工具会自动脱敏/截断证据，但正文由你撰写，仍需自觉脱敏。

## 3. 处理线索（二次确认 + 资料整理）

开始处理某个反馈 issue 时：

1. `feedback_start { issue }`（可按需 `claim: true` 认领）→ 插件拉取 issue、解析元数据/证据，并按 session id 读取本机会话日志摘录，返回**调查简报 + 二次确认清单**（含 issue 正文的问题描述/影响/建议/已有评论、原始证据、会话日志摘录与目标仓版本/commit）。
2. 按清单深入调查（对照目标仓当前代码/版本/最近提交/相似 issue/PR）：
   - 问题是否仍可复现？
   - 是否已被修复？
   - 是否重复？
   - 归因是否确属受监控对象？
   - 价值是否仍成立（high/medium/low）？
3. 复核结论用 `feedback_update` 评论到 issue；确认值得做 → 在目标仓进入计划流程（plan-persist / pipeline）或直接修复；确认无价值/重复/已修复 → 评论理由后 `close: true`。
4. 插件不会自动改代码、不会自动评论/关闭 issue；一切结论由你复核后经工具执行。

## 4. 监控清单与漂移

- 基线清单在 `packages/dsh-feedback/monitors.json`（随包版本化）；生效清单 = 基线 + 本地 override（`$DSH_HOME/feedback/monitors.local.json`）+ config `monitors`。
- 当 `caleee/skills` 的 `skills.json` 或 `caleee/dsh-plugins` 的 `packages/*` 新增/移除条目时，插件会感知（`feedback_list` 的 drift / 回合结束提醒）。单个 `package.json` 损坏只记 notes、不误报移除；`cli`/`mcp` 条目不会被自动判定移除。
- 处理漂移：`feedback_sync { action: "check" }` 查看差异 → **向用户展示差异并获确认** → `feedback_sync { action: "apply", confirmed: true }` 写入本地 override；如需更新基线，把差异回写 `packages/dsh-feedback/monitors.json` 并提交。
- 不要静默改写基线；`apply` 只写本地 override。

## 5. 工具速查

| 工具 | 用途 |
|---|---|
| `feedback_list` | 列出生效清单与漂移（`repo?`、`kind?` 过滤） |
| `feedback_sync` | `check` 查漂移；`apply` + `confirmed: true` 写入本地 override |
| `feedback_submit` | 创建 issue（`monitor`、`title`、`summary`、`value`、`valueReason?`、`evidence?`、`impact?`、`suggestion?`、`confirmed?`、`dryRun?`） |
| `feedback_start` | 开始处理：拉取 issue + 会话日志摘录 → 调查简报与二次确认清单（`claim?`、`limit?`） |
| `feedback_update` | 评论 / 关闭 / 重开 / 指派（`comment?`、`close?`、`reopen?`、`assign?`） |

所有 GitHub 操作由插件内部调用本机 `gh` CLI 完成（需已登录）；证据只在本地读取，脱敏后写入。
