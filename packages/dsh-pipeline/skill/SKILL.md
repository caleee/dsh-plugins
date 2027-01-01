---
name: pipeline
description: DSH 工作流水线（默认 idle，仅用户显式 /pipeline 或明说走流水线才启用）— 六环（对齐→计划→执行→简化→审查→收尾）全部内置：宿主硬门、按环协议、自动子代理调度与收尾校验；不依赖任何外部插件或 skill
user-invocable: true
---

# pipeline — DSH 六环内置工作流水线

把「对齐 → 计划 → 执行 → 简化 → 审查 → 收尾」编排成一条**有硬门禁、可中断、可从任意环节续跑**的工作流水线。本 skill 由 `@caleee/dsh-pipeline` 插件随包注册；六环协议、子代理、门禁与模板**全部内置**，无需安装其他插件，也无需加载 `grilling` / `tdd` / `code-review` / `commit-message` 等外部 skill。

> **一句话原则**：**判据随插件内置，取值来自项目声明，硬门由宿主执行。**

## 定位与边界

- **全内置**：align 追问硬门、plan 证据/审批、execute 验证证据、simplify 简化子代理、review 双轴审查子代理、finish 门禁与提交规范，均由 `@caleee/dsh-pipeline` 自己完成；**不调用** `/grill hard`、`/sonata-simplify`、`code-review`、`commit-message` 等外部命令/skill。
- **默认不介入**：`idle` 不拦截工具、不分诊；仅用户显式触发才进入六环。
- **零项目路径假设**：计划落点、报告落点、门禁命令、审查基准、红线、提交纪律由项目 `AGENTS.md` 的 `## 工作流水线` 声明（模板见 `TEMPLATE.md`，也可用 `pipeline action="template"` 取回）；未声明走最小默认（计划落点 `.agents/plans/`、无独立报告落点、门禁命令空、审查基准 `HEAD`）。
- **不越权**：推送/发布/破坏性操作按项目声明与红线走；发布须用户明确点名。

## 入口：显式触发（插件强制）

pipeline **默认不介入日常任务**：插件处于 `idle`，不重置、不分诊、不拦截工具、不要求任何流程动作；普通任务按常规方式直接做完。

**仅当用户消息显式触发**时才进入六环（判据：`lib.isTriggerUtterance`；判定前剥离注入块如 `<t3_code_instructions>`、`<system-reminder>`、`<user_request>`）：

- `/pipeline` 斜杠命令，位于**消息开头**：`/pipeline`、`/pipeline start`、`/pipeline <任务>`；或
- 明确口语（祈使）：「走流水线」「走 pipeline」「进入流水线」「启动流水线」「开始流水线」「跑流水线」等。

纯讨论、疑问句、否定句与非消息开头的 `/pipeline` **不触发**；**模型不得自行激活或退出**（`PIPELINE_NOT_USER_TRIGGERED` / `STOP_NOT_USER_AUTHORIZED`）。

触发后插件进入六环起点 `align`（触发语绑定当前回合）：

| 状态 | 含义 | 工具面 |
|---|---|---|
| `idle`（默认） | 未激活 | 全放行；不自动分诊 |
| `align` | 对齐（追问硬门） | 只读 allowlist；本轮无 `ask_user_question` 实答前禁止一切状态变更工具；实答后只读 + 写计划目录 |
| `plan` | 计划 | 只读 + 写计划目录（`bash`/`pwsh` 被拒） |
| `execute` → `finish` | 执行、简化、审查、收尾 | 工具放开；`advance` 按硬门校验；simplify/review 由宿主自动派发子代理 |
| `done` | 刚收尾 | 全放行；下一用户回合自动回 `idle` |

- **生命周期**：显式触发后跨用户回合保持到 `done`；`done` 后下一用户回合回 `idle`；用户说「退出流水线 / 停止 pipeline / 不用走流水线了 / 停止走流水线」→ 回 `idle`（新回合或同回合文本变化都生效）；模型不得自行退出。
- **续跑**：`pipeline action="start"` 带 `planPath`（按计划痕迹自动定位）或显式 `stage="<环>"`；换 `planPath` 重置审批与运行记录。
- **逃生阀**：仅当**用户**在本回合给出显式放行时 `pipeline action="override"` 才被接受：最近一条用户消息含逃生语（「跳过 pipeline 门禁」「本次例外」「override」「覆盖放行」「放行通过」「跳过审查」…；否定句/疑问句/讨论不算），或用户通过 `ask_user_question` 显式选择了覆盖放行选项；下一新用户回合自动清除，不重置 stage。模型不得自行 override。

## 六环

### ① align 对齐（内置追问硬门）

- **目的**：把未定口径问到共享理解，不边做边猜；不复述/重问已决项，只推进新前沿。
- **动作**：用 `ask_user_question` **一次一问**，问题带推荐（推荐选项放第一位并注明「（推荐）」）与取舍；允许自定义输入。
- **硬门（PIPELINE_ALIGN_GATE）**：当前用户回合内没有真实回答（非空选择或非空自定义文本）之前，非只读工具（`write`/`edit`/`apply_patch`/`bash`/`subagent` 等）被宿主拒绝；只有只读 allowlist 与 `ask_user_question` 可用。跳过、空答案、pending 都不计数。
- **退出**：`advance`（align → plan）要求**本轮实答 ≥1** 或用户 `override`。没有可问的问题时，也要问一个具体确认（推荐项放第一位）。
- **无人类可答**：`ask_user_question` 返回 `NO_PROVIDER`/`DELEGATED_CALLER` 时停止状态变更，把待决问题交回用户/上级；不要自问自答。

### ② plan 计划（取证 + 审批）

- **动作**（只允许只读工具 + 写计划目录）：
  1. 写计划文件到项目声明的计划落点，`## Context` 段每条证据必须是可解析的三类之一：`path.ext:line`、命令 + 退出码、URL。
  2. 写 `## 验证`：验证命令 + 基线（改前/改后预期）；纯文档写明「无需运行验证」及理由。
  3. 用 `pipeline action="start" planPath="<绝对路径>" stage="plan"` 绑定计划。
  4. **审批**（真实用户批准）：首选用户开 Plan mode → `exit_plan_mode` 提交计划 → Approve 后宿主记 `planApproved=true`；不可用时用 `ask_user_question` 审批兜底（选项含「（推荐）批准计划，开始执行」/「需要修改」），用户真实选批准后宿主记录。模型不得自行批准。
- **退出硬门**：`## Context` 可解析证据 + `## 验证` 非空 + 已批准（或用户 override）→ `advance` 进入 `execute`。

### ③ execute 执行（验证先行）

- **动作**：按计划范围修改；验证先行（内置，不依赖 `tdd` skill）：有测试 → red→green；无测试 → before/after 基线；纯文档 → 写明豁免理由。
- 把 `- 验证: <cmd> → before <…> / after <…>`（或退出码/PASS）追加进 `## 执行记录`。
- **退出硬门**：`## 执行记录` 含验证证据（或文档豁免）→ `advance` 进入 `simplify`（宿主自动派发简化子代理）。

### ④ simplify 简化（宿主自动派发子代理）

- **动作**：`advance` 进入本环时，宿主自动派发一个隔离的**简化子代理**（内置 `protocol/roles/simplify.md`）：功能逐位不变、范围收窄到计划声明/本次改动、先 report 再 apply、before/after 验证、不派生子代理。
- 子代理完成后宿主自动把结果写入 `## 简化`（含 `已简化 / simplify` 记录词）；失败/超时由 `advance` 拒绝。
- **重试**：`pipeline action="run"`。
- **退出硬门**：简化子代理运行成功 + 计划含简化记录 → `advance` 进入 `review`（宿主自动派发双轴子代理）。

### ⑤ review 审查（宿主自动派发双轴子代理）

- **动作**：`advance` 进入本环时，宿主**并行**派发两个独立只读子代理：**Standards**（项目成文规范）与 **Spec**（原始诉求/计划忠实度），互不可见、不合并、不重排；基准取项目声明 `审查基准`（缺省 `HEAD`）。
- 完成后宿主把两轴结论写入 `## 审查`（同时含 `Standards` 与 `Spec`）；项目声明了 `报告落点` 时同时落盘报告文件。findings 分 P0/P1/P2。
- **处理**：P0/P1 必须修复后 `pipeline action="run"` 重审（修复后工作树变化会自动开新一期，不再死在同一上限）；P2 不阻塞放行——记入计划遗留项或顺手处理即可，**不必为 P2 重开审查**。若 findings 可接受/仅剩 P2，直接 `advance`（或把 P2 记遗留）；用户明确 override 也可放行。
- **过期保护**：审查结论绑定工作树指纹；审查通过后若又改代码（计划/报告除外），`advance` 返回 `PIPELINE_REVIEW_STALE`，必须 `run` 重审；仅更新计划/报告或 commit 不会使结论过期。
- **退出硬门**：两轴子代理成功 + 双轴记录（+ 报告存在）→ `advance` 进入 `finish`（宿主自动运行门禁命令）。

### ⑥ finish 收尾（门禁命令 + 内置提交规范）

- **动作**：
  1. 从 `review` 进入时宿主自动运行项目声明的 `门禁命令` 并把结果追加到 `## 执行记录`；失败则阻止 `advance`，修复后 `pipeline action="run"` 重跑。
  2. 核对四项并**回填计划**：验证证据 / 简化记录 / 双轴审查 / 计划状态 `- **状态**：已完成`（先改状态、更新索引/进度/遗留项；被 git 跟踪的计划/报告随下一步一并精确提交，不要把回填留到提交之后）。
     - **过期保护**：门禁通过后再改代码（计划/报告除外），`advance` 会自动重跑门禁（或返回 `PIPELINE_FINISH_GATE_STALE`）；commit 本身不会使门禁结果过期（审查/门禁基准固定为解析后的 commit sha）。
  3. 按内置提交规范提交：**Type 英文 + 中文 subject**，≤50（硬上限 72），**禁 emoji**，一个逻辑一个 commit，body 写 why；用 `git commit --only <精确 pathspec>`（含被跟踪的计划/报告文件），**禁裸 `git add -A` / 裸 `git commit`**；推送/发布不自动做（发布须用户点名）。
  4. `pipeline action="advance"` → `done`。
- **退出硬门**：四项齐全 + 门禁结果绿（或用户 override）。

## `pipeline` 工具速查

| action | 作用 |
|---|---|
| `start {planPath?, stage?}` | 接入/续跑（`idle`/`done` 下须当前回合触发语，否则 `PIPELINE_NOT_USER_TRIGGERED`）；无 stage 时按计划痕迹 `detectStage`；换 `planPath` 重置审批与运行记录；落到指定环 |
| `advance` | 校验当前环硬门并进入**下一环**（越级被拒；跳环续跑用 `start`）；进入 simplify/review/finish 时自动派发对应子代理/门禁 |
| `run` | 重试/运行当前环的自动工作：simplify 子代理、review 双轴子代理、finish 门禁命令 |
| `status` | 当前状态、`detectedStage`、`next`、`guidance`、align 门计数、runs、finishGate |
| `template` | 返回项目声明模板文本（不改状态） |
| `override {reason}` | 用户显式逃生（校验最近用户原话或本回合 `ask_user_question` 覆盖选项，落痕；下一新回合清除） |
| `stop` | 活跃态下用户显式退出（校验最近用户原话，回 `idle`）；`idle`/`done` 幂等 |

## 常见失败

| 现象 | 处置 |
|---|---|
| `PIPELINE_NOT_USER_TRIGGERED` | `idle`/`done` 下无当前回合触发语；模型不得自行激活，等用户明说 `/pipeline` 或「走流水线」，或按普通任务处理 |
| `PIPELINE_ALIGN_GATE` | align 本轮无真实回答；先用 `ask_user_question` 追问（一次一问、带推荐），得到实答后再做状态变更 |
| `PIPELINE_PLAN_ONLY` | align/plan 阶段只允许只读与写计划目录；`bash`/非计划文件写入被拒；完成计划并获批后 advance |
| `PIPELINE_SIMPLIFY_RUN_REQUIRED` | 简化子代理未成功；`pipeline action="run"` 重试（或修复上次失败原因） |
| `PIPELINE_REVIEW_RUN_REQUIRED` / `PIPELINE_REVIEW_REPORT_MISSING` | 双轴子代理未成功/报告缺失；`pipeline action="run"` 重审 |
| `PIPELINE_REVIEW_STALE` | 审查通过后工作树又改了代码；处理/确认改动后 `pipeline action="run"` 重审，再 advance |
| `PIPELINE_FINISH_GATE_REQUIRED` | 收尾门禁未绿或未运行；修复后 `pipeline action="run"` 重跑门禁 |
| `PIPELINE_FINISH_GATE_STALE` | 门禁通过后工作树又改了代码；`pipeline action="run"` 重跑门禁（`advance` 通常会自动重跑） |
| `STOP_NOT_USER_AUTHORIZED` / `OVERRIDE_NOT_USER_AUTHORIZED` | 最近一条用户消息没有退出语/逃生语；只能由用户原话授权 |
| plan → execute 被拒（缺证据/验证/未批准） | 补 `## Context` 的 `file:line`/退出码/URL 与 `## 验证`；走 `exit_plan_mode` 或 `ask_user_question` 审批 |
| `advance` 在 idle/done 被拒 | 流水线未激活或已收尾；默认放行，无需 advance |

## 硬性禁止

- 模型自行激活流水线（无用户触发语时 `start` 或直接按六环做）或自行退出
- 跳过当前环硬门就做状态变更；伪造子代理结果/审查结论/验证记录
- 模型自行 `override` 或改写门禁判据
- 计划缺证据/验证就进入执行；无验证证据进入简化；无简化记录、无双轴审查就收尾
- align/plan 阶段用 `bash` 绕过只写计划目录的限制
- 调用外部 `/grill`、`/sonata-simplify`、`code-review` 等替代内置环节（本插件不需要它们）
- 把具体项目的落点/命令硬编码进本 skill（取值一律来自项目声明）
- 未经用户明确点名就 push / publish / 打 tag
