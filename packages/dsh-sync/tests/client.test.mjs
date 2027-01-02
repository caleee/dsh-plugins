import test from 'node:test'
import assert from 'node:assert/strict'

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(mod) { loaded = mod },
  },
}
await import('../client.js')

const ReactStub = {
  createElement: (...args) => args,
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
  useRef: (value) => ({ current: value }),
}
const plugin = loaded.factory((id) => {
  if (id === 'react') return ReactStub
  throw new Error(`unexpected require: ${id}`)
})
const {
  dictionaries, descriptorsFor, callRemote, unwrapRemote, draftFromSnapshot, draftToFields,
  persistDraft, splitList, clampInt, summarizeSync, toBase64,
} = plugin.__internal

test('client module registers the expected plugin descriptor', () => {
  assert.equal(loaded.id, '@caleee/dsh-sync')
  assert.equal(plugin.name, 'dsh-sync')
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms', 'remote'])
  assert.equal(typeof plugin.apply, 'function')
  for (const fn of ['descriptorsFor', 'callRemote', 'unwrapRemote', 'draftFromSnapshot', 'draftToFields', 'persistDraft', 'splitList', 'clampInt', 'summarizeSync', 'toBase64']) {
    assert.equal(typeof plugin.__internal[fn], 'function')
  }
  assert.ok(plugin.__internal.dictionaries.zh && plugin.__internal.dictionaries.en)
})

test('descriptorsFor declares 16 direct strict-coded remotes with the right parameters', () => {
  const descriptors = descriptorsFor()
  assert.equal(descriptors.length, 16)
  const zeroArg = ['status', 'probeChannels', 'lock', 'generateLanCode', 'lanPeers', 'unpairLan', 'clearGitToken']
  for (const d of descriptors) {
    assert.equal(d.id, `@caleee/dsh-sync#dshSync/${d.method}`)
    assert.equal(d.service, 'dshSync')
    assert.equal(d.namespace, 'dshSync')
    assert.deepEqual(d.invocation, { kind: 'direct' })
    assert.equal(d.result.mode, 'strict')
    assert.match(d.result.typeSymbol, /^@caleee\/dsh-sync#dshSync/)
    assert.equal(typeof d.result.create, 'function')
    assert.deepEqual(d.result.create().parse({ ok: true }), { ok: true })
    if (zeroArg.includes(d.method)) {
      assert.deepEqual(d.parameters, [])
    } else {
      const [parameter] = d.parameters
      assert.equal(parameter.name, 'input')
      assert.equal(parameter.wire, 'input')
      assert.equal(parameter.source, 'json')
      assert.equal(parameter.codec.mode, 'strict')
      assert.equal(typeof parameter.codec.create, 'function')
      assert.deepEqual(parameter.codec.create().parse({ channel: 'local' }), { channel: 'local' })
    }
  }
  assert.deepEqual(descriptors.map((d) => d.method), [
    'status', 'probeChannels', 'lock', 'generateLanCode', 'lanPeers', 'unpairLan', 'clearGitToken',
    'syncNow', 'exportBundle', 'importBundle', 'unlock', 'applyPendingCredentials',
    'pairLan', 'resolveConflict', 'resolveAllConflicts', 'setGitToken',
  ])
})

test('dictionaries expose identical key sets with real copy', () => {
  const zh = Object.keys(dictionaries.zh).sort()
  const en = Object.keys(dictionaries.en).sort()
  assert.deepEqual(zh, en)
  for (const key of ['title', 'secTitle', 'syncNow', 'exportNow', 'importNow', 'unlock', 'pairManual', 'f_workspaceId', 'f_credentialsEnabled']) {
    assert.ok(dictionaries.zh[key] && dictionaries.en[key], key)
  }
  assert.notEqual(dictionaries.zh.title, dictionaries.en.title)
})

test('draft conversion joins lists, clamps numbers, filters bad profiles', () => {
  const draft = draftFromSnapshot({
    profiles: ['desktop', 'acp'], credentialRefs: ['A', 'B'], credentialRecords: ['llm-pi-ai/'],
    gitAuth: 'token', sshPort: 2222, lanPort: 0, autoSync: true,
  })
  assert.equal(draft.profiles, 'desktop, acp')
  assert.equal(draft.credentialRefs, 'A\nB')
  assert.equal(draft.gitAuth, 'token')
  assert.equal(draft.lanPort, 0)
  const fields = draftToFields({
    ...draft, profiles: 'desktop, ../evil, a/b, desktop, acp', credentialRefs: ' A ,B\nA\n', sshPort: '99999',
    lanPort: '70000', lanDiscoveryPort: '-1', autoSyncIntervalSec: '0', localIntervalSec: 'nope', gitAuth: 'wat',
  })
  assert.deepEqual(fields.profiles, ['desktop', 'acp'])
  assert.deepEqual(fields.credentialRefs, ['A', 'B'])
  assert.equal(fields.sshPort, 65535)
  assert.equal(fields.lanPort, 65535)
  assert.equal(fields.lanDiscoveryPort, 0)
  assert.equal(fields.autoSyncIntervalSec, 1)
  assert.equal(fields.localIntervalSec, 30)
  assert.equal(fields.gitAuth, 'auto')
  assert.equal(fields.gitBranch, 'dsh-sync')
  assert.equal(fields.sshRemoteDir, '~/.dsh-sync')
  assert.equal(fields.workspaceId, '')
})

test('persistDraft writes only changed fields and reports failure precisely', async () => {
  const sets = []
  const snapshot = { status: 'ready', value: { ...draftToFields(draftFromSnapshot({ profiles: ['desktop'] })) } }
  const settings = {
    getSnapshot: () => snapshot,
    async set(key, value) { sets.push([key, value]); snapshot.value = { ...snapshot.value, [key]: value }; return true },
    async unset() { throw new Error('unset shall not be used') },
  }
  const draft = draftFromSnapshot(snapshot.value)
  draft.workspaceId = 'team-1'
  draft.sshEnabled = true
  draft.sshPort = '2200'
  draft.profiles = 'desktop, acp'
  assert.deepEqual(sets, [])
  assert.equal(await persistDraft(settings, draft), true)
  assert.deepEqual(sets, [
    ['profiles', ['desktop', 'acp']],
    ['workspaceId', 'team-1'],
    ['sshEnabled', true],
    ['sshPort', 2200],
  ])
  sets.length = 0
  assert.equal(await persistDraft(settings, draft), true)
  assert.deepEqual(sets, [], 'clean draft does not rewrite fields')

  const failing = {
    getSnapshot: () => snapshot,
    async set(key) { return key !== 'gitEnabled' },
    async unset() { return true },
  }
  const next = draftFromSnapshot(snapshot.value)
  next.gitEnabled = true
  next.gitRemoteUrl = 'https://example.invalid/repo.git'
  assert.equal(await persistDraft(failing, next), false)
})

test('unwrapRemote handles gateway+Host nested results and callRemote passes arguments', async () => {
  assert.deepEqual(unwrapRemote({ ok: true, value: 5 }), { ok: true, value: 5 })
  assert.deepEqual(unwrapRemote(7), { ok: true, value: 7 })
  assert.deepEqual(unwrapRemote({ ok: true, value: { ok: true, value: { namespace: 'w-1' } } }), { ok: true, value: { namespace: 'w-1' } })
  assert.deepEqual(unwrapRemote({ ok: true, value: { ok: false, error: { code: 'inner' } } }), { ok: false, error: { code: 'inner' } })
  assert.deepEqual(unwrapRemote({ ok: false, error: { code: 'outer' } }), { ok: false, error: { code: 'outer' } })

  const calls = []
  const ns = {
    async status() { calls.push(['status', []]) ; return { ok: true, value: { ok: true, value: { namespace: 'w-1' } } } },
    async syncNow(input) { calls.push(['syncNow', [input]]) ; return { ok: true, value: { results: [{ channel: 'git', ok: true, status: 'synced', direction: 'pushed' }] } } },
  }
  const ctx = { get: (name) => (name === 'remote:dshSync' ? ns : undefined) }
  assert.deepEqual(await callRemote(ctx, 'status'), { ok: true, value: { namespace: 'w-1' } })
  const synced = await callRemote(ctx, 'syncNow', { channel: 'git' })
  assert.equal(synced.ok, true)
  assert.equal(summarizeSync(synced.value), 'git synced pushed')
  assert.deepEqual(calls, [['status', []], ['syncNow', [{ channel: 'git' }]]])
  const missing = await callRemote({ get: () => undefined }, 'status')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'dsh-sync/remote-unavailable')
})

test('apply mounts the remote namespace and registers card + section slots', async () => {
  const registered = []
  const mounts = []
  let localeRegistration = null
  let settingsObj = null
  const ctx = {
    get: () => undefined,
    effect(fn) { fn() },
    locale: {
      register(ns, dict) { localeRegistration = { ns, dict } },
      bind(ns) { return (key) => dictionaries.zh[key] ?? key },
    },
    configForms: { get(id) { settingsObj = { id, getSnapshot: () => ({ status: 'ready', value: {} }), set: async () => true, unset: async () => true }; return settingsObj } },
    remote: { async $mount(payload) { mounts.push(payload) } },
    slots: {
      inject(slot, fn) { fn() },
      register(def, component) { registered.push({ def, component }); return def },
    },
  }
  await plugin.apply(ctx)
  assert.equal(localeRegistration.ns, 'sync')
  assert.equal(settingsObj.id, 'dsh-sync')
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].package, '@caleee/dsh-sync')
  assert.equal(mounts[0].descriptors.length, 16)
  assert.deepEqual(registered.map((r) => r.def.name), ['plugins.bundle.config', 'plugins.row.config', 'settings.section', 'settings.section.icon'])
  const card = registered[0]
  assert.equal(card.def.key, '@caleee/dsh-sync')
  assert.equal(registered[1].def.key, '@caleee/dsh-sync#dsh-sync')
  const injected = card.def.inject()
  assert.equal(typeof injected.save, 'function')
  assert.ok(injected.hooks.settings)
  const section = registered[2]
  assert.equal(section.def.id, 'sync')
  const sectionInjected = section.def.inject()
  assert.equal(typeof sectionInjected.call, 'function')
  assert.equal(typeof SyncSectionIsComponent(registered[2].component), 'boolean')
  function SyncSectionIsComponent(component) { return typeof component === 'function' }
  assert.equal(toBase64(new Uint8Array([1, 2, 3]).buffer), 'AQID')
})
