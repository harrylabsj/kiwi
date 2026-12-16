/** Shared helpers for the opening-evidence-chain acceptance tests.
 *
 * Reuses the service harness (private temp dir, injected clock, deterministic
 * Ed25519 role keys, canonical serialization) and adds a six-role chain
 * fixture: issuer / entry publish / control / runtime / evidence / grant, a
 * registered store whose runtime origin is distinct from its WorkBuddy entry
 * origin, and convenience wrappers whose defaults always describe a valid
 * call — overrides introduce the deviation under test.
 */
import { strict as assert } from "node:assert";
import { createHash, verify } from "node:crypto";
import { join } from "node:path";
import {
  createControlAttestor,
  createDeploymentIssuer,
  createRuntimeVerifier,
} from "../../kiwi-merchant-buddy/platform/deployment-service.mjs";
import {
  createEntryPublishAttestor,
  createIsolatedEvidenceAttestor,
  createOpeningEvidenceChain,
  createOpeningGrantSigner,
} from "../../kiwi-merchant-buddy/platform/opening-evidence-chain.mjs";
import {
  BASE_TIME,
  INSTANCE_KEY,
  captureError,
  createHarness,
  digest,
  expectServiceCode,
  keyPair,
  makeClock,
  readRawState,
  canonical,
  signWith,
} from "./service-test-kit.mjs";

export {
  BASE_TIME,
  INSTANCE_KEY,
  captureError,
  createHarness,
  digest,
  expectServiceCode,
  makeClock,
  readRawState,
  canonical,
  signWith,
};

export const AUDIENCE = "https://qa-audience.example.com";
export const CHAIN_ROLE_SEEDS = {
  issuer: "chain-issuer",
  entryPublish: "chain-entry-publish",
  control: "chain-control",
  runtime: "chain-runtime",
  evidence: "chain-evidence",
  grant: "chain-grant",
};
export const CHAIN_ROLES = Object.keys(CHAIN_ROLE_SEEDS);

/** sha256 over the canonical form of an envelope — what evidence/grant bind. */
export function documentDigest(document) {
  return "sha256:" + createHash("sha256").update(canonical(document), "utf8").digest("hex");
}

/** Independently checks `signature` over `document` with a role public key. */
export function assertSealedBy(publicKey, document, signature, label) {
  assert.equal(typeof signature, "string", `${label}：签名必须是 hex 字符串`);
  assert.match(signature, /^[0-9a-f]{128}$/, `${label}：签名必须是 128 位 hex`);
  const ok = verify(
    null,
    Buffer.from(canonical(document), "utf8"),
    publicKey,
    Buffer.from(signature, "hex"),
  );
  assert.ok(ok, `${label}：签名无法用对应角色公钥独立验证`);
}

/**
 * One registered store plus the full six-role chain and convenience wrappers.
 * The store origin is a plain https runtime origin; the entry origin is the
 * matching `*.app.workbuddy.host` label.
 */
export function createChainFixture(
  h,
  { store = {}, ledger: ledgerOptions = {}, chain: chainOptions = {}, register = true } = {},
) {
  const clock = makeClock();
  const dir = h.tempDir();
  const dbPath = join(dir, "ledger.sqlite");
  const options = { now: clock.now, ...ledgerOptions };
  const ledger = h.open(dbPath, options);

  const keys = Object.fromEntries(
    Object.entries(CHAIN_ROLE_SEEDS).map(([role, seed]) => [role, keyPair(seed)]),
  );
  const issuer = createDeploymentIssuer(keys.issuer);
  const entryPublish = createEntryPublishAttestor({ ...keys.entryPublish, now: clock.now });
  const control = createControlAttestor({ ...keys.control, now: clock.now });
  const runtime = createRuntimeVerifier({
    ...keys.runtime,
    verifierId: "qa_chain_runtime",
    now: clock.now,
  });
  const evidence = createIsolatedEvidenceAttestor({ ...keys.evidence, audience: AUDIENCE });
  const grant = createOpeningGrantSigner({ ...keys.grant, audience: AUDIENCE });
  const chain = createOpeningEvidenceChain({
    ledger,
    issuer,
    entryPublish,
    control,
    runtime,
    evidence,
    grant,
    audience: AUDIENCE,
    now: clock.now,
    ...chainOptions,
  });

  const identity = {
    accountScope: digest("chain-account:default"),
    merchantId: "merchant_chain_default",
    storeId: "store_chain_default",
    openingDigest: digest("chain-opening:default"),
    appId: "app_chain_default",
    origin: "https://chain-default.runtime.example.com",
    ...store,
  };
  if (register) chain.registerStore(identity);
  const entryOrigin = `https://${identity.storeId.replaceAll("_", "-")}.app.workbuddy.host`;

  let requests = 0;
  const create = (overrides = {}) => {
    requests += 1;
    return chain.createDeployment({
      actorAccountScope: identity.accountScope,
      storeId: identity.storeId,
      requestId: `request_${requests}`,
      openingDigest: identity.openingDigest,
      appId: identity.appId,
      origin: identity.origin,
      artifactDigest: digest(`chain-artifact:${requests}`),
      instanceKeyThumbprint: INSTANCE_KEY,
      ...overrides,
    });
  };
  const publish = (deployment, overrides = {}) =>
    chain.publishToOriginalAddress({
      actorAccountScope: identity.accountScope,
      deploymentId: deployment.deployment_id,
      entryOrigin,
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
  const card = (overrides = {}) => ({
    url: identity.origin,
    digest: digest("chain-card:default"),
    ...overrides,
  });
  const controlProofFor = (deployment, overrides = {}) =>
    overrides.controlProof ?? attest(deployment, overrides.control);
  const runtimeProofFor = (deployment, overrides = {}) =>
    overrides.runtimeProof ?? measure(deployment, overrides.runtime);
  const activate = (deployment, signedRecord, entryPublishProof, overrides = {}) =>
    chain.activateDeployment({
      actorAccountScope: identity.accountScope,
      signedRecord,
      entryPublishProof,
      controlProof: controlProofFor(deployment, overrides),
      runtimeProof: runtimeProofFor(deployment, overrides),
    });
  const evidenceFor = (deployment, signedRecord, entryPublishProof, overrides = {}) =>
    chain.issueInstallationEvidence({
      actorAccountScope: identity.accountScope,
      signedRecord,
      entryPublishProof,
      controlProof: controlProofFor(deployment, overrides),
      runtimeProof: runtimeProofFor(deployment, overrides),
      card: overrides.card ?? card(),
    });
  const grantFor = (evidenceEnvelope, overrides = {}) =>
    chain.issueOpeningGrant({
      actorAccountScope: identity.accountScope,
      installationEvidence: evidenceEnvelope,
      openingId: "opening_chain_default",
      consentDigest: digest("chain-consent:default"),
      ...overrides,
    });
  /** create → publish，返回进入激活所需的全套输入。 */
  const stage = (createOverrides = {}, publishOverrides = {}) => {
    const { deployment, signedRecord } = create(createOverrides);
    const { deployment: published, entryPublishProof } = publish(deployment, publishOverrides);
    return { deployment: published, signedRecord, entryPublishProof };
  };
  /** register → create → publish → activate → evidence → grant → verify. */
  const runChain = (createOverrides = {}) => {
    const { deployment, signedRecord } = create(createOverrides);
    const { deployment: published, entryPublishProof } = publish(deployment);
    return runChainFrom({
      deployment: published,
      signedRecord,
      entryPublishProof,
    });
  };
  /** 已推进到 published 的记录 → 激活 → 证据 → grant → verify。 */
  const runChainFrom = (staged) => {
    const active = activate(staged.deployment, staged.signedRecord, staged.entryPublishProof);
    const evidenceEnvelope = evidenceFor(staged.deployment, staged.signedRecord, staged.entryPublishProof);
    const grantEnvelope = grantFor(evidenceEnvelope);
    const verified = chain.verifyOpeningGrant({ openingGrant: grantEnvelope });
    return {
      ...staged,
      active,
      evidenceEnvelope,
      grantEnvelope,
      verified,
    };
  };
  const current = () => chain.currentDeployment(identity.storeId);

  return {
    clock,
    dir,
    dbPath,
    identity,
    entryOrigin,
    audience: AUDIENCE,
    keys,
    ledger,
    issuer,
    entryPublish,
    control,
    runtime,
    evidence,
    grant,
    chain,
    create,
    publish,
    attest,
    measure,
    card,
    stage,
    activate,
    evidenceFor,
    grantFor,
    runChain,
    runChainFrom,
    current,
  };
}
