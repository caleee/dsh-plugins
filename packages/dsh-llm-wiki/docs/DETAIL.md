# llm-wiki 插件详情

## 它解决什么

DSH 会话里经常需要按 llm-wiki 的既有判据检查、整理知识库（P1 目录预算、断链、可选的语义标记与孤儿页、上游分析漂移、出口清洗、稿件移动与 llms.txt 导出），但不必为此在 DSH 内拉起 Python CLI，也不应把站点构建混进知识检查。本插件提供两件事：

1. **Skill `llm-wiki`**：把瘦身后的 llm-wiki 规范（知识治理，不含站点层）作为 runtime skill 始终提供给 agent。
2. **工具 `llm_wiki`**：对设置页启用目录下的项目执行 `lint` / `drift` / `clean` / `move` / `export`。`lint`/`drift` 只读；`clean`/`move`/`export` 默认只返回预览，显式 `apply: true` 才写盘。插件不构建站点，不调用 Python CLI 或 `brain`。

## 架构

- `index.js`：插件入口（`export const name` / `Config` / `apply`）
  - `Config = Schema.object({ enabledProjects: Schema.array(Schema.string()).default([]).volatile() })`；`enabledProjectsOf()` 兼容 `.get()`。
  - `ctx.inject(['skills'])`：`ctx.effect(() => skillCtx.skills.registerProvider(() => provider))`；`list()` 始终返回一个 candidate（`source: 'bundled'`、`rank: 0`、`provider: 'dsh-llm-wiki'`、`locator: { name: 'llm-wiki' }`、`invocation: { modelInvocable: true, userInvocable: true }`）；`get(candidate)` 返回去 frontmatter 的正文与 `path: SKILL_FILE`。
  - `ctx.inject(['tools'])`：用 `AgentToolRegistry` 创建并注册 `llm_wiki` 工具（`toolCtx.tools.include(registry)`）。监听 `agent/created`、`session/event`（只处理 `workspace-root/change`）、`loader/volatile-update`，调用 `syncAgent(agent)` 按当前会话工作目录与 `enabledProjects` 设置 `registry.set(agent, ['llm_wiki'] | [])`。初始对 `agents.list()` 里已有 agent 同步一次。
  - `sessionCwd(ctx, session)`：优先取 `ctx.get('workingDirectory').get(session)`（宿主工作目录投影），回退 `session.header.cwd`。
  - 未启用/未知 action/配置解析失败/参数或路径错误/异常都返回 `{ ok: false, error: '...' }` 的 JSON 字符串，不抛到宿主。
  - **不注册**其他写工具、`tools/pre-execute` 守卫、slash 命令，也不实现站点工具或调用 Python/`brain`。`git` 仅用于 `drift` 与 `move` 的 `git mv` 尝试。
- `lib.js`：纯 ESM、无 DSH 依赖（内置 `git` runner 用 `node:child_process.execFileSync`，可注入 fake）。
  - TOML 子集：`parseToml` / `flattenConfig` 支持表头、数组表 `[[drift.watch]]`、字符串、布尔、整数/浮点、数组（含多行）、内联表与注释；不支持日期类型、多行字符串等，遇到无法识别的行返回解析错误，不静默忽略。
  - `loadWikiConfig(root)`：读 `<root>/.llm-wiki.toml`，无文件用默认值；合并默认值后展平为点分键；始终向 `lint.ignore` 追加 `.vitepress`（缺省或已有配置都会保证）；`watches = doc.drift?.watch ?? []`；返回 `{ root, tomlPath, exists, config, watches, parseError }`，解析失败时 `config` 为默认值，由调用方转为错误结果。
  - 根与路径：`resolveWikiRoot(cwd)` 与 Python CLI 相同按 `cwd` 向上、两轮标记（`.llm-wiki.toml` → `.git`）定位项目根并 `realpath`；`docsRootOf(root, cfg)` = `resolve(root, cfg['site.root'] || 'docs')`；`isPathWithin` 做包含判断（同路径或前缀 + 分隔符）；`isProjectEnabled(cwd, enabled)` 同时比较原路径和 canonical 路径（`realpathSync` 失败回退 `resolve`）。
  - 写操作纯函数：`pythonReplacementToJs`（Python `\1`/`\g<name>` → JS `$1`/`$<name>`，转义 `$`）、`compileCleanRule`（支持 `(?i/m/s)` 前缀与 `(?P<name>`）、`loadCleanRules`、`runClean`/`formatClean`、`runExport`/`formatExport`、`runMove`/`formatMove`。
- `client.js`：浏览器设置页，`window.__ModuleLoader__.load` 注册；`inject = ['slots','locale','configForms','workspaces','uiWorkspace']`；`ctx.configForms.get('dsh-llm-wiki')` 的 `settings.set('enabledProjects', next)` 写 volatile 配置；同时注册 `plugins.bundle.config`（key 包名）与 `plugins.row.config`（key `包名#dsh-llm-wiki`）。
- `skill/SKILL.md`：从 skills 仓瘦身后的 `llm-wiki/SKILL.md` 复制（含 DSH 工具使用说明段）；改动判据时需同步。frontmatter 的 `name/description` 由 provider 读取，正文剥掉 frontmatter。

## 工具 `llm_wiki`

| 参数 | 必填 | 说明 |
|---|---|---|
| `action` | 是 | `lint` / `drift` / `clean` / `move` / `export` |
| `semantic` | 否 | `lint`：同时做语义标记密度检查；配置 `lint.semantic` 为真时也生效 |
| `orphans` | 否 | `lint`：同时做孤儿页检查；配置 `lint.orphans` 为真时也生效（**默认关闭**） |
| `maxChildren` | 否 | `lint`：临时覆盖 `lint.max_children`（须为有限数字；否则忽略并退回配置值） |
| `dir` | `clean` 必填 | 待清洗目录（相对项目根，须在项目根内） |
| `rules` | 否 | `clean`：规则 JSON 路径（相对项目根，须在项目根内）；缺省取 `clean.rules` 或 `docs/delivery/clean-rules.json` |
| `profile` | 否 | `clean`：`external`（默认，`common`+`external`）或 `internal`（仅 `common`） |
| `apply` | 否 | `clean`/`move`/`export`：默认 `false`（只预览）；用户审阅预览并明确同意后传 `true` 才写盘 |
| `src` / `dst` | `move` 必填 | 源/目标路径（相对项目根或知识库根；源须存在，目标须不存在，且都在项目根内） |
| `noGit` | 否 | `move`：跳过 `git mv`，直接文件系统移动（默认先试 `git mv`，失败回退） |
| `summary` | 否 | `export`：每条附摘要（frontmatter `description` 优先，其次首段，最多 120 字符） |
| `llmsTxt` | 否 | `export`：启用 `llms.txt` 出口（默认取 `export.llms_txt`） |
| `out` | 否 | `export`：输出路径（默认 `docs/llms.txt`；相对项目根，须在项目根内） |

`host: 'independent'`；返回 `output.schema string` 渲染为单条 text。JSON 结构：

- lint：`{ ok, action: 'lint', root, scanned, problems, orphans, semantic, report }`；`ok = problems.length === 0`（无错误时）。`report` 逐行 `⚠ <problem>`，末尾 `—— 扫描 N 个 md / 问题 M`，按开关附「（含语义层）」「（含孤儿检查）」。
- drift：`{ ok, action: 'drift', root, watches, drifts, lines, details, report }`；`ok = watches === 0 || 所有 watch 为 in-sync`。`report` 逐行展示漂移/同步/警告，末尾 `—— watch N 项 / 漂移 M`。
- clean：`{ ok, action: 'clean', root, dir, profile, scanned, fixes, reports, applied, pending, report }`；`ok = pending === 0`，其中 `pending = reports.length + (applied ? 0 : fixes.length)`（有 `report` 命中时即便已应用也 `ok=false`）。
- move：`{ ok: true, action: 'move', root, src, dst, applied, moved, touched, moves, report }`；`moved` 是文件数，`touched` 是链接被改写的文件（相对项目根），`moves` 是旧→新路径对。
- export：`{ ok: true, action: 'export', root, docsRoot, out, count, applied, content, report }` 或未指定格式时 `{ ok: true, skipped: true, message, report }`。

## lint 判定（与瘦身后 Python CLI 对齐）

- **P1 目录预算**：对 docs 根及每个非忽略子目录，统计「非隐藏的普通文件 + 非隐藏且未被忽略的子目录」为直接子项；数量 `> max_children`（默认 24）的问题为 `[P1] <相对目录> 直接子项 N > M（需分组）`。隐藏项（`.` 开头）不计；被忽略目录整棵跳过。
- **断链**：对每个 Markdown 文件用 `[text](target)` 正则抽取相对链接，跳过 `http://`、`https://`、`mailto:`、`#` 与以 `/` 开头的根路径；查询串去掉；目标按**当前文件所在目录**解析（与 Python 一致），不存在的报 `[断链] <文件相对 docs 根> → <target>`。不校验锚点与大小写；不解析引用式链接、HTML `<a>`、代码块内会被误扫（与旧 CLI 同源的 Regex 局限）。
- **语义标记（可选）**：文件内 `待确认|TODO|FIXME|过期|已失效|待补` 命中数 ≥3 报 `[过时] <rel> 含 N 处待确认/过期标记（应清理或转成开放项）`。`semantic=true` 或配置 `lint.semantic=true` 才执行。
- **孤儿页（可选，默认关）**：按 Markdown 页面内链构图；指向目录的链接同时视为指向该目录 `index.md`；跳过所有 `index.md` 与 AGENTS.md/CLAUDE.md；没有任何页面链接到的其余 md 报 `[孤儿] <rel>（无页面链接它）`。`orphans=true` 或配置 `lint.orphans=true` 才执行。不区分站点导航可达性（已与站点层解耦）。
- **忽略规则**：`lint.ignore` 每项可匹配路径中任意一段（如 `archive` 跳过任意层级 archive 目录/文件）或相对 docs 根的路径前缀；默认 `.tmp`、`archive`、`node_modules`、`.git`，并自动加 `.vitepress`。

## drift 判定

- `[[drift.watch]]` 项：`upstream` 与 `analysis` 均为相对项目根的路径，必须存在；缺任一项直接计 `missing`。
- 若配置 `paths = [...]`：上游时间取每个子路径下最近一次提交时间（`git -C <sub> log -1 --format=%ct -- .`）的最大值；无 `paths` 时取 `upstream` 目录本身。分析篇时间取 `analysis` 目录最近一次提交。
- 读不到数字时间（没有提交、非 git 仓、路径错误、命令失败）→ 该 watch 计 `git-time-unavailable` 漂移；`gitLastCommit` 只接受纯数字输出；运行 `git` 默认 timeout 15s、maxBuffer 4MB，异常转 `{ ok:false }`，不会抛出。
- `tUp > tAn` → `[漂移] <analysis> 比上游 <upstream> 落后 <floor((tUp-tAn)/86400)> 天（上游有更新）`；否则 `= <analysis> 与上游同步`。
- 只比较 git 提交时间，不比较未提交文件内容；不访问网络、不执行 fetch/pull。

## clean：出口层清洗

- 规则 JSON 分 `common` 与（`profile=external` 时）`external` 两段，每段含 `replace` 与 `report` 数组；条目含 `pattern`、`repl`（`replace` 用）、`why`。正则按 Python 口味编译：前缀内联旗标 `i/m/s`、`(?P<name>` 命名组，替换串 `\1`/`\g<name>` 转为 JS 替换语法；`u` 前缀旗标被忽略，不支持的旗标报错。
- 只扫描 `dir` 下的 `.md`；任意路径段以 `.` 开头的文件或目录跳过（与 CLI 的隐藏判定一致），但 `scanned` 只统计实际处理的非隐藏文件。
- 逐行依次应用规则：`replace` 做链式替换，`report` 只检测；行变化累计到内存，`apply=true` 时整文件写回。`report` 命中永不自动改，`ok=false`。
- 预览（`apply` 缺省/false）绝不写盘；`report` 列出 `~ path:line [待改|已改·why] before → after` 与 `✗ path:line [需人工·why] text`，末尾 `[dry-run|apply] profile=... 扫描 N 篇：...`。
- `dir`、规则文件、规则路径都会先解析/规范化再检查必须位于项目根内；规则为空、JSON 非法、正则非法、目录不存在都抛错（由工具转为 `ok:false,error`）。

## export：llms.txt 出口

- 按 `docsRoot` 收集非忽略的 Markdown（与 lint 相同的 `collectMarkdown`）；每条 `- [标题](相对 docs 根的路径)`，标题取首个 `# ` 标题，缺省用文件名（去 `.md`）。
- 未启用的判定：`llmsTxt` 参数为 true 或配置 `export.llms_txt` 为真；两者都没有时返回 `skipped` 提示（不写盘）。
- `summary=true` 时附加 ` — 摘要`（frontmatter `description` 优先，其次首段，空白折叠，120 字符截断加 `…`）。
- 默认输出 `docs/llms.txt`；`out` 必须在项目根内。预览返回完整 `content` 与 `out` 路径；`formatExport` 预览只显示前 20 行与总行数提示。`apply=true` 才 `mkdir -p` 并写盘。

## move：移动稿件并重算链接

- 路径解析：`src`/`dst` 先按项目根解析，存在才回退按 `docsRoot`；源必须存在、目标必须不存在，且都不允许越出项目根；项目根自身、目录移入自身内部会被拒绝。
- 移动集合：文件为单对；目录递归出所有文件的旧→新映射。默认先尝试 `git -C <root> mv <src> <dst>`，失败（或 `noGit=true`）再用 `rename`，跨设备时 `cp + rm`。
- 链接重算：遍历 `docsRoot` 下所有 `.md`（跳过 `node_modules`/`.git`），用与 CLI 同源的 `](target#anchor)` 正则匹配（不改外链/mailto/tel/纯锚点）；链接语义按**移动前的父目录**解析，再映射到新绝对路径，最后相对新文件的父目录重算。文件移动做精确映射；**目录移动按目录前缀映射**（旧目录本身及其下任意路径→新目录），并保留原链接的目录尾斜杠（VitePress 依赖）。
- 预览（`apply=false`）只读取、按移动后的目标位置展示 `touched` 文件路径，不改磁盘；`apply=true` 才实际移动并写回被改链接的文件。`moves` 给出完整旧→新映射。

## 项目门控与 UI

- **客户端**：设置页读 `useSettings` 快照与 `useWorkspaces` 工作区列表；顶部说明、已启用目录列表（原始条目、逐条移除）、工作区快速添加按钮（精确路径加入/已添加禁用）、目录选择器添加其他目录、保存状态与只读提示。使用同步 ref 守卫避免并发保存互相覆盖。UI **只做原始条目精确增删**，不推断父目录覆盖关系；列表显示的是配置条目，实际生效由宿主路径包含判断决定。
- **宿主**：工具调用前重新按 `sessionCwd`（投影优先）+ `enabledProjects` 判断；父目录条目启用其下所有项目（含独立 workspace 子目录）。事件驱动的 `syncAgent` 在会话建立/工作区切换/volatile 配置保存后更新每个 agent 的可见工具列表；`enabledProjects` 为空时任何项目都不注册 `llm_wiki`。
- **Skill 不受门控**：即使所有项目关闭，`llm-wiki` skill 仍可被模型/用户调用。
- 子代理 session 没有特殊开关：工具同样按工作目录与启用目录决定可见性。

## 配置示例

profile 的 cordis 配置（由设置页写入，无需手改）：

```yaml
- id: dsh-llm-wiki
  name: '@caleee/dsh-llm-wiki'
  config:
    enabledProjects:
      - /Users/me/project-a
      - /Users/me/project-b
```

项目 `.llm-wiki.toml`（由被检查项目自己维护，与 skills CLI / brain site 共用）：

```toml
[site]
root = "docs"

[lint]
max_children = 24
broken_links = true
semantic = false
orphans = false
ignore = [".tmp", "archive", "node_modules", ".git"]

[export]
llms_txt = true

[clean]
rules = "docs/delivery/clean-rules.json"

[[drift.watch]]
upstream = "ext-repos/pm/a"
analysis = "docs/pm/a"
paths = ["src"]
```

## 与其他能力的关系

- **skills 仓 `llm-wiki` CLI**：仍是跨 agent 的规范与知识治理真源；插件是 `lint`/`drift`/`clean`/`move`/`export` 的 Node 移植，不接管 CLI、不改变其文件。`pdf`（mmdc）未移植，仍用 skills CLI。两边测试与行为需人工同步。
- **`brain site`**：负责 VitePress 站点工具链（`check-deps`/`build`/`serve`/`deploy`/`nav build`）。插件不调用、不实现站点能力；导航/侧栏新鲜度不在 llm-wiki lint。
- **`@caleee/dsh-project-steward`**：管工程文件系统与治理（AGENTS/README/index/`.agents` 计划/Git 策略/官方脚手架 recipe），不判断知识页质量与漂移、不做知识清洗。两者可在同一项目独立启用，互不写对方状态。
- **`@caleee/dsh-pipeline`**：任务流水线与计划续作；不提供 llm-wiki lint/drift/clean。`llm-wiki` skill 内的写作/知识判据可作为 pipeline 工作时的参考。
- **tenant `tz docs`**：继续按职责转发——站点命令到 `brain site`，知识治理到 `llm-wiki`；插件不调用该包装壳。

## 限制

- **没有站点能力**：没有 `check-deps`/`build`/`serve`/`deploy`/`nav build`；这些用 `brain site`。**没有 `pdf`**：用 skills CLI（mmdc）。只提供 `llms.txt` 一种出口（不生成其它 AI 格式）。
- `clean` 的 `scanned` 只计实际处理的非隐藏 `.md`；隐藏项被跳过；只支持 `common`/`external` 两种 profile；替换串只支持常用组引用（`\1`–`\9`、`\g<name>`），复杂 Python 替换语法（如函数调用）不支持。
- `move` 的链接重算是正则级：不解析引用式链接、HTML `<a>`、代码块文本；含未转义空格/括号的链接目标、URL 编码路径按字面处理；只重算 `docsRoot` 下 `.md`，不改其它文件；`git mv` 失败会静默回退文件系统移动（不保留 git 历史）。移动后写链接若中途失败不回滚已完成的移动/已写文件。
- TOML 解析是受控子集而非完整 TOML；只用项目里实际需要的键（site/lint/drift/export/clean 中可展平部分会被记录，插件读取 site/lint/drift/export/clean）。
- TOML 中 `lint.ignore` 不展开通配符；路径匹配是段名或前缀，不含 glob。
- `drift` 依赖系统 `git` 与完整 git 历史（浅克隆可能读不到最早时间）；不自动 fetch。
- 链接/语义/孤儿检查沿用 CLI 的正则与图规则，可能漏报引用式/HTML 链接，也可能在代码块文本中误报。
- 存续期间技能文本与 skills 仓副本需人工同步；插件内置的是副本。
- 写操作没有跨进程锁；同一工作区并发调用 `clean`/`move`/`export` 时需调用方自行串行。

## 测试

- `tests/lib.test.mjs`（23 用例）：TOML 解析/拒绝坏行、flatten、默认与覆盖、`.vitepress` 自动忽略、根定位优先 `.llm-wiki.toml`、skip 单段/前缀、P1 预算（隐藏/忽略/子目录）、断链（外链/锚点/查询）、语义阈值、孤儿页（含目录 index）、runLint 默认关孤儿与配置打开、自定义 docs root/ignore/maxChildren、drift（paths/缺失/同步/无法读）、enabledProjects volatile 归一与父子覆盖/兄弟拒绝；以及 Python 替换串转换、内联旗标与命名组编译、clean 预览/应用/report 不改/隐藏文件/根内限制/规则校验、export 预览/摘要/应用/跳过/根内限制、move 文件与目录预览/应用/链接重算/尾斜杠/目标校验。
- `tests/plugin.test.mjs`（9 用例）：插件身份/Config 默认值/skill provider 元数据与正文剥离、工具按 enabledProjects 父子门控 + volatile 更新 + 工作区切换、lint 报告与 orphans/semantic 选项且不写文件、drift 使用注入 runner、unknown action/坏配置/无 watch、子代理可用且只暴露 `llm_wiki`（无站点工具）、clean 预览/应用/越界拒绝、export 预览/应用、move 预览/应用/错误。
