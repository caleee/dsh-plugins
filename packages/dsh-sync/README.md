# @caleee/dsh-sync

把一台设备上的 DeepSeek Harness（DSH）配置，同步到你自己的私有 Git 仓库、SSH 主机或局域网设备，也可以导出同步包在新环境导入。市场型插件。

- **四种通道**：Git 仓库（HTTPS Token / SSH URL）、通用 SSH 文件通道（远端只需 OpenSSH + POSIX sh，无需 git）、局域网直连（自动发现 + 手动 `IP:端口` + 一次配对码，无公网服务）、本地导出/导入。
- **同步什么**：`settings.yaml`、`AGENTS.md`、`skills/**`，以及所选 profile 的 `package.json`、`cordis.patch.yml`、`pnpm-workspace.yaml`；可选白名单凭据引用与记录（客户端加密）。
- **不同步什么**：会话正文、附件、聊天数据库、插件运行数据（`storages`/`integrations`/`dsh-market`/`dsh-runtimes` 等）、`node_modules`、`.env`、`pnpm-lock.yaml`、`.credentials.yaml` 原文件，以及设备绑定与登录态记录（`host-authentication-token/*`、`client-connection/*`、`client-remote-connection/*`、`device-credentials`、`browser-session`、`ds-harness-remote/*`）。新设备仍需重装插件并重新登录设备绑定插件。
- **合并**：pull-before-push；以「上次拉取的远端快照」为基线做文件级三方合并；冲突保留双方并提示，按最新 mtime 给出推荐，选择本地时下次同步推送，选择远端时应用远端；解决冲突前该分区拒绝同步。
- **安全**：配置中命中明文密钥模式时拒绝未加密同步（整包加密可放行）；凭据始终使用口令单独加密（scrypt + AES-256-GCM）；口令只保存在 Host 进程内存。

## 兼容性

| 项 | 版本 |
| --- | --- |
| DSH | `>=0.4.0-rc.2 <0.5.0` |
| Node | `^24.22.3 \|\| >=26.13.1` |
| 外部命令 | `git`（Git 通道）、`ssh`（通用 SSH 通道与 Git over SSH）；均在 `PATH` 上按需调用 |

插件运行时不依赖第三方 npm 包（唯一 peer 是 `@deepseek-ai/schemastery`），不加载本机 skills，不依赖其他 DSH 插件。

## 安装

市场型插件通过 `dsh plugin` CLI 安装（不要手改 profile 文件）。`<profile>` 换成你的 profile 名（Web/Desktop 通常是 `desktop`）：

```bash
# 发布后：固定 tag（推荐）
dsh plugin --profile <profile> add "github:caleee/dsh-plugins#@caleee/dsh-sync@<version>&path:/packages/dsh-sync"

# 本地开发：link 当前 checkout
dsh plugin --profile <profile> add link:"$PWD/packages/dsh-sync"

# 卸载
dsh plugin --profile <profile> remove @caleee/dsh-sync
```

发布记录、版本与下载见本仓库 CHANGELOG、GitHub Releases 与 DSH 插件市场。

## 界面

- **Plugins → DSH 配置同步**：设置卡片，编辑本插件配置（基础、凭据、Git、SSH、局域网、导出目录）。实际写入 profile 的 `cordis.patch.yml`（例如 `- id: dsh-sync`、`name: '@caleee/dsh-sync'`、`config: { ... }`）。
- **Settings → 配置同步**：状态（分区、设备 ID、口令是否解锁、通道最近同步、冲突数、待应用凭据、局域网托管/配对）、立即同步、检测通道、口令解锁/锁定、应用随包凭据、导出、导入、冲突逐个处理、Git 令牌设置/清除、局域网配对码/发现设备/手动配对/取消配对。

配置项保存后热更新：自动同步开关/间隔、通道开关与局域网托管等从下一轮检查起按新值生效，无需重启 Host。`profiles` 的变更需要重新加载或重启 DSH，以重建本地文件监听与自动同步范围。

所有通道默认关闭；未配置的通道不参与同步。

## 配置项

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `profiles` | `['desktop']` | 要同步哪些 profile 的配置文件 |
| `workspaceId` | `''` | 未登录（无官方账号）时用于跨设备共享的命名空间；留空则本机随机生成并保存，其他未登录设备无法自动同分区 |
| `credentialsEnabled` | `false` | 是否同步白名单凭据（需要口令解锁） |
| `credentialRefs` | `[]` | 允许同步的凭据引用名（allowlist）；`DSH_SYNC_*` 永不同步 |
| `credentialRecords` | `[]` | 允许同步的凭据记录 key 前缀（`<owner>/<id>` 或 `prefix/`）；设备绑定记录永不同步 |
| `encryptConfig` | `false` | 整包加密配置（需要口令）；开启后不再做明文密钥扫描拒绝 |
| `autoSync` | `false` | 后台自动同步（开启即接受自动拉取与推送） |
| `autoSyncIntervalSec` | `30` | 自动同步间隔 |
| `localIntervalSec` | `30` | 兼容保留字段（当前版本未使用） |
| `gitEnabled` / `gitRemoteUrl` / `gitBranch` | `false` / `''` / `dsh-sync` | Git 通道（默认写入专用分支 `dsh-sync`，不碰主分支） |
| `gitAuth` | `auto` | `auto`（按 URL 判定）\| `token` \| `ssh` \| `none` |
| `gitIdentityFile` | `''` | Git over SSH 使用的私钥路径 |
| `sshEnabled` / `sshTarget` / `sshRemoteDir` / `sshPort` | `false` / `''` / `~/.dsh-sync` / `22` | 通用 SSH 文件通道（`sshTarget` 为 `user@host` 或 `~/.ssh/config` 别名） |
| `sshIdentityFile` | `''` | 通用 SSH 通道私钥路径 |
| `lanEnabled` / `lanPort` / `lanDiscoveryPort` / `lanName` | `false` / `53821` / `53822` / 主机名 | 局域网托管（本机作为同步存储源） |
| `exportDir` | `''` | 导出目录；空则 `<DSH_HOME>/dsh-sync/exports` |

### 命名空间

- 有官方 DeepSeek 账号且成功取得稳定 `userId`：`a-` + sha256(`FORMAT:account:<userId>`) 前 16 位。
- 否则若配置了 `workspaceId`：`w-` + sha256(`FORMAT:workspace:config:<workspaceId>`) 前 16 位。
- 否则用本机状态文件随机生成的工作区 ID（`workspace-local`），仅本机一致。

不同设备必须落到同一命名空间才能互相同步。未登录用户请给多台设备填相同的 `workspaceId`。

## 各通道行为

### Git 仓库

- 同步包以单个文件存放在分支 `<gitBranch>` 的 `sync/<namespace>/bundle.dshsync.gz`。
- pull：临时目录 `git init` → `git fetch --depth=1 --no-tags <remote> refs/heads/<branch>:refs/dsh-sync/remote` → `git show refs/dsh-sync/remote:sync/<ns>/bundle.dshsync.gz`。
- push：临时仓库拉取/重置分支 → 写入 bundle → `git add` + `git commit` → `git push origin HEAD:refs/heads/<branch>`；仅当 git 报告 non-fast-forward / `rejected` / `fetch first` 时返回 `remote-conflict`（先同步再试），认证/网络等其余 push 失败返回 `git-push-failed`。
- HTTPS Token 通过子进程环境变量 `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_0` / `GIT_CONFIG_VALUE_0` 传入 `http.<origin>/.extraheader`（Git ≥ 2.31 支持），不写进远端 URL、命令行参数或磁盘配置；令牌保存为凭据记录 `dsh-sync/git-token-https`。它仍会出现在该子进程的环境里，同用户进程可读取。
- SSH URL 使用系统 `git` 与 SSH 密钥（可设 `gitIdentityFile`），并强制 `BatchMode=yes` 与 `StrictHostKeyChecking=yes`；请先把主机公钥加入 known_hosts（如手动 `ssh user@host` 核对指纹，或 `ssh-keyscan -H host >> ~/.ssh/known_hosts` 后核对），否则首次连接会失败而不是自动信任。
- `gitRemoteUrl` 拒绝以 `-` 开头、含空白/NUL 或使用 `ext::` 协议的值（避免 git 选项/远程 helper 注入）；`gitIdentityFile` 路径在 `GIT_SSH_COMMAND` 中按 shell 规则加引号。
- 仓库应为你自己的私有仓库；同步包未加密时不要推送到公开仓库。

### 通用 SSH 文件通道

- 不需要远端安装 git；远端只需要 `ssh` 可登录、`sh` 与常规 POSIX 工具。
- 数据放在 `<sshRemoteDir>/sync/<namespace>/bundle.dshsync.gz` 与 `current.rev`。
- 写入使用远端 `mkdir` 锁目录（`sync/<ns>/.lock`，忙时返回 `ssh-busy`）与 `current.rev` 比对实现乐观并发（变化时返回 `remote-conflict`）；更新为临时文件 + `mv`。
- 读取用**单次** ssh 调用返回长度前缀的 `bundle + rev` 帧（`B <len>\n…R <len>\n…`），不会把并发 push 前后的旧包与新版本号拼在一起。`sshTarget` 拒绝以 `-` 开头或含空白的值（防止被当作 ssh 选项）；命令参数为 `-o BatchMode=yes -o StrictHostKeyChecking=yes`。
- 使用 `-o BatchMode=yes -o StrictHostKeyChecking=yes`；未知或变化的主机密钥直接失败。请先手动 `ssh user@host` 核对指纹（或 `ssh-keyscan -H host >> ~/.ssh/known_hosts` 并核对）。
- 凭据/配对码不会上传；远端只保存（可能是加密的）同步包与版本号。

### 局域网直连

- 一台设备开启 `lanEnabled` 作为源站（Host）：HTTP 端口 `lanPort`（0 为随机）、UDP 发现端口 `lanDiscoveryPort`；同步包存放在 `<DSH_HOME>/dsh-sync/lan/bundles/<ns>.dshsync.gz` 与 `lan/revs/<ns>.rev`。
- 在设置页生成 8 位一次性配对码（`XXXX-XXXX`，32 字符字母表约 40 bit 熵），保存在本机凭据记录 `dsh-sync/lan-code`（含 `issuedAt`）：**10 分钟有效**；**同一来源 IP** 连续 **5 次**解密/认证失败锁定 10 分钟（成功后清零；锁按来源地址隔离，不阻塞其他设备，也不依赖重新生成配对码解除）。**配对成功即消费**（Host 删除该凭据记录并标记已用），同一码不能再次配对。
- 首次配对成功后 Host 记住对端：客户端生成长期 X25519 身份，`pairLan` 的加密 `probe` 携带 `clientKeyPub` 与 `deviceId`；Host 在 `<DSH_HOME>/dsh-sync/lan/paired-peers.json` 记录 `{deviceId, clientPub, fingerprint, pairedAt}`。客户端在 `dsh-sync/lan-pairing` 保存 `{host, port, clientPub, clientPrivateKey}`（设备相关，不进入同步包）。此后配对模式握手直接使用双方长期 X25519 公钥，**无需再输入配对码**。
- 发现：Host 周期性 UDP 广播并在收到查询时回复 `{t:'dsh-sync', v:1, ns, deviceId, name, port}`；客户端收集同命名空间的设备列表。**未开启 `lanEnabled` 的纯客户端**也能调用「发现设备」：它向 `lanDiscoveryPort` 发一次 UDP 查询（默认目标 `127.0.0.1` 与各网卡定向广播，可用 `lanOptions` 覆盖端口/超时/目标），临时绑定本端 UDP 端口接收应答，不会常驻监听。UDP 发现报文不认证。
- 握手（`POST /dsh-sync/v1/hello`）：
  - 码配对（`mode:'code'`）：客户端发送临时 `clientPub` 与 `clientNonce`；Host 校验配对码记录（未设置 409 `pairing-code-not-set`、已用 409 `pairing-code-used`、过期 410 `pairing-code-expired`）并检查该来源 IP 是否已被临时锁定（429 `pairing-locked`），生成临时 X25519 密钥与 `hostNonce`，以 `scrypt(规范化配对码, salt = X25519 共享秘密, N=16384, r=8, p=1, maxmem=64 MiB)` 派生 32 字节密钥，回复 `{v, mode:'code', hostPub, hostNonce, hostProof}`，其中 `hostProof = HMAC-SHA256(key, "host:<clientNonce>:<hostNonce>:<clientPub>:<hostPub>")`（base64）。客户端只在配对码正确时才能得到匹配的 `hostProof`。
  - 免码模式（`mode:'paired'`）：客户端长期身份发送 `{clientPub, clientNonce, deviceId}`；Host 在 `paired-peers.json` 中按 `deviceId` 查找且要求 `clientPub` 完全一致（否则 403 `not-paired`），用 Host 长期 X25519 密钥（首次需要时生成，存 `lan/host-key.json`）与 `hostNonce`，以 HKDF-SHA256（ikm=X25519(host 长期私钥, clientPub)，salt=sha256(`<clientNonce>:<hostNonce>`)，info=`dsh-sync/1:lan-paired`）派生会话密钥并返回同样的 `hostPub/hostNonce/hostProof`。
- 请求（`POST /dsh-sync/v1/op`）：客户端发送 `{v, mode, clientPub, clientNonce, hostPub, hostNonce, deviceId?, op, sealed}`；Host 从待处理表按 `hostNonce` 取出并核对 mode/公钥/nonce（120 秒过期、单次使用后删除；同来源最多 16 条、全局 128 条，创建握手超过上限返回 429 `lan-busy`，不淘汰已有条目）；免码模式还须核对 `deviceId` 与已登记记录一致。code 模式下 Host 每次请求都重新校验配对码是否已用/过期/轮换（过期码的请求不再放行）。以 AES-256-GCM 解密 `sealed`（随机 12 字节 IV，AAD=`op`，密文内含命名空间）；配对模式下 GCM 解密成功即证明客户端持有长期私钥。GCM 解密失败按来源 IP 计数 +1（仅 code 模式；免码模式不计数；条目不存在不计数；计数在 Host 内存，重启清零），同一来源第 5 次失败后锁定 10 分钟（新生成配对码不解除已锁来源），成功解密清零；随后执行 `op` ∈ `probe` / `pull` / `push`（只有命名空间匹配才注册新对端与消费配对码）；响应以 `{ok:true, sealed}` 返回，AAD=`<op>:resp`。认证/解密失败返回 HTTP 403 `{ok:false,error:{code:'unauthorized'}}`。同一来源同时最多保留 16 个待处理握手（全局 128），超过返回 429 `lan-busy`，不淘汰已有条目。
- `pairLan` 一次成功配对的流程：生成客户端长期密钥对 → 带 `pair:true, clientKeyPub, deviceId` 的加密 `probe`（首次配对码）→ Host 保存对端、消费配对码（删除 `dsh-sync/lan-code`）→ 返回 `{ok:true}` → 客户端保存 `{host, port, clientPub, clientPrivateKey}` 到 `dsh-sync/lan-pairing`。之后 `syncNow` 的 LAN 客户端自动使用 `mode:'paired'`，不再需要配对码。Host 上调用 `unpairLan` 会同时删除本机配对记录并清空 `lan/paired-peers.json`（吊销所有已记住的客户端；重新配对前它们得到 `not-paired`）。
- 配对码不会进入同步包；客户端长期私钥保存在本机凭据记录中，同样被排除在同步包外。
- 仅局域网直连：无 STUN/TURN/中继/云信令；跨 NAT 或跨网段不可用。

### 本地导出 / 新环境导入

- 导出：`exportBundle` 生成 `dsh-sync-<ns>-<时间>.dshsync.gz` 到 `<DSH_HOME>/dsh-sync/exports`（或 `exportDir`），并返回路径。
- 导入：设置页选择 `.dshsync.gz` 文件（渲染进程读取字节并以 base64 传给 Host），或 RPC 传 `file` 路径（Host 相对 `DSH_HOME` 解析）。`mode: 'merge'` 与本地做三方合并；`mode: 'overwrite'` 用同步包覆盖选中范围文件，并删除该范围内包中不存在的文件（范围外与排除目录不动）。
- 导入包内的凭据在解析后进入「待应用」状态；只有显式 `applyCredentials: true`（或随后调用 `applyPendingCredentials`）才会写入本机凭据库，且要求 `credentialsEnabled` 已开启。已在本机、值不同的同名 ref/record 默认保留本机值；只有 RPC 显式传 `overwrite: true`（导入与 `applyPendingCredentials` 均支持）或在导入界面勾选「覆盖本机已有的同名凭据」才会覆盖。
- 同步包内永远没有会话正文、插件运行数据或 `.env`。

## 安全模型

- **同步包格式**：gzip 的 JSON `dsh-sync/1`。清单包含 namespace、deviceId、rev、文件 sha256/大小/mtime、可选凭据摘要；`rev` 是清单/内容哈希。
- **加密**：凭据部分始终单独加密；`encryptConfig` 开启时文件负载也加密。算法 scrypt（N=16384, r=8, p=1, maxmem=64 MiB）派生 32 字节密钥 + AES-256-GCM；salt 16 字节、IV 12 字节随机；AAD 绑定 `dsh-sync/1|<purpose>|<namespace>|<rev>`。
- **明文密钥扫描**：私钥头、`Authorization: Bearer`、`x-api-key`/`api-key` 头、以及 8 位以上的 `api_key/secret/token/password/...` 赋值会命中；未开启整包加密时拒绝导出/同步并报告文件与命中类型。
- **凭据选择**：只同步 `credentialRefs` 与 `credentialRecords` 白名单中列出的条目；拒绝 `dsh-sync/*`、`ds-harness-remote/*`、`host-authentication-token/*`、`client-connection/*`、`client-remote-connection/*`、含 `device-credentials`/`browser-session`/`device.json`/`device.key` 的记录；`DSH_SYNC_*` 引用永不同步。
- **口令**：解锁后仅存于当前 Host 进程内存；重启/锁定后需要重新输入。加密同步包的口令遗失无法恢复。
- **路径**：只接受白名单内的相对 POSIX 路径；拒绝绝对路径、`..`、反斜杠、NUL、Windows 保留名/非法字符/尾点尾空格，以及仅大小写或 Unicode 归一化不同的文件和目录冲突、文件与目录互相占用的路径树；符号链接（含父目录）不扫描、不跟随；导入写盘前完整预检，冲突时不会留下半合并结果；单文件 ≤ 8 MiB，总 ≤ 64 MiB，文件数 ≤ 1000。
- **待应用凭据**：导入包内凭据默认只进入待应用区，不因文件导入失败或冲突自动写入凭据库；`applyCredentials: true` 仅在实际落盘成功后生效，锁定或释放服务会清空待应用凭据。
- **设备绑定**：官方账号/浏览器会话凭据、DS Remote 设备密钥、插件运行态不打包。

### 已知边界与风险

- **登录态不是 100% 可迁移**：设备绑定 token、插件自校验的 grant 复制到新机后可能失效；本插件有意排除它们，新机需要重新登录。
- **插件需要重装**：同步包包含 profile 的 `package.json`（依赖声明）但不含 `node_modules` 与锁文件；到新机后需按清单重装插件（如 `dsh plugin` / pnpm 安装），`link:`/绝对路径依赖不可直接移植。
- **profile 白名单**：只同步 `package.json`、`cordis.patch.yml`、`pnpm-workspace.yaml`，不会同步 profile 其他自定义文件。
- **内联密钥**：`cordis.patch.yml` 中如内联了密钥（如 `Authorization: Bearer ...`），未开启整包加密会被拒绝；开启后加密传输，但解密落盘后仍是明文——请优先使用凭据引用。
- **SSH 主机密钥**：Git over SSH 与通用 SSH 均使用 `BatchMode=yes` + `StrictHostKeyChecking=yes`；首次连接前需自行核对并写入 known_hosts（`ssh user@host` 或 `ssh-keyscan -H host >> ~/.ssh/known_hosts`），主机密钥变化会直接失败。
- **SSH 锁与并发**：崩溃残留的远端 `.lock` 不会自动清理（需手动删除），写入仍是先 bundle 后 rev，跨进程读者只拿到单次 framed 快照；SSH 目标拒绝 `-` 开头与空白，Git 仓库地址拒绝 `-` 开头、空白与 `ext::`。
- **跨平台路径**：大小写/Unicode 归一化冲突与 Windows 保留名已被拒绝，但 Windows/macOS/Linux 三端的真实桌面端到端验证仍不包含在自动化测试中（当前用路径规则与手工构造的同步包模拟）。
- **局域网发现与配对**：UDP 广播/查询未认证，伪造发现报文只能让你看到错误设备；配对模式必须持有已登记私钥，配对码一次性、10 分钟有效，同一来源 IP 连续 5 次 GCM 解密失败锁定 10 分钟（不阻塞其他来源，重启清零），未认证的握手请求最多保留 16 条/来源与 128 条全局，避免被填满待处理表；8 位码约 40 bit 熵，配对握手已使用 scrypt 减缓离线猜测，仍只应在可信局域网短时开启 Host 托管，用后重新生成或 `unpairLan`。`lan/host-key.json`、`lan/paired-peers.json`、`lan/pair-state.json` 与客户端 `dsh-sync/lan-pairing` 都是设备本地数据，不进入同步包。
- **HTTPS Token**：通过子进程环境传给 git（不进命令行参数/URL/磁盘配置），但同用户进程可读取该子进程环境；高安全环境建议使用 SSH 认证或专用最小权限令牌。
- **远端可读性**：未加密同步包含有配置明文（调用 SSH 的服务器/Git 托管方可见）；机密与敏感配置请开启整包加密配合凭据加密。
- **时间与冲突**：冲突推荐依据两侧 mtime；若设备时钟偏差大，推荐可能不符合预期，最终选择由你决定。
- **快照**：每次本地写入前在 `<DSH_HOME>/dsh-sync/backups/<ns>/<时间戳>/` 备份被修改/删除的文件，可手动回滚；未提供自动回滚 UI。

## 故障排查

| 现象 | 说明 |
| --- | --- |
| `passphrase-required` | 开启了凭据或整包加密但尚未解锁；在设置页输入口令解锁 |
| `bad-passphrase` | 口令错误或密文被篡改 |
| `secret-in-config` | 配置中发现疑似明文密钥；清理或对整包加密 |
| `conflicts-pending` | 有未解决冲突；在设置页选择本地/远端/推荐 |
| `namespace-mismatch` | 设备命名空间不同；登录同一官方账号，或给未登录设备设置相同 `workspaceId` |
| `remote-conflict` | 远端在你拉取后又被更新；重新同步即可（会再次合并） |
| `git-remote-missing` / `git-token-missing` | 未设置远端地址或 Token |
| `git-remote-invalid` / `git-identity-missing` | 仓库地址被拒绝（`-` 开头/空白/`ext::`）或配置的 SSH 私钥文件不存在 |
| `git-push-failed` | 非冲突类 git push 失败（认证、网络、权限、钩子拒绝等），查看通道 `lastError` |
| `ssh-unreachable` | SSH 目标不可达、密钥不被接受或远端目录不可写 |
| `lan-probe-failed` / `invalid-pairing-code` | 局域网对端不可达或配对码格式不通过（需 `XXXX-XXXX` 共 8 位） |
| `pairing-code-not-set` / `pairing-code-used` / `pairing-code-expired` | 对端没有可用配对码：未生成、已消费或超过 10 分钟；重新生成配对码 |
| `pairing-locked` / `lan-busy` | 本机来源 IP 连续失败 5 次被锁 10 分钟（换来源或等待解锁），或同来源握手请求过多（稍后重试） |
| `not-paired` / `lan-not-paired` | Host 未记住本机（已吊销或公钥更新），或本地配对记录损坏；重新配对 |
| `tailscale`/跨网段不可达 | 本通道只在同一局域网直连，不提供 NAT 穿透或中继 |

更多实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。
