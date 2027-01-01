import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_REPOS, VALUE_LEVELS, applyDriftToOverride, buildDuplicateQuery, clipText, detectFailure, expandHome,
  diffMonitors, evidenceFromExec, extractResultText, markerFileName, matchMonitor, mergeMonitors,
  monitorsFromPackages, monitorsFromSkillsJson, normalizeEvidence, parseIssueBody, parseIssueRef,
  parseSessionLog, redactText, reminderText, driftReminderText, renderInvestigationBrief,
  renderIssueBody, renderIssueTitle, resolveOptions, submissionGate, summarizeArgs, summarizeDrift,
  summarizeEvidenceResult, trimSessionEvidence,
} from '../lib.js'

test('default repo config and value levels', () => {
  assert.deepEqual(VALUE_LEVELS, ['high', 'medium', 'low'])
  assert.match(DEFAULT_REPOS['caleee/skills'].path, /repository\/skills$/)
  assert.match(DEFAULT_REPOS['caleee/dsh-plugins'].path, /repository\/dsh-plugins$/)
})

test('matchMonitor matches skill loads, plugin tools, runtime skills, MCP servers and CLI commands', () => {
  const monitors = [
    { id: 'skill:pipeline', kind: 'skill', name: 'pipeline', repo: 'caleee/skills', match: { skill: 'pipeline' } },
    { id: 'plugin:dsh-pipeline', kind: 'plugin', name: '@caleee/dsh-pipeline', repo: 'caleee/dsh-plugins', match: { tools: ['pipeline'], runtimeSkills: ['pipeline'] } },
    { id: 'skill:http-probe', kind: 'skill', name: 'http-probe', repo: 'caleee/skills', match: { skill: 'http-probe' } },
    { id: 'cli:http-probe', kind: 'cli', name: 'http-probe-cli', repo: 'caleee/skills', match: { commands: ['http-probe '] } },
    { id: 'mcp:playwright', kind: 'mcp', name: 'playwright', repo: 'x/y', match: { mcp: 'playwright' } },
  ]
  assert.equal(matchMonitor(monitors, { name: 'skill', arguments: { name: 'http-probe' } })?.id, 'skill:http-probe')
  // A plugin's runtime skill wins over the same-named skill in the skills repo.
  assert.equal(matchMonitor(monitors, { name: 'skill', arguments: { name: 'pipeline' } })?.id, 'plugin:dsh-pipeline')
  assert.equal(matchMonitor(monitors, { name: 'pipeline', arguments: {} })?.id, 'plugin:dsh-pipeline')
  assert.equal(matchMonitor(monitors, { name: 'mcp__playwright__browser_navigate', arguments: {} })?.id, 'mcp:playwright')
  assert.equal(matchMonitor(monitors, { name: 'bash', arguments: { command: 'http-probe https://example.com' } })?.id, 'cli:http-probe')
  // Tool arguments may arrive as a JSON string, and unrelated tools never match.
  assert.equal(matchMonitor(monitors, { name: 'bash', arguments: '{"command":"ls"}' }), null)
  assert.equal(matchMonitor(monitors, { name: 'read', arguments: {} }), null)
})

test('detectFailure flags error results and failure hints but not benign text', () => {
  assert.equal(detectFailure({ isError: true }).flagged, true)
  assert.equal(detectFailure({ error: { message: 'boom' } }).flagged, true)
  assert.equal(detectFailure({ content: [{ type: 'text', text: 'Traceback (most recent call last):\nValueError: bad' }] }).flagged, true)
  assert.equal(detectFailure({ content: [{ type: 'text', text: 'command not found: foo' }] }).flagged, true)
  assert.equal(detectFailure({ content: [{ type: 'text', text: 'exit code 2' }] }).flagged, true)
  assert.equal(detectFailure({ content: [{ type: 'text', text: 'all good, tests passed' }] }).flagged, false)
  assert.equal(detectFailure({ content: [{ type: 'text', text: 'error handling guide' }] }).flagged, false)
  // 结构化失败码（pipeline 以成功结果返回 {ok:false,error}）：真实失败必须 flagged
  const wrapped = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] })
  const exceeded = detectFailure(wrapped({ ok: false, blocked: true, error: 'REVIEW_MAX_ATTEMPTS_EXCEEDED', reason: 'cap' }))
  assert.equal(exceeded.flagged, true)
  assert.ok(exceeded.signals.includes('structured-error:REVIEW_MAX_ATTEMPTS_EXCEEDED'))
  assert.equal(detectFailure(wrapped({ ok: false, error: 'REVIEW_REPORT_INVALID' })).flagged, true)
  assert.equal(detectFailure('{"ok":false,"error":"REVIEW_RUN_FAILED"}').flagged, true)
  assert.equal(detectFailure({ ok: false, error: 'PIPELINE_GATE_FAILED' }).flagged, true)
  assert.equal(detectFailure(wrapped({ ok: false, error: 'SUBAGENTS_UNAVAILABLE' })).flagged, true)
  // 常规门禁拒绝与成功结果不误报
  assert.equal(detectFailure(wrapped({ ok: false, blocked: true, error: 'PIPELINE_ALIGN_GATE' })).flagged, false)
  assert.equal(detectFailure(wrapped({ ok: false, error: 'PIPELINE_REVIEW_RUN_REQUIRED' })).flagged, false)
  assert.equal(detectFailure(wrapped({ ok: true, stage: 'review' })).flagged, false)
  const okResult = detectFailure({ content: [{ type: 'text', text: 'ok' }] })
  assert.equal(okResult.flagged, false)
  assert.deepEqual(okResult.signals, [])
  assert.match(extractResultText({ content: [{ type: 'text', text: 'hello' }] }), /hello/)
})

test('redactText removes tokens/passwords/Bearer/private keys and clipText bounds length', () => {
  const redacted = redactText('token=abc123 password: "p@ss" Bearer abc.def.ghi ghp_testtoken1234567890')
  assert.match(redacted, /token=\[REDACTED\]/)
  assert.match(redacted, /password: \[REDACTED\]/)
  assert.match(redacted, /Bearer \[REDACTED\]/)
  assert.doesNotMatch(redacted, /abc123|p@ss|abc\.def\.ghi/)
  const pem = '-----BEGIN TEST PRIVATE KEY-----\nFAKE_PEM_BODY\n-----END TEST PRIVATE KEY-----'
  assert.match(redactText(pem), /^\[REDACTED_PRIVATE_KEY\]$/)
  assert.doesNotMatch(redactText(pem), /FAKE_PEM_BODY/)
  const json = redactText('{"token": "json-token-value", "password": "json-pass-value", "api_key": "json-api-value", "client_secret": "json-client-value"}')
  assert.doesNotMatch(json, /json-token-value|json-pass-value|json-api-value|json-client-value/)
  const env = redactText('access_token=envtokenvalue GITHUB_TOKEN=ghubtokenvalue my_secret=mysecretvalue client_secret=clientsecretvalue')
  assert.doesNotMatch(env, /envtokenvalue|ghubtokenvalue|mysecretvalue|clientsecretvalue/)
  assert.equal(clipText('short', 20), 'short')
  assert.match(clipText('a'.repeat(100), 20), /truncated/)
  assert.ok(clipText('a'.repeat(100), 20).length < 100)
})

test('summarizeArgs keeps key fields and redacts secrets', () => {
  const text = summarizeArgs({ command: 'curl https://x?token=abc123', file_path: '/tmp/a' })
  assert.match(text, /command=curl https:\/\/x\?token=\[REDACTED\]/)
  assert.match(text, /file_path=\/tmp\/a/)
  assert.doesNotMatch(summarizeArgs({ command: 'export TOKEN=syntheticsecret' }), /syntheticsecret/)
  assert.match(summarizeArgs('{"command":"ls"}'), /command=ls/)
})

test('evidenceFromExec captures tool, args, result, failure signals', () => {
  const ev = evidenceFromExec('plugin:dsh-pipeline', { name: 'pipeline', arguments: { action: 'advance' } }, { isError: true, error: { message: 'blocked' } }, 500, { sessionId: 's-1', cwd: '/tmp/proj' })
  assert.equal(ev.monitorId, 'plugin:dsh-pipeline')
  assert.equal(ev.tool, 'pipeline')
  assert.match(ev.args, /action=advance/)
  assert.equal(ev.flagged, true)
  assert.ok(ev.signals.includes('isError'))
  assert.equal(ev.sessionId, 's-1')
  assert.equal(ev.cwd, '/tmp/proj')
})

test('normalizeEvidence merges agent input with captured evidence and bounds it', () => {
  const captured = [{ at: 't', tool: 'pipeline', args: 'a', result: 'Error: boom', flagged: true, signals: ['isError'] }]
  const ev = normalizeEvidence('manual note token=abc123', captured, 200)
  assert.equal(ev.length, 2)
  assert.match(ev[0].result, /manual note token=\[REDACTED\]/)
  assert.equal(ev[1].tool, 'pipeline')
  const objectEvidence = normalizeEvidence([{ tool: 'bash', command: 'export GITHUB_TOKEN=objsecret', info: { password: 'nestedsecret' } }], [], 500)
  assert.doesNotMatch(JSON.stringify(objectEvidence), /objsecret|nestedsecret/)
  const many = normalizeEvidence(Array.from({ length: 20 }, (_, i) => `note ${i}`), [], 50)
  assert.ok(many.length <= 10)
})

test('mergeMonitors applies removals, override additions and config overrides by id', () => {
  const base = [
    { id: 'skill:a', match: { skill: 'a' } },
    { id: 'plugin:p', match: { tools: ['pipeline'] } },
  ]
  const override = { added: [{ id: 'skill:b', match: { skill: 'b' } }], removed: ['skill:a'] }
  const config = [{ id: 'skill:c', match: { skill: 'c' } }]
  assert.deepEqual(mergeMonitors(base, override, config).map((m) => m.id), ['plugin:p', 'skill:b', 'skill:c'])
})

test('applyDriftToOverride records confirmed additions and removals', () => {
  const next = applyDriftToOverride(
    { added: [{ id: 'skill:old' }], removed: ['skill:gone'] },
    { added: [{ id: 'skill:old' }, { id: 'skill:new' }], removed: [{ id: 'plugin:p' }] },
  )
  assert.deepEqual(next.added.map((m) => m.id), ['skill:old', 'skill:new'])
  assert.deepEqual(next.removed, ['skill:gone', 'plugin:p'])
})

test('diffMonitors reports added and removed entries only for scanned repos', () => {
  const discovered = [{ id: 'skill:a', repo: 'r1' }, { id: 'skill:b', repo: 'r1' }]
  const drift = diffMonitors([{ id: 'skill:a', repo: 'r1' }, { id: 'skill:c', repo: 'r1' }, { id: 'cli:foo', kind: 'cli', repo: 'r1' }, { id: 'plugin:p', repo: 'r2' }], discovered, ['r1'])
  assert.deepEqual(drift.added.map((m) => m.id), ['skill:b'])
  assert.deepEqual(drift.removed.map((m) => m.id), ['skill:c'])
})

test('discovery sources parse skills.json and dsh-plugins packages', () => {
  const skills = monitorsFromSkillsJson('caleee/skills', JSON.stringify({ skills: [{ name: 'http-probe', version: '0.1.1', path: 'http-probe/' }] }))
  assert.deepEqual(skills, [{ id: 'skill:http-probe', kind: 'skill', name: 'http-probe', repo: 'caleee/skills', match: { skill: 'http-probe' }, path: 'http-probe/', version: '0.1.1' }])
  assert.equal(monitorsFromSkillsJson('caleee/skills', 'not json'), null)
  const pkgs = monitorsFromPackages('caleee/dsh-plugins', [
    { dir: 'dsh-pipeline', pkg: { name: '@caleee/dsh-pipeline', version: '0.2.2', dsh: { bundle: { patch: './cordis.patch.yml' } } } },
    { dir: 'not-plugin', pkg: { name: 'x', version: '1.0.0' } },
  ])
  assert.deepEqual(pkgs, [{ id: 'plugin:dsh-pipeline', kind: 'plugin', name: '@caleee/dsh-pipeline', repo: 'caleee/dsh-plugins', match: {}, version: '0.2.2' }])
})

test('submissionGate: high/medium auto-create, low requires confirmation, duplicates block auto-create', () => {
  assert.equal(submissionGate({ value: 'high', confirmed: false, duplicateCount: 0 }).allowed, true)
  assert.equal(submissionGate({ value: 'medium', confirmed: false, duplicateCount: 0 }).allowed, true)
  assert.equal(submissionGate({ value: 'low', confirmed: false, duplicateCount: 0 }).allowed, false)
  assert.equal(submissionGate({ value: 'low', confirmed: false, duplicateCount: 0 }).reason, 'needs_user_confirmation')
  assert.equal(submissionGate({ value: 'low', confirmed: true, duplicateCount: 0 }).allowed, true)
  assert.equal(submissionGate({ value: 'high', confirmed: false, duplicateCount: 2 }).reason, 'possible_duplicates')
  assert.equal(submissionGate({ value: 'high', confirmed: true, duplicateCount: 2 }).allowed, true)
  assert.equal(submissionGate({ value: 'bogus' }).reason, 'invalid_value')
  assert.equal(submissionGate({ value: 'high', confirmed: false, duplicateCount: 0, evidenceCount: 0 }).reason, 'insufficient_evidence')
  assert.equal(submissionGate({ value: 'high', confirmed: true, duplicateCount: 0, evidenceCount: 0 }).allowed, true)
  assert.equal(submissionGate({ value: 'medium', confirmed: false, duplicateCount: 0, evidenceCount: 0 }).allowed, true)
})

test('issue title/body render and parse round-trip, duplicate query and issue ref parsing', () => {
  const monitor = { id: 'plugin:dsh-pipeline', kind: 'plugin', name: '@caleee/dsh-pipeline', repo: 'caleee/dsh-plugins' }
  const meta = { session: 's-1', project: '/tmp/proj', createdAt: '2026-12-31T00:00:00.000Z', valueReason: 'reproducible failure' }
  const evidence = [{ at: '2026-12-31T00:00:00.000Z', tool: 'pipeline', args: 'action=advance', result: 'Error: boom', flagged: true, signals: ['isError'] }]
  const body = renderIssueBody({ monitor, meta, summary: 'pipeline advance fails', impact: 'blocks work', suggestion: 'fix it', evidence, value: 'high', valueReason: 'reproducible failure' })
  const parsed = parseIssueBody(body)
  assert.deepEqual(parsed.meta, { version: 1, monitor: 'plugin:dsh-pipeline', repo: 'caleee/dsh-plugins', kind: 'plugin', value: 'high', ...meta })
  assert.deepEqual(parsed.evidence, evidence)
  assert.deepEqual(parsed.sections, { summary: 'pipeline advance fails', impact: 'blocks work', suggestion: 'fix it' })
  assert.match(body, /## 问题描述/)
  assert.match(body, /## 原始证据/)
  assert.match(body, /## 来源/)
  assert.equal(renderIssueTitle(monitor, 'advance fails'), '[feedback:plugin:dsh-pipeline] advance fails')
  assert.match(buildDuplicateQuery(monitor, 'advance fails'), /dsh-pipeline/)
  assert.deepEqual(parseIssueRef('https://github.com/caleee/skills/issues/12'), { repo: 'caleee/skills', number: 12 })
  assert.deepEqual(parseIssueRef('caleee/dsh-plugins#7'), { repo: 'caleee/dsh-plugins', number: 7 })
  assert.deepEqual(parseIssueRef('5', 'caleee/skills'), { repo: 'caleee/skills', number: 5 })
  assert.equal(parseIssueRef('nope'), null)
})

test('parseSessionLog extracts matched tool calls with results and failure flags', () => {
  const lines = [
    JSON.stringify({ type: 'tool/call', seq: 1, time: 1000, data: { callId: 'c1', name: 'skill', arguments: '{"name":"http-probe"}' } }),
    JSON.stringify({ type: 'tool/result', seq: 2, time: 1001, data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'Error: boom' }] } } }),
    JSON.stringify({ type: 'tool/call', seq: 3, time: 1002, data: { callId: 'c2', name: 'bash', arguments: '{"command":"ls"}' } }),
    JSON.stringify({ type: 'tool/result', seq: 4, time: 1003, data: { message: { toolCallId: 'c2', content: [{ type: 'text', text: 'x' }] } } }),
  ].join('\n')
  const { entries, total } = parseSessionLog(lines, { monitor: { match: { skill: 'http-probe' } }, limit: 10, maxBytes: 500 })
  assert.equal(total, 1)
  assert.equal(entries[0].tool, 'skill')
  assert.match(entries[0].args, /http-probe/)
  assert.match(entries[0].result, /Error: boom/)
  assert.equal(entries[0].flagged, true)
  assert.deepEqual(parseSessionLog(lines, { monitor: null, limit: 10 }), { entries: [], total: 0 })
})

test('renderInvestigationBrief includes re-validation checklist, evidence and session excerpts', () => {
  const monitor = { id: 'plugin:dsh-pipeline', kind: 'plugin', name: '@caleee/dsh-pipeline', repo: 'caleee/dsh-plugins' }
  const brief = renderInvestigationBrief({
    issue: { number: 7, title: 'advance fails', url: 'https://github.com/caleee/dsh-plugins/issues/7', state: 'OPEN', labels: [], author: 'caleee', createdAt: '2026-12-31T00:00:00Z', repo: 'caleee/dsh-plugins' },
    parsed: { meta: { monitor: 'plugin:dsh-pipeline', value: 'high', session: 's-1' }, evidence: [{ tool: 'pipeline', at: '2026-12-31T00:00:00Z', args: 'action=advance', result: 'EVIDENCE_MARKER', flagged: true }] },
    monitor,
    repoPath: '/Users/cale/repo/dsh-plugins',
    sessionInfo: { found: true, entries: [{ at: 1000, tool: 'pipeline', args: 'action=advance', result: 'Error: boom', flagged: true }] },
    sessionId: 's-1',
  })
  assert.match(brief, /二次确认/)
  assert.match(brief, /仍可复现/)
  assert.match(brief, /Error: boom/)
  assert.match(brief, /feedback_update/)
  assert.match(brief, /EVIDENCE_MARKER/)
  const missing = renderInvestigationBrief({
    issue: { number: 8, title: 'x', url: 'u', state: 'OPEN', labels: [], author: 'a', createdAt: 'c', repo: 'caleee/skills' },
    parsed: { meta: null, evidence: [] }, monitor: null, repoPath: null,
    sessionInfo: { found: false, entries: [], reason: 'no session id' }, sessionId: null,
  })
  assert.match(missing, /无法从 issue 解析元数据|未找到/)
  const rich = renderInvestigationBrief({
    issue: {
      number: 9, title: 'rich', url: 'u', state: 'OPEN', labels: [], author: 'a', createdAt: 'c', repo: 'caleee/dsh-plugins',
      comments: [{ author: { login: 'reviewer1' }, createdAt: '2027-01-01T00:00:00Z', body: 'COMMENT_MARKER1' }],
    },
    parsed: { meta: { monitor: 'plugin:dsh-pipeline', value: 'high', session: 's-1' }, evidence: [], sections: { summary: 'PROBLEM_DESCRIPTION_MARKER', impact: 'IMPACT_MARKER', suggestion: 'SUGGESTION_MARKER' } },
    monitor: { id: 'plugin:dsh-pipeline', kind: 'plugin', name: '@caleee/dsh-pipeline', repo: 'caleee/dsh-plugins' },
    repoPath: '/repo/dsh-plugins', target: { version: '0.2.2', commit: 'abc1234' },
    sessionInfo: { found: false, entries: [], reason: 'no log' }, sessionId: 's-1',
  })
  assert.match(rich, /PROBLEM_DESCRIPTION_MARKER/)
  assert.match(rich, /IMPACT_MARKER/)
  assert.match(rich, /SUGGESTION_MARKER/)
  assert.match(rich, /COMMENT_MARKER1/)
  assert.match(rich, /版本 0\.2\.2/)
  assert.match(rich, /commit abc1234/)
})

test('reminder texts and safe marker names', () => {
  const text = reminderText([{ monitorId: 'plugin:dsh-pipeline', name: '@caleee/dsh-pipeline', tool: 'pipeline', signals: ['isError'] }])
  assert.match(text, /^\[dsh-feedback\]/)
  assert.match(text, /feedback_submit/)
  assert.match(text, /high\/medium/)
  assert.match(driftReminderText({ added: [{ id: 'skill:new-skill', name: 'new-skill', repo: 'caleee/skills' }], removed: [] }), /feedback_sync/)
  assert.equal(markerFileName('session-abc'), 'session-abc')
  assert.equal(markerFileName('../x'), encodeURIComponent('../x').replace(/\./g, '%2E'))
  assert.equal(markerFileName(''), null)
})

test('config helpers: expandHome, resolveOptions and summarizeDrift', () => {
  assert.equal(expandHome('~/x', '/home/u'), '/home/u/x')
  assert.equal(expandHome('/abs', '/home/u'), '/abs')
  const opts = resolveOptions({ cacheDir: '/tmp/c', stateDir: '/tmp/s', ghBin: 'ghx' }, { home: '/home/u', env: {} })
  assert.equal(opts.markDir, '/tmp/c/dsh-feedback')
  assert.equal(opts.stateDir, '/tmp/s')
  assert.equal(opts.ghBin, 'ghx')
  assert.equal(opts.maxEvidenceBytes, 2048)
  assert.deepEqual(summarizeDrift({ added: [{ id: 'a', name: 'A', repo: 'r' }], removed: [] }), { added: [{ id: 'a', name: 'A', repo: 'r' }], removed: [] })
})

test('summarizeEvidenceResult compacts large JSON results and keeps small ones intact', () => {
  const big = JSON.stringify({ ok: true, monitors: Array.from({ length: 19 }, (_, i) => ({ id: `skill:s${i}`, name: `s${i}` })), drift: { added: [], removed: [] }, notes: [] })
  const summary = summarizeEvidenceResult(big, 2048)
  assert.ok(summary.length < 200, `expected compact summary, got ${summary.length}`)
  assert.match(summary, /"ok":true/)
  assert.match(summary, /"monitors":"\[19 items\]"/)
  assert.equal(summarizeEvidenceResult('{"ok":true}', 2048), '{"ok":true}')
  const long = summarizeEvidenceResult('x'.repeat(5000), 100)
  assert.match(long, /truncated/)
  assert.doesNotMatch(long, /x{200}/)
  const secret = summarizeEvidenceResult(JSON.stringify({ ok: false, token: 'plain-secret-value', detail: 'y'.repeat(600) }), 2048)
  assert.doesNotMatch(secret, /plain-secret-value/)
})

test('trimSessionEvidence enforces per-monitor and session caps and evicts oldest', () => {
  const mk = (prefix, minute, count) => Array.from({ length: count }, (_, i) => ({ at: `2027-01-01T00:${String(minute).padStart(2, '0')}:${String(i).padStart(2, '0')}Z`, tool: prefix }))
  const hits = new Map([
    ['a', { evidence: mk('a', 0, 12) }],
    ['b', { evidence: mk('b', 1, 10) }],
    ['c', { evidence: mk('c', 2, 10) }],
    ['d', { evidence: mk('d', 3, 10) }],
  ])
  const total = trimSessionEvidence(hits)
  assert.equal(total, 30)
  assert.equal(hits.get('a').evidence.length, 0)
  assert.deepEqual(['b', 'c', 'd'].map((k) => hits.get(k).evidence.length), [10, 10, 10])
  assert.equal(hits.get('b').evidence[0].at, '2027-01-01T00:01:00Z')
  const single = new Map([['x', { evidence: mk('x', 0, 15) }]])
  assert.equal(trimSessionEvidence(single), 10)
  assert.equal(single.get('x').evidence.length, 10)
  assert.equal(single.get('x').evidence[0].at, '2027-01-01T00:00:05Z')
  assert.deepEqual(trimSessionEvidence(new Map()), 0)
})
