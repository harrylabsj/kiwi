import { contentHash, type WriteApprovalCandidate } from "../agent/merchant/action-candidate.js";
import type { MerchantFeedStore } from "./feed-store.js";
import type { ClockSafetyStore } from "./clock-safety.js";
import type { MerchantPromotionStore } from "./promotion-store.js";
import type { PromotionBroadcastWorkflowStore } from "./promotion-broadcast-workflow.js";
import { PROMOTION_TOOLS, promotionSnapshot } from "./promotion-executors.js";
import { BROADCAST_TOOLS } from "./feed-executors.js";

type Fields = Record<string, unknown>;
type Context = {
  merchant: string;
  actor: string;
  workflows: Pick<PromotionBroadcastWorkflowStore, "get" | "listForRecovery">;
  promotions: Pick<MerchantPromotionStore, "getPromotion">;
  feed: Pick<MerchantFeedStore, "getBroadcast">;
  clock: Pick<ClockSafetyStore, "assertTimeSensitiveWritesAllowed">;
  approvedPromotion: (candidate: string, operation: string) => boolean;
  now?: () => number;
  /** Only the committed outbox may resume an approved, still unclaimed operation. */
  resumingApproval?: boolean;
};
const text = (value: unknown, limit: number, multiline = false): value is string =>
  typeof value === "string" &&
  !!value.trim() &&
  [...value].length <= limit &&
  value.normalize("NFC") === value &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(multiline ? value.replaceAll("\n", "") : value);
const only = (obj: Fields, keys: string[]) => Object.keys(obj).every((k) => keys.includes(k));
const equal = (a: unknown, b: unknown) =>
  a !== undefined && b !== undefined && contentHash(a) === contentHash(b);

// Authorize neither a recipient list nor a new message. The old merchant API
// stored this exact public feed draft separately from the promotion candidate.
function matchesNotice(input: Fields, skuRefs: string[], id: string) {
  return (
    only(input, [
      "kind",
      "title",
      "body",
      "sku_refs",
      "promotion_ref",
      "effective_until",
      "audience",
    ]) &&
    input.audience === "public" &&
    text(input.kind, 64) &&
    text(input.title, 120) &&
    text(input.body, 4000, true) &&
    (input.promotion_ref === undefined || input.promotion_ref === id) &&
    (input.effective_until === undefined ||
      (typeof input.effective_until === "string" &&
        Number.isFinite(Date.parse(input.effective_until)))) &&
    (input.sku_refs === undefined ||
      (Array.isArray(input.sku_refs) &&
        input.sku_refs.length <= 50 &&
        new Set(input.sku_refs).size === input.sku_refs.length &&
        input.sku_refs.every((s) => text(s, 160) && skuRefs.includes(s))))
  );
}
export function linkedReview(c: WriteApprovalCandidate, ctx: Context) {
  const a = c.arguments,
    id = a.workflow_id,
    publish = c.tool === PROMOTION_TOOLS.publish;
  const now = (ctx.now ?? Date.now)();
  if (
    typeof id !== "string" ||
    !/^pwf_[a-zA-Z0-9_-]{22}$/.test(id) ||
    (!publish && c.tool !== BROADCAST_TOOLS.publish) ||
    c.risk !== (publish ? "promotion_publish" : "broadcast_publish") ||
    !ctx.actor ||
    !ctx.merchant ||
    c.principal_id !== ctx.actor ||
    (c.status !== "pending_approval" && !(ctx.resumingApproval && c.status === "approved")) ||
    !(Date.parse(c.expires_at) > now) ||
    contentHash(a) !== c.arguments_hash ||
    contentHash(c.preconditions) !== c.preconditions_hash
  )
    return;
  const entries = ctx.workflows.listForRecovery(ctx.merchant);
  const entry = entries.find((e) => e.workflow.workflow_id === id);
  if (!entry) return;
  const { workflow: w, broadcast: b, broadcastAuthorization: auth } = entry;
  if (
    !w.broadcast_requested ||
    !w.promotion_candidate_id ||
    !b ||
    !auth ||
    auth.actor_id !== ctx.actor ||
    auth.actor_role !== "owner" ||
    auth.action !== "broadcast.draft" ||
    !Number.isSafeInteger(auth.authorization_generation) ||
    !Array.isArray(auth.matched_grant_ids) ||
    auth.matched_grant_ids.length ||
    !equal(auth, publish ? a.broadcast_authorization : a.authorization)
  )
    return;
  const row = ctx.promotions.getPromotion(ctx.merchant, w.promotion_id);
  if (
    !row ||
    row.promotion_id !== w.promotion_id ||
    row.audience !== "public" ||
    !row.sku_refs.length ||
    !(Date.parse(row.ends_at) > Date.parse(row.starts_at)) ||
    !matchesNotice(b, row.sku_refs, w.promotion_id)
  )
    return;
  if (publish) {
    if (
      !only(a, [
        "promotion_id",
        "expected_revision",
        "workflow_id",
        "broadcast_authorization",
        "reason",
      ]) ||
      (a.reason !== undefined && a.reason !== "" && !text(a.reason, 1000, true)) ||
      w.status !== "promotion_pending" ||
      w.promotion_candidate_id !== c.candidate_id ||
      w.broadcast_candidate_id !== null ||
      w.promotion_revision !== null ||
      a.promotion_id !== w.promotion_id ||
      a.expected_revision !== row.revision ||
      row.status !== "draft" ||
      !equal(promotionSnapshot(row), c.preconditions)
    )
      return;
  } else {
    if (
      !only(a, ["broadcast_id", "input", "authorization", "workflow_id", "reason"]) ||
      typeof a.broadcast_id !== "string" ||
      !/^bct_[a-zA-Z0-9_-]{22}$/.test(a.broadcast_id) ||
      !equal(c.preconditions, { broadcast_id: a.broadcast_id, exists: false }) ||
      !equal(a.input, b) ||
      w.status !== "broadcast_pending" ||
      w.broadcast_candidate_id !== c.candidate_id ||
      ctx.feed.getBroadcast(ctx.merchant, a.broadcast_id) !== undefined
    )
      return;
  }
  const stage = publish ? "promotion" : "broadcast";
  const promotion = promotionSnapshot(row);
  const key = (decision: string) =>
    contentHash([
      "linked-public-feed-v1",
      ctx.merchant,
      ctx.actor,
      c.candidate_id,
      c.tool,
      c.risk,
      c.created_at,
      c.expires_at,
      c.arguments_hash,
      c.preconditions_hash,
      decision,
      w,
      promotion,
      b,
      auth,
    ]).slice(7);
  const reject = key("reject");
  let hold: string | undefined;
  if (
    publish &&
    entries.some(
      (e) =>
        e.workflow.promotion_id === row.promotion_id &&
        e.workflow.workflow_id !== id &&
        e.workflow.broadcast_requested,
    )
  )
    hold = "LINKED_WORKFLOW_CONFLICT";
  else if (
    !publish &&
    (row.status !== "published" ||
      row.revision !== w.promotion_revision ||
      !row.approval_ref ||
      !ctx.approvedPromotion(w.promotion_candidate_id, row.approval_ref))
  )
    hold = "LINKED_PROMOTION_CHANGED";
  else if (
    Date.parse(row.ends_at) <= now ||
    (typeof b.effective_until === "string" &&
      (Date.parse(b.effective_until) <= now ||
        Date.parse(b.effective_until) > Date.parse(row.ends_at)))
  )
    hold = "LINKED_TIME_INVALID";
  else
    try {
      ctx.clock.assertTimeSensitiveWritesAllowed(ctx.merchant);
    } catch {
      hold = "LINKED_CLOCK_UNVERIFIED";
    }
  return { stage, promotion, reject, hold, approve: hold ? undefined : key("approve") };
}
export function linkedProjection(review: NonNullable<ReturnType<typeof linkedReview>>) {
  return {
    linked_stage: review.stage,
    linked_reject: review.reject,
    ...(review.hold ? { linked_hold: review.hold } : { linked_approve: review.approve }),
  };
}
