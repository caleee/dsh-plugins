/**
 * @caleee/dsh-feedback — self-use DSH feedback hook plugin.
 *
 * When a monitored self-use skill / DSH plugin / CLI / MCP is actually used and shows a
 * failure or improvement signal, the plugin reminds the agent once per session (via
 * agent/turn-stopping + agent.steer) to evaluate whether a lead is worth filing. The
 * agent may also submit proactively through the tools. Leads are filed as GitHub issues
 * in the monitored target repository through the local `gh` CLI (the tools wrap it).
 *
 * Watchlist: package monitors.json (baseline) + local override (confirmed drift) +
 * config.monitors. Drift is detected from the target repos' declaration sources
 * (caleee/skills skills.json, caleee/dsh-plugins packages/*) and only applied after
 * confirmation (feedback_sync apply + confirmed=true) into the local override file;
 * baseline updates are committed back to monitors.json by the maintainer.
 *
 * The plugin never sends LLM calls, never files an issue without a tool call, and never
 * closes an issue on its own. Failures are logged as warnings and never break a session.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_REPOS, VALUE_LEVELS, applyDriftToOverride, buildDuplicateQuery, diffMonitors, evidenceFromExec,
  expandHome, markerFileName, matchMonitor, mergeMonitors, monitorsFromPackages, monitorsFromSkillsJson,
  normalizeEvidence, parseIssueBody, parseIssueRef, parseSessionLog, renderInvestigationBrief,
  renderIssueBody, renderIssueTitle, reminderText, driftReminderText, resolveOptions, submissionGate, summarizeDrift,
} from './lib.js'

export const name = 'dsh-feedback'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const MONITORS_FILE = join(PACKAGE_DIR, 'monitors.json')
const SKILL_FILE = join(PACKAGE_DIR, 'skill', 'SKILL.md')
const MAX_SESSION_EVIDENCE = 30

function loadBaseline(warn) {
  try {
    const data = JSON.parse(readFileSync(MONITORS_FILE, 'utf8'))
    return {
      repos: data?.repos && typeof data.repos === 'object' ? data.repos : {},
      monitors: Array.isArray(data?.monitors) ? data.monitors : [],
    }
  } catch (err) {
    try { warn?.(`monitors.json read failed; using empty baseline: ${String(err)}`) } catch {}
    return { repos: {}, monitors: [] }
  }
}

export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  const { markDir, stateDir, sessionRoot, maxAgeMs, maxEvidenceBytes, ghBin, ghRunner, configMonitors } = options
  const warn = (message) => {
    try { ctx?.logger?.warn?.(`dsh-feedback: ${message}`) } catch {}
  }
  const baseline = loadBaseline(warn)
  const repos = {}
  const repoEntries = { ...DEFAULT_REPOS, ...baseline.repos, ...options.reposInput }
  for (const [repo, info] of Object.entries(repoEntries)) {
    // Per-repo merge: a config override (e.g. only `path`) keeps the default/baseline
    // declaration source instead of silently dropping it.
    const known = { ...(DEFAULT_REPOS[repo] ?? {}), ...(baseline.repos[repo] ?? {}) }
    repos[repo] = { ...known, ...info, path: expandHome(info?.path ?? known.path ?? '') }
  }
  const overridePath = join(stateDir, 'monitors.local.json')
  /** @type {WeakMap<object, { hits: Map<string, any>, reminded: boolean, driftReminded: boolean }>} */
  const state = new WeakMap()
  let swept = false

  const gh = (args) => {
    if (ghRunner) {
      try {
        const res = ghRunner(args)
        if (res && typeof res === 'object') {
          return { ok: res.ok !== false, stdout: typeof res.stdout === 'string' ? res.stdout : '', error: res.error ? String(res.error) : '' }
        }
        return { ok: true, stdout: typeof res === 'string' ? res : '', error: '' }
      } catch (err) {
        return { ok: false, stdout: '', error: String(err?.message || err) }
      }
    }
    try {
      const stdout = execFileSync(ghBin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
      return { ok: true, stdout: String(stdout ?? ''), error: '' }
    } catch (err) {
      return { ok: false, stdout: '', error: String(err?.stderr || err?.message || err) }
    }
  }

  let overrideWarned = false
  const loadOverride = () => {
    try {
      const data = JSON.parse(readFileSync(overridePath, 'utf8'))
      const valid = data && typeof data === 'object' && !Array.isArray(data)
        && (data.added === undefined || (Array.isArray(data.added) && data.added.every((m) => m && typeof m === 'object' && typeof m.id === 'string')))
        && (data.removed === undefined || (Array.isArray(data.removed) && data.removed.every((id) => typeof id === 'string')))
      if (!valid) {
        if (!overrideWarned) {
          overrideWarned = true
          warn('monitors.local.json 结构不合法，已忽略 override 回退基线')
        }
        return { version: 1, added: [], removed: [] }
      }
      return {
        version: 1,
        added: Array.isArray(data.added) ? data.added : [],
        removed: Array.isArray(data.removed) ? data.removed : [],
      }
    } catch (err) {
      if (err?.code !== 'ENOENT' && !overrideWarned) {
        overrideWarned = true
        warn(`monitors.local.json 损坏或不可读，已忽略 override 回退基线：${String(err?.message || err)}`)
      }
      return { version: 1, added: [], removed: [] }
    }
  }

  const effectiveMonitors = () => mergeMonitors(baseline.monitors, loadOverride(), configMonitors)

  const scanDiscovered = () => {
    const discovered = []
    const scanned = []
    const notes = []
    for (const [repo, info] of Object.entries(repos)) {
      const root = info?.path
      if (typeof root !== 'string' || !root) continue
      try {
        if (info.source === 'skills.json') {
          const entries = monitorsFromSkillsJson(repo, readFileSync(join(root, 'skills.json'), 'utf8'))
          if (Array.isArray(entries)) {
            discovered.push(...entries)
            scanned.push(repo)
          } else {
            notes.push(`${repo}: skills.json 格式无效`)
          }
        } else if (info.source === 'packages') {
          const packagesDir = join(root, 'packages')
          const names = readdirSync(packagesDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('_'))
            .map((entry) => entry.name)
          const packages = []
          let broken = false
          for (const dir of names) {
            try {
              packages.push({ dir, pkg: JSON.parse(readFileSync(join(packagesDir, dir, 'package.json'), 'utf8')) })
            } catch (err) {
              broken = true
              notes.push(`${repo}/${dir}: package.json 不可读（${err?.code || err?.message || String(err)}）`)
              warn(`package.json unreadable: ${repo}/${dir}: ${String(err?.message || err)}`)
            }
          }
          const entries = monitorsFromPackages(repo, packages)
          if (Array.isArray(entries)) {
            discovered.push(...entries)
            // If any package.json in this repo is unreadable, skip removed detection for
            // the whole repo so a broken file never looks like a removed plugin.
            if (!broken) scanned.push(repo)
          }
        } else {
          notes.push(`${repo}: 未知或缺失的声明源 source=${String(info.source)}`)
          warn(`${repo}: unknown declaration source: ${String(info.source)}`)
        }
      } catch (err) {
        notes.push(`${repo}: ${err?.code || err?.message || String(err)}`)
      }
    }
    return { discovered, scanned, notes }
  }

  const computeDrift = () => {
    const { discovered, scanned, notes } = scanDiscovered()
    const drift = diffMonitors(effectiveMonitors(), discovered, scanned)
    return { ...drift, notes }
  }

  const stateFor = (session) => {
    let current = state.get(session)
    if (!current) {
      current = { hits: new Map(), reminded: false, driftReminded: false }
      state.set(session, current)
    }
    return current
  }

  const claimMarker = (file) => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, '', { flag: 'wx' })
      return 'claimed'
    } catch (err) {
      if (err?.code === 'EEXIST') return 'exists'
      warn(`marker write failed: ${String(err)}`)
      return 'error'
    }
  }

  const sweepOldMarkers = () => {
    if (swept) return
    swept = true
    try {
      const cutoff = Date.now() - maxAgeMs
      for (const fileName of readdirSync(markDir)) {
        try {
          const path = join(markDir, fileName)
          if (statSync(path).mtimeMs < cutoff) unlinkSync(path)
        } catch {}
      }
    } catch {}
  }

  const steer = (agent, text) => {
    agent.steer(createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'dsh-feedback' },
    }))
  }

  // Creates the marker atomically, steers once and rolls the marker back if steer fails.
  // If the marker cannot be written (not EEXIST) we still steer once, like brain-capture.
  const steerWithMarker = (agent, markerPath, text, failureLabel) => {
    sweepOldMarkers()
    const claimed = claimMarker(markerPath)
    if (claimed === 'exists') return true
    try {
      steer(agent, text)
      return true
    } catch (err) {
      if (claimed === 'claimed') {
        try { unlinkSync(markerPath) } catch {}
      }
      warn(`${failureLabel}: ${String(err)}`)
      return false
    }
  }

  const readSessionEvidence = (sessionId, monitor, limit = 10) => {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
      return { found: false, entries: [], reason: 'session id 不合法' }
    }
    let slugs
    try {
      slugs = readdirSync(sessionRoot)
    } catch (err) {
      return { found: false, entries: [], reason: `无法读取会话目录：${err?.code || err?.message || String(err)}` }
    }
    // Directory names equal the session header id: plain UUID ids on current DSH and
    // legacy `session-<uuid>` ids. Try the id itself first, then the other form.
    const candidateDirs = new Set([sessionId])
    if (sessionId.startsWith('session-')) candidateDirs.add(sessionId.slice('session-'.length))
    else candidateDirs.add(`session-${sessionId}`)
    for (const slug of slugs) {
      for (const dirName of candidateDirs) {
        const file = join(sessionRoot, slug, dirName, 'session.v4.jsonl.zstd')
        if (!existsSync(file)) continue
        try {
          const raw = readFileSync(file)
          let text
          try {
            text = zstdDecompressSync(raw).toString('utf8')
          } catch {
            const res = spawnSync('zstd', ['-dc', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
            if (res.status !== 0) return { found: false, entries: [], reason: '会话日志解压失败' }
            text = res.stdout
          }
          const parsed = parseSessionLog(text, {
            monitor,
            limit: Number.isFinite(limit) && limit > 0 ? limit : 10,
            maxBytes: maxEvidenceBytes,
          })
          return { found: true, entries: parsed.entries, total: parsed.total, path: file }
        } catch (err) {
          return { found: false, entries: [], reason: `会话日志读取失败：${String(err?.message || err)}` }
        }
      }
    }
    return { found: false, entries: [], reason: '未找到该 session 的日志文件' }
  }

  ctx.on('tools/result', (exec, result) => {
    try {
      const session = exec?.agent?.session
      if (!session?.id) return
      const monitor = matchMonitor(effectiveMonitors(), { name: exec?.name, arguments: exec?.arguments })
      if (!monitor) return
      const current = stateFor(session)
      const evidence = evidenceFromExec(monitor.id, exec, result, maxEvidenceBytes, {
        sessionId: session.id,
        cwd: session.header?.cwd ?? null,
      })
      let hit = current.hits.get(monitor.id)
      if (!hit) {
        hit = { monitor, tool: typeof exec?.name === 'string' ? exec.name : '', evidence: [], flagged: false, signals: [] }
        current.hits.set(monitor.id, hit)
      }
      hit.tool = typeof exec?.name === 'string' ? exec.name : hit.tool
      hit.evidence.push(evidence)
      if (hit.evidence.length > 10) hit.evidence.shift()
      trimSessionEvidence(current)
      if (evidence.flagged) {
        hit.flagged = true
        for (const signal of evidence.signals) if (!hit.signals.includes(signal)) hit.signals.push(signal)
      }
    } catch (err) {
      warn(`tools/result failed: ${String(err)}`)
    }
  })

  // Session-wide evidence cap: per-monitor 10 is bounded further to 30 across all
  // monitored objects, evicting the oldest entry first.
  const trimSessionEvidence = (current) => {
    let total = 0
    for (const hit of current.hits.values()) total += hit.evidence.length
    while (total > MAX_SESSION_EVIDENCE) {
      let oldest = null
      for (const hit of current.hits.values()) {
        if (!hit.evidence.length) continue
        if (!oldest || (hit.evidence[0].at ?? '') < (oldest[0].at ?? '')) oldest = hit.evidence
      }
      if (!oldest) break
      oldest.shift()
      total -= 1
    }
  }

  ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
    try {
      const session = agent?.session
      if (!session?.id) return
      const current = stateFor(session)
      const filename = markerFileName(session.id)
      if (!filename) return

      if (!current.reminded) {
        const candidates = [...current.hits.values()].filter((hit) => hit.flagged)
        if (candidates.length) {
          current.reminded = steerWithMarker(
            agent,
            join(markDir, filename),
            reminderText(candidates.map((hit) => ({
              monitorId: hit.monitor?.id,
              name: hit.monitor?.name ?? hit.monitor?.id,
              tool: hit.tool,
              signals: hit.signals,
            }))),
            'steer failed',
          )
        }
      }

      if (!current.driftReminded) {
        const drift = computeDrift()
        if (drift.added.length || drift.removed.length) {
          current.driftReminded = steerWithMarker(
            agent,
            join(markDir, `${filename}.drift`),
            driftReminderText(drift),
            'drift steer failed',
          )
        }
      }
    } catch (err) {
      warn(`turn-stopping failed: ${String(err)}`)
    }
  })

  ctx.inject(['tools'], (toolCtx) => {
    const output = {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    }

    toolCtx.tools.register(defineTool({
      name: 'feedback_list',
      description: 'List the dsh-feedback watchlist (monitored self-use skills, DSH plugins, CLI commands and MCP servers) and report drift (added/removed entries) against the target repositories declaration sources. Use it before feedback_submit to find the right monitor id, and after a drift reminder.',
      parameters: {
        repo: { type: 'string', description: 'Optional target repository filter, e.g. caleee/skills' },
        kind: { type: 'string', description: 'Optional kind filter: skill | plugin | cli | mcp' },
      },
      host: 'independent',
      async execute(args) {
        try {
          const monitors = effectiveMonitors().filter((m) => (!args?.repo || m.repo === args.repo) && (!args?.kind || m.kind === args.kind))
          const drift = computeDrift()
          return JSON.stringify({ ok: true, monitors, drift: summarizeDrift(drift), notes: drift.notes })
        } catch (err) {
          return JSON.stringify({ ok: false, error: String(err?.message || err) })
        }
      },
      output,
    }))

    toolCtx.tools.register(defineTool({
      name: 'feedback_sync',
      description: 'Check or apply watchlist drift against the target repos declaration sources. action=check returns added/removed entries; action=apply requires confirmed=true (user confirmed) and writes the difference into the local override file only (never changes the packaged baseline monitors.json). Show the drift to the user before applying, and commit the same difference back to packages/dsh-feedback/monitors.json in caleee/dsh-plugins when appropriate.',
      parameters: {
        action: { type: 'string', required: true, description: 'check | apply' },
        confirmed: { type: 'boolean', description: 'For apply: true only when the user confirmed the drift update' },
      },
      host: 'independent',
      async execute(args) {
        try {
          const action = args?.action === 'apply' ? 'apply' : 'check'
          const drift = computeDrift()
          const summary = summarizeDrift(drift)
          if (action === 'check') {
            return JSON.stringify({
              ok: true, action: 'check', drift: summary, notes: drift.notes,
              needsConfirmation: drift.added.length + drift.removed.length > 0,
            })
          }
          if (args?.confirmed !== true) {
            return JSON.stringify({
              ok: false, blocked: true, reason: 'needs_confirmation', drift: summary, notes: drift.notes,
              hint: '先向用户展示 drift，确认后以 confirmed=true 重试 feedback_sync apply',
            })
          }
          const changed = drift.added.length + drift.removed.length
          if (!changed) return JSON.stringify({ ok: true, applied: 0, overridePath, drift: summary })
          const next = applyDriftToOverride(loadOverride(), drift)
          mkdirSync(stateDir, { recursive: true })
          writeFileSync(overridePath, JSON.stringify(next, null, 2) + '\n')
          return JSON.stringify({
            ok: true, applied: changed, overridePath,
            override: { added: next.added.map((m) => m.id), removed: next.removed },
            note: '已写入本地 override；请把相同差异回写 packages/dsh-feedback/monitors.json 基线并提交（如需）。',
          })
        } catch (err) {
          return JSON.stringify({ ok: false, error: String(err?.message || err) })
        }
      },
      output,
    }))

    toolCtx.tools.register(defineTool({
      name: 'feedback_submit',
      description: 'File a feedback lead as a GitHub issue in the monitored target repository (through gh). First evaluate value with the embedded dsh-feedback skill: high/medium auto-create; low requires explicit user confirmation (confirmed=true), and possible duplicate issues require confirmation or commenting the existing issue instead. The tool attaches session-captured evidence automatically, redacts secrets, checks open issues for duplicates and renders a structured issue body.',
      parameters: {
        monitor: { type: 'string', required: true, description: 'Watchlist id from feedback_list, e.g. plugin:dsh-pipeline or skill:http-probe' },
        title: { type: 'string', required: true, description: 'Concise issue title (the tool adds the [feedback:<id>] prefix)' },
        summary: { type: 'string', required: true, description: 'What is wrong or what could be improved, with concrete context' },
        value: { type: 'string', required: true, description: 'Value level: high | medium | low (see dsh-feedback skill)' },
        valueReason: { type: 'string', description: 'Why this value level is justified' },
        evidence: { type: 'string', description: 'Optional evidence text (captured session evidence is attached automatically)' },
        impact: { type: 'string', description: 'Optional impact description' },
        suggestion: { type: 'string', description: 'Optional suggested fix or improvement' },
        confirmed: { type: 'boolean', description: 'true when the user confirmed a low-value issue or creating a new issue despite similar existing ones' },
        dryRun: { type: 'boolean', description: 'Return the draft, duplicate check and gate result without calling gh issue create' },
      },
      host: 'independent',
      async execute(args, exec) {
        try {
          const monitors = effectiveMonitors()
          const target = monitors.find((m) => m.id === args?.monitor || m.name === args?.monitor)
          if (!target) return JSON.stringify({ ok: false, error: 'unknown_monitor', known: monitors.map((m) => m.id) })
          if (!String(args?.title ?? '').trim() || !String(args?.summary ?? '').trim()) {
            return JSON.stringify({ ok: false, error: 'missing_title_or_summary' })
          }
          if (!VALUE_LEVELS.includes(args?.value)) return JSON.stringify({ ok: false, error: 'invalid_value', allowed: VALUE_LEVELS })
          const session = exec?.agent?.session
          const captured = session ? (stateFor(session).hits.get(target.id)?.evidence ?? []) : []
          let supplied = args?.evidence
          if (typeof supplied === 'string' && supplied.trim().startsWith('[')) {
            try { supplied = JSON.parse(supplied) } catch {}
          }
          const evidence = normalizeEvidence(supplied, captured, maxEvidenceBytes)
          let duplicates = []
          let duplicateCheckError = null
          const listed = gh(['issue', 'list', '--repo', target.repo, '--state', 'open', '--limit', '10', '--search', buildDuplicateQuery(target, args?.title), '--json', 'number,title,url,state'])
          if (listed.ok) {
            try {
              const parsed = JSON.parse(listed.stdout || '')
              if (Array.isArray(parsed)) duplicates = parsed
              else {
                duplicateCheckError = 'unexpected gh issue list output'
                warn('duplicate check failed: gh issue list output is not an array')
              }
            } catch (err) {
              duplicateCheckError = `invalid gh issue list output: ${String(err?.message || err)}`
              warn(`duplicate check failed: ${duplicateCheckError}`)
            }
          } else {
            duplicateCheckError = listed.error
            warn(`duplicate check failed: ${listed.error}`)
          }
          const gate = submissionGate({ value: args.value, confirmed: args?.confirmed === true, duplicateCount: duplicates.length, evidenceCount: evidence.length })
          const evidenceWarning = args.value === 'medium' && evidence.length === 0 ? 'insufficient_evidence_for_medium' : null
          const meta = {
            session: session?.id ?? null,
            project: session?.header?.cwd ?? null,
            createdAt: new Date().toISOString(),
            valueReason: String(args?.valueReason ?? ''),
            dshVersion: process.env.DSH_APP_VERSION || process.env.DSH_CLIENT_VERSION || null,
            node: process.version,
          }
          const issueTitle = renderIssueTitle(target, args.title)
          const body = renderIssueBody({
            monitor: target, meta, summary: args.summary, impact: args?.impact, suggestion: args?.suggestion,
            evidence, value: args.value, valueReason: args?.valueReason,
          })
          const draft = { ok: true, dryRun: true, title: issueTitle, body, evidence, duplicates, gate, value: args.value, ...(evidenceWarning ? { evidenceWarning } : {}) }
          if (args?.dryRun === true) return JSON.stringify({ ...draft, ...(duplicateCheckError ? { duplicateCheckError } : {}) })
          if (duplicateCheckError) {
            return JSON.stringify({
              ok: false, blocked: true, reason: 'duplicate_check_failed', detail: duplicateCheckError,
              title: issueTitle, body, evidence,
            })
          }
          if (!gate.allowed) {
            return JSON.stringify({
              ok: false, blocked: true, reason: gate.reason, title: issueTitle, body, evidence, duplicates,
              value: args.value, ...(evidenceWarning ? { evidenceWarning } : {}), ...(duplicateCheckError ? { duplicateCheckError } : {}),
            })
          }
          const created = gh(['issue', 'create', '--repo', target.repo, '--title', issueTitle, '--body', body])
          if (!created.ok) return JSON.stringify({ ok: false, error: 'gh_failed', detail: created.error })
          const url = (created.stdout.match(/https?:\/\/\S+/) ?? [null])[0]
          const numberMatch = url ? url.match(/\/issues\/(\d+)/) : null
          return JSON.stringify({
            ok: true, created: true, repo: target.repo, url,
            number: numberMatch ? Number(numberMatch[1]) : null, title: issueTitle, value: args.value,
            ...(evidenceWarning ? { evidenceWarning } : {}),
          })
        } catch (err) {
          return JSON.stringify({ ok: false, error: String(err?.message || err) })
        }
      },
      output,
    }))

    toolCtx.tools.register(defineTool({
      name: 'feedback_start',
      description: 'Start handling a feedback issue: fetch it with gh, parse the dsh-feedback metadata/evidence, read this machine session log for the originating session id, and return a structured investigation brief with a re-validation checklist (still reproducible? already fixed? duplicate? attribution? value still holds?). Use feedback_update to record the conclusion and optionally close. claim=true adds @me as assignee.',
      parameters: {
        issue: { type: 'string', required: true, description: 'Issue URL, owner/repo#number, or a plain issue number together with repo' },
        repo: { type: 'string', description: 'Target repository when issue is a plain number' },
        claim: { type: 'boolean', description: 'When true, add @me as assignee via gh issue edit' },
        limit: { type: 'number', description: 'Max session-log excerpt entries (default 10)' },
      },
      host: 'independent',
      async execute(args) {
        try {
          const ref = parseIssueRef(args?.issue, args?.repo ?? null)
          if (!ref) return JSON.stringify({ ok: false, error: 'invalid_issue_ref' })
          const viewed = gh(['issue', 'view', String(ref.number), '--repo', ref.repo, '--json', 'number,title,body,url,state,labels,comments,author,createdAt'])
          if (!viewed.ok) return JSON.stringify({ ok: false, error: 'gh_failed', detail: viewed.error })
          let issue
          try { issue = JSON.parse(viewed.stdout) } catch { return JSON.stringify({ ok: false, error: 'gh_invalid_json' }) }
          const parsed = parseIssueBody(issue.body)
          const monitor = effectiveMonitors().find((m) => m.id === parsed.meta?.monitor || m.name === parsed.meta?.monitor) ?? null
          const sessionId = typeof parsed.meta?.session === 'string' ? parsed.meta.session : null
          const sessionInfo = sessionId
            ? (monitor
                ? readSessionEvidence(sessionId, monitor, Number(args?.limit))
                : { found: false, entries: [], reason: 'issue 元数据中的 monitor 不在生效清单' })
            : { found: false, entries: [], reason: 'issue 元数据中没有 session id' }
          let claimed = false
          let claimError = null
          if (args?.claim === true) {
            const assigned = gh(['issue', 'edit', String(ref.number), '--repo', ref.repo, '--add-assignee', '@me'])
            claimed = assigned.ok
            if (!assigned.ok) claimError = assigned.error
          }
          const repoPath = (monitor?.repo ? repos[monitor.repo]?.path : null) ?? repos[ref.repo]?.path ?? null
          const discovered = monitor ? scanDiscovered().discovered.find((m) => m.id === monitor.id) : null
          let commit = null
          if (repoPath) {
            try {
              commit = execFileSync('git', ['-C', repoPath, 'rev-parse', '--short', 'HEAD'], {
                encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
              }).trim() || null
            } catch (err) {
              warn(`git commit lookup failed: ${String(err?.message || err)}`)
            }
          }
          const brief = renderInvestigationBrief({
            issue: { ...issue, repo: ref.repo, author: issue.author?.login ?? issue.author ?? null },
            parsed,
            monitor,
            repoPath,
            target: { version: discovered?.version ?? null, commit },
            sessionInfo,
            sessionId,
          })
          return JSON.stringify({
            ok: true,
            issue: { repo: ref.repo, number: issue.number, title: issue.title, url: issue.url, state: issue.state },
            monitor: monitor ? { id: monitor.id, name: monitor.name, repo: monitor.repo, kind: monitor.kind } : null,
            parsed: { meta: parsed.meta, evidenceCount: parsed.evidence.length, sections: parsed.sections },
            session: { id: sessionId, found: sessionInfo.found, entries: sessionInfo.entries?.length ?? 0, reason: sessionInfo.reason ?? null },
            claimed, ...(claimError ? { claimError } : {}),
            brief,
          })
        } catch (err) {
          return JSON.stringify({ ok: false, error: String(err?.message || err) })
        }
      },
      output,
    }))

    toolCtx.tools.register(defineTool({
      name: 'feedback_update',
      description: 'Record the handling result of a feedback issue: comment the investigation/re-validation conclusion, close, reopen or assign it (through gh). Use after feedback_start and the re-validation checklist. The plugin never closes or comments by itself.',
      parameters: {
        issue: { type: 'string', required: true, description: 'Issue URL, owner/repo#number, or a plain issue number together with repo' },
        repo: { type: 'string', description: 'Target repository when issue is a plain number' },
        comment: { type: 'string', description: 'Comment body to append (investigation/re-validation conclusion)' },
        close: { type: 'boolean', description: 'Close the issue' },
        reopen: { type: 'boolean', description: 'Reopen the issue' },
        assign: { type: 'string', description: 'Assignee to add (e.g. @me)' },
      },
      host: 'independent',
      async execute(args) {
        try {
          const ref = parseIssueRef(args?.issue, args?.repo ?? null)
          if (!ref) return JSON.stringify({ ok: false, error: 'invalid_issue_ref' })
          const runs = []
          const run = (action, argv) => {
            const result = gh(argv)
            runs.push({ action, ok: result.ok, error: result.error })
          }
          if (args?.comment) run('comment', ['issue', 'comment', String(ref.number), '--repo', ref.repo, '--body', String(args.comment)])
          if (args?.close === true) run('close', ['issue', 'close', String(ref.number), '--repo', ref.repo])
          if (args?.reopen === true) run('reopen', ['issue', 'reopen', String(ref.number), '--repo', ref.repo])
          if (args?.assign) run('assign', ['issue', 'edit', String(ref.number), '--repo', ref.repo, '--add-assignee', String(args.assign)])
          if (!runs.length) return JSON.stringify({ ok: false, error: 'no_action' })
          const failed = runs.filter((run) => !run.ok)
          return JSON.stringify({
            ok: failed.length === 0, repo: ref.repo, number: ref.number,
            results: runs.map((run) => ({ action: run.action, ok: run.ok, ...(run.ok ? {} : { error: run.error }) })),
          })
        } catch (err) {
          return JSON.stringify({ ok: false, error: String(err?.message || err) })
        }
      },
      output,
    }))
  })

  ctx.inject(['skills'], (skillCtx) => {
    try {
      const content = readFileSync(SKILL_FILE, 'utf8')
      const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
      if (!body) return
      skillCtx.effect(() => skillCtx.skills.register({
        name: 'dsh-feedback',
        description: '自研 agent 辅助（skill / DSH 插件 / CLI / MCP）的反馈线索流程：价值分级与投递（GitHub Issue）、处理线索时的二次确认与资料整理、监控清单维护',
        content: body,
        source: 'runtime',
        invocation: { modelInvocable: true, userInvocable: true },
      }), 'dsh-feedback: embedded skill')
    } catch (err) {
      warn(`skill register failed: ${String(err)}`)
    }
  })
}
