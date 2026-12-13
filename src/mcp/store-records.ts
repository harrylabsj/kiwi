import type { DatabaseSync } from "node:sqlite";
import { contentDigest } from "../negotiation/jcs.js";
import { parseActivity, InvalidRecord } from "./store-record-input.js";
import { orderNumberRef, validRecordId } from "./store-order-query.js";
import { OrderRepository, type OrderRecordV2 } from "../merchant-core/orders/repository.js";
import { FollowUpRepository } from "../merchant-core/followup/repository.js";
import { inImmediateTransaction } from "../merchant-core/storage/transaction.js";
import type { MerchantOperationsFacade } from "../merchant-core/ops/facade.js";
import type { GovernanceRuntime } from "../merchant-core/ownership/runtime.js";

type Input = Record<string, unknown>;
function reject(code: string): never {
  throw new InvalidRecord(code);
}
/** Verify the original immutable report, not just the existence of a
 * replay key. Never return line amounts or a copy of the merchant's receipt. */
export function createOrderReceiptCheck(db: DatabaseSync, merchant: string, actor: string) {
  const now = () => new Date().toISOString();
  const journal = new FollowUpRepository({ db, now });
  const orders = new OrderRepository({ db, now });
  return (row: OrderRecordV2, originalLines?:ReturnType<OrderRepository["listLines"]>): boolean => {
    if (
      !actor ||
      row.merchant_id !== merchant ||
      row.evidence_source!=="manual_report" || row.source_version!==null || row.verified_at!==null ||
      row.source_account_id !== merchant ||
      row.source_namespace !== "workbuddy-manual" ||
      !validRecordId(row.record_id)
    )
      return false;
    const key = orderNumberRef(row.external_order_id);
    const prior = journal.readIdempotent(merchant, "store-record-v1:" + key);
    if (
      prior?.operation !== "workbuddy.manual_order" ||
      JSON.parse(prior.result)?.record_id !== row.record_id
    )
      return false;
    const lines = (originalLines?[...originalLines]:orders.listLines(row.record_id))
      .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
    const input = {
      action: "manual_order",
      key,
      order_no: row.external_order_id,
      currency: row.currency,
      lines,
      total_minor: row.total_minor,
      observed_at: row.observed_at,
    };
    return (
      prior.requestDigest ===
      contentDigest({ operation: prior.operation, request: { actorId: actor, input } })
    );
  };
}
/** Local records only. Store and principal come from a verified owner session.
 * Commit business records and the non-sensitive replay receipt in one transaction. */
export function createStoreRecorder(options: {
  db: DatabaseSync;
  operations: MerchantOperationsFacade;
  ownerPrincipalId: string;
  governance: Pick<GovernanceRuntime, "featureEnabled" | "writeUnderOwnership">;
  now?: () => string;
}) {
  const { db, operations, governance } = options;
  const merchantId = operations.merchantId;
  const now = options.now ?? (() => new Date().toISOString());
  const journal = new FollowUpRepository({ db, now });
  const matchesOrder = createOrderReceiptCheck(db, merchantId, options.ownerPrincipalId);
  return (args: Input, actorId: string, store: string): Record<string, unknown> => {
    if (!actorId || actorId !== options.ownerPrincipalId || store !== merchantId)
      return { status: "blocked", code: "STORE_MISMATCH" };
    try {
      const input = parseActivity(args);
      const key = "store-record-v1:" + input.key;
      const operation = "workbuddy." + input.action;
      const request = { actorId, input };
      const write = () => {
        const prior = journal.readIdempotent(merchantId, key);
        if (prior) {
          if (
            prior.operation !== operation ||
            prior.requestDigest !== contentDigest({ operation, request })
          )
            return reject("RECORD_CONFLICT");
          const result = JSON.parse(prior.result);
          if (input.action === "manual_order") {
            if (!validRecordId(result?.record_id)) return reject("ORDER_RECEIPT_MISMATCH");
            const existing = operations.getOrder(result.record_id);
            if(existing?.source_version?.startsWith("kiwi.manual.v1."))return reject("ORDER_ALREADY_CORRECTED");
            if (
              !existing ||
              existing.external_order_id !== input.order_no ||
              !matchesOrder(existing)
            )
              return reject("ORDER_RECEIPT_MISMATCH");
          }
          return {
            status: "recorded",
            action: input.action,
            replay: true,
            record_id: result.record_id,
          };
        }
        let record_id: string;
        if (input.action === "manual_order") {
          if (Date.parse(input.observed_at) > Date.parse(now())) return reject("ORDER_IN_FUTURE");
          if (operations.listOrders().some((row) => row.external_order_id === input.order_no))
            return reject("RECORD_CONFLICT");
          const order = operations.recordManualOrder({
            source_namespace: "workbuddy-manual",
            source_account_id: merchantId,
            external_order_id: input.order_no,
            reported_by: actorId,
            observed_at: input.observed_at,
            currency: input.currency,
            total_minor: input.total_minor,
            lines: input.lines,
          });
          if (order.merchant_id !== merchantId || order.evidence_source !== "manual_report")
            return reject("STORE_MISMATCH");
          record_id = order.record_id;
        } else {
          const target = operations.getOpportunity(input.opportunity_id);
          if (
            !target ||
            target.merchant_id !== merchantId ||
            target.status === "CLOSED" ||
            target.revision !== input.expected_revision
          )
            return reject("OPPORTUNITY_CHANGED");
          if (Date.parse(input.due_at) <= Date.parse(now())) return reject("DUE_NOT_FUTURE");
          if (
            operations
              .listFollowUps({ opportunityId: input.opportunity_id })
              .some(
                (t) =>
                  t.action_type === "merchant_todo" &&
                  t.due_at === input.due_at &&
                  !["CANCELLED", "SUCCEEDED"].includes(t.status),
              )
          )
            return reject("DUPLICATE_TODO");
          const task = operations.scheduleFollowUp({
            opportunity_id: input.opportunity_id,
            action_type: "merchant_todo",
            trigger_event: "owner_requested",
            target_version: String(target.revision),
            due_at: input.due_at,
            max_attempts: 1,
            idempotency_key: key,
            payload: {},
          });
          if (
            task.merchant_id !== merchantId ||
            task.opportunity_id !== input.opportunity_id ||
            task.action_type !== "merchant_todo"
          )
            return reject("STORE_MISMATCH");
          record_id = task.task_id;
        }
        journal.saveIdempotent({ merchantId, key, operation, request, result: { record_id } });
        if (input.action === "manual_order") {
          const stored = operations.getOrder(record_id);
          if (!stored || !matchesOrder(stored)) return reject("ORDER_RECEIPT_MISMATCH");
        }
        return { status: "recorded", action: input.action, record_id, replay: false };
      };
      return governance.featureEnabled
        ? governance.writeUnderOwnership(write)
        : inImmediateTransaction(db, write);
    } catch (err) {
      if (err instanceof InvalidRecord) return { status: "blocked", code: err.message };
      return { status: "unknown", code: "CHECK_ORIGINAL_RECORD" };
    }
  };
}
