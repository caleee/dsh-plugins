/**
 * Browser-side settings for @caleee/dsh-knowledge.
 *
 * Uses only the documented UI plugin surface (dsh.client + slots + locale + configForms +
 * workspaces + uiWorkspace). The settings form edits the host plugin's volatile config:
 *   enabledProjects  — per-project enable switch (directory containment on the host)
 *   embeddingBaseUrl / embeddingApiKey / embeddingModel / embeddingDimensions — profile-global
 *
 * Read-only knowledge browser: talks to the Host's KnowledgeBrowserService through the
 * public Typert remote protocol (ctx.remote.$mount → remote:knowledgeBrowser). The host
 * opens SQLite read-only for project overview/list/search/detail; this panel never writes
 * facts, vectors or audit rows. All fact writes stay with the agent knowledge_* tools / CLI.
 */
window.__ModuleLoader__.load({
  id: '@caleee/dsh-knowledge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const ID = '@caleee/dsh-knowledge'
    const ROW_ID = 'dsh-knowledge'
    const NS = 'knowledge'

    const dictionaries = {
      en: {
        title: 'knowledge — agent-native project knowledge base',
        note: 'Enable projects that may expose the knowledge_* tools and the turn-ending capture reminder. Storage is SQLite under the project .agents/knowledge/ directory. Embedding settings are profile-global: the key stays in your profile and never enters project databases; changing the model or dimensions requires a rebuild. Everything is off by default; the knowledge skill is always discoverable.',
        projects: 'Enabled projects (quick toggle workspace paths)',
        configured: 'Configured project directories',
        configuredEmpty: 'No projects enabled; knowledge tools are off everywhere.',
        workspaces: 'Workspaces',
        add: 'Add project directory…',
        addWorkspace: 'Enable',
        enabled: 'Enabled',
        remove: 'Remove',
        empty: 'No workspaces yet.',
        loading: 'Loading configuration…',
        unavailable: 'Configuration is unavailable.',
        readonly: 'This configuration is read-only (managed by a higher-level configuration).',
        saving: 'Saving…',
        saved: 'Saved',
        saveFailed: 'Save failed. Please retry.',
        already: 'That directory is already covered by an enabled entry.',
        pickFailed: 'Could not open the directory picker. Please retry.',
        embeddingTitle: 'Embedding (profile-global)',
        embeddingNote: 'OpenAI-compatible POST {baseURL}/embeddings. Leave empty to use FTS5 only. The API key stays in your profile and is never sent to this browser. Test Connection runs on the DSH Host and uses the saved key when the field is blank.',
        baseUrl: 'Base URL (e.g. http://127.0.0.1:11434/v1)',
        apiKey: 'API key (optional)',
        apiKeyConfigured: 'API key configured (stored in your profile).',
        apiKeyNotConfigured: 'No API key configured.',
        apiKeyKeepHint: 'Leave blank to keep the current key',
        clearKey: 'Clear saved key',
        model: 'Embedding model id',
        dimensions: 'Dimensions (optional; empty = detect from first response)',
        saveEmbedding: 'Save embedding settings',
        testConnection: 'Test connection',
        testing: 'Testing…',
        testOk: 'Connection OK',
        testFailed: 'Connection failed',
        testNeed: 'Enter base URL and model first.',
        browserTitle: 'Knowledge browser (read-only)',
        browserNote: 'Reads the selected enabled project directly. Search/list use FTS5; nothing is written from this panel.',
        browserProject: 'Project',
        browserNoProjects: 'Enable a project above to browse its knowledge.',
        browserSearchPlaceholder: 'Search facts (empty = latest)',
        browserSearch: 'Search',
        browserHistoryToggle: 'Include superseded/retracted history',
        browserLoading: 'Loading…',
        browserNotInitialized: 'No knowledge database in this project yet. Run knowledge init first.',
        browserUnavailable: 'The read-only browser remote is unavailable in this DSH host.',
        browserEmpty: 'No facts matched this query.',
        browserResults: 'Facts',
        browserDetail: 'Fact detail',
        browserSelectHint: 'Select a fact to see sources, relations, and version history.',
        browserSources: 'Sources',
        browserRelations: 'Relations',
        browserHistory: 'Version history',
        browserAudit: 'Audit',
        browserPin: 'Pinned embedding',
        browserLastIndexed: 'Last indexed',
        browserNotPinned: 'No embedding pinned in this database (FTS5 only until first embedding run).',
        browserMatch: 'matches current settings',
        browserMismatch: 'differs from current settings — run knowledge_reindex rebuild',
        browserDetailFailed: 'Could not load fact detail.',
        browserCliHint: 'CLI: knowledge status --json · knowledge search "query" --json · knowledge get <id>',
        disabledHint: 'Enable a project above before the knowledge_* tools become available to the agent. Writes happen only via the knowledge_* tools / CLI, never from this settings page.',
      },
      zh: {
        title: 'knowledge — agent 原生项目知识库',
        note: '勾选允许暴露 knowledge_* 工具与会话末捕获提醒的项目。数据存于项目 .agents/knowledge/ 下的 SQLite。embedding 是 profile 级全局配置：key 只保存在你的 profile，不进入项目库；更换模型或维度需要重建。默认全部关闭；knowledge skill 始终可发现。',
        projects: '启用的项目（工作区路径快捷开关）',
        configured: '已配置的项目目录',
        configuredEmpty: '尚未启用任何项目，所有项目都不会暴露知识库工具。',
        workspaces: '工作区',
        add: '添加项目目录…',
        addWorkspace: '启用',
        enabled: '已启用',
        remove: '移除',
        empty: '还没有任何工作区。',
        loading: '正在读取配置…',
        unavailable: '暂时无法读取配置。',
        readonly: '当前配置只读（由上层配置托管）。',
        saving: '保存中…',
        saved: '已保存',
        saveFailed: '保存失败，请重试。',
        already: '该目录已被已启用的条目覆盖。',
        pickFailed: '无法打开目录选择器，请重试。',
        embeddingTitle: 'Embedding（profile 级全局配置）',
        embeddingNote: 'OpenAI 兼容 POST {baseURL}/embeddings；留空则只用 FTS5。API key 只保存在 profile，不会下发到浏览器。点“测试连接”由 DSH Host 执行，留空时使用已保存的 key。',
        baseUrl: 'Base URL（如 http://127.0.0.1:11434/v1）',
        apiKey: 'API key（可选）',
        apiKeyConfigured: 'API key 已配置（保存在 profile 中）',
        apiKeyNotConfigured: '尚未配置 API key',
        apiKeyKeepHint: '留空表示保留当前 key',
        clearKey: '清除已保存的 key',
        model: 'Embedding 模型 id',
        dimensions: '维度（可选；留空=按首次响应探测）',
        saveEmbedding: '保存 embedding 设置',
        testConnection: '测试连接',
        testing: '测试中…',
        testOk: '连接正常',
        testFailed: '连接失败',
        testNeed: '请先填写 Base URL 与模型。',
        browserTitle: '知识浏览器（只读）',
        browserNote: '直接读取所选已启用项目的知识库；列表/搜索使用 FTS5；本面板不写入任何内容。',
        browserProject: '项目',
        browserNoProjects: '先在上方启用项目，才能浏览它的知识库。',
        browserSearchPlaceholder: '搜索事实（留空=最新）',
        browserSearch: '搜索',
        browserHistoryToggle: '包含被取代/已撤回的历史',
        browserLoading: '加载中…',
        browserNotInitialized: '该项目尚未初始化知识库，请先执行 knowledge init。',
        browserUnavailable: '当前 DSH 宿主未提供只读浏览器远程服务。',
        browserEmpty: '没有匹配的事实。',
        browserResults: '事实',
        browserDetail: '事实详情',
        browserSelectHint: '选择一条事实查看来源、关系与版本历史。',
        browserSources: '来源',
        browserRelations: '关系',
        browserHistory: '版本历史',
        browserAudit: '审计',
        browserPin: '已 pin 的 embedding',
        browserLastIndexed: '上次索引',
        browserNotPinned: '当前库尚未 pin 任何 embedding（首次执行 embedding 前只用 FTS5）。',
        browserMatch: '与当前配置匹配',
        browserMismatch: '与当前配置不一致——请执行 knowledge_reindex rebuild',
        browserDetailFailed: '读取事实详情失败。',
        browserCliHint: 'CLI：knowledge status --json · knowledge search "关键词" --json · knowledge get <id>',
        disabledHint: '先在上方启用项目，agent 才会获得 knowledge_* 工具。事实只由 knowledge_* 工具 / CLI 写入，本设置页不会写入。',
      },
    }

    const styles = {
      box: {
        display: 'flex', flexDirection: 'column', gap: '14px', padding: '16px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))',
        borderRadius: '12px', background: 'var(--dsw-alias-bg-l1, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
      },
      title: { fontSize: '14px', fontWeight: 600, lineHeight: '20px' },
      note: { fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))', margin: '4px 0 0' },
      section: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))', margin: '4px 0 0' },
      group: { display: 'flex', flexDirection: 'column', gap: '6px' },
      list: { display: 'flex', flexDirection: 'column', gap: '2px' },
      row: { display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '6px 4px', borderRadius: '8px' },
      rowText: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, flex: '1 1 auto' },
      rowTitle: { fontSize: '13px', lineHeight: '20px', fontWeight: 500 },
      rowPath: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))', wordBreak: 'break-all' },
      footer: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' },
      button: {
        font: 'inherit', fontSize: '13px', lineHeight: '20px', padding: '5px 12px', borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
        background: 'var(--dsw-alias-bg-l2, transparent)', color: 'inherit', cursor: 'pointer',
      },
      remove: {
        font: 'inherit', fontSize: '12px', lineHeight: '18px', padding: '2px 8px', borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
        background: 'transparent', color: 'inherit', cursor: 'pointer', flex: '0 0 auto',
      },
      input: {
        font: 'inherit', fontSize: '13px', lineHeight: '20px', padding: '5px 8px', borderRadius: '8px', width: '100%', boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))',
        background: 'var(--dsw-alias-bg-l2, transparent)', color: 'inherit',
      },
      field: { display: 'flex', flexDirection: 'column', gap: '3px' },
      label: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))' },
      message: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))', wordBreak: 'break-word' },
      warn: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-warning, #b7791f)', wordBreak: 'break-word' },
      bad: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-error, #c53030)', wordBreak: 'break-word' },
      disabled: { opacity: 0.55, cursor: 'default' },
      code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', lineHeight: '18px' },
      listRow: { display: 'flex', flexDirection: 'column', gap: '2px', padding: '6px 8px', borderRadius: '8px', border: '1px solid transparent', cursor: 'pointer' },
      detailBox: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px', borderRadius: '8px', background: 'var(--dsw-alias-bg-l2, rgba(128, 128, 128, 0.08))' },
      pre: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', lineHeight: '18px' },
    }

    /** Trim, drop trailing separators (keeping filesystem roots intact). */
    function normalizeEntry(value) {
      if (typeof value !== 'string') return ''
      const trimmed = value.trim()
      if (!trimmed) return ''
      const stripped = trimmed.replace(/[\\/]+$/, '')
      return stripped || trimmed
    }

    function normalizeList(raw) {
      const list = Array.isArray(raw) ? raw : []
      const out = []
      for (const item of list) {
        const p = normalizeEntry(typeof item === 'string' ? item : '')
        if (p && !out.includes(p)) out.push(p)
      }
      return out
    }

    // Host semantics: an enabled parent directory covers its subdirectories. The UI mirrors
    // this so a checked workspace really is covered by a configured entry.
    function isWithin(base, target) {
      if (!base || !target) return false
      if (base === target) return true
      const sep = base.includes('\\') ? '\\' : '/'
      return target.startsWith(base.endsWith(sep) ? base : base + sep)
    }

    function hasCoveringEntry(list, path) {
      const p = normalizeEntry(path)
      return !!p && list.some((entry) => isWithin(normalizeEntry(entry), p))
    }

    function withProjectAdded(list, path) {
      const p = normalizeEntry(path)
      if (!p || hasCoveringEntry(list, p)) return list
      return [...list, p]
    }

    function withProjectRemoved(list, path) {
      const p = normalizeEntry(path)
      if (!p) return list
      // Only remove an exact configured entry. Unchecking a child workspace that is
      // covered by a parent entry must never remove the parent entry.
      if (list.some((entry) => normalizeEntry(entry) === p)) {
        return list.filter((entry) => normalizeEntry(entry) !== p)
      }
      return list
    }

    function testMessageText(message, t) {
      if (message.startsWith('testOk')) return `${t('testOk')}${message.slice(6)}`
      if (message.startsWith('testFailed')) return `${t('testFailed')}${message.slice(10)}`
      if (message === 'testNeed' || message === 'testing') return t(message)
      return message
    }

    const REMOTE_NAMESPACE = 'knowledgeBrowser'
    const REMOTE_SERVICE = `remote:${REMOTE_NAMESPACE}`
    // The Client Remote refuses non-strict input codecs. Validate the single
    // named request as a JSON object here; the Host Gateway repeats its own
    // JSON-safety check before dispatch.
    const REQUEST_CODEC = {
      mode: 'strict',
      typeSymbol: '@caleee/dsh-knowledge/KnowledgeBrowseRequest',
      create() {
        return {
          parse(value) {
            const seen = new Set()
            const check = (node, depth) => {
              if (depth > 32) throw new TypeError('knowledgeBrowse request is too deeply nested')
              if (node === null || typeof node === 'boolean' || typeof node === 'string') return
              if (typeof node === 'number') {
                if (!Number.isFinite(node)) throw new TypeError('knowledgeBrowse request contains a non-finite number')
                return
              }
              if (typeof node !== 'object') throw new TypeError('knowledgeBrowse request is not JSON-safe')
              if (seen.has(node)) throw new TypeError('knowledgeBrowse request contains a cycle')
              seen.add(node)
              if (Array.isArray(node)) {
                for (const item of node) check(item, depth + 1)
              } else {
                const proto = Object.getPrototypeOf(node)
                if (proto !== Object.prototype && proto !== null) throw new TypeError('knowledgeBrowse request must be a plain object')
                for (const entry of Object.values(node)) check(entry, depth + 1)
              }
              seen.delete(node)
            }
            check(value, 0)
            if (value === null || typeof value !== 'object' || Array.isArray(value)) {
              throw new TypeError('knowledgeBrowse request must be an object')
            }
            return value
          },
        }
      },
    }

    function descriptorsFor() {
      return ['overview', 'browse', 'detail', 'state', 'testEmbedding'].map((method) => ({
        id: `${ID}#${REMOTE_NAMESPACE}/${method}`,
        service: REMOTE_NAMESPACE,
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: [{ name: 'request', wire: 'request', source: 'json', codec: REQUEST_CODEC }],
        result: { mode: 'src-json' },
      }))
    }

    function callRemote(ctx, method, request) {
      return new Promise((resolve) => {
        const ns = typeof ctx.get === 'function' ? ctx.get(REMOTE_SERVICE) : undefined
        if (!ns || typeof ns[method] !== 'function') {
          resolve({ ok: false, code: 'knowledge/remote-unavailable', error: 'knowledgeBrowser remote is not mounted' })
          return
        }
        Promise.resolve()
          .then(() => ns[method](request))
          .then((res) => {
            if (res && typeof res === 'object' && 'ok' in res) {
              if (res.ok) resolve(res.value && typeof res.value === 'object' ? res.value : { ok: true, value: res.value })
              else resolve({ ok: false, code: res.error?.code ?? 'knowledge/remote-failed', error: res.error?.message ?? 'remote call failed' })
              return
            }
            resolve(res)
          })
          .catch((err) => resolve({ ok: false, code: 'knowledge/remote-failed', error: String((err && err.message) || err) }))
      })
    }

    function Settings({ view, useSettings, useWorkspaces, pick, save, clearKey, readState, testEmbedding, browse, readDetail, t }) {
      const snapshot = useSettings((value) => value)
      const workspaces = useWorkspaces((value) => value)
      const [busy, setBusy] = useState(false)
      const [picking, setPicking] = useState(false)
      const [message, setMessage] = useState('')
      const [testMessage, setTestMessage] = useState('')
      const [testing, setTesting] = useState(false)
      const [baseUrl, setBaseUrl] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [apiKeyConfigured, setApiKeyConfigured] = useState(false)
      const [model, setModel] = useState('')
      const [dimensions, setDimensions] = useState('')
      const [formLoaded, setFormLoaded] = useState(false)
      const [browserProject, setBrowserProject] = useState('')
      const [browserQuery, setBrowserQuery] = useState('')
      const [browserIncludeHistory, setBrowserIncludeHistory] = useState(false)
      const [browserResult, setBrowserResult] = useState(null)
      const [browserDetail, setBrowserDetail] = useState(null)
      const [browserLoading, setBrowserLoading] = useState(false)
      const [browserError, setBrowserError] = useState('')
      const [browserDetailError, setBrowserDetailError] = useState('')
      const busyRef = useRef(false)
      const pickingRef = useRef(false)
      const browserSeq = useRef(0)
      const readStateRef = useRef(readState)
      readStateRef.current = readState

      const status = snapshot?.status ?? 'loading'
      const writable = snapshot?.writable !== false
      const projects = normalizeList(snapshot?.value?.enabledProjects)
      const projectsKey = projects.join('\n')
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const canEdit = status === 'ready' && writable && !busy && !picking

      const refreshKeyState = useCallback(() => {
        const fn = readStateRef.current
        if (typeof fn !== 'function') return Promise.resolve(false)
        return Promise.resolve()
          .then(() => fn())
          .then((res) => {
            const configured = res && res.ok === true && res.apiKeyConfigured === true
            setApiKeyConfigured(configured)
            return configured
          })
          .catch(() => false)
      }, [])

      useEffect(() => {
        if (status === 'ready') refreshKeyState()
      }, [status, refreshKeyState])

      useEffect(() => {
        if (!projects.length) {
          setBrowserProject('')
          setBrowserResult(null)
          setBrowserDetail(null)
          setBrowserError('')
          setBrowserDetailError('')
          return
        }
        if (!projects.includes(browserProject)) {
          setBrowserProject(projects[0])
          setBrowserResult(null)
          setBrowserDetail(null)
          setBrowserError('')
          setBrowserDetailError('')
        }
      }, [projectsKey])

      useEffect(() => {
        if (formLoaded || status !== 'ready') return
        setBaseUrl(typeof snapshot?.value?.embeddingBaseUrl === 'string' ? snapshot.value.embeddingBaseUrl : '')
        // The saved secret is a Host-only schema field; the input starts empty and is
        // only held while the user types a replacement.
        setApiKey('')
        setModel(typeof snapshot?.value?.embeddingModel === 'string' ? snapshot.value.embeddingModel : '')
        const dim = snapshot?.value?.embeddingDimensions
        setDimensions(typeof dim === 'string' ? dim : (typeof dim === 'number' ? String(dim) : ''))
        setFormLoaded(true)
      }, [formLoaded, status, snapshot])

      const persist = useCallback((next) => {
        busyRef.current = true
        setBusy(true)
        setMessage('saving')
        return Promise.resolve()
          .then(() => save(next))
          .then((accepted) => {
            setMessage(accepted ? 'saved' : 'saveFailed')
            if (accepted) refreshKeyState()
            return accepted === true
          })
          .catch(() => { setMessage('saveFailed'); return false })
          .finally(() => { busyRef.current = false; setBusy(false) })
      }, [save, refreshKeyState])

      const commit = useCallback((next) => {
        if (busyRef.current || pickingRef.current) return Promise.resolve(false)
        return persist(next)
      }, [persist])

      const addPicked = useCallback(() => {
        if (pickingRef.current || busyRef.current) return
        pickingRef.current = true
        setPicking(true)
        setMessage('')
        Promise.resolve()
          .then(() => pick())
          .then((picked) => {
            const path = normalizeEntry(typeof picked === 'string' ? picked : '')
            if (!path) return
            const next = withProjectAdded(projects, path)
            if (next.length === projects.length) {
              setMessage('already')
              return
            }
            return persist({ enabledProjects: next })
          })
          .catch(() => setMessage('pickFailed'))
          .finally(() => { pickingRef.current = false; setPicking(false) })
      }, [projects, pick, persist])

      const testConnection = useCallback(() => {
        if (testing) return
        const base = normalizeEntry(baseUrl)
        const name = model.trim()
        if (!base || !name) { setTestMessage('testNeed'); return }
        setTesting(true)
        setTestMessage('testing')
        const request = { baseUrl: base, model: name, dimensions: dimensions.trim() }
        if (apiKey.trim()) request.apiKey = apiKey.trim()
        Promise.resolve()
          .then(() => testEmbedding(request))
          .then((res) => {
            if (res && res.ok === true) setTestMessage(`testOk: ${res.dimensions} dimensions · ${res.latencyMs} ms`)
            else setTestMessage(`testFailed: ${res?.error ?? res?.code ?? 'unknown error'}`)
          })
          .catch((err) => setTestMessage(`testFailed: ${String(err?.message ?? err)}`))
          .finally(() => setTesting(false))
      }, [testing, baseUrl, apiKey, model, dimensions, testEmbedding])

      const loadBrowse = useCallback((queryOverride) => {
        if (!browserProject) return
        const seq = ++browserSeq.current
        setBrowserLoading(true)
        setBrowserError('')
        setBrowserDetail(null)
        setBrowserDetailError('')
        Promise.resolve()
          .then(() => browse({ project: browserProject, query: queryOverride ?? browserQuery, limit: 30, includeHistory: browserIncludeHistory }))
          .then((res) => {
            if (seq !== browserSeq.current) return
            setBrowserResult(res)
            if (!res || res.ok !== true) setBrowserError(res ? `${res.code || 'knowledge/remote-failed'}${res.error ? `: ${res.error}` : ''}` : 'knowledge/remote-failed')
          })
          .catch((err) => {
            if (seq !== browserSeq.current) return
            setBrowserError(String(err?.message ?? err))
          })
          .finally(() => { if (seq === browserSeq.current) setBrowserLoading(false) })
      }, [browserProject, browserQuery, browserIncludeHistory, browse])

      useEffect(() => {
        if (status !== 'ready' || !browserProject) return
        loadBrowse('')
      }, [browserProject, status])

      const openDetail = useCallback((id) => {
        if (!browserProject || !id) return
        setBrowserDetail(null)
        setBrowserDetailError('')
        Promise.resolve()
          .then(() => readDetail({ project: browserProject, id }))
          .then((res) => {
            if (!res || res.ok !== true) {
              setBrowserDetailError((res && (res.error || res.code)) || t('browserDetailFailed'))
              return
            }
            setBrowserDetail(res)
          })
          .catch((err) => setBrowserDetailError(String(err?.message ?? err)))
      }, [browserProject, readDetail, t])

      if (view === 'summary') return h('span', null, t('title'))

      const header = h('div', null,
        h('div', { style: styles.title }, t('title')),
        h('p', { style: styles.note }, t('note')),
      )

      if (status === 'loading') {
        return h('section', { style: styles.box }, header, h('div', { style: styles.message }, t('loading')))
      }
      if (status !== 'ready') {
        return h('section', { style: styles.box }, header, h('div', { style: styles.message }, t('unavailable')))
      }

      const workspaceRows = items.map((item) => {
        const path = normalizeEntry(item?.path)
        const checked = hasCoveringEntry(projects, path)
        const label = item?.title || path || item?.workspaceId || ''
        const toggle = () => {
          if (!canEdit || !path) return
          const next = checked ? withProjectRemoved(projects, path) : withProjectAdded(projects, path)
          if (next.length === projects.length) return
          commit({ enabledProjects: next })
        }
        return h('label', { key: `ws:${item?.workspaceId ?? path}`, style: { ...styles.row, cursor: canEdit && path ? 'pointer' : 'default', ...(canEdit && path ? {} : styles.disabled) } },
          h('input', { type: 'checkbox', checked, disabled: !canEdit || !path, onChange: toggle }),
          h('span', { style: styles.rowText },
            h('span', { style: styles.rowTitle }, label),
            path && label !== path ? h('span', { style: styles.rowPath }, path) : null,
          ),
        )
      })

      const configuredRows = projects.map((entry) => h('div', { key: `cfg:${entry}`, style: { ...styles.row, cursor: 'default' } },
        h('span', { style: styles.rowText }, h('span', { style: styles.rowPath }, entry)),
        h('button', {
          type: 'button', style: { ...styles.remove, ...(canEdit ? {} : styles.disabled) },
          disabled: !canEdit,
          onClick: () => { if (canEdit) commit({ enabledProjects: withProjectRemoved(projects, entry) }) },
        }, t('remove')),
      ))

      const field = (label, value, onChange, extra = {}) => h('label', { style: styles.field },
        h('span', { style: styles.label }, t(label)),
        h('input', { style: styles.input, value, onChange: (event) => onChange(event.target.value), disabled: !canEdit, ...extra }),
      )

      const embeddingInfo = browserResult && browserResult.ok === true ? (browserResult.embedding || null) : null
      const embeddingText = !embeddingInfo ? '' : (embeddingInfo.pinnedModel
        ? `${embeddingInfo.pinnedModel}${embeddingInfo.pinnedDim ? ` · ${embeddingInfo.pinnedDim} dims` : ''} — ${embeddingInfo.requiresRebuild ? t('browserMismatch') : t('browserMatch')}`
        : t('browserNotPinned'))
      const embeddingLastIndexed = embeddingInfo ? `${t('browserLastIndexed')}: ${embeddingInfo.lastIndexedAt || '—'}` : ''
      const browserRows = browserResult && Array.isArray(browserResult.results) ? browserResult.results : []
      const browserList = browserRows.length === 0
        ? h('div', { style: styles.message }, t('browserEmpty'))
        : h('div', { style: styles.list }, browserRows.map((row) => h('div', {
            key: row.id, role: 'button', tabIndex: 0,
            style: { ...styles.listRow, ...(browserDetail?.fact?.id === row.id ? { borderColor: 'var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.35))' } : {}) },
            onClick: () => openDetail(row.id),
            onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDetail(row.id) } },
          },
          h('span', { style: styles.rowTitle }, `${row.entity?.name || row.entity?.id || ''} · ${row.predicate}`),
          h('span', { style: styles.rowTitle, fontWeight: 400 }, String(row.value ?? '')),
          h('span', { style: styles.message }, `${row.status || ''} · ${row.recordedAt || ''}${row.detail ? ` · ${row.detail}` : ''}`),
        )))

      const renderBrowserDetail = () => {
        if (browserDetailError) return h('div', { style: styles.bad }, browserDetailError)
        if (!browserDetail) return h('div', { style: styles.message }, t('browserSelectHint'))
        const fact = browserDetail.fact
        if (!fact) return h('pre', { style: styles.pre }, JSON.stringify(browserDetail, null, 2))
        const sources = Array.isArray(browserDetail.sources) ? browserDetail.sources : []
        const links = Array.isArray(browserDetail.links) ? browserDetail.links : []
        const history = Array.isArray(browserDetail.history) ? browserDetail.history : []
        return h('div', { style: styles.detailBox },
          h('div', { style: styles.section }, t('browserDetail')),
          h('div', { style: styles.rowTitle }, `${fact.entity?.name || fact.entity?.id || ''} · ${fact.predicate}`),
          h('pre', { style: styles.pre }, `${fact.value ?? ''}${fact.detail ? `\n${fact.detail}` : ''}`),
          h('div', { style: styles.message }, `id: ${fact.id} · ${fact.status} · recorded: ${fact.recordedAt}${fact.validFrom ? ` · valid: ${fact.validFrom} → ${fact.validTo || 'now'}` : ''}${fact.supersedesId ? ` · supersedes: ${fact.supersedesId}` : ''}${fact.retractReason ? ` · retract: ${fact.retractReason}` : ''}`),
          h('div', { style: styles.section }, `${t('browserSources')} (${sources.length})`),
          sources.length ? h('div', { style: styles.list }, sources.map((src) => h('div', { key: src.id, style: styles.message },
            `${src.kind || ''} · ${src.locator || ''}${src.title ? ` — ${src.title}` : ''}${src.excerpt ? `\n${src.excerpt}` : ''}${src.stale ? ' [stale]' : ''}`,
          ))) : h('div', { style: styles.message }, '—'),
          h('div', { style: styles.section }, `${t('browserRelations')} (${links.length})`),
          links.length ? h('div', { style: styles.list }, links.map((link) => h('div', { key: link.id, style: styles.message },
            `${link.fromType}:${link.fromId} —${link.relation}→ ${link.toType}:${link.toId}`,
          ))) : h('div', { style: styles.message }, '—'),
          h('div', { style: styles.section }, `${t('browserHistory')} (${history.length})`),
          history.length ? h('div', { style: styles.list }, history.map((item) => h('div', { key: item.id, style: styles.message },
            `${item.status || ''} · ${item.recordedAt || ''} · ${item.value ?? ''}${item.retractReason ? ` · ${item.retractReason}` : ''}${item.id === fact.id ? ' ← current' : ''}`,
          ))) : h('div', { style: styles.message }, '—'),
        )
      }

      const browserSection = h('div', { style: styles.group },
        h('div', { style: styles.section }, t('browserTitle')),
        h('p', { style: styles.note }, t('browserNote')),
        projects.length === 0
          ? h('div', { style: styles.message }, t('browserNoProjects'))
          : h('div', { style: styles.group },
              h('label', { style: styles.field },
                h('span', { style: styles.label }, t('browserProject')),
                h('select', {
                  style: styles.input, value: browserProject,
                  onChange: (event) => { setBrowserProject(event.target.value); setBrowserResult(null); setBrowserDetail(null); setBrowserError(''); setBrowserDetailError('') },
                }, projects.map((p) => h('option', { key: p, value: p }, p))),
              ),
              embeddingInfo ? h('div', { style: embeddingInfo.requiresRebuild ? styles.warn : styles.message }, `${t('browserPin')}: ${embeddingText} · ${embeddingLastIndexed}`) : null,
              h('div', { style: styles.footer },
                h('input', {
                  style: { ...styles.input, flex: '1 1 200px', width: 'auto' },
                  value: browserQuery, placeholder: t('browserSearchPlaceholder'),
                  onChange: (event) => setBrowserQuery(event.target.value),
                  onKeyDown: (event) => { if (event.key === 'Enter' && !browserLoading) loadBrowse(browserQuery) },
                }),
                h('button', {
                  type: 'button', style: { ...styles.button, ...(browserLoading ? styles.disabled : {}) },
                  disabled: browserLoading, onClick: () => { if (!browserLoading) loadBrowse(browserQuery) },
                }, browserLoading ? t('browserLoading') : t('browserSearch')),
              ),
              h('label', { style: { ...styles.row, padding: '0', cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox', checked: browserIncludeHistory,
                  onChange: (event) => setBrowserIncludeHistory(event.target.checked),
                }),
                h('span', { style: styles.message }, t('browserHistoryToggle')),
              ),
              browserError ? h('div', { style: styles.bad }, browserError.startsWith('knowledge/remote-unavailable') ? t('browserUnavailable') : browserError) : null,
              browserResult && browserResult.ok === true && browserResult.initialized === false
                ? h('div', { style: styles.message }, t('browserNotInitialized'))
                : null,
              browserResult && browserResult.ok === true && browserResult.initialized === true
                ? h('div', { style: styles.group },
                    h('div', { style: styles.section }, `${t('browserResults')} (${browserResult.total ?? browserRows.length})`),
                    browserList,
                    renderBrowserDetail(),
                  )
                : null,
            ),
        h('div', { style: styles.code }, t('browserCliHint')),
      )

      return h('section', { style: styles.box },
        header,
        h('div', { style: styles.group },
          h('div', { style: styles.section }, t('configured')),
          configuredRows.length > 0 ? h('div', { style: styles.list }, configuredRows) : h('div', { style: styles.message }, t('configuredEmpty')),
        ),
        h('div', { style: styles.group },
          h('div', { style: styles.section }, t('workspaces')),
          workspaceRows.length > 0 ? h('div', { style: styles.list }, workspaceRows) : h('div', { style: styles.message }, t('empty')),
        ),
        h('div', { style: styles.footer },
          h('button', { type: 'button', style: { ...styles.button, ...(canEdit ? {} : styles.disabled) }, disabled: !canEdit, onClick: addPicked }, t('add')),
          message ? h('span', { style: styles.message }, t(message)) : null,
        ),
        h('div', { style: styles.group },
          h('div', { style: styles.section }, t('embeddingTitle')),
          h('p', { style: styles.note }, t('embeddingNote')),
          field('baseUrl', baseUrl, setBaseUrl, { type: 'text', placeholder: 'http://127.0.0.1:11434/v1' }),
          field('apiKey', apiKey, setApiKey, { type: 'password', autoComplete: 'off', placeholder: apiKeyConfigured ? t('apiKeyKeepHint') : '' }),
          h('div', { style: styles.message }, apiKeyConfigured ? t('apiKeyConfigured') : t('apiKeyNotConfigured')),
          field('model', model, setModel, { type: 'text', placeholder: 'embedding-model' }),
          field('dimensions', dimensions, setDimensions, { type: 'text', inputMode: 'numeric', placeholder: '1024' }),
          h('div', { style: styles.footer },
            h('button', {
              type: 'button', style: { ...styles.button, ...(canEdit ? {} : styles.disabled) }, disabled: !canEdit,
              onClick: () => {
                if (!canEdit) return
                const next = { embeddingBaseUrl: baseUrl.trim(), embeddingModel: model.trim(), embeddingDimensions: dimensions.trim() }
                if (apiKey.trim()) next.embeddingApiKey = apiKey.trim()
                commit(next).then((accepted) => { if (accepted) setApiKey('') })
              },
            }, t('saveEmbedding')),
            h('button', {
              type: 'button', style: { ...styles.button, ...(testing ? styles.disabled : {}) }, disabled: testing,
              onClick: testConnection,
            }, testing ? t('testing') : t('testConnection')),
            apiKeyConfigured ? h('button', {
              type: 'button', style: { ...styles.button, ...(canEdit ? {} : styles.disabled) }, disabled: !canEdit,
              onClick: () => {
                if (!canEdit || busyRef.current) return
                busyRef.current = true
                setBusy(true)
                setMessage('saving')
                Promise.resolve()
                  .then(() => clearKey())
                  .then((accepted) => {
                    setMessage(accepted ? 'saved' : 'saveFailed')
                    if (accepted) { setApiKey(''); refreshKeyState() }
                  })
                  .catch(() => setMessage('saveFailed'))
                  .finally(() => { busyRef.current = false; setBusy(false) })
              },
            }, t('clearKey')) : null,
          ),
          testMessage ? h('div', { style: styles.message }, testMessageText(testMessage, t)) : null,
        ),
        browserSection,
        h('p', { style: styles.note }, t('disabledHint')),
        writable ? null : h('div', { style: styles.message }, t('readonly')),
      )
    }

    const inject = ['slots', 'locale', 'configForms', 'workspaces', 'uiWorkspace', 'remote']

    async function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-knowledge: labels')
      const settings = ctx.configForms.get(ROW_ID)
      try {
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          await ctx.remote.$mount({ package: ID, descriptors: descriptorsFor() })
        } else {
          console.warn('[dsh-knowledge] client remote service unavailable; browser will report unavailable')
        }
      } catch (err) {
        console.warn('[dsh-knowledge] failed to mount knowledgeBrowser remote:', String((err && err.message) || err))
      }
      const injected = () => ({
        hooks: {
          settings,
          workspaces: ctx.workspaces.list,
        },
        save: (next) => {
          const entries = Object.entries(next ?? {})
          return entries.reduce((promise, [key, value]) => promise.then((ok) => {
            if (ok === false) return false
            return Promise.resolve(settings.set(key, value)).then((accepted) => accepted !== false)
          }), Promise.resolve(true))
        },
        clearKey: () => settings.unset('embeddingApiKey'),
        readState: () => callRemote(ctx, 'state', {}),
        testEmbedding: (request) => callRemote(ctx, 'testEmbedding', request),
        pick: () => ctx.uiWorkspace.pickDirectory(),
        browse: (request) => callRemote(ctx, 'browse', request),
        readDetail: (request) => callRemote(ctx, 'detail', request),
      })
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: ID,
        locale: NS,
        inject: injected,
      }, Settings))
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: `${ID}#${ROW_ID}`,
        locale: NS,
        inject: injected,
      }, Settings))
    }

    return { name: 'dsh-knowledge', inject, apply, __internal: { descriptorsFor, withProjectRemoved, withProjectAdded, hasCoveringEntry, isWithin } }
  },
})
