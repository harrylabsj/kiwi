import { correctionPattern,evidenceSources, orderRecordPattern } from "./store-order-query.js";
export const candidatePattern =
  "^act_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
export const ACTIVITY_TOOL = "kiwi_merchant_store_activity";
export const pendingKinds = [
  "grant_revoke","grant_create","broadcast_publish","broadcast_revise","broadcast_withdraw",
  "promotion_publish","promotion_withdraw","service_resume",
] as const;
export function pendingKind(v:unknown):v is typeof pendingKinds[number]{
  return pendingKinds.some(k=>v===k);
}
export const sections = ["approvals", "plans", "opportunities", "followups", "orders"] as const;
export const activitySchema = {
  type: "object",
  required: ["section"],
  additionalProperties: false,
  properties: {
    section: { type: "string", enum: [...sections] },
    pending_kind: {type:"string",enum:[...pendingKinds]},
    candidate_id: { type: "string", pattern: candidatePattern },
    order_ref: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
    correction_ref:{type:"string",pattern:correctionPattern},
    record_id: { type: "string", pattern: orderRecordPattern },
    evidence_source: { type: "string", enum: [...evidenceSources] },
    cursor: { type: "string", pattern: "^(0|[1-9][0-9]{0,8})$" },
    limit: { type: "integer", minimum: 1, maximum: 20 },
  },
};
