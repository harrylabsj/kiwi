import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createChainFixture,
  createHarness,
  digest,
  expectServiceCode,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C3：更换 actorAccountScope 一律拒绝且状态不变", () => {
  it("另一账号调用创建/发布/激活/证据/签发/验证/撤回/失权报告均 ACCOUNT_MISMATCH", async (t) => {
    const f = createChainFixture(createHarness(t));
    const other = digest("chain-account:other");

    // 先把 gen1 完整走通，作为"状态不变"的基准。
    // 换号尝试全部复用 gen1 的信封：ACCOUNT_MISMATCH 在触库之前抛出，状态零变更。
    const run = f.runChain();

    await expectServiceCode(
      () =>
        f.chain.createDeployment({
          actorAccountScope: other,
          storeId: f.identity.storeId,
          requestId: "request_other",
          openingDigest: f.identity.openingDigest,
          appId: f.identity.appId,
          origin: f.identity.origin,
          artifactDigest: digest("chain-artifact:other"),
          instanceKeyThumbprint: run.active.instance_key_thumbprint,
        }),
      "ACCOUNT_MISMATCH",
      "换号创建部署",
    );
    await expectServiceCode(
      () =>
        f.chain.publishToOriginalAddress({
          actorAccountScope: other,
          deploymentId: run.deployment.deployment_id,
          entryOrigin: f.entryOrigin,
        }),
      "ACCOUNT_MISMATCH",
      "换号原址发布",
    );
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: other,
          signedRecord: run.signedRecord,
          entryPublishProof: run.entryPublishProof,
          controlProof: f.attest(run.deployment),
          runtimeProof: f.measure(run.deployment),
        }),
      "ACCOUNT_MISMATCH",
      "换号激活",
    );
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          actorAccountScope: other,
          signedRecord: run.signedRecord,
          entryPublishProof: run.entryPublishProof,
          controlProof: f.attest(run.deployment),
          runtimeProof: f.measure(run.deployment),
          card: f.card(),
        }),
      "ACCOUNT_MISMATCH",
      "换号生成安装证据",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: other,
          installationEvidence: run.evidenceEnvelope,
          openingId: "opening_other",
          consentDigest: digest("chain-consent:other"),
        }),
      "ACCOUNT_MISMATCH",
      "换号签发 grant",
    );
    await expectServiceCode(
      () =>
        f.chain.verifyOpeningGrant({
          openingGrant: {
            ...run.grantEnvelope,
            grant: { ...run.grantEnvelope.grant, account_scope: other },
          },
        }),
      "OPENING_GRANT_SIGNATURE_INVALID",
      "grant 换绑他人账号后签名不再有效",
    );
    await expectServiceCode(
      () =>
        f.chain.withdrawStore({
          actorAccountScope: other,
          storeId: f.identity.storeId,
          appId: f.identity.appId,
          origin: f.identity.origin,
        }),
      "ACCOUNT_MISMATCH",
      "换号撤回店铺",
    );
    await expectServiceCode(
      () =>
        f.chain.reportControlLost({
          actorAccountScope: other,
          storeId: f.identity.storeId,
          appId: f.identity.appId,
          origin: f.identity.origin,
        }),
      "ACCOUNT_MISMATCH",
      "换号失权报告",
    );

    // 状态不变：gen1 仍是 active 当前部署；店铺未受影响。
    const store = f.chain.getStore(f.identity.storeId);
    assert.equal(store.status, "active");
    assert.equal(store.control_status, "verified");
    assert.equal(store.current_deployment_id, run.active.deployment_id);
    assert.equal(f.current()?.deployment_id, run.active.deployment_id);
    // 正主的所有操作仍然可用。
    assert.equal(f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope }).opening_id, "opening_chain_default");
  });
});
