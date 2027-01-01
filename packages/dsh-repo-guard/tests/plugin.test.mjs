import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  apply, name, Config, WRITE_TOOL_NAMES, SHELL_TOOL_NAMES, isSubagentSession, argPath,
  extractWritePaths, isGitCommitCommand, checkExtWrite,
} from '../index.js'
import {
  CONFIG_NAME, STATE_DIR, isLocked, lockTree, unlockTree,
  normalizeProjectPath, normalizeEnabledProjects, isProjectEnabled,
} from '../lib.js'

/**
 * Harness for the Agent-scoped plugin:
 *  - `tools.include(registry)` collects the AgentToolRegistry created by apply;
 *  - `skills.registerProvider(factory)` collects the provider;
 *  - `agents.list()/get(id)` and `agent/created` / `session/event` / `loader/volatile-update`
 *    drive the visibility sync paths;
 *  - `workingDirectory.get(session)` mirrors the live project root projection.
 * `enabledProjects` is a getter-based volatile ref, like the real schemastery volatile field.
 */
function harness(initialProjects = []) {
  const store = { projects: [...initialProjects] }
  const config = { enabledProjects: { get: () => store.projects } }
  const handlers = new Map()
  const warnings = []
  const agents = new Map()
  const cwds = new Map()
  const registries = []
  let provider = null
  let invalidations = 0

  const ctx = {
    logger: { warn: (line) => warnings.push(String(line)) },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    inject(_deps, cb) { return cb(ctx) },
    effect(fn) { return fn() },
    get(service) {
      if (service === 'workingDirectory') {
        return { get: (session) => cwds.get(session?.id) ?? session?.header?.cwd }
      }
      return undefined
    },
    agents: {
      list: () => [...agents.values()],
      get: (id) => agents.get(id),
    },
    tools: {
      include(registry) { registries.push(registry); return () => {} },
      register() { throw new Error('plugin must expose tools through AgentToolRegistry + tools.include()') },
    },
    skills: {
      registerProvider(factory) {
        provider = factory({ invalidate() { invalidations += 1 } })
        return () => {}
      },
      register() { throw new Error('plugin must register a skill provider, not a static skill') },
    },
  }
  apply(ctx, config)

  const registry = registries[0]
  const emit = async (event, ...args) => {
    let last
    for (const fn of handlers.get(event) ?? []) last = await fn(...args)
    return last
  }
  const registerAgent = async (session) => {
    const agent = { session, steered: [], steer(message) { this.steered.push(message) } }
    agents.set(session.id, agent)
    await emit('agent/created', { agent })
    return agent
  }
  const callTool = async (toolName, args, session) => {
    const def = registry?.get(toolName)
    if (!def) throw new Error(`tool not registered: ${toolName}`)
    return JSON.parse(await def.execute(args, { agent: { session } }))
  }
  return {
    ctx, handlers, warnings, store, registries, registry,
    get provider() { return provider },
    get invalidations() { return invalidations },
    setProjects(next) { store.projects = [...next] },
    setCwd(id, cwd) { if (cwd === undefined) cwds.delete(id); else cwds.set(id, cwd) },
    emit, registerAgent, callTool,
    toolsFor: (agent) => (registry ? registry.getAll(agent).map((t) => t.name) : []),
    skillList: async (cwd) => (provider ? provider.list({ cwd }) : []),
    skillGet: async (skillName, cwd) => (provider ? provider.get({ name: skillName }, { cwd }) : undefined),
    toolDef: (toolName) => registry?.get(toolName),
  }
}

function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`)
  return r.stdout.trim()
}
const git = (cwd, ...args) => sh('git', ['-C', cwd, ...args])
function initRepo(dir, branch = 'main') {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', branch)
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test User')
}

function makeNestedProject() {
  const base = mkdtempSync(join(tmpdir(), 'repo-guard-plugin-'))
  const root = join(base, 'big')
  initRepo(root)
  const small = join(root, 'services', 'small')
  mkdirSync(small, { recursive: true })
  writeFileSync(join(small, 'a.txt'), 'a\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'big init')
  initRepo(small)
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small init')
  writeFileSync(join(root, CONFIG_NAME), '[nested]\nrepos = ["services/small"]\n')
  return { base, root, small }
}

function commitInSmall(root, small, content = 'b\n') {
  writeFileSync(join(small, 'b.txt'), content)
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small second')
}

function makeExtProject() {
  const base = mkdtempSync(join(tmpdir(), 'repo-guard-plugin-ext-'))
  const root = join(base, 'proj')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, CONFIG_NAME), '[ext]\ndir = "ext-repos"\ndefault_branch = "prd"\n')
  const alpha = join(root, 'ext-repos', 'demo', 'alpha')
  initRepo(alpha, 'prd')
  writeFileSync(join(alpha, 'readme.md'), 'alpha\n')
  git(alpha, 'add', '-A')
  git(alpha, 'commit', '-qm', INIT)
  git(alpha, 'update-ref', 'refs/remotes/origin/prd', 'HEAD')
  return { base, root, alpha }
}
const INIT = 'init'

test('Config: enabledProjects defaults to an empty volatile list and accepts roots', () => {
  const empty = Config({})
  assert.equal(typeof empty.enabledProjects.get, 'function')
  assert.deepEqual(empty.enabledProjects.get(), [])
  const configured = Config({ enabledProjects: ['/acme/tenant'] })
  assert.deepEqual(configured.enabledProjects.get(), ['/acme/tenant'])
})

test('apply registers the repo_guard tool, the bundled skill provider, and the hooks', async () => {
  const h = harness(['/acme/tenant'])
  assert.equal(name, 'dsh-repo-guard')
  const tool = h.toolDef('repo_guard')
  assert.ok(tool)
  assert.equal(tool.description.length > 20, true)
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['action', 'apply', 'dest', 'dryRun', 'msg', 'noFetch', 'repos', 'root'])
  assert.equal(tool.parameters.properties.action.type, 'string')
  assert.equal(typeof tool.execute, 'function')
  assert.equal(tool.output.schema.type, 'string')
  assert.deepEqual(tool.output.render({}, '{"ok":true}'), [{ type: 'text', text: '{"ok":true}' }])
  assert.ok(h.provider, 'skill provider registered')
  assert.equal(h.handlers.has('tools/pre-execute'), true)
  assert.equal(h.handlers.has('tools/result'), true)
  assert.equal(h.handlers.has('agent/turn-stopping'), true)
  assert.equal(h.handlers.has('agent/created'), true)
  assert.equal(h.handlers.has('loader/volatile-update'), true)
  assert.deepEqual(h.warnings, [])
})

test('repo_guard tool: unknown action returns exitCode 2; snapshot/status through the tool work', async () => {
  const { base, root, small } = makeNestedProject()
  const h = harness([root])
  const session = { id: 's1', header: { cwd: root } }
  let data = await h.callTool('repo_guard', { action: 'nope' }, session)
  assert.equal(data.ok, false)
  assert.equal(data.exitCode, 2)
  assert.match(data.error, /未知 action 'nope'/)
  data = await h.callTool('repo_guard', { action: 'snapshot' }, session)
  assert.equal(data.ok, true)
  assert.deepEqual(data.pending, [])
  commitInSmall(root, small)
  data = await h.callTool('repo_guard', { action: 'snapshot' }, session)
  assert.equal(data.ok, false)
  assert.deepEqual(data.pending, ['services/small'])
  data = await h.callTool('repo_guard', { action: 'snapshot', apply: true, dryRun: true, msg: 'x' }, session)
  assert.equal(data.ok, false)
  data = await h.callTool('repo_guard', { action: 'snapshot', apply: true, msg: 'feat: sync small（v0.2.0）' }, session)
  assert.equal(data.ok, true)
  assert.match(data.committed, /feat: sync small/)
  data = await h.callTool('repo_guard', { action: 'snapshot' }, session)
  assert.deepEqual(data.pending, [])
  rmSync(base, { recursive: true, force: true })
})

test('repo_guard tool: ext status/lock/unlock/copy actions through the tool', async () => {
  const { base, root, alpha } = makeExtProject()
  const h = harness([root])
  const session = { id: 's2', header: { cwd: root } }
  let data = await h.callTool('repo_guard', { action: 'status' }, session)
  assert.equal(data.ok, true)
  assert.equal(data.root_locked, false)
  data = await h.callTool('repo_guard', { action: 'lock' }, session)
  assert.equal(data.ok, true)
  assert.equal(isLocked(alpha), true)
  data = await h.callTool('repo_guard', { action: 'status' }, session)
  assert.equal(data.root_locked, true)
  data = await h.callTool('repo_guard', { action: 'copy', repos: 'alpha' }, session)
  assert.equal(data.ok, true)
  data = await h.callTool('repo_guard', { action: 'unlock' }, session)
  assert.equal(data.ok, true)
  assert.equal(isLocked(alpha), false)
  // repos is a comma-separated string; unknown repo name reports exitCode 1
  data = await h.callTool('repo_guard', { action: 'pin', repos: 'alpha,beta', apply: true, noFetch: true }, session)
  assert.equal(data.ok, false)
  assert.match(data.error, /未找到外部仓 'beta'/)
  rmSync(base, { recursive: true, force: true })
})

test('project switch defaults off: tool hidden, skill absent, tool executable but refuses, reminder silent', async () => {
  const { base, root, small } = makeNestedProject()
  const h = harness()
  const session = { id: 'off1', header: { cwd: root, origin: 'cli' } }
  const agent = await h.registerAgent(session)
  assert.deepEqual(h.toolsFor(agent), [], 'no repo_guard tool for a non-enabled project')
  assert.deepEqual(await h.skillList(root), [], 'no skill listed for a non-enabled project')
  assert.equal(await h.skillGet('repo-guard', root), undefined)
  // Defensive: even if the tool is invoked directly, it refuses to act.
  const data = await h.callTool('repo_guard', { action: 'snapshot' }, session)
  assert.equal(data.ok, false)
  assert.match(data.error, /未在当前项目启用/)
  // A commit in the disabled project arms nothing and the turn-end reminder stays silent.
  commitInSmall(root, small)
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git -C services/small commit -m x' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 0)
  // Enabling later does NOT replay the commit that happened while disabled.
  h.setProjects([root])
  await h.emit('loader/volatile-update')
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 0)
  // A new commit while enabled does remind.
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git -C services/small commit -m y' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 1)
  rmSync(base, { recursive: true, force: true })
})

test('project switch enables matching roots and subdirectories only (no prefix collisions)', async () => {
  const { base, root, small } = makeNestedProject()
  const sibling = join(base, 'tenant-other')
  mkdirSync(sibling, { recursive: true })
  const h = harness([root])
  const rootAgent = await h.registerAgent({ id: 'a1', header: { cwd: root, origin: 'cli' } })
  const subAgent = await h.registerAgent({ id: 'a2', header: { cwd: join(root, 'services'), origin: 'cli' } })
  const smallAgent = await h.registerAgent({ id: 'a3', header: { cwd: small, origin: 'cli' } })
  const parentAgent = await h.registerAgent({ id: 'a4', header: { cwd: base, origin: 'cli' } })
  const siblingAgent = await h.registerAgent({ id: 'a5', header: { cwd: sibling, origin: 'cli' } })
  const noCwdAgent = await h.registerAgent({ id: 'a6', header: { origin: 'cli' } })
  assert.deepEqual(h.toolsFor(rootAgent), ['repo_guard'])
  assert.deepEqual(h.toolsFor(subAgent), ['repo_guard'])
  assert.deepEqual(h.toolsFor(smallAgent), ['repo_guard'])
  assert.deepEqual(h.toolsFor(parentAgent), [])
  assert.deepEqual(h.toolsFor(siblingAgent), [])
  assert.deepEqual(h.toolsFor(noCwdAgent), [])
  // Skill catalog and lookup follow the same switch.
  for (const cwd of [root, join(root, 'services'), small]) {
    const skills = await h.skillList(cwd)
    assert.equal(skills.length, 1)
    assert.equal(skills[0].name, 'repo-guard')
    assert.equal(skills[0].source, 'bundled')
    const skill = await h.skillGet('repo-guard', cwd)
    assert.equal(skill.name, 'repo-guard')
    assert.equal(skill.provider, name)
    assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
    assert.equal(skill.content.startsWith('---'), false, 'frontmatter stripped')
    assert.match(skill.content, /\.repo-guard\.toml/)
  }
  for (const cwd of [base, sibling]) {
    assert.deepEqual(await h.skillList(cwd), [])
    assert.equal(await h.skillGet('repo-guard', cwd), undefined)
  }
  assert.equal(await h.skillGet('other-skill', root), undefined)
  rmSync(base, { recursive: true, force: true })
})

test('project switch live updates: volatile config write re-syncs existing agents and skill catalog', async () => {
  const { base, root } = makeNestedProject()
  const h = harness()
  const session = { id: 'u1', header: { cwd: root, origin: 'cli' } }
  const agent = await h.registerAgent(session)
  assert.deepEqual(h.toolsFor(agent), [])
  h.setProjects([root])
  await h.emit('loader/volatile-update')
  assert.deepEqual(h.toolsFor(agent), ['repo_guard'])
  assert.equal(h.invalidations, 1, 'skill catalog invalidated on enable')
  assert.equal((await h.skillList(root)).length, 1)
  h.setProjects([])
  await h.emit('loader/volatile-update')
  assert.deepEqual(h.toolsFor(agent), [])
  assert.equal(h.invalidations, 2, 'skill catalog invalidated on disable')
  assert.equal((await h.skillList(root)).length, 0)
  // Agents created after the switch reflect the current value without any event.
  h.setProjects([root])
  const later = await h.registerAgent({ id: 'u2', header: { cwd: root, origin: 'cli' } })
  assert.deepEqual(h.toolsFor(later), ['repo_guard'])
  const other = await h.registerAgent({ id: 'u3', header: { cwd: base, origin: 'cli' } })
  assert.deepEqual(h.toolsFor(other), [])
  rmSync(base, { recursive: true, force: true })
})

test('project switch follows workspace-root/change via the live working directory', async () => {
  const { base, root } = makeNestedProject()
  const other = join(base, 'elsewhere')
  mkdirSync(other, { recursive: true })
  const h = harness([root])
  const session = { id: 'w1', header: { cwd: other, origin: 'cli' } }
  const agent = await h.registerAgent(session)
  assert.deepEqual(h.toolsFor(agent), [])
  h.setCwd(session.id, root)
  await h.emit('session/event', session, { type: 'workspace-root/change' })
  assert.deepEqual(h.toolsFor(agent), ['repo_guard'])
  // Unrelated events are ignored.
  h.setCwd(session.id, other)
  await h.emit('session/event', session, { type: 'message/appended' })
  assert.deepEqual(h.toolsFor(agent), ['repo_guard'])
  await h.emit('session/event', session, { type: 'workspace-root/change' })
  assert.deepEqual(h.toolsFor(agent), [])
  rmSync(base, { recursive: true, force: true })
})

test('pre-execute guard: denies writes inside a locked external tree, allows writes outside / when unlocked / for subagents', async () => {
  const { base, root, alpha } = makeExtProject()
  const h = harness([root])
  const session = { id: 'p1', header: { cwd: root, origin: 'cli' } }
  await h.registerAgent(session)
  const execWrite = (p, name = 'write') => ({ name, arguments: { path: p }, agent: { session } })
  lockTree(join(root, 'ext-repos'), join(root, STATE_DIR, 'modes.json'))
  const next = async () => 'ALLOW'
  // locked target (existing file)
  let res = await h.emit('tools/pre-execute', execWrite(join(alpha, 'readme.md')), next)
  assert.equal(res.kind, 'deny')
  assert.equal(res.info.code, 'EXT_REPO_LOCKED')
  assert.equal(res.info.name, 'RepoGuard')
  assert.match(res.reason, /只读锁定/)
  assert.match(res.reason, /action="copy"/)
  // locked target (new file inside locked dir — nearest existing ancestor is used)
  res = await h.emit('tools/pre-execute', execWrite(join(alpha, 'new-dir', 'new.txt')), next)
  assert.equal(res.kind, 'deny')
  // relative path resolved against session cwd
  res = await h.emit('tools/pre-execute', execWrite('ext-repos/demo/alpha/readme.md'), next)
  assert.equal(res.kind, 'deny')
  // outside tree → next() passes through
  assert.equal(await h.emit('tools/pre-execute', execWrite(join(root, 'notes.txt')), next), 'ALLOW')
  // non-write tool → next()
  assert.equal(await h.emit('tools/pre-execute', { name: 'read', arguments: { file_path: join(alpha, 'readme.md') }, agent: { session } }, next), 'ALLOW')
  // subagent → next()
  const sub = { id: 'p2', header: { cwd: root, origin: 'subagent' } }
  assert.equal(await h.emit('tools/pre-execute', { name: 'write', arguments: { path: join(alpha, 'readme.md') }, agent: { session: sub } }, next), 'ALLOW')
  // apply_patch with several targets: any locked target denies
  res = await h.emit('tools/pre-execute', { name: 'apply_patch', arguments: { input: '*** Begin Patch\n*** Update File: notes.txt\n@@\n-a\n+b\n*** Update File: ext-repos/demo/alpha/readme.md\n@@\n-x\n+y\n*** End Patch' }, agent: { session } }, next)
  assert.equal(res.kind, 'deny')
  // unlocked tree → allowed
  unlockTree(join(root, 'ext-repos'), join(root, STATE_DIR, 'modes.json'))
  assert.equal(await h.emit('tools/pre-execute', execWrite(join(alpha, 'readme.md')), next), 'ALLOW')
  // no config → checkExtWrite returns null without throwing
  const bare = mkdtempSync(join(tmpdir(), 'repo-guard-bare-'))
  assert.equal(checkExtWrite({ header: { cwd: bare } }, execWrite('x.txt')), null)
  rmSync(base, { recursive: true, force: true })
  rmSync(bare, { recursive: true, force: true })
})

test('pre-execute guard: disabled project is never guarded', async () => {
  const { base, root, alpha } = makeExtProject()
  const h = harness() // no enabled projects
  lockTree(join(root, 'ext-repos'), join(root, STATE_DIR, 'modes.json'))
  const session = { id: 'p3', header: { cwd: root, origin: 'cli' } }
  const next = async () => 'ALLOW'
  const exec = { name: 'write', arguments: { path: join(alpha, 'readme.md') }, agent: { session } }
  assert.equal(await h.emit('tools/pre-execute', exec, next), 'ALLOW')
  assert.deepEqual(h.warnings, [])
  unlockTree(join(root, 'ext-repos'), join(root, STATE_DIR, 'modes.json'))
  rmSync(base, { recursive: true, force: true })
})

test('pre-execute guard: handler failures are warned and pass through to next()', async () => {
  const h = harness(['/acme/tenant'])
  const next = async () => 'NEXT'
  // exec.agent is a getter that throws — the try/catch must keep next() reachable.
  const exec = { name: 'write', arguments: {}, get agent() { throw new Error('boom') } }
  assert.equal(await h.emit('tools/pre-execute', exec, next), 'NEXT')
  assert.equal(h.warnings.some((w) => w.includes('pre-execute failed: boom')), true)
})

test('write paths extraction helpers cover single-path tools and apply_patch directives', () => {
  assert.equal(argPath({ path: 'a' }), 'a')
  assert.equal(argPath({ file_path: 'b' }), 'b')
  assert.equal(argPath({ target_file: 'c' }), 'c')
  assert.equal(argPath({}), null)
  assert.deepEqual(extractWritePaths({ name: 'write', arguments: { path: 'a' } }), ['a'])
  assert.deepEqual(extractWritePaths({ name: 'read', arguments: { path: 'a' } }), [])
  assert.deepEqual(extractWritePaths({ name: 'apply_patch', arguments: '*** Begin Patch\n*** Add File: x.txt\n*** Update File: y.txt\n*** Delete File: z.txt\n*** Move to: w.txt\n*** End Patch' }), ['x.txt', 'y.txt', 'z.txt', 'w.txt'])
  assert.equal(WRITE_TOOL_NAMES.has('edit'), true)
  assert.equal(SHELL_TOOL_NAMES.has('bash'), true)
  assert.equal(isGitCommitCommand('git -C services/x commit -m "x"'), true)
  assert.equal(isGitCommitCommand('git status'), false)
  assert.equal(isGitCommitCommand(undefined), false)
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ origin: 'subagent' }), true)
  assert.equal(isSubagentSession({ header: { origin: 'cli' } }), false)
})

test('project switch path helpers: normalization, containment and enabled checks', () => {
  const base = mkdtempSync(join(tmpdir(), 'repo-guard-switch-'))
  const tenant = join(base, 'tenant')
  const sub = join(tenant, 'services', 'x')
  const sibling = join(base, 'tenant-other')
  mkdirSync(sub, { recursive: true })
  mkdirSync(sibling, { recursive: true })
  assert.equal(normalizeProjectPath('  '), '')
  assert.equal(normalizeProjectPath(tenant + '/'), tenant)
  assert.equal(normalizeProjectPath('tenant', { base }), tenant)
  assert.deepEqual(normalizeEnabledProjects([tenant + '/', tenant, ' ', sibling]), [tenant, sibling])
  assert.deepEqual(normalizeEnabledProjects({ get: () => [tenant] }), [tenant])
  assert.deepEqual(normalizeEnabledProjects(''), [])
  assert.deepEqual(normalizeEnabledProjects(undefined), [])
  assert.equal(isProjectEnabled(sub, [tenant]), true)
  assert.equal(isProjectEnabled(tenant, [tenant]), true)
  assert.equal(isProjectEnabled(sub, { get: () => [tenant] }), true)
  assert.equal(isProjectEnabled(sibling, [tenant]), false)
  assert.equal(isProjectEnabled(tenant, [sub]), false)
  assert.equal(isProjectEnabled(tenant, []), false)
  assert.equal(isProjectEnabled(tenant, undefined), false)
  assert.equal(isProjectEnabled(null, [tenant]), false)
  rmSync(base, { recursive: true, force: true })
})

test('snapshot reminder: a nested commit + pending snapshot steers one repo-guard message at turn-stopping', async () => {
  const { base, root, small } = makeNestedProject()
  const h = harness([root])
  const session = { id: 'r1', header: { cwd: root, origin: 'cli' } }
  const agent = await h.registerAgent(session)
  // no commit yet → stopping does nothing
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 0)
  // a commit result on a shell tool arms the reminder (snapshot still pending afterwards)
  commitInSmall(root, small)
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git -C services/small commit -m "small second"' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 1)
  const message = agent.steered[0]
  assert.equal(message.source.kind, 'repo-guard')
  const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
  assert.match(text, /services\/small/)
  assert.match(text, /action="snapshot"/)
  assert.match(text, /repo_guard/)
  // a second commit with the same pending list does not repeat the reminder
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 1)
  // read-only repo_guard calls (status / snapshot --check) must NOT reset the reminder key
  await h.emit('tools/result', { name: 'repo_guard', arguments: { action: 'status' }, agent })
  await h.emit('tools/result', { name: 'repo_guard', arguments: { action: 'snapshot' }, agent })
  commitInSmall(root, small, 'b2\n')
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git -C services/small commit -m "small third"' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 1)
  // applying the snapshot (repo_guard tool) resets the reminder key, so a later commit reminds again
  let res = await h.callTool('repo_guard', { action: 'snapshot', apply: true, msg: 'feat: sync small' }, session)
  assert.equal(res.ok, true)
  await h.emit('tools/result', { name: 'repo_guard', arguments: { action: 'snapshot', apply: true, msg: 'feat: sync small' }, agent })
  commitInSmall(root, small, 'c\n')
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git -C services/small commit -m "small third"' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 2)
  // once the snapshot is applied, stopping produces no reminder
  res = await h.callTool('repo_guard', { action: 'snapshot', apply: true, msg: 'feat: sync small' }, session)
  assert.equal(res.ok, true)
  await h.emit('tools/result', { name: 'repo_guard', arguments: { action: 'snapshot', apply: true, msg: 'feat: sync small' }, agent })
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 2)
  rmSync(base, { recursive: true, force: true })
})

test('snapshot reminder: non-commit shells, subagent sessions and failed steer are handled', async () => {
  const { base, root, small } = makeNestedProject()
  const h = harness([root])
  commitInSmall(root, small)
  // a non-commit shell result does not arm the reminder
  const session = { id: 'r2', header: { cwd: root, origin: 'cli' } }
  const agent = { session, steered: [], steer(message) { this.steered.push(message) } }
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git status' }, agent })
  await h.emit('agent/turn-stopping', { agent })
  assert.equal(agent.steered.length, 0)
  // subagent commit results are ignored
  const subAgent = { session: { id: 'r3', header: { cwd: root, origin: 'subagent' } }, steered: [], steer(message) { this.steered.push(message) } }
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent: subAgent })
  await h.emit('agent/turn-stopping', { agent: subAgent })
  assert.equal(subAgent.steered.length, 0)
  // steer failure warns and keeps the reminder armed for the next stop
  let fail = true
  const flaky = {
    session,
    steered: [],
    steer(message) {
      if (fail) throw new Error('steer down')
      this.steered.push(message)
    },
  }
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent: flaky })
  await h.emit('agent/turn-stopping', { agent: flaky })
  assert.equal(flaky.steered.length, 0)
  assert.equal(h.warnings.some((w) => w.includes('steer failed: steer down')), true)
  fail = false
  await h.emit('agent/turn-stopping', { agent: flaky })
  assert.equal(flaky.steered.length, 1)
  // session without cwd: no throw, no steer
  const noCwd = { id: 'r4', header: {} }
  const noCwdAgent = { session: noCwd, steered: [], steer(message) { this.steered.push(message) } }
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent: noCwdAgent })
  await h.emit('agent/turn-stopping', { agent: noCwdAgent })
  assert.equal(noCwdAgent.steered.length, 0)
  rmSync(base, { recursive: true, force: true })
  // remounting on a fresh harness still registers cleanly
  assert.ok(harness(['/acme/tenant']).toolDef('repo_guard'))
})
