# @caleee/dsh-repo-guard

DeepSeek Harness（DSH）的**仓库治理插件**，把两件相关的仓内治理合成一个市场型插件：

1. **大仓 / 小仓双轨 Git**：大仓内嵌多个独立小仓时，检查并补齐「小仓提交后大仓快照」（`repo-guard snapshot` / `repo_guard action="snapshot"`）。
2. **外部只读参考仓**：把一棵外部仓目录树整棵锁成只读、按例外清单精确解锁、钉生产分支、更新/修剪、复制可写副本（`status` / `pin` / `update` / `prune` / `lock` / `unlock` / `copy`）。

- **市场型插件**：`package.json` 未设 `private`，发布后进入插件市场。
- **零本机依赖**：运行时只用 Node 标准库、`git` CLI 与官方 peer 包 `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` / `@deepseek-ai/schemastery`；不调用 `gh`、不读外部 skills 目录、不依赖旧 `nested-repos` / `ext-repo-guard` CLI。
- **自包含判据**：`skill/SKILL.md` 随包分发，经自带 skill provider 注册为 **`repo-guard`**（模型与用户都可调用，仅在启用项目里可见）；`skill/TEMPLATE.md` 是可粘贴到项目 `AGENTS.md` 的常驻声明模板。
- **默认全关的项目开关**：只有被显式启用的项目（默认空 = 所有项目）才会加载工具、skill、写入守卫与快照提醒；在插件设置页用开关直接勾选项目，不需要手改配置文件。

要求：DSH `>=0.4.0-rc.2 <0.5.0`；Node `^24.22.3 || >=26.13.1`；`git` 在 PATH。

## 安装

GitHub 分发（不发 npm 包；发布后推荐固定 release tag，最新版本见 Releases）：

```sh
# 从 GitHub（固定 release tag；最新版本见 Releases）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-repo-guard@<最新版本>&path:/packages/dsh-repo-guard"
# 或固定 commit（<commit-sha> 取 main / tag 对应提交）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-repo-guard"
# 或跟踪 main（不固定版本）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#main&path:/packages/dsh-repo-guard"

# 本地检出（开发）
dsh plugin --profile <profile> add link:$PWD/packages/dsh-repo-guard

# 移除
dsh plugin --profile <profile> remove @caleee/dsh-repo-guard
```

`github:caleee/dsh-plugins` 是 monorepo 根包，Git 安装必须带 `path:/packages/dsh-repo-guard`。安装/切换后**完全重启对应宿主进程**再新建会话生效；核对 `dsh plugin --profile <profile> list`。CLI 入口是包内 `bin/repo-guard.js`（`bin` 字段暴露为 `repo-guard`，开发期也可 `node packages/dsh-repo-guard/bin/repo-guard.js …`）。

## 项目开关（默认全关）

插件配置 `enabledProjects` 是一份**项目根目录列表**（绝对路径）。默认 `[]`：所有项目完全静默——不暴露 `repo_guard` 工具、不出现 `repo-guard` skill、写锁守卫不拦截、不做快照提醒。只有启用项目的会话（cwd 等于某个项目根，或位于其子目录内）才会加载全部能力；目录匹配按路径边界判断，不做前缀误匹配。

在 DSH GUI 的**插件设置页**（插件市场/插件管理里 `Repo Guard` 的设置区）有「项目开关」面板：列出已知工作区，勾选即启用、取消即关闭；「添加项目目录…」可挑选一个尚未打开为工作区的目录。保存即时生效（配置字段是 `volatile`，运行中的 Agent 与 skill 目录会重新同步），不需要重启会话，也不需要手改 `cordis.yml` / profile 文件。

配置写在 DSH 的配置账本（Settings → 配置）里：

```yaml
# profile 配置（概念示例；界面开关会自动写入，无需手工维护）
dsh-repo-guard:
  enabledProjects:
    - /Users/you/Documents/repository/tenant
```

`enabledProjects` 可由上层配置托管（此时设置页面板显示只读）；`repo_guard` 工具自身也会在未启用项目里兜底拒绝执行。

## 统一命名（与旧工具不兼容）

| 旧（不再识别） | 新 |
|---|---|
| `nested-repos` / `ext-repo-guard` skill | 内置 runtime skill `repo-guard` |
| 两个 Python CLI | `repo-guard`（Node CLI）与 `repo_guard`（DSH 工具） |
| `.nested-repos.toml` / `.ext-repo-guard.toml` | 唯一 `.repo-guard.toml`（`[nested]` / `[ext]` 两段） |
| `NESTED_REPOS_ROOT` / `EXT_REPO_GUARD_ROOT` | `REPO_GUARD_ROOT` |
| `.ext-repo-guard/modes.json`、`.ext-repo-guard/work/` | `.repo-guard/modes.json`、`.repo-guard/work/` |

迁移步骤见内置 skill `repo-guard` 末尾「迁移」小节与 `skill/TEMPLATE.md`。

## 配置：项目根 `.repo-guard.toml`

```toml
[nested]
repos = ["services/<name-a>", "services/<name-b>"]   # 只需 snapshot 时写

[ext]
dir = "ext-repos"            # 缺省 ext-repos
assets = ["nacos", "db"]     # 可选，仅展示；素材随整棵树一起锁
default_branch = "prd"       # 缺省 prd

[ext.branch]
"ext-repos/demo/example-repo" = "dev"   # 按仓覆写生产分支
```

两段可同时存在，互不要求。根解析：`--root DIR` → `REPO_GUARD_ROOT` → 向上找 `.repo-guard.toml` → 向上找 `.git` → 当前目录（插件工具内缺省用会话 cwd，默认从 cwd 向上找）。

## CLI `repo-guard` 与工具 `repo_guard`

两者共用 `lib.js` 的同一实现，行为等价。全局旗标 `--root DIR` / `--json` / `--dry-run` 放在命令**前**；`-h/--help` 任意位置只打印帮助。

| 子命令 | 工具 `action` | 作用 | 写操作默认 |
|---|---|---|---|
| `snapshot [--check \| --apply --msg M]` | `snapshot`（`msg`、`apply`） | 检查/补齐大仓对已提交小仓的快照；`--check` 为缺省，存在待同步时退出码 1；`--check` 与 `--apply` 互斥 | 只检查；`apply:true` 才提交 |
| `status` | `status` | 各外部仓：锁定状态 / 当前分支 / 脏文件数 / 与 `origin/<branch>` 的落后领先 | 只读 |
| `pin [仓…] [--apply] [--no-fetch]` | `pin`（`apply`、`noFetch`、`repos`） | 舍弃工作区改动、fetch 后切到生产分支，随后整棵树上锁 | 预演 |
| `update [仓…] [--apply] [--no-fetch]` | `update`（同上） | 解锁选中仓 → fetch → reset 到 `origin/<branch>` → clean → 重锁 | 预演 |
| `prune [仓…] [--apply]` | `prune` | 删除除生产分支外的本地分支与 `origin/*` 远程跟踪分支 | 预演 |
| `lock [--dry-run]` | `lock` | 外部仓目录整棵树去写权限（含 `.git` 与素材） | 执行（`dryRun:true` 预演） |
| `unlock [--dry-run]` | `unlock` | 按 `.repo-guard/modes.json` 例外清单精确恢复写权限 | 执行（`dryRun:true` 预演） |
| `copy <仓> [目标目录]` | `copy`（`repos` 写一个仓名、`dest`） | 复制为可写副本（缺省 `.repo-guard/work/<仓名>`） | 执行 |

`--dry-run` 阻止一切变更（即使同时给出 `--apply`）；`pin/update/prune` 有任一仓失败时退出码 1，且无论成败都重锁**整棵 `[ext].dir` 树**（含全部外部仓）并把重锁失败单独报出。`snapshot --json` 输出 `{root, repos:[{repo,state,note}], pending, ok, …}`；外部仓 JSON 保留原字段并统一外层 `action` / `ok` / `exitCode`。

`repo_guard` 工具参数：`action`（必填，八个动作之一）、`apply`、`dryRun`、`noFetch`、`repos`（**逗号分隔的中文/英文仓名**，按相对路径 / 目录名 / 去 `[ext].dir` 前缀匹配；copy 只取第一个）、`msg`、`dest`、`root`。`repos` 缺省 = 全部外部仓。返回 JSON 字符串。

## 插件托管行为（DSH hook）

| 挂钩 | 行为 |
|---|---|
| 按 Agent 的工具可见性 | 通过 `AgentToolRegistry` + `ctx.tools.include(registry)` 暴露工具：仅对启用项目的 Agent `registry.set(agent, ['repo_guard'])`，未启用项目为空集。注册时、`agent/created`、`session/event` 的 `workspace-root/change`、`loader/volatile-update` 时同步全部已存在 Agent。 |
| `skills` provider | 读取包内 `skill/SKILL.md`，去掉 frontmatter 后以 `registerProvider` 注册 skill `repo-guard`（`source:'bundled'`、`modelInvocable:true`、`userInvocable:true`）；`list`/`get` 按传入 `cwd` 判断项目开关，未启用项目返回空/`undefined`；volatile 配置变更时调用 `control.invalidate()`。 |
| `tools/pre-execute` | 仅启用项目的主会话：调用写类工具（`write` / `edit` / `apply_patch` / `multi_edit` / `notebook_edit` / `create_file` / `delete_file` / `move_file` / `str_replace_editor`）且目标落在**已锁定**外部仓树内 → `deny`，`info:{name:'RepoGuard',code:'EXT_REPO_LOCKED'}`，reason 提示改用 `repo_guard action="copy"` 或 `action="unlock"`。判定用目标**最近已存在祖先**的物理写位：显式 `unlock` 后子树恢复写位即可放行；`pin/update/prune --apply` 只在执行期间解锁，结束后 `finally` 重锁整棵树，目标回到锁定态、写操作被拒。不拦截 shell（靠 skill 判据与 `unlock`/`lock`）。子代理会话跳过。异常只 warn 并放行。 |
| `tools/result` | 启用项目的主会话本轮 `bash` 等 shell 工具命令含 `git … commit` 时记 `nestedCommit`（每会话内存态 `WeakMap`，不落盘）。 |
| `agent/turn-stopping` | 启用项目且 `nestedCommit`、配置的 `[nested] repos` 存在待同步仓 → `agent.steer` 一条提醒，要求本回合内用 `repo_guard action="snapshot" apply=true msg="…"` 补快照；同一 `root|pending` 组合每会话只提醒一次（`WeakMap` 不落盘，进程重启后最多再提醒一次；写操作实际生效的 `repo_guard` 调用后重置提醒键，只读调用不清空）；`steer` 失败只 warn 并保留下轮重试机会。未启用项目时清掉 `nestedCommit` 并静默。 |

## 测试与开发

```sh
pnpm install            # 新包加入 workspace 后更新 lockfile
pnpm test               # 全部包测试 + 发布脚本测试
pnpm pack:check
pnpm release:check
node --test packages/dsh-repo-guard/tests/*.test.mjs   # 只跑本包
```

测试用临时 git 仓（`git init` + 本地 commit）直接跑真实 `git`，不联网；插件测试覆盖项目开关默认关、根/子目录匹配（无前缀碰撞）、`loader/volatile-update` 与 `workspace-root/change` 的实时重同步。

## 文档

- 行为判据与配置字段：内置 skill `repo-guard`（`skill/SKILL.md`）、声明段与配置模板（`skill/TEMPLATE.md`）
- 设计、模块拆分、与旧工具对照、决策记录：`docs/DETAIL.md`
