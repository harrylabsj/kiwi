import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
  readRawState,
} from "./helpers/service-test-kit.mjs";

describe("场景 S10：程序不符（运行漂移）", () => {
  it("激活时独立测量到 running_digest != artifact_digest：RUNTIME_VERSION_DRIFT，记录 drifted、店铺 needs_review、当前为空", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const driftProof = f.measure(deployment, { runningDigest: digest("artifact:rogue") });
    assert.equal(driftProof.proof.running_digest, digest("artifact:rogue"));
    // 证明本身签名有效（独立验签通过）。
    assert.deepStrictEqual(f.runtime.verify(driftProof), driftProof.proof);

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment),
          runtimeProof: driftProof,
        }),
      "RUNTIME_VERSION_DRIFT",
      { label: "激活时漂移" },
    );

    const row = f.ledger.getDeployment(deployment.deployment_id);
    assert.equal(row.status, "drifted", "部署记录标记 drifted");
    assert.ok(row.last_verified_at, "last_verified_at 已写入");
    const store = f.ledger.getStore(f.identity.storeId);
    assert.equal(store.status, "needs_review", "店铺标记 needs_review");
    assert.equal(store.current_deployment_id, null, "当前部署被清空");
    assert.equal(f.current(), null);
    // 漂移状态已持久化落库。
    const raw = readRawState(f.dbPath).deployments.find((r) => r.deployment_id === deployment.deployment_id);
    assert.equal(raw.status, "drifted", "drifted 必须已提交落库");
  });

  it("漂移后的店铺进入 needs_review：后续创建被拒（STORE_NEEDS_REVIEW）", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment, { runningDigest: digest("artifact:rogue") }),
        }),
      "RUNTIME_VERSION_DRIFT",
      { label: "激活时漂移" },
    );
    await expectServiceCode(() => f.create(), "STORE_NEEDS_REVIEW", { label: "漂移后创建" });
  });

  it("已激活后 reverifyDeployment 发现漂移：撤销当前并置 needs_review", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew();
    assert.equal(f.current().deployment_id, first.deployment.deployment_id);
    f.clock.advance(20);

    await expectServiceCode(
      () =>
        f.service.reverifyDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: first.signedRecord,
          runtimeProof: f.measure(first.deployment, { runningDigest: digest("artifact:rogue"), observedAt: f.clock.value }),
        }),
      "RUNTIME_VERSION_DRIFT",
      { label: "复核时漂移" },
    );

    const row = f.ledger.getDeployment(first.deployment.deployment_id);
    assert.equal(row.status, "drifted", "已激活记录被改为 drifted");
    assert.equal(row.activated_at, first.active.activated_at, "activated_at 保留");
    assert.ok(row.last_verified_at, "漂移时间写入 last_verified_at");
    const store = f.ledger.getStore(f.identity.storeId);
    assert.equal(store.status, "needs_review");
    assert.equal(store.current_deployment_id, null);
    assert.equal(f.current(), null);
  });

  it("drifted 的记录不能再激活或领取", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment, { runningDigest: digest("artifact:rogue") }),
        }),
      "RUNTIME_VERSION_DRIFT",
      { label: "激活时漂移" },
    );
    await expectServiceCode(() => f.claim(deployment), "STORE_NEEDS_REVIEW", { label: "漂移后领取" });
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment),
        }),
      "STORE_NEEDS_REVIEW",
      { label: "漂移后再激活" },
    );
  });

  it("测量正确但使用陈旧证明 fresh 度不足时先报 STALE，不属于漂移", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const now = f.clock.value;
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment, { observedAt: now - 121 }),
        }),
      "RUNTIME_PROOF_STALE",
      { label: "运行证明过期先于漂移判断" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published", "STALE 不触发 drifted");
  });
});
