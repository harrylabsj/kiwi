# Kiwi 平台发布版本台账

最近一次发布与生产部署均为 2026-12-16（北京时间）。各平台状态以对应条目的核验日期为准。本表记录**已观察到的版本与当时状态**，不是实时查询；候选代码、注册表版本、平台审核和实际云端运行分开记录。部署、上线或发布新版本后，应补充平台链接、版本、状态、核验时间与回执；不得以代码提交或审核提交代替上线证据。

## 2026-12-31 商家云 0.12.56 候选

仅选择 merchant-cloud。原应用可选的单商品签名操作默认关闭。单店验收部署须固定原域名、应用、账号、商家、绑定、实例公钥和 SKU，逐次核对商品版本。未开启通用发布权限。私有适配器 0.2.112 的上架和撤下分别需要店主在会话里确认。尚未完成线上验收。

## 2026-12-31 商家云 0.12.55 已发布

[正式发布](https://github.com/harrylabsj/kiwi/actions/runs/52867848586) 对应主线 161ad62，云包 SHA256 为 `0ac544c2d32f7ab8293f962d770a538b3157f844251baf8e7d47a312a0a04886`。原应用已完成单店人工见证绑定和询价，尚未验证公开商品。

仅选择 merchant-cloud。已过期的原店申请由签名续办操作处理。目录无有效绑定、运行时确已过期且本人重新确认才允许续办。有效或结果未知的操作不得重发。WorkBuddy 私有适配器 0.2.111 改为会话内确认，不再启动本机确认网页。确认前后须核实会话归属、原应用与公钥。缺少可信会话或表单能力时停止。适配器与线上云包分别交付，测试客户端的回执不代表正式客户端已支持。

## 2026-12-30 商家云 0.12.54 已发布

[发行及下载核验](https://github.com/harrylabsj/kiwi/actions/runs/52763188047)通过。主线 3746122f2e4fa2a9a50254e5fd89bdf1149e686a，npm 归档 SHA-256 为 53126a82f8b60756115448a945d2d634ed28c17f3f12c968404ec41b1a37bfae。单店实测完成原应用升级及持钥核验，首次绑定因目录出站连接失败未完成。

## 2026-12-30 商家云 0.12.54 候选

仅选择 merchant-cloud。已部署、未绑定的原应用从 WorkBuddy 私有宿主发起认领，运行时通过 /control/original-claim 校验原账号、应用和单次操作签名。独立确认页确认前后核验实例持钥，随后由 Catalog 核对已登记指纹。认领不依赖旧工作台或管理员 Cookie，不授予商品经营权限。正式宿主仍须独立配置原始归属证明与签名方，未配置时拒绝认领。

## 2026-12-30 商家云 0.12.53 已发布

[发布和下载校验](https://github.com/harrylabsj/kiwi/actions/runs/52704946922)通过，来源 3eafaea752ce93f026f75c632a90c8869a7ac3b9，官方归档 SHA-256 为 2713ec110be6e0f400f5ad9ccbef26242ecb1243ebe7017806888687db8c0c7c。发布时的认领实现仍依赖管理会话，单店部署及经营验收另行记录。

## 2026-12-30 商家云 0.12.53 候选

仅限 merchant-cloud。新增店主专用的申请编号查询和实例持钥挑战。挑战绑定原域名、公钥指纹、版本、随机数和过期时间，只证明运行时持钥。原始创建者和当前管理权须独立核验。未改变新店接入条件或目录授权策略，未发布或部署此候选。

发布审计发现 GHSA-p9q2-3w37-w9wr。将 minimatch 锁到 11.0.31，同时对齐 brace-expansion 5.1.6 和 @isaacs/nonrecursive-glob-match 1.1.14，保留跨平台依赖和全部审计规则。

## 2026-12-30 商家云 0.12.52 候选

仅选择 `merchant-cloud` 发布渠道。根包与商家云共用构建版本，本次不发布根包、插件、Catalog 或购物客户端。WorkBuddy 技能和专家需独立审核。

- 在开店和保存分享链接前说明代管、采购方获取条件与撤销范围，保留店主确认及目录条款校验。修复共享浏览器中新连接沿用旧商家授权的问题。
- 更新 Hono 依赖，修正接待测试中已过期的授权时间及 WorkBuddy 经营技能预览版本。
- 发行、验签、同应用升级和买家侧验收分别核对。原地更新须保留商家身份、原始配置、状态和商品，失败时停止并按原应用核对回滚。

## 2026-12-16 kiwi 0.12.51 / Catalog 0.5.37 发布与生产部署

- 发布：受保护 portfolio run [49767636934](https://github.com/harrylabsj/kiwi/actions/runs/49767636934)（`workflow_dispatch`，ref `fee41ffda7124f0a39fde7c2e0e92990291a0ba1`）成功；发布 npm `@harrylabsj/kiwi` 0.12.51、`@harrylabsj/kiwi-merchant-cloud` 0.12.51 和 PyPI `kiwi-catalog` 0.5.37。`@harrylabsj/kiwi-dsh-plugin` 0.1.6 与 `shopping-cli` 3.2.13 未重发。此前签名 dry-run [49762863503](https://github.com/harrylabsj/kiwi/actions/runs/49762863503) 成功。首次 dry-run 因 GHSA-RFGR-CJWV-66J6（semver）被 `SHIPPING_AUDIT_BLOCKED` 拦截，PR #366 将 semver 锁定到 7.8.6 并刷新 source contract 后重跑；首次 publish run 49764891633 因 `test_opening_accounts` 时间边界偶发失败、未发布，重跑成功。
- 部署（kiwi-hk，2026-12-16 18:11–18:13 北京时间，部署完成 10:13Z）：
  - 部署前快照 `/home/kiwi-merchant-v2/backups/pre-0.12.51-final-20261216T101007Z.tgz`（data + config，sha256 f95f4222…）；网关 oauth 备份 `/opt/kiwi-gateway/data/oauth-pre-0.12.51-20261216T101007Z.sqlite`；catalog 快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.37-20261216T101007Z.sqlite`（user_version 66，quick_check ok）。
  - 运行时 `releases/kiwi-0.12.51-20261216T101007Z` 与工作台 `releases/kiwi-0.12.51-workbench-20261216T101007Z`（npm `@harrylabsj/kiwi@0.12.51`）；drop-in `10-kiwi-runtime-0.12.51.conf` / `10-kiwi-workbench-0.12.51.conf`，旧 0.12.50 配置改名 `.disabled-20261216T101007Z` 保留回滚。
  - 网关 `/opt/kiwi-gateway/app` 由 0.12.51 tarball 解包并 `npm install --omit=dev` 后原子切换，旧版保留 `app.prev-20261216T101007Z`。
  - Catalog 新增 `/opt/kiwi-catalog-0.5.37-admin-0.2.37`（PyPI 0.5.37 + 从 tag v0.2.37 源提交 4648249 构建的私有 admin 0.2.37 wheel），drop-in `999999999999999999999999999999999-package-0.5.37-admin-0.2.37.conf`；schema user_version 66 → 67（新增 `workbuddy_account_links`），quick_check ok。
  - shopping-api 3.2.13 未动。
- 验证：五个服务 active；网关 `/health`、两个 OAuth metadata，Catalog `/health` 与 `/portal/dashboard`，`https://veyquo.com/merchant/`、Veyquo agent-card 均 200，`/a2a` 405（预期）；重启后各服务 error 级日志为空。
- 部署后验收：从已发布的 npm 0.12.51 包运行 Veyquo `VQ-001` 2 个的签名非约束链路（search → catalog_card → quote → negotiation → preaccept → agreement_terms → agreement → handoff）全部通过，agreement `agreement-01a27e58-0fc2-76ec-bd37-a04cd2510315`；`verify-release-acceptance` 通过；未下单、未付款、未锁库存。

## 2026-12-16 · WorkBuddy 开店账号绑定与安装状态发行候选

Kiwi 与商家云 0.12.51，配套 [Catalog 0.5.37](https://github.com/harrylabsj/kiwi-catalog/pull/52) 和私有门户 0.2.37（tag `v0.2.37`）。公开渠道选择 npm、merchant-cloud、kiwi-catalog；DSH 0.1.6 与购物客户端沿用原锁定版本。

- WorkBuddy 店主本人确认后建立 WorkBuddy 账号与商家账号的双向唯一关联；只有登记经核验的安装回执后才锁定实际 `app_id`。升级时原单返回只读 `installation` 投影供交叉核对，不授予经营权限。
- 私有门户按登录、本人确认、原店关联和名片发布引导商家，显示原 WorkBuddy 开店申请；未核验归属时不提供切换绑定。
- Catalog schema 升至 67（新增 `workbuddy_account_links`）。升级前备份数据库；`KIWI_CATALOG_REQUIRE_WORKBUDDY_IDENTITY` 仍默认关闭，升级不改变商家授权或保活设置。旧版不能直接打开新版数据库。
- 本条记录为候选准备。正式发行需通过签名预演和受保护环境审批。实际部署和指定测试商品的验收回执另行核对；回退时保留原店数据，待部署方核对兼容性后恢复上一批已验签的程序。

## 2026-12-15 kiwi 0.12.50 / Catalog 0.5.36 发布与生产部署

- 发布：受保护 portfolio run [49519007191](https://github.com/harrylabsj/kiwi/actions/runs/49519007191)（`workflow_dispatch`，ref `57b60e684e984c46728175402537241b9e04140d`）成功；发布 npm `@harrylabsj/kiwi` 0.12.50、`@harrylabsj/kiwi-merchant-cloud` 0.12.50 和 PyPI `kiwi-catalog` 0.5.36；`@harrylabsj/kiwi-dsh-plugin` 0.1.6 与 `shopping-cli` 3.2.13 未重发。
- 部署（kiwi-hk，2026-12-15 20:12–20:13 北京时间，部署完成 12:14Z）：
  - 部署前快照 `/home/kiwi-merchant-v2/backups/pre-0.12.50-final-20261215T121114Z.tgz`（data + config）；网关 oauth 备份 `/opt/kiwi-gateway/data/oauth-pre-0.12.50-20261215T121114Z.sqlite`；catalog 快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.36-20261215T121114Z.sqlite`（user_version 66，quick_check ok）。
  - 运行时 `releases/kiwi-0.12.50-20261215T121114Z` 与工作台 `releases/kiwi-0.12.50-workbench-20261215T121114Z`（npm `@harrylabsj/kiwi@0.12.50`）；drop-in `10-kiwi-runtime-0.12.50.conf` / `10-kiwi-workbench-0.12.50.conf`，旧 0.12.49 配置改名 `.disabled-20261215T121114Z` 保留回滚。
  - 网关 `/opt/kiwi-gateway/app` 由 0.12.50 tarball 解包并 `npm install --omit=dev` 后原子切换，旧版保留 `app.prev-20261215T121114Z`。
  - Catalog 新增 `/opt/kiwi-catalog-0.5.36-admin-0.2.36`（PyPI 0.5.36 + 从 tag v0.2.36 源提交 2d12cd5 构建的私有 admin 0.2.36 wheel），drop-in `99999999999999999999999999999999-package-0.5.36-admin-0.2.36.conf`；schema user_version 66 未变，quick_check ok。
  - shopping-api 3.2.13 未动。
- 验证：五个服务 active；网关 `/health`、两个 OAuth metadata，Catalog `/health` 与 `/portal/dashboard`，`https://veyquo.com/merchant/`、Veyquo agent-card 均 200，`/a2a` 405（预期）；重启后各服务 error 级日志为空。
- 部署后验收：从已发布的 npm 0.12.50 包运行 Veyquo `VQ-001` 2 个的签名非约束链路（search → catalog_card → quote → negotiation → preaccept → agreement_terms → agreement → handoff）全部通过，agreement `agreement-01a279a0-1c3c-716b-af2a-0b5272a5bdbd`；`verify-release-acceptance` 通过；未下单、未付款、未锁库存。

## 2026-12-15 · 原店升级与开店授权发行候选

Kiwi 与商家云 0.12.50，配套 [Catalog 0.5.36](https://github.com/harrylabsj/kiwi-catalog/pull/50) 和私有门户 0.2.36。门户标签已核对。公开渠道选择 npm、merchant-cloud、kiwi-catalog。DSH 0.1.6 已在 npm 发行，购物客户端沿用原锁定版本。

- 原发布目录丢失时，已受管实例可走受管升级。其他实例需验证同一应用的绑定、版本和配置来源，支持原店导出或已有独立备份。缺少可信来源时保留原店。
- Catalog 统一商品搜索与店铺名片的在线状态判断，提供只读安装回执核对。部署升级不会自动开启保活、改变商家授权或关闭工作台。
- 本条记录为候选准备。正式发行需通过签名预演和受保护环境审批。实际部署、指定测试商品的验收回执及 WorkBuddy 上架分别核对。回退时保留原店数据，待部署方核对兼容性后恢复上一批已验签的程序。

## 2026-12-15 kiwi 0.12.49 / Catalog 0.5.35 发布与生产部署

- 发布：受保护 portfolio run [49446702027](https://github.com/harrylabsj/kiwi/actions/runs/49446702027)（`workflow_dispatch`，ref `6b42384ff4b479629b55ea1ba431feba936c2d7c`）成功；发布 npm `@harrylabsj/kiwi` 0.12.49、`@harrylabsj/kiwi-merchant-cloud` 0.12.49、PyPI `kiwi-catalog` 0.5.35 和 `@harrylabsj/kiwi-dsh-plugin` 0.1.6，`shopping-cli` 未选。registry 回读确认上述版本。
- 部署（kiwi-hk，2026-12-15 11:00–11:03 北京时间，部署完成 03:05Z）：
  - 部署前快照 `/home/kiwi-merchant-v2/backups/pre-0.12.49-final-20261215T030052Z.tgz`（data + config）；网关 oauth 备份 `/opt/kiwi-gateway/data/oauth-pre-0.12.49-20261215T030052Z.sqlite`；catalog 快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.35-20261215T030052Z.sqlite`（user_version 64，quick_check ok）。
  - 运行时 `releases/kiwi-0.12.49-20261215T030052Z` 与工作台 `releases/kiwi-0.12.49-workbench-20261215T030052Z`（npm `@harrylabsj/kiwi@0.12.49`）；drop-in `10-kiwi-runtime-0.12.49.conf` / `10-kiwi-workbench-0.12.49.conf`，旧 0.12.47 配置改名 `.disabled-20261215T030052Z` 保留回滚。
  - 网关 `/opt/kiwi-gateway/app` 由 0.12.49 tarball 解包并 `npm install --omit=dev` 后原子切换，旧版保留 `app.prev-20261215T030052Z`。
  - Catalog 新增 `/opt/kiwi-catalog-0.5.35-admin-0.2.35`（PyPI 0.5.35 + 从源提交 621837b 构建的私有 admin 0.2.35 wheel），drop-in `9999999999999999999999999999999-package-0.5.35-admin-0.2.35.conf`；schema user_version 64 → 66，quick_check ok。私有 tag v0.2.35 尚未创建。
  - shopping-api 3.2.13 未动。
- 验证：五个服务 active；网关 `/health`、两个 OAuth metadata，Catalog `/health` 与 `/portal/dashboard`，`https://veyquo.com/merchant/`、Veyquo agent-card 均 200，`/a2a` 405（预期）；重启后各服务 error 级日志为空。
- 部署后验收：从已发布的 npm 0.12.49 包运行 Veyquo `VQ-001` 2 个的签名非约束链路（search → catalog_card → quote → negotiation → preaccept → agreement_terms → agreement → handoff）全部通过，agreement `agreement-01a277ab-0d3c-736c-a2e6-d1b0ccf2c49c`；`verify-release-acceptance` 通过；未下单、未付款、未锁库存。

## 2026-12-15 · 商家会话版发行准备与提审

**发行候选，未部署。** Kiwi 与商家云 0.12.49，配套 [Catalog 0.5.35](https://github.com/harrylabsj/kiwi-catalog/pull/46) 和私有门户 0.2.35。公开发行渠道选择 npm、merchant-cloud、kiwi-catalog、dsh-plugin，包含 DSH 插件 0.1.6。购物工具版本保持不变，不使用漂移豁免。门户源码不进入公共组合包。上批演练包不作为正式制品，最终以合并提交、签名和注册表回执为准。

- 商家云在没有调用方 overrides 的空目录安装时，Pi 1.8.0 依赖声明仍指向 minimatch 11.0.9。按根包与生产锁已固定的 11.0.10 对齐生产锁的精确依赖边，保留下载地址和完整性校验。重新生成锁后要再次核对。
- 09:17 在 WorkBuddy 回读，原商家五位专家及开店团队 0.3.95、独立技能 Kiwi 商家经营助手 0.2.107 均已提交审核。经营技能编号为 `os_ae48e2d5c43986ff`。审核通过和正式上架仍待确认。
- 已从原 Buddy 应用草稿导出并核对 30 个图标，仅图标 URL 改变。平台上传使用 48×48 源文件，界面按 16×16 显示。已验证 30 个在线文件与上传内容一致。应用正式关联仍需上架后的技能和专家，不能凭提审编号推定已可用。
- 本批不更新生产服务或存量商家的托管应用，不自动切换原店经营入口。真实托管与回退能力须单独验收。

## 2026-12-15 · 原资产与预览核验

12 月 15 日在默认 Chrome 的 WorkBuddy 后台只读核对。Buddy 应用 V8 两处图标意见和开通顾问 0.2.4 的部署技能同源意见仍为已驳回。报价助理 0.1.8 已专用发布，独立云端接待部署技能 0.3.9 已专用发布，商家运营连接器 1.3.1 仍在审核。未看到可核实的 kiwi-store 平台资产编号。未操作原店、改动平台或重新提审。

应用预览更新至 1.8.4-preview.3。专家套件仍是 0.3.95，经营技能仍是 0.2.107。复用上批已测的 7 个压缩包，Buddy 目录 11 份文件只有 application.json 变化，字段限于预览版本和图标。未更换 Kiwi 或 Catalog 程序。

## 2026-12-15 · Kiwi 商家运营连接器版本对齐

平台上次只读核对显示原资产 `oc_0053ad85c92a6587` 的 1.3.1 正在审核。12 月 13 日留存的 1.3.1 文件仍有两条工具说明引导用户回原工作台。仓库内已经更新了这两条指引，但元数据仍写 1.3.0。本轮把会话版标为本地候选 1.3.2，保留原资产和授权范围。构建索引时复核 ZIP 的实际元数据、MCP 工具声明与图标。未撤回、上传、提审或更新已发布服务。

## 2026-12-15 · 原店升级对账工具本地修复

上次平台核验的独立部署技能为 0.3.9。当前维护源码已经包含平台留档中没有的发布历史核验，原版本号只用于识别历史来源。12 月 12 日保存的 37 个文件与当前本地构建的 38 个文件有 5 个路径不同。不得将本地同号包当成平台已发布版本或直接重新提交。正式交付前须另行确定版本并完成审批。会话专家 0.3.95 不内嵌该部署技能。本轮未更改 Buddy 预览、专家或商家技能发行版本。

## 2026-12-15 · Buddy 审核回读

应用 V8 基础信息和配置均因图标被驳回。开通顾问 0.2.4 的内嵌部署技能因与项目源码相似被驳回。独立技能 0.3.9 已发布，商家运营连接器 1.3.1 审核中。原记录保留。新会话候选 0.3.94 仅本机验证，未提交审核、未发布、未部署。详见[两项整改记录](merchant-buddy/buddy-review-2026-12-15.md)。

## 2026-12-12 商家首件商品流程

### 商家运营连接器授权通过（12 月 12 日 18:13，北京时间）

[WorkBuddy 连接器管理](https://open.workbuddy.cn/connector/all)显示原资产 `oc_0053ad85c92a6587` 1.3.0 审核中。第三方授权、基础安全和内容安全均通过，质量评测进行中。已提交质量评测所需的两步授权，未执行市场发布。

- 17:53 共享网关临时启用脱敏诊断。评测客户端 `CodeBuddy` 使用商家专用 `connect` 回调，触发了原有的路径校验。18:00 已移除临时诊断，热修 0.12.48 的 `dist/auth/merchant-oauth.js`。只匹配商家评测路径与受信主机，保留完整 URI 比对与 PKCE。未迁移数据，未改商家实例、目录或门户。
- 更新前后服务及 OAuth 元数据、数据库检查通过。两次重启所在分钟有 3 次和 4 次 `GET /mcp` 返回 502，后续评测时段的 MCP 请求已有 200 和 202 回执。18:04 动态注册返回 201，18:06 授权跳转返回 302，换码返回 200。另一次提交返回 400，后台确认已授权，本轮仅一份匹配的有效评测授权。权限为 `catalog:read catalog:write`。
- 原版模块 SHA-256 为 `024a36ace6b2bbe1dcca1f01ee621be3e1c868b3cc28f06ef42249cfdf783dd9`，修复版为 `1c8357721e646e9f0204b7c1a401c86cfff39da2a435dc356a3dfc6a1241c740`。原版与数据库备份标记为 `kiwi-gateway-wb-20261212T095350Z`。程序回滚只还原原版模块，保留当前数据库。下次升级前须确认发行包包含本次修复，原始 0.12.48 包不含该变更。

### 商家运营连接器质量评测（12 月 12 日 17:28，北京时间）

1.3.0 仍待补充授权配置。重新发起评测并完成 WorkBuddy 客户端登录后，平台再次报告动态注册失败（平台 502，网关 400，`invalid_redirect_uri`）。未生成商家 OAuth 授权链接，无法提交质量评测。发布页自测通过的记录仍有效。排查时需区分注册客户端名、回调主机、路径及格式，不记录原始请求或凭证。

### 商家运营连接器提审（12 月 12 日 17:04，北京时间）

[WorkBuddy 连接器列表](https://open.workbuddy.cn/connector/all)已回读原资产 `oc_0053ad85c92a6587` 的 1.3.0 版本。发布页显示连接自测已通过，提交后显示「已提交审核」。平台随后确认基础安全、内容安全与类目审核通过，当前为**待补充授权配置**。质量评测尚未启动，未确认 1.3.0 上线。

正式上传包 SHA-256 为 `72cb17773c395dc69fd9e09071a384b690da702c7f2fc0beed73d2efc64a959e`，三个文件与 `f5f1dea8` 的源码一致。平台质量评测另需登录 WorkBuddy 并完成 MCP OAuth 授权，会记录登录信息与授权凭证并消耗积分。平台说明验证完成后删除凭证。

### 商家运营连接器复核（12 月 12 日 16:33，北京时间）

[WorkBuddy 连接器列表](https://open.workbuddy.cn/connector/all)显示，原资产 `oc_0053ad85c92a6587` 公开版仍为 **1.2.0**，当天连接器提审数为 0。1.3.0 尚待在发布页用测试店完成授权和工具发现，未确认送审。下方 15:51 的专家和应用审核记录保留原核验时间。

本地用模拟目录和真实网关代码验证了 HTTPS 回调、授权码兑换及目录工具发现。仅请求 `catalog:read catalog:write` 时，返回的 8 个工具与 1.3.0 清单一致。测试没有连接 WorkBuddy 或真实商家。

### 发行与生产验收

[受保护发布记录](https://github.com/harrylabsj/kiwi/actions/runs/48938944260) 对应 `dbda1743fab8a13f3807d4994711da0869f78853`。签名、三个发布任务和下载校验全部通过。未选的独立 DSH 插件 0.1.5 尚未发行，本次记录了版本差异。shopping-cli 保持原版。

| 产品 | 版本 | 核验依据 |
| --- | --- | --- |
| [Kiwi](https://www.npmjs.com/package/@harrylabsj/kiwi/v/0.12.47) | 0.12.47 | 正式 tarball 的 SHA-256 为 `a0c26d4779216ae6cfade526c80adadea24f1cec47e478e90dff3a51debaa4bc`，与签名清单一致。提交的 SBOM 中的本地打包摘要 `fa05e751…` 不能用于核对下载包 |
| [商家云](https://www.npmjs.com/package/@harrylabsj/kiwi-merchant-cloud/v/0.12.47) | 0.12.47 | 以正式包在隔离目录执行开通顾问随包工具的 stage 与 verify。两次均通过，核对了 2,069 个文件 |
| [Catalog](https://pypi.org/project/kiwi-catalog/0.5.34/) | 0.5.34 | `fe05fed7` 的 wheel、sdist 均通过下载验证 |
| 私有门户 | 0.2.34 | 私有标签 `v0.2.34` 指向 `a5c6ae78`，wheel 中 25 个源码文件全部匹配 |

本次商家云安装锁定值来自校验通过的正式制品。部署技能 0.3.9 每次启动新会话时锁定一次版本，也可显式指定版本和完整性。历史技能 0.2.6 的参考文件不参与本次安装。

- npm 完整性为 `sha512-oAoqDmCJfp/+ZzppSNlLKrex7m8W5Yb/jKvJLZmzSQCoAY0XRPAS9QZil/C8LNhz5BjINKO+wdNatkYEH9qAsA==`。
- 包内构建清单和安装树的聚合摘要均为 `sha256:a5b26f46eecbc9d6354f141049240992e14b597305a020d7dab20e6198d97902`。

生产机已备份并用离线副本演练，再停写取最终快照。Catalog 从 v63 迁至 v64，三个新增表存在，数据库检查通过，商家、在架商品和有效绑定计数与升级前一致。门户、商家连接器网关、Veyquo 运行时及工作台健康检查通过。旧版本无法直接打开 v64，回滚前须保全迁移后的写入。

部署后用 Veyquo 的 VQ-001 签名测试核对搜索、名片、报价、磋商、预接受、条款、协议和交接。八步及独立回执校验全部通过，未下单、未支付、未锁库存。该测试没有覆盖 WorkBuddy 用户端的真实授权和原店升级。

### 商家连接器网关 0.12.48

[受保护发布记录](https://github.com/harrylabsj/kiwi/actions/runs/48945653130) 对应 `6d2a006d9994744fe54015fb3d300ac234a5a3fa`。两个 npm 包均已签名、发布并通过下载校验。线上仅切换共享商家网关。切换时间为 2026-12-12 07:36:24 UTC，保留了旧版和切换前数据库备份。Veyquo 仍运行 0.12.47，Catalog 和门户保持原版本。

| 制品 | 正式 tarball SHA-256 | 验证 |
| --- | --- | --- |
| [Kiwi 0.12.48](https://www.npmjs.com/package/@harrylabsj/kiwi/v/0.12.48) | `57baf953a2b462793843b966f022a2397a299c89a6969127be937fcb6f7d276a` | 切换后本机与公网健康检查、OAuth 元数据均返回 200。正式买家包对 VQ-001 的八步非约束验收通过，已在发布提交上独立校验 `acceptance-0.12.48.json` |
| [商家云 0.12.48](https://www.npmjs.com/package/@harrylabsj/kiwi-merchant-cloud/v/0.12.48) | `587c06a32350403243243e1f0bd144e44cb182380d19373c3cf978ecb3729fa5` | 隔离安装与复核均通过，2,069 个文件的聚合摘要为 `9bcff7639e61c85f8fbce6041dbb9dced7d7676e677d14e881f95e1143a47107`。未更新真实商家实例 |

### WorkBuddy 管理后台回读（12 月 12 日 15:51）

发布前从平台重新导出 V7，应用与市场文件均和 11 月 24 日快照逐字节一致。导入 1.8.3 配置后再导出，17 处变更全部匹配，应用身份、品牌、授权、模型和市场配置均未改变。配置 SHA-256 为 `ccdf6b6d93e451583e8046651ff5c7d573f6cf4c549f9fe153c2e6a90d2f345f`。

| 平台资产 | 本次版本 | 回读状态 |
| --- | --- | --- |
| [Kiwi 商家智能体](https://open.workbuddy.cn/buddy-app/all) | V8 | 配置审核中 |
| [开通顾问](https://open.workbuddy.cn/expert/all) | 0.2.4 | 审核中 |
| 报价助理 | 0.1.8 | 原资产重新提交，审核中。0.1.7 因共享导入技能与项目公开源码重复被驳回 |
| [商品导入表整理](https://open.workbuddy.cn/skill/all) | 0.3.1 | 已公开发布 |
| 云端接待部署 | 0.3.9 | 已专用发布，仅 Buddy 应用用户可见 |
| [商家运营连接器](https://open.workbuddy.cn/connector/all) | 1.3.0 | 平台已成功注册客户端。修正服务端 OAuth 声明后，Meta 工具识别为标准 MCP 授权。发布页自测和审核仍待完成 |

报价助理 0.1.8 独立核对整单阶梯价、运费和供货条件，批量商品整理继续由应用提供。提交的 ZIP 摘要为 `sha256:e16ac31d499d34957d1de8ea409da6cd2825e8069a4aeebd318e9df9ce19020b`，解压后的 6 个文件均已比对源码。按包内说明从技能目录执行 `node scripts/check.mjs`。在 macOS 上用含符号链接的绝对路径启动 0.1.8 可能无输出，须使用技能工作目录或解析后的实际路径。

## npm 与 PyPI 截至 2026-11-30 的历史快照

| 平台 | 产品 | 已确认版本 | 证据与限制 |
|---|---|---:|---|
| npm | `@harrylabsj/kiwi` | 0.12.43 | 2026-11-30 portfolio run [46318663072](https://github.com/harrylabsj/kiwi/actions/runs/46318663072) 发布（`== published @harrylabsj/kiwi@0.12.43`）；registry latest 手工回读为 0.12.43，shasum `fe53a216…`。[npm 版本页](https://www.npmjs.com/package/@harrylabsj/kiwi/v/0.12.43)。 |
| npm | `@harrylabsj/kiwi-merchant-cloud` | 0.12.43 | 2026-11-30 同一 portfolio run 发布（`== published @harrylabsj/kiwi-merchant-cloud@0.12.43`）；registry latest 手工回读为 0.12.43，shasum `296c6820…`。[npm 版本页](https://www.npmjs.com/package/@harrylabsj/kiwi-merchant-cloud/v/0.12.43)。 |
| npm | `@harrylabsj/kiwi-dsh-plugin` | 0.1.4 | 2026-11-11 portfolio run 发布并回读核验；npm 可查 0.1.4。[npm 版本页](https://www.npmjs.com/package/@harrylabsj/kiwi-dsh-plugin/v/0.1.4)。 |
| PyPI | `kiwi-catalog` | 0.5.31 | 2026-11-27 同一 portfolio run 发布；公开 wheel 与 sdist 的 SHA-256 均与 PyPI 元数据及同运行签名制品相符；**生产 kiwi-hk 已部署 0.5.31（扩展 admin 0.2.32），schema user_version=60 无变更**。[PyPI 版本页](https://pypi.org/project/kiwi-catalog/0.5.31/)。 |
| PyPI | `shopping-cli` | 3.2.12 | 2026-11-25 回读 PyPI latest=3.2.12（发布链路见当日晚间其他会话记录，本台账只确认 registry 状态）。[PyPI 版本页](https://pypi.org/project/shopping-cli/3.2.12/)。 |

上表确认指定版本曾可查，不代表当前 `latest` 或生产运行版本。`kiwi-catalog-admin` 是私有 Git 发行渠道，不是公开 registry 制品；`0.2.33` 的代码已合入，私有 tag 待单独发行。

## 2026-12-04 kiwi 0.12.45 发布与生产部署

- 发布：portfolio run [47343841748](https://github.com/harrylabsj/kiwi/actions/runs/47343841748)（`publish=true`，channels=`npm,merchant-cloud`，ref `ef1a9100`，经 `kiwi-release` 审批）；npm `@harrylabsj/kiwi` 与 `@harrylabsj/kiwi-merchant-cloud` 的 `latest` 均为 **0.12.45**，`verify-registry` 回读通过。
- 内容：协议达成后优先返回商家收款码（`f7a81a76`）、签名中继协议下收款码边界与访问修复（`d8b2f78e`、`69f09ad4`）、专家包校验收款码工具（`e1f6044c`）、开通顾问改用随包部署工具（`db7c9ffc`）。
- 验收：对线上 Veyquo 跑通 search → quote（14907 CNY × 2）→ clarification → preaccept → agreement（`agreement-01a24135-2a4e-7072-be64-7b2e8601e19b`）→ handoff；回执版本 0.12.45，`verify-release-acceptance` 通过。
- 部署（kiwi-hk）：
  - 部署前快照 `/home/kiwi-merchant-v2/backups/pre-0.12.45-final-20261204-221418.tgz`（data + config，3.6MB）；
  - 运行时 `releases/kiwi-0.12.45-20261204-221418`，drop-in `10-kiwi-runtime-0.12.45.conf`，旧 `10-kiwi-runtime-0.12.44.conf` 改名 `.disabled-20261204-221418` 保留回滚；
  - 工作台 `releases/kiwi-0.12.45-workbench-20261204-221418`，drop-in `10-kiwi-workbench-0.12.45.conf`，旧配置同样保留；
  - 网关 `/opt/kiwi-gateway/app` 重建为新目录后原子切换（tarball 解包 + `npm install --omit=dev`），旧版保留 `app.prev-20261204-221418`；
  - catalog 0.5.32 / admin 0.2.32 / shopping-api 3.2.13 未动。
- 验证：五个服务 active；网关 `/health` 200、OAuth metadata 200、`https://veyquo.com/merchant/` 200；网关/运行时/工作台近 2 分钟 0 错误；部署后端到端复验 agreement `01a2416a-5ae0-7124-88e0-3751be15f58f`（未下单/未付款/未锁库存，复验回执不写回 `build-inputs/`）。

## 2026-12-03 kiwi 0.12.44 发布与生产部署

- 发布：portfolio run [47028994224](https://github.com/harrylabsj/kiwi/actions/runs/47028994224)（`publish=true`，channels=`npm,merchant-cloud`，ref `4872e1b6`，经 `kiwi-release` 审批）；npm `@harrylabsj/kiwi` 与 `@harrylabsj/kiwi-merchant-cloud` 的 `latest` 均为 **0.12.44**，provenance 已写入 sigstore。
- 发布前两次构建被新公告拦截并修复：minimatch 11.0.3 / ws 8.21.0 → [#314](https://github.com/harrylabsj/kiwi/pull/314)（override + 锁边改写，ws 8.23.1）；消费端 `standardwebhooks` caret 解析到 1.4.1 引入 `@stablelib/ed25519` 公告 → [#315](https://github.com/harrylabsj/kiwi/pull/315)（固定 1.1.1）。`build-inputs/shipping-audit-allow.json` 全程为空。
- 版本内容：WorkBuddy 在线购物助手搜索入口（#303）、洞察分析师 0.1.4（#308）、会话内周报复用、跨机器恢复/升级、launch team 0.1.6；商家升级保留商品标题（#305）；Aily 只读采购寻源 MCP（#304）；依赖 cross-spawn 7.1.2 / minimatch 11.0.10 / ws 8.23.1 / standardwebhooks 1.1.1。
- 部署（kiwi-hk）：
  - 部署前快照 `/home/kiwi-merchant-v2/backups/pre-0.12.44-final-20261203-120249.tgz`（data + config，3.5MB）；
  - 运行时 `releases/kiwi-0.12.44-20261203-120249`（`npm install --omit=dev`），drop-in `10-kiwi-runtime-0.12.44.conf`，旧的 `10-kiwi-runtime-0.12.43.conf` 改名 `.disabled-20261203-120249` 保留回滚；
  - 工作台 `releases/kiwi-0.12.44-workbench-20261203-120249`，drop-in `10-kiwi-workbench-0.12.44.conf`，旧配置同样改名保留；
  - 网关 `/opt/kiwi-gateway/app` 重建为新目录后原子切换（tarball 解包 + `npm install --omit=dev`，监听 127.0.0.1:9200），旧版保留 `app.prev-20261203-120249`；
  - catalog 0.5.32 / admin 0.2.32 / shopping-api 3.2.13 未动。
- 验证：五个服务 active；网关 `/health` 200、OAuth metadata 200、`https://veyquo.com/merchant/` 200、公开 agent-card 200；网关/运行时/工作台近 2 分钟 0 错误；生产链路复验 search → quote（14907 CNY × 2）→ clarification → preaccept → agreement（`agreement-01a23a14-8b18-7538-9d41-8cb715f57ffa`）→ handoff，未下单/未付款/未锁库存（复验回执不写回 `build-inputs/`）。

## 2026-12-01 kiwi-catalog 0.5.32 / shopping-cli 3.2.13 发布与生产部署

- 发布：portfolio run [46623513157](https://github.com/harrylabsj/kiwi/actions/runs/46623513157)（`publish=true`，channels=`kiwi-catalog,shopping-cli`，ref `e9843dae`，经 `kiwi-release` 人工审批）；PyPI 回读 `kiwi-catalog 0.5.32`、`shopping-cli 3.2.13` 均可查。发布前三次失败与修复见 #289（回执绑定 pin）、#292（audit 豁免不可达）、#293（catalog pin 对齐）。
- 发布内容：catalog 0.5.32（中文品牌+商品组合检索、SMTP 失败可恢复、opaque follow ack 061、心跳专用列 062、buyer search entry attribution 063）；shopping-cli 3.2.13（匿名 /products 隐藏已撤回商品）。
- 部署（kiwi-hk）：
  - catalog：新增 `/opt/kiwi-catalog-0.5.32-admin-0.2.32`（PyPI `kiwi-catalog==0.5.32` + 从 admin tag `v0.2.32` 构建的 wheel），drop-in `9999999999999999999999999999-package-0.5.32-admin-0.2.32.conf`；部署前 DB 快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.32-20261201T124406Z.sqlite`。schema user_version 60 → **63**（迁移 061/062/063 已应用，`runtime_bindings.last_signed_heartbeat_at` 存在）；`/health` 200、agents search 200、公开 agent-card 200。
  - shopping-cli：新增 venv `/opt/kiwi-shopping-cli-3.2.13`（`shopping-cli[api]==3.2.13`），drop-in `12-shopping-cli-3.2.13.conf`；DB 备份 `/home/kiwi-merchant/data/veyquo-pre-3.2.13-20261201T124613Z.sqlite`。**首次重启失败**：漏装 `[api]` extra 导致 uvicorn 缺失，约 25 秒崩溃循环（20:46:19 首崩 → 20:46:44 恢复）；补装 extra 后恢复，`/products/VQ-001` 200、`/health` 200、启动后 0 错误。
  - 其余服务（gateway / merchant-v2 / workbench）保持 0.12.43 未变；五个服务均 active。
- 部署后复验（生产）：search → catalog card → quote（14907 CNY × 2）→ 一轮 clarification → preaccept → agreement（`agreement-01a231a6-eec9-75e1-85ef-6eae4043c794`）→ handoff（`https://item.jd.com/100184922885.html`）；未下单、未付款、未锁库存。
- 依赖修复：cross-spawn 7.0.6 → **7.1.2**（root/stage override + stage 锁两条精确依赖边改写，使无 overrides 的云包锁自洽），移除 `GHSA-ghv9-86vm-4v8m` 豁免（[#296](https://github.com/harrylabsj/kiwi/pull/296)）；stage 与无 override 云 consumer 均 `npm ci` 通过且 `npm audit` 为 0。已发布 0.12.43 仍携带 7.0.6，从下一次构建起生效。
- 漂移：issue #268 由定时巡检自动关闭。

## 2026-11-30 kiwi 0.12.43 生产部署（kiwi-hk，0.12.42 → 0.12.43）

- 部署前快照：`/home/kiwi-merchant-v2/backups/pre-0.12.43-final-20261130-073928.tgz`（data + config，3.6MB）。
- registry tarball：`@harrylabsj/kiwi@0.12.43`，SHA-1 `fe53a216be46b0af6555eb197e47e26c65fed138` 与 registry 元数据一致。
- 运行时：`releases/kiwi-0.12.43-20261130-073928`（`npm install --omit=dev`），新 drop-in `10-kiwi-runtime-0.12.43.conf` 生效，`10-kiwi-runtime-0.12.42.conf` 改名 `.disabled-20261130-073928` 保留回滚。
- 工作台：`releases/kiwi-0.12.43-workbench-20261130-073928`，drop-in 同样切换并保留旧配置。
- 网关：`/opt/kiwi-gateway/app` 升到 0.12.43，旧版保留 `app.prev-20261130-073928`。**首次切换失败并回滚**：误把 app 目录建成「只有 node_modules 的包装目录」，缺 `dist/cli.js`，服务重启后立即退出；约 70 秒内回滚到 0.12.42，随后按「解包 tarball 到 app 根目录 + `npm install --omit=dev`」重建并切换成功。
- 验证：五个服务（kiwi-gateway / kiwi-merchant-v2 / kiwi-workbench / kiwi-catalog / kiwi-shopping-api）均 active；`https://veyquo.com/a2a` 405（预期）、`https://veyquo.com/merchant/` 200、catalog agent-card 200、`https://merchant.kiwi.harrylabsj.com/health` 200、gateway `/health` 与 OAuth metadata 200；网关 07:42:41 之后 0 错误，运行时与工作台近 5 分钟 0 错误。
- 部署后端到端复验（生产环境）：search → catalog card → quote（14907 CNY × 2）→ 一轮 clarification → preaccept → agreement（`agreement-01a229b1-94e7-7192-8664-eda85c7a36ce`）→ handoff（`https://item.jd.com/100184922885.html`）；未下单、未付款、未锁库存；复验回执未写回 `build-inputs/`（避免改动已冻结源码契约）。
- 未变/未做：catalog 0.5.31 与 admin 0.2.32 未动；shopping-cli 3.2.12 pin 未动；WorkBuddy 资产未更新。

## 2026-11-30 kiwi 0.12.43 / Merchant Cloud 0.12.43 发布（窗口外：深夜手动发布）

- 内容：2026-11-29 评审修复（#265：发布门禁 main≠pin blocking、缺库存保留 unknown、upgrade-in-place 先复制后切换、买家 QA 拒绝 active=false、回执水位线不透明 ack）、release workflow 表达式修复（#266，`concat()` → `format()`）、WorkBuddy 升级目标账号核验（#271）、微信模型授权按钮 a11y（#275）、两击同意流程测试（#267）、worktree 清理脚本与文档（#276）。
- 发布源：main `b53828f0a9d65dcb8141d2eab64f3dee4519e541`（准备 `084e88b4`、验收回执 `ed911b19`）；catalog 0.5.31 与 shopping-cli 3.2.12 未重发、pin 未更新。
- 真实非约束验收：2026-11-29T22:25Z 用 0.12.43 候选构建对线上 Veyquo 跑通 search → catalog card → quote（14907 CNY × 2）→ clarification → preaccept → agreement（`agreement-01a22969-6673-774e-a3ad-6519536b3b40`）→ handoff（`https://item.jd.com/100184922885.html`）；回执记录 `kiwi_version: 0.12.43`，`verify-release-acceptance.mjs` 通过。**Veyquo 实例本轮未升级到 0.12.43**，该回执是候选客户端对现有生产商家的验收。
- GitHub run：drift gate 拦截 [46318499824](https://github.com/harrylabsj/kiwi/actions/runs/46318499824)（catalog/shopping-cli 未选中通道漂移）；正式发布 [46318663072](https://github.com/harrylabsj/kiwi/actions/runs/46318663072)（`publish=true`，channels=`npm,merchant-cloud`，`acknowledge_unpinned_skips=true`，经 `kiwi-release` 人工审批）。
- 发布结果：两个包均输出 `== published …@0.12.43`，provenance 写入 sigstore（`logIndex=4185344655`）。
- `verify-registry` 本次失败（run 记 failure）：元数据与 tarball 传播均晚于重试窗口，且 tarball 的 `HTTP 404` 未被识别为传播延迟，触发 fail-closed 误红；随后用于补绿的重跑在审批前取消。**缺陷已在同一 PR 修复**（`downloadBuffer` 对制品 404 走长退避，非 404 仍立即失败），并补两条回归用例。
- registry 回读（2026-11-30 07:1x 北京时间，手工）：npm `@harrylabsj/kiwi` latest=0.12.43（shasum `fe53a216…`，2019 文件）、`@harrylabsj/kiwi-merchant-cloud` latest=0.12.43（shasum `296c6820…`，2013 文件）。
- 未做：生产 kiwi-hk 未部署 0.12.43；catalog 与 shopping-cli 的已合并未发布改动按 `acknowledge_unpinned_skips` 跳过（issue #268 跟踪，留待下个发布窗口）；Veyquo 实例未升级。

## 2026-11-29 kiwi 0.12.42 生产部署（kiwi-hk，0.12.41 → 0.12.42）

- 部署前快照 `backups/pre-0.12.42-final-20261129-0715.tgz`（data+config）。
- Veyquo runtime：官方 registry tarball（SHA-1 `2f0b309d…` 与 registry 元数据、发布日志一致）建 `releases/kiwi-0.12.42-20261129-0715`；新 drop-in `10-kiwi-runtime-0.12.42.conf` 生效，旧 `10-kiwi-runtime-0.12.41.conf` 改名 `.disabled-20261129-0715` 保留回滚。
- Veyquo workbench：`releases/kiwi-0.12.42-workbench-20261129-0715`，drop-in 同样切换并保留旧配置。
- 网关：`/opt/kiwi-gateway/app` 升级到 0.12.42（tarball SHA-1 复核一致，`--version` 输出 0.12.42），旧版保留 `app.prev-20261129-0715`。
- 验证：kiwi-gateway、kiwi-merchant-v2、kiwi-workbench、kiwi-catalog 均 active；网关 `/health` 与两个 OAuth metadata 200；Veyquo agent-card 200、`/a2a` 405（预期）、`/merchant/` 200；catalog 0.5.31 未变；四服务近 10 分钟 error 日志为空。
- 部署后端到端复验：对生产目录 + Veyquo 重新跑通 search → quote → negotiation（一轮 clarification）→ preaccept → agreement（条款核验一致）→ handoff（成交入口 `https://item.jd.com/100184922885.html`），非约束 agreement `agreement-01a22470-eaa8-724d-82fd-824047162623`；未下单/未付款/未锁库存。复验回执未写回 `build-inputs/`（避免改动已冻结源码契约），仅记台账。
- 未变/未做：catalog 0.5.31 与 admin 0.2.32 未改动；WorkBuddy 除开通顾问 0.2.0 提交审核外未更新；`verify-registry` 缺陷未修。

## 2026-11-28 kiwi 0.12.42 / Merchant Cloud 0.12.42 发布（WorkBuddy 开通顾问资产 + 云端工作台策略修复）

- 内容：WorkBuddy 开通顾问 0.2.0 候选资产（内嵌云端部署技能 0.3.7：可续传安装、超时误杀分类、移动式备份）与云端 A2A 报价改用实时工作台策略（`1089d414`）。
- 发布源：main `265c63b7`（准备 `d77357a7`、SBOM `c4404b15`、冻源 `265c63b7`；上游 `ba990666`、`1089d414`）；catalog 0.5.31、shopping-cli 3.2.12 未变、未重发。
- 真实非约束验收：2026-11-28T13:58Z 对生产目录 + Veyquo 跑通 search → quote → clarification → preaccept → agreement → handoff，agreement `agreement-01a22273-64a6-702f-b711-a09ac9aeaf65`；**候选运行时未部署到 Veyquo**（生产仍是 0.12.41），该回执是 0.12.42 客户端对现有生产商家的验收。
- GitHub run：dry-run [46153126547](https://github.com/harrylabsj/kiwi/actions/runs/46153126547)、发布 [46154331597](https://github.com/harrylabsj/kiwi/actions/runs/46154331597)（`publish=true`，channels=`npm,merchant-cloud`，经 `kiwi-release` 保护环境审批）。部分渠道发布时 `verify-registry` 跳过，以上为手工回读。
- registry 回读（2026-11-28 22:40 北京时间，手工）：npm `@harrylabsj/kiwi` latest=0.12.42（发布日志 `npm notice shasum: 2f0b309d…`）、`@harrylabsj/kiwi-merchant-cloud` latest=0.12.42（`0354033d…`）；npm 提示"处理中"，约 5 分钟后 version 端点可查。未做干净安装复验。
- WorkBuddy：开通顾问 `oe_eee5ab6349f00203` 上传 0.2.0 包（`oe_eee5ab6349f00203-v0.2.0.zip`，sha256 `84fa30d5…`）并提交审核，开放平台列表为「审核中 · v0.2.0」（2026-11-28 22:13 北京时间）；审核通过前线上仍是 v0.1.9。
- 未做：生产 kiwi-hk 未部署 0.12.42；`verify-registry` 缺陷未修；WorkBuddy 其他资产未更新。

## 2026-11-27 kiwi 0.12.41 / kiwi-catalog 0.5.31 发布与生产部署（商品导入发布 + 店主询价区间）

- 内容：三库评审修复，包括隔离名片重绑、WorkBuddy 免分享码判据统一、店主询盘区间统计和回执发件箱恢复；另含工作台商品导入/发布与完整商品记录编辑、商家显示名可编辑、微信模型授权内联、工作台页面自包含渲染。`kiwi-catalog-admin` 的审阅修复未随公开包发行。
- 发布源：Kiwi main `709fa27ab23593053bd66e5a5f6d822b31cdbfb8`；Catalog `5051587f0003014f414672323fa05af8bdbb5314`；Shopping CLI 3.2.12 pin 不变。渠道为 `npm,merchant-cloud,kiwi-catalog`，不重发 DSH 插件或 Shopping CLI。
- 真实验收：2026-11-27T10:45Z，以签名候选 [45980214262](https://github.com/harrylabsj/kiwi/actions/runs/45980214262) 在 Veyquo 临时验证一笔 `VQ-001`、2 个的非约束测试询价；[八阶段回执](https://github.com/harrylabsj/kiwi/blob/709fa27ab23593053bd66e5a5f6d822b31cdbfb8/build-inputs/release-acceptance.json) 全通过。未下单、付款或锁库存；验收后 runtime 与 workbench 均恢复 `0.12.40`，公网端点检查通过。
- 工作流：最终签名 dry-run [45986480015](https://github.com/harrylabsj/kiwi/actions/runs/45986480015) 与正式发布 [45990248413](https://github.com/harrylabsj/kiwi/actions/runs/45990248413) 均成功；正式发布经 `kiwi-release` 保护环境人工审批。正式运行的归档通过 Sigstore 签名和 GitHub attestation 校验。部分渠道发布时 `verify-registry` 被跳过，以下为手工回读结果。
- Registry 回读（2026-11-27 北京时间）：两个 npm tarball 均可公开下载，SHA-256 与正式发布 manifest 一致，SHA-1 与 registry 和发布日志一致（Kiwi `23645c93…`、Merchant Cloud `0cc5e24c…`），SHA-512 SRI 与 registry 一致。PyPI 的 wheel（SHA-256 `729cfc6d…`）和 sdist（`ac98d6e3…`）均与正式签名制品及 registry 元数据一致。回读验证的是下载字节，未另外从公网制品执行冷安装。
- 生产部署（kiwi-hk，2026-11-27 21:35–21:38 北京时间）：
  - 部署前快照 `backups/pre-0.12.41-final-20261127-2145.tgz`（data+config，2238 项）。
  - Veyquo runtime：官方 registry tarball（SHA-1 复核一致）建 `releases/kiwi-0.12.41-20261127-2145`；新 drop-in `10-kiwi-runtime-0.12.41.conf` 生效，旧 `10-kiwi-runtime-0.12.40.conf` 改名 `.disabled-20261127-2145` 保留回滚。
  - Veyquo workbench：`releases/kiwi-0.12.41-workbench-20261127-2145`，drop-in 同样切换并保留旧配置。
  - 网关：`/opt/kiwi-gateway/app` 升级到 0.12.41（tarball SHA-1 复核一致，`--version` 输出 0.12.41），旧版保留 `app.prev-20261127-2145`。
  - catalog：新建 `/opt/kiwi-catalog-0.5.31-admin-0.2.32`（venv 内为 PyPI 0.5.31 + 现网 admin 0.2.32 wheel，sha256 `0c1deda6…` 复核；freeze 与上一版仅这两行差异）；部署前 DB 快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.31-20261127-2145.sqlite`（user_version 60、quick_check ok，部署后仍为 60）；新 drop-in `999999999999999999999999999-package-0.5.31-admin-0.2.32.conf`（`--check-config` 预检 OK），旧 drop-in 保留可回滚。
  - 验证：kiwi-gateway、kiwi-merchant-v2、kiwi-workbench、kiwi-catalog 均 active；网关 `/health` 与两个 OAuth metadata 200；Veyquo agent-card 200、`/a2a` 405（预期）、`/merchant/` 200；catalog 本地/公网 `/health` 与 `/portal/dashboard` 200；四服务近 10 分钟 error 日志为空。
- 部署后端到端复验：对生产目录 + Veyquo 重新跑通 search → quote → negotiation（一轮 clarification）→ preaccept → agreement（条款核验 SKU/数量/单位/价格一致）→ handoff（成交入口 `https://item.jd.com/100184922885.html`），非约束 agreement `agreement-01a21d3e-7394-7539-beba-e9f005471ef3`；未下单/未付款/未锁库存。复验回执未写回 `build-inputs/`（避免改动冻源契约），仅记台账。
- 未做/未变：admin 0.2.33 未部署（私有 tag `v0.2.33` 未推送，现网 0.2.32）；`verify-registry` needs/`always()` 缺陷未修；shopping-cli 3.2.12、`@harrylabsj/kiwi-dsh-plugin` 0.1.4 未重发；WorkBuddy / 商城平台资产未随本次更新或审核。

## 2026-11-26 kiwi 0.12.40 发布与生产部署（商品事实应答 + RFQ 回执恢复 + 微信自有模型配置）

- 内容：商家基于已发布商品事实回答买家问题（a6348290）；买家 RFQ 回执丢失恢复、不重发询价（7380280c）；工作台支持配置商家自有微信模型（e8939bde）、显示模型服务端点（5e02a800）、修复授权后凭据字段挂载（82a9a133）。
- 发布源：main `33b94e42`（候选准备 `5249eeef`、验收回执 `ae7b4e24`、冻源刷新 `33b94e42`）；catalog `11c12bd`、shopping-cli 3.2.12 未变、未重发。
- 真实端到端验收：2026-11-26T11:40Z 对生产目录 `https://catalog.kiwi.harrylabsj.com` 与真实商家 Veyquo（`mkt_veyquo_A0UPvj7XuYk` / `VQ-001` / 2 个）跑通 search → quote → negotiation → preaccept → agreement → handoff，非约束 agreement `agreement-01a217a7-fe74-718e-b50b-b0a3feb73826`；不下单、不付款、不锁库存。
- GitHub run：dry-run [45812833415](https://github.com/harrylabsj/kiwi/actions/runs/45812833415) 成功；首次 publish 调度 [45814725408](https://github.com/harrylabsj/kiwi/actions/runs/45814725408) 被 fail-closed 拒绝（publish=true 要求 `ref` 输入为完整 40 位 SHA，误传命名引用 `main`）；以完整 SHA 重新调度，发布 [45815046350](https://github.com/harrylabsj/kiwi/actions/runs/45815046350) 成功，channels=`npm,merchant-cloud`，经 `kiwi-release` 保护环境人工审批。`verify-registry` job 仍 skipped（已知缺陷），以下为发布后手工回读。
- registry 回读（2026-11-26 北京时间，手工）：npm `@harrylabsj/kiwi` latest=0.12.40（下载 tarball SHA-1：`ff60b617f054ca2d6430523bfc7f96f2356ed52f`，与发布日志一致）；`@harrylabsj/kiwi-merchant-cloud` latest=0.12.40（SHA-1：`a45abf8e014e56954105920db1a1af3c483a4076`）。干净安装 `@harrylabsj/kiwi@0.12.40` 通过（`cli.js --version` 输出 0.12.40）。
- 候选验证（kiwi-hk，2026-11-26 19:37 北京时间）：候选 `5249eeef` 部署 runtime+workbench（`releases/kiwi-0.12.40-candidate-5249eeef`），验收通过后停用候选 drop-in。
- 正式部署（kiwi-hk，2026-11-26 20:20–20:30 北京时间）：官方 registry tarball（SHA-1 复核一致）建 `releases/kiwi-0.12.40-20261126-202048` 与 `kiwi-0.12.40-workbench-20261126-202048`；部署前快照 `backups/pre-0.12.40-final-20261126-202048.tgz`；drop-in 由候选改指正式目录（旧 conf `.disabled-20261126-202048` 可回滚）。网关 `/opt/kiwi-gateway/app` 升级到 0.12.40，旧版保留 `app.prev-20261126-202048`。注意：npm tarball 内文件 mtime 统一为 1985-10-26，rsync 同步必须加 `--checksum`/`-I`，否则同尺寸文件被静默跳过（本次网关首次同步即因此未生效，复核版本号时发现并重同步）。验证：kiwi-gateway、kiwi-merchant-v2、kiwi-workbench、kiwi-catalog 均 active；gateway `/health` 与 OAuth metadata 200；Veyquo agent-card 200、`/a2a` 405（预期）、`/merchant/` 200；三服务近 3 分钟 error 日志为空。
- 部署后端到端复验：对生产目录 + Veyquo 重新跑通 search → quote → negotiation → preaccept → agreement → handoff（非约束，新 agreement `agreement-01a217d2-4b64-72be-81cb-ae9be250e400`），未下单/未付款/未锁库存。
- 未做：`verify-registry` needs/`always()` 缺陷未修；WorkBuddy / 商城平台资产未随本次发布更新或审核。

## 2026-11-26 kiwi 0.12.39 发布与生产部署（店主对话区间统计 + 范围诚实声明）

- 动因：0.12.38 线上实测暴露两点——「过去 7 天有没有来咨询的客户」无数据源（被模型套进 today 桶答非所问）；店主确立产品原则「意图理解必须精确，能力达不到要明确告知」。
- 内容：#239 店主对话区间/今日统计（`OwnerInquirySource.rangeStats(since)` 计数数据源，A2A 账本按链路计：区间内最后买家入站落进范围数 + 其中待回复数；模型仍只做意图分类，计数本机渲染、不进模型上下文；「今天」按对话时区本地零点；days 1-30 必须店主明确给出）；#242 范围诚实声明（模型 SYSTEM 禁止套用不相干动作顶替，规则兜底回复先明示「超出能核实的范围、未执行查询」再列能力）。
- 发布源：main `e5c492cb`（#239、#242、#241 候选、#243 合同刷新、#244 验收回执）；catalog `11c12bd`、shopping-cli 3.2.12 未变、未重发。
- GitHub run：dry-run [45753388729](https://github.com/harrylabsj/kiwi/actions/runs/45753388729)（候选）、复核 dry-run [45755840702](https://github.com/harrylabsj/kiwi/actions/runs/45755840702)、发布 [45757093506](https://github.com/harrylabsj/kiwi/actions/runs/45757093506)（channels=`npm,merchant-cloud`，经 `kiwi-release` 保护环境人工审批）。
- registry 回读（2026-11-26，手工）：npm kiwi/merchant-cloud latest=0.12.39；下载 tarball 复算 SHA-1 与发布日志、registry 元数据三方一致（kiwi `fe54c260…`、merchant-cloud `08de0e69…`）；dry-run 候选与正式制品逐字节相同。`verify-registry` job 仍 skipped（已知缺陷未修）。
- 候选验证（kiwi-hk，2026-11-26 12:22 北京时间）：候选 `f5e426b2`（sha1 `fe54c260…`）部署 runtime+workbench；端到端验收通过（非约束 `agreement-01a2161a-c754-7322-aefe-5b732c17f998`）。部署前快照 `backups/pre-0.12.39-candidate-20261126-122250.tgz`。
- 正式部署（kiwi-hk，2026-11-26 13:06 北京时间）：官方 tarball 建 `releases/kiwi-0.12.39-20261126-130654` 与 `kiwi-0.12.39-workbench-20261126-130654`，drop-in 由 candidate 改指正式目录（旧 conf `.disabled-20261126-130654` 可回滚）；部署前快照 `backups/pre-0.12.39-final-20261126-130654.tgz`。验证：两服务 active、agent-card 200、`/merchant/` 200、重启后日志零错误。微信区间统计实测待店主确认。
- 未做：`verify-registry` needs/`always()` 缺陷未修；冻源前置进 PR CI 未做；模型默认开启产品化未排期；`PROVIDER_BASE_URL[deepseek]` 与门禁端点不一致未修（profile 层 `/v1` 规避在位）。

## 2026-11-26 kiwi 0.12.38 发布与生产部署（微信「只回第一条」修复）

- 动因与根因：Veyquo 微信通道开 Pi 模型对话后实测发现「只有进程重启后的第一条回信能送达」——iLink 客户端 `client_id` 每进程生成一次并复用于所有出站消息，微信服务端按 client_id 幂等判重，第 2..N 条 ret=0 但实际丢弃（`full-codebase-code-review-2026-10-07.md` 2-29 条曾预言此症状；Hermes 参考实现为每消息一个 uuid）。生产证据：0.12.37 上 seq=4 送达、seq=5/6/7 服务端 accepted 但用户未收到；服务端时间线（入库→模型→发送）秒级核对排除模型延迟。
- 修复：#235 `sendMessage` 按调用生成新 client_id（会话层每条逻辑消息只发一次、不落自动重发，不会重复送达），含「同进程两条消息 client_id 必须不同」契约测试。
- 发布源：main `50f37151`（#235 修复、#236 0.12.38 候选、#237 合同刷新——#234 台账后合入触发 SHIPPING_SOURCE_CHANGED fail-closed 后的重冻、#238 验收回执）。
- GitHub run：候选 dry-run [45722759943](https://github.com/harrylabsj/kiwi/actions/runs/45722759943)、最终复核 dry-run [45746141097](https://github.com/harrylabsj/kiwi/actions/runs/45746141097)、发布 [45747373686](https://github.com/harrylabsj/kiwi/actions/runs/45747373686)（channels=`npm,merchant-cloud`，经 `kiwi-release` 保护环境人工审批）。
- registry 回读（2026-11-26，手工）：npm kiwi/merchant-cloud latest=0.12.38；下载 tarball 复算 SHA-1 与发布日志、registry 元数据三方一致（kiwi `f517b7d4…`、merchant-cloud `427f343f…`）；**dry-run 候选制品与正式发布制品逐字节相同**（确定性构建）。`verify-registry` job 仍 skipped（已知缺陷未修，手工回读覆盖）。
- 候选验证（kiwi-hk，2026-11-26 07:48–08:03 北京时间）：候选 `6fa3eafd`（sha1 `f517b7d4…`）部署 runtime+workbench（`releases/kiwi-0.12.38-candidate-6fa3eafd`、`-workbench-candidate-6fa3eafd`）；微信实测 seq=8、9 连续两条均送达且为 Pi 模型回信（修复前同链路 seq=5/6/7 全丢）；端到端验收通过（非约束 `agreement-01a215c3-3bf0-72b6-8b69-baeed3a324d3`，不下单/不付款/不锁库存）。部署前快照 `backups/pre-0.12.38-candidate-20261126-074836.tgz`。
- 正式部署（kiwi-hk，2026-11-26 11:35 北京时间）：官方 tarball 建 `releases/kiwi-0.12.38-20261126-113555` 与 `kiwi-0.12.38-workbench-20261126-113555`（npm install 自 registry 字节），drop-in 由 candidate 改指正式目录（旧 conf 改名 `.disabled-20261126-113555` 可回滚）；部署前快照 `backups/pre-0.12.38-final-20261126-113555.tgz`。验证：两服务 active、`https://veyquo.com/.well-known/agent-card.json` 200、`/merchant/` 200、重启后日志零错误。
- 同日顺带合入（随 0.12.39 发布，未部署）：#239 店主对话区间/今日统计（`rangeStats` 计数数据源，模型仍只做意图分类、数字本机渲染）。
- 未做：`verify-registry` job needs/`always()` 缺陷未修；冻源校验前置进 PR CI 未做；微信模型对话「默认开启」产品化未排期；`PROVIDER_BASE_URL[deepseek]` 缺 `/v1` 与微信 agent 门禁端点不一致未修（Veyquo 已在 profile 层用 `/v1` 规避）；WorkBuddy/商城平台资产未随本次更新。

## 2026-11-26 kiwi 0.12.37 发布与生产部署（Veyquo 微信 Pi 模型对话）

- 动因：Veyquo 微信通道开启 Pi 模型对话——0.12.36 只恢复了规则模板回信；#230 的微信模型功能在 0.12.36 发布后才合入 main，故发 0.12.37。
- 发布源：kiwi `1b07899d`（含 #230 微信模型对话与授权门槛、#231 冻源刷新、#232 台账、#233 0.12.37 候选）；catalog `11c12bd`、shopping-cli 3.2.12 未变、未重发。
- GitHub run：dry-run [45629629627](https://github.com/harrylabsj/kiwi/actions/runs/45629629627) 成功；发布 [45641461858](https://github.com/harrylabsj/kiwi/actions/runs/45641461858) 成功（channels=`npm,merchant-cloud`，经 `kiwi-release` 保护环境人工审批；审批隔日完成，run 排队等待约 7 小时后放行）。
- registry 回读（2026-11-26，手工）：npm kiwi/merchant-cloud latest=0.12.37；下载 tarball 复算 SHA-1 与发布日志逐项一致（kiwi `c0189d0c…`、merchant-cloud `a48d2af9…`），发布含 sigstore provenance。`verify-registry` job 仍 skipped（已知缺陷未修，手工回读覆盖）。
- 生产部署（kiwi-hk，2026-11-26 06:13–06:15 北京时间）：
  - 部署前快照 `backups/pre-0.12.37-20261126-061319.tgz`（data+config）。
  - Veyquo runtime 与 workbench 均从**官方已发布 tarball**（SHA-1 已核验）新建目录安装：runtime `releases/kiwi-0.12.37-20261126-061319`（替代 candidate-63c2ef0b，线上=已发布制品）、workbench `releases/kiwi-0.12.37-workbench-20261126-061319`；两 drop-in 切换，旧 conf 改名 `.disabled-20261126-061319` 保留回滚路径。
  - 验证：两服务 active、`https://veyquo.com/.well-known/agent-card.json` 200、`/merchant/` 200、重启后日志零错误。
- 微信模型对话启用链（同日上午）：
  - workbench env `KIWI_WEIXIN_OWNER_AGENT=1`（`KIWI_WEIXIN_OWNER_REPLIES=1` 保持），进程环境确认含 `DEEPSEEK_API_KEY`。
  - 修复一个隐藏配置雷：profile `model.base_url` 为 `https://api.deepseek.com`（缺 `/v1`），微信 agent 门禁（`weixin-owner-agent-profile.ts`，端点精确比对）判 `unavailable`——修为官方地址 `https://api.deepseek.com/v1`（备份 `config/profile.yaml.bak-20261126-061319`）。附带发现产品层不一致：`PROVIDER_BASE_URL[deepseek]` 默认值同样缺 `/v1`，即不写 base_url 也过不了门禁，记为后续产品修复项。
  - 按 #230 设计，模型配置变化使旧规则模式绑定自动失效（绑定 revision 折入 consent），店主在工作台完成「授权 Kiwi 模型对话」知情同意；服务端只读核对：`owner_binding.revision` 已折入当前 consent（`c67c19f1…`，与按 `["weixin-owner-agent-v1",provider,api,model,endpoint,keyRef]` 独立计算一致）、conversation 轮换、无错误日志。
  - 微信消息实测 Pi 回信（2026-11-26 补记）：seq=4 首条模型回信送达（`owner_agent_turn` 有记录，规则模板时代该表恒空）；seq=5 起暴露 iLink `client_id` 幂等丢消息（见 0.12.38 条目），修复后连续多条均正常送达。
- 未做：`verify-registry` job needs/`always()` 缺陷未修；冻源 PR 前置校验未做；微信模型对话「默认开启」产品化未排期；`PROVIDER_BASE_URL` 与门禁端点不一致未修；WorkBuddy/商城平台资产未随本次更新。

## 2026-11-25 kiwi 0.12.36 / kiwi-catalog 0.5.30 发布与生产部署（海纳百川恢复）

- 动因与全貌：商家海纳百川（catalog agent `cagt_7ASdi11188Fl`）卸载重连「发布名片」连环三层故障，本日发布三个修复后恢复上线：
  1. catalog 0.5.28 绑定版本按 active 数 +1 分配，撞历史 revoked 行 → **409**（修复 `fcc7253`，随 0.5.29 于当日早间发布部署，见上条）；
  2. 实例侧 bind 副作用悬而未决留下僵尸 `operation_claim`，授权窗口过期后 reconcile 标 expired 不清 claim、begin 的未决副作用检查扫全量 sessions → **死锁**（「连接结果尚未确认」循环，清 sessionStorage/无痕无效）；
  3. catalog 生成绑定回执时对 WITHDRAWN（卸载撤回）名片一律拒签 **403**，提交事务整体回滚（修复 `6a10df1`，回执路径允许 allow_withdrawn，随 0.5.30 发布）。
- 发布源：kiwi `8e97e189`（含 #223 实例死锁修复收窄版、#224 M6-3 测试时间炸弹修复、#225 0.12.36 候选、#226/#228 catalog 0.5.30 pin 与冻源、#230 微信回信与模型配置分离、#231 冻源刷新）；catalog `11c12bd`（0.5.30 prepare）；shopping-cli 3.2.12 同日由其他会话发布（pin `4f1a7581`），registry latest=3.2.12。
- 真实端到端验收：2026-11-25 对生产目录 + Veyquo（候选 0.12.36 部署于 kiwi-hk `releases/kiwi-0.12.36-candidate-cb014afa`）跑通 search → quote → negotiation → preaccept → agreement → handoff，非约束 agreement `agreement-01a21021-bcd6-709f-9b0d-85e4d6126be0`；不下单/不付款/不锁库存。
- GitHub run：kiwi 0.12.36 dry-run [45520684887](https://github.com/harrylabsj/kiwi/actions/runs/45520684887)、发布 [45523214785](https://github.com/harrylabsj/kiwi/actions/runs/45523214785)（channels=`npm,merchant-cloud`）；catalog 0.5.30 dry-run [45615788110](https://github.com/harrylabsj/kiwi/actions/runs/45615788110)、发布 [45617840510](https://github.com/harrylabsj/kiwi/actions/runs/45617840510)（channels=`kiwi-catalog`）；均经 `kiwi-release` 保护环境人工审批。期间门禁两次按设计拦截冻源未同步（`SHIPPING_FOREIGN_AUTHORITY_CHANGED` / `SHIPPING_SOURCE_CHANGED`），经 #228/#231 刷新后通过——暴露「合入后刷冻源依赖人工」痛点，待办：把冻源校验前置进 PR CI。
- registry 回读（2026-11-25，手工）：npm kiwi/merchant-cloud latest=0.12.36，下载 tarball SHA-1 与发布日志一致（kiwi `d864b393…`）；PyPI kiwi-catalog latest=0.5.30，干净 venv 安装核验通过。`verify-registry` job 因 needs 含 skipped job 继续 skipped（缺陷未修）。
- 生产部署（kiwi-hk，2026-11-25）：
  - Veyquo runtime：候选验收后转正 `releases/kiwi-0.12.36-20261125-092345`，部署前快照 `backups/pre-0.12.36-candidate-20261125-083531.tgz`；服务 active、零错误日志、agent-card 公网 200。
  - catalog：`/opt/kiwi-catalog-0.5.30-admin-0.2.28`，whl sha256 `b92010ea…` 与 PyPI 逐字节一致；部署前 DB 快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.30-20261125-210639.sqlite`；schema user_version=60 无变更；新 drop-in（24×9 前缀）生效，0.5.29 drop-in 保留可回滚；本地+公网 /health 200，启动日志干净。
  - 海纳百川 WorkBuddy 实例：发布目录原地升级 0.12.36（upgrade-in-place，config/profile 逐字节保留），WorkBuddy 桌面端重新发布同一应用 `wbapp_r7YnP5XG9F3iFhh4TM7cpm`（域名不变）。
- 恢复证据链（2026-11-25 21:20 北京时间核验）：实例后台 reconcile 自动清僵尸 claim → 重新配对 → 网关授权 → catalog 侧新绑定 **`bind_i11188Fl_3`（version 3，active）**，enrollment `enr_T0Pq4ZowguZCyIvLD_OetnUB` status=published；工作台 `published: true`（errorCode: null）；公网 agent-card 200。
- 未做：`verify-registry` job needs/`always()` 缺陷未修；冻源 PR 前置校验未做；WorkBuddy/商城平台资产未随本次更新。

## 2026-11-25 kiwi-catalog 0.5.29 registry 发布与生产部署

- 动因与发布源：修复商家海纳百川（catalog agent `cagt_7ASdi11188Fl`，merchant `mkt_m_OAF11HCJ-To`）「发布名片」重绑 409——0.5.28 的 `_insert_active_binding` 按「active 绑定数 +1」分配 `binding_version`，卸载重绑场景下与历史 revoked 行撞 `binding_id`（409）；修复 `fcc7253`（版本分配改为全历史 max+1）与 `bb644ba` 本已在 catalog main 但未发布，由新漂移巡检（PR #218）发现。catalog `21cd8d0c`（0.5.29 prepare）；kiwi 仓发布源 `f5cdf908`；shopping-cli `5ee21630` 未变、未重发。
- GitHub run：签名 dry-run [45475827691](https://github.com/harrylabsj/kiwi/actions/runs/45475827691) 成功；发布 [45504945623](https://github.com/harrylabsj/kiwi/actions/runs/45504945623) 成功，`publish=true`、channels=`kiwi-catalog`，经 `kiwi-release` 保护环境人工审批。本次为 release-readiness 门禁（PR #220）首次实际运行：选中通道 kiwi-catalog 放行；shopping-cli main 有未发布的 certifi bump，经 `acknowledge_unpinned_skips=true` 显式豁免留痕。
- registry 回读（2026-11-25 北京时间，手工）：PyPI `kiwi-catalog` latest=0.5.29，whl 与 sdist 均可下载；干净 venv `pip install kiwi-catalog==0.5.29` 并 import 通过。`verify-registry` job 因 needs 中含被跳过的其他 publish job 而整体 skipped（GitHub Actions 隐式 `success()` 语义，已知缺陷，本次仍为手工回读）。
- 生产部署（kiwi-hk，2026-11-25 15:05–15:08 北京时间）：
  - 部署前 DB 在线快照 `/opt/kiwi-catalog-backups/catalog-pre-0.5.29-20261125-070534.sqlite`（33M，sqlite backup API）。
  - 新目录 `/opt/kiwi-catalog-0.5.29-admin-0.2.28`；venv freeze 与 0.5.28 的唯一差异为 `kiwi-catalog==0.5.29`。`kiwi-catalog==0.5.29` 从官方 PyPI 安装（阿里云内网镜像当时尚未同步 0.5.29）；`kiwi-catalog-admin==0.2.28` 用服务器留存的 `/tmp/kiwi_catalog_admin-0.2.28-py3-none-any.whl`（sha256 `adc8880c…`，与 0.5.28 venv 的 direct_url.json 记录一致）。
  - 新 systemd drop-in `99999999999999999999999-package-0.5.29-admin-0.2.28.conf`（排序最后生效）；旧 0.5.28 drop-in 保留未动。回滚路径：将新 drop-in 改名 `.disabled` + `daemon-reload` + `restart` 即回 0.5.28 代码，DB 如有需要可从上述快照恢复。
  - schema：启动时自动迁移 `user_version` 59→60，`quick_check=ok`（部署后实测；事先按「无 schema 变更」预期，实际有一个轻量迁移，结果正常）。
  - 验证：服务 active、ExecStart 指向 0.5.29 目录；本地 `127.0.0.1:8600/health` 与公网 `https://catalog.kiwi.harrylabsj.com/health` 均 200；启动日志 issuer key / public origin 检查 OK、无报错；Caddy 访问日志显示 `/v1/*` 业务流量 200（根路径 404 为该纯 API 服务的固有行为）。
  - 修复在位与商家现场：运行代码 `kiwi_catalog/api/handlers/cloud_binding.py` 的 `_next_binding_version` 为 `coalesce(max(binding_version),0)+1`（全历史）；海纳百川当前两条绑定均 revoked（v1 `bind_i11188Fl_1`、v2 `bind_i11188Fl_2`），重绑将分配 v3，不再与 revoked 行冲突。端到端恢复待商家重试：先清除工作台 sessionStorage 键 `kiwi-catalog-connect-key`（或用无痕窗口重新登录），再点「发布名片」。
- 未做：npm `@harrylabsj/kiwi` 0.12.35、`@harrylabsj/kiwi-merchant-cloud` 0.12.35、shopping-cli 3.2.11、DSH 插件 0.1.4 未重发；`verify-registry` job 的 needs/`always()` 缺陷未修；WorkBuddy / 商城平台资产未随本次更新或审核。

## 2026-11-24 kiwi 0.12.35 registry 发布与生产部署

- 发布源：kiwi `2e07d088`（0.12.35 候选准备 `d8b7c9bb` 经 PR #214 合入为 `aad1a6f6`，真实验收回执经 PR #215 合入为 `72a77cf2`，V7 集成 `02dfdc12` 与冻源刷新经 PR #216 合入为 `2e07d088`）；catalog `d2d237a5`、shopping-cli `5ee21630` 未变，未重发。代码更新为 WorkBuddy 商家 onboarding 重构：统一「通过 Kiwi 网关发布商家名片」表述与 connect 流程、WorkBuddy V7 平台资产对齐、开通指引刷新。
- 真实端到端验收：2026-11-24T11:20Z 对生产目录 `https://catalog.kiwi.harrylabsj.com` 与真实商家 Veyquo（`mkt_veyquo_A0UPvj7XuYk` / `VQ-001` / 2 个）跑通 search → quote → negotiation → preaccept → agreement → handoff，非约束 agreement `agreement-01a20d49-0faf-736a-865e-11aeca39de26`；不下单、不付款、不锁库存。
- GitHub run：首次签名 dry-run [45385622686](https://github.com/harrylabsj/kiwi/actions/runs/45385622686) 在 Kiwi full verify 步 fail-closed（`SHIPPING_FOREIGN_AUTHORITY_CHANGED`：V7 集成改动冻源内文件但 sha256 未刷新），冻源刷新后 dry-run [45387223996](https://github.com/harrylabsj/kiwi/actions/runs/45387223996) 成功；发布 [45389500990](https://github.com/harrylabsj/kiwi/actions/runs/45389500990) 成功，channels=`npm,merchant-cloud`，经 `kiwi-release` 环境保护环境人工审批。部分渠道发布时 `verify-registry` job 被跳过，以下为发布后手工回读。
- registry 回读（2026-11-24 北京时间）：npm `@harrylabsj/kiwi` latest=0.12.35（metadata `dist.shasum`/下载 SHA-1：`a120ae774641e3e5d435b3e3aa2ba61238718d98`）；`@harrylabsj/kiwi-merchant-cloud` latest=0.12.35（SHA-1：`5c27955a87d309afedb21efcaf0a85db3412e632`）。干净安装 `@harrylabsj/kiwi@0.12.35` 通过。
- 生产部署（kiwi-hk，2026-11-24 20:31–20:38 北京时间）：
  - Veyquo runtime：切到 `/home/kiwi-merchant-v2/releases/kiwi-0.12.35-20261124-203126`；部署前状态快照 `/home/kiwi-merchant-v2/backups/pre-final-0.12.35-20261124-203126.tgz`；runtime 服务 active，A2A/MCP 子进程正常，`https://veyquo.com/.well-known/agent-card.json` 200、`/a2a` GET 405 为预期。
  - Veyquo workbench：切到 `/home/kiwi-merchant-v2/releases/kiwi-0.12.35-workbench-20261124-203126`；`https://veyquo.com/merchant/` 200。
  - 网关：`/opt/kiwi-gateway/app` 切到 `@harrylabsj/kiwi@0.12.35`，旧版保留在 `/opt/kiwi-gateway/app.prev-20261124-203133`；`/health` 与 OAuth metadata 均 200。
  - 部署后检查：kiwi-gateway、kiwi-merchant-v2、kiwi-workbench 均 active，三服务近 3 分钟 error 日志为空；catalog health 与 Veyquo catalog agent-card 均 200。
  - 部署后端到端复验：对生产目录 + Veyquo 重新跑通 search → quote → negotiation → preaccept → agreement → handoff（非约束，新 agreement `agreement-01a20d8b-ed37-7030-b0b4-09e477d66478`），未下单/未付款/未锁库存。
- 未变/未做：kiwi-catalog 0.5.28、shopping-cli 3.2.11、DSH 插件 0.1.4 未重发；WorkBuddy / 商城平台资产未随本次发布更新或审核。

## 2026-11-24 kiwi 0.12.34 registry 发布与生产部署

- 发布源：kiwi `31dd6d57`（0.12.34 候选准备 `bd28cb98`，真实验收回执与冻源刷新于 `31dd6d57`）；catalog `d2d237a5`、shopping-cli `5ee21630` 未变，未重发。代码更新包含 Pi/Chord 1.6.0 与微信 owner 会话能力。
- 真实端到端验收：2026-11-24T04:22Z 对生产目录 `https://catalog.kiwi.harrylabsj.com` 与真实商家 Veyquo（`mkt_veyquo_A0UPvj7XuYk` / `VQ-001` / 2 个）跑通 search → quote → negotiation → preaccept → agreement → handoff，非约束 agreement `agreement-01a20bca-a069-76dc-9d52-1c248c030ef5`；不下单、不付款、不锁库存。
- GitHub run：发布前签名 dry-run [45324209358](https://github.com/harrylabsj/kiwi/actions/runs/45324209358) 成功；发布 [45326524431](https://github.com/harrylabsj/kiwi/actions/runs/45326524431) 成功，channels=`npm,merchant-cloud`，经 `kiwi-release` 环境保护环境人工审批。部分通道发布时 `verify-registry` job 被跳过，以下为发布后手工回读。
- registry 回读（2026-11-24 北京时间）：npm `@harrylabsj/kiwi` latest=0.12.34（metadata `dist.shasum`/下载 SHA-1：`f36a9f26e06b715e49292cc40bbe815264aba467`）；`@harrylabsj/kiwi-merchant-cloud` latest=0.12.34（SHA-1：`c3ae87747e4b62f419157e695d3424c26a48706b`）。干净安装 `@harrylabsj/kiwi@0.12.34` 通过。
- 生产部署（kiwi-hk，2026-11-24 13:00–13:02 北京时间）：
  - Veyquo runtime：切到 `/home/kiwi-merchant-v2/releases/kiwi-0.12.34-20261124-125927`；部署前状态快照 `/home/kiwi-merchant-v2/backups/pre-final-0.12.34-20261124-130031.tgz`；runtime health 无 alert，A2A/MCP 子进程正常，`https://veyquo.com/.well-known/agent-card.json` 200、`/a2a` GET 405 为预期。
  - Veyquo workbench：切到 `/home/kiwi-merchant-v2/releases/kiwi-0.12.34-workbench-20261124-125927`；`https://veyquo.com/merchant/` 200。
  - 网关：`/opt/kiwi-gateway/app` 切到 `@harrylabsj/kiwi@0.12.34`，旧版保留在 `/opt/kiwi-gateway/app.prev-20261124-130109`；`/health` 与 OAuth metadata 均 200。
  - 部署后检查：kiwi-gateway、kiwi-merchant-v2、kiwi-workbench 均 active，三服务近 3 分钟 error 日志为空；catalog health 与 Veyquo catalog agent-card 均 200。
- 未变/未做：kiwi-catalog 0.5.28、shopping-cli 3.2.11、DSH 插件 0.1.4 未重发；WorkBuddy / 商城平台资产未随本次发布更新或审核。

## 2026-11-24 kiwi 0.12.33 registry 发布与生产部署

- 发布源：kiwi `aa66fc68`（0.12.33 候选准备 `dc43f1ba`，真实验收回执与冻源刷新于 `aa66fc68`）；catalog `d2d237a5`、shopping-cli `5ee21630` 未变，未重发。
- 真实端到端验收：2026-11-24T02:35Z 对生产目录 `https://catalog.kiwi.harrylabsj.com` 与真实商家 Veyquo（`mkt_veyquo_A0UPvj7XuYk` / `VQ-001` / 2 个）跑通 search → quote → negotiation → preaccept → agreement → handoff，非约束 agreement `agreement-01a20b68-3201-726a-94a0-0ae9fc2290c7`；不下单、不付款、不锁库存。
- GitHub run：发布前签名 dry-run [45311591459](https://github.com/harrylabsj/kiwi/actions/runs/45311591459) 成功；发布 [45314158644](https://github.com/harrylabsj/kiwi/actions/runs/45314158644) 成功，channels=`npm,merchant-cloud`，经 `kiwi-release` 环境保护环境审批。部分通道发布时 `verify-registry` job 被跳过，以下为发布后手工回读。
- registry 回读（2026-11-24 北京时间）：npm `@harrylabsj/kiwi` latest=0.12.33（metadata `dist.shasum`/下载 SHA-1：`7d553746f841b7b3e6526477252da87672040f13`）；`@harrylabsj/kiwi-merchant-cloud` latest=0.12.33（SHA-1：`769439b3ac9458dc86a1144d02f2823e3ee801a2`）。干净安装 `@harrylabsj/kiwi@0.12.33` 通过。
- 生产部署（kiwi-hk，2026-11-24 11:45–11:49 北京时间）：
  - Veyquo runtime：切到 `/home/kiwi-merchant-v2/releases/kiwi-0.12.33-20261124-114519`；部署前状态快照 `/home/kiwi-merchant-v2/backups/pre-final-0.12.33-20261124-114623.tgz`；runtime health 无 alert，A2A/MCP 子进程正常，`https://veyquo.com/.well-known/agent-card.json` 200、`/a2a` GET 405 为预期。
  - Veyquo workbench：切到 `/home/kiwi-merchant-v2/releases/kiwi-0.12.33-workbench-20261124-114519`；`https://veyquo.com/merchant/` 200。
  - 网关：`/opt/kiwi-gateway/app` 切到 `@harrylabsj/kiwi@0.12.33`，旧版保留在 `/opt/kiwi-gateway/app.prev-20261124-114717`；`/health` 与 OAuth metadata 均 200。
  - 部署后检查：kiwi-gateway、kiwi-merchant-v2、kiwi-workbench 均 active，三服务近 3 分钟 error 日志为空；catalog health 与 Veyquo catalog agent-card 均 200。
- 未变/未做：kiwi-catalog 0.5.28、shopping-cli 3.2.11、DSH 插件 0.1.4 未重发；WorkBuddy / 商城平台资产未随本次发布更新或审核。

## 2026-11-11 kiwi 0.12.28 发布与生产部署

- 发布源：kiwi `1b16cfac`，catalog `8933e797`，shopping-cli `5ee2163`；真实端到端验收回执已提交于 `95c82c2f`。
- GitHub run：[43005756999](https://github.com/harrylabsj/kiwi/actions/runs/43005756999)，build、五个 registry publish job 与 fail-closed `verify-registry` 均成功；发布前 dry-run 为 [43000526448](https://github.com/harrylabsj/kiwi/actions/runs/43000526448)。
- 生产 catalog：`/opt/kiwi-catalog-0.5.20-admin-0.2.18`，schema `54`，`integrity_check=ok`，`/v1/marketplace-platforms` 返回 jd/taobao/tmall，四个 dashboard tab 均为 200。部署前 DB 快照为 `/opt/kiwi-catalog-backups/catalog.sqlite.bak-20261111-181719`。
- 生产网关：`/opt/kiwi-gateway/app` 已升级到 npm 包 `@harrylabsj/kiwi@0.12.28`；`node dist/cli.js --version` 输出 `kiwi 0.12.28`，`https://merchant.kiwi.harrylabsj.com/health` 与 OAuth metadata 正常。旧应用保留在 `/opt/kiwi-gateway/app.prev-20261111-190520`。

## 2026-11-20 kiwi 0.12.32 / kiwi-catalog 0.5.28 registry 发布与生产部署

- 发布源：kiwi `477c62d6`（同一提交链上另有验收回执刷新 `c49c074a`、清单对齐 `477c62d6`），catalog `d2d237a5`，shopping-cli `5ee21630`（未变，未重发）。
- 真实端到端验收：2026-11-20T09:39Z 对生产目录 `https://catalog.kiwi.harrylabsj.com` 与真实商家 Veyquo（`mkt_veyquo_A0UPvj7XuYk` / `VQ-001` / 2 个）跑通 search → quote → agreement → handoff，回执写入 `build-inputs/release-acceptance.json`（非约束、标注【测试，请勿履约】，不下单/不付款/不锁库存）。
- GitHub run：[44714849898](https://github.com/harrylabsj/kiwi/actions/runs/44714849898)，`publish=true`，channels=`npm,merchant-cloud,kiwi-catalog`，经 `kiwi-release` 环境保护环境人工审批；发布前签名 dry-run 为 [44713120769](https://github.com/harrylabsj/kiwi/actions/runs/44713120769)。
- registry 回读（发布后手工执行）：npm `@harrylabsj/kiwi` latest=0.12.32、`@harrylabsj/kiwi-merchant-cloud` latest=0.12.32；PyPI `kiwi-catalog` latest=0.5.28。部分渠道发布时工作流跳过 fail-closed `verify-registry`，以上为本地 `npm view` / PyPI JSON 回读结果，不是 CI 证据。
- 未重发：`@harrylabsj/kiwi-dsh-plugin` 0.1.4、`shopping-cli` 3.2.11 版本未变。
- 生产部署（kiwi-hk，2026-11-20 19:20–19:40 北京时间）：
  - catalog：`/opt/kiwi-catalog-0.5.28-admin-0.2.28`，schema `56 → 59`，`integrity_check=ok`；部署前 DB 快照 `/opt/kiwi-catalog-backups/catalog.sqlite.bak-20261120-1920-pre0.5.28`（user_version 56）；旧 drop-in 已置 `.disabled-20261120`，keepalive 环境独立 drop-in 未动。健康检查本地/公网均 200，dashboard 三个子页 200，公开搜索命中 Veyquo。
  - 网关：`/opt/kiwi-gateway/app` 切换到 `@harrylabsj/kiwi@0.12.32`，备份保留在 `app.prev-20261120-1920` 与 `app.old-20261120-1920`；`/health` 与 OAuth metadata（`/.well-known/oauth-authorization-server`、`/.well-known/oauth-protected-resource`）均 200。
  - Veyquo 商家实例：runtime 切到 `releases/kiwi-0.12.32-20261120-1920`，workbench 切到 `releases/kiwi-0.12.32-workbench-20261120-1920`，均 0.12.32；状态快照 `backups/pre-0.12.32-20261120-1920.tgz`。A2A `https://veyquo.com/.well-known/agent-card.json` 200、`/a2a` 正常（GET 405 为预期），workbench `/merchant/` 公网 200，`merchant runtime health` 无 alert，shopping-cli 3.2.11 未动。
  - 部署后端到端复验：对生产目录 + Veyquo 重新跑通 search → quote → negotiation → preaccept → agreement → handoff（非约束，新 agreement `agreement-01a1f8b4-fd75-75e8-8ffa-78312f2ea864`），未下单/未付款/未锁库存。
- 未做：WorkBuddy / 商城平台资产更新与审核；本次不含平台侧发布。

## WorkBuddy 开放平台

以下专家、技能、连接器为 **2026-10-27 12:04–12:06 北京时间**开放平台列表只读盘点：当时均显示“已发布”。来源为当次项目工作区的 `work/deepseek-platform-live-inventory-20261027/REPORT.md` 和对应截图。列表版本不能证明线上正文、内嵌技能、实际运行包或当前状态；后续更新前需重新核查。资产 ID 保持原平台标识，不因名称修改而改变。

| 类型 | 资产 | 当次已发布版本 | 资产 ID |
|---|---|---:|---|
| Buddy | Kiwi商家 | v4 | `cb_jU2kgRjXVRjE2gmSjgyH` |
| 专家 | 开通顾问 | 0.1.2 | `oe_eee5ab6349f00203` |
| 专家 | 报价助理 | 0.1.2 | `oe_a2d0c6cc725719bd` |
| 专家 | 运营分析师 | 0.1.1 | `oe_85c8bf08203ad422` |
| 专家 | 客服教练 | 0.1.2 | `oe_ee7df761fbcdefee` |
| 专家 | 洽谈审批官 | 0.1.2 | `oe_8033777b83a3de05` |
| 专家团 | Kiwi开店团队 | 0.1.1 | `oe_a1da12ace3d9c62c` |
| 专家 | Kiwi 采购询价 | 1.0.1 | `oe_37aed7f0a679e6d4` |
| 技能 | Kiwi 云端接待部署 | 0.2.5 | `os_1ea25f81ce98fea3` |
| 技能 | Kiwi 商品导入表整理 | 0.1.3 | `os_32c612d72d2c3bcd` |
| 技能 | Kiwi 商家 AI 客服准备 | 0.1.1 | `os_dc3a52407574eb77` |
| 技能 | Kiwi 商家询价单整理 | 0.1.0 | `os_fe982aad31a98bfb` |
| 技能 | Kiwi 商品目录发布预检 | 0.1.0 | `os_50c0414417e25586` |
| 技能 | Kiwi 商家人工审批摘要 | 0.1.0 | `os_03cf120a20b00aae` |
| 技能 | Kiwi 三平台交易入口校验 | 0.1.0 | `os_9bc616f4fb80a452` |
| 技能 | Kiwi 商品源事实核验 | 0.1.0 | `os_6aedc97ac49e2d5b` |
| 技能 | Kiwi 商家报价方案准备 | 0.1.0 | `os_053e9e8722df80e6` |
| 技能 | Kiwi 商家运营数据解读 | 0.1.0 | `os_e64be8878bbb4349` |
| 连接器 | Kiwi 采购询价 | 1.0.1 | `oc_bd73f860e3e2b5d3` |
| 连接器 | Kiwi 商家运营 | 1.2.0 | `oc_0053ad85c92a6587` |

**Buddy v5：**2026-10-28 用户报告已提交、审核中。审核中不等于审核通过或当前生效版本；不要重复提交。若审核通过或驳回，应以平台回执更新时间和状态。Buddy 后续新版使用已有资产的“更新”入口，并在提交/发布前按用户要求逐项审批。

**2026-10-28 19:03 提交审核：**经用户明确批准，既有“网上购物助手”技能 `os_b8010c654e343791` 的 1.2.0 与“网购助手”专家 `oe_6038d999d6308c6b` 的 1.2.0 均已在 WorkBuddy 开放平台收到“已提交审核”回执，并回读列表均为“审核中 v1.2.0”（平台提示预计 7 个工作日内出结果）。原列表均显示 1.1.0 已发布；新 1.2.0 尚未确认审核通过或上线，不要重复提交。新候选支持优先发现 Kiwi 商品并在明确授权范围内询价和非绑定磋商；平台依赖绑定和真实流程尚待验证。技能审核通过后，按平台客服说明需使用者手动更新。

**其他候选：**“Kiwi购物智能体”专家改名、Kiwi 采购连接器及一键上云相关 0.12.9 更新均有本地候选，但本表没有其平台审核通过或发布证据，不列为已上线。线上是否需要重发由实际内容、依赖变化及用户审批决定；未修改资产不因版本号批量重传。

## 2026-11-14 Buddy 应用 1.8.2 本地候选

- 本地 `buddy-app.config.json` 升到 **1.8.2**：以 1.8.1 为基线合并线上 V5 的应用名/标题/简介、模型配置引导与技能状态提示；首页标题为 `Kiwi商家智能体·让生意自主进行`。
- 线上仍为 **已发布 v5**；1.8.2 未上传、未提交审核，不代表审核通过或上线。
- 平台导出快照与差异基线在 `integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/platform-export/2026-11-14/`；`npm run verify:workbuddy-platform` 校验差异。

## 2026-11-22 两个购物专家的本地候选验收

以 `1f355784` 为基线，删除闲置的旧启动器后重新打包。与删除前在同一代码基线上验证的两个专家 ZIP 逐文件比对，路径和内容全部一致。本次仅记录本地验收，未向 WorkBuddy 提审。

| 产品 | 候选包 | 本次 ZIP 的 SHA-256 | 断网 Linux amd64 验收 |
|---|---|---|---|
| Kiwi购物智能体 | `kiwi-procurement-expert-1.1.7.zip` | `c294b31bfb0d3f07f2b01675fc84048d9b5600d01aae7999f14336d93ac0deaf` | 9 组通过 |
| 网购助手 | `haina-ecommerce-expert-1.2.7.zip` | `b0eba1965f3663a7792c55259c3094fe5567c6c38175b5c417cca8482c4d3f02` | 9 组通过 |

两个容器均使用 Node 22.19.0、空用户目录和只读专家目录。实测各自返回 13 个工具，省略商家和传入空商家列表均返回 `merchant_required`；9 个按需加载的契约检查通过。询价和还价报文使用模拟商家验证，未向真实商家发送。[包级验收程序](../integrations/hosts/workbuddy/test/verify-expert-audit.mjs)

## 维护规则

1. 一次新版本至少记录：平台、产品/资产、精确版本、审核或上线状态、证据链接或回执、核验时间；需要时记录资产 ID、运行包 pin 及其验证结果。
2. 保留观察时间：本地候选、已提交审核、审核通过、已发布、已部署和运行验收是不同状态。
3. 不记录密钥、分享码、凭据或请求正文。以最新可信平台回执更新过时条目，并保留必要的历史证据。

## 2026-10-31 kiwi网络空间 1.0.4 提交审核

WorkBuddy连接器 `oc_bd73f860e3e2b5d3`：原1.0.3审核由用户撤回；本次1.0.4包由Root上传、平台解析资产ID一致，用户完成最终提交。Root随后在目标资产step=3页面核实“已提交审核”回执。当前为已提交审核，尚未证实审核通过或公开上线。

- 显示名：kiwi网络空间；包含PR #120的并发启动/锁等待修复。
- 源提交：`4c85566646eec54552d0351b3a93823eae16d366`；发布候选额外变更仅connector-meta版本与README。
- ZIP：`kiwi-sourcing-1.0.4-final-20261031.zip`；SHA256 `8dc813df535c488cc7fbabfc0a8fb5d641ba9ab26e9d8fefbcd9b2e863307f73`。
- 本地验证：40项测试、包清单39项、33个runtime与源提交一致；WorkBuddy本地专家只读搜索成功，不代表询价/磋商/交易验收。
- 详细记录：本轮工作区 `outputs/kiwi-connector-release-104-20261031.md`。平台不提供包哈希回读，此处哈希为实际选择上传的本地包。

## 2026-11-23 Kiwi购物智能体 1.1.11 本地包契约

仓库内 1.1.11 的内置 MCP 注册名为 `kiwi-procurement-buyer-1-1-11`，宿主工具前缀随注册名更新。买家持久目录仍由采购专家包的类型选择，不随服务名或版本变化；企业采购专家使用独立目录。此条仅记录本地契约，不是平台发布回执。

## 2026-11-10 Kiwi购物智能体 1.1.2 提交审核

WorkBuddy 专家 `oe_37aed7f0a679e6d4`：1.1.2 已提交审核，平台回执预计 7 个工作日内出结果；未证明审核通过或发布。上传包 `kiwi-procurement-expert-1.1.2-sigstore.zip`，本地 SHA-256 `85853883f966b873c73fa9610b9ef6414994fc54fc4695f39c9ee2449e13ecfa`。平台未回读包哈希。

专家自带 `kiwi-procurement-buyer` MCP，不依赖独立买家市场连接器；Kiwi npm 使用 latest，运行前校验来源、工具契约及实例身份。前提是同一系统用户只对应一个买家，不同买家不共享系统用户；仅支持 macOS/Linux，npm 12 且 sigstore 可用，缺失时提示用户升级，不自动变更全局环境。

WorkBuddy 5.9.3 本地测试专家与上传包除测试名称/标识外逐文件一致；2026-11-10 20:22 CST 调用内置 `kiwi_search` 搜索保温杯得到 `completed + has_candidates`，1 家商家、2 个待询价商品，未询价或下单。首次准备较慢，准备中请求未发出且需就绪后重试。20 项相关自动测试通过；未验证询价、磋商、交易及其他操作系统。被驳回的 `kiwi网络空间` 连接器未重新提交。

## 2026-11-10 网购助手 1.2.2 提交审核

WorkBuddy 专家 `oe_6038d999d6308c6b`：1.2.2 已提交审核，平台回执预计 7 个工作日内出结果；尚未证明审核通过或发布。上传 `haina-ecommerce-expert-1.2.2-candidate.zip`，本地 SHA-256 `87d5fa610e2b5a017570e06f5d380cd001bc7c4fc2b05e9398cc3f8ed923e13f`，平台未回读包哈希。

候选自带 `kiwi-shopping-buyer` MCP，不依赖独立买家市场连接器；沿用采购专家的单系统用户对应单买家数据范围及 npm latest 校验。WorkBuddy 5.9.3 测试专家除测试名称/标识外与包逐文件一致；20:42 CST 内置 `kiwi_search` 返回 `completed + has_candidates`，1 家商家和 2 个待询价商品，未询价或下单。20 项相关自动测试通过；首次准备期间请求未发出，准备完成后重试成功。询价、磋商和交易未验收。

用户要求新版发布后删除 Kiwi购物智能体和网购助手本地测试目录与数据；本次仍在审核，尚未发布，因此未执行清理。实际清理时须区分测试资产与两专家共用的买家数据。

## 2026-12-01 WorkBuddy 企业采购与个人购物专家更新提审

在两个原专家的「更新版本」入口上传后，开放平台资产列表分别显示以下版本审核中。两个版本均为免费。平台回执预计 7 个工作日内出结果。[WorkBuddy 专家管理](https://open.workbuddy.cn/expert/all)

| 专家职称 | 花名 | 原资产 ID | 提审版本 | 上传文件 SHA-256（本地） |
|---|---|---|---|---|
| 企业采购询价比价专家 | Kiwi·企业采购 | `oe_0b4f87f262be3fc6` | 1.1.0 | `7b5c6375b0da7d0d3ff5184fd95086904466bd6d8e8b4df4c026e17735033cd8` |
| Kiwi购物智能体 | 海纳·购物助手 | `oe_37aed7f0a679e6d4` | 1.1.12 | `760319a6cf016698f26c85e11cf649ba47f5074911b40d07386f99276707a08f` |
