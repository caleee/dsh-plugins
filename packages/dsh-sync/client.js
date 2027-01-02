/**
 * DSH Sync client UI.
 *
 * Registers:
 *  - the settings card (plugins.bundle.config + plugins.row.config), editing the
 *    plugin's own config through the Host configForms mirror;
 *  - a settings page (settings.section id 'sync') for status, manual sync,
 *    export/import, passphrase lock, conflicts, Git token and LAN pairing.
 */
window.__ModuleLoader__.load({
  id: '@caleee/dsh-sync',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const ID = '@caleee/dsh-sync'
    const ROW_ID = 'dsh-sync'
    const NS = 'sync'
    const REMOTE_NAMESPACE = 'dshSync'
    const REMOTE_SERVICE = `remote:${REMOTE_NAMESPACE}`

    const METHODS = [
      'status', 'probeChannels', 'lock', 'generateLanCode', 'lanPeers', 'unpairLan', 'clearGitToken',
      'syncNow', 'exportBundle', 'importBundle', 'unlock', 'applyPendingCredentials',
      'pairLan', 'resolveConflict', 'resolveAllConflicts', 'setGitToken',
    ]
    const WITH_INPUT = new Set([
      'syncNow', 'exportBundle', 'importBundle', 'unlock', 'applyPendingCredentials',
      'pairLan', 'resolveConflict', 'resolveAllConflicts', 'setGitToken',
    ])

    function descriptorsFor() {
      // The browser bundle is shipped as plain JS, so it carries hand-written
      // strict codecs instead of generated Zod schemas. The gateway only
      // requires the strict shape for mounted contributions; invocation sends
      // the argument object as-is and decodes the unary result as-is.
      const codec = (method, part) => ({
        mode: 'strict',
        typeSymbol: `${ID}#${REMOTE_NAMESPACE}/${method}:${part}`,
        create: () => ({ parse: (value) => value }),
      })
      return METHODS.map((method) => ({
        id: `${ID}#${REMOTE_NAMESPACE}/${method}`,
        service: REMOTE_NAMESPACE,
        namespace: REMOTE_NAMESPACE,
        method,
        invocation: { kind: 'direct' },
        parameters: WITH_INPUT.has(method)
          ? [{ name: 'input', wire: 'input', source: 'json', codec: codec(method, 'input') }]
          : [],
        result: codec(method, 'result'),
      }))
    }

    /** Unwrap both the transport RemoteResult and the Host service's own {ok,value}. */
    function unwrapRemote(res) {
      if (res && typeof res === 'object' && typeof res.ok === 'boolean') {
        if (!res.ok) return { ok: false, error: res.error ?? { message: 'remote call failed' } }
        const inner = res.value
        if (inner && typeof inner === 'object' && typeof inner.ok === 'boolean' && ('value' in inner || 'error' in inner)) {
          return inner.ok ? { ok: true, value: inner.value } : { ok: false, error: inner.error ?? { message: 'remote call failed' } }
        }
        return { ok: true, value: inner }
      }
      return { ok: true, value: res }
    }

    function callRemote(ctx, method, input) {
      return new Promise((resolve) => {
        const ns = typeof ctx.get === 'function' ? ctx.get(REMOTE_SERVICE) : undefined
        if (!ns || typeof ns[method] !== 'function') {
          resolve({ ok: false, error: { code: 'dsh-sync/remote-unavailable', message: 'dshSync remote is not mounted' } })
          return
        }
        Promise.resolve()
          .then(() => (WITH_INPUT.has(method) ? ns[method](input ?? {}) : ns[method]()))
          .then((res) => resolve(unwrapRemote(res)))
          .catch((err) => resolve({ ok: false, error: { code: 'dsh-sync/remote-error', message: String((err && err.message) || err) } }))
      })
    }

    // ----------------------------------------------------------- fields
    const FIELD_KEYS = [
      'profiles', 'workspaceId', 'autoSync', 'autoSyncIntervalSec', 'localIntervalSec', 'encryptConfig',
      'credentialsEnabled', 'credentialRefs', 'credentialRecords',
      'gitEnabled', 'gitRemoteUrl', 'gitBranch', 'gitAuth', 'gitIdentityFile',
      'sshEnabled', 'sshTarget', 'sshRemoteDir', 'sshIdentityFile', 'sshPort',
      'lanEnabled', 'lanPort', 'lanDiscoveryPort', 'lanName', 'exportDir',
    ]
    const CLIENT_DEFAULTS = {
      profiles: ['desktop'], workspaceId: '', autoSync: false, autoSyncIntervalSec: 30, localIntervalSec: 30,
      encryptConfig: false, credentialsEnabled: false, credentialRefs: [], credentialRecords: [],
      gitEnabled: false, gitRemoteUrl: '', gitBranch: 'dsh-sync', gitAuth: 'auto', gitIdentityFile: '',
      sshEnabled: false, sshTarget: '', sshRemoteDir: '~/.dsh-sync', sshIdentityFile: '', sshPort: 22,
      lanEnabled: false, lanPort: 53821, lanDiscoveryPort: 53822, lanName: '', exportDir: '',
    }

    function splitList(text) {
      const out = []
      for (const raw of String(text ?? '').split(/[\n,]+/)) {
        const item = raw.trim()
        if (item && !out.includes(item)) out.push(item)
      }
      return out
    }
    function clampInt(value, fallback, min = 0, max = 65535) {
      const num = Number(value)
      if (!Number.isFinite(num)) return fallback
      return Math.max(min, Math.min(max, Math.trunc(num)))
    }
    function draftFromSnapshot(value) {
      const v = { ...CLIENT_DEFAULTS, ...(value ?? {}) }
      return {
        profiles: (v.profiles ?? []).join(', '),
        workspaceId: v.workspaceId ?? '',
        autoSync: Boolean(v.autoSync),
        autoSyncIntervalSec: v.autoSyncIntervalSec ?? 30,
        localIntervalSec: v.localIntervalSec ?? 30,
        encryptConfig: Boolean(v.encryptConfig),
        credentialsEnabled: Boolean(v.credentialsEnabled),
        credentialRefs: (v.credentialRefs ?? []).join('\n'),
        credentialRecords: (v.credentialRecords ?? []).join('\n'),
        gitEnabled: Boolean(v.gitEnabled),
        gitRemoteUrl: v.gitRemoteUrl ?? '',
        gitBranch: v.gitBranch ?? 'dsh-sync',
        gitAuth: v.gitAuth ?? 'auto',
        gitIdentityFile: v.gitIdentityFile ?? '',
        sshEnabled: Boolean(v.sshEnabled),
        sshTarget: v.sshTarget ?? '',
        sshRemoteDir: v.sshRemoteDir ?? '~/.dsh-sync',
        sshIdentityFile: v.sshIdentityFile ?? '',
        sshPort: v.sshPort ?? 22,
        lanEnabled: Boolean(v.lanEnabled),
        lanPort: v.lanPort ?? 53821,
        lanDiscoveryPort: v.lanDiscoveryPort ?? 53822,
        lanName: v.lanName ?? '',
        exportDir: v.exportDir ?? '',
      }
    }
    function draftToFields(draft) {
      return {
        profiles: splitList(draft.profiles).filter((p) => /^[A-Za-z0-9._-]+$/.test(p) && p !== '.' && p !== '..'),
        workspaceId: String(draft.workspaceId ?? '').trim(),
        autoSync: Boolean(draft.autoSync),
        autoSyncIntervalSec: clampInt(draft.autoSyncIntervalSec, 30, 1, 86400),
        localIntervalSec: clampInt(draft.localIntervalSec, 30, 5, 86400),
        encryptConfig: Boolean(draft.encryptConfig),
        credentialsEnabled: Boolean(draft.credentialsEnabled),
        credentialRefs: splitList(draft.credentialRefs),
        credentialRecords: splitList(draft.credentialRecords),
        gitEnabled: Boolean(draft.gitEnabled),
        gitRemoteUrl: String(draft.gitRemoteUrl ?? '').trim(),
        gitBranch: String(draft.gitBranch ?? '').trim() || 'dsh-sync',
        gitAuth: ['auto', 'token', 'ssh', 'none'].includes(draft.gitAuth) ? draft.gitAuth : 'auto',
        gitIdentityFile: String(draft.gitIdentityFile ?? '').trim(),
        sshEnabled: Boolean(draft.sshEnabled),
        sshTarget: String(draft.sshTarget ?? '').trim(),
        sshRemoteDir: String(draft.sshRemoteDir ?? '').trim() || '~/.dsh-sync',
        sshIdentityFile: String(draft.sshIdentityFile ?? '').trim(),
        sshPort: clampInt(draft.sshPort, 22, 1, 65535),
        lanEnabled: Boolean(draft.lanEnabled),
        lanPort: clampInt(draft.lanPort, 53821, 0, 65535),
        lanDiscoveryPort: clampInt(draft.lanDiscoveryPort, 53822, 0, 65535),
        lanName: String(draft.lanName ?? '').trim(),
        exportDir: String(draft.exportDir ?? '').trim(),
      }
    }
    function sameJson(a, b) { return JSON.stringify(a) === JSON.stringify(b) }

    /** Persist only fields whose sanitized value differs from the Host snapshot. */
    async function persistDraft(settings, draft) {
      const snap = settings.getSnapshot()
      const value = (snap && snap.value) || {}
      const next = draftToFields(draft)
      for (const key of FIELD_KEYS) {
        if (!sameJson(value[key], next[key])) {
          if (!(await settings.set(key, next[key]))) return false
        }
      }
      return true
    }

    // ----------------------------------------------------------- dictionaries
    const dictionaries = {
      zh: {
        title: 'DSH 配置同步',
        note: '把 profile 配置、AGENTS.md、skills 与可选凭据同步到你自己的私有 Git 仓库、SSH 主机或局域网设备，也可导出同步包在新环境导入。不含会话正文与设备绑定记录。',
        loading: '加载中…',
        unavailable: '此 DSH 配置未暴露插件设置。',
        readonly: '当前配置只读，无法保存。',
        save: '保存', saving: '保存中…', saveDone: '已保存', saveFailed: '保存失败，请重试', dirty: '有未保存的修改', reset: '撤销未保存修改',
        sectionBasic: '基础', sectionCredentials: '凭据', sectionGit: 'Git 仓库', sectionSsh: 'SSH 主机', sectionLan: '局域网', sectionExport: '导出目录',
        f_profiles: '同步的 profile（逗号分隔）', f_workspaceId: '工作区同步 ID（未登录时跨设备需填同一值）',
        f_autoSync: '后台自动同步（开启即表示接受自动推送）', f_autoSyncIntervalSec: '自动同步间隔（秒）', f_localIntervalSec: '本地变更监听去抖（秒）',
        f_encryptConfig: '整包加密配置（需口令，可避免明文密钥被扫描拒绝）',
        f_credentialsEnabled: '同步凭据（.credentials.yaml 引用与白名单记录，客户端加密）',
        f_credentialRefs: '同步的凭据引用（allowlist，每行一个）', f_credentialRecords: '同步的凭据记录前缀（allowlist，每行一个）',
        f_gitEnabled: '启用 Git 仓库通道', f_gitRemoteUrl: '远端地址（https:// 或 git@host:repo.git）', f_gitBranch: '分支',
        f_gitAuth: 'Git 认证方式', f_gitIdentityFile: 'SSH 私钥文件（git 用，可留空）',
        f_sshEnabled: '启用通用 SSH 文件通道', f_sshTarget: 'SSH 目标（user@host）', f_sshRemoteDir: 'SSH 远端目录',
        f_sshIdentityFile: 'SSH 私钥文件（可留空）', f_sshPort: 'SSH 端口',
        f_lanEnabled: '启用局域网托管（本机作为源）', f_lanPort: '局域网 HTTP 端口（0 = 随机）', f_lanDiscoveryPort: '局域网发现端口（0 = 随机）',
        f_lanName: '局域网设备名', f_exportDir: '导出目录（留空用默认 exports）',
        hintProfiles: '只同步这些 profile 的配置文件与依赖清单，不复制 node_modules。', hintWorkspaceId: '未登录时留空会随机生成；多台未登录设备想互相同步请填同一个值。',
        hintEncrypt: '整包加密时所有参与同步的设备都需要输入同一口令；未加密且扫描到明文密钥时会拒绝同步。', hintCredentials: '凭据默认不同步；开启后需要口令解锁，设备绑定记录与登录态不会被选中。',
        hintGitAuth: 'token 认证需要先在同步页设置一次令牌（存在 DSH 凭据库）；ssh 认证使用系统 git 的 SSH 密钥。', hintExportDir: '导出默认写入 <DSH_HOME>/dsh-sync/exports。',
        gitAuthAuto: '自动', gitAuthToken: 'Token（HTTPS）', gitAuthSsh: 'SSH 密钥', gitAuthNone: '无认证',
        secTitle: '配置同步', secNote: '私有 Git 仓库 / SSH 主机 / 局域网 P2P / 本地导出导入。所有通道均由界面配置，未配置不可用。',
        refresh: '刷新状态', refreshing: '刷新中…', syncNow: '立即同步', syncing: '同步中…', probe: '检测通道', probing: '检测中…',
        statusTitle: '当前状态', namespace: '同步分区', namespaceSource: '分区来源', deviceId: '设备 ID', locked: '口令状态', yes: '已解锁', no: '未解锁',
        conflicts: '未解决冲突', pendingCreds: '待应用凭据', lanInfo: '局域网托管', lanInfoPaired: '已配对', lanInfoNoPair: '未配对', channels: '通道状态',
        chanNotConfigured: '未配置', chanConfigured: '可用', chanLast: '最近同步', chanNone: '从未同步', statusUnknown: '状态未知',
        syncTitle: '手动同步', syncDone: '同步完成', conflictsTitle: '冲突处理', noConflicts: '没有未解决的冲突。',
        useLocal: '采用本地', useRemote: '采用远端', useRecommended: '采用推荐', resolveAll: '全部按推荐处理', conflictsHint: '冲突不会覆盖本地文件；选择本地会保留本地版本并在下次同步推送，选择远端会应用远端版本。',
        exportTitle: '导出同步包', exportNow: '导出为新环境导入包', exporting: '导出中…', exportDone: '已导出：',
        importTitle: '从同步包导入', importFile: '选择同步包（.dshsync.gz）', noFile: '未选择文件', importMode: '合并方式', modeMerge: '保留本地并三方合并（merge）', modeOverwrite: '用同步包覆盖选中文件（overwrite）',
        importPassphrase: '同步包口令（如有）', applyCredentials: '导入时同时应用包内凭据', overwriteCredentials: '覆盖本机已有的同名凭据（默认保留本机值）', importNow: '导入', importing: '导入中…', importDone: '导入完成', importConflicts: '导入产生冲突，请处理：',
        credTitle: '口令与凭据', passphrase: '同步口令', passphrasePlaceholder: '输入口令（scrypt + AES-256-GCM）', unlock: '解锁', locking: '解锁中…', lock: '锁定', lockingDone: '已锁定',
        applyPending: '应用随包下发的凭据', applying: '应用中…', applied: '凭据已应用', noPending: '当前没有待应用的凭据。', credHint: '口令仅保存在当前 Host 进程内存中，不会写入配置或状态文件。同步包内凭据始终单独加密。',
        gitTitle: 'Git 令牌', gitToken: '访问令牌（写入 DSH 凭据库，不进入配置）', tokenPlaceholder: 'token', setToken: '设置令牌', settingToken: '设置中…', clearToken: '清除令牌', tokenSet: '令牌已保存', tokenCleared: '令牌已清除', tokenHint: 'Git 远端地址与认证方式在上方设置卡片中配置。',
        lanTitle: '局域网配对', lanDesc: '同一局域网内：一台设备启用局域网托管并生成配对码，另一台设备选择它并输入配对码。仅局域网直连，不依赖公网服务。',
        genCode: '生成配对码', generating: '生成中…', code: '一次性配对码（XXXX-XXXX，10 分钟有效）', codePlaceholder: 'XXXX-XXXX', codeGenerated: '配对码已生成（仅本机可见，10 分钟内有效，用一次即失效）：',
        peers: '发现的设备', noPeers: '还没有发现设备', refreshPeers: '刷新设备', pair: '配对', pairManual: '手动连接', host: '主机地址', port: '端口', pairing: '配对中…', paired: '配对成功', unpair: '取消配对', pairCodeHint: '配对码只用于首次配对（连续失败 5 次会暂时锁定）：成功后宿主记住本机公钥，之后自动免码同步；配对码不会明文发送，也不进入同步包。',
        okPrefix: '完成', errorPrefix: '失败：', busy: '请稍候…',
      },
      en: {
        title: 'DSH config sync',
        note: 'Sync profile config, AGENTS.md, skills and optional credentials to your own private Git repo, SSH host or LAN devices, and export a bundle for a new environment. Session transcripts and device-bound records are never included.',
        loading: 'Loading…',
        unavailable: 'This DSH configuration does not expose plugin settings.',
        readonly: 'Configuration is read-only; cannot save.',
        save: 'Save', saving: 'Saving…', saveDone: 'Saved', saveFailed: 'Save failed, please retry', dirty: 'Unsaved changes', reset: 'Discard unsaved changes',
        sectionBasic: 'Basics', sectionCredentials: 'Credentials', sectionGit: 'Git repository', sectionSsh: 'SSH host', sectionLan: 'LAN', sectionExport: 'Export directory',
        f_profiles: 'Profiles to sync (comma separated)', f_workspaceId: 'Workspace sync ID (same value on devices when not signed in)',
        f_autoSync: 'Background auto sync (enabling accepts automatic pushes)', f_autoSyncIntervalSec: 'Auto sync interval (seconds)', f_localIntervalSec: 'Local change watcher debounce (seconds)',
        f_encryptConfig: 'Encrypt the whole config bundle (needs passphrase; avoids plaintext-secret refusal)',
        f_credentialsEnabled: 'Sync credentials (.credentials.yaml refs + allowlisted records, client-side encrypted)',
        f_credentialRefs: 'Credential refs to sync (allowlist, one per line)', f_credentialRecords: 'Credential record prefixes to sync (allowlist, one per line)',
        f_gitEnabled: 'Enable Git repository channel', f_gitRemoteUrl: 'Remote URL (https:// or git@host:repo.git)', f_gitBranch: 'Branch',
        f_gitAuth: 'Git auth mode', f_gitIdentityFile: 'SSH private key file (for git, optional)',
        f_sshEnabled: 'Enable generic SSH file channel', f_sshTarget: 'SSH target (user@host)', f_sshRemoteDir: 'SSH remote directory',
        f_sshIdentityFile: 'SSH private key file (optional)', f_sshPort: 'SSH port',
        f_lanEnabled: 'Enable LAN hosting (this device is the source)', f_lanPort: 'LAN HTTP port (0 = random)', f_lanDiscoveryPort: 'LAN discovery port (0 = random)',
        f_lanName: 'LAN device name', f_exportDir: 'Export directory (empty = default exports)',
        hintProfiles: 'Only config files and dependency manifests of these profiles sync; node_modules is never copied.', hintWorkspaceId: 'When empty a random ID is generated; set the same value on unsigned devices that should sync together.',
        hintEncrypt: 'Every device in an encrypted sync needs the same passphrase; unencrypted bundles with plaintext secrets are refused.', hintCredentials: 'Credentials are off by default; enabling them needs an unlocked passphrase. Device-bound records and login state are never selected.',
        hintGitAuth: 'Token auth needs a token set on the sync page first (stored in DSH credentials); SSH auth uses your system git SSH keys.', hintExportDir: 'Exports default to <DSH_HOME>/dsh-sync/exports.',
        gitAuthAuto: 'Auto', gitAuthToken: 'Token (HTTPS)', gitAuthSsh: 'SSH key', gitAuthNone: 'None',
        secTitle: 'Config sync', secNote: 'Private Git repo / SSH host / LAN P2P / local export-import. Every channel is configured in the UI and stays off until configured.',
        refresh: 'Refresh status', refreshing: 'Refreshing…', syncNow: 'Sync now', syncing: 'Syncing…', probe: 'Probe channels', probing: 'Probing…',
        statusTitle: 'Current status', namespace: 'Namespace', namespaceSource: 'Namespace source', deviceId: 'Device ID', locked: 'Passphrase', yes: 'Unlocked', no: 'Locked',
        conflicts: 'Unresolved conflicts', pendingCreds: 'Pending credentials', lanInfo: 'LAN hosting', lanInfoPaired: 'Paired', lanInfoNoPair: 'Not paired', channels: 'Channels',
        chanNotConfigured: 'Not configured', chanConfigured: 'Available', chanLast: 'Last sync', chanNone: 'Never synced', statusUnknown: 'Status unknown',
        syncTitle: 'Manual sync', syncDone: 'Sync finished', conflictsTitle: 'Conflicts', noConflicts: 'No unresolved conflicts.',
        useLocal: 'Use local', useRemote: 'Use remote', useRecommended: 'Use recommended', resolveAll: 'Resolve all as recommended', conflictsHint: 'Conflicts never overwrite local files silently. Choosing local keeps your version and pushes it on the next sync; choosing remote applies the remote version.',
        exportTitle: 'Export bundle', exportNow: 'Export bundle for a new environment', exporting: 'Exporting…', exportDone: 'Exported: ',
        importTitle: 'Import bundle', importFile: 'Choose bundle (.dshsync.gz)', noFile: 'No file selected', importMode: 'Merge mode', modeMerge: 'Keep local + three-way merge (merge)', modeOverwrite: 'Overwrite selected files with bundle (overwrite)',
        importPassphrase: 'Bundle passphrase (if any)', applyCredentials: 'Apply credentials from the bundle on import', overwriteCredentials: 'Overwrite existing local credentials (local values kept by default)', importNow: 'Import', importing: 'Importing…', importDone: 'Import finished', importConflicts: 'Import produced conflicts, resolve them: ',
        credTitle: 'Passphrase & credentials', passphrase: 'Sync passphrase', passphrasePlaceholder: 'Passphrase (scrypt + AES-256-GCM)', unlock: 'Unlock', locking: 'Unlocking…', lock: 'Lock', lockingDone: 'Locked',
        applyPending: 'Apply credentials from the bundle', applying: 'Applying…', applied: 'Credentials applied', noPending: 'No pending credentials.', credHint: 'The passphrase only lives in this Host process memory and is never written to config or state files. Bundle credentials are always encrypted separately.',
        gitTitle: 'Git token', gitToken: 'Access token (stored in DSH credentials, never in config)', tokenPlaceholder: 'token', setToken: 'Set token', settingToken: 'Setting…', clearToken: 'Clear token', tokenSet: 'Token saved', tokenCleared: 'Token cleared', tokenHint: 'The Git remote URL and auth mode are configured in the settings card above.',
        lanTitle: 'LAN pairing', lanDesc: 'On the same LAN: one device hosts and generates a pairing code; the other picks it and enters the code. Direct LAN only, no public service.',
        genCode: 'Generate pairing code', generating: 'Generating…', code: 'One-time pairing code (XXXX-XXXX, valid 10 minutes)', codePlaceholder: 'XXXX-XXXX', codeGenerated: 'Pairing code generated (local only, valid 10 minutes, single use): ',
        peers: 'Discovered devices', noPeers: 'No devices discovered yet', refreshPeers: 'Refresh devices', pair: 'Pair', pairManual: 'Connect manually', host: 'Host', port: 'Port', pairing: 'Pairing…', paired: 'Paired', unpair: 'Unpair', pairCodeHint: 'The code is only for first-time pairing (locked temporarily after 5 failed attempts): the host remembers this device\'s public key, then syncs without a code. The code is never sent in plaintext or included in bundles.',
        okPrefix: 'Done', errorPrefix: 'Failed: ', busy: 'Please wait…',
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
      input: { width: '100%', maxWidth: '300px', padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', fontSize: '12px' },
      textarea: { width: '100%', maxWidth: '420px', minHeight: '60px', padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', fontSize: '12px', fontFamily: 'var(--dsw-font-mono, monospace)' },
      select: { padding: '4px 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'var(--dsw-alias-bg-input, transparent)', color: 'inherit', fontSize: '12px' },
      check: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px' },
      buttons: { display: 'flex', alignItems: 'center', gap: '10px', marginTop: '8px', flexWrap: 'wrap' },
      btn: { padding: '5px 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', background: 'transparent', color: 'inherit', fontSize: '12px', cursor: 'pointer' },
      btnPrimary: { padding: '5px 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-accent-primary, #3b82f6)', background: 'var(--dsw-alias-accent-primary, #3b82f6)', color: '#fff', fontSize: '12px', cursor: 'pointer', fontWeight: 500 },
      disabled: { opacity: 0.5, cursor: 'not-allowed' },
      message: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary, inherit)' },
      good: { fontSize: '12px', color: 'var(--dsw-alias-status-success, #16a34a)' },
      bad: { fontSize: '12px', color: 'var(--dsw-alias-status-danger, #dc2626)' },
      cards: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '8px' },
      card: { border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: '8px', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: '2px' },
      cardLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary, inherit)', opacity: 0.8 },
      cardValue: { fontSize: '13px', fontWeight: 600, wordBreak: 'break-all' },
      panel: { border: '1px solid var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: '8px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' },
      conflict: { border: '1px dashed var(--dsw-alias-border-l2, #d0d5dd)', borderRadius: '6px', padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' },
    }

    // ----------------------------------------------------------- settings card
    function Settings({ view, useSettings, save, t }) {
      const snapshot = useSettings((value) => value)
      const status = snapshot?.status ?? 'loading'
      const writable = snapshot?.writable !== false
      const [draft, setDraft] = useState(() => draftFromSnapshot(snapshot?.value))
      const [busy, setBusy] = useState(false)
      const [message, setMessage] = useState('')
      const busyRef = useRef(false)
      const dirty = useMemo(
        () => !sameJson(draftToFields(draft), draftToFields(draftFromSnapshot(snapshot?.value))),
        [draft, snapshot?.value],
      )

      useEffect(() => {
        if (snapshot?.value && !dirty && !busyRef.current) setDraft(draftFromSnapshot(snapshot.value))
      }, [snapshot?.value])

      if (view === 'summary') return h('span', null, t('title'))
      const header = h('div', null,
        h('div', { style: styles.title }, t('title')),
        h('p', { style: styles.note }, t('note')),
      )
      if (status === 'loading') return h('section', { style: styles.box }, header, h('div', { style: styles.message }, t('loading')))
      if (status !== 'ready') return h('section', { style: styles.box }, header, h('div', { style: styles.message }, t('unavailable')))

      const canEdit = writable && !busy
      const set = (patch) => { setDraft((prev) => ({ ...prev, ...patch })); setMessage('') }
      const commit = () => {
        if (busyRef.current || !writable) return
        busyRef.current = true
        setBusy(true)
        setMessage('saving')
        Promise.resolve()
          .then(() => save(draft))
          .then((accepted) => setMessage(accepted ? 'saveDone' : 'saveFailed'))
          .catch(() => setMessage('saveFailed'))
          .finally(() => { busyRef.current = false; setBusy(false) })
      }
      const discard = () => { setDraft(draftFromSnapshot(snapshot?.value)); setMessage('') }

      const textRow = (field, labelKey, hintKey) => h('div', { style: styles.row },
        h('label', { style: styles.label }, t(labelKey)),
        h('input', {
          type: 'text', value: draft[field] ?? '', disabled: !canEdit, style: styles.input,
          onChange: (event) => set({ [field]: event.target.value }),
        }),
        hintKey ? h('div', { style: styles.hint }, t(hintKey)) : null,
      )
      const textAreaRow = (field, labelKey) => h('div', { style: styles.row },
        h('label', { style: styles.label }, t(labelKey)),
        h('textarea', {
          value: draft[field] ?? '', disabled: !canEdit, style: styles.textarea,
          onChange: (event) => set({ [field]: event.target.value }),
        }),
      )
      const numberRow = (field, labelKey, min, max) => h('div', { style: styles.row },
        h('label', { style: styles.label }, t(labelKey)),
        h('input', {
          type: 'number', min, max, step: 1, value: draft[field], disabled: !canEdit, style: styles.input,
          onChange: (event) => set({ [field]: event.target.value }),
        }),
      )
      const checkRow = (field, labelKey, hintKey) => h('div', { style: styles.row },
        h('label', { style: styles.check },
          h('input', {
            type: 'checkbox', checked: Boolean(draft[field]), disabled: !canEdit,
            onChange: (event) => set({ [field]: event.target.checked }),
          }),
          h('span', null, t(labelKey)),
        ),
        hintKey ? h('div', { style: styles.hint }, t(hintKey)) : null,
      )

      return h('section', { style: styles.box },
        header,
        h('div', { style: styles.sectionTitle }, t('sectionBasic')),
        textRow('profiles', 'f_profiles', 'hintProfiles'),
        h('div', { style: styles.row },
          h('label', { style: styles.label }, t('f_workspaceId')),
          h('input', {
            type: 'text', value: draft.workspaceId, disabled: !canEdit, style: styles.input,
            onChange: (event) => set({ workspaceId: event.target.value }),
          }),
          h('div', { style: styles.hint }, t('hintWorkspaceId')),
        ),
        checkRow('autoSync', 'f_autoSync'),
        h('div', { style: styles.rowInline },
          numberRow('autoSyncIntervalSec', 'f_autoSyncIntervalSec', 1, 86400),
          numberRow('localIntervalSec', 'f_localIntervalSec', 5, 86400),
        ),
        checkRow('encryptConfig', 'f_encryptConfig', 'hintEncrypt'),

        h('div', { style: styles.sectionTitle }, t('sectionCredentials')),
        checkRow('credentialsEnabled', 'f_credentialsEnabled', 'hintCredentials'),
        textAreaRow('credentialRefs', 'f_credentialRefs'),
        textAreaRow('credentialRecords', 'f_credentialRecords'),

        h('div', { style: styles.sectionTitle }, t('sectionGit')),
        checkRow('gitEnabled', 'f_gitEnabled'),
        textRow('gitRemoteUrl', 'f_gitRemoteUrl'),
        textRow('gitBranch', 'f_gitBranch'),
        h('div', { style: styles.row },
          h('label', { style: styles.label }, t('f_gitAuth')),
          h('select', {
            value: draft.gitAuth, disabled: !canEdit, style: styles.select,
            onChange: (event) => set({ gitAuth: event.target.value }),
          },
            ['auto', 'token', 'ssh', 'none'].map((value) => h('option', { key: value, value }, t({
              auto: 'gitAuthAuto', token: 'gitAuthToken', ssh: 'gitAuthSsh', none: 'gitAuthNone',
            }[value]))),
          ),
          h('div', { style: styles.hint }, t('hintGitAuth')),
        ),
        textRow('gitIdentityFile', 'f_gitIdentityFile'),

        h('div', { style: styles.sectionTitle }, t('sectionSsh')),
        checkRow('sshEnabled', 'f_sshEnabled'),
        textRow('sshTarget', 'f_sshTarget'),
        textRow('sshRemoteDir', 'f_sshRemoteDir'),
        textRow('sshIdentityFile', 'f_sshIdentityFile'),
        numberRow('sshPort', 'f_sshPort', 1, 65535),

        h('div', { style: styles.sectionTitle }, t('sectionLan')),
        checkRow('lanEnabled', 'f_lanEnabled'),
        h('div', { style: styles.rowInline },
          numberRow('lanPort', 'f_lanPort', 0, 65535),
          numberRow('lanDiscoveryPort', 'f_lanDiscoveryPort', 0, 65535),
        ),
        textRow('lanName', 'f_lanName'),

        h('div', { style: styles.sectionTitle }, t('sectionExport')),
        textRow('exportDir', 'f_exportDir', 'hintExportDir'),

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

    // ----------------------------------------------------------- sync page
    function formatChannel(name, info) {
      if (!info) return name
      const last = info.lastSyncAt ? new Date(info.lastSyncAt).toLocaleString() : ''
      const raw = info.lastError
      const text = typeof raw === 'string' ? raw : String(raw?.code ?? raw?.message ?? '').trim() || 'error'
      const err = raw ? ` !${text}` : ''
      return `${name}${last ? ` · ${last}` : ''}${err}`
    }

    function summarizeSync(value) {
      const results = (value && value.results) || []
      if (!results.length) return 'no channels configured'
      return results.map((r) => {
        if (r.ok === false) return `${r.channel}: ${r.error?.code ?? 'failed'} ${r.error?.message ?? ''}`.trim()
        const parts = [r.channel, r.status ?? 'ok']
        if (r.direction) parts.push(r.direction)
        if (r.conflicts && r.conflicts.length) parts.push(`conflicts=${r.conflicts.length}`)
        if (r.push && r.push.ok === false) parts.push(`push=${r.push.error?.code ?? 'failed'}`)
        return parts.join(' ')
      }).join(' | ')
    }

    function toBase64(buffer) {
      const bytes = new Uint8Array(buffer)
      let binary = ''
      const chunk = 0x8000
      for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
      }
      return btoa(binary)
    }

    function SyncSection({ call, t }) {
      const [status, setStatus] = useState(null)
      const [statusError, setStatusError] = useState('')
      const [busy, setBusy] = useState('')
      const [note, setNote] = useState(null)
      const [passphrase, setPassphrase] = useState('')
      const [importPass, setImportPass] = useState('')
      const [importMode, setImportMode] = useState('merge')
      const [applyCreds, setApplyCreds] = useState(true)
      const [overwriteCreds, setOverwriteCreds] = useState(false)
      const [importFile, setImportFile] = useState(null)
      const [token, setToken] = useState('')
      const [lanCode, setLanCode] = useState('')
      const [peers, setPeers] = useState([])
      const [pairHost, setPairHost] = useState('')
      const [pairPort, setPairPort] = useState('')
      const [pairCode, setPairCode] = useState('')
      const aliveRef = useRef(true)

      const refresh = useCallback(() => {
        Promise.resolve()
          .then(() => call('status'))
          .then((res) => {
            if (!aliveRef.current) return
            if (res && res.ok) { setStatus(res.value); setStatusError('') }
            else setStatusError(res?.error?.message || t('statusUnknown'))
          })
          .catch((err) => { if (aliveRef.current) setStatusError(String((err && err.message) || err)) })
      }, [call, t])

      useEffect(() => {
        aliveRef.current = true
        refresh()
        return () => { aliveRef.current = false }
      }, [refresh])

      const run = useCallback((method, input, describe) => {
        if (busy) return
        setBusy(method)
        setNote(null)
        Promise.resolve()
          .then(() => call(method, input))
          .then((res) => {
            if (!aliveRef.current) return
            if (res && res.ok) {
              const value = res.value
              setNote({ kind: 'good', text: describe ? describe(value) : `${t('okPrefix')}` })
              if (method === 'generateLanCode' && value && value.code) setLanCode(value.code)
              if (method === 'lanPeers') setPeers((value && value.peers) || [])
              if (method === 'unlock') setPassphrase('')
              if (method === 'setGitToken') setToken('')
              if (method === 'pairLan') setPairCode('')
            } else {
              const err = (res && res.error) || {}
              setNote({ kind: 'bad', text: `${t('errorPrefix')}${err.code ? `${err.code}: ` : ''}${err.message ?? ''}` })
            }
          })
          .catch((err) => { if (aliveRef.current) setNote({ kind: 'bad', text: `${t('errorPrefix')}${String((err && err.message) || err)}` }) })
          .finally(() => {
            if (!aliveRef.current) return
            setBusy('')
            refresh()
          })
      }, [busy, call, refresh, t])

      const pickFile = (event) => {
        const file = event && event.target && event.target.files && event.target.files[0]
        if (!file) { setImportFile(null); return }
        Promise.resolve(file.arrayBuffer())
          .then((buffer) => { if (aliveRef.current) setImportFile({ name: file.name, base64: toBase64(buffer) }) })
          .catch((err) => { if (aliveRef.current) setNote({ kind: 'bad', text: `${t('errorPrefix')}${String((err && err.message) || err)}` }) })
      }

      const header = h('div', null,
        h('div', { style: styles.title }, t('secTitle')),
        h('p', { style: styles.note }, t('secNote')),
      )
      const noteView = note ? h('div', { style: note.kind === 'good' ? styles.good : styles.bad }, note.text) : null
      const btn = (label, onClick, { primary = false, disabled = false } = {}) => h('button', {
        type: 'button', disabled,
        style: { ...(primary ? styles.btnPrimary : styles.btn), ...(disabled ? styles.disabled : {}) },
        onClick,
      }, label)

      if (!status) {
        return h('section', { style: styles.box }, header, statusError ? h('div', { style: styles.bad }, statusError) : h('div', { style: styles.message }, t('loading')))
      }

      const conflicts = status.conflicts || []
      const channels = status.channels || {}
      const lan = status.lan || {}
      const cfg = status.config || {}

      const statusCards = h('div', { style: styles.cards },
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('namespace')), h('div', { style: styles.cardValue }, status.namespace)),
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('namespaceSource')), h('div', { style: styles.cardValue }, status.namespaceSource)),
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('deviceId')), h('div', { style: styles.cardValue }, status.deviceId)),
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('locked')), h('div', { style: styles.cardValue }, status.locked ? t('no') : t('yes'))),
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('conflicts')), h('div', { style: styles.cardValue }, String(conflicts.length))),
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('pendingCreds')), h('div', { style: styles.cardValue }, status.pendingCredentials ? `${status.pendingCredentials.refs + status.pendingCredentials.records}` : '0')),
        h('div', { style: styles.card }, h('div', { style: styles.cardLabel }, t('lanInfo')), h('div', { style: styles.cardValue }, `${lan.hosting ? `${t('yes')}${lan.httpPort ? ` :${lan.httpPort}` : ''}` : t('no')}${lan.paired ? ` · ${t('lanInfoPaired')}` : ''}`)),
      )

      const channelView = h('div', { style: styles.row },
        h('div', { style: styles.label }, t('channels')),
        ...['git', 'ssh', 'lan'].map((name) => h('div', { key: name, style: styles.hint }, formatChannel(name, channels[name]))),
        (cfg.gitEnabled === false && cfg.sshEnabled === false && !cfg.lanEnabled && !lan.paired)
          ? h('div', { style: styles.hint }, `${t('gitTitle')} / SSH / LAN: ${t('chanNotConfigured')}`)
          : null,
        h('div', { style: styles.rowInline },
          btn(busy === 'syncNow' ? t('syncing') : t('syncNow'), () => run('syncNow', {}, (value) => `${t('syncDone')}: ${summarizeSync(value)}`), { primary: true, disabled: Boolean(busy) }),
          btn(busy === 'probeChannels' ? t('probing') : t('probe'), () => run('probeChannels', {}, (value) => {
            const rows = (value && value.channels) || []
            return rows.map((r) => `${r.channel}: ${r.configured ? t('chanConfigured') : t('chanNotConfigured')}`).join(' | ') || t('okPrefix')
          }), { disabled: Boolean(busy) }),
        ),
      )

      const conflictsView = conflicts.length === 0
        ? h('div', { style: styles.row },
          h('div', { style: styles.sectionTitle }, t('conflictsTitle')),
          h('div', { style: styles.hint }, t('noConflicts')),
        )
        : h('div', { style: styles.panel },
          h('div', { style: styles.sectionTitle }, `${t('conflictsTitle')} (${conflicts.length})`),
          h('div', { style: styles.hint }, t('conflictsHint')),
          ...conflicts.map((item) => h('div', { key: item.id, style: styles.conflict },
            h('div', { style: styles.label }, item.path),
            h('div', { style: styles.hint }, `${new Date(item.mtimeLocal || 0).toLocaleString()} ↔ ${new Date(item.mtimeRemote || 0).toLocaleString()} · ${item.recommended ?? ''}`),
            h('div', { style: styles.rowInline },
              btn(t('useLocal'), () => run('resolveConflict', { id: item.id, choice: 'local' }, () => t('okPrefix')), { disabled: Boolean(busy) }),
              btn(t('useRemote'), () => run('resolveConflict', { id: item.id, choice: 'remote' }, () => t('okPrefix')), { disabled: Boolean(busy) }),
              btn(t('useRecommended'), () => run('resolveConflict', { id: item.id, choice: 'recommended' }, () => t('okPrefix')), { disabled: Boolean(busy) }),
            ),
          )),
          btn(t('resolveAll'), () => run('resolveAllConflicts', { choice: 'recommended' }, () => t('okPrefix')), { disabled: Boolean(busy) }),
        )

      const passphraseView = h('div', { style: styles.panel },
        h('div', { style: styles.sectionTitle }, t('credTitle')),
        h('div', { style: styles.rowInline },
          h('input', {
            type: 'password', value: passphrase, disabled: Boolean(busy), placeholder: t('passphrasePlaceholder'), style: styles.input,
            onChange: (event) => setPassphrase(event.target.value),
          }),
          btn(busy === 'unlock' ? t('locking') : t('unlock'), () => run('unlock', { passphrase }, () => t('yes')), { primary: true, disabled: Boolean(busy) || !passphrase }),
          btn(t('lock'), () => run('lock', {}, () => t('lockingDone')), { disabled: Boolean(busy) || Boolean(status.locked) }),
        ),
        h('div', { style: styles.hint }, t('credHint')),
        status.pendingCredentials
          ? h('div', { style: styles.rowInline },
            h('span', { style: styles.message }, `${t('pendingCreds')}: ${status.pendingCredentials.refs + status.pendingCredentials.records}`),
            btn(busy === 'applyPendingCredentials' ? t('applying') : t('applyPending'), () => run('applyPendingCredentials', {}, () => t('applied')), { disabled: Boolean(busy) }),
          )
          : h('div', { style: styles.hint }, t('noPending')),
      )

      const exportImportView = h('div', { style: styles.panel },
        h('div', { style: styles.rowInline },
          h('button', {
            type: 'button', disabled: Boolean(busy),
            style: { ...styles.btn, ...(busy ? styles.disabled : {}) },
            onClick: () => run('exportBundle', {}, (value) => `${t('exportDone')}${value.file}`),
          }, busy === 'exportBundle' ? t('exporting') : t('exportNow')),
          h('span', { style: styles.hint }, t('exportTitle')),
        ),
        h('div', { style: styles.sectionTitle }, t('importTitle')),
        h('div', { style: styles.rowInline },
          h('input', { type: 'file', accept: '.gz,.dshsync.gz,application/gzip', disabled: Boolean(busy), onChange: pickFile }),
          h('span', { style: styles.hint }, importFile ? importFile.name : t('noFile')),
        ),
        h('div', { style: styles.row },
          h('label', { style: styles.label }, t('importMode')),
          h('select', { value: importMode, disabled: Boolean(busy), style: styles.select, onChange: (event) => setImportMode(event.target.value) },
            h('option', { value: 'merge' }, t('modeMerge')),
            h('option', { value: 'overwrite' }, t('modeOverwrite')),
          ),
        ),
        h('div', { style: styles.rowInline },
          h('input', {
            type: 'password', value: importPass, disabled: Boolean(busy), placeholder: t('importPassphrase'), style: styles.input,
            onChange: (event) => setImportPass(event.target.value),
          }),
        ),
        h('label', { style: styles.check },
          h('input', { type: 'checkbox', checked: applyCreds, disabled: Boolean(busy), onChange: (event) => setApplyCreds(event.target.checked) }),
          h('span', null, t('applyCredentials')),
        ),
        h('label', { style: styles.check },
          h('input', { type: 'checkbox', checked: overwriteCreds, disabled: Boolean(busy) || !applyCreds, onChange: (event) => setOverwriteCreds(event.target.checked) }),
          h('span', null, t('overwriteCredentials')),
        ),
        h('div', { style: styles.rowInline },
          btn(busy === 'importBundle' ? t('importing') : t('importNow'), () => run('importBundle', {
            contentBase64: importFile ? importFile.base64 : undefined,
            mode: importMode,
            passphrase: importPass || undefined,
            applyCredentials: applyCreds,
            overwrite: overwriteCreds,
          }, (value) => (value && value.status === 'conflicts' ? `${t('importConflicts')}${(value.conflicts || []).length}` : t('importDone'))), { primary: true, disabled: Boolean(busy) || !importFile }),
        ),
      )

      const gitView = h('div', { style: styles.panel },
        h('div', { style: styles.sectionTitle }, t('gitTitle')),
        h('div', { style: styles.hint }, t('tokenHint')),
        h('div', { style: styles.rowInline },
          h('input', {
            type: 'password', value: token, disabled: Boolean(busy), placeholder: t('tokenPlaceholder'), style: styles.input,
            onChange: (event) => setToken(event.target.value),
          }),
          btn(busy === 'setGitToken' ? t('settingToken') : t('setToken'), () => run('setGitToken', { token }, () => t('tokenSet')), { disabled: Boolean(busy) || !token }),
          btn(t('clearToken'), () => run('clearGitToken', {}, () => t('tokenCleared')), { disabled: Boolean(busy) }),
        ),
      )

      const lanView = h('div', { style: styles.panel },
        h('div', { style: styles.sectionTitle }, t('lanTitle')),
        h('div', { style: styles.hint }, t('lanDesc')),
        h('div', { style: styles.rowInline },
          btn(busy === 'generateLanCode' ? t('generating') : t('genCode'), () => run('generateLanCode', {}, (value) => `${t('codeGenerated')}${value.code}`), { disabled: Boolean(busy) }),
          btn(busy === 'lanPeers' ? t('refreshing') : t('refreshPeers'), () => run('lanPeers', {}, (value) => `${t('peers')}: ${(value.peers || []).length}`), { disabled: Boolean(busy) }),
        ),
        lanCode ? h('div', { style: styles.cardValue }, lanCode) : null,
        h('div', { style: styles.row },
          h('div', { style: styles.label }, t('peers')),
          peers.length === 0
            ? h('div', { style: styles.hint }, t('noPeers'))
            : h('div', { style: styles.row },
              ...peers.map((peer) => h('div', { key: peer.deviceId, style: styles.rowInline },
                h('span', { style: styles.message }, `${peer.name} · ${peer.host}:${peer.port}`),
                btn(t('pair'), () => run('pairLan', { host: peer.host, port: peer.port, code: pairCode || lanCode }, () => t('paired')), { disabled: Boolean(busy) || !(pairCode || lanCode) }),
              )),
            ),
        ),
        h('div', { style: styles.sectionTitle }, t('pairManual')),
        h('div', { style: styles.hint }, t('pairCodeHint')),
        h('div', { style: styles.rowInline },
          h('input', { type: 'text', value: pairHost, disabled: Boolean(busy), placeholder: t('host'), style: styles.input, onChange: (event) => setPairHost(event.target.value) }),
          h('input', { type: 'text', value: pairPort, disabled: Boolean(busy), placeholder: t('port'), style: styles.input, onChange: (event) => setPairPort(event.target.value) }),
          h('input', { type: 'text', value: pairCode, disabled: Boolean(busy), placeholder: t('codePlaceholder'), style: styles.input, onChange: (event) => setPairCode(event.target.value) }),
        ),
        h('div', { style: styles.rowInline },
          btn(busy === 'pairLan' ? t('pairing') : t('pair'), () => run('pairLan', { host: pairHost, port: Number(pairPort), code: pairCode || lanCode }, (value) => `${t('paired')}: ${value.peer?.host ?? ''}:${value.peer?.port ?? ''}`), { primary: true, disabled: Boolean(busy) || !pairHost || !pairPort || !(pairCode || lanCode) }),
          btn(t('unpair'), () => run('unpairLan', {}, () => t('okPrefix')), { disabled: Boolean(busy) || !lan.paired }),
        ),
      )

      return h('section', { style: styles.box },
        header,
        h('div', { style: styles.rowInline },
          btn(busy === 'status' ? t('refreshing') : t('refresh'), refresh, { disabled: Boolean(busy) }),
        ),
        statusError ? h('div', { style: styles.bad }, statusError) : null,
        noteView,
        statusCards,
        channelView,
        passphraseView,
        conflictsView,
        exportImportView,
        gitView,
        lanView,
      )
    }

    function SyncIcon({ size = 16, active = false }) {
      const s = Number(size) || 16
      return h('svg', {
        width: s, height: s, viewBox: '0 0 24 24', fill: 'none', role: 'img', 'aria-hidden': 'true',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { opacity: active === false ? 0.8 : 1 },
      },
        h('path', { d: 'M4 8h13l-3-3' }),
        h('path', { d: 'M20 16H7l3 3' }),
      )
    }

    // ----------------------------------------------------------- wiring
    const injectedSettings = (settings) => () => ({
      hooks: { settings },
      save: (draft) => persistDraft(settings, draft),
    })
    const injectedSection = (ctx) => () => ({
      call: (method, input) => callRemote(ctx, method, input),
    })

    async function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-sync: labels')
      const t = ctx.locale.bind(NS)
      const settings = ctx.configForms.get(ROW_ID)
      try {
        if (ctx.remote && typeof ctx.remote.$mount === 'function') {
          await ctx.remote.$mount({ package: ID, descriptors: descriptorsFor() })
        } else {
          console.warn('[dsh-sync] client remote service unavailable; sync page will report unavailable')
        }
      } catch (err) {
        console.warn('[dsh-sync] failed to mount dshSync remote:', String((err && err.message) || err))
      }

      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config', key: ID, locale: NS,
        inject: injectedSettings(settings),
      }, Settings))
      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config', key: `${ID}#${ROW_ID}`, locale: NS,
        inject: injectedSettings(settings),
      }, Settings))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section', id: 'sync', order: 33, label: () => t('secTitle'), locale: NS,
        inject: injectedSection(ctx),
      }, SyncSection))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon', id: 'sync', locale: NS,
      }, SyncIcon))
    }

    return {
      name: 'dsh-sync',
      inject: ['slots', 'locale', 'configForms', 'remote'],
      apply,
      __internal: {
        dictionaries, descriptorsFor, callRemote, unwrapRemote, draftFromSnapshot, draftToFields, formatChannel,
        persistDraft, splitList, clampInt, summarizeSync, toBase64,
      },
    }
  },
})
