import { accountApplications } from "./opening-inventory.mjs";
// Private host only. Current management rights alone do not prove who opened a store.
import { createHash, randomBytes, verify } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const digest = (value) => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
function check(ok) {
  if (!ok) throw Error("WORKBUDDY_ACCOUNT_UNVERIFIED");
}

export function ownerDirectory(root, scope) {
  check(digest(scope) && isAbsolute(root));
  const parent = realpathSync(root);
  const dir = join(parent, "owner-" + scope.slice(7));
  for (const path of [parent, dir]) {
    if (path === dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    check(
      stat.isDirectory() &&
        !(stat.mode & 0o077) &&
        (process.getuid?.() === undefined || stat.uid === process.getuid()),
    );
  }
  return dir;
}

// The original request key can be device-local. Use the authenticated published
// deployment and its immutable opening reference, never a name or a shared URL.
export async function verifyStoreOwner({
  currentAccount,
  catalogIdentity,
  verifiedApplication,
  originalOwner,
  readPage,
}) {
  const scope = await currentAccount();
  check(digest(scope));
  const identity = await catalogIdentity();
  check(identity?.accountScope === scope);
  const url = identity.origin + "/v1/accounts/store-openings/current";
  const response = await identity.ownerFetch(url, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  // A pre-opening-center shop has no application ledger. Only an explicit
  // authenticated absence may enter this branch, never a timeout or bad row.
  if (response.status === 404 && !response.redirected && (!response.url || response.url === url)) {
    const card = identity.historicalCard;
    check(
      card &&
        /^bound_[a-f0-9]{64}$/.test(card.binding_ref) &&
        /^https:\/\/[a-z0-9][a-z0-9-]*\.app\.workbuddy\.host$/.test(card.origin),
    );
    const record = await originalOwner?.(
      Object.freeze({
        merchantId: identity.merchantId,
        origin: card.origin,
        bindingRef: card.binding_ref,
      }),
    );
    check(
      record?.originalDeployment === true &&
        record.merchantId === identity.merchantId &&
        record.origin === card.origin &&
        record.bindingRef === card.binding_ref &&
        digest(record.accountScope) &&
        digest(record.openingRef) &&
        (await currentAccount()) === scope,
    );
    if (record.accountScope !== scope) return { code: "WORKBUDDY_ACCOUNT_MISMATCH" };
    const apps = await accountApplications(readPage, scope);
    const matches = apps.filter(
      (row) =>
        row.appId === record.appId ||
        row.origin === record.origin ||
        row.openingRef === record.openingRef,
    );
    check(matches.length === 1 && matches[0].appId === record.appId);
    const app = matches[0];
    check(
      app?.kind === "merchant" &&
        app.canManage &&
        app.origin === card.origin &&
        (!app.openingRef || app.openingRef === record.openingRef) &&
        (await currentAccount()) === scope,
    );
    return {
      scope,
      appId: app.appId,
      origin: app.origin,
      openingRef: record.openingRef,
      merchantId: identity.merchantId,
    };
  }
  check(response.status === 200 && !response.redirected && (!response.url || response.url === url));
  const view = await response.json();
  check(
    view.status === "published" &&
      !view.control_review_required &&
      view.merchant_id === identity.merchantId &&
      digest(view.deployment_ref) &&
      /^opn_[A-Za-z0-9_-]{32}$/.test(view.opening_id) &&
      digest(view.intent_digest),
  );
  const openingRef =
    "sha256:" +
    createHash("sha256")
      .update(
        JSON.stringify([
          "kiwi.opening-resume.v1",
          identity.merchantId,
          view.opening_id,
          view.intent_digest,
        ]),
      )
      .digest("hex");
  const installation = view.installation;
  check(
    installation &&
      typeof installation.app_id === "string" &&
      installation.app_id &&
      typeof installation.runtime_origin === "string" &&
      /^https:\/\/[a-z0-9][a-z0-9-]*\.app\.workbuddy\.host$/.test(installation.runtime_origin),
  );
  let owner = view.workbuddy_account_ref;
  if (!Object.hasOwn(view, "workbuddy_account_ref")) {
    // Legacy only: the platform must attest the immutable original deployment,
    // not the current grantee. No first-login claim, writeback or auto-migration.
    const record = await originalOwner?.(
      Object.freeze({
        openingRef,
        appId: installation.app_id,
        merchantId: identity.merchantId,
        origin: installation.runtime_origin,
        ...(identity.historicalCard ? { bindingRef: identity.historicalCard.binding_ref } : {}),
      }),
    );
    check(
      record?.openingRef === openingRef &&
        record.appId === installation.app_id &&
        record.origin === installation.runtime_origin &&
        (!Object.hasOwn(record, "merchantId") || record.merchantId === identity.merchantId) &&
        (!identity.historicalCard || record.bindingRef === identity.historicalCard.binding_ref) &&
        record.originalDeployment === true,
    );
    owner = record.accountScope;
  }
  check(digest(owner) && (await currentAccount()) === scope);
  if (owner !== scope) return { code: "WORKBUDDY_ACCOUNT_MISMATCH" };
  if (identity.historicalCard)
    check(identity.historicalCard.origin === installation.runtime_origin);
  const app = await verifiedApplication(
    Object.freeze({
      accountScope: scope,
      openingRef,
      appId: installation.app_id,
      origin: installation.runtime_origin,
    }),
  );
  check(
    app.accountScope === scope &&
      app.newStore === false &&
      app.openingRef === openingRef &&
      app.appId === installation.app_id &&
      app.origin === installation.runtime_origin &&
      (await currentAccount()) === scope,
  );
  return {
    scope,
    appId: app.appId,
    origin: app.origin,
    openingRef,
    merchantId: identity.merchantId,
  };
}

// The sole signing primitive lives in the private deployment authority. The
// operation digest includes the bearer and entity bytes; neither is sent here.
export async function signedOperation(sign, owner, operation, currentAccount) {
  check(
    typeof sign === "function" &&
      digest(owner.scope) &&
      /^[0-9a-f]{64}$/.test(operation) &&
      typeof owner.appId === "string" &&
      /^[A-Za-z0-9_-]{1,128}$/.test(owner.appId) &&
      (await currentAccount()) === owner.scope,
  );
  const expires = Date.now() + 45000;
  const nonce = randomBytes(32).toString("hex");
  const message = Buffer.from(
    JSON.stringify([
      "kiwi.workbuddy-operation.v1",
      owner.origin,
      owner.appId,
      owner.scope,
      expires,
      nonce,
      operation,
    ]),
  );
  const signature = await sign(message);
  check(
    typeof signature === "string" &&
      /^[a-f0-9]{128}$/.test(signature) &&
      (await currentAccount()) === owner.scope &&
      Date.now() < expires,
  );
  return [owner.scope, owner.appId, expires, nonce, signature].join(".");
}

// Run only inside the private host before a rollout. Read-only, no key export,
// no account or app selector supplied by the agent.
export async function ownerEnvironment(owner, host, currentAccount) {
  const key = host.storeAuthorityKey;
  check(key?.type === "public" && key.asymmetricKeyType === "ed25519");
  const op = randomBytes(32).toString("hex");
  const proof = await signedOperation(host.signStoreOperation, owner, op, currentAccount);
  const [scope, app, expires, nonce, signature] = proof.split(".");
  const message = Buffer.from(
    JSON.stringify(["kiwi.workbuddy-operation.v1", owner.origin, app, scope, +expires, nonce, op]),
  );
  check(verify(null, message, key, Buffer.from(signature, "hex")));
  return Object.freeze({
    KIWI_WORKBUDDY_STORE_AUTHORITY_PUBLIC_KEY_HEX: key
      .export({ type: "spki", format: "der" })
      .subarray(-32)
      .toString("hex"),
    KIWI_WORKBUDDY_ORIGINAL_ACCOUNT_SCOPE: scope,
    KIWI_WORKBUDDY_ORIGINAL_APP_ID: app,
  });
}

// Indexing and transport are host-owned. Only an independently signed original
// allocation is evidence. A list of current administrators is never sufficient.
export function deploymentArchiveReader({ readOriginalDeployments, deploymentAuthorityKey }) {
  return async (query) => {
    check(
      typeof readOriginalDeployments === "function" &&
        deploymentAuthorityKey?.type === "public" &&
        deploymentAuthorityKey.asymmetricKeyType === "ed25519",
    );
    const rows = await readOriginalDeployments(query);
    check(Array.isArray(rows) && rows.length === 1);
    const { record: r, signature } = rows[0];
    check(
      r?.purpose === "kiwi.original-deployment.v1" &&
        digest(r.accountScope) &&
        typeof r.merchantId === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(r.merchantId) &&
        typeof r.appId === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(r.appId) &&
        typeof r.deploymentId === "string" &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(r.deploymentId) &&
        typeof r.origin === "string" &&
        /^https:\/\/[a-z0-9][a-z0-9-]*\.app\.workbuddy\.host$/.test(r.origin) &&
        typeof r.bindingRef === "string" &&
        /^bound_[a-f0-9]{64}$/.test(r.bindingRef) &&
        (r.openingRef === null || digest(r.openingRef)) &&
        typeof signature === "string" &&
        /^[a-f0-9]{128}$/.test(signature),
    );
    const payload = JSON.stringify([
      r.purpose,
      r.accountScope,
      r.merchantId,
      r.appId,
      r.origin,
      r.deploymentId,
      r.bindingRef,
      r.openingRef,
    ]);
    check(
      verify(null, Buffer.from(payload), deploymentAuthorityKey, Buffer.from(signature, "hex")) &&
        Object.entries(query).every(([key, value]) => r[key] === value),
    );
    return Object.freeze({
      originalDeployment: true,
      merchantId: r.merchantId,
      accountScope: r.accountScope,
      appId: r.appId,
      origin: r.origin,
      bindingRef: r.bindingRef,
      openingRef: r.openingRef ?? "sha256:" + createHash("sha256").update(payload).digest("hex"),
    });
  };
}
