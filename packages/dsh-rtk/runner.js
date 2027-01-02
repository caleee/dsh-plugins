/**
 * @caleee/dsh-rtk — rtk subprocess wrapper (array args, timeouts, isolated env, LRU rewrite cache).
 * Never throws: every call resolves to a plain result describing failure.
 */
import { spawn } from 'node:child_process'
import { RTK_MIN_VERSION, buildRtkEnv, createLruCache, isVersionAtLeast, parseGainJson, parseRewriteResult, parseRtkVersion } from './lib.js'

function defaultExecFile(bin, args, options, callback) {
  let child
  try {
    child = spawn(bin, args, { cwd: options.cwd, env: options.env, windowsHide: true })
  } catch (err) {
    callback(err, '', '')
    return
  }
  let stdout = ''
  let stderr = ''
  let settled = false
  let timedOut = false
  const finish = (err, out, errText) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    callback(err, out, errText)
  }
  const timer = options.timeoutMs > 0 ? setTimeout(() => {
    timedOut = true
    try { child.kill('SIGKILL') } catch {}
  }, options.timeoutMs) : null
  child.stdout?.setEncoding?.('utf8')
  child.stderr?.setEncoding?.('utf8')
  child.stdout?.on('data', (chunk) => { if (stdout.length < options.maxBuffer) stdout += String(chunk) })
  child.stderr?.on('data', (chunk) => { if (stderr.length < options.maxBuffer) stderr += String(chunk) })
  child.on('error', (err) => finish(err, stdout, stderr))
  child.on('close', (code, signal) => {
    if (timedOut) {
      const err = new Error('rtk command timed out')
      err.timedOut = true
      err.killed = true
      finish(err, stdout, stderr)
      return
    }
    if (code === 0) {
      finish(null, stdout, stderr)
      return
    }
    const err = new Error(`rtk exited with code ${code}` + (signal ? ` (signal ${signal})` : ''))
    err.code = code
    err.signal = signal
    finish(err, stdout, stderr)
  })
  if (options.input !== undefined) {
    child.stdin?.on('error', () => {})
    child.stdin?.end(String(options.input))
  } else {
    try { child.stdin?.end() } catch {}
  }
}

/**
 * @param {object} opts
 * @param {string} [opts.dshHome]  directory for the isolated rtk ledger (defaults to DSH_HOME or ~/.dsh)
 * @param {object} [opts.env]      inherited environment (defaults to process.env)
 * @param {string} [opts.rtkBin]   binary name/path (defaults to `rtk` on PATH)
 * @param {Function} [opts.execFile] test seam: (bin, args, options, cb) => void
 * @param {object} [opts.deploy]   deployment config { pipeTimeoutMs, rewriteTimeoutMs, rewriteCacheSize }
 * @param {Function} [opts.logger] optional logger-ish { warn }
 */
export function createRtkRunner({ dshHome, env, rtkBin, execFile, deploy, logger } = {}) {
  const home = dshHome ?? env?.DSH_HOME ?? process.env.DSH_HOME ?? ''
  const baseEnv = buildRtkEnv(env ?? process.env, { dshHome: home })
  const bin = rtkBin ?? 'rtk'
  const cfg = { pipeTimeoutMs: 3000, rewriteTimeoutMs: 2000, rewriteCacheSize: 256, ...(deploy ?? {}) }
  const runImpl = typeof execFile === 'function' ? execFile : defaultExecFile
  const cache = createLruCache(cfg.rewriteCacheSize)

  const run = (args, { input, cwd, timeoutMs = 2000, maxBuffer = 8 * 1024 * 1024, noToml = false } = {}) => new Promise((resolve) => {
    let done = false
    const finish = (value) => { if (!done) { done = true; resolve(value) } }
    try {
      runImpl(bin, args, {
        cwd,
        env: noToml ? { ...baseEnv, RTK_NO_TOML: '1' } : baseEnv,
        timeoutMs,
        maxBuffer,
        input,
      }, (err, stdout, stderr) => {
        const out = String(stdout ?? '')
        const errText = String(stderr ?? '')
        if (err) {
          const code = typeof err.code === 'number' ? err.code : null
          finish({
            code,
            stdout: out,
            stderr: errText,
            missing: err.code === 'ENOENT',
            timedOut: Boolean(err.timedOut || err.killed || err.signal === 'SIGKILL' || err.signal === 'SIGTERM'),
            error: String(err.message ?? err),
          })
          return
        }
        finish({ code: 0, stdout: out, stderr: errText, missing: false, timedOut: false, error: null })
      })
    } catch (err) {
      finish({ code: null, stdout: '', stderr: '', missing: err?.code === 'ENOENT', timedOut: false, error: String(err?.message ?? err) })
    }
  })

  /** Probe rtk --version. Returns { status: 'ready'|'too-old'|'missing'|'error', version, minVersion, bin }. */
  async function probe() {
    const result = await run(['--version'], { timeoutMs: 2000 })
    if (result.missing) return { status: 'missing', version: null, minVersion: RTK_MIN_VERSION, bin }
    if (result.timedOut || result.error || result.code !== 0) return { status: 'error', version: parseRtkVersion(result.stdout), minVersion: RTK_MIN_VERSION, bin }
    const version = parseRtkVersion(result.stdout) ?? parseRtkVersion(result.stderr)
    if (!version) return { status: 'error', version: null, minVersion: RTK_MIN_VERSION, bin }
    return { status: isVersionAtLeast(version, RTK_MIN_VERSION) ? 'ready' : 'too-old', version, minVersion: RTK_MIN_VERSION, bin }
  }

  /** Ask rtk to rewrite a command; result is cached per (cwd, command). */
  async function rewrite(command, { cwd, enabled = true } = {}) {
    const key = `${cwd ?? ''}\u0000${command}`
    if (enabled) {
      const cached = cache.get(key)
      if (cached) return cached
    }
    const result = await run(['rewrite', '--', command], { cwd, timeoutMs: Math.max(1, Number(cfg.rewriteTimeoutMs) || 2000) })
    let parsed
    if (result.missing) parsed = { kind: 'error', message: 'rtk-not-found' }
    else if (result.timedOut) parsed = { kind: 'error', message: 'rtk-rewrite-timeout' }
    else parsed = parseRewriteResult(result.code, result.stdout, result.stderr)
    if (result.error && parsed.kind === 'error') parsed.message = String(result.error)
    if (parsed.kind !== 'error' || parsed.message !== 'rtk-rewrite-timeout') cache.set(key, parsed)
    return parsed
  }

  /** Run `rtk pipe -f <filter>` on stdin text. Resolves { ok, text, reason? }. */
  async function pipe(filter, text, { cwd } = {}) {
    const result = await run(['pipe', '-f', filter], { input: text, cwd, timeoutMs: Math.max(1, Number(cfg.pipeTimeoutMs) || 3000), maxBuffer: 16 * 1024 * 1024 })
    if (result.missing) return { ok: false, reason: 'rtk-missing' }
    if (result.timedOut) return { ok: false, reason: 'pipe-timeout' }
    if (result.error || result.code !== 0) return { ok: false, reason: 'pipe-failed' }
    return { ok: true, text: result.stdout }
  }

  /** Read the isolated rtk ledger summary via `rtk gain -f json -d`. */
  async function gain() {
    const result = await run(['gain', '-f', 'json', '-d'], { timeoutMs: 2000 })
    if (result.missing || result.timedOut || result.error || result.code !== 0) return { ok: false }
    const parsed = parseGainJson(result.stdout)
    return parsed.ok ? parsed : { ok: false }
  }

  function warn(message) {
    try { logger?.warn?.(`dsh-rtk: ${message}`) } catch {}
  }

  return { probe, rewrite, pipe, gain, warn, bin, env: baseEnv, cache, run }
}
