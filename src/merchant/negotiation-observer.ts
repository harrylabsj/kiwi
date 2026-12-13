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
 * 会话旁观（只读投影，WP11）。
 *
 * 与 workbench-service.scanLedger 同一事实源（A2A ledger，`<dataDir>/a2a`），
 * 但按「旁观」需求展开为两个视图：
 *   - list：分页（offset cursor）、按最近落账时间倒序、状态过滤
 *     （active=非终态 / agreement=已达成 / all）；
 *   - timeline：按时间线列出双方消息（询价/报价/还价/澄清/非绑定协议…），
 *     含相位迁移与交接（人工）标记。
 *
 * 隐私与 fencing（与 workbench-service 同红线）：
 *   - 买家侧只出现协议层身份（A2A sender identity），绝不拼接/推断私密联系方式；
 *   - 商家私有策略值（底价/折扣明细）不进入任何返回值；出站报价仅给出
 *     「由本节点规则引擎生成」的溯源说明，conditional_offer 事件自带的
 *     policy_digest（规则内容摘要，非数值）按账本事实透出；
 *   - 金额/单价不进入任何返回值（规则数值属私有数据，A40-1 既有设计）；
 *     投影只回填 SKU 与数量等非金额事实；
 *   - 外部内容（买家问题 code、SKU 等）只作为数据返回；HTML 转义在页面层
 *     （page.ts esc()）完成，本层不产生 HTML。
 *
 * 账本不存在（目录为空/尚未创建）= 「没有磋商记录」，返回空列表；这与
 * workbench-service 的语义一致（ensureLedgerDir 会建目录，读取无副作用业务数据）。
 */

import { LedgerStore } from "../negotiation/ledger/index.js";
import { TERMINAL_PHASES } from "../negotiation/state/phase.js";
import { MerchantWorkbenchError } from "./workbench-service.js";

/** 状态过滤词表（与 intelligence getNegotiationDigest 的语义对齐）。 */
export const NEGOTIATION_STATUS_FILTERS = ["active", "agreement", "all"] as const;
export type NegotiationStatusFilter = (typeof NEGOTIATION_STATUS_FILTERS)[number];

export interface NegotiationListQuery {
  /** offset 游标（十进制字符串；上一页 next_cursor 原样回传）。 */
  cursor?: string;
  /** 页大小，clamp 1..100，缺省 20。 */
  limit?: number;
  status?: NegotiationStatusFilter;
}

/** 列表行（A2aNegotiationRow 超集：多一个 needs_attention）。 */
export interface NegotiationListViewItem {
  negotiation_id: string;
  phase: string;
  last_action: string;
  sku: string;
  quantity?: number;
  /** 隐私设计（A40-1）：金额不进旁观投影，本字段恒缺省，仅为 API 形状稳定保留。 */
  price_minor?: number;
  agreement: boolean;
  recorded_at: string;
  /** 非终态且最后一条消息是买家入站（等待商家回应）——运营上值得点开看。 */
  needs_attention: boolean;
}

export interface NegotiationListResult {
  total: number;
  items: NegotiationListViewItem[];
  next_cursor: string | null;
}

/** 时间线条目。kind=message 是双方消息；phase=相位迁移；handoff=人工交接事件。 */
export interface NegotiationTimelineEntry {
  at: string;
  kind: "message" | "phase" | "handoff";
  direction: "buyer" | "merchant" | null;
  action: string;
  /** 中文摘要（内容来自账本事实；转义在页面层）。 */
  summary: string;
  sku?: string;
  quantity?: number;
  /** 隐私设计（A40-1）：金额/币种不进旁观投影，恒缺省，仅为 API 形状稳定保留。 */
  unit_price_minor?: number;
  currency?: string;
  valid_until?: string;
  /** fulfillment_terms.delivery_before（报价时动态计算的交期承诺）。 */
  delivery_before?: string;
  /** 询价/澄清问题 code 原文（外部内容按数据透出；页面转义后展示）。 */
  questions?: string[];
  /**
   * 本步依据的规则溯源；null = 账本没有可依据的规则事实（页面显示「不可得」，
   * 不编造）。字符串只描述来源（如「本节点规则引擎自动生成」）或透出
   * conditional_offer 自带的 policy_digest，绝不含策略数值。
   */
  rule_summary: string | null;
  /** 该步是否把磋商带入人工处理（澄清等待 / 交接候选）。 */
  manual_review: boolean;
}

export interface NegotiationTimelineView {
  negotiation_id: string;
  phase: string;
  agreement: boolean;
  sku: string;
  quantity?: number;
  /** 隐私设计（A40-1）：金额不进旁观投影，本字段恒缺省，仅为 API 形状稳定保留。 */
  price_minor?: number;
  /** 协议层买家身份（验签身份；匿名模式下可能是回退地址——与账本事实一致）。 */
  buyer_ref: string;
  recorded_at: string;
  needs_attention: boolean;
  timeline: NegotiationTimelineEntry[];
}

/**
 * 店主（owner）投影：在默认投影之上补金额与公开话术。
 *
 * 与 `list()/timeline()` 分开成独立方法与独立类型，而不是给默认方法加
 * `owner?: boolean`：默认投影「金额恒缺省」是隐私不变量（A40-1），布尔开关
 * 会让任何调用方误开金额。独立方法只给本机 owner 面（runtime `/ops`）使用。
 */
export interface NegotiationOwnerListViewItem extends NegotiationListViewItem {
  /** 最近一条带价消息的单价（minor）；无价则缺省。 */
  price_minor?: number;
  currency?: string;
  /** 最近一条消息的公开话术（截断 1000 字符）。 */
  public_message?: string;
  last_event_digest: string;
  last_event_kind: string;
  last_inbound_action?: string;
}

export interface NegotiationOwnerListResult {
  total: number;
  items: NegotiationOwnerListViewItem[];
  next_cursor: string | null;
}

export interface NegotiationOwnerTimelineEntry extends NegotiationTimelineEntry {
  /** 最近一条消息的公开话术（截断 1000 字符）。 */
  public_message?: string;
  total_minor?: number;
}

export interface NegotiationOwnerTimelineView extends NegotiationTimelineView {
  /** 最近一条带价消息的币种。 */
  currency?: string;
  timeline: NegotiationOwnerTimelineEntry[];
}

export interface NegotiationObserver {
  list(query: NegotiationListQuery): NegotiationListResult;
  timeline(negotiationId: string): NegotiationTimelineView;
  /** 店主投影（含金额/public_message）；仅供本机 owner 面调用。 */
  listOwner(query: NegotiationListQuery): NegotiationOwnerListResult;
  timelineOwner(negotiationId: string): NegotiationOwnerTimelineView;
}

export interface NegotiationObserverOptions {
  /** ledger 根目录（与 workbench-service a2aLedgerDir 同值：`<dataDir>/a2a`）。 */
  ledgerDir: string;
  now?: () => string;
}

/**
 * KNP wire envelope 的最小形状（摘要提取用；未知字段一律忽略）。
 *
 * 账本里的 `wire_payload` 是 KNP/1.0 envelope（`finalizeEnvelope` 产物；入站
 * 在 `validatePayloadForAction` 强制 `payload.type === action` 通过后才落账），
 * 因此 payload 是**扁平判别联合**：rfq 的明细行在 `payload.items`，offer-like
 * 的条款在 `payload.terms` / `payload.proposed_terms` / `payload.base_terms`。
 * 本投影初版（WP11）误按「按动作名再嵌套一层」的形状读取（如
 * `payload.offer.terms`），该形状会被入站校验拒绝、不可能出现在真实账本里，
 * 导致旁观 SKU/数量恒为空（A40-1 根因）。
 */
type WirePayload = {
  action?: string;
  created_at?: string;
  /** 双方的人类可读话术（envelope 顶层；owner 投影才透出）。 */
  public_message?: string;
  payload?: {
    type?: string;
    subject?: { sku?: string };
    /** rfq（§10）：RFQ 明细行。 */
    items?: TermsItem[];
    /** offer（§11）/counter_offer（§12）/conditional_offer（§13）的条款。 */
    terms?: TermsShape;
    proposed_terms?: TermsShape;
    base_terms?: TermsShape;
    /** inquiry（code）/clarification（field）的问题。 */
    questions?: Array<{ code?: string; field?: string }>;
    /** conditional_offer 的 Kiwi 扩展：规则内容摘要（非数值）。 */
    policy_digest?: string;
  };
};

type TermsItem = {
  sku?: string;
  quantity?: { value?: number };
  unit_price?: { amount_minor?: number | string; currency?: string };
};

type TermsShape = {
  items?: TermsItem[];
  fulfillment_terms?: { delivery_before?: string };
  valid_until?: string;
};

/** 出站 offer-like 消息的规则溯源说明（不含策略数值——红线 6 / workbench-service 白名单）。 */
const AUTO_QUOTE_RULE_SUMMARY = "本节点报价规则引擎自动生成（规则数值属私有数据，不在旁观视图展示）";

const ACTION_LABELS: Readonly<Record<string, string>> = {
  inquiry: "询价",
  rfq: "询价（含明细）",
  offer: "报价",
  counter_offer: "还价",
  conditional_offer: "条件报价",
  clarification: "澄清请求",
  clarification_response: "澄清答复",
  accept_nonbinding: "接受非绑定协议",
  decline: "婉拒",
  withdraw: "撤回",
  cancel: "取消",
};

function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

function termsOf(wire: WirePayload | undefined): TermsShape | undefined {
  const payload = wire?.payload;
  if (payload === undefined) return undefined;
  switch (payload.type) {
    case "offer":
      return payload.terms;
    case "counter_offer":
      return payload.proposed_terms;
    case "conditional_offer":
      return payload.base_terms;
    default:
      return undefined;
  }
}

function firstItem(terms: TermsShape | undefined): TermsItem | undefined {
  return terms?.items?.[0];
}

/** 首个明细行：rfq 直接给 items；offer-like 从 terms 取。 */
function firstLineItem(wire: WirePayload | undefined): TermsItem | undefined {
  if(wire?.payload?.type==="inquiry"){
    const sku=wire.payload.subject?.sku;
    if(typeof sku==="string"&&sku.trim()&&sku.trim().length<=256&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku.trim()))
      return {sku:sku.trim()};
  }
  if (wire?.payload?.type === "rfq") return wire.payload.items?.[0];
  return firstItem(termsOf(wire));
}

/** 单条磋商的账本扫描结果（列表行与时间线共用一趟遍历）。 */
interface NegotiationFacts {
  row: NegotiationListViewItem;
  ownerRow: NegotiationOwnerListViewItem;
  buyerRef: string;
  timeline: NegotiationTimelineEntry[];
  ownerTimeline: NegotiationOwnerTimelineEntry[];
}

/** owner 投影的金额只接受安全整数或纯十进制字符串；其余（float/负数/科学计数）忽略。 */
function parseMinorAmount(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** public_message 来自外部，按纯文本截断；空串视为缺省。 */
function clipPublicMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text === "") return undefined;
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

/** 默认投影：绝不带出金额、币种与 public_message（A40-1）。 */
function toPublicEntry(entry: NegotiationOwnerTimelineEntry): NegotiationTimelineEntry {
  return {
    at: entry.at,
    kind: entry.kind,
    direction: entry.direction,
    action: entry.action,
    summary: entry.summary,
    ...(entry.sku !== undefined ? { sku: entry.sku } : {}),
    ...(entry.quantity !== undefined ? { quantity: entry.quantity } : {}),
    ...(entry.valid_until !== undefined ? { valid_until: entry.valid_until } : {}),
    ...(entry.delivery_before !== undefined ? { delivery_before: entry.delivery_before } : {}),
    ...(entry.questions !== undefined ? { questions: entry.questions } : {}),
    rule_summary: entry.rule_summary,
    manual_review: entry.manual_review,
  };
}

function scanNegotiation(
  ledger: LedgerStore,
  negotiationId: string,
): NegotiationFacts | undefined {
  const events = ledger.events(negotiationId).map((event) => ledger.resolvePayload(event));
  if (events.length === 0) return undefined;
  const row: NegotiationListViewItem = {
    negotiation_id: negotiationId,
    phase: "OPEN",
    last_action: "",
    sku: "",
    agreement: false,
    recorded_at: "",
    needs_attention: false,
  };
  let buyerRef = "";
  let lastInboundAt = "";
  let lastInboundAction = "";
  let lastOutboundAt = "";
  let lastPriceMinor: number | undefined;
  let lastCurrency: string | undefined;
  let lastPublicMessage: string | undefined;
  const timeline: NegotiationOwnerTimelineEntry[] = [];
  for (const event of events) {
    if (event.recorded_at > row.recorded_at) row.recorded_at = event.recorded_at;
    if (event.identity.counterparty_identity !== "") buyerRef = event.identity.counterparty_identity;
    if (event.state_transition?.to_phase !== undefined) {
      row.phase = event.state_transition.to_phase;
      if (row.phase === "AGREEMENT_REACHED") row.agreement = true;
      timeline.push({
        // 用消息/事件的 occurred_at 排序：inbound 事件是在商家回复之后
        // 才落账的，用 recorded_at 会把「买方还价」显示在它触发的
        // 「商家条件报价」之后（2026-10-30 保温杯会话的 143.10 错觉）。
        at: event.occurred_at,
        kind: "phase",
        direction: null,
        action: `phase→${event.state_transition.to_phase}`,
        summary: `磋商进入相位 ${event.state_transition.to_phase}`,
        rule_summary: null,
        manual_review: event.state_transition.to_phase === "AWAITING_CLARIFICATION",
      });
    }
    if (event.event_kind === "handoff_candidate_created") {
      timeline.push({
        at: event.occurred_at,
        kind: "handoff",
        direction: null,
        action: "handoff_candidate_created",
        summary: "生成交接候选，等待商家人工处理",
        rule_summary: null,
        manual_review: true,
      });
    }
    if (event.event_kind !== "message_sent" && event.event_kind !== "message_received") continue;
    const inbound = event.event_kind === "message_received";
    const wire = event.wire_payload as WirePayload | undefined;
    const action = wire?.action ?? "";
    if (action !== "") row.last_action = action;
    const terms = termsOf(wire);
    const item = firstLineItem(wire);
    // owner 投影：金额只从协议条款取，非法值忽略；默认投影在 toPublicEntry 中剥离。
    const unitPriceMinor = parseMinorAmount(item?.unit_price?.amount_minor);
    const currency =
      typeof item?.unit_price?.currency === "string" && /^[A-Z]{3}$/.test(item.unit_price.currency)
        ? item.unit_price.currency
        : undefined;
    const publicMessage = clipPublicMessage(wire?.public_message);
    if (unitPriceMinor !== undefined) {
      lastPriceMinor = unitPriceMinor;
      if (currency !== undefined) lastCurrency = currency;
    }
    if (publicMessage !== undefined) lastPublicMessage = publicMessage;
    const quantityValue = item?.quantity?.value;
    const totalMinor =
      unitPriceMinor !== undefined &&
      quantityValue !== undefined &&
      Number.isSafeInteger(unitPriceMinor * quantityValue)
        ? unitPriceMinor * quantityValue
        : undefined;
    if (item?.sku !== undefined && item.sku !== "") {
      if(row.sku !== item.sku) delete row.quantity;
      row.sku = item.sku;
      if (item.quantity?.value !== undefined) row.quantity = item.quantity.value;
      // 单价/金额按既有隐私设计不进旁观投影（规则数值属私有数据，A40-1）：
      // 只回填 SKU 与数量，绝不回填价格。
    }
    if (inbound) {
      lastInboundAt = event.occurred_at;
      lastInboundAction = action;
    } else if (event.occurred_at >= lastOutboundAt) {
      lastOutboundAt = event.occurred_at;
    }
    const questionCodes: string[] = [];
    const questions = wire?.payload?.questions;
    if (questions !== undefined) {
      for (const question of questions) {
        // inquiry 的问题用 code，clarification 的问题用 field；两者都是
        // 外部内容原文，按数据透出（页面层转义）。
        const token = question?.code ?? question?.field;
        if (typeof token === "string" && token !== "") {
          questionCodes.push(token);
        }
      }
    }
    const summaryParts: string[] = [actionLabel(action)];
    if (item?.sku !== undefined && item.sku !== "") {
      summaryParts.push(`SKU ${item.sku}`);
      if (item.quantity?.value !== undefined) summaryParts.push(`数量 ${item.quantity.value}`);
    }
    if (questionCodes.length > 0) {
      summaryParts.push(`问题 ${questionCodes.length} 条（${questionCodes.slice(0, 3).join("；")}）`);
    }
    timeline.push({
      at: event.occurred_at,
      kind: "message",
      direction: inbound ? "buyer" : "merchant",
      action,
      summary: summaryParts.join("，"),
      ...(questionCodes.length > 0 ? { questions: questionCodes } : {}),
      ...(item?.sku !== undefined && item.sku !== "" ? { sku: item.sku } : {}),
      ...(item?.quantity?.value !== undefined ? { quantity: item.quantity.value } : {}),
      // 金额只存在于 owner 投影；默认投影由 toPublicEntry 剥离（A40-1）。
      ...(unitPriceMinor !== undefined ? { unit_price_minor: unitPriceMinor } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(totalMinor !== undefined ? { total_minor: totalMinor } : {}),
      ...(publicMessage !== undefined ? { public_message: publicMessage } : {}),
      ...(terms?.valid_until !== undefined ? { valid_until: terms.valid_until } : {}),
      ...(terms?.fulfillment_terms?.delivery_before !== undefined
        ? { delivery_before: terms.fulfillment_terms.delivery_before }
        : {}),
      rule_summary: !inbound && ["offer", "counter_offer", "conditional_offer"].includes(action)
        ? wire?.payload?.policy_digest !== undefined
          ? `规则引擎自动生成（policy_digest ${wire.payload.policy_digest}）`
          : AUTO_QUOTE_RULE_SUMMARY
        : null,
      manual_review: false,
    });
  }
  timeline.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const awaitingMerchant =
    lastInboundAt !== "" &&
    lastInboundAt > lastOutboundAt &&
    ["offer", "counter_offer", "clarification"].includes(lastInboundAction);
  row.needs_attention =
    !(TERMINAL_PHASES as readonly string[]).includes(row.phase) && awaitingMerchant;
  // 人工标记回填：把磋商带入 AWAITING_CLARIFICATION 的那条买家消息（其后
  // 首条出站澄清答复之前的最后一条入站消息）标记 manual_review。
  let pendingHuman = false;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i] ?? timeline.at(i);
    if (entry === undefined) continue;
    if (entry.kind === "phase" && entry.action === "phase→AWAITING_CLARIFICATION") {
      pendingHuman = true;
      continue;
    }
    if (entry.kind === "message" && entry.direction === "merchant") pendingHuman = false;
    if (pendingHuman && entry.kind === "message" && entry.direction === "buyer") {
      entry.manual_review = true;
      pendingHuman = false;
    }
  }
  const lastEvent = events.at(-1);
  const ownerRow: NegotiationOwnerListViewItem = {
    ...row,
    ...(lastPriceMinor !== undefined ? { price_minor: lastPriceMinor } : {}),
    ...(lastCurrency !== undefined ? { currency: lastCurrency } : {}),
    ...(lastPublicMessage !== undefined ? { public_message: lastPublicMessage } : {}),
    last_event_digest: lastEvent?.event_digest ?? "",
    last_event_kind: lastEvent?.event_kind ?? "",
    ...(lastInboundAction !== "" ? { last_inbound_action: lastInboundAction } : {}),
  };
  return {
    row,
    ownerRow,
    buyerRef,
    timeline: timeline.map(toPublicEntry),
    ownerTimeline: timeline,
  };
}

export function createNegotiationObserver(options: NegotiationObserverOptions): NegotiationObserver & {
  snapshot(status:NegotiationStatusFilter):NegotiationListViewItem[];
} {
  const ledgerDir = options.ledgerDir;

  const loadLedger = (): LedgerStore => {
    try {
      return new LedgerStore({ dir: ledgerDir });
    } catch (err) {
      throw new MerchantWorkbenchError(
        "unavailable",
        `磋商账本不可读：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const parseQuery = (
    query: NegotiationListQuery,
  ): { status: NegotiationStatusFilter; limit: number; offset: number } => {
    const status = query.status ?? "all";
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 20) || 20, 1), 100);
    const offset = query.cursor !== undefined ? Number.parseInt(query.cursor, 10) : 0;
    if (query.cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
      throw new MerchantWorkbenchError("validation", "negotiation cursor 必须是非负整数");
    }
    return { status, limit, offset };
  };

  // 审查 P2：旁观投影每次请求全量重扫账本，被 watch 10s 轮询放大。
  // 1s TTL 缓存按状态过滤后的列表（可接受的看板新鲜度），写入路径不受影响。
  const factsCache = new Map<string, { at: number; facts: NegotiationFacts[] }>();

  const collectFacts = (
    ledger: LedgerStore,
    status: NegotiationStatusFilter,
  ): NegotiationFacts[] => {
    const facts: NegotiationFacts[] = [];
    for (const negotiationId of ledger.listNegotiations()) {
      const scanned = scanNegotiation(ledger, negotiationId);
      if (scanned === undefined) continue;
      if (status === "active" && (TERMINAL_PHASES as readonly string[]).includes(scanned.row.phase)) {
        continue;
      }
      if (status === "agreement" && !scanned.row.agreement) continue;
      facts.push(scanned);
    }
    facts.sort((a, b) =>
      a.row.recorded_at > b.row.recorded_at ? -1 : a.row.recorded_at < b.row.recorded_at ? 1 : 0,
    );
    factsCache.set(status, { at: Date.now(), facts });
    return facts;
  };

  const collectFactsCached = (
    ledger: LedgerStore,
    status: NegotiationStatusFilter,
  ): NegotiationFacts[] => {
    const cached = factsCache.get(status);
    if (cached !== undefined && Date.now() - cached.at < 1000) return cached.facts;
    return collectFacts(ledger, status);
  };

  const loadOne = (negotiationId: string): NegotiationFacts => {
    const id = String(negotiationId ?? "").trim();
    if (id === "") throw new MerchantWorkbenchError("validation", "negotiation_id 不能为空");
    const scanned = scanNegotiation(loadLedger(), id);
    if (scanned === undefined) {
      throw new MerchantWorkbenchError("not_found", `未找到磋商 ${id}`);
    }
    return scanned;
  };

  const baseTimeline = (id: string, scanned: NegotiationFacts): NegotiationTimelineView => ({
    negotiation_id: id,
    phase: scanned.row.phase,
    agreement: scanned.row.agreement,
    sku: scanned.row.sku,
    ...(scanned.row.quantity !== undefined ? { quantity: scanned.row.quantity } : {}),
    ...(scanned.row.price_minor !== undefined ? { price_minor: scanned.row.price_minor } : {}),
    buyer_ref: scanned.buyerRef,
    recorded_at: scanned.row.recorded_at,
    needs_attention: scanned.row.needs_attention,
    timeline: scanned.timeline,
  });

  return {
    // A continuation must see current rows, even inside the polling cache interval.
    snapshot(status) {
      return collectFacts(loadLedger(),status).map(fact => fact.row);
    },
    list(query: NegotiationListQuery): NegotiationListResult {
      const { status, limit, offset } = parseQuery(query);
      const facts = collectFactsCached(loadLedger(), status);
      return {
        total: facts.length,
        items: facts.slice(offset, offset + limit).map((fact) => fact.row),
        next_cursor: offset + limit < facts.length ? String(offset + limit) : null,
      };
    },
    listOwner(query: NegotiationListQuery): NegotiationOwnerListResult {
      const { status, limit, offset } = parseQuery(query);
      const facts = collectFactsCached(loadLedger(), status);
      return {
        total: facts.length,
        items: facts.slice(offset, offset + limit).map((fact) => fact.ownerRow),
        next_cursor: offset + limit < facts.length ? String(offset + limit) : null,
      };
    },
    timeline(negotiationId: string): NegotiationTimelineView {
      const id = String(negotiationId ?? "").trim();
      return baseTimeline(id, loadOne(id));
    },
    timelineOwner(negotiationId: string): NegotiationOwnerTimelineView {
      const id = String(negotiationId ?? "").trim();
      const scanned = loadOne(id);
      return {
        ...baseTimeline(id, scanned),
        ...(scanned.ownerRow.currency !== undefined ? { currency: scanned.ownerRow.currency } : {}),
        ...(scanned.ownerRow.price_minor !== undefined
          ? { price_minor: scanned.ownerRow.price_minor }
          : {}),
        // 单场时间线上限 500 条，避免异常长账本撑爆代理响应。
        timeline: scanned.ownerTimeline.slice(-500),
      };
    },
  };
}
