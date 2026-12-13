import type { MerchantPolicy } from "../config/profile.js";

export const OFFER_VALIDITY_MS = 24 * 60 * 60 * 1000;

/** Delivery is elapsed time from the quote, never a fixed calendar date or dispatch time. */
export function resolveDeliveryBefore(
  policy: MerchantPolicy | undefined,
  now: string,
): string | undefined {
  const days = policy?.delivery_lead_days;
  if (days === undefined || !Number.isFinite(days) || days <= 0) return undefined;
  const base = Date.parse(now);
  const deadline = new Date(base + days * 86_400_000);
  if (!Number.isFinite(deadline.getTime()) || deadline.getTime() <= base) return undefined;
  return deadline.toISOString();
}

/** The A2A maximum still applies even when a longer RFQ lifetime is configured. */
export function onlineValidityMs(ttlSeconds: number | undefined): number {
  return ttlSeconds === undefined
    ? OFFER_VALIDITY_MS
    : Math.min(OFFER_VALIDITY_MS, Math.floor(ttlSeconds * 1000));
}
