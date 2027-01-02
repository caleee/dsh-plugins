# commit-message 插件详情

## 它解决什么

1. **提交规范**：在 DSH 会话里按 Conventional Commits 生成/检查 commit message（Type 英文、subject/body 中文、禁 emoji、subject 祈使句 ≤50 字硬上限 72、body 写 why 禁编造动机、一个逻辑一个 commit）。判据随包内置为 runtime skill `commit-message`，对所有项目可用。
2. **按仓库提交后自动推送**：有些仓库（例如个人私有仓）希望 agent 完成提交后立刻推到远端，有些仓库（公司/交付仓）不希望自动推。在设置页启用仓库（把仓库或其子目录加入 `pushRepos` 列表）后，插件只在已启用仓库提交成功时自动 `git push`。

## 架构

- `index.js`：插件入口（`export const name` / `Config` / `apply`）
  - `ctx.inject(['skills'])` 注册 `commit-message` provider（`source: 'bundled'`, `rank: 0`, `provider: 'dsh-commit-message'`）。`list()` 始终返回该 skill；`get()` 返回正文。
  - `ctx.on('tools/result', async (exec, result) => ...)`：只读观察成功的 shell 工具结果。
  - 每个会话的失败提醒去重表（WeakMap）；每个仓库一条 push 串行链（Map<repo, Promise>）。仅对勾选的仓库 push，push 失败只 warn / steer，不抛出。
  - 不注册自定义工具、不注册 pre-execute 守卫、不加载外部 skill/文件。
- `lib.js`：`normalizeRepoList`（兼容 volatile `{get()}`）、路径比较、shell 解析（`splitShellSegments`/`parseCommitTargets`）、git 调用（`resolveRepoRoot`/`resolveEnabledRepoRoots`/`pushRepo`）、提醒文案。无 DSH 依赖，测试可注入 fake runner。
- `client.js`：浏览器侧设置页。`window.__ModuleLoader__.load` 注册；`inject = ['slots','locale','configForms','workspaces','uiWorkspace']`；`ctx.configForms.get('dsh-commit-message')` 读/写 `pushRepos`；通过 `plugins.bundle.config`（key 包名）与 `plugins.row.config`（key `包名#dsh-commit-message`）渲染。
- `skill/SKILL.md`：与 skills 仓 `commit-message/SKILL.md` 同样的判据（frontmatter 由 provider 剥离后返回正文）。

## 触发条件与边界

| 条件 | 行为 |
|---|---|
| shell 工具（7 个名字）且 `result.isError === false` 且命令含 `git commit` | 进入解析 |
| 命令 `git -C <dir> commit ...` / `cd <dir> && git commit ...` | 目标目录分别解析 |
| 命令直接 `git commit ...` | 目标 = 会话工作目录（优先 `workingDirectory` 投影，回退 `session.header.cwd`） |
| 命令里只是引号提及（`grep "git commit"`、`echo`） | 不触发（没有 `git` 可执行段） |
| `bash -c "... git commit ..."` / `xargs` 等无法直接解析的 wrapper | 保守回退到会话 cwd（同时仍要求其余条件） |
| 目标目录不在任何 git 仓库 | 忽略 |
| 目标仓库未在 `pushRepos` 中 | 不 push（静默） |
| 目标仓库在 `pushRepos` 中 | 排队 push；成功无提示；失败主会话收到 steer，子代理仅 warn |
| 观察器/解析/steer 抛错 | 捕获后 `logger.warn`，工具结果不受影响 |

- **推送语义**：只做 `git push`（或首次无上游时 `git push -u origin HEAD`）。不 force push、不替用户改提交、不检查远端策略/hooks、不处理冲突（push 失败会提示手动处理）。多个仓库目标按出现顺序依次处理；同一仓库的多次 push 串行。
- **配置归一**：`pushRepos` 中每个条目用 `git -C <entry> rev-parse --show-toplevel` 转为仓库根；同一根去重；非 git 目录忽略。因此配置一个仓库的工作区子目录同样会启用整个 git 仓库（从仓库根工作区提交也会被推送）。**不会**因启用父目录而启用其内部独立的嵌套子仓库（每个条目只归一为它所在的那一个仓库根）。
- **失败提醒去重**：每个会话对同一「仓库路径 + 错误文本」只 steer 一次；后续同样失败只记日志。成功后若又失败，按真实失败再提醒（因为成功不会清空失败集合；同一错误在成功后再次出现仍会被去重——如果需要每次新失败都提醒，可后续调整）。
- **UI**：设置页展示 `pushRepos` 的原始配置条目（精确匹配增删）。工作区行是快速添加按钮：点击后把该工作区路径加入列表；已存在完全相同的条目时按钮显示「已添加」并禁用。添加其他目录使用 `uiWorkspace.pickDirectory()`。因为 git 根只在宿主侧解析、客户端无法知道某个工作区/目录归属于哪个仓库，UI **不**对工作区显示「已启用/未启用」复选状态，也不按路径包含关系增删条目（避免子目录条目 + 仓库根工作区、父目录 + 嵌套仓库工作区时显示与实际推送不一致）。只读配置（`writable === false`）时禁用编辑；`status` 非 `ready` 时显示加载/不可用；点击期间用 ref 防止并发保存覆盖。
- **技能可见性**：skill 不受 `pushRepos` 影响，始终对所有项目可见；`pushRepos` 只控制自动推送。

## 配置示例

profile 的 cordis 配置（由 UI 写入，无需手改）：

```yaml
- id: dsh-commit-message
  name: '@caleee/dsh-commit-message'
  config:
    pushRepos:
      - /Users/me/repo-a
      - /Users/me/repo-b
```

默认（未配置）`pushRepos: []`：不自动推送任何仓库，skill 仍可被使用。

## 与其他能力的关系

- 旧 `skills/commit-message` 保持原样，供其他 agent 使用；DSH 内插件内置副本 rank `0` 在同名候选中优先。两者判据需手动同步。
- 不依赖 `dsh-repo-guard`/`dsh-pipeline`/`dsh-feedback`；可独立安装。
- 自动推送只观察本 DSH 会话内通过 shell 工具成功执行的 `git commit`，不观察外部终端的提交、不监听 git hooks。

## 兼容性与限制

- DSH `>=0.4.0-rc.2 <0.5.0`；Node `^24.22.3 || >=26.13.1`；运行时需要本机 `git`。
- `tools/result` observers 在宿主中是 fire-and-forget：这里返回的 Promise 只用于等待 push 完成/记录日志，宿主不会等待它，也不受其失败影响。
- 命令解析是轻量 shell 分词，不是完整 POSIX shell；复杂重定向/子 shell/变量/别名内的 `git commit` 可能无法识别（识别不到就不 push，偏安全）。
- 新增仓库推送开关需在 DSH 插件设置页保存（volatile 即时生效），无需重启；skill 的可用性/优先级随插件加载生效。

## 测试

`tests/lib.test.mjs` 覆盖路径归一、shell 解析、目标提取、仓库开关匹配、push 三种分支与失败文案；`tests/plugin.test.mjs` 用 mock ctx/events 覆盖 skill provider、tools/result 成功/失败/未启用/非 commit/子代理/异常隔离/去重等。
