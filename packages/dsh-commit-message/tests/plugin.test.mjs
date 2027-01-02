import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { apply, name, SKILL_FILE, Config } from '../index.js'

function git(dir, ...args) {
  const res = spawnSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return res
}

function gitOk(dir, ...args) {
  const res = git(dir, ...args)
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
  return res.stdout.trim()
}

function initRepo(base, label, { origin = true } = {}) {
  const work = join(base, label)
  const bare = join(base, `${label}.git`)
  mkdirSync(work, { recursive: true })
  gitOk(work, 'init', '-q', '-b', 'main')
  gitOk(work, 'config', 'user.name', 'Test')
  gitOk(work, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(work, 'a.txt'), `${label}\n`)
  gitOk(work, 'add', 'a.txt')
  gitOk(work, 'commit', '-q', '-m', 'init')
  if (origin) {
    mkdirSync(bare, { recursive: true })
    gitOk(bare, 'init', '--bare', '-q')
    gitOk(work, 'remote', 'add', 'origin', bare)
  }
  return { work, bare }
}

function commitAgain(work, text = 'second') {
  writeFileSync(join(work, `${text}.txt`), `${text}\n`)
  gitOk(work, 'add', '-A')
  gitOk(work, 'commit', '-q', '-m', `feat: ${text}`)
}

function hasUpstream(work) {
  return git(work, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}').status === 0
}

function mount(config, options) {
  const handlers = new Map()
  const warnings = []
  const cwds = new Map()
  let provider
  const ctx = {
    logger: { warn: (line) => warnings.push(String(line)) },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
    },
    inject(_deps, cb) { cb(ctx) },
    effect(fn) { return fn() },
    get(service) {
      if (service === 'workingDirectory') {
        return { get: (session) => cwds.get(session?.id) ?? session?.header?.cwd }
      }
      return undefined
    },
    skills: {
      registerProvider(factory) { provider = factory({ invalidate() {} }) },
    },
  }
  apply(ctx, config, options)
  return {
    ctx,
    warnings,
    cwds,
    provider,
    async emit(event, ...args) {
      const fns = handlers.get(event) ?? []
      let last
      for (const fn of fns) last = await fn(...args)
      return last
    },
  }
}

function makeAgent(session, steered = []) {
  return {
    session,
    steered,
    steer(message) { steered.push(message) },
  }
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-commit-message-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('plugin identity, Config defaults and embedded commit-message skill provider', async (t) => {
  assert.equal(name, 'dsh-commit-message')
  assert.deepEqual(Config({}).pushRepos.get(), [])
  assert.deepEqual(Config({ pushRepos: ['/a', '/b'] }).pushRepos.get(), ['/a', '/b'])
  const h = mount({ pushRepos: { get: () => [] } })
  assert.ok(h.provider, 'provider registered via skills.registerProvider')
  const list = await h.provider.list({ cwd: '/anywhere' })
  assert.equal(list.length, 1)
  const [candidate] = list
  assert.equal(candidate.name, 'commit-message')
  assert.equal(candidate.source, 'bundled')
  assert.equal(candidate.provider, 'dsh-commit-message')
  assert.equal(candidate.rank, 0)
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  assert.deepEqual(candidate.locator, { name: 'commit-message' })
  assert.match(candidate.description, /Conventional Commits/)

  const def = await h.provider.get(candidate, { cwd: '/anywhere' })
  assert.equal(def.path, SKILL_FILE)
  assert.equal(def.name, 'commit-message')
  assert.equal(def.source, 'bundled')
  assert.equal(def.provider, 'dsh-commit-message')
  assert.equal(def.rank, 0)
  assert.ok(def.content.startsWith('# commit-message — 提交规范'))
  assert.ok(!def.content.startsWith('---'), 'frontmatter is stripped')
  assert.match(def.content, /Type 英文/)
  assert.equal(await h.provider.get({ name: 'other' }), undefined)
  assert.equal(await h.provider.get(undefined), undefined)
  void t
})

test('script-created commits do not trigger the shell observer', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'scripted')
  const h = mount({ pushRepos: { get: () => [repo.work] } })
  h.cwds.set('s1', repo.work)
  const steered = []
  const agent = makeAgent({ id: 's1' }, steered)
  // A non-shell tool whose arguments happen to mention git commit is ignored.
  await h.emit('tools/result', { name: 'read_file', arguments: { command: 'git commit -m x' }, agent }, { isError: false })
  // The result may have been created by another scripted tool, not a shell.
  writeFileSync(join(repo.work, 'scripted.txt'), 'x\n')
  assert.equal(git(repo.work, 'add', 'scripted.txt').status, 0)
  const res = git(repo.work, 'commit', '-m', 'x')
  assert.equal(res.status, 0)
  await h.emit('tools/result', { name: 'write_file', arguments: { path: 'x' }, agent }, { isError: false })
  assert.equal(hasUpstream(repo.work), false)
  assert.equal(steered.length, 0)
})

test('ignores failed, non-commit, non-shell and missing results', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'ignored')
  commitAgain(repo.work)
  const h = mount({ pushRepos: { get: () => [repo.work] } })
  h.cwds.set('s1', repo.work)
  const steered = []
  const agent = makeAgent({ id: 's1' }, steered)
  const exec = (toolName, command) => ({ name: toolName, arguments: { command }, agent })

  await h.emit('tools/result', exec('read_file', 'git commit -m x'), { isError: false })
  await h.emit('tools/result', exec('bash', 'git commit -m x'), { isError: true })
  await h.emit('tools/result', exec('bash', 'git status'), { isError: false })
  await h.emit('tools/result', exec('bash', 'git commit -m x'), undefined)
  await h.emit('tools/result', exec('bash', 'git commit -m x'), {})

  assert.equal(hasUpstream(repo.work), false)
  assert.equal(steered.length, 0)
  assert.deepEqual(h.warnings, [])
})

test('default off: commit in a repo without switch does not push', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'disabled')
  commitAgain(repo.work)
  const h = mount({ pushRepos: { get: () => [] } })
  h.cwds.set('s1', repo.work)
  const steered = []
  const agent = makeAgent({ id: 's1' }, steered)
  await h.emit('tools/result', {
    name: 'bash',
    arguments: { command: 'git commit -m "feat: disabled"' },
    agent,
  }, { isError: false })
  assert.equal(hasUpstream(repo.work), false)
  assert.equal(steered.length, 0)
  assert.deepEqual(h.warnings, [])
})

test('enabled repo documented by a subdirectory pushes after successful git commit', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'enabled')
  const nested = join(repo.work, 'sub', 'dir')
  mkdirSync(nested, { recursive: true })
  commitAgain(repo.work)
  const h = mount({ pushRepos: { get: () => [nested] } })
  // The live workingDirectory projection wins over the session header cwd.
  h.cwds.set('s1', nested)
  const steered = []
  const agent = makeAgent({ id: 's1', header: { cwd: '/definitely/not/a/repo' } }, steered)
  await h.emit('tools/result', {
    name: 'bash',
    arguments: { command: 'git commit -m "feat: enabled"' },
    agent,
  }, { isError: false })

  assert.equal(hasUpstream(repo.work), true)
  assert.equal(gitOk(repo.work, 'rev-parse', 'HEAD'), gitOk(repo.bare, 'rev-parse', 'refs/heads/main'))
  assert.equal(steered.length, 0)
  assert.deepEqual(h.warnings, [])
})

test('git -C target uses the commit repo, not the session cwd', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'target')
  commitAgain(repo.work)
  const h = mount({ pushRepos: { get: () => [repo.work] } })
  h.cwds.set('s2', dir)
  const steered = []
  const agent = makeAgent({ id: 's2' }, steered)
  await h.emit('tools/result', {
    name: 'shell',
    arguments: { command: `git -C ${JSON.stringify(repo.work)} commit -m "fix: target"` },
    agent,
  }, { isError: false })
  assert.equal(hasUpstream(repo.work), true)
  assert.equal(steered.length, 0)
})

test('one command committing in two enabled repos pushes both', async (t) => {
  const dir = tempDir(t)
  const a = initRepo(dir, 'a')
  const b = initRepo(dir, 'b')
  commitAgain(a.work, 'a2')
  commitAgain(b.work, 'b2')
  const h = mount({ pushRepos: { get: () => [a.work, b.work] } })
  h.cwds.set('s1', a.work)
  const steered = []
  const agent = makeAgent({ id: 's1' }, steered)
  const command = `git commit -m one && git -C ${JSON.stringify(b.work)} commit -m two`
  await h.emit('tools/result', { name: 'bash', arguments: { command }, agent }, { isError: false })
  assert.equal(hasUpstream(a.work), true)
  assert.equal(hasUpstream(b.work), true)
  assert.equal(steered.length, 0)
})

test('failed push does not reject; steers once per session+repo+error and skips subagents', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'no-origin', { origin: false })
  commitAgain(repo.work)
  const h = mount({ pushRepos: { get: () => [repo.work] } })
  const steered = []
  const agent = makeAgent({ id: 's1', header: { cwd: repo.work } }, steered)
  const trigger = () => h.emit('tools/result', {
    name: 'bash',
    arguments: { command: 'git commit -m "feat: no origin"' },
    agent,
  }, { isError: false })

  await trigger()
  await trigger()
  assert.equal(steered.length, 1)
  const text = JSON.stringify(steered[0])
  assert.match(text, /自动推送失败/)
  assert.match(text, /未配置 origin 远端/)
  assert.ok(text.includes(repo.work))
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /push failed for .*no-origin/)
  assert.match(h.warnings[0], /未配置 origin 远端/)

  const steered2 = []
  const agent2 = makeAgent({ id: 's2', header: { cwd: repo.work } }, steered2)
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent: agent2 }, { isError: false })
  assert.equal(steered2.length, 1)
  assert.equal(h.warnings.length, 2)

  const subSteered = []
  const subAgent = makeAgent({ id: 'sub', header: { cwd: repo.work, origin: 'subagent' } }, subSteered)
  await h.emit('tools/result', { name: 'bash', arguments: { command: 'git commit -m x' }, agent: subAgent }, { isError: false })
  assert.equal(subSteered.length, 0)
  assert.equal(h.warnings.length, 3)
})

test('same-repo pushes are serialized; concurrent commits never overlap git push', async () => {
  let active = 0
  let maxActive = 0
  let pushCalls = 0
  const ok = (stdout = '') => ({ ok: true, stdout, stderr: '' })
  const runner = async (args) => {
    const rest = args.slice(2).join(' ')
    if (rest === 'rev-parse --show-toplevel') return ok('/repo-a\n')
    if (rest === 'rev-parse --abbrev-ref HEAD') return ok('main\n')
    if (rest === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return ok('origin/main\n')
    if (rest === 'push') {
      pushCalls += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 20))
      active -= 1
      return ok('')
    }
    return { ok: false, stdout: '', stderr: 'unexpected' }
  }
  const h = mount({ pushRepos: { get: () => ['/repo-a'] } }, { runner })
  const steered = []
  const agent = makeAgent({ id: 's1', header: { cwd: '/repo-a' } }, steered)
  const exec = { name: 'bash', arguments: { command: 'git commit -m x' }, agent }
  await Promise.all([
    h.emit('tools/result', exec, { isError: false }),
    h.emit('tools/result', exec, { isError: false }),
  ])
  assert.equal(pushCalls, 2)
  assert.equal(maxActive, 1)
  assert.equal(steered.length, 0)
  assert.deepEqual(h.warnings, [])
})

test('observer exceptions are logged and never escape', async (t) => {
  const dir = tempDir(t)
  const repo = initRepo(dir, 'boom')
  commitAgain(repo.work)
  const h = mount({ pushRepos: { get() { throw new Error('boom') } } })
  h.cwds.set('s1', repo.work)
  const steered = []
  const agent = makeAgent({ id: 's1' }, steered)
  await assert.doesNotReject(async () => {
    await h.emit('tools/result', {
      name: 'bash',
      arguments: { command: 'git commit -m x' },
      agent,
    }, { isError: false })
  })
  assert.ok(h.warnings.some((line) => /push observer failed: boom/.test(line)))
  assert.equal(steered.length, 0)
})

test('settings UI edits the exact configured entries without path-containment inference', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(source, /function hasEntry\(/)
  assert.match(source, /function withEntryAdded\(/)
  assert.match(source, /function withEntryRemoved\(/)
  assert.match(source, /const configuredRows = repos\.map\(/)
  assert.doesNotMatch(source, /isWithin|withRepoAdded|withRepoRemoved/)
})
