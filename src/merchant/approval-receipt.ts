import type { DatabaseSync } from "node:sqlite";
import { contentHash, type WriteApprovalCandidate } from "../agent/merchant/action-candidate.js";

// Older product drafts must not be replayed against a different product source.
const oldProductTools = new Set([
  "draft_product_change",
  "kiwi_merchant_prepare_inventory_update",
  "kiwi_merchant_prepare_listing_change",
  "kiwi_workbench_product_money_update_exact",
  "kiwi_workbench_product_create_exact",
]);
function rejectionReview(c: WriteApprovalCandidate, merchant: string, actor: string) {
  if (
    c.principal_id !== actor ||
    !oldProductTools.has(c.tool) ||
    typeof c.arguments.sku !== "string" ||
    !c.arguments.sku.trim() ||
    c.status !== "pending_approval" ||
    !(Date.parse(c.expires_at) > Date.now()) ||
    !valid(c, merchant, actor)
  )
    return;
  return contentHash([
    "product-rejection-v1",
    merchant,
    actor,
    c.candidate_id,
    c.tool,
    c.risk,
    c.created_at,
    c.expires_at,
    c.arguments_hash,
    c.preconditions_hash,
  ]).slice(7);
}
function valid(c: WriteApprovalCandidate, merchant: string, actor: string) {
  return (
    c.principal_id === actor &&
    (!Object.hasOwn(c.preconditions, "merchant_id") || c.preconditions.merchant_id === merchant) &&
    (!Object.hasOwn(c.preconditions, "principal") || c.preconditions.principal === actor) &&
    c.arguments_hash === contentHash(c.arguments) &&
    c.preconditions_hash === contentHash(c.preconditions) &&
    Number.isFinite(Date.parse(c.expires_at))
  );
}

export function readApprovalReceipt(
  db: DatabaseSync,
  merchant: string,
  actor: string,
  candidate: WriteApprovalCandidate,
) {
  const c = candidate;
  if (!valid(c, merchant, actor)) throw Error("Unverified approval");
  const rows = db
    .prepare(
      `SELECT d.decision,d.operation_id,d.actor_id,d.action_digest,d.approval_generation,o.status
    FROM action_candidates c JOIN principals p ON p.principal_id=c.principal_id AND p.role='merchant'
    LEFT JOIN workbench_approval_decisions d ON d.candidate_id=c.candidate_id AND d.merchant_id=p.owner_id
    LEFT JOIN workbench_approval_operations o ON o.operation_id=d.operation_id
      AND o.merchant_id=d.merchant_id AND o.candidate_id=d.candidate_id
      AND o.approval_generation=d.approval_generation
    WHERE p.owner_id=? AND p.principal_id=? AND c.candidate_id=? AND c.tool=?
      AND c.status=? AND c.expires_at=? AND c.arguments_hash=? AND c.preconditions_hash=? LIMIT 2`,
    )
    .all(
      merchant,
      actor,
      c.candidate_id,
      c.tool,
      c.status,
      c.expires_at,
      c.arguments_hash,
      c.preconditions_hash,
    );
  if (rows.length !== 1) throw Error("Approval changed or unavailable");
  const decision = rows[0]!;
  const status =
    c.status === "pending_approval" && Date.parse(c.expires_at) <= Date.now()
      ? "expired"
      : c.status;
  const base = {
    candidate_id: c.candidate_id,
    tool: c.tool,
    risk: c.risk,
    expires_at: c.expires_at,
    candidate_status: status,
  };
  if (decision.operation_id === null) {
    const review = rejectionReview(c, merchant, actor);
    return { ...base, ...(review ? { reject_review: review } : {}) };
  }
  if (
    decision.actor_id !== actor ||
    decision.approval_generation !== 1 ||
    !["approve", "reject"].includes(String(decision.decision)) ||
    !["accepted", "running", "succeeded", "failed", "unknown"].includes(String(decision.status)) ||
    decision.action_digest !==
      contentHash({ arguments: c.arguments, preconditions: c.preconditions }) ||
    typeof decision.operation_id !== "string" ||
    !/^wop_[a-f0-9]{32}$/.test(decision.operation_id) ||
    (decision.status === "succeeded" &&
      status !== (decision.decision === "reject" ? "rejected" : "executed"))
  )
    throw Error("Unverified decision");
  return {
    ...base,
    decision: decision.decision,
    operation_id: decision.operation_id,
    operation_status: decision.status,
  };
}
