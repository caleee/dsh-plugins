/**
 * Browser-side control for @caleee/dsh-commit-message: a repository switch shown in the
 * plugin's settings page (Plugins → commit-message bundle / plugin row). It edits the host
 * plugin's `pushRepos` config (Settings → config-ledger backed) as an explicit list of
 * configured directories: workspaces are quick-add choices, while only the entries shown in
 * the "push-enabled directories" list are saved. The host resolves each entry to its git
 * repository root, so the UI never claims that a workspace is (or is not) effectively enabled
 * based on path containment: a subdirectory enables its repository, and a parent directory
 * does not enable nested independent repositories. No hand-editing of cordis config files.
 *
 * Loaded by the DSH client module loader: window.__ModuleLoader__.load({ id, factory }).
 */
window.__ModuleLoader__.load({
  id: '@caleee/dsh-commit-message',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useRef, useState } = React

    const ID = '@caleee/dsh-commit-message'
    const ROW_ID = 'dsh-commit-message'
    const NS = 'commit-message'

    const dictionaries = {
      en: {
        title: 'commit-message push after commit',
        note: 'Only the directories listed below are used. The host resolves each entry to the git repository that contains it: a repository subdirectory enables that repository, while a parent directory does not enable nested independent repositories. Everything is off by default; the commit-message skill is always available.',
        workspaces: 'Workspaces (add a path to the push list)',
        configured: 'Push-enabled directories (exact configured entries)',
        configuredEmpty: 'No push-enabled directories yet; automatic push is off everywhere.',
        addWorkspace: 'Add',
        added: 'Added',
        add: 'Add repository directory…',
        remove: 'Remove',
        empty: 'No workspaces yet.',
        loading: 'Loading configuration…',
        unavailable: 'Configuration is unavailable.',
        readonly: 'This configuration is read-only (managed by a higher-level configuration).',
        saving: 'Saving…',
        saved: 'Saved',
        already: 'That exact directory is already in the push list.',
        saveFailed: 'Save failed. Please retry.',
        pickFailed: 'Could not open the directory picker. Please retry.',
      },
      zh: {
        title: 'commit-message 提交后自动推送',
        note: '只有下方列出的目录会生效。宿主会把每个条目解析为所在 git 仓库的根目录：配置仓库子目录会启用该仓库，配置父目录不会启用内部的独立嵌套仓库。默认全部关闭；提交规范 skill 始终可用。',
        workspaces: '工作区（点击“添加”把路径加入推送列表）',
        configured: '已启用的推送目录（配置中的原始条目）',
        configuredEmpty: '尚未配置推送目录，所有仓库都不会自动推送。',
        addWorkspace: '添加',
        added: '已添加',
        add: '添加仓库目录…',
        remove: '移除',
        empty: '还没有任何工作区。',
        loading: '正在读取配置…',
        unavailable: '暂时无法读取配置。',
        readonly: '当前配置只读（由上层配置托管）。',
        saving: '保存中…',
        saved: '已保存',
        already: '该目录已在推送列表中。',
        saveFailed: '保存失败，请重试。',
        pickFailed: '无法打开目录选择器，请重试。',
      },
    }

    const styles = {
      box: {
        display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px',
        border: '1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))',
        borderRadius: '12px', background: 'var(--dsw-alias-bg-l1, transparent)',
        color: 'var(--dsw-alias-label-primary, inherit)',
      },
      title: { fontSize: '14px', fontWeight: 600, lineHeight: '20px' },
      note: { fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))', margin: '4px 0 0' },
      section: { fontSize: '12px', fontWeight: 500, color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))', margin: '4px 0 0' },
      list: { display: 'flex', flexDirection: 'column', gap: '2px' },
      row: {
        display: 'flex', alignItems: 'flex-start', gap: '10px', padding: '8px 4px',
        borderRadius: '8px', cursor: 'pointer',
      },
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
      message: { fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, rgba(128, 128, 128, 0.95))' },
      disabled: { opacity: 0.55, cursor: 'default' },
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

    // These operate on the exact raw entries stored in `pushRepos`. Git-root resolution
    // happens only on the host, so the client must not infer effective repository enablement
    // from path containment (a repo root and its subdirectories are not one-to-one).
    function hasEntry(list, path) {
      const p = normalizeEntry(path)
      return !!p && list.some((entry) => normalizeEntry(entry) === p)
    }

    function withEntryAdded(list, path) {
      const p = normalizeEntry(path)
      if (!p || hasEntry(list, p)) return list
      return [...list, p]
    }

    function withEntryRemoved(list, path) {
      const p = normalizeEntry(path)
      if (!p) return list
      return list.filter((entry) => normalizeEntry(entry) !== p)
    }

    function Settings({ view, useSettings, useWorkspaces, pick, save, t }) {
      const snapshot = useSettings((value) => value)
      const workspaces = useWorkspaces((value) => value)
      const [busy, setBusy] = useState(false)
      const [picking, setPicking] = useState(false)
      const [message, setMessage] = useState('')
      // Synchronous guards: React state updates are async, so two clicks in the same tick would
      // otherwise both read the same `repos` snapshot and the second save would drop the first.
      const busyRef = useRef(false)
      const pickingRef = useRef(false)

      const status = snapshot?.status ?? 'loading'
      const writable = snapshot?.writable !== false
      const repos = normalizeList(snapshot?.value?.pushRepos)
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const canEdit = status === 'ready' && writable && !busy && !picking

      const persist = useCallback((next) => {
        busyRef.current = true
        setBusy(true)
        setMessage('saving')
        return Promise.resolve()
          .then(() => save(next))
          .then((accepted) => setMessage(accepted ? 'saved' : 'saveFailed'))
          .catch(() => setMessage('saveFailed'))
          .finally(() => { busyRef.current = false; setBusy(false) })
      }, [save])

      const commit = useCallback((next) => {
        if (busyRef.current || pickingRef.current) return
        persist(next)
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
            const next = withEntryAdded(repos, path)
            if (next.length === repos.length) {
              setMessage('already')
              return
            }
            return persist(next)
          })
          .catch(() => setMessage('pickFailed'))
          .finally(() => { pickingRef.current = false; setPicking(false) })
      }, [repos, pick, persist])

      // Row details fall back to the summary view only when the row has no description;
      // keep it to a one-liner instead of rendering the whole form inside a <p>.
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

      // Workspace rows are quick-add choices, not effect indicators: the host resolves every
      // configured entry to its git root, so only the exact configured list below is shown.
      const workspaceRows = items.map((item) => {
        const path = normalizeEntry(item?.path)
        const already = hasEntry(repos, path)
        const label = item?.title || path || item?.workspaceId || ''
        const add = () => {
          if (!canEdit || !path || already) return
          commit(withEntryAdded(repos, path))
        }
        const disabled = !canEdit || !path || already
        return h('div', { key: `ws:${item?.workspaceId ?? path}`, style: { ...styles.row, ...(disabled ? styles.disabled : {}) } },
          h('span', { style: styles.rowText },
            h('span', { style: styles.rowTitle }, label),
            path && label !== path ? h('span', { style: styles.rowPath }, path) : null,
          ),
          h('button', {
            type: 'button', style: { ...styles.remove, ...(disabled ? styles.disabled : {}) },
            disabled,
            onClick: add,
          }, already ? t('added') : t('addWorkspace')),
        )
      })

      const configuredRows = repos.map((entry) => h('div', { key: `cfg:${entry}`, style: { ...styles.row, cursor: 'default' } },
        h('span', { style: styles.rowText },
          h('span', { style: styles.rowPath }, entry),
        ),
        h('button', {
          type: 'button', style: { ...styles.remove, ...(canEdit ? {} : styles.disabled) },
          disabled: !canEdit,
          onClick: () => { if (canEdit) commit(withEntryRemoved(repos, entry)) },
        }, t('remove')),
      ))

      return h('section', { style: styles.box },
        header,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: styles.section }, t('configured')),
          configuredRows.length > 0
            ? h('div', { style: styles.list }, configuredRows)
            : h('div', { style: styles.message }, t('configuredEmpty')),
        ),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: styles.section }, t('workspaces')),
          workspaceRows.length > 0
            ? h('div', { style: styles.list }, workspaceRows)
            : h('div', { style: styles.message }, t('empty')),
        ),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: { ...styles.button, ...(canEdit ? {} : styles.disabled) },
            disabled: !canEdit,
            onClick: addPicked,
          }, t('add')),
          message ? h('span', { style: styles.message }, t(message)) : null,
        ),
        writable ? null : h('div', { style: styles.message }, t('readonly')),
      )
    }

    const inject = ['slots', 'locale', 'configForms', 'workspaces', 'uiWorkspace']

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-commit-message: labels')
      const settings = ctx.configForms.get(ROW_ID)
      const injected = () => ({
        hooks: {
          settings,
          workspaces: ctx.workspaces.list,
        },
        save: (next) => settings.set('pushRepos', next),
        pick: () => ctx.uiWorkspace.pickDirectory(),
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

    return { name: 'dsh-commit-message', inject, apply }
  },
})
