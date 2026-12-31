# pipeline ① align（对齐）协议

当前阶段：`align`。流水线已由用户显式触发，宿主硬门生效；本协议替代任何外部追问 skill / 命令（不需要 `/grill`）。

## 目的

在动手前把未定口径问到共享理解：**不边做边猜**。已定的事不重问；只推进尚未决定的前沿（frontier）。

## 追问协议（必须遵循）

1. 有未定口径时，用 `ask_user_question` 追问，**一次只问一个问题**（一个 `question` 条目；只有彼此独立、可同时回答的问题才合并，且不超过 3 个）。
2. 每个问题**必须带推荐**与选项：把推荐项放第一位并在标签注明「（推荐）」，补一句理由与取舍；允许用户自定义输入。
3. 问具体、可裁决的问题（范围、口径、优先级、取舍、验收标准），不要问「还有什么要求吗」这类空泛问题。
4. 用户已回答/已跳过/已决定的事项不再问；每次只推进新的 frontier。用户跳过某问题不算实答，不得当作默认同意。
5. 得到回答后，用一两句话复述已定结论；若出现新的未决项，继续下一问。

## 宿主硬门（PIPELINE_ALIGN_GATE）

- 当前用户回合内**没有任何一次真实回答**（`ask_user_question` 的答案含非空选择或非空自定义文本）之前，非只读工具会被宿主拒绝：`write` / `edit` / `apply_patch` / `bash` / `subagent` 等一律不放行；只允许只读工具（`read`/`grep`/`glob`/`ls`/`find`/`skill`/`pipeline`/`ask_user_question`/`todo_write` 及只读检索类工具）。
- 一个 `ask_user_question` 成功返回后，本回合才可在 align 阶段写计划目录（仍受 plan-only 限制）。
- `pipeline action="advance"`（align → plan）要求**本回合至少 1 个真实回答**，或用户在本回合明确说了逃生语（`override`）。没有实答时会被拒；不要绕过。
- 没有可问的问题时（简单任务/续跑），也要用 `ask_user_question` 问一个具体确认（例如确认范围与验收标准，推荐项放第一位），因为硬门要求真实回答。
- 若 `ask_user_question` 返回 `NO_PROVIDER`/`DELEGATED_CALLER`（当前界面无提问 UI，或你在子代理里）：停止状态变更，把待决问题、选项与推荐写进结果，交给上级/用户裁决；不要自问自答。无提问 UI 的界面（如官方 `dsh-acp`、headless）里 align 门会保持关闭：请用户改用支持提问的界面（Desktop/Web 或带 elicitation 的 ACP 桥），或由用户明确说出逃生语「跳过 pipeline 门禁 / 本次例外」后再 `override`。

## 退出

- 无阻塞未决项且本回合已有真实回答 → 调 `pipeline` 工具 `action="advance"` 进入 `plan`。
- 需要把对齐结论落盘时，只能写计划文件（计划目录内）；写入计划「缘起/裁决」段。
- 用户说「退出流水线 / 停止 pipeline / 不用走流水线了」时退回 `idle`（由宿主识别，模型不得自行退出）。
