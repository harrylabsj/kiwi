import { contentHash } from "../../agent/merchant/action-candidate.js";
import type { MerchantAdminSurface } from "../../merchant-admin/pending-page.js";
import type { WorkbenchConfirmationStore } from "./webauthn-confirmation.js";
import type { OperationResult, OutboxLease, ReconciliationLease } from "./reconciliation-worker.js";

type Authority = Pick<
  MerchantAdminSurface,
  "getCandidate" | "candidateExecutionWasClaimed" | "queryCommittedDecisionOutcome"
>;
type Context = {
  merchantId: string;
  surface: Authority;
  decisions: Pick<WorkbenchConfirmationStore, "verifyCommittedDecision">;
};

// Only a verified, unclaimed operation can enter the original execution
// path. A process may have exited after the write but before acknowledging it.
export async function resumeApproval(
  ctx: Context,
  lease: OutboxLease | ReconciliationLease,
  queryOnly: boolean,
): Promise<OperationResult | undefined> {
  const unknown: OperationResult = {
    status: "unknown",
    error: "original approval could not be verified",
  };
  try {
    if (lease.merchantId !== ctx.merchantId) return unknown;
    const { operationId, candidateId, actorId, decision } = lease;
    const candidate = ctx.surface.getCandidate?.(candidateId);
    if (
      !candidate ||
      candidate.candidate_id !== candidateId ||
      contentHash(candidate.arguments) !== candidate.arguments_hash ||
      contentHash(candidate.preconditions) !== candidate.preconditions_hash
    )
      return unknown;
    const actionDigest = contentHash({
      arguments: candidate.arguments,
      preconditions: candidate.preconditions,
    });
    const proof = { operationId, candidateId, actorId, decision };
    if (
      ("actionDigest" in lease && actionDigest !== lease.actionDigest) ||
      !ctx.decisions.verifyCommittedDecision({ ...proof, actionDigest })
    )
      return unknown;
    const claimed = ctx.surface.candidateExecutionWasClaimed?.(candidateId);
    if (
      !queryOnly &&
      claimed === false &&
      (candidate.status === "pending_approval" || candidate.status === "approved")
    )
      return;
    if (claimed === undefined || !ctx.surface.queryCommittedDecisionOutcome) return unknown;
    return await ctx.surface.queryCommittedDecisionOutcome(proof);
  } catch {
    return unknown;
  }
}
