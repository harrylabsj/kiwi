import { accountApplications } from "./opening-inventory.mjs";
/** Private connector-identity bridge. Wires the real kiwi-catalog connector
 * identity protocol (POST /v1/connector-identity/requests + /exchange, schema
 * v31/v32; contract mirror of src/discovery/catalog-source/connector-identity.ts)
 * and the real authenticated service-status read (GET /v1/accounts/me/service-status;
 * contract mirror of src/merchant-gateway/catalog-publications.ts MerchantServiceStatus)
 * into createOpeningHost's catalogIdentity / presentIdentityEnrollment providers and
 * createPlatformInventory's lookupCatalog. This module runs only inside the trusted
 * host process: the conversation can never obtain a login URL, callback URL, request
 * id, connector token or merchant credential from anything it returns. It opens no
 * local network port; the callback reply arrives through a host-supplied channel.
 *
 * Fail-closed: a deny, duplicate, cross-session or wrong-account outcome stops the
 * flow. Custody and the merchant credential are written only after the exchanged
 * identity has been independently verified twice — against a fresh service-status
 * read with the new credential AND against the live browser owner session
 * (ownerFetch GET /v1/accounts/me, answered by the host with the minimal
 * {ok, merchant_id} projection only — raw content never reaches this layer) — and
 * the custody record is written last so custody-without-credential can never exist.
 * Null custody with an existing merchant credential is a half-written record and
 * hard-stops instead of being overwritten. Only an explicit null custody means
 * "no identity yet": undefined, a read failure or a half-written record is a hard
 * stop that keeps the original record. The identity login URL is strictly the real
 * Catalog query form {origin}/portal/connect?request_id=creq_<32>; a path-form
 * /portal/connect/<id> is rejected. The owner transport handed to the opening
 * session re-verifies the live browser merchant and account scope immediately
 * before the original application POST. Errors carry stable codes only; no URL,
 * callback value, token or code ever enters a message or return value. */
import { deploymentArchiveReader, ownerDirectory, ownerEnvironment, signedOperation, verifyStoreOwner } from "./store-owner.mjs";
import { KeyObject, randomBytes } from "node:crypto";
// Cycle is safe: both modules only reference each other inside functions.
import { createOpeningHost, createPlatformInventory } from "./opening-host.mjs";

const digest = (value) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const bearerId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const requestId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{16,96}$/.test(value);
// Real Catalog connector request id: "creq_" + base64url(token_urlsafe(24)) — 32
// characters after the prefix. The canonical identity login URL is therefore
// {origin}/portal/connect?request_id=creq_...  A path-form /portal/connect/<id>
// is NOT an identity login page and is rejected everywhere below.
const connectorRequestId = (value) =>
  typeof value === "string" && /^creq_[A-Za-z0-9_-]{32}$/.test(value);

class BridgeError extends Error {}
function requireBridge(condition, code) {
  if (!condition) throw new BridgeError(code);
}

function httpsOrigin(value, code) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new BridgeError(code);
  }
  requireBridge(
    url.protocol === "https:" && url.origin === value && url.pathname === "/" &&
      !url.username && !url.password && !url.search && !url.hash,
    code,
  );
  return url.origin;
}

function str(record, field, code) {
  const value = record?.[field];
  requireBridge(typeof value === "string" && value.trim() !== "", code);
  return value;
}
function optStr(record, field) {
  return typeof record?.[field] === "string" ? record[field] : "";
}
function obj(value, code) {
  requireBridge(value !== null && typeof value === "object" && !Array.isArray(value), code);
  return value;
}

async function jsonCall({ url, method, token, body, fetchImpl, timeoutMs }) {
  requireBridge(typeof fetchImpl === "function", "CONNECTOR_UNAVAILABLE");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let text;
  try {
    try {
      response = await fetchImpl(url, {
        method,
        // Outbound hardening identical to the existing catalog clients: never
        // follow redirects (an unvalidated 3xx target could carry credentials).
        redirect: "manual",
        signal: controller.signal,
        headers: {
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(token !== undefined ? { authorization: "Bearer " + token } : {}),
          "user-agent": "kiwi-connector/1.0.0",
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new BridgeError("CONNECTOR_REQUEST_FAILED");
    }
    if (response.status >= 300 && response.status < 400) throw new BridgeError("CONNECTOR_REQUEST_FAILED");
    if (response.status === 401 || response.status === 403)
      throw new BridgeError("CONNECTOR_CREDENTIAL_REJECTED");
    if (!response.ok) throw new BridgeError("CONNECTOR_REQUEST_FAILED");
    text = await response.text();
  } finally {
    clearTimeout(timer);
  }
  requireBridge(typeof text === "string" && text.length <= 1024 * 1024, "CONNECTOR_RESPONSE_INVALID");
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BridgeError("CONNECTOR_RESPONSE_INVALID");
  }
  requireBridge(raw !== null && typeof raw === "object" && !Array.isArray(raw) && raw.ok === true,
    "CONNECTOR_RESPONSE_INVALID");
  return raw;
}

/** Protocol-compatible mirror of CatalogConnectorIdentityClient.createRequest/exchange. */
export function createConnectorIdentityClient({ baseUrl, connectorToken, fetchImpl, timeoutMs = 15000,
  clientLabel }) {
  const origin = httpsOrigin(baseUrl, "CONNECTOR_UNAVAILABLE");
  requireBridge(typeof connectorToken === "string" && connectorToken.trim() !== "",
    "CONNECTOR_UNAVAILABLE");
  return {
    async createRequest({ returnUrl }) {
      let parsed;
      try {
        parsed = new URL(returnUrl);
      } catch {
        throw new BridgeError("CONNECTOR_RESPONSE_INVALID");
      }
      requireBridge(parsed.protocol === "https:" && !parsed.username && !parsed.password,
        "CONNECTOR_RESPONSE_INVALID");
      const envelope = await jsonCall({
        url: origin + "/v1/connector-identity/requests",
        method: "POST",
        token: connectorToken,
        body: { return_url: returnUrl, ...(clientLabel !== undefined ? { client_label: clientLabel } : {}) },
        fetchImpl,
        timeoutMs,
      });
      const request = obj(envelope.request, "CONNECTOR_RESPONSE_INVALID");
      requireBridge(connectorRequestId(str(request, "request_id", "CONNECTOR_RESPONSE_INVALID")),
        "CONNECTOR_RESPONSE_INVALID");
      const loginUrl = str(envelope, "login_url", "CONNECTOR_RESPONSE_INVALID");
      let login;
      try {
        login = new URL(loginUrl);
      } catch {
        throw new BridgeError("CONNECTOR_RESPONSE_INVALID");
      }
      requireBridge(login.protocol === "https:" || login.protocol === "http:", "CONNECTOR_RESPONSE_INVALID");
      return Object.freeze({
        requestId: str(request, "request_id", "CONNECTOR_RESPONSE_INVALID"),
        loginUrl,
        expiresAt: str(request, "expires_at", "CONNECTOR_RESPONSE_INVALID"),
      });
    },
    async exchange({ requestId: id, code }) {
      requireBridge(typeof id === "string" && id.length > 0 && typeof code === "string" && code.length > 0,
        "CONNECTOR_RESPONSE_INVALID");
      const envelope = await jsonCall({
        url: origin + "/v1/connector-identity/exchange",
        method: "POST",
        token: connectorToken,
        body: { request_id: id, code },
        fetchImpl,
        timeoutMs,
      });
      const identity = obj(envelope.identity, "CONNECTOR_RESPONSE_INVALID");
      const credential = obj(envelope.credential, "CONNECTOR_RESPONSE_INVALID");
      return Object.freeze({
        merchantId: str(identity, "merchant_id", "CONNECTOR_RESPONSE_INVALID"),
        merchantName: typeof identity.merchant_name === "string" ? identity.merchant_name : "",
        credential: Object.freeze({
          accessToken: str(credential, "access_token", "CONNECTOR_RESPONSE_INVALID"),
          scope: typeof credential.scope === "string" ? credential.scope : "",
          expiresAt: str(credential, "expires_at", "CONNECTOR_RESPONSE_INVALID"),
        }),
      });
    },
  };
}

/** Protocol-compatible mirror of MerchantPublicationClient.fetchServiceStatus. */
export function createServiceStatusReader({ baseUrl, fetchImpl, timeoutMs = 15000 }) {
  const origin = httpsOrigin(baseUrl, "CONNECTOR_UNAVAILABLE");
  async function read(token) {
    const body = await jsonCall({
      url: origin + "/v1/accounts/me/service-status",
      method: "GET",
      token,
      fetchImpl,
      timeoutMs,
    });
    const code = "SERVICE_STATUS_INVALID";
    const account = obj(body.account, code);
    const onboarding = obj(body.onboarding, code);
    const card = obj(body.card, code);
    const presence = obj(body.presence, code);
    const listings = obj(body.listings, code);
    const onboardingStatuses = new Set([
      "not_started", "awaiting_merchant_confirmation", "binding", "published", "paused", "failed",
    ]);
    const presenceStates = new Set(["fresh", "stale", "unknown"]);
    const status = optStr(onboarding, "status");
    const presenceState = optStr(presence, "state");
    const used = listings.used;
    const total = listings.total;
    requireBridge(
      optStr(account, "merchant_id") !== "" &&
        typeof account.email_verified === "boolean" &&
        onboardingStatuses.has(status) &&
        presenceStates.has(presenceState) &&
        typeof card.published === "boolean" &&
        typeof used === "number" && Number.isSafeInteger(used) && used >= 0 &&
        typeof total === "number" && Number.isSafeInteger(total) && total >= 0 &&
        (typeof listings.plan === "string" || listings.plan === null) &&
        (listings.plan_label === undefined || typeof listings.plan_label === "string" ||
          listings.plan_label === null),
      code,
    );
    const authorizationUrl = optStr(onboarding, "authorization_url");
    if (authorizationUrl !== "") {
      let parsed;
      try {
        parsed = new URL(authorizationUrl);
      } catch {
        throw new BridgeError(code);
      }
      requireBridge(
        parsed.origin === origin &&
          parsed.pathname === "/portal/connect" &&
          parsed.username === "" && parsed.password === "" && parsed.hash === "" &&
          [...parsed.searchParams.keys()].length === 1 &&
          connectorRequestId(parsed.searchParams.get("request_id") ?? ""),
        code,
      );
    }
    const first = {};
    if (body.first_product !== undefined) {
      const progress = obj(body.first_product, code);
      for (const key of ["started_at", "saved_at", "published_at", "found_at", "received_at", "customer_at"]) {
        const value = progress[key];
        if (value === null || (typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.+Z-]{8,30}$/.test(value) &&
          Number.isFinite(Date.parse(value))))
          first[key] = value;
      }
    }
    const state = body.catalog_store_state;
    const modern = state !== undefined;
    const reference = body.opening_ref;
    requireBridge(
      !(reference !== undefined && (typeof reference !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(reference) || state !== "pending" ||
        account.email_verified !== true || status !== "not_started" || authorizationUrl !== "" ||
        optStr(onboarding, "expires_at") !== "" || card.published || optStr(card, "origin") !== "" ||
        used !== 0)),
      code,
    );
    const recoverable = state === "recoverable";
    const target = typeof card.agent_id === "string" && /^cagt_[a-zA-Z0-9_-]{1,90}$/.test(card.agent_id) &&
      account.email_verified === true && status === "published" && card.published === true;
    requireBridge(
      !((modern && (typeof state !== "string" ||
          !["unverified", "multiple", "pending", "history", "recoverable", "intent_only", "no_catalog_record"]
            .includes(state))) ||
        (recoverable && (!target || typeof card.binding_ref !== "string" ||
          !/^bound_[a-f0-9]{64}$/.test(card.binding_ref) || !Number.isSafeInteger(card.card_revision) ||
          card.card_revision < 1 || optStr(card, "origin") === "")) ||
        (!recoverable && (card.binding_ref !== undefined || card.card_revision !== undefined ||
          (modern && card.agent_id !== undefined))) ||
        ((state === "no_catalog_record" || state === "intent_only") &&
          (status !== "not_started" || card.published || used > 0 || authorizationUrl !== "" ||
            optStr(card, "origin") !== ""))),
      code,
    );
    return {
      ...(reference === undefined ? {} : { opening_ref: reference }),
      ...(modern ? { catalog_store_state: state } : {}),
      ...(body.first_product === undefined ? {} : { first_product: first }),
      account: { merchant_id: optStr(account, "merchant_id"), email_verified: account.email_verified },
      onboarding: { status, authorization_url: authorizationUrl, expires_at: optStr(onboarding, "expires_at") },
      card: {
        ...(target && (!modern || recoverable) ? { agent_id: card.agent_id } : {}),
        ...(recoverable
          ? { binding_ref: card.binding_ref, card_revision: card.card_revision }
          : {}),
        published: card.published,
        origin: modern && !recoverable ? "" : optStr(card, "origin"),
        verification_level: optStr(card, "verification_level"),
      },
      presence: { state: presenceState, last_seen_at: optStr(presence, "last_seen_at") },
      listings: {
        used,
        total,
        plan: listings.plan,
        ...(typeof listings.plan_label === "string"
          ? { plan_label: listings.plan_label }
          : listings.plan_label === null
            ? { plan_label: null }
            : {}),
      },
    };
  }
  return { read };
}

/** Everything the trusted host must supply for the real connector identity flow.
 * No field here is optional except the documented ones: a missing capability must
 * stop the flow, never degrade into a simulated enrollment. */
function createOpeningIdentityBridge(options) {
  const {
    catalogOrigin,
    connectorToken,
    callbackOrigin,
    callbackPath,
    ownerFetch,
    presentReview,
    presentConnectorLogin,
    awaitConnectorReply,
    readOpeningIdentityCustody,
    writeOpeningIdentityCustody,
    readOpeningMerchantCredential,
    writeOpeningMerchantCredential,
    accountScopeOf,
    // Optional trusted host callback for the WorkBuddy account-scope proof. When
    // configured it must be a function; it is handed through verbatim into
    // catalogSession(settings), which invokes it exactly once, immediately before
    // a new-opening POST, with {accountScope, merchantId, requestId, audience} and
    // sends the returned {proof, signature} as workbuddy_identity on that POST only.
    // It signs a separate-purpose proof verified against the trusted
    // KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX — never the Catalog issuer key — and
    // receives no open_id, code, token or credential. Unconfigured hosts keep the
    // legacy v1 behavior with no proof attached.
    workbuddyAccountProof,
    // Optional trusted host callback for the original-opening lookup after a
    // process restart. When configured it must be a no-argument function that
    // reads the original opening id from the trusted platform's own record — it
    // never accepts an application number from session parameters or merchant
    // input, and is not exposed to the conversation. Handed through verbatim
    // into the verified-identity catalogSession settings as readOriginalOpeningId.
    // Without it the read-only originalStatus query stops safely (no /current
    // fallback, no new opening POST).
    readOriginalOpeningId,
    fetchImpl,
    timeoutMs = 15000,
    enrollmentTimeoutMs = 30 * 60000,
    clientLabel = "kiwi-workbuddy-opening-host",
  } = options ?? {};  requireBridge(typeof catalogOrigin === "string", "CONNECTOR_UNAVAILABLE");
  // A missing or malformed timeoutMs must never reach AbortSignal.timeout — an
  // undefined default there becomes Math.max(1000, undefined) === NaN, which
  // fails opaquely at call time. Fixed here instead: bounded, always a number.
  requireBridge(
    Number.isFinite(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 5 * 60000,
    "CONNECTOR_UNAVAILABLE",
  );
  const origin = httpsOrigin(catalogOrigin, "CONNECTOR_UNAVAILABLE");
  requireBridge(
    typeof ownerFetch === "function" && typeof presentReview === "function" &&
      typeof presentConnectorLogin === "function" && typeof awaitConnectorReply === "function" &&
      typeof readOpeningIdentityCustody === "function" && typeof writeOpeningIdentityCustody === "function" &&
      typeof readOpeningMerchantCredential === "function" &&
      typeof writeOpeningMerchantCredential === "function" && typeof accountScopeOf === "function" &&
      (workbuddyAccountProof === undefined || typeof workbuddyAccountProof === "function") &&
      (readOriginalOpeningId === undefined || typeof readOriginalOpeningId === "function"),
    "HOST_VERIFICATION_REQUIRED",
  );
  const validatePath = (value, code) => {
    requireBridge(typeof value === "string" && value.startsWith("/") && !value.includes("..") &&
      !value.includes("//") &&
      /^\/[A-Za-z0-9/._-]*$/.test(value) && !value.includes("?") && !value.includes("#"), code);
    return value;
  };
  const callbackOriginFixed = httpsOrigin(callbackOrigin, "HOST_VERIFICATION_REQUIRED");
  const callbackPathFixed = validatePath(callbackPath, "HOST_VERIFICATION_REQUIRED");
  const callback = callbackOriginFixed + callbackPathFixed;
  const client = createConnectorIdentityClient({
    baseUrl: origin, connectorToken, fetchImpl, timeoutMs, clientLabel,
  });
  const status = createServiceStatusReader({ baseUrl: origin, fetchImpl, timeoutMs });

  async function currentAccountScope() {
    const raw = await accountScopeOf();
    const scope = typeof raw === "string" ? raw : raw?.accountScope;
    requireBridge(digest(scope), "ACCOUNT_STORES_UNVERIFIED");
    return scope;
  }

  // Bound any host-supplied wait: a hung reply channel can never suspend the
  // enrollment past the hard deadline.
  function withDeadline(promise, ms, code) {
    requireBridge(Number.isFinite(ms) && ms > 0, code);
    let timer;
    return Promise.race([
      Promise.resolve(promise),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new BridgeError(code)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  // Strict parse of the intercepted browser redirect. Requires the original HTTPS
  // callback origin and path, exactly the three parameters {state, code, request_id}
  // (no error field, nothing extra, one-time per attempt) with every value matching
  // this attempt. Returns only the exchange code; the URL itself is never returned.
  function parseConnectorCallbackReply(reply, expected) {
    const code = "IDENTITY_ENROLLMENT_INCOMPLETE";
    requireBridge(reply !== null && typeof reply === "object" && !Array.isArray(reply), code);
    requireBridge(reply.enrollmentRef === expected.enrollmentRef, code);
    const raw = reply.callbackUrl;
    requireBridge(typeof raw === "string" && raw.length > 0 && raw.length <= 2048, code);
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new BridgeError(code);
    }
    requireBridge(
      url.protocol === "https:" && url.origin === callbackOriginFixed &&
        url.pathname === callbackPathFixed && !url.username && !url.password && url.hash === "",
      code,
    );
    const names = [...url.searchParams.keys()];
    requireBridge(
      names.length === 3 && new Set(names).size === 3 &&
        ["state", "code", "request_id"].every((name) => names.includes(name)),
      code,
    );
    const value = url.searchParams.get.bind(url.searchParams);
    requireBridge(
      value("state") === expected.state && value("request_id") === expected.requestId &&
        /^[A-Za-z0-9._-]{8,512}$/.test(value("code") ?? ""),
      code,
    );
    return value("code");
  }

  // The exchanged merchant credential never substitutes for the browser. This read
  // goes through the same-browser owner transport (cookie session only — a bearer
  // token is never accepted here) and must name the same merchant right now.
  // GET /v1/accounts/me can return the account's plaintext token, so the host's
  // ownerFetch MUST answer this one GET with the minimal projection {ok, merchant_id}
  // only. Anything else — the raw response, extra fields, or any field whose name
  // contains "token" — is refused before it can reach this layer, a log or the model.
  async function verifyBrowserMerchant(expectedMerchantId) {
    const code = "ACCOUNT_STORES_UNVERIFIED";
    const meUrl = origin + "/v1/accounts/me";
    let response;
    try {
      response = await ownerFetch(meUrl, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new BridgeError(code);
    }
    // ok on 200 without any redirect, and (when the transport reports one) on the
    // exact requested URL — never a silently rewritten or redirected target.
    requireBridge(
      response.status === 200 && !response.redirected &&
        (typeof response.url !== "string" || response.url === "" || response.url === meUrl),
      code,
    );
    const text = await response.text();
    requireBridge(typeof text === "string" && text.length > 0 && text.length <= 4096, code);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      throw new BridgeError(code);
    }
    const keys = body !== null && typeof body === "object" && !Array.isArray(body)
      ? Object.keys(body)
      : [];
    requireBridge(
      keys.length === 2 && keys.every((key) => key === "ok" || key === "merchant_id") &&
        !keys.some((key) => /token/i.test(key)) && body.ok === true &&
        typeof body.merchant_id === "string" && body.merchant_id === expectedMerchantId,
      code,
    );
    return true;
  }

  // The same-browser transport handed to the opening session. It only ever talks
  // to the fixed store-openings paths on the fixed origin, and only in the exact
  // shapes the catalog flow uses: GET on /v1/accounts/store-openings/current or
  // /v1/accounts/store-openings/opn_<32> (resume/re-review reads), and POST on
  // the collection path with a non-empty body (the original application). Any
  // other method, any sub-operation on an opening id, any extra query parameter
  // and any other address is refused. Immediately before the original
  // application POST it re-verifies the live browser merchant AND the current
  // account scope in that same instant — earlier checks are never reused, and a
  // browser session that has switched to another merchant or account cannot
  // drive the application creation. The response must be ok on the exact
  // request URL. Raw transport errors never propagate.
  function guardedOwnerFetch(accountScope, merchantId, allowAbsent=false) {
    return async (url, init = {}) => {
      const code = "ACCOUNT_STORES_UNVERIFIED";
      const openingReadPath =
        /^\/v1\/accounts\/store-openings\/(?:opn_[A-Za-z0-9_-]{32}|current)$/;
      let parsed;
      try {
        parsed = new URL(String(url));
      } catch {
        throw new BridgeError(code);
      }
      requireBridge(
        parsed.origin === origin && !parsed.username && !parsed.password &&
          parsed.search === "" && parsed.hash === "" &&
          ((parsed.pathname === "/v1/accounts/store-openings" &&
              init?.method === "POST" && init?.body !== undefined) ||
            (openingReadPath.test(parsed.pathname) && init?.method === "GET")),
        code,
      );
      if (parsed.pathname === "/v1/accounts/store-openings") {
        await verifyBrowserMerchant(merchantId);
        requireBridge((await currentAccountScope()) === accountScope, code);
      }
      let response;
      try {
        response = await ownerFetch(url, init);
      } catch {
        throw new BridgeError(code);
      }
      if (allowAbsent && response?.status===404 && response.redirected!==true &&
          (!response.url || response.url===url) && parsed.pathname==="/v1/accounts/store-openings/current" &&
          init.method==="GET") return {status:404};
      requireBridge(
        response !== null && typeof response === "object" && response.ok === true &&
          response.status === 200 && response.redirected !== true &&
          (typeof response.url !== "string" || response.url === "" || response.url === String(url)),
        code,
      );
      return response;
    };
  }

  // Per-call identity resolution. Returns the catalogSession settings only when the
  // custody record, the stored merchant credential and a fresh authenticated
  // service-status read all agree on the same merchant and the same current
  // WorkBuddy account scope. Any disagreement is a hard stop.
  async function resolveIdentity() {
    const custody = await readOpeningIdentityCustody();
    // Only an explicit null certifies "no verified identity yet". undefined, a read
    // failure or a half-written record is a hard stop — it must never be treated as
    // a fresh identity, and the original record is kept untouched.
    requireBridge(custody !== undefined, "OWNER_CUSTODY_REQUIRED");
    if (custody === null) return undefined;
    requireBridge(
      custody?.kind === "kiwi.opening-identity-custody.v1" && digest(custody.accountScope) &&
        bearerId(custody.merchantId) && requestId(custody.requestId),
      "OWNER_CUSTODY_REQUIRED",
    );
    const accountScope = await currentAccountScope();
    requireBridge(custody.accountScope === accountScope, "ACCOUNT_STORES_UNVERIFIED");
    const credential = await readOpeningMerchantCredential();
    requireBridge(
      credential !== null && credential !== undefined &&
        typeof credential.accessToken === "string" && credential.accessToken !== "" &&
        typeof credential.scope === "string" &&
        typeof credential.expiresAt === "string" &&
        credential.merchantId === custody.merchantId && credential.accountScope === custody.accountScope,
      "OWNER_CUSTODY_REQUIRED",
    );
    requireBridge(
      typeof credential.expiresAt === "string" && Number.isFinite(Date.parse(credential.expiresAt)) &&
        Date.parse(credential.expiresAt) > Date.now(),
      "CONNECTOR_CREDENTIAL_REJECTED",
    );
    const view = await status.read(credential.accessToken);
    requireBridge(
      view.account.merchant_id === custody.merchantId && view.account.email_verified === true,
      "ACCOUNT_STORES_UNVERIFIED",
    );
    // The stored merchant credential never substitutes for the browser owner: the
    // same merchant must be live in the owner browser session on every resolution,
    // including immediately before any application-creation call.
    await verifyBrowserMerchant(custody.merchantId);
    return { custody, accountScope, view };
  }

  // catalogIdentity() provider for createOpeningHost. null only certifies "no
  // verified identity yet" when nothing is in custody; a custody record that
  // cannot be verified throws instead of degrading to null.
  async function catalogIdentity(forManagement=false) {
    const resolved = await resolveIdentity();
    if (!resolved) return null;
    return {
      origin,
      requestId: resolved.custody.requestId,
      accountScope: resolved.accountScope,
      merchantId: resolved.custody.merchantId,
      ownerFetch: guardedOwnerFetch(resolved.accountScope, resolved.custody.merchantId,forManagement===true),
      ...(forManagement===true && resolved.view.catalog_store_state==="recoverable" ?
        {historicalCard:resolved.view.card} : {}),
      presentReview,
      ...(workbuddyAccountProof ? { workbuddyAccountProof } : {}),
      ...(readOriginalOpeningId ? { readOriginalOpeningId } : {}),
    };
  }

  // lookupCatalog() provider for createPlatformInventory. null is honored by the
  // inventory only on the declared, application-free read-only branch; older
  // catalogs that omit catalog_store_state cannot be interpreted and stop.
  async function lookupCatalog() {
    const resolved = await resolveIdentity();
    if (!resolved) return null;
    const { accountScope, view } = resolved;
    requireBridge(typeof view.catalog_store_state === "string", "ACCOUNT_STORES_UNVERIFIED");
    return {
      accountScope,
      ...(view.opening_ref !== undefined ? { opening_ref: view.opening_ref } : {}),
      catalog_store_state: view.catalog_store_state,
      account: { merchant_id: view.account.merchant_id, email_verified: view.account.email_verified },
    };
  }

  // presentIdentityEnrollment({accountScope, enrollmentRef}) for createOpeningHost.
  // One connector request per attempt, created here with a fresh random `state`
  // carried in the fixed return_url (Catalog preserves state through the redirect).
  // The trusted host intercepts the browser redirect and hands back the raw
  // {enrollmentRef, callbackUrl}; this bridge parses it strictly and its single
  // reply is consumed by exactly one exchange. The whole wait is bounded by
  // enrollmentTimeoutMs — a late reply can never be redeemed, written or restored,
  // and a hung reply channel cannot suspend the flow forever. Concurrent or
  // duplicate invocations of this same bridge are serialized, so a second callback
  // can never drive a second redemption. A second enrollment while custody exists,
  // a late/duplicate reply, a wrong-account exchange or an unverifiable identity
  // all stop without writing anything.
  let enrollmentChain = Promise.resolve();
  async function enroll({ accountScope, enrollmentRef }) {
    const attempt = async () => {
      requireBridge(digest(accountScope) && typeof enrollmentRef === "string" && enrollmentRef.length > 0,
        "ACCOUNT_STORES_UNVERIFIED");
      const deadline = Date.now() + enrollmentTimeoutMs;
      requireBridge(Number.isFinite(deadline) && deadline > Date.now(), "IDENTITY_ENROLLMENT_EXPIRED");
      const existing = await readOpeningIdentityCustody();
      // Only an explicit null means "no identity yet": undefined, a read failure or
      // a half-written custody record fails closed and keeps the original record.
      requireBridge(existing !== undefined, "OWNER_CUSTODY_REQUIRED");
      requireBridge(existing === null, "OWNER_CUSTODY_REQUIRED");
      // Null custody with a merchant credential already present is a half-written
      // record (credential written, custody lost or not yet written). Never overwrite
      // it with a new enrollment: stop and keep both records as they are.
      const preExistingCredential = await readOpeningMerchantCredential();
      requireBridge(
        preExistingCredential === null || preExistingCredential === undefined,
        "OWNER_CUSTODY_REQUIRED",
      );
      const state = randomBytes(32).toString("base64url");
      requireBridge(requestId(state), "IDENTITY_ENROLLMENT_INCOMPLETE");
      const request = await client.createRequest({ returnUrl: callback + "?state=" + state });
      requireBridge(Number.isFinite(Date.parse(request.expiresAt)) && Date.parse(request.expiresAt) > Date.now(),
        "IDENTITY_ENROLLMENT_EXPIRED");
      // Fixed HTTPS Catalog login page only: same origin, exactly the canonical
      // query form /portal/connect?request_id=<this request's creq_ id> — the
      // request_id parameter must be present exactly once, equal to this request,
      // and no other query parameter may exist. The path-form /portal/connect/<id>
      // is not an identity login page. No fragment, no embedded credentials. The
      // login URL is handed solely to the host presenter below, never to the
      // conversation.
      const login = new URL(request.loginUrl);
      requireBridge(
        login.protocol === "https:" && login.origin === origin && !login.username && !login.password &&
          login.pathname === "/portal/connect" &&
          [...login.searchParams.keys()].length === 1 &&
          login.searchParams.get("request_id") === request.requestId &&
          login.hash === "",
        "IDENTITY_ENROLLMENT_UNAVAILABLE",
      );
      // Before the fixed login URL is handed to the presenter at all, the account
      // scope must still be the original one right now — a session that has
      // switched accounts never sees this request's login page.
      requireBridge((await currentAccountScope()) === accountScope, "ACCOUNT_STORES_UNVERIFIED");
      // The presenter may itself wait on the browser: bound it by the earlier of
      // this attempt's remaining window and the Catalog request expiry, so a
      // hung presenter can neither suspend the flow nor outlive its request.
      const catalogExpiresAt = Date.parse(request.expiresAt);
      const presentWindowMs = Math.min(deadline - Date.now(), catalogExpiresAt - Date.now());
      requireBridge(presentWindowMs > 0, "IDENTITY_ENROLLMENT_EXPIRED");
      requireBridge(
        (await withDeadline(
          presentConnectorLogin(Object.freeze({
            enrollmentRef, requestId: request.requestId, loginUrl: request.loginUrl,
            returnUrl: callback + "?state=" + state, expiresAt: request.expiresAt,
          })),
          presentWindowMs,
          "IDENTITY_ENROLLMENT_EXPIRED",
        )) === true,
        "IDENTITY_ENROLLMENT_INCOMPLETE",
      );
      const reply = await withDeadline(
        awaitConnectorReply(Object.freeze({ enrollmentRef, requestId: request.requestId })),
        deadline - Date.now(),
        "IDENTITY_ENROLLMENT_EXPIRED",
      );
      const code = parseConnectorCallbackReply(reply, { enrollmentRef, requestId: request.requestId, state });
      // A reply that arrived after the window (or after the request expired) can
      // never be redeemed: re-checked immediately before the exchange.
      requireBridge(Date.now() < deadline, "IDENTITY_ENROLLMENT_EXPIRED");
      requireBridge(Date.parse(request.expiresAt) > Date.now(), "IDENTITY_ENROLLMENT_EXPIRED");
      // The original account, re-verified in the same instant as the exchange.
      requireBridge((await currentAccountScope()) === accountScope, "ACCOUNT_STORES_UNVERIFIED");
      // The reply is consumed by this single exchange: a replayed code for another
      // request cannot satisfy this pair, and a lost exchange can never be retried.
      const identity = await client.exchange({ requestId: request.requestId, code });
      requireBridge(bearerId(identity.merchantId), "IDENTITY_ENROLLMENT_INCOMPLETE");
      requireBridge(
        Number.isFinite(Date.parse(identity.credential.expiresAt)) &&
          Date.parse(identity.credential.expiresAt) > Date.now(),
        "IDENTITY_ENROLLMENT_EXPIRED",
      );
      // Independently obtain and verify the catalog account with the new
      // credential before anything is stored: same merchant id as exchanged and a
      // verified email. The connector token can never substitute for this check.
      const view = await status.read(identity.credential.accessToken);
      requireBridge(
        view.account.merchant_id === identity.merchantId && view.account.email_verified === true,
        "ACCOUNT_STORES_UNVERIFIED",
      );
      // The browser that just completed the login return must be the same merchant;
      // the exchanged identity alone never certifies the browser session.
      // Re-verified immediately before any persisted write: time and the original
      // account both, so nothing is stored on an expired window or a switched session.
      requireBridge(Date.now() < deadline, "IDENTITY_ENROLLMENT_EXPIRED");
      requireBridge(Date.parse(identity.credential.expiresAt) > Date.now(), "IDENTITY_ENROLLMENT_EXPIRED");
      await verifyBrowserMerchant(identity.merchantId);
      const scope = await currentAccountScope();
      requireBridge(scope === accountScope, "ACCOUNT_STORES_UNVERIFIED");
      const sessionRequestId = randomBytes(32).toString("base64url");
      requireBridge(requestId(sessionRequestId), "OWNER_CUSTODY_REQUIRED");
      requireBridge(
        (await writeOpeningMerchantCredential(Object.freeze({
          accessToken: identity.credential.accessToken,
          scope: identity.credential.scope,
          expiresAt: identity.credential.expiresAt,
          merchantId: identity.merchantId,
          accountScope: scope,
        }))) === true,
        "OWNER_CUSTODY_REQUIRED",
      );
      // Every persisted write is read back and matched field for field before the
      // flow proceeds; a half-write is a hard stop, never a new identity.
      const storedCredential = await readOpeningMerchantCredential();
      requireBridge(
        storedCredential !== null && typeof storedCredential === "object" &&
          storedCredential.accessToken === identity.credential.accessToken &&
          storedCredential.merchantId === identity.merchantId &&
          storedCredential.accountScope === scope,
        "OWNER_CUSTODY_REQUIRED",
      );
      const custodyRecord = Object.freeze({
        kind: "kiwi.opening-identity-custody.v1",
        accountScope: scope,
        merchantId: identity.merchantId,
        requestId: sessionRequestId,
        createdAt: new Date().toISOString(),
      });
      // Written last: custody-without-credential can never exist.
      requireBridge((await writeOpeningIdentityCustody(custodyRecord)) === true, "OWNER_CUSTODY_REQUIRED");
      const storedCustody = await readOpeningIdentityCustody();
      requireBridge(
        storedCustody !== null && typeof storedCustody === "object" &&
          storedCustody.kind === custodyRecord.kind &&
          storedCustody.accountScope === custodyRecord.accountScope &&
          storedCustody.merchantId === custodyRecord.merchantId &&
          storedCustody.requestId === custodyRecord.requestId,
        "OWNER_CUSTODY_REQUIRED",
      );
      return true;
    };
    // Serialize concurrent/duplicate invocations of this bridge: the loser re-reads
    // custody and stops, so a duplicate callback can never cause a second redemption.
    const run = enrollmentChain.then(attempt, attempt);
    enrollmentChain = run.catch(() => {});
    return run;
  }

  async function readDirectory() {
    const resolved=await resolveIdentity();
    return resolved ? {accountScope:resolved.accountScope, view:resolved.view} : null;
  }
  return { catalogIdentity, lookupCatalog, enroll, readDirectory };
}

/**
 * createConnectedOpeningHost(options) → the same opening API as
 * createOpeningHost, backed by the real Catalog connector identity protocol.
 *
 * options.host     — the existing createOpeningHost providers (verifiedAccountStores,
 *                    verifiedRelease/cloudSession, workspace, privateDir, desktopDir,
 *                    storeCredential, publishOriginal, authorizePublication,
 *                    verifiedApplication, verifiedDeployment, startAdapter, …).
 *                    A static catalogOpening must not be present (mutually exclusive).
 * options.catalogOrigin / connectorToken — fixed HTTPS Catalog origin and the host-held
 *                    connector machine credential (KIWI_CATALOG_CONNECTOR_TOKEN). Neither
 *                    value is ever returned to the conversation.
 * options.callbackOrigin / callbackPath — the one fixed callback origin+path registered
 *                    with the connector identity channel (double slashes, fragments and
 *                    extra parameters are rejected at construction).
 * options.ownerFetch / presentReview — the same-browser owner transport and the fixed
 *                    cookie-only owner confirmation page, as for static catalogOpening.
 *                    ownerFetch is also used for GET /v1/accounts/me: the live browser
 *                    merchant is re-verified after the login return and on every
 *                    identity resolution, before any application is created. Because
 *                    that endpoint can return the plaintext account token, the host's
 *                    ownerFetch MUST answer ONLY this GET with the minimal projection
 *                    {ok:true, merchant_id} — exactly those two fields, no token field,
 *                    no raw body; a larger response is refused before it can reach the
 *                    bridge, logs or the model. A bearer token is never accepted in
 *                    place of the cookie session. The transport handed to the opening
 *                    session is a guarded wrapper: it only reaches the fixed
 *                    /v1/accounts/store-openings paths on the fixed origin, re-verifies
 *                    the live browser merchant and the current account scope in the
 *                    same instant before the original application POST (earlier checks
 *                    are never reused), and requires an ok response on the exact URL.
 * options.presentConnectorLogin(view) — host presents the fixed Catalog login/registration
 *                    page for this one-time request; returns true once shown.
 * options.awaitConnectorReply({enrollmentRef, requestId}) — host-supplied reply channel.
 *                    Running the callback HTTP endpoint at callbackOrigin+callbackPath is
 *                    the external host's responsibility: it must intercept the browser
 *                    redirect and yield the RAW redirect as {enrollmentRef, callbackUrl}
 *                    for exactly this request id exactly once (one-time consumption).
 *                    The bridge parses the callback strictly (original origin+path, the
 *                    unique {state, code, request_id}, no error field, nothing extra,
 *                    bounded wait) and never returns the URL or code to the conversation.
 * options.readOpeningIdentityCustody / writeOpeningIdentityCustody — host vault for the
 *                    non-secret {accountScope, merchantId, requestId} custody record.
 * options.readOpeningMerchantCredential / writeOpeningMerchantCredential — host vault for
 *                    the exchanged merchant credential; read back only inside this process.
 * options.accountScopeOf — optional async source of the current verified account scope;
 *                    defaults to host.verifiedAccountStores().
 * options.workbuddyAccountProof — optional async trusted host callback
 *                    ({accountScope, merchantId, requestId, audience: origin}) =>
 *                    {proof, signature} for the new WorkBuddy account binding
 *                    (kiwi.workbuddy-account.v1, Ed25519 over canonical_bytes(proof),
 *                    verified server-side against the trusted
 *                    KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX). Passed through verbatim
 *                    into catalogSession(settings): it is invoked exactly once,
 *                    immediately before a new-opening POST, and the returned
 *                    {proof, signature} travels as workbuddy_identity on that POST body
 *                    only — never on confirmation reads. The callback must throw (and
 *                    the session then refuses to send or fall back) on any mismatch,
 *                    expiry, duplicate signature or missing signature. The identity
 *                    source is always the locally verified account scope and the
 *                    original merchant; chat parameters are never accepted, no open_id,
 *                    code, token or raw identity is passed in or kept. Not exposed as
 *                    a public MCP tool. Unconfigured hosts keep legacy v1 behavior.
 * options.readOriginalOpeningId — optional trusted host callback (must be a
 *                    no-argument function when present, else
 *                    HOST_VERIFICATION_REQUIRED at construction). Reads the
 *                    original opening id from the trusted platform's own record
 *                    and is handed through verbatim into the verified-identity
 *                    catalogSession settings only, for restoring an original
 *                    opening after a process restart. It never takes an
 *                    application number from session parameters or merchant
 *                    input and is not exposed to the conversation. Without it,
 *                    the read-only originalStatus query stops safely — it never
 *                    falls back to /current and never creates a new opening.
 * options.fetchImpl / timeoutMs / enrollmentTimeoutMs / clientLabel — transport knobs.
 *                    timeoutMs (default 15000, accepted range 1000–300000) bounds every
 *                    outbound call and the ownerFetch reads; a missing or out-of-range
 *                    value stops at construction (CONNECTOR_UNAVAILABLE), never reaching
 *                    AbortSignal.timeout as NaN. enrollmentTimeoutMs (default 30 minutes)
 *                    is a hard cap on the total wait for the login return; expired
 *                    replies and expired exchanged credentials both stop the flow
 *                    (IDENTITY_ENROLLMENT_EXPIRED).
 */
export function createConnectedOpeningHost(options) {
  const { host, accountScopeOf, ...rest } = options ?? {};
  requireBridge(host !== null && typeof host === "object" && !Array.isArray(host),
    "HOST_VERIFICATION_REQUIRED");
  requireBridge(!Object.hasOwn(host, "catalogOpening"), "HOST_VERIFICATION_REQUIRED");
  const bridge = createOpeningIdentityBridge({
    ...rest,
    accountScopeOf:
      accountScopeOf ??
      (async () => {
        const raw = await host.verifiedAccountStores();
        requireBridge(raw !== null && typeof raw === "object", "ACCOUNT_STORES_UNVERIFIED");
        return raw;
      }),
  });
  return createOpeningHost({
    ...host,
    catalogIdentity: bridge.catalogIdentity,
    presentIdentityEnrollment: bridge.enroll,
  });
}

/**
 * createConnectedPlatformInventory(options) → createPlatformInventory wired to the
 * same real authenticated service-status read for lookupCatalog, with
 * identityEnrollment declared true (the enrollment round trip is this bridge's).
 * The other provider fields are exactly createPlatformInventory's own contract.
 * options.workbuddyAccountProof — accepted and validated here (must be a function
 * when present, else HOST_VERIFICATION_REQUIRED at construction) and handed to the
 * bridge; the inventory side itself performs no store-opening POST, so the callback
 * is exercised only through a catalogSession built from the same bridge settings
 * (opening-host path). Compatibility: hosts without it are unchanged.
 * options.readOriginalOpeningId — accepted and validated here on the same terms
 * (no-argument function when present) and handed to the bridge; it reaches only
 * verified-identity catalogSession settings and is never returned to the caller.
 */
export function createConnectedPlatformInventory(options) {
  const {
    currentAccount, readPage, originalApplication, readApplication,
    ...bridgeOptions
  } = options ?? {};
  requireBridge(
    typeof currentAccount === "function" && typeof readPage === "function" &&
      typeof originalApplication === "function",
    "ACCOUNT_STORES_UNVERIFIED",
  );
  requireBridge(
    bridgeOptions.workbuddyAccountProof === undefined ||
      typeof bridgeOptions.workbuddyAccountProof === "function",
    "HOST_VERIFICATION_REQUIRED",
  );
  const bridge = createOpeningIdentityBridge({ ...bridgeOptions, accountScopeOf: currentAccount });
  return createPlatformInventory({
    currentAccount,
    readPage,
    originalApplication,
    ...(typeof readApplication === "function" ? { readApplication } : {}),
    identityEnrollment: true,
    lookupCatalog: bridge.lookupCatalog,
  });
}

/** Private WorkBuddy entry point. Only the embedding host can supply the
 * account inventory, original application, owner UI, vault and deployment
 * provider. A conversation can supply only the normal opening input.
 * In particular, do not expose drive()/submitOnce() as a new-store fallback. */
export function createWorkBuddyStoreHost(options) {
  const { host, currentAccount, readPage, originalApplication, readApplication, ...identity } = options ?? {};
  requireBridge(host && typeof host === "object" && !Array.isArray(host) &&
    typeof host.reserveOriginalApplication === "function", "HOST_VERIFICATION_REQUIRED");
  const inventory = createConnectedPlatformInventory({
    ...identity, currentAccount, readPage, originalApplication, readApplication,
  });
  const connected = createConnectedOpeningHost({
    ...identity, accountScopeOf: currentAccount,
    host: { ...host, ...inventory, scopedDesktop: true, currentAccount },
  });
  const bridge = createOpeningIdentityBridge({...identity, accountScopeOf:currentAccount});
  const originalOwner=host.readOriginalDeployments!==undefined
    ? deploymentArchiveReader(host) : host.originalDeploymentOwner;
  const readOwner = async () => {
    const owner=await verifyStoreOwner({
      currentAccount, readPage, catalogIdentity:()=>bridge.catalogIdentity(true),
      verifiedApplication:async expected=>{
        if(await originalApplication()!==null)return inventory.verifiedApplication();
        // No local reservation on a new device. Resolve only the exact published
        // deployment from the full authenticated account inventory.
        const apps=await accountApplications(readPage,expected.accountScope);
        const match=apps.filter(row=>row.openingRef===expected.openingRef ||
          (row.openingRef===undefined && row.appId===expected.appId));
        requireBridge(match.length===1 && match[0].kind==="merchant" && match[0].canManage &&
          match[0].origin===expected.origin && match[0].appId===expected.appId,"ACCOUNT_STORES_UNVERIFIED");
        return {...expected,newStore:false};
      }, originalOwner,
    });
    if (owner.code) return owner;
    return {...owner, signOperation:op=>signedOperation(host.signStoreOperation,owner,op,currentAccount),
      ...(typeof host.verifiedDeployment==="function" ? {recoveryAccess:async()=>{
        const live=await host.verifiedDeployment();
        requireBridge(live?.origin===owner.origin && live.appId===owner.appId &&
          live.accountScope===owner.scope && await currentAccount()===owner.scope,
          "WORKBUDDY_ACCOUNT_UNVERIFIED");
        if(live.shareLink!==undefined)return {share_link:live.shareLink};
      }} : {})};
  };
  // Private host entry. Never accept a directory, identity or provider from tool arguments.
  async function runStoreCommand(argv) {
    const {runOwnerCommand,runCatalogCheck} = await import(new URL("./cli.mjs",import.meta.url).href);
    if(argv[0]==="find-store") {
      if(argv.length!==1)return 2;
      return runCatalogCheck(currentAccount,bridge.readDirectory);
    }
    return runOwnerCommand(argv, readOwner, scope => ownerDirectory(host.desktopDir, scope));
  }
  // openCatalogStore checks inventory, validates the selected file and obtains
  // original owner confirmation before the provider may reserve any resources.
  return Object.freeze({
    checkAccount: connected.checkAccount,
    runStoreCommand,
    async verifiedStoreEnvironment() {
      const owner=await readOwner();
      requireBridge(!owner.code,"WORKBUDDY_ACCOUNT_MISMATCH");
      const env=await ownerEnvironment(owner,host,currentAccount);
      const fresh=await readOwner();
      requireBridge(fresh.scope===owner.scope && fresh.appId===owner.appId &&
        fresh.origin===owner.origin && fresh.merchantId===owner.merchantId &&
        fresh.openingRef===owner.openingRef,"WORKBUDDY_ACCOUNT_UNVERIFIED");
      return env;
    },
    async storeAccess(recover=false) {
      // On a replacement device only explicit reauthorization may start the
      // existing connector login. It never invokes the new-store flow.
      if (recover===true && typeof host.signStoreOperation==="function") {
        try {
          const accountScope=await currentAccount();
          if (await bridge.catalogIdentity(true)===null) {
            await bridge.enroll({accountScope,enrollmentRef:randomBytes(32).toString("hex")});
            requireBridge(await currentAccount()===accountScope,"ACCOUNT_STORES_UNVERIFIED");
          }
        } catch {return {status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"};}
      }
      const {ownerStoreAction} = await import(new URL("./cli.mjs",import.meta.url).href);
      return ownerStoreAction(recover === true, readOwner, scope => ownerDirectory(host.desktopDir, scope));
    },
    openStore: (...args) => typeof identity.workbuddyAccountProof === "function" &&
      host.storeAuthorityKey instanceof KeyObject && host.storeAuthorityKey.type==="public" && host.storeAuthorityKey.asymmetricKeyType==="ed25519" &&
      typeof host.signStoreOperation==="function"
      ? connected.openCatalogStore(...args)
      : Promise.resolve({status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"}),
    checkOriginalOpening: connected.checkOriginalOpening,
    resumeStore: connected.resumeStore,
    cancelFirstWorkbook: connected.cancelFirstWorkbook,
    resumeStoreOnly: connected.resumeStoreOnly,
  });
}
