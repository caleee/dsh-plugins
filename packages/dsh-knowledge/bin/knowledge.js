#!/usr/bin/env node
/**
 * `knowledge` — CLI for @caleee/dsh-knowledge.
 *
 * Uses exactly the same lib.js kernel as the DSH plugin. It never reads or modifies DSH
 * profile files: embedding configuration comes from KNOWLEDGE_EMBEDDING_* env vars or
 * --embedding-* flags. Exit codes: 0 success, 1 user/data/dependency error, 2 usage/config.
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  KnowledgeError, captureKnowledge, consolidateKnowledge, embeddingConfigFromArgs, exportKnowledge,
  findExistingKnowledgeRoot, getKnowledge, historyKnowledge, importDocsKnowledge, initKnowledge,
  purgeKnowledge, reindexKnowledge, searchKnowledge, writeKnowledge,
} from '../lib.js'

const PKG_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json')
const VALUE_FLAGS = new Set([
  'root', 'mode', 'limit', 'status', 'as-of', 'valid-at', 'include', 'input', 'out', 'scope', 'entity', 'type',
  'relation-depth', 'embedding-base-url', 'embedding-api-key', 'embedding-model', 'embedding-dimensions',
  'target', 'source', 'reason',
])
const BOOL_FLAGS = new Set([
  'json', 'include-history', 'dry-run', 'embeddings', 'rebuild', 'yes', 'help', 'version', 'with-relations', 'include-audit', 'include-sources', 'no-sources',
])

function usage() {
  return `knowledge — DSH 原生项目知识库 CLI

用法:
  knowledge init [--root <dir>]
  knowledge status [--json]
  knowledge search <query> [--mode auto|fts|vector|hybrid] [--limit N] [--status s1,s2]
                   [--entity <ref>] [--type <type>] [--include-history] [--as-of TIME] [--valid-at TIME]
                   [--with-relations] [--json]
  knowledge get <id|entity:type/name> [--include sources,links,history,aliases] [--relation-depth N]
                [--as-of TIME] [--valid-at TIME] [--json]
  knowledge write --input <json|-> [--dry-run] [--json]
  knowledge capture --input <json|-> [--json]
  knowledge consolidate list [--limit N] [--json]
  knowledge consolidate resolve --input <json|-> [--dry-run] [--yes] [--json]
  knowledge consolidate merge-entities --input <json|-> | --target <entityId> --source <entityId>... [--reason <text>] [--dry-run] [--yes] [--json]
  knowledge history <factId|entityId> [--as-of TIME] [--limit N] [--json]
  knowledge export --out <dir|file.md> [--scope active|all] [--entity <id>]... [--no-sources] [--json]
  knowledge reindex [--embeddings] [--rebuild --yes] [--json]
  knowledge import-docs <path...> [--limit N] [--dry-run] [--json]
  knowledge purge --yes [--json]

通用:
  --root <dir>     指定项目根（默认从 cwd 向上查找 .agents/knowledge/knowledge.db）
  --json           输出机器可读 JSON
  --version        显示版本
  --help           显示本帮助

Embedding（CLI 不读取 DSH profile）:
  --embedding-base-url <url> / KNOWLEDGE_EMBEDDING_BASE_URL
  --embedding-api-key <key> / KNOWLEDGE_EMBEDDING_API_KEY
  --embedding-model <id> / KNOWLEDGE_EMBEDDING_MODEL
  --embedding-dimensions <n> / KNOWLEDGE_EMBEDDING_DIMENSIONS
`
}

class UsageError extends Error {}

function parse(argv) {
  const flags = {}
  const positional = []
  let i = 0
  while (i < argv.length) {
    const token = argv[i]
    if (token === '--') { positional.push(...argv.slice(i + 1)); break }
    if (token.startsWith('--')) {
      const body = token.slice(2)
      let name = body
      let inline = null
      const eq = body.indexOf('=')
      if (eq >= 0) { name = body.slice(0, eq); inline = body.slice(eq + 1) }
      if (BOOL_FLAGS.has(name)) {
        if (inline != null) throw new UsageError(`--${name} 是开关，不能带值`)
        flags[name] = true
      } else if (VALUE_FLAGS.has(name)) {
        let value = inline
        if (value == null) {
          if (i + 1 >= argv.length) throw new UsageError(`--${name} 需要一个值`)
          value = argv[++i]
        }
        if (name === 'entity' || name === 'out' || name === 'source') {
          // Repeated flags accumulate for the few list-like options; single values remain strings.
          (flags[name] ??= []).push(value)
          continue
        }
        flags[name] = value
      } else throw new UsageError(`未知选项 --${name}`)
    } else positional.push(token)
    i++
  }
  return { flags, positional }
}

function numberFlag(value, name, fallback = undefined) {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) throw new UsageError(`--${name} 需要数字`)
  return n
}

function jsonFlag(flags) { return flags.json === true }

function printJson(value) { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`) }

function embeddingFrom(flags) {
  try { return embeddingConfigFromArgs(flags) } catch (err) { throw new UsageError(String(err?.message ?? err)) }
}

function projectRoot(flags, { forInit = false } = {}) {
  if (typeof flags.root === 'string' && flags.root.trim()) return resolve(flags.root.trim())
  if (forInit) return process.cwd()
  const existing = findExistingKnowledgeRoot(process.cwd())
  if (!existing) throw new KnowledgeError('未找到 .agents/knowledge/knowledge.db（先 knowledge init，或用 --root 指定项目根）', 'NOT_INITIALIZED')
  return existing
}

function writableProjectRoot(flags) {
  if (typeof flags.root === 'string' && flags.root.trim()) return resolve(flags.root.trim())
  return findExistingKnowledgeRoot(process.cwd()) ?? process.cwd()
}

async function readInput(flags) {
  const source = flags.input
  if (typeof source !== 'string' || !source) throw new UsageError('需要 --input <json|->')
  let raw
  if (source === '-') raw = readFileSync(0, 'utf8')
  else raw = readFileSync(resolve(source), 'utf8')
  try { return JSON.parse(raw) } catch (err) { throw new UsageError(`--input 不是合法 JSON：${String(err?.message ?? err)}`) }
}

function includeList(value) {
  if (typeof value !== 'string') return undefined
  return value.split(',').map((x) => x.trim()).filter(Boolean)
}

function fmtSource(s) { return s ? `${s.kind}:${s.locator}${s.excerpt ? `（${s.excerpt.slice(0, 80)}）` : ''}` : '' }

function humanSearch(result) {
  const lines = []
  const vector = result.vector ? result.vector.status : 'disabled'
  lines.push(`查询 "${result.query}" (${result.mode})：${result.total} 条，向量=${vector}${result.vector?.reason ? `（${result.vector.reason}）` : ''}`)
  for (const r of result.results ?? []) {
    const e = r.entity ? `${r.entity.name}(${r.entity.type})` : ''
    lines.push(`- [${r.id}] ${e} ${r.predicate}: ${r.value}${r.detail ? ` — ${r.detail}` : ''} · ${r.status} · ${r.matchedBy} · score=${r.score}`)
    if (r.sources?.length) lines.push(`  sources: ${r.sources.map(fmtSource).join(' | ')}`)
  }
  if (result.entities?.length) lines.push(`entities: ${result.entities.map((e) => `${e.name}(${e.type})`).join(', ')}`)
  if (result.meta) lines.push(`meta: model=${result.meta.embeddingModel ?? '-'} dim=${result.meta.embeddingDim ?? '-'}`)
  return lines.join('\n')
}

function humanWrite(result) {
  const c = result.created
  const prefix = result.dryRun ? 'DRY-RUN 预览' : '已写入'
  return `${prefix}：entities=${c.entities.length}, facts=${c.facts.length}, links=${c.links.length}; 更新=${result.updated?.length ?? 0}; 重复合并=${result.duplicates?.length ?? 0}; retracted=${result.retracted?.length ?? 0}`
}

function printError(err) {
  if (err instanceof UsageError) { process.stderr.write(`knowledge: ${err.message}\n`); return 2 }
  if (err instanceof KnowledgeError) { process.stderr.write(`knowledge: [${err.code}] ${err.message}\n`); return 1 }
  process.stderr.write(`knowledge: ${String(err?.message ?? err)}\n`)
  return 1
}

async function main() {
  let parsed
  try { parsed = parse(process.argv.slice(2)) } catch (err) { process.exitCode = printError(err); return }
  const { flags, positional } = parsed
  if (flags.version) { process.stdout.write(`${JSON.parse(readFileSync(PKG_FILE, 'utf8')).version}\n`); return }
  if (flags.help || positional[0] === 'help' || positional.length === 0) { process.stdout.write(usage()); process.exitCode = positional.length === 0 && !flags.help ? 2 : 0; return }

  const command = positional[0]
  try {
    if (command === 'init') {
      const root = projectRoot(flags, { forInit: true })
      const result = initKnowledge(root)
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`已初始化项目知识库：${result.dbPath}\n`)
      return
    }

    if (command === 'search') {
      const query = positional.slice(1).join(' ')
      if (!query) throw new UsageError('search 需要 query')
      const root = projectRoot(flags)
      const args = {
        query, mode: flags.mode || 'auto', limit: numberFlag(flags.limit, 'limit', 10), status: flags.status,
        entity: Array.isArray(flags.entity) ? flags.entity[0] : flags.entity, type: flags.type,
        includeHistory: flags['include-history'] === true, asOf: flags['as-of'], validAt: flags['valid-at'],
        withRelations: flags['with-relations'] === true,
      }
      const result = await searchKnowledge(root, args, { embedding: embeddingFrom(flags) })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`${humanSearch(result)}\n`)
      return
    }

    if (command === 'get') {
      const target = positional[1]
      if (!target) throw new UsageError('get 需要 id 或 entity:type/name')
      const root = projectRoot(flags)
      const args = { include: includeList(flags.include), relationDepth: numberFlag(flags['relation-depth'], 'relation-depth', 1), asOf: flags['as-of'], validAt: flags['valid-at'], includeAudit: flags['include-audit'] === true }
      if (target.startsWith('entity:')) {
        const rest = target.slice('entity:'.length)
        const slash = rest.indexOf('/')
        args.entity = slash >= 0 ? { type: rest.slice(0, slash), name: rest.slice(slash + 1) } : { name: rest }
      } else args.id = target
      const result = getKnowledge(root, args)
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    if (command === 'write') {
      if (typeof flags.input !== 'string' || !flags.input) throw new UsageError('write 需要 --input <json|->')
      const root = writableProjectRoot(flags)
      const payload = await readInput(flags)
      initKnowledge(root)
      if (flags.yes === true) payload.confirm = true
      if (payload.dryRun === true) flags['dry-run'] = true
      if (flags['dry-run'] === true) payload.dryRun = true
      const result = writeKnowledge(root, payload, { actor: 'cli' })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`${humanWrite(result)}\n`)
      return
    }

    if (command === 'capture') {
      if (typeof flags.input !== 'string' || !flags.input) throw new UsageError('capture 需要 --input <json|->')
      const root = writableProjectRoot(flags)
      const payload = await readInput(flags)
      initKnowledge(root)
      const result = captureKnowledge(root, payload, { actor: 'cli' })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`候选入队：added=${result.added.length}, duplicates=${result.duplicates.length}\n`)
      return
    }

    if (command === 'consolidate') {
      const sub = positional[1]
      if (sub !== undefined && sub !== 'list' && sub !== 'resolve' && sub !== 'merge-entities') throw new UsageError(`未知 consolidate 子命令 '${sub}'（list|resolve|merge-entities）`)
      if (sub === 'resolve' && (typeof flags.input !== 'string' || !flags.input)) throw new UsageError('consolidate resolve 需要 --input <json|->')
      if (sub === 'merge-entities' && typeof flags.input !== 'string' && (typeof flags.target !== 'string' || !flags.source)) throw new UsageError('consolidate merge-entities 需要 --input <json|-> 或 --target <entityId> --source <entityId>...')
      const root = projectRoot(flags)
      if (sub === 'list' || !sub) {
        const result = consolidateKnowledge(root, { action: 'list', limit: numberFlag(flags.limit, 'limit', 20) })
        if (jsonFlag(flags)) printJson(result); else {
          process.stdout.write(`pending=${result.pending}\n`)
          for (const c of result.candidates) process.stdout.write(`- [${c.id}] (${c.kind}) ${c.text} | source=${c.source?.kind}:${c.source?.locator} | similar=${(c.similarFacts ?? []).map((f) => f.id).join(',') || '-'}\n`)
        }
        return
      }
      if (sub === 'resolve') {
        const payload = await readInput(flags)
        const decisions = Array.isArray(payload) ? payload : (payload.decisions ?? payload.decision ?? [])
        const result = consolidateKnowledge(root, { action: 'resolve', decisions, dryRun: flags['dry-run'] === true || payload.dryRun === true, confirm: flags.yes === true || payload.confirm === true }, { actor: 'cli' })
        if (jsonFlag(flags)) printJson(result); else process.stdout.write(`${result.dryRun ? 'DRY-RUN 预览' : '已审核'} ${result.results.length} 条候选\n`)
        return
      }
      if (sub === 'merge-entities') {
        const input = typeof flags.input === 'string' ? await readInput(flags) : {}
        const payload = {
          ...input,
          targetId: flags.target ?? input.targetId,
          sourceIds: flags.source ? (Array.isArray(flags.source) ? flags.source : [flags.source]) : input.sourceIds,
          reason: flags.reason ?? input.reason,
        }
        const result = consolidateKnowledge(root, { action: 'merge_entities', ...payload, dryRun: flags['dry-run'] === true || payload.dryRun === true, confirm: flags.yes === true || payload.confirm === true }, { actor: 'cli' })
        if (jsonFlag(flags)) printJson(result); else process.stdout.write(`${result.dryRun ? 'DRY-RUN 预览' : '已合并'}：target=${result.targetId}, sources=${result.merged.length}\n`)
        return
      }
    }

    if (command === 'history') {
      const id = positional[1]
      if (!id) throw new UsageError('history 需要 factId 或 entityId')
      const root = projectRoot(flags)
      const args = { limit: numberFlag(flags.limit, 'limit', 50), asOf: flags['as-of'] }
      if (id.startsWith('ent_')) args.entityId = id; else args.factId = id
      const result = historyKnowledge(root, args)
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return
    }

    if (command === 'export') {
      const out = Array.isArray(flags.out) ? flags.out[0] : flags.out
      if (!out) throw new UsageError('export 需要 --out <dir|file.md>')
      const root = projectRoot(flags)
      const result = exportKnowledge(root, { out, scope: flags.scope || 'active', entityIds: flags.entity, includeSources: flags['no-sources'] !== true })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`已导出 ${result.relative}（${result.bytes} bytes）\n`)
      return
    }

    if (command === 'reindex') {
      const action = flags.rebuild ? 'rebuild' : (flags.embeddings ? 'embeddings' : 'status')
      if (flags.rebuild && flags.yes !== true) throw new UsageError('reindex --rebuild 需要 --yes 确认（会删除并重建全部向量）')
      const root = projectRoot(flags)
      const result = await reindexKnowledge(root, { action, confirm: flags.yes === true }, { embedding: embeddingFrom(flags) })
      if (jsonFlag(flags)) printJson(result); else {
        if (action === 'status') process.stdout.write(`root=${result.root ?? root} db=${result.dbPath ?? '-'} lastIndexedAt=${result.lastIndexedAt ?? '-'}\nfacts=${result.counts.facts} ready=${result.counts.ready} pending=${result.counts.pending} stale=${result.counts.stale} failed=${result.counts.failed} missing=${result.counts.missing} coverage=${result.coverage}; model=${result.pinnedModel ?? '-'} dim=${result.pinnedDim ?? '-'}; sqlite-vec=${result.vector.loaded ? 'ok' : `unavailable (${result.vector.error ?? 'unknown'})`}\n`)
        else process.stdout.write(`${action}: embedded=${result.embedded}, failed=${result.failed}, total=${result.total}, model=${result.pinnedModel ?? '-'}, dim=${result.pinnedDim ?? '-'}, root=${result.root ?? root}, db=${result.dbPath ?? '-'}, lastIndexedAt=${result.lastIndexedAt ?? '-'}\n`)
      }
      if (action !== 'status' && result.ok === false) {
        process.stderr.write(`knowledge: ${action} 未全部成功：failed=${result.failed}, total=${result.total}${result.errors?.[0] ? `（${result.errors[0]}）` : ''}\n`)
        process.exitCode = 1
      }
      return
    }

    if (command === 'import-docs') {
      const paths = positional.slice(1)
      if (!paths.length) throw new UsageError('import-docs 需要至少一个路径')
      const root = projectRoot(flags)
      const result = importDocsKnowledge(root, paths, { limit: numberFlag(flags.limit, 'limit', 200), dryRun: flags['dry-run'] === true, actor: 'cli' })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`import-docs: files=${result.files}, sections=${result.sections}, candidates=${result.candidates}, added=${result.added.length}, duplicates=${result.duplicates.length}, skipped=${result.skipped}${result.dryRun ? ' (dry-run)' : ''}\n`)
      return
    }

    if (command === 'purge') {
      if (flags.yes !== true) throw new UsageError('purge 需要 --yes 确认（会硬删除全部知识数据并写审计）')
      const root = projectRoot(flags)
      const result = purgeKnowledge(root, { confirm: true, actor: 'cli' })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`已清空知识库：${JSON.stringify(result.purged)}\n`)
      return
    }

    if (command === 'status') {
      const root = projectRoot(flags)
      const result = await reindexKnowledge(root, { action: 'status' })
      if (jsonFlag(flags)) printJson(result); else process.stdout.write(`root=${result.root ?? root}\ndb=${result.dbPath ?? '-'}\nlastIndexedAt=${result.lastIndexedAt ?? '-'}\nfacts=${result.counts.facts} active/contested=${result.counts.activeContested} ready=${result.counts.ready} pending=${result.counts.pending} stale=${result.counts.stale} failed=${result.counts.failed} missing=${result.counts.missing} coverage=${result.coverage}\nmodel=${result.pinnedModel ?? '-'} dim=${result.pinnedDim ?? '-'}; sqlite-vec=${result.vector.loaded ? 'ok' : `unavailable (${result.vector.error ?? 'unknown'})`}\n`)
      return
    }

    throw new UsageError(`未知命令 '${command}'（knowledge --help 查看用法）`)
  } catch (err) {
    process.exitCode = printError(err)
  }
}

await main()
