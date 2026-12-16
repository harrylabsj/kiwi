import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
} from "./helpers/service-test-kit.mjs";

describe("场景 S4：重放防护", () => {
  it("旧代次的已签名部署记录在新代次存在后重放：DEPLOYMENT_SUPERSEDED，新部署不受影响", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const second = f.activateNew(); // 新代次使 first 被取代并清空当前，再重新激活
    assert.equal(second.active.generation, 2);
    assert.equal(f.current().deployment_id, second.deployment.deployment_id);

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          controlProof: f.attest(first.deployment),
          runtimeProof: f.measure(first.deployment),
        }),
      "DEPLOYMENT_SUPERSEDED",
      { label: "旧代次记录重放" },
    );

    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded");
    assert.equal(f.ledger.getDeployment(second.deployment.deployment_id).status, "active");
    assert.equal(f.current().deployment_id, second.deployment.deployment_id, "当前部署不受重放影响");
  });

  it("旧代次的控制证明重放到新代次：CONTROL_PROOF_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const second = f.create();
    f.publish(second.deployment);
    const staleControl = f.attest(first.deployment); // 绑定 deployment 1 / generation 1
    assert.equal(staleControl.proof.generation, 1);

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: second.signedRecord,
          controlProof: staleControl,
          runtimeProof: f.measure(second.deployment),
        }),
      "CONTROL_PROOF_MISMATCH",
      { label: "旧控制证明 + 新记录", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(second.deployment.deployment_id).status, "published");
    assert.equal(f.current(), null);
  });

  it("旧代次的运行证明重放到新代次：RUNTIME_PROOF_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    const second = f.create();
    f.publish(second.deployment);
    const staleRuntime = f.measure(first.deployment); // deployment_id 绑定旧部署
    assert.equal(staleRuntime.proof.deployment_id, first.deployment.deployment_id);

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: second.signedRecord,
          controlProof: f.attest(second.deployment),
          runtimeProof: staleRuntime,
        }),
      "RUNTIME_PROOF_MISMATCH",
      { label: "旧运行证明 + 新记录" },
    );
    assert.equal(f.ledger.getDeployment(second.deployment.deployment_id).status, "published");
    assert.equal(f.current(), null);
  });

  it("把部署 A 的运行/控制证明用于部署 B：分别 RUNTIME_PROOF_MISMATCH / CONTROL_PROOF_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const a = f.create();
    f.publish(a.deployment);
    const b = f.create();
    f.publish(b.deployment);

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: b.signedRecord,
          controlProof: f.attest(b.deployment),
          runtimeProof: f.measure(a.deployment),
        }),
      "RUNTIME_PROOF_MISMATCH",
      { label: "A 的运行证明 → 激活 B" },
    );
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: b.signedRecord,
          controlProof: f.attest(a.deployment),
          runtimeProof: f.measure(b.deployment),
        }),
      "CONTROL_PROOF_MISMATCH",
      { label: "A 的控制证明 → 激活 B", name: "DeploymentServiceError" },
    );
    // 创建 B 已使 A（pending）被取代；两次尝试都只应拒绝、不推进 B。
    assert.equal(f.ledger.getDeployment(a.deployment.deployment_id).status, "superseded");
    assert.equal(f.ledger.getDeployment(b.deployment.deployment_id).status, "published");
    assert.equal(f.current(), null);
  });

  it("重复激活已激活的记录：DEPLOYMENT_ALREADY_ACTIVE，当前部署不变", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    f.clock.advance(10);

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          controlProof: f.attest(first.deployment),
          runtimeProof: f.measure(first.deployment),
        }),
      "DEPLOYMENT_ALREADY_ACTIVE",
      { label: "重复激活" },
    );
    assert.equal(f.current().deployment_id, first.deployment.deployment_id);
    assert.equal(f.current().activated_at, first.active.activated_at, "activated_at 未被改写");
  });

  it("被取代后的记录连领取也被拒：DEPLOYMENT_SUPERSEDED", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    f.activateNew();
    await expectServiceCode(() => f.claim(first.deployment), "DEPLOYMENT_SUPERSEDED", {
      label: "领取已取代的部署",
    });
    assert.equal(f.current().status, "active");
  });

  it("过期后的旧记录重放：DEPLOYMENT_EXPIRED 并落库 expired", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.create();
    f.publish(first.deployment);
    f.clock.advance(301); // 超过 TTL(300)，记录尚未被取代
    const at = f.clock.value;

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          controlProof: f.attest(first.deployment, { observedAt: at }),
          runtimeProof: f.measure(first.deployment, { observedAt: at }),
        }),
      "DEPLOYMENT_EXPIRED",
      { label: "过期记录重放激活" },
    );
    await expectServiceCode(() => f.claim(first.deployment), "DEPLOYMENT_EXPIRED", {
      label: "过期记录重放领取",
    });
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "expired");
    assert.equal(f.current(), null);
  });
});
