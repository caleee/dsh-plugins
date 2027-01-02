import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { apply, Config, name, SKILL_DESCRIPTION, SKILL_FILE, SKILL_NAME, SKILL_RANK } from '../index.js'

function tmp(t, label = 'llm-wiki-plugin-') {
  const dir = mkdtempSync(join(tmpdir(), label))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function put(root, rel, text = '# x\n') {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
  return file
}

function snapshot(root) {
  const out = {}
  const walk = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(abs, entry.name), nextRel)
      else out[nextRel] = readFileSync(join(abs, entry.name), 'utf8')
    }
  }
  walk(root, '')
  return out
}

function makeAgent(id, cwd, { origin } = {}) {
  return {
    session: { id, header: { cwd, ...(origin ? { origin } : {}) } },
    injected: [],
    inject(message) { this.injected.push(message) },
  }
}

function mount(config, { initialAgents = [], options } = {}) {
  const handlers = new Map()
  const warnings = []
  const cwds = new Map()
  const agents = [...initialAgents]
  const providers = []
  let registry = null
  const ctx = {
    logger: { warn: (line) => warnings.push(String(line)) },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
    },
    inject(_deps, cb) { cb(ctx) },
    effect(fn) { return fn() },
    get(service) {
      if (service === 'workingDirectory') {
        return { get: (session) => cwds.get(session?.id) ?? session?.header?.cwd }
      }
      return undefined
    },
    tools: { include(reg) { registry = reg } },
    agents: {
      list: () => agents,
      get: (id) => agents.find((agent) => agent.session?.id === id),
    },
    skills: {
      registerProvider(factory) { providers.push(factory({ invalidate() {} })) },
    },
  }
  apply(ctx, config, options)
  return {
    ctx,
    agents,
    cwds,
    providers,
    warnings,
    get registry() { return registry },
    async emit(event, ...args) {
      let last
      for (const fn of handlers.get(event) ?? []) last = await fn(...args)
      return last
    },
  }
}

async function callTool(h, toolName, args, agent) {
  const tool = h.registry.get(toolName)
  assert.ok(tool, `tool ${toolName} is registered`)
  return JSON.parse(await tool.execute(args, { agent }))
}

function toolNames(h, agent) {
  return (h.registry.getAll(agent) ?? []).map((tool) => tool.name).sort()
}

test('plugin identity, Config defaults, and always-available bundled skill provider', async (t) => {
  assert.equal(name, 'dsh-llm-wiki')
  assert.deepEqual(Config({}).enabledProjects.get(), [])
  assert.deepEqual(Config({ enabledProjects: ['/a', '/b'] }).enabledProjects.get(), ['/a', '/b'])
  const root = tmp(t)
  const h = mount({ enabledProjects: [] })
  assert.equal(h.providers.length, 1, 'provider registered via skills.registerProvider')
  assert.equal(h.providers[0].name, 'dsh-llm-wiki')
  const list = await h.providers[0].list({ cwd: '/' })
  assert.equal(list.length, 1)
  const [candidate] = list
  assert.equal(candidate.name, SKILL_NAME)
  assert.equal(candidate.rank, SKILL_RANK)
  assert.equal(candidate.rank, 0)
  assert.equal(candidate.source, 'bundled')
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  const loaded = await h.providers[0].get(candidate, { cwd: root })
  assert.equal(loaded.path, SKILL_FILE)
  assert.equal(loaded.description, SKILL_DESCRIPTION)
  assert.ok(loaded.content.includes('# llm-wiki'))
  assert.ok(!loaded.content.startsWith('---'), 'frontmatter is stripped from runtime content')
  assert.equal(await h.providers[0].get({ name: 'other' }), undefined)
})

test('llm_wiki tool is gated by enabledProjects (parent covers child), volatile updates and workspace changes', async (t) => {
  const root = tmp(t)
  const outside = tmp(t, 'llm-wiki-outside-')
  put(root, 'docs/index.md', '# 首页\n')
  mkdirSync(join(root, 'packages', 'app'), { recursive: true })
  const agentInside = makeAgent('a', root)
  const agentOutside = makeAgent('b', outside)
  const config = { enabledProjects: [] }
  const h = mount(config, { initialAgents: [agentInside, agentOutside] })
  assert.deepEqual(toolNames(h, agentInside), [])
  assert.deepEqual(toolNames(h, agentOutside), [])

  config.enabledProjects = [root]
  await h.emit('loader/volatile-update')
  assert.deepEqual(toolNames(h, agentInside), ['llm_wiki'])
  assert.deepEqual(toolNames(h, agentOutside), [])

  const disabledCall = await callTool(h, 'llm_wiki', { action: 'lint' }, agentOutside)
  assert.equal(disabledCall.ok, false)
  assert.match(disabledCall.error, /未在当前项目启用/)

  h.cwds.set('b', join(root, 'packages', 'app'))
  await h.emit('session/event', agentOutside.session, { type: 'workspace-root/change' })
  assert.deepEqual(toolNames(h, agentOutside), ['llm_wiki'])

  h.cwds.set('b', outside)
  await h.emit('session/event', agentOutside.session, { type: 'workspace-root/change' })
  assert.deepEqual(toolNames(h, agentOutside), [])

  config.enabledProjects = []
  await h.emit('loader/volatile-update')
  assert.deepEqual(toolNames(h, agentInside), [])
  assert.deepEqual(h.warnings, [])
})

test('lint tool reports broken links, honors orphan/semantic flags, and never writes', async (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot = "docs"\n')
  put(root, 'docs/index.md', '# 首页\n[bad](missing.md)\n')
  put(root, 'docs/orphan.md', '# 孤儿\nTODO FIXME 过期\n')
  const config = { enabledProjects: [root] }
  const agent = makeAgent('a', join(root, 'docs'))
  const h = mount(config, { initialAgents: [agent] })
  assert.deepEqual(toolNames(h, agent), ['llm_wiki'])
  const before = snapshot(root)

  const basic = await callTool(h, 'llm_wiki', { action: 'lint' }, agent)
  assert.equal(basic.ok, false)
  assert.equal(basic.action, 'lint')
  assert.equal(basic.scanned, 2)
  assert.equal(basic.orphans, false)
  assert.equal(basic.semantic, false)
  assert.deepEqual(basic.problems, ['[断链] index.md → missing.md'])
  assert.match(basic.report, /—— 扫描 2 个 md \/ 问题 1$/)

  const full = await callTool(h, 'llm_wiki', { action: 'lint', orphans: true, semantic: true }, agent)
  assert.equal(full.orphans, true)
  assert.equal(full.semantic, true)
  assert.ok(full.problems.some((p) => p.includes('[孤儿] orphan.md')))
  assert.ok(full.problems.some((p) => p.includes('[过时] orphan.md')))
  assert.match(full.report, /（含语义层）（含孤儿检查）$/)

  const relaxed = await callTool(h, 'llm_wiki', { action: 'lint', maxChildren: 100 }, agent)
  assert.ok(relaxed.problems.some((p) => p.includes('[断链]')))

  assert.deepEqual(snapshot(root), before, 'lint must not modify the project')
  assert.deepEqual(h.warnings, [])
})

test('read-only drift tool uses the injected git runner and .llm-wiki.toml watches', async (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), `
    [site]
    root = "docs"
    [[drift.watch]]
    upstream = "ext-repos/pm/a"
    analysis = "docs/pm/a"
    paths = ["src"]
  `)
  mkdirSync(join(root, 'ext-repos', 'pm', 'a', 'src'), { recursive: true })
  mkdirSync(join(root, 'docs', 'pm', 'a'), { recursive: true })
  const times = new Map()
  const calls = []
  const runner = (args) => {
    calls.push(args)
    const path = args[1]
    return { ok: true, stdout: times.has(path) ? `${times.get(path)}\n` : '' }
  }
  const agent = makeAgent('a', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent], options: { gitRunner: runner } })
  const canonicalRoot = realpathSync(root)
  times.set(resolve(canonicalRoot, 'ext-repos/pm/a/src'), 105 * 86400)
  times.set(resolve(canonicalRoot, 'docs/pm/a'), 100 * 86400)
  const drifted = await callTool(h, 'llm_wiki', { action: 'drift' }, agent)
  assert.equal(drifted.ok, false)
  assert.equal(drifted.watches, 1)
  assert.equal(drifted.drifts, 1)
  assert.match(drifted.report, /\[漂移\] docs\/pm\/a 比上游 ext-repos\/pm\/a 落后 5 天（上游有更新）/)
  assert.match(drifted.report, /—— watch 1 项 \/ 漂移 1$/)
  assert.ok(calls.some((args) => args.includes('log') && args.includes('--format=%ct')))
  assert.ok(calls.some((args) => args[1] === resolve(canonicalRoot, 'ext-repos/pm/a/src')))
  assert.ok(calls.some((args) => args[1] === resolve(canonicalRoot, 'docs/pm/a')))

  times.set(resolve(canonicalRoot, 'docs/pm/a'), 105 * 86400)
  const synced = await callTool(h, 'llm_wiki', { action: 'drift' }, agent)
  assert.equal(synced.ok, true)
  assert.match(synced.report, /= docs\/pm\/a 与上游同步/)
  assert.deepEqual(h.warnings, [])
})

test('unknown action, malformed config and no watch configuration return clear results', async (t) => {
  const root = tmp(t)
  put(root, 'docs/index.md', '# 首页\n')
  const agent = makeAgent('a', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })
  const unknown = await callTool(h, 'llm_wiki', { action: 'site_build' }, agent)
  assert.equal(unknown.ok, false)
  assert.match(unknown.error, /未知 action/)
  const noWatch = await callTool(h, 'llm_wiki', { action: 'drift' }, agent)
  assert.equal(noWatch.ok, true)
  assert.match(noWatch.report, /未配置 drift\.watch/)

  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot = [\n')
  const broken = await callTool(h, 'llm_wiki', { action: 'lint' }, agent)
  assert.equal(broken.ok, false)
  assert.match(broken.error, /解析 \.llm-wiki\.toml 失败/)
})

test('tool remains available to subagent-origin sessions and exposes no site tools', async (t) => {
  const root = tmp(t)
  put(root, 'docs/index.md', '# 首页\n')
  const sub = makeAgent('s', root, { origin: 'subagent' })
  const h = mount({ enabledProjects: [root] }, { initialAgents: [sub] })
  assert.deepEqual(toolNames(h, sub), ['llm_wiki'])
  const result = await callTool(h, 'llm_wiki', { action: 'lint' }, sub)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'lint')
})

test('llm_wiki clean previews replace fixes by default and writes only with apply=true', async (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot = "docs"\n')
  put(root, 'docs/delivery/clean-rules.json', JSON.stringify({
    common: {
      replace: [{ pattern: 'ACME', repl: '公司', why: '统一称呼' }],
      report: [{ pattern: 'MT-[0-9]+', why: '内部编号' }],
    },
  }))
  const doc = put(root, 'docs/a.md', '# A\nACME 的入口\n')
  const agent = makeAgent('a', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })

  const preview = await callTool(h, 'llm_wiki', { action: 'clean', dir: 'docs' }, agent)
  assert.equal(preview.ok, false)
  assert.equal(preview.applied, false)
  assert.equal(preview.fixes.length, 1)
  assert.equal(preview.reports.length, 0)
  assert.equal(preview.pending, 1)
  assert.match(preview.report, /\[dry-run\] profile=external/)
  assert.match(preview.report, /待改·统一称呼/)
  assert.equal(readFileSync(doc, 'utf8'), '# A\nACME 的入口\n')

  const applied = await callTool(h, 'llm_wiki', { action: 'clean', dir: 'docs', apply: true }, agent)
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  assert.equal(applied.pending, 0)
  assert.match(applied.report, /\[apply\] profile=external/)
  assert.equal(readFileSync(doc, 'utf8'), '# A\n公司 的入口\n')

  const escaped = await callTool(h, 'llm_wiki', { action: 'clean', dir: 'docs', rules: '../rules.json' }, agent)
  assert.equal(escaped.ok, false)
  assert.match(escaped.error, /必须在项目根内/)
  assert.deepEqual(h.warnings, [])
})

test('llm_wiki export previews llms.txt and writes only with apply=true', async (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot = "docs"\n[export]\nllms_txt = true\n')
  put(root, 'docs/index.md', '# 首页\n\n[指南](guide.md)\n')
  put(root, 'docs/guide.md', '---\ndescription: 使用说明\n---\n# 指南\n')
  const agent = makeAgent('a', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })

  const preview = await callTool(h, 'llm_wiki', { action: 'export', summary: true }, agent)
  assert.equal(preview.ok, true)
  assert.equal(preview.applied, false)
  assert.equal(preview.out, 'docs/llms.txt')
  assert.match(preview.content, /- \[首页\]\(index\.md\)/)
  assert.match(preview.content, /- \[指南\]\(guide\.md\) — 使用说明/)
  assert.match(preview.report, /\[preview\] 将导出 docs\/llms\.txt/)
  assert.equal(readdirSync(join(root, 'docs')).includes('llms.txt'), false)

  const applied = await callTool(h, 'llm_wiki', { action: 'export', summary: true, apply: true }, agent)
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  assert.match(applied.report, /✓ 已导出 docs\/llms\.txt（2 条）/)
  assert.match(readFileSync(join(root, 'docs/llms.txt'), 'utf8'), /- \[指南\]\(guide\.md\) — 使用说明/)
  assert.deepEqual(h.warnings, [])
})

test('llm_wiki move previews, recomputes relative links, and applies only with apply=true', async (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot = "docs"\n')
  const index = put(root, 'docs/index.md', '# 首页\n[指南](guide/a.md)\n')
  const source = put(root, 'docs/guide/a.md', '# A\n[首页](../index.md) [B](sub/b.md)\n')
  put(root, 'docs/guide/sub/b.md', '# B\n')
  const agent = makeAgent('a', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })

  const preview = await callTool(h, 'llm_wiki', { action: 'move', src: 'docs/guide/a.md', dst: 'docs/notes/a.md' }, agent)
  assert.equal(preview.ok, true)
  assert.equal(preview.applied, false)
  assert.deepEqual(preview.touched.sort(), ['docs/index.md', 'docs/notes/a.md'])
  assert.match(preview.report, /\[dry-run\] 移动 docs\/guide\/a\.md → docs\/notes\/a\.md/)
  assert.equal(readFileSync(index, 'utf8'), '# 首页\n[指南](guide/a.md)\n')
  assert.equal(readFileSync(source, 'utf8'), '# A\n[首页](../index.md) [B](sub/b.md)\n')

  const applied = await callTool(h, 'llm_wiki', { action: 'move', src: 'docs/guide/a.md', dst: 'docs/notes/a.md', apply: true, noGit: true }, agent)
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  assert.equal(readFileSync(index, 'utf8'), '# 首页\n[指南](notes/a.md)\n')
  assert.match(readFileSync(join(root, 'docs/notes/a.md'), 'utf8'), /\[B\]\(\.\.\/guide\/sub\/b\.md\)/)
  assert.match(applied.report, /\[apply\] 移动 docs\/guide\/a\.md → docs\/notes\/a\.md/)

  const missing = await callTool(h, 'llm_wiki', { action: 'move', src: 'docs/none.md', dst: 'docs/x.md' }, agent)
  assert.equal(missing.ok, false)
  assert.match(missing.error, /源不存在/)
  assert.deepEqual(h.warnings, [])
})
