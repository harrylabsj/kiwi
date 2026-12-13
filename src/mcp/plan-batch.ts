import { productRevision } from "../cloud/product-edit.js";
import { randomBytes } from "node:crypto";
import { contentDigest } from "../negotiation/jcs.js";
import { FollowUpRepository } from "../merchant-core/followup/repository.js";
import { OperatingPlanError } from "../merchant-core/operating/types.js";
import { inImmediateTransaction } from "../merchant-core/storage/transaction.js";
import {
  checkPlan,
  planChange,
  localPlan,
  type ActivityContext,
  type PlanInput,
} from "./manage-activity.js";
import { InvalidRecord } from "./store-record-input.js";
import { parsePlanBatch, planRow } from "./plan-batch-input.js";

type Data = Record<string, unknown>;
type Review = {
  items: PlanInput[];
  grant: string;
  binding: string;
  stamp: string;
  expires: number;
};
const fail = (code: string): never => {
  throw new InvalidRecord(code);
};
const operation = "workbuddy.plan_batch";
export function createPlanBatch(ctx: ActivityContext) {
  const { operations, db, governance } = ctx;
  const now = ctx.now ?? (() => new Date().toISOString());
  const journal = new FollowUpRepository({ db, now });
  const reviews = new Map<string, Review>();
  const merchantId = operations.merchantId;
  return (
    args: Data,
    actor: string,
    shop: string,
    grant: string,
    binding: string,
    write: boolean,
  ): Data => {
    if (
      !actor ||
      !grant ||
      actor !== ctx.ownerPrincipalId ||
      shop !== merchantId ||
      !/^bound_[a-f0-9]{64}$/.test(binding)
    )
      return { status: "blocked", code: "STORE_MISMATCH" };
    let index: number | undefined;
    try {
      const query = parsePlanBatch(args);
      if (!write && (query.action === "prepare" || query.action === "apply"))
        return fail("MANAGEMENT_AUTHORIZATION_REQUIRED");
      const inspect = (items: PlanInput[], at: string) => {
        const checked = items.map((item, i) => {
          index = i;
          const row = checkPlan(ctx, item, actor, at);
          planRow(row.view, false);
          return row;
        });
        index = undefined;
        return {
          stamp: contentDigest([items, checked]),
          rows: checked.map((r) => r.view),
          products: checked.map((r) => r.product),
        };
      };
      if ("items" in query) {
        const at = now();
        const { stamp, rows } = inspect(query.items, at);
        const summary = { status: "preview", items: rows };
        if (JSON.stringify(summary).length > 11000) return fail("PLAN_BATCH_TOO_LARGE");
        if (query.action === "preview") return summary;
        for (const [id, previous] of reviews) {
          if (previous.expires <= Date.parse(at)) reviews.delete(id);
          else if (
            previous.grant === grant &&
            previous.binding === binding &&
            previous.stamp === stamp
          )
            return {
              ...summary,
              review_id: id,
              expires_at: new Date(previous.expires).toISOString(),
            };
        }
        if (reviews.size >= 128) return fail("PLAN_REVIEW_LIMIT");
        const id = "pb_" + randomBytes(24).toString("hex"),
          expires = Date.parse(at) + 300000;
        reviews.set(id, { items: query.items, grant, binding, stamp, expires });
        return { ...summary, review_id: id, expires_at: new Date(expires).toISOString() };
      }
      const review_id = query.review_id;
      const request = { merchantId, actor, binding, review_id };
      const digest = contentDigest({ operation, request }),
        key = "plan-batch-v1:" + digest;
      function project(items: Data[], replay: boolean) {
        if (!Array.isArray(items) || items.length < 2 || items.length > 20)
          return fail("RECEIPT_CONFLICT");
        const rows = items.map((item) => {
          const current = operations
            .listPlans({ sku: String(item.sku) })
            .find((p) => p.plan_id === item.record_id);
          const changed_since =
            !current ||
            !localPlan(current, actor) ||
            current.merchant_id !== merchantId ||
            current.revision !== item.revision ||
            current.status !== item.state ||
            current.effective_from !== item.effective_from ||
            (current.effective_to ?? null) !== item.effective_to ||
            (current.conditions.quantity_min ?? null) !== item.quantity_min;
          if (!replay && changed_since) return fail("READBACK_FAILED");
          return planRow({ ...item, changed_since }, true);
        });
        const result = { status: "applied", review_id, receipt_id: digest, replay, items: rows };
        if (JSON.stringify(result).length > 11500) return fail("PLAN_BATCH_TOO_LARGE");
        return result;
      }
      const prior = () => {
        const entry = journal.readIdempotent(merchantId, key);
        if (!entry) return;
        if (entry.operation !== operation || entry.requestDigest !== digest)
          return fail("RECEIPT_CONFLICT");
        const stored = JSON.parse(entry.result);
        if (!stored || stored.digest !== contentDigest(stored.items))
          return fail("RECEIPT_CONFLICT");
        return project(stored.items, true);
      };
      const recorded = prior();
      if (recorded) return recorded;
      if (query.action === "receipt") return fail("PLAN_RECEIPT_NOT_FOUND");
      const commit = () => {
        const existing = prior();
        if (existing) return existing;
        const review = reviews.get(review_id);
        const at = now();
        if (
          !review ||
          review.grant !== grant ||
          review.binding !== binding ||
          !(Date.parse(at) < review.expires)
        )
          return fail("PLAN_REVIEW_EXPIRED");
        const current = inspect(review.items, at);
        if (current.stamp !== review.stamp) return fail("PLAN_BATCH_CHANGED");
        // Per-plan repositories use nested savepoints on this same database.
        // Never catch a row error until the outer transaction has rolled back.
        const items = review.items.map((item, i) => {
          index = i;
          const result = planChange(ctx, item, actor, at, current.products[i]);
          return {
            ...result,
            sku: item.sku,
            action: item.action,
            quantity_min: current.rows[i]!.quantity_min,
          };
        });
        index = undefined;
        // File products are outside the SQLite transaction. Recheck the complete
        // selection after the last operation and before making the receipt durable.
        for (const [i, item] of review.items.entries()) {
          if (current.products[i] === null) continue;
          index = i;
          const product = ctx.product(item.sku);
          if (
            !product ||
            product.test ||
            productRevision(merchantId, product) !== current.products[i]
          )
            return fail("PRODUCT_CHANGED");
        }
        index = undefined;
        const result = project(items, false);
        journal.saveIdempotent({
          merchantId,
          key,
          operation,
          request,
          result: { items, digest: contentDigest(items) },
        });
        return result;
      };
      const result = governance.featureEnabled
        ? governance.writeUnderOwnership(commit)
        : inImmediateTransaction(db, commit);
      reviews.delete(review_id);
      return result;
    } catch (err) {
      const row = index === undefined ? {} : { row: index + 1 };
      if (err instanceof InvalidRecord) return { status: "blocked", code: err.message, ...row };
      if (err instanceof OperatingPlanError)
        return { status: "blocked", code: err.code.toUpperCase(), ...row };
      return { status: "unknown", code: "RECHECK_ACTIVITY" };
    }
  };
}
