import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  SHELL_TOOL_NAMES,
  normalizeDir,
  normalizeRepoList,
  isPathWithin,
  samePath,
  extractCommand,
  isGitCommitCommand,
  splitShellSegments,
  parseCommitTargets,
  resolveRepoRoot,
  resolveEnabledRepoRoots,
  repoPushEnabled,
  pushRepo,
  createGitRunner,
  formatPushFailureNotice,
  formatPushSuccessNotice,
} from '../lib.js'

function ok(stdout = '') { return { ok: true, stdout, stderr: '' } }
function fail(stderr = '', extra = {}) { return { ok: false, stdout: '', stderr, ...extra } }

test('normalizeDir trims, expands ~, resolves relative and preserves root', () => {
  assert.equal(normalizeDir('  /a/b/  '), '/a/b')
  assert.equal(normalizeDir('/a/b///'), '/a/b')
  assert.equal(normalizeDir('/'), '/')
  assert.equal(normalizeDir(''), '')
  assert.equal(normalizeDir(null), '')
  assert.equal(normalizeDir('~'), homedir())
  assert.equal(normalizeDir('~/x'), join(homedir(), 'x'))
  assert.equal(normalizeDir('sub/', { base: '/base' }), '/base/sub')
})

test('normalizeRepoList accepts volatile ref, plain array/string and drops empties/dupes', () => {
  assert.deepEqual(normalizeRepoList({ get: () => [' /a ', '/a/', '', 42, { path: '/b/' }] }), ['/a', '/b'])
  assert.deepEqual(normalizeRepoList(['a', 'a/']), [join(process.cwd(), 'a')])
  assert.deepEqual(normalizeRepoList('a'), [join(process.cwd(), 'a')])
  assert.deepEqual(normalizeRepoList(null), [])
  assert.deepEqual(normalizeRepoList(undefined), [])
})

test('path helpers: within/hierarchy and samePath', () => {
  assert.equal(isPathWithin('/a/b', '/a/b'), true)
  assert.equal(isPathWithin('/a/b', '/a/b/c'), true)
  assert.equal(isPathWithin('/a/b', '/a/bc'), false)
  assert.equal(isPathWithin('/a/b', '/a'), false)
  assert.equal(samePath('/a/b', '/a/b/'), true)
  assert.equal(samePath('/a/b', '/a/c'), false)
  assert.equal(samePath('', '/a'), false)
})

test('extractCommand reads command/cmd/script; shell names include bash', () => {
  assert.equal(extractCommand({ arguments: { command: 'git commit -m x' } }), 'git commit -m x')
  assert.equal(extractCommand({ arguments: { cmd: 'git commit' } }), 'git commit')
  assert.equal(extractCommand({ arguments: { script: 'git commit' } }), 'git commit')
  assert.equal(extractCommand({ arguments: { other: 'x' } }), '')
  assert.equal(extractCommand({}), '')
  assert.equal(SHELL_TOOL_NAMES.has('bash'), true)
  assert.equal(SHELL_TOOL_NAMES.has('execute_command'), true)
  assert.equal(SHELL_TOOL_NAMES.has('read_file'), false)
})

test('isGitCommitCommand is a coarse detector', () => {
  assert.equal(isGitCommitCommand('git commit -m "feat: x"'), true)
  assert.equal(isGitCommitCommand('git -C repo commit -m x'), true)
  assert.equal(isGitCommitCommand('git status'), false)
  assert.equal(isGitCommitCommand('git log --grep=commit'), true) // coarse; parser avoids targets
  assert.equal(isGitCommitCommand(null), false)
})

test('splitShellSegments respects quotes and splits on top-level operators', () => {
  assert.deepEqual(splitShellSegments('a && b || c; d | e\nf'), ['a', 'b', 'c', 'd', 'e', 'f'])
  assert.deepEqual(splitShellSegments('echo "a && b" && git commit -m "x; y"'), ['echo "a && b"', 'git commit -m "x; y"'])
  assert.deepEqual(splitShellSegments("echo 'a | b' && x"), ["echo 'a | b'", 'x'])
  assert.deepEqual(splitShellSegments(''), [])
})

test('parseCommitTargets: basic forms and cwd resolution', () => {
  assert.deepEqual(parseCommitTargets('git commit -m "x"', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('git -C /other/repo commit -m y', '/work'), ['/other/repo'])
  assert.deepEqual(parseCommitTargets('git -C ./sub commit', '/work'), ['/work/sub'])
  assert.deepEqual(parseCommitTargets('git add . && git commit -m x', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('git commit --amend --no-edit', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('git -c user.name=x commit -m y', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('git --no-pager commit -m x', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('FOO=bar git commit -m x', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('git commit -m "a && b"', '/work'), ['/work'])
})

test('parseCommitTargets: cd chains and dedupe', () => {
  assert.deepEqual(
    parseCommitTargets('cd /tmp/a && git commit -m x && cd ../b && git commit -m y', '/work'),
    ['/tmp/a', '/tmp/b'],
  )
  assert.deepEqual(parseCommitTargets('git commit -m a && git commit -m b', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('cd ~/p && git commit -m x', '/work'), [join(homedir(), 'p')])
})

test('parseCommitTargets ignores non-commit and quoted mentions', () => {
  assert.deepEqual(parseCommitTargets('git status && git log', '/work'), [])
  assert.deepEqual(parseCommitTargets('grep "git commit" README.md', '/work'), [])
  assert.deepEqual(parseCommitTargets("echo 'git commit'", '/work'), [])
  assert.deepEqual(parseCommitTargets('git diff | cat', '/work'), [])
  assert.deepEqual(parseCommitTargets('git commit-tree abc', '/work'), [])
  assert.deepEqual(parseCommitTargets('', '/work'), [])
})

test('parseCommitTargets: wrapper fallback only for shell wrappers', () => {
  assert.deepEqual(parseCommitTargets("bash -c 'git commit -m x'", '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('xargs git commit -m x', '/work'), ['/work'])
  assert.deepEqual(parseCommitTargets('echo "bash git commit"', '/work'), [])
})

test('resolveRepoRoot uses rev-parse --show-toplevel and tolerates failure', async () => {
  const calls = []
  const runner = async (args, opts) => {
    calls.push({ args, opts })
    if (args[1] === '/ws/sub') return ok('/repo/root\n')
    return fail('not a git repository')
  }
  assert.equal(await resolveRepoRoot('/ws/sub', runner), '/repo/root')
  assert.deepEqual(calls[0].args, ['-C', '/ws/sub', 'rev-parse', '--show-toplevel'])
  assert.equal(calls[0].opts.timeoutMs, 15_000)
  assert.equal(await resolveRepoRoot('/nope', runner), '')
  assert.equal(await resolveRepoRoot('', runner), '')
  assert.equal(await resolveRepoRoot('/ws/sub', null), '')
  const throwing = async () => { throw new Error('spawn gone') }
  assert.equal(await resolveRepoRoot('/ws/sub', throwing), '')
})

test('resolveEnabledRepoRoots normalizes entries, dedupes roots, ignores non-git', async () => {
  const roots = { '/ws/a': '/real/repo', '/ws/a2': '/real/repo', '/ws/b': '/real/other' }
  const runner = async (args) => {
    const root = roots[args[1]]
    return root ? ok(`${root}\n`) : fail('not git')
  }
  assert.deepEqual(
    await resolveEnabledRepoRoots(['/ws/a', '/ws/b', '/notgit', '/ws/a2'], runner),
    ['/real/repo', '/real/other'],
  )
  assert.deepEqual(await resolveEnabledRepoRoots([], runner), [])
  assert.equal(await repoPushEnabled('/real/repo', ['/ws/a'], runner), true)
  assert.equal(await repoPushEnabled('/real/repo/', ['/ws/a2'], runner), true)
  assert.equal(await repoPushEnabled('/real/unrelated', ['/ws/a'], runner), false)
  assert.equal(await repoPushEnabled('', ['/ws/a'], runner), false)
})

test('enabling a parent repo does not enable a nested repo (git root must match)', async () => {
  const runner = async (args) => {
    const root = args[1]
    return root === '/parent' || root === '/parent/nested' ? ok(`${root}\n`) : fail('not git')
  }
  assert.deepEqual(await resolveEnabledRepoRoots(['/parent'], runner), ['/parent'])
  assert.equal(await repoPushEnabled('/parent', ['/parent'], runner), true)
  assert.equal(await repoPushEnabled('/parent/nested', ['/parent'], runner), false)
})

test('subdirectory entry enables its repo root; root workspace and nested repo stay distinct', async () => {
  const roots = {
    '/repo': '/repo',
    '/repo/sub': '/repo',
    '/parent': '/parent',
    '/parent/nested': '/parent/nested',
  }
  const runner = async (args) => {
    const root = roots[args[1]]
    return root ? ok(`${root}\n`) : fail('not git')
  }
  // A configured subdirectory (also a workspace path) opts the whole repository in, so a
  // commit from the repository-root workspace is pushed as well.
  assert.deepEqual(await resolveEnabledRepoRoots(['/repo/sub'], runner), ['/repo'])
  assert.equal(await repoPushEnabled('/repo', ['/repo/sub'], runner), true)
  assert.equal(await repoPushEnabled('/repo', ['/repo', '/repo/sub'], runner), true)
  // A nested independent repository is never enabled by its parent repository entry.
  assert.deepEqual(await resolveEnabledRepoRoots(['/parent'], runner), ['/parent'])
  assert.equal(await repoPushEnabled('/parent/nested', ['/parent'], runner), false)
})

test('pushRepo: existing upstream uses plain push', async () => {
  const calls = []
  const runner = async (args) => {
    calls.push(args)
    const rest = args.slice(2).join(' ')
    if (rest === 'rev-parse --abbrev-ref HEAD') return ok('main\n')
    if (rest === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return ok('origin/main\n')
    if (rest === 'push') return ok('Everything up-to-date\n')
    return fail('unexpected')
  }
  const res = await pushRepo('/repo', runner)
  assert.equal(res.ok, true)
  assert.equal(res.repo, '/repo')
  assert.equal(res.branch, 'main')
  assert.equal(res.pushedNew, false)
  assert.equal(res.stdout, 'Everything up-to-date')
  assert.deepEqual(calls.filter((c) => c[2] === 'push'), [['-C', '/repo', 'push']])
})

test('pushRepo: no upstream + origin uses push -u origin HEAD', async () => {
  const calls = []
  const runner = async (args) => {
    calls.push(args)
    const rest = args.slice(2).join(' ')
    if (rest === 'rev-parse --abbrev-ref HEAD') return ok('feature/x\n')
    if (rest === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return fail('no upstream')
    if (rest === 'remote') return ok('origin\nupstream\n')
    if (rest === 'push -u origin HEAD') return ok('')
    return fail('unexpected')
  }
  const res = await pushRepo('/repo', runner)
  assert.equal(res.ok, true)
  assert.equal(res.branch, 'feature/x')
  assert.equal(res.pushedNew, true)
  assert.deepEqual(calls.filter((c) => c[2] === 'push'), [['-C', '/repo', 'push', '-u', 'origin', 'HEAD']])
})

test('pushRepo: no upstream and no origin fails without pushing', async () => {
  const calls = []
  const runner = async (args) => {
    calls.push(args)
    const rest = args.slice(2).join(' ')
    if (rest === 'rev-parse --abbrev-ref HEAD') return ok('main\n')
    if (rest === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return fail('no upstream')
    if (rest === 'remote') return ok('upstream\n')
    return fail('unexpected')
  }
  const res = await pushRepo('/repo', runner)
  assert.equal(res.ok, false)
  assert.equal(res.error, '未配置 origin 远端')
  assert.equal(calls.some((c) => c[2] === 'push'), false)
})

test('pushRepo: git push failure returns error; throwing runner is caught', async () => {
  const runner = async (args) => {
    const rest = args.slice(2).join(' ')
    if (rest === 'rev-parse --abbrev-ref HEAD') return ok('main\n')
    if (rest === 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}') return ok('origin/main\n')
    if (rest === 'push') return fail('fatal: failed to push some refs\nline2\n')
    return fail('unexpected')
  }
  const res = await pushRepo('/repo', runner)
  assert.equal(res.ok, false)
  assert.match(res.error, /fatal: failed to push some refs/)
  assert.equal(res.stderr, 'fatal: failed to push some refs\nline2')

  const throwing = async () => { throw new Error('spawn git ENOENT') }
  const thrown = await pushRepo('/repo', throwing)
  assert.equal(thrown.ok, false)
  assert.match(thrown.error, /spawn git ENOENT/)

  assert.equal((await pushRepo('', runner)).ok, false)
  assert.equal((await pushRepo('/repo', null)).ok, false)
})

test('format notices include repo/branch/detail', () => {
  const f = formatPushFailureNotice({ repo: '/r', branch: 'main', error: '未配置 origin 远端' })
  assert.match(f, /commit-message：\/r（分支 main）/)
  assert.match(f, /未配置 origin 远端/)
  assert.match(f, /提交本身未受影响/)
  const s = formatPushSuccessNotice({ repo: '/r', branch: 'main', pushedNew: true })
  assert.match(s, /已自动推送 \/r（main）/)
  assert.match(s, /origin/)
  assert.match(formatPushFailureNotice({}), /仓库/)
})

test('createGitRunner wraps execFile: success and error resolve without rejecting', async () => {
  let captured
  const fakeExec = (cmd, args, opts, cb) => {
    captured = { cmd, args, opts }
    if (args.includes('ok')) cb(null, 'out\n', '')
    else cb(new Error('boom'), '', 'err\n')
  }
  const run = createGitRunner(fakeExec)
  const a = await run(['ok'], { timeoutMs: 1234 })
  assert.equal(captured.cmd, 'git')
  assert.deepEqual(captured.args, ['ok'])
  assert.equal(captured.opts.timeout, 1234)
  assert.equal(a.ok, true)
  assert.equal(a.stdout, 'out\n')
  const b = await run(['bad'])
  assert.equal(b.ok, false)
  assert.equal(b.stderr, 'err\n')
  assert.match(b.error.message, /boom/)

  const throwingExec = () => { throw new Error('sync boom') }
  const c = await createGitRunner(throwingExec)(['x'])
  assert.equal(c.ok, false)
  assert.match(c.stderr, /sync boom/)
})
