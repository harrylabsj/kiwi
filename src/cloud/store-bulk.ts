import { randomUUID } from "node:crypto";
import type { MerchantPolicy } from "../config/profile.js";
import type { RunningPolicy, MerchantPolicyRuntime } from "../merchant-core/policy-runtime.js";
import {
  DEFAULT_BULK_THRESHOLD,
  publicDiscount,
  publicDiscountBoundMinor,
  applyDiscountPercentMinor,
} from "../merchant-core/public-discount.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import { productRevision } from "./product-edit.js";
import type { CloudProductRecord } from "./product-source.js";

export const BULK_READ = "kiwi_merchant_bulk_rule";
export const BULK_WRITE = "kiwi_merchant_apply_bulk_rule";
type Data = Record<string, unknown>;
type Request =
  | { action: "read"; sku: string }
  | {
      action: "preview";
      sku: string;
      bulk_threshold: number | null;
      discount_percent: number | null;
    }
  | { action: "apply"; sku: string; review_id: string };
export const bulkReviewId = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
export function validBulkRequest(input: Data | undefined): input is Request {
  if (!input) return false;
  const { action, sku, bulk_threshold: n, discount_percent: p } = input;
  if (
    typeof sku !== "string" ||
    !sku ||
    sku.length > 120 ||
    sku.trim() !== sku ||
    Object.hasOwn(Object.prototype, sku) ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(sku)
  )
    return false;
  const keys = Object.keys(input).sort().join();
  if (action === "read") return keys === "action,sku";
  if (action === "apply") return keys === "action,review_id,sku" && bulkReviewId(input.review_id);
  return (
    action === "preview" &&
    keys === "action,bulk_threshold,discount_percent,sku" &&
    ((n === null && p === null) ||
      (typeof n === "number" &&
        Number.isSafeInteger(n) &&
        n > 0 &&
        typeof p === "number" &&
        Number.isInteger(p) &&
        p > 0 &&
        p <= 100))
  );
}
type Change = Extract<Request, { action: "preview" }>;
type Review = {
  change: Change;
  base: Pick<RunningPolicy, "digest" | "version">;
  product: string;
  until: number;
  applied?: Pick<RunningPolicy, "digest" | "version">;
};
function patch(policy: MerchantPolicy | undefined, change: Change) {
  const promos = { ...policy?.promos };
  if (change.bulk_threshold === null) delete promos[change.sku];
  else
    promos[change.sku] = {
      bulk_threshold: change.bulk_threshold,
      bulk_discount_percent: change.discount_percent!,
    };
  return { promos };
}
// Only public terms. A preview never computes a private floor or advertises
// that a conditional quote will actually be accepted for this amount.
function view(policy: MerchantPolicy | undefined, row: CloudProductRecord) {
  const promo = policy?.promos?.[row.sku];
  const threshold = promo ? (promo.bulk_threshold ?? DEFAULT_BULK_THRESHOLD) : null;
  const pct = promo ? (promo.bulk_discount_percent ?? 0) : null;
  const minor = toMinorUnits(row.price, 2);
  const valid =
    row.currency === "CNY" && minor.lossless && Number.isSafeInteger(minor.amount_minor * 100 + 50);
  return {
    sku: row.sku,
    unit: row.unit,
    currency: row.currency,
    bulk_threshold: threshold,
    discount_percent: pct,
    regular_percent: publicDiscount(policy, row.sku, 0).effective,
    regular_bound_minor: valid
      ? publicDiscountBoundMinor(minor.amount_minor, row.sku, policy, 0)
      : null,
    bulk_price_minor:
      valid && pct !== null ? applyDiscountPercentMinor(minor.amount_minor, pct) : null,
    qualifying_bound_minor:
      valid && threshold !== null
        ? publicDiscountBoundMinor(minor.amount_minor, row.sku, policy, threshold)
        : null,
  };
}
export function createStoreBulk(options: {
  merchantId: string;
  ownerPrincipalId: string;
  products: () => readonly CloudProductRecord[];
  runtime: Pick<MerchantPolicyRuntime, "reviewedSnapshot" | "applyReviewed">;
  now?: () => number;
}) {
  const reviews = new Map<string, Review>();
  const now = options.now ?? Date.now;
  const blocked = (code: string) => ({ status: "blocked", code });
  return (input: Data, actor: string, merchant: string, limit?: number): Data => {
    if (!actor || actor !== options.ownerPrincipalId || merchant !== options.merchantId)
      return blocked("STORE_MISMATCH");
    if (!validBulkRequest(input)) return blocked("INVALID_BULK_REQUEST");
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0 || limit > 100))
      return blocked("INVALID_GRANT");
    for (const [k, r] of reviews) if (r.until <= now()) reviews.delete(k);
    let writing = false;
    try {
      const { sku } = input;
      const current = options.runtime.reviewedSnapshot();
      const { policy, version, digest } = current;
      const row = options.products().find((p) => p.sku === sku);
      if (!row) return blocked("PRODUCT_NOT_FOUND");
      const before = view(policy, row);
      if (input.action === "read")
        return { status: "verified", version, rule: before, authorized_limit: limit ?? null };
      const revision = productRevision(merchant, row);
      const usable = () =>
        !row.test && row.status === "active" && Date.parse(row.valid_until) > now();
      if (input.action === "apply") {
        const review = reviews.get(input.review_id);
        if (!review || review.change.sku !== sku) return blocked("REVIEW_EXPIRED");
        if (limit === undefined || (review.change.discount_percent ?? 0) > limit)
          return blocked("BULK_LIMIT_EXCEEDED");
        if (review.product !== revision || (review.change.bulk_threshold !== null && !usable()))
          return blocked("PRODUCT_CHANGED");
        const expected = review.applied ?? review.base;
        if (expected.digest !== digest || expected.version !== version)
          return blocked("POLICY_CHANGED");
        if (review.applied)
          return {
            status: "applied",
            version,
            rule: before,
            review_id: input.review_id,
            replay: true,
          };
        writing = true;
        const applied = options.runtime.applyReviewed(patch(policy, review.change), review.base);
        const live = options.runtime.reviewedSnapshot();
        if (
          live.version !== version + 1 ||
          live.version !== applied.version ||
          live.digest !== applied.digest
        )
          return { status: "unknown", code: "RECHECK_POLICY" };
        review.applied = { version: live.version, digest: live.digest };
        return {
          status: "applied",
          version: live.version,
          rule: view(live.policy, row),
          review_id: input.review_id,
          replay: false,
        };
      }
      if (input.bulk_threshold !== null && !usable()) return blocked("PRODUCT_NOT_READY");
      const after = view({ ...policy, ...patch(policy, input) }, row);
      const summary = { version, before, after, authorized_limit: limit ?? null };
      if (
        before.bulk_threshold === input.bulk_threshold &&
        before.discount_percent === input.discount_percent
      )
        return { status: "unchanged", ...summary, can_apply: false };
      if (limit === undefined || (input.discount_percent ?? 0) > limit)
        return { status: "preview", ...summary, can_apply: false, code: "BULK_LIMIT_EXCEEDED" };
      if (reviews.size >= 256) return blocked("REVIEW_QUEUE_FULL");
      const id = randomUUID(),
        until = now() + 300000;
      reviews.set(id, {
        base: { version, digest },
        change: { ...input },
        product: revision,
        until,
      });
      return {
        status: "preview",
        ...summary,
        can_apply: true,
        review_id: id,
        expires_at: new Date(until).toISOString(),
      };
    } catch {
      return writing
        ? { status: "unknown", code: "RECHECK_POLICY" }
        : blocked("POLICY_UNAVAILABLE");
    }
  };
}
