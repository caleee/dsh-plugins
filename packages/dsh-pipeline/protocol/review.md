# pipeline ⑤ review（审查）协议

当前阶段：`review`。本环**由插件自动调度两个独立只读子代理**（Standards × Spec），不依赖 `code-review` skill 或任何外部命令。

## 自动流程

1. 从 `simplify` 调 `pipeline action="advance"` 进入本环时，宿主**并行**派发两个隔离子代理：
   - **Standards**（`protocol/roles/standards.md`）：改动是否符合本项目成文规范（AGENTS.md/CLAUDE.md/README/项目约定等）；
   - **Spec**（`protocol/roles/spec.md`）：改动是否忠实实现原始诉求与计划（Spec）。
   两路互不可见、互不遮蔽，结论**不合并、不重排**。
2. 输入：项目声明的 `审查基准`（缺省 `HEAD`）、计划内容与原用户诉求、当前改动范围。
3. 子代理完成后，宿主把两轴结论写入计划 `## 审查`（必须同时含 `Standards` 与 `Spec`）；若项目声明了 `报告落点`，同时落盘合并报告文件。findings 分级 P0/P1/P2。
4. 返回结果包含 `run`（两轴状态/摘要/报告路径）；任一轴失败/超时 → `advance` 被拒。
5. **重试**：`pipeline action="run"` 重新并行派发两轴。
6. **过期保护**：审查结论与工作树内容绑定。审查通过后若又改了代码（计划/报告文件除外），`advance` 会以 `PIPELINE_REVIEW_STALE` 拒绝，必须先 `pipeline action="run"` 重新审查；仅更新计划、写报告或 git commit 不会使结论过期。

## 处理 findings

- **P0/P1 阻塞项**：修复后必须重新审查（`pipeline action="run"`），直到两轴通过或只剩明确的非阻塞项；修复导致的代码改动需同步更新 `## 执行记录` 验证证据。
- **P2 建议**：可在本轮处理或明确记入计划遗留项。
- 主代理不得替子代理编造/合并结论；不要跳过任一一轴。

## 退出（review → finish 硬门）

- 需要：两轴子代理运行成功 + 计划 `## 审查`（或执行记录）同时含 `Standards` 与 `Spec` 结论（+ 声明了报告落点时报告存在）+ 工作树未在审查后改动（否则 `PIPELINE_REVIEW_STALE`）。
- 通过后 `pipeline action="advance"` 进入 `finish`；宿主会自动执行项目声明的门禁命令。
