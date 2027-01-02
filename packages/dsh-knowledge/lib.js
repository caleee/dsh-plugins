/**
 * @caleee/dsh-knowledge — shared kernel for the DSH plugin, CLI and tests.
 *
 * One project-local SQLite database (`.agents/knowledge/knowledge.db`) holds:
 * entities, bi-temporal facts, sources, semantic links, candidate inbox, audit log, FTS5
 * indexes and (when available) sqlite-vec embeddings. The plugin and CLI intentionally
 * share every function in this module.
 */
import { DatabaseSync } from 'node:sqlite'
import * as sqliteVec from 'sqlite-vec'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

export const SCHEMA_VERSION = 2
export const KNOWLEDGE_DIR_REL = '.agents/knowledge'
export const KNOWLEDGE_DB_REL = `${KNOWLEDGE_DIR_REL}/knowledge.db`
export const MAX_EXCERPT = 500
export const MAX_CAPTURE_ITEMS = 20
export const SOURCE_KINDS = ['session', 'message', 'file', 'url', 'command', 'plan', 'commit', 'doc-import', 'codegraph', 'manual']
export const LINK_RELATIONS = ['decided_by', 'depends_on', 'part_of', 'implements', 'constrains', 'supersedes', 'contradicts', 'related_to', 'superseded_by', 'explains', 'verified_by']
export const EMBEDDING_TEXT_VERSION = 1

export class KnowledgeError extends Error {
  constructor(message, code = 'KNOWLEDGE_ERROR') {
    super(message)
    this.name = 'KnowledgeError'
    this.code = code
  }
}

export function nowIso() { return new Date().toISOString() }
function uid(prefix) { return `${prefix}_${randomUUID()}` }
export function sha256(value) { return createHash('sha256').update(String(value)).digest('hex') }
function json(value) { return JSON.stringify(value) }
function parseJson(value, fallback = null) { try { return value ? JSON.parse(value) : fallback } catch { return fallback } }
function safeString(value) { return value == null ? '' : String(value) }
/** Shared query/index normalisation for FTS5 and short-query fallback matching. */
export function normalizeSearchText(value) {
  return safeString(value).normalize('NFKC').toLowerCase()
}

// ---------------------------------------------------------------------------
// Paths and project gating
// ---------------------------------------------------------------------------

export function normalizeProjectList(raw) {
  let value = raw
  if (value && typeof value === 'object' && typeof value.get === 'function') value = value.get()
  if (typeof value === 'string') value = [value]
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (!text) continue
    const abs = resolve(text)
    if (!out.includes(abs)) out.push(abs)
  }
  return out
}
export const normalizeEnabledProjects = normalizeProjectList

function canonicalPath(value) {
  const abs = resolve(value)
  try { return realpathSync(abs) } catch { return abs }
}

export function isPathWithin(base, target) {
  if (typeof base !== 'string' || typeof target !== 'string' || !base || !target) return false
  const b = resolve(base)
  const t = resolve(target)
  return t === b || t.startsWith(b.endsWith(sep) ? b : `${b}${sep}`)
}

export function isProjectEnabled(cwd, projects) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false
  const list = normalizeProjectList(projects)
  if (!list.length) return false
  const c = canonicalPath(cwd)
  return list.some((entry) => {
    const p = canonicalPath(entry)
    return isPathWithin(p, c) || isPathWithin(entry, resolve(cwd)) || isPathWithin(p, resolve(cwd))
  })
}

export function dbPathFor(root) { return join(resolve(root), KNOWLEDGE_DIR_REL, 'knowledge.db') }

/** Walk upward from startDir to find an initialized project database. Returns null when none. */
export function findExistingKnowledgeRoot(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null
  let dir = resolve(startDir)
  for (;;) {
    if (existsSync(dbPathFor(dir))) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// ---------------------------------------------------------------------------
// SQLite schema and connection
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL COLLATE NOCASE,
  summary TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','merged','archived')),
  merged_into_id TEXT REFERENCES entities(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(type, name)
);
CREATE TABLE IF NOT EXISTS entity_aliases (
  entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  alias TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY(alias, entity_id)
);
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  predicate TEXT NOT NULL,
  value TEXT NOT NULL,
  detail TEXT,
  confidence REAL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','contested','superseded','retracted')),
  valid_from TEXT,
  valid_to TEXT,
  recorded_at TEXT NOT NULL,
  supersedes_id TEXT REFERENCES facts(id),
  retracted_at TEXT,
  retract_reason TEXT,
  created_by TEXT,
  updated_at TEXT NOT NULL,
  text_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_facts_entity ON facts(entity_id);
CREATE INDEX IF NOT EXISTS idx_facts_status ON facts(status);
CREATE INDEX IF NOT EXISTS idx_facts_recorded ON facts(recorded_at);
CREATE INDEX IF NOT EXISTS idx_facts_predicate ON facts(entity_id, predicate);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  locator TEXT NOT NULL,
  title TEXT,
  excerpt TEXT,
  content_hash TEXT,
  fetched_at TEXT NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0,
  stale_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_sources_locator ON sources(kind, locator);
CREATE INDEX IF NOT EXISTS idx_sources_hash ON sources(content_hash);
CREATE TABLE IF NOT EXISTS fact_sources (
  fact_id TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id),
  PRIMARY KEY(fact_id, source_id)
);
CREATE TABLE IF NOT EXISTS links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_type TEXT NOT NULL CHECK(from_type IN ('entity','fact')),
  from_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  to_type TEXT NOT NULL CHECK(to_type IN ('entity','fact')),
  to_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT,
  UNIQUE(from_type, from_id, relation, to_type, to_id)
);
CREATE INDEX IF NOT EXISTS idx_links_from ON links(from_type, from_id);
CREATE INDEX IF NOT EXISTS idx_links_to ON links(to_type, to_id);
CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved','rejected','deferred')),
  payload TEXT NOT NULL,
  text TEXT NOT NULL,
  source_kind TEXT,
  source_locator TEXT,
  source_excerpt TEXT,
  source_hash TEXT,
  dedupe_key TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  resolved_at TEXT,
  resolution TEXT,
  resolved_by TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_candidates_status ON candidates(status);
CREATE INDEX IF NOT EXISTS idx_candidates_dedupe ON candidates(dedupe_key);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  before TEXT,
  after TEXT,
  reason TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vector_state (
  fact_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  model TEXT,
  dimension INTEGER,
  text_hash TEXT,
  error TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vec_rows (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  fact_id TEXT UNIQUE NOT NULL,
  text_hash TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS facts_fts USING fts5(
  fact_id UNINDEXED, entity_id UNINDEXED, entity_name, predicate, value, detail,
  tokenize='trigram'
);
CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(
  entity_id UNINDEXED, name, type, summary,
  tokenize='trigram'
);
`

export function getMeta(db) {
  const out = {}
  for (const row of db.prepare('SELECT key, value FROM meta').all()) out[row.key] = row.value
  return out
}
export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(value))
}

function applySchema(db) {
  db.exec(SCHEMA_SQL)
}

function vectorDim(db) {
  const raw = getMeta(db).embedding_dim
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

function ensureVecTable(db, dim) {
  if (!db.__knowledgeVectorLoaded) throw new KnowledgeError('sqlite-vec 扩展未加载，无法创建向量表', 'VECTOR_UNAVAILABLE')
  if (!Number.isInteger(dim) || dim <= 0) throw new KnowledgeError(`无效的向量维度：${dim}`, 'DIMENSIONS_INVALID')
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS vec_facts USING vec0(embedding float[${dim}])`)
}

export function openKnowledgeDb(root, { create = false } = {}) {
  const projectRoot = resolve(root)
  const dbPath = dbPathFor(projectRoot)
  const existed = existsSync(dbPath)
  if (!create && !existed) {
    throw new KnowledgeError(`知识库尚未初始化：${dbPath}（先运行 knowledge init，或在插件里首次写入/初始化）`, 'NOT_INITIALIZED')
  }
  mkdirSync(dirname(dbPath), { recursive: true })
  let db
  try { db = new DatabaseSync(dbPath, { allowExtension: true }) } catch (err) {
    throw new KnowledgeError(`无法打开 SQLite：${sanitizeError(err)}`, 'DB_OPEN_FAILED')
  }
  try {
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('PRAGMA foreign_keys=ON')
    db.exec('PRAGMA busy_timeout=5000')
    let vector = { loaded: false, error: null }
    try { sqliteVec.load(db); vector.loaded = true } catch (err) { vector.error = sanitizeError(err) }
    db.__knowledgeVectorLoaded = vector.loaded
    applySchema(db)
    const meta = getMeta(db)
    const schemaVersion = Number(meta.schema_version || 0)
    if (schemaVersion > SCHEMA_VERSION) {
      throw new KnowledgeError(`知识库 schema_version=${meta.schema_version} 高于当前支持的 ${SCHEMA_VERSION}`, 'SCHEMA_TOO_NEW')
    }
    if (!meta.schema_version) setMeta(db, 'schema_version', SCHEMA_VERSION)
    else if (schemaVersion < SCHEMA_VERSION) rebuildSearchIndexes(db)
    if (!meta.created_at) setMeta(db, 'created_at', nowIso())
    if (vector.loaded) {
      const dim = vectorDim(db)
      if (dim) {
        try { ensureVecTable(db, dim) } catch (err) { vector.loaded = false; vector.error = sanitizeError(err); db.__knowledgeVectorLoaded = false }
      }
    }
    return { db, root: projectRoot, dbPath, vector, close: () => { try { db.close() } catch {} } }
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }
}

export function initKnowledge(root) {
  const projectRoot = resolve(root || process.cwd())
  const conn = openKnowledgeDb(projectRoot, { create: true })
  conn.close()
  return { ok: true, root: projectRoot, dbPath: dbPathFor(projectRoot) }
}

function withConn(root, opts, fn) {
  const conn = openKnowledgeDb(root, opts)
  try { return fn(conn) } finally { conn.close() }
}

function sanitizeError(err) {
  let text = String(err?.message ?? err ?? 'unknown error')
  // Never echo credential-looking bearer tokens or URLs with embedded credentials.
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
  text = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@')
  return text
}

// ---------------------------------------------------------------------------
// Sources, audit, low-level helpers
// ---------------------------------------------------------------------------

function normalizeSource(input) {
  if (typeof input === 'string' && input.trim()) input = { kind: 'manual', locator: input.trim() }
  if (!input || typeof input !== 'object') throw new KnowledgeError('事实与候选必须带来源（kind + locator）', 'SOURCE_REQUIRED')
  const kind = safeString(input.kind).trim()
  const locator = safeString(input.locator).trim()
  if (!kind || !locator) throw new KnowledgeError('来源缺少 kind 或 locator', 'SOURCE_REQUIRED')
  const rawExcerpt = input.excerpt == null ? null : safeString(input.excerpt).trim()
  const excerpt = rawExcerpt && Array.from(rawExcerpt).length > MAX_EXCERPT ? Array.from(rawExcerpt).slice(0, MAX_EXCERPT).join('') : rawExcerpt
  const title = input.title == null ? null : safeString(input.title).trim() || null
  const fetchedAt = input.fetched_at ? String(input.fetched_at) : nowIso()
  const contentHash = sha256(`${kind}\u0000${locator}\u0000${excerpt ?? ''}`)
  return { kind, locator, title, excerpt, fetchedAt, contentHash, stale: input.stale ? 1 : 0, staleReason: input.stale_reason ?? null }
}

function ensureSource(db, input, now = nowIso()) {
  const source = normalizeSource(input)
  const existing = db.prepare('SELECT * FROM sources WHERE content_hash=? LIMIT 1').get(source.contentHash)
  if (existing) return existing.id
  const id = uid('src')
  db.prepare(`INSERT INTO sources(id, kind, locator, title, excerpt, content_hash, fetched_at, stale, stale_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, source.kind, source.locator, source.title, source.excerpt, source.contentHash, source.fetchedAt, source.stale, source.staleReason)
  return id
}

function addAudit(db, { actor = 'agent', action, targetType = null, targetId = null, before = null, after = null, reason = null, at = nowIso() }) {
  db.prepare(`INSERT INTO audit_log(at, actor, action, target_type, target_id, before, after, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(at, actor, action, targetType, targetId,
    before == null ? null : json(before), after == null ? null : json(after), reason)
}

function normalizeName(value) { return safeString(value).trim() }
function normalizePredicate(value) { return safeString(value).trim().toLowerCase() }
function factEmbeddingText(entityName, predicate, value, detail) {
  return `${entityName} ${predicate}: ${value}${detail ? ` — ${detail}` : ''}`
}
function hashFactText(entityName, predicate, value, detail) { return sha256(factEmbeddingText(entityName, predicate, value, detail)) }

function findEntityByRef(db, ref) {
  if (!ref) return null
  if (typeof ref === 'string') {
    const text = ref.trim()
    if (!text) return null
    const byId = db.prepare('SELECT * FROM entities WHERE id=?').get(text)
    if (byId) return byId
    const byName = db.prepare('SELECT e.* FROM entities e WHERE e.name=? COLLATE NOCASE OR EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id=e.id AND a.alias=? COLLATE NOCASE) ORDER BY e.status=\'active\' DESC, e.updated_at DESC LIMIT 1').get(text, text)
    return byName ?? null
  }
  if (typeof ref === 'object') {
    if (ref.id) {
      const byId = db.prepare('SELECT * FROM entities WHERE id=?').get(String(ref.id))
      if (byId) return byId
    }
    const name = normalizeName(ref.name ?? ref.entityName ?? ref.entity)
    if (!name) return null
    const type = ref.type ? normalizeName(ref.type) : null
    if (type) {
      const exact = db.prepare('SELECT * FROM entities WHERE type=? AND name=? COLLATE NOCASE LIMIT 1').get(type, name)
      if (exact) return exact
    }
    const rows = db.prepare(`SELECT DISTINCT e.* FROM entities e
      LEFT JOIN entity_aliases a ON a.entity_id=e.id
      WHERE (e.name=? COLLATE NOCASE OR a.alias=? COLLATE NOCASE) ${type ? 'AND e.type=?' : ''}
      ORDER BY e.status='active' DESC, e.updated_at DESC LIMIT 2`).all(...(type ? [name, name, type] : [name, name]))
    if (rows.length > 1) throw new KnowledgeError(`实体名 '${name}' 有歧义；请带 type 或 id`, 'ENTITY_AMBIGUOUS')
    return rows[0] ?? null
  }
  return null
}

function factWithEntity(db, factId) {
  return db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f
    JOIN entities e ON e.id=f.entity_id WHERE f.id=?`).get(factId) ?? null
}

function syncFactFts(db, factId, now = nowIso()) {
  const row = factWithEntity(db, factId)
  db.prepare('DELETE FROM facts_fts WHERE fact_id=?').run(factId)
  if (!row) return
  db.prepare('INSERT INTO facts_fts(fact_id, entity_id, entity_name, predicate, value, detail) VALUES (?, ?, ?, ?, ?, ?)')
    .run(row.id, row.entity_id, normalizeSearchText(row.entity_name), normalizeSearchText(row.predicate), normalizeSearchText(row.value), normalizeSearchText(row.detail ?? ''))
}

function syncEntityFts(db, entityId) {
  const row = db.prepare('SELECT * FROM entities WHERE id=?').get(entityId)
  db.prepare('DELETE FROM entities_fts WHERE entity_id=?').run(entityId)
  if (!row) return
  db.prepare('INSERT INTO entities_fts(entity_id, name, type, summary) VALUES (?, ?, ?, ?)')
    .run(row.id, normalizeSearchText(row.name), normalizeSearchText(row.type), normalizeSearchText(row.summary ?? ''))
}

function rebuildSearchIndexes(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec('DELETE FROM facts_fts; DELETE FROM entities_fts;')
    for (const row of db.prepare('SELECT id FROM facts ORDER BY id').all()) syncFactFts(db, row.id)
    for (const row of db.prepare('SELECT id FROM entities ORDER BY id').all()) syncEntityFts(db, row.id)
    setMeta(db, 'schema_version', SCHEMA_VERSION)
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
}

function vectorStateStatus(db, factId) {
  return db.prepare('SELECT * FROM vector_state WHERE fact_id=?').get(factId) ?? null
}

function markVectorState(db, factId, textHash, now = nowIso()) {
  const state = vectorStateStatus(db, factId)
  if (state && state.status === 'ready' && state.text_hash === textHash && state.model === (getMeta(db).embedding_model ?? null)) return
  setVectorState(db, { factId, status: 'pending', model: getMeta(db).embedding_model ?? null, dimension: vectorDim(db), textHash, error: null, now })
}

function setVectorState(db, { factId, status, model = null, dimension = null, textHash = null, error = null, now = nowIso() }) {
  db.prepare(`INSERT INTO vector_state(fact_id, status, model, dimension, text_hash, error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(fact_id) DO UPDATE SET status=excluded.status, model=excluded.model, dimension=excluded.dimension, text_hash=excluded.text_hash, error=excluded.error, updated_at=excluded.updated_at`)
    .run(factId, status, model, dimension, textHash, error ? sanitizeError(error) : null, now)
}

function entitySummary(row) { return row ? { id: row.id, type: row.type, name: row.name, status: row.status, summary: row.summary ?? null } : null }
function factSummary(row) {
  return {
    id: row.id, entity: { id: row.entity_id, name: row.entity_name ?? null, type: row.entity_type ?? null },
    predicate: row.predicate, value: row.value, detail: row.detail ?? null, confidence: row.confidence ?? null,
    status: row.status, validFrom: row.valid_from ?? null, validTo: row.valid_to ?? null,
    recordedAt: row.recorded_at, supersedesId: row.supersedes_id ?? null, retractedAt: row.retracted_at ?? null,
    retractReason: row.retract_reason ?? null, createdAt: row.recorded_at, updatedAt: row.updated_at,
  }
}
function sourceSummary(row) { return { id: row.id, kind: row.kind, locator: row.locator, title: row.title ?? null, excerpt: row.excerpt ?? null, fetchedAt: row.fetched_at, stale: !!row.stale, staleReason: row.stale_reason ?? null } }

// ---------------------------------------------------------------------------
// Entities, facts, links, retract, write batch
// ---------------------------------------------------------------------------

function upsertEntityRow(db, input, { actor, now, result }) {
  if (!input || typeof input !== 'object') throw new KnowledgeError('entity 需要对象（type/name）', 'INVALID_ENTITY')
  const type = normalizeName(input.type || 'concept')
  const name = normalizeName(input.name)
  if (!name) throw new KnowledgeError('entity.name 必填', 'INVALID_ENTITY')
  let existing = input.id ? db.prepare('SELECT * FROM entities WHERE id=?').get(String(input.id)) : null
  if (!existing) existing = db.prepare('SELECT * FROM entities WHERE type=? AND name=? COLLATE NOCASE').get(type, name)
  const summary = input.summary == null ? undefined : safeString(input.summary)
  let id
  if (existing) {
    id = existing.id
    const nextSummary = summary === undefined ? existing.summary : summary
    if (nextSummary !== existing.summary) {
      db.prepare('UPDATE entities SET summary=?, updated_at=? WHERE id=?').run(nextSummary, now, id)
      syncEntityFts(db, id)
      addAudit(db, { actor, action: 'entity.update', targetType: 'entity', targetId: id, before: { summary: existing.summary }, after: { summary: nextSummary }, at: now })
      result.updatedEntities.push(id)
    } else if (!result.entities.includes(id)) {
      result.entities.push(id)
    }
  } else {
    id = input.id ? String(input.id) : uid('ent')
    db.prepare('INSERT INTO entities(id, type, name, summary, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, type, name, summary ?? null, 'active', now, now)
    syncEntityFts(db, id)
    addAudit(db, { actor, action: 'entity.create', targetType: 'entity', targetId: id, after: { type, name, summary: summary ?? null }, at: now })
    result.entities.push(id)
    result.created.entities.push(id)
  }
  const aliases = input.aliases ?? input.alias ?? []
  for (const aliasRaw of (Array.isArray(aliases) ? aliases : [aliases])) {
    const alias = normalizeName(aliasRaw)
    if (!alias) continue
    const exists = db.prepare('SELECT 1 FROM entity_aliases WHERE alias=? COLLATE NOCASE AND entity_id=?').get(alias, id)
    if (!exists) {
      db.prepare('INSERT OR IGNORE INTO entity_aliases(alias, entity_id) VALUES (?, ?)').run(alias, id)
      addAudit(db, { actor, action: 'entity.alias', targetType: 'entity', targetId: id, after: { alias }, at: now })
    }
  }
  // Re-read canonical row so callers see current state.
  return db.prepare('SELECT * FROM entities WHERE id=?').get(id)
}

function resolveEntityForFact(db, fact, payloadEntity, ctx) {
  let ref = fact.entityRef ?? fact.entityId ?? fact.entity_id ?? null
  if (!ref && fact.entity && typeof fact.entity === 'object') ref = fact.entity
  if (!ref && fact.entity && typeof fact.entity === 'string' && fact.entityId) ref = fact.entityId
  if (!ref && payloadEntity) ref = payloadEntity
  if (!ref && (fact.entityType || fact.entityName)) ref = { type: fact.entityType, name: fact.entityName }
  if (!ref && fact.entity && typeof fact.entity === 'string' && !fact.entityId) ref = fact.entity
  if (!ref) throw new KnowledgeError('fact 需要 entityId 或 entity:{type,name}', 'INVALID_FACT')
  let entity = findEntityByRef(db, ref)
  if (!entity && typeof ref === 'object' && (ref.type || ref.entityType) && (ref.name || ref.entityName)) {
    entity = upsertEntityRow(db, { type: ref.type || ref.entityType, name: ref.name || ref.entityName, summary: ref.summary }, ctx)
  }
  if (!entity) throw new KnowledgeError(`找不到实体：${typeof ref === 'string' ? ref : ref.name ?? ref.id ?? json(ref)}`, 'ENTITY_NOT_FOUND')
  return entity
}

function addFactSources(db, factId, fact, options, ctx) {
  const raw = []
  const provided = fact.sources ?? fact.source
  if (Array.isArray(provided)) raw.push(...provided)
  else if (provided) raw.push(provided)
  if (!raw.length && options.defaultSource) raw.push(options.defaultSource)
  if (!raw.length) throw new KnowledgeError(`事实 ${factId} 缺少来源；请提供 source:{kind,locator,excerpt?}`, 'SOURCE_REQUIRED')
  const ids = []
  for (const source of raw) {
    const sourceId = ensureSource(db, source, ctx.now)
    db.prepare('INSERT OR IGNORE INTO fact_sources(fact_id, source_id) VALUES (?, ?)').run(factId, sourceId)
    if (!ids.includes(sourceId)) ids.push(sourceId)
  }
  return ids
}

function writeFactRow(db, fact, payloadEntity, options, ctx) {
  const entity = resolveEntityForFact(db, fact, payloadEntity, ctx)
  const predicate = normalizePredicate(fact.predicate)
  const value = safeString(fact.value).trim()
  if (!predicate || !value) throw new KnowledgeError('fact 需要 predicate 与 value', 'INVALID_FACT')
  const detail = fact.detail == null ? null : safeString(fact.detail)
  const confidence = fact.confidence == null ? null : Number(fact.confidence)
  if (confidence != null && (Number.isNaN(confidence) || confidence < 0 || confidence > 1)) throw new KnowledgeError('confidence 必须在 0..1', 'INVALID_FACT')
  const mode = String(fact.mode ?? options.mode ?? 'coexist')
  if (!['supersede', 'contested', 'coexist'].includes(mode)) throw new KnowledgeError(`未知 fact mode '${mode}'`, 'INVALID_MODE')
  const textHash = hashFactText(entity.name, predicate, value, detail)
  const existing = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
    WHERE f.entity_id=? AND f.predicate=? AND f.value=? AND f.status IN ('active','contested') LIMIT 1`).get(entity.id, predicate, value)
  if (existing) {
    const sourceIds = addFactSources(db, existing.id, fact, options, ctx)
    let detailUpdated = false
    if (existing.detail == null && detail) {
      const detailHash = hashFactText(entity.name, predicate, value, detail)
      db.prepare('UPDATE facts SET detail=?, updated_at=?, text_hash=? WHERE id=?').run(detail, ctx.now, detailHash, existing.id)
      syncFactFts(db, existing.id, ctx.now)
      markVectorState(db, existing.id, detailHash, ctx.now)
      detailUpdated = true
    }
    addAudit(db, { actor: ctx.actor, action: 'fact.merge', targetType: 'fact', targetId: existing.id, after: { sources: sourceIds, detailUpdated }, at: ctx.now })
    if (!ctx.result.duplicates.includes(existing.id)) ctx.result.duplicates.push(existing.id)
    return existing.id
  }
  const old = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
    WHERE f.entity_id=? AND f.predicate=? AND f.status='active' ORDER BY f.recorded_at DESC, f.id DESC`).all(entity.id, predicate)
  let supersedesId = fact.supersedes_id ?? fact.supersedesId ?? null
  if (mode === 'supersede') {
    const explicit = Array.isArray(fact.supersedes) ? fact.supersedes : (fact.supersedes ? [fact.supersedes] : null)
    const targets = explicit?.length ? db.prepare(`SELECT * FROM facts WHERE id IN (${explicit.map(() => '?').join(',')})`).all(...explicit) : old
    for (const row of targets) {
      if (row.status === 'superseded' || row.status === 'retracted') continue
      db.prepare('UPDATE facts SET status=?, updated_at=? WHERE id=?').run('superseded', ctx.now, row.id)
      if (!supersedesId) supersedesId = row.id
      addAudit(db, { actor: ctx.actor, action: 'fact.supersede', targetType: 'fact', targetId: row.id, before: { status: row.status }, after: { status: 'superseded' }, at: ctx.now })
      if (!ctx.result.updated.includes(row.id)) ctx.result.updated.push(row.id)
    }
  } else if (mode === 'contested') {
    for (const row of old) {
      db.prepare("UPDATE facts SET status='contested', updated_at=? WHERE id=?").run(ctx.now, row.id)
      addAudit(db, { actor: ctx.actor, action: 'fact.contest', targetType: 'fact', targetId: row.id, before: { status: row.status }, after: { status: 'contested' }, at: ctx.now })
      if (!ctx.result.updated.includes(row.id)) ctx.result.updated.push(row.id)
    }
  }
  const id = fact.id ? String(fact.id) : uid('fact')
  const status = fact.status && ['active', 'contested'].includes(fact.status) ? fact.status : (mode === 'contested' ? 'contested' : 'active')
  const recordedAt = fact.recorded_at ?? fact.recordedAt ?? ctx.now
  db.prepare(`INSERT INTO facts(id, entity_id, predicate, value, detail, confidence, status, valid_from, valid_to, recorded_at,
      supersedes_id, created_by, updated_at, text_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, entity.id, predicate, value, detail, confidence, status, fact.valid_from ?? fact.validFrom ?? null, fact.valid_to ?? fact.validTo ?? null,
      recordedAt, supersedesId, ctx.actor, ctx.now, textHash)
  syncFactFts(db, id, ctx.now)
  const sourceIds = addFactSources(db, id, fact, options, ctx)
  markVectorState(db, id, textHash, ctx.now)
  addAudit(db, { actor: ctx.actor, action: 'fact.create', targetType: 'fact', targetId: id, after: { entityId: entity.id, predicate, value, detail, status, sourceIds, supersedesId }, at: ctx.now })
  ctx.result.facts.push(id)
  ctx.result.created.facts.push(id)
  return id
}

function inferNodeType(value) {
  if (typeof value === 'string') {
    if (value.startsWith('fact_')) return 'fact'
    if (value.startsWith('ent_')) return 'entity'
  }
  return null
}

function writeLinkRow(db, link, ctx) {
  if (!link || typeof link !== 'object') throw new KnowledgeError('link 需要对象', 'INVALID_LINK')
  const fromRaw = link.from ?? { type: link.fromType ?? link.from_type, id: link.fromId ?? link.from_id }
  const toRaw = link.to ?? { type: link.toType ?? link.to_type, id: link.toId ?? link.to_id }
  const from = typeof fromRaw === 'string' ? { type: inferNodeType(fromRaw), id: fromRaw } : fromRaw
  const to = typeof toRaw === 'string' ? { type: inferNodeType(toRaw), id: toRaw } : toRaw
  const relation = safeString(link.relation).trim()
  if (!from?.type || !from?.id || !to?.type || !to?.id || !relation) throw new KnowledgeError('link 需要 from/to (type,id) 与 relation', 'INVALID_LINK')
  if (!['entity', 'fact'].includes(from.type) || !['entity', 'fact'].includes(to.type)) throw new KnowledgeError('link 节点类型只能是 entity 或 fact', 'INVALID_LINK')
  const table = from.type === 'entity' ? 'entities' : 'facts'
  if (!db.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(String(from.id))) throw new KnowledgeError(`link 源节点不存在：${from.id}`, 'NOT_FOUND')
  const targetTable = to.type === 'entity' ? 'entities' : 'facts'
  if (!db.prepare(`SELECT 1 FROM ${targetTable} WHERE id=?`).get(String(to.id))) throw new KnowledgeError(`link 目标节点不存在：${to.id}`, 'NOT_FOUND')
  const existing = db.prepare('SELECT * FROM links WHERE from_type=? AND from_id=? AND relation=? AND to_type=? AND to_id=?')
    .get(from.type, String(from.id), relation, to.type, String(to.id))
  if (existing) return existing
  db.prepare('INSERT INTO links(from_type, from_id, relation, to_type, to_id, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(from.type, String(from.id), relation, to.type, String(to.id), ctx.now, ctx.actor)
  const id = db.prepare('SELECT last_insert_rowid() AS id').get().id
  addAudit(db, { actor: ctx.actor, action: 'link.create', targetType: 'link', targetId: String(id), after: { from, relation, to }, at: ctx.now })
  ctx.result.links.push(String(id))
  ctx.result.created.links.push(String(id))
  return db.prepare('SELECT * FROM links WHERE id=?').get(id)
}

function applyWrite(db, payload, options, ctx) {
  const result = ctx.result
  const entities = []
  if (payload.entity) entities.push(...(Array.isArray(payload.entity) ? payload.entity : [payload.entity]))
  if (payload.entities) entities.push(...(Array.isArray(payload.entities) ? payload.entities : [payload.entities]))
  let payloadEntity = null
  for (const entityIn of entities) {
    payloadEntity = upsertEntityRow(db, entityIn, { actor: ctx.actor, now: ctx.now, result })
  }
  if (payloadEntity && !result.entities.includes(payloadEntity.id)) result.entities.push(payloadEntity.id)
  const facts = []
  if (payload.fact) facts.push(...(Array.isArray(payload.fact) ? payload.fact : [payload.fact]))
  if (payload.facts) facts.push(...(Array.isArray(payload.facts) ? payload.facts : [payload.facts]))
  if (facts.length && payloadEntity) {
    for (const fact of facts) if (!fact.entityRef && !fact.entityId && !fact.entity && !fact.entityType && !fact.entityName) fact.entityRef = payloadEntity.id
  }
  for (const fact of facts) writeFactRow(db, fact, payloadEntity, { ...options, mode: fact.mode ?? payload.mode ?? options.mode }, ctx)
  const links = Array.isArray(payload.links) ? payload.links : (payload.links ? [payload.links] : [])
  for (const link of links) writeLinkRow(db, link, ctx)
  const retracts = []
  if (payload.retract) retracts.push(...(Array.isArray(payload.retract) ? payload.retract : [payload.retract]))
  for (const item of retracts) {
    const id = typeof item === 'string' ? item : item?.id
    const reason = typeof item === 'object' && item ? (item.reason ?? null) : null
    if (!id) throw new KnowledgeError('retract 需要事实 id', 'INVALID_RETRACT')
    const row = db.prepare('SELECT * FROM facts WHERE id=?').get(String(id))
    if (!row) throw new KnowledgeError(`找不到事实：${id}`, 'NOT_FOUND')
    if (row.status === 'retracted') continue
    db.prepare("UPDATE facts SET status='retracted', retracted_at=?, retract_reason=?, updated_at=? WHERE id=?").run(ctx.now, reason, ctx.now, String(id))
    addAudit(db, { actor: ctx.actor, action: 'fact.retract', targetType: 'fact', targetId: String(id), before: { status: row.status }, after: { status: 'retracted', reason }, reason, at: ctx.now })
    result.retracted.push(String(id))
    if (!result.updated.includes(String(id))) result.updated.push(String(id))
  }
  return result
}

export function writeKnowledge(root, payload = {}, options = {}) {
  if (!payload || typeof payload !== 'object') throw new KnowledgeError('write payload 必须是对象', 'INVALID_ARGS')
  const retracts = payload.retract ? (Array.isArray(payload.retract) ? payload.retract : [payload.retract]) : []
  if (retracts.length && payload.confirm !== true && options.confirm !== true) {
    throw new KnowledgeError('撤回（retract）会改变事实状态，需要 confirm=true（CLI 用 --yes）', 'CONFIRM_REQUIRED')
  }
  const dryRun = payload.dryRun === true || options.dryRun === true
  const facts = []
  if (payload.fact) facts.push(...(Array.isArray(payload.fact) ? payload.fact : [payload.fact]))
  if (payload.facts) facts.push(...(Array.isArray(payload.facts) ? payload.facts : [payload.facts]))
  const entities = []
  if (payload.entity) entities.push(...(Array.isArray(payload.entity) ? payload.entity : [payload.entity]))
  if (payload.entities) entities.push(...(Array.isArray(payload.entities) ? payload.entities : [payload.entities]))
  if (facts.length + entities.length > 20 && payload.confirm !== true && options.confirm !== true && !dryRun) {
    throw new KnowledgeError('一次写入超过 20 条，需要 confirm=true（CLI 用 --yes）或先用 dryRun=true 预览', 'CONFIRM_REQUIRED')
  }
  const conn = openKnowledgeDb(root)
  const { db } = conn
  const now = nowIso()
  const actor = options.actor ?? 'agent'
  const result = { ok: true, dryRun, created: { entities: [], facts: [], links: [], sources: [] }, entities: [], facts: [], links: [], updatedEntities: [], updated: [], duplicates: [], retracted: [] }
  db.exec('BEGIN IMMEDIATE')
  try {
    applyWrite(db, payload, { defaultSource: options.defaultSource, mode: options.mode ?? payload.mode }, { db, actor, now, result })
    if (dryRun) db.exec('ROLLBACK')
    else db.exec('COMMIT')
    return result
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    if (err instanceof KnowledgeError) throw err
    throw new KnowledgeError(`写入失败：${sanitizeError(err)}`, 'WRITE_FAILED')
  } finally { conn.close() }
}

// ---------------------------------------------------------------------------
// Candidate inbox and agent-led consolidation
// ---------------------------------------------------------------------------

function candidateRowToPublic(row) {
  return {
    id: row.id, kind: row.kind, status: row.status, payload: parseJson(row.payload, {}), text: row.text,
    source: { kind: row.source_kind ?? null, locator: row.source_locator ?? null, excerpt: row.source_excerpt ?? null },
    dedupeKey: row.dedupe_key ?? null, createdAt: row.created_at, createdBy: row.created_by ?? null,
    resolvedAt: row.resolved_at ?? null, resolution: row.resolution ?? null, resolvedBy: row.resolved_by ?? null, reason: row.reason ?? null,
  }
}

function insertCandidate(db, item, options, ctx) {
  if (!item || typeof item !== 'object') throw new KnowledgeError('候选需要对象', 'INVALID_CANDIDATE')
  const kind = safeString(item.kind || 'fact').trim()
  if (!['fact', 'entity', 'relation', 'question', 'doc_import'].includes(kind)) throw new KnowledgeError(`未知候选类型 '${kind}'`, 'INVALID_CANDIDATE')
  const text = safeString(item.text).trim()
  if (!text) throw new KnowledgeError('候选 text 必填', 'INVALID_CANDIDATE')
  if (Array.from(text).length > 2000) throw new KnowledgeError('候选 text 过长（≤2000 字符）', 'INVALID_CANDIDATE')
  const sourceInput = item.source ?? options.defaultSource
  if (!sourceInput) throw new KnowledgeError('候选必须带来源（source:{kind,locator}）', 'SOURCE_REQUIRED')
  const src = normalizeSource(sourceInput)
  const payload = item.payload && typeof item.payload === 'object' ? item.payload : {}
  const dedupeKey = item.dedupeKey ?? sha256(`${kind}\u0000${text}\u0000${src.kind}\u0000${src.locator}`)
  const exists = db.prepare("SELECT * FROM candidates WHERE dedupe_key=? AND status='pending' LIMIT 1").get(dedupeKey)
  if (exists) return { duplicate: true, id: exists.id }
  const id = uid('cand')
  db.prepare(`INSERT INTO candidates(id, kind, status, payload, text, source_kind, source_locator, source_excerpt, source_hash, dedupe_key, created_at, created_by)
    VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, kind, json(payload), text, src.kind, src.locator, src.excerpt, src.contentHash, dedupeKey, ctx.now, ctx.actor)
  addAudit(db, { actor: ctx.actor, action: 'candidate.capture', targetType: 'candidate', targetId: id, after: { kind, text, source: { kind: src.kind, locator: src.locator }, dedupeKey }, at: ctx.now })
  return { duplicate: false, id }
}

export function captureKnowledge(root, payload = {}, options = {}) {
  const items = Array.isArray(payload) ? payload : (Array.isArray(payload.items) ? payload.items : (payload.item ? [payload.item] : []))
  if (!items.length) throw new KnowledgeError('capture 需要 items（最多 20 条）', 'INVALID_ARGS')
  if (items.length > MAX_CAPTURE_ITEMS) throw new KnowledgeError(`capture 一次最多 ${MAX_CAPTURE_ITEMS} 条`, 'TOO_MANY_ITEMS')
  const conn = openKnowledgeDb(root)
  const { db } = conn
  const now = nowIso()
  const actor = options.actor ?? 'agent'
  const result = { ok: true, added: [], duplicates: [], count: 0 }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const item of items) {
      const r = insertCandidate(db, item, { defaultSource: options.defaultSource }, { actor, now })
      if (r.duplicate) result.duplicates.push(r.id)
      else { result.added.push(r.id); result.count++ }
    }
    db.exec('COMMIT')
    return result
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    if (err instanceof KnowledgeError) throw err
    throw new KnowledgeError(`候选入队失败：${sanitizeError(err)}`, 'CAPTURE_FAILED')
  } finally { conn.close() }
}

function similarFactsForText(db, text, limit = 5) {
  const terms = String(text || '').split(/\s+/).map((x) => x.trim()).filter((x) => x.length >= 2).slice(0, 4)
  if (!terms.length) return []
  const out = []
  for (const term of terms) {
    const like = `%${likeEscape(term)}%`
    const rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
      WHERE f.status IN ('active','contested') AND (f.value LIKE ? ESCAPE '\\' OR f.detail LIKE ? ESCAPE '\\' OR e.name LIKE ? ESCAPE '\\')
      ORDER BY f.recorded_at DESC LIMIT ?`).all(like, like, like, limit)
    for (const row of rows) if (!out.some((r) => r.id === row.id)) out.push(row)
    if (out.length >= limit) break
  }
  return out.slice(0, limit).map(factSummary)
}

export function consolidateList(root, { limit = 20 } = {}) {
  return withConn(root, {}, ({ db }) => {
    const n = Math.min(Math.max(Number(limit) || 20, 1), 100)
    const rows = db.prepare("SELECT * FROM candidates WHERE status='pending' ORDER BY created_at ASC, id ASC LIMIT ?").all(n)
    const total = db.prepare("SELECT COUNT(*) AS n FROM candidates WHERE status='pending'").get().n
    const candidates = rows.map((row) => {
      const item = candidateRowToPublic(row)
      return { ...item, similarFacts: similarFactsForText(db, `${item.text}\n${json(item.payload)}`, 5) }
    })
    return { ok: true, action: 'list', total, pending: total, candidates }
  })
}

function resolveCandidateRow(db, candidate, decision, options, ctx) {
  const action = safeString(decision?.action || decision?.decision).trim()
  if (!['create', 'merge', 'supersede', 'reject', 'defer'].includes(action)) throw new KnowledgeError(`未知候选决定 '${action}'`, 'INVALID_DECISION')
  const status = action === 'reject' ? 'rejected' : (action === 'defer' ? 'deferred' : 'resolved')
  const reason = decision.reason ?? null
  const payload = candidate.payload ?? {}
  if (action === 'create' || action === 'merge' || action === 'supersede') {
    const fact = decision.fact ?? payload.fact ?? null
    const entity = decision.entity ?? payload.entity ?? null
    const links = decision.links ?? payload.links ?? []
    const writePayload = {}
    if (entity) writePayload.entity = entity
    if (fact) writePayload.fact = fact
    if (links && (Array.isArray(links) ? links.length : true)) writePayload.links = links
    if (decision.targetId && action === 'merge' && fact) {
      // Attach the candidate's source to the target fact (merge).
      const target = db.prepare('SELECT * FROM facts WHERE id=?').get(String(decision.targetId))
      if (!target) throw new KnowledgeError(`目标事实不存在：${decision.targetId}`, 'NOT_FOUND')
      const src = { kind: candidate.source_kind ?? 'manual', locator: candidate.source_locator ?? `candidate:${candidate.id}`, excerpt: candidate.source_excerpt ?? undefined }
      writePayload.fact = { ...(fact || {}), entityId: target.entity_id, predicate: target.predicate, value: target.value, detail: target.detail ?? undefined, source: src, id: undefined }
    } else if (action === 'supersede' && fact) {
      writePayload.fact = { ...fact, mode: 'supersede' }
    } else if (action === 'create' && fact) {
      writePayload.fact = { ...fact, mode: fact.mode ?? 'coexist' }
    }
    if (writePayload.fact && !writePayload.fact.source && !writePayload.fact.sources) {
      writePayload.fact.source = { kind: candidate.source_kind ?? 'manual', locator: candidate.source_locator ?? `candidate:${candidate.id}`, excerpt: candidate.source_excerpt ?? undefined }
    }
    applyWrite(db, writePayload, { defaultSource: options.defaultSource, mode: writePayload.fact?.mode }, { actor: ctx.actor, now: ctx.now, result: ctx.result })
    if (action === 'merge' && decision.targetId) {
      db.prepare('INSERT OR IGNORE INTO fact_sources(fact_id, source_id) SELECT ?, id FROM sources WHERE content_hash=?').run(String(decision.targetId), candidate.source_hash ?? '')
    }
  } else if (action === 'reject' || action === 'defer') {
    // status only
  }
  db.prepare('UPDATE candidates SET status=?, resolved_at=?, resolution=?, resolved_by=?, reason=? WHERE id=?')
    .run(status, ctx.now, action, ctx.actor, reason, candidate.id)
  addAudit(db, { actor: ctx.actor, action: `candidate.${action}`, targetType: 'candidate', targetId: candidate.id, before: { status: candidate.status }, after: { status, resolution: action, reason }, reason, at: ctx.now })
  return { candidateId: candidate.id, action, status }
}

export function consolidateResolve(root, decisions = [], options = {}) {
  if (!Array.isArray(decisions) || !decisions.length) throw new KnowledgeError('consolidate resolve 需要 decisions 数组', 'INVALID_ARGS')
  if (decisions.length > 100) throw new KnowledgeError('consolidate resolve 单次最多 100 条 decisions；请分批审核', 'INVALID_ARGS')
  const dryRun = options.dryRun === true
  if (decisions.length > 20 && !dryRun && options.confirm !== true) {
    throw new KnowledgeError('批量 resolve 超过 20 条：请先 dryRun=true 查看影响，再显式 confirm=true 执行', 'CONFIRM_REQUIRED')
  }
  const conn = openKnowledgeDb(root)
  const { db } = conn
  const now = nowIso()
  const actor = options.actor ?? 'agent'
  const result = { ok: true, results: [], created: { entities: [], facts: [], links: [], sources: [] }, entities: [], facts: [], links: [], updatedEntities: [], updated: [], duplicates: [], retracted: [] }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const decision of decisions) {
      const id = decision?.candidateId ?? decision?.id
      if (!id) throw new KnowledgeError('decision 需要 candidateId', 'INVALID_ARGS')
      const candidateRow = db.prepare('SELECT * FROM candidates WHERE id=?').get(String(id))
      if (!candidateRow) throw new KnowledgeError(`候选不存在：${id}`, 'NOT_FOUND')
      if (candidateRow.status !== 'pending') continue
      const candidate = { ...candidateRow, payload: (() => { try { return JSON.parse(candidateRow.payload || '{}') } catch { return {} } })() }
      const one = resolveCandidateRow(db, candidate, decision, { defaultSource: options.defaultSource }, { actor, now, result })
      result.results.push(one)
    }
    if (dryRun) db.exec('ROLLBACK')
    else db.exec('COMMIT')
    return dryRun ? { ...result, dryRun: true } : result
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    if (err instanceof KnowledgeError) throw err
    throw new KnowledgeError(`候选审核失败：${sanitizeError(err)}`, 'CONSOLIDATE_FAILED')
  } finally { conn.close() }
}

export function consolidateKnowledge(root, payload = {}, options = {}) {
  const action = safeString(payload.action || 'list').trim()
  if (action === 'list') return consolidateList(root, { limit: payload.limit })
  if (action === 'resolve') {
    const decisions = payload.decisions ?? payload.decision ?? []
    return consolidateResolve(root, Array.isArray(decisions) ? decisions : [decisions], { ...options, dryRun: payload.dryRun === true || payload.dry_run === true, confirm: payload.confirm === true })
  }
  if (action === 'merge_entities' || action === 'merge-entities') return mergeEntities(root, payload, options)
  throw new KnowledgeError(`未知 consolidate action '${action}'`, 'INVALID_ARGS')
}

/** Soft-merge one or more entities of the same type into a canonical target. Always requires dryRun or confirm. */
export function mergeEntities(root, payload = {}, options = {}) {
  const targetId = safeString(payload.targetId ?? payload.target_id).trim()
  const rawSources = payload.sourceIds ?? payload.source_ids ?? []
  const sourceIds = (Array.isArray(rawSources) ? rawSources : [rawSources]).map((x) => safeString(x).trim()).filter(Boolean)
  if (!targetId) throw new KnowledgeError('merge_entities 需要 targetId', 'INVALID_ARGS')
  if (!sourceIds.length) throw new KnowledgeError('merge_entities 需要 sourceIds', 'INVALID_ARGS')
  if (sourceIds.includes(targetId)) throw new KnowledgeError('targetId 不能出现在 sourceIds 中', 'INVALID_ARGS')
  if (new Set(sourceIds).size !== sourceIds.length) throw new KnowledgeError('sourceIds 不能重复', 'INVALID_ARGS')
  if (sourceIds.length > 20) throw new KnowledgeError('merge_entities 单次最多合并 20 个实体', 'INVALID_ARGS')
  const dryRun = payload.dryRun === true || payload.dry_run === true
  const confirm = payload.confirm === true || options.confirm === true
  if (!dryRun && !confirm) throw new KnowledgeError('实体合并会迁移事实/链接/别名并将来源实体软标记为 merged：请先 dryRun=true 查看影响，再显式 confirm=true 执行', 'CONFIRM_REQUIRED')
  const conn = openKnowledgeDb(root)
  const { db } = conn
  const now = nowIso()
  const actor = options.actor ?? 'agent'
  const merged = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const target = db.prepare('SELECT * FROM entities WHERE id=?').get(targetId)
    if (!target || target.status === 'merged') throw new KnowledgeError(`目标实体不存在或已合并：${targetId}`, 'NOT_FOUND')
    for (const sourceId of sourceIds) {
      const source = db.prepare('SELECT * FROM entities WHERE id=?').get(sourceId)
      if (!source) throw new KnowledgeError(`待合并实体不存在：${sourceId}`, 'NOT_FOUND')
      if (source.status === 'merged') { merged.push({ sourceId, skipped: true, reason: 'already_merged' }); continue }
      if (source.type !== target.type) throw new KnowledgeError(`仅支持合并同类型实体：${source.id}(${source.type}) → ${target.id}(${target.type})`, 'INVALID_ARGS')
      const factRows = db.prepare('SELECT * FROM facts WHERE entity_id=?').all(sourceId)
      const linkRows = db.prepare("SELECT * FROM links WHERE (from_type='entity' AND from_id=?) OR (to_type='entity' AND to_id=?)").all(sourceId, sourceId)
      const aliasRows = db.prepare('SELECT alias FROM entity_aliases WHERE entity_id=?').all(sourceId)
      const before = { facts: factRows.length, links: linkRows.length, aliases: aliasRows.length }
      // Facts move to the canonical entity. Their FTS rows and vector state must follow
      // because embedding text includes the entity name; stale vectors are removed.
      for (const row of factRows) {
        const vecRow = db.prepare('SELECT * FROM vec_rows WHERE fact_id=?').get(row.id)
        if (vecRow) {
          try { db.prepare('DELETE FROM vec_facts WHERE rowid=?').run(BigInt(vecRow.rowid)) } catch {}
          db.prepare('DELETE FROM vec_rows WHERE fact_id=?').run(row.id)
        }
        setVectorState(db, { factId: row.id, status: 'pending', model: getMeta(db).embedding_model ?? null, dimension: vectorDim(db), textHash: hashFactText(target.name, row.predicate, row.value, row.detail), error: null, now })
      }
      db.prepare('UPDATE facts SET entity_id=?, updated_at=? WHERE entity_id=?').run(targetId, now, sourceId)
      for (const row of factRows) syncFactFts(db, row.id, now)
      // Remap typed links touching the source entity; duplicate links collapse via UNIQUE + OR IGNORE.
      for (const link of linkRows) {
        const fromId = link.from_type === 'entity' && link.from_id === sourceId ? targetId : link.from_id
        const toId = link.to_type === 'entity' && link.to_id === sourceId ? targetId : link.to_id
        db.prepare('INSERT OR IGNORE INTO links(from_type, from_id, relation, to_type, to_id, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(link.from_type, fromId, link.relation, link.to_type, toId, link.created_at, link.created_by)
      }
      db.prepare("DELETE FROM links WHERE (from_type='entity' AND from_id=?) OR (to_type='entity' AND to_id=?)").run(sourceId, sourceId)
      // Keep the old name as an alias of the canonical entity, then drop source aliases.
      db.prepare('INSERT OR IGNORE INTO entity_aliases(entity_id, alias) SELECT ?, alias FROM entity_aliases WHERE entity_id=?').run(targetId, sourceId)
      db.prepare('INSERT OR IGNORE INTO entity_aliases(entity_id, alias) VALUES (?, ?)').run(targetId, source.name)
      db.prepare('DELETE FROM entity_aliases WHERE entity_id=?').run(sourceId)
      db.prepare("UPDATE entities SET status='merged', merged_into_id=?, updated_at=? WHERE id=?").run(targetId, now, sourceId)
      db.prepare('UPDATE entities SET updated_at=? WHERE id=?').run(now, targetId)
      syncEntityFts(db, sourceId)
      syncEntityFts(db, targetId)
      addAudit(db, {
        actor, action: 'entity.merge', targetType: 'entity', targetId,
        before: { sourceId, sourceName: source.name, sourceType: source.type, targetId, targetName: target.name },
        after: { mergedInto: targetId, moved: { facts: factRows.length, links: linkRows.length, aliases: aliasRows.length + 1 } },
        reason: payload.reason == null ? null : String(payload.reason), at: now,
      })
      merged.push({ sourceId, mergedInto: targetId, moved: { facts: factRows.length, links: linkRows.length, aliases: aliasRows.length + 1 }, before })
    }
    if (dryRun) db.exec('ROLLBACK')
    else db.exec('COMMIT')
    return { ok: true, action: 'merge_entities', targetId, merged, ...(dryRun ? { dryRun: true } : {}) }
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    if (err instanceof KnowledgeError) throw err
    throw new KnowledgeError(`实体合并失败：${sanitizeError(err)}`, 'MERGE_FAILED')
  } finally { conn.close() }
}

// ---------------------------------------------------------------------------
// Read: get, history, links, search
// ---------------------------------------------------------------------------

function linkRowsFor(db, type, id) {
  return db.prepare(`SELECT * FROM links WHERE (from_type=? AND from_id=?) OR (to_type=? AND to_id=?) ORDER BY id ASC`).all(type, id, type, id)
}
function publicLink(row) {
  return { id: String(row.id), fromType: row.from_type, fromId: row.from_id, relation: row.relation, toType: row.to_type, toId: row.to_id, createdAt: row.created_at, createdBy: row.created_by ?? null }
}

function loadLinkGraph(db, startType, startId, depth) {
  if (!depth || depth <= 0) return []
  const seen = new Set([`${startType}:${startId}`])
  let frontier = [{ type: startType, id: startId }]
  const links = []
  const seenLinks = new Set()
  for (let d = 0; d < Math.min(Number(depth) || 0, 4); d++) {
    const next = []
    for (const node of frontier) {
      for (const row of linkRowsFor(db, node.type, node.id)) {
        if (!seenLinks.has(row.id)) { seenLinks.add(row.id); links.push({ ...publicLink(row), depth: d + 1 }) }
        for (const [t, id] of [[row.from_type, row.from_id], [row.to_type, row.to_id]]) {
          const key = `${t}:${id}`
          if (!seen.has(key)) { seen.add(key); next.push({ type: t, id }) }
        }
      }
    }
    frontier = next
    if (!frontier.length) break
  }
  return links
}

function rowsForFact(db, factId, include = []) {
  const includes = new Set(Array.isArray(include) ? include : String(include || '').split(',').map((x) => x.trim()).filter(Boolean))
  const wantSources = includes.size === 0 || includes.has('sources')
  const wantLinks = includes.size === 0 || includes.has('links')
  const wantHistory = includes.has('history')
  const wantAliases = includes.has('aliases')
  const fact = factWithEntity(db, factId)
  if (!fact) return null
  const out = { fact: factSummary(fact) }
  if (wantSources) {
    out.sources = db.prepare('SELECT s.* FROM sources s JOIN fact_sources fs ON fs.source_id=s.id WHERE fs.fact_id=? ORDER BY s.fetched_at ASC, s.id ASC').all(factId).map(sourceSummary)
  }
  if (wantLinks) out.links = linkRowsFor(db, 'fact', factId).map(publicLink)
  if (wantHistory) {
    out.history = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
      WHERE f.entity_id=? AND f.predicate=? ORDER BY f.recorded_at ASC, f.id ASC`).all(fact.entity_id, fact.predicate).map(factSummary)
  }
  if (wantAliases) out.aliases = db.prepare('SELECT alias FROM entity_aliases WHERE entity_id=? ORDER BY alias').all(fact.entity_id).map((r) => r.alias)
  return out
}

export function getKnowledge(root, params = {}) {
  return withConn(root, {}, ({ db }) => {
    const includes = params.include
    const asOf = params.asOf ?? params.as_of ?? null
    const validAt = params.validAt ?? params.valid_at ?? null
    if (params.id) {
      const id = String(params.id).trim()
      if (id.startsWith('ent_') || db.prepare('SELECT 1 FROM entities WHERE id=?').get(id)) {
        const e = db.prepare('SELECT * FROM entities WHERE id=?').get(id)
        if (!e) throw new KnowledgeError(`实体不存在：${id}`, 'NOT_FOUND')
        return entityDetails(db, e, { asOf, validAt, include: includes, relationDepth: params.relationDepth ?? 1 })
      }
      const res = rowsForFact(db, id, includes ?? ['sources', 'links'])
      if (!res) throw new KnowledgeError(`事实不存在：${id}`, 'NOT_FOUND')
      if (asOf && res.fact.recordedAt > asOf) return { ok: true, fact: null, note: `事实 ${id} 在 asOf=${asOf} 时尚未记录` }
      if (params.relationDepth || (Array.isArray(includes) && includes.includes('relations'))) res.relations = loadLinkGraph(db, 'fact', id, params.relationDepth ?? 1)
      if (params.includeAudit) res.audit = auditFor(db, 'fact', id)
      return { ok: true, ...res }
    }
    if (params.entity) {
      const ref = params.entity
      const e = findEntityByRef(db, ref)
      if (!e) throw new KnowledgeError(`找不到实体：${typeof ref === 'string' ? ref : ref.name ?? ref.id ?? ''}`, 'NOT_FOUND')
      return entityDetails(db, e, { asOf, validAt, include: includes, relationDepth: params.relationDepth ?? 1 })
    }
    throw new KnowledgeError('get 需要 id 或 entity', 'INVALID_ARGS')
  })
}

function auditFor(db, type, id) {
  return db.prepare('SELECT id, at, actor, action, target_type, target_id, before, after, reason FROM audit_log WHERE target_type=? AND target_id=? ORDER BY id ASC').all(type, id)
    .map((r) => ({ ...r, before: parseJson(r.before), after: parseJson(r.after) }))
}

function factFilters({ statuses, entity, type, asOf, validAt }) {
  const where = []
  const args = []
  if (statuses?.length) { where.push(`f.status IN (${statuses.map(() => '?').join(',')})`); args.push(...statuses) }
  if (entity) {
    const text = typeof entity === 'string' ? entity : entity.id ?? entity.name
    if (text) { where.push('(f.entity_id=? OR e.name=? COLLATE NOCASE)'); args.push(String(text), String(text)) }
  }
  if (type) { where.push('e.type=?'); args.push(String(type)) }
  if (asOf) { where.push('f.recorded_at<=?'); args.push(String(asOf)) }
  if (validAt) { where.push('(f.valid_from IS NULL OR f.valid_from<=?) AND (f.valid_to IS NULL OR f.valid_to>=?)'); args.push(String(validAt), String(validAt)) }
  return { where, args }
}

function statusesFromParams(params) {
  const active = ['active', 'contested']
  const history = params.includeHistory === true || params.include_history === true
  if (params.status) return String(params.status).split(',').map((s) => s.trim()).filter(Boolean)
  if (history) return ['active', 'contested', 'superseded', 'retracted']
  return active
}

function ftsQueryFrom(terms) {
  return terms.map((term) => `"${String(term).replace(/"/g, '""')}"`).join(' OR ')
}
function likeEscape(text) { return String(text).replace(/[\\%_]/g, (m) => `\\${m}`) }

function loadFactRowsByIds(db, ids, filters) {
  if (!ids.length) return []
  const placeholders = ids.map(() => '?').join(',')
  const rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
    WHERE f.id IN (${placeholders})`).all(...ids)
  const { where, args } = filters
  if (!where.length) return rows
  const allowed = new Map(db.prepare(`SELECT f.id FROM facts f JOIN entities e ON e.id=f.entity_id WHERE f.id IN (${placeholders}) AND ${where.join(' AND ')}`)
    .all(...ids, ...args).map((r) => [r.id, true]))
  return rows.filter((r) => allowed.has(r.id))
}

function ftsSearchFacts(db, query, filters, limit = 40) {
  const normalizedQuery = normalizeSearchText(query).trim()
  const terms = normalizedQuery.split(/\s+/).filter(Boolean)
  const { where, args } = filters
  const baseWhere = [...where]
  const baseArgs = [...args]
  if (!terms.length) {
    const rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
      ${baseWhere.length ? `WHERE ${baseWhere.join(' AND ')}` : ''} ORDER BY f.recorded_at DESC, f.id DESC LIMIT ?`).all(...baseArgs, limit)
    return rows.map((row, i) => ({ row, rank: i + 1 }))
  }
  const short = terms.some((term) => Array.from(term).length < 3) || normalizedQuery.length < 3
  if (!short) {
    try {
      const match = ftsQueryFrom(terms)
      const sqlWhere = [...baseWhere, 'facts_fts MATCH ?']
      const sql = `SELECT f.*, e.name AS entity_name, e.type AS entity_type, bm25(facts_fts) AS rank FROM facts_fts
        JOIN facts f ON f.id=facts_fts.fact_id JOIN entities e ON e.id=f.entity_id
        WHERE ${sqlWhere.join(' AND ')} ORDER BY rank ASC, f.recorded_at DESC LIMIT ?`
      const rows = db.prepare(sql).all(...baseArgs, match, limit)
      return rows.map((row, i) => ({ row, rank: i + 1 }))
    } catch {
      // fall through to normalised substring matching on unusual FTS syntax
    }
  }
  // Short terms cannot use the trigram tokenizer. Fall back to NFKC + lowercase
  // matching over the same text口径 as the FTS index (raw columns stay for display).
  const rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type, e.summary AS entity_summary FROM facts f JOIN entities e ON e.id=f.entity_id
    ${baseWhere.length ? `WHERE ${baseWhere.join(' AND ')}` : ''} ORDER BY f.recorded_at DESC, f.id DESC`).all(...baseArgs)
  const matched = []
  for (const row of rows) {
    const haystack = normalizeSearchText([row.value, row.detail, row.predicate, row.entity_name, row.entity_summary].map((value) => value ?? '').join('\n'))
    if (!terms.every((term) => haystack.includes(term))) continue
    matched.push({ row, rank: matched.length + 1 })
    if (matched.length >= limit) break
  }
  return matched
}

function entitySearch(db, query, types = null, limit = 10) {
  const normalizedQuery = normalizeSearchText(query).trim()
  const terms = normalizedQuery.split(/\s+/).filter(Boolean)
  if (!terms.length) return []
  const short = terms.some((term) => Array.from(term).length < 3) || normalizedQuery.length < 3
  if (!short) {
    try {
      const match = ftsQueryFrom(terms)
      return db.prepare(`SELECT e.* FROM entities_fts JOIN entities e ON e.id=entities_fts.entity_id WHERE entities_fts MATCH ? ${types ? 'AND e.type=?' : ''} LIMIT ?`).all(...(types ? [match, types, limit] : [match, limit]))
    } catch {}
  }
  const rows = db.prepare(`SELECT e.* FROM entities e ${types ? 'WHERE e.type=?' : ''} ORDER BY e.updated_at DESC, e.id ASC`).all(...(types ? [types] : []))
  const matched = []
  for (const row of rows) {
    const haystack = normalizeSearchText([row.name, row.summary].map((value) => value ?? '').join('\n'))
    if (!terms.every((term) => haystack.includes(term))) continue
    matched.push(row)
    if (matched.length >= limit) break
  }
  return matched
}

// ---------------------------------------------------------------------------
// Embedding configuration and HTTP client
// ---------------------------------------------------------------------------

export function normalizeEmbeddingConfig(input = {}) {
  if (!input || typeof input !== 'object') return null
  let baseUrl = safeString(input.baseUrl ?? input.base_url ?? input.embeddingBaseUrl ?? input.embedding_base_url).trim()
  let apiKey = safeString(input.apiKey ?? input.api_key ?? input.embeddingApiKey ?? input.embedding_api_key).trim()
  let model = safeString(input.model ?? input.embeddingModel ?? input.embedding_model).trim()
  let dimensionsRaw = input.dimensions ?? input.embeddingDimensions ?? input.embedding_dimensions
  if (dimensionsRaw && typeof dimensionsRaw === 'object' && typeof dimensionsRaw.get === 'function') dimensionsRaw = dimensionsRaw.get()
  const dimensions = dimensionsRaw == null || String(dimensionsRaw).trim() === '' ? null : Number(dimensionsRaw)
  if (dimensions != null && (!Number.isInteger(dimensions) || dimensions <= 0)) throw new KnowledgeError('embedding dimensions 必须是正整数', 'CONFIG_ERROR')
  if (!baseUrl || !model) return null
  if (!/^https?:\/\//i.test(baseUrl)) baseUrl = `http://${baseUrl}`
  return { baseUrl: baseUrl.replace(/\/+$/, ''), apiKey, model, dimensions }
}

export function embeddingConfigFromEnv(env = process.env) {
  return normalizeEmbeddingConfig({
    baseUrl: env.KNOWLEDGE_EMBEDDING_BASE_URL ?? '',
    apiKey: env.KNOWLEDGE_EMBEDDING_API_KEY ?? '',
    model: env.KNOWLEDGE_EMBEDDING_MODEL ?? '',
    dimensions: env.KNOWLEDGE_EMBEDDING_DIMENSIONS ?? '',
  })
}

function embeddingConfigFromArgs(args = {}) {
  return normalizeEmbeddingConfig({
    baseUrl: args.embeddingBaseUrl ?? args['embedding-base-url'] ?? process.env.KNOWLEDGE_EMBEDDING_BASE_URL ?? '',
    apiKey: args.embeddingApiKey ?? args['embedding-api-key'] ?? process.env.KNOWLEDGE_EMBEDDING_API_KEY ?? '',
    model: args.embeddingModel ?? args['embedding-model'] ?? process.env.KNOWLEDGE_EMBEDDING_MODEL ?? '',
    dimensions: args.embeddingDimensions ?? args['embedding-dimensions'] ?? process.env.KNOWLEDGE_EMBEDDING_DIMENSIONS ?? '',
  })
}
export { embeddingConfigFromArgs }

export async function embedTexts(configInput, inputs, { fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  const config = normalizeEmbeddingConfig(configInput)
  if (!config) throw new KnowledgeError('未配置 embedding（需要 baseUrl 与 model）', 'CONFIG_REQUIRED')
  if (!Array.isArray(inputs) || !inputs.length) return []
  if (typeof fetchImpl !== 'function') throw new KnowledgeError('当前环境没有 fetch，无法调用 embedding 端点', 'EMBEDDING_FAILED')
  const url = `${config.baseUrl}/embeddings`
  const body = { model: config.model, input: inputs.map((x) => String(x)) }
  if (config.dimensions) body.dimensions = config.dimensions
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
        body: JSON.stringify(body), signal: controller.signal,
      })
      const raw = await res.text()
      let parsed = null
      try { parsed = raw ? JSON.parse(raw) : null } catch {}
      if (!res.ok) {
        const msg = parsed?.error?.message ?? parsed?.message ?? raw.slice(0, 300)
        const err = new KnowledgeError(`embedding 端点返回 HTTP ${res.status}：${sanitizeError(msg)}`, res.status === 401 || res.status === 403 ? 'EMBEDDING_AUTH' : 'EMBEDDING_HTTP')
        err.status = res.status
        if (res.status >= 500 && attempt === 0) { lastError = err; continue }
        throw err
      }
      const items = Array.isArray(parsed?.data) ? parsed.data : null
      if (!items || items.length !== inputs.length) throw new KnowledgeError('embedding 响应缺少 data 数组或数量不匹配', 'EMBEDDING_BAD_RESPONSE')
      const vectors = items.map((item) => {
        const vec = item?.embedding
        if (!Array.isArray(vec) || !vec.length || vec.some((n) => typeof n !== 'number' || !Number.isFinite(n))) throw new KnowledgeError('embedding 响应包含无效向量', 'EMBEDDING_BAD_RESPONSE')
        return vec
      })
      const dims = new Set(vectors.map((v) => v.length))
      if (dims.size !== 1) throw new KnowledgeError('embedding 响应向量维度不一致', 'EMBEDDING_BAD_RESPONSE')
      const dim = vectors[0].length
      if (config.dimensions && dim !== config.dimensions) throw new KnowledgeError(`embedding 返回维度 ${dim} 与配置 dimensions=${config.dimensions} 不一致`, 'DIMENSIONS_MISMATCH')
      return vectors
    } catch (err) {
      if (err instanceof KnowledgeError && !(err.status >= 500 && attempt === 0)) throw err
      if (attempt === 0) { lastError = err; continue }
      if (err instanceof KnowledgeError) throw err
      throw new KnowledgeError(`embedding 请求失败：${sanitizeError(err?.name === 'AbortError' ? '请求超时' : err)}`, 'EMBEDDING_FAILED')
    } finally { clearTimeout(timer) }
  }
  throw lastError ?? new KnowledgeError('embedding 请求失败', 'EMBEDDING_FAILED')
}

// ---------------------------------------------------------------------------
// Vector storage, hybrid search and reindex
// ---------------------------------------------------------------------------

function dropVecTables(db) {
  db.exec('DROP TABLE IF EXISTS vec_facts')
  db.exec('DELETE FROM vec_rows')
  db.exec('DELETE FROM vector_state')
}

function createVecStorage(db, dim) {
  ensureVecTable(db, dim)
  setMeta(db, 'embedding_dim', dim)
}

function storeVector(db, factId, vector, { model, dim, textHash }) {
  const existingDim = vectorDim(db)
  if (existingDim != null && existingDim !== dim) throw new KnowledgeError(`向量维度 ${dim} 与库内已 pin 的 ${existingDim} 不一致；需要显式 reindex rebuild`, 'DIMENSIONS_MISMATCH')
  if (existingDim == null) createVecStorage(db, dim)
  let row = db.prepare('SELECT * FROM vec_rows WHERE fact_id=?').get(factId)
  if (row) {
    db.prepare('DELETE FROM vec_facts WHERE rowid=?').run(BigInt(row.rowid))
    db.prepare('UPDATE vec_rows SET text_hash=? WHERE fact_id=?').run(textHash, factId)
  } else {
    db.prepare('INSERT INTO vec_rows(fact_id, text_hash) VALUES (?, ?)').run(factId, textHash)
    row = db.prepare('SELECT * FROM vec_rows WHERE fact_id=?').get(factId)
  }
  db.prepare('INSERT INTO vec_facts(rowid, embedding) VALUES (?, ?)').run(BigInt(row.rowid), new Float32Array(vector))
  setVectorState(db, { factId, status: 'ready', model, dimension: dim, textHash, error: null })
}

function vectorStatusFor(db, conn, config, mode = 'auto') {
  if (mode === 'fts') return { status: 'disabled', reason: 'mode=fts' }
  if (!config) return { status: 'disabled', reason: '未配置 embedding' }
  if (!conn.vector.loaded) return { status: 'unavailable', reason: conn.vector.error ?? 'sqlite-vec 未加载' }
  const meta = getMeta(db)
  const pinnedModel = meta.embedding_model ?? null
  const pinnedDim = vectorDim(db)
  if (pinnedModel && pinnedModel !== config.model) return { status: 'model_mismatch', reason: `库 pin 的模型是 ${pinnedModel}，当前配置是 ${config.model}；需要显式 reindex rebuild`, pinnedModel, pinnedDim }
  if (pinnedDim && config.dimensions && pinnedDim !== config.dimensions) return { status: 'model_mismatch', reason: `库 pin 的维度是 ${pinnedDim}，当前配置是 ${config.dimensions}；需要显式 reindex rebuild`, pinnedModel, pinnedDim }
  const ready = db.prepare("SELECT COUNT(*) AS n FROM vector_state WHERE status='ready'").get().n
  const total = db.prepare('SELECT COUNT(*) AS n FROM facts').get().n
  if (!ready || ready < 1) return { status: 'degraded', reason: '尚未建立向量（可 knowledge_reindex action="embeddings" 补齐）', pinnedModel, pinnedDim, ready, total }
  return { status: 'ready', pinnedModel, pinnedDim, ready, total }
}

async function vectorSearchFacts(db, conn, config, query, filters) {
  const status = vectorStatusFor(db, conn, config, 'hybrid')
  if (status.status !== 'ready') return { status, items: [] }
  const meta = getMeta(db)
  const dim = vectorDim(db)
  const vectors = await embedTexts(config, [query], { fetchImpl: conn.fetchImpl })
  const vec = vectors[0]
  if (vec.length !== dim) return { status: { status: 'model_mismatch', reason: `查询向量维度 ${vec.length} 与库 ${dim} 不一致` }, items: [] }
  const rows = db.prepare('SELECT rowid, distance FROM vec_facts WHERE embedding MATCH ? AND k = 40').all(new Float32Array(vec))
  const factByRowid = new Map()
  for (const r of rows) {
    const mapped = db.prepare('SELECT fact_id FROM vec_rows WHERE rowid=?').get(r.rowid)
    if (mapped) factByRowid.set(r.rowid, mapped.fact_id)
  }
  const frows = loadFactRowsByIds(db, [...factByRowid.values()], filters)
  const byId = new Map(frows.map((r) => [r.id, r]))
  const items = []
  for (const r of rows) {
    const row = byId.get(factByRowid.get(r.rowid))
    if (row) items.push({ row, distance: r.distance })
  }
  return { status, items }
}

function rrfMerge(ftsItems, vecItems, k = 60) {
  const map = new Map()
  const add = (item, kind, rank) => {
    const id = item.row.id
    let entry = map.get(id)
    if (!entry) { entry = { row: item.row, score: 0, matchedBy: new Set(), ftsRank: null, vecRank: null }; map.set(id, entry) }
    entry.score += 1 / (k + rank)
    entry.matchedBy.add(kind)
    if (kind === 'fts') entry.ftsRank = rank
    else entry.vecRank = rank
  }
  ftsItems.forEach((item, i) => add(item, 'fts', item.rank ?? i + 1))
  vecItems.forEach((item, i) => add(item, 'vector', i + 1))
  return [...map.values()].sort((a, b) => b.score - a.score || String(b.row.recorded_at).localeCompare(String(a.row.recorded_at)) || String(a.row.id).localeCompare(String(b.row.id)))
}

function attachFactExtras(db, row, withRelations) {
  const sources = db.prepare('SELECT s.* FROM sources s JOIN fact_sources fs ON fs.source_id=s.id WHERE fs.fact_id=? ORDER BY s.fetched_at ASC LIMIT 2').all(row.id).map(sourceSummary)
  const out = { ...factSummary(row), sources }
  if (withRelations) out.links = linkRowsFor(db, 'fact', row.id).map(publicLink)
  return out
}

/**
 * Lazy vector fill used by search: embed at most `limit` active facts that have
 * no usable vector yet. Never runs when the library is pinned to a different
 * model/dimension (that requires an explicit rebuild). Endpoint failures are
 * recorded on the affected rows but never fail the surrounding search.
 */
async function lazyBackfillVectors(db, conn, config, { limit = 8, fetchImpl, timeoutMs = 8000 } = {}) {
  if (!config || !conn.vector.loaded) return { attempted: 0, embedded: 0 }
  const meta = getMeta(db)
  const pinnedModel = meta.embedding_model ?? null
  const pinnedDim = vectorDim(db)
  if (pinnedModel && pinnedModel !== config.model) return { attempted: 0, embedded: 0, skipped: 'model_mismatch' }
  if (pinnedDim && config.dimensions && pinnedDim !== config.dimensions) return { attempted: 0, embedded: 0, skipped: 'dimensions_mismatch' }
  const capped = Math.min(Math.max(Math.trunc(Number(limit) || 8), 1), 32)
  const rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type, vs.status AS vs_status, vs.text_hash AS vs_hash, vs.model AS vs_model
    FROM facts f JOIN entities e ON e.id=f.entity_id LEFT JOIN vector_state vs ON vs.fact_id=f.id
    WHERE f.status IN ('active','contested')
    ORDER BY COALESCE(vs.updated_at, f.updated_at) ASC, f.id ASC LIMIT ?`).all(capped * 4)
  const targets = []
  const targetModel = pinnedModel ?? config.model
  for (const row of rows) {
    if (targets.length >= capped) break
    const textHash = hashFactText(row.entity_name, row.predicate, row.value, row.detail)
    if (row.vs_status === 'ready' && row.vs_hash === textHash && row.vs_model === targetModel) continue
    targets.push({ row, textHash })
  }
  if (!targets.length) return { attempted: 0, embedded: 0 }
  let vectors
  try {
    vectors = await embedTexts(config, targets.map(({ row }) => factEmbeddingText(row.entity_name, row.predicate, row.value, row.detail)), { fetchImpl, timeoutMs })
  } catch (err) {
    const error = sanitizeError(err)
    for (const { row, textHash } of targets) {
      setVectorState(db, { factId: row.id, status: 'failed', model: targetModel, dimension: pinnedDim, textHash, error })
    }
    return { attempted: targets.length, embedded: 0, error }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!getMeta(db).embedding_model) setMeta(db, 'embedding_model', config.model)
    for (let i = 0; i < targets.length; i++) {
      const vec = vectors[i]
      storeVector(db, targets[i].row.id, vec, { model: config.model, dim: vec.length, textHash: targets[i].textHash })
    }
    if (!getMeta(db).embedding_text_version) setMeta(db, 'embedding_text_version', EMBEDDING_TEXT_VERSION)
    setMeta(db, 'last_indexed_at', nowIso())
    db.exec('COMMIT')
    return { attempted: targets.length, embedded: targets.length }
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    return { attempted: targets.length, embedded: 0, error: sanitizeError(err) }
  }
}

export async function searchKnowledge(root, params = {}, options = {}) {
  const query = safeString(params.query ?? params.q ?? '').trim()
  const mode = String(params.mode || 'auto').trim()
  if (!['auto', 'fts', 'vector', 'hybrid'].includes(mode)) throw new KnowledgeError(`未知检索 mode '${mode}'`, 'INVALID_ARGS')
  const limitRaw = Number(params.limit ?? 10)
  const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.trunc(limitRaw) : 10, 1), 50)
  const statuses = statusesFromParams(params)
  const filters = factFilters({ statuses, entity: params.entity, type: params.type, asOf: params.asOf ?? params.as_of, validAt: params.validAt ?? params.valid_at })
  const conn = openKnowledgeDb(root)
  try {
    const { db } = conn
    const embeddingConfig = normalizeEmbeddingConfig(options.embedding ?? params.embedding ?? null)
    conn.fetchImpl = options.fetchImpl
    let lazyBackfill = null
    if (query && mode !== 'fts' && embeddingConfig && conn.vector.loaded) {
      lazyBackfill = await lazyBackfillVectors(db, conn, embeddingConfig, {
        fetchImpl: options.fetchImpl, timeoutMs: options.lazyEmbedTimeoutMs, limit: options.lazyEmbedLimit,
      })
    }
    const ftsItems = ftsSearchFacts(db, query, filters, 40)
    let vecItems = []
    let vector = { status: 'disabled', reason: '' }
    if (query && mode !== 'fts' && embeddingConfig) {
      const baseStatus = vectorStatusFor(db, conn, embeddingConfig, mode)
      if (baseStatus.status === 'ready') {
        try {
          const result = await vectorSearchFacts(db, conn, embeddingConfig, query, filters)
          vector = result.status
          if (result.status.status === 'ready') vecItems = result.items
        } catch (err) {
          vector = { status: 'degraded', reason: sanitizeError(err) }
        }
      } else {
        vector = baseStatus
        if (mode === 'hybrid' || mode === 'auto') {
          if (baseStatus.status === 'degraded') {
            vector = { ...baseStatus, reason: lazyBackfill?.error ? `惰性补齐失败，已降级 FTS5：${lazyBackfill.error}` : baseStatus.reason }
          }
        }
      }
      if (mode === 'vector' && vector.status !== 'ready') vector = { ...vector, note: '向量不可用，已降级 FTS5' }
    } else if (!embeddingConfig && mode !== 'fts') {
      vector = { status: 'disabled', reason: mode === 'hybrid' || mode === 'vector' ? '未配置 embedding，已降级 FTS5' : '未配置 embedding' }
    }
    const merged = vecItems.length ? rrfMerge(ftsItems, vecItems) : ftsItems.map((item) => ({ row: item.row, score: 1 / (60 + item.rank), matchedBy: new Set(['fts']) }))
    let selected = merged
    if (typeof options.rerank === 'function' && merged.length) {
      const candidates = merged.map((entry) => {
        const byVector = entry.matchedBy.has('vector')
        return {
          ...factSummary(entry.row),
          score: Math.round(entry.score * 1e6) / 1e6,
          matchedBy: byVector ? (entry.matchedBy.has('fts') ? 'both' : 'vector') : 'fts',
        }
      })
      const ranked = await options.rerank(query, candidates)
      if (!Array.isArray(ranked)) throw new KnowledgeError('rerank 钩子必须返回候选数组', 'INVALID_ARGS')
      const byId = new Map(merged.map((entry) => [entry.row.id, entry]))
      const seen = new Set()
      selected = []
      for (const item of ranked) {
        const id = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.id : null)
        const base = typeof id === 'string' ? byId.get(id) : null
        if (!base) throw new KnowledgeError('rerank 钩子返回了未知的候选 id', 'INVALID_ARGS')
        if (seen.has(id)) continue
        seen.add(id)
        const nextScore = item && typeof item === 'object' && item.score != null && Number.isFinite(Number(item.score)) ? Number(item.score) : base.score
        selected.push({ ...base, score: nextScore })
      }
    }
    const results = selected.slice(0, limit).map((entry) => {
      const byVector = entry.matchedBy.has('vector')
      return {
        ...attachFactExtras(db, entry.row, params.withRelations === true || params.with_relations === true),
        score: Math.round(entry.score * 1e6) / 1e6,
        matchedBy: byVector ? (entry.matchedBy.has('fts') ? 'both' : 'vector') : 'fts',
      }
    })
    const entities = query ? entitySearch(db, query, params.type ?? null, 10).map(entitySummary) : []
    return { ok: true, query, mode, vector, total: results.length, results, entities, meta: { embeddingModel: getMeta(db).embedding_model ?? null, embeddingDim: vectorDim(db), lazyBackfill } }
  } finally { conn.close() }
}

export async function reindexKnowledge(root, params = {}, options = {}) {
  const action = String(params.action || 'status').trim()
  if (!['status', 'embeddings', 'rebuild'].includes(action)) throw new KnowledgeError(`未知 reindex action '${action}'`, 'INVALID_ARGS')
  const conn = openKnowledgeDb(root)
  try {
    const { db } = conn
    if (action === 'status') {
      const meta = getMeta(db)
      const counts = { facts: db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, activeContested: db.prepare("SELECT COUNT(*) AS n FROM facts WHERE status IN ('active','contested')").get().n, ready: 0, pending: 0, stale: 0, failed: 0, missing: 0 }
      for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM vector_state GROUP BY status').all()) counts[row.status] = row.n
      counts.missing = Math.max(0, counts.facts - db.prepare('SELECT COUNT(*) AS n FROM vector_state').get().n)
      return {
        ok: true, action, root: conn.root, dbPath: conn.dbPath, lastIndexedAt: meta.last_indexed_at ?? null,
        vector: { loaded: conn.vector.loaded, error: conn.vector.error ?? null },
        pinnedModel: meta.embedding_model ?? null, pinnedDim: vectorDim(db), embeddingTextVersion: meta.embedding_text_version ?? null,
        counts, coverage: counts.facts ? Math.round((counts.ready / counts.facts) * 1000) / 1000 : 1,
      }
    }
    const config = normalizeEmbeddingConfig(options.embedding ?? params.embedding ?? null)
    if (!config) throw new KnowledgeError('未配置 embedding；请在插件设置页/CLI embedding 环境变量中配置 baseUrl 与 model', 'CONFIG_REQUIRED')
    if (!conn.vector.loaded) throw new KnowledgeError(`sqlite-vec 不可用：${conn.vector.error ?? '加载失败'}`, 'VECTOR_UNAVAILABLE')
    if (action === 'rebuild' && params.confirm !== true) throw new KnowledgeError('reindex rebuild 需要显式 confirm=true（会删除并重建全部向量）', 'CONFIRM_REQUIRED')
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const meta = getMeta(db)
    if (action === 'embeddings') {
      if (meta.embedding_model && meta.embedding_model !== config.model) throw new KnowledgeError(`embedding model 已 pin 为 ${meta.embedding_model}，与当前配置 ${config.model} 不一致；请使用 rebuild`, 'MODEL_MISMATCH')
      if (!meta.embedding_model) setMeta(db, 'embedding_model', config.model)
      const pinnedDim = vectorDim(db)
      if (pinnedDim && config.dimensions && pinnedDim !== config.dimensions) throw new KnowledgeError(`embedding 维度已 pin 为 ${pinnedDim}，与当前配置 ${config.dimensions} 不一致；请使用 rebuild`, 'DIMENSIONS_MISMATCH')
    } else {
      dropVecTables(db)
      setMeta(db, 'embedding_model', config.model)
      if (!config.dimensions) db.prepare("DELETE FROM meta WHERE key='embedding_dim'").run()
      else { setMeta(db, 'embedding_dim', config.dimensions); ensureVecTable(db, config.dimensions) }
      // When no explicit dimension, the vector table is created after the first embedding response.
    }
    // Establish the target fact set.
    const facts = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
      WHERE f.status IN ('active','contested') ORDER BY f.recorded_at ASC, f.id ASC`).all()
    const targets = []
    for (const row of facts) {
      const textHash = hashFactText(row.entity_name, row.predicate, row.value, row.detail)
      const state = vectorStateStatus(db, row.id)
      if (action === 'embeddings') {
        if (!state) { setVectorState(db, { factId: row.id, status: 'pending', model: getMeta(db).embedding_model ?? config.model, dimension: vectorDim(db), textHash }); targets.push({ row, textHash }) }
        else if (state.status === 'ready' && state.text_hash === textHash && state.model === (getMeta(db).embedding_model ?? config.model)) continue
        else { if (state.status === 'ready' && state.text_hash !== textHash) setVectorState(db, { factId: row.id, status: 'stale', model: state.model, dimension: state.dimension, textHash: state.text_hash }); targets.push({ row, textHash }) }
      } else targets.push({ row, textHash })
    }
    let embedded = 0
    let failed = 0
    const errors = []
    for (let i = 0; i < targets.length; i += 16) {
      const batch = targets.slice(i, i + 16)
      try {
        const vectors = await embedTexts(config, batch.map(({ row }) => factEmbeddingText(row.entity_name, row.predicate, row.value, row.detail)), { fetchImpl })
        const dim = vectors[0].length
        const pinnedDim = vectorDim(db)
        if (pinnedDim != null && pinnedDim !== dim) throw new KnowledgeError(`返回维度 ${dim} 与库 pin 的 ${pinnedDim} 不一致`, 'DIMENSIONS_MISMATCH')
        db.exec('BEGIN IMMEDIATE')
        try {
          for (let j = 0; j < batch.length; j++) {
            const { row, textHash } = batch[j]
            storeVector(db, row.id, vectors[j], { model: config.model, dim, textHash })
            embedded++
          }
          if (!getMeta(db).embedding_text_version) setMeta(db, 'embedding_text_version', EMBEDDING_TEXT_VERSION)
          db.exec('COMMIT')
        } catch (err) { try { db.exec('ROLLBACK') } catch {}; throw err }
      } catch (err) {
        failed += batch.length
        errors.push(sanitizeError(err))
        for (const { row, textHash } of batch) setVectorState(db, { factId: row.id, status: 'failed', model: config.model, dimension: vectorDim(db), textHash, error: sanitizeError(err) })
      }
    }
    if (failed === 0) setMeta(db, 'last_indexed_at', nowIso())
    return {
      ok: failed === 0, action, root: conn.root, dbPath: conn.dbPath,
      embedded, failed, total: targets.length, errors: errors.slice(0, 3),
      pinnedModel: getMeta(db).embedding_model ?? null, pinnedDim: vectorDim(db),
      lastIndexedAt: getMeta(db).last_indexed_at ?? null,
    }
  } finally { conn.close() }
}

export async function getStatus(root) { return reindexKnowledge(root, { action: 'status' }) }

export function historyKnowledge(root, params = {}) {
  return withConn(root, {}, ({ db }) => {
    const limit = Math.min(Math.max(Number(params.limit) || 50, 1), 500)
    const asOf = params.asOf ?? params.as_of ?? null
    let rows
    if (params.factId) {
      const fact = db.prepare('SELECT * FROM facts WHERE id=?').get(String(params.factId))
      if (!fact) throw new KnowledgeError(`事实不存在：${params.factId}`, 'NOT_FOUND')
      rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
        WHERE f.entity_id=? AND f.predicate=? ${asOf ? 'AND f.recorded_at<=?' : ''} ORDER BY f.recorded_at ASC, f.id ASC LIMIT ?`).all(...(asOf ? [fact.entity_id, fact.predicate, String(asOf), limit] : [fact.entity_id, fact.predicate, limit]))
    } else if (params.entityId) {
      rows = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
        WHERE f.entity_id=? ${asOf ? 'AND f.recorded_at<=?' : ''} ORDER BY f.recorded_at ASC, f.id ASC LIMIT ?`).all(...(asOf ? [String(params.entityId), String(asOf), limit] : [String(params.entityId), limit]))
    } else {
      throw new KnowledgeError('history 需要 factId 或 entityId', 'INVALID_ARGS')
    }
    const ids = rows.map((r) => r.id)
    const audit = ids.length ? db.prepare(`SELECT id, at, actor, action, target_type, target_id, before, after, reason FROM audit_log
      WHERE target_type='fact' AND target_id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`).all(...ids).map((r) => ({ ...r, before: parseJson(r.before), after: parseJson(r.after) })) : []
    return { ok: true, history: rows.map((row) => ({ ...factSummary(row), sources: db.prepare('SELECT s.* FROM sources s JOIN fact_sources fs ON fs.source_id=s.id WHERE fs.fact_id=?').all(row.id).map(sourceSummary) })), audit }
  })
}

function entityDetails(db, entityRow, { asOf = null, validAt = null, include = null, relationDepth = 1 }) {
  const includes = new Set(Array.isArray(include) ? include : String(include || '').split(',').map((x) => x.trim()).filter(Boolean))
  const wantAll = includes.size === 0
  const statuses = (wantAll || includes.has('history')) ? ['active', 'contested', 'superseded', 'retracted'] : ['active', 'contested']
  const filters = factFilters({ statuses, entity: entityRow.id, asOf, validAt })
  const facts = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
    WHERE ${filters.where.join(' AND ')} ORDER BY f.recorded_at ASC, f.id ASC`).all(...filters.args)
  const out = { ok: true, entity: entitySummary(entityRow), facts: facts.map(factSummary) }
  if (wantAll || includes.has('aliases')) out.aliases = db.prepare('SELECT alias FROM entity_aliases WHERE entity_id=? ORDER BY alias').all(entityRow.id).map((r) => r.alias)
  if (wantAll || includes.has('links') || includes.has('relations')) out.links = linkRowsFor(db, 'entity', entityRow.id).map(publicLink)
  if (wantAll || includes.has('sources')) {
    out.sources = db.prepare(`SELECT DISTINCT s.* FROM sources s JOIN fact_sources fs ON fs.source_id=s.id JOIN facts f ON f.id=fs.fact_id WHERE f.entity_id=? ORDER BY s.fetched_at ASC`).all(entityRow.id).map(sourceSummary)
  }
  if (relationDepth) out.relations = loadLinkGraph(db, 'entity', entityRow.id, relationDepth)
  if (includes.has('history')) out.audit = auditFor(db, 'entity', entityRow.id)
  return out
}

// ---------------------------------------------------------------------------
// Markdown export
// ---------------------------------------------------------------------------

function exportFileContent(db, { scope = 'active', entityIds = null, includeSources = true } = {}) {
  const meta = getMeta(db)
  const statuses = scope === 'all' ? ['active', 'contested', 'superseded', 'retracted'] : ['active', 'contested']
  const entities = db.prepare(`SELECT * FROM entities WHERE status!='merged' ORDER BY type ASC, name COLLATE NOCASE ASC, id ASC`).all()
    .filter((e) => !entityIds?.length || entityIds.includes(e.id))
  const lines = []
  lines.push('# Knowledge Export')
  lines.push('')
  lines.push(`> schema: ${meta.schema_version ?? SCHEMA_VERSION}`)
  if (meta.embedding_model) lines.push(`> embedding: ${meta.embedding_model}${meta.embedding_dim ? ` (dim ${meta.embedding_dim})` : ''}`)
  const totalFacts = db.prepare(`SELECT COUNT(*) AS n FROM facts WHERE status IN (${statuses.map(() => '?').join(',')})`).get(...statuses).n
  lines.push(`> scope: ${scope} | entities: ${entities.length} | facts: ${totalFacts}`)
  lines.push('')
  const exportedLinks = new Map()
  for (const entity of entities) {
    const facts = db.prepare(`SELECT f.*, e.name AS entity_name, e.type AS entity_type FROM facts f JOIN entities e ON e.id=f.entity_id
      WHERE f.entity_id=? AND f.status IN (${statuses.map(() => '?').join(',')}) ORDER BY f.predicate ASC, f.recorded_at ASC, f.id ASC`).all(entity.id, ...statuses)
    lines.push(`# ${entity.name}`)
    lines.push('')
    lines.push(`- type: ${entity.type} | status: ${entity.status}${entity.summary ? ` | summary: ${entity.summary}` : ''}`)
    if (facts.length) {
      for (const f of facts) {
        const detail = f.detail ? ` — ${f.detail}` : ''
        const sources = includeSources ? db.prepare('SELECT s.locator, s.kind FROM sources s JOIN fact_sources fs ON fs.source_id=s.id WHERE fs.fact_id=? ORDER BY s.id ASC LIMIT 2').all(f.id).map((s) => s.locator) : []
        const sourceText = sources.length ? ` [来源: ${sources.join('; ')}]` : ''
        const statusText = f.status === 'active' ? '' : ` [${f.status}]`
        const valid = (f.valid_from || f.valid_to) ? ` [valid: ${f.valid_from ?? '…'} → ${f.valid_to ?? '…'}]` : ''
        lines.push(`- ${f.predicate}: ${f.value}${detail}${sourceText}${statusText}${valid}`)
      }
    } else lines.push('- （无当前事实）')
    lines.push('')
    for (const l of linkRowsFor(db, 'entity', entity.id)) exportedLinks.set(l.id, l)
  }
  // Also include fact-level links when both endpoints are in the exported facts/entities.
  const exportedFactIds = new Set(entities.flatMap((e) => db.prepare(`SELECT id FROM facts WHERE entity_id=? AND status IN (${statuses.map(() => '?').join(',')})`).all(e.id, ...statuses).map((r) => r.id)))
  const exportedEntityIds = new Set(entities.map((e) => e.id))
  for (const l of db.prepare('SELECT * FROM links ORDER BY id ASC').all()) {
    const fromOk = l.from_type === 'entity' ? exportedEntityIds.has(l.from_id) : exportedFactIds.has(l.from_id)
    const toOk = l.to_type === 'entity' ? exportedEntityIds.has(l.to_id) : exportedFactIds.has(l.to_id)
    if (fromOk && toOk) exportedLinks.set(l.id, l)
  }
  if (exportedLinks.size) {
    lines.push('## Relations')
    lines.push('')
    for (const l of [...exportedLinks.values()].sort((a, b) => a.id - b.id)) {
      lines.push(`- ${l.from_type}:${l.from_id} → ${l.relation} → ${l.to_type}:${l.to_id}`)
    }
    lines.push('')
  }
  lines.push('---')
  lines.push('')
  lines.push('_Deterministic snapshot exported by @caleee/dsh-knowledge. Docs are an output, not the source of truth._')
  lines.push('')
  return lines.join('\n')
}

export function exportKnowledge(root, payload = {}) {
  const out = safeString(payload.out).trim()
  if (!out) throw new KnowledgeError('export 需要 out（目录或 .md 文件，相对项目根或绝对路径）', 'INVALID_ARGS')
  const scope = payload.scope === 'all' ? 'all' : 'active'
  const entityIds = Array.isArray(payload.entityIds) ? payload.entityIds : (payload.entityIds ? [payload.entityIds] : null)
  return withConn(root, {}, ({ db, root: projectRoot }) => {
    const content = exportFileContent(db, { scope, entityIds, includeSources: payload.includeSources !== false })
    const target = resolve(projectRoot, out)
    const file = extname(target).toLowerCase() === '.md' ? target : join(target, 'knowledge-export.md')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content, 'utf8')
    return { ok: true, out: file, relative: relative(projectRoot, file), bytes: Buffer.byteLength(content), scope, bytesLabel: `${Buffer.byteLength(content)} bytes` }
  })
}

// ---------------------------------------------------------------------------
// One-time docs import → candidate inbox
// ---------------------------------------------------------------------------

function walkDocs(roots) {
  const files = []
  const ignoreDirs = new Set(['node_modules', '.git', '.vitepress', 'dist', 'build', '.next', 'coverage'])
  const visit = (dir) => {
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { if (!ignoreDirs.has(entry.name)) visit(full) }
      else if (entry.isFile() && /\.(md|markdown)$/i.test(entry.name)) files.push(full)
    }
  }
  for (const root of roots) {
    const abs = resolve(root)
    if (!existsSync(abs)) continue
    const st = statSync(abs)
    if (st.isDirectory()) visit(abs)
    else if (st.isFile() && /\.(md|markdown)$/i.test(abs)) files.push(abs)
  }
  return files
}

function docSections(text) {
  const lines = text.split(/\r?\n/)
  const sections = []
  let current = null
  let inFence = false
  const flush = () => {
    if (!current) return
    const body = current.body.join('\n').trim()
    if (body || current.heading) sections.push({ ...current, body })
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^```/.test(line.trim())) inFence = !inFence
    const heading = !inFence ? line.match(/^(#{1,6})\s+(.+?)\s*$/) : null
    if (heading) {
      flush()
      current = { heading: heading[2].trim(), level: heading[1].length, startLine: i + 1, body: [] }
    } else if (!current) {
      if (line.trim()) current = { heading: '', level: 0, startLine: i + 1, body: [line] }
    } else current.body.push(line)
  }
  flush()
  return sections
}

export function importDocsKnowledge(root, paths = [], options = {}) {
  const inputs = Array.isArray(paths) ? paths : (paths ? [paths] : [])
  if (!inputs.length) throw new KnowledgeError('import-docs 需要至少一个 docs 路径', 'INVALID_ARGS')
  const projectRoot = resolve(root)
  const files = walkDocs(inputs.map((p) => resolve(projectRoot, p)))
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 2000)
  const dryRun = options.dryRun === true
  const conn = openKnowledgeDb(projectRoot)
  const { db } = conn
  const now = nowIso()
  const actor = options.actor ?? 'cli'
  const result = { ok: true, files: files.length, sections: 0, candidates: 0, added: [], duplicates: [], skipped: 0, dryRun }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const file of files) {
      let text
      try { text = readFileSync(file, 'utf8') } catch { result.skipped++; continue }
      const rel = relative(projectRoot, file)
      const fileHash = sha256(text)
      const sections = docSections(text)
      result.sections += sections.length
      for (const section of sections) {
        if (result.candidates >= limit) break
        const trimmed = section.body.trim()
        if (!section.heading && trimmed.length < 20) continue
        if (section.heading && !trimmed && section.level > 2) continue
        const heading = section.heading || basename(file, extname(file))
        const bodyText = trimmed.replace(/\s+/g, ' ').trim()
        const excerpt = Array.from(bodyText).slice(0, MAX_EXCERPT).join('')
        const textOut = Array.from(`${heading}${bodyText ? ` — ${bodyText.slice(0, 500)}` : ''}`).slice(0, 2000).join('')
        const source = { kind: 'file', locator: `file:${rel}:${section.startLine}`, title: heading, excerpt: excerpt || undefined }
        const dedupeKey = sha256(`doc_import\u0000${fileHash}\u0000${section.heading}\u0000${section.startLine}\u0000${bodyText.slice(0, 200)}`)
        result.candidates++
        if (dryRun) { result.added.push(`preview:${rel}:${section.startLine}`); continue }
        const item = { kind: 'doc_import', text: textOut, source, dedupeKey, payload: { heading, file: rel, line: section.startLine, fileHash, excerpt } }
        const r = insertCandidate(db, item, { defaultSource: options.defaultSource }, { actor, now })
        if (r.duplicate) result.duplicates.push(r.id)
        else result.added.push(r.id)
      }
    }
    if (dryRun) db.exec('ROLLBACK')
    else db.exec('COMMIT')
    return result
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    if (err instanceof KnowledgeError) throw err
    throw new KnowledgeError(`import-docs 失败：${sanitizeError(err)}`, 'IMPORT_FAILED')
  } finally { conn.close() }
}

export function purgeKnowledge(root, { confirm = false, actor = 'cli' } = {}) {
  if (confirm !== true) throw new KnowledgeError('purge 会硬删除全部知识数据，必须显式 confirm/--yes', 'CONFIRM_REQUIRED')
  const conn = openKnowledgeDb(root)
  const { db } = conn
  const now = nowIso()
  const counts = { entities: db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, facts: db.prepare('SELECT COUNT(*) AS n FROM facts').get().n, candidates: db.prepare('SELECT COUNT(*) AS n FROM candidates').get().n }
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const table of ['fact_sources', 'entity_aliases', 'links', 'facts', 'entities', 'sources', 'candidates', 'vector_state', 'vec_rows', 'audit_log']) db.exec(`DELETE FROM ${table}`)
    db.exec('DELETE FROM facts_fts'); db.exec('DELETE FROM entities_fts')
    try { db.exec('DELETE FROM vec_facts') } catch {}
    // Keep exactly one audit record proving the purge happened; prior audit
    // history is removed with the rest of the knowledge data.
    addAudit(db, { actor, action: 'purge', targetType: 'database', targetId: conn.dbPath, before: counts, after: { purged: true, auditRetained: true }, at: now })
    db.exec('COMMIT')
    return { ok: true, purged: counts, auditRetained: true }
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw new KnowledgeError(`purge 失败：${sanitizeError(err)}`, 'PURGE_FAILED')
  } finally { conn.close() }
}

// Re-export a few helpers used by tests and CLI.
export { factEmbeddingText, hashFactText, sanitizeError, normalizeSource }
