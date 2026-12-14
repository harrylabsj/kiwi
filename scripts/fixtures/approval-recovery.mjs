// Disposable local merchant, independent test issuer, synthetic authenticators only.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export async function verifyApprovalRecovery(c) {
  const {
    owner,
    actor,
    origin,
    session,
    request,
    cookie,
    verifyDesktop,
    auth,
    bindingRef,
    boot,
    rollback,
    stop,
    login,
    check,
    checkRead,
    mode,
    grantFile,
    database,
    signChallenge,
    testCredential,
    signOneDecision,
    save,
  } = c;
  const device = (action) =>
    verifyDesktop(auth, bindingRef, undefined, action ? ["device", action] : ["device"]);
  const dbRead = (fn) => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const counts = () =>
    dbRead((db) => {
      const n = (table, where = "") =>
        db.prepare("SELECT COUNT(*) n FROM " + table + " WHERE merchant_id=? " + where).get(owner)
          .n;
      return {
        active: n("workbench_webauthn_credentials", "AND revoked_at IS NULL"),
        history: n("workbench_webauthn_credentials"),
        decisions: n("workbench_approval_decisions"),
        recoveries: n(
          "workbench_webauthn_registrations",
          "AND registration_id LIKE 'wrg_recovered_%' AND used_at IS NOT NULL",
        ),
      };
    });
  const api = async (path, body, code, who = cookie, from = origin) => {
    const s = await request("/merchant/api/session", { headers: { cookie: who } });
    return request("/merchant/api/v1/" + path, {
      method: "POST",
      headers: {
        origin: from,
        cookie: who,
        "content-type": "application/json",
        "x-csrf-token": (await s.json()).csrf_token,
        ...(code ? { "x-recovery-authorization": code } : {}),
      },
      body: JSON.stringify(body),
    });
  };
  const run = (action, ...args) => api("webauthn/recovery/" + action, ...args);
  const receiptFor = async (reference,kind="recovery") => {
    const snapshot = counts();
    const reply = await api("webauthn/"+kind+"/receipt",{request_ref:reference});
    assert.equal(reply.status,200);
    assert.match(reply.headers.get("cache-control"),/no-store/);
    const body=await reply.json();
    assert.deepEqual(counts(),snapshot);
    assert.doesNotMatch(JSON.stringify(body),/credential_id|request_ref|recover_|backup_|public_key|secret|binding_ref/);
    return body;
  };
  const path = "/merchant/trusted/recover";
  assert.equal((await request(path)).status, c.deliver ? 200 : 404);
  const before = counts();
  assert.equal(before.active, 2);
  await boot();
  const other = await login(path);
  assert.equal(other.headers.get("location"), path);
  const another = other.headers.get("set-cookie").split(";")[0];
  const link = await device("recover");
  assert.equal(link.owner_url, origin + path);
  assert.equal(link.status, "awaiting_owner");
  assert.equal(link.entry_only,true);
  assert.equal(link.recovery_started,false);
  assert.equal(link.credentials_changed,false);
  assert.equal(link.recovery_history,"unverified");
  const page = await request(path);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /navigator.credentials.create/);
  assert.match(html, /navigator.credentials.get/);
  assert.match(html, /停用本店店主的全部原审批凭据/);
  assert.equal((await request(path + "?extra=1")).status, 404);
  assert.equal(
    (await run("options", {}, undefined, cookie, "https://other.app.workbuddy.host")).status,
    403,
  );
  const draft = await api("broadcasts/drafts", {
    action: "publish",
    broadcast: {
      kind: "service_notice",
      title: "isolated",
      body: "must stay private",
      audience: "public",
    },
  });
  assert.equal(draft.status, 201);
  const { candidate_id } = (await draft.json()).candidate;
  const open = async () => {
    const review = await verifyDesktop(
      auth,
      bindingRef,
      { candidate_id, action: "review_broadcast_publish_rejection" },
      ["approval"],
    );
    const revision = new URL(review.owner_url).searchParams.get("revision");
    const result = await api("confirmations", {
      candidate_id,
      decision: "reject",
      owner_review: revision,
    });
    assert.equal(result.status, 201);
    return (
      await request("/merchant/api/v1/confirmations/by-ref/" + (await result.json()).request_ref, {
        headers: { cookie },
      })
    ).json();
  };
  const frozen = await open();
  async function stage() {
    const start = await run("options", {});
    assert.equal(start.status, 200, "recovery options");
    const { options, request_id, retire_count } = await start.json();
    assert.equal(options.excludeCredentials.length, counts().history);
    assert.equal(retire_count, counts().active);
    const next = testCredential(options);
    const payload = { request_id, response: next.build() };
    assert.ok((await run("stage", payload, undefined, another)).status >= 400);
    assert.ok((await run("stage", { request_id, response: next.build(false) })).status >= 400);
    const staged = await run("stage", payload);
    assert.equal(staged.status, 200, "staged replacement");
    const proof = await staged.json();
    assert.match(proof.request_ref, /^recover_[0-9a-f]{64}$/);
    assert.equal(proof.credential_id, next.credentialId);
    const code = randomBytes(32).toString("base64url");
    const signed = signChallenge(proof, next.device, next.credentialId);
    const body = { request_id, retire_count, replace_all: true, assertion: signed };
    const grant = {
        purpose: "kiwi.owner-device-recovery.v1",
        origin,
        merchant_id: owner,
        actor_id: actor,
        binding_ref: bindingRef,
        request_ref: proof.request_ref,
        code_sha256: createHash("sha256").update(code).digest("hex"),
        issued_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 240000).toISOString(),
    };
    const write = (fields) => {
      if (!c.deliver) return save(grantFile,{...grant,...fields});
      assert.equal(c.deliver(grant,"authorize",fields),fields?"unverified":"recorded");
    };
    const withdraw = () => c.deliver(grant,"withdraw");
    const replay = () => c.deliver(grant,"authorize");
    const attempt = (values = {}, secret = code, who = cookie) =>
      run("confirm", { ...body, ...values }, secret, who);
    return { next, write, attempt, withdraw, replay, reference:proof.request_ref };
  }
  const abandoned = await stage();
  assert.equal((await receiptFor(c.backupReceipt,"backup")).credential_state,"registered");
  assert.deepEqual(await receiptFor(abandoned.reference),{status:"unverified"});
  abandoned.write();
  await boot();
  assert.ok((await abandoned.attempt()).status >= 400);
  assert.deepEqual(counts(), before);
  if (c.deliver) {
    const revoked = await stage();
    revoked.write();
    assert.equal(revoked.withdraw(),"withdrawn");
    assert.ok((await revoked.attempt()).status>=400);
    const outOfOrder = await stage();
    assert.equal(outOfOrder.withdraw(),"withdrawn");
    assert.equal(outOfOrder.replay(),"withdrawn");
    assert.ok((await outOfOrder.attempt()).status>=400);
    await boot();
    assert.equal(revoked.replay(),"withdrawn");
    assert.equal(outOfOrder.replay(),"withdrawn");
    assert.deepEqual(counts(),before);
    console.log("PASS signed recovery withdrawals in either arrival order survive restart without replacing devices");
  }
  const first = await stage();
  assert.ok((await first.attempt()).status >= 400);
  for (const patch of [
    { purpose: "kiwi.first-owner-device.v1" },
    { merchant_id: "other" },
    { actor_id: "other" },
    { request_ref: "recover_" + "0".repeat(64) },
    { binding_ref: "bound_" + "0".repeat(64) },
    { expires_at: new Date(Date.now() - 1000).toISOString() },
  ]) {
    first.write(patch);
    assert.ok((await first.attempt()).status >= 400);
  }
  first.write();
  assert.ok((await first.attempt({ replace_all: false })).status >= 400);
  assert.ok((await first.attempt({ retire_count: 0 })).status >= 400);
  assert.ok((await first.attempt({}, undefined, another)).status >= 400);
  assert.ok((await first.attempt({}, randomBytes(32).toString("base64url"))).status >= 400);
  assert.deepEqual(counts(), before);
  // Lose the response after commit. Only a read of that exact operation
  // may establish success, even after a process restart.
  const saved = await first.attempt();
  assert.equal(saved.status, 201, "first recovery");
  await saved.body.cancel();
  await boot();
  if (c.deliver) {
    assert.equal(first.replay(),"completed");
    assert.equal(first.withdraw(),"completed");
  }
  const exact = await receiptFor(first.reference);
  assert.deepEqual(exact,{status:"completed",retired:2,credential_state:"registered",completed_at:exact.completed_at});
  assert.ok(Number.isFinite(Date.parse(exact.completed_at)));
  assert.deepEqual(await receiptFor(abandoned.reference),{status:"unverified"});
  assert.equal((await receiptFor(c.backupReceipt,"backup")).credential_state,"revoked");
  assert.ok((await run("receipt",{request_ref:first.reference,replace_all:true})).status>=400);
  assert.ok((await run("receipt",{request_ref:first.reference},undefined,cookie,"https://other.app.workbuddy.host")).status>=400);
  assert.ok((await run("receipt",{request_ref:c.backupReceipt})).status>=400);
  assert.deepEqual(await receiptFor("recover_"+"0".repeat(64)),{status:"unverified"});
  assert.deepEqual(await receiptFor(first.reference),exact);
  assert.deepEqual(counts(), {
    active: 1,
    history: before.history + 1,
    decisions: before.decisions,
    recoveries: 1,
  });
  assert.ok((await first.attempt()).status >= 400);
  const restored = await device();
  assert.equal(restored.credential_count, 1);
  assert.ok(Number.isFinite(Date.parse(restored.last_recovery_at)));
  assert.ok(
    (await api("confirmations/" + frozen.confirmation_id + "/assertion-options", {})).status >= 400,
  );
  const read = () =>
    verifyDesktop(auth, bindingRef, { candidate_id, action: "status" }, ["approval"]);
  assert.equal((await read()).candidate_status, "pending_approval");
  const current = await open();
  await signOneDecision({
    descriptor: current,
    cookie,
    session,
    device: first.next.device,
    credentialId: first.next.credentialId,
  });
  const end = Date.now() + 20000;
  let receipt;
  do {
    receipt = await read();
    if (receipt.operation_status === "succeeded") break;
    await delay(160);
  } while (Date.now() < end);
  assert.equal(receipt.candidate_status, "rejected");
  assert.equal(counts().decisions, before.decisions + 1);
  await stop();
  const db = new DatabaseSync(database);
  try {
    const store = new c.Store({ db });
    assert.equal(store.revokeCredential(first.next.credentialId, owner, actor), true);
  } finally {
    db.close();
  }
  await boot();
  const held = await mode();
  assert.equal(held.pilot_status, "approval_recovery_required");
  assert.equal(held.entry_mode, "legacy");
  assert.equal((await device("register")).device_state, "recovery_required");
  assert.equal((await device("backup")).owner_url, undefined);
  const secondEntry = await device("recover");
  assert.equal(secondEntry.recovery_history,"latest_receipt_returned");
  assert.equal(secondEntry.last_recovery_at,restored.last_recovery_at);
  assert.equal(secondEntry.recovery_started,false);
  const second = await stage();
  second.write();
  const done = await second.attempt();
  assert.equal(done.status, 201, "all revoked recovery");
  assert.deepEqual(await done.json(), { status: "recovered", credential_count: 1, retired: 0 });
  const secondAt=(await device()).last_recovery_at;
  const replacement = await receiptFor(second.reference);
  assert.deepEqual(replacement,{status:"completed",retired:0,credential_state:"registered",completed_at:secondAt});
  assert.deepEqual(await receiptFor(first.reference),{...exact,credential_state:"revoked"});
  assert.ok(Date.parse(secondAt)>Date.parse(restored.last_recovery_at));
  const after = counts();
  assert.deepEqual(after, {
    active: 1,
    history: before.history + 2,
    decisions: before.decisions + 1,
    recoveries: 2,
  });
  await check();
  await rollback();
  assert.deepEqual(counts(), after);
  await check();
  await boot();
  assert.equal((await mode()).pilot_status, "desktop_read_required");
  await checkRead();
  await boot();
  assert.equal((await mode()).entry_mode, "conversation");
  assert.deepEqual(counts(), after);
  assert.deepEqual(await read(), receipt);
  assert.deepEqual(await receiptFor(first.reference),{...exact,credential_state:"revoked"});
  assert.deepEqual(await receiptFor(second.reference),replacement);
  assert.equal((await receiptFor(c.backupReceipt,"backup")).credential_state,"revoked");
  assert.deepEqual(await device(),{status:"verified",device_state:"registered",credential_count:1,last_recovery_at:secondAt});
  await check();
  console.log(
    "PASS independent device recovery, old roster retained, stale page expired, pending business preserved, legacy hold and recheck after rollback",
  );
  return {
    replacement_of_lost: 2,
    ...(c.deliver?{signed_recovery:true,withdrawal_before_delivery:true,withdrawal_after_delivery:true,
      withdrawn_after_restart:true,completed_grant_not_reused:true}:{}),
    lost_response_recovered_after_restart:true,
    unknown_reference_held:true,
    historical_receipt_distinguishes_revocation:true,
    backup_receipt_after_rollback:true,
    lookup_without_resubmission:true,
    recovery_without_active: true,
    active_after: 1,
    history_retained: true,
    interrupted_held: true,
    other_session_held: true,
    other_store_held: true,
    wrong_grant_held: true,
    explicit_confirmation: true,
    old_page_expired: true,
    pending_retained: true,
    separate_decision: true,
    all_revoked_held_pilot: true,
    rollback_preserved: true,
    desktop_rechecked: true,
    receipt_after_upgrade: true,
  };
}
