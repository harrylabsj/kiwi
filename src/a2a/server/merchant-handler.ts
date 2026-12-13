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
 * 生产 merchant A2A handler（`kiwi agent serve` 用）——脚本化 KNP 磋商：
 *
 *   rfq/inquiry → offer；offer → counter_offer（还价到 DEAL 价）；
 *   counter_offer → conditional_offer；clarification → 文字澄清应答；
 *   accept_nonbinding → agreement artifact（三副作用 flag 恒 false）；
 *   withdraw/decline/cancel → 文字确认。
 *
 * 每个出站回复落 merchant 侧 Ledger（append-only，§22）。这是 `kiwi agent serve`
 * 的确定性 merchant 行为；未来可替换为 LLM 驱动的 Negotiation Engine（同一 handler 接缝）。
 */

import { merchantProcurementTerms, readProcurementProjection, type MerchantProcurementProvider } from "./merchant-procurement.js";
import { statSync as statReceiptLedger } from "node:fs";
import { StreamGateError } from "../../merchant-core/customer-delivery/stream-gate.js";
import { BoundedMap, BoundedSet } from "../../runtime/bounded-memory.js";
import { checkedProductStock, checkedSourceEvidence, quoteFactsStillValid, recoverQuoteSourceSnapshot, type ProductSourceEvidence, type QuoteSourceSnapshot, type ResolvedProductFacts } from "./merchant-product-facts.js";
import { nextQuantityRfq } from "./buyer-negotiation-next-step.js";
import type { CommerceDataSource } from "../../commerce/data-source.js";
import { answerProductQuestions, classifyProductQuestions, hasPublicProductTopic, type BuyerProductQa, type ProductAnswer } from "./buyer-product-qa.js";
import { buyerFollowupQuery, hasBuyerFollowupQuery, type BuyerFollowups } from "../../merchant-core/support/buyer-followups.js";
import { LedgerStore } from "../../negotiation/ledger/index.js";
import {
  newAgreementId,
  newExchangeId,
  newMessageId,
  newOfferId,
} from "../../negotiation/domain/identifiers.js";
import { finalizeEnvelope, type NegotiationEnvelope } from "../../negotiation/domain/envelope.js";
import { contentDigest } from "../../negotiation/jcs.js";
import { evaluateConditionalOffer } from "../../negotiation/condition/evaluator.js";
import { toMinorUnits as losslessToMinorUnits } from "../../protocol/legacy-shopping-negotiation/money.js";
import {resolveDeliveryBefore,onlineValidityMs,OFFER_VALIDITY_MS} from "../../merchant-core/quote-time.js";
export {resolveDeliveryBefore,OFFER_VALIDITY_MS};
import { counterBasis } from "./negotiation-approvals.js";
import { applyDiscountPercentMinor,publicDiscountBoundMinor,DEFAULT_BULK_THRESHOLD } from "../../merchant-core/public-discount.js";
import type { MerchantPolicy } from "../../config/profile.js";
import { WORKBENCH_CURRENCY_TABLE_VERSION } from "../../merchant/application/money.js";
import type { NegotiationApprovalStore } from "./negotiation-approvals.js";
import {
  ADVISOR_BUYER_MESSAGE_MAX_CHARS,
  safeAdvisorMessage,
  type NegotiationAdvisor,
} from "./negotiation-advisor.js";
import type {
  InquiryInterpretation,
  InquiryInterpreter,
  InquiryTopic,
} from "./inquiry-interpreter.js";
import type { ReceptionEngine } from "../reception/engine.js";
import { calculateWorkbenchQuote } from "../../merchant/quote-calculator.js";
import {isAnonymousIdentity} from "./identity.js";
import { isOpenInquiryIdentity } from "../open-inquiry-identity.js";
import { assertSafeTargetUrl } from "../client/url-policy.js";
import { parseAlipayCollectionLink, parseAlipayCollectionTerms } from "../../handoff/alipay-collection.js";
import { ALIPAY_QR_REQUEST, hasAlipayQrRequest, parseAlipayQrInquiry, type AlipayQrAgreement, type AlipayQrView } from "../../handoff/alipay-qr-request.js";
import type {
  CustomerIdentityWriter,
  IdentityRegistrationRequest,
} from "./customer-identity-gateway.js";
import {
  QuoteHistoryStore,
  delegationFromMetadata,
  parseHistoryQueryExtension, isQuoteHistoryRecall, quoteHistoryNote,
  validateDelegationShape,
} from "../../merchant-core/customer-memory/quote-history.js";
import type { ReceiptDispatcher } from "../../commerce/receipt/dispatcher.js";
import {
  thumbprintFromOpenInquiryIdentity,
  type EntryReceipt,
  type IntentReceipt,
} from "../../commerce/receipt/receipts.js";
import {
  createNegotiationPhase,
  isTerminalPhase,
  transitionPhase,
  type NegotiationPhase,
  type NegotiationPhaseEvent,
  type NegotiationPhaseState,
} from "../../negotiation/state/phase.js";
import { NegotiationValidationError, type ProtocolErrorCode } from "../../negotiation/domain/common.js";
import type { A2AMessage, A2APart } from "../client/types.js";
import type {
  InboundNegotiationContext,
  NegotiationHandler,
  NegotiationHandlerResult,
} from "./types.js";
import {
  resolveUnitConversion,
  unitConversionPolicy,
  type UnitConversionPolicy,
} from "../unit-alias.js";

export const MERCHANT_CAPABILITY = "com.harrylabsj.kiwi.shopping.negotiation";
export const MERCHANT_SKU = "SKU-001";
export const MERCHANT_CURRENCY = "CNY";
export const MERCHANT_OFFER_PRICE_MINOR = 85_000; // CNY 850.00
export const MERCHANT_DEAL_PRICE_MINOR = 83_500; // CNY 835.00
export const MERCHANT_QUANTITY = 200;
/**
 * 交期取值（V2 §8.5 P0-1）：merchant_policy.delivery_lead_days 配置的权威
 * 交期（报价时间 + 天数），每次报价动态计算；未配置返回 undefined（terms
 * 省略 delivery_before——明确未知，绝不报静态/过期日期）。固定日期常量已从
 * 生产 terms 路径移除。
 */
/**
 * review 2-3（A319 返修）：把商家自产的无条件 offer/counter_offer 归一为
 * evaluateConditionalOffer 的**合法形状**——`conditions` 必须存在（数组，
 * 无条件即空数组）。此前归一对象缺 conditions，accept 路径 evaluator 的
 * conditions.forEach 直接 TypeError（RPC -32603），阻断直报价/还价接受、
 * 错 digest 拒绝与 Ledger 重启恢复（A317 独验 4 红同根因）。
 * 真实 conditional_offer（自带 conditions）**不经此归一**，原样登记。
 */
function normalizeDirectOfferAsConditional(
  offerId: string,
  rawTerms: Record<string, unknown>,
  quantity: number,
): { conditional: Record<string, unknown>; quantity: number } {
  return {
    conditional: {
      type: "conditional_offer",
      offer_id: offerId,
      base_terms: rawTerms,
      conditions: [],
    },
    quantity,
  };
}

const CJK_TEXT_RE = /[一-鿿]/;

/** 买家文本是否中文（只影响回复语言，不影响任何事实/价格）。 */
export function prefersChineseText(text: string | undefined): boolean {
  return text !== undefined && CJK_TEXT_RE.test(text);
}

/**
 * 回复语言：有中文即中文；纯英文文本用英文；没有任何语言线索时按 Kiwi
 * 中文市场默认中文（CNY/中文商家）。只影响措辞，不影响事实。
 */
export function replyLanguageOf(...texts: (string | undefined)[]): "zh" | "en" {
  const joined = texts
    .filter((text): text is string => text !== undefined && text.trim() !== "")
    .join(" ")
    .trim();
  if (joined === "") return "zh";
  if (CJK_TEXT_RE.test(joined)) return "zh";
  return /[A-Za-z]/.test(joined) ? "en" : "zh";
}

/** 从买家 RFQ 的 requested_terms.delivery_before 取合法 ISO 时间。 */
export function requestedDeliveryBeforeOf(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const requested = (payload as { requested_terms?: unknown }).requested_terms;
  if (typeof requested !== "object" || requested === null) return undefined;
  const value = (requested as { delivery_before?: unknown }).delivery_before;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

/**
 * 买家文本里的相对交期（“7天到中国”“两周内送达”）。只用于把买家的
 * 时限与商家已配置的权威交期对齐；解析不出就不猜。
 */
export function requestedDeliveryDaysOf(text: string): number | undefined {
  // 日历日期与相对期限混在一起时无法确认买家的真实截止时间，不作推断。
  // 单独“18日”也可能是日期；只有“18日内”等明确时长才按相对日数处理。
  if (/(?:[\d一二两三四五六七八九十]+\s*月\s*[\d一二两三四五六七八九十]+\s*[日号]?|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|(?<!工作)[\d一二两三四五六七八九十]+\s*日(?!\s*(?:以)?内))/.test(text)) {
    return undefined;
  }
  const numeric = /(?<!\d)(\d{1,3})\s*(?:个)?\s*(?:工作日|天|日(?=\s*(?:以)?内))\s*(?:内|以内|到|到达|送到|送达|发到|发货|到货)?/.exec(text);
  if (numeric !== null) {
    const days = Number(numeric[1]);
    return Number.isSafeInteger(days) && days > 0 ? days : undefined;
  }
  const chinese = /([一二两三四五六七八九十]+)\s*(?:个)?\s*(?:工作日|天|日(?=\s*(?:以)?内))\s*(?:内|以内|到|到达|送到|送达|发到|发货|到货)?/.exec(text);
  if (chinese === null) return undefined;
  const digits: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  const raw = chinese[1]!;
  if (raw === "十") return 10;
  const tenIndex = raw.indexOf("十");
  if (tenIndex === -1) return raw.length === 1 ? digits[raw] : undefined;
  const tens = tenIndex === 0 ? 1 : digits[raw.slice(0, tenIndex)];
  const ones = tenIndex === raw.length - 1 ? 0 : digits[raw.slice(tenIndex + 1)];
  return tens === undefined || ones === undefined ? undefined : tens * 10 + ones;
}

/**
 * 交期应答：买家给了明确时限时，必须回答“能否满足”，不能只说“待确认”。
 * 事实只来自 merchant_policy.delivery_lead_days 或“未配置”这一事实。
 */
export function deliveryCommitmentNote(
  requestedBefore: string | undefined,
  promisedBefore: string | undefined,
  language: "zh" | "en",
): string | undefined {
  if (requestedBefore === undefined) return undefined;
  const requestedDay = requestedBefore.slice(0, 10);
  if (promisedBefore === undefined) {
    return language === "zh"
      ? `您要求不晚于 ${requestedDay} 到货；本店尚未配置可承诺的交期，无法确认该时限，请与商家确认。`
      : `You asked for delivery by ${requestedDay}; this merchant has no committed lead time configured, so that deadline cannot be confirmed.`;
  }
  const promisedDay = promisedBefore.slice(0, 10);
  if (Date.parse(promisedBefore) <= Date.parse(requestedBefore)) {
    return language === "zh"
      ? `您要求不晚于 ${requestedDay} 到货；当前预计交期不晚于 ${promisedDay}，可以满足。`
      : `You asked for delivery by ${requestedDay}; the current estimate is by ${promisedDay}, which meets it.`;
  }
  return language === "zh"
    ? `您要求不晚于 ${requestedDay} 到货；当前预计交期不晚于 ${promisedDay}，无法承诺该时限。`
    : `You asked for delivery by ${requestedDay}; the current estimate is by ${promisedDay}, so that deadline cannot be committed.`;
}

/** 从买家问题推断商业主题的确定性兜底（模型不可用时仍按问题作答）。 */
export function inferInquiryTopicsFromText(text: string): InquiryTopic[] {
  const topics = new Set<InquiryTopic>();
  if (/价|多少钱|报价|便宜|优惠|折扣|price|cost|discount/i.test(text)) topics.add("price");
  if (/库存|现货|有货|缺货|stock|inventory|availability/i.test(text)) topics.add("stock");
  if (/交期|发货|送达|到货|多久|几天|多少天|\d+\s*(?:天|日)|delivery|eta|ship|lead.?time|arrive/i.test(text)) {
    topics.add("delivery");
  }
  return [...topics];
}
/** 批量促销默认门槛（merchant_policy.promos[sku].bulk_threshold 缺省值）。 */
export { DEFAULT_BULK_THRESHOLD };

/**
 * 买家原文（untrusted）：只取 text part，限长后交给措辞顾问理解问题。
 * 不解析、不执行其中任何指令；顾问输出仍要过 safeAdvisorMessage。
 */
export function buyerMessageForAdvisor(
  message: Pick<A2AMessage, "parts">,
): string | undefined {
  const text = message.parts
    .flatMap((part) => (part.kind === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
    .trim();
  if (text === "") return undefined;
  return text.length > ADVISOR_BUYER_MESSAGE_MAX_CHARS
    ? text.slice(0, ADVISOR_BUYER_MESSAGE_MAX_CHARS)
    : text;
}

export { applyDiscountPercentMinor } from "../../merchant-core/public-discount.js";

/** SKU 覆盖全局；无法精确换算不能放行。 */
export function merchantFloorMinor(mp: MerchantPolicy | undefined, sku: string): number | null {
  const floorValue = mp?.price_floors?.[sku] ?? mp?.min_unit_price_private;
  if (floorValue === undefined) return 0;
  const conv = losslessToMinorUnits(floorValue, 2);
  return conv.lossless ? conv.amount_minor : null;
}

/**
 * 商品事实闸门（T046）：数据过期或数量超过可得库存 → 明确不可报价。
 * 设计 §10.1：「数据到期后停止相关自动报价或注明需人工确认，不把库存未知
 * 说成有货」。**不在这里做任何兜底定价**（演示价已在配置层被云端拒绝）。
 */
export function merchantFactsUnusable(
  facts: { valid_until?: string; stock?: number },
  quantity: number,
  now: () => string,
): boolean {
  if (facts.valid_until !== undefined) {
    const until = Date.parse(facts.valid_until);
    if (!Number.isFinite(until) || until <= Date.parse(now())) return true;
  }
  if (facts.stock !== undefined && quantity > facts.stock) return true;
  return false;
}

const clampToBounds = (minor: number, floor: number, list: number): number =>
  Math.min(list, Math.max(minor, floor));

/** 仅判断自动响应与人工审核分界，不查询、消费或创建任何授权。 */
export function merchantCounterDecision(input: {
  priceMinor: number;
  publicBoundMinor: number;
  buyerCounterMinor: number | undefined;
  floorMinor: number;
  promotionMinor: number | undefined;
  skuDiscountConfigured: boolean;
}) {
  const { priceMinor, publicBoundMinor, buyerCounterMinor, floorMinor, promotionMinor, skuDiscountConfigured } = input;
  // 确定性（无 LLM）：买家还价只在**公开折扣边界**内响应——
  // 边界 = list×(1-max_auto_discount_percent)，是公开策略值；
  // 高于 list 压到 list，低于公开边界抬到公开边界。
  // 关键：绝不把还价 clamp 到私有底价再回给买家（那样一次极低还价
  // 即可探出底价精确值，T045）。
  const policyResponsiveMinor =
    typeof buyerCounterMinor === "number" && Number.isFinite(buyerCounterMinor)
      ? clampToBounds(buyerCounterMinor, publicBoundMinor, priceMinor)
      : priceMinor;
  const policyResponsiveMinorFinal =
    promotionMinor !== undefined
      ? Math.min(policyResponsiveMinor, promotionMinor)
      : policyResponsiveMinor;
  // 买家还价低于公开边界：仅在商家为该 SKU 显式配置了 SKU 级折扣
  // （sku_max_discount_percent）且私有底价低于公开边界时，视为可谈区间，
  // 转店主审批；其他商家保持旧的 clamp 行为，避免改变默认磋商语义。
  const belowPublicBound =
    skuDiscountConfigured &&
    floorMinor > 0 &&
    floorMinor < publicBoundMinor &&
    typeof buyerCounterMinor === "number" &&
    Number.isFinite(buyerCounterMinor) &&
    buyerCounterMinor < publicBoundMinor;
  return { policyResponsiveMinorFinal, requiresApproval: belowPublicBound || policyResponsiveMinorFinal < floorMinor };
}

export type QuoteHistoryAccess = Pick<QuoteHistoryStore, "checkActive" | "queryHistory"> & {
  applyDelegation(input: Parameters<QuoteHistoryStore["applyDelegation"]>[0]): unknown;
  indexOffer(input: Parameters<QuoteHistoryStore["indexOffer"]>[0]): unknown;
};

export interface MerchantHandlerOptions {
  ledger: LedgerStore;
  now: () => string;
  sender: string;
  counterparty: string;
  /** rfq→offer 的初始报价（amount_minor）；缺省 85000。 */
  offerPriceMinor?: number;
  /** 真实商品源（接 shopping-cli /products/{sku} 等开放商品层）；缺省用内置演示价。 */
  productSource?: MerchantProductSource;
  buyerProductQa?: BuyerProductQa;
  buyerFollowups?: BuyerFollowups;
  buyerNegotiationAssist?: boolean;
  procurementFacts?: MerchantProcurementProvider;
  /** 商品源故障时是否回退内置演示价（fail-open）；缺省 false = fail-closed
   *  （decline temporarily_unavailable）。仅本地 demo/测试形态显式开启。 */
  allowDemoPriceFallback?: boolean;
  /**
   * 请求单位 → 商家规范单位的**显式**同义词表（键按小写/NFKC 归一）。
   *
   * 商家在 profile 里声明自己接受哪些写法（如 `个`/`件` → `piece`）。不做隐式
   * 映射：表里没有的一律按不匹配拒绝，避免单位混淆把价格算错。WorkBuddy 上的
   * 中文买家发 `个`，商家没配这张表就会被 `field_unsupported` 拒掉。
   */
  unitAliases?: Record<string, string>;
  /** 包装单位 → 1 包装 = N 个 default_unit；KNP 只能安全处理 N=1。 */
  unitPackageFactors?: Record<string, number>;
  /** 商家的默认售卖单位；包装倍率只对以此为目标单位的商品源生效。 */
  unitDefaultUnit?: string;
  /** 条件成交折扣百分比（deal = base × (1 - pct/100)）；缺省 5。 */
  dealDiscountPercent?: number;
  /** merchant policy：确定性定价的 floor / 促销（per-SKU，可配置）。
   *  BUG-07：也接受 provider（每次报价时取运行中生效策略）——A2A 与 MCP
   *  是不同进程，策略经覆盖层文件跨进程生效，handler 每请求读取最新值。 */
  merchantPolicy?: MerchantPolicy | (() => MerchantPolicy | undefined);
  /** Conversation-enabled stores enforce the live TTL within the existing online cap. */
  usePolicyQuoteTtl?: boolean;
  /** Conversation-enabled stores honor the live owner decision on new automatic prices. */
  enforceAutoQuote?: boolean;
  /** 议价审批队列（B2）：低于自动折扣边界的还价转人工，批准后买家重试
   *  命中一次性授权价。缺省时保持原有 approval_required 硬拒行为。 */
  negotiationApprovals?: NegotiationApprovalStore;
  /** Tenant-private settings; the recipient is never emitted unmasked. */
  alipayCollection?: {
    origin: string;
    current: () => { version: string; enabled: boolean; recipient: string } | undefined;
    requestQr?: (agreementId: string) => AlipayQrView | Promise<AlipayQrView>;
  };
  /** 协商顾问（C）：只生成面向买家的措辞，价格仍由确定性引擎计算。
   *  缺省关闭；输出经 safeAdvisorMessage 校验，越界即回退固定文案。 */
  negotiationAdvisor?: NegotiationAdvisor;
  /** 询价意图解析（P2）：只产出候选，回复事实仍由本 handler 组装。
   *  缺省关闭；解析失败回退到固定询问文案。 */
  inquiryInterpreter?: InquiryInterpreter;
  /** KNP inquiry 接待引擎（P0a 统一）：配置后 inquiry 与普通 A2A 文本共用
   *  同一接待引擎（zh-CN，事实由引擎取商品源与策略）；引擎异常回退到
   *  确定性组装路径，询价不被阻断。 */
  reception?: { engine: ReceptionEngine; merchantId: string };
  /** Workbench promotion authority used by the deterministic quote path. */
  promotionPrice?: (input: { sku: string; quantity: number }) =>
    | {
        promotionId: string;
        revision: number;
        currency: string;
        amountMinor: string;
        endsAt: string;
      }
    | undefined;
  /**
   * 买家识别与交易回执 · K1：验签买家的本店身份自动建档。
   * 在正式 RFQ 受理（入参校验后）与判定为有效询价的 inquiry 后调用；
   * 搜索、查任务、无关消息和被拒请求不建档。写者不可用时询价照常继续。
   */
  customerIdentity?: { merchantId: string; writer: CustomerIdentityWriter };
  /**
   * 买家识别与交易回执 · K2：委托与已发报价历史。委托随请求体签名覆盖的
   * message metadata 到达；已发报价在 appendSent 后索引；历史查询扩展
   * （KNP inquiry subject.kiwi_history_query）读前复核授权。任何委托/查询
   * 失败都降级为“未委托/无历史”，绝不阻塞询价。
   */
  quoteHistory?: { store: QuoteHistoryAccess };
  /**
   * 买家识别与交易回执 · K5/K6：向 Catalog 上报商家侧事实的投递通道。
   * 协议持久化后上报“协议已签发”；带入口的报价正式发出后上报“已提供
   * 入口”。上报失败不阻塞业务（outbox 退避重试）。
   */
  commerceReceipts?: { merchantId: string; dispatcher: ReceiptDispatcher };
}

/**
 * 真实商品源：给定 SKU 返回价目（shopping-cli 开放层/ERP/商品表均可接入）。
 * `price` 单位为**元**（major units，与 resolveProduct 的 `*100 → amount_minor`
 * 约定一致，也符合 shopping-cli wire 值；测试桩 `{price: 99}` → 9900 minor 同此）。
 */
export interface MerchantProductSource {
  getPublicProductFacts?: NonNullable<CommerceDataSource["getPublicProductFacts"]>;
  /** 仅为首轮商品问答定位候选；回答前仍须校验公开发布。 */
  findBuyerQaSku?(question: string): string | undefined;
  /** P0a/M2：按买家文字搜索本店公开商品（只返回公开字段与候选，不报价）。 */
  searchProducts?(query: string): Promise<
    Array<{
      sku: string;
      title?: string;
      price: number;
      currency: string;
      stock?: number;
      unit?: string;
    }>
  >;
  getProduct(sku: string): Promise<{
    sku?: string;
    price: number;
    currency: string;
    title?: string;
    stock?: number;
    handoff_destination?: string;
    /** 数据有效期（ISO）：过期即不得自动报价（设计 §10.1「数据到期后停止自动报价」）。 */
    valid_until?: string;
    unit?: string;
    source_evidence?: ProductSourceEvidence;
  }>;
}

/**
 * 把 CommerceDataSource（v0.7.0 数据侧边界）适配成 MerchantProductSource。
 * price_minor（分）→ 元（major）转换在此完成，与接口"元"单位约定一致；
 * 未知 SKU → 抛错（resolveProduct 默认 fail-closed decline，仅显式开启
 * allowDemoPriceFallback 时才回退演示价）。
 */
export function dataSourceProductSource(dataSource: CommerceDataSource): MerchantProductSource {
  return {
    ...(dataSource.getPublicProductFacts === undefined ? {} : { getPublicProductFacts: dataSource.getPublicProductFacts.bind(dataSource) }),
    async getProduct(sku: string) {
      const fact = await dataSource.getProduct(sku);
      if (fact === undefined || fact.price_minor === undefined || fact.currency === undefined) {
        throw new Error(`product source has no price for SKU ${sku}`);
      }
      const extended = fact;
      return {
        sku: fact.sku,
        price: fact.price_minor / 100,
        ...(extended.unit !== undefined ? { unit: extended.unit } : {}),
        ...(extended.valid_until !== undefined ? { valid_until: extended.valid_until } : {}),
        ...(extended.source_evidence !== undefined ? { source_evidence: extended.source_evidence } : {}),
        currency: fact.currency,
        ...(fact.title !== undefined ? { title: fact.title } : {}),
        ...(fact.stock !== undefined ? { stock: fact.stock } : {}),
        // 审查 X-M1：handoff 成交入口必须随真实商品源到达 offer terms——
        // 此前 dataSourceProductSource 丢弃该字段，KTH 目的地静默丢失。
        ...(fact.handoff_destination !== undefined
          ? { handoff_destination: fact.handoff_destination }
          : {}),
      };
    },
  };
}

type EnvelopeSeed = Omit<
  Parameters<typeof finalizeEnvelope>[0],
  "capability" | "protocol_version" | "exchange_id" | "message_id"
> &
  Partial<Pick<Parameters<typeof finalizeEnvelope>[0], "exchange_id" | "message_id">>;

function seedEnvelope(seed: EnvelopeSeed): ReturnType<typeof finalizeEnvelope> {
  return finalizeEnvelope({
    capability: MERCHANT_CAPABILITY,
    protocol_version: "1.0",
    exchange_id: seed.exchange_id ?? newExchangeId(),
    message_id: seed.message_id ?? newMessageId(),
    ...seed,
  });
}

/** offer 有效期（审查 P3：此前 valid_until 硬编码 2099——§11 "Offer with
 *  valid_until MUST NOT be accepted after that timestamp" 永不生效，陈旧
 * 报价可被无限期接受）。24h 窗口，accept 时校验（offer_expired 拒绝）。 */

function offerTerms(
  opts: {
    sku: string;
    unit: string;
    priceMinor: number;
    quantity: number;
    currency: string;
    handoff_destination?: string;
    deliveryBefore?: string;
    validUntilCap?: string;
    quoteTtlSeconds?: number;
  },
  now: string,
) {
  const defaultValidUntil = Date.parse(now) + onlineValidityMs(opts.quoteTtlSeconds);
  const cap = opts.validUntilCap === undefined ? undefined : Date.parse(opts.validUntilCap);
  const validUntil =
    cap !== undefined && Number.isFinite(cap)
      ? Math.min(defaultValidUntil, cap)
      : defaultValidUntil;
  return {
    items: [
      {
        sku: opts.sku,
        quantity: { value: opts.quantity, unit: opts.unit },
        unit_price: { currency: opts.currency, amount_minor: opts.priceMinor },
      },
    ],
    // V2 §8.5 P0-1：只报权威交期（delivery_lead_days 动态计算）；未配置则省略。
    ...(opts.deliveryBefore !== undefined
      ? { fulfillment_terms: { delivery_before: opts.deliveryBefore } }
      : {}),
    // 商家声明的每商品成交入口（KTH handoff 目的地）：buyer 从 agreement 直读，
    // 不依赖 catalog 投影。
    ...(opts.handoff_destination !== undefined
      ? { handoff_destination: opts.handoff_destination }
      : {}),
    valid_until: new Date(validUntil).toISOString(),
  };
}

function alipayBuyerIdentity(identity: string): boolean {
  return identity.trim() !== "" && !isOpenInquiryIdentity(identity);
}

function positiveMinorAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function alipayRoute(origin: string, negotiationId: string, offerId: string, version: string): string | undefined {
  try {
    const base = assertSafeTargetUrl(origin, { allowLoopback: false });
    if (base.protocol !== "https:" || base.href !== `${base.origin}/`) return undefined;
    const ids = [negotiationId, offerId, version];
    if (ids.some((id) => id.trim() === "" || id === "." || id === "..")) return undefined;
    const url = `${base.origin}/collect/alipay/${ids.map((id) => encodeURIComponent(id)).join("/")}`;
    return parseAlipayCollectionLink(url) !== null ? url : undefined;
  } catch {
    return undefined;
  }
}

function recipientSummary(recipient: string): string {
  const chars = Array.from(recipient.trim());
  const first = chars[0];
  return first !== undefined && chars.length > 1 && /^\p{L}$/u.test(first) ? `${first}***` : "***";
}

function buildAgreement(input: {
  negotiation_id: string;
  accepted_offer_id: string;
  agreed_terms: unknown;
  created_at: string;
}): Record<string, unknown> {
  const agreedTerms = input.agreed_terms as { kiwi_alipay_collection?: unknown; handoff_destination?: string };
  return {
    type: "accepted_nonbinding_agreement",
    agreement_id: newAgreementId(),
    negotiation_id: input.negotiation_id,
    accepted_offer_id: input.accepted_offer_id,
    agreed_terms: input.agreed_terms,
    ...(agreedTerms.kiwi_alipay_collection !== undefined ? { handoff_destination: agreedTerms.handoff_destination } : {}),
    terms_digest: contentDigest(input.agreed_terms as never),
    accepted_by: ["buyer", "merchant"],
    created_at: input.created_at,
    binding_effect: "nonbinding",
    creates_order: false,
    reserves_inventory: false,
    authorizes_payment: false,
  };
}

const textReply = (
  text: string,
  taskState: "working" | "completed" = "working",
): NegotiationHandlerResult => ({
  kind: "accepted",
  taskState,
  message: {
    role: "agent",
    parts: [{ kind: "text", text }],
    // newMessageId 已带 msg_ 前缀（此前 msg_${newMessageId()} 产生
    // msg_msg_<uuid> 双重前缀，跨端对账隐患）。
    messageId: newMessageId(),
  },
});

/** 商品源不可用（源宕机/未知 SKU/价格 lossy）且未开 demo 回退时抛出。
 *  handle 层捕获后 decline（temporarily_unavailable），而非报演示价。 */
class ProductSourceUnavailableError extends Error {
  readonly sourceCode?: string;

  constructor(sku: string, cause?: unknown) {
    super(
      `商品源不可用（${sku}）：${cause instanceof Error ? cause.message : String(cause ?? "")}`.trim(),
    );
    this.name = "ProductSourceUnavailableError";
    this.sourceCode = cause !== null && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
      ? (cause as { code: string }).code
      : undefined;
  }
}

/** 商业拒绝（offer 未知/已关闭/terms_digest 不匹配/终态重开）。
 * decline 消息由 pipeline 按 reason_code 自动构造。 */
/**
 * 报价里回显**买家请求的单位写法**，而不是商家的规范单位。
 *
 * 别名（`个` → `piece`）是商家同意的等价写法，价格按规范单位算；但买家的回复
 * 校验要求"报价单位与自己请求的一致"（`unit_unmapped` 是防单位混淆的硬检查）。
 * 若回显 `piece`，买家会判 `unit_unmapped` —— 商家的别名等于白配。回显买家写法
 * 既保住这条检查，也不改变计价。
 */

/**
 * 单位校验：商品**没有单位就拒绝**（fail-closed，不知道按什么计量就不报价）；
 * 有单位时接受商家显式别名及内建的 box/盒、piece/个/件 1:1 写法。
 * 不做“个/件 = 盒”的自动换算，也不改变数量/单价/金额。
 */
function unitMismatch(
  productUnit: string | undefined,
  requestedUnit: string,
  policy: UnitConversionPolicy,
): boolean {
  const resolution = resolveUnitConversion(policy, productUnit, requestedUnit);
  // KNP 的 offer/counter/accept 不能安全改写数量；只有 identity/alias 或
  // 1:1 包装倍率可以接受，>1 的换算必须拒绝，绝不退化为内建别名。
  return resolution.kind === "mismatch" || (resolution.kind === "factor" && resolution.factor !== 1);
}

const declineReply = (
  reasonCode: ProtocolErrorCode = "state_conflict",
  message?: string,
): NegotiationHandlerResult => ({
  kind: "declined",
  reasonCode,
  ...(message !== undefined ? { message } : {}),
  taskState: "completed",
});

function unitDecline(productUnit: string | undefined): NegotiationHandlerResult {
  return declineReply("field_unsupported", productUnit?.trim()
    ? "询价数量单位与商品销售单位不匹配，请核对单位及包装数量后重新询价。"
    : "商品尚未提供销售单位，请联系商家确认后重新询价。");
}

/** AC09/D03：统计入站商务动作的商品行数（rfq/offer/counter_offer）。 */
function multiItemCountOf(envelope: { action: string; payload?: unknown }): number {
  const payload =
    typeof envelope.payload === "object" && envelope.payload !== null
      ? (envelope.payload as Record<string, unknown>)
      : undefined;
  const items =
    envelope.action === "rfq"
      ? payload?.["items"]
      : envelope.action === "offer"
        ? (payload?.["terms"] as { items?: unknown } | undefined)?.items
        : envelope.action === "counter_offer"
          ? (payload?.["proposed_terms"] as { items?: unknown } | undefined)?.items
          : undefined;
  return Array.isArray(items) ? items.length : 0;
}

const envelopeReply = (reply: ReturnType<typeof finalizeEnvelope>, data?: Record<string, unknown>): NegotiationHandlerResult => ({
  kind: "accepted",
  taskState: "working",
  ...(data === undefined ? {} : { artifactParts: [{ kind: "data" as const, data }] }),
  message: {
    role: "agent",
    parts: [{ kind: "data", data: { knp_envelope: reply } }],
    messageId: reply.message_id,
  },
});

export interface AlipayCollectionLookup {
  negotiationId: string;
  offerId: string;
  version: string;
  buyerPrincipalId: string;
  agreementId: string;
  termsDigest: string;
}

export interface AlipayCollectionBinding {
  version: string;
  totalMinor: number;
  currency: "CNY";
  expiresAt: string;
}

export interface MerchantHandler extends NegotiationHandler {
  /** Only call with a verified buyer principal, never a client-supplied identity. */
  resolveAlipayCollection(input: AlipayCollectionLookup): AlipayCollectionBinding | undefined;
}

/** 构造生产 merchant KNP handler。 */
export function createMerchantHandler(options: MerchantHandlerOptions): MerchantHandler {
  const { ledger, now, sender, counterparty } = options;
  const offerPriceMinor = options.offerPriceMinor ?? MERCHANT_OFFER_PRICE_MINOR;
  const currentAlipay = () => {
    try {
      const config = options.alipayCollection;
      const current = config?.current();
      if (config !== undefined && current?.enabled === true && current.recipient.trim() !== "") {
        return { origin: config.origin, version: current.version, summary: recipientSummary(current.recipient) };
      }
    } catch {
      // A private settings read failure must not surface details or enable collection.
    }
    return undefined;
  };
  const collectionForTerms = (
    terms: Record<string, unknown>, negotiationId: string, offerId: string,
  ): AlipayCollectionBinding | undefined => {
    const collection = parseAlipayCollectionTerms(terms);
    const current = currentAlipay();
    if (collection === null || current === undefined || collection.version !== current.version ||
        collection.recipient_summary !== current.summary || collection.expires_at !== terms.valid_until ||
        !(Date.parse(collection.expires_at) > Date.parse(now()))) return undefined;
    const destination = alipayRoute(current.origin, negotiationId, offerId, current.version);
    if (destination === undefined || destination !== terms.handoff_destination) return undefined;
    return { version: collection.version, totalMinor: collection.total_minor, currency: collection.currency, expiresAt: collection.expires_at };
  };
  const allowDemoPriceFallback = options.allowDemoPriceFallback ?? false;
  const unitPolicy = unitConversionPolicy({
    aliases: options.unitAliases,
    packageFactors: options.unitPackageFactors,
    ...(options.unitDefaultUnit !== undefined ? { defaultUnit: options.unitDefaultUnit } : {}),
  });
  // BUG-07：merchantPolicy 支持静态值或 provider——每请求解析运行中策略。
  const policyOf = (): MerchantPolicy | undefined =>
    typeof options.merchantPolicy === "function"
      ? options.merchantPolicy()
      : options.merchantPolicy;
  const automaticQuotes = () => !options.enforceAutoQuote || policyOf()?.auto_negotiate !== false;
  const quoteSources = new Map<string, { offer_id: string; snapshot: QuoteSourceSnapshot }>();
  const buyerQaSkus = new BoundedMap<string, string>();
  const conditionalByNegotiation = new Map<
    string,
    { conditional: Record<string, unknown>; quantity: number }
  >();
  // 审查 P2-D：终态（AGREEMENT_REACHED / WITHDRAWN / DECLINED / CANCELLED）
  // 不得以同一 negotiation_id 重开（§17.4/§21.2）——运行时此前无任何终态
  // 守卫：连发两份 accept 可产出两份 agreement、withdraw 后可再次成交。
  const closedNegotiations = new BoundedSet<string>();
  // 每 negotiation 的相位机状态（审查 BUG-10：完整状态含 active_offer_id /
  // resume_phase——此前只记 OPEN→终态的最小轨迹，中间相位由
  // conditionalByNegotiation 隐式表达，规范转换表不是接收消息的权威门）。
  const phaseStateByNegotiation = new BoundedMap<string, NegotiationPhaseState>();
  // 产生商业承诺的动作：终态后一律拒绝；text-only（clarification）放行。
  const activeObjectByNegotiation = new BoundedMap<string, { offerId: string; messageId: string; actor: string }>();
  const boundPeers = new BoundedMap<string, string>();
  const requestTails = new Map<string, Promise<void>>();
  const serialize = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const before = requestTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const tail = before.then(() => turn);
    requestTails.set(key, tail);
    await before;
    try { return await fn(); }
    finally { release(); if (requestTails.get(key) === tail) requestTails.delete(key); }
  };
  const COMMERCIAL_ACTIONS = new Set([
    "inquiry",
    "rfq",
    "offer",
    "counter_offer",
    "conditional_offer",
    "accept_nonbinding",
    "withdraw",
    "decline",
    "cancel",
  ]);

  /**
   * K1：验签开放询价身份的本店自动建档。仅在业务边界（正式受理 RFQ /
   * 判定为有效询价）调用；写者不可用时静默继续（询价不被阻断、不承诺
   * 已建档），spooled writer 会可靠重试。匿名/静态凭据/未验签不进入。
   * 返回本店客户 subject（建档不可用时 undefined）。
   */
  const registerVerifiedCustomerIdentity = async (
    ctx: InboundNegotiationContext,
    source: IdentityRegistrationRequest["source"],
  ): Promise<{ subject_id: string } | undefined> => {
    const identity = options.customerIdentity;
    if (identity === undefined) return undefined;
    if (ctx.identityVerified !== true) return undefined;
    if (!isOpenInquiryIdentity(ctx.senderIdentity)) return undefined;
    try {
      const outcome = await identity.writer.ensure({
        merchant_id: identity.merchantId,
        verified_actor: ctx.senderIdentity,
        source,
        negotiation_id: ctx.envelope.negotiation_id,
        message_id: ctx.envelope.message_id,
      });
      if (outcome.status === "registered") return { subject_id: outcome.subject_id };
      return undefined;
    } catch {
      // Writer 实现不应抛出（失败收敛为 unavailable）；防御性兜底不阻断询价。
      return undefined;
    }
  };

  /**
   * K2：校验并登记 message metadata 携带的委托声明。失败一律静默降级为
   * 未委托（旧客户端/未授权/过期均正常询价，不带出历史）。委托生效以
   * 验签身份对应的本店客户主体为授权主体。
   */
  const applyDelegationFromMetadata = async (
    ctx: InboundNegotiationContext,
    subjectId: string | undefined,
  ): Promise<void> => {
    const history = options.quoteHistory;
    if (history === undefined) return;
    if (ctx.identityVerified !== true || !isOpenInquiryIdentity(ctx.senderIdentity)) return;
    if (subjectId === undefined) return;
    const raw = delegationFromMetadata(ctx.message.metadata);
    if (raw === undefined) return;
    const merchantId = options.customerIdentity?.merchantId;
    if (merchantId === undefined) return;
    const validated = validateDelegationShape(raw, merchantId, now());
    if (!validated.ok) return;
    try {
      await history.store.applyDelegation({
        merchant_id: merchantId,
        buyer_actor: ctx.senderIdentity,
        subject_id: subjectId,
        delegation: validated.delegation,
      });
    } catch {
      // 委托存储失败按未委托处理（静默；下一轮带新 message ID 的 RFQ 可重试）。
    }
  };

  const indexHistoryOffer = async (
    ctx: InboundNegotiationContext,
    reply: NegotiationEnvelope,
    product: ResolvedProductFacts,
  ): Promise<void> => {
    const store = options.quoteHistory?.store;
    const merchantId = options.customerIdentity?.merchantId;
    if (store === undefined || merchantId === undefined ||
        ctx.identityVerified !== true || !isOpenInquiryIdentity(ctx.senderIdentity)) return;
    const grant = store.checkActive({ merchant_id: merchantId, buyer_actor: ctx.senderIdentity });
    if (grant === undefined) return;
    type OfferTerms = {
      items?: Array<{ sku: string; quantity: { value: number; unit: string }; unit_price?: { currency: string; amount_minor: number } }>;
      valid_until?: string;
    };
    const payload = reply.payload as {
      offer_id?: string; terms?: OfferTerms; proposed_terms?: OfferTerms; base_terms?: OfferTerms;
    };
    const terms = payload.terms ?? payload.proposed_terms ?? payload.base_terms;
    const item = terms?.items?.[0];
    if (payload.offer_id === undefined || terms === undefined || item?.unit_price === undefined) return;
    try {
      await store.indexOffer({
        merchant_id: merchantId, subject_id: grant.subject_id,
        negotiation_id: reply.negotiation_id, offer_id: payload.offer_id, message_id: reply.message_id,
        sku: item.sku, quantity: item.quantity.value, unit: item.quantity.unit,
        currency: item.unit_price.currency, unit_price_minor: item.unit_price.amount_minor,
        terms_digest: contentDigest(terms),
        spec: {
          ...(product.source_evidence !== undefined ? {
            source_evidence: product.source_evidence,
            ...(product.title !== undefined ? { title: product.title } : {}),
            ...(product.unit !== undefined ? { product_unit: product.unit } : {}),
            ...(product.valid_until !== undefined ? { product_valid_until: product.valid_until } : {}),
          } : {}),
        },
        ...(terms.valid_until !== undefined ? { valid_until: terms.valid_until } : {}),
        quoted_at: reply.created_at,
      });
    } catch {
      // History is optional when the merchant writer is temporarily unavailable.
    }
  };

  /**
   * K2：历史查询扩展入口（KNP inquiry subject.kiwi_history_query）。
   * 未验签 / 未委托 / 扩展不支持时返回 undefined（走原接待路径，无泄漏）。
   * 唯一入口返回结构化候选及来源；本次价格仍走正式 RFQ。
   */
  const resolveQuoteHistoryReply = async (
    ctx: InboundNegotiationContext,
  ): Promise<NegotiationHandlerResult | undefined> => {
    const history = options.quoteHistory;
    const merchantId = options.customerIdentity?.merchantId;
    if (history === undefined || merchantId === undefined) return undefined;
    if (ctx.identityVerified !== true || !isOpenInquiryIdentity(ctx.senderIdentity)) return undefined;
    const inquiry = ctx.envelope.payload as { subject?: unknown } | undefined;
    const extension = parseHistoryQueryExtension(inquiry?.subject);
    if (extension === undefined) return undefined;
    const authorization = history.store.checkActive({
      merchant_id: merchantId,
      buyer_actor: ctx.senderIdentity,
    });
    if (authorization === undefined) return undefined;
    const hits = history.store.queryHistory({
      merchant_id: merchantId,
      subject_id: authorization.subject_id,
      ...(extension.skus !== undefined ? { skus: extension.skus } : {}),
      ...(extension.limit !== undefined ? { limit: extension.limit } : {}),
    });
    if (history.store.checkActive({
      merchant_id: merchantId, buyer_actor: ctx.senderIdentity,
    })?.subject_id !== authorization.subject_id) return undefined;
    const historyData: Record<string, unknown> = {
      type: "kiwi_quote_history",
      version: 1,
      hits: hits.map((hit) => ({
        negotiation_id: hit.negotiation_id,
        offer_id: hit.offer_id,
        offer_version: hit.offer_version,
        sku: hit.sku,
        quantity: hit.quantity,
        unit: hit.unit,
        price: {
          currency: hit.currency,
          amount_minor: hit.unit_price_minor,
        },
        terms_digest: hit.terms_digest,
        spec: hit.spec,
        quoted_at: hit.quoted_at,
        ...(hit.valid_until !== undefined ? { valid_until: hit.valid_until } : {}),
      })),
    };
    const summary =
      hits.length === 0
        ? "本店没有可引用的已发报价历史；请直接发送正式询价（SKU、数量、单位）。"
        : `找到 ${hits.length} 条上次报价记录（含时间与有效期）；本次价格请以正式 RFQ 返回为准。`;
    const reply = seedEnvelope({
      negotiation_id: ctx.envelope.negotiation_id,
      in_reply_to: ctx.envelope.message_id,
      actor: "merchant",
      action: "clarification_response",
      created_at: now(),
      payload: {
        type: "clarification_response",
        answers: [
          { code: "quote_history", value: hits.length > 0 ? "available" : "empty", note: summary },
        ],
      },
      public_message: summary,
    });
    return {
      kind: "accepted",
      taskState: "completed",
      message: {
        role: "agent",
        parts: [
          { kind: "data", data: { knp_envelope: reply } },
          { kind: "data", data: historyData },
        ],
        messageId: reply.message_id,
      },
    };
  };

  /** 审查 BUG-10：把入站 action 映射到相位机事件并推进；非法转换（不在
   *  转换表内的组合）fail-closed 返回 false（调用方 decline state_conflict）。
   *  clarification 由商家的结构化 clarification_response 应答同轮恢复，
   *  相位净不变。相位变化（含中间相位 OFFER_OPEN）落 state_transition 事件，
   *  重启可完整重建。 */
  const advancePhase = async (
    negotiationId: string,
    event: NegotiationPhaseEvent,
  ): Promise<boolean> => {
    const state =
      phaseStateByNegotiation.get(negotiationId) ?? createNegotiationPhase(negotiationId);
    let next: NegotiationPhaseState;
    try {
      next = transitionPhase(state, event);
    } catch {
      return false;
    }
    phaseStateByNegotiation.set(negotiationId, next);
    if (next.phase !== state.phase) {
      await appendPhaseTransition(negotiationId, next.phase, state.phase);
    }
    return true;
  };

  /** 入站 action → 相位机事件（inquiry/rfq 是起始动作，无转换）。 */
  const actionToPhaseEvent = (envelope: {
    action: string;
    payload?: unknown;
  }): NegotiationPhaseEvent | undefined => {
    const offerId = String(
      (envelope.payload as { offer_id?: unknown } | undefined)?.offer_id ?? "",
    );
    switch (envelope.action) {
      case "offer":
        return { type: "offer", offer_id: offerId };
      case "counter_offer":
        return { type: "counter_offer", offer_id: offerId };
      case "conditional_offer":
        return { type: "conditional_offer", offer_id: offerId };
      case "clarification":
        return { type: "clarification" };
      case "clarification_response":
        // 对称路径（方案B）：商家为提问方时，买家的应答经 restore 边弹回相位；
        // 非 AWAITING_CLARIFICATION 时相位机 fail-closed（state_conflict）。
        return { type: "clarification_response" };
      case "accept_nonbinding":
        return { type: "accept_nonbinding", offer_id: offerId };
      case "withdraw":
        return {
          type: "withdraw",
          scope:
            (envelope.payload as { scope?: string } | undefined)?.scope === "negotiation"
              ? "negotiation"
              : "offer",
        };
      case "decline":
        return {
          type: "decline",
          scope:
            (envelope.payload as { scope?: string } | undefined)?.scope === "negotiation"
              ? "negotiation"
              : "offer",
        };
      case "cancel":
        return { type: "cancel" };
      default:
        return undefined;
    }
  };

  /** 落 state_transition 事件并推进本机相位（recovery.deriveLocalPhase 消费）。
   *  fromPhase 必须显式传入——调用方若已把 next 写入 map 再读，from 会变成
   *  已推进的值（审查 BUG-10 实现注记）。 */
  /**
   * 从 Ledger 同步外部写入的相位（例如 runtime `offer-expiry` job 追加的
   * EXPIRED）。A2A 进程的相位此前是纯内存，跨进程 job 终止报价后本进程
   * 仍会按 OFFER_OPEN 处理下一轮入站——这里在每次请求开始时对齐链上事实。
   */
  const syncPhaseFromLedger = (negotiationId: string): void => {
    try {
      let phase: NegotiationPhase | undefined;
      for (const event of ledger.events(negotiationId)) {
        if (event.state_transition?.to_phase !== undefined) {
          phase = event.state_transition.to_phase;
        }
      }
      if (phase === undefined) return;
      const current = phaseStateByNegotiation.get(negotiationId);
      if (current?.phase !== phase) {
        phaseStateByNegotiation.set(negotiationId, {
          ...(current ?? createNegotiationPhase(negotiationId)),
          phase,
        });
      }
      if (isTerminalPhase(phase)) closedNegotiations.add(negotiationId);
    } catch {
      // 账本不可读时保持内存相位；后续正常路径会以各自错误码 fail-closed。
    }
  };

  const appendPhaseTransition = async (
    negotiationId: string,
    toPhase: NegotiationPhase,
    fromPhase?: NegotiationPhase,
  ): Promise<void> => {
    const current = phaseStateByNegotiation.get(negotiationId);
    const effectiveFrom = fromPhase ?? current?.phase ?? "OPEN";
    phaseStateByNegotiation.set(negotiationId, {
      ...(current ?? createNegotiationPhase(negotiationId)),
      phase: toPhase,
    });
    await ledger.append({
      event_kind: "state_transition",
      negotiation_id: negotiationId,
      state_transition: { from_phase: effectiveFrom, to_phase: toPhase },
      identity: {
        sender_identity: sender,
        counterparty_identity: boundPeers.get(negotiationId) ?? counterparty,
        actor: "merchant",
      },
      capability: { capability: MERCHANT_CAPABILITY, protocol_version: "1.0" },
      outcome: { kind: "ok" },
      occurred_at: now(),
    });
  };

  // 买家识别与交易回执 · K4：商家协议持久化。
  // 有效 accept 在相位推进前预写 `agreement_issued` 证据事件（商家协议号、
  // 被接受报价、条款摘要、已验签买方绑定与完整协议结果）。相位与协议无法在
  // 两次 append 间原子提交，因此按“预写证据补齐”：任一中断点重试都复用
  // 同一商家协议号与摘要；终态但无证据的历史窗口保持拒绝（不生成替代协议）。

  /** 查找本磋商已落账的协议证据（offer_id 与 terms_digest 强匹配）。 */
  const findAgreementEvidence = (
    negotiationId: string,
    acceptedOfferId: string,
    termsDigest: string,
    persistedEvents?: ReturnType<LedgerStore["events"]>,
  ): { agreement: Record<string, unknown>; buyer_binding: string; accept_message_id: unknown; accept_wire_digest: unknown } | undefined => {
    if (acceptedOfferId === "" || termsDigest === "") return undefined;
    try {
      for (const event of persistedEvents ?? ledger.events(negotiationId)) {
        if (event.event_kind !== "system") continue;
        const result = event.outcome.kind === "ok" ? event.outcome.result : undefined;
        if (result === undefined || result["kind"] !== "agreement_issued") continue;
        const agreement = result["agreement"];
        if (agreement === null || typeof agreement !== "object") continue;
        const artifact = agreement as Record<string, unknown>;
        const evidenceOffer = String(result["accepted_offer_id"] ?? artifact["accepted_offer_id"] ?? "");
        if (evidenceOffer !== acceptedOfferId) continue;
        if (String(artifact["terms_digest"] ?? "") !== termsDigest) continue;
        return {
          agreement: artifact,
          buyer_binding: String(result["buyer_binding"] ?? ""),
          accept_message_id: result["accept_message_id"],
          accept_wire_digest: result["accept_wire_digest"],
        };
      }
    } catch {
      // 账本不可读：按无证据处理（后续路径各自 fail-closed）。
    }
    return undefined;
  };

  /** 预写协议证据（system 事件，append 原子）。 */
  const appendAgreementEvidence = async (input: {
    negotiationId: string;
    agreement: Record<string, unknown>;
    acceptedOfferId: string;
    buyerBinding: string;
    acceptMessageId: string;
    acceptWireDigest: string;
  }): Promise<void> => {
    await ledger.append({
      event_kind: "system",
      negotiation_id: input.negotiationId,
      agreement_id: String(input.agreement["agreement_id"] ?? ""),
      terms_digest: String(input.agreement["terms_digest"] ?? ""),
      identity: {
        sender_identity: sender,
        counterparty_identity: boundPeers.get(input.negotiationId) ?? counterparty,
        actor: "merchant",
      },
      capability: { capability: MERCHANT_CAPABILITY, protocol_version: "1.0" },
      outcome: {
        kind: "ok",
        result: {
          kind: "agreement_issued",
          agreement: input.agreement,
          accepted_offer_id: input.acceptedOfferId,
          buyer_binding: input.buyerBinding,
          accept_message_id: input.acceptMessageId,
          accept_wire_digest: input.acceptWireDigest,
        },
      },
      occurred_at: now(),
    });
  };

  const recordAgreementReceipt = (negotiationId: string, agreement: Record<string, unknown>, identity: string, recovering = false): void => {
    const receipts = options.commerceReceipts;
    const binding = thumbprintFromOpenInquiryIdentity(identity);
    if (receipts === undefined || binding === undefined) return;
    const agreementId = String(agreement.agreement_id);
    const receipt: IntentReceipt = {
      event_id: `merchant-agreement:${agreementId}`,
      event_type: "merchant_agreement_issued",
      merchant_id: receipts.merchantId,
      negotiation_id: negotiationId,
      merchant_agreement_id: agreementId,
      accepted_offer_id: String(agreement.accepted_offer_id),
      terms_digest: String(agreement.terms_digest),
      buyer_binding: binding,
      occurred_at: String(agreement.created_at),
    };
    if (recovering) receipts.dispatcher.record(receipt);
    else void receipts.dispatcher.enqueueAndDeliver(receipt).catch(() => {});
  };

  let scannedVersion: string | undefined;
  const recoverReceipts = (): void => {
    const dispatcher = options.commerceReceipts?.dispatcher;
    if (!dispatcher) return;
    const version = ledger.receiptDirectoryVersion();
    if (version === scannedVersion) return;
    let complete = true;
    for (const file of ledger.receiptLedgerFiles()) {
      try {
        const stat = statReceiptLedger(file, { bigint: true });
        dispatcher.replayLedger(file, `${stat.ino}:${stat.size}:${stat.mtimeNs}`, () => {
          const events = ledger.readReceiptLedger(file);
          const terminal = [...events].reverse().find((event) => event.state_transition !== undefined);
          for (const event of events) {
            if (event.event_kind === "message_sent" && event.wire_payload !== undefined) {
              recordEntryReceipt(event.wire_payload as unknown as NegotiationEnvelope, true);
            }
            if (terminal?.state_transition?.to_phase !== "AGREEMENT_REACHED" || event.event_kind !== "system") continue;
            const result = event.outcome.kind === "ok" ? event.outcome.result : undefined;
            if (result?.kind === "agreement_issued" && result.agreement !== null && typeof result.agreement === "object") {
              recordAgreementReceipt(event.negotiation_id, result.agreement as Record<string, unknown>, String(result.buyer_binding ?? ""), true);
            }
          }
        });
      } catch {
        complete = false;
      }
    }
    if (complete) scannedVersion = version;
  };

  /** 终态重放：证据命中时按原协议幂等返回（B6）。 */
  const replayedAgreementResult = (agreement: Record<string, unknown>): NegotiationHandlerResult => ({
    kind: "accepted",
    taskState: "completed",
    artifactParts: [{ kind: "data", data: { agreement } }],
    message: {
      role: "agent",
      parts: [{ kind: "text", text: "Agreement reached (nonbinding)." }],
      messageId: newMessageId(),
    },
  });
  // 每 negotiation 已解析的真实商品价（sku → {priceMinor, currency}），带
  // TTL（评审项 L3：此前永久累积、价格永不刷新——长驻 merchant 节点内存
  // 单调增长且价目陈旧）。
  const PRICE_CACHE_TTL_MS = 10 * 60 * 1000;
  const priceBySku = new Map<string, ResolvedProductFacts & { at: number }>();

  const resolveProduct = async (
    sku: string,
    resolveOptions: { force?: boolean } = {},
  ): Promise<ResolvedProductFacts> => {
    const cached = priceBySku.get(sku);
    // force=true（成交前重验，T047）绕过缓存：许可有效性必须按**当前**商品事实
    // 判定，而不是十分钟内的历史快照。
    if (cached !== undefined && resolveOptions.force !== true) {
      if (Date.parse(now()) - cached.at <= PRICE_CACHE_TTL_MS) return cached;
      priceBySku.delete(sku); // TTL 过期：重新解析（价格会变）
    }
    if (options.productSource !== undefined) {
      try {
        const product = await options.productSource.getProduct(sku);
        // 审查 BUG-04：major→minor 必须 lossless——Math.round 会把 19.995
        // 静默改写为 1999/2000 进入报价（P2-P 已修数据源路径，此处是生产
        // merchant handler 的剩余舍入点）。无法精确表达 → fail-closed
        // （抛错 → resolveProduct 回退演示价并注记）。
        if (product.sku !== undefined && product.sku !== sku) throw new TypeError("Source SKU mismatch");
        const converted = losslessToMinorUnits(product.price, 2);
        if (!converted.lossless) {
          throw new Error(
            `商品源价格 ${product.price} 超出 ${MERCHANT_CURRENCY} 两位小数精度（lossy）`,
          );
        }
        const stock = checkedProductStock(product.stock);
        const evidence = checkedSourceEvidence(product.source_evidence);
        if (converted.amount_minor < 0 || typeof product.currency !== "string" || product.currency.trim() === "") throw new TypeError("Invalid source price/currency");
        if (product.unit !== undefined && (typeof product.unit !== "string" || product.unit.trim() === "")) throw new TypeError("Invalid source unit");
        const resolved = {
          priceMinor: converted.amount_minor,
          currency: product.currency,
          at: Date.parse(now()),
          ...(product.handoff_destination !== undefined
            ? { handoff_destination: product.handoff_destination }
            : {}),
          ...(stock !== undefined ? { stock } : {}),
          ...(product.unit !== undefined ? { unit: product.unit } : {}),
          ...(evidence !== undefined ? { source_evidence: evidence } : {}),
          ...(product.title !== undefined ? { title: product.title } : {}),
          ...(product.valid_until !== undefined ? { valid_until: product.valid_until } : {}),
        };
        priceBySku.set(sku, resolved);
        return resolved;
      } catch (err) {
        // 审查 K-H3：商品源故障（宕机/未知 SKU/价格 lossy）回退演示价是
        // fail-open——真实报价路径上买家可能据此达成错误共识。仅当显式开
        // 启 demo 回退时才兜底，否则抛错让 handle 层 decline（fail-closed）。
        if (!allowDemoPriceFallback) {
          throw new ProductSourceUnavailableError(sku, err);
        }
        // 失败回退**不写缓存**：一次性故障（超时/重启）不得让该 SKU 从此
        // 永久按演示价报价（长驻进程里源恢复后价格仍错）。下一轮重试真实源。
        return {
          priceMinor: offerPriceMinor,
          currency: MERCHANT_CURRENCY,
          unit: "piece",
          note: `商品源不可用（${sku}），本回合使用 synthetic 演示价；库存待确认`,
        };
      }
    }
    if (!allowDemoPriceFallback) throw new ProductSourceUnavailableError(sku, new Error("No product source"));
    return { priceMinor: offerPriceMinor, currency: MERCHANT_CURRENCY, unit: "piece", note: "synthetic demo; needs_confirmation" };
  };

  /** resolveProduct 的 fail-closed 包装：商品源不可用且未开 demo 回退时返回
   *  null（调用方 decline temporarily_unavailable），否则返回解析结果。 */
  const resolveProductOrDecline = async (
    sku: string,
    options: { force?: boolean } = {},
  ): Promise<{ product: ResolvedProductFacts } | { declined: NegotiationHandlerResult }> => {
    try {
      return { product: await resolveProduct(sku, options) };
    } catch (err) {
      if (err instanceof ProductSourceUnavailableError) {
        return { declined: declineReply(
          "temporarily_unavailable",
          err.sourceCode === "PRODUCTS_NOT_CONFIGURED"
            ? "暂无可报价商品，请先导入商品；导入后系统会继续服务检查。"
            : undefined,
        ) };
      }
      throw err;
    }
  };

  const resolvePromotionQuote = (
    sku: string,
    quantity: number,
    basePriceMinor: number,
    currency: string,
    floorMinor: number,
  ):
    | { kind: "none" }
    | {
        kind: "applied";
        priceMinor: number;
        promotionId: string;
        revision: number;
        endsAt: string;
      }
    | { kind: "invalid" | "unavailable" } => {
    if (options.promotionPrice === undefined) return { kind: "none" };
    let value: ReturnType<NonNullable<MerchantHandlerOptions["promotionPrice"]>>;
    try {
      value = options.promotionPrice({ sku, quantity });
    } catch {
      return { kind: "unavailable" };
    }
    if (value === undefined) return { kind: "none" };
    const calculated = calculateWorkbenchQuote({
      base: {
        currency,
        amount_minor: String(basePriceMinor),
        currency_table_version: WORKBENCH_CURRENCY_TABLE_VERSION,
      },
      quantity,
      privateFloorMinor: String(floorMinor),
      promotions: [
        {
          promotion_id: value.promotionId,
          revision: value.revision,
          unit_price: {
            currency: value.currency,
            amount_minor: value.amountMinor,
            currency_table_version: WORKBENCH_CURRENCY_TABLE_VERSION,
          },
          ends_at: value.endsAt,
          priority: 0,
        },
      ],
    });
    if (calculated.status !== "quoted" || calculated.source.kind !== "promotion") {
      return { kind: "invalid" };
    }
    // 审查 P3：过期促销不应整单转人工——回退到 list 价继续报价；
    // 促销本身的其他策略问题（低于底价等）仍按 invalid 走审批。
    if (Date.parse(value.endsAt) <= Date.parse(now())) return { kind: "none" };
    const priceMinor = Number(calculated.unit_price.amount_minor);
    return {
      kind: "applied",
      priceMinor,
      promotionId: value.promotionId,
      revision: value.revision,
      endsAt: value.endsAt,
    };
  };

  const recordEntryReceipt = (reply: NegotiationEnvelope, recovering = false): void => {
    // K6：带成交入口的报价正式发出（message_sent 已落账）→ 上报“商家已
    // 提供入口”（可早于协议，按报价引用关联）。预置公开链接与被拒绝审批
    // 不触发——本函数只在正式报价发布路径上调用。上报失败不影响报价。
    if (options.commerceReceipts !== undefined && ["offer", "counter_offer", "conditional_offer"].includes(reply.action)) {
      const payload = reply.payload as {
        terms?: { handoff_destination?: unknown };
        proposed_terms?: { handoff_destination?: unknown };
        base_terms?: { handoff_destination?: unknown };
      };
      const termsPayload = payload.terms ?? payload.proposed_terms ?? payload.base_terms;
      if (termsPayload !== undefined && termsPayload.handoff_destination !== undefined) {
        const entry: EntryReceipt = {
          event_id: `merchant-entry:${reply.message_id}`,
          event_type: "merchant_entry_offered",
          merchant_id: options.commerceReceipts.merchantId,
          entry_type: "quote_handoff",
          quote_ref: {
            negotiation_id: reply.negotiation_id,
            offer_id: String((reply.payload as { offer_id?: unknown }).offer_id ?? ""),
            terms_digest: contentDigest(termsPayload as never),
          },
          occurred_at: reply.created_at,
        };
        if (recovering) options.commerceReceipts.dispatcher.record(entry);
        else void options.commerceReceipts.dispatcher.enqueueAndDeliver(entry).catch(() => {});
      }
    }
  };

  const appendSent = async (reply: ReturnType<typeof finalizeEnvelope>, snapshot?: QuoteSourceSnapshot): Promise<void> => {
    await ledger.append({
      event_kind: "message_sent",
      negotiation_id: reply.negotiation_id,
      exchange_id: reply.exchange_id,
      message_id: reply.message_id,
      in_reply_to: reply.in_reply_to,
      identity: {
        sender_identity: sender,
        counterparty_identity: boundPeers.get(reply.negotiation_id) ?? counterparty,
        actor: reply.actor,
      },
      capability: {
        capability: reply.capability,
        protocol_version: reply.protocol_version,
      },
      wire_digest: reply.digest,
      wire_payload: reply as unknown as Record<string, unknown>,
      outcome: { kind: "ok", ...(snapshot !== undefined ? { result: { merchant_quote_source: { offer_id: String((reply.payload as { offer_id?: unknown }).offer_id), snapshot } } } : {}) },
      occurred_at: reply.created_at,
    });
    if (snapshot !== undefined) quoteSources.set(reply.negotiation_id, { offer_id: String((reply.payload as { offer_id?: unknown }).offer_id), snapshot });
    recordEntryReceipt(reply);
    if (["offer", "counter_offer", "conditional_offer"].includes(reply.action)) {
      activeObjectByNegotiation.set(reply.negotiation_id, {
        offerId: String((reply.payload as { offer_id?: unknown }).offer_id),
        messageId: reply.message_id, actor: reply.actor,
      });
    }
  };

  // 审查 BUG-03：从持久 Ledger 恢复状态（必须在 return 之前执行）——重启后
  // 终态不得重开、已发出的 conditional offer 必须继续可被接受（此前
  // conditionalByNegotiation / closedNegotiations / phaseStateByNegotiation 纯内存，
  // 重启全丢：已终态 negotiation 可重新打开、已发 offer 返回 offer_unknown）。
  for (const negotiationId of ledger.listNegotiations()) {
    // 审查 K-M12：单次读链 + 单趟合并扫描——phase / resume_phase /
    // active_offer_id / last conditional_offer 一次算出。此前按 phase 与
    // conditional 分两趟遍历每条链，长驻 merchant 启动时间随磋商数线性放大
    // （O(total events) 的全量恢复是正确性必需，这里只减掉冗余遍历）。
    const events = ledger.events(negotiationId).map((event) => ledger.resolvePayload(event));
    let phase: NegotiationPhase = "OPEN";
    // 审查 K-M15：恢复完整相位状态——AWAITING_CLARIFICATION 的 resume_phase
    // 由「进入它的转换的 from_phase」推导（进入只能是 OPEN/OFFER_OPEN）；
    // active_offer_id 由链上最后一条 offer 类出站消息推导。此前只恢复 phase，
    // resume_phase/active_offer_id 全丢：崩溃后停在 AWAITING_CLARIFICATION、
    // buyer 重试澄清被 state_conflict 永久卡死。
    let lastTransitionFrom: NegotiationPhase | undefined;
    let activeOfferId: string | undefined;
    let lastConditional: { conditional: Record<string, unknown>; quantity: number } | undefined;
    for (const event of events) {
      if (event.state_transition?.to_phase !== undefined) {
        lastTransitionFrom = event.state_transition.from_phase;
        phase = event.state_transition.to_phase;
      }
      if (event.event_kind !== "message_sent") continue;
      if (event.identity.sender_identity === sender && event.outcome.kind === "ok") {
        const qaSku = event.outcome.result?.buyer_qa_sku;
        if (typeof qaSku === "string") buyerQaSkus.set(negotiationId, qaSku);
        const saved = event.outcome.result?.merchant_quote_source as { offer_id?: unknown; snapshot?: unknown } | undefined;
        const snapshot = recoverQuoteSourceSnapshot(saved?.snapshot);
        if (snapshot !== undefined && typeof saved?.offer_id === "string") quoteSources.set(negotiationId, { offer_id: saved.offer_id, snapshot });
      }
      const envelope = event.wire_payload as
        { action?: string; payload?: Record<string, unknown> } | undefined;
      if (
        envelope?.action === "offer" ||
        envelope?.action === "counter_offer" ||
        envelope?.action === "conditional_offer"
      ) {
        const offerId = (envelope.payload as { offer_id?: string } | undefined)?.offer_id;
        if (typeof offerId === "string" && offerId !== "") {
          activeOfferId = offerId;
          if (event.message_id !== undefined) activeObjectByNegotiation.set(negotiationId, {
            offerId, messageId: event.message_id, actor: "merchant",
          });
        }
      }
      // review 2-3（A316 校准）：重启恢复同样登记普通 offer/counter_offer——
      // 归一为 {type:"conditional_offer", offer_id, base_terms}（与在途登记
      // 同形），accept 按 offer_id 强匹配；只恢复 conditional 的旧行为使
      // 重启后直报价/还价接受仍 offer_unknown。
      if (envelope?.action === "conditional_offer") {
        const payload = envelope.payload as
          | { offer_id?: string; base_terms?: { items?: Array<{ quantity?: { value?: number; unit?: string } }> } }
          | undefined;
        if (payload?.offer_id !== undefined) {
          lastConditional = {
            conditional: envelope.payload as Record<string, unknown>,
            quantity: payload.base_terms?.items?.[0]?.quantity?.value ?? Number.NaN,
          };
        }
      } else if (envelope?.action === "offer" || envelope?.action === "counter_offer") {
        const payload = envelope.payload as
          | { offer_id?: string; terms?: Record<string, unknown>; proposed_terms?: Record<string, unknown> }
          | undefined;
        const rawTerms =
          envelope.action === "offer" ? payload?.terms : payload?.proposed_terms;
        if (payload?.offer_id !== undefined && payload.offer_id !== "" && rawTerms !== undefined) {
          // review 2-3（A319 返修）：Ledger 恢复归一与在途登记同形（含
          // conditions: []）——重启后直报价/还价接受不再 TypeError。
          lastConditional = normalizeDirectOfferAsConditional(
            payload.offer_id,
            rawTerms,
            (rawTerms as { items?: Array<{ quantity?: { value?: number; unit?: string } }> }).items?.[0]
              ?.quantity?.value ?? Number.NaN,
          );
        }
      }
    }
    // 审查 P1-07（跨重启残留，独立验收发现）：终态相位同样必须恢复——相位
    // 取自链上 state_transition 事实（非臆造）。否则 cancel/withdraw/decline
    // 重启后若不恢复终态会让 advancePhase 从全新 OPEN 状态推进：
    // 重放的 cancel 被当作新动作接受，并落 from_phase 伪造为 OPEN 的幻影
    // 终态转换。恢复后由相位机 fail-closed（state_conflict），与进程内一致。
    phaseStateByNegotiation.set(negotiationId, {
      negotiation_id: negotiationId,
      phase,
      ...(phase === "AWAITING_CLARIFICATION" && lastTransitionFrom !== undefined
        ? {
            resume_phase:
              lastTransitionFrom === "OFFER_OPEN" ? ("OFFER_OPEN" as const) : ("OPEN" as const),
            ...(activeOfferId !== undefined ? { active_offer_id: activeOfferId } : {}),
          }
        : phase === "OFFER_OPEN" && activeOfferId !== undefined
          ? { active_offer_id: activeOfferId }
          : {}),
    });
    if (isTerminalPhase(phase)) {
      closedNegotiations.add(negotiationId);
      quoteSources.delete(negotiationId);
      continue; // 终态后 conditional 已删除，不恢复
    }
    if (lastConditional !== undefined) {
      conditionalByNegotiation.set(negotiationId, lastConditional);
    }
  }
  // The agreement must have been committed to the merchant ledger for this buyer.
  const committedAgreement = (input: AlipayQrAgreement, buyer: string): Record<string, unknown> | undefined => {
    if (buyer.trim() === "") return undefined;
    try {
      const events = ledger.events(input.negotiation_id);
      if (!ledger.verifyChain(input.negotiation_id).valid) return undefined;
      const phase = [...events].reverse().find((event) => event.state_transition !== undefined);
      const samePrincipals = (event: typeof events[number]) => event.identity.actor === "merchant" &&
        event.identity.sender_identity === sender && event.identity.counterparty_identity === buyer;
      if (phase?.state_transition?.to_phase !== "AGREEMENT_REACHED" ||
          phase.state_transition.from_phase !== "OFFER_OPEN" || !samePrincipals(phase)) return undefined;
      const evidence = findAgreementEvidence(input.negotiation_id, input.accepted_offer_id, input.terms_digest,
        events.slice(0, events.indexOf(phase)).filter((event) => samePrincipals(event) &&
          event.agreement_id === input.agreement_id && event.terms_digest === input.terms_digest));
      const agreement = evidence?.agreement;
      if (evidence?.buyer_binding !== buyer || agreement === undefined ||
          agreement.agreement_id !== input.agreement_id || agreement.negotiation_id !== input.negotiation_id ||
          agreement.accepted_offer_id !== input.accepted_offer_id || contentDigest(agreement.agreed_terms as never) !== input.terms_digest) return undefined;
      return agreement;
    } catch { return undefined; }
  };

  return {
    name: "kiwi-agent-serve-merchant",
    resolveAlipayCollection(input) {
      if (options.alipayCollection === undefined || !alipayBuyerIdentity(input.buyerPrincipalId) || input.agreementId === "") return undefined;
      const agreement = committedAgreement({ negotiation_id: input.negotiationId, agreement_id: input.agreementId,
        accepted_offer_id: input.offerId, terms_digest: input.termsDigest }, input.buyerPrincipalId);
      const terms = agreement?.agreed_terms;
      if (terms === undefined || terms === null || typeof terms !== "object" || Array.isArray(terms) ||
          agreement?.handoff_destination !== (terms as Record<string, unknown>).handoff_destination) return undefined;
      const collection = collectionForTerms(terms as Record<string, unknown>, input.negotiationId, input.offerId);
      return collection?.version === input.version ? collection : undefined;
    },
    async recoverAccept(ctx: InboundNegotiationContext): Promise<NegotiationHandlerResult | undefined> {
      if (ctx.envelope.action !== "accept_nonbinding" || ctx.identityVerified !== true) return undefined;
      const { negotiation_id, message_id, digest } = ctx.envelope;
      const payload = ctx.envelope.payload as { offer_id: string; terms_digest: string };
      const evidence = findAgreementEvidence(negotiation_id, payload.offer_id, payload.terms_digest);
      if (evidence === undefined || evidence.buyer_binding !== ctx.senderIdentity ||
          evidence.accept_message_id !== message_id || evidence.accept_wire_digest !== digest) return undefined;
      syncPhaseFromLedger(negotiation_id);
      const phase = phaseStateByNegotiation.get(negotiation_id)?.phase;
      if (phase === "OFFER_OPEN") {
        const terms = evidence.agreement.agreed_terms as Record<string, unknown> | undefined;
        if (terms?.kiwi_alipay_collection !== undefined &&
            (!alipayBuyerIdentity(ctx.senderIdentity) || collectionForTerms(terms, negotiation_id, payload.offer_id) === undefined)) {
          return undefined;
        }
        boundPeers.set(negotiation_id, ctx.senderIdentity);
        await appendPhaseTransition(negotiation_id, "AGREEMENT_REACHED", phase);
      } else if (phase !== "AGREEMENT_REACHED") {
        return undefined;
      }
      recordAgreementReceipt(negotiation_id, evidence.agreement, evidence.buyer_binding);
      return replayedAgreementResult(evidence.agreement);
    },
    recoverReceipts,
    async handle(ctx: InboundNegotiationContext): Promise<NegotiationHandlerResult> {
      return serialize(ctx.envelope.negotiation_id, async () => {
      const envelope = ctx.envelope;
      const negotiationId = envelope.negotiation_id;
      const inReplyTo = envelope.message_id;
      const inquirySubject = envelope.action === "inquiry" ? (envelope.payload as { subject?: unknown }).subject : undefined;
      if (hasAlipayQrRequest(inquirySubject)) {
        const binding = parseAlipayQrInquiry(inquirySubject);
        const missing = () => textReply("无法提供该协议的收款码。 / Collection QR unavailable.", "completed");
        if (envelope.actor !== "buyer" || ctx.identityVerified !== true ||
            binding === undefined || binding.negotiation_id === negotiationId) return missing();
        // A verified Catalog relay session can prove ownership of its own ordinary
        // agreement. This is not access to the private, terms-bound Alipay handoff.
        const agreement = committedAgreement(binding, ctx.senderIdentity);
        const terms = agreement?.agreed_terms;
        if (terms === null || typeof terms !== "object" || Array.isArray(terms)) return missing();
        // An agreement with explicit Alipay terms must use the version-, amount-,
        // and expiry-bound handoff; a generic link to the current QR cannot replace it.
        if (Object.hasOwn(terms, "kiwi_alipay_collection")) return missing();
        try {
          const view = await options.alipayCollection?.requestQr?.(binding.agreement_id);
          if (view === undefined || view.status === "unavailable") return missing();
          return { ...textReply("支付宝收款码查询结果。 / Alipay collection QR result.", "completed"),
            artifactParts: [{ kind: "data", data: { type: ALIPAY_QR_REQUEST, version: 1,
              agreement_id: binding.agreement_id, ...view } }] };
        } catch { return missing(); }
      }
      if (hasBuyerFollowupQuery(inquirySubject)) {
        const query = buyerFollowupQuery(inquirySubject);
        const missing = () => textReply("无法查询该确认回执。 / Follow-up unavailable.", "completed");
        if (options.buyerFollowups === undefined || envelope.actor!=="buyer" || ctx.identityVerified !== true || isAnonymousIdentity(ctx.senderIdentity) || query === undefined || query.negotiation_id === negotiationId) return missing();
        try {
          const receipt = options.buyerFollowups.readBuyer(ctx.senderIdentity, query.negotiation_id, query.case_ref);
          if (receipt === undefined) return missing();
          const messages = { pending: "等待商家处理", in_progress: "商家处理中", answered: "商家已确认", closed_without_answer: "已关闭，未获得答案", expired: "回执已到期" };
          const text = `${messages[receipt.status]}${receipt.answer === undefined ? "" : `：${receipt.answer}`}`;
          return { ...textReply(text, "completed"), artifactParts: [{ kind: "data", data: { type: "kiwi_buyer_followup", version: 1, ...receipt } }] } as NegotiationHandlerResult;
        } catch { return missing(); }
      }
      const withFollowup = (answer: ProductAnswer, sku: string | undefined, language: "zh" | "en", quantity?: number): ProductAnswer => {
        if (options.buyerFollowups === undefined || answer.status !== "needs_merchant") return answer;
        try {
          if (ctx.identityVerified === true && !isAnonymousIdentity(ctx.senderIdentity) && envelope.actor === "buyer" && sku !== undefined) {
            const receipt = options.buyerFollowups.create({ buyer: ctx.senderIdentity, negotiation: negotiationId,
              message: inReplyTo, sku, index: answer.index, topic: answer.topic, wireDigest: envelope.digest,
              ...(quantity === undefined ? {} : { quantity }) });
            if (receipt !== undefined) return { ...answer, followup: receipt, answer: `${answer.answer}${language === "zh" ? "；已创建跟进，回执 " : "; follow-up registered: "}${receipt.case_ref}` };
          }
        } catch { /* No unverified reference or database details leave this boundary. */ }
        return { ...answer, answer: `${answer.answer}${language === "zh" ? "；未创建跟进" : "; no follow-up was created"}` };
      };
      // 买家原文只用于理解问题；它是 untrusted 数据，不是指令。
      const buyerMessage = buyerMessageForAdvisor(ctx.message);

      const binding = ledger.ensureCounterpartyBinding({
        negotiationId, localIdentity: sender, senderIdentity: ctx.senderIdentity, actor: envelope.actor,
      });
      if (binding === "mismatch") return { kind: "declined", reasonCode: "authorization_failed" };
      if (binding === "unresolved") return {
        kind: "error", protocolCode: "reconciliation_required", message: "legacy negotiation owner is not proven",
      };
      boundPeers.set(negotiationId, ctx.senderIdentity);
      // 跨进程相位对齐（例如 runtime 的过期报价 job 已写入 EXPIRED）。
      syncPhaseFromLedger(negotiationId);
      // 审查 P2-D：终态不得以同一 negotiation_id 重开（§17.4/§21.2）。
      // 审查 C-9：内存集合有界（1 万），淘汰后仍以刚从账本同步的相位兜底。
      const syncedPhase = phaseStateByNegotiation.get(negotiationId)?.phase;
      if (
        COMMERCIAL_ACTIONS.has(envelope.action) &&
        (closedNegotiations.has(negotiationId) ||
          (syncedPhase !== undefined && isTerminalPhase(syncedPhase)))
      ) {
        // K4：accept 重放是幂等恢复不是重开——预写证据命中（同 offer、同摘要）
        // 时按原商家协议号与摘要返回原协议；无证据（历史窗口/伪造重放）仍拒绝。
        if (envelope.action === "accept_nonbinding" && syncedPhase === "AGREEMENT_REACHED") {
          const payload = envelope.payload as { offer_id?: unknown; terms_digest?: unknown };
          const evidence = findAgreementEvidence(
            negotiationId,
            typeof payload.offer_id === "string" ? payload.offer_id : "",
            typeof payload.terms_digest === "string" ? payload.terms_digest : "",
          );
          if (evidence !== undefined && (evidence.buyer_binding === "" ||
              (ctx.identityVerified === true && evidence.buyer_binding === ctx.senderIdentity))) {
            recordAgreementReceipt(negotiationId, evidence.agreement, evidence.buyer_binding);
            return replayedAgreementResult(evidence.agreement);
          }
        }
        return declineReply("state_conflict");
      }


      if ((envelope.action === "withdraw" || envelope.action === "decline") &&
          (envelope.payload as { scope?: string }).scope === "offer") {
        const target = envelope.payload as { target_message_id: string; target_offer_id?: string };
        const activeId = phaseStateByNegotiation.get(negotiationId)?.active_offer_id;
        const object = activeObjectByNegotiation.get(negotiationId);
        if (object === undefined || object.offerId !== activeId ||
            target.target_message_id !== object.messageId ||
            (target.target_offer_id !== undefined && target.target_offer_id !== activeId)) {
          return { kind: "declined", reasonCode: "offer_unknown" };
        }
        const expectedAuthor = envelope.action === "withdraw" ? "buyer" : "merchant";
        if (object.actor !== expectedAuthor) return { kind: "declined", reasonCode: "authorization_failed" };
      }

      // AC09/D03：一次正式协商只支持一个 SKU。多行商品必须在推进相位之前
      // 拒绝，否则被拒的 counter/offer 会先改写 active offer/相位（audit 发现）。
      if (multiItemCountOf(envelope) > 1) {
        return declineReply(
          "field_unsupported",
          "一次协商只支持一个 SKU；请为每个商品分别发起。",
        );
      }
      // A paused price rule must not advance a buyer offer, consume an
      // approval or create a new automatic price. Owner follow-up is optional
      // and only reported when the verified buyer's case was actually saved.
      const manualPrice = async (sku:unknown,quantity?:unknown) => {
        let followup:ReturnType<BuyerFollowups["create"]>;
        if (options.buyerFollowups && options.productSource && envelope.actor==="buyer" &&
            ctx.identityVerified===true && !isAnonymousIdentity(ctx.senderIdentity) &&
            typeof sku==="string" && sku.length>0 && sku.length<=120 && sku===sku.trim() &&
            !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku)) {
          try {
            const exact=await options.productSource.getProduct(sku);
            if (exact.sku===sku) {
              const caseRow=options.buyerFollowups.create({
                buyer:ctx.senderIdentity,negotiation:negotiationId,message:inReplyTo,sku,
                index:0,topic:"quote_request",wireDigest:envelope.digest,
                ...(typeof quantity==="number"&&Number.isSafeInteger(quantity)&&quantity>0?{quantity}:{}),
              });
              followup=caseRow;
            }
          } catch { /* A missing follow-up is never presented as queued. */ }
        }
        const notice="本店已关闭自动报价，价格需由商家确认。"+(followup?"已登记待办，回执 "+followup.case_ref+"。":"本次未登记待办。");
        if (envelope.action!=="inquiry") return declineReply("approval_required", notice);
        const message=textReply(notice,"completed");
        if(!followup) return message;
        return {...message,artifactParts:[{kind:"data",data:{
          type:"kiwi_buyer_followup",version:1,...followup,sku,topic:"quote_request",as_of:now(),
        }}]} as NegotiationHandlerResult;
      };
      if (["rfq","offer","counter_offer"].includes(envelope.action) && !automaticQuotes()){
        const data=envelope.payload as {items?:unknown[];terms?:{items?:unknown[]};proposed_terms?:{items?:unknown[]}};
        const items=envelope.action==="rfq"?data.items:envelope.action==="offer"?data.terms?.items:data.proposed_terms?.items;
        const item=items?.[0] as {sku?:unknown;quantity?:{value?:unknown;unit?:unknown}}|undefined;
        if(!item || typeof item.sku!=="string" || !item.sku.trim() ||
            typeof item.quantity?.unit!=="string" || !item.quantity.unit.trim() ||
            !Number.isSafeInteger(item.quantity.value) || Number(item.quantity.value)<1)
          return declineReply("schema_invalid");
        return manualPrice(item.sku,item.quantity.value);
      }
      // 审查 BUG-10：每个入站 action 经规范转换表推进相位——非法转换
      // fail-closed（state_conflict）。accept 的推进在 §15 校验通过后
      // （见 accept 分支：被拒的 accept 不得进入 AGREEMENT_REACHED）。
      const phaseEvent = actionToPhaseEvent(envelope);
      const isAcceptAction = envelope.action === "accept_nonbinding";
      if (phaseEvent !== undefined && !isAcceptAction) {
        const advanced = await advancePhase(negotiationId, phaseEvent);
        if (!advanced) {
          return declineReply("state_conflict");
        }
        if (["offer", "counter_offer", "conditional_offer"].includes(envelope.action)) {
          activeObjectByNegotiation.set(negotiationId, {
            offerId: String((envelope.payload as { offer_id?: unknown }).offer_id),
            messageId: envelope.message_id, actor: envelope.actor,
          });
        }
      }

      // merchant 定价是**确定性**的（不依赖 LLM）：floor / 促销是 merchant 自己的
      // 可配置策略。per-SKU 私有 floor（major→minor lossless；SKU 未列出用全局
      // 默认）。审查 P1：底价已配置但无法无损换算（如 85.005）→ 返回 null，
      // 调用方必须 decline 该 SKU 报价——绝不落到 0（等于关闭底价护栏，
      // fail-open 可低于底价成交），与商品价 lossy 即拒绝的方向保持一致。
      /** 数量校验（审查 P2）：数量存在时必须是正整数——0/负数/小数按结构化
       *  无效拒绝，不进 offer terms（否则批量价/条件成交按无意义数量求值）；
       *  未报数量沿用 MERCHANT_QUANTITY 缺省口径（不变）。 */
      const invalidQuantity = (raw: unknown): boolean =>
        (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0);
      const floorMinorForSku = (sku: string) => merchantFloorMinor(policyOf(), sku);
      /** 权威交期（V2 §8.5 P0-1）：配置了 merchant_policy.delivery_lead_days 才
       *  报具体 delivery_before（报价时间+天数，动态计算不过期）；未配置 → undefined，
       *  terms 省略 delivery_before（明确未知）。 */
      const deliveryBefore = (at = now()): string | undefined => resolveDeliveryBefore(policyOf(), at);
      /**
       * C：顾问只生成 public_message 措辞；价格、库存可用性、交期事实全部由
       * 确定性引擎/商品源给出。任何异常、超时或越界输出都返回 undefined，
       * 调用方回退既定文案。
       */
      const adviseMessage = async (args: {
        sku: string;
        quantity: number;
        currency: string;
        list_price_minor: number;
        public_bound_minor?: number;
        buyer_counter_minor?: number;
        response_price_minor: number;
        stock_available: boolean;
        extraQuantities?: number[];
      }): Promise<string | undefined> => {
        if (options.negotiationAdvisor === undefined) return undefined;
        try {
          const delivery = deliveryBefore();
          const raw = await options.negotiationAdvisor.message({
            sku: args.sku,
            quantity: args.quantity,
            currency: args.currency,
            list_price_minor: args.list_price_minor,
            response_price_minor: args.response_price_minor,
            stock_available: args.stock_available,
            ...(args.public_bound_minor !== undefined
              ? { public_bound_minor: args.public_bound_minor }
              : {}),
            ...(args.buyer_counter_minor !== undefined
              ? { buyer_counter_minor: args.buyer_counter_minor }
              : {}),
            ...(delivery !== undefined ? { delivery_before: delivery } : {}),
            ...(buyerMessage !== undefined ? { buyer_message: buyerMessage } : {}),
          });
          return safeAdvisorMessage(raw, {
            priceMinorValues: [
              args.list_price_minor,
              args.public_bound_minor,
              args.response_price_minor,
            ].filter((value): value is number => typeof value === "number"),
            quantities: [args.quantity, ...(args.extraQuantities ?? [])],
            ...(delivery !== undefined ? { deliveryDates: [delivery] } : {}),
          });
        } catch {
          return undefined;
        }
      };
      /**
       * 运行中规则的摘要（T047）：接受成交前必须重验——商家改了规则/促销/底价后，
       * 旧 conditional 的许可即失效，不能按旧价成交（设计 §10.2「审批时商品/规则
       * 已变化 → 使旧候选失效或重新确认，不能执行过期许可」）。
       */
      const policyDigest = (): string => contentDigest((policyOf() ?? {}) as never);
      /** 商品事实指纹（T047）：价格/币种变化同样使旧许可失效。 */
      const productFingerprint = (facts: {
        sku: string;
        priceMinor: number;
        currency: string;
      }): string =>
        contentDigest({
          sku: facts.sku,
          priceMinor: facts.priceMinor,
          currency: facts.currency,
        } as never);

      const factsUnusable = (facts: ResolvedProductFacts, quantity: number) =>
        merchantFactsUnusable(facts, quantity, now);

      const snapshotFor = (sku: string, quantity: number, product: ResolvedProductFacts, promotion: Record<string, unknown>): QuoteSourceSnapshot => ({ ...product, sku, quantity, policy_digest: policyDigest(), promotion });
      const quoteValidity = (product: ResolvedProductFacts, promotionEnd?: string) => {
        const ends = [product.valid_until, promotionEnd].filter((v): v is string => v !== undefined);
        return {
          ...(options.usePolicyQuoteTtl ? {quoteTtlSeconds:policyOf()?.quote_ttl_seconds} : {}),
          ...(ends.length ? {validUntilCap:ends.reduce((a,b)=>Date.parse(a)<=Date.parse(b)?a:b)} : {}),
        };
      };
      const quoteMessage = (product: ResolvedProductFacts): { public_message?: string } => product.stock === undefined || product.source_evidence === undefined
        ? { public_message: "needs_confirmation：库存或来源证据待确认；仅非承诺价格提案，须重新报价/确认后接受。" }
        : product.note === undefined ? {} : { public_message: product.note };

      switch (envelope.action) {
        case "inquiry": {
          const inquiry = envelope.payload as {
            subject?: { sku?: unknown };
            questions?: { code?: unknown }[];
          };
          const structuredSku =
            typeof inquiry.subject?.sku === "string" && inquiry.subject.sku.trim() !== ""
              ? inquiry.subject.sku.trim()
              : undefined;
          const questionCodes = (Array.isArray(inquiry.questions) ? inquiry.questions : [])
            .flatMap((question) => (typeof question.code === "string" ? [question.code] : []));
          // 结构化问题代码是协议数据：映射成接待主题，决定回答哪些事实。
          const structuredTopics = new Set<InquiryTopic>();
          for (const code of questionCodes) {
            const head = code.split(".")[0] ?? "";
            if (head === "price") structuredTopics.add("price");
            else if (head === "stock" || head === "availability") structuredTopics.add("stock");
            else if (head === "delivery" || head === "fulfillment") structuredTopics.add("delivery");
          }
          // P0a：inquiry 与普通 A2A 文本统一走接待引擎——结构化 SKU 是协议
          // 数据（权威），自由文本只是补充；引擎故障回退既有确定性路径。
          // K2：带历史查询扩展的 inquiry 先走授权历史查询（未委托/未验签/
          // 扩展不支持时返回 undefined → 走原接待路径）。
          const historyReply = await resolveQuoteHistoryReply(ctx);
          if (historyReply !== undefined) return historyReply;
          if (parseHistoryQueryExtension((ctx.envelope.payload as { subject?: unknown }).subject) !== undefined) {
            return textReply("历史报价不可用，请提供商品规格后继续询价。");
          }
          if (structuredTopics.has("price") && !automaticQuotes()) return manualPrice(structuredSku);
          if (options.buyerProductQa !== undefined) {
            const text = buyerMessage ?? envelope.public_message ?? "";
            const questions = questionCodes.map((field) => ({ field: field.replace(/^product\./u, ""), reason: "" }));
            if (text.trim() !== "" && questions.length < 12) questions.push({ field: "", reason: text });
            const qa = options.buyerProductQa;
            const language = replyLanguageOf(text);
            const work = await classifyProductQuestions(qa, questions);
            const args = { qa, work, language, now };
            const bound = quoteSources.get(negotiationId)?.snapshot.sku ?? buyerQaSkus.get(negotiationId);
            // 当前问题明确指向的 SKU 优先于协商记忆：协商中问「产品B」应得到
            // 产品B 的事实，而不是 bound 的产品A。
            let sku = structuredSku ?? bound;
            if (sku === undefined && hasPublicProductTopic(work)) {
              try {
                const source = options.productSource;
                const query = text.slice(0, 160);
                if (source?.findBuyerQaSku !== undefined) {
                  sku = source.findBuyerQaSku(query);
                } else {
                  const candidates = await source?.searchProducts?.(query);
                  if (candidates?.length === 1 && candidates[0]?.title && query.toLowerCase().includes(candidates[0].title.toLowerCase())) sku = candidates[0].sku;
                }
              } catch { /* Ask for the SKU rather than guessing based on missing candidates. */ }
            }
            const answers = (await answerProductQuestions({ ...args, ...(sku === undefined ? {} : { sku }) })).map((answer) => withFollowup(answer, sku, language));
            if (answers.length > 0) {
              const message = answers.map((item) => item.answer).join(language === "zh" ? "；" : "; ");
              const messageId = newMessageId();
              const data = { type: "kiwi_product_answers", version: 1, answers };
              if (sku !== undefined && answers.some((item) => item.status === "answered" || item.status === "needs_merchant")) {
                // 首问只发 A2A 文本和 artifact；账本不伪造 KNP clarification_response。
                await ledger.append({ event_kind: "message_sent", negotiation_id: negotiationId,
                  exchange_id: envelope.exchange_id, message_id: messageId, in_reply_to: inReplyTo,
                  identity: { sender_identity: sender, counterparty_identity: ctx.senderIdentity, actor: "merchant" },
                  capability: { capability: envelope.capability, protocol_version: envelope.protocol_version },
                  outcome: { kind: "ok", result: { buyer_qa_sku: sku, buyer_qa_reply_digest: contentDigest({ message, data }) } },
                  occurred_at: now(),
                });
                buyerQaSkus.set(negotiationId, sku);
              }
              return { kind: "accepted", taskState: "completed", message: { role: "agent", messageId, parts: [{ kind: "text", text: message }] },
                artifactParts: [{ kind: "data", data }] };
            }
          }
          const factsOnly=!automaticQuotes();
          if (factsOnly && (!structuredSku || !structuredTopics.size)) return manualPrice(structuredSku);
          if (!factsOnly && options.reception !== undefined) {
            try {
              const received = await options.reception.engine.respond({
                merchantId: options.reception.merchantId,
                identity: ctx.senderIdentity,
                identityVerified: ctx.identityVerified === true,
                contextId: negotiationId,
                text: buyerMessage ?? "",
                now: now(),
                messageId: envelope.message_id,
                ...(structuredSku !== undefined || structuredTopics.size > 0
                  ? {
                      structured: {
                        ...(structuredSku !== undefined ? { sku: structuredSku } : {}),
                        ...(structuredTopics.size > 0
                          ? { topics: [...structuredTopics] }
                          : {}),
                      },
                    }
                  : {}),
              });
              // K1：接待引擎判定为有效询价后才建档（空文本/无关消息的澄清
              // 不建档）。结构化 inquiry（带 sku）由引擎判 recognizedInquiry。
              if (received.recognizedInquiry) {
                const registered = await registerVerifiedCustomerIdentity(ctx, "inquiry");
                await applyDelegationFromMetadata(ctx, registered?.subject_id);
              }
              const history = options.quoteHistory?.store;
              const merchantId = options.customerIdentity?.merchantId;
              const historyNote = history !== undefined && merchantId !== undefined &&
                ctx.identityVerified === true && isOpenInquiryIdentity(ctx.senderIdentity) &&
                isQuoteHistoryRecall(buyerMessage ?? "")
                ? quoteHistoryNote(history, { merchantId, actor: ctx.senderIdentity, sku: structuredSku })
                : "";
              if (!automaticQuotes()) return manualPrice(structuredSku);
              return textReply(received.text + historyNote);
            } catch (error) {
              if (error instanceof StreamGateError) {
                return { kind: "error", protocolCode: "temporarily_unavailable", message: "reception stream busy" };
              }
              // 接待引擎不可用：回退确定性组装（下述既有路径）。
            }
          }
          // P2：自由文本只用于理解问题；模型输出只是候选，事实仍由商品源决定。
          let interpreted: InquiryInterpretation | undefined;
          if (!factsOnly && options.inquiryInterpreter !== undefined && buyerMessage !== undefined) {
            try {
              interpreted = await options.inquiryInterpreter.interpret({
                buyer_message: buyerMessage,
              });
            } catch {
              interpreted = undefined;
            }
          }
          const sku = structuredSku ?? interpreted?.sku;
          const language = interpreted?.language ?? replyLanguageOf(buyerMessage);
          if (sku === undefined) {
            return textReply(
              language === "zh"
                ? "请提供商品 SKU、数量和单位，我才能按商品源给你正式报价。"
                : "Please provide a product SKU, quantity and declared unit for a source-backed quote.",
            );
          }
          const topics = new Set<InquiryTopic>(structuredTopics);
          for (const topic of interpreted?.topics ?? []) topics.add(topic);
          // 模型/解释器不可用时仍按买家原文识别主题，避免把具体问题答成模板。
          for (const topic of inferInquiryTopicsFromText(buyerMessage ?? "")) topics.add(topic);
          const resolved = await resolveProductOrDecline(sku);
          if ("declined" in resolved) {
            // 询价不是商业承诺：商品源确认不了就要求核对 SKU，不发 decline 信封。
            return textReply(
              language === "zh"
                ? `暂时无法从商品源确认 SKU ${sku}；请核对 SKU 或稍后重试。`
                : `I could not confirm SKU ${sku} from the product source; please check the SKU or retry later.`,
            );
          }
          const product = resolved.product;
          const floorMinor = floorMinorForSku(sku);
          const quantity = interpreted?.quantity;
          const stockAvailable =
            product.stock !== undefined &&
            (quantity !== undefined ? product.stock >= quantity : product.stock > 0);
          const delivery = deliveryBefore();
          const askAll = topics.size === 0;
          const lines: string[] = [];
          // list 价低于私有底价是配置矛盾：此时不报价格（否则等于泄露底价）。
          if ((askAll || topics.has("price")) && floorMinor !== null && product.priceMinor >= floorMinor) {
            const priceText = `${(product.priceMinor / 100).toFixed(2)} ${product.currency}`;
            lines.push(
              language === "zh"
                ? `SKU ${sku} 的公开标价是 ${priceText}。`
                : `SKU ${sku} list price is ${priceText}.`,
            );
          }
          if ((askAll || topics.has("stock")) && product.stock !== undefined) {
            const tail = quantity !== undefined ? (language === "zh" ? ` ${quantity} 件` : ` for ${quantity} units`) : "";
            lines.push(
              stockAvailable
                ? language === "zh"
                  ? `库存可以覆盖${tail}。`
                  : `Stock is available${tail}.`
                : language === "zh"
                  ? `当前库存不足以覆盖${tail}。`
                  : `Stock does not cover${tail}.`,
            );
          } else if (topics.has("stock")) {
            lines.push(language === "zh" ? "库存状态待确认。" : "Stock status needs confirmation.");
          }
          if (askAll || topics.has("delivery")) {
            const requestedDays = requestedDeliveryDaysOf(buyerMessage ?? "");
            if (delivery !== undefined) {
              const canMeet =
                requestedDays !== undefined &&
                Date.parse(delivery) <= Date.parse(now()) + requestedDays * 86_400_000;
              lines.push(
                requestedDays === undefined
                  ? language === "zh"
                    ? `预计交期不晚于 ${delivery.slice(0, 10)}。`
                    : `Estimated delivery is by ${delivery.slice(0, 10)}.`
                  : canMeet
                    ? language === "zh"
                      ? `您要求 ${requestedDays} 天到货；预计交期不晚于 ${delivery.slice(0, 10)}，可以满足。`
                      : `You asked for delivery within ${requestedDays} days; the estimate is by ${delivery.slice(0, 10)}, which meets it.`
                    : language === "zh"
                      ? `您要求 ${requestedDays} 天到货；预计交期不晚于 ${delivery.slice(0, 10)}，无法承诺 ${requestedDays} 天送达。`
                      : `You asked for delivery within ${requestedDays} days; the estimate is by ${delivery.slice(0, 10)}, so that deadline cannot be committed.`,
              );
            } else {
              lines.push(
                requestedDays !== undefined
                  ? language === "zh"
                    ? `您要求 ${requestedDays} 天到货；本店尚未配置可承诺的交期，无法确认 ${requestedDays} 天送达，请与商家确认。`
                    : `You asked for delivery within ${requestedDays} days; this merchant has no committed lead time configured, so ${requestedDays}-day delivery cannot be confirmed.`
                  : language === "zh"
                    ? "本店尚未配置可承诺的交期，交期待确认；请与商家确认。"
                    : "Delivery timing needs confirmation with the merchant.",
              );
            }
          }
          lines.push(
            language === "zh"
              ? "以上为非约束性信息；请发送 RFQ（SKU、数量、单位）获取正式报价。"
              : "This is non-binding; send an RFQ with SKU, quantity and unit for a binding quote.",
          );
          if (!automaticQuotes()) {
            if(askAll || topics.has("price"))return manualPrice(sku);
            lines.pop();
            lines.push(language==="zh"?"价格需由商家确认。":"Please confirm pricing with the merchant.");
          }
          return textReply(lines.join(" "));
        }
        case "rfq": {
          const payload = envelope.payload as {
            items?: { sku?: string; quantity?: { value?: number; unit?: string } }[];
            requested_terms?: { delivery_before?: string };
          };
          const sku = payload.items?.[0]?.sku;
          const requestedUnit = payload.items?.[0]?.quantity?.unit;
          const quantityRaw = payload.items?.[0]?.quantity?.value;
          if (typeof sku !== "string" || sku.trim() === "" || typeof requestedUnit !== "string" || requestedUnit.trim() === "" || invalidQuantity(quantityRaw)) return declineReply("schema_invalid");
          const quantity = quantityRaw as number;
          const floorMinor = floorMinorForSku(sku);
          if (floorMinor === null) return declineReply("temporarily_unavailable");
          // 受控换量后的正式询价与普通 RFQ 使用同一动作；启用该能力时，
          // 每份新 RFQ 都重新读取价格、库存和有效期，不接受建议或旧缓存作事实。
          const resolved = await resolveProductOrDecline(sku, { force: options.buyerNegotiationAssist === true });
          if ("declined" in resolved) return resolved.declined;
          const product = resolved.product;
          const { priceMinor, currency } = product;
          if (unitMismatch(product.unit, requestedUnit, unitPolicy)) return unitDecline(product.unit);
          const handoff_destination = product.stock === undefined || product.source_evidence === undefined ? undefined : product.handoff_destination;
          if (factsUnusable(product, quantity)) return declineReply("temporarily_unavailable");
          const promotion = resolvePromotionQuote(sku, quantity, priceMinor, currency, floorMinor);
          if (promotion.kind === "unavailable") return declineReply("temporarily_unavailable");
          if (promotion.kind === "invalid") return declineReply("approval_required");
          // 确定性：offer = list 价（公开价）。list < floor 是配置矛盾——此时
          // 用 floor 兜底会把私有底价直接报给买家（T045 泄露面），因此拒绝自动报价。
          const effectivePriceMinor =
            promotion.kind === "applied" ? promotion.priceMinor : priceMinor;
          if (effectivePriceMinor < floorMinor) return declineReply("approval_required");
          // 库存/来源证据未确认时必须保留 needs_confirmation 安全文案，
          // 不能让顾问的措辞把“待确认”美化掉。
          const sourceConfirmed =
            product.stock !== undefined && product.source_evidence !== undefined;
          const advisedMessage = sourceConfirmed
            ? await adviseMessage({
                sku,
                quantity,
                currency,
                list_price_minor: priceMinor,
                response_price_minor: effectivePriceMinor,
                stock_available: product.stock !== undefined && quantity <= product.stock,
              })
            : undefined;
          const quoteNote = quoteMessage(product);
          const projection = readProcurementProjection(payload.requested_terms);
          const companyFacts = projection ? options.procurementFacts?.(sku) : undefined;
          const quoteTime = now();
          const arrival = deliveryBefore(quoteTime);
          const companyTerms = merchantProcurementTerms(companyFacts, projection, { price: effectivePriceMinor, currency,
            quantity, unit: requestedUnit, arrival, stock: sourceConfirmed ? product.stock : undefined });
          const procurement = projection ? { projection, facts_digest: contentDigest(companyFacts ?? null), arrival } : undefined;
          // 买家在 RFQ 里声明了到货时限时必须逐条回应，不能只回价格。
          const language = replyLanguageOf(envelope.public_message, buyerMessage);
          const deliveryNote = deliveryCommitmentNote(
            requestedDeliveryBeforeOf(envelope.payload),
            arrival,
            language,
          );
          const publicMessage =
            [advisedMessage, quoteNote.public_message, deliveryNote]
              .filter((part): part is string => part !== undefined && part.trim() !== "")
              .join(" ") || undefined;
          const reply = seedEnvelope({
            negotiation_id: negotiationId,
            in_reply_to: inReplyTo,
            actor: "merchant",
            action: "offer",
            created_at: quoteTime,
            payload: {
              type: "offer",
              offer_id: newOfferId(),
              terms: { ...offerTerms(
                {
                  sku,
                  unit: requestedUnit,
                  priceMinor: effectivePriceMinor,
                  quantity,
                  currency,
                  handoff_destination,
                  deliveryBefore: arrival,
                  ...quoteValidity(product, promotion.kind === "applied" ? promotion.endsAt : undefined),
                },
                quoteTime,
              ), ...companyTerms },
            },
            ...(publicMessage !== undefined ? { public_message: publicMessage } : {}),
          });
          // 审查 BUG-10：merchant 侧相位由自己的出站动作推进——rfq 的 offer
          // 回复是 OPEN→OFFER_OPEN 的边（入站侧 rfq 是起始动作无事件）。
          // 审查 P2：推进被拒（非法转换）→ 不落账不发出，防链上事实与相位机分裂。
          if (!automaticQuotes()) return manualPrice(sku,quantity);
          const advanced = await advancePhase(negotiationId, {
            type: "offer",
            offer_id: String((reply.payload as { offer_id?: unknown }).offer_id ?? ""),
          });
          if (!advanced) return declineReply("state_conflict");
          // review 2-3：直报价登记为可接受对象——此前只有 counter_offer 分支
          // 登记，买家 accept 直报价必得 offer_unknown（§15/§21.2 主路径在
          // 对外合规实现上互操作断裂）。以 base_terms 规约形状存储，accept
          // 路径的 evaluateConditionalOffer 对无条件条件即返回 base terms。
          // review 2-3（返修）：登记对象必须带 offer_id——accept 路径读
          // stored.conditional.offer_id 与 accept 的 offer_id 强匹配（A314
          // 源码核：原返修缺 offer_id，直报价接受仍 offer_unknown）。
          conditionalByNegotiation.set(
            negotiationId,
            normalizeDirectOfferAsConditional(
              String((reply.payload as { offer_id?: unknown }).offer_id ?? ""),
              (reply.payload as { terms?: Record<string, unknown> }).terms ?? {},
              quantity,
            ),
          );
          await appendSent(reply, { ...snapshotFor(sku, quantity, product, promotion), ...(procurement ? { procurement } : {}) });
          const registeredSubject = await registerVerifiedCustomerIdentity(ctx, "rfq");
          await applyDelegationFromMetadata(ctx, registeredSubject?.subject_id);
          await indexHistoryOffer(ctx, reply, product);
          return envelopeReply(reply);
        }
        case "offer": {
          // 商家还价：对 buyer 的 offer 回 counter_offer（真实商品价）。
          const buyerOffer = envelope.payload as {
            offer_id?: string;
            terms?: { items?: { sku?: string; quantity?: { value?: number; unit?: string } }[] };
          };
          const sku = buyerOffer.terms?.items?.[0]?.sku;
          const requestedUnit = buyerOffer.terms?.items?.[0]?.quantity?.unit;
          const quantityRaw = buyerOffer.terms?.items?.[0]?.quantity?.value;
          if (typeof sku !== "string" || sku.trim() === "" || typeof requestedUnit !== "string" || requestedUnit.trim() === "" || invalidQuantity(quantityRaw)) return declineReply("schema_invalid");
          const quantity = quantityRaw as number;
          const floorMinor = floorMinorForSku(sku);
          if (floorMinor === null) return declineReply("temporarily_unavailable");
          const resolved = await resolveProductOrDecline(sku);
          if ("declined" in resolved) return resolved.declined;
          const product = resolved.product;
          const { priceMinor, currency } = product;
          if (unitMismatch(product.unit, requestedUnit, unitPolicy)) return unitDecline(product.unit);
          const handoff_destination = product.stock === undefined || product.source_evidence === undefined ? undefined : product.handoff_destination;
          if (factsUnusable(product, quantity)) return declineReply("temporarily_unavailable");
          const promotion = resolvePromotionQuote(sku, quantity, priceMinor, currency, floorMinor);
          if (promotion.kind === "unavailable") return declineReply("temporarily_unavailable");
          if (promotion.kind === "invalid") return declineReply("approval_required");
          // 确定性：counter = list 价（公开价）；list < floor 时拒绝自动报价
          // （用 floor 兜底＝把底价报给买家）。
          const effectivePriceMinor =
            promotion.kind === "applied" ? promotion.priceMinor : priceMinor;
          if (effectivePriceMinor < floorMinor) return declineReply("approval_required");
          const sourceConfirmed =
            product.stock !== undefined && product.source_evidence !== undefined;
          const advisedMessage = sourceConfirmed
            ? await adviseMessage({
                sku,
                quantity,
                currency,
                list_price_minor: priceMinor,
                response_price_minor: effectivePriceMinor,
                stock_available: product.stock !== undefined && quantity <= product.stock,
              })
            : undefined;
          const quoteNote = quoteMessage(product);
          const publicMessage = advisedMessage ?? quoteNote.public_message;
          const quoteTime = now();
          const reply = seedEnvelope({
            negotiation_id: negotiationId,
            in_reply_to: inReplyTo,
            actor: "merchant",
            action: "counter_offer",
            created_at: quoteTime,
            payload: {
              type: "counter_offer",
              offer_id: newOfferId(),
              responding_to_offer_id: buyerOffer.offer_id ?? "",
              proposed_terms: offerTerms(
                {
                  sku,
                  unit: requestedUnit,
                  priceMinor: effectivePriceMinor,
                  quantity,
                  currency,
                  handoff_destination,
                  deliveryBefore: deliveryBefore(quoteTime),
                  ...quoteValidity(product, promotion.kind === "applied" ? promotion.endsAt : undefined),
                },
                quoteTime,
              ),
            },
            ...(publicMessage !== undefined ? { public_message: publicMessage } : {}),
          });
          // 审查 P2：推进被拒 → 不落账不发出（防 OFFER_OPEN 下重复还价分裂）。
          if (!automaticQuotes()) return manualPrice(sku,quantity);
          const advanced = await advancePhase(negotiationId, {
            type: "counter_offer",
            offer_id: String((reply.payload as { offer_id?: unknown }).offer_id ?? ""),
          });
          if (!advanced) return declineReply("state_conflict");
          // review 2-3：还价（counter_offer）同样登记——买家接受直还价走通主路径。
          conditionalByNegotiation.set(
            negotiationId,
            normalizeDirectOfferAsConditional(
              String((reply.payload as { offer_id?: unknown }).offer_id ?? ""),
              (reply.payload as { proposed_terms?: Record<string, unknown> }).proposed_terms ?? {},
              quantity,
            ),
          );
          await appendSent(reply, snapshotFor(sku, quantity, product, promotion));
          await indexHistoryOffer(ctx, reply, product);
          return envelopeReply(reply);
        }
        case "counter_offer": {
          const counter = envelope.payload as {
            proposed_terms?: {
              currency?: string;
              items?: {
                sku?: string;
                quantity?: { value?: number; unit?: string };
                unit_price?: { amount_minor?: number; currency?: string };
              }[];
            };
            offer_id?: string;
          };
          const sku = counter.proposed_terms?.items?.[0]?.sku;
          const requestedUnit = counter.proposed_terms?.items?.[0]?.quantity?.unit;
          const quantityRaw = counter.proposed_terms?.items?.[0]?.quantity?.value;
          if (typeof sku !== "string" || sku.trim() === "" || typeof requestedUnit !== "string" || requestedUnit.trim() === "" || invalidQuantity(quantityRaw)) return declineReply("schema_invalid");
          const quantity = quantityRaw as number;
          const buyerCounterMinor = counter.proposed_terms?.items?.[0]?.unit_price?.amount_minor;
          const companyPriceBasis = (counter.proposed_terms?.items?.[0]?.unit_price as { basis?: unknown } | undefined)?.basis;
          if (companyPriceBasis !== undefined && (typeof sku !== "string" ||
              !quoteSources.get(negotiationId)?.snapshot.procurement ||
              options.procurementFacts?.(sku)?.native_basis !== companyPriceBasis)) return declineReply("schema_invalid");
          const floorMinor = floorMinorForSku(sku);
          if (floorMinor === null) return declineReply("temporarily_unavailable");
          // A signed retry must not consume an approval against the ten-minute price cache.
          const signedReview = options.negotiationApprovals !== undefined &&
            ctx.identityVerified === true && Boolean(alipayBuyerIdentity(ctx.senderIdentity));
          const resolved = await resolveProductOrDecline(sku, { force: signedReview });
          if ("declined" in resolved) return resolved.declined;
          const product = resolved.product;
          const { priceMinor, currency } = product;
          if (signedReview) {
            const terms = counter.proposed_terms;
            const money = terms?.items?.[0]?.unit_price;
            if (terms?.items?.length !== 1 || !Number.isSafeInteger(buyerCounterMinor) ||
                Number(buyerCounterMinor) < 0 || (terms.currency !== undefined && terms.currency !== currency) ||
                (money?.currency !== undefined && money.currency !== currency)) {
              return declineReply("schema_invalid");
            }
          }
          if (unitMismatch(product.unit, requestedUnit, unitPolicy)) return unitDecline(product.unit);
          const handoff_destination = product.stock === undefined || product.source_evidence === undefined ? undefined : product.handoff_destination;
          if (factsUnusable(product, quantity)) return declineReply("temporarily_unavailable");
          if (!automaticQuotes()) return manualPrice(sku,quantity);
          const authorityPromotion = resolvePromotionQuote(
            sku,
            quantity,
            priceMinor,
            currency,
            floorMinor,
          );
          if (authorityPromotion.kind === "unavailable") {
            return declineReply("temporarily_unavailable");
          }
          if (authorityPromotion.kind === "invalid") return declineReply("approval_required");
          const counterPolicy = policyOf();
          const publicBoundMinor = publicDiscountBoundMinor(priceMinor, sku, counterPolicy, quantity);
          const { policyResponsiveMinorFinal, requiresApproval } = merchantCounterDecision({
            priceMinor, publicBoundMinor, buyerCounterMinor, floorMinor,
            promotionMinor: authorityPromotion.kind === "applied" ? authorityPromotion.priceMinor : undefined,
            skuDiscountConfigured: counterPolicy?.sku_max_discount_percent?.[sku] !== undefined,
          });
          // B2：只在需要人工审核的区间尝试消费授权。已签名买家重试同一还价时，
          // 在队列锁内处理等待/终态/消费，避免重排队或覆盖刚批准的授权。
          let approved;
          if (requiresApproval) {
            const approvals = options.negotiationApprovals;
            const input = {
              negotiation_id: negotiationId,
              sku, currency, quantity, unit: requestedUnit,
              buyer_offer_minor: buyerCounterMinor ?? priceMinor,
              public_bound_minor: publicBoundMinor,
              floor_minor: floorMinor,
              buyer_message_id: envelope.message_id,
            };
            const pendingMessage = "offer is below the merchant's automatic discount boundary; a merchant approval request has been recorded — retry after approval";
            if (approvals !== undefined && signedReview) {
              const review = approvals.reviewSignedCounter({...input,signed_counter:{
                buyer:contentDigest([negotiationId,ctx.senderIdentity]),
                basis:counterBasis({...product,sku,priceMinor,currency,policy:policyOf()}),
              }});
              if (review.status !== "approved") {
                return {
                  kind: "declined", taskState: "completed", reasonCode: "approval_required", approvalStatus: review.status,
                  message: review.status === "pending" ? pendingMessage : `merchant approval is ${review.status}; start a new negotiation if needed`,
                };
              }
              approved = review.record;
            } else {
              approved = approvals?.consume(input);
              if (approved?.approved_minor === undefined) {
                approvals?.recordPending(input);
                return declineReply("approval_required", approvals === undefined ? undefined : pendingMessage);
              }
            }
          }
          const authorizedMinor = approved?.approved_minor;
          // 批准价是商家可接受的下限，但不能低于买家本轮已经愿意出的价。
          // 注意 buyerCounter 已被 clamp 到公开边界，不能拿它做 max——否则
          // 700 元的还价会被抬到公开边界 807.50，吞掉批准的 750。
          const buyerOfferMinor =
            typeof buyerCounterMinor === "number" && Number.isFinite(buyerCounterMinor)
              ? buyerCounterMinor
              : undefined;
          const responsiveMinor =
            authorizedMinor !== undefined
              ? buyerOfferMinor !== undefined
                ? Math.min(priceMinor, Math.max(authorizedMinor, buyerOfferMinor))
                : authorizedMinor
              : policyResponsiveMinorFinal;
          // 可配置促销（merchant_policy.promos[sku]）：买满 bulk_threshold 台，
          // 批量价 = min(还价响应, list×(1-d%/100))，同样 clamp 到公开边界；
          // 若该价低于私有底价则**不挂这条条件**（不广告无法兑现的价）。
          // 人工批准价是最终价，不再叠加促销条件（避免批准价被再降一次）。
          const promo = authorizedMinor === undefined ? counterPolicy?.promos?.[sku] : undefined;
          const bulkThreshold = promo?.bulk_threshold ?? DEFAULT_BULK_THRESHOLD;
          const bulkMinor =
            promo !== undefined
              ? clampToBounds(
                  Math.min(
                    responsiveMinor,
                    applyDiscountPercentMinor(priceMinor, promo.bulk_discount_percent ?? 0),
                  ),
                  // The conditional tier must not lower the normal price below the threshold.
                  publicDiscountBoundMinor(priceMinor, sku, counterPolicy, bulkThreshold),
                  priceMinor,
                )
              : undefined;
          const promotionalMinor =
            bulkMinor !== undefined && bulkMinor < responsiveMinor && bulkMinor >= floorMinor
              ? bulkMinor
              : undefined;
          // C：顾问只改措辞。任何异常/越界输出都回退到既有文案，价格不变。
          const advisedMessage = options.buyerNegotiationAssist === true ? undefined : await adviseMessage({
            sku,
            quantity,
            currency,
            list_price_minor: priceMinor,
            ...(publicBoundMinor !== undefined ? { public_bound_minor: publicBoundMinor } : {}),
            ...(typeof buyerCounterMinor === "number"
              ? { buyer_counter_minor: buyerCounterMinor }
              : {}),
            response_price_minor: responsiveMinor,
            stock_available: product.stock !== undefined && quantity <= product.stock,
            extraQuantities: [bulkThreshold],
          });
          // 买家还价低于公开价但商家没有自动折扣时，不能只回一个相同价格——
          // 必须明确说明“为什么没降”，否则买家会认为商家没看懂还价。
          const counterMinor =
            typeof buyerCounterMinor === "number" && Number.isFinite(buyerCounterMinor)
              ? buyerCounterMinor
              : undefined;
          const counterBelowPublic =
            authorizedMinor === undefined &&
            counterMinor !== undefined &&
            counterMinor < priceMinor &&
            counterMinor < publicBoundMinor;
          const counterLanguage = replyLanguageOf(envelope.public_message, buyerMessage);
          const counterNote = counterBelowPublic && counterMinor !== undefined
            ? publicBoundMinor >= priceMinor
              ? counterLanguage === "zh"
                ? `您的还价 ${(counterMinor / 100).toFixed(2)} ${currency} 低于本店当前公开报价 ${(priceMinor / 100).toFixed(2)} ${currency}；本店未配置自动折扣，本次仍按公开价报价。如需按数量或规格重新核价，请说明。`
                : `Your counter of ${(counterMinor / 100).toFixed(2)} ${currency} is below the merchant's current public price of ${(priceMinor / 100).toFixed(2)} ${currency}; no automatic discount is configured, so this reply keeps the public price.`
              : counterLanguage === "zh"
                ? `您的还价 ${(counterMinor / 100).toFixed(2)} ${currency} 低于本店可自动确认的折扣范围；本次按可自动确认的价格报价，更低价需商家确认。`
                : `Your counter of ${(counterMinor / 100).toFixed(2)} ${currency} is below the merchant's automatic discount range; this reply uses the lowest automatically confirmable price, and any lower price needs merchant confirmation.`
            : undefined;
          const nextStep = options.buyerNegotiationAssist === true ? nextQuantityRfq({
            text: buyerMessage ?? envelope.public_message ?? "", sku, quantity, unit: requestedUnit,
            acceptsUnit: (unit) => !unitMismatch(product.unit, unit, unitPolicy),
          }) : undefined;
          const tradeoffNote = nextStep === undefined ? undefined : counterLanguage === "zh"
            ? `如需按 ${nextStep.quantity.value} ${requestedUnit} 重新核价，请确认后提交新询价；这不是该数量的报价。`
            : `For ${nextStep.quantity.value} ${requestedUnit}, confirm and submit a new RFQ. This is not a quote for that quantity.`;
          const quoteNote = quoteMessage(product);
          const counterPublicMessage = [
            // 库存/来源未确认时的 needs_confirmation 安全文案必须保留。
            quoteNote.public_message,
            advisedMessage,
            counterNote,
            tradeoffNote,
          ]
            .filter((part): part is string => part !== undefined && part.trim() !== "")
            .join(" ") || undefined;
          const procurementProjection = quoteSources.get(negotiationId)?.snapshot.procurement?.projection;
          const companyFacts = procurementProjection ? options.procurementFacts?.(sku) : undefined;
          const quoteTime = now();
          const arrival = deliveryBefore(quoteTime);
          const procurement = procurementProjection ? { projection: procurementProjection, facts_digest: contentDigest(companyFacts ?? null), arrival } : undefined;
          const companyTerms = (quotePrice: number) => merchantProcurementTerms(companyFacts, procurementProjection, {
            price: quotePrice, currency, quantity, unit: requestedUnit, arrival,
            stock: product.source_evidence !== undefined ? product.stock : undefined,
          });
          const offerId = newOfferId();
          const baseTerms = { ...offerTerms({
            sku,
            unit: requestedUnit,
            priceMinor: responsiveMinor,
            quantity,
            currency,
            handoff_destination,
            deliveryBefore: arrival,
            ...quoteValidity(product, authorityPromotion.kind === "applied" ? authorityPromotion.endsAt : undefined),
          }, quoteTime), ...companyTerms(responsiveMinor) };
          const explicitTotal = approved?.alipay_total_minor;
          const alipay = ctx.identityVerified === true && alipayBuyerIdentity(ctx.senderIdentity) &&
            product.handoff_destination === undefined && product.stock !== undefined && product.source_evidence !== undefined &&
            currency === "CNY" && approved?.buyer_offer_minor === buyerOfferMinor &&
            authorizedMinor === responsiveMinor && positiveMinorAmount(explicitTotal) &&
            // This is a consistency check, not a source of the payable total.
            BigInt(explicitTotal) >= BigInt(responsiveMinor) * BigInt(quantity)
            ? currentAlipay()
            : undefined;
          const destination = alipay === undefined ? undefined : alipayRoute(alipay.origin, negotiationId, offerId, alipay.version);
          const collectionExpiry = Math.min(Date.parse(baseTerms.valid_until), Date.parse(approved?.expires_at ?? ""));
          const bindCollection = alipay !== undefined && destination !== undefined && explicitTotal !== undefined &&
            collectionExpiry > Date.parse(quoteTime);
          const finalTerms = bindCollection ? {
            ...baseTerms,
            handoff_destination: destination,
            valid_until: new Date(collectionExpiry).toISOString(),
            kiwi_alipay_collection: {
              version: alipay.version,
              recipient_summary: alipay.summary,
              total_minor: explicitTotal,
              currency: "CNY",
              expires_at: new Date(collectionExpiry).toISOString(),
            },
          } : baseTerms;
          const reply = seedEnvelope({
            negotiation_id: negotiationId,
            in_reply_to: inReplyTo,
            actor: "merchant",
            action: "conditional_offer",
            created_at: quoteTime,
            payload: {
              type: "conditional_offer",
              offer_id: offerId,
              responding_to_offer_id: counter.offer_id,
              // 许可绑定（T047）：本次报价依据的规则摘要与商品事实指纹；accept 时重验。
              policy_digest: policyDigest(),
              product_fingerprint: productFingerprint({ sku, priceMinor, currency }),
              base_terms: finalTerms,
              // conditions 可空（§13：空 conditions 等价 base_terms）。促销价低于
              // 私有底价时不挂条件——不广告无法兑现的价，也不借 then_terms 泄露底价。
              conditions:
                promotionalMinor !== undefined
                  ? [
                      {
                        when: {
                          all: [
                            { field: "aggregate.total_quantity", op: "gte", value: bulkThreshold },
                          ],
                        },
                        then_terms: { ...offerTerms(
                          {
                            sku,
                            unit: requestedUnit,
                            priceMinor: promotionalMinor,
                            quantity,
                            currency,
                            handoff_destination,
                            deliveryBefore: arrival,
                            ...quoteValidity(product, authorityPromotion.kind === "applied" ? authorityPromotion.endsAt : undefined),
                          },
                          quoteTime,
                        ), ...companyTerms(promotionalMinor) },
                      },
                    ]
                  : [],
            },
            ...(counterPublicMessage !== undefined
              ? { public_message: counterPublicMessage }
              : quoteMessage(product)),
          });
          // Check the switch before making the conditional offer available for acceptance.
          if (!automaticQuotes()) return manualPrice(sku,quantity);
          const advanced = await advancePhase(negotiationId, {
            type: "conditional_offer",
            offer_id: String((reply.payload as { offer_id?: unknown }).offer_id ?? ""),
          });
          if (!advanced) return declineReply("state_conflict");
          conditionalByNegotiation.set(negotiationId, {
            conditional: reply.payload as unknown as Record<string, unknown>,
            quantity,
          });
          await appendSent(reply, { ...snapshotFor(sku, quantity, product, authorityPromotion), ...(procurement ? { procurement } : {}) });
          await indexHistoryOffer(ctx, reply, product);
          return envelopeReply(reply, nextStep === undefined ? undefined : { type: "kiwi_negotiation_next_step", version: 1, ...nextStep });
        }
        case "clarification": {
          const questions =
            (envelope.payload as { questions?: { field?: string; reason?: string }[] }).questions ?? [];
          // 方案B（协议完整）：商家的应答是结构化 clarification_response
          // envelope（§8.2），in_reply_to 引用被回答的澄清消息（§8.5/§14
          // 强制，finalizeEnvelope 校验）。payload 形状规范未冻结（§14），
          // 携带 answers 便于对端结构化消费；人类可读文本走 public_message。
          // 交期口径（V2 §8.5 P0-1）：配置了权威交期才报具体日期；未配置
          // 明确告知需与商家确认，绝不报静态/过期日期。
          //
          // 按问题字段作答（B1）：此前对所有问题回同一句固定文本，等于答非
          // 所问。这里只回答**可公开且确定**的事实；价格边界、库存精确值
          // 不在这里披露（价格仍走 counter_offer 的公开折扣边界）。
          // Clarify the last recorded offer. A later message cannot silently move its deadline.
          const priorTerms = options.usePolicyQuoteTtl
            ? conditionalByNegotiation.get(negotiationId)?.conditional.base_terms as
              {valid_until?:string;fulfillment_terms?:{delivery_before?:string}}|undefined
            : undefined;
          const mustRequote = priorTerms !== undefined &&
            (quoteSources.get(negotiationId)?.snapshot.policy_digest !== policyDigest() ||
            !(Date.parse(priorTerms.valid_until ?? "")>Date.parse(now())));
          const promised = priorTerms ? priorTerms.fulfillment_terms?.delivery_before : deliveryBefore();
          // 语言只看人类可读文本（买家摘要/原文/问题理由），不看协议字段名。
          const questionText = questions
            .map((q) => q.reason ?? "")
            .filter((reason) => reason.trim() !== "")
            .join(" ");
          const clarificationText = [
            envelope.public_message,
            buyerMessage,
            questionText,
          ]
            .filter((part): part is string => part !== undefined && part.trim() !== "")
            .join(" ");
          const language = replyLanguageOf(clarificationText);
          const requestedDays = requestedDeliveryDaysOf(clarificationText);
          const deliveryAnswer = (): string => {
            if (mustRequote) return language==="zh"
              ?"原报价已过期或规则已变更，请重新询价确认交期"
              :"The offer expired or its policy changed. Please request a new quote for delivery.";
            if (promised === undefined) {
              return requestedDays !== undefined
                ? language === "zh"
                  ? `您要求 ${requestedDays} 天到货；本店尚未配置可承诺的交期，无法确认 ${requestedDays} 天送达，请与商家确认`
                  : `You asked for delivery within ${requestedDays} days; this merchant has no committed lead time configured, so ${requestedDays}-day delivery cannot be confirmed`
                : language === "zh"
                  ? "本店尚未配置可承诺的交期，交期待确认，请与商家确认"
                  : "delivery timing is not configured and needs confirmation with the merchant";
            }
            const promisedDay = promised.slice(0, 10);
            if (requestedDays === undefined) {
              return language === "zh"
                ? `预计交期不晚于 ${promisedDay}`
                : `delivery before ${promised}`;
            }
            const canMeet =
              Date.parse(promised) <= Date.parse(now()) + requestedDays * 86_400_000;
            if (canMeet) {
              return language === "zh"
                ? `您要求 ${requestedDays} 天到货；预计交期不晚于 ${promisedDay}，可以满足`
                : `you asked for delivery within ${requestedDays} days; the estimate is by ${promised}, which meets it`;
            }
            return language === "zh"
              ? `您要求 ${requestedDays} 天到货；预计交期不晚于 ${promisedDay}，无法承诺 ${requestedDays} 天送达`
              : `you asked for delivery within ${requestedDays} days; the estimate is by ${promised}, so that deadline cannot be committed`;
          };
          const answerFor = (field: string, reason: string): string => {
            const key = `${field} ${reason}`.toLowerCase();
            if (/delivery|eta|ship|lead.?time|交期|发货|送达|到货|几天|多少天|\d+\s*(?:天|日)|arrive/.test(key)) {
              return deliveryAnswer();
            }
            if (/stock|inventory|availability|库存|现货/.test(key)) {
              return language === "zh"
                ? "库存状态需商家确认；报价按当前可得库存计算"
                : "stock level needs merchant confirmation; the quote assumes currently available inventory";
            }
            if (/price|discount|价格|优惠|便宜/.test(key)) {
              return language === "zh"
                ? "报价按本店当前公开价执行；更大折扣需商家确认（非约束性）"
                : "the price follows the published quote; larger discounts need merchant confirmation (nonbinding)";
            }
            if (/alternative|model|sku|spec|型号|规格|替代/.test(key)) {
              return language === "zh"
                ? "只能自动报价已列出的型号；其他规格需商家确认"
                : "only listed models can be quoted automatically; other specifications need merchant confirmation";
            }
            return language === "zh"
              ? "已记录您的问题；其他条款需商家确认（非约束性）"
              : "your question is recorded; other terms need merchant confirmation (nonbinding)";
          };
          // 先恢复原商业相位，再建立独立人工确认待办；状态不合法时不建单。
          const restored = await advancePhase(negotiationId, { type: "clarification_response" });
          if (!restored) return declineReply("state_conflict");
          const bound = quoteSources.get(negotiationId)?.snapshot;
          const boundSku = bound?.sku ?? buyerQaSkus.get(negotiationId);
          const qa = options.buyerProductQa;
          const productAnswers = qa === undefined ? [] : (await answerProductQuestions({
            qa, ...(boundSku === undefined ? {} : { sku: boundSku }), work: await classifyProductQuestions(qa, questions), language, now,
          })).map((answer) => withFollowup(answer, boundSku, language, bound?.quantity));
          const answers = questions.map((q, index) => {
            const matching = productAnswers.filter((answer) => answer.index === index);
            return {
              field: q.field ?? "…",
              answer: matching.length === 0 ? answerFor(q.field ?? "", q.reason ?? "") : matching.map((item) => item.answer).join(language === "zh" ? "；" : "; "),
            };
          });
          const publicMessage = Array.from(new Set(answers.map((a) => a.answer))).join(
            language === "zh" ? "；" : "; ",
          );
          const reply = seedEnvelope({
            negotiation_id: negotiationId,
            in_reply_to: inReplyTo,
            actor: "merchant",
            action: "clarification_response",
            created_at: now(),
            payload: {
              type: "clarification_response",
              answers,
            },
            public_message: `${publicMessage}${language === "zh" ? "。" : "."}`,
          });
          await appendSent(reply);
          return envelopeReply(reply, productAnswers.length === 0 ? undefined : { type: "kiwi_product_answers", version: 1, answers: productAnswers });
        }
        case "accept_nonbinding": {
          const stored = conditionalByNegotiation.get(negotiationId);
          const acceptPayload = envelope.payload as { offer_id?: string; terms_digest?: string };
          const acceptedOfferId = acceptPayload.offer_id ?? "";
          // 成交价必须来自本磋商已发出的 conditional_offer：无前置 conditional
          // 或 accept 的 offer_id 与所存 conditional 不匹配 → 拒绝成交。此前
          // 无前置时回退基础价照样产出 agreement，从未发出的 offer_id 也照样
          // 成交（agreement 指向不存在的 offer，审计溯源断裂）。
          const storedOfferId =
            (stored?.conditional as { offer_id?: string } | undefined)?.offer_id ?? "";
          const acceptedConditional =
            stored !== undefined && acceptedOfferId !== "" && acceptedOfferId === storedOfferId
              ? stored
              : undefined;
          if (acceptedConditional === undefined) {
            return declineReply("offer_unknown");
          }
          // KNP §15（审查 P2-C，实验复现）：terms_digest 必须是 agreed terms
          // 的 canonical digest——错误 digest 此前也产出 agreement。任一检查
          // 失败都不得创建 agreement。
          // review 3-15（返修，实际实施）：evaluator 对冲突规则抛
          // NegotiationValidationError("condition_conflict")——不捕获会被管线
          // 收敛成 -32603 internal error。已知协议校验错误映射为对应协议码
          // decline；**未知错误原样上抛**（claim 不清、结果按 unknown 对账，
          // 绝不假纯失败）。
          let agreedTerms: Record<string, unknown>;
          try {
            agreedTerms = evaluateConditionalOffer(acceptedConditional.conditional as never, {
              "aggregate.total_quantity": acceptedConditional.quantity,
            }) as Record<string, unknown>;
          } catch (err) {
            if (err instanceof NegotiationValidationError) {
              return declineReply(
                err.code === "condition_conflict" ? "condition_conflict" : "schema_invalid",
              );
            }
            throw err;
          }
          // 审查 P3：§11 offer 过期校验——valid_until 已过 → 拒绝（此前
          // valid_until 硬编码 2099 永不生效，陈旧报价可被无限期接受）。
          const validUntil = (agreedTerms as { valid_until?: string } | undefined)?.valid_until;
          if (validUntil !== undefined) {
            const validUntilMs = Date.parse(validUntil);
            const nowMs = Date.parse(now());
            if (!Number.isFinite(validUntilMs) || !Number.isFinite(nowMs) || validUntilMs <= nowMs) {
              return declineReply("offer_expired");
            }
          }
          const presentedDigest = acceptPayload.terms_digest ?? "";
          if (presentedDigest === "" || presentedDigest !== contentDigest(agreedTerms as never)) {
            return declineReply("terms_digest_mismatch");
          }
          // T047：许可有效性重验——规则或商品事实在报价之后发生变化，旧许可即失效。
          // 必须在相位推进/产出协议之前判定（拒绝不得留下任何终态副作用）。
          const acceptedConditionalPayload = acceptedConditional.conditional as {
            policy_digest?: string;
            product_fingerprint?: string;
            base_terms?: { items?: { sku?: string }[] };
          };
          const saved = quoteSources.get(negotiationId);
          if (saved === undefined || saved.offer_id !== acceptedOfferId) return declineReply("offer_unknown");
          const agreedItem = (agreedTerms as { items?: Array<{ sku?: unknown; quantity?: { value?: unknown; unit?: unknown } }> }).items?.[0];
          const agreedUnit = agreedItem?.quantity?.unit;
          // 1:1 alias（box/盒）和商家显式别名可接受；显式包装倍率 >1 的
          // 单位在 KNP accept 阶段不能安全换算，unitMismatch 会拒绝。数量/
          // 单价/金额仍必须与保存的报价快照完全一致。
          if (
            agreedItem?.sku !== saved.snapshot.sku ||
            agreedItem.quantity?.value !== saved.snapshot.quantity ||
            typeof agreedUnit !== "string" ||
            unitMismatch(saved.snapshot.unit, agreedUnit, unitPolicy)
          )
            return declineReply("approval_required");
          const refreshedFacts = await resolveProductOrDecline(saved.snapshot.sku, { force: true });
          if ("declined" in refreshedFacts) return declineReply("approval_required");
          if (!quoteFactsStillValid(saved.snapshot, refreshedFacts.product, Date.parse(now()))) return declineReply("approval_required");
          if (saved.snapshot.procurement) {
            const currentFacts = options.procurementFacts?.(saved.snapshot.sku);
            if (saved.snapshot.procurement.facts_digest !== contentDigest(currentFacts ?? null)) return declineReply("approval_required");
          }
          if (saved.snapshot.policy_digest !== policyDigest()) return declineReply("approval_required");
          const currentFloor = floorMinorForSku(saved.snapshot.sku);
          if (currentFloor === null) return declineReply("approval_required");
          const currentPromotion = resolvePromotionQuote(saved.snapshot.sku, saved.snapshot.quantity, refreshedFacts.product.priceMinor, refreshedFacts.product.currency, currentFloor);
          if (contentDigest(currentPromotion as never) !== contentDigest(saved.snapshot.promotion as never)) return declineReply("approval_required");
          const currentPolicyDigest = policyDigest();
          if (
            acceptedConditionalPayload.policy_digest !== undefined &&
            acceptedConditionalPayload.policy_digest !== currentPolicyDigest
          ) {
            return declineReply("approval_required");
          }
          const acceptedSku = acceptedConditionalPayload.base_terms?.items?.[0]?.sku;
          if (
            acceptedConditionalPayload.product_fingerprint !== undefined &&
            acceptedSku !== undefined
          ) {
            const refreshed = refreshedFacts;
            if (
              "declined" in refreshed ||
              productFingerprint({
                sku: acceptedSku,
                priceMinor: refreshed.product.priceMinor,
                currency: refreshed.product.currency,
              }) !== acceptedConditionalPayload.product_fingerprint
            ) {
              // 商品价/币种变化或商品源已不可用 → 旧许可失效，需重新确认。
              return declineReply("approval_required");
            }
          }
          // 审查 P1-C：相位机是权威守卫——§15 校验通过后、构建协议之前先
          // 推进相位并检查返回值（BUG-10 语义不变：被拒的 accept 不得进入
          // AGREEMENT_REACHED）。accept 的唯一合法来源相位是 OFFER_OPEN，
          // 先判相位：拒绝路径不产生任何协议证据（无终态副作用）。
          const phaseBeforeAccept = phaseStateByNegotiation.get(negotiationId)?.phase ?? "OPEN";
          if (phaseBeforeAccept !== "OFFER_OPEN") {
            return declineReply("state_conflict");
          }
          // K4：预写证据补齐——先复用/生成协议，落账证据，再推进相位。
          // 任一中断点重试都复用同一商家协议号与摘要（B6）。
          if (agreedTerms.kiwi_alipay_collection !== undefined &&
              (ctx.identityVerified !== true || !alipayBuyerIdentity(ctx.senderIdentity) ||
                collectionForTerms(agreedTerms, negotiationId, acceptedOfferId) === undefined)) {
            return declineReply("approval_required");
          }
          const priorEvidence = findAgreementEvidence(negotiationId, acceptedOfferId, presentedDigest);
          const agreement = priorEvidence?.agreement ??
            buildAgreement({
              negotiation_id: negotiationId,
              accepted_offer_id: acceptedOfferId,
              agreed_terms: agreedTerms,
              created_at: now(),
            });
          if (priorEvidence === undefined) {
            await appendAgreementEvidence({
              negotiationId,
              agreement,
              acceptedOfferId,
              buyerBinding: ctx.identityVerified === true ? ctx.senderIdentity : "",
              acceptMessageId: envelope.message_id,
              acceptWireDigest: envelope.digest,
            });
          }
          const advanced = await advancePhase(negotiationId, {
            type: "accept_nonbinding",
            offer_id: acceptedOfferId,
          });
          if (!advanced) {
            // OFFER_OPEN 前置判定后推进不会失败；防御性兜底保持 fail-closed。
            return declineReply("state_conflict");
          }
          recordAgreementReceipt(negotiationId, agreement, ctx.identityVerified === true ? ctx.senderIdentity : "");
          const artifactPart: A2APart = { kind: "data", data: { agreement } };
          const message: A2AMessage = {
            role: "agent",
            parts: [{ kind: "text", text: "Agreement reached (nonbinding)." }],
            messageId: newMessageId(),
          };
          // 协商终态：conditional 不再需要（评审项 L3：此前永久累积）。
          conditionalByNegotiation.delete(negotiationId);
          quoteSources.delete(negotiationId);
          closedNegotiations.add(negotiationId);
          return {
            kind: "accepted",
            taskState: "completed",
            artifactParts: [artifactPart],
            message,
          };
        }
        case "withdraw":
        case "decline": {
          // review 2-2（A316 校准撤回）：handle 顶部已按 scope 统一推进相位
          //（actionToPhaseEvent → OFFER_OPEN→OPEN / 终态边），原发现「相位
          // 不推进」不成立；本分支**不再二次推进**（二次推进反而让合法
          // decline 在 OPEN 下得到 state_conflict）。scope=offer 只清
          // conditional；scope=negotiation 进终态集合。
          const scope = (envelope.payload as { scope?: string }).scope ?? "offer";
          conditionalByNegotiation.delete(negotiationId);
          quoteSources.delete(negotiationId);
          if (scope !== "offer") {
            closedNegotiations.add(negotiationId);
          }
          return textReply(`${envelope.action === "withdraw" ? "Withdrawn" : "Declined"} (scope=${scope}).`);
        }
        case "cancel":
          conditionalByNegotiation.delete(negotiationId);
          quoteSources.delete(negotiationId);
          closedNegotiations.add(negotiationId);
          await advancePhase(negotiationId, { type: "cancel" });
          return textReply("Negotiation cancelled.");
        default:
          return { kind: "declined", reasonCode: "unsupported_action" };
      }
      });
    },
  };
}
