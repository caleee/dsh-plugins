# llm-wiki 插件详情

## 它解决什么

DSH 会话里经常需要按 llm-wiki 的既有判据检查知识库（P1 目录预算、断链、可选的语义标记与孤儿页、上游分析漂移），但不必为此在 DSH 内拉起 Python CLI，也不应把站点构建混进知识检查。本插件提供两件事：

1. **Skill `llm-wiki`**：把瘦身后的 llm-wiki 规范（知识治理，不含站点层）作为 runtime skill 始终提供给 agent。
2. **只读工具 `llm_wiki`**：对设置页启用目录下的项目，执行 `lint` / `drift` 两类只读检查，返回可读报告与结构化 JSON，用于 agent 判断和继续修改；插件自身不写任何文件。

## 架构

- `index.js`：插件入口（`export const name` / `Config` / `apply`）
  - `Config = Schema.object({ enabledProjects: Schema.array(Schema.string()).default([]).volatile() })`；`enabledProjectsOf()` 兼容 `.get()`。
  - `ctx.inject(['skills'])`：`ctx.effect(() => skillCtx.skills.registerProvider(() => provider))`；`list()` 始终返回一个 candidate（`source: 'bundled'`、`rank: 0`、`provider: 'dsh-llm-wiki'`、`locator: { name: 'llm-wiki' }`、`invocation: { modelInvocable: true, userInvocable: true }`）；`get(candidate)` 返回去 frontmatter 的正文与 `path: SKILL_FILE`。
  - `ctx.inject(['tools'])`：用 `AgentToolRegistry` 创建并注册 `llm_wiki` 工具（`toolCtx.tools.include(registry)`）。监听 `agent/created`、`session/event`（只处理 `workspace-root/change`）、`loader/volatile-update`，调用 `syncAgent(agent)` 按当前会话工作目录与 `enabledProjects` 设置 `registry.set(agent, ['llm_wiki'] | [])`。初始对 `agents.list()` 里已有 agent 同步一次。
  - `sessionCwd(ctx, session)`：优先取 `ctx.get('workingDirectory').get(session)`（宿主工作目录投影），回退 `session.header.cwd`。
  - 未启用/未知 action/配置解析失败/异常都返回 `{ ok: false, error: '...' }` 的 JSON 字符串，不抛到宿主。
  - **不注册**任何写工具、`tools/pre-execute` 守卫、slash 命令，也不调用 Python/`brain`/站点工具。
- `lib.js`：纯 ESM、无 DSH 依赖（内置 `git` runner 用 `node:child_process.execFileSync`，可注入 fake）。
  - TOML 子集：`parseToml` / `flattenConfig` 支持表头、数组表 `[[drift.watch]]`、字符串、布尔、整数/浮点、数组（含多行）、内联表与注释；不支持日期类型、多行字符串等，遇到无法识别的行返回解析错误，不静默忽略。
  - `loadWikiConfig(root)`：读 `<root>/.llm-wiki.toml`，无文件用默认值；合并默认值后展平为点分键；始终向 `lint.ignore` 追加 `.vitepress`（缺省或已有配置都会保证）；`watches = doc.drift?.watch ?? []`；返回 `{ root, tomlPath, exists, config, watches, parseError }`，解析失败时 `config` 为默认值，由调用方转为错误结果。
  - 根与路径：`resolveWikiRoot(cwd)` 与 Python CLI 相同按 `cwd` 向上、两轮标记（`.llm-wiki.toml` → `.git`）定位项目根并 `realpath`；`docsRootOf(root, cfg)` = `resolve(root, cfg['site.root'] || 'docs')`；`isPathWithin` 做包含判断（同路径或前缀 + 分隔符）；`isProjectEnabled(cwd, enabled)` 同时比较原路径和 canonical 路径（`realpathSync` 失败回退 `resolve`）。
- `client.js`：浏览器设置页，`window.__ModuleLoader__.load` 注册；`inject = ['slots','locale','configForms','workspaces','uiWorkspace']`；`ctx.configForms.get('dsh-llm-wiki')` 的 `settings.set('enabledProjects', next)` 写 volatile 配置；同时注册 `plugins.bundle.config`（key 包名）与 `plugins.row.config`（key `包名#dsh-llm-wiki`）。
- `skill/SKILL.md`：从 skills 仓瘦身后的 `llm-wiki/SKILL.md` 复制；改动判据时需同步。frontmatter 的 `name/description` 由 provider 读取，正文剥掉 frontmatter。

## 工具 `llm_wiki`

| 参数 | 必填 | 说明 |
|---|---|---|
| `action` | 是 | `lint` 或 `drift` |
| `semantic` | 否 | `lint`：同时做语义标记密度检查；配置 `lint.semantic` 为真时也生效 |
| `orphans` | 否 | `lint`：同时做孤儿页检查；配置 `lint.orphans` 为真时也生效（**默认关闭**） |
| `maxChildren` | 否 | `lint`：临时覆盖 `lint.max_children`（须为有限数字；否则忽略并退回配置值） |

`host: 'independent'`；返回 `output.schema string` 渲染为单条 text。JSON 结构：

- lint：`{ ok, action: 'lint', root, scanned, problems, orphans, semantic, report }`；`ok = problems.length === 0`（无错误时）。`report` 逐行 `⚠ <problem>`，末尾 `—— 扫描 N 个 md / 问题 M`，按开关附「（含语义层）」「（含孤儿检查）」。
- drift：`{ ok, action: 'drift', root, watches, drifts, lines, details, report }`；`ok = watches === 0 || 所有 watch 为 in-sync`。`report` 逐行展示漂移/同步/警告，末尾 `—— watch N 项 / 漂移 M`。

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

## 项目门控与 UI

- **客户端**：设置页读 `useSettings` 快照与 `useWorkspaces` 工作区列表；顶部说明、已启用目录列表（原始条目、逐条移除）、工作区快速添加按钮（精确路径加入/已添加禁用）、目录选择器添加其他目录、保存状态与只读提示。使用同步 ref 守卫避免并发保存互相覆盖。UI **只做原始条目精确增删**，不推断父目录覆盖关系；列表显示的是配置条目，实际生效由宿主路径包含判断决定。
- **宿主**：工具调用前重新按 `sessionCwd`（投影优先）+ `enabledProjects` 判断；父目录条目启用其下所有项目（含独立 workspace 子目录）。事件驱动的 `syncAgent` 在会话建立/工作区切换/volatile 配置保存后更新每个 agent 的可见工具列表；`enabledProjects` 为空时任何项目都不注册 `llm_wiki`。
- **Skill 不受门控**：即使所有项目关闭，`llm-wiki` skill 仍可被模型/用户调用。
- 子代理 session 没有特殊开关：只读工具同样按工作目录与启用目录决定可见性。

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

[[drift.watch]]
upstream = "ext-repos/pm/a"
analysis = "docs/pm/a"
paths = ["src"]
```

## 与其他能力的关系

- **skills 仓 `llm-wiki` CLI**：仍是规范与知识治理（`lint`/`drift`/`export`/`pdf`/`move`/`clean`）的真源；本插件是只读 `lint`/`drift` 的 Node 移植，不接管 CLI，不改变其文件。
- **`brain site`**：负责 VitePress 站点工具链（`check-deps`/`build`/`serve`/`deploy`/`nav build`）。插件不调用、不实现站点能力；导航/侧栏新鲜度不再属于 llm-wiki lint。
- **`@caleee/dsh-project-steward`**：管工程文件系统与治理（AGENTS/README/index/`.agents` 计划/Git 策略/官方脚手架 recipe）；不判断知识页质量与漂移。两者可在同一项目独立启用，互不写对方状态。
- **`@caleee/dsh-pipeline`**：任务流水线与计划续作；不提供 llm-wiki lint/drift。`llm-wiki` skill 内的写作/知识判据可作为 pipeline 工作时的参考。

## 限制

- 这是 llm-wiki 的**只读子集**：没有 `export`/`pdf`/`move`/`clean` 写操作，也没有站点/导航/部署；需要这些时用 skills CLI/brain site。
- TOML 解析是受控子集而非完整 TOML；只用项目里实际需要的键（site/lint/drift/export/pdf/clean 中可展平部分会被记录，但插件仅读取 site/lint/drift）。
- TOML 中 `lint.ignore` 不展开通配符；路径匹配是段名或前缀，不含 glob。
- `drift` 依赖系统 `git` 与完整 git 历史（浅克隆可能读不到最早时间）；不自动 fetch。
- 链接/语义/孤儿检查沿用 CLI 的正则与图规则，可能漏报引用式/HTML 链接，也可能在代码块文本中误报。
- 存续期间技能文本与 skills 仓副本需人工同步；插件内置的是副本。

## 测试

- `tests/lib.test.mjs`（16 用例）：TOML 解析/拒绝坏行、flatten、默认与覆盖、`.vitepress` 自动忽略、根定位优先 `.llm-wiki.toml`、skip 单段/前缀、P1 预算（隐藏/忽略/子目录）、断链（外链/锚点/查询）、语义阈值、孤儿页（含目录 index）、runLint 默认关孤儿与配置打开、自定义 docs root/ignore/maxChildren、drift（paths/缺失/同步/无法读）、enabledProjects volatile 归一与父子覆盖/兄弟拒绝。
- `tests/plugin.test.mjs`（6 用例）：插件身份/Config 默认值/skill provider 元数据与正文剥离、工具按 enabledProjects 父子门控 + volatile 更新 + 工作区切换、只读 lint 报告与 orphans/semantic 选项且不写文件、只读 drift 使用注入 runner、未知 action/坏配置/无 watch、子代理可用且只暴露 `llm_wiki`（无写工具/无站点工具）。
