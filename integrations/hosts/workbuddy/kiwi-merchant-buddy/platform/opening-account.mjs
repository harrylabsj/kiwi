/** Trusted host only. Keep this module, the OAuth client secret and every
 * exchanged token, code, verifier and open_id out of the desktop adapter,
 * expert assets, the conversation, site code and public Catalog endpoints.
 * Nothing here is ever logged: the only observable outputs are the signed
 * proof and its signature. The proof signs what this module itself verified
 * through the real OAuth 2.1 PKCE S256 flow — never a caller-supplied claim. */
import { createHash, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { canonicalize } from "../../../../../dist/negotiation/jcs.js";

// Official WorkBuddy Open API endpoints and fixed authorization parameters,
// mirroring src/cloud/managed-upgrade/workbuddy-identity.ts. No other endpoint,
// grant type or response type is ever used.
const AUTHORIZE_URL = "https://www.workbuddy.cn/openapi/v2/authorize";
const TOKEN_URL = "https://www.workbuddy.cn/openapi/v2/token";
const STATE_TTL_SECONDS = 300;
const PROOF_TTL_SECONDS = 240; // never exceeds the 300s protocol ceiling
const RANDOM_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^\S{1,4096}$/;
const digest = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const id = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const check = ok => { if (!ok) throw Error("WORKBUDDY_ACCOUNT_UNVERIFIED"); };
const sha256 = value => createHash("sha256").update(value).digest();

function httpsOrigin(value) {
  check(typeof value === "string" && value.startsWith("https://") &&
    new URL(value).origin === value);
  return value;
}

export function createWorkBuddyAccountProof({ audience, clientId, redirectUri, scope, clientSecret,
  currentAccount, presentAuthorization, awaitCallback, sign, publicKey, fetchImpl }) {
  httpsOrigin(audience);
  check(typeof clientId === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(clientId) &&
    typeof clientSecret === "string" && /^\S{1,2048}$/.test(clientSecret) &&
    typeof scope === "string" && /^[A-Za-z0-9._:-]+(?: [A-Za-z0-9._:-]+)*$/.test(scope));
  let redirect;
  try { redirect = new URL(redirectUri); } catch { redirect = null; }
  check(redirect !== null && redirect.protocol === "https:" && !redirect.username &&
    !redirect.password && redirect.search === "" && redirect.hash === "");
  check(typeof currentAccount === "function" && typeof presentAuthorization === "function" &&
    typeof awaitCallback === "function" && typeof sign === "function" &&
    publicKey?.type === "public" && publicKey.asymmetricKeyType === "ed25519" &&
    typeof fetchImpl === "function");

  async function exchange(verifier, code) {
    let response;
    try {
      response = await fetchImpl(TOKEN_URL, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code", code, client_id: clientId, client_secret: clientSecret,
          redirect_uri: redirectUri, code_verifier: verifier,
        }).toString(),
      });
    } catch { throw Error("WORKBUDDY_ACCOUNT_UNVERIFIED"); }
    check(response.ok);
    let result;
    try { result = await response.json(); } catch { throw Error("WORKBUDDY_ACCOUNT_UNVERIFIED"); }
    check(result !== null && typeof result === "object" && result.error === undefined &&
      result.token_type === "Bearer" && typeof result.access_token === "string" &&
      result.access_token.length > 0 && typeof result.open_id === "string" &&
      /^\S{1,512}$/.test(result.open_id) && Number.isSafeInteger(result.expires_in) &&
      result.expires_in > 0);
    // The stable account scope of the unified fixed application client:
    // sha256 over JSON.stringify([clientId, open_id]) — no session, no device.
    return "sha256:" + sha256(JSON.stringify([clientId, result.open_id])).toString("hex");
  }

  return async function accountProof({ accountScope, merchantId, requestId, audience: callAudience }) {
    try {
      check(digest(accountScope) && id(merchantId) && id(requestId) &&
        callAudience === audience);
      // The scope must already be independently re-verified by the host's own
      // WorkBuddy publication-account read before this flow starts.
      check(await currentAccount() === accountScope);
      // One single-use pending authorization per proof; a callback bound to
      // another application, a stale state or a replay is refused.
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const authorizeUrl = new URL(AUTHORIZE_URL);
      authorizeUrl.search = new URLSearchParams({
        response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope,
        state, prompt: "consent", code_challenge: sha256(verifier).toString("base64url"),
        code_challenge_method: "S256",
      }).toString();
      // The whole interaction is bounded by STATE_TTL_SECONDS and a clock that
      // moves backwards or past the window is refused. Every wait is raced
      // against the remaining window with its timer always cleared.
      const startedMs = Date.now();
      check(Number.isFinite(startedMs));
      const started = Math.floor(startedMs / 1000);
      const deadlineMs = startedMs + STATE_TTL_SECONDS * 1000;
      let lastClockMs = startedMs;
      const assertClock = () => {
        const now = Date.now();
        check(Number.isFinite(now) && now >= lastClockMs && now >= startedMs &&
          now <= deadlineMs);
        lastClockMs = now;
        return now;
      };
      const bounded = async operation => {
        assertClock();
        const remaining = deadlineMs - Date.now();
        check(remaining > 0);
        let timer;
        try {
          return await Promise.race([
            Promise.resolve().then(operation),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error("WORKBUDDY_ACCOUNT_UNVERIFIED")), remaining);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      };
      await bounded(() => presentAuthorization(Object.freeze(authorizeUrl.href)));
      assertClock();
      const callback = await bounded(() => awaitCallback(Object.freeze({ state, started })));
      assertClock();
      // An OAuth error response is refused even when it also carries a code.
      check(callback !== null && typeof callback === "object" && !Array.isArray(callback) &&
        !Object.hasOwn(callback, "error") &&
        RANDOM_TOKEN.test(callback.state) && typeof callback.code === "string" &&
        CODE.test(callback.code) &&
        timingSafeEqual(sha256(callback.state), sha256(state)));
      // The browser callback is only evidence of consent; the account identity
      // comes exclusively from the private code exchange below.
      const exchanged = await bounded(() => exchange(verifier, callback.code));
      assertClock();
      check(exchanged === accountScope);
      // The live account must still be the same one after the flow completes.
      check(await bounded(() => currentAccount()) === accountScope);
      const issuedMs = assertClock();
      const proof = {
        purpose: "kiwi.workbuddy-account.v1", audience, account_scope: accountScope,
        merchant_id: merchantId, request_id: requestId,
        issued_at: Math.floor(issuedMs / 1000), expires_at: 0,
      };
      proof.expires_at = proof.issued_at + PROOF_TTL_SECONDS;
      check(proof.expires_at <= proof.issued_at + 300);
      const payload = Buffer.from(canonicalize(proof));
      const seal = Buffer.from(await bounded(() => sign(payload)));
      check(seal.length === 64 &&
        verify(null, payload, publicKey, seal));
      // Signing may have waited: re-check the clock and proof validity, then
      // confirm the live account is still the same one before releasing.
      assertClock();
      check(await bounded(() => currentAccount()) === accountScope);
      const finalSec = Math.floor(assertClock() / 1000);
      check(finalSec >= proof.issued_at && finalSec < proof.expires_at &&
        proof.expires_at <= proof.issued_at + 300);
      return { proof, signature: seal.toString("hex") };
    } catch {
      throw Error("WORKBUDDY_ACCOUNT_UNVERIFIED");
    }
  };
}
