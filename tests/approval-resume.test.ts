import { expect, it, vi } from "vitest";
import {
  contentHash,
  type WriteApprovalCandidate,
} from "../src/agent/merchant/action-candidate.js";
import { resumeApproval } from "../src/http/merchant-management/approval-resume.js";
import {
  committedDecisionOutcomeResult,
  type OutboxLease,
} from "../src/http/merchant-management/reconciliation-worker.js";
function fixture(status: WriteApprovalCandidate["status"], claimed: boolean | undefined) {
  const args = { item: "local" },
    pre = { revision: 2 };
  const candidate: WriteApprovalCandidate = {
    principal_id: "agent",
    candidate_id: "one",
    tool: "test",
    risk: "local",
    status,
    arguments: args,
    preconditions: pre,
    arguments_hash: contentHash(args),
    preconditions_hash: contentHash(pre),
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    expires_at: "2099-01-01",
  };
  const lease: OutboxLease = {
    actorId: "owner",
    merchantId: "store",
    candidateId: "one",
    operationId: "op",
    decision: "approve",
    actionStep: "execute-approved-candidate",
    approvalGeneration: 1,
    actionDigest: contentHash({ arguments: args, preconditions: pre }),
    workerId: "worker",
    fencingToken: 2,
  };
  const query = vi.fn(async () => ({ status: "succeeded" as const }));
  const verify = vi.fn(() => true);
  const ctx = {
    merchantId: "store",
    surface: {
      getCandidate: () => candidate,
      candidateExecutionWasClaimed: () => claimed,
      queryCommittedDecisionOutcome: query,
    },
    decisions: { verifyCommittedDecision: verify },
  };
  return {
    lease,
    query,
    verify,
    candidate,
    ctx,
    run: (read = false) => resumeApproval(ctx, lease, read),
  };
}
it.each(["pending_approval", "approved"] as const)(
  "permits the original signed write only before the execution claim: %s",
  async (status) => {
    const f = fixture(status, false);
    expect(await f.run()).toBeUndefined();
    expect(f.query).not.toHaveBeenCalled();
    expect(f.verify).toHaveBeenCalledTimes(1);
    expect(await f.run(true)).toEqual({ status: "succeeded" });
  },
);
it.each(["approved", "superseded", "executed", "expired", "rejected"] as const)(
  "recovers from the exact operation without re-running the write: %s",
  async (status) => {
    const f = fixture(status, status !== "rejected");
    if (status === "rejected") f.lease.decision = "reject";
    expect(await f.run()).toEqual({ status: "succeeded" });
    expect(f.query).toHaveBeenCalledWith({
      actorId: "owner",
      operationId: "op",
      candidateId: "one",
      decision: f.lease.decision,
    });
  },
);
it.each(["digest", "arguments", "preconditions", "shop", "candidate", "decision", "claim"])(
  "holds unverifiable %s instead of writing or resolving it",
  async (what) => {
    const f = fixture("pending_approval", what === "claim" ? undefined : false);
    if (what === "digest") f.lease.actionDigest = "other";
    if (what === "arguments") f.candidate.arguments.item = "changed";
    if (what === "preconditions") f.candidate.preconditions.revision = 3;
    if (what === "shop") f.lease.merchantId = "other";
    if (what === "candidate") f.lease.candidateId = "other";
    if (what === "decision") f.verify.mockReturnValue(false);
    expect((await f.run())?.status).toBe("unknown");
    expect(f.query).not.toHaveBeenCalled();
  },
);
it("treats failures after a possible write as unknown, but stale preconditions as failed", async () => {
  expect(committedDecisionOutcomeResult({ kind: "stale", executionUncertain: true }).status).toBe(
    "unknown",
  );
  expect(committedDecisionOutcomeResult({ kind: "stale" }).status).toBe("failed");
  const f = fixture("approved", true);
  f.query.mockRejectedValueOnce(Error("lost reply"));
  expect((await f.run())?.status).toBe("unknown");
});
