import { candidatePattern } from "../mcp/store-activity-schema.js";
import { deviceConfirmation, type FixedInstanceBinding } from "./binding.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
type Input = Record<string, unknown>;
const reviewId = (v: unknown) => typeof v === "string" && /^srv_[a-f0-9]{48}$/.test(v);
const operationId = (v: unknown) => typeof v === "string" && /^wop_[a-f0-9]{32}$/.test(v);

export async function runReception(
  store: Store,
  binding: FixedInstanceBinding,
  input?: Input,
): Promise<Input> {
  const invalid = { status: "invalid", code: "INVALID_RECEPTION_REQUEST" };
  const unknown = { status: "unknown", code: "RECHECK_SERVICE" };
  if (!input) return invalid;
  const { action, review_id, operation_id, candidate_id } = input;
  const candidate = (v: unknown) => typeof v === "string" && new RegExp(candidatePattern).test(v);
  if (action === "status") {
    if (
      Object.keys(input).some((k) => !["action", "operation_id", "candidate_id"].includes(k)) ||
      (candidate_id !== undefined && (!candidate(candidate_id) || operation_id !== undefined)) ||
      (operation_id !== undefined && !operationId(operation_id))
    )
      return invalid;
  } else if (
    (action !== "pause" && action !== "resume" && action !== "reject_resume") ||
    Object.keys(input).some((k) => !["action", "review_id", "candidate_id"].includes(k)) ||
    (candidate_id !== undefined && (action === "pause" || !candidate(candidate_id))) ||
    (action === "reject_resume" && !candidate(candidate_id)) ||
    !reviewId(review_id)
  )
    return invalid;
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || !scope.includes("merchant:reception-control"))
      return { status: "blocked", code: "RECEPTION_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const name = "kiwi_merchant_reception_control";
    if (!(await client.listTools()).some((t) => t.name === name))
      return { status: "blocked", code: "RECEPTION_UNAVAILABLE" };
    const result = await client.callTool(name, input);
    const body = result.structuredContent;
    if (result.isError || !body) return unknown;
    if (
      body.status === "blocked" &&
      [
        "WRONG_STORE",
        "RECHECK_SERVICE",
        "NOT_READY",
        "DEVICE_REQUIRED",
        "CHOOSE_RESUME_REQUEST",
        "CHECK_APPROVAL_RECEIPT",
      ].includes(String(body.code)) &&
      typeof body.code === "string"
    ) {
      const failed = Array.isArray(body.failed_checks)
        ? body.failed_checks.filter((c) =>
            ["identity", "storage", "policy", "products"].includes(c),
          )
        : [];
      return {
        status: "blocked",
        code: body.code,
        ...(failed.length ? { failed_checks: failed } : {}),
      };
    }
    const { service_state, service_revision } = body;
    if (
      typeof service_state !== "string" ||
      !["OPERATING", "PAUSED", "DEGRADED", "WITHDRAWN"].includes(service_state) ||
      !Number.isSafeInteger(service_revision) ||
      Number(service_revision) < 1
    )
      return unknown;
    const snapshot = { service_state, service_revision };
    if (action === "status" && body.status === "verified") {
      if (candidate_id !== undefined) {
        const { candidate_status, decision, operation_status, matched } = body;
        if (
          body.candidate_id !== candidate_id ||
          typeof candidate_status !== "string" ||
          ![
            "pending_approval",
            "approved",
            "executed",
            "expired",
            "superseded",
            "rejected",
          ].includes(candidate_status)
        )
          return unknown;
        const record = { status: "verified", ...snapshot, candidate_id, candidate_status };
        if (
          body.operation_id === undefined &&
          decision === undefined &&
          operation_status === undefined &&
          matched === undefined
        )
          return record;
        if (
          !operationId(body.operation_id) ||
          (decision !== "approve" && decision !== "reject") ||
          typeof operation_status !== "string" ||
          !["accepted", "running", "succeeded", "failed", "unknown"].includes(operation_status) ||
          typeof matched !== "boolean" ||
          (matched &&
            (decision !== "approve" ||
              operation_status !== "succeeded" ||
              service_state !== "OPERATING")) ||
          (operation_status === "succeeded" &&
            candidate_status !== (decision === "approve" ? "executed" : "rejected"))
        )
          return unknown;
        return { ...record, operation_id: body.operation_id, operation_status, decision, matched };
      }
      if (operation_id !== undefined) {
        if (
          body.operation_id !== operation_id ||
          typeof body.matched !== "boolean" ||
          (body.matched && service_state !== "OPERATING")
        )
          return unknown;
        return { status: "verified", ...snapshot, operation_id, matched: body.matched };
      }
      if (service_state === "DEGRADED" || service_state === "WITHDRAWN")
        return { status: "verified", ...snapshot };
      if (
        !reviewId(body.review_id) ||
        body.next_action !== (service_state === "PAUSED" ? "resume" : "pause") ||
        typeof body.expires_at !== "string" ||
        !(Date.parse(body.expires_at) > Date.now())
      )
        return unknown;
      let pending;
      if (body.pending_resumes !== undefined || body.pending_count !== undefined) {
        const rows = body.pending_resumes,
          total = body.pending_count;
        if (
          !Array.isArray(rows) ||
          typeof total !== "number" ||
          !Number.isSafeInteger(total) ||
          total <= 0 ||
          rows.length !== Math.min(20, total) ||
          body.resume_review_unavailable !== undefined ||
          new Set(rows.map((r) => r?.candidate_id)).size !== rows.length ||
          !rows.every(
            (r) =>
              r &&
              candidate(r.candidate_id) &&
              Number.isSafeInteger(r.expected_revision) &&
              r.expected_revision > 0 &&
              typeof r.decided === "boolean" &&
              r.current ===
                (service_state === "PAUSED" && service_revision === r.expected_revision) &&
              typeof r.created_at === "string" && Date.parse(r.created_at) < Date.parse(r.expires_at) &&
              typeof r.expires_at === "string" &&
              Date.parse(r.expires_at) > Date.now(),
          )
        )
          return unknown;
        pending = {
          pending_count: total,
          pending_resumes: rows.map(
            ({ candidate_id, expected_revision, created_at, expires_at, current, decided }) => ({
              candidate_id,
              expected_revision,
              created_at,
              expires_at,
              current,
              decided,
            }),
          ),
        };
      }
      return {
        status: "verified",
        ...snapshot,
        ...pending,
        ...(body.resume_review_unavailable === true ? { resume_review_unavailable: true } : {}),
        review_id: body.review_id,
        next_action: body.next_action,
        expires_at: body.expires_at,
      };
    }
    if (
      action === "pause" &&
      body.status === "paused" &&
      service_state === "PAUSED" &&
      typeof body.operation_id === "string" &&
      /^mop_[a-f0-9]{24}$/.test(body.operation_id) &&
      typeof body.replayed === "boolean"
    )
      return {
        status: "paused",
        ...snapshot,
        operation_id: body.operation_id,
        replayed: body.replayed,
      };
    if (
      ((action === "reject_resume" &&
        (service_state === "PAUSED" || service_state === "OPERATING")) ||
        (action === "resume" && service_state === "PAUSED")) &&
      body.status === "awaiting_device"
    ) {
      const receipt = deviceConfirmation(binding, body);
      if (
        body.candidate_id === undefined &&
        candidate_id === undefined &&
        body.decision === undefined &&
        action === "resume" &&
        body.reused_candidate === undefined
      )
        return { ...snapshot, ...receipt };
      if (
        !candidate(body.candidate_id) ||
        body.decision !== (action === "resume" ? "approve" : "reject") ||
        typeof body.reused_candidate !== "boolean" ||
        (candidate_id !== undefined &&
          (candidate_id !== body.candidate_id || !body.reused_candidate))
      )
        return unknown;
      return {
        ...snapshot,
        ...receipt,
        candidate_id: body.candidate_id,
        decision: body.decision,
        reused_candidate: body.reused_candidate,
      };
    }
    return unknown;
  } catch {
    return unknown;
  }
}
