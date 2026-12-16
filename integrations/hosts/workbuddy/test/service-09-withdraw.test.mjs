import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
  readRawState,
} from "./helpers/service-test-kit.mjs";

describe("场景 S9：撤回（owner withdrawal）", () => {
  it("正确账号撤回：店铺 withdrawn、当前置空、未完成部署 held，后续操作全部 OWNER_WITHDRAWN", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const first = f.activateNew(); // active 且为当前部署
    const second = f.create(); // pending（同时使 first 被取代）
    f.publish(second.deployment); // published
    // 当前部署重新落到 second 上，保证撤回时存在活跃部署与未完成部署。
    const active = f.service.activateDeployment({
      actorAccountScope: f.identity.accountScope,
      signedRecord: second.signedRecord,
      controlProof: f.attest(second.deployment),
      runtimeProof: f.measure(second.deployment),
    });
    assert.equal(active.status, "active");
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded");

    const withdrawn = f.withdraw();

    assert.equal(withdrawn.status, "withdrawn");
    assert.equal(withdrawn.current_deployment_id, null);
    assert.equal(f.ledger.getStore(f.identity.storeId).status, "withdrawn");
    assert.equal(f.current(), null);
    assert.equal(f.ledger.getDeployment(second.deployment.deployment_id).status, "held", "未完成部署被 held");
    assert.equal(f.ledger.getDeployment(first.deployment.deployment_id).status, "superseded", "已取代的记录不受影响");

    // 撤回后的五类操作全部 OWNER_WITHDRAWN。
    await expectServiceCode(() => f.create(), "OWNER_WITHDRAWN", { label: "撤回后创建" });
    await expectServiceCode(
      () => f.publish(second.deployment, false),
      "OWNER_WITHDRAWN",
      { label: "撤回后发布" },
    );
    await expectServiceCode(() => f.claim(second.deployment), "OWNER_WITHDRAWN", { label: "撤回后领取" });
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: second.signedRecord,
          controlProof: f.attest(second.deployment),
          runtimeProof: f.measure(second.deployment),
        }),
      "OWNER_WITHDRAWN",
      { label: "撤回后激活" },
    );
    await expectServiceCode(
      () => f.reverify(second.deployment, { signedRecord: second.signedRecord }),
      "OWNER_WITHDRAWN",
      { label: "撤回后复核" },
    );
    // 状态保持 withdrawn / held。
    assert.equal(f.ledger.getStore(f.identity.storeId).status, "withdrawn");
    assert.equal(f.ledger.getDeployment(second.deployment.deployment_id).status, "held");
  });

  it("重复撤回幂等：返回同一 withdrawn 状态，不改写已 held 的部署", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.activateNew();
    f.withdraw();
    f.clock.advance(10);
    const again = f.withdraw();
    assert.equal(again.status, "withdrawn");
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "held");
  });

  it("错误账号 / 错误应用 / 错误地址的撤回：ACCOUNT_MISMATCH / STORE_MISMATCH，且不产生任何状态变化", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.activateNew();
    const before = readRawState(f.dbPath);

    await expectServiceCode(
      () => f.withdraw({ actorAccountScope: digest("account:other") }),
      "ACCOUNT_MISMATCH",
      { label: "错误账号", name: "DeploymentServiceError" },
    );
    await expectServiceCode(() => f.withdraw({ appId: "app_other" }), "STORE_MISMATCH", {
      label: "错误应用",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(() => f.withdraw({ origin: "https://other.example.com" }), "STORE_MISMATCH", {
      label: "错误地址",
      name: "DeploymentServiceError",
    });

    assert.deepStrictEqual(readRawState(f.dbPath), before, "失败的撤回不得改写任何持久化状态");
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "active");
    assert.equal(f.current().deployment_id, deployment.deployment_id);
  });

  it("关闭重开数据库：withdrawn/held 状态持久保持，操作仍被拒", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.activateNew();
    f.withdraw();
    const before = readRawState(f.dbPath);

    const reopenedService = f.reopen();
    const store = reopenedService.getStore(f.identity.storeId);
    assert.equal(store.status, "withdrawn");
    assert.equal(store.current_deployment_id, null);
    assert.equal(reopenedService.getDeployment(deployment.deployment_id).status, "held");
    assert.equal(reopenedService.currentDeployment(f.identity.storeId), null);

    await expectServiceCode(
      () =>
        reopenedService.createDeployment({
          actorAccountScope: f.identity.accountScope,
          storeId: f.identity.storeId,
          requestId: "request_after_reopen",
          openingDigest: f.identity.openingDigest,
          appId: f.identity.appId,
          origin: f.identity.origin,
          artifactDigest: digest("artifact:after_reopen"),
          instanceKeyThumbprint: deployment.instance_key_thumbprint,
        }),
      "OWNER_WITHDRAWN",
      { label: "重开后创建" },
    );
    await expectServiceCode(
      () => reopenedService.claimDeployment({ actorAccountScope: f.identity.accountScope, deploymentId: deployment.deployment_id, instanceKeyThumbprint: deployment.instance_key_thumbprint }),
      "OWNER_WITHDRAWN",
      { label: "重开后领取" },
    );
    assert.deepStrictEqual(readRawState(f.dbPath), before, "重开与失败尝试均不得改写持久化状态");
  });
});
