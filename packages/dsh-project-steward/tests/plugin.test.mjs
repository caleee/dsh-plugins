import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { apply, Config, name, resolveStewardRoot, SKILL_DESCRIPTION, SKILL_FILE, SKILL_NAME } from '../index.js'
import { createPlan, MANIFEST_REL } from '../lib.js'

function gitOk(dir, ...args) {
  const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
  return res.stdout.trim()
}

function initRepo(t, label = 'steward-plugin-') {
  const dir = mkdtempSync(join(tmpdir(), label))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  gitOk(dir, 'init', '-q', '-b', 'main')
  gitOk(dir, 'config', 'user.name', 'Test User')
  gitOk(dir, 'config', 'user.email', 'test@example.com')
  return dir
}

function makeAgent(id, cwd, { origin, headerCwd } = {}) {
  const agent = {
    session: { id, header: { cwd: headerCwd ?? cwd, ...(origin ? { origin } : {}) } },
    injected: [],
    inject(message) { agent.injected.push(message) },
  }
  return agent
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
  const raw = await tool.execute(args, { agent })
  return JSON.parse(raw)
}

function toolNames(h, agent) {
  return (h.registry.getAll(agent) ?? []).map((tool) => tool.name).sort()
}

test('plugin identity, Config defaults, and embedded skill provider gating', async (t) => {
  assert.equal(name, 'dsh-project-steward')
  assert.deepEqual(Config({}).enabledProjects.get(), [])
  assert.deepEqual(Config({ enabledProjects: ['/a', '/b'] }).enabledProjects.get(), ['/a', '/b'])
  const root = mkdtempSync(join(tmpdir(), 'steward-skill-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const h = mount({ enabledProjects: [root] })
  assert.equal(h.providers.length, 1, 'provider registered via skills.registerProvider')
  const provider = h.providers[0]
  assert.deepEqual(await provider.list({ cwd: '/' }), [])
  const list = await provider.list({ cwd: root })
  assert.equal(list.length, 1)
  const [candidate] = list
  assert.equal(candidate.name, SKILL_NAME)
  assert.equal(candidate.source, 'bundled')
  assert.equal(candidate.provider, 'dsh-project-steward')
  assert.equal(candidate.rank, 0)
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(candidate.description, SKILL_DESCRIPTION)
  const def = await provider.get(candidate, { cwd: root })
  assert.equal(def.path, SKILL_FILE)
  assert.equal(def.name, 'project-steward')
  assert.equal(def.content.startsWith('# project-steward'), true)
  assert.ok(!def.content.startsWith('---'))
  assert.match(def.content, /project_steward/)
  assert.match(def.content, /project_plan/)
  assert.equal(await provider.get(candidate, { cwd: '/' }), undefined)
  assert.equal(await provider.get({ name: 'other' }, { cwd: root }), undefined)
  assert.equal(await provider.get(undefined, { cwd: root }), undefined)
})

test('tools are gated per enabled project and resync on volatile config updates and workspace changes', async (t) => {
  const a = initRepo(t, 'steward-a-')
  const b = initRepo(t, 'steward-b-')
  mkdirSync(join(a, 'apps', 'web'), { recursive: true })
  let enabled = [a]
  const config = { enabledProjects: { get: () => enabled } }
  const agentA = makeAgent('a', join(a, 'apps', 'web'))
  const agentB = makeAgent('b', b)
  const h = mount(config, { initialAgents: [agentA, agentB] })
  assert.deepEqual(toolNames(h, agentA), ['project_plan', 'project_steward'])
  assert.deepEqual(toolNames(h, agentB), [])
  enabled = [b]
  await h.emit('loader/volatile-update')
  assert.deepEqual(toolNames(h, agentA), [])
  assert.deepEqual(toolNames(h, agentB), ['project_plan', 'project_steward'])
  // live workingDirectory projection changes an existing agent's gate
  enabled = [a]
  await h.emit('loader/volatile-update')
  assert.deepEqual(toolNames(h, agentB), [])
  h.cwds.set('b', a)
  await h.emit('session/event', agentB.session, { type: 'workspace-root/change' })
  assert.deepEqual(toolNames(h, agentB), ['project_plan', 'project_steward'])
  h.cwds.set('b', b)
  await h.emit('session/event', agentB.session, { type: 'workspace-root/change' })
  assert.deepEqual(toolNames(h, agentB), [])
  await h.emit('session/event', agentB.session, { type: 'turn/started' })
  assert.deepEqual(toolNames(h, agentB), [])
})

test('project_steward tool: inspect/check/plan/apply/recipe/record_scaffold/set_git_policy', async (t) => {
  const root = initRepo(t, 'steward-tools-')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'README.md'), '# Real readme\n')
  writeFileSync(join(root, 'src', 'index.js'), 'export {}\n')
  const agent = makeAgent('s1', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })

  const inspect = await callTool(h, 'project_steward', { action: 'inspect' }, agent)
  assert.equal(inspect.ok, true)
  assert.match(inspect.report, /逐项 Git 状态/)
  assert.ok(Array.isArray(inspect.inspect.items))
  assert.ok(inspect.inspect.items.some((item) => item.rel === 'README.md' && item.status === 'untracked'))
  assert.ok(inspect.inspect.items.some((item) => item.rel === 'AGENTS.md' && item.status === 'missing'))

  const plan = await callTool(h, 'project_steward', { action: 'plan' }, agent)
  assert.equal(plan.ok, true)
  assert.ok(plan.operations.some((op) => op.rel === 'AGENTS.md'))
  assert.ok(plan.operations.some((op) => op.rel === 'src/index.md'))
  assert.ok(!plan.operations.some((op) => op.rel === 'README.md'), 'existing docs are never overwritten')
  assert.equal(existsSync(join(root, 'AGENTS.md')), false, 'plan is read-only')

  const refused = await callTool(h, 'project_steward', { action: 'apply' }, agent)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /confirm=true/)
  assert.equal(existsSync(join(root, 'AGENTS.md')), false)

  const applied = await callTool(h, 'project_steward', { action: 'apply', confirm: true }, agent)
  assert.equal(applied.ok, true)
  assert.ok(applied.created.includes('AGENTS.md'))
  assert.ok(applied.created.includes('.gitignore'), 'a new .gitignore is reported as created')
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), '# Real readme\n')
  assert.equal(readFileSync(join(root, 'src', 'index.js'), 'utf8'), 'export {}\n')
  assert.match(readFileSync(join(root, '.gitignore'), 'utf8'), /# >>> project-steward >>>/)
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST_REL), 'utf8'))
  assert.equal(manifest.gitPolicy.rootAgents, 'local')

  const check = await callTool(h, 'project_steward', { action: 'check' }, agent)
  assert.equal(check.ok, true)
  assert.ok(Array.isArray(check.issues))

  const recipes = await callTool(h, 'project_steward', { action: 'recipe' }, agent)
  assert.equal(recipes.ok, true)
  assert.equal(recipes.recipes.length, 4)
  const nodeRecipe = await callTool(h, 'project_steward', { action: 'recipe', stack: 'node' }, agent)
  assert.equal(nodeRecipe.ok, true)
  assert.equal(nodeRecipe.recipe.stack, 'node')
  assert.ok(nodeRecipe.recipe.docs.some((doc) => doc.url.startsWith('https://')))
  const unknownRecipe = await callTool(h, 'project_steward', { action: 'recipe', stack: 'cobol' }, agent)
  assert.equal(unknownRecipe.ok, false)

  const missing = await callTool(h, 'project_steward', {
    action: 'record_scaffold', stack: 'node', tool: 'pnpm', command: 'pnpm init', docs: 'https://pnpm.io',
  }, agent)
  assert.equal(missing.ok, true)
  assert.equal(missing.record.root, '.')
  const custom = await callTool(h, 'project_steward', {
    action: 'record_scaffold', stack: 'node', tool: 'pnpm', command: 'pnpm create vite', docs: 'https://pnpm.io', targetRoot: 'apps/web',
  }, agent)
  assert.equal(custom.ok, true)
  assert.equal(custom.record.root, 'apps/web', 'returns the just-recorded root, not an earlier node root')
  assert.equal(custom.scaffolds.length, 2)
  const invalidRecord = await callTool(h, 'project_steward', {
    action: 'record_scaffold', stack: 'node', tool: '', command: '', docs: 'ftp://x',
  }, agent)
  assert.equal(invalidRecord.ok, false)
  assert.match(invalidRecord.error, /tool 必填/)

  const policy = await callTool(h, 'project_steward', { action: 'set_git_policy', key: 'rootAgents', value: 'track' }, agent)
  assert.equal(policy.ok, true)
  assert.equal(policy.gitPolicy.rootAgents, 'track')
  assert.equal(JSON.parse(readFileSync(join(root, MANIFEST_REL), 'utf8')).gitPolicy.rootAgents, 'track')
  const badPolicy = await callTool(h, 'project_steward', { action: 'set_git_policy', key: 'bogus', value: 'track' }, agent)
  assert.equal(badPolicy.ok, false)

  const invalidAction = await callTool(h, 'project_steward', { action: 'nope' }, agent)
  assert.equal(invalidAction.ok, false)
  const recipeOutside = await callTool(h, 'project_steward', { action: 'inspect', root: '/definitely-not-a-steward-root' }, agent)
  assert.equal(recipeOutside.ok, false)
  assert.match(recipeOutside.error, /root 必须是/)

  // disabled project cannot use tools even if a caller bypasses exposure
  const disabledAgent = makeAgent('s2', '/definitely-not-enabled')
  const disabledResult = await callTool(h, 'project_steward', { action: 'inspect' }, disabledAgent)
  assert.equal(disabledResult.ok, false)
  assert.match(disabledResult.error, /未在当前项目启用/)
})

test('project_plan tool: create/list/next/append_log/set_status and error handling', async (t) => {
  const root = initRepo(t, 'steward-plans-')
  const agent = makeAgent('p1', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })
  const created = await callTool(h, 'project_plan', { action: 'create', title: '实现完整功能', business: 'core' }, agent)
  assert.equal(created.ok, true)
  assert.equal(created.path, '.agents/plans/core/01-实现完整功能.md')
  assert.ok(existsSync(join(root, created.path)))
  const listed = await callTool(h, 'project_plan', { action: 'list' }, agent)
  assert.equal(listed.ok, true)
  assert.deepEqual(listed.sections, ['core'])
  assert.equal(listed.entries[0].path, created.path)
  const next = await callTool(h, 'project_plan', { action: 'next' }, agent)
  assert.equal(next.ok, true)
  assert.equal(next.plan.path, created.path)
  assert.match(next.content, /# 实现完整功能/)
  const logged = await callTool(h, 'project_plan', { action: 'append_log', path: created.path, line: '完成初始化' }, agent)
  assert.equal(logged.ok, true)
  assert.match(readFileSync(join(root, created.path), 'utf8'), /完成初始化/)
  const done = await callTool(h, 'project_plan', { action: 'set_status', path: created.path, status: '已完成' }, agent)
  assert.equal(done.ok, true)
  assert.equal(done.status, '已完成')
  assert.equal(done.entry.status, '已完成')
  const nextAfter = await callTool(h, 'project_plan', { action: 'next' }, agent)
  assert.equal(nextAfter.ok, true)
  assert.equal(nextAfter.plan, null)
  const bad = await callTool(h, 'project_plan', { action: 'create', title: '' }, agent)
  assert.equal(bad.ok, false)
  const badStatus = await callTool(h, 'project_plan', { action: 'set_status', path: created.path, status: 'bogus' }, agent)
  assert.equal(badStatus.ok, false)
  const badAction = await callTool(h, 'project_plan', { action: 'nope' }, agent)
  assert.equal(badAction.ok, false)
  const missingPath = await callTool(h, 'project_plan', { action: 'append_log', line: 'x' }, agent)
  assert.equal(missingPath.ok, false)
  const disabledAgent = makeAgent('p2', '/definitely-not-enabled')
  const disabled = await callTool(h, 'project_plan', { action: 'list' }, disabledAgent)
  assert.equal(disabled.ok, false)
})

test('resume context is injected only for enabled main-session agents with an unfinished plan', async (t) => {
  const root = initRepo(t, 'steward-resume-')
  createPlan(root, { title: '续作一个任务', status: '进行中' }, new Date('2027-01-02T02:00:00Z'))
  const h = mount({ enabledProjects: [root] })
  const main = makeAgent('main', root)
  await h.emit('agent/created', { agent: main })
  assert.equal(main.injected.length, 1)
  const message = main.injected[0]
  assert.match(JSON.stringify(message), /Project Steward/)
  assert.match(JSON.stringify(message), /续作一个任务/)
  assert.match(JSON.stringify(message), /01-续作一个任务\.md/)
  assert.deepEqual(toolNames(h, main), ['project_plan', 'project_steward'])

  const sub = makeAgent('sub', root, { origin: 'subagent' })
  await h.emit('agent/created', { agent: sub })
  assert.equal(sub.injected.length, 0)
  assert.deepEqual(toolNames(h, sub), ['project_plan', 'project_steward'], 'subagent tool exposure follows project enablement')

  const outside = makeAgent('out', '/definitely-not-enabled')
  await h.emit('agent/created', { agent: outside })
  assert.equal(outside.injected.length, 0)
  assert.deepEqual(toolNames(h, outside), [])

  const h2 = mount({ enabledProjects: [root] })
  const subOnly = makeAgent('sub2', root, { origin: 'subagent' })
  await h2.emit('agent/created', { agent: subOnly })
  assert.equal(subOnly.injected.length, 0)
  const other = initRepo(t, 'steward-noplan-')
  const h3 = mount({ enabledProjects: [other] })
  const agent = makeAgent('none', other)
  await h3.emit('agent/created', { agent })
  assert.equal(agent.injected.length, 0)
})

test('resume injection failure only warns and does not reject agent/created', async (t) => {
  const root = initRepo(t, 'steward-resume-fail-')
  createPlan(root, { title: '续作异常只告警', status: '进行中' }, new Date('2027-01-02T03:00:00Z'))
  const h = mount({ enabledProjects: [root] })
  const main = makeAgent('main-resume-fail', root)
  main.inject = () => { throw new Error('boom') }
  await h.emit('agent/created', { agent: main })
  assert.ok(h.warnings.some((line) => line.includes('resume inject failed')), 'inject failure is swallowed into a warning')
  assert.deepEqual(toolNames(h, main), ['project_plan', 'project_steward'], 'tool wiring still completes')
})

test('resolveStewardRoot: git top-level, explicit root safety, and enabled project fallback', async (t) => {
  const root = initRepo(t, 'steward-root-')
  mkdirSync(join(root, 'sub'), { recursive: true })
  const runner = async (args) => {
    const res = spawnSync('git', args, { encoding: 'utf8' })
    return { ok: res.status === 0, stdout: res.stdout, stderr: res.stderr }
  }
  assert.equal(await resolveStewardRoot(join(root, 'sub'), [root], runner), realpathSync(root))
  assert.equal(await resolveStewardRoot(join(root, 'sub'), [root], runner, '..'), resolve(root))
  await assert.rejects(() => resolveStewardRoot(join(root, 'sub'), [root], runner, '/outside'), /root 必须是/)
  assert.equal(await resolveStewardRoot(join(root, 'sub'), [join(root, 'sub')], runner), join(root, 'sub'))
  await assert.rejects(
    () => resolveStewardRoot(join(root, 'sub'), [join(root, 'sub')], runner, '..'),
    /root 必须位于已启用的项目内/,
  )
  await assert.rejects(
    () => resolveStewardRoot(join(root, 'sub'), [join(root, 'sub')], runner, '../..'),
    /root 必须位于已启用的项目内/,
  )
  await assert.rejects(
    () => resolveStewardRoot(join(root, 'sub'), [join(root, 'sub')], runner, '/'),
    /root 必须位于已启用的项目内/,
  )
  const plain = mkdtempSync(join(tmpdir(), 'steward-plain-'))
  t.after(() => rmSync(plain, { recursive: true, force: true }))
  mkdirSync(join(plain, 'child'), { recursive: true })
  assert.equal(await resolveStewardRoot(join(plain, 'child'), [plain], runner), plain)
  assert.equal(await resolveStewardRoot(join(plain, 'child'), [], runner), join(plain, 'child'))
})

test('apply returns Git index work and reconcile_git executes only after explicit confirmation with the current token', async (t) => {
  const root = initRepo(t, 'steward-git-reconcile-')
  mkdirSync(join(root, '.agents/plans'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# root\n')
  writeFileSync(join(root, '.agents/plans/index.md'), '# 计划索引\n')
  gitOk(root, 'add', 'AGENTS.md', '.agents/plans/index.md')
  gitOk(root, 'commit', '-q', '-m', 'init tracked agent files')
  const trackedNow = (rel) => gitOk(root, 'ls-files', '--', rel) !== ''
  const agent = makeAgent('git1', root)
  const h = mount({ enabledProjects: [root] }, { initialAgents: [agent] })
  assert.equal((await callTool(h, 'project_steward', { action: 'set_git_policy', key: 'rootAgents', value: 'local' }, agent)).ok, true)
  assert.equal((await callTool(h, 'project_steward', { action: 'set_git_policy', key: 'plans', value: 'local' }, agent)).ok, true)

  const applied = await callTool(h, 'project_steward', { action: 'apply', confirm: true }, agent)
  assert.equal(applied.ok, true)
  assert.equal(applied.gitReconcile.available, true)
  assert.deepEqual(applied.gitReconcile.actions.map((a) => [a.op, a.class]), [['untrack', 'rootAgents'], ['untrack', 'plans']])
  assert.deepEqual(applied.gitReconcile.actions[0].paths, ['AGENTS.md'])
  assert.match(applied.report, /待用户确认/)
  assert.equal(trackedNow('AGENTS.md'), true, 'apply only detects, never removes from the index')
  assert.equal(trackedNow('.agents/plans/index.md'), true)

  const preview = await callTool(h, 'project_steward', { action: 'reconcile_git' }, agent)
  assert.equal(preview.ok, true)
  assert.equal(preview.preview, true)
  assert.equal(preview.token, applied.gitReconcile.token)
  assert.deepEqual(preview.actions, applied.gitReconcile.actions)

  const missingToken = await callTool(h, 'project_steward', { action: 'reconcile_git', confirm: true }, agent)
  assert.equal(missingToken.ok, false)
  assert.match(missingToken.error, /token/)
  assert.equal(trackedNow('AGENTS.md'), true)
  const wrongToken = await callTool(h, 'project_steward', { action: 'reconcile_git', confirm: true, token: 'not-the-token' }, agent)
  assert.equal(wrongToken.ok, false)
  assert.equal(trackedNow('AGENTS.md'), true)

  const confirmed = await callTool(h, 'project_steward', { action: 'reconcile_git', confirm: true, token: preview.token }, agent)
  assert.equal(confirmed.ok, true)
  assert.deepEqual(confirmed.executed.map((a) => [a.op, a.class]), [['untrack', 'rootAgents'], ['untrack', 'plans']])
  assert.equal(existsSync(join(root, 'AGENTS.md')), true, 'git rm --cached keeps the working tree file')
  assert.equal(trackedNow('AGENTS.md'), false)
  assert.equal(trackedNow('.agents/plans/index.md'), false)
  assert.equal(confirmed.actions.length, 0)
  assert.match(confirmed.report, /未提交、未推送/)

  assert.equal((await callTool(h, 'project_steward', { action: 'set_git_policy', key: 'rootAgents', value: 'track' }, agent)).ok, true)
  const appliedTrack = await callTool(h, 'project_steward', { action: 'apply', confirm: true }, agent)
  assert.equal(appliedTrack.ok, true)
  assert.deepEqual(appliedTrack.gitReconcile.actions.map((a) => [a.op, a.class]), [['track', 'rootAgents']])
  assert.equal(trackedNow('AGENTS.md'), false, 'apply only detects untracked visible files, never git-adds them')
  const staged = await callTool(h, 'project_steward', { action: 'reconcile_git', confirm: true, token: appliedTrack.gitReconcile.token }, agent)
  assert.equal(staged.ok, true)
  assert.equal(staged.executed[0].op, 'track')
  assert.equal(trackedNow('AGENTS.md'), true, 'confirmed track stages only the listed class')
  assert.equal(trackedNow('.agents/plans/index.md'), false, 'a local class stays untracked')
  assert.equal(staged.actions.length, 0)
  const noop = await callTool(h, 'project_steward', { action: 'reconcile_git' }, agent)
  assert.equal(noop.ok, true)
  assert.equal(noop.actions.length, 0)
  assert.match(noop.report, /无需处理/)
})

test('settings client wires the project switch through configForms and the two DSH config slots', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /const ID = '@caleee\/dsh-project-steward'/)
  assert.match(source, /const ROW_ID = 'dsh-project-steward'/)
  assert.match(source, /const NS = 'project-steward'/)
  assert.match(source, /enabledProjects/)
  assert.match(source, /settings\.set\('enabledProjects'/)
  assert.match(source, /ctx\.configForms\.get\(ROW_ID\)/)
  assert.match(source, /plugins\.bundle\.config/)
  assert.match(source, /plugins\.row\.config/)
  assert.match(source, /ctx\.uiWorkspace\.pickDirectory\(\)/)
  assert.match(source, /workspaces: ctx\.workspaces\.list/)
  assert.match(source, /ctx\.effect\(\(\) => ctx\.locale\.register/)
  assert.match(source, /coveringEntry/, 'workspace rows must distinguish exact entries from parent coverage')
  assert.match(source, /coveredBy/, 'covered workspace rows must explain the enabling parent entry')
  assert.match(source, /normalizeEntry\(entry\) !== p/, 'removing a workspace row must not remove a parent entry')
  assert.ok(!source.includes('pushRepos'), 'the client is for enabledProjects, not commit-message pushRepos')
})
