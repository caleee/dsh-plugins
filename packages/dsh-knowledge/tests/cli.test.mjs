import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')
const BIN = join(PKG, 'bin', 'knowledge.js')
const PKG_VERSION = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version

function tmp(t, label = 'dsh-knowledge-cli-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), label)))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function run(cwd, args, { input, env = {}, root } = {}) {
  const baseEnv = { ...process.env }
  for (const key of ['KNOWLEDGE_EMBEDDING_BASE_URL', 'KNOWLEDGE_EMBEDDING_API_KEY', 'KNOWLEDGE_EMBEDDING_MODEL', 'KNOWLEDGE_EMBEDDING_DIMENSIONS']) delete baseEnv[key]
  const child = spawnSync(process.execPath, [BIN, ...(root ? ['--root', root] : []), ...args], {
    cwd, encoding: 'utf8', input, env: { ...baseEnv, ...env },
  })
  let json = null
  try { json = JSON.parse(child.stdout) } catch {}
  return { code: child.status, stdout: child.stdout, stderr: child.stderr, json }
}

function writeJson(dir, name, value) {
  const file = join(dir, name)
  writeFileSync(file, JSON.stringify(value))
  return file
}

const manual = (locator, excerpt = 'E2E evidence') => ({ kind: 'manual', locator, excerpt })

test('CLI help/version/usage errors and NOT_INITIALIZED', (t) => {
  const root = tmp(t)
  const help = run(root, ['--help'])
  assert.equal(help.code, 0)
  assert.match(help.stdout, /knowledge write --input/)
  const version = run(root, ['--version'])
  assert.equal(version.code, 0)
  assert.equal(version.stdout.trim(), PKG_VERSION)
  assert.equal(run(root, []).code, 2)
  assert.equal(run(root, ['nope']).code, 2)
  assert.equal(run(root, ['search']).code, 2)
  assert.equal(run(root, ['write']).code, 2)
  const notReady = run(root, ['status', '--json'])
  assert.equal(notReady.code, 1)
  assert.match(notReady.stderr, /NOT_INITIALIZED/)
  const fresh = tmp(t)
  const auto = run(fresh, ['write', '--input', writeJson(fresh, 'auto.json', {
    entity: { type: 'decision', name: '自动建库' },
    fact: { predicate: 'decision', value: '首次写入自动建库', source: manual('adr:auto') },
  }), '--json'])
  assert.equal(auto.code, 0)
  assert.equal(existsSync(join(fresh, '.agents', 'knowledge', 'knowledge.db')), true)
})

test('CLI init/status finds the database from a nested cwd', (t) => {
  const root = tmp(t)
  const nested = join(root, 'packages', 'deep')
  mkdirSync(nested, { recursive: true })
  const init = run(root, ['init', '--json'])
  assert.equal(init.code, 0)
  assert.equal(init.json.ok, true)
  assert.match(init.json.dbPath, /\.agents\/knowledge\/knowledge\.db$/)
  assert.equal(existsSync(init.json.dbPath), true)
  const again = run(root, ['init', '--json'])
  assert.equal(again.code, 0)
  const status = run(nested, ['status', '--json'])
  assert.equal(status.code, 0)
  assert.equal(status.json.ok, true)
  assert.equal(status.json.counts.facts, 0)
  assert.equal(status.json.vector.loaded, true)
  assert.equal(status.json.vector.status, undefined) // status shape: loaded/error; search reports retrieval status
  assert.equal(status.json.root, root)
  assert.match(status.json.dbPath, /\.agents\/knowledge\/knowledge\.db$/)
  assert.equal(status.json.lastIndexedAt, null)
  const statusText = run(nested, ['status'])
  assert.equal(statusText.code, 0)
  assert.match(statusText.stdout, /^root=/m)
  assert.match(statusText.stdout, /^db=.*knowledge\.db$/m)
  assert.match(statusText.stdout, /^lastIndexedAt=/m)
})

test('CLI write/search/get/history/dry-run and validation errors', (t) => {
  const root = tmp(t)
  const init = run(root, ['init', '--json'])
  assert.equal(init.code, 0)
  const payload = {
    entity: { type: 'decision', name: 'SQLite 内核', aliases: ['嵌入式内核'] },
    fact: { predicate: 'decision', value: '自研嵌入式内核', detail: 'FTS5 可离线检索', source: manual('adr:1', '选用 SQLite') },
  }
  const f1 = writeJson(root, 'p1.json', payload)
  const w1 = run(root, ['write', '--input', f1, '--json'])
  assert.equal(w1.code, 0)
  assert.equal(w1.json.created.facts.length, 1)
  const factId = w1.json.facts[0]
  assert.equal(typeof factId, 'string')

  const search = run(root, ['search', 'SQLite', '--json'])
  assert.equal(search.code, 0)
  assert.equal(search.json.ok, true)
  assert.ok(search.json.total >= 1)
  assert.ok(search.json.results.some((x) => x.id === factId && x.value === '自研嵌入式内核'))
  assert.equal(search.json.vector.status, 'disabled')

  const get = run(root, ['get', factId, '--json'])
  assert.equal(get.code, 0)
  assert.equal(get.json.fact.id, factId)
  assert.equal(get.json.fact.status, 'active')
  assert.match(get.json.sources[0].excerpt, /选用 SQLite/)

  const history = run(root, ['history', factId, '--json'])
  assert.equal(history.code, 0)
  assert.ok(history.json.history.length >= 1)
  const entityHistory = run(root, ['history', w1.json.entities[0], '--json'])
  assert.equal(entityHistory.code, 0)
  assert.ok(entityHistory.json.history.length >= 1)

  const dry = run(root, ['write', '--input', writeJson(root, 'p2.json', {
    entity: { type: 'decision', name: 'SQLite 内核' },
    fact: { predicate: 'decision', value: '待确认的新方案', source: manual('adr:2') },
  }), '--dry-run', '--json'])
  assert.equal(dry.code, 0)
  assert.equal(dry.json.dryRun, true)
  const afterDry = run(root, ['search', '待确认的新方案', '--json'])
  assert.equal(afterDry.code, 0)
  assert.equal(afterDry.json.total, 0)

  const missingSource = run(root, ['write', '--input', writeJson(root, 'bad.json', {
    fact: { entityId: w1.json.entities[0], predicate: 'x', value: 'y' },
  }), '--json'])
  assert.equal(missingSource.code, 1)
  assert.match(missingSource.stderr, /source|来源/i)

  const stdin = JSON.stringify({ entity: { type: 'constraint', name: 'Build' }, fact: { predicate: 'requires', value: 'Node 26', source: manual('doc:1') } })
  const viaStdin = run(root, ['write', '--input', '-', '--json'], { input: stdin })
  assert.equal(viaStdin.code, 0)
  assert.equal(viaStdin.json.created.facts.length, 1)

  const batchFile = writeJson(root, 'batch.json', {
    entity: { type: 'constraint', name: 'Batch' },
    facts: Array.from({ length: 21 }, (_, i) => ({ predicate: 'rule', value: `rule ${i}`, source: manual(`batch:${i}`) })),
  })
  const unconfirmed = run(root, ['write', '--input', batchFile, '--json'])
  assert.equal(unconfirmed.code, 1)
  assert.match(unconfirmed.stderr, /CONFIRM_REQUIRED/)
  const confirmed = run(root, ['write', '--input', batchFile, '--yes', '--json'])
  assert.equal(confirmed.code, 0)
  assert.equal(confirmed.json.created.facts.length, 21)
})

test('CLI capture/consolidate/export/import-docs/purge flow', (t) => {
  const root = tmp(t)
  assert.equal(run(root, ['init', '--json']).code, 0)
  const captured = run(root, ['capture', '--input', '-', '--json'], {
    input: JSON.stringify({ items: [{ kind: 'fact', text: '考虑采用 PostgreSQL 做多用户同步', source: manual('meeting:1', '同步需求讨论') }] }),
  })
  assert.equal(captured.code, 0)
  assert.equal(captured.json.added.length, 1)
  const dup = run(root, ['capture', '--input', '-', '--json'], {
    input: JSON.stringify({ items: [{ kind: 'fact', text: '考虑采用 PostgreSQL 做多用户同步', source: manual('meeting:1', '同步需求讨论') }] }),
  })
  assert.equal(dup.code, 0)
  assert.equal(dup.json.added.length, 0)
  assert.equal(dup.json.duplicates.length, 1)

  const list = run(root, ['consolidate', 'list', '--json'])
  assert.equal(list.code, 0)
  assert.equal(list.json.pending, 1)
  const candidateId = list.json.candidates[0].id
  const resolved = run(root, ['consolidate', 'resolve', '--input', '-', '--json'], {
    input: JSON.stringify({ decisions: [{ candidateId, action: 'create', entity: { type: 'decision', name: 'PostgreSQL 同步' }, fact: { predicate: 'status', value: 'under review' } }] }),
  })
  assert.equal(resolved.code, 0)
  assert.equal(resolved.json.results[0].status, 'resolved')
  assert.equal(run(root, ['consolidate', 'list', '--json']).json.pending, 0)

  const badResolve = run(root, ['consolidate', 'resolve', '--input', '-', '--json'], { input: JSON.stringify({ decisions: [] }) })
  assert.equal(badResolve.code, 1)

  const out1 = run(root, ['export', '--out', 'exports/kb.md', '--json'])
  assert.equal(out1.code, 0)
  const exported = readFileSync(join(root, 'exports/kb.md'), 'utf8')
  assert.match(exported, /PostgreSQL 同步/)
  assert.match(exported, /under review/)
  const firstBytes = out1.json.bytes
  const out2 = run(root, ['export', '--out', 'exports/kb.md', '--json'])
  assert.equal(out2.code, 0)
  assert.equal(out2.json.bytes, firstBytes)
  assert.equal(readFileSync(join(root, 'exports/kb.md'), 'utf8'), exported)

  const docs = join(root, 'docs')
  mkdirSync(join(docs, '.vitepress'), { recursive: true })
  writeFileSync(join(docs, 'guide.md'), '# Decision guide\n\nUse SQLite for the local knowledge base.\n\n## Sync\n\nPostgreSQL is under review for multi-user sync.\n')
  writeFileSync(join(docs, '.vitepress', 'hidden.md'), '# Hidden\n\nshould be ignored\n')
  const preview = run(root, ['import-docs', 'docs', '--dry-run', '--json'])
  assert.equal(preview.code, 0)
  assert.equal(preview.json.files, 1)
  assert.ok(preview.json.candidates >= 2)
  assert.equal(preview.json.added.length, preview.json.candidates)
  assert.equal(run(root, ['consolidate', 'list', '--json']).json.pending, 0)

  const imp = run(root, ['import-docs', 'docs', '--json'])
  assert.equal(imp.code, 0)
  assert.equal(imp.json.files, 1)
  assert.ok(imp.json.added.length >= 2)
  const list2 = run(root, ['consolidate', 'list', '--json'])
  assert.ok(list2.json.pending >= 2)
  const again = run(root, ['import-docs', 'docs', '--json'])
  assert.equal(again.code, 0)
  assert.equal(again.json.added.length, 0)
  assert.equal(again.json.duplicates.length, imp.json.added.length)

  const noConfirm = run(root, ['purge', '--json'])
  assert.equal(noConfirm.code, 2)
  assert.match(noConfirm.stderr, /--yes/)
  const purged = run(root, ['purge', '--yes', '--json'])
  assert.equal(purged.code, 0)
  assert.ok(purged.json.purged.facts >= 1)
  const after = run(root, ['consolidate', 'list', '--json'])
  assert.equal(after.code, 0)
  assert.equal(after.json.pending, 0)
})

test('CLI embedding env controls vector fallback without profile access', (t) => {
  const root = tmp(t)
  assert.equal(run(root, ['init', '--json']).code, 0)
  const w = run(root, ['write', '--input', '-', '--json'], {
    input: JSON.stringify({ entity: { type: 'decision', name: 'SQLite 内核' }, fact: { predicate: 'decision', value: 'FTS 可离线检索', source: manual('adr:9') } }),
  })
  assert.equal(w.code, 0)
  const env = { KNOWLEDGE_EMBEDDING_BASE_URL: 'http://127.0.0.1:9', KNOWLEDGE_EMBEDDING_MODEL: 'unused-model' }
  const vecSearch = run(root, ['search', 'FTS', '--mode', 'vector', '--json'], { env })
  assert.equal(vecSearch.code, 0)
  assert.notEqual(vecSearch.json.vector.status, 'ready')
  assert.ok(vecSearch.json.results.some((x) => x.value === 'FTS 可离线检索'))
  const status = run(root, ['reindex', '--json'], { env })
  assert.equal(status.code, 0)
  assert.equal(status.json.action, 'status')
  const pending = run(root, ['reindex', '--embeddings', '--json'], { env })
  assert.equal(pending.code, 1)
  assert.match(pending.stderr, /CONFIG_REQUIRED|向量|embedding/i)
  const rebuildNoYes = run(root, ['reindex', '--rebuild', '--json'], { env })
  assert.equal(rebuildNoYes.code, 2)
  assert.match(rebuildNoYes.stderr, /--yes/)
})
