# @caleee/dsh-llm-wiki

> **Deprecated（已被取代）**：本项目已由 `@caleee/dsh-knowledge` 取代。后者是 agent 原生项目知识库（SQLite + FTS5 + 可选 sqlite-vec、事实/来源/双时态、语义关系、候选审核、CLI 与设置页）；`llm-wiki` skill 不再作为工作流入口，旧 docs 仅可按需用 `knowledge import-docs` 抽取候选。本包仅保留历史版本供回滚与只读参考，不删除已发布 tag；新项目请安装 `@caleee/dsh-knowledge`。站点/导航工具链归 `brain site`（VitePress-only）。

DeepSeek Harness（DSH）**市场型**插件：为 DSH 内置 `llm-wiki` 知识库治理 skill，并对**按项目启用**的项目提供 `llm_wiki` 工具：**lint**（P1 目录预算、断链、可选语义标记密度、可选孤儿页）、**drift**（`[[drift.watch]]` 上游/分析篇 git 提交时间比较），以及预览优先的 **clean**（出口层清洗）、**move**（移动稿件并重算相对链接）与 **export**（生成 llms.txt）。

- **检查只读，写操作先预览**：`lint`/`drift` 只读；`clean`/`move`/`export` 默认只返回预览，只有显式传 `apply: true` 才写盘。不做站点/导航构建、不调用 Python CLI；站点工具链由 `brain site`（VitePress）负责。
- **按项目启用**：插件设置页（Plugins → LLM Wiki）列出工作区目录；勾选的项目及其子目录（含新的工作区）可用 `llm_wiki` 工具。**默认全部关闭**，未启用项目只有内置 skill 可见。
- **自包含、零第三方插件/外部 skills 依赖**：只用 Node 标准库、系统 `git`（`drift` 与 `move` 的可选 `git mv` 需要，须在 `PATH`；`move` 失败会回退文件系统移动）与 DSH 官方 peer 包（`@deepseek-ai/dsh-tools`、`@deepseek-ai/schemastery`）。

> 当前为开发版 `0.0.0`，尚未发版；市场安装需首次 release 后使用 GitHub tag/commit。

## 安装（GitHub 分发，不发 npm 包）

```sh
# 固定 release tag（首次发布后）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-llm-wiki@<version>&path:/packages/dsh-llm-wiki"
# 固定 commit
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#<commit-sha>&path:/packages/dsh-llm-wiki"
# 本地开发 link
dsh plugin --profile <profile> add link:$PWD/packages/dsh-llm-wiki
# 移除
dsh plugin --profile <profile> remove @caleee/dsh-llm-wiki
```

安装/切换后重启对应 DSH 会话（或新建会话）使插件生效。本仓是 monorepo，Git 安装必须带 `path:/packages/dsh-llm-wiki`。配置核对：

```sh
dsh plugin --profile <profile> list
dsh --profile <profile> --dump-config
```

## 类型与兼容性

- **市场型**（`package.json` 不设 `private`）：进入 `market/index.json`，首次发版后可通过市场安装。
- `engines.dsh`: `>=0.4.0-rc.2 <0.5.0`；`engines.node`: `^24.22.3 || >=26.13.1`。
- `drift` 需要本机 `git` 在 `PATH` 中；`move` 默认先尝试 `git mv`，失败（含没有 git）时回退文件系统移动。`lint`/`clean`/`export` 纯 Node，不启动子进程。

## 行为

1. **Skill `llm-wiki`**：始终对所有项目可见（不受启用开关限制），来自 `skill/SKILL.md`（与 skills 仓 `llm-wiki` 同一套知识治理判据，已移除站点层内容）。DSH 内同名文件型 skill 存在时，插件用 rank `0` 优先（内置副本）。技能内容是规范：三层模型、决策账本、查询回填、文件大小/分页、写作清洁等。
2. **工具 `llm_wiki`**：仅当会话工作目录位于已启用目录（或其子目录）时注册。参数：
   - `action: "lint"`：按项目 `.llm-wiki.toml` 检查 `docs/`（`site.root`）的 P1 直接子项预算、Markdown 相对链接断链，以及可选的语义标记密度（`--semantic` 等价：`semantic: true` 或配置 `lint.semantic`）与孤儿页（`orphans: true` 或配置 `lint.orphans`）。`maxChildren` 可临时覆盖目录预算。
   - `action: "drift"`：读取 `[[drift.watch]]`，比较上游目录（可只取 `paths` 子路径）与本地分析篇的最近一次 git 提交时间，上游更新则报落后天数；缺失路径或无法读取 git 时间计入漂移。
   - `action: "clean"`：按规则 JSON 对目录内（跳过隐藏文件/目录）的 Markdown 做出口层清洗。`dir` 必须给出且与规则文件都在项目根内；`rules` 缺省取 `.llm-wiki.toml` 的 `clean.rules` 或 `docs/delivery/clean-rules.json`；`profile` 为 `external`（默认，`common`+`external`）或 `internal`（仅 `common`）。规则分 `replace`（命中后替换）与 `report`（只报告，永不自动改）。预览/应用都返回 `fixes`/`reports`/`pending`；有 `report` 或未应用的待改项时 `ok` 为 `false`。
   - `action: "move"`：移动文件或目录（`src`/`dst` 相对项目根或知识库根），并重算知识库内指向被移动项的 Markdown 相对链接（含目录链接尾斜杠）。默认预览；`apply: true` 才移动，默认先试 `git mv`（`noGit: true` 或 git 失败则回退 `rename`/`cp+rm`）。`touched` 列出链接被改写的文件（预览时按移动后的路径展示）。
   - `action: "export"`：生成 AI 出口 `llms.txt`；未配置 `export.llms_txt` 且未传 `llmsTxt: true` 时跳过并返回提示。`summary: true` 附摘要（frontmatter `description` 优先，其次首段）；`out` 默认 `docs/llms.txt`（须在项目根内）。默认预览，`apply: true` 才写盘。
   - 返回值是一个 JSON 字符串：`ok`、`action`、`root`、`report` 与结构化字段（lint：`scanned`/`problems`/`orphans`/`semantic`；drift：`watches`/`drifts`/`lines`/`details`；clean：`scanned`/`fixes`/`reports`/`pending`/`applied`；move：`moved`/`touched`/`moves`/`applied`；export：`out`/`count`/`content`/`applied` 或 `skipped`/`message`）。
3. **写操作安全边界**：`clean`/`move`/`export` 默认只预览（`apply` 默认 `false`），必须在用户审阅预览并明确同意后才传 `apply: true`；规则文件、目标目录、移动源/目标与导出路径都限制在项目根内。没有站点/导航/部署、`pdf` 或 human slash 命令；不调用 Python CLI 或 `brain`。
4. **项目门控**：路径包含判断以规范化绝对路径为准；配置父目录会启用其下子目录项目。技能始终可见，工具才受门控。

## 配置

`config.enabledProjects: string[]`，默认 `[]`（不启用任何项目）。经插件设置页（`plugins.bundle.config` / `plugins.row.config` 插槽）由 `configForms` 保存到 profile 的 cordis 配置；字段为 volatile，保存后即时生效（宿主监听 `loader/volatile-update`）。也可在 profile 配置中手动指定：

```yaml
- id: dsh-llm-wiki
  name: '@caleee/dsh-llm-wiki'
  config:
    enabledProjects:
      - /absolute/path/to/project
```

UI 提供：工作区快速添加按钮（写入该工作区路径）、已配置目录的显式列表与逐条移除、目录选择器添加其他目录、保存状态与只读提示。UI 只按**原始配置条目精确匹配**增删，不对工作区推断是否被父目录覆盖；宿主按路径包含关系判定生效范围。因此列表里可能只有父目录一个条目，而其下工作区也能用工具；要精确只启用某个子目录，先移除父目录条目再添加子目录。详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 与 skills 仓 `llm-wiki`、brain 的关系

- skills 仓的 `llm-wiki` 继续是跨 agent 的规范与 Python CLI 真源（`lint`/`drift` 等知识治理命令；站点命令已迁出，见下）；插件内置的是同一套 skill 文本副本，DSH 内同名候选用 rank `0` 优先。两份判据需人工保持同步。
- 本插件 `lib.js` 是 skills CLI 知识治理命令（`lint`/`drift`/`clean`/`move`/`export`）的 Node 移植（`.llm-wiki.toml` 解析、P1/断链/语义/孤儿、drift 时间比较、出口规则清洗、稿件移动与链接重算、llms.txt 导出），用于在 DSH 内不依赖 Python 也能完成治理与写操作；`pdf` 不在插件内。`move` 的目录链接按被移动目录前缀映射（同时保留尾斜杠），行为差异应与 skills 仓测试对照并同步。
- **站点层不在本插件**：MkDocs 已从 llm-wiki 移除，VitePress 站点工具链（`check-deps`/`build`/`serve`/`deploy`/`nav build`）由 `brain site` 提供；`pdf` 仍归 llm-wiki 的 Python CLI；tenant 的 `tz docs` 仍按职责转发到 `brain site`/`llm-wiki`。插件不调用 `brain`、不建站、不依赖 `llm-wiki` CLI。

## 开发

```sh
pnpm install
pnpm test                 # 全仓各包 + 发布脚本测试
pnpm pack:check           # 各包 npm pack --dry-run
pnpm release:check        # 版本 / CHANGELOG / tag / 市场一致性
```

- 入口：`index.js`（插件接线：skill provider、`llm_wiki` 工具、项目门控）、`lib.js`（纯函数：TOML 解析、配置、lint、drift、导出/移动/清洗与 git runner）、`client.js`（浏览器设置页）。
- 测试：`tests/lib.test.mjs`、`tests/plugin.test.mjs`（`node --test`；DOM 无关，全部临时目录；git runner 用注入 fake，不碰用户仓库、不联网）。
- 新增/改动发布流程见仓库根 [docs/ADDING_PLUGIN.md](../../docs/ADDING_PLUGIN.md) 与 [docs/RELEASING.md](../../docs/RELEASING.md)。
