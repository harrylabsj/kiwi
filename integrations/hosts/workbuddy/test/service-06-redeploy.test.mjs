import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createServiceFixture,
  createHarness,
  expectServiceCode,
} from "./helpers/service-test-kit.mjs";

describe("场景 S6：同一制品再部署", () => {
  it("相同 artifact_digest 用新 request_id 再部署：新 deployment_id、递增 generation，旧记录被取代", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    f.clock.advance(10);

    const redeploy = f.create({
      requestId: "request_redeploy",
      artifactDigest: first.deployment.artifact_digest, // 与第一代完全同版
    });

    assert.notEqual(redeploy.deployment.deployment_id, first.deployment.deployment_id, "deployment_id 唯一");
    assert.equal(redeploy.deployment.generation, 2, "generation 递增");
    assert.equal(redeploy.deployment.artifact_digest, first.deployment.artifact_digest, "同版制品");
    assert.equal(redeploy.deployment.status, "pending");
    // 新记录独立签发，字段与新账本记录一致。
    assert.deepStrictEqual(f.issuer.verify(redeploy.signedRecord), redeploy.signedRecord.record);
    assert.equal(redeploy.signedRecord.record.generation, 2);
    assert.equal(redeploy.signedRecord.record.deployment_id, redeploy.deployment.deployment_id);
    // 旧记录被取代、当前被清空。
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded");
    assert.equal(f.current(), null);
  });

  it("旧记录不能再领取或激活；新记录重新签发证明后可激活为当前", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const redeploy = f.create({ requestId: "request_redeploy", artifactDigest: first.deployment.artifact_digest });

    await expectServiceCode(() => f.claim(first.deployment), "DEPLOYMENT_SUPERSEDED", {
      label: "旧记录领取",
    });
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          controlProof: f.attest(first.deployment),
          runtimeProof: f.measure(first.deployment),
        }),
      "DEPLOYMENT_SUPERSEDED",
      { label: "旧记录激活" },
    );

    f.publish(redeploy.deployment);
    const active = f.service.activateDeployment({
      actorAccountScope: f.identity.accountScope,
      signedRecord: redeploy.signedRecord,
      controlProof: f.attest(redeploy.deployment),
      runtimeProof: f.measure(redeploy.deployment),
    });
    assert.equal(active.status, "active");
    assert.equal(active.generation, 2);
    assert.deepStrictEqual(f.current(), active);
    assert.equal(f.current().artifact_digest, first.deployment.artifact_digest, "当前部署仍是同版制品");
  });

  it("同一 request_id 幂等再调用：返回完全相同的记录与已签名记录", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const redeploy = f.create({ requestId: "request_redeploy", artifactDigest: first.deployment.artifact_digest });
    f.publish(redeploy.deployment);
    const active = f.service.activateDeployment({
      actorAccountScope: f.identity.accountScope,
      signedRecord: redeploy.signedRecord,
      controlProof: f.attest(redeploy.deployment),
      runtimeProof: f.measure(redeploy.deployment),
    });
    f.clock.advance(30);

    const retry = f.create({ requestId: "request_redeploy", artifactDigest: first.deployment.artifact_digest });

    assert.deepStrictEqual(retry.deployment, active, "账本记录一致（含状态 active）");
    assert.deepStrictEqual(retry.signedRecord, redeploy.signedRecord, "已签名记录逐字节一致");
    assert.equal(f.current().deployment_id, active.deployment_id);
  });

  it("同版但不同 request_id 不被视为幂等：生成新代次而不是复用旧记录", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();

    const clone = f.create({
      requestId: "request_clone",
      artifactDigest: first.deployment.artifact_digest,
      instanceKeyThumbprint: first.deployment.instance_key_thumbprint,
    });

    assert.notEqual(clone.deployment.deployment_id, first.deployment.deployment_id);
    assert.equal(clone.deployment.generation, 2);
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded");
  });
});
