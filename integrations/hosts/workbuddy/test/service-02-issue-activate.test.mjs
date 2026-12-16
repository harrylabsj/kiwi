import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
} from "./helpers/service-test-kit.mjs";

describe("场景 S2：正常签发与激活", () => {
  it("注册 → 创建部署：返回账本记录与 Kiwi 签名的部署记录，两者字段一致", async (t) => {
    const f = createServiceFixture(createHarness(t));

    const { deployment, signedRecord } = f.create();

    assert.equal(deployment.status, "pending");
    assert.equal(deployment.generation, 1);
    assert.equal(deployment.created_at, BASE_TIME);
    assert.equal(deployment.expires_at, BASE_TIME + 300);
    assert.equal(typeof signedRecord.signature, "string");
    assert.match(signedRecord.signature, /^[a-f0-9]{128}$/);
    const document = signedRecord.record;
    assert.equal(document.purpose, "kiwi.deployment-record.v1");
    assert.equal(document.deployment_id, deployment.deployment_id);
    assert.equal(document.store_id, deployment.store_id);
    assert.equal(document.opening_digest, deployment.opening_digest);
    assert.equal(document.app_id, deployment.app_id);
    assert.equal(document.origin, deployment.origin);
    assert.equal(document.artifact_digest, deployment.artifact_digest);
    assert.equal(document.instance_key_thumbprint, deployment.instance_key_thumbprint);
    assert.equal(document.generation, deployment.generation);
    assert.equal(document.rollback_of, deployment.rollback_of);
    assert.equal(document.rollback_of, null);
    assert.equal(document.issued_at, deployment.created_at);
    assert.equal(document.expires_at, deployment.expires_at);
    // 签名可由 issuer 公钥独立验证，keyId 即公钥 SPKI 指纹。
    assert.deepStrictEqual(f.issuer.verify(signedRecord), document);
    assert.equal(
      f.issuer.keyId,
      f.keys.issuer.publicKey.export({ format: "der", type: "spki" }).toString("hex"),
    );
  });

  it("发布成功后，绑定账号/店/原申请/应用/地址/部署/代次的控制证明与独立运行测量均可独立验证", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    assert.equal(f.publish(deployment).status, "published");

    const controlProof = f.attest(deployment);
    const proof = controlProof.proof;
    assert.equal(proof.purpose, "kiwi.deployment-control.v1");
    assert.equal(proof.account_scope, f.identity.accountScope);
    assert.equal(proof.store_id, f.identity.storeId);
    assert.equal(proof.opening_digest, f.identity.openingDigest);
    assert.equal(proof.app_id, f.identity.appId);
    assert.equal(proof.origin, f.identity.origin);
    assert.equal(proof.deployment_id, deployment.deployment_id);
    assert.equal(proof.generation, deployment.generation);
    assert.equal(proof.observed_at, f.clock.value);
    assert.deepStrictEqual(f.control.verify(controlProof), proof);

    const runtimeProof = f.measure(deployment);
    assert.equal(runtimeProof.proof.purpose, "kiwi.runtime-verification.v1");
    assert.equal(runtimeProof.proof.verifier, "qa_verifier");
    assert.equal(runtimeProof.proof.deployment_id, deployment.deployment_id);
    assert.equal(runtimeProof.proof.app_id, deployment.app_id);
    assert.equal(runtimeProof.proof.origin, deployment.origin);
    assert.equal(runtimeProof.proof.running_digest, deployment.artifact_digest, "运行摘要与制品摘要一致");
    assert.equal(runtimeProof.proof.observed_at, f.clock.value);
    assert.deepStrictEqual(f.runtime.verify(runtimeProof), runtimeProof.proof);
  });

  it("完整证明链激活为 active 并成为当前部署", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    f.publish(deployment);
    f.clock.advance(5);
    const controlProof = f.attest(deployment, { observedAt: f.clock.value });
    const runtimeProof = f.measure(deployment, { observedAt: f.clock.value });

    const active = f.service.activateDeployment({
      actorAccountScope: f.identity.accountScope,
      signedRecord,
      controlProof,
      runtimeProof,
    });

    assert.equal(active.status, "active");
    assert.equal(active.activated_at, BASE_TIME + 5);
    assert.equal(active.last_verified_at, BASE_TIME + 5);
    assert.deepStrictEqual(f.current(), active);
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, deployment.deployment_id);
    // 激活后可用同一记录复核成功。
    const verified = f.reverify(deployment, { signedRecord });
    assert.equal(verified.status, "active");
    assert.equal(verified.last_verified_at, BASE_TIME + 5);
  });

  it("任一份证明缺失、签名错误或被篡改：拒绝且不能激活", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);
    const activate = (overrides) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord,
        controlProof,
        runtimeProof,
        ...overrides,
      });
    const expectStillPublished = (label) => {
      assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published", `${label}：状态不得改变`);
      assert.equal(f.current(), null, `${label}：当前部署必须仍为空`);
    };

    await expectServiceCode(() => activate({ signedRecord: undefined }), "DEPLOYMENT_RECORD_INVALID", {
      label: "缺失部署记录",
    });
    expectStillPublished("缺失部署记录");
    await expectServiceCode(() => activate({ controlProof: undefined }), "CONTROL_PROOF_INVALID", {
      label: "缺失控制证明",
    });
    expectStillPublished("缺失控制证明");
    await expectServiceCode(() => activate({ runtimeProof: undefined }), "RUNTIME_PROOF_INVALID", {
      label: "缺失运行证明",
    });
    expectStillPublished("缺失运行证明");

    await expectServiceCode(
      () =>
        activate({
          controlProof: { proof: controlProof.proof, signature: "0".repeat(128) },
        }),
      "CONTROL_PROOF_SIGNATURE_INVALID",
      { label: "控制证明签名错误", name: "DeploymentServiceError" },
    );
    expectStillPublished("控制证明签名错误");
    await expectServiceCode(
      () =>
        activate({
          runtimeProof: { proof: runtimeProof.proof, signature: "f".repeat(128) },
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      { label: "运行证明签名错误", name: "DeploymentServiceError" },
    );
    expectStillPublished("运行证明签名错误");
    await expectServiceCode(
      () =>
        activate({
          signedRecord: { record: { ...signedRecord.record, generation: 7 }, signature: signedRecord.signature },
        }),
      "DEPLOYMENT_RECORD_SIGNATURE_INVALID",
      { label: "部署记录被篡改", name: "DeploymentServiceError" },
    );
    expectStillPublished("部署记录被篡改");
    await expectServiceCode(
      () =>
        activate({
          controlProof: { proof: { ...controlProof.proof, generation: 7 }, signature: controlProof.signature },
        }),
      "CONTROL_PROOF_SIGNATURE_INVALID",
      { label: "控制证明被篡改", name: "DeploymentServiceError" },
    );
    expectStillPublished("控制证明被篡改");
    await expectServiceCode(
      () =>
        activate({
          runtimeProof: { proof: { ...runtimeProof.proof, running_digest: digest("artifact:other") }, signature: runtimeProof.signature },
        }),
      "RUNTIME_PROOF_SIGNATURE_INVALID",
      { label: "运行证明被篡改", name: "DeploymentServiceError" },
    );
    expectStillPublished("运行证明被篡改");

    // 所有拒绝路径之后，完整有效的证明链仍可一次激活成功。
    const active = await activate({});
    assert.equal(active.status, "active");
    assert.deepStrictEqual(f.current(), active);
  });

  it("签发内容与账本记录不符（签名有效但字段对不上）：DEPLOYMENT_RECORD_MISMATCH 拒绝激活", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment);
    const runtimeProof = f.measure(deployment);

    // 有效 issuer 签名，但制品摘要与账本记录不一致。
    const forgedRecord = f.issuer.issue({
      deployment_id: deployment.deployment_id,
      store_id: deployment.store_id,
      opening_digest: deployment.opening_digest,
      app_id: deployment.app_id,
      origin: deployment.origin,
      artifact_digest: digest("artifact:fake"),
      instance_key_thumbprint: deployment.instance_key_thumbprint,
      generation: deployment.generation,
      rollback_of: null,
      created_at: deployment.created_at,
      expires_at: deployment.expires_at,
    });
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: forgedRecord,
          controlProof,
          runtimeProof,
        }),
      "DEPLOYMENT_RECORD_MISMATCH",
      { label: "记录与账本不符", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
    assert.equal(f.current(), null);
  });
});
