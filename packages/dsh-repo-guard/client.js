/**
 * Browser-side control for @caleee/dsh-repo-guard: a project switch shown in the plugin's
 * settings page (Plugins → Repo Guard bundle / plugin row). It edits the host plugin's
 * `enabledProjects` config (Settings → config-ledger backed) with workspace checkboxes,
 * a directory picker and instant save — no hand-editing of cordis config files.
 *
 * Loaded by the DSH client module loader: window.__ModuleLoader__.load({ id, factory }).
 */
window.__ModuleLoader__.load({
  id: '@caleee/dsh-repo-guard',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useRef, useState } = React

    const ID = '@caleee/dsh-repo-guard'
    const ROW_ID = 'dsh-repo-guard'
    const NS = 'repo-guard'

    const dictionaries = {
      en: {
        title: 'repo-guard project switch',
        note: 'Only enabled projects and their subdirectories load the repo_guard tool, the bundled skill, the write guard and the snapshot reminder. Other projects stay completely silent. Everything is off by default.',
        workspaces: 'Workspaces',
        other: 'Other enabled directories',
        add: 'Add project directory…',
        remove: 'Remove',
        empty: 'No workspaces yet.',
        loading: 'Loading configuration…',
        unavailable: 'Configuration is unavailable.',
        readonly: 'This configuration is read-only (managed by a higher-level configuration).',
        saving: 'Saving…',
        saved: 'Saved',
        already: 'Already enabled.',
        saveFailed: 'Save failed. Please retry.',
        pickFailed: 'Could not open the directory picker. Please retry.',
      },
      zh: {
        title: 'repo-guard 项目开关',
        note: '只有启用的项目及其子目录会加载 repo_guard 工具、内置 skill、写入守卫和快照提醒；其他项目完全静默。默认全部关闭。',
        workspaces: '工作区',
        other: '其他已启用目录',
        add: '添加项目目录…',
        remove: '移除',
        empty: '还没有任何工作区。',
        loading: '正在读取配置…',
        unavailable: '暂时无法读取配置。',
        readonly: '当前配置只读（由上层配置托管）。',
        saving: '保存中…',
        saved: '已保存',
        already: '已在启用范围内。',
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
      checkbox: { marginTop: '3px', width: '15px', height: '15px', flex: '0 0 auto', accentColor: 'var(--dsw-alias-brand-primary, #4d6bfe)', cursor: 'inherit' },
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

    /** Whether `target` is `base` itself or inside it (path-only; mirrors the host's normalization). */
    function isWithin(base, target) {
      const b = normalizeEntry(base)
      const t = normalizeEntry(target)
      if (!b || !t) return false
      if (b === t) return true
      const sep = b.includes('\\') && !b.includes('/') ? '\\' : '/'
      const prefix = b.endsWith(sep) ? b : b + sep
      return t.startsWith(prefix)
    }

    function withProjectAdded(list, path) {
      const p = normalizeEntry(path)
      if (!p) return list
      // Already enabled by an ancestor or identical entry: nothing to add.
      if (list.some((entry) => isWithin(entry, p))) return list
      // If the new entry is a parent of existing entries, keep the explicit children as well;
      // they are harmless and the user may remove the parent later.
      return [...list, p]
    }

    /** Remove entries equal to `path` or ancestors of it (what makes the checkbox checked). */
    function withProjectRemoved(list, path) {
      const p = normalizeEntry(path)
      if (!p) return list
      return list.filter((entry) => !isWithin(entry, p))
    }

    function Settings({ view, useSettings, useWorkspaces, pick, save, t }) {
      const snapshot = useSettings((value) => value)
      const workspaces = useWorkspaces((value) => value)
      const [busy, setBusy] = useState(false)
      const [picking, setPicking] = useState(false)
      const [message, setMessage] = useState('')
      // Synchronous guards: React state updates are async, so two clicks in the same tick would
      // otherwise both read the same `projects` snapshot and the second save would drop the first.
      const busyRef = useRef(false)
      const pickingRef = useRef(false)

      const status = snapshot?.status ?? 'loading'
      const writable = snapshot?.writable !== false
      const projects = normalizeList(snapshot?.value?.enabledProjects)
      const items = Array.isArray(workspaces?.items) ? workspaces.items : []
      const canEdit = status === 'ready' && writable && !busy && !picking

      const commit = useCallback((next) => {
        if (busyRef.current || pickingRef.current) return
        busyRef.current = true
        setBusy(true)
        setMessage('saving')
        Promise.resolve()
          .then(() => save(next))
          .then((accepted) => setMessage(accepted ? 'saved' : 'saveFailed'))
          .catch(() => setMessage('saveFailed'))
          .finally(() => { busyRef.current = false; setBusy(false) })
      }, [save])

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
            return new Promise((resolve) => {
              busyRef.current = true
              setBusy(true)
              setMessage('saving')
              Promise.resolve()
                .then(() => save(next))
                .then((accepted) => setMessage(accepted ? 'saved' : 'saveFailed'))
                .catch(() => setMessage('saveFailed'))
                .finally(() => { busyRef.current = false; setBusy(false); resolve() })
            })
          })
          .catch(() => setMessage('pickFailed'))
          .finally(() => { pickingRef.current = false; setPicking(false) })
      }, [projects, pick, save])

      // Row details fall back to the summary view only when the row has no description;
      // keep it to a one-liner instead of rendering the whole form inside a <p>.
      if (view === 'summary') return h('span', null, t('title'))

      const extraEntries = projects.filter((entry) => !items.some((item) => {
        const p = normalizeEntry(item?.path)
        return p && isWithin(entry, p)
      }))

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

      const rows = items.map((item) => {
        const path = normalizeEntry(item?.path)
        const checked = !!path && projects.some((entry) => isWithin(entry, path))
        const label = item?.title || path || item?.workspaceId || ''
        const toggle = () => {
          if (!canEdit || !path) return
          const next = checked ? withProjectRemoved(projects, path) : withProjectAdded(projects, path)
          commit(next)
        }
        return h('label', { key: `ws:${item?.workspaceId ?? path}`, style: { ...styles.row, ...(canEdit ? {} : styles.disabled) } },
          h('input', { type: 'checkbox', style: styles.checkbox, checked, disabled: !canEdit, onChange: toggle }),
          h('span', { style: styles.rowText },
            h('span', { style: styles.rowTitle }, label),
            path && label !== path ? h('span', { style: styles.rowPath }, path) : null,
          ),
        )
      })

      const extras = extraEntries.map((entry) => h('div', { key: `ex:${entry}`, style: { ...styles.row, cursor: 'default' } },
        h('span', { style: styles.rowText },
          h('span', { style: styles.rowPath }, entry),
        ),
        h('button', {
          type: 'button', style: { ...styles.remove, ...(canEdit ? {} : styles.disabled) },
          disabled: !canEdit,
          onClick: () => { if (canEdit) commit(projects.filter((p) => p !== entry)) },
        }, t('remove')),
      ))

      return h('section', { style: styles.box },
        header,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: styles.section }, t('workspaces')),
          rows.length > 0
            ? h('div', { style: styles.list }, rows)
            : h('div', { style: styles.message }, t('empty')),
        ),
        extraEntries.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: styles.section }, t('other')),
            h('div', { style: styles.list }, extras),
          )
          : null,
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
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-repo-guard: labels')
      const settings = ctx.configForms.get(ROW_ID)
      const injected = () => ({
        hooks: {
          settings,
          workspaces: ctx.workspaces.list,
        },
        save: (next) => settings.set('enabledProjects', next),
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

    return { name: 'dsh-repo-guard', inject, apply }
  },
})
