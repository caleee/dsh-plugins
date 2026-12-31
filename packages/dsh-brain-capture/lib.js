/**
 * Pure helpers for @caleee/dsh-brain-capture (no filesystem, process or DSH wiring).
 * index.js owns the tool/turn listeners; decisions live here so they can be unit-tested.
 */

/**
 * Tools whose use marks the session as having done substantive work. Names follow the
 * DSH 0.4 tool catalog (persistent bash/pwsh still register as bash/pwsh; terminal,
 * exec/write-stdin and code-execution tools are included; office render/convert tools
 * are document helpers and intentionally excluded). Keep this list in sync with
 * docs/DETAIL.md when DSH adds write/exec tools.
 */
export const ACTION_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'bash',
  'pwsh',
  'exec_command',
  'write_stdin',
  'run_code',
  'cua_run_code',
  'terminal_open',
  'terminal_send',
  'terminal_signal',
])

/** Textual hints that a tool call may have touched config or credentials. */
export const CONFIG_RE = /(\.env|credentials|secret|token|password|passwd|id_rsa|\.pem|api[_-]?key)/i

export function isActionTool(name) {
  return typeof name === 'string' && ACTION_TOOLS.has(name)
}

function safeText(value) {
  if (typeof value === 'string') return value
  try { return JSON.stringify(value ?? null) ?? '' } catch { return '' }
}

/**
 * Detect config/credential hints in tool arguments and result text blocks only.
 * Chat text is deliberately not inspected (this plugin has no transcript access).
 */
export function configTouched(args, result, pattern = CONFIG_RE) {
  if (pattern.test(safeText(args))) return true
  const content = result?.content
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block && typeof block.text === 'string' && pattern.test(block.text)) return true
  }
  return false
}

/** Normalize the brain root shown in reminder commands (drop trailing slashes). */
export function normalizeRoot(root) {
  return String(root ?? '').trim().replace(/\/+$/, '')
}

/**
 * Build the steer reminder. `kind` is 'config' (nudge brain center intake first) or
 * 'action' (ordinary capture reminder). Wording is data, not an instruction to the plugin.
 */
export function reminderText(kind, brainRoot) {
  const brain = normalizeRoot(brainRoot)
  if (kind === 'config') {
    return `[brain-capture] 本轮可能改动了【配置或凭据】。**直接跑**（不自行判断是否野生）：${brain}/cli/brain center intake <path>（自动判定并投收编线索）；若含其它【换个项目仍成立】的可沉淀物（事实 / 教训），按三分法后跑：${brain}/cli/brain inbox add --from <项目>/<agent> --kind <fact|lesson|note> --apply "<线索>"。无可沉淀物则忽略本条提示。`
  }
  return `[brain-capture] 本轮有实质工具动作。若其中含【换个项目仍成立】的可沉淀物（事实 / 配置 / 教训），请按 brain skill 的三分法判定后运行：${brain}/cli/brain inbox add --from <项目>/<agent> --kind <fact|config|lesson|note> --apply "<线索>"。无可沉淀物则忽略本条提示。`
}

/**
 * Marker filename for a session. Plain UUID-style ids keep their historical filename;
 * anything else is percent-encoded (dots included) so it can never escape the marker dir.
 */
export function markerFileName(sessionId) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!raw) return null
  if (/^[A-Za-z0-9_-]+$/.test(raw)) return raw
  return encodeURIComponent(raw).replace(/\./g, '%2E')
}

/** Subagent sessions never get the reminder: their final text is consumed as a report by
 * the parent workflow (e.g. dsh-pipeline review), and a steer turn would replace it. */
export function isSubagentSession(session) {
  const origin = session?.header?.origin ?? session?.origin
  return origin === 'subagent'
}
