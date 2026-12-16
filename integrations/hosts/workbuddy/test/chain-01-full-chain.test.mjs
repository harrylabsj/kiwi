import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  AUDIENCE,
  INSTANCE_KEY,
  assertSealedBy,
  createChainFixture,
  createHarness,
  digest,
  documentDigest,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C1：完整隔离端到端链路与六角色独立验签", () => {
  it("注册→创建→原址发布→控制+运行→激活→安装证据→opening grant→验证，全程贯通", async (t) => {
    const f = createChainFixture(createHarness(t));
    const {
      deployment: published,
      signedRecord,
      entryPublishProof,
      active,
      evidenceEnvelope,
      grantEnvelope,
      verified,
    } = f.runChain();

    // 部署记录：Kiwi 签发、generation=1、TTL 约束。
    assert.equal(signedRecord.record.purpose, "kiwi.deployment-record.v1");
    assert.equal(signedRecord.record.deployment_id, published.deployment_id);
    assert.equal(signedRecord.record.generation, 1);
    assert.equal(signedRecord.record.rollback_of, null);
    assert.equal(signedRecord.record.issued_at, published.created_at);
    assert.equal(signedRecord.record.expires_at, published.created_at + 300);
    // 原址发布证明：entry_origin 与 runtime_origin 分离。
    assert.equal(entryPublishProof.proof.purpose, "kiwi.entry-publish.v1");
    assert.equal(entryPublishProof.proof.entry_origin, f.entryOrigin);
    assert.equal(entryPublishProof.proof.runtime_origin, f.identity.origin);
    assert.notEqual(entryPublishProof.proof.entry_origin, entryPublishProof.proof.runtime_origin);
    assert.match(entryPublishProof.proof.entry_origin, /\.app\.workbuddy\.host$/);
    // 激活后为 active 且成为当前部署。
    assert.equal(active.status, "active");
    assert.equal(active.deployment_id, published.deployment_id);
    assert.equal(f.current()?.deployment_id, published.deployment_id);

    // 安装证据：双地址分离 + card 指向 runtime origin + 三个 proof digest 绑定。
    const evidence = evidenceEnvelope.evidence;
    assert.equal(evidence.purpose, "kiwi.isolated-installation-evidence.v1");
    assert.equal(evidence.audience, AUDIENCE);
    assert.equal(evidence.entry_origin, f.entryOrigin);
    assert.equal(evidence.runtime_origin, f.identity.origin);
    assert.notEqual(evidence.entry_origin, evidence.runtime_origin);
    assert.equal(evidence.card_url, evidence.runtime_origin, "card 必须指向 runtime origin");
    assert.equal(evidence.card_digest, digest("chain-card:default"));
    assert.equal(evidence.entry_publish_digest, documentDigest(entryPublishProof));
    assert.equal(evidence.control_proof_digest, documentDigest(f.attest(published)));
    assert.equal(evidence.runtime_proof_digest, documentDigest(f.measure(published)));
    assert.equal(evidence.running_digest, evidence.artifact_digest);
    assert.equal(evidence.artifact_digest, published.artifact_digest);
    assert.equal(evidence.instance_key_thumbprint, INSTANCE_KEY);
    assert.equal(evidence.store_id, f.identity.storeId);
    assert.equal(evidence.opening_digest, f.identity.openingDigest);
    assert.equal(evidence.evidence_expires_at - evidence.evidence_issued_at, 240, "证据有效期 240s ≤ 300s");

    // opening grant：绑定 opening/consent/evidence 与当前代次。
    const grant = grantEnvelope.grant;
    assert.equal(grant.purpose, "kiwi.isolated-opening-grant.v1");
    assert.equal(grant.audience, AUDIENCE);
    assert.equal(grant.opening_id, "opening_chain_default");
    assert.equal(grant.consent_digest, digest("chain-consent:default"));
    assert.equal(grant.evidence_digest, documentDigest(evidenceEnvelope));
    assert.equal(grant.deployment_id, evidence.deployment_id);
    assert.equal(grant.generation, evidence.generation);
    assert.equal(grant.entry_origin, evidence.entry_origin);
    assert.equal(grant.runtime_origin, evidence.runtime_origin);
    assert.equal(grant.expires_at - grant.issued_at, 120);
    assert.deepStrictEqual(verified, grant, "verifyOpeningGrant 返回验签后的 grant 内容");
  });

  it("六个角色签名均可用对应公钥独立验签，且六把公钥两两不同", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();

    const sealed = [
      ["deployment-record/issuer", f.keys.issuer.publicKey, run.signedRecord.record, run.signedRecord.signature],
      ["entry-publish", f.keys.entryPublish.publicKey, run.entryPublishProof.proof, run.entryPublishProof.signature],
      ["deployment-control", f.keys.control.publicKey, f.attest(run.deployment).proof, f.attest(run.deployment).signature],
      ["runtime-verification", f.keys.runtime.publicKey, f.measure(run.deployment).proof, f.measure(run.deployment).signature],
      ["installation-evidence", f.keys.evidence.publicKey, run.evidenceEnvelope.evidence, run.evidenceEnvelope.signature],
      ["opening-grant", f.keys.grant.publicKey, run.grantEnvelope.grant, run.grantEnvelope.signature],
    ];
    for (const [label, publicKey, document, signature] of sealed) {
      assertSealedBy(publicKey, document, signature, label);
    }
    assert.equal(f.issuer.keyId, f.keys.issuer.publicKey.export({ format: "der", type: "spki" }).toString("hex"));
    assert.equal(f.chain.getStore(f.identity.storeId).store_id, f.identity.storeId);

    const fingerprints = CHAIN_FINGERPRINTS(f);
    assert.equal(new Set(Object.values(fingerprints)).size, 6, "六把角色公钥两两不同");
  });

  it("证据内三个 proof digest 与对应 envelope 的 canonical 摘要逐一相等（交叉核对）", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    f.activate(deployment, signedRecord, entryPublishProof, {
      controlProof,
      runtimeProof,
    });
    const evidenceEnvelope = f.evidenceFor(deployment, signedRecord, entryPublishProof, {
      controlProof,
      runtimeProof,
    });
    const evidence = evidenceEnvelope.evidence;
    assert.equal(evidence.entry_publish_digest, documentDigest(entryPublishProof));
    assert.equal(evidence.control_proof_digest, documentDigest(controlProof));
    assert.equal(evidence.runtime_proof_digest, documentDigest(runtimeProof));
  });
});

function CHAIN_FINGERPRINTS(f) {
  return Object.fromEntries(
    Object.entries(f.keys).map(([role, pair]) => [
      role,
      pair.publicKey.export({ format: "der", type: "spki" }).toString("hex"),
    ]),
  );
}
