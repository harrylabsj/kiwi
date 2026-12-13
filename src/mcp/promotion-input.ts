/** Chat can propose prices, never an approval, a broadcast, a recipient or a shop. */
export const PROMO_READ = "kiwi_merchant_promotion_preview";
export const PROMO_DRAFT = "kiwi_merchant_prepare_promotion";
export const promoReviewId = (x: unknown): x is string =>
  typeof x === "string" && /^promo_[a-f0-9]{48}$/.test(x);
export const promotionId = (x: unknown): x is string =>
  typeof x === "string" && /^prm_[A-Za-z0-9_-]{22}$/.test(x);
export type Tier = { min_quantity: number; price: string };
export type PromoInput =
  | { action: "list"; cursor?: string }
  | {
      action: "preview";
      skus: string[];
      starts: string;
      ends: string;
      timezone: string;
      price?: string;
      tiers?: Tier[];
    }
  | { action: "preview_withdraw"; promotion_id: string; expected_revision: number }
  | { action: "prepare"; review_id: string };

export const promoSku = (s: unknown): s is string =>
  typeof s === "string" &&
  /^[\p{L}\p{N}._:/-]{1,120}$/u.test(s) &&
  !Object.hasOwn(Object.prototype, s);
export const promoPrice = (s: unknown): s is string =>
  typeof s === "string" && /^(0|[1-9][0-9]{0,12})(?:\.[0-9]{1,2})?$/.test(s) && /[1-9]/.test(s);
const positive = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;
export const promoCursor = (s: unknown): s is string =>
  typeof s === "string" && /^(0|[1-9][0-9]{0,7})$/.test(s);
export function validOffer(v: Record<string, unknown>) {
  if (Object.hasOwn(v, "price")) return promoPrice(v.price) && !Object.hasOwn(v, "tiers");
  if (!Array.isArray(v.tiers) || v.tiers.length === 0 || v.tiers.length > 10) return false;
  let last = 0,
    prior = Infinity;
  for (const tier of v.tiers) {
    if (
      !tier ||
      typeof tier !== "object" ||
      Array.isArray(tier) ||
      Object.keys(tier).sort().join() !== "min_quantity,price" ||
      !positive(tier.min_quantity) ||
      tier.min_quantity > 1000000 ||
      tier.min_quantity <= last ||
      !promoPrice(tier.price) ||
      Number(tier.price) > prior
    )
      return false;
    last = tier.min_quantity;
    prior = Number(tier.price);
  }
  return true;
}
export function validPromo(v: Record<string, unknown>): v is PromoInput {
  const keys = Object.keys(v).sort().join();
  if (v.action === "list")
    return keys === "action" || (keys === "action,cursor" && promoCursor(v.cursor));
  if (v.action === "prepare") return keys === "action,review_id" && promoReviewId(v.review_id);
  if (v.action === "preview_withdraw")
    return (
      keys === "action,expected_revision,promotion_id" &&
      promotionId(v.promotion_id) &&
      positive(v.expected_revision)
    );
  const date = (s: unknown) =>
    typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)?$/.test(s);
  return (
    v.action === "preview" &&
    ["action,ends,price,skus,starts,timezone", "action,ends,skus,starts,tiers,timezone"].includes(
      keys,
    ) &&
    typeof v.timezone === "string" &&
    /^[A-Za-z_0-9+/-]{1,70}$/.test(v.timezone) &&
    date(v.starts) &&
    date(v.ends) &&
    Array.isArray(v.skus) &&
    v.skus.length > 0 &&
    v.skus.length <= 50 &&
    v.skus.every(promoSku) &&
    new Set(v.skus).size === v.skus.length &&
    validOffer(v)
  );
}
const price = { type: "string", description: "人民币单价，十进制字符串，最多两位小数" };
export const promotionReadSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["list", "preview", "preview_withdraw"] },
    cursor: { type: "string" },
    skus: {
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 50,
      uniqueItems: true,
    },
    price,
    tiers: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: {
        type: "object",
        required: ["min_quantity", "price"],
        additionalProperties: false,
        properties: { min_quantity: { type: "integer", minimum: 1, maximum: 1000000 }, price },
      },
    },
    starts: { type: "string" },
    ends: { type: "string" },
    timezone: { type: "string" },
    promotion_id: { type: "string" },
    expected_revision: { type: "integer", minimum: 1 },
  },
};
export const promotionDraftSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "review_id"],
  properties: {
    action: { type: "string", enum: ["prepare"] },
    review_id: { type: "string", pattern: "^promo_[a-f0-9]{48}$" },
  },
};
