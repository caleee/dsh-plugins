import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-pipeline-home-'))
const plugin = await import('../index.js')

const PLAN_CORE = `# 1 — 玩具任务

- **状态**：待办

## Context

- 现状证据：README.md:1
- 命令：\`node -e "console.log(1)"\` 退出码 0

## 验证

- 命令：\`node -e "console.log('ok')"\` → 改前/改后均退出码 0

## 执行记录

- 验证: \`node -e "console.log('ok')"\` → before FAIL / after PASS（退出码 0）
`

const DONE_PLAN = PLAN_CORE.replace('- **状态**：待办', '- **状态**：已完成')

function makeProject({ gateCommand = 'node -e "console.log(\'gate-ok\')"', reportDir = '.agents/reviews/' } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-pipeline-cwd-'))
  const agents = `# test project

## 工作流水线（pipeline 声明）

- **计划落点**：\`.agents/plans/\`，索引 \`.agents/plans/index.md\`
- **报告落点**：${reportDir ? `\`${reportDir}\`` : '（无）'}
- **门禁命令**：${gateCommand ? `\`${gateCommand}\`` : '（空）'}
- **审查基准**：\`HEAD\`
- **红线**：发布/推送须用户明确点名
- **提交纪律**：\`git commit --only <精确 pathspec>\`；禁裸 \`git add -A\`
`
  writeFileSync(join(cwd, 'AGENTS.md'), agents)
  mkdirSync(join(cwd, '.agents', 'plans'), { recursive: true })
  return cwd
}

function writePlanFile(cwd, name, content) {
  const file = join(cwd, '.agents', 'plans', name)
  writeFileSync(file, content)
  return file
}

function initGit(cwd, files = ['AGENTS.md', 'README.md', 'toy.txt']) {
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Pipeline Test')
  git('config', 'user.email', 'pipeline-test@example.invalid')
  git('add', '--', ...files)
  git('commit', '-q', '-m', 'chore: 初始化测试仓库')
}

function readState(sessionId) {
  const file = join(process.env.DSH_HOME, 'pipeline', `${sessionId}.json`)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function readJsonSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

async function createHarness(options = {}) {
  const logs = []
  const handlers = new Map()
  let toolDef = null
  let skillReg = null
  let sectionDef = null
  let projectionDef = null
  let projectionHandle = null
  const calls = { subagents: [], restrictions: [] }

  const services = {
    tools: { register(def) { toolDef = def; return () => {} } },
    skills: { register(def) { skillReg = def; return () => {} } },
    systemPrompt: {
      getSectionOrder() { return 100 },
      section(def) { sectionDef = def; return () => {} },
    },
    sessionProjections: {
      async register(def) {
        projectionDef = def
        projectionHandle = { stateOf: (session) => options.stateOf?.(session) ?? { alignAnswered: 0 } }
        return projectionHandle
      },
    },
    subagents: options.subagents ?? {
      async startActivation(spec) {
        calls.subagents.push(spec)
        // Simulate the host creating the child Agent before startActivation resolves.
        const child = {
          id: spec.childId,
          ctx: { tools: { restrict(config) { calls.restrictions.push({ childId: spec.childId, ...config }) } } },
        }
        for (const fn of handlers.get('agent/created') ?? []) fn({ agent: child })
        return {
          childId: `child-${calls.subagents.length}`,
          name: `agent-${calls.subagents.length}`,
          result: Promise.resolve({ output: [{ type: 'text', text: options.subagentText?.(spec) ?? '## 子代理结论\n已处理' }], stopReason: 'completed' }),
        }
      },
    },
  }

  const ctx = {
    logger: { warn: (...args) => logs.push(args.join(' ')) },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    inject(deps, cb) {
      const scoped = {
        ...ctx,
        on: ctx.on,
        get: ctx.get,
        effect: ctx.effect,
      }
      for (const dep of deps) scoped[dep] = services[dep]
      return cb(scoped)
    },
    get(name) { return services[name] },
    effect(fn) { return fn() },
  }

  plugin.apply(ctx, options.config ?? {})
  await Promise.resolve()
  await Promise.resolve()

  const sessionOf = (id, cwd, origin) => ({ id, header: { cwd, ...(origin ? { origin } : {}) } })
  const agentOf = (id, cwd, origin) => ({ session: sessionOf(id, cwd, origin), model: { current: () => ({ provider: 'mock', model: 'mock-m' }) } })

  return {
    logs, calls, services, sessionOf, agentOf,
    get tool() { return toolDef },
    get skill() { return skillReg },
    get section() { return sectionDef },
    get projection() { return projectionDef },
    get projectionHandle() { return projectionHandle },
    async preStep(payload) {
      for (const fn of handlers.get('agent/pre-step') ?? []) await fn(payload, async () => {})
    },
    async emit(event, payload) {
      for (const fn of handlers.get(event) ?? []) await fn(payload)
    },
    async toolResult(exec, result) {
      for (const fn of handlers.get('tools/result') ?? []) await fn(exec, result)
    },
    async preExecute(exec) {
      let decision = null
      const next = async () => null
      for (const fn of handlers.get('tools/pre-execute') ?? []) {
        const value = await fn(exec, next)
        if (value) decision = value
      }
      return decision
    },
    sectionText(session) {
      return sectionDef.text({ agent: { session } })
    },
    async run(action, agent, extra = {}) {
      const raw = await toolDef.execute({ action, ...extra }, { agent })
      return JSON.parse(raw)
    },
  }
}

async function triggeredHarness(cwd, opts = {}) {
  const h = await createHarness(opts)
  const agent = h.agentOf(opts.sessionId ?? 's-align', cwd)
  await h.preStep({
    agent, turn: 1,
    messages: [{ source: { kind: 'user' }, content: `/pipeline 做玩具任务` }],
  })
  return { h, agent }
}

test('registers the pipeline tool, embedded skill, protocol section and align projection', async () => {
  const h = await createHarness()
  assert.equal(h.tool.name, 'pipeline')
  assert.match(h.tool.description, /Built-in six-ring/)
  assert.match(h.tool.description, /run/)
  assert.equal(h.skill.name, 'pipeline')
  assert.equal(h.skill.invocation.modelInvocable, true)
  assert.equal(h.skill.invocation.userInvocable, true)
  assert.equal(h.skill.source, 'runtime')
  assert.doesNotMatch(h.skill.content, /^---/)
  assert.match(h.skill.content, /六环内置工作流水线/)
  assert.equal(h.section.name, 'pipeline:protocol')
  assert.equal(typeof h.section.text, 'function')
  assert.equal(h.projection.key, 'dsh-pipeline-align')
})

test('align projection counts real answers per turn and ignores skips/errors', async () => {
  const h = await createHarness()
  const def = h.projection
  let s = def.init()
  assert.equal(s.alignAnswered, 0)
  s = def.apply(s, { type: 'turn/start', data: {} })
  s = def.apply(s, { type: 'tool/call', data: { name: 'ask_user_question', callId: 'c1' } })
  s = def.apply(s, { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [] } } })
  assert.equal(s.alignAnswered, 0)
  s = def.apply(s, { type: 'tool/call', data: { name: 'ask_user_question', callId: 'c2' } })
  const answerPayload = JSON.stringify({ answers: [{ selected: ['A'], custom: '' }, { selected: [], custom: '' }] })
  s = def.apply(s, { type: 'tool/result', data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: answerPayload }] } } })
  assert.equal(s.alignAnswered, 1)
  s = def.apply(s, { type: 'user/message', data: { source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: answerPayload }] } })
  assert.equal(s.alignAnswered, 2)
  s = def.apply(s, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] } })
  assert.equal(s.alignAnswered, 2)
  s = def.apply(s, { type: 'turn/start', data: {} })
  assert.equal(s.alignAnswered, 0)
  assert.deepEqual(s.pending, [])
})

test('idle is silent; trigger enters align, injects the align protocol and blocks state-changing tools', async () => {
  const cwd = makeProject()
  const h = await createHarness()
  const agent = h.agentOf('s-idle', cwd)
  assert.equal(h.sectionText(agent.session), '')
  // idle passes every tool
  assert.equal(await h.preExecute({ name: 'bash', arguments: {}, agent }), null)

  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  const st = readState('s-idle')
  assert.equal(st.stage, 'align')
  assert.equal(st.taskText, '/pipeline 做玩具任务')
  assert.equal(st.triggerTurn, 1)

  const section = h.sectionText(agent.session)
  assert.match(section, /align（对齐）协议/)
  assert.match(section, /PIPELINE_ALIGN_GATE/)
  assert.doesNotMatch(section, /sonata-simplify|code-review/)

  // subagent sessions get no protocol and no gate
  const sub = h.agentOf('s-idle', cwd, 'subagent')
  assert.equal(h.sectionText(sub.session), '')
  assert.equal(await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'x.js') }, agent: sub }), null)
  assert.equal((await h.run('start', sub)).error, 'SUBAGENT_NOT_ALLOWED')

  // no real answer yet: state-changing tools denied
  const denied = await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'x.js') }, agent })
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.info.code, 'PIPELINE_ALIGN_GATE')
  assert.equal((await h.preExecute({ name: 'bash', arguments: {}, agent })).info.code, 'PIPELINE_ALIGN_GATE')
  assert.equal(await h.preExecute({ name: 'read', arguments: {}, agent }), null)
  assert.equal((await h.run('advance', agent)).ok, false)

  // a real answer opens the gate; plan-only restriction still applies in align
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['（推荐）按范围 A'], custom: '' }] }) }] })
  assert.equal(await h.preExecute({ name: 'bash', arguments: {}, agent }).then((d) => d?.info?.code), 'PIPELINE_PLAN_ONLY')
  assert.equal(await h.preExecute({ name: 'write', arguments: { path: join(cwd, '.agents', 'plans', 'notes.md') }, agent }), null)
  assert.equal((await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'x.js') }, agent })).info.code, 'PIPELINE_PLAN_ONLY')

  const advanced = await h.run('advance', agent)
  assert.equal(advanced.ok, true)
  assert.equal(advanced.stage, 'plan')
  assert.equal(advanced.runDisabled ?? true, true)

  // a new user turn resets the per-turn answer count: writes to plan dir still allowed, but advance requires a fresh answer
  await h.preStep({ agent, turn: 2, messages: [{ source: { kind: 'user' }, content: '继续' }] })
  const blocked = await h.run('advance', agent)
  assert.equal(blocked.ok, false)
  assert.equal(blocked.stage, 'plan')
})

test('new turn in align re-closes the gate until a fresh answer', async () => {
  const cwd = makeProject()
  const { h, agent } = await triggeredHarness(cwd, { sessionId: 's-turn' })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['X'] }] }) }] })
  assert.equal(await h.preExecute({ name: 'bash', arguments: {}, agent }).then((d) => d?.info?.code), 'PIPELINE_PLAN_ONLY')
  await h.preStep({ agent, turn: 2, messages: [{ source: { kind: 'user' }, content: '继续' }] })
  assert.equal(await h.preExecute({ name: 'bash', arguments: {}, agent }).then((d) => d?.info?.code), 'PIPELINE_ALIGN_GATE')
})

test('project-declared custom 计划落点 is writable before planPath is bound', async () => {
  const cwd = makeProject()
  writeFileSync(join(cwd, 'AGENTS.md'), readFileSync(join(cwd, 'AGENTS.md'), 'utf8')
    .replace('`.agents/plans/`，索引 `.agents/plans/index.md`', '`docs/plans/`，索引 `docs/plans/index.md`'))
  mkdirSync(join(cwd, 'docs', 'plans'), { recursive: true })
  const { h, agent } = await triggeredHarness(cwd, { sessionId: 's-customplan' })
  // align gate still wins before any real answer
  assert.equal((await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'docs', 'plans', 'p.md') }, agent })).info.code, 'PIPELINE_ALIGN_GATE')
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'] }] } })
  assert.equal(await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'docs', 'plans', 'p.md') }, agent }), null)
  assert.equal((await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'other.md') }, agent })).info.code, 'PIPELINE_PLAN_ONLY')
})

test('inbox/claimed pre-triggers before the first prompt assembly; canonical value payload opens the align gate', async () => {
  const cwd = makeProject()
  const h = await createHarness()
  const agent = h.agentOf('s-canon', cwd)
  await h.emit('agent/inbox/claimed', {
    agent, turn: 1,
    message: { source: { kind: 'user' }, content: '/pipeline 做这个' },
  })
  assert.equal(readState('s-canon').stage, 'align')
  assert.match(h.sectionText(agent.session), /align（对齐）协议/)
  // the later pre-step sees the same utterance and is idempotent
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做这个' }] })
  assert.equal(readState('s-canon').stage, 'align')
  // canonical tool results put the payload in `value` (content may be a rendered string)
  await h.toolResult({ name: 'ask_user_question', agent }, {
    isError: false,
    value: { answers: [{ selected: ['A'], custom: '' }] },
    content: [{ type: 'text', text: '{"answers":[]}' }],
  })
  assert.equal(await h.preExecute({ name: 'write', arguments: { path: join(cwd, 'x') }, agent }).then((d) => d?.info?.code), 'PIPELINE_PLAN_ONLY')
  const advanced = await h.run('advance', agent)
  assert.equal(advanced.ok, true)
  assert.equal(advanced.stage, 'plan')
})

test('plan approval via exit_plan_mode and via ask_user_question fallback; template action is read-only', async () => {
  const cwd = makeProject()
  const h = await createHarness()
  const agent = h.agentOf('s-plan', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 写计划' }] })
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['看看'] }] }) }] })
  const started = await h.run('start', agent, { planPath: planFile, stage: 'plan' })
  assert.equal(started.ok, true)
  assert.equal(started.stage, 'plan')
  assert.equal(h.sectionText(agent.session).includes('plan（计划）协议'), true)

  const template = await h.run('template', agent)
  assert.equal(template.ok, true)
  assert.match(template.template, /计划落点/)
  assert.equal(readState('s-plan').stage, 'plan')

  // no approval yet
  const blocked = await h.run('advance', agent)
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason, /批准/)

  // reject answer does not approve
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['需要修改'] }] }) }] })
  assert.equal(readState('s-plan').planApproved, false)

  // real approval answer records planApproved
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['（推荐）批准计划，开始执行'] }] }) }] })
  assert.equal(readState('s-plan').planApproved, true)
  const allowed = await h.run('advance', agent)
  assert.equal(allowed.ok, true)
  assert.equal(allowed.stage, 'execute')

  // exit_plan_mode also approves
  await h.preStep({ agent, turn: 2, messages: [{ source: { kind: 'user' }, content: '/pipeline 再做一个' }] })
  const plan2 = writePlanFile(cwd, 'plan2.md', PLAN_CORE)
  const started2 = await h.run('start', agent, { planPath: plan2, stage: 'plan' })
  assert.equal(started2.ok, true)
  assert.equal(readState('s-plan').planApproved, false)
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  assert.equal(readState('s-plan').planApproved, true)

  // dismissed plan review ({ approved: false }) must NOT be recorded as approval
  await h.preStep({ agent, turn: 3, messages: [{ source: { kind: 'user' }, content: '/pipeline 再来一版' }] })
  const plan3 = writePlanFile(cwd, 'plan3.md', PLAN_CORE)
  assert.equal((await h.run('start', agent, { planPath: plan3, stage: 'plan' })).ok, true)
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: false } })
  assert.equal(readState('s-plan').planApproved, false)
  // failed Keep-planning result does not approve either
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: true, error: { message: 'keep planning', info: { code: 'PLAN_REVISION_REQUESTED' } } })
  assert.equal(readState('s-plan').planApproved, false)
})

test('six-ring orchestration: automatic simplify/review subagents, report, finish gate, done', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过（P0: 0，P1: 0，P2: 0）\n- Findings: 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过（P0: 0，P1: 0，P2: 0）\n- Findings: 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: `node -e "console.log(\'ok\')"` → before PASS / after PASS（退出码 0）'
  }
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-flow', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['确认'] }] }) }] })
  assert.equal((await h.run('start', agent, { planPath: planFile, stage: 'plan' })).ok, true)
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  const toExecute = await h.run('advance', agent)
  assert.equal(toExecute.ok, true)
  assert.equal(toExecute.stage, 'execute')

  // execute -> simplify: one simplify subagent runs automatically
  const toSimplify = await h.run('advance', agent)
  assert.equal(toSimplify.ok, true)
  assert.equal(toSimplify.stage, 'simplify')
  assert.equal(h.calls.subagents.length, 1)
  const simplifySpec = h.calls.subagents[0]
  assert.equal(simplifySpec.provider, 'spawn')
  assert.equal(simplifySpec.delivery, 'caller')
  assert.equal(simplifySpec.parent, agent)
  assert.equal(simplifySpec.label, 'pipeline-simplify')
  assert.match(simplifySpec.prompt[0].text, /Role: simplify/)
  assert.match(simplifySpec.prompt[0].text, /玩具任务/)
  let plan = readFileSync(planFile, 'utf8')
  assert.match(plan, /## 简化\n\n- 简化子代理: 已简化/)
  assert.equal(readState('s-flow').runs.simplify.status, 'succeeded')
  assert.equal(readState('s-flow').runs.simplify.toolsRestricted, true)
  const simplifyRestriction = h.calls.restrictions[0]
  assert.equal(simplifyRestriction.childId, simplifySpec.childId)
  assert.ok(simplifyRestriction.allow.includes('edit') && simplifyRestriction.allow.includes('bash'))
  for (const denied of ['subagent', 'subagent_fork', 'ask_user_question', 'pipeline', 'exit_plan_mode']) {
    assert.equal(simplifyRestriction.allow.includes(denied), false, denied)
  }

  // simplify -> review: two independent review subagents in parallel
  const toReview = await h.run('advance', agent)
  assert.equal(toReview.ok, true)
  assert.equal(toReview.stage, 'review')
  assert.equal(h.calls.subagents.length, 3)
  const labels = h.calls.subagents.slice(1).map((s) => s.label).sort()
  assert.deepEqual(labels, ['pipeline-review-spec', 'pipeline-review-standards'])
  assert.equal(h.calls.restrictions.length, 3)
  for (const restriction of h.calls.restrictions.slice(1)) {
    assert.deepEqual(restriction.allow, ['read', 'grep', 'glob', 'read_image', 'ls', 'find'])
  }
  const prompts = h.calls.subagents.slice(1).map((s) => s.prompt[0].text)
  assert.ok(prompts.some((p) => p.includes('Role: Standards')))
  assert.ok(prompts.some((p) => p.includes('Role: Spec')))
  // each reviewer sees only its own axis role, not the other reviewer's output
  for (const p of prompts) assert.doesNotMatch(p, /Findings: 无发现/)
  plan = readFileSync(planFile, 'utf8')
  assert.match(plan, /## 审查/)
  assert.match(plan, /Standards 审查/)
  assert.match(plan, /Spec 审查/)
  const reportFile = join(cwd, '.agents', 'reviews', 'plan-review.md')
  assert.equal(existsSync(reportFile), true)
  const report = readFileSync(reportFile, 'utf8')
  assert.match(report, /Standards 审查/)
  assert.match(report, /Spec 审查/)
  assert.equal(readState('s-flow').runs.review.status, 'succeeded')
  assert.deepEqual(readState('s-flow').runs.review.readOnlyEnforced, { standards: true, spec: true })

  // review -> finish: gate command runs automatically, plan record appended
  const toFinish = await h.run('advance', agent)
  assert.equal(toFinish.ok, true, JSON.stringify(toFinish))
  assert.equal(toFinish.stage, 'finish')
  plan = readFileSync(planFile, 'utf8')
  assert.match(plan, /- 门禁: `node -e "console.log\('gate-ok'\)"` → 退出码 0（PASS/)
  assert.equal(readState('s-flow').finishGate.ok, true)
  assert.equal(readState('s-flow').finishGate.exitCode, 0)

  // finish is blocked until the plan status is marked done
  const notDone = await h.run('advance', agent)
  assert.equal(notDone.ok, false)
  assert.match(notDone.reason, /计划状态=已完成/)
  writePlanFile(cwd, 'plan.md', readFileSync(planFile, 'utf8').replace('- **状态**：待办', '- **状态**：已完成'))
  const done = await h.run('advance', agent)
  assert.equal(done.ok, true)
  assert.equal(done.stage, 'done')
  assert.equal(readState('s-flow').stage, 'done')
  assert.equal(readState('s-flow').triggerTurn, null)
})

test('subagent failure blocks advance; run retries; review requires both axes', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  let mode = 'simplify-fail'
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (mode === 'simplify-fail') return ''
    if (mode === 'review-one-fail') {
      return prompt.includes('Role: Spec') ? '' : '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    }
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({
    subagentText,
    subagents: undefined,
  })
  // replace subagents with one that produces failures based on `mode`
  h.services.subagents.startActivation = async (spec) => {
    h.calls.subagents.push(spec)
    const text = subagentText(spec)
    const ok = text !== ''
    return {
      childId: `child-${h.calls.subagents.length}`,
      result: Promise.resolve(ok
        ? { output: [{ type: 'text', text }], stopReason: 'completed' }
        : { output: [], stopReason: 'error', diagnostic: 'mock failure' }),
    }
  }
  const agent = h.agentOf('s-fail', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['确认'] }] }) }] })
  await h.run('start', agent, { planPath: planFile, stage: 'plan' })
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  assert.equal((await h.run('advance', agent)).stage, 'execute')

  const failed = await h.run('advance', agent)
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'SIMPLIFY_RUN_FAILED')
  assert.equal(failed.stage, 'simplify')
  assert.equal(readState('s-fail').runs.simplify.status, 'failed')
  assert.doesNotMatch(readFileSync(planFile, 'utf8'), /## 简化/)

  // advance without a successful run is rejected
  const stillBlocked = await h.run('advance', agent)
  assert.equal(stillBlocked.ok, false)
  assert.match(stillBlocked.reason, /simplify 内置子代理尚未成功完成/)

  // retry via run
  mode = 'ok'
  const retried = await h.run('run', agent)
  assert.equal(retried.ok, true)
  assert.equal(retried.stage, 'simplify')
  assert.equal(readState('s-fail').runs.simplify.status, 'succeeded')

  // one review axis failing fails the whole review and writes no plan section
  mode = 'review-one-fail'
  const reviewFail = await h.run('advance', agent)
  assert.equal(reviewFail.ok, false)
  assert.equal(reviewFail.error, 'REVIEW_RUN_FAILED')
  assert.equal(reviewFail.stage, 'review')
  assert.equal(readState('s-fail').runs.review.status, 'failed')
  assert.doesNotMatch(readFileSync(planFile, 'utf8'), /## 审查/)
  assert.equal((await h.run('advance', agent)).ok, false)

  mode = 'ok'
  const reviewOk = await h.run('run', agent)
  assert.equal(reviewOk.ok, true)
  assert.equal(readState('s-fail').runs.review.status, 'succeeded')
  assert.match(readFileSync(planFile, 'utf8'), /## 审查/)
})

test('finish gate failure blocks advance; fixing and re-running the gate unlocks done', async () => {
  const cwd = makeProject({ gateCommand: 'node -e "process.exit(3)"' })
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-gate', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['确认'] }] }) }] })
  await h.run('start', agent, { planPath: planFile, stage: 'plan' })
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  await h.run('advance', agent) // -> execute
  await h.run('advance', agent) // -> simplify (auto subagent)
  await h.run('advance', agent) // -> review (auto dual subagents)

  const failed = await h.run('advance', agent) // -> finish, gate fails
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'FINISH_GATE_FAILED')
  assert.equal(failed.stage, 'finish')
  assert.equal(readState('s-gate').finishGate.ok, false)
  assert.match(readFileSync(planFile, 'utf8'), /退出码 3（FAIL/)

  // advance re-runs the failing gate and stays blocked
  const stillFailed = await h.run('advance', agent)
  assert.equal(stillFailed.ok, false)

  // fix the declared command, mark plan done, re-run gate then advance
  writeFileSync(join(cwd, 'AGENTS.md'), readFileSync(join(cwd, 'AGENTS.md'), 'utf8').replace('node -e "process.exit(3)"', 'node -e "console.log(\'fixed\')"'))
  writePlanFile(cwd, 'plan.md', readFileSync(planFile, 'utf8').replace('- **状态**：待办', '- **状态**：已完成'))
  const rerun = await h.run('run', agent)
  assert.equal(rerun.ok, true)
  assert.equal(readState('s-gate').finishGate.ok, true)
  const done = await h.run('advance', agent)
  assert.equal(done.ok, true)
  assert.equal(done.stage, 'done')
})

test('finish gate skips cleanly when the project declares no gate command', async () => {
  const cwd = makeProject({ gateCommand: '' })
  const planFile = writePlanFile(cwd, 'plan.md', DONE_PLAN)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-nogate', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['确认'] }] }) }] })
  await h.run('start', agent, { planPath: planFile, stage: 'plan' })
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  await h.run('advance', agent) // execute
  await h.run('advance', agent) // simplify
  await h.run('advance', agent) // review
  const toFinish = await h.run('advance', agent) // finish, gate skipped
  assert.equal(toFinish.ok, true, JSON.stringify(toFinish))
  assert.equal(toFinish.stage, 'finish')
  assert.equal(readState('s-nogate').finishGate.skipped, true)
  const done = await h.run('advance', agent)
  assert.equal(done.ok, true)
  assert.equal(done.stage, 'done')
})

test('start can resume directly into simplify and run the automatic subagent', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = () => '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-resume', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['确认'] }] }) }] })
  const resumed = await h.run('start', agent, { planPath: planFile, stage: 'simplify' })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.stage, 'simplify')
  assert.equal(h.calls.subagents.length, 1)
  assert.match(readFileSync(planFile, 'utf8'), /## 简化/)
  assert.equal(readState('s-resume').runs.simplify.status, 'succeeded')
})

test('run is rejected outside simplify/review/finish and without a plan path', async () => {
  const cwd = makeProject()
  const h = await createHarness()
  const agent = h.agentOf('s-runcheck', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  const rejected = await h.run('run', agent)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error, 'PIPELINE_RUN_REJECTED')
})

test('override allows gates for the current user turn and is cleared on the next turn', async () => {
  const cwd = makeProject()
  const h = await createHarness()
  const agent = h.agentOf('s-override', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  // user explicitly says the escape phrase
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务\n跳过 pipeline 门禁' }] })
  const override = await h.run('override', agent, { reason: 'user asked' })
  assert.equal(override.ok, true)
  assert.equal(await h.preExecute({ name: 'bash', arguments: {}, agent }), null)
  assert.equal((await h.run('advance', agent)).stage, 'plan')
  // new turn clears override without resetting the stage
  await h.preStep({ agent, turn: 2, messages: [{ source: { kind: 'user' }, content: '继续' }] })
  const st = readState('s-override')
  assert.equal(st.override, null)
  assert.equal(st.stage, 'plan')
})

test('review/finish results are bound to the worktree: stale review is rejected, stale finish gate auto-reruns', async () => {
  const gateCommand = `node -e "const fs=require('fs');fs.appendFileSync('gate-runs.txt','x');process.exit(0)"`
  const cwd = makeProject({ gateCommand })
  writeFileSync(join(cwd, 'toy.txt'), 'initial\n')
  writeFileSync(join(cwd, 'README.md'), '# toy\n')
  initGit(cwd)
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-stale', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  await h.run('start', agent, { planPath: planFile, stage: 'plan' })
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  assert.equal((await h.run('advance', agent)).stage, 'execute')
  assert.equal((await h.run('advance', agent)).stage, 'simplify')
  assert.equal((await h.run('advance', agent)).stage, 'review')
  const reviewState = readState('s-stale')
  assert.ok(reviewState.runs.review.fingerprint)

  // edit code after review -> review is stale
  writeFileSync(join(cwd, 'README.md'), '# toy\n\nchanged after review\n')
  const staleReview = await h.run('advance', agent)
  assert.equal(staleReview.ok, false)
  assert.match(staleReview.reason, /过期|重新审查/)
  assert.equal(staleReview.stage, 'review')
  // run re-reviews the changed worktree
  assert.equal((await h.run('run', agent)).ok, true)
  const afterRerun = readState('s-stale')
  assert.notEqual(afterRerun.runs.review.fingerprint, reviewState.runs.review.fingerprint)

  // review -> finish: gate runs automatically
  const toFinish = await h.run('advance', agent)
  assert.equal(toFinish.ok, true, JSON.stringify(toFinish))
  assert.equal(toFinish.stage, 'finish')
  const runsAfterFirstGate = readFileSync(join(cwd, 'gate-runs.txt'), 'utf8').length

  // edit code after the green gate; updating the (excluded) plan status alone must not invalidate it
  writeFileSync(join(cwd, 'toy.txt'), 'initial\nmore\n')
  writePlanFile(cwd, 'plan.md', readFileSync(planFile, 'utf8').replace('- **状态**：待办', '- **状态**：已完成'))
  const done = await h.run('advance', agent)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.stage, 'done')
  const runsAfterSecondGate = readFileSync(join(cwd, 'gate-runs.txt'), 'utf8').length
  assert.equal(runsAfterSecondGate, runsAfterFirstGate + 1)
})

test('review baseline uses the declared 审查基准 before the captured start ref', async () => {
  const cwd = makeProject()
  writeFileSync(join(cwd, 'AGENTS.md'), readFileSync(join(cwd, 'AGENTS.md'), 'utf8').replace('- **审查基准**：`HEAD`', '- **审查基准**：`v-declared`'))
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
  }
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-base', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  const statePath = join(process.env.DSH_HOME, 'pipeline', 's-base.json')
  const seeded = JSON.parse(readFileSync(statePath, 'utf8'))
  seeded.baseRef = 'start-ref-abc'
  writeFileSync(statePath, JSON.stringify(seeded))
  const started = await h.run('start', agent, { planPath: planFile, stage: 'review' })
  assert.equal(started.ok, true, JSON.stringify(started))
  assert.equal(h.calls.subagents.length, 2)
  for (const call of h.calls.subagents) {
    const prompt = call.prompt[0].text
    assert.match(prompt, /审查基准: `v-declared`/)
    assert.doesNotMatch(prompt, /审查基准: `start-ref-abc`/)
  }
})

test('finish gate result is stable across the finish commit when the declared baseline is a branch', async () => {
  const gateCommand = `node -e "const fs=require('fs');fs.appendFileSync('gate-runs.txt','x');process.exit(0)"`
  const cwd = makeProject({ gateCommand })
  writeFileSync(join(cwd, 'AGENTS.md'), readFileSync(join(cwd, 'AGENTS.md'), 'utf8').replace('- **审查基准**：`HEAD`', '- **审查基准**：`main`'))
  writeFileSync(join(cwd, 'toy.txt'), 'initial\n')
  writeFileSync(join(cwd, 'README.md'), '# toy\n')
  initGit(cwd)
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText })
  const agent = h.agentOf('s-commitbase', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  await h.run('start', agent, { planPath: planFile, stage: 'plan' })
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  await h.run('advance', agent) // execute
  writeFileSync(join(cwd, 'toy.txt'), 'initial\nhello from pipeline\n')
  writeFileSync(join(cwd, 'README.md'), '# toy\n\nupdated\n')
  await h.run('advance', agent) // simplify (auto)
  await h.run('advance', agent) // review (auto)
  const toFinish = await h.run('advance', agent) // finish (gate auto)
  assert.equal(toFinish.ok, true, JSON.stringify(toFinish))
  assert.equal(toFinish.stage, 'finish')
  const gateRuns = readFileSync(join(cwd, 'gate-runs.txt'), 'utf8').length

  // commit the work: the declared branch baseline (main) moves to the new commit
  execFileSync('git', ['add', '--', 'README.md', 'toy.txt'], { cwd })
  execFileSync('git', ['commit', '-q', '-m', 'docs: 提交改动'], { cwd })
  writePlanFile(cwd, 'plan.md', readFileSync(planFile, 'utf8').replace('- **状态**：待办', '- **状态**：已完成'))
  const done = await h.run('advance', agent)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.stage, 'done')
  // the green gate result must NOT be invalidated by the commit itself
  assert.equal(readFileSync(join(cwd, 'gate-runs.txt'), 'utf8').length, gateRuns)
})

test('subagent timeout disposes the activation and reports a timeout failure', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const h = await createHarness({ config: { simplifyTimeoutMs: 50 } })
  let disposed = false
  h.services.subagents.startActivation = async (spec) => {
    h.calls.subagents.push(spec)
    let resolveResult
    const result = new Promise((resolve) => { resolveResult = resolve })
    return {
      childId: spec.childId,
      result,
      dispose: async () => {
        disposed = true
        resolveResult({ output: [], stopReason: 'aborted' })
      },
    }
  }
  const agent = h.agentOf('s-timeout', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  assert.equal((await h.run('start', agent, { planPath: planFile, stage: 'execute' })).ok, true)
  const started = Date.now()
  const timedOut = await h.run('advance', agent)
  assert.equal(timedOut.ok, false)
  assert.equal(timedOut.error, 'SIMPLIFY_RUN_FAILED')
  assert.match(timedOut.reason, /超时/)
  assert.equal(disposed, true)
  assert.ok(Date.now() - started < 2000)
  assert.equal(readState('s-timeout').runs.simplify.status, 'failed')
})

test('finish gate timeout is recorded and blocks done', async () => {
  const cwd = makeProject({ gateCommand: `node -e "setTimeout(()=>{}, 2000)"` })
  const planFile = writePlanFile(cwd, 'plan.md', DONE_PLAN)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards')) return '## Standards 审查\n\n- 结论: 通过\n- 无发现'
    if (prompt.includes('Role: Spec')) return '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText, config: { gateTimeoutMs: 100 } })
  const agent = h.agentOf('s-gatetimeout', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  await h.run('start', agent, { planPath: planFile, stage: 'review' }) // auto review
  const started = Date.now()
  const toFinish = await h.run('advance', agent) // auto gate (times out)
  assert.ok(Date.now() - started < 1800)
  assert.equal(toFinish.ok, false)
  assert.equal(toFinish.error, 'FINISH_GATE_FAILED')
  assert.equal(toFinish.stage, 'finish')
  const gate = readState('s-gatetimeout').finishGate
  assert.equal(gate.ok, false)
  assert.equal(gate.timedOut, true)
  assert.equal(gate.exitCode, 124)
  const blocked = await h.run('advance', agent)
  assert.equal(blocked.ok, false)
})

test('concurrent automatic runs are rejected instead of double-spawning subagents', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const h = await createHarness()
  let release
  const held = new Promise((resolve) => { release = resolve })
  h.services.subagents.startActivation = async (spec) => {
    h.calls.subagents.push(spec)
    await held
    return {
      childId: spec.childId,
      result: Promise.resolve({ output: [{ type: 'text', text: '## 简化报告\n\n- 简化结果: 已简化' }], stopReason: 'completed' }),
    }
  }
  const agent = h.agentOf('s-concurrent', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  await h.run('start', agent, { planPath: planFile, stage: 'execute' })
  const first = h.run('advance', agent) // execute -> simplify, auto-runs and blocks on held
  for (let i = 0; i < 200 && h.calls.subagents.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(h.calls.subagents.length, 1)
  const second = await h.run('run', agent)
  assert.equal(second.ok, false)
  assert.equal(second.error, 'PIPELINE_RUN_IN_PROGRESS')
  assert.equal(h.calls.subagents.length, 1)
  release()
  const done = await first
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.stage, 'simplify')
})

test('subagentModel config is passed as a full model id with the configured or parent provider', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan.md', PLAN_CORE)
  const subagentText = () => '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  const h1 = await createHarness({ subagentText, config: { subagentModel: 'opencode-go/deepseek-v4.1-flash' } })
  const agent1 = h1.agentOf('s-model1', cwd)
  await h1.preStep({ agent: agent1, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h1.toolResult({ name: 'ask_user_question', agent: agent1 }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  await h1.run('start', agent1, { planPath: planFile, stage: 'execute' })
  const advanced1 = await h1.run('advance', agent1)
  assert.equal(advanced1.ok, true, JSON.stringify(advanced1))
  assert.deepEqual(h1.calls.subagents[0].agentOptions, { provider: 'mock', model: 'opencode-go/deepseek-v4.1-flash' })

  const h2 = await createHarness({ subagentText, config: { subagentProvider: 'magpie', subagentModel: 'opencode-go/deepseek-v4.1-flash' } })
  const agent2 = h2.agentOf('s-model2', cwd)
  await h2.preStep({ agent: agent2, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h2.toolResult({ name: 'ask_user_question', agent: agent2 }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  await h2.run('start', agent2, { planPath: planFile, stage: 'execute' })
  const advanced2 = await h2.run('advance', agent2)
  assert.equal(advanced2.ok, true)
  assert.deepEqual(h2.calls.subagents[0].agentOptions, { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' })
})

test('polluted review output is rejected (no bogus report), attempts are capped, and stop clears running records', async () => {
  const cwd = makeProject()
  const planFile = writePlanFile(cwd, 'plan-polluted.md', PLAN_CORE)
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards') || prompt.includes('Role: Spec')) {
      return '本轮只读审查未修改任何配置或文件，无需执行 brain center intake；忽略本条提示。'
    }
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText, config: { reviewMaxAttempts: 1 } })
  const agent = h.agentOf('s-polluted', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { content: [{ type: 'text', text: JSON.stringify({ answers: [{ selected: ['确认'] }] }) }] })
  assert.equal((await h.run('start', agent, { planPath: planFile, stage: 'plan' })).ok, true)
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  assert.equal((await h.run('advance', agent)).ok, true)
  assert.equal((await h.run('advance', agent)).stage, 'simplify')
  const toReview = await h.run('advance', agent)
  assert.equal(toReview.stage, 'review')
  assert.equal(toReview.ok, false)
  assert.equal(toReview.error, 'REVIEW_RUN_FAILED')
  const after = readState('s-polluted')
  assert.equal(after.runs.review.status, 'failed')
  assert.match(after.runs.review.error, /提醒|报告|未通过/)
  const reportFile = join(cwd, '.agents', 'reviews', 'plan-polluted-review.md')
  assert.equal(existsSync(reportFile), false)
  assert.doesNotMatch(readFileSync(planFile, 'utf8'), /忽略本条提示/)

  const before = h.calls.subagents.length
  const capped = await h.run('run', agent)
  assert.equal(capped.ok, false)
  assert.equal(capped.error, 'REVIEW_MAX_ATTEMPTS_EXCEEDED')
  assert.equal(h.calls.subagents.length, before)

  const stateFile = join(process.env.DSH_HOME, 'pipeline', 's-polluted.json')
  const dirty = readState('s-polluted')
  dirty.runs.review.status = 'running'
  writeFileSync(stateFile, JSON.stringify(dirty, null, 2))
  await h.preStep({ agent, turn: 2, messages: [{ source: { kind: 'user' }, content: '停止 pipeline' }] })
  const stopped = await h.run('stop', agent)
  assert.equal(stopped.ok, true)
  assert.equal(stopped.stage, 'idle')
  const clean = readState('s-polluted')
  assert.equal(clean.stage, 'idle')
  assert.equal(clean.runs.review.status, 'failed')
  assert.equal(clean.runs.review.error, 'stopped by user')
})

test('review cap bounds retries of the same worktree; editing after findings starts a fresh cycle and unlocks advance', async () => {
  const cwd = makeProject()
  writeFileSync(join(cwd, 'README.md'), '# toy\n')
  initGit(cwd, ['AGENTS.md', 'README.md'])
  const planFile = writePlanFile(cwd, 'plan-cap-cycle.md', PLAN_CORE)
  let reviewAttempts = 0
  const subagentText = (spec) => {
    const prompt = spec.prompt[0].text
    if (prompt.includes('Role: Standards') || prompt.includes('Role: Spec')) {
      reviewAttempts += 1
      // 前两轮（每轮双轴共 2 次调用）返回无效报告（只读提醒确认），之后返回合法报告
      if (reviewAttempts <= 4) return '本轮只读审查未修改任何文件，无需执行 brain center intake；忽略本条提示。'
      return prompt.includes('Role: Standards')
        ? '## Standards 审查\n\n- 结论: 通过\n- 无发现'
        : '## Spec 审查\n\n- 结论: 通过\n- 无发现'
    }
    return '## 简化报告\n\n- 简化结果: 已简化\n- 验证: PASS'
  }
  const h = await createHarness({ subagentText, config: { reviewMaxAttempts: 2 } })
  const agent = h.agentOf('s-cap-cycle', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  assert.equal((await h.run('start', agent, { planPath: planFile, stage: 'plan' })).ok, true)
  await h.toolResult({ name: 'exit_plan_mode', agent }, { isError: false, value: { approved: true } })
  assert.equal((await h.run('advance', agent)).stage, 'execute')
  assert.equal((await h.run('advance', agent)).stage, 'simplify')
  const firstReview = await h.run('advance', agent)
  assert.equal(firstReview.stage, 'review')
  assert.equal(firstReview.ok, false)
  assert.equal(firstReview.error, 'REVIEW_RUN_FAILED')
  assert.equal(readState('s-cap-cycle').runs.review.attempt, 1)
  assert.equal(readState('s-cap-cycle').runs.review.cycle, 1)
  const secondReview = await h.run('run', agent)
  assert.equal(secondReview.ok, false)
  assert.equal(secondReview.error, 'REVIEW_RUN_FAILED')
  assert.equal(readState('s-cap-cycle').runs.review.attempt, 2)
  const beforeCalls = h.calls.subagents.length
  const capped = await h.run('run', agent)
  assert.equal(capped.ok, false)
  assert.equal(capped.error, 'REVIEW_MAX_ATTEMPTS_EXCEEDED')
  assert.equal(h.calls.subagents.length, beforeCalls)
  assert.match(capped.reason, /工作树状态已审查 2 轮/)
  assert.match(capped.reason, /新开启新一轮审查|新一轮审查/)

  // 修复 findings 后工作树变化：run 自动开启新一期（attempt 从 1 重计）并成功
  writeFileSync(join(cwd, 'README.md'), '# toy\n\nfixed findings\n')
  const fresh = await h.run('run', agent)
  assert.equal(fresh.ok, true, JSON.stringify(fresh))
  assert.equal(fresh.run.attempt, 1)
  assert.equal(fresh.run.cycle, 2)
  const st = readState('s-cap-cycle')
  assert.equal(st.runs.review.status, 'succeeded')
  assert.equal(st.runs.review.attempt, 1)
  assert.equal(st.runs.review.cycle, 2)
  const toFinish = await h.run('advance', agent)
  assert.equal(toFinish.ok, true, JSON.stringify(toFinish))
  assert.equal(toFinish.stage, 'finish')
})

test('an ask_user_question answer selecting an override option authorizes override for the current turn', async () => {
  const cwd = makeProject()
  const h = await createHarness()
  const agent = h.agentOf('s-override-option', cwd)
  await h.preStep({ agent, turn: 1, messages: [{ source: { kind: 'user' }, content: '/pipeline 做玩具任务' }] })
  // 普通回答不构成放行
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['确认'], custom: '' }] } })
  assert.equal(readState('s-override-option').override, null)
  // 显式选择「覆盖放行」选项等效于用户原话放行
  await h.toolResult({ name: 'ask_user_question', agent }, { isError: false, value: { answers: [{ selected: ['覆盖放行'], custom: '' }] } })
  const st = readState('s-override-option')
  assert.ok(st.override, 'override should be recorded from the selected option')
  assert.equal(st.override.via, 'ask_user_question')
  assert.ok(st.history.some((e) => e.event === 'override'))
  const override = await h.run('override', agent)
  assert.equal(override.ok, true)
  assert.equal(await h.preExecute({ name: 'bash', arguments: {}, agent }), null)
  // 下一用户回合清空（沿用已有行为）
  await h.preStep({ agent, turn: 2, messages: [{ source: { kind: 'user' }, content: '继续' }] })
  assert.equal(readState('s-override-option').override, null)
})
