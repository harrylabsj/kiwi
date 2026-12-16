import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createChainFixture,
  createHarness,
  documentDigest,
  expectServiceCode,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C7：同版再部署、旧代次失效与回退", () => {
  it("同 artifact_digest 新请求 → 新 deployment_id/generation，旧记录/旧证明/旧证据/旧 grant 全部失效，新链路重新贯通", async (t) => {
    const f = createChainFixture(createHarness(t));
    const first = f.runChain();

    // 同版（同 artifact）再部署：新 requestId。
    const second = f.stage({ artifactDigest: first.deployment.artifact_digest });
    assert.notEqual(second.deployment.deployment_id, first.deployment.deployment_id);
    assert.equal(second.deployment.generation, 2);
    assert.equal(second.deployment.artifact_digest, first.deployment.artifact_digest, "同一 artifact 重新部署");
    assert.equal(second.deployment.rollback_of, null);
    assert.equal(f.chain.getDeployment(first.deployment.deployment_id).status, "superseded", "旧记录被取代");
    assert.equal(f.current(), null);

    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: first.grantEnvelope }),
      "OPENING_GRANT_REVOKED",
      "同版再部署后旧 grant 失效",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: first.evidenceEnvelope,
          openingId: "opening_replay",
          consentDigest: first.grantEnvelope.grant.consent_digest,
        }),
      "EVIDENCE_STALE",
      "同版再部署后旧 evidence 不能再签发",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: second.signedRecord,
          entryPublishProof: first.entryPublishProof,
          controlProof: f.attest(second.deployment),
          runtimeProof: f.measure(second.deployment),
        }),
      "ENTRY_PUBLISH_PROOF_MISMATCH",
      "旧入口发布证明对新代次无效",
    );

    // 新链路重新贯通：全新签发的入口发布/控制/运行证明。
    const rerun = f.runChainFrom(second);
    assert.equal(rerun.active.deployment_id, second.deployment.deployment_id);
    assert.notEqual(rerun.active.generation, first.active.generation);
    assert.notEqual(documentDigest(rerun.evidenceEnvelope), documentDigest(first.evidenceEnvelope));
    assert.equal(rerun.grantEnvelope.grant.evidence_digest, documentDigest(rerun.evidenceEnvelope));
    assert.equal(rerun.verified.opening_id, "opening_chain_default");
    assert.equal(f.current()?.deployment_id, second.deployment.deployment_id);
  });

  it("回退生成新代次（rollback_of 绑定）并要求全新签发的三份证明，新链路可重新贯通", async (t) => {
    const f = createChainFixture(createHarness(t));
    const first = f.runChain();
    const second = f.runChainFrom(f.stage());
    assert.equal(second.active.status, "active");
    assert.equal(second.active.generation, 2);

    // 回退到首个版本的 artifact：rollbackOf 显式绑定 gen2。
    const rollback = f.stage({
      artifactDigest: first.deployment.artifact_digest,
      instanceKeyThumbprint: first.deployment.instance_key_thumbprint,
      rollbackOf: second.active.deployment_id,
    });
    assert.equal(rollback.deployment.generation, 3, "回退生成新代次");
    assert.equal(rollback.deployment.rollback_of, second.active.deployment_id, "rollback_of 绑定回退目标");
    assert.equal(f.chain.getDeployment(second.active.deployment_id).status, "superseded", "回退使当前记录失效");
    assert.equal(f.current(), null);

    // gen2 的 grant 在回退后失效（当前部署为空）。
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: second.grantEnvelope }),
      "OPENING_GRANT_REVOKED",
      "回退后 gen2 grant 撤销",
    );
    // 旧 gen2 的入口发布证明不能用于回退代次。
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: rollback.signedRecord,
          entryPublishProof: second.entryPublishProof,
          controlProof: f.attest(rollback.deployment),
          runtimeProof: f.measure(rollback.deployment),
        }),
      "ENTRY_PUBLISH_PROOF_MISMATCH",
      "回退代次拒绝旧入口发布证明",
    );
    // 全新签发的入口发布/控制/运行证明可以重新贯通整条链。
    const rerun = f.runChainFrom(rollback);
    assert.equal(rerun.active.deployment_id, rollback.deployment.deployment_id);
    assert.equal(rerun.active.rollback_of, second.active.deployment_id);
    assert.equal(rerun.verified.opening_id, "opening_chain_default");
    assert.equal(f.current()?.deployment_id, rollback.deployment.deployment_id);
  });
});
