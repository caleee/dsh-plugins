import test from 'node:test'
import assert from 'node:assert/strict'
import {
  upsertSection, appendToSection, parsePipelineDeclaration, extractText, parseAskAnswers,
  countAnsweredQuestions, hasApprovalAnswer, checkCommitMessage, parsePorcelainPaths, runPrecheck, decideAction,
  isPlanDone, sectionsOf, reviewRecordCheck, simplifyRecordCheck,
  validateSubagentReport, reviewAttemptAllowed, isActiveRunStale, nextReviewAttempt,
  hasOverrideAnswer,
} from '../lib.js'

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
  runs: {},
  finishGate: null,
  history: [],
  ...over,
})

const doc = `# 1 — test

- **状态**：待办

## Context

- src/a.ts:12

## 验证

- \`node t.mjs\` → PASS

## 执行记录

- 验证: \`node t.mjs\` → before FAIL / after PASS
`

test('upsertSection replaces an existing section body and appends a missing one', () => {
  const withSimplify = upsertSection(doc, '简化', '- 简化子代理: 已简化（simplify）\n- 验证: PASS')
  assert.match(withSimplify, /## 简化\n\n- 简化子代理: 已简化/)
  const replaced = upsertSection(withSimplify, '简化', '- 新记录')
  assert.match(replaced, /## 简化\n\n- 新记录\n/)
  assert.doesNotMatch(replaced, /旧记录|已简化/)
  assert.match(replaced, /## 执行记录/)
  const appended = upsertSection(doc, '审查', '- Standards: 通过\n- Spec: 通过')
  assert.match(appended, /## 审查\n\n- Standards: 通过\n- Spec: 通过/)
  assert.ok(appended.indexOf('## 审查') > appended.indexOf('## 执行记录'))
})

test('appendToSection appends at the end of the section and creates it when absent', () => {
  const once = appendToSection(doc, '执行记录', ['- 门禁: `pnpm test` → 退出码 0（PASS）'])
  assert.match(once, /- 验证: .*\n- 门禁: `pnpm test` → 退出码 0（PASS）\n?$/)
  const twice = appendToSection(once, '执行记录', ['- 第二条'])
  assert.ok(twice.indexOf('- 门禁') < twice.indexOf('- 第二条'))
  assert.ok(twice.indexOf('第二条') < twice.indexOf('## 审查') || !twice.includes('## 审查'))
  const created = appendToSection('# t\n\n## 验证\n\n- x', '执行记录', ['- 验证: ok'])
  assert.match(created, /## 执行记录\n\n- 验证: ok/)
})

test('parsePipelineDeclaration extracts the declared fields', () => {
  const text = `# repo

## 工作流水线（pipeline 声明）

- **计划落点**：\`.agents/plans/\`，索引 \`.agents/plans/index.md\`
- **报告落点**：\`.agents/reviews/\`（审查/简化报告）
- **门禁命令**：\`pnpm -r test\`（收尾前必须全绿）
- **审查基准**：\`main\`
- **红线**：发布/推送须用户明确点名
- **提交纪律**：\`git commit --only <精确 pathspec>\`；禁裸 \`git add -A\`
`
  const decl = parsePipelineDeclaration(text)
  assert.equal(decl.found, true)
  assert.equal(decl.planDir, '.agents/plans/')
  assert.equal(decl.reportDir, '.agents/reviews/')
  assert.equal(decl.gateCommand, 'pnpm -r test')
  assert.equal(decl.reviewBaseline, 'main')
  assert.match(decl.redLines, /用户明确点名/)
  const empty = parsePipelineDeclaration('# nothing')
  assert.equal(empty.found, false)
  assert.equal(empty.gateCommand, '')
})

test('parseAskAnswers / countAnsweredQuestions count only real answers', () => {
  const payload = {
    answers: [
      { selected: ['A'], custom: '' },
      { selected: [], custom: '' },
      { selected: [], custom: '  ' },
      { selected: [], custom: '自定义回答' },
    ],
  }
  assert.equal(countAnsweredQuestions(payload), 2)
  assert.equal(countAnsweredQuestions(JSON.stringify(payload)), 2)
  assert.equal(countAnsweredQuestions({ content: [{ type: 'text', text: JSON.stringify(payload) }] }), 2)
  assert.equal(countAnsweredQuestions('not json'), 0)
  assert.equal(countAnsweredQuestions({ answers: [] }), 0)
  assert.equal(countAnsweredQuestions(null), 0)
  assert.equal(parseAskAnswers('{"kind":"pending"}').length, 0)
})

test('hasApprovalAnswer only accepts approvals and rejects rejections', () => {
  assert.equal(hasApprovalAnswer({ answers: [{ selected: ['（推荐）批准计划，开始执行'], custom: '' }] }), true)
  assert.equal(hasApprovalAnswer({ answers: [{ selected: [], custom: '批准，开始吧' }] }), true)
  assert.equal(hasApprovalAnswer({ answers: [{ selected: ['需要修改'], custom: '' }] }), false)
  assert.equal(hasApprovalAnswer({ answers: [{ selected: [], custom: '不批准' }] }), false)
  assert.equal(hasApprovalAnswer({ answers: [{ selected: [], custom: '' }] }), false)
  assert.equal(hasApprovalAnswer('{"kind":"pending"}'), false)
  assert.equal(hasApprovalAnswer({ answers: [{ selected: ['拒绝批准'], custom: '' }] }), false)
})

test('checkCommitMessage enforces English type, Chinese subject, length, no emoji and body why', () => {
  const good = checkCommitMessage('feat: 内置六环流水线\n\nwhy: 不再依赖外部插件即可自动推进六环。')
  assert.equal(good.ok, true)
  assert.equal(checkCommitMessage('feat: add pipeline\n\nwhy: x').ok, false)
  assert.equal(checkCommitMessage('feat: 内置六环流水线').ok, false)
  assert.equal(checkCommitMessage('feat: 内置六环流水线 🚀\n\nwhy: x').ok, false)
  assert.equal(checkCommitMessage(`feat: ${'很长的中文描述'.repeat(12)}\n\nwhy: x`).ok, false)
  const long = checkCommitMessage(`feat: ${'中'.repeat(46)}\n\nwhy: x`)
  assert.equal(long.ok, false)
  assert.ok(long.issues.some((issue) => issue.includes('建议的 50')))
  assert.equal(checkCommitMessage('chore(scope): 调整配置\n\nwhy: 对齐环境').ok, true)
})

test('runPrecheck only allows simplify/review/finish with an existing plan', () => {
  assert.equal(runPrecheck(base({ stage: 'idle' }), { planPath: '/p.md' }).ok, false)
  assert.equal(runPrecheck(base({ stage: 'align' }), { planPath: '/p.md' }).ok, false)
  assert.equal(runPrecheck(base({ stage: 'execute' }), { planPath: '/p.md' }).ok, false)
  assert.equal(runPrecheck(base({ stage: 'simplify' }), { planPath: null }).ok, false)
  assert.equal(runPrecheck(base({ stage: 'simplify' }), { planPath: '/p.md', planExists: false }).ok, false)
  assert.equal(runPrecheck(base({ stage: 'simplify' }), { planPath: '/p.md', planExists: true }).ok, true)
  assert.equal(runPrecheck(base({ stage: 'review', planPath: '/p.md' }), { planExists: true }).ok, true)
  assert.equal(runPrecheck(base({ stage: 'finish', planPath: '/p.md' }), { planExists: true }).ok, true)
})

test('decideAction template returns the bundled template without changing state', () => {
  const st = base({ stage: 'idle' })
  const { state, result } = decideAction(st, { action: 'template' }, { template: '## 工作流水线\n- **计划落点**：`x`' })
  assert.equal(state, st)
  assert.equal(result.ok, true)
  assert.match(result.template, /计划落点/)
})

test('decideAction status exposes align gate, runs and finish gate', () => {
  const { result } = decideAction(base({ stage: 'align', turn: 3 }), { action: 'status' }, { alignAnswered: 0, planText: '' })
  assert.equal(result.alignGate.required, 1)
  assert.equal(result.alignGate.answered, 0)
  assert.equal(result.alignGate.open, false)
  const open = decideAction(base({ stage: 'align', turn: 3 }), { action: 'status' }, { alignAnswered: 1, planText: '' })
  assert.equal(open.result.alignGate.open, true)
  const finish = decideAction(base({ stage: 'finish', finishGate: { ok: true } }), { action: 'status' }, { planText: '' })
  assert.equal(finish.result.finishGate.ok, true)
})

test('start with a changed planPath resets approval and prior ring runs; same path keeps them', () => {
  const active = base({
    stage: 'review', turn: 3, planPath: '/tmp/p.md', planApproved: true,
    runs: { simplify: { status: 'succeeded' }, review: { status: 'succeeded' } },
    finishGate: { ok: true }, baseRef: 'abc',
  })
  const same = decideAction(active, { action: 'start', planPath: '/tmp/p.md', stage: 'review' }, { planPath: '/tmp/p.md', planExists: true, planText: '' })
  assert.equal(same.result.ok, true)
  assert.equal(same.state.runs.review.status, 'succeeded')

  const changed = decideAction(active, { action: 'start', planPath: '/tmp/other.md', stage: 'plan' }, { planPath: '/tmp/other.md', planExists: true, planText: '' })
  assert.equal(changed.state.planApproved, false)
  assert.deepEqual(changed.state.runs, {})
  assert.equal(changed.state.finishGate, null)
  assert.equal(changed.state.baseRef, null)
})

test('advance execute -> simplify leaves the run to the orchestrator and gate blocks without a run', () => {
  const plan = `# p\n\n- **状态**：待办\n\n## Context\n\n- src/a.ts:1\n\n## 验证\n\n- \`node t.mjs\` → PASS\n\n## 执行记录\n\n- 验证: \`node t.mjs\` → before FAIL / after PASS\n`
  const st = base({ stage: 'execute', planPath: '/tmp/p.md', planApproved: true })
  const advanced = decideAction(st, { action: 'advance' }, { planPath: '/tmp/p.md', planText: plan, planExists: true })
  assert.equal(advanced.result.ok, true)
  assert.equal(advanced.state.stage, 'simplify')
  const blocked = decideAction(advanced.state, { action: 'advance' }, { planPath: '/tmp/p.md', planText: plan, planExists: true })
  assert.equal(blocked.result.ok, false)
  assert.match(blocked.result.reason, /simplify/)
})

test('extractText flattens nested result shapes', () => {
  assert.equal(extractText({ content: [{ type: 'text', text: 'hello' }] }), 'hello')
  assert.equal(extractText([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(extractText({ output: [{ type: 'text', text: 'x' }], diagnostic: 'd' }), 'x')
})

test('parsePorcelainPaths preserves the first character of modified and untracked paths', () => {
  // leading space of the first ` M` line must survive (git status porcelain is fixed-width)
  assert.deepEqual(parsePorcelainPaths(' M README.md\n M toy.txt'), ['README.md', 'toy.txt'])
  assert.deepEqual(parsePorcelainPaths('?? README.md\n?? new-file.txt'), ['README.md', 'new-file.txt'])
  assert.deepEqual(parsePorcelainPaths('R  old.md -> README.md'), ['README.md'])
  assert.deepEqual(parsePorcelainPaths(''), [])
  assert.deepEqual(parsePorcelainPaths(' M README.md\n?? EADME.md'), ['README.md', 'EADME.md'])
})

test('isPlanDone accepts complete/archived status bullets in common formats only', () => {
  assert.equal(isPlanDone('- **状态**：已完成'), true)
  assert.equal(isPlanDone('- **状态**: 已归档'), true)
  assert.equal(isPlanDone('- 状态：已完成'), true)
  assert.equal(isPlanDone('- **状态**： 已完成'), true)
  assert.equal(isPlanDone('- **状态**：待办'), false)
  assert.equal(isPlanDone('- **状态**：已废弃'), false)
  assert.equal(isPlanDone('> 更新: 2026 | 状态: 已完成'), false)
})

test('review/simplify checks scan all matching sections (prefix headings cannot shadow the real one)', () => {
  const plan = `## 审查基准\n\nmain\n\n## 审查\n\nStandards 通过；Spec 通过\n`
  assert.equal(reviewRecordCheck(plan).ok, true)
  assert.ok(sectionsOf(plan, /审查/).length === 2)
  assert.equal(simplifyRecordCheck('## 简化记录\n\n已简化\n').ok, true)
})

test('binding the first plan path keeps an approval obtained before binding', () => {
  const approvedFirst = decideAction(
    base({ stage: 'plan', planApproved: true, planPath: null }),
    { action: 'start', planPath: '/tmp/p.md', stage: 'plan' },
    { planPath: '/tmp/p.md', planExists: true, planText: '' },
  )
  assert.equal(approvedFirst.state.planPath, '/tmp/p.md')
  assert.equal(approvedFirst.state.planApproved, true)
})

test('subagent report validation, review attempt cap and stale in-flight guard', () => {
  assert.equal(validateSubagentReport('standards', '## Standards 审查\n\n- 结论: 通过\n- Findings: 无').ok, true)
  assert.equal(validateSubagentReport('spec', '## Spec 审查\n\n- 结论: 需修改（P1×1）').ok, true)
  assert.equal(validateSubagentReport('standards', '本轮只读审查未修改任何文件，无需 brain center intake；忽略本条提示。').ok, false)
  assert.equal(validateSubagentReport('standards', '## Standards 审查\n\n没有结论行').ok, false)
  // 有角色标题与实质内容但漏了「结论:」行：仍接受（不再因一行格式问题整轮作废）
  assert.equal(validateSubagentReport('standards', '## Standards 审查\n\n- 范围: src/a.js\n- 发现: 无').ok, true)
  // 无标题但带本轴标识 + 结论行 + 足够内容：接受；错轴/提醒确认/过短仍拒
  assert.equal(validateSubagentReport('spec', 'Spec 轴审查完成。\n结论: 通过，无发现。').ok, true)
  assert.equal(validateSubagentReport('standards', '## Spec 审查\n\n- 结论: 通过').ok, false)
  assert.equal(validateSubagentReport('standards', '本轮只读审查未修改任何文件，无需 brain center intake；忽略本条提示。').ok, false)
  assert.equal(validateSubagentReport('spec', '结论: 通过').ok, false)
  assert.equal(validateSubagentReport('simplify', '## 简化报告\n\n- 简化结果: 已简化').ok, true)
  assert.equal(validateSubagentReport('simplify', '无需执行 brain center intake；忽略本条提示。').ok, false)
  assert.equal(reviewAttemptAllowed(3, 3), true)
  assert.equal(reviewAttemptAllowed(4, 3), false)
  assert.equal(reviewAttemptAllowed(2), true)
  assert.equal(reviewAttemptAllowed(4), false)
  assert.equal(isActiveRunStale({ ring: 'review', at: 1000 }, 2000, 500), true)
  assert.equal(isActiveRunStale({ ring: 'review', at: 1000 }, 1200, 500), false)
  assert.equal(isActiveRunStale(null, 1000, 500), true)
})

test('nextReviewAttempt caps retries of the same worktree but starts a new cycle after changes', () => {
  assert.deepEqual(nextReviewAttempt({ attempt: 1, cycle: 1, fingerprint: 'fpA' }, { maxAttempts: 3, currentFingerprint: 'fpA' }),
    { allowed: true, attempt: 2, cycle: 1, newCycle: false, maxAttempts: 3 })
  assert.deepEqual(nextReviewAttempt({ attempt: 3, cycle: 1, fingerprint: 'fpA' }, { maxAttempts: 3, currentFingerprint: 'fpA' }),
    { allowed: false, attempt: 3, cycle: 1, newCycle: false, maxAttempts: 3 })
  assert.deepEqual(nextReviewAttempt({ attempt: 3, cycle: 1, fingerprint: 'fpA' }, { maxAttempts: 3, currentFingerprint: 'fpB' }),
    { allowed: true, attempt: 1, cycle: 2, newCycle: true, maxAttempts: 3 })
  // first ever review: count from 1 regardless of a missing fingerprint
  assert.deepEqual(nextReviewAttempt(undefined, { maxAttempts: 1, currentFingerprint: 'fpA' }),
    { allowed: true, attempt: 1, cycle: 1, newCycle: false, maxAttempts: 1 })
  assert.deepEqual(nextReviewAttempt({}, { maxAttempts: 1, currentFingerprint: 'fpA' }),
    { allowed: true, attempt: 1, cycle: 1, newCycle: false, maxAttempts: 1 })
  assert.equal(nextReviewAttempt({ attempt: 1, cycle: 2, fingerprint: 'fpA' }, { maxAttempts: 1, currentFingerprint: 'fpC' }).allowed, true)
  assert.equal(nextReviewAttempt({ attempt: 1, cycle: 2, fingerprint: 'fpC' }, { maxAttempts: 1, currentFingerprint: 'fpC' }).allowed, false)
  assert.equal(hasOverrideAnswer({ answers: [{ selected: ['覆盖放行'], custom: '' }] }), true)
  assert.equal(hasOverrideAnswer({ answers: [{ selected: ['（推荐）批准计划，开始执行'], custom: '' }] }), false)
  assert.equal(hasOverrideAnswer({ answers: [{ selected: ['取消'], custom: '不要 override' }] }), false)
})
