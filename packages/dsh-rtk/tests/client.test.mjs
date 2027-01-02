import test from 'node:test'
import assert from 'node:assert/strict'

// Load the browser module the way the DSH web shell does: capture the module
// descriptor registered on window.__ModuleLoader__ instead of evaluating a DOM.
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
  dictionaries, descriptorsFor, draftFromSnapshot, draftToFields, parseDeny, persistDraft,
  statusSummary, formList, sumDays, todayTotals, requestedForms,
} = plugin.__internal

const ALL_FILTERS = ['git-log', 'git-diff', 'git-status', 'grep', 'find', 'vitest', 'window', 'hook']

test('client module registers the expected plugin descriptor', () => {
  assert.equal(loaded.id, '@caleee/dsh-rtk')
  assert.equal(plugin.name, 'dsh-rtk')
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms', 'remote'])
  assert.equal(typeof plugin.apply, 'function')
  for (const fn of ['descriptorsFor', 'draftFromSnapshot', 'draftToFields', 'parseDeny', 'persistDraft', 'statusSummary', 'formList', 'sumDays', 'todayTotals', 'requestedForms']) {
    assert.equal(typeof plugin.__internal[fn], 'function')
  }
  assert.ok(plugin.__internal.dictionaries.zh && plugin.__internal.dictionaries.en)
})

test('descriptorsFor declares three zero-arg direct src-json remotes', () => {
  const descriptors = descriptorsFor()
  assert.deepEqual(descriptors.map((d) => d.method), ['overview', 'status', 'detect'])
  for (const d of descriptors) {
    assert.equal(d.id, `@caleee/dsh-rtk#rtkStats/${d.method}`)
    assert.equal(d.service, 'rtkStats')
    assert.equal(d.namespace, 'rtkStats')
    assert.deepEqual(d.invocation, { kind: 'direct' })
    assert.deepEqual(d.parameters, [])
    assert.deepEqual(d.result, { mode: 'src-json' })
  }
})

test('dictionaries expose identical key sets for zh and en', () => {
  const zh = Object.keys(dictionaries.zh).sort()
  const en = Object.keys(dictionaries.en).sort()
  assert.deepEqual(zh, en)
  assert.ok(dictionaries.zh.statsTitle)
  assert.ok(dictionaries.en.statsTitle)
  assert.ok(dictionaries.zh.save)
  assert.ok(dictionaries.en.saveFailed)
  // save-success and the stats column are distinct labels (no duplicate key shadowing)
  assert.equal(dictionaries.zh.saveDone, '已保存')
  assert.equal(dictionaries.zh.saved, '节省 token')
  assert.equal(dictionaries.en.saveDone, 'Saved')
  assert.equal(dictionaries.en.saved, 'Tokens saved')
})

test('parseDeny splits lines/commas, trims, drops empties and caps at 200', () => {
  assert.deepEqual(parseDeny('aws\nkubectl, rtk\n\n  ') , ['aws', 'kubectl', 'rtk'])
  assert.deepEqual(parseDeny(''), [])
  assert.deepEqual(parseDeny(null), [])
  const many = Array.from({ length: 205 }, (_, i) => `cmd${i}`).join('\n')
  assert.equal(parseDeny(many).length, 200)
})

test('readiness helpers derive status text, form lists and today totals', () => {
  const t = (k) => k
  assert.equal(statusSummary(null, t), 'statusUnknown')
  assert.equal(statusSummary({ rtk: { status: 'ready', version: '1.4.0' } }, t), 'statusReady · version 1.4.0')
  assert.equal(statusSummary({ rtk: { status: 'ready' } }, t), 'statusReady')
  assert.equal(statusSummary({ rtk: { status: 'missing' } }, t), 'statusMissing')
  assert.equal(statusSummary({ status: 'too-old', version: '1.3.0' }, t), 'statusTooOld (1.3.0)')
  assert.equal(statusSummary({ status: 'error' }, t), 'statusError')
  assert.equal(formList([], t), 'none')
  assert.equal(formList(['prefix', 'pipe'], t), 'prefix / pipe')

  const days = [
    { date: '2027-01-01', prefix: { applied: 2, skipped: 1, savedTokens: 5 }, pipe: { applied: 1, skipped: 0, originalTokens: 10, compressedTokens: 4, savedTokens: 6 } },
    { date: '2027-01-02', prefix: { applied: 1, skipped: 0, savedTokens: 3 }, pipe: { applied: 0, skipped: 2, originalTokens: 0, compressedTokens: 0, savedTokens: 0 } },
  ]
  assert.deepEqual(sumDays(days), { prefixApplied: 3, prefixSkipped: 1, prefixSaved: 8, pipeApplied: 1, pipeSkipped: 2, pipeOriginal: 10, pipeCompressed: 4, pipeSaved: 6 })
  assert.deepEqual(sumDays(undefined), { prefixApplied: 0, prefixSkipped: 0, prefixSaved: 0, pipeApplied: 0, pipeSkipped: 0, pipeOriginal: 0, pipeCompressed: 0, pipeSaved: 0 })
  const today = todayTotals({ today: '2027-01-02', days })
  assert.equal(today.date, '2027-01-02')
  assert.equal(today.totals.prefixApplied, 1)
  assert.equal(todayTotals({ days }).date, '2027-01-02')
  assert.equal(todayTotals({}).date, '')
  assert.deepEqual(requestedForms({ prefix: true, pipe: false }), ['prefix'])
  assert.deepEqual(requestedForms({ prefix: true, pipe: true }), ['prefix', 'pipe'])
  assert.deepEqual(requestedForms(null), [])
})

test('draftFromSnapshot maps host values to form state with defaults', () => {
  const empty = draftFromSnapshot(undefined)
  assert.equal(empty.enabled, 'auto')
  assert.equal(empty.prefix, true)
  assert.equal(empty.pipe, false)
  assert.deepEqual(empty.filters, ALL_FILTERS)
  assert.equal(empty.denyText, '')
  assert.equal(empty.minBytes, '256')
  assert.equal(empty.minGainRatio, '0.95')
  assert.equal(empty.stdoutCapBytes, '64000')
  assert.equal(empty.windowHeadLines, '50')
  assert.equal(empty.windowTailLines, '200')
  assert.equal(empty.warnHint, true)
  assert.equal(empty.logFilterMode, 'off')
  assert.equal(empty.pipeTimeoutMs, '3000')
  assert.equal(empty.rewriteTimeoutMs, '2000')
  assert.equal(empty.rewriteCacheSize, '256')

  const on = draftFromSnapshot({ enabled: true, enabledForms: ['prefix', 'pipe'], enabledFilters: ['grep', 'bogus'], denyCommands: ['aws', 'kubectl'], warnHint: false, logFilterMode: 'skip' })
  assert.equal(on.enabled, 'on')
  assert.equal(on.prefix, true)
  assert.equal(on.pipe, true)
  assert.deepEqual(on.filters, ['grep'])
  assert.equal(on.denyText, 'aws\nkubectl')
  assert.equal(on.warnHint, false)
  assert.equal(on.logFilterMode, 'skip')
  assert.equal(draftFromSnapshot({ enabled: false }).enabled, 'off')
  assert.equal(draftFromSnapshot({ enabledForms: ['pipe'] }).prefix, false)
  assert.equal(draftFromSnapshot({ enabledForms: ['pipe'] }).pipe, true)
  assert.equal(draftFromSnapshot({ logFilterMode: 'weird' }).logFilterMode, 'off')
  assert.equal(draftFromSnapshot({ warnHint: undefined }).warnHint, true)
})

test('draftToFields normalizes, clamps and round-trips', () => {
  const value = { enabled: true, enabledForms: ['prefix', 'pipe'], enabledFilters: ['grep', 'hook'], denyCommands: ['aws'], minBytes: 10, minGainRatio: 0.8, stdoutCapBytes: 5000, windowHeadLines: 5, windowTailLines: 6, warnHint: false, logFilterMode: 'skip', pipeTimeoutMs: 1100, rewriteTimeoutMs: 1200, rewriteCacheSize: 12 }
  const round = draftToFields(draftFromSnapshot(value))
  assert.deepEqual(round, value)
  // auto means "unset", never an explicit boolean
  assert.equal(draftToFields(draftFromSnapshot({})).enabled, undefined)
  // forms follow the checkboxes in prefix→pipe order
  const checked = { ...draftFromSnapshot({}), prefix: true, pipe: true, filters: ['hook', 'grep', 'bogus'] }
  const fields = draftToFields(checked)
  assert.deepEqual(fields.enabledForms, ['prefix', 'pipe'])
  assert.deepEqual(fields.enabledFilters, ['grep', 'hook'])
  assert.equal(fields.enabled, undefined)
  // clamping and fallbacks
  const weird = { ...draftFromSnapshot({}), minBytes: '-5', minGainRatio: '3', stdoutCapBytes: '0', windowHeadLines: 'NaN', windowTailLines: '7.9', pipeTimeoutMs: '0', rewriteTimeoutMs: '-1', rewriteCacheSize: '12.9', logFilterMode: 'weird', warnHint: 0 }
  const out = draftToFields(weird)
  assert.equal(out.minBytes, 0)
  assert.equal(out.minGainRatio, 1)
  assert.equal(out.stdoutCapBytes, 1)
  assert.equal(out.windowHeadLines, 50)
  assert.equal(out.windowTailLines, 7)
  assert.equal(out.pipeTimeoutMs, 1)
  assert.equal(out.rewriteTimeoutMs, 1)
  assert.equal(out.rewriteCacheSize, 12)
  assert.equal(out.logFilterMode, 'off')
  assert.equal(out.warnHint, false)
  assert.equal(draftToFields({ ...weird, minGainRatio: '-2' }).minGainRatio, 0)
  assert.deepEqual(draftToFields({ ...weird, denyText: 'a,b\n\nc' }).denyCommands, ['a', 'b', 'c'])
})

test('persistDraft writes only changed fields and stops on the first rejection', async () => {
  const base = { enabledForms: ['prefix'], enabledFilters: ALL_FILTERS, denyCommands: [], minBytes: 256, minGainRatio: 0.95, stdoutCapBytes: 64000, windowHeadLines: 50, windowTailLines: 200, warnHint: true, logFilterMode: 'off', pipeTimeoutMs: 3000, rewriteTimeoutMs: 2000, rewriteCacheSize: 256 }
  const makeSettings = (snapshot) => {
    const calls = { set: [], unset: [] }
    return {
      calls,
      getSnapshot: () => snapshot,
      async set(field, value) { calls.set.push([field, value]); return true },
      async unset(field) { calls.unset.push(field); return true },
    }
  }

  // identical draft: nothing to write
  let settings = makeSettings({ value: base, user: {} })
  assert.equal(await persistDraft(settings, draftFromSnapshot(base)), true)
  assert.deepEqual(settings.calls, { set: [], unset: [] })

  // auto + stale user.enabled -> unset; changed fields -> set
  settings = makeSettings({ value: { ...base, enabled: true }, user: { enabled: true } })
  const draft = draftFromSnapshot({ ...base, enabledForms: ['prefix', 'pipe'], minBytes: 10, warnHint: false })
  assert.equal(await persistDraft(settings, draft), true)
  assert.deepEqual(settings.calls.unset, ['enabled'])
  assert.deepEqual(settings.calls.set, [['enabledForms', ['prefix', 'pipe']], ['minBytes', 10], ['warnHint', false]])

  // explicit on where the host is already true -> no write for enabled
  settings = makeSettings({ value: { ...base, enabled: true }, user: {} })
  assert.equal(await persistDraft(settings, draftFromSnapshot({ ...base, enabled: true })), true)
  assert.deepEqual(settings.calls.set, [])

  // set fails -> stop immediately, later fields are not attempted
  const failing = {
    calls: [],
    getSnapshot: () => ({ value: { ...base, enabled: false }, user: {} }),
    async set(field, value) { this.calls.push(field); return field !== 'enabledForms' },
    async unset() { throw new Error('must not unset') },
  }
  assert.equal(await persistDraft(failing, draftFromSnapshot({ ...base, enabled: true, enabledForms: ['prefix', 'pipe'], minBytes: 1, warnHint: false })), false)
  assert.deepEqual(failing.calls, ['enabled', 'enabledForms'])
})

test('apply mounts the remote, registers settings and stats slots with localized labels', async () => {
  const mountCalls = []
  const localeCalls = []
  const slotCalls = []
  const registered = []
  const settings = { getSnapshot: () => ({ value: {}, user: {} }), set: async () => true, unset: async () => true }
  const remoteNs = {
    overview: async () => ({ ok: true, value: { today: '2027-01-02', days: [] } }),
    status: async () => ({ ok: true, value: { rtk: { status: 'ready', version: '1.4.0' } } }),
    detect: async () => ({ ok: true, value: {} }),
  }
  const ctx = {
    effect(fn, label) { localeCalls.push({ label, disposer: fn() }) },
    locale: {
      register(ns, dicts) { localeCalls.push({ ns, dicts }); return () => {} },
      bind(ns) { return (key) => `${ns}:${key}` },
    },
    configForms: { get(id) { assert.equal(id, 'dsh-rtk'); return settings } },
    remote: { async $mount(contrib) { mountCalls.push(contrib); return () => {} } },
    slots: {
      inject(name, factory) { slotCalls.push(name); factory() },
      register(def, component) { registered.push({ def, component }); return () => {} },
    },
    get(name) { return name === 'remote:rtkStats' ? remoteNs : undefined },
  }
  await plugin.apply(ctx)

  // locale
  const reg = localeCalls.find((c) => c.ns === 'rtk')
  assert.equal(reg.dicts, dictionaries)
  assert.ok(localeCalls.some((c) => c.label === 'dsh-rtk: labels'))
  // remote mount
  assert.equal(mountCalls.length, 1)
  assert.equal(mountCalls[0].package, '@caleee/dsh-rtk')
  assert.deepEqual(mountCalls[0].descriptors, descriptorsFor())
  // slots
  assert.deepEqual(slotCalls, ['plugins.bundle.config', 'plugins.row.config', 'settings.section', 'settings.section.icon'])
  const byName = Object.fromEntries(registered.map((r) => [r.def.name + ':' + (r.def.key ?? r.def.id), r]))
  assert.ok(byName['plugins.bundle.config:@caleee/dsh-rtk'])
  assert.equal(byName['plugins.bundle.config:@caleee/dsh-rtk'].def.locale, 'rtk')
  assert.ok(byName['plugins.row.config:@caleee/dsh-rtk#dsh-rtk'])
  const section = byName['settings.section:rtk']
  assert.equal(section.def.order, 31)
  assert.equal(section.def.locale, 'rtk')
  assert.equal(section.def.label(), 'rtk:statsTitle')
  const icon = byName['settings.section.icon:rtk']
  assert.ok(icon)
  assert.equal(typeof icon.component, 'function')

  // settings injection: hooks.settings + save()
  const injected = byName['plugins.bundle.config:@caleee/dsh-rtk'].def.inject()
  assert.equal(injected.hooks.settings, settings)
  assert.equal(typeof injected.save, 'function')
  assert.equal(await injected.save(draftFromSnapshot({})), true)
  assert.equal(typeof injected.readStatus, 'function')
  assert.deepEqual(await injected.readStatus(), { ok: true, value: { rtk: { status: 'ready', version: '1.4.0' } } })
  assert.deepEqual(await injected.detect(), { ok: true, value: {} })

  // stats injection calls the mounted remote namespace
  const statsInject = section.def.inject()
  const overview = await statsInject.refresh()
  assert.deepEqual(overview, { ok: true, value: { today: '2027-01-02', days: [] } })
  const status = await statsInject.refreshStatus()
  assert.deepEqual(status, { ok: true, value: { rtk: { status: 'ready', version: '1.4.0' } } })
  assert.deepEqual(await statsInject.detect(), { ok: true, value: {} })
})

test('stats section renders its first (overview=null) frame without crashing', async () => {
  const registered = []
  const ctx = {
    effect(fn) { fn() },
    locale: { register() { return () => {} }, bind() { return (k) => `rtk:${k}` } },
    configForms: { get: () => ({ getSnapshot: () => ({ value: {}, user: {} }), set: async () => true, unset: async () => true }) },
    remote: { $mount: async () => () => {} },
    slots: {
      inject(name, factory) { factory() },
      register(def, component) { registered.push({ def, component }); return () => {} },
    },
    get() { return undefined },
  }
  await plugin.apply(ctx)
  const section = registered.find((r) => r.def.name === 'settings.section')
  assert.ok(section && typeof section.component === 'function')
  const props = { ...section.def.inject(), t: (k) => `rtk:${k}` }
  let tree
  assert.doesNotThrow(() => { tree = section.component(props) })
  assert.ok(tree)
})

test('stats injection reports remote errors and unavailable namespaces as structured failures', async () => {
  const makeCtx = (remoteNs, mountImpl) => {
    const registered = []
    const slotCalls = []
    const ctx = {
      effect(fn) { fn() },
      locale: { register() { return () => {} }, bind() { return (k) => k } },
      configForms: { get: () => ({ getSnapshot: () => ({ value: {}, user: {} }), set: async () => true, unset: async () => true }) },
      remote: { $mount: mountImpl ?? (async () => () => {}) },
      slots: { inject(name, factory) { slotCalls.push(name); factory() }, register(def, component) { registered.push({ def, component }); return () => {} } },
      get(name) { return name === 'remote:rtkStats' ? remoteNs : undefined },
    }
    return { ctx, registered }
  }

  // namespace mounted but method rejects
  {
    const { ctx, registered } = makeCtx({ overview: async () => { throw new Error('boom') }, status: async () => ({ ok: false, error: { code: 'x', message: 'nope' } }) })
    await plugin.apply(ctx)
    const section = registered.find((r) => r.def.name === 'settings.section')
    const statsInject = section.def.inject()
    assert.deepEqual(await statsInject.refresh(), { ok: false, error: { message: 'boom' } })
    assert.deepEqual(await statsInject.refreshStatus(), { ok: false, error: { code: 'x', message: 'nope' } })
  }

  // no remote namespace at all
  {
    const { ctx, registered } = makeCtx(undefined)
    await plugin.apply(ctx)
    const section = registered.find((r) => r.def.name === 'settings.section')
    const statsInject = section.def.inject()
    const res = await statsInject.refresh()
    assert.equal(res.ok, false)
    assert.equal(res.error.code, 'rtk/remote-unavailable')
  }

  // $mount failure must not block slot registration
  {
    const warnings = []
    const origWarn = console.warn
    console.warn = (...args) => { warnings.push(args.join(' ')) }
    try {
      const { ctx, registered } = makeCtx({}, async () => { throw new Error('gateway down') })
      await plugin.apply(ctx)
      assert.equal(registered.length, 4)
      assert.ok(warnings.some((w) => w.includes('gateway down')))
    } finally {
      console.warn = origWarn
    }
  }
})
