/** A merchant test is addressed only to the current shop. No recipient, text or price input. */
export const TRIAL_READ = "kiwi_merchant_buyer_check";
export const TRIAL_SEND = "kiwi_merchant_trial_inquiry";
export type TrialRequest =
  { action: "check"; sku: string } | { action: "send"; sku: string; review_id: string };
export const trialId = (id: unknown): id is string =>
  typeof id === "string" && /^try_[a-f0-9]{48}$/.test(id);

export function validTrial(v: Record<string, unknown>): v is TrialRequest {
  if (
    typeof v.sku !== "string" ||
    !v.sku ||
    v.sku !== v.sku.trim() ||
    v.sku.length > 120 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v.sku) ||
    Object.hasOwn(Object.prototype, v.sku)
  )
    return false;
  const keys = Object.keys(v).sort().join();
  return v.action === "check"
    ? keys === "action,sku"
    : v.action === "send" && keys === "action,review_id,sku" && trialId(v.review_id);
}
export function trialSchema(send: boolean) {
  return {
    type: "object",
    additionalProperties: false,
    required: send ? ["action", "sku", "review_id"] : ["action", "sku"],
    properties: {
      action: { type: "string", enum: [send ? "send" : "check"] },
      sku: { type: "string", minLength: 1, maxLength: 120 },
      ...(send ? { review_id: { type: "string", pattern: "^try_[a-f0-9]{48}$" } } : {}),
    },
  };
}
