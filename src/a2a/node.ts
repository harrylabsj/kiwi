/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * A2A 节点生命周期（裸 `kiwi` 自动启动用）：
 *
 * 一个进程既是对话 agent（chat kernel）又是 A2A 节点（可被发现/磋商）。
 *   - merchant 角色：A2AServer + 生产 KNP merchant handler，启动时自动注册进
 *     kiwi-catalog（buyer 据此发现）；
 *   - buyer 角色：A2AServer + 默认 handler（可被发现，不注册——本流程由 buyer 发起）。
 *
 * 端口按角色：merchant→9000、buyer→9001（KIWI_A2A_PORT 覆盖）；占用则
 * pickFreePort 自动换。
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  fstatSync,
  lstatSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createMonotonicClock } from "./clock.js";
import { closeHttpServer, createCleanup, createSyncCleanup } from "../lifecycle/close.js";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentProfile, MerchantPolicy } from "../config/profile.js";
import type { AuthVerifier, ServiceAvailability } from "./server/types.js";
import {
  A2AServer,
  LoopbackOnlyAuthVerifier,
  NoneAuthVerifier,
  StaticBearerAuthVerifier,
  type ThrottleOptions,
} from "./server/index.js";
import { HttpMessageSignatureVerifier, InMemoryNonceStore } from "../trust/identity/index.js";
import type { NonceStore } from "../trust/identity/nonce.js";
import { OpenInquiryVerifier } from "./open-inquiry-verifier.js";
import { isOpenInquiryIdentity } from "./open-inquiry-identity.js";
import { isQuoteHistoryRecall, quoteHistoryNote } from "../merchant-core/customer-memory/quote-history.js";
import { createQuoteHistoryAccess, resolveCustomerIdentityWriter } from "./server/customer-identity-gateway.js";
import { MerchantReceiptSubmitter, ReceiptOutbox } from "../commerce/receipt/receipts.js";
import { ReceiptDispatcher } from "../commerce/receipt/dispatcher.js";
import { InquiryNonceStore } from "./inquiry-nonce-store.js";
import { AdmissionPolicyVerifier, parseA2aAdmissionPolicy, type A2aAdmissionPolicy } from "./admission.js";
import { resolveA2aThrottle } from "./throttle-config.js";
export { resolveA2aThrottle };
import {
  A2A_SIGNING_KEY_FILE,
  loadA2aTrustedKeys,
  loadA2aSigningIdentityFromFile,
  loadOrCreateA2aSigningIdentity,
  resolveA2aSignatureResolver,
  toJwsSigningIdentity,
  type A2aSigningIdentity,
} from "./signing-key.js";
import { defaultHandler } from "./server/handler.js";
import { fileProcurementProvider } from "./server/merchant-procurement.js";
import { createMerchantHandler } from "./server/merchant-handler.js";
import { NegotiationApprovalStore } from "./server/negotiation-approvals.js";
import { createDeepSeekNegotiationAdvisor } from "./server/negotiation-advisor.js";
import { createDeepSeekInquiryInterpreter } from "./server/inquiry-interpreter.js";
import { createBuyerQaLocalModel } from "./server/buyer-product-qa-model.js";
import { buildModel, realStreamFn } from "../runtime/model.js";
import { createPiReceptionRuntime } from "./reception/agent-runtime.js";
import { SqliteReceptionSkillCatalog } from "../merchant-core/learning/reception-skill-catalog.js";
import { SqliteCustomerMemoryProvider } from "../merchant-core/customer-memory/reception-provider.js";
import { loadReceptionConfig } from "./reception/config.js";
import { ReceptionConversationStore } from "./reception/conversation-store.js";
import { runReceptionRetention } from "./reception/retention.js";
import { createMerchantReceptionEngine } from "./reception/engine.js";
import { StreamGate, streamKey } from "../merchant-core/customer-delivery/stream-gate.js";
import { ShoppingCliCommerceDataSource } from "../commerce/shopping-cli-source.js";
import { BuyerFollowups } from "../merchant-core/support/buyer-followups.js";
import { ReceptionBudget } from "./reception/budget.js";
import { ReceptionReplyOutbox } from "./reception/reply-outbox.js";
import { createReceptionResponder } from "./reception/responder.js";
import { LedgerStore } from "../negotiation/ledger/index.js";
import { IdempotencyStore } from "../negotiation/idempotency/index.js";
import { openMerchantStatsStore } from "../merchant/stats-store.js";
import { SqliteDailyBudgetStore } from "../merchant/ai-runtime/sqlite-budget-store.js";
import { createServer } from "node:http";
import { pickFreePort } from "../supervisor/stack-config.js";
import {
  registerCatalogAgent,
  sendCatalogAgentHeartbeat,
} from "../discovery/catalog-source/register.js";
import { HttpMerchantClient } from "../agent/merchant/merchant-client.js";
import { ProfileCredentialBroker } from "../agent/merchant/credential-broker.js";
import {
  buildMarketplaceProductLink,
  normalizeMarketplaceTradePlatform,
} from "../handoff/marketplace-product-link.js";
import type { MerchantHandlerOptions, MerchantProductSource } from "./server/merchant-handler.js";
import { createEnrollmentChallengeResponder, readEnrollmentStore } from "../cloud/binding/enrollment-challenge.js";
import { startEnrollmentHeartbeat, type EnrollmentHeartbeat } from "../cloud/binding/enrollment-heartbeat.js";
import { publicKeyThumbprint } from "../trust/binding/thumbprint.js";
import { proveMerchantCredentialConsumer } from "../merchant-runtime/credential-consumer-proof.js";

export interface A2aNodeOptions {
  profile: AgentProfile;
  /** agent catalog base URL（merchant 自动注册用）。 */
  catalog?: string;
  /** 首选端口（缺省按角色：merchant 9000 / buyer 9001）。占用则自动换。 */
  preferredPort?: number;
  /** 持久状态目录（审查 BUG-03）：提供时 Ledger/幂等/owner 锁落该目录，
   *   stop() 不删除——重启后幂等、终态、已发 conditional offer 可恢复；
   *   缺省回退临时目录（demo/测试形态，stop 时删除）。 */
  dataDir?: string;
  /** KIWI_CATALOG_OWNER_TOKEN_SECRET（merchant 注册绑定 owner 语义，legacy HMAC 派生）。 */
  ownerTokenSecret?: string;
  /** 商家自己的随机 owner token（v12+ 双路径；平台 secret 不落商家服务器）。 */
  ownerToken?: string;
  /**
   * merchant 必须成功注册进 catalog 才启动（fail-closed）。审查 K-M11：此前
   * 注册失败被空 catch 静默吞掉，merchant 静默不在 catalog 且无任何日志。
   * 缺省读 `KIWI_REQUIRE_CATALOG_REGISTRATION=1`；两者都不设则记录日志后继续
   * （buyer 仍可经 direct URL 磋商）。
   */
  requireCatalogRegistration?: boolean;
  /**
   * 对外广告的 base URL（如 `https://veyquo.com`）——节点**仍监听
   * 127.0.0.1**（Caddy 等反向代理把公网流量转到回环），但 Agent Card /
   * UCP / catalog 注册都广告该公网地址。缺省 `KIWI_A2A_PUBLIC_URL` 环境
   * 变量；两者都不设则广告回环地址（本地形态）。
   */
  publicBaseUrl?: string;
  /** 入站认证验证器（审查 BUG-02）：广告地址非 loopback 时**必须**提供——
   *  缺省 LoopbackOnlyAuthVerifier 只信 socket 来源，反代从 127.0.0.1
   *  连接时外部请求在应用层就是 loopback 并被认证通过。未配置则启动失败。 */
  authVerifier?: AuthVerifier;
  /** 商家定价策略（BUG-07）：缺省用 profile.merchant_policy（启动时静态值）；
   *  传 provider 则每次报价取运行中生效策略（策略热更新跨进程立即生效）。 */
  merchantPolicy?: MerchantPolicy | (() => MerchantPolicy | undefined);
  usePolicyQuoteTtl?: boolean;
  enforceAutoQuote?: boolean;
  buyerFollowupsEnabled?:boolean|"quotes";
  buyerProductQaEnabled?:boolean;
  promotionPrice?: MerchantHandlerOptions["promotionPrice"];
}

export interface A2aNodeHandle {
  role: "buyer" | "merchant";
  /** 实际监听的回环 base URL（本机控制/测试用）。 */
  url: string;
  /** 对外广告的 base URL（publicBaseUrl 覆盖时是公网 HTTPS，否则同 url）。 */
  advertisedUrl: string;
  /** Agent Card well-known URL（对外广告地址）。 */
  agentCardUrl: string;
  /** 注册进 catalog 的 catalog_agent_id（merchant 角色且有 catalog 时）。 */
  catalogAgentId?: string;
  /** 节点签名身份（Issue 16 B / KIWI_A2A_AUTH=signature 时存在）。 */
  signingIdentity?: A2aSigningIdentity;
  stop(): Promise<void>;
}

function writeRegistrationStatus(
  dataDir: string | undefined,
  status: { ok: boolean; catalog_agent_id?: string; error?: string },
): void {
  if (dataDir === undefined) return;
  try {
    writeFileSync(
      path.join(dataDir, "registration.json"),
      `${JSON.stringify({ ...status, checked_at: new Date().toISOString() }, null, 2)}\n`,
      { mode: 0o600 },
    );
  } catch {
    // 状态落盘失败不改变 A2A 服务结果；健康检查会通过缺失/旧状态告警。
  }
}

/** 现实单调时钟（审查 BUG-01）：墙钟 + 同进程严格单调；生产不得用固定
 * 日期基准（第三方会收到历史时间戳/已过期报价，重启还会回退历史）。 */
const monotonicNow = createMonotonicClock;

/** 优先监听 preferredPort；被占用则换空闲端口。 */
async function listenPort(preferred: number): Promise<{ port: number; url: string }> {
  // 尝试 preferred：失败（EADDRINUSE）则 pickFreePort。
  const { createServer } = await import("node:net");
  const tryListen = (port: number): Promise<boolean> =>
    new Promise((resolve) => {
      const s = createServer();
      s.once("error", () => resolve(false));
      s.listen(port, "127.0.0.1", () => {
        s.close();
        resolve(true);
      });
    });
  // preferred <= 0（含显式 0 / NaN）不尝试：tryListen(0) 会返回"成功"并把
  // port=0 带进 url（http://127.0.0.1:0），随后 server.listen(0) 换随机端口
  // 但 holder.baseUrl 仍是无效端口 0——节点 URL 全部指向空。直接 pickFreePort。
  const port = preferred > 0 && (await tryListen(preferred)) ? preferred : await pickFreePort();
  return { port, url: `http://127.0.0.1:${port}` };
}

/**
 * 构建真实商品源：读 shopping-cli（开放商品层）的价目。URL 来自
 * `KIWI_COMMERCE_URL` 覆盖或 profile.commerce.base_url；/products/{sku} 是
 * 公开只读端点（无需 token），shopping-cli 自身可接 ERP/本地商品表。
 */
/**
 * 商品成交入口：商家填的 `handoff_destination` 优先；否则用「平台 + 平台商品ID」
 * 按平台固定路由生成（京东/淘宝/天猫，见 src/handoff/marketplace-product-link.ts）。
 * 两者都没有就是不提供成交入口（KTH 交接时会如实说没有）。
 */
/** 从三平台商品页 URL 提取 (platform, product_id)；宽松解析用于一致性核对。 */
function marketplaceUrlIdentity(
  raw: string,
): { platform: "jd" | "taobao" | "tmall"; product_id: string } | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "item.jd.com") {
    let id = url.pathname.replace(/^\/+/, "");
    if (id.endsWith(".html")) id = id.slice(0, -".html".length);
    return /^[1-9][0-9]*$/.test(id) ? { platform: "jd", product_id: id } : undefined;
  }
  if (host === "item.taobao.com" || host === "detail.tmall.com") {
    const id = url.searchParams.get("id") ?? "";
    return /^[1-9][0-9]*$/.test(id)
      ? { platform: host === "item.taobao.com" ? "taobao" : "tmall", product_id: id }
      : undefined;
  }
  return undefined;
}

export function resolveHandoffDestination(product: {
  handoff_destination?: string;
  trade_platform?: string;
  platform_product_id?: string;
}): string | undefined {
  const explicit = (product.handoff_destination ?? "").trim();
  if (explicit !== "") {
    // D：显式链接与「平台+商品ID」必须指向同一商品。冲突时以结构化字段为准
    // （库里不存任意 URL 的那一侧才是可核验事实），并显式告警，绝不把
    // 买家导向另一件商品。
    if (product.trade_platform !== undefined && product.platform_product_id !== undefined) {
      try {
        const declared = normalizeMarketplaceTradePlatform(product.trade_platform);
        const identity = marketplaceUrlIdentity(explicit);
        if (
          identity !== undefined &&
          (identity.platform !== declared || identity.product_id !== product.platform_product_id)
        ) {
          process.stderr.write(
            `⚠️ [kiwi] handoff_destination 与交易平台/商品ID不一致（${declared}:${product.platform_product_id}）；已按结构化字段生成链接\n`,
          );
          return buildMarketplaceProductLink(declared, product.platform_product_id);
        }
      } catch {
        // 平台字段非法：保留显式链接的旧行为，由下游格式校验处理。
      }
    }
    return explicit;
  }
  if (product.trade_platform === undefined || product.platform_product_id === undefined) return undefined;
  try {
    return buildMarketplaceProductLink(
      normalizeMarketplaceTradePlatform(product.trade_platform),
      product.platform_product_id,
    );
  } catch {
    // 平台/ID 非法时不要编造链接：按没有成交入口处理。
    return undefined;
  }
}

function buildProductSource(profile: AgentProfile): MerchantProductSource {
  const commerceUrl = process.env.KIWI_COMMERCE_URL ?? profile.commerce.base_url;
  const broker = new ProfileCredentialBroker(profile);
  // 审查 X-M1：handoff_destination 与精确 stock 是商家私有字段，公开端点匿名
  // 一律剥除——未配置 catalog 凭据时真实报价路径只能拿到 availability_hint，
  // KTH 成交入口静默不可用。显式告警（而非无信号降级），文档见 README。
  if (!broker.has("catalog")) {
    process.stderr.write(
      `⚠️ [kiwi] merchant 未配置 catalog 凭据（commerce.credentials.catalog.token_env）：` +
        `商品源将匿名读取，handoff_destination（KTH 成交入口）与精确库存不可用，` +
        `仅得到 availability_hint。要完整 handoff 能力请配置 catalog token。\n`,
    );
  }
  const client = new HttpMerchantClient(commerceUrl, broker);
  const publicSource = process.env.KIWI_BUYER_PRODUCT_QA === "1"
    ? new ShoppingCliCommerceDataSource({ baseUrl: commerceUrl, publicMerchantId: profile.owner_id, timeoutMs: 1_200 }) : undefined;
  return {
    ...(publicSource === undefined ? {} : { getPublicProductFacts: publicSource.getPublicProductFacts.bind(publicSource) }),
    // M2：按买家文字做本店商品候选搜索。只做本地标题/SKU 匹配，不引入
    // 向量检索或跨商家搜索；候选仍要经 getProduct 重新取事实后才能报价。
    searchProducts: async (query) => {
      const products = await client.listProducts(profile.owner_id);
      const normalized = query.trim().toLowerCase();
      if (normalized === "") return [];
      const tokens = normalized
        .split(/[\s,，。;；、]+/)
        .map((token) => token.trim())
        .filter((token) => token.length >= 2);
      return products
        .filter((product) => product.paused !== true)
        .filter((product) => {
          const title = product.title.toLowerCase();
          const sku = product.sku.toLowerCase();
          return (
            title.includes(normalized) ||
            sku.includes(normalized) ||
            tokens.some((token) => title.includes(token) || sku.includes(token))
          );
        })
        .slice(0, 5)
        .map((product) => ({
          sku: product.sku,
          ...(product.title !== undefined ? { title: product.title } : {}),
          price: product.price,
          currency: product.currency,
          ...(product.stock !== undefined ? { stock: product.stock } : {}),
          ...(product.unit !== undefined ? { unit: product.unit } : {}),
        }));
    },
    getProduct: async (sku) => {
      const product = await client.getProduct(sku);
      return {
        sku: product.sku,
        price: product.price,
        // shopping-cli 的 products 没有单位列；商家可以用 profile 的
        // commerce.default_unit 声明默认售卖单位，否则报价 handler 会按
        // fail-closed 拒绝所有询价（严格单位比较，不做同义词映射）。
        unit: product.unit ?? profile.commerce.default_unit,
        ...(product.stock !== undefined ? { stock: product.stock } : {}),
        ...(product.title !== undefined ? { title: product.title } : {}),
        ...(product.valid_until !== undefined ? { valid_until: product.valid_until } : {}),
        ...(product.source_evidence !== undefined ? { source_evidence: product.source_evidence } : {}),
        currency: product.currency,
        // 成交入口两种写法：商家直接给 URL（handoff_destination），或给
        // 「平台 + 平台商品ID」由我们按平台固定路由生成（库里不存任意 URL）。
        ...(resolveHandoffDestination(product) !== undefined
          ? { handoff_destination: resolveHandoffDestination(product) }
          : {}),
      };
    },
  };
}

/**
 * 解析对外广告的 base URL：显式 `publicBaseUrl`/`KIWI_A2A_PUBLIC_URL` 优先，
 * 缺省回退本机回环（自动回环 URL 允许 http）。
 *
 * 审查 P1-08：显式广告地址只接受 **HTTPS origin**——拒绝远程（非回环）
 * http、userinfo、path、query、fragment（`https://<host>` 唯一合法形态）。
 * 广告地址是 Agent Card / UCP / catalog 注册的对外身份，携带路径或凭据会
 * 污染 well-known URL 构造与域控制验证。fail-closed：错误公网配置在启动即
 * 失败，不带着错误身份对外服务。
 */
function resolveAdvertisedBase(publicBaseUrl: string | undefined, loopbackUrl: string): string {
  const raw = (publicBaseUrl ?? process.env.KIWI_A2A_PUBLIC_URL ?? "").trim();
  if (raw === "") return loopbackUrl;
  const normalized = raw.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`KIWI_A2A_PUBLIC_URL 不是合法 URL: ${raw!}（应为 https://<host> 形式）`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`KIWI_A2A_PUBLIC_URL 必须是 https URL（公网广告不接受 http）: ${raw}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`KIWI_A2A_PUBLIC_URL 不得内嵌凭据（userinfo）: ${raw}`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`KIWI_A2A_PUBLIC_URL 不得包含 query/fragment（应为 https://<host>）: ${raw}`);
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error(`KIWI_A2A_PUBLIC_URL 不得包含路径（应为 https://<host> 形式）: ${raw}`);
  }
  return normalized;
}

/** 广告地址是否 loopback（本地形态）。 */
function isLoopbackAdvertised(value: string): boolean {
  try {
    const hostname = new URL(value).hostname;
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
  } catch {
    return false;
  }
}

/** 从 KIWI_A2A_AUTH env 构造 authVerifier（公网广告形态的认证边界，审查 BUG-02）。
 *
 * - ``loopback`` → LoopbackOnlyAuthVerifier：只信 loopback socket 来源（Caddy
 *   反代从 127.0.0.1 连接时的应用层信任边界，可审计的代理认证契约）；
 * - ``none`` → NoneAuthVerifier：总是放行（显式可信网络/测试）；
 * - ``bearer:<token>`` → StaticBearerAuthVerifier：校验 Authorization Bearer。
 * 未配置 → undefined（公网广告形态下守卫拒绝启动，fail-closed）。
 */
interface AuthFromEnvContext {
  /** 签名模式节点密钥目录（dataDir 或临时）。 */
  signingKeyDir: string;
  /** 签名模式 keyid（公网用 advertised origin，否则 role:agent_id）。 */
  signingKeyId: string;
  role: AgentProfile["role"];
  advertisedBase: string;
  /** 持久 nonce 存储（dataDir 形态由 core 注入）。 */
  signatureNonceStore?: NonceStore;
}

/**
 * 从 KIWI_A2A_AUTH 构造入站验证器（公网广告形态的认证边界，审查 BUG-02）。
 * 模式：
 * - ``loopback`` → LoopbackOnlyAuthVerifier；
 * - ``none`` → NoneAuthVerifier（显式可信网络/测试）；
 * - ``bearer:<token>`` → StaticBearerAuthVerifier；
 * - ``signature`` → HTTP Message Signature（RFC 9421，Issue 16 B）：
 *   节点自持 Ed25519 密钥对，验签方按 keyid→公钥 resolver；**匿名请求按 T0
 *   放行**（无预共享密钥的开放互操作：任何 kiwi buyer 可与任何 kiwi merchant
 *   沟通；签名请求获更高信任）。
 */
/**
 * 构造入站认证验证器（审查 BUG-02 的显式形态）：自托管由 KIWI_A2A_AUTH 解析
 * 后调用，云端入口直接按配置调用——两条路径共用同一实现，不建第二份。
 *
 * 模式：
 * - ``loopback`` → LoopbackOnlyAuthVerifier（只信 socket 来源，仅自托管/反代边界）；
 * - ``none`` → NoneAuthVerifier（显式可信网络/测试；云端配置层已拒绝）；
 * - ``bearer`` → StaticBearerAuthVerifier（预共享令牌）；
 * - ``signature`` → HTTP Message Signature（RFC 9421）：节点自持 Ed25519 密钥对，
 *   验签方按 keyid→公钥 resolver；匿名请求按 T0 放行（开放互操作），签名请求
 *   获更高信任。
 */
export function createA2aAuthVerifier(options: A2aAuthVerifierOptions): AuthVerifier {
  if (options.openInquiryNonceStore !== undefined && options.mode !== "signature")
    throw new Error("open inquiry sessions require signature mode");
  if (options.mode === "loopback") return new LoopbackOnlyAuthVerifier();
  if (options.mode === "none") return new NoneAuthVerifier();
  if (options.mode === "bearer") {
    const token = options.bearerToken ?? "";
    if (token === "") throw new Error("bearer 模式需要非空令牌");
    return new StaticBearerAuthVerifier(token);
  }
  const identity = loadOrCreateA2aSigningIdentity(options.signingKeyDir, options.signingKeyId);
  // Issue 16 B：trusted-keys 注册表（<dataDir>/a2a-trusted-keys.json）——
  // 运营者把可信对端（buyer）的公钥放进来，其签名请求即被验签并提升身份。
  let trustedKeys: ReturnType<typeof loadA2aTrustedKeys> = [];
  const trustedFile = path.join(options.signingKeyDir, "a2a-trusted-keys.json");
  if (existsSync(trustedFile)) {
    trustedKeys = loadA2aTrustedKeys(trustedFile);
  }
  const advertised = new URL(options.advertisedBase);
  // 持久 nonce 存储由 core 按 dataDir 构造并负责关闭；没有注入时回退内存
  //（临时/测试形态，重放保护仍在进程生命周期内生效）。
  const signatureNonceStore: NonceStore = options.signatureNonceStore ?? new InMemoryNonceStore();
  const verifier = new HttpMessageSignatureVerifier({
    resolver: resolveA2aSignatureResolver(identity, trustedKeys),
    scheme: advertised.protocol === "https:" ? "https" : "http",
    expectedAuthority: advertised.hostname,
    ...(options.authoritySource !== undefined ? { authoritySource: options.authoritySource } : {}),
    // 设计意图：匿名 T0 放行，签名请求更高信任——不阻塞任何 kiwi buyer。
    anonymousTrustLevel: "T0",
    anonymousIdentity: "anonymous",
    // 审查 P2：匿名调用者按来源地址派生身份，避免所有匿名买家共享一个
    // 幂等键/磋商绑定/审批消费主体。盐取节点签名公钥：同实例稳定、跨实例
    // 不可关联；XFF 仅在显式信任反代时采信（最右合法地址，见 verifier）。
    deriveAnonymousIdentity: true,
    anonymousIdentitySalt: identity.publicKeyPem,
    trustForwardedFor:
      options.trustForwardedFor ??
      (process.env.KIWI_A2A_TRUST_FORWARDED_FOR ?? "").trim() === "1",
    // 审查 M2/P3：签名请求的 nonce 必须持久化——纯内存存储在进程重启后
    // 清空，捕获的签名请求可在有效窗口内重放。持久 dataDir 存在时用 SQLite
    // 存储；临时/测试形态回退内存（目录随进程销毁）。
    nonceStore: signatureNonceStore,
  });
  const withOpenInquiry = options.openInquiryNonceStore === undefined ? verifier :
    new OpenInquiryVerifier(verifier, new URL(options.advertisedBase).origin, options.openInquiryNonceStore,
      options.openInquiryEnabled);
  return options.admission === undefined || options.admission === "open"
    ? withOpenInquiry
    : new AdmissionPolicyVerifier(withOpenInquiry, options.admission);
}

/** createA2aAuthVerifier 的显式入参（替代直接读环境变量的隐式形态）。 */
export interface A2aAuthVerifierOptions {
  mode: "loopback" | "none" | "bearer" | "signature";
  /** bearer 模式的预共享令牌。 */
  bearerToken?: string;
  /**
   * 目标 URI 的 authority 来源（signature 模式）：
   * - `host-header`（缺省）：反代保留 Host 的自托管形态；
   * - `declared`：云端形态——平台网关会改写入站 Host（M0 事实 #4），
   *   必须按声明的公开 origin 重建，否则签名请求一律验签失败。
   */
  authoritySource?: "host-header" | "declared";
  /** 签名密钥目录（持久 dataDir 或临时目录）。 */
  signingKeyDir: string;
  /** 签名 keyid（公网用 advertised origin，否则 role:agent_id）。 */
  signingKeyId: string;
  advertisedBase: string;
  /** 显式覆盖 XFF 信任（缺省读 KIWI_A2A_TRUST_FORWARDED_FOR）。 */
  trustForwardedFor?: boolean;
  /** 签名请求 nonce 存储；持久 dataDir 形态由 core 注入并负责关闭。 */
  signatureNonceStore?: NonceStore;
  /** Explicit opt-in only; callers own durable replay-store lifecycle. */
  openInquiryNonceStore?: NonceStore;
  /** Dynamic owner-consent gate; absent only for explicitly injected test/embedding use. */
  openInquiryEnabled?: () => boolean;
  /** 陌生调用者准入策略（缺省 open，保持当前行为；verified/closed 见 admission.ts）。 */
  admission?: A2aAdmissionPolicy;
}

function authVerifierFromEnv(ctx: AuthFromEnvContext): AuthVerifier | undefined {
  const raw = (process.env.KIWI_A2A_AUTH ?? "").trim();
  if (raw === "") return undefined;
  const shared = {
    signingKeyDir: ctx.signingKeyDir,
    signingKeyId: ctx.signingKeyId,
    advertisedBase: ctx.advertisedBase,
    admission: parseA2aAdmissionPolicy(process.env.KIWI_A2A_ADMISSION),
    ...(ctx.signatureNonceStore !== undefined
      ? { signatureNonceStore: ctx.signatureNonceStore }
      : {}),
  };
  if (raw === "loopback") return createA2aAuthVerifier({ mode: "loopback", ...shared });
  if (raw === "none") return createA2aAuthVerifier({ mode: "none", ...shared });
  if (raw === "signature") return createA2aAuthVerifier({ mode: "signature", ...shared });
  if (raw.startsWith("bearer:")) {
    const token = raw.slice("bearer:".length).trim();
    if (token === "") throw new Error("KIWI_A2A_AUTH=bearer:<token> 需要非空 token");
    return createA2aAuthVerifier({ mode: "bearer", bearerToken: token, ...shared });
  }
  throw new Error(
    `KIWI_A2A_AUTH 未知模式: ${raw}（可选 loopback | none | bearer:<token> | signature）`,
  );
}

/** 启动一个 A2A 节点（按 profile 角色）。 */
export interface A2aNodeCoreOptions {
  /** Only a locally reserved, authenticated probe may be excluded from customer statistics. */
  isStoreTest?: (messageId: string, senderIdentity: string) => boolean;
  onCustomerInquiry?: () => void;
  assertCustomerWriterOwner?: () => void;
  profile: AgentProfile;
  /** 当前公开名片预览名；缺省使用部署时的 profile 名称。 */
  publicMerchantName?: () => string | undefined;
  /** 对外广告地址（决定 Card/UCP 内的 baseUrl）。 */
  advertisedBase: string;
  /** A2A 端点路径：自托管形态 "/"；云端单端口用 "/a2a"（设计 §8.2）。 */
  a2aPath?: string;
  /** 持久状态目录；缺省临时目录（demo/测试形态，close 时删除）。 */
  dataDir?: string;
  /** 入站认证验证器（公网广告地址必须提供，否则等价于无应用层认证）。 */
  authVerifier?: AuthVerifier;
  /** 签名 nonce 的持久存储；由 start 创建、core.close 关闭。 */
  signatureNonceStore?: NonceStore;
  /** 签名身份（signature 形态：Card 内公开签名公钥）。 */
  signingIdentity?: A2aSigningIdentity;
  /** 反滥用限流（KIWI_A2A_THROTTLE 解析结果）。 */
  throttle?: ThrottleOptions;
  /** 运行中商家策略（缺省 profile.merchant_policy 静态值）。 */
  merchantPolicy?: MerchantPolicy | (() => MerchantPolicy | undefined);
  usePolicyQuoteTtl?: boolean;
  enforceAutoQuote?: boolean;
  buyerFollowupsEnabled?:boolean|"quotes";
  buyerProductQaEnabled?:boolean;
  promotionPrice?: MerchantHandlerOptions["promotionPrice"];
  alipayCollection?: MerchantHandlerOptions["alipayCollection"];
  /**
   * 商品源覆盖（缺省按 profile.commerce 构造 HTTP 商品源）。
   * 云端可注入"商家上传商品表"式实现（设计 §10.1）。
   */
  productSource?: MerchantProductSource;
  /**
   * 服务可取用性闸门（M4 §5.4/T012）：暂停/撤回/故障时拒绝**新**询价。
   * 缺省不设闸门。云端由 bootstrap 按就绪检查接入。
   */
  serviceAvailability?: ServiceAvailability;
}

export interface A2aNodeCore {
  server: A2AServer;
  ledger: LedgerStore;
  idempotency: IdempotencyStore;
  /** 状态目录（持久形态 <dataDir>/a2a；临时形态为 mkdtemp 目录）。 */
  dir: string;
  /** 临时形态：close() 连同状态目录一并删除。 */
  ephemeral: boolean;
  /** 真实商品源（merchant 角色）：就绪检查与报价共用同一实例。 */
  productSource?: MerchantProductSource;
  resolveAlipayCollection?: ReturnType<typeof createMerchantHandler>["resolveAlipayCollection"];
  /** 释放核心资源：统计库、owner 锁、临时目录（不涉及 http server）。 */
  close: (options?: { preserveOwnership?: boolean }) => void;
  /** Host releases ownership only after its own ingress/work/assembly also stopped. */
  releaseOwnership: () => void;
}

/** 只有真实入站HTTP Message Signature模式才把Runtime公钥声明为A2A认证能力。 */
export function a2aCardSigningIdentity(
  authMode: string,
  enrollmentIdentity: A2aSigningIdentity | undefined,
): A2aSigningIdentity | undefined {
  return authMode === "signature" ? enrollmentIdentity : undefined;
}

/**
 * 组装 A2A 核心（Ledger/幂等/merchant handler/Card 配置），**不监听端口**。
 *
 * 云端单端口入口（设计 §8.2）把 `server.handler()` 挂进共享路由；自托管
 * `startA2aNode` 仍自己 listen。两条路径共用同一份装配，避免第二份漂移实现。
 */
export function createA2aNodeCore(options: A2aNodeCoreOptions): A2aNodeCore {
  const signatureNonceStore = options.signatureNonceStore;
  const profile = options.profile;
  const role = profile.role;
  const advertisedBase = options.advertisedBase;
  // 端点缺省 `/a2a`：Catalog 的设备接入契约要求
  // `a2a_endpoint == runtime_origin + "/a2a"`（kiwi-catalog
  // services/enrollments.py），公开预览的 supportedInterfaces 也必须含这条
  // URL。此前自托管节点缺省在 origin 根，`kiwi merchant connect` 因此在本地
  // 就拒绝（RUNTIME_NOT_READY），商家永远无法完成 Runtime 绑定。根路径仍由
  // A2aServer 作为兼容别名继续服务，老买家/缓存的旧名片不受影响。
  const a2aPath = options.a2aPath ?? "/a2a";
  // 审查 BUG-03：持久形态（dataDir）——Ledger/幂等落 <dataDir>/a2a/，
  // stop 不删除；临时形态（demo/测试）维持 mkdtemp + stop 删除。
  const isEphemeral = options.dataDir === undefined;
  const dir = isEphemeral
    ? mkdtempSync(path.join(tmpdir(), "kiwi-a2a-node-"))
    : (() => {
        const stateDir = path.join(options.dataDir!, "a2a");
        mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        return stateDir;
      })();
  // 单 owner 协调（审查 BUG-03）：同一状态目录只允许一个节点实例——exclusive
  // lock 文件 + PID；崩溃残留（PID 已死）自动接管，存活实例则启动失败。
  let releaseOwnerLock: (() => void) | undefined;
  let releaseOnExit: (() => void) | undefined;
  if (!isEphemeral) {
    const lockPath = path.join(dir, "owner.lock");
    const rotationLockPath = path.join(dir, "key-rotation.lock");
    const assertNoKeyRotation = (): void => {
      if (existsSync(rotationLockPath)) {
        throw new Error(`A2A signing key rotation is in progress for ${dir}; retry Runtime start after it completes`);
      }
    };
    const stealIfStale = (): void => {
      if (!existsSync(lockPath)) return;
      const pidText = readFileSync(lockPath, "utf-8").trim();
      const pid = Number(pidText);
      if (/^[1-9]\d{0,9}$/.test(pidText) && Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0); // 存活 → 不接管
          throw new Error(
            `A2A 状态目录已被其他进程占用（pid ${pid}）：${dir}——请先停止该进程或换 --data-dir`,
          );
        } catch (err) {
          if (err instanceof Error && err.message.startsWith("A2A 状态目录")) throw err;
          if ((err as { code?: unknown }).code !== "ESRCH") throw new Error("OWNER_LOCK_STATE_UNKNOWN_HOLD", { cause: err });
        }
      } else {
        throw new Error("OWNER_LOCK_STATE_UNKNOWN_HOLD");
      }
      unlinkSync(lockPath);
    };
    assertNoKeyRotation();
    stealIfStale();
    assertNoKeyRotation();
    const fd = openSync(lockPath, "wx");
    writeSync(fd, String(process.pid));
    const ownedLock = fstatSync(fd);
    closeSync(fd);
    releaseOwnerLock = (): void => {
      let current;
      try { current = lstatSync(lockPath); }
      catch (error) { if ((error as { code?: unknown }).code === "ENOENT") return; throw error; }
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== ownedLock.dev || current.ino !== ownedLock.ino ||
          readFileSync(lockPath, "utf8").trim() !== String(process.pid)) {
        throw new Error("OWNER_LOCK_REPLACED_HOLD");
      }
      unlinkSync(lockPath);
    };
    releaseOnExit = (): void => {
      try { releaseOwnerLock?.(); }
      catch { process.stderr.write("[kiwi] OWNER_LOCK_RELEASE_FAILED\n"); }
    };
    process.once("exit", releaseOnExit);
    try {
      // Close the race where rotation begins immediately after owner.lock creation.
      assertNoKeyRotation();
    } catch (err) {
      if (releaseOnExit) process.removeListener("exit", releaseOnExit);
      releaseOwnerLock();
      releaseOwnerLock = undefined;
      throw err;
    }
  }
  const now = monotonicNow();
  const ledger = new LedgerStore({ dir, now });
  const idempotency = new IdempotencyStore({ dir, now });

  // 商家运营统计（仅 merchant 角色）：买家触达落 <dataDir>/a2a/stats.sqlite，
  // 只写本地、永不上报；供 `kiwi merchant stats` 读取。
  const statsStore =
    role === "merchant"
      ? openMerchantStatsStore({ dbPath: path.join(dir, "stats.sqlite") })
      : undefined;

  // merchant 定价确定性（不依赖 LLM）：merchantPolicy 提供 per-SKU floor/促销。
  // 商品源构造一次、经 core 暴露给就绪检查（同一实例，避免第二份读取路径）。
  const productSource =
    role === "merchant" ? (options.productSource ?? buildProductSource(profile)) : undefined;
  // B2/D15：议价审批队列——确定性报价路径（低于自动边界的还价）与接待引擎
  // （越界目标价）共用同一候选入口，运营在 `kiwi merchant approvals` 看到
  // 同一份待办。持久形态必须与 CLI 共用 forDataDir 的路径约定
  // （`<dataDir>/a2a/negotiation-approvals.json`），否则运营看到的是空队列。
  const negotiationApprovals = isEphemeral
    ? new NegotiationApprovalStore(dir, now)
    : NegotiationApprovalStore.forDataDir(options.dataDir!, now);
  // P0a：商家 AI 接待（普通 A2A 文本 + KNP inquiry 统一走同一引擎）。默认
  // 关闭；KIWI_MERCHANT_RECEPTION 显式设为 active/advisory 才启用。
  const receptionConfig = loadReceptionConfig();
  // P0a 只实现 active；advisory 需要“草稿交商家确认”的独立发布路径，未实现前
  // 不得按 active 自动回买家（否则配置语义说谎）。
  if (role === "merchant" && receptionConfig.mode === "advisory") {
    process.stderr.write(
      "⚠️ [kiwi] KIWI_MERCHANT_RECEPTION=advisory 在 P0a 尚未实现，接待保持关闭\n",
    );
  }
  const receptionEnabled = role === "merchant" && receptionConfig.mode === "active";
  // D07/§18：接待日 token 预算（默认 200k output tokens/日/商家）。只在
  // reception 启用时打开存储；close 时随核心资源释放。
  const receptionBudgetStore = receptionEnabled
    ? new SqliteDailyBudgetStore(path.join(dir, "reception-budget.sqlite"))
    : undefined;
  const receptionBudget = receptionBudgetStore !== undefined
    ? new ReceptionBudget({
        store: receptionBudgetStore,
        now,
        dailyOutputTokenLimit: receptionConfig.dailyOutputTokenLimit,
        degradationFile: path.join(dir, "reception-degradations.json"),
      })
    : undefined;
  const receptionUnitAliases =
    profile.commerce.unit_aliases !== undefined && profile.commerce.default_unit !== undefined
      ? Object.fromEntries(
          profile.commerce.unit_aliases.map((alias) => [alias, profile.commerce.default_unit as string]),
        )
      : undefined;
  const receptionUnitPackages = profile.commerce.unit_package_factors;
  const receptionPolicy = (): MerchantPolicy | undefined =>
    typeof options.merchantPolicy === "function"
      ? options.merchantPolicy()
      : (options.merchantPolicy ?? profile.merchant_policy);
  // M2-6：已发布接待技能目录（state.sqlite 懒打开；发布/撤回后无需重启）。
  const receptionSkillCatalog =
    receptionEnabled && !isEphemeral
      ? new SqliteReceptionSkillCatalog({
          dbPath: path.join(options.dataDir!, "state.sqlite"),
        })
      : undefined;
  const receptionCustomerProvider =
    receptionEnabled && !isEphemeral
      ? new SqliteCustomerMemoryProvider({
          dbPath: path.join(options.dataDir!, "state.sqlite"),
          now,
          // 单写者部署：管理写者由 standalone workbench 持有所有权；接待只读。
          allowWrites: false,
          ...(process.env.KIWI_MEMORY_SOCKET_PATH ? { socketPath: process.env.KIWI_MEMORY_SOCKET_PATH } : {}),
        })
      : undefined;
  const receptionPi =
    receptionEnabled && receptionConfig.runtime === "pi" && profile.model?.provider !== "fake"
      ? createPiReceptionRuntime({
          streamFn: realStreamFn(),
          model: buildModel(profile),
          ...(receptionSkillCatalog !== undefined
            ? { skillCatalog: receptionSkillCatalog }
            : {}),
          ...(receptionCustomerProvider !== undefined
            ? { customerProvider: receptionCustomerProvider }
            : {}),
          ...(productSource !== undefined ? { productSource } : {}),
          ...(receptionUnitAliases !== undefined ? { unitAliases: receptionUnitAliases } : {}),
          ...(receptionUnitPackages !== undefined
            ? { unitPackageFactors: receptionUnitPackages }
            : {}),
          ...(profile.commerce.default_unit !== undefined
            ? { unitDefaultUnit: profile.commerce.default_unit }
            : {}),
          policy: receptionPolicy,
          maxSteps: receptionConfig.maxModelTurns,
          maxToolAttempts: receptionConfig.maxToolAttempts,
          timeoutMs: receptionConfig.runDeadlineMs,
          ...(receptionBudget !== undefined
            ? { budget: receptionBudget.createAttemptHooks(profile.owner_id) }
            : {}),
          onMetrics: (metrics) => {
            try {
              appendFileSync(
                path.join(dir, "reception-agent-metrics.jsonl"),
                `${JSON.stringify({ at: now(), ...metrics })}\n`,
                { mode: 0o600 },
              );
            } catch {
              // 指标失败不影响接待。
            }
          },
          ...(profile.model?.api_key_env !== undefined
            ? { getApiKey: () => process.env[profile.model.api_key_env as string] }
            : {}),
        })
      : undefined;
  if (receptionEnabled && receptionConfig.runtime === "pi" && receptionPi === undefined) {
    process.stderr.write(
      "⚠️ [kiwi] KIWI_RECEPTION_RUNTIME=pi 需要真实 provider；fake 下保持确定性接待\n",
    );
  }
  const receptionStreamKey = (input: { merchantId: string; identity: string; contextId: string }) => streamKey({
    merchant_id: input.merchantId,
    channel: "a2a",
    scope: JSON.stringify([input.identity, input.contextId]),
  });
  const receptionGate = receptionEnabled
    ? (options.dataDir === undefined ? new StreamGate() : StreamGate.forDataDir(options.dataDir))
    : undefined;
  const baseReceptionEngine = receptionEnabled
    ? createMerchantReceptionEngine({
        store: new ReceptionConversationStore({
          file: path.join(dir, "reception-conversations.json"),
          now,
          retentionDays: receptionConfig.retentionDays,
        }),
        outbox: new ReceptionReplyOutbox({
          file: path.join(dir, "reception-reply-outbox.json"),
          now,
          ...(receptionGate === undefined ? {} : { gate: receptionGate, streamKeyFor: receptionStreamKey }),
        }),
        ...(profile.model !== undefined
          ? {
              interpreter: createDeepSeekInquiryInterpreter({
                ...(profile.model.api_key_env !== undefined
                  ? { apiKeyEnv: profile.model.api_key_env }
                  : {}),
                ...(profile.model.base_url !== undefined
                  ? { baseUrl: profile.model.base_url }
                  : {}),
                ...(profile.model.model !== undefined ? { model: profile.model.model } : {}),
                ...(receptionBudget !== undefined
                  ? { budget: receptionBudget.createAttemptHooks(profile.owner_id) }
                  : {}),
              }),
            }
          : {}),
        ...(productSource !== undefined ? { productSource } : {}),
        ...(receptionUnitAliases !== undefined ? { unitAliases: receptionUnitAliases } : {}),
        ...(receptionUnitPackages !== undefined
          ? { unitPackageFactors: receptionUnitPackages }
          : {}),
        ...(profile.commerce.default_unit !== undefined
          ? { unitDefaultUnit: profile.commerce.default_unit }
          : {}),
        approvals: negotiationApprovals,
        ...(receptionPi !== undefined ? { agent: receptionPi } : {}),
        approvalTtlSeconds: receptionConfig.approvalTtlSeconds,
        deadlineMs: receptionConfig.runDeadlineMs,
        now,
        policy: () =>
          typeof options.merchantPolicy === "function"
            ? options.merchantPolicy()
            : (options.merchantPolicy ?? profile.merchant_policy),
      })
    : undefined;
  const receptionEngine = baseReceptionEngine === undefined || receptionGate === undefined
    ? undefined
    : {
        async respond(input: Parameters<typeof baseReceptionEngine.respond>[0]) {
          const key = receptionStreamKey(input);
          const holder = crypto.randomUUID();
          receptionGate.enter({
            stream_key: key, holder_id: holder, now: now(),
            lease_ms: Math.max(120_000, receptionConfig.runDeadlineMs + 60_000),
          });
          try {
            return await baseReceptionEngine.respond(input);
          } finally {
            receptionGate.leave(key, holder);
          }
        },
      };
  // 买家识别与交易回执 · K1：验签开放询价自动分配本店客户 ID 的共享 Writer。
  // 临时（ephemeral）节点无持久客户档案，不建档。
  const customerIdentityWriter =
    role === "merchant" && !isEphemeral
      ? resolveCustomerIdentityWriter({
          dataDir: options.dataDir!,
          a2aDir: dir,
          now,
          assertOwner: options.assertCustomerWriterOwner,
          logError: (message, err) => process.stderr.write(`⚠️ [kiwi] ${message}: ${String(err)}\n`),
        })
      : undefined;

  const quoteHistory = customerIdentityWriter === undefined ? undefined : createQuoteHistoryAccess({
    dbPath: path.join(options.dataDir!, "state.sqlite"),
    now,
    assertOwner: options.assertCustomerWriterOwner,
  });
  const pruneQuoteHistory = () => {
    try {
      quoteHistory?.prune(profile.owner_id);
    } catch {
      // A separate owner may hold the write fence; its maintenance takes over.
    }
  };
  const quoteHistoryTimer = quoteHistory === undefined ? undefined : setInterval(pruneQuoteHistory, 60 * 60_000);
  quoteHistoryTimer?.unref();
  pruneQuoteHistory();
  const retryIdentity = (): void => { void customerIdentityWriter?.drain?.().catch(() => {}); };
  const identityTimer = customerIdentityWriter?.drain === undefined ? undefined : setInterval(retryIdentity, 30_000);
  identityTimer?.unref();
  retryIdentity();

  // 买家识别与交易回执 · K5/K6：商家侧回执投递（Catalog 凭据经环境注入；
  // 未配置时不上报——本地流程完全不受影响）。临时节点不投递。
  const receiptDispatcher =
    role === "merchant" && !isEphemeral &&
    process.env.KIWI_RECEIPT_CATALOG_URL !== undefined &&
    process.env.KIWI_RECEIPT_MERCHANT_TOKEN !== undefined
      ? (() => {
          try {
            const outbox = new ReceiptOutbox({
              dbPath: path.join(dir, "commerce-receipt-outbox.sqlite"),
              now,
            });
            const submitter = new MerchantReceiptSubmitter({
              catalogUrl: process.env.KIWI_RECEIPT_CATALOG_URL as string,
              merchantToken: process.env.KIWI_RECEIPT_MERCHANT_TOKEN as string,
            });
            return new ReceiptDispatcher({
              outbox,
              submitter,
              logError: (message, err) => process.stderr.write(`⚠️ [kiwi] ${message}: ${String(err)}\n`),
            });
          } catch (err) {
            process.stderr.write(`⚠️ [kiwi] receipt outbox unavailable: ${String(err)}\n`);
            return undefined;
          }
        })()
      : undefined;
  const merchantNegotiationHandler =
    role === "merchant"
      ? createMerchantHandler({
          ledger,
          now,
          sender: profile.agent_id,
          counterparty: "buyer:*",
          productSource: productSource as MerchantProductSource,
          ...((options.buyerProductQaEnabled??process.env.KIWI_BUYER_PRODUCT_QA === "1") && productSource?.getPublicProductFacts !== undefined ? {
            buyerProductQa: { merchantId: profile.owner_id, read: productSource.getPublicProductFacts.bind(productSource),
              ...createBuyerQaLocalModel(process.env.KIWI_BUYER_PRODUCT_QA_LOCAL_MODEL_PORT),
            },
          } : {}),
          ...(process.env.KIWI_MERCHANT_PROCUREMENT_FACTS ? { procurementFacts: fileProcurementProvider(process.env.KIWI_MERCHANT_PROCUREMENT_FACTS) } : {}),
          ...(customerIdentityWriter !== undefined
            ? {
                customerIdentity: {
                  merchantId: profile.owner_id,
                  writer: customerIdentityWriter,
                },
              }
            : {}),
          ...(quoteHistory !== undefined ? { quoteHistory } : {}),
          ...(receiptDispatcher !== undefined
            ? {
                commerceReceipts: {
                  merchantId: profile.owner_id,
                  dispatcher: receiptDispatcher,
                },
              }
            : {}),
          allowDemoPriceFallback: profile.commerce.allow_demo_price_fallback ?? false,
          // 商家显式声明的单位同义词（`个`/`件` → `piece`）；未配置就不接受别名。
          ...(profile.commerce.unit_aliases !== undefined && profile.commerce.default_unit !== undefined
            ? {
                unitAliases: Object.fromEntries(
                  profile.commerce.unit_aliases.map((alias) => [alias, profile.commerce.default_unit as string]),
                ),
              }
            : {}),
          ...(profile.commerce.unit_package_factors !== undefined
            ? { unitPackageFactors: profile.commerce.unit_package_factors }
            : {}),
          ...(profile.commerce.default_unit !== undefined
            ? { unitDefaultUnit: profile.commerce.default_unit }
            : {}),
          // BUG-07：显式传入 provider（或静态值）时每次报价取运行中生效策略；
          // 缺省仍是启动 profile 的静态策略。
          merchantPolicy: options.merchantPolicy ?? profile.merchant_policy,
          usePolicyQuoteTtl: options.usePolicyQuoteTtl,
          enforceAutoQuote: options.enforceAutoQuote,
          // B2：低于自动边界的还价落本地审批队列，人工批准后买家重试命中。
          // 与接待引擎共用同一实例（上方创建）。
          negotiationApprovals,
          buyerNegotiationAssist: process.env.KIWI_BUYER_NEGOTIATION_ASSIST === "1",
          ...((options.buyerFollowupsEnabled??process.env.KIWI_BUYER_FOLLOWUPS === "1") && !isEphemeral ? { buyerFollowups: new BuyerFollowups(dir, profile.owner_id, now,options.buyerFollowupsEnabled==="quotes") } : {}),
          // C：措辞顾问默认关闭；KIWI_MERCHANT_ADVISOR=deepseek 才启用，
          // 且只生成 public_message，价格仍由确定性引擎计算。
          ...(process.env.KIWI_MERCHANT_ADVISOR === "deepseek"
            ? {
                negotiationAdvisor: createDeepSeekNegotiationAdvisor({
                  ...(profile.model?.api_key_env !== undefined
                    ? { apiKeyEnv: profile.model.api_key_env }
                    : {}),
                  ...(profile.model?.base_url !== undefined
                    ? { baseUrl: profile.model.base_url }
                    : {}),
                  ...(profile.model?.model !== undefined ? { model: profile.model.model } : {}),
                }),
              }
            : {}),
          // P2：询价自由文本意图解析默认关闭；KIWI_MERCHANT_INQUIRY=deepseek
          // 才启用。模型只产出候选，价格/库存/交期事实仍由 handler 组装。
          ...(process.env.KIWI_MERCHANT_INQUIRY === "deepseek"
            ? {
                inquiryInterpreter: createDeepSeekInquiryInterpreter({
                  ...(profile.model?.api_key_env !== undefined
                    ? { apiKeyEnv: profile.model.api_key_env }
                    : {}),
                  ...(profile.model?.base_url !== undefined
                    ? { baseUrl: profile.model.base_url }
                    : {}),
                  ...(profile.model?.model !== undefined ? { model: profile.model.model } : {}),
                }),
              }
            : {}),
          ...(options.promotionPrice !== undefined
            ? { promotionPrice: options.promotionPrice }
            : {}),
          ...(options.alipayCollection !== undefined ? { alipayCollection: options.alipayCollection } : {}),
          // P0a：reception 启用时，KNP inquiry 与普通 A2A 文本统一走接待引擎。
          ...(receptionEngine !== undefined
            ? { reception: { engine: receptionEngine, merchantId: profile.owner_id } }
            : {}),
        })
      : undefined;
  const handler = merchantNegotiationHandler ?? defaultHandler();

  const retryReceipts = (): void => {
    try {
      handler.recoverReceipts?.();
    } catch (error) {
      process.stderr.write(`[kiwi] receipt ledger recovery deferred: ${String(error)}\n`);
    }
    receiptDispatcher?.kick();
  };
  const receiptTimer = receiptDispatcher === undefined ? undefined : setInterval(retryReceipts, 60_000);
  receiptTimer?.unref();
  retryReceipts();

  const genericResponder = receptionEngine !== undefined
    ? createReceptionResponder(receptionEngine, profile.owner_id, {
        ...(options.enforceAutoQuote?{autoQuote:()=>(
          typeof options.merchantPolicy==="function"?options.merchantPolicy():
          options.merchantPolicy??profile.merchant_policy)?.auto_negotiate!==false}:{}),
        // K1：普通文本询价的建档钩子——只对验签开放询价身份触发；
        // 与 KNP 路径共用同一 Writer 实例（spool 持久、句柄复用）。
        historyNote: ({ identity, text }) =>
          quoteHistory !== undefined && isOpenInquiryIdentity(identity) && isQuoteHistoryRecall(text)
            ? quoteHistoryNote(quoteHistory.store, { merchantId: profile.owner_id, actor: identity })
            : "",
        onVerifiedInquiry: (input) => {
          if (customerIdentityWriter === undefined) return;
          if (!isOpenInquiryIdentity(input.identity)) return;
          void customerIdentityWriter
            .ensure({
              merchant_id: profile.owner_id,
              verified_actor: input.identity,
              source: "reception-text",
            })
            .catch(() => {});
        },
      })
    : undefined;

  // D10：启动时与每 6 小时清理一次会话/用量留存；临时目录不清理。
  const retentionTimer =
    receptionEnabled && !isEphemeral
      ? setInterval(() => {
          try {
            runReceptionRetention({
              dataDir: options.dataDir as string,
              now,
              conversationRetentionDays: receptionConfig.retentionDays,
              usageRetentionDays: receptionConfig.usageRetentionDays,
            });
          } catch {
            // 留存清理失败不阻断接待；下次重试。
          }
        }, 6 * 60 * 60_000)
      : undefined;
  retentionTimer?.unref();
  if (receptionEnabled && !isEphemeral) {
    try {
      runReceptionRetention({
        dataDir: options.dataDir as string,
        now,
        conversationRetentionDays: receptionConfig.retentionDays,
        usageRetentionDays: receptionConfig.usageRetentionDays,
      });
    } catch {
      // 启动清理失败不阻断启动。
    }
  }

  const holder = { baseUrl: advertisedBase };
  const server = new A2AServer({
    // 仅在可信反向代理（如本机 Caddy）之后开启；传输地址仍用于认证。
    trustForwardedFor: (process.env.KIWI_A2A_TRUST_FORWARDED_FOR ?? "").trim() === "1",
    // A2AServerOptions.card 是 AgentCardConfigProvider：返回 config，server 内部再 buildAgentCard。
    // 只使用商家明确配置的公开名称，不从 agent_id 或私密业务资料推导。
    card: () => {
      const merchantName = role === "merchant" ? options.publicMerchantName?.() ?? profile.name : undefined;
      return {
        name: role === "merchant" ? merchantName ?? "Kiwi 商家" : "Kiwi A2A Buyer",
        description: role === "merchant"
          ? "采购方 Agent 可发现并向本店发送询价；本服务仅按商家已配置规则报价。"
          : "Kiwi buyer agent",
        providerOrganization: role === "merchant" ? merchantName ?? "商家" : "Kiwi",
        version: "1.0.0",
        baseUrl: holder.baseUrl,
        a2aPath,
        // Issue 16 B：签名模式发布节点公开签名密钥（非 secret），对端据此验签。
        ...(options.signingIdentity !== undefined
          ? {
              securityScheme: {
                name: "kiwi-signature",
                type: "kiwi-http-message-signature",
                keyid: options.signingIdentity.keyid,
                publicKeyPem: options.signingIdentity.publicKeyPem,
                algorithm: options.signingIdentity.algorithm,
              },
            }
          : {}),
      };
    },
    // 发布 UCP Profile（/.well-known/ucp）：注册广告了 ucp_profile_url，
    // 端点就必须真实可拉——否则 catalog 验证的 profile 阶段拉 UCP 404 →
    // freshness=unreachable → buyer 发现被 BLOCKED 列表挡掉。
    ucp: true,
    ...(options.serviceAvailability !== undefined
      ? { serviceAvailability: options.serviceAvailability }
      : {}),
    ledger,
    idempotency,
    handler,
    now,
    ...(options.authVerifier !== undefined ? { authVerifier: options.authVerifier } : {}),
    ...(options.throttle !== undefined ? { throttle: options.throttle } : {}),
    ...(statsStore !== undefined ? { stats: {
      recordBuyerContact(event: Parameters<typeof statsStore.recordBuyerContact>[0]) {
        if (options.isStoreTest?.(event.message_id, event.buyer_identity)) return;
        statsStore.recordBuyerContact(event);
        if (event.action === "inquiry" || event.action === "rfq") options.onCustomerInquiry?.();
      },
    } } : {}),
    ...(genericResponder !== undefined ? { genericResponder } : {}),
  });
  const closeStats = createSyncCleanup([
    { id: "commerce_receipt_retry", run: () => clearInterval(receiptTimer) },
    { id: "customer_identity_retry", run: () => clearInterval(identityTimer) },
    { id: "customer_identity", run: () => customerIdentityWriter?.close?.() },
    { id: "quote_history", run: () => {
      clearInterval(quoteHistoryTimer);
      quoteHistory?.close();
    } },
    { id: "statistics", run: () => statsStore?.close() },
    { id: "reception_budget", run: () => receptionBudgetStore?.close() },
    { id: "reception_stream_gate", run: () => receptionGate?.close() },
    { id: "reception_skill_catalog", run: () => receptionSkillCatalog?.close() },
    { id: "reception_customer_provider", run: () => receptionCustomerProvider?.close() },
    { id: "reception_retention", run: () => { if (retentionTimer !== undefined) clearInterval(retentionTimer); } },
  ]);
  const releaseOwnership = createSyncCleanup([
    { id: "statistics", run: closeStats },
    { id: "owner_lock", after: ["statistics"], run: () => {
      releaseOwnerLock?.();
      if (releaseOnExit) process.removeListener("exit", releaseOnExit);
    } },
    { id: "ephemeral_data", after: ["owner_lock"], run: () => {
      if (isEphemeral) rmSync(dir, { recursive: true, force: true });
    } },
  ]);
  return {
    server, ledger, idempotency, dir, ephemeral: isEphemeral,
    ...(receiptDispatcher !== undefined ? { receiptDispatcher } : {}),
    ...(productSource !== undefined ? { productSource } : {}),
    ...(merchantNegotiationHandler !== undefined ? { resolveAlipayCollection: merchantNegotiationHandler.resolveAlipayCollection } : {}),
    close: (closeOptions) => {
      try {
        if (signatureNonceStore instanceof InquiryNonceStore) signatureNonceStore.close();
      } catch {
        /* 已关闭 */
      }
      if (closeOptions?.preserveOwnership) closeStats(); else releaseOwnership();
    },
    releaseOwnership,
  };
}

export async function startA2aNode(options: A2aNodeOptions): Promise<A2aNodeHandle> {
  const { profile } = options;
  const role = profile.role;
  const preferred =
    options.preferredPort ??
    (Number(process.env.KIWI_A2A_PORT ?? "") || (role === "merchant" ? 9000 : 9001));
  const { port, url } = await listenPort(preferred);
  const advertisedBase = resolveAdvertisedBase(options.publicBaseUrl, url);
  // 审查 BUG-02：公网广告形态必须显式认证——LoopbackOnlyAuthVerifier 只信
  // socket 来源，反代从 127.0.0.1 连接时外部请求在应用层就是 loopback。
  // 未配置验证器则启动失败（fail-closed），不带着错误身份对外服务。
  // authVerifier 来源：options 直传优先，否则 KIWI_A2A_AUTH env
  // （loopback | none | bearer:<token> | signature）。
  // Issue 16 B：signature 模式节点自持 Ed25519 密钥对。签名目录**单一来源**：
  // 持久 dataDir 优先（密钥/trusted-keys/出站 env 同源）；临时用
  // <tmpdir>/kiwi-a2a-signing-<agent_id>（demo/测试，重启换钥可接受）。
  const signatureMode = (process.env.KIWI_A2A_AUTH ?? "").trim() === "signature";
  const signingKeyDir =
    options.dataDir ?? path.join(tmpdir(), `kiwi-a2a-signing-${profile.agent_id}`);
  // enrollmentSigningIdentity 永远只用于 Runtime 对 Catalog 的绑定/挑战/心跳证明；
  // A2A signingIdentity 仅在入站 authVerifier 实际采用 signature 模式时用于名片声明。
  const enrollmentSigningIdentity: A2aSigningIdentity | undefined = signatureMode || role === "merchant"
    ? loadOrCreateA2aSigningIdentity(
        signingKeyDir,
        !isLoopbackAdvertised(advertisedBase)
          ? new URL(advertisedBase).origin
          : `${role}:${profile.agent_id}`,
      )
    : undefined;
  const a2aSigningIdentity = a2aCardSigningIdentity(
    (process.env.KIWI_A2A_AUTH ?? "").trim(),
    enrollmentSigningIdentity,
  );
  // 审查 P3：签名 nonce 持久化（重启后仍防重放）。持久 dataDir 形态才建库；
  // 临时/测试形态保持内存存储。
  let signatureNonceStore: InquiryNonceStore | undefined;
  if (
    options.authVerifier === undefined &&
    (process.env.KIWI_A2A_AUTH ?? "").trim() === "signature" &&
    options.dataDir !== undefined
  ) {
    try {
      signatureNonceStore = new InquiryNonceStore(path.join(options.dataDir, "a2a"));
    } catch {
      signatureNonceStore = undefined;
    }
  }
  const authVerifier =
    options.authVerifier ??
    authVerifierFromEnv({
      signingKeyDir,
      signingKeyId:
        enrollmentSigningIdentity?.keyid ??
        (isLoopbackAdvertised(advertisedBase)
          ? `${role}:${profile.agent_id}`
          : new URL(advertisedBase).origin),
      role,
      advertisedBase,
      ...(signatureNonceStore !== undefined ? { signatureNonceStore } : {}),
    });
  // 出站签名（Issue 16 B）：节点自持密钥 → 出站 A2A 请求自动签名。
  // A2ADirectChannel 的 env 回退读 KIWI_A2A_SIGNING_KEY_FILE；这里把节点密钥
  // 文件指向自身（缺省不覆盖显式配置），使本进程的 outbound 都用同一身份。
  if (
    a2aSigningIdentity !== undefined &&
    (process.env.KIWI_A2A_SIGNING_KEY_FILE ?? "").trim() === ""
  ) {
    process.env.KIWI_A2A_SIGNING_KEY_FILE = path.join(signingKeyDir, "a2a-signing-key.json");
  }
  // 反滥用限流（§31）：KIWI_A2A_THROTTLE 非空即启用（默认档位表 / JSON 覆盖）。
  const a2aThrottle = resolveA2aThrottle();
  if (!isLoopbackAdvertised(advertisedBase) && authVerifier === undefined) {
    throw new Error(
      `广告地址 ${advertisedBase} 不是 loopback：必须配置 authVerifier` +
        `（KIWI_A2A_AUTH=loopback|none|bearer:<token>，或 HTTP Message Signature 验证器），` +
        `否则反向代理连接会被误当本机可信`,
    );
  }
  // 审查 P2-E：loopback 模式 + 公网广告地址是部署脚枪——节点只绑定
  // 127.0.0.1，经反代转发的公网流量在应用层全是 loopback 一律放行，认证
  // 形同虚设（功能等价 none）。不改默认行为（反代自己做强认证时 loopback
  // 仍是合法的代理即边界契约），但醒目告警：认证责任全在反代。
  if (!isLoopbackAdvertised(advertisedBase) && authVerifier?.name === "loopback-only") {
    process.stderr.write(
      `⚠️ [kiwi] 广告地址 ${advertisedBase} 是公网地址，但 KIWI_A2A_AUTH=loopback：` +
        `节点只校验 socket 来源，经反向代理转发的公网请求在应用层全部是 loopback 一律放行，` +
        `等价于无应用层认证——认证责任完全在反代（反代必须自己做强认证并把它当作信任边界）。` +
        `公网节点建议使用 KIWI_A2A_AUTH=bearer:<token> 或 HTTP Message Signature 验证器。\n`,
    );
  }
  const core = createA2aNodeCore({
    profile,
    advertisedBase,
    ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
    ...(authVerifier !== undefined ? { authVerifier } : {}),
    ...(signatureNonceStore !== undefined ? { signatureNonceStore } : {}),
    ...(a2aSigningIdentity !== undefined ? { signingIdentity: a2aSigningIdentity } : {}),
    ...(a2aThrottle !== undefined ? { throttle: a2aThrottle } : {}),
    ...(options.merchantPolicy !== undefined ? { merchantPolicy: options.merchantPolicy } : {}),
    usePolicyQuoteTtl:options.usePolicyQuoteTtl,
    enforceAutoQuote:options.enforceAutoQuote,
    buyerFollowupsEnabled:options.buyerFollowupsEnabled,
    buyerProductQaEnabled:options.buyerProductQaEnabled,
    ...(options.promotionPrice !== undefined ? { promotionPrice: options.promotionPrice } : {}),
  });
  if (enrollmentSigningIdentity !== undefined && options.dataDir !== undefined) {
    const persisted = loadA2aSigningIdentityFromFile(path.join(signingKeyDir, A2A_SIGNING_KEY_FILE));
    if (publicKeyThumbprint(persisted.publicKeyPem) !== publicKeyThumbprint(enrollmentSigningIdentity.publicKeyPem)) {
      core.close();
      throw new Error("Runtime signing key changed during startup; refusing to serve with a stale in-memory identity. Retry after key rotation completes.");
    }
  }
  const { server } = core;

  const nodeHandler = server.handler();
  const challengeHandler = role === "merchant" && enrollmentSigningIdentity !== undefined && options.dataDir !== undefined
    ? createEnrollmentChallengeResponder({
        dataDir: options.dataDir,
        signingIdentity: toJwsSigningIdentity(enrollmentSigningIdentity),
      })
    : undefined;
  const httpServer = createServer((req, res) => {
    if (req.url?.split("?", 1)[0] === "/.well-known/kiwi-binding-challenge") {
      if (challengeHandler === undefined) {
        res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify({ error: "runtime_identity_unavailable" }));
      } else challengeHandler(req, res);
      return;
    }
    nodeHandler(req, res);
  });
  httpServer.on("clientError", (_error, socket) => {
    // 审查 P3：空监听抑制了 Node 默认的 400 + socket 销毁，畸形连接会悬挂到
    // headersTimeout。显式回 400 并关闭；不可写则直接销毁。
    if (!socket.writable) {
      socket.destroy();
      return;
    }
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  // 审查 P2：listen 无 error 处理——端口探测与监听之间的 TOCTOU（EADDRINUSE）
  // 会变成未捕获异常/启动悬挂。把错误转成启动失败。
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      httpServer.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(port, "127.0.0.1");
  });
  const credentialSwitchMarker = options.dataDir !== undefined
    ? path.join(options.dataDir, "runtime", "credential-rotation.lock")
    : undefined;
  if (role === "merchant" && credentialSwitchMarker !== undefined && existsSync(credentialSwitchMarker)) {
    // Runtime-owned child proves its own shopping-cli token against the
    // protected merchant endpoint. Credential rotation waits for this exact
    // process attestation before revoking the previous token.
    await proveMerchantCredentialConsumer({ profile, dataDir: options.dataDir ?? core.dir }).catch(() => ({ ok: false as const }));
  }
  const agentCardUrl = `${advertisedBase}/.well-known/agent-card.json`;

  // merchant 角色：自动注册进 catalog（buyer 据此发现）。
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let enrollmentHeartbeat: EnrollmentHeartbeat | undefined;
  const enrollmentSessions = role === "merchant" && options.dataDir !== undefined
    ? readEnrollmentStore(options.dataDir).sessions
    : [];
  const pendingEnrollment = enrollmentSessions.find((session) => ["preparing", "authorized", "bound"].includes(session.status))
    ?? enrollmentSessions.find((session) => session.status === "published");
  const enrollmentAgentId = pendingEnrollment !== undefined
    ? (pendingEnrollment as unknown as { catalog_agent_id?: string }).catalog_agent_id
    : undefined;
  let catalogAgentId: string | undefined = enrollmentAgentId;
  if (pendingEnrollment?.status === "published" && enrollmentAgentId !== undefined) {
    writeRegistrationStatus(options.dataDir, { ok: true, catalog_agent_id: enrollmentAgentId });
  }
  if (role === "merchant" && options.dataDir !== undefined && enrollmentSigningIdentity !== undefined) {
    enrollmentHeartbeat = startEnrollmentHeartbeat({
      dataDir: options.dataDir,
      signingIdentity: toJwsSigningIdentity(enrollmentSigningIdentity),
      onError: (err) => process.stderr.write(`⚠️ [kiwi] ${err.message}\n`),
    });
  }
  if (role === "merchant" && options.catalog !== undefined && pendingEnrollment === undefined) {
    const safeAgentId = profile.agent_id.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    // 注册域名：显式 KIWI_CATALOG_DOMAIN 优先；有公网广告地址则取其
    // hostname（域名就是对外身份，catalog 据此做 well-known 域控制验证）；
    // 否则本地形态回退占位域名。
    const domain =
      process.env.KIWI_CATALOG_DOMAIN ??
      (advertisedBase !== url ? new URL(advertisedBase).hostname : `merchant-${safeAgentId}.local`);
    const requireRegistration =
      options.requireCatalogRegistration ?? process.env.KIWI_REQUIRE_CATALOG_REGISTRATION === "1";
    try {
      const reg = await registerCatalogAgent({
        catalogBaseUrl: options.catalog,
        domain,
        agentCardUrl,
        ucpProfileUrl: `${advertisedBase}/.well-known/ucp`,
        merchantId: profile.agent_id,
        ownerToken: options.ownerToken,
        ownerTokenSecret: options.ownerTokenSecret,
      });
      catalogAgentId = reg.catalogAgentId;
      writeRegistrationStatus(options.dataDir, {
        ok: reg.ok && catalogAgentId !== undefined,
        ...(catalogAgentId !== undefined ? { catalog_agent_id: catalogAgentId } : {}),
      });
      if (catalogAgentId !== undefined) {
        // WP6 心跳：刷新 catalog 的 last_seen_at，读侧据此按 TTL 判定是否
        // "可实时询价"（离线商家不再被标成可实时询价，公开资料仍可查）。
        // 间隔缺省 300s（catalog TTL 缺省 900s）；KIWI_AGENT_HEARTBEAT_SECONDS=0 关闭。
        const heartbeatSeconds = Number(process.env.KIWI_AGENT_HEARTBEAT_SECONDS ?? "300");
        if (Number.isFinite(heartbeatSeconds) && heartbeatSeconds > 0) {
          const heartbeat = (): void => {
            void sendCatalogAgentHeartbeat({
              catalogBaseUrl: String(options.catalog),
              catalogAgentId: String(catalogAgentId),
              ...(options.ownerToken !== undefined ? { ownerToken: options.ownerToken } : {}),
              ...(options.ownerTokenSecret !== undefined
                ? { ownerTokenSecret: options.ownerTokenSecret }
                : {}),
              merchantId: profile.agent_id,
            }).catch((err) => {
              // 心跳失败不致命：读侧会因超时把商家判为 stale（fail-visible）。
              process.stderr.write(
                `⚠️ [kiwi] catalog 心跳失败：${err instanceof Error ? err.message : String(err)}\n`,
              );
            });
          };
          // 注册后**立即**心跳一次：否则刚上线的商家要等满一个间隔才被判"在线"
          // （注册时的验证结论可能是 stale，买家会看到"服务离线"）。
          heartbeat();
          const timer = setInterval(heartbeat, heartbeatSeconds * 1000);
          heartbeatTimer = timer;
          timer.unref?.();
        }
      }
    } catch (err) {
      // 审查 K-M11：注册失败必须可见——此前空 catch 静默吞掉，merchant 静默
      // 不在 catalog（buyer 只能 direct URL）且无任何日志。默认记录日志后继续
      // （buyer 仍可经 direct URL 磋商）；KIWI_REQUIRE_CATALOG_REGISTRATION=1
      // 或显式 requireCatalogRegistration 时 fail-closed（启动失败）。
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `⚠️ [kiwi] merchant catalog 注册失败（${detail}）——` +
          (requireRegistration
            ? "KIWI_REQUIRE_CATALOG_REGISTRATION 已开启，节点启动失败（fail-closed）。"
            : "merchant 不会出现在 catalog，buyer 只能经 direct URL 磋商。"),
      );
      writeRegistrationStatus(options.dataDir, {
        ok: false,
        error: detail,
      });
      if (requireRegistration) {
        // fail-closed：注册失败即启动失败——先清理已创建的 server/锁/临时目录
        // （镜像 stop()），不留下监听中的孤儿节点。
        httpServer.closeAllConnections?.();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        core.close();
        throw err;
      }
      catalogAgentId = undefined;
    }
  }

  return {
    role,
    url,
    advertisedUrl: advertisedBase,
    agentCardUrl,
    catalogAgentId,
    ...(a2aSigningIdentity !== undefined ? { signingIdentity: a2aSigningIdentity } : {}),
    stop: createCleanup([
      { id: "heartbeat_timer", run: () => {
        if (heartbeatTimer !== undefined) clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      } },
      { id: "enrollment_heartbeat", run: () => enrollmentHeartbeat?.stop() },
      { id: "http_server", run: () => closeHttpServer(httpServer) },
      { id: "statistics", after: ["http_server"], run: () => core.close({ preserveOwnership: true }) },
      { id: "ownership", after: ["heartbeat_timer", "enrollment_heartbeat", "http_server", "statistics"],
        run: () => core.releaseOwnership() },
    ]),
  };
}
