import type { FixedInstanceMcpClient } from "./mcp-client.js";
import type { FixedInstanceBinding } from "./binding.js";
import { ACTIVITY_TOOL, candidatePattern } from "../mcp/store-activity-schema.js";

type Input = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
// All actions here only read. Only the original authenticated owner page may
// create a confirmation, and only a signed decision can reach the worker.
export async function runApproval(
  store: Store,
  binding: FixedInstanceBinding,
  input?: Input,
): Promise<Input> {
  const invalid = { status: "invalid", code: "INVALID_APPROVAL_QUERY" };
  const unknown = { status: "unknown", code: "CHECK_APPROVAL_RECEIPT" };
  if (
    !input ||
    Object.keys(input).sort().join() !== "action,candidate_id" ||
    (input.action !== "status" &&
      input.action !== "review_rejection" &&
      input.action !== "review_promotion_approval" &&
      input.action !== "review_promotion_rejection" &&
      !(
        typeof input.action === "string" &&
        /^review_linked_(promotion|broadcast)_(approval|rejection)$/.test(input.action)
      )) ||
    typeof input.candidate_id !== "string" ||
    !new RegExp(candidatePattern).test(input.candidate_id)
  )
    return invalid;
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:activity-read") || !scope.includes("merchant:read"))
      return { status: "blocked", code: "ACTIVITY_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const response = await client.callTool(ACTIVITY_TOOL, {
      section: "approvals",
      candidate_id: input.candidate_id,
    });
    const body = response.structuredContent;
    if (
      response.isError ||
      !body ||
      body.truncated ||
      body.source !== "store-operations" ||
      body.section !== "approvals" ||
      body.total !== 1 ||
      !Array.isArray(body.items) ||
      body.items.length !== 1 ||
      body.next_cursor !== null
    )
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
    const result = { candidate_id, tool, risk, expires_at, candidate_status };
    if (operation_status !== undefined || operation_id !== undefined || decision !== undefined) {
      if (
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
