import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createIsolatedEvidenceAttestor,
  createOpeningEvidenceChain,
  createOpeningGrantSigner,
} from "../kiwi-merchant-buddy/platform/opening-evidence-chain.mjs";
import {
  AUDIENCE,
  createChainFixture,
  createHarness,
  digest,
  expectServiceCode,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C5：错误目标绑定一律拒绝", () => {
  it("控制证明绑定错误的 store/opening/app/origin/deployment/generation → CONTROL_PROOF_MISMATCH", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    for (const [label, override] of [
      ["错误 store", { storeId: "store_other" }],
      ["错误 opening", { openingDigest: digest("chain-opening:other") }],
      ["错误 app", { appId: "app_other" }],
      ["错误 origin", { origin: "https://other.example.com" }],
      ["错误 deployment", { deploymentId: "dep_other" }],
      ["错误 generation", { generation: deployment.generation + 1 }],
    ]) {
      await expectServiceCode(
        () =>
          f.chain.activateDeployment({
            actorAccountScope: f.identity.accountScope,
            signedRecord,
            entryPublishProof,
            controlProof: f.attest(deployment, override),
            runtimeProof: f.measure(deployment),
          }),
        "CONTROL_PROOF_MISMATCH",
        `控制证明${label}`,
      );
    }
  });

  it("入口发布证明绑定错误目标 → ENTRY_PUBLISH_PROOF_MISMATCH", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord } = f.create();
    for (const [label, override] of [
      ["错误 store", { storeId: "store_other" }],
      ["错误 opening", { openingDigest: digest("chain-opening:other") }],
      ["错误 app", { appId: "app_other" }],
      ["错误 runtime origin", { runtimeOrigin: "https://other.example.com" }],
      ["错误 deployment", { deploymentId: "dep_other" }],
      ["错误 generation", { generation: deployment.generation + 1 }],
      ["错误 artifact", { artifactDigest: digest("chain-artifact:other") }],
    ]) {
      await expectServiceCode(
        () => {
          // 直接用 attestor 构造错误绑定的证明（签名有效但目标错误），再走激活校验。
          const proof = f.entryPublish.attest({
            accountScope: f.identity.accountScope,
            storeId: f.identity.storeId,
            openingDigest: f.identity.openingDigest,
            appId: f.identity.appId,
            entryOrigin: f.entryOrigin,
            runtimeOrigin: f.identity.origin,
            deploymentId: deployment.deployment_id,
            generation: deployment.generation,
            artifactDigest: deployment.artifact_digest,
            publishedAt: f.clock.value,
            ...override,
          });
          return f.chain.activateDeployment({
            actorAccountScope: f.identity.accountScope,
            signedRecord,
            entryPublishProof: proof,
            controlProof: f.attest(deployment),
            runtimeProof: f.measure(deployment),
          });
        },
        "ENTRY_PUBLISH_PROOF_MISMATCH",
        `入口发布证明${label}`,
      );
    }
  });

  it("入口发布证明的 runtime/entry origin 互换 → 结构拒绝（非 workbuddy 侧无法作为 entry_origin）", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment } = f.create();
    await expectServiceCode(
      () =>
        f.entryPublish.attest({
          accountScope: f.identity.accountScope,
          storeId: f.identity.storeId,
          openingDigest: f.identity.openingDigest,
          appId: f.identity.appId,
          entryOrigin: f.identity.origin,
          runtimeOrigin: f.entryOrigin,
          deploymentId: deployment.deployment_id,
          generation: deployment.generation,
          artifactDigest: deployment.artifact_digest,
          publishedAt: f.clock.value,
        }),
      "INVALID_ENTRY_PUBLISH_INPUT",
      "entry/runtime origin 互换后 entry_origin 不再满足 workbuddy 约束",
    );
  });

  it("运行证明绑定错误 deployment/app/origin → RUNTIME_PROOF_MISMATCH", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    for (const [label, override] of [
      ["错误 deployment", { deploymentId: "dep_other" }],
      ["错误 app", { appId: "app_other" }],
      ["错误 origin", { origin: "https://other.example.com" }],
    ]) {
      // 用合成 deployment 对象驱动 measure，得到目标字段错误的运行证明。
      const wrong = f.runtime.measure({
        deployment: {
          deployment_id: override.deploymentId ?? deployment.deployment_id,
          app_id: override.appId ?? deployment.app_id,
          origin: override.origin ?? deployment.origin,
          artifact_digest: deployment.artifact_digest,
        },
        observedAt: f.clock.value,
      });
      await expectServiceCode(
        () =>
          f.chain.activateDeployment({
            actorAccountScope: f.identity.accountScope,
            signedRecord,
            entryPublishProof,
            controlProof: f.attest(deployment),
            runtimeProof: wrong,
          }),
        "RUNTIME_PROOF_MISMATCH",
        `运行证明${label}`,
      );
    }
    // 错误 artifact（running_digest 与记录不符）属于版本漂移，见 chain-09。
  });

  it("错误实例密钥指纹 → claim 拒绝 INSTANCE_KEY_MISMATCH", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment } = f.stage();
    f.publish(deployment);
    await expectServiceCode(
      () =>
        f.ledger.claimDeployment({
          deploymentId: deployment.deployment_id,
          instanceKeyThumbprint: digest("instance-key:other"),
        }),
      "INSTANCE_KEY_MISMATCH",
      "错误实例密钥指纹",
    );
    // 正确指纹可认领；链路内该指纹随激活记录进入安装证据绑定。
    const claimed = f.ledger.claimDeployment({
      deploymentId: deployment.deployment_id,
      instanceKeyThumbprint: deployment.instance_key_thumbprint,
    });
    assert.equal(claimed.claimed_at, f.clock.value);
  });

  it("错误 audience / TTL 的角色配置 → 构造期 INVALID_CHAIN_CONFIGURATION", async (t) => {
    const f = createChainFixture(createHarness(t));
    const base = {
      ledger: f.ledger,
      issuer: f.issuer,
      entryPublish: f.entryPublish,
      control: f.control,
      runtime: f.runtime,
      audience: AUDIENCE,
      now: f.clock.now,
    };
    await expectServiceCode(
      () =>
        createOpeningEvidenceChain({
          ...base,
          evidence: createIsolatedEvidenceAttestor({
            ...f.keys.grant,
            audience: "https://other-audience.example.com",
          }),
          grant: f.grant,
        }),
      "INVALID_CHAIN_CONFIGURATION",
      "evidence audience 与链路不一致",
    );
    await expectServiceCode(
      () =>
        createOpeningEvidenceChain({
          ...base,
          evidence: f.evidence,
          grant: createOpeningGrantSigner({
            ...f.keys.evidence,
            audience: "https://other-audience.example.com",
          }),
        }),
      "INVALID_CHAIN_CONFIGURATION",
      "grant audience 与链路不一致",
    );
    for (const [label, patch] of [
      ["evidenceTtlSeconds 超过 300", { evidenceTtlSeconds: 301 }],
      ["grantTtlSeconds 超过 300", { grantTtlSeconds: 301 }],
      ["proofMaxAgeSeconds 非正数", { proofMaxAgeSeconds: 0 }],
      ["audience 非 canonical origin", { audience: "https://audience.example.com/" }],
    ]) {
      await expectServiceCode(
        () => createChainFixture(createHarness(t), { chain: patch, register: false }).chain,
        "INVALID_CHAIN_CONFIGURATION",
        label,
      );
    }
  });
});
