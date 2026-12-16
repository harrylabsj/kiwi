# 安装交付入口（受信运行层接入指引）

`installation-delivery.mjs` 是宿主侧私有产品入口：用受信配置注入的真实平台 adapter 生成已签名安装回执，经本地标准输入交给 Catalog 接收命令落库，并在同一私有目录托管首次公开控制 socket。它不提供 HTTP 接口，不面向模型或 Buddy 专家暴露，不创建密钥。

## 组件与职责

| 组件 | 职责 |
| --- | --- |
| 受信 provider 模块（`--provider`，绝对路径 `.mjs`） | 由部署方提供，导出 `createInstallationProvider()`，返回真实 adapter：`currentAccount`、`originalReservation`、`readPage`、`currentDeployment`、`readApplication`、`observeRuntime`、`sign`（宿主 Ed25519 签名句柄）。模块自行持有凭据与内部 API，本入口不读、不记录、不回显任何凭据 |
| `installation-delivery.mjs` | 调 `createInstallationAttestor`（含独立重读核验）生成回执 → 独立校验（字段、窗口 ≤300s、artifact digest、宿主公钥验签）→ 私有 sqlite 队列 → stdin 交付 |
| 私有队列 `<state-dir>/installation-outbox.sqlite` | 目录与文件限当前用户、无组/他者权限、`O_NOFOLLOW`、scope 绑定 audience+宿主公钥+artifact digest；只存摘要与必要字段，日志/输出不含凭据与原始签名报文。`digest` 列为含 signature 的整包摘要（防篡改与一致性去重主键），`receipt_digest` 列为回执正文摘要（不含 signature，与 Catalog 记账一致）；后者对既有私有库按需迁移回填，正文不可解析的旧行留空并仅由该行自身拒绝 |
| `opening-account.mjs`（私有，仅受信宿主加载） | WorkBuddy 发布账号范围证明：完整 OAuth 2.1 PKCE S256 流程 + 宿主 Ed25519 签名（见「账号范围证明」节）；不发布到普通插件 |
| Catalog `kiwi-catalog-opening-receipt --db <库>` | 唯一传输目标；`recorded` 才算已登记 |
| Catalog `kiwi-catalog-opening-status --db <库>` | 只读状态投影（见下） |

## 运行

环境变量（与 control-loss 交付一致）：

```
KIWI_CATALOG_PUBLIC_BASE_URL=https://catalog.example
KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX=<Catalog 签发公钥>
KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX=<宿主公钥>
KIWI_CATALOG_OPENING_ARTIFACT_DIGEST=sha256:<已核验程序摘要>
```

```
node kiwi/integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/installation-delivery.mjs \
  --watch --state-dir <私有目录绝对路径> \
  --receiver <已核验 kiwi-catalog-opening-receipt 绝对路径> \
  --db <Catalog 隔离库绝对路径> \
  --status-cmd <已核验 kiwi-catalog-opening-status 绝对路径> \
  --provider <受信 adapter 模块绝对路径>
```

- `--watch`（生产形态）：循环「核验→入队→交付」，并在 `<state-dir>/publish.sock` 托管首次公开控制通道。把 Catalog API 进程的 `KIWI_CATALOG_OPENING_CONTROL_SOCKET` 指向该 socket。收到 Catalog 的首次公开质询时，`sourceForReceipt` 按质询携带的 `receipt_digest`（回执正文摘要，即 Catalog 记账的 `canonical_digest(receipt)`）从本队列精确定位唯一 `recorded` 行读回原安装记录（原记录读取接口），复用 `createPublicationResponder` 独立重读核验（正文、签名、部署、控制权等）后才签名，每个质询只签一次；零命中或多行歧义一律暂停，不以整包摘要降级回查。控制计数的归账取自被签名报文自身携带的 `receipt_digest`，只计入对应 `recorded` 行，并发质询之间互不串账。
- `--once`：单次交付后退出。首次运行自行创建私有队列（`capture` 建库），不依赖先启动 `--watch`。退出码：`0` 已登记；`1` 尚未登记（等待可信输入或传输失败，可重试）；`2` 终态异常（`conflict`/`rejected`，或现存记录拒绝换回执的 `installation_changed`，需人工处理，不自动重投）。`installation_changed` 时仍输出一条 `installation_delivery`（`attempts:0`）作为只读汇报，不投递。
- `--status`：只读汇报，绝不创建队列库；库不存在时 `delivery` 为 `absent`。输出 `{"delivery":{status,attempts,digest,expires,control_challenges,control_at}|absent, "store":{"state":…,control_review_required,signing_pending}|"unchecked"|"absent", "grants":"none"}`。
- `installation_delivery` 事件的 `attempts` 是本轮触投行的投递租约号合计（每行投递一次记其投递后的累计 `attempts` 值）；`0` 表示本轮未投递。其余计数（`queued`/`recorded`/`conflict`/`rejected`/`stale`）为整库当前状态分布。`--once` 的结果状态始终取本 `opening_ref` 自身行，不读其他申请的行。

## 状态语义（不声称经营权）

`store.state` 直接来自 Catalog 只读投影（复用 `opening_center` 的同一投影逻辑）：

| 状态 | 含义 |
| --- | --- |
| `absent` / `unchecked` | Catalog 尚未登记本安装（或本入口尚未查询过）；不要与 `awaiting_deployment` 混淆 |
| `awaiting_deployment` | 已登记，尚待签发部署授权（店主原申请的初始阶段，非「未登记」） |
| `awaiting_device` | 已登记，等待原设备注册（等待设备） |
| `issued` | 部署授权已签发（已签发） |
| `authorized` | 设备已激活授权（预绑定） |
| `bound` | 运行时已绑定（已绑定；首次公开控制通道在此之后才会被调用） |
| `published` | 名片已公开（已公开） |
| `canceled` / `expired` / `needs_review` | 撤回 / 过期 / 控制权失效待复核（`control_review_required:true`） |

Catalog 只读投影在已登记且可核验时返回对象 `store`（含 `state` 与 `control_review_required`、`signing_pending` 两个布尔值，`needs_review` 下 `signing_pending` 为 `false`：签发流程已暂停待控制权复核，并非仍在等待签发）；未登记时为 `absent`。

所有状态都只是事实汇报；`grants` 恒为 `none`。任何状态（包括只读回执的 `issued`）都不等于已授予开店经营权，经营权以 Catalog 自有记录与所有者会话为准。签发（`issued`）与设备领取（`awaiting_device`→`authorized`）、已绑定（`bound`）、名片公开（`published`）是相互独立的阶段，逐一达成而非一次授予。

## 防重复签发 / 错误重投

- 同一 `opening_ref` 只保留第一份仍在有效期的已核验回执；重跑 `--once`/`--watch` 对已 `recorded` 记录不再交付。
- 仅「已过期且仍处 queued」的记录可被新核验回执替换；`recorded`/`conflict`/`rejected` 终态永不被覆盖。
- 新核验结果与终态记录不一致时报 `installation_changed` 并停止，不改写、不重投。
- 传输失败按回执剩余有效期退避重试；回执过期即停，不会把过期回执递给接收命令。
- 接收命令以 `recorded` 应答为唯一「已登记」依据；`conflict`（如安装已被其他记录占用）与 `rejected`（证据不合法，多为环境配置不符）均终止。真实接收命令的退出码约定为：`0` 仅 `recorded`/`held`，`2` 为 `conflict`/`rejected`，`1` 为 `unavailable`；JSON 状态与退出码不一致时一律按 `unavailable` 退避重试（失败关闭），不把不一致应答当作终态。

## 无可用可信输入时（对接条件）

attestation 失败输出 `attestation_unavailable`（不泄露内部细节）。必须同时满足才会生成回执：

1. 受信 provider 注入全部 adapter，且签名句柄与 `KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX` 为同一密钥对；
2. 当前账号可认证，账号范围内原申请为 active、与 artifact digest 一致、确认窗口未过期；
3. 账号范围内恰好一个应用，且当前部署 `installed`、`canManage`、`verifiedAt` 新鲜；
4. 运行时名片可独立读取且与已核验程序摘要、申请 profile 完全一致（含 `kiwi-signature` 方案）；
5. Catalog 侧四个公开环境变量与宿主/签发公钥一致，接收命令与隔离库绝对路径已核验；
6. v2 回执另需：原申请受信预留的 `workbuddyAccountRef` 与本次独立核验的账号范围一致；账号范围本身由私有 `opening-account.mjs` 的完整 OAuth 2.1 PKCE S256 流程私下核得（见下节）。

## 与控制权失效通知的关系

本入口不处理失权。宿主确认失去管理权时，仍由现有 `control-loss-delivery.mjs`（可共用同一 `--state-dir`）向同一接收命令投递签名失权通知；Catalog 侧会将对应安装转为 `needs_review`，本入口的状态输出随之反映 `control_review_required:true`。

## 安装回执 v1 / v2

回执 purpose 有两代，正文仅差一个字段，两代绝不混用：

- `kiwi.workbuddy-installation.v1`：历史形态，仅用于未预留账号范围的旧申请；正文中不得出现 `account_scope`。
- `kiwi.workbuddy-installation.v2`：仅当原申请（受信预留记录）声明了 `workbuddyAccountRef` 且其等于本次独立核验的当前账号范围（`sha256:` + 64 hex）时签发；正文为 v1 全部字段外加且仅加 `account_scope`，值恒等于该已核实账号范围。

attestor、投递端独立校验（`installation-delivery.mjs`）、首次公开控制复核（`publication-control` 经 `controlReader`）与失权通知（`control-loss-delivery.mjs`）对两代的字段校验范围一致：v2 必带且 `account_scope` 匹配，v1 必不带；唯一应用、完整清单、单店、管理权、时效、实际运行制品等原有门槛全部保留，v2 不放宽任何一项，也不发明新的平台证据。

## 账号范围证明（私有 `opening-account.mjs`）

`opening-account.mjs` 仅由受信宿主加载，不进入普通插件、专家资产或模型可见面。导出：

```
createWorkBuddyAccountProof({audience, clientId, redirectUri, scope, clientSecret,
  currentAccount, presentAuthorization, awaitCallback, sign, publicKey, fetchImpl})
// => async ({accountScope, merchantId, requestId, audience}) => ({proof, signature})
```

每次调用完整执行真实 OAuth 2.1 PKCE S256 流程（对照 `src/cloud/managed-upgrade/workbuddy-identity.ts`）：

1. 预检：`currentAccount()` 独立核验的账号范围必须等于调用传入的 `accountScope`；
2. 生成一次性 `state` 与 `verifier`，`code_challenge = base64url(sha256(verifier))`，拼官方授权端点 `https://www.workbuddy.cn/openapi/v2/authorize` 的授权 URL（`response_type=code`、固定 `client_id`/`scope`/`redirect_uri`、`prompt=consent`、`code_challenge_method=S256`），交 `presentAuthorization(url)` 由宿主呈现；
3. 回调协议：宿主在 `redirect_uri`（HTTPS、无 userinfo/query/fragment）捕获浏览器重定向 query 的 `state` 与 `code`，调用 `awaitCallback({state, started})` 返回 `{state, code}`；`state` 与本流程的待定值经 SHA-256 恒时比对，跨申请、过期（>300s）、错误或重放的回调一律拒绝，每个待定授权只消费一次；
4. 私下兑换：POST 官方 token 端点（`authorization_code` + `code_verifier` + `client_secret`，redirect: error，10s 超时）；仅接受 `token_type=Bearer`、非空 `access_token`、`open_id` 与正整数 `expires_in`，拒绝任何 error；
5. 账号匹配：`scope = "sha256:" + sha256(JSON.stringify([clientId, open_id]))`（统一固定应用客户端，不含会话或设备），必须与 `accountScope` 完全一致；随后 `currentAccount()` 再次重核仍为同一范围，否则整体失败；
6. 签发 proof：`{purpose:"kiwi.workbuddy-account.v1", audience, account_scope, merchant_id, request_id, issued_at, expires_at}`，`expires_at = issued_at + 240`（协议上限 300s 之内），Ed25519 对 `canonical_bytes(proof)` 签名（128 小写 hex），并先用宿主公钥 `publicKey`（即 `KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX` 对应密钥，沿用可信宿主签署通道）验签自证后才返回 `{proof, signature}`。

失败统一抛 `WORKBUDDY_ACCOUNT_UNVERIFIED`，稳定错误码、不泄露内部细节。`clientSecret`、`code`、`verifier`、`access_token`、`open_id` 等一切 OAuth 数据只存在于本模块私有执行路径内：不返回、不打印、不写入任何日志或事件输出。proof 不携带原始 open_id、code 或任何密钥。
