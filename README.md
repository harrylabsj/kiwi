# Kiwi

**A2A 电商磋商协议 + 独立运行时（KNP/1.0）**。Buyer 与 Merchant 作为独立 A2A Agent，通过
[A2A](https://a2a-protocol.org/) 与 [UCP](https://ucp.dev/) 完成发现 → capability 协商 →
磋商 → 非绑定协议。磋商以**非约束性商业协议**终止：不创建订单、不支付、不锁库存。

**Kiwi 当前代码版本以 `package.json` 为准**（当前 0.12.28）：当前发布线包含 A2A 双栈、KNP/1.0 磋商、签名身份
与安全交接能力。A2A 1.0 线协议互操作以组合 conformance transcript 为准，不用历史审计
文档替代运行证据。

商家注册、一次连接确认和默认 5 个可配置商品名额（Lite/Plus/Pro/Max/Ultra = 5/20/50/100/500）的现行流程见 [商家接入与商品名额设计 v0.6](docs/merchant-onboarding-listing-capacity-v0.6.md)。
十种产品形态的版本来源、制品、平台审批状态和统一 release bundle 见[Portfolio 发布管理](docs/portfolio-release-management.md)与 [`portfolio-products.json`](portfolio-products.json)。

## 协议：KNP/1.0

- 公开稳定 namespace：`com.harrylabsj.kiwi.shopping.negotiation`
- spec：<https://kiwi.harrylabsj.com/a2a/extensions/negotiation/1.0>
- schema：<https://kiwi.harrylabsj.com/schemas/negotiation/1.0/schema.json>
- 完整规范：[`docs/protocol/kiwi-negotiation-protocol-1.0-rev1.4.md`](docs/protocol/kiwi-negotiation-protocol-1.0-rev1.4.md)
- 架构基线：[`docs/kiwi-a2a-architecture-baseline-rev1.3.md`](docs/kiwi-a2a-architecture-baseline-rev1.3.md)

KNP/1.0 九类核心对象（Inquiry / RFQ / Offer / CounterOffer / ConditionalOffer / Clarification /
AcceptNonbinding / Withdraw/Decline/Cancel / AcceptedNonbindingAgreement）已冻结为 JSON Schema，
与领域实现交叉一致性对齐（`contracts/negotiation/1.0/schema.json`）。

## 架构

```
Buyer Agent ──A2A wire──▶ Merchant Agent
   │                          │
   ├─ Agent Card / UCP Profile │
   ├─ capability intersection  │
   ├─ Negotiation Envelope     │   （KNP/1.0 对象，JCS 规范化 digest）
   ├─ Ledger（append-only）    │
   ├─ Idempotency / Recovery   │
   ├─ ConditionalOffer 求值    │
   └─ 非绑定协议                └─ 交易 handoff（agreement→checkout，operator 授权）
```

- **谈判领域**：Envelope + 九类对象、条件确定性求值、Ledger（hash 链）、幂等、跨进程恢复、remote/local 对账。
- **原生 A2A**：Agent Card、A2A client/server、Channel 抽象（direct / hosted）、Task 生命周期、消息签名。
- **UCP 互操作**：profile 模型/resolver、capability intersection、well-known 服务。
- **开放网络**：trust records、fan-out 隐私 + 多商家 RFQ、服务端限流。
- **交易 handoff**：agreement→checkout 桥、operator 门控授权、只读 order records。

## 边界与安全

- 磋商只形成**非约束性共识**（§41 #25/#26/#27）：不创建订单、不支付、不锁库存。
- Principal Memory 不进入远程上下文；Remote Content 不会直接成为 Principal Memory。
- Remote Agent 不能获得任意本地工具能力；所有写入经策略门 + 审批。
- 磋商期间不持久化模型 thinking；凭据按 scope 隔离，模型只见工具、永不见 token。

### 支付宝人工收款（试点）

- 商家在启用 HTTPS 和 A2A 签名认证的 Merchant Cloud 工作台，以直接管理员身份打开「支付宝收款」，预览并启用有权使用的支付宝账号或官方静态 PNG 收款码。默认关闭；不替换已有平台商品入口。
- 双方达成未绑定支付宝收款条款的协议后，买家询问付款方式或索取收款码时，Kiwi 优先查询商家当前启用的收款码。商家端核对原协议和同一签名买家后，返回有效期 15 分钟的收款码链接。停用或换码会使旧链接失效。WorkBuddy 商家只有在查看页的 GET 和表单 POST 都可不带分享码访问时才签发链接；否则返回 `unavailable`，请联系商家确认收款方式，不分享商家访问凭据。原生买家使用 `request_collection_qr`，WorkBuddy 采购专家使用 `kiwi_request_collection_qr`，独立购物技能应引导买家回原采购专家查询。独立 MCP 服务可用 `KIWI_MCP_COLLECTION_QR=1` 启用该工具。
- 已绑定支付宝收款条款的协议必须继续使用以下原生交接流程，不会改用商家当前的收款码。
- 当已签名买家发起的 CNY 还价进入人工审批，商家可在同一栏确认单价和含适用费用的最终应付总额。买家续用原磋商、接受新报价，再批准交接。
- 使用独立签名身份且商家已信任该签名公钥的本机 Kiwi 买家（macOS/Linux），可执行交接结果给出的 `/alipay <handoff_id> <negotiation_id>` 命令，打开一次性的私有收款指引。买家在支付宝中核对收款人和金额后自行付款；商家在支付宝核款。Kiwi 不代付、不创建订单，也不确认到账。
- 买家在接受报价前同时校验单价和含费应付总额。只设单价上限时，以单价上限乘数量作总额上限；没有单价上限也没有总预算时，以还价目标和还价目标乘数量兜底。两种预算都设时，含费总额须同时满足两者换算出的上限。签名审批续接不依赖私有显示；商家拒绝或审批过期时，同价续接不会重新排队。如需在审批结束前改价或更换商家，可在原生终端输入 `/abandon-quote <task_id>`，只放弃本机续接，不撤销商家侧的原审批。
- 停用或换绑会使旧入口失效，不会把已批准的交接转到新账号；已被买家保存的账号或静态码无法撤回。匿名买家不支持此入口；WorkBuddy / MCP 等通用买家即使已签名，也会在发送 `accept_nonbinding` 前拒绝此类报价。

## 快速开始

```bash
npm install
npm run build
npm test              # 绝大多数测试离线运行（node:sqlite + 本地临时 HTTP）
npm run verify        # lint + typecheck + build + test + package smoke
```

`npm test` 的前提（审查 P2，之前未说明）：

- 三方开放询价 E2E（`tests/three-party-open-inquiry.e2e.test.ts`）需要
  **kiwi-catalog 仓库检出**（默认 `../kiwi-catalog` 或 `KIWI_CATALOG_DIR`）、
  `uv` 与 Python 3.13；缺失时该用例会失败并给出结构化诊断，而不是静默跳过。
  只跑其余离线测试：`npx vitest run --exclude tests/three-party-open-inquiry.e2e.test.ts`。

CLI 概览：

```bash
kiwi                                     # 一个入口：`kiwi>` 自由对话 + 自动启动 A2A 节点
kiwi chat --profile <file>               # 指定 profile 的主对话 + Principal Memory
kiwi doctor --profile <file>             # 只读诊断
kiwi agent run --profile <file>          # 单 agent 前台磋商
kiwi agent serve --profile <merchant> --catalog <url> [--no-chat]
                                         # 无头 merchant A2A server（自动注册；缺省也开对话）
kiwi tui --profile <file>                # 操作者驾驶舱（supervised/manual/autopilot）
kiwi init/up/status/logs/down --dir <d>  # managed-local 产品栈生命周期
kiwi demo [a|b]                         # 启动真实 kiwi-catalog + 3 个本地 merchant 的确定性演示
```

`kiwi demo` 需要可运行的 `kiwi-catalog` checkout（默认查找 `../kiwi-catalog`，也可用
`KIWI_CATALOG_DIR` 指定）及其 Python 环境；演示只使用 loopback、临时 SQLite 和
非绑定 Handoff，不执行订单、支付或库存写入。

`kiwi`（裸）进入后：

- **自由聊天**：deepseek 等真实模型（`KIWI_MODEL*` 可配置）
- **自动 A2A 节点**：按角色监听（merchant:9000 / buyer:9001，占用自动换；`KIWI_A2A_PORT` 覆盖），`--no-a2a` 关闭
- **merchant 角色自动注册**进 kiwi-catalog（buyer 据此发现）
- 命令：`/profile <buyer|merchant|file>` 切换角色（A2A 节点同步重建）、`/a2a` 看节点状态、`/discover` 列出 catalog agents、`/negotiate <id>` 与某个 agent 磋商、`/register` 手动注册、`/quit` 退出

双实例相互发现：

```bash
# 终端 A（merchant）
kiwi
kiwi> /profile merchant.deepseek     # → [a2a] merchant@9000 registered cagt_...

# 终端 B（buyer）
kiwi
kiwi> /profile buyer.deepseek        # → [a2a] buyer@9001
kiwi> /discover                      # 看到 merchant
kiwi> /negotiate cagt_...            # 磋商 → agreement（无副作用）
```

> 注册域名默认 `merchant-<agent_id>.local`，可用 `KIWI_CATALOG_DOMAIN` 覆盖；catalog 地址默认 `http://127.0.0.1:8600`（`KIWI_CATALOG_URL` 覆盖）。
>
> **公网 merchant**：A2A 节点默认监听回环并广告回环地址（仅本机可达）。要让
> 外部 buyer 经 DNS + 反向代理（Caddy/Nginx）发现并直连，用
> `KIWI_A2A_PUBLIC_URL=https://<domain>`（如 `https://merchant.example.com`）覆盖——
> 节点仍绑定 `127.0.0.1:<port>`，但 Agent Card / UCP / catalog 注册都广告该
> 公网 HTTPS 地址，注册域名缺省取 `<domain>`（`KIWI_CATALOG_DOMAIN` 仍优先）。
>
> **⚠️ 公网形态的认证前置条件**：广告地址非 loopback 时，节点
> **启动即失败**，除非显式配置入站认证验证器（`startA2aNode({authVerifier})`
> 或 `A2AServer` 的等价接线）。原因：缺省 `LoopbackOnlyAuthVerifier` 只信任
> socket 来源——反向代理从 `127.0.0.1` 连接节点，外部请求在应用层看起来就是
> loopback 并被认证通过，"仅本机可访问"的安全边界在公网形态下失效。
>
> 公网部署必须二选一：
> 1. **HTTP Message Signature 验证器**（推荐）：`HttpMessageSignatureVerifier`
>    校验 RFC 9421 签名 + content-digest（带 body 的请求强制绑定请求体），
>    对端须持有本节点信任的签名密钥；
> 2. **明确、可审计的代理认证契约**：如反代层完成 TLS 客户端证书或等价强认证，
>    并把验证结果以节点可审计的方式透传——不得只信任 `remoteAddress`。
>
> 本地形态（不设 `KIWI_A2A_PUBLIC_URL`）不受影响，维持 loopback 默认值。
>
> `KIWI_A2A_AUTH` env 提供三种内置模式：`loopback`（**仅限本地开发 /
> 代理即边界**——节点只校验 socket 来源，经反代转发的公网流量在应用层
> 全部是 loopback 被放行，等价无应用层认证；公网广告地址 + loopback
> 启动时会输出醒目 stderr 警告）、`none`（显式可信网络/测试）、
> `bearer:<token>`（校验 `Authorization: Bearer <token>`，**公网节点
> 推荐**）。

### 真实商品闭环（shopping-cli 开放商品层）

merchant 的 A2A 报价**读真实商品源**（缺省 shopping-cli 的 `/products/{sku}` 公开端点），
shopping-cli 自身可接本地 ERP / 商品表：

```bash
# merchant 指向真实 shopping-cli（缺省用 profile.commerce.base_url）
KIWI_COMMERCE_URL=http://127.0.0.1:63161 kiwi agent serve --profile merchant.deepseek.yaml --port 9000
```

`/negotiate` 报告即显示数据库真实价（如 `商家首次报价：99.00 元/件`）；商品源不可用时
回退演示价并在回复中注明（`商品源不可用（<sku>），使用演示价`）。

裸 `kiwi` 的默认底层大模型**可配置**（不 hardcode，从环境变量读）：

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `KIWI_MODEL_PROVIDER` | `deepseek` | 模型 provider（pi-ai 目录） |
| `KIWI_MODEL` | `deepseek-v4-flash` | 模型 id |
| `KIWI_MODEL_API_KEY_ENV` | `DEEPSEEK_API_KEY` | 持有 API key 的环境变量名 |
| `KIWI_MODEL_BASE_URL` | 缺省 | 可选 OpenAI 兼容端点覆盖 |

对话内可用 `/profile <file.yaml>` 切换为任意 buyer/merchant profile（换模型/角色/记忆）。

本地双 agent 实测（两个独立进程，经 kiwi-catalog 发现 + A2A 自由对话）：

```bash
node scripts/a2a-agent.mjs --role merchant --port 9000   # 独立 merchant A2A server
node scripts/a2a-agent.mjs --role buyer                   # 交互式 buyer（缺省角色）
# buyer 命令：inquiry | rfq | counter | accept | clarify | withdraw | decline | quit
```

> `model.provider: fake` 使用内置确定性模型，无需任何凭据即可本地冒烟 / CI。

### 买家商品问答与本机分类模型

商家运行时设置 `KIWI_BUYER_PRODUCT_QA=1` 后，买家可在首轮询问或磋商澄清中获得带发布版本证据的商品答案。只读取当前商家、当前 SKU 的已发布白名单字段，不用演示数据填补缺项。

如需辅助理解规则未识别的问法，可另设 `KIWI_BUYER_PRODUCT_QA_LOCAL_MODEL_PORT=<端口号>`。Kiwi 只请求 `http://127.0.0.1:<端口号>/v1/chat/completions`，模型 ID 固定为 `deepseek-flash`；独立商家节点和云运行时共用此配置。不设端口即仅用规则，不继承 `KIWI_MODEL_*` 或模型 API 密钥。仅连接自己控制且不会向外部转发或记录真实买家文本的本机服务；输入筛选不等于完整脱敏。Kiwi 不启动这个服务，也不替商家配置第三方模型。

本机服务以 HTTP 200 返回 OpenAI 兼容 JSON：`model` 为 `deepseek-flash`，仅含一个 `choice`，`finish_reason` 为 `stop`，其 `message.content` 是形如 `{"rows":[{"index":0,"topics":["capacity"]}]}` 的 JSON 字符串。模型只分类，不能提供事实、选择 SKU 或发起操作。每轮最多一次调用、等待上限 2.5 秒；服务不可用、超时或返回无效数据时，问答继续按规则处理。删除端口配置并重启即可回到纯规则模式。

### Merchant Experience（0.8 升级能力）

Merchant profile 可选择开启基于 `commerce-agents` 设计借鉴的运营能力层：经营摘要、A2A
磋商摘要、待审批操作、只读 grounding、外部数据 fencing、host presentation event 和
Merchant HTTP/SSE adapter。
该能力层不改变 KNP/A2A wire，也不绕过现有 `WriteApprovalCandidate`、HardPolicy 和
审批流程。

这里的 HardPolicy 是 profile 私有阈值、`clampHintsToHardPolicy()` 与写入/磋商 gates
的组合设计概念，不是独立导出的类型。

```yaml
merchant_experience:
  enabled: true
  intelligence: true
  grounding: true
  presentation: true
  skills: true
  prompt_cache_retention: short
```

`enabled` 缺省为关闭，以保持旧 profile 的工具面兼容；安全 fencing 是全局行为，会改变
外部工具结果的模型可见包装，但不改变工具名称、参数和写入语义。`skills: true` 时会从发布包中的
`skills/merchant/` 加载版本化 `SKILL.md`，并挂载 `load_skill`；Skill 只提供流程原则，
不能改变权限或审批规则。Host 若要接收结构化展示和 grounding 事件，可通过
`buildChatKernel(profile, dataDir, catalog, eventSink)` 注入 `AgentEventSink`；没有 sink
时不会挂载 presentation 工具，也不会产生 `text_delta`/`ui_partial` 流事件，但只读 Merchant
能力和现有 TUI 行为不受影响。使用 `eventSink` 时，`text_delta`、工具生命周期、
`ui_partial` 和审批 `candidate_update` 均来自 AgentHarness 正式事件接口。外部 Host
可使用 createMerchantHttpServer() 接入独立 session、SSE 事件流和 candidate 审批。新
能力的实现边界和工具清单见 [`docs/merchant-experience.md`](docs/merchant-experience.md)。

### 恢复被拒收的商家交易回据

在商家实例上，用该实例启动时的 `--data-dir` 检查本地队列：

```bash
kiwi merchant receipt-outbox status --data-dir "$MERCHANT_DATA_DIR"
kiwi merchant receipt-outbox retry '<event-id>' --data-dir "$MERCHANT_DATA_DIR"
```

`status` 分开显示待投递和阻塞计数，以及最多 100 个阻塞事件 ID；不输出回据正文或拒收错误。先从实例日志确认并修复拒收原因（例如升级到兼容的回据契约），再选中单条 ID 重入队。`retry` 成功只表示回据恢复待投递，由运行中的实例按原签名和幂等规则投递；不表示目录已收录，也不会重新创建订单。如果再次被拒收，该回据会重新进入阻塞状态。

## DeepSeek Harness 插件

Kiwi 买家能力可以以 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）插件形式挂载：
`kiwi-buyer-mcp` 作为 MCP 插件 + `kiwi-buyer` 技能，让 dsh 会话直接搜索商品、发起询价磋商并生成非绑定协议。

```bash
dsh plugin --profile web add @harrylabsj/kiwi-dsh-plugin
```

插件说明与配置见 [`integrations/plugins/kiwi-dsh-plugin/README.md`](integrations/plugins/kiwi-dsh-plugin/README.md)。

## 测试与质量

```bash
npm run lint            # eslint --max-warnings=0
npm run typecheck       # tsc --noEmit（strict）
npm run test            # vitest（全离线）
npm run verify          # 全部 + 生产包冒烟
```

覆盖：协议对象/schema 与领域交叉一致性、原生 A2A client/server、UCP 发现与 intersection、
谈判域（幂等/恢复/条件求值）、interop 端到端（双边 / 跨 channel / fan-out / 恢复 / **网络分区** /
未信任内容 / 签名身份）、operator 授权、Principal Memory、安全边界。

## 文档

- [`docs/kiwi-a2a-architecture-baseline-rev1.3.md`](docs/kiwi-a2a-architecture-baseline-rev1.3.md) — 架构基线（§41 完成定义）
- [`docs/merchant-experience.md`](docs/merchant-experience.md) — Merchant Experience、Skills、Grounding、Fencing 与 Host Event
- [`docs/protocol/kiwi-negotiation-protocol-1.0-rev1.4.md`](docs/protocol/kiwi-negotiation-protocol-1.0-rev1.4.md) — KNP/1.0 规范
- [`docs/protocol/knp-spec-convergence-2026-08-13.md`](docs/protocol/knp-spec-convergence-2026-08-13.md) — KNP/1.0 实施收敛说明
- [`docs/reviews/a2a-sdk-conformance-transcript.jsonl`](docs/reviews/a2a-sdk-conformance-transcript.jsonl) — A2A SDK 往返实证记录
- [`skills/kiwi-buyer/SKILL.md`](skills/kiwi-buyer/SKILL.md) — Hermes Buyer 公共 skill
- [`integrations/hosts/aily/README.md`](integrations/hosts/aily/README.md) — 飞书 Aily「Kiwi 采购寻源」只读 MCP 与试点指南
- [`integrations/hosts/workbuddy/kiwi-sourcing/README.md`](integrations/hosts/workbuddy/kiwi-sourcing/README.md) — WorkBuddy「Kiwi 采购询价」连接器、校验与提审说明
- [`CHANGELOG.md`](CHANGELOG.md) — 版本历史

## 反馈与支持

请先确认你使用的 Kiwi、`shopping-cli`、`kiwi-catalog` 版本，再选择最接近的入口：

- [报告 Bug](https://github.com/harrylabsj/kiwi/issues/new?template=bug_report.yml) — 请附最小复现、版本和环境。
- [集成 / 采用反馈](https://github.com/harrylabsj/kiwi/issues/new?template=integration_feedback.yml) — 记录安装、Agent Card、发现、RFQ、报价或 handoff 哪一步遇到问题。
- [使用咨询](https://github.com/harrylabsj/kiwi/issues/new?template=usage_question.yml) — 不确定怎么配置或调用时使用。
- [功能建议](https://github.com/harrylabsj/kiwi/issues/new?template=feature_request.yml) — 说明要解决的用户或协议问题，不要只提交实现方案。

提交公开 Issue 前，请移除 token、密钥、Authorization header、私有域名或 IP、文件路径、客户资料和生产端点。
`kiwi doctor` 是只读诊断工具；如附上输出，请先人工检查并脱敏。安全漏洞不要发公开 Issue，按
[`SECURITY.md`](SECURITY.md) 的私密渠道报告。

## 许可

[Apache License 2.0](LICENSE)（协议 spec/schema 公开托管于 `harrylabsj/kiwi-spec`，同样 Apache-2.0）。
