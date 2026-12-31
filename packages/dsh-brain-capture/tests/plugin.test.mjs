import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const plugin = await import('../index.js')
const { apply } = plugin

function createHarness({ sessionId = 'session-test-1', config = {}, subagent = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-brain-capture-'))
  const warnings = []
  const steered = []
  const handlers = new Map()
  const ctx = {
    logger: { warn: (line) => warnings.push(line) },
    on: (event, handler) => { handlers.set(event, handler) },
  }
  apply(ctx, { brainRoot: '/opt/brain', cacheDir: root, ...config })
  const session = { id: sessionId, ...(subagent ? { header: { origin: 'subagent' } } : {}) }
  const agent = {
    session,
    failSteer: false,
    steer(message) {
      if (agent.failSteer) throw new Error('steer boom')
      steered.push(message)
    },
  }
  const tool = (name, args = {}, result = {}) => handlers.get('tools/result')({ name, arguments: args, agent }, result)
  const stop = async (target = agent) => handlers.get('agent/turn-stopping')({ agent: target })
  return {
    root,
    markerDir: join(root, 'brain-capture'),
    warnings,
    steered,
    handlers,
    session,
    agent,
    tool,
    stop,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

function textOf(message) {
  return (message?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
}

test('registers tools/result and agent/turn-stopping; read-only tools never remind', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  assert.equal(plugin.name, 'dsh-brain-capture')
  assert.deepEqual([...h.handlers.keys()].sort(), ['agent/turn-stopping', 'tools/result'])
  h.tool('read', { path: '/tmp/a' }, { content: [{ type: 'text', text: 'token=abc' }] })
  await h.stop()
  assert.equal(h.steered.length, 0)
  assert.equal(existsSync(h.markerDir), false)
})

test('an action tool yields one reminder per session, creates the marker and steers with source kind', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  h.tool('write', { path: '/tmp/a.txt', content: 'hi' })
  await h.stop()
  assert.equal(h.steered.length, 1)
  const [message] = h.steered
  assert.match(textOf(message), /^\[brain-capture\] 本轮有实质工具动作/)
  assert.match(textOf(message), /\/opt\/brain\/cli\/brain inbox add/)
  assert.equal(message.source?.kind, 'brain-capture')
  assert.equal(existsSync(join(h.markerDir, 'session-test-1')), true)
  await h.stop()
  assert.equal(h.steered.length, 1)
  assert.equal(h.warnings.length, 0)

  // DSH 0.4 code-execution tools are action tools too.
  const exec = createHarness({ sessionId: 'session-exec' })
  t.after(exec.cleanup)
  exec.tool('cua_run_code', { code: 'return 1' })
  await exec.stop()
  assert.equal(exec.steered.length, 1)
  assert.match(textOf(exec.steered[0]), /^\[brain-capture\] 本轮有实质工具动作/)
})

test('config/credential hints in arguments or result text select the intake reminder', async (t) => {
  const args = createHarness()
  t.after(args.cleanup)
  args.tool('bash', { command: 'cat ~/.env' })
  await args.stop()
  assert.equal(args.steered.length, 1)
  assert.match(textOf(args.steered[0]), /^\[brain-capture\] 本轮可能改动了【配置或凭据】/)
  assert.match(textOf(args.steered[0]), /center intake <path>/)

  const result = createHarness({ sessionId: 'session-result' })
  t.after(result.cleanup)
  result.tool('bash', { command: 'echo ok' }, { content: [{ type: 'text', text: 'api_key=hidden' }] })
  await result.stop()
  assert.equal(result.steered.length, 1)
  assert.match(textOf(result.steered[0]), /本轮可能改动了【配置或凭据】/)
})

test('an existing session marker suppresses the reminder across restarts', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  mkdirSync(h.markerDir, { recursive: true })
  writeFileSync(join(h.markerDir, 'session-test-1'), '')
  h.tool('write', { path: '/tmp/a.txt' })
  await h.stop()
  assert.equal(h.steered.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('old markers are swept once when a reminder is about to be written', async (t) => {
  const h = createHarness({ config: { maxAgeMs: 1000 } })
  t.after(h.cleanup)
  mkdirSync(h.markerDir, { recursive: true })
  const oldMarker = join(h.markerDir, 'session-old')
  const freshMarker = join(h.markerDir, 'session-fresh')
  writeFileSync(oldMarker, '')
  writeFileSync(freshMarker, '')
  const oldTime = new Date(Date.now() - 60_000)
  utimesSync(oldMarker, oldTime, oldTime)
  h.tool('write', { path: '/tmp/a.txt' })
  await h.stop()
  assert.equal(existsSync(oldMarker), false)
  assert.equal(existsSync(freshMarker), true)
  assert.equal(existsSync(join(h.markerDir, 'session-test-1')), true)
})

test('steer failure rolls back the marker and allows a retry on the next turn', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  h.agent.failSteer = true
  h.tool('write', { path: '/tmp/a.txt' })
  await h.stop()
  assert.equal(h.steered.length, 0)
  assert.equal(existsSync(join(h.markerDir, 'session-test-1')), false)
  assert.ok(h.warnings.some((line) => /steer failed/.test(line)))

  h.agent.failSteer = false
  await h.stop()
  assert.equal(h.steered.length, 1)
  assert.equal(existsSync(join(h.markerDir, 'session-test-1')), true)
})

test('unsafe session ids stay inside the marker directory and missing sessions are ignored', async (t) => {
  const h = createHarness({ sessionId: '../escape' })
  t.after(h.cleanup)
  h.tool('write', { path: '/tmp/a.txt' })
  await h.stop()
  assert.equal(h.steered.length, 1)
  const files = readdirSync(h.markerDir)
  assert.deepEqual(files, ['%2E%2E%2Fescape'])
  assert.equal(existsSync(join(h.root, 'escape')), false)

  await h.handlers.get('agent/turn-stopping')({})
  assert.equal(h.warnings.some((line) => /failed/.test(line)), false)
  const empty = createHarness({ sessionId: '' })
  t.after(empty.cleanup)
  empty.tool('write', { path: '/tmp/a.txt' })
  await empty.stop()
  assert.equal(empty.steered.length, 0)
  assert.ok(empty.warnings.some((line) => /session id missing/.test(line)))
})

test('missing exec/session payloads are ignored without throwing', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  assert.doesNotThrow(() => h.handlers.get('tools/result')(undefined, undefined))
  assert.doesNotThrow(() => h.handlers.get('tools/result')({ name: 'write' }, {}))
  await h.handlers.get('agent/turn-stopping')({})
  assert.equal(h.steered.length, 0)
})

test('marker write failure still steers once and logs a warning', async (t) => {
  const h = createHarness()
  t.after(h.cleanup)
  const blocker = join(h.root, 'not-a-dir')
  writeFileSync(blocker, 'x')
  const second = createHarness({ sessionId: 'session-blocked', config: { cacheDir: blocker } })
  t.after(second.cleanup)
  second.tool('write', { path: '/tmp/a.txt' })
  await second.stop()
  assert.equal(second.steered.length, 1)
  assert.ok(second.warnings.some((line) => /marker write failed/.test(line)))
  await second.stop()
  assert.equal(second.steered.length, 1)
})

test('subagent sessions are ignored: no reminder and no marker', async (t) => {
  const h = createHarness({ sessionId: 'session-child', subagent: true })
  t.after(h.cleanup)
  h.tool('write', { path: '/tmp/a.txt' })
  await h.stop()
  assert.equal(h.steered.length, 0)
  assert.equal(existsSync(join(h.root, 'brain-capture', 'session-child')), false)
})
