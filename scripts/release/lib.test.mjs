import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  addMarketVersion, bumpVersion, buildReleaseNotes, changelogHeadingCandidates, changelogHeadingFor,
  compareSemver, deterministicChangelogBody, emptyMarketIndex, ensureMarketPlugin, findChangelogSection,
  formatChangelogParts, formatCommitMessage, isDocsOnlyFile, loadConfig, parseChangelog,
  parseCommitLog, isPrivatePlugin, releasedVersionsFromTags, suggestedBump, tagCandidates, tagFor,
  upsertReleaseSection, validateNextVersion,
} from './lib.mjs'
import { generatePlanWithLlm } from './llm.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

test('semver compare / bump', () => {
  assert.equal(compareSemver('0.2.1', '0.2.0'), 1)
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0)
  assert.equal(compareSemver('0.2.0-rc.1', '0.2.0'), -1)
  assert.equal(compareSemver('1.0.0', '0.9.9'), 1)
  assert.equal(bumpVersion('0.2.0', 'patch'), '0.2.1')
  assert.equal(bumpVersion('0.2.0', 'minor'), '0.3.0')
  assert.equal(bumpVersion('0.2.0', 'major'), '1.0.0')
  assert.throws(() => bumpVersion('0.2.0-rc.1', 'patch'))
  assert.throws(() => bumpVersion('0.2.0', 'huge'))
})

test('config: multi-plugin tag + legacy tag resolution', () => {
  const config = loadConfig(ROOT)
  assert.equal(tagFor(config, '@caleee/dsh-pipeline', '0.2.1'), '@caleee/dsh-pipeline@0.2.1')
  assert.deepEqual(tagCandidates(config, '@caleee/dsh-pipeline', '0.2.0'), ['@caleee/dsh-pipeline@0.2.0'])
  const legacyConfig = { ...config, legacyTags: { '@caleee/dsh-pipeline': { '0.2.0': 'v0.2.0' } } }
  assert.deepEqual(tagCandidates(legacyConfig, '@caleee/dsh-pipeline', '0.2.0'), ['@caleee/dsh-pipeline@0.2.0', 'v0.2.0'])
  assert.deepEqual(tagCandidates(config, '@caleee/other', '0.1.0'), ['@caleee/other@0.1.0'])
  assert.equal(changelogHeadingFor(config, '@caleee/dsh-pipeline', '0.2.1'), '@caleee/dsh-pipeline@0.2.1')
  assert.ok(changelogHeadingCandidates(config, '@caleee/dsh-pipeline', '0.2.0').includes('0.2.0'))
  // Bare-version headings must not leak across plugins: only explicit legacy mappings opt in.
  assert.deepEqual(changelogHeadingCandidates(config, '@caleee/other', '0.2.0'), ['@caleee/other@0.2.0'])
})

test('parseCommitLog + deterministic changelog/bump', () => {
  const raw = [
    'a'.repeat(40) + '\x1ffeat(ui): 增加新面板\x1f详细说明\x1e',
    'b'.repeat(40) + '\x1ffix: 修复门禁\x1f\x1e',
    'c'.repeat(40) + '\x1fdocs: 补充文档\x1f\x1e',
    'd'.repeat(40) + '\x1fchore!: 破坏性调整\x1fBREAKING CHANGE: api\x1e',
  ].join('\n')
  const commits = parseCommitLog(raw)
  assert.equal(commits.length, 4)
  assert.equal(commits[0].type, 'feat')
  assert.equal(commits[0].scope, 'ui')
  assert.equal(commits[3].breaking, true)
  assert.equal(suggestedBump('0.2.0', [commits[2]]), 'patch')
  assert.equal(suggestedBump('0.2.0', [commits[0]]), 'minor')
  assert.equal(suggestedBump('0.2.0', [commits[3]]), 'minor')
  assert.equal(suggestedBump('1.2.0', [commits[3]]), 'major')
  // repo-level feat that only touches plugin docs/metadata stays a patch
  assert.equal(suggestedBump('0.2.0', [commits[0]], ['packages/dsh-pipeline/README.md', 'packages/dsh-pipeline/locale/zh.json']), 'patch')
  assert.equal(suggestedBump('0.2.0', [commits[0]], ['packages/dsh-pipeline/README.md', 'packages/dsh-pipeline/index.js']), 'minor')
  assert.equal(suggestedBump('0.2.0', [commits[3]], ['packages/dsh-pipeline/README.md']), 'patch')
  const body = deterministicChangelogBody([commits[0], commits[1], commits[2]])
  assert.match(body, /### Added\n\n- 增加新面板/)
  assert.match(body, /### Changed\n\n- 补充文档/)
  assert.match(body, /### Fixed\n\n- 修复门禁/)
  assert.equal(deterministicChangelogBody([]), '- 更新插件文档、元数据与发布流程。')
})

test('CHANGELOG upsert: inserts a scoped release section, clears Unreleased, is idempotent', () => {
  const initial = `# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-31\n\n### Added\n\n- old\n\n[0.2.0]: https://example.com/v0.2.0\n`
  const body = formatChangelogParts({ changed: ['补充文档'], fixed: ['修复 ACP'] })
  const once = upsertReleaseSection(initial, { label: '@caleee/dsh-pipeline@0.2.1', date: '2026-12-31', body })
  assert.match(once.text, /## \[Unreleased\]\n\n## \[@caleee\/dsh-pipeline@0\.2\.1\] - 2026-12-31/)
  assert.match(once.text, /### Changed\n\n- 补充文档/)
  assert.match(once.text, /### Fixed\n\n- 修复 ACP/)
  assert.ok(once.text.indexOf('@caleee/dsh-pipeline@0.2.1') < once.text.indexOf('## [0.2.0]'))
  assert.equal(once.usedUnreleased, false)
  const twice = upsertReleaseSection(once.text, { label: '@caleee/dsh-pipeline@0.2.1', date: '2026-12-31', body: '- 替换后的正文' })
  assert.match(twice.text, /- 替换后的正文/)
  assert.doesNotMatch(twice.text, /补充文档/)
  assert.equal((twice.text.match(/## \[@caleee\/dsh-pipeline@0\.2\.1\]/g) ?? []).length, 1)
  assert.ok(findChangelogSection(twice.text, ['@caleee/dsh-pipeline@0.2.1']).body.includes('替换后的正文'))
  assert.ok(findChangelogSection(twice.text, ['0.2.0']).body.includes('old'))
})

test('CHANGELOG upsert moves existing Unreleased content into the new version', () => {
  const initial = `# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- 手工写的说明\n\n## [0.2.0] - 2026-12-31\n\n- old\n`
  const out = upsertReleaseSection(initial, { label: '@caleee/dsh-pipeline@0.2.1', date: '2026-12-31', body: '- 生成的说明' })
  assert.equal(out.usedUnreleased, true)
  assert.match(out.text, /## \[@caleee\/dsh-pipeline@0\.2\.1\] - 2026-12-31\n\n### Fixed\n\n- 手工写的说明/)
  assert.doesNotMatch(out.text, /生成的说明/)
  assert.match(out.text, /## \[Unreleased\]\n\n## \[@caleee\/dsh-pipeline@0\.2\.1\]/)
})

test('market helpers: entry creation, metadata refresh, version ordering and idempotency', () => {
  const config = loadConfig(ROOT)
  const index = emptyMarketIndex(config)
  const plugin = { name: '@caleee/demo', dir: 'packages/demo', version: '0.1.0', pkg: { name: '@caleee/demo', engines: { dsh: '>=0.4.0' } } }
  const entry = ensureMarketPlugin(index, config, plugin, {
    title: { en: 'Demo' }, description: { en: 'Demo plugin' }, icon: 'data:image/svg+xml;base64,AA==',
    author: 'caleee', homepage: 'https://example.com', repository: { url: 'https://github.com/caleee/dsh-plugins', directory: 'packages/demo' },
    metadata: { keywords: ['dsh'], labels: [] },
  })
  assert.equal(index.plugins.length, 1)
  addMarketVersion(entry, { version: '0.1.0', publishTimestamp: 1, source: { type: 'git', url: config.gitUrl, commit: 'a'.repeat(40), path: 'packages/demo' }, engines: { dsh: '>=0.4.0' } }, config)
  const again = addMarketVersion(entry, { version: '0.1.0', publishTimestamp: 2, source: { type: 'git', url: config.gitUrl, commit: 'a'.repeat(40), path: 'packages/demo' }, engines: { dsh: '>=0.4.0' } }, config)
  assert.equal(again.added, false)
  assert.equal(entry.versions.length, 1)
  addMarketVersion(entry, { version: '0.2.0', publishTimestamp: 3, source: { type: 'git', url: config.gitUrl, commit: 'b'.repeat(40), path: 'packages/demo' }, engines: { dsh: '>=0.4.0' } }, config)
  addMarketVersion(entry, { version: '0.1.1', publishTimestamp: 2, source: { type: 'git', url: config.gitUrl, commit: 'c'.repeat(40), path: 'packages/demo' }, engines: { dsh: '>=0.4.0' } }, config)
  assert.deepEqual(entry.versions.map((v) => v.version), ['0.2.0', '0.1.1', '0.1.0'])
  assert.throws(() => addMarketVersion(entry, { version: '0.1.0', publishTimestamp: 4, source: { type: 'git', url: config.gitUrl, commit: 'd'.repeat(40), path: 'packages/demo' }, engines: { dsh: '>=0.4.0' } }, config))
})

test('ensureMarketPlugin refreshes display fields on an existing entry and keeps versions', () => {
  const config = loadConfig(ROOT)
  const index = emptyMarketIndex(config)
  const plugin = { name: '@caleee/demo', dir: 'packages/demo', version: '0.1.0', pkg: { name: '@caleee/demo', engines: { dsh: '>=0.4.0' } } }
  const first = ensureMarketPlugin(index, config, plugin, { title: { en: 'Old' }, metadata: { keywords: ['a'], labels: [] } })
  addMarketVersion(first, { version: '0.1.0', publishTimestamp: 1, source: { type: 'git', url: config.gitUrl, commit: 'a'.repeat(40), path: 'packages/demo' }, engines: { dsh: '>=0.4.0' } }, config)
  const again = ensureMarketPlugin(index, config, plugin, { title: { en: 'New', zh: '新' }, description: { en: 'Desc' }, icon: 'data:image/svg+xml;base64,AA==', metadata: { keywords: ['a', 'b'], labels: ['pipeline'] } })
  assert.equal(index.plugins.length, 1)
  assert.equal(again, first)
  assert.deepEqual(again.title, { en: 'New', zh: '新' })
  assert.equal(again.description.en, 'Desc')
  assert.deepEqual(again.metadata, { keywords: ['a', 'b'], labels: ['pipeline'] })
  assert.deepEqual(again.versions.map((v) => v.version), ['0.1.0'])
})

test('validateNextVersion enforces SemVer, > current version and > market latest', () => {
  assert.equal(validateNextVersion({ currentVersion: '0.2.0', nextVersion: '0.2.1', marketLatest: '0.2.0' }), '0.2.1')
  assert.equal(validateNextVersion({ currentVersion: '0.2.0', nextVersion: 'v0.2.1', marketLatest: null }), '0.2.1')
  assert.throws(() => validateNextVersion({ currentVersion: '0.2.0', nextVersion: '0.2.0' }), /必须大于当前包版本/)
  assert.throws(() => validateNextVersion({ currentVersion: '0.2.0', nextVersion: '0.2.1', marketLatest: '0.2.1' }), /必须大于市场最新版本/)
  assert.throws(() => validateNextVersion({ currentVersion: '0.2.0', nextVersion: '0.2.1', marketLatest: '0.3.0' }), /必须大于市场最新版本/)
  assert.throws(() => validateNextVersion({ currentVersion: '0.2.0', nextVersion: 'not-semver' }), /合法 SemVer/)
  assert.throws(() => validateNextVersion({ currentVersion: '0.1.0', nextVersion: '0.1.1', marketLatest: '0.2.0', latestLabel: '最近已发布版本' }), /必须大于最近已发布版本 0\.2\.0/)
})

test('isPrivatePlugin classifies private: true as self-use and everything else as market', () => {
  assert.equal(isPrivatePlugin({ pkg: {} }), false)
  assert.equal(isPrivatePlugin({ pkg: { private: false } }), false)
  assert.equal(isPrivatePlugin({ pkg: { private: true } }), true)
  assert.equal(isPrivatePlugin(null), false)
})

test('releasedVersionsFromTags reads canonical, legacy and custom-format tags', () => {
  const config = loadConfig(ROOT)
  const tags = ['@caleee/dsh-pipeline@0.2.1', '@caleee/dsh-pipeline@0.2.2', '@caleee/dsh-pipeline@0.2.0', '@caleee/other@1.0.0']
  const released = releasedVersionsFromTags(config, '@caleee/dsh-pipeline', tags)
  assert.deepEqual(released.map((item) => item.version), ['0.2.2', '0.2.1', '0.2.0'])
  assert.equal(released[0].tag, '@caleee/dsh-pipeline@0.2.2')
  assert.equal(released[2].tag, '@caleee/dsh-pipeline@0.2.0')
  assert.deepEqual(releasedVersionsFromTags(config, '@caleee/dsh-pipeline', ['v0.2.0']), [])
  const legacyConfig = { ...config, legacyTags: { '@caleee/dsh-pipeline': { '0.2.0': 'v0.2.0' } } }
  assert.deepEqual(releasedVersionsFromTags(legacyConfig, '@caleee/dsh-pipeline', ['v0.2.0']), [{ version: '0.2.0', tag: 'v0.2.0' }])
  assert.deepEqual(releasedVersionsFromTags(config, '@caleee/dsh-pipeline', []), [])
  assert.deepEqual(releasedVersionsFromTags(config, '@caleee/unknown', tags), [])
  assert.deepEqual(releasedVersionsFromTags(config, '@caleee/dsh-pipeline', tags.join('\n')).map((item) => item.version), ['0.2.2', '0.2.1', '0.2.0'])
  const custom = { ...config, tagFormat: '{name}-v{version}', legacyTags: {} }
  const customTags = ['@caleee/custom-v0.2.0', '@caleee/custom-v0.2.0-rc.1', '@caleee/custom-v0.1.0', 'v9.9.9']
  assert.deepEqual(releasedVersionsFromTags(custom, '@caleee/custom', customTags).map((item) => item.version), ['0.2.0', '0.2.0-rc.1', '0.1.0'])
})

test('formatCommitMessage keeps subjects short/single-line/Chinese and rejects overlong templates', () => {
  assert.equal(
    formatCommitMessage('chore(release): 发布 {version}', { name: '@caleee/dsh-pipeline', version: '0.2.2' }),
    'chore(release): 发布 0.2.2',
  )
  assert.equal(
    formatCommitMessage('chore(market): 发布 {name}@{version}', { name: '@caleee/short', version: '0.2.2' }).length,
    'chore(market): 发布 @caleee/short@0.2.2'.length,
  )
  assert.throws(() => formatCommitMessage('chore(release): 发布 {name}@{version}', { name: '@' + 'x'.repeat(80), version: '0.2.2' }), /subject 过长/)
  assert.throws(() => formatCommitMessage('chore: 发布\n{version}', { version: '0.2.2' }), /必须是单行/)
  assert.throws(() => formatCommitMessage('chore: release {version}', { version: '0.2.2' }), /需包含中文/)
  assert.throws(() => formatCommitMessage('', {}), /为空/)
})

test('isDocsOnlyFile classifies docs/metadata vs behavior files', () => {
  for (const file of ['packages/dsh-pipeline/README.md', 'CHANGELOG.md', 'packages/a/docs/DETAIL.md', 'packages/a/locale/zh.json', 'packages/a/icon.svg', 'LICENSE']) {
    assert.equal(isDocsOnlyFile(file), true, file)
  }
  for (const file of ['packages/a/index.js', 'packages/a/lib.js', 'packages/a/protocol/align.md', 'packages/a/skill/SKILL.md', 'packages/a/cordis.patch.yml', 'scripts/release.mjs', '.github/workflows/release.yml']) {
    assert.equal(isDocsOnlyFile(file), false, file)
  }
})

test('buildReleaseNotes contains install tag/commit, market index and changelog body', () => {
  const config = loadConfig(ROOT)
  const plugin = { name: '@caleee/dsh-pipeline', dir: 'packages/dsh-pipeline', pkg: {} }
  const notes = buildReleaseNotes({ config, plugin, version: '0.2.1', tag: '@caleee/dsh-pipeline@0.2.1', commit: 'a'.repeat(40), body: '- 修复 ACP', marketIndexPath: 'market/index.json' })
  assert.match(notes, /github:caleee\/dsh-plugins#@caleee\/dsh-pipeline@0\.2\.1&path:\/packages\/dsh-pipeline/)
  assert.match(notes, /market%2Findex\.json/)
  assert.match(notes, /- 修复 ACP/)
  assert.doesNotMatch(notes, /npm publish/)
})

test('buildReleaseNotes omits the market index for self-use plugins', () => {
  const config = loadConfig(ROOT)
  const plugin = { name: '@caleee/internal-demo', dir: 'packages/internal-demo', pkg: { private: true } }
  const notes = buildReleaseNotes({ config, plugin, version: '0.1.0', tag: '@caleee/internal-demo@0.1.0', commit: 'b'.repeat(40), body: '- 初始化自用插件', marketIndexPath: 'market/index.json' })
  assert.match(notes, /github:caleee\/dsh-plugins#@caleee\/internal-demo@0\.1\.0&path:\/packages\/internal-demo/)
  assert.match(notes, /自用型插件/)
  assert.doesNotMatch(notes, /market%2Findex\.json/)
  assert.doesNotMatch(notes, /市场索引：/)
  assert.match(notes, /- 初始化自用插件/)
})

test('parseChangelog recognizes scoped and legacy headings', () => {
  const text = '## [Unreleased]\n\n## [@caleee/a@1.0.0] - 2026-01-02\n\nbody\n\n## [0.2.0] - 2026-01-01\n\nold\n'
  const sections = parseChangelog(text)
  assert.deepEqual(sections.map((s) => s.label), ['Unreleased', '@caleee/a@1.0.0', '0.2.0'])
  assert.equal(sections[1].date, '2026-01-02')
  assert.equal(sections[1].body, 'body')
})

test('LLM plan: valid JSON is parsed; HTTP errors / bad JSON fall back with ok:false', async () => {
  const config = loadConfig(ROOT)
  const plugin = { name: '@caleee/dsh-pipeline', dir: 'packages/dsh-pipeline' }
  const commits = parseCommitLog(`${'a'.repeat(40)}\x1fdocs: 补充兼容说明\x1f\x1e`)
  const goodFetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '```json\n{"bump":"patch","rationale":"仅文档","changelog":{"changed":["补充 ACP 兼容说明"]}}\n```' } }] }),
  })
  const good = await generatePlanWithLlm({ config, plugin, currentVersion: '0.2.0', lastTag: 'v0.2.0', commits, diffStat: 'README.md | 2 +', fetchImpl: goodFetch, env: { RELEASE_LLM_API_BASE: 'http://llm.test/v1', RELEASE_LLM_MODEL: 'm' } })
  assert.equal(good.ok, true)
  assert.equal(good.bump, 'patch')
  assert.match(good.body, /### Changed\n\n- 补充 ACP 兼容说明/)

  const badHttp = await generatePlanWithLlm({ config, plugin, currentVersion: '0.2.0', lastTag: null, commits, diffStat: '', fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'down' }), env: { RELEASE_LLM_API_BASE: 'http://llm.test/v1', RELEASE_LLM_MODEL: 'm' } })
  assert.equal(badHttp.ok, false)
  assert.match(badHttp.error, /HTTP 503/)

  const badJson = await generatePlanWithLlm({ config, plugin, currentVersion: '0.2.0', lastTag: null, commits, diffStat: '', fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'not json' } }] }) }), env: { RELEASE_LLM_API_BASE: 'http://llm.test/v1', RELEASE_LLM_MODEL: 'm' } })
  assert.equal(badJson.ok, false)

  const configNoLlm = { ...config, llm: { ...config.llm, defaultApiBase: '', defaultModel: '' } }
  const noEndpoint = await generatePlanWithLlm({ config: configNoLlm, plugin, currentVersion: '0.2.0', lastTag: null, commits, diffStat: '', fetchImpl: goodFetch, env: {} })
  assert.equal(noEndpoint.ok, false)
})
