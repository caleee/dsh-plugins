import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, chmodSync, rmSync, symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  ACTIONS, CONFIG_NAME, ENV_ROOT, STATE_DIR, DEFAULT_BRANCH, DEFAULT_EXT_DIR,
  parseToml, renderTable, displayWidth, findProjectRoot, resolveRoot, loadConfig, nestedRepos,
  extPaths, discoverRepos, extConfig, selectRepos, extGuard, findPendingNested,
  makeGit, branchOf, dirtyCount, aheadBehind, isLocked, collectExceptions, lockTree, unlockTree,
  surveyNested, commitSnapshot, syncOne, pruneOne, applyCaseGuard, runAction, main,
} from '../lib.js'

const BIN = fileURLToPath(new URL('../bin/repo-guard.js', import.meta.url))

function tmp() {
  return mkdtempSync(join(tmpdir(), 'repo-guard-test-'))
}
function sh(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr || r.stdout}`)
  return r.stdout.trim()
}
const git = (cwd, ...args) => sh('git', ['-C', cwd, ...args])
function initRepo(dir, { branch = 'main' } = {}) {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', branch)
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test User')
}
function commitFile(repo, name, content, msg = 'update') {
  writeFileSync(join(repo, name), content)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', msg)
}
function cli(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' })
}

// --------------------------------------------------------------------------- TOML & config

test('parseToml: sections, arrays, comments, quoted override keys', () => {
  const data = parseToml(`
# top comment
[nested]
repos = ["services/a", "services/b"] # trailing comment

[ext]
dir = "ext-repos"
assets = ["nacos", "db"]
default_branch = "prd"

[ext.branch]
"ext-repos/demo/example" = "dev"
`)
  assert.deepEqual(data.nested.repos, ['services/a', 'services/b'])
  assert.equal(data.ext.dir, 'ext-repos')
  assert.deepEqual(data.ext.assets, ['nacos', 'db'])
  assert.equal(data.ext.default_branch, 'prd')
  assert.equal(data.ext.branch['ext-repos/demo/example'], 'dev')
})

test('parseToml: rejects malformed lines with a line-numbered error', () => {
  assert.throws(() => parseToml('[ext]\nnot a key value line\n'), /第 2 行/)
})

test('findProjectRoot / resolveRoot precedence: rootArg → env → config → .git → cwd', () => {
  const dir = tmp()
  const project = join(dir, 'proj')
  const deep = join(project, 'a', 'b')
  mkdirSync(deep, { recursive: true })
  writeFileSync(join(project, CONFIG_NAME), '[nested]\nrepos = ["x"]\n')
  assert.equal(findProjectRoot(deep), project)
  assert.equal(resolveRoot({ cwd: deep, env: {} }), project)
  assert.equal(resolveRoot({ rootArg: join(dir, 'by-arg'), env: { [ENV_ROOT]: join(dir, 'by-env') }, cwd: deep }), join(dir, 'by-arg'))
  assert.equal(resolveRoot({ env: { [ENV_ROOT]: join(dir, 'by-env') }, cwd: deep }), join(dir, 'by-env'))
  // no config: fall back to nearest .git
  const plain = join(dir, 'plain')
  mkdirSync(join(plain, 'sub', 'deep'), { recursive: true })
  git(plain, 'init', '-q')
  assert.equal(findProjectRoot(join(plain, 'sub', 'deep')), null)
  assert.equal(resolveRoot({ cwd: join(plain, 'sub', 'deep'), env: {} }), plain)
  // neither: cwd itself
  const bare = join(dir, 'bare', 'x')
  mkdirSync(bare, { recursive: true })
  assert.equal(resolveRoot({ cwd: bare, env: {} }), resolve(bare))
})

test('extPaths: defaults, overrides and validation', () => {
  const base = tmp()
  const p = extPaths({ ext: {} }, base, 'cfg')
  assert.equal(p.root, resolve(base, DEFAULT_EXT_DIR))
  assert.equal(p.rootRel, DEFAULT_EXT_DIR)
  assert.equal(p.defaultBranch, DEFAULT_BRANCH)
  assert.deepEqual(p.assets, [])
  assert.equal(p.manifest, join(base, STATE_DIR, 'modes.json'))
  assert.equal(p.copyRoot, join(base, STATE_DIR, 'work'))
  assert.throws(() => extPaths({}, base, 'cfg'), /缺少 \[ext\] 段/)
  assert.throws(() => extPaths({ ext: { dir: '' } }, base, 'cfg'), /dir 须为非空字符串/)
  assert.throws(() => extPaths({ ext: { assets: 'nacos' } }, base, 'cfg'), /assets 须为字符串列表/)
  assert.throws(() => extPaths({ ext: { branch: { 'ext-repos/x': {} } } }, base, 'cfg'), /须为分支名字符串/)
})

test('nestedRepos validates and strips slashes; loadConfig reports missing config', () => {
  assert.deepEqual(nestedRepos({ nested: { repos: ['/services/a/', ' services/b '] } }, 'cfg'), ['services/a', 'services/b'])
  assert.throws(() => nestedRepos({}, 'cfg'), /\[nested\] repos/)
  assert.throws(() => nestedRepos({ nested: { repos: [] } }, 'cfg'), /非空字符串列表/)
  const base = tmp()
  assert.throws(() => loadConfig(base), /缺少配置/)
})

// --------------------------------------------------------------------------- external repo discovery / selection

test('discoverRepos + selectRepos: .git dir/file, nested dirs, all selectors and errors', () => {
  const base = tmp()
  const ext = join(base, 'ext-repos')
  mkdirSync(join(ext, 'demo', 'alpha'), { recursive: true })
  mkdirSync(join(ext, 'demo', 'alpha', '.git'))
  mkdirSync(join(ext, 'demo', 'beta'), { recursive: true })
  writeFileSync(join(ext, 'demo', 'beta', '.git'), 'gitdir: /nowhere\n')
  mkdirSync(join(ext, 'demo', 'alpha', 'inner', '.git'), { recursive: true })
  mkdirSync(join(ext, 'assets'), { recursive: true })
  mkdirSync(join(ext, 'dup1', 'same', '.git'), { recursive: true })
  mkdirSync(join(ext, 'dup2', 'same', '.git'), { recursive: true })
  const found = discoverRepos(ext).map((p) => p.slice(base.length + 1)).sort()
  assert.deepEqual(found, [
    'ext-repos/demo/alpha',
    'ext-repos/demo/alpha/inner',
    'ext-repos/demo/beta',
    'ext-repos/dup1/same',
    'ext-repos/dup2/same',
  ])
  const repos = [{ rel: 'ext-repos/demo/alpha' }, { rel: 'ext-repos/demo/beta' }, { rel: 'ext-repos/dup1/same' }, { rel: 'ext-repos/dup2/same' }]
  assert.equal(selectRepos(repos, [], 'ext-repos').length, 4)
  assert.deepEqual(selectRepos(repos, ['alpha'], 'ext-repos').map((r) => r.rel), ['ext-repos/demo/alpha'])
  assert.deepEqual(selectRepos(repos, ['ext-repos/demo/beta'], 'ext-repos').map((r) => r.rel), ['ext-repos/demo/beta'])
  assert.deepEqual(selectRepos(repos, ['demo/beta'], 'ext-repos').map((r) => r.rel), ['ext-repos/demo/beta'])
  assert.throws(() => selectRepos(repos, ['same'], 'ext-repos'), /命中多个仓，请改用相对路径/)
  assert.throws(() => selectRepos(repos, ['nope'], 'ext-repos'), /未找到外部仓 'nope'/)
})

test('extConfig: relative paths + per-repo branch override wins over default (flat and nested spellings)', () => {
  const base = tmp()
  mkdirSync(join(base, 'ext-repos', 'demo', 'alpha', '.git'), { recursive: true })
  mkdirSync(join(base, 'ext-repos', 'demo', 'beta', '.git'), { recursive: true })
  // Flat mapping as documented in README / SKILL / TEMPLATE.
  writeFileSync(join(base, CONFIG_NAME), `[ext]\ndir = "ext-repos"\ndefault_branch = "main"\n\n[ext.branch]\n"ext-repos/demo/alpha" = "dev"\n"ext-repos/demo/beta" = "release"\n`)
  let loaded = loadConfig(base)
  let cfg = extConfig(loaded.data, loaded.configPath, base)
  assert.equal(cfg.defaultBranch, 'main')
  let byRel = Object.fromEntries(cfg.repos.map((r) => [r.rel, r.branch]))
  assert.deepEqual(byRel, { 'ext-repos/demo/alpha': 'dev', 'ext-repos/demo/beta': 'release' })
  // The nested table spelling is accepted too, and mixes with the flat one.
  const data = parseToml(`[ext]\ndir = "ext-repos"\ndefault_branch = "main"\n[ext.branch]\n"ext-repos/demo/beta" = "release"\n[ext.branch."ext-repos/demo/alpha"]\nbranch = "dev"\n`)
  cfg = extConfig(data, 'cfg', base)
  assert.equal(cfg.defaultBranch, 'main')
  byRel = Object.fromEntries(cfg.repos.map((r) => [r.rel, r.branch]))
  assert.deepEqual(byRel, { 'ext-repos/demo/alpha': 'dev', 'ext-repos/demo/beta': 'release' })
  // Invalid entries are rejected clearly.
  assert.throws(() => extPaths({ ext: { branch: { 'ext-repos/x': {} } } }, base, 'cfg'), /须为分支名字符串/)
  assert.throws(() => extPaths({ ext: { branch: { 'ext-repos/x': '' } } }, base, 'cfg'), /须为分支名字符串/)
})

test('extGuard / findPendingNested return null without config or section', () => {
  const base = tmp()
  git(base, 'init', '-q')
  assert.equal(extGuard(base), null)
  assert.equal(findPendingNested(base), null)
})

// --------------------------------------------------------------------------- lock / unlock

function makeTree(base) {
  const ext = join(base, 'ext-repos')
  const alpha = join(ext, 'demo', 'alpha')
  const beta = join(ext, 'demo', 'beta')
  mkdirSync(join(alpha, 'sub'), { recursive: true })
  mkdirSync(beta, { recursive: true })
  writeFileSync(join(alpha, 'file.txt'), 'a')
  writeFileSync(join(alpha, 'sub', 'run.sh'), 'echo hi')
  writeFileSync(join(alpha, 'pack.pack'), 'pack')
  writeFileSync(join(beta, 'b.txt'), 'b')
  chmodSync(join(alpha, 'file.txt'), 0o644)
  chmodSync(join(alpha, 'sub', 'run.sh'), 0o755)
  chmodSync(join(alpha, 'pack.pack'), 0o444)
  chmodSync(join(beta, 'b.txt'), 0o640)
  return { ext, alpha, beta }
}

const mode = (p) => statSync(p).mode & 0o777

test('lockTree locks the whole tree, keeps exception list, and unlockTree restores exact modes', () => {
  const base = tmp()
  const { ext, alpha, beta } = makeTree(base)
  const manifest = join(base, STATE_DIR, 'modes.json')
  const [changed, exc] = lockTree(ext, manifest)
  assert.ok(changed > 0)
  assert.ok(exc >= 1)
  assert.equal(isLocked(ext), true)
  assert.equal(isLocked(alpha), true)
  assert.equal(isLocked(join(alpha, 'file.txt')), true)
  assert.equal(mode(join(alpha, 'pack.pack')), 0o444, 'owner-unwritable exception keeps original mode')
  assert.equal(mode(join(alpha, 'sub', 'run.sh')), 0o555, 'read/exec bits untouched')
  assert.equal(mode(join(beta, 'b.txt')), 0o440)
  const saved = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.equal(saved.exceptions['demo/alpha/pack.pack'], 0o444)
  assert.ok(saved.locked_at)
  const restored = unlockTree(ext, manifest)
  assert.ok(restored > 0)
  assert.equal(existsSync(manifest), false)
  assert.equal(mode(join(alpha, 'file.txt')), 0o644)
  assert.equal(mode(join(alpha, 'sub', 'run.sh')), 0o755)
  assert.equal(mode(join(alpha, 'pack.pack')), 0o444)
  assert.equal(mode(join(beta, 'b.txt')), 0o640)
  assert.equal(isLocked(ext), false)
})

test('lockTree: already-locked tree without manifest writes an escape manifest; unlock falls back to owner-writable', () => {
  const base = tmp()
  const { ext, alpha } = makeTree(base)
  const manifest = join(base, STATE_DIR, 'modes.json')
  lockTree(ext, manifest)
  rmSync(manifest)
  lockTree(ext, manifest)
  const data = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.deepEqual(data.exceptions, {})
  assert.match(data.note, /无模式清单/)
  unlockTree(ext, manifest)
  assert.equal(mode(join(alpha, 'pack.pack')), 0o644, 'fallback adds owner write bit (cannot know original 444)')
  assert.equal(isLocked(ext), false)
})

test('unlockTree with targets unlocks only that subtree and keeps the manifest', () => {
  const base = tmp()
  const { ext, alpha, beta } = makeTree(base)
  const manifest = join(base, STATE_DIR, 'modes.json')
  lockTree(ext, manifest)
  unlockTree(ext, manifest, [alpha])
  assert.equal(isLocked(join(alpha, 'file.txt')), false)
  assert.equal(isLocked(alpha), false)
  assert.equal(isLocked(beta), true)
  assert.equal(isLocked(ext), true)
  assert.equal(existsSync(manifest), true)
  lockTree(ext, manifest)
  assert.equal(isLocked(join(alpha, 'file.txt')), true)
  unlockTree(ext, manifest)
  assert.equal(existsSync(manifest), false)
  assert.equal(isLocked(join(alpha, 'file.txt')), false)
})

test('lockTree skips symlinks (does not chmod targets outside the tree)', () => {
  const base = tmp()
  const { ext, alpha } = makeTree(base)
  const outside = join(base, 'outside.txt')
  writeFileSync(outside, 'o')
  chmodSync(outside, 0o644)
  symlinkSync(outside, join(alpha, 'link'))
  const manifest = join(base, STATE_DIR, 'modes.json')
  lockTree(ext, manifest)
  assert.equal(mode(outside), 0o644)
  assert.equal(statSync(join(alpha, 'link'), { throwIfNoEntry: false }) !== undefined, true)
  assert.equal(isLocked(outside), false, 'symlink was not chmod-ed (its target still writable)')
  unlockTree(ext, manifest)
  assert.equal(mode(outside), 0o644)
})

// --------------------------------------------------------------------------- nested domain (real git)

function makeNestedProject() {
  const base = tmp()
  const root = join(base, 'big')
  initRepo(root)
  const small = join(root, 'services', 'small')
  mkdirSync(small, { recursive: true })
  writeFileSync(join(small, 'a.txt'), 'a\n')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'big init')
  // Small repo is initialized after the big repo already tracks its files (dual-track premise).
  initRepo(small)
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small init')
  return { base, root, small }
}

test('surveyNested: unchecked / process state / pending / synced', () => {
  const { root, small } = makeNestedProject()
  const g = makeGit()
  let sv = surveyNested(g, root, ['services/missing'])
  assert.deepEqual(sv.pending, [])
  assert.equal(sv.rows[0][1], '未检出')
  sv = surveyNested(g, root, ['services/small'])
  assert.deepEqual(sv.pending, [])
  assert.equal(sv.rows[0][1], '已同步')
  writeFileSync(join(small, 'b.txt'), 'b\n')
  sv = surveyNested(g, root, ['services/small'])
  assert.deepEqual(sv.pending, [])
  assert.match(sv.rows[0][1], /未提交/)
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small second')
  sv = surveyNested(g, root, ['services/small'])
  assert.deepEqual(sv.pending, ['services/small'])
  assert.equal(sv.rows[0][1], '待同步')
})

test('commitSnapshot commits only pending paths and the survey converges to synced', () => {
  const { root, small } = makeNestedProject()
  const g = makeGit()
  writeFileSync(join(small, 'b.txt'), 'b\n')
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small second')
  writeFileSync(join(root, 'unrelated.txt'), 'u\n')
  const sv = surveyNested(g, root, ['services/small'])
  assert.deepEqual(sv.pending, ['services/small'])
  const res = commitSnapshot(g, root, sv.pending, 'feat: 同步小仓（v0.2.0）')
  assert.equal(res.ok, true)
  assert.match(res.detail, /feat: 同步小仓/)
  assert.match(git(root, 'log', '-1', '--format=%s'), /feat: 同步小仓（v0\.2\.0）/)
  assert.deepEqual(surveyNested(g, root, ['services/small']).pending, [])
  assert.match(git(root, 'status', '--porcelain'), /\?\? unrelated\.txt/, 'unrelated untracked file stays out of the snapshot')
  const bad = commitSnapshot(g, root, ['services/nope'], 'x')
  assert.equal(bad.ok, false)
})

test('runSnapshot: pending → exit 1, dry-run blocks commit, apply requires msg, then converges', () => {
  const { root, small } = makeNestedProject()
  writeFileSync(join(root, CONFIG_NAME), '[nested]\nrepos = ["services/small"]\n')
  writeFileSync(join(small, 'b.txt'), 'b\n')
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small second')
  let res = runAction('snapshot', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 1)
  assert.deepEqual(res.data.pending, ['services/small'])
  res = runAction('snapshot', { root, jsonMode: true, apply: true, dryRun: true, msg: 'x', cwd: root, env: {} })
  assert.equal(res.exitCode, 1)
  res = runAction('snapshot', { root, jsonMode: true, apply: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 1)
  assert.match(res.data.error, /--msg/)
  res = runAction('snapshot', { root, jsonMode: true, apply: true, msg: 'feat: snapshot', cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.match(res.data.committed, /feat: snapshot/)
  res = runAction('snapshot', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.deepEqual(res.data.pending, [])
})

test('findPendingNested reports pending repos for hook reminders', () => {
  const { root, small } = makeNestedProject()
  writeFileSync(join(root, CONFIG_NAME), '[nested]\nrepos = ["services/small"]\n')
  assert.equal(findPendingNested(root), null)
  writeFileSync(join(small, 'b.txt'), 'b\n')
  git(small, 'add', '-A')
  git(small, 'commit', '-qm', 'small second')
  const info = findPendingNested(join(root, 'services'))
  assert.ok(info)
  assert.equal(info.root, root)
  assert.deepEqual(info.pending, ['services/small'])
})

// --------------------------------------------------------------------------- ext actions (real git)

function makeExtProject() {
  const base = tmp()
  const root = join(base, 'proj')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, CONFIG_NAME), `[ext]\ndir = "ext-repos"\ndefault_branch = "prd"\n[ext.branch."ext-repos/demo/beta"]\nbranch = "main"\n`)
  const alpha = join(root, 'ext-repos', 'demo', 'alpha')
  initRepo(alpha, { branch: 'prd' })
  commitFile(alpha, 'readme.md', 'alpha\n', 'alpha one')
  git(alpha, 'update-ref', 'refs/remotes/origin/prd', 'HEAD')
  git(alpha, 'branch', 'old-branch')
  git(alpha, 'update-ref', 'refs/remotes/origin/old-branch', 'HEAD')
  const beta = join(root, 'ext-repos', 'demo', 'beta')
  initRepo(beta, { branch: 'main' })
  commitFile(beta, 'b.txt', 'beta\n', 'beta one')
  git(beta, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return { base, root, alpha, beta }
}

test('runExt status: JSON payload with branch/locks/ahead-behind; lock and unlock lifecycle', () => {
  const { root, alpha } = makeExtProject()
  let res = runAction('status', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.ok, true)
  assert.equal(res.data.action, 'status')
  assert.equal(res.data.root_locked, false)
  const a = res.data.repos.find((r) => r.repo === 'ext-repos/demo/alpha')
  assert.deepEqual(
    { branch: a.branch, expected: a.expected, dirty: a.dirty, locked: a.locked, behind: a.behind, ahead: a.ahead },
    { branch: 'prd', expected: 'prd', dirty: 0, locked: false, behind: 0, ahead: 0 },
  )
  res = runAction('lock', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.locked, true)
  assert.ok(res.data.changed > 0)
  assert.equal(isLocked(alpha), true)
  res = runAction('lock', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.data.already, true)
  res = runAction('unlock', { root, jsonMode: true, dryRun: true, cwd: root, env: {} })
  assert.equal(res.data.dry_run, true)
  assert.equal(isLocked(alpha), true)
  res = runAction('status', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.data.root_locked, true)
  res = runAction('unlock', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.locked, false)
  assert.equal(isLocked(alpha), false)
  assert.equal(existsSync(join(root, STATE_DIR, 'modes.json')), false)
})

test('runExt copy: copies a repo to a writable copy, refuses an existing target', () => {
  const { root, alpha } = makeExtProject()
  runAction('lock', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(isLocked(alpha), true)
  let res = runAction('copy', { root, names: ['alpha'], jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.ok, true)
  const dest = join(root, STATE_DIR, 'work', 'alpha')
  assert.equal(existsSync(join(dest, 'readme.md')), true)
  assert.equal(isLocked(dest), false)
  assert.equal(git(dest, 'rev-parse', '--abbrev-ref', 'HEAD'), 'prd')
  res = runAction('copy', { root, names: ['alpha'], jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 1)
  assert.match(res.data.error, /目标已存在/)
  res = runAction('copy', { root, names: ['alpha'], dest: join(root, 'custom-copy'), jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(existsSync(join(root, 'custom-copy', 'readme.md')), true)
})

test('runExt pin/update/prune: dry-run by default, --apply converges and re-locks; --no-fetch keeps local ref', () => {
  const { root, alpha } = makeExtProject()
  git(alpha, 'checkout', '-q', 'old-branch')
  let res = runAction('pin', { root, names: ['alpha'], jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.dry_run, true)
  assert.equal(git(alpha, 'rev-parse', '--abbrev-ref', 'HEAD'), 'old-branch')
  res = runAction('pin', { root, names: ['alpha'], apply: true, noFetch: true, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.ok, true)
  assert.equal(git(alpha, 'rev-parse', '--abbrev-ref', 'HEAD'), 'prd')
  assert.equal(isLocked(alpha), true)
  // update: --apply is a no-op converge on the same commit, still succeeds and relocks
  res = runAction('status', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.data.repos.find((r) => r.repo === 'ext-repos/demo/alpha').locked, true)
  res = runAction('unlock', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.data.locked, false)
  res = runAction('update', { root, names: ['alpha'], apply: true, noFetch: true, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.ok, true)
  assert.equal(isLocked(alpha), true)
  // prune keeps only prd locally and origin/prd remotely
  res = runAction('unlock', { root, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.data.locked, false)
  res = runAction('prune', { root, names: ['alpha'], apply: true, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 0)
  assert.equal(res.data.ok, true)
  const localBranches = git(alpha, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split(/\s+/).filter(Boolean)
  assert.deepEqual(localBranches, ['prd'])
  const remoteRefs = git(alpha, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin').split(/\s+/).filter(Boolean)
  assert.deepEqual(remoteRefs, ['refs/remotes/origin/prd'])
  assert.equal(isLocked(alpha), true)
})

test('pruneOne refuses when production branch is missing or not checked out', () => {
  const { alpha } = makeExtProject()
  git(alpha, 'checkout', '-q', 'old-branch')
  const g = makeGit()
  const blocked = pruneOne(g, alpha, 'prd')
  assert.match(blocked.errors[0], /当前分支 old-branch 不是 prd/)
  git(alpha, 'checkout', '-q', 'prd')
  const ok = pruneOne(g, alpha, 'prd')
  assert.deepEqual(ok.errors, [])
  assert.deepEqual(ok.removedLocal, ['old-branch'])
  assert.deepEqual(ok.removedRemote, ['origin/old-branch'])
})

test('runExt pin fails cleanly and keeps failure observable + relocks (missing origin/<branch>)', () => {
  const { root, alpha } = makeExtProject()
  writeFileSync(join(root, CONFIG_NAME), '[ext]\ndir = "ext-repos"\ndefault_branch = "missing-branch"\n')
  const res = runAction('pin', { root, names: ['alpha'], apply: true, noFetch: true, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 1)
  assert.equal(res.data.ok, false)
  assert.match(res.data.repos[0].error, /缺少 origin\/missing-branch/)
  assert.equal(isLocked(alpha), true)
})

test('runExt pin failure does not block other repos and reports summary', () => {
  const { root, alpha, beta } = makeExtProject()
  writeFileSync(join(root, CONFIG_NAME), '[ext]\ndir = "ext-repos"\ndefault_branch = "prd"\n[ext.branch."ext-repos/demo/beta"]\nbranch = "main"\n[ext.branch."ext-repos/demo/alpha"]\nbranch = "nope"\n')
  const res = runAction('pin', { root, names: ['alpha', 'demo/beta'], apply: true, noFetch: true, jsonMode: true, cwd: root, env: {} })
  assert.equal(res.exitCode, 1)
  const failed = res.data.repos.find((r) => r.repo === 'ext-repos/demo/alpha')
  const passed = res.data.repos.find((r) => r.repo === 'ext-repos/demo/beta')
  assert.match(failed.error, /缺少 origin\/nope/)
  assert.equal(passed.ok, true)
  assert.equal(git(beta, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
  assert.equal(isLocked(alpha), true)
  assert.equal(isLocked(beta), true)
})

// --------------------------------------------------------------------------- CLI

test('CLI: --help anywhere exits 0; unknown command exits 2; unknown option exits 2', () => {
  let r = cli(['--help'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /用法：repo-guard/)
  r = cli(['status', 'extra', '--help'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /用法：repo-guard/)
  r = cli(['bogus'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /未知命令 'bogus'/)
  const dir = tmp()
  mkdirSync(join(dir, 'ext-repos'))
  writeFileSync(join(dir, CONFIG_NAME), '[ext]\n')
  r = cli(['--root', dir, 'status', '--bogus'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /错误：status 不认识选项 --bogus/)
  r = cli(['--root', dir, 'status', 'x'])
  assert.equal(r.status, 2)
  r = cli(['--root', dir, 'copy'])
  assert.equal(r.status, 2)
  assert.match(r.stderr, /用法：repo-guard copy/)
})

test('CLI: snapshot --check/--apply mutual exclusion and missing config exit codes', () => {
  const base = tmp()
  git(base, 'init', '-q')
  let r = cli(['--root', base, 'snapshot', '--check', '--apply', '--msg', 'x'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--check 与 --apply 互斥/)
  r = cli(['--root', base, 'snapshot'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /缺少配置/)
  writeFileSync(join(base, CONFIG_NAME), '[nested]\nrepos = ["services/none"]\n')
  r = cli(['--root', base, '--json', 'snapshot'])
  assert.equal(r.status, 0)
  const data = JSON.parse(r.stdout)
  assert.deepEqual(data.pending, [])
  assert.equal(data.repos[0].state, '未检出')
})

test('CLI: ext status --json roundtrip; pin dry-run prints plan; missing ext dir errors', () => {
  const { root } = makeExtProject()
  let r = cli(['--root', root, '--json', 'status'])
  assert.equal(r.status, 0)
  const data = JSON.parse(r.stdout)
  assert.equal(data.ok, true)
  assert.equal(data.action, 'status')
  assert.equal(data.repos.length, 2)
  r = cli(['--root', root, 'pin', 'alpha'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /（dry-run）切换/)
  assert.match(r.stdout, /未做任何改动；确认后加 --apply。/)
  const empty = tmp()
  writeFileSync(join(empty, CONFIG_NAME), '[ext]\n')
  r = cli(['--root', empty, 'status'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /ext-repos 不存在（未拉取外部仓）/)
  mkdirSync(join(empty, 'ext-repos'))
  r = cli(['--root', empty, 'pin'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /下未发现外部仓/)
})

test('runAction rejects unknown action with exit code 2', () => {
  const res = runAction('nope', { jsonMode: true })
  assert.equal(res.exitCode, 2)
  assert.equal(res.data.ok, false)
  assert.match(res.data.error, /未知命令 'nope'/)
})

test('ACTIONS covers both domains and table rendering is stable', () => {
  assert.deepEqual(ACTIONS, ['snapshot', 'status', 'pin', 'update', 'prune', 'lock', 'unlock', 'copy'])
  assert.equal(displayWidth('大仓'), 4)
  const table = renderTable(['a', 'b'], [['1', '2']])
  assert.match(table, /a/)
  assert.match(table, /1/)
  const m = tmp()
  const data = { ext: {} }
  assert.equal(selectRepos([{ rel: 'ext-repos/a', path: join(m, 'ext-repos', 'a') }], [], 'ext-repos').length, 1)
})
