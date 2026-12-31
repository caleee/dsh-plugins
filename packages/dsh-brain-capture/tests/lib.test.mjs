import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ACTION_TOOLS, CONFIG_RE, configTouched, isActionTool, isSubagentSession, markerFileName, normalizeRoot, reminderText,
} from '../lib.js'

test('isActionTool recognizes write/exec tools and ignores read-only tools', () => {
  for (const name of [
    'write', 'edit', 'apply_patch', 'str_replace_editor', 'bash', 'pwsh',
    'exec_command', 'write_stdin', 'run_code', 'cua_run_code',
    'terminal_open', 'terminal_send', 'terminal_signal',
  ]) {
    assert.equal(isActionTool(name), true, name)
    assert.ok(ACTION_TOOLS.has(name))
  }
  for (const name of ['read', 'grep', 'glob', 'read_image', 'ask_user_question', 'pipeline', '', undefined, null]) {
    assert.equal(isActionTool(name), false, String(name))
  }
})

test('configTouched inspects tool arguments and result text blocks (not chat text)', () => {
  assert.equal(CONFIG_RE.test('.env'), true)
  assert.equal(configTouched({ command: 'cat ~/.env' }, {}), true)
  assert.equal(configTouched({ path: '/tmp/a.txt', content: 'hello' }, {}), false)
  assert.equal(configTouched({}, { content: [{ type: 'text', text: 'token=abc' }] }), true)
  assert.equal(configTouched({}, { content: [{ type: 'text', text: 'password: hunter2' }] }), true)
  assert.equal(configTouched({}, { content: [{ type: 'image', data: 'secret' }] }), false)
  assert.equal(configTouched({}, { content: 'token=abc' }), false)
  assert.equal(configTouched(null, null), false)
  const circular = {}
  circular.self = circular
  assert.equal(configTouched(circular, {}), false)
})

test('reminderText renders config/action variants with a normalized brain root', () => {
  assert.equal(normalizeRoot('/opt/brain/'), '/opt/brain')
  assert.equal(normalizeRoot(' /opt/brain/// '), '/opt/brain')
  const config = reminderText('config', '/opt/brain/')
  assert.match(config, /^\[brain-capture\] 本轮可能改动了【配置或凭据】/)
  assert.match(config, /\/opt\/brain\/cli\/brain center intake <path>/)
  assert.match(config, /--kind <fact\|lesson\|note>/)
  assert.doesNotMatch(config, /\/opt\/brain\/\/cli/)
  const action = reminderText('action', '/opt/brain')
  assert.match(action, /^\[brain-capture\] 本轮有实质工具动作/)
  assert.match(action, /\/opt\/brain\/cli\/brain inbox add/)
  assert.match(action, /--kind <fact\|config\|lesson\|note>/)
  assert.doesNotMatch(action, /center intake/)
})

test('markerFileName keeps safe session ids and encodes unsafe ids', () => {
  assert.equal(markerFileName('session-84b78668-9ba4'), 'session-84b78668-9ba4')
  assert.equal(markerFileName('Session_ABC-123'), 'Session_ABC-123')
  assert.equal(markerFileName('../escape'), '%2E%2E%2Fescape')
  assert.equal(markerFileName('a/b'), 'a%2Fb')
  assert.equal(markerFileName('a b'), 'a%20b')
  for (const bad of ['', '   ', null, undefined]) assert.equal(markerFileName(bad), null)
  for (const unsafe of ['../x', 'a/b', 'a\\b', '.', '..']) {
    const name = markerFileName(unsafe)
    assert.ok(name && !name.includes('/') && !name.includes('\\') && !name.includes('..'), unsafe)
  }
})

test('isSubagentSession detects subagent origin', () => {
  assert.equal(isSubagentSession({ header: { origin: 'subagent' } }), true)
  assert.equal(isSubagentSession({ origin: 'subagent' }), true)
  assert.equal(isSubagentSession({ header: {} }), false)
  assert.equal(isSubagentSession({}), false)
})
