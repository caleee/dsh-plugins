# @caleee/dsh-pipeline

DeepSeek Harness（DSH）的**六环内置工作流水线**插件：`align → plan → execute → simplify → review → finish`。

- **默认 `idle` 不介入**：普通任务不拦工具、不分诊；只有用户显式触发才进入六环。
- **六环全部内置**：追问硬门、计划证据/审批、验证证据、**自动简化子代理**、**自动双轴审查子代理**、收尾门禁与提交规范，都由插件自己完成。
- **零外部依赖**：只需要 DSH 官方运行时（`tools` / `skills` / `systemPrompt` / `subagents` / `sessionProjections` 等）与 peer `@deepseek-ai/dsh-tools`；不依赖 `/grill`、`/sonata-simplify`、`code-review`、`commit-message` 等第三方插件/skill，也不调用 human slash 命令。

要求：DSH `>=0.4.0-rc.2 <0.5.0`；Node `^24.22.3 || >=26.13.1`。

## 安装（GitHub 分发，不发 npm 包）

```sh
# 从 GitHub（推荐：固定 release tag；最新见 Releases）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-pipeline@0.2.1&path:/packages/dsh-pipeline"
# 或固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-pipeline"

# 或跟踪 main（不固定版本）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-pipeline"

# 本地检出（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-pipeline

# 移除
dsh plugin --profile <profile> remove @caleee/dsh-pipeline
```

安装后在对应 profile 新建会话（禁用 HMR 的 profile 如 `acp-enhanced` 需重启宿主进程）生效。`github:caleee/dsh-plugins` 是 monorepo 根包，Git 安装必须带 `path:/packages/dsh-pipeline`。**只通过 GitHub 分发，不发布 npm 包**；GitHub 安装是快照，升级/回滚需改 ref 后重装。核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config | grep -n dsh-pipeline
```

## 触发（显式，模型不得自行激活/退出）

只有**用户消息**满足以下之一才进入流水线（判定前剥离 `<system-reminder>` 等注入块）：

- 消息**开头**的 `/pipeline`：`/pipeline`、`/pipeline start`、`/pipeline <任务>`（可接空格/冒号/逗号）；
- 明确祈使口语：`走流水线`、`走 pipeline`、`进入流水线`、`启动流水线`、`开始流水线`、`跑流水线` 等。

纯讨论、疑问句、否定句、非消息开头的 `/pipeline` **不触发**；`idle` 下模型调 `pipeline action="start"` 会被拒（`PIPELINE_NOT_USER_TRIGGERED`）。触发后进入 `align`，状态跨回合保持到 `done`；`done` 后下一用户回合自动回 `idle`。用户说「退出流水线 / 停止 pipeline / 不用走流水线了 / 停止走流水线」立即回 `idle`。逃生阀由**用户**触发：用户原话含显式逃生语（「跳过 pipeline 门禁」「本次例外」「override」「覆盖放行」「放行通过」「跳过审查/收尾」…；否定句/疑问句/讨论不算），或用户在 `ask_user_question` 里显式选择覆盖放行选项，然后模型调 `pipeline action="override"`；下一新回合自动清除、不重置 stage。

## 六环自动行为

| 环 | 宿主做什么 | 硬门（`advance` 校验） |
|---|---|---|
| ① `align` | 注入追问协议（一次一问、带推荐与选项、只推进新 frontier）；本轮无实答前拒绝非只读工具 | 本轮至少 1 个 `ask_user_question` **真实回答**（或用户 override） |
| ② `plan` | 只读 + 写计划目录；模板 `pipeline action="template"`；记录 `exit_plan_mode` 或 `ask_user_question` 审批 | `## Context` 可解析证据 + `## 验证` 非空 + 用户批准 |
| ③ `execute` | 注入验证先行协议（red→green / before-after / 纯文档豁免） | `## 执行记录` 含验证证据或文档豁免 |
| ④ `simplify` | **自动派发简化子代理**（隔离 `subagent`）：行为逐位不变、范围=计划声明、先 report 后 apply、before/after 验证；结果自动写入 `## 简化` | 子代理运行成功 + `## 简化` 记录 |
| ⑤ `review` | **自动并行派发两个独立只读子代理**（Standards × Spec），互不可见、不合并/不重排；汇总写入 `## 审查`（声明报告落点时同时落盘） | 两轴均成功 + 双轴记录（+ 报告存在） |
| ⑥ `finish` | **自动执行项目声明的门禁命令**并追加 `## 执行记录`；内置提交规范（Type 英文 + 中文 subject ≤50/72、禁 emoji、body 写 why、`git commit --only`）；不自动 push/publish | 验证/简化/双轴/计划状态=`已完成` + 门禁退出码 0 |

不依赖任何外部 skill：插件自己用 `subagents` 服务派发简化与双轴审查子代理；align 追问、plan 审批兜底、execute 验证、finish 提交规范全部内置在 `protocol/`。

## `pipeline` 工具

| action | 说明 |
|---|---|
| `start {planPath?, stage?}` | 接入/续跑；`idle`/`done` 下须当前回合触发语；换 `planPath` 重置审批与运行记录；无 `stage` 时按计划痕迹 `detectStage` |
| `advance` | 校验当前环硬门并进入下一环；进入 `simplify`/`review`/`finish` 时自动派发子代理/门禁；越级被拒 |
| `run` | 重试/运行当前环自动工作：`simplify` 简化子代理、`review` 双轴子代理、`finish` 门禁命令 |
| `status` | 当前状态、`detectedStage`、`next`、`guidance`、`alignGate`、`runs`、`finishGate`、项目声明摘要（`project`） |
| `template` | 返回项目声明模板（不改状态） |
| `override {reason}` | 仅当最近用户消息含显式逃生语，或本回合用户已通过 `ask_user_question` 选择覆盖放行选项；下一新回合清除 |
| `stop` | 仅当最近用户消息含退出语；回 `idle` |

`advance` 只能进下一环；跳环续跑用 `start`。子代理会话不能操作流水线状态（`SUBAGENT_NOT_ALLOWED`）。

## 项目声明（可选，取自项目根 `AGENTS.md`，回退 `CLAUDE.md`）

在 `## 工作流水线` 段声明（模板见 `skill/TEMPLATE.md` 或 `pipeline action="template"`）：

- **计划落点**：缺省 `.agents/plans/`（写计划目录的许可范围）
- **报告落点**：缺省无独立报告落点（只在计划 `## 审查` 写两轴）
- **门禁命令**：缺省空（finish 最小默认：跳过并记录）
- **审查基准**：缺省取进入流水线时的 `HEAD`（`baseRef`），再回退 `HEAD`
- **红线 / 提交纪律**：写入协议供遵守（不自动执行）

## 配置

`cordis.patch.yml` 的 `config` 可选键（均可不填）：

```yaml
- insert:
    - id: dsh-pipeline
      name: "@caleee/dsh-pipeline"
      config:
        simplifyTimeoutMs: 900000    # 简化子代理超时，默认 15 分钟
        reviewTimeoutMs: 1200000     # 双轴审查子代理超时，默认 20 分钟
        gateTimeoutMs: 600000        # 收尾门禁命令超时，默认 10 分钟
        reviewMaxAttempts: 3         # 同一工作树状态的 review 自动重审上限（防无界循环），默认 3；工作树自上次审查后变化（已修复 findings）会自动开新一期、从 1 重计
        subagentProvider: ""         # 子代理模型 provider；空 = 宿主当前 provider
        subagentModel: ""            # 子代理模型 id（空 = 宿主当前模型；可含 "/"，如 opencode-go/deepseek-v4.1-flash）
```

> 这些键由 `apply(ctx, config)` 读取（当前未导出 `Config` schema，不做加载期校验；非法值回退默认）。
>
> **防跑飞**：review 子代理报告须是角色格式（`## Standards 审查` / `## Spec 审查`）且有实质内容；缺 `- 结论:` 行不再一票否决（有标题+内容，或无标题但带本轴标识+结论行+足够内容均可），错轴/提醒确认文本/空内容仍拒（不会把提醒确认文本写成报告）。同一工作树状态连续重审超过 `reviewMaxAttempts`（默认 3）后 `run` 返回 `REVIEW_MAX_ATTEMPTS_EXCEEDED`，不再派发；**修复 findings 后工作树指纹变化，`run` 自动开启新一期（attempt 从 1 重计、在新一期上限内）并放行 `advance`**，不再需要调高上限或 override；未改工作树时若上一轮审查仍有效，直接 `advance` 进入 simplify。`stop`/`start` 会清理中断遗留的 in-flight 守卫与 `running` 记录。

## 版本与发布

版本真源是 `package.json` 的 `version`；发布遵循 SemVer + `CHANGELOG.md`，每个版本对应 annotated tag `<package>@<version>`（`0.2.0` 历史为 `v0.2.0`）、GitHub Release 与 `market/index.json`（GitHub 分发，不发 npm 包）；由 agent-LLM 驱动的 `scripts/release.mjs` + GitHub Action 自动化完成（`plan --llm` 生成版本/变更摘要，`publish`/`release.yml` 执行发版并更新市场），流程与校验见仓库根 [docs/RELEASING.md](../../docs/RELEASING.md)、项目 skill `dsh-plugin-release` 与 `pnpm release:check`。安装建议 pin tag 或 commit sha（见上）。

## 状态与兼容

- 每会话状态：`$DSH_HOME/pipeline/<sessionId>.json`；计划文件是痕迹真源（`## Context` / `## 验证` / `## 执行记录` / `## 简化` / `## 审查`）。
- 旧 v1 状态（`version!==2`、含 `level`、stage 非法）读入时整份重置为 `idle`（含 `reset-legacy` 记录），不会让旧自动分诊模式继续拦工具。
- **结果与工作树绑定**：review 与 finish 门禁记录工作树指纹（基于审查基准的变更文件内容 + 未跟踪文件，排除计划/报告目录与 `.agents/`）。审查后改代码 → `PIPELINE_REVIEW_STALE`，需 `run` 重审；门禁通过后改代码 → `advance` 自动重跑门禁（或 `PIPELINE_FINISH_GATE_STALE` 提示 `run`）。仅更新计划状态/报告/提交不会使结果过期。
- 与其他插件共存：不调用、不 import `dsh-grill` / `@morning-start/dsh-sonata` / 外部 skills；同时安装不冲突。若运行环境缺少 `subagents` 或 `sessionProjections` 服务，插件仍可加载，但对应自动派发/实答投影会退化并在结果中报错（不静默伪造）。
- **提问/审批的 answerer 依赖**：`align` 实答门与 `plan` 审批兜底依赖 `ask_user_question` 有可交互 answerer（Desktop/Web、带 elicitation 的 ACP 桥如 T3 方案）；官方 `dsh-acp` 不提供 `ask_user_question`（工具不在列表中，调用得到 `unknown tool`），headless 等无 answerer 环境可能返回 `NO_PROVIDER`；`align` 门按设计保持关闭——此时需用户改用支持提问的界面，或由用户明确说逃生语后走 `override`；`exit_plan_mode` 需 Plan mode 插件激活后才可用，否则走 `ask_user_question` 审批兜底。
- 与 skills 仓 `pipeline`（非 DSH 文档版）相互独立：本包 `skill/SKILL.md` 是 DSH 内置单一源。

## 开发

```sh
pnpm install
pnpm --filter @caleee/dsh-pipeline test   # node --test
pnpm pack:check                            # npm pack --dry-run
```

目录：`lib.js`（纯函数/状态机/判定，可单测）、`index.js`（插件接线与宿主服务适配）、`protocol/`（六环协议与子代理角色）、`skill/`（内嵌 skill 与声明模板）、`locale/`、`docs/DETAIL.md`、`tests/`。

## License

Apache-2.0
