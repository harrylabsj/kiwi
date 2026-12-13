import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

// Disposable historical shop, real PKCE, owner challenges and worker.
// No merchant data, credentials, operation ids or approval links in the report.
export async function verifyResumeDecision({
  cookie,
  session,
  device,
  credentialId,
  bindingRef,
  authorizeAdapter,
  verifyDesktop,
  signOneDecision,
  request,
  origin,
  restart,
}) {
  const auth = await authorizeAdapter(cookie, ["merchant:read", "merchant:reception-control"]);
  const activity = await authorizeAdapter(cookie, ["merchant:read", "merchant:activity-read"]);
  const call = async (args, command = "reception") =>
    verifyDesktop(command === "approval" ? activity : auth, bindingRef, args, [command]);
  const status = () => call({ action: "status" });
  const first = await status();
  assert.equal(first.service_state, "OPERATING");
  const paused = await call({ action: "pause", review_id: first.review_id });
  assert.equal(paused.service_state, "PAUSED");
  const sign = async (proposal, decision, sequence) => {
    const link = new URL(proposal.confirmation_url);
    assert.equal(link.origin, origin);
    assert.equal(link.pathname, "/merchant/trusted/confirm");
    const resource = "/merchant/api/v1/confirmations/by-ref/" + link.searchParams.get("ref");
    assert.equal((await request(resource)).status, 401);
    const res = await request(resource, { headers: { cookie } });
    assert.equal(res.status, 200);
    const descriptor = await res.json();
    assert.equal(descriptor.candidate_id, proposal.candidate_id);
    assert.equal(descriptor.operation_id, proposal.operation_id);
    assert.equal(descriptor.decision, decision);
    assert.equal(descriptor.snapshot.tool, "kiwi_workbench_service_resume");
    assert.equal(descriptor.snapshot.arguments.expected_revision, paused.service_revision);
    await signOneDecision({ descriptor, cookie, session, device, credentialId, sequence });
    const deadline = Date.now() + 16000;
    let receipt;
    do {
      receipt = await call({ action: "status", candidate_id: proposal.candidate_id }, "approval");
      if (receipt.operation_status === "succeeded") break;
      await delay(200);
    } while (Date.now() < deadline);
    assert.equal(receipt.operation_id, proposal.operation_id);
    assert.equal(receipt.decision, decision);
    assert.equal(receipt.candidate_status, decision === "approve" ? "executed" : "rejected");
    assert.equal(receipt.operation_status, "succeeded");
    const original = await call({ action: "status", candidate_id: proposal.candidate_id });
    assert.equal(original.operation_status, "succeeded");
    assert.equal(original.decision, decision);
    assert.equal(original.operation_id, receipt.operation_id);
    assert.equal(original.matched, decision === "approve");
    return receipt;
  };
  const interrupted = await call({ action: "resume", review_id: (await status()).review_id });
  assert.equal(interrupted.status, "awaiting_device");
  const initial = await call({ action: "status", candidate_id: interrupted.candidate_id });
  assert.equal(initial.candidate_status, "pending_approval");
  assert.equal(initial.operation_id, undefined);
  assert.equal(interrupted.reused_candidate, false);
  assert.equal((await status()).service_state, "PAUSED");
  assert.equal((await status()).pending_count, 1);
  await restart();
  const pending = await status();
  assert.equal(pending.service_state, "PAUSED");
  assert.equal(pending.pending_count, 1);
  assert.equal(pending.pending_resumes[0].candidate_id, interrupted.candidate_id);
  assert.equal(pending.pending_resumes[0].current, true);
  const same = await call({ action: "resume", review_id: pending.review_id });
  assert.equal(same.reused_candidate, true);
  assert.equal(same.confirmation_url, interrupted.confirmation_url);
  assert.equal(same.operation_id, interrupted.operation_id);
  assert.equal(same.candidate_id, interrupted.candidate_id);
  const refusal = await call({
    action: "reject_resume",
    candidate_id: same.candidate_id,
    review_id: (await status()).review_id,
  });
  assert.equal(refusal.status, "awaiting_device");
  assert.equal(refusal.decision, "reject");
  assert.notEqual(refusal.operation_id, same.operation_id);
  const rejected = await sign(refusal, "reject", 3);
  const after = await status();
  assert.equal(after.service_state, "PAUSED");
  assert.equal(after.service_revision, paused.service_revision);
  assert.equal(after.pending_count, undefined);
  const newRequest = await call({ action: "resume", review_id: after.review_id });
  assert.equal(newRequest.status, "awaiting_device");
  assert.notEqual(newRequest.candidate_id, interrupted.candidate_id);
  await restart();
  const again = await status();
  const resumed = await call({
    action: "resume",
    review_id: again.review_id,
    candidate_id: newRequest.candidate_id,
  });
  assert.equal(resumed.operation_id, newRequest.operation_id);
  assert.equal(resumed.reused_candidate, true);
  const approved = await sign(resumed, "approve", 4);
  await restart();
  const finished = await call({ action: "status", operation_id: approved.operation_id });
  assert.equal(finished.matched, true);
  assert.equal(finished.service_state, "OPERATING");
  assert.equal(finished.service_revision, paused.service_revision + 1);
  assert.deepEqual(
    await call({ action: "status", candidate_id: rejected.candidate_id }, "approval"),
    rejected,
  );
  assert.deepEqual(
    await call({ action: "status", candidate_id: approved.candidate_id }, "approval"),
    approved,
  );
  return {
    reception_scope_readback: true,
    reused_unsigned_request: true,
    decline_kept_paused: true,
    approval_readback: true,
    confirmed_original_operation: true,
    latest_state: finished.service_state,
    resume_count: 1,
    checkRollback(db) {
      const state = db
        .prepare("SELECT state,revision,resume_operation_id FROM workbench_service_control")
        .get();
      assert.equal(state.state, "OPERATING");
      assert.equal(state.revision, finished.service_revision);
      assert.equal(state.resume_operation_id, approved.operation_id);
      for (const entry of [approved, rejected]) {
        const rows = db
          .prepare(
            "SELECT operation_id,decision FROM workbench_approval_decisions WHERE candidate_id=?",
          )
          .all(entry.candidate_id);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].operation_id, entry.operation_id);
        assert.equal(rows[0].decision, entry.decision);
      }
      return true;
    },
  };
}
