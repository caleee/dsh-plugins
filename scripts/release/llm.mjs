/**
 * LLM-assisted release plan (agent/LLM-driven changelog + bump suggestion).
 * Uses an OpenAI-compatible /chat/completions endpoint:
 *   - env RELEASE_LLM_API_BASE / RELEASE_LLM_API_KEY / RELEASE_LLM_MODEL (names from release.config.json)
 *   - local default: magpie gateway (http://127.0.0.1:3425/v1)
 * Never throws: callers fall back to the deterministic plan on { ok: false }.
 */
import { formatChangelogParts } from './lib.mjs'

function stripFence(text) {
  const s = String(text ?? '').trim()
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(s)
  return fence ? fence[1].trim() : s
}

function extractJson(text) {
  const cleaned = stripFence(text)
  try { return JSON.parse(cleaned) } catch {}
  const first = cleaned.indexOf('{')
  const last = cleaned.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)) } catch {}
  }
  return null
}

function normalizeList(value, maxItems = 20, maxLength = 500) {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => String(item ?? '').replace(/\r?\n+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, maxItems)
    .map((item) => (item.length > maxLength ? `${item.slice(0, maxLength)}…` : item))
}

export function resolveLlmConfig(config, env = process.env) {
  const llm = config.llm || {}
  const apiBase = String(env[llm.apiBaseEnv || 'RELEASE_LLM_API_BASE'] || llm.defaultApiBase || '').replace(/\/+$/, '')
  const apiKey = String(env[llm.apiKeyEnv || 'RELEASE_LLM_API_KEY'] || '')
  const model = String(env[llm.modelEnv || 'RELEASE_LLM_MODEL'] || llm.defaultModel || '')
  return {
    apiBase,
    apiKey,
    model,
    timeoutMs: Number(llm.timeoutMs) > 0 ? Number(llm.timeoutMs) : 60000,
    maxTokens: Number(llm.maxTokens) > 0 ? Number(llm.maxTokens) : 1800,
  }
}

/**
 * Ask the LLM for a bump recommendation + changelog groups based on commits since the last tag.
 * @returns {Promise<{ok:true, bump:'patch'|'minor'|'major', body:string, rationale:string, model:string} | {ok:false, error:string, model?:string}>}
 */
export async function generatePlanWithLlm({
  config, plugin, currentVersion, lastTag, commits, diffStat, changedFiles = [], env = process.env, fetchImpl = fetch,
}) {
  const llm = resolveLlmConfig(config, env)
  if (!llm.apiBase || !llm.model) return { ok: false, error: '未配置 LLM 端点/模型（RELEASE_LLM_API_BASE / RELEASE_LLM_MODEL）' }
  const commitLines = commits.length > 0
    ? commits.map((c, i) => `${i + 1}. [${c.type || 'other'}${c.scope ? `(${c.scope})` : ''}${c.breaking ? '!BREAKING' : ''}] ${c.sha.slice(0, 10)} ${c.subject}${c.body ? `\n   body: ${c.body.replace(/\s+/g, ' ').slice(0, 240)}` : ''}`).join('\n')
    : '（无提交，仅文档/元数据更新）'
  const system = [
    '你是资深发布工程师，负责为一个 DeepSeek Harness 插件生成发布计划。',
    '只返回一个 JSON 对象，不要 Markdown 代码围栏或解释。',
    'JSON 结构：{"bump":"patch|minor|major","rationale":"一句话理由","changelog":{"added":["..."],"changed":["..."],"fixed":["..."]}}',
    '规则：',
    '- 只依据给出的 commit 与 diff 统计写变更条目；不得编造未出现的功能/修复。',
    '- bump 依据“插件包的实际变更”而非仓库级提交类型：若改动文件全部是文档/元数据（README、CHANGELOG、docs/、locale/、icon、LICENSE 等），一律 patch（即使提交类型是 feat）；有真实行为/协议/skill/API 变更时：0.x 的 BREAKING 或 feat → minor；1.x+ 的 BREAKING → major、feat → minor；其余 → patch。',
    '- changelog 条目用中文、简洁、面向用户（每条一句，保留必要的技术名词/文件名）；只写用户/维护者可见的变更，不写仓库内部工具噪音（除非它确实影响插件包）；无对应类别的数组留空。',
    '- 每条不超过 100 字；最多 8 条/类别。',
  ].join('\n')
  const user = [
    `插件：${plugin.name}`,
    `当前版本：${currentVersion}`,
    `上一个 tag：${lastTag ?? '（无，首次发布）'}`,
    `自上个 tag 以来的提交（只列触及插件目录 ${plugin.dir} 的提交）：`,
    commitLines,
    '',
    `自上个 tag 以来插件目录 ${plugin.dir} 变更的文件：`,
    changedFiles.length > 0 ? changedFiles.map((f) => `- ${f}`).join('\n') : '（无）',
    '',
    '插件目录 diff 统计：',
    diffStat || '（无）',
  ].join('\n')

  let response
  try {
    response = await fetchImpl(`${llm.apiBase}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(llm.apiKey ? { authorization: `Bearer ${llm.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: llm.model,
        temperature: 0.2,
        max_tokens: llm.maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
      signal: AbortSignal.timeout(llm.timeoutMs),
    })
  } catch (error) {
    return { ok: false, error: `LLM 请求失败：${String(error?.message || error)}`, model: llm.model }
  }
  if (!response.ok) {
    let detail = ''
    try { detail = (await response.text()).slice(0, 300) } catch {}
    return { ok: false, error: `LLM 返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`, model: llm.model }
  }
  let payload
  try { payload = await response.json() } catch (error) {
    return { ok: false, error: `LLM 响应不是 JSON：${String(error?.message || error)}`, model: llm.model }
  }
  const content = payload?.choices?.[0]?.message?.content
  const parsed = extractJson(Array.isArray(content) ? content.map((b) => b?.text || '').join('\n') : content)
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'LLM 未返回可解析的 JSON 发布计划', model: llm.model }
  }
  const bump = ['patch', 'minor', 'major'].includes(parsed.bump) ? parsed.bump : null
  const groups = parsed.changelog && typeof parsed.changelog === 'object' ? parsed.changelog : {}
  const parts = {
    added: normalizeList(groups.added),
    changed: normalizeList(groups.changed),
    fixed: normalizeList(groups.fixed),
  }
  if (parts.added.length + parts.changed.length + parts.fixed.length === 0) {
    return { ok: false, error: 'LLM 返回的 changelog 为空', model: llm.model }
  }
  let body
  try { body = formatChangelogParts(parts) } catch (error) {
    return { ok: false, error: String(error?.message || error), model: llm.model }
  }
  return {
    ok: true,
    bump: bump ?? undefined,
    body,
    rationale: typeof parsed.rationale === 'string' ? parsed.rationale.slice(0, 500) : '',
    model: llm.model,
  }
}
