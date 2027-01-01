/** Pure plan-trace parsing, gate checks and action decisions for dsh-pipeline (no DSH imports; unit-testable). */
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/**
 * Pipeline lifecycle: `idle` (default; no gates, no auto-triage) -> explicit user trigger
 * -> align -> plan -> execute -> simplify -> review -> finish -> done -> (next turn) idle.
 * The pipeline is NEVER auto-activated: only an explicit user utterance (`/pipeline` at the
 * start of the message, or clearly asking to "走流水线 / 走 pipeline") enters the six rings.
 */
export const STAGES = ['idle', 'align', 'plan', 'execute', 'simplify', 'review', 'finish', 'done']
export const INACTIVE_STAGES = ['idle', 'done']
export const ACTIVE_STAGES = STAGES.filter((stage) => !INACTIVE_STAGES.includes(stage))

export function isInactiveStage(stage) {
  return INACTIVE_STAGES.includes(stage)
}

/** Get the body under a markdown heading whose text matches `re` (up to next ##). */
export function sectionOf(text, re) {
  if (typeof text !== 'string') return ''
  const lines = text.split(/\r?\n/)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]) && re.test(lines[i])) { start = i + 1; break }
  }
  if (start === -1) return ''
  const out = []
  for (let i = start; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break
    out.push(lines[i])
  }
  return out.join('\n').trim()
}

/** Bodies of every `##` section whose heading matches `re` (in document order). */
export function sectionsOf(text, re) {
  if (typeof text !== 'string') return []
  const lines = text.split(/\r?\n/)
  const bodies = []
  let current = null
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (current !== null) bodies.push(current.join('\n').trim())
      current = re.test(line) ? [] : null
      continue
    }
    if (current !== null) current.push(line)
  }
  if (current !== null) bodies.push(current.join('\n').trim())
  return bodies
}

/** Whether the plan's status bullet marks it completed/archived (accepts bold or plain 状态). */
export function isPlanDone(text) {
  return /^\s*-\s*(?:\*\*)?状态(?:\*\*)?\s*[：:]\s*(?:已完成|已归档)/m.test(String(text ?? ''))
}

const EVIDENCE_PATTERNS = [
  /[\w./-]+\.(?:md|ts|tsx|js|mjs|cjs|py|go|rs|sh|sql|json|ya?ml|toml|swift|vue|java|kt)\s*:\d+/i,
  /(?:退出码|exit\s*code|exit)\s*[::=]?\s*\d+/i,
  /https?:\/\/\S+/i,
]

export function evidenceCheck(text) {
  const body = sectionOf(text, /context/i)
  if (!body) return { ok: false, reason: '计划缺少 `## Context` 取证段' }
  const hits = body.split(/\r?\n/).filter(line => EVIDENCE_PATTERNS.some(re => re.test(line)))
  if (hits.length === 0) {
    return { ok: false, reason: '`## Context` 缺少可解析证据（`file:line` / 命令+退出码 / URL）' }
  }
  return { ok: true, count: hits.length }
}

export function verificationPlanCheck(text) {
  const body = sectionOf(text, /验证/)
  if (!body) return { ok: false, reason: '计划缺少 `## 验证` 段（验证命令/基线，或“无需运行验证”的文档豁免理由）' }
  if (body.length < 4) return { ok: false, reason: '`## 验证` 段为空' }
  return { ok: true }
}

export function verificationEvidenceCheck(text) {
  const body = sectionOf(text, /执行记录/)
  if (!body) return { ok: false, reason: '计划缺少 `## 执行记录` 段' }
  if (/无需\s*(?:运行)?验证|纯文档|no verification needed/i.test(body)) return { ok: true, exempt: true }
  const lines = body.split(/\r?\n/)
  const hit = lines.some(line => {
    if (!/验证|verified|测试|命令|command/i.test(line)) return false
    return /before|改前|after|改后|PASS|FAIL|通过|失败|退出码|exit\s*code|✅|❌|→|->/i.test(line)
  })
  if (!hit) return { ok: false, reason: '`## 执行记录` 缺少验证证据（`验证: <cmd> → before/after` 或文档豁免理由）' }
  return { ok: true }
}

export function simplifyRecordCheck(text) {
  const sec = sectionsOf(text, /简化/).join('\n')
  if (sec && /sonata-simplify|已简化|简化轮|Simplify/i.test(sec)) return { ok: true }
  const exec = sectionOf(text, /执行记录/)
  if (/简化|sonata-simplify|simplify/i.test(exec)) return { ok: true }
  return { ok: false, reason: '缺少简化轮记录（计划「## 简化」或执行记录中的简化记行）' }
}

export function reviewRecordCheck(text) {
  const rev = sectionsOf(text, /审查|code\.review/i).join('\n')
  const scope = rev || sectionOf(text, /执行记录/)
  if (!scope) return { ok: false, reason: '缺少审查轮记录（计划「## 审查」或执行记录）' }
  if (!/Standards/i.test(scope) || !/Spec/i.test(scope)) {
    return { ok: false, reason: '审查记录缺少双轴报告（需同时含 Standards 与 Spec 结论）' }
  }
  return { ok: true }
}

/** Infer the current stage from plan-file traces; earliest incomplete stage wins. */
export function detectStage(planText) {
  if (typeof planText !== 'string' || !planText.trim()) return 'plan'
  const ev = evidenceCheck(planText).ok
  const vp = verificationPlanCheck(planText).ok
  const ve = verificationEvidenceCheck(planText).ok
  const simp = simplifyRecordCheck(planText).ok
  const rev = reviewRecordCheck(planText).ok
  if (/^-\s*\*\*状态\*\*[：:]\s*(?:已完成|已归档|已废弃)/m.test(planText)) {
    if (rev && simp && ve) return 'done'
  }
  if (!ev || !vp) return 'plan'
  if (!ve) return 'execute'
  if (!simp) return 'simplify'
  if (!rev) return 'review'
  return 'finish'
}

export function nextStage(stage) {
  const i = STAGES.indexOf(stage)
  if (i < 0 || i >= STAGES.length - 1) return undefined
  return STAGES[i + 1]
}

/** advance may only move to the next ring; explicit ring jumps belong to start (resume). */
export function advanceTarget(state, requested) {
  const next = nextStage(state?.stage)
  if (!next) return { ok: false, reason: 'already done' }
  if (typeof requested === 'string' && requested !== '' && requested !== next) {
    return { ok: false, reason: `advance 只能进入下一环（${next}）；显式跳环请用 start（接入/续跑）` }
  }
  return { ok: true, target: next }
}

export function gateForAdvance(state, planText, opts = {}) {
  const current = state.stage
  if (isInactiveStage(current)) {
    return { ok: false, reason: '流水线未激活（idle）或已收尾（done）：仅当用户显式说 /pipeline 或「走流水线」后才进入六环；当前无需 advance' }
  }
  // The user's explicit escape utterance (override) skips gate checks for the
  // current turn only; it is cleared on the next user turn without resetting stage.
  if (state.override) return { ok: true }
  if (current === 'align') {
    const answered = Number(opts?.alignAnswered ?? state.alignAnswered ?? 0)
    if (answered >= 1) return { ok: true }
    return {
      ok: false,
      code: 'PIPELINE_ALIGN_GATE',
      reason: 'align 阶段需要本轮至少 1 个真实回答（ask_user_question 的非空选择/自定义输入；跳过或空答案不算）才能进入 plan；请先追问，或由用户明确 override',
    }
  }
  if (current === 'plan') {
    if (!state.planPath) return { ok: false, reason: '未设置计划文件路径（pipeline start --planPath）' }
    const ev = evidenceCheck(planText)
    if (!ev.ok) return ev
    const vp = verificationPlanCheck(planText)
    if (!vp.ok) return vp
    if (!state.planApproved) return { ok: false, reason: '计划尚未获得用户批准（plan-mode exit_plan_mode 批准，或 ask_user_question 审批兜底）' }
    return { ok: true }
  }
  if (current === 'execute') return verificationEvidenceCheck(planText)
  if (current === 'simplify') {
    if (state.runs?.simplify?.status !== 'succeeded') {
      return {
        ok: false,
        code: 'PIPELINE_SIMPLIFY_RUN_REQUIRED',
        reason: 'simplify 内置子代理尚未成功完成；调 pipeline action="run" 派发或重试（完成后自动写入 ## 简化），再 advance 进入 review',
      }
    }
    return simplifyRecordCheck(planText)
  }
  if (current === 'review') {
    if (state.runs?.review?.status !== 'succeeded') {
      return {
        ok: false,
        code: 'PIPELINE_REVIEW_RUN_REQUIRED',
        reason: 'review 双轴内置子代理尚未成功完成；调 pipeline action="run" 重新并行派发 Standards 与 Spec，再 advance 进入 finish',
      }
    }
    if (opts?.reviewReportExists === false) {
      return {
        ok: false,
        code: 'PIPELINE_REVIEW_REPORT_MISSING',
        reason: `审查报告文件不存在：${state.runs?.review?.reportPath ?? ''}；请重跑 pipeline action="run"`,
      }
    }
    if (state.runs?.review?.fingerprint && opts?.reviewFingerprint !== undefined
      && opts.reviewFingerprint !== state.runs.review.fingerprint) {
      return {
        ok: false,
        code: 'PIPELINE_REVIEW_STALE',
        reason: '双轴审查通过后工作树又有改动（审查结论已过期）；请先处理/确认改动，再调 pipeline action="run" 重新审查，之后才可 advance 进入 finish',
      }
    }
    return reviewRecordCheck(planText)
  }
  if (current === 'finish') {
    const missing = []
    if (!verificationEvidenceCheck(planText).ok) missing.push('验证证据')
    if (!simplifyRecordCheck(planText).ok) missing.push('简化记录')
    if (!reviewRecordCheck(planText).ok) missing.push('双轴审查记录')
    if (!isPlanDone(planText)) missing.push('计划状态=已完成')
    if (missing.length) return { ok: false, reason: `收尾门未通过，缺：${missing.join('、')}（四项齐全 + 计划状态回填）` }
    if (state.finishGate?.ok !== true) {
      return {
        ok: false,
        code: 'PIPELINE_FINISH_GATE_REQUIRED',
        reason: state.finishGate
          ? `收尾门禁命令未通过（${state.finishGate.command ?? '未执行'}，退出码 ${state.finishGate.exitCode ?? 'n/a'}）；修复后调 pipeline action="run" 重跑门禁`
          : '收尾门禁命令尚未运行成功；调 pipeline action="run" 运行项目声明的门禁命令',
      }
    }
    if (state.finishGate?.fingerprint && opts?.finishFingerprint !== undefined
      && opts.finishFingerprint !== state.finishGate.fingerprint) {
      return {
        ok: false,
        code: 'PIPELINE_FINISH_GATE_STALE',
        reason: '收尾门禁通过后工作树又有改动（门禁结果已过期）；修复后调 pipeline action="run" 重跑门禁（或直接 advance，宿主会自动重跑），全绿后才可进入 done',
      }
    }
    return { ok: true }
  }
  return { ok: false, reason: `未知阶段：${current}` }
}

// ---------------------------------------------------------------------------
// per-turn pre-step, explicit trigger/exit utterances, override, stage guidance
// ---------------------------------------------------------------------------

const OVERRIDE_PATTERNS = [
  /跳过\s*(?:pipeline\s*)?(?:的\s*)?(?:门禁|gate|审查|收尾)/i,
  /(?:本次|这次)例外|例外放行/,
  /skip\s+(?:the\s+)?(?:pipeline\s+)?(?:gate|gates)/i,
  /\boverride\b/i,
  /(?:豁免|绕过)\s*(?:pipeline\s*)?(?:的\s*)?(?:门禁|gate)/i,
  /(?:强制)?(?:覆盖放行|放行通过|覆盖门禁)/,
]

const OVERRIDE_NEGATIONS = [
  /(?:不要|别|不用|无需|无须|禁止|取消|不是|勿|不想|拒绝|不能|不得)[^。！？!?\n]{0,12}(?:override|覆盖放行|放行通过|覆盖门禁|跳过\s*(?:pipeline\s*)?(?:的\s*)?(?:门禁|gate|审查|收尾))/i,
  /\b(?:don'?t|do not|never|no|not)\s+(?:use\s+|say\s+)?override\b/i,
]

/** Whether a user utterance is the explicit escape phrase (only the user may override gates). */
export function isOverrideUtterance(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  const t = text.trim()
  if (/[?？]|为什么|怎么|怎样|如何|是什么|什么|是否|要不要|吗/.test(t)) return false
  if (OVERRIDE_NEGATIONS.some((re) => re.test(t))) return false
  return OVERRIDE_PATTERNS.some((re) => re.test(t))
}

/**
 * Explicit trigger utterances that start the pipeline. Judged from the user's own message ONLY:
 *   - a `/pipeline` slash command at the start of the message (`/pipeline`, `/pipeline start`, `/pipeline <task>`);
 *   - clearly asking to run the pipeline ("走流水线", "走 pipeline", "进入流水线", "启动流水线" ...).
 * Plain discussion ("pipeline 改成显式", "按 pipeline 规范来"), negations ("不要走流水线",
 * "没走流水线之前一切正常"), questions ("为什么走流水线会卡住？") and quoted/code lines do NOT
 * trigger. The model must never self-activate.
 */
const SLASH_TRIGGER = /^\s*\/pipeline(?=$|\s|[：:，,。.!！?？])/i
const SPOKEN_TRIGGER_PATTERNS = [
  /(?:走|跑|进|进入|开始|启动)\s*(?:一下|一遍|一次)?\s*(?:pipeline|流水线)/i,
]
const NEGATED_TRIGGER_PATTERN = /(?:不|别|不要|不用|无需|无须|禁止|取消|停止|退出|没|未|勿|不是|不想|不再)[^。！？!?\n]{0,12}?(?:pipeline|流水线)/i
const QUESTION_PATTERN = /[?？]|为什么|怎么|怎样|如何|是什么|什么|哪些|哪个|哪种|哪里|是否|要不要|走不走|用不用|跑不跑|能不能|可不可以|该不该|会不会|吗/

export function isTriggerUtterance(text) {
  const t = typeof text === 'string' ? text.trim() : ''
  if (t === '') return false
  if (SLASH_TRIGGER.test(t)) return true
  if (QUESTION_PATTERN.test(t)) return false
  if (NEGATED_TRIGGER_PATTERN.test(t)) return false
  return SPOKEN_TRIGGER_PATTERNS.some((re) => re.test(t))
}

/**
 * Explicit exit utterances from the user ("退出流水线", "停止走流水线", "不用走流水线了",
 * "stop pipeline" ...). Questions ("为什么不用走流水线了？") are discussions, not exits.
 * Only the user may exit; the model must never self-stop.
 */
const EXIT_PATTERNS = [
  /(?:退出|停止|停掉|取消|结束|中止|放弃)\s*(?:一下|一遍)?\s*(?:再)?\s*(?:走|跑|用|进入|执行)?\s*(?:一下|一遍)?\s*(?:pipeline|流水线)/i,
  /(?:不|不用|不再|不想|别|不要|无需|无须)\s*(?:再)?\s*(?:走|跑|用|进入|执行)?\s*(?:一下|一遍)?\s*(?:pipeline|流水线)(?:了)?/i,
  /(?:skip|exit|stop|abort|cancel)\s+(?:the\s+)?pipeline\b/i,
]

export function isExitUtterance(text) {
  const t = typeof text === 'string' ? text.trim() : ''
  if (t === '') return false
  if (QUESTION_PATTERN.test(t)) return false
  return EXIT_PATTERNS.some((re) => re.test(t))
}

/**
 * Remove harness-injected blocks (T3 Code instructions/handoff, DSH reminders, environment
 * details, runtime info) from user-role text so they can never trigger or exit the pipeline.
 * Real user-typed text is kept as-is.
 */
const INJECTED_BLOCK = /<(t3_code_instructions|system-reminder|environment_details|runtime_info|state|pull_request_linking|user_request)\b[^>]*>[\s\S]*?<\/\1>/gi

export function stripInjectedBlocks(text) {
  return String(text ?? '').replace(INJECTED_BLOCK, ' ').trim()
}

/** Extract text typed by the user from pre-step messages (ignores question replies and injected context). */
export function userTextFromMessages(messages) {
  if (!Array.isArray(messages)) return ''
  const parts = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    if (message.source?.kind !== 'user') continue
    const content = message.content
    if (typeof content === 'string') { parts.push(content); continue }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return stripInjectedBlocks(parts.join('\n'))
}

const STAGE_GUIDANCE = {
  idle: 'pipeline 未激活（默认）：正常处理任务即可，不自动触发、不拦截工具、不分诊。仅当用户显式说 /pipeline 或「走流水线 / 走 pipeline」时进入六环。',
  align: '① 对齐（内置硬门）：未定口径用 ask_user_question 一次一问、带推荐与选项；本轮无实答前非只读工具被拒；无阻塞未决项后 pipeline advance 进入 plan（需本轮≥1 实答或用户 override）。',
  plan: '② 计划：写计划文件（## Context 可解析证据 + ## 验证），用 pipeline action="start" planPath=<绝对路径> stage="plan" 绑定；exit_plan_mode 获批（或 ask_user_question 审批兜底）；获批后 pipeline advance 进入 execute。',
  execute: '③ 执行：按计划修改，验证先行（有测试 red→green / 无测试 before/after 基线 / 纯文档豁免）；把「验证: <cmd> → before/after」写入 ## 执行记录；完成后 pipeline advance 进入 simplify（宿主自动派发简化子代理）。',
  simplify: '④ 简化：内置简化子代理自动执行（范围=计划声明、行为逐位不变、先 report 再 apply、before/after 验证）；结果写入 ## 简化；失败/重试用 pipeline action="run"；成功后 advance 进入 review（自动派发双轴子代理）。',
  review: '⑤ 审查：内置 Standards × Spec 两路独立只读子代理自动并行，结论写入 ## 审查（两轴齐全，不合并/不重排）；阻塞项修复后 run 重审；通过后 advance 进入 finish（自动跑门禁命令）。',
  finish: '⑥ 收尾：门禁命令全绿 + 验证/简化/双轴/计划状态=已完成；按内置 commit 规范（Type 英文 + 中文 subject、禁 emoji、body 写 why、git commit --only）提交；回填计划后 advance 到 done；发布/推送不自动。',
  done: '流水线已完成（六环收尾）。下一新用户回合自动回到 idle；再次进入需用户显式 /pipeline 或「走流水线」。',
}

export function stageGuidance(stage) {
  return STAGE_GUIDANCE[stage] ?? ''
}

/**
 * Normalize a state file loaded from disk.
 * Legacy (v1) states carry `level` and possibly an active auto-triage stage (align..finish);
 * they are reset to a clean idle session so the retired auto-triage mode can never keep
 * gating ordinary tasks (ADR-0012).
 */
export function normalizeLoadedState(parsed, defaults) {
  if (!parsed || typeof parsed !== 'object') return defaults
  const legacy = parsed.version !== 2 || parsed.level !== undefined || !STAGES.includes(parsed.stage)
  if (legacy) {
    const prevHistory = Array.isArray(parsed.history) ? parsed.history : []
    return {
      ...defaults,
      history: [...prevHistory, { at: new Date().toISOString(), event: 'reset-legacy', from: parsed.stage ?? null, version: parsed.version ?? null }],
    }
  }
  const merged = { ...defaults, ...parsed, version: 2, history: Array.isArray(parsed.history) ? parsed.history : [] }
  if (!merged.runs || typeof merged.runs !== 'object' || Array.isArray(merged.runs)) merged.runs = {}
  if (merged.finishGate === undefined) merged.finishGate = null
  return merged
}

/**
 * Advance the per-session state on a pre-step boundary (explicit mode).
 *  - A new user turn captures the last user utterance and clears a one-turn override.
 *  - The pipeline stays idle by default; it is activated ONLY by an explicit trigger utterance
 *    (`/pipeline` or "走流水线 / 走 pipeline") from the user, entering `align`; the trigger is
 *    bound to the current turn (`triggerTurn`) so it cannot be reused on a later turn.
 *  - An active pipeline is KEPT across user turns until `finish -> done`.
 *  - `done` falls back to `idle` on the next user turn.
 *  - An explicit user exit utterance ("退出流水线" ...) sends an active pipeline back to `idle`.
 *  - The same trigger/exit checks also run when the user text changes within a turn.
 */
export function applyPreStep(state, { turn, userText } = {}) {
  const text = typeof userText === 'string' ? userText.trim() : ''
  const next = { ...state, history: [...(state.history ?? [])] }
  let changed = false
  const push = (entry) => next.history.push({ at: new Date().toISOString(), ...entry })
  const isNewTurn = typeof turn === 'number' && turn !== state.turn
  if (isNewTurn) {
    next.turn = turn
    next.triggerTurn = null
    if (next.override) {
      next.override = null
      push({ event: 'override-cleared', turn })
    }
    if (next.stage === 'done') {
      next.stage = 'idle'
      push({ event: 'idle', turn })
    }
    next.lastUserText = text
    changed = true
  }
  const textChanged = text !== '' && text !== (state.lastUserText ?? '')
  if (textChanged) {
    next.lastUserText = text
    changed = true
  }
  if ((isNewTurn || textChanged) && text !== '') {
    const inactive = isInactiveStage(next.stage)
    if (inactive && isTriggerUtterance(text)) {
      next.stage = 'align'
      next.planPath = null
      next.planApproved = false
      next.runs = {}
      next.finishGate = null
      next.baseRef = null
      next.taskText = text
      next.triggerTurn = next.turn
      push({ event: 'trigger', turn: next.turn })
      changed = true
    } else if (!inactive && isExitUtterance(text)) {
      next.stage = 'idle'
      next.triggerTurn = null
      push({ event: 'exit', turn: next.turn })
      changed = true
    }
  }
  return { state: changed ? next : state, changed }
}

/**
 * Pure action handler for the model-facing `pipeline` tool. Returns `{ state, result }`;
 * `state` is the same object when nothing changed, otherwise a new state to persist.
 * `options.planPath` is the plan path selected for this call (args.planPath or state.planPath),
 * `options.planText` its content, `options.planExists` whether it exists on disk.
 */
export function decideAction(state, args, { planPath, planText = '', planExists = false, template = '', alignAnswered = 0, reviewReportExists, reviewFingerprint, finishFingerprint } = {}) {
  const action = args?.action
  const st = state
  const now = () => new Date().toISOString()
  const clone = () => ({ ...st, history: [...(st.history ?? [])] })

  if (action === 'template') {
    return {
      state: st,
      result: {
        ok: true,
        template: String(template ?? ''),
        note: '模板仅返回文本，不改变流水线状态；复制到项目 AGENTS.md 的 ## 工作流水线 段并逐项填值。',
      },
    }
  }
  if (action === 'status') {
    return {
      state: st,
      result: {
        ...st,
        detectedStage: detectStage(planText),
        planPath: planPath ?? st.planPath,
        next: nextStage(st.stage),
        guidance: stageGuidance(st.stage),
        alignGate: st.stage === 'align'
          ? { required: 1, answered: Number(alignAnswered ?? 0), open: Number(alignAnswered ?? 0) >= 1 || Boolean(st.override) }
          : undefined,
        runs: st.runs ?? {},
        finishGate: st.finishGate ?? null,
      },
    }
  }
  if (action === 'start') {
    if (isInactiveStage(st.stage) && !(st.triggerTurn === st.turn && isTriggerUtterance(st.lastUserText))) {
      return {
        state: st,
        result: {
          ok: false,
          blocked: true,
          error: 'PIPELINE_NOT_USER_TRIGGERED',
          reason: '流水线默认不启动（idle 放行一切工具）：仅当用户消息显式说 "/pipeline" 或「走流水线 / 走 pipeline」后才能进入六环；模型不得自行激活。未触发时按普通任务直接完成即可。',
          lastUserText: st.lastUserText ?? null,
        },
      }
    }
    const next = clone()
    let nextPlan = st.planPath
    let planApproved = st.planApproved
    let planChanged = false
    if (args?.planPath) {
      const resolved = resolve(String(args.planPath))
      if (resolved !== st.planPath) {
        // Replacing an existing plan invalidates its approval. Binding the first plan path keeps an
        // approval already obtained in this cycle (e.g. exit_plan_mode submitted before the path was bound).
        if (st.planPath) planApproved = false
        planChanged = true
      }
      nextPlan = resolved
    }
    let target = args?.stage
    if (!target) target = nextPlan && planExists ? detectStage(planText) : 'align'
    if (!STAGES.includes(target) || target === 'idle') return { state: st, result: { error: 'invalid stage' } }
    next.planPath = nextPlan
    next.planApproved = planApproved
    next.stage = target
    if (planChanged || target === 'align' || target === 'plan') {
      next.runs = {}
      next.finishGate = null
      next.baseRef = null
    }
    if (target === 'done') next.triggerTurn = null
    next.history.push({ at: now(), event: 'start', stage: target, planPath: nextPlan })
    return { state: next, result: { ok: true, stage: target, planPath: nextPlan, guidance: stageGuidance(target) } }
  }
  if (action === 'override') {
    // 授权只能来自用户：本回合原话逃生语，或本回合 ask_user_question 的显式覆盖选项
    // （由 tools/result 钩子记入 st.override）。不接受无用户凭据的模型自授权。
    if (!isOverrideUtterance(st.lastUserText) && !st.override) {
      return {
        state: st,
        result: {
          ok: false,
          blocked: true,
          error: 'OVERRIDE_NOT_USER_AUTHORIZED',
          reason: '「跳过 pipeline 门禁 / 本次例外 / override」只能由用户触发（原话或选择覆盖放行选项）；最近一条用户消息与选择都不含明确放行。请让用户明确说明，或按门禁补齐材料（计划/证据/验证记录）。',
          lastUserText: st.lastUserText ?? null,
        },
      }
    }
    const next = clone()
    const viaPhrase = isOverrideUtterance(st.lastUserText)
    next.override = {
      reason: String(args?.reason || 'user override'),
      userText: st.lastUserText,
      ...(viaPhrase ? {} : { via: st.override?.via || 'ask_user_question' }),
      at: now(),
    }
    next.history.push({ at: now(), event: 'override', reason: next.override.reason, userText: st.lastUserText })
    return { state: next, result: { ok: true, override: next.override } }
  }
  if (action === 'stop') {
    if (isInactiveStage(st.stage)) {
      return { state: st, result: { ok: true, stage: st.stage, note: 'pipeline 已处于未激活状态（idle/done）' } }
    }
    if (!isExitUtterance(st.lastUserText)) {
      return {
        state: st,
        result: {
          ok: false,
          blocked: true,
          error: 'STOP_NOT_USER_AUTHORIZED',
          reason: '退出流水线只能由用户原话触发（「退出流水线 / 停止 pipeline / 不用走流水线了」）；最近一条用户消息不含退出语。模型不得自行退出。',
          lastUserText: st.lastUserText ?? null,
        },
      }
    }
    const next = clone()
    next.stage = 'idle'
    next.override = null
    next.triggerTurn = null
    next.history.push({ at: now(), event: 'exit', userText: st.lastUserText })
    return { state: next, result: { ok: true, stage: 'idle', guidance: stageGuidance('idle') } }
  }
  if (action === 'advance') {
    const gate = gateForAdvance(st, planText, { alignAnswered, reviewReportExists, reviewFingerprint, finishFingerprint })
    if (!gate.ok) return { state: st, result: { ok: false, blocked: true, reason: gate.reason, stage: st.stage } }
    const move = advanceTarget(st, args?.stage)
    if (!move.ok) return { state: st, result: { ok: false, reason: move.reason, stage: st.stage } }
    const next = clone()
    const from = st.stage
    next.stage = move.target
    if (move.target === 'done') next.triggerTurn = null
    next.history.push({ at: now(), event: 'advance', from, to: next.stage })
    return { state: next, result: { ok: true, stage: next.stage, guidance: stageGuidance(next.stage) } }
  }
  return { state: st, result: { error: `unknown action: ${String(action)}` } }
}

// ---------------------------------------------------------------------------
// pre-execute tool gate (pure decision; index.js wires it to the tools waterfall)
// ---------------------------------------------------------------------------

const READONLY_TOOLS = new Set([
  'read', 'grep', 'glob', 'ls', 'find', 'read_image', 'web_fetch', 'web_search',
  'skill', 'pipeline', 'ask_user_question', 'todo_write', 'present',
  'job_list', 'job_output', 'list_agents', 'wait_agent',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
])
const PLAN_STAGE_TOOLS = new Set([...READONLY_TOOLS, 'exit_plan_mode'])
const WRITE_TOOLS = new Set(['write', 'edit', 'str_replace_editor', 'apply_patch'])

function withinDir(child, parent) {
  if (!child || !parent) return false
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Decide whether a tool call is allowed in the given state.
 * Returns null when allowed, or { code, reason } to deny.
 * `idle` (default) and `done` allow everything; align/plan restrict to read-only + plan-file writes.
 */
export function toolGateDecision(state, { tool, path, alignAnswered, planDir } = {}) {
  if (!state || !tool) return null
  if (isInactiveStage(state.stage)) return null
  if (state.override) return null
  if (state.stage === 'align') {
    const answered = Number(alignAnswered ?? state.alignAnswered ?? 0)
    if (!READONLY_TOOLS.has(tool) && answered < 1) {
      return {
        code: 'PIPELINE_ALIGN_GATE',
        reason: `[pipeline] 当前在 align 阶段：本轮尚无真实回答（ask_user_question 的非空选择/自定义输入；跳过不算）。「${tool}」是状态变更工具，已被拦截。先用 ask_user_question 一次一问、带推荐与选项，得到真实回答后再继续；只读工具仍可使用。`,
      }
    }
  }
  if (state.stage === 'align' || state.stage === 'plan') {
    if (WRITE_TOOLS.has(tool)) {
      // Allowed plan directories: the project-declared 计划落点, the bound plan's directory and
      // the minimal default (`.agents/plans` under the session cwd). Before planPath is bound the
      // declared directory is what makes a custom 计划落点 usable at all.
      const dirs = [
        planDir ? resolve(String(planDir)) : null,
        state.planPath ? dirname(state.planPath) : null,
        join(state.cwd ?? process.cwd(), '.agents', 'plans'),
      ].filter(Boolean)
      const allowedDir = withinDir(String(path ?? ''), dirs[0]) ? dirs[0] : dirs.find((dir) => withinDir(String(path ?? ''), dir))
      if (path && (allowedDir || (state.planPath && resolve(String(path)) === resolve(state.planPath)))) return null
      const shownDir = planDir ? resolve(String(planDir)) : dirs[0]
      return {
        code: 'PIPELINE_PLAN_ONLY',
        reason: `[pipeline] 当前在 ${state.stage} 阶段：只允许写计划文件（${shownDir} 下）；禁止写/改其他文件。先完成计划并通过 plan-mode 审批，再 pipeline advance 进入 execute。`,
      }
    }
    if (PLAN_STAGE_TOOLS.has(tool)) return null
    return {
      code: 'PIPELINE_PLAN_ONLY',
      reason: `[pipeline] 当前在 ${state.stage} 阶段：只允许只读工具与计划文件写入；「${tool}」被拦截。先完成计划并获批。`,
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// built-in ring helpers: plan section writes, project declaration, answers,
// commit conventions, run preconditions
// ---------------------------------------------------------------------------

const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replace (or append) a `## <heading>` section body in a markdown document. */
export function upsertSection(text, heading, body) {
  const src = String(text ?? '')
  const title = String(heading).replace(/^#+\s*/, '').trim()
  const lines = src.split(/\r?\n/)
  const re = new RegExp(`^##\\s+${escapeRe(title)}\\s*$`)
  const start = lines.findIndex((line) => re.test(line))
  const newBody = String(body ?? '').trim()
  if (start === -1) {
    const head = src.replace(/\s+$/, '')
    return `${head ? `${head}\n\n` : ''}## ${title}\n\n${newBody}\n`
  }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  const before = lines.slice(0, start + 1)
  const after = lines.slice(end)
  const out = [...before, '', ...newBody.split(/\r?\n/), '']
  if (after.length > 0) out.push(...after)
  return `${out.join('\n').replace(/\s+$/, '')}\n`
}

/** Append lines at the end of a `## <heading>` section (creating it when absent). */
export function appendToSection(text, heading, newLines) {
  const src = String(text ?? '')
  const title = String(heading).replace(/^#+\s*/, '').trim()
  const lines = src.split(/\r?\n/)
  const re = new RegExp(`^##\\s+${escapeRe(title)}\\s*$`)
  const start = lines.findIndex((line) => re.test(line))
  const add = (Array.isArray(newLines) ? newLines : [newLines]).map(String)
  if (start === -1) {
    const head = src.replace(/\s+$/, '')
    return `${head ? `${head}\n\n` : ''}## ${title}\n\n${add.join('\n')}\n`
  }
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) { end = i; break }
  }
  let insertAt = end
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1
  const out = [...lines.slice(0, insertAt), ...add, ...lines.slice(insertAt)]
  return `${out.join('\n').replace(/\s+$/, '')}\n`
}

/** Extract the first backticked (or raw) value of a bullet field from markdown. */
function bulletValue(section, label) {
  const re = new RegExp(`^\\s*-\\s*\\*\\*${escapeRe(label)}\\*\\*\\s*[：:]\\s*(.+)$`, 'm')
  const m = String(section ?? '').match(re)
  if (!m) return ''
  const raw = m[1].trim()
  const tick = raw.match(/`([^`]+)`/)
  const value = (tick ? tick[1] : raw).trim()
  // Placeholder values used when a field is intentionally left empty.
  if (/^(?:（空）|\(空\)|（无）|\(无\)|-|—|无|空|none)$/i.test(value)) return ''
  return value
}

/**
 * Parse the project's `## 工作流水线` declaration from AGENTS.md / CLAUDE.md.
 * Missing fields stay empty and fall back to the minimal defaults in index.js.
 */
export function parsePipelineDeclaration(text) {
  const sec = sectionOf(String(text ?? ''), /工作流水线/)
  return {
    found: sec !== '',
    planDir: bulletValue(sec, '计划落点'),
    reportDir: bulletValue(sec, '报告落点'),
    gateCommand: bulletValue(sec, '门禁命令'),
    reviewBaseline: bulletValue(sec, '审查基准'),
    redLines: bulletValue(sec, '红线'),
    commitDiscipline: bulletValue(sec, '提交纪律'),
    raw: sec,
  }
}

/** Extract readable text from heterogeneous tool/subagent result shapes. */
export function extractText(value, depth = 0) {
  if (depth > 6 || value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map((v) => extractText(v, depth + 1)).filter(Boolean).join('\n')
  if (typeof value !== 'object') return ''
  const parts = []
  for (const key of ['text', 'content', 'output', 'result', 'message', 'value', 'data', 'body']) {
    if (key in value) {
      const part = extractText(value[key], depth + 1)
      if (part) parts.push(part)
    }
  }
  if (parts.length > 0) return parts.join('\n')
  try { return JSON.stringify(value) } catch { return '' }
}

function normalizeAnswer(answer) {
  if (!answer || typeof answer !== 'object') return { selected: [], custom: '' }
  let selected = []
  if (Array.isArray(answer.selected)) selected = answer.selected.filter((v) => typeof v === 'string' && v.trim() !== '').map((v) => v.trim())
  else if (typeof answer.selected === 'string' && answer.selected.trim() !== '') selected = [answer.selected.trim()]
  const custom = typeof answer.custom === 'string' ? answer.custom.trim()
    : typeof answer.text === 'string' ? answer.text.trim() : ''
  return { selected, custom }
}

/**
 * Parse `ask_user_question` answers from a tool result (JSON text or an object
 * carrying `answers`). Both the legacy tool result and a pending-question reply
 * use `{ answers: [{ selected, custom }] }`.
 */
export function parseAskAnswers(value) {
  let data = value
  if (typeof value === 'string' || Array.isArray(value) || value == null) {
    data = undefined
  }
  if (!data || typeof data !== 'object' || !('answers' in data)) {
    const text = extractText(value)
    if (!text) return []
    const candidates = [text.trim()]
    const first = text.indexOf('{')
    const last = text.lastIndexOf('}')
    if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1))
    let parsed
    for (const candidate of candidates) {
      try { parsed = JSON.parse(candidate); break } catch {}
    }
    if (!parsed || typeof parsed !== 'object') return []
    data = parsed
  }
  const raw = data.answers ?? data
  if (Array.isArray(raw)) return raw.map(normalizeAnswer)
  if (raw && typeof raw === 'object') {
    if ('selected' in raw || 'custom' in raw) return [normalizeAnswer(raw)]
    const values = Object.values(raw)
    if (values.length > 0 && values.every((value) => value && typeof value === 'object')) {
      return values.map(normalizeAnswer)
    }
    return []
  }
  return []
}

/** Number of question items actually answered (non-empty selection or custom text). */
export function countAnsweredQuestions(value) {
  return parseAskAnswers(value).filter((a) => a.selected.length > 0 || a.custom !== '').length
}

const APPROVAL_RE = /批准|同意|approve|approved|按计划(?:执行|开始)|可以开始|开始执行|确认执行|proceed/i
const REJECTION_RE = /不批准|不同意|拒绝|需要修改|先别|不要执行|reject|decline/i

/** Whether a real user's ask_user_question answer approves the plan. */
export function hasApprovalAnswer(value) {
  return parseAskAnswers(value).some((a) => {
    if (a.selected.length === 0 && a.custom === '') return false
    const text = `${a.selected.join(' ')} ${a.custom}`.trim()
    if (REJECTION_RE.test(text)) return false
    return APPROVAL_RE.test(text)
  })
}

/**
 * Whether a real user's ask_user_question answer is an explicit pipeline override
 * (e.g. selecting an option「覆盖放行」). Without this, the override gate only reads
 * the last typed user text and a button answer could never authorize an override.
 */
export function hasOverrideAnswer(value) {
  return parseAskAnswers(value).some((a) => {
    if (a.selected.length === 0 && a.custom === '') return false
    const text = `${a.selected.join(' ')} ${a.custom}`.trim()
    // 「放行」alone in an option may refer to an unrelated object; require the explicit
    // override wording (override / 覆盖放行 / 放行通过 / 覆盖门禁 / 跳过…门禁).
    return isOverrideUtterance(text)
  })
}

const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B50}\u{2705}\u{274C}]/u
const COMMIT_TYPES = new Set(['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert'])

/**
 * Advisory check of a commit message against the built-in convention:
 * English Type + Chinese subject (<=50 advised, <=72 hard), no emoji, body why.
 */
export function checkCommitMessage(message) {
  const raw = String(message ?? '').trim()
  const issues = []
  const lines = raw.split(/\r?\n/)
  const subject = lines[0] ?? ''
  const m = subject.match(/^([A-Za-z]+)(?:\([^)]*\))?!?:\s+(.+)$/)
  if (!m) issues.push('subject 需为 `type(scope?): 中文描述` 形式（Type 英文）')
  else if (!COMMIT_TYPES.has(m[1].toLowerCase())) issues.push(`Type 建议使用 Conventional Commits（当前 ${m[1]}）`)
  if (m && !/[\u4e00-\u9fff]/.test(m[2])) issues.push('subject 描述需为中文')
  if (subject.length > 72) issues.push(`subject 超过 72 字符硬上限（${subject.length}）`)
  else if (subject.length > 50) issues.push(`subject 超过建议的 50 字符（${subject.length}）`)
  if (EMOJI_RE.test(raw)) issues.push('提交信息禁 emoji')
  if (lines.slice(1).join('\n').trim() === '') issues.push('缺少 body（应写 why：为什么改）')
  return { ok: issues.length === 0, issues, subject, subjectLength: subject.length }
}

/**
 * Parse `git status --porcelain` (v1) into file paths.
 * The first two columns are the XY status and the third is a space; leading
 * spaces are significant (` M README.md`), so callers must not trim the input
 * before splitting.
 */
export function parsePorcelainPaths(output) {
  const files = []
  for (const line of String(output ?? '').split(/\r?\n/)) {
    if (line.trim() === '') continue
    const raw = line.slice(3).trim()
    if (!raw) continue
    const parts = raw.split(' -> ')
    files.push(parts[parts.length - 1].replace(/^"|"$/g, ''))
  }
  return files
}

/** Preconditions for `pipeline action="run"` (retry the current ring's work). */
export function runPrecheck(state, { planPath, planExists = true } = {}) {
  const ring = state?.stage
  if (!state || !['simplify', 'review', 'finish'].includes(ring)) {
    return { ok: false, reason: `当前阶段 ${ring ?? '未知'} 没有可自动运行的子代理/门禁；run 仅用于 simplify / review / finish` }
  }
  const selected = planPath || state.planPath
  if (!selected) return { ok: false, reason: '未绑定计划文件（planPath）：先用 pipeline action="start" planPath="<绝对路径>" 绑定' }
  if (!planExists) return { ok: false, reason: `计划文件不存在：${selected}` }
  return { ok: true, ring, planPath: selected }
}

/**
 * Validate a built-in child subagent's final report before accepting it.
 * Guards against a reminder/steer acknowledgement (e.g. brain-capture) replacing the real
 * report: such a text contains no role heading/conclusion. Review reports must start with
 * their role heading and contain a `结论:` line.
 */
export function validateSubagentReport(role, text) {
  const s = String(text ?? '').trim()
  if (!s) return { ok: false, reason: '子代理返回空报告' }
  if (role === 'standards' || role === 'spec') {
    const standardsHeading = /##\s*Standards\s*审查/i
    const specHeading = /##\s*Spec\s*审查/i
    const ownHeading = role === 'standards' ? standardsHeading : specHeading
    const otherHeading = role === 'standards' ? specHeading : standardsHeading
    const label = role === 'standards' ? '## Standards 审查' : '## Spec 审查'
    const polluted = /忽略本条提示|本条提示可忽略|brain center intake|brain inbox add/i.test(s)
    const hasOwnHeading = ownHeading.test(s)
    const hasConclusion = /结论\s*[:：]/.test(s)
    if (!hasOwnHeading && otherHeading.test(s)) {
      return { ok: false, reason: `子代理返回了另一轴的报告（应为 ${label}），无法按 ${role} 轴采用` }
    }
    if (!hasOwnHeading) {
      // 放宽：缺角色标题但带本轴标识 + 「结论:」行且内容非空，仍视为有效审查报告；
      // 提醒确认文本/无关文本通常两者都没有，继续拒绝。
      const axisToken = role === 'standards' ? /\bStandards\b/i : /\bSpec\b/i
      if (hasConclusion && axisToken.test(s) && s.length >= 20) return { ok: true }
      return {
        ok: false,
        reason: polluted
          ? '子代理输出是无审查结论的提醒确认文本（可能被 brain-capture/steer 提醒污染），报告不可用；请重试'
          : `子代理输出缺少角色报告标题（${label}）与「结论:」行，无法确认是有效审查报告`,
      }
    }
    // 有角色标题：允许缺「结论:」行（常见格式遗漏），但必须有实质内容，不能只有标题。
    const body = s.replace(ownHeading, '').replace(/^#*\s*$/gm, '').trim()
    if (!hasConclusion && body.length < 10) {
      return { ok: false, reason: '审查报告只有标题，没有「结论:」行或实质内容，无法确认是有效审查报告' }
    }
    return { ok: true }
  }
  if (role === 'simplify') {
    if (/忽略本条提示|本条提示可忽略/.test(s) && !/简化/.test(s)) {
      return { ok: false, reason: '子代理输出是提醒确认文本，不是简化报告' }
    }
    return { ok: true }
  }
  return { ok: true }
}

/** Whether another review attempt is allowed by the configured cap (default 3). */
export function reviewAttemptAllowed(attempt, maxAttempts = 3) {
  const max = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Math.floor(Number(maxAttempts)) : 3
  return Number(attempt) <= max
}

/**
 * Decide the attempt for the next review run.
 * - The worktree fingerprint changed since the last recorded review → a new review cycle starts
 *   (attempt resets to 1): the review-maxAttempts cap bounds retries of the SAME tree state,
 *   never the retry needed after the agent fixed findings (that used to deadlock: run was
 *   capped while advance required a fresh fingerprint).
 * - Otherwise retries share the cycle and stay bounded by reviewMaxAttempts.
 */
export function nextReviewAttempt(previous = {}, { maxAttempts = 3, currentFingerprint = null } = {}) {
  const max = Number.isFinite(Number(maxAttempts)) && Number(maxAttempts) > 0 ? Math.floor(Number(maxAttempts)) : 3
  const prevAttempt = Number.isFinite(Number(previous?.attempt)) && Number(previous.attempt) > 0 ? Math.floor(Number(previous.attempt)) : 0
  const prevCycle = Number.isFinite(Number(previous?.cycle)) && Number(previous.cycle) > 0 ? Math.floor(Number(previous.cycle)) : 1
  const prevFingerprint = typeof previous?.fingerprint === 'string' && previous.fingerprint !== '' ? previous.fingerprint : null
  const nextFingerprint = typeof currentFingerprint === 'string' && currentFingerprint !== '' ? currentFingerprint : null
  const changed = Boolean(prevFingerprint && nextFingerprint && prevFingerprint !== nextFingerprint)
  if (changed) return { allowed: true, attempt: 1, cycle: prevCycle + 1, newCycle: true, maxAttempts: max }
  const attempt = prevAttempt + 1
  if (!reviewAttemptAllowed(attempt, max)) {
    return { allowed: false, attempt: prevAttempt, cycle: prevCycle, newCycle: false, maxAttempts: max }
  }
  return { allowed: true, attempt, cycle: prevCycle, newCycle: false, maxAttempts: max }
}

/** Whether an in-flight ring guard entry is older than the configured timeout budget. */
export function isActiveRunStale(entry, nowMs = Date.now(), maxAgeMs = 0) {
  if (!entry || typeof entry !== 'object') return true
  const at = Number(entry.at)
  if (!Number.isFinite(at)) return true
  return maxAgeMs > 0 ? (nowMs - at) > maxAgeMs : false
}
