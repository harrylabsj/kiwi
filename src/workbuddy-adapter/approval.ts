import type { FixedInstanceMcpClient } from "./mcp-client.js";
import type { FixedInstanceBinding } from "./binding.js";
import { ACTIVITY_TOOL, candidatePattern, pendingKind } from "../mcp/store-activity-schema.js";

type Input = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[]; access_token?: string }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
// All actions here only read. Only the original authenticated owner page may
// create a confirmation, and only a signed decision can reach the worker.
const ownerKind = /^(broadcast_(?:publish|revise|withdraw)|grant_(?:create|revoke))$/;
const ownerAction =
  /^review_(broadcast_(?:publish|revise|withdraw)|grant_(?:create|revoke))_(approval|rejection)$/;
export async function runApproval(
  store: Store,
  binding: FixedInstanceBinding,
  input?: Input,
): Promise<Input> {
  const invalid = { status: "invalid", code: "INVALID_APPROVAL_QUERY" };
  const unknown = { status: "unknown", code: "CHECK_APPROVAL_RECEIPT" };
  if (!input) return invalid;
  const find = input.action === "find_pending";
  if (find && (Object.keys(input).sort().join() !== "action,kind" || !pendingKind(input.kind)))
    return invalid;
  if (
    !find &&
    (Object.keys(input).sort().join() !== "action,candidate_id" ||
      (input.action !== "status" &&
        input.action !== "review_rejection" &&
        input.action !== "review_promotion_approval" &&
        input.action !== "review_promotion_rejection" &&
        !(typeof input.action === "string" && ownerAction.test(input.action)) &&
        !(
          typeof input.action === "string" &&
          /^review_linked_(promotion|broadcast)_(approval|rejection)$/.test(input.action)
        )) ||
      typeof input.candidate_id !== "string" ||
      !new RegExp(candidatePattern).test(input.candidate_id))
  )
    return invalid;
  try {
    const first = await store.ensureToken();
    const { scope } = first;
    if (!scope.includes("merchant:activity-read") || !scope.includes("merchant:read"))
      return { status: "blocked", code: "ACTIVITY_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const response = await client.callTool(ACTIVITY_TOOL, {
      section: "approvals",
      ...(find ? { pending_kind: input.kind } : { candidate_id: input.candidate_id }),
    });
    const body = response.structuredContent;
    if (
      response.isError ||
      !body ||
      body.truncated ||
      body.source !== "store-operations" ||
      body.section !== "approvals" ||
      !Array.isArray(body.items) ||
      body.next_cursor !== null
    )
      return unknown;
    if (find) {
      const latest = await store.ensureToken();
      if (
        !latest.scope.includes("merchant:activity-read") ||
        !latest.scope.includes("merchant:read") ||
        latest.access_token !== first.access_token ||
        body.pending_kind !== input.kind ||
        typeof body.checked_pending !== "number" ||
        !Number.isSafeInteger(body.checked_pending) ||
        typeof body.total !== "number" ||
        !Number.isSafeInteger(body.total) ||
        body.total < 0 ||
        body.total > body.checked_pending ||
        typeof body.observed_at !== "string" ||
        !Number.isFinite(Date.parse(body.observed_at)) ||
        new Date(body.observed_at).toISOString() !== body.observed_at
      )
        return unknown;
      if (body.total !== 1) {
        if (body.items.length) return unknown;
        return {
          status: body.total === 0 ? "no_pending_match" : "ambiguous",
          kind: input.kind,
          matches: body.total,
          checked_pending: body.checked_pending,
          observed_at: body.observed_at,
        };
      }
      const match = body.items[0];
      const kind = String(input.kind);
      const expectedRisk = kind.startsWith("grant_")
        ? "authorization_change"
        : kind.startsWith("broadcast_")
          ? "broadcast_publish"
          : kind === "service_resume"
            ? "service_resume"
            : "promotion_publish";
      if (
        !match ||
        match.tool !== "kiwi_workbench_" + input.kind ||
        match.risk !== expectedRisk ||
        match.candidate_status !== "pending_approval" ||
        typeof match.candidate_id !== "string" ||
        !new RegExp(candidatePattern).test(match.candidate_id) ||
        !(Date.parse(match.expires_at) > Math.max(Date.now(), Date.parse(body.observed_at)))
      )
        return unknown;
      input = { action: "status", candidate_id: match.candidate_id };
    } else if (body.pending_kind !== undefined) return unknown;
    if (body.total !== 1 || body.items.length !== 1 || typeof input.candidate_id !== "string")
      return unknown;
    const item = body.items[0] as Input;
    const {
      candidate_id,
      tool,
      risk,
      expires_at,
      candidate_status,
      decision,
      operation_id,
      operation_status,
      reject_review,
    } = item;
    if (
      candidate_id !== input.candidate_id ||
      typeof tool !== "string" ||
      !/^\w{1,100}$/.test(tool) ||
      typeof risk !== "string" ||
      !/^[-.\w:]{1,80}$/.test(risk) ||
      typeof expires_at !== "string" ||
      !Number.isFinite(Date.parse(expires_at)) ||
      typeof candidate_status !== "string" ||
      !["pending_approval", "approved", "executed", "rejected", "expired", "superseded"].includes(
        candidate_status,
      )
    )
      return unknown;
    const result = {
      candidate_id,
      tool,
      risk,
      expires_at,
      candidate_status,
      ...(find
        ? {
            kind: body.pending_kind,
            checked_pending: body.checked_pending,
            matches: 1,
            observed_at: body.observed_at,
          }
        : {}),
    };
    if (operation_status !== undefined || operation_id !== undefined || decision !== undefined) {
      if (
        ["owner_kind", "owner_approve", "owner_reject", "owner_hold"].some(
          (k) => item[k] !== undefined,
        ) ||
        item.linked_stage !== undefined ||
        item.linked_approve !== undefined ||
        item.linked_reject !== undefined ||
        item.linked_hold !== undefined ||
        reject_review !== undefined ||
        item.promotion_approve !== undefined ||
        item.promotion_reject !== undefined ||
        item.promotion_hold !== undefined ||
        typeof operation_id !== "string" ||
        !/^wop_[a-f0-9]{32}$/.test(operation_id) ||
        (decision !== "approve" && decision !== "reject") ||
        typeof operation_status !== "string" ||
        !["accepted", "running", "succeeded", "failed", "unknown"].includes(operation_status) ||
        (operation_status === "succeeded" &&
          candidate_status !== (decision === "reject" ? "rejected" : "executed"))
      )
        return unknown;
      const next = item.linked_candidate_id,
        partial = item.linked_partial,
        recorded = item.feed_recorded;
      const proof = operation_status === "succeeded" && decision === "approve";
      if (item.owner_recorded !== undefined || item.changed_since !== undefined) {
        const kind = item.owner_recorded;
        if (
          !proof ||
          typeof kind !== "string" ||
          !ownerKind.test(kind) ||
          tool !== "kiwi_workbench_" + kind ||
          risk !== (kind.startsWith("grant_") ? "authorization_change" : "broadcast_publish") ||
          typeof item.changed_since !== "boolean" ||
          recorded !== undefined ||
          next !== undefined ||
          partial !== undefined
        )
          return unknown;
        return {
          status: "verified",
          ...result,
          operation_id,
          operation_status,
          decision,
          owner_recorded: kind,
          changed_since: item.changed_since,
        };
      }
      const first = tool === "kiwi_workbench_promotion_publish" && risk === "promotion_publish";
      const second = tool === "kiwi_workbench_broadcast_publish" && risk === "broadcast_publish";
      if (
        next !== undefined &&
        (!proof ||
          !first ||
          partial !== undefined ||
          typeof next !== "string" ||
          next === candidate_id ||
          !new RegExp(candidatePattern).test(next))
      )
        return unknown;
      if (partial !== undefined && (!proof || !first || partial !== true)) return unknown;
      if (recorded !== undefined && (!proof || !second || recorded !== true)) return unknown;
      return {
        status: "verified",
        ...result,
        operation_id,
        operation_status,
        decision,
        ...(next ? { linked_candidate_id: next } : {}),
        ...(partial ? { linked_partial: true } : {}),
        ...(recorded ? { feed_recorded: true } : {}),
      };
    }
    if (
      item.linked_candidate_id !== undefined ||
      item.linked_partial !== undefined ||
      item.feed_recorded !== undefined
    )
      return unknown;
    const wanted = ownerAction.exec(String(input.action));
    if (item.owner_recorded !== undefined || item.changed_since !== undefined) return unknown;
    const kind = item.owner_kind;
    if (kind !== undefined) {
      const yes = item.owner_approve,
        no = item.owner_reject,
        hold = item.owner_hold;
      const key = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
      if (
        typeof kind !== "string" ||
        !ownerKind.test(kind) ||
        tool !== "kiwi_workbench_" + kind ||
        risk !== (kind.startsWith("grant_") ? "authorization_change" : "broadcast_publish") ||
        candidate_status !== "pending_approval" ||
        reject_review !== undefined ||
        Object.keys(item).some((k) => k.startsWith("linked_") || k.startsWith("promotion_")) ||
        !key(no) ||
        (hold === undefined
          ? !key(yes) || yes === no
          : yes !== undefined ||
            typeof hold !== "string" ||
            ![
              "OWNER_TARGET_CHANGED",
              "OWNER_TARGET_EXPIRED",
              "OWNER_DRAFT_AUTH_CHANGED",
              "OWNER_TIME_UNVERIFIED",
            ].includes(hold))
      )
        return unknown;
      if (input.action === "status")
        return {
          status: "verified",
          ...result,
          owner_kind: kind,
          ...(hold ? { owner_hold: hold } : {}),
        };
      if (wanted?.[1] !== kind || Date.parse(expires_at) <= Date.now())
        return { status: "blocked", code: "OWNER_REVIEW_REQUIRED" };
      const decision = wanted[2] === "approval" ? "approve" : "reject";
      const revision = decision === "approve" ? yes : no;
      if (!key(revision)) return { status: "blocked", code: hold };
      const url = new URL("/merchant/trusted/review", binding.instanceOrigin);
      url.searchParams.set("owner_" + decision, input.candidate_id);
      url.searchParams.set("revision", revision);
      return {
        status: "awaiting_owner",
        ...result,
        owner_kind: kind,
        decision,
        owner_url: url.href,
      };
    }
    if (
      item.owner_approve !== undefined ||
      item.owner_reject !== undefined ||
      item.owner_hold !== undefined
    )
      return unknown;
    if (wanted) return { status: "blocked", code: "OWNER_REVIEW_UNAVAILABLE" };
    const stage = item.linked_stage;
    const wantsLinked = String(input.action).startsWith("review_linked_");
    if (stage !== undefined) {
      const hold = item.linked_hold,
        yes = item.linked_approve,
        no = item.linked_reject;
      const valid = (key: unknown): key is string =>
        typeof key === "string" && /^[a-f0-9]{64}$/.test(key);
      if (
        candidate_status !== "pending_approval" ||
        reject_review !== undefined ||
        item.promotion_hold !== undefined ||
        item.promotion_approve !== undefined ||
        item.promotion_reject !== undefined ||
        !(stage === "promotion" || stage === "broadcast") ||
        risk !== stage + "_publish" ||
        tool !== "kiwi_workbench_" + stage + "_publish" ||
        !valid(no) ||
        (hold === undefined
          ? !valid(yes) || yes === no
          : yes !== undefined ||
            typeof hold !== "string" ||
            ![
              "LINKED_DRAFT_AUTH_CHANGED",
              "LINKED_WORKFLOW_CONFLICT",
              "LINKED_CLOCK_UNVERIFIED",
              "LINKED_PROMOTION_CHANGED",
              "LINKED_TIME_INVALID",
            ].includes(hold))
      )
        return unknown;
      if (input.action === "status")
        return {
          status: "verified",
          ...result,
          linked_stage: stage,
          ...(hold ? { linked_hold: hold } : {}),
        };
      if (
        !wantsLinked ||
        !String(input.action).startsWith("review_linked_" + stage + "_") ||
        Date.parse(expires_at) <= Date.now()
      )
        return { status: "blocked", code: "LINKED_REVIEW_REQUIRED" };
      const decision = String(input.action).endsWith("_approval") ? "approve" : "reject";
      const key = decision === "approve" ? yes : no;
      if (!valid(key)) return { status: "blocked", code: hold };
      const url = new URL("/merchant/trusted/review", binding.instanceOrigin);
      url.searchParams.set("linked_" + stage + "_" + decision, input.candidate_id);
      url.searchParams.set("revision", key);
      return {
        status: "awaiting_owner",
        ...result,
        linked_stage: stage,
        decision,
        owner_url: url.href,
      };
    }
    if (
      item.linked_approve !== undefined ||
      item.linked_reject !== undefined ||
      item.linked_hold !== undefined
    )
      return unknown;
    if (wantsLinked) return { status: "blocked", code: "LINKED_REVIEW_UNAVAILABLE" };
    const hold = item.promotion_hold;
    if (
      hold !== undefined &&
      (typeof hold !== "string" ||
        ![
          "PROMOTION_PRODUCTS_CHANGED",
          "PROMOTION_CLOCK_UNVERIFIED",
          "PROMOTION_ENDED",
          "PROMOTION_BROADCAST_PENDING",
        ].includes(hold) ||
        candidate_status !== "pending_approval" ||
        tool !== "kiwi_workbench_promotion_publish" ||
        risk !== "promotion_publish" ||
        item.promotion_approve !== undefined)
    )
      return unknown;
    if (input.action === "status")
      return { status: "verified", ...result, ...(hold ? { promotion_hold: hold } : {}) };
    if (
      input.action === "review_promotion_approval" ||
      input.action === "review_promotion_rejection"
    ) {
      const decision = input.action === "review_promotion_approval" ? "approve" : "reject";
      if (decision === "approve" && hold) return { status: "blocked", code: hold };
      const revision = item["promotion_" + decision];
      if (
        candidate_status !== "pending_approval" ||
        Date.parse(expires_at) <= Date.now() ||
        risk !== "promotion_publish" ||
        reject_review !== undefined ||
        !["kiwi_workbench_promotion_publish", "kiwi_workbench_promotion_withdraw"].includes(tool) ||
        typeof revision !== "string" ||
        !/^[a-f0-9]{64}$/.test(revision)
      )
        return { status: "blocked", code: "PROMOTION_REVIEW_UNAVAILABLE" };
      const url = new URL("/merchant/trusted/review", binding.instanceOrigin);
      url.searchParams.set("promotion_" + decision, candidate_id);
      url.searchParams.set("revision", revision);
      return { status: "awaiting_owner", ...result, decision, owner_url: url.href };
    }
    if (
      candidate_status !== "pending_approval" ||
      Date.parse(expires_at) <= Date.now() ||
      typeof reject_review !== "string" ||
      !/^[a-f0-9]{64}$/.test(reject_review) ||
      ![
        "draft_product_change",
        "kiwi_merchant_prepare_inventory_update",
        "kiwi_merchant_prepare_listing_change",
        "kiwi_workbench_product_money_update_exact",
        "kiwi_workbench_product_create_exact",
      ].includes(tool)
    )
      return { status: "blocked", code: "REJECTION_NOT_AVAILABLE" };
    const url = new URL("/merchant/trusted/review", binding.instanceOrigin);
    url.searchParams.set("reject", candidate_id);
    url.searchParams.set("revision", reject_review);
    return { status: "awaiting_owner", ...result, owner_url: url.href };
  } catch {
    return unknown;
  }
}
