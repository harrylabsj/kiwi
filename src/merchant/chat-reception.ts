import { contentHash, type WriteApprovalCandidate } from "../agent/merchant/action-candidate.js";
import { candidatePattern } from "../mcp/store-activity-schema.js";
import { randomBytes } from "node:crypto";
import type { MutableServiceState } from "../http/merchant-management/service-state.js";
import type { WorkbenchConfirmationStore } from "../http/merchant-management/webauthn-confirmation.js";
import {
  managementRequestDigest,
  type MerchantManagementOperationStore,
} from "../http/merchant-management/operation-store.js";
import type { MerchantCoreService } from "../merchant-core/service.js";
import { requestOwnerConfirmation } from "./owner-confirmation.js";
import { SERVICE_CONTROL_TOOLS } from "./service-control-executors.js";

type Input = Record<string, unknown>;
type Context = {
  merchantId: string;
  owner: string;
  state: MutableServiceState;
  core: Pick<MerchantCoreService, "prepareServiceResume">;
  resumeReceipt?: (id: string) => Input | undefined;
  pendingResumes?: () => { candidate: WriteApprovalCandidate; decided: boolean }[];
  confirmations: Pick<WorkbenchConfirmationStore, "hasUsableCredential" | "createRequest">;
  operations: MerchantManagementOperationStore;
  readiness: () => Promise<{ ready: boolean; checks: Record<string, { ok: boolean }> }>;
  now?: () => Date;
};
const checks = ["identity", "storage", "policy", "products"];
export function serviceAuthorization(actor: string) {
  return {
    actor_id: actor,
    actor_role: "owner",
    action: "service.resume",
    authorization_generation: 0,
    matched_grant_ids: [],
  };
}

/** Review references are per owner, instance and revision. Restart invalidates unexecuted reviews. */
export function createChatReception(ctx: Context) {
  const reviews = new Map<
    string,
    { revision: number; until: number; action: "pause" | "resume"; pending?: string }
  >();
  const now = () => ctx.now?.() ?? new Date();
  let preparing = false;
  const pending = () => {
    const rows = (ctx.pendingResumes?.() ?? []).filter(
      ({ candidate: c }) => Date.parse(c.expires_at) > now().getTime(),
    );
    const seen = new Set<string>();
    for (const { candidate: c } of rows) {
      if (
        c.principal_id !== ctx.owner ||
        c.tool !== SERVICE_CONTROL_TOOLS.resume ||
        c.status !== "pending_approval" ||
        c.risk !== "service_resume" ||
        !new RegExp(candidatePattern).test(c.candidate_id) ||
        seen.has(c.candidate_id) ||
        c.arguments_hash !== contentHash(c.arguments) ||
        c.preconditions_hash !== contentHash(c.preconditions) ||
        !Number.isSafeInteger(c.arguments.expected_revision) ||
        Number(c.arguments.expected_revision) < 1 ||
        c.preconditions.state !== "PAUSED" ||
        c.arguments.expected_revision !== c.preconditions.revision ||
        Object.keys(c.arguments).some((key) => key !== "expected_revision" && key !== "reason") ||
        Object.keys(c.preconditions).sort().join() !== "revision,state"
      )
        throw Error("Unverified service request");
      seen.add(c.candidate_id);
    }
    const entries = rows.map(({ candidate: c, decided }) => ({
      candidate_id: c.candidate_id,
      expected_revision: c.arguments.expected_revision as number,
      created_at: c.created_at,
      expires_at: c.expires_at,
      current:
        ctx.state.state === "PAUSED" && c.arguments.expected_revision === ctx.state.serviceRevision,
      decided,
    }));
    return {
      rows,
      entries,
      digest: contentHash(
        rows.map(({ candidate: c, decided }) => [
          c.candidate_id,
          c.arguments_hash,
          c.preconditions_hash,
          c.created_at,
          c.expires_at,
          decided,
        ]),
      ),
    };
  };
  const snapshot = () => ({
    service_state: ctx.state.state,
    service_revision: ctx.state.serviceRevision,
  });
  const blocked = (code: string) => ({ status: "blocked", code, ...snapshot() });
  return async (input: Input, actor: string, merchant: string): Promise<Input> => {
    if (!actor || actor !== ctx.owner || merchant !== ctx.merchantId)
      return { status: "blocked", code: "WRONG_STORE" };
    const invalid = { status: "invalid" };
    const { action, review_id, operation_id, candidate_id } = input;
    if (action === "status" && candidate_id !== undefined) {
      if (
        Object.keys(input).length !== 2 ||
        typeof candidate_id !== "string" ||
        !new RegExp(candidatePattern).test(candidate_id)
      )
        return invalid;
      try {
        const record = ctx.resumeReceipt?.(candidate_id);
        if (
          record?.candidate_id !== candidate_id ||
          record.tool !== SERVICE_CONTROL_TOOLS.resume ||
          record.risk !== "service_resume"
        )
          return blocked("CHECK_APPROVAL_RECEIPT");
        const { candidate_status, decision, operation_id: id, operation_status } = record;
        return {
          status: "verified",
          ...snapshot(),
          candidate_id,
          candidate_status,
          ...(id !== undefined
            ? {
                decision,
                operation_id: id,
                operation_status,
                matched:
                  decision === "approve" &&
                  operation_status === "succeeded" &&
                  ctx.state.state === "OPERATING" &&
                  ctx.state.lastResumeOperationId === id,
              }
            : {}),
        };
      } catch {
        return blocked("CHECK_APPROVAL_RECEIPT");
      }
    }
    if (
      action === "status" &&
      Object.keys(input).every((k) => k === "action" || k === "operation_id")
    ) {
      if (operation_id !== undefined) {
        if (typeof operation_id !== "string" || !/^wop_[a-f0-9]{32}$/.test(operation_id))
          return invalid;
        return {
          status: "verified",
          ...snapshot(),
          operation_id,
          matched:
            ctx.state.state === "OPERATING" && operation_id === ctx.state.lastResumeOperationId,
        };
      }
      const state = ctx.state.state;
      if (state !== "OPERATING" && state !== "PAUSED") return { status: "verified", ...snapshot() };
      const ref = "srv_" + randomBytes(24).toString("hex");
      const until = now().getTime() + 300000;
      const next = state === "OPERATING" ? "pause" : "resume";
      for (const [key, entry] of reviews) if (entry.until <= now().getTime()) reviews.delete(key);
      if (reviews.size >= 256) reviews.delete(reviews.keys().next().value!);
      let open;
      try {
        open = pending();
      } catch {
        /* Never disable the safety stop if a record is unreadable. */
      }
      reviews.set(ref, {
        revision: ctx.state.serviceRevision,
        until,
        action: next,
        pending: open?.digest,
      });
      return {
        status: "verified",
        ...snapshot(),
        review_id: ref,
        expires_at: new Date(until).toISOString(),
        next_action: next,
        ...(open
          ? open.entries.length
            ? { pending_resumes: open.entries.slice(0, 20), pending_count: open.entries.length }
            : {}
          : { resume_review_unavailable: true }),
      };
    }
    if (
      (action !== "pause" && action !== "resume" && action !== "reject_resume") ||
      Object.keys(input).some((k) => !["action", "review_id", "candidate_id"].includes(k)) ||
      (candidate_id !== undefined &&
        (action === "pause" ||
          typeof candidate_id !== "string" ||
          !new RegExp(candidatePattern).test(candidate_id))) ||
      (action === "reject_resume" && !candidate_id) ||
      typeof review_id !== "string" ||
      !/^srv_[a-f0-9]{48}$/.test(review_id)
    )
      return invalid;
    const review = reviews.get(review_id);
    const current = () =>
      review &&
      (action === "reject_resume" || review.action === action) &&
      review.until > now().getTime() &&
      ctx.state.serviceRevision === review.revision &&
      ctx.state.state === (review.action === "pause" ? "OPERATING" : "PAUSED");
    try {
      if (action === "pause") {
        const commandType = "runtime.safety_stop";
        const key = {
          commandType,
          actorId: actor,
          merchantId: merchant,
          idempotencyKey: review_id,
          requestDigest: managementRequestDigest({ action, review_id }),
        };
        const prior = ctx.operations.probe(key);
        if (prior.kind === "replay") {
          if (
            prior.receipt.status !== "succeeded" ||
            prior.receipt.result_revision !== ctx.state.serviceRevision ||
            ctx.state.state !== "PAUSED"
          )
            return blocked("RECHECK_SERVICE");
          return {
            status: "paused",
            ...snapshot(),
            operation_id: prior.receipt.operation_id,
            replayed: true,
          };
        }
        if (prior.kind !== "miss" || !current()) return blocked("RECHECK_SERVICE");
        reviews.delete(review_id);
        const started = ctx.operations.begin(key);
        if (started.kind !== "execute") return blocked("RECHECK_SERVICE");
        const operationId = started.operationId;
        const stamp = now().toISOString();
        const applied = ctx.state.pause(undefined);
        ctx.operations.complete(operationId, "succeeded", {
          operation_id: operationId,
          command_type: commandType,
          status: "succeeded",
          resource_ref: "service",
          result_revision: applied.service_revision,
          created_at: stamp,
          completed_at: now().toISOString(),
          support_id: "sup_" + operationId.slice(-8),
        });
        return { status: "paused", ...snapshot(), operation_id: operationId, replayed: false };
      }
      if (!review || !current() || preparing || !review.pending) return blocked("RECHECK_SERVICE");
      const before = pending();
      if (before.digest !== review.pending) return blocked("RECHECK_SERVICE");
      const matched = before.entries.filter((row) =>
        candidate_id ? row.candidate_id === candidate_id : row.current,
      );
      if (candidate_id && !matched.length) return blocked("RECHECK_SERVICE");
      if (matched.length > 1) return blocked("CHOOSE_RESUME_REQUEST");
      const target = matched[0];
      if (
        target?.decided ||
        (action === "resume" && before.entries.some((row) => row.current && row.decided))
      )
        return blocked("CHECK_APPROVAL_RECEIPT");
      if (action === "resume" && target && !target.current) return blocked("RECHECK_SERVICE");
      if (action === "reject_resume" && !target) return blocked("RECHECK_SERVICE");
      reviews.delete(review_id);
      preparing = true;
      try {
        if (action === "resume") {
          const report = await ctx.readiness();
          if (!current() || pending().digest !== before.digest) return blocked("RECHECK_SERVICE");
          const failures = checks.filter((name) => report.checks[name]?.ok !== true);
          if (!report.ready || failures.length || Object.values(report.checks).some((c) => !c.ok))
            return { ...blocked("NOT_READY"), failed_checks: failures };
        }
        if (!ctx.confirmations.hasUsableCredential(merchant, actor))
          return blocked("DEVICE_REQUIRED");
        const prior =
          target &&
          before.rows.find((r) => r.candidate.candidate_id === target.candidate_id)?.candidate;
        if (target && !prior) return blocked("RECHECK_SERVICE");
        const candidate =
          prior ??
          (await ctx.core.prepareServiceResume({ expectedRevision: review.revision })).candidate;
        if (
          !current() ||
          candidate.tool !== SERVICE_CONTROL_TOOLS.resume ||
          // A freshly prepared legacy command may use the merchant service principal,
          // distinct from the signing human. Recovered cloud commands must match both.
          (ctx.pendingResumes && candidate.principal_id !== actor) ||
          candidate.preconditions.state !== "PAUSED" ||
          candidate.arguments.expected_revision !== candidate.preconditions.revision ||
          (action === "resume" && candidate.arguments.expected_revision !== review.revision)
        )
          return blocked("RECHECK_SERVICE");
        if (ctx.pendingResumes) {
          const live = pending();
          const original = live.rows.find(
            (r) => r.candidate.candidate_id === candidate.candidate_id,
          );
          if (
            !original ||
            original.decided ||
            original.candidate.arguments_hash !== candidate.arguments_hash ||
            original.candidate.preconditions_hash !== candidate.preconditions_hash ||
            original.candidate.expires_at !== candidate.expires_at ||
            (prior && before.digest !== live.digest)
          )
            return blocked("RECHECK_SERVICE");
        }
        const decision = action === "resume" ? "approve" : "reject";
        const expiresAt = new Date(
          Math.min(review.until, Date.parse(candidate.expires_at)),
        ).toISOString();
        return {
          status: "awaiting_device",
          ...snapshot(),
          candidate_id: candidate.candidate_id,
          decision,
          reused_candidate: !!prior,
          ...requestOwnerConfirmation(
            ctx.confirmations,
            candidate,
            merchant,
            actor,
            serviceAuthorization(actor),
            expiresAt,
            decision,
          ),
        };
      } finally {
        preparing = false;
      }
    } catch {
      return { status: "unknown", code: "RECHECK_SERVICE" };
    }
  };
}
