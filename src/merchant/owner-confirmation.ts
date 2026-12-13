import { randomBytes } from "node:crypto";
import { contentHash, type WriteApprovalCandidate } from "../agent/merchant/action-candidate.js";
import type { WorkbenchConfirmationStore } from "../http/merchant-management/webauthn-confirmation.js";

/** Freeze an already prepared owner action. Only the device can sign it. */
export function requestOwnerConfirmation(
  confirmations: Pick<WorkbenchConfirmationStore, "createRequest"> &
    Partial<Pick<WorkbenchConfirmationStore, "pendingServiceConfirmation">>,
  candidate: WriteApprovalCandidate,
  merchant: string,
  actor: string,
  authorization: Record<string, unknown>,
  expiresAt: string,
  decision: "approve" | "reject" = "approve",
) {
  if (
    (decision === "reject" && candidate.tool !== "kiwi_workbench_service_resume") ||
    candidate.status !== "pending_approval" ||
    authorization.actor_id !== actor ||
    authorization.actor_role !== "owner" ||
    !(Date.parse(expiresAt) <= Date.parse(candidate.expires_at))
  )
    throw Error("Invalid owner request");
  const operationId = "wop_" + randomBytes(16).toString("hex");
  const input = {
    merchantId: merchant,
    actorId: actor,
    candidateId: candidate.candidate_id,
    decision,
    approvalGeneration: 1,
    operationId,
    expectedVersion: 1,
    expiresAt,
    actionDigest: contentHash({
      arguments: candidate.arguments,
      preconditions: candidate.preconditions,
    }),
    actionSnapshot: {
      merchant_id: merchant,
      candidate_id: candidate.candidate_id,
      decision,
      tool: candidate.tool,
      arguments: candidate.arguments,
      preconditions: candidate.preconditions,
      risk: candidate.risk,
      candidate_expires_at: candidate.expires_at,
      decision_authorization: authorization,
    },
  };
  if (candidate.tool === "kiwi_workbench_service_resume") {
    const prior = confirmations.pendingServiceConfirmation?.(input);
    if (prior) return prior;
  }
  const request = confirmations.createRequest(input);
  return { request_ref: request.requestRef, operation_id: operationId, expires_at: expiresAt };
}
