import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
} from "./helpers/service-test-kit.mjs";

describe("场景 S7：旧代次与回退", () => {
  it("回退生成新部署编号与新代次，rollback_of 指回目标，旧记录被取代", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    f.clock.advance(10);

    const rollback = f.create({
      requestId: "request_rollback",
      artifactDigest: first.deployment.artifact_digest,
      instanceKeyThumbprint: first.deployment.instance_key_thumbprint,
      rollbackOf: first.deployment.deployment_id,
    });

    assert.notEqual(rollback.deployment.deployment_id, first.deployment.deployment_id, "回退是新部署编号");
    assert.equal(rollback.deployment.generation, 2, "回退是新代次");
    assert.equal(rollback.deployment.rollback_of, first.deployment.deployment_id);
    assert.equal(rollback.deployment.artifact_digest, first.deployment.artifact_digest);
    assert.equal(rollback.deployment.status, "pending");
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded");
    assert.equal(f.current(), null);
    // 新记录被正常签发。
    assert.equal(rollback.signedRecord.record.generation, 2);
    assert.equal(rollback.signedRecord.record.rollback_of, first.deployment.deployment_id);
  });

  it("旧签名记录/旧控制证明/旧运行证明均不能用于回退后的新代次", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const rollback = f.create({
      requestId: "request_rollback",
      artifactDigest: first.deployment.artifact_digest,
      rollbackOf: first.deployment.deployment_id,
    });
    f.publish(rollback.deployment);
    const activate = (overrides) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord: rollback.signedRecord,
        controlProof: f.attest(rollback.deployment),
        runtimeProof: f.measure(rollback.deployment),
        ...overrides,
      });

    // 旧签名记录：重放回旧部署 → 已被取代。
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          controlProof: f.attest(first.deployment),
          runtimeProof: f.measure(first.deployment),
        }),
      "DEPLOYMENT_SUPERSEDED",
      { label: "旧签名记录" },
    );
    // 旧控制证明（deployment 1 / generation 1）配新记录 → 目标不符。
    await expectServiceCode(
      () => activate({ controlProof: f.attest(first.deployment) }),
      "CONTROL_PROOF_MISMATCH",
      { label: "旧控制证明", name: "DeploymentServiceError" },
    );
    // 旧运行证明（deployment 1）配新记录 → 目标不符。
    await expectServiceCode(
      () => activate({ runtimeProof: f.measure(first.deployment) }),
      "RUNTIME_PROOF_MISMATCH",
      { label: "旧运行证明" },
    );

    assert.equal(f.ledger.getDeployment(rollback.deployment.deployment_id).status, "published", "新记录未被推进");
    assert.equal(f.current(), null);
  });

  it("回退完成后当前部署正确切换到回退记录", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const rollback = f.create({
      requestId: "request_rollback",
      artifactDigest: first.deployment.artifact_digest,
      rollbackOf: first.deployment.deployment_id,
    });
    f.publish(rollback.deployment);
    const active = f.service.activateDeployment({
      actorAccountScope: f.identity.accountScope,
      signedRecord: rollback.signedRecord,
      controlProof: f.attest(rollback.deployment),
      runtimeProof: f.measure(rollback.deployment),
    });

    assert.equal(active.status, "active");
    assert.equal(active.generation, 2);
    assert.equal(active.rollback_of, first.deployment.deployment_id);
    assert.deepStrictEqual(f.current(), active);
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, rollback.deployment.deployment_id);
    // 旧部署保持取代状态。
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded");
  });

  it("回退到不同制品（修复版本）：同样生成新代次且可正常激活为当前", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();

    const patched = f.create({
      requestId: "request_patch",
      artifactDigest: digest("artifact:patched"),
      rollbackOf: first.deployment.deployment_id,
    });

    assert.equal(patched.deployment.generation, 2);
    assert.equal(patched.deployment.artifact_digest, digest("artifact:patched"));
    assert.equal(patched.deployment.rollback_of, first.deployment.deployment_id);
    f.publish(patched.deployment);
    const active = f.service.activateDeployment({
      actorAccountScope: f.identity.accountScope,
      signedRecord: patched.signedRecord,
      controlProof: f.attest(patched.deployment),
      runtimeProof: f.measure(patched.deployment),
    });
    assert.equal(active.status, "active");
    assert.deepStrictEqual(f.current(), active);
    assert.equal(f.current().artifact_digest, digest("artifact:patched"));
  });
});
