import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const RELEASE = join(REPO, 'scripts/release.mjs')
const CHECK = join(REPO, 'scripts/release-check.mjs')

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}
function git(root, ...args) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function runNode(root, script, args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', RELEASE_ROOT: root, ...env },
  })
}
function parseJsonOutput(result) {
  const text = result.stdout.trim()
  try { return JSON.parse(text) } catch {}
  const start = text.indexOf('{')
  if (start >= 0) return JSON.parse(text.slice(start))
  throw new Error(`stdout 不是 JSON：${text}\nstderr: ${result.stderr}`)
}

/**
 * Build a minimal temporary dsh-plugins repo with one plugin (@caleee/demo).
 * released=true creates a committed 0.1.0 release (market entry + CHANGELOG + tag).
 * legacy=true uses the v0.1.0 legacy tag and [0.1.0] changelog heading.
 */
function makeRepo({ released = false, legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-release-cli-'))
  const config = {
    repo: 'caleee/test-repo',
    repoUrl: 'https://github.com/caleee/test-repo',
    defaultBranch: 'main',
    pluginsDir: 'packages',
    changelog: 'CHANGELOG.md',
    marketIndex: 'market/index.json',
    gitUrl: 'https://github.com/caleee/test-repo.git',
    tagFormat: '{name}@{version}',
    changelogHeadingFormat: '{name}@{version}',
    legacyTags: legacy ? { '@caleee/demo': { '0.1.0': 'v0.1.0' } } : {},
    legacyChangelogHeadings: legacy ? { '@caleee/demo': { '0.1.0': '0.1.0' } } : {},
    releaseCommitMessage: 'chore(release): 发布 {version}',
    marketCommitMessage: 'chore(market): 发布 {version}',
    tagMessage: '{tag} — 发布 {name} {version}',
    market: {
      title: { en: 'Test' },
      description: { en: 'Test market' },
      metadata: { categories: { workflow: { title: { en: 'Workflow' } } } },
      defaultCategory: 'workflow',
      plugins: {},
    },
    llm: { defaultApiBase: '', defaultModel: '', timeoutMs: 300, maxTokens: 200 },
  }
  write(join(root, 'release.config.json'), JSON.stringify(config, null, 2) + '\n')
  write(join(root, 'package.json'), JSON.stringify({ name: 'test-repo', private: true }, null, 2) + '\n')
  write(join(root, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n')
  write(join(root, 'market/index.json'), JSON.stringify({
    format: 1, title: { en: 'Test' }, metadata: { categories: { workflow: { title: { en: 'Workflow' } } } }, plugins: [],
  }, null, 2) + '\n')
  const pkg = {
    name: '@caleee/demo',
    version: '0.1.0',
    type: 'module',
    description: 'Demo plugin',
    license: 'MIT',
    author: 'caleee',
    icon: './icon.svg',
    keywords: ['dsh', 'demo'],
    homepage: 'https://github.com/caleee/test-repo/tree/main/packages/demo#readme',
    repository: { type: 'git', url: 'git+https://github.com/caleee/test-repo.git', directory: 'packages/demo' },
    engines: { dsh: '>=0.4.0-rc.2 <0.5.0' },
    exports: { '.': './index.js', './package.json': './package.json' },
    files: ['index.js', 'cordis.patch.yml', 'icon.svg', 'locale'],
    dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
  }
  write(join(root, 'packages/demo/package.json'), JSON.stringify(pkg, null, 2) + '\n')
  write(join(root, 'packages/demo/cordis.patch.yml'), "- insert:\n    - id: demo\n      name: '@caleee/demo'\n")
  write(join(root, 'packages/demo/index.js'), "export const name = 'demo'\nexport function apply() {}\n")
  write(join(root, 'packages/demo/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"></svg>\n')
  write(join(root, 'packages/demo/locale/en.json'), JSON.stringify({ meta: { title: 'Demo', description: 'Demo plugin' } }))
  write(join(root, 'packages/demo/locale/zh.json'), JSON.stringify({ meta: { title: '演示', description: '演示插件' } }))
  write(join(root, 'packages/demo/README.md'), '# demo\n')
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Release Test')
  git(root, 'config', 'user.email', 'release-test@example.invalid')
  git(root, 'add', '--', '.')
  git(root, 'commit', '-q', '-m', 'chore: 初始化测试仓库')
  const initialState = git(root, 'rev-parse', 'HEAD')

  let tag = null
  if (released) {
    tag = legacy ? 'v0.1.0' : '@caleee/demo@0.1.0'
    const labels = legacy ? '0.1.0' : '@caleee/demo@0.1.0'
    const index = JSON.parse(readFileSync(join(root, 'market/index.json'), 'utf8'))
    index.plugins.push({
      name: '@caleee/demo',
      title: { en: 'Demo', zh: '演示' },
      description: { en: 'Demo plugin', zh: '演示插件' },
      icon: 'data:image/svg+xml;base64,PHN2Zy8+',
      author: 'caleee',
      homepage: 'https://github.com/caleee/test-repo/tree/main/packages/demo#readme',
      repository: { url: 'https://github.com/caleee/test-repo', directory: 'packages/demo' },
      metadata: { category: 'workflow', keywords: ['dsh', 'demo'], labels: [] },
      versions: [{
        version: '0.1.0',
        publishTimestamp: 1000,
        source: { type: 'git', url: config.gitUrl, commit: initialState, path: 'packages/demo' },
        engines: { dsh: '>=0.4.0-rc.2 <0.5.0' },
      }],
    })
    write(join(root, 'market/index.json'), JSON.stringify(index, null, 2) + '\n')
    write(join(root, 'CHANGELOG.md'), `# Changelog\n\n## [Unreleased]\n\n## [${labels}] - 2026-01-01\n\n### Added\n\n- initial\n`)
    git(root, 'add', '--', 'market/index.json', 'CHANGELOG.md')
    git(root, 'commit', '-q', '-m', 'chore(release): 发布 0.1.0')
    git(root, 'tag', '-a', tag, '-m', `${tag} — 发布 @caleee/demo 0.1.0`, initialState)
  }
  return {
    root, config, tag,
    run: (args, env) => runNode(root, RELEASE, args, env),
    check: (args, env) => runNode(root, CHECK, args, env),
    commit: (message, files) => {
      for (const [rel, content] of Object.entries(files)) write(join(root, rel), content)
      git(root, 'add', '--', ...Object.keys(files))
      git(root, 'commit', '-q', '-m', message)
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

/**
 * Add a self-use plugin (`private: true`, never in the market index) to a temp repo.
 * released=true creates a tagged 0.1.0 with a matching CHANGELOG entry.
 */
function addPrivatePlugin(repo, { version = '0.1.0', released = true, changelogHeading = true } = {}) {
  const pkg = {
    name: '@caleee/internal-demo',
    version,
    private: true,
    type: 'module',
    description: 'Internal demo plugin',
    license: 'MIT',
    author: 'caleee',
    icon: './icon.svg',
    engines: { dsh: '>=0.4.0-rc.2 <0.5.0' },
    dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
  }
  write(join(repo.root, 'packages/internal-demo/package.json'), JSON.stringify(pkg, null, 2) + '\n')
  write(join(repo.root, 'packages/internal-demo/cordis.patch.yml'), "- insert:\n    - id: internal-demo\n      name: '@caleee/internal-demo'\n")
  write(join(repo.root, 'packages/internal-demo/index.js'), "export const name = 'internal-demo'\nexport function apply() {}\n")
  write(join(repo.root, 'packages/internal-demo/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36"></svg>\n')
  write(join(repo.root, 'packages/internal-demo/locale/en.json'), JSON.stringify({ meta: { title: 'Internal', description: 'Internal plugin' } }))
  write(join(repo.root, 'packages/internal-demo/README.md'), '# internal\n')
  if (changelogHeading) {
    const changelog = readFileSync(join(repo.root, 'CHANGELOG.md'), 'utf8')
    writeFileSync(
      join(repo.root, 'CHANGELOG.md'),
      changelog.replace('## [Unreleased]\n', `## [Unreleased]\n\n## [@caleee/internal-demo@${version}] - 2026-01-01\n\n### Added\n\n- internal\n`),
    )
  }
  git(repo.root, 'add', '--', 'packages/internal-demo', 'CHANGELOG.md')
  git(repo.root, 'commit', '-q', '-m', 'feat(internal): 新增自用插件')
  if (released) {
    const tag = `@caleee/internal-demo@${version}`
    git(repo.root, 'tag', '-a', tag, '-m', `${tag} — 发布 @caleee/internal-demo ${version}`)
  }
}

test('CLI plan: docs-only feat stays patch; code feat bumps minor; explicit flags work', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  // repo-level feat commit whose plugin-dir change is only README.md → patch
  repo.commit('feat(release): 仓库级工具调整', {
    'packages/demo/README.md': '# demo\n\nUpdated docs.\n',
    'scripts/tool.mjs': 'export {}\n',
  })
  let r = repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json'])
  assert.equal(r.status, 0, r.stderr)
  let plan = parseJsonOutput(r)
  assert.equal(plan.bump, 'patch')
  assert.equal(plan.nextVersion, '0.1.1')
  assert.deepEqual(plan.changedFiles, ['packages/demo/README.md'])
  assert.equal(Object.hasOwn(plan, 'latestRelease'), false)
  assert.equal(Object.hasOwn(plan, 'latestTag'), false)
  assert.match(plan.changelogBody, /仓库级工具调整/)

  // real code feat → minor
  repo.commit('feat: 新增演示能力', { 'packages/demo/index.js': "export const name = 'demo'\nexport const feature = true\n" })
  r = repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json'])
  plan = parseJsonOutput(r)
  assert.equal(plan.bump, 'minor')
  assert.equal(plan.nextVersion, '0.2.0')
  assert.deepEqual(plan.changedFiles.sort(), ['packages/demo/README.md', 'packages/demo/index.js'])

  // explicit version / bump
  assert.equal(parseJsonOutput(repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json', '--version', '0.2.5'])).nextVersion, '0.2.5')
  assert.equal(parseJsonOutput(repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json', '--bump', 'major'])).nextVersion, '1.0.0')
})

test('CLI plan --llm falls back to deterministic plan when the endpoint is unreachable', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const r = repo.run(['plan', '--plugin', '@caleee/demo', '--llm', '--json'], { RELEASE_LLM_API_BASE: 'http://127.0.0.1:1/v1', RELEASE_LLM_MODEL: 'test-model' })
  assert.equal(r.status, 0, r.stderr)
  const plan = parseJsonOutput(r)
  assert.equal(plan.nextVersion, '0.1.1')
  assert.equal(plan.llm.used, false)
  assert.ok(plan.llm.error)
  assert.match(plan.changelogBody, /更新 README/)
})

test('CLI guards: --llm + --notes-file conflict, publish --json, invalid version, missing files', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  writeFileSync(join(repo.root, 'notes.md'), '- 手工 notes\n')
  let r = repo.run(['plan', '--plugin', '@caleee/demo', '--llm', '--notes-file', 'notes.md'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /不能同时使用/)
  r = repo.run(['publish', '--plugin', '@caleee/demo', '--json'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /--json 仅用于 plan/)
  r = repo.run(['plan', '--plugin', '@caleee/demo', '--version', '0.1.0'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /必须大于当前包版本/)
  r = repo.run(['plan', '--plugin', '@caleee/demo', '--notes-file', 'missing.md'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /无法读取.*notes-file/)
})

test('CLI publish --dry-run previews without writing; dirty worktree is rejected before any write; duplicate tag rejected', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const headBefore = git(repo.root, 'rev-parse', 'HEAD')

  let r = repo.run(['publish', '--plugin', '@caleee/demo', '--version', '0.1.1', '--dry-run'])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /"dryRun": true/)
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), headBefore)
  assert.equal(git(repo.root, 'tag', '--list').split('\n').filter(Boolean).length, 1)
  assert.equal(JSON.parse(readFileSync(join(repo.root, 'packages/demo/package.json'), 'utf8')).version, '0.1.0')

  // dirty worktree
  writeFileSync(join(repo.root, 'packages/demo/README.md'), '# demo\n\nDirty\n')
  r = repo.run(['publish', '--plugin', '@caleee/demo', '--version', '0.1.1'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /工作区不干净/)
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), headBefore)

  // duplicate tag (repo clean again)
  git(repo.root, 'checkout', '--', 'packages/demo/README.md')
  git(repo.root, 'tag', '-a', '@caleee/demo@0.1.1', '-m', 'pre-existing')
  r = repo.run(['publish', '--plugin', '@caleee/demo', '--version', '0.1.1'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /已存在/)
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), headBefore)
  assert.equal(JSON.parse(readFileSync(join(repo.root, 'packages/demo/package.json'), 'utf8')).version, '0.1.0')
})

test('CLI publish end-to-end (--no-push --skip-release): commits, tag, market index, tarball and strict check', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const r = repo.run(['publish', '--plugin', '@caleee/demo', '--version', '0.1.1', '--no-push', '--skip-release'])
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const result = parseJsonOutput(r)
  assert.equal(result.ok, true)
  assert.equal(result.version, '0.1.1')
  assert.equal(result.tag, '@caleee/demo@0.1.1')
  assert.equal(result.pushed, false)
  assert.match(result.tarballName, /demo-0\.1\.1\.tgz/)
  assert.match(result.tarballSha256, /^[0-9a-f]{64}$/)
  assert.equal(result.tarballKept, false)
  assert.equal(existsSync(result.tarball), false)
  assert.equal(JSON.parse(readFileSync(join(repo.root, 'packages/demo/package.json'), 'utf8')).version, '0.1.1')
  assert.match(readFileSync(join(repo.root, 'CHANGELOG.md'), 'utf8'), /## \[@caleee\/demo@0\.1\.1\] - \d{4}-\d{2}-\d{2}/)
  const market = JSON.parse(readFileSync(join(repo.root, 'market/index.json'), 'utf8'))
  const entry = market.plugins[0]
  assert.equal(entry.name, '@caleee/demo')
  assert.equal(entry.versions[0].version, '0.1.1')
  assert.equal(entry.versions[0].source.commit, result.releaseCommit)
  assert.deepEqual(entry.versions.map((v) => v.version), ['0.1.1', '0.1.0'])
  assert.equal(git(repo.root, 'tag', '--list').split('\n').filter(Boolean).length, 2)
  const subjects = git(repo.root, 'log', '-2', '--format=%s').split('\n')
  assert.deepEqual(subjects, ['chore(market): 发布 0.1.1', 'chore(release): 发布 0.1.1'])
  const check = repo.check(['--strict', '--json'])
  assert.equal(check.status, 0, check.stdout)
  const parsed = parseJsonOutput(check)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.plugins[0].published, true)
  assert.equal(parsed.plugins[0].tag, '@caleee/demo@0.1.1')
})

test('release-check: canonical + legacy released repos pass strict; moved tag fails; unreleased multi-plugin warns non-strict and fails strict', (t) => {
  // canonical released repo
  const canonical = makeRepo({ released: true })
  t.after(canonical.cleanup)
  let r = canonical.check(['--strict', '--json'])
  assert.equal(r.status, 0, r.stdout)
  let out = parseJsonOutput(r)
  assert.equal(out.ok, true)
  assert.equal(out.plugins[0].published, true)
  assert.equal(out.plugins[0].tag, '@caleee/demo@0.1.0')
  // moving the release tag away from the market source.commit must fail
  git(canonical.root, 'tag', '-f', '@caleee/demo@0.1.0', 'HEAD')
  r = canonical.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.equal(out.ok, false)
  assert.ok(out.errors.some((e) => /tag @caleee\/demo@0\.1\.0 指向/.test(e)))

  // legacy v0.1.0 + [0.1.0] heading
  const legacy = makeRepo({ released: true, legacy: true })
  t.after(legacy.cleanup)
  r = legacy.check(['--strict', '--json'])
  assert.equal(r.status, 0, r.stdout)
  out = parseJsonOutput(r)
  assert.equal(out.ok, true)
  assert.equal(out.plugins[0].tag, 'v0.1.0')

  // multi-plugin: second plugin not yet released
  const multi = makeRepo({ released: true })
  t.after(multi.cleanup)
  const other = {
    name: '@caleee/other', version: '0.1.0', type: 'module', description: 'Other', license: 'MIT', icon: './icon.svg',
    engines: { dsh: '>=0.4.0-rc.2 <0.5.0' }, dsh: { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } },
  }
  write(join(multi.root, 'packages/other/package.json'), JSON.stringify(other, null, 2) + '\n')
  write(join(multi.root, 'packages/other/cordis.patch.yml'), "- insert:\n    - id: other\n      name: '@caleee/other'\n")
  write(join(multi.root, 'packages/other/icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n')
  write(join(multi.root, 'packages/other/locale/en.json'), JSON.stringify({ meta: { title: 'Other', description: 'Other plugin' } }))
  write(join(multi.root, 'packages/other/README.md'), '# other\n')
  git(multi.root, 'add', '--', 'packages/other')
  git(multi.root, 'commit', '-q', '-m', 'feat(other): 新增 other 插件')
  r = multi.check(['--json'])
  assert.equal(r.status, 0, r.stdout)
  out = parseJsonOutput(r)
  assert.equal(out.ok, true)
  assert.ok(out.warnings.some((w) => /@caleee\/other.*缺少插件条目/.test(w)))
  assert.ok(out.warnings.some((w) => /@caleee\/other.*缺少版本 0\.1\.0/.test(w)))
  r = multi.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.equal(out.ok, false)
  assert.ok(out.errors.some((e) => /@caleee\/other.*缺少插件条目/.test(e)))
})

test('CLI guards: --plan conflicts, wrong plugin plan, non-default branch, missing engines.dsh', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const headBefore = git(repo.root, 'rev-parse', 'HEAD')
  const planPath = join(repo.root, 'plan.json')
  writeFileSync(planPath, JSON.stringify({
    plugin: { name: '@caleee/demo', dir: 'packages/demo', version: '0.1.0' },
    currentVersion: '0.1.0', nextVersion: '0.1.1', bump: 'patch', tag: '@caleee/demo@0.1.1',
    changelogBody: '- 更新 README', llm: { used: false },
  }))

  let r = repo.run(['publish', '--plugin', '@caleee/demo', '--plan', 'plan.json', '--llm'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /--plan 与 --llm 不能同时使用/)
  r = repo.run(['publish', '--plugin', '@caleee/demo', '--plan', 'plan.json', '--notes-file', 'notes.md'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /--plan 与 --notes-file 不能同时使用/)

  const wrongPath = join(repo.root, 'wrong-plan.json')
  writeFileSync(wrongPath, JSON.stringify({ ...JSON.parse(readFileSync(planPath, 'utf8')), plugin: { name: '@caleee/other', dir: 'packages/other', version: '0.1.0' } }))
  r = repo.run(['publish', '--plugin', '@caleee/demo', '--plan', 'wrong-plan.json'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /不属于插件/)

  // local publish on a non-default branch must be rejected before any write
  git(repo.root, 'checkout', '-q', '-b', 'feature')
  r = repo.run(['publish', '--plugin', '@caleee/demo', '--version', '0.1.1', '--no-push', '--skip-release'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /必须在默认分支 main/)
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), headBefore)
  git(repo.root, 'checkout', '-q', 'main')

  // missing engines.dsh fails early in plan
  const pkgPath = join(repo.root, 'packages/demo/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  delete pkg.engines
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  git(repo.root, 'add', '--', 'packages/demo/package.json')
  git(repo.root, 'commit', '-q', '-m', 'chore: 移除 engines 测试')
  r = repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /缺少 engines\.dsh/)
})

test('CLI plan falls back to the latest plugin tag when package version is bumped ahead of release', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  const pkgPath = join(repo.root, 'packages/demo/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.version = '0.2.0'
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  git(repo.root, 'add', '--', 'packages/demo/package.json')
  git(repo.root, 'commit', '-q', '-m', 'chore: 预置下一版本号')
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const r = repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json'])
  assert.equal(r.status, 0, r.stderr)
  const plan = parseJsonOutput(r)
  assert.equal(plan.currentVersion, '0.2.0')
  assert.equal(plan.baseTag, '@caleee/demo@0.1.0')
  assert.equal(plan.nextVersion, '0.2.1')
  assert.ok(plan.changedFiles.includes('packages/demo/README.md'))
})

test('CLI plan --json --out writes both stdout and a plan file', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const r = repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm', '--json', '--out', 'out/plan.json'])
  assert.equal(r.status, 0, r.stderr)
  const printed = parseJsonOutput(r)
  const written = JSON.parse(readFileSync(join(repo.root, 'out/plan.json'), 'utf8'))
  assert.equal(printed.nextVersion, '0.1.1')
  assert.deepEqual(written, printed)
})

test('CLI plan with corrupt release.config.json fails with a friendly error and no stack', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  writeFileSync(join(repo.root, 'release.config.json'), '{ not valid json')
  const r = repo.run(['plan', '--plugin', '@caleee/demo', '--no-llm'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /无法读取或解析 release\.config\.json/)
  assert.doesNotMatch(r.stderr, /\n\s+at /)
})

test('CLI publish --plan still enforces engines.dsh before writing', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  repo.commit('docs: 更新 README', { 'packages/demo/README.md': '# demo\n\nMore docs.\n' })
  const planPath = join(mkdtempSync(join(tmpdir(), 'dsh-plan-')), 'plan.json')
  t.after(() => rmSync(dirname(planPath), { recursive: true, force: true }))
  writeFileSync(planPath, JSON.stringify({
    plugin: { name: '@caleee/demo', dir: 'packages/demo', version: '0.1.0' },
    currentVersion: '0.1.0', nextVersion: '0.1.1', bump: 'patch', tag: '@caleee/demo@0.1.1',
    changelogBody: '- 更新 README', llm: { used: false },
  }))
  const pkgPath = join(repo.root, 'packages/demo/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  delete pkg.engines
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  git(repo.root, 'add', '--', 'packages/demo/package.json')
  git(repo.root, 'commit', '-q', '-m', 'chore: 移除 engines 测试')
  const headBefore = git(repo.root, 'rev-parse', 'HEAD')
  const r = repo.run(['publish', '--plugin', '@caleee/demo', '--plan', planPath])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /缺少 engines\.dsh/)
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), headBefore)
  assert.equal(JSON.parse(readFileSync(pkgPath, 'utf8')).version, '0.1.0')
})

test('release-check: self-use plugin passes strict with tag+changelog, stays out of market, and rejects tampering', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  addPrivatePlugin(repo, { released: true })
  let r = repo.check(['--strict', '--json'])
  assert.equal(r.status, 0, r.stdout)
  let out = parseJsonOutput(r)
  assert.equal(out.ok, true)
  const internal = out.plugins.find((entry) => entry.plugin === '@caleee/internal-demo')
  assert.equal(internal.type, 'private')
  assert.equal(internal.published, true)
  assert.equal(internal.tag, '@caleee/internal-demo@0.1.0')
  assert.equal(out.plugins.find((entry) => entry.plugin === '@caleee/demo').type, 'market')
  r = repo.check(['--strict'])
  assert.equal(r.status, 0, r.stdout)
  assert.match(r.stdout, /@caleee\/internal-demo: 0\.1\.0 已发布（最近已发布 0\.1\.0）/)
  const market = JSON.parse(readFileSync(join(repo.root, 'market/index.json'), 'utf8'))
  assert.equal(market.plugins.some((entry) => entry.name === '@caleee/internal-demo'), false)

  // A new self-use plugin without a release tag: non-strict warns, strict fails.
  const pending = makeRepo({ released: true })
  t.after(pending.cleanup)
  addPrivatePlugin(pending, { released: false, changelogHeading: false })
  r = pending.check(['--json'])
  assert.equal(r.status, 0, r.stdout)
  out = parseJsonOutput(r)
  assert.ok(out.warnings.some((w) => /@caleee\/internal-demo@0\.1\.0 尚未发布（尚无 release tag）/.test(w)))
  assert.ok(out.warnings.some((w) => /@caleee\/internal-demo.*缺少版本 0\.1\.0/.test(w)))
  r = pending.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.ok(out.errors.some((e) => /@caleee\/internal-demo@0\.1\.0 尚未发布/.test(e)))
  // A tag whose commit has no matching CHANGELOG section is rejected at the tag anchor
  // even after HEAD gets the section later.
  git(pending.root, 'tag', '-a', '@caleee/internal-demo@0.1.0', '-m', 'tag without changelog')
  writeFileSync(
    join(pending.root, 'CHANGELOG.md'),
    readFileSync(join(pending.root, 'CHANGELOG.md'), 'utf8').replace('## [Unreleased]\n', '## [Unreleased]\n\n## [@caleee/internal-demo@0.1.0] - 2026-01-01\n\n### Added\n\n- internal\n'),
  )
  git(pending.root, 'add', '--', 'CHANGELOG.md')
  git(pending.root, 'commit', '-q', '-m', 'docs: 补写版本章节用于测试')
  r = pending.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.ok(out.errors.some((e) => /tag @caleee\/internal-demo@0\.1\.0 下的 CHANGELOG\.md 缺少该版本的条目/.test(e)))

  // Self-use plugins must never leak into the market index.
  const leaked = makeRepo({ released: true })
  t.after(leaked.cleanup)
  addPrivatePlugin(leaked, { released: true })
  const leakedMarket = JSON.parse(readFileSync(join(leaked.root, 'market/index.json'), 'utf8'))
  leakedMarket.plugins.push({ name: '@caleee/internal-demo', versions: [] })
  writeFileSync(join(leaked.root, 'market/index.json'), JSON.stringify(leakedMarket, null, 2) + '\n')
  git(leaked.root, 'add', '--', 'market/index.json')
  git(leaked.root, 'commit', '-q', '-m', 'chore: 泄漏自用插件到市场')
  r = leaked.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.ok(out.errors.some((e) => /自用型插件（private: true）不应出现在/.test(e)))

  // A release tag whose commit carries a different version must fail.
  const tampered = makeRepo({ released: true })
  t.after(tampered.cleanup)
  addPrivatePlugin(tampered, { released: true })
  const pkgPath = join(tampered.root, 'packages/internal-demo/package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.version = '0.2.0'
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  git(tampered.root, 'add', '--', 'packages/internal-demo/package.json')
  git(tampered.root, 'commit', '-q', '-m', 'chore: 篡改版本用于测试')
  git(tampered.root, 'tag', '-f', '@caleee/internal-demo@0.1.0', 'HEAD')
  r = tampered.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.ok(out.errors.some((e) => /tag @caleee\/internal-demo@0\.1\.0 下的包版本是 0\.2\.0/.test(e)))

  // engines.dsh in the tagged package must match the current package.
  const engines = makeRepo({ released: true })
  t.after(engines.cleanup)
  addPrivatePlugin(engines, { released: true })
  const enginesPath = join(engines.root, 'packages/internal-demo/package.json')
  const enginesPkg = JSON.parse(readFileSync(enginesPath, 'utf8'))
  enginesPkg.engines.dsh = '>=0.5.0 <0.6.0'
  writeFileSync(enginesPath, JSON.stringify(enginesPkg, null, 2) + '\n')
  git(engines.root, 'add', '--', 'packages/internal-demo/package.json')
  git(engines.root, 'commit', '-q', '-m', 'chore: 修改 engines 用于测试')
  r = engines.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.ok(out.errors.some((e) => /tag @caleee\/internal-demo@0\.1\.0 下 engines\.dsh .* 与当前包不一致/.test(e)))

  // A tag whose commit carries a different package name must fail.
  const renamed = makeRepo({ released: true })
  t.after(renamed.cleanup)
  addPrivatePlugin(renamed, { released: false })
  const renamedPkgPath = join(renamed.root, 'packages/internal-demo/package.json')
  const renamedPkg = JSON.parse(readFileSync(renamedPkgPath, 'utf8'))
  renamedPkg.name = '@caleee/old-internal-demo'
  writeFileSync(renamedPkgPath, JSON.stringify(renamedPkg, null, 2) + '\n')
  git(renamed.root, 'add', '--', 'packages/internal-demo/package.json')
  git(renamed.root, 'commit', '-q', '-m', 'chore: 临时改包名用于测试')
  git(renamed.root, 'tag', '-a', '@caleee/internal-demo@0.1.0', '-m', 'tag with old package name')
  renamedPkg.name = '@caleee/internal-demo'
  writeFileSync(renamedPkgPath, JSON.stringify(renamedPkg, null, 2) + '\n')
  git(renamed.root, 'add', '--', 'packages/internal-demo/package.json')
  git(renamed.root, 'commit', '-q', '-m', 'chore: 恢复包名')
  r = renamed.check(['--strict', '--json'])
  assert.notEqual(r.status, 0)
  out = parseJsonOutput(r)
  assert.ok(out.errors.some((e) => /tag @caleee\/internal-demo@0\.1\.0 下的包名是 @caleee\/old-internal-demo/.test(e)))
})

test('CLI publish self-use end-to-end: no market update or commit; strict check passes', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  addPrivatePlugin(repo, { released: true })
  repo.commit('docs: 更新内部插件说明', { 'packages/internal-demo/README.md': '# internal\n\nMore.\n' })
  const marketBefore = readFileSync(join(repo.root, 'market/index.json'), 'utf8')

  let r = repo.run(['plan', '--plugin', '@caleee/internal-demo', '--no-llm', '--json'])
  assert.equal(r.status, 0, r.stderr)
  let plan = parseJsonOutput(r)
  assert.equal(plan.type, 'private')
  assert.equal(plan.marketLatest, null)
  assert.equal(plan.latestRelease, '0.1.0')
  assert.equal(plan.latestTag, '@caleee/internal-demo@0.1.0')
  assert.equal(plan.baseTag, '@caleee/internal-demo@0.1.0')
  assert.equal(plan.bump, 'patch')
  assert.equal(plan.nextVersion, '0.1.1')
  assert.deepEqual(plan.changedFiles, ['packages/internal-demo/README.md'])

  r = repo.run(['publish', '--plugin', '@caleee/internal-demo', '--version', '0.1.1', '--no-push', '--skip-release'])
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  const result = parseJsonOutput(r)
  assert.equal(result.ok, true)
  assert.equal(result.type, 'private')
  assert.equal(result.marketCommit, null)
  assert.equal(result.marketIndex, null)
  assert.equal(result.publishedToMarket, false)
  assert.match(result.tarballName, /internal-demo-0\.1\.1\.tgz/)
  assert.equal(JSON.parse(readFileSync(join(repo.root, 'packages/internal-demo/package.json'), 'utf8')).version, '0.1.1')
  assert.equal(readFileSync(join(repo.root, 'market/index.json'), 'utf8'), marketBefore)
  assert.match(git(repo.root, 'log', '-1', '--format=%s'), /^chore\(release\): 发布 0\.1\.1$/)
  assert.equal(git(repo.root, 'tag', '--list', '@caleee/internal-demo@0.1.1'), '@caleee/internal-demo@0.1.1')

  const check = repo.check(['--strict', '--json'])
  assert.equal(check.status, 0, check.stdout)
  const out = parseJsonOutput(check)
  assert.equal(out.ok, true)
  assert.equal(out.plugins.find((entry) => entry.plugin === '@caleee/internal-demo').published, true)

  r = repo.run(['plan', '--plugin', '@caleee/internal-demo', '--no-llm', '--json'])
  assert.equal(r.status, 0, r.stderr)
  plan = parseJsonOutput(r)
  assert.equal(plan.latestRelease, '0.1.1')
  assert.equal(plan.latestTag, '@caleee/internal-demo@0.1.1')
  assert.equal(plan.nextVersion, '0.1.2')

  // Deleting the current version section at HEAD must fail even when the tag commit still has it.
  const clPath = join(repo.root, 'CHANGELOG.md')
  writeFileSync(clPath, readFileSync(clPath, 'utf8').replace('## [@caleee/internal-demo@0.1.1]', '## [@caleee/internal-demo@0.1.1-removed]'))
  git(repo.root, 'add', '--', 'CHANGELOG.md')
  git(repo.root, 'commit', '-q', '-m', 'docs: 删除 HEAD 版本章节用于测试')
  const missingHead = repo.check(['--strict', '--json'])
  assert.notEqual(missingHead.status, 0)
  const missingOut = parseJsonOutput(missingHead)
  assert.ok(missingOut.errors.some((e) => /@caleee\/internal-demo: CHANGELOG\.md 缺少版本 0\.1\.1 的条目/.test(e)))

  // Moving the release tag to a later same-version docs commit is rejected by the bump anchor.
  repo.commit('docs: 发布后的文档变更', { 'packages/internal-demo/README.md': '# internal\n\nAfter release.\n' })
  git(repo.root, 'tag', '-f', '@caleee/internal-demo@0.1.1', 'HEAD')
  const moved = repo.check(['--strict', '--json'])
  assert.notEqual(moved.status, 0)
  const movedOut = parseJsonOutput(moved)
  assert.ok(movedOut.errors.some((e) => /tag @caleee\/internal-demo@0\.1\.1 所在 commit 未变更包版本/.test(e)))
})

test('release-check: a self-use-only repo may omit market/index.json entirely', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  addPrivatePlugin(repo, { released: true })
  rmSync(join(repo.root, 'packages/demo'), { recursive: true, force: true })
  rmSync(join(repo.root, 'market/index.json'), { force: true })
  git(repo.root, 'add', '--', 'packages/demo', 'market/index.json')
  git(repo.root, 'commit', '-q', '-m', 'chore: 仅保留自用插件与无市场索引')
  const r = repo.check(['--strict', '--json'])
  assert.equal(r.status, 0, r.stdout)
  const out = parseJsonOutput(r)
  assert.equal(out.ok, true)
  assert.equal(out.plugins.length, 1)
  assert.equal(out.plugins[0].type, 'private')
  assert.equal(out.plugins[0].published, true)
})

test('CLI guards: self-use publish rejects market leakage and plan enforces the latest release tag', (t) => {
  const repo = makeRepo({ released: true })
  t.after(repo.cleanup)
  addPrivatePlugin(repo, { released: true })

  git(repo.root, 'tag', '-a', '@caleee/internal-demo@0.2.0', '-m', 'future release')
  let r = repo.run(['plan', '--plugin', '@caleee/internal-demo', '--no-llm', '--version', '0.1.5'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /必须大于最近已发布版本 0\.2\.0/)
  git(repo.root, 'tag', '-d', '@caleee/internal-demo@0.2.0')

  const marketPath = join(repo.root, 'market/index.json')
  const market = JSON.parse(readFileSync(marketPath, 'utf8'))
  market.plugins.push({ name: '@caleee/internal-demo', versions: [] })
  writeFileSync(marketPath, JSON.stringify(market, null, 2) + '\n')
  git(repo.root, 'add', '--', 'market/index.json')
  git(repo.root, 'commit', '-q', '-m', 'chore: 测试市场泄漏')
  const headBefore = git(repo.root, 'rev-parse', 'HEAD')
  r = repo.run(['publish', '--plugin', '@caleee/internal-demo', '--version', '0.1.1'])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /自用型插件.*不应出现在/)
  assert.equal(git(repo.root, 'rev-parse', 'HEAD'), headBefore)
})
