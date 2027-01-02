/**
 * Browser-side control for @caleee/dsh-project-steward: project switch shown in the
 * plugin's settings page (Plugins → project-steward bundle / plugin row). It edits the host
 * plugin's `enabledProjects` config (Settings → config-ledger backed) as an explicit list of
 * directories. A configured directory enables that project and every subdirectory under it;
 * existing tracked agent files are never changed by the switch. Git inclusion of individual
 * agent files is configured per project in `.agents/steward.json` and synced to `.gitignore`
 * by the plugin's `project_steward` tool.
 *
 * Loaded by the DSH client module loader: window.__ModuleLoader__.load({ id, factory }).
 */
window.__ModuleLoader__.load({
  id: '@caleee/dsh-project-steward',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useRef, useState } = React

    const ID = '@caleee/dsh-project-steward'
    const ROW_ID = 'dsh-project-steward'
    const NS = 'project-steward'

    const dictionaries = {
      en: {
        title: 'project-steward projects',
        note: 'Only projects enabled here expose the project_steward / project_plan tools, the bundled skill and resume-context injection. Everything is off by default. Git inclusion of agent files (AGENTS.md, .agents/plans, .agents/skills, .agents/knowledge, .agents/steward.json) is configured per project in .agents/steward.json; existing tracked files stay tracked.',
        workspaces: 'Workspaces (check to enable)',
        other: 'Additional enabled directories',
        add: 'Add project directory…',
        remove: 'Remove',
        empty: 'No workspaces yet.',
        loading: 'Loading configuration…',
        unavailable: 'Configuration is unavailable.',
        readonly: 'This configuration is read-only (managed by a higher-level configuration).',
        saving: 'Saving…',
        saved: 'Saved',
        already: 'That directory (or an ancestor) is already enabled.',
        coveredBy: 'Enabled by the parent directory entry:',
        saveFailed: 'Save failed. Please retry.',
        pickFailed: 'Could not open the directory picker. Please retry.',
      },
      zh: {
        title: 'project-steward 启用的项目',
        note: '只有在此勾选的项目才会暴露 project_steward / project_plan 工具、内置 skill 与续作上下文注入；默认全部关闭。agent 系列文件的 Git 纳入策略在每个项目的 .agents/steward.json 中配置；已被 Git 跟踪的文件保持跟踪。',
        workspaces: '工作区（勾选即启用）',
        other: '额外启用的目录',
        add: '添加项目目录…',
        remove: '移除',
        empty: '还没有任何工作区。',
        loading: '正在读取配置…',
        unavailable: '暂时无法读取配置。',
        readonly: '当前配置只读（由上层配置托管）。',
        saving: '保存中…',
        saved: '已保存',
        already: '该目录（或其祖先目录）已经启用。',
        coveredBy: '由上层目录条目启用：',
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
      checkbox: { marginTop: '3px', flex: '0 0 auto' },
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

    function isWithin(base, target) {
      const b = normalizeEntry(base)
      const t = normalizeEntry(target)
      if (!b || !t) return false
      if (b === t) return true
      return t.startsWith(b.endsWith('/') || b.endsWith('\\') ? b : `${b}/`) || t.startsWith(`${b}\\`)
    }

    function coveringEntry(list, path) {
      const p = normalizeEntry(path)
      if (!p) return ''
      const exact = list.find((entry) => normalizeEntry(entry) === p)
      if (exact) return normalizeEntry(exact)
      const covering = list.find((entry) => isWithin(entry, p))
      return covering ? normalizeEntry(covering) : ''
    }

    function hasCoveringEntry(list, path) {
      return Boolean(coveringEntry(list, path))
    }

    function withRepoAdded(list, path) {
      const p = normalizeEntry(path)
      if (!p || hasCoveringEntry(list, p)) return list
      return [...list, p]
    }

    function withRepoRemoved(list, path) {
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
      const busyRef = useRef(false)
      const pickingRef = useRef(false)

      const status = snapshot?.status ?? 'loading'
      const writable = snapshot?.writable !== false
      const projects = normalizeList(snapshot?.value?.enabledProjects)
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
            const next = withRepoAdded(projects, path)
            if (next.length === projects.length) {
              setMessage('already')
              return
            }
            return persist(next)
          })
          .catch(() => setMessage('pickFailed'))
          .finally(() => { pickingRef.current = false; setPicking(false) })
      }, [projects, pick, persist])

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
        const covering = coveringEntry(projects, path)
        const checked = Boolean(covering)
        const coveredByParent = checked && covering !== path
        const label = item?.title || path || item?.workspaceId || ''
        const toggle = () => {
          if (!canEdit || !path || coveredByParent) return
          commit(checked ? withRepoRemoved(projects, path) : withRepoAdded(projects, path))
        }
        const disabled = !canEdit || !path || coveredByParent
        return h('label', { key: `ws:${item?.workspaceId ?? path}`, style: { ...styles.row, ...(disabled ? styles.disabled : {}) } },
          h('input', {
            type: 'checkbox',
            checked,
            disabled,
            style: styles.checkbox,
            title: coveredByParent ? `${t('coveredBy')} ${covering}` : undefined,
            onChange: toggle,
          }),
          h('span', { style: styles.rowText },
            h('span', { style: styles.rowTitle }, label),
            path && label !== path ? h('span', { style: styles.rowPath }, path) : null,
            coveredByParent ? h('span', { style: styles.rowPath }, `${t('coveredBy')} ${covering}`) : null,
          ),
        )
      })

      const configuredRows = projects
        .filter((entry) => !items.some((item) => normalizeEntry(item?.path) === normalizeEntry(entry)))
        .map((entry) => h('div', { key: `cfg:${entry}`, style: { ...styles.row, cursor: 'default' } },
          h('span', { style: styles.rowText },
            h('span', { style: styles.rowPath }, entry),
          ),
          h('button', {
            type: 'button', style: { ...styles.remove, ...(canEdit ? {} : styles.disabled) },
            disabled: !canEdit,
            onClick: () => { if (canEdit) commit(withRepoRemoved(projects, entry)) },
          }, t('remove')),
        ))

      return h('section', { style: styles.box },
        header,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: styles.section }, t('workspaces')),
          workspaceRows.length > 0
            ? h('div', { style: styles.list }, workspaceRows)
            : h('div', { style: styles.message }, t('empty')),
        ),
        configuredRows.length > 0
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: styles.section }, t('other')),
            h('div', { style: styles.list }, configuredRows),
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
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-project-steward: labels')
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

    return { name: 'dsh-project-steward', inject, apply }
  },
})
