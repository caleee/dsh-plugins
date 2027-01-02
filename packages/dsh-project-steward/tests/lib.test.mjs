import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  MANIFEST_REL, PLANS_INDEX_REL, GITIGNORE_BEGIN, GITIGNORE_END, DEFAULT_GIT_POLICY, STATUSES, EXCLUDED_DIRS,
  normalizePathEntry, normalizeEnabledProjects, isPathWithin, isProjectEnabled, normalizeRelDir, normalizeGitPolicy,
  normalizeManifest, saveManifest, detectKeyDirs, createGitRunner, resolveProjectRoot, gitTracked, gitIgnored,
  gitStatus, gitListUntrackedVisible, gitPolicyConflicts, defaultGitPolicyFor, effectiveManifest, withGitPolicy,
  gitReconcileToken, detectGitReconcile, formatGitReconcile, executeGitReconcile,
  requiredDocPaths, renderStub, docCompleteness, buildGitIgnoreRules, mergeGitIgnoreBlock, getRecipe, listRecipes,
  detectStacks, validateScaffoldRecord,
  recordScaffold, missingScaffoldRecords, slugify, parsePlanIndex, listPlans, latestActivePlan, resolvePlanPath,
  createPlan, updatePlanStatus, appendPlanLog, buildResumeContext, inspectProject, checkProject, buildApplyPlan,
  applyStewardPlan, formatInspect, formatCheck, formatApplyPlan,
} from '../lib.js'

function git(dir, ...args) {
  const res = spawnSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return res
}

function gitOk(dir, ...args) {
  const res = git(dir, ...args)
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
  return res.stdout.trim()
}

function tempDir(t, label = 'steward-lib-') {
  const dir = mkdtempSync(join(tmpdir(), label))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function initRepo(t, label = 'steward-lib-') {
  const dir = tempDir(t, label)
  gitOk(dir, 'init', '-q', '-b', 'main')
  gitOk(dir, 'config', 'user.name', 'Test User')
  gitOk(dir, 'config', 'user.email', 'test@example.com')
  return dir
}

function commitAll(dir, message = 'init') {
  gitOk(dir, 'add', '-A')
  gitOk(dir, 'commit', '-q', '-m', message)
}

test('config normalization: enabled projects (volatile refs/strings/dedupe) and path safety', () => {
  const ref = { get: () => [' /a ', '/b', '/a', { path: '/c' }, ''] }
  assert.deepEqual(normalizeEnabledProjects(ref), ['/a', '/b', '/c'])
  assert.deepEqual(normalizeEnabledProjects('/x/'), ['/x'])
  assert.deepEqual(normalizeEnabledProjects(undefined), [])
  assert.equal(normalizePathEntry('/'), '/')
  assert.equal(normalizePathEntry('/a/'), '/a')
  assert.equal(isPathWithin('/a', '/a'), true)
  assert.equal(isPathWithin('/a', '/a/sub'), true)
  assert.equal(isPathWithin('/a', '/ab'), false)
  assert.equal(isProjectEnabled('/a/sub', ['/b', '/a']), true)
  assert.equal(isProjectEnabled('/ab', ['/a']), false)
  assert.equal(isProjectEnabled('', ['/a']), false)
  assert.equal(normalizeRelDir('./src/'), 'src')
  assert.equal(normalizeRelDir('.'), '')
  assert.equal(normalizeRelDir('../x'), '')
  assert.equal(normalizeRelDir('/abs'), '')
  assert.equal(normalizeRelDir('a/../b'), '')
  assert.equal(normalizeRelDir('a/b'), 'a/b')
})

test('manifest and git policy normalization', () => {
  assert.deepEqual(normalizeGitPolicy({}), DEFAULT_GIT_POLICY)
  assert.equal(normalizeGitPolicy({ rootAgents: 'track', bogus: 'x' }).rootAgents, 'track')
  assert.ok(!('bogus' in normalizeGitPolicy({ bogus: 'x' })))
  const manifest = normalizeManifest({
    version: '2',
    keyDirs: ['src', '../x', './src/', '/abs', ''],
    gitPolicy: { plans: 'track' },
    scaffolds: [
      { stack: ' Node ', root: 'app', tool: 'pnpm', command: 'pnpm create x', docs: 'https://example.com' },
      { stack: '', root: '.' },
    ],
  })
  assert.equal(manifest.version, 2)
  assert.deepEqual(manifest.keyDirs, ['src'])
  assert.equal(manifest.gitPolicy.plans, 'track')
  assert.equal(manifest.gitPolicy.rootAgents, 'local')
  assert.equal(manifest.scaffolds.length, 1)
  assert.equal(manifest.scaffolds[0].root, 'app')
  assert.equal(manifest.scaffolds[0].stack, 'Node')
  assert.throws(() => withGitPolicy(manifest, 'nope', 'track'), /未知 Git 策略类别/)
  assert.throws(() => withGitPolicy(manifest, 'plans', 'maybe'), /track 或 local/)
  assert.equal(withGitPolicy(manifest, 'plans', 'local').gitPolicy.plans, 'local')
})

test('detectKeyDirs excludes hidden/build dirs; explicit keyDirs wins; docs contract is stable', (t) => {
  const root = tempDir(t)
  for (const dir of ['src', 'docs', '.hidden', 'node_modules', 'dist', 'build']) mkdirSync(join(root, dir))
  assert.deepEqual(detectKeyDirs(root, normalizeManifest({})), ['docs', 'src'])
  assert.deepEqual(detectKeyDirs(root, normalizeManifest({ keyDirs: ['b', 'a', 'b', '../x'] })), ['b', 'a'])
  const manifest = normalizeManifest({ keyDirs: ['src', 'docs'] })
  const required = requiredDocPaths(root, manifest)
  assert.deepEqual(required.map((d) => d.rel), [
    'AGENTS.md', 'README.md',
    'src/README.md', 'src/AGENTS.md', 'src/index.md',
    'docs/README.md', 'docs/AGENTS.md', 'docs/index.md',
  ])
  assert.match(renderStub('rootAgents', { root, rel: 'AGENTS.md' }), /# AGENTS\.md/)
  assert.match(renderStub('dirReadme', { root, rel: 'src/README.md' }), /# src/)
  assert.match(renderStub('dirAgents', { root, rel: 'src/AGENTS.md' }), /# src\/AGENTS\.md — Agent 指引/)
  assert.match(renderStub('dirIndex', { root, rel: 'src/index.md' }), /# src\/index\.md — 索引/)
  assert.match(renderStub('plansIndex'), /计划索引/)
  assert.deepEqual(renderStub('skillsKeep'), '')
  assert.match(renderStub('gitattributes'), /text=auto/)
  assert.match(renderStub('editorconfig'), /root = true/)
  const before = docCompleteness(root, manifest)
  assert.equal(before.total, 8)
  assert.equal(before.present, 0)
  assert.equal(before.ok, false)
  writeFileSync(join(root, 'AGENTS.md'), '# a')
  writeFileSync(join(root, 'README.md'), '# r')
  assert.equal(docCompleteness(root, manifest).present, 2)
  assert.ok(EXCLUDED_DIRS.has('node_modules'))
})

test('gitignore policy rules and managed-block merge keep foreign content verbatim', () => {
  const defaults = buildGitIgnoreRules(DEFAULT_GIT_POLICY)
  assert.deepEqual(defaults, ['**/AGENTS.md', '/AGENTS.md', '/.agents/plans/', '/.agents/skills/', '/.agents/knowledge/', '/.agents/steward.json'])
  const rootTracked = buildGitIgnoreRules({ ...DEFAULT_GIT_POLICY, rootAgents: 'track' })
  assert.deepEqual(rootTracked, ['**/AGENTS.md', '!/AGENTS.md', '/.agents/plans/', '/.agents/skills/', '/.agents/knowledge/', '/.agents/steward.json'])
  const nestedTracked = buildGitIgnoreRules({ ...DEFAULT_GIT_POLICY, nestedAgents: 'track' })
  assert.deepEqual(nestedTracked, ['/AGENTS.md', '/.agents/plans/', '/.agents/skills/', '/.agents/knowledge/', '/.agents/steward.json'])
  assert.deepEqual(buildGitIgnoreRules({ rootAgents: 'track', nestedAgents: 'track', plans: 'track', skills: 'track', knowledge: 'track', state: 'track' }), [])
  const empty = mergeGitIgnoreBlock('', defaults)
  assert.ok(empty.startsWith(`${GITIGNORE_BEGIN}\n`))
  assert.ok(empty.endsWith(`${GITIGNORE_END}\n`))
  const existing = 'node_modules/\n# mine\n'
  const merged = mergeGitIgnoreBlock(existing, defaults)
  assert.ok(merged.startsWith('node_modules/\n# mine\n\n'))
  assert.equal(mergeGitIgnoreBlock(merged, defaults), merged, 'merge is idempotent')
  const changed = mergeGitIgnoreBlock(merged, ['/.agents/plans/'])
  assert.ok(changed.includes('node_modules/\n# mine\n'))
  assert.ok(!changed.includes('/.agents/skills/'))
  assert.equal(changed.match(new RegExp(GITIGNORE_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')).length, 1)
  assert.ok(changed.endsWith(`${GITIGNORE_END}\n`))
  const withForeignTail = mergeGitIgnoreBlock('a\n', ['x'])
  assert.ok(withForeignTail.endsWith(`${GITIGNORE_END}\n`))
})

test('effectiveManifest derives local defaults on a new project, and preserves already-tracked classes', async (t) => {
  const root = initRepo(t)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# root\n')
  writeFileSync(join(root, 'src', 'AGENTS.md'), '# nested\n')
  mkdirSync(join(root, '.agents/plans'), { recursive: true })
  writeFileSync(join(root, '.agents/plans/index.md'), '# 计划索引\n')
  mkdirSync(join(root, '.agents/skills/x'), { recursive: true })
  writeFileSync(join(root, '.agents/skills/x/SKILL.md'), '---\nname: x\n---\n# x\n')
  mkdirSync(join(root, '.agents/knowledge'), { recursive: true })
  writeFileSync(join(root, '.agents/knowledge/knowledge.db'), 'tracked-db\n')
  writeFileSync(join(root, MANIFEST_REL), '{"version":1}\n')
  commitAll(root)
  const runner = createGitRunner()
  assert.match(await resolveProjectRoot(root, runner), /steward-lib-/)
  const derived = await defaultGitPolicyFor(root, runner)
  assert.deepEqual(derived, { rootAgents: 'track', nestedAgents: 'track', plans: 'track', skills: 'track', knowledge: 'track', state: 'track' })
  const effective = await effectiveManifest(root, runner)
  assert.deepEqual(effective.gitPolicy, derived)
  assert.ok(effective.keyDirs.includes('src'))
  // A hand-written manifest that only names one class leaves the rest derived.
  writeFileSync(join(root, MANIFEST_REL), JSON.stringify({ gitPolicy: { plans: 'local' } }))
  const explicit = await effectiveManifest(root, runner)
  assert.equal(explicit.gitPolicy.plans, 'local')
  assert.equal(explicit.gitPolicy.rootAgents, 'track')
  assert.equal(explicit.gitPolicy.state, 'track')
})

test('git status and policy conflicts use real git state', async (t) => {
  const root = initRepo(t)
  mkdirSync(join(root, '.agents/plans'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# root\n')
  writeFileSync(join(root, '.agents/plans/index.md'), '# 计划索引\n')
  commitAll(root)
  const runner = createGitRunner()
  const manifest = normalizeManifest({
    keyDirs: [],
    gitPolicy: { rootAgents: 'local', nestedAgents: 'local', plans: 'track', skills: 'local', state: 'local' },
  })
  assert.equal(await gitTracked(root, 'AGENTS.md', runner), true)
  assert.equal(await gitIgnored(root, 'AGENTS.md', runner), false)
  assert.equal(await gitStatus(root, 'AGENTS.md', runner), 'tracked')
  assert.equal(await gitStatus(root, 'README.md', runner), 'untracked')
  let conflicts = await gitPolicyConflicts(root, manifest, runner)
  assert.ok(conflicts.some((c) => c.class === 'rootAgents' && c.kind === 'tracked-while-local'))
  assert.ok(!conflicts.some((c) => c.class === 'plans'))
  writeFileSync(join(root, '.gitignore'), '/.agents/plans/\n')
  conflicts = await gitPolicyConflicts(root, manifest, runner)
  assert.ok(conflicts.some((c) => c.class === 'plans' && c.kind === 'ignored-while-track'))
  assert.equal(await gitStatus(root, '.agents/plans/new.md', runner), 'ignored')
  assert.equal(await gitStatus(root, '.agents/plans/index.md', runner), 'tracked')
})

test('git reconcile detects tracked/untracked state, protects with token, and only touches the confirmed classes', async (t) => {
  const root = initRepo(t)
  const runner = createGitRunner()
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(join(root, '.agents/plans'), { recursive: true })
  mkdirSync(join(root, '.agents/skills'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# root\n')
  writeFileSync(join(root, 'src', 'AGENTS.md'), '# nested\n')
  writeFileSync(join(root, '.agents/plans/index.md'), '# 计划索引\n')
  writeFileSync(join(root, '.agents/skills/.gitkeep'), '')
  writeFileSync(join(root, MANIFEST_REL), '{}\n')
  commitAll(root)

  const local = normalizeManifest({
    gitPolicy: { rootAgents: 'local', nestedAgents: 'local', plans: 'local', skills: 'local', state: 'local' },
  })
  let plan = await detectGitReconcile(root, local, runner)
  assert.equal(plan.available, true)
  assert.deepEqual(plan.actions.map((a) => [a.op, a.class]), [
    ['untrack', 'rootAgents'], ['untrack', 'nestedAgents'], ['untrack', 'plans'], ['untrack', 'skills'], ['untrack', 'state'],
  ])
  assert.equal(plan.token, gitReconcileToken(plan.actions))
  assert.match(formatGitReconcile(plan), /待用户确认/)
  assert.match(formatGitReconcile(plan), new RegExp(plan.token))

  const refused = await executeGitReconcile(root, local, runner, { token: 'deadbeef' })
  assert.equal(refused.ok, false)
  assert.equal(refused.executed.length, 0)
  assert.equal(await gitTracked(root, 'AGENTS.md', runner), true)

  const done = await executeGitReconcile(root, local, runner, { token: plan.token })
  assert.equal(done.ok, true)
  assert.equal(done.executed.length, 5)
  for (const file of ['AGENTS.md', 'src/AGENTS.md', '.agents/plans/index.md', '.agents/skills/.gitkeep', MANIFEST_REL]) {
    assert.equal(existsSync(join(root, file)), true, `working tree file kept: ${file}`)
    assert.equal(await gitTracked(root, file, runner), false, `untracked from index: ${file}`)
  }
  assert.equal(done.remaining.actions.length, 0)
  assert.equal((await gitListUntrackedVisible(root, runner)).includes('AGENTS.md'), true)

  const allTrack = normalizeManifest({
    gitPolicy: { rootAgents: 'track', nestedAgents: 'track', plans: 'track', skills: 'track', state: 'track' },
  })
  plan = await detectGitReconcile(root, allTrack, runner)
  assert.ok(plan.actions.every((a) => a.op === 'track'))
  assert.deepEqual(plan.actions.map((a) => a.class).sort(), ['nestedAgents', 'plans', 'rootAgents', 'skills', 'state'])
  writeFileSync(join(root, '.agents/plans/new.md'), '# 新计划\n')
  const changed = await detectGitReconcile(root, allTrack, runner)
  assert.notEqual(changed.token, plan.token, 'a changed project state invalidates the old confirmation token')
  const stale = await executeGitReconcile(root, allTrack, runner, { token: plan.token })
  assert.equal(stale.ok, false)
  assert.equal(stale.executed.length, 0)
  assert.equal(await gitTracked(root, '.agents/plans/new.md', runner), false)
  const tracked = await executeGitReconcile(root, allTrack, runner, { token: changed.token })
  assert.equal(tracked.ok, true)
  assert.equal(tracked.remaining.actions.length, 0)
  for (const file of ['AGENTS.md', 'src/AGENTS.md', '.agents/plans/index.md', '.agents/plans/new.md', '.agents/skills/.gitkeep', MANIFEST_REL]) {
    assert.equal(await gitTracked(root, file, runner), true, `staged after confirmation: ${file}`)
  }

  const plain = tempDir(t)
  const nonGit = await detectGitReconcile(plain, allTrack, runner)
  assert.deepEqual(nonGit, { available: false, actions: [], token: null })
  assert.match(formatGitReconcile(nonGit), /不是 Git 仓库/)
  const noop = await executeGitReconcile(plain, allTrack, runner, {})
  assert.equal(noop.ok, true)
})

test('recipes, language stack detection, record validation and coverage', (t) => {
  assert.equal(listRecipes().length, 4)
  assert.deepEqual(listRecipes().map((r) => r.stack).sort(), ['go', 'node', 'python', 'rust'])
  const node = getRecipe(' Node ')
  assert.equal(node.stack, 'node')
  assert.ok(node.docs.some((doc) => doc.url.startsWith('https://')))
  assert.equal(getRecipe('cobol'), null)
  const root = tempDir(t)
  writeFileSync(join(root, 'package.json'), '{}\n')
  mkdirSync(join(root, 'py'))
  writeFileSync(join(root, 'py', 'pyproject.toml'), '[project]\nname="x"\n')
  mkdirSync(join(root, 'go'))
  writeFileSync(join(root, 'go', 'go.mod'), 'module x\n')
  const stacks = detectStacks(root)
  const byStack = Object.fromEntries(stacks.map((s) => [s.stack, s.roots]))
  assert.deepEqual(byStack.node, ['.'])
  assert.deepEqual(byStack.python, ['py'])
  assert.deepEqual(byStack.go, ['go'])
  const missing0 = missingScaffoldRecords(root, normalizeManifest({}))
  assert.deepEqual(missing0.map((m) => m.stack).sort(), ['go', 'node', 'python'])
  const bad = validateScaffoldRecord({})
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.length >= 4)
  assert.match(validateScaffoldRecord({ stack: 'node', tool: 'pnpm', command: 'pnpm init', docs: 'ftp://x' }).errors.join(';'), /http\(s\)/)
  assert.match(validateScaffoldRecord({ stack: 'node', tool: 'pnpm', command: 'pnpm init', docs: 'https://x', root: '../x' }).errors.join(';'), /root/)
  const good = validateScaffoldRecord({ stack: ' Node ', tool: 'pnpm', command: 'pnpm init', docs: 'https://pnpm.io', root: 'apps/web', version: '10' })
  assert.equal(good.ok, true)
  assert.equal(good.record.stack, 'node')
  assert.equal(good.record.root, 'apps/web')
  let manifest = normalizeManifest({})
  manifest = recordScaffold(manifest, { stack: 'node', tool: 'pnpm', command: 'pnpm init', docs: 'https://pnpm.io', root: '.', version: '10' }, new Date('2027-01-02T03:04:05Z'))
  assert.equal(manifest.scaffolds.length, 1)
  assert.equal(manifest.scaffolds[0].recordedAt, '2027-01-02T03:04:05.000Z')
  manifest = recordScaffold(manifest, { stack: 'node', tool: 'pnpm', command: 'pnpm create vite', docs: 'https://pnpm.io', root: '.', version: '11' }, new Date('2027-01-03T03:04:05Z'))
  assert.equal(manifest.scaffolds.length, 1)
  assert.equal(manifest.scaffolds[0].version, '11')
  assert.equal(manifest.scaffolds[0].recordedAt, '2027-01-03T03:04:05.000Z')
  manifest = recordScaffold(manifest, { stack: 'python', tool: 'uv', command: 'uv init', docs: 'https://docs.astral.sh/uv/', root: 'py' })
  assert.deepEqual(missingScaffoldRecords(root, manifest), [{ stack: 'go', name: 'Go', roots: ['go'] }])
})

test('plan index parsing, numbered creation, business dirs, resume selection and status updates', (t) => {
  const root = tempDir(t)
  const now = new Date('2027-01-02T10:00:00Z')
  const parsed = parsePlanIndex('# 计划索引\n\n## general\n\n- 01 - 标题一 (已完成)\n02 - 标题二 (进行中)\n\n## feature\n\n- 01 - 子计划 (待办)\n')
  assert.deepEqual(parsed.sections, ['general', 'feature'])
  assert.equal(parsed.entries.length, 3)
  assert.equal(parsed.entries[0].number, 1)
  assert.equal(parsed.entries[0].title, '标题一')
  assert.equal(parsed.entries[0].status, '已完成')
  assert.equal(parsed.entries[1].lineIndex, 5)
  assert.equal(parsed.entries[2].section, 'feature')
  assert.equal(slugify('实现 Alpha!!'), '实现-alpha')
  assert.equal(slugify(''), 'plan')

  const a = createPlan(root, { title: '实现 Alpha', slug: 'alpha' }, now)
  assert.equal(a.path, '.agents/plans/01-alpha.md')
  assert.equal(a.status, '进行中')
  const contentA = readFileSync(join(root, a.path), 'utf8')
  assert.match(contentA, /状态: 进行中/)
  assert.match(contentA, /## 执行记录/)
  const b = createPlan(root, { title: 'Beta plan', business: 'feature-x' }, now)
  assert.equal(b.path, '.agents/plans/feature-x/01-beta-plan.md')
  assert.equal(b.section, 'feature-x')
  const c = createPlan(root, { title: 'Third', status: '待办' }, now)
  assert.equal(c.path, '.agents/plans/02-third.md')
  assert.equal(c.status, '待办')
  let listed = listPlans(root)
  assert.deepEqual(listed.sections, ['general', 'feature-x'])
  assert.equal(listed.entries.length, 3)
  assert.equal(listed.entries.find((e) => e.path === a.path).exists, true)
  assert.equal(latestActivePlan(root).path, b.path, 'latest unfinished in index order')
  appendPlanLog(root, { path: a.path, line: '完成了初始化' }, now)
  assert.match(readFileSync(join(root, a.path), 'utf8'), /- 2027-01-02 \| 完成了初始化/)
  appendPlanLog(root, { path: a.path, line: '第二条' }, now)
  const logged = readFileSync(join(root, a.path), 'utf8')
  assert.ok(logged.indexOf('完成了初始化') < logged.indexOf('第二条'))
  const done = updatePlanStatus(root, { path: a.path, status: '已完成' }, now)
  assert.equal(done.path, a.path)
  assert.equal(done.entry.status, '已完成')
  assert.equal(done.entry.path, a.path)
  assert.match(readFileSync(join(root, a.path), 'utf8'), /状态: 已完成/)
  assert.match(readFileSync(join(root, PLANS_INDEX_REL), 'utf8'), /01 - 实现 Alpha \(已完成\)/)
  assert.equal(latestActivePlan(root).path, b.path)
  const archived = updatePlanStatus(root, { path: b.path, status: '已归档' }, now)
  assert.equal(archived.path, '.agents/plans/archived/feature-x/01-beta-plan.md')
  assert.equal(archived.entry.status, '已归档')
  assert.equal(archived.entry.path, archived.path)
  assert.equal(archived.entry.exists, true)
  assert.equal(existsSync(join(root, b.path)), false)
  assert.equal(existsSync(join(root, archived.path)), true)
  listed = listPlans(root)
  const archivedEntry = listed.entries.find((e) => e.status === '已归档')
  assert.equal(archivedEntry.path, archived.path)
  assert.equal(archivedEntry.exists, true)
  assert.match(buildResumeContext(root, { cwd: root }), /02-third\.md（待办）Third/)
  assert.throws(() => updatePlanStatus(root, { path: c.path, status: '不存在' }, now), /status 必须是/)
  assert.throws(() => resolvePlanPath(root, '../outside.md'), /计划路径必须位于/)
  assert.throws(() => createPlan(root, { title: '' }, now), /title 不能为空/)
  assert.throws(() => appendPlanLog(root, { path: a.path, line: '  ' }, now), /line 不能为空/)
  assert.ok(STATUSES.includes('进行中'))
})

test('appendPlanLog creates the record section when missing', (t) => {
  const root = tempDir(t)
  const plan = createPlan(root, { title: 'No log section', content: '# No log\n\n## 目标\n\nx\n' }, new Date('2027-01-02T10:00:00Z'))
  appendPlanLog(root, { path: plan.path, line: 'first' }, new Date('2027-01-02T10:00:00Z'))
  const text = readFileSync(join(root, plan.path), 'utf8')
  assert.match(text, /## 执行记录\n\n- 2027-01-02 \| first/)
})

test('inspect/check/plan/apply on a fresh git repo: safe creates, no overwrites, idempotent, managed gitignore', async (t) => {
  const root = initRepo(t)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.js'), 'export {}\n')
  writeFileSync(join(root, 'README.md'), '# 自定义 README\n')
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n')
  const runner = createGitRunner()
  let manifest = await effectiveManifest(root, runner)
  assert.deepEqual(manifest.keyDirs, ['src'])
  assert.deepEqual(manifest.gitPolicy, DEFAULT_GIT_POLICY)
  let inspect = await inspectProject(root, manifest, runner)
  assert.equal(inspect.docs.total, 5)
  assert.equal(inspect.docs.present, 1)
  assert.equal(inspect.gitignore.exists, true)
  assert.equal(inspect.gitignore.hasManagedBlock, false)
  assert.match(formatInspect(inspect), /项目根：/)
  let check = await checkProject(root, manifest, runner)
  assert.equal(check.ok, false)
  const codes = check.issues.map((i) => i.code)
  assert.ok(codes.includes('MISSING_DOC'))
  assert.ok(codes.includes('MISSING_PLANS_INDEX'))
  assert.ok(codes.includes('GITIGNORE_POLICY'))
  assert.match(formatCheck(check), /未通过/)
  const plan = buildApplyPlan(root, manifest)
  const rels = plan.operations.map((op) => op.rel)
  assert.ok(rels.includes('AGENTS.md'))
  assert.ok(rels.includes('src/README.md'))
  assert.ok(rels.includes('src/AGENTS.md'))
  assert.ok(rels.includes('src/index.md'))
  assert.ok(rels.includes(PLANS_INDEX_REL))
  assert.ok(rels.includes('.agents/skills/.gitkeep'))
  assert.ok(rels.includes('.gitignore'))
  assert.ok(rels.includes(MANIFEST_REL))
  assert.ok(rels.includes('.gitattributes'))
  assert.ok(rels.includes('.editorconfig'))
  assert.ok(!rels.includes('README.md'), 'existing README is not in the plan')
  assert.match(formatApplyPlan(plan), /待执行操作/)
  const applied = applyStewardPlan(root, manifest)
  assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), '# 自定义 README\n')
  assert.ok(applied.created.includes('AGENTS.md'))
  assert.ok(applied.created.includes('src/index.md'))
  assert.ok(applied.changed.includes('.gitignore'))
  const gitignore = readFileSync(join(root, '.gitignore'), 'utf8')
  assert.ok(gitignore.startsWith('node_modules/\n'))
  assert.ok(gitignore.includes(GITIGNORE_BEGIN))
  assert.ok(gitignore.includes('**/AGENTS.md'))
  assert.equal(await gitIgnored(root, 'AGENTS.md', runner), true)
  assert.equal(await gitIgnored(root, 'README.md', runner), false)
  assert.equal(await gitIgnored(root, 'src/index.md', runner), false)
  const saved = JSON.parse(readFileSync(join(root, MANIFEST_REL), 'utf8'))
  assert.equal(saved.version, 1)
  assert.deepEqual(saved.gitPolicy, DEFAULT_GIT_POLICY)
  const after = await effectiveManifest(root, runner)
  const check2 = await checkProject(root, after, runner)
  assert.equal(check2.ok, true)
  assert.ok(!check2.issues.some((i) => i.severity === 'error'))
  const applied2 = applyStewardPlan(root, after)
  assert.deepEqual(applied2.created, [])
  assert.ok(applied2.changed.includes(MANIFEST_REL))
  assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8').includes('Project Steward'), true)
})

test('git policy changes: set root track unignores root AGENTS while nested AGENTS stay ignored; tracked-while-local is reported', async (t) => {
  const root = initRepo(t)
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'README.md'), '# r\n')
  const runner = createGitRunner()
  let manifest = await effectiveManifest(root, runner)
  applyStewardPlan(root, manifest)
  commitAll(root)
  writeFileSync(join(root, '.gitignore'), `${readFileSync(join(root, '.gitignore'), 'utf8')}\n# keep\n`)
  manifest = await effectiveManifest(root, runner)
  const rootTrack = withGitPolicy(manifest, 'rootAgents', 'track')
  const applied = applyStewardPlan(root, rootTrack)
  assert.ok(applied.changed.includes('.gitignore'))
  const gi = readFileSync(join(root, '.gitignore'), 'utf8')
  assert.ok(gi.includes('!/AGENTS.md'))
  assert.ok(gi.includes('**/AGENTS.md'))
  assert.ok(gi.includes('# keep'))
  assert.equal(await gitIgnored(root, 'AGENTS.md', runner), false)
  writeFileSync(join(root, 'src', 'AGENTS.md'), '# nested new\n')
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  writeFileSync(join(root, 'src', 'deep', 'AGENTS.md'), '# deep\n')
  assert.equal(await gitIgnored(root, 'src/AGENTS.md', runner), true)
  assert.equal(await gitIgnored(root, 'src/deep/AGENTS.md', runner), true)
  // Track the root file explicitly while policy says track, then force local.
  gitOk(root, 'add', '-f', 'AGENTS.md')
  gitOk(root, 'commit', '-q', '-m', 'track root agents')
  // root AGENTS.md is tracked; forcing local must report a conflict, not untrack.
  const forcedLocal = withGitPolicy(await effectiveManifest(root, runner), 'rootAgents', 'local')
  applyStewardPlan(root, forcedLocal)
  const conflicts = await gitPolicyConflicts(root, await effectiveManifest(root, runner), runner)
  assert.ok(conflicts.some((c) => c.class === 'rootAgents' && c.kind === 'tracked-while-local'))
  const check = await checkProject(root, await effectiveManifest(root, runner), runner)
  assert.ok(check.issues.some((i) => i.code === 'TRACKED_WHILE_LOCAL' && i.severity === 'warn'))
  check.issues.forEach((i) => assert.ok(i.severity === 'warn' || i.severity === 'error'))
})

test('scaffold warning appears in check and disappears after recordScaffold; VERSION only created when requested', async (t) => {
  const root = initRepo(t)
  writeFileSync(join(root, 'package.json'), '{"name":"x"}\n')
  writeFileSync(join(root, 'README.md'), '# r\n')
  const runner = createGitRunner()
  let manifest = await effectiveManifest(root, runner)
  applyStewardPlan(root, manifest)
  let check = await checkProject(root, await effectiveManifest(root, runner), runner)
  assert.ok(check.issues.some((i) => i.code === 'MISSING_SCAFFOLD_RECORD' && i.severity === 'warn'))
  manifest = recordScaffold(await effectiveManifest(root, runner), { stack: 'node', tool: 'pnpm', command: 'pnpm init', docs: 'https://pnpm.io' })
  saveManifest(root, manifest)
  check = await checkProject(root, await effectiveManifest(root, runner), runner)
  assert.ok(!check.issues.some((i) => i.code === 'MISSING_SCAFFOLD_RECORD'))
  assert.equal(existsSync(join(root, 'VERSION')), false)
  const planWithVersion = buildApplyPlan(root, await effectiveManifest(root, runner), { version: '1.2.3' })
  assert.ok(planWithVersion.operations.some((op) => op.rel === 'VERSION'))
  assert.equal(existsSync(join(root, 'VERSION')), false, 'plan only previews, never writes')
  const applied = applyStewardPlan(root, await effectiveManifest(root, runner), { version: '1.2.3' })
  assert.ok(applied.created.includes('VERSION'))
  assert.equal(readFileSync(join(root, 'VERSION'), 'utf8'), '1.2.3\n')
})
