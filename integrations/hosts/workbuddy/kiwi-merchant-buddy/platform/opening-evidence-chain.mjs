/** Isolated end-to-end opening evidence chain.
 *
 * Wires the isolated deployment ledger and signed deployment service into one
 * local flow with separately signed, independently versioned evidence:
 *
 *   deployment record  -> kiwi.deployment-record.v1        (deployment service)
 *   original publish   -> kiwi.entry-publish.v1            (entry publish attestor)
 *   control proof      -> kiwi.deployment-control.v1       (control attestor)
 *   runtime measurement-> kiwi.runtime-verification.v1     (runtime verifier)
 *   installation proof -> kiwi.isolated-installation-evidence.v1 (evidence attestor)
 *   opening grant      -> kiwi.isolated-opening-grant.v1   (grant signer)
 *
 * WorkBuddy entry address (entry_origin, a `*.app.workbuddy.host` origin) and
 * the merchant runtime service address (runtime_origin, stored as the ledger
 * ledger `origin`) are kept distinct. The card must point at runtime_origin,
 * never at entry_origin. Every role uses a distinct Ed25519 key. No network,
 * filesystem, credential or production access is performed.
 */
import { createDeploymentService, DeploymentServiceError } from "./deployment-service.mjs";
import { createHash, createPublicKey, sign, verify } from "node:crypto";

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const SIGNATURE = /^[a-f0-9]{128}$/;
const ENTRY_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/;
const PURPOSE_ENTRY_PUBLISH = "kiwi.entry-publish.v1";
const PURPOSE_EVIDENCE = "kiwi.isolated-installation-evidence.v1";
const PURPOSE_GRANT = "kiwi.isolated-opening-grant.v1";
const ENTRY_PUBLISH_FIELDS =
  "account_scope app_id artifact_digest deployment_id entry_origin generation opening_digest published_at purpose runtime_origin store_id";
const EVIDENCE_FIELDS =
  "account_scope app_id artifact_digest audience card_digest card_url control_proof_digest deployment_id entry_origin entry_publish_at entry_publish_digest evidence_expires_at evidence_issued_at generation instance_key_thumbprint merchant_id opening_digest purpose running_digest runtime_observed_at runtime_origin runtime_proof_digest store_id";
const GRANT_FIELDS =
  "account_scope app_id audience consent_digest deployment_id entry_origin evidence_digest expires_at generation issued_at merchant_id opening_id purpose runtime_origin store_id";

const fail = (code) => {
  throw new DeploymentServiceError(code);
};
const digest = (value) => typeof value === "string" && DIGEST.test(value);
const id = (value) => typeof value === "string" && ID.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const canonicalOrigin = (value) => {
  if (typeof value !== "string" || !value.startsWith("https://") || value !== value.toLowerCase()) {
    return false;
  }
  try {
    return new URL(value).origin === value && !value.endsWith("/");
  } catch {
    return false;
  }
};
const entryOrigin = (value) =>
  typeof value === "string" && ENTRY_ORIGIN.test(value) && canonicalOrigin(value);
const exactFields = (object, fields) =>
  object !== null &&
  typeof object === "object" &&
  !Array.isArray(object) &&
  Object.keys(object).sort().join(" ") === fields;
const canonical = (value) => {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
        .join(",") +
      "}"
    );
  }
  fail("INVALID_DOCUMENT");
};
const documentDigest = (value) =>
  "sha256:" + createHash("sha256").update(canonical(value), "utf8").digest("hex");
const isPublic = (key) => key?.type === "public" && key.asymmetricKeyType === "ed25519";
const isPrivate = (key) => key?.type === "private" && key.asymmetricKeyType === "ed25519";
const fingerprint = (key) => key.export({ format: "der", type: "spki" }).toString("hex");
const assertKeyPair = (privateKey, publicKey) => {
  if (!isPrivate(privateKey) || !isPublic(publicKey)) fail("ROLE_KEY_INVALID");
  if (fingerprint(createPublicKey(privateKey)) !== fingerprint(publicKey)) fail("ROLE_KEY_INVALID");
};
const seal = (privateKey, document) =>
  sign(null, Buffer.from(canonical(document), "utf8"), privateKey).toString("hex");
const verifySeal = (publicKey, document, signature, code) => {
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) fail(code);
  const ok = verify(
    null,
    Buffer.from(canonical(document), "utf8"),
    publicKey,
    Buffer.from(signature, "hex"),
  );
  if (!ok) fail(code);
};
const defaultNow = () => Math.floor(Date.now() / 1000);

export function createEntryPublishAttestor({
  privateKey,
  publicKey,
  now = defaultNow,
} = {}) {
  assertKeyPair(privateKey, publicKey);
  const attest = ({
    accountScope,
    storeId,
    openingDigest,
    appId,
    entryOrigin: entry,
    runtimeOrigin,
    deploymentId,
    generation,
    artifactDigest,
    publishedAt,
  } = {}) => {
    const at = publishedAt ?? now();
    if (
      !digest(accountScope) ||
      !id(storeId) ||
      !digest(openingDigest) ||
      !id(appId) ||
      !entryOrigin(entry) ||
      !canonicalOrigin(runtimeOrigin) ||
      entry === runtimeOrigin ||
      !id(deploymentId) ||
      !positive(generation) ||
      !digest(artifactDigest) ||
      !positive(at)
    ) {
      fail("INVALID_ENTRY_PUBLISH_INPUT");
    }
    const proof = {
      purpose: PURPOSE_ENTRY_PUBLISH,
      account_scope: accountScope,
      store_id: storeId,
      opening_digest: openingDigest,
      app_id: appId,
      entry_origin: entry,
      runtime_origin: runtimeOrigin,
      deployment_id: deploymentId,
      generation,
      artifact_digest: artifactDigest,
      published_at: at,
    };
    return { proof, signature: seal(privateKey, proof) };
  };
  const verify_ = (envelope) => {
    if (!exactFields(envelope, "proof signature") || !envelope || typeof envelope !== "object") {
      fail("ENTRY_PUBLISH_PROOF_INVALID");
    }
    const proof = envelope.proof;
    if (
      !exactFields(proof, ENTRY_PUBLISH_FIELDS) ||
      proof.purpose !== PURPOSE_ENTRY_PUBLISH ||
      !digest(proof.account_scope) ||
      !id(proof.store_id) ||
      !digest(proof.opening_digest) ||
      !id(proof.app_id) ||
      !entryOrigin(proof.entry_origin) ||
      !canonicalOrigin(proof.runtime_origin) ||
      proof.entry_origin === proof.runtime_origin ||
      !id(proof.deployment_id) ||
      !positive(proof.generation) ||
      !digest(proof.artifact_digest) ||
      !positive(proof.published_at)
    ) {
      fail("ENTRY_PUBLISH_PROOF_INVALID");
    }
    verifySeal(publicKey, proof, envelope.signature, "ENTRY_PUBLISH_PROOF_SIGNATURE_INVALID");
    return proof;
  };
  return { attest, verify: verify_, publicKey, keyId: fingerprint(publicKey) };
}

export function createIsolatedEvidenceAttestor({
  privateKey,
  publicKey,
  audience,
} = {}) {
  assertKeyPair(privateKey, publicKey);
  if (!canonicalOrigin(audience)) fail("INVALID_EVIDENCE_CONFIGURATION");
  const issue = (fields) => {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      fail("INVALID_EVIDENCE_INPUT");
    }
    if (
      !digest(fields.accountScope) ||
      !id(fields.merchantId) ||
      !id(fields.storeId) ||
      !digest(fields.openingDigest) ||
      !id(fields.appId) ||
      !entryOrigin(fields.entryOrigin) ||
      !canonicalOrigin(fields.runtimeOrigin) ||
      fields.entryOrigin === fields.runtimeOrigin ||
      !id(fields.deploymentId) ||
      !positive(fields.generation) ||
      !digest(fields.artifactDigest) ||
      !digest(fields.runningDigest) ||
      !digest(fields.instanceKeyThumbprint) ||
      !canonicalOrigin(fields.cardUrl) ||
      fields.cardUrl !== fields.runtimeOrigin ||
      !digest(fields.cardDigest) ||
      !digest(fields.entryPublishDigest) ||
      !digest(fields.controlProofDigest) ||
      !digest(fields.runtimeProofDigest) ||
      !positive(fields.entryPublishAt) ||
      !positive(fields.runtimeObservedAt) ||
      !positive(fields.issuedAt) ||
      !positive(fields.expiresAt) ||
      fields.expiresAt <= fields.issuedAt
    ) {
      fail("INVALID_EVIDENCE_INPUT");
    }
    const document = {
      purpose: PURPOSE_EVIDENCE,
      audience,
      account_scope: fields.accountScope,
      merchant_id: fields.merchantId,
      store_id: fields.storeId,
      opening_digest: fields.openingDigest,
      app_id: fields.appId,
      entry_origin: fields.entryOrigin,
      runtime_origin: fields.runtimeOrigin,
      deployment_id: fields.deploymentId,
      generation: fields.generation,
      artifact_digest: fields.artifactDigest,
      running_digest: fields.runningDigest,
      instance_key_thumbprint: fields.instanceKeyThumbprint,
      card_url: fields.cardUrl,
      card_digest: fields.cardDigest,
      entry_publish_digest: fields.entryPublishDigest,
      control_proof_digest: fields.controlProofDigest,
      runtime_proof_digest: fields.runtimeProofDigest,
      entry_publish_at: fields.entryPublishAt,
      runtime_observed_at: fields.runtimeObservedAt,
      evidence_issued_at: fields.issuedAt,
      evidence_expires_at: fields.expiresAt,
    };
    return { evidence: document, signature: seal(privateKey, document) };
  };
  const verify_ = (envelope) => {
    if (!exactFields(envelope, "evidence signature") || !envelope || typeof envelope !== "object") {
      fail("INSTALLATION_EVIDENCE_INVALID");
    }
    const evidence = envelope.evidence;
    if (
      !exactFields(evidence, EVIDENCE_FIELDS) ||
      evidence.purpose !== PURPOSE_EVIDENCE ||
      evidence.audience !== audience ||
      !digest(evidence.account_scope) ||
      !id(evidence.merchant_id) ||
      !id(evidence.store_id) ||
      !digest(evidence.opening_digest) ||
      !id(evidence.app_id) ||
      !entryOrigin(evidence.entry_origin) ||
      !canonicalOrigin(evidence.runtime_origin) ||
      evidence.entry_origin === evidence.runtime_origin ||
      !id(evidence.deployment_id) ||
      !positive(evidence.generation) ||
      !digest(evidence.artifact_digest) ||
      !digest(evidence.running_digest) ||
      evidence.running_digest !== evidence.artifact_digest ||
      !digest(evidence.instance_key_thumbprint) ||
      !canonicalOrigin(evidence.card_url) ||
      evidence.card_url !== evidence.runtime_origin ||
      !digest(evidence.card_digest) ||
      !digest(evidence.entry_publish_digest) ||
      !digest(evidence.control_proof_digest) ||
      !digest(evidence.runtime_proof_digest) ||
      !positive(evidence.entry_publish_at) ||
      !positive(evidence.runtime_observed_at) ||
      !positive(evidence.evidence_issued_at) ||
      !positive(evidence.evidence_expires_at) ||
      evidence.evidence_expires_at <= evidence.evidence_issued_at ||
      evidence.evidence_expires_at - evidence.evidence_issued_at > 300
    ) {
      fail("INSTALLATION_EVIDENCE_INVALID");
    }
    verifySeal(publicKey, evidence, envelope.signature, "INSTALLATION_EVIDENCE_SIGNATURE_INVALID");
    return evidence;
  };
  return { issue, verify: verify_, publicKey, keyId: fingerprint(publicKey), audience };
}

export function createOpeningGrantSigner({ privateKey, publicKey, audience } = {}) {
  assertKeyPair(privateKey, publicKey);
  if (!canonicalOrigin(audience)) fail("INVALID_GRANT_CONFIGURATION");
  const issue = (fields) => {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      fail("INVALID_GRANT_INPUT");
    }
    if (
      !id(fields.openingId) ||
      !digest(fields.consentDigest) ||
      !digest(fields.accountScope) ||
      !id(fields.merchantId) ||
      !id(fields.storeId) ||
      !id(fields.appId) ||
      !entryOrigin(fields.entryOrigin) ||
      !canonicalOrigin(fields.runtimeOrigin) ||
      fields.entryOrigin === fields.runtimeOrigin ||
      !id(fields.deploymentId) ||
      !positive(fields.generation) ||
      !digest(fields.evidenceDigest) ||
      !positive(fields.issuedAt) ||
      !positive(fields.expiresAt) ||
      fields.expiresAt <= fields.issuedAt
    ) {
      fail("INVALID_GRANT_INPUT");
    }
    const grant = {
      purpose: PURPOSE_GRANT,
      audience,
      opening_id: fields.openingId,
      consent_digest: fields.consentDigest,
      account_scope: fields.accountScope,
      merchant_id: fields.merchantId,
      store_id: fields.storeId,
      app_id: fields.appId,
      entry_origin: fields.entryOrigin,
      runtime_origin: fields.runtimeOrigin,
      deployment_id: fields.deploymentId,
      generation: fields.generation,
      evidence_digest: fields.evidenceDigest,
      issued_at: fields.issuedAt,
      expires_at: fields.expiresAt,
    };
    return { grant, signature: seal(privateKey, grant) };
  };
  const verify_ = (envelope) => {
    if (!exactFields(envelope, "grant signature") || !envelope || typeof envelope !== "object") {
      fail("OPENING_GRANT_INVALID");
    }
    const grant = envelope.grant;
    if (
      !exactFields(grant, GRANT_FIELDS) ||
      grant.purpose !== PURPOSE_GRANT ||
      grant.audience !== audience ||
      !id(grant.opening_id) ||
      !digest(grant.consent_digest) ||
      !digest(grant.account_scope) ||
      !id(grant.merchant_id) ||
      !id(grant.store_id) ||
      !id(grant.app_id) ||
      !entryOrigin(grant.entry_origin) ||
      !canonicalOrigin(grant.runtime_origin) ||
      grant.entry_origin === grant.runtime_origin ||
      !id(grant.deployment_id) ||
      !positive(grant.generation) ||
      !digest(grant.evidence_digest) ||
      !positive(grant.issued_at) ||
      !positive(grant.expires_at) ||
      grant.expires_at <= grant.issued_at
    ) {
      fail("OPENING_GRANT_INVALID");
    }
    verifySeal(publicKey, grant, envelope.signature, "OPENING_GRANT_SIGNATURE_INVALID");
    return grant;
  };
  return { issue, verify: verify_, publicKey, keyId: fingerprint(publicKey), audience };
}

export function createOpeningEvidenceChain({
  ledger,
  issuer,
  entryPublish,
  control,
  runtime,
  evidence,
  grant,
  audience,
  now = defaultNow,
  proofMaxAgeSeconds = 120,
  evidenceTtlSeconds = 240,
  grantTtlSeconds = 120,
} = {}) {
  if (
    !canonicalOrigin(audience) ||
    !positive(proofMaxAgeSeconds) ||
    !positive(evidenceTtlSeconds) ||
    !positive(grantTtlSeconds) ||
    evidenceTtlSeconds > 300 ||
    grantTtlSeconds > 300 ||
    !isPublic(issuer?.publicKey) ||
    !isPublic(entryPublish?.publicKey) ||
    !isPublic(control?.publicKey) ||
    !isPublic(runtime?.publicKey) ||
    !isPublic(evidence?.publicKey) ||
    !isPublic(grant?.publicKey) ||
    evidence.audience !== audience ||
    grant.audience !== audience
  ) {
    fail("INVALID_CHAIN_CONFIGURATION");
  }
  const roles = [
    issuer.publicKey,
    entryPublish.publicKey,
    control.publicKey,
    runtime.publicKey,
    evidence.publicKey,
    grant.publicKey,
  ].map(fingerprint);
  if (new Set(roles).size !== roles.length) fail("ROLE_KEY_CONFLICT");
  const service = createDeploymentService({
    ledger,
    issuer,
    control,
    runtime,
    now,
    proofMaxAgeSeconds,
  });
  const clock = () => {
    const value = now();
    if (!positive(value)) fail("INVALID_CLOCK");
    return value;
  };
  const storeFor = (actorAccountScope, storeId) => {
    if (!digest(actorAccountScope) || !id(storeId)) fail("INVALID_ACCOUNT_INPUT");
    const store = service.getStore(storeId);
    if (!store) fail("STORE_NOT_REGISTERED");
    if (store.account_scope !== actorAccountScope) fail("ACCOUNT_MISMATCH");
    return store;
  };
  const requireCurrentStore = (store) => {
    if (store.status === "withdrawn") fail("OWNER_WITHDRAWN");
    if (store.control_status === "lost") fail("CONTROL_LOST");
    if (store.status !== "active") fail("STORE_NEEDS_REVIEW");
  };
  const verifyEntryPublishProof = (envelope, record, store, actorAccountScope) => {
    const proof = entryPublish.verify(envelope);
    if (
      proof.account_scope !== actorAccountScope ||
      proof.account_scope !== store.account_scope ||
      proof.store_id !== store.store_id ||
      proof.opening_digest !== store.opening_digest ||
      proof.app_id !== store.app_id ||
      proof.app_id !== record.app_id ||
      proof.entry_origin === proof.runtime_origin ||
      proof.runtime_origin !== store.origin ||
      proof.runtime_origin !== record.origin ||
      proof.deployment_id !== record.deployment_id ||
      proof.generation !== record.generation ||
      proof.artifact_digest !== record.artifact_digest
    ) {
      fail("ENTRY_PUBLISH_PROOF_MISMATCH");
    }
    const at = clock();
    if (proof.published_at > at || at - proof.published_at > proofMaxAgeSeconds) {
      fail("ENTRY_PUBLISH_PROOF_STALE");
    }
    return proof;
  };
  const verifyControlProof = (envelope, record, store, actorAccountScope) => {
    const proof = control.verify(envelope);
    if (
      proof.account_scope !== actorAccountScope ||
      proof.account_scope !== store.account_scope ||
      proof.store_id !== store.store_id ||
      proof.opening_digest !== store.opening_digest ||
      proof.app_id !== record.app_id ||
      proof.origin !== record.origin ||
      proof.deployment_id !== record.deployment_id ||
      proof.generation !== record.generation
    ) {
      fail("CONTROL_PROOF_MISMATCH");
    }
    const at = clock();
    if (proof.observed_at > at || at - proof.observed_at > proofMaxAgeSeconds) {
      fail("CONTROL_PROOF_STALE");
    }
    return proof;
  };

  return {
    registerStore(identity) {
      return service.registerStore(identity);
    },
    getStore(storeId) {
      return service.getStore(storeId);
    },
    getDeployment(deploymentId) {
      return service.getDeployment(deploymentId);
    },
    currentDeployment(storeId) {
      return service.currentDeployment(storeId);
    },
    createDeployment({ actorAccountScope, ...input } = {}) {
      return service.createDeployment({ actorAccountScope, ...input });
    },
    publishToOriginalAddress({
      actorAccountScope,
      deploymentId,
      entryOrigin: entry,
      publishedAt,
      succeeded = true,
    } = {}) {
      if (typeof succeeded !== "boolean") fail("INVALID_PUBLISH_INPUT");
      const record = service.recordPublishResult({ actorAccountScope, deploymentId, succeeded });
      if (!succeeded) return { deployment: record };
      const store = storeFor(actorAccountScope, record.store_id);
      const at = publishedAt ?? clock();
      const entryPublishProof = entryPublish.attest({
        accountScope: actorAccountScope,
        storeId: store.store_id,
        openingDigest: store.opening_digest,
        appId: store.app_id,
        entryOrigin: entry,
        runtimeOrigin: store.origin,
        deploymentId: record.deployment_id,
        generation: record.generation,
        artifactDigest: record.artifact_digest,
        publishedAt: at,
      });
      return { deployment: record, entryPublishProof };
    },
    activateDeployment({
      actorAccountScope,
      signedRecord,
      entryPublishProof,
      controlProof,
      runtimeProof,
    } = {}) {
      const document = issuer.verify(signedRecord);
      const record = service.getDeployment(document.deployment_id);
      if (!record) fail("DEPLOYMENT_NOT_FOUND");
      const store = storeFor(actorAccountScope, record.store_id);
      if (document.rollback_of !== (record.rollback_of ?? null)) fail("DEPLOYMENT_RECORD_MISMATCH");
      verifyEntryPublishProof(entryPublishProof, record, store, actorAccountScope);
      return service.activateDeployment({
        actorAccountScope,
        signedRecord,
        controlProof,
        runtimeProof,
      });
    },
    issueInstallationEvidence({
      actorAccountScope,
      signedRecord,
      entryPublishProof,
      controlProof,
      runtimeProof,
      card,
    } = {}) {
      const document = issuer.verify(signedRecord);
      const record = service.getDeployment(document.deployment_id);
      if (!record) fail("DEPLOYMENT_NOT_FOUND");
      const store = storeFor(actorAccountScope, record.store_id);
      requireCurrentStore(store);
      if (
        !card ||
        typeof card !== "object" ||
        Array.isArray(card) ||
        !exactFields(card, "digest url") ||
        !canonicalOrigin(card.url) ||
        !digest(card.digest)
      ) {
        fail("INVALID_CARD");
      }
      if (card.url !== store.origin || card.url !== record.origin) fail("CARD_TARGET_MISMATCH");
      const entryProof = verifyEntryPublishProof(entryPublishProof, record, store, actorAccountScope);
      const controlProofValue = verifyControlProof(controlProof, record, store, actorAccountScope);
      const active = service.reverifyDeployment({ actorAccountScope, signedRecord, runtimeProof });
      const runtimeProofValue = runtime.verify(runtimeProof);
      if (
        active.status !== "active" ||
        active.deployment_id !== record.deployment_id ||
        service.currentDeployment(store.store_id)?.deployment_id !== record.deployment_id
      ) {
        fail("DEPLOYMENT_NOT_ACTIVE");
      }
      const at = clock();
      return evidence.issue({
        accountScope: store.account_scope,
        merchantId: store.merchant_id,
        storeId: store.store_id,
        openingDigest: store.opening_digest,
        appId: store.app_id,
        entryOrigin: entryProof.entry_origin,
        runtimeOrigin: store.origin,
        deploymentId: active.deployment_id,
        generation: active.generation,
        artifactDigest: active.artifact_digest,
        runningDigest: runtimeProofValue.running_digest,
        instanceKeyThumbprint: active.instance_key_thumbprint,
        cardUrl: card.url,
        cardDigest: card.digest,
        entryPublishDigest: documentDigest(entryPublishProof),
        controlProofDigest: documentDigest(controlProof),
        runtimeProofDigest: documentDigest(runtimeProof),
        entryPublishAt: entryProof.published_at,
        runtimeObservedAt: runtimeProofValue.observed_at,
        issuedAt: at,
        expiresAt: at + evidenceTtlSeconds,
      });
    },
    issueOpeningGrant({
      actorAccountScope,
      installationEvidence,
      openingId,
      consentDigest,
    } = {}) {
      if (!id(openingId) || !digest(consentDigest)) fail("INVALID_GRANT_INPUT");
      const verified = evidence.verify(installationEvidence);
      if (verified.account_scope !== actorAccountScope) fail("ACCOUNT_MISMATCH");
      const store = storeFor(actorAccountScope, verified.store_id);
      requireCurrentStore(store);
      const at = clock();
      if (at < verified.evidence_issued_at || at >= verified.evidence_expires_at) {
        fail("EVIDENCE_EXPIRED");
      }
      const current = service.currentDeployment(store.store_id);
      if (
        !current ||
        current.status !== "active" ||
        current.deployment_id !== verified.deployment_id ||
        current.generation !== verified.generation ||
        current.artifact_digest !== verified.artifact_digest ||
        current.origin !== verified.runtime_origin ||
        verified.entry_origin === verified.runtime_origin ||
        verified.card_url !== verified.runtime_origin
      ) {
        fail("EVIDENCE_STALE");
      }
      return grant.issue({
        openingId,
        consentDigest,
        accountScope: verified.account_scope,
        merchantId: verified.merchant_id,
        storeId: verified.store_id,
        appId: verified.app_id,
        entryOrigin: verified.entry_origin,
        runtimeOrigin: verified.runtime_origin,
        deploymentId: verified.deployment_id,
        generation: verified.generation,
        evidenceDigest: documentDigest(installationEvidence),
        issuedAt: at,
        expiresAt: at + grantTtlSeconds,
      });
    },
    verifyOpeningGrant({ openingGrant } = {}) {
      const verified = grant.verify(openingGrant);
      const at = clock();
      if (at < verified.issued_at || at >= verified.expires_at) fail("OPENING_GRANT_EXPIRED");
      const store = storeFor(verified.account_scope, verified.store_id);
      requireCurrentStore(store);
      const current = service.currentDeployment(store.store_id);
      if (
        !current ||
        current.status !== "active" ||
        current.deployment_id !== verified.deployment_id ||
        current.generation !== verified.generation ||
        current.origin !== verified.runtime_origin
      ) {
        fail("OPENING_GRANT_REVOKED");
      }
      return verified;
    },
    withdrawStore({ actorAccountScope, storeId, appId, origin: targetOrigin } = {}) {
      return service.withdrawStore({ actorAccountScope, storeId, appId, origin: targetOrigin });
    },
    reportControlLost({ actorAccountScope, storeId, appId, origin: targetOrigin } = {}) {
      const store = storeFor(actorAccountScope, storeId);
      if (store.app_id !== appId || store.origin !== targetOrigin) fail("STORE_MISMATCH");
      return ledger.reportControlLost({
        storeId,
        accountScope: actorAccountScope,
        appId,
        origin: targetOrigin,
      });
    },
  };
}
