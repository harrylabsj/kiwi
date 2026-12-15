// Isolated historical merchant. Only the simulated owner consents. Catalog
// registration, binding, publication, OAuth, desktop and buyer search are real local code.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { prepareLegacyShop } from "./legacy-shop.mjs";
import { installHistoricalCloud, installPackedTrial } from "./installed-cloud.mjs";
import { verifyAuthorizedWorkbook } from "./authorized-workbook.mjs";

export async function verifyUpgradedWorkbook({
  archive,
  python,
  roundTrip = false,
  root,
  state,
  origin,
  catalog,
  port,
  base,
  args,
  env,
  local,
  ownerAccount,
  counts,
  transport,
  bridge,
  verifyOriginalEndpoint,
  verifyBuyer,
}) {
  const program = mkdtempSync(join(tmpdir(), "kiwi-legacy-workbook-"));
  const old = join(program, "historical");
  const profile = join(root, "merchant.yaml");
  const productFile = join(state, "products.json");
  const owner = "merchant-trial",
    actor = "merchant-agent:" + owner;
  const password = randomBytes(32).toString("hex");
  const load = (name) => import(pathToFileURL(join(old, "app", name + ".js")).href);
  const read = (path) => JSON.parse(readFileSync(path, "utf8"));
  const request = (path, options) => local(base + path, options);
  const table = () => read(productFile);
  // Provision the test owner independently of both the program and the merchant data.
  const deviceFile = join(realpathSync(program), "isolated-owner-registration.json");
  let instance, trial;
  let candidateStarts = 0;
  async function stop() {
    await instance?.close();
    instance = undefined;
  }
  async function boot(legacy = false, pilot = false, restored) {
    await stop();
    if (!legacy) trial.verify();
    if (restored) {
      assert.notEqual(realpathSync(restored.productsFile), realpathSync(productFile));
    }
    const artifactRoot = legacy ? old : trial.artifact;
    const { bootstrapCloudRuntime } = await import(pathToFileURL(join(artifactRoot, "app/cloud/bootstrap.js")).href);
    instance = await bootstrapCloudRuntime({
      artifactRoot,
      env: {
        PORT: String(port),
        KIWI_CLOUD_BIND_HOST: "127.0.0.1",
        KIWI_CLOUD_PUBLIC_ORIGIN: origin,
        KIWI_CLOUD_DATA_DIR: restored?.state ?? state,
        KIWI_CLOUD_PROFILE: restored?.profile ?? profile,
        KIWI_CLOUD_PRODUCTS_FILE: restored ? restored.productsFile : productFile,
        KIWI_CLOUD_A2A_AUTH: "signature",
        KIWI_CATALOG_URL: catalog,
        KIWI_TEST_COMMERCE_TOKEN: "fixture",
        ...(roundTrip && !legacy ? {KIWI_WORKBUDDY_FIRST_DEVICE_GRANT_FILE:deviceFile} : {}),
        ...(pilot ? {KIWI_WORKBUDDY_CHAT_PILOT_OWNER:owner} : {}),
        ...(legacy
          ? {}
          : { KIWI_WORKBUDDY_EXCEL_PUBLISH: "1", KIWI_WORKBUDDY_ACTIVITY_RECORD: "1" }),
      },
      log: () => {},
      catalogFetchImpl: transport,
    });
    if (!legacy) candidateStarts++;
  }
  async function login() {
    const response = await request("/admin/login", {
      method: "POST",
      body: new URLSearchParams({ password, next: "/merchant/" }),
    });
    assert.equal(response.status, 303);
    return response.headers.get("set-cookie").split(";")[0];
  }
  function pending(id) {
    const db = new DatabaseSync(join(state, "state.sqlite"), { readOnly: true });
    try {
      const item = db.prepare("SELECT * FROM action_candidates WHERE candidate_id=?").get(id);
      assert.equal(item.status, "pending_approval");
      return item;
    } finally {
      db.close();
    }
  }
  try {
    mkdirSync(old);
    mkdirSync(state, { mode: 0o700 });
    const baseline = installHistoricalCloud({ archive, root: program, artifact: old, workbookTrial: true });
    const { writeAdminCredentials } = await load("auth/merchant-sessions");
    writeAdminCredentials(state, { principalId: actor, merchantId: owner, password });
    const original = prepareLegacyShop({
      profile,
      productFile,
      owner,
      actor,
      merchant: ownerAccount.merchantId,
      catalog,
    });
    await boot(true);
    const cookie = await login();
    const session = await request("/merchant/api/session", { headers: { cookie } });
    assert.equal(session.status, 200);
    const draft = await request("/merchant/api/v1/broadcasts/drafts", {
      method: "POST",
      headers: {
        cookie,
        origin,
        "content-type": "application/json",
        "x-csrf-token": (await session.json()).csrf_token,
      },
      body: JSON.stringify({
        action: "publish",
        broadcast: {
          kind: "service_notice",
          title: "原店通知",
          body: "保留待审批记录",
          audience: "public",
        },
      }),
    });
    assert.equal(draft.status, 201);
    const id = (await draft.json()).candidate.candidate_id;
    const approval = pending(id);
    console.log("PASS original", baseline.version, "shop has two products and a pending decision");
    const { createMerchantConnectionService } = await load("cloud/connect-service");
    const connection = createMerchantConnectionService({
      dataDir: state,
      catalogUrl: catalog,
      publicOrigin: origin,
      fetchImpl: transport,
    });
    assert.equal((await connection.begin()).status, "awaiting_confirmation");
    const enrollment = join(state, "merchant-enrollments.json");
    const originalId = read(enrollment).sessions[0].enrollment_id;
    await ownerAccount.approveLegacy(originalId, connection.getPairing().userCode);
    for (let i = 0; i < 12; i++) {
      if ((await connection.reconcile()).published) break;
      await delay(1000);
    }
    const originalSession = read(enrollment).sessions[0];
    assert.equal(originalSession.status, "published");
    const status = await ownerAccount.lookup();
    assert.equal(status.catalog_store_state, "recoverable");
    assert.equal(status.card.agent_id, originalSession.catalog_agent_id);
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 0 });
    // Publish both original rows on the historical program, before upgrading.
    const { createFileListingPublicationService } = await load("cloud/file-listing-publication");
    // Mirror the actual bootstrap options of each pinned historical package.
    const discoveryOnly = baseline.version !== "0.12.40";
    const publisher = createFileListingPublicationService({
      discoveryOnly,
      dataDir: state,
      productsFile: productFile,
      profile: { owner_id: owner },
      catalogUrl: catalog,
      publicOrigin: origin,
      fetchImpl: transport,
    });
    const preview = await publisher.preview(
      original.products.map(({ sku }) => ({ sku, category: "五金" })),
    );
    for (const item of preview.items) {
      assert.equal(Object.hasOwn(item.listing, "fresh_until"), !discoveryOnly);
    }
    const published = await publisher.commit(preview.draft_id, preview.digest);
    assert.equal(published.succeeded, 2);
    const oldListings = async () => {
      const response = await bridge(
        "GET",
        "/v1/listings/search?q=" + encodeURIComponent("演练商品"),
      );
      assert.equal(response.status, 200);
      const rows = JSON.parse(response.text).results.map(({ listing }) => listing);
      assert.equal(rows.length, 2);
      return original.products.map((product) => {
        const item = rows.find((row) => row.source_product_ref === product.sku);
        assert.equal(item.owner_agent_id, originalSession.catalog_agent_id);
        assert.equal(item.title, product.title);
        assert.equal(item.publication_state, "ACTIVE");
        assert.equal(
          item.listing_id,
          published.results.find((row) => row.sku === product.sku).listing_id,
        );
        return item;
      });
    };
    const before = await oldListings();
    console.log(
      "PASS original", baseline.version, "enrollment, signed binding, public card and two searchable products",
    );
    const stage = join(program, "candidate");
    mkdirSync(stage, { mode: 0o700 });
    trial = installPackedTrial(stage, python);
    const fromCandidate = name => import(pathToFileURL(join(trial.artifact, "app/cloud", name + ".js")).href);
    const { checkPublicationRollback } = await fromCandidate("publication-review");
    await boot();
    assert.deepEqual(pending(id), approval);
    assert.deepEqual(table().products, original.products);
    let endpoint;
    assert.equal(checkPublicationRollback(state), "clear");
    const proof = await verifyOriginalEndpoint(2, (value) => {
      endpoint = value;
    });
    assert.equal(endpoint.reference, status.card.binding_ref);
    console.log("PASS upgraded shop signed its original endpoint challenge");
    const outcome = await verifyAuthorizedWorkbook({
      origin,
      base,
      root,
      state,
      args,
      env,
      local,
      counts,
      cookie: await login(),
      upgraded: { endpoint, bindingRef: status.card.binding_ref, restart: () => boot() },
    });
    // Both the owner's authenticated CLI and the stopped-store reader must
    // recognize the old and new receipts without replaying a publication.
    const audit = async () => {
      const { stdout } = await promisify(execFile)(process.execPath, [...args, "review-publications"], {
        env: { ...env, KIWI_WORKBUDDY_ADAPTER_DIR: join(root, "second-desktop") }, timeout: 45000,
      });
      const summary = JSON.parse(stdout);
      assert.deepEqual(summary, {
        status: "clear", pending_batches: 0, uncertain_items: 0, unsent_items: 0,
        open_previews: 0, recovered_items: 0, examples: [],
      });
      assert.equal(counts().listing, 3);
      assert.deepEqual(pending(id), approval);
      return summary;
    };
    const history = await audit();
    await stop();
    assert.equal(checkPublicationRollback(state), "clear");
    await boot();
    assert.deepEqual(await audit(), history);
    console.log("PASS mixed receipts verified online and offline without a new publication");
    const current = await ownerAccount.lookup();
    assert.equal(current.catalog_store_state, "recoverable");
    assert.deepEqual(current.card, status.card);
    assert.deepEqual(pending(id), approval);
    assert.deepEqual(table().products.slice(0, 2), original.products);
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 3 });
    assert.deepEqual(await oldListings(), before);
    const search = await bridge("GET", "/v1/listings/search?q=" + encodeURIComponent("隔离收纳盒"));
    assert.equal(search.status, 200);
    const found = JSON.parse(search.text).results;
    assert.equal(found.length, 1);
    const { listing, merchant, agent } = found[0];
    assert.equal(listing.title, "隔离收纳盒");
    assert.equal(listing.source_product_ref, table().products[2].sku);
    assert.equal(listing.owner_agent_id, originalSession.catalog_agent_id);
    assert.equal(agent.catalog_agent_id, originalSession.catalog_agent_id);
    assert.equal(merchant.merchant_id, ownerAccount.merchantId);
    assert.equal(listing.merchant_id, ownerAccount.merchantId);
    assert.equal(listing.publication_state, "ACTIVE");
    assert.doesNotMatch(search.text, /内部成本|禁止上传|本机测试商品表/);
    // Search visibility and an answer from the store are independent checks.
    // No RFQ or order is created. Never grant inquiry access during upgrade.
    const prices = [];
    for (const product of table().products) {
      const amount = Math.round(product.price * 100);
      const message = await verifyBuyer(product.sku, false, amount);
      assert.equal(message.role, "agent");
      assert.equal(message.parts.length, 1);
      const [part] = message.parts;
      assert.equal(part.kind, "text");
      assert.ok(
        part.text.includes(
          "SKU " + product.sku + " 的公开标价是 " + product.price.toFixed(2) + " CNY。",
        ),
      );
      assert.doesNotMatch(part.text, /内部成本|禁止上传|本机测试商品表/);
      prices.push(amount);
    }
    assert.deepEqual(prices, [1275, 2550, 1840]);
    assert.deepEqual(pending(id), approval);
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 3 });
    const cutover = roundTrip ? await (await import("./legacy-cutover.mjs")).legacyCutover({
      state, root, origin, owner, actor, deviceFile, id, approval, pending, old, baseline, profile, productFile,
      status, ownerAccount, args, env, request, login, boot, stop, counts, table, oldListings, before,
      verifyBuyer, verifyOriginalEndpoint, fromCandidate,
    }) : undefined;
    trial.verify();
    assert.ok(candidateStarts >= 2);
    const next = {
      version: trial.manifest.runtime_version,
      archive: trial.archive,
      program_digest: trial.installed.program_digest,
      installed: trial.installed.installed,
      starts: candidateStarts,
      installed_files_verified: true,
    };
    return {
      ...(cutover ? {cutover} : {}),
      history,
      next,
      original_projection: discoveryOnly ? "discovery" : "full",
      offline_publication_check: "clear",
      public_price_replies_cny_minor: prices,
      baseline,
      proof,
      outcome,
      before: 2,
      after: table().products.length,
      original_approval_unchanged: true,
      original_listings_unchanged: 2,
      endpoint_retained: true,
      card_and_binding_unchanged: true,
      buyer_search: "found",
      restarted_before_replay: true,
    };
  } finally {
    await instance?.close();
    rmSync(program, { recursive: true, force: true });
  }
}
