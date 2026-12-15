// Rehearse local upgrade reconciliation with two pinned historical releases.
// Only the fixture platform receipt is simulated. No platform API is called.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installHistoricalCloud } from "./fixtures/installed-cloud.mjs";
import { DatabaseSync } from "node:sqlite";
import { copyStoppedStore } from "./fixtures/stopped-store-copy.mjs";
import { seedWeixinHistory } from "./fixtures/weixin-continuity.mjs";
import { prepareLegacyShop } from "./fixtures/legacy-shop.mjs";
import { deploymentPlan } from "../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

const args = process.argv.slice(2);
const external = args[0] === "--external-products";
if (external) args.shift();
assert.equal(args.length, 2, "Expected two pinned historical npm archives in upgrade order");
const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/upgrade-in-place.mjs");
const scratch = mkdtempSync(join(root, ".kiwi-upgrade-rehearsal-"));
const programs = mkdtempSync(join(tmpdir(), "kiwi-observation-"));
const workspace = join(scratch, "workspace"), live = join(workspace, "publish");
const data = join(scratch, "state");
const productFile = external ? join(scratch, "active-goods.json") : join(data, "products.json");
const oldTable = join(scratch, "before-goods.json"), newTable = join(scratch, "after-goods.json");
const owner = "merchant-trial", actor = "merchant-agent:" + owner;
const appId = "wbapp_upgrade_fixture", origin = "https://upgrade-fixture.app.workbuddy.host";
const catalog = "https://catalog.example";
const password = randomBytes(32).toString("hex");
const target = ["--workspace", workspace, "--app-id", appId, "--origin", origin];
const load = (dir, name) => import(pathToFileURL(join(dir, "app", name + ".js")).href);
const json = file => JSON.parse(readFileSync(file, "utf8"));
function run(action, options = [], ok = true) {
  const r = spawnSync(process.execPath, [cli, action, ...target, ...options], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch }, timeout: 60000,
  });
  const reply = JSON.parse((r.stdout + "\n" + r.stderr).split("\n").find(line => line.startsWith("{")));
  assert.equal(r.status, ok ? 0 : 1, action + " " + (reply.code ?? reply.status));
  return reply;
}
function install(name, file) {
  const base = join(programs, name), artifact = join(base, "runtime");
  mkdirSync(artifact, { recursive: true, mode: 0o700 });
  const report = installHistoricalCloud({ archive: resolve(file), root: base, artifact });
  return { artifact, staged: join(base, "package"), ...report };
}
const localFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  assert.equal(new URL(String(url)).hostname, "127.0.0.1");
  return localFetch(url, { ...init, redirect: "manual" });
};
async function seedHistory(artifact) {
  const { AlipayCollectionStore } = await load(artifact, "merchant-core/collection/alipay-store");
  const { openMerchantOperationsFacade } = await load(artifact, "merchant-core/ops/facade");
  const { WriteApprovalCandidateStore } = await load(artifact, "agent/merchant/action-candidate");
  const db = new DatabaseSync(join(data, "state.sqlite"));
  const now = () => new Date().toISOString();
  try {
    // Synthetic records only. No external payment or device request.
    new AlipayCollectionStore(db, owner).replace(null, {
      enabled: true, recipient: "fixture", account: "fixture@example.invalid",
    }, actor, now());
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey
      .export({ type: "spki", format: "pem" });
    db.prepare("INSERT INTO workbench_webauthn_credentials VALUES(?,?,?,?,?,?,0,?,NULL)")
      .run("fixture-credential", owner, actor, pem, new URL(origin).hostname, origin, now());
    const ops = openMerchantOperationsFacade({ db, merchantId: owner, now });
    ops.recordManualOrder({
      source_namespace: "offline", source_account_id: "fixture-account", external_order_id: "local-order",
      reported_by: actor, observed_at: now(), currency: "CNY", total_minor: 2550,
      lines: [{ line_id: "first", sku: "SKU-1", quantity: 2, amount_minor: 2550 }],
    });
    const approvals = new WriteApprovalCandidateStore({ db, principalId: actor, now });
    const draft = approvals.create({ tool: "draft_product_change", risk: "write_catalog",
      arguments: { sku: "SKU-1", changes: { title: "测试变更" } }, preconditions: { sku: "SKU-1" },
      expires_at: new Date(Date.now() + 3600000).toISOString() });
    approvals.reject(draft.candidate_id);
    // Synthetic completed decision for history comparison. No signing, device
    // operation or actual merchant action is performed by this test.
    db.prepare(`INSERT INTO workbench_approval_decisions
      (merchant_id,candidate_id,approval_generation,decision,actor_id,confirmation_id,operation_id,action_digest,decided_at)
      VALUES (?,?,1,'reject',?,'fixture-confirmation','fixture-operation','fixture-digest',?)`)
      .run(owner, draft.candidate_id, actor, now());
    db.prepare(`INSERT INTO workbench_approval_operations
      (operation_id,merchant_id,candidate_id,approval_generation,status,created_at,updated_at)
      VALUES ('fixture-operation',?,?,1,'succeeded',?,?)`).run(owner, draft.candidate_id, now(), now());
  } finally { db.close(); }
}

function editFixture(dir, sql) {
  const db = new DatabaseSync(join(dir, "state.sqlite"));
  try { db.exec(sql); } finally { db.close(); }
}

async function checkRuntime(artifact, initial) {
  const net = createServer();
  await new Promise(resolve => net.listen(0, "127.0.0.1", resolve));
  const port = net.address().port;
  await new Promise(resolve => net.close(resolve));
  const { bootstrapCloudRuntime } = await load(artifact, "cloud/bootstrap");
  const instance = await bootstrapCloudRuntime({
    env: { PORT: String(port), KIWI_CLOUD_BIND_HOST: "127.0.0.1", KIWI_CLOUD_PUBLIC_ORIGIN: origin,
      KIWI_CLOUD_DATA_DIR: data, KIWI_CLOUD_PROFILE: join(artifact, "pilot/merchant.yaml"),
      KIWI_CLOUD_PRODUCTS_FILE: productFile, KIWI_CLOUD_A2A_AUTH: "signature", KIWI_CATALOG_URL: catalog,
      KIWI_TEST_COMMERCE_TOKEN: "fixture" },
    artifactRoot: artifact, catalogFetchImpl: async () => new Response(null, { status: 503 }), log: () => {},
  });
  try {
    const base = "http://127.0.0.1:" + port;
    assert.equal((await fetch(base + "/livez")).status, 200);
    const ready = await fetch(base + "/readyz");
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).ready, true);
    const login = await fetch(base + "/admin/login", { method: "POST", body: new URLSearchParams({ password }) });
    assert.equal(login.status, 303);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(base + "/merchant/api/session", { headers: { cookie } })).status, 200);
    const { createFileProductSource } = await load(artifact, "cloud/product-source");
    const source = createFileProductSource({ file: productFile, merchantId: owner });
    assert.deepEqual(source.list(), initial.products);
  } finally { await instance.close(); }
}
try {
  for (const dir of [live, data]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prior = install("before", args[0]), next = install("after", args[1]);
  console.log("PASS pinned historical packages installed offline", prior.version, next.version);
  const config = JSON.stringify({
    public_origin: origin, data_dir: "/workspace/.kiwi-runtime",
    ...(external ? { products_file: "/workspace/catalog/active-goods.json" } : {}),
  });
  const profile = join(live, "pilot/merchant.yaml");
  mkdirSync(join(live, "pilot"));
  const initial = prepareLegacyShop({ profile, productFile, owner, actor, merchant: "mkt_fixture", catalog });
  (await load(prior.artifact, "auth/merchant-sessions")).writeAdminCredentials(data, { principalId: actor, merchantId: owner, password });
  deploymentPlan(prior.staged, live, prior.version, prior.program_digest).copyTo(live);
  writeFileSync(join(live, "cloud.config.json"), config);
  writeFileSync(join(workspace, "." + appId + ".genie"), "appId: " + appId + "\nlocalDir: publish\n");
  for (const dir of [prior.artifact, next.artifact]) {
    mkdirSync(join(dir, "pilot"));
    writeFileSync(join(dir, "pilot/merchant.yaml"), readFileSync(profile), { mode: 0o600 });
    writeFileSync(join(dir, "cloud.config.json"), config);
  }
  await checkRuntime(prior.artifact, initial);
  await seedHistory(prior.artifact);
  // Write with the actual historical runtime. An unchanged product catalog
  // cannot show whether a buyer can still retrieve a previous answer.
  const clock = () => "2026-12-15T00:00:00.000Z";
  const buyerCases = async artifact => {
    const { BuyerFollowups } = await load(artifact, "merchant-core/support/buyer-followups");
    return new BuyerFollowups(join(data, "a2a"), owner, clock);
  };
  const oldCases = await buyerCases(prior.artifact);
  const question = { buyer:"buyer-fixture", negotiation:"dialog-fixture", message:"message-fixture",
    index:0, sku:"SKU-1", topic:"stock", wireDigest:"fixture-digest" };
  const {case_ref: caseRef} = oldCases.create(question);
  oldCases.changeOwner(actor, caseRef, 1, {kind:"claim"});
  oldCases.changeOwner(actor, caseRef, 2, {kind:"answer", answer:"fixture-answer"});
  const readAnswer = cases => cases.readBuyer(question.buyer, question.negotiation, caseRef);
  const originalAnswer = readAnswer(oldCases);
  assert.equal(originalAnswer.status, "answered");
  assert.equal(originalAnswer.answer, "fixture-answer");
  const before = join(scratch, "before"), after = join(scratch, "after");
  // The stale default file is identical on both sides. It cannot prove what
  // the running store read from its actual, independently mounted table.
  if (external) {
    writeFileSync(oldTable, readFileSync(productFile), { mode: 0o600, flag: "wx" });
    writeFileSync(join(data, "products.json"), JSON.stringify({runtime_owner_id: owner, products: []}),
      { mode: 0o600, flag: "wx" });
  }
  copyStoppedStore(data, before);
  // Keep channel data only in stopped copies. The running HTTP processes
  // never see a bot credential and cannot start a Weixin client.
  const wx = await seedWeixinHistory({ old: prior.artifact, dataDir: before, merchantId: owner, principal: actor, load });
  const retained = ["a2a-signing-key.json", "admin-credentials.json", "merchant-identity.json", "products.json"];
  const snapshots = retained.map(name => readFileSync(join(data, name)));
  const staged = ["--staged", next.staged];
  const prep = run("prepare", [...staged, "--from-version", prior.version,
    "--version", next.version, "--artifact-sha256", next.program_digest]);
  const op = ["--operation", prep.operation_id];
  assert.equal(run("claim-publish", [...op, ...staged]).status, "submission_reserved");
  const receipt = join(scratch, "observed.json");
  // Deliberately overstate readiness first. Version and booleans are insufficient.
  const observation = { operation_id: prep.operation_id, app_id: appId, origin, outcome: "published",
    receipt_ref: "fixture-observation", runtime_version: next.version, ready: true, data_verified: true };
  const lookup = [...op, "--observation", receipt];
  const compare = [...lookup, ...staged, "--installed", next.artifact];
  writeFileSync(receipt, JSON.stringify(observation));
  if (external) {
    assert.equal(run("reconcile", lookup, false).code, "STORE_PRODUCT_COPIES_REQUIRED");
    assert.equal(run("status").products_check, "required");
  } else assert.equal(run("reconcile", lookup).status, "validation_pending");
  const main = join(next.artifact, "app/cloud/main.js");
  const original = readFileSync(main);
  writeFileSync(main, Buffer.concat([original, Buffer.from("\n// different bytes, same version\n")]));
  assert.equal(json(join(next.artifact, "package.json")).version, next.version);
  assert.equal(json(join(next.artifact, "build-manifest.json")).artifact_sha256, next.program_digest);
  assert.equal(run("reconcile", compare, false).code, "DEPLOYMENT_FILES_CHANGED");
  assert.equal(run("status").status, "validation_pending");
  assert.equal(run("claim-publish", [...op, ...staged], false).code, "RECONCILE_BEFORE_PUBLISH");
  writeFileSync(main, original);
  console.log("PASS version alone held, same-version replacement refused before execution, no repeated submission");
  await checkRuntime(next.artifact, initial);
  const newCases = await buyerCases(next.artifact);
  assert.deepEqual(readAnswer(newCases), originalAnswer);
  assert.equal(newCases.create(question).case_ref, caseRef);
  assert.deepEqual(readAnswer(newCases), originalAnswer);
  console.log("PASS original buyer answer retrieved after upgrade, replay returned the same case");
  retained.forEach((name, i) => assert.ok(readFileSync(join(data, name)).equals(snapshots[i]), name));
  // Only after independent readiness and data checks, record a fresh observation.
  writeFileSync(receipt, JSON.stringify({ ...observation, ready: true, data_verified: true }));
  if (external) writeFileSync(newTable, readFileSync(productFile), { mode: 0o600, flag: "wx" });
  copyStoppedStore(data, after);
  copyStoppedStore(join(before, "weixin-workbench"), join(after, "weixin-workbench"));
  const conversationFile = relative(before, wx.database);
  const { WeixinOwnerConversation } = await load(next.artifact, "merchant/weixin-owner-conversation");
  const conversation = new WeixinOwnerConversation(join(after, conversationFile), wx.settings, () => wx.now);
  try {
    assert.equal(conversation.status(actor, wx.key).authorized, true);
    const draft = conversation.draft(actor, wx.draft.id);
    assert.ok(draft.version === wx.draft.version && draft.body === wx.draft.body);
  } finally { conversation.close(); }
  assert.ok(readFileSync(join(after, relative(before, wx.credentialsFile))).equals(wx.original));
  assert.equal(wx.loadSyncState(join(after, relative(before, wx.syncFile))).get_updates_buf, "before");
  console.log("PASS new version read original offline binding and draft, with no channel client");
  const statePair = dir => [...compare, "--before-store", before, "--after-store", dir];
  const history = (dir, table = newTable) => [...statePair(dir),
    ...(external ? ["--before-products", oldTable, "--after-products", table] : [])];
  const missing = external ? "STORE_PRODUCT_COPIES_REQUIRED" : "STORE_HISTORY_REQUIRED";
  if (external) assert.equal(run("reconcile", statePair(after), false).code, missing);
  for (const [name, sql] of [
    ["answer", "UPDATE buyer_followup_case SET answer='substitute'"],
    ["case-event", "DELETE FROM buyer_followup_event WHERE version=2"],
  ]) {
    const other = join(scratch, name);
    copyStoppedStore(after, other);
    const db = new DatabaseSync(join(other, "a2a", "buyer-followups.sqlite"));
    try { assert.equal(db.prepare(sql).run().changes, 1); } finally { db.close(); }
    assert.equal(run("reconcile", history(other), false).code, "STORE_DIALOGS_CHANGED");
    assert.equal(run("status").history_check, "required");
    assert.equal(run("reconcile", compare, false).code, missing);
  }
  console.log("PASS substituted buyer answer and missing follow-up event held on original receipt");
  for (const [name, change, expected] of [
    ["device", "UPDATE workbench_webauthn_credentials SET revoked_at='2026-12-14'", "STORE_DEVICES_CHANGED"],
    ["collection", "UPDATE alipay_collection_config SET account='other@example.invalid'", "STORE_COLLECTION_CHANGED"],
    ["audit", "UPDATE alipay_collection_audit SET enabled=0", "STORE_COLLECTION_CHANGED"],
    ["amount", "UPDATE order_lines_v2 SET amount_minor=amount_minor+1", "STORE_ORDERS_CHANGED"],
    ["decision", "UPDATE workbench_approval_decisions SET decision='approve'", "STORE_APPROVALS_CHANGED"],
    ["lost", "DELETE FROM order_records_v2", "STORE_ORDERS_CHANGED"],
  ]) {
    const other = join(scratch, name);
    copyStoppedStore(after, other);
    editFixture(other, change);
    assert.equal(run("reconcile", history(other), false).code, expected);
    assert.equal(run("status").status, "validation_pending");
  }
  for (const [name, sql] of [
    ["binding", "UPDATE owner_binding SET epoch='changed'"],
    ["draft", "UPDATE owner_reply_draft SET body='different'"],
  ]) {
    const other = join(scratch, name);
    copyStoppedStore(after, other);
    const db = new DatabaseSync(join(other, conversationFile));
    try { db.exec(sql); } finally { db.close(); }
    assert.equal(run("reconcile", history(other), false).code, "STORE_WEIXIN_CHANGED");
  }
  console.log("PASS changed device, collection, audit, binding and draft all held");
  // An unexpected new operation cannot be dismissed as a clean, stopped upgrade.
  const extra = join(scratch, "extra-publication");
  copyStoppedStore(after, extra);
  mkdirSync(join(extra, "listing-operations"), { mode: 0o700, recursive: true });
  writeFileSync(join(extra, "listing-operations", "b".repeat(64) + ".json"), '{"sent":true}', {
    mode: 0o600, flag: "wx",
  });
  assert.equal(run("reconcile", history(extra), false).code, "STORE_PUBLICATIONS_CHANGED");
  assert.equal(run("status").history_check, "required");
  assert.equal(run("claim-publish", [...op, ...staged], false).code, "RECONCILE_BEFORE_PUBLISH");
  const changed = join(scratch, "changed-products");
  copyStoppedStore(after, changed);
  const changedTable = external ? join(scratch, "changed-goods.json") : join(changed, "products.json");
  const prices = json(external ? newTable : changedTable);
  prices.products[0].price += 1;
  writeFileSync(changedTable, JSON.stringify(prices), {mode:0o600});
  assert.equal(run("reconcile", history(changed, changedTable), false).code, "STORE_PRODUCTS_CHANGED");
  assert.equal(run("reconcile", compare, false).code, missing);
  assert.equal(run("status").history_check, "required");
  editFixture(after, "VACUUM");
  const verified = run("reconcile", history(after));
  assert.equal(verified.history_check, "matched");
  assert.equal(verified.status, "observed_complete");
  assert.equal(verified.program_check, "installed_copy");
  const status = run("status");
  assert.equal(status.status, "observed_complete");
  assert.equal(status.history_check, "matched");
  assert.equal(status.history_scope, external
    ? "business_devices_channels_publications_dialogs_product_copies_v4"
    : "business_devices_channels_publications_dialogs_v3");
  assert.equal(status.program_check, "installed_copy");
  console.log(JSON.stringify({ result: "PASS", from: prior.version, to: next.version, simulated_platform: true,
    external_products_checked: external, version_only_held: true, same_version_change_held: true, repeated_submission_held: true,
    program_check: verified.program_check, runtime_ready: true, retained_login: true,
    retained_identity: true, retained_signer: true, products: initial.products.length,
    buyer_answer_retained: true, buyer_replay_same_case: true, buyer_answer_change_held: true,
    buyer_event_removal_held: true, history_scope: status.history_scope, publication_change_held: true, device_change_held: true, collection_change_held: true,
    collection_audit_change_held: true, binding_change_held: true, draft_change_held: true,
    offline_draft_read_back: true, channel_client_started: false, real_payment: false,
    history_check: verified.history_check, order_amount_change_held: true, order_removal_held: true,
    approval_change_held: true, price_change_held: true, sqlite_repack_matched: true, omitted_check_held: true, evidence_read_back: true }));
} finally {
  globalThis.fetch = localFetch;
  for (const dir of [scratch, programs]) rmSync(dir, { recursive: true, force: true });
}
