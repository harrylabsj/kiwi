/** Trusted provisioner only. Keep this module and the host signer's handle out
 * of the desktop adapter, expert assets, site and public Catalog endpoints. */
import { createPublicKey, verify } from "node:crypto";
import { canonicalize, contentDigest } from "../../../../../dist/negotiation/jcs.js";
import { publicKeyThumbprint } from "../../../../../dist/trust/binding/thumbprint.js";
import { accountApplications, managedApplication } from "../../kiwi-merchant-instance-stdio/opening-inventory.mjs";

const digest = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const id = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const check = ok => { if (!ok) throw Error("INSTALLATION_NOT_VERIFIED"); };
const now = () => Math.floor(Date.now()/1000);

// All reads use the provider's independent reservation and authenticated
// account. No enrollment, browser session or applicant-supplied claims.
export function createInstallationAttestor({audience, artifactDigest, publicKey, currentAccount,
  readPage, originalReservation, currentDeployment, observeRuntime, sign}) {
  check(typeof audience === "string" && audience.startsWith("https://") &&
    new URL(audience).origin === audience && digest(artifactDigest) &&
    publicKey?.type === "public" && publicKey.asymmetricKeyType === "ed25519");

  async function collect() {
    const scope = await currentAccount();
    const original = structuredClone(await originalReservation());
    check(digest(scope) && original?.accountScope === scope && original.active === true &&
      id(original.merchantId) && digest(original.openingRef) && id(original.appId) &&
      digest(original.submissionDigest) && original.artifactDigest === artifactDigest &&
      positive(original.confirmedAt) && positive(original.expiresAt) && now() < original.expiresAt);
    // v2 receipts exist only for original applications that pre-reserved the
    // WorkBuddy publication account; an undeclared field keeps the historical
    // v1 shape. The pre-reserved digest must equal the live verified scope.
    const accountRef = original.workbuddyAccountRef;
    check(accountRef === undefined || (digest(accountRef) && accountRef === scope));
    const profile = original.profile;
    check(profile && ["name","description","organization","version"].every(field =>
      typeof profile[field] === "string" && profile[field].trim() && profile[field].trim() === profile[field]));
    const stores = await accountApplications(readPage, scope);
    check(stores.length === 1);
    const deployment = structuredClone(await currentDeployment());
    check(deployment?.accountScope === scope && deployment.appId === original.appId &&
      deployment.origin === original.origin && deployment.openingRef === original.openingRef &&
      deployment.installState === "installed" && deployment.current === true &&
      deployment.submissionDigest === original.submissionDigest && id(deployment.deploymentId) &&
      deployment.artifactDigest === artifactDigest && positive(deployment.generation) &&
      positive(deployment.serviceEpoch) && positive(deployment.verifiedAt) &&
      deployment.verifiedAt >= original.confirmedAt && deployment.verifiedAt <= now() &&
      managedApplication(stores, deployment).kind === "merchant");
    const observed = structuredClone(await observeRuntime(Object.freeze({
      appId:original.appId, origin:original.origin, deploymentId:deployment.deploymentId,
    })));
    const card = observed?.card;
    const scheme = card?.securitySchemes?.["kiwi-signature"];
    check(observed?.appId === original.appId && observed.deploymentId === deployment.deploymentId &&
      observed.runningDigest === artifactDigest && card?.url === original.origin &&
      card.name === profile.name && card.description === profile.description &&
      card.version === profile.version && card.provider?.organization === profile.organization &&
      Array.isArray(card.supportedInterfaces) && card.supportedInterfaces.length === 1 && card.supportedInterfaces[0]?.url === original.origin + "/a2a" &&
      scheme?.type === "kiwi-http-message-signature" && scheme.algorithm === "ed25519" &&
      typeof scheme.publicKeyPem === "string" && scheme.publicKeyPem.length <= 1024);
    const key = createPublicKey(scheme.publicKeyPem);
    check(key.asymmetricKeyType === "ed25519" && key.export({format:"pem",type:"spki"}) === scheme.publicKeyPem);
    // A retry uses the original platform verification instant, never a new TTL.
    const expires = Math.min(original.expiresAt, deployment.verifiedAt + 240);
    check(await currentAccount() === scope && deployment.verifiedAt <= now() && now() < expires);
    const receipt = {
      purpose:accountRef === undefined ? "kiwi.workbuddy-installation.v1" : "kiwi.workbuddy-installation.v2",
      audience, opening_ref:original.openingRef,
      merchant_id:original.merchantId, app_id:original.appId, deployment_id:deployment.deploymentId,
      runtime_origin:original.origin, key_thumbprint:publicKeyThumbprint(scheme.publicKeyPem),
      card_digest:contentDigest(card), generation:deployment.generation, service_epoch:deployment.serviceEpoch,
      inventory_scope:"account", inventory_complete:true, prior_stores:stores.length-1,
      control_verified:deployment.canManage, installed:deployment.installState === "installed",
      artifact_digest:artifactDigest, running_digest:observed.runningDigest,
      issued_at:deployment.verifiedAt, expires_at:expires,
      ...(accountRef === undefined ? {} : {account_scope:scope}),
    };
    return {scope, submission:original.submissionDigest, receipt};
  }

  return async function attest(...args) {
    try {
      check(args.length === 0);
      const first = await collect();
      const payload = Buffer.from(canonicalize(first.receipt));
      const seal = Buffer.from(await sign(Buffer.from(payload)));
      check(seal.length === 64 && verify(null,payload,publicKey,seal));
      const fresh = await collect();
      check(canonicalize(first) === canonicalize(fresh));
      return {receipt:first.receipt, signature:seal.toString("hex")};
    } catch {
      throw Error("INSTALLATION_NOT_VERIFIED");
    }
  };
}

// Independent provisioner callback only. Missing records, a changed account
// and transport errors are not evidence of an explicit management denial.
// The original signed installation is read from the provisioner's own record.
function controlReader({audience, publicKey, currentAccount, originalReservation,
  originalInstallation, currentDeployment, readApplication}, expectedManagement) {
  check(typeof audience === "string" && audience.startsWith("https://") &&
    new URL(audience).origin === audience && publicKey?.type === "public" &&
    publicKey.asymmetricKeyType === "ed25519");

  return async function collect() {
    const scope = await currentAccount();
    const reservation = structuredClone(await originalReservation());
    const installation = structuredClone(await originalInstallation());
    const receipt = installation?.receipt;
    check(digest(scope) && reservation?.accountScope === scope && reservation.active === true &&
      digest(reservation.openingRef) && digest(reservation.submissionDigest) && id(reservation.appId) &&
      id(reservation.merchantId) &&
      (receipt?.purpose === "kiwi.workbuddy-installation.v1" ||
        receipt?.purpose === "kiwi.workbuddy-installation.v2") &&
      // v1 and v2 receipts are never mixed: a v2 receipt must carry exactly the
      // verified live account scope, a v1 receipt must not carry one at all.
      (receipt.purpose === "kiwi.workbuddy-installation.v2"
        ? digest(receipt.account_scope) && receipt.account_scope === scope &&
          reservation.workbuddyAccountRef === scope
        : receipt.account_scope === undefined) &&
      receipt.audience === audience && receipt.control_verified === true && receipt.installed === true &&
      receipt.app_id === reservation.appId && receipt.runtime_origin === reservation.origin &&
      receipt.opening_ref === reservation.openingRef && receipt.merchant_id === reservation.merchantId &&
      receipt.artifact_digest === reservation.artifactDigest && id(receipt.deployment_id) &&
      positive(receipt.issued_at) && receipt.issued_at <= now() &&
      typeof installation.signature === "string" && /^[0-9a-f]{128}$/.test(installation.signature) &&
      verify(null,Buffer.from(canonicalize(receipt)),publicKey,Buffer.from(installation.signature,"hex")));
    const result = structuredClone(await readApplication(Object.freeze({accountScope:scope,appId:receipt.app_id})));
    const deployment = structuredClone(await currentDeployment());
    check(result?.scope === "application" && result.accountScope === scope && result.openingMatches === 1 &&
      result.item?.kind === "merchant" && deployment?.current === true && deployment.installState === "installed" &&
      deployment.deploymentId === receipt.deployment_id && deployment.generation === receipt.generation &&
      deployment.serviceEpoch === receipt.service_epoch && deployment.artifactDigest === receipt.artifact_digest &&
      deployment.submissionDigest === reservation.submissionDigest);
    for (const record of [result.item,deployment]) {
      check(record.accountScope === scope && record.appId === receipt.app_id &&
        record.origin === receipt.runtime_origin && record.openingRef === receipt.opening_ref &&
        record.canManage === expectedManagement);
    }
    check(await currentAccount() === scope);
    return {scope,submission:reservation.submissionDigest,installation:{receipt,signature:installation.signature}};
  };
}

export function createControlLossAttestor(source) {
  const {audience, publicKey, sign} = source;
  const collect = controlReader(source,false);
  return async function attestLoss(...args) {
    try {
      check(args.length === 0);
      const original = await collect();
      const issued = now();
      const loss = {
        purpose:"kiwi.workbuddy-installation-control-lost.v1",audience,
        receipt_digest:contentDigest(original.installation.receipt),issued_at:issued,expires_at:issued+120,
      };
      const payload = Buffer.from(canonicalize(loss));
      const seal = Buffer.from(await sign(Buffer.from(payload)));
      check(seal.length === 64 && verify(null,payload,publicKey,seal));
      check(canonicalize(original) === canonicalize(await collect()) && now() >= issued && now() < loss.expires_at);
      return {installation:original.installation,control_loss:loss,signature:seal.toString("hex")};
    } catch {
      throw Error("CONTROL_LOSS_NOT_VERIFIED");
    }
  };
}

// The service selects the original record by receipt digest. The request
// itself must never select an account, deployment, provider or signing key.
export function createPublicationResponder({audience,publicKey,sourceForReceipt,sign}) {
  check(new URL(audience).origin === audience && audience.startsWith("https://") &&
    publicKey?.type === "public" && publicKey.asymmetricKeyType === "ed25519" &&
    typeof sourceForReceipt === "function" && typeof sign === "function");
  return async function respond(input,signal) {
    try {
      check(Buffer.isBuffer(input) && input.length > 0 && input.length <= 1024);
      const payload = Buffer.from(input);
      const request = JSON.parse(payload.toString("utf8"));
      check(request?.purpose === "kiwi.workbuddy-first-publication.v1" && request.audience === audience &&
        digest(request.receipt_digest) && digest(request.publication_digest) &&
        typeof request.nonce === "string" && /^[0-9a-f]{64}$/.test(request.nonce) &&
        Object.keys(request).length === 5 && payload.equals(Buffer.from(canonicalize(request))));
      signal?.throwIfAborted();
      // A restart or account change may replace the provider while signing.
      // Re-resolve the registry entry as well as its live control records.
      const read = async () => {
        const source = await sourceForReceipt(request.receipt_digest,signal);
        signal?.throwIfAborted();
        return controlReader({...source,audience,publicKey},true)();
      };
      const before = await read();
      check(contentDigest(before.installation.receipt) === request.receipt_digest);
      signal?.throwIfAborted();
      const seal = Buffer.from(await sign(Buffer.from(payload)));
      check(seal.length === 64 && verify(null,payload,publicKey,seal));
      signal?.throwIfAborted();
      check(canonicalize(await read()) === canonicalize(before));
      signal?.throwIfAborted();
      return seal;
    } catch {
      throw Error("PUBLICATION_CONTROL_UNVERIFIED");
    }
  };
}
