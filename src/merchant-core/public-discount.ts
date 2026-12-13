import type { MerchantPolicy } from "../config/profile.js";

/**
 * 整数 minor 折扣价（round-half-up）。审查 K-M14：Math.round 在浮点中间值上
 * 取整可能亚分漂移（1999×0.95=1899.05 在二进制浮点里或为 1899.0499…/
 * 1899.0500…1）——整数分子运算无浮点，金额恒为整数分。取整语义与 Math.round
 * 一致（half-up）；要求整数百分比（dealDiscountPercent 缺省 5）。
 */
export function applyDiscountPercentMinor(priceMinor: number, discountPercent: number): number {
  const numerator = 100 - discountPercent;
  return Math.floor((priceMinor * numerator + 50) / 100);
}

/** Shared public counteroffer bound. The private floor is never part of this projection. */
export const DEFAULT_BULK_THRESHOLD = 100;

// Without a quantity this is a summary of all configured exceptions.
// An actual counter must pass the quantity, including zero if not known.
export function publicDiscount(policy: MerchantPolicy | undefined, sku: string, quantity?: number) {
  const value = policy?.sku_max_discount_percent?.[sku];
  const base = policy?.max_auto_discount_percent ?? 0;
  const global = Number.isFinite(base) && base > 0 ? base : 0;
  const override = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  const rule = policy?.promos?.[sku];
  const threshold = rule?.bulk_threshold ?? DEFAULT_BULK_THRESHOLD;
  const bulk = quantity === undefined || quantity >= threshold ? rule?.bulk_discount_percent ?? 0 : 0;
  const promotion = Number.isFinite(bulk) && bulk > 0 ? bulk : 0;
  return { global, override, promotion, effective: Math.max(override ?? global, promotion) };
}
export function publicDiscountBoundMinor(
  listMinor: number,
  sku: string,
  policy: MerchantPolicy | undefined,
  quantity?: number,
) {
  return applyDiscountPercentMinor(listMinor, publicDiscount(policy, sku, quantity).effective);
}
