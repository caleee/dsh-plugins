/**
 * @caleee/dsh-rtk — pure logic (no Cordis/DSH imports).
 *
 * prefix: validate what `rtk rewrite` proposes (a single `rtk ` prefix per segment or a known
 * exact rtk-1.4.0 canonical rewrite, unchanged tokens, identical separators, deny/flag guards)
 * and rebuild a per-segment command.
 * pipe:   pick a filter by command family, run local lossless cleaners, guard the candidate
 * against lost evidence/hashes/recall markers/fabricated success, then price the final
 * model-visible byte surface (stdout + spill hint + stderr + exit marker) against the cap and
 * the minGainRatio.
 * stats:  local-day buckets + prefix/pipe aggregation for the zero-arg Remote overview.
 */

export const RTK_MIN_VERSION = '1.4.0'

export const DEFAULT_FILTERS = ['git-log', 'git-diff', 'git-status', 'grep', 'find', 'vitest', 'window', 'hook']

export const BUILTIN_DENY = ['aws']

export const UNSAFE_HEADS = ['sudo', 'uv', 'timeout', 'nice', 'xargs']

export const WRAPPER_HEADS = ['env', 'command', 'time', 'nohup']

export const RUNTIME_DEFAULTS = Object.freeze({
  enabledForms: ['prefix', 'pipe'],
  denyCommands: [],
  enabledFilters: [...DEFAULT_FILTERS],
  minBytes: 256,
  minGainRatio: 0.95,
  stdoutCapBytes: 64000,
  windowHeadLines: 50,
  windowTailLines: 200,
  warnHint: true,
})

export const DEPLOY_DEFAULTS = Object.freeze({
  pipeTimeoutMs: 3000,
  rewriteTimeoutMs: 2000,
  rewriteCacheSize: 256,
  logFilterMode: 'off',
})

export const DETAIL_FLAG_RE = /(?:^|\s)(?:-v|-vv|-vvv|--verbose|--nocapture|--collect-only|--reporter(?:=\S*)?|--tb(?:=\S*)?|--capture=no|-s|-rA)(?:\s|$)/u

const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

const LOG_EXT_RE = /\.(?:log|out|err|jsonl|ndjson|trace|dump)$/i

const FILE_READ_HEADS = new Set(['cat', 'head', 'tail', 'less', 'more', 'sed', 'nl', 'bat', 'awk', 'tac', 'strings', 'od', 'xxd', 'hexdump', 'cut'])
const LOG_COMMAND_RE = /(?:^|[;&|]\s*|\s)(?:tail\s+-f|journalctl|dmesg|kubectl\s+logs|docker\s+logs|npm\s+(?:run\s+)?(?:dev|start)|pnpm\s+(?:dev|start)|yarn\s+(?:dev|start)|vite\b|webpack\s+serve|next\s+dev|uvicorn|gunicorn|rails\s+server)(?:\s|$|[;&|])/i

const SUCCESS_RE = /\b(?:all\s+\d+\s+tests?\s+passed|\d+\s+passed\b|tests?\s+passed\b|\bPASS\b)/i
const PASS_EVIDENCE_RE = /(?:\bpassed\b|\bPASS\b|[✓✔√])/i
const FAILURE_EVIDENCE = [
  /\bFAILURES\s*\(\d+\)\s*:/,
  /----\s+[^\n]*\bstdout\b[^\n]*----/,
  /\+\d+\s+more\s+failures?/,
  /^[ \t]*FAIL\b/m,
  /\b(?:Test\s+Files|Tests)\s+.*\bfailed\b/,
  /\b\d+\s+failed\b/,
  /^[ \t]*FAILED\b/m,
  /\bpanicked\s+at\b/,
  /\bTraceback\s+\(most\s+recent\s+call\s+last\)/,
  /^[ \t]*stdout\s*\|/m,
]
const RECALL_MARKER_RE = /\[\+\d+\s+hidden:\s*rtk\s+recall\s+[0-9a-f]+\]/gi
const LISTING_FOLD_RE = /\[\+\d+\s+more\b/i
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

// ---------------------------------------------------------------------------
// version / env / cache
// ---------------------------------------------------------------------------

export function parseRtkVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''))
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null
}

export function compareVersions(a, b) {
  const pa = String(a ?? '').split('.').map((n) => Number.parseInt(n, 10))
  const pb = String(b ?? '').split('.').map((n) => Number.parseInt(n, 10))
  for (let i = 0; i < 3; i += 1) {
    const x = Number.isFinite(pa[i]) ? pa[i] : 0
    const y = Number.isFinite(pb[i]) ? pb[i] : 0
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

export function isVersionAtLeast(version, min = RTK_MIN_VERSION) {
  return typeof version === 'string' && compareVersions(version, min) >= 0
}

export function buildRtkEnv(inherited = process.env, { dshHome, noToml = false } = {}) {
  const env = { ...(inherited ?? {}) }
  delete env.RTK_DB_PATH
  delete env.DSH_RTK_DB_PATH
  delete env.RTK_RECALL_DB
  const home = String(dshHome ?? env.DSH_HOME ?? '')
  if (home) {
    env.RTK_DB_PATH = `${home}/rtk/history.db`
    env.RTK_RECALL_DB = `${home}/rtk/recall.db`
    env.RTK_CONFIG_DIR = `${home}/rtk/config`
  }
  env.RTK_RECALL = '0'
  env.RTK_TEE = '0'
  env.RTK_TELEMETRY_DISABLED = '1'
  if (noToml) env.RTK_NO_TOML = '1'
  return env
}

function shellQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "'\\''")}'`
}

function buildDenySet(denyCommands = []) {
  return new Set([...BUILTIN_DENY, ...denyCommands.map((s) => String(s).trim().toLowerCase()).filter(Boolean)])
}

function joinShellParts(parts, seps) {
  const joinSep = (sep) => (sep === '\n' ? '\n' : ` ${sep} `)
  let out = ''
  for (let i = 0; i < parts.length; i += 1) {
    out += parts[i]
    if (i < seps.length) out += joinSep(seps[i])
  }
  return out
}

/**
 * Prepend the isolated-ledger environment assignments to every `rtk` segment of a validated
 * command, so the rtk binary spawned by the shell writes to our ledger (not the user's default).
 * Only strings (not the host process env) can be exported this way; used for the POSIX `bash` tool.
 */
export function injectRtkEnv(command, env) {
  const entries = Object.entries(env ?? {}).filter(([key, value]) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === 'string' && value.length > 0)
  if (entries.length === 0) return command
  const split = splitShellSegments(String(command ?? ''))
  if (!split.ok) return command
  const assignments = entries.map(([key, value]) => `${key}=${shellQuote(value)}`).join(' ')
  const parts = split.segments.map((segment) => {
    if (!segment.text) return segment.text
    const tokens = tokenizeShellSegment(segment.text)
    if (!tokens) return segment.text
    const idx = findHeadIndex(tokens)
    if (tokens[idx]?.value !== 'rtk') return segment.text
    return `${assignments} ${segment.text}`
  })
  return joinShellParts(parts, split.seps).trim()
}

export function createLruCache(limit = 256) {
  const max = Math.max(1, Number(limit) || 1)
  const map = new Map()
  return {
    get(key) {
      if (!map.has(key)) return undefined
      const value = map.get(key)
      map.delete(key)
      map.set(key, value)
      return value
    },
    set(key, value) {
      if (map.has(key)) map.delete(key)
      map.set(key, value)
      while (map.size > max) map.delete(map.keys().next().value)
    },
    clear() { map.clear() },
    get size() { return map.size },
  }
}

// ---------------------------------------------------------------------------
// shell splitting + prefix validation
// ---------------------------------------------------------------------------

/** Split a POSIX-ish command on top-level ; && || | |& and newline. Rejects any construct whose
 *  meaning could change when a prefix is inserted (substitution, redirection, background &,
 *  grouping, comments, unbalanced quotes). */
export function splitShellSegments(command) {
  const text = String(command ?? '')
  const segments = []
  const seps = []
  let i = 0
  let segStart = 0
  let quote = null
  const pushSegment = (end, sep) => {
    segments.push({ text: text.slice(segStart, end).trim() })
    if (sep !== undefined) seps.push(sep)
  }
  while (i < text.length) {
    const ch = text[i]
    if (quote === '\'') {
      if (ch === '\'') quote = null
      i += 1
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { i += 2; continue }
      if (ch === '"') { quote = null; i += 1; continue }
      if (ch === '`') return { ok: false, reason: 'substitution' }
      if (ch === '$' && text[i + 1] === '(') return { ok: false, reason: 'substitution' }
      i += 1
      continue
    }
    if (ch === '\\') { i += 2; continue }
    if (ch === '\'' || ch === '"') { quote = ch; i += 1; continue }
    if (ch === '`') return { ok: false, reason: 'substitution' }
    if (ch === '$' && text[i + 1] === '(') return { ok: false, reason: 'substitution' }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) return { ok: false, reason: 'comment' }
    if (ch === '<' || ch === '>') return { ok: false, reason: 'redirection' }
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') return { ok: false, reason: 'grouping' }
    if (ch === ';') { pushSegment(i, ';'); i += 1; segStart = i; continue }
    if (ch === '\n') { pushSegment(i, '\n'); i += 1; segStart = i; continue }
    if (ch === '&') {
      if (text[i + 1] === '&') { pushSegment(i, '&&'); i += 2; segStart = i; continue }
      return { ok: false, reason: 'background' }
    }
    if (ch === '|') {
      if (text[i + 1] === '|') { pushSegment(i, '||'); i += 2; segStart = i; continue }
      if (text[i + 1] === '&') { pushSegment(i, '|&'); i += 2; segStart = i; continue }
      pushSegment(i, '|'); i += 1; segStart = i; continue
    }
    i += 1
  }
  if (quote) return { ok: false, reason: 'quote' }
  pushSegment(text.length, undefined)
  return { ok: true, segments, seps }
}

/** Tokenize one segment; returns null on unbalanced quotes. Unquoted words keep raw; value is unquoted. */
export function tokenizeShellSegment(text) {
  const s = String(text ?? '')
  const tokens = []
  let i = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i += 1
    if (i >= s.length) break
    const start = i
    let value = ''
    let quote = null
    while (i < s.length) {
      const ch = s[i]
      if (quote === '\'') {
        if (ch === '\'') { quote = null; i += 1; continue }
        value += ch
        i += 1
        continue
      }
      if (quote === '"') {
        if (ch === '\\' && i + 1 < s.length) { value += s[i + 1]; i += 2; continue }
        if (ch === '"') { quote = null; i += 1; continue }
        value += ch
        i += 1
        continue
      }
      if (ch === '\\' && i + 1 < s.length) { value += s[i + 1]; i += 2; continue }
      if (ch === '\'' || ch === '"') { quote = ch; i += 1; continue }
      if (/\s/.test(ch)) break
      value += ch
      i += 1
    }
    if (quote) return null
    tokens.push({ raw: s.slice(start, i), value, start, end: i })
  }
  return tokens
}

/** Index of the real command word, skipping leading env assignments and safe wrapper words. */
export function findHeadIndex(tokens) {
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (ENV_ASSIGN_RE.test(token.raw)) { i += 1; continue }
    if (WRAPPER_HEADS.includes(token.value)) {
      i += 1
      while (i < tokens.length) {
        const v = tokens[i].value
        if (v === '--') { i += 1; break }
        if (v.startsWith('-')) { i += 1; continue }
        if (ENV_ASSIGN_RE.test(tokens[i].raw)) { i += 1; continue }
        break
      }
      continue
    }
    break
  }
  return i
}

export function headOfSegment(segment) {
  const tokens = tokenizeShellSegment(segment)
  if (!tokens) return ''
  return tokens[findHeadIndex(tokens)]?.value ?? ''
}

/** Cheap pre-check before paying for an `rtk rewrite` subprocess. */
export function analyzePrefixCommand(command, { denyCommands = [], logFilterMode = 'off' } = {}) {
  const text = typeof command === 'string' ? command : ''
  if (!text.trim()) return { ok: false, reason: 'empty' }
  const split = splitShellSegments(text)
  if (!split.ok) return { ok: false, reason: `complex-shell:${split.reason}` }
  if (logFilterMode === 'skip' && isReadingTarget(text) === 'log') return { ok: false, reason: 'log-target' }
  const deny = buildDenySet(denyCommands)
  let anyRtk = false
  let anyCandidate = false
  let anyDenied = false
  for (const seg of split.segments) {
    if (!seg.text) continue
    const tokens = tokenizeShellSegment(seg.text)
    if (!tokens) return { ok: false, reason: 'complex-shell:quote' }
    const idx = findHeadIndex(tokens)
    const head = tokens[idx]?.value ?? ''
    if (!head) return { ok: false, reason: 'empty' }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(head) && /=/.test(tokens[idx]?.raw ?? '')) return { ok: false, reason: 'complex-shell:assignment' }
    if (head === 'rtk') { anyRtk = true; continue }
    anyCandidate = true
    if (deny.has(head.toLowerCase())) { anyDenied = true; continue }
    if (UNSAFE_HEADS.includes(head)) return { ok: false, reason: 'unsafe-head' }
    if (DETAIL_FLAG_RE.test(seg.text)) return { ok: false, reason: 'detail-flag' }
    const next = tokens[idx + 1]?.value
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(head) && next === 'run') return { ok: false, reason: 'script-run' }
  }
  if (!anyCandidate && anyRtk) return { ok: false, reason: 'already-rtk' }
  if (anyDenied && !anyRtk) {
    const actionable = split.segments.some((seg) => {
      if (!seg.text) return false
      const tokens = tokenizeShellSegment(seg.text)
      if (!tokens) return false
      const idx = findHeadIndex(tokens)
      const head = tokens[idx]?.value ?? ''
      return Boolean(head) && head !== 'rtk' && !deny.has(head.toLowerCase())
    })
    if (!actionable) return { ok: false, reason: 'deny' }
  }
  return { ok: true, segments: split.segments }
}

function valuesEqual(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/**
 * rtk 1.4.0 canonical rewrites that are not a plain `rtk ` prefix insert:
 *   cat ...                          -> rtk read ...
 *   head/tail [-n N|-N|--lines=N] f  -> rtk read f --head-lines/--tail-lines N
 *   [npx|pnpm [exec]] vitest [run] … -> rtk vitest …
 * Every original argument must survive (compared by token value, in order), so a
 * rewrite that drops, adds, or reorders anything beyond these known forms is refused.
 */
function canonicalRewriteMatches(origTokens, idx, newTokens) {
  const newIdx = findHeadIndex(newTokens)
  if (newIdx !== idx) return false
  if (newTokens[idx]?.value !== 'rtk') return false
  for (let i = 0; i < idx; i += 1) if (origTokens[i].value !== newTokens[i].value) return false
  const head = origTokens[idx].value
  const origArgs = origTokens.slice(idx + 1).map((token) => token.value)
  const newArgs = newTokens.slice(newIdx + 1).map((token) => token.value)
  if (head === 'cat') return newArgs[0] === 'read' && valuesEqual(newArgs.slice(1), origArgs)
  if (head === 'head' || head === 'tail') {
    let n = head === 'head' ? '10' : null
    let file = null
    if (origArgs.length === 1) file = origArgs[0]
    else if (origArgs.length === 2 && /^--lines=\d+$/.test(origArgs[0])) { n = origArgs[0].slice(8); file = origArgs[1] }
    else if (origArgs.length === 2 && /^-\d+$/.test(origArgs[0])) { n = origArgs[0].slice(1); file = origArgs[1] }
    else if (origArgs.length === 3 && origArgs[0] === '-n' && /^\d+$/.test(origArgs[1])) { n = origArgs[1]; file = origArgs[2] }
    if (n === null || file === null) return false
    return valuesEqual(newArgs, ['read', file, `--${head}-lines`, n])
  }
  if (head === 'vitest') {
    if (origArgs[0] !== 'run') return false
    return valuesEqual(newArgs, ['vitest', ...origArgs.slice(1)])
  }
  if (head === 'npx' || head === 'pnpm') {
    let rest = null
    if (origArgs[0] === 'vitest') rest = origArgs.slice(1)
    else if (head === 'pnpm' && origArgs[0] === 'exec' && origArgs[1] === 'vitest') rest = origArgs.slice(2)
    if (rest === null) return false
    if (rest[0] === 'run') rest = rest.slice(1)
    return valuesEqual(newArgs, ['vitest', ...rest])
  }
  return false
}

function verifySegmentRewrite(original, proposed, deny) {
  if (proposed === original) return 'unchanged'
  const origTokens = tokenizeShellSegment(original)
  if (!origTokens) return 'invalid'
  const idx = findHeadIndex(origTokens)
  const head = origTokens[idx]?.value
  if (!head) return 'invalid'
  const headStart = origTokens[idx].start
  const prefix = original.slice(0, headStart)
  const rest = original.slice(headStart)
  const candidates = new Set()
  if (prefix !== '') {
    candidates.add(`${prefix}rtk ${rest}`)
    candidates.add(`${prefix.trimEnd()} rtk ${rest}`)
  }
  candidates.add(`${prefix}rtk ${rest}`.trimStart())
  const newTokens = tokenizeShellSegment(proposed)
  if (!newTokens) return 'invalid'
  if (!candidates.has(proposed) && !canonicalRewriteMatches(origTokens, idx, newTokens)) return 'invalid'
  // Guards: for these heads a rewrite must be refused and the original segment restored.
  if (head === 'rtk') return 'invalid'
  if (deny.has(head.toLowerCase()) || UNSAFE_HEADS.includes(head)) return 'restore'
  if (DETAIL_FLAG_RE.test(original)) return 'restore'
  const next = origTokens[idx + 1]?.value
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(head) && next === 'run') return 'restore'
  return 'prefix'
}

/**
 * Apply `rtk rewrite`'s output only where independently verifiable.
 * Returns { ok:false, reason } for structural violations (whole rewrite discarded, run original),
 * or { ok:true, command, changed, restored, families } where per-segment failures are restored.
 */
export function validateAndApplyRewrite(original, rewritten, { denyCommands = [] } = {}) {
  const a = splitShellSegments(original)
  if (!a.ok) return { ok: false, reason: `complex-shell:${a.reason}` }
  const b = splitShellSegments(rewritten)
  if (!b.ok) return { ok: false, reason: 'rewrite-complex' }
  if (a.segments.length !== b.segments.length || a.seps.length !== b.seps.length) return { ok: false, reason: 'structure' }
  for (let i = 0; i < a.seps.length; i += 1) if (a.seps[i] !== b.seps[i]) return { ok: false, reason: 'separators' }
  const deny = buildDenySet(denyCommands)
  let changed = 0
  let restored = 0
  const outParts = []
  for (let i = 0; i < a.segments.length; i += 1) {
    const origSeg = a.segments[i].text
    let newSeg = b.segments[i].text
    if (newSeg !== origSeg) {
      const verdict = verifySegmentRewrite(origSeg, newSeg, deny)
      if (verdict === 'prefix') changed += 1
      else if (verdict === 'restore') { newSeg = origSeg; restored += 1 } else return { ok: false, reason: 'segment-invalid' }
    }
    outParts.push(newSeg)
  }
  const command = joinShellParts(outParts, a.seps).trim()
  return { ok: true, command, changed, restored }
}

/** Interpret `rtk rewrite`'s exit code/stdout: 0 and 3 carry a rewrite, 1 means unchanged,
 *  2 means deny (with an optional message), anything else is an error. */
export function parseRewriteResult(code, stdout, stderr) {
  const out = String(stdout ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '')
  const err = String(stderr ?? '').trim()
  if (code === 0 || code === 3) {
    if (!out.trim()) return { kind: 'error', message: err || `rtk rewrite exited ${code} without output` }
    return { kind: 'rewrite', text: out }
  }
  if (code === 1) return { kind: 'none' }
  if (code === 2) {
    const message = (out.trim() || err) || ''
    return message ? { kind: 'deny', message } : { kind: 'deny-silent' }
  }
  return { kind: 'error', message: err || `rtk rewrite exited ${String(code)}` }
}

// ---------------------------------------------------------------------------
// output compression: classification + filters + guards
// ---------------------------------------------------------------------------

/** Classify the command's output target: 'reading' (file reader without log extension),
 *  'log' (log-ish command or a file reader on a log extension), or 'none'. */
export function isReadingTarget(command) {
  const split = splitShellSegments(String(command ?? ''))
  const segs = split.ok ? split.segments.filter((s) => s.text) : [{ text: String(command ?? '') }]
  let kind = 'none'
  for (const seg of segs) {
    const tokens = tokenizeShellSegment(seg.text)
    if (!tokens || tokens.length === 0) continue
    const idx = findHeadIndex(tokens)
    const head = tokens[idx]?.value ?? ''
    const args = tokens.slice(idx + 1).map((t) => t.value)
    const operands = args.filter((a) => !a.startsWith('-'))
    if (LOG_COMMAND_RE.test(seg.text)) return 'log'
    if (FILE_READ_HEADS.has(head)) {
      if (head === 'sed' && args.some((a) => a === '-i' || a.startsWith('--in-place'))) continue
      if (head === 'awk') continue
      if (head === 'git' || head === 'kubectl' || head === 'docker') continue
      const targets = operands.filter((a) => a !== '--')
      if (targets.length === 0) continue
      if (targets.some((t) => LOG_EXT_RE.test(t))) return 'log'
      kind = 'reading'
      continue
    }
    if (head === 'git' && (args[0] === 'show' || args[0] === 'cat-file') && operands.length > 0) {
      // git show of a log-named path is log-like; otherwise treat as reading material.
      if (args.some((a) => LOG_EXT_RE.test(a))) return 'log'
      kind = 'reading'
      continue
    }
    if (head === 'journalctl' || head === 'dmesg' || head === 'tail') return 'log'
  }
  return kind
}

function gitSubcommand(tokens, idx) {
  let i = idx + 1
  const withArg = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace'])
  while (i < tokens.length) {
    const v = tokens[i].value
    if (withArg.has(v)) { i += 2; continue }
    if (v.startsWith('-')) { i += 1; continue }
    return v
  }
  return null
}

function firstSegmentText(command) {
  const text = String(command ?? '')
  const split = splitShellSegments(text)
  return (split.ok ? split.segments : [{ text }]).find((s) => s.text)?.text ?? ''
}

export function filterSpecFor(command) {
  const seg = firstSegmentText(command)
  const tokens = tokenizeShellSegment(seg)
  if (!tokens) return null
  const idx = findHeadIndex(tokens)
  const head = tokens[idx]?.value ?? ''
  const next = tokens[idx + 1]?.value
  if (!head) return null
  if (head === 'vitest') return 'vitest'
  if (['pnpm', 'npm', 'yarn'].includes(head)) {
    if (next === 'test') return 'vitest'
    if (next === 'run' && tokens[idx + 2]?.value === 'test') return 'vitest'
    if (next === 'vitest') return 'vitest'
    return null
  }
  if (head === 'git') {
    const sub = gitSubcommand(tokens, idx)
    if (sub === 'log') return 'git-log'
    if (sub === 'diff' || sub === 'show') return 'git-diff'
    if (sub === 'status') return 'git-status'
    return null
  }
  if (head === 'grep' || head === 'rg') return 'grep'
  if (head === 'find' || head === 'fd') return 'find'
  if (head === 'cargo' && next === 'test') return 'cargo-test'
  if (head === 'cargo' && next === 'build') return 'cargo-build'
  if (head === 'pytest' || (head.startsWith('python') && tokens.slice(idx + 1).map((t) => t.value).join(' ').includes('-m pytest'))) return 'pytest'
  if (head === 'go' && next === 'test') return 'go-test'
  if (head === 'go' && next === 'build') return 'go-build'
  if (head === 'ctest') return 'ctest'
  if (head === 'phpunit') return 'phpunit'
  if (head === 'paratest') return 'paratest'
  if (head === 'pest') return 'pest'
  if (head === 'tsc') return 'tsc'
  if (head === 'mypy') return 'mypy'
  if (head === 'ruff' && next === 'check') return 'ruff-check'
  if (head === 'ruff' && next === 'format') return 'ruff-format'
  if (head === 'sqlfluff' && next === 'lint') return 'sqlfluff-lint'
  if (head === 'prettier') return 'prettier'
  if (head === 'phpstan') return 'phpstan'
  if (head === 'ecs') return 'ecs'
  if (head === 'pint') return 'pint'
  return null
}

/** 用于统计/展示的粗粒度命令家族（只取第一段命令头与 git 子命令）。 */
export function familyOfCommand(command) {
  const seg = firstSegmentText(command)
  const tokens = tokenizeShellSegment(seg)
  if (!tokens) return 'unknown'
  const idx = findHeadIndex(tokens)
  const head = tokens[idx]?.value ?? ''
  if (!head) return 'unknown'
  if (['pnpm', 'npm', 'yarn'].includes(head)) {
    const next = tokens[idx + 1]?.value
    return (next ? `${head} ${next}` : head).slice(0, 40)
  }
  if (head === 'git') {
    const sub = gitSubcommand(tokens, idx)
    return sub ? `git ${sub}`.slice(0, 40) : 'git'
  }
  const base = head.split('/').pop() || head
  return base.slice(0, 40)
}

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '')
}

/** Local lossless cleanup: strip ANSI/OSC, keep only the last carriage-return frame per line,
 *  and fold runs of ≥3 identical consecutive lines into `line [xN]`. */
export function cleanOutput(text) {
  const src = String(text ?? '')
  const hadTrailing = src.endsWith('\n')
  let lines = src.split('\n')
  if (hadTrailing) lines.pop()
  const cleaned = lines.map((line) => {
    let out = line
    if (out.includes('\r')) out = out.slice(out.lastIndexOf('\r') + 1)
    return stripAnsi(out).replace(/\r/g, '')
  })
  const folded = []
  for (let i = 0; i < cleaned.length; i += 1) {
    let j = i + 1
    while (j < cleaned.length && cleaned[j] === cleaned[i]) j += 1
    const run = j - i
    if (run >= 3) folded.push(`${cleaned[i]} [x${run}]`)
    else for (let k = i; k < j; k += 1) folded.push(cleaned[k])
    i = j - 1
  }
  return folded.join('\n') + (hadTrailing ? '\n' : '')
}

/** Head/tail window: keep `head` then a `[+N lines omitted]` marker then `tail` lines. */
export function windowOutput(text, head = 50, tail = 200) {
  const src = String(text ?? '')
  const h = Math.max(0, Math.trunc(Number(head) || 0))
  const t = Math.max(0, Math.trunc(Number(tail) || 0))
  const hadTrailing = src.endsWith('\n')
  const lines = src.split('\n')
  if (hadTrailing) lines.pop()
  if (lines.length <= h + t) return src
  const omitted = lines.length - h - t
  const tailLines = t > 0 ? lines.slice(lines.length - t) : []
  const out = [...lines.slice(0, h), `[+${omitted} lines omitted]`, ...tailLines]
  return out.join('\n') + (hadTrailing ? '\n' : '')
}

/** Local vitest cleaner: drop passing-check lines, keep every other line verbatim. */
export function stripVitestPassingLines(text) {
  const src = String(text ?? '')
  const hadTrailing = src.endsWith('\n')
  const lines = src.split('\n')
  if (hadTrailing) lines.pop()
  let removed = 0
  const kept = []
  for (const line of lines) {
    if (/^\s*[✓✔√]\s/.test(line)) { removed += 1; continue }
    kept.push(line)
  }
  if (removed === 0) return { text: src, removed: 0 }
  return { text: kept.join('\n') + (hadTrailing ? '\n' : ''), removed }
}

export function estimateTokens(bytes) {
  return Math.max(0, Math.ceil(Math.max(0, Number(bytes) || 0) / 4))
}

function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

function hashesIn(text) {
  return [...String(text ?? '').matchAll(/\b[0-9a-f]{7,40}\b/gi)].map((m) => m[0])
}

function markersIn(text) {
  return [...String(text ?? '').matchAll(RECALL_MARKER_RE)].map((m) => m[0])
}

/** Safety guards applied to a compressed stdout candidate (before spill hint / pricing). */
export function guardCandidate(original, candidate, { filter = null, mode = 'clean' } = {}) {
  if (!String(candidate ?? '').trim()) return 'empty-output'
  const orig = String(original ?? '')
  const cand = String(candidate ?? '')
  if (SUCCESS_RE.test(cand) && !PASS_EVIDENCE_RE.test(orig)) return 'fabricated-success'
  for (const re of FAILURE_EVIDENCE) if (re.test(orig) && !re.test(cand)) return 'lost-failure'
  for (const marker of markersIn(orig)) if (!cand.includes(marker)) return 'marker-lost'
  if (LISTING_FOLD_RE.test(cand) && !LISTING_FOLD_RE.test(orig)) return 'listing-fold'
  if ((filter === 'git-log' || filter === 'git-diff') || mode === 'git') {
    for (const hash of hashesIn(orig)) if (!cand.includes(hash)) return 'lost-hash'
  }
  return null
}

/**
 * Build a compressed stdout candidate for a shell result (no spill hint yet).
 * Returns { ok:true, text, mode, filter } or { ok:false, reason, filter }.
 * `runRtkPipe(filter, text)` must return { ok:boolean, text:string } (sync or async).
 */
export async function compressStdout({ text, command, filters, options, runRtkPipe }) {
  const original = String(text ?? '')
  const cfg = { ...RUNTIME_DEFAULTS, ...(options ?? {}) }
  const origBytes = utf8Bytes(original)
  if (origBytes < cfg.minBytes) return { ok: false, reason: 'low-bytes', filter: null }
  const target = isReadingTarget(command)
  if (target === 'reading') return { ok: false, reason: 'reading-target', filter: null }
  const enabled = new Set(filters ?? DEFAULT_FILTERS)
  if (cfg.logFilterMode === 'skip') {
    enabled.delete('window')
    enabled.delete('hook')
  }
  let out = original
  let mode = 'clean'
  let filterName = null
  if (target === 'log') {
    if (enabled.has('hook')) out = cleanOutput(out)
    if (enabled.has('window')) out = windowOutput(out, cfg.windowHeadLines, cfg.windowTailLines)
    filterName = enabled.has('window') ? 'window' : (enabled.has('hook') ? 'hook' : null)
    mode = 'log'
    if (!filterName) return { ok: false, reason: 'no-filter', filter: null }
  } else {
    const spec = filterSpecFor(command)
    if (spec && enabled.has(spec)) {
      filterName = spec
      if (spec === 'vitest') {
        const stripped = stripVitestPassingLines(out)
        if (stripped.removed === 0) return { ok: false, reason: 'unchanged', filter: spec }
        out = stripped.text
        mode = 'vitest'
      } else {
        let result
        try { result = await runRtkPipe(spec, original) } catch { return { ok: false, reason: 'pipe-failed', filter: spec } }
        if (!result || result.ok !== true || typeof result.text !== 'string') return { ok: false, reason: result?.reason ?? 'pipe-failed', filter: spec }
        out = result.text
        mode = 'filter'
      }
    } else if (enabled.has('hook')) {
      out = cleanOutput(out)
      filterName = 'hook'
      mode = 'clean'
      if (out === original) return { ok: false, reason: 'unchanged', filter: filterName }
    } else {
      return { ok: false, reason: 'no-filter', filter: null }
    }
  }
  if (out === original) return { ok: false, reason: 'unchanged', filter: filterName }
  const guard = guardCandidate(original, out, { filter: filterName, mode })
  if (guard) return { ok: false, reason: `guard:${guard}`, filter: filterName }
  return { ok: true, text: out, mode, filter: filterName }
}

/**
 * Price the final model-visible surface and apply the byte cap.
 * Visible = stdout (candidate + optional spill hint) + stderr + 64-byte exit-marker allowance.
 * original = original stdout + stderr + 64.
 * Candidate must be strictly smaller than original × minGainRatio and fit stdoutCapBytes.
 */
export function finalizePipeCandidate({ originalText, candidateText, hintText = '', stderrText = '', minGainRatio = 0.95, stdoutCapBytes = 64000 }) {
  const origBytes = utf8Bytes(originalText) + utf8Bytes(stderrText) + 64
  const candidateStdout = `${hintText}${candidateText}`
  const candBytes = utf8Bytes(candidateStdout) + utf8Bytes(stderrText) + 64
  if (candBytes > stdoutCapBytes) return { ok: false, reason: 'guard:cap-overflow', candBytes, origBytes }
  const ratio = Number(minGainRatio)
  const limit = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0.95
  if (!(candBytes < origBytes * limit)) return { ok: false, reason: 'guard:low-gain', candBytes, origBytes }
  return { ok: true, candBytes, origBytes, stdoutText: candidateStdout }
}

export function spillHint(locator, originalBytes) {
  if (!locator) return ''
  return `[rtk: compressed stdout; full original (${originalBytes} bytes) saved at ${locator}. Use read with offset/limit or grep on that path to retrieve.]\n`
}

// ---------------------------------------------------------------------------
// stats: dates, rtk gain parsing, overview aggregation
// ---------------------------------------------------------------------------

export function localDateKey(value) {
  const d = value instanceof Date ? value : new Date(value)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function parseDateKey(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map((n) => Number.parseInt(n, 10))
  return new Date(y, (m || 1) - 1, d || 1)
}

export function addDaysKey(dateKey, delta) {
  const d = parseDateKey(dateKey)
  d.setDate(d.getDate() + delta)
  return localDateKey(d)
}

export function bucketKey(dateKey, granularity = 'day') {
  const d = parseDateKey(dateKey)
  if (granularity === 'month') return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  if (granularity === 'week') {
    const day = d.getDay()
    const diff = (day + 6) % 7 // Monday = 0
    d.setDate(d.getDate() - diff)
    return localDateKey(d)
  }
  return localDateKey(d)
}

export function sanitizeWorkdir(workdir, homeDir) {
  const raw = String(workdir ?? '').trim()
  if (!raw) return '.'
  let normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  const home = String(homeDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
  if (home && (normalized === home || normalized.startsWith(`${home}/`))) {
    const rel = normalized.slice(home.length).replace(/^\/+/, '')
    return rel ? `~/${rel.split('/').filter(Boolean).slice(-2).join('/')}` : '~'
  }
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2 && !normalized.startsWith('/')) return normalized || '.'
  return `…/${parts.slice(-2).join('/')}`
}

export function parseGainJson(stdout) {
  let data
  try { data = JSON.parse(String(stdout ?? '')) } catch { return { ok: false } }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false }
  const daily = []
  const rawDaily = Array.isArray(data.daily) ? data.daily : []
  for (const entry of rawDaily) {
    if (!entry || typeof entry !== 'object' || typeof entry.date !== 'string') continue
    const saved = Number(entry.saved_tokens ?? entry.savedTokens ?? 0)
    const commands = Number(entry.commands ?? entry.count ?? 0)
    if (!Number.isFinite(saved)) continue
    daily.push({ date: entry.date, savedTokens: Math.max(0, Math.round(saved)), commands: Number.isFinite(commands) ? Math.max(0, Math.round(commands)) : 0 })
  }
  const s = data.summary && typeof data.summary === 'object' ? data.summary : {}
  const totalSaved = Number(s.total_saved ?? s.totalSaved ?? s.saved_tokens ?? 0)
  const totalCommands = Number(s.total_commands ?? s.totalCommands ?? s.commands ?? 0)
  return {
    ok: true,
    daily,
    totalSavedTokens: Number.isFinite(totalSaved) ? Math.max(0, Math.round(totalSaved)) : 0,
    totalCommands: Number.isFinite(totalCommands) ? Math.max(0, Math.round(totalCommands)) : 0,
  }
}

/**
 * Aggregate stored events into the zero-arg Remote overview payload.
 * `rows`: [{ts, form:'prefix'|'pipe', status:'applied'|'skipped', reason, family, filter, workdir,
 *           originalTokens, compressedTokens, savedTokens, originalBytes, compressedBytes, latencyMs}]
 * `prefixDaily`: [{date, savedTokens, commands}] from `rtk gain -f json -d`.
 */
export function aggregateOverview(rows, { now = Date.now(), prefixDaily = [], prefixSummary = null, status = null, maxEvents = 25, windowDays = 90 } = {}) {
  const today = localDateKey(now)
  const dates = []
  for (let i = windowDays - 1; i >= 0; i -= 1) dates.push(addDaysKey(today, -i))
  const dayMap = new Map(dates.map((date) => [date, {
    date,
    prefix: { applied: 0, skipped: 0, savedTokens: 0 },
    pipe: { applied: 0, skipped: 0, originalTokens: 0, compressedTokens: 0, savedTokens: 0 },
  }]))
  const startKey = dates[0]
  const endKey = dates[dates.length - 1]
  const inWindow = (key) => key >= startKey && key <= endKey
  const list = Array.isArray(rows) ? rows : []
  const filtered = []
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const ts = Number(row.ts)
    if (!Number.isFinite(ts)) continue
    const key = localDateKey(ts)
    if (!inWindow(key)) continue
    const form = row.form === 'pipe' ? 'pipe' : (row.form === 'prefix' ? 'prefix' : null)
    if (!form) continue
    filtered.push({ ...row, ts, form, key })
    const bucket = dayMap.get(key)
    if (!bucket) continue
    const applied = row.status === 'applied'
    if (applied) {
      bucket[form].applied += 1
      if (form === 'pipe') {
        bucket.pipe.originalTokens += Math.max(0, Number(row.originalTokens) || 0)
        bucket.pipe.compressedTokens += Math.max(0, Number(row.compressedTokens) || 0)
        bucket.pipe.savedTokens += Math.max(0, Number(row.savedTokens) || 0)
      }
    } else {
      bucket[form].skipped += 1
    }
  }
  for (const entry of Array.isArray(prefixDaily) ? prefixDaily : []) {
    if (!entry || typeof entry.date !== 'string') continue
    const bucket = dayMap.get(entry.date)
    if (!bucket) continue
    bucket.prefix.savedTokens = Math.max(0, Number(entry.savedTokens) || 0)
  }
  const skipReasons = { prefix: new Map(), pipe: new Map() }
  const families = { prefix: new Map(), pipe: new Map() }
  for (const row of filtered) {
    const form = row.form
    const family = typeof row.family === 'string' && row.family ? row.family : 'unknown'
    if (row.status !== 'applied') {
      const reason = typeof row.reason === 'string' && row.reason ? row.reason : 'unknown'
      skipReasons[form].set(reason, (skipReasons[form].get(reason) ?? 0) + 1)
    }
    const current = families[form].get(family) ?? { family, applied: 0, skipped: 0, savedTokens: 0, originalTokens: 0 }
    if (row.status === 'applied') {
      current.applied += 1
      if (form === 'pipe') {
        current.savedTokens += Math.max(0, Number(row.savedTokens) || 0)
        current.originalTokens += Math.max(0, Number(row.originalTokens) || 0)
      }
    } else current.skipped += 1
    families[form].set(family, current)
  }
  const toTop = (map) => [...map.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, 10)
  const toFamilies = (map) => [...map.values()].sort((a, b) => (b.applied + b.skipped) - (a.applied + a.skipped) || a.family.localeCompare(b.family)).slice(0, 12)
  const recent = [...filtered]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, Math.max(0, maxEvents))
    .map((row) => ({
      ts: row.ts,
      form: row.form,
      status: row.status === 'applied' ? 'applied' : 'skipped',
      reason: typeof row.reason === 'string' ? row.reason : '',
      family: typeof row.family === 'string' ? row.family : '',
      filter: typeof row.filter === 'string' ? row.filter : '',
      workdir: typeof row.workdir === 'string' ? row.workdir : '.',
      originalTokens: Math.max(0, Number(row.originalTokens) || 0),
      compressedTokens: Math.max(0, Number(row.compressedTokens) || 0),
      savedTokens: Math.max(0, Number(row.savedTokens) || 0),
      latencyMs: Math.max(0, Number(row.latencyMs) || 0),
    }))
  const totalSavedTokens = prefixSummary && Number.isFinite(Number(prefixSummary.totalSavedTokens)) ? Math.max(0, Number(prefixSummary.totalSavedTokens)) : 0
  return {
    generatedAt: now,
    today,
    windowDays,
    days: dates.map((date) => dayMap.get(date)),
    skipReasons: { prefix: toTop(skipReasons.prefix), pipe: toTop(skipReasons.pipe) },
    families: { prefix: toFamilies(families.prefix), pipe: toFamilies(families.pipe) },
    recent,
    status: status ?? null,
    ledger: { ok: Boolean(prefixSummary && prefixSummary.ok !== false), totalSavedTokens },
  }
}
