import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createServiceFixture,
  createHarness,
  digest,
  expectServiceCode,
  signWith,
} from "./helpers/service-test-kit.mjs";

describe("场景 S5：错误目标绑定", () => {
  it("控制证明的 store_id/opening_digest/app_id/origin/deployment_id/generation 任一不符：CONTROL_PROOF_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const runtimeProof = f.measure(deployment);
    const activateWithControl = (overrides) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord: f.issuer.issue(deployment),
        controlProof: f.attest(deployment, overrides),
        runtimeProof,
      });

    for (const [label, overrides] of [
      ["store_id 不符", { storeId: "store_other" }],
      ["opening_digest 不符", { openingDigest: digest("opening:other") }],
      ["app_id 不符", { appId: "app_other" }],
      ["origin 不符", { origin: "https://other.example.com" }],
      ["deployment_id 不符", { deploymentId: "dep_other" }],
      ["generation 不符", { generation: deployment.generation + 1 }],
    ]) {
      await expectServiceCode(() => activateWithControl(overrides), "CONTROL_PROOF_MISMATCH", {
        label,
        name: "DeploymentServiceError",
      });
    }
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published", "激活未成功");
    assert.equal(f.current(), null);
  });

  it("运行证明目标不符：RUNTIME_PROOF_MISMATCH（deployment_id / app_id / origin）", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const controlProof = f.attest(deployment);
    const activateWithRuntime = (runtimeProof) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord: f.issuer.issue(deployment),
        controlProof,
        runtimeProof,
      });

    // deployment_id 绑定其它部署。
    await expectServiceCode(
      () => activateWithRuntime(f.measure({ ...deployment, deployment_id: "dep_other" })),
      "RUNTIME_PROOF_MISMATCH",
      { label: "deployment_id 不符" },
    );
    // app_id / origin 不符：用 runtime 私钥自签一份“合法签名但目标错误”的证明。
    const validProof = f.measure(deployment).proof;
    const rogue = (field, value) => ({
      proof: { ...validProof, [field]: value },
      signature: signWith(f.keys.runtime.privateKey, { ...validProof, [field]: value }),
    });
    await expectServiceCode(() => activateWithRuntime(rogue("app_id", "app_other")), "RUNTIME_PROOF_MISMATCH", {
      label: "app_id 不符",
    });
    await expectServiceCode(
      () => activateWithRuntime(rogue("origin", "https://other.example.com")),
      "RUNTIME_PROOF_MISMATCH",
      { label: "origin 不符" },
    );
    // 目标正确但测量到别的制品摘要 → 属于漂移，不属于目标不符（S10 覆盖）。
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
    assert.equal(f.current(), null);
  });

  it("领取公钥指纹不符：INSTANCE_KEY_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.activateNew();

    await expectServiceCode(
      () => f.claim(deployment, { instanceKeyThumbprint: digest("instance-key:rogue") }),
      "INSTANCE_KEY_MISMATCH",
      { label: "指纹不符" },
    );
    // 正确指纹可领取。
    const claimed = f.claim(deployment);
    assert.equal(claimed.claimed_at, f.clock.value);
  });

  it("创建部署时应用/地址/原申请与登记不符：STORE_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));

    for (const [label, overrides] of [
      ["app_id 不符", { appId: "app_other" }],
      ["origin 不符", { origin: "https://other.example.com" }],
      ["opening_digest 不符", { openingDigest: digest("opening:other") }],
    ]) {
      await expectServiceCode(() => f.create(overrides), "STORE_MISMATCH", { label });
    }
    // 服务层对未登记或不归属当前账号的店统一返回 ACCOUNT_MISMATCH，不泄露存在性。
    await expectServiceCode(
      () =>
        f.service.createDeployment({
          actorAccountScope: f.identity.accountScope,
          storeId: "store_missing",
          requestId: "request_missing",
        }),
      "ACCOUNT_MISMATCH",
      { label: "店未登记" },
    );
    // 失败尝试不产生部署。
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, null);
  });

  it("撤回时应用/地址/账号不符：STORE_MISMATCH / ACCOUNT_MISMATCH", async (t) => {
    const f = createServiceFixture(createHarness(t));
    await expectServiceCode(() => f.withdraw({ appId: "app_other" }), "STORE_MISMATCH", {
      label: "撤回 app_id 不符",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(() => f.withdraw({ origin: "https://other.example.com" }), "STORE_MISMATCH", {
      label: "撤回 origin 不符",
      name: "DeploymentServiceError",
    });
    await expectServiceCode(
      () => f.withdraw({ actorAccountScope: digest("account:other") }),
      "ACCOUNT_MISMATCH",
      { label: "撤回账号不符", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getStore(f.identity.storeId).status, "active", "错误撤回不得改变店铺状态");
  });
});
