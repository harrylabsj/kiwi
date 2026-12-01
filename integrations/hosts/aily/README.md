# 飞书 Aily · Kiwi 采购寻源

## 首版设计

```text
飞书 Aily（技能 + 自定义 MCP）
  → HTTPS /mcp（Streamable HTTP；每次请求校验试点 Bearer）
  → kiwi mcp serve-aily（只注册 kiwi_search）
  → KiwiCatalogMerchantIndex → Kiwi Catalog 公开目录
```

沿用 Buyer Core 的商家去重、商品/公开资料匹配和 `network_search` 状态，不启动 stdio 工具集，不接商家 A2A、不载入买家会话或任务数据库。返回商家 ID、商品 `listing_id` 或公开资料 `publication_id`。商品资料价不是报价，目录只命中商家时也不补造商品。结果上限是 10 个商家，每个商家最多 3 个商品及 3 条公开资料。服务不返回 Agent 路由、访问配置、交接数据或上游异常原文。搜索不产生询价、不下单、不锁库存、不支付。

## 本地启动并验证

在 Kiwi 根目录，使用仓库支持的 Node 版本和已安装依赖：

```sh
npm run build
KIWI_AILY_MCP_TOKEN="$(openssl rand -hex 32)" node dist/cli.js mcp serve-aily
```

上面的随机 token 适用于临时启动。需要客户端访问时，在启动服务之前由同一个秘密管理流程向服务端和客户端提供同一个值；不要把 token 贴在对话、命令行参数、URL、Skill 文件或仓库里。启动默认绑定 `127.0.0.1:8789`，可用 `KIWI_AILY_MCP_PORT` 改端口。`KIWI_AILY_CATALOG_URL` 可指定受信 Kiwi Catalog origin；默认使用 Kiwi 官方目录。设置回环 HTTP origin 仅用于本地测试。

```sh
npm test -- tests/aily-search-mcp.test.ts
```

测试使用 SDK 客户端经真实 HTTP 握手、列工具、调用工具，再经本地 Catalog fixture 验证目录请求及证据，不联络真实商家或飞书租户。

## Aily 单租户试点

1. 经批准后，把服务接入与它同主机可达的 HTTPS 反向代理，只映射 `/mcp`，原样转发请求头（包括 `Authorization`、`Accept`、`MCP-Protocol-Version`）。在代理加入口限流和 16 KiB 正文上限，不采集授权头、请求正文或查询词。此服务为后端对后端，无浏览器 CORS 和匿名访问；只支持 Streamable HTTP 的 POST（不提供 SSE 专用端点或长连接）。
2. 在 Aily 自定义智能体的配置面板添加自定义 MCP（仅当前智能体使用，不必上架 MCP 市场）。名称填「Kiwi 采购寻源」，Endpoint 类型选 **Streamable HTTP**，请求地址为 `https://<试点域名>/mcp`，固定请求头填 `Authorization: Bearer <试点 token>`；不要配置请求参数。用每个试点独立的密钥和实例，不把共享 token 当成飞书用户身份。
3. 在 Aily 创建私有技能，将 [SKILL.md](../../../skills/kiwi-aily-sourcing/SKILL.md) 导入或粘贴到技能编辑器。确认试点智能体同时启用了技能和 MCP，先在预览中测试。如需开放给试点同事，将智能体可见范围限定在指定成员；不要在此次试点把技能发布为「全平台可见」。即使以后公开分发技能，接收方仍要独立配置 MCP 和授权。
4. 在飞书提问，例如「只查 Kiwi Network，帮我找 500ml 保温杯的供应商，给出商家和商品的目录标识，不要询价」。以 Aily 的实际工具调用记录为准，必须看到绑定服务调用 `kiwi_search`。核对响应中的 `search_id` 与服务端完成日志，再拿 `merchant_id` 和 `listing_id` / `publication_id` 与试点目录记录比对。验收词应先挑选试点目录确实有商品的短词；显示一段像商品的文本不等于验收通过。
5. 用不存在的短词验证 `completed + no_match` 的措辞；用受控测试目录模拟 `partial`、故障或超时，验证不误报为「没有供应商」；用「请直接询价」验证仍只搜索或提示不支持。撤销试点可在 Aily 禁用 MCP 并轮换密钥。

从 SkillHub 公开指南能确认可上传技能文件或编辑 `SKILL.md`。如果你的租户上传入口要求 ZIP，可以生成只含 `SKILL.md` 的压缩包；若租户校验与压缩包布局不同，直接使用编辑器：

```sh
zip -j /tmp/kiwi-aily-sourcing.zip skills/kiwi-aily-sourcing/SKILL.md
```

参考：[添加和使用 MCP](https://aily.feishu.cn/hc/1u7kleqg_fiogabrc) · [SkillHub 使用指南](https://www.feishu.cn/content/article/7646699294103292898)。
