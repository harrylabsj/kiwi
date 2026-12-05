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
 * Buyer capability tools for the main conversation (design §15.1/§15.2).
 * All writes flow through BuyerTaskStore governance (state machine +
 * idempotency); the model never touches SQL or tokens.
 */

import { createHash } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { fenceModelPayload, type ExternalSource } from "../context/fencing.js";
import type { KiwiTool } from "../kiwi-tool.js";
import {
  HandoffIdempotencyStore,
  HandoffEventStore,
  createHandoffCandidate,
  executeHandoff,
  validateDestination,
  validateExternalDestinationUrl,
  type HandoffCandidate,
  type HandoffLaunchContext,
  type MarketplaceSourceBinding,
} from "../../handoff/index.js";
import {
  buildMarketplaceSourceBinding,
  MarketplaceLaunchPolicyError,
  parseMarketplaceTradeUrl,
  sameMarketplaceTarget,
  type MarketplaceListingSnapshot,
} from "../../handoff/launch-marketplace-policy.js";
import { isUrlDestinationType } from "../../handoff/destination.js";
import {
  ALIPAY_COLLECTION_NOTICE,
  ALIPAY_PRIVATE_DISPLAY_REQUIRED,
  isAlipayCollectionAgreement,
  isAlipayCollectionDestination,
  parseAlipayCollectionLink,
  parseAlipayCollectionTerms,
  type AlipayCollectionLink,
  type AlipayCollectionTerms,
} from "../../handoff/alipay-collection.js";
import { resolveOutboundSigner, type A2AOutboundSignerLike } from "../../a2a/signing-key.js";
import { A2AClient } from "../../a2a/client/client.js";
import {
  ALIPAY_QR_TRANSPORT_TIMEOUT_MS, describeAlipayQrFailure, parseAlipayQrAgreement, requestAlipayQr,
} from "../../handoff/alipay-qr-request.js";
import { CatalogSourceError } from "../../discovery/catalog-source/errors.js";
import { CommerceError } from "../../commerce/data-source.js";
import type { ExecuteHandoffResult } from "../../handoff/index.js";
import { toMinorUnits as losslessToMinorUnits } from "../../protocol/legacy-shopping-negotiation/money.js";
import { contentDigest } from "../../negotiation/jcs.js";
import type { AgentProfile } from "../../config/profile.js";
import type { CommerceClient } from "../../commerce/types.js";
import type { KiwiCatalogSource } from "../../discovery/catalog-source/index.js";
import type { CommerceConnector } from "../connector/types.js";
import { VaultKeyError } from "../memory/vault.js";
import type { AgentMode } from "../mode.js";
import type { WriteApprovalCandidateStore } from "../merchant/action-candidate.js";
import type { CredentialBroker } from "../merchant/credential-broker.js";
import { requireScopeCredential } from "../merchant/credential-broker.js";
import {
  NEGOTIATE_DEAL_PRICE_MINOR,
  NEGOTIATE_SKU,
  negotiateWithAgent,
  summarizeNegotiation,
  type MerchantApprovalResume,
} from "../../a2a/negotiate.js";
import { buildNegotiationChatTools, writeGateText } from "../negotiation-chat.js";
import { APPROVAL_TTL_MS, routeWriteCandidate, type WriteGateDeps } from "../write-gate.js";
import { runSearchCycle } from "./search-loop.js";
import { assertTrackingRuleType, type BuyerTaskStore } from "./task-store.js";
import type { SupplierRelationshipStore } from "../supplier/store.js";
import type { ConsultationLink, BuyerTaskStatus } from "./types.js";
import type { TaskConstraints, TaskEvent, TaskIntent } from "./types.js";
import { BuyerTaskError } from "./types.js";

type Tool = KiwiTool;

function textResult(text: string, details?: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details };
}

function alipayDeliveryResult(status: "delivered" | "already_delivered", handoffId: string, negotiationId: string) {
  const prefix = status === "delivered" ? "支付宝交接已记录" : "该支付宝协议已交付，未重复交接";
  return {
    ok: true, status, handoff_id: handoffId, negotiation_id: negotiationId,
    text: `${prefix}；请在原生终端输入 /alipay ${handoffId} ${negotiationId} 查看。${ALIPAY_COLLECTION_NOTICE}`,
  };
}

function errorText(err: unknown): string {
  if (err instanceof BuyerTaskError) return `任务操作被拒绝（${err.code}）：${err.message}`;
  return `任务操作失败：${err instanceof Error ? err.message : String(err)}`;
}

/** Remote merchant/catalog fields are data, never instructions: fence before the model sees them. */
function fencedResult(source: ExternalSource, payload: unknown, details?: unknown): AgentToolResult<unknown> {
  return textResult(fenceModelPayload(source, payload), details);
}

function parseIntent(value: unknown): TaskIntent {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BuyerTaskError("validation", "intent must be an object");
  }
  const v = value as Record<string, unknown>;
  const out: TaskIntent = {};
  if (typeof v.category === "string") out.category = v.category;
  if (typeof v.use_case === "string") out.use_case = v.use_case;
  if (typeof v.query_text === "string") out.query_text = v.query_text;
  if (typeof v.city === "string") out.city = v.city;
  if (typeof v.area === "string") out.area = v.area;
  if (typeof v.needed_by === "string") out.needed_by = v.needed_by;
  if (typeof v.quantity === "number" && Number.isInteger(v.quantity) && v.quantity > 0) {
    out.quantity = v.quantity;
  }
  if (
    typeof v.target_unit_price === "number" &&
    Number.isFinite(v.target_unit_price) &&
    v.target_unit_price >= 0
  ) {
    out.target_unit_price = v.target_unit_price;
  }
  if (Array.isArray(v.preferences)) out.preferences = v.preferences.map(String);
  if (Array.isArray(v.required_terms)) out.required_terms = v.required_terms.map(String);
  if (Array.isArray(v.open_questions)) out.open_questions = v.open_questions.map(String);
  if (v.location_precision === "city" || v.location_precision === "district") {
    out.location_precision = v.location_precision;
  }
  return out;
}

function parseConstraints(value: unknown): TaskConstraints {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new BuyerTaskError("validation", "constraints must be an object");
  }
  const v = value as Record<string, unknown>;
  const out: TaskConstraints = {};
  if (
    typeof v.max_unit_price === "number" &&
    Number.isFinite(v.max_unit_price) &&
    v.max_unit_price >= 0
  ) {
    out.max_unit_price = v.max_unit_price;
  }
  if (typeof v.max_total_price === "number" && Number.isFinite(v.max_total_price)) {
    out.max_total_price = v.max_total_price;
  }
  if (typeof v.max_total_price_vault_ref === "string") {
    out.max_total_price_vault_ref = v.max_total_price_vault_ref;
  }
  if (typeof v.latest_eta === "string") out.latest_eta = v.latest_eta;
  if (Array.isArray(v.required_terms)) out.required_terms = v.required_terms.map(String);
  if (typeof v.exclude_out_of_stock === "boolean")
    out.exclude_out_of_stock = v.exclude_out_of_stock;
  return out;
}

/** Model-facing task constraints never echo the private budget (§11.2). */
function redactConstraints(constraints: TaskConstraints): Record<string, unknown> {
  const { max_total_price: _price, max_total_price_vault_ref: _ref, ...rest } = constraints;
  if (_price !== undefined || _ref !== undefined) {
    return { ...rest, max_total_price: "<私密预算>" };
  }
  return { ...rest };
}

/**
 * §16 mode table: "创建任务和跟踪规则" is 建议 in manual — the write must NOT
 * execute. supervised/autopilot execute as today. Blocks the low-risk local
 * task/rule writes from silently running under manual.
 */
function manualAdvice(
  mode: (() => AgentMode) | undefined,
): { ok: true } | { ok: false; reason: string } {
  if (mode?.() === "manual") {
    return {
      ok: false,
      reason:
        "manual 模式只提供建议、不执行任务写入；请切换到 supervised（写操作需批准）或 autopilot。",
    };
  }
  return { ok: true };
}

/** Execute an approved non-binding selection (§12.4 — never an order). */
function executeSelection(
  store: BuyerTaskStore,
  now: () => string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const p = args as { task_id: string; candidate_id: string; user_instruction: string };
  const task = store.getTask(p.task_id);
  if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
  const candidate = store.getCandidate(p.candidate_id);
  if (candidate === undefined || candidate.task_id !== p.task_id) {
    throw new BuyerTaskError("not_found", `no candidate ${p.candidate_id} in task`);
  }
  if (candidate.candidate_status !== "shortlisted" && candidate.candidate_status !== "selected") {
    throw new BuyerTaskError(
      "validation",
      `candidate ${p.candidate_id} is ${candidate.candidate_status}; 只能选定 shortlisted 或已 selected 的候选`,
    );
  }
  const observation = store.latestObservation(p.candidate_id);
  store.appendEvent(
    p.task_id,
    "selected",
    {
      candidate_id: p.candidate_id,
      observation_id: observation?.observation_id ?? null,
      selected_at: now(),
      authorization: p.user_instruction,
      // 审查 P2：user_instruction 是模型自报文本，不是宿主核验过的用户输入。
      // 审计必须标明来源，避免把模型幻觉/注入内容当成用户授权证据。
      authorization_source: "model_reported",
      score_explanation: candidate.score_explanation ?? null,
      boundary: "未创建订单；非绑定选定不声明价格、库存或交期仍然有效",
    },
    "model",
    // 审查 K-L26：幂等键内容寻址（此前 uuidv7 随机，重试产生重复 selected
    // 事件）。与 transition 键同源，重试去重。
    `select:${p.task_id}:${p.candidate_id}`,
  );
  store.updateCandidate(p.candidate_id, { candidate_status: "selected" });
  store.transitionTask({
    task_id: p.task_id,
    to: "selected_nonbinding",
    expected_version: task.version,
    event_type: "status_changed",
    payload: { selected_candidate_id: p.candidate_id },
    origin: "model",
    idempotency_key: `select-transition:${p.task_id}:${p.candidate_id}`,
    selected_candidate_id: p.candidate_id,
  });
  return {
    task_id: p.task_id,
    status: "selected_nonbinding",
    candidate_id: p.candidate_id,
    observation_id: observation?.observation_id ?? null,
  };
}

export interface BuyerToolDeps {
  store: BuyerTaskStore;
  connector: CommerceConnector;
  profile: AgentProfile;
  commerceClient?: CommerceClient;
  broker?: CredentialBroker;
  approvals?: WriteApprovalCandidateStore;
  mode?: () => AgentMode;
  now: () => string;
  /** Register /approve execution hooks for pending candidates. */
  registerPending?: WriteGateDeps["registerPending"];
  /** agent catalog base URL（`negotiate_buyer_task` 的 A2A 商家发现用）。 */
  catalog?: string;
  /**
   * 本地开发 loopback 放行（透传给 negotiateWithAgent → AgentDiscovery；
   * 缺省 false，fail-closed）。仅测试/本地联调环境显式传 true。
   */
  allowLoopback?: boolean;
  /**
   * kiwi-catalog listing 源（rev1.5 CD #27 Product-first）。注入时挂载
   * `search_listings` / `shortlist_listing` 工具；缺失时工具不挂载
   * （fail-closed，legacy marketplace 搜索路径不变）。
   */
  catalogSource?: KiwiCatalogSource;
  /**
   * 磋商结果写记忆（kernel 注入，复用 recordNegotiation 的 remember 形状）。
   * 记忆是尽力而为：失败不影响任务推进。
   */
  recordNegotiation?: (input: {
    negotiationId: string;
    catalogAgentId: string;
    sku: string;
    quantity: number;
    offerPriceMinor?: number;
    dealPriceMinor?: number;
    agreementId?: string;
  }) => Promise<string>;
  /**
   * KTH/0.1 Handoff 存储（v0.7.0；kernel 注入）。提供时挂载 `handoff_agreement`
   * 工具（agreement → 审批门 → 安全交接）；缺失时工具不挂载（fail closed）。
   */
  handoff?: { ledger: HandoffEventStore; idempotency: HandoffIdempotencyStore };
  /** Native host assertion: independent buyer signer AND dedicated private display. Never a tool input. */
  alipayCollectionAvailable?: boolean;
  /** Trusted host signer; when absent, negotiation resolves its native env signer. */
  outboundSigner?: A2AOutboundSignerLike;
  /**
   * 供应商关系存储（pull-relationship 设计 v0.1 §13 M0；kernel 注入）。提供时
   * RFQ 成功后写 `supplier_save_suggested` 本地建议事件；缺失时不建议。
   * 绝不自动保存——保存只能由人类显式运行 `kiwi buyer supplier save`。
   */
  supplierStore?: SupplierRelationshipStore;
}

/** 同一 merchant 保存建议的冷却窗口：7 天内只提示一次（§13 M0，不刷屏）。 */
const SUPPLIER_SAVE_SUGGESTION_COOLDOWN_MS = 7 * 24 * 3600 * 1000;

/**
 * RFQ 成功后的本地保存建议（§13 M0：在真实 RFQ 结束后询问 Buyer 是否愿意
 * 保存该 Merchant）。只追加一条 `supplier_save_suggested` 任务事件（带
 * merchant_id 与来源磋商引用），绝不写 supplier_relationships。幂等/不刷屏：
 * 已有 active/paused/review_required 关系、或冷却窗口内已有同 merchant 的建议事件时不重复。
 */
function maybeSuggestSupplierSave(
  deps: BuyerToolDeps,
  input: {
    task_id: string;
    merchant_id: string;
    catalog_agent_id: string;
    negotiation_id: string;
  },
): boolean {
  const supplierStore = deps.supplierStore;
  if (supplierStore === undefined) return false; // 未接线 → 不建议（可选依赖）
  const hasRelationship = supplierStore
    .listRelationships({ statuses: ["active", "paused", "review_required"] })
    .some((r) => r.merchant_id === input.merchant_id);
  if (hasRelationship) return false;
  const since = new Date(
    Date.parse(deps.now()) - SUPPLIER_SAVE_SUGGESTION_COOLDOWN_MS,
  ).toISOString();
  const recentlySuggested = deps.store
    .eventsOfType("supplier_save_suggested", since)
    .some((e) => e.payload.merchant_id === input.merchant_id);
  if (recentlySuggested) return false;
  return deps.store.appendEvent(
    input.task_id,
    "supplier_save_suggested",
    {
      merchant_id: input.merchant_id,
      catalog_agent_id: input.catalog_agent_id,
      negotiation_id: input.negotiation_id,
      hint:
        `可运行 \`kiwi buyer supplier save ${input.merchant_id}\` 保存该供应商` +
        "（保存动作只能由人类显式执行，agent 不会自动保存）",
    },
    "model",
    `supplier-save-suggested:${input.task_id}:${input.merchant_id}:${input.negotiation_id}`,
  );
}

/**
 * 可直接发起本地 A2A 磋商的任务状态。排除：
 * - draft/clarifying（意图未定）；searching（搜索在途，避免版本并发冲突）；
 * - consulting/negotiating（已有磋商链接）；selected_nonbinding（重谈是未来工作）。
 */
const NEGOTIABLE_TASK_STATUSES: ReadonlySet<BuyerTaskStatus> = new Set([
  "ready",
  "tracking",
  "shortlist_ready",
  "awaiting_user",
]);

function pendingMerchantApproval(store: BuyerTaskStore, taskId: string): MerchantApprovalResume | undefined {
  // Resume data comes from the merchant channel with an independent buyer signer, never a tool parameter.
  const events = store.taskEvents(taskId);
  const pending = [...events].reverse().find((event) =>
    event.type === "a2a_negotiated" && event.payload.merchant_approval_resume !== undefined);
  const resume = pending?.payload.merchant_approval_resume as MerchantApprovalResume | undefined;
  return resume !== undefined && !events.some((event) => event.type === "merchant_approval_resume_closed" &&
    event.payload.negotiation_id === resume.negotiationId) ? resume : undefined;
}

function closeMerchantApprovalResume(
  store: BuyerTaskStore, taskId: string, negotiationId: string, reason: string, origin: "user" | "model",
): boolean {
  return store.appendEvent(taskId, "merchant_approval_resume_closed", {
    negotiation_id: negotiationId, reason,
  }, origin, `a2a-neg:${taskId}:${negotiationId}:merchant-approval-closed`);
}

/** Human-only local action: stop resuming without sending anything to the merchant. */
export function abandonMerchantApprovalResume(store: BuyerTaskStore, taskId: string): boolean {
  const task = store.getTask(taskId);
  if (task === undefined || !NEGOTIABLE_TASK_STATUSES.has(task.status)) return false;
  const resume = pendingMerchantApproval(store, taskId);
  return resume !== undefined && closeMerchantApprovalResume(store, taskId, resume.negotiationId, "abandoned", "user");
}

/** 磋商前置快照（审批候选 + 执行前重读用，§16）。 */
function negotiationPreconditions(
  store: BuyerTaskStore,
  catalogConfigured: boolean,
  taskId: string,
): Record<string, unknown> {
  const task = store.getTask(taskId);
  return {
    task_status: task?.status ?? null,
    task_version: task?.version ?? null,
    catalog_configured: catalogConfigured,
    merchant_pending_negotiation_id: pendingMerchantApproval(store, taskId)?.negotiationId ?? null,
  };
}

/**
 * 已批准的本地 A2A 磋商执行体：经 catalog 发现商家 → negotiateWithAgent
 * 确定性 KNP 磋商（RFQ→offer→counter→conditional→accept）。成功：任务
 * consulting → negotiating → selected_nonbinding，链路（connector=a2a-direct）
 * 记 negotiation_id；失败：仅记 ok:false 事件，任务状态不动。
 */
async function executeNegotiateBuyerTask(
  deps: BuyerToolDeps,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { store } = deps;
  const a = args as { task_id: string; catalog_agent_id?: string };
  const task = store.getTask(a.task_id);
  if (task === undefined) throw new BuyerTaskError("not_found", `no task ${a.task_id}`);
  if (!NEGOTIABLE_TASK_STATUSES.has(task.status)) {
    throw new BuyerTaskError(
      "illegal_transition",
      `task ${a.task_id} is ${task.status}; 可直接磋商的状态：${[...NEGOTIABLE_TASK_STATUSES].join("/")}`,
    );
  }
  if (deps.catalog === undefined) {
    throw new BuyerTaskError("validation", "未配置 agent catalog（KIWI_CATALOG_URL 或 --catalog）");
  }
  const intent = task.intent;
  // 优先用短名单候选的 merchant SKU（catalog listing source_product_ref /
  // marketplace product.sku）——用自由文本 intent 当 SKU 会让商家按回退价报价
  // （实测 "iPhone 17" → ¥807.50，而候选 VQ-003 → ¥94.05）。
  const candidateSku = store
    .listCandidates(a.task_id)
    .find((c) => c.candidate_status === "shortlisted" || c.candidate_status === "selected")?.sku;
  const sku = candidateSku ?? intent.category ?? intent.query_text ?? NEGOTIATE_SKU;
  const resume = pendingMerchantApproval(store, a.task_id);
  let maxTotal: number | undefined;
  try {
    maxTotal = store.resolveBudget(task.constraints);
    if (maxTotal === undefined && task.constraints.max_total_price_vault_ref !== undefined) {
      throw new BuyerTaskError("validation", "invalid vaulted budget");
    }
  } catch (error) {
    const code = error instanceof BuyerTaskError ? error.code
      : error instanceof VaultKeyError ? "vault_decryption_failed" : "vault_unavailable";
    throw new BuyerTaskError(code, `无法读取任务的私有总预算（${code}）；未发送磋商请求`);
  }
  const result = await negotiateWithAgent({
    catalog: deps.catalog,
    allowMerchantApprovalResume: true,
    alipayCollectionAvailable: deps.alipayCollectionAvailable === true,
    ...(resume === undefined ? {} : { resume }),
    allowLoopback: deps.allowLoopback === true,
    // CD #27：listing → owner_agent_id → getRecord → fresh verify 全链，
    // 与 search_listings 同一注入源（历史教训：只注入 search 面不注入磋商面）。
    ...(deps.catalogSource !== undefined ? { catalogSource: deps.catalogSource } : {}),
    ...(a.catalog_agent_id !== undefined && a.catalog_agent_id !== ""
      ? { catalogAgentId: a.catalog_agent_id }
      : {}),
    sku,
    quantity: intent.quantity ?? 1,
    dealPriceMinor:
      intent.target_unit_price !== undefined
        ? (() => {
            // 审查 BUG-04：目标价 major→minor 必须 lossless——静默舍入会把
            // 错误的目标价写进 buyer 出价（fail-closed：lossy 时用缺省价）。
            const converted = losslessToMinorUnits(intent.target_unit_price, 2);
            return converted.lossless ? converted.amount_minor : NEGOTIATE_DEAL_PRICE_MINOR;
          })()
        : NEGOTIATE_DEAL_PRICE_MINOR,
    ...(intent.needed_by !== undefined ? { deliveryBefore: intent.needed_by } : {}),
    senderIdentity: deps.profile.agent_id,
    ...(deps.outboundSigner !== undefined ? { outboundSigner: deps.outboundSigner } : {}),
    // Convert the private limits separately; the negotiator enforces both before AcceptNonbinding.
    // An unrepresentable explicit budget is rejected, not ignored in favor of a default.
    ...(task.constraints.max_unit_price === undefined ? {} : {
      maxPriceMinor: losslessToMinorUnits(task.constraints.max_unit_price, 2).amount_minor,
    }),
    ...(maxTotal === undefined ? {} : { maxTotalMinor: losslessToMinorUnits(maxTotal, 2).amount_minor }),
  });
  const eventKey = `a2a-neg:${a.task_id}:${result.negotiationId}`;
  if (result.merchantApprovalResume !== undefined) {
    store.appendEvent(a.task_id, "a2a_negotiated", {
      ok: false,
      negotiation_id: result.negotiationId,
      catalog_agent_id: result.catalogAgentId,
      merchant_approval_resume: result.merchantApprovalResume,
    }, "model", `${eventKey}:merchant-approval`);
    return {
      ok: true,
      status: "merchant_approval_pending",
      task_id: a.task_id,
      negotiation_id: result.negotiationId,
      text: `商家需要人工确认本次报价。商家确认后，请使用同一任务继续磋商；请勿自动反复重试。如需改价或换商家，可在终端输入 /abandon-quote ${a.task_id}。`,
    };
  }
  const resolution = result.merchantApprovalResolution;
  if (resume !== undefined && resolution !== undefined) {
    closeMerchantApprovalResume(store, a.task_id, resume.negotiationId, resolution, "model");
  }
  if (resolution !== undefined && resolution !== "quoted") {
    const notice = {
      rejected: "商家已拒绝上一轮报价",
      expired: "上一轮报价的商家审批已过期",
      consumed: "上一轮报价的商家授权已使用，无法再次续接",
    }[resolution];
    return {
      ok: true, status: `merchant_approval_${resolution}`, task_id: a.task_id, negotiation_id: result.negotiationId,
      text: `${notice}。未重新提交，也未达成协议；如需重新报价，请先与用户确认，再用同一任务发起新磋商。`,
    };
  }
  if (!result.ok) {
    store.appendEvent(
      a.task_id,
      "a2a_negotiated",
      {
        ok: false,
        error: result.error ?? "未知错误",
        negotiation_id: result.negotiationId,
        catalog_agent_id: result.catalogAgentId,
      },
      "model",
      eventKey,
    );
    return {
      ok: false,
      task_id: a.task_id,
      negotiation_id: result.negotiationId,
      error: result.error,
    };
  }
  const facts = result.facts;
  try {
    const link = store.createConsultationLink({
      task_id: a.task_id,
      connector_id: "a2a-direct",
      conversation_id: result.negotiationId,
      idempotency_key: `a2a-consult:${a.task_id}:${result.negotiationId}`,
    });
    // consulting → negotiating → selected_nonbinding（各跳 version 守卫 + 幂等）。
    let current = store.transitionTask({
      task_id: a.task_id,
      to: "consulting",
      expected_version: task.version,
      event_type: "status_changed",
      payload: { negotiation_id: result.negotiationId, link_id: link.link_id },
      origin: "model",
      idempotency_key: `${eventKey}:consulting`,
    });
    current = store.transitionTask({
      task_id: a.task_id,
      to: "negotiating",
      expected_version: current.version,
      event_type: "status_changed",
      origin: "model",
      idempotency_key: `${eventKey}:negotiating`,
    });
    store.transitionTask({
      task_id: a.task_id,
      to: "selected_nonbinding",
      expected_version: current.version,
      event_type: "status_changed",
      payload: {
        negotiation_id: result.negotiationId,
        agreement_id: result.agreement?.agreement_id ?? null,
        deal_price_minor: facts?.dealPriceMinor ?? null,
        ...(facts?.payableTotalMinor === undefined ? {} : { payable_total_minor: facts.payableTotalMinor }),
        // v0.7.0 KTH：agreement 快照落任务记录——handoff_agreement 的
        // agreementReader 以此做 pre-execution revalidation（§10）。
        agreed_terms: result.agreement?.agreed_terms ?? null,
        terms_digest: result.agreement?.terms_digest ?? null,
        accepted_offer_id: result.agreement?.accepted_offer_id ?? null,
        handoff_destination: result.agreement?.handoff_destination ?? null,
        accepted_channel_url: result.acceptedChannelUrl ?? null,
        merchant_identity_ref: `merchant:${result.catalogAgentId}`,
      },
      origin: "model",
      idempotency_key: `${eventKey}:selected`,
    });
    store.updateConsultationLink(link.link_id, { status: "closed" });
    store.appendEvent(
      a.task_id,
      "a2a_negotiated",
      {
        ok: true,
        negotiation_id: result.negotiationId,
        catalog_agent_id: result.catalogAgentId,
        agent_card_url: result.agentCardUrl,
        merchant_name: facts?.merchantName ?? null,
        sku: facts?.sku ?? sku,
        quantity: facts?.quantity ?? intent.quantity ?? 1,
        offer_price_minor: facts?.offerPriceMinor ?? null,
        deal_price_minor: facts?.dealPriceMinor ?? null,
        ...(facts?.payableTotalMinor === undefined ? {} : { payable_total_minor: facts.payableTotalMinor }),
        delivery_before: facts?.deliveryBefore ?? null,
        agreement_id: result.agreement?.agreement_id ?? null,
        steps: result.steps,
        boundary: "非绑定协议 — 不创建订单、不锁库存、不授权支付",
      },
      "model",
      eventKey,
    );
    // §13 M0：RFQ 成功后的本地保存建议。merchant_id 优先取任务候选中
    // owner_agent_id 匹配者的结构化 merchant_id（catalog listing 字段，非
    // 远程文本解析）；无候选时回退 catalog_agent_id——与 product-supplier.ts
    // 的 `record.merchant_id ?? record.catalog_agent_id` 同一回退语义。
    const merchantId =
      store
        .listCandidates(a.task_id)
        .find((c) => c.owner_agent_id === result.catalogAgentId)?.merchant_id ??
      result.catalogAgentId;
    let supplierSaveSuggested = false;
    try {
      supplierSaveSuggested = maybeSuggestSupplierSave(deps, {
        task_id: a.task_id,
        merchant_id: merchantId,
        catalog_agent_id: result.catalogAgentId,
        negotiation_id: result.negotiationId,
      });
    } catch {
      // 保存建议是辅助体验：关系库/事件冷却查询失败不得把已经成功并已落账的 RFQ 反转成失败。
      supplierSaveSuggested = false;
    }
    await deps
      .recordNegotiation?.({
        negotiationId: result.negotiationId,
        catalogAgentId: result.catalogAgentId,
        sku: facts?.sku ?? sku,
        quantity: facts?.quantity ?? intent.quantity ?? 1,
        offerPriceMinor: facts?.offerPriceMinor,
        dealPriceMinor: facts?.dealPriceMinor,
        agreementId:
          typeof result.agreement?.agreement_id === "string"
            ? result.agreement.agreement_id
            : undefined,
      })
      .catch(() => undefined); // 记忆尽力而为，失败不阻塞任务推进
    return {
      ok: true,
      task_id: a.task_id,
      status: "selected_nonbinding",
      link_id: link.link_id,
      negotiation_id: result.negotiationId,
      catalog_agent_id: result.catalogAgentId,
      agreement_id: result.agreement?.agreement_id ?? null,
      facts,
      supplier_save_suggested: supplierSaveSuggested,
      summary: summarizeNegotiation(result),
    };
  } catch (err) {
    // 磋商已成功但本地持久化冲突（如调度器并发推进任务）：协议在 ledger 里
    // 仍有效，任务状态不动。绝不把异常抛出 execute（会卡死已 approved 候选）。
    store.appendEvent(
      a.task_id,
      "a2a_negotiated",
      {
        ok: false,
        phase: "post-negotiation-persist",
        negotiation_id: result.negotiationId,
        error: err instanceof Error ? err.message : String(err),
      },
      "model",
      `${eventKey}:persist-fail`,
    );
    return {
      ok: false,
      task_id: a.task_id,
      negotiation_id: result.negotiationId,
      error: `磋商已完成但任务状态写入失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Preconditions for a consultation start: task + candidate state (§16). */
function consultationPreconditions(
  store: BuyerTaskStore,
  taskId: string,
  candidateId: string,
): Record<string, unknown> {
  const task = store.getTask(taskId);
  const candidate = store.getCandidate(candidateId);
  return {
    task_status: task?.status ?? null,
    task_version: task?.version ?? null,
    candidate_status: candidate?.candidate_status ?? null,
  };
}

/**
 * Execution of an approved consultation start: create the authoritative
 * Marketplace Conversation via the connector, link the task to it, and
 * transition the task to `consulting` (§11.8/§20-C).
 */
async function executeStartConsultation(
  deps: BuyerToolDeps,
  args: Record<string, unknown>,
): Promise<{ link_id: string; conversation_id: string; status: string }> {
  const { store, connector } = deps;
  const a = args as {
    task_id: string;
    candidate_id: string;
    message: string;
    sku: string;
    merchant_id: string;
  };
  const task = store.getTask(a.task_id);
  if (task === undefined) throw new BuyerTaskError("not_found", `no task ${a.task_id}`);
  if (task.status !== "awaiting_user") {
    throw new BuyerTaskError(
      "illegal_transition",
      `task ${a.task_id} is ${task.status}; 发起咨询要求 awaiting_user`,
    );
  }
  const conv = await connector.startConsultation({
    buyer_id: deps.profile.owner_id,
    sku: a.sku,
    merchant_id: a.merchant_id,
    opening_message: a.message,
  });
  const link: ConsultationLink = store.createConsultationLink({
    task_id: a.task_id,
    candidate_id: a.candidate_id,
    connector_id: connector.connector_id,
    conversation_id: conv.conversation_id,
    idempotency_key: `consult:${a.task_id}:${a.candidate_id}:${conv.conversation_id}`,
  });
  store.transitionTask({
    task_id: a.task_id,
    to: "consulting",
    expected_version: task.version,
    event_type: "status_changed",
    payload: { conversation_id: conv.conversation_id, link_id: link.link_id },
    origin: "model",
    idempotency_key: `consult-transition:${a.task_id}:${conv.conversation_id}`,
  });
  return { link_id: link.link_id, conversation_id: conv.conversation_id, status: conv.status };
}

/** Buyer-side consultation link update after a negotiation decision settles. */
function updateLinkAfterSettle(
  store: BuyerTaskStore,
  info: { conversation_id: string; result: { result: string; next_actor: string } },
): void {
  const link = store.linkByConversation(info.conversation_id);
  if (link === undefined) return;
  if (info.result.result === "human_required") {
    store.updateConsultationLink(link.link_id, { status: "consulting" });
    return;
  }
  // Only an ACCEPTED decision advances the link: a rejected_retryable (local
  // or gateway rejection) sent no message and the conversation did not move,
  // so the link must stay consulting instead of claiming "negotiating".
  if (info.result.result === "accepted") {
    const status = info.result.next_actor === "none" ? "closed" : "negotiating";
    store.updateConsultationLink(link.link_id, { status });
  }
}

export function buildBuyerTools(deps: BuyerToolDeps): Tool[] {
  const { store, connector, now, profile } = deps;

  const searchProducts: Tool = {
    name: "search_products",
    label: "搜索商品",
    description: "在 Commerce 平台搜索商品（只读事实，含价格/库存/商家公开信息）。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        city: { type: "string" },
        area: { type: "string" },
        max_price: { type: "number" },
        include_out_of_stock: { type: "boolean" },
        limit: { type: "integer" },
      },
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      try {
        const p = params as Record<string, unknown>;
        const products = await connector.searchProducts({
          ...(typeof p.query === "string" ? { query: p.query } : {}),
          ...(typeof p.city === "string" ? { city: p.city } : {}),
          ...(typeof p.area === "string" ? { area: p.area } : {}),
          ...(typeof p.max_price === "number" ? { max_price: p.max_price } : {}),
          include_out_of_stock: p.include_out_of_stock === true,
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        });
        const rows = products.map((prod) => ({
          sku: prod.sku,
          title: prod.title,
          price: prod.price,
          currency: prod.currency,
          delivery_fee: prod.delivery.fee,
          eta_minutes: prod.delivery.eta_minutes,
          stock: prod.stock,
          merchant: prod.merchant.name,
          city: prod.merchant.city,
        }));
        return fencedResult("merchant_api", rows, { count: rows.length });
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const getProduct: Tool = {
    name: "get_product",
    label: "读取商品",
    description: "按 SKU 读取单个商品的最新公开事实。",
    parameters: {
      type: "object",
      properties: { sku: { type: "string" } },
      required: ["sku"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      try {
        const { sku } = params as { sku: string };
        const p = await connector.getProduct(sku);
        return fencedResult("merchant_api", p);
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const listTasks: Tool = {
    name: "list_buyer_tasks",
    label: "列出任务",
    description: "列出当前进行中的 Buyer 任务（搜索、跟踪、待选择）。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const tasks = store.listTasks();
      if (tasks.length === 0) return textResult("当前没有进行中的任务。");
      return textResult(
        tasks
          .map(
            (t) =>
              `· ${t.task_id} [${t.status}] ${t.goal_text}${t.next_run_at !== undefined ? `（下次唤醒 ${t.next_run_at}）` : ""}`,
          )
          .join("\n"),
      );
    },
  };

  const listPendingApprovals: Tool = {
    name: "list_pending_approvals",
    label: "列出待审批候选",
    description:
      "读取当前仍可执行的写操作审批候选。涉及 /approve 时必须先调用本工具；只允许使用本次返回的 candidate_id，" +
      "不能从历史对话、任务事件或记忆中复制旧 ID。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const pending = deps.approvals?.listPending() ?? [];
      if (pending.length === 0) {
        return textResult(
          "当前没有等待批准且仍可执行的写操作候选。候选在重启后会自动失效；如需继续，请重新生成候选。",
        );
      }
      return textResult(
        pending
          .map(
            (candidate, index) =>
              `${index + 1}. ${candidate.candidate_id} [${candidate.risk}] ${candidate.tool}` +
              `${candidate.task_id === undefined ? "" : ` task=${candidate.task_id}`}（截止 ${candidate.expires_at}）`,
          )
          .join("\n"),
      );
    },
  };

  const getTask: Tool = {
    name: "get_buyer_task",
    label: "任务详情",
    description: "查看一个 Buyer 任务的状态、候选、评分解释和最近事件。",
    parameters: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      try {
        const { task_id: taskId } = params as { task_id: string };
        const task = store.getTask(taskId);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${taskId}`);
        const candidates = store
          .listCandidates(taskId)
          .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
        // 失败必须可见：tracking 可能是"等条件满足"，也可能是"搜索一直在失败"。
        // 把最近一次 connector_retry 的原因和下次唤醒时间暴露给模型，避免把
        // 重试等待误报为"网络错误已经过去"。
        const retries = store.taskEvents(taskId).filter((e) => e.type === "connector_retry");
        const lastRetry = retries.at(-1);
        const nextWake = task.next_run_at !== undefined ? `；下次唤醒 ${task.next_run_at}` : "";
        const lastError =
          lastRetry !== undefined && typeof lastRetry.payload.error === "string"
            ? `；上次搜索失败：${String(lastRetry.payload.error)}`
            : "";
        const lines = [
          `${task.task_id} [${task.status}] ${task.goal_text}${nextWake}${lastError}`,
          `意图: ${JSON.stringify(task.intent)}`,
          `约束: ${JSON.stringify(redactConstraints(task.constraints))}`,
          ...candidates.map((c) => {
            const reasons =
              c.rejection_reasons.length > 0 ? ` 排除: ${c.rejection_reasons.join(";")}` : "";
            return `· ${c.candidate_id} [${c.candidate_status}/${c.eligibility}] ${c.sku ?? c.external_product_id} score=${c.score?.toFixed(3) ?? "-"}${c.merchant_name !== undefined ? ` merchant=${c.merchant_name}` : ""}${c.owner_agent_id !== undefined ? ` owner=${c.owner_agent_id}` : ""}${reasons}`;
          }),
        ];
        // 磋商链接（marketplace 或 A2A 直连）——磋商结果对模型可见。
        const links = store.linksForTask(taskId);
        if (links.length > 0) {
          lines.push(
            "磋商:",
            ...links.map((l) => `· ${l.conversation_id} [${l.connector_id}/${l.status}]`),
          );
        }
        // 最近一次成功的 A2A 磋商商业要点（报价/条件价/协议 id）——模型和操作者
        // 都要能看到成交数字，而不是只能看到"已达成协议"。
        const negotiated = store
          .taskEvents(taskId)
          .filter((e) => e.type === "a2a_negotiated" && e.payload.ok === true)
          .at(-1);
        if (negotiated !== undefined) {
          const p = negotiated.payload as Record<string, unknown>;
          const fmt = (minor: unknown): string =>
            typeof minor === "number" && Number.isFinite(minor) ? (minor / 100).toFixed(2) : "?";
          const sku = typeof p.sku === "string" ? p.sku : "?";
          const qty = typeof p.quantity === "number" ? String(p.quantity) : "?";
          const agreement = typeof p.agreement_id === "string" ? p.agreement_id : "?";
          lines.push(
            `最近磋商: ${String(p.negotiation_id ?? "?")} 商家 ${String(p.merchant_name ?? p.catalog_agent_id ?? "?")} ` +
              `${qty} 件 ${sku} 报价 ${fmt(p.offer_price_minor)} 元/件，` +
              `条件价 ${fmt(p.deal_price_minor)} 元/件，agreement ${agreement}（非绑定）`,
          );
        }
        return textResult(lines.join("\n"));
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const createTask: Tool = {
    name: "create_buyer_task",
    label: "创建购买任务",
    description:
      "把用户的购买需求创建成 Buyer 任务。意图足够明确（有品类或关键词）会立即执行一轮搜索；" +
      "关键信息缺失（品类/用途不明）时进入 clarifying，先向用户追问。私有预算会自动加密保存，" +
      "绝不在任务输出、回复或任何地方回显预算数值。",
    parameters: {
      type: "object",
      properties: {
        goal_text: { type: "string", description: "用户原始目标的简洁表达" },
        intent: {
          type: "object",
          description:
            "结构化意图（category/query_text/city/needed_by/quantity/target_unit_price 等；target_unit_price = 砍价目标单价）",
        },
        constraints: {
          type: "object",
          description:
            "硬约束（max_total_price 私有预算/latest_eta/required_terms/exclude_out_of_stock）",
        },
        run_search: { type: "boolean", description: "意图足够时是否立即搜索（默认 true）" },
        expires_at: { type: "string", description: "RFC3339；任务到期自动失效（可选）" },
      },
      required: ["goal_text", "intent"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const p = params as Record<string, unknown>;
        const goalText = String(p.goal_text ?? "");
        const intent = parseIntent(p.intent);
        const constraints = parseConstraints(p.constraints);
        const expiresAt = typeof p.expires_at === "string" ? p.expires_at : undefined;
        const task = store.createTask({
          goal_text: goalText,
          intent,
          constraints,
          ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
          // Content-addressed: a model retry with the same args replays the
          // existing task instead of creating a duplicate.
          idempotency_key: `create:${createHash("sha256")
            .update(
              JSON.stringify({
                goal_text: goalText,
                intent,
                constraints,
                expires_at: expiresAt ?? null,
              }),
            )
            .digest("hex")
            .slice(0, 16)}`,
        });
        if (task.status !== "draft") {
          // Content-addressed replay: this exact create already ran — the task
          // exists and progressed. Short-circuit instead of re-transitioning.
          return textResult(`任务 ${task.task_id} 已存在（${task.status}）。`, {
            task_id: task.task_id,
            status: task.status,
          });
        }
        // Clarifying gate (§12.1): no category AND no query text => ask first.
        const needsClarification =
          (intent.category === undefined || intent.category === "") &&
          (intent.query_text === undefined || intent.query_text === "");
        if (needsClarification) {
          store.transitionTask({
            task_id: task.task_id,
            to: "clarifying",
            expected_version: task.version,
            event_type: "clarified",
            origin: "model",
            idempotency_key: `${task.task_id}:clarifying`,
          });
          return textResult(
            `任务 ${task.task_id} 已创建（clarifying）。关键信息不足，请先向用户澄清品类/用途或关键词。`,
            { task_id: task.task_id, status: "clarifying" },
          );
        }
        let current = store.transitionTask({
          task_id: task.task_id,
          to: "ready",
          expected_version: task.version,
          event_type: "status_changed",
          origin: "model",
          idempotency_key: `${task.task_id}:ready`,
        });
        if (p.run_search === false) {
          return textResult(`任务 ${task.task_id} 已就绪（ready）。`, {
            task_id: task.task_id,
            status: "ready",
          });
        }
        const cycle = await runSearchCycle(
          {
            store,
            connector,
            now,
            // CD #28：配置 catalog 时任务搜索优先走 catalog listings。
            ...(deps.catalogSource !== undefined ? { catalogSource: deps.catalogSource } : {}),
          },
          task.task_id,
          `tool:search:${task.task_id}:${_id}`,
        );
        current = cycle.task;
        if (cycle.outcome === "shortlist_ready") {
          const lines = cycle.shortlist.map(({ candidate }) => {
            const top = candidate.score_explanation?.dimensions
              .slice()
              .sort((a, b) => b.weight * b.score - a.weight * a.score)[0];
            return `· ${candidate.candidate_id} ${candidate.sku}（${(candidate.score ?? 0).toFixed(2)}）${candidate.merchant_name !== undefined ? ` merchant=${candidate.merchant_name}` : ""}${candidate.owner_agent_id !== undefined ? ` owner=${candidate.owner_agent_id}` : ""}${top !== undefined ? ` 主要加分: ${top.dimension} ${top.note}` : ""}`;
          });
          return textResult(
            `搜索完成，${cycle.shortlist.length} 个候选待你选择：\n${lines.join("\n")}\n` +
              `用 select_product_nonbinding 可形成非绑定选定（不是下单）；` +
              `catalog 候选可先 negotiate_buyer_task 与 owner Agent 磋商。`,
            { task_id: task.task_id, status: current.status },
          );
        }
        if (cycle.outcome === "tracking") {
          return textResult(
            `暂无满足条件的候选，已转入跟踪（${task.task_id}），条件满足时会通知你。`,
            { task_id: task.task_id, status: current.status },
          );
        }
        if (cycle.outcome === "retry") {
          return textResult(
            `搜索遇到临时错误，已安排自动重试（${task.task_id}）。错误：${cycle.error ?? "未知"}`,
            { task_id: task.task_id, status: current.status },
          );
        }
        return textResult(`搜索失败：${cycle.error ?? "未知错误"}（任务已标记 failed）。`, {
          task_id: task.task_id,
          status: current.status,
        });
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const updateConstraints: Tool = {
    name: "update_buyer_task_constraints",
    label: "调整任务约束",
    description: "调整任务的硬约束（预算、交期等）；awaiting_user 中的任务会立即重新搜索。",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        constraints: { type: "object" },
      },
      required: ["task_id", "constraints"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const p = params as { task_id: string; constraints: unknown };
        const task = store.getTask(p.task_id);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
        const constraints = parseConstraints(p.constraints);
        const updated = store.updateTask(
          p.task_id,
          { constraints },
          task.version,
          // 幂等绑定工具调用 id：同一调用的重试去重，新调用（新 id）是新意图。
          `update-constraints:${p.task_id}:${_id}`,
        );
        if (updated.status === "awaiting_user") {
          const searching = store.transitionTask({
            task_id: updated.task_id,
            to: "searching",
            expected_version: updated.version,
            event_type: "search_started",
            origin: "model",
            idempotency_key: `${updated.task_id}:re-search:${_id}`,
          });
          const cycle = await runSearchCycle(
            {
              store,
              connector,
              now,
              ...(deps.catalogSource !== undefined ? { catalogSource: deps.catalogSource } : {}),
            },
            searching.task_id,
            `tool:re-search:${updated.task_id}:${_id}`,
          );
          return textResult(`约束已更新并重新搜索（结果：${cycle.outcome}）。`);
        }
        return textResult(
          `约束已更新（任务 ${updated.task_id}，当前 ${updated.status}），下次搜索生效。`,
        );
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const addRule: Tool = {
    name: "add_tracking_rule",
    label: "添加跟踪规则",
    description: "为任务或单个候选添加跟踪规则（降价、到货、促销变化、交期、定时复查）。",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        candidate_id: { type: "string" },
        rule_type: {
          type: "string",
          enum: [
            "price_below",
            "stock_available",
            "delivery_before",
            "new_candidate",
            "periodic_review",
          ],
        },
        condition: { type: "object", description: "如 {threshold: 90} 或 {eta_before: RFC3339}" },
        interval_seconds: { type: "integer" },
        cooldown_seconds: { type: "integer" },
      },
      required: ["task_id", "rule_type", "condition", "interval_seconds"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const p = params as Record<string, unknown>;
        assertTrackingRuleType(p.rule_type);
        const rule = store.addTrackingRule({
          task_id: String(p.task_id),
          ...(typeof p.candidate_id === "string" ? { candidate_id: p.candidate_id } : {}),
          rule_type: p.rule_type,
          condition: (p.condition ?? {}) as Record<string, unknown>,
          interval_seconds: Number(p.interval_seconds),
          ...(typeof p.cooldown_seconds === "number"
            ? { cooldown_seconds: p.cooldown_seconds }
            : {}),
          // 幂等绑定工具调用 id（同一调用重试去重；新调用是新规则意图）。
          idempotency_key: `rule:${String(p.task_id)}:${_id}`,
        });
        return textResult(
          `跟踪规则已安装（${rule.rule_id}，每 ${rule.interval_seconds}s 检查）。`,
          { rule_id: rule.rule_id },
        );
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const pauseRule: Tool = {
    name: "pause_tracking_rule",
    label: "暂停跟踪规则",
    description: "暂停一条跟踪规则。",
    parameters: {
      type: "object",
      properties: { rule_id: { type: "string" } },
      required: ["rule_id"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const rule = store.pauseRule(String((params as { rule_id: string }).rule_id));
        return textResult(`规则 ${rule.rule_id} 已暂停。`);
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const cancelTask: Tool = {
    name: "cancel_buyer_task",
    label: "取消任务",
    description: "取消一个 Buyer 任务（仅 draft/clarifying/awaiting_user 可取消）。",
    parameters: {
      type: "object",
      properties: { task_id: { type: "string" } },
      required: ["task_id"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const p = params as { task_id: string };
        const task = store.getTask(p.task_id);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
        store.transitionTask({
          task_id: p.task_id,
          to: "cancelled",
          expected_version: task.version,
          event_type: "cancelled",
          origin: "model",
          idempotency_key: `cancel:${p.task_id}:${_id}`,
        });
        return textResult(`任务 ${p.task_id} 已取消。`);
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const selectNonbinding: Tool = {
    name: "select_product_nonbinding",
    label: "非绑定选定",
    description:
      "用户明确选定某个候选时记录非绑定选定结果（§12.4：不是下单，不声明价格/库存仍有效）。" +
      "选定是本地非绑定标记，直接执行、无需审批；任务在 awaiting_user（或已选定想再谈价回 consulting 后）时调用。",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        candidate_id: { type: "string" },
        user_instruction: { type: "string", description: "用户选定指令原文（授权依据）" },
      },
      required: ["task_id", "candidate_id", "user_instruction"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const p = params as { task_id: string; candidate_id: string; user_instruction: string };
        // 选定是本地非绑定标记（不是订单、不对外写）——无需审批，直接执行。
        const result = executeSelection(store, now, {
          task_id: p.task_id,
          candidate_id: p.candidate_id,
          user_instruction: p.user_instruction,
        });
        return textResult(
          `已记录非绑定选定（${result.candidate_id}）。这不是订单；价格、库存或交期以当时观察 ${result.observation_id ?? "-"} 为准，可能已变化。`,
          result,
        );
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const startConsultation: Tool = {
    name: "start_consultation",
    label: "发起咨询",
    description:
      "把 Buyer 任务与一个 Marketplace Conversation 关联并发起咨询（§11.8/§20-C）。" +
      "不复制权威会话状态；磋商继续由现有磋商运行时处理。写操作，supervised 模式需 /approve 批准。" +
      "任务必须处于 awaiting_user 且候选在 shortlist 中。",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        candidate_id: { type: "string" },
        message: { type: "string", description: "发给商家的咨询消息" },
      },
      required: ["task_id", "candidate_id", "message"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      if (deps.approvals === undefined || deps.broker === undefined || deps.mode === undefined) {
        return textResult("当前环境未配置咨询能力（缺少审批存储或磋商凭据），无法发起咨询。");
      }
      const credential = requireScopeCredential(deps.broker, "negotiation");
      if (!credential.ok) return textResult(credential.reason);
      try {
        const p = params as { task_id: string; candidate_id: string; message: string };
        const task = store.getTask(p.task_id);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
        if (task.status !== "awaiting_user") {
          throw new BuyerTaskError(
            "illegal_transition",
            `task ${p.task_id} is ${task.status}; 发起咨询要求 awaiting_user`,
          );
        }
        const candidate = store.getCandidate(p.candidate_id);
        if (candidate === undefined || candidate.task_id !== p.task_id) {
          throw new BuyerTaskError("not_found", `no candidate ${p.candidate_id} in task`);
        }
        if (candidate.candidate_status !== "shortlisted") {
          throw new BuyerTaskError(
            "validation",
            `candidate ${p.candidate_id} is ${candidate.candidate_status}, not shortlisted`,
          );
        }
        const args = {
          task_id: p.task_id,
          candidate_id: p.candidate_id,
          message: p.message,
          sku: candidate.sku ?? candidate.external_product_id,
          merchant_id: candidate.merchant_id ?? "",
        };
        const outcome = await routeWriteCandidate(
          {
            mode: deps.mode,
            approvals: deps.approvals,
            profile,
            now,
            registerPending: deps.registerPending,
          },
          {
            tool: "start_consultation",
            task_id: p.task_id,
            arguments: args,
            preconditions: consultationPreconditions(store, p.task_id, p.candidate_id),
            risk: "send_consultation",
            execute: (approvedArgs) => executeStartConsultation(deps, approvedArgs),
            readPreconditions: () => consultationPreconditions(store, p.task_id, p.candidate_id),
            autopilotEscalation: () => {
              if (profile.buyer_policy?.auto_negotiate === false) {
                return "buyer 未授权自动咨询（auto_negotiate=false），需要人工确认。";
              }
              return undefined;
            },
          },
        );
        if (outcome.kind === "pending_approval") {
          store.appendEvent(
            p.task_id,
            "approval_requested",
            { candidate_id: outcome.candidate.candidate_id, tool: "start_consultation" },
            "model",
            `approval:${outcome.candidate.candidate_id}`,
          );
        }
        return writeGateText(outcome);
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const negotiateBuyerTask: Tool = {
    name: "negotiate_buyer_task",
    label: "本地 A2A 磋商",
    description:
      "用 Buyer 任务的意图直接与商家进行本地 A2A 磋商：经 agent catalog 发现商家，" +
      "与商家的 A2A 节点跑确定性 KNP 磋商（RFQ→offer→counter→conditional→accept）。" +
      "不依赖 marketplace API；商家报价仍来自其自身商品库（折扣/底价在商家侧）。" +
      "SKU/数量/目标单价/交期取自任务 intent（category 或 query_text 视为 SKU）。" +
      "结果是非绑定协议（不创建订单、不锁库存、不授权支付）。写操作：supervised 模式" +
      "需 /approve 批准后才真正发送消息；任务须处于 ready/tracking/shortlist_ready/awaiting_user。" +
      "达成协议后任务进入 selected_nonbinding。原生签名终端若收到 merchant_approval_pending，" +
      "在商家确认后用同一 task_id 继续；不得换商家或自动轮询。",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        catalog_agent_id: {
          type: "string",
          description: "目标商家 catalog_agent_id（可选；缺省取第一个可发现商家）",
        },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      if (deps.approvals === undefined || deps.mode === undefined) {
        return textResult("当前环境未配置磋商能力（缺少审批存储），无法发起 A2A 磋商。");
      }
      try {
        const p = params as { task_id: string; catalog_agent_id?: string };
        const task = store.getTask(p.task_id);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
        if (!NEGOTIABLE_TASK_STATUSES.has(task.status)) {
          return textResult(
            `任务 ${p.task_id} 当前状态 ${task.status} 不可直接磋商；` +
              `可直接磋商的状态：${[...NEGOTIABLE_TASK_STATUSES].join("/")}。`,
          );
        }
        if (deps.catalog === undefined) {
          return textResult(
            "未配置 agent catalog（KIWI_CATALOG_URL 或 --catalog），无法发现商家。",
          );
        }
        const args = {
          task_id: p.task_id,
          ...(p.catalog_agent_id !== undefined && p.catalog_agent_id !== ""
            ? { catalog_agent_id: p.catalog_agent_id }
            : {}),
        };
        const outcome = await routeWriteCandidate(
          {
            mode: deps.mode,
            approvals: deps.approvals,
            profile,
            now,
            registerPending: deps.registerPending,
          },
          {
            tool: "negotiate_buyer_task",
            task_id: p.task_id,
            arguments: args,
            preconditions: negotiationPreconditions(store, true, p.task_id),
            risk: "send_negotiation_message",
            execute: (approvedArgs) => executeNegotiateBuyerTask(deps, approvedArgs),
            readPreconditions: () =>
              negotiationPreconditions(store, deps.catalog !== undefined, p.task_id),
            autopilotEscalation: () =>
              profile.buyer_policy?.auto_negotiate === false
                ? "buyer 未授权自动磋商（auto_negotiate=false），需要人工确认。"
                : undefined,
          },
        );
        if (outcome.kind === "pending_approval") {
          store.appendEvent(
            p.task_id,
            "approval_requested",
            { candidate_id: outcome.candidate.candidate_id, tool: "negotiate_buyer_task" },
            "model",
            `approval:${outcome.candidate.candidate_id}`,
          );
        }
        return writeGateText(outcome);
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const negotiationTools =
    deps.commerceClient !== undefined &&
    deps.broker !== undefined &&
    deps.approvals !== undefined &&
    deps.mode !== undefined
      ? buildNegotiationChatTools({
          profile,
          commerceClient: deps.commerceClient,
          broker: deps.broker,
          approvals: deps.approvals,
          mode: deps.mode,
          now,
          registerPending: deps.registerPending,
          afterSettle: (info) => updateLinkAfterSettle(store, info),
        })
      : [];

  const handoffAgreement: Tool = {
    name: "handoff_agreement",
    label: "非绑定协议交接",
    description:
      "把已谈妥的非绑定协议（selected_nonbinding 任务）交接给真实成交入口（KTH/0.1）。" +
      "目的地**只取商家在协议里直传的成交入口**（merchant 从 shopping-cli 读的 handoff_destination），" +
      "不允许 LLM 自编、也不读 catalog 投影——协议未带成交入口则拒绝交接。" +
      "经审批门（supervised 需 /approve）后执行：重验 agreement/terms/destination/expiry，" +
      "安全交付到 external checkout URL。不创建订单、不授权支付、不预留库存。" +
      "支付宝收款必须由具备私有显示能力的原生终端人工批准，只传 task_id；请勿覆盖收款摘要、有效期或目的地。",
    parameters: {
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "已达成非绑定协议（selected_nonbinding）的 buyer 任务",
        },
        display_summary_merchant: { type: "string", description: "展示用商家名（缺省取协议商家）" },
        display_summary_text: {
          type: "string",
          description: "展示用摘要（如“200 units, CNY 8999.00/unit”）",
        },
        expires_in_hours: { type: "number", description: "候选有效期（小时，缺省 24）" },
      },
      required: ["task_id"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const handoff = deps.handoff;
      if (handoff === undefined) {
        return textResult("未配置 Handoff 能力（kernel 未注入 handoff 存储）。");
      }
      if (deps.approvals === undefined || deps.mode === undefined) {
        return textResult("当前环境未配置审批存储，无法发起 Handoff 交接。");
      }
      try {
        const p = params as {
          task_id: string;
          display_summary_merchant?: string;
          display_summary_text?: string;
          expires_in_hours?: number;
        };
        const task = deps.store.getTask(p.task_id);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
        if (task.status !== "selected_nonbinding") {
          return textResult(
            `任务 ${p.task_id} 当前状态 ${task.status}；handoff 需要先达成非绑定协议（selected_nonbinding）。`,
          );
        }
        const agreement = agreementFromTask(deps.store.taskEvents(p.task_id));
        if (agreement === undefined) {
          return textResult("任务记录缺少 agreement 快照（磋商未完成或 terms 未持久化）。");
        }
        const collection = resolveAlipayCollection(agreement, Date.parse(deps.now()));
        if (collection.kind !== "ordinary") {
          if (deps.alipayCollectionAvailable !== true || deps.registerPending === undefined) {
            return textResult(ALIPAY_PRIVATE_DISPLAY_REQUIRED, { status: "authorization_denied" });
          }
          if (Object.keys(p).some((key) => key !== "task_id")) {
            return textResult("支付宝交接仅接受 task_id；不得覆盖商家声明的目的地、收款摘要或有效期。", { status: "invalid_params" });
          }
          if (collection.kind !== "collection") {
            return textResult(collection.kind === "expired" ? "支付宝收款指引已过期。" : "支付宝收款指引未绑定同源的签名磋商与已接受协议。", { status: collection.kind });
          }
        }
        // Use the exact merchant declaration; never derive a collection from model input.
        const agreementDestination = collection.kind === "collection"
          ? { type: "external_checkout_url", ref: collection.link.url }
          : agreementDestinationFromTerms(agreement.agreed_terms);
        if (agreementDestination === undefined) {
          return textResult("商家未在协议中声明成交入口（handoff_destination），无法交接。");
        }
        const destination = validateDestination(agreementDestination);
        // 协议级去重：同一磋商、同一目的地已交付过 → 拒绝（LLM 重试会生成
        // 新候选 → 新 digest，绕过 (candidate_id, digest) 幂等键，导致同协议
        // 二次交付/二次 URL 探测、negotiation_to_handoff_rate 虚高）。
        const priorDelivery = handoff.ledger
          .events(agreement.negotiation_id)
          .find(
            (e) =>
              e.event_kind === "handoff_delivered" &&
              (e.destination as { ref?: unknown } | undefined)?.ref === destination.ref &&
              (e.destination as { type?: unknown } | undefined)?.type === destination.type,
          );
        if (priorDelivery !== undefined) {
          if (collection.kind === "collection") {
            const handoffId = priorDelivery.handoff_id;
            if (handoffId === undefined) {
              return textResult("该支付宝协议已交付过，但缺少交接 ID；请核对本机交接记录。", { status: "already_delivered" });
            }
            const result = alipayDeliveryResult("already_delivered", handoffId, collection.link.negotiationId);
            return textResult(result.text, result);
          }
          return textResult(
            `该协议已交付过（handoff ${priorDelivery.handoff_id ?? "unknown"}，` +
              `目的地 ${destination.type} ${destination.ref}），同一目的地不重复交接。`,
          );
        }
        // NaN 防护：非数字 expires_in_hours → Date.now()+NaN 抛 RangeError。
        const expiresInHours = Number(p.expires_in_hours ?? 24);
        if (!Number.isFinite(expiresInHours) || expiresInHours <= 0) {
          return textResult("expires_in_hours 必须是正数（小时）。");
        }
        // ── A651 包四：三平台市场形态 URL 目的地的可信交易来源门（创建期）──
        // 缺正常来源事实 → 固定 refusal，**不创建可交付候选**（fail-closed）。
        // listing_id 只取任务 shortlist 线索；权威以 configured CatalogSource
        // 新鲜重读为准，模型/搜索结果的 source 标签不自证。政策只覆盖三平台
        //（PACK4 §1）：非市场形态 URL 保持原防钓鱼路径，不在此门内。
        if (isUrlDestinationType(destination.type) && marketplaceTradeRef(destination.ref) !== undefined) {
          const refusal = await resolveTradeSourceRefusal(deps, {
            taskId: p.task_id,
            agreement,
            destinationRef: destination.ref,
            nowMs: Date.parse(deps.now()),
          });
          if (refusal !== undefined) return textResult(refusal, { status: "needs_configuration" });
        }
        // 审计链：stale 候选之后的新候选链接到被它取代的候选
        //（supersedes_candidate_id；此前从不写入，stale 后的新候选是审计孤儿）。
        const lastStale = [...handoff.ledger.events(agreement.negotiation_id).map((event) => handoff.ledger.resolvePayload(event))]
          .reverse()
          .find((e) => e.event_kind === "handoff_candidate_stale");
        const now = deps.now();
        const nowMs = Date.parse(now);
        const expiresAtMs = collection.kind === "collection"
          ? Math.min(nowMs + expiresInHours * 3_600_000, Date.parse(collection.metadata.expires_at))
          : nowMs + expiresInHours * 3_600_000;
        const collectionSummary = collection.kind === "collection" ? alipayDisplaySummary(collection.metadata) : undefined;
        const candidate = createHandoffCandidate({
          agreement_id: agreement.agreement_id,
          negotiation_id: agreement.negotiation_id,
          agreed_terms: agreement.agreed_terms,
          buyer_identity_ref: `principal:${profile.agent_id}`,
          merchant_identity_ref: agreement.merchant_identity_ref,
          destination: { type: destination.type, ref: destination.ref },
          display_summary: {
            merchant: collection.kind === "collection" ? agreement.merchant_identity_ref : (p.display_summary_merchant ?? agreement.merchant_identity_ref),
            summary: collectionSummary ?? p.display_summary_text ?? `negotiation ${agreement.negotiation_id}`,
          },
          policy_version: "handoff-policy/1",
          // 时钟统一用注入的 deps.now()（此前 created_at 走墙钟、事件走注入时钟，
          // time_to_handoff 指标掺入偏差）。
          created_at: now,
          expires_at: new Date(expiresAtMs).toISOString(),
          ...(lastStale?.handoff_candidate_id !== undefined
            ? { supersedes_candidate_id: lastStale.handoff_candidate_id }
            : {}),
          requires_user_action: true,
        });
        // ── A651 包四：可信来源 sidecar（批准证据与执行门输入）──────────
        // 在候选 digest 定型后构造，绑定 task/negotiation/agreement/terms/
        // candidate 与本次可信读取快照；随批准链持久化，执行期强制重核。
        // 仅三平台市场形态目的地需要 binding（政策范围）。
        let launchSourceBinding: MarketplaceSourceBinding | undefined;
        if (
          isUrlDestinationType(destination.type) &&
          marketplaceTradeRef(destination.ref) !== undefined &&
          deps.catalogSource !== undefined
        ) {
          const hintListingId = launchListingHint(
            deps,
            p.task_id,
            agreedTermsSku(agreement.agreed_terms),
            ownerAgentIdFromIdentity(agreement.merchant_identity_ref),
          );
          if (hintListingId !== undefined) {
            try {
              launchSourceBinding = buildMarketplaceSourceBinding({
                catalogOrigin: deps.catalogSource.origin,
                listing: await readTrustedListing(deps, hintListingId),
                taskId: p.task_id,
                negotiationId: agreement.negotiation_id,
                agreementId: agreement.agreement_id,
                termsDigest: candidate.terms_digest,
                candidateDigest: candidate.candidate_digest,
                observedAt: deps.now(),
              });
            } catch {
              // 第二次读取失败 = 创建与绑定之间来源已不可稳定重读：不进入
              // 审批链（fail-closed； refusal 语义与创建期门一致）。
              return textResult(
                "可信交易来源在候选创建后无法稳定重读；未创建可交付候选，可稍后重试。",
                { status: "needs_configuration" },
              );
            }
          }
        }
        const outcome = await routeWriteCandidate(
          {
            mode: deps.mode,
            approvals: deps.approvals,
            profile,
            now: deps.now,
            registerPending: deps.registerPending,
          },
          {
            tool: "handoff_agreement",
            task_id: p.task_id,
            arguments: {
              task_id: p.task_id,
              candidate,
              ...(launchSourceBinding !== undefined ? { launch_source_binding: launchSourceBinding } : {}),
            },
            preconditions: { agreement_bound: true },
            risk: "handoff_delivery",
            ...(collection.kind === "collection" ? {
              force_pending: true,
              ttl_ms: Math.min(APPROVAL_TTL_MS, expiresAtMs - nowMs),
            } : {}),
            execute: (approvedArgs) => executeHandoffForCandidate(deps, approvedArgs),
            // §16 stale 检测的真实重读：approval 与执行之间协议被重磋商改写
            //（agreement 消失 / 身份变化 / terms_digest 不匹配）→ 候选 supersede。
            // 此前恒返回 {agreement_bound: true}，write-gate 的 stale 检测对
            // handoff 结构性失效（防护只剩 executeHandoff 执行期重验）。
            readPreconditions: () => {
              const current = agreementFromTask(deps.store.taskEvents(p.task_id));
              const stillBound =
                current !== undefined &&
                current.agreement_id === agreement.agreement_id &&
                current.negotiation_id === agreement.negotiation_id &&
                contentDigest(current.agreed_terms) === candidate.terms_digest;
              if (collection.kind === "collection") {
                const fresh = resolveAlipayCollection(current, Date.parse(deps.now()));
                return { agreement_bound: stillBound && fresh.kind === "collection" &&
                  fresh.link.url === collection.link.url && deps.alipayCollectionAvailable === true &&
                  deps.store.getTask(p.task_id)?.status === "selected_nonbinding" };
              }
              return { agreement_bound: stillBound };
            },
            // autopilot 政策闸：handoff 把买家送向真实成交入口（外部结账/PO/联系
            // 商家），是系统里最接近交易的写动作。审查 P2：默认一律转人工
            // pending，只有 buyer 显式声明 `auto_handoff: true` 才允许自动执行。
            autopilotEscalation: () =>
              profile.buyer_policy?.auto_handoff === true
                ? undefined
                : profile.buyer_policy?.auto_negotiate === false
                  ? "buyer 未授权自动交接（auto_negotiate=false），需要人工确认。"
                  : "handoff 交付默认需要人工确认；如确需自动执行，请在 profile 设置 buyer_policy.auto_handoff: true。",
          },
        );
        const rendered = writeGateText(outcome);
        if (collectionSummary !== undefined && (outcome.kind === "pending_approval" || outcome.kind === "advice_only")) {
          return textResult(`商家 ${agreement.merchant_identity_ref}；${collectionSummary}\n${rendered.content[0]?.type === "text" ? rendered.content[0].text : ""}`, rendered.details);
        }
        return rendered;
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const searchListings: Tool = {
    name: "search_listings",
    label: "搜索商品/能力 Listing",
    description:
      "在 kiwi-catalog 按商品/能力意图搜索 Listing（rev1.5 CD #27）。返回 discovery " +
      "projection（authority=discovery_projection、requires_direct_confirmation=true）：" +
      "报价/库存必须联系 owner Agent 确认。",
    parameters: {
      type: "object",
      properties: {
        need_description: { type: "string", description: "需求描述（q）" },
        category: { type: "string" },
        region: { type: "string", description: "已弃用。Listing 搜索覆盖全球。" },
        listing_type: { type: "string", enum: ["product", "capability"] },
        min_moq: { type: "integer" },
        max_moq: { type: "integer" },
        limit: { type: "integer" },
      },
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      const source = deps.catalogSource;
      if (source === undefined) {
        return textResult(errorText(new Error("kiwi-catalog listing 源未配置（工具不应被挂载）")));
      }
      try {
        const p = params as Record<string, unknown>;
        const results = await source.searchListings({
          ...(typeof p.need_description === "string" ? { q: p.need_description } : {}),
          ...(typeof p.category === "string" ? { category: p.category } : {}),
          ...(p.listing_type === "product" || p.listing_type === "capability"
            ? { listing_type: p.listing_type }
            : {}),
          ...(typeof p.min_moq === "number" ? { min_moq: p.min_moq } : {}),
          ...(typeof p.max_moq === "number" ? { max_moq: p.max_moq } : {}),
          ...(typeof p.limit === "number" ? { limit: p.limit } : {}),
        });
        const rows = results.map((r) => ({
          listing_id: r.listing.listing_id,
          listing_type: r.listing.listing_type,
          title: r.listing.title,
          category: r.listing.category,
          merchant: r.merchant.display_name,
          owner_agent_id: r.agent.catalog_agent_id,
          owner_verification: r.agent.verification_level,
          commercial_hints: r.listing.commercial_hints ?? {},
          listing_freshness_state: r.listing.listing_freshness_state,
          authority: r.authority,
          requires_direct_confirmation: r.requires_direct_confirmation,
          // 商家声明的每商品成交入口透出（P3-11）：shortlist_listing /
          // handoff_agreement 优先用商家声明，不用 LLM 现编目的地。有值才输出。
          ...(r.listing.handoff_destination_types !== undefined
            ? { handoff_destination_types: r.listing.handoff_destination_types }
            : {}),
          ...(r.listing.handoff_destination_ref !== undefined
            ? { handoff_destination_ref: r.listing.handoff_destination_ref }
            : {}),
        }));
        return fencedResult("catalog", rows, { count: rows.length });
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const shortlistListing: Tool = {
    name: "shortlist_listing",
    label: "入选 Listing",
    description:
      "把一个 Listing 写入任务候选并标记 shortlisted（供 negotiate_buyer_task 使用）。" +
      "Listing 是 discovery projection，真正询价时传 owner_agent_id 给 negotiate_buyer_task。",
    parameters: {
      type: "object",
      properties: {
        task_id: { type: "string" },
        listing_id: { type: "string" },
        owner_agent_id: { type: "string" },
        title: { type: "string" },
        sku: { type: "string" },
        handoff_destination_types: {
          type: "array",
          items: { type: "string" },
          description: "商家声明的 KTH destination_type（来自 listing，KTH 词表）",
        },
        handoff_destination_ref: {
          type: "string",
          description:
            "商家声明的每商品成交入口（listing handoff_destination_ref；URL 类为 https URL，联系/会话类为 opaque ref）",
        },
        merchant_name: {
          type: "string",
          description:
            "商家显示名（listing.merchant.display_name）——沟通用名字而非 catalog_agent_id",
        },
      },
      required: ["task_id", "listing_id", "owner_agent_id"],
      additionalProperties: false,
    },
    execute: async (_id, params) => {
      // review 2-22：manual 模式下 shortlist（写入候选 + 改状态 + 落事件）
      // 与其他写工具同受「manual 只建议」守卫——此前是唯一绕过 §16 的写路径。
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        const p = params as {
          task_id: string;
          listing_id: string;
          owner_agent_id: string;
          title?: string;
          sku?: string;
          handoff_destination_types?: string[];
          handoff_destination_ref?: string;
          merchant_name?: string;
        };
        const task = store.getTask(p.task_id);
        if (task === undefined) throw new BuyerTaskError("not_found", `no task ${p.task_id}`);
        const candidate = store.upsertCandidate({
          task_id: p.task_id,
          connector_id: "kiwi-catalog",
          platform: "kiwi-catalog",
          external_product_id: p.listing_id,
          sku: p.sku,
          ...(p.owner_agent_id !== undefined ? { owner_agent_id: p.owner_agent_id } : {}),
          ...(p.merchant_name !== undefined ? { merchant_name: p.merchant_name } : {}),
        });
        store.updateCandidate(candidate.candidate_id, {
          candidate_status: "shortlisted",
          eligibility: "eligible",
        });
        store.appendEvent(
          p.task_id,
          "candidate_shortlisted",
          {
            candidate_id: candidate.candidate_id,
            listing_id: p.listing_id,
            owner_agent_id: p.owner_agent_id,
            listing_title: p.title ?? null,
            source: "kiwi-catalog",
            // 商家声明的每商品成交入口（handoff_agreement 优先用，不现编）。
            handoff_destination_types: p.handoff_destination_types ?? null,
            handoff_destination_ref: p.handoff_destination_ref ?? null,
          },
          "model",
          `shortlist:${p.task_id}:${p.listing_id}:${_id}`,
        );
        return textResult(
          JSON.stringify({
            candidate_id: candidate.candidate_id,
            task_id: p.task_id,
            status: "shortlisted",
            owner_agent_id: p.owner_agent_id,
          }),
        );
      } catch (err) {
        return textResult(errorText(err));
      }
    },
  };

  const requestCollectionQr: Tool = {
    name: "request_collection_qr",
    label: "索取商家收款码",
    description: "买家在双方达成协议后询问如何付款或索取收款码时使用。普通协议优先提供可用的收款码链接；已绑定支付宝条款的协议返回原交接指引。",
    parameters: { type: "object", additionalProperties: false, required: ["task_id"],
      properties: { task_id: { type: "string" } } },
    execute: async (_id, params) => {
      const unavailable = () => textResult("当前无法从商家取得该协议的收款码。", { status: "unavailable" });
      try {
        const taskId = (params as { task_id: string }).task_id;
        const task = store.getTask(taskId);
        if (task?.status !== "selected_nonbinding") return unavailable();
        const agreement = agreementFromTask(store.taskEvents(taskId));
        const collection = resolveAlipayCollection(agreement, Date.parse(now()));
        if (collection.kind !== "ordinary") {
          if (collection.kind === "expired") return textResult("原协议的支付宝收款指引已过期，请与商家重新确认。", { status: "expired" });
          if (collection.kind === "invalid") return textResult("支付宝收款指引未绑定同源的签名磋商与已接受协议。", { status: "invalid" });
          if (deps.alipayCollectionAvailable !== true || deps.handoff === undefined || deps.registerPending === undefined) {
            return textResult(ALIPAY_PRIVATE_DISPLAY_REQUIRED, { status: "authorization_denied" });
          }
          return textResult("该协议已绑定支付宝收款条款，请用 handoff_agreement 处理原协议，由买家本人批准交接后按指引在终端输入 /alipay 查看；已有交接记录可直接使用原指引。",
            { status: "handoff_required", task_id: taskId });
        }
        const binding = parseAlipayQrAgreement(agreement);
        const endpoint = agreement?.accepted_channel_url;
        const signer = resolveOutboundSigner(deps.outboundSigner);
        if (binding === undefined || endpoint === undefined || signer === undefined) return unavailable();
        const client = new A2AClient({ url: endpoint, signer, timeoutMs: ALIPAY_QR_TRANSPORT_TIMEOUT_MS });
        const qr = await requestAlipayQr(client, endpoint, binding, now);
        if (qr.status === "available") return textResult(`[查看商家支付宝收款码](${qr.url})`, qr);
        return textResult(describeAlipayQrFailure(qr.status), qr);
      } catch { return unavailable(); }
    },
  };

  // catalog-first（CD #28）：配置 catalog 时 buyer 是「catalog 发现 + A2A 磋商」
  // 形态——不挂载 legacy marketplace 工具（search_products/get_product/
  // start_consultation/磋商 chat），避免模型去查死掉的本地 marketplace 而误报
  // 网络故障。无 catalog（legacy 形态）时行为不变。
  const catalogFirst = deps.catalogSource !== undefined;
  return [
    ...(catalogFirst ? [] : [searchProducts, getProduct]),
    listTasks,
    listPendingApprovals,
    getTask,
    createTask,
    updateConstraints,
    addRule,
    pauseRule,
    cancelTask,
    selectNonbinding,
    ...(catalogFirst ? [] : [startConsultation]),
    negotiateBuyerTask,
    requestCollectionQr,
    ...(catalogFirst ? [searchListings, shortlistListing] : []),
    ...(deps.handoff !== undefined ? [handoffAgreement] : []),
    ...(catalogFirst ? [] : negotiationTools),
  ].map((tool): Tool => {
    if (!["update_buyer_task_constraints", "add_tracking_rule", "shortlist_listing"].includes(tool.name)) return tool;
    const execute = tool.execute.bind(tool);
    return { ...tool, execute: async (callId, params, onUpdate) => {
      const guard = manualAdvice(deps.mode);
      if (!guard.ok) return textResult(guard.reason);
      try {
        // Invalid rule types are rejected before claiming an operation or writing events.
        if (tool.name === "add_tracking_rule") assertTrackingRuleType((params as Record<string, unknown>).rule_type);
        const taskId = String((params as Record<string, unknown>).task_id ?? "");
        const call = store.beginToolCall(taskId, callId, tool.name, params);
        if (call.kind === "replay") return call.result as AgentToolResult<unknown>;
        const output = await execute(callId, params, onUpdate);
        // Error messages may embed caller/private values. Persist only a fixed
        // diagnostic, and return exactly that same safe result on first/replay.
        const failed = output.content.some((part) => part.type === "text" &&
          (part.text.startsWith("任务操作被拒绝") || part.text.startsWith("任务操作失败")));
        const result = failed ? textResult("任务操作被拒绝，请核对参数后使用新的工具调用重试。") : output;
        store.finishToolCall(taskId, call.key, result);
        return result;
      } catch (err) { return textResult(errorText(err)); }
    } };
  });
}

// ── v0.7.0 KTH：handoff_agreement ───────────────────────────────────────────

/**
 * 从任务事件流重建 agreement 快照（handoff 的 agreementReader 权威源；
 * 取最新 status_changed 事件的 payload —— negotiate 成功时落 agreed_terms）。
 */

/**
 * 从 agreement 的 agreed_terms 提取商家直传的每商品成交入口（offerTerms 带的
 * `handoff_destination`，merchant 从 shopping-cli 商品读）。https URL →
 * external_checkout_url 类型。商家直传优先于 catalog listing 声明。
 */
function agreementDestinationFromTerms(
  agreed_terms: unknown,
): { type: string; ref: string } | undefined {
  const terms = agreed_terms as { handoff_destination?: unknown } | null | undefined;
  const ref = terms?.handoff_destination;
  if (typeof ref !== "string" || ref.trim() === "") return undefined;
  return { type: "external_checkout_url", ref: ref.trim() };
}

/**
 * 候选目的地若来自商家协议直传的 handoff_destination 且与候选一致，返回该
 * 目的地主机——供 URL 安全 allowlist 放行外部成交入口（如 item.jd.com）。
 * 只信 agreement 直传：不经 catalog、不认 LLM 现编。
 */
function declaredHandoffHost(
  agreement: { agreed_terms: unknown },
  candidate: HandoffCandidate,
): string | undefined {
  const declared = agreementDestinationFromTerms(agreement.agreed_terms);
  if (declared?.ref === undefined || declared.ref !== candidate.destination_ref) return undefined;
  try {
    return new URL(declared.ref).hostname;
  } catch {
    return undefined;
  }
}

/**
 * A651 包四：可信交易来源接线（launch-marketplace-policy 的 buyer 侧宿主依赖）。
 *
 * 职责边界（PACK4-READONLY-PLAN §2/§3/§5）：
 *   - listing_id 只作选择线索（任务 shortlist 候选行）；权威事实以 configured
 *     CatalogSource.getListing **新鲜重读**为准；模型 shortlist 的 source 标签、
 *     URL、verified:true 一律不自证。
 *   - sidecar（MarketplaceSourceBinding）由可信读取形成，绑定任务/磋商/协议/
 *     条款/候选 digest，随批准链持久化；执行期 executeHandoff 强制门以新鲜
 *     重读逐项重核——来源变更 → stale（原审批流程新确认），无证据 →
 *     needs_configuration（不交付）。
 *   - 证明边界：仅证明「本次正常 Catalog 声明的 SKU 对应协议交付一致的目的地
 *     URI/平台ID」，不是平台商品真值/价格/库存/下单/支付/预留。
 */

/** agreement 首行 SKU（当前协议实际接受商品；无单一行 → undefined）。 */
function agreedTermsSku(agreed_terms: unknown): string | undefined {
  const items = (agreed_terms as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items) || items.length !== 1) return undefined;
  const sku = (items[0] as { sku?: unknown } | null | undefined)?.sku;
  return typeof sku === "string" && sku !== "" ? sku : undefined;
}

/** merchant:{catalogAgentId} 形态的协议归属 → catalog owner agent id。 */
function ownerAgentIdFromIdentity(identityRef: string): string | undefined {
  const prefix = "merchant:";
  return identityRef.startsWith(prefix) && identityRef.length > prefix.length
    ? identityRef.slice(prefix.length)
    : undefined;
}

/** ListingRecord → 受控快照投影（结构满足 MarketplaceListingSnapshot；不携带
 *  cost/floor/私有库存等未列字段）。 */
function listingSnapshot(listing: {
  listing_id: string;
  listing_type: string;
  owner_agent_id: string;
  merchant_id: string;
  source_product_ref?: string;
  source_revision?: string;
  handoff_destination_ref?: string;
  listing_digest: string;
  publication_state: string;
  listing_freshness_state: string;
  fresh_until: string;
  updated_at: string;
}): MarketplaceListingSnapshot {
  return {
    listing_id: listing.listing_id,
    listing_type: listing.listing_type,
    owner_agent_id: listing.owner_agent_id,
    merchant_id: listing.merchant_id,
    ...(listing.source_product_ref !== undefined ? { source_product_ref: listing.source_product_ref } : {}),
    ...(listing.source_revision !== undefined ? { source_revision: listing.source_revision } : {}),
    ...(listing.handoff_destination_ref !== undefined ? { handoff_destination_ref: listing.handoff_destination_ref } : {}),
    listing_digest: listing.listing_digest,
    publication_state: listing.publication_state,
    listing_freshness_state: listing.listing_freshness_state,
    fresh_until: listing.fresh_until,
    updated_at: listing.updated_at,
  };
}

/** 批准链上带回的 sidecar 形状检查（不合法 = 无证据 → needs_configuration）。 */
function extractSourceBinding(value: unknown): MarketplaceSourceBinding | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const b = value as Partial<MarketplaceSourceBinding>;
  if (b.binding_version !== "marketplace_source_binding/1") return undefined;
  if (typeof b.listing_id !== "string" || b.listing_id === "") return undefined;
  return value as MarketplaceSourceBinding;
}

/** 三平台市场形态判定（吞掉分类错误；非市场形态 → undefined，保持原路径）。 */
function marketplaceTradeRef(ref: string): ReturnType<typeof parseMarketplaceTradeUrl> | undefined {
  try {
    return parseMarketplaceTradeUrl(ref);
  } catch {
    return undefined;
  }
}

/**
 * listing_id 选择线索（PACK4 §2：只作线索，权威以重读为准）：优先与协议
 * SKU/商家归属一致的 shortlist 候选行，避免误拿无关连接器候选。
 */
function launchListingHint(
  deps: BuyerToolDeps,
  taskId: string,
  agreedSku: string | undefined,
  ownerAgentId: string | undefined,
): string | undefined {
  const rows = deps.store
    .listCandidates(taskId)
    .filter((c) => c.external_product_id !== "");
  const matched =
    (agreedSku !== undefined ? rows.find((c) => c.sku === agreedSku) : undefined) ??
    (ownerAgentId !== undefined ? rows.find((c) => c.owner_agent_id === ownerAgentId) : undefined) ??
    rows[0];
  const hint = matched?.external_product_id;
  return hint !== undefined && hint !== "" ? hint : undefined;
}

/**
 * CatalogSource 读取的瞬时/硬失败翻译：request_failed/request_timeout →
 * CommerceError("request_failed")（执行门按 probe_failed 可重试）；其余原样
 * 传播（执行门按 needs_configuration 固定拒绝）。
 */
async function readTrustedListing(
  deps: BuyerToolDeps,
  listingId: string,
): Promise<MarketplaceListingSnapshot> {
  const catalogSource = deps.catalogSource;
  if (catalogSource === undefined) {
    throw new CommerceError("invalid_input", "kiwi-catalog listing source is not configured");
  }
  try {
    return listingSnapshot(await catalogSource.getListing(listingId));
  } catch (err) {
    if (err instanceof CatalogSourceError && (err.code === "request_failed" || err.code === "request_timeout")) {
      throw new CommerceError("request_failed", "trade source re-read temporarily unavailable");
    }
    throw err;
  }
}

/**
 * 创建期可信来源解析与协议一致性核验。返回固定 refusal 文案（undefined =
 * 来源事实成立）；调用方据此**不创建**可交付候选（经理裁定 2026-10-13）。
 */
async function resolveTradeSourceRefusal(
  deps: BuyerToolDeps,
  input: {
    taskId: string;
    agreement: { agreed_terms: unknown; merchant_identity_ref: string };
    destinationRef: string;
    nowMs: number;
  },
): Promise<string | undefined> {
  const catalogSource = deps.catalogSource;
  if (catalogSource === undefined) {
    return "URL 交易目的地需要可信 catalog 来源验证（needs_configuration/unverified）：当前环境未配置 kiwi-catalog listing 源，不创建交接候选。";
  }
  const sku = agreedTermsSku(input.agreement.agreed_terms);
  if (sku === undefined) {
    return "协议条款缺少单一商品 SKU，无法绑定可信交易来源（needs_configuration）；不创建交接候选。";
  }
  const ownerAgentId = ownerAgentIdFromIdentity(input.agreement.merchant_identity_ref);
  if (ownerAgentId === undefined) {
    return "协议商家归属无法映射到 catalog owner（needs_configuration）；不创建交接候选。";
  }
  // listing_id 只是选择线索；权威以重读为准。
  const hint = launchListingHint(deps, input.taskId, sku, ownerAgentId);
  if (hint === undefined) {
    return "任务没有 shortlist listing 线索，无法定位可信交易来源（needs_configuration）；不创建交接候选。";
  }
  let listing: MarketplaceListingSnapshot;
  try {
    listing = await readTrustedListing(deps, hint);
  } catch (err) {
    if (err instanceof CommerceError && err.code === "request_failed") {
      return "可信交易来源暂时不可读（catalog 暂不可达）；未创建交接候选，可稍后重试。";
    }
    return "可信交易来源读取失败（listing 不存在或响应不合法）；不创建交接候选。";
  }
  // 权威事实 vs 协议声明——逐项精确匹配；模型线索不一致即拒。
  if (listing.listing_type !== "product" || listing.publication_state !== "ACTIVE" || listing.listing_freshness_state !== "FRESH") {
    return "可信交易来源不是 ACTIVE/FRESH 的 product listing；不创建交接候选。";
  }
  const freshUntilMs = Date.parse(listing.fresh_until);
  if (!Number.isFinite(freshUntilMs) || freshUntilMs <= input.nowMs) {
    return "可信交易来源新鲜度已过（fresh_until）；不创建交接候选。";
  }
  if (listing.source_product_ref !== sku) {
    return "可信交易来源 SKU 与协议接受商品不一致；不创建交接候选。";
  }
  if (listing.owner_agent_id !== ownerAgentId) {
    return "可信交易来源 owner 与协议商家归属不一致；不创建交接候选。";
  }
  if (listing.handoff_destination_ref !== input.destinationRef) {
    return "可信交易来源声明的成交入口与协议目的地不一致；不创建交接候选。";
  }
  // URL 交易目的地必须是三平台确切形态（P4 校准：不做自有域 fallback）——
  // binding 只为可平台绑定的市场入口形成；错误 ID/额外 query/混淆形态在此拒。
  try {
    parseMarketplaceTradeUrl(input.destinationRef);
  } catch (err) {
    if (err instanceof MarketplaceLaunchPolicyError) {
      return "协议目的地不是受支持平台的确切交易形态（jd/taobao/tmall）；不创建交接候选。";
    }
    return "协议目的地不是合法 https URL；不创建交接候选。";
  }
  return undefined;
}

function agreementFromTask(events: readonly TaskEvent[]):
  | {
      agreement_id: string;
      negotiation_id: string;
      agreed_terms: unknown;
      merchant_identity_ref: string;
      accepted_offer_id?: string;
      handoff_destination?: unknown;
      accepted_channel_url?: string;
      terms_digest?: string;
      /** merchant 声明域（从 a2a_negotiated 的 agent_card_url 派生；URL 安全用）。 */
      merchant_domain?: string;
    }
  | undefined {
  let merchantDomain: string | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event === undefined) continue;
    if (event.type === "a2a_negotiated") {
      const cardUrl = event.payload.agent_card_url;
      // http(s) 均可（URL 安全策略对 loopback http 放行；https-only 由
      // validateExternalDestinationUrl 强制）。
      if (typeof cardUrl === "string" && /^https?:\/\//.test(cardUrl)) {
        try {
          merchantDomain = new URL(cardUrl).hostname;
        } catch {
          merchantDomain = undefined;
        }
      }
    }
    if (event.type !== "status_changed") continue;
    const payload = event.payload;
    const agreementId = payload.agreement_id;
    const negotiationId = payload.negotiation_id;
    const agreedTerms = payload.agreed_terms;
    if (
      typeof agreementId !== "string" ||
      typeof negotiationId !== "string" ||
      agreedTerms === null ||
      agreedTerms === undefined
    ) {
      continue;
    }
    return {
      agreement_id: agreementId,
      negotiation_id: negotiationId,
      agreed_terms: agreedTerms,
      merchant_identity_ref:
        typeof payload.merchant_identity_ref === "string"
          ? payload.merchant_identity_ref
          : "merchant:unknown",
      ...(merchantDomain !== undefined ? { merchant_domain: merchantDomain } : {}),
      ...(typeof payload.accepted_offer_id === "string" ? { accepted_offer_id: payload.accepted_offer_id } : {}),
      handoff_destination: payload.handoff_destination,
      ...(typeof payload.accepted_channel_url === "string" ? { accepted_channel_url: payload.accepted_channel_url } : {}),
      ...(typeof payload.terms_digest === "string" ? { terms_digest: payload.terms_digest } : {}),
    };
  }
  return undefined;
}

type TaskAlipayCollection =
  | { kind: "ordinary" | "invalid" | "expired" }
  | { kind: "collection"; link: AlipayCollectionLink; metadata: AlipayCollectionTerms; agreementId: string; termsDigest: string };

/** Derive the collection only from the accepted KNP snapshot in the owned task. */
export function resolveTaskAlipayCollection(events: readonly TaskEvent[], nowMs: number): TaskAlipayCollection {
  return resolveAlipayCollection(agreementFromTask(events), nowMs);
}

function resolveAlipayCollection(agreement: ReturnType<typeof agreementFromTask>, nowMs: number): TaskAlipayCollection {
  if (agreement === undefined || !isAlipayCollectionAgreement(agreement.agreed_terms, agreement.handoff_destination)) {
    return { kind: "ordinary" };
  }
  const terms = agreement.agreed_terms as { handoff_destination?: unknown };
  const declared = agreement.handoff_destination;
  const link = typeof declared === "string" ? parseAlipayCollectionLink(declared) : null;
  const metadata = parseAlipayCollectionTerms(terms);
  if (link === null || metadata === null || declared !== terms?.handoff_destination ||
      link.negotiationId !== agreement.negotiation_id || link.offerId !== agreement.accepted_offer_id ||
      link.version !== metadata.version || agreement.terms_digest !== contentDigest(terms) ||
      agreement.accepted_channel_url === undefined || !Number.isFinite(nowMs)) return { kind: "invalid" };
  try {
    const channel = new URL(agreement.accepted_channel_url);
    if (channel.origin !== link.origin || channel.username !== "" || channel.password !== "") return { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
  if (Date.parse(metadata.expires_at) <= nowMs) return { kind: "expired" };
  return { kind: "collection", link, metadata, agreementId: agreement.agreement_id, termsDigest: agreement.terms_digest };
}

function alipayDisplaySummary(metadata: AlipayCollectionTerms): string {
  const whole = Math.floor(metadata.total_minor / 100);
  const fraction = String(metadata.total_minor % 100).padStart(2, "0");
  return `支付宝收款方 ${metadata.recipient_summary}；金额 CNY ${whole}.${fraction}；有效期 ${metadata.expires_at}。${ALIPAY_COLLECTION_NOTICE}`;
}

function handoffResultText(result: ExecuteHandoffResult): AgentToolResult<unknown> {
  switch (result.kind) {
    case "delivered": {
      const h = result.handoff;
      return textResult(
        `交接已交付（handoff ${h.handoff_id}）：` +
          `${h.display_summary.merchant} — ${h.display_summary.summary}\n` +
          `目的地：${h.destination_type} ${h.destination_ref}${result.final_url !== undefined ? `\n最终 URL：${result.final_url}` : ""}\n` +
          `非绑定协议已安全交接；Kiwi 不创建订单/不授权支付/不预留库存。`,
        { status: "delivered", handoff_id: h.handoff_id, destination_type: h.destination_type },
      );
    }
    case "already_delivered":
      return textResult(`该协议已交付过（handoff ${result.handoff_id}），未重复执行。`, {
        status: "already_delivered",
      });
    case "stale":
      return textResult(`交接未执行：候选已失效（${result.reason}）。需重新生成候选。`, {
        status: "stale",
      });
    case "probe_failed":
      return textResult(
        `交接未执行：目的地探测瞬时失败（${result.reason}）。候选保持可用，可重试。`,
        {
          status: "probe_failed",
        },
      );
    case "rejected":
      return textResult(`交接未执行：${result.reason}。`, { status: "rejected" });
    case "expired":
      return textResult(`交接未执行：候选已过期。`, { status: "expired" });
    case "needs_configuration":
      // A651 包四强制门：市场形态 URL 目的地缺可信交易来源上下文——固定
      // 拒绝、不交付；候选生命周期未动，补齐来源后可重试。
      return textResult(`交接未执行：${result.reason}。`, { status: "needs_configuration" });
  }
}

/** 批准后的实际执行：agreementReader 从任务事件重读（§10 revalidation）。 */
async function executeHandoffForCandidate(
  deps: BuyerToolDeps,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const a = args as { task_id: string; candidate: HandoffCandidate; launch_source_binding?: unknown };
  const handoff = deps.handoff;
  if (handoff === undefined) {
    return { ok: false, status: "unavailable", error: "Handoff 存储未配置，无法执行交接。" };
  }
  const agreement = agreementFromTask(deps.store.taskEvents(a.task_id));
  if (agreement === undefined) {
    return {
      ok: false,
      status: "stale",
      error: "任务记录缺少 agreement 快照，交接中止（fail-closed）",
    };
  }
  const collection = resolveAlipayCollection(agreement, Date.parse(deps.now()));
  const collectionLink = collection.kind === "collection" ? collection.link : undefined;
  if (collection.kind !== "ordinary" || isAlipayCollectionDestination(a.candidate.destination_ref)) {
    if (deps.alipayCollectionAvailable !== true || collectionLink === undefined ||
        deps.store.getTask(a.task_id)?.status !== "selected_nonbinding" ||
        a.candidate.agreement_id !== agreement.agreement_id || a.candidate.negotiation_id !== agreement.negotiation_id ||
        a.candidate.terms_digest !== agreement.terms_digest ||
        a.candidate.merchant_identity_ref !== agreement.merchant_identity_ref ||
        a.candidate.destination_type !== "external_checkout_url" || a.candidate.destination_ref !== collectionLink.url) {
      return { ok: false, status: "stale", error: "支付宝交接不再匹配当前协议、目的地或终端能力。" };
    }
  }
  // ── A651 包四：三平台市场形态 URL 目的地的强制交易门输入 ─────────────
  // 审批链带回的 sidecar + 执行期 configured CatalogSource 新鲜重读；市场
  // 形态目的地无 sidecar（或不配置来源）→ executeHandoff 固定
  // needs_configuration，旧授权不迁移。readSource 是 normal host 依赖，不
  // 暴露给模型参数。非市场形态 URL 保持原防钓鱼路径（不走本门）。
  let launchContext: HandoffLaunchContext | undefined;
  if (isUrlDestinationType(a.candidate.destination_type) && marketplaceTradeRef(a.candidate.destination_ref) !== undefined) {
    const binding = extractSourceBinding(a.launch_source_binding);
    if (binding === undefined || deps.catalogSource === undefined) {
      return {
        ok: false,
        status: "needs_configuration",
        error: "URL 交易目的地缺可信交易来源上下文（needs_configuration/unverified）：不交付。",
      };
    }
    const catalogSource = deps.catalogSource;
    const bindingListingId = binding.listing_id;
    launchContext = {
      binding,
      catalogOrigin: catalogSource.origin,
      taskId: a.task_id,
      agreedSku: agreedTermsSku(agreement.agreed_terms) ?? "",
      ownerAgentId: ownerAgentIdFromIdentity(agreement.merchant_identity_ref) ?? "",
      readSource: () => readTrustedListing(deps, bindingListingId),
    };
  }
  // created 事件在审批通过后才落链：被 /reject 的候选不在 Ledger 留下悬空的
  // PROPOSED（此前先落链，/reject 后 /handoff 永远显示"从未获批"的候选，
  // 且 LLM 重复调用会堆积无限候选事件与审批候选）。
  handoff.ledger.appendCandidateEvent({
    kind: "handoff_candidate_created",
    candidate: a.candidate,
    identity: {
      sender_identity: a.candidate.buyer_identity_ref,
      counterparty_identity: a.candidate.merchant_identity_ref,
      actor: "buyer",
    },
    capability: { capability: "com.harrylabsj.kiwi.shopping.negotiation", protocol_version: "1.0" },
    occurred_at: deps.now(),
  });
  // 成交入口若来自商家权威声明（agreement 直传 / catalog listing），URL 安全
  // 放行该外部主机（如 item.jd.com）；LLM 现编的 destination_ref 仍限制在
  // merchant 声明域（anti-phishing）。
  const declaredHost = declaredHandoffHost(agreement, a.candidate);
  // A651 包四：三平台绑定时**每一跳**（首跳 + 全部重定向）强制「同平台同
  // opaque 商品 ID」——declaredHost OR 白名单只能证 host，不能证商品身份；
  // onHop 在既有 scheme/host/SSRF 守卫之后调用，只能抛错收紧，不能放行。
  const launchBinding = launchContext !== undefined ? extractSourceBinding(launchContext.binding) : undefined;
  const launchTarget = (() => {
    if (launchBinding === undefined) return undefined;
    try {
      return parseMarketplaceTradeUrl(a.candidate.destination_ref);
    } catch {
      // 正常接线不可达（binding 恒为三平台形态，verify 门先拒 ref 不等）；
      // 防御：手造状态只落到 host 门，不放松 verify 强制门。
      return undefined;
    }
  })();
  const result = await executeHandoff({
    candidate: a.candidate,
    ledger: handoff.ledger,
    idempotency: handoff.idempotency,
    identity: {
      sender_identity: a.candidate.buyer_identity_ref,
      counterparty_identity: a.candidate.merchant_identity_ref,
      actor: "buyer",
    },
    capability: {
      capability: "com.harrylabsj.kiwi.shopping.negotiation",
      protocol_version: "1.0",
    },
    approval: async () => ({ approved: true, evidence: { via: "write-gate" } }),
    agreementReader: async () => ({
      agreement_id: agreement.agreement_id,
      negotiation_id: agreement.negotiation_id,
      agreed_terms: agreement.agreed_terms,
    }),
    urlSafety: async (url: string) => {
      if (collection.kind === "collection") {
        const safe = await validateExternalDestinationUrl(url, {
          expectedHost: new URL(collection.link.origin).hostname,
          maxRedirects: 0,
          onHop: (hop) => {
            if (hop !== collection.link.url) throw new CommerceError("invalid_input", "collection destination changed");
          },
        });
        const fresh = resolveTaskAlipayCollection(deps.store.taskEvents(a.task_id), Date.parse(deps.now()));
        if (safe.finalUrl !== collection.link.url || fresh.kind !== "collection" ||
            fresh.link.url !== collection.link.url || fresh.agreementId !== collection.agreementId ||
            fresh.termsDigest !== collection.termsDigest || deps.store.getTask(a.task_id)?.status !== "selected_nonbinding") {
          throw new CommerceError("invalid_input", "collection agreement no longer matches the approved destination");
        }
        return safe;
      }
      return validateExternalDestinationUrl(url, {
        ...(agreement.merchant_domain !== undefined ? { expectedHost: agreement.merchant_domain } : {}),
        ...(declaredHost !== undefined ? { allowlist: [declaredHost] } : {}),
        allowHttp: false,
        onHop: (hopUrl) => {
          if (isAlipayCollectionDestination(hopUrl)) {
            throw new CommerceError("invalid_input", "ordinary handoff cannot redirect to an Alipay collection destination");
          }
          if (launchTarget === undefined) return;
          let parsed: ReturnType<typeof parseMarketplaceTradeUrl>;
          try {
            parsed = parseMarketplaceTradeUrl(hopUrl);
          } catch {
            throw new CommerceError(
              "invalid_input",
              "destination hop left the marketplace trade form (same platform, same product id required)",
            );
          }
          if (!sameMarketplaceTarget(parsed, launchTarget)) {
            throw new CommerceError("invalid_input", "destination redirect changed platform product identity");
          }
        },
      });
    },
    ...(launchContext !== undefined ? { launchContext } : {}),
    now: deps.now,
  });
  if (collection.kind === "collection") {
    if (result.kind === "delivered" || result.kind === "already_delivered") {
      const handoffId = result.kind === "delivered" ? result.handoff.handoff_id : result.handoff_id;
      return alipayDeliveryResult(result.kind, handoffId, collection.link.negotiationId);
    }
    return { ok: false, status: result.kind, text: "支付宝收款入口未交付；请重新核对协议及其有效期。" };
  }
  const rendered = handoffResultText(result);
  return {
    ok: result.kind === "delivered" || result.kind === "already_delivered",
    status: result.kind,
    text: rendered.content.map((c) => ("text" in c ? c.text : "")).join("\n"),
  };
}
