import {
  contentHash,
  type WriteApprovalCandidate as Candidate,
} from "../agent/merchant/action-candidate.js";
import { BROADCAST_TOOLS, broadcastPrecondition } from "./feed-executors.js";
import type { MerchantFeedStore } from "./feed-store.js";
import { GRANT_TOOLS } from "./grant-executors.js";
import {
  GRANT_ACTIONS,
  isCurrentGrantAuthorization,
  type MerchantGrantStore,
  type MerchantGrantProjection,
} from "./grant-store.js";
import type { ClockSafetyStore } from "./clock-safety.js";

type Data = Record<string, unknown>;
type Context = {
  actor: string;
  merchant: string;
  grants: MerchantGrantStore;
  feed: MerchantFeedStore;
  clock: Pick<ClockSafetyStore, "assertTimeSensitiveWritesAllowed">;
  now?: () => number;
  /** Only the committed outbox may resume an approved, still unclaimed operation. */
  resumingApproval?: boolean;
};
const kinds = new Map<string, string>([
  [BROADCAST_TOOLS.publish, "broadcast_publish"],
  [BROADCAST_TOOLS.revise, "broadcast_revise"],
  [BROADCAST_TOOLS.withdraw, "broadcast_withdraw"],
  [GRANT_TOOLS.create, "grant_create"],
  [GRANT_TOOLS.revoke, "grant_revoke"],
]);
const same = (a: unknown, b: unknown) => contentHash(a) === contentHash(b);
const fields = (a: Data, allowed: string[]) => Object.keys(a).every((k) => allowed.includes(k));
const data = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
const line = (v: unknown, limit = 160, multi = false): v is string =>
  typeof v === "string" &&
  !!v.trim() &&
  [...v].length <= limit &&
  v.normalize("NFC") === v &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(multi ? v.replaceAll("\n", "") : v);
const ids = (v: unknown): v is string[] =>
  Array.isArray(v) && new Set(v).size === v.length && v.every((s) => line(s) && s.trim() === s);
const timestamp = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(v) &&
  Number.isFinite(Date.parse(v));
function notice(v: unknown): v is Data {
  return (
    data(v) &&
    fields(v, ["kind", "title", "body", "audience", "sku_refs", "effective_until"]) &&
    v.audience === "public" &&
    line(v.kind, 64) &&
    line(v.title, 120) &&
    line(v.body, 4000, true) &&
    (v.sku_refs === undefined || (ids(v.sku_refs) && v.sku_refs.length <= 50)) &&
    (v.effective_until === undefined || timestamp(v.effective_until))
  );
}
function grantScope(action: unknown, type: unknown, selector: unknown) {
  if (!GRANT_ACTIONS.some((x) => x === action)) return false;
  return ["product.read", "product.draft", "product.decide"].includes(String(action))
    ? type === "product" && (selector === "all_products" || (ids(selector) && selector.length > 0))
    : type === "merchant" && selector === "merchant";
}
const selector = (g: MerchantGrantProjection) =>
  g.resource_selector.kind === "sku_ids" ? g.resource_selector.sku_ids : g.resource_selector.kind;
function grantDetails(g: MerchantGrantProjection) {
  return {
    grant_id: g.grant_id,
    subject_id: g.subject_id,
    grant_action: g.action,
    resource_type: g.resource_type,
    resource_selector: selector(g),
    expires_at: g.expires_at,
    grant_version: g.grant_version,
  };
}
export function ownerReview(c: Candidate, ctx: Context) {
  const a = c.arguments,
    p = c.preconditions,
    kind = kinds.get(c.tool),
    now = (ctx.now ?? Date.now)();
  if (
    !kind ||
    !ctx.actor ||
    !ctx.merchant ||
    c.principal_id !== ctx.actor ||
    (c.status !== "pending_approval" && !(ctx.resumingApproval && c.status === "approved")) ||
    !(Date.parse(c.expires_at) > now) ||
    c.arguments_hash !== contentHash(a) ||
    c.preconditions_hash !== contentHash(p) ||
    (a.reason !== undefined && a.reason !== "" && !line(a.reason, 1000, true))
  )
    return;
  let hold: string | undefined;
  let target: Data;
  if (kind.startsWith("broadcast_")) {
    const auth = a.authorization;
    if (
      c.risk !== "broadcast_publish" ||
      !fields(a, ["broadcast_id", "expected_revision", "authorization", "input", "reason"]) ||
      typeof a.broadcast_id !== "string" ||
      !/^bct_[A-Za-z0-9_-]{16,128}$/.test(a.broadcast_id) ||
      !data(auth) ||
      !line(auth.actor_id) ||
      auth.action !== "broadcast.draft" ||
      !Number.isSafeInteger(auth.authorization_generation) ||
      !ids(auth.matched_grant_ids) ||
      !(
        (auth.actor_role === "owner" &&
          auth.actor_id === ctx.actor &&
          auth.matched_grant_ids.length === 0) ||
        (auth.actor_role === "operator" &&
          auth.actor_id !== ctx.actor &&
          auth.matched_grant_ids.length > 0)
      )
    )
      return;
    const existing = ctx.feed.getBroadcast(ctx.merchant, a.broadcast_id);
    if (kind === "broadcast_publish") {
      if (
        a.expected_revision !== undefined ||
        !same(p, { broadcast_id: a.broadcast_id, exists: false })
      )
        return;
      if (existing) hold = "OWNER_TARGET_CHANGED";
    } else {
      if (
        !Number.isSafeInteger(a.expected_revision) ||
        p.revision !== a.expected_revision ||
        p.broadcast_id !== a.broadcast_id ||
        p.status !== "published" ||
        p.audience !== "public" ||
        p.promotion_ref !== null
      )
        return;
      if (!same(p, broadcastPrecondition(existing))) hold = "OWNER_TARGET_CHANGED";
    }
    if (kind === "broadcast_withdraw") {
      if (Object.hasOwn(a, "input")) return;
    } else {
      if (!notice(a.input)) return;
      if (a.input.effective_until !== undefined) {
        if (Date.parse(String(a.input.effective_until)) <= now) hold = "OWNER_TARGET_EXPIRED";
        try {
          ctx.clock.assertTimeSensitiveWritesAllowed(ctx.merchant);
        } catch {
          hold = "OWNER_TIME_UNVERIFIED";
        }
      }
    }
    if (
      !isCurrentGrantAuthorization(ctx.grants, {
        merchantId: ctx.merchant,
        actorId: auth.actor_id,
        action: "broadcast.draft",
        snapshot: auth,
      })
    )
      hold = "OWNER_DRAFT_AUTH_CHANGED";
    target = {
      author: auth.actor_id,
      role: auth.actor_role,
      prior: existing ? broadcastPrecondition(existing) : null,
    };
  } else {
    if (
      c.risk !== "authorization_change" ||
      a.owner_actor_id !== ctx.actor ||
      !line(p.subject_id) ||
      p.subject_id !== p.subject_id.trim() ||
      p.subject_id === ctx.actor ||
      !Number.isSafeInteger(p.authorization_generation)
    )
      return;
    const generation = ctx.grants.authorizationGeneration(ctx.merchant, p.subject_id);
    if (generation !== p.authorization_generation) hold = "OWNER_TARGET_CHANGED";
    if (kind === "grant_create") {
      if (
        !fields(a, [
          "owner_actor_id",
          "subject_id",
          "grant_action",
          "resource_type",
          "resource_selector",
          "expires_at",
          "reason",
        ]) ||
        !fields(p, ["subject_id", "authorization_generation"]) ||
        a.subject_id !== p.subject_id ||
        !grantScope(a.grant_action, a.resource_type, a.resource_selector) ||
        !timestamp(a.expires_at)
      )
        return;
      if (Date.parse(a.expires_at) <= now) hold = "OWNER_TARGET_EXPIRED";
      target = {
        generation,
        subject_id: a.subject_id,
        grant_action: a.grant_action,
        resource_type: a.resource_type,
        resource_selector: a.resource_selector,
        expires_at: a.expires_at,
      };
    } else {
      if (
        !fields(a, ["owner_actor_id", "grant_id", "reason"]) ||
        typeof a.grant_id !== "string" ||
        !/^mgr_[A-Za-z0-9_-]{22}$/.test(a.grant_id)
      )
        return;
      const g = ctx.grants.getGrant(ctx.merchant, a.grant_id);
      if (
        !g ||
        g.granted_by !== ctx.actor ||
        g.merchant_id !== ctx.merchant ||
        !grantScope(g.action, g.resource_type, selector(g)) ||
        !same(p, {
          grant_id: g.grant_id,
          subject_id: g.subject_id,
          grant_version: g.grant_version,
          revoked_at: null,
          authorization_generation: p.authorization_generation,
        })
      )
        return;
      if (g.revoked_at !== null) hold = "OWNER_TARGET_CHANGED";
      target = { generation, ...grantDetails(g), revoked_at: g.revoked_at };
    }
  }
  const key = (decision: string) =>
    contentHash([
      "workbuddy-owner-decision-v1",
      ctx.merchant,
      ctx.actor,
      c.candidate_id,
      kind,
      c.risk,
      c.created_at,
      c.expires_at,
      c.arguments_hash,
      c.preconditions_hash,
      decision,
      target,
    ]).slice(7);
  return { kind, target, hold, approve: hold ? undefined : key("approve"), reject: key("reject") };
}

export function ownerReceipt(c: Candidate, operation: string, ctx: Context) {
  const kind = kinds.get(c.tool),
    a = c.arguments;
  if (!kind || Object.hasOwn(a, "workflow_id")) return;
  const fail = (): never => {
    throw Error("Unverified owner operation");
  };
  if (kind.startsWith("broadcast_")) {
    const op = ctx.feed.getOperation(ctx.merchant, operation);
    if (
      !op ||
      op.operation_kind !== kind ||
      op.broadcast_id !== a.broadcast_id ||
      op.revision !== (kind === "broadcast_publish" ? 1 : Number(a.expected_revision) + 1)
    )
      return fail();
    const current = ctx.feed.getBroadcast(ctx.merchant, op.broadcast_id);
    if (
      !current ||
      current.revision < op.revision ||
      (current.revision === op.revision &&
        current.status !== (kind === "broadcast_withdraw" ? "withdrawn" : "published"))
    )
      return fail();
    // Never infer a current publication from the revision number alone.
    if (current.revision === op.revision && kind !== "broadcast_withdraw") {
      const input = a.input;
      if (
        !notice(input) ||
        current.title !== input.title ||
        current.kind !== input.kind ||
        current.body !== input.body ||
        current.audience !== input.audience ||
        !same(current.skuRefs ?? [], input.sku_refs ?? []) ||
        current.promotionRef !== undefined ||
        current.effectiveUntil !== input.effective_until
      )
        return fail();
    }
    const ended =
      current.effectiveUntil !== undefined &&
      Date.parse(current.effectiveUntil) <= (ctx.now ?? Date.now)();
    return {
      owner_recorded: kind,
      changed_since: current.revision !== op.revision || (ended && kind !== "broadcast_withdraw"),
    };
  }
  const op = ctx.grants.getOperation(ctx.merchant, operation);
  if (!op || op.operation_kind !== kind || op.grant_id !== op.response.grant_id) return fail();
  const g = ctx.grants.getGrant(ctx.merchant, op.grant_id);
  if (
    !g ||
    g.granted_by !== ctx.actor ||
    g.subject_id !== c.preconditions.subject_id ||
    op.response.authorization_generation !== Number(c.preconditions.authorization_generation) + 1
  )
    return fail();
  if (kind === "grant_create") {
    const wanted = Array.isArray(a.resource_selector)
      ? [...a.resource_selector].sort()
      : a.resource_selector;
    if (
      g.action !== a.grant_action ||
      g.resource_type !== a.resource_type ||
      !same(selector(g), wanted) ||
      Date.parse(g.expires_at) !== Date.parse(String(a.expires_at)) ||
      g.grant_version !== op.response.grant_version
    )
      return fail();
  } else if (
    g.grant_id !== a.grant_id ||
    g.revoked_at === null ||
    g.grant_version !== c.preconditions.grant_version
  )
    return fail();
  return {
    owner_recorded: kind,
    changed_since:
      ctx.grants.authorizationGeneration(ctx.merchant, g.subject_id) !==
        op.response.authorization_generation ||
      (kind === "grant_create" &&
        (g.revoked_at !== null || Date.parse(g.expires_at) <= (ctx.now ?? Date.now)())),
  };
}
