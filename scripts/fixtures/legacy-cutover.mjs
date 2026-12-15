// Operates only on a synthetic historical shop created by upgraded-workbook.
// Never admit a user directory, credential, live URL or approval as CLI input.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { randomBytes, createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { inventory, aggregate } from "../lib/npm-shipping.mjs";
import { checkStoppedStoreCopy } from "../lib/stopped-store-check.mjs";
import { copyStoppedStore } from "./stopped-store-copy.mjs";
import { testDevices } from "./test-devices.mjs";

// Only compare stopped synthetic copies. Damage a third disposable copy,
// never the source, the backup or the copy used to exercise recovery.
function verifyPublicationHistory(root, backup, restored) {
  const script = fileURLToPath(new URL(
    "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/check_store_history.py",
    import.meta.url,
  ));
  const compare = (before, after) => {
    const result = spawnSync("python3", ["-I", "-B", script, before, after, restored.profile], {
      env: {PATH: process.env.PATH}, encoding: "utf8", timeout: 30000, maxBuffer: 4096,
    });
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, report.status === "matched" ? 0 : 1);
    return report;
  };
  let before = join(backup, "state"), after = restored.state;
  let matched = compare(before, after);
  const unsettled = matched.reason === "database_not_settled";
  if (unsettled) {
    assert.equal(matched.status, "hold");
    console.log("PASS comparison held the unsettled SQLite snapshots");
    // Read-only rollback checks can leave WAL sidecars behind. Let SQLite
    // settle two additional disposable copies. Never modify or remove the
    // logs of the original, the backup or the store we are about to restore.
    const settle = (source, name) => {
      const dir = join(root, name);
      copyStoppedStore(source, dir);
      const db = new DatabaseSync(join(dir, "state.sqlite"));
      try {
        const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        assert.equal(checkpoint.busy, 0);
        assert.equal(checkpoint.log, checkpoint.checkpointed);
        assert.equal(db.prepare("PRAGMA quick_check(1)").get().quick_check, "ok");
      } finally {
        db.close();
      }
      return dir;
    };
    before = settle(before, "comparison-before");
    after = settle(after, "comparison-after");
    matched = compare(before, after);
  }
  if (matched.status !== "matched") console.error("History comparison held:", matched.reason);
  assert.deepEqual(matched, {status: "matched", scope: "business_devices_channels_publications_dialogs_v3"});
  const changed = join(root, "missing-receipt");
  copyStoppedStore(after, changed);
  const indices = join(changed, "excel-publications", "receipts");
  const receipt = readdirSync(indices).find(name => /^[a-f0-9]{64}\.json$/.test(name));
  assert.ok(receipt);
  renameSync(join(indices, receipt), join(root, "withheld-receipt"));
  assert.deepEqual(compare(before, changed), {status: "hold", reason: "publications_changed"});
  console.log("PASS matched original publication history and held the copy missing an Excel receipt");
  const missing = join(root, "missing-buyer-history");
  copyStoppedStore(after, missing);
  const ledger = join(missing, "a2a", "ledger");
  const conversation = readdirSync(ledger).find(name => name.endsWith(".jsonl"));
  assert.ok(conversation, "expected a signed buyer conversation in the stopped store");
  renameSync(join(ledger, conversation), join(root, "withheld-conversation"));
  assert.deepEqual(compare(before, missing), {status: "hold", reason: "dialogs_changed"});
  console.log("PASS held the copy missing an original buyer conversation");
  return unsettled;
}

export async function legacyCutover(c) {
  const {
    state,
    root,
    origin,
    owner,
    actor,
    deviceFile,
    id,
    approval,
    pending,
    old,
    baseline,
    status,
    ownerAccount,
    args,
    env,
    request,
    login,
    boot,
    stop,
    counts,
    table,
    oldListings,
    before,
    verifyBuyer,
    verifyOriginalEndpoint,
  } = c;
  assert.equal(origin, "https://kiwi-fixture.app.workbuddy.host");
  assert.ok(basename(root).startsWith(".journey-") && dirname(state) === root);
  assert.equal(owner, "merchant-trial");
  const expectedCounts = { device: 1, binding: 1, card: 1, listing: 3 };
  const desktopDir = join(root, "second-desktop");
  const products = table().products;
  assert.equal(products.length, 3);
  const read = (sql, ...params) => {
    const db = new DatabaseSync(join(state, "state.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  };
  // Use the same rollback readers the installed candidate shipped.
  const { checkBuyerDialogs } = await c.fromCandidate("dialog-review");
  const { checkApprovalRollback } = await c.fromCandidate("managed-upgrade/approval-check");
  const { deviceRollbackStatus } = await c.fromCandidate("device-continuity");
  const { checkPublicationRollback } = await c.fromCandidate("publication-review");
  const pin = () => deviceRollbackStatus(state, { directory: old, version: baseline.version });
  const assertReady = () => {
    assert.equal(checkBuyerDialogs(state), "clear");
    assert.equal(checkApprovalRollback(state), "clear");
    assert.equal(checkPublicationRollback(state), "clear");
    assert.equal(pin(), "not_required");
  };
  const desktop = async (command, input, expectedExit = 0) => {
    const child = spawn(process.execPath, [...args, ...command], {
      timeout: 45000,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...env, KIWI_WORKBUDDY_ADAPTER_DIR: desktopDir },
    });
    const done = once(child, "close");
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stdin.end(input ? JSON.stringify(input) : "");
    const [exit] = await done;
    const response = JSON.parse(out);
    if (exit !== expectedExit) console.error("DESKTOP HOLD", command[0], response.status, response.code);
    assert.equal(exit, expectedExit);
    return response;
  };
  const mode = () => desktop(["store"]);
  const checkStore = async (entry, reason) => {
    const observed = await mode();
    console.log("ENTRY", observed.entry_mode, observed.pilot_status, observed.local_products);
    assert.equal(observed.entry_mode, entry);
    assert.equal(observed.pilot_status, reason);
    assert.equal(observed.local_products, 3);
    assert.equal(observed.card_verified, true);
    assert.equal(observed.excel_authorized, true);
    assert.deepEqual(counts(), expectedCounts);
  };
  const activity = (action) => desktop(["approval"], { candidate_id: id, action });
  let visibilityChecks = 0;
  const batch = async () => {
    const start = Date.now();
    const receipt = await desktop(["excel-receipt", "--last", "--visibility"]);
    // Visibility is a new observation of the original operation, not part
    // of its immutable identity. Require a fresh matched pair of timestamps.
    const { visibility_checked_at, buyer_search, ...original } = receipt;
    const { checked_at, ...search } = buyer_search;
    const observed = Date.parse(visibility_checked_at);
    assert.ok(observed >= start && observed <= Date.now());
    assert.equal(checked_at, visibility_checked_at);
    assert.equal(search.state, "found");
    assert.equal(search.row, 8);
    assert.equal(original.visibility_counts.found, 1);
    assert.match(original.operation, /^[a-f0-9]{64}$/);
    visibilityChecks++;
    return { ...original, buyer_search: search };
  };
  const priorBatch = await batch();
  assert.deepEqual(priorBatch.rows, [
    { row: 8, status: "succeeded", action: "added", visibility: "found" },
  ]);
  assert.equal(priorBatch.historical, true);
  const priorBinding = readFileSync(join(desktopDir, "binding.json"));
  await stop();
  assert.equal(checkApprovalRollback(state), "unsigned");
  assert.equal(checkPublicationRollback(state), "clear");
  assert.equal(pin(), "not_required");
  await boot(false, true);
  await checkStore("legacy", "pending_approval");
  assert.deepEqual(pending(id), approval);
  console.log("PASS pending original decision kept legacy entry and blocked program rollback");

  const cookie = await login();
  const post = async (path, body, code) => {
    const session = await request("/merchant/api/session", { headers: { cookie } });
    assert.equal(session.status, 200);
    const response = await request("/merchant/api/v1/" + path, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "content-type": "application/json",
        "x-csrf-token": (await session.json()).csrf_token,
        ...(code ? { "x-registration-authorization": code } : {}),
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) console.error("POST HOLD", path.split("/")[0], response.status);
    return response;
  };
  // Legacy file-mode fixture only. The independent signed-device path
  // cannot roll back to any of these three historical releases.
  const code = randomBytes(32).toString("base64url");
  writeFileSync(
    deviceFile,
    JSON.stringify({
      purpose: "kiwi.first-owner-device.v1",
      origin,
      merchant_id: owner,
      actor_id: actor,
      binding_ref: status.card.binding_ref,
      code_sha256: createHash("sha256").update(code).digest("hex"),
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 240000).toISOString(),
    }),
    { flag: "wx", mode: 0o600 },
  );
  const { testCredential, signChallenge } = testDevices(origin);
  const begin = await post("webauthn/registrations/options", {}, code);
  assert.equal(begin.status, 201);
  const { registration_id, options } = await begin.json();
  const key = testCredential(options);
  const finish = await post(
    "webauthn/registrations/" + registration_id + "/verify",
    key.build(),
    code,
  );
  assert.equal(finish.status, 201);
  assert.equal((await finish.json()).credential_id, key.credentialId);
  const review = await activity("review_broadcast_publish_rejection");
  assert.equal(review.status, "awaiting_owner");
  assert.equal(new URL(review.owner_url).origin, origin);
  const confirm = await post("confirmations", {
    candidate_id: id,
    decision: "reject",
    owner_review: new URL(review.owner_url).searchParams.get("revision"),
  });
  assert.equal(confirm.status, 201);
  const descriptor = await (
    await request("/merchant/api/v1/confirmations/by-ref/" + (await confirm.json()).request_ref, {
      headers: { cookie },
    })
  ).json();
  assert.equal(descriptor.candidate_id, id);
  assert.equal(descriptor.decision, "reject");
  const challenge = await post(
    "confirmations/" + descriptor.confirmation_id + "/assertion-options",
    {},
  );
  assert.equal(challenge.status, 200);
  const proof = await challenge.json();
  assert.ok(proof.allow_credentials.some((k) => k.id === key.credentialId));
  const signed = await post("approvals/" + id + "/decisions", {
    decision: "reject",
    confirmation_id: descriptor.confirmation_id,
    expected_version: descriptor.expected_version,
    assertion: signChallenge(proof, key.device, key.credentialId),
  });
  assert.equal(signed.status, 202);
  const end = Date.now() + 30000;
  let decided;
  do {
    decided = await activity("status");
    if (decided.candidate_status === "rejected" && decided.operation_status === "succeeded") break;
    await delay(200);
  } while (Date.now() < end);
  assert.equal(decided.candidate_status, "rejected");
  assert.equal(decided.operation_status, "succeeded");
  const decisions = () =>
    read("SELECT * FROM workbench_approval_decisions WHERE candidate_id=?", id);
  const originalDecision = decisions();
  assert.equal(originalDecision.length, 1);
  assert.equal(originalDecision[0].decision, "reject");
  const credentials = () =>
    read("SELECT credential_id,sign_count,revoked_at FROM workbench_webauthn_credentials");
  const originalCredentials = credentials();
  assert.equal(originalCredentials.length, 1);
  console.log("PASS isolated owner signed one rejection for the original pending notice");
  await stop();
  assertReady();
  await boot(false, true);
  await checkStore("legacy", "desktop_read_required");
  const verified = await desktop(["verify-migration"]);
  assert.equal(verified.status, "verified");
  assert.equal(verified.products_checked, 3);
  assert.equal(verified.public_card_checked, true);
  // A buyer response can become uncertain after an otherwise successful
  // desktop walk. Both the pending walk and a fresh walk must be held.
  await stop();
  const { ReceptionReplyOutbox } = await c.fromCandidate("../a2a/reception/reply-outbox");
  const file = join(state, "a2a", "reception-reply-outbox.json");
  const replies = new ReceptionReplyOutbox({ file, now: () => new Date().toISOString() });
  const responseId = "isolated-unknown-reply";
  replies.record({ merchantId:owner, identity:"synthetic-buyer", contextId:"test-conversation",
    response_id:responseId, reply_seq:1, text_digest:"test-only", dispatch_class:"automatic", status:"unknown" });
  const heldReply = readFileSync(file);
  const offline = (expected, exit) => {
    const script = fileURLToPath(new URL("../check-approval-rollback.mjs", import.meta.url));
    const report = spawnSync(process.execPath,[script, "--data-dir", state, "--include-publications"], {
      env:{PATH:process.env.PATH}, encoding:"utf8", timeout:10000,
    });
    assert.equal(report.status,exit);
    const body = JSON.parse(report.stdout);
    assert.equal(body.dialogs,expected);
    assert.equal(body.status,exit===0?"clear":"hold");
    assert.doesNotMatch(report.stdout,/synthetic-buyer|test-conversation|isolated-unknown-reply/);
  };
  assert.equal(checkBuyerDialogs(state), "pending");
  offline("pending",1);
  await boot(false, true);
  await checkStore("legacy", "pending_reconciliation");
  assert.deepEqual(await desktop(["verify-migration"], undefined, 2), {
    status:"blocked", code:"CUTOVER_HELD",entry_mode:"legacy",reason:"pending_reconciliation",
  });
  await stop();
  assert.ok(readFileSync(file).equals(heldReply));
  // Only this synthetic fixture supplies the delivery outcome. The real
  // preflight has no authority to change the original reply.
  assert.equal(replies.markStatus(responseId,"suppressed_unsent"),true);
  assertReady();
  offline("clear",0);
  await boot(false, true);
  await checkStore("legacy", "desktop_read_required");
  assert.equal((await desktop(["verify-migration"])).status,"verified");
  console.log("PASS unresolved buyer reply blocked startup, live desktop and rollback until a fresh check");
  await boot(false, true);
  await checkStore("conversation", "enabled");
  const shell = async (conversation) => {
    const page = await request("/merchant/", { headers: { cookie: await login() } });
    assert.equal(page.status, 200);
    const html = await page.text();
    if (conversation) {
      assert.match(html, /WorkBuddy/);
      assert.doesNotMatch(html, /<script|<form|工作台/);
    } else assert.match(html, /工作台|商家管理/);
  };
  await shell(true);
  const checkRows = () => {
    assert.deepEqual(table().products, products);
    assert.deepEqual(decisions(), originalDecision);
    assert.deepEqual(credentials(), originalCredentials);
    assert.deepEqual(counts(), expectedCounts);
    assert.ok(readFileSync(join(desktopDir, "binding.json")).equals(priorBinding));
  };
  const checkDesktop = async () => {
    checkRows();
    assert.deepEqual(await activity("status"), decided);
    assert.deepEqual(await batch(), priorBatch);
    assert.equal((await desktop(["review-publications"])).status, "clear");
  };
  await checkDesktop();
  console.log(
    "PASS three-product pilot verified original published card, desktop and mixed receipts",
  );
  await boot();
  await checkStore("legacy", "off");
  await shell(false);
  await checkDesktop();
  console.log("PASS legacy entry restored on current program without reverting store data");
  await stop();
  assertReady();
  let cold;
  {
    // Preserve the stopped originals. Restore a second copy of the snapshot,
    // not the snapshot itself, and never run both stores at the same time.
    const backup = join(root, "cold-backup"),
      restore = join(root, "restored");
    mkdirSync(backup, { mode: 0o700 });
    const { files, digest: originalHash } = copyStoppedStore(state, join(backup, "state"));
    cpSync(c.profile, join(backup, "merchant.yaml"), { force: false, errorOnExist: true });
    const { digest: backupHash } = copyStoppedStore(backup, restore);
    const restored = {
      state: join(restore, "state"),
      profile: join(restore, "merchant.yaml"),
      productsFile: join(restore, "state", "products.json"),
    };
    for (const candidate of [backup, restore]) {
      assert.deepEqual(checkStoppedStoreCopy(state, join(candidate, "state"), {
        profile: c.profile,
        copyProfile: join(candidate, "merchant.yaml"),
        productsFile: c.productFile,
        copyProductsFile: join(candidate, "state", "products.json"),
      }), {
        status: "matched",
        files,
        private_copy: true,
        profile_matched: true,
        products_matched: true,
      });
    }
    console.log("PASS both stopped copies and their profiles matched before starting the restored store");
    const unsettled = verifyPublicationHistory(root, backup, restored);
    assert.equal(checkApprovalRollback(restored.state), "clear");
    assert.equal(checkPublicationRollback(restored.state), "clear");
    assert.ok(readFileSync(restored.profile).equals(readFileSync(c.profile)));
    await boot(false, false, restored);
    await checkStore("legacy", "off");
    assert.deepEqual(await activity("status"), decided);
    assert.deepEqual(await batch(), priorBatch);
    assert.equal((await desktop(["review-publications"])).status, "clear");
    assert.deepEqual(
      JSON.parse(readFileSync(restored.productsFile, "utf8")).products,
      products,
    );
    await verifyBuyer(products[2].sku, false, 1840);
    await stop();
    // Exercise the supported external product source on independent copies.
    // Never move a file in the original store or its backup.
    const outside = join(root, "external-layout");
    const second = join(root, "external-restore");
    copyStoppedStore(backup, outside);
    renameSync(join(outside, "state", "products.json"), join(outside, "goods.json"));
    const { digest: outsideHash } = copyStoppedStore(outside, second);
    const external = {
      state: join(second, "state"),
      profile: join(second, "merchant.yaml"),
      productsFile: join(second, "goods.json"),
    };
    const checked = checkStoppedStoreCopy(join(outside, "state"), external.state, {
      profile: join(outside, "merchant.yaml"),
      copyProfile: external.profile,
      productsFile: join(outside, "goods.json"),
      copyProductsFile: external.productsFile,
    });
    assert.deepEqual(checked, {
      status: "matched", files: files - 1, private_copy: true, profile_matched: true, products_matched: true,
    });
    await boot(false, false, external);
    await checkStore("legacy", "off");
    assert.deepEqual(await batch(), priorBatch);
    assert.deepEqual(await activity("status"), decided);
    assert.deepEqual(JSON.parse(readFileSync(external.productsFile, "utf8")).products, products);
    await verifyBuyer(products[2].sku, false, 1840);
    await stop();
    assert.equal(aggregate(inventory(outside)), outsideHash);
    console.log("PASS isolated external product source restored with original receipts and buyer lookup");
    assert.equal(aggregate(inventory(backup)), backupHash);
    assert.equal(aggregate(inventory(state)), originalHash);
    assertReady();
    cold = {
      snapshot_files: files,
      copies_checked: 2,
      profiles_checked: 2,
      products_checked: 2,
      external_products_restore_verified: true,
      unsettled_copies_held: unsettled,
      publication_history_matched: true,
      missing_excel_receipt_held: true,
      missing_buyer_conversation_held: true,
      private_permissions: true,
      restored: true,
      snapshot_unchanged: true,
      original_unchanged: true,
      buyer_verified: true,
      original_desktop_verified: true,
    };
    console.log(
      "PASS separate cold restore on the same endpoint retained the desktop and left the stopped source intact",
    );
  }
  await boot(true);
  await shell(false);
  checkRows();
  assert.deepEqual((await ownerAccount.lookup()).card, status.card);
  assert.deepEqual(await oldListings(), before);
  await verifyBuyer(products[2].sku, false, 1840);
  checkRows();
  console.log("PASS historical program served the new product and retained the signed decision");
  await stop();
  assertReady();
  await boot();
  await checkStore("legacy", "off");
  await checkDesktop();
  await verifyOriginalEndpoint(3);
  assert.deepEqual((await ownerAccount.lookup()).card, status.card);
  assert.deepEqual(await oldListings(), before);
  checkRows();
  console.log("PASS original desktop read the same approval and Excel receipt after re-upgrade");
  return {
    cold,
    visibility_checks: visibilityChecks,
    held_pending: true,
    owner_signed_rejection: true,
    decision_count: originalDecision.length,
    original_credential_retained: true,
    products_checked: verified.products_checked,
    public_card_checked: true,
    conversation_enabled: true,
    buyer_reply_held: true,
    offline_dialog_hold: true,
    original_reply_preserved: true,
    desktop_recheck_required: true,
    entry_rollback: true,
    program_rollback: baseline.version,
    device_authority: "not_required",
    historical_buyer_verified: true,
    original_receipts_recovered: true,
    reupgrade: true,
    repeated_publication_requests: 0,
  };
}
