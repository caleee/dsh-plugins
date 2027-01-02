import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  apply, Config, KnowledgeBrowserService, name, SKILL_DESCRIPTION, SKILL_FILE, SKILL_NAME, SKILL_RANK, TOOL_NAMES, REMINDER_COOLDOWN_MS,
  REMOTE_MARKER, REMOTE_NAMESPACE,
} from '../index.js'

function tmp(t, label = 'knowledge-plugin-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), label)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeAgent(id, cwd, { origin } = {}) {
  return {
    session: { id, header: { cwd, ...(origin ? { origin } : {}) } },
    steered: [],
    injected: [],
    steer(message) { this.steered.push(message) },
    inject(message) { this.injected.push(message) },
  }
}

function mount(config, { initialAgents = [] } = {}) {
  const handlers = new Map()
  const warnings = []
  const cwds = new Map()
  const agents = [...initialAgents]
  const providers = []
  const provided = new Map()
  let registry = null
  let invalidations = 0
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
      if (service === 'workingDirectory') return { get: (session) => cwds.get(session?.id) ?? session?.header?.cwd }
      return undefined
    },
    tools: { include(reg) { registry = reg } },
    agents: {
      list: () => agents,
      get: (id) => agents.find((agent) => agent.session?.id === id),
    },
    skills: {
      registerProvider(factory) { providers.push(factory({ invalidate() { invalidations += 1 } })) },
    },
    provide(key, value) { provided.set(key, value) },
  }
  apply(ctx, config, {})
  return {
    ctx, agents, cwds, providers, provided, warnings,
    get registry() { return registry },
    get invalidations() { return invalidations },
    async emit(event, ...args) {
      let last
      for (const fn of handlers.get(event) ?? []) last = await fn(...args)
      return last
    },
  }
}

function toolNames(h, agent) {
  return (h.registry.getAll(agent) ?? []).map((tool) => tool.name).sort()
}

async function callTool(h, toolName, args, agent) {
  const tool = h.registry.get(toolName)
  assert.ok(tool, `tool ${toolName} is registered`)
  return JSON.parse(await tool.execute(args, { agent }))
}

test('identity, Config defaults, and always-available bundled skill', async (t) => {
  assert.equal(name, 'dsh-knowledge')
  const defaults = Config({})
  assert.deepEqual(defaults.enabledProjects.get(), [])
  assert.equal(defaults.embeddingBaseUrl.get(), '')
  assert.equal(defaults.embeddingApiKey.get(), '')
  assert.equal(defaults.embeddingModel.get(), '')
  assert.equal(defaults.embeddingDimensions.get(), '')
  assert.equal(Config({ embeddingDimensions: 8 }).embeddingDimensions.get(), 8)
  assert.deepEqual(Config({ enabledProjects: ['/a', '/b'] }).enabledProjects.get(), ['/a', '/b'])

  const root = tmp(t)
  const h = mount({ enabledProjects: [] })
  assert.equal(h.providers.length, 1)
  assert.equal(h.providers[0].name, 'dsh-knowledge')
  const list = await h.providers[0].list({ cwd: root })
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
  assert.ok(loaded.content.includes('# knowledge'))
  assert.ok(!loaded.content.startsWith('---'))
  assert.equal(await h.providers[0].get({ name: 'other' }), undefined)
})

test('tools are gated by enabledProjects and resynced on volatile updates and workspace changes', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, '.git'))
  const other = tmp(t)
  const a = makeAgent('a', root)
  const b = makeAgent('b', other)
  const config = { enabledProjects: [root] }
  const h = mount(config, { initialAgents: [a, b] })
  assert.equal(h.warnings.length, 0, `unexpected warnings: ${h.warnings.join(' | ')}`)
  assert.deepEqual(toolNames(h, a), [...TOOL_NAMES].sort())
  assert.deepEqual(toolNames(h, b), [])

  const [anyTool] = h.registry.getAll(a)
  assert.equal(typeof anyTool.execute, 'function')
  assert.equal(typeof anyTool.output.render, 'function')
  assert.equal(anyTool.output.schema.type, 'string')
  assert.equal(anyTool.host, 'independent')

  // Disabled project: tools refuse even if called directly, read tools report NOT_INITIALIZED only when enabled.
  const denied = await callTool(h, 'knowledge_search', { query: 'x' }, b)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /未在当前项目启用/)

  // A configured enabled parent directory covers a nested agent cwd.
  const nested = join(root, 'sub', 'dir')
  mkdirSync(nested, { recursive: true })
  h.cwds.set('a', nested)
  await h.emit('loader/volatile-update')
  assert.deepEqual(toolNames(h, a), [...TOOL_NAMES].sort())
  assert.ok(h.invalidations >= 1, 'skill provider invalidated on volatile update')

  // Volatile config change removes a from access; workspace-root change adds it back for an enabled path.
  config.enabledProjects = [other]
  await h.emit('loader/volatile-update')
  assert.deepEqual(toolNames(h, a), [])
  assert.deepEqual(toolNames(h, b), [...TOOL_NAMES].sort())
  h.cwds.set('a', other)
  await h.emit('session/event', a.session, { type: 'workspace-root/change' })
  assert.deepEqual(toolNames(h, a), [...TOOL_NAMES].sort())
  // The skill remains discoverable while the project is disabled.
  assert.equal(h.providers.length, 1)
  assert.equal((await h.providers[0].list({ cwd: root })).length, 1)
})

test('write/search/get/history/export tool flow persists in the project knowledge DB', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, '.git'))
  const agent = makeAgent('s1', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })

  const before = await callTool(h, 'knowledge_search', { query: 'Fastify' }, agent)
  assert.equal(before.ok, false)
  assert.equal(before.code, 'NOT_INITIALIZED')

  const entity = { type: 'decision', name: 'Web 框架', aliases: ['服务框架'] }
  const write = await callTool(h, 'knowledge_write', {
    entity,
    fact: {
      entity, predicate: 'chosen', value: 'Fastify', detail: '为了低开销与插件生态',
      source: { kind: 'manual', locator: 'adr:1', excerpt: '采用 Fastify' },
    },
  }, agent)
  assert.equal(write.ok, true, JSON.stringify(write))
  assert.equal(write.created.facts.length, 1)
  const factId = write.facts[0]

  assert.ok(readFileSync(join(root, '.agents', 'knowledge', 'knowledge.db')))

  const search = await callTool(h, 'knowledge_search', { query: 'Fastify', mode: 'auto' }, agent)
  assert.equal(search.ok, true)
  assert.equal(search.total, 1)
  assert.equal(search.results[0].value, 'Fastify')
  assert.equal(search.vector.status, 'disabled')
  assert.equal(search.results[0].sources.length, 1)

  const got = await callTool(h, 'knowledge_get', { id: factId, include: ['sources', 'history'] }, agent)
  assert.equal(got.ok, true)
  assert.equal(got.fact.id, factId)
  assert.equal(got.fact.value, 'Fastify')

  const history = await callTool(h, 'knowledge_history', { factId }, agent)
  assert.equal(history.ok, true)
  assert.ok(history.history.length >= 1)

  const exported = await callTool(h, 'knowledge_export', { out: '.agents/knowledge/export' }, agent)
  assert.equal(exported.ok, true)
  const markdown = readFileSync(exported.out ?? join(root, '.agents', 'knowledge', 'export', 'knowledge-export.md'), 'utf8')
  assert.match(markdown, /Fastify/)

  const status = await callTool(h, 'knowledge_reindex', { action: 'status' }, agent)
  assert.equal(status.ok, true)
  assert.equal(status.counts.facts, 1)

  // Regression: reindex must resolve the initialized project root from a nested agent cwd.
  const nested = join(root, 'nested', 'agent')
  mkdirSync(nested, { recursive: true })
  h.cwds.set('s1', nested)
  await h.emit('loader/volatile-update')
  const nestedStatus = await callTool(h, 'knowledge_reindex', { action: 'status' }, agent)
  assert.equal(nestedStatus.ok, true)
  assert.equal(nestedStatus.counts.facts, 1)

  // Auto-init resolves the explicitly enabled project root rather than cwd or
  // an enclosing .git repository. Case 1: non-git enabled directory, nested cwd.
  const plain = tmp(t, 'knowledge-plain-')
  const plainDeep = join(plain, 'a', 'b')
  mkdirSync(plainDeep, { recursive: true })
  const plainAgent = makeAgent('p1', plainDeep)
  const plainH = mount({ enabledProjects: [plain] }, { initialAgents: [plainAgent] })
  const plainWrite = await callTool(plainH, 'knowledge_write', {
    entity: { type: 'concept', name: 'Plain KB' },
    fact: { predicate: 'is', value: 'plain', source: { kind: 'manual', locator: 'plain:1' } },
  }, plainAgent)
  assert.equal(plainWrite.ok, true, JSON.stringify(plainWrite))
  assert.ok(existsSync(join(plain, '.agents', 'knowledge', 'knowledge.db')))
  assert.equal(existsSync(join(plainDeep, '.agents', 'knowledge', 'knowledge.db')), false)

  // Case 2: enabled entry is a subdirectory of a git repo that already has its
  // own DB; the child project must get its own DB, not attach to the outer one.
  const outer = tmp(t, 'knowledge-outer-')
  const child = join(outer, 'sub')
  const childDeep = join(child, 'deep')
  mkdirSync(join(outer, '.git'), { recursive: true })
  mkdirSync(childDeep, { recursive: true })
  const outerAgent = makeAgent('o1', outer)
  const outerH = mount({ enabledProjects: [outer] }, { initialAgents: [outerAgent] })
  const outerWrite = await callTool(outerH, 'knowledge_write', {
    entity: { type: 'concept', name: 'Outer KB' },
    fact: { predicate: 'is', value: 'OuterOnlyToken', source: { kind: 'manual', locator: 'outer:1' } },
  }, outerAgent)
  assert.equal(outerWrite.ok, true, JSON.stringify(outerWrite))
  const childAgent = makeAgent('c1', childDeep)
  const childH = mount({ enabledProjects: [child] }, { initialAgents: [childAgent] })
  // Before the enabled child is initialized, every read-side tool, browser and
  // hook must treat it as uninitialized and never fall back to the outer DB.
  const pendingAgent = makeAgent('c0', childDeep)
  const pendingH = mount({ enabledProjects: [child] }, { initialAgents: [pendingAgent] })
  for (const [name, args] of [
    ['knowledge_search', { query: 'OuterOnlyToken', mode: 'fts' }],
    ['knowledge_get', { entity: 'Outer KB' }],
    ['knowledge_consolidate', { action: 'list' }],
    ['knowledge_history', { limit: 5 }],
    ['knowledge_export', { out: '.agents/knowledge/export' }],
    ['knowledge_reindex', { action: 'status' }],
  ]) {
    const result = await callTool(pendingH, name, args, pendingAgent)
    assert.equal(result.ok, false, `${name} must not use the outer DB`)
    assert.equal(result.code, 'NOT_INITIALIZED', `${name} must report NOT_INITIALIZED`)
  }
  const pendingService = pendingH.provided.get(`remote:${REMOTE_NAMESPACE}`)
  const pendingOverview = await pendingService.overview({ project: child })
  assert.equal(pendingOverview.ok, true)
  assert.equal(pendingOverview.initialized, false)
  assert.equal(pendingOverview.projectRoot, child)
  assert.equal(pendingOverview.counts, null)
  const pendingBrowse = await pendingService.browse({ project: child, query: 'OuterOnlyToken' })
  assert.equal(pendingBrowse.initialized, false)
  assert.equal(pendingBrowse.total, 0)
  assert.equal(existsSync(join(child, '.agents', 'knowledge', 'knowledge.db')), false)
  const childWrite = await callTool(childH, 'knowledge_write', {
    entity: { type: 'concept', name: 'Child KB' },
    fact: { predicate: 'is', value: 'ChildOnlyToken', source: { kind: 'manual', locator: 'child:1' } },
  }, childAgent)
  assert.equal(childWrite.ok, true, JSON.stringify(childWrite))
  assert.ok(existsSync(join(child, '.agents', 'knowledge', 'knowledge.db')))
  const outerSearch = await callTool(outerH, 'knowledge_search', { query: 'ChildOnlyToken', mode: 'fts' }, outerAgent)
  assert.equal(outerSearch.total, 0)
  const childSearch = await callTool(childH, 'knowledge_search', { query: 'ChildOnlyToken', mode: 'fts' }, childAgent)
  assert.equal(childSearch.total, 1)
})

test('bundled skill and package docs match tool enums and use neutral embedding examples', async () => {
  const h = mount({ enabledProjects: [] })
  const skill = readFileSync(SKILL_FILE, 'utf8')
  const pkgDir = dirname(dirname(SKILL_FILE))
  const docs = [
    skill,
    readFileSync(join(pkgDir, 'README.md'), 'utf8'),
    readFileSync(join(pkgDir, 'index.js'), 'utf8'),
    readFileSync(join(pkgDir, 'client.js'), 'utf8'),
    readFileSync(join(pkgDir, 'locale', 'en.json'), 'utf8'),
    readFileSync(join(pkgDir, 'locale', 'zh.json'), 'utf8'),
  ].join('\n')
  assert.doesNotMatch(docs, /10\.10\.10\.0|qwen3-embedding|已休眠|不要调用/)
  for (const [toolName, prop] of [
    ['knowledge_search', 'mode'],
    ['knowledge_write', 'mode'],
    ['knowledge_consolidate', 'action'],
    ['knowledge_reindex', 'action'],
  ]) {
    const tool = h.registry.get(toolName)
    assert.ok(tool, `${toolName} is registered`)
    const values = tool.parameters?.properties?.[prop]?.enum
    assert.ok(Array.isArray(values), `${toolName}.${prop} has an enum`)
    const line = skill.split('\n').find((candidate) => candidate.startsWith(`- \`${toolName}\``))
    assert.ok(line, `${toolName} is documented in SKILL.md`)
    for (const value of values) assert.ok(line.includes(`\`${value}\``) || line.includes(`"${value}"`) || line.includes(value), `${toolName} skill line must document ${prop}=${value}`)
  }
  const writeLine = skill.split('\n').find((candidate) => candidate.startsWith('- `knowledge_write`'))
  assert.doesNotMatch(writeLine, /可 `merge`/)
})

test('read-only browser remote service reads enabled projects and exposes no write method', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, '.git'))
  const agent = makeAgent('r1', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })
  const service = h.provided.get(`remote:${REMOTE_NAMESPACE}`)
  assert.ok(service, 'remote browser service is provided')
  assert.deepEqual(service.typertRemote, {
    service, serviceKey: `remote:${REMOTE_NAMESPACE}`, namespace: REMOTE_NAMESPACE,
  })
  assert.deepEqual(service[REMOTE_MARKER].methods.map((entry) => entry.method).sort(), ['browse', 'detail', 'overview', 'state', 'testEmbedding'])
  assert.deepEqual(
    Object.getOwnPropertyNames(Object.getPrototypeOf(service)).filter((key) => key !== 'constructor' && typeof service[key] === 'function').sort(),
    ['browse', 'detail', 'overview', 'state', 'testEmbedding'],
  )

  const before = await service.overview({ project: root })
  assert.equal(before.ok, true)
  assert.equal(before.initialized, false)
  assert.equal(before.counts, null)

  const entity = { type: 'decision', name: 'Remote framework', aliases: [] }
  const write = await callTool(h, 'knowledge_write', {
    entity,
    fact: {
      entity, predicate: 'chosen', value: 'Fastify',
      source: { kind: 'manual', locator: 'adr:remote', excerpt: '采用 Fastify' },
    },
  }, agent)
  assert.equal(write.ok, true, JSON.stringify(write))

  const overview = await service.overview({ project: root })
  assert.equal(overview.ok, true)
  assert.equal(overview.initialized, true)
  assert.equal(overview.counts.facts, 1)
  assert.equal(overview.embedding.configuredModel, null)
  assert.equal(overview.embedding.requiresRebuild, false)

  const browsed = await service.browse({ project: root, query: 'Fastify', limit: 5 })
  assert.equal(browsed.ok, true)
  assert.equal(browsed.total, 1)
  assert.equal(browsed.results[0].value, 'Fastify')
  assert.equal(browsed.results[0].sources.length, 1)

  const detail = await service.detail({ project: root, id: write.facts[0] })
  assert.equal(detail.ok, true)
  assert.equal(detail.fact.id, write.facts[0])
  assert.equal(detail.sources.length, 1)
  assert.ok(detail.audit.length >= 1)

  const denied = await service.browse({ project: tmp(t), query: 'Fastify' })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'PROJECT_NOT_ENABLED')
})

test('embedding key is host-only and saved-key connection tests never echo it', async () => {
  assert.equal(Config.dict.embeddingApiKey.meta.role, 'secret')
  assert.equal(Config.dict.embeddingApiKey.meta.volatile, true)
  const seenAuth = []
  const fakeFetch = async (_url, init) => {
    seenAuth.push(init.headers.authorization)
    return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const service = new KnowledgeBrowserService(() => ({
    embeddingBaseUrl: 'http://embed.invalid/v1',
    embeddingApiKey: 'sk-saved-secret',
    embeddingModel: 'mock-embed',
    embeddingDimensions: 3,
  }), { fetchImpl: fakeFetch })
  assert.deepEqual(await service.state({}), { ok: true, apiKeyConfigured: true })
  const saved = await service.testEmbedding({
    baseUrl: 'http://embed.invalid/v1', model: 'mock-embed', dimensions: '3',
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.dimensions, 3)
  assert.equal(seenAuth.at(-1), 'Bearer sk-saved-secret')
  assert.equal(JSON.stringify(saved).includes('sk-saved-secret'), false)

  const typed = await service.testEmbedding({
    baseUrl: 'http://embed.invalid/v1', model: 'mock-embed', apiKey: 'sk-typed',
  })
  assert.equal(typed.ok, true)
  assert.equal(seenAuth.at(-1), 'Bearer sk-typed')

  const unconfigured = new KnowledgeBrowserService(() => ({}), { fetchImpl: fakeFetch })
  assert.deepEqual(await unconfigured.state({}), { ok: true, apiKeyConfigured: false })
  const missing = await unconfigured.testEmbedding({})
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'CONFIG_REQUIRED')
})

test('capture and consolidate tools queue candidates and resolve them', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, '.git'))
  const agent = makeAgent('s2', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })
  const pending = await callTool(h, 'knowledge_consolidate', { action: 'list' }, agent)
  assert.equal(pending.ok, false)
  assert.equal(pending.code, 'NOT_INITIALIZED')

  const cap = await callTool(h, 'knowledge_capture', {
    items: [
      { kind: 'question', text: '是否将搜索升级为混合检索？', source: { kind: 'manual', locator: 'q:1' } },
      { kind: 'fact', text: '候选二', source: { kind: 'manual', locator: 'q:2' } },
    ],
  }, agent)
  assert.equal(cap.ok, true, JSON.stringify(cap))
  assert.equal(cap.added.length, 2)

  const list = await callTool(h, 'knowledge_consolidate', { action: 'list' }, agent)
  assert.equal(list.ok, true)
  assert.equal(list.pending, 2)
  assert.equal(list.candidates.length, 2)
  const cid = cap.added[0]
  const resolved = await callTool(h, 'knowledge_consolidate', {
    action: 'resolve',
    decisions: [{ candidateId: cid, action: 'defer', reason: '等用户确认' }],
  }, agent)
  assert.equal(resolved.ok, true)
  assert.equal(resolved.results[0].status, 'deferred')
})

test('turn-stopping reminder surfaces once per cooldown without writing or firing for subagents', async (t) => {
  const root = tmp(t)
  mkdirSync(join(root, '.git'))
  const main = makeAgent('s3', root)
  const sub = makeAgent('s4', root, { origin: 'subagent' })
  const h = mount({ enabledProjects: [root] }, { initialAgents: [main, sub] })

  // Initialise DB via a real write, then do ordinary work and finish a turn.
  await callTool(h, 'knowledge_write', {
    entity: { type: 'constraint', name: 'Node 版本' },
    fact: { entity: { type: 'constraint', name: 'Node 版本' }, predicate: 'requires', value: '>=22', source: { kind: 'manual', locator: 'package.json' } },
  }, main)
  assert.equal(main.steered.length, 0)

  await h.emit('tools/result', { name: 'write', agent: main, arguments: {} }, { isError: false })
  await h.emit('agent/turn-stopping', { agent: main, turn: 1 })
  assert.equal(main.steered.length, 1)
  assert.match(JSON.stringify(main.steered[0]), /knowledge_capture/)
  assert.equal((await callTool(h, 'knowledge_search', { query: 'Node' }, main)).total, 1)

  // Second action in the same cooldown window is not reminded again.
  await h.emit('tools/result', { name: 'bash', agent: main, arguments: {} }, { isError: false })
  await h.emit('agent/turn-stopping', { agent: main, turn: 2 })
  assert.equal(main.steered.length, 1)

  // A turn in which the agent already used a knowledge write tool never adds a reminder.
  await h.emit('tools/result', { name: 'write', agent: main, arguments: {} }, { isError: false })
  await h.emit('tools/result', { name: 'knowledge_capture', agent: main, arguments: {} }, { isError: false })
  await h.emit('agent/turn-stopping', { agent: main, turn: 3 })
  assert.equal(main.steered.length, 1)

  // Subagent sessions are silent.
  await h.emit('tools/result', { name: 'write', agent: sub, arguments: {} }, { isError: false })
  await h.emit('agent/turn-stopping', { agent: sub, turn: 1 })
  assert.equal(sub.steered.length, 0)

  // Disabled project (no DB) is silent even after a write tool.
  const other = tmp(t)
  const off = makeAgent('s5', other)
  const h2 = mount({ enabledProjects: [root] }, { initialAgents: [off] })
  await h2.emit('tools/result', { name: 'write', agent: off, arguments: {} }, { isError: false })
  await h2.emit('agent/turn-stopping', { agent: off, turn: 1 })
  assert.equal(off.steered.length, 0)
  assert.ok(REMINDER_COOLDOWN_MS >= 60_000)
})
