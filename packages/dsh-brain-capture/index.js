/**
 * @caleee/dsh-brain-capture — native DSH replacement for the Claude Code brain-capture
 * Stop hook (self-use plugin; not listed in the plugin market).
 *
 * Semantics:
 *   1. `tools/result` records whether the session used a write/exec tool (`acted`) and
 *      whether any tool argument/result text hinted at config or credentials (`sensitive`).
 *   2. `agent/turn-stopping` injects one reminder through `agent.steer(...)` when the
 *      session acted and has not been reminded yet. The reminder tells the agent to decide
 *      by brain's three-way rule whether to file an inbox lead (and to run
 *      `brain center intake` first when config/credentials may have changed).
 *   3. Throttling: once per session. The marker lives at
 *      `$XDG_CACHE_HOME/brain-capture/<session-id>` (same directory convention as the
 *      Claude Code hook); old markers (>7 days) are swept once per process before writing.
 *   4. Failures are logged as warnings and never break the conversation.
 *
 * The plugin only reminds; it never writes inbox or runs the brain CLI itself.
 */
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { configTouched, isActionTool, isSubagentSession, markerFileName, reminderText } from './lib.js'

export const name = 'dsh-brain-capture'

const MARK_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function resolveOptions(config) {
  const input = config && typeof config === 'object' ? config : {}
  const brainRoot = typeof input.brainRoot === 'string' && input.brainRoot.trim()
    ? input.brainRoot
    : (process.env.BRAIN_ROOT || join(homedir(), 'Documents/repository/brain'))
  const cacheDir = typeof input.cacheDir === 'string' && input.cacheDir.trim()
    ? input.cacheDir
    : (process.env.XDG_CACHE_HOME || join(homedir(), '.cache'))
  const maxAgeMs = typeof input.maxAgeMs === 'number' && Number.isFinite(input.maxAgeMs) && input.maxAgeMs >= 0
    ? input.maxAgeMs
    : MARK_MAX_AGE_MS
  return { brainRoot, markDir: join(cacheDir, 'brain-capture'), maxAgeMs }
}

export function apply(ctx, config = {}) {
  const { brainRoot, markDir, maxAgeMs } = resolveOptions(config)
  /** @type {WeakMap<object, { acted: boolean, sensitive: boolean, reminded: boolean }>} */
  const state = new WeakMap()
  let swept = false

  const warn = (message) => {
    try { ctx?.logger?.warn?.(`brain-capture: ${message}`) } catch {}
  }

  const stateFor = (session) => {
    let current = state.get(session)
    if (!current) {
      current = { acted: false, sensitive: false, reminded: false }
      state.set(session, current)
    }
    return current
  }

  const sweepOldMarkers = () => {
    if (swept) return
    swept = true
    try {
      const cutoff = Date.now() - maxAgeMs
      for (const name of readdirSync(markDir)) {
        try {
          const path = join(markDir, name)
          if (statSync(path).mtimeMs < cutoff) unlinkSync(path)
        } catch {}
      }
    } catch {}
  }

  ctx.on('tools/result', (exec, result) => {
    try {
      const session = exec?.agent?.session
      if (!session || isSubagentSession(session)) return
      const current = stateFor(session)
      if (isActionTool(exec?.name)) current.acted = true
      if (!current.sensitive && configTouched(exec?.arguments, result)) current.sensitive = true
    } catch (err) {
      warn(`tools/result failed: ${String(err)}`)
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent } = {}) => {
    try {
      const session = agent?.session
      if (!session || isSubagentSession(session)) return
      const current = stateFor(session)
      if (!current.acted || current.reminded) return
      const filename = markerFileName(session.id)
      if (!filename) {
        warn('session id missing; skip reminder')
        return
      }
      const marker = join(markDir, filename)
      let claimed = false
      sweepOldMarkers()
      try {
        mkdirSync(markDir, { recursive: true })
        writeFileSync(marker, '', { flag: 'wx' })
        claimed = true
      } catch (err) {
        if (err?.code === 'EEXIST') {
          current.reminded = true
          return
        }
        warn(`marker write failed: ${String(err)}`)
      }
      try {
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: reminderText(current.sensitive ? 'config' : 'action', brainRoot) }],
          source: { kind: 'brain-capture' },
        }))
        current.reminded = true
      } catch (err) {
        if (claimed) {
          try { unlinkSync(marker) } catch {}
        }
        warn(`steer failed: ${String(err)}`)
      }
    } catch (err) {
      warn(`turn-stopping failed: ${String(err)}`)
    }
  })
}
