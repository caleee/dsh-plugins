import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  DEFAULT_CONFIG, docsRootOf, flattenConfig, formatDrift, formatLint, isPathWithin,
  isProjectEnabled, lintBudget, lintLinks, lintOrphans, lintSemantic, loadWikiConfig,
  normalizeEnabledProjects, parseToml, resolveWikiRoot, runDrift, runLint, skipPath,
} from '../lib.js'

function tmp(t, label = 'llm-wiki-lib-') {
  const dir = mkdtempSync(join(tmpdir(), label))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function put(root, rel, text = '# x\n') {
  const file = join(root, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, text)
  return file
}

test('parseToml handles tables, arrays, comments, strings, inline tables and [[array]]', () => {
  const doc = parseToml(`
    # leading
    [site]
    root = "docs"  # trailing
    title = "a # not comment"
    [lint]
    max_children = 24
    broken_links = true
    ignore = [
      "archive",  # comment
      "raw/research/approval-flow/materials", # comma-bearing comments are ignored
    ]
    [meta]
    inline = { a = 1, b = "x,y" }
    [[drift.watch]]
    upstream = "ext-repos/pm/a"
    analysis = "docs/pm/a"
    [[drift.watch]]
    upstream = "ext-repos/pm/b"
    analysis = "docs/pm/b"
    paths = ["src", "lib"]
  `)
  assert.equal(doc.site.root, 'docs')
  assert.equal(doc.site.title, 'a # not comment')
  assert.equal(doc.lint.max_children, 24)
  assert.equal(doc.lint.broken_links, true)
  assert.deepEqual(doc.lint.ignore, ['archive', 'raw/research/approval-flow/materials'])
  assert.deepEqual(doc.meta.inline, { a: 1, b: 'x,y' })
  assert.equal(doc.drift.watch.length, 2)
  assert.deepEqual(doc.drift.watch[1].paths, ['src', 'lib'])
})

test('parseToml rejects malformed lines', () => {
  assert.throws(() => parseToml('[site]\nroot = "docs"\nnot a key value'), /invalid TOML line|unterminated/)
})

test('flattenConfig maps tables to dotted keys', () => {
  assert.deepEqual(flattenConfig({ site: { root: 'docs' }, lint: { ignore: ['a'] }, x: 1 }), {
    'site.root': 'docs',
    'lint.ignore': ['a'],
    x: 1,
  })
})

test('loadWikiConfig defaults, overrides and .vitepress auto-ignore', (t) => {
  const root = tmp(t)
  const defaults = loadWikiConfig(root)
  assert.equal(defaults.exists, false)
  assert.equal(defaults.config['site.root'], 'docs')
  assert.equal(defaults.config['lint.orphans'], false)
  assert.equal(defaults.config['lint.semantic'], false)
  assert.equal(defaults.config['lint.max_children'], 24)
  assert.ok(defaults.config['lint.ignore'].includes('.vitepress'))
  assert.deepEqual(defaults.watches, [])
  assert.equal(defaults.parseError, null)

  writeFileSync(join(root, '.llm-wiki.toml'), `
    [site]
    root = "kb"
    [lint]
    max_children = 3
    ignore = ["vendor", "raw/specials"]
    orphans = true
    [[drift.watch]]
    upstream = "up"
    analysis = "kb/analysis"
  `)
  const loaded = loadWikiConfig(root)
  assert.equal(loaded.exists, true)
  assert.equal(loaded.config['site.root'], 'kb')
  assert.equal(loaded.config['lint.max_children'], 3)
  assert.deepEqual(loaded.config['lint.ignore'], ['vendor', 'raw/specials', '.vitepress'])
  assert.equal(loaded.config['lint.orphans'], true)
  assert.equal(loaded.watches.length, 1)
  assert.equal(loaded.watches[0].upstream, 'up')
  assert.equal(docsRootOf(root, loaded.config), resolve(root, 'kb'))
})

test('loadWikiConfig reports malformed TOML without throwing', (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot = [\n')
  const loaded = loadWikiConfig(root)
  assert.ok(loaded.parseError)
  assert.equal(loaded.config['site.root'], 'docs')
  assert.deepEqual(loaded.watches, [])
})

test('resolveWikiRoot prefers a distant .llm-wiki.toml over a nearer nested .git', (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'sub', 'deep'), { recursive: true })
  mkdirSync(join(root, 'sub', '.git'))
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot="docs"\n')
  assert.equal(resolveWikiRoot(join(root, 'sub', 'deep')), realpathSync(root))
  // without an explicit config the nearest .git is the fallback
  const root2 = tmp(t)
  mkdirSync(join(root2, 'sub', '.git'), { recursive: true })
  assert.equal(resolveWikiRoot(join(root2, 'sub')), realpathSync(join(root2, 'sub')))
})

test('skipPath matches a single path segment anywhere and a subpath prefix', () => {
  const config = { ...DEFAULT_CONFIG, 'lint.ignore': ['archive', 'AGENTS.md', 'raw/research/materials', '.vitepress'] }
  assert.equal(skipPath('archive/a.md', config), true)
  assert.equal(skipPath('x/archive/a.md', config), true)
  assert.equal(skipPath('docs/AGENTS.md', config), true)
  assert.equal(skipPath('raw/research/materials/a.md', config), true)
  assert.equal(skipPath('raw/other.md', config), false)
  assert.equal(skipPath('archived/a.md', config), false)
})

test('lintBudget enforces P1, ignores hidden children and ignored subdirectories', (t) => {
  const root = tmp(t)
  const docs = join(root, 'docs')
  for (const name of ['a.md', 'b.md', 'c.md', 'AGENTS.md', '.hidden.md']) put(docs, name)
  mkdirSync(join(docs, '.hidden-dir'))
  mkdirSync(join(docs, 'archive'), { recursive: true })
  for (const name of ['x.md', 'y.md', 'z.md', 'w.md']) put(docs, `archive/${name}`)
  const config = { ...DEFAULT_CONFIG, 'lint.ignore': ['archive'] }
  const problems = lintBudget(docs, config, 3)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /^\[P1\] \. 直接子项 4 > 3（需分组）$/)
  assert.deepEqual(lintBudget(docs, config, 4), [])
})

test('lintLinks reports broken relative links and ignores external, anchor, root and query links', (t) => {
  const root = tmp(t)
  const files = [
    { abs: put(root, 'index.md', '# 首页\n[ok](guide/a.md) [bad](missing.md) [ext](https://x.test) [anchor](#x) [root](/x) [q](guide/a.md?x=1)\n'), rel: 'index.md' },
    { abs: put(root, 'guide/a.md', '# A\n[up](../index.md) [self](a.md#top)\n'), rel: 'guide/a.md' },
  ]
  const problems = lintLinks(root, files)
  assert.deepEqual(problems, ['[断链] index.md → missing.md'])
})

test('lintSemantic fires only at three or more stale markers', (t) => {
  const root = tmp(t)
  const one = { abs: put(root, 'one.md', '# a\nTODO 待确认\n'), rel: 'one.md' }
  const three = { abs: put(root, 'three.md', '# b\nTODO FIXME 过期\n'), rel: 'three.md' }
  assert.deepEqual(lintSemantic(root, [one]), [])
  assert.deepEqual(lintSemantic(root, [one, three]), ['[过时] three.md 含 3 处待确认/过期标记（应清理或转成开放项）'])
})

test('lintOrphans checks the page link graph, skipping index and AGENTS/CLAUDE pages', (t) => {
  const root = tmp(t)
  const files = [
    { abs: put(root, 'index.md', '# 首页\n见 [linked](linked.md)\n'), rel: 'index.md' },
    { abs: put(root, 'linked.md', '# linked\n'), rel: 'linked.md' },
    { abs: put(root, 'orphan.md', '# orphan\n'), rel: 'orphan.md' },
    { abs: put(root, 'AGENTS.md', '# agents\n'), rel: 'AGENTS.md' },
    { abs: put(root, 'CLAUDE.md', '# claude\n'), rel: 'CLAUDE.md' },
  ]
  const problems = lintOrphans(root, files)
  assert.deepEqual(problems, ['[孤儿] orphan.md（无页面链接它）'])
})

test('runLint defaults to no orphan check; options/config opt in; formatLint mirrors CLI summary', (t) => {
  const root = tmp(t)
  put(root, 'docs/index.md', '# 首页\n')
  put(root, 'docs/orphan.md', '# 孤儿\n')
  const base = runLint({ root })
  assert.equal(base.ok, true)
  assert.equal(base.scanned, 2)
  assert.equal(base.orphans, false)
  assert.match(formatLint(base), /—— 扫描 2 个 md \/ 问题 0$/)
  const withOrphans = runLint({ root, orphans: true })
  assert.equal(withOrphans.ok, false)
  assert.deepEqual(withOrphans.problems, ['[孤儿] orphan.md（无页面链接它）'])
  assert.match(formatLint(withOrphans), /（含孤儿检查）$/)

  writeFileSync(join(root, '.llm-wiki.toml'), '[lint]\norphans = true\nsemantic = true\n')
  put(root, 'docs/notes.md', '# 笔记\nTODO FIXME 过期\n')
  const configured = runLint({ root })
  assert.equal(configured.orphans, true)
  assert.equal(configured.semantic, true)
  assert.ok(configured.problems.some((p) => p.includes('[孤儿]')))
  assert.ok(configured.problems.some((p) => p.includes('[过时]')))
})

test('runLint honors custom docs root, ignore rules and maxChildren override', (t) => {
  const root = tmp(t)
  writeFileSync(join(root, '.llm-wiki.toml'), '[site]\nroot="kb"\n[lint]\nmax_children=2\nignore=["vendor"]\n')
  put(root, 'kb/a.md', '# a\n')
  put(root, 'kb/b.md', '# b\n')
  put(root, 'kb/c.md', '# c\n')
  put(root, 'kb/vendor/x.md', '# x\n[l](missing.md)\n')
  const result = runLint({ root })
  assert.equal(result.docsRoot, resolve(root, 'kb'))
  assert.equal(result.scanned, 3)
  assert.equal(result.problems.length, 1)
  assert.match(result.problems[0], /^\[P1\] \. 直接子项 3 > 2/)
  assert.equal(runLint({ root, maxChildren: 3 }).ok, true)
  assert.equal(runLint({ root: join(root, 'missing-root') }).ok, false)
})

test('runDrift compares injected git timestamps, supports paths, missing paths and no watches', (t) => {
  const root = tmp(t)
  mkdirSync(join(root, 'up', 'sub'), { recursive: true })
  mkdirSync(join(root, 'analysis'), { recursive: true })
  const times = new Map()
  const runner = (args) => {
    const key = args[1]
    return { ok: true, stdout: times.has(key) ? `${times.get(key)}\n` : '' }
  }
  const none = runDrift({ root, watches: [], runner })
  assert.equal(none.ok, true)
  assert.match(formatDrift(none), /未配置 drift\.watch/)

  const watch = { upstream: 'up', analysis: 'analysis' }
  times.set(resolve(root, 'up'), 100 * 86400)
  times.set(resolve(root, 'analysis'), 98 * 86400)
  const drifted = runDrift({ root, watches: [watch], runner })
  assert.equal(drifted.ok, false)
  assert.equal(drifted.drifts, 1)
  assert.match(formatDrift(drifted), /\[漂移\] analysis 比上游 up 落后 2 天（上游有更新）/)
  assert.match(formatDrift(drifted), /—— watch 1 项 \/ 漂移 1$/)

  // `paths` compares each subpath under the upstream and uses the newest timestamp.
  times.clear()
  times.set(resolve(root, 'up', 'sub'), 105 * 86400)
  times.set(resolve(root, 'analysis'), 100 * 86400)
  const withPaths = runDrift({ root, watches: [{ ...watch, paths: ['sub'] }], runner })
  assert.equal(withPaths.ok, false)
  assert.match(formatDrift(withPaths), /落后 5 天/)

  times.set(resolve(root, 'analysis'), 105 * 86400)
  const synced = runDrift({ root, watches: [{ ...watch, paths: ['sub'] }], runner })
  assert.equal(synced.ok, true)
  assert.match(formatDrift(synced), /= analysis 与上游同步/)

  times.delete(resolve(root, 'analysis'))
  const unavailable = runDrift({ root, watches: [watch], runner })
  assert.equal(unavailable.ok, false)
  assert.match(formatDrift(unavailable), /无法读取 git 时间/)

  const missing = runDrift({ root, watches: [{ upstream: 'nope', analysis: 'analysis' }], runner })
  assert.equal(missing.ok, false)
  assert.match(formatDrift(missing), /路径不存在：nope 或 analysis/)
})

test('normalizeEnabledProjects accepts volatile refs and normalizes paths', () => {
  const a = resolve('/tmp/a-proj')
  assert.deepEqual(normalizeEnabledProjects({ get: () => [`${a}/`, ' ', 42] }), [a])
  assert.deepEqual(normalizeEnabledProjects([a, a]), [a])
  assert.deepEqual(normalizeEnabledProjects(''), [])
})

test('enabledProjects containment gates child projects and rejects siblings', (t) => {
  const root = tmp(t)
  const child = join(root, 'packages', 'app')
  mkdirSync(child, { recursive: true })
  assert.equal(isProjectEnabled(child, [root]), true)
  assert.equal(isProjectEnabled(root, [child]), false)
  assert.equal(isProjectEnabled(child, []), false)
  assert.equal(isPathWithin(root, child), true)
  assert.equal(isPathWithin(child, root), false)
})
