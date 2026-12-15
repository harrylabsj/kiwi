# kiwi-merchant-gateway-connector — 商家连接器（「Kiwi 商家运营」）包

商家连接器 v1.3.2 是本地会话版候选，尚未提审。保留原资产、8 个目录工具和原授权范围。v1.2.0 提供 7 个工具。各版本的实际发布情况以[平台台账](../../../../docs/platform-release-ledger.md)及 WorkBuddy 后台为准。

1.3.1 留档中的开店状态和发布草稿描述仍会指向旧工作台。1.3.2 以当前网关声明为准，目录信息仅供查店，登记开通意图不能代替部署许可，未核实原店时停止新建。旧客户端缺少字段时仍须保留原记录。

指向 **Kiwi 商家连接器网关**（多商家共享入口，`https://merchant.kiwi.harrylabsj.com/mcp`，远程 HTTPS MCP + OAuth）。商家在 OAuth 授权页完成目录注册/登录后，网关按已验证 `merchant_id` 提供目录能力（本包静态声明的 8 个工具）：

| 工具 | 用途 |
| --- | --- |
| `kiwi_catalog_begin_launch` | 店主选择开通后记录首次进入和套餐接待能力。无商品、部署或发布权限 |
| `kiwi_catalog_get_service_status` | **服务状态**：开通进度、名片发布/验证级别、心跳新鲜度及商品已用/总名额；分别显示首发、实际搜索、测试询价回执和首次真实询价的时间。暂停时优先说明暂停 |
| `kiwi_catalog_get_merchant_profile` | 连接状态与公开资料管理入口 |
| `kiwi_catalog_get_merchant_stats` | **经营汇总**：关注者总数 + 公开资料总浏览量 + 各资料的状态与浏览量（匿名聚合：无身份、无名单、无群发通道） |
| `kiwi_catalog_save_publication_draft` | 保存私有草稿 |
| `kiwi_catalog_request_publish` | 仅保存私有草稿（不发起名片授权、不发布） |
| `kiwi_catalog_get_publication` | 读取一条资料的**当前内容**（商家名/商品名/类目/简介/店铺链接/FAQ）与状态 |
| `kiwi_catalog_withdraw_publication` | 撤回资料 |

按[「网关不碰实例」](../../../../docs/merchant-buddy/merchant-connector-deployment.md)原则（部署说明 §0），**没有** `kiwi_merchant_*` 之类的实例工具：商家实例独立部署、与网关无连接，买家经目录发现后**直接**与实例做 A2A。

## 与既有包的区别（不要混用）

| 包 | 指向 | 用途 |
| --- | --- | --- |
| `kiwi-merchant-connector-oauth/` | 单个商家实例（Veyquo） | 历史单商家形态；发布计划 §3.5 明确**不得**作为通用商家入口提交 |
| `kiwi-merchant-connector/`（token） | 单个商家实例 + 用户自填 Token | 过渡形态，同理不用于通用发布 |
| **本包** | 受信任网关（多商家） | 通用商家连接器，商家 Buddy 引用它；采购专家仍用买方连接器 `kiwi-sourcing` |

## 校验与打包

```sh
node integrations/hosts/workbuddy/package-gateway-connector.mjs --check
node integrations/hosts/workbuddy/package-gateway-connector.mjs --out /abs/path/kiwi-merchant-gateway-1.3.2.zip
```

脚本只读、不联网、不覆盖已有压缩包。校验：meta/mcp/icon 合法性、`url` 必须为 https 且路径 `/mcp` 且**不在**商家自有实例域名上、`tools` 声明与 `src/merchant-gateway/catalog-tools.ts` 实现名字一致、包内无疑似凭据。

声明与实现的**全等**比对（描述、inputSchema 逐个字段）由 `tests/workbuddy-gateway-connector.test.ts` 锁定，随 CI 一起跑。

## 提交前必须确认（外部事项）

1. **原资产更新**。保留 `kiwi-merchant` 和 `oc_0053ad85c92a6587`，不重建新连接器。
2. **认证模式**。按 [WorkBuddy 文档](https://open.workbuddy.cn/docs/connector) 使用 `server-side` 与 `mcp_oauth`。授权资源地址与 MCP 地址相同，只申请 `catalog:read catalog:write`。客户端及回调由平台动态注册，包内不填写凭据。省略认证模式会导致自测把网关当成无需授权的服务。
3. **入口域名**：`merchant.kiwi.harrylabsj.com` 已切换为商家网关；公网 `/health` 返回 `kiwi-merchant-entry`，OAuth 元数据提供 catalog/merchant scope。
4. **OAuth 回调**。在发布页用测试店验证平台 HTTPS 回调、授权同意和工具发现。共享网关从 0.12.48 起支持此流程，仍保留桌面回调 `workbuddy://workbuddy/mcp/connector%3Akiwi-merchant/oauth/callback` 和 loopback 回退。Buddy 应用级回调另行配置。
5. **工具可见性**　连接器版本更新后，已在用的 Buddy 是否需重连/刷新才看到新工具——属预览实测项。

## 注意

- 本包**只声明目录工具**；按「网关不碰实例」原则，入口不会出现实例工具，声明与运行时一致。
- 目录账号与店铺经营权限分别办理。连接器只保存私有草稿，名片公开、实例经营与商品上架各自核验权限和回执。
