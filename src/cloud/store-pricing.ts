import { randomUUID } from "node:crypto";
import { productRevision } from "./product-edit.js";
import type { CloudProductRecord } from "./product-source.js";
import type { MerchantPolicy } from "../config/profile.js";
import type { MerchantPolicyRuntime, RunningPolicy } from "../merchant-core/policy-runtime.js";
import { publicDiscount, publicDiscountBoundMinor, DEFAULT_BULK_THRESHOLD } from "../merchant-core/public-discount.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";

type Input = Record<string, unknown>;
type Request = { sku?: string; discount_percent: number | null };
type Review = {
  owner: string;
  change: Request;
  base: Pick<RunningPolicy, "digest" | "version">;
  skuRevision?: string;
  until: number;
  required: number;
  applied?: Pick<RunningPolicy, "version" | "digest">;
};
type StorePricingOptions = {
  runtime: Pick<MerchantPolicyRuntime, "reviewedSnapshot" | "applyReviewed">;
  merchantId: string;
  ownerPrincipalId: string;
  products: () => readonly CloudProductRecord[];
  now?: () => number;
};
const validSku = (v: unknown): v is string =>
  typeof v === "string" &&
  v.trim() === v &&
  v.length > 0 &&
  v.length <= 120 &&
  !Object.hasOwn(Object.prototype, v) &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);

function projection(policy: MerchantPolicy | undefined, row?: CloudProductRecord) {
  const global = policy?.max_auto_discount_percent ?? 0;
  if (!row)
    return {
      global_discount_percent: global,
      sku_overrides: Object.keys(policy?.sku_max_discount_percent ?? {}).length,
      promotion_exceptions: Object.values(policy?.promos ?? {}).filter(
        (p) => (p.bulk_discount_percent ?? 0) > global,
      ).length,
    };
  const terms = publicDiscount(policy, row.sku);
  const units = toMinorUnits(row.price, 2);
  const usable =
    row.currency === "CNY" && units.lossless && Number.isSafeInteger(units.amount_minor * 100 + 50);
  return {
    sku: row.sku,
    global_discount_percent: global,
    sku_discount_percent: terms.override,
    promotion_percent: terms.promotion,
    bulk_threshold: terms.promotion ? policy?.promos?.[row.sku]?.bulk_threshold ?? DEFAULT_BULK_THRESHOLD : null,
    regular_counter_bound_minor: usable ? publicDiscountBoundMinor(units.amount_minor,row.sku,policy,0) : null,
    effective_percent: terms.effective,
    public_counter_bound_minor: usable
      ? publicDiscountBoundMinor(units.amount_minor, row.sku, policy)
      : null,
    currency: row.currency,
    unit: row.unit,
  };
}

function buildPatch(policy: MerchantPolicy | undefined, change: Request) {
  if (!change.sku) return { max_auto_discount_percent: change.discount_percent! };
  const overrides = { ...policy?.sku_max_discount_percent };
  if (change.discount_percent === null) delete overrides[change.sku];
  else overrides[change.sku] = change.discount_percent;
  return { sku_max_discount_percent: overrides };
}

/** Server-issued reviews only. Never accept a private policy, a caller-supplied
 * version, or an approval boolean. A review cannot survive a runtime restart. */
export function createStorePricing(options: StorePricingOptions) {
  const { runtime, merchantId, ownerPrincipalId } = options;
  const now = options.now ?? Date.now;
  const reviews = new Map<string, Review>();
  const blocked = (code: string) => ({ status: "blocked", code });
  const getRow = (sku: string) => options.products().find((r) => r.sku === sku);
  const eligible = (row: CloudProductRecord) =>
    row.status === "active" && !row.test && Date.parse(row.valid_until) > now();
  const handle = (args: Input, actor: string, store: string, ceiling?: number): Input => {
    if (!actor || actor !== ownerPrincipalId || store !== merchantId)
      return blocked("STORE_MISMATCH");
    if (ceiling !== undefined && (!Number.isInteger(ceiling) || ceiling < 0 || ceiling > 100))
      return blocked("INVALID_GRANT");
    for (const [id, entry] of reviews) if (entry.until <= now()) reviews.delete(id);
    let applying = false;
    try {
      const current = runtime.reviewedSnapshot();
      const { policy, version } = current;
      const { action, sku, discount_percent: discount, review_id: id } = args;
      if (action === "apply") {
        if (typeof id !== "string" || Object.keys(args).length !== 2)
          return blocked("INVALID_REVIEW");
        const review = reviews.get(id);
        if (!review || review.owner !== actor) return blocked("REVIEW_EXPIRED");
        if (ceiling === undefined || review.required > ceiling)
          return blocked("DISCOUNT_LIMIT_EXCEEDED");
        if (review.applied !== undefined) {
          if (review.applied.version !== version || review.applied.digest !== current.digest)
            return blocked("POLICY_CHANGED");
          return { status: "applied", version, replay: true, review_id: id };
        }
        if (review.base.version !== version || review.base.digest !== current.digest)
          return blocked("POLICY_CHANGED");
        if (review.change.sku) {
          const row = getRow(review.change.sku);
          if (!row || !eligible(row) || productRevision(merchantId, row) !== review.skuRevision)
            return blocked("PRODUCT_CHANGED");
        }
        const patch = buildPatch(policy, review.change);
        applying = true;
        const result = runtime.applyReviewed(patch, review.base);
        const live = runtime.reviewedSnapshot();
        if (
          live.digest !== result.digest ||
          live.version !== version + 1 ||
          live.version !== result.version
        )
          return { status: "unknown", code: "RECHECK_POLICY" };
        review.applied = { version: live.version, digest: live.digest };
        return { status: "applied", version: live.version, replay: false, review_id: id };
      }
      if (
        (action !== "read" && action !== "preview") ||
        (sku !== undefined && !validSku(sku)) ||
        Object.keys(args).some(
          (k) =>
            k !== "action" && k !== "sku" && !(action === "preview" && k === "discount_percent"),
        )
      ) {
        return blocked("INVALID_PRICING_REQUEST");
      }
      const row = sku ? getRow(sku) : undefined;
      if (sku && !row) return blocked("PRODUCT_NOT_FOUND");
      const before = projection(policy, row);
      if (action === "read")
        return { status: "verified", version, rule: before, authorized_limit: ceiling ?? null };
      if (row && !eligible(row)) return blocked("PRODUCT_NOT_READY");
      if (
        !(sku && discount === null) &&
        (typeof discount !== "number" ||
          !Number.isInteger(discount) ||
          discount < 0 ||
          discount > 100)
      ) {
        return blocked("INVALID_DISCOUNT");
      }
      const change: Request = {
        ...(sku ? { sku } : {}),
        discount_percent: discount as number | null,
      };
      const next = { ...policy, ...buildPatch(policy, change) };
      const after = projection(next, row);
      const required = change.discount_percent ?? next.max_auto_discount_percent ?? 0;
      const summary = { version, before, after, authorized_limit: ceiling ?? null };
      if (row && publicDiscount(next, row.sku).promotion > required)
        return { ...blocked("PROMOTION_OVERRIDES_LIMIT"), ...summary };
      if (ceiling === undefined || required > ceiling)
        return { status: "preview", ...summary, can_apply: false, code: "DISCOUNT_LIMIT_EXCEEDED" };
      if (
        (sku
          ? (policy?.sku_max_discount_percent?.[sku] ?? null)
          : (policy?.max_auto_discount_percent ?? 0)) === discount
      )
        return { status: "unchanged", ...summary, can_apply: false };
      if (reviews.size >= 256) return blocked("REVIEW_QUEUE_FULL");
      const key = randomUUID();
      const until = now() + 300_000;
      reviews.set(key, {
        owner: actor,
        change,
        base: { version, digest: current.digest },
        until,
        required,
        ...(row ? { skuRevision: productRevision(merchantId, row) } : {}),
      });
      return {
        status: "preview",
        ...summary,
        can_apply: true,
        review_id: key,
        expires_at: new Date(until).toISOString(),
      };
    } catch {
      return applying
        ? { status: "unknown", code: "RECHECK_POLICY" }
        : blocked("POLICY_UNAVAILABLE");
    }
  };
  return handle;
}
