# @caleee/dsh-sync 详细设计

## 1. 模块划分

| 文件 | 职责 |
| --- | --- |
| `lib.js` | 纯函数：范围选择、路径校验、哈希/清单、凭据过滤、密钥扫描、加密信封、同步包编解码、文件级三方合并。无 Cordis/DSH import，可直接单元测试 |
| `adapters.js` | 外部 I/O：`createRunner`（子进程缓冲执行）、Git 通道（`gh` 式 `git` 命令，token/ssh 认证）、通用 SSH 通道（远端 `sh` 脚本 + 锁目录 + rev 比对）、局域网通道（HTTP + UDP 发现 + X25519 配对 + AES-256-GCM 会话加密）、本地导入通道；并导出配对码生成/规范化工具 |
| `index.js` | Cordis 插件入口与同步引擎 `createSyncEngine`：配置 schema、命名空间解析、状态文件、冲突解决、凭据读写、自动同步定时器、16 个 RPC 方法、命令/事件接线 |
| `client.js` | 浏览器侧：`window.__ModuleLoader__.load` 模块定义、设置卡片（`plugins.bundle.config` / `plugins.row.config`）、Settings 同步页（`settings.section` + `settings.section.icon`）、字典（zh/en）、Remote 调用与数据清洗 |
| `cordis.patch.yml` | 向 profile 插入 `id: dsh-sync`、`name: '@caleee/dsh-sync'` |

打包通过 `exports` 暴露 `.`、`./client`、`./package.json`、`./locale/*.json`、`./icon`；`dsh.client.inject` 注入 `@deepseek-ai/dsh-api-gateway`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-plugin-manager`、`@deepseek-ai/dsh-client-ui-settings`。除 `@deepseek-ai/schemastery`（peer）外无 npm 依赖；仅按需调用系统 `git` 与 `ssh`。

## 2. 同步范围

### 2.1 白名单

- 顶层文件：`settings.yaml`、`AGENTS.md`。
- `skills/**`：递归（排除 §2.2 的目录与文件）。
- `profiles/<configured-profile>/{package.json,cordis.patch.yml,pnpm-workspace.yaml}`，只针对 `profiles` 配置里列出的 profile。

### 2.2 排除

- 目录：`.git`、`node_modules`、`sessions`、`attachments`、`cache`、`logs`、`storages`、`integrations`、`dsh-market`、`dsh-runtimes`、`ds-harness-remote`、`.dsh-market`、`.plugin-manager`、`dsh-sync`。
- 文件名：`.credentials.yaml`、`.env`、`pnpm-lock.yaml`。
- 符号链接不跟随；仅普通文件。

### 2.3 限额

单文件 8 MiB、整包解压前 64 MiB、文件数 1000。超限分别返回 `file-too-large`、`bundle-too-large`、`too-many-files`。

## 3. 同步包格式（`dsh-sync/1`）

gzip 压缩的 UTF-8 JSON（`encodeBundle` / `decodeBundle`），外层字段：

```jsonc
{
  "format": "dsh-sync/1",
  "manifest": {
    "namespace": "a-…",            // 或 w-…
    "deviceId": "…",
    "rev": "…",                    // 见下
    "parentRev": "…|null",
    "createdAt": 1767…,
    "credentialsSha": "…"          // 可选，凭据摘要
  },
  "encrypted": false,              // true 表示 payload 为加密信封
  "payload": { "files": { "rel": { "data": "<base64>", "mtime": 0, "sha256": "…", "size": 0 } } },
  "credentials": { "encrypted": true, "salt": "…", "iv": "…", "tag": "…", "data": "…" }
}
```

- `rev = sha256(FORMAT + stableStringify(manifestMeta))`，其中 `manifestMeta` 是文件元数据（排序后 path→{sha256,size,mtime}）与凭据摘要；`computeRev` 在 `lib.js`。
- 加密（`encryptBuffer` / `decryptBuffer`）：scrypt（N=16384, r=8, p=1, maxmem=64 MiB）由口令派生 32 字节密钥；salt 16 字节、IV 12 字节随机；AES-256-GCM；AAD = `dsh-sync/1|<purpose>|<namespace>|<rev>`，purpose 区分 `payload` / `credentials`。信封字段 base64（salt/iv/tag/data）。
- 凭据信封独立加密；即使 `encryptConfig:false`，选中凭据时也必须提供口令（`credentialsEnabled` + 已解锁）。
- 密钥扫描在构建前对选中文件做（`scanSecrets`）；未加密整包且命中即抛 `secret-in-config`。

## 4. 状态与落盘

状态目录 `~/.dsh/dsh-sync`（`DSH_HOME` 下）：

- `state.json`：`version:1`、`workspaceId`（本机随机 UUID）、`deviceId`（存在即用；否则尝试 `getDeviceIdentity()` 并缓存）、`base[namespace] = {rev, files}`（上次拉取的远端快照）、`conflicts[]`（id/namespace/path/本地与远端指针/推荐）、`channels{kind:{lastSyncAt,lastError,rev?}}`。原子写入（临时文件 + rename）。
- `base/<namespace>.json`：基线快照（与 `state.json` 中 base 同步维护）；`writeBase()` 写入远端拉取的清单。
- `conflicts/<namespace>/<id>/`：冲突双方的本地/远端文件副本与元数据（`<id>` 含路径哈希），解决后整目录删除。
- `backups/<namespace>/<timestamp>/…`：每次向本地写入（应用远端文件/删除文件）前的副本，可手动回滚。
- `exports/`（或 `exportDir`）：`dsh-sync-<ns>-<时间>.dshsync.gz`。
- `lan/bundles/<ns>.dshsync.gz` 与 `lan/revs/<ns>.rev`：局域网 Host 托管的当前包与 rev。
- `lan/host-key.json`：Host 长期 X25519 密钥对（首次免码握手时生成，权限 0600）；`lan/paired-peers.json`：已记住的对端 `{deviceId: {clientPub, fingerprint, pairedAt}}`；`lan/pair-state.json`：当前配对码的 `{code, issuedAt, failures, used, lockedUntil}`（用于过期、一次性消费与失败锁定）。三者都是设备本地数据，不进入同步包。

凭据库记录（`ctx.credentials`）：`dsh-sync/git-token-https`（HTTPS 令牌）、`dsh-sync/lan-code`（当前配对码 `{code, issuedAt}`，重新生成即轮换，配对成功后删除）、`dsh-sync/lan-pairing`（已配对 `{host, port, clientPub, clientPrivateKey}` JSON；客户端长期 X25519 身份）。命名空间、设备 ID、base 等均不入同步包。

## 5. 命名空间

1. `ctx.deepseekAccount.getPlatformSession()` 返回非空 `userId` → `a-` + sha256(`dsh-sync/1:account:<userId>`).slice(0,16)。
2. 否则配置 `workspaceId` 非空 → `w-` + sha256(`dsh-sync/1:workspace:config:<workspaceId>`).slice(0,16)。
3. 否则用本机 `state.workspaceId` → `w-` + sha256(`dsh-sync/1:workspace:<workspaceId>`).slice(0,16)。

`resolveNamespaceInfo()` 返回 `{namespace, source}`，source ∈ `account` / `workspace-config` / `workspace-local`。未登录用户要跨设备同步，两台设备必须填写相同的 `workspaceId`；`workspace-local` 仅本机一致。

## 6. 合并与冲突

`mergeTrees({base, local, remote})` 与 `mergeFile`（`lib.js`）：

- `base` 是上次成功拉取的远端文件快照（path→bytes/mtime）。
- 对每个 path：比较 base、local、remote：
  - 仅远端变化（local == base）→ 取远端（应用时写入本地并备份旧文件）。
  - 仅本地变化（remote == base）→ 保留本地（记为 local change，不写远端，等下次 push）。
  - 双方相同 → 无需动作。
  - 双方不同且都改动过 → 冲突：保留本地文件、把远端版本保存到 `conflicts/<ns>/<id>/`，记录冲突（含推荐：`mtimeLocal >= mtimeRemote` 选 local 否则 remote）。
  - 删除与修改：远端删除但本地修改 → 冲突；本地删除且远端未改 → 删除（已备份）；远端删除且本地未改 → 删除本地（已备份）。
- 冲突解决：`resolveConflict({id,choice})`，choice ∈ `local` / `remote` / `recommended`；`resolveAllConflicts({choice})` 批量。解决 remote 时把远端内容写入本地（先备份），解决 local 时保留本地并记录为本地变更。
- 存在未解决冲突时，`syncChannelValue` 与导入 merge 返回 `conflicts-pending`，不推送；界面提示逐个处理。

## 7. 各通道实现

### 7.1 Git（`createGitTransport`）

配置：`gitRemoteUrl`、`gitBranch`（默认 `dsh-sync`，专用分支避免碰主分支）、`gitAuth`（`auto|token|ssh|none`）、`gitIdentityFile`。`auto` 下 `git@…` / `ssh://` 判为 ssh，其余判为 token（`https://`）；`none` 不做认证。`resolveAuth` 返回 `{error}` 或预处理后的 `{args, env}`；`gitEnvAndArgs` 注入 `GIT_TERMINAL_PROMPT=0`、`GIT_ASKPASS` 防交互；ssh 模式始终设置 `GIT_SSH_COMMAND`，基础为 `ssh -o BatchMode=yes -o StrictHostKeyChecking=yes`，设置 `gitIdentityFile` 时追加 `-i "<file>" -o IdentitiesOnly=yes`（文件不存在 → `git-identity-missing`）。token 模式从 `getToken()` 取令牌，通过环境内配置 `GIT_CONFIG_COUNT=1` / `GIT_CONFIG_KEY_0=http.<origin>/.extraheader` / `GIT_CONFIG_VALUE_0=Authorization: Basic …` 注入（不进 argv、URL 或磁盘配置；同用户进程仍可读取子进程环境）。

- pull：`git init -q` 临时目录 → `git fetch --depth=1 --no-tags <remoteUrl> refs/heads/<branch>:refs/dsh-sync/remote` → `git show refs/dsh-sync/remote:sync/<ns>/bundle.dshsync.gz`；分支不存在 → `{bundle:null}`。
- push：临时仓库 init、`user.name=dsh-sync`、`user.email=dsh-sync@users.noreply.github.com`、`remote add origin`、fetch/reset 到远端当前头，比较远端现有 blob sha 与 `expected`（不一致 → `remote-conflict`），写 `sync/<ns>/bundle.dshsync.gz`，`git add` + `git commit -m "sync: <ns> <rev8>"` + `git push origin HEAD:refs/heads/<branch>`。被拒绝（non-fast-forward 等）→ `remote-conflict`。
- 错误码：`git-remote-missing`、`git-remote-invalid`、`git-token-missing`、`git-identity-missing`、`git-ls-remote-failed`、`git-fetch-failed`、`git-show-failed`、`git-push-failed`、`remote-conflict`。

### 7.2 通用 SSH（`createSshTransport`）

配置：`sshTarget`（`user@host` 或 `~/.ssh/config` 别名；非空且不含空白即可）、`sshRemoteDir`（默认 `~/.dsh-sync`）、`sshPort`（22）、`sshIdentityFile`。全部操作通过一次 `ssh` 调用执行远端 POSIX `sh` 脚本；`BatchMode=yes`、`StrictHostKeyChecking=yes`（主机密钥未在 known_hosts 中或发生变化都直接失败），可选 `-i <identityFile> -o IdentitiesOnly=yes`。远端目录 `~`/`~/…` 展开为 `"$HOME"`，其余路径用 `shQuote`（单引号转义）。push 的 stdin 恰为同步包原始字节（不追加换行），pull 按原字节 `cat` 回读。

- 布局：`<remoteDir>/sync/<ns>/bundle.dshsync.gz` 与 `current.rev`；写锁为 `sync/<ns>/.lock`（`mkdir` 原子性，已存在 exit 75 → `ssh-busy`，自动清理陈旧锁的策略见源码）。
- push：先读 `current.rev` 与 `expected` 比对（不等 → exit 73 → `remote-conflict`），临时文件写入后 `mv` 替换，最后写 `current.rev`。
- pull：读 `bundle.dshsync.gz`，缺失 → `{bundle:null}`。
- 错误码：`ssh-unreachable`、`ssh-busy`、`remote-conflict`、`ssh-pull-failed`、`ssh-push-failed`。
- 安全边界：凭据、配对码不进远端；远端仅存同步包（可为加密包）与 rev。

### 7.3 局域网直连（`createLanTransport` / `createLanClientTransport`）

Host（开启 `lanEnabled`）：`http.createServer` 绑定 `lanPort`（0 → 随机端口并回报实际端口）；UDP socket 绑定 `lanDiscoveryPort`（0 → 随机或失败时递增尝试），周期广播并响应发现查询（载荷 `{t:'dsh-sync', v:1, ns, deviceId, name, port}`，`port` 为实际 HTTP 端口）；`GET` 不提供任何接口。HTTP 仅两个 `POST` 路由（见下），包落 `stateDir/lan/bundles/<ns>.dshsync.gz` 与 `lan/revs/<ns>.rev`。配对码由 `generatePairingCode()` 生成：8 字节随机数逐字节对 32 字符字母表（`A-Z` 去掉 I/O，`0-9` 去掉 0/1）取模得 8 字符，以 `XXXX-XXXX` 展示；`normalizePairingCode` 去空白/短横并大写；`isValidPairingCode` 要求规范化后恰好 8 位 `[A-Z0-9]`。配对码保存于 `dsh-sync/lan-code`（`{code, issuedAt}`）；`LAN_CODE_TTL_MS = 10 分钟`，`LAN_MAX_CODE_FAILURES = 5`，`LAN_CODE_LOCK_MS = 10 分钟`。`resolveCodeState()` 把 code/issuedAt 持久化到 `lan/pair-state.json`，新码自动重置 failures/used/lockedUntil；过期返回 410 `pairing-code-expired`，锁定返回 429 `pairing-locked`。配对成功后 Host 删除凭据记录并由状态标 `used=true`（一次性）；op 阶段会再次校验 code/issuedAt/used/过期/锁定，旧码的 pending 条目不能复用。

握手（`POST /dsh-sync/v1/hello`）：请求 `{v:1, mode:'code'|'paired', clientPub, clientNonce, deviceId?}`。字段长度校验 clientPub ≤ 512、clientNonce ≤ 256 且为字符串。
- `mode:'code'`：Host 加载配对码状态并校验（未设置 409 `pairing-code-not-set`、已用 409 `pairing-code-used`、过期 410 `pairing-code-expired`、锁定 429 `pairing-locked`）；生成临时 X25519 密钥对与随机 16 字节 `hostNonce`；`key = scrypt(规范化配对码(utf8), salt = X25519(hostPriv, clientPub) 共享秘密, N=16384, r=8, p=1, maxmem=64 MiB, len=32)`（低熵 8 位码配合 scrypt 减缓离线猜测）；`hostProof = HMAC-SHA256(key, 'host:<clientNonce>:<hostNonce>:<clientPub>:<hostPub>')`（base64）。响应 `{v:1, mode:'code', hostPub, hostNonce, hostProof}`；待处理条目含 `{mode:'code', key, clientPub, clientNonce, hostPub, createdAt, code, issuedAt}`。
- `mode:'paired'`：Host 用 `findPairedPeer(deviceId, clientPub)` 核对 `lan/paired-peers.json` 中已登记的长期公钥（不匹配 403 `not-paired`）；用 `lan/host-key.json` 中长期 X25519 密钥对（首次需要时生成，PKCS8 DER Base64 存入 JSON，文件 0600）与随机 `hostNonce`；`key = HKDF-SHA256(ikm = X25519(host 长期私钥, clientPub), salt = sha256('<clientNonce>:<hostNonce>') 的 32 字节, info='dsh-sync/1:lan-paired', len=32)`；同样计算 hostProof，响应 `{v:1, mode:'paired', hostPub, hostNonce, hostProof}`；待处理条目携带 `deviceId`。客户端用本地长期私钥与响应 hostPub 派生同一 key 并校验 hostProof，从而确认对端持有登记过的 Host 公钥。
- Host 以 `hostNonce` 为键把条目存入内存 `pending` 表（TTL 120 秒、上限 128 条，超限淘汰最旧）。

请求（`POST /dsh-sync/v1/op`）：请求 `{v:1, mode, clientPub, clientNonce, hostPub, hostNonce, deviceId?, op, sealed}`。Host 按 `hostNonce` 查 `pending`，核对 mode、三个字段（及 paired 模式 deviceId）一致后立即删除条目（单次使用，天然阻止重放）；用 entry.key 以 AES-256-GCM 解密 `sealed`（`{v:1, iv, tag, data}` 均 base64，12 字节 IV，AAD = 操作名 `op`），解出 JSON 请求；解密失败/条目不存在返回 HTTP 403 `{ok:false,error:{code:'unauthorized'}}`，且 code 模式下解密失败使 `lan/pair-state.json` 的 failures 加 1（第 5 次失败设置 `lockedUntil = now + 10min` 并清零 failures，新码才解除）。解密成功但 namespace 不一致返回加密的 `namespace-mismatch`（不消费配对码/不登记对端）。`mode:'code'` 且解密请求含 `pair:true` 时：校验并登记 `{deviceId, clientKeyPub}` 到 `lan/paired-peers.json`（`fingerprint = sha256(clientPub)` 前 16 位），标记状态 used 并调用 `onConsumeCode(code)` 删除 `dsh-sync/lan-code`（引擎回调会比对当前记录，避免误删新码）。有效请求按 `op` 分派：`probe` → `{ok:true, rev}`；`pull` → `{ok:true, bytes: base64|null, rev}`；`push` → 校验 bytes 长度（非空且 ≤ 1.5×MAX_TOTAL_BYTES）、`expectedRev` 等于当前 rev（否则 `remote-conflict`）、`rev` 合法（`[A-Za-z0-9._-]+`）后原子写入并返回 `{ok:true, rev}`。响应无论成功失败均以 `{ok:true, sealed}` 返回（AAD = `<op>:resp`）；`lanOpen` 校验 tag/AAD。客户端 `lanRequest()`（code 模式，可带 `{pair, clientKeyPub, deviceId}`）与 `lanPairedRequest()`（paired 模式）先执行 hello → 校验 hostProof（恒定时间比较）→ 发送 sealed op → 解密响应；错误映射为 `invalid-pairing-code`、`lan-unreachable`、`pairing-code-not-set`/`pairing-code-used`/`pairing-code-expired`/`pairing-locked`、`not-paired`、`lan-handshake-failed`、`bad-pairing-code`、`lan-auth-failed`、`lan-bad-response`。`createLanClientTransport()` 在传入 `pairing` 时走长期身份免码模式，否则用 code；`pair:true` 时把 `clientKeyPub`/`deviceId` 放进加密载荷。引擎 `pairLan()` 生成客户端长期密钥对（`generateLanIdentity()`），成功 `probe` 后保存 `{host, port, clientPub, clientPrivateKey}` 到 `dsh-sync/lan-pairing`；之后 `adapterFor('lan')` 只用这份长期身份，不再读取配对码。`unpairLan()` 删除本机配对记录并清空 `lan/paired-peers.json`（Host 吊销全部已登记客户端）。

HTTP 请求体上限为 96 MiB；方法/路径不匹配返回 404；超限 413；JSON 解析失败 400。配对码与长期私钥均不随请求明文传输，也不落同步包；客户端配对记录 `dsh-sync/lan-pairing` 与 Host 的 `lan/host-key.json` 只存在本机。安全边界：code 模式在 op 的 GCM 解密中认证客户端且受失败锁定；paired 模式由静态 X25519 + hostProof 双向认证；8 位码仅 40 bit 熵且 scrypt 只能减缓离线猜测，必须保持 10 分钟 TTL 与一次性消费；失败计数只在 Host 端 op 的解密/认证失败时累计（客户端在校验 hostProof 阶段中止不计入）。Host 状态文件持久化 used；即使凭据记录删除失败，重启后同 code/issuedAt 仍被视为已用并拒绝。不支持多主机共享同一配对码的隔离。

仅同一局域网；UDP 发现可被伪造，但无配对码无法通过握手。无 NAT 穿透、无中继、无云信令。

### 7.4 本地导出 / 导入

- `exportBundle({dir?})`：`scanSelection` → 读文件 → 可选 `scanSecrets` → 组装（凭据按白名单并在解锁时加密）→ 写 `.dshsync.gz` 到 `exportDir` 或默认 `exports/`，返回 `{file, rev, namespace, files, encrypted, credentialsIncluded}`。
- `importBundle(input)`：`input.file` 相对 `DSH_HOME` 解析，或 `input.contentBase64`（浏览器文件选择）；`passphrase` 可选；`mode` `merge`（默认，与当前本地及 base 做三方合并）或 `overwrite`（仅覆盖选中范围文件：写入包内文件、删除范围内包中不存在的文件；排除目录与范围外不动）。写入前备份到 `backups/`；若包内含凭据，存入待应用区，只有 `applyCredentials:true` 且 `credentialsEnabled` 时才写入凭据库；此时同名 ref/record 默认保留本机已有值，仅在 `overwrite:true`（UI 勾选覆盖或 RPC 显式传入）时覆盖。命名空间不一致 → `namespace-mismatch`。merge 时基线更新为包内清单（等同视为远端快照），但解决冲突前 `conflicts-pending` 阻止后续推送。
- 本地导入导出不依赖任何外部命令。

## 8. Cordis 服务与 RPC

插件 `export const name = 'dsh-sync'`、`Config`（`Schema.object`）、`apply(ctx, config, options)`；`createSyncEngine({ctx, config, options})` 可脱离 Cordis 测试（options 可注入 `credentials`、`getPlatformSession`、`getDeviceIdentity`、`adapters`、`lanOptions`、`background`、`homeDir`、`clock` 等）。

Host 服务以 `ctx.provide('dshSync', service)` 注册（与 `REMOTE_SERVICE` 同名）；service 上非枚举 `REMOTE_MARKER`（`@deepseek-ai/dsh-typert-protocol/remote-methods`）声明 `{version:1, methods:[{method, invocation:{kind:'direct'}}]}`，供网关生成 Host→前端调用描述；另有非枚举 `typertRemote = {service, serviceKey:'dshSync', namespace:'dshSync'}`。插件 apply 末尾 `engine.startBackground()`；`ctx.effect(() => () => engine.dispose())`；返回 `{service, api: engine}`。

16 个方法（`METHODS`）：`status`、`probeChannels`、`lock`、`generateLanCode`、`lanPeers`、`unpairLan`、`clearGitToken`、`syncNow`、`exportBundle`、`importBundle`、`unlock`、`applyPendingCredentials`、`pairLan`、`resolveConflict`、`resolveAllConflicts`、`setGitToken`。所有方法返回 `{ok:true, value}` 或 `{ok:false, error:{code,message}}`（`settle()` 统一捕获）。错误对象不包含口令/令牌/文件内容。

客户端通过 `ctx.get('remote:dshSync')` 取命名空间对象，`callRemote` 对需要参数的方法调用 `ns[method](input)`，其余 `ns[method]()`；`unwrapRemote` 兼容网关与 Host 两层结果。

## 9. 安全模型与边界

- **威胁模型**：不可信远端（Git 托管/SSH 主机）可能读取未加密同步包；本地其他进程/用户可能读取落盘状态与备份；局域网攻击者可伪造发现报文或嗅探明文 HTTP（本地回环/局域网段内），但无配对码/口令不能解密与配对。插件无法防御同用户下的恶意进程，且 DSH 本身以当前用户运行。
- **凭据**：只有白名单的 refs/records 会进入同步包；`dsh-sync/*`、`ds-harness-remote/*`、`host-authentication-token/*`、`client-connection/*`、`client-remote-connection/*`、含 `device-credentials` / `browser-session` / `device.json` / `device.key` 的 key 始终排除；口令只存在 Host 进程内存，锁定/重启后失效。同步包中凭据永远加密；`encryptConfig` 另外加密文件负载。
- **明文密钥扫描**：`lib.js` 模式集（私钥、Bearer、api-key 头、secret/token/password 赋值等）命中时，未整包加密的导出/同步被拒绝并报 `secret-in-config`（附带文件与类型）。
- **口令派生**：scrypt N=16384, r=8, p=1；salt/IV 使用 `crypto.randomBytes`。口令错误或密文被改 → `bad-passphrase`（GCM tag 失败统一映射）。
- **路径**：仅相对 POSIX 路径；拒绝绝对路径、反斜杠、`..`、NUL、空段；写本地前校验目标位于 `DSH_HOME` 内且属于范围；符号链接不读不写。
- **传输安全**：Git over SSH / SSH 强制 `BatchMode=yes` 与 `StrictHostKeyChecking=yes`，主机公钥需事先写入 known_hosts；HTTPS 令牌通过 git 子进程环境注入，不进入 argv/URL/磁盘配置，但同用户进程仍可读取环境；LAN 配对与会话使用 X25519 + HKDF + AES-GCM。
- **不保证**：跨插件版本/跨 DSH 大版本的 profile 配置兼容；设备绑定登录态可迁移（有意排除）；`node_modules` 同步；会话历史；插件运行数据；密钥/口令轮换（需重新导出或重新解锁）。
- **备份**：每次本地覆盖/删除前自动备份到 `backups/<ns>/<时间戳>/`；目前只提供手动回滚（复制备份文件回原位），无自动回滚 UI/命令。

## 10. 错误码速查

| 码 | 含义 |
| --- | --- |
| `invalid-input` / `invalid-config` | 参数/配置非法 |
| `passphrase-required` / `bad-passphrase` | 未解锁 / 口令错误或密文被篡改 |
| `secret-in-config` | 文件命中明文密钥模式且未整包加密 |
| `unsafe-path` / `path-not-allowed` / `too-many-files` / `file-too-large` / `bundle-too-large` | 范围与限额 |
| `invalid-bundle` / `bundle-hash-mismatch` / `namespace-mismatch` | 同步包校验失败/命名空间不符 |
| `conflicts-pending` | 存在未解决冲突，阻止推送 |
| `git-remote-missing` / `git-remote-invalid` / `git-token-missing` / `git-identity-missing` / `git-*-failed` | Git 通道 |
| `ssh-unreachable` / `ssh-busy` / `ssh-*-failed` | SSH 通道 |
| `lan-disabled` / `lan-code-missing` / `invalid-pairing-code` / `lan-probe-failed` / `lan-auth-failed` / `lan-pair-failed` | 局域网通道 |
| `import-file-missing` / `import-*` | 本地导入 |
| `git-token-missing` / `credentials-locked` | 令牌/凭据 |
| `internal` | 未预期异常（message 不含敏感值） |

具体错误码以 `lib.js`、`adapters.js`、`index.js` 中抛出的 `SyncError` 为准，上表为设计归类。

## 11. 测试

- `tests/lib.test.mjs`：路径/范围/限额、哈希与清单、凭据过滤与扫描、加密信封（正确口令/错误口令/篡改）、同步包编解码、三方合并（clean/冲突/删除/推荐）。
- `tests/adapters.test.mjs`：`createRunner`（stdout/stderr/buffer/exit code/spawn error）、Git（真实临时仓库 pull/push/并发 rev 检测/token 不落 URL/ssh 参数）、SSH（mock runner 断言参数与远端布局、`BatchMode=yes`/`StrictHostKeyChecking=yes`、端口、私钥、busy/conflict 退出码、真实 gzip 同步包经 mock 远端 push→pull 往返并被 `parseBundle` 解析）、Git over SSH 的严格主机密钥/私钥参数、8 位配对码生成/校验与规范化、LAN 客户端与 Host 配对/加密请求/包拉取与推送、配对码 10 分钟过期与 5 次失败后锁定（新码解锁）、Host 重启后长期密钥与已配对公钥仍有效且旧码不可重放、本地导入。
- `tests/index.test.mjs`：配置归一、服务注册与 RPC、导出/导入（含加密凭据）、明文密钥拦截、冲突流程与推送、LAN 引擎集成（一次性码消费、重放旧码被拒、配对后免码同步、Host 取消配对吊销对端）、自动同步定时器。
- `tests/client.test.mjs`：模块描述符、16 个 RPC 描述符（含 `input` 参数映射）、字典键集、草稿清洗、`persistDraft` 差异写入、Remote 解包/调用、apply 注册与挂载。

运行：`pnpm --filter @caleee/dsh-sync test` 或 `node --test packages/dsh-sync/tests/*.test.mjs`。

## 12. 已知限制与后续方向

- 登录态/设备绑定凭据不迁移；新设备需重装插件并重新登录。
- 只有文件级合并，没有 YAML/JSON 语义合并；`cordis.patch.yml`、`package.json` 冲突需要手工选择整文件。
- `link:`/绝对路径 profile 依赖不跨机；新设备需要替换为可发布的依赖 spec。
- 未实现：Git 部分提交/分支策略选择、SSH 远端自动清理陈旧锁、LAN 多对等并发写入队列、Windows 原生路径大小写归一、备份自动清理与回滚命令、跨 DSH 大版本的 profile 兼容迁移。
- 外部命令仅在对应通道启用时调用；不可用时报错由界面展示，不影响插件其他通道。
