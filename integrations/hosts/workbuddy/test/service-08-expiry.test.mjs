import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  DEFAULT_PROOF_MAX_AGE_SECONDS,
  DEFAULT_TTL_SECONDS,
  createServiceFixture,
  createHarness,
  expectServiceCode,
  readRawState,
} from "./helpers/service-test-kit.mjs";

describe("场景 S8：过期与新鲜度窗口", () => {
  it("推进注入时钟超过 TTL：带完整签名的激活被拒为 DEPLOYMENT_EXPIRED 并落库 expired", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const expiresAt = deployment.expires_at;
    assert.equal(expiresAt, deployment.created_at + DEFAULT_TTL_SECONDS);
    f.clock.advance(DEFAULT_TTL_SECONDS + 1);
    const at = f.clock.value;

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment, { observedAt: at }),
          runtimeProof: f.measure(deployment, { observedAt: at }),
        }),
      "DEPLOYMENT_EXPIRED",
      { label: "过期后激活" },
    );

    const row = f.ledger.getDeployment(deployment.deployment_id);
    assert.equal(row.status, "expired", "过期必须被持久化");
    assert.equal(f.current(), null);
    const raw = readRawState(f.dbPath).deployments.find((r) => r.deployment_id === deployment.deployment_id);
    assert.equal(raw.status, "expired", "expired 必须已提交落库（commitThenFail 语义）");
  });

  it("未发布的部署同样会过期：publish 被拒为 DEPLOYMENT_EXPIRED", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.clock.advance(DEFAULT_TTL_SECONDS + 1);

    await expectServiceCode(() => f.publish(deployment), "DEPLOYMENT_EXPIRED", { label: "过期后发布" });
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "expired");
  });

  it("过期后领取也被拒为 DEPLOYMENT_EXPIRED", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    f.clock.advance(DEFAULT_TTL_SECONDS + 1);
    await expectServiceCode(() => f.claim(deployment), "DEPLOYMENT_EXPIRED", { label: "过期后领取" });
  });

  it("控制证明超出新鲜度窗口：CONTROL_PROOF_STALE（服务层 proofMaxAgeSeconds）", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const now = f.clock.value;
    const activateWithControl = (observedAt) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord: f.issuer.issue(deployment),
        controlProof: f.attest(deployment, { observedAt }),
        runtimeProof: f.measure(deployment),
      });

    await expectServiceCode(
      () => activateWithControl(now - DEFAULT_PROOF_MAX_AGE_SECONDS - 1),
      "CONTROL_PROOF_STALE",
      { label: "控制证明早了 121 秒", name: "DeploymentServiceError" },
    );
    await expectServiceCode(() => activateWithControl(now + 5), "CONTROL_PROOF_STALE", {
      label: "控制证明来自未来",
      name: "DeploymentServiceError",
    });
    // 恰好在窗口边界（120 秒前）仍可接受，随后激活成功。
    const active = await activateWithControl(now - DEFAULT_PROOF_MAX_AGE_SECONDS);
    assert.equal(active.status, "active");
    assert.deepStrictEqual(f.current(), active);
  });

  it("运行证明超出新鲜度窗口：RUNTIME_PROOF_STALE（账本层 runtimeProofMaxAgeSeconds）", async (t) => {
    const f = createServiceFixture(createHarness(t));
    const { deployment } = f.create();
    f.publish(deployment);
    const now = f.clock.value;
    const activateWithRuntime = (observedAt) =>
      f.service.activateDeployment({
        actorAccountScope: f.identity.accountScope,
        signedRecord: f.issuer.issue(deployment),
        controlProof: f.attest(deployment),
        runtimeProof: f.measure(deployment, { observedAt }),
      });

    await expectServiceCode(
      () => activateWithRuntime(now - DEFAULT_PROOF_MAX_AGE_SECONDS - 1),
      "RUNTIME_PROOF_STALE",
      { label: "运行证明早了 121 秒" },
    );
    await expectServiceCode(() => activateWithRuntime(now + 5), "RUNTIME_PROOF_STALE", {
      label: "运行证明来自未来",
    });
    // 恰好在窗口边界（120 秒前）仍可接受，随后激活成功。
    const active = await activateWithRuntime(now - DEFAULT_PROOF_MAX_AGE_SECONDS);
    assert.equal(active.status, "active");
    assert.deepStrictEqual(f.current(), active);
  });

  it("服务层 proofMaxAgeSeconds 可配置：更紧的窗口同样生效", async (t) => {
    const f = createServiceFixture(createHarness(t), { service: { proofMaxAgeSeconds: 30 } });
    const { deployment } = f.create();
    f.publish(deployment);
    const now = f.clock.value;

    await expectServiceCode(
      () =>
        f.service.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord: f.issuer.issue(deployment),
          controlProof: f.attest(deployment, { observedAt: now - 31 }),
          runtimeProof: f.measure(deployment),
        }),
      "CONTROL_PROOF_STALE",
      { label: "31 秒前的控制证明（窗口 30 秒）", name: "DeploymentServiceError" },
    );
    assert.equal(f.ledger.getDeployment(deployment.deployment_id).status, "published");
  });
});
