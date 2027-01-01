import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { apply, name } from '../index.js'

// Derive the fixture from the packaged baseline so maintaining monitors.json does not
// break these tests.
const BASELINE = JSON.parse(readFileSync(new URL('../monitors.json', import.meta.url), 'utf8'))
const ALL_SKILLS = BASELINE.monitors.filter((m) => m.kind === 'skill').map((m) => m.name)
const ALL_PLUGINS = BASELINE.monitors.filter((m) => m.kind === 'plugin').map((m) => m.id.replace(/^plugin:/, ''))

function writeSkillSource(h, { extra = [], drop = [] } = {}) {
  const names = [...ALL_SKILLS.filter((n) => !drop.includes(n)), ...extra]
  writeFileSync(join(h.skillsRepo, 'skills.json'), JSON.stringify({ skills: names.map((n) => ({ name: n, version: '0.0.1', path: `${n}/` })) }))
}

function writePluginSource(h, { extra = [], drop = [] } = {}) {
  const dirs = [...ALL_PLUGINS.filter((d) => !drop.includes(d)), ...extra]
  for (const dir of dirs) {
    const pkgDir = join(h.pluginsRepo, 'packages', dir)
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({
      name: `@caleee/${dir}`, version: '0.0.1', dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
  }
}

function writeSources(h, options = {}) {
  writeSkillSource(h, options.skills ?? {})
  writePluginSource(h, options.plugins ?? {})
}

function createHarness({ config = {}, gh = null, sessionId = 'session-feedback-1', pathOnlyRepos = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-feedback-'))
  const cacheDir = join(root, 'cache')
  const stateDir = join(root, 'state')
  const sessionRoot = join(root, 'sessions')
  const skillsRepo = join(root, 'skills')
  const pluginsRepo = join(root, 'plugins')
  mkdirSync(skillsRepo, { recursive: true })
  mkdirSync(pluginsRepo, { recursive: true })
  const warnings = []
  const steered = []
  const handlers = new Map()
  const tools = new Map()
  const skills = []
  const ghCalls = []
  const ghRunner = (args) => {
    ghCalls.push(args)
    return gh ? gh(args) : { ok: false, error: 'unexpected gh call' }
  }
  const ctx = {
    logger: { warn: (line) => warnings.push(String(line)) },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    inject(deps, cb) { return cb(ctx) },
    effect(fn) { return fn() },
    tools: { register(def) { tools.set(def.name, def); return () => {} } },
    skills: { register(def) { skills.push(def); return () => {} } },
  }
  apply(ctx, {
    cacheDir,
    stateDir,
    sessionRoot,
    repos: pathOnlyRepos
      ? { 'caleee/skills': { path: skillsRepo }, 'caleee/dsh-plugins': { path: pluginsRepo, source: 'packages' } }
      : {
          'caleee/skills': { path: skillsRepo, source: 'skills.json' },
          'caleee/dsh-plugins': { path: pluginsRepo, source: 'packages' },
        },
    ghRunner,
    ...config,
  })
  const session = { id: sessionId, header: { cwd: '/tmp/project-x' } }
  const agent = {
    session,
    failSteer: false,
    steer(message) {
      if (agent.failSteer) throw new Error('steer boom')
      steered.push(message)
    },
  }
  const emitTool = async (toolName, args, result) => {
    for (const fn of handlers.get('tools/result') ?? []) await fn({ name: toolName, arguments: args, agent }, result)
  }
  const stop = async () => {
    for (const fn of handlers.get('agent/turn-stopping') ?? []) await fn({ agent })
  }
  const callTool = async (toolName, args = {}) => {
    const def = tools.get(toolName)
    assert.ok(def, `tool ${toolName} not registered`)
    return JSON.parse(await def.execute(args, { agent }))
  }
  return {
    root, cacheDir, stateDir, sessionRoot, skillsRepo, pluginsRepo, warnings, steered, handlers, tools, skills,
    ghCalls, session, agent, emitTool, stop, callTool,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function textOf(message) {
  return (message?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
}

function writeSessionFixture(h, sessionId, events) {
  // Real DSH layout: the session directory name equals the session header id
  // (plain UUID on current DSH, `session-<uuid>` on legacy sessions).
  const dir = join(h.sessionRoot, '--Users-cale-project--', sessionId)
  mkdirSync(dir, { recursive: true })
  const text = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(text, 'utf8')))
}

test('registers five tools, the embedded runtime skill and both hook listeners', (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  assert.equal(name, 'dsh-feedback')
  assert.deepEqual([...h.tools.keys()].sort(), ['feedback_list', 'feedback_start', 'feedback_submit', 'feedback_sync', 'feedback_update'])
  assert.equal(h.skills.length, 1)
  assert.equal(h.skills[0].name, 'dsh-feedback')
  assert.equal(h.skills[0].source, 'runtime')
  assert.equal(h.skills[0].invocation.modelInvocable, true)
  assert.equal(h.handlers.has('tools/result'), true)
  assert.equal(h.handlers.has('agent/turn-stopping'), true)
  assert.equal(h.warnings.length, 0)
})

test('a flagged monitored skill use steers one reminder per session and creates a marker', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  await h.emitTool('skill', { name: 'http-probe' }, { content: [{ type: 'text', text: 'Error: connection refused' }] })
  await h.stop()
  assert.equal(h.steered.length, 1)
  const text = textOf(h.steered[0])
  assert.match(text, /^\[dsh-feedback\]/)
  assert.match(text, /skill:http-probe/)
  assert.equal(h.steered[0].source?.kind, 'dsh-feedback')
  assert.equal(existsSync(join(h.cacheDir, 'dsh-feedback', 'session-feedback-1')), true)
  await h.stop()
  assert.equal(h.steered.length, 1)
  assert.equal(h.warnings.length, 0)
})

test('unmonitored tools and unflagged monitored uses never remind', async (t) => {
  const quiet = createHarness({ sessionId: 'session-other' })
  t.after(quiet.cleanup)
  await quiet.emitTool('read', { file_path: '/x' }, { isError: true })
  await quiet.stop()
  assert.equal(quiet.steered.length, 0)

  const ok = createHarness({ sessionId: 'session-ok' })
  t.after(ok.cleanup)
  await ok.emitTool('skill', { name: 'http-probe' }, { content: [{ type: 'text', text: '200 OK' }] })
  await ok.stop()
  assert.equal(ok.steered.length, 0)
})

test('plugin runtime skill attribution wins over same-named skills entry', async (t) => {
  const h = createHarness({ sessionId: 'session-rt' })
  t.after(h.cleanup)
  await h.emitTool('skill', { name: 'pipeline' }, { isError: true, error: { message: 'boom' } })
  await h.stop()
  assert.equal(h.steered.length, 1)
  assert.match(textOf(h.steered[0]), /plugin:dsh-pipeline/)
})

test('steer failure rolls back the marker so the reminder can be retried', async (t) => {
  const h = createHarness({ sessionId: 'session-retry' })
  t.after(h.cleanup)
  await h.emitTool('skill', { name: 'http-probe' }, { content: [{ type: 'text', text: 'Error: x' }] })
  h.agent.failSteer = true
  await h.stop()
  assert.equal(h.steered.length, 0)
  assert.equal(existsSync(join(h.cacheDir, 'dsh-feedback', 'session-retry')), false)
  h.agent.failSteer = false
  await h.stop()
  assert.equal(h.steered.length, 1)
})

test('feedback_list returns baseline monitors plus drift computed from declaration sources', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  writeSources(h, { skills: { extra: ['new-skill'] } })
  const out = await h.callTool('feedback_list', {})
  assert.equal(out.ok, true)
  assert.ok(out.monitors.some((m) => m.id === 'skill:http-probe'))
  assert.ok(out.monitors.some((m) => m.id === 'plugin:dsh-pipeline'))
  assert.ok(out.monitors.some((m) => m.id === 'plugin:dsh-feedback'))
  assert.deepEqual(out.drift.added.map((m) => m.id), ['skill:new-skill'])
  assert.deepEqual(out.drift.removed, [])
})

test('feedback_submit auto-creates high/medium issues and attaches captured evidence', async (t) => {
  const gh = (args) => {
    if (args[0] === 'issue' && args[1] === 'list') return { ok: true, stdout: '[]' }
    if (args[0] === 'issue' && args[1] === 'create') return { ok: true, stdout: 'https://github.com/caleee/dsh-plugins/issues/123\n' }
    return { ok: false, error: 'unexpected' }
  }
  const h = createHarness({ gh })
  t.after(h.cleanup)
  await h.emitTool('pipeline', { action: 'advance' }, { isError: true, error: { message: 'boom captured' } })
  const out = await h.callTool('feedback_submit', {
    monitor: 'plugin:dsh-pipeline', title: 'advance fails', summary: 'pipeline advance fails on blocked plan', value: 'high', valueReason: 'reproducible failure', evidence: 'manual note token=abc123',
  })
  assert.equal(out.ok, true)
  assert.equal(out.created, true)
  assert.equal(out.number, 123)
  assert.match(out.url, /issues\/123$/)
  const create = h.ghCalls.find((args) => args[0] === 'issue' && args[1] === 'create')
  assert.ok(create)
  assert.ok(create.includes('--repo'))
  assert.equal(create[create.indexOf('--repo') + 1], 'caleee/dsh-plugins')
  const title = create[create.indexOf('--title') + 1]
  assert.equal(title, '[feedback:plugin:dsh-pipeline] advance fails')
  const body = create[create.indexOf('--body') + 1]
  assert.match(body, /<!-- dsh-feedback:meta/)
  assert.match(body, /boom captured/)
  assert.match(body, /token=\[REDACTED\]/)
  assert.doesNotMatch(body, /token=abc123/)
  assert.match(body, /"sessionId": "session-feedback-1"/)
  assert.match(body, /"cwd": "\/tmp\/project-x"/)
})

test('feedback_submit gates low-value and duplicate submissions behind confirmation', async (t) => {
  let listResult = '[]'
  const gh = (args) => {
    if (args[0] === 'issue' && args[1] === 'list') return { ok: true, stdout: listResult }
    if (args[0] === 'issue' && args[1] === 'create') return { ok: true, stdout: 'https://github.com/caleee/skills/issues/9\n' }
    return { ok: false, error: 'unexpected' }
  }
  const h = createHarness({ gh })
  t.after(h.cleanup)
  const low = await h.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'maybe slow', summary: 'slow on big responses', value: 'low' })
  assert.equal(low.ok, false)
  assert.equal(low.reason, 'needs_user_confirmation')
  assert.ok(low.title && low.body)
  assert.equal(h.ghCalls.some((args) => args[1] === 'create'), false)

  const confirmed = await h.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'maybe slow', summary: 'slow on big responses', value: 'low', confirmed: true })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.created, true)

  listResult = JSON.stringify([{ number: 3, title: 'advance fails', url: 'https://github.com/caleee/dsh-plugins/issues/3' }])
  const dup = await h.callTool('feedback_submit', { monitor: 'plugin:dsh-pipeline', title: 'advance fails', summary: 'same bug', value: 'high' })
  assert.equal(dup.ok, false)
  assert.equal(dup.reason, 'possible_duplicates')
  assert.equal(dup.duplicates.length, 1)
  const createsBeforeDryRun = h.ghCalls.filter((args) => args[0] === 'issue' && args[1] === 'create').length
  const dry = await h.callTool('feedback_submit', { monitor: 'plugin:dsh-pipeline', title: 'advance fails', summary: 'same bug', value: 'high', dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.duplicates.length, 1)
  assert.equal(dry.gate.allowed, false)
  assert.equal(dry.gate.reason, 'possible_duplicates')
  assert.equal(h.ghCalls.filter((args) => args[0] === 'issue' && args[1] === 'create').length, createsBeforeDryRun)

  const unknown = await h.callTool('feedback_submit', { monitor: 'nope', title: 'x', summary: 'y', value: 'high' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error, 'unknown_monitor')
})

test('feedback_submit blocks creation when the duplicate check fails (fail-closed)', async (t) => {
  const gh = (args) => {
    if (args[0] === 'issue' && args[1] === 'list') return { ok: false, error: 'gh: network down' }
    if (args[0] === 'issue' && args[1] === 'create') return { ok: true, stdout: 'https://github.com/caleee/skills/issues/1\n' }
    return { ok: false, error: 'unexpected' }
  }
  const h = createHarness({ gh })
  t.after(h.cleanup)
  const out = await h.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'x', summary: 'y', value: 'high' })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'duplicate_check_failed')
  assert.equal(h.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'create'), false)
  assert.ok(h.warnings.some((w) => /duplicate check failed/.test(w)))

  const badJson = createHarness({ gh: (args) => (args[0] === 'issue' && args[1] === 'list' ? { ok: true, stdout: 'not-json' } : { ok: false, error: 'unexpected' }) })
  t.after(badJson.cleanup)
  const badOut = await badJson.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'x', summary: 'y', value: 'high' })
  assert.equal(badOut.ok, false)
  assert.equal(badOut.reason, 'duplicate_check_failed')
  assert.equal(badJson.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'create'), false)
})

test('feedback_start returns an investigation brief with issue evidence and session-log excerpts, and claims', async (t) => {
  const issueBody = [
    '<!-- dsh-feedback:meta',
    JSON.stringify({ version: 1, monitor: 'skill:http-probe', repo: 'caleee/skills', kind: 'skill', value: 'high', session: 's-1', valueReason: 'reproducible failure' }),
    '-->',
    '',
    '## 问题描述',
    'PROBLEM_DESCRIPTION_MARKER http-probe times out on example.com',
    '',
    '## 影响',
    'IMPACT_MARKER blocks checks',
    '',
    '## 建议',
    'SUGGESTION_MARKER handle timeout',
    '',
    '## 原始证据（已脱敏/截断）',
    '```json',
    JSON.stringify([{ at: '2026-12-31T00:00:00Z', tool: 'http-probe', args: 'name=http-probe', result: 'EVIDENCE_RESULT_MARKER', flagged: true, signals: ['error-line'] }]),
    '```',
  ].join('\n')
  const gh = (args) => {
    if (args[0] === 'issue' && args[1] === 'view') {
      return { ok: true, stdout: JSON.stringify({
        number: 12, title: 'http-probe times out', body: issueBody, url: 'https://github.com/caleee/skills/issues/12', state: 'OPEN',
        labels: [{ name: 'feedback' }], author: { login: 'caleee' }, createdAt: '2026-12-31T00:00:00Z',
        comments: [{ author: { login: 'reviewer1' }, createdAt: '2027-01-01T00:00:00Z', body: 'COMMENT_MARKER1' }],
      }) }
    }
    if (args[0] === 'issue' && args[1] === 'edit') return { ok: true, stdout: 'ok' }
    return { ok: false, error: 'unexpected' }
  }
  const h = createHarness({ gh })
  t.after(h.cleanup)
  writeSources(h)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: h.skillsRepo })
  execFileSync('git', ['-C', h.skillsRepo, 'config', 'user.name', 'Feedback Test'])
  execFileSync('git', ['-C', h.skillsRepo, 'config', 'user.email', 'feedback-test@example.invalid'])
  execFileSync('git', ['-C', h.skillsRepo, 'add', '--', 'skills.json'])
  execFileSync('git', ['-C', h.skillsRepo, 'commit', '-q', '-m', 'chore: fixture'])
  writeSessionFixture(h, 's-1', [
    { type: 'tool/call', seq: 1, time: 1000, data: { callId: 'c1', name: 'skill', arguments: '{"name":"http-probe"}' } },
    { type: 'tool/result', seq: 2, time: 1001, data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'Error: boom-xyz' }] } } },
  ])
  const out = await h.callTool('feedback_start', { issue: 'caleee/skills#12', claim: true })
  assert.equal(out.ok, true)
  assert.match(out.brief, /二次确认/)
  assert.match(out.brief, /仍可复现/)
  assert.match(out.brief, /Error: boom-xyz/)
  assert.match(out.brief, /本机会话日志摘录/)
  assert.match(out.brief, /feedback_update/)
  assert.match(out.brief, /PROBLEM_DESCRIPTION_MARKER/)
  assert.match(out.brief, /IMPACT_MARKER/)
  assert.match(out.brief, /SUGGESTION_MARKER/)
  assert.match(out.brief, /COMMENT_MARKER1/)
  assert.equal(out.parsed.evidenceCount, 1)
  assert.match(out.brief, /EVIDENCE_RESULT_MARKER/)
  assert.match(out.brief, /版本 0\.0\.1/)
  assert.match(out.brief, /commit [0-9a-f]{7,}/)
  assert.ok(h.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'edit' && args.includes('--add-assignee') && args.includes('@me')))
  assert.equal(h.warnings.length, 0)
})

test('feedback_start reads legacy session-<uuid> directory layout and ignores unknown monitors', async (t) => {
  const gh = (args) => {
    if (args[0] === 'issue' && args[1] === 'view') {
      return { ok: true, stdout: JSON.stringify({
        number: 13, title: 'legacy layout',
        body: ['<!-- dsh-feedback:meta', JSON.stringify({ version: 1, monitor: 'skill:http-probe', repo: 'caleee/skills', kind: 'skill', value: 'high', session: 'session-legacy-1' }), '-->', '', '## 问题描述', 'legacy session'].join('\n'),
        url: 'https://github.com/caleee/skills/issues/13', state: 'OPEN', labels: [], author: { login: 'caleee' }, createdAt: '2026-12-31T00:00:00Z', comments: [],
      }) }
    }
    if (args[0] === 'issue' && args[1] === 'edit') return { ok: false, error: 'claim denied' }
    return { ok: false, error: 'unexpected' }
  }
  const h = createHarness({ gh })
  t.after(h.cleanup)
  writeSessionFixture(h, 'session-legacy-1', [
    { type: 'tool/call', seq: 1, time: 1000, data: { callId: 'c1', name: 'skill', arguments: '{"name":"http-probe"}' } },
    { type: 'tool/result', seq: 2, time: 1001, data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'Error: legacy-boom' }] } } },
  ])
  const out = await h.callTool('feedback_start', { issue: 'caleee/skills#13', claim: true })
  assert.equal(out.ok, true)
  assert.match(out.brief, /Error: legacy-boom/)
  assert.equal(out.claimed, false)
  assert.match(out.claimError, /claim denied/)

  // A session whose monitor id is not in the effective list must not leak unrelated calls.
  const unknownGh = (args) => {
    if (args[0] === 'issue' && args[1] === 'view') {
      return { ok: true, stdout: JSON.stringify({
        number: 14, title: 'unknown monitor',
        body: ['<!-- dsh-feedback:meta', JSON.stringify({ version: 1, monitor: 'skill:not-listed', repo: 'caleee/skills', kind: 'skill', value: 'high', session: 's-leak' }), '-->', '', '## 问题描述', 'unknown'].join('\n'),
        url: 'https://github.com/caleee/skills/issues/14', state: 'OPEN', labels: [], author: { login: 'caleee' }, createdAt: '2026-12-31T00:00:00Z', comments: [],
      }) }
    }
    return { ok: false, error: 'unexpected' }
  }
  const h2 = createHarness({ gh: unknownGh, sessionId: 'session-leak' })
  t.after(h2.cleanup)
  writeSessionFixture(h2, 's-leak', [
    { type: 'tool/call', seq: 1, time: 1000, data: { callId: 'c1', name: 'bash', arguments: '{"command":"echo Error: no-leak"}' } },
    { type: 'tool/result', seq: 2, time: 1001, data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'Error: no-leak' }] } } },
  ])
  const unknown = await h2.callTool('feedback_start', { issue: 'caleee/skills#14' })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.session.found, false)
  assert.match(unknown.session.reason, /monitor/)
  assert.doesNotMatch(unknown.brief, /no-leak/)
})

test('when the marker cannot be written the reminder still steers once', async (t) => {
  const blockerRoot = mkdtempSync(join(tmpdir(), 'dsh-feedback-blocker-'))
  t.after(() => rmSync(blockerRoot, { recursive: true, force: true }))
  const blocker = join(blockerRoot, 'not-a-dir')
  writeFileSync(blocker, 'x')
  const h = createHarness({ sessionId: 'session-marker-fail', config: { cacheDir: blocker } })
  t.after(h.cleanup)
  await h.emitTool('skill', { name: 'http-probe' }, { isError: true })
  await h.stop()
  assert.equal(h.steered.length, 1)
  assert.ok(h.warnings.some((w) => /marker write failed/.test(w)))
})

test('feedback_update comments, closes and reopens through gh', async (t) => {
  const gh = (args) => ({ ok: true, stdout: 'ok' })
  const h = createHarness({ gh })
  t.after(h.cleanup)
  const out = await h.callTool('feedback_update', { issue: 'https://github.com/caleee/dsh-plugins/issues/7', comment: 'verified: still reproduces', close: true })
  assert.equal(out.ok, true)
  assert.ok(h.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'comment' && args.includes('verified: still reproduces')))
  assert.ok(h.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'close'))
  const reopen = await h.callTool('feedback_update', { issue: 'caleee/dsh-plugins#7', reopen: true, assign: '@me' })
  assert.equal(reopen.ok, true)
  assert.ok(h.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'reopen'))
  assert.ok(h.ghCalls.some((args) => args[0] === 'issue' && args[1] === 'edit' && args.includes('@me')))
})

test('feedback_sync detects drift, requires confirmation to apply, and writes a local override', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  writeSources(h, { skills: { extra: ['new-skill'], drop: ['svc-ops'] } })
  const check = await h.callTool('feedback_sync', { action: 'check' })
  assert.deepEqual(check.drift.added.map((m) => m.id), ['skill:new-skill'])
  assert.deepEqual(check.drift.removed.map((m) => m.id), ['skill:svc-ops'])

  const blocked = await h.callTool('feedback_sync', { action: 'apply' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'needs_confirmation')
  assert.equal(existsSync(join(h.stateDir, 'monitors.local.json')), false)

  const applied = await h.callTool('feedback_sync', { action: 'apply', confirmed: true })
  assert.equal(applied.ok, true)
  const override = JSON.parse(readFileSync(join(h.stateDir, 'monitors.local.json'), 'utf8'))
  assert.deepEqual(override.added.map((m) => m.id), ['skill:new-skill'])
  assert.deepEqual(override.removed, ['skill:svc-ops'])

  const listed = await h.callTool('feedback_list', {})
  assert.ok(listed.monitors.some((m) => m.id === 'skill:new-skill'))
  assert.equal(listed.monitors.some((m) => m.id === 'skill:svc-ops'), false)
  assert.deepEqual(listed.drift.added, [])
  assert.deepEqual(listed.drift.removed, [])
})

test('turn-stopping reminds once when the watchlist drifts from the target repos', async (t) => {
  const h = createHarness({ sessionId: 'session-drift' })
  t.after(h.cleanup)
  writeSources(h, { skills: { extra: ['new-skill'] } })
  await h.stop()
  assert.equal(h.steered.length, 1)
  assert.match(textOf(h.steered[0]), /feedback_sync/)
  assert.match(textOf(h.steered[0]), /skill:new-skill/)
  assert.equal(existsSync(join(h.cacheDir, 'dsh-feedback', 'session-drift.drift')), true)
  await h.stop()
  assert.equal(h.steered.length, 1)
})

test('a corrupt local override is ignored with a warning', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  writeSources(h)
  mkdirSync(h.stateDir, { recursive: true })
  writeFileSync(join(h.stateDir, 'monitors.local.json'), '{bad json')
  const out = await h.callTool('feedback_list', {})
  assert.equal(out.ok, true)
  assert.ok(h.warnings.some((w) => /monitors\.local\.json/.test(w)))
  assert.ok(out.monitors.some((m) => m.id === 'skill:http-probe'))
})

test('session evidence is bounded to 30 entries across monitors', async (t) => {
  const gh = (args) => (args[0] === 'issue' && args[1] === 'list' ? { ok: true, stdout: '[]' } : { ok: false, error: 'unexpected' })
  const h = createHarness({ gh })
  t.after(h.cleanup)
  const skillNames = ['http-probe', 'commit-message', 'agent-doctor', 'llm-wiki']
  for (const name of skillNames) {
    for (let i = 0; i < 12; i += 1) await h.emitTool('skill', { name }, { isError: true })
  }
  let total = 0
  for (const name of skillNames) {
    const out = await h.callTool('feedback_submit', { monitor: `skill:${name}`, title: 'x', summary: 'y', value: 'high', dryRun: true })
    total += out.evidence.length
  }
  assert.ok(total > 0)
  assert.ok(total <= 30, `expected <= 30, got ${total}`)
})

test('a corrupt package.json is reported in notes and never misreported as removed', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  writeSources(h)
  writeFileSync(join(h.pluginsRepo, 'packages', 'dsh-brain-capture', 'package.json'), '{not json')
  const out = await h.callTool('feedback_list', {})
  assert.equal(out.ok, true)
  assert.equal(out.drift.removed.some((m) => m.id === 'plugin:dsh-brain-capture'), false)
  assert.ok(out.notes.some((n) => /package\.json/.test(n)))
  assert.ok(h.warnings.some((w) => /package\.json unreadable/.test(w)))
})

test('config-provided cli/mcp entries are never reported as removed drift', async (t) => {
  const h = createHarness({ config: { monitors: [{ id: 'cli:http-probe', kind: 'cli', name: 'http-probe-cli', repo: 'caleee/skills', match: { commands: ['http-probe '] } }] } })
  t.after(h.cleanup)
  writeSources(h)
  const out = await h.callTool('feedback_list', {})
  assert.ok(out.monitors.some((m) => m.id === 'cli:http-probe'))
  assert.equal(out.drift.removed.some((m) => m.id === 'cli:http-probe'), false)
})

test('high without evidence needs confirmation; medium without evidence still creates with a warning', async (t) => {
  const gh = (args) => {
    if (args[0] === 'issue' && args[1] === 'list') return { ok: true, stdout: '[]' }
    if (args[0] === 'issue' && args[1] === 'create') return { ok: true, stdout: 'https://github.com/caleee/skills/issues/21\n' }
    return { ok: false, error: 'unexpected' }
  }
  const h = createHarness({ gh })
  t.after(h.cleanup)
  const blocked = await h.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'h', summary: 's', value: 'high' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, 'insufficient_evidence')
  assert.equal(h.ghCalls.some((args) => args[1] === 'create'), false)
  const confirmed = await h.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'h', summary: 's', value: 'high', confirmed: true })
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.created, true)
  const medium = await h.callTool('feedback_submit', { monitor: 'skill:http-probe', title: 'm', summary: 's', value: 'medium' })
  assert.equal(medium.ok, true)
  assert.equal(medium.created, true)
  assert.equal(medium.evidenceWarning, 'insufficient_evidence_for_medium')
})

test('a structurally invalid override is ignored with a warning', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  writeSources(h)
  mkdirSync(h.stateDir, { recursive: true })
  writeFileSync(join(h.stateDir, 'monitors.local.json'), JSON.stringify({ added: 'not-array' }))
  const out = await h.callTool('feedback_list', {})
  assert.equal(out.ok, true)
  assert.ok(h.warnings.some((w) => /结构不合法/.test(w)))
  assert.ok(out.monitors.some((m) => m.id === 'skill:http-probe'))
})

test('a path-only repo config keeps the default declaration source and still detects drift', async (t) => {
  const h = createHarness({ pathOnlyRepos: true })
  t.after(h.cleanup)
  writeSources(h, { skills: { extra: ['path-only-skill'] } })
  const out = await h.callTool('feedback_list', {})
  assert.ok(out.drift.added.some((m) => m.id === 'skill:path-only-skill'))
  assert.equal(out.notes.some((n) => /source/.test(n)), false)
})

test('large JSON tool results are compacted in captured evidence', async (t) => {
  const gh = (args) => (args[0] === 'issue' && args[1] === 'list' ? { ok: true, stdout: '[]' } : { ok: false, error: 'unexpected' })
  const h = createHarness({ gh })
  t.after(h.cleanup)
  const big = JSON.stringify({ ok: true, monitors: Array.from({ length: 19 }, (_, i) => ({ id: `skill:s${i}`, name: `s${i}`, match: { skill: `s${i}` } })), drift: { added: [], removed: [] }, notes: [] })
  await h.emitTool('feedback_list', {}, { content: [{ type: 'text', text: big }] })
  const out = await h.callTool('feedback_submit', { monitor: 'plugin:dsh-feedback', title: 'noise', summary: 'evidence noise', value: 'medium', dryRun: true })
  assert.equal(out.ok, true)
  const captured = out.evidence.find((e) => e.tool === 'feedback_list')
  assert.ok(captured)
  assert.match(captured.result, /"monitors":"\[19 items\]"/)
  assert.ok(captured.result.length < 300, `expected compact result, got ${captured.result.length}`)
})
