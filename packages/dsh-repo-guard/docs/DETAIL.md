# @caleee/dsh-repo-guard — 详情

市场型插件：按项目开关启用的 `repo_guard` 工具与内置 skill `repo-guard`、`repo-guard` CLI、写锁硬门、快照提醒，以及插件设置页里的「项目开关」面板。零本机依赖（Node 标准库、`git`、官方 peer 包 `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` / `@deepseek-ai/schemastery`），自包含判据，**不依赖**旧 `nested-repos` / `ext-repo-guard` CLI 或 skills 目录。

## 为什么合并

两件事共用同一类对象（「项目里的仓」）、同一项目根、同一种配置与状态目录约定，且经常在同一个工作区同时存在（大仓里既有可写小仓，也有只读外部参考仓）。合并后：

- 一个插件、一份配置 `.repo-guard.toml`、一个状态目录 `.repo-guard/`、一个 CLI `repo-guard`、一个工具 `repo_guard`、一个 skill `repo-guard`；
- 判据随包注册，不再依赖外部 skills 仓；旧仓文件保持不动；已核查两个旧 skill 当前不由 magpie 分发，无需卸载（无操作）。

**统一新命名，不兼容旧名**（用户裁决）：插件不读取 `.nested-repos.toml` / `.ext-repo-guard.toml` / `NESTED_REPOS_ROOT` / `EXT_REPO_GUARD_ROOT` / `.ext-repo-guard/`；项目侧按 `skill/TEMPLATE.md` 迁移。

## 模块

| 文件 | 角色 |
|---|---|
| `lib.js` | 全部纯逻辑与 CLI 参数解析：TOML 解析、根解析、配置/仓发现/仓选择、模式锁与例外清单、大小写守卫、snapshot、ext pin/update/prune/lock/unlock/copy/status、`runAction` 与 `main`。同时被 CLI（`bin/repo-guard.js`）与插件工具调用。 |
| `index.js` | 接线层：`Config`（schemastery，`enabledProjects` volatile 数组）；`AgentToolRegistry` 按 Agent 暴露 `repo_guard`；skill provider 按 cwd 暴露 `repo-guard`；`tools/pre-execute` 外部仓写锁硬门；`tools/result` + `agent/turn-stopping` 快照提醒；`loader/volatile-update` 重同步。失败只 `logger.warn`，不影响会话与工具返回。 |
| `client.js` | 浏览器端模块（`dsh.client`，web 平台）：在 `plugins.bundle.config` 与 `plugins.row.config` 插槽渲染「项目开关」面板——列出工作区供勾选、`uiWorkspace.pickDirectory()` 添加目录、经 `configForms.get('dsh-repo-guard').set('enabledProjects', next)` 即时保存。 |
| `bin/repo-guard.js` | 薄 CLI 入口：`main(argv)` → stdout/stderr + exitCode。 |
| `skill/SKILL.md` | 合并后的完整判据（两域 + DSH 宿主托管行为 + 迁移），753 行。 |
| `skill/TEMPLATE.md` | 两段 `AGENTS.md` 常驻声明模板、`.repo-guard.toml` 示例与字段表、路径表、入口速查、迁移映射表。 |

## 配置与界面

`.repo-guard.toml`：

- `[nested] repos`：大仓相对小仓路径列表（只 `snapshot` 需要）。
- `[ext] dir`（缺省 `ext-repos`）、`assets`（仅展示，缺省 `[]`，不内置项目路径）、`default_branch`（缺省 `prd`）。
- `[ext.branch] "<rel>" = "<branch>"`：按仓覆写（扁平写法，键相对项目根、含 `[ext].dir` 前缀）；嵌套表 `[ext.branch."<rel>"] branch = "<branch>"` 亦兼容。

根解析顺序与旧工具一致但去掉旧名：`--root` → `REPO_GUARD_ROOT` → 向上找 `.repo-guard.toml` → 向上找 `.git` → cwd。状态：`.repo-guard/modes.json`（锁例外清单，含逃逸信息）、`.repo-guard/work/<仓名>`（默认可写副本）。

### 外部仓语义（与旧 CLI 对齐）

- **发现**：`<root>/<ext.dir>` 下 `os.walk`，凡含 `.git`（目录或文件，含 worktree/gitfile）的目录即一仓，不深入 `.git`；`assets` 仅展示，随整棵树锁定。
- **选择**：仓名 = 相对路径 / 目录名 / 去掉 `ext.dir` 前缀；未给出 = 全部；歧义报错并列出候选；未找到报错并提示 `repo-guard status`。
- **锁**：`lockTree` 记录非默认权限（`(mode & 0o022) || !(mode & 0o200)`，如 444 pack 文件）为例外清单并先去写位（`mode & ~0o222`，不跟随 symlink、不动读/执行位），清单原子写（tmp + rename）。已锁且无清单时写逃逸清单（`exceptions:{}` + note），解锁回退为用户写位。`isLocked(path) = exists && !access(W_OK)`。
- **解锁**：`unlockTree` 有清单按原样还原；`targets` 为空整树解锁并删清单；`targets` 给定则只解锁子树并保留清单。
- **pin/update**：`_runLocked` 先解锁选中仓 → 逐仓 `syncOne`（fetch --prune origin <branch>，缺 `origin/<branch>` 报错并提示先解锁手动 fetch；reset --hard → clean -fdxq → checkout -B <branch> origin/<branch> → reset --hard → `applyCaseGuard`）→ 无论成败都重锁**整棵 `<root>/<ext.dir>` 树**（含全部外部仓，与旧 CLI 一致）；重锁失败单独记入 failures。单仓失败不阻断其余仓。
- **applyCaseGuard**：大小写不敏感文件系统上，`ls-files -z` 按 casefold 分组；组内保留磁盘上真实名字，其余若 `samefile` 则 `update-index --skip-worktree`，只警告不阻断。
- **prune**：保留本地当前生产分支与 `refs/remotes/origin/<branch>`（casefold 比较）；删其他本地分支（`branch -D`）与远程跟踪 ref（`update-ref -d`）；规范 ref 缺失时从变体或 `refs/heads/<branch>` 补建；仍遗留则记入 `errors` 并退出码 1。
- **copy**：`copytree(symlinks=True)` 后 `makeWritable`（加回用户写位，不 chmod 全树）；目标已存在报错；缺省 `<root>/.repo-guard/work/<basename>`。
- **输出**：文本模式保持旧 CLI 表格/提示（`（dry-run）…`、`已上锁：…`、`已解锁：N 项恢复写位`、`OK  <rel> → <branch>`、`FAIL <rel>：…`、`N 个仓失败：` 等，`ext-repo-guard` 文案统一为 `repo-guard`）；JSON 保留原字段并统一加外层 `action`、`ok`、`exitCode`（由 `finalize` 生成）。
- **退出码**：用法/未知命令/未知选项 2；配置/执行失败 1；`status` 等成功 0；`prune` 有遗留 errors → 1。

### 小仓快照语义（与旧 CLI 对齐）

- `surveyNested`：无 `.git` → 未检出跳过；小仓 `status --porcelain` 非空 → 过程态跳过；小仓干净且大仓 `status --porcelain -- <rel>` 非空 → 待同步（pending）；否则已同步。
- `commitSnapshot`：对 pending 路径 `git add -A -- <paths…>` 后 `git commit --only -m <msg> -- <paths…>`；不碰其他路径。返回 `git log -1 --oneline`。
- `--json`：`{root, repos:[{repo,state,note}], pending, ok, message?, committed?, error?}`；`snapshot --check` 有 pending → 退出码 1；`--apply` 成功 → 0；`--apply` 缺 `--msg` → 用法错误；`--check` 与 `--apply` 互斥。
- `--dry-run` 对 `snapshot --apply` 同样阻止提交（`runSnapshot` 在 dryRun 时不调 `commitSnapshot`）。

## 插件接线

### 项目开关（`enabledProjects`）

- **配置**：`Config = Schema.object({ enabledProjects: Schema.array(Schema.string()).default([]).description(…).volatile() })`。默认 `[]` = 所有项目完全静默；`volatile()` 使该字段成为可实时写入的 Settings 配置项，读取时用 `.get()`（兼容直接传数组）。
- **匹配**：`isProjectEnabled(cwd, enabledProjects)` 把配置项与 cwd 规范化为绝对路径（去掉尾斜杠），必要时各自 `realpath` 兜底，再按路径边界判断「cwd 等于项目根或位于其子目录内」；`/x/tenant` 不匹配 `/x/tenant-other`。
- **工具可见性**：`ctx.inject(['tools'])` 内建 `AgentToolRegistry`，`registry.register(tool)` + `ctx.tools.include(registry)`；`syncAgent(agent)` 依 `agent.session` 的实时 cwd 调 `registry.set(agent, ['repo_guard'] | [])`。触发：注册时遍历 `agents.list()`、`agent/created`、`session/event` 的 `workspace-root/change`（用 `workingDirectory.get(session)`）、`loader/volatile-update`。工具自身在 execute 里再次校验，未启用返回 `{ok:false,error:'repo-guard 未在当前项目启用…',exitCode:1}`。
- **skill 可见性**：`ctx.inject(['skills'])` 注册 `skills.registerProvider(factory)`；provider 的 `list(options)` / `get(candidate, options)` 用 `options.cwd` 判启用，未启用返回空/`undefined`；启用时返回 `source:'bundled'`、`provider:'dsh-repo-guard'`、`rank:600` 的条目与去 frontmatter 的正文。`loader/volatile-update` 时调用 `control.invalidate()` 让技能目录重新枚举；同时同步全部已存在 Agent。
- **钩子门禁**：`tools/pre-execute`、`tools/result`、`agent/turn-stopping` 都先判 `sessionEnabled`；未启用项目不拦截写、不记提交、不提醒（turn-stopping 会清掉先前的 `nestedCommit`，启用后不会补提醒）。
- **会话 cwd**：`sessionCwd(ctx, session)` 优先 `ctx.get('workingDirectory').get(session)`（实时项目根投影），回退 `session.header.cwd`。
- **设置页 UI（client bundle）**：`package.json` 的 `dsh.client = { platform:'web', inject:[locale, plugin-manager, ui-settings, ui-workspace 四个客户端包] }`，`exports["./client"] = "./client.js"`，文件以 `window.__ModuleLoader__.load({ id:'@caleee/dsh-repo-guard', factory(require){…} })` 手写、`require('react')`。模块 `inject: ['slots','locale','configForms','workspaces','uiWorkspace']`；`client.js` apply 里 `ctx.locale.register('repo-guard', {en,zh})`，`settings = ctx.configForms.get('dsh-repo-guard')`，向 `plugins.bundle.config`（key `@caleee/dsh-repo-guard`）与 `plugins.row.config`（key `@caleee/dsh-repo-guard#dsh-repo-guard`）注册同一 `Settings` 组件。组件用 `useSettings(v=>v)`（快照 `{status:'loading'|'ready'|'unavailable', value, writable}`）与 `useWorkspaces(v=>v)`（`{items:[{workspaceId,path,title}]}`）；勾选工作区 → `settings.set('enabledProjects', next)`（返回 `Promise<boolean>`）；「添加项目目录…」→ `uiWorkspace.pickDirectory()` 后 `set`；「其他已启用目录」列出不覆盖任何已知工作区的显式条目可移除；只读/不可用/保存中/已保存/失败均有文案。撤销勾选会移除等于该工作区及其祖先的条目；勾选已被祖先覆盖的工作区不重复添加。

### `repo_guard` 工具

`defineTool({ name:'repo_guard', parameters:{ action(required), apply, dryRun, noFetch, repos(string, 逗号分隔), msg, dest, root }, host:'independent', execute(args, exec) → JSON string, output:{schema:{type:'string'},render:[text]} })`。

会话 cwd 取 `sessionCwd(ctx, session)`（workingDirectory 投影优先，`session.header.cwd` 回退）+ 项目开关校验；`runAction(action, {root, cwd, env:process.env, jsonMode:true, apply, dryRun, noFetch, msg, dest, names})`，返回 `data` 的 JSON 字符串。未知 `action` 返回 `{ok:false, error, exitCode:2}`，不抛异常。

### `tools/pre-execute` 写锁硬门

`toolCtx.on('tools/pre-execute', handler, { prepend: true })`：

1. 仅主会话（`session.header.origin ?? session.origin !== 'subagent'`）与写类工具名；
2. 取目标路径（`path/file_path/filePath/target_file/targetFile/filename`；`apply_patch` 解析 `*** Add/Update/Delete File:` 与 `*** Move to:` 行，输入取 `args.input/patch/text`）；
3. 若存在 `extGuard(cwd)`（项目根有 `[ext]` 配置），检查目标是否落在 `<root>/<ext.dir>` 内；
4. 取目标**最近已存在祖先**，若 `isLocked` → `{kind:'deny', reason, info:{name:'RepoGuard', code:'EXT_REPO_LOCKED'}}`；否则 `next()`。

为何用最近存在祖先：整树锁时目录本身已去写位；显式 `unlock` 后子树目标/祖先恢复写位，自然放行；`pin/update/prune --apply` 只在执行期间解锁，`finally` 重锁整棵树，结束后目标回到锁定态、写操作被拒。目标不存在（新增文件）时检查其最近的已存在父目录。相对/绝对路径都相对会话 cwd 解析。`..` 逃出 ext 根不判定。shell 工具不拦截（命令字符串无法可靠判定目标，交给 skill 判据与 `unlock`/`lock`）。

### 快照提醒（`tools/result` + `agent/turn-stopping`）

- `tools/result`：主会话且工具名在 `bash/shell/exec/run_shell/run_command/terminal/execute_command`、命令参数（`command/cmd/script`）匹配 `/\bgit\b[^\n]*\bcommit\b/` → `state.nestedCommit = true`；工具名为 `repo_guard` 且为**写操作实际生效**的调用（snapshot/pin/update/prune 且 `apply=true` 非 `dryRun`；lock/unlock/copy 非 `dryRun`）时清空 `remindedKeys`（状态变化后同一 pending 集合可再次提醒）；只读调用（status、snapshot --check、dryRun）不清空。
- `agent/turn-stopping`：若 `nestedCommit`，用 `findPendingNested(session.cwd)` 检查（无配置/无 `[nested]`/无 pending 时静默清零）；有 pending 且该 `root|pending` 未提醒过 → `agent.steer(createUserMessage({content:[{type:'text',text:reminder}],source:{kind:'repo-guard'}}))`，成功后清 `nestedCommit` 并记 key；`steer` 失败保留 `nestedCommit` 下轮重试；同一 pending 集合每会话只提醒一次，避免循环。
- 子代理会话全部跳过（避免把子代理最终文本替换成提醒；与 dsh-feedback / dsh-brain-capture 的修复一致）。

### 偏差记录（相对旧实现/计划）

1. **不写提醒 marker 文件**：状态放 `WeakMap<session>`（随会话回收）。这样不会向用户项目写入任何文件；进程重启后最多再提醒一次。
2. `repos` 参数在工具上为**逗号分隔字符串**（DSH 参数 schema 在本仓先例中只有 string/boolean/number），不是数组；CLI 仍是多位置参数。skill §2.7 同口径。
3. 原 `ext-repo-guard` 的 `assets` 默认值是具体项目列表；本插件缺省 `[]`，由项目配置填写（零项目路径约束）。
4. 提醒依赖 shell 工具命令命中 `git … commit`；通过 MCP 或其它非 shell 途径提交小仓不会被自动识别（仍受 skill 判据约束）。
5. **JSON 信封**：JSON 结果在保留原 CLI 字段（`root/repos/pending/ok/…`、`root_locked/repos/…`）的基础上，统一附加 `action`、`exitCode`；失败/待同步分支附 `error` 文本。这是有意统一 CLI 与 `repo_guard` 工具输出，不是缺失字段。
6. `tools/pre-execute` 以目标（或最近的已存在祖先）的**物理写位**判定是否锁定（`isLocked`）；`.repo-guard/modes.json` 只用于 `unlock` 精确还原，不参与守卫判定。
7. **项目开关（交付后追加）**：skill 由 `skills.register`（runtime）改为 `skills.registerProvider`（bundled，按 cwd 与配置过滤）；工具由全局 `tools.register` 改为 `AgentToolRegistry` + `ctx.tools.include` 按 Agent 暴露；两者都由 `enabledProjects`（默认空）控制。关闭状态下的行为差异：skill 不再出现在未启用项目；工具对未启用项目的 Agent 不可见；`tools/result` 的 mutating `repo_guard` 重键逻辑只在启用项目生效。

## 测试策略

- `tests/lib.test.mjs`：纯函数（TOML 解析、`parseArgs`/`main` 用法与退出码、`selectRepos`/`extPaths`、`lockTree`/`unlockTree` 模式与清单、例外保留、`surveyNested`/`commitSnapshot`、真实 git 的 `syncOne`/`pruneOne`/`applyCaseGuard` 条件跳过、`runAction` JSON/文本/`dryRun`）。
- `tests/plugin.test.mjs`：mock ctx（`tools.include` 收 `AgentToolRegistry`、`skills.registerProvider` 收 provider、`agents` 与 `workingDirectory`）验证 `Config` 默认值；项目开关默认关（无工具/无 skill/工具直调被拒/不守卫/不提醒）与启用后的根/子目录匹配、前缀不碰撞；`loader/volatile-update` 与 `workspace-root/change` 的实时重同步；工具参数 schema；`tools/pre-execute` 对锁定路径 deny/未锁放行/非写工具放行/子代理放行/apply_patch 提取；`tools/result`+`agent/turn-stopping` 的提醒与去重；`argPath`/`isSubagentSession`；路径规范化辅助函数。
- 所有 git 测试在 `mkdtemp` 临时目录执行 `git init` 与本地 commit，不触网。

## 未做/范围外

- 不发布 npm 包、不改 `market/index.json`、不 push/tag（发布须用户点名；由 `scripts/release.mjs` 完成）。
- 旧 skills 仓文件不动；经只读核查（`~/.config/magpie/library/skills/`、`~/.config/magpie/library.json` 的 11 项 skills、`~/.agents/skills`、`~/.claude/skills`、`~/.pi/skills`、`~/.dsh/skills`）两个旧 skill 当前不由 magpie 分发，无需卸载（无操作）。
- 不支持旧配置/旧环境变量自动迁移（统一新命名，由项目按模板迁移）。
- `commit-message` / `pipeline` / `plan-persist` 等外部流程不在本插件内，skill 仅在文案中说明可并行使用。
