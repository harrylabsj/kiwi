import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  createFixture,
  createHarness,
  digest,
  expectCode,
  expectRejection,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

const OTHER_DIGEST = digest("artifact:drifted");

/** The store must be parked in needs_review with no current deployment. */
function assertDrifted(f, deploymentId) {
  assert.equal(f.ledger.getDeployment(deploymentId).status, "drifted", "漂移记录必须标记为 drifted");
  assert.equal(f.ledger.getStore(f.identity.storeId).status, "needs_review", "漂移后店铺必须标记为 needs_review");
  assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, null);
  assert.equal(f.current(), null, "漂移后当前部署必须为空");
}

describe("场景 7：运行版本漂移", () => {
  it("激活时 running_digest ≠ artifact_digest：RUNTIME_VERSION_DRIFT，记录 drifted，店铺 needs_review，当前部署为空", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());

    await expectCode(() => f.activate(dep, { running_digest: OTHER_DIGEST }), "RUNTIME_VERSION_DRIFT");

    assertDrifted(f, dep.deployment_id);
    assert.equal(f.ledger.getDeployment(dep.deployment_id).activated_at, null);
    assert.equal(f.ledger.getStore(f.identity.storeId).control_status, "verified", "漂移不等于失权");
  });

  it("已激活部署 reverify 发现 running_digest 不一致：RUNTIME_VERSION_DRIFT，并撤销当前部署", async (t) => {
    const f = createFixture(createHarness(t));
    const active = f.activate(f.publish(f.create()));
    assert.deepStrictEqual(f.current(), active);
    f.clock.advance(10);

    await expectCode(() => f.reverify(active, { running_digest: OTHER_DIGEST }), "RUNTIME_VERSION_DRIFT");

    assertDrifted(f, active.deployment_id);
  });

  it("reverify 接受字段完整、新鲜且一致的证明，并刷新 last_verified_at", async (t) => {
    const f = createFixture(createHarness(t));
    const active = f.activate(f.publish(f.create()));
    f.clock.advance(10);

    const verified = f.reverify(active);

    assert.equal(verified.status, "active");
    assert.equal(verified.last_verified_at, BASE_TIME + 10);
    assert.deepStrictEqual(f.current(), verified);
  });

  it("reverify 只作用于当前激活的部署", async (t) => {
    const f = createFixture(createHarness(t));
    const published = f.publish(f.create());

    await expectCode(() => f.reverify(published), "DEPLOYMENT_NOT_ACTIVE");

    assert.equal(f.current(), null);
  });

  it("漂移后不得继续创建或激活部署", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());
    await expectCode(() => f.activate(dep, { running_digest: OTHER_DIGEST }), "RUNTIME_VERSION_DRIFT");
    const before = readRawState(f.dbPath);

    await expectCode(() => f.create({ requestId: "after_drift" }), "STORE_NEEDS_REVIEW", "创建部署");
    await expectRejection(() => f.activate(dep), {
      codes: ["STORE_NEEDS_REVIEW", "RUNTIME_VERSION_DRIFT"],
      label: "激活部署",
    });

    assert.deepStrictEqual(readRawState(f.dbPath), before, "漂移后的创建 / 激活不得留下任何写入");
    assert.equal(f.current(), null);
  });

  it("漂移状态在关闭并重新打开数据库后保持", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());
    await expectCode(() => f.activate(dep, { running_digest: OTHER_DIGEST }), "RUNTIME_VERSION_DRIFT");
    const before = readRawState(f.dbPath);

    f.reopen();

    assert.deepStrictEqual(readRawState(f.dbPath), before);
    assertDrifted(f, dep.deployment_id);
    await expectCode(() => f.create({ requestId: "after_reopen" }), "STORE_NEEDS_REVIEW", "创建部署");
  });
});
