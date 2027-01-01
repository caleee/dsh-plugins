# TEMPLATE.md — repo-guard 项目声明模板

把下面的两段声明粘进项目的 `AGENTS.md`（或等价常驻指令文件），并在项目根放 `.repo-guard.toml`。**这是常驻指针**：它保证 agent 每轮都能看到「这里有大小仓与外部只读仓」，从而按内置 skill `repo-guard` 的判据操作（判据已内置于 `@caleee/dsh-repo-guard`，无需外部 skill）。

> 只写**指针与取值**，不复制 skill 判据。

---

## 声明段模板（粘进 `AGENTS.md`）

```markdown
## 大小仓（repo-guard 声明）

> 本仓为大小仓双轨结构；判据见插件内置 skill `repo-guard`。

- **大仓**：本仓根目录（个人工作仓；逐文件跟踪小仓源码，小步提交）
- **小仓**：
  - `<path/a>/`：团队仓，工作分支 `dev-<user>`，local identity `<team-email>`
  - `<path/b>/`：同上
- **小仓确认**：默认不动；用户明确说提交/推送才弹选单确认（`ask_user_question`）
- **版本**：真源 `<台账路径>`；bump 命令 `<bump 命令>`；提交信息 `<type>: 摘要（vX.Y.Z）`
- **换行符**：小仓 `.gitattributes` 为 `* text=auto eol=lf`，`*.cmd` 例外 CRLF
- **快照**：小仓提交后同一轮补大仓快照（检查用 `repo-guard snapshot`，缺省 `--check`；补快照用 `repo-guard snapshot --apply --msg "<信息>"`；DSH 工具 `repo_guard` 用 `action:"snapshot", apply:true, msg:"…"`）
- **IDE**：Zed Git 面板为单仓视图，固定选大仓（`Select a repository…`）

## 外部仓只读治理（repo-guard 声明）

> 外部参考仓是**只读参考**（被调研仓，无提交权限）；取值 `.repo-guard.toml`，操作用 `repo-guard`（DSH 工具 `repo_guard`）。

- **物理只读**：整棵外部仓目录树（工作区＋`.git`）去写权限；解锁只走 `repo-guard unlock`（DSH：`repo_guard` 的 `action:"unlock"`），禁止手工 `chmod`。
- **钉生产分支**：本地同名分支 = `origin/<branch>`；映射以 `.repo-guard.toml` 的 `[ext]`／`[ext.branch]` 为准，新增外部仓默认 `[ext].default_branch`（缺省 `prd`）。
- **更新/清理**：`repo-guard update --apply`、`repo-guard pin --apply`、`repo-guard prune --apply`（缺省只预演）。
- **不原地构建/运行**：需要编译用 `repo-guard copy <仓>` 到可写副本（默认 `.repo-guard/work/<仓名>`）；查其他分支用 `git show origin/<branch>:<path>`。
- **检查**：`repo-guard status`。
```

---

## 配置模板（项目根 `.repo-guard.toml`）

```toml
# .repo-guard.toml — repo-guard 唯一配置
# [nested] 只在用到 snapshot 时需要；[ext] 只在用到外部仓治理时需要；两段可同时存在。
# 外部仓由「[ext].dir 下含 .git」自动发现，无需逐仓登记；分支覆写键相对项目根，含 [ext].dir 前缀。

[nested]
repos = ["services/<name-a>", "services/<name-b>"]

[ext]
dir = "ext-repos"          # 缺省 ext-repos
assets = ["nacos", "db"]   # 可选，仅展示
default_branch = "prd"     # 缺省 prd

[ext.branch]
"ext-repos/demo/example-repo" = "dev"
```

`[nested].repos` 每项须是含 `.git` 的嵌套仓（相对项目根的路径）。`[ext].assets` 是可选素材子目录列表，随整棵树一起锁，状态输出时显示，仅展示。`[ext.branch]` 按仓覆写生产分支，优先于 `[ext].default_branch`。改分支映射后跑 `repo-guard pin --apply` 收敛并重新上锁。

---

## 字段说明（`.repo-guard.toml`）

| 字段 | 取值／说明 |
|---|---|
| `[nested].repos` | 大仓内嵌小仓的相对路径列表（每项须是含 `.git` 的嵌套仓）；只在用到 `snapshot` 时需要 `[nested]` 段 |
| `[ext].dir` | 外部仓目录（相对项目根；缺省 `ext-repos`） |
| `[ext].assets` | 可选素材子目录列表（仅展示；随整棵树一起锁） |
| `[ext].default_branch` | 缺省生产分支（缺省 `prd`） |
| `[ext.branch]` 下 `"<相对路径>" = "<分支>"` | 按仓覆写生产分支；键为相对项目根路径（含 `[ext].dir` 前缀），优先于 `[ext].default_branch` |

## 字段说明（`AGENTS.md` 声明段）

| 字段 | 取值 |
|---|---|
| 大仓 | 外层仓根目录；说明其定位与提交节奏 |
| 小仓路径 | 每个内嵌独立仓的相对路径 |
| 主分支 | 远端主分支名（`main` 或 `master`，按团队平台） |
| 工作分支 | `dev-<user>`（每人一个，从主分支新建） |
| local identity | 团队要求的 `user.name` / `user.email` |
| 确认方式 | 默认「不动」；用户明确说提交/推送后走 `ask_user_question`（`AskUserQuestion`）选单 |
| 版本真源 | 项目声明的发布版本台账路径（如 `infra/<env>/versions.tsv`）；无台账的项目写「工件版本字段」 |
| bump 命令 | 递增台账版本的命令（如 `tz mt release bump <目标> [patch|minor|major]`） |
| 提交信息 | 小仓变体：`<type>: 摘要（vX.Y.Z）`；格式本体归宿主提交信息流程（如有） |
| 门禁 | 小仓提交前的构建/测试命令 |
| IDE | 默认 Zed；写明面板固定选大仓 |
| 快照 | 小仓提交后同一轮补大仓快照：CLI `repo-guard snapshot --apply --msg "<信息>"`；DSH 工具 `repo_guard` 的 `action:"snapshot", apply:true, msg:"…"` |
| 外部仓目录 | `[ext].dir`（缺省 `ext-repos`）；替换声明段中的 `.repo-guard.toml` 取值 |
| 外部仓分支映射 | 以 `.repo-guard.toml` 的 `[ext].default_branch` 与 `[ext.branch]` 为准 |
| 外部仓素材 | `[ext].assets`（可选，仅展示） |

---

## 状态与默认路径

| 用途 | 路径 |
|---|---|
| 唯一状态目录 | `<项目根>/.repo-guard/` |
| 锁例外清单 | `<项目根>/.repo-guard/modes.json` |
| 默认可写副本 | `<项目根>/.repo-guard/work/<仓名>` |

锁例外清单由 `repo-guard lock` 落盘、`repo-guard unlock` 读取并按原样还原（含非默认权限如 `444`；无清单时回落为「加回用户写位」）；可写副本由 `repo-guard copy <仓> [目标目录]` 生成，默认落在 `.repo-guard/work/<仓名>`。

---

## 根解析顺序

1. `--root DIR`（DSH 工具 `repo_guard` 的 `root` 参数等价）
2. 环境变量 `REPO_GUARD_ROOT`
3. 向上找 `.repo-guard.toml`
4. 向上找 `.git`
5. 当前目录

---

## 入口提示

- **CLI `repo-guard`**（安装后在 PATH）：`repo-guard <子命令>`。
- **DSH 工具 `repo_guard`**：参数 `action`（`snapshot` \| `status` \| `pin` \| `update` \| `prune` \| `lock` \| `unlock` \| `copy`）、可选 `apply`、`dryRun`、`noFetch`、`repos`、`msg`、`dest`、`root`；返回 JSON；与 CLI 等价。
- **内置 skill `repo-guard`**：由 `@caleee/dsh-repo-guard` 随包注册（frontmatter `name: repo-guard`，`user-invocable: true`）。

命令面（与内置 skill 一致）：

```text
公共旗标（命令前）：--root DIR / --json / --dry-run
repo-guard snapshot [--check | --apply --msg <信息>]
repo-guard status
repo-guard pin [仓…] [--apply] [--no-fetch]
repo-guard update [仓…] [--apply] [--no-fetch]
repo-guard prune [仓…] [--apply]
repo-guard lock [--dry-run]
repo-guard unlock [--dry-run]
repo-guard copy <仓> [目标目录]
```

- `-h`／`--help` 任意位置只打印帮助，不执行。
- 写操作默认预演：`pin`／`update`／`prune` 的变更与 `snapshot` 的补快照都需 `--apply` 才真正执行；`lock`／`unlock` 用 `--dry-run` 预演；`copy` 为显式复制；`--dry-run` 阻止一切变更。
- `snapshot` 的 `--check` 为缺省；存在待同步小仓时退出码 1；`--check` 与 `--apply` 互斥。
- DSH 主会话对已锁定外部仓调用写类工具（`write`／`edit`／`apply_patch` 等）会被插件硬门拦截（deny）；用 `repo_guard` 的 `action:"unlock"` 显式解锁，或 `action:"copy"` 取可写副本；不绕过、不改用 shell 写。回合结束若本轮有嵌套小仓提交且大仓快照待同步，插件提醒用 `repo_guard` 的 `action:"snapshot", apply:true, msg:"…"` 同轮补快照。

---

## 可选：项目级检查命令

若项目有统一脚本（`tz`／`make`／`pnpm`），可在声明段补一行：

```markdown
- **门禁**：小仓提交前运行 `<命令>`；换行符体检 `<命令>`
```

---

## 迁移：旧配置不再识别

`@caleee/dsh-repo-guard` 不再识别旧配置文件、旧配置节、旧环境变量、旧状态目录与旧命令名。请按本 TEMPLATE 改写项目根 `.repo-guard.toml`，并把 `AGENTS.md` 中的旧声明段替换为上面的「大小仓（repo-guard 声明）」与「外部仓只读治理（repo-guard 声明）」两段。

| 旧 | 新 |
|---|---|
| `.nested-repos.toml` 的 `[snapshot].repos` | `.repo-guard.toml` 的 `[nested].repos` |
| `.ext-repo-guard.toml` 的 `[root].dir` | `.repo-guard.toml` 的 `[ext].dir` |
| `[root].assets` | `[ext].assets` |
| `[defaults].branch` | `[ext].default_branch` |
| `[repo."<相对路径>"].branch` | `[ext.branch] "<相对路径>" = "<分支>"` |
| 环境变量 `EXT_REPO_GUARD_ROOT` | 环境变量 `REPO_GUARD_ROOT`（或 `--root DIR`） |
| 状态目录 `.ext-repo-guard/`（`modes.json`、`work/`） | `.repo-guard/`（`.repo-guard/modes.json`、`.repo-guard/work/<仓名>`） |
| 命令 `cli/nested-repos`、`cli/ext-repo-guard`、`nested-repos`、`ext-repo-guard` | `repo-guard`（DSH 工具 `repo_guard`） |
| 旧 skill `nested-repos`、`ext-repo-guard` | 内置 skill `repo-guard` |
