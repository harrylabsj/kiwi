import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createControlAttestor,
  createDeploymentIssuer,
  createRuntimeVerifier,
} from "../kiwi-merchant-buddy/platform/deployment-service.mjs";
import {
  createEntryPublishAttestor,
  createIsolatedEvidenceAttestor,
  createOpeningEvidenceChain,
  createOpeningGrantSigner,
} from "../kiwi-merchant-buddy/platform/opening-evidence-chain.mjs";
import {
  AUDIENCE,
  CHAIN_ROLES,
  createChainFixture,
  createHarness,
  digest,
  expectServiceCode,
  signWith,
} from "./helpers/chain-test-kit.mjs";
import { keyPair } from "./helpers/service-test-kit.mjs";

const pairs = (...roles) => {
  const out = [];
  for (let i = 0; i < roles.length; i += 1) {
    for (let j = i + 1; j < roles.length; j += 1) out.push([roles[i], roles[j]]);
  }
  return out;
};

/** 每个角色的构造函数：给入密钥对即可，用于构造期校验测试。 */
const CONSTRUCTORS = {
  issuer: (pair) => createDeploymentIssuer(pair),
  entryPublish: (pair, now) => createEntryPublishAttestor({ ...pair, now }),
  control: (pair, now) => createControlAttestor({ ...pair, now }),
  runtime: (pair, now) => createRuntimeVerifier({ ...pair, verifierId: "qa_conflict", now }),
  evidence: (pair) => createIsolatedEvidenceAttestor({ ...pair, audience: AUDIENCE }),
  grant: (pair) => createOpeningGrantSigner({ ...pair, audience: AUDIENCE }),
};

describe("链路 C2：角色与版本分离", () => {
  it("六把角色公钥任意重复 → ROLE_KEY_CONFLICT（15 种两两组合全覆盖）", async (t) => {
    const f = createChainFixture(createHarness(t));
    for (const [a, b] of pairs(...CHAIN_ROLES)) {
      const roles = {};
      for (const role of CHAIN_ROLES) {
        const keyPairSource = role === b ? f.keys[a] : f.keys[role];
        roles[role] = CONSTRUCTORS[role](keyPairSource, f.clock.now);
      }
      await expectServiceCode(
        () =>
          createOpeningEvidenceChain({
            ledger: f.ledger,
            ...roles,
            audience: AUDIENCE,
            now: f.clock.now,
          }),
        "ROLE_KEY_CONFLICT",
        `角色 ${a} 与 ${b} 公钥重复`,
      );
    }
  });

  it("密钥对不匹配 → ROLE_KEY_INVALID", async (t) => {
    const mismatch = {
      privateKey: keyPair("chain-issuer").privateKey,
      publicKey: keyPair("chain-control").publicKey,
    };
    await expectServiceCode(
      () => createEntryPublishAttestor(mismatch),
      "ROLE_KEY_INVALID",
      "entryPublish 密钥对不匹配",
    );
    await expectServiceCode(
      () => createOpeningGrantSigner({ ...mismatch, audience: AUDIENCE }),
      "ROLE_KEY_INVALID",
      "grant 密钥对不匹配",
    );
  });

  it("用错误角色密钥重签任一信封 → 对应 *_SIGNATURE_INVALID", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    f.activate(deployment, signedRecord, entryPublishProof, { controlProof, runtimeProof });
    const evidenceEnvelope = f.evidenceFor(deployment, signedRecord, entryPublishProof, {
      controlProof,
      runtimeProof,
    });
    const grantEnvelope = f.grantFor(evidenceEnvelope);
    const resign = (envelope, inner, privateKey) => ({
      [inner]: envelope[inner],
      signature: signWith(privateKey, envelope[inner]),
    });

    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: resign(signedRecord, "record", f.keys.control.privateKey),
          entryPublishProof,
          controlProof,
          runtimeProof,
        }),
      "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
      "signedRecord 用 control 私钥重签",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof: resign(entryPublishProof, "proof", f.keys.runtime.privateKey),
          controlProof,
          runtimeProof,
        }),
      "ENTRY_PUBLISH_PROOF_SIGNATURE_INVALID",
      "entryPublishProof 用 runtime 私钥重签",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof: resign(controlProof, "proof", f.keys.issuer.privateKey),
          runtimeProof,
        }),
      "CONTROL_PROOF_SIGNATURE_INVALID",
      "controlProof 用 issuer 私钥重签",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof,
          runtimeProof: resign(runtimeProof, "proof", f.keys.entryPublish.privateKey),
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      "runtimeProof 用 entryPublish 私钥重签",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: resign(evidenceEnvelope, "evidence", f.keys.grant.privateKey),
          openingId: "opening_other",
          consentDigest: digest("chain-consent:other"),
        }),
      "INSTALLATION_EVIDENCE_SIGNATURE_INVALID",
      "evidence 用 grant 私钥重签",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: resign(grantEnvelope, "grant", f.keys.evidence.privateKey),
        }),
      "OPENING_GRANT_SIGNATURE_INVALID",
      "grant 用 evidence 私钥重签",
    );
  });

  it("篡改任一签名字段（保持原签名）→ 拒绝", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    f.activate(deployment, signedRecord, entryPublishProof, { controlProof, runtimeProof });
    const evidenceEnvelope = f.evidenceFor(deployment, signedRecord, entryPublishProof, {
      controlProof,
      runtimeProof,
    });
    const grantEnvelope = f.grantFor(evidenceEnvelope);
    const tamper = (envelope, inner, field, value) => ({
      ...envelope,
      [inner]: { ...envelope[inner], [field]: value },
    });

    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: tamper(signedRecord, "record", "generation", 99),
          entryPublishProof,
          controlProof,
          runtimeProof,
        }),
      "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
      "篡改 signedRecord.generation",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof: tamper(entryPublishProof, "proof", "store_id", "store_other"),
          controlProof,
          runtimeProof,
        }),
      "ENTRY_PUBLISH_PROOF_SIGNATURE_INVALID",
      "篡改 entryPublishProof.store_id",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof: tamper(controlProof, "proof", "origin", "https://other.example.com"),
          runtimeProof,
        }),
      "CONTROL_PROOF_SIGNATURE_INVALID",
      "篡改 controlProof.origin",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof,
          runtimeProof: tamper(runtimeProof, "proof", "running_digest", digest("chain-artifact:evil")),
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      "篡改 runtimeProof.running_digest",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: tamper(evidenceEnvelope, "evidence", "store_id", "store_other"),
          openingId: "opening_chain_default",
          consentDigest: digest("chain-consent:default"),
        }),
      "INSTALLATION_EVIDENCE_SIGNATURE_INVALID",
      "篡改 evidence.store_id",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: tamper(grantEnvelope, "grant", "evidence_digest", digest("chain-evidence:evil")),
        }),
      "OPENING_GRANT_SIGNATURE_INVALID",
      "篡改 grant.evidence_digest",
    );
  });

  it("篡改 purpose / audience / 增删字段 / 损坏签名 → 结构性拒绝", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    f.activate(deployment, signedRecord, entryPublishProof, { controlProof, runtimeProof });
    const evidenceEnvelope = f.evidenceFor(deployment, signedRecord, entryPublishProof, {
      controlProof,
      runtimeProof,
    });
    const grantEnvelope = f.grantFor(evidenceEnvelope);
    const flipSignature = (envelope) => {
      const last = envelope.signature.slice(0, -1);
      const tail = envelope.signature.slice(-1) === "0" ? "1" : "0";
      return { ...envelope, signature: last + tail };
    };
    const reprove = (envelope, inner, patch) => ({ ...envelope, [inner]: { ...envelope[inner], ...patch } });

    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: reprove(signedRecord, "record", { purpose: "kiwi.other.v1" }),
          entryPublishProof,
          controlProof,
          runtimeProof,
        }),
      "DEPLOYMENT_RECORD_INVALID",
      "signedRecord purpose 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof: reprove(entryPublishProof, "proof", { purpose: "kiwi.other.v1" }),
          controlProof,
          runtimeProof,
        }),
      "ENTRY_PUBLISH_PROOF_INVALID",
      "entryPublishProof purpose 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof: reprove(controlProof, "proof", { purpose: "kiwi.other.v1" }),
          runtimeProof,
        }),
      "CONTROL_PROOF_INVALID",
      "controlProof purpose 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof,
          runtimeProof: reprove(runtimeProof, "proof", { purpose: "kiwi.other.v1" }),
        }),
      "RUNTIME_PROOF_INVALID",
      "runtimeProof purpose 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: reprove(evidenceEnvelope, "evidence", { purpose: "kiwi.other.v1" }),
          openingId: "opening_chain_default",
          consentDigest: digest("chain-consent:default"),
        }),
      "INSTALLATION_EVIDENCE_INVALID",
      "evidence purpose 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: reprove(evidenceEnvelope, "evidence", { audience: "https://other.example.com" }),
          openingId: "opening_chain_default",
          consentDigest: digest("chain-consent:default"),
        }),
      "INSTALLATION_EVIDENCE_INVALID",
      "evidence audience 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: reprove(grantEnvelope, "grant", { purpose: "kiwi.other.v1" }),
        }),
      "OPENING_GRANT_INVALID",
      "grant purpose 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: reprove(grantEnvelope, "grant", { audience: "https://other.example.com" }),
        }),
      "OPENING_GRANT_INVALID",
      "grant audience 篡改",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: {
            evidence: { ...evidenceEnvelope.evidence, extra: "field" },
            signature: evidenceEnvelope.signature,
          },
          openingId: "opening_chain_default",
          consentDigest: digest("chain-consent:default"),
        }),
      "INSTALLATION_EVIDENCE_INVALID",
      "evidence 多出字段",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: {
            grant: Object.fromEntries(
              Object.entries(grantEnvelope.grant).filter(([field]) => field !== "consent_digest"),
            ),
            signature: grantEnvelope.signature,
          },
        }),
      "OPENING_GRANT_INVALID",
      "grant 缺少字段",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof: flipSignature(entryPublishProof),
          controlProof,
          runtimeProof,
        }),
      "ENTRY_PUBLISH_PROOF_SIGNATURE_INVALID",
      "entryPublishProof 签名位翻转",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof,
          runtimeProof: flipSignature(runtimeProof),
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      "runtimeProof 签名位翻转",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: { ...grantEnvelope, signature: "zz-not-hex" },
        }),
      "OPENING_GRANT_SIGNATURE_INVALID",
      "grant 签名格式非法",
    );
    // canonical 化：仅调换键顺序不改变签名覆盖的 canonical 文档，验签仍通过。
    const reordered = {
      signature: entryPublishProof.signature,
      proof: Object.fromEntries(Object.entries(entryPublishProof.proof).reverse()),
    };
    const proof = f.entryPublish.verify(reordered);
    assert.equal(
      proof.deployment_id,
      entryPublishProof.proof.deployment_id,
      "仅键顺序不同的同内容证明按 canonical 形式验签通过",
    );
  });

  it("entry origin 非 workbuddy 域、非法格式或等于 runtime origin → 拒绝", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment } = f.create();
    for (const [label, entry] of [
      ["非 workbuddy 域", "https://store-default.evil.example.com"],
      ["http 明文", "http://store-default.app.workbuddy.host"],
      ["大写标签", "https://Store-Default.app.workbuddy.host"],
      ["带路径", "https://store-default.app.workbuddy.host/"],
      ["等于 runtime origin", f.identity.origin],
    ]) {
      await expectServiceCode(
        () => f.publish(deployment, { entryOrigin: entry }),
        "INVALID_ENTRY_PUBLISH_INPUT",
        label,
      );
    }
    // 首次循环中 recordPublishResult 已把该部署推进到 published，幂等重发拿到有效证明。
    const { deployment: published, entryPublishProof } = f.publish(deployment);
    assert.equal(published.status, "published");
    // 已签名但 entry_origin 非法的证明在验证侧同样被拒（先结构后绑定）。
    const forged = signWith(f.keys.entryPublish.privateKey, {
      ...entryPublishProof.proof,
      entry_origin: "https://evil.example.com",
    });
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(published),
          entryPublishProof: {
            proof: { ...entryPublishProof.proof, entry_origin: "https://evil.example.com" },
            signature: forged,
          },
          controlProof: f.attest(published),
          runtimeProof: f.measure(published),
        }),
      "ENTRY_PUBLISH_PROOF_INVALID",
      "验证侧拒绝非法 entry_origin（即便签名有效）",
    );
  });

  it("store 的 runtime origin 本身是 workbuddy 域时，entry origin 与之相同 → 拒绝", async (t) => {
    const f = createChainFixture(createHarness(t), {
      store: {
        accountScope: digest("chain-account:dup"),
        merchantId: "merchant_chain_dup",
        storeId: "store_chain_dup",
        openingDigest: digest("chain-opening:dup"),
        appId: "app_chain_dup",
        origin: "https://dup.app.workbuddy.host",
      },
    });
    const { deployment } = f.create();
    await expectServiceCode(
      () => f.publish(deployment, { entryOrigin: f.identity.origin }),
      "INVALID_ENTRY_PUBLISH_INPUT",
      "entry_origin === runtime_origin",
    );
  });

  it("card：url 指向 entry origin → CARD_TARGET_MISMATCH；格式非法 → INVALID_CARD；摘要按提供值绑定", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    f.activate(deployment, signedRecord, entryPublishProof);
    const base = {
      actorAccountScope: f.identity.accountScope,
      signedRecord,
      entryPublishProof,
      controlProof: f.attest(deployment),
      runtimeProof: f.measure(deployment),
    };

    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          ...base,
          card: { url: f.entryOrigin, digest: digest("chain-card:default") },
        }),
      "CARD_TARGET_MISMATCH",
      "card.url === entry_origin",
    );
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          ...base,
          card: { url: "https://evil.example.com", digest: digest("chain-card:default") },
        }),
      "CARD_TARGET_MISMATCH",
      "card.url 指向第三方",
    );
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          ...base,
          card: { url: "not-a-origin", digest: digest("chain-card:default") },
        }),
      "INVALID_CARD",
      "card.url 非 canonical origin",
    );
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          ...base,
          card: { url: f.identity.origin, digest: "sha256:deadbeef" },
        }),
      "INVALID_CARD",
      "card.digest 非法",
    );
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          ...base,
          card: { url: f.identity.origin, digest: digest("chain-card:default"), extra: 1 },
        }),
      "INVALID_CARD",
      "card 多出字段",
    );
    // 合法格式但内容不同的摘要按调用方提供的值原样绑定（链路无法外部验证卡片内容）。
    const bound = f.chain.issueInstallationEvidence({
      ...base,
      card: { url: f.identity.origin, digest: digest("chain-card:other") },
    });
    assert.equal(bound.evidence.card_digest, digest("chain-card:other"));
  });
});
