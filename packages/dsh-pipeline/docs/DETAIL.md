![DSH 工作流水线六环与自动子代理示意](preview.svg)


## 子代理报告校验与防跑飞（2026-12-31 加固）

- **报告校验**：`validateSubagentReport(role, text)`：Standards/Spec 报告须含本轴角色标题（`## Standards 审查` / `## Spec 审查`）且去掉标题后实质内容 ≥10 字符；有标题时可缺 `- 结论:` 行（格式遗漏不再作废整轮）；无标题时若带本轴标识（`Standards`/`Spec`）+ `- 结论:` 行 + 内容 ≥20 字符也接受；错轴报告、纯提醒确认文本、空内容仍拒。simplify 拒绝纯提醒确认文本。校验失败时该次 review 判 `REVIEW_RUN_FAILED`（不写报告、不写 `## 审查`、不置成功）。子代理 prompt 同时要求忽略与任务无关的系统提醒（如 brain-capture / brain inbox 提示），不要用确认文本替换最终报告。
- **重审上限**：`reviewMaxAttempts`（默认 3）约束**同一工作树状态**的重复审查。`nextReviewAttempt(prev, {maxAttempts, currentFingerprint})`：若 `prev.fingerprint` 与当前 `worktreeFingerprint(...)` 不同（agent 已按 findings 修改了非 `.agents`/计划/报告目录的改动文件）则开启新一期——`attempt=1, cycle=prev.cycle+1`；否则 `attempt=prev.attempt+1`，超过上限时 `runReview` 返回 `REVIEW_MAX_ATTEMPTS_EXCEEDED`（不派发子代理），reason 列出三条出路：未改工作树且上次审查有效→直接 `advance`；修复后工作树变化→`run` 自动新期；用户原话 override/覆盖放行/跳过 pipeline 门禁 或 提高 `reviewMaxAttempts`。失败分支也记录 `fingerprint`/`cycle`，成功分支写入 `cycle` 与 `fingerprint`。
- **escape/override**：`isOverrideUtterance(text)` 认可「跳过 pipeline 门禁 / 本次例外 / skip pipeline gate / pipeline override / override / 覆盖放行 / 放行通过 / 覆盖门禁 / 跳过审查、跳过收尾」等显式短语，但拒绝否定句（不要/别/…）、疑问句/讨论（`?`、为什么、怎么、是什么、吗…）与空串；`hasOverrideAnswer(value)` 解析 `ask_user_question` 的真实答案（选中项文本或自定义文本须为显式放行语），`tools/result` 钩子据此写入 `st.override={at,reason,via:'ask_user_question'}` 并记 `history` 事件 `override`；`decideAction` 的 `override` 动作在「最近用户原话是逃生语」或「本回合已有用户选项授权的 `st.override`」时通过（不接受模型无凭自授权），下一新回合清除。
- **中断恢复**：`activeRuns` 记录 `{ ring, at }`；超过超时预算（各 ring 超时最大值 + 60s）的残留守卫视为孤儿并允许重跑；`pipeline action="stop"/"start"` 清理 in-flight 守卫；`stop` 把仍为 `running` 的 simplify/review 记录标为 `failed`（`stopped by user`）。
- **配套**：`dsh-brain-capture` 跳过 `origin=subagent` 的子代理会话（不提醒、不写 marker），避免其 steer 提醒替换子代理的最终报告。
