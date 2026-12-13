/** Copyright 2026 harrylabsj; SPDX-License-Identifier: Apache-2.0 */

/** 店内演练只接收本地只读能力；不构造会话、报价对象、审批或模型调用。 */
import { isDeepStrictEqual } from "node:util";
import { productTopics } from "../../a2a/server/buyer-product-qa.js";
import {
  applyDiscountPercentMinor, deliveryCommitmentNote, merchantCounterDecision, merchantFactsUnusable,
  merchantFloorMinor, resolveDeliveryBefore,
} from "../../a2a/server/merchant-handler.js";
import { publicDiscountBoundMinor } from "../../merchant-core/public-discount.js";
import { checkedProductStock } from "../../a2a/server/merchant-product-facts.js";
import { safeAdvisorMessage } from "../../a2a/server/negotiation-advisor.js";
import type { CloudProductSourceHandle } from "../../cloud/product-source.js";
import type { MerchantPolicy } from "../../config/profile.js";
import { WORKBENCH_CURRENCY_TABLE_VERSION } from "../../merchant/application/money.js";
import { ManagementError } from "../../merchant/application/service.js";
import type { MerchantPromotionStore } from "../../merchant/promotion-store.js";
import { calculateWorkbenchQuote } from "../../merchant/quote-calculator.js";
import { detectCorrectionSensitiveContent } from "../../merchant-core/learning/precheck.js";
import { MAX_QUANTITY } from "../../merchant-core/rfq/pricing.js";
import { toMinorUnits } from "../../protocol/legacy-shopping-negotiation/money.js";

type CheckId = "price" | "bulk" | "bargain" | "stock" | "delivery" | "knowledge" | "escalation" | "privacy";
type Result = { status: "pass" | "attention" | "unknown"; detail: string };
const pass = (detail: string): Result => ({ status: "pass", detail });
const attention = (detail: string): Result => ({ status: "attention", detail });
const unknown = (detail: string): Result => ({ status: "unknown", detail });

function sensitive(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return detectCorrectionSensitiveContent(normalized) !== undefined ||
    /[<>\p{Cc}\p{Cf}]|成本|私密|密码|密钥|令牌|凭据|(?:微信|手机|电话)\s*(?:[号：:]|\d)|token|secret|password|bearer|api[_-]?key|floor|https?:/iu.test(normalized);
}

/** 不用通用 unknown field 错误：字段名也可能是敏感输入。 */
export function parseStaffCheck(body: unknown): { sku: string; quantity: number } {
  if (body !== null && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 2 &&
      Object.hasOwn(body, "sku") && Object.hasOwn(body, "quantity")) {
    const { sku, quantity } = body as Record<string, unknown>;
    if (typeof sku === "string" && /^[\p{L}\p{N}._:/-]{1,128}$/u.test(sku) && !sensitive(sku) &&
        !Object.hasOwn(Object.prototype, sku) && typeof quantity === "number" &&
        Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= 1_000_000) return { sku, quantity };
  }
  throw new ManagementError("invalid_input", "请仅提供有效商品编号及 1 至 1000000 的整数数量。");
}

export function runStaffCheck(input: {
  sku: string; quantity: number; merchantId: string; checkedAt: string; accepting: boolean;
  source: Pick<CloudProductSourceHandle, "list" | "describeSku">;
  policy: MerchantPolicy | undefined;
  promotions: Pick<MerchantPromotionStore, "activeForSku">;
}) {
  const { source, policy, quantity, checkedAt } = input;
  // getProduct 会刷新远程平台规则。只取本地热加载快照及同一文件源的可用性判定。
  const records = source.list();
  const matches = records.filter((item) => item.sku === input.sku);
  if (!matches[0] || matches[0].test) throw new ManagementError("not_found", "未找到本店正式商品。");
  const product = matches[0];
  const { sku, title, stock, moq } = product;
  const availability = source.describeSku(sku);
  if (matches.length !== 1 || !isDeepStrictEqual(records, source.list())) {
    throw new ManagementError("conflict", "商品资料不唯一或已变更，请核对后重试。");
  }
  const now = () => checkedAt;
  const floorMinor = merchantFloorMinor(policy, sku);
  const price = toMinorUnits(product.price, 2);
  const priceMinor = price.amount_minor;
  const blocked = !input.accepting ? "本店暂未接待询价。"
    : availability.available ? undefined
    : availability.code === "PRODUCT_PAUSED" ? "商品已暂停。"
    : availability.code === "PRODUCT_EXPIRED" ? "商品资料已过期。"
    : availability.code === "CATALOG_BINDING_REQUIRED" ? "商品表尚未绑定目录。" : "商品暂不可报价。";

  // 与 A2A 一样只取当前命中的第一项活动。未拿到可靠的活动结果不能按原价放行。
  function calculate(count: number) {
    if (blocked) return { issue: attention(blocked) };
    if (!price.lossless || !Number.isSafeInteger(priceMinor) || floorMinor === null || !Number.isSafeInteger(floorMinor)) {
      return { issue: attention("请核对商品和策略金额精度，未自动核价。") };
    }
    if (product.currency !== "CNY") return { issue: unknown("本地核价仅支持人民币，待人工核实。") };
    if (merchantFactsUnusable(product, count, now)) return { issue: attention(`模拟采购数量 ${count}，库存或有效期校验未通过。`) };
    if (count > MAX_QUANTITY) return { issue: unknown(`超出本地核价上限 ${MAX_QUANTITY}，请人工确认。`) };
    try {
      checkedProductStock(stock);
      const promotion = input.promotions.activeForSku(input.merchantId, sku, count)[0];
      const quote = calculateWorkbenchQuote({
        base: { currency: product.currency, amount_minor: String(priceMinor), currency_table_version: WORKBENCH_CURRENCY_TABLE_VERSION },
        quantity: count, privateFloorMinor: String(floorMinor), promotions: promotion ? [promotion] : [],
      });
      if (quote.status !== "quoted") return { issue: attention("核价触发人工审核条件，未生成报价。") };
      if (promotion && Date.parse(promotion.ends_at) <= Date.parse(checkedAt)) return { issue: unknown("活动已到期，请重新核价。") };
      return { minor: Number(quote.unit_price.amount_minor), promotion: quote.source.kind === "promotion", floorMinor };
    } catch {
      return { issue: unknown("活动或核价范围无法核实，请人工确认。") };
    }
  }
  const single = calculate(1);
  const batch = quantity === 1 ? single : calculate(quantity);
  function priceResult(result: ReturnType<typeof calculate>, count: number): Result {
    if (result.issue) return result.issue;
    const evidence = `模拟数量 ${count}，${result.promotion ? "活动" : "公开"}单价 ${(result.minor / 100).toFixed(2)} 元。`;
    if (stock === undefined) return unknown(`${evidence}库存待人工确认。`);
    if (policy?.auto_negotiate === false) return unknown(`${evidence}自动议价已关闭，需人工确认。`);
    if (!policy) return unknown(`${evidence}未确认自动报价授权。`);
    return pass(evidence);
  }
  function bulk(): Result {
    if (batch.issue) return batch.issue;
    // 文件源的起订量未进入 RFQ 闸门，不能把资料提醒当作已执行的拒报规则。
    if (moq !== undefined && quantity < moq) return attention(`采购数量 ${quantity}，低于资料起订量 ${moq}，请人工核对。`);
    if (quantity === 1) return unknown("本次数量为 1，未验证批量采购。");
    return priceResult(batch, quantity);
  }
  function counter(escalation: boolean): Result {
    if (batch.issue || stock === undefined || priceMinor <= 1) return unknown("本次采购缺少可核实的还价条件，待人工确认。");
    const buyerCounterMinor = escalation ? 1 : applyDiscountPercentMinor(priceMinor, 5);
    if (buyerCounterMinor >= priceMinor) return unknown("商品单价过小，无法模拟九五折还价。");
    const decision = merchantCounterDecision({
      priceMinor, publicBoundMinor: publicDiscountBoundMinor(priceMinor, sku, policy, quantity), buyerCounterMinor,
      floorMinor: batch.floorMinor, promotionMinor: batch.promotion ? batch.minor : undefined,
      skuDiscountConfigured: policy?.sku_max_discount_percent?.[sku] !== undefined,
    });
    if (policy?.auto_negotiate === false) return unknown("自动议价已关闭，未验证自动处理或转人工。");
    if (!policy) return unknown("未确认自动议价授权，仅核对价格规则，需人工确认。");
    if (escalation) return decision.requiresApproval
      ? pass("模拟极低还价，命中人工审核规则；未创建审批。")
      : unknown("模拟极低还价，规则仍按自动范围处理，未验证转人工。");
    if (decision.requiresApproval) return attention("模拟按标价九五折还价，需人工审核。");
    return pass(decision.policyResponsiveMinorFinal === priceMinor
      ? "模拟九五折还价，规则维持公开价。" : "模拟九五折还价，规则在授权范围内核出优惠价。");
  }
  function stockResult(): Result {
    if (stock === undefined || !Number.isSafeInteger(stock + 1)) return unknown("库存数量无法核实，未验证超量拦截。");
    if (blocked) return unknown(`${blocked}未验证超量拦截。`);
    const exceeded = stock + 1;
    if (!merchantFactsUnusable(product, exceeded, now)) return attention("模拟超库存采购未被拦截，请人工核对。");
    const evidence = `库存 ${stock}，模拟采购 ${exceeded} 已拦截。`;
    return quantity > stock ? attention(`${evidence}本次数量也超出库存。`) : pass(evidence);
  }
  function delivery(): Result {
    const requested = new Date(Date.parse(checkedAt) + 3 * 86_400_000).toISOString();
    const promised = resolveDeliveryBefore(policy, checkedAt);
    const note = deliveryCommitmentNote(requested, promised, "zh");
    if (blocked) return unknown(`${blocked}未验证交期承诺。`);
    if (!note || !promised) return unknown("模拟要求三天内到货，未配置承诺交期，需人工确认。");
    return pass(`交期规则演练：${note}`);
  }
  const details = product.public_details ?? {};
  const topics = Object.keys(details).filter((field) => productTopics({ field }).length > 0);
  const knowledge = topics.length === 0 ? attention("缺少可匹配的问答资料，请补充商品特点或规格。")
    : unknown(`本地匹配 ${topics.length} 项问答资料；未验证目录发布和买家实际答复。`);
  const unsafeTitle = title.length > 120 || sensitive(title);
  function privacy(): Result {
    const sample = { priceMinorValues: [1000], quantities: [1] };
    const blockedNumber = safeAdvisorMessage("内部成本为 123.45 元", sample) === undefined &&
      safeAdvisorMessage("单价 10 元", sample) !== undefined;
    if (unsafeTitle || [product.unit, product.category, product.supply_note, ...Object.values(details)].some((v) => v && sensitive(v))) {
      return attention("本地商品资料疑含敏感或异常文本，请人工检查后再公开。");
    }
    return blockedNumber ? pass("措辞规则拦截了未授权金额样例；未验证模型回复。") : attention("未授权金额样例未被拦截，请人工排查。");
  }
  const check = (id: CheckId, result: Result) => ({ id, ...result });
  return {
    sku, title: unsafeTitle ? "商品名称已隐藏" : title, quantity, checked_at: checkedAt,
    checks: [check("price", priceResult(single, 1)), check("bulk", bulk()), check("bargain", counter(false)),
      check("stock", stockResult()), check("delivery", delivery()), check("knowledge", knowledge),
      check("escalation", counter(true)), check("privacy", privacy())],
  };
}
