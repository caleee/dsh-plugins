// @caleee/dsh-rtk — RTK token compression for DeepSeek Harness.
//
// Host entry: per-agent shell shadowing (prefix rewrite), post-execute pipe
// compression with guards + spill fallback, the remote stats service consumed
// by the web client, and the embedded model guidance (system prompt section +
// virtual skill). Pure logic lives in lib.js, process helpers in runner.js.

import { mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import Schema from '@deepseek-ai/schemastery'
import {
  RTK_MIN_VERSION,
  DEFAULT_FILTERS,
  RUNTIME_DEFAULTS,
  DEPLOY_DEFAULTS,
  analyzePrefixCommand,
  validateAndApplyRewrite,
  injectRtkEnv,
  familyOfCommand,
  compressStdout,
  finalizePipeCandidate,
  spillHint,
  estimateTokens,
  sanitizeWorkdir,
  aggregateOverview,
} from './lib.js'
import { createRtkRunner } from './runner.js'

export const name = 'dsh-rtk'

const HERE = dirname(fileURLToPath(import.meta.url))
export const SKILL_FILE = join(HERE, 'skill', 'SKILL.md')
export const SKILL_NAME = 'rtk'
export const SKILL_RANK = 0
export const SKILL_DESCRIPTION = 'DSH 内置 RTK 压缩口径：改写与压缩的触发边界、四种省略标记如何取回、如何用 rtk bypass 绕开。'
export const REMOTE_SERVICE = 'rtkStats'
export const REMOTE_MARKER = '@deepseek-ai/dsh-typert-protocol/remote-methods'
export const USAGE_SECTION = 'rtk-usage'
export const SHELL_TOOLS = ['bash', 'pwsh']
const SHADOW_MARK = Symbol.for('caleee.dsh-rtk.shadow')

function startTimer() {
  const started = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0
  return () => (started && typeof performance.now === 'function' ? Math.max(0, Math.round(performance.now() - started)) : 0)
}

function nonNegInt(value) {
  return Math.max(0, Math.trunc(Number(value) || 0))
}

/**
 * 常驻 system prompt 摘要：只描述当前真正生效的形态，未启用时不提改写/压缩/绕过入口。
 * @param {{ activeForms?: string[], ready?: boolean }} [state]
 */
export function buildUsageText({ activeForms = [], ready = true } = {}) {
  const prefix = activeForms.includes('prefix')
  const pipe = activeForms.includes('pipe')
  const lines = []
  if (prefix && pipe) {
    lines.push('[rtk] 已对 shell 命令启用 RTK 改写与输出压缩：命令可能被改写为 `rtk <工具> ...`，shell 输出可能被裁剪。')
  } else if (prefix) {
    lines.push('[rtk] 已对 shell 命令启用 RTK 改写：命令可能被改写为 `rtk <工具> ...`。')
  } else if (pipe) {
    lines.push('[rtk] 已对 shell 输出启用 RTK 压缩：工具输出可能被裁剪。')
  } else {
    lines.push(`[rtk] 当前未启用 RTK 命令改写与输出压缩${ready ? '' : '（rtk 未就绪）'}：命令按原样执行，输出不压缩。`)
    return lines.join('\n')
  }
  if (pipe) {
    lines.push('- `[+N lines omitted]` / `[+N chars omitted]` / `[+N more ...]` / `… +N more failures` / `[+N hidden: rtk recall <hash>]` 都表示中段被裁剪；原文仍在 rtk 历史/recall 库，或已保存为 spill 文件（结果里的路径可用 read 工具读取）。')
    lines.push('- 读源码、读文件用 read 工具，不要用 cat/sed/rg 读源码；读取类命令不会被压缩。')
  }
  if (prefix) {
    lines.push('- 单条命令想完全绕开 rtk：用 `rtk bypass <命令>`（唯一干净写法）。不要用 `--no-compact` 或 `RTK_DISABLED=1`。')
    lines.push('- prefix 统计按“命令改写次数”计，真实 token 节省看 `rtk gain`（账本 $DSH_HOME/rtk/history.db）。')
  }
  if (pipe) {
    lines.push('- pipe 节省由本插件统计（$DSH_HOME/rtk/dsh-events.db）。')
  }
  lines.push('- 开关与选项在 DSH 的 RTK 设置卡与统计页。')
  return lines.join('\n')
}

export const Config = Schema.object({
  enabled: Schema.boolean().volatile().description('总开关；不设时跟随 rtk>=1.4.0 就绪状态自动启用，手动切换后固定。'),
  enabledForms: Schema.array(Schema.union(['prefix', 'pipe'])).default([...RUNTIME_DEFAULTS.enabledForms]).volatile().description('启用的形态：prefix（按 agent 改写命令，默认开）与 pipe（压缩 shell 结果，默认关）。'),
  denyCommands: Schema.array(Schema.string()).default([]).volatile().description('额外永不改写的命令头（命令名/二进制名，如 aws、kubectl）。'),
  enabledFilters: Schema.array(Schema.string()).default([...RUNTIME_DEFAULTS.enabledFilters]).volatile().description('允许的 pipe filter 白名单。'),
  minBytes: Schema.natural().min(0).default(RUNTIME_DEFAULTS.minBytes).volatile().description('stdout 小于该字节数不进入压缩。'),
  minGainRatio: Schema.number().min(0).max(1).default(RUNTIME_DEFAULTS.minGainRatio).volatile().description('最终模型可见字节必须严格小于 原始字节 × 该比例 才接受压缩。'),
  stdoutCapBytes: Schema.natural().min(1).default(RUNTIME_DEFAULTS.stdoutCapBytes).volatile().description('压缩后 stdout 的硬上限，超出直接放弃。'),
  windowHeadLines: Schema.natural().min(0).default(RUNTIME_DEFAULTS.windowHeadLines).volatile().description('window filter 保留的头部行数。'),
  windowTailLines: Schema.natural().min(0).default(RUNTIME_DEFAULTS.windowTailLines).volatile().description('window filter 保留的尾部行数。'),
  warnHint: Schema.boolean().default(RUNTIME_DEFAULTS.warnHint).volatile().description('压缩结果是否附带取回提示行；无论开关与否都先把原文落进 spillStore，落不进则放弃压缩。'),
  pipeTimeoutMs: Schema.natural().min(1).default(DEPLOY_DEFAULTS.pipeTimeoutMs).description('单次 rtk pipe 超时（装配时读取）。'),
  rewriteTimeoutMs: Schema.natural().min(1).default(DEPLOY_DEFAULTS.rewriteTimeoutMs).description('单次 rtk rewrite 超时（装配时读取）。'),
  rewriteCacheSize: Schema.natural().min(1).default(DEPLOY_DEFAULTS.rewriteCacheSize).description('改写缓存条数（装配时读取）。'),
  logFilterMode: Schema.union(['off', 'skip']).default(DEPLOY_DEFAULTS.logFilterMode).volatile().description('日志命令相关 filter（window/hook）的处置：off=照常尝试，skip=跳过不改写不压缩。'),
})

function valueOf(raw, fallback) {
  if (raw && typeof raw === 'object' && typeof raw.get === 'function') {
    try {
      const v = raw.get()
      return v === undefined ? fallback : v
    } catch {
      return fallback
    }
  }
  return raw === undefined ? fallback : raw
}

export function readConfig(config) {
  const source = config && typeof config === 'object' ? config : {}
  const rawEnabled = valueOf(source.enabled, undefined)
  const pinned = rawEnabled === true ? true : rawEnabled === false ? false : undefined
  const formsRaw = valueOf(source.enabledForms, RUNTIME_DEFAULTS.enabledForms)
  const forms = Array.isArray(formsRaw) ? formsRaw.filter((f) => f === 'prefix' || f === 'pipe') : [...RUNTIME_DEFAULTS.enabledForms]
  const denyRaw = valueOf(source.denyCommands, RUNTIME_DEFAULTS.denyCommands)
  const filtersRaw = valueOf(source.enabledFilters, RUNTIME_DEFAULTS.enabledFilters)
  const int = (value, fallback, min = 0) => {
    const n = Number(value)
    return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback
  }
  const ratioRaw = Number(valueOf(source.minGainRatio, RUNTIME_DEFAULTS.minGainRatio))
  const ratio = Number.isFinite(ratioRaw) ? Math.min(1, Math.max(0, ratioRaw)) : RUNTIME_DEFAULTS.minGainRatio
  const logMode = valueOf(source.logFilterMode, DEPLOY_DEFAULTS.logFilterMode) === 'skip' ? 'skip' : 'off'
  return {
    enabledPinned: pinned,
    forms,
    denyCommands: Array.isArray(denyRaw) ? denyRaw.filter((d) => typeof d === 'string' && d.length > 0) : [],
    enabledFilters: Array.isArray(filtersRaw) ? filtersRaw.filter((f) => typeof f === 'string' && f.length > 0) : [...DEFAULT_FILTERS],
    minBytes: int(valueOf(source.minBytes, RUNTIME_DEFAULTS.minBytes), RUNTIME_DEFAULTS.minBytes),
    minGainRatio: ratio,
    stdoutCapBytes: int(valueOf(source.stdoutCapBytes, RUNTIME_DEFAULTS.stdoutCapBytes), RUNTIME_DEFAULTS.stdoutCapBytes, 1),
    windowHeadLines: int(valueOf(source.windowHeadLines, RUNTIME_DEFAULTS.windowHeadLines), RUNTIME_DEFAULTS.windowHeadLines),
    windowTailLines: int(valueOf(source.windowTailLines, RUNTIME_DEFAULTS.windowTailLines), RUNTIME_DEFAULTS.windowTailLines),
    warnHint: valueOf(source.warnHint, RUNTIME_DEFAULTS.warnHint) !== false,
    deploy: {
      pipeTimeoutMs: int(valueOf(source.pipeTimeoutMs, DEPLOY_DEFAULTS.pipeTimeoutMs), DEPLOY_DEFAULTS.pipeTimeoutMs, 1),
      rewriteTimeoutMs: int(valueOf(source.rewriteTimeoutMs, DEPLOY_DEFAULTS.rewriteTimeoutMs), DEPLOY_DEFAULTS.rewriteTimeoutMs, 1),
      rewriteCacheSize: int(valueOf(source.rewriteCacheSize, DEPLOY_DEFAULTS.rewriteCacheSize), DEPLOY_DEFAULTS.rewriteCacheSize, 1),
      logFilterMode: logMode,
    },
  }
}

function agentKey(agent) {
  return String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? '')
}

function readSkillBody() {
  try {
    return readFileSync(SKILL_FILE, 'utf8')
  } catch {
    return ''
  }
}

export function apply(ctx, config = {}, options = {}) {
  const warn = (message) => {
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(`dsh-rtk: ${message}`)
    } catch {
      // logging must never break the plugin
    }
  }
  const homeDir = options?.homeDir ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()
  const runner = options?.runner ?? createRtkRunner({ dshHome: homeDir, env: process.env, rtkBin: options?.rtkBin, deploy: readConfig(config).deploy, logger: { warn } })
  const safeExecutor = (fn) => {
    try {
      fn()
    } catch (err) {
      warn(String(err?.message ?? err))
    }
  }

  // Cordis exposes a Service through `ctx.get(name)`; reading `ctx.<service>` on a
  // fiber that did not declare it throws a Proxy error. Try the supported accessor
  // first, then tolerate plain mock contexts that only define the property.
  function resolveSpillStore() {
    try {
      if (typeof ctx?.get === 'function') {
        const store = ctx.get('spillStore')
        if (store && typeof store.saveText === 'function') return store
      }
    } catch {
      // fall through to the direct property read
    }
    try {
      const store = ctx?.spillStore
      if (store && typeof store.saveText === 'function') return store
    } catch {
      // the Proxy throws when the service was not injected/declared
    }
    return undefined
  }

  // ---------------------------------------------------------------- config
  function currentConfig() {
    // Config fields are volatile objects mutated in place; recompute cheaply on
    // each read so hot settings changes take effect for the next call.
    try {
      return readConfig(config)
    } catch (err) {
      warn(`read config failed: ${String(err?.message ?? err)}`)
      return readConfig({})
    }
  }

  // ---------------------------------------------------------------- probe state
  let probe = { status: 'unknown', version: null, minVersion: RTK_MIN_VERSION, bin: runner.bin ?? 'rtk' }
  let lastProbeAt = 0
  let probeChain = Promise.resolve()

  function isReady() {
    return probe.status === 'ready'
  }
  function isEnabled(cfg = currentConfig()) {
    return cfg.enabledPinned === undefined ? isReady() : cfg.enabledPinned
  }
  function activeForms(cfg = currentConfig()) {
    if (!isReady()) return []
    if (!isEnabled(cfg)) return []
    return cfg.forms
  }

  function refreshProbe({ force = false } = {}) {
    probeChain = probeChain.then(async () => {
      const t = now()
      if (!force && lastProbeAt !== 0 && t - lastProbeAt < 1500) return probe
      lastProbeAt = t
      let info
      try {
        info = await runner.probe()
      } catch (err) {
        info = { status: 'error', version: null, minVersion: RTK_MIN_VERSION, bin: runner.bin ?? 'rtk' }
        warn(`probe failed: ${String(err?.message ?? err)}`)
      }
      if (!info || typeof info.status !== 'string') info = { status: 'error', version: null, minVersion: RTK_MIN_VERSION }
      probe = {
        status: info.status,
        version: info.version ?? null,
        minVersion: info.minVersion ?? RTK_MIN_VERSION,
        bin: info.bin ?? runner.bin ?? 'rtk',
      }
      syncAll()
      return probe
    }).catch((err) => {
      probe = { status: 'error', version: null, minVersion: RTK_MIN_VERSION, bin: probe.bin }
      warn(`probe chain failed: ${String(err?.message ?? err)}`)
      return probe
    })
    return probeChain
  }

  // ---------------------------------------------------------------- ledger
  let db = null
  let ledgerTried = false
  let ledgerOk = false
  let ledgerError = null
  const memoryRows = []
  const MAX_MEMORY_ROWS = 200
  let lastPruneAt = 0

  function pruneLedger(database) {
    try {
      database.prepare('DELETE FROM dsh_rtk_events WHERE ts < ?').run(now() - 90 * 86_400_000)
    } catch {
      // pruning is best-effort
    }
  }

  function openLedger() {
    if (ledgerTried) return db
    ledgerTried = true
    try {
      mkdirSync(join(homeDir, 'rtk'), { recursive: true, mode: 0o700 })
      const database = new DatabaseSync(join(homeDir, 'rtk', 'dsh-events.db'))
      database.exec('PRAGMA busy_timeout = 2000')
      database.exec('CREATE TABLE IF NOT EXISTS dsh_rtk_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, form TEXT NOT NULL, status TEXT NOT NULL, reason TEXT, family TEXT, filter TEXT, workdir TEXT, original_tokens INTEGER NOT NULL DEFAULT 0, compressed_tokens INTEGER NOT NULL DEFAULT 0, saved_tokens INTEGER NOT NULL DEFAULT 0, original_bytes INTEGER NOT NULL DEFAULT 0, compressed_bytes INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0)')
      database.exec('CREATE INDEX IF NOT EXISTS idx_dsh_rtk_events_ts ON dsh_rtk_events(ts)')
      pruneLedger(database)
      db = database
      ledgerOk = true
      ledgerError = null
    } catch (err) {
      db = null
      ledgerOk = false
      ledgerError = String(err?.message ?? err)
      warn(`stats ledger unavailable (${ledgerError}); using in-memory stats`)
    }
    return db
  }

  const INSERT_SQL = 'INSERT INTO dsh_rtk_events (ts, form, status, reason, family, filter, workdir, original_tokens, compressed_tokens, saved_tokens, original_bytes, compressed_bytes, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'

  function record(event) {
    const naiveHome = options?.homeDir ?? process.env.DSH_HOME
    const row = {
      ts: Number.isFinite(event?.ts) ? event.ts : now(),
      form: event?.form === 'pipe' ? 'pipe' : 'prefix',
      status: event?.status === 'applied' ? 'applied' : 'skipped',
      reason: typeof event?.reason === 'string' && event.reason.length > 0 ? event.reason : null,
      family: typeof event?.family === 'string' && event.family.length > 0 ? event.family : null,
      filter: typeof event?.filter === 'string' && event.filter.length > 0 ? event.filter : null,
      workdir: sanitizeWorkdir(typeof event?.workdir === 'string' ? event.workdir : '', naiveHome ?? homedir()),
      originalTokens: nonNegInt(event?.originalTokens),
      compressedTokens: nonNegInt(event?.compressedTokens),
      savedTokens: nonNegInt(event?.savedTokens),
      originalBytes: nonNegInt(event?.originalBytes),
      compressedBytes: nonNegInt(event?.compressedBytes),
      latencyMs: nonNegInt(event?.latencyMs),
    }
    try {
      const database = openLedger()
      if (database) {
        database.prepare(INSERT_SQL).run(
          row.ts, row.form, row.status, row.reason, row.family, row.filter, row.workdir,
          row.originalTokens, row.compressedTokens, row.savedTokens, row.originalBytes, row.compressedBytes, row.latencyMs,
        )
        if (row.ts - lastPruneAt > 3_600_000) {
          lastPruneAt = row.ts
          pruneLedger(database)
        }
      }
    } catch (err) {
      warn(`ledger write failed: ${String(err?.message ?? err)}`)
    }
    memoryRows.push(row)
    if (memoryRows.length > MAX_MEMORY_ROWS) memoryRows.shift()
  }

  function readRows() {
    // 首次查询也要打开账本：Web 进程可能在别的 profile 写入事件之后才第一次打开统计页，
    // 此时本进程尚未走过 record()，不调用 openLedger() 会让 db 保持 null 并显示空账本。
    const database = openLedger()
    if (database) {
      try {
        const rows = database.prepare('SELECT ts, form, status, reason, family, filter, workdir, original_tokens AS originalTokens, compressed_tokens AS compressedTokens, saved_tokens AS savedTokens, original_bytes AS originalBytes, compressed_bytes AS compressedBytes, latency_ms AS latencyMs FROM dsh_rtk_events WHERE ts >= ? ORDER BY ts DESC LIMIT 5000').all(now() - 90 * 86_400_000)
        return rows.map((r) => ({
          ts: Number(r.ts), form: String(r.form), status: String(r.status), reason: r.reason ?? null, family: r.family ?? null,
          filter: r.filter ?? null, workdir: r.workdir ?? '', originalTokens: Number(r.originalTokens) || 0,
          compressedTokens: Number(r.compressedTokens) || 0, savedTokens: Number(r.savedTokens) || 0,
          originalBytes: Number(r.originalBytes) || 0, compressedBytes: Number(r.compressedBytes) || 0,
          latencyMs: Number(r.latencyMs) || 0,
        }))
      } catch (err) {
        warn(`ledger read failed: ${String(err?.message ?? err)}`)
      }
    }
    return memoryRows.slice()
  }

  // ---------------------------------------------------------------- shadow machinery
  /** @type {Map<string, { agent: any, tools: Map<string, { orig: any, shadow: any, dispose: Function }> }>} */
  const shadows = new Map()
  let syncing = false
  let syncAgain = false

  function visibleRegistration(agent, toolName) {
    try {
      const tools = agent?.ctx?.tools
      if (tools && typeof tools.getRegistration === 'function') {
        const own = tools.getRegistration(toolName, agent)
        if (own) return own
      }
      if (ctx.tools && typeof ctx.tools.getRegistration === 'function') {
        return ctx.tools.getRegistration(toolName, agent)
      }
    } catch (err) {
      warn(`read registration failed (${toolName}): ${String(err?.message ?? err)}`)
    }
    return undefined
  }

  function disposeRecord(rec) {
    try {
      if (typeof rec?.dispose === 'function') rec.dispose()
    } catch (err) {
      warn(`shadow dispose failed: ${String(err?.message ?? err)}`)
    }
  }

  function removeAgentShadow(key) {
    const entry = shadows.get(key)
    if (!entry) return
    for (const rec of entry.tools.values()) disposeRecord(rec)
    shadows.delete(key)
  }

  function uninstallAll() {
    for (const key of [...shadows.keys()]) removeAgentShadow(key)
  }

  function workdirOf(agent, input, exec) {
    const candidates = [input?.workdir, exec?.workdir, exec?.cwd, agent?.session?.header?.cwd, agent?.session?.cwd]
    for (const c of candidates) {
      if (typeof c === 'string' && c.length > 0) return c
    }
    return ''
  }

  function buildShadow(orig, agent, toolName) {
    const shadow = {
      ...orig,
      // 与原生 shell 工具一致的失败语义：让工具管道把它变成工具错误。
      execute: (input, exec) => runPrefix(orig, agent, toolName, input, exec),
    }
    try {
      Object.defineProperty(shadow, SHADOW_MARK, { value: orig, enumerable: false, configurable: false })
    } catch {
      // non-extensible definition is not expected; ignore
    }
    return shadow
  }

  async function runPrefix(orig, agent, toolName, input, exec) {
    const cfg = currentConfig()
    const command = input?.command
    if (typeof command !== 'string' || command.length === 0) return orig.execute(input, exec)
    if (!activeForms(cfg).includes('prefix')) return orig.execute(input, exec)

    const workdir = workdirOf(agent, input, exec)
    const family = familyOfCommand(command)
    const elapsed = startTimer()
    const base = { ts: now(), form: 'prefix', workdir, family, originalTokens: 0, originalBytes: 0, compressedTokens: 0, compressedBytes: 0, savedTokens: 0 }

    const analysis = analyzePrefixCommand(command, { denyCommands: cfg.denyCommands, logFilterMode: cfg.deploy.logFilterMode })
    if (!analysis.ok) {
      record({ ...base, status: 'skipped', reason: analysis.reason, latencyMs: elapsed() })
      return orig.execute(input, exec)
    }

    let rewritten
    try {
      rewritten = await runner.rewrite(command, { cwd: workdir || undefined })
    } catch (err) {
      warn(`rewrite failed: ${String(err?.message ?? err)}`)
      record({ ...base, status: 'skipped', reason: 'rtk-error', latencyMs: elapsed() })
      return orig.execute(input, exec)
    }

    let nextCommand = null
    if (rewritten?.kind === 'rewrite') {
      const validated = validateAndApplyRewrite(command, rewritten.text, { denyCommands: cfg.denyCommands })
      if (validated.ok && validated.changed) nextCommand = validated.command
      else {
        record({ ...base, status: 'skipped', reason: validated.ok ? 'unchanged' : validated.reason, latencyMs: elapsed() })
        return orig.execute(input, exec)
      }
    } else if (rewritten?.kind === 'deny' || rewritten?.kind === 'deny-silent') {
      // rtk rewrite rc=2：有说明时直接终止并把说明交给模型；没有说明时
      // 必须经宿主审批，只有 allowed-once 才按原命令执行。
      const explanation = rewritten.kind === 'deny' && typeof rewritten.message === 'string' ? rewritten.message.trim() : ''
      if (explanation) {
        record({ ...base, status: 'skipped', reason: 'rtk-deny', latencyMs: elapsed() })
        const err = new Error(`rtk 拒绝改写该命令：${explanation}`)
        err.code = 'rtk-deny'
        throw err
      }
      let outcome = 'unavailable'
      const approval = typeof ctx?.get === 'function' ? ctx.get('approval') : undefined
      if (approval && typeof approval.request === 'function' && agent) {
        try {
          outcome = await approval.request({
            agent,
            toolName: exec?.name ?? toolName,
            callId: exec?.callId,
            reason: 'rtk 拒绝改写该命令，是否仍按原命令执行？',
            ...(exec?.signal ? { signal: exec.signal } : {}),
          })
        } catch (err) {
          warn(`approval request failed: ${String(err?.message ?? err)}`)
          outcome = 'unavailable'
        }
      }
      if (outcome === 'allowed-once') {
        record({ ...base, status: 'skipped', reason: 'rtk-deny-approved', latencyMs: elapsed() })
        return orig.execute(input, exec)
      }
      record({ ...base, status: 'skipped', reason: `rtk-deny-${outcome}`, latencyMs: elapsed() })
      const err = new Error('rtk 拒绝改写该命令，且未获准按原命令执行，已终止。')
      err.code = 'rtk-deny-rejected'
      throw err
    } else if (rewritten?.kind === 'none') {
      record({ ...base, status: 'skipped', reason: 'no-rewrite', latencyMs: elapsed() })
      return orig.execute(input, exec)
    } else {
      record({ ...base, status: 'skipped', reason: 'rtk-error', latencyMs: elapsed() })
      return orig.execute(input, exec)
    }

    // Isolate the rtk ledger for the binary spawned by the shell itself (POSIX bash only:
    // PowerShell has no `VAR=value cmd` prefix form). The assignment is shell-quoted.
    const runCommand = toolName === 'bash'
      ? injectRtkEnv(nextCommand, {
          RTK_DB_PATH: join(homeDir, 'rtk', 'history.db'),
          RTK_RECALL_DB: join(homeDir, 'rtk', 'recall.db'),
          RTK_CONFIG_DIR: join(homeDir, 'rtk', 'config'),
        })
      : nextCommand
    const nextInput = { ...input, command: runCommand }
    let value
    try {
      value = await orig.execute(nextInput, exec)
    } catch (err) {
      record({ ...base, status: 'applied', latencyMs: elapsed() })
      throw err
    }
    record({ ...base, status: 'applied', latencyMs: elapsed() })
    return value
  }

  function syncAgent(agent) {
    const key = agentKey(agent)
    if (!key) return
    const tools = agent?.ctx?.tools
    let entry = shadows.get(key)
    if (!tools || typeof tools.register !== 'function') {
      if (entry) removeAgentShadow(key)
      return
    }
    if (!entry) {
      entry = { agent, tools: new Map() }
      shadows.set(key, entry)
    } else {
      entry.agent = agent
    }
    // bash 优先；没有 bash 时才退回 pwsh。已存在的影子若落到非优先工具上，
    // 先卸载再按优先级重新挑选，避免同一 agent 被两层 shell 同时遮蔽。
    let chosen = null
    let chosenOrig = null
    for (const toolName of SHELL_TOOLS) {
      const existing = entry.tools.get(toolName)
      let visible = visibleRegistration(agent, toolName)
      if (existing) {
        if (visible === existing.shadow) {
          chosen = toolName
          chosenOrig = visible
          break
        }
        disposeRecord(existing)
        entry.tools.delete(toolName)
        visible = visibleRegistration(agent, toolName)
      }
      if (visible && !visible[SHADOW_MARK] && typeof visible.execute === 'function') {
        chosen = toolName
        chosenOrig = visible
        break
      }
    }
    for (const [toolName, rec] of [...entry.tools]) {
      if (toolName === chosen) continue
      disposeRecord(rec)
      entry.tools.delete(toolName)
    }
    if (!chosen || entry.tools.has(chosen)) {
      if (entry.tools.size === 0) shadows.delete(key)
      return
    }
    const orig = chosenOrig
    {
      const shadow = buildShadow(orig, agent, chosen)
      let dispose
      try {
        dispose = tools.register(shadow)
      } catch (err) {
        warn(`prefix shadow register failed (${chosen}): ${String(err?.message ?? err)}`)
        if (entry.tools.size === 0) shadows.delete(key)
        return
      }
      if (typeof dispose !== 'function') dispose = () => {}
      entry.tools.set(chosen, { orig, shadow, dispose })
    }
    if (entry.tools.size === 0) shadows.delete(key)
  }

  function syncAll() {
    if (syncing) {
      syncAgain = true
      return
    }
    syncing = true
    try {
      do {
        syncAgain = false
        const should = activeForms(currentConfig()).includes('prefix')
        let agents = []
        try {
          agents = typeof ctx?.agents?.list === 'function' ? ctx.agents.list() ?? [] : []
        } catch (err) {
          warn(`list agents failed: ${String(err?.message ?? err)}`)
        }
        const seen = new Set()
        for (const agent of agents) {
          const key = agentKey(agent)
          if (!key) continue
          seen.add(key)
          if (should) syncAgent(agent)
          else removeAgentShadow(key)
        }
        if (!should) {
          for (const key of [...shadows.keys()]) {
            if (!seen.has(key)) removeAgentShadow(key)
          }
        }
      } while (syncAgain)
    } finally {
      syncing = false
    }
  }

  // ---------------------------------------------------------------- pipe compression
  async function runPipe(exec, result) {
    const cfg = currentConfig()
    if (!activeForms(cfg).includes('pipe')) return undefined
    if (!SHELL_TOOLS.includes(exec?.name)) return undefined
    if (!result || result.isError) return undefined
    const value = result.value
    if (!value || value.kind !== 'foreground') return undefined
    const stdout = value.stdout
    if (!stdout || typeof stdout.text !== 'string') return undefined
    if (stdout.truncated === true || stdout.spillPath) return undefined
    const command = typeof exec?.arguments?.command === 'string' ? exec.arguments.command : ''
    if (!command) return undefined

    const agent = exec.agent
    const workdir = workdirOf(agent, exec.arguments ?? {}, exec)
    const family = familyOfCommand(command)
    const elapsed = startTimer()

    const originalText = stdout.text
    const originalBytes = Buffer.byteLength(originalText, 'utf8')
    const originalTokens = estimateTokens(originalBytes)
    const options = {
      minBytes: cfg.minBytes,
      minGainRatio: cfg.minGainRatio,
      stdoutCapBytes: cfg.stdoutCapBytes,
      windowHeadLines: cfg.windowHeadLines,
      windowTailLines: cfg.windowTailLines,
      logFilterMode: cfg.deploy.logFilterMode,
    }
    const runRtkPipe = (filter, text) => runner.pipe(filter, text, { cwd: workdir || undefined })
    const base = { ts: now(), form: 'pipe', workdir, family, originalTokens, originalBytes, compressedTokens: originalTokens, compressedBytes: originalBytes, savedTokens: 0 }

    let compressed
    try {
      compressed = await compressStdout({ text: originalText, command, filters: cfg.enabledFilters, options, runRtkPipe })
    } catch (err) {
      warn(`pipe failed: ${String(err?.message ?? err)}`)
      record({ ...base, status: 'skipped', reason: 'pipe-failed', latencyMs: elapsed() })
      return undefined
    }
    if (!compressed?.ok) {
      const reason = compressed?.reason ?? 'pipe-failed'
      if (reason !== 'no-filter' && reason !== 'reading-target') {
        record({ ...base, status: 'skipped', reason, filter: compressed?.filter ?? null, latencyMs: elapsed() })
      }
      return undefined
    }

    // 任何压缩候选都必须先把原文落盘（可回读）；warnHint 只决定是否在结果前
    // 附加取回提示行，不能用来跳过 spill。
    let locator = ''
    try {
      const spill = resolveSpillStore()
      if (!spill) {
        record({ ...base, status: 'skipped', reason: 'spill-unavailable', filter: compressed.filter, latencyMs: elapsed() })
        return undefined
      }
      const sessionId = agent?.session?.header?.id ?? agent?.id ?? exec?.callId ?? 'unknown'
      const ref = await spill.saveText({
        owner: { sessionId: String(sessionId) },
        source: { kind: 'tool', toolName: exec.name, callId: String(exec.callId ?? ''), label: `${family || 'shell'} ${compressed.filter ?? 'stdout'}`.trim() },
        suggestedName: `${family || 'shell'}-stdout.txt`,
        content: originalText,
      })
      if (!ref || typeof ref.locator !== 'string' || ref.locator.length === 0) {
        record({ ...base, status: 'skipped', reason: 'spill-unavailable', filter: compressed.filter, latencyMs: elapsed() })
        return undefined
      }
      locator = ref.locator
    } catch (err) {
      warn(`spill failed: ${String(err?.message ?? err)}`)
      record({ ...base, status: 'skipped', reason: 'spill-unavailable', filter: compressed.filter, latencyMs: elapsed() })
      return undefined
    }
    const hintText = cfg.warnHint ? spillHint(locator, originalBytes) : ''

    const fin = finalizePipeCandidate({
      originalText,
      candidateText: compressed.text,
      hintText,
      stderrText: typeof value.stderr?.text === 'string' ? value.stderr.text : '',
      minGainRatio: cfg.minGainRatio,
      stdoutCapBytes: cfg.stdoutCapBytes,
    })
    if (!fin?.ok) {
      record({ ...base, status: 'skipped', reason: fin?.reason ?? 'guard:low-gain', filter: compressed.filter, latencyMs: elapsed() })
      return undefined
    }

    // 只替换模型可见文本（content），保留结构化 value 不动。
    const nextValue = { ...value, stdout: { ...stdout, text: fin.stdoutText } }
    let content
    try {
      const render = exec?.definition?.output?.render
      content = typeof render === 'function' ? render(exec.arguments, nextValue) : undefined
    } catch (err) {
      warn(`render failed: ${String(err?.message ?? err)}`)
      content = undefined
    }
    if (!Array.isArray(content) || content.length === 0) {
      record({ ...base, status: 'skipped', reason: 'render-failed', filter: compressed.filter, latencyMs: elapsed() })
      return undefined
    }
    const compressedTokens = estimateTokens(fin.candBytes)
    const appliedOriginalTokens = estimateTokens(fin.origBytes)
    record({
      ...base, status: 'applied', filter: compressed.filter,
      originalTokens: appliedOriginalTokens, compressedTokens,
      savedTokens: Math.max(0, appliedOriginalTokens - compressedTokens),
      originalBytes: fin.origBytes, compressedBytes: fin.candBytes, latencyMs: elapsed(),
    })
    return {
      kind: 'accept',
      content,
    }
  }

  // ---------------------------------------------------------------- remote stats service
  function statusSnapshot() {
    const cfg = currentConfig()
    const ready = isReady()
    let shadowAgents = 0
    for (const entry of shadows.values()) if (entry.tools.size > 0) shadowAgents += 1
    return {
      rtk: { status: probe.status, version: probe.version, minVersion: probe.minVersion, bin: probe.bin },
      ready,
      enabledMode: cfg.enabledPinned === undefined ? 'auto' : cfg.enabledPinned ? 'on' : 'off',
      effective: ready && isEnabled(cfg),
      forms: cfg.forms,
      activeForms: activeForms(cfg),
      shadows: { agents: shadowAgents },
      ledger: { status: ledgerOk ? 'ok' : ledgerTried ? 'unavailable' : 'idle' },
    }
  }

  async function overview() {
    let gain = { ok: false }
    try {
      gain = await runner.gain()
    } catch (err) {
      warn(`gain failed: ${String(err?.message ?? err)}`)
    }
    const prefixDaily = gain && gain.ok && Array.isArray(gain.daily) ? gain.daily : []
    const prefixSummary = gain && gain.ok ? { ok: true, totalSavedTokens: gain.totalSavedTokens } : { ok: false }
    return aggregateOverview(readRows(), {
      now: now(),
      prefixDaily,
      prefixSummary,
      status: statusSnapshot(),
      maxEvents: 25,
      windowDays: 90,
    })
  }

  class RtkStatsService {
    overview() { return overview() }
    status() { return statusSnapshot() }
    detect() { return refreshProbe({ force: true }).then(() => statusSnapshot()) }
  }
  try {
    Object.defineProperty(RtkStatsService.prototype, REMOTE_MARKER, {
      value: {
        version: 1,
        methods: [
          { method: 'overview', invocation: { kind: 'direct' } },
          { method: 'status', invocation: { kind: 'direct' } },
          { method: 'detect', invocation: { kind: 'direct' } },
        ],
      },
      enumerable: false,
      configurable: true,
      writable: false,
    })
  } catch (err) {
    warn(`remote marker failed: ${String(err?.message ?? err)}`)
  }
  const statsService = new RtkStatsService()
  try {
    Object.defineProperty(statsService, 'typertRemote', {
      value: { service: statsService, serviceKey: REMOTE_SERVICE, namespace: REMOTE_SERVICE },
      enumerable: false,
      configurable: true,
      writable: false,
    })
  } catch (err) {
    warn(`remote binding failed: ${String(err?.message ?? err)}`)
  }
  try {
    if (typeof ctx?.provide === 'function') ctx.provide(REMOTE_SERVICE, statsService)
  } catch (err) {
    warn(`remote service provide failed: ${String(err?.message ?? err)}`)
  }

  // ---------------------------------------------------------------- wiring
  // system prompt summary (wording follows the currently active forms)
  try {
    ctx.inject?.(['systemPrompt'], (spCtx) => {
      try {
        spCtx.effect(() => spCtx.systemPrompt.section({
          name: USAGE_SECTION,
          order: 1565,
          interpolate: false,
          replacement: '',
          text: () => buildUsageText({ activeForms: activeForms(currentConfig()), ready: isReady() }),
        }), 'dsh-rtk: usage summary')
      } catch (err) {
        warn(`system prompt section failed: ${String(err?.message ?? err)}`)
      }
    })
  } catch (err) {
    warn(`system prompt inject failed: ${String(err?.message ?? err)}`)
  }

  // embedded virtual skill
  try {
    const body = readSkillBody()
    if (body) {
      const invocation = { modelInvocable: true, userInvocable: true }
      const skillInfo = () => ({
        name: SKILL_NAME,
        description: SKILL_DESCRIPTION,
        invocation,
        source: 'bundled',
        provider: name,
        rank: SKILL_RANK,
        locator: { name: SKILL_NAME },
      })
      const provider = {
        name,
        async list() {
          return [skillInfo()]
        },
        async get(candidate) {
          if (candidate?.name !== SKILL_NAME) return undefined
          return { path: SKILL_FILE, ...skillInfo(), content: body }
        },
      }
      ctx.inject?.(['skills'], (skillCtx) => {
        try {
          skillCtx.effect(() => skillCtx.skills.registerProvider(() => provider), 'dsh-rtk: embedded skill')
        } catch (err) {
          warn(`skill register failed: ${String(err?.message ?? err)}`)
        }
      })
    } else {
      warn('skill body is missing; rtk skill not registered')
    }
  } catch (err) {
    warn(`skill wiring failed: ${String(err?.message ?? err)}`)
  }

  // pipe: post-execute replacement only; downstream decisions are preserved.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'accept') return decision
      if (Object.hasOwn(decision, 'content') || Object.hasOwn(decision, 'value')) return decision
      const replacement = await runPipe(exec, result)
      if (!replacement) return decision
      const out = { kind: 'accept', content: replacement.content }
      if (Array.isArray(decision.additionalContexts) && decision.additionalContexts.length > 0) out.additionalContexts = decision.additionalContexts
      return out
    } catch (err) {
      warn(`pipe handler failed: ${String(err?.message ?? err)}`)
      return decision
    }
  })

  // per-agent shadows: install at ready, follow agent creation and tool changes.
  ctx.on('agent/created', (payload) => {
    try {
      const agent = payload?.agent
      if (!agent) return undefined
      if (activeForms(currentConfig()).includes('prefix')) syncAgent(agent)
    } catch (err) {
      warn(`agent/created failed: ${String(err?.message ?? err)}`)
    }
    return undefined
  })

  ctx.on('tools/change', () => {
    safeExecutor(() => syncAll())
  })

  // settings save updates volatile fields in place without remounting the plugin:
  // re-evaluate active forms so prefix shadows follow enabled/enabledForms.
  ctx.on('loader/volatile-update', () => {
    safeExecutor(() => syncAll())
  })

  try {
    ctx.effect?.(() => () => {
      try {
        uninstallAll()
      } catch {
        // ignore teardown errors
      }
    }, 'dsh-rtk: shadows')
  } catch (err) {
    warn(`effect teardown failed: ${String(err?.message ?? err)}`)
  }

  // kick off an initial probe without blocking plugin apply.
  void refreshProbe({ force: true })

  return {
    config: currentConfig,
    probe: () => probe,
    refreshProbe,
    status: statusSnapshot,
    overview,
    shadows,
    record,
    syncAll,
    runPrefix,
    runPipe,
    statsService,
  }
}

export default { name, Config, apply }
