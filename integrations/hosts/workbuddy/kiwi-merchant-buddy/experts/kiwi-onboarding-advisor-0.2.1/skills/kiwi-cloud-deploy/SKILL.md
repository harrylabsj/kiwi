---
name: kiwi-cloud-deploy
display_name: Kiwi 云端接待部署
display_name_en: Kiwi Cloud Reception Deploy
description: Deploy or in-place upgrade the Kiwi merchant reception runtime to the merchant's own WorkBuddy cloud app (resolve a release once and verify the locked package → back up and preserve identity → publish through capabilities explicitly present in the current WorkBuddy session → self-check → guide owner confirmation) with no-forgery rules. Use for 一键开通云端接待、升级云端接待服务、云端接待部署排障；不用于自有服务器部署。
description_zh: 按当前会话实际提供的 WorkBuddy 云端应用工具部署 Kiwi 商家接待运行时，自检并引导商家本人确认上线；缺少必要工具时停止并说明。
description_en: Deploy the merchant reception runtime to the merchant's own cloud app step by step, self-check, and guide the go-live confirmation.
category: 商业服务 > 软件/建站/技术开发
version: 0.3.8
author: harrylabsj
---

# Kiwi 云端接待部署

本技能把 Kiwi 商家接待运行时部署到**商家自己账号名下**的云端应用，并引导商家完成上线确认。部署由商家本人控制；每一步仅依据当前会话实际提供的工具、权限和回执，不对平台的其他能力作概括判断。

工具边界：每次执行前检查当前会话实际列出的 WorkBuddy 应用发布、查看和下线能力及参数。不得假设工具名、可用性、参数、应用复用语义或回执字段；仅在真实工具清单明确提供相应能力时才调用。缺少发布、应用身份核验或状态检查所需能力时，停止对应步骤并说明限制，不借用其他平台的 Sites 工具，也不编造工具或回执。云端模块是否需要开通以当前产品包和平台真实要求为准，不作旧版本断言。

**执行语义（0.3.8）**：本专家用于真实安装与原地升级。用户明确要求安装/升级时，脚本在完成 tarball 完整性、来源与安装副本校验后返回 `executionAuthorized:true`；该字段只表示校验通过、可以进入本技能的发布流程，不是平台签名。发布动作仍必须由当前会话真实提供的 `workbuddy_sites_deploy` 执行，平台费用/授权弹窗由用户本人确认，失败或回执不符时停止。

**原地升级实机验证（2026-11-12，已发生的一次真实操作）**：在一个 WorkBuddy 企业版账号的既有云应用上，把运行时从 `0.12.26` 原地升级到 `0.12.29`：同一应用 ID、同一公网域名、同一沙箱状态目录均保留；升级后 `livez=200`、`readyz` 四项全 ok。做法是**只替换程序文件、逐字节保留 `cloud.config.json` 与 `pilot/merchant.yaml`，再对同一目录、同一应用重新发布**（详见「升级流程」）。同一次操作还确认：平台没有暴露版本号的只读端点；云模式没有周期性备份任务；公共 npm registry 上当时并不存在该版本包（`latest` 仍是 0.12.28）。该结论只覆盖这一次、这一种做法，不推广成"任何版本都能原地升级"。

固定参数：云端应用/站点名一律用「**Kiwi商家接待**」。已有就复用，**绝不新建第二个**；首次部署后的再次发布必须复用**同一个应用**（换应用会换公网域名，后续校验全部失效）。

## 随包资源与执行目录

使用 `scripts/cloud-session-cli.mjs`。首次开通或升级默认只解析一次官方 npm 的 latest。已知目标版本和 SHA-512 时，传入 `--version` 和 `--integrity` 可固定发行包。预检使用 npm 12.2.2，脚本会选用指定路径或 Node 自带的该版本，也可以在当前隔离会话下载并校验官方 npm 工具包。使用 Python 3 与兼容的 Node（22.x 从 22.22.2 起、24.x 从 24.15.0 起，或 26 以上）。

`first-publish/` 是随包固定的首次发布取址入口目录，只含 `index.js`、`package.json` 和 `README.md`；它不解析、不安装、不固定云端运行时版本，也不含商家数据或凭据。它只用于取得 `--origin`，候选包与正式运行时仍由第 1 步锁定并完整校验。

## 硬规则（先读，任何一步都不例外）

1. **不伪造回执**：每一步只汇报平台/命令真实返回的状态与非敏感错误码；先剔除凭据、口令、请求头、分享链接及其他敏感内容，不加工成"应该成功了"。
2. **不代点弹窗**：平台发布/费用/授权确认框由商家本人点击；技能只说明弹窗含义（费用/额度以弹窗显示为准），不催促、不代确认。
3. **半公开凭据不输出**：平台回执里的 publishableKey、token 等凭据字段不贴出、不记录、不转述；只使用应用标识与公网链接这类公开字段。
4. **配额不足立即停止**：回执出现配额/云服务不可用信号（如 `cloud_service_unavailable`、`useLocalImplementation: true`）时，如实说明并停止；**不做任何本地兜底实现**，不代商家清理或升级配额。
5. **摘要或来源不符停止**：本次锁定的 tarball SHA-512、签名身份、来源提交、包内 manifest 或安装副本任一不符时停止；不得重新解析 latest、更换源或版本绕过。
6. **发布失败安全上报**：当前会话明确提供的 WorkBuddy 发布工具失败时，上报真实状态、非敏感错误码及脱敏说明，**不修改部署包内容重试**（尤其不许改 `cloud.config.json` 的 origin）；商家决定后续。
7. **秘密只由商家本人处理**：一次性管理员口令、配对码、token、密钥或验证码不得读入模型上下文、复制到对话、日志、文件或摘要。若命令会把秘密输出到模型可见的 stdout，或不能确认输出仅呈现给商家本人，停止该操作；引导商家在其本人可见的安全终端/工作台直接查看并录入，助手不读取、不转述。
8. **不承诺免费或 7×24**：费用以平台弹窗为准；不说"永久在线"。约 3 秒冷启动仅为历史观察，不保证适用于当前版本或平台状态。
9. **上线判断只认工具且必须分层**：只有当前会话真实提供且调用成功的 Kiwi Catalog 状态查询显示 `card.published` 且 `presence=fresh` 才能说"名片已发布、心跳正常"；这只证明连接/名片/心跳，不能证明买家搜索命中或询价成功。买家搜索与询价回执未实测时写"未验证"。工具不可用或结果不符时如实说明卡点。
10. **不读取、不转述配对码**：Catalog 配对码由商家本人在工作台与授权页两处核对；配对码和链接都不是授权凭证。

11. **发布目标由「本地目录 + 绑定标记」决定，不是按 appId 参数指定**：平台发布工具按「这个目录属于哪个应用」的记录去覆盖对应应用。工作区根目录里的 `.wbapp_<appId>.genie`（含 `appId`/`name`/`localDir`/`appType`）就是这条记录——**不得删除、不得搬移、不得改 `localDir`**；目录换了或标记丢了，发布会**新建**应用和新域名（11-11 与 2026-11-12 均复现）。
12. **每次发布后必须核对回执里的 appId**：出现目标应用 ID 且指向「已存在应用」才算复用成功；出现 `appId=<none>` 或指向新应用，立即停止并如实上报（本地备份可回滚），不得把「发布成功」当成「更新了原应用」。

## 第 0 步：执行前检查

**先核对商家的 WorkBuddy 套餐与 A2A 开通状态**：Kiwi 商家 A2A 接入需要 WorkBuddy 企业版；个人版（包括体验版及其他个人套餐）不包含 A2A。此处检查的是账号/组织的套餐，不是客户端应用版本号。只使用当前会话实际提供的官方账号或组织套餐信息；如没有可靠的只读信息，请商家本人在官方账号/企业管理后台查看套餐，或联系 WorkBuddy 客服确认。不要推断、索取账号密码或让商家粘贴密钥。

- **个人版**：明确说明需升级至企业版才能使用商家 A2A 接入，引导商家通过 WorkBuddy 官方企业版购买/联系入口了解具体套餐、费用和开通流程；由商家本人决定购买并完成确认。在确认企业版和必要开放能力之前，停止本技能的部署与上线，不宣称可以接待采购询价。
- **套餐未知**：请商家先确认；不得把工具存在或网站发布成功当作企业版权益证明，暂不进入 A2A 部署。
- **企业版**：仍需企业管理员按平台实际流程在管理后台开放平台创建应用、配置 Client Credentials 并在目标 Agent 开启 A2A；凭证由管理员在安全界面处理，不进入对话、模型输出或日志。确认真实可用能力后才继续。
- **目录分享码代管/分发**：企业版不等于获准第三方目录代管或分发分享码；该许可仍待产品侧书面确认，确认前不要操作或引导商家使用该能力；不得把运营总开关默认启用视为平台许可或商家授权，也不作为 A2A 已可上线的依据。

1. **确认账号已连接**：先确认商家已连接 Kiwi 商家账号（有 `kiwi_catalog_get_merchant_profile` 时调用确认；没有则询问商家是否已连接，未连接先走注册开通，再回来部署）。
2. **检查会话工具**：检查当前会话真实工具清单与参数；缺少必要能力就停止该步骤并说明，不猜工具、不改用其他平台的发布工具。工具存在但参数/回执与下述步骤对不上时，以平台实际为准并如实记录差异。
3. **检查本地能力与信任链**：确认 Node、Python 和可信来源验证能力。部署工具自行选择或隔离下载经过校验的 npm，安装阶段禁用脚本并隔离用户凭据。已有服务升级需查明此前已验证版本、应用身份和数据恢复能力；未知时停止，不能跳过防降级。
4. **执行授权**：用户明确要求安装/升级即为本次执行授权；脚本在完整性校验通过后返回 `executionAuthorized:true`，不再要求额外环境变量或平台预授权。平台费用/授权弹窗仍由用户本人确认；未获用户请求时不得覆盖现网。

## 首次开通流程（严格按序）

### 1. 取包并校验摘要

仅在隔离的本地测试目录调用预检入口，绝不在含商家凭据或真实发布目录运行。执行前需确认脚本所在目录及 Node、Python 的绝对路径，并由可信环境提供干净 PATH；不读取或输出密钥：

```sh
node <技能目录>/scripts/cloud-session-cli.mjs stage --parent <独立私有测试目录> --node <node绝对路径> --python <python3绝对路径> --previous <已核验旧版本或 initial>
```

仅在可靠核实账号中不存在既有应用时，可将 `--previous` 设为 `initial`；已有应用须提供已核验旧版本，无法核实则停止。该参数只是操作声明，不是应用不存在的证明。默认 `stage` 查询一次 latest，通过独立版本和摘要恢复时只查确切版本；metadata 查询保持 20 秒超时，锁定 tarball 下载使用 120 秒超时且最大 128 MiB；两步均验证来源/字节，下载时禁用安装脚本并核验云包文件清单与安装副本。取包/下载超时即停止，不换源、不换版本；**安装阶段的超时不等于依赖损坏**，按「安装失败与断点续跑」在同一个 session 目录续跑。返回的 sessionDirectory 是测试会话路径；继续前用以下命令复验该会话，不允许重新解析 latest：

```sh
node <技能目录>/scripts/cloud-session-cli.mjs verify --session <sessionDirectory> --node <node绝对路径> --python <python3绝对路径>
```

任何 `HOLD`、签名/摘要不符、回退、超时、依赖缺失或会话身份异常均停止，不自动换版本。**安装阶段的可续跑失败**（`ISOLATED_INSTALL_FAILED` 且诊断里 `resumable:true`）：经商家明确确认后，用 `resume` 在同一 session 目录继续安装并复验，不得删除或重建该目录，也不得借此更换版本或来源。**本技能按本次 session 的 stage→verify 回执判断版本与来源；`executionAuthorized:true` 表示完整性/来源校验通过、可以进入发布流程，但不替代平台发布回执。** 真实发布前仍必须完成发布目录备份与身份文件保留核对。

### npm 预检与原会话恢复

- 传入的 `--npm` 为可选的绝对路径。工具会核实实际版本并使用同一个 Node 执行安装和审计。当宿主使用 npm 10 或 12.2.0 时，工具在私有会话中使用固定的 npm 12.2.2，复用下载时重新校验工具包的 SHA-512。
- `stage` 在完成候选包 SHA-512 与防降级检查后写入 `transaction.json`，随后验证签名、来源、归档与安装树。该文件记录候选身份。执行资格以完整 `verify` 成功回执为准。失败时读取 HOLD 后的 `sessionDirectory` 以回到原目录。
- 已有交易锁时，审计中断使用 `verify --session`，安装中断使用 `resume --session`。旧工具首次失败可能只留下 `verified-download.tgz` 与安装副本。此时从维护方认可的发行记录取得原版本、SHA-512 及已核验旧版本，给同一命令补上三个参数。以下是 0.12.32 升 0.12.43 的已核验示例。

  ```text
  node <技能目录>/scripts/cloud-session-cli.mjs verify --session <原预检目录> --node <Node绝对路径> --python <Python3绝对路径> --previous 0.12.32 --version 0.12.43 --integrity sha512-1tqoPQKmkIaPszft/OCl9w2HQzy7LgNKH8bz3M2OwCtazIfD5Szsk279v9gxrE4AEfmfh109y6tDol4Fz8ZMUw==
  ```
- 如果原目录已不可用，在新私有目录执行 `stage --parent` 并传入同一组固定参数，然后 `verify`。固定版本入口只读取官方对应版本的元数据。原记录与候选版本或摘要不符时保留现场，并报告不符项。
- `NPM_NODE_VERSION_UNSUPPORTED` 表示需要兼容 Node。`NPM_TOOLCHAIN_UNAVAILABLE` 时检查官方 npm 源连通性，或传入可信的 npm 12.2.2 路径。`AUDIT_ATTESTATIONS_UNAVAILABLE` 表示审计输出缺少已验证明细。`AUDIT_NOT_CLEAN` 表示审计报告实际列出了目标包的签名异常。`SESSION_BUSY` 表示另一个进程正在同一目录校验，待它结束后可重试。
- 把预检结果与 WorkBuddy 对原 appId 的发布回执分别报告。账号续费和发布权限沿用当前会话已确认的状态。

若预检或续跑阶段返回 `ISOLATED_INSTALL_FAILED`，本地私有预检目录会保留 `npm-install-diagnostic.json`（`format:2`）。它只含固定 `INSTALL` 阶段/类别、白名单 errno、数值退出码、白名单 signal、`timeout`/`killed_by_timeout`、`elapsed_ms`/`timeout_ms`，以及 `resumable:true` 与 `resume_action`；不含 npm 原始日志、stdout/stderr、URL、命令参数或凭据。`detailCode` 取值：`INSTALL_TIMEOUT_KILLED`（外层超时被杀，可续跑）、`INSTALL_TIMEOUT`、`INSTALL_SIGNAL`、`INSTALL_SYSTEM_ERROR`、`INSTALL_EXIT_NONZERO`、`INSTALL_OTHER`。不得读取或转述 npm 原始日志；`INSTALL_TIMEOUT_KILLED` 与 `resumable:true` 按「安装失败与断点续跑」处理，其余仍停止上报。

## 安装失败与断点续跑（0.3.7）

2026-11-27 的真实故障：本机到 npm registry 很慢（单个 tarball 60–280 秒，最大 645 秒），隔离目录的 `npm install` 在预算处被 SIGTERM，npm 自行 `exit 1`，旧诊断把它归成 `INSTALL_EXIT_NONZERO`；助手据此误判成"依赖冲突"，又按"清理并重建临时取包目录"删掉了已下载的 129MB 缓存，第二次照样卡死。结论：**超时不是依赖损坏，重建目录才是让重试无法成功的那个动作。**

规则：

1. 看到 `ISOLATED_INSTALL_FAILED` 先读 `npm-install-diagnostic.json` 的 `detailCode` 与 `resumable`，不要凭症状猜"依赖冲突"。
2. `resumable:true`（含 `INSTALL_TIMEOUT_KILLED`/`INSTALL_TIMEOUT`）→ 停止当前步骤，向商家说明"安装被时限中断、缓存与锁定都在、可在同一目录续跑"，取得商家明确确认后再执行：

   ```sh
   node <技能目录>/scripts/cloud-session-cli.mjs resume --session <sessionDirectory> --node <node绝对路径> --python <python3绝对路径>
   ```

   `resume` 不重新解析 latest、不换源、不改版本：它复用同一目录的 `npm-cache` 与 `node_modules` 续装，然后跑与 `verify` 相同的完整校验（签名、来源提交、安装树、稳定性）。
3. **绝对不要删除或重建 session 目录**，也不要"先 rm -rf 再重跑"。删缓存会让下一次从零开始，在慢网下几乎必然再次超时。
4. 单次预算默认 30 分钟，可用 `KIWI_CLOUD_INSTALL_TIMEOUT_MS` 调整（60 秒–2 小时）；它只限制单次尝试，续跑不需要改它。
5. 依赖类真实失败（`ERESOLVE`/`EINTEGRITY`/`ETARGET` 等）不在续跑范围：如实上报白名单错误码并停止，不换版本、不换源。
6. 续跑仍失败两次以上 → 停止，把 `detailCode`、`elapsed_ms` 和"session 目录已保留"报告给商家，请其在本机排查网络或磁盘；不要自行清理。

### 2. 首次发布：取得公网地址

- 先固定一个专用于「Kiwi商家接待」的**发布目录**；第 1 步的 tarball、解包目录和随后生成的临时目录都放在它的外面。首次发布入口固定为技能包内的 `<技能目录>/first-publish/`：将其中 `index.js` 与 `package.json` 原样复制到发布目录（不要把技能目录或脚本一起发布，也不要加入商家数据或凭据）。该入口只用于取址，不解析、不安装、不固定云端运行时版本；正式运行时使用第 1 步已锁定并验证的候选版本。发布前可在发布目录运行 `node index.js` 做本地启动检查：`/livez` 返回 200，`/readyz` 故意返回 503 且 `ready:false`，不能把该占位入口当作正式运行时已就绪。记下本次发布实际使用的目录绝对路径。
- 调用 当前会话明确提供的 WorkBuddy 发布工具 做**第一次发布**，目的是取得公网地址——prepare 需要 `--origin`，而地址只有发布后才知道。
- 从回执记录**公网地址**（形如 `https://xxx.app.workbuddy.host`）与**应用标识**（applicationId/siteId 等，以回执实际字段为准），并贴给商家。
- 发布确认/费用弹窗由**商家本人**点击；配额/云服务不可用 → 按硬规则 4 停止。
- **回执失联保护（T009）**：发布报错导致拿不到地址或应用标识时，先与商家核对账号里是否已出现「Kiwi商家接待」，确认不存在后才允许再次创建，防止重复建应用。
- 复用与应用身份（2026-11-12 实测确认，详见硬规则 11/12）：发布目标由「发布目录 + `.wbapp_<appId>.genie` 绑定标记」决定，回执会返回可核对的应用标识；对同一目录重新发布会复用同一应用与域名。仍以本次回执为准：拿不到稳定标识或出现新应用时，如实说明并请商家在平台面板核对后再继续。

### 3. prepare：生成部署目录

```sh
node <sessionDirectory>/node_modules/@harrylabsj/kiwi-merchant-cloud/prepare.mjs --origin <第 2 步公网地址> --out <部署目录绝对路径> --admin-bootstrap
```

- `--origin` 必须逐字符等于第 2 步回执的公网地址（prepare 自身会拒绝非 https / 带路径的 origin）。`--out` 要选发布目录之外的**新空目录**：`prepare.mjs` 会拒绝非空目录，不能直接写进已用于首次发布的目录。
- 可选：`--merchant-name <商家显示名>`（缺省写入占位名，工作台会提示商家补设）；`--catalog-url` 缺省即生产 Catalog 地址，不要改。
- 若输出不含秘密，核对 JSON 回执中的摘要与版本和本次锁定 session 的版本及 manifest 聚合摘要一致，不一致 → 停止。若输出含秘密，商家本人在安全界面核对，并只提供非敏感的 `deployment_dir`、`artifact_sha256`、`version`；不可读取完整输出。
- 若 `--admin-bootstrap` 会将口令写入 stdout，助手不得运行或读取该命令输出；改由商家本人在安全终端/工作台直接完成，无法隔离时停止。

### 4. 同一应用再次发布

- 核对 prepare 的回执与文件后，将部署目录中的内容（包括首登所需、仅含派生验证材料的 `admin-bootstrap.json`）复制进第 2 步**同一个发布目录**，覆盖取址用的 `index.js` 与 `package.json`；不要把 tarball、口令明文、私有状态目录或取包临时文件复制进去。第二次调用 当前会话明确提供的 WorkBuddy 发布工具 时使用第 2 步记下的**同一个目录绝对路径**与**同一应用**。历史实测发现换本地目录会新建另一应用，即使指定旧 `applicationId`；当前工具若无法明确保证复用，停在第二次发布前核对，不凭应用名称或参数猜测。
- 失败 → 上报真实状态、非敏感错误码及脱敏说明并停止（硬规则 6）。
- 成功 → 贴回执关键字段；核对公网地址与第 2 步一致，不一致 → 停止并如实报告。

### 5. 自检（对公网地址发 GET，用 Bash curl）

```sh
curl -sS -o /dev/null -w '%{http_code}\n' <origin>/livez
curl -sS <origin>/readyz
curl -sS <origin>/.well-known/agent-card.json
```

- `/livez` → HTTP 200。
- 首次部署用真实部署回执、同一应用 ID、可打开的工作台和 /livez 核验。核对 /readyz 的 identity、storage、policy；空商品时 products 未就绪，留待上线检查。只有网址的回执标「已取得地址」，继续部署自检。
- `/.well-known/agent-card.json` → HTTP 200 且 `url` 字段严格等于公网地址。
- 历史上观察到空闲回收后首个请求可能变慢，但当前表现以实际探测为准；可稍候重试，仍失败 → 上报真实状态、非敏感错误码及脱敏说明并停止，不谎报成功。

### 6. 引导商家发布名片

1. **工作台**：商家本人在安全界面登录 <origin>/admin/login，打开 <origin>/merchant/，从当前实例点击「发布名片」。遇到空商品或当前版本的其他条件卡住时，报告实际状态和原因，保留当前实例供续办。
2. **名片确认**：打开当前实例生成的有效确认页，商家本人输入配对码（如有）、核对公开资料并点击「确认发布商家名片」。名片发布后，由商家在原工作台导入和确认发布商品。

### 7. 上线核对

- 若当前会话实际提供经确认的 Kiwi Catalog 状态查询工具，则调用该工具：`card.published` 且 `presence=fresh` 才宣布名片已发布且心跳正常（硬规则 9）；不得据此宣称采购方可以发现或可以询价。
- 工具不可用（连接器未提供）→ 如实说明无法自动核对，请商家在 Catalog 页面自查，不得宣称已上线或采购方可发现。

## 分享码（WorkBuddy 平台门禁）

平台分享码流程仅在平台已确认允许该用途且商家本人明确授权时使用；当前第三方目录代管/分发许可仍待书面确认，确认前不得引导使用。以下保留现有操作说明供后续核验。

- **登记方式**：商家登录云端工作台 →「WorkBuddy 分享码（平台门禁）」卡片 →
  粘贴平台给的**分享链接** → 提交。目录会在后台带码做一次持钥挑战，通过后状态变
  「已生效」。本卡片不会显示分享码，也不要向商家索要或转述它。
- 已生效后可「刷新状态」「撤销」；撤销后采购方经平台网关无法访问本店。
- 分享链接只能由商家本人在受支持的安全界面处理；不要要求粘贴到模型对话、命令、环境变量或日志。平台许可未确认前，不引导登记或分发。
- 失败含义（如实转述，不要自行改配置）：`pending` 等待平台校验；`invalid` 校验未通过
  （常见原因：链接来自另一个应用、分享码已失效）；`revoked` 已被撤销。
- 分享码**不是**商家身份或业务授权；不要把分享链接写进文档、截图、对话记录或总结。
- **历史平台口径（当前有效性需向平台核对，不得自行保证）**：关闭「发布为网站」后链接立即失效；**删除源任务或源文件不会**让已分享链接失效，必须主动下线；平台**不承诺**分享码有固定有效期，也**不承诺**自动轮换；同一应用重新发布后是否换码暂无文档可确认。
- 排障：外部访问 403 而 `/livez` 正常 → 通常是分享码未登记或已失效；先让商家在
  工作台看状态卡片，再按上面含义处理。

## 升级流程（已有云端接待，原地升级）

云端部署为按需运行：首次部署或商家明确要求升级时，默认解析并锁定一次 latest。断点续跑和旧会话恢复沿用原候选版本与摘要。已部署应用需要更新时，由商家再次发起升级。

以下步骤来自 2026-11-12 的一次真实原地升级（0.12.26 → 0.12.29，应用 ID／域名／状态目录全部保留）。它证明的只是"按这套做法、在这种应用上可行"，不证明平台在极端情况下一定保留沙箱；任何一步与回执不符就停。

1. 第 0 步检查同上（工具、上次已核验版本、本次锁定 session）。
2. 取新版本包并按第 1 步校验（tarball SHA-512、签名、来源提交、包内 manifest）。
3. **先备份，再动任何写操作**
   - 备份目录由随包脚本创建：把旧程序文件**移入** `<发布目录>-<时间戳>-backup`（rename，不产生删除事件），保留文件（`cloud.config.json`、`pilot/`）复制一份进去。这是唯一可靠的本地回退点；回退就是把备份里的条目移动回发布目录。
   - 不要用「整目录复制 + 逐文件删除覆盖」或手工 `rm -rf` 实现替换：WorkBuddy 会对单条命令里的大量删除（阈值 50）弹「高风险/批量删除」拦截，逐文件删除会触发该确认并打断流程；移动式备份既保留回退点又不触发它。
   - 状态目录在云端沙箱内（如 `/workspace/.kiwi-runtime-<名称>`），本地通常不可见；**云模式没有周期性备份任务**（`runBackup` 只接在本地 CLI 运行时上，云端 bootstrap 不注册），不要假设平台已备份，也不要把"应用在线"当成有备份。
4. **身份与数据保全（漏了这步就换身份/换数据目录）**
   - **升级已有应用不走 prepare**：直接用本次 session 的 `node_modules/@harrylabsj/kiwi-merchant-cloud` 作为 `--staged`。`prepare.mjs` 只用于首次开通；它每次都会生成**新** `pilot/merchant.yaml`（新 agent_id）和**新** `cloud.config.json`；`data_dir` 缺省是 `/workspace/.kiwi-runtime`，与现网常见的 `/workspace/.kiwi-runtime-<名称>` **不同**。
   - 所以**禁止把 prepare 产物整目录覆盖到发布目录**。只替换程序文件：`app/`、`contracts/`、`scripts/`、`index.js`、`package.json`、`build-manifest.json`、`package-lock.json`（内容取新包的 `deployment-lock.json`）。
   - 用随包脚本做这一步，不要手工 `cp -r`：

     ```sh
     node <技能目录>/scripts/upgrade-in-place.mjs --publish-dir <发布目录绝对路径> --staged <新版本包目录绝对路径> --dry-run
     node <技能目录>/scripts/upgrade-in-place.mjs --publish-dir <发布目录绝对路径> --staged <新版本包目录绝对路径>
     ```

     脚本把旧程序文件移入 `<发布目录>-<时间戳>-backup` 后拷入新文件，只替换上面那批程序文件，**逐字节保留** `cloud.config.json` 与 `pilot/merchant.yaml`；回执给出替换前后版本、保留文件哈希、`backup_mode:move`、`moved_into_backup`、`not_replaced` 与 `rollback` 提示；`--dry-run` 只报告不落地。新版本缺少的目录（如 `contracts/`）会保留现网副本并记入 `not_replaced`，不会制造空洞。新版本自带配置与现网配置不一致时只记录到 `staged_config_differences_not_adopted`，不采用。
   - 替换后自己再核对一遍：`cloud.config.json` 的 `public_origin`、`data_dir`、`profile`、`products_file` 与升级前一致，且 `pilot/merchant.yaml` 哈希不变。
   - 不要用 `--admin-bootstrap`：那会重置既有工作台凭据。
5. **复用同一应用发布**：对**同一个目录绝对路径**、**同一个应用**调用发布工具。回执的 applicationId 与公网地址必须与升级前一致；不一致立即停止、如实上报，不新建第二个应用（换应用就换域名，配对与分享全部失效）。
6. **确认新版本真的生效（平台没有版本端点）**
   - 常规自检：`/livez` 200、`/readyz` 200 且 `ready:true`、`/.well-known/agent-card.json` 200 且 `url` 等于公网地址。
   - 但 `livez`/`readyz`/`agent-card` **都不返回版本号**。必须另拿一项证据：① 部署回执或部署历史里的内容哈希与升级前不同；② **版本独有探针**——从新包与上一版包里各找一条只在目标版本存在的公网路由或静态资源，对公网抓取比对（示例：0.12.41 新增 `/merchant/product-help.html`，0.12.40 下为 404；0.12.30 可用 `/merchant/` 页面的 `plan_code`/`active_limit`）；③ 商家本人界面上的版本标识（若存在）。
   - 探针必须先用新旧两份包在本地 `grep` 确认「有/无」差异，再对公网请求；只比 200 不算证据，403/门禁参数缺失时说明未取到。
   - 三项都拿不到 → 报告"无法确认当前运行版本"，不得宣称升级完成。
7. **数据保留的判定标准（"域名没变"不是证据）**
   - 文件商品源下 `readyz` 的 `products: ok` 要求 dataDir 里 `products.json` 非空且能描述 SKU——它通过，才说明原状态目录还在；`storage: ok` 说明该目录可读写；`identity: ok` 说明签名身份仍在。
   - 外部没有暴露 agent_id 的只读端点，agent_id 连续性只能间接证明（profile 未变 + identity ok），**不得断言**。
   - 商品条数、账本／磋商记录、Catalog 配对状态由商家本人在工作台逐项核对；助手不读取一次性口令，也不把商品条数当成磋商记录已保留。
8. **数据目录与备份的边界（平台口径 + 实测）**
   - 运行实例的数据目录（如 `/workspace/.kiwi-runtime-<名称>`）跟随实例：只要不重新发布、不删除应用，它不会因为本地发布目录丢失而消失；这也是原地升级能保住身份与商品的前提。
   - 平台**没有**实例数据目录的整包导出能力；云服务管理页的数据库与文件存储导出**不含**实例内目录（实测该应用云数据库为空表、`public.products` 不存在、文件存储只有 `users`/`shared`）。
   - **禁止在应用运行中直接拷贝 SQLite 文件**：WAL 未合并时得到的是不一致副本，不能当可恢复备份。
   - 公开只读接口 `/public/v1/updates/snapshot` 在现网实测即使不带任何凭据也返回 422「公开 Feed 不接受凭据」（网关转发时注入了凭据头），不能当导出通道。
   - 云模式无法导出实例数据目录；升级前**必须**完成发布目录整目录备份，并逐字节保留 `cloud.config.json` 与 `pilot/merchant.yaml`。向商家说明「云端数据目录没有整包备份、升级只保证程序文件替换与本地回退」，商家确认接受后才升级；没有本地备份时不得升级。

9. **来源如实标注**：只使用公共 npm registry 上真实存在的版本；若 tarball 或版本在 registry 不可验证，必须说明"这不是 registry 发行版"并停止。当前验证基线为 `@harrylabsj/kiwi-merchant-cloud@0.12.30`。

## 真实发布（workbuddy_sites_deploy）

1. **发现目标**：在工作区根目录（`.wbapp_*.genie` 所在目录，不是发布目录本身）运行 `node <技能目录>/scripts/discover-target.mjs <workspace>`，读取 `.wbapp_*.genie` 与 `cloud.config.json`。只接受一个应用；出现多个、缺少 `local_dir` 或 `local_dir_exists=false` 时停止，让商家确认，不新建替代应用。
2. **读取发布参数**：`references/publish-params.json` 提供 `language`、`port`、`installCmd`、`startCmd`；这些来自已验证的 linkluck 发布，不得临场改写。
3. **调用当前会话真实提供的 `workbuddy_sites_deploy`**：

   ```
   action: "deploy"
   directory: <local_dir>            // 必须与 .wbapp_*.genie 的 localDir 完全一致
   appId: <app_id>
   appName: <name>
   domainPrefix: <origin 去掉 https:// 与 .app.workbuddy.host>
   language: "node"
   port: 3000
   installCmd: <publish-params.json 的 installCmd>
   startCmd: <publish-params.json 的 startCmd>
   userAskedToPublish: true
   ```

4. **核对回执**：回执里的 `appId` 必须等于目标应用，`shareLink` 必须等于 `cloud.config.json` 的 `public_origin`。出现 `<none>`、新应用或不同域名立即停止并上报，不重试覆盖。
5. **自检**：对公网地址请求 `/livez`、`/readyz`、`/.well-known/agent-card.json`；版本无法从端点确认时，用部署回执的内容哈希或版本独有标记说明，不得只凭 200 宣称升级完成。

## 暂停与恢复

- **暂停名片/接待**：仅在当前产品界面实际提供该操作时引导商家本人确认；这只改变对应产品中的可发现/接待状态，不表示云端实例停止运行或费用停止。
- **平台应用下线**：若当前会话真实提供经确认的 WorkBuddy 下线能力，或商家本人在平台控制台执行下线，按其实际回执说明结果。下线只表示平台应用访问状态改变；不得推断实例已停止、资源已释放或计费已停止。实例停止与费用状态须分别在平台的运行/账单界面核实。
- **恢复**：仅在确认当前发布能力与应用身份后，按平台实际恢复流程操作；不得假设重发会复用应用或恢复原状态。

## 方案 B 兜底（会话没有发布工具时）

第 0 步发现 当前会话明确提供的 WorkBuddy 发布工具 缺失时：

1. 不尝试变通；向商家说明"本会话缺少平台发布工具，改用方案 B：我把一段提示词给你，你在**普通 WorkBuddy 任务**里粘贴运行"。
2. 会话确实缺少发布工具时，如实说明无法执行真实发布；可给出普通 WorkBuddy 任务的发布提示词（目录、appId、`userAskedToPublish:true`），由商家在另一个具备发布工具的任务里执行，不伪造回执。
3. 商家执行完毕返回本技能会话后，只有当前会话真实列出并确认可用的 Catalog 状态查询工具时才调用核验；否则说明无法自动核验，请商家在 Catalog 界面自行检查，不得宣称已上线或采购方可发现。
4. 两条路的规则完全相同：不伪造、不代点、不输出凭据字段、秘密只由商家本人处理，助手不读取、不展示。

## 常见错误

1. 不核对账号里已有应用就再次创建 → 可能产生第二个「Kiwi商家接待」，域名与配对全部错位；发布回执丢失时必须先核对再创建。
2. 把平台回执里的凭据字段当普通字段贴出 → 半公开凭据，绝不输出。
3. 摘要不符时"重新下载试试" → 应立即停止上报，不换源不重试。
4. 发布失败后改 `cloud.config.json` 或删文件再试 → 禁止；如实上报非敏感错误码和脱敏说明。
5. 一次性口令展示后再次复述或写进总结 → 违反一次性原则。
6. 自检失败仍宣布上线 → 只有工具确认 `card.published && presence=fresh` 才能说名片已发布、心跳正常；不得说买家可发现或可询价。
7. 承诺免费、7×24 或把应用下线等同于实例停止/停止计费 → 费用、实例和访问状态分别依据当前平台回执核实；约 3 秒冷启动是历史观察，不保证当前适用。
8. 使用旧会话工具名称或能力假设 → 以当前真实工具清单为准，缺失即停止，不借用其他平台工具。
9. 升级时把 `prepare.mjs` 的整目录产物覆盖到发布目录 → 会换成新 `data_dir`（缺省 `/workspace/.kiwi-runtime`）和新身份，等于数据没接上；只替换程序文件、保留 `cloud.config.json` 与 `pilot/merchant.yaml`。
10. 用 `livez`/`readyz` 200 就宣布升级成功 → 两者都不返回版本号；必须另有内容哈希或版本独有标记的证据，否则只能说"服务在跑，版本未确认"。
11. 把"域名没变"或"应用 ID 没变"当数据保留证据 → 数据保留要看 `readyz` 的 identity/storage/products 三项语义，商品与账本仍须商家本人在工作台核对。
12. 安装超时后"清理并重建临时取包目录"再试 → 删掉的是唯一的 `npm-cache`，慢网下让重试从零开始；应保留目录并用 `resume` 续装，不得已要删也须商家明确同意。
13. 遇到 WorkBuddy 的「批量删除 1949 项」拦截就换成别的删除方式绕开 → 不要绕开平台确认；先核对目标路径与备份是否就绪，再让商家本人（或经其授权的操作者）确认。
