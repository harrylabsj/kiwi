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
 * 入站 message/send 处理管线（WP2 核心，子规范 §24 / §20 / §28）。
 *
 * 顺序（全部 fail-closed）：
 *   1. 严格解析入站 A2A Message（inbound-message.ts）——失败 → schema_invalid；
 *   2. 提取 KNP envelope（Data Part 的 `knp_envelope`）——失败 → schema_invalid；
 *   3. validateEnvelope（schema / version / action-payload 匹配）——失败 →
 *      NegotiationValidationError.code 映射（未知版本 → protocol_version_unsupported）；
 *   4. verifyEnvelopeDigest——不一致 → schema_invalid（完整性失败，§19.2）；
 *   5. 协议幂等 check（(sender_identity, message_id)，§20）——同 key 同 digest →
 *      返回原结果；同 key 异 digest → idempotency_conflict；
 *   6. 串行锁（按幂等键）内重新 check（并发兜底），调用 NegotiationHandler；
 *   7. 生成 A2A Task、落 Ledger（message_received 事件，含 handler 结果证据）、
 *      幂等 commit（携带 ledger_event_id/digest 交叉引用，§22）。
 *
 * 入站内容永不触发本地工具、永不写入 Principal Memory（基线 §4.5 / §36-11/13）；
 * handler 异常与 ledger 异常都收敛为通用内部错误，不泄漏内部细节。
 */

import { uuidv7 } from "../../negotiation/domain/identifiers.js";
import { contentDigest } from "../../negotiation/jcs.js";
import { NegotiationValidationError } from "../../negotiation/domain/common.js";
import { validateEnvelope, validateWireEnvelope, verifyEnvelopeDigest } from "../../negotiation/domain/envelope.js";
import type { RfqReceiptRef } from "../rfq-receipt.js";
import type { NegotiationEnvelope } from "../../negotiation/domain/envelope.js";
import { IdempotencyConflictError, idempotencyKey } from "../../negotiation/idempotency/index.js";
import type { IdempotencyRecord, IdempotencyStore } from "../../negotiation/idempotency/index.js";
import { assertNoForbiddenContent, LedgerError, LedgerStore } from "../../negotiation/ledger/index.js";
import type { LedgerEvent, LedgerEventContent } from "../../negotiation/ledger/index.js";
import type { A2AMessage, A2ATask, A2ATaskState } from "../client/index.js";
import { extractKnpEnvelope, parseInboundMessage } from "./inbound-message.js";
import {
  fromNegotiationError,
  internalServerError,
  protocolCodeOf,
  protocolError,
  rateLimited,
  schemaInvalid,
  type ServerProtocolError,
} from "./errors.js";
import { A2AServerThrottle, domainFromUcpProfile, type ThrottleRequest } from "./throttle.js";
import { buyerFollowupQuery, hasBuyerFollowupQuery } from "../../merchant-core/support/buyer-followups.js";
import { hasAlipayQrRequest, parseAlipayQrInquiry } from "../../handoff/alipay-qr-request.js";
import { isQuoteHistoryRecall, parseHistoryQueryExtension } from "../../merchant-core/customer-memory/quote-history.js";
import type { TrustLevel } from "../../trust/identity/trust-policy.js";
import { isAnonymousIdentity } from "./identity.js";
import { isKnownTaskState, newArtifactId, newTaskId, TaskRegistry, type TaskOwner } from "./task-registry.js";
import type {
  InboundNegotiationContext,
  NegotiationHandler,
  NegotiationHandlerResult,
} from "./types.js";
import {
  defaultGenericResponder,
  newGenericContextId,
  type GenericMessageResponder,
} from "./generic-responder.js";

export interface InboundPipelineOptions {
  handler: NegotiationHandler;
  idempotency: IdempotencyStore;
  ledger: LedgerStore;
  segmentPayloads?: boolean;
  tasks: TaskRegistry;
  now: () => string;
  logError: (message: string, err: unknown) => void;
  /** WP3 §31 反滥用限流（可选；配置后判定在认证之后、schema 校验之前）。 */
  throttle?: A2AServerThrottle;
  /** 通用（非 KNP）A2A 消息响应器（issue 10 / TCK）；缺省用 spec 一致的回显。 */
  genericResponder?: GenericMessageResponder;
  /** 商家运营统计接缝（可选，仅 merchant 节点注入）：message_received 落账
   *  成功后本地记录买家触达。记录失败绝不阻断消息处理。 */
  stats?: BuyerContactRecorder;
}

/** 商家运营统计记录接缝（src/merchant/stats-store.ts 实现；结构化类型解耦）。 */
export interface BuyerContactRecorder {
  recordBuyerContact(event: BuyerContactRecord): void;
}

export interface BuyerContactRecord {
  message_id: string;
  buyer_identity: string;
  negotiation_id: string;
  exchange_id: string;
  action: string;
  skus: string[];
  occurred_at: string;
}

/**
 * 防御性提取 envelope 中讨论的 SKU（untrusted 输入已过 schema 校验，此处仍不假设
 * 形状）：rfq → payload.items；offer → payload.terms.items；counter_offer →
 * payload.proposed_terms.items；conditional_offer → payload.base_terms.items。
 * inquiry 只读取明确的 subject.sku，无商品指向时不推测。
 */
export function extractEnvelopeSkus(envelope: NegotiationEnvelope): string[] {
  const payload = envelope.payload as unknown as Record<string, unknown>;
  const skus: string[] = [];
  const collect = (container: unknown): void => {
    if (container === null || typeof container !== "object") return;
    const items = (container as Record<string, unknown>)["items"];
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (item === null || typeof item !== "object") continue;
      const sku = (item as Record<string, unknown>)["sku"];
      if (typeof sku === "string" && sku !== "") skus.push(sku);
    }
  };
  if (envelope.action === "inquiry" && payload.type === "inquiry") {
    const subject=payload.subject;
    if (subject && typeof subject==="object") {
      const sku=(subject as Record<string,unknown>).sku;
      if(typeof sku==="string" && sku.trim() && sku.trim().length<=256 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku.trim())) skus.push(sku.trim());
    }
  }
  collect(payload);
  collect(payload["terms"]);
  collect(payload["proposed_terms"]);
  collect(payload["base_terms"]);
  return skus;
}

export interface SendMessageCaller {
  senderIdentity: string;
  remoteAddress?: string;
  /** 可信代理转发的客户端地址；仅用于对端标识/限流，不参与认证。 */
  clientAddress?: string;
  /** 对端 UCP-Agent 头声明的 platform profile URI（WP3 §25.1，可选）。 */
  ucpAgentProfile?: string;
  /** 对端 trust level（throttle 档位映射，缺省 T0）。 */
  trustLevel?: TrustLevel;
  /** 身份是否经过验签（缺省 false → throttle 按 remoteAddress 且限额更严）。 */
  identityVerified?: boolean;
  /** WP1 指纹变更短期降档信号。 */
  fingerprintChanged?: boolean;
}

export interface SendMessageInput {
  message: unknown;
  contextId?: unknown;
  /** Internal dispatch context; never populated from client params. */
  pausedNewInquiry?: ServerProtocolError | undefined;
}

export interface SendMessageResult {
  task: A2ATask;
  /** 新处理的落账事件；幂等重放时为 undefined。 */
  ledgerEvent?: LedgerEvent;
}

/** 通用（非 KNP）消息的归一化响应：task（已入库）或 message（1.0 wire）。 */
export type GenericSendResult =
  | { task: A2ATask }
  | { message: Record<string, unknown> };

// ---------------------------------------------------------------------------
// 按幂等键串行化：防止并发同 key 请求双执行 handler
// ---------------------------------------------------------------------------

const locks = new Map<string, Promise<void>>();

// 审查 K-M16：幂等文件惰性清理节流——此前每条入站消息都全量 sweep
// （readdir 扫描全部 idem-*.json 并逐一读取），忙时开销随规模线性放大。
// 改每 IDEMPOTENCY_SWEEP_INTERVAL_MS 至多一次；首次调用必执行（0 起点）。
const IDEMPOTENCY_SWEEP_INTERVAL_MS = 5 * 60_000;
const lastIdempotencySweepAt = new Map<string, number>();
const MAX_IDEMPOTENCY_SWEEP_SCOPES = 4096;

function rememberSuccessfulSweep(scope: string, nowMs: number): void {
  // Only sweep timestamps are evicted. Eviction may cause an extra sweep, never
  // releases an active request lock or an unknown idempotency claim.
  if (
    !lastIdempotencySweepAt.has(scope) &&
    lastIdempotencySweepAt.size >= MAX_IDEMPOTENCY_SWEEP_SCOPES
  ) {
    const oldest = lastIdempotencySweepAt.keys().next();
    if (!oldest.done) lastIdempotencySweepAt.delete(oldest.value);
  }
  lastIdempotencySweepAt.set(scope, nowMs);
}


async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const tail = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const myTurn = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = tail.then(() => myTurn);
  locks.set(key, chained);
  await tail;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Task 构造 / 幂等结果还原
// ---------------------------------------------------------------------------

function validateTaskState(value: A2ATaskState | undefined): A2ATaskState {
  if (value === undefined) return "completed";
  if (!isKnownTaskState(value)) {
    throw internalServerError();
  }
  return value;
}

/** 由 handler 结果构造 A2ATask。仅 accepted / declined 进入此路径（error 已提前抛）。 */
function buildTask(
  result: NegotiationHandlerResult,
  ctx: InboundNegotiationContext,
  now: () => string,
): A2ATask {
  if (result.kind === "error") {
    // 防御性：pipeline 在 handlerResult.kind === "error" 时已抛协议错误，不应走到这里。
    throw internalServerError();
  }
  const state = validateTaskState(result.taskState);
  const task: A2ATask = { id: ctx.taskId, status: { state, timestamp: now() } };
  if (ctx.contextId !== undefined) task.contextId = ctx.contextId;

  let message: A2AMessage | undefined;
  if (result.kind === "accepted") {
    message = result.message;
    if (result.artifactParts !== undefined) {
      task.artifacts = [{ artifactId: newArtifactId(), parts: result.artifactParts }];
    }
  } else {
    message = {
      role: "agent",
      parts: [
        ...(result.message !== undefined ? [{ kind: "text" as const, text: result.message }] : []),
        {
          kind: "data",
          data: {
            decline: true, reason_code: result.reasonCode ?? "declined",
            ...(result.approvalStatus === undefined ? {} : { approval_status: result.approvalStatus }),
          },
        },
      ],
      messageId: `msg_${uuidv7()}`,
    };
  }
  if (message !== undefined) task.status.message = message;
  return task;
}

function isTaskLike(value: unknown): value is A2ATask {
  if (value === null || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.length === 0) return false;
  if (obj.status === null || typeof obj.status !== "object") return false;
  const status = obj.status as Record<string, unknown>;
  return isKnownTaskState(status.state);
}

/** 幂等重放：从已落账 outcome 还原原结果 task。 */
function outcomeToTask(outcome: IdempotencyRecord["outcome"]): A2ATask {
  if (outcome.kind !== "ok" || outcome.result === undefined) {
    throw internalServerError();
  }
  const record = outcome.result as Record<string, unknown>;
  const task = record["task"];
  if (!isTaskLike(task)) throw internalServerError();
  return task;
}

// ---------------------------------------------------------------------------
// InboundPipeline
// ---------------------------------------------------------------------------

export class InboundPipeline {
  private readonly handler: NegotiationHandler;
  private readonly idempotency: IdempotencyStore;
  private readonly coordinationScope: string;
  private readonly ledger: LedgerStore;
  private readonly segmentPayloads: boolean;
  private readonly tasks: TaskRegistry;
  private readonly now: () => string;
  private readonly logError: (message: string, err: unknown) => void;
  private readonly throttle: A2AServerThrottle | undefined;
  private readonly genericResponder: GenericMessageResponder;
  private readonly stats: BuyerContactRecorder | undefined;

  constructor(options: InboundPipelineOptions) {
    this.handler = options.handler;
    this.idempotency = options.idempotency;
    this.coordinationScope = options.idempotency.coordinationScope();
    this.ledger = options.ledger;
    this.segmentPayloads = options.segmentPayloads === true;
    this.tasks = options.tasks;
    this.now = options.now;
    this.logError = options.logError;
    this.throttle = options.throttle;
    this.genericResponder = options.genericResponder ?? defaultGenericResponder;
    this.stats = options.stats;
  }

  private toThrottleRequest(caller: SendMessageCaller): ThrottleRequest {
    return {
      identity: caller.senderIdentity,
      remoteAddress: caller.clientAddress ?? caller.remoteAddress,
      domain: domainFromUcpProfile(caller.ucpAgentProfile),
      identityVerified: caller.identityVerified,
      trustLevel: caller.trustLevel,
      fingerprintChanged: caller.fingerprintChanged,
    };
  }

  /** 从已落账 message_received 事件还原最小 A2ATask（P1-05 恢复路径）。
   *  事件携带 remote_task_id + outcome.task_state（§24.5）；消息正文不落账，
   *  恢复的任务不含 message（与幂等重放路径的完整 task 不同，可接受）。 */
  private taskFromLedgerEvent(event: LedgerEvent): A2ATask | null {
    const taskId = event.remote_task_id;
    if (typeof taskId !== "string" || taskId.length === 0) return null;
    const result = event.outcome.kind === "ok" ? event.outcome.result : undefined;
    const state = result === undefined ? undefined : result["task_state"];
    if (!isKnownTaskState(state)) return null;
    return { id: taskId, status: { state } };
  }

  /**
   * 审查 P1-05：以 Ledger 为持久事实的幂等恢复——消息已落账（message_received）
   * 但幂等未 commit（commit 失败 / append 与 commit 之间崩溃的窗口）时，重试
   * 必须**不重复执行 handler**（至多一次）。三个调用点：
   *   - 幂等 check 返回 "new" 但 Ledger 已有同 message_id → 恢复（不跑 handler）；
   *   - ledger.append 成功后 commit 失败 → 从刚落账的事件恢复并返回稳定响应；
   *   - ledger.append 抛 ledger_duplicate_content（P2-E，首次落账成功）→ 恢复。
   *
   * digest 必须与链上证据一致：同 message_id 异 digest = 恶意重放 → conflict
   * fail-closed。补 commit 是 best-effort（失败不阻断恢复响应，ledger 仍是持久
   * 事实，下一次重试仍走本条恢复路径）。
   */
  private recoverFromLedgerEvidence(
    senderIdentity: string,
    envelope: NegotiationEnvelope,
    prior: { event: LedgerEvent },
    taskOverride?: A2ATask,
    idempotencyDigest: string = envelope.digest,
  ): SendMessageResult {
    // 防御性 sender 一致性（fail-closed）：链上证据必须归属当前 sender——幂等
    // 主键是 (sender_identity, message_id)，他人消息的证据不得被当作自己的。
    // 调用点已按 sender 过滤；此处兜底。
    if (prior.event.identity.sender_identity !== senderIdentity) {
      throw internalServerError();
    }
    const priorRequestDigest = prior.event.outcome.kind === "ok"
      ? prior.event.outcome.result?.request_digest ?? prior.event.wire_digest
      : prior.event.wire_digest;
    if (priorRequestDigest !== idempotencyDigest) {
      throw protocolError(
        "idempotency_conflict",
        `message_id ${envelope.message_id} already processed with a different digest (ledger evidence, §20.3)`,
      );
    }
    // taskOverride：commit 失败恢复路径传入本回合完整 task（含 message）；
    // ledger 守卫/duplicate 恢复路径无内存 task，按事件 remote_task_id 还原最小 task。
    const task = taskOverride ?? this.taskFromLedgerEvent(prior.event);
    if (task === null) {
      throw internalServerError();
    }
    try {
      this.idempotency.commit({
        sender_identity: senderIdentity,
        message_id: envelope.message_id,
        digest: idempotencyDigest,
        negotiation_id: envelope.negotiation_id,
        outcome: { kind: "ok", result: { task } },
        ledger_event_id: prior.event.event_id,
        ledger_event_digest: prior.event.event_digest,
      });
      this.idempotency.clearInFlight(senderIdentity, envelope.message_id);
    } catch (commitErr) {
      this.logError("idempotency commit failed during ledger recovery", commitErr);
    }
    return { task, ledgerEvent: prior.event };
  }

  /** message/send 入站处理（限流 → 校验 → 幂等 → handler → Ledger → 幂等 commit）。 */
  async sendMessage(
    input: SendMessageInput,
    caller: SendMessageCaller,
  ): Promise<SendMessageResult> {
    // 惰性清理（评审项 L2 / 审查 K-M16）：negotiation 幂等文件的 sweep 此前
    // 无调用方，过期行永久保留、磁盘无界增长。入站消息处理是低频操作，但每条
    // 都全量扫文件仍随规模线性放大——节流为每 IDEMPOTENCY_SWEEP_INTERVAL_MS 一次。
    try {
      const nowIso = this.now();
      const nowMs = Date.parse(nowIso);
      const lastSweep = lastIdempotencySweepAt.get(this.coordinationScope);
      if (Number.isFinite(nowMs) && (lastSweep === undefined || nowMs - lastSweep >= IDEMPOTENCY_SWEEP_INTERVAL_MS)) {
        this.idempotency.sweep(nowIso);
        rememberSuccessfulSweep(this.coordinationScope, nowMs);
      }
    } catch {
      // 清理失败不影响消息处理（fail-safe 方向；下次再试）。
    }
    // 0. WP3 §31 反滥用：认证之后、schema 校验之前的限流判定（fail-closed）。
    const th = this.throttle;
    const tReq = th === undefined ? undefined : this.toThrottleRequest(caller);
    if (th !== undefined && tReq !== undefined) {
      const decision = th.check(tReq);
      if (!decision.allowed) {
        throw rateLimited(decision.retryAfterSeconds, decision.reason);
      }
      const slot = th.enterTask(tReq);
      if (!slot.ok) {
        throw rateLimited(slot.retryAfterSeconds, slot.reason);
      }
    }

    try {
      // 1-2. A2A Message schema + KNP envelope 提取（untrusted，fail-closed）。
      const message = parseInboundMessage(input.message);
      const contextId =
        input.contextId === undefined ? message.contextId : requireContextId(input.contextId);
      const envelopeRaw = extractKnpEnvelope(message);

      // 3. KNP envelope schema / version / action-payload 校验。
      let envelope: NegotiationEnvelope;
      try {
        envelope = validateEnvelope(envelopeRaw);
      } catch (err) {
        if (err instanceof NegotiationValidationError) throw fromNegotiationError(err);
        throw err;
      }

      // 4. wire digest 一致性（完整性，§19.2）——对 **raw wire 形状**复核
      //（review 2-5/3-9：重建对象会丢 schema 允许的嵌套扩展；顶层未知键已在
      // validateEnvelope 显式拒绝，raw 复核不引入未契约字段）。
      if (!verifyEnvelopeDigest(envelopeRaw as unknown as NegotiationEnvelope)) {
        throw schemaInvalid("envelope digest mismatch (wire digest does not match content)");
      }

      const senderIdentity = caller.senderIdentity;
      const key = idempotencyKey(senderIdentity, envelope.message_id);
      // 买家识别与交易回执 · K2/A6：message metadata（如委托声明）不进 KNP
      // envelope digest，但属于操作语义——同一 message ID 相同 KNP 内容但
      // 不同委托不得被缓存为同一操作。无 metadata 时摘要与既有 wire digest
      // 完全一致（零迁移影响）；携带 metadata 时取复合摘要。
      const idempotencyDigest =
        message.metadata === undefined
          ? envelope.digest
          : contentDigest({ envelope: envelope.digest, metadata: message.metadata } as never);

      const inquirySubject = (envelope.payload as { subject?: unknown }).subject;
      const privateAgreementRead = envelope.action === "inquiry" && hasAlipayQrRequest(inquirySubject);
      if (input.pausedNewInquiry !== undefined) {
        const binding = privateAgreementRead && envelope.actor === "buyer" ? parseAlipayQrInquiry(inquirySubject) : undefined;
        const agreementRead = binding !== undefined && binding.negotiation_id !== envelope.negotiation_id;
        const followup=envelope.action==="inquiry"&&envelope.actor==="buyer"&&caller.identityVerified===true
          ?buyerFollowupQuery(inquirySubject):undefined;
        const followupRead=followup!==undefined&&followup.negotiation_id!==envelope.negotiation_id&&
          Object.keys(inquirySubject as object).length===1;
        if (!agreementRead && !followupRead) {
          // A verified counter/accept can resume the original negotiation after restart.
          // A new RFQ or another buyer's context alone is never continuation evidence.
          if (!caller.identityVerified || isAnonymousIdentity(senderIdentity) || envelope.actor !== "buyer" ||
              envelope.action === "rfq" || envelope.action === "inquiry") throw input.pausedNewInquiry;
          let existing = false;
          try {
            existing = this.ledger.verifiedEvents(envelope.negotiation_id).some((event) =>
              event.event_kind === "message_received" && event.negotiation_id === envelope.negotiation_id &&
              event.identity.actor === "buyer" && event.identity.sender_identity === senderIdentity &&
              event.identity.counterparty_identity === senderIdentity && event.remote_context_id === contextId);
          } catch { /* Missing or damaged evidence leaves reception paused. */ }
          if (!existing) throw input.pausedNewInquiry;
        }
      }
      const privateHistoryRead = envelope.action === "inquiry" &&
        (privateAgreementRead || hasBuyerFollowupQuery(inquirySubject) ||
          parseHistoryQueryExtension(inquirySubject) !== undefined ||
          isQuoteHistoryRecall(envelope.public_message ?? ""));
      const contextFor = (taskId: string): InboundNegotiationContext => ({
        envelope, message, taskId, contextId, senderIdentity,
        identityVerified: caller.identityVerified === true,
        remoteAddress: caller.clientAddress ?? caller.remoteAddress,
        ucpAgentProfile: caller.ucpAgentProfile,
      });
      const freshHistory = async (context: InboundNegotiationContext): Promise<SendMessageResult> => {
        const result = await this.handler.handle(context);
        if (result.kind === "error") throw protocolError(result.protocolCode, result.message);
        return { task: buildTask(result, context, this.now) };
      };
      return await withKeyLock(`${this.coordinationScope}\0${key}`, async () => {
        // 5. 幂等三态判定（锁内重新判定，防 check/commit 并发窗口）。
        const decision = this.idempotency.check({
          sender_identity: senderIdentity,
          message_id: envelope.message_id,
          digest: idempotencyDigest,
        });
        if (decision.status === "replayed") {
          if (privateHistoryRead) return freshHistory(contextFor(newTaskId()));
          return { task: outcomeToTask(decision.record.outcome) };
        }
        if (decision.status === "conflict") {
          throw protocolError(
            "idempotency_conflict",
            `message_id ${envelope.message_id} already processed with a different digest (replay conflict, §20.3)`,
          );
        }
        if (decision.status === "unknown") {
          // review 3-4：幂等记录损坏 = 结果未知——与 in-flight 崩溃窗口同语义，
          // 要求对账；绝不按 new 重跑 handler。
          throw protocolError(
            "reconciliation_required",
            `message_id ${envelope.message_id} has an unreadable idempotency record; result unknown — reconcile before retrying`,
          );
        }

        // 审查 P1-05：幂等索引无记录但 Ledger 已落账同 (sender, message_id)（commit
        // 失败 / append 与 commit 之间崩溃的窗口）→ 以 Ledger 为持久事实恢复，
        // handler 不重复执行（至多一次）。**按 sender 过滤**：幂等主键是
        // (sender_identity, message_id)（§20），不同 sender 用同 message_id 是
        // 独立消息（sender 隔离），不得被他人消息的证据短路。
        const priorOnLedger = this.ledger.findByMessageId(envelope.message_id);
        if (priorOnLedger !== null && priorOnLedger.event.identity.sender_identity === senderIdentity) {
          const { outcome, wire_digest } = priorOnLedger.event;
          const priorDigest = outcome.kind === "ok" ? outcome.result?.request_digest ?? wire_digest : wire_digest;
          if (priorDigest !== idempotencyDigest) {
            throw protocolError("idempotency_conflict", "ledger evidence has a different request digest");
          }
          const context = contextFor(priorOnLedger.event.remote_task_id ?? newTaskId());
          const accept = envelope.action === "accept_nonbinding"
            ? await this.handler.recoverAccept?.(context) : undefined;
          const restoredTask = accept === undefined ? undefined : buildTask(accept, context, this.now);
          const recovered = this.recoverFromLedgerEvidence(senderIdentity, envelope, priorOnLedger, restoredTask, idempotencyDigest);
          return privateHistoryRead ? freshHistory(context) : recovered;
        }

        // 5.5 崩溃窗口守卫（T022）：若上一次处理"开始了但没留下提交记录"
        // （in-flight 标记仍在），说明业务结果未知——**不重跑 handler**（handler
        // 可能在落账/提交之前就已对外产生副作用，例如已发出报价），改为明确要求
        // 对账（协议词表 reconciliation_required）。任何年龄的未知标记都阻断（见 store）。
        const inFlight = this.idempotency.readInFlight(senderIdentity, envelope.message_id);
        const handlerCtx = contextFor(newTaskId());
        let recoveredAccept: NegotiationHandlerResult | undefined;
        if (inFlight !== null && inFlight.digest !== idempotencyDigest) {
          throw protocolError("idempotency_conflict", "in-flight message has a different request digest");
        }
        if (inFlight !== null && envelope.action === "accept_nonbinding") {
          recoveredAccept = await this.handler.recoverAccept?.(handlerCtx);
        }
        if (inFlight !== null && recoveredAccept === undefined && !privateHistoryRead) {
          throw protocolError(
            "reconciliation_required",
            `message_id ${envelope.message_id} has an unfinished attempt (started at ${inFlight.started_at}); ` +
              "result unknown — reconcile before retrying",
          );
        }
        // Deterministic local recording policy must refuse before acquiring a new claim/handler effects.
        // Existing unknown attempts above remain unknown; never clear them merely because input is now refused.
        try { assertNoForbiddenContent(envelope); }
        catch (err) {
          if (err instanceof LedgerError && err.code === "ledger_forbidden_content") {
            throw schemaInvalid("envelope contains reserved content that must not be recorded");
          }
          throw err;
        }
        // 处理开始前落标记：标记随提交清除；进程若在此之前崩溃，标记会留下。
        if (inFlight === null) this.idempotency.markInFlight({
          sender_identity: senderIdentity,
          message_id: envelope.message_id,
          digest: idempotencyDigest,
        });

        // 6. 路由给 NegotiationHandler。
        const taskId = handlerCtx.taskId;
        let handlerResult: NegotiationHandlerResult;
        try {
          handlerResult = recoveredAccept ?? await this.handler.handle(handlerCtx);
        } catch (err) {
          this.logError(`negotiation handler "${this.handler.name}" failed`, err);
          throw internalServerError();
        }

        if (handlerResult.kind === "error") {
          // review 3-10（A316 校准撤回）：error/throw **不假定无效果**——
          // handler 可能已产生外部效果后才报 error，清 in-flight 会让同 ID
          // 重执行（A314 实证 effects=2）。declined 的正常 commit/clear 在
          // 下方既有路径；error 保持 unknown 屏障，要求对账。
          throw protocolError(handlerResult.protocolCode, handlerResult.message);
        }

        // 7. 生成任务 → 落 Ledger → 幂等 commit（证据交叉引用）。
        // 任务归属 = 本次调用的认证身份（T044）：匿名身份不参与私有任务，
        // 归属写入内存注册表并在 Ledger 事件里留存（恢复时据此过滤）。
        const task = buildTask(handlerResult, handlerCtx, this.now);
        const storedTask = privateHistoryRead ? { ...task, status: { state: task.status.state } } : task;
        if (privateHistoryRead) {
          delete storedTask.artifacts;
        } else {
          this.tasks.set(taskId, task, { identity: senderIdentity, identityVerified: caller.identityVerified === true });
        }

        let ledgerEvent: LedgerEvent;
        try {
          const eventContent: LedgerEventContent = {
            event_kind: "message_received",
            negotiation_id: envelope.negotiation_id,
            exchange_id: envelope.exchange_id,
            message_id: envelope.message_id,
            in_reply_to: envelope.in_reply_to,
            remote_context_id: contextId,
            remote_task_id: taskId,
            identity: {
              sender_identity: senderIdentity,
              // 验签身份已给出时，counterparty 侧优先用验签身份（与 buyer 侧
              // 记录对称，基线 §22）；无验签身份（匿名/loopback/静态 bearer）才
              // 回退 socket 地址 —— 此时身份不足以标识对端，地址是仅有的区分面。
              counterparty_identity:
                caller.identityVerified === true
                  ? senderIdentity
                  : (caller.clientAddress ?? caller.remoteAddress ?? senderIdentity),
              actor: envelope.actor,
            },
            capability: {
              capability: envelope.capability,
              protocol_version: envelope.protocol_version,
            },
            wire_digest: envelope.digest,
            wire_payload: envelope as unknown as Record<string, unknown>,
            // Only a non-content fact about a generated plain-text task response.
            // Not evidence of delivery. Do not copy messages or private lookup results.
            outcome: { kind: "ok", result: {
              task_id: taskId, task_state: task.status.state, request_digest: idempotencyDigest,
              ...(!privateHistoryRead && envelope.action==="inquiry" && envelope.actor==="buyer" &&
                task.status.message?.role==="agent" && task.status.message.parts.length>0 &&
                task.status.message.parts.every(part=>part.kind==="text" && !!part.text.trim())
                ? {inquiry_reply_generated_at:task.status.timestamp} : {}),
            } },
            occurred_at: envelope.created_at,
          };
          ledgerEvent = this.segmentPayloads
            ? this.ledger.appendSegmented(eventContent)
            : this.ledger.append(eventContent);
        } catch (err) {
          if (err instanceof LedgerError && err.code === "ledger_forbidden_content") {
            // 内容策略违规：envelope 携带 ledger 不得记录的保留键（§28/§36-5）。
            throw schemaInvalid("envelope contains reserved content that must not be recorded");
          }
          if (err instanceof LedgerError && err.code === "ledger_duplicate_content") {
            // 审查 P2-E + P1-05：append 成功、幂等 commit 前崩溃的窗口。重试时
            // 消息内容已落链（首次运行的处理结果），但幂等未 commit——此前走
            // internalServerError 且永不 commit，消息永久卡死；且恢复路径用
            // 本轮新 taskId 查 remote_task_id 恒 miss（事件携带首次的 taskId）。
            // 统一走 ledger 恢复（digest 校验 + 按事件 remote_task_id 还原任务 +
            // 补 commit）：客户端拿到稳定响应，后续重试直接命中幂等短接或 ledger
            // 守卫，handler 至多一次。真实恶意重放（同 message_id 异 digest）在
            // digest 校验层 fail-closed（idempotency_conflict）。
            const prior = this.ledger.findByMessageId(envelope.message_id);
            if (prior === null) {
              this.logError("ledger duplicate but prior event unrecoverable", err);
              throw internalServerError();
            }
            return this.recoverFromLedgerEvidence(senderIdentity, envelope, prior, undefined, idempotencyDigest);
          }
          this.logError("ledger append failed", err);
          throw internalServerError();
        }

        // 商家运营统计（可选接缝，仅 merchant 节点注入）：message_received 落账
        // 成功即恰好一次（幂等重放/恢复路径都到不了这里）。统计是本地旁路——
        // 记录失败绝不阻断消息处理，只进服务端日志。
        if (this.stats !== undefined && !privateAgreementRead && !hasBuyerFollowupQuery(inquirySubject)) {
          try {
            this.stats.recordBuyerContact({
              message_id: envelope.message_id,
              buyer_identity: senderIdentity,
              negotiation_id: envelope.negotiation_id,
              exchange_id: envelope.exchange_id,
              action: envelope.action,
              skus: extractEnvelopeSkus(envelope),
              occurred_at: envelope.created_at,
            });
          } catch (statsErr) {
            this.logError("buyer contact stats recording failed", statsErr);
          }
        }

        try {
          this.idempotency.commit({
            sender_identity: senderIdentity,
            message_id: envelope.message_id,
            digest: idempotencyDigest,
            negotiation_id: envelope.negotiation_id,
            outcome: { kind: "ok", result: { task: storedTask } },
            ledger_event_id: ledgerEvent.event_id,
            ledger_event_digest: ledgerEvent.event_digest,
          });
          // 提交成功 → 清除"处理已开始"标记（T022：窗口就此关闭）。
          this.idempotency.clearInFlight(senderIdentity, envelope.message_id);
        } catch (err) {
          // commit 的并发兜底（异 digest）——本锁内不应发生；仍 fail-closed。
          if (err instanceof IdempotencyConflictError) {
            throw protocolError(
              "idempotency_conflict",
              `message_id ${envelope.message_id} already processed with a different digest`,
            );
          }
          // 审查 P1-05：commit 失败（非冲突，磁盘/瞬时）——message_received 已
          // 落账。从 ledger 恢复并补 commit（best-effort），返回稳定响应而不是
          // 抛错：否则客户端重试时幂等索引仍无记录 → handler 重复执行（双份
          // agreement）。taskOverride 传本回合完整 task（含 message）。ledger
          // 守卫兜底：即使客户端重试，也命中恢复路径。
          this.logError("idempotency commit failed; recovering from ledger evidence", err);
          this.recoverFromLedgerEvidence(senderIdentity, envelope, { event: ledgerEvent }, storedTask, idempotencyDigest);
          return { task };
        }

        return { task, ledgerEvent };
      });
    } catch (err) {
      // schema_invalid 计入 malformed budget（独立于正常限流；WP3 §31）。
      if (th !== undefined && tReq !== undefined && protocolCodeOf(err) === "schema_invalid") {
        th.recordMalformed(tReq);
      }
      throw err;
    } finally {
      // 释放并发槽（幂等；与限流判定中的 enterTask 配对）。
      if (th !== undefined && tReq !== undefined) th.leaveTask(tReq);
    }
  }

  /** 按上下文 id 找既有任务（M4 §5.4/T012：区分"新询价"与"既有会话续聊"）。 */
  findTaskByContextId(contextId: string, owner?: TaskOwner): A2ATask | undefined {
    return this.tasks.findByContextId(contextId, owner);
  }

  /** tasks/get：内存优先，miss 时回退 Ledger 视图（§23 恢复第 4 步）。
   *  **归属过滤**：非本人（或匿名）一律 null——不区分"不存在"与"非本人"。 */
  async getTask(taskId: string, owner: TaskOwner): Promise<A2ATask | null> {
    const inMemory = this.tasks.get(taskId, owner);
    if (inMemory !== null) return inMemory;
    return this.tasks.resolveFromLedger(this.ledger, taskId, owner);
  }

  /** 只读、已验签的原 RFQ 回执。仅凭 in-flight、缺失或不吻合的证据不返回任务。 */
  getRfqReceipt(ref: RfqReceiptRef, owner: TaskOwner): A2ATask | null {
    if (!owner.identityVerified || isAnonymousIdentity(owner.identity)) return null;
    const record = this.idempotency.get(owner.identity, ref.message_id);
    if (record === null || record.sender_identity !== owner.identity || record.message_id !== ref.message_id ||
        record.negotiation_id !== ref.negotiation_id || record.outcome.kind !== "ok") return null;
    const task = (record.outcome.result as { task?: unknown } | undefined)?.task;
    if (!isTaskLike(task)) return null;
    const event = this.ledger.verifiedEvents(ref.negotiation_id).find((e) =>
      e.event_kind === "message_received" && e.message_id === ref.message_id &&
      e.negotiation_id === ref.negotiation_id && e.wire_digest === ref.wire_digest &&
      e.identity.actor === "buyer" && e.identity.sender_identity === owner.identity &&
      e.identity.counterparty_identity === owner.identity && e.remote_task_id === task.id &&
      e.remote_context_id === task.contextId && e.event_id === record.ledger_event_id &&
      e.event_digest === record.ledger_event_digest);
    if (event === undefined) return null;
    const payload = this.ledger.resolvePayload(event);
    if (payload.outcome.kind !== "ok" || payload.outcome.result?.request_digest !== record.digest ||
        payload.outcome.result?.task_state !== task.status.state) return null;
    const wire = validateWireEnvelope(payload.wire_payload);
    if (wire.action !== "rfq" || wire.actor !== "buyer" || wire.message_id !== ref.message_id ||
        wire.negotiation_id !== ref.negotiation_id || wire.digest !== ref.wire_digest) return null;
    // 不将旧结果冒充当前结果。内存命中直接返回当前任务：商家侧任务状态流转（取消/完成/拒绝）目前只
    // 存在于内存（TaskRegistry），账本仅记录 intake 状态——若内存命中时仍用
    // 账本覆盖，会把已取消等较新的内存状态倒退回 intake 快照（例如买家取消后
    // 经回执读出 submitted）。验收修订（2026-11-29）：覆盖仅限内存 miss。
    const inMemory = this.tasks.get(task.id, owner);
    if (inMemory !== null) return inMemory;
    // 内存 miss（重启恢复）才回退账本：查该协商该任务的后续事件，取最新
    // task_state 覆盖 intake 快照（账本有而内存无的持久事实）；没有后续状态
    // 事件时返回原历史快照。
    let latestState: string | undefined;
    for (const entry of this.ledger.verifiedEvents(ref.negotiation_id)) {
      if (entry.remote_task_id !== task.id) continue;
      const resolved = this.ledger.resolvePayload(entry);
      const result = resolved.outcome.kind === "ok" ? resolved.outcome.result : undefined;
      const state = result === undefined ? undefined : result["task_state"];
      if (typeof state === "string" && isKnownTaskState(state)) latestState = state;
    }
    if (latestState !== undefined && latestState !== task.status.state) {
      return { ...task, status: { ...task.status, state: latestState as A2ATask["status"]["state"] } };
    }
    return task;
  }

  /** ListTasks（issue 10 / TCK CORE-LIST）：返回**本人**任务列表。 */
  listTasks(owner: TaskOwner): { tasks: A2ATask[] } {
    return { tasks: this.tasks.list(owner) };
  }

  /** CancelTask（issue 10 / TCK CORE-CANCEL）：仅本人任务可取消。 */
  cancelTask(
    taskId: string,
    owner: TaskOwner,
  ): { ok: boolean; outcome: "canceled" | "not_found" | "not_cancelable" } {
    return this.tasks.cancel(taskId, owner);
  }

  /**
   * 通用 A2A 消息（issue 10 / TCK CORE-SEND/EXECUTION-MODE/MULTI）：无 KNP
   * envelope 的普通消息不进磋商管线——交给通用响应器（缺省：完成任务 + 回显
   * parts 为 artifact + 生成 contextId）。让 A2A 1.0 server 对任意消息合规
   * （KNP 是扩展，非 A2A 必载）。响应器可注入（TCK 参考场景）。
   */
  async sendGenericMessage(
    message: Record<string, unknown>,
    owner: TaskOwner & {
      remoteAddress?: string;
      clientAddress?: string;
      ucpAgentProfile?: string;
      trustLevel?: TrustLevel;
      fingerprintChanged?: boolean;
    },
  ): Promise<GenericSendResult> {
    // review P1-9：1.0 通用消息此前完全绕过限流/并发槽，任意匿名客户端可
    // 高频写入 TaskRegistry 并触发接待引擎。与 KNP 路径同一判定序列。
    const th = this.throttle;
    let tReq: ThrottleRequest | undefined;
    if (th !== undefined) {
      tReq = {
        identity: owner.identity,
        remoteAddress: owner.clientAddress ?? owner.remoteAddress,
        domain: domainFromUcpProfile(owner.ucpAgentProfile),
        identityVerified: owner.identityVerified,
        trustLevel: owner.trustLevel,
        fingerprintChanged: owner.fingerprintChanged,
      };
      const decision = th.check(tReq);
      if (!decision.allowed) {
        throw rateLimited(decision.retryAfterSeconds, decision.reason);
      }
      // 审查 P1（2026-11-10 复核）：与 KNP 路径同构——并发槽必须检查
      // slot.ok 且在 finally 释放，否则通用消息只占不放，最终连 KNP 一起 429。
      const slot = th.enterTask(tReq);
      if (!slot.ok) {
        throw rateLimited(slot.retryAfterSeconds, slot.reason);
      }
    }
    try {
      const taskId = newTaskId();
    const contextId =
      typeof message.contextId === "string" && message.contextId.length > 0
        ? message.contextId
        : newGenericContextId();
    const result = await this.genericResponder({
      message,
      taskId,
      contextId,
      identity: owner.identity,
      identityVerified: owner.identityVerified,
      now: this.now,
    });
    if (result.task !== undefined) {
      const t = result.task;
      // 1.0 通用路径是 raw 透传：task 的 message/artifacts 保持 1.0 wire 形状
      // （统一 Part），非 0.3 建模——类型经 unknown 放宽是有意的。
      const task: A2ATask = {
        id: taskId,
        status: {
          state: t.state,
          timestamp: this.now(),
          ...(t.statusMessage !== undefined
            ? { message: t.statusMessage as unknown as A2AMessage }
            : {}),
        },
        ...(t.contextId !== undefined ? { contextId: t.contextId } : {}),
        ...(t.artifacts !== undefined
          ? { artifacts: t.artifacts as unknown as A2ATask["artifacts"] }
          : {}),
      };
      this.tasks.set(taskId, task, owner);
      return { task };
    }
    // 响应器契约：task XOR message；两者皆缺即内部错误（fail-closed）。
    if (result.message === undefined) throw internalServerError();
    return { message: result.message };
    } finally {
      if (th !== undefined && tReq !== undefined) th.leaveTask(tReq);
    }
  }

  /** 内存任务注册表是否已存在**本人**任务（issue 10 / TCK CORE-MULTI-004）。 */
  hasTask(taskId: string, owner: TaskOwner): boolean {
    return this.tasks.get(taskId, owner) !== null;
  }
}

function requireContextId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw schemaInvalid("params/contextId must be a non-empty string");
  }
  return value;
}
