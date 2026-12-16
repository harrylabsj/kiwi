// Acceptance: the cross-repo WorkBuddy account identity extension of
// createConnectedOpeningHost (kiwi-merchant-instance-stdio). The trusted host
// supplies a workbuddyAccountProof provider at the OUTERMOST factory options
// level; the bridge itself must attach workbuddy_identity{proof,signature} to
// the original store-opening POST it issues through the one guarded owner
// transport. proof is exactly {purpose:"kiwi.workbuddy-account.v1",
// audience:<catalog https origin>, account_scope:"sha256:<64 lower hex>",
// merchant_id, request_id:<the request body request_id>, issued_at, expires_at}
// with expires_at-issued_at <= 300s, Ed25519-signed over the canonical bytes of
// the proof (sorted-key compact JSON, UTF-8 — mirror of catalog
// a2a/enrollment_canonical.py canonical_bytes) with the trusted host key
// (KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX side; never a Catalog issuer key).
// The account scope is the unified fixed-app-client derivation
// "sha256:" + sha256(JSON.stringify([clientId, open_id])) — no session, no
// device. A controlled synthetic Catalog validates the proof exactly like the
// real endpoint and binds the account on first confirmation; the new-binding
// re-read adds ONLY workbuddy_account_ref — the verified account scope itself
// (opening_center.py), never a re-hash — while old-mode openings never carry
// it; only the opaque scope enters the stable intent digest, never the proof
// signature or timestamps. Negative lanes each stop the flow closed without a
// reservation or a binding. No network, no real accounts, no absolute paths.
import assert from "node:assert/strict";
import {
  createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, verify as cryptoVerify,
} from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  createConnectedOpeningHost,
  createConnectedPlatformInventory,
} from "../kiwi-merchant-instance-stdio/opening-identity.mjs";

const hash = (value) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hex = (bytes) => randomBytes(bytes).toString("hex");
// Mirror of catalog a2a/enrollment_canonical.py canonical_bytes: sorted keys
// (UTF-16-BE order — identical to code-point order for the ASCII proof
// vocabulary), compact separators, UTF-8.
function canonicalize(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalize).join(",") + "]";
  const keys = Object.keys(value).sort((a, b) => {
    const left = Buffer.from(a, "utf16le"), right = Buffer.from(b, "utf16le");
    for (let i = 0; i < Math.max(left.length, right.length); i += 2) {
      const x = left[i] | (left[i + 1] << 8), y = right[i] | (right[i + 1] << 8);
      if (x !== y) return x - y;
    }
    return 0;
  });
  return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalize(value[key])).join(",") + "}";
}
function rawPublicKeyHex(publicKey) {
  const der = publicKey.export({ type: "spki", format: "der" });
  return der.subarray(der.length - 32).toString("hex");
}
function makeHostKey() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicKey,
    publicKeyHex: rawPublicKeyHex(publicKey),
    sign: (document) => cryptoSign(null, Buffer.from(canonicalize(document), "utf8"), privateKey).toString("hex"),
  };
}

const CLIENT_ID = "wb-fixed-client-0001";
const OPEN_ID = "wbuser_synth_0001";
// Unified fixed application client scope: clientId+open_id only — no session,
// no device.
const scopeOf = (openId, clientId = CLIENT_ID) => "sha256:" +
  createHash("sha256").update(JSON.stringify([clientId, openId])).digest("hex");
const SCOPE = scopeOf(OPEN_ID);
const OTHER_OPEN_ID = "wbuser_synth_0002";
const MERCHANT = "mkt_synthetic_merchant_1";
const CATALOG = "https://catalog.test";
const CALLBACK_ORIGIN = "https://connector.workbuddy.test";
const CALLBACK_PATH = "/opening/callback";
const CONNECTOR_TOKEN = "kct_synthetic_connector_token_0001";
const SHOP = "合成商店";
const PROOF_PURPOSE = "kiwi.workbuddy-account.v1";
const PROOF_FIELDS = [
  "purpose", "audience", "account_scope", "merchant_id", "request_id", "issued_at", "expires_at",
];

// Minimal verifiable cloud package (same shape as the existing opening
// fixtures).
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

// Synthetic Catalog + WorkBuddy platform with the account-proof extension.
// options.proofMode switches exactly one fault in the proof the provider emits.
function setup(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "kiwi-wb-account-proof-"));
  scratch.push(root);
  const privateDir = join(root, "private");
  mkdirSync(privateDir, { mode: 0o700 });
  const { releaseDir, artifact } = makeRelease(root);
  // The trusted host key pair (KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX side)
  // and a distinct Catalog issuer key that must never sign account proofs.
  const hostKey = makeHostKey();
  const catalogIssuerKey = makeHostKey();
  const nowSec = () => Math.floor(Date.now() / 1000);
  const state = {
    scope: SCOPE,
    browserMerchant: MERCHANT,
    exchangeMerchant: MERCHANT,
    requests: new Map(),
    issuedTokens: new Map(),
    opening: null,
    reserved: false,
    bindings: [],
    lastProof: null,
    counts: {
      createRequest: 0, approve: 0, exchange: 0, serviceStatus: 0, browserMe: 0,
      openingCreate: 0, openingGet: 0, reserve: 0, review: 0, login: 0,
    },
    lastLogin: null, lastReviewUrl: null, lastReserve: null, lastOpeningPost: null,
  };
  const vault = { custody: null, credential: null };
  const ok = (body) => ({ status: 200, ok: true, redirected: false, url: "",
    text: async () => JSON.stringify(body), json: async () => body });
  const denied = (status) => ({ status, ok: false, text: async () => "{}" });

  const serviceStatusView = () => {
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

  // Machine connector transport.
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
          access_token: token, scope: "catalog:read catalog:write",
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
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

  // Store-opening account proof validation, mirroring the real endpoint
  // (catalog services/opening_accounts.py verify_identity): exact envelope and
  // proof field sets, canonical HTTPS origin audience, lowercase hex forms,
  // exact integer time types, 0 < window <= 300 with issued <= now < expires,
  // trusted host key distinct from the Catalog issuer key, Ed25519 over the
  // canonical bytes.
  function verifyWorkbuddyIdentity(identity, body, merchantId, accountScope) {
    if (hostKey.publicKeyHex === catalogIssuerKey.publicKeyHex) return "KEY_REUSED";
    const proof = identity?.proof;
    const signature = identity?.signature;
    if (identity === null || typeof identity !== "object" || Array.isArray(identity)) return "IDENTITY_SHAPE";
    if (!proof || typeof proof !== "object" || Array.isArray(proof)) return "PROOF_SHAPE";
    if (Object.keys(identity).sort().join(",") !== "proof,signature") return "IDENTITY_FIELDS";
    if (Object.keys(proof).sort().join(",") !== PROOF_FIELDS.sort().join(",")) return "PROOF_FIELDS";
    if (proof.purpose !== PROOF_PURPOSE) return "PROOF_PURPOSE";
    if (proof.audience !== CATALOG) return "PROOF_AUDIENCE";
    if (!/^sha256:[a-f0-9]{64}$/.test(proof.account_scope)) return "PROOF_SCOPE_FORM";
    if (proof.account_scope !== accountScope) return "PROOF_SCOPE";
    if (proof.merchant_id !== merchantId) return "PROOF_MERCHANT";
    if (proof.request_id !== body.request_id) return "PROOF_REQUEST_ID";
    if (!Number.isSafeInteger(proof.issued_at) || !Number.isSafeInteger(proof.expires_at)) return "PROOF_TIME_TYPE";
    const window = proof.expires_at - proof.issued_at;
    const now = nowSec();
    if (!(window > 0 && window <= 300) || !(proof.issued_at <= now && now < proof.expires_at))
      return "PROOF_WINDOW";
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) return "PROOF_SIGNATURE_FORM";
    let verified = false;
    try {
      verified = cryptoVerify(
        null,
        Buffer.from(canonicalize(proof), "utf8"),
        hostKey.publicKey,
        Buffer.from(signature, "hex"),
      );
    } catch {
      verified = false;
    }
    return verified ? null : "PROOF_SIGNATURE";
  }

  // Same-browser owner transport: account verification AND the original
  // store-opening request go through this ONE channel.
  const ownerFetch = async (url, init = {}) => {
    const path = url.slice(CATALOG.length);
    if (init.method === "GET" && path === "/v1/accounts/me") {
      state.counts.browserMe++;
      return ok({ ok: true, merchant_id: state.browserMerchant });
    }
    const base = "/v1/accounts/store-openings";
    if (init.method === "POST" && path === base) {
      state.counts.openingCreate++;
      const body = JSON.parse(init.body);
      state.lastOpeningPost = { body, raw: init.body };
      const identity = body.workbuddy_identity;
      if (identity !== undefined) {
        const failure = verifyWorkbuddyIdentity(identity, body, state.browserMerchant, state.scope);
        if (failure) {
          state.lastProof = { rejected: failure };
          return denied(422);
        }
        state.lastProof = { accepted: true };
      }
      const opening_id = "opn_" + hex(16);
      const bound = identity !== undefined;
      // Mirror of opening_center._intent: only the opaque, host-verified
      // account scope enters the stable intent (and hence its digest); the
      // proof signature and timestamps never do.
      const intent = { purpose: "kiwi.opening-intent.v1", request_id: body.request_id,
        profile: body.profile, ...(body.batch ? { batch: body.batch } : {}),
        ...(bound ? { workbuddy_account_scope: state.scope } : {}) };
      const intent_digest = hash(intent);
      if (bound) state.bindings.push({ account_scope: state.scope, merchant_id: MERCHANT, opening_id });
      const opening = {
        opening_id, merchant_id: MERCHANT,
        request_ref: hash(["kiwi.opening-request.v1", MERCHANT, body.request_id]),
        actions: ["runtime:bind", "card:publish", "heartbeat"],
        status: "awaiting_consent", profile: body.profile, batch: body.batch ?? null,
        intent_digest, consent_expires_at: Math.floor(Date.now() / 1000) + 1800,
      };
      opening.opening_ref = hash(["kiwi.opening-resume.v1", MERCHANT, opening_id, intent_digest]);
      if (bound) {
        // New-binding mode re-read: ONLY one extra field — the verified
        // account scope itself (opening_center.py), never a re-hash.
        opening.workbuddy_account_ref = state.scope;
      }
      state.opening = opening;
      return ok({ ...opening });
    }
    if (init.method === "GET" && path.startsWith(base)) {
      state.counts.openingGet++;
      const id = path === base + "/current" ? state.opening?.opening_id : path.slice(base.length + 1);
      if (!state.opening || state.opening.opening_id !== id) return denied(404);
      return ok({ ...state.opening });
    }
    return denied(404);
  };

  const approve = (requestId) => {
    state.counts.approve++;
    const record = state.requests.get(requestId);
    record.code = "cde_" + hex(16);
    return record.return_url + "&request_id=" + requestId + "&code=" + record.code;
  };
  const presentConnectorLogin = async (view) => {
    state.counts.login++;
    state.lastLogin = { ...view };
    return true;
  };
  const awaitConnectorReply = async (request) => ({
    enrollmentRef: request.enrollmentRef,
    callbackUrl: approve(request.requestId),
  });
  const presentReview = async (url) => {
    state.counts.review++;
    state.lastReviewUrl = url;
    if (state.opening) state.opening.status = "awaiting_deployment";
    return true;
  };

  const pages = () => {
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

  // The trusted host's machine-specific temporary proof provider. Default
  // mode signs a strictly conforming proof with the host key; every proofMode
  // injects exactly one defect. The provider signs with the HOST key, never
  // with any Catalog issuer key.
  const proofProvider = async (context) => {
    const issued = nowSec();
    let accountScope = typeof context?.accountScope === "string" ? context.accountScope : state.scope;
    let merchantId = typeof context?.merchantId === "string" ? context.merchantId : MERCHANT;
    let requestId = typeof context?.requestId === "string" ? context.requestId : "";
    let audience = CATALOG;
    let purpose = PROOF_PURPOSE;
    let signer = hostKey;
    switch (options.proofMode) {
      case "scope-mismatch": accountScope = scopeOf(OTHER_OPEN_ID); break;
      case "foreign-key": signer = makeHostKey(); break;
      case "issuer-key": signer = catalogIssuerKey; break;
      case "window-301": break;
      case "past-proof":
        return {
          proof: { purpose, audience, account_scope: accountScope, merchant_id: merchantId,
            request_id: requestId, issued_at: issued - 600, expires_at: issued - 300 },
          signature: hostKey.sign({ purpose, audience, account_scope: accountScope,
            merchant_id: merchantId, request_id: requestId, issued_at: issued - 600,
            expires_at: issued - 300 }),
        };
      case "wrong-purpose": purpose = "kiwi.catalog-opening.v1"; break;
      case "wrong-audience": audience = "https://other.test"; break;
      case "request-id-mismatch": requestId = "r" + requestId.slice(1); break;
      case "uppercase-signature": break;
      case undefined: break;
      default: throw new Error("unknown proofMode " + String(options.proofMode));
    }
    const window = options.proofMode === "window-301" ? 301 : 240;
    const expires = issued + window;
    const proof = { purpose, audience, account_scope: accountScope, merchant_id: merchantId,
      request_id: requestId, issued_at: issued, expires_at: expires };
    const signature = signer.sign(proof);
    return { proof, signature: options.proofMode === "uppercase-signature"
      ? signature.toUpperCase() : signature };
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
    workbuddyAccountProof: proofProvider,
    ...(options.enrollmentTimeoutMs ? { enrollmentTimeoutMs: options.enrollmentTimeoutMs } : {}),
  };
  const inventory = createConnectedPlatformInventory({
    currentAccount: async () => state.scope,
    readPage: async () => pages()[0],
    originalApplication,
    ...bridge,
  });
  const host = createConnectedOpeningHost({
    host: {
      privateDir,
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
  });
  return { host, inventory, state, vault, privateDir, hostKey, catalogIssuerKey, ownerFetch };
}

test("开店请求由桥接携带 workbuddy_identity：字段、窗宽、验签、scope 与首确认绑定", async () => {
  const f = setup();
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });

  const c = f.state.counts;
  assert.equal(c.createRequest, 1);
  assert.equal(c.exchange, 1);
  assert.equal(c.openingCreate, 1);
  assert.equal(c.reserve, 1);

  // The bridge itself attached the identity to the original application POST.
  const post = f.state.lastOpeningPost;
  assert.ok(post, "原始开店 POST 必须发生");
  const body = post.body;
  assert.match(body.request_id, /^[A-Za-z0-9_-]{16,96}$/);
  const identity = body.workbuddy_identity;
  assert.ok(identity && typeof identity === "object" && !Array.isArray(identity));
  assert.deepEqual(Object.keys(identity).sort(), ["proof", "signature"]);
  const proof = identity.proof;
  assert.deepEqual(Object.keys(proof).sort(), [...PROOF_FIELDS].sort());
  assert.equal(proof.purpose, PROOF_PURPOSE);
  assert.equal(proof.audience, CATALOG);
  // Account scope equals the unified fixed-app-client derivation for the
  // current account — clientId+open_id, no session or device component.
  assert.equal(proof.account_scope, SCOPE);
  assert.equal(proof.account_scope, scopeOf(OPEN_ID, CLIENT_ID));
  assert.notEqual(proof.account_scope, scopeOf(OTHER_OPEN_ID));
  assert.equal(proof.merchant_id, MERCHANT);
  assert.equal(proof.request_id, body.request_id);
  assert.equal(Number.isSafeInteger(proof.issued_at), true);
  assert.equal(Number.isSafeInteger(proof.expires_at), true);
  const window = proof.expires_at - proof.issued_at;
  assert.ok(window > 0 && window <= 300, `窗宽 ${window}s 必须不超过 300s`);
  assert.ok(proof.expires_at > Math.floor(Date.now() / 1000));
  assert.match(identity.signature, /^[0-9a-f]{128}$/);
  // Signature verifies ONLY against the trusted host public key over the
  // canonical bytes, never against the Catalog issuer key.
  assert.equal(cryptoVerify(null, Buffer.from(canonicalize(proof), "utf8"),
    f.hostKey.publicKey, Buffer.from(identity.signature, "hex")), true);
  assert.equal(cryptoVerify(null, Buffer.from(canonicalize(proof), "utf8"),
    f.catalogIssuerKey.publicKey, Buffer.from(identity.signature, "hex")), false);
  assert.notEqual(f.hostKey.publicKeyHex, f.catalogIssuerKey.publicKeyHex);
  // No original open_id, one-time code or key material may enter the request.
  assert.equal(post.raw.includes(OPEN_ID), false);
  assert.equal(post.raw.includes("PRIVATE KEY"), false);
  assert.equal(post.raw.includes(f.hostKey.publicKeyHex), false);
  const oneTimeCode = [...f.state.requests.values()][0].code;
  assert.ok(oneTimeCode);
  assert.equal(post.raw.includes(oneTimeCode), false);

  // The synthetic Catalog bound the account at first confirmation, exactly once.
  assert.equal(f.state.lastProof.accepted, true);
  assert.equal(f.state.bindings.length, 1);
  assert.deepEqual(f.state.bindings[0],
    { account_scope: SCOPE, merchant_id: MERCHANT, opening_id: f.state.opening.opening_id });

  // New-binding re-read adds ONLY workbuddy_account_ref — the verified
  // account scope itself, never a re-hash; the second flow run reads it back
  // and still stops closed without creating or reserving again.
  assert.match(f.state.opening.workbuddy_account_ref, /^sha256:[0-9a-f]{64}$/);
  assert.equal(f.state.opening.workbuddy_account_ref, SCOPE);
  const before = { ...f.state.counts };
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  const c2 = f.state.counts;
  assert.equal(c2.openingCreate, before.openingCreate);
  assert.equal(c2.reserve, before.reserve);
  assert.equal(c2.exchange, before.exchange);
  assert.ok(c2.openingGet > before.openingGet);
  assert.equal(f.state.bindings.length, 1);
  // The opening profile remains untouched by the identity extension.
  assert.equal(f.state.opening.profile.name, SHOP);
  assert.equal(f.state.opening.batch, null);
});

test("旧模式开店无 workbuddy_account_ref；新模式仅多该字段", async () => {
  // Old-mode requests (no workbuddy_identity) must never grow the new field,
  // and the new-binding mode adds ONLY that one field to the re-read. Exercised
  // directly against the synthetic endpoint's contract through the same owner
  // channel the bridge uses.
  const fresh = setup();
  const draft = {
    request_id: "qa-old-mode-" + hex(12),
    profile: { name: SHOP, organization: SHOP, version: "1.0.0",
      description: "旧模式资料" },
  };
  const oldView = await (await fresh.ownerFetch(CATALOG + "/v1/accounts/store-openings", {
    method: "POST", body: JSON.stringify(draft),
  })).json();
  assert.match(oldView.opening_id, /^opn_[A-Za-z0-9_-]{32}$/);
  assert.equal("workbuddy_account_ref" in oldView, false, "旧单不得出现 workbuddy_account_ref");
  assert.equal(fresh.state.bindings.length, 0);
  // Same draft WITH a conforming identity: only workbuddy_account_ref is added.
  const issued = Math.floor(Date.now() / 1000);
  const proof = { purpose: PROOF_PURPOSE, audience: CATALOG, account_scope: fresh.state.scope,
    merchant_id: MERCHANT, request_id: draft.request_id, issued_at: issued, expires_at: issued + 240 };
  const newView = await (await fresh.ownerFetch(CATALOG + "/v1/accounts/store-openings", {
    method: "POST", body: JSON.stringify({ ...draft,
      workbuddy_identity: { proof, signature: fresh.hostKey.sign(proof) } }),
  })).json();
  assert.match(newView.workbuddy_account_ref, /^sha256:[0-9a-f]{64}$/);
  assert.equal(fresh.state.bindings.length, 1);
  // The new-binding re-read (GET) keeps every original field and appends only
  // the account digest field.
  const reRead = await (await fresh.ownerFetch(
    CATALOG + "/v1/accounts/store-openings/" + newView.opening_id, { method: "GET" })).json();
  assert.deepEqual(Object.keys(reRead).sort(), Object.keys(newView).sort());
  assert.deepEqual(Object.keys(newView).filter((key) => !(key in oldView)).sort(),
    ["workbuddy_account_ref"]);
  assert.equal(newView.workbuddy_account_ref, fresh.state.scope);
  // Only the opaque account scope enters the stable intent digest: the
  // new-mode digest gains exactly the scope term, and neither the proof
  // signature nor its timestamps ever appear in it.
  const baseIntent = { purpose: "kiwi.opening-intent.v1", request_id: draft.request_id,
    profile: draft.profile };
  assert.equal(oldView.intent_digest, hash(baseIntent));
  assert.equal(newView.intent_digest,
    hash({ ...baseIntent, workbuddy_account_scope: fresh.state.scope }));
  assert.equal(newView.intent_digest, reRead.intent_digest);
  assert.notEqual(newView.intent_digest, oldView.intent_digest);
});

test("证明 scope 与 currentAccount 不一致时流程关死：不绑定、不预留", async () => {
  const f = setup({ proofMode: "scope-mismatch" });
  const result = await f.host.openCatalogStore({ storeName: SHOP });
  assert.equal(result.status, "blocked");
  assert.equal(f.state.counts.reserve, 0);
  assert.equal(f.state.bindings.length, 0);
  assert.equal(f.vault.credential === null && f.vault.custody === null, false,
    "登录兑换本身可以完成，但开店必须被拒");
  assert.ok(f.state.counts.openingGet === 0 || f.state.lastProof?.rejected,
    "POST 未通过账号证明校验");
});

test("窗宽超限、过期证明、外部密钥与 issuer 密钥签名都被目录端拒绝", async () => {
  for (const mode of ["window-301", "past-proof", "foreign-key", "issuer-key"]) {
    const f = setup({ proofMode: mode });
    const result = await f.host.openCatalogStore({ storeName: SHOP });
    assert.equal(result.status, "blocked", mode);
    assert.equal(f.state.lastProof?.rejected !== undefined || f.state.lastOpeningPost === null,
      true, mode);
    if (f.state.lastOpeningPost) assert.equal(f.state.lastOpeningPost.body.workbuddy_identity !== undefined,
      true, mode);
    assert.equal(f.state.counts.reserve, 0, mode);
    assert.equal(f.state.bindings.length, 0, mode);
  }
});

test("用途、受众、request_id 绑定与大小写签名同样拒绝", async () => {
  for (const mode of ["wrong-purpose", "wrong-audience", "request-id-mismatch", "uppercase-signature"]) {
    const f = setup({ proofMode: mode });
    const result = await f.host.openCatalogStore({ storeName: SHOP });
    assert.equal(result.status, "blocked", mode);
    assert.equal(f.state.counts.reserve, 0, mode);
    assert.equal(f.state.bindings.length, 0, mode);
  }
});

test("同一账号第二次流程读回已确认原单：不重复创建、不重复绑定、证明只发一次", async () => {
  const f = setup();
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  assert.equal(f.state.counts.openingCreate, 1);
  assert.equal(f.state.bindings.length, 1);
  const first = f.state.lastOpeningPost.body.workbuddy_identity;
  assert.ok(first);
  // Same account, same identity: the second pass re-reads the confirmed
  // original (carrying workbuddy_account_ref) and must not POST, rebind,
  // re-reserve or re-sign a proof.
  const before = { ...f.state.counts };
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  assert.equal(f.state.counts.openingCreate, before.openingCreate);
  assert.equal(f.state.counts.reserve, before.reserve);
  assert.equal(f.state.bindings.length, 1);
  assert.equal(f.state.bindings[0].opening_id, f.state.opening.opening_id);
  assert.equal(f.state.opening.workbuddy_account_ref, f.state.scope);
});

test("工作门户账号 scope 只由固定客户端与 open_id 决定，与会话设备无关", async () => {
  // Derivation contract: sha256(JSON.stringify([clientId, open_id])).
  assert.equal(scopeOf(OPEN_ID), scopeOf(OPEN_ID));
  assert.notEqual(scopeOf(OPEN_ID), scopeOf(OTHER_OPEN_ID));
  assert.notEqual(scopeOf(OPEN_ID), scopeOf(OPEN_ID, "wb-fixed-client-0002"));
  // The full connected flow ran with exactly that scope and its proof carried
  // it — re-checked on a fresh fixture through the inventory projection.
  const f = setup();
  assert.deepEqual(await f.inventory.verifiedAccountStores(), {
    accountScope: SCOPE,
    storeInventory: { scope: "account", complete: true, accountScope: SCOPE, existingStores: 0 },
  });
  assert.deepEqual(await f.host.openCatalogStore({ storeName: SHOP }),
    { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  assert.equal(f.state.lastOpeningPost.body.workbuddy_identity.proof.account_scope, SCOPE);
  assert.equal(f.state.bindings[0].account_scope, SCOPE);
});
