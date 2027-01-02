// @caleee/dsh-sync — transport adapters and OS process helpers.
//
// Four transports share one small contract used by index.js:
//   pull()  -> { ok: true, bundle: Buffer|null, expected: any } | { ok: false, error }
//   push(bytes, { rev, expected }) -> { ok: true, rev } | { ok: false, error }
//   probe() -> { ok: true } | { ok: false, error }
//
// Git and generic SSH interoperate through external CLIs only through
// createRunner(); there are no third-party npm dependencies.

import { spawn } from 'node:child_process'
import { createHmac, createPrivateKey, createPublicKey, createCipheriv, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import * as dgram from 'node:dgram'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { assertNamespace, MAX_TOTAL_BYTES, sha256, SyncError } from './lib.js'

export const GIT_TOKEN_RECORD = 'dsh-sync/git-token-https'
export const LAN_CODE_RECORD = 'dsh-sync/lan-code'
export const LAN_PAIRING_RECORD = 'dsh-sync/lan-pairing'

// ------------------------------------------------------------------ runner

/** Spawn without a shell, never prompting. Returns {code, stdout, stderr}. */
export function createRunner() {
  return {
    run(cmd, args, opts = {}) {
      return new Promise((resolve) => {
        let child
        try {
          child = spawn(cmd, args, {
            cwd: opts.cwd,
            env: opts.env ?? process.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          })
        } catch (error) {
          resolve({ code: 127, stdout: '', stderr: String(error?.message ?? error) })
          return
        }
        const out = []
        const err = []
        // A child that exits before consuming stdin makes end()/write raise
        // EPIPE asynchronously; swallow it so it cannot crash the Host.
        child.stdin.on('error', () => {})
        child.stdout.on('data', (chunk) => out.push(chunk))
        child.stderr.on('data', (chunk) => err.push(chunk))
        child.on('error', (error) => resolve({ code: 127, stdout: '', stderr: String(error?.message ?? error) }))
        child.on('close', (code) => {
          const stdoutBuf = Buffer.concat(out)
          const stderr = Buffer.concat(err).toString('utf8')
          resolve({
            code: code ?? 1,
            stdout: opts.buffer ? stdoutBuf : stdoutBuf.toString('utf8'),
            stderr,
          })
        })
        try {
          if (opts.input !== undefined) child.stdin.end(opts.input)
          else child.stdin.end()
        } catch { /* child already exited */ }
      })
    },
  }
}

function redact(text) {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/g, 'https://***:***@')
    .replace(/Authorization:\s*\S+(\s+\S+)?/gi, 'Authorization: ***')
    .slice(0, 400)
}

function fail(code, message) {
  return { ok: false, error: { code, message } }
}

// --------------------------------------------------------------- local file

/** Local import file: pull reads an explicit .dshsync.gz; there is no push target. */
export function createLocalImportTransport({ file }) {
  return {
    async probe() {
      if (!file) return fail('import-file-missing', '未配置导入文件')
      return existsSync(file) ? { ok: true } : fail('import-file-missing', `文件不存在：${file}`)
    },
    async pull() {
      if (!file || !existsSync(file)) return fail('import-file-missing', '未配置导入文件或文件不存在')
      const bytes = readFileSync(file)
      return { ok: true, bundle: bytes, expected: null }
    },
    async push() {
      return fail('not-supported', '本地导入通道不支持推送')
    },
  }
}

// --------------------------------------------------------------------- git

function isSshUrl(url) {
  return /^(ssh:\/\/|git@|[^@/:]+@[^/:]+:)/.test(String(url ?? ''))
}

function httpsTokenUser(url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host.includes('gitlab')) return 'oauth2'
  } catch { /* ignore */ }
  return 'x-access-token'
}

/** Git transport: HTTPS token or SSH identity; the repo is the only store. */
export function createGitTransport({
  runner, namespace, remoteUrl, branch = 'dsh-sync', auth = 'auto', identityFile = '',
  getToken = null,
}) {
  const ns = assertNamespace(namespace)
  const branchName = String(branch || 'dsh-sync').trim() || 'dsh-sync'
  if (!/^[A-Za-z0-9._/-]+$/.test(branchName) || branchName.includes('..') || branchName.startsWith('-')) {
    throw new SyncError('invalid-git-branch', `非法分支名：${branchName}`)
  }
  const rawRemote = String(remoteUrl ?? '')
  if (rawRemote && (rawRemote.startsWith('-') || /[\s\0]/.test(rawRemote) || /^ext::/i.test(rawRemote))) {
    throw new SyncError('git-remote-invalid', 'Git 仓库地址无效（不支持以 - 开头、空白字符或 ext:: 协议）')
  }
  const bundleRel = `sync/${ns}/bundle.dshsync.gz`

  function resolveAuth() {
    if (auth === 'token') return 'token'
    if (auth === 'ssh') return 'ssh'
    if (auth === 'none') return 'none'
    return isSshUrl(remoteUrl) ? 'ssh' : 'token'
  }

  async function gitEnvAndArgs() {
    if (!remoteUrl) return { error: fail('git-remote-missing', '未配置 Git 仓库地址') }
    const mode = resolveAuth()
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: process.platform === 'win32' ? 'echo' : 'true' }
    if (mode === 'ssh') {
      let sshCommand = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes'
      if (identityFile) {
        if (!existsSync(identityFile)) return { error: fail('git-identity-missing', `SSH 私钥不存在：${identityFile}`) }
        const key = identityFile.replace(/\\/g, '/')
        sshCommand += ` -i ${shQuote(key)} -o IdentitiesOnly=yes`
      }
      env.GIT_SSH_COMMAND = sshCommand
    } else if (mode === 'token') {
      let token = null
      try { token = getToken ? await getToken() : null } catch { token = null }
      if (!token) return { error: fail('git-token-missing', '尚未配置 Git HTTPS 访问令牌') }
      let origin
      try { origin = new URL(remoteUrl).origin + '/' } catch { return { error: fail('git-remote-invalid', 'Git 仓库地址无效') } }
      const basic = Buffer.from(`${httpsTokenUser(remoteUrl)}:${token}`).toString('base64')
      // Keep the token out of argv / URL / on-disk git config: inject the HTTP
      // header through git's environment-only config channel (git >= 2.31).
      env.GIT_CONFIG_COUNT = '1'
      env.GIT_CONFIG_KEY_0 = `http.${origin}.extraheader`
      env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`
    }
    return { env }
  }

  async function git(args, { cwd, input, buffer = false, env } = {}) {
    return runner.run('git', args, { cwd, input, buffer, env })
  }

  async function lsRemote(prepared) {
    const res = await git(['ls-remote', '--heads', remoteUrl, `refs/heads/${branchName}`], { env: prepared.env })
    if (res.code !== 0) return { error: fail('git-ls-remote-failed', redact(res.stderr || 'git ls-remote 失败')) }
    const exists = String(res.stdout || '').split('\n').some((line) => line.trim().endsWith(`refs/heads/${branchName}`))
    return { exists }
  }

  return {
    async probe() {
      const prepared = await gitEnvAndArgs()
      if (prepared.error) return prepared.error
      const ls = await lsRemote(prepared)
      if (ls.error) return ls.error
      return { ok: true }
    },

    async pull() {
      const prepared = await gitEnvAndArgs()
      if (prepared.error) return prepared.error
      const ls = await lsRemote(prepared)
      if (ls.error) return ls.error
      if (!ls.exists) return { ok: true, bundle: null, expected: null }
      const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-git-pull-'))
      try {
        const init = await git(['init', '-q'], { cwd: dir, env: prepared.env })
        if (init.code !== 0) return fail('git-pull-failed', redact(init.stderr))
        const fetched = await git(['fetch', '--depth=1', '--no-tags', remoteUrl, `refs/heads/${branchName}:refs/dsh-sync/remote`], { cwd: dir, env: prepared.env })
        if (fetched.code !== 0) return fail('git-pull-failed', redact(fetched.stderr || 'git fetch 失败'))
        const shown = await git(['show', `refs/dsh-sync/remote:${bundleRel}`], { cwd: dir, buffer: true, env: prepared.env })
        if (shown.code !== 0) return { ok: true, bundle: null, expected: null }
        const bytes = Buffer.isBuffer(shown.stdout) ? shown.stdout : Buffer.from(shown.stdout)
        return { ok: true, bundle: bytes, expected: sha256(bytes) }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },

    async push(bytes, { rev, expected } = {}) {
      const prepared = await gitEnvAndArgs()
      if (prepared.error) return prepared.error
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
      const dir = mkdtempSync(join(tmpdir(), 'dsh-sync-git-push-'))
      try {
        const init = await git(['init', '-q'], { cwd: dir, env: prepared.env })
        if (init.code !== 0) return fail('git-push-failed', redact(init.stderr))
        await git(['config', 'user.name', 'dsh-sync'], { cwd: dir, env: prepared.env })
        await git(['config', 'user.email', 'dsh-sync@users.noreply.github.com'], { cwd: dir, env: prepared.env })
        await git(['remote', 'add', 'origin', remoteUrl], { cwd: dir, env: prepared.env })
        const ls = await lsRemote(prepared)
        if (ls.error) return ls.error
        if (ls.exists) {
          const fetched = await git(['fetch', '--depth=1', '--no-tags', remoteUrl, `refs/heads/${branchName}`], { cwd: dir, env: prepared.env })
          if (fetched.code !== 0) return fail('git-push-failed', redact(fetched.stderr || 'git fetch 失败'))
          const reset = await git(['reset', '--hard', 'FETCH_HEAD'], { cwd: dir, env: prepared.env })
          if (reset.code !== 0) return fail('git-push-failed', redact(reset.stderr))
        } else {
          await git(['symbolic-ref', 'HEAD', `refs/heads/${branchName}`], { cwd: dir, env: prepared.env })
        }
        const abs = join(dir, bundleRel)
        let currentSha = null
        if (existsSync(abs)) currentSha = sha256(readFileSync(abs))
        if (expected !== undefined && (currentSha ?? null) !== (expected ?? null)) {
          return { ok: false, error: { code: 'remote-conflict', message: '远端内容已变化，请先同步后再重试' } }
        }
        if (currentSha === sha256(data)) return { ok: true, rev }
        mkdirSync(join(dir, 'sync', ns), { recursive: true })
        writeFileSync(abs, data)
        const add = await git(['add', '--', bundleRel], { cwd: dir, env: prepared.env })
        if (add.code !== 0) return fail('git-push-failed', redact(add.stderr))
        const commit = await git(['commit', '-m', `sync: ${ns} ${String(rev || '').slice(0, 8)}`], { cwd: dir, env: prepared.env })
        if (commit.code !== 0) return fail('git-push-failed', redact(commit.stderr || 'git commit 失败'))
        const push = await git(['push', 'origin', `HEAD:refs/heads/${branchName}`], { cwd: dir, env: prepared.env })
        if (push.code !== 0) {
          const text = String(push.stderr || '')
          if (/non-fast-forward|fetch first|!\s*\[rejected\]/i.test(text)) {
            return { ok: false, error: { code: 'remote-conflict', message: '远端分支已更新，请先同步后再重试' } }
          }
          return fail('git-push-failed', redact(text))
        }
        return { ok: true, rev }
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

// --------------------------------------------------------------------- ssh

export function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

function remoteShellPath(dir) {
  const raw = String(dir || '').trim()
  if (raw === '~') return '"$HOME"'
  if (raw.startsWith('~/')) return `"$HOME"/${shQuote(raw.slice(2))}`
  return shQuote(raw)
}

// Parse the length-prefixed frame emitted by pullScript:
//   "B <bundle-bytes>\n" + bundle + "R <rev-bytes>\n" + rev
function parseFramedRemote(raw) {
  const nl = raw.indexOf(0x0a)
  if (nl < 0) return null
  const head = raw.subarray(0, nl).toString('utf8')
  const bundleMatch = /^B (\d+)$/.exec(head)
  if (!bundleMatch) return null
  const bundleLen = Number(bundleMatch[1])
  let offset = nl + 1
  if (bundleLen > raw.length - offset) return null
  const bundle = raw.subarray(offset, offset + bundleLen)
  offset += bundleLen
  const revNl = raw.indexOf(0x0a, offset)
  if (revNl < 0) return null
  const revHead = raw.subarray(offset, revNl).toString('utf8')
  const revMatch = /^R (\d+)$/.exec(revHead)
  if (!revMatch) return null
  const revLen = Number(revMatch[1])
  offset = revNl + 1
  if (revLen > raw.length - offset) return null
  const rev = raw.subarray(offset, offset + revLen).toString('utf8').trim() || null
  return { bundle, expected: rev }
}

/**
 * Generic SSH file channel: no git on the remote host; only ssh + POSIX sh.
 * Files live in <remoteDir>/sync/<namespace>/{bundle.dshsync.gz,current.rev}.
 */
export function createSshTransport({ runner, namespace, target, remoteDir = '~/.dsh-sync', identityFile = '', port = 22 }) {
  const ns = assertNamespace(namespace)
  const base = remoteShellPath(remoteDir)
  const dir = `${base}/'sync'/${shQuote(ns)}`
  const bundlePath = `${dir}/'bundle.dshsync.gz'`
  const revPath = `${dir}/'current.rev'`

  function buildArgs(script) {
    const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes']
    const portNum = Number(port)
    if (Number.isInteger(portNum) && portNum > 0 && portNum !== 22) args.push('-p', String(portNum))
    if (identityFile) args.push('-i', identityFile, '-o', 'IdentitiesOnly=yes')
    args.push(String(target), script)
    return args
  }

  async function exec(script, opts = {}) {
    if (!target || !/^[^-\s][^\s]*$/.test(target)) return { code: 255, stdout: '', stderr: '未配置 SSH 目标（user@host 或 ~/.ssh/config 别名）' }
    return runner.run('ssh', buildArgs(script), opts)
  }

  // One SSH round-trip returns a length-prefixed pair, so a concurrent push
  // cannot mix an old bundle with a new rev (or vice versa).
  const pullScript = `if [ -f ${bundlePath} ]; then n=$(wc -c < ${bundlePath} | tr -d ' '); printf 'B %s\\n' "$n"; cat ${bundlePath}; if [ -f ${revPath} ]; then m=$(wc -c < ${revPath} | tr -d ' '); else m=0; fi; printf 'R %s\\n' "$m"; if [ "$m" -gt 0 ]; then cat ${revPath}; fi; fi`

  return {
    async probe() {
      const res = await exec(`mkdir -p ${dir} && [ -w ${dir} ] && printf dsh-sync-ok`)
      if (res.code === 0 && String(res.stdout).includes('dsh-sync-ok')) return { ok: true }
      return fail('ssh-unreachable', redact(res.stderr || 'SSH 连接或目录权限检查失败'))
    },

    async pull() {
      const res = await exec(pullScript, { buffer: true })
      if (res.code !== 0) return fail('ssh-pull-failed', redact(res.stderr || 'SSH 读取失败'))
      const raw = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout)
      if (raw.length === 0) return { ok: true, bundle: null, expected: null }
      const parsed = parseFramedRemote(raw)
      if (!parsed) return fail('ssh-pull-failed', 'SSH 远端响应格式无效')
      return { ok: true, bundle: parsed.bundle, expected: parsed.expected }
    },

    async push(bytes, { rev, expected } = {}) {
      const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
      const expectedRev = expected == null ? '' : String(expected)
      const revText = String(rev || '')
      if (!/^[A-Za-z0-9._-]*$/.test(expectedRev) || !/^[A-Za-z0-9._-]+$/.test(revText)) {
        return fail('invalid-rev', '版本标识不合法')
      }
      const expectedCheck = expectedRev === ''
        ? `if [ -f ${bundlePath} ] || [ -n "$cur" ]; then exit 73; fi`
        : `if [ "$cur" != ${shQuote(expectedRev)} ] || [ ! -f ${bundlePath} ]; then exit 73; fi`
      const script = [
        `set -e; mkdir -p ${dir}`,
        `i=0; while ! mkdir ${dir}/'.lock' 2>/dev/null; do i=$((i+1)); [ "$i" -ge 20 ] && exit 75; sleep 0.25; done`,
        `trap 'rmdir ${dir}/'.lock' 2>/dev/null || true' EXIT`,
        `cur=''; [ -f ${revPath} ] && cur=$(cat ${revPath})`,
        expectedCheck,
        `cat > ${dir}/'bundle.tmp.$$'`,
        `mv -f ${dir}/'bundle.tmp.$$' ${bundlePath}`,
        `printf '%s' ${shQuote(revText)} > ${revPath}`,
      ].join('\n')
      const res = await exec(script, { input: data })
      if (res.code === 73) return { ok: false, error: { code: 'remote-conflict', message: '远端内容已变化，请先同步后再重试' } }
      if (res.code === 75) return { ok: false, error: { code: 'ssh-busy', message: '远端同步锁正被占用，请稍后再试' } }
      if (res.code !== 0) return fail('ssh-push-failed', redact(res.stderr || 'SSH 写入失败'))
      return { ok: true, rev }
    },
  }
}

// --------------------------------------------------------------------- LAN

const LAN_PATH_HELLO = '/dsh-sync/v1/hello'
const LAN_PATH_OP = '/dsh-sync/v1/op'
// A synced bundle is at most MAX_TOTAL_BYTES raw; it is encrypted and encoded
// twice on the LAN wire (sealed payload + envelope). Leave slack for headers.
export const LAN_HTTP_BODY_LIMIT = 160 * 1024 * 1024
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const LAN_CODE_TTL_MS = 10 * 60 * 1000
export const LAN_CODE_LOCK_MS = 10 * 60 * 1000
export const LAN_MAX_CODE_FAILURES = 5
export const LAN_MAX_PEERS = 256

export function normalizePairingCode(code) {
  return String(code ?? '').replace(/[\s-]/g, '').toUpperCase()
}

export function isValidPairingCode(code) {
  const normalized = normalizePairingCode(code)
  return /^[A-Z0-9]{8}$/.test(normalized)
}

export function generatePairingCode() {
  const bytes = randomBytes(8)
  let out = ''
  for (let i = 0; i < 8; i += 1) out += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length]
  return `${out.slice(0, 4)}-${out.slice(4, 8)}`
}

function publicKeyFromBase64(value) {
  return createPublicKey({ key: Buffer.from(String(value), 'base64'), type: 'spki', format: 'der' })
}

/** Generate a long-term X25519 identity for a LAN client. */
export function generateLanIdentity() {
  const kp = generateKeyPairSync('x25519')
  return {
    clientPub: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    clientPrivateKey: kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  }
}

function privateKeyFromBase64(value) {
  return createPrivateKey({ key: Buffer.from(String(value), 'base64'), type: 'pkcs8', format: 'der' })
}

function deriveLanKey(privateKey, peerPubBase64, code) {
  const peerPub = publicKeyFromBase64(peerPubBase64)
  const shared = diffieHellman({ privateKey, publicKey: peerPub })
  // A low-entropy 8-character code must not be offline-verifiable with a cheap KDF.
  return scryptSync(Buffer.from(normalizePairingCode(code), 'utf8'), shared, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })
}

function derivePairedKey(privateKey, peerPubBase64, clientNonce, hostNonce) {
  const peerPub = publicKeyFromBase64(peerPubBase64)
  const shared = diffieHellman({ privateKey, publicKey: peerPub })
  const salt = Buffer.from(sha256(`${clientNonce}:${hostNonce}`), 'hex')
  return Buffer.from(hkdfSync('sha256', shared, salt, Buffer.from('dsh-sync/1:lan-paired'), 32))
}

function hostProofFor(key, clientPub, clientNonce, hostPub, hostNonce) {
  return createHmac('sha256', key).update(`host:${clientNonce}:${hostNonce}:${clientPub}:${hostPub}`).digest('base64')
}

function lanSeal(key, plaintext, aad) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(String(aad)))
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') }
}

function lanOpen(key, sealed, aad) {
  if (!sealed || typeof sealed !== 'object' || sealed.v !== 1) throw new SyncError('lan-bad-envelope', '无效的局域网消息')
  const iv = Buffer.from(String(sealed.iv), 'base64')
  const tag = Buffer.from(String(sealed.tag), 'base64')
  const data = Buffer.from(String(sealed.data), 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(String(aad)))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

function lanPeerBase(peer) {
  if (typeof peer === 'string') {
    const trimmed = peer.trim().replace(/\/+$/, '')
    if (!/^http:\/\//i.test(trimmed)) throw new SyncError('invalid-peer', '对端地址须为 http://host:port')
    const url = new URL(trimmed)
    if (!url.hostname || !url.port) throw new SyncError('invalid-peer', '对端地址缺少主机或端口')
    return `http://${url.hostname}:${url.port}`
  }
  const host = String(peer?.host ?? '').trim()
  const port = Number(peer?.port)
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SyncError('invalid-peer', '对端地址无效（需要 host 与 1-65535 端口）')
  }
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
}

async function postLanJson(url, payload, timeoutMs = 15000) {
  let response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new SyncError('lan-unreachable', `无法连接局域网对端：${error?.message ?? error}`)
  }
  let data = null
  try { data = await response.json() } catch { /* handled below */ }
  return { status: response.status, data }
}

async function sealedLanCall(base, key, op, envelope, payload, timeoutMs) {
  const sealed = lanSeal(key, Buffer.from(JSON.stringify(payload), 'utf8'), op)
  const res = await postLanJson(`${base}${LAN_PATH_OP}`, { v: 1, ...envelope, op, sealed }, timeoutMs)
  if (res.status !== 200 || !res.data || res.data.ok !== true || !res.data.sealed) {
    const code = res.data?.error?.code
    if (typeof code === 'string' && code) throw new SyncError(code, res.data.error.message ?? `局域网加密请求被拒绝（HTTP ${res.status}）`)
    throw new SyncError('lan-auth-failed', `局域网加密请求被拒绝（HTTP ${res.status}）`)
  }
  let plain
  try { plain = lanOpen(key, res.data.sealed, `${op}:resp`) } catch { throw new SyncError('lan-bad-response', '对端响应校验失败') }
  try { return JSON.parse(plain.toString('utf8')) } catch { throw new SyncError('lan-bad-response', '对端响应不是合法 JSON') }
}

function helloFailure(hello) {
  const code = hello.data?.error?.code
  const message = hello.data?.error?.message
  if (typeof code === 'string' && code) return new SyncError(code, message ?? `局域网握手失败（HTTP ${hello.status}）`)
  return new SyncError('lan-handshake-failed', `局域网握手失败（HTTP ${hello.status}）`)
}

/**
 * Pair over LAN with a one-time code and run an authenticated, encrypted request.
 * When `pair` is true the encrypted payload also registers the caller's
 * long-term X25519 public key and device id on the host.
 */
export async function lanRequest(peer, code, op, payload, { timeoutMs = 15000, pair = false, clientKeyPub = null, deviceId = null } = {}) {
  if (!isValidPairingCode(code)) throw new SyncError('invalid-pairing-code', '配对码格式无效（应为 XXXX-XXXX 共 8 位字符）')
  const base = lanPeerBase(peer)
  const kp = generateKeyPairSync('x25519')
  const clientPub = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const clientNonce = randomBytes(16).toString('base64')
  const hello = await postLanJson(`${base}${LAN_PATH_HELLO}`, { v: 1, mode: 'code', clientPub, clientNonce }, timeoutMs)
  if (hello.status !== 200 || !hello.data || hello.data.v !== 1 || typeof hello.data.hostPub !== 'string') throw helloFailure(hello)
  const hostPub = hello.data.hostPub
  const hostNonce = String(hello.data.hostNonce ?? '')
  let key
  try { key = deriveLanKey(kp.privateKey, hostPub, code) } catch { throw new SyncError('lan-handshake-failed', '对端公钥无效') }
  const expectedProof = hostProofFor(key, clientPub, clientNonce, hostPub, hostNonce)
  const gotProof = Buffer.from(String(hello.data.hostProof ?? ''), 'base64')
  const wantProof = Buffer.from(expectedProof, 'base64')
  if (gotProof.length !== wantProof.length || !timingSafeEqual(gotProof, wantProof)) {
    throw new SyncError('bad-pairing-code', '配对码错误或对端不是预期设备')
  }
  const bodyPayload = { ...payload }
  if (pair) Object.assign(bodyPayload, { pair: true, clientKeyPub, deviceId })
  return sealedLanCall(base, key, op, { mode: 'code', clientPub, clientNonce, hostPub, hostNonce }, bodyPayload, timeoutMs)
}

/**
 * Passwordless request to a host that has already registered this client's
 * long-term X25519 public key and device id.
 */
export async function lanPairedRequest(peer, pairing, op, payload, { timeoutMs = 15000, deviceId = null } = {}) {
  if (!pairing || typeof pairing.clientPub !== 'string' || typeof pairing.clientPrivateKey !== 'string') {
    throw new SyncError('lan-not-paired', '缺少局域网配对身份，请重新配对')
  }
  const base = lanPeerBase(peer)
  let privateKey
  try { privateKey = privateKeyFromBase64(pairing.clientPrivateKey) } catch { throw new SyncError('lan-not-paired', '局域网配对身份无效，请重新配对') }
  const clientPub = pairing.clientPub
  const clientNonce = randomBytes(16).toString('base64')
  const hello = await postLanJson(`${base}${LAN_PATH_HELLO}`, { v: 1, mode: 'paired', clientPub, clientNonce, deviceId }, timeoutMs)
  if (hello.status !== 200 || !hello.data || hello.data.v !== 1 || typeof hello.data.hostPub !== 'string') throw helloFailure(hello)
  const hostPub = hello.data.hostPub
  const hostNonce = String(hello.data.hostNonce ?? '')
  let key
  try { key = derivePairedKey(privateKey, hostPub, clientNonce, hostNonce) } catch { throw new SyncError('lan-handshake-failed', '对端公钥无效') }
  const wantProof = Buffer.from(hostProofFor(key, clientPub, clientNonce, hostPub, hostNonce), 'base64')
  const gotProof = Buffer.from(String(hello.data.hostProof ?? ''), 'base64')
  if (gotProof.length !== wantProof.length || !timingSafeEqual(gotProof, wantProof)) {
    throw new SyncError('lan-handshake-failed', '对端身份校验失败')
  }
  return sealedLanCall(base, key, op, { mode: 'paired', clientPub, clientNonce, deviceId, hostPub, hostNonce }, payload, timeoutMs)
}

/** Client transport toward a paired LAN host. */
export function createLanClientTransport({ namespace, peer, code, getCode = null, pairing = null, pair = false, clientKeyPub = null, deviceId = null }) {
  const ns = assertNamespace(namespace)
  async function call(op, payload) {
    try {
      let result
      if (pairing) {
        result = await lanPairedRequest(peer, pairing, op, { namespace: ns, ...payload }, { deviceId })
      } else {
        const currentCode = getCode ? await getCode() : code
        const codeText = currentCode && typeof currentCode === 'object' ? currentCode.code : currentCode
        result = await lanRequest(peer, codeText, op, { namespace: ns, ...payload }, { pair, clientKeyPub, deviceId })
      }
      return { result }
    } catch (error) {
      if (error instanceof SyncError) return { error: fail(error.code, error.message) }
      return { error: fail('lan-request-failed', String(error?.message ?? error)) }
    }
  }
  return {
    async probe() {
      const { result, error } = await call('probe', {})
      if (error) return error
      return result?.ok ? { ok: true } : fail(result?.error?.code ?? 'lan-probe-failed', result?.error?.message ?? '对端探测失败')
    },
    async pull() {
      const { result, error } = await call('pull', {})
      if (error) return error
      if (!result?.ok) return fail(result?.error?.code ?? 'lan-pull-failed', result?.error?.message ?? '对端应拉取失败')
      return {
        ok: true,
        bundle: result.bytes ? Buffer.from(result.bytes, 'base64') : null,
        expected: result.rev ?? null,
      }
    },
    async push(bytes, { rev, expected } = {}) {
      const { result, error } = await call('push', { rev, expectedRev: expected ?? null, bytes: Buffer.from(bytes).toString('base64') })
      if (error) return error
      if (result?.ok) return { ok: true, rev: result.rev ?? rev }
      if (result?.error?.code === 'remote-conflict') return { ok: false, error: { code: 'remote-conflict', message: '对端内容已变化，请先同步后再重试' } }
      return fail(result?.error?.code ?? 'lan-push-failed', result?.error?.message ?? '对端写入失败')
    },
  }
}

function broadcastTargets() {
  const out = new Set(['255.255.255.255'])
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const info of list ?? []) {
        if (info.family !== 'IPv4' || info.internal || !info.address || !info.netmask) continue
        const ip = info.address.split('.').reduce((acc, part, index) => acc + (Number(part) << (24 - index * 8)), 0) >>> 0
        const mask = info.netmask.split('.').reduce((acc, part, index) => acc + (Number(part) << (24 - index * 8)), 0) >>> 0
        const broadcast = (ip | (~mask >>> 0)) >>> 0
        out.add([(broadcast >>> 24) & 255, (broadcast >>> 16) & 255, (broadcast >>> 8) & 255, broadcast & 255].join('.'))
      }
    }
  } catch { /* best effort */ }
  return [...out]
}

async function listenHttp(server, startPort, tries = 20) {
  for (let port = Number(startPort); port < Number(startPort) + tries; port += 1) {
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => { server.off('listening', onListening); reject(error) }
        const onListening = () => { server.off('error', onError); resolve() }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, '0.0.0.0')
      })
      return server.address().port
    } catch (error) {
      if (error?.code !== 'EADDRINUSE') throw error
    }
  }
  throw new SyncError('no-port', `无法在 ${startPort} 起 ${tries} 个端口内监听局域网同步服务`)
}

/**
 * LAN host: UDP discovery + HTTP server that stores one encrypted bundle per
 * namespace, protected by an X25519/HKDF pairing handshake (one-time pending
 * keys, AES-256-GCM transport).
 */
export function createLanTransport({
  namespace, deviceId, name = 'DSH', stateDir, httpPort = 53821, discoveryPort = 53822,
  announceMs = 5000, broadcastAddr = null, getCode = () => null, logger = null, onConsumeCode = null,
  codeLockMs = LAN_CODE_LOCK_MS,
}) {
  const ns = assertNamespace(namespace)
  const device = String(deviceId || 'unknown')
  const bundlePath = join(stateDir, 'lan', 'bundles', `${ns}.dshsync.gz`)
  const revPath = join(stateDir, 'lan', 'revs', `${ns}.rev`)
  const peersPath = join(stateDir, 'lan', 'paired-peers.json')
  const hostKeyPath = join(stateDir, 'lan', 'host-key.json')
  const pairStatePath = join(stateDir, 'lan', 'pair-state.json')
  const pending = new Map()
  let server = null
  let socket = null
  let announceTimer = null
  let actualHttpPort = null
  let actualDiscoveryPort = null
  let hostKey = null
  const peers = new Map()
  const ipFailures = new Map()

  mkdirSync(join(stateDir, 'lan', 'bundles'), { recursive: true })
  mkdirSync(join(stateDir, 'lan', 'revs'), { recursive: true })

  function readPrivateJson(file) {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'))
      return value && typeof value === 'object' ? value : null
    } catch { return null }
  }

  function writePrivateJson(file, value) {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  }

  function getHostKey() {
    if (hostKey) return hostKey
    const saved = readPrivateJson(hostKeyPath)
    if (saved && typeof saved.publicKey === 'string' && typeof saved.privateKey === 'string') {
      try {
        hostKey = { publicKey: saved.publicKey, privateKey: privateKeyFromBase64(saved.privateKey) }
        return hostKey
      } catch { /* regenerate */ }
    }
    const identity = generateLanIdentity()
    writePrivateJson(hostKeyPath, { publicKey: identity.clientPub, privateKey: identity.clientPrivateKey })
    hostKey = { publicKey: identity.clientPub, privateKey: privateKeyFromBase64(identity.clientPrivateKey) }
    return hostKey
  }

  function readPairedPeers() {
    const raw = readPrivateJson(peersPath)
    return raw && typeof raw === 'object' ? raw : {}
  }

  function findPairedPeer(peerDeviceId, clientPub) {
    if (typeof peerDeviceId !== 'string' || !peerDeviceId) return null
    const peer = readPairedPeers()[peerDeviceId]
    if (!peer || typeof peer !== 'object' || peer.clientPub !== clientPub) return null
    return peer
  }

  function rememberPairedPeer(peerDeviceId, clientPub) {
    if (typeof peerDeviceId !== 'string' || !peerDeviceId || peerDeviceId.length > 128) throw new SyncError('bad-pairing', '对端设备标识无效')
    try { publicKeyFromBase64(clientPub) } catch { throw new SyncError('bad-pairing', '对端公钥无效') }
    const all = readPairedPeers()
    all[peerDeviceId] = { clientPub, fingerprint: sha256(Buffer.from(String(clientPub), 'utf8')).slice(0, 16), pairedAt: Date.now() }
    writePrivateJson(peersPath, all)
  }

  function readPairState() {
    const raw = readPrivateJson(pairStatePath)
    if (!raw) return null
    return {
      code: String(raw.code ?? ''),
      issuedAt: Number(raw.issuedAt) || 0,
      failures: Number(raw.failures) || 0,
      used: raw.used === true,
      lockedUntil: Number(raw.lockedUntil) || 0,
    }
  }

  async function resolveCodeState() {
    let raw
    try { raw = await getCode() } catch { raw = null }
    if (!raw) return null
    const info = typeof raw === 'object' ? raw : { code: raw }
    const codeText = normalizePairingCode(String(info.code ?? ''))
    if (!isValidPairingCode(codeText)) return null
    const now = Date.now()
    let state = readPairState()
    const providedIssuedAt = Number(info.issuedAt)
    const issuedAt = Number.isFinite(providedIssuedAt) && providedIssuedAt > 0
      ? providedIssuedAt
      : (state && state.code === codeText ? state.issuedAt : now)
    if (!state || state.code !== codeText || state.issuedAt !== issuedAt) {
      state = { code: codeText, issuedAt, failures: 0, used: false, lockedUntil: 0 }
      writePrivateJson(pairStatePath, state)
    }
    if (state.lockedUntil && now >= state.lockedUntil) {
      state.lockedUntil = 0
      state.failures = 0
      writePrivateJson(pairStatePath, state)
    }
    return state
  }

  // Lockout is tracked per source address, not globally: an unauthenticated
  // peer flooding bad envelopes must not lock out legitimate pairing clients.
  function ipIsLocked(ip, now) {
    const item = ipFailures.get(ip)
    if (!item) return false
    if (item.lockedUntil && now >= item.lockedUntil) { ipFailures.delete(ip); return false }
    return Boolean(item.lockedUntil && now < item.lockedUntil)
  }

  function registerIpFailure(ip, now) {
    const item = ipFailures.get(ip) ?? { failures: 0, lockedUntil: 0 }
    if (item.lockedUntil && now >= item.lockedUntil) { item.failures = 0; item.lockedUntil = 0 }
    if (item.lockedUntil && now < item.lockedUntil) return
    item.failures += 1
    if (item.failures >= LAN_MAX_CODE_FAILURES) {
      item.lockedUntil = now + Math.max(1, Number(codeLockMs) || LAN_CODE_LOCK_MS)
      item.failures = 0
    }
    ipFailures.set(ip, item)
    if (ipFailures.size > 256) {
      for (const [key, value] of ipFailures) if (!value.lockedUntil || now >= value.lockedUntil) ipFailures.delete(key)
    }
  }

  function readRemote() {
    if (!existsSync(bundlePath)) return { bytes: null, rev: null }
    const bytes = readFileSync(bundlePath)
    const rev = existsSync(revPath) ? readFileSync(revPath, 'utf8').trim() || null : null
    return { bytes, rev }
  }

  function writeRemote(bytes, rev) {
    const tmp = `${bundlePath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, bytes)
    renameSync(tmp, bundlePath)
    const revTmp = `${revPath}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(revTmp, String(rev ?? ''))
    renameSync(revTmp, revPath)
  }

  async function handleOp(request) {
    if (!request || typeof request !== 'object') return undefined
    if (request.namespace !== ns) return { ok: false, error: { code: 'namespace-mismatch', message: '对端分区与本地不一致' } }
    if (request.op === 'pull') {
      const current = readRemote()
      return { ok: true, bytes: current.bytes ? current.bytes.toString('base64') : null, rev: current.rev }
    }
    if (request.op === 'probe') {
      return { ok: true, rev: readRemote().rev }
    }
    if (request.op === 'push') {
      const data = Buffer.from(String(request.bytes ?? ''), 'base64')
      if (data.length === 0 || data.length > MAX_TOTAL_BYTES * 1.5) return { ok: false, error: { code: 'invalid-bundle', message: '同步包大小非法' } }
      const current = readRemote()
      if ((request.expectedRev ?? null) !== (current.rev ?? null)) {
        return { ok: false, error: { code: 'remote-conflict', message: '对端内容已变化，请先同步后再重试' } }
      }
      if (!/^[A-Za-z0-9._-]+$/.test(String(request.rev ?? ''))) {
        return { ok: false, error: { code: 'invalid-rev', message: '版本标识非法' } }
      }
      writeRemote(data, request.rev)
      return { ok: true, rev: request.rev }
    }
    return { ok: false, error: { code: 'unknown-op', message: '不支持的操作' } }
  }

  async function handleHttp(req, res) {
    const remoteAddr = String(req.socket?.remoteAddress ?? 'unknown')
    const send = (status, object) => {
      const body = Buffer.from(JSON.stringify(object), 'utf8')
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' })
      res.end(body)
    }
    try {
      if (req.method !== 'POST' || (req.url !== LAN_PATH_HELLO && req.url !== LAN_PATH_OP)) {
        send(404, { ok: false, error: { code: 'not-found' } })
        return
      }
      const chunks = []
      let total = 0
      for await (const chunk of req) {
        total += chunk.length
        if (total > LAN_HTTP_BODY_LIMIT) { send(413, { ok: false, error: { code: 'too-large' } }); return }
        chunks.push(chunk)
      }
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { send(400, { ok: false, error: { code: 'bad-json' } }); return }

      if (body === null || typeof body !== 'object') { send(400, { ok: false, error: { code: 'bad-json' } }); return }
      const now = Date.now()

      if (req.url === LAN_PATH_HELLO) {
        if (typeof body.clientPub !== 'string' || typeof body.clientNonce !== 'string' || body.clientPub.length > 512 || body.clientNonce.length > 256) {
          send(400, { ok: false, error: { code: 'bad-hello' } }); return
        }
        const mode = body.mode === 'paired' ? 'paired' : 'code'
        const hostNonce = randomBytes(16).toString('base64')
        let hostPub
        let key
        let entry
        if (mode === 'paired') {
          const peerId = typeof body.deviceId === 'string' ? body.deviceId : ''
          if (!findPairedPeer(peerId, body.clientPub)) {
            send(403, { ok: false, error: { code: 'not-paired', message: '对端未与本机配对，或公钥已变化，请重新配对' } }); return
          }
          const host = getHostKey()
          hostPub = host.publicKey
          try { key = derivePairedKey(host.privateKey, body.clientPub, body.clientNonce, hostNonce) } catch { send(400, { ok: false, error: { code: 'bad-key' } }); return }
          entry = { mode, key, clientPub: body.clientPub, clientNonce: body.clientNonce, hostPub, hostNonce, deviceId: peerId, createdAt: now, ip: remoteAddr }
        } else {
          const state = await resolveCodeState()
          if (!state) { send(409, { ok: false, error: { code: 'pairing-code-not-set', message: '尚未生成配对码' } }); return }
          if (state.used) { send(409, { ok: false, error: { code: 'pairing-code-used', message: '配对码已使用，请重新生成' } }); return }
          if (now - state.issuedAt > LAN_CODE_TTL_MS) { send(410, { ok: false, error: { code: 'pairing-code-expired', message: '配对码已过期（10 分钟有效），请重新生成' } }); return }
          if (ipIsLocked(remoteAddr, now)) { send(429, { ok: false, error: { code: 'pairing-locked', message: '该来源配对失败次数达到上限，已暂时锁定，请稍后重试' } }); return }
          const host = generateKeyPairSync('x25519')
          hostPub = host.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
          try { key = deriveLanKey(host.privateKey, body.clientPub, state.code) } catch { send(400, { ok: false, error: { code: 'bad-key' } }); return }
          entry = { mode, key, clientPub: body.clientPub, clientNonce: body.clientNonce, hostPub, hostNonce, createdAt: now, code: state.code, issuedAt: state.issuedAt, ip: remoteAddr }
        }
        const proof = hostProofFor(key, body.clientPub, body.clientNonce, hostPub, hostNonce)
        for (const [id, item] of pending) if (now - item.createdAt > 120000) pending.delete(id)
        let sameIpPending = 0
        for (const item of pending.values()) if (item.ip === remoteAddr) sameIpPending += 1
        if (sameIpPending >= 16 || pending.size >= 128) {
          send(429, { ok: false, error: { code: 'lan-busy', message: '握手请求过多，请稍后再试' } }); return
        }
        pending.set(hostNonce, entry)
        send(200, { v: 1, mode, hostPub, hostNonce, hostProof: proof })
        return
      }

      const entry = pending.get(String(body.hostNonce ?? ''))
      const bodyMode = body.mode === 'paired' ? 'paired' : 'code'
      if (!entry || entry.mode !== bodyMode || body.clientPub !== entry.clientPub || body.clientNonce !== entry.clientNonce || body.hostPub !== entry.hostPub
        || (entry.mode === 'paired' && body.deviceId !== entry.deviceId)) {
        send(403, { ok: false, error: { code: 'unauthorized' } }); return
      }
      if (entry.mode === 'code') {
        const state = await resolveCodeState()
        if (!state) { pending.delete(String(body.hostNonce)); send(409, { ok: false, error: { code: 'pairing-code-not-set', message: '尚未生成配对码' } }); return }
        if (state.used || state.code !== entry.code || state.issuedAt !== entry.issuedAt) {
          pending.delete(String(body.hostNonce)); send(409, { ok: false, error: { code: 'pairing-code-used', message: '配对码已使用或已轮换，请重新生成' } }); return
        }
        if (now - state.issuedAt > LAN_CODE_TTL_MS) { pending.delete(String(body.hostNonce)); send(410, { ok: false, error: { code: 'pairing-code-expired', message: '配对码已过期（10 分钟有效），请重新生成' } }); return }
        if (ipIsLocked(remoteAddr, now)) { pending.delete(String(body.hostNonce)); send(429, { ok: false, error: { code: 'pairing-locked', message: '该来源配对失败次数达到上限，已暂时锁定，请稍后重试' } }); return }
      }
      pending.delete(String(body.hostNonce))
      let request
      try {
        request = JSON.parse(lanOpen(entry.key, body.sealed, String(body.op)).toString('utf8'))
      } catch {
        if (entry.mode === 'code') registerIpFailure(remoteAddr, now)
        send(403, { ok: false, error: { code: 'unauthorized' } }); return
      }
      if (entry.mode === 'code') ipFailures.delete(remoteAddr)
      if (request?.namespace !== ns) { send(200, { ok: true, sealed: lanSeal(entry.key, Buffer.from(JSON.stringify({ ok: false, error: { code: 'namespace-mismatch' } })), `${body.op}:resp`) }); return }
      if (entry.mode === 'code' && request?.pair === true) {
        try { rememberPairedPeer(request.deviceId, request.clientKeyPub) } catch (error) {
          send(400, { ok: false, error: { code: error?.code ?? 'bad-pairing', message: error?.message ?? '配对信息无效' } }); return
        }
        const current = readPairState()
        if (current && current.code === entry.code && current.issuedAt === entry.issuedAt) {
          current.used = true
          current.failures = 0
          current.lockedUntil = 0
          writePrivateJson(pairStatePath, current)
        }
        try { await onConsumeCode?.(entry.code) } catch (error) { logger?.warning?.(`dsh-sync lan consume code: ${error?.message ?? error}`) }
      }
      const result = await handleOp({ ...request, op: String(body.op) })
      send(200, { ok: true, sealed: lanSeal(entry.key, Buffer.from(JSON.stringify(result)), `${body.op}:resp`) })
    } catch (error) {
      logger?.warning?.(`dsh-sync lan http: ${error?.message ?? error}`)
      try { send(500, { ok: false, error: { code: 'internal' } }) } catch { /* already sent */ }
    }
  }

  function announcePayload(query) {
    const message = { t: 'dsh-sync', v: 1, ns, deviceId: device, name: String(name || 'DSH').slice(0, 48), port: actualHttpPort }
    if (query) message.query = true
    return message
  }

  function sendUdp(message, port, address) {
    if (!socket || actualDiscoveryPort == null) return
    const data = Buffer.from(JSON.stringify(message), 'utf8')
    try { socket.send(data, 0, data.length, port, address, () => {}) } catch { /* best effort */ }
  }

  function announce() {
    if (actualHttpPort == null || actualDiscoveryPort == null) return
    const targets = broadcastAddr ? [broadcastAddr] : broadcastTargets()
    for (const target of targets) sendUdp(announcePayload(false), actualDiscoveryPort, target)
  }

  function onDatagram(data, rinfo) {
    let msg
    try { msg = JSON.parse(data.toString('utf8')) } catch { return }
    if (!msg || msg.t !== 'dsh-sync' || msg.v !== 1) return
    if (msg.ns !== ns || typeof msg.deviceId !== 'string' || !msg.deviceId || msg.deviceId.length > 128 || msg.deviceId === device) return
    if (msg.query === true) {
      if (msg.port && typeof msg.port === 'number') sendUdp(announcePayload(false), rinfo.port, rinfo.address)
      return
    }
    const port = Number(msg.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return
    if (!peers.has(msg.deviceId) && peers.size >= LAN_MAX_PEERS) {
      let oldestId = null
      let oldestAt = Infinity
      for (const [id, peer] of peers) {
        if (peer.lastSeen < oldestAt) { oldestAt = peer.lastSeen; oldestId = id }
      }
      if (oldestId !== null) peers.delete(oldestId)
    }
    peers.set(msg.deviceId, {
      deviceId: msg.deviceId,
      name: typeof msg.name === 'string' ? msg.name.slice(0, 48) : 'DSH',
      host: rinfo.address,
      port,
      lastSeen: Date.now(),
    })
  }

  async function bindUdp(startPort, tries = 10) {
    for (let port = Number(startPort); port < Number(startPort) + tries; port += 1) {
      const candidate = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      candidate.on('message', onDatagram)
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => { candidate.off('listening', onListening); reject(error) }
          const onListening = () => { candidate.off('error', onError); resolve() }
          candidate.once('error', onError)
          candidate.once('listening', onListening)
          candidate.bind(port)
        })
        candidate.on('error', (error) => logger?.warning?.(`dsh-sync lan udp: ${error?.message ?? error}`))
        return { socket: candidate, port: candidate.address().port }
      } catch (error) {
        try { candidate.close() } catch { /* ignore */ }
        if (error?.code !== 'EADDRINUSE') throw error
      }
    }
    throw new SyncError('no-port', `无法绑定 UDP 发现端口（${startPort} 起 ${tries} 个）`)
  }

  return {
    get httpPort() { return actualHttpPort },
    get discoveryPort() { return actualDiscoveryPort },
    get peerId() { return device },

    async start() {
      if (server) return { httpPort: actualHttpPort, discoveryPort: actualDiscoveryPort }
      const candidate = createServer((req, res) => { handleHttp(req, res).catch(() => {}) })
      candidate.on('clientError', (error, socket2) => { try { socket2.destroy() } catch { /* ignore */ } })
      try {
        actualHttpPort = await listenHttp(candidate, httpPort)
      } catch (error) {
        // Leave the transport stopped so a later start() can retry a free port.
        try { candidate.close() } catch { /* ignore */ }
        actualHttpPort = null
        throw error
      }
      server = candidate
      try {
        const udp = await bindUdp(discoveryPort)
        socket = udp.socket
        actualDiscoveryPort = udp.port
        socket.setBroadcast(true)
        announce()
        sendUdp(announcePayload(true), actualDiscoveryPort, broadcastAddr || '255.255.255.255')
        announceTimer = setInterval(announce, Math.max(500, Number(announceMs) || 5000))
        announceTimer.unref?.()
      } catch (error) {
        logger?.warning?.(`dsh-sync lan discovery disabled: ${error?.message ?? error}`)
        actualDiscoveryPort = null
      }
      return { httpPort: actualHttpPort, discoveryPort: actualDiscoveryPort }
    },

    async stop() {
      if (announceTimer) { clearInterval(announceTimer); announceTimer = null }
      if (socket) { try { socket.close() } catch { /* ignore */ } socket = null }
      if (server) {
        await new Promise((resolve) => { try { server.close(() => resolve()); setTimeout(resolve, 500).unref?.() } catch { resolve() } })
        server = null
      }
      pending.clear()
      peers.clear()
      actualHttpPort = null
      actualDiscoveryPort = null
    },

    listPeers(maxAgeMs = 30000) {
      const now = Date.now()
      for (const [id, peer] of peers) if (now - peer.lastSeen > maxAgeMs) peers.delete(id)
      return [...peers.values()].sort((a, b) => a.name.localeCompare(b.name))
    },

    /** Server-side remote store access, used by the engine when this device is the LAN source. */
    readLocalRemote() { return readRemote() },
    writeLocalRemote(bytes, rev) { writeRemote(bytes, rev) },
  }
}

export function localLanPeer(server, host = '127.0.0.1') {
  return { host, port: server.httpPort }
}

/**
 * Client-side LAN discovery: send a query datagram and collect host announces
 * for the same namespace. Works without enabling the Host-side lanEnabled and
 * without listening on a fixed UDP port.
 */
export async function discoverLanPeers({
  namespace, discoveryPort, deviceId = 'dsh-sync-discover', name = 'DSH',
  timeoutMs = 1200, targets = null,
}) {
  const ns = assertNamespace(namespace)
  const port = Number(discoveryPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return []
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    const found = new Map()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { sock.close() } catch { /* already closed */ }
      resolve([...found.values()].sort((a, b) => a.name.localeCompare(b.name)))
    }
    const timer = setTimeout(finish, Math.max(100, Number(timeoutMs) || 1200))
    timer.unref?.()
    sock.on('error', finish)
    sock.on('message', (data, rinfo) => {
      let msg
      try { msg = JSON.parse(data.toString('utf8')) } catch { return }
      if (!msg || msg.t !== 'dsh-sync' || msg.v !== 1 || msg.ns !== ns) return
      if (msg.query === true || typeof msg.deviceId !== 'string' || !msg.deviceId || msg.deviceId === deviceId) return
      const httpPort = Number(msg.port)
      if (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535) return
      found.set(msg.deviceId, {
        deviceId: msg.deviceId,
        name: typeof msg.name === 'string' ? msg.name.slice(0, 48) : 'DSH',
        host: rinfo.address,
        port: httpPort,
        lastSeen: Date.now(),
      })
    })
    sock.bind(0, () => {
      try { sock.setBroadcast(true) } catch { /* best effort */ }
      const localPort = sock.address().port
      const query = JSON.stringify({
        t: 'dsh-sync', v: 1, ns, deviceId, name: String(name || 'DSH').slice(0, 48), port: localPort, query: true,
      })
      const list = Array.isArray(targets) && targets.length ? targets : ['127.0.0.1', ...broadcastTargets()]
      for (const addr of new Set(list)) {
        try { sock.send(query, 0, Buffer.byteLength(query), port, String(addr), () => {}) } catch { /* best effort */ }
      }
    })
  })
}
