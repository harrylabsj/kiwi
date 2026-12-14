/** Private owner-session bridge. The host, never the model, supplies the authenticated
 * transport, operation key, account scope and protected review surface. No confirmation
 * or cancellation endpoint is callable from this module. */
import { createHash } from "node:crypto";

const hash = value => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validDigest = value => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
const fields = ["name", "organization", "description", "version"];

function profile(name) {
  return {
    name, organization: name, version: "1.0.0",
    description: "采购方 Agent 可发现并向本店发送询价；本服务仅按商家已配置规则报价。",
  };
}

function check(value) {
  if (!value) throw Error("Original opening unavailable");
}

export function catalogSession(settings) {
  const { origin, requestId, accountScope, merchantId, ownerFetch, presentReview } = settings ?? {};
  const requestKey = () => {
    check(typeof origin === "string" && origin.startsWith("https://") && new URL(origin).origin === origin &&
      typeof requestId === "string" && /^[A-Za-z0-9_-]{16,96}$/.test(requestId) &&
      validDigest(accountScope) && typeof merchantId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(merchantId) &&
      typeof ownerFetch === "function" && typeof presentReview === "function");
    return hash(["kiwi.workbuddy-request.v1", accountScope, merchantId, requestId]).slice(7);
  };
  const path = "/v1/accounts/store-openings";
  const validId = value => typeof value === "string" && /^opn_[A-Za-z0-9_-]{32}$/.test(value);

  async function call(key, id, body) {
    check(id === "current" || validId(id) || (id === "" && body));
    const url = origin + path + (id ? "/" + id : "");
    const response = await ownerFetch(url, {
      method: body ? "POST" : "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
      signal: AbortSignal.timeout(15000),
      ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    check(response.status === 200 && !response.redirected && (!response.url || response.url === url));
    const view = await response.json();
    check(validId(view.opening_id) && (!id || id === "current" || id === view.opening_id) &&
      view.merchant_id === merchantId && validDigest(view.intent_digest) &&
      view.request_ref === hash(["kiwi.opening-request.v1", merchantId, key]) &&
      JSON.stringify(view.actions) === '["runtime:bind","card:publish","heartbeat"]');
    return view;
  }
  function matchAccount(verified) {
    const catalog = verified?.storeInventory?.catalog;
    check(verified?.accountScope === accountScope && catalog?.accountScope === accountScope &&
      catalog?.account?.merchant_id === merchantId && catalog?.account?.email_verified === true);
    return catalog;
  }
  function matches(view, draft) {
    check(fields.every(field => view.profile?.[field] === draft.profile[field]) &&
      (draft.batch ? view.batch?.digest === draft.batch.digest && view.batch.rows === draft.batch.rows &&
        view.batch.visible_sheet === draft.batch.visible_sheet : view.batch === null));
  }

  let pinned;
  return {
    async review(verified, name, batch, prepared = false) {
      const key = requestKey();
      const state = matchAccount(verified).catalog_store_state;
      check(state === "pending" || (!prepared && state === "no_catalog_record"));
      const draft = { request_id: key, profile: profile(name), ...(batch ? { batch } : {}) };
      // A lost POST response is recovered by reading the same account's request.
      // Never treat a pending or foreign request as permission to create another.
      const view = state === "pending" ? await call(key, "current") : await call(key, "", draft);
      matches(view, draft);
      if (prepared) check(view.status === "awaiting_deployment");
      if (view.status === "awaiting_consent") {
        // The callback may wait for a login/decision. Its return value conveys no authority.
        await presentReview(origin + "/portal/openings/" + view.opening_id);
      } else check(view.status === "awaiting_deployment");
      const fresh = await call(key, view.opening_id);
      matches(fresh, draft);
      check(fresh.intent_digest === view.intent_digest);
      if (fresh.status === "canceled") return "OPENING_CANCELED";
      if (fresh.status === "expired") return "OPENING_EXPIRED";
      check(fresh.status === "awaiting_deployment");
      pinned = { key, draft, id: view.opening_id, digest: view.intent_digest };
    },
    async verifyPublishedDeployment(scope, openingRef, deploymentRef) {
      check(scope === accountScope && validDigest(openingRef) && validDigest(deploymentRef));
      // An owner read is never permission to deploy, issue a grant or create a new shop.
      const view = await call(requestKey(), "current");
      check(view.status === "published" && view.deployment_ref === deploymentRef &&
        hash(["kiwi.opening-resume.v1", merchantId, view.opening_id, view.intent_digest]) === openingRef);
    },
    async verified(verified) {
      check(pinned && matchAccount(verified).catalog_store_state === "pending");
      const { key, draft, id, digest } = pinned;
      const view = await call(key, id);
      matches(view, draft);
      check(view.intent_digest === digest && view.status === "awaiting_deployment");
      return { ...verified, confirmedOpening: view };
    },
  };
}
