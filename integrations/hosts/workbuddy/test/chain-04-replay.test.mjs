import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createChainFixture,
  createHarness,
  digest,
  expectServiceCode,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C4：旧代次与过期材料的重放", () => {
  it("旧代次全套信封不能再次激活 → DEPLOYMENT_SUPERSEDED", async (t) => {
    const f = createChainFixture(createHarness(t));
    const first = f.runChain();
    // 新代次使 gen1 变为 superseded。
    const second = f.stage();

    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          entryPublishProof: first.entryPublishProof,
          controlProof: f.attest(first.deployment),
          runtimeProof: f.measure(first.deployment),
        }),
      "DEPLOYMENT_SUPERSEDED",
      "旧代次 signedRecord + 旧证明重放激活",
    );
    assert.equal(f.current(), null, "旧代次不能借尸还魂，当前部署为空");
    // 新代次本身尚未激活，旧材料也顶替不了它。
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
      "新记录 + 旧 entryPublishProof",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: second.signedRecord,
          entryPublishProof: second.entryPublishProof,
          controlProof: f.attest(first.deployment),
          runtimeProof: f.measure(second.deployment),
        }),
      "CONTROL_PROOF_MISMATCH",
      "新记录 + 旧 controlProof",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: second.signedRecord,
          entryPublishProof: second.entryPublishProof,
          controlProof: f.attest(second.deployment),
          runtimeProof: f.measure(first.deployment),
        }),
      "RUNTIME_PROOF_MISMATCH",
      "新记录 + 旧 runtimeProof",
    );
    // gen1 的失败尝试不影响 gen2 正常激活。
    const active = f.activate(second.deployment, second.signedRecord, second.entryPublishProof);
    assert.equal(active.status, "active");
    assert.equal(active.generation, 2);
  });

  it("新代次取代后：旧 evidence 无法再签发 grant（EVIDENCE_STALE），旧 grant 验证被拒（OPENING_GRANT_REVOKED）", async (t) => {
    const f = createChainFixture(createHarness(t));
    const first = f.runChain();
    const second = f.stage({ artifactDigest: first.deployment.artifact_digest });

    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: first.evidenceEnvelope,
          openingId: "opening_replay",
          consentDigest: digest("chain-consent:replay"),
        }),
      "EVIDENCE_STALE",
      "旧 evidence 签发新 grant",
    );
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: first.grantEnvelope }),
      "OPENING_GRANT_REVOKED",
      "取代后旧 grant 验证",
    );
    // 即便新代次随后激活，旧 grant 仍指向旧 deployment_id → 依旧 revoked。
    f.activate(second.deployment, second.signedRecord, second.entryPublishProof);
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: first.grantEnvelope }),
      "OPENING_GRANT_REVOKED",
      "新代次激活后旧 grant 仍被撤销",
    );
    assert.equal(f.current()?.deployment_id, second.deployment.deployment_id);
  });

  it("同证据篡改 grant 的 evidence_digest / opening_id / consent_digest（不重签）→ 签名拒绝", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();
    const cases = [
      ["evidence_digest", digest("chain-evidence:forged")],
      ["opening_id", "opening_forged"],
      ["consent_digest", digest("chain-consent:forged")],
    ];
    for (const [field, value] of cases) {
      await expectServiceCode(
        () =>
          f.chain.verifyOpeningGrant({
            openingGrant: {
              grant: { ...run.grantEnvelope.grant, [field]: value },
              signature: run.grantEnvelope.signature,
            },
          }),
        "OPENING_GRANT_SIGNATURE_INVALID",
        `篡改 grant.${field}`,
      );
    }
    // 当前有效的 grant 重复验证幂等，不报错。
    const again = f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope });
    assert.deepEqual(again, run.verified);
    const third = f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope });
    assert.deepEqual(third, run.verified);
  });

  it("已失效（failed）记录不得成为当前：发布失败后激活被拒且当前为空", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    const failed = f.chain.publishToOriginalAddress({
      actorAccountScope: f.identity.accountScope,
      deploymentId: deployment.deployment_id,
      entryOrigin: f.entryOrigin,
      succeeded: false,
    });
    assert.equal(failed.deployment.status, "failed");
    // 直接用 entryPublish attestor 构造一份绑定该记录的有效证明（发布接口已拒绝 failed 记录）。
    const entryPublishProof = f.entryPublish.attest({
      accountScope: f.identity.accountScope,
      storeId: f.identity.storeId,
      openingDigest: f.identity.openingDigest,
      appId: f.identity.appId,
      entryOrigin: f.entryOrigin,
      runtimeOrigin: f.identity.origin,
      deploymentId: deployment.deployment_id,
      generation: deployment.generation,
      artifactDigest: deployment.artifact_digest,
      publishedAt: f.clock.value,
    });
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment),
        }),
      "DEPLOYMENT_FAILED",
      "failed 记录激活",
    );
    assert.equal(f.current(), null);
    assert.equal(f.chain.getDeployment(deployment.deployment_id).status, "failed");
  });
});
