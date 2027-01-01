/**
 * @caleee/dsh-pipeline — built-in six-ring pipeline orchestrator for DeepSeek Harness.
 *
 * The pipeline is IDLE by default: normal tasks are never auto-triaged and no tool is gated.
 * It activates ONLY when the user's own message explicitly triggers it (`/pipeline` slash
 * command at the start of the message, or clearly asking to "走流水线 / 走 pipeline"); the
 * plugin then runs align -> plan -> execute -> simplify -> review -> finish entirely on its own:
 *
 *   - built-in protocols injected through the system prompt (only while active);
 *   - hard gates enforced in `tools/pre-execute` and `pipeline advance`;
 *   - built-in simplify / review subagents dispatched through the official `subagents` service;
 *   - finish gate command execution and built-in commit conventions.
 *
 * No third-party plugin, skill file or human slash command is required. The model can never
 * self-activate/self-exit; pure decisions live in lib.js (unit-tested).
 */
import { exec as execShell } from 'node:child_process'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  appendToSection, applyPreStep, checkCommitMessage, countAnsweredQuestions, decideAction,
  extractText, hasApprovalAnswer, hasOverrideAnswer, isActiveRunStale, nextReviewAttempt,
  normalizeLoadedState, parsePipelineDeclaration,
  parsePorcelainPaths, reviewAttemptAllowed, runPrecheck, stageGuidance, toolGateDecision, upsertSection,
  userTextFromMessages, validateSubagentReport,
} from './lib.js'

export const name = 'dsh-pipeline'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const PROTOCOL_DIR = join(PACKAGE_DIR, 'protocol')
const SKILL_FILE = join(PACKAGE_DIR, 'skill', 'SKILL.md')
const TEMPLATE_FILE = join(PACKAGE_DIR, 'skill', 'TEMPLATE.md')
const VERSION = '0.2.0'

const RING_RUNS = ['simplify', 'review', 'finish']

function warn(ctx, message) {
  try {
    const line = `dsh-pipeline: ${message}`
    if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(line)
    else console.warn(line)
  } catch {}
}

const nowIso = () => new Date().toISOString()

// ---------------------------------------------------------------------------
// bundled text sources (protocols, skill, template)
// ---------------------------------------------------------------------------

const textCache = new Map()
function readTextFile(path) {
  try { return readFileSync(path, 'utf8') } catch { return '' }
}

function protocolText(stage) {
  const key = `protocol:${stage}`
  if (!textCache.has(key)) textCache.set(key, readTextFile(join(PROTOCOL_DIR, `${stage}.md`)))
  return textCache.get(key) || ''
}

function roleText(role) {
  const key = `role:${role}`
  if (!textCache.has(key)) textCache.set(key, readTextFile(join(PROTOCOL_DIR, 'roles', `${role}.md`)))
  return textCache.get(key) || ''
}

// ---------------------------------------------------------------------------
// state store
// ---------------------------------------------------------------------------

function stateFile(sessionId) {
  return join(stateDir(), `${sessionId}.json`)
}

function stateDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'pipeline')
}

function defaultState(sessionId, cwd) {
  return {
    version: 2,
    sessionId,
    cwd: cwd || process.cwd(),
    stage: 'idle',
    planPath: null,
    planApproved: false,
    override: null,
    triggerTurn: null,
    lastUserText: '',
    taskText: '',
    baseRef: null,
    runs: {},
    finishGate: null,
    history: [],
    updatedAt: new Date().toISOString(),
  }
}

function loadState(sessionId, cwd) {
  try {
    const raw = readFileSync(stateFile(sessionId), 'utf8')
    const parsed = JSON.parse(raw)
    return normalizeLoadedState(parsed, defaultState(sessionId, cwd))
  } catch {}
  return defaultState(sessionId, cwd)
}

function saveState(state, ctx) {
  try {
    mkdirSync(stateDir(), { recursive: true })
    state.updatedAt = nowIso()
    writeFileSync(stateFile(state.sessionId), JSON.stringify(state, null, 2))
  } catch (e) {
    warn(ctx, `state write failed: ${String(e)}`)
  }
}

function argPath(args) {
  if (!args || typeof args !== 'object') return undefined
  return args.path ?? args.file_path ?? args.filePath ?? args.target_file ?? args.targetFile ?? args.filename
}

function isSubagent(session) {
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}

// ---------------------------------------------------------------------------
// plan / project declaration / git helpers
// ---------------------------------------------------------------------------

function readPlan(planPath) {
  if (!planPath) return ''
  return readTextFile(planPath)
}

function writePlan(planPath, text) {
  try { writeFileSync(planPath, text) ; return true } catch { return false }
}

/** Parse the project declaration from AGENTS.md (fallback CLAUDE.md) and resolve paths. */
function readProject(cwd) {
  const dir = cwd || process.cwd()
  let declaration = parsePipelineDeclaration('')
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const text = readTextFile(join(dir, file))
    if (!text) continue
    const parsed = parsePipelineDeclaration(text)
    if (parsed.found) { declaration = parsed; break }
  }
  return {
    ...declaration,
    cwd: dir,
    planDir: resolve(dir, declaration.planDir || '.agents/plans'),
    reportDir: declaration.reportDir ? resolve(dir, declaration.reportDir) : null,
    gateCommand: declaration.gateCommand || '',
    reviewBaseline: declaration.reviewBaseline || '',
  }
}

function projectSummary(project) {
  return {
    planDir: project.planDir,
    reportDir: project.reportDir,
    gateCommand: project.gateCommand || null,
    reviewBaseline: project.reviewBaseline || '(start ref / HEAD)',
  }
}

function gitOutput(cwd, args, timeout = 5000) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/[ \t\r\n]+$/, '')
  } catch { return '' }
}

function gitHead(cwd) {
  return gitOutput(cwd, ['rev-parse', 'HEAD'], 3000) || ''
}

function changedFiles(cwd, baseline) {
  const files = new Set()
  const base = baseline || 'HEAD'
  const diff = gitOutput(cwd, ['diff', '--name-only', base, '--'])
  for (const line of diff.split(/\r?\n/)) if (line.trim()) files.add(line.trim())
  const status = gitOutput(cwd, ['status', '--porcelain'])
  for (const file of parsePorcelainPaths(status)) files.add(file)
  return [...files]
}

function latestCommitMessage(cwd) {
  return gitOutput(cwd, ['log', '-1', '--format=%B'], 3000)
}

/** Review baseline: the project's declared 审查基准 wins; otherwise the start ref captured at trigger, then HEAD. */
function reviewBaselineOf(state, project) {
  return project?.reviewBaseline || state.baseRef || 'HEAD'
}

/** Resolve a ref (branch/tag/HEAD) to a fixed commit sha, so later commits do not move the baseline. */
function resolveCommit(cwd, ref) {
  const label = String(ref ?? '').trim() || 'HEAD'
  return gitOutput(cwd, ['rev-parse', '--verify', `${label}^{commit}`], 3000) || ''
}

/** Resolve the review baseline label to a stable commit for diffing/fingerprinting (fallback: raw label). */
function resolveBaseline(cwd, label) {
  return resolveCommit(cwd, label) || label
}

function hashFile(path) {
  try { return createHash('sha256').update(readFileSync(path)).digest('hex') } catch { return 'missing' }
}

/**
 * Content fingerprint of the effective change set (baseline..worktree), independent of commits.
 * Tracked changed files (git diff baseline) and untracked non-ignored files are hashed; plan and
 * review artifacts (the project's plan/report dirs and `.agents/`) are excluded so writing the
 * required records or committing does not invalidate a review/gate result. Returns null outside git.
 */
function worktreeFingerprint(cwd, baseline, project) {
  const inside = gitOutput(cwd, ['rev-parse', '--is-inside-work-tree'], 3000)
  if (inside !== 'true') return null
  const files = new Set()
  const diff = gitOutput(cwd, ['diff', '--name-only', baseline || 'HEAD', '--'], 15000)
  for (const line of diff.split(/\r?\n/)) if (line.trim()) files.add(line.trim())
  const others = gitOutput(cwd, ['ls-files', '--others', '--exclude-standard'], 15000)
  for (const line of others.split(/\r?\n/)) if (line.trim()) files.add(line.trim())
  const excludes = ['.agents']
  for (const dir of [project?.planDir, project?.reportDir]) {
    if (!dir) continue
    const rel = relative(cwd, dir).replace(/\\/g, '/')
    if (rel && !rel.startsWith('..')) excludes.push(rel.replace(/\/+$/, ''))
  }
  const excluded = (file) => excludes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`))
  const hash = createHash('sha256')
  for (const file of [...files].filter((f) => !excluded(f)).sort()) {
    hash.update(file)
    hash.update('\0')
    hash.update(hashFile(join(cwd, file)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/** Bounded `git diff` text for the review/simplify prompts (reviewers are read-only and cannot run git). */
function readDiff(cwd, baseline, maxChars = 30000) {
  const base = baseline || 'HEAD'
  let diff = ''
  try {
    diff = execFileSync('git', ['-C', cwd, 'diff', '--no-color', base, '--'], {
      encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch { return '' }
  if (!diff.trim()) return ''
  const stat = gitOutput(cwd, ['diff', '--stat', base, '--'], 5000)
  const truncated = diff.length > maxChars
  const body = truncated
    ? `${diff.slice(0, maxChars)}\n…（diff 已截断，仅展示前 ${maxChars} 字符；请用只读工具读取相关文件确认）`
    : diff
  return `\`\`\`diff\n${body}\n\`\`\`${stat ? `\n\n改动统计：\n\`\`\`\n${stat}\n\`\`\`` : ''}`
}

/** Run a shell command for the finish gate, capturing exit code and output. */
function runShellCommand(command, cwd, timeoutMs) {
  return new Promise((resolvePromise) => {
    let settled = false
    const finish = (value) => { if (!settled) { settled = true; resolvePromise(value) } }
    try {
      const child = execShell(command, {
        cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
        killSignal: 'SIGTERM',
      }, (error, stdout, stderr) => {
        const out = String(stdout ?? '')
        const err = String(stderr ?? '')
        const timedOut = Boolean(error && (error.killed === true || error.signal))
        const code = error ? (typeof error.code === 'number' ? error.code : (timedOut ? 124 : 1)) : 0
        finish({
          ok: !error && code === 0,
          exitCode: code,
          timedOut,
          stdout: out,
          stderr: err,
          command,
        })
      })
      child.on('error', (error) => {
        finish({ ok: false, exitCode: 1, timedOut: false, stdout: '', stderr: String(error), command })
      })
    } catch (error) {
      finish({ ok: false, exitCode: 1, timedOut: false, stdout: '', stderr: String(error), command })
    }
  })
}

function tailOf(text, max = 4000) {
  const s = String(text ?? '')
  return s.length > max ? `…${s.slice(-max)}` : s
}

/**
 * Child reports are embedded inside the plan's `## 简化` / `## 审查` sections.
 * Demote their level-1/2 headings to level-3 so they never terminate the containing
 * section (the plan parsers treat any `##` heading as a section boundary).
 */
function embedReport(markdown) {
  return String(markdown ?? '').trim().replace(/^#{1,2}\s+/gm, '### ')
}

// ---------------------------------------------------------------------------
// built-in ring running (simplify / review subagents, finish gate)
// ---------------------------------------------------------------------------

/** Per-session in-flight guard: one automatic ring run at a time. */
const activeRuns = new Map()

function buildSubagentPrompt(role, session, state, project, extra = '') {
  const planPath = state.planPath
  const planText = readPlan(planPath)
  const lines = []
  lines.push(roleText(role).trim())
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push('## 任务上下文')
  lines.push('')
  lines.push(`- 工作目录（cwd）: \`${state.cwd}\``)
  lines.push(`- 计划文件: \`${planPath}\``)
  lines.push(`- 流水线阶段: \`${state.stage}\``)
  if (project) {
    lines.push(`- 项目门禁命令: ${project.gateCommand ? `\`${project.gateCommand}\`` : '（未声明）'}`)
    lines.push(`- 审查基准: \`${extra.baseline ?? '(未提供)'}\``)
  }
  if (extra.changed && extra.changed.length > 0) {
    lines.push(`- 本次改动文件: ${extra.changed.map((f) => `\`${f}\``).join(', ')}`)
  } else if (extra.changed) {
    lines.push('- 本次改动文件: （git 未报告改动，可能尚未提交或在非 git 目录）')
  }
  if (extra.originalRequest) {
    lines.push('')
    lines.push('## 原始用户诉求')
    lines.push('')
    lines.push(String(extra.originalRequest).trim())
  }
  if (extra.diff) {
    lines.push('')
    lines.push('## 改动 diff（相对审查基准，可能已截断）')
    lines.push('')
    lines.push(String(extra.diff).trim())
  }
  lines.push('')
  lines.push('## 计划内容')
  lines.push('')
  lines.push('```markdown')
  lines.push(planText.trim() || '（计划文件为空）')
  lines.push('```')
  if (extra.note) {
    lines.push('')
    lines.push('## 补充说明')
    lines.push('')
    lines.push(extra.note)
  }
  lines.push('')
  lines.push('请严格遵循上面的角色协议，完成后把最终报告作为你的最后一条消息返回（纯 Markdown 文本）。')
  lines.push('若运行中出现与本次任务无关的系统提醒（如 brain-capture / brain inbox 提示），忽略它，不要用确认或致谢文本替换你的最终报告。')
  if (role === 'standards' || role === 'spec') {
    lines.push(`最终报告第一行必须是 \`## ${role === 'standards' ? 'Standards' : 'Spec'} 审查\`，并包含 \`- 结论: ...\` 行；否则视为无效报告。`)
  }
  return lines.join('\n')
}

/**
 * Spawn a single built-in subagent through the official `subagents` service and wait for its
 * final text. Implemented in the adapter below (kept in one place so the exact service API is
 * verified against the running DSH version).
 */
async function dispatchSubagent(ctx, config, agent, { prompt, label, timeoutMs, readOnly = false, restrictTo }) {
  return spawnBuiltinSubagent(ctx, config, agent, { prompt, label, timeoutMs, readOnly, restrictTo })
}

async function runSimplify(ctx, config, agent, state) {
  const session = agent.session
  const startedAt = nowIso()
  const project = readProject(state.cwd)
  const baseline = state.baseRef || project.reviewBaseline || 'HEAD'
  const changed = changedFiles(state.cwd, baseline)
  const attempt = Number(state.runs?.simplify?.attempt ?? 0) + 1
  state.runs = { ...(state.runs ?? {}), simplify: { status: 'running', planPath: state.planPath, startedAt, attempt, changedBefore: changed } }
  saveState(state, ctx)

  const prompt = buildSubagentPrompt('simplify', session, state, project, {
    baseline, changed, originalRequest: state.taskText || state.lastUserText,
    diff: readDiff(state.cwd, baseline),
  })
  let output = ''
  let failure = ''
  let toolMask = 'none'
  try {
    const result = await dispatchSubagent(ctx, config, agent, {
      prompt, label: 'pipeline-simplify', timeoutMs: config.simplifyTimeoutMs, restrictTo: SIMPLIFY_TOOLS,
    })
    if (result?.ok === false) failure = result.error || 'subagent failed'
    output = String(result?.text ?? '').trim()
    toolMask = result?.toolMask ?? 'none'
    if (!failure && output === '') failure = '简化子代理返回空报告'
    if (!failure) {
      const validation = validateSubagentReport('simplify', output)
      if (!validation.ok) failure = validation.reason
    }
  } catch (e) {
    failure = String(e?.message || e)
  }

  const changedAfter = changedFiles(state.cwd, baseline)
  const finishedAt = nowIso()
  const toolsRestricted = toolMask === 'applied'
  if (failure) {
    state.runs.simplify = { ...state.runs.simplify, status: 'failed', error: failure, finishedAt, changedAfter, toolsRestricted }
    saveState(state, ctx)
    return {
      ok: false,
      error: 'SIMPLIFY_RUN_FAILED',
      reason: `简化子代理运行失败：${failure}。修复后调 pipeline action="run" 重试；成功后宿主会写入 ## 简化 并放行 advance。`,
      run: { status: 'failed', error: failure, attempt },
    }
  }

  const body = [
    '- 简化子代理: 已简化（simplify，内置自动派发）',
    `- 完成时间: ${finishedAt}`,
    `- 变更文件: ${changedAfter.length ? changedAfter.map((f) => `\`${f}\``).join(', ') : '（无）'}`,
    '',
    embedReport(output),
  ].join('\n')
  const latest = readPlan(state.planPath)
  if (!state.planPath || !writePlan(state.planPath, upsertSection(latest, '简化', body))) {
    const error = `计划文件写入失败：${state.planPath ?? '(未绑定 planPath)'}`
    state.runs.simplify = { ...state.runs.simplify, status: 'failed', error, finishedAt, changedAfter, toolsRestricted }
    saveState(state, ctx)
    return {
      ok: false, error: 'SIMPLIFY_PLAN_WRITE_FAILED',
      reason: `${error}；确认计划文件存在且可写后调 pipeline action="run" 重试。`,
      run: { status: 'failed', error, attempt },
    }
  }
  state.runs.simplify = {
    ...state.runs.simplify, status: 'succeeded', finishedAt, changedAfter, toolsRestricted,
    summary: tailOf(output, 1200),
  }
  saveState(state, ctx)
  return { ok: true, run: { status: 'succeeded', attempt, summary: tailOf(output, 1200), changed: changedAfter, toolsRestricted } }
}

async function runReview(ctx, config, agent, state) {
  const session = agent.session
  const startedAt = nowIso()
  const project = readProject(state.cwd)
  const baselineLabel = reviewBaselineOf(state, project)
  const baseline = resolveBaseline(state.cwd, baselineLabel)
  const changed = changedFiles(state.cwd, baseline)
  const changedBefore = [...changed]
  // 上限约束的是「同一工作树状态」的重复审查：工作树自上次审查后发生变化（agent 已修复
  // findings）则自动开启新一轮（轮次从 1 重计）；否则沿用上一轮计数并受上限约束。
  const currentFingerprint = worktreeFingerprint(state.cwd, baseline, project)
  const decision = nextReviewAttempt(state.runs?.review, { maxAttempts: config.reviewMaxAttempts, currentFingerprint })
  if (!decision.allowed) {
    return {
      ok: false,
      error: 'REVIEW_MAX_ATTEMPTS_EXCEEDED',
      reason: `同一工作树状态已审查 ${decision.attempt} 轮（上限 ${decision.maxAttempts}，配置 reviewMaxAttempts 可调），不再自动重复派发。下一步选一：① 上次审查仍有效（未改工作树）→ 直接 pipeline action="advance" 进入 simplify；② 按 findings 修复后工作树变化，pipeline action="run" 会自动开启新一轮审查；③ 仍要放行：由用户原话 override / 覆盖放行 / 跳过 pipeline 门禁，或提高 reviewMaxAttempts。`,
      run: { status: 'failed', attempt: decision.attempt, maxAttempts: decision.maxAttempts, cycle: decision.cycle },
    }
  }
  const attempt = decision.attempt
  const cycle = decision.cycle
  state.runs = {
    ...(state.runs ?? {}),
    review: {
      status: 'running', planPath: state.planPath, startedAt, attempt, cycle, fingerprint: currentFingerprint, baseline,
      axes: { standards: { status: 'running' }, spec: { status: 'running' } },
    },
  }
  saveState(state, ctx)

  const originalRequest = state.taskText || state.lastUserText
  const diff = readDiff(state.cwd, baseline)
  const tasks = [
    { key: 'standards', role: 'standards', label: 'pipeline-review-standards', note: `请只审 Standards 轴（项目成文规范）。审查基准：\`${baseline}\`。改动文件：${changed.length ? changed.join(', ') : '（git 未报告，请用 git status/diff 自行确认）'}` },
    { key: 'spec', role: 'spec', label: 'pipeline-review-spec', note: `请只审 Spec 轴（原始诉求/计划忠实度）。审查基准：\`${baseline}\`。改动文件：${changed.length ? changed.join(', ') : '（git 未报告，请用 git status/diff 自行确认）'}` },
  ]
  const settled = await Promise.allSettled(tasks.map((task) => {
    const prompt = buildSubagentPrompt(task.role, session, state, project, {
      baseline, changed, originalRequest, note: task.note, diff,
    })
    return dispatchSubagent(ctx, config, agent, {
      prompt, label: task.label, timeoutMs: config.reviewTimeoutMs, readOnly: true,
    })
  }))

  const axes = {}
  let allOk = true
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]
    const outcome = settled[i]
    if (outcome.status === 'rejected') {
      allOk = false
      axes[task.key] = { status: 'failed', error: String(outcome.reason?.message || outcome.reason || 'subagent failed'), output: '' }
      continue
    }
    const value = outcome.value
    const text = String(value?.text ?? '').trim()
    if (value?.ok === false || text === '') {
      allOk = false
      axes[task.key] = { status: 'failed', error: value?.error || '子代理返回空报告', output: '' }
      continue
    }
    const validation = validateSubagentReport(task.key, text)
    if (!validation.ok) {
      allOk = false
      axes[task.key] = { status: 'failed', error: validation.reason, output: '' }
      continue
    }
    axes[task.key] = { status: 'succeeded', output: text, readOnlyEnforced: value?.readOnlyEnforced === true }
  }

  const finishedAt = nowIso()
  const changedAfter = changedFiles(state.cwd, baseline)
  const unexpectedChanges = changedAfter.filter((file) => !changedBefore.includes(file))
  if (!allOk) {
    const failed = Object.entries(axes).filter(([, a]) => a.status !== 'succeeded').map(([k]) => k)
    state.runs.review = {
      ...state.runs.review, status: 'failed', finishedAt, fingerprint: currentFingerprint, cycle,
      axes: { standards: { ...axes.standards, output: undefined }, spec: { ...axes.spec, output: undefined } },
      error: `未通过的轴：${failed.join('、')}`,
    }
    saveState(state, ctx)
    return {
      ok: false,
      error: 'REVIEW_RUN_FAILED',
      reason: `双轴审查未全部成功（${failed.join('、')}）。修复后调 pipeline action="run" 重新并行派发 Standards 与 Spec；两轴都成功且写入 ## 审查 后才放行 advance。`,
      run: { status: 'failed', attempt, cycle, axes: { standards: { status: axes.standards.status, error: axes.standards.error }, spec: { status: axes.spec.status, error: axes.spec.error } } },
    }
  }

  const standardsOut = embedReport(/Standards/i.test(axes.standards.output)
    ? axes.standards.output
    : `## Standards 审查\n\n${axes.standards.output}`)
  const specOut = embedReport(/Spec/i.test(axes.spec.output)
    ? axes.spec.output
    : `## Spec 审查\n\n${axes.spec.output}`)

  let reportPath = null
  if (project.reportDir) {
    try {
      mkdirSync(project.reportDir, { recursive: true })
      const slug = basename(state.planPath || 'plan', '.md').replace(/[^\w.-]+/g, '-') || 'plan'
      reportPath = join(project.reportDir, `${slug}-review.md`)
      const report = [
        `# 审查报告 — ${slug}`,
        '',
        `- 生成时间: ${finishedAt}`,
        `- 审查基准: \`${baseline}\``,
        `- 计划: \`${state.planPath}\``,
        '- 方式: 两个独立并行只读子代理（Standards × Spec，结论不合并/不重排）',
        '',
        standardsOut.trim(),
        '',
        specOut.trim(),
        '',
      ].join('\n')
      writeFileSync(reportPath, report)
    } catch (e) {
      state.runs.review = {
        ...state.runs.review, status: 'failed', finishedAt, fingerprint: currentFingerprint, cycle,
        error: `审查报告写入失败：${String(e)}`,
        axes: { standards: { status: 'succeeded' }, spec: { status: 'succeeded' } },
      }
      saveState(state, ctx)
      return {
        ok: false,
        error: 'REVIEW_REPORT_WRITE_FAILED',
        reason: `审查报告写入失败（${String(e)}）；检查项目声明的报告落点 ${project.reportDir}，修复后 pipeline action="run" 重试。`,
        run: { status: 'failed', attempt },
      }
    }
  }

  const body = [
    `- 审查基准: \`${baseline}\``,
    `- 报告: ${reportPath ? `\`${reportPath}\`` : '未声明报告落点（仅计划记录，两轴独立子代理）'}`,
    `- 完成时间: ${finishedAt}`,
    '',
    standardsOut.trim(),
    '',
    specOut.trim(),
  ].join('\n')
  const fingerprint = worktreeFingerprint(state.cwd, baseline, project)
  const latest = readPlan(state.planPath)
  if (!state.planPath || !writePlan(state.planPath, upsertSection(latest, '审查', body))) {
    const error = `计划文件写入失败：${state.planPath ?? '(未绑定 planPath)'}`
    state.runs.review = {
      ...state.runs.review, status: 'failed', finishedAt, fingerprint: currentFingerprint, cycle, error,
      axes: { standards: { status: 'succeeded' }, spec: { status: 'succeeded' } },
    }
    saveState(state, ctx)
    return {
      ok: false, error: 'REVIEW_PLAN_WRITE_FAILED',
      reason: `${error}；确认计划文件存在且可写后调 pipeline action="run" 重试。`,
      run: { status: 'failed', attempt },
    }
  }
  state.runs.review = {
    ...state.runs.review, status: 'succeeded', finishedAt, reportPath,
    fingerprint, cycle, baseline, baselineRef: baseline,
    axes: { standards: { status: 'succeeded' }, spec: { status: 'succeeded' } },
    summary: { standards: tailOf(standardsOut, 800), spec: tailOf(specOut, 800) },
    readOnlyEnforced: {
      standards: axes.standards.readOnlyEnforced === true,
      spec: axes.spec.readOnlyEnforced === true,
    },
    ...(unexpectedChanges.length > 0 ? { worktreeChanges: unexpectedChanges } : {}),
  }
  saveState(state, ctx)
  return {
    ok: true,
    run: {
      status: 'succeeded', attempt, cycle, baseline, reportPath,
      fingerprint,
      standards: tailOf(standardsOut, 800), spec: tailOf(specOut, 800),
      readOnlyEnforced: {
        standards: axes.standards.readOnlyEnforced === true,
        spec: axes.spec.readOnlyEnforced === true,
      },
      ...(unexpectedChanges.length > 0 ? { worktreeChanges: unexpectedChanges } : {}),
    },
  }
}

async function runFinishGate(ctx, config, agent, state) {
  const session = agent.session
  const project = readProject(state.cwd)
  const startedAt = nowIso()
  const command = project.gateCommand
  let record
  if (!command) {
    record = {
      ok: true, skipped: true, command: null, exitCode: null, timedOut: false,
      at: startedAt, planPath: state.planPath,
      note: '项目未声明门禁命令（最小默认：跳过）',
    }
  } else {
    const result = await runShellCommand(command, state.cwd, config.gateTimeoutMs)
    record = {
      ok: result.ok, skipped: false, command, exitCode: result.exitCode, timedOut: result.timedOut,
      at: startedAt, planPath: state.planPath,
      outputTail: tailOf(`${result.stdout}\n${result.stderr}`.trim(), 4000),
    }
  }
  record.baselineRef = resolveBaseline(state.cwd, reviewBaselineOf(state, project))
  record.fingerprint = worktreeFingerprint(state.cwd, record.baselineRef, project)
  state.finishGate = record
  const line = command
    ? `- 门禁: \`${command}\` → 退出码 ${record.exitCode}（${record.ok ? 'PASS' : record.timedOut ? 'FAIL，超时' : 'FAIL'}，${startedAt}）`
    : `- 门禁: 未声明门禁命令（最小默认：跳过，${startedAt}）`
  const latest = readPlan(state.planPath)
  const wrote = Boolean(state.planPath) && writePlan(state.planPath, appendToSection(latest, '执行记录', [line]))
  saveState(state, ctx)
  if (!wrote) {
    return {
      ok: false,
      error: 'FINISH_PLAN_WRITE_FAILED',
      reason: `门禁已运行，但计划文件写入失败（${state.planPath ?? '未绑定 planPath'}）；确认计划文件可写后调 pipeline action="run" 重试。`,
      finishGate: record,
    }
  }
  if (!record.ok) {
    return {
      ok: false,
      error: 'FINISH_GATE_FAILED',
      reason: `收尾门禁命令失败（\`${command}\`，退出码 ${record.exitCode}${record.timedOut ? '，超时' : ''}）。修复后调 pipeline action="run" 重跑；全绿（退出码 0）后才能 advance 到 done。`,
      finishGate: record,
    }
  }
  return { ok: true, finishGate: record }
}

async function runRing(ctx, config, agent, state, ring) {
  const session = agent.session
  const existing = activeRuns.get(session.id)
  if (existing) {
    const maxAgeMs = Math.max(
      Number(config.simplifyTimeoutMs) || 0, Number(config.reviewTimeoutMs) || 0,
      Number(config.gateTimeoutMs) || 0, 60_000,
    ) + 60_000
    if (!isActiveRunStale(existing, Date.now(), maxAgeMs)) {
      return {
        ok: false,
        error: 'PIPELINE_RUN_IN_PROGRESS',
        reason: `已有运行中的 ${existing.ring} 子代理/门禁（${state.stage}）；请等它结束后再操作，不要重复派发。`
      }
    }
    // Orphan in-flight entry from an interrupted run (no finally); allow recovery.
    activeRuns.delete(session.id)
  }
  activeRuns.set(session.id, { ring, at: Date.now() })
  try {
    if (ring === 'simplify') return await runSimplify(ctx, config, agent, state)
    if (ring === 'review') return await runReview(ctx, config, agent, state)
    if (ring === 'finish') return await runFinishGate(ctx, config, agent, state)
    return { ok: false, error: 'PIPELINE_RUN_UNSUPPORTED', reason: `阶段 ${ring} 没有可自动运行的子代理/门禁` }
  } catch (error) {
    warn(ctx, `${ring} run failed: ${String(error?.stack || error)}`)
    return {
      ok: false,
      error: 'PIPELINE_RING_ERROR',
      reason: `${ring} 自动运行发生内部错误：${String(error?.message || error)}；修复后调 pipeline action="run" 重试`,
    }
  } finally {
    activeRuns.delete(session.id)
  }
}

// ---------------------------------------------------------------------------
// subagents service adapter (official DSH service; see README for verified API)
// ---------------------------------------------------------------------------

/**
 * Spawn one child through the official `subagents` service and await its terminal result.
 * Verified against DSH 0.4.0-rc.2 (`@deepseek-ai/dsh-subagent`):
 *   startActivation({ provider, label, name?, childId?, prompt: ContentBlock[], parent: Agent,
 *                     signal: AbortSignal, delivery: 'caller'|'parent', agentOptions? })
 *     -> { childId, name, messageId?, result: Promise<{ output: ContentBlock[], stopReason, diagnostic? }>, dispose }
 * `delivery: 'caller'` returns the result to us without posting a completion notice to the parent.
 * `signal` only cancels before publication; after publication timeout cancels through dispose().
 */
const REVIEW_READONLY_TOOLS = ['read', 'grep', 'glob', 'read_image', 'ls', 'find']
// Simplify may edit files and run verification commands, but may not spawn subagents,
// ask the user, control the pipeline or publish anything.
const SIMPLIFY_TOOLS = ['read', 'grep', 'glob', 'read_image', 'edit', 'write', 'apply_patch', 'str_replace_editor', 'bash', 'todo_write']

async function spawnBuiltinSubagent(ctx, config, agent, { prompt, label, timeoutMs, readOnly = false, restrictTo }) {
  const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : ctx?.subagents
  if (!subagents || typeof subagents.startActivation !== 'function') {
    return { ok: false, text: '', error: 'SUBAGENTS_UNAVAILABLE（当前宿主未挂载官方 subagents 服务）' }
  }
  if (typeof subagents.getProvider === 'function') {
    let provider
    try { provider = subagents.getProvider('spawn') } catch {}
    if (!provider) return { ok: false, text: '', error: 'SUBAGENTS_UNAVAILABLE（未注册 spawn provider）' }
  }
  const childId = randomUUID()
  const controller = new AbortController()
  let timedOut = false
  let activation = null
  let maskFailure = ''
  let masked = false

  const visibleToolNames = (names) => {
    try {
      const tools = (typeof ctx?.get === 'function' ? ctx.get('tools') : undefined) ?? ctx?.tools
      if (!tools || typeof tools.get !== 'function') return names
      const list = names.filter((n) => { try { return tools.get(n) !== undefined } catch { return false } })
      return list.length > 0 ? list : names
    } catch { return names }
  }

  // Mask the inherited tool surface when the child Agent is created (the reserved childId lets us
  // match it; `agent/created` fires before startActivation resolves). Review children are strictly
  // read-only; the simplify child keeps file edit tools and bash but loses subagent/pipeline/user
  // interaction tools (`spawns:false`). Defense in depth on top of the role prompt.
  let stopWatching = () => {}
  const allowNames = readOnly ? REVIEW_READONLY_TOOLS : (Array.isArray(restrictTo) && restrictTo.length > 0 ? restrictTo : null)
  if (allowNames) {
    const allow = visibleToolNames(allowNames)
    stopWatching = ctx.on('agent/created', ({ agent: child } = {}) => {
      if (!child || child.id !== childId) return
      try {
        child.ctx.tools.restrict({ allow })
        masked = true
      } catch (error) {
        maskFailure = String(error?.message || error)
      }
    })
  }

  // `signal` only cancels before publication; once published, cancellation goes through dispose().
  const timer = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true
      try { controller.abort(new Error('pipeline subagent timeout')) } catch {}
      if (activation && typeof activation.dispose === 'function') {
        try { Promise.resolve(activation.dispose()).catch(() => {}) } catch {}
      }
    }, timeoutMs)
    : null
  try {
    const spec = {
      provider: 'spawn',
      childId,
      label,
      prompt: [{ type: 'text', text: String(prompt) }],
      parent: agent,
      signal: controller.signal,
      delivery: 'caller',
    }
    const modelOptions = resolveSubagentModel(config, agent)
    if (modelOptions) spec.agentOptions = modelOptions
    activation = await subagents.startActivation(spec)
    let result
    try {
      result = await activation.result
    } catch (error) {
      return { ok: false, text: '', error: `子代理执行失败：${String(error?.message || error)}`, childId: activation.childId }
    }
    const text = contentBlocksText(result?.output).trim()
    const stopReason = result?.stopReason
    const meta = {
      childId: activation.childId,
      ...(allowNames ? { toolMask: masked ? 'applied' : 'failed', ...(maskFailure ? { toolMaskWarning: maskFailure } : {}) } : {}),
      ...(readOnly ? { readOnlyEnforced: masked } : {}),
    }
    if (stopReason === 'completed' && text !== '') {
      return { ok: true, text, stopReason, ...meta }
    }
    if (timedOut) {
      return { ok: false, text, error: `子代理超时（${Math.round(timeoutMs / 1000)}s），已中止`, ...meta }
    }
    const diagnostic = result?.diagnostic ? String(result.diagnostic) : ''
    return {
      ok: false, text,
      error: stopReason === 'completed' ? '子代理返回空报告' : `子代理未正常完成（stopReason=${stopReason ?? 'unknown'}${diagnostic ? `；${diagnostic}` : ''}）`,
      stopReason,
      ...meta,
    }
  } catch (error) {
    if (timedOut) {
      return { ok: false, text: '', error: `子代理超时（${Math.round(timeoutMs / 1000)}s），已中止` }
    }
    return { ok: false, text: '', error: `子代理启动失败：${String(error?.message || error)}` }
  } finally {
    if (timer) clearTimeout(timer)
    try { stopWatching() } catch {}
    if (activation && typeof activation.dispose === 'function') {
      try { await activation.dispose() } catch {}
    }
  }
}

/** Text from a ContentBlock[] output (or any nested text shape). */
function contentBlocksText(blocks) {
  if (!Array.isArray(blocks)) return extractText(blocks)
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

/**
 * Optional child model override: config `subagentModel` (full model id, may contain "/") plus
 * `subagentProvider`; the provider falls back to the parent's current provider.
 */
function resolveSubagentModel(config, agent) {
  const model = String(config?.subagentModel ?? '').trim()
  if (!model) return undefined
  let provider = String(config?.subagentProvider ?? '').trim()
  if (!provider) {
    try { provider = String(agent?.model?.current?.()?.provider ?? '') } catch {}
  }
  if (!provider || !model) {
    warn(undefined, `subagentModel 无法解析（需要宿主当前 provider 或显式 subagentProvider）：${String(config?.subagentModel ?? '')}`)
    return undefined
  }
  return { provider, model }
}

// ---------------------------------------------------------------------------
// plugin
// ---------------------------------------------------------------------------

export function apply(ctx, rawConfig = {}) {
  const config = {
    simplifyTimeoutMs: Number(rawConfig?.simplifyTimeoutMs) > 0 ? Number(rawConfig.simplifyTimeoutMs) : 15 * 60 * 1000,
    reviewTimeoutMs: Number(rawConfig?.reviewTimeoutMs) > 0 ? Number(rawConfig.reviewTimeoutMs) : 20 * 60 * 1000,
    gateTimeoutMs: Number(rawConfig?.gateTimeoutMs) > 0 ? Number(rawConfig.gateTimeoutMs) : 10 * 60 * 1000,
    reviewMaxAttempts: Number.isFinite(Number(rawConfig?.reviewMaxAttempts)) && Number(rawConfig.reviewMaxAttempts) > 0
      ? Math.floor(Number(rawConfig.reviewMaxAttempts)) : 3,
    subagentModel: typeof rawConfig?.subagentModel === 'string' ? rawConfig.subagentModel : '',
    subagentProvider: typeof rawConfig?.subagentProvider === 'string' ? rawConfig.subagentProvider : '',
  }

  // --- align answer tracking (session projection primary, tool-result fallback) ---
  const fallbackAnswers = new Map() // sessionId -> { turn, count }
  let alignProjection = null

  function alignAnsweredFor(session, state) {
    let projected = null
    try {
      if (alignProjection && typeof alignProjection.stateOf === 'function') {
        const view = alignProjection.stateOf(session)
        const count = view?.alignAnswered ?? view?.answered
        if (Number.isFinite(count)) projected = count
      }
    } catch {}
    const entry = fallbackAnswers.get(session.id)
    let fallback = 0
    if (entry && !(state && state.turn !== undefined && entry.turn !== state.turn)) fallback = entry.count
    return Math.max(projected ?? 0, fallback)
  }

  function resetFallbackAnswers(sessionId, turn) {
    fallbackAnswers.set(sessionId, { turn, count: 0 })
  }

  // --- session projection for answered ask_user_question items (built-in align gate) ---
  ctx.inject(['sessionProjections'], (projCtx) => {
    try {
      const pending = projCtx.sessionProjections.register(createAlignProjection())
      Promise.resolve(pending).then(
        (handle) => { alignProjection = handle },
        (error) => warn(ctx, `align projection register: ${String(error)}`),
      )
    } catch (error) {
      warn(ctx, `align projection: ${String(error)}`)
    }
  })

  // Explicit trigger/exit detection + last user utterance capture on pre-step.
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const session = payload?.agent?.session
      if (session?.id && !isSubagent(session)) {
        const st = loadState(session.id, session.header?.cwd)
        const userText = userTextFromMessages(payload?.messages)
        const prevTurn = st.turn
        const { state, changed } = applyPreStep(st, { turn: payload?.turn, userText })
        if (typeof payload?.turn === 'number' && payload.turn !== prevTurn) resetFallbackAnswers(session.id, payload.turn)
        if (!state.baseRef && !['idle', 'done'].includes(state.stage)) {
          state.baseRef = gitHead(state.cwd) || null
        }
        if (changed || state.baseRef !== st.baseRef) saveState(state, ctx)
      }
    } catch (e) { warn(ctx, `pre-step: ${String(e)}`) }
    return next()
  })

  // Trigger/exit detection BEFORE the first system-prompt assembly of a turn. The agent loop
  // assembles the prompt before `agent/pre-step`, so updating state only there would delay the
  // align protocol to the second model request. The pre-step handler stays idempotent.
  ctx.on('agent/inbox/claimed', (payload) => {
    try {
      const session = payload?.agent?.session
      if (!session?.id || isSubagent(session)) return
      const userText = userTextFromMessages([payload?.message])
      if (!userText) return
      const st = loadState(session.id, session.header?.cwd)
      const prevTurn = st.turn
      const { state, changed } = applyPreStep(st, { turn: payload?.turn, userText })
      if (typeof payload?.turn === 'number' && payload.turn !== prevTurn) resetFallbackAnswers(session.id, payload.turn)
      if (!state.baseRef && !['idle', 'done'].includes(state.stage)) state.baseRef = gitHead(state.cwd) || null
      if (changed || state.baseRef !== st.baseRef) saveState(state, ctx)
    } catch (e) { warn(ctx, `inbox/claimed: ${String(e)}`) }
  })

  // Track plan approval and real user answers from tool results.
  ctx.on('tools/result', (exec, result) => {
    try {
      const session = exec?.agent?.session
      if (!session?.id || isSubagent(session)) return
      const st = loadState(session.id, session.header?.cwd)
      let changed = false
      // The contract: success is `{ isError: false, value, content }`; failure is
      // `{ isError: true, error: { message, info? }, content }`. Only a real approval is
      // `value.approved === true`; dismissing the review panel yields `{ approved: false }`.
      const failed = result?.isError === true || result?.error !== undefined
      if (exec.name === 'exit_plan_mode' && !failed && result?.value?.approved === true) {
        st.planApproved = true
        st.history = [...(st.history ?? []), { at: nowIso(), event: 'plan-approved', via: 'exit_plan_mode' }]
        changed = true
      }
      if (exec.name === 'ask_user_question' && !failed) {
        const payload = result?.value ?? result
        const count = countAnsweredQuestions(payload)
        if (count > 0) {
          const entry = fallbackAnswers.get(session.id) || { turn: st.turn, count: 0 }
          fallbackAnswers.set(session.id, { turn: st.turn, count: entry.count + count })
          if (st.stage === 'align') changed = true
          if (st.stage === 'plan' && !st.planApproved && hasApprovalAnswer(payload)) {
            st.planApproved = true
            st.history = [...(st.history ?? []), { at: nowIso(), event: 'plan-approved', via: 'ask_user_question' }]
            changed = true
          }
          // A button choice (e.g.「覆盖放行」) is as explicit as typed text; earlier only
          // lastUserText was checked, so choosing an override option never took effect.
          if (!st.override && hasOverrideAnswer(payload)) {
            st.override = { at: nowIso(), reason: 'user override (ask_user_question)', via: 'ask_user_question' }
            st.history = [...(st.history ?? []), { at: nowIso(), event: 'override', via: 'ask_user_question' }]
            changed = true
          }
        }
      }
      if (changed) saveState(st, ctx)
    } catch (e) { warn(ctx, `tools/result: ${String(e)}`) }
  })

  // Model-facing pipeline tool.
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.tools.register(defineTool({
      name: 'pipeline',
      description: 'Built-in six-ring pipeline orchestrator (explicit-invocation mode). The pipeline is NOT active by default (stage=idle): normal work proceeds without triage and without tool gates. It activates ONLY when the user explicitly triggers it (a "/pipeline" slash command at the start of the user message, or clearly asking to 走流水线 / 走 pipeline); the plugin then runs align -> plan -> execute -> simplify -> review -> finish with built-in protocols, host gates and automatic subagents. Never self-activate or self-exit. Actions: start (resume/attach; when inactive it requires the trigger to come from the CURRENT user turn), advance (next ring after gate checks; entering simplify/review/finish automatically dispatches the built-in subagents / gate command), run (retry the current ring\'s automatic simplify/review subagents or finish gate), status, template (project declaration template text), override (only when the user explicitly says to skip pipeline gates), stop (only when the user explicitly says to exit the pipeline).',
      parameters: {
        action: { type: 'string', required: true, description: 'Action: start | advance | run | status | template | override | stop' },
        planPath: { type: 'string', description: 'Absolute plan file path for start / status' },
        stage: { type: 'string', description: 'Optional explicit stage to enter (align|plan|execute|simplify|review|finish) for resume; advance only accepts the next ring' },
        reason: { type: 'string', description: 'Why the user asked to skip/override gates (override only)' },
      },
      host: 'independent',
      async execute(args, exec) {
        const agent = exec?.agent
        const session = agent?.session
        if (!session?.id || !agent) return JSON.stringify({ error: 'no session' })
        if (isSubagent(session)) {
          return JSON.stringify({
            ok: false, blocked: true, error: 'SUBAGENT_NOT_ALLOWED',
            reason: '子代理不能操作流水线状态；把结论返回给主代理，由主代理推进。',
          })
        }
        try {
          let st = loadState(session.id, session.header?.cwd)
          const action = args?.action
          const project = readProject(st.cwd)
          let alignAnswered = alignAnsweredFor(session, st)

          if (action === 'run') {
            const planPath = args?.planPath ? resolve(String(args.planPath)) : st.planPath
            const precheck = runPrecheck(st, { planPath, planExists: planPath ? existsSync(planPath) : false })
            if (!precheck.ok) {
              return JSON.stringify({ ok: false, blocked: true, error: 'PIPELINE_RUN_REJECTED', reason: precheck.reason, stage: st.stage, guidance: stageGuidance(st.stage) })
            }
            const outcome = await runRing(ctx, config, agent, st, st.stage)
            st = loadState(session.id, st.cwd)
            const result = outcome.ok
              ? { ok: true, stage: st.stage, run: outcome.run ?? outcome.finishGate ?? null, guidance: stageGuidance(st.stage) }
              : { ok: false, blocked: true, stage: st.stage, error: outcome.error, reason: outcome.reason, run: outcome.run ?? outcome.finishGate ?? null, guidance: stageGuidance(st.stage) }
            return JSON.stringify(enrichResult(result, st, project, action))
          }

          // finish advance: automatically (re)run the gate command when there is no green result
          if (action === 'advance' && st.stage === 'finish') {
            const finishBaseline = st.finishGate?.baselineRef || resolveBaseline(st.cwd, reviewBaselineOf(st, project))
            const currentFp = worktreeFingerprint(st.cwd, finishBaseline, project)
            const fresh = st.finishGate?.ok === true && st.finishGate?.planPath === st.planPath
              && st.finishGate?.fingerprint === currentFp
            if (!fresh) {
              await runRing(ctx, config, agent, st, 'finish')
              st = loadState(session.id, st.cwd)
              alignAnswered = alignAnsweredFor(session, st)
            }
          }

          const planPath = args?.planPath ? resolve(String(args.planPath)) : st.planPath
          const planText = readPlan(planPath)
          const reviewReportPath = st.runs?.review?.reportPath ?? null
          const resolvedBaseline = resolveBaseline(st.cwd, reviewBaselineOf(st, project))
          const reviewBaseline = st.runs?.review?.baselineRef || resolvedBaseline
          const finishBaseline = st.finishGate?.baselineRef || resolvedBaseline
          const reviewFingerprint = worktreeFingerprint(st.cwd, reviewBaseline, project)
          const finishFingerprint = worktreeFingerprint(st.cwd, finishBaseline, project)
          const { state, result } = decideAction(st, args, {
            planPath,
            planText,
            planExists: planPath ? existsSync(planPath) : false,
            template: readTextFile(TEMPLATE_FILE),
            alignAnswered,
            reviewReportExists: reviewReportPath ? existsSync(reviewReportPath) : undefined,
            reviewFingerprint,
            finishFingerprint,
          })
          let currentState = state
          let finalResult = result
          if (state !== st) {
            if (state.stage !== 'idle' && !['done'].includes(state.stage) && !state.baseRef) {
              state.baseRef = gitHead(state.cwd) || null
            }
            saveState(state, ctx)
          }
          if (action === 'stop' || action === 'start') {
            // A stopped/interrupted run must not leave an orphan in-flight guard or a
            // bogus `running` ring record behind.
            activeRuns.delete(session.id)
            if (action === 'stop' && currentState?.runs) {
              let cleaned = false
              const runs = { ...currentState.runs }
              for (const key of ['simplify', 'review']) {
                if (runs[key]?.status === 'running') {
                  runs[key] = { ...runs[key], status: 'failed', error: 'stopped by user', finishedAt: nowIso() }
                  cleaned = true
                }
              }
              if (cleaned) {
                currentState = { ...currentState, runs }
                saveState(currentState, ctx)
              }
            }
          }

          // Auto-dispatch when entering simplify / review; auto-run gate when entering finish.
          if (finalResult?.ok && (action === 'advance' || action === 'start') && RING_RUNS.includes(currentState.stage)) {
            const needRun = currentState.stage === 'simplify'
              ? currentState.runs?.simplify?.status !== 'succeeded'
              : currentState.stage === 'review'
                ? currentState.runs?.review?.status !== 'succeeded'
                : !(currentState.finishGate?.ok === true && currentState.finishGate?.planPath === currentState.planPath
                  && currentState.finishGate?.fingerprint === worktreeFingerprint(currentState.cwd,
                    currentState.finishGate?.baselineRef || resolveBaseline(currentState.cwd, reviewBaselineOf(currentState, project)), project))
            if (needRun) {
              const outcome = await runRing(ctx, config, agent, currentState, currentState.stage)
              currentState = loadState(session.id, currentState.cwd)
              if (outcome.ok) {
                finalResult = {
                  ...finalResult,
                  ok: true,
                  stage: currentState.stage,
                  run: outcome.run ?? outcome.finishGate ?? null,
                  guidance: stageGuidance(currentState.stage),
                }
              } else {
                finalResult = {
                  ...finalResult,
                  ok: false,
                  blocked: true,
                  stage: currentState.stage,
                  error: outcome.error,
                  reason: outcome.reason,
                  run: outcome.run ?? outcome.finishGate ?? null,
                  guidance: stageGuidance(currentState.stage),
                }
              }
            }
          }
          return JSON.stringify(enrichResult(finalResult, currentState, project, action))
        } catch (e) {
          warn(ctx, `pipeline tool: ${String(e)}`)
          return JSON.stringify({ ok: false, error: 'PIPELINE_TOOL_ERROR', reason: String(e?.message || e) })
        }
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
    }))
  })

  function enrichResult(result, state, project, action) {
    const enriched = { ...result }
    if (action === 'status' || action === 'template') {
      enriched.project = projectSummary(project)
    }
    if (state?.stage === 'finish' || action === 'run') {
      const message = latestCommitMessage(state.cwd)
      if (message) enriched.commitCheck = checkCommitMessage(message)
      const pending = gitOutput(state.cwd, ['status', '--porcelain'], 3000)
      if (pending) enriched.uncommitted = pending.split(/\r?\n/).filter(Boolean).slice(0, 30)
    }
    return enriched
  }

  // Hard gate at tools/pre-execute (active pipelines only; idle passes everything).
  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.on('tools/pre-execute', async (exec, next) => {
      try {
        const session = exec?.agent?.session
        if (!session?.id) return next()
        if (isSubagent(session)) return next()
        const st = loadState(session.id, session.header?.cwd)
        if (st.override) return next()
        const alignAnswered = st.stage === 'align' ? alignAnsweredFor(session, st) : 0
        const project = readProject(st.cwd)
        const decision = toolGateDecision(st, { tool: exec.name, path: argPath(exec.arguments), alignAnswered, planDir: project.planDir })
        if (!decision) return next()
        return {
          kind: 'deny',
          reason: decision.reason,
          info: { name: 'PipelineGate', code: decision.code },
        }
      } catch (e) {
        warn(ctx, `pre-execute: ${String(e)}`)
        return next()
      }
    }, { prepend: true })
  })

  // Built-in skill: register the bundled `pipeline` manual as an embedded runtime skill.
  ctx.inject(['skills'], (skillCtx) => {
    try {
      const content = readTextFile(SKILL_FILE)
      if (!content) return
      const registration = buildSkillRegistration(content)
      if (registration) skillCtx.effect(() => skillCtx.skills.register(registration), 'pipeline: embedded skill')
    } catch (e) {
      warn(ctx, `skill register: ${String(e)}`)
    }
  })

  // Active-only protocol injection (idle/done and subagents see nothing).
  ctx.inject(['systemPrompt'], (spCtx) => {
    try {
      const order = (typeof spCtx.systemPrompt.getSectionOrder === 'function'
        ? spCtx.systemPrompt.getSectionOrder('PLAN_POLICY')
        : 0) + 20
      spCtx.effect(() => spCtx.systemPrompt.section({
        name: 'pipeline:protocol',
        order,
        interpolate: false,
        replacement: '',
        text: (context) => {
          try {
            const session = context?.agent?.session
            if (!session?.id || isSubagent(session)) return ''
            const st = loadState(session.id, session.header?.cwd)
            if (['idle', 'done'].includes(st.stage)) return ''
            return protocolText(st.stage)
          } catch {
            return ''
          }
        },
      }), 'pipeline: protocol section')
    } catch (e) {
      warn(ctx, `systemPrompt section: ${String(e)}`)
    }
  })
}

function buildSkillRegistration(content) {
  // Verified against DSH 0.4.0-rc.2 (`@deepseek-ai/dsh-skill`):
  //   register({ name, description, content, source, invocation }) -> disposer
  // Runtime skills outrank user filesystem skills; project skills outrank runtime ones.
  const body = String(content ?? '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trimStart()
  return {
    name: 'pipeline',
    description: 'DSH 工作流水线（默认 idle，仅用户显式 /pipeline 或明说走流水线才启用）— 六环全部内置：align 追问硬门、plan 证据审批、execute 验证、simplify/review 自动子代理、finish 门禁与提交规范',
    content: body,
    source: 'runtime',
    invocation: { modelInvocable: true, userInvocable: true },
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Host-only session projection counting real ask_user_question answers this turn.
 * Mirrors the verified fold used by dsh-grill: `turn/start` resets; `tool/call`
 * tracks pending ask ids; `tool/result` and `user/message` (user-question-reply)
 * count non-empty selections/custom answers; errors, skips and pending results count 0.
 */
function createAlignProjection() {
  const empty = () => ({ alignAnswered: 0, pending: [] })
  return {
    key: 'dsh-pipeline-align',
    stateVersion: 1,
    stateSchema: {
      parse(value) {
        if (!isRecord(value) || !Number.isInteger(value.alignAnswered) || value.alignAnswered < 0
          || !Array.isArray(value.pending) || value.pending.some((id) => typeof id !== 'string')) {
          throw new Error('dsh-pipeline: align projection state must be { alignAnswered, pending[] }')
        }
        return { alignAnswered: value.alignAnswered, pending: [...value.pending] }
      },
    },
    init: empty,
    apply(state, event) {
      if (event?.type === 'turn/start') return empty()
      const data = event?.data
      if (event?.type === 'tool/call' && data?.name === 'ask_user_question'
        && typeof data.callId === 'string' && !state.pending.includes(data.callId)) {
        return { ...state, pending: [...state.pending, data.callId] }
      }
      if (event?.type === 'tool/result') {
        const message = data?.message
        const callId = isRecord(message) ? message.toolCallId : undefined
        if (typeof callId !== 'string' || !state.pending.includes(callId)) return state
        const pending = state.pending.filter((id) => id !== callId)
        let alignAnswered = state.alignAnswered
        if (isRecord(message) && message.isError !== true) {
          alignAnswered += countAnsweredQuestions(message)
        }
        return { ...state, alignAnswered, pending }
      }
      if (event?.type === 'user/message') {
        const message = data
        if (!isRecord(message) || message.source?.kind !== 'user-question-reply') return state
        const answered = countAnsweredQuestions(message)
        if (answered === 0) return state
        return { ...state, alignAnswered: state.alignAnswered + answered }
      }
      return state
    },
  }
}

export default { name, apply }
