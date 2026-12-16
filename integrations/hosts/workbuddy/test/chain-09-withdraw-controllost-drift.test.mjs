import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  createChainFixture,
  createHarness,
  digest,
  expectServiceCode,
  readRawState,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C9：撤回、失权与程序不符", () => {
  it("withdrawStore 后激活/证据/签发/验证 grant 均被拒 OWNER_WITHDRAWN 且持久化", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();

    f.chain.withdrawStore({
      actorAccountScope: f.identity.accountScope,
      storeId: f.identity.storeId,
      appId: f.identity.appId,
      origin: f.identity.origin,
    });

    await expectServiceCode(
      () => f.activate(run.deployment, run.signedRecord, run.entryPublishProof),
      "OWNER_WITHDRAWN",
      "撤回后激活",
    );
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          actorAccountScope: f.identity.accountScope,
          signedRecord: run.signedRecord,
          entryPublishProof: run.entryPublishProof,
          controlProof: f.attest(run.deployment),
          runtimeProof: f.measure(run.deployment),
          card: f.card(),
        }),
      "OWNER_WITHDRAWN",
      "撤回后生成证据",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: run.evidenceEnvelope,
          openingId: "opening_after_withdraw",
          consentDigest: digest("chain-consent:after"),
        }),
      "OWNER_WITHDRAWN",
      "撤回后签发 grant",
    );
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope }),
      "OWNER_WITHDRAWN",
      "撤回后验证 grant",
    );

    const state = readRawState(f.dbPath);
    const store = state.stores[0];
    assert.equal(store.status, "withdrawn", "店铺撤回状态持久化");
    assert.equal(store.current_deployment_id, null);
    for (const row of state.deployments) {
      assert.equal(row.status, "held", "未完成部署全部 held");
    }
    assert.equal(state.integrity, "ok");
  });

  it("reportControlLost 后拒绝 CONTROL_LOST 并撤销当前部署与持久化", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();

    f.chain.reportControlLost({
      actorAccountScope: f.identity.accountScope,
      storeId: f.identity.storeId,
      appId: f.identity.appId,
      origin: f.identity.origin,
    });

    await expectServiceCode(
      () => f.activate(run.deployment, run.signedRecord, run.entryPublishProof),
      "CONTROL_LOST",
      "失权后激活",
    );
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: run.evidenceEnvelope,
          openingId: "opening_after_lost",
          consentDigest: digest("chain-consent:after"),
        }),
      "CONTROL_LOST",
      "失权后签发 grant",
    );
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope }),
      "CONTROL_LOST",
      "失权后验证 grant",
    );

    const state = readRawState(f.dbPath);
    const store = state.stores[0];
    assert.equal(store.status, "needs_review", "店铺进入 needs_review");
    assert.equal(store.control_status, "lost", "控制状态持久化");
    assert.equal(store.control_lost_at, BASE_TIME);
    assert.equal(store.current_deployment_id, null);
    for (const row of state.deployments) {
      assert.equal(row.status, "held", "未完成部署全部 held");
    }
  });

  it("有效签名但 running_digest != artifact_digest 的漂移测量：激活被拒 RUNTIME_VERSION_DRIFT，记录 drifted、店铺 needs_review、当前为空", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord, entryPublishProof } = f.stage();
    const driftProof = f.measure(deployment, { runningDigest: digest("chain-artifact:rogue") });

    await expectServiceCode(
      () => f.activate(deployment, signedRecord, entryPublishProof, { runtimeProof: driftProof }),
      "RUNTIME_VERSION_DRIFT",
      "漂移测量激活",
    );

    const state = readRawState(f.dbPath);
    assert.equal(state.deployments[0].status, "drifted", "漂移状态持久化");
    assert.equal(state.stores[0].status, "needs_review", "店铺进入 needs_review");
    assert.equal(state.stores[0].current_deployment_id, null, "当前部署为空");
    assert.equal(f.current(), null);

    // 重复激活同一漂移记录仍拒绝：店铺已 needs_review，requireStoreActive 先于 drifted 状态检查。
    await expectServiceCode(
      () => f.activate(deployment, signedRecord, entryPublishProof),
      "STORE_NEEDS_REVIEW",
      "drifted 记录再次激活",
    );
    // 漂移店铺不能新建部署。
    await expectServiceCode(() => f.create(), "STORE_NEEDS_REVIEW", "漂移店铺新建部署");
    // 漂移记录不能进入证据链路。
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof,
          controlProof: f.attest(deployment),
          runtimeProof: driftProof,
          card: f.card(),
        }),
      "STORE_NEEDS_REVIEW",
      "漂移记录生成证据",
    );
  });

  it("激活后再遇漂移测量：证据生成被拒 RUNTIME_VERSION_DRIFT，原记录转为 drifted、当前为空", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();
    assert.equal(f.current()?.deployment_id, run.active.deployment_id);

    const driftProof = f.measure(run.deployment, { runningDigest: digest("chain-artifact:rogue") });
    await expectServiceCode(
      () =>
        f.chain.issueInstallationEvidence({
          actorAccountScope: f.identity.accountScope,
          signedRecord: run.signedRecord,
          entryPublishProof: run.entryPublishProof,
          controlProof: f.attest(run.deployment),
          runtimeProof: driftProof,
          card: f.card(),
        }),
      "RUNTIME_VERSION_DRIFT",
      "证据生成时漂移测量",
    );

    const state = readRawState(f.dbPath);
    const row = state.deployments.find((d) => d.deployment_id === run.active.deployment_id);
    assert.equal(row.status, "drifted", "active 记录被转为 drifted");
    assert.equal(state.stores[0].status, "needs_review");
    assert.equal(state.stores[0].current_deployment_id, null);
    assert.equal(f.current(), null, "失败记录不得成为当前");
    // 漂移后旧 grant 也不再可用（店铺 needs_review）。
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope }),
      "STORE_NEEDS_REVIEW",
      "漂移店铺验证 grant",
    );
  });
});
