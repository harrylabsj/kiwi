import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  createChainFixture,
  createHarness,
  expectServiceCode,
  readRawState,
} from "./helpers/chain-test-kit.mjs";

describe("链路 C8：过期与新鲜度窗口", () => {
  it("超过部署 TTL 后原址发布被拒并落库 expired", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment } = f.create();
    f.clock.advance(301);
    await expectServiceCode(
      () => f.publish(deployment),
      "DEPLOYMENT_EXPIRED",
      "TTL 后发布",
    );
    const state = readRawState(f.dbPath);
    assert.equal(state.deployments[0].status, "expired", "过期状态持久化");
    assert.equal(state.deployments[0].expires_at, BASE_TIME + 300);
    assert.equal(f.current(), null);
  });

  it("超过部署 TTL 后激活被拒并落库 expired", async (t) => {
    const f = createChainFixture(createHarness(t));
    const { deployment, signedRecord } = f.stage();
    f.clock.advance(301);
    // 三份证明全部以当前时间重新签发（证明新鲜度独立于记录 TTL），才触及账本层过期检查。
    const freshEntryProof = f.entryPublish.attest({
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
    });
    await expectServiceCode(
      () =>
        f.chain.activateDeployment({
          actorAccountScope: f.identity.accountScope,
          signedRecord,
          entryPublishProof: freshEntryProof,
          controlProof: f.attest(deployment),
          runtimeProof: f.measure(deployment),
        }),
      "DEPLOYMENT_EXPIRED",
      "TTL 后激活",
    );
    assert.equal(readRawState(f.dbPath).deployments[0].status, "expired");
    assert.equal(f.current(), null);
  });

  it("入口发布证明超新鲜度窗口 → ENTRY_PUBLISH_PROOF_STALE；边界值可过", async (t) => {
    const f = createChainFixture(createHarness(t));
    const boundary = f.stage({ requestId: "request_boundary" }, { publishedAt: BASE_TIME - 120 });
    const active = f.activate(boundary.deployment, boundary.signedRecord, boundary.entryPublishProof);
    assert.equal(active.status, "active", "恰好 120s 旧仍在窗口内");

    const stale = f.stage({ requestId: "request_stale" }, { publishedAt: BASE_TIME - 121 });
    await expectServiceCode(
      () => f.activate(stale.deployment, stale.signedRecord, stale.entryPublishProof),
      "ENTRY_PUBLISH_PROOF_STALE",
      "121s 旧超窗",
    );
    // 未来时间戳同样拒绝。
    const future = f.stage({ requestId: "request_future" }, { publishedAt: BASE_TIME + 1 });
    await expectServiceCode(
      () => f.activate(future.deployment, future.signedRecord, future.entryPublishProof),
      "ENTRY_PUBLISH_PROOF_STALE",
      "published_at 在未来",
    );
  });

  it("控制证明超新鲜度窗口 → CONTROL_PROOF_STALE；边界值可过", async (t) => {
    const f = createChainFixture(createHarness(t));
    const boundary = f.stage();
    const active = f.activate(boundary.deployment, boundary.signedRecord, boundary.entryPublishProof, {
      control: { observedAt: BASE_TIME - 120 },
    });
    assert.equal(active.status, "active", "恰好 120s 旧仍在窗口内");

    const stale = f.stage({ requestId: "request_stale" });
    await expectServiceCode(
      () => f.activate(stale.deployment, stale.signedRecord, stale.entryPublishProof, {
        control: { observedAt: BASE_TIME - 121 },
      }),
      "CONTROL_PROOF_STALE",
      "121s 旧超窗",
    );
  });

  it("运行证明超新鲜度窗口 → RUNTIME_PROOF_STALE；边界值可过", async (t) => {
    const f = createChainFixture(createHarness(t));
    const boundary = f.stage();
    const active = f.activate(boundary.deployment, boundary.signedRecord, boundary.entryPublishProof, {
      runtime: { observedAt: BASE_TIME - 120 },
    });
    assert.equal(active.status, "active", "恰好 120s 旧仍在窗口内");

    const stale = f.stage({ requestId: "request_stale" });
    await expectServiceCode(
      () => f.activate(stale.deployment, stale.signedRecord, stale.entryPublishProof, {
        runtime: { observedAt: BASE_TIME - 121 },
      }),
      "RUNTIME_PROOF_STALE",
      "121s 旧超窗",
    );
  });

  it("安装证据过期后 → EVIDENCE_EXPIRED（239s 可用，240s 拒绝）", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();
    const evidence = run.evidenceEnvelope.evidence;
    assert.equal(evidence.evidence_issued_at, BASE_TIME);
    assert.equal(evidence.evidence_expires_at, BASE_TIME + 240);

    f.clock.set(BASE_TIME + 239);
    const freshGrant = f.grantFor(run.evidenceEnvelope, { openingId: "opening_late" });
    assert.equal(freshGrant.grant.opening_id, "opening_late", "证据有效期内仍可签发");

    f.clock.set(BASE_TIME + 240);
    await expectServiceCode(
      () =>
        f.chain.issueOpeningGrant({
          actorAccountScope: f.identity.accountScope,
          installationEvidence: run.evidenceEnvelope,
          openingId: "opening_replay",
          consentDigest: run.grantEnvelope.grant.consent_digest,
        }),
      "EVIDENCE_EXPIRED",
      "证据到点后签发",
    );
  });

  it("opening grant 过期后 → OPENING_GRANT_EXPIRED（119s 可用，120s 拒绝）", async (t) => {
    const f = createChainFixture(createHarness(t));
    const run = f.runChain();
    assert.equal(run.grantEnvelope.grant.expires_at, BASE_TIME + 120);

    f.clock.set(BASE_TIME + 119);
    assert.equal(f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope }).opening_id, "opening_chain_default");

    f.clock.set(BASE_TIME + 120);
    await expectServiceCode(
      () => f.chain.verifyOpeningGrant({ openingGrant: run.grantEnvelope }),
      "OPENING_GRANT_EXPIRED",
      "grant 到点后验证",
    );
  });

  it("自定义 TTL 边界：evidenceTtlSeconds=300 / grantTtlSeconds=300 可配置并按其签发", async (t) => {
    const f = createChainFixture(createHarness(t), {
      chain: { evidenceTtlSeconds: 300, grantTtlSeconds: 300 },
    });
    const run = f.runChain();
    assert.equal(run.evidenceEnvelope.evidence.evidence_expires_at - run.evidenceEnvelope.evidence.evidence_issued_at, 300);
    assert.equal(run.grantEnvelope.grant.expires_at - run.grantEnvelope.grant.issued_at, 300);
    assert.equal(run.verified.opening_id, "opening_chain_default");
  });
});
