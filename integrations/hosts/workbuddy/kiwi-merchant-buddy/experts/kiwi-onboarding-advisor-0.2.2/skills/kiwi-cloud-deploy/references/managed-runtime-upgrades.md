# 从另一台电脑升级本店运行时

## 员工使用电脑 B

1. 登录 Kiwi 商家后台，点击「打开本店工作台」，核对原商家的 HTTPS 域名。在工作台以本店直接管理员身份登录。
2. 打开「服务状态 → 运行时升级」，点击「验证 WorkBuddy 账号」。在 WorkBuddy 官方授权页面使用首次开通时绑定的同一账号。
3. 点击「检查可用版本」。服务端锁定并验证官方 `@harrylabsj/kiwi-merchant-cloud` 发行包。看到当前版本与目标版本后，点击「升级到…」。切换期间服务可能短暂重启。请求超时或页面断开时，在原工作台刷新升级状态。
4. 在同一域名核对 Runtime、就绪项、原有商品及业务记录。操作结果为「已恢复上一版本」时，先查看失败码。工作台登录或 WorkBuddy 验证过期后可重新验证并查询原操作。员工电脑无需原发布目录、平台绑定文件或打包工具。

## 原部署者首次开通

受管启动器、原商家配置、OAuth 身份绑定和发行包都位于商家控制的云宿主。普通部署可继续沿用原流程。存量实例需要一次原应用维护窗口，先保全程序与商家配置，再经原有合法发布渠道安装首个包含受管协议的正式版本。保留原 appId、HTTPS 域名、profile、商品源、`data_dir` 及原管理员凭据。

- **宿主。** 确认单端口 Node 服务允许父子进程、SQLite 文件锁、持久私有文件以及出站访问官方 npm、签名验证服务和 WorkBuddy OAuth。启动所用 Node 须兼容固定的 npm 12.2.2，例如 22.22.3，宿主还需 Python 3。商家状态目录须在替换程序、停止应用及宿主重启后仍保留。`owned_runtime=require` 由原有限额宿主管理。
- **初装。** 对包含 `kiwiManagedUpgradeProtocol` 和同代 `kiwiManagedUpgradeStorageEpoch` 的正式商家云包，在首次 `prepare.mjs` 命令加 `--managed-upgrades`，按照同包 `publish-managed-params.json` 启动。存量实例在原绑定渠道更新程序后可设置 `KIWI_CLOUD_MANAGED_UPGRADES=1`，沿用其原始部署配置。对已有店铺再次执行首次 prepare 会生成新的身份，应保留旧的商家文件。
- **WorkBuddy 注册。** 在 WorkBuddy 开放平台使用有权管理的第三方应用，向注册客户端登记精确回调 `https://<原商家域名>/merchant/api/v1/runtime-upgrade/workbuddy/callback`。核实该客户端的 S256 流程，包括正确 verifier 成功、错误 verifier 被拒绝。在 WorkBuddy 官方授权页通过服务端授权码交换取得稳定 `open_id`。店主身份由 Kiwi 验证，账号由 WorkBuddy 验证。此授权只用于本店应用内更新。[WorkBuddy Open API](https://open.workbuddy.cn/docs/openapi)
- **私有配置。** 在受信任的宿主或其私有配置渠道准备仅部署账号可读的 JSON（0600），字段为 `clientId`、`clientSecret`、`scope` 和 `pkce`。使用该注册客户端获准的 scope，`pkce` 填 `S256`。凭据留在私有位置，避免放入发布目录、聊天、仓库或普通业务备份。

在原宿主上使用随发行包安装的配置工具。选择独立私有目录保存首次绑定码，命令只报告非敏感结果。若采用宿主已有的机密挂载，也可用 `KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE` 指向已妥善配置的 0600 文件，首次绑定需要其中的 `bootstrapTokenSha256`。

```sh
node app/cloud/managed-upgrade/provision.js \
  --config /path/to/cloud.config.json \
  --client-file /private/operator/workbuddy-client.json \
  --owner-code-file /private/operator/kiwi-first-binding-code
```

配置工具把可供运行时加载的凭据保存到 `<data_dir>/managed-upgrade/workbuddy-oauth.json`。如工作台已经启动，重新加载原有启动配置。店主在 A 的原工作台输入首次绑定码，在官方页面选择将来要在 B 使用的 WorkBuddy 账号。首次绑定完成后，同一商家仅接受该注册客户端下已绑定的账号。授权码、Cookie、客户端密钥及首次绑定码由用户在其私有环境处理。

## 原发布目录丢失时的一次性接管（0.4.0）

原发布目录归档、移动、丢失或换电脑后，按以下清单把存量实例接入受管升级。接管全程不从旧会话目录取任何身份文件。

**可信配置来源（按优先顺序，先确认属于哪一类再行动）：**

1. **已开通受管升级**：直接走「服务状态 → 运行时升级」，无需任何配置来源，以下步骤不适用。
2. **本店工作台「部署配置导出」**：实例已提供该接口时，按下面第 2 步导出。这是唯一由运行实例直接给出配置原文的接口。
3. **此前的 `recover-source.mjs save` 私有备份**：用 `restore` 恢复**完整源文件（含程序）**，不依赖导出接口；恢复后按「原发布渠道维护」普通流程升级，**不需要** `--adopted-config`。
4. **仍有存活的发布目录**（A 电脑、固定发布工作区、云电脑或备份主机）：按普通原地升级升到含受管协议与导出能力的版本，此后只走受管升级。
5. **平台官方恢复**：仅在平台明确能同时恢复发布目录**内容**（不只是 `.wbapp_<appId>.genie` 绑定标记）时才可作配置来源；平台只恢复绑定时，配置仍须来自上面 2–4 之一。

**以上来源都不可用时停止**：明确报告"该实例无受管升级、无配置导出接口、无可信备份、无存活发布目录，平台仅能恢复绑定不能恢复配置"。不得新建同名应用、不得手工拼写配置、不得从版本号、名片或 `readyz` 推断配置内容，也不得给老店预装新功能来伪装成旧版起点。

实测记录（2026-12-15 验收，本地源码路由）：已发行 0.12.43（b53828f0）、0.12.48（6d2a006d）、0.12.49（6b42384f）实例**没有**受管升级与配置导出接口（导出路由 404）；这些老店无备份、无存活目录时，当前不支持无旧目录接管。同一版本号可能对应不同代码，以实际功能或来源提交为准。

接管步骤（来源 2 的路径）：

1. **身份核对**。从当前账号及组织的 WorkBuddy 官方应用管理记录取得 appId、origin 与更新权限。店铺经过 Catalog 会话开店时，由店主在已登录的 Catalog 会话核对原开店申请。优先用原申请编号读取，使用 current 时先确认确属该店。将 `readStoreOpeningInstallation` 返回的只读投影（status、deploymentRef、installation）单独保存到工作区以外的私有文件，勿保存登录凭据。向 `discover-target.mjs` 和 `upgrade-in-place.mjs prepare` 同时传入 `--catalog-installation <投影文件绝对路径>`。原申请不可核实或记录不一致时停止。没有 Catalog 原开店申请的历史店仍需核验平台权限和原店身份。
2. **导出配置**。店主在原店工作台「服务状态 → 部署配置导出」取得 `cloud.config.json` 与 `pilot/merchant.yaml` 及独立摘要。导出不含凭据，操作记入审计；导出文件与摘要由店主本人分开保管。无此接口的老实例不要停在第 2 步：改用上面来源 3（私有备份恢复完整源文件）或来源 4（存活目录普通升级）；都不可用时按上文停止，不伪造配置。
3. **平台重新绑定**。经平台官方恢复入口，在**全新空目录**由平台创建 `.wbapp_<appId>.genie` 绑定。目录是新的，绑定只能由平台给出；不复制、不改写旧标记。
4. **恢复配置**。`recover-source.mjs restore-export <工作区> <appId> <origin> <导出文件.json> <独立digest>`，逐文件与组合摘要复核后原子写入两份配置。再运行 `discover-target.mjs <工作区> <appId> <origin>`，确认返回 `config_restored`，并按第 1 步附上适用的回执参数。
5. **接管升级**。用上文取包流程锁定首个包含受管协议的正式版本，`upgrade-in-place.mjs prepare` 加 `--adopted-config`（本机无旧程序，`--from-version` 以原店工作台线上版本为准），随后 `claim-publish` 与平台原生确认。保留原 appId、HTTPS 域名、profile、商品源、`data_dir` 及原管理员凭据。
6. **启用受管升级**。按上文「原部署者首次开通」设置 `KIWI_CLOUD_MANAGED_UPGRADES=1`、注册 WorkBuddy 客户端并完成 OAuth 首次绑定（私有配置仍不进发布目录）。
7. **核对并切换默认路径**。在原工作台读取 Runtime、`/livez`、`/readyz`、原有 SKU 与账本，确认身份和业务保留。此后该店一切升级只走「服务状态 → 运行时升级」，不再需要任何本地发布目录。

演练：`node scripts/verify-store-journey.mjs --catalog-center --preflight --named-worksheet --inline-receipt --recovery-proof --restart --lost-deployment --installed-runtime --managed-failover --lost-publish-directory`。该场景在隔离店铺上删除原发布目录的本地副本来源，经导出配置接管到下一版本，再完成一次受管升级并核对原店业务。

## 运行与恢复

- 服务端固定从官方 registry 取版本、校验 tarball SHA-512、Sigstore 签名及 GitHub 发布工作流的来源提交。按签名包内的部署锁安装、检查并封存执行文件。仅接受相同受管协议与存储兼容代际的正式包，普通升级拒绝降级。客户端只提交检查操作或已准备的操作号。
- 原版本先退出，候选在同一业务端口启动并自检。通过校验后才开放接待。候选未能通过验证时，宿主用上一份可核验程序恢复服务。涉及不兼容存储迁移的版本须走单独维护流程并验证可恢复的商家数据备份。
- 升级操作及已选版本位于 `<data_dir>/managed-upgrade/`，属于宿主控制状态。按受管宿主的私有灾备策略单独保存。已有受管状态时保留受管启动方式，避免误启动旧的基线程序。店铺业务备份和程序回退各有独立用途。
- 这条路径更新原应用内部的 Kiwi Runtime，WorkBuddy 平台发布历史仍反映其原生发布。若当前云宿主没有可用的私密配置渠道、持久卷或真实注册客户端，先由原部署者完成这些条件；空目录不能用来代替原机的 WorkBuddy 发布绑定。
