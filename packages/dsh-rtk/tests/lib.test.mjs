import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RTK_MIN_VERSION,
  DEFAULT_FILTERS,
  BUILTIN_DENY,
  DETAIL_FLAG_RE,
  parseRtkVersion,
  compareVersions,
  isVersionAtLeast,
  buildRtkEnv,
  injectRtkEnv,
  createLruCache,
  splitShellSegments,
  tokenizeShellSegment,
  findHeadIndex,
  headOfSegment,
  analyzePrefixCommand,
  validateAndApplyRewrite,
  parseRewriteResult,
  isReadingTarget,
  filterSpecFor,
  familyOfCommand,
  stripAnsi,
  cleanOutput,
  windowOutput,
  stripVitestPassingLines,
  estimateTokens,
  guardCandidate,
  compressStdout,
  finalizePipeCandidate,
  spillHint,
  localDateKey,
  parseDateKey,
  addDaysKey,
  bucketKey,
  sanitizeWorkdir,
  parseGainJson,
  aggregateOverview,
} from '../lib.js'

test('version helpers: parse, compare, minimum 1.4.0', () => {
  assert.equal(RTK_MIN_VERSION, '1.4.0')
  assert.equal(parseRtkVersion('rtk 1.4.0'), '1.4.0')
  assert.equal(parseRtkVersion('rtk v1.4.0-beta.2'), '1.4.0')
  assert.equal(parseRtkVersion('no version here'), null)
  assert.equal(compareVersions('1.4.0', '1.10.0'), -1)
  assert.equal(compareVersions('1.4.0', '1.4'), 0)
  assert.equal(compareVersions('2.0.0', '1.4.0'), 1)
  assert.equal(isVersionAtLeast('1.4.0'), true)
  assert.equal(isVersionAtLeast('1.3.9'), false)
  assert.equal(isVersionAtLeast(null), false)
})

test('buildRtkEnv isolates ledger env and strips inherited overrides', () => {
  const env = buildRtkEnv(
    { PATH: '/bin', RTK_DB_PATH: '/user/rtk.db', DSH_RTK_DB_PATH: '/x', RTK_RECALL_DB: '/y', OTHER: '1' },
    { dshHome: '/home/u/.dsh' },
  )
  assert.equal(env.PATH, '/bin')
  assert.equal(env.OTHER, '1')
  assert.equal(env.RTK_DB_PATH, '/home/u/.dsh/rtk/history.db')
  assert.equal(env.RTK_RECALL_DB, '/home/u/.dsh/rtk/recall.db')
  assert.equal(env.RTK_CONFIG_DIR, '/home/u/.dsh/rtk/config')
  assert.equal(env.DSH_RTK_DB_PATH, undefined)
  assert.equal(env.RTK_RECALL, '0')
  assert.equal(env.RTK_TEE, '0')
  assert.equal(env.RTK_TELEMETRY_DISABLED, '1')
  assert.equal(env.RTK_NO_TOML, undefined)
  assert.equal(buildRtkEnv({}, { dshHome: '/h', noToml: true }).RTK_NO_TOML, '1')
  // no DSH home -> no ledger paths, inherited ones still removed
  const bare = buildRtkEnv({ RTK_DB_PATH: '/x' }, { dshHome: '' })
  assert.equal(bare.RTK_DB_PATH, undefined)
})

test('injectRtkEnv prefixes env assignments only to rtk segments', () => {
  const env = { RTK_DB_PATH: '/my home/rtk/history.db', RTK_RECALL_DB: '/my home/rtk/recall.db', BAD_KEY: undefined, 'not-valid': 'x' }
  const out = injectRtkEnv('cd /tmp && rtk git status; echo done', env)
  assert.equal(out, "cd /tmp && RTK_DB_PATH='/my home/rtk/history.db' RTK_RECALL_DB='/my home/rtk/recall.db' rtk git status ; echo done")
  assert.equal(injectRtkEnv('git status', env), 'git status')
  assert.equal(injectRtkEnv('rtk git status', {}), 'rtk git status')
  // single quotes inside values are escaped for sh
  assert.equal(injectRtkEnv('rtk ls', { RTK_DB_PATH: "/a'b" }), "RTK_DB_PATH='/a'\\''b' rtk ls")
})

test('LRU cache evicts least recently used and refreshes recency on get', () => {
  const cache = createLruCache(2)
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  assert.equal(cache.get('b'), undefined)
  assert.equal(cache.get('a'), 1)
  assert.equal(cache.get('c'), 3)
  assert.equal(cache.size, 2)
  cache.clear()
  assert.equal(cache.size, 0)
})

test('splitShellSegments splits compound commands and rejects unsafe constructs', () => {
  const ok = splitShellSegments('cd /tmp && git status || echo fail | cat')
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.segments.map((s) => s.text), ['cd /tmp', 'git status', 'echo fail', 'cat'])
  assert.deepEqual(ok.seps, ['&&', '||', '|'])
  assert.equal(splitShellSegments('a; b\nc').ok, true)
  for (const [cmd, reason] of [
    ['echo $(date)', 'substitution'],
    ['echo `date`', 'substitution'],
    ['ls > out.txt', 'redirection'],
    ['cat < in.txt', 'redirection'],
    ['sleep 1 &', 'background'],
    ['(cd x && ls)', 'grouping'],
    ['{ ls; }', 'grouping'],
    ['ls # comment', 'comment'],
    ['echo "unterminated', 'quote'],
  ]) {
    assert.deepEqual(splitShellSegments(cmd), { ok: false, reason }, cmd)
  }
  // substitution inside double quotes is also rejected
  assert.equal(splitShellSegments('echo "$(pwd)"').ok, false)
  // single quotes are literal
  assert.equal(splitShellSegments("echo '$(pwd)'").ok, true)
})

test('tokenizeShellSegment unquotes values, keeps raw, null on unbalanced quotes', () => {
  const tokens = tokenizeShellSegment(`FOO=1 git commit -m "fix: x y" 'a b'`)
  assert.deepEqual(tokens.map((t) => t.value), ['FOO=1', 'git', 'commit', '-m', 'fix: x y', 'a b'])
  assert.equal(tokens[0].raw, 'FOO=1')
  assert.equal(tokens[5].raw, "'a b'")
  assert.equal(tokenizeShellSegment('echo "oops'), null)
})

test('findHeadIndex skips env assignments and safe wrapper words', () => {
  const head = (cmd) => {
    const tokens = tokenizeShellSegment(cmd)
    return tokens[findHeadIndex(tokens)]?.value
  }
  assert.equal(head('git status'), 'git')
  assert.equal(head('FOO=1 BAR=2 git status'), 'git')
  assert.equal(head('env FOO=1 git status'), 'git')
  assert.equal(head('time -p git status'), 'git')
  assert.equal(head('command -- git status'), 'git')
  assert.equal(head('nohup rtk git status'), 'rtk')
  assert.equal(headOfSegment('env -i FOO=1 ls'), 'ls')
  assert.equal(headOfSegment('unbalanced "quote'), '')
})

test('DETAIL_FLAG_RE detects detail flags but not ordinary flags', () => {
  for (const flag of ['-v', '-vv', '--verbose', '--nocapture', '--collect-only', '--reporter=dot', '--tb=short', '--capture=no', '-s', '-rA']) {
    assert.equal(DETAIL_FLAG_RE.test(`pytest ${flag}`), true, flag)
  }
  for (const cmd of ['git status', 'ls -la', 'pytest -q', 'cargo test --release', 'rg -n foo']) {
    assert.equal(DETAIL_FLAG_RE.test(cmd), false, cmd)
  }
})

test('analyzePrefixCommand allows simple commands and rejects guarded shapes', () => {
  assert.equal(analyzePrefixCommand('git status').ok, true)
  assert.equal(analyzePrefixCommand('FOO=1 git status && env BAR=2 ls').ok, true)
  // aws is in the builtin deny list; a command made only of denied segments short-circuits
  assert.deepEqual(analyzePrefixCommand('aws s3 ls', {}), { ok: false, reason: 'deny' })
  assert.ok(BUILTIN_DENY.includes('aws'))
  const denied = (cmd, opts) => {
    const r = analyzePrefixCommand(cmd, opts)
    return r.ok ? 'ok' : r.reason
  }
  assert.equal(denied(''), 'empty')
  assert.equal(denied('   '), 'empty')
  assert.equal(denied('echo hi > out.txt'), 'complex-shell:redirection')
  assert.equal(denied('echo $(date)'), 'complex-shell:substitution')
  assert.equal(denied('pytest -v'), 'detail-flag')
  assert.equal(denied('npm run lint'), 'script-run')
  assert.equal(denied('pnpm run test'), 'script-run')
  assert.equal(denied('sudo ls'), 'unsafe-head')
  assert.equal(denied('timeout 5 cargo test'), 'unsafe-head')
  assert.equal(denied('xargs rm'), 'unsafe-head')
  assert.equal(denied('rtk git status'), 'already-rtk')
  assert.equal(denied('tail -f app.log', { logFilterMode: 'skip' }), 'log-target')
  // custom deny entries only block their own segment; other segments still get analysed
  assert.equal(denied('kubectl get pods', { denyCommands: ['kubectl'] }), 'deny')
  assert.equal(denied('kubectl get pods && git status', { denyCommands: ['kubectl'] }), 'ok')
})

test('validateAndApplyRewrite accepts verified rtk prefixes and only exact canonical rewrites', () => {
  const v = (a, b, opts) => validateAndApplyRewrite(a, b, opts)
  let r = v('git status', 'rtk git status')
  assert.deepEqual([r.ok, r.changed, r.command], [true, 1, 'rtk git status'])
  r = v('cd /tmp && git status', 'cd /tmp && rtk git status')
  assert.deepEqual([r.ok, r.changed, r.command], [true, 1, 'cd /tmp && rtk git status'])
  // structural tampering is rejected
  assert.equal(v('git status', 'rtk git status --short').ok, false)
  assert.equal(v('git status', 'rtk git status').reason, undefined)
  assert.equal(v('git status && ls', 'rtk git status | rtk ls').ok, false)
  assert.equal(v('git status', 'rtk git status && echo x').ok, false)
  assert.equal(v('npm run lint', 'rtk lint').ok, false)
  assert.equal(v('git status', 'echo rtk git status').ok, false)
  // whole segment dropped -> invalid
  r = v('cd /tmp && git status && cargo test', 'cd /tmp && aws s3 ls && rtk cargo test')
  assert.equal(r.ok, false)
  // per-segment guard restore: aws / detail flags are restored, others still applied
  r = v('cd x && aws s3 ls && cargo test', 'cd x && rtk aws s3 ls && rtk cargo test')
  assert.deepEqual([r.ok, r.changed, r.restored, r.command], [true, 1, 1, 'cd x && aws s3 ls && rtk cargo test'])
  r = v('git status && pytest -v', 'rtk git status && rtk pytest -v')
  assert.deepEqual([r.ok, r.changed, r.restored, r.command], [true, 1, 1, 'rtk git status && pytest -v'])
  // no-op passes with changed=0
  r = v('echo hi', 'echo hi')
  assert.deepEqual([r.ok, r.changed, r.command], [true, 0, 'echo hi'])
})

test('validateAndApplyRewrite accepts rtk 1.4.0 canonical rewrites only when every argument is preserved', () => {
  const applied = (from, to, command = to) => {
    const r = validateAndApplyRewrite(from, to)
    assert.deepEqual([r.ok, r.changed, r.command], [true, 1, command], `${from} -> ${to}`)
  }
  applied('cat service.log', 'rtk read service.log')
  applied('cat -n a.txt b.txt', 'rtk read -n a.txt b.txt')
  applied('head -20 app.js', 'rtk read app.js --head-lines 20')
  applied('head app.js', 'rtk read app.js --head-lines 10')
  applied('head -n 20 app.js', 'rtk read app.js --head-lines 20')
  applied('head --lines=20 app.js', 'rtk read app.js --head-lines 20')
  applied('tail -n 100 app.log', 'rtk read app.log --tail-lines 100')
  applied('tail --lines=20 app.log', 'rtk read app.log --tail-lines 20')
  applied('tail -100 app.log', 'rtk read app.log --tail-lines 100')
  applied('vitest run foo.test.ts', 'rtk vitest foo.test.ts')
  applied('pnpm exec vitest run --coverage', 'rtk vitest --coverage')
  applied('pnpm exec vitest run foo', 'rtk vitest foo')
  applied('npx vitest run', 'rtk vitest')
  applied('pnpm vitest run', 'rtk vitest')
  applied('cd /tmp && cat service.log', 'cd /tmp && rtk read service.log')
  applied('env FOO=1 vitest run --run', 'env FOO=1 rtk vitest --run')
  // Tampered, lossy, or unlisted canonical rewrites are refused as a whole.
  for (const [from, to] of [
    ['cat a.txt', 'rtk read b.txt'],
    ['cat a.txt b.txt', 'rtk read a.txt'],
    ['cat a.txt', 'rtk read a.txt --head-lines 10'],
    ['head -20 app.js', 'rtk read app.js --head-lines 5'],
    ['tail app.js', 'rtk read app.js --tail-lines 10'],
    ['vitest run foo bar', 'rtk vitest foo'],
    ['pnpm exec vitest run foo bar', 'rtk vitest foo'],
    ['pnpm run test', 'rtk vitest'],
  ]) {
    assert.equal(validateAndApplyRewrite(from, to).ok, false, `${from} -> ${to}`)
  }
  // A denied head still restores only its own segment.
  const denied = validateAndApplyRewrite('cat service.log && rtk git status', 'rtk read service.log && rtk git status', { denyCommands: ['cat'] })
  assert.deepEqual([denied.ok, denied.changed, denied.restored, denied.command], [true, 0, 1, 'cat service.log && rtk git status'])
})

test('parseRewriteResult maps rtk rewrite exit codes', () => {
  assert.deepEqual(parseRewriteResult(0, 'rtk git status\n', ''), { kind: 'rewrite', text: 'rtk git status' })
  assert.deepEqual(parseRewriteResult(3, 'rtk git status', ''), { kind: 'rewrite', text: 'rtk git status' })
  assert.deepEqual(parseRewriteResult(1, '', ''), { kind: 'none' })
  assert.deepEqual(parseRewriteResult(2, '', 'blocked by rule'), { kind: 'deny', message: 'blocked by rule' })
  assert.deepEqual(parseRewriteResult(2, 'rule says no', ''), { kind: 'deny', message: 'rule says no' })
  assert.deepEqual(parseRewriteResult(2, '', ''), { kind: 'deny-silent' })
  assert.equal(parseRewriteResult(4, '', 'boom').kind, 'error')
  assert.equal(parseRewriteResult(0, '', '').kind, 'error')
})

test('isReadingTarget classifies reading / log / none', () => {
  assert.equal(isReadingTarget('cat README.md'), 'reading')
  assert.equal(isReadingTarget('sed -n "1,20p" src/a.ts'), 'reading')
  assert.equal(isReadingTarget('head -n 20 a.py && tail -n 5 b.rs'), 'reading')
  assert.equal(isReadingTarget('cat app.log'), 'log')
  assert.equal(isReadingTarget('tail -n 50 server.err'), 'log')
  assert.equal(isReadingTarget('tail -f app'), 'log')
  assert.equal(isReadingTarget('journalctl -u x'), 'log')
  assert.equal(isReadingTarget('git show README.md'), 'reading')
  assert.equal(isReadingTarget('git show run.log'), 'log')
  assert.equal(isReadingTarget('git status'), 'none')
  // grep / rg are search results (filterable), not file-reading targets
  assert.equal(isReadingTarget('rg TODO src'), 'none')
  assert.equal(isReadingTarget('echo hi'), 'none')
  // sed -i is an edit, not a read
  assert.equal(isReadingTarget('sed -i s/a/b/ file.txt'), 'none')
})

test('filterSpecFor and familyOfCommand map command families', () => {
  assert.equal(filterSpecFor('git log --oneline'), 'git-log')
  assert.equal(filterSpecFor('git diff HEAD'), 'git-diff')
  assert.equal(filterSpecFor('git show abc'), 'git-diff')
  assert.equal(filterSpecFor('git status'), 'git-status')
  assert.equal(filterSpecFor('rg foo'), 'grep')
  assert.equal(filterSpecFor('grep -n foo a.txt'), 'grep')
  assert.equal(filterSpecFor('find . -name "*.js"'), 'find')
  assert.equal(filterSpecFor('vitest run'), 'vitest')
  assert.equal(filterSpecFor('pnpm test'), 'vitest')
  assert.equal(filterSpecFor('npm run test'), 'vitest')
  assert.equal(filterSpecFor('npm run lint'), null)
  assert.equal(filterSpecFor('cargo test'), 'cargo-test')
  assert.equal(filterSpecFor('pytest -q'), 'pytest')
  assert.equal(filterSpecFor('ls -la'), null)
  assert.equal(familyOfCommand('git status'), 'git status')
  assert.equal(familyOfCommand('pnpm run lint'), 'pnpm run')
  assert.equal(familyOfCommand('FOO=1 /usr/bin/rg foo'), 'rg')
  assert.equal(familyOfCommand(''), 'unknown')
})

test('cleanOutput strips ANSI / CR progress frames and folds identical lines', () => {
  assert.equal(stripAnsi('\u001b[31mred\u001b[0m'), 'red')
  assert.equal(cleanOutput('a\nb\na\nb\na\nb\n'), 'a\nb\na\nb\na\nb\n')
  assert.equal(cleanOutput('spam\nspam\nspam\n'), 'spam [x3]\n')
  assert.equal(cleanOutput('x\ny\nz\n'), 'x\ny\nz\n')
  assert.equal(cleanOutput('frame1\rframe2\n\u001b[32mok\u001b[0m'), 'frame2\nok')
  assert.equal(cleanOutput('a\na\n'), 'a\na\n')
})

test('windowOutput keeps head and tail with an omission marker', () => {
  const lines = Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join('\n') + '\n'
  assert.equal(windowOutput(lines, 2, 3), 'L1\nL2\n[+5 lines omitted]\nL8\nL9\nL10\n')
  assert.equal(windowOutput(lines, 5, 5), lines) // fits -> untouched
  assert.equal(windowOutput('only one line'), 'only one line')
})

test('stripVitestPassingLines removes ✓ lines only and reports count', () => {
  const src = ' ✓ ok one\n ✓ ok two\n FAIL src/a.test.ts\n × boom\n'
  const r = stripVitestPassingLines(src)
  assert.equal(r.removed, 2)
  assert.equal(r.text, ' FAIL src/a.test.ts\n × boom\n')
  assert.deepEqual(stripVitestPassingLines('no checks'), { text: 'no checks', removed: 0 })
})

test('estimateTokens and spillHint', () => {
  assert.equal(estimateTokens(0), 0)
  assert.equal(estimateTokens(1), 1)
  assert.equal(estimateTokens(400), 100)
  assert.equal(spillHint('/tmp/a.txt', 400), '[rtk: compressed stdout; full original (400 bytes) saved at /tmp/a.txt. Use read with offset/limit or grep on that path to retrieve.]\n')
  assert.equal(spillHint('', 400), '')
})

test('guardCandidate blocks fabricated success, lost evidence, markers, hashes and invented folds', () => {
  assert.equal(guardCandidate('ok\nok', 'Tests: 5 passed\n[+1 line omitted]'), 'fabricated-success')
  assert.equal(guardCandidate('Tests: 5 passed', '5 passed'), null)
  const failing = 'FAIL src/a.test.ts\n× boom\nTests: 1 failed\n'
  assert.equal(guardCandidate(failing, '[+4 lines omitted]\n'), 'lost-failure')
  assert.equal(guardCandidate(failing, 'FAIL src/a.test.ts\n× boom\nTests: 1 failed (abridged)'), null)
  const marked = 'head\n[+3 hidden: rtk recall abcdef0123]\ntail\n'
  assert.equal(guardCandidate(marked, 'head\ntail\n'), 'marker-lost')
  assert.equal(guardCandidate(marked, marked), null)
  const gitlog = 'commit 1234567abcd\nmessage\ncommit 89abcdef012\nmessage\n'
  assert.equal(guardCandidate(gitlog, 'message\nmessage\n', { filter: 'git-log' }), 'lost-hash')
  assert.equal(guardCandidate(gitlog, gitlog, { filter: 'git-log' }), null)
  // hashes only matter for git filters / git mode
  assert.equal(guardCandidate('id 1234567abcd\nend', 'id\nend', { filter: 'grep' }), null)
  assert.equal(guardCandidate('files\n', 'files\n[+12 more files]\n'), 'listing-fold')
  assert.equal(guardCandidate('files\n[+12 more files]\n', 'files\n[+12 more files]\n'), null)
  assert.equal(guardCandidate('abc', '   '), 'empty-output')
})

test('compressStdout applies reading/log/vitest/filter priorities and guards', async () => {
  const long = (marker) => `${marker}\n` + 'x'.repeat(100) + '\n' + Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n')
  // low-bytes
  let r = await compressStdout({ text: 'short', command: 'git status', filters: DEFAULT_FILTERS, options: {}, runRtkPipe: async () => ({ ok: true, text: 'x' }) })
  assert.deepEqual([r.ok, r.reason], [false, 'low-bytes'])
  // reading target untouched
  r = await compressStdout({ text: long('src'), command: 'cat README.md', filters: DEFAULT_FILTERS, options: {}, runRtkPipe: async () => ({ ok: true, text: 'x' }) })
  assert.deepEqual([r.ok, r.reason], [false, 'reading-target'])
  // log: clean + window locally, no rtk pipe call
  let called = 0
  const logText = Array.from({ length: 400 }, (_, i) => `log line ${i}`).join('\n') + '\n'
  r = await compressStdout({ text: logText, command: 'tail -n 400 app.log', filters: DEFAULT_FILTERS, options: { windowHeadLines: 2, windowTailLines: 2 }, runRtkPipe: async () => { called += 1; return { ok: true, text: 'x' } } })
  assert.equal(called, 0)
  assert.equal(r.ok, true)
  assert.equal(r.filter, 'window')
  assert.equal(r.mode, 'log')
  assert.ok(r.text.startsWith('log line 0\nlog line 1\n[+396 lines omitted]\nlog line 398\nlog line 399\n'))
  // logFilterMode skip removes window/hook
  r = await compressStdout({ text: logText, command: 'tail -n 400 app.log', filters: DEFAULT_FILTERS, options: { logFilterMode: 'skip' }, runRtkPipe: async () => ({ ok: true, text: 'x' }) })
  assert.deepEqual([r.ok, r.reason], [false, 'no-filter'])
  // vitest: local ✓ stripping only
  const vt = ' ✓ one\n ✓ two\n FAIL a.test.ts\n × boom\n' + 'y'.repeat(300)
  r = await compressStdout({ text: vt, command: 'pnpm test', filters: DEFAULT_FILTERS, options: {}, runRtkPipe: async () => ({ ok: true, text: 'never' }) })
  assert.equal(r.ok, true)
  assert.equal(r.filter, 'vitest')
  assert.equal(r.mode, 'vitest')
  assert.ok(!r.text.includes('✓ one'))
  assert.ok(r.text.includes('FAIL a.test.ts'))
  // generic filter: calls rtk pipe
  const logLike = 'commit 1234567abcd\n' + 'm'.repeat(100) + '\n' + Array.from({ length: 40 }, (_, i) => `more ${i}`).join('\n')
  let gotFilter = null
  r = await compressStdout({ text: logLike, command: 'git log', filters: DEFAULT_FILTERS, options: {}, runRtkPipe: async (filter, text) => { gotFilter = filter; assert.equal(text, logLike); return { ok: true, text: '1234567abcd\n' + 'm'.repeat(10) } } })
  assert.equal(gotFilter, 'git-log')
  assert.equal(r.ok, true)
  assert.equal(r.filter, 'git-log')
  // filter not enabled -> falls back to clean (hook) if changed, else no-filter
  r = await compressStdout({ text: logLike, command: 'git log', filters: ['git-status'], options: {}, runRtkPipe: async () => ({ ok: false, reason: 'should-not-run' }) })
  assert.deepEqual([r.ok, r.reason], [false, 'no-filter'])
  // rtk pipe failure -> pipe-failed
  r = await compressStdout({ text: logLike, command: 'git log', filters: DEFAULT_FILTERS, options: {}, runRtkPipe: async () => ({ ok: false, reason: 'pipe-timeout' }) })
  assert.deepEqual([r.ok, r.reason, r.filter], [false, 'pipe-timeout', 'git-log'])
  // guard block -> guard:<reason>
  r = await compressStdout({ text: logLike, command: 'git log', filters: DEFAULT_FILTERS, options: {}, runRtkPipe: async () => ({ ok: true, text: 'nope' }) })
  assert.deepEqual([r.ok, r.reason], [false, 'guard:lost-hash'])
})

test('finalizePipeCandidate prices visible bytes, cap and minGainRatio', () => {
  const original = 'a'.repeat(1000)
  let r = finalizePipeCandidate({ originalText: original, candidateText: 'a'.repeat(500), hintText: '', stderrText: '' })
  assert.equal(r.ok, true)
  // no measurable gain -> rejected
  r = finalizePipeCandidate({ originalText: original, candidateText: 'a'.repeat(990), hintText: '', stderrText: '' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'guard:low-gain')
  // hint bytes count against the gain
  r = finalizePipeCandidate({ originalText: original, candidateText: 'a'.repeat(500), hintText: 'h'.repeat(600), stderrText: '' })
  assert.equal(r.ok, false)
  // cap applies to final stdout
  r = finalizePipeCandidate({ originalText: 'a'.repeat(100000), candidateText: 'a'.repeat(70000), hintText: '', stderrText: '', stdoutCapBytes: 64000 })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'guard:cap-overflow')
  // stderr participates in both sides of the price: 900/1000 alone passes, but with 2000 bytes stderr it is 2964/3064
  r = finalizePipeCandidate({ originalText: original, candidateText: 'a'.repeat(900), hintText: '', stderrText: 'e'.repeat(2000), minGainRatio: 0.95 })
  assert.equal(r.ok, false)
})

test('date helpers and sanitizeWorkdir', () => {
  assert.equal(localDateKey(new Date(2027, 0, 2, 12)), '2027-01-02')
  assert.equal(addDaysKey('2027-01-02', -1), '2027-01-01')
  assert.equal(addDaysKey('2026-12-31', 1), '2027-01-01')
  assert.equal(bucketKey('2027-01-06', 'month'), '2027-01')
  assert.equal(bucketKey('2027-01-06', 'week'), '2027-01-04')
  assert.equal(bucketKey('2027-01-06', 'day'), '2027-01-06')
  assert.equal(parseDateKey('2027-01-02').getMonth(), 0)
  assert.equal(sanitizeWorkdir('/Users/cale/proj/sub', '/Users/cale'), '~/proj/sub')
  assert.equal(sanitizeWorkdir('/Users/cale', '/Users/cale'), '~')
  assert.equal(sanitizeWorkdir('/Users/cale/proj/sub', '/other-home'), '…/proj/sub')
  assert.equal(sanitizeWorkdir('', '/h'), '.')
})

test('parseGainJson accepts rtk gain -f json shape and rejects garbage', () => {
  const ok = parseGainJson(JSON.stringify({ summary: { total_saved: 1200, total_commands: 3 }, daily: [{ date: '2027-01-02', saved_tokens: 300, commands: 2 }] }))
  assert.deepEqual(ok, { ok: true, daily: [{ date: '2027-01-02', savedTokens: 300, commands: 2 }], totalSavedTokens: 1200, totalCommands: 3 })
  assert.deepEqual(parseGainJson('not json'), { ok: false })
  assert.deepEqual(parseGainJson('[]'), { ok: false })
  const alt = parseGainJson(JSON.stringify({ summary: { saved_tokens: 10 }, daily: 'bad' }))
  assert.equal(alt.ok, true)
  assert.equal(alt.totalSavedTokens, 10)
  assert.deepEqual(alt.daily, [])
})

test('aggregateOverview splits prefix/pipe stats, windows days and keeps recent events', () => {
  const now = new Date(2027, 0, 2, 12).getTime()
  const rows = [
    { ts: now, form: 'prefix', status: 'applied', family: 'git status', latencyMs: 5 },
    { ts: now, form: 'prefix', status: 'skipped', reason: 'detail-flag', family: 'git status' },
    { ts: now, form: 'pipe', status: 'applied', filter: 'git-log', family: 'git log', originalTokens: 100, compressedTokens: 40, savedTokens: 60, latencyMs: 12 },
    { ts: now, form: 'pipe', status: 'skipped', reason: 'guard:lost-hash', filter: 'git-log', family: 'git log' },
    { ts: now - 2 * 86_400_000, form: 'pipe', status: 'applied', filter: 'grep', family: 'grep', originalTokens: 50, compressedTokens: 20, savedTokens: 30 },
    { ts: now - 200 * 86_400_000, form: 'pipe', status: 'applied', filter: 'grep', family: 'grep', originalTokens: 500, compressedTokens: 100, savedTokens: 400 },
    { ts: now, form: 'bogus', status: 'applied' },
  ]
  const ov = aggregateOverview(rows, {
    now,
    windowDays: 90,
    prefixDaily: [{ date: '2027-01-02', savedTokens: 120, commands: 1 }],
    prefixSummary: { ok: true, totalSavedTokens: 120 },
    status: { rtk: { status: 'ready', version: '1.4.0' } },
  })
  assert.equal(ov.windowDays, 90)
  assert.equal(ov.days.length, 90)
  assert.equal(ov.today, '2027-01-02')
  const today = ov.days[89]
  assert.equal(today.date, '2027-01-02')
  assert.deepEqual(today.prefix, { applied: 1, skipped: 1, savedTokens: 120 })
  assert.deepEqual(today.pipe, { applied: 1, skipped: 1, originalTokens: 100, compressedTokens: 40, savedTokens: 60 })
  const twoDays = ov.days[87]
  assert.equal(twoDays.date, '2026-12-31')
  assert.deepEqual(twoDays.pipe, { applied: 1, skipped: 0, originalTokens: 50, compressedTokens: 20, savedTokens: 30 })
  // out-of-window row (200 days old) is dropped
  assert.equal(ov.recent.length, 5)
  assert.equal(ov.recent[0].family, 'git status')
  assert.deepEqual(ov.skipReasons.prefix, [{ reason: 'detail-flag', count: 1 }])
  assert.deepEqual(ov.skipReasons.pipe, [{ reason: 'guard:lost-hash', count: 1 }])
  assert.deepEqual(ov.families.pipe.map((f) => f.family).sort(), ['git log', 'grep'])
  assert.equal(ov.ledger.ok, true)
  assert.equal(ov.ledger.totalSavedTokens, 120)
  assert.deepEqual(ov.status, { rtk: { status: 'ready', version: '1.4.0' } })
  // no prefix summary -> ledger unavailable, not "0 saved"
  const ov2 = aggregateOverview([], { now, prefixSummary: { ok: false } })
  assert.equal(ov2.ledger.ok, false)
  assert.equal(ov2.ledger.totalSavedTokens, 0)
  assert.equal(aggregateOverview(null, { now }).days.length, 90)
})
