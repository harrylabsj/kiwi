import { contentHash, type WriteApprovalCandidate } from "../agent/merchant/action-candidate.js";
import type { ClockSafetyStore } from "./clock-safety.js";
import type { MerchantPromotionStore } from "./promotion-store.js";
import type { PromotionBroadcastWorkflowStore } from "./promotion-broadcast-workflow.js";
import { PROMOTION_TOOLS, promotionSnapshot } from "./promotion-executors.js";

type Source = {
  promotions: Pick<MerchantPromotionStore, "getPromotion">;
  workflows: Pick<PromotionBroadcastWorkflowStore, "get" | "listForRecovery">;
  clock: Pick<ClockSafetyStore, "assertTimeSensitiveWritesAllowed">;
  currentProducts?: (row: import("./promotion-store.js").PromotionProjection) => string | undefined;
  now?: () => number;
};

/** Called only for owner-scoped candidates with no recorded decision.
 * No promotion terms or grant data cross the desktop boundary. */
export function promotionReviews(
  c: WriteApprovalCandidate,
  merchant: string,
  actor: string,
  source: Source,
): { promotion_approve?: string; promotion_reject?: string; promotion_hold?: string } {
  const publish = c.tool === PROMOTION_TOOLS.publish;
  if (!publish && c.tool !== PROMOTION_TOOLS.withdraw) return {};
  const now = (source.now ?? Date.now)();
  const args = c.arguments;
  const id = args.promotion_id;
  if (
    !merchant ||
    !actor ||
    c.principal_id !== actor ||
    c.risk !== "promotion_publish" ||
    c.status !== "pending_approval" ||
    !(Date.parse(c.expires_at) > now) ||
    typeof id !== "string" ||
    !/^prm_[a-zA-Z0-9_-]{22}$/.test(id) ||
    !Number.isSafeInteger(args.expected_revision) ||
    (args.reason !== undefined && typeof args.reason !== "string") ||
    Object.keys(args).some(
      (k) => !["promotion_id", "expected_revision", "reason", "workflow_id", "chat_products"].includes(k),
    ) ||
    contentHash(args) !== c.arguments_hash ||
    contentHash(c.preconditions) !== c.preconditions_hash
  )
    return {};
  const row = source.promotions.getPromotion(merchant, id);
  if (
    !row ||
    row.promotion_id !== id ||
    row.audience !== "public" ||
    row.status !== (publish ? "draft" : "published") ||
    row.revision !== args.expected_revision ||
    !Array.isArray(row.sku_refs) ||
    !row.sku_refs.length ||
    row.sku_refs.some(
      (sku) => typeof sku !== "string" || !sku.trim() || /[\p{Cc}\p{Cf}]/u.test(sku),
    ) ||
    !(Date.parse(row.starts_at) < Date.parse(row.ends_at))
  )
    return {};
  const { ends_at } = row;
  const stamp = args.chat_products;
  if (stamp !== undefined && (!publish || args.workflow_id !== undefined ||
     typeof stamp !== "string" || !/^sha256:[a-f0-9]{64}$/.test(stamp))) return {};
  if (
    contentHash(promotionSnapshot(row, stamp)) !==
    c.preconditions_hash
  )
    return {};
  if (args.workflow_id !== undefined) {
    if (!publish || typeof args.workflow_id !== "string") return {};
    const workflow = source.workflows.get(merchant, args.workflow_id);
    if (
      !workflow ||
      workflow.promotion_id !== id ||
      workflow.promotion_candidate_id !== c.candidate_id ||
      workflow.status !== "promotion_pending" ||
      workflow.broadcast_requested ||
      workflow.broadcast_candidate_id !== null
    )
      return {};
  }
  const key = (decision: string) =>
    contentHash([
      "promotion-review-v1",
      merchant,
      actor,
      c.candidate_id,
      c.tool,
      c.risk,
      c.created_at,
      c.expires_at,
      c.arguments_hash,
      c.preconditions_hash,
      decision,
    ]).slice(7);
  const reject = { promotion_reject: key("reject") };
  if (publish) {
    if (stamp !== undefined && source.currentProducts?.(row) !== stamp)
      return { ...reject, promotion_hold: "PROMOTION_PRODUCTS_CHANGED" };
    // An unrelated pending broadcast for the same draft must not be activated on restart.
    if (Date.parse(ends_at) <= now) return { ...reject, promotion_hold: "PROMOTION_ENDED" };
    if (
      source.workflows
        .listForRecovery(merchant)
        .some(({ workflow: w }) => w.promotion_id === id && w.broadcast_requested)
    )
      return { ...reject, promotion_hold: "PROMOTION_BROADCAST_PENDING" };
    try {
      source.clock.assertTimeSensitiveWritesAllowed(merchant);
    } catch {
      return { ...reject, promotion_hold: "PROMOTION_CLOCK_UNVERIFIED" };
    }
  }
  return { ...reject, promotion_approve: key("approve") };
}
