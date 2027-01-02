// Shared helpers for the round 2/3 simulation tests. Not a test file itself.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply } from '../index.js'

export function tempHome(t, prefix = 'dsh-sim-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function writeAt(home, rel, content, mtime) {
  const abs = join(home, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  if (mtime) utimesSync(abs, new Date(mtime), new Date(mtime))
  return abs
}

export function makeCreds(seed = {}) {
  const refs = new Map(Object.entries(seed.refs ?? {}))
  const records = new Map(Object.entries(seed.records ?? {}))
  return {
    refs, records,
    async resolve(ref) {
      return refs.has(ref) ? { value: refs.get(ref), source: 'file' } : undefined
    },
    async set(ref, value) { refs.set(ref, value) },
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, fn) {
      const next = await fn(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) { records.delete(key) },
  }
}

export function setup({ home, config = {}, creds = makeCreds(), account = null, adapters, lanOptions, background = false } = {}) {
  mkdirSync(home, { recursive: true })
  const provided = new Map()
  let dispose = null
  const ctx = {
    logger: { warn() {} },
    deepseekAccount: account,
    get(name) {
      if (name === 'credentials') return creds
      if (name === 'deepseekAccount') return account
      return provided.get(name)
    },
    provide(name, value) { provided.set(name, value) },
    effect(fn) { dispose = fn() },
  }
  const engineConfig = { profiles: ['desktop'], ...config }
  const { service, api } = apply(ctx, engineConfig, {
    homeDir: home, background, watchers: false, credentials: creds, adapters, lanOptions,
  })
  return { service, api, ctx, credentials: creds, config: engineConfig, dispose: () => { dispose?.(); api.dispose() } }
}

export function memoryAdapter() {
  const store = { bytes: null, rev: null, pushes: 0, pulls: 0 }
  return {
    store,
    async probe() { return { ok: true } },
    async pull() { store.pulls += 1; return { ok: true, bundle: store.bytes, expected: store.rev } },
    async push(bytes, { rev, expected } = {}) {
      if ((expected ?? null) !== (store.rev ?? null)) return { ok: false, error: { code: 'remote-conflict', message: 'remote moved' } }
      store.bytes = Buffer.from(bytes)
      store.rev = rev
      store.pushes += 1
      return { ok: true, rev }
    },
  }
}

export function ok(res) {
  assert.equal(res.ok, true, res.error ? `${res.error.code}: ${res.error.message}` : 'expected ok')
  return res.value
}

export async function rejects(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code ?? error}`)
    return true
  })
}

/** Assert a settled SyncService result is {ok:false,error:{code}}. */
export async function failCode(promise, code) {
  const res = await promise
  assert.equal(res?.ok, false, 'expected a failed result')
  assert.equal(res.error?.code, code, `expected ${code}, got ${res.error?.code ?? JSON.stringify(res)}`)
  return res.error
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
