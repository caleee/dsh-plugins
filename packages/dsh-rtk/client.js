/**
 * DSH RTK client UI.
 *
 * Registers:
 *  - the settings card (plugins.bundle.config + plugins.row.config), editing the
 *    plugin's own config through the Host configForms mirror;
 *  - the stats page (settings.section id 'rtk' + its section icon), reading the
 *    'rtkStats' remote namespace mounted below.
 *
 * The remote contribution is assembled here from the same zero-arg method
 * markers the Host declares on RtkStatsService.
 */
window.__ModuleLoader__.load({
  id: '@caleee/dsh-rtk',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const ID = '@caleee/dsh-rtk'
    const ROW_ID = 'dsh-rtk'
    const NS = 'rtk'
    const REMOTE_NAMESPACE = 'rtkStats'
    const REMOTE_SERVICE = `remote:${REMOTE_NAMESPACE}`

    const ALL_FILTERS = ['git-log', 'git-diff', 'git-status', 'grep', 'find', 'vitest', 'window', 'hook']
    const DEFAULTS = {
      enabledForms: ['prefix', 'pipe'],
      enabledFilters: ALL_FILTERS,
      denyCommands: [],
      minBytes: 256,
      minGainRatio: 0.95,
      stdoutCapBytes: 64000,
      windowHeadLines: 50,
      windowTailLines: 200,
      warnHint: true,
      logFilterMode: 'off',
      pipeTimeoutMs: 3000,
      rewriteTimeoutMs: 2000,
      rewriteCacheSize: 256,
    }

    // ------------------------------------------------------------- remote
    // Mount the Host's rtkStats remote namespace. Result mode 'src-json' passes
    // values through untouched; zero business parameters.
    function descriptorsFor() {
      return ['overview', 'status', 'detect'].map((method) => ({
        id: `${ID}#${REMOTE_NAMESPACE}/${method}`,
        service: REMOTE_NAMESPACE,
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: [],
        result: { mode: 'src-json' },
      }))
    }

    function callRemote(ctx, method) {
      return new Promise((resolve) => {
        const ns = typeof ctx.get === 'function' ? ctx.get(REMOTE_SERVICE) : undefined
        if (!ns || typeof ns[method] !== 'function') {
          resolve({ ok: false, error: { code: 'rtk/remote-unavailable', message: 'rtkStats remote is not mounted' } })
          return
        }
        Promise.resolve()
          .then(() => ns[method]())
          .then((res) => {
            if (res && typeof res === 'object' && 'ok' in res) {
              resolve(res.ok ? { ok: true, value: res.value } : { ok: false, error: res.error ?? { message: 'remote call failed' } })
            } else {
              resolve({ ok: true, value: res })
            }
          })
          .catch((err) => resolve({ ok: false, error: { message: String((err && err.message) || err) } }))
      })
    }

    // ----------------------------------------------------------- dictionaries
    const dictionaries = {
      zh: {
        title: 'RTK 输出压缩',
        note: '通过系统 PATH 上可选的外部 rtk CLI（≥1.4.0）压缩工具输出，节省上下文。rtk 不可用时自动降级，不阻塞任何工具。',
        loading: '加载中…',
        unavailable: '此 DSH 配置未暴露插件设置。',
        readonly: '当前配置只读，无法保存。',
        save: '保存',
        saving: '保存中…',
        saveDone: '已保存',
        saveFailed: '保存失败，请重试',
        dirty: '有未保存的修改',
        enabled: '开关策略',
        enabledAuto: '跟随 rtk 就绪（默认）',
        enabledOn: '强制开启',
        enabledOff: '强制关闭',
        forms: '压缩形态',
        formPrefix: 'prefix — 按 agent 改写 shell 命令（rtk <cmd>）',
        formPipe: 'pipe — 压缩命令输出（rtk pipe / 本地清理 / 窗口）',
        formsNote: 'prefix 改写发生在执行前的 shadow 层；审批与沙箱提示看到的是原始命令。已有 rtk 前缀的命令不再改写。',
        enabledNone: '两种形态都未启用。',
        filters: '启用的 pipe 过滤器',
        filtersNote: '未启用的过滤器不会对对应输出调用 rtk pipe；window/hook 负责日志类输出。',
        minBytes: '最小压缩字节数（minBytes）',
        minGainRatio: '最小收益比（压缩后 / 原始 < 该值才采纳）',
        stdoutCapBytes: 'stdout 上限字节（超出放弃压缩）',
        windowHeadLines: '日志保留头行数',
        windowTailLines: '日志保留尾行数',
        warnHint: '有损压缩前落盘并在输出前写入回读提示',
        logFilterMode: '日志类命令处理',
        logFilterOff: 'off — 用 window / hook 过滤器',
        logFilterSkip: 'skip — 不压缩日志类输出',
        denyCommands: '不改写的命令头（每行一个）',
        denyHint: '这些命令头保持原样执行，不会被 rtk 改写。',
        advanced: '装配时读取的高级参数（修改后需重载插件生效）',
        pipeTimeoutMs: 'rtk pipe 超时（毫秒）',
        rewriteTimeoutMs: 'rtk rewrite 超时（毫秒）',
        rewriteCacheSize: '改写缓存条数',
        statsTitle: 'RTK 统计',
        statsNote: 'prefix 改写与 pipe 输出压缩分开统计；token 为估算（字节 / 4）。',
        refresh: '刷新',
        refreshing: '刷新中…',
        statsError: '统计暂不可用',
        statusLabel: 'rtk 状态',
        statusReady: '就绪',
        statusMissing: '未找到 rtk',
        statusTooOld: '版本过旧（需 ≥ 1.4.0）',
        statusError: '检测失败',
        version: '版本',
        prefixApplied: 'prefix 改写',
        prefixSkipped: 'prefix 跳过',
        prefixSaved: 'prefix 节省（rtk gain）',
        pipeApplied: 'pipe 压缩',
        pipeSkipped: 'pipe 跳过',
        pipeOriginal: '原始 token',
        pipeCompressed: '压缩后 token',
        pipeSaved: 'pipe 节省',
        pipeRatio: 'pipe 节省率',
        empty: '暂无数据',
        skipReasons: '跳过原因 Top',
        families: '命令家族',
        recent: '最近事件',
        time: '时间',
        form: '形态',
        status: '结果',
        family: '命令 / 过滤器',
        reason: '原因',
        saved: '节省 token',
        latency: '耗时',
        applied: '已生效',
        skipped: '跳过',
        ledgerError: 'rtk gain 不可用：prefix 节省只累计成功改写次数。',
        dayChart: '近 14 天节省（token）',
        noEvents: '还没有事件记录。启用 prefix/pipe 后执行 shell 命令即会出现。',
        detect: '重新检测',
        detecting: '检测中…',
        reset: '撤销未保存修改',
        readiness: 'rtk 就绪状态',
        binPath: 'rtk 路径',
        notReadyNote: 'rtk 未就绪：已勾选的形态当前不会生效，命令按原样执行。',
        disabledNote: 'RTK 已关闭：命令按原样执行，输出不压缩。',
        activeForms: '当前生效形态',
        requestedForms: '已请求形态',
        none: '无',
        todayTitle: '今日摘要',
        todayPrefix: 'prefix 改写',
        todayPipe: 'pipe 压缩',
        todaySaved: '今日节省 token',
        tabOverview: '概览',
        tabEvents: '事件明细',
        workdir: '工作目录',
        detectFailed: '重新检测失败',
        statusUnknown: '检测中…',
      },
      en: {
        title: 'RTK output compression',
        note: 'Compress tool output through the optional external rtk CLI (>=1.4.0) on PATH to save context. Degrades safely when rtk is unavailable; never blocks a tool.',
        loading: 'Loading…',
        unavailable: 'This DSH configuration does not expose plugin settings.',
        readonly: 'Configuration is read-only; cannot save.',
        save: 'Save',
        saving: 'Saving…',
        saveDone: 'Saved',
        saveFailed: 'Save failed, please retry',
        dirty: 'Unsaved changes',
        enabled: 'Switch policy',
        enabledAuto: 'Follow rtk readiness (default)',
        enabledOn: 'Force on',
        enabledOff: 'Force off',
        forms: 'Compression forms',
        formPrefix: 'prefix — rewrite shell commands per agent (rtk <cmd>)',
        formPipe: 'pipe — compress command output (rtk pipe / local clean / window)',
        formsNote: 'prefix rewrites happen in a shadow layer before execution; approvals and sandbox prompts still see the original command. Commands already prefixed with rtk are left alone.',
        enabledNone: 'Neither form is enabled.',
        filters: 'Enabled pipe filters',
        filtersNote: 'Disabled filters are not called through rtk pipe; window/hook handle log-like output.',
        minBytes: 'Minimum bytes to compress (minBytes)',
        minGainRatio: 'Minimum gain ratio (accept only if compressed / original < ratio)',
        stdoutCapBytes: 'stdout cap in bytes (exceeded => abandon)',
        windowHeadLines: 'Log lines kept at the head',
        windowTailLines: 'Log lines kept at the tail',
        warnHint: 'Spill full original and prepend a retrieval hint before lossy compression',
        logFilterMode: 'Log-like command mode',
        logFilterOff: 'off — use window / hook filters',
        logFilterSkip: 'skip — do not compress log-like output',
        denyCommands: 'Command heads never rewritten (one per line)',
        denyHint: 'These command heads run unchanged and are never rewritten by rtk.',
        advanced: 'Advanced assembly-time fields (reload the plugin after changing)',
        pipeTimeoutMs: 'rtk pipe timeout (ms)',
        rewriteTimeoutMs: 'rtk rewrite timeout (ms)',
        rewriteCacheSize: 'Rewrite cache entries',
        statsTitle: 'RTK stats',
        statsNote: 'prefix rewrites and pipe compression are reported separately; tokens are estimated (bytes / 4).',
        refresh: 'Refresh',
        refreshing: 'Refreshing…',
        statsError: 'Stats are unavailable',
        statusLabel: 'rtk status',
        statusReady: 'Ready',
        statusMissing: 'rtk not found',
        statusTooOld: 'Version too old (needs >= 1.4.0)',
        statusError: 'Probe failed',
        version: 'Version',
        prefixApplied: 'prefix rewrites',
        prefixSkipped: 'prefix skips',
        prefixSaved: 'prefix saved (rtk gain)',
        pipeApplied: 'pipe compressions',
        pipeSkipped: 'pipe skips',
        pipeOriginal: 'original tokens',
        pipeCompressed: 'compressed tokens',
        pipeSaved: 'pipe saved',
        pipeRatio: 'pipe saving rate',
        empty: 'No data',
        skipReasons: 'Top skip reasons',
        families: 'Command families',
        recent: 'Recent events',
        time: 'Time',
        form: 'Form',
        status: 'Result',
        family: 'Command / filter',
        reason: 'Reason',
        saved: 'Tokens saved',
        latency: 'Latency',
        applied: 'applied',
        skipped: 'skipped',
        ledgerError: 'rtk gain is unavailable: prefix savings count applied rewrites only.',
        dayChart: 'Last 14 days saved (tokens)',
        noEvents: 'No events yet. Enable prefix/pipe and run a shell command to see records.',
        detect: 'Detect again',
        detecting: 'Detecting…',
        reset: 'Discard unsaved changes',
        readiness: 'rtk readiness',
        binPath: 'rtk path',
        notReadyNote: 'rtk is not ready: the checked forms have no effect right now; commands run unchanged.',
        disabledNote: 'RTK is off: commands run unchanged and output is not compressed.',
        activeForms: 'Active forms',
        requestedForms: 'Requested forms',
        none: 'none',
        todayTitle: 'Today',
        todayPrefix: 'prefix rewrites',
        todayPipe: 'pipe compressions',
        todaySaved: 'Tokens saved today',
        tabOverview: 'Overview',
        tabEvents: 'Events',
        workdir: 'Working directory',
        detectFailed: 'Detection failed',
        statusUnknown: 'Detecting…',
      },
    }

    const styles = {
      box: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 14px', fontSize: '13px', lineHeight: 1.5, color: 'var(--dsw-alias-label-primary, inherit)' },
      title: { fontSize: '14px', fontWeight: 600 },
      note: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.85 },
      sectionTitle: { fontSize: '13px', fontWeight: 600, marginTop: '6px' },
      row: { display: 'flex', flexDirection: 'column', gap: '4px' },
      rowInline: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      label: { fontSize: '12px', fontWeight: 500 },
      hint: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.75 },
      input: { width: '100%', maxWidth: '280px', padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', fontSize: '12px' },
      textarea: { width: '100%', maxWidth: '420px', minHeight: '60px', padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', fontSize: '12px', fontFamily: 'var(--dsw-font-mono, monospace)' },
      select: { padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', fontSize: '12px' },
      check: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' },
      buttons: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px' },
      btn: { padding: '5px 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'transparent', color: 'inherit', fontSize: '12px', cursor: 'pointer' },
      btnPrimary: { padding: '5px 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-accent-primary, #3b82f6)', background: 'var(--dsw-alias-accent-primary, #3b82f6)', color: '#fff', fontSize: '12px', cursor: 'pointer', fontWeight: 500 },
      disabled: { opacity: 0.5, cursor: 'not-allowed' },
      message: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' },
      good: { fontSize: '12px', color: 'var(--dsw-alias-status-success, #16a34a)' },
      bad: { fontSize: '12px', color: 'var(--dsw-alias-status-danger, #dc2626)' },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px' },
      card: { border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: '8px', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: '2px' },
      cardLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8 },
      cardValue: { fontSize: '16px', fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
      table: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
      th: { textAlign: 'left', fontWeight: 600, padding: '4px 6px', borderBottom: '1px solid var(--dsw-alias-border-l2, #d0d5dd)' },
      td: { padding: '4px 6px', borderBottom: '1px solid var(--dsw-alias-border-l1, #e5e7eb)', verticalAlign: 'top' },
      pre: { margin: 0, fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--dsw-alias-label-secondary, inherit)' },
      bars: { display: 'flex', alignItems: 'flex-end', gap: '3px', height: '56px', paddingTop: '4px' },
      barCol: { flex: '1 1 0', minWidth: '4px', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: '2px' },
      bar: { width: '100%', borderRadius: '2px 2px 0 0', background: 'var(--dsw-alias-accent-primary, #3b82f6)', minHeight: '1px' },
      barLabel: { fontSize: '9px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.7 },
    }

    function fmtNumber(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '0'
      return Math.round(n).toLocaleString()
    }

    function fmtTime(ts) {
      try {
        const d = new Date(ts)
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
      } catch {
        return ''
      }
    }

    /** One-line readiness text shared by the settings card and the stats page. */
    function statusSummary(rawStatus, t) {
      const st = (rawStatus && rawStatus.rtk) || rawStatus || null
      if (!st) return t('statusUnknown')
      if (st.status === 'ready') return `${t('statusReady')}${st.version ? ` · ${t('version')} ${st.version}` : ''}${st.bin ? ` · ${t('binPath')} ${st.bin}` : ''}`
      if (st.status === 'missing') return t('statusMissing')
      if (st.status === 'too-old') return `${t('statusTooOld')} (${st.version || '?'})`
      if (st.status === 'error') return t('statusError')
      return String(st.status || '')
    }

    function formList(forms, t) {
      return forms && forms.length ? forms.join(' / ') : t('none')
    }

    /** Sum the per-day buckets of an aggregateOverview() result. */
    function sumDays(days) {
      const sum = { prefixApplied: 0, prefixSkipped: 0, prefixSaved: 0, pipeApplied: 0, pipeSkipped: 0, pipeOriginal: 0, pipeCompressed: 0, pipeSaved: 0 }
      for (const day of Array.isArray(days) ? days : []) {
        if (!day || typeof day !== 'object') continue
        const prefix = day.prefix || {}
        const pipe = day.pipe || {}
        sum.prefixApplied += Number(prefix.applied) || 0
        sum.prefixSkipped += Number(prefix.skipped) || 0
        sum.prefixSaved += Number(prefix.savedTokens) || 0
        sum.pipeApplied += Number(pipe.applied) || 0
        sum.pipeSkipped += Number(pipe.skipped) || 0
        sum.pipeOriginal += Number(pipe.originalTokens) || 0
        sum.pipeCompressed += Number(pipe.compressedTokens) || 0
        sum.pipeSaved += Number(pipe.savedTokens) || 0
      }
      return sum
    }

    /** Today's bucket from an aggregateOverview() result (falls back to the last day). */
    function todayTotals(overview) {
      const days = Array.isArray(overview && overview.days) ? overview.days : []
      const today = overview && typeof overview.today === 'string' ? overview.today : ''
      const day = (today && days.find((d) => d && d.date === today)) || days[days.length - 1] || null
      return { totals: sumDays(day ? [day] : []), date: day ? day.date : '' }
    }

    function requestedForms(draft) {
      return [...(draft && draft.prefix ? ['prefix'] : []), ...(draft && draft.pipe ? ['pipe'] : [])]
    }

    // ----------------------------------------------------------- settings
    function parseDeny(text) {
      return String(text ?? '').split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean).slice(0, 200)
    }

    function draftFromSnapshot(value) {
      const v = value && typeof value === 'object' ? value : {}
      const forms = Array.isArray(v.enabledForms) ? v.enabledForms : DEFAULTS.enabledForms
      const filters = Array.isArray(v.enabledFilters) ? v.enabledFilters : DEFAULTS.enabledFilters
      const deny = Array.isArray(v.denyCommands) ? v.denyCommands : DEFAULTS.denyCommands
      return {
        enabled: v.enabled === true ? 'on' : v.enabled === false ? 'off' : 'auto',
        prefix: forms.includes('prefix'),
        pipe: forms.includes('pipe'),
        filters: ALL_FILTERS.filter((f) => filters.includes(f)),
        denyText: deny.join('\n'),
        minBytes: String(v.minBytes ?? DEFAULTS.minBytes),
        minGainRatio: String(v.minGainRatio ?? DEFAULTS.minGainRatio),
        stdoutCapBytes: String(v.stdoutCapBytes ?? DEFAULTS.stdoutCapBytes),
        windowHeadLines: String(v.windowHeadLines ?? DEFAULTS.windowHeadLines),
        windowTailLines: String(v.windowTailLines ?? DEFAULTS.windowTailLines),
        warnHint: v.warnHint !== false,
        logFilterMode: v.logFilterMode === 'skip' ? 'skip' : 'off',
        pipeTimeoutMs: String(v.pipeTimeoutMs ?? DEFAULTS.pipeTimeoutMs),
        rewriteTimeoutMs: String(v.rewriteTimeoutMs ?? DEFAULTS.rewriteTimeoutMs),
        rewriteCacheSize: String(v.rewriteCacheSize ?? DEFAULTS.rewriteCacheSize),
      }
    }

    function clampInt(text, fallback, min = 0) {
      const n = Number(text)
      if (!Number.isFinite(n)) return fallback
      return Math.max(min, Math.trunc(n))
    }

    function draftToFields(draft) {
      const ratio = Number(draft.minGainRatio)
      return {
        enabled: draft.enabled === 'auto' ? undefined : draft.enabled === 'on',
        enabledForms: [...(draft.prefix ? ['prefix'] : []), ...(draft.pipe ? ['pipe'] : [])],
        enabledFilters: ALL_FILTERS.filter((f) => draft.filters.includes(f)),
        denyCommands: parseDeny(draft.denyText),
        minBytes: clampInt(draft.minBytes, DEFAULTS.minBytes),
        minGainRatio: Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : DEFAULTS.minGainRatio,
        stdoutCapBytes: clampInt(draft.stdoutCapBytes, DEFAULTS.stdoutCapBytes, 1),
        windowHeadLines: clampInt(draft.windowHeadLines, DEFAULTS.windowHeadLines),
        windowTailLines: clampInt(draft.windowTailLines, DEFAULTS.windowTailLines),
        warnHint: Boolean(draft.warnHint),
        logFilterMode: draft.logFilterMode === 'skip' ? 'skip' : 'off',
        pipeTimeoutMs: clampInt(draft.pipeTimeoutMs, DEFAULTS.pipeTimeoutMs, 1),
        rewriteTimeoutMs: clampInt(draft.rewriteTimeoutMs, DEFAULTS.rewriteTimeoutMs, 1),
        rewriteCacheSize: clampInt(draft.rewriteCacheSize, DEFAULTS.rewriteCacheSize, 1),
      }
    }

    function sameJson(a, b) {
      return JSON.stringify(a) === JSON.stringify(b)
    }

    /** Persist only the fields that differ from the Host's resolved snapshot. */
    async function persistDraft(settings, draft) {
      const snap = settings.getSnapshot()
      const value = (snap && snap.value) || {}
      const user = (snap && snap.user) || {}
      const next = draftToFields(draft)
      if (next.enabled === undefined) {
        if (user && Object.prototype.hasOwnProperty.call(user, 'enabled')) {
          if (!(await settings.unset('enabled'))) return false
        }
      } else if (value.enabled !== next.enabled) {
        if (!(await settings.set('enabled', next.enabled))) return false
      }
      for (const field of ['enabledForms', 'enabledFilters', 'denyCommands', 'minBytes', 'minGainRatio', 'stdoutCapBytes', 'windowHeadLines', 'windowTailLines', 'warnHint', 'logFilterMode', 'pipeTimeoutMs', 'rewriteTimeoutMs', 'rewriteCacheSize']) {
        if (!sameJson(value[field], next[field])) {
          if (!(await settings.set(field, next[field]))) return false
        }
      }
      return true
    }

    function Settings({ view, useSettings, save, t, readStatus, readOverview, detect }) {
      const snapshot = useSettings((value) => value)
      const status = snapshot?.status ?? 'loading'
      const writable = snapshot?.writable !== false
      const [draft, setDraft] = useState(() => draftFromSnapshot(snapshot?.value))
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState('')
      const [hostStatus, setHostStatus] = useState(null)
      const [hostOverview, setHostOverview] = useState(null)
      const [detecting, setDetecting] = useState(false)
      const [statusError, setStatusError] = useState('')
      const busyRef = useRef(false)
      const aliveRef = useRef(true)
      const detectingRef = useRef(false)
      const dirty = useMemo(() => !sameJson(draft, draftFromSnapshot(snapshot?.value)), [draft, snapshot?.value])

      const loadHost = useCallback(() => {
        Promise.resolve()
          .then(() => Promise.all([
            typeof readStatus === 'function' ? readStatus() : Promise.resolve(null),
            typeof readOverview === 'function' ? readOverview() : Promise.resolve(null),
          ]))
          .then(([st, ov]) => {
            if (!aliveRef.current) return
            if (st && st.ok) setHostStatus(st.value)
            else if (st && st.error) setStatusError((st.error && st.error.message) || t('statsError'))
            if (ov && ov.ok) setHostOverview(ov.value)
          })
          .catch((err) => { if (aliveRef.current) setStatusError(String((err && err.message) || err)) })
      }, [readStatus, readOverview, t])

      useEffect(() => {
        aliveRef.current = true
        loadHost()
        return () => { aliveRef.current = false }
      }, [])

      const detectNow = useCallback(() => {
        if (detectingRef.current || typeof detect !== 'function') return
        detectingRef.current = true
        setDetecting(true)
        setStatusError('')
        Promise.resolve()
          .then(() => detect())
          .then((res) => {
            if (!aliveRef.current) return
            if (res && res.ok) {
              setHostStatus(res.value)
              loadHost()
            } else {
              setStatusError((res && res.error && res.error.message) || t('detectFailed'))
            }
          })
          .catch((err) => { if (aliveRef.current) setStatusError(String((err && err.message) || err)) })
          .finally(() => {
            detectingRef.current = false
            if (aliveRef.current) setDetecting(false)
          })
      }, [detect, loadHost, t])

      useEffect(() => {
        if (snapshot?.value) {
          // Adopt Host changes while the user is not editing.
          if (!dirty && !busyRef.current) setDraft(draftFromSnapshot(snapshot.value))
        }
      }, [snapshot?.value])

      const set = useCallback((patch) => {
        setDraft((prev) => ({ ...prev, ...patch }))
        setMessage('')
      }, [])

      const toggleFilter = useCallback((name, on) => {
        setDraft((prev) => ({
          ...prev,
          filters: on ? ALL_FILTERS.filter((f) => f === name || prev.filters.includes(f)) : prev.filters.filter((f) => f !== name),
        }))
        setMessage('')
      }, [])

      const discard = useCallback(() => {
        setDraft(draftFromSnapshot(snapshot?.value))
        setMessage('')
      }, [snapshot?.value])

      const commit = useCallback(() => {
        if (busyRef.current || !writable) return
        busyRef.current = true
        setBusy(true)
        setMessage('saving')
        Promise.resolve()
          .then(() => save(draft))
          .then((accepted) => setMessage(accepted ? 'saveDone' : 'saveFailed'))
          .catch(() => setMessage('saveFailed'))
          .finally(() => {
            busyRef.current = false
            setBusy(false)
          })
      }, [draft, save, writable])

      if (view === 'summary') return h('span', null, t('title'))

      const header = h('div', null,
        h('div', { style: styles.title }, t('title')),
        h('p', { style: styles.note }, t('note')),
      )
      if (status === 'loading') return h('section', { style: styles.box }, header, h('div', { style: styles.message }, t('loading')))
      if (status !== 'ready') return h('section', { style: styles.box }, header, h('div', { style: styles.message }, t('unavailable')))

      const canEdit = writable && !busy
      const requested = requestedForms(draft)
      const rawStatus = hostStatus
      const st = (rawStatus && rawStatus.rtk) || rawStatus || null
      const ready = Boolean(st && st.status === 'ready')
      const active = rawStatus && Array.isArray(rawStatus.activeForms) ? rawStatus.activeForms : []
      const today = todayTotals(hostOverview)
      const numInput = (field, label, min, step) => h('div', { style: styles.row },
        h('label', { style: styles.label }, t(label)),
        h('input', {
          type: 'number', min, step, value: draft[field], disabled: !canEdit,
          style: styles.input,
          onChange: (event) => set({ [field]: event.target.value }),
        }),
      )

      const formsBox = h('div', { style: styles.row },
        h('div', { style: styles.label }, t('forms')),
        h('label', { style: styles.check },
          h('input', { type: 'checkbox', checked: draft.prefix, disabled: !canEdit, onChange: (e) => set({ prefix: e.target.checked }) }),
          h('span', null, t('formPrefix')),
        ),
        h('label', { style: styles.check },
          h('input', { type: 'checkbox', checked: draft.pipe, disabled: !canEdit, onChange: (e) => set({ pipe: e.target.checked }) }),
          h('span', null, t('formPipe')),
        ),
        h('div', { style: styles.hint }, t('formsNote')),
        (!draft.prefix && !draft.pipe) ? h('div', { style: styles.bad }, t('enabledNone')) : null,
      )

      const filtersBox = h('div', { style: styles.row },
        h('div', { style: styles.label }, t('filters')),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '10px' } },
          ALL_FILTERS.map((name) => h('label', { key: name, style: styles.check },
            h('input', { type: 'checkbox', checked: draft.filters.includes(name), disabled: !canEdit, onChange: (e) => toggleFilter(name, e.target.checked) }),
            h('span', null, name),
          )),
        ),
        h('div', { style: styles.hint }, t('filtersNote')),
      )

      return h('section', { style: styles.box },
        header,
        h('div', { style: styles.row },
          h('div', { style: styles.rowInline },
            h('span', { style: styles.label }, `${t('readiness')}:`),
            h('span', { style: !st ? styles.message : ready ? styles.good : styles.bad }, st ? statusSummary(rawStatus, t) : t('statusUnknown')),
            h('button', {
              type: 'button',
              style: { ...styles.btn, ...(detecting || typeof detect !== 'function' ? styles.disabled : {}) },
              disabled: detecting || typeof detect !== 'function',
              onClick: detectNow,
            }, detecting ? t('detecting') : t('detect')),
          ),
          h('div', { style: styles.hint }, `${t('activeForms')}: ${formList(active, t)} · ${t('requestedForms')}: ${formList(requested, t)}`),
          rawStatus && !ready ? h('div', { style: styles.bad }, t('notReadyNote')) : null,
          rawStatus && ready && rawStatus.effective === false ? h('div', { style: styles.bad }, t('disabledNote')) : null,
          statusError ? h('div', { style: styles.bad }, statusError) : null,
          hostOverview ? h('div', { style: styles.message }, `${t('todayTitle')}：${t('todayPrefix')} ${fmtNumber(today.totals.prefixApplied)} · ${t('skipped')} ${fmtNumber(today.totals.prefixSkipped)} · ${t('saved')} ${fmtNumber(today.totals.prefixSaved)} ｜ ${t('todayPipe')} ${fmtNumber(today.totals.pipeApplied)} · ${t('skipped')} ${fmtNumber(today.totals.pipeSkipped)} · ${t('saved')} ${fmtNumber(today.totals.pipeSaved)}`) : null,
        ),
        h('div', { style: styles.row },
          h('label', { style: styles.label }, t('enabled')),
          h('select', {
            value: draft.enabled, disabled: !canEdit, style: styles.select,
            onChange: (e) => set({ enabled: e.target.value }),
          },
            h('option', { value: 'auto' }, t('enabledAuto')),
            h('option', { value: 'on' }, t('enabledOn')),
            h('option', { value: 'off' }, t('enabledOff')),
          ),
        ),
        formsBox,
        filtersBox,
        h('div', { style: styles.row },
          h('label', { style: styles.label }, t('denyCommands')),
          h('textarea', {
            value: draft.denyText, disabled: !canEdit, style: styles.textarea,
            onChange: (e) => set({ denyText: e.target.value }),
          }),
          h('div', { style: styles.hint }, t('denyHint')),
        ),
        h('div', { style: styles.rowInline },
          numInput('minBytes', 'minBytes', 0, 64),
          numInput('minGainRatio', 'minGainRatio', 0, 0.01),
          numInput('stdoutCapBytes', 'stdoutCapBytes', 1, 1000),
        ),
        h('div', { style: styles.rowInline },
          numInput('windowHeadLines', 'windowHeadLines', 0, 5),
          numInput('windowTailLines', 'windowTailLines', 0, 5),
        ),
        h('label', { style: styles.check },
          h('input', { type: 'checkbox', checked: draft.warnHint, disabled: !canEdit, onChange: (e) => set({ warnHint: e.target.checked }) }),
          h('span', null, t('warnHint')),
        ),
        h('div', { style: styles.row },
          h('label', { style: styles.label }, t('logFilterMode')),
          h('select', {
            value: draft.logFilterMode, disabled: !canEdit, style: styles.select,
            onChange: (e) => set({ logFilterMode: e.target.value }),
          },
            h('option', { value: 'off' }, t('logFilterOff')),
            h('option', { value: 'skip' }, t('logFilterSkip')),
          ),
        ),
        h('div', { style: styles.sectionTitle }, t('advanced')),
        h('div', { style: styles.rowInline },
          numInput('pipeTimeoutMs', 'pipeTimeoutMs', 1, 100),
          numInput('rewriteTimeoutMs', 'rewriteTimeoutMs', 1, 100),
          numInput('rewriteCacheSize', 'rewriteCacheSize', 1, 1),
        ),
        h('div', { style: styles.buttons },
          h('button', {
            type: 'button', style: { ...styles.btnPrimary, ...(!canEdit || !dirty ? styles.disabled : {}) },
            disabled: !canEdit || !dirty, onClick: commit,
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button', style: { ...styles.btn, ...(!canEdit || !dirty ? styles.disabled : {}) },
            disabled: !canEdit || !dirty, onClick: discard,
          }, t('reset')),
          message ? h('span', {
            style: message === 'saveFailed' ? styles.bad : message === 'saveDone' ? styles.good : styles.message,
          }, t(message)) : (dirty ? h('span', { style: styles.message }, t('dirty')) : null),
        ),
        writable ? null : h('div', { style: styles.message }, t('readonly')),
      )
    }

    // -------------------------------------------------------------- stats
    function StatCard({ label, value, t }) {
      return h('div', { style: styles.card },
        h('div', { style: styles.cardLabel }, label),
        h('div', { style: styles.cardValue }, typeof value === 'number' ? fmtNumber(value) : value),
      )
    }

    function StatsSection({ refresh, refreshStatus, detect, t }) {
      const [overview, setOverview] = useState(null)
      const [status, setStatus] = useState(null)
      const [busy, setBusy] = useState(false)
      const [detecting, setDetecting] = useState(false)
      const [tab, setTab] = useState('overview')
      const [error, setError] = useState('')
      const aliveRef = useRef(true)
      const detectingRef = useRef(false)
      const load = useCallback(() => {
        if (busy) return
        setBusy(true)
        setError('')
        Promise.all([refresh(), refreshStatus()])
          .then(([ov, st]) => {
            if (!aliveRef.current) return
            if (ov.ok) setOverview(ov.value)
            else setError((ov.error && ov.error.message) || t('statsError'))
            if (st.ok) setStatus(st.value)
          })
          .catch((err) => { if (aliveRef.current) setError(String((err && err.message) || err)) })
          .finally(() => { if (aliveRef.current) setBusy(false) })
      }, [busy, refresh, refreshStatus, t])

      const detectNow = useCallback(() => {
        if (detectingRef.current || typeof detect !== 'function') return
        detectingRef.current = true
        setDetecting(true)
        Promise.resolve()
          .then(() => detect())
          .then((res) => {
            if (!aliveRef.current) return
            if (res && res.ok) {
              setStatus(res.value)
              load()
            } else {
              setError((res && res.error && res.error.message) || t('detectFailed'))
            }
          })
          .catch((err) => { if (aliveRef.current) setError(String((err && err.message) || err)) })
          .finally(() => {
            detectingRef.current = false
            if (aliveRef.current) setDetecting(false)
          })
      }, [detect, load, t])

      useEffect(() => {
        aliveRef.current = true
        load()
        return () => { aliveRef.current = false }
      }, [])

      const totals = useMemo(() => sumDays(overview && overview.days), [overview])

      const last14 = useMemo(() => ((overview && overview.days) || []).slice(-14), [overview])
      const maxSaved = useMemo(() => Math.max(1, ...last14.map((d) => (d && d.pipe && Number(d.pipe.savedTokens)) || 0)), [last14])

      // Host status shape: { rtk: { status, version, minVersion, bin }, ready, ... }.
      const rawStatus = status || (overview && overview.status) || null
      const st = (rawStatus && rawStatus.rtk) || rawStatus
      const statusText = statusSummary(rawStatus, t)
      const ledgerOk = !overview || !overview.ledger || overview.ledger.ok !== false

      const push = (list) => (list && list.length
        ? h('ul', { style: { margin: 0, paddingLeft: '18px', fontSize: '12px' } },
          list.map((row, i) => h('li', { key: `${row.reason || row.family || i}` },
            row.reason ? `${row.reason} × ${row.count}` : `${row.family} · ${t('applied')} ${row.applied} · ${t('skipped')} ${row.skipped}${row.savedTokens ? ` · ${t('saved')} ${fmtNumber(row.savedTokens)}` : ''}`,
          )))
        : h('div', { style: styles.hint }, t('empty')))

      const recent = (overview && overview.recent) || []
      const isEvents = tab === 'events'
      const eventsView = recent.length === 0
        ? h('div', { style: styles.hint }, t('noEvents'))
        : h('div', { style: { overflowX: 'auto' } },
          h('table', { style: styles.table },
            h('thead', null, h('tr', null,
              h('th', { style: styles.th }, t('time')),
              h('th', { style: styles.th }, t('form')),
              h('th', { style: styles.th }, t('status')),
              h('th', { style: styles.th }, t('family')),
              h('th', { style: styles.th }, t('reason')),
              h('th', { style: styles.th }, t('saved')),
              h('th', { style: styles.th }, t('latency')),
              h('th', { style: styles.th }, t('workdir')),
            )),
            h('tbody', null, recent.map((row, i) => h('tr', { key: `${row.ts}:${i}` },
              h('td', { style: styles.td }, fmtTime(row.ts)),
              h('td', { style: styles.td }, row.form),
              h('td', { style: styles.td }, row.status === 'applied' ? t('applied') : t('skipped')),
              h('td', { style: styles.td }, row.filter ? `${row.family || 'shell'} · ${row.filter}` : (row.family || '')),
              h('td', { style: styles.td }, row.reason || ''),
              h('td', { style: styles.td }, row.savedTokens ? fmtNumber(row.savedTokens) : ''),
              h('td', { style: styles.td }, `${Math.round(row.latencyMs || 0)}ms`),
              h('td', { style: styles.td }, row.workdir || ''),
            ))),
          ))
      const overviewView = !overview ? null : h('div', { style: styles.box },
        ledgerOk ? null : h('div', { style: styles.bad }, t('ledgerError')),
        h('div', { style: styles.cards },
          h(StatCard, { t, label: t('prefixApplied'), value: totals.prefixApplied }),
          h(StatCard, { t, label: t('prefixSkipped'), value: totals.prefixSkipped }),
          h(StatCard, { t, label: t('prefixSaved'), value: (overview.ledger && overview.ledger.totalSavedTokens) || 0 }),
          h(StatCard, { t, label: t('pipeApplied'), value: totals.pipeApplied }),
          h(StatCard, { t, label: t('pipeSkipped'), value: totals.pipeSkipped }),
          h(StatCard, { t, label: t('pipeOriginal'), value: totals.pipeOriginal }),
          h(StatCard, { t, label: t('pipeCompressed'), value: totals.pipeCompressed }),
          h(StatCard, { t, label: t('pipeSaved'), value: totals.pipeSaved }),
          h(StatCard, { t, label: t('pipeRatio'), value: totals.pipeOriginal > 0 ? `${Math.round((totals.pipeSaved / totals.pipeOriginal) * 100)}%` : '—' }),
        ),
        h('div', { style: styles.sectionTitle }, t('dayChart')),
        h('div', { style: styles.bars },
          last14.map((day) => {
            const pipe = (day && day.pipe) || {}
            const saved = Number(pipe.savedTokens) || 0
            return h('div', { key: day.date, style: styles.barCol, title: `${day.date}: ${saved} / ${Number(pipe.applied) || 0}` },
            h('div', { style: { ...styles.bar, height: `${Math.round((saved / maxSaved) * 48)}px`, opacity: saved > 0 ? 1 : 0.25 } }),
            h('span', { style: styles.barLabel }, day.date.slice(5)),
          ) }),
        ),
        h('div', { style: { display: 'flex', gap: '24px', flexWrap: 'wrap' } },
          h('div', { style: { minWidth: '180px', flex: '1 1 220px' } },
            h('div', { style: styles.sectionTitle }, `${t('skipReasons')} · prefix`),
            push(overview.skipReasons && overview.skipReasons.prefix)),
          h('div', { style: { minWidth: '180px', flex: '1 1 220px' } },
            h('div', { style: styles.sectionTitle }, `${t('skipReasons')} · pipe`),
            push(overview.skipReasons && overview.skipReasons.pipe)),
        ),
        h('div', { style: { display: 'flex', gap: '24px', flexWrap: 'wrap' } },
          h('div', { style: { minWidth: '180px', flex: '1 1 220px' } },
            h('div', { style: styles.sectionTitle }, `${t('families')} · prefix`),
            push(overview.families && overview.families.prefix)),
          h('div', { style: { minWidth: '180px', flex: '1 1 220px' } },
            h('div', { style: styles.sectionTitle }, `${t('families')} · pipe`),
            push(overview.families && overview.families.pipe)),
        ),
      )
      return h('section', { style: styles.box },
        h('div', null,
          h('div', { style: styles.title }, t('statsTitle')),
          h('p', { style: styles.note }, t('statsNote')),
        ),
        h('div', { style: styles.rowInline },
          h('span', { style: styles.label }, t('statusLabel')),
          h('span', { style: styles.message }, st ? statusText : '…'),
          h('button', {
            type: 'button',
            style: { ...styles.btn, ...(detecting || typeof detect !== 'function' ? styles.disabled : {}) },
            disabled: detecting || typeof detect !== 'function',
            onClick: detectNow,
          }, detecting ? t('detecting') : t('detect')),
          h('button', { type: 'button', style: { ...styles.btn, ...(busy ? styles.disabled : {}) }, disabled: busy, onClick: load }, busy ? t('refreshing') : t('refresh')),
        ),
        error ? h('div', { style: styles.bad }, error) : null,
        !overview ? h('div', { style: styles.message }, busy ? t('loading') : t('empty')) : h('div', { style: styles.box },
          h('div', { style: styles.rowInline },
            h('button', { type: 'button', style: { ...styles.btn, ...(isEvents ? {} : styles.btnPrimary) }, onClick: () => setTab('overview') }, t('tabOverview')),
            h('button', { type: 'button', style: { ...styles.btn, ...(isEvents ? styles.btnPrimary : {}) }, onClick: () => setTab('events') }, t('tabEvents')),
          ),
          isEvents ? eventsView : overviewView,
        ),
      )
    }

    function RtkIcon({ size = 16, active = false }) {
      const s = Number(size) || 16
      return h('svg', {
        width: s, height: s, viewBox: '0 0 24 24', fill: 'none', role: 'img', 'aria-hidden': 'true',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { opacity: active === false ? 0.8 : 1 },
      },
        h('path', { d: 'M4 6h16' }),
        h('path', { d: 'M4 12h10' }),
        h('path', { d: 'M4 18h6' }),
        h('path', { d: 'M15 12l5 3-5 3z' }),
      )
    }

    // --------------------------------------------------------------- wiring
    const injectedSettings = (ctx, settings) => () => ({
      hooks: { settings },
      save: (draft) => persistDraft(settings, draft),
      readStatus: () => callRemote(ctx, 'status'),
      readOverview: () => callRemote(ctx, 'overview'),
      detect: () => callRemote(ctx, 'detect'),
    })

    const injectedStats = (ctx) => () => ({
      refresh: () => callRemote(ctx, 'overview'),
      refreshStatus: () => callRemote(ctx, 'status'),
      detect: () => callRemote(ctx, 'detect'),
    })

    async function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-rtk: labels')
      const t = ctx.locale.bind(NS)
      const settings = ctx.configForms.get(ROW_ID)

      // Mount our Host stats namespace; failure leaves the UI usable (calls
      // report 'rtk/remote-unavailable' instead of blocking plugin activation).
      try {
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          await ctx.remote.$mount({ package: ID, descriptors: descriptorsFor() })
        } else {
          console.warn('[dsh-rtk] client remote service unavailable; stats page will report unavailable')
        }
      } catch (err) {
        console.warn('[dsh-rtk] failed to mount rtkStats remote:', String((err && err.message) || err))
      }

      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: ID,
        locale: NS,
        inject: injectedSettings(ctx, settings),
      }, Settings))
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: `${ID}#${ROW_ID}`,
        locale: NS,
        inject: injectedSettings(ctx, settings),
      }, Settings))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'rtk',
        order: 31,
        label: () => t('statsTitle'),
        locale: NS,
        inject: injectedStats(ctx),
      }, StatsSection))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'rtk',
        locale: NS,
      }, RtkIcon))
    }

    return {
      name: 'dsh-rtk',
      inject: ['slots', 'locale', 'configForms', 'remote'],
      apply,
      __internal: {
        dictionaries, descriptorsFor, draftFromSnapshot, draftToFields, parseDeny, persistDraft,
        statusSummary, todayTotals, formList, requestedForms, sumDays,
      },
    }
  },
})
