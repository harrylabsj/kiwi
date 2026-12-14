// Operates only on a synthetic historical shop created by upgraded-workbook.
// Never admit a user directory, credential, live URL or approval as CLI input.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { checkApprovalRollback } from "../../dist/cloud/managed-upgrade/approval-check.js";
import { deviceRollbackStatus } from "../../dist/cloud/device-continuity.js";
import { checkPublicationRollback } from "../../dist/cloud/publication-review.js";
import { inventory, aggregate } from "../lib/npm-shipping.mjs";
import { checkStoppedStoreCopy } from "../lib/stopped-store-check.mjs";
import { copyStoppedStore } from "./stopped-store-copy.mjs";
import { testDevices } from "./test-devices.mjs";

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
  const pin = () => deviceRollbackStatus(state, { directory: old, version: baseline.version });
  const assertReady = () => {
    assert.equal(checkApprovalRollback(state), "clear");
    assert.equal(checkPublicationRollback(state), "clear");
    assert.equal(pin(), "not_required");
  };
  const desktop = async (command, input) => {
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
    if (exit !== 0) console.error("DESKTOP HOLD", command[0], response.status, response.code);
    assert.equal(exit, 0);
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
    const restored = { state: join(restore, "state"), profile: join(restore, "merchant.yaml") };
    for (const candidate of [join(backup, "state"), restored.state]) {
      assert.deepEqual(checkStoppedStoreCopy(state, candidate), {
        status: "matched",
        files,
        private_copy: true,
      });
    }
    console.log("PASS both stopped copies matched before starting the restored store");
    assert.equal(checkApprovalRollback(restored.state), "clear");
    assert.equal(checkPublicationRollback(restored.state), "clear");
    assert.ok(readFileSync(restored.profile).equals(readFileSync(c.profile)));
    await boot(false, false, restored);
    await checkStore("legacy", "off");
    assert.deepEqual(await activity("status"), decided);
    assert.deepEqual(await batch(), priorBatch);
    assert.equal((await desktop(["review-publications"])).status, "clear");
    assert.deepEqual(
      JSON.parse(readFileSync(join(restored.state, "products.json"), "utf8")).products,
      products,
    );
    await verifyBuyer(products[2].sku, false, 1840);
    await stop();
    assert.equal(aggregate(inventory(backup)), backupHash);
    assert.equal(aggregate(inventory(state)), originalHash);
    assertReady();
    cold = {
      snapshot_files: files,
      copies_checked: 2,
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
    entry_rollback: true,
    program_rollback: baseline.version,
    device_authority: "not_required",
    historical_buyer_verified: true,
    original_receipts_recovered: true,
    reupgrade: true,
    repeated_publication_requests: 0,
  };
}
