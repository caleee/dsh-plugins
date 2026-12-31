![DSH 工作流水线六环与自动子代理示意](preview.svg)


## 子代理报告校验与防跑飞（2026-12-31 加固）

- **报告校验**：`validateSubagentReport(role, text)`：Standards/Spec 报告必须包含角色标题（`## Standards 审查` / `## Spec 审查`）与 `- 结论:` 行；simplify 拒绝纯提醒确认文本。校验失败时该次 review 判 `REVIEW_RUN_FAILED`（不写报告、不写 `## 审查`、不置成功）。子代理 prompt 同时要求忽略与任务无关的系统提醒（如 brain-capture / brain inbox 提示），不要用确认文本替换最终报告。
- **重审上限**：`reviewMaxAttempts`（默认 3）；`runReview` 计算 attempt 超过上限时直接返回 `REVIEW_MAX_ATTEMPTS_EXCEEDED`，不派发子代理，提示用户裁决（把 findings 记入计划遗留并明确 override，或调高配置）。
- **中断恢复**：`activeRuns` 记录 `{ ring, at }`；超过超时预算（各 ring 超时最大值 + 60s）的残留守卫视为孤儿并允许重跑；`pipeline action="stop"/"start"` 清理 in-flight 守卫；`stop` 把仍为 `running` 的 simplify/review 记录标为 `failed`（`stopped by user`）。
- **配套**：`dsh-brain-capture` 跳过 `origin=subagent` 的子代理会话（不提醒、不写 marker），避免其 steer 提醒替换子代理的最终报告。
