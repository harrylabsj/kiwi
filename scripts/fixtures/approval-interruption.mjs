// Deterministic interruption points in the local rehearsal database only.
// The runtime, signature checks, business writes and recovery workers are real.
import { checkApprovalRollback } from "../../dist/cloud/managed-upgrade/approval-check.js";
import { dirname } from "node:path";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export async function verifyApprovalInterruption(ctx) {
  const {
    database,
    owner,
    auth,
    bindingRef,
    verifyDesktop,
    request,
    session,
    cookie,
    origin,
    device,
    credentialId,
    signOneDecision,
    stop,
    restoreEntry,
    rollback,
    boot,
    check,
    mode,
    checkRead,
  } = ctx;
  const db = (fn, write = false) => {
    const handle = new DatabaseSync(database, { readOnly: !write });
    try {
      return fn(handle);
    } finally {
      handle.close();
    }
  };
  const post = async (path, input) =>
    request("/merchant/api/v1/" + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie,
        origin,
        "x-csrf-token": (await (await session()).json()).csrf_token,
      },
      body: JSON.stringify(input),
    });
  const stats = [];
  for (const phase of ["unsigned", "preclaim", "written", "unknown"]) {
    const d = phase === "unsigned" ? "reject" : "approve";
    const draft = await post("broadcasts/drafts", {
      action: "publish",
      broadcast: {
        kind: "service_notice",
        title: "本机断点验证",
        body: "隔离演练 " + phase,
        audience: "public",
      },
    });
    assert.equal(draft.status, 201, phase);
    const { candidate } = await draft.json(),
      id = candidate.candidate_id;
    assert.match(id, /^act_[a-f0-9-]{36}$/);
    const lookup = async (action = "status") => {
      const r = await verifyDesktop(auth, bindingRef, { candidate_id: id, action }, ["approval"]);
      assert.doesNotMatch(
        JSON.stringify(r),
        /本机断点|隔离演练|arguments|preconditions|bct_|request_ref/,
      );
      return r;
    };
    const review = await lookup(
      "review_broadcast_publish_" + (d === "approve" ? "approval" : "rejection"),
    );
    assert.equal(review.status, "awaiting_owner");
    const confirm = await post("confirmations", {
      candidate_id: id,
      decision: d,
      owner_review: new URL(review.owner_url).searchParams.get("revision"),
    });
    assert.equal(confirm.status, 201);
    const path = "/merchant/api/v1/confirmations/by-ref/" + (await confirm.json()).request_ref;
    const read = async () => (await request(path, { headers: { cookie } })).json();
    const descriptor = await read();
    assert.equal(descriptor.candidate_id, id);
    const view = () =>
      db((h) => {
        const row = h
          .prepare(
            `SELECT c.status AS candidate, c.executing_at, r.operation_id AS op, r.consumed_at,
        o.status AS operation, q.status AS outbox, q.attempts, j.status AS job
        FROM action_candidates c JOIN workbench_confirmation_requests r ON c.candidate_id=r.candidate_id
        LEFT JOIN workbench_approval_operations o ON o.operation_id=r.operation_id
        LEFT JOIN workbench_approval_outbox q ON q.operation_id=r.operation_id
        LEFT JOIN workbench_reconciliation_jobs j ON j.operation_id=r.operation_id
        WHERE r.merchant_id=? AND c.candidate_id=? AND r.confirmation_id=?`,
          )
          .get(owner, id, descriptor.confirmation_id);
        const n = (table, column, value) =>
          h
            .prepare(
              "SELECT count(*) n FROM " + table + " WHERE merchant_id=? AND " + column + "=?",
            )
            .get(owner, value).n;
        return {
          ...row,
          decisions: n("workbench_approval_decisions", "candidate_id", id),
          events: n("merchant_feed_events", "broadcast_id", candidate.arguments.broadcast_id),
          receipts: n("merchant_feed_operations", "operation_id", row.op),
        };
      });
    const wait = async (predicate, label) => {
      const deadline = Date.now() + 24000;
      do {
        if (predicate(view())) return;
        await delay(150);
      } while (Date.now() < deadline);
      const { operation, outbox, job, candidate } = view();
      throw Error([label, phase, operation, outbox, job, candidate].join(" "));
    };
    const original = view();
    assert.equal(original.decisions, 0);
    assert.match(original.op, /^wop_[a-f0-9]{32}$/);
    if (phase === "unsigned") {
      await stop();
      assert.equal(checkApprovalRollback(dirname(database)), "unsigned");
      await restoreEntry();
      assert.equal((await mode()).entry_mode, "legacy");
      await check();
      assert.deepEqual(view(), original);
      await boot();
      assert.equal((await mode()).pilot_status, "pending_approval");
      assert.deepEqual(view(), original);
      assert.deepEqual(await read(), descriptor);
    }
    // Only delay dispatch, interrupt acknowledgement, or interrupt the
    // candidate status update. Never manufacture a decision or a receipt.
    const trigger = "fixture_approval_" + phase;
    db(
      (h) =>
        h.exec(
          phase === "unsigned"
            ? `CREATE TRIGGER ${trigger} AFTER INSERT ON workbench_approval_outbox WHEN NEW.operation_id='${original.op}'
       BEGIN UPDATE workbench_approval_outbox SET status='leased',lease_owner='fixture-paused',lease_expires_at='2099-01-01T00:00:00.000Z' WHERE operation_id=NEW.operation_id; END`
            : phase === "written" || phase === "preclaim"
              ? `CREATE TRIGGER ${trigger} BEFORE UPDATE OF status ON workbench_approval_outbox
       WHEN OLD.operation_id='${original.op}' AND NEW.status='completed'
       BEGIN SELECT RAISE(ABORT,'local acknowledgement interrupted'); END`
              : `CREATE TRIGGER ${trigger} BEFORE UPDATE OF status ON action_candidates
       WHEN OLD.candidate_id='${id}' AND NEW.status='executed'
       BEGIN SELECT RAISE(ABORT,'local candidate status interrupted'); END`,
        ),
      true,
    );
    if (phase === "preclaim")
      db(
        (h) =>
          h.exec(`CREATE TRIGGER fixture_stop_before_claim
      BEFORE UPDATE OF executing_at ON action_candidates WHEN OLD.candidate_id='${id}' AND NEW.executing_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'interrupted before execution claim'); END`),
        true,
      );
    await signOneDecision({ descriptor, cookie, session, device, credentialId });
    await wait(
      (s) =>
        phase === "unsigned"
          ? s.outbox === "leased" && s.decisions === 1
          : phase === "written" || phase === "preclaim"
            ? s.candidate === (phase === "written" ? "executed" : "approved") &&
              s.outbox === "leased"
            : s.operation === "unknown" && s.job === "pending",
      "interruption",
    );
    await stop();
    const interrupted = view();
    assert.equal(interrupted.op, original.op);
    assert.equal(interrupted.decisions, 1);
    assert.equal(interrupted.events, phase === "unsigned" || phase === "preclaim" ? 0 : 1);
    if (phase === "preclaim") assert.equal(interrupted.executing_at, null);
    assert.equal(interrupted.receipts, interrupted.events);
    db((h) => {
      h.exec("DROP TRIGGER " + trigger);
      if (phase === "preclaim") h.exec("DROP TRIGGER fixture_stop_before_claim");
      if (phase === "unsigned")
        h.prepare(
          "UPDATE workbench_approval_outbox SET status='pending',lease_owner=NULL,lease_expires_at=NULL WHERE operation_id=?",
        ).run(original.op);
      if (phase === "unknown")
        h.prepare(
          "UPDATE workbench_reconciliation_jobs SET next_attempt_at='2000-01-01T00:00:00.000Z' WHERE operation_id=?",
        ).run(original.op);
    }, true);
    assert.equal(checkApprovalRollback(dirname(database)), "in_flight");
    await restoreEntry();
    assert.equal((await mode()).entry_mode, "legacy");
    await check();
    if (phase === "written" || phase === "preclaim") {
      assert.equal(view().outbox, "leased");
      await stop();
      db(
        (h) =>
          h
            .prepare(
              "UPDATE workbench_approval_outbox SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE operation_id=?",
            )
            .run(original.op),
        true,
      );
    } else await wait((s) => s.operation === "succeeded", "legacy result");
    await boot();
    await wait((s) => ["succeeded", "failed"].includes(s.operation), "resumed result");
    const final = view();
    assert.equal(
      final.operation,
      "succeeded",
      phase + " did not recover the original committed result",
    );
    assert.equal(final.op, original.op);
    assert.equal(final.candidate, d === "approve" ? "executed" : "rejected");
    assert.equal(final.outbox, "completed");
    assert.equal(final.job, phase === "unknown" ? "completed" : null);
    assert.equal(final.decisions, 1);
    assert.equal(final.events, d === "approve" ? 1 : 0);
    assert.equal(final.receipts, final.events);
    const result = await lookup();
    assert.equal(result.operation_id, original.op);
    assert.equal(result.operation_status, "succeeded");
    assert.equal(result.decision, d);
    if (d === "approve") assert.equal(result.owner_recorded, "broadcast_publish");
    await stop();
    assert.equal(checkApprovalRollback(dirname(database)), "clear");
    await rollback();
    await check();
    assert.deepEqual(view(), final);
    await boot();
    await check();
    assert.deepEqual(view(), final);
    assert.deepEqual(await lookup(), result);
    stats.push({
      phase,
      decision: d,
      decisions: final.decisions,
      events: final.events,
      receipts: final.receipts,
      reconciled: final.job === "completed",
      same_operation: true,
      held_binary_rollback: true,
      entry_restored: true,
      closed_rollback: true,
    });
    console.log("PASS interrupted approval", phase, "original operation, no repeat write");
  }
  if ((await mode()).pilot_status === "desktop_read_required") {
    await checkRead();
    await boot();
  }
  assert.equal((await mode()).entry_mode, "conversation");
  return stats;
}
