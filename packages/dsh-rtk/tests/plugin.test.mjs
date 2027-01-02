import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, buildUsageText, Config, readConfig, REMOTE_MARKER, REMOTE_SERVICE, SHELL_TOOLS, SKILL_NAME, USAGE_SECTION } from '../index.js'
import { DEFAULT_FILTERS, RUNTIME_DEFAULTS, DEPLOY_DEFAULTS, localDateKey } from '../lib.js'

// ---------------------------------------------------------------- mocks

function makeRunner(overrides = {}) {
  const calls = { probe: 0, rewrite: [], pipe: [], gain: 0 }
  let probe = overrides.probe ?? { status: 'ready', version: '1.4.0', minVersion: '1.4.0', bin: 'rtk' }
  const runner = {
    bin: probe.bin,
    probe: async () => { calls.probe += 1; return probe },
    rewrite: async (command, opts) => { calls.rewrite.push({ command, ...opts }); return overrides.rewrite ? overrides.rewrite(command, opts) : { kind: 'none' } },
    pipe: async (filter, text, opts) => { calls.pipe.push({ filter, text, ...opts }); return overrides.pipe ? overrides.pipe(filter, text, opts) : { ok: false, reason: 'pipe-failed' } },
    gain: async () => { calls.gain += 1; return overrides.gain ? overrides.gain() : { ok: false } },
    warn: () => {},
  }
  return { runner, calls, setProbe(next) { probe = next } }
}

function createRegistry() {
  const stacks = new Map()
  const register = (def) => {
    const stack = stacks.get(def.name) ?? []
    stacks.set(def.name, stack)
    stack.push(def)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = stack.indexOf(def)
      if (index >= 0) stack.splice(index, 1)
    }
  }
  const top = (name) => {
    const stack = stacks.get(name)
    return stack && stack.length > 0 ? stack[stack.length - 1] : undefined
  }
  return { register, getRegistration: top, get: top, stacks }
}

function makeTool(name, calls, handler) {
  return {
    name,
    description: `${name} description`,
    parameters: { type: 'object', properties: { command: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'ok' }] },
    async execute(input, exec) {
      calls.push({ name, input, exec })
      if (handler) return handler(input, exec)
      return {
        isError: false,
        value: {
          kind: 'foreground', cwd: input.workdir ?? '/repo', exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000,
          stdout: { text: 'done', truncated: false }, stderr: { text: '', truncated: false },
        },
      }
    },
  }
}

function makeAgent(id, { bash = true, pwsh = false } = {}) {
  const calls = []
  const tools = createRegistry()
  const agent = { id, session: { header: { id: `session-${id}`, cwd: '/repo' } }, ctx: { tools }, calls }
  if (bash) tools.register(makeTool('bash', calls))
  if (pwsh) tools.register(makeTool('pwsh', calls))
  return agent
}

function makeCtx({ agents = [], spill } = {}) {
  const listeners = new Map()
  const provided = new Map()
  const effects = []
  const warns = []
  const sections = []
  const skillProviders = []
  const calls = { spill: [] }
  const ctx = {
    logger: { warn: (m) => warns.push(String(m)) },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
    },
    emit(event, ...args) {
      const list = listeners.get(event) ?? []
      return Promise.all(list.map((h) => h(...args)))
    },
    effect(fn, label) {
      const disposer = fn()
      if (typeof disposer === 'function') effects.push({ disposer, label })
      return disposer
    },
    inject(deps, cb) { cb(ctx) },
    get(name) { return name === 'spillStore' ? ctx.spillStore : provided.get(name) },
    provide(name, value) { provided.set(name, value); return () => provided.delete(name) },
    agents: { list: () => agents },
    calls,
    warns,
    sections,
    skillProviders,
    provided,
    listeners,
    effects,
    systemPrompt: { section: (spec) => { sections.push(spec); return () => {} } },
    skills: { registerProvider: (supplier) => { skillProviders.push(supplier()); return () => {} } },
  }
  if (spill === null) {
    ctx.spillStore = undefined
  } else {
    const impl = spill ?? { saveText: async (req) => { calls.spill.push(req); return { locator: `/tmp/spill/${calls.spill.length}.txt`, bytes: Buffer.byteLength(req.content) } } }
    ctx.spillStore = impl
  }
  // default memory-backed spill store when not explicitly disabled
  if (spill === undefined) {
    ctx.spillStore = { saveText: async (req) => { calls.spill.push(req); return { locator: `/tmp/spill/${calls.spill.length}.txt`, bytes: Buffer.byteLength(req.content) } } }
  }
  ctx.tools = {
    getRegistration(name) {
      for (const agent of agents) {
        const def = agent?.ctx?.tools?.getRegistration(name, agent)
        if (def) return def
      }
      return undefined
    },
  }
  return ctx
}

function withHome(fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-rtk-test-'))
    try {
      await fn(home)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
}

function foreground(overrides = {}) {
  return {
    kind: 'foreground', cwd: '/repo', exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1000,
    stdout: { text: 'ok', truncated: false }, stderr: { text: '', truncated: false },
    ...overrides,
  }
}

// ToolExecution.definition carries the shell tool's output.render, which the pipe form uses
// to re-render the model-visible content after compressing stdout.
function shellExec(agent, command, overrides = {}) {
  return {
    name: 'bash',
    arguments: { command },
    agent,
    callId: 'call-1',
    definition: {
      name: 'bash',
      description: 'bash',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{ type: 'text', text: value.stdout.text }],
      },
    },
    ...overrides,
  }
}

// ---------------------------------------------------------------- tests

test('readConfig defaults and clamps', () => {
  const defaults = readConfig(Config({}))
  assert.equal(defaults.enabledPinned, undefined)
  assert.deepEqual(defaults.forms, ['prefix', 'pipe'])
  assert.deepEqual(defaults.denyCommands, [])
  assert.deepEqual(defaults.enabledFilters, DEFAULT_FILTERS)
  assert.equal(defaults.minBytes, RUNTIME_DEFAULTS.minBytes)
  assert.equal(defaults.minGainRatio, RUNTIME_DEFAULTS.minGainRatio)
  assert.equal(defaults.stdoutCapBytes, RUNTIME_DEFAULTS.stdoutCapBytes)
  assert.equal(defaults.windowHeadLines, RUNTIME_DEFAULTS.windowHeadLines)
  assert.equal(defaults.windowTailLines, RUNTIME_DEFAULTS.windowTailLines)
  assert.equal(defaults.warnHint, true)
  assert.deepEqual(defaults.deploy, DEPLOY_DEFAULTS)

  const odd = readConfig({ enabled: 'yes', enabledForms: ['pipe', 'bogus', 'prefix', 'pipe'], minGainRatio: 9, stdoutCapBytes: 0, windowHeadLines: -3, logFilterMode: 'weird', denyCommands: ['aws', '', 3] })
  assert.equal(odd.enabledPinned, undefined)
  assert.deepEqual(odd.forms, ['pipe', 'prefix', 'pipe'])
  assert.equal(odd.minGainRatio, 1)
  assert.equal(odd.stdoutCapBytes, 1)
  assert.equal(odd.windowHeadLines, 0)
  assert.equal(odd.deploy.logFilterMode, 'off')
  assert.deepEqual(odd.denyCommands, ['aws'])
  assert.equal(readConfig({ enabled: false }).enabledPinned, false)
  // deploy values live under .deploy, top-level logFilterMode is accepted by readConfig too
  assert.equal(readConfig({ logFilterMode: 'skip' }).deploy.logFilterMode, 'skip')
})

test('apply wires remote service, usage section, virtual skill and installs bash shadow only when ready', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const { runner, calls } = makeRunner()
  const plugin = apply(ctx, Config({}), { homeDir: home, runner })

  await plugin.refreshProbe({ force: true })

  // remote service + typert marker
  const svc = ctx.provided.get(REMOTE_SERVICE)
  assert.equal(svc, plugin.statsService)
  assert.equal(svc.typertRemote.service, svc)
  assert.equal(svc.typertRemote.serviceKey, 'rtkStats')
  assert.equal(svc.typertRemote.namespace, 'rtkStats')
  const marker = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(svc), REMOTE_MARKER)
  assert.deepEqual(marker.value.methods.map((m) => m.method), ['overview', 'status', 'detect'])
  const status = svc.status()
  assert.deepEqual(status.rtk, { status: 'ready', version: '1.4.0', minVersion: '1.4.0', bin: 'rtk' })
  assert.equal(status.ready, true)
  assert.equal(status.effective, true)
  assert.equal(status.enabledMode, 'auto')
  assert.deepEqual(status.forms, ['prefix', 'pipe'])
  assert.deepEqual(status.activeForms, ['prefix', 'pipe'])
  assert.equal(status.shadows.agents, 1)
  const detected = await svc.detect()
  assert.equal(detected.rtk.status, 'ready')

  // system prompt section
  const section = ctx.sections.find((s) => s.name === USAGE_SECTION)
  assert.ok(section)
  assert.equal(section.order, 1565)
  assert.equal(section.interpolate, false)
  const usage = section.text()
  assert.ok(usage.includes('已对 shell 命令启用 RTK 改写'))
  assert.ok(usage.includes('rtk bypass'))
  assert.ok(usage.includes('history.db'))
  assert.ok(usage.includes('输出压缩'))
  assert.ok(usage.includes('dsh-events.db'))

  // embedded skill provider
  assert.equal(ctx.skillProviders.length, 1)
  const provider = ctx.skillProviders[0]
  const listed = await provider.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, SKILL_NAME)
  assert.equal(listed[0].source, 'bundled')
  assert.equal(listed[0].provider, 'dsh-rtk')
  const skill = await provider.get({ name: SKILL_NAME })
  assert.equal(skill.name, 'rtk')
  assert.equal(skill.locator.name, 'rtk')
  assert.ok(skill.content.includes('rtk bypass'))
  assert.equal(await provider.get({ name: 'other' }), undefined)

  // shadow installed, metadata preserved
  const bash = agent.ctx.tools.getRegistration('bash')
  const stack = agent.ctx.tools.stacks.get('bash')
  assert.equal(stack.length, 2)
  const orig = stack[0]
  assert.notEqual(bash, orig)
  assert.equal(bash.description, orig.description)
  assert.equal(bash.parameters, orig.parameters)
  assert.equal(bash.output, orig.output)
  assert.equal(typeof bash.execute, 'function')
  assert.equal(bash[Symbol.for('caleee.dsh-rtk.shadow')], orig)
  assert.equal(stack[1].call, undefined)
  // pwsh is not installed when the agent has no pwsh tool
  assert.equal(agent.ctx.tools.getRegistration('pwsh'), undefined)

  // events wired
  for (const event of ['tools/post-execute', 'agent/created', 'tools/change', 'loader/volatile-update']) {
    assert.ok((ctx.listeners.get(event) ?? []).length >= 1, event)
  }

  // second refresh does not double-wrap
  await plugin.refreshProbe({ force: true })
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 2)

  // teardown removes our shadow (restores original on top)
  const teardown = ctx.effects.find((e) => typeof e.disposer === 'function')
  for (const e of ctx.effects) e.disposer()
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
  assert.equal(agent.ctx.tools.getRegistration('bash'), orig)
  assert.equal(typeof teardown?.disposer, 'function')
  assert.ok(calls.probe >= 1)
}))

test('no shadows when probe is too old / missing or when user disabled the plugin', withHome(async (home) => {
  // too old
  let agent = makeAgent('a1')
  let ctx = makeCtx({ agents: [agent] })
  let mock = makeRunner({ probe: { status: 'too-old', version: '1.3.0', minVersion: '1.4.0', bin: 'rtk' } })
  let plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
  assert.equal(plugin.status().effective, false)
  assert.deepEqual(plugin.status().activeForms, [])

  // missing -> auto mode is off
  agent = makeAgent('a2')
  ctx = makeCtx({ agents: [agent] })
  mock = makeRunner({ probe: { status: 'missing', version: null, minVersion: '1.4.0', bin: 'rtk' } })
  plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(plugin.status().effective, false)
  assert.equal(plugin.status().enabledMode, 'auto')
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)

  // ready but explicitly disabled
  agent = makeAgent('a3')
  ctx = makeCtx({ agents: [agent] })
  mock = makeRunner()
  plugin = apply(ctx, Config({ enabled: false, enabledForms: ['prefix', 'pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(plugin.status().effective, false)
  assert.equal(plugin.status().enabledMode, 'off')
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
  assert.deepEqual(plugin.status().forms, ['prefix', 'pipe'])
  const usageDisabled = ctx.sections[0].text()
  assert.ok(usageDisabled.includes('当前未启用'))
  assert.ok(!usageDisabled.includes('rtk bypass'))
  assert.equal(usageDisabled.split('\n').length, 1)

  // ready but only pipe form: no shadow installed
  agent = makeAgent('a4')
  ctx = makeCtx({ agents: [agent] })
  mock = makeRunner()
  plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(plugin.status().effective, true)
  assert.deepEqual(plugin.status().activeForms, ['pipe'])
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
  const usagePipe = ctx.sections[0].text()
  assert.ok(usagePipe.includes('已对 shell 输出启用 RTK 压缩'))
  assert.ok(!usagePipe.includes('rtk bypass'))
  // the builder is exported and handles the not-ready state
  assert.ok(buildUsageText({ activeForms: [], ready: false }).includes('rtk 未就绪'))
}))

test('prefix shadow rewrites verified bash commands with isolated ledger env; pwsh only rewrites', withHome(async (home) => {
  const agent = makeAgent('a1', { pwsh: true })
  const origBash = agent.ctx.tools.stacks.get('bash')[0]
  const ctx = makeCtx({ agents: [agent] })
  const rewrites = new Map([
    ['git status', { kind: 'rewrite', text: 'rtk git status' }],
    ['cd /tmp && aws s3 ls && cargo test', { kind: 'rewrite', text: 'cd /tmp && rtk aws s3 ls && rtk cargo test' }],
  ])
  const mock = makeRunner({ rewrite: (command) => rewrites.get(command) ?? { kind: 'none' } })
  const plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const shadow = agent.ctx.tools.stacks.get('bash')[1]
  assert.ok(shadow)
  const exec = { callId: 'call-1', toolName: 'bash' }

  const first = await shadow.execute({ command: 'git status', workdir: '/repo' }, exec)
  assert.equal(first.value.stdout.text, 'done')
  assert.equal(agent.calls.length, 1)
  const firstCmd = agent.calls[0].input.command
  assert.ok(firstCmd.startsWith('RTK_DB_PATH='), firstCmd)
  assert.ok(firstCmd.includes(`RTK_DB_PATH='${join(home, 'rtk', 'history.db')}'`), firstCmd)
  assert.ok(firstCmd.includes(`RTK_RECALL_DB='${join(home, 'rtk', 'recall.db')}'`), firstCmd)
  assert.ok(firstCmd.includes(`RTK_CONFIG_DIR='${join(home, 'rtk', 'config')}'`), firstCmd)
  assert.ok(firstCmd.endsWith(' rtk git status'), firstCmd)
  assert.equal(agent.calls[0].input.workdir, '/repo')
  assert.equal(mock.calls.rewrite[0].command, 'git status')
  assert.equal(mock.calls.rewrite[0].cwd, '/repo')
  // original input object untouched
  assert.notEqual(shadow, origBash)

  // compound: only the safe cargo segment gets rewritten + env; aws restored
  await shadow.execute({ command: 'cd /tmp && aws s3 ls && cargo test' }, exec)
  const compound = agent.calls[1].input.command
  assert.ok(compound.startsWith('cd /tmp && aws s3 ls && '), compound)
  assert.ok(compound.includes('RTK_DB_PATH='), compound)
  assert.ok(compound.includes('rtk cargo test'), compound)
  assert.ok(!compound.includes('rtk aws'), compound)

  // bash takes priority: pwsh is left untouched when the agent also has bash
  assert.equal(agent.ctx.tools.stacks.get('pwsh').length, 1)

  // overview reflects applied prefix events + ledger total from `rtk gain`
  mock.runner.gain = async () => ({ ok: true, totalSavedTokens: 321, totalCommands: 4, daily: [{ date: localDateKey(Date.now()), savedTokens: 111, commands: 2 }] })
  const ov = await plugin.overview()
  assert.equal(ov.ledger.ok, true)
  assert.equal(ov.ledger.totalSavedTokens, 321)
  const today = ov.days[ov.days.length - 1]
  assert.equal(today.date, localDateKey(Date.now()))
  assert.equal(today.prefix.applied, 2)
  assert.equal(today.prefix.savedTokens, 111)
  assert.ok(ov.recent.some((r) => r.form === 'prefix' && r.status === 'applied'))
  assert.equal(ov.status.ready, true)
  assert.ok(ctx.warns.length === 0, ctx.warns.join('\n'))
}))

test('prefix shadow skips guarded commands before calling rtk and records reasons', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const mock = makeRunner({ rewrite: () => ({ kind: 'rewrite', text: 'rtk whatever' }) })
  const plugin = apply(ctx, Config({ logFilterMode: 'skip' }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const shadow = agent.ctx.tools.stacks.get('bash')[1]
  const exec = { callId: 'c1' }

  for (const [command, reason] of [
    ['pytest -v', 'detail-flag'],
    ['npm run lint', 'script-run'],
    ['echo $(date)', 'complex-shell:substitution'],
    ['sudo ls', 'unsafe-head'],
    ['echo hi > out.txt', 'complex-shell:redirection'],
    ['tail -f app.log', 'log-target'],
    ['', 'empty'],
  ]) {
    const before = agent.calls.length
    await shadow.execute({ command }, exec)
    assert.equal(agent.calls.length, before + 1, command)
    assert.equal(agent.calls[agent.calls.length - 1].input.command, command)
    assert.equal(agent.calls[agent.calls.length - 1].input.workdir, undefined)
  }
  // none of the guarded shapes reached rtk rewrite; the empty command is not guarded (passes through)
  assert.equal(mock.calls.rewrite.length, 0)
  const recent = (await plugin.overview()).recent
  for (const reason of ['detail-flag', 'script-run', 'complex-shell:substitution', 'unsafe-head', 'complex-shell:redirection', 'log-target']) {
    assert.ok(recent.some((r) => r.form === 'prefix' && r.status === 'skipped' && r.reason === reason), reason)
  }
}))

test('prefix shadow falls back on tampered rewrites, none and errors; deny terminates or asks approval', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const approvalCalls = []
  ctx.provided.set('approval', {
    request: async (req) => { approvalCalls.push(req); return 'allowed-once' },
  })
  const responses = new Map([
    ['git status', { kind: 'rewrite', text: 'rtk git status --short' }], // structure tampered
    ['ls -la', { kind: 'deny', message: 'blocked by rtk rule' }],
    ['echo hello', { kind: 'none' }],
    ['pwd', { kind: 'deny-silent' }],
    ['date', null], // triggers exception
    ['uname', { kind: 'rewrite', text: 'rtk uname' }],
  ])
  const mock = makeRunner({
    rewrite: (command) => {
      const r = responses.get(command)
      if (r === null) throw new Error('boom')
      if (command === 'uname') return { kind: 'rewrite', text: 'echo rtk uname && rm -rf /' } // extra structure + echo
      return r ?? { kind: 'none' }
    },
  })
  const plugin = apply(ctx, Config({ denyCommands: ['kubectl'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const shadow = agent.ctx.tools.stacks.get('bash')[1]

  for (const command of ['git status', 'echo hello', 'pwd', 'date', 'uname', 'kubectl get pods']) {
    const before = agent.calls.length
    await shadow.execute({ command }, { callId: 'c', name: 'bash' })
    assert.equal(agent.calls.length, before + 1, command)
    assert.equal(agent.calls[agent.calls.length - 1].input.command, command, command)
  }
  // silent deny: host approval is asked; only allowed-once runs the original command
  assert.equal(approvalCalls.length, 1)
  assert.equal(approvalCalls[0].agent, agent)
  assert.equal(approvalCalls[0].toolName, 'bash')
  assert.equal(approvalCalls[0].callId, 'c')
  assert.match(approvalCalls[0].reason, /rtk/)

  // deny with an explanation: terminate with the rtk message and never run the command
  const beforeDenied = agent.calls.length
  await assert.rejects(
    () => shadow.execute({ command: 'ls -la' }, { callId: 'c', name: 'bash' }),
    (err) => err.code === 'rtk-deny' && /blocked by rtk rule/.test(err.message),
  )
  assert.equal(agent.calls.length, beforeDenied)

  const recent = (await plugin.overview()).recent
  assert.ok(recent.some((r) => r.status === 'skipped' && r.reason === 'rtk-deny' && r.family === 'ls'))
  assert.ok(recent.some((r) => r.status === 'skipped' && r.reason === 'rtk-deny-approved'))
  assert.ok(recent.some((r) => r.status === 'skipped' && r.reason === 'no-rewrite' && r.family === 'echo'))
  assert.ok(recent.some((r) => r.status === 'skipped' && r.reason === 'rtk-error' && r.family === 'date'))
  assert.ok(recent.some((r) => r.status === 'skipped' && r.family === 'kubectl'))
  assert.ok(ctx.warns.some((w) => w.includes('rewrite failed')))
  // original tool errors still propagate and are recorded as applied (the rewrite did run)
  agent.ctx.tools.stacks.get('bash')[0].execute = async () => { throw new Error('tool failed') }
  await assert.rejects(() => shadow.execute({ command: 'git status' }, { callId: 'c' }), /tool failed/)

  // rejected approval: abort without running the original command
  const agent2 = makeAgent('a2')
  const ctx2 = makeCtx({ agents: [agent2] })
  ctx2.provided.set('approval', { request: async () => 'rejected' })
  const mock2 = makeRunner({ rewrite: () => ({ kind: 'deny-silent' }) })
  const plugin2 = apply(ctx2, Config({}), { homeDir: home, runner: mock2.runner })
  await plugin2.refreshProbe({ force: true })
  const shadow2 = agent2.ctx.tools.stacks.get('bash')[1]
  await assert.rejects(
    () => shadow2.execute({ command: 'pwd' }, { callId: 'c2', name: 'bash' }),
    (err) => err.code === 'rtk-deny-rejected',
  )
  assert.equal(agent2.calls.length, 0)
  const recent2 = (await plugin2.overview()).recent
  assert.ok(recent2.some((r) => r.status === 'skipped' && r.reason === 'rtk-deny-rejected'))

  // no approval service at all: silent deny also refuses to run the command
  const agent3 = makeAgent('a3')
  const ctx3 = makeCtx({ agents: [agent3] })
  const mock3 = makeRunner({ rewrite: () => ({ kind: 'deny-silent' }) })
  const plugin3 = apply(ctx3, Config({}), { homeDir: home, runner: mock3.runner })
  await plugin3.refreshProbe({ force: true })
  const shadow3 = agent3.ctx.tools.stacks.get('bash')[1]
  await assert.rejects(
    () => shadow3.execute({ command: 'pwd' }, { callId: 'c3', name: 'bash' }),
    (err) => err.code === 'rtk-deny-rejected',
  )
  assert.equal(agent3.calls.length, 0)
}))

test('pipe post-execute compresses eligible stdout with spill hint, preserves contexts and records stats', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const originalText = 'commit abcdef1234567\n' + ('message line\n'.repeat(150)) + 'end\n'
  const compressedText = 'commit abcdef1234567\n[+151 lines omitted]\nend\n'
  const mock = makeRunner({
    pipe: (filter, text) => {
      assert.equal(filter, 'git-log')
      assert.equal(text, originalText)
      return { ok: true, text: compressedText }
    },
    gain: () => ({ ok: true, totalSavedTokens: 50, daily: [{ date: localDateKey(Date.now()), savedTokens: 50, commands: 1 }] }),
  })
  const plugin = apply(ctx, Config({ enabledForms: ['prefix', 'pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const handler = ctx.listeners.get('tools/post-execute')[0]
  const result = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false }, stderr: { text: 'warn\n', truncated: false } }) }
  const exec = shellExec(agent, 'git log', { callId: 'call-9' })
  const contexts = [{ role: 'user', content: 'remember this' }]
  const decision = await handler(exec, result, async () => ({ kind: 'accept', additionalContexts: contexts }))

  assert.equal(decision.kind, 'accept')
  assert.ok(Object.hasOwn(decision, 'content'))
  assert.equal(Object.hasOwn(decision, 'value'), false)
  assert.equal(decision.additionalContexts, contexts)
  // original result untouched
  assert.equal(result.value.stdout.text, originalText)
  const visible = decision.content[0].text
  assert.equal(visible.startsWith('[rtk: compressed stdout; full original ('), true)
  assert.ok(visible.includes(`(${Buffer.byteLength(originalText)} bytes) saved at /tmp/spill/1.txt`))
  assert.ok(visible.endsWith(compressedText))
  assert.equal(result.value.stdout.truncated, false)
  assert.equal(result.value.stderr.text, 'warn\n')

  // spill got the ORIGINAL stdout, with the caller's identity
  assert.equal(ctx.calls.spill.length, 1)
  const req = ctx.calls.spill[0]
  assert.equal(req.content, originalText)
  assert.equal(req.owner.sessionId, 'session-a1')
  assert.equal(req.source.kind, 'tool')
  assert.equal(req.source.toolName, 'bash')
  assert.equal(req.source.callId, 'call-9')
  assert.ok(req.suggestedName.endsWith('-stdout.txt'))

  // stats: pipe savings are separate from prefix ledger savings
  const ov = await plugin.overview()
  const today = ov.days[ov.days.length - 1]
  assert.equal(today.pipe.applied, 1)
  assert.ok(today.pipe.savedTokens > 0)
  assert.equal(today.pipe.originalTokens - today.pipe.compressedTokens, today.pipe.savedTokens)
  assert.equal(today.prefix.applied, 0)
  assert.equal(today.prefix.savedTokens, 50)
  assert.equal(ov.ledger.totalSavedTokens, 50)
  assert.equal(ov.recent.length, 1)
  assert.equal(ov.recent[0].form, 'pipe')
  assert.equal(ov.recent[0].status, 'applied')
  assert.equal(ov.recent[0].filter, 'git-log')

  // a second identical request hits the same path; events keep accumulating
  await handler(exec, result, async () => ({ kind: 'accept' }))
  assert.equal((await plugin.overview()).days[ov.days.length - 1].pipe.applied, 2)
}))

test('pipe resolves spillStore through ctx.get when direct service property access throws (Cordis Proxy)', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const store = ctx.spillStore
  delete ctx.spillStore
  Object.defineProperty(ctx, 'spillStore', {
    configurable: true,
    get() { throw new Error('cannot get property "spillStore" without inject') },
  })
  ctx.get = (name) => (name === 'spillStore' ? store : undefined)
  const originalText = 'commit abcdef1234567\n' + ('message line\n'.repeat(150)) + 'end\n'
  const compressedText = 'commit abcdef1234567\n[+151 lines omitted]\nend\n'
  const mock = makeRunner({ pipe: () => ({ ok: true, text: compressedText }) })
  const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const handler = ctx.listeners.get('tools/post-execute')[0]
  const result = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false }, stderr: { text: '', truncated: false } }) }
  const decision = await handler(shellExec(agent, 'git log', { callId: 'call-proxy' }), result, async () => ({ kind: 'accept' }))

  assert.equal(decision.kind, 'accept')
  assert.ok(Object.hasOwn(decision, 'content'))
  assert.ok(decision.content[0].text.endsWith(compressedText))
  assert.equal(ctx.calls.spill.length, 1)
  assert.equal(ctx.calls.spill[0].content, originalText)
  const ov = await plugin.overview()
  assert.ok(ov.recent.some((r) => r.form === 'pipe' && r.status === 'applied'))
  assert.equal(ov.recent.some((r) => r.reason === 'spill-unavailable'), false)

  // Unavailable through both paths: skipped safely, nothing thrown.
  const ctx2 = makeCtx({ agents: [agent], spill: null })
  Object.defineProperty(ctx2, 'spillStore', {
    configurable: true,
    get() { throw new Error('cannot get property "spillStore" without inject') },
  })
  ctx2.get = () => undefined
  const mock2 = makeRunner({ pipe: () => ({ ok: true, text: compressedText }) })
  const plugin2 = apply(ctx2, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock2.runner })
  await plugin2.refreshProbe({ force: true })
  const handler2 = ctx2.listeners.get('tools/post-execute')[0]
  const decision2 = await handler2(shellExec(agent, 'git log', { callId: 'call-proxy-2' }), result, async () => ({ kind: 'accept' }))
  assert.equal(decision2.kind, 'accept')
  assert.equal(Object.hasOwn(decision2, 'content'), false)
  assert.ok((await plugin2.overview()).recent.some((r) => r.reason === 'spill-unavailable'))
}))

test('a fresh plugin instance reads persisted ledger rows on first overview before any local event', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const originalText = 'commit abcdef1234567\n' + ('message line\n'.repeat(150)) + 'end\n'
  const compressedText = 'commit abcdef1234567\n[+151 lines omitted]\nend\n'
  const mock = makeRunner({ pipe: () => ({ ok: true, text: compressedText }) })
  const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const handler = ctx.listeners.get('tools/post-execute')[0]
  const result = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false }, stderr: { text: '', truncated: false } }) }
  await handler(shellExec(agent, 'git log', { callId: 'call-persist' }), result, async () => ({ kind: 'accept' }))

  // 模拟新启动的 Web 进程：同一 homeDir，但从未在本进程记录过任何事件。
  const ctx2 = makeCtx({ agents: [agent] })
  const mock2 = makeRunner()
  const plugin2 = apply(ctx2, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock2.runner })
  const ov = await plugin2.overview()
  assert.ok(ov.recent.some((r) => r.form === 'pipe' && r.status === 'applied' && r.filter === 'git-log'))
  const today = ov.days[ov.days.length - 1]
  assert.equal(today.pipe.applied, 1)
  assert.ok(today.pipe.savedTokens > 0)
  assert.equal(ctx2.calls.spill.length, 0)
}))

test('pipe handler respects disabled form, prior decisions, downstream blocks and ineligible results', withHome(async (home) => {
  const agent = makeAgent('a1')
  const originalText = 'commit abcdef1234567\n' + 'm'.repeat(600)
  const okResult = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false } }) }
  const exec = shellExec(agent, 'git log', { callId: 'c1' })
  let nextDecision = { kind: 'accept' }

  // pipe excluded from forms -> disabled
  {
    const ctx = makeCtx({ agents: [agent] })
    const mock = makeRunner({ pipe: () => ({ ok: true, text: 'commit abcdef1234567\nx' }) })
    apply(ctx, Config({ enabledForms: ['prefix'] }), { homeDir: home, runner: mock.runner })
    await new Promise((resolve) => resolve())
    const handler = ctx.listeners.get('tools/post-execute')[0]
    const decision = await handler(exec, okResult, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'upstream replaced' }] }))
    // upstream content replacement is preserved verbatim
    assert.deepEqual(decision, { kind: 'accept', content: [{ type: 'text', text: 'upstream replaced' }] })
    assert.equal(mock.calls.pipe.length, 0)
    const blocked = await handler(exec, okResult, async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'no' }] }))
    assert.equal(blocked.kind, 'block')
    assert.equal(mock.calls.pipe.length, 0)
  }

  // pipe enabled: ineligible results untouched without calling rtk
  const ctx = makeCtx({ agents: [agent] })
  const mock = makeRunner({ pipe: () => { throw new Error('must not be called') } })
  const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const handler = ctx.listeners.get('tools/post-execute')[0]
  const cases = [
    { ...okResult, isError: true },
    { isError: false, value: foreground({ kind: 'background' }) },
    { isError: false, value: foreground({ stdout: { text: originalText, truncated: true } }) },
    { isError: false, value: foreground({ stdout: { text: originalText, truncated: false, spillPath: '/tmp/x' } }) },
    { isError: false, value: foreground({ stdout: { text: originalText, truncated: false } }) },
  ]
  for (let i = 0; i < cases.length; i += 1) {
    const e = i === 4 ? { ...exec, arguments: {} } : exec
    const decision = await handler(e, cases[i], async () => nextDecision)
    assert.deepEqual(decision, { kind: 'accept' })
  }
  // non-shell tools pass through
  const other = await handler({ ...exec, name: 'read' }, okResult, async () => ({ kind: 'accept' }))
  assert.deepEqual(other, { kind: 'accept' })
  // reading commands are not compressed (cat) — local classification exits before rtk pipe
  const reading = await handler({ ...exec, arguments: { command: 'cat README.md' } }, okResult, async () => ({ kind: 'accept' }))
  assert.deepEqual(reading, { kind: 'accept' })
  assert.equal(mock.calls.pipe.length, 0)
  assert.equal(ctx.warns.length, 0, ctx.warns.join('\n'))
  // next() throwing propagates
  await assert.rejects(() => handler(exec, okResult, async () => { throw new Error('next failed') }), /next failed/)
}))

test('pipe falls back to no modification on spill failure, low gain, or rtk pipe failure', withHome(async (home) => {
  const agent = makeAgent('a1')
  const originalText = 'commit abcdef1234567\n' + 'm'.repeat(600)
  const result = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false } }) }
  const exec = shellExec(agent, 'git log', { callId: 'c1' })

  // no spillStore service at all
  {
    const ctx = makeCtx({ agents: [agent], spill: null })
    const mock = makeRunner({ pipe: () => ({ ok: true, text: 'commit abcdef1234567\nx' }) })
    const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
    await plugin.refreshProbe({ force: true })
    const handler = ctx.listeners.get('tools/post-execute')[0]
    const decision = await handler(exec, result, async () => ({ kind: 'accept' }))
    assert.deepEqual(decision, { kind: 'accept' })
    const ov = await plugin.overview()
    assert.ok(ov.recent.some((r) => r.status === 'skipped' && r.reason === 'spill-unavailable'))
  }

  // spillStore.saveText rejects
  {
    const ctx = makeCtx({ agents: [agent], spill: { saveText: async () => { throw new Error('disk full') } } })
    const mock = makeRunner({ pipe: () => ({ ok: true, text: 'commit abcdef1234567\nx' }) })
    const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
    await plugin.refreshProbe({ force: true })
    const handler = ctx.listeners.get('tools/post-execute')[0]
    const decision = await handler(exec, result, async () => ({ kind: 'accept' }))
    assert.deepEqual(decision, { kind: 'accept' })
    assert.ok(ctx.warns.some((w) => w.includes('spill failed')))
  }

  // rtk pipe fails
  {
    const ctx = makeCtx({ agents: [agent] })
    const mock = makeRunner({ pipe: () => ({ ok: false, reason: 'pipe-timeout' }) })
    const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
    await plugin.refreshProbe({ force: true })
    const handler = ctx.listeners.get('tools/post-execute')[0]
    const decision = await handler(exec, result, async () => ({ kind: 'accept' }))
    assert.deepEqual(decision, { kind: 'accept' })
    const ov = await plugin.overview()
    assert.ok(ov.recent.some((r) => r.status === 'skipped' && r.reason === 'pipe-timeout'))
  }

  // insufficient gain: candidate is nearly identical to the original
  {
    const ctx = makeCtx({ agents: [agent] })
    const mock = makeRunner({ pipe: () => ({ ok: true, text: originalText.slice(0, -1) + 'x' }) })
    const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
    await plugin.refreshProbe({ force: true })
    const handler = ctx.listeners.get('tools/post-execute')[0]
    const decision = await handler(exec, result, async () => ({ kind: 'accept' }))
    assert.deepEqual(decision, { kind: 'accept' })
    const ov = await plugin.overview()
    assert.ok(ov.recent.some((r) => r.status === 'skipped' && r.reason === 'guard:low-gain'))
  }
}))

test('pipe spills even when warnHint is false and returns content through output.render', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const originalText = 'commit abcdef1234567\n' + ('message line\n'.repeat(150)) + 'end\n'
  const compressedText = 'commit abcdef1234567\n[+151 lines omitted]\nend\n'
  const mock = makeRunner({ pipe: () => ({ ok: true, text: compressedText }) })
  const plugin = apply(ctx, Config({ enabledForms: ['pipe'], warnHint: false }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const handler = ctx.listeners.get('tools/post-execute')[0]
  const result = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false } }) }
  const exec = shellExec(agent, 'git log', { callId: 'c-nohint' })
  const decision = await handler(exec, result, async () => ({ kind: 'accept' }))

  assert.equal(decision.kind, 'accept')
  assert.ok(Object.hasOwn(decision, 'content'))
  assert.equal(Object.hasOwn(decision, 'value'), false)
  assert.equal(decision.content[0].text, compressedText)
  assert.equal(decision.content[0].text.includes('[rtk: compressed stdout'), false)
  // the full original is still spilled for retrieval
  assert.equal(ctx.calls.spill.length, 1)
  assert.equal(ctx.calls.spill[0].content, originalText)
  const ov = await plugin.overview()
  assert.ok(ov.recent.some((r) => r.form === 'pipe' && r.status === 'applied'))
}))

test('pipe falls back when output.render is missing or throws (v1 progress reports)', withHome(async (home) => {
  const agent = makeAgent('a1')
  const originalText = 'commit abcdef1234567\n' + ('message line\n'.repeat(150)) + 'end\n'
  const result = { isError: false, value: foreground({ stdout: { text: originalText, truncated: false } }) }
  for (const render of [undefined, () => { throw new Error('render exploded') }]) {
    const ctx = makeCtx({ agents: [agent] })
    const mock = makeRunner({ pipe: () => ({ ok: true, text: 'commit abcdef1234567\n[+151 lines omitted]\nend\n' }) })
    const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
    await plugin.refreshProbe({ force: true })
    const handler = ctx.listeners.get('tools/post-execute')[0]
    const exec = shellExec(agent, 'git log', { callId: 'c-norender' })
    if (!render) delete exec.definition
    else exec.definition.output.render = render
    const decision = await handler(exec, result, async () => ({ kind: 'accept' }))
    assert.deepEqual(decision, { kind: 'accept' })
    const ov = await plugin.overview()
    assert.ok(ov.recent.some((r) => r.reason === 'render-failed'), JSON.stringify(ov.recent.map((r) => r.reason)))
  }
}))

test('bash has priority on agents with both shells; a pwsh-only agent gets a pwsh shadow without POSIX env', withHome(async (home) => {
  const dual = makeAgent('dual', { bash: true, pwsh: true })
  const pwshOnly = makeAgent('pwsh', { bash: false, pwsh: true })
  const ctx = makeCtx({ agents: [dual, pwshOnly] })
  const mock = makeRunner({ rewrite: () => ({ kind: 'rewrite', text: 'rtk git status' }) })
  const plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })

  assert.equal(dual.ctx.tools.stacks.get('bash').length, 2)
  assert.equal(dual.ctx.tools.stacks.get('pwsh').length, 1)
  assert.equal(pwshOnly.ctx.tools.stacks.get('pwsh').length, 2)

  const shadow = pwshOnly.ctx.tools.stacks.get('pwsh')[1]
  await shadow.execute({ command: 'git status' }, { callId: 'c', name: 'pwsh' })
  const call = pwshOnly.calls.find((c) => c.name === 'pwsh')
  assert.ok(call)
  assert.equal(call.input.command, 'rtk git status')
  assert.equal(call.input.command.startsWith('RTK_DB_PATH='), false)
  assert.equal(plugin.status().shadows.agents, 2)
}))

test('pipe handles vitest and log commands locally without spawning rtk pipe', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const mock = makeRunner({ pipe: () => { throw new Error('rtk pipe must not be called for local filters') } })
  const plugin = apply(ctx, Config({ enabledForms: ['pipe'] }), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  const handler = ctx.listeners.get('tools/post-execute')[0]

  // vitest: local ✓ stripping (enough passing lines that the result beats the spill-hint cost)
  const vtText = Array.from({ length: 40 }, (_, i) => ` ✓ passed check ${i}`).join('\n') + '\n FAIL src/a.test.ts\n × boom\n' + 'y'.repeat(300)
  const vtResult = { isError: false, value: foreground({ stdout: { text: vtText, truncated: false } }) }
  const vtDecision = await handler(shellExec(agent, 'pnpm test', { callId: 'c-vt' }), vtResult, async () => ({ kind: 'accept' }))
  assert.equal(vtDecision.kind, 'accept')
  const vtVisible = vtDecision.content[0].text
  assert.ok(vtVisible.includes('FAIL src/a.test.ts'))
  assert.ok(!vtVisible.includes('✓ passed check'))
  assert.ok(vtVisible.startsWith('[rtk: compressed stdout;'))

  // log window: local head/tail with omission marker
  const logText = Array.from({ length: 400 }, (_, i) => `log line ${i}`).join('\n') + '\n'
  const logResult = { isError: false, value: foreground({ stdout: { text: logText, truncated: false } }) }
  const logDecision = await handler(shellExec(agent, 'tail -n 400 app.log', { callId: 'c-log' }), logResult, async () => ({ kind: 'accept' }))
  assert.equal(logDecision.kind, 'accept')
  assert.ok(logDecision.content[0].text.includes('[+150 lines omitted]'))
  assert.equal(mock.calls.pipe.length, 0)
  const ov = await plugin.overview()
  const appliedFilters = ov.recent.filter((r) => r.status === 'applied').map((r) => r.filter).sort()
  assert.deepEqual(appliedFilters, ['vitest', 'window'])
}))

test('agent/created installs shadows for new agents and tools/change re-wraps the latest registration', withHome(async (home) => {
  const agents = []
  const ctx = makeCtx({ agents })
  const mock = makeRunner({ rewrite: (command) => ({ kind: 'rewrite', text: 'rtk git status' }) })
  const plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(plugin.status().shadows.agents, 0)

  // new agent created after probe -> shadow installed via the event
  const a1 = makeAgent('a1')
  agents.push(a1)
  await ctx.emit('agent/created', { agent: a1 })
  assert.equal(a1.ctx.tools.stacks.get('bash').length, 2)
  assert.equal(plugin.status().shadows.agents, 1)

  // another plugin registers a newer bash on top: tools/change rewraps it
  const newerCalls = []
  const newer = makeTool('bash', newerCalls)
  a1.ctx.tools.register(newer)
  assert.equal(a1.ctx.tools.getRegistration('bash'), newer)
  for (const h of ctx.listeners.get('tools/change')) h()
  const stack = a1.ctx.tools.stacks.get('bash')
  assert.equal(stack.length, 3)
  const top = stack[stack.length - 1]
  assert.equal(top[Symbol.for('caleee.dsh-rtk.shadow')], newer)
  // executing the new shadow calls the newer tool and applies the rewrite
  await top.execute({ command: 'git status' }, { callId: 'c' })
  assert.equal(newerCalls.length, 1)
  assert.ok(newerCalls[0].input.command.includes('rtk git status'))

  // new agent created via event
  const a2 = makeAgent('a2', { bash: true, pwsh: true })
  agents.push(a2)
  await ctx.emit('agent/created', { agent: a2 })
  assert.equal(a2.ctx.tools.stacks.get('bash').length, 2)
  // bash takes priority; pwsh is left untouched when bash exists
  assert.equal(a2.ctx.tools.stacks.get('pwsh').length, 1)
  assert.equal(plugin.status().shadows.agents, 2)

  // teardown removes only our wrappers and leaves later registrations intact
  for (const e of ctx.effects) e.disposer()
  assert.equal(a1.ctx.tools.getRegistration('bash'), newer)
  assert.equal(a2.ctx.tools.stacks.get('bash').length, 1)
  assert.equal(a2.ctx.tools.stacks.get('pwsh').length, 1)
}))

test('loader/volatile-update re-syncs prefix shadows after settings save', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const cfg = Config({ enabled: false })
  const mock = makeRunner()
  const plugin = apply(ctx, cfg, { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)

  // settings save commits volatile fields in place without remounting the plugin
  cfg.enabled = true
  for (const h of ctx.listeners.get('loader/volatile-update')) h()
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 2)
  assert.equal(plugin.status().shadows.agents, 1)

  // turning prefix off again restores the original tool
  cfg.enabled = false
  for (const h of ctx.listeners.get('loader/volatile-update')) h()
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
  assert.equal(plugin.status().shadows.agents, 0)

  // enabledForms without prefix keeps shadows removed even when enabled
  cfg.enabled = true
  cfg.enabledForms = ['pipe']
  for (const h of ctx.listeners.get('loader/volatile-update')) h()
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
}))

test('shadow installs for agents that already exist when probe later becomes ready', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const mock = makeRunner({ probe: { status: 'missing', version: null, minVersion: '1.4.0', bin: 'rtk' } })
  const plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  await plugin.refreshProbe({ force: true })
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)

  mock.setProbe({ status: 'ready', version: '1.5.0', minVersion: '1.4.0', bin: '/opt/homebrew/bin/rtk' })
  const status = await plugin.refreshProbe({ force: true })
  assert.equal(status.status, 'ready')
  assert.equal(status.version, '1.5.0')
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 2)
  assert.equal(plugin.status().shadows.agents, 1)
  // SHELL_TOOLS is the documented shell set
  assert.deepEqual(SHELL_TOOLS, ['bash', 'pwsh'])
}))

test('probe errors leave shadows untouched and warn without throwing', withHome(async (home) => {
  const agent = makeAgent('a1')
  const ctx = makeCtx({ agents: [agent] })
  const mock = makeRunner()
  mock.runner.probe = async () => { throw new Error('probe exploded') }
  const plugin = apply(ctx, Config({}), { homeDir: home, runner: mock.runner })
  const status = await plugin.refreshProbe({ force: true })
  assert.equal(status.status, 'error')
  assert.equal(plugin.status().effective, false)
  assert.equal(agent.ctx.tools.stacks.get('bash').length, 1)
  assert.ok(ctx.warns.some((w) => w.includes('probe failed')))
}))
