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

## 运行与恢复

- 服务端固定从官方 registry 取版本、校验 tarball SHA-512、Sigstore 签名及 GitHub 发布工作流的来源提交。按签名包内的部署锁安装、检查并封存执行文件。仅接受相同受管协议与存储兼容代际的正式包，普通升级拒绝降级。客户端只提交检查操作或已准备的操作号。
- 原版本先退出，候选在同一业务端口启动并自检。通过校验后才开放接待。候选未能通过验证时，宿主用上一份可核验程序恢复服务。涉及不兼容存储迁移的版本须走单独维护流程并验证可恢复的商家数据备份。
- 升级操作及已选版本位于 `<data_dir>/managed-upgrade/`，属于宿主控制状态。按受管宿主的私有灾备策略单独保存。已有受管状态时保留受管启动方式，避免误启动旧的基线程序。店铺业务备份和程序回退各有独立用途。
- 这条路径更新原应用内部的 Kiwi Runtime，WorkBuddy 平台发布历史仍反映其原生发布。若当前云宿主没有可用的私密配置渠道、持久卷或真实注册客户端，先由原部署者完成这些条件；空目录不能用来代替原机的 WorkBuddy 发布绑定。
