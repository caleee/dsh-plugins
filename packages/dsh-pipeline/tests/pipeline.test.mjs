import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evidenceCheck, verificationPlanCheck, verificationEvidenceCheck,
  simplifyRecordCheck, reviewRecordCheck, detectStage, nextStage, gateForAdvance,
  isOverrideUtterance, isTriggerUtterance, isExitUtterance, userTextFromMessages,
  stripInjectedBlocks, applyPreStep, normalizeLoadedState, decideAction,
  stageGuidance, STAGES, ACTIVE_STAGES, INACTIVE_STAGES, isInactiveStage,
  toolGateDecision, advanceTarget,
} from '../lib.js'

const plan = `# 1 — test

- **状态**：待办（2026-12-31）

## Context（取证）

- 现状：文件 A 在某处 — src/a.ts:12
- 命令验证：\`node test.mjs\` 退出码 0

## 验证

- 命令：\`node test.mjs\` → 改前 FAIL / 改后 PASS

## 执行记录

- 验证: \`node test.mjs\` → before FAIL / after PASS
- 简化: sonata-simplify 已完成
- 审查: Standards 无发现；Spec 无发现
`

const donePlan = plan.replace('- **状态**：待办', '- **状态**：已完成')

const base = (over = {}) => ({
  version: 2,
  sessionId: 's1',
  cwd: '/repo',
  stage: 'idle',
  planPath: null,
  planApproved: false,
  override: null,
  triggerTurn: null,
  lastUserText: '',
  turn: 1,
  history: [],
  ...over,
})

test('evidenceCheck requires file:line / command exit / URL in Context', () => {
  assert.equal(evidenceCheck('## Context\n\n空泛描述').ok, false)
  assert.equal(evidenceCheck('## Context\n\n见 src/a.ts:12').ok, true)
  assert.equal(evidenceCheck('## Context\n\n`node t.mjs` 退出码 0').ok, true)
  assert.equal(evidenceCheck('## Context\n\nhttps://example.com/spec').ok, true)
})

test('verificationPlanCheck / verificationEvidenceCheck', () => {
  assert.equal(verificationPlanCheck('## 验证\n\n- `node test.mjs`').ok, true)
  assert.equal(verificationPlanCheck('## Context\n').ok, false)
  assert.equal(verificationEvidenceCheck('## 执行记录\n\n- 验证: `node test.mjs` → before FAIL / after PASS').ok, true)
  assert.equal(verificationEvidenceCheck('## 执行记录\n\n- 无需运行验证（纯文档）').ok, true)
  assert.equal(verificationEvidenceCheck('## 执行记录\n\n- 改了文件').ok, false)
})

test('simplify / review record checks', () => {
  assert.equal(simplifyRecordCheck(plan).ok, true)
  assert.equal(simplifyRecordCheck('## 执行记录\n\n- 测试通过').ok, false)
  assert.equal(reviewRecordCheck(plan).ok, true)
  assert.equal(reviewRecordCheck('## 审查\n\n只审了一半').ok, false)
})

test('simplifyRecordCheck scopes the keyword to the simplify section', () => {
  const fake = '## Context\n\n- 曾用 sonata-simplify 旧记录\n\n## 简化\n\n- 待补\n'
  assert.equal(simplifyRecordCheck(fake).ok, false)
  assert.equal(simplifyRecordCheck('## 简化\n\n- sonata-simplify 已完成').ok, true)
})

test('detectStage resolves earliest incomplete stage', () => {
  assert.equal(detectStage(''), 'plan')
  assert.equal(detectStage(plan), 'finish')
  const noSimp = plan.replace('- 简化: sonata-simplify 已完成', '')
  assert.equal(detectStage(noSimp), 'simplify')
  const noReview = plan.replace('- 审查: Standards 无发现；Spec 无发现', '')
  assert.equal(detectStage(noReview), 'review')
  assert.equal(detectStage(donePlan), 'done')
})

test('nextStage + gateForAdvance hard gates', () => {
  assert.equal(nextStage('idle'), 'align')
  assert.equal(nextStage('align'), 'plan')
  assert.equal(nextStage('finish'), 'done')
  assert.equal(nextStage('done'), undefined)
  assert.equal(gateForAdvance({ stage: 'idle' }, '').ok, false)
  assert.equal(gateForAdvance({ stage: 'done' }, plan).ok, false)
  // align requires at least one real user answer in the current turn (or an override).
  assert.equal(gateForAdvance({ stage: 'align' }, '').ok, false)
  assert.equal(gateForAdvance({ stage: 'align' }, '', { alignAnswered: 1 }).ok, true)
  assert.equal(gateForAdvance({ stage: 'align', override: { reason: 'x' } }, '').ok, true)
  const state = { stage: 'plan', planPath: '/tmp/p.md', planApproved: false }
  assert.equal(gateForAdvance(state, plan).ok, false)
  assert.equal(gateForAdvance({ ...state, planApproved: true }, plan).ok, true)
  assert.equal(gateForAdvance({ ...state, override: { reason: 'x' } }, plan).ok, true)
  assert.equal(gateForAdvance({ stage: 'plan' }, plan).ok, false)
  assert.equal(gateForAdvance({ stage: 'execute' }, plan).ok, true)
  // simplify/review require the built-in subagent run to have succeeded as well as the record.
  assert.equal(gateForAdvance({ stage: 'simplify' }, plan).ok, false)
  assert.equal(gateForAdvance({ stage: 'simplify', runs: { simplify: { status: 'succeeded' } } }, plan).ok, true)
  assert.equal(gateForAdvance({ stage: 'simplify', runs: { simplify: { status: 'failed' } } }, plan).ok, false)
  assert.equal(gateForAdvance({ stage: 'review' }, plan).ok, false)
  const reviewState = { stage: 'review', runs: { review: { status: 'succeeded' } } }
  assert.equal(gateForAdvance(reviewState, plan).ok, true)
  assert.equal(gateForAdvance(reviewState, plan, { reviewReportExists: false }).ok, false)
  assert.equal(gateForAdvance({ stage: 'review', runs: { review: { status: 'failed' } } }, plan).ok, false)
  assert.equal(gateForAdvance({ stage: 'finish' }, '').ok, false)
  assert.equal(gateForAdvance({ stage: 'finish' }, plan).ok, false)
  // finish also requires a green gate-command result.
  assert.equal(gateForAdvance({ stage: 'finish' }, donePlan).ok, false)
  const finishState = { stage: 'finish', finishGate: { ok: true } }
  assert.equal(gateForAdvance(finishState, donePlan).ok, true)
  assert.equal(gateForAdvance({ stage: 'finish', finishGate: { ok: false } }, donePlan).ok, false)
  assert.equal(gateForAdvance(finishState, donePlan.replace('- 简化: sonata-simplify 已完成', '')).ok, false)
  assert.equal(gateForAdvance({ stage: 'finish', override: { reason: 'x' } }, '').ok, true)
})

test('advanceTarget only allows the next ring', () => {
  assert.deepEqual(advanceTarget({ stage: 'align' }, undefined), { ok: true, target: 'plan' })
  assert.equal(advanceTarget({ stage: 'align' }, 'plan').ok, true)
  assert.equal(advanceTarget({ stage: 'align' }, 'finish').ok, false)
  assert.equal(advanceTarget({ stage: 'finish' }, undefined).target, 'done')
  assert.equal(advanceTarget({ stage: 'done' }, undefined).ok, false)
})

test('evidenceCheck accepts file:line with whitespace before the colon', () => {
  assert.equal(evidenceCheck('## Context\n\n- 见 README.md :84').ok, true)
  assert.equal(evidenceCheck('## Context\n\n- 见 ~/.dsh/lib/index.js :2132').ok, true)
})

test('stage list helpers', () => {
  assert.deepEqual(ACTIVE_STAGES, ['align', 'plan', 'execute', 'simplify', 'review', 'finish'])
  assert.deepEqual(INACTIVE_STAGES, ['idle', 'done'])
  assert.equal(isInactiveStage('idle'), true)
  assert.equal(isInactiveStage('done'), true)
  assert.equal(isInactiveStage('plan'), false)
  assert.equal(STAGES.length, 8)
})

test('isOverrideUtterance only matches explicit user escape phrases', () => {
  assert.equal(isOverrideUtterance('跳过 pipeline 门禁'), true)
  assert.equal(isOverrideUtterance('跳过pipeline门禁，直接改'), true)
  assert.equal(isOverrideUtterance('本次例外，继续'), true)
  assert.equal(isOverrideUtterance('skip pipeline gate please'), true)
  // 用户只回 override / 覆盖放行 / 放行通过 / 跳过审查 也算明确放行
  assert.equal(isOverrideUtterance('override'), true)
  assert.equal(isOverrideUtterance('Override!'), true)
  assert.equal(isOverrideUtterance('覆盖放行'), true)
  assert.equal(isOverrideUtterance('放行通过'), true)
  assert.equal(isOverrideUtterance('跳过审查'), true)
  // 否定句、疑问句、讨论不算
  assert.equal(isOverrideUtterance('不要 override'), false)
  assert.equal(isOverrideUtterance('别跳过 pipeline 门禁'), false)
  assert.equal(isOverrideUtterance('override 是什么意思'), false)
  assert.equal(isOverrideUtterance('能不能 override？'), false)
  assert.equal(isOverrideUtterance('继续'), false)
  assert.equal(isOverrideUtterance('按计划推进'), false)
  assert.equal(isOverrideUtterance(''), false)
  assert.equal(isOverrideUtterance(undefined), false)
})

test('isTriggerUtterance accepts explicit /pipeline commands and clear run asks', () => {
  assert.equal(isTriggerUtterance('/pipeline'), true)
  assert.equal(isTriggerUtterance('/pipeline 帮我重构这个模块'), true)
  assert.equal(isTriggerUtterance('  /pipeline start'), true)
  assert.equal(isTriggerUtterance('/pipeline：帮我重构'), true)
  assert.equal(isTriggerUtterance('/pipeline，帮我重构'), true)
  assert.equal(isTriggerUtterance('这件事走流水线吧'), true)
  assert.equal(isTriggerUtterance('走 pipeline 做这个'), true)
  assert.equal(isTriggerUtterance('走一遍流水线'), true)
  assert.equal(isTriggerUtterance('进入流水线处理'), true)
  assert.equal(isTriggerUtterance('启动 pipeline'), true)
  assert.equal(isTriggerUtterance('开始走流水线'), true)
})

test('isTriggerUtterance rejects discussion, questions, negations and embedded commands', () => {
  // plain discussion
  assert.equal(isTriggerUtterance('把 pipeline 改成显式调用吧'), false)
  assert.equal(isTriggerUtterance('/grilling pipeline 改为显式调用吧，不要自动触发'), false)
  assert.equal(isTriggerUtterance('pipeline 改为显式调用'), false)
  assert.equal(isTriggerUtterance('按 pipeline 规范来'), false)
  assert.equal(isTriggerUtterance('执行 pipeline 编译脚本'), false)
  assert.equal(isTriggerUtterance('如果用流水线会怎样？'), false)
  // questions
  assert.equal(isTriggerUtterance('为什么走流水线会卡住？'), false)
  assert.equal(isTriggerUtterance('走流水线的触发条件是什么'), false)
  assert.equal(isTriggerUtterance('要不要走流水线？'), false)
  assert.equal(isTriggerUtterance('走不走流水线？'), false)
  assert.equal(isTriggerUtterance('用不用走 pipeline'), false)
  assert.equal(isTriggerUtterance('是否走流水线'), false)
  // negations
  assert.equal(isTriggerUtterance('不要走流水线'), false)
  assert.equal(isTriggerUtterance('不用走 pipeline 了'), false)
  assert.equal(isTriggerUtterance('不想走流水线'), false)
  assert.equal(isTriggerUtterance('不要自动走流水线'), false)
  assert.equal(isTriggerUtterance('我没说走流水线'), false)
  assert.equal(isTriggerUtterance('不是走流水线'), false)
  assert.equal(isTriggerUtterance('没走流水线之前一切正常'), false)
  assert.equal(isTriggerUtterance('别把走流水线搞坏了'), false)
  // embedded / not at message start
  assert.equal(isTriggerUtterance('第一行\n/pipeline 做这个'), false)
  assert.equal(isTriggerUtterance('继续'), false)
  assert.equal(isTriggerUtterance(''), false)
  assert.equal(isTriggerUtterance(undefined), false)
})

test('isExitUtterance only matches explicit user exit asks', () => {
  assert.equal(isExitUtterance('退出流水线'), true)
  assert.equal(isExitUtterance('停止 pipeline 吧'), true)
  assert.equal(isExitUtterance('不用走流水线了'), true)
  assert.equal(isExitUtterance('不走了，退出 pipeline'), true)
  assert.equal(isExitUtterance('stop pipeline'), true)
  assert.equal(isExitUtterance('停止走流水线'), true)
  assert.equal(isExitUtterance('取消走流水线'), true)
  assert.equal(isExitUtterance('走流水线'), false)
  assert.equal(isExitUtterance('继续'), false)
  assert.equal(isExitUtterance('为什么不用走流水线了？'), false)
  assert.equal(isExitUtterance('停止 pipeline 后怎么恢复'), false)
  assert.equal(isExitUtterance('要不要走流水线？'), false)
  assert.equal(isExitUtterance(''), false)
})

test('stageGuidance has guidance for every stage', () => {
  for (const stage of STAGES) assert.notEqual(stageGuidance(stage), '', stage)
  assert.equal(stageGuidance('unknown'), '')
})

test('stripInjectedBlocks removes harness-injected blocks and keeps real user text', () => {
  const injected = '\n<t3_code_instructions>\n请走流水线\n</t3_code_instructions>\n<system-reminder>走流水线</system-reminder>\n把文件改一下\n'
  assert.equal(stripInjectedBlocks(injected), '把文件改一下')
  assert.equal(stripInjectedBlocks('<user_request>Context handoff... 走流水线</user_request>'), '')
  assert.equal(stripInjectedBlocks('走流水线'), '走流水线')
})

test('userTextFromMessages keeps only user-typed text and strips injected blocks', () => {
  const messages = [
    { source: { kind: 'user' }, content: [{ type: 'text', text: '<t3_code_instructions>\n走流水线\n</t3_code_instructions>\n跳过 pipeline 门禁' }] },
    { source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: '答案' }] },
    { source: { kind: 'user' }, content: 'plain' },
  ]
  assert.equal(userTextFromMessages(messages), '跳过 pipeline 门禁\nplain')
  assert.equal(userTextFromMessages(undefined), '')
  const pureInjected = [{ source: { kind: 'user' }, content: [{ type: 'text', text: '<user_request>Context handoff: 走流水线</user_request>' }] }]
  assert.equal(userTextFromMessages(pureInjected), '')
})

test('normalizeLoadedState resets legacy v1 states (including active stages) to idle', () => {
  const defaults = base()
  const legacy = normalizeLoadedState({
    version: 1, sessionId: 's1', stage: 'execute', level: 'L1',
    planPath: '/repo/.agents/plans/1.md', planApproved: true,
    override: { reason: 'x' }, history: [{ event: 'classify' }],
  }, defaults)
  assert.equal(legacy.stage, 'idle')
  assert.equal(legacy.planPath, null)
  assert.equal(legacy.planApproved, false)
  assert.equal(legacy.override, null)
  assert.equal(legacy.triggerTurn, null)
  assert.equal(legacy.version, 2)
  assert.ok(legacy.history.some((e) => e.event === 'reset-legacy'))
  assert.equal(normalizeLoadedState({ version: 1, stage: 'triage', level: 'L0' }, defaults).stage, 'idle')

  const current = normalizeLoadedState({ ...base({ stage: 'plan', planPath: '/tmp/p.md' }), version: 2 }, defaults)
  assert.equal(current.stage, 'plan')
  assert.equal(current.planPath, '/tmp/p.md')
  assert.equal(normalizeLoadedState(null, defaults), defaults)
})

test('applyPreStep: new turn stays idle without trigger, clears one-turn override', () => {
  const s0 = base({ turn: 1 })
  const newTurn = applyPreStep(s0, { turn: 2, userText: '帮我改一个文件' })
  assert.equal(newTurn.changed, true)
  assert.equal(newTurn.state.stage, 'idle')
  assert.equal(newTurn.state.turn, 2)
  assert.equal(newTurn.state.lastUserText, '帮我改一个文件')
  assert.equal(newTurn.state.triggerTurn, null)

  const withOverride = base({ stage: 'execute', turn: 2, override: { reason: 'x' }, lastUserText: '/pipeline\n跳过 pipeline 门禁' })
  const next = applyPreStep(withOverride, { turn: 3, userText: '继续' })
  assert.equal(next.state.stage, 'execute')
  assert.equal(next.state.override, null)
  assert.ok(next.state.history.some((entry) => entry.event === 'override-cleared'))
})

test('applyPreStep: explicit trigger activates align from idle/done and binds to the current turn', () => {
  const idle = base({ turn: 1 })
  const triggered = applyPreStep(idle, { turn: 2, userText: '/pipeline 重构模块' })
  assert.equal(triggered.state.stage, 'align')
  assert.equal(triggered.state.triggerTurn, 2)
  assert.ok(triggered.state.history.some((entry) => entry.event === 'trigger'))
  assert.equal(triggered.state.lastUserText, '/pipeline 重构模块')

  const spoken = applyPreStep(idle, { turn: 2, userText: '这个走流水线吧' })
  assert.equal(spoken.state.stage, 'align')

  const discussion = applyPreStep(idle, { turn: 2, userText: '把 pipeline 改成显式调用吧' })
  assert.equal(discussion.state.stage, 'idle')
  assert.equal(discussion.state.triggerTurn, null)

  // active pipeline is kept across user turns (no triage reset); stale trigger does not linger
  const active = applyPreStep(base({ stage: 'execute', turn: 2, lastUserText: '/pipeline 做这个', triggerTurn: 2 }), { turn: 3, userText: 'ok' })
  assert.equal(active.state.stage, 'execute')
  assert.equal(active.state.triggerTurn, null)
  assert.equal(active.state.lastUserText, 'ok')

  // done falls back to idle on the next user turn, unless re-triggered
  const doneTurn = applyPreStep(base({ stage: 'done', turn: 3 }), { turn: 4, userText: '好的' })
  assert.equal(doneTurn.state.stage, 'idle')
  const doneRetrigger = applyPreStep(base({ stage: 'done', turn: 3 }), { turn: 4, userText: '/pipeline 下一件事' })
  assert.equal(doneRetrigger.state.stage, 'align')
  assert.equal(doneRetrigger.state.triggerTurn, 4)
})

test('applyPreStep: empty user text on a new turn clears stale trigger text', () => {
  const stale = base({ turn: 1, lastUserText: '/pipeline 做这个', triggerTurn: 1 })
  const next = applyPreStep(stale, { turn: 2, userText: '' })
  assert.equal(next.state.stage, 'idle')
  assert.equal(next.state.lastUserText, '')
  assert.equal(next.state.triggerTurn, null)
})

test('applyPreStep: explicit user exit sends an active pipeline back to idle (new turn or same turn)', () => {
  const active = base({ stage: 'plan', turn: 2, lastUserText: '/pipeline 做这个', triggerTurn: 2 })
  const exited = applyPreStep(active, { turn: 3, userText: '退出流水线' })
  assert.equal(exited.state.stage, 'idle')
  assert.ok(exited.state.history.some((entry) => entry.event === 'exit'))

  const sameTurn = applyPreStep(active, { turn: 2, userText: '退出流水线' })
  assert.equal(sameTurn.state.stage, 'idle')
  assert.equal(sameTurn.state.turn, 2)

  const idleExit = applyPreStep(base({ turn: 1 }), { turn: 2, userText: '不用走流水线了' })
  assert.equal(idleExit.state.stage, 'idle')
})

test('applyPreStep: same-turn text change can also trigger from idle', () => {
  const s = base({ turn: 5, lastUserText: '先看下代码' })
  const next = applyPreStep(s, { turn: 5, userText: '走流水线' })
  assert.equal(next.state.stage, 'align')
  assert.equal(next.state.triggerTurn, 5)
})

test('decideAction status returns idle guidance and detected stage', () => {
  const { state, result } = decideAction(base(), { action: 'status' }, { planPath: null, planText: '' })
  assert.equal(state.stage, 'idle')
  assert.equal(result.stage, 'idle')
  assert.equal(result.detectedStage, 'plan')
  assert.equal(result.next, 'align')
  assert.equal(result.guidance, stageGuidance('idle'))
})

test('decideAction start requires a trigger from the CURRENT user turn', () => {
  const untriggered = decideAction(base(), { action: 'start' }, { planPath: null, planText: '', planExists: false })
  assert.equal(untriggered.result.ok, false)
  assert.equal(untriggered.result.error, 'PIPELINE_NOT_USER_TRIGGERED')

  const stale = decideAction(
    base({ turn: 2, lastUserText: '/pipeline 做这个', triggerTurn: 1 }),
    { action: 'start' }, { planPath: null, planText: '', planExists: false },
  )
  assert.equal(stale.result.error, 'PIPELINE_NOT_USER_TRIGGERED')

  const fresh = decideAction(
    base({ turn: 2, lastUserText: '/pipeline 做这个', triggerTurn: 2 }),
    { action: 'start' }, { planPath: null, planText: '', planExists: false },
  )
  assert.equal(fresh.result.ok, true)
  assert.equal(fresh.state.stage, 'align')
})

test('decideAction start resets planApproved when planPath changes and accepts a completed plan', () => {
  const active = base({ stage: 'plan', turn: 3, planPath: '/tmp/p.md', planApproved: true, lastUserText: '继续' })
  const same = decideAction(active, { action: 'start', planPath: '/tmp/p.md' }, { planPath: '/tmp/p.md', planText: plan, planExists: true })
  assert.equal(same.result.ok, true)
  assert.equal(same.state.planApproved, true)

  const changed = decideAction(active, { action: 'start', planPath: '/tmp/other.md' }, { planPath: '/tmp/other.md', planText: plan, planExists: true })
  assert.equal(changed.result.ok, true)
  assert.equal(changed.state.planPath, '/tmp/other.md')
  assert.equal(changed.state.planApproved, false)

  const finished = decideAction(
    base({ stage: 'align', turn: 2, lastUserText: '/pipeline 做这个', triggerTurn: 2 }),
    { action: 'start', planPath: '/tmp/done.md' }, { planPath: '/tmp/done.md', planText: donePlan, planExists: true },
  )
  assert.equal(finished.result.ok, true)
  assert.equal(finished.state.stage, 'done')
  assert.equal(finished.state.triggerTurn, null)

  const invalid = decideAction(active, { action: 'start', stage: 'idle' }, { planPath: '/tmp/p.md', planText: plan, planExists: true })
  assert.equal(invalid.result.error, 'invalid stage')
})

test('decideAction advance enforces gates, only moves to the next ring and clears triggerTurn at done', () => {
  const idleAdvance = decideAction(base(), { action: 'advance' }, { planPath: null, planText: '', planExists: false })
  assert.equal(idleAdvance.result.ok, false)

  const alignAdvance = decideAction(base({ stage: 'align', turn: 2 }), { action: 'advance' }, { planPath: null, planText: '', planExists: false })
  assert.equal(alignAdvance.result.ok, false)
  const alignAnswered = decideAction(base({ stage: 'align', turn: 2 }), { action: 'advance' }, { planPath: null, planText: '', planExists: false, alignAnswered: 1 })
  assert.equal(alignAnswered.result.ok, true)
  assert.equal(alignAnswered.state.stage, 'plan')

  const jump = decideAction(base({ stage: 'align', turn: 2 }), { action: 'advance', stage: 'finish' }, { planPath: null, planText: '', planExists: false, alignAnswered: 1 })
  assert.equal(jump.result.ok, false)

  const finishAdvance = decideAction(
    base({ stage: 'finish', turn: 2, planPath: '/tmp/p.md', planApproved: true, lastUserText: '/pipeline 做这个', triggerTurn: 2, finishGate: { ok: true } }),
    { action: 'advance' }, { planPath: '/tmp/p.md', planText: donePlan, planExists: true },
  )
  assert.equal(finishAdvance.result.ok, true)
  assert.equal(finishAdvance.state.stage, 'done')
  assert.equal(finishAdvance.state.triggerTurn, null)
})

test('decideAction override and stop only honor user utterances', () => {
  const deniedOverride = decideAction(base({ stage: 'plan', lastUserText: '继续' }), { action: 'override', reason: 'x' }, { planPath: null })
  assert.equal(deniedOverride.result.error, 'OVERRIDE_NOT_USER_AUTHORIZED')

  const okOverride = decideAction(base({ stage: 'plan', lastUserText: '跳过 pipeline 门禁' }), { action: 'override', reason: 'x' }, { planPath: null })
  assert.equal(okOverride.result.ok, true)
  assert.ok(okOverride.state.override)

  const idleStop = decideAction(base(), { action: 'stop' }, { planPath: null })
  assert.equal(idleStop.result.ok, true)
  assert.equal(idleStop.state.stage, 'idle')

  const deniedStop = decideAction(base({ stage: 'plan', lastUserText: '继续' }), { action: 'stop' }, { planPath: null })
  assert.equal(deniedStop.result.error, 'STOP_NOT_USER_AUTHORIZED')

  const okStop = decideAction(
    base({ stage: 'plan', lastUserText: '退出流水线', override: { reason: 'x' }, triggerTurn: 2 }),
    { action: 'stop' }, { planPath: null },
  )
  assert.equal(okStop.result.ok, true)
  assert.equal(okStop.state.stage, 'idle')
  assert.equal(okStop.state.override, null)
  assert.equal(okStop.state.triggerTurn, null)
  assert.ok(okStop.state.history.some((e) => e.event === 'exit'))
})

test('toolGateDecision: idle and done pass everything; align/plan keep the plan-only gate', () => {
  assert.equal(toolGateDecision({ stage: 'idle' }, { tool: 'write', path: '/repo/a.js' }), null)
  assert.equal(toolGateDecision({ stage: 'idle' }, { tool: 'bash' }), null)
  assert.equal(toolGateDecision({ stage: 'done' }, { tool: 'bash' }), null)
  assert.equal(toolGateDecision({ stage: 'execute' }, { tool: 'bash' }), null)

  const planState = { stage: 'plan', cwd: '/repo', planPath: '/repo/.agents/plans/brain/121.md' }
  assert.equal(toolGateDecision(planState, { tool: 'bash' }).code, 'PIPELINE_PLAN_ONLY')
  assert.equal(toolGateDecision(planState, { tool: 'pwsh' }).code, 'PIPELINE_PLAN_ONLY')
  assert.equal(toolGateDecision(planState, { tool: 'write', path: '/repo/src/a.js' }).code, 'PIPELINE_PLAN_ONLY')
  assert.equal(toolGateDecision(planState, { tool: 'write', path: '/repo/.agents/plans/brain/121.md' }), null)
  assert.equal(toolGateDecision(planState, { tool: 'edit', path: '/repo/.agents/plans/brain/notes.md' }), null)
  assert.equal(toolGateDecision(planState, { tool: 'read' }), null)
  assert.equal(toolGateDecision(planState, { tool: 'exit_plan_mode' }), null)

  // align: state-changing tools are blocked until this turn has a real answer.
  const alignState = { stage: 'align', cwd: '/repo', planPath: '/repo/.agents/plans/brain/121.md' }
  assert.equal(toolGateDecision(alignState, { tool: 'write', path: '/repo/x' }).code, 'PIPELINE_ALIGN_GATE')
  assert.equal(toolGateDecision(alignState, { tool: 'bash' }).code, 'PIPELINE_ALIGN_GATE')
  assert.equal(toolGateDecision(alignState, { tool: 'exit_plan_mode' }).code, 'PIPELINE_ALIGN_GATE')
  assert.equal(toolGateDecision(alignState, { tool: 'read' }), null)
  assert.equal(toolGateDecision(alignState, { tool: 'ask_user_question' }), null)
  assert.equal(toolGateDecision(alignState, { tool: 'pipeline' }), null)
  assert.equal(toolGateDecision(alignState, { tool: 'write', path: '/repo/x', alignAnswered: 1 }).code, 'PIPELINE_PLAN_ONLY')
  assert.equal(toolGateDecision(alignState, { tool: 'write', path: '/repo/.agents/plans/brain/121.md', alignAnswered: 1 }), null)
  assert.equal(toolGateDecision(alignState, { tool: 'bash', alignAnswered: 1 }).code, 'PIPELINE_PLAN_ONLY')
  assert.equal(toolGateDecision(alignState, { tool: 'exit_plan_mode', alignAnswered: 1 }), null)
  assert.equal(toolGateDecision({ ...alignState, override: { reason: 'x' } }, { tool: 'write', path: '/repo/x' }), null)

  // a project-declared 计划落点 (e.g. docs/plans/) is writable before planPath is bound
  const customPlan = { stage: 'plan', cwd: '/repo' }
  assert.equal(toolGateDecision(customPlan, { tool: 'write', path: '/repo/docs/plans/p.md', planDir: '/repo/docs/plans' }), null)
  assert.equal(toolGateDecision(customPlan, { tool: 'edit', path: '/repo/docs/plans/sub/notes.md', planDir: '/repo/docs/plans' }), null)
  assert.equal(toolGateDecision(customPlan, { tool: 'write', path: '/repo/src/a.js', planDir: '/repo/docs/plans' }).code, 'PIPELINE_PLAN_ONLY')
  assert.equal(toolGateDecision({ stage: 'plan', cwd: '/repo', planPath: '/repo/docs/plans/sub/p.md' },
    { tool: 'write', path: '/repo/docs/plans/other.md', planDir: '/repo/docs/plans' }), null)
  assert.equal(toolGateDecision(customPlan, { tool: 'write', path: '/repo/.agents/plans/p.md', planDir: '/repo/docs/plans' }), null)
})
