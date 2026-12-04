import { quoteQuantity } from "./quote-quantity.js";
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
 * KiwiBuyerService —— kiwi-buyer-mcp 薄 Buyer Core（战略 v2.5 §5.1/§5.5/§6.2）。
 *
 * 设计原则（§5.1）：Host Agent owns conversation；UCP owns standard commerce
 * primitives；Kiwi owns cross-merchant sourcing and commercial negotiation。
 * 本服务 LLM-independent：宿主 Agent 负责自然语言理解，Kiwi 确定性完成
 * discovery routing、RFQ fan-out、offer normalization、policy evaluation、
 * counteroffer、ledger、recovery 与 agreement。
 *
 * 唯一权威：TaskApprovalStore 持久存储；EffectiveAuthorization 五层交集
 * deny 优先；写操作幂等；AcceptNonbinding/handoff 绑定持久 approval_id。
 *
 * 执行 seam（Phase 2 接线真实 merchant 网络）：MerchantIndex / QuoteFetcher /
 * Negotiator 为可注入接口。v0.1 默认使用 Static 实现或由宿主注入。
 */

import { ProcurementCases, fail as procurementError, type CaseRef, type ProcurementAction, type RfqRef } from "./procurement/cases.js";
import { asRecord, COSTS_KEY, REQUIREMENTS_KEY, projectRequirements, validTimestamp } from "./procurement/requirements.js";
import { missingBasis, type Source } from "./procurement/source-observation.js";
import { contentDigest, sha256Hex } from "../negotiation/jcs.js";
import { validateAcceptedNonbindingAgreement } from "../negotiation/domain/objects.js";
import { randomBytes as cryptoRandomBytes } from "node:crypto";
import { isDestinationType, isSessionDestinationType, isUrlDestinationType, type DestinationType } from "../handoff/destination.js";
import { ALIPAY_PRIVATE_DISPLAY_REQUIRED, isAlipayCollectionAgreement, isAlipayCollectionDestination } from "../handoff/alipay-collection.js";
import { uuidv7 } from "@earendil-works/pi-ai";

import {
  assertNorthboundContractValid,
  validateCommerceIntent,
  validateEffectiveAuthorization,
} from "../contracts/northbound-schema.js";
import { CatalogSourceError } from "../discovery/catalog-source/errors.js";
import type {
  BuyerFollowRecord,
  BuyerFollowUpdateGroup,
} from "../discovery/catalog-source/buyer-follows.js";
import { McpError } from "./errors.js";
import type { MerchantReplyExtensions } from "./a2a-merchant-extensions.js";
import type { BuyerFollowupView } from "./a2a-buyer-followups.js";
import { assertGenericA2AAcceptTerms, assertGenericA2AAgreement, assertNoAlipayAccept } from "./a2a-accept-terms.js";
import { parseAlipayQrAgreement, type AlipayQrAgreement, type AlipayQrView } from "../handoff/alipay-qr-request.js";
import {
  failedSearchDiagnostics,
  legacySearchDiagnostics,
  notSearchedDiagnostics,
  type NetworkSearchDiagnostics,
} from "./network-search.js";
import type { MerchantProductSummary } from "./product-summary.js";
import { TaskApprovalStore, type StoredAgreement, type StoredApproval, type StoredHandoffIntent, type StoredTask } from "./store.js";

export type BuyerAction =
  | "discover"
  | "inquiry_rfq"
  | "compare_offers"
  | "counter_offer"
  | "accept_nonbinding"
  | "handoff"
  | "payment";

/** M0 商家公开资料命中摘要（merchant-buddy 第 0 版 §4；工具返回大小控制，不含 faq/summary）。 */
export interface MerchantPublicationSummary {
  publication_id: string;
  /** 命中查询的商品名（商家声明）。 */
  title: string;
  source_kind: "merchant_declared";
  updated_at: string;
  published_at?: string;
  category?: string;
  shop_url?: string;
}

/** 离线态（与 merchant-index 同口径）：未设置按 fresh 处理（向后兼容）。 */
function agentIsFresh(record: MerchantRecord): boolean {
  const state = record.freshness_state;
  return state === undefined || (state !== "stale" && state !== "unreachable");
}

export interface MerchantRecord {
  merchant_id: string;
  name: string;
  verified: boolean;
  category?: string;
  region?: string;
  ucp_profile_url?: string;
  agent_card_url?: string;
  capabilities: string[];
  /**
   * 可实时询价（有可路由 Agent Card **且 agent 新鲜**，能力来自 Agent 侧）。
   * M0-only 商家恒 false；未设置时按既有链路处理（marketplace 等 legacy 索引
   * 不透出该字段）。
   */
  inquiry_available?: boolean;
  /**
   * Agent 新鲜度（catalog 读时按 last_seen_at + TTL 派生，见 WP6）：`stale`/
   * `unreachable` 表示商家服务可能已离线——不标"可实时询价"，但公开资料仍可查。
   * 未设置（旧 catalog / legacy 索引）按 fresh 处理，向后兼容。
   */
  freshness_state?: "fresh" | "stale" | "unreachable";
  /**
   * 记录仅来自 M0 商家公开资料（无 Agent/Listing 侧命中）——RFQ 硬门依据。
   * v1 商家同时命中公开资料时此字段保持 undefined（实时能力不被降级）。
   */
  source_kind?: "merchant_declared";
  /** M0 公开资料命中（可并列于 v1 Agent 能力；商家声明内容，不是 Kiwi 背书）。 */
  publications?: MerchantPublicationSummary[];
  /** 该商家匹配查询的商品 SKU（marketplace 商品 FTS 路由），供 RFQ 用商家自有 SKU。 */
  matching_skus?: string[];
  /** Catalog agent 记录 id（受控获取 WorkBuddy 访问配置时使用）。 */
  catalog_agent_id?: string;
  /**
   * Catalog 公开的访问能力投影（G1 §2.2）：存在即表示该商家经 WorkBuddy 网关
   * 暴露，出站请求必须带分享参数。**不含分享码本身**。
   */
  runtime_access?: {
    provider: "workbuddy";
    access_mode: "share_parameter";
    parameter_name: "sharecode";
    config_version: number;
    adapter_version: "workbuddy-share-v1";
    auth_mode: "signature";
  };
  /**
   * 目录公开的非凭据买家路由状态（新目录 + include=buyer_access）。
   *
   * 缺省（旧目录/旧记录）表示走既有 legacy 分流；`unknown` 必须 fail-closed；
   * `direct` 不是平台白名单验证，只是商家显式选择无分享码。
   */
  buyer_access?: {
    schema_version: 1;
    state: "relay" | "direct" | "unknown";
    source:
      | "merchant_setting"
      | "legacy_runtime_access"
      | "legacy_no_share_code"
      | "authorization_changed"
      | "agent_inactive";
    mode?: "auto" | "share_code" | "no_share_code";
    revision: number;
    updated_at?: string;
    platform_verification: "unverified";
  };
  /**
   * 配送时效摘要（商家按区域维护，如 `东北 3-4天；华北 1-2天`）。来自 listing
   * 的 commercial_hints.lead_time_hint；买家发现/选择时的重要指标。
   */
  delivery?: string;
  /**
   * 命中商品摘要（catalog listing 的真实字段投影，每商家≤
   * MAX_PRODUCTS_PER_MERCHANT 条）；宿主据此展示商品名/规格/商家资料价/起订量/
   * 交期。只有 listing 命中才有——仅 Agent/M0 公开资料的商家不设置（不补造）。
   */
  products?: MerchantProductSummary[];
}

export interface MerchantIndex {
  search(query: string, opts?: { category?: string; region?: string }): Promise<MerchantRecord[]>;
  /**
   * 可选：与 `search` 同源，但把**本次**查询的组件状态随结果返回——诊断不依赖
   * 可被并发搜索覆盖的实例级 `lastSearchNotes`（设计 v1.1 §17）。实现了本方法的
   * 索引由 service 优先使用；未实现时 service 回退到 `search` + `lastSearchNotes`
   * 并按保守口径汇总。
   *
   * 约定：全侧失败**不抛错**——失败/超时是必须如实上报的状态，由返回的
   * `diagnostics.status`/`result_state` 表达（`search` 保留原 fail-closed 抛错）。
   */
  searchWithDiagnostics?(
    query: string,
    opts?: { category?: string; region?: string },
  ): Promise<{ merchants: MerchantRecord[]; diagnostics: NetworkSearchDiagnostics }>;
  /**
   * 按 merchant_id 解析完整记录（含 agent_card_url / matching_skus）。requestQuotes
   * 在 intent query 文本搜索匹配不到商家时用此兜底——不依赖用户意图文本恰好命中
   * catalog 的 title/category LIKE（否则丢 agent_card_url → A2A 无法磋商）。
   */
  resolveById(merchantId: string): Promise<MerchantRecord | undefined>;
  /**
   * 可选：上一次 search 的非致命降级说明（如某数据来源暂不可用但其余来源
   * 仍返回了结果）。service 层拼进 kiwi_search 的 note，供宿主如实转述。
   */
  lastSearchNotes?(): string[];
}

/**
 * review P1-2（返修）：结构化权威报价事实——委托约束核验的唯一来源。
 * reply_text 正则/parseFloat 不是权威报价（格式可变、无单位/币种约束）。
 * money 一律安全整数 minor；quantity_value 为 KNP number>0（允许小数数量）。
 */
export interface CandidateQuoteItem {
  sku: string;
  quantity_value: number;
  quantity_unit?: string;
  unit_price_minor: number;
}
export interface CandidateQuoteTerms {
  currency: string;
  items: CandidateQuoteItem[];
  total_price_minor: number;
}

export interface QuoteCandidateInput {
  merchant_id: string;
  status: "succeeded" | "failed";
  /** 结构化报价（KNP offer terms 投影）；缺失时带约束的 accept fail-closed。 */
  terms?: CandidateQuoteTerms;
  provenance?: {
    merchant_reply_id?: string;
    negotiation_id?: string;
    offer_id?: string;
    source?: string;
    /** 商家原回复文本（真实报价/库存/交付事实），用于 kiwi_get_task 展示。 */
    reply_text?: string;
    /** 会话 buyer_token（作用域限该会话），供磋商复用；最小披露。 */
    buyer_token?: string;
    /** 该商家实际报价的 SKU（磋商 proposal 复用）。 */
    sku?: string;
    /** A2A 磋商端点（agent card JSONRPC url），供 A2ANegotiator 复用。 */
    a2a_endpoint?: string;
    /** Actual merchant reply action; persisted for restart-safe acceptance. */
    latest_offer_type?: "offer" | "conditional_offer" | "counter_offer";
    /** Exact merchant terms used to compute latest_terms_digest. */
    latest_agreed_terms?: Record<string, unknown>;
    latest_terms_digest?: string;
  };
  failure?: { classification: string; retryable: boolean; detail?: string };
}

import type { ProtocolTaskContext } from "./protocol-recovery.js";

export interface QuoteFetcher {
  requestQuotes(intent: Record<string, unknown>, merchants: MerchantRecord[], context?: ProtocolTaskContext): Promise<QuoteCandidateInput[]>;
  recoverQuotes?: (context: ProtocolTaskContext, observe?: ReadonlySet<string>) => Promise<QuoteCandidateInput[]>;
  /**
   * 买家识别与交易回执 · K2：按本店授权查询上次已发报价（可选能力；
   * 生产实现 A2AQuoteFetcher）。返回 unavailable 时调用方退回澄清。
   */
  queryQuoteHistory?: (
    merchant: MerchantRecord,
    input: { skus?: string[]; limit?: number; context?: ProtocolTaskContext },
  ) => Promise<import("./a2a-quote-history.js").QuoteHistoryResult>;
}

/**
 * 买家关注执行 seam（M4 拉取式订阅，merchant-buddy 第 0 版设计 §4/§2 买家
 * 路径 3-5）。生产实现是 discovery/catalog-source 的 BuyerFollowsSource
 * （catalog 账号会话认证）；未注入时关注工具返回"需要先在 Kiwi 目录登录"
 * 的可解释引导（fail-closed，不伪造买家身份）。
 */
export interface BuyerFollowsClient {
  follow(
    merchantId: string,
    opts?: { category?: string; consent_version?: string },
  ): Promise<{ follow: BuyerFollowRecord; created: boolean }>;
  unfollow(merchantId: string): Promise<{ merchant_id: string; following: false }>;
  listFollows(): Promise<BuyerFollowRecord[]>;
  /** 仅响应买家主动查询；水位语义在上游（返回什么再推进 last_seen_at）。 */
  getUpdates(watermarks?: Record<string, string>): Promise<BuyerFollowUpdateGroup[]>;
}
export type { BuyerFollowRecord, BuyerFollowUpdateGroup };

export interface MerchantOffer {
  /** 该报价所属的候选（用于回写候选条款）。 */
  candidate_id: string;
  /** 商家最近一条 offer-like 的 offer_id（accept 时原样回传）。 */
  offer_id: string;
  /** 商家回复类型；只有 conditional_offer 能被商家 accept。 */
  offer_type: "offer" | "conditional_offer";
  /** 商家最近一条回复的 message_id（accept 的 in_reply_to）。 */
  reply_message_id: string;
  /** 结构化显示条款（`_quote_terms` 形状，供 get_task / 界面展示）。 */
  terms: Record<string, unknown>;
  /** 商家可复算的 agreed terms 原文（accept 的 terms_digest 输入）。 */
  agreed_terms: Record<string, unknown>;
  terms_digest: string;
  reply_text: string;
}

export interface NegotiationStep {
  round: number;
  action: "counter_offer" | "clarification";
  summary: string;
  /** clarification 的结构化问题（field/reason）；商家按字段应答。 */
  questions?: { field: string; reason?: string }[];
  /** 本次还价的结构化目标单价（minor）；无目标价时缺省。 */
  target_unit_price_minor?: number;
  /** 商家对本次还价的回复（真实文本），供 kiwi_get_task 展示。 */
  reply?: string;
  /** 非绑定建议与商家事实的历史快照，不参与报价和接受。 */
  merchant_extensions?: MerchantReplyExtensions & { candidate_id: string };
  /** 商家回复中的最新 offer-like 事实；用于刷新候选条款与 accept 绑定。 */
  merchant_offer?: MerchantOffer;
}

export interface Negotiator {
  readFollowup?(candidate: Record<string, unknown>, caseRef: string): Promise<BuyerFollowupView | undefined>;
  recoverNegotiation?(
    intent: Record<string, unknown>, step: NegotiationStep, candidate: Record<string, unknown>, context: ProtocolTaskContext,
  ): Promise<NegotiationStep | undefined>;
  negotiate(
    taskId: string,
    intent: Record<string, unknown>,
    current: NegotiationStep,
    candidates: Array<Record<string, unknown>>,
    context?: ProtocolTaskContext,
  ): Promise<NegotiationStep>;
  /**
   * 向商家发送 accept_nonbinding，返回商家产出的 agreement artifact。
   * 非 A2A 候选（无 merchant 端点/最新 offer）不实现此方法，accept 保持本地。
   */
  acceptNonbinding?(input: {
    taskId: string;
    candidate: Record<string, unknown>;
    summary?: string;
    context?: ProtocolTaskContext;
  }): Promise<{ agreement: Record<string, unknown>; receiptBinding?: string }>;
  requestAlipayQr?(endpoint: string, agreement: AlipayQrAgreement): Promise<AlipayQrView>;
}

export interface KiwiBuyerServiceOptions {
  /**
   * 买家识别与交易回执 · K5/K6：向 Catalog 上报买方侧事实的投递通道。
   * 协议成功提交（含有效 merchant_agreement）后上报“已接受并提交”；
   * 实际生成 handoff_ref 后上报“已生成交接记录”。纯本地候选、待审批与
   * 被拒路径不入队。
   */
  commerceReceipts?: {
    dispatcher: import("../commerce/receipt/dispatcher.js").ReceiptDispatcher;
    /** 本次磋商凭据的 thumbprint（与商家记录的已验签身份同口径）。 */
    binding: string;
  };
  store: TaskApprovalStore;
  principal: string;
  buyerAgentId: string;
  sessionId: string;
  /** HMAC-derived opaque owner for this local buyer session. */
  sessionOwner?: string;
  /** 冻结的 DelegationPolicy（已通过 schema 校验）。 */
  delegationPolicy: Record<string, unknown>;
  merchantIndex?: MerchantIndex;
  quoteFetcher?: QuoteFetcher;
  negotiator?: Negotiator;
  /** 买家关注 seam（M4）；缺省时关注工具返回可解释登录引导。 */
  followsClient?: BuyerFollowsClient;
  /**
   * 可选：对 stale 的 WorkBuddy 商家做一次按需唤醒探测。
   * 探测只负责发公开 GET；是否恢复在线仍由 catalog 里的商家心跳决定。
   */
  staleWake?: (merchant: MerchantRecord) => Promise<boolean>;
  staleWakeTimeoutMs?: number;
  now?: () => string;
}

export interface AuthorizationRecord {
  authorization_id: string;
  action: BuyerAction;
  subject: {
    buyer_agent_id: string;
    session_id: string;
    delegation_id: string;
    expires_at: string;
  };
  layers: Record<string, { status: "allowed" | "denied"; reason?: string }>;
  effective_decision: "granted" | "denied";
  approval_id?: string;
  expires_at: string;
  decided_at: string;
}

interface DelegationPolicyLike {
  policy_id: string;
  expires_at: string;
  actions: Record<string, { mode: "auto" | "ask" | "never"; note?: string }>;
  limits?: {
    max_total_price?: { currency: string; amount_minor: number };
    max_unit_price?: { currency: string; amount_minor: number };
    max_quantity?: { value: number; unit: string };
    max_rounds?: number;
    allowed_merchants?: string[];
    allowed_currencies?: string[];
    deadline?: string;
  };
}

const HANDOFF_INTENT_VERSION = "1";

/** 深冻结（plain JSON）：保证授权与摘要使用同一不可变快照。 */
function deepFreezePlain<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreezePlain((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function utcNow(): string {
  return new Date().toISOString();
}

function policyActionMode(policy: DelegationPolicyLike, action: string): "auto" | "ask" | "never" {
  return policy.actions[action]?.mode ?? "never";
}

/**
 * 从自然语言 summary 推断澄清字段：MCP 契约已冻结（只传 summary），但商家
 * 需要知道"问的是交期还是库存"才能按字段作答。只做保守关键词映射；识别
 * 不到的落 general，由商家回通用说明。
 */
function inferClarificationFields(summary: string): { field: string; reason: string }[] {
  const fields: string[] = [];
  // 常见中文问法（“7天到中国”“几天能到”“X 天内发货”）未必带“交期/送达”
  // 字样；只靠 word 列表会把交期问题误判成 general，商家只能回通用文案。
  if (
    /交期|发货|多久|送达|到货|几天|多少天|多少日|(?:[一二两三四五六七八九十]|\d+)\s*(?:个)?\s*(?:工作日|天|日)\s*(?:内|以内|到|到达|送到|送达|发到|发货|到货)?|跨境|清关|delivery|eta|ship|lead.?time|arrive/i.test(
      summary,
    )
  ) {
    fields.push("delivery");
  }
  if (/库存|现货|有货|stock|inventory|availability/i.test(summary)) fields.push("stock");
  if (/价格|优惠|便宜|折扣|降价|price|discount/i.test(summary)) fields.push("price");
  if (/型号|规格|替代|其他款|alternatives?|model|spec|sku/i.test(summary)) fields.push("alternatives");
  const unique = Array.from(new Set(fields));
  return unique.length > 0
    ? unique.map((field) => ({ field, reason: summary }))
    : [{ field: "general", reason: summary }];
}

/**
 * clarification 问题归一：调用方可传结构化 questions；未传时从 summary 推断
 * 字段（协议要求至少一个问题）。field 去空白、空值拒绝，不全信调用方输入。
 */
function normalizeClarificationQuestions(
  input: { field: string; reason?: string }[] | undefined,
  summary: string,
): { field: string; reason?: string }[] {
  const raw = input !== undefined && input.length > 0 ? input : inferClarificationFields(summary);
  return raw.map((question, index) => {
    const field = typeof question.field === "string" ? question.field.trim() : "";
    if (field === "") {
      throw new McpError("invalid_params", `clarification questions[${index}].field must be non-empty`);
    }
    const reason = typeof question.reason === "string" ? question.reason.trim() : "";
    return reason === "" ? { field } : { field, reason };
  });
}

/** 明确指定的单品 SKU；缺失/空白时返回 undefined（模糊需求允许商家选品）。 */
function explicitIntentItemSku(intent: Record<string, unknown>): string | undefined {
  const items = intent.items;
  if (!Array.isArray(items) || items.length === 0) return undefined;
  const first = items[0];
  if (typeof first !== "object" || first === null) return undefined;
  const sku = (first as Record<string, unknown>).sku;
  return typeof sku === "string" && sku.trim() !== "" ? sku : undefined;
}

function withHistorySku(intent: Record<string, unknown>, sku: string): Record<string, unknown> {
  const items = intent.items;
  if (!Array.isArray(items) || items.length === 0) return intent;
  return { ...intent, items: [{ ...items[0], sku }, ...items.slice(1)] };
}

interface QuoteRequestInput {
  intent: Record<string, unknown>;
  idempotency_key?: string;
  merchant_ids?: string[];
  /** Resolve the previous quote's SKU only when the caller supplies no SKU. */
  reuse_history?: boolean;
  beforeSend?: () => void;
}

/** 明确 SKU 的报价必须只包含该 SKU；商家换品/混入其他商品时拒绝接纳。 */
function rejectQuoteForOtherSku(
  result: QuoteCandidateInput,
  explicitSku: string | undefined,
): QuoteCandidateInput {
  if (explicitSku === undefined || result.status !== "succeeded") return result;
  const rawItems = result.terms?.items;
  const items = Array.isArray(rawItems) ? rawItems : [];
  const skus = items
    .map((item) => item.sku)
    .filter((sku): sku is string => typeof sku === "string" && sku !== "");
  if (items.length > 0 && skus.length === items.length && skus.every((sku) => sku === explicitSku)) {
    return result;
  }
  return {
    merchant_id: result.merchant_id,
    status: "failed",
    failure: {
      classification: "protocol_error",
      retryable: false,
      detail: "merchant quote SKU does not match explicit intent SKU",
    },
  };
}

function quoteCandidateUnconfirmed(candidate: Record<string, unknown>): boolean {
  const failure = candidate.failure as { classification?: unknown; retryable?: unknown } | undefined;
  return candidate.status === "pending" || (candidate.status === "failed" &&
    failure?.classification === "protocol_error" && failure.retryable === false);
}

/** 候选当前可接受的条款摘要：优先商家最新 agreed terms，其次旧候选快照。 */
function acceptedTermsDigest(candidate: Record<string, unknown>): string {
  const provenance = (candidate.provenance as Record<string, unknown> | undefined) ?? {};
  return typeof provenance.latest_terms_digest === "string"
    ? provenance.latest_terms_digest
    : contentDigest(candidate);
}

/** review P1-2：宽容 JSON 解析（非 JSON 返回 undefined，不抛）。 */
function safeParseJson(text: string | undefined): Record<string, unknown> {
  if (text === undefined || text === "") return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class KiwiBuyerService {
  private readonly store: TaskApprovalStore;
  private readonly principal: string;
  private readonly buyerAgentId: string;
  private readonly sessionId: string;
  private readonly ownerHash: string;
  private readonly policySnapshot: DelegationPolicyLike;
  private readonly policyDigest: string;
  /** 兼容既有内部读取点：一律指向已冻结快照，不再暴露可变原对象。 */
  private get policy(): DelegationPolicyLike {
    return this.policySnapshot;
  }
  private readonly merchantIndex?: MerchantIndex;
  private readonly quoteFetcher?: QuoteFetcher;
  private readonly negotiator?: Negotiator;
  private readonly followsClient?: BuyerFollowsClient;
  private readonly commerceReceipts?: KiwiBuyerServiceOptions["commerceReceipts"];
  private readonly staleWake?: (merchant: MerchantRecord) => Promise<boolean>;
  private readonly staleWakeTimeoutMs: number;
  private readonly wakeAttemptAt = new Map<string, number>();
  private readonly wakeInFlight = new Map<string, Promise<boolean>>();
  private readonly now: () => string;
  private procurement?: ProcurementCases;

  constructor(options: KiwiBuyerServiceOptions) {
    this.store = options.store;
    this.principal = options.principal;
    this.buyerAgentId = options.buyerAgentId;
    this.sessionId = options.sessionId;
    // No token/subscription means a fresh, random, non-recoverable owner.
    // Never derive this from the caller-controlled session label.
    this.ownerHash = options.sessionOwner ?? `ephemeral:${cryptoRandomBytes(32).toString("hex")}`;
    const clock = options.now ?? utcNow;
    this.now = () => new Date(Date.parse(clock())).toISOString();
    // A 卡：授权与摘要必须使用同一份 deep-clone/deep-freeze 的 plain-JSON 快照，
    // 避免"原对象被就地改写、摘要仍是旧值"的漂移。
    this.policySnapshot = deepFreezePlain(
      JSON.parse(JSON.stringify((options.delegationPolicy ?? {}) as Record<string, unknown>)),
    ) as unknown as DelegationPolicyLike;
    this.policyDigest = contentDigest(this.policySnapshot);
    this.merchantIndex = options.merchantIndex;
    this.quoteFetcher = options.quoteFetcher;
    this.negotiator = options.negotiator;
    this.commerceReceipts = options.commerceReceipts;
    this.followsClient = options.followsClient;
    this.staleWake = options.staleWake;
    this.staleWakeTimeoutMs = options.staleWakeTimeoutMs ?? 5000;
  }

  companyProcurement(captureRoot?: string): ProcurementCases {
    this.procurement ??= new ProcurementCases(this.store.openProcurementStore(), `company-procurement-v1:${this.ownerHash}`, {
      now: this.now,
      captureRoot,
      coverage: async query => {
        const status = (await this.search({ query })).network_search.status;
        return status === "searching" ? "partial" : status;
      },
      candidate: (task, id) => this.taskFor(task) === undefined ? undefined :
        this.store.listCandidates(task).find(candidate => id === undefined || candidate.candidate_id === id),
      discover: async (query, merchantId, sku) => {
        const result = await this.search({ query });
        const merchant = result.merchants.find(record => record.merchant_id === merchantId);
        const listing = merchant?.products?.find(product => product.listing_id === sku || product.attributes?.sku === sku);
        const available = merchant?.matching_skus?.includes(sku) || listing !== undefined;
        const model = listing?.attributes?.model ?? listing?.attributes?.model_number;
        return { coverage: result.network_search.status === "searching" ? "partial" : result.network_search.status,
          match: merchant && available ? { name: merchant.name, inquiry_available: merchant.inquiry_available,
            product: typeof model === "string" ? { model } : undefined } : undefined };
      },
    });
    return this.procurement;
  }

  private procurementMode(action: ProcurementAction["operation"], merchant: string, allowAsk: boolean) {
    const mode = this.policy.actions[action === "rfq" ? "inquiry_rfq" : action]?.mode;
    const allowed = this.policy.limits?.allowed_merchants;
    this.assertPolicyActive(Date.parse(this.now()));
    if (mode === "never" || (allowed?.length && !allowed.includes(merchant))) {
      throw new McpError("delegation_denied", "Procurement action is outside the delegation");
    }
    return allowAsk && mode === "auto";
  }

  async requestProcurementQuotes(input: QuoteRequestInput & { procurement_ref: RfqRef; approval_id?: string; idempotency_key: string }) {
    const cases = this.companyProcurement();
    const ref = input.procurement_ref;
    const historical = cases.getCase(ref.case_id, ref.revision);
    const source = historical.sources.find(entry => entry.id === ref.source_binding_id);
    if (source?.channel !== "kiwi" || !source.merchant_id || source.inquiry_available !== true || input.merchant_ids?.length !== 1 ||
        input.merchant_ids[0] !== source.merchant_id) procurementError("RFQ_REQUIRES_ONE_DISCOVERED_KIWI_MERCHANT");
    const merchant = source.merchant_id;
    const { basis } = historical;
    const items = Array.isArray(input.intent.items) ? input.intent.items : [];
    const item = asRecord(items[0]);
    const quantity = asRecord(item.quantity);
    if (items.length !== 1 || item.sku !== source.variant || quantity.value !== basis.quantity || quantity.unit !== basis.unit ||
        missingBasis(basis).length || typeof item.query !== "string" || !item.query.trim() || item.query.length > 128) procurementError("RFQ_BASIS_MISMATCH");
    const projection = projectRequirements(basis);
    const intent = { intent_id: input.intent.intent_id, intent_type: input.intent.intent_type,
      items: [{ query: item.query, sku: source.variant, quantity: { value: basis.quantity, unit: basis.unit } }],
      constraints: { deadline: basis.delivery_before, currency: "CNY", [REQUIREMENTS_KEY]: projection } };
    const invalid = validateCommerceIntent(intent);
    if (invalid.length) procurementError(invalid.join("; "));
    const maxQuantity = this.policy.limits?.max_quantity;
    const auto = this.policy.policy_id !== "dp-default" && this.policy.actions.inquiry_rfq?.mode === "auto" && !ref.replaces_source_id;
    const sourceKey = contentDigest([merchant, source.variant, historical.basis_digest]);
    const payload = { ref, merchant, intent, requested_intent_digest: contentDigest(input.intent), source_key: sourceKey, ...(ref.replaces_source_id ? { replaces_source_id: ref.replaces_source_id } : {}) };
    const nativeKey = `company-rfq-${contentDigest([ref.case_id, input.idempotency_key])}`;
    const guarded = cases.bindAction({ case_ref: ref, operation: "rfq", request_id: input.idempotency_key,
      payload, approval_id: input.approval_id, auto,
      rfqTaskMissing: () => !this.store.findTaskByIdempotencyKey(this.ownerHash, nativeKey),
      validate: (current, resumingId) => {
        this.procurementMode("rfq", merchant, true);
        if (maxQuantity && (maxQuantity.unit !== basis.unit || (basis.quantity ?? Infinity) > maxQuantity.value)) {
          throw new McpError("delegation_denied", "Procurement quantity exceeds delegation");
        }
        if (this.policy.limits?.allowed_currencies?.length && !this.policy.limits.allowed_currencies.includes("CNY")) {
          throw new McpError("delegation_denied", "CNY is outside the delegation");
        }
        if (source.basis_digest !== current.basis_digest) procurementError("SOURCE_BASIS_CHANGED");
        const count = cases.followupCount(current.id, sourceKey, "rfq", resumingId);
        if (!ref.replaces_source_id) {
          if (source.task_id || count > 0) procurementError("USE_TARGETED_REQUOTE");
          return;
        }
        const old = current.sources.find(entry => entry.id === ref.replaces_source_id);
        if (!old?.task_id || old.merchant_id !== merchant || old.variant !== source.variant || old.basis_digest !== current.basis_digest ||
            current.sources.some(entry => entry.replaces_source_id === old.id)) procurementError("REQUOTE_BINDING_MISMATCH");
        if (count >= Math.min(3, 1 + (this.policy.limits?.max_rounds ?? 2))) procurementError("REQUOTE_LIMIT");
        if (current.sources.length >= 20) procurementError("SOURCE_LIMIT");
      } });
    const action = guarded.action;
    if (action.status === "DONE") return action.result;
    if (action.status === "PENDING" || action.status === "APPROVED") return this.actionApproval(action);
    if (action.status === "REVOKED") procurementError("PROCUREMENT_APPROVAL_REVOKED: submit a new request for approval");
    const boundSource: Source = ref.replaces_source_id ? { ...source,
      id: `source-${action.id}`, replaces_source_id: ref.replaces_source_id, task_id: undefined, candidate_id: undefined } : source;
    const result = await this.requestQuotes({ intent, merchant_ids: [merchant], idempotency_key: nativeKey, beforeSend: () => cases.assertDispatchable(action.id) });
    const candidates = Array.isArray(result.task.candidates) ? result.task.candidates.map(asRecord) : [];
    const candidate = candidates.find(entry => entry.status === "succeeded" && entry.merchant_id === merchant);
    const taskId = String(result.task.task_id);
    const status = result.task.status === "in_progress" ? "UNKNOWN" : "DONE";
    // A concurrent reader may see the reserved task before its creator sends.
    // Do not change the action or case revision underneath that sender.
    if (!result.created && status === "UNKNOWN") return { ...result, task_id: taskId, action_id: action.id, status };
    return cases.completeAction(action.id, status, { ...result, task_id: taskId, action_id: action.id, status },
      candidate || !ref.replaces_source_id ? { source: boundSource, task_id: taskId, candidate_id: typeof candidate?.candidate_id === "string" ? candidate.candidate_id : undefined } : undefined);
  }

  private actionApproval(action: ProcurementAction) {
    return { approval_required: { approval_id: action.id }, operation: action.operation, payload: action.payload, expires_at: action.expires_at };
  }

  async negotiateProcurement(input: {
    request_id: string; task_id: string; candidate_id: string; expected_offer_digest: string;
    action: "clarification" | "counter_offer"; comparison_ref: { comparison_id: string; revision: number };
    questions?: { field: string; reason?: string }[]; target_unit_price?: { currency: "CNY"; amount_minor: number; basis: "net" | "gross" };
    approval_id?: string;
  }) {
    const cases = this.companyProcurement();
    const { snapshot } = cases.getComparison(input.comparison_ref.comparison_id, input.comparison_ref.revision);
    const ref: CaseRef = { case_id: snapshot.case_id, revision: snapshot.case_revision };
    const historical = cases.getCase(ref.case_id, ref.revision);
    const source = historical.sources.find(entry => entry.channel === "kiwi" && entry.task_id === input.task_id && entry.candidate_id === input.candidate_id);
    const row = snapshot.data.rows.find(entry => entry.source_id === source?.id);
    const { approval_id: _approval, ...payloadInput } = input;
    if (!source?.merchant_id || row?.offer_digest !== input.expected_offer_digest || row.price_kind !== "KNP_OFFER")
      procurementError("TARGET_REQUIRED_OR_OFFER_CHANGED");
    const merchant = source.merchant_id;
    // Only fields validated against the snapshot may cross the merchant boundary.
    // Keep the original request in the local approval and idempotency record.
    const questions = input.questions?.map(({ field }) => ({ field }));
    const target = input.target_unit_price;
    const payload = { ...payloadInput, ref, source_key: contentDigest([merchant, source.variant, historical.basis_digest]),
      merchant_id: merchant, proposed_terms: target ? { items: [{ sku: source.variant, quantity: { value: historical.basis.quantity, unit: historical.basis.unit },
        unit_price: { currency: target.currency, amount_minor: target.amount_minor, basis: target.basis } }] } : undefined };
    const guarded = cases.bindAction({ case_ref: ref, operation: input.action, request_id: input.request_id,
      payload, approval_id: input.approval_id, auto: this.policy.policy_id !== "dp-default" && this.policy.actions[input.action]?.mode === "auto" &&
        (input.action === "counter_offer" || input.questions?.every(question => !question.reason) === true), validate: current => {
        this.procurementMode(input.action, merchant, true);
        const candidate = this.store.listCandidates(input.task_id).find(entry => entry.candidate_id === input.candidate_id);
        const provenance = asRecord(candidate?.provenance);
        const terms = asRecord(provenance.latest_agreed_terms);
        const costs = asRecord(asRecord(terms.price_terms)[COSTS_KEY]);
        if (!this.taskFor(input.task_id) || !this.negotiator || current.basis_digest !== snapshot.basis_digest ||
            candidate?.status !== "succeeded" || provenance.latest_terms_digest !== input.expected_offer_digest ||
            !validTimestamp(terms.valid_until) || Date.parse(terms.valid_until) <= Date.parse(this.now())) procurementError("CURRENT_OFFER_REQUIRED");
        if (input.action === "counter_offer" && (!target || costs.native_basis !== target.basis)) procurementError("EXPLICIT_PRICE_BASIS_REQUIRED");
        if (input.action === "clarification" && (!questions?.length || questions.some(question => !row.questions.some(draft => draft.field === question.field))))
          procurementError("BOUND_QUESTIONS_REQUIRED");
        if (cases.actions(current.id).some(action => action.request_id !== input.request_id &&
            action.payload.task_id === input.task_id && (action.status === "UNKNOWN" || action.status === "IN_FLIGHT")))
          procurementError("RECONCILE_PREVIOUS_ACTION");
      } });
    const { action } = guarded;
    if (action.status === "DONE") return action.result;
    if (action.status === "PENDING" || action.status === "APPROVED") return this.actionApproval(action);
    const summary = input.action === "clarification" ? "请核对当前报价中的以下条件。" : `目标商品单价 CNY ${target!.amount_minor} 分（${target!.basis}）`;
    try {
      if (!guarded.dispatch) {
        const task = this.taskFor(input.task_id);
        const candidate = task && this.store.listCandidates(input.task_id).find(entry => entry.candidate_id === input.candidate_id);
        if (!action.round || !task || !candidate || !this.negotiator?.recoverNegotiation) {
          return action.result ?? { action_id: action.id, status: "UNKNOWN" };
        }
        const taskBody = this.decodeTask(task);
        const stored = (Array.isArray(taskBody.steps) ? taskBody.steps as NegotiationStep[] : [])
          .find(step => step.action === input.action && step.round === action.round);
        if (stored?.reply) return cases.completeAction(action.id, "DONE", { task: taskBody, step: stored, action_id: action.id, status: "DONE" });
        const step = await this.negotiator.recoverNegotiation(asRecord(taskBody.intent),
          { action: input.action, round: action.round, summary, questions }, candidate, this.protocolContext(task));
        if (!step) return action.result ?? { action_id: action.id, status: "UNKNOWN" };
        const result = this.recordNegotiationStep(task.task_id, step, input.action, action.round, input.expected_offer_digest);
        return cases.completeAction(action.id, "DONE", { ...result, action_id: action.id, status: "DONE" });
      }
      const result = await this.negotiate({ task_id: input.task_id, action: input.action, candidate_id: input.candidate_id,
        summary, questions, target_unit_price: target, procurement_price_basis: target?.basis,
        expected_offer_digest: input.expected_offer_digest, onReserved: round => cases.setActionRound(action.id, round),
        beforeSend: () => cases.assertDispatchable(action.id) });
      const status = result.step.reply || result.step.merchant_offer ? "DONE" : "UNKNOWN";
      return cases.completeAction(action.id, status, { ...result, action_id: action.id, status });
    } catch (error) {
      cases.completeAction(action.id, "UNKNOWN", { action_id: action.id, status: "UNKNOWN" });
      throw error;
    }
  }

  /**
   * Per-merchant singleflight + 60s cooldown. The probe never updates catalog
   * state; only a subsequent catalog read showing a merchant heartbeat may
   * allow the quote.
   */
  private taskFor(taskId: string): StoredTask | undefined {
    return this.store.getTask(taskId, this.ownerHash);
  }

  private approvalFor(approvalId: string): StoredApproval | undefined {
    return this.store.getApproval(approvalId, this.ownerHash);
  }

  private agreementFor(agreementId: string): StoredAgreement | undefined {
    return this.store.getAgreement(agreementId, this.ownerHash);
  }

  private handoffFor(intentDigest: string): StoredHandoffIntent | undefined {
    return this.store.getHandoffIntent(intentDigest, this.ownerHash);
  }

  private approvalsForTask(taskId: string): StoredApproval[] {
    return this.store.listApprovalsByTask(taskId, this.ownerHash);
  }

  private async tryStaleWake(record: MerchantRecord): Promise<boolean> {
    if (this.staleWake === undefined || record.agent_card_url === undefined) return false;
    const id = record.merchant_id;
    const existing = this.wakeInFlight.get(id);
    if (existing !== undefined) return existing;
    const nowMs = Date.parse(this.now());
    const last = this.wakeAttemptAt.get(id);
    if (last !== undefined && Number.isFinite(nowMs) && nowMs - last < 60_000) return false;
    this.wakeAttemptAt.set(id, nowMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async (): Promise<boolean> => {
      try {
        const timeout = new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), this.staleWakeTimeoutMs);
        });
        const result = await Promise.race([
          this.staleWake!(record).then((value) => value === true).catch(() => false),
          timeout,
        ]);
        return result;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    this.wakeInFlight.set(id, work);
    try {
      return await work;
    } finally {
      this.wakeInFlight.delete(id);
    }
  }

  /**
   * Wake at most three stale WorkBuddy merchants per search, concurrently.
   * The catalog is re-read per merchant so only a real heartbeat can make the
   * returned projection fresh; the probe itself never mutates status.
   */
  private async refreshStaleMerchants(merchants: MerchantRecord[]): Promise<MerchantRecord[]> {
    const index = this.merchantIndex;
    if (index === undefined || this.staleWake === undefined) return merchants;
    const stale = merchants
      .map((merchant, indexInList) => ({ merchant, indexInList }))
      .filter(({ merchant }) => !agentIsFresh(merchant) && merchant.agent_card_url !== undefined)
      .slice(0, 3);
    if (stale.length === 0) return merchants;
    const refreshed = await Promise.all(
      stale.map(async ({ merchant, indexInList }) => {
        const sent = await this.tryStaleWake(merchant);
        if (!sent) return undefined;
        const fresh = await index.resolveById(merchant.merchant_id).catch(() => undefined);
        return fresh !== undefined && agentIsFresh(fresh)
          ? { indexInList, merchant: fresh }
          : undefined;
      }),
    );
    if (refreshed.every((entry) => entry === undefined)) return merchants;
    const next = [...merchants];
    for (const entry of refreshed) if (entry !== undefined) next[entry.indexInList] = entry.merchant;
    return next;
  }

  // ---- Northbound：kiwi_search ----------------------------------------------

  async search(input: {
    query: string;
    category?: string;
    /** @deprecated Accepted for older hosts. Kiwi Network discovery is global. */
    region?: string;
  }): Promise<{
    merchants: MerchantRecord[];
    note?: string;
    /** Network 一路的结构化查询状态（双来源搜索设计 v1.1 §17）；互联网一路由宿主自答。 */
    network_search: NetworkSearchDiagnostics;
  }> {
    const index = this.merchantIndex;
    if (index === undefined) {
      return {
        merchants: [],
        note: "merchant index not wired; discovery pending",
        network_search: notSearchedDiagnostics(),
      };
    }
    const searchedAt = this.now();
    try {
      if (index.searchWithDiagnostics !== undefined) {
        const { merchants, diagnostics } = await index.searchWithDiagnostics(input.query, {
          category: input.category,
        });
        // 单侧降级/离线说明如实标注；不静默、不补全。
        return {
          merchants: await this.refreshStaleMerchants(merchants),
          ...(diagnostics.notes.length > 0 ? { note: diagnostics.notes.join("；") } : {}),
          network_search: diagnostics,
        };
      }
      // 旧版/第三方索引：只有 merchants + 实例级 lastSearchNotes（可被并发覆盖）。
      const merchants = await index.search(input.query, {
        category: input.category,
      });
      const notes = index.lastSearchNotes?.() ?? [];
      const diagnostics = legacySearchDiagnostics({
        candidateCount: merchants.length,
        searchedAt,
        notes,
      });
      return {
        merchants: await this.refreshStaleMerchants(merchants),
        ...(notes.length > 0 ? { note: notes.join("；") } : {}),
        network_search: diagnostics,
      };
    } catch (error) {
      // 目录不可达/查询失败：如实报错，不编造商家、也不表述为无匹配。
      const note = `merchant index unreachable: ${error instanceof Error ? error.message : String(error)}`;
      return {
        merchants: [],
        note,
        network_search: failedSearchDiagnostics({ searchedAt, error, note }),
      };
    }
  }

  // ---- Northbound：买家关注（M4 拉取式订阅）-----------------------------------

  /**
   * 显式关注一个商家。仅买家主动调用本方法构成订阅——搜索/浏览/询价不产生
   * 关注行（上游同样只认显式 PUT）。
   */
  async followMerchant(input: {
    merchant_id: string;
    category?: string;
    consent_version?: string;
  }): Promise<{ follow: BuyerFollowRecord; created: boolean }> {
    const merchantId = this.requireMerchantId(input.merchant_id);
    return this.withFollows((client) =>
      client.follow(merchantId, {
        ...(input.category !== undefined ? { category: input.category } : {}),
        ...(input.consent_version !== undefined ? { consent_version: input.consent_version } : {}),
      }),
    );
  }

  /** 取消关注（幂等）；取消后不再出现在关注列表与更新里。 */
  async unfollowMerchant(input: {
    merchant_id: string;
  }): Promise<{ merchant_id: string; following: false }> {
    const merchantId = this.requireMerchantId(input.merchant_id);
    return this.withFollows((client) => client.unfollow(merchantId));
  }

  /** 我的活跃关注列表（买家管理面）。 */
  async listFollows(): Promise<{ follows: BuyerFollowRecord[] }> {
    const follows = await this.withFollows((client) => client.listFollows());
    return { follows };
  }

  /** 主动拉取关注更新（仅响应买家主动询问；事件仅为商家公开动态）。 */
  async getFollowUpdates(watermarks?: Record<string, string>): Promise<{ updates: BuyerFollowUpdateGroup[] }> {
    const updates = await this.withFollows((client) => client.getUpdates(watermarks));
    return { updates };
  }

  private requireMerchantId(raw: string): string {
    const merchantId = String(raw ?? "").trim();
    if (merchantId === "") {
      throw new McpError("invalid_params", "merchant_id 必须是非空字符串");
    }
    return merchantId;
  }

  /**
   * 关注 seam 统一入口：未配置会话 → 可解释登录引导（fail-closed，不伪造
   * 买家身份）；catalog 拒绝会话（401/403）→ 引导重新登录。
   */
  private async withFollows<T>(work: (client: BuyerFollowsClient) => Promise<T>): Promise<T> {
    const client = this.followsClient;
    if (client === undefined) {
      throw new McpError(
        "invalid_request",
        "未配置 Kiwi 目录买家会话：买家关注功能需要先在 Kiwi 目录登录" +
          "（部署方配置 KIWI_CATALOG_SESSION / --catalog-session 后重试）",
      );
    }
    try {
      return await work(client);
    } catch (error) {
      if (error instanceof CatalogSourceError && error.code === "session_rejected") {
        throw new McpError(
          "invalid_request",
          "Kiwi 目录买家会话已过期或无效：请重新登录 Kiwi 目录后重试",
        );
      }
      throw error;
    }
  }

  // ---- Northbound：kiwi_request_quotes --------------------------------------

  async requestQuotes(input: QuoteRequestInput): Promise<{ task: Record<string, unknown>; created: boolean; reused_history?: Record<string, unknown> }> {
    const useHistory = input.reuse_history === true && explicitIntentItemSku(input.intent) === undefined;
    const merchants = input.merchant_ids ?? [];
    if (merchants.length === 0) {
      throw new McpError("clarification_needed", "发起询价需要至少指定一个商家；请先从搜索结果中选择可实时询价的商家。", {
        reason: "merchant_required",
      });
    }
    if (useHistory && merchants.length !== 1) {
      throw new McpError("clarification_needed", "沿用上次规格需要恰好指定一个商家；请说明要沿用哪家店的报价。", {
        reason: "history_merchant_required",
      });
    }
    const idempotencyKey = input.idempotency_key ?? `req-${uuidv7()}`;
    const requestDigest = contentDigest({
      intent: input.intent,
      merchant_ids: [...new Set(merchants)].sort(),
      reuse_history: useHistory,
    });
    const existing = this.store.findTaskByIdempotencyKey(this.ownerHash, idempotencyKey);
    if (existing !== undefined) return this.replayQuoteRequest(existing, input, requestDigest, useHistory);

    // K3：历史解析发生在正式 RFQ 之前（A5）。显式新规格优先。
    let effectiveIntent = input.intent;
    let reusedHistory: Record<string, unknown> | undefined;
    if (useHistory) {
      const merchantId = merchants[0]!;
      const history = await this.resolveQuoteHistory({ merchant_id: merchantId });
      if (history.status !== "ok" || history.candidates.length === 0) {
        throw new McpError(
          "clarification_needed",
          history.status === "unavailable"
            ? "暂时无法读取本店历史报价（未授权或商家不支持）；请直接说明商品和数量重新询价。"
            : "本店没有可引用的历史报价；请直接说明商品和数量重新询价。",
          {
            reason: history.status === "unavailable" ? "history_unavailable" : "history_empty",
            merchant_id: merchantId,
          },
        );
      }
      if (history.candidates.length > 1) {
        throw new McpError("clarification_needed", "上次有多款商品报价；请说明要沿用哪一款（可按 SKU 或商品名指明）。", {
          reason: "history_ambiguous",
          merchant_id: merchantId,
          candidates: history.candidates.map((hit) => ({
            sku: hit.sku,
            quoted_at: hit.quoted_at,
            ...(hit.valid_until !== undefined ? { valid_until: hit.valid_until } : {}),
            price: hit.price,
          })),
        });
      }
      const hit = history.candidates[0]!;
      effectiveIntent = withHistorySku(input.intent, hit.sku);
      reusedHistory = {
        merchant_id: merchantId,
        sku: hit.sku,
        quoted_at: hit.quoted_at,
        price: hit.price,
        quantity: hit.quantity,
        unit: hit.unit,
        negotiation_id: hit.negotiation_id,
        offer_id: hit.offer_id,
        ...(hit.valid_until !== undefined ? { valid_until: hit.valid_until } : {}),
        note: "历史价格仅供参考（含时间与有效期）；本次价格以正式报价为准。",
      };
    }
    // 契约校验（§5.2）：CommerceIntent 必须合法；无效即拒绝，不落库。
    const intentErrors = validateCommerceIntent(effectiveIntent);
    if (intentErrors.length > 0) {
      throw new McpError(
        "contract_violation",
        `CommerceIntent 违反冻结契约：${intentErrors.join("; ")}`,
      );
    }
    // M0 硬门（merchant-buddy 第 0 版 §4/§5）：仅有公开资料、无可路由 Agent 的
    // 商家不得进入 RFQ。服务层显式拒绝（不只靠宿主提示词），在创建任务/消息之前。
    quoteQuantity(effectiveIntent);
    await this.assertInquiryAvailable(merchants);
    const policyId = this.policy.policy_id;
    const expiresAt = this.policy.expires_at;
    const taskId = `task-${uuidv7()}`;
    const created = this.now();

    // 无 fetcher 时记录确定性 fan-out 槽位（§6.2 部分失败可解释）；有 fetcher 时
    // 只写真实结果，不预建槽位，避免候选重复。
    const preCandidates = this.quoteFetcher === undefined
      ? merchants.map((merchantId) => ({
          candidate_id: `cand-${uuidv7()}`,
          merchant_id: merchantId,
          status: "pending" as const,
          retryable: true,
        }))
      : [];

    const task: StoredTask = {
      task_id: taskId,
      owner_hash: this.ownerHash,
      task_kind: "request_quotes",
      status: "in_progress",
      idempotency_key: idempotencyKey,
      quote_request_digest: requestDigest,
      intent_id: String(input.intent.intent_id),
      delegation_policy_id: policyId,
      created_at: created,
      updated_at: created,
      expires_at: expiresAt,
      resumable: true,
      payload: JSON.stringify({
        task_id: taskId,
        task_kind: "request_quotes",
        status: "in_progress",
        idempotency_key: idempotencyKey,
        intent_id: input.intent.intent_id,
        delegation_policy_id: policyId,
        created_at: created,
        updated_at: created,
        expires_at: expiresAt,
        resumable: true,
        candidates: preCandidates,
        // 任务持久化**解析后**的意图（含 K3 历史解析出的显式 SKU）；恢复/
        // 重试用同一意图，出站 SKU 确定性一致（A5）。历史价格参考只在本次
        // 响应返回（persistent-task 冻结契约不允许附加顶层字段）。
        intent: effectiveIntent,
      }),
    };

    const { task: persisted, created: isCreated } = this.store.createTask(task);
    if (!isCreated) {
      return this.replayQuoteRequest(persisted, input, requestDigest, useHistory);
    }
    for (const candidate of preCandidates) {
      this.store.addCandidate(taskId, candidate);
    }

    // 真实 fan-out 交给注入的 QuoteFetcher（Phase 2 接线 A2A/UCP）。v0.1 无 fetcher
    // 时任务保持 in_progress + resumable，可恢复；有 fetcher 时按部分失败语义回写。
    let status = "in_progress";
    let quotedResults: QuoteCandidateInput[] = [];
    if (this.quoteFetcher !== undefined) {
      const index = this.merchantIndex;
      let dispatchStarted = false;
      let dispatchOutcomeUnknown = false;
      let catalogLookupCompleted = false;
      try {
        // 用意图的商品查询解析商家（拿到各自 matching_skus，供 RFQ 用商家自有 SKU）。
        const resolved =
          index !== undefined ? await index.search(this.firstQuery(input.intent)) : [];
        const merchantRecords = await Promise.all(
          merchants.map(async (m) => {
            const found = resolved.find((r) => r.merchant_id === m);
            if (found !== undefined) return found;
            // intent query 文本未命中 catalog LIKE 时按 merchant_id 直接解析
            // （保 agent_card_url，A2A 才能磋商；host 的 merchant_ids 来自一次
            // 成功的 kiwi_search，不该因意图措辞丢失完整记录）。
            if (index !== undefined) {
              const byId = await index.resolveById(m);
              if (byId !== undefined) return byId;
            }
            return { merchant_id: m, name: m, verified: false, capabilities: [] };
          }),
        );

        catalogLookupCompleted = true;
        const protocolContext = { ...this.protocolContext(persisted, merchants), beforeSend: input.beforeSend };
        // 一旦调用 quoteFetcher，就不能把抛错解释成“没发送”：adapter 可能已
        // 写入/发送部分 RFQ。没有 receipt 时保守落为 non-retryable unknown。
        dispatchStarted = true;
        quotedResults = await this.quoteFetcher.requestQuotes(
          effectiveIntent,
          merchantRecords,
          protocolContext,
        );
        const explicitSku = explicitIntentItemSku(effectiveIntent);
        quotedResults = quotedResults.map((result) => rejectQuoteForOtherSku(result, explicitSku));
        dispatchOutcomeUnknown = quotedResults.some(
          (result) =>
            result.status === "failed" &&
            result.failure?.classification === "protocol_error" &&
            result.failure.retryable === false,
        );
        const returnedMerchants = new Set(quotedResults.map((result) => result.merchant_id));
        const missingResults = merchants.filter((merchantId) => !returnedMerchants.has(merchantId));
        if (missingResults.length > 0) dispatchOutcomeUnknown = true;
        quotedResults = [
          ...quotedResults,
          ...missingResults.map((merchantId) => ({
            merchant_id: merchantId,
            status: "failed" as const,
            failure: {
              classification: "protocol_error",
              retryable: false,
              detail: "RFQ dispatch returned no per-merchant result; remote outcome is unknown",
            },
          })),
        ];
      } catch {
        // Catalog lookup resolves before quoteFetcher: this branch is known not sent.
        // Once quoteFetcher was entered, an exception can follow a remote side effect,
        // so record UNKNOWN and block automatic resend by the same task key.
        const failure = dispatchStarted
          ? {
              classification: "protocol_error",
              retryable: false,
              detail:
                "RFQ dispatch outcome is unknown; a remote side effect may have occurred. Reconcile before retrying",
            }
          : catalogLookupCompleted
            ? {
                classification: "other",
                retryable: true,
                detail: "Local RFQ preparation failed before dispatch; no RFQ was sent",
              }
            : {
                classification: "unreachable",
                retryable: true,
                detail: "Catalog lookup failed before RFQ dispatch; no RFQ was sent",
              };
        dispatchOutcomeUnknown = dispatchStarted;
        quotedResults = merchants.map((merchantId) => ({
          merchant_id: merchantId,
          status: "failed",
          failure,
        }));
      }

      if (merchants.length === 0) {
        status = "failed";
      } else if (quotedResults.length > 0) {
        const successes = quotedResults.filter((r) => r.status === "succeeded").length;
        status =
          successes === quotedResults.length
            ? "succeeded"
            : successes === 0
              ? dispatchOutcomeUnknown
                ? "in_progress"
                : "failed"
              : "partial_success";
      }
    }

    return this.store.transaction(()=>{
    for(const r of quotedResults)this.store.addCandidate(taskId,{candidate_id:`cand-${uuidv7()}`,merchant_id:r.merchant_id,status:r.status,provenance:r.provenance,terms:r.terms,failure:r.failure,retryable:r.status==="failed"?(r.failure?.retryable??false):false});
    const updated = this.store.updateTask(taskId, {
      status,
      // A terminal failure is not silently resumed under this idempotency key.
      // A known pre-send failure may be submitted as a new task; an unknown A2A
      // outcome remains non-retryable on its candidate and needs reconciliation.
      resumable: status !== "failed",
      payload: JSON.stringify({
        ...this.decodeTask(task),
        status,
        updated_at: this.now(),
        candidates: this.northboundCandidates(taskId),
      }),
    }, persisted);
    const decoded = this.decodeTask(updated);
    // 冻结契约强制：持久任务记录必须满足 persistent-task/1.0 schema（§6.2）。
    assertNorthboundContractValid("persistent-task", decoded, "requestQuotes result");
    return {
      task: decoded,
      created: true,
      ...(reusedHistory !== undefined ? { reused_history: reusedHistory } : {}),
    };
    });
  }

  private protocolContext(task:StoredTask,requestedMerchants?:string[]):ProtocolTaskContext {
    const intent=this.decodeTask(task).intent;
    return {taskId:task.task_id,createdAt:task.created_at,intentBindingDigest:contentDigest({task_id:task.task_id,created_at:task.created_at,intent:intent??null,requested_merchants:requestedMerchants??null,policy:this.policy,principal:this.principal,buyer:this.buyerAgentId})};
  }

  private async replayQuoteRequest(
    persisted: StoredTask,
    input: QuoteRequestInput,
    requestDigest: string,
    useHistory: boolean,
  ): Promise<{ task: Record<string, unknown>; created: false }> {
    if (persisted.owner_hash !== this.ownerHash || persisted.task_kind !== "request_quotes") {
      throw new McpError("task_not_found", "quote request does not belong to this session");
    }
    const task = this.decodeTask(persisted);
    const original = task.intent;
    const originalIntent = original !== null && typeof original === "object"
      ? original as Record<string, unknown>
      : undefined;
    const originalSku = originalIntent === undefined ? undefined : explicitIntentItemSku(originalIntent);
    const merchantIds = input.merchant_ids ?? [];
    if (persisted.quote_request_digest !== undefined) {
      if (persisted.quote_request_digest !== requestDigest) {
        throw new McpError("idempotency_conflict", "same task key has a different quote request");
      }
    } else if (useHistory || this.quoteFetcher?.recoverQuotes !== undefined) {
      // Older tasks stored only the resolved SKU. Reconstruct it locally for replay.
      const expectedIntent = useHistory && originalSku !== undefined
        ? withHistorySku(input.intent, originalSku)
        : input.intent;
      if (originalIntent !== undefined && contentDigest(originalIntent) !== contentDigest(expectedIntent)) {
        throw new McpError("idempotency_conflict", "same task key has different intent");
      }
      const selected = [...new Set(this.store.listCandidates(persisted.task_id).map((c) => c.merchant_id))].sort();
      if (useHistory && selected.length === 0 && persisted.status === "in_progress") {
        return { task, created: false }; // No saved target to use for legacy protocol recovery.
      }
      if ((useHistory || persisted.status !== "in_progress") &&
          contentDigest(selected) !== contentDigest([...new Set(merchantIds)].sort())) {
        throw new McpError("idempotency_conflict", "same task key has different selected merchants");
      }
    }

    // Recovery reads existing protocol evidence and never dispatches a new RFQ.
    return { task: await this.recoverQuoteTask(persisted, merchantIds), created: false };
  }

  private async recoverQuoteTask(persisted: StoredTask, merchantIds: string[], observe?: ReadonlySet<string>): Promise<Record<string, unknown>> {
    const task = this.decodeTask(persisted);
    if (this.quoteFetcher?.recoverQuotes === undefined ||
        !["in_progress", "partial_success"].includes(persisted.status) ||
        this.store.hasAgreementForTask(persisted.task_id)) return task;
    const originalCandidates = this.store.listCandidates(persisted.task_id);
    const recovered = await this.quoteFetcher.recoverQuotes(this.protocolContext(persisted, merchantIds), observe);
    const intent = task.intent;
    const sku = intent !== null && typeof intent === "object" ? explicitIntentItemSku(intent as Record<string, unknown>) : undefined;
    const results = recovered.filter((result) => observe === undefined || observe.has(result.merchant_id))
      .map((result) => rejectQuoteForOtherSku(result, sku));
    if (results.length === 0) return task;

    return this.store.transaction(() => {
      if (this.store.hasAgreementForTask(persisted.task_id) ||
          contentDigest(this.store.listCandidates(persisted.task_id)) !== contentDigest(originalCandidates)) {
        throw new McpError("idempotency_conflict", "task candidates or accepted agreement changed during recovery");
      }
      for (const result of results) this.store.replaceRecoveredCandidate(persisted.task_id, result);
      const candidates = this.northboundCandidates(persisted.task_id);
      const success = candidates.filter((candidate) => candidate.status === "succeeded").length;
      const complete = merchantIds.every((merchantId) => candidates.some((candidate) => candidate.merchant_id === merchantId));
      const status = complete && success === candidates.length && success > 0 ? "succeeded" :
        success > 0 ? "partial_success" :
        !complete || candidates.some(quoteCandidateUnconfirmed) ? "in_progress" : "failed";
      const updated = this.store.updateTask(persisted.task_id, {
        status,
        resumable: status !== "failed",
        payload: JSON.stringify({ ...task, status, updated_at: this.now(), candidates }),
      }, persisted);
      const decoded = this.decodeTask(updated);
      assertNorthboundContractValid("persistent-task", decoded, "recovered quotes result");
      return decoded;
    });
  }

  /**
   * 买家识别与交易回执 · K2/K3：“沿用上次规格”前置查询——先解析目标商家，
   * 再按本店授权查上次已发报价。唯一匹配时调用方把明确 SKU 和本次数量送入
   * 标准 requestQuotes；无历史/多义/扩展不支持时由调用方澄清。
   * 显式新规格优先：调用方带 skus 时按指定商品过滤。
   */
  async resolveQuoteHistory(input: {
    merchant_id: string;
    skus?: string[];
    limit?: number;
  }): Promise<
    | {
        status: "ok";
        merchant_id: string;
        candidates: import("./a2a-quote-history.js").QuoteHistoryCandidate[];
      }
    | { status: "unavailable"; merchant_id: string; reason: string }
  > {
    const merchantId = input.merchant_id;
    if (this.quoteFetcher?.queryQuoteHistory === undefined) {
      return { status: "unavailable", merchant_id: merchantId, reason: "history_query_unsupported" };
    }
    const merchant = await this.merchantIndex?.resolveById(merchantId).catch(() => undefined);
    if (merchant === undefined) {
      return { status: "unavailable", merchant_id: merchantId, reason: "merchant_not_found" };
    }
    // 即席协议上下文：委托声明按当前时间派生（查询本身每次新 message ID，
    // 无跨请求幂等绑定；正式 RFQ 的委托仍按任务上下文恒定派生）。
    const context = {
      taskId: `hist-${uuidv7()}`,
      createdAt: this.now(),
      intentBindingDigest: contentDigest({
        merchant_id: merchantId,
        principal: this.principal,
        buyer: this.buyerAgentId,
      } as never),
    };
    const result = await this.quoteFetcher.queryQuoteHistory(merchant, {
      ...(input.skus !== undefined ? { skus: input.skus } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      context,
    });
    if (result.status !== "ok") {
      return { status: "unavailable", merchant_id: merchantId, reason: result.reason };
    }
    return { status: "ok", merchant_id: merchantId, candidates: result.candidates };
  }

  // ---- Northbound：kiwi_get_task --------------------------------------------

  getTask(taskId: string): { task: Record<string, unknown> } {
    const task = this.taskFor(taskId);
    if (task === undefined) throw new McpError("task_not_found", `task ${taskId} not found`);
    if (task.expires_at !== undefined && Date.parse(task.expires_at) < Date.parse(this.now())) {
      throw new McpError("task_expired", `task ${taskId} expired at ${task.expires_at}`);
    }
    return { task: this.decodeTask(task) };
  }

  /** 状态查询可核对原询价的未确认结果；绝不创建任务或发送 RFQ。 */
  async refreshTask(taskId: string): Promise<{ task: Record<string, unknown> }> {
    const snapshot = this.getTask(taskId);
    const persisted = this.taskFor(taskId);
    if (persisted?.task_kind !== "request_quotes" || !["in_progress", "partial_success"].includes(persisted.status) ||
        this.quoteFetcher?.recoverQuotes === undefined) return snapshot;
    const candidates = this.store.listCandidates(taskId);
    // The original request inserts one candidate per merchant, in request order, transactionally.
    // An early crash can leave no slots; same-key replay still has the exact original selection.
    const merchantIds = candidates.map((candidate) => String(candidate.merchant_id));
    if (new Set(merchantIds).size !== merchantIds.length) return snapshot;
    const unresolved = new Set(candidates.filter(quoteCandidateUnconfirmed).map((candidate) => String(candidate.merchant_id)));
    if (unresolved.size === 0) return snapshot;
    try {
      await this.recoverQuoteTask(persisted, merchantIds, unresolved);
    } catch {
      // Unavailable/untrusted evidence or a racing update does not erase the last known snapshot.
    }
    return this.getTask(taskId);
  }

  /** 只查询当前买家已有任务、候选和商家返回的回执；不接受 URL 或新商家。 */
  async readMerchantFollowup(input: { task_id: string; candidate_id: string; case_ref: string }) {
    const unavailable = { status: "unavailable" as const };
    const task = this.taskFor(input.task_id);
    if (task === undefined || this.negotiator?.readFollowup === undefined || this.policy.actions.clarification?.mode === "never") return unavailable;
    const candidate = this.store.listCandidates(input.task_id).find((item) => item.candidate_id === input.candidate_id);
    const allowed = this.policy.limits?.allowed_merchants;
    if (candidate === undefined || (allowed !== undefined && !allowed.includes(String(candidate.merchant_id)))) return unavailable;
    const body = this.decodeTask(task);
    const steps = Array.isArray(body.steps) ? body.steps as NegotiationStep[] : [];
    const known = steps.some((step) => step.action === "clarification" && step.merchant_extensions?.candidate_id === input.candidate_id &&
      step.merchant_extensions.product_answers?.some((answer) => answer.followup?.case_ref === input.case_ref));
    if (!known) return unavailable;
    return await this.negotiator.readFollowup(candidate as unknown as Record<string, unknown>, input.case_ref) ?? unavailable;
  }

  // ---- Northbound：kiwi_negotiate -------------------------------------------

  async negotiate(input: {
    task_id: string;
    candidate_id?: string;
    procurement_price_basis?: "net" | "gross";
    expected_offer_digest?: string;
    onReserved?: (round: number) => void;
    beforeSend?: () => void;
    action: "counter_offer" | "clarification";
    summary: string;
    /** clarification 的结构化问题；缺省时由 summary 生成一条 general 问题。 */
    questions?: { field: string; reason?: string }[];
    /**
     * counter_offer 的结构化目标单价（money 对象）。未提供时按意图
     * target_unit_price 或已验证商家报价计算；预算只用于校验上限。
     * 宿主必须与 summary 中的还价口径保持一致，避免"说 ≤150、发 143.10"。
     */
    target_unit_price?: { currency?: string; amount_minor: number };
  }): Promise<{ task: Record<string, unknown>; step: NegotiationStep }> {
    if (input.action !== "counter_offer" && input.action !== "clarification") throw new McpError("invalid_params", "invalid negotiation action");
    const explicitTarget =
      input.target_unit_price === undefined
        ? undefined
        : {
            currency: input.target_unit_price.currency ?? "CNY",
            amount_minor: input.target_unit_price.amount_minor,
          };
    if (
      explicitTarget !== undefined &&
      (!Number.isSafeInteger(explicitTarget.amount_minor) || explicitTarget.amount_minor <= 0)
    ) {
      throw new McpError("invalid_params", "target_unit_price.amount_minor 必须是正整数（最小货币单位）");
    }
    let task = this.taskFor(input.task_id);
    if (task === undefined) throw new McpError("task_not_found", `task ${input.task_id} not found`);
    if (task.expires_at !== undefined && Date.parse(task.expires_at) < Date.parse(this.now())) {
      throw new McpError("task_expired", `task ${input.task_id} expired`);
    }
    const taskCandidates = this.store.listCandidates(input.task_id);
    const eligibleTargets = taskCandidates.filter(candidate => candidate.status === "succeeded" || asRecord(candidate.provenance).a2a_endpoint !== undefined);
    if (!input.candidate_id && eligibleTargets.length > 1) throw new McpError("invalid_params", "TARGET_REQUIRED");
    if (input.candidate_id && !eligibleTargets.some(candidate => candidate.candidate_id === input.candidate_id)) {
      throw new McpError("invalid_params", "TARGET_REQUIRED");
    }
    const rounds = this.currentRounds(task);
    const maxRounds = this.policy.limits?.max_rounds ?? 3;
    if (input.action === "counter_offer") {
      const mode = policyActionMode(this.policy, "counter_offer");
      if (mode === "never") {
        throw new McpError("delegation_denied", "counter_offer 未获委托（never）");
      }
      if (rounds >= maxRounds) {
        throw new McpError(
          "delegation_denied",
          `counter_offer 超出委托轮次上限（max_rounds=${maxRounds}）`,
        );
      }
    } else {
      // clarification 不产生商业承诺，默认放行；只有显式 never 才拒绝。
      // 仍需上限，防止无界追问占满会话。
      if (this.policy.actions["clarification"]?.mode === "never") {
        throw new McpError("delegation_denied", "clarification 未获委托（never）");
      }
      const clarifications = this.currentClarifications(task);
      if (clarifications >= maxRounds) {
        throw new McpError(
          "delegation_denied",
          `clarification 超出上限（max_rounds=${maxRounds}）`,
        );
      }
    }

    // 审查 P2：轮次上限此前在锁外判定——并发 negotiate 可双双通过检查后各
    // 外发一次。槽位在独立表里原子预留（见 store.reserveNegotiationSlot），
    // 外发前已计入并发预算；成功落步后释放（步本身开始计数）。
    const slotKind: "counter_offer" | "clarification" =
      input.action === "counter_offer" ? "counter_offer" : "clarification";
    let reservedSlot: number | undefined;
    let step: NegotiationStep = {
      // clarification 用总步数保证每次独立（恢复槽位唯一）；counter 用磋商轮次。
      round: input.action === "counter_offer" ? rounds + 1 : this.currentSteps(task) + 1,
      action: input.action,
      summary: input.summary,
      ...(explicitTarget !== undefined && input.action === "counter_offer"
        ? { target_unit_price_minor: explicitTarget.amount_minor }
        : {}),
      ...(input.action === "clarification"
        ? { questions: normalizeClarificationQuestions(input.questions, input.summary) }
        : {}),
    };
    let gated = input.candidate_id ? eligibleTargets.filter(candidate => candidate.candidate_id === input.candidate_id) : taskCandidates;
    const allowedMerchants = this.policy.limits?.allowed_merchants;
    if (gated.length === 1 && allowedMerchants && !allowedMerchants.includes(String(gated[0]!.merchant_id))) {
      throw new McpError("delegation_denied", "该商家超出委托范围。");
    }
    if (this.negotiator !== undefined) {
      // review P1-2（A316 补充校准）：counter 外发前的限额闸口——succeeded
      // 候选逐一过 limitViolation（结构化事实），仅放行未被约束阻断的候选；
      // 全部被阻断时显式拒绝（不存在合法还价对象）。clarification 无商业
      // 承诺，不过商业闸。
      if (input.action === "counter_offer") {
        const succeeded = gated.filter((c) => c.status === "succeeded");
        const passable = succeeded.filter(
          (c) =>
            this.limitViolation("counter_offer", {
              taskId: input.task_id,
              candidateId: String(c.candidate_id),
            }) === undefined,
        );
        if (succeeded.length > 0 && passable.length === 0) {
          throw new McpError(
            "delegation_denied",
            "counter_offer 被委托约束阻断：全部报价候选超出 limits（fail-closed）",
          );
        }
        const passableIds = new Set(passable.map((c) => String(c.candidate_id)));
        gated = gated.filter((c) => c.status !== "succeeded" || passableIds.has(String(c.candidate_id)));
      }
      // review P1-2（A327 校准）：negotiator 需要任务**真实意图**（quantity
      // 与 unit 从 intent 透传到外发 wire）——此前传空 intent {}，gate 拿到
      // quantity=1/unit=undefined，max_quantity.unit 可能误拒或漏配。
      const decodedForIntent = this.decodeTask(task) as { intent?: Record<string, unknown> };
      const intent = (decodedForIntent.intent ?? {}) as Record<string, unknown>;
      const intentForNegotiator =
        explicitTarget === undefined
          ? intent
          : {
              ...intent,
              constraints: {
                ...((intent.constraints as Record<string, unknown> | undefined) ?? {}),
                target_unit_price: explicitTarget,
                ...(input.procurement_price_basis ? { kiwi_procurement_target_price_basis: input.procurement_price_basis } : {}),
              },
            };
      // 商业闸通过后才占用槽位（被委托阻断的调用不消耗轮次）。
      reservedSlot = this.store.reserveNegotiationSlot(input.task_id, slotKind, maxRounds);
      step = { ...step, round: reservedSlot };
      input.onReserved?.(reservedSlot);
      try {
        step = await this.negotiator.negotiate(input.task_id, intentForNegotiator, step, gated, { ...this.protocolContext(task), beforeSend: input.beforeSend });
      } catch (error) {
        // Only a confirmed pre-dispatch refusal can safely release the reserved round.
        if (error instanceof McpError && error.code === "clarification_needed" &&
            (error.detail as { requestSent?: boolean } | undefined)?.requestSent === false) {
          this.store.releaseNegotiationSlot(input.task_id, slotKind, reservedSlot);
        }
        throw error;
      }
    } else {
      // 无外发 negotiator（本地确定性模式）同样占用槽位：跨进程并发也不
      // 能突破 max_rounds。
      reservedSlot = this.store.reserveNegotiationSlot(input.task_id, slotKind, maxRounds);
      step = { ...step, round: reservedSlot };
    }

    return this.recordNegotiationStep(input.task_id, step, slotKind, reservedSlot, input.expected_offer_digest);
  }

  private recordNegotiationStep(taskId: string, step: NegotiationStep, action: NegotiationStep["action"], round?: number, expectedDigest?: string) {
    return this.store.transaction(() => {
      const latest = this.taskFor(taskId);
      if (latest === undefined) throw new McpError("task_not_found", `task ${taskId} not found`);
      const latestDecoded = this.decodeTask(latest);
      const prior = Array.isArray(latestDecoded.steps) ? latestDecoded.steps as NegotiationStep[] : [];
      const recorded = prior.find(value => value.action === step.action && value.round === step.round);
      if (recorded) return { task: latestDecoded, step: recorded };
      // 商家最新 offer-like 回复必须回写候选：否则 get_task 仍显示上一轮价，
      // accept 也会绑定旧候选（2026-10-30 保温杯会话：接受 ¥151.05，协议
      // digest 却指向 ¥159 初始报价）。
      const update = step.merchant_offer;
      const candidate = update && this.store.listCandidates(taskId).find(entry => entry.candidate_id === update.candidate_id);
      if (step.merchant_offer !== undefined && (!expectedDigest || asRecord(candidate?.provenance).latest_terms_digest === expectedDigest)) {
        this.store.updateCandidateOffer(taskId, step.merchant_offer.candidate_id, {
          offer_id: step.merchant_offer.offer_id,
          merchant_reply_id: step.merchant_offer.reply_message_id,
          reply_text: step.merchant_offer.reply_text,
          offer_type: step.merchant_offer.offer_type,
          terms: step.merchant_offer.terms,
          agreed_terms: step.merchant_offer.agreed_terms,
          terms_digest: step.merchant_offer.terms_digest,
        });
      }
      // 并发下相邻槽位预留不改 payload；仍以事务内最新任务合并，避免覆盖
      // 其他完成步骤。落步成功即释放本槽位（步本身开始计入轮次）。
      if (round !== undefined) {
        this.store.releaseNegotiationSlot(taskId, action, round);
      }
      const currentStatus =
        typeof latestDecoded.status === "string" ? latestDecoded.status : "in_progress";
      const updated = this.store.updateTask(taskId, {
        status: currentStatus === "pending" ? "in_progress" : currentStatus,
        payload: JSON.stringify({
          ...latestDecoded,
          steps: [...prior, step],
          updated_at: this.now(),
        }),
      }, latest);
      return { task: this.decodeTask(updated), step };
    });
  }

  // ---- Northbound：kiwi_accept_agreement ------------------------------------

  async acceptAgreement(input: {
    task_id: string;
    candidate_id: string;
    approval_id?: string;
  }): Promise<{
    task: Record<string, unknown>;
    agreement: Record<string, unknown>;
    authorization: AuthorizationRecord;
  }> {
    const task = this.taskFor(input.task_id);
    if (task === undefined) throw new McpError("task_not_found", `task ${input.task_id} not found`);
    if (task.expires_at !== undefined && Date.parse(task.expires_at) < Date.parse(this.now())) {
      throw new McpError("task_expired", `task ${input.task_id} expired`);
    }
    const candidate = this.store
      .listCandidates(input.task_id)
      .find((c) => c.candidate_id === input.candidate_id);
    if (candidate === undefined) {
      throw new McpError("invalid_params", `candidate ${input.candidate_id} not found on task`);
    }
    const candidateProvenance = (candidate.provenance as Record<string, unknown> | undefined) ?? {};
    const latestTermsDigest =
      typeof candidateProvenance.latest_terms_digest === "string"
        ? candidateProvenance.latest_terms_digest
        : undefined;
    const latestAgreedTerms =
      typeof candidateProvenance.latest_agreed_terms === "object" &&
      candidateProvenance.latest_agreed_terms !== null
        ? (candidateProvenance.latest_agreed_terms as Record<string, unknown>)
        : undefined;
    // accept 绑定商家最新可复算条款，而不是协商前的候选快照：协商后候选
    // `_quote_terms` 会刷新，digest 必须跟随；没有 A2A 最新条款时保持旧行为。
    const termsDigest = latestTermsDigest ?? contentDigest(candidate);
    // review P1-2（A316 校准）：消费绑定 = 结构化 canonical digest（无分隔符
    // 歧义）；同逻辑重放的唯一判据，换候选/摘要/任务都是不同绑定。
    const consumedBinding = this.consumeBinding({
      task_id: input.task_id,
      candidate_id: input.candidate_id,
      terms_digest: termsDigest,
    });
    const authorization = await this.evaluateAuthorization("accept_nonbinding", {
      taskId: input.task_id,
      candidateId: input.candidate_id,
      candidateDigest: termsDigest,
      approvalId: input.approval_id,
      approvalConsumedBinding: consumedBinding,
    });
    if (authorization.effective_decision !== "granted") {
      throw new McpError("authorization_denied", "AcceptNonbinding 未获五层授权", {
        authorization,
      });
    }
    const now = this.now();
    // 先在锁外做一次只读核对 + 商家 accept，再进入短事务：网络调用绝不能
    // 放进 SQLite 事务。事务内会再次强核，防跨连接竞态。
    const preCandidate = this.store
      .listCandidates(input.task_id)
      .find((c) => c.candidate_id === input.candidate_id);
    if (preCandidate === undefined || preCandidate.status !== "succeeded") {
      throw new McpError("authorization_denied", "候选已不可接受（已推进或不存在）");
    }
    if (acceptedTermsDigest(preCandidate) !== termsDigest) {
      throw new McpError("approval_denied", "候选条款已变化，需重新获取报价");
    }
    const provenance = asRecord(preCandidate.provenance);
    const isA2A = typeof provenance.a2a_endpoint === "string" && provenance.a2a_endpoint !== "";
    if (isA2A) assertGenericA2AAcceptTerms(provenance);
    else assertNoAlipayAccept(provenance.latest_agreed_terms);
    const existingAgreement = this.store.findAgreementByTerms(input.task_id, termsDigest);
    let merchantAgreement: Record<string, unknown> | undefined;
    let receiptBinding: string | undefined;
    if (existingAgreement === undefined) {
      if (isA2A) {
        // A2A must receive the merchant's agreement artifact. An offer-like
        // reply that is not a conditional_offer cannot be remotely accepted by
        // the current KNP handler; never create a local agreement for it.
        if (this.negotiator?.acceptNonbinding === undefined) {
          throw new McpError("invalid_params", "A2A candidate cannot be accepted without a negotiator");
        }
        // Merchant handler normalizes a direct `offer` into the same
        // accept_nonbinding object as a conditional_offer (conditions: []).
        // Both are remote-acceptable; do not require a synthetic conditional
        // round or a price change just to obtain the merchant agreement.
        if (provenance.latest_offer_type !== "conditional_offer" && provenance.latest_offer_type !== "offer" && provenance.latest_offer_type !== "counter_offer") {
          throw new McpError(
            "invalid_params",
            "A2A candidate latest reply is not an acceptable offer/conditional_offer; refusing to create a local agreement",
          );
        }
        const accepted = await this.negotiator.acceptNonbinding({
          taskId: input.task_id,
          candidate: preCandidate,
          context: this.protocolContext(task),
        });
        if (accepted?.agreement === undefined || accepted.agreement === null) {
          throw new McpError("internal_error", "A2A accept returned no merchant agreement");
        }
        let checkedAgreement;
        try {
          checkedAgreement = validateAcceptedNonbindingAgreement(accepted.agreement);
        } catch {
          throw new McpError(
            "internal_error",
            "A2A merchant agreement is not a valid nonbinding agreement; reconciliation required",
            { reconciliation_required: true, merchant_agreement: accepted.agreement },
          );
        }
        if (checkedAgreement.negotiation_id !== String(provenance.negotiation_id ?? "")
          || checkedAgreement.accepted_offer_id !== String(provenance.offer_id ?? "")
          || checkedAgreement.terms_digest !== termsDigest
          || contentDigest(checkedAgreement.agreed_terms) !== checkedAgreement.terms_digest
          || !checkedAgreement.accepted_by.includes("buyer")
          || !checkedAgreement.accepted_by.includes("merchant")) {
          throw new McpError(
            "internal_error",
            "A2A merchant agreement is not bound to the accepted terms; reconciliation required",
            { reconciliation_required: true, merchant_agreement: accepted.agreement },
          );
        }
        assertGenericA2AAgreement(checkedAgreement);
        merchantAgreement = checkedAgreement as unknown as Record<string, unknown>;
        receiptBinding = accepted.receiptBinding;
      }
    }
    // review P1-2（A316 校准）：短事务原子消费——事务内重读授权、写
    // agreement/task/used 及可重放结果；任何失败 ROLLBACK（无部分提交、
    // 无事后补偿、不烧毁有效批准——同绑定重试重新进入本事务）。node:sqlite
    // 同步执行 + BEGIN IMMEDIATE 写锁，进程内/跨连接均互斥。
    return this.store.transaction(() => {
      const freshTask = this.taskFor(input.task_id);
      if (freshTask === undefined) {
        throw new McpError("task_not_found", `task ${input.task_id} not found`);
      }
      if (input.approval_id !== undefined) {
        const fresh = this.approvalFor(input.approval_id);
        if (fresh === undefined) {
          throw new McpError("approval_required", `approval ${input.approval_id} 不存在`, {
            approval_id: input.approval_id,
          });
        }
        // review P1-2（A325 收口）：事务内 **fresh 授权强核**——同短事务
        // （无外部 await）重核 approved 状态/task/action/digest/有效期与
        // 候选最新状态；跨连接 await 窗口的撤销/改绑在此收口（源审纵深：
        // 不宣称 BEGIN 本身等于权限重核，这里是显式逐项复核）。
        if (fresh.task_id !== input.task_id) {
          throw new McpError(
            "approval_denied",
            `approval ${input.approval_id} 属于任务 ${fresh.task_id}，与请求任务 ${input.task_id} 不一致`,
          );
        }
        if (fresh.action !== "accept_nonbinding") {
          throw new McpError(
            "approval_denied",
            `approval ${input.approval_id} 动作=${fresh.action} 与 accept 不一致`,
          );
        }
        // review P1-2（A327 校准）：审批未绑定候选摘要（undefined）不得跳过
        // 校验放行——fail-closed。
        if (fresh.candidate_digest === undefined) {
          throw new McpError(
            "approval_denied",
            `approval ${input.approval_id} 未绑定候选摘要（digest 缺失，fail-closed）`,
          );
        }
        if (fresh.candidate_digest !== termsDigest) {
          throw new McpError(
            "approval_denied",
            `approval ${input.approval_id} 绑定候选摘要与当前候选不一致`,
          );
        }
        if (
          fresh.expires_at !== undefined &&
          Date.parse(fresh.expires_at) < Date.parse(this.now())
        ) {
          throw new McpError("approval_denied", `approval ${input.approval_id} 已过期`);
        }
        // review P1-2（A327 校准）：候选**内容与状态**重核——some(ID) 只证
        // 明 ID 存在，不证明内容/状态未变；事务内重取候选、重算摘要并核对
        // 仍为 succeeded（锁外 termsDigest 不能默认仍是最新）。
        const freshCandidates = this.store.listCandidates(input.task_id);
        const freshCandidate = freshCandidates.find(
          (c) => c.candidate_id === input.candidate_id,
        );
        if (freshCandidate === undefined) {
          throw new McpError(
            "invalid_params",
            `candidate ${input.candidate_id} 已不存在于任务（候选状态已推进）`,
          );
        }
        if (freshCandidate.status !== "succeeded") {
          throw new McpError(
            "authorization_denied",
            `候选状态已推进为 ${freshCandidate.status}，不再可接受`,
          );
        }
        if (acceptedTermsDigest(freshCandidate) !== termsDigest) {
          throw new McpError(
            "approval_denied",
            "候选内容已变化（fresh 摘要与审批绑定不一致），需重新审批",
          );
        }
        if (fresh.status === "used") {
          const consumed = this.approvalConsumed(fresh);
          if (
            consumed !== undefined &&
            consumed.binding === consumedBinding
          ) {
            // 同逻辑重放：返回库里既有的同一 agreement（非虚构结果）。
            const existing =
              consumed.ref.startsWith("agreement-")
                ? this.agreementFor(consumed.ref)
                : undefined;
            if (existing === undefined) {
              throw new McpError(
                "approval_denied",
                `approval ${input.approval_id} 已消费但绑定效果不可读；需要人工对账`,
              );
            }
            return {
              task: this.decodeTask(this.taskFor(input.task_id)!),
              agreement: JSON.parse(existing.payload) as Record<string, unknown>,
              authorization,
            };
          }
          throw new McpError(
            "approval_denied",
            `approval ${input.approval_id} 已被消费（一次性），且请求内容不同`,
          );
        }
        if (fresh.status !== "approved") {
          // review P1-2（A325 收口）：消费时点必须仍是 approved——跨连接
          // await 窗口内被 deny/回退到 pending 的审批不得消费。
          throw new McpError(
            "approval_denied",
            `approval ${input.approval_id} 状态=${fresh.status}，消费时点必须为 approved`,
          );
        }
      }
      // review P1-2（A331 校准）：候选 fresh 强核对**所有真实消费分支**生效
      //——此前仅 approval 分支覆盖，合法 auto（无审批）路径仍旧 snapshot。
      // 同短事务内重取候选：ID 仍在、状态仍 succeeded、**重算 contentDigest
      // 与本次绑定 termsDigest 一致**（锁外旧 snapshot 不能默认最新）。
      // 任务/候选 expiry 按既有合同（上方 task.expires_at 检查）核，不新加 TTL。
      const freshCandidate = this.store
        .listCandidates(input.task_id)
        .find((c) => c.candidate_id === input.candidate_id);
      if (freshCandidate === undefined) {
        throw new McpError(
          "invalid_params",
          `candidate ${input.candidate_id} 已不存在于任务（候选状态已推进）`,
        );
      }
      if (freshCandidate.status !== "succeeded") {
        throw new McpError(
          "authorization_denied",
          `候选状态已推进为 ${freshCandidate.status}，不再可接受`,
        );
      }
      if (acceptedTermsDigest(freshCandidate) !== termsDigest) {
        throw new McpError(
          "approval_denied",
          "候选内容已变化（fresh 摘要与本次绑定不一致），需重新获取报价",
        );
      }
      // 崩溃孤儿复用：事务内查同 (task, terms_digest) 既有 agreement（此前
      // 崩溃留下的已提交行）——复用同一 ID，效果恰一次。
      const orphan = this.store.findAgreementByTerms(input.task_id, termsDigest);
      const agreementId = orphan !== undefined ? orphan.agreement_id : `agreement-${uuidv7()}`;
      const agreement = {
        agreement_id: agreementId,
        task_id: input.task_id,
        negotiation_id: (candidate.provenance as { negotiation_id?: string } | undefined)
          ?.negotiation_id,
        terms_digest: termsDigest,
        // 成交条款快照：此前只存 digest，协议里没有金额，导致"接受 ¥151.05"
        // 无法被任何下游复算/展示，digest 又指向旧候选 ¥159。
        ...(latestAgreedTerms !== undefined ? { agreed_terms: latestAgreedTerms } : {}),
        created_at: now,
        binding_effect: "nonbinding",
        creates_order: false,
        reserves_inventory: false,
        authorizes_payment: false,
        accepted_candidate_id: input.candidate_id,
        authorization_id: authorization.authorization_id,
        ...(merchantAgreement !== undefined ? { merchant_agreement: merchantAgreement } : {}),
      };
      if (orphan === undefined) {
        this.store.createAgreement({
          agreement_id: agreementId,
          task_id: input.task_id,
          negotiation_id: agreement.negotiation_id,
          terms_digest: termsDigest,
          created_at: now,
          expires_at: undefined,
          payload: JSON.stringify(agreement),
        });
      }
      const updated = this.store.updateTask(input.task_id, {
        status: "succeeded",
        payload: JSON.stringify({
          ...this.decodeTask(freshTask),
          agreement_id: agreementId,
          status: "succeeded",
          updated_at: now,
        }),
      }, freshTask);
      if (input.approval_id !== undefined) {
        const approval = this.approvalFor(input.approval_id);
        if (approval !== undefined) {
          this.store.setApproval(approval.task_id, {
            ...approval,
            status: "used",
            authorization_json: JSON.stringify({
              ...safeParseJson(approval.authorization_json),
              consumed: { ref: agreementId, binding: consumedBinding, kind: "agreement" },
            }),
          });
        }
      }
      const committed = { task: this.decodeTask(updated), agreement, authorization };
      // K5：本地协议已提交且含有效 merchant_agreement → 上报“协议已接受
      // 并提交”。纯本地候选（无 merchant_agreement）不入队；上报失败不
      // 阻塞业务（outbox 退避重试，同 event_id 幂等补报）。
      const receipts = this.commerceReceipts;
      if (receipts !== undefined && merchantAgreement !== undefined && receiptBinding === receipts.binding) {
        const merchantAgreementId = String(
          (merchantAgreement as { agreement_id?: unknown }).agreement_id ?? "",
        );
        const provenance = candidate.provenance as {
          negotiation_id?: string;
          offer_id?: string;
        } | undefined;
        if (
          merchantAgreementId !== "" &&
          typeof provenance?.negotiation_id === "string" &&
          typeof provenance.offer_id === "string"
        ) {
          const intent = {
            event_id: `buyer-agreement:${agreementId}`,
            event_type: "buyer_agreement_accepted" as const,
            merchant_id: String(candidate.merchant_id),
            negotiation_id: provenance.negotiation_id,
            merchant_agreement_id: merchantAgreementId,
            accepted_offer_id: provenance.offer_id,
            terms_digest: termsDigest,
            buyer_binding: receipts.binding,
            occurred_at: now,
          };
          this.store.setAgreementReceiptBinding(agreementId, receiptBinding);
          receipts.dispatcher.record(intent);
          receipts.dispatcher.kick();
        }
      }
      return committed;
    });  }

  // ---- Northbound：kiwi_get_agreement ---------------------------------------

  getAgreement(agreementId: string): { agreement: Record<string, unknown> } {
    const stored = this.agreementFor(agreementId);
    if (stored === undefined) {
      throw new McpError("agreement_not_found", `agreement ${agreementId} not found`);
    }
    return { agreement: this.parsePayload(stored.payload) };
  }

  async requestAgreementAlipayQr(agreementId: string): Promise<AlipayQrView> {
    const { agreement } = this.getAgreement(agreementId);
    const binding = parseAlipayQrAgreement(agreement.merchant_agreement);
    const candidate = typeof agreement.task_id === "string" && this.taskFor(agreement.task_id) !== undefined
      ? this.store.listCandidates(agreement.task_id).find((item) => item.candidate_id === agreement.accepted_candidate_id)
      : undefined;
    const endpoint = asRecord(candidate?.provenance).a2a_endpoint;
    if (binding === undefined || typeof endpoint !== "string" || this.negotiator?.requestAlipayQr === undefined) {
      return { status: "unavailable" };
    }
    try { return await this.negotiator.requestAlipayQr(endpoint, binding); }
    catch { return { status: "unavailable" }; }
  }

  // ---- Northbound：kiwi_handoff ---------------------------------------------

  async handoff(input: {
    agreement_id: string;
    /** 缺省触发 ASK 审批创建（approval_required 结构化返回，宿主 kiwi_approve 后重试）。 */
    approval_id?: string;
    destination_type: string;
    url?: string;
  }): Promise<{
    handoff_ref: { handoff_id: string; destination_type: string; url?: string };
    authorization: AuthorizationRecord;
  }> {
    const stored = this.agreementFor(input.agreement_id);
    if (stored === undefined) {
      throw new McpError("agreement_not_found", `agreement ${input.agreement_id} not found`);
    }
    // Generic hosts cannot privately display this collection. Classify the stored
    // agreement independently of the requested type/URL, including legacy term shapes.
    const rejectCollectionHandoff = (agreement: StoredAgreement): void => {
      const payload = this.parsePayload(agreement.payload) as Record<string, unknown>;
      const merchant = asRecord(payload.merchant_agreement);
      if (isAlipayCollectionDestination(input.url) ||
          isAlipayCollectionAgreement(payload.agreed_terms, payload.handoff_destination) ||
          isAlipayCollectionAgreement(merchant.agreed_terms, merchant.handoff_destination)) {
        throw new McpError("authorization_denied", ALIPAY_PRIVATE_DISPLAY_REQUIRED);
      }
    };
    rejectCollectionHandoff(stored);
    // URL 类目的地未显式给 url 时，回落到商家报价里的 handoff_destination：
    // 商家已经给出了真实购买入口，宿主无需（也常无法）猜一个 URL。
    let resolvedUrl = input.url;
    if (resolvedUrl === undefined && isUrlDestinationType(input.destination_type as DestinationType)) {
      const payload = this.parsePayload(stored.payload) as Record<string, unknown>;
      const agreed = payload.agreed_terms as Record<string, unknown> | undefined;
      const direct = agreed?.handoff_destination;
      const item = Array.isArray(agreed?.items) ? (agreed.items as Array<Record<string, unknown>>)[0] : undefined;
      const fallback = item?.handoff_destination;
      const candidate = typeof direct === "string" ? direct : typeof fallback === "string" ? fallback : undefined;
      if (candidate !== undefined) resolvedUrl = candidate;
    }
    // A 卡：目的地先归一；非法即拒绝，且不落任何意图/审批行。
    const destination = this.normalizeHandoffDestination({ ...input, url: resolvedUrl });
    // A 卡：ask 且无 approval_id 时，必须在泛型 evaluateAuthorization 之前
    // 走意图感知的 ASK——否则 evaluateAuthorization 会先写一条无目的地审批。
    if (input.approval_id === undefined && policyActionMode(this.policySnapshot, "handoff") === "ask") {
      const approval_id = this.requestHandoffApproval({ agreement: stored, destination });
      throw new McpError("approval_required", "action=handoff 需要持久审批", { approval_id });
    }
    // review P1-2（A316 校准）：handoff 消费绑定 = 结构化 canonical digest
    //（agreement/destination/url），无分隔符歧义。
    const consumedBinding = this.consumeBinding({
      agreement_id: input.agreement_id,
      destination_type: destination.destination_type,
      url: destination.url,
    });
    const authorization = await this.evaluateAuthorization("handoff", {
      taskId: stored.task_id,
      approvalId: input.approval_id,
      approvalConsumedBinding: consumedBinding,
    });
    if (authorization.effective_decision !== "granted") {
      throw new McpError("authorization_denied", "Handoff 未获五层授权", { authorization });
    }
    if (input.approval_id === undefined) {
      return this.store.transaction(() => {
        const handoffId = this.store.rememberHandoff(input.agreement_id, consumedBinding, `handoff-${uuidv7()}`);
        const handoffRef = {
          handoff_id: handoffId,
          destination_type: destination.destination_type,
          ...(destination.url !== null ? { url: destination.url } : {}),
        };
        this.enqueueHandoffReceipt(stored, handoffId);
        return { handoff_ref: handoffRef, authorization };
      });
    }
    // review P1-2（A316 校准）：短事务原子消费——事务内重读审批、生成 ref、
    // 消费；同绑定重放返回**库里记录的同一 ref**（非虚构）；失败 ROLLBACK
    // 不烧毁审批。
    return this.store.transaction(() => {
      const approval = this.approvalFor(input.approval_id as string);
      if (approval === undefined) {
        throw new McpError("invalid_params", `approval ${input.approval_id} 不存在`);
      }
      // A 卡：同事务重读 task/agreement，核验意图（含 agreement 摘要、terms 现值、
      // policy 摘要与全部有效期限）；旧审批（无 intent）在此拒绝。
      const freshTask = this.taskFor(approval.task_id);
      if (freshTask === undefined) {
        throw new McpError("task_not_found", `task ${approval.task_id} not found`);
      }
      const freshAgreement = this.agreementFor(input.agreement_id);
      if (freshAgreement === undefined) {
        throw new McpError("agreement_not_found", `agreement ${input.agreement_id} not found`);
      }
      rejectCollectionHandoff(freshAgreement);
      this.assertHandoffIntentMatches({
        approval,
        task: freshTask,
        agreement: freshAgreement,
        destination,
      });
      if (approval.status === "used") {
        const consumed = this.approvalConsumed(approval);
        if (consumed !== undefined && consumed.binding === consumedBinding) {
          // K6：重放返回库中同一 ref——补报同一 event_id（Catalog 幂等吸收）。
          this.enqueueHandoffReceipt(freshAgreement, consumed.ref);
          return {
            handoff_ref: {
              handoff_id: consumed.ref,
              destination_type: destination.destination_type,
              ...(destination.url !== null ? { url: destination.url } : {}),
            },
            authorization,
          };
        }
        throw new McpError(
          "approval_denied",
          `approval ${input.approval_id} 已被消费（一次性），且请求内容不同`,
        );
      }
      const handoffRef = {
        handoff_id: `handoff-${uuidv7()}`,
        destination_type: destination.destination_type,
        ...(destination.url !== null ? { url: destination.url } : {}),
      };
      this.store.setApproval(approval.task_id, {
        ...approval,
        status: "used",
        authorization_json: JSON.stringify({
          ...safeParseJson(approval.authorization_json),
          consumed: { ref: handoffRef.handoff_id, binding: consumedBinding, kind: "handoff" },
        }),
      });
      // K6：交接审批消费、handoff_ref 实际生成 → 上报“已生成交接记录”。
      this.enqueueHandoffReceipt(freshAgreement, handoffRef.handoff_id);
      return { handoff_ref: handoffRef, authorization };
    });
  }

  /**
   * K6：交接事实上报（被拒绝的审批与未实际生成的交接不会走到这里）。
   * 引用取自协议（磋商号 + 被接受报价 + 条款摘要）；event_id 绑定
   * handoff_id（稳定、可重放）；上报失败不阻塞交接。
   */
  private enqueueHandoffReceipt(
    storedAgreement: { payload: string },
    handoffId: string,
  ): void {
    const receipts = this.commerceReceipts;
    if (receipts === undefined) return;
    try {
      const payload = JSON.parse(storedAgreement.payload) as {
        agreement_id?: unknown;
        task_id?: unknown;
        merchant_agreement?: { agreement_id?: unknown };
        negotiation_id?: unknown;
        terms_digest?: unknown;
        accepted_candidate_id?: unknown;
      };
      if (typeof payload.agreement_id !== "string" ||
          this.store.agreementReceiptBinding(payload.agreement_id) !== receipts.binding) return;
      const merchantAgreementId = String(payload.merchant_agreement?.agreement_id ?? "");
      const negotiationId = typeof payload.negotiation_id === "string" ? payload.negotiation_id : undefined;
      if (merchantAgreementId === "" || negotiationId === undefined) return;
      let offerId: string | undefined;
      let merchantId: string | undefined;
      if (typeof payload.task_id === "string") {
        const candidate = this.store
          .listCandidates(payload.task_id)
          .find((c) => c.candidate_id === payload.accepted_candidate_id);
        const provenance = candidate?.provenance as { offer_id?: unknown } | undefined;
        if (typeof provenance?.offer_id === "string") offerId = provenance.offer_id;
        if (typeof candidate?.merchant_id === "string") merchantId = candidate.merchant_id;
      }
      if (merchantId === undefined || offerId === undefined) return;
      receipts.dispatcher.record({
          event_id: `buyer-handoff:${handoffId}`,
          event_type: "buyer_handoff_generated",
          merchant_id: merchantId,
          entry_type: "handoff_record",
          quote_ref: {
            negotiation_id: negotiationId,
            // 设计要求报价引用含磋商号与报价号；缺报价号（历史窗口）宁可少报。
            offer_id: offerId ?? "",
            ...(typeof payload.terms_digest === "string" ? { terms_digest: payload.terms_digest } : {}),
          },
          handoff_ref: handoffId,
          occurred_at: this.now(),
        });
      receipts.dispatcher.kick();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  // ---- 持久审批（宿主适配面；kiwi_approve / kiwi_reject 为 MCP 工具）----------

  // ---- A 卡：handoff 意图（版本化、摘要不含自身、与 approval 同事务）----------

  /** 目的地归一：类型词表校验 + URL 归一（http/https、无凭据、无 fragment）。 */
  private normalizeHandoffDestination(input: {
    destination_type: string;
    url?: string;
  }): { destination_type: DestinationType; url: string | null } {
    if (!isDestinationType(input.destination_type)) {
      throw new McpError("invalid_params", `未知 destination_type：${String(input.destination_type)}`);
    }
    const type = input.destination_type;
    let url: string | null = null;
    if (input.url !== undefined) {
      let parsed: URL;
      try {
        parsed = new URL(input.url);
      } catch {
        throw new McpError("invalid_params", `destination url 不是合法绝对 URL：${input.url}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new McpError("invalid_params", `destination url 必须是 http(s)：${input.url}`);
      }
      if (parsed.username !== "" || parsed.password !== "") {
        throw new McpError("invalid_params", "destination url 不得内嵌凭据");
      }
      if (parsed.hash !== "") {
        throw new McpError("invalid_params", "destination url 不得携带 fragment");
      }
      url = parsed.href;
    }
    if (isUrlDestinationType(type) && url === null) {
      throw new McpError("invalid_params", `destination_type=${type} 必须提供 url`);
    }
    if (isSessionDestinationType(type) && url !== null) {
      throw new McpError("invalid_params", `destination_type=${type} 不得携带 url（会话类为 opaque ref）`);
    }
    return { destination_type: type, url };
  }

  /** 意图对象（不含 intent_digest）；字段集固定，缺失一律 null。 */
  private buildHandoffIntent(args: {
    task: StoredTask;
    agreement: StoredAgreement;
    destination: { destination_type: DestinationType; url: string | null };
    issuedAt: string;
    expiresAt: string;
  }): StoredHandoffIntent {
    const body = {
      intent_version: HANDOFF_INTENT_VERSION,
      action: "handoff" as const,
      task_id: args.task.task_id,
      agreement_id: args.agreement.agreement_id,
      destination_type: args.destination.destination_type,
      url: args.destination.url,
      agreement_sha256: `sha256:${sha256Hex(args.agreement.payload)}`,
      terms_digest: args.agreement.terms_digest ?? null,
      policy_id: this.policySnapshot.policy_id,
      policy_digest: this.policyDigest,
      issued_at: args.issuedAt,
      expires_at: args.expiresAt,
    };
    return { intent_id: `intent-${uuidv7()}`, intent_digest: contentDigest(body), ...body };
  }

  /**
   * 意图感知的 ASK：在泛型 evaluateAuthorization 之前由 handoff 调用，
   * 同事务写 intent 与 approval，杜绝"先产生无目的地审批再补绑定"。
   */
  private requestHandoffApproval(args: {
    agreement: StoredAgreement;
    destination: { destination_type: DestinationType; url: string | null };
  }): string {
    const nowIso = this.now();
    const nowMs = Date.parse(nowIso);
    const task = this.taskFor(args.agreement.task_id);
    if (task === undefined) throw new McpError("task_not_found", `task ${args.agreement.task_id} not found`);
    // policy 自身期限在 ASK 侧同样独立校验（同一 now 样本）。
    this.assertPolicyActive(nowMs);
    const taskExpiry = task.expires_at === undefined ? Number.NaN : Date.parse(task.expires_at);
    if (!Number.isFinite(taskExpiry) || taskExpiry <= nowMs) {
      throw new McpError("invalid_params", `task ${task.task_id} 已过期或缺少有效期限`);
    }
    if (args.agreement.expires_at != null) {
      const agreementExpiry = Date.parse(args.agreement.expires_at);
      if (!Number.isFinite(agreementExpiry) || agreementExpiry <= nowMs) {
        throw new McpError("invalid_params", `agreement ${args.agreement.agreement_id} 已过期或期限非法`);
      }
    }
    const intent = this.buildHandoffIntent({
      task,
      agreement: args.agreement,
      destination: args.destination,
      issuedAt: nowIso,
      expiresAt: task.expires_at as string,
    });
    return this.store.transaction(() => {
      this.store.setHandoffIntent(intent);
      const created = this.requestApproval({
        task_id: task.task_id,
        action: "handoff",
        candidate_digest: undefined,
      });
      if (!this.store.bindApprovalIntent(created.approval_id, intent.intent_digest)) {
        throw new McpError("approval_denied", `approval ${created.approval_id} 无法绑定意图`);
      }
      return created.approval_id;
    });
  }

  /**
   * 由存储的 intent 重建 canonical body（字段集与 `buildHandoffIntent` 完全一致，
   * 排除 `intent_digest` 自身）。任何字段被改都会改变重算摘要。
   */
  private handoffIntentBody(intent: StoredHandoffIntent): Record<string, unknown> {
    return {
      intent_version: intent.intent_version,
      action: "handoff",
      task_id: intent.task_id,
      agreement_id: intent.agreement_id,
      destination_type: intent.destination_type,
      url: intent.url ?? null,
      agreement_sha256: intent.agreement_sha256,
      terms_digest: intent.terms_digest ?? null,
      policy_id: intent.policy_id,
      policy_digest: intent.policy_digest,
      issued_at: intent.issued_at,
      expires_at: intent.expires_at,
    };
  }

  /** policy 自身期限必须独立有效（不能只靠 DB 其它期限间接代表）。 */
  private assertPolicyActive(nowMs: number): void {
    const raw = (this.policySnapshot as { expires_at?: unknown }).expires_at;
    const ms = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms) || ms <= nowMs) {
      throw new McpError("approval_denied", "委托策略已过期或缺少有效期限");
    }
  }

  /** 消费前的意图核验：重算摘要 + 逐字段 + 重算 agreement 摘要 + 现值 terms + policy 期限/摘要 + 全部期限。 */
  private assertHandoffIntentMatches(args: {
    approval: StoredApproval;
    task: StoredTask;
    agreement: StoredAgreement;
    destination: { destination_type: DestinationType; url: string | null };
  }): StoredHandoffIntent {
    if (args.approval.action !== "handoff") {
      throw new McpError("approval_denied", `approval ${args.approval.approval_id} 动作不是 handoff`);
    }
    if (args.approval.intent_digest === undefined) {
      throw new McpError(
        "approval_denied",
        `approval ${args.approval.approval_id} 缺少 handoff 意图（旧审批），请重新 ASK`,
      );
    }
    const intent = this.handoffFor(args.approval.intent_digest);
    if (intent === undefined) {
      throw new McpError("approval_denied", `approval ${args.approval.approval_id} 的意图不存在`);
    }
    const nowMs = Date.parse(this.now());
    // (1) policy 自身期限独立校验（同一 now 样本）。
    this.assertPolicyActive(nowMs);
    // (2) 重建 canonical body 并重算摘要：必须同时等于存储摘要与 approval 绑定，
    //     防止"只改持久字段、摘要与绑定不动"的漂移。
    const rebuiltDigest = contentDigest(this.handoffIntentBody(intent));
    if (rebuiltDigest !== intent.intent_digest || rebuiltDigest !== args.approval.intent_digest) {
      throw new McpError("approval_denied", "handoff 意图摘要与存储不一致（内容被改动）");
    }
    const expiries = [intent.expires_at, args.approval.expires_at, args.task.expires_at];
    if (args.agreement.expires_at != null) expiries.push(args.agreement.expires_at);
    for (const value of expiries) {
      if (value === undefined) continue;
      const ms = Date.parse(value);
      if (!Number.isFinite(ms) || ms <= nowMs) {
        throw new McpError("approval_denied", `handoff 期限已过或非法：${String(value)}`);
      }
    }
    const mismatch: string[] = [];
    if (intent.intent_version !== HANDOFF_INTENT_VERSION) mismatch.push("intent_version");
    if (intent.task_id !== args.task.task_id) mismatch.push("task_id");
    if (intent.agreement_id !== args.agreement.agreement_id) mismatch.push("agreement_id");
    if (intent.destination_type !== args.destination.destination_type) mismatch.push("destination_type");
    if (intent.url !== args.destination.url) mismatch.push("url");
    if (intent.agreement_sha256 !== `sha256:${sha256Hex(args.agreement.payload)}`) mismatch.push("agreement_sha256");
    if (intent.terms_digest !== (args.agreement.terms_digest ?? null)) mismatch.push("terms_digest");
    if (intent.policy_digest !== this.policyDigest) mismatch.push("policy_digest");
    if (intent.policy_id !== this.policySnapshot.policy_id) mismatch.push("policy_id");
    if (mismatch.length > 0) {
      throw new McpError("approval_denied", `handoff 意图与当前请求不一致：${mismatch.join(",")}`);
    }
    return intent;
  }

  /** 创建 pending 审批记录（ASK 动作触发）。返回持久 approval_id。 */
  requestApproval(input: {
    task_id: string;
    action: "accept_nonbinding" | "handoff" | "sensitive_disclosure";
    candidate_digest?: string;
  }): { approval_id: string } {
    const task = this.taskFor(input.task_id);
    if (task === undefined) throw new McpError("task_not_found", `task ${input.task_id} not found`);
    const approvalId = `approval-${uuidv7()}`;
    const approval: StoredApproval = {
      approval_id: approvalId,
      task_id: input.task_id,
      action: input.action,
      status: "pending",
      candidate_digest: input.candidate_digest,
      expires_at: task.expires_at,
    };
    this.store.setApproval(input.task_id, approval);
    return { approval_id: approvalId };
  }

  /** 批准一个 pending 审批（绑定授权记录）。 */
  approveApproval(input: { approval_id: string; authorization: AuthorizationRecord }): void {
    const stored = this.approvalFor(input.approval_id);
    if (stored === undefined) throw new McpError("invalid_params", `approval ${input.approval_id} not found`);
    if (stored.status !== "pending" || this.approvalConsumed(stored) !== undefined) {
      throw new McpError("approval_denied", `approval ${input.approval_id} 状态=${stored.status}，只能批准未消费的 pending 审批`);
    }
    const decidedAt = this.now();
    if (stored.expires_at !== undefined && (!Number.isFinite(Date.parse(stored.expires_at)) || Date.parse(stored.expires_at) < Date.parse(decidedAt))) {
      throw new McpError("approval_denied", `approval ${input.approval_id} 已过期`);
    }
    if (!this.store.approvePending(stored, JSON.stringify(input.authorization), decidedAt)) {
      throw new McpError("approval_denied", `approval ${input.approval_id} 已改变或过期，不能覆盖既有决定`);
    }
  }

  /** 拒绝一个 pending 审批（deny 路径；deny 优先，§5.5）。 */
  rejectApproval(input: { approval_id: string; reason?: string }): void {
    const stored = this.approvalFor(input.approval_id);
    if (stored === undefined) throw new McpError("invalid_params", `approval ${input.approval_id} not found`);
    this.store.setApproval(stored.task_id, {
      ...stored,
      status: "denied",
      decided_at: this.now(),
      authorization_json: JSON.stringify({
        reason: input.reason ?? "rejected by operator",
        decided_at: this.now(),
      }),
    });
  }

  /**
   * 宿主批准一个 pending 审批（ASK 门北向面）。自含授权记录——宿主只需给出
   * approval_id（来自 approval_required 结构化结果），无需构造 AuthorizationRecord。
   * 写操作：宿主在向用户呈现协议摘要并获确认后调用；后续携 approval_id 重试
   * kiwi_accept_agreement / kiwi_handoff。
   */
  approve(input: { approval_id: string; note?: string }): {
    approval_id: string;
    status: "approved";
    decided_at: string;
  } {
    const stored = this.approvalFor(input.approval_id);
    if (stored === undefined) throw new McpError("invalid_params", `approval ${input.approval_id} not found`);
    if (stored.status !== "pending") {
      throw new McpError(
        "approval_denied",
        `approval ${input.approval_id} 状态=${stored.status}，只能批准 pending 审批`,
      );
    }
    const expiresAt = stored.expires_at ?? "2099-12-31T23:59:59Z";
    const decidedAt = this.now();
    const authorization: AuthorizationRecord = {
      authorization_id: `authz-${uuidv7()}`,
      action: stored.action as BuyerAction,
      subject: {
        buyer_agent_id: this.buyerAgentId,
        session_id: this.sessionId,
        delegation_id: this.policy.policy_id,
        expires_at: expiresAt,
      },
      layers: {
        runtime_approval: {
          status: "allowed",
          reason: `approved by host${input.note !== undefined ? `: ${input.note}` : ""}`,
        },
      },
      effective_decision: "granted",
      expires_at: expiresAt,
      decided_at: decidedAt,
    };
    this.approveApproval({ approval_id: input.approval_id, authorization });
    return { approval_id: input.approval_id, status: "approved", decided_at: decidedAt };
  }

  /** 宿主拒绝一个 pending 审批（deny 优先路径；拒绝后不可再批准）。 */
  reject(input: { approval_id: string; reason?: string }): {
    approval_id: string;
    status: "denied";
    decided_at: string;
  } {
    const stored = this.approvalFor(input.approval_id);
    if (stored === undefined) throw new McpError("invalid_params", `approval ${input.approval_id} not found`);
    if (stored.status !== "pending") {
      throw new McpError(
        "approval_denied",
        `approval ${input.approval_id} 状态=${stored.status}，只能拒绝 pending 审批`,
      );
    }
    this.rejectApproval({ approval_id: input.approval_id, reason: input.reason });
    return { approval_id: input.approval_id, status: "denied", decided_at: this.now() };
  }

  // ---- 五层授权（§5.5 deny 优先）---------------------------------------------

  async evaluateAuthorization(
    action: BuyerAction,
    opts: {
      taskId: string;
      candidateId?: string;
      candidateDigest?: string;
      approvalId?: string;
      /** review P1-2（返修）：已消费审批的安全重放绑定——匹配时放行（返回
       *  同一效果），不匹配照旧拒绝。 */
      approvalConsumedBinding?: string;
    },
  ): Promise<AuthorizationRecord> {
    const layers: Record<string, { status: "allowed" | "denied"; reason?: string }> = {
      package_trust: { status: "allowed", reason: "signed kiwi-buyer-mcp package, version pinned" },
      host_tool_policy: { status: "allowed", reason: "host invoked the tool within its policy" },
      runtime_approval: { status: "allowed", reason: "no approval gate for this action" },
      kiwi_delegation_policy: { status: "allowed" },
      merchant_hard_policy: { status: "allowed", reason: "within merchant hard policy" },
    };

    // 第 4 层：DelegationPolicy
    const mode = policyActionMode(this.policy, action);
    if (mode === "never") {
      layers.kiwi_delegation_policy = { status: "denied", reason: `action=${action} 委托=never` };
    } else if (mode === "ask") {
      // ASK：必须有已批准的持久审批；approval 动作必须与请求动作一致。
      const expectedAction = action === "accept_nonbinding" ? "accept_nonbinding" : "handoff";
      const approval = opts.approvalId !== undefined ? this.approvalFor(opts.approvalId) : undefined;
      if (opts.approvalId !== undefined && approval === undefined) {
        throw new McpError("approval_required", `approval ${opts.approvalId} 不存在`, {
          approval_id: opts.approvalId,
        });
      }
      if (approval === undefined) {
        const created = this.requestApproval({
          task_id: opts.taskId,
          action: expectedAction,
          candidate_digest: opts.candidateDigest,
        });
        throw new McpError("approval_required", `action=${action} 需要持久审批`, {
          approval_id: created.approval_id,
        });
      }
      if (approval.action !== expectedAction) {
        layers.runtime_approval = {
          status: "denied",
          reason: `approval ${approval.approval_id} 动作=${approval.action} 与请求 ${action} 不一致`,
        };
      } else if (approval.task_id !== opts.taskId) {
        // review P1-2：审批必须属于当前任务——跨任务重放他任务的批准即拒。
        layers.runtime_approval = {
          status: "denied",
          reason: `approval ${approval.approval_id} 属于任务 ${approval.task_id}，与请求任务 ${opts.taskId} 不一致`,
        };
      } else if (
        // review P1-2：候选绑定——批准时的 digest 与当前候选不一致（含批准时
        // 未绑定候选）即拒；对照 auth/merchant-oauth.ts 的既有比对纪律。
        (opts.candidateDigest !== undefined &&
          (approval.candidate_digest === undefined ||
            approval.candidate_digest !== opts.candidateDigest))
      ) {
        layers.runtime_approval = {
          status: "denied",
          reason: `approval ${approval.approval_id} 未绑定当前候选（digest 不一致）`,
        };
      } else if (approval.status === "used") {
        // review P1-2（A316 校准）：一次性消费——已消费审批只在「同逻辑重放」
        //（canonical digest 绑定完全一致）时放行，调用方返回**库里既有**的
        // 同一效果；换 candidate/digest/action/target 一律拒绝。
        const consumed = this.approvalConsumed(approval);
        if (
          opts.approvalConsumedBinding !== undefined &&
          consumed !== undefined &&
          consumed.binding === opts.approvalConsumedBinding
        ) {
          layers.runtime_approval = {
            status: "allowed",
            reason: `idempotent replay of consumed approval ${approval.approval_id} (same binding)`,
          };
        } else {
          layers.runtime_approval = {
            status: "denied",
            reason: `approval ${approval.approval_id} 已被消费（一次性），且请求内容不同`,
          };
        }
      } else if (approval.status === "pending") {
        throw new McpError("approval_required", `approval ${approval.approval_id} 待审批`, {
          approval_id: approval.approval_id,
        });
      } else if (approval.status === "denied" || approval.status === "expired") {
        layers.runtime_approval = {
          status: "denied",
          reason: `approval ${approval.approval_id} 状态=${approval.status}`,
        };
      } else {
        layers.runtime_approval = {
          status: "allowed",
          reason: `persistent approval ${approval.approval_id} approved`,
        };
      }
      // ASK 动作的 delegation 层只有在审批存在且有效时才允许。
      if (layers.runtime_approval.status === "allowed") {
        layers.kiwi_delegation_policy = { status: "allowed", reason: `action=${action} ask，审批已批` };
      }
    }
    // AUTO：delegation 层默认 allowed。

    // 硬约束（limits）：review P1-2 起对 accept 类动作核验候选价格/商家/币种/数量。
    const denyReason = this.limitViolation(action, {
      taskId: opts.taskId,
      candidateId: opts.candidateId,
    });
    if (denyReason !== undefined) {
      layers.merchant_hard_policy = { status: "denied", reason: denyReason };
    }

    const denied = Object.values(layers).some((l) => l.status === "denied");
    const authorization: AuthorizationRecord = {
      authorization_id: `authz-${uuidv7()}`,
      action,
      subject: {
        buyer_agent_id: this.buyerAgentId,
        session_id: this.sessionId,
        delegation_id: this.policy.policy_id,
        expires_at: this.policy.expires_at,
      },
      layers,
      effective_decision: denied ? "denied" : "granted",
      ...(opts.approvalId !== undefined ? { approval_id: opts.approvalId } : {}),
      expires_at: this.policy.expires_at,
      decided_at: this.now(),
    };
    // 冻结 schema 强制 deny-wins 不变量；非法即内部错误。
    const errors = validateEffectiveAuthorization(authorization);
    if (errors.length > 0) {
      throw new McpError(
        "internal_error",
        `EffectiveAuthorization 违反冻结契约：${errors.join("; ")}`,
        { authorization, errors },
      );
    }
    return authorization;
  }

  /**
   * review P1-2（A319 校准）：**实际外发 counter 提案**的限额门——对最终
   * 结构化提案（而非旧候选）核验币种/单位/数量总量/单价/合计/安全 minor/
   * 商家白名单/deadline。由 negotiator 在 sendMessage 前调用；返回 undefined
   * = 放行。
   */
  checkCounterProposalLimits(proposal: {
    merchant_id: string;
    sku: string;
    currency: string;
    quantity_value: number;
    quantity_unit?: string;
    unit_price_minor: number;
    total_price_minor: number;
  }): string | undefined {
    const limits = this.policy.limits;
    if (limits === undefined) return undefined;
    if (
      limits.deadline !== undefined &&
      Date.parse(limits.deadline) < Date.parse(this.now())
    ) {
      return `delegation deadline ${limits.deadline} 已过期`;
    }
    if (
      limits.allowed_merchants !== undefined &&
      !limits.allowed_merchants.includes(proposal.merchant_id)
    ) {
      return `merchant ${proposal.merchant_id} 不在 allowed_merchants`;
    }
    const terms: CandidateQuoteTerms = {
      currency: proposal.currency,
      items: [
        {
          sku: proposal.sku,
          quantity_value: proposal.quantity_value,
          ...(proposal.quantity_unit !== undefined ? { quantity_unit: proposal.quantity_unit } : {}),
          unit_price_minor: proposal.unit_price_minor,
        },
      ],
      total_price_minor: proposal.total_price_minor,
    };
    return this.termsFactsViolation(terms);
  }

  /** 结构化报价事实的约束核验（accept/counter 共用；缺事实 fail-closed）。 */
  private termsFactsViolation(terms: CandidateQuoteTerms): string | undefined {
    const limits = this.policy.limits;
    if (limits === undefined) return undefined;
    if (typeof terms.currency !== "string" || terms.currency === "") {
      return "结构化报价缺币种，无法核验委托约束（fail-closed）";
    }
    if (
      limits.allowed_currencies !== undefined &&
      !limits.allowed_currencies.includes(terms.currency)
    ) {
      return `币种 ${terms.currency} 不在 allowed_currencies`;
    }
    if (!Array.isArray(terms.items) || terms.items.length === 0) {
      return "结构化报价无明细行，无法核验委托约束（fail-closed）";
    }
    for (const item of terms.items) {
      if (!Number.isSafeInteger(item.unit_price_minor) || item.unit_price_minor < 0) {
        return "明细单价不是安全整数 minor（拒绝非整数货币）";
      }
      if (
        typeof item.quantity_value !== "number" ||
        !Number.isFinite(item.quantity_value) ||
        item.quantity_value <= 0
      ) {
        return "明细数量必须为正数（KNP number>0）";
      }
    }
    if (!Number.isSafeInteger(terms.total_price_minor) || terms.total_price_minor < 0) {
      return "总价不是安全整数 minor（拒绝非整数货币）";
    }
    if (
      limits.max_quantity !== undefined &&
      typeof limits.max_quantity.unit === "string" &&
      limits.max_quantity.unit !== ""
    ) {
      const bad = terms.items.find(
        (it) =>
          typeof it.quantity_unit !== "string" ||
          it.quantity_unit === "" ||
          it.quantity_unit !== limits.max_quantity!.unit,
      );
      if (bad !== undefined) {
        return `明细数量单位缺失或与 max_quantity.unit(${limits.max_quantity.unit}) 不一致`;
      }
    }
    if (limits.max_unit_price !== undefined) {
      if (limits.max_unit_price.currency !== terms.currency) {
        return `max_unit_price 币种(${limits.max_unit_price.currency})与报价币种(${terms.currency})不绑定`;
      }
      const over = terms.items.find(
        (it) => it.unit_price_minor > limits.max_unit_price!.amount_minor,
      );
      if (over !== undefined) {
        return `单价 ${over.unit_price_minor} minor 超过 max_unit_price ${limits.max_unit_price.amount_minor}`;
      }
    }
    if (limits.max_total_price !== undefined) {
      if (limits.max_total_price.currency !== terms.currency) {
        return `max_total_price 币种(${limits.max_total_price.currency})与报价币种(${terms.currency})不绑定`;
      }
      const computed = terms.items.reduce(
        (sum, it) => sum + it.unit_price_minor * it.quantity_value,
        0,
      );
      if (!Number.isSafeInteger(computed)) {
        return "总价明细合计不是安全整数 minor（拒绝非整数货币）";
      }
      if (computed !== terms.total_price_minor) {
        return "结构化报价总价与明细合计不一致（不可信报价）";
      }
      if (terms.total_price_minor > limits.max_total_price.amount_minor) {
        return `总价 ${terms.total_price_minor} minor 超过 max_total_price ${limits.max_total_price.amount_minor}`;
      }
    }
    if (limits.max_quantity !== undefined) {
      const totalQty = terms.items.reduce((sum, it) => sum + it.quantity_value, 0);
      if (!Number.isFinite(totalQty) || totalQty > limits.max_quantity.value) {
        return `数量总量 ${totalQty} 超过 max_quantity ${limits.max_quantity.value}`;
      }
    }
    return undefined;
  }

  private limitViolation(
    action: BuyerAction,
    opts: { taskId?: string; candidateId?: string } = {},
  ): string | undefined {
    const limits = this.policy.limits;
    if (limits === undefined) return undefined;
    if (
      limits.deadline !== undefined &&
      Date.parse(limits.deadline) < Date.parse(this.now())
    ) {
      return `delegation deadline ${limits.deadline} 已过期`;
    }
    if (action === "payment") return "payment 恒为 never";

    // review P1-2（返修）：accept 类动作的约束核验**只信结构化报价事实**
    // （候选.terms，KNP offer 投影）。reply_text 正则/parseFloat 不是权威
    // 报价——格式可变、无币种/单位约束；缺事实即 fail-closed 拒绝。
    if (action === "accept_nonbinding" || action === "counter_offer") {
      // review P1-2（A316 补充校准）：counter_offer 外发与 accept 同一限额
      // 闸口——还价同样不得越委托约束。
      const { taskId, candidateId } = opts;
      if (taskId === undefined || candidateId === undefined) {
        return "accept 缺少任务/候选上下文，无法核验 limits";
      }
      const candidate = this.store
        .listCandidates(taskId)
        .find((c) => c.candidate_id === candidateId);
      if (candidate === undefined) return `候选 ${candidateId} 不存在于任务 ${taskId}`;
      const merchantId =
        typeof candidate.merchant_id === "string" ? candidate.merchant_id : undefined;
      if (
        limits.allowed_merchants !== undefined &&
        !limits.allowed_merchants.includes(merchantId ?? "")
      ) {
        return `merchant ${merchantId ?? "unknown"} 不在 allowed_merchants`;
      }

      const needsFacts =
        limits.max_unit_price !== undefined ||
        limits.max_total_price !== undefined ||
        limits.allowed_currencies !== undefined ||
        limits.max_quantity !== undefined;
      if (!needsFacts) return undefined;

      const terms = candidate.terms as CandidateQuoteTerms | undefined;
      if (terms === undefined) {
        return "候选无结构化报价事实（terms 缺失），无法核验委托约束（fail-closed）";
      }
      if (typeof terms.currency !== "string" || terms.currency === "") {
        return "结构化报价缺币种，无法核验委托约束（fail-closed）";
      }
      if (
        limits.allowed_currencies !== undefined &&
        !limits.allowed_currencies.includes(terms.currency)
      ) {
        return `币种 ${terms.currency} 不在 allowed_currencies`;
      }
      if (!Array.isArray(terms.items) || terms.items.length === 0) {
        return "结构化报价无明细行，无法核验委托约束（fail-closed）";
      }
      // money 必须安全整数 minor；quantity 为 KNP number>0（允许小数数量）
      for (const item of terms.items) {
        if (
          !Number.isSafeInteger(item.unit_price_minor) ||
          item.unit_price_minor < 0
        ) {
          return "明细单价不是安全整数 minor（拒绝非整数货币）";
        }
        if (typeof item.quantity_value !== "number" || !Number.isFinite(item.quantity_value) || item.quantity_value <= 0) {
          return "明细数量必须为正数（KNP number>0）";
        }
      }
      if (
        !Number.isSafeInteger(terms.total_price_minor) ||
        terms.total_price_minor < 0
      ) {
        return "总价不是安全整数 minor（拒绝非整数货币）";
      }
      // 单位绑定：声明了 limit 单位时，明细**缺失 unit 也拒**（缺失不能视
      // 为匹配——否则无单位行绕过声明单位约束）；不一致同样拒。
      if (
        limits.max_quantity !== undefined &&
        typeof limits.max_quantity.unit === "string" &&
        limits.max_quantity.unit !== ""
      ) {
        const bad = terms.items.find(
          (it) =>
            typeof it.quantity_unit !== "string" ||
            it.quantity_unit === "" ||
            it.quantity_unit !== limits.max_quantity!.unit,
        );
        if (bad !== undefined) {
          return `明细数量单位缺失或与 max_quantity.unit(${limits.max_quantity.unit}) 不一致`;
        }
      }
      if (limits.max_unit_price !== undefined) {
        if (limits.max_unit_price.currency !== terms.currency) {
          return `max_unit_price 币种(${limits.max_unit_price.currency})与报价币种(${terms.currency})不绑定`;
        }
        const over = terms.items.find(
          (it) => it.unit_price_minor > limits.max_unit_price!.amount_minor,
        );
        if (over !== undefined) {
          return `单价 ${over.unit_price_minor} minor 超过 max_unit_price ${limits.max_unit_price.amount_minor}`;
        }
      }
      if (limits.max_total_price !== undefined) {
        if (limits.max_total_price.currency !== terms.currency) {
          return `max_total_price 币种(${limits.max_total_price.currency})与报价币种(${terms.currency})不绑定`;
        }
        const computed = terms.items.reduce(
          (sum, it) => sum + it.unit_price_minor * it.quantity_value,
          0,
        );
        if (!Number.isSafeInteger(computed)) {
          return "总价明细合计不是安全整数 minor（拒绝非整数货币）";
        }
        if (computed !== terms.total_price_minor) {
          return "结构化报价总价与明细合计不一致（不可信报价）";
        }
        if (terms.total_price_minor > limits.max_total_price.amount_minor) {
          return `总价 ${terms.total_price_minor} minor 超过 max_total_price ${limits.max_total_price.amount_minor}`;
        }
      }
      if (limits.max_quantity !== undefined) {
        // review P1-2（A316 补充校准）：max_quantity 按**总量**聚合（多明细
        // 行合计），不是逐行放行。
        const totalQty = terms.items.reduce((sum, it) => sum + it.quantity_value, 0);
        if (!Number.isFinite(totalQty) || totalQty > limits.max_quantity.value) {
          return `数量总量 ${totalQty} 超过 max_quantity ${limits.max_quantity.value}`;
        }
      }
    }
    return undefined;
  }

  /**
   * review P1-2（A316 校准）：消费记录复用既有 authorization_json 私有字段
   *（不新增列/不迁移）。binding 是结构化 canonical digest（无分隔符歧义）。
   */
  private approvalConsumed(stored: { authorization_json?: string } | undefined):
    | { ref: string; binding: string }
    | undefined {
    if (stored?.authorization_json === undefined) return undefined;
    try {
      const parsed = JSON.parse(stored.authorization_json) as {
        consumed?: { ref?: unknown; binding?: unknown };
      };
      const consumed = parsed.consumed;
      if (
        consumed !== undefined &&
        typeof consumed === "object" &&
        consumed !== null &&
        typeof consumed.ref === "string" &&
        consumed.ref !== "" &&
        typeof consumed.binding === "string" &&
        consumed.binding !== ""
      ) {
        return { ref: consumed.ref, binding: consumed.binding };
      }
    } catch {
      // authorization_json 非 JSON（如宿主写入的其他形状）→ 视为无消费记录
    }
    return undefined;
  }

  /** 消费绑定：结构化 canonical digest（contentDigest，无分隔符歧义）。 */
  private consumeBinding(parts: Record<string, unknown>): string {
    return contentDigest(parts);
  }

  /** 北向候选投影：剥离内部结构化报价事实（persistent-task 冻结契约
   *  additionalProperties:false；terms 只在授权层内部使用，不出 wire）。 */
  private northboundCandidates(taskId: string): Array<Record<string, unknown>> {
    return this.store.listCandidates(taskId).map(({ terms: _terms, ...rest }) => rest);
  }

  private firstQuery(intent: Record<string, unknown>): string {
    const items = Array.isArray(intent.items) ? (intent.items as Array<Record<string, unknown>>) : [];
    const first = items[0] ?? {};
    if (typeof first.query === "string" && first.query !== "") return first.query;
    if (typeof first.sku === "string" && first.sku !== "") return first.sku;
    return "";
  }

  private currentSteps(task: StoredTask): number {
    const decoded = this.decodeTask(task) as { steps?: NegotiationStep[] };
    return Array.isArray(decoded.steps) ? decoded.steps.length : 0;
  }

  /** 磋商轮次只数 counter_offer；clarification 不消耗还价轮次。 */
  private currentRounds(task: StoredTask): number {
    const decoded = this.decodeTask(task) as { steps?: NegotiationStep[] };
    return Array.isArray(decoded.steps)
      ? decoded.steps.filter((step) => step.action === "counter_offer").length
      : 0;
  }

  private currentClarifications(task: StoredTask): number {
    const decoded = this.decodeTask(task) as { steps?: NegotiationStep[] };
    return Array.isArray(decoded.steps)
      ? decoded.steps.filter((step) => step.action === "clarification").length
      : 0;
  }

  private decodeTask(task: StoredTask): Record<string, unknown> {
    const parsed = this.parsePayload<Record<string, unknown>>(task.payload);
    return {
      ...parsed,
      task_id: task.task_id,
      task_kind: task.task_kind,
      status: task.status,
      idempotency_key: task.idempotency_key,
      created_at: task.created_at,
      updated_at: task.updated_at,
      expires_at: task.expires_at,
      resumable: task.resumable,
      candidates: this.northboundCandidates(task.task_id),
      approval: this.approvalsForTask(task.task_id)[0],
    };
  }

  /**
   * M0 RFQ 硬门：按 merchant_id 解析，确认目标不是"仅有 M0 公开资料"的商家。
   *
   * 判定依据 source_kind === "merchant_declared" 且无 agent_card_url——该组合只
   * 在商家从未命中 Agent/Listing 侧时由索引标出；v1 商家（含同时发布 M0 资料
   * 的）source_kind 为 undefined，不受此门影响，实时能力不被静态资料降级。
   * 目录暂不可达时不改变既有行为（跳过本门，走 fetcher 的部分失败语义）。
   */
  private async assertInquiryAvailable(merchantIds: string[]): Promise<void> {
    const index = this.merchantIndex;
    if (index === undefined) return;
    for (const merchantId of merchantIds) {
      let record: MerchantRecord | undefined;
      try {
        record = await index.resolveById(merchantId);
      } catch {
        continue;
      }
      if (
        record !== undefined &&
        record.source_kind === "merchant_declared" &&
        record.agent_card_url === undefined
      ) {
        throw new McpError(
          "merchant_inquiry_unavailable",
          `商家 ${merchantId}（${record.name}）目前仅公开资料，尚未开通 Kiwi 实时询价；` +
            "可查看其公开资料与店铺入口，不能对其发起 kiwi_request_quotes",
          { merchant_id: merchantId },
        );
      }
      // WP6 离线门：agent 存在但服务已离线（catalog 按 TTL 派生 freshness_state）。
      // 与上一门区分：这里商家**开通过**实时询价，只是当前不在线——错误码不同，
      // 处置也不同（稍后重试/联系商家，而不是"从未开通"）。
      if (record !== undefined && !agentIsFresh(record)) {
        // On-demand cold-start probe for WorkBuddy-hosted merchants. It can
        // wake the app, but the merchant must send its own signed heartbeat
        // before this buyer allows a quote: no local flag is trusted.
        if (await this.tryStaleWake(record)) {
          const refreshed = await index.resolveById(merchantId).catch(() => undefined);
          if (refreshed !== undefined && agentIsFresh(refreshed)) continue;
        }
        throw new McpError(
          "merchant_offline",
          `商家 ${merchantId}（${record.name}）的服务当前不在线（未在有效期内上报心跳），` +
            "暂不可实时询价；其公开资料仍可查看，可稍后重试",
          { merchant_id: merchantId, freshness_state: record.freshness_state ?? "stale" },
        );
      }
    }
  }

  private parsePayload<T>(json: string): T {
    try {
      return JSON.parse(json) as T;
    } catch {
      throw new McpError("store_corrupted", "stored payload is not parseable");
    }
  }
}
