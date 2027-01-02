# @caleee/dsh-commit-message

DeepSeek Harness（DSH）**市场型**插件：内置 `commit-message` 提交规范 skill，并在**按仓库配置启用**后于 agent 成功执行 `git commit` 时自动推送该仓库。

- **提交规范**：插件自带 `skill/SKILL.md`（与 skills 仓 `commit-message` 同一套判据），通过 skill provider 以 runtime skill `commit-message` 注册，**始终可用**、不依赖外部 skills 仓或 Magpie 分发。DSH 内同名文件型 skill 存在时，插件用 rank `0` 优先（内置副本）。
- **提交后自动推送**：插件设置页（Plugins → Commit Message）展示**已配置的推送目录列表**，可从工作区快速添加或通过目录选择器添加，并可逐条移除。宿主把每个条目解析为其所在 git 仓库根；只有这些仓库在成功的 shell `git commit` 之后才会 `git push`；**默认全部关闭**。失败只在对话里提醒（子代理仅日志），不改变提交结果。
- **自包含、无第三方插件/外部 skills 依赖**：只用 Node 标准库、系统 `git` 命令（需在 `PATH`）与 DSH 官方 peer 包（`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`）。

## 安装（GitHub 分发，不发 npm 包）

```sh
# 固定 release tag（首次发布后）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-commit-message@<version>&path:/packages/dsh-commit-message"
# 固定 commit
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-commit-message"
# 本地开发 link
dsh plugin --profile <profile> add link:$PWD/packages/dsh-commit-message
# 移除
dsh plugin --profile <profile> remove @caleee/dsh-commit-message
```

安装/切换后重启对应 DSH 会话（或新建会话）使插件生效。本仓是 monorepo，Git 安装必须带 `path:/packages/dsh-commit-message`。配置核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config
```

## 类型与兼容性

- **市场型**（`package.json` 不设 `private`）：进入 `market/index.json`，首次发版后可通过市场安装。
- `engines.dsh`: `>=0.4.0-rc.2 <0.5.0`；`engines.node`: `^24.22.3 || >=26.13.1`。
- 需要本机 `git` 在 `PATH` 中（推送由插件通过 `git` 子进程执行）。

## 行为

1. **Skill**：`commit-message` 对所有项目可见（提交规范是通用能力，不受推送开关限制）。内容为 Conventional Commits：Type 英文、subject/body 中文、禁 emoji、subject 祈使句 ≤50 字（硬上限 72）、body 写 why；详见 [skill/SKILL.md](skill/SKILL.md)。
2. **监听提交**：`tools/result` 观察器只处理**成功的** shell 工具调用（`bash`/`shell`/`exec`/`run_shell`/`run_command`/`terminal`/`execute_command`，结果 `isError === false`），命令里含 `git commit`。它解析 `git -C <dir> commit`、`cd <dir> && git commit` 等目标目录（忽略 `grep "git commit"` / `echo` 这类引号提及；`bash -c ...` 等 wrapper 保守回退到会话 cwd），解析到 git 根目录后与 `pushRepos` 归一出的根目录比对。
3. **自动推送**：只对已启用仓库触发；同一仓库的 push 串行执行。
   - 有上游（`@{upstream}` 解析成功）→ `git -C <repo> push`
   - 无上游且存在 `origin` 远端 → `git -C <repo> push -u origin HEAD`
   - 无上游且无 `origin` → 记为失败（提示未配置 origin）
   - 不执行强制推送，不改写提交，不更改提交流程/命令本身。
4. **失败提醒**：推送失败时，主会话会收到一条 `steer` 消息（含仓库、分支、错误摘要与「手动推送」建议）；同一会话相同「仓库+错误」只提醒一次。子代理不 steer，只记 `logger.warn`。观察器自身出错也只 `warn`，绝不影响工具结果。

## 配置

`config.pushRepos: string[]`，默认 `[]`（不自动推送任何仓库）。经插件设置页（`plugins.bundle.config` / `plugins.row.config` 插槽）由 `configForms` 保存到 profile 的 cordis 配置；字段为 volatile，保存后即时生效。也可以在 profile 配置中手动指定（路径为绝对路径或仓库内目录，插件用 `git rev-parse --show-toplevel` 归一为仓库根）：

```yaml
- id: dsh-commit-message
  name: '@caleee/dsh-commit-message'
  config:
    pushRepos:
      - /absolute/path/to/repo
```

UI 提供：工作区快速添加按钮（写入该工作区路径）、已配置推送目录的显式列表（`pushRepos` 原始条目）与逐条移除、目录选择器添加其他目录、保存状态与只读提示。UI **不根据路径包含关系推断某个工作区是否已启用**（客户端不知道 git 根）；只有列表中的条目会生效，子目录条目会启用其所属仓库，父目录条目不会启用内部的独立嵌套仓库。详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 与 skills 仓 `commit-message` 的关系

- skills 仓的 `commit-message` 继续作为其他 agent（Claude/Codex 等）的通用 skill，不改动。
- DSH 中插件内置副本同名 `commit-message`，按 skill 发现规则 rank `0` 优先于文件型（runtime 250 / bundled 600）。
- 两份判据需人工保持同步；如后续调整提交规范，请同时更新 `skill/SKILL.md` 与 skills 仓。

## 开发

```sh
pnpm install
pnpm test                 # 全仓各包 + 发布脚本测试
pnpm pack:check           # 各包 npm pack --dry-run
pnpm release:check        # 版本 / CHANGELOG / tag / 市场一致性
```

- 入口：`index.js`（插件接线）、`lib.js`（纯函数 + 可注入 git runner）、`client.js`（浏览器设置页）。
- 测试：`tests/lib.test.mjs`、`tests/plugin.test.mjs`（`node --test`；lib 用注入 fake runner 离线验证，plugin 在系统临时目录用真实 `git` 创建本地 bare/work 仓并真实 push 到本地 bare 仓，不联网、不改用户仓库）。
- 新增/改动发布流程见仓库根 [docs/ADDING_PLUGIN.md](../../docs/ADDING_PLUGIN.md) 与 [docs/RELEASING.md](../../docs/RELEASING.md)。
