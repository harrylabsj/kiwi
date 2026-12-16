/** Isolated trusted-host signing and verification layer over the
 * store-deployment ledger. This is the next slice of the autonomous
 * verification design:
 *   - the deployment service signs an immutable deployment record envelope;
 *   - a separate control attestor signs the current account/application control;
 *   - a separate runtime verifier signs the independently observed runtime
 *     measurement;
 *   - activation requires all three signatures to validate and the actor
 *     account to match the registered store.
 *
 * It is self-contained, performs no network or filesystem I/O, and never reads
 * credentials. Keys are caller-supplied Ed25519 KeyObjects for isolated tests
 * or a future provisioned service.
 */
import { createPublicKey, sign, verify } from "node:crypto";

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const SIGNATURE = /^[a-f0-9]{128}$/;
const DEPLOYMENT_RECORD_PURPOSE = "kiwi.deployment-record.v1";
const RUNTIME_PROOF_PURPOSE = "kiwi.runtime-verification.v1";
const CONTROL_PROOF_PURPOSE = "kiwi.deployment-control.v1";
const DEPLOYMENT_RECORD_FIELDS =
  "app_id artifact_digest deployment_id expires_at generation instance_key_thumbprint issued_at opening_digest origin purpose rollback_of store_id";
const RUNTIME_PROOF_FIELDS =
  "app_id deployment_id observed_at origin purpose running_digest verifier";
const CONTROL_PROOF_FIELDS =
  "account_scope app_id deployment_id generation observed_at opening_digest origin purpose store_id";

export class DeploymentServiceError extends Error {
  constructor(code) {
    super(code);
    this.name = "DeploymentServiceError";
    this.code = code;
  }
}

const fail = (code) => {
  throw new DeploymentServiceError(code);
};
const digest = (value) => typeof value === "string" && DIGEST.test(value);
const id = (value) => typeof value === "string" && ID.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const origin = (value) => {
  if (typeof value !== "string" || !value.startsWith("https://") || value !== value.toLowerCase()) {
    return false;
  }
  try {
    return new URL(value).origin === value && !value.endsWith("/");
  } catch {
    return false;
  }
};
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
const isPublicKey = (key) => key?.type === "public" && key.asymmetricKeyType === "ed25519";
const isPrivateKey = (key) => key?.type === "private" && key.asymmetricKeyType === "ed25519";
const keyFingerprint = (key) => key.export({ format: "der", type: "spki" }).toString("hex");
const assertKeyPair = (privateKey, publicKey) => {
  if (!isPrivateKey(privateKey) || !isPublicKey(publicKey)) fail("ROLE_KEY_INVALID");
  if (keyFingerprint(createPublicKey(privateKey)) !== keyFingerprint(publicKey)) {
    fail("ROLE_KEY_INVALID");
  }
};
const seal = (privateKey, document) =>
  sign(null, Buffer.from(canonical(document), "utf8"), privateKey).toString("hex");
const verifySeal = (publicKey, document, signature, code) => {
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) fail(code);
  const good = verify(
    null,
    Buffer.from(canonical(document), "utf8"),
    publicKey,
    Buffer.from(signature, "hex"),
  );
  if (!good) fail(code);
};

function validateDeploymentDocument(record, code) {
  if (
    !exactFields(record, DEPLOYMENT_RECORD_FIELDS) ||
    record.purpose !== DEPLOYMENT_RECORD_PURPOSE ||
    !id(record.deployment_id) ||
    !id(record.store_id) ||
    !digest(record.opening_digest) ||
    !id(record.app_id) ||
    !origin(record.origin) ||
    !digest(record.artifact_digest) ||
    !digest(record.instance_key_thumbprint) ||
    !positive(record.generation) ||
    (record.rollback_of !== null && !id(record.rollback_of)) ||
    !positive(record.issued_at) ||
    !positive(record.expires_at) ||
    record.expires_at <= record.issued_at
  ) {
    fail(code);
  }
  return record;
}

export function createDeploymentIssuer({ privateKey, publicKey } = {}) {
  assertKeyPair(privateKey, publicKey);
  const issue = (record) => {
    if (
      !record ||
      typeof record !== "object" ||
      !id(record.deployment_id) ||
      !id(record.store_id) ||
      !digest(record.opening_digest) ||
      !id(record.app_id) ||
      !origin(record.origin) ||
      !digest(record.artifact_digest) ||
      !digest(record.instance_key_thumbprint) ||
      !positive(record.generation) ||
      (record.rollback_of !== null && !id(record.rollback_of)) ||
      !positive(record.created_at) ||
      !positive(record.expires_at) ||
      record.expires_at <= record.created_at
    ) {
      fail("INVALID_DEPLOYMENT_RECORD");
    }
    const document = {
      purpose: DEPLOYMENT_RECORD_PURPOSE,
      deployment_id: record.deployment_id,
      store_id: record.store_id,
      opening_digest: record.opening_digest,
      app_id: record.app_id,
      origin: record.origin,
      artifact_digest: record.artifact_digest,
      instance_key_thumbprint: record.instance_key_thumbprint,
      generation: record.generation,
      rollback_of: record.rollback_of ?? null,
      issued_at: record.created_at,
      expires_at: record.expires_at,
    };
    return { record: document, signature: seal(privateKey, document) };
  };
  const verify_ = (envelope) => {
    if (
      !exactFields(envelope, "record signature") ||
      !envelope ||
      typeof envelope !== "object"
    ) {
      fail("DEPLOYMENT_RECORD_INVALID");
    }
    const document = validateDeploymentDocument(envelope.record, "DEPLOYMENT_RECORD_INVALID");
    verifySeal(publicKey, document, envelope.signature, "DEPLOYMENT_RECORD_SIGNATURE_INVALID");
    return document;
  };
  return { issue, verify: verify_, publicKey, keyId: keyFingerprint(publicKey) };
}

export function createRuntimeVerifier({
  privateKey,
  publicKey,
  verifierId,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  assertKeyPair(privateKey, publicKey);
  if (!id(verifierId)) fail("INVALID_VERIFIER_ID");
  const measure = ({ deployment, runningDigest, observedAt } = {}) => {
    const at = observedAt ?? now();
    if (
      !deployment ||
      typeof deployment !== "object" ||
      !id(deployment.deployment_id) ||
      !id(deployment.app_id) ||
      !origin(deployment.origin) ||
      !digest(deployment.artifact_digest) ||
      !positive(at)
    ) {
      fail("INVALID_RUNTIME_MEASUREMENT");
    }
    const digestValue = runningDigest ?? deployment.artifact_digest;
    if (!digest(digestValue)) fail("INVALID_RUNTIME_MEASUREMENT");
    const proof = {
      purpose: RUNTIME_PROOF_PURPOSE,
      verifier: verifierId,
      deployment_id: deployment.deployment_id,
      app_id: deployment.app_id,
      origin: deployment.origin,
      running_digest: digestValue,
      observed_at: at,
    };
    return { proof, signature: seal(privateKey, proof) };
  };
  const verify_ = (envelope) => {
    if (!exactFields(envelope, "proof signature") || !envelope || typeof envelope !== "object") {
      fail("RUNTIME_PROOF_INVALID");
    }
    const proof = envelope.proof;
    if (
      !exactFields(proof, RUNTIME_PROOF_FIELDS) ||
      proof.purpose !== RUNTIME_PROOF_PURPOSE ||
      !id(proof.verifier) ||
      !id(proof.deployment_id) ||
      !id(proof.app_id) ||
      !origin(proof.origin) ||
      !digest(proof.running_digest) ||
      !positive(proof.observed_at)
    ) {
      fail("RUNTIME_PROOF_INVALID");
    }
    verifySeal(publicKey, proof, envelope.signature, "RUNTIME_PROOF_SIGNATURE_INVALID");
    return proof;
  };
  return { measure, verify: verify_, publicKey, keyId: keyFingerprint(publicKey) };
}

export function createControlAttestor({
  privateKey,
  publicKey,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  assertKeyPair(privateKey, publicKey);
  const attest = ({
    accountScope,
    storeId,
    openingDigest,
    appId,
    origin: targetOrigin,
    deploymentId,
    generation,
    observedAt,
  } = {}) => {
    const at = observedAt ?? now();
    if (
      !digest(accountScope) ||
      !id(storeId) ||
      !digest(openingDigest) ||
      !id(appId) ||
      !origin(targetOrigin) ||
      !id(deploymentId) ||
      !positive(generation) ||
      !positive(at)
    ) {
      fail("INVALID_CONTROL_PROOF_INPUT");
    }
    const proof = {
      purpose: CONTROL_PROOF_PURPOSE,
      account_scope: accountScope,
      store_id: storeId,
      opening_digest: openingDigest,
      app_id: appId,
      origin: targetOrigin,
      deployment_id: deploymentId,
      generation,
      observed_at: at,
    };
    return { proof, signature: seal(privateKey, proof) };
  };
  const verify_ = (envelope) => {
    if (!exactFields(envelope, "proof signature") || !envelope || typeof envelope !== "object") {
      fail("CONTROL_PROOF_INVALID");
    }
    const proof = envelope.proof;
    if (
      !exactFields(proof, CONTROL_PROOF_FIELDS) ||
      proof.purpose !== CONTROL_PROOF_PURPOSE ||
      !digest(proof.account_scope) ||
      !id(proof.store_id) ||
      !digest(proof.opening_digest) ||
      !id(proof.app_id) ||
      !origin(proof.origin) ||
      !id(proof.deployment_id) ||
      !positive(proof.generation) ||
      !positive(proof.observed_at)
    ) {
      fail("CONTROL_PROOF_INVALID");
    }
    verifySeal(publicKey, proof, envelope.signature, "CONTROL_PROOF_SIGNATURE_INVALID");
    return proof;
  };
  return { attest, verify: verify_, publicKey, keyId: keyFingerprint(publicKey) };
}

export function createDeploymentService({
  ledger,
  issuer,
  control,
  runtime,
  now = () => Math.floor(Date.now() / 1000),
  proofMaxAgeSeconds = 120,
} = {}) {
  if (
    !ledger ||
    typeof ledger.registerStore !== "function" ||
    typeof ledger.createDeployment !== "function" ||
    typeof ledger.activateDeployment !== "function" ||
    typeof ledger.reverifyDeployment !== "function" ||
    typeof ledger.getStore !== "function" ||
    typeof ledger.getDeployment !== "function" ||
    typeof issuer?.verify !== "function" ||
    typeof control?.verify !== "function" ||
    typeof runtime?.verify !== "function" ||
    !positive(proofMaxAgeSeconds) ||
    !isPublicKey(issuer.publicKey) ||
    !isPublicKey(control.publicKey) ||
    !isPublicKey(runtime.publicKey)
  ) {
    fail("INVALID_SERVICE_CONFIGURATION");
  }
  const roleKeys = new Set([
    keyFingerprint(issuer.publicKey),
    keyFingerprint(control.publicKey),
    keyFingerprint(runtime.publicKey),
  ]);
  if (roleKeys.size !== 3) fail("ROLE_KEY_CONFLICT");

  const clock = () => {
    const value = now();
    if (!positive(value)) fail("INVALID_CLOCK");
    return value;
  };
  const storeFor = (actorAccountScope, storeId) => {
    if (!digest(actorAccountScope) || !id(storeId)) fail("INVALID_ACCOUNT_INPUT");
    const store = ledger.getStore(storeId);
    // A missing store and a foreign store are indistinguishable to the caller
    // so the service does not reveal whether a store id exists.
    if (!store || store.account_scope !== actorAccountScope) fail("ACCOUNT_MISMATCH");
    return store;
  };
  const deploymentFor = (actorAccountScope, deploymentId) => {
    if (!id(deploymentId)) fail("INVALID_DEPLOYMENT_INPUT");
    const record = ledger.getDeployment(deploymentId);
    if (!record) fail("DEPLOYMENT_NOT_FOUND");
    const store = storeFor(actorAccountScope, record.store_id);
    return { record, store };
  };
  const verifyDeploymentEnvelope = (envelope, expected) => {
    const document = issuer.verify(envelope);
    if (
      expected &&
      (document.deployment_id !== expected.deployment_id ||
        document.store_id !== expected.store_id ||
        document.opening_digest !== expected.opening_digest ||
        document.app_id !== expected.app_id ||
        document.origin !== expected.origin ||
        document.artifact_digest !== expected.artifact_digest ||
        document.instance_key_thumbprint !== expected.instance_key_thumbprint ||
        document.generation !== expected.generation ||
        document.rollback_of !== (expected.rollback_of ?? null) ||
        document.issued_at !== expected.created_at ||
        document.expires_at !== expected.expires_at)
    ) {
      fail("DEPLOYMENT_RECORD_MISMATCH");
    }
    return document;
  };
  const verifyControl = (envelope, store, document) => {
    const proof = control.verify(envelope);
    const at = clock();
    if (
      proof.account_scope !== store.account_scope ||
      proof.store_id !== store.store_id ||
      proof.opening_digest !== store.opening_digest ||
      proof.app_id !== document.app_id ||
      proof.origin !== document.origin ||
      proof.deployment_id !== document.deployment_id ||
      proof.generation !== document.generation
    ) {
      fail("CONTROL_PROOF_MISMATCH");
    }
    if (proof.observed_at > at || at - proof.observed_at > proofMaxAgeSeconds) {
      fail("CONTROL_PROOF_STALE");
    }
    return proof;
  };
  const verifyRuntime = (envelope) => runtime.verify(envelope);

  return {
    registerStore(identity) {
      return ledger.registerStore(identity);
    },
    getStore(storeId) {
      return ledger.getStore(storeId);
    },
    getDeployment(deploymentId) {
      return ledger.getDeployment(deploymentId);
    },
    currentDeployment(storeId) {
      return ledger.currentDeployment(storeId);
    },
    createDeployment({ actorAccountScope, ...input } = {}) {
      storeFor(actorAccountScope, input.storeId);
      const deployment = ledger.createDeployment(input);
      const signedRecord = issuer.issue(deployment);
      return { deployment, signedRecord };
    },
    recordPublishResult({ actorAccountScope, deploymentId, succeeded } = {}) {
      deploymentFor(actorAccountScope, deploymentId);
      return ledger.recordPublishResult({ deploymentId, succeeded });
    },
    claimDeployment({ actorAccountScope, deploymentId, instanceKeyThumbprint } = {}) {
      deploymentFor(actorAccountScope, deploymentId);
      return ledger.claimDeployment({ deploymentId, instanceKeyThumbprint });
    },
    activateDeployment({ actorAccountScope, signedRecord, controlProof, runtimeProof } = {}) {
      const document = verifyDeploymentEnvelope(signedRecord);
      const { record, store } = deploymentFor(actorAccountScope, document.deployment_id);
      verifyDeploymentEnvelope(signedRecord, record);
      verifyControl(controlProof, store, document);
      const proof = verifyRuntime(runtimeProof);
      return ledger.activateDeployment({
        deploymentId: document.deployment_id,
        runtimeProof: proof,
      });
    },
    reverifyDeployment({ actorAccountScope, signedRecord, runtimeProof } = {}) {
      const document = verifyDeploymentEnvelope(signedRecord);
      const { record } = deploymentFor(actorAccountScope, document.deployment_id);
      verifyDeploymentEnvelope(signedRecord, record);
      const proof = verifyRuntime(runtimeProof);
      return ledger.reverifyDeployment({
        deploymentId: document.deployment_id,
        runtimeProof: proof,
      });
    },
    withdrawStore({ actorAccountScope, storeId, appId, origin: targetOrigin } = {}) {
      const store = storeFor(actorAccountScope, storeId);
      if (store.app_id !== appId || store.origin !== targetOrigin) fail("STORE_MISMATCH");
      return ledger.withdrawStore({
        storeId,
        accountScope: actorAccountScope,
        appId,
        origin: targetOrigin,
      });
    },
  };
}
