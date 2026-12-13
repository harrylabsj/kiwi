export const INQUIRY_READ = "kiwi_merchant_public_inquiry";
export const INQUIRY_WRITE = "kiwi_merchant_set_public_inquiry";
export const TERMS = "open-inquiry-v1";
export const isReview = (v: unknown): v is string =>
  typeof v === "string" && /^inq_[0-9a-f]{48}$/.test(v);
export function validInquiry(input: Record<string, unknown>, write: boolean) {
  const { action, review_id, terms_version } = input;
  const keys = Object.keys(input);
  if (!write) return action === "status" && keys.length === 1;
  if (!isReview(review_id)) return false;
  return action === "enable"
    ? terms_version === TERMS && keys.length === 3
    : (action === "pause" || action === "recheck") && keys.length === 2;
}

export function inquiryCondition(v: Record<string, unknown>) {
  if (v.service_state === "PAUSED") return "service_paused";
  if (v.service_state !== "OPERATING" || !v.runtime_ready) return "not_ready";
  if (!v.admission_open) return "admission_closed";
  if (v.sync_pending) return "pending";
  if (!v.gateway_granted && !v.local_enabled) return "paused";
  if (!v.gateway_active || !v.local_enabled) return "gateway_unavailable";
  return "ready";
}
