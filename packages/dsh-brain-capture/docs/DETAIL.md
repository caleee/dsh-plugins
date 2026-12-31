# @caleee/dsh-brain-capture — 详情

> 自用型插件（`private: true`）：不进入 `market/index.json`，插件市场查不到；其余版本、CHANGELOG、tag、GitHub Release、tarball 与校验待遇与市场型插件一致。

`@caleee/dsh-brain-capture` 是 brain 捕获钩子的 DSH 原生版：在会话使用过写入/执行类工具后，于回合结束注入**一次**提醒，让 agent 按 brain 三分法判断是否有值得跨项目沉淀的事实、教训或配置/凭据线索。它只负责提醒，不写 inbox，也不运行 brain CLI。

## 为什么需要它

brain 是跨项目知识库，线索需要在任务结束前回流；但每个会话都提醒会打扰，所以插件做会话级节流：同一 session 最多提醒一次。它读取的是工具调用参数与结果文本块，而不是对话正文，因此不需要读 transcript 文件，也不会把普通聊天里出现的敏感词误当成配置改动。

## 触发与文案

| 情形 | 提醒 |
|---|---|
| 本会话调用过 `write`/`edit`/`apply_patch`/`str_replace_editor`/`bash`/`pwsh`/`exec_command`/`write_stdin`/`run_code`/`cua_run_code`/`terminal_open`/`terminal_send`/`terminal_signal`，且参数或结果文本块未命中配置/凭据特征 | 普通动作文案：按三分法判断后运行 `brain inbox add ...` |
| 同上，且参数或结果文本块命中 `.env`、`credentials`、`secret`、`token`、`password`、`passwd`、`id_rsa`、`.pem`、`api_key` 等特征 | 配置/凭据文案：先直接运行 `brain center intake <path>`，其余可沉淀物再按三分法投 inbox |

> 命中判定只针对工具参数与结果文本块（`result.content[].text`）；聊天正文、图片等非文本块不参与判定。

## 节流与状态

- 状态：每个 session 对象在 `WeakMap` 中记录 `acted` / `sensitive` / `reminded`，随 session 回收。
- 标记文件：`<cacheDir>/brain-capture/<session-id>`，默认 `<cacheDir>` 是 `$XDG_CACHE_HOME` 或 `~/.cache`。安全字符的 session id 保持原名，其他 id 会编码并转义 `.`，避免路径穿越。
- `agent/turn-stopping` 时：若 `acted` 且未提醒，先尝试 `wx` 创建标记；已存在（`EEXIST`）则视为其他进程/上次已提醒，直接返回。创建成功后 `agent.steer(createUserMessage(...))`；steer 抛错会回滚标记，下一回合可重试。
- 每次进程首次写标记前清理超过 `maxAgeMs`（默认 7 天）的旧标记。
- 所有异常只记录 `ctx.logger.warn("brain-capture: ...")`，不向会话抛出。

## 配置

| 配置项 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `brainRoot` | `BRAIN_ROOT` | `~/Documents/repository/brain` | 文案中 CLI 路径前缀 |
| `cacheDir` | `XDG_CACHE_HOME` | `~/.cache` | 标记目录的父目录 |
| `maxAgeMs` | — | `604800000` | 旧标记清理阈值 |

优先级：插件配置 > 环境变量 > 默认值。`brainRoot` 只拼接命令文案，不访问该目录。

## 与 Claude Code `brain-capture.sh` 的对应关系

- 共同点：会话级一次提醒、配置/凭据命中时提醒 `center intake`、普通动作提醒投 inbox、标记目录约定 `~/.cache/brain-capture/`、7 天清理。
- 差异：DSH 版监听 `tools/result` 与 `agent/turn-stopping`，不扫描 transcript 末尾 1MB；不读取对话文字；状态用 `WeakMap` 按 session 对象而非进程级 Map；`steer` 通过 `@deepseek-ai/dsh-llm` 的 `createUserMessage` 构造消息。

## 兼容性与限制

- DSH `>=0.4.0-rc.2 <0.5.0`，Node `^24.22.3 || >=26.13.1`；依赖 `@deepseek-ai/dsh-llm`（peer）。
- 工具名单按 DSH 0.4 工具目录维护（写入/执行/终端控制类；office 渲染/转换类文档工具不纳入）；DSH 新增写入/执行类工具时需同步 `lib.js` 的 `ACTION_TOOLS`（`tests/lib.test.mjs` 固定当前名单）。
- 会话级语义：一个长 session 内只在首次有动作的回合提醒一次；若首次提醒后用户继续做新的实质工作，不会再次提醒（与 CC 版会话级节流一致）。
- 跳过子代理会话：`isSubagentSession(session)` 检查 `header.origin`/`origin` 为 `subagent` 时，`tools/result` 记录与 `agent/turn-stopping` 提醒都不执行（不写 marker）；避免 dsh-pipeline 等父流程把子代理的最终文本当报告时被提醒确认文本替换。
- 不保证提醒被模型采纳；是否投递、投什么由 agent 按 brain skill 判定。
- `source.kind = "brain-capture"` 是 merge-extensible 的未知 kind，宿主按未知来源透传；纯 JS 插件不声明 TS 类型合并。

## 安装与升级

```sh
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-brain-capture@<version>&path:/packages/dsh-brain-capture"
# 开发/当前本地：link:$PWD/packages/dsh-brain-capture
dsh plugin --profile <profile> remove @caleee/dsh-brain-capture
```

Git 安装是快照式，升级/回滚改 ref 后重装并重启宿主。自用型插件不发布 npm、不进市场；首次发布前处于未发布开发态（`0.0.0`）。

## 测试

```sh
pnpm --filter @caleee/dsh-brain-capture test
```

覆盖：纯函数、事件接线、只读工具不触发、普通/配置两种文案、单会话一次、跨重启标记、7 天清理、`steer` 失败回滚重试、非法 payload、标记写入失败降级、session id 路径安全。
