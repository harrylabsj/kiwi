// Acceptance: createConnectedOpeningHost / createConnectedPlatformInventory over
// the real connector-identity protocol (POST /v1/connector-identity/requests +
// /exchange per kiwi_catalog/api/handlers/connector_identity.py) and the
// authenticated service-status projection (GET /v1/accounts/me/service-status
// per service_status.py). A controlled synthetic Catalog (in-memory fetchImpl +
// the same-browser owner transport) and a synthetic WorkBuddy platform simulate
// the fixed pages, the callback channel and the custody vaults. No network, no
// real accounts, no absolute paths. Deliberate stop: verifiedApplication throws
// after the original store-opening request has been issued and reserved through
// the ONE owner transport, so nothing beyond that point is simulated.
import assert from "node:assert/strict";
import { createHash, randomBytes, generateKeyPairSync, sign } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  createWorkBuddyStoreHost,
  createConnectedOpeningHost,
  createConnectedPlatformInventory,
} from "../kiwi-merchant-instance-stdio/opening-identity.mjs";

const hash = (value) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hex = (bytes) => randomBytes(bytes).toString("hex");
const SCOPE = "sha256:" + "a".repeat(64);
const MERCHANT = "mkt_synthetic_merchant_1";
const OTHER_MERCHANT = "mkt_synthetic_merchant_2";
const CATALOG = "https://catalog.test";
const CALLBACK_ORIGIN = "https://connector.workbuddy.test";
const CALLBACK_PATH = "/opening/callback";
const CONNECTOR_TOKEN = "kct_synthetic_connector_token_0001";
const SHOP = "合成商店";

// Minimal verifiable cloud package (same shape as the existing opening
// fixtures): every manifest file exists with matching bytes and the artifact
// digest matches the host's manifest entry digest.
function makeRelease(dir) {
  const releaseDir = join(dir, "release");
  mkdirSync(join(releaseDir, "app", "cloud"), { recursive: true, mode: 0o700 });
  mkdirSync(join(releaseDir, "scripts"), { recursive: true, mode: 0o700 });
  const files = {
    "index.js": "// synthetic entry\n",
    "prepare.mjs": "// synthetic prepare\n",
    "deployment-lock.json": JSON.stringify({ synthetic: true }),
    "package.json": JSON.stringify({
      name: "@harrylabsj/kiwi-merchant-cloud", version: "1.2.3",
      kiwiStoreOpeningProtocol: "kiwi-store-opening/1",
    }),
    "app/cloud/main.js": "// synthetic main\n",
    "app/cloud/bootstrap.js": "// synthetic bootstrap\n",
    "app/cloud/conversation-install.js": "// synthetic install\n",
    "app/cloud/opening-artifact.js": "// synthetic artifact\n",
    "app/cloud/opening-request.js": "// synthetic request\n",
    "app/cloud/store-opening.js": "// synthetic store opening\n",
    "app/cloud/merchant-excel.js": "// synthetic excel\n",
    "scripts/merchant-opening-package.mjs": "// synthetic packaging lib\n",
  };
  for (const [path, content] of Object.entries(files))
    writeFileSync(join(releaseDir, path), content, { mode: 0o600 });
  const sha = (p) => "sha256:" + createHash("sha256").update(files[p], "utf8").digest("hex");
  const entries = Object.keys(files).map((path) => ({
    path, sha256: sha(path), size: Buffer.byteLength(files[path], "utf8"),
  }));
  const artifact = "sha256:" + createHash("sha256")
    .update(entries.map((e) => `${e.path}\u0000${e.sha256}`).sort().join("\n")).digest("hex");
  writeFileSync(join(releaseDir, "build-manifest.json"), JSON.stringify({
    artifact_kind: "kiwi-merchant-cloud-package", artifact_sha256: artifact,
    runtime_version: "1.2.3", files: entries,
  }));
  return { releaseDir, artifact };
}

const scratch = [];
afterEach(() => {
  while (scratch.length) rmSync(scratch.pop(), { force: true, recursive: true });
});

// Synthetic Catalog + WorkBuddy platform. All option hooks default to the
// faithful browser round trip; negative lanes switch exactly one behavior.
function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "kiwi-opening-identity-"));
  scratch.push(root);
  const privateDir = join(root, "private");
  mkdirSync(privateDir, { mode: 0o700 });
  const { releaseDir, artifact } = makeRelease(root);
  const state = {
    scope: SCOPE,
    browserMerchant: MERCHANT,
    exchangeMerchant: MERCHANT,
    exchangeExpiresAt: new Date(options.expiredCredential ? Date.now() - 1000 : Date.now() + 3600_000)
      .toISOString(),
    requests: new Map(),
    issuedTokens: new Map(),
    opening: null,
    reserved: false,
    releaseHang: null,
    counts: {
      createRequest: 0, approve: 0, exchange: 0, serviceStatus: 0, browserMe: 0,
      openingCreate: 0, openingGet: 0, reserve: 0, review: 0, login: 0,
    },
    lastLogin: null, lastReviewUrl: null, lastReserve: null,
  };
  const vault = { custody: null, credential: null };
  const ok = (body) => ({ status: 200, ok: true, redirected: false, url: "",
    text: async () => JSON.stringify(body), json: async () => body });
  const denied = (status) => ({ status, ok: false, text: async () => "{}" });

  // Authenticated service-status projection (service_status.py shapes).
  const serviceStatusView = () => {
    if (state.opening?.status === "published" && state.opening.installation) return {
      ok:true,catalog_store_state:"recoverable",account:{merchant_id:MERCHANT,email_verified:true},
      onboarding:{status:"published",authorization_url:"",expires_at:""},
      card:{published:true,origin:state.opening.installation.runtime_origin,agent_id:"cagt_test",
        binding_ref:"bound_"+"b".repeat(64),card_revision:1},
      presence:{state:"stale",last_seen_at:""},listings:{used:24,total:100,plan:null},
    };
    if (state.opening) return {
      ok: true, catalog_store_state: "pending", opening_ref: state.opening.opening_ref,
      account: { merchant_id: MERCHANT, email_verified: true },
      onboarding: { status: "not_started", authorization_url: "", expires_at: "" },
      card: { published: false, origin: "", verification_level: "unknown" },
      presence: { state: "unknown", last_seen_at: "" },
      listings: { used: 0, total: 0, plan: null, plan_label: null },
      first_product: {},
    };
    return {
      ok: true, catalog_store_state: "no_catalog_record",
      account: { merchant_id: MERCHANT, email_verified: true },
      onboarding: { status: "not_started", authorization_url: "", expires_at: "" },
      card: { published: false, origin: "", verification_level: "unknown" },
      presence: { state: "unknown", last_seen_at: "" },
      listings: { used: 0, total: 0, plan: null, plan_label: null },
      first_product: {},
    };
  };

  // Machine connector transport (KIWI_CATALOG_CONNECTOR_TOKEN side).
  const fetchImpl = async (url, init = {}) => {
    const path = url.slice(CATALOG.length);
    const auth = init.headers?.authorization ?? "";
    if (init.method === "POST" && path === "/v1/connector-identity/requests") {
      if (auth !== "Bearer " + CONNECTOR_TOKEN) return denied(401);
      state.counts.createRequest++;
      const body = JSON.parse(init.body);
      const request_id = "creq_" + hex(16);
      const record = {
        request_id, return_url: body.return_url, client_label: body.client_label ?? "",
        status: "pending", created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 600_000).toISOString(), code: null, consumed: false,
      };
      state.requests.set(request_id, record);
      return ok({
        ok: true,
        request: {
          request_id, status: "pending", created_at: record.created_at, expires_at: record.expires_at,
        },
        // connector_identity.py:_login_url — {base}/portal/connect?request_id=…
        login_url: CATALOG + "/portal/connect?" + new URLSearchParams({ request_id }).toString(),
      });
    }
    if (init.method === "POST" && path === "/v1/connector-identity/exchange") {
      if (auth !== "Bearer " + CONNECTOR_TOKEN) return denied(401);
      const body = JSON.parse(init.body);
      const record = state.requests.get(body.request_id);
      if (!record || !record.code || record.consumed || record.code !== body.code) return denied(403);
      state.counts.exchange++;
      record.consumed = true;
      const token = "cmt_" + hex(24);
      state.issuedTokens.set(token, state.exchangeMerchant);
      return ok({
        ok: true,
        identity: { merchant_id: state.exchangeMerchant, merchant_name: "合成商家一号" },
        credential: {
          access_token: token, scope: "catalog:read catalog:write", expires_at: state.exchangeExpiresAt,
        },
      });
    }
    if (init.method === "GET" && path === "/v1/accounts/me/service-status") {
      const merchant = state.issuedTokens.get(auth.startsWith("Bearer ") ? auth.slice(7) : "");
      if (!merchant) return denied(401);
      state.counts.serviceStatus++;
      return ok(serviceStatusView());
    }
    return denied(404);
  };

  // Same-browser owner transport (cookie session): account verification AND
  // the original store-opening request go through this ONE channel.
  const ownerFetch = async (url, init = {}) => {
    const path = url.slice(CATALOG.length);
    // QA-only request log (resume-bridge lane): lets the recovery tests prove
    // that no /current read and no opening POST ever leaves the transport.
    if (options.recordOwnerRequests) options.recordOwnerRequests.push(init.method + " " + path);
    if (init.method === "GET" && path === "/v1/accounts/me") {
      state.counts.browserMe++;
      return ok({ ok: true, merchant_id: state.browserMerchant });
    }
    const base = "/v1/accounts/store-openings";
    if (init.method === "POST" && path === base) {
      state.counts.openingCreate++;
      const body = JSON.parse(init.body);
      const opening_id = "opn_" + hex(16);
      const intent_digest = hash(["intent", body.request_id, body.profile]);
      const opening = {
        opening_id, merchant_id: MERCHANT,
        ...(body.workbuddy_identity ? {workbuddy_account_ref:body.workbuddy_identity.proof.account_scope} : {}),
        request_ref: hash(["kiwi.opening-request.v1", MERCHANT, body.request_id]),
        actions: ["runtime:bind", "card:publish", "heartbeat"],
        status: "awaiting_consent", profile: body.profile, batch: body.batch ?? null,
        intent_digest, consent_expires_at: Math.floor(Date.now() / 1000) + 1800,
      };
      opening.opening_ref = hash(["kiwi.opening-resume.v1", MERCHANT, opening_id, intent_digest]);
      state.opening = opening;
      return ok({ ...opening });
    }
    if (init.method === "GET" && path.startsWith(base)) {
      state.counts.openingGet++;
      const id = path === base + "/current" ? state.opening?.opening_id : path.slice(base.length + 1);
      if (state.noLedger || !state.opening || state.opening.opening_id !== id) return denied(404);
      return ok({ ...state.opening });
    }
    return denied(404);
  };

  // Portal decision: the merchant approves on the fixed login page and the
  // browser redirects back with exactly {state, request_id, code} appended
  // (single-use code, OAuth deny semantics available via the tamper hook).
  const approve = (requestId) => {
    state.counts.approve++;
    const record = state.requests.get(requestId);
    record.code = "cde_" + hex(16);
    if (options.swapBrowserOnApprove) state.browserMerchant = OTHER_MERCHANT;
    const url = record.return_url + "&request_id=" + requestId + "&code=" + record.code;
    return options.tamper ? options.tamper(url, record) : url;
  };
  const presentConnectorLogin = async (view) => {
    state.counts.login++;
    state.lastLogin = { ...view };
    return options.refuseLogin ? false : true;
  };
  const awaitConnectorReply = async (request) => {
    if (options.hangReply) {
      return new Promise((resolve) => {
        state.releaseHang = () => resolve({ enrollmentRef: request.enrollmentRef, callbackUrl: approve(request.requestId) });
      });
    }
    return { enrollmentRef: request.enrollmentRef, callbackUrl: approve(request.requestId) };
  };
  const presentReview = async (url) => {
    state.counts.review++;
    state.lastReviewUrl = url;
    if (state.opening) state.opening.status = "awaiting_deployment";
    return true;
  };

  // WorkBuddy platform evidence. Before allocation: no applications; after the
  // reservation the platform lists the reserved placeholder; the existing-store
  // lane already holds a merchant application.
  const pages = () => {
    if (options.existingStore) return [{
      scope: "account", accountScope: state.scope, snapshot: "v1", total: 1, next: null,
      items: [{
        accountScope: state.scope, appId: "wbapp_existing1", canManage: true, kind: "merchant",
        origin: "https://existing.app.workbuddy.host",
      }],
    }];
    if (state.reserved) return [{
      scope: "account", accountScope: state.scope, snapshot: "v1", total: 1, next: null,
      items: [{
        accountScope: state.scope, appId: "wbapp_reserved01", canManage: true, kind: "reserved",
        origin: "https://original.app.workbuddy.host", openingRef: state.opening.opening_ref,
      }],
    }];
    return [{ scope: "account", accountScope: state.scope, snapshot: "v1", total: 0, next: null, items: [] }];
  };
  const originalApplication = async () => {
    if (!state.reserved) return null;
    return {
      accountScope: state.scope, appId: "wbapp_reserved01", openingRef: state.opening.opening_ref,
      origin: "https://original.app.workbuddy.host", canManage: true, newStore: true,
      persistentStorage: true, a2a: true,
    };
  };

  const bridge = {
    catalogOrigin: CATALOG,
    connectorToken: CONNECTOR_TOKEN,
    callbackOrigin: CALLBACK_ORIGIN,
    callbackPath: CALLBACK_PATH,
    ownerFetch,
    presentReview,
    presentConnectorLogin,
    awaitConnectorReply,
    readOpeningIdentityCustody: async () => vault.custody,
    writeOpeningIdentityCustody: async (record) => {
      vault.custody = record;
      return true;
    },
    readOpeningMerchantCredential: async () => vault.credential,
    writeOpeningMerchantCredential: async (record) => {
      vault.credential = record;
      return true;
    },
    accountScopeOf: async () => state.scope,
    fetchImpl,
    ...(options.enrollmentTimeoutMs ? { enrollmentTimeoutMs: options.enrollmentTimeoutMs } : {}),
    // Optional trusted-host callback for the read-only original-opening resume
    // after a restart; handed to the bridge verbatim (must be a function).
    ...(options.readOriginalOpeningId ? { readOriginalOpeningId: options.readOriginalOpeningId } : {}),
  };
  const platform = {
    currentAccount: async () => state.scope,
    readPage: async () => pages()[0],
    originalApplication,
    ...bridge,
  };
  const inventory = createConnectedPlatformInventory(platform);
  const hostOptions = {
    host: {
      privateDir,
      // Resume lane only: a real workspace binding plus the submitted-application
      // evidence provider let checkOriginalOpening reach catalogSession.originalStatus.
      ...(options.workspace ? { workspace: options.workspace } : {}),
      ...(options.verifiedSubmittedApplication
        ? { verifiedSubmittedApplication: options.verifiedSubmittedApplication }
        : {}),
      verifiedAccountStores: inventory.verifiedAccountStores,
      verifiedRelease: async () => ({
        directory: releaseDir, artifactSha256: artifact, version: "1.2.3",
        placeholderSha256: "sha256:" + "p".repeat(64),
      }),
      reserveOriginalApplication: async (request) => {
        state.counts.reserve++;
        state.lastReserve = { ...request };
        state.reserved = true;
        return true;
      },
      presentOwnerAuthorization: async () => true,
      // Deliberate stop right after the original request has been reserved:
      // everything beyond application evidence is out of this acceptance scope.
      verifiedApplication: async () => {
        throw new Error("synthetic-stop-at-application-evidence");
      },
      storeCredential: async () => {
        throw new Error("unused");
      },
      verifiedDeployment: async () => {
        throw new Error("unused");
      },
      startAdapter: async () => {
        throw new Error("unused");
      },
    },
    ...bridge,
  };
  const host = createConnectedOpeningHost(hostOptions);
  // Exposed so the resume tests can rebuild a brand-new host (fresh
  // catalogSession, "restart" simulation) over the very same vaults and state.
  return { host, inventory, state, vault, privateDir, hostOptions, platform };
}

test("服务状态投影按 connector_identity/service_status 形状核对账号与设备", async () => {
  const f = setup();
  // No identity yet: the read-only pre-registration branch, no protocol traffic.
  assert.deepEqual(await f.inventory.verifiedAccountStores(), {
    accountScope: SCOPE,
    storeInventory: { scope: "account", complete: true, accountScope: SCOPE, existingStores: 0 },
  });
  assert.equal(f.state.counts.serviceStatus, 0);
  assert.equal(f.state.counts.createRequest, 0);
  assert.equal(f.state.counts.browserMe, 0);

  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });

  // Post-login account/device state is re-read on every resolution and the
  // platform inventory projects the pending original request only.
  const after = await f.inventory.verifiedAccountStores();
  assert.equal(after.storeInventory.existingStores, 0);
  assert.equal(after.storeInventory.catalog.accountScope, SCOPE);
  assert.deepEqual(after.storeInventory.catalog.account,
    { merchant_id: MERCHANT, email_verified: true });
  assert.equal(after.storeInventory.catalog.catalog_store_state, "pending");
  assert.equal(after.storeInventory.catalog.opening_ref, f.state.opening.opening_ref);
  assert.ok(f.state.counts.serviceStatus >= 3);
  assert.ok(f.state.counts.browserMe >= 2);
});

test("从无身份到登录兑换、身份持久化，并由同一 ownerFetch 发出原始开店申请", async () => {
  const f = setup();
  const result = await f.host.openCatalogStore({ storeName: SHOP });
  assert.deepEqual(result, { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });

  const c = f.state.counts;
  assert.equal(c.createRequest, 1);
  assert.equal(c.login, 1);
  assert.equal(c.approve, 1);
  assert.equal(c.exchange, 1);
  assert.equal(c.review, 1);
  assert.equal(c.openingCreate, 1);
  assert.equal(c.reserve, 1);

  // Connector identity protocol shapes (connector_identity.py).
  const [request] = [...f.state.requests.values()];
  assert.match(request.request_id, /^creq_[0-9a-f]{32}$/);
  assert.equal(request.client_label, "kiwi-workbuddy-opening-host");
  assert.equal(request.status, "pending");
  const returnPrefix = CALLBACK_ORIGIN + CALLBACK_PATH + "?state=";
  assert.ok(request.return_url.startsWith(returnPrefix));
  assert.match(request.return_url.slice(returnPrefix.length), /^[A-Za-z0-9_-]{43}$/);
  assert.match(request.expires_at, /^\d{4}-\d\d-\d\dT/);
  assert.ok(Date.parse(request.expires_at) > Date.now());
  // The fixed login page names exactly this request (handler query form).
  assert.equal(f.state.lastLogin.loginUrl, CATALOG + "/portal/connect?request_id=" + request.request_id);
  assert.equal(f.state.lastLogin.returnUrl, request.return_url);
  assert.equal(f.state.lastLogin.requestId, request.request_id);
  assert.equal(f.state.lastLogin.expiresAt, request.expires_at);
  assert.match(f.vault.credential.accessToken, /^cmt_[0-9a-f]{48}$/);
  assert.equal(f.vault.credential.scope, "catalog:read catalog:write");
  assert.equal(f.vault.credential.merchantId, MERCHANT);
  assert.equal(f.vault.credential.accountScope, SCOPE);
  assert.ok(Date.parse(f.vault.credential.expiresAt) > Date.now());
  // Custody is the non-secret session record, written last, with its own
  // session identifier distinct from the connector request id.
  assert.equal(f.vault.custody.kind, "kiwi.opening-identity-custody.v1");
  assert.equal(f.vault.custody.accountScope, SCOPE);
  assert.equal(f.vault.custody.merchantId, MERCHANT);
  assert.match(f.vault.custody.requestId, /^[A-Za-z0-9_-]{16,96}$/);
  assert.notEqual(f.vault.custody.requestId, request.request_id);
  assert.ok(Number.isFinite(Date.parse(f.vault.custody.createdAt)));

  // The original opening request went out through the same owner transport and
  // the fixed confirmation page named the created opening.
  const opening = f.state.opening;
  assert.match(opening.opening_id, /^opn_[A-Za-z0-9_-]{32}$/);
  assert.equal(opening.merchant_id, MERCHANT);
  assert.equal(opening.status, "awaiting_deployment");
  assert.equal(opening.profile.name, SHOP);
  assert.equal(opening.batch, null);
  assert.ok(opening.consent_expires_at * 1000 > Date.now());
  assert.equal(f.state.lastReviewUrl, CATALOG + "/portal/openings/" + opening.opening_id);
  assert.deepEqual(f.state.lastReserve, { accountScope: SCOPE, openingRef: opening.opening_ref });
  assert.equal(existsSync(join(f.privateDir, "identity-pending.json")), false);

  // Same request again: identity already persisted, nothing is enrolled,
  // reviewed, created or reserved a second time.
  const before = { ...f.state.counts };
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  const c2 = f.state.counts;
  assert.equal(c2.createRequest, before.createRequest);
  assert.equal(c2.login, before.login);
  assert.equal(c2.approve, before.approve);
  assert.equal(c2.exchange, before.exchange);
  assert.equal(c2.review, before.review);
  assert.equal(c2.openingCreate, before.openingCreate);
  assert.equal(c2.reserve, before.reserve);
  assert.ok(c2.serviceStatus > before.serviceStatus);
  assert.ok(c2.browserMe > before.browserMe);
});

test("回调 state/request_id/路径不符与拒绝回跳不得兑换或写入", async () => {
  const tampers = {
    "state 不符": (url) => url.replace(/state=[^&]*/, "state=" + "T".repeat(43)),
    "request_id 不符": (url) => url.replace(/request_id=[^&]*/, "request_id=creq_" + "0".repeat(32)),
    "回调路径不符": (url) => url.replace(CALLBACK_PATH, "/other/callback"),
    "error 拒绝回跳": (url, record) => record.return_url + "&error=access_denied",
  };
  for (const [name, tamper] of Object.entries(tampers)) {
    const f = setup({ tamper });
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" }, name);
    assert.equal(f.state.counts.exchange, 0, name);
    assert.equal(f.state.counts.openingCreate, 0, name);
    assert.equal(f.state.counts.reserve, 0, name);
    assert.equal(f.vault.custody, null, name);
    assert.equal(f.vault.credential, null, name);
    assert.equal(existsSync(join(f.privateDir, "identity-pending.json")), true, name);
  }
});

test("拒绝呈现、 bounded 超时与迟到回复都不得兑换或写入", async () => {
  {
    const f = setup({ refuseLogin: true });
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" });
    assert.equal(f.state.counts.createRequest, 1);
    assert.equal(f.state.counts.approve, 0);
    assert.equal(f.state.counts.exchange, 0);
    assert.equal(f.vault.custody, null);
    assert.equal(f.state.counts.openingCreate, 0);
  }
  {
    const f = setup({ hangReply: true, enrollmentTimeoutMs: 80 });
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" });
    assert.equal(f.state.counts.exchange, 0);
    assert.equal(f.vault.custody, null);
    // A reply arriving after the deadline can never be redeemed.
    f.state.releaseHang();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(f.state.counts.approve, 1);
    assert.equal(f.state.counts.exchange, 0);
    assert.equal(f.vault.custody, null);
    assert.equal(f.state.counts.openingCreate, 0);
  }
});

test("已登录浏览器换商户时身份不被采信、不写入、不创建申请", async () => {
  {
    // The callback completes but the live browser session belongs to another
    // merchant: the exchanged identity alone never certifies the browser.
    const f = setup({ swapBrowserOnApprove: true });
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" });
    assert.equal(f.state.counts.exchange, 1);
    assert.equal(f.vault.custody, null);
    assert.equal(f.vault.credential, null);
    assert.equal(f.state.counts.openingCreate, 0);
  }
  {
    // A persisted identity stops dead when the browser merchant changes later.
    const f = setup();
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    const before = { ...f.state.counts };
    f.state.browserMerchant = OTHER_MERCHANT;
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    assert.equal(f.state.counts.openingCreate, before.openingCreate);
    assert.equal(f.state.counts.exchange, before.exchange);
    assert.equal(f.state.counts.reserve, before.reserve);
    assert.equal(f.vault.custody.merchantId, MERCHANT);
    assert.equal(f.vault.credential.merchantId, MERCHANT);
  }
});

test("已有店在登录兑换前暂停；过期凭据不写入也不重复兑换", async () => {
  {
    const f = setup({ existingStore: true });
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "EXISTING_STORE" });
    assert.equal(f.state.counts.createRequest, 0);
    assert.equal(f.state.counts.login, 0);
    assert.equal(f.vault.custody, null);
    assert.equal(f.state.counts.openingCreate, 0);
  }
  {
    // The exchange itself returns an expired credential: nothing is stored.
    const f = setup({ expiredCredential: true });
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" });
    assert.equal(f.state.counts.exchange, 1);
    assert.equal(f.vault.custody, null);
    assert.equal(f.vault.credential, null);
    assert.equal(f.state.counts.openingCreate, 0);
  }
  {
    // A stored credential that has since expired stops every resolution. The
    // exchanged credential object is frozen by the bridge, so time is modeled
    // by replacing the vault entry, not by mutating it.
    const f = setup();
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    f.vault.credential = { ...f.vault.credential, expiresAt: new Date(Date.now() - 1000).toISOString() };
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    assert.equal(f.state.counts.createRequest, 1);
    assert.equal(f.state.counts.exchange, 1);
    assert.equal(f.state.counts.openingCreate, 1);
    assert.equal(f.state.counts.reserve, 1);
  }
});

// --- 原申请恢复桥接（readOriginalOpeningId）验收 ------------------------------
// 受信宿主可选无参回调把原开店编号交给已核验身份的 catalogSession：
// originalStatus(accountScope, openingRef) 在全新会话按原编号只读恢复；
// 缺回调、非法回调、错误原编号、账号不匹配或 openingRef 变化一律停止，
// 绝不走 /current、绝不创建新开店、绝不写入保管库或触发授权。

const APP_ID = "wbapp_reserved01";
const APP_ORIGIN = "https://original.app.workbuddy.host";

// 与夹具同一份 state/vault 上的最小恢复场景：真实 workspace 绑定标记 +
// 私有 submitted 证据，使 checkOriginalOpening 抵达 catalogSession.originalStatus。
async function resumeFixture(options = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "kiwi-opening-resume-ws-"));
  scratch.push(workspace);
  const wsRoot = realpathSync(workspace);
  const publish = join(wsRoot, "publish");
  mkdirSync(publish, { recursive: true, mode: 0o700 });
  writeFileSync(join(wsRoot, "." + APP_ID + ".genie"),
    "appId: " + APP_ID + "\nlocalDir: publish\n", { mode: 0o600 });
  let f;
  const evidenceScope = { value: SCOPE };
  f = setup({
    workspace: wsRoot,
    verifiedSubmittedApplication: async () => ({
      accountScope: evidenceScope.value, appId: APP_ID, origin: APP_ORIGIN,
      newStore: false, persistentStorage: true, a2a: true,
      openingRef: f.state.opening.opening_ref,
    }),
    ...(options.readOriginalOpeningId ? { readOriginalOpeningId: options.readOriginalOpeningId } : {}),
    ...(options.recordOwnerRequests ? { recordOwnerRequests: options.recordOwnerRequests } : {}),
  });
  // Private journal of an already-submitted original request, pinned to the
  // opening_ref the Catalog created in this same synthetic account. Digests
  // mirror the host's raw update() form (no JSON re-encoding of the input).
  const writeSubmittedEvidence = () => {
    const rawHash = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");
    const opening = f.state.opening;
    const target = rawHash(JSON.stringify([SCOPE, APP_ID, APP_ORIGIN, wsRoot, realpathSync(publish)]));
    const openingDir = join(f.privateDir, "opening");
    mkdirSync(openingDir, { recursive: true, mode: 0o700 });
    const record = {
      catalogOriginDigest: rawHash(CATALOG),
      catalogAccount: "sha256:" + "c".repeat(64),
      digest: "sha256:" + "d".repeat(64),
      target,
      intent: { privateOwner: true },
    };
    writeFileSync(join(openingDir, "prepared.json"), JSON.stringify(record), { mode: 0o600 });
    const prepared = rawHash(readFileSync(join(openingDir, "prepared.json")));
    writeFileSync(join(openingDir, "submitted.json"), JSON.stringify({
      target, digest: record.digest, prepared,
      applicationPin: rawHash(JSON.stringify([
        "kiwi.submitted-application.v1", opening.opening_ref, target, record.digest, prepared,
      ])),
    }), { mode: 0o600 });
  };
  return { f, evidenceScope, writeSubmittedEvidence };
}

test("受信宿主回调让全新会话按原编号只读恢复，不走 /current、不创建、不授权", async () => {
  const requests = [];
  const fx = await resumeFixture({
    recordOwnerRequests: requests,
    // 受信宿主从自己的已预留平台记录读原编号（无参回调，不接受会话参数）。
    readOriginalOpeningId: async () => fx.f.state.opening.opening_id,
  });
  const f = fx.f;
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  const opening = f.state.opening;
  fx.writeSubmittedEvidence();

  const before = { ...f.state.counts };
  const custodyBefore = f.vault.custody;
  const credentialBefore = f.vault.credential;
  const submittedBytes = readFileSync(join(f.privateDir, "opening", "submitted.json"));
  requests.length = 0;

  // 同一 vault/state 重建 host：全新 catalogSession（进程重启后的恢复入口）。
  const host2 = createConnectedOpeningHost(f.hostOptions);
  assert.deepEqual(await host2.checkOriginalOpening(),
    { status: "checked", scope: "catalog_opening", opening_status: "awaiting_deployment" });

  assert.deepEqual(
    requests.filter((r) => r.includes("/v1/accounts/store-openings")),
    ["GET /v1/accounts/store-openings/" + opening.opening_id]);
  assert.ok(requests.includes("GET /v1/accounts/me"));
  assert.ok(!requests.some((r) => r.endsWith("/current")));
  assert.ok(!requests.some((r) => r.startsWith("POST ")));
  const c = f.state.counts;
  assert.equal(c.openingCreate, before.openingCreate);
  assert.equal(c.reserve, before.reserve);
  assert.equal(c.review, before.review);
  assert.equal(c.approve, before.approve);
  assert.equal(c.exchange, before.exchange);
  assert.equal(c.login, before.login);
  assert.equal(f.state.reserved, true);
  assert.equal(f.vault.custody, custodyBefore);
  assert.equal(f.vault.credential, credentialBefore);
  assert.deepEqual(readFileSync(join(f.privateDir, "opening", "submitted.json")), submittedBytes);
});

test("缺回调或回调给出的原编号错误时恢复停止，无任何开店读取或创建", async () => {
  {
    // 回调缺失：无原编号可依，停止在 originalStatus 之前，不发开店请求。
    const requests = [];
    const fx = await resumeFixture({ recordOwnerRequests: requests });
    const f = fx.f;
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.equal(requests.some((r) => r.includes("/v1/accounts/store-openings")), false);
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
  }
  {
    // 编号合法但不指向本账号的原单：恰好一次按原编号的读取后停止。
    const requests = [];
    const fx = await resumeFixture({
      recordOwnerRequests: requests,
      readOriginalOpeningId: async () => "opn_" + "b".repeat(32),
    });
    const f = fx.f;
    assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
      { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.deepEqual(
      requests.filter((r) => r.includes("/v1/accounts/store-openings")),
      ["GET /v1/accounts/store-openings/opn_" + "b".repeat(32)]);
    assert.ok(!requests.some((r) => r.startsWith("POST ")));
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
    assert.equal(f.state.reserved, true);
  }
  {
    // 回调给出非法格式编号：校验失败，一次请求也不发。
    const requests = [];
    const fx = await resumeFixture({
      recordOwnerRequests: requests,
      readOriginalOpeningId: async () => "opn_short",
    });
    const f = fx.f;
    await f.host.openCatalogStore({ storeName: SHOP });
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.equal(requests.some((r) => r.includes("/v1/accounts/store-openings")), false);
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
  }
  {
    // 回调自身失败（平台记录不可用）：停止且不降级为 /current 或新申请。
    const requests = [];
    const fx = await resumeFixture({
      recordOwnerRequests: requests,
      readOriginalOpeningId: async () => {
        throw new Error("platform record unavailable");
      },
    });
    const f = fx.f;
    await f.host.openCatalogStore({ storeName: SHOP });
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.equal(requests.some((r) => r.includes("/v1/accounts/store-openings")), false);
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
  }
});

test("账号不匹配或 openingRef 变化时恢复停止；非法回调在构造期即被拒", async () => {
  {
    // 重启后平台证据的账号范围与已核验身份不符：任何开店请求都不得发出。
    const requests = [];
    const fx = await resumeFixture({
      recordOwnerRequests: requests,
      readOriginalOpeningId: async () => fx.f.state.opening.opening_id,
    });
    const f = fx.f;
    await f.host.openCatalogStore({ storeName: SHOP });
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    fx.evidenceScope.value = "sha256:" + "5".repeat(64);
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.equal(requests.some((r) => r.includes("/v1/accounts/store-openings")), false);
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
    fx.evidenceScope.value = SCOPE;
  }
  {
    // 原单内容被改动导致 opening_ref 摘要不再匹配：仅一次原编号读取后停止。
    const requests = [];
    const fx = await resumeFixture({
      recordOwnerRequests: requests,
      readOriginalOpeningId: async () => fx.f.state.opening.opening_id,
    });
    const f = fx.f;
    await f.host.openCatalogStore({ storeName: SHOP });
    const opening = f.state.opening;
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    f.state.opening.intent_digest = hash("changed-intent");
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.deepEqual(
      requests.filter((r) => r.includes("/v1/accounts/store-openings")),
      ["GET /v1/accounts/store-openings/" + opening.opening_id]);
    assert.ok(!requests.some((r) => r.startsWith("POST ")));
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
    f.state.opening.intent_digest = opening.intent_digest;
  }
  {
    // 重启后浏览器会话换了商家：身份解析失败，恢复停止。
    const requests = [];
    const fx = await resumeFixture({
      recordOwnerRequests: requests,
      readOriginalOpeningId: async () => fx.f.state.opening.opening_id,
    });
    const f = fx.f;
    await f.host.openCatalogStore({ storeName: SHOP });
    fx.writeSubmittedEvidence();
    // 只观察恢复调用本身：清掉首次注册+创建原申请阶段的请求记录。
    requests.length = 0;
    const before = { ...f.state.counts };
    f.state.browserMerchant = OTHER_MERCHANT;
    assert.equal((await createConnectedOpeningHost(f.hostOptions).checkOriginalOpening()).status,
      "blocked");
    assert.equal(requests.some((r) => r.includes("/v1/accounts/store-openings")), false);
    // 身份解析会只读重验（browserMe/serviceStatus 可增），开店相关计数不得变。
    const cAfter = f.state.counts;
    assert.equal(cAfter.openingCreate, before.openingCreate);
    assert.equal(cAfter.reserve, before.reserve);
    assert.equal(cAfter.review, before.review);
    assert.equal(cAfter.approve, before.approve);
    assert.equal(cAfter.exchange, before.exchange);
    assert.equal(cAfter.login, before.login);
    assert.equal(cAfter.createRequest, before.createRequest);
    f.state.browserMerchant = MERCHANT;
  }
  {
    // 非函数回调（含 null）不是"缺省"：构造期即 HOST_VERIFICATION_REQUIRED，
    // bridge 与 inventory 两侧一致，绝不静默降级。
    const fx = await resumeFixture({});
    const f = fx.f;
    for (const bad of [null, "opn_" + "0".repeat(32), 1]) {
      assert.throws(() => createConnectedOpeningHost({ ...f.hostOptions, readOriginalOpeningId: bad }),
        /HOST_VERIFICATION_REQUIRED/);
    }
    assert.throws(() => createConnectedPlatformInventory({
      ...f.hostOptions,
      currentAccount: async () => f.state.scope,
      readPage: async () => ({
        scope: "account", accountScope: f.state.scope, snapshot: "v1", total: 0, next: null, items: [],
      }),
      originalApplication: async () => null,
      readOriginalOpeningId: null,
    }), /HOST_VERIFICATION_REQUIRED/);
  }
});

function signedOptions(f) {
  const keys=generateKeyPairSync("ed25519");
  return {...f.hostOptions,...f.platform,workbuddyAccountProof:signedHost,
    host:{...f.hostOptions.host,storeAuthorityKey:keys.publicKey,
      signStoreOperation:async bytes=>sign(null,bytes,keys.privateKey).toString("hex")}};
}

const signedHost = async ({accountScope,merchantId,requestId,audience}) => {
  const now = Math.floor(Date.now()/1000);
  return {proof:{purpose:"kiwi.workbuddy-account.v1", account_scope:accountScope, merchant_id:merchantId,
    request_id:requestId,audience,issued_at:now,expires_at:now+60}, signature:"ab".repeat(64)};
};

test("正式入口没有平台账号签名时不创建原单", async () => {
  const f = setup();
  const api = createWorkBuddyStoreHost({...f.hostOptions,...f.platform});
  assert.deepEqual(await api.openStore({storeName:SHOP}),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  assert.equal(f.state.counts.openingCreate,0);
});

test("WorkBuddy 新店入口从真实身份协议进入开店中心，不依赖模型传入查店结论", async () => {
  const f = setup();
  const api = createWorkBuddyStoreHost(signedOptions(f));
  assert.equal(api.submitOnce, undefined);
  const result = await api.openStore({ storeName: SHOP });
  // The fixture has no signed platform application evidence. No deployment.
  assert.equal(result.status, "blocked");
  assert.equal(f.state.counts.exchange, 1);
  assert.equal(f.state.counts.openingCreate, 1);
  assert.equal(f.state.counts.review, 1);
  assert.equal(f.state.counts.reserve, 1);
});

test("新店入口缺少账号全量查店能力时不允许用旧的本机查店结果代替", () => {
  const f = setup();
  assert.throws(() => createWorkBuddyStoreHost({ ...f.hostOptions, ...f.platform, workbuddyAccountProof:signedHost, readPage: undefined }));
  assert.equal(f.state.counts.createRequest, 0);
  assert.equal(f.state.counts.reserve, 0);
});

test("WorkBuddy 会话只允许店名，原单只读，缺少应用证明时不部署", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createOpeningMcpServer } = await import("../kiwi-merchant-instance-stdio/opening-mcp.mjs");
  const f = setup();
  const options = signedOptions(f);
  assert.throws(() => createOpeningMcpServer({ ...options, readPage: undefined }));
  const server = createOpeningMcpServer(options);
  const client = new Client({ name: "owner-test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b);
  await client.connect(a);
  const open = "kiwi_open_store", check = "kiwi_check_store_opening";
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), [open, check, "kiwi_check_store_access", "kiwi_authorize_original_store"]);
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    return JSON.parse(r.content[0].text);
  };
  for (const name of ["kiwi_check_store_access","kiwi_authorize_original_store"]) {
    assert.equal((await call(name,{accountScope:"injected"})).code,"INVALID_OPENING_REQUEST");
    assert.deepEqual(await call(name,{}),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  }
  for (const args of [{}, { storeName: " " }, { storeName: SHOP, workbook: "/tmp/a.csv" },
    { storeName: SHOP, appId: "other" }, { storeName: SHOP, confirm: true }])
    assert.equal((await call(open, args)).code, "INVALID_OPENING_REQUEST");
  assert.equal((await call(check, { storeName: SHOP })).code, "INVALID_OPENING_REQUEST");
  assert.equal((await call(check, {})).status, "blocked");
  assert.equal(f.state.counts.reserve, 0);
  assert.equal(f.state.counts.openingCreate, 0);
  const result = await call(open, { storeName: SHOP });
  assert.equal(result.status, "blocked");
  assert.deepEqual(Object.keys(result), ["status", "code"]);
  assert.equal(f.state.counts.exchange, 1);
  assert.equal(f.state.counts.openingCreate, 1);
  assert.equal(f.state.counts.review, 1);
  assert.equal(f.state.counts.reserve, 1);
  await call(check, {});
  assert.equal(f.state.counts.reserve, 1);
  assert.equal(f.state.counts.openingCreate, 1);
});

test("会话发现原应用时保留原店，不发起新申请或重新分配", async (t) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createOpeningMcpServer } = await import("../kiwi-merchant-instance-stdio/opening-mcp.mjs");
  const f = setup({ existingStore: true });
  const server = createOpeningMcpServer(signedOptions(f));
  const client = new Client({ name: "original-store-test", version: "1.0.0" });
  const [a,b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(b);
  await client.connect(a);
  const result = await client.callTool({ name: "kiwi_open_store", arguments: { storeName: SHOP } });
  assert.deepEqual(JSON.parse(result.content[0].text), { status: "blocked", code: "EXISTING_STORE" });
  assert.equal(f.state.counts.openingCreate, 0);
  assert.equal(f.state.counts.reserve, 0);
});

test("原账号在新设备能核对，换 WorkBuddy 账号后同一目录登录不能认领原店",async()=>{
  const f=setup();
  const api=createWorkBuddyStoreHost(signedOptions(f));
  await api.openStore({storeName:SHOP});
  const origin="https://original.app.workbuddy.host";
  const appId="wbapp_reserved01";
  const openingRef=f.state.opening.opening_ref;
  Object.assign(f.state.opening,{status:"published",deployment_ref:hash(["deployment"]),
    installation:{app_id:appId,runtime_origin:origin}});
  const app=()=>({accountScope:f.state.scope,appId,openingRef,origin,canManage:true});
  const current=createWorkBuddyStoreHost({...f.hostOptions,...f.platform,
    host:{...f.hostOptions.host,desktopDir:f.privateDir},
    originalApplication:async()=>({...app(),newStore:false}),
    readPage:async()=>({scope:"account",accountScope:f.state.scope,total:1,snapshot:"v1",next:null,
      items:[{...app(),kind:"merchant"}]})});
  assert.deepEqual(await current.storeAccess(),{status:"blocked",code:"NO_LOCAL_AUTHORIZATION"});
  // Even fresh connector custody for B with the same Kiwi merchant and full
  // application rights cannot replace the account in the opening ledger.
  f.state.scope=hash(["second-account"]);
  f.vault.custody={...f.vault.custody,accountScope:f.state.scope};
  f.vault.credential={...f.vault.credential,accountScope:f.state.scope};
  for (const recover of [false,true])
    assert.deepEqual(await current.storeAccess(recover),{status:"blocked",code:"WORKBUDDY_ACCOUNT_MISMATCH"});
  assert.equal(f.state.counts.openingCreate,1);
});

test("历史店无开店单，核实签名部署档案、名片和应用清单，换号先到也不能接管",async()=>{
  const f=setup();
  const origin="https://history.app.workbuddy.host", appId="wbapp_legacy";
  f.state.noLedger=true;
  f.state.opening={status:"published",installation:{runtime_origin:origin}};
  const archive=generateKeyPairSync("ed25519"), live=generateKeyPairSync("ed25519");
  const record={purpose:"kiwi.original-deployment.v1",accountScope:SCOPE,merchantId:MERCHANT,
    appId,origin,deploymentId:"original",bindingRef:"bound_"+"b".repeat(64),openingRef:null};
  const signature=sign(null,Buffer.from(JSON.stringify(Object.values(record))),archive.privateKey).toString("hex");
  let rows=[{record,signature}];
  const host={...f.hostOptions.host,desktopDir:f.privateDir,storeAuthorityKey:live.publicKey,
    signStoreOperation:async message=>sign(null,message,live.privateKey).toString("hex"),
    deploymentAuthorityKey:archive.publicKey,readOriginalDeployments:async()=>rows};
  const api=createWorkBuddyStoreHost({...f.platform,host,
    readPage:async()=>({scope:"account",accountScope:f.state.scope,snapshot:"snapshot",total:1,next:null,
      items:[{accountScope:f.state.scope,appId,kind:"merchant",origin,canManage:true}]})});
  f.state.scope=hash(["delegate"]);
  assert.deepEqual(await api.storeAccess(),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  assert.equal(f.state.counts.exchange,0);
  assert.deepEqual(await api.storeAccess(true),{status:"blocked",code:"WORKBUDDY_ACCOUNT_MISMATCH"});
  await assert.rejects(api.verifiedStoreEnvironment());
  f.state.scope=SCOPE;
  f.vault.custody={...f.vault.custody,accountScope:SCOPE};
  f.vault.credential={...f.vault.credential,accountScope:SCOPE};
  const env=await api.verifiedStoreEnvironment();
  assert.equal(env.KIWI_WORKBUDDY_ORIGINAL_ACCOUNT_SCOPE,SCOPE);
  assert.equal(env.KIWI_WORKBUDDY_ORIGINAL_APP_ID,appId);
  assert.equal(env.KIWI_WORKBUDDY_STORE_AUTHORITY_PUBLIC_KEY_HEX,live.publicKey.export({type:"spki",format:"der"}).subarray(-32).toString("hex"));
  assert.deepEqual(await api.storeAccess(),{status:"blocked",code:"NO_LOCAL_AUTHORIZATION"});
  for (const invalid of [[],[{record,signature},{record,signature}],
    [{record:{...record,accountScope:hash(["tampered"])},signature}],[{record,signature:"ab".repeat(64)}]]) {
    rows=invalid;
    await assert.rejects(api.verifiedStoreEnvironment());
    assert.deepEqual(await api.storeAccess(),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  }
  assert.equal(f.state.counts.openingCreate,0);
  assert.equal(f.state.counts.reserve,0);
});

test("开店前缺少签名配置、错用私钥或算法时不登录、不创建申请、不预留",async()=>{
  const f=setup();
  const valid=signedOptions(f);
  for(const missing of [{storeAuthorityKey:undefined},{signStoreOperation:null},
    {storeAuthorityKey:generateKeyPairSync("ed25519").privateKey},
    {storeAuthorityKey:generateKeyPairSync("x25519").publicKey}]) {
    const api=createWorkBuddyStoreHost({...valid,host:{...valid.host,...missing}});
    assert.deepEqual(await api.openStore({storeName:SHOP}),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  }
  for(const key of ["createRequest","openingCreate","review","reserve"])assert.equal(f.state.counts[key],0);
});

test("受信宿主 find-store 允许未开店及办理中，只读目录且不访问店铺目录",async t=>{
  const f=setup();
  const api=createWorkBuddyStoreHost(signedOptions(f));
  // Establish the connector credential through the same simulated browser as normal opening.
  await api.openStore({storeName:SHOP});
  const pending=f.state.opening;
  const counts={...f.state.counts};
  const writes=[];
  t.mock.method(process.stdout,"write",chunk=>{writes.push(String(chunk));return true;});
  for(const [opening,state] of [[null,"no_catalog_record"],[pending,"pending"]]){
    f.state.opening=opening;
    assert.equal(await api.runStoreCommand(["find-store"]),0);
    const response=JSON.parse(writes.at(-1));
    assert.equal(response.catalog_store_state,state);
    assert.equal(response.can_create_store,false);
    assert.doesNotMatch(writes.at(-1),/merchant_id|https:|app_id|access_token/);
  }
  assert.equal(await api.runStoreCommand(["find-store","--data-dir","unsafe"]),2);
  for(const key of ["openingGet","openingCreate","review","reserve","exchange"])
    assert.equal(f.state.counts[key],counts[key]);
});
