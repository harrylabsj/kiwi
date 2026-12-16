import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { createControlAttestor } from "../kiwi-merchant-buddy/platform/deployment-service.mjs";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
  readRawState,
} from "./helpers/service-test-kit.mjs";

describe("场景 S3：账号隔离（换号拒绝）", () => {
  it("用另一个 actorAccountScope 调用创建/发布/领取/激活/复核/撤回：一律 ACCOUNT_MISMATCH 且状态不变", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment, signedRecord } = f.activateNew();
    // 先造一份已发布未激活的部署，供激活/复核的换号尝试。
    const second = f.create();
    f.publish(second.deployment);
    const before = readRawState(f.dbPath);
    const other = digest("account:other");
    const asOther = { actorAccountScope: other };

    await expectServiceCode(() => f.create({ actorAccountScope: other }), "ACCOUNT_MISMATCH", {
      label: "创建",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(
      () => f.publish(deployment, true, asOther),
      "ACCOUNT_MISMATCH",
      { label: "发布", name: "DeploymentServiceError" },
    );
    await expectServiceCode(() => f.claim(deployment, asOther), "ACCOUNT_MISMATCH", {
      label: "领取",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: other,
          signedRecord,
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment),
        }),
      "ACCOUNT_MISMATCH",
      { label: "激活", name: "DeploymentServiceError" },
    );
    await expectServiceCode(
      () => f.reverify(deployment, { ...asOther }),
      "ACCOUNT_MISMATCH",
      { label: "复核", name: "DeploymentServiceError" },
    );
    await expectServiceCode(() => f.withdraw({ actorAccountScope: other }), "ACCOUNT_MISMATCH", {
      label: "撤回",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(
      () => f.service.withdrawStore({ actorAccountScope: other, storeId: f.identity.storeId, appId: f.identity.appId, origin: f.identity.origin }),
      "ACCOUNT_MISMATCH",
      { label: "撤回（显式参数）", name: "DeploymentServiceError" },
    );

    // 所有换号尝试不得改写任何持久化状态。
    assert.deepStrictEqual(readRawState(f.dbPath), before, "换号尝试不得改写任何持久化状态");
    assert.equal(f.current(), null, "当前部署保持为空（second 尚未激活）");
    assert.equal(f.ledger.getDeployment(second.deployment.deployment_id).status, "published");
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "superseded");
  });

  it("行为观察：错误账号查询不存在的店先返回 STORE_NOT_REGISTERED（存在性先于账号校验）", async (t) => {
    const f = createServiceFixture(createHarness(t));
    // 实现顺序为“先查店、后比账号”：错误账号 + 不存在的店得到 STORE_NOT_REGISTERED
    // 而非 ACCOUNT_MISMATCH。这向错误账号泄露了店是否存在，作为设计观察记录于此。
    await expectServiceCode(
      () => f.service.createDeployment({ actorAccountScope: digest("account:other"), storeId: "store_missing" }),
      "STORE_NOT_REGISTERED",
      { label: "错误账号 + 不存在的店" },
    );
    // 而错误账号 + 存在的店始终 ACCOUNT_MISMATCH。
    await expectServiceCode(
      () => f.service.createDeployment({ actorAccountScope: digest("account:other"), storeId: f.identity.storeId }),
      "ACCOUNT_MISMATCH",
      { label: "错误账号 + 存在的店", name: "DeploymentServiceError" },
    );
  });

  it("使用其他账号签署的控制证明：CONTROL_PROOF_MISMATCH 拒绝激活", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment, { accountScope: digest("account:other") });
    assert.equal(controlProof.proof.account_scope, digest("account:other"), "前提：证明绑定的是别的账号");

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof,
          runtimeProof: f.measure(deployment),
        }),
      "CONTROL_PROOF_MISMATCH",
      { label: "他人账号的控制证明", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published", "激活未成功");
    assert.equal(f.current(), null);
  });

  it("用另一个密钥对（伪造的 control 角色）签署控制证明：签名无效被拒", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const rogue = createControlAttestor({
      privateKey: f.keys.runtime.privateKey,
      publicKey: f.keys.runtime.publicKey,
      now: f.clock.now,
    });
    const forged = rogue.attest({
      accountScope: f.identity.accountScope,
      storeId: f.identity.storeId,
      openingDigest: f.identity.openingDigest,
      appId: f.identity.appId,
      origin: f.identity.origin,
      deploymentId: deployment.deployment_id,
      generation: deployment.generation,
      observedAt: f.clock.value,
    });
    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: forged,
          runtimeProof: f.measure(deployment),
        }),
      "CONTROL_PROOF_SIGNATURE_INVALID",
      { label: "伪造 control 角色的控制证明", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
  });
});
