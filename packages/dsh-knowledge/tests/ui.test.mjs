import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..')
const clientSource = readFileSync(join(PKG, 'client.js'), 'utf8')
const indexSource = readFileSync(join(PKG, 'index.js'), 'utf8')
const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8'))
const en = JSON.parse(readFileSync(join(PKG, 'locale/en.json'), 'utf8'))
const zh = JSON.parse(readFileSync(join(PKG, 'locale/zh.json'), 'utf8'))

test('client module uses only documented UI surfaces and exposes no secret or write action', () => {
  assert.match(clientSource, /window\.__ModuleLoader__\.load\(\{/)
  assert.match(clientSource, /id: '@caleee\/dsh-knowledge'/)
  assert.match(clientSource, /factory\(require\)/)
  for (const surface of ['slots.inject', 'locale.register', 'configForms.get', 'workspaces.list', 'uiWorkspace.pickDirectory', 'ctx.remote.$mount', 'remote:knowledgeBrowser']) {
    assert.match(clientSource, new RegExp(surface.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
  assert.match(clientSource, /'plugins\.bundle\.config'/)
  assert.match(clientSource, /'plugins\.row\.config'/)
  assert.match(clientSource, /`\$\{ID\}#\$\{ROW_ID\}`/)
  for (const field of ['enabledProjects', 'embeddingBaseUrl', 'embeddingApiKey', 'embeddingModel', 'embeddingDimensions']) {
    assert.match(clientSource, new RegExp(field))
  }
  // Never renders or logs the persisted API key value, and never calls host tools from the config page.
  assert.doesNotMatch(clientSource, /console\.(log|debug|warn|error)\([^)]*apiKey/i)
  assert.doesNotMatch(clientSource, /knowledge_(write|capture|consolidate)/)
  assert.doesNotMatch(clientSource, /dangerouslySetInnerHTML|eval\(|new Function\(/)
  assert.doesNotMatch(clientSource, /tools\.execute|tools\.call/)
  // No private RPC / local server is faked.
  assert.doesNotMatch(clientSource, /createServer\(|app\.get\(|router\.(get|post)\(/)
})

test('client exposes the read-only browser control and keeps default-off copy', () => {
  for (const key of ['browserTitle', 'browserUnavailable', 'browserNote', 'browserSearch', 'browserDetail', 'browserPin', 'disabledHint', 'note', 'embeddingTitle', 'embeddingNote']) {
    assert.match(clientSource, new RegExp(`${key}:`), `client dictionary key ${key}`)
  }
  assert.doesNotMatch(clientSource, /browserDegraded:/)
  assert.match(clientSource, /知识浏览器（只读）/)
  assert.match(clientSource, /默认全部关闭|off by default/i)
  assert.match(clientSource, /knowledge status/)
  assert.match(clientSource, /settings\.set\(key, value\)/)
})

test('client keeps the saved API key out of the DOM and shows latency and last-indexed time', () => {
  assert.match(clientSource, /The saved secret is a Host-only schema field/)
  assert.doesNotMatch(clientSource, /setApiKey\(typeof snapshot/)
  assert.doesNotMatch(clientSource, /snapshot\?\.value\?\.embeddingApiKey/)
  assert.doesNotMatch(clientSource, /fetch\(url, \{ method: 'POST'/)
  assert.match(clientSource, /apiKeyKeepHint/)
  assert.match(clientSource, /apiKeyConfigured/)
  assert.match(clientSource, /readState/)
  assert.match(clientSource, /if \(apiKey\.trim\(\)\) next\.embeddingApiKey/)
  assert.match(clientSource, /testEmbedding\(request\)/)
  assert.match(clientSource, /latencyMs/)
  assert.match(clientSource, /lastIndexedAt/)
  assert.match(indexSource, /embeddingApiKey:[\s\S]*?\.volatile\(\)\s*\.role\('secret'\)/)
})

test('locale metadata exists in en and zh and package manifest declares the documented surfaces', () => {
  for (const dict of [en, zh]) {
    assert.equal(typeof dict.meta.title, 'string')
    assert.ok(dict.meta.title.length > 3)
    assert.equal(typeof dict.meta.description, 'string')
    assert.match(dict.meta.description, /knowledge_/)
    assert.equal(dict.meta.detail, 'docs/DETAIL.md')
  }
  assert.match(en.meta.description, /off by default/i)
  assert.match(zh.meta.description, /默认全部关闭/)
  assert.equal(pkg.name, '@caleee/dsh-knowledge')
  assert.equal(pkg.private, undefined)
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  assert.equal(pkg.bin.knowledge, './bin/knowledge.js')
  assert.ok(pkg.dependencies['sqlite-vec'])
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-api-gateway', '@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-plugin-manager',
    '@deepseek-ai/dsh-client-ui-settings', '@deepseek-ai/dsh-client-ui-workspace',
  ])
  assert.ok(pkg.files.includes('docs'))
  assert.ok(pkg.files.includes('bin'))
})

test('client __internal keeps parent entries when a child checkbox is unchecked and builds public remote descriptors', () => {
  let definition
  const fakeReact = {
    createElement() { return null },
    useCallback: (fn) => fn, useEffect() {}, useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }), useState: (value) => [value, () => {}],
  }
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load(def) { definition = def } } },
    require(name) { if (name === 'react') return fakeReact; return {} },
    console,
  })
  const mod = definition.factory((name) => name === 'react' ? fakeReact : {})
  const { withProjectRemoved, withProjectAdded, hasCoveringEntry, isWithin, descriptorsFor } = mod.__internal
  assert.equal(withProjectRemoved(['/repo', '/repo/sub'], '/repo/sub').includes('/repo'), true)
  assert.deepEqual(withProjectRemoved(['/repo', '/repo/sub'], '/repo/sub'), ['/repo'])
  assert.equal(withProjectRemoved(['/repo'], '/repo/sub').includes('/repo'), true)
  assert.deepEqual(withProjectAdded(['/repo'], '/repo/sub'), ['/repo'])
  assert.equal(hasCoveringEntry(['/repo'], '/repo/sub/child'), true)
  assert.equal(isWithin('/repo', '/repo/sub'), true)
  const descriptors = descriptorsFor()
  assert.deepEqual(Array.from(descriptors, (d) => d.method).sort(), ['browse', 'detail', 'overview', 'state', 'testEmbedding'])
  for (const d of descriptors) {
    assert.equal(d.namespace, 'knowledgeBrowser')
    assert.equal(d.service, 'knowledgeBrowser')
    assert.equal(d.result.mode, 'src-json')
    assert.equal(d.invocation.kind, 'direct')
  }
  assert.deepEqual(Array.from(mod.inject), ['slots', 'locale', 'configForms', 'workspaces', 'uiWorkspace', 'remote'])
})

test('entrypoint and client/server split keep writes only in agent tools/CLI, never settings', () => {
  // Settings UI saves only config keys; the host tools are gated by project and the hook never writes.
  assert.match(indexSource, /tools\/result/)
  assert.match(indexSource, /knowledge_write[\s\S]*knowledge_capture[\s\S]*knowledge_consolidate/)
  assert.doesNotMatch(indexSource, /client[^\n]*writeKnowledge/)
  assert.doesNotMatch(indexSource, /writeKnowledge\([^)]*turn-stopping/)
  const hookBlock = indexSource.slice(indexSource.indexOf("'agent/turn-stopping'"), indexSource.indexOf("'agent/turn-stopping'") + 1600)
  assert.ok(hookBlock.includes('steer('))
  assert.ok(!hookBlock.includes('writeKnowledge('))
  // The settings module must not import the SQLite kernel.
  assert.doesNotMatch(clientSource, /from ['"].*lib\.js['"]|require\(['"].*lib\.js['"]\)/)
})

test('documented files are present and valid JSON/JS syntax', () => {
  for (const rel of ['README.md', 'docs/DETAIL.md', 'docs/preview.svg', 'skill/SKILL.md', 'locale/en.json', 'locale/zh.json', 'icon.svg', 'LICENSE', 'cordis.patch.yml']) {
    assert.equal(existsSync(join(PKG, rel)), true, rel)
  }
  for (const rel of ['index.js', 'client.js', 'lib.js', 'bin/knowledge.js']) {
    const r = spawnSync(process.execPath, ['--check', join(PKG, rel)], { encoding: 'utf8' })
    assert.equal(r.status, 0, `${rel}: ${r.stderr}`)
  }
  assert.match(readFileSync(join(PKG, 'skill/SKILL.md'), 'utf8'), /knowledge_search/)
  const readme = readFileSync(join(PKG, 'README.md'), 'utf8')
  assert.match(readme, /!\[.*\]\(docs\/preview\.svg\)/)
  assert.match(readme, /## 30 秒上手/)
  assert.match(readme, /## 从旧 llm-wiki 迁移/)
  assert.match(readme, /## 兼容性与平台/)
  assert.match(readme, /从未发布市场条目或 release tag/)
  assert.match(readFileSync(join(PKG, 'docs/DETAIL.md'), 'utf8'), /!\[.*\]\(preview\.svg\)/)
})
