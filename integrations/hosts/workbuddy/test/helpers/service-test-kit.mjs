/** Shared helpers for the deployment-service acceptance tests.
 *
 * Reuses the ledger harness (private temp dir, injected clock, close/cleanup)
 * and adds: deterministic Ed25519 role keys, a three-role signing stack, and a
 * service fixture whose wrappers always describe a valid call — overrides
 * introduce the deviation under test.
 */
import { strict as assert } from "node:assert";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { join } from "node:path";
import {
  DeploymentServiceError,
  createControlAttestor,
  createDeploymentIssuer,
  createDeploymentService,
  createRuntimeVerifier,
} from "../../kiwi-merchant-buddy/platform/deployment-service.mjs";
import {
  StoreDeploymentError,
} from "../../kiwi-merchant-buddy/platform/store-deployment-ledger.mjs";
import {
  BASE_TIME,
  DEFAULT_PROOF_MAX_AGE_SECONDS,
  DEFAULT_TTL_SECONDS,
  INSTANCE_KEY,
  captureError,
  createHarness,
  digest,
  makeClock,
  readRawState,
} from "./ledger-test-kit.mjs";

export {
  BASE_TIME,
  DEFAULT_PROOF_MAX_AGE_SECONDS,
  DEFAULT_TTL_SECONDS,
  INSTANCE_KEY,
  captureError,
  createHarness,
  digest,
  makeClock,
  readRawState,
};

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/** Deterministic Ed25519 pair: the same seed label yields the same keys everywhere. */
export function keyPair(seedLabel) {
  const seed = createHash("sha256").update(`kiwi-service-qa:key:${seedLabel}`).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  return { privateKey, publicKey: createPublicKey(privateKey) };
}

export const ROLE_SEEDS = { issuer: "issuer", control: "control", runtime: "runtime" };

/** Same canonical form the platform signs over: sorted keys, JSON values. */
export function canonical(value) {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(value[key]))
      .join(",") +
    "}"
  );
}

/** Signs a document directly with any private key (for wrong-role-key tests). */
export function signWith(privateKey, document) {
  return sign(null, Buffer.from(canonical(document), "utf8"), privateKey).toString("hex");
}

const describeError = (error) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/**
 * Service-layer rejection. The failure may come from the service
 * (DeploymentServiceError) or surface a ledger code through it
 * (StoreDeploymentError); `name` pins the origin when that matters.
 */
export async function expectServiceCode(action, code, { label = "", name } = {}) {
  const error = await captureError(action);
  const what = label ? `${label} → ` : "";
  assert.ok(error, `${what}期望拒绝（${code}），但调用成功并返回了结果`);
  assert.ok(
    error instanceof DeploymentServiceError || error instanceof StoreDeploymentError,
    `${what}期望 DeploymentServiceError/StoreDeploymentError(${code})，实际抛出 ${describeError(error)}`,
  );
  if (name) {
    assert.equal(error.name, name, `${what}错误应来自 ${name}，实际 ${error.name}`);
  }
  assert.equal(error.code, code, `${what}错误码不符合`);
  return error;
}

/** Swaps one string field inside an already-signed document (tampering helper). */
export function withField(document, field, value) {
  return { ...document, [field]: value };
}

/**
 * One registered store plus a full signing stack and convenience wrappers.
 * Every wrapper defaults to a valid call; overrides introduce the deviation.
 */
export function createServiceFixture(h, { store = {}, ledger: ledgerOptions = {}, service: serviceOptions = {} } = {}) {
  const clock = makeClock();
  const dir = h.tempDir();
  const dbPath = join(dir, "ledger.sqlite");
  const options = { now: clock.now, ...ledgerOptions };
  const ledger = h.open(dbPath, options);

  const keys = Object.fromEntries(
    Object.entries(ROLE_SEEDS).map(([role, seed]) => [role, keyPair(seed)]),
  );
  const issuer = createDeploymentIssuer(keys.issuer);
  const control = createControlAttestor({ ...keys.control, now: clock.now });
  const runtime = createRuntimeVerifier({ ...keys.runtime, verifierId: "qa_verifier", now: clock.now });
  const service = createDeploymentService({ ledger, issuer, control, runtime, now: clock.now, ...serviceOptions });

  const identity = {
    accountScope: digest("account:default"),
    merchantId: "merchant_default",
    storeId: "store_default",
    openingDigest: digest("opening:default"),
    appId: "app_default",
    origin: "https://default.example.com",
    ...store,
  };
  service.registerStore(identity);

  let requests = 0;
  const create = (overrides = {}) => {
    requests += 1;
    return service.createDeployment({
      actorAccountScope: identity.accountScope,
      storeId: identity.storeId,
      requestId: `request_${requests}`,
      openingDigest: identity.openingDigest,
      appId: identity.appId,
      origin: identity.origin,
      artifactDigest: digest(`artifact:${requests}`),
      instanceKeyThumbprint: INSTANCE_KEY,
      ...overrides,
    });
  };
  const publish = (deployment, succeeded = true, overrides = {}) =>
    service.recordPublishResult({
      actorAccountScope: identity.accountScope,
      deploymentId: deployment.deployment_id,
      succeeded,
      ...overrides,
    });
  const attest = (deployment, overrides = {}) =>
    control.attest({
      accountScope: identity.accountScope,
      storeId: identity.storeId,
      openingDigest: identity.openingDigest,
      appId: identity.appId,
      origin: identity.origin,
      deploymentId: deployment.deployment_id,
      generation: deployment.generation,
      observedAt: clock.value,
      ...overrides,
    });
  const measure = (deployment, overrides = {}) =>
    runtime.measure({ deployment, observedAt: clock.value, ...overrides });
  /** Full valid activation input for `deployment` (record re-issued from the row). */
  const activation = (deployment, { signedRecord, ...overrides } = {}) => ({
    actorAccountScope: identity.accountScope,
    signedRecord: signedRecord ?? issuer.issue(deployment),
    controlProof: attest(deployment, overrides.control ?? {}),
    runtimeProof: measure(deployment, overrides.runtime ?? {}),
  });
  const claim = (deployment, overrides = {}) =>
    service.claimDeployment({
      actorAccountScope: identity.accountScope,
      deploymentId: deployment.deployment_id,
      instanceKeyThumbprint: deployment.instance_key_thumbprint ?? INSTANCE_KEY,
      ...overrides,
    });
  const reverify = (deployment, overrides = {}) =>
    service.reverifyDeployment({
      actorAccountScope: identity.accountScope,
      signedRecord: overrides.signedRecord ?? issuer.issue(deployment),
      runtimeProof: overrides.runtimeProof ?? measure(deployment),
      ...overrides,
    });
  const withdraw = (overrides = {}) =>
    service.withdrawStore({
      actorAccountScope: identity.accountScope,
      storeId: identity.storeId,
      appId: identity.appId,
      origin: identity.origin,
      ...overrides,
    });
  const current = () => service.currentDeployment(identity.storeId);
  /** register → create → publish → attest+measure → activate, all valid. */
  const activateNew = (createOverrides = {}) => {
    const { deployment, signedRecord } = create(createOverrides);
    publish(deployment);
    const active = service.activateDeployment({
      actorAccountScope: identity.accountScope,
      signedRecord,
      controlProof: attest(deployment),
      runtimeProof: measure(deployment),
    });
    return { deployment, signedRecord, active };
  };

  return {
    clock,
    dir,
    dbPath,
    identity,
    keys,
    issuer,
    control,
    runtime,
    service,
    ledger,
    create,
    publish,
    attest,
    measure,
    activation,
    claim,
    reverify,
    withdraw,
    current,
    activateNew,
    reopen(overrides = {}) {
      return createDeploymentService({
        ledger: h.open(dbPath, { ...options, ...overrides.ledger }),
        issuer,
        control,
        runtime,
        now: clock.now,
        ...overrides.service,
      });
    },
  };
}
