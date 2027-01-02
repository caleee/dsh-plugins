import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  KnowledgeError, captureKnowledge, consolidateKnowledge, embedTexts, exportKnowledge, findExistingKnowledgeRoot,
  getKnowledge, historyKnowledge, importDocsKnowledge, initKnowledge, isProjectEnabled, normalizeEmbeddingConfig,
  normalizeProjectList, openKnowledgeDb, purgeKnowledge, reindexKnowledge, searchKnowledge, writeKnowledge,
  isPathWithin, mergeEntities,
} from '../lib.js'

function tmpRoot() { return mkdtempSync(join(tmpdir(), 'dsh-kb-')) }
function src(locator = 'test:1', excerpt) { return { kind: 'manual', locator, excerpt } }
function makeFact(entity, predicate, value, extra = {}) {
  return { entity, fact: { predicate, value, detail: extra.detail, mode: extra.mode, source: extra.source ?? src(), validFrom: extra.validFrom, validTo: extra.validTo }, ...extra.payload }
}
function fakeEmbedding() {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, headers: init.headers, body })
    const data = body.input.map((text) => ({
      embedding: /sqlite|内核|知识/i.test(text) ? [1, 0, 0, 0] : (/postgres|数据库/i.test(text) ? [0, 1, 0, 0] : [0, 0, 1, 0]),
    }))
    return { ok: true, status: 200, async text() { return JSON.stringify({ data }) } }
  }
  return { fetchImpl, calls }
}

test('init is idempotent, discovers from a nested directory, and project gating follows parents', () => {
  const root = tmpRoot()
  try {
    const first = initKnowledge(root)
    assert.match(first.dbPath, /\.agents\/knowledge\/knowledge\.db$/)
    assert.ok(existsSync(first.dbPath))
    const nested = join(root, 'src', 'deep')
    mkdirSync(nested, { recursive: true })
    assert.equal(findExistingKnowledgeRoot(nested), root)
    initKnowledge(root)
    assert.equal(isProjectEnabled(root, [root]), true)
    assert.equal(isProjectEnabled(nested, [root]), true)
    assert.equal(isProjectEnabled('/tmp/other-project', [root]), false)
    assert.deepEqual(normalizeProjectList({ get: () => [root, `${root}/`, '/tmp/other'] }), [root, '/tmp/other'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('WAL, foreign keys and path containment keep the DB inside the project boundary', () => {
  assert.equal(isPathWithin('/tmp/project', '/tmp/project/sub'), true)
  assert.equal(isPathWithin('/tmp/project', '/tmp/project'), true)
  assert.equal(isPathWithin('/tmp/project', '/tmp/project-sibling'), false)
  assert.equal(isPathWithin('/tmp/project', '/tmp/project/../project-sibling'), false)
  assert.equal(isPathWithin('/tmp/project', '/tmp/project/sub/../../outside'), false)
  assert.equal(isPathWithin('', '/tmp'), false)
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const conn = openKnowledgeDb(root)
    try {
      assert.equal(String(conn.db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal')
      assert.equal(conn.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
      assert.equal(conn.db.prepare('PRAGMA busy_timeout').get().timeout, 5000)
    } finally { conn.close() }
    // Two real connections: a WAL reader keeps its snapshot while another
    // connection holds an uncommitted write, then sees the commit.
    const writer = openKnowledgeDb(root)
    const reader = openKnowledgeDb(root)
    try {
      writer.db.exec('BEGIN IMMEDIATE')
      writer.db.prepare("INSERT INTO meta(key, value) VALUES('wal_probe', 'pending') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run()
      assert.equal(reader.db.prepare("SELECT value FROM meta WHERE key='wal_probe'").get(), undefined)
      writer.db.exec('COMMIT')
      assert.equal(reader.db.prepare("SELECT value FROM meta WHERE key='wal_probe'").get().value, 'pending')
    } finally {
      writer.close()
      reader.close()
    }
    // A database written by a newer schema must be refused instead of mutated.
    const future = openKnowledgeDb(root)
    future.db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', '999') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run()
    future.close()
    assert.throws(() => openKnowledgeDb(root), (err) => err instanceof KnowledgeError && err.code === 'SCHEMA_TOO_NEW')
    const nested = join(root, 'src', 'deep')
    mkdirSync(nested, { recursive: true })
    assert.equal(findExistingKnowledgeRoot(nested), root)
    // A sibling with the same prefix is not part of the project.
    assert.equal(findExistingKnowledgeRoot(`${root}-outside`), null)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('write, merge, supersede, history, temporal and short-query search', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const entity = { type: 'decision', name: 'SQLite 内核', aliases: ['嵌入式内核'] }
    const r1 = writeKnowledge(root, makeFact(entity, 'decision', '自研嵌入式内核', { detail: '使用 SQLite + FTS5 + sqlite-vec', source: src('adr:1', 'x'.repeat(600)) }))
    assert.equal(r1.created.facts.length, 1)
    const factId = r1.facts[0]
    assert.equal(r1.created.entities.length, 1)
    // Duplicate merge adds a source and reports a duplicate, never creates a second row.
    const r2 = writeKnowledge(root, makeFact(entity, 'decision', '自研嵌入式内核', { source: src('adr:2') }))
    assert.deepEqual(r2.duplicates, [factId])
    assert.equal(r2.created.facts.length, 0)
    // Alias resolution and source excerpt truncation.
    const got = getKnowledge(root, { entity: { name: '嵌入式内核' }, include: 'sources' })
    assert.equal(got.entity.name, 'SQLite 内核')
    assert.equal(got.facts.length, 1)
    assert.equal(got.sources.length, 2)
    assert.equal(got.sources[0].excerpt.length, 500)
    // Supersede keeps the old row for history but hides it from the default search.
    const r3 = writeKnowledge(root, makeFact(entity, 'decision', '考虑改为 PostgreSQL？', { mode: 'supersede', source: src('adr:3') }))
    assert.equal(r3.updated.length, 1)
    assert.equal(r3.updated[0], factId)
    const old = getKnowledge(root, { id: factId, include: ['sources', 'history'] })
    assert.equal(old.fact.status, 'superseded')
    assert.equal(old.history.length, 2)
    const current = await searchKnowledge(root, { query: 'PostgreSQL', mode: 'fts' })
    assert.equal(current.total, 1)
    assert.equal(current.results[0].value, '考虑改为 PostgreSQL？')
    assert.equal(current.results[0].sources.length, 1)
    // Chinese 2-char query takes the LIKE path; history is opt-in.
    assert.equal((await searchKnowledge(root, { query: '自研', mode: 'fts' })).total, 0)
    assert.equal((await searchKnowledge(root, { query: '自研', mode: 'fts', includeHistory: true })).total, 1)
    // validAt filtering on the current active fact.
    const activeId = r3.facts[0]
    writeKnowledge(root, { facts: [{ entityId: activeId.slice(0, 0) || getKnowledge(root, { id: activeId }).fact.entity.id, predicate: 'window', value: '临时窗口', validFrom: '2026-01-01', validTo: '2026-06-01', mode: 'coexist', source: src('window:1') }] })
    assert.equal((await searchKnowledge(root, { query: '临时窗口', mode: 'fts', validAt: '2026-03-01' })).total, 1)
    assert.equal((await searchKnowledge(root, { query: '临时窗口', mode: 'fts', validAt: '2027-01-01' })).total, 0)
    // history by fact and entity includes recorded facts.
    assert.equal(historyKnowledge(root, { factId }).history.length, 2)
    assert.equal(historyKnowledge(root, { entityId: r1.entities[0] }).history.length, 3)
    // invalid fact confidence / missing source are rejected.
    assert.throws(() => writeKnowledge(root, { fact: { entityId: r1.entities[0], predicate: 'x', value: 'y' } }), (e) => e instanceof KnowledgeError)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('links and retract are audited and visible in history', () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const a = writeKnowledge(root, makeFact({ type: 'concept', name: '实体甲' }, 'is', '甲', { source: src('a:1') }))
    const b = writeKnowledge(root, makeFact({ type: 'concept', name: '实体乙' }, 'is', '乙', { source: src('b:1') }))
    assert.throws(() => writeKnowledge(root, { retract: [{ id: a.facts[0], reason: 'no longer true' }] }), (e) => e.code === 'CONFIRM_REQUIRED')
    const w = writeKnowledge(root, { confirm: true, links: [{ from: { type: 'entity', id: a.entities[0] }, relation: 'related_to', to: { type: 'entity', id: b.entities[0] } }], retract: [{ id: a.facts[0], reason: 'no longer true' }] })
    assert.equal(w.created.links.length, 1)
    assert.deepEqual(w.retracted, [a.facts[0]])
    const ent = getKnowledge(root, { id: a.entities[0], include: ['links', 'relations'], relationDepth: 1 })
    assert.equal(ent.links.length, 1)
    assert.equal(ent.relations.length, 1)
    const hist = historyKnowledge(root, { entityId: a.entities[0] })
    assert.equal(hist.history[0].status, 'retracted')
    assert.ok(hist.audit.some((x) => x.action === 'fact.retract'))
    // Links to missing nodes are rejected.
    assert.throws(() => writeKnowledge(root, { links: [{ from: { type: 'entity', id: 'ent_missing' }, relation: 'related_to', to: { type: 'entity', id: b.entities[0] } }] }), /不存在/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('candidate capture dedupes, enforces limits, and resolves by create/reject/defer/merge', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const entity = { type: 'concept', name: 'Fastify' }
    const items = [
      { kind: 'fact', text: 'Fastify 是 Node 的 Web 框架', source: src('session:one'), payload: { entity, fact: { predicate: 'is', value: 'Web 框架' } } },
      { kind: 'question', text: '是否需要引入 Redis？', source: src('session:two') },
    ]
    const c1 = captureKnowledge(root, { items })
    assert.equal(c1.added.length, 2)
    const c2 = captureKnowledge(root, { items })
    assert.deepEqual(c2.added, [])
    assert.equal(c2.duplicates.length, 2)
    assert.throws(() => captureKnowledge(root, { items: Array.from({ length: 21 }, (_, i) => ({ text: `item ${i}`, source: src(`x:${i}`) })) }), /最多 20/)
    assert.throws(() => captureKnowledge(root, { items: [{ text: 'no source' }] }), /来源/)
    const listed = consolidateKnowledge(root, { action: 'list' })
    assert.equal(listed.pending, 2)
    assert.ok(Array.isArray(listed.candidates[0].similarFacts))
    const [factCand, questionCand] = c1.added
    const resolved = consolidateKnowledge(root, {
      action: 'resolve',
      decisions: [
        { candidateId: factCand, action: 'create', reason: 'accepted' },
        { candidateId: questionCand, action: 'defer', reason: 'needs user' },
      ],
    })
    assert.equal(resolved.results.length, 2)
    assert.equal(resolved.created.facts.length, 1)
    const list2 = consolidateKnowledge(root, { action: 'list' })
    assert.equal(list2.pending, 0)
    assert.equal((await searchKnowledge(root, { query: 'Web', mode: 'fts' })).total, 1)
    // resolve of a deferred candidate by merge attaches its source to an existing fact.
    const f = (await searchKnowledge(root, { query: 'Web', mode: 'fts' })).results[0]
    const deferred = { candidateId: questionCand, action: 'merge' }
    // question has no payload.fact, so only status resolution happens; verify unknown candidate and invalid action guards.
    assert.ok(consolidateKnowledge(root, { action: 'resolve', decisions: [deferred] }).results.length === 0)
    assert.throws(() => consolidateKnowledge(root, { action: 'resolve', decisions: [{ candidateId: 'cand_missing', action: 'reject' }] }), /不存在/)
    assert.ok(f.id)
    const pendingNew = captureKnowledge(root, { items: [{ kind: 'question', text: '用于非法动作校验的待审核项？', source: src('q:1') }] }).added[0]
    assert.throws(() => consolidateKnowledge(root, { action: 'resolve', decisions: [{ candidateId: pendingNew, action: 'bogus' }] }), /未知候选决定/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('consolidate resolve guards batches, supports dryRun and enforces the 100-decision cap', () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const first = captureKnowledge(root, { items: Array.from({ length: 20 }, (_, i) => ({ kind: 'question', text: `批量候选 ${i}`, source: src(`batch:${i}`) })) })
    const second = captureKnowledge(root, { items: [{ kind: 'question', text: '批量候选 20', source: src('batch:20') }] })
    const decisions = [...first.added, ...second.added].map((candidateId) => ({ candidateId, action: 'reject', reason: 'batch' }))
    assert.equal(decisions.length, 21)
    assert.throws(() => consolidateKnowledge(root, { action: 'resolve', decisions }), (e) => e.code === 'CONFIRM_REQUIRED')
    const dry = consolidateKnowledge(root, { action: 'resolve', decisions, dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.results.length, 21)
    assert.equal(consolidateKnowledge(root, { action: 'list', limit: 100 }).pending, 21)
    const applied = consolidateKnowledge(root, { action: 'resolve', decisions, confirm: true })
    assert.equal(applied.results.length, 21)
    assert.equal(consolidateKnowledge(root, { action: 'list', limit: 100 }).pending, 0)
    assert.throws(() => consolidateKnowledge(root, { action: 'resolve', decisions: Array.from({ length: 101 }, (_, i) => ({ candidateId: `cand_${i}`, action: 'reject' })) }), /最多 100/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('soft-merging entities migrates facts, links, aliases and records one audit with dryRun/confirm guards', () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const target = writeKnowledge(root, makeFact({ type: 'concept', name: '目标实体' }, 'is', '目标', { source: src('m:1') }))
    const source = writeKnowledge(root, makeFact({ type: 'concept', name: '来源实体' }, 'defined_as', '来源事实', { source: src('m:2') }))
    const other = writeKnowledge(root, makeFact({ type: 'concept', name: '关联实体' }, 'is', '关联', { source: src('m:3') }))
    const sourceEntity = source.entities[0]
    const targetEntity = target.entities[0]
    const otherEntity = other.entities[0]
    writeKnowledge(root, { links: [{ from: { type: 'entity', id: sourceEntity }, relation: 'related_to', to: { type: 'entity', id: otherEntity } }] })
    const payload = { targetId: targetEntity, sourceIds: [sourceEntity] }
    assert.throws(() => mergeEntities(root, payload), (e) => e.code === 'CONFIRM_REQUIRED')
    assert.throws(() => mergeEntities(root, { ...payload, sourceIds: [targetEntity] }), /不能出现在/)
    assert.throws(() => mergeEntities(root, { ...payload, sourceIds: [] }), /sourceIds/)
    const sourceFact = source.facts[0]
    const dry = mergeEntities(root, { ...payload, dryRun: true })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.merged[0].moved.facts, 1)
    assert.equal(getKnowledge(root, { id: sourceEntity }).entity.status, 'active')
    assert.equal(getKnowledge(root, { entity: { id: targetEntity } }).facts.length, 1)
    const applied = mergeEntities(root, { ...payload, confirm: true, reason: 'duplicate concept' })
    assert.equal(applied.merged[0].mergedInto, targetEntity)
    const oldEntity = getKnowledge(root, { id: sourceEntity, include: ['aliases', 'links', 'history'] })
    assert.equal(oldEntity.entity.status, 'merged')
    assert.deepEqual(oldEntity.aliases, [])
    const gotSource = getKnowledge(root, { id: sourceFact, include: ['history'] })
    assert.equal(gotSource.fact.status, 'active')
    const canonical = getKnowledge(root, { id: targetEntity, include: ['aliases', 'links', 'history'], relationDepth: 1 })
    assert.equal(canonical.facts.length, 2)
    assert.equal(canonical.aliases.includes('来源实体'), true)
    assert.equal(canonical.facts.some((f) => f.id === sourceFact), true)
    assert.ok(canonical.links.some((l) => l.fromId === targetEntity || l.toId === targetEntity))
    assert.ok(canonical.audit.some((a) => a.action === 'entity.merge' && a.after.mergedInto === targetEntity))
    // Merging a non-existent or different-type entity is rejected inside the transaction.
    const factEntity = writeKnowledge(root, makeFact({ type: 'fact', name: '异类实体' }, 'is', '异类', { source: src('m:4') }))
    assert.throws(() => mergeEntities(root, { targetId: targetEntity, sourceIds: [factEntity.entities[0]], confirm: true }), /同类型/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('embedding client, vector reindex, hybrid search, model mismatch and FTS fallback', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    writeKnowledge(root, makeFact({ type: 'decision', name: 'SQLite 内核' }, 'decision', '自研嵌入式内核', { source: src('e:1') }))
    writeKnowledge(root, makeFact({ type: 'decision', name: '数据库' }, 'decision', 'PostgreSQL 备选', { source: src('e:2') }))
    const cfg = normalizeEmbeddingConfig({ baseUrl: 'http://embed.test/v1', apiKey: 'sk-secret', model: 'm-v1', dimensions: '' })
    assert.equal(cfg.dimensions, null)
    assert.throws(() => normalizeEmbeddingConfig({ baseUrl: 'http://x', model: 'm', dimensions: '0' }), /正整数/)
    assert.equal(normalizeEmbeddingConfig({ model: 'm' }), null)
    // HTTP status mapping.
    await assert.rejects(() => embedTexts(cfg, ['x'], { fetchImpl: async () => ({ ok: false, status: 401, async text() { return '{"error":{"message":"bad key"}}' } }) }), (e) => e.code === 'EMBEDDING_AUTH' && /bad key/.test(e.message))
    await assert.rejects(() => embedTexts({ ...cfg, dimensions: 8 }, ['x'], { fetchImpl: async () => ({ ok: true, status: 200, async text() { return JSON.stringify({ data: [{ embedding: [1, 2, 3] }] }) } }) }), (e) => e.code === 'DIMENSIONS_MISMATCH')
    const { fetchImpl, calls } = fakeEmbedding()
    await assert.rejects(() => reindexKnowledge(root, { action: 'embeddings' }, {}), (e) => e.code === 'CONFIG_REQUIRED')
    const rebuilt = await reindexKnowledge(root, { action: 'rebuild', confirm: true }, { embedding: cfg, fetchImpl })
    assert.equal(rebuilt.failed, 0)
    assert.equal(rebuilt.embedded, 2)
    assert.equal(rebuilt.pinnedModel, 'm-v1')
    assert.equal(rebuilt.pinnedDim, 4)
    assert.equal(calls.length, 1)
    const hybrid = await searchKnowledge(root, { query: 'SQLite 内核', mode: 'hybrid', limit: 5 }, { embedding: cfg, fetchImpl })
    assert.equal(hybrid.vector.status, 'ready')
    assert.equal(hybrid.results[0].value, '自研嵌入式内核')
    assert.equal(hybrid.results[0].matchedBy, 'both')
    // FTS-only mode does not call the embedding endpoint.
    const before = calls.length
    const fts = await searchKnowledge(root, { query: 'SQLite 内核', mode: 'fts' }, { embedding: cfg, fetchImpl })
    assert.equal(calls.length, before)
    assert.equal(fts.vector.status, 'disabled')
    // Another model yields model_mismatch but FTS fallback still returns results.
    const mismatched = await searchKnowledge(root, { query: 'SQLite 内核', mode: 'hybrid' }, { embedding: { ...cfg, model: 'm-v2' }, fetchImpl })
    assert.equal(mismatched.vector.status, 'model_mismatch')
    assert.ok(mismatched.total >= 1)
    await assert.rejects(() => reindexKnowledge(root, { action: 'embeddings' }, { embedding: { ...cfg, model: 'm-v2' }, fetchImpl }), (e) => e.code === 'MODEL_MISMATCH')
    await assert.rejects(() => reindexKnowledge(root, { action: 'rebuild' }, { embedding: cfg, fetchImpl }), /confirm/)
    const status = await reindexKnowledge(root, { action: 'status' })
    assert.equal(status.counts.ready, 2)
    assert.equal(status.pinnedDim, 4)
    assert.equal(status.vector.loaded, true)
    // Entry without an explicit dimension is inferred from the first response.
    const root2 = tmpRoot()
    try {
      initKnowledge(root2)
      writeKnowledge(root2, makeFact({ type: 'concept', name: '维度推断' }, 'is', '测试', { source: src('d:1') }))
      const inferred = await reindexKnowledge(root2, { action: 'rebuild', confirm: true }, { embedding: { ...cfg, dimensions: null }, fetchImpl })
      assert.equal(inferred.pinnedDim, 4)
      assert.equal(inferred.embedded, 1)
    } finally { rmSync(root2, { recursive: true, force: true }) }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('embeddings retry 5xx once and fail closed on a second 5xx', async () => {
  const cfg = { baseUrl: 'http://embed.test/v1', model: 'm', apiKey: '' }
  let n = 0
  const okFetch = async () => ({ ok: true, status: 200, async text() { n++; return JSON.stringify({ data: [{ embedding: [1, 2] }] }) } })
  const vec = await embedTexts(cfg, ['a'], { fetchImpl: okFetch })
  assert.deepEqual(vec, [[1, 2]])
  assert.equal(n, 1)
  let calls = 0
  const failFetch = async () => { calls++; return { ok: false, status: 503, async text() { return 'unavailable' } } }
  await assert.rejects(() => embedTexts(cfg, ['a'], { fetchImpl: failFetch }), (e) => e.code === 'EMBEDDING_HTTP')
  assert.equal(calls, 2)
})

test('hybrid search lazily fills missing vectors without blocking FTS when the endpoint fails', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    writeKnowledge(root, makeFact({ type: 'decision', name: 'SQLite 内核' }, 'decision', '自研嵌入式内核', { source: src('l:1') }))
    writeKnowledge(root, makeFact({ type: 'decision', name: '数据库' }, 'decision', 'PostgreSQL 备选', { source: src('l:2') }))
    const cfg = normalizeEmbeddingConfig({ baseUrl: 'http://embed.test/v1', apiKey: '', model: 'lazy-v1', dimensions: null })
    const { fetchImpl, calls } = fakeEmbedding()
    const first = await searchKnowledge(root, { query: 'SQLite 内核', mode: 'auto', limit: 5 }, { embedding: cfg, fetchImpl })
    assert.equal(first.meta.lazyBackfill.embedded, 2)
    assert.equal(first.meta.lazyBackfill.attempted, 2)
    assert.equal(first.meta.embeddingModel, 'lazy-v1')
    assert.equal(first.vector.status, 'ready')
    assert.equal(first.results[0].value, '自研嵌入式内核')
    assert.equal(first.results[0].matchedBy, 'both')
    assert.equal(calls.length, 2) // one batch for facts + one query embedding
    const second = await searchKnowledge(root, { query: 'SQLite 内核', mode: 'hybrid', limit: 5 }, { embedding: { ...cfg, dimensions: 4 }, fetchImpl })
    assert.equal(second.meta.lazyBackfill.embedded, 0)
    assert.equal(second.meta.lazyBackfill.attempted, 0)
    assert.equal(calls.length, 3)
    const status = await reindexKnowledge(root, { action: 'status' })
    assert.equal(status.counts.ready, 2)
    const fts = await searchKnowledge(root, { query: 'SQLite 内核', mode: 'fts' }, { embedding: cfg, fetchImpl })
    assert.equal(fts.meta.lazyBackfill, null)
    assert.equal(calls.length, 3)
  } finally { rmSync(root, { recursive: true, force: true }) }
  const root2 = tmpRoot()
  try {
    initKnowledge(root2)
    writeKnowledge(root2, makeFact({ type: 'decision', name: 'SQLite 内核' }, 'decision', '自研嵌入式内核', { source: src('l:3') }))
    const cfg = normalizeEmbeddingConfig({ baseUrl: 'http://embed.test/v1', apiKey: '', model: 'lazy-v2', dimensions: null })
    let failedCalls = 0
    const failingFetch = async () => {
      failedCalls += 1
      return { ok: false, status: 503, async text() { return 'unavailable' } }
    }
    const degraded = await searchKnowledge(root2, { query: 'SQLite 内核', mode: 'hybrid', limit: 5 }, { embedding: cfg, fetchImpl: failingFetch, lazyEmbedTimeoutMs: 2000 })
    assert.equal(degraded.ok, true)
    assert.equal(degraded.meta.lazyBackfill.embedded, 0)
    assert.ok(degraded.meta.lazyBackfill.error)
    assert.equal(degraded.results.length, 1)
    assert.equal(degraded.vector.status, 'degraded')
    assert.ok(failedCalls >= 2) // retry once, then degrade
    const conn = openKnowledgeDb(root2)
    try {
      const rows = conn.db.prepare("SELECT status FROM vector_state").all()
      assert.equal(rows.length, 1)
      assert.equal(rows[0].status, 'failed')
    } finally { conn.close() }
  } finally { rmSync(root2, { recursive: true, force: true }) }
})

test('export is deterministic, supports history and entity filters; import-docs only queues candidates', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    writeKnowledge(root, makeFact({ type: 'decision', name: '知识库形态' }, 'decision', '单文件 SQLite', { source: src('x:1') }))
    writeKnowledge(root, makeFact({ type: 'decision', name: '知识库形态' }, 'decision', 'PostgreSQL 服务', { mode: 'supersede', source: src('x:2') }))
    const outDir = join(root, 'export-out')
    const e1 = exportKnowledge(root, { out: outDir, scope: 'active' })
    assert.equal(e1.relative, 'export-out/knowledge-export.md')
    const first = readFileSync(join(root, 'export-out', 'knowledge-export.md'), 'utf8')
    const e2 = exportKnowledge(root, { out: 'export-out/knowledge-export.md', scope: 'active' })
    const second = readFileSync(join(root, 'export-out', 'knowledge-export.md'), 'utf8')
    assert.equal(first, second)
    assert.equal(e1.bytes, e2.bytes)
    assert.match(first, /PostgreSQL 服务/)
    assert.doesNotMatch(first, /单文件 SQLite/)
    const all = exportKnowledge(root, { out: join(root, 'all.md'), scope: 'all', includeSources: false })
    const allText = readFileSync(all.out, 'utf8')
    assert.match(allText, /PostgreSQL 服务/)
    assert.match(allText, /单文件 SQLite/)
    assert.match(allText, /\[superseded\]/)
    assert.doesNotMatch(allText, /\[来源/)
    assert.throws(() => exportKnowledge(root, {}), /需要 out/)
    // Docs import: ignore build dirs, produce doc_import candidates, never direct facts.
    const docs = join(root, 'docs')
    mkdirSync(join(docs, '.vitepress'), { recursive: true })
    mkdirSync(join(docs, 'sub'), { recursive: true })
    writeFileSync(join(docs, 'guide.md'), '# 知识治理\n\n这是关于知识治理的决策与背景说明，需要至少一段足够长的正文。\n\n## 决策记录\n\n采用单文件 SQLite 作为知识库内核。\n')
    writeFileSync(join(docs, '.vitepress', 'config.md'), '# ignored\n')
    writeFileSync(join(docs, 'sub', 'note.md'), '没有标题但正文超过二十个字符，仅用于测试导入。')
    const dry = importDocsKnowledge(root, [docs], { dryRun: true })
    assert.ok(dry.candidates >= 2)
    assert.equal(dry.files, 2)
    assert.equal(dry.added.length, dry.candidates)
    assert.equal(consolidateKnowledge(root, { action: 'list' }).pending, 0)
    const imported = importDocsKnowledge(root, [docs])
    assert.ok(imported.added.length >= 2)
    assert.equal(imported.duplicates.length, 0)
    const again = importDocsKnowledge(root, [docs])
    assert.equal(again.added.length, 0)
    assert.equal(again.duplicates.length, imported.added.length)
    const pending = consolidateKnowledge(root, { action: 'list', limit: 50 })
    assert.ok(pending.candidates.every((c) => c.kind === 'doc_import' && c.source.kind === 'file'))
    assert.equal((await searchKnowledge(root, { query: '单文件', mode: 'fts', includeHistory: true })).total, 1)
    assert.throws(() => importDocsKnowledge(root, []), /至少一个/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('purge requires confirmation and removes all knowledge including vector rows', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    writeKnowledge(root, makeFact({ type: 'concept', name: '清理' }, 'is', '待清理', { source: src('p:1') }))
    assert.throws(() => purgeKnowledge(root, {}), /confirm|确认/)
    const out = purgeKnowledge(root, { confirm: true })
    assert.deepEqual(out.purged, { entities: 1, facts: 1, candidates: 0 })
    assert.equal(out.auditRetained, true)
    assert.ok(existsSync(join(root, '.agents', 'knowledge', 'knowledge.db')))
    assert.equal((await searchKnowledge(root, { query: '清理', mode: 'fts' })).total, 0)
    const status = await reindexKnowledge(root, { action: 'status' })
    assert.equal(status.counts.facts, 0)
    const conn = openKnowledgeDb(root)
    try {
      const audit = conn.db.prepare('SELECT action, before, after FROM audit_log').all()
      assert.equal(audit.length, 1)
      assert.equal(audit[0].action, 'purge')
      assert.equal(JSON.parse(audit[0].after).auditRetained, true)
    } finally { conn.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('search normalises full-width/case queries, supports optional rerank, and status reports location/time', async () => {
  const root = tmpRoot()
  try {
    initKnowledge(root)
    const first = writeKnowledge(root, makeFact({ type: 'decision', name: 'SQLite 内核' }, 'decision', 'Self-Hosted Engine', { source: src('n:1') }))
    const second = writeKnowledge(root, makeFact({ type: 'decision', name: '数据库' }, 'decision', 'PostgreSQL 备选', { source: src('n:2') }))
    const id1 = first.facts[0]
    const id2 = second.facts[0]
    // FTS index and queries share NFKC + lowercase normalisation.
    const full = await searchKnowledge(root, { query: 'ＳＥＬＦ-ＨＯＳＴＥＤ', mode: 'fts', limit: 5 })
    assert.deepEqual(full.results.map((row) => row.id), [id1])
    const ascii = await searchKnowledge(root, { query: 'ｓｑｌｉｔｅ', mode: 'fts', limit: 5 })
    assert.ok(ascii.results.some((row) => row.id === id1))
    // Short CJK terms use the fallback with the same normalisation.
    const short = await searchKnowledge(root, { query: '内核', mode: 'fts', limit: 5 })
    assert.ok(short.results.some((row) => row.id === id1))
    // The optional hook receives fused candidates with score/matchedBy and may reorder them.
    let seen = []
    const reranked = await searchKnowledge(root, { query: 'SQLite 数据库', mode: 'fts', limit: 2 }, {
      rerank: async (query, candidates) => { seen = candidates; return candidates.slice().reverse() },
    })
    assert.equal(seen.length, 2)
    assert.ok(seen.some((candidate) => candidate.id === id2))
    assert.ok(seen.every((candidate) => typeof candidate.score === 'number' && ['fts', 'both', 'vector'].includes(candidate.matchedBy)))
    assert.notEqual(seen[0].id, seen[1].id)
    assert.equal(reranked.results[0].id, seen[1].id)
    await assert.rejects(
      () => searchKnowledge(root, { query: 'SQLite', mode: 'fts' }, { rerank: async () => ['missing'] }),
      (err) => err.code === 'INVALID_ARGS',
    )
    const before = await reindexKnowledge(root, { action: 'status' })
    assert.equal(before.root, root)
    assert.match(before.dbPath, /knowledge\.db$/)
    assert.equal(before.lastIndexedAt, null)
    const cfg = normalizeEmbeddingConfig({ baseUrl: 'http://embed.test/v1', model: 'm-v1', dimensions: '' })
    const { fetchImpl } = fakeEmbedding()
    const rebuilt = await reindexKnowledge(root, { action: 'rebuild', confirm: true }, { embedding: cfg, fetchImpl })
    assert.equal(rebuilt.root, root)
    assert.match(rebuilt.dbPath, /knowledge\.db$/)
    assert.ok(rebuilt.lastIndexedAt)
    const after = await reindexKnowledge(root, { action: 'status' })
    assert.equal(after.root, root)
    assert.equal(after.dbPath, rebuilt.dbPath)
    assert.equal(after.lastIndexedAt, rebuilt.lastIndexedAt)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
