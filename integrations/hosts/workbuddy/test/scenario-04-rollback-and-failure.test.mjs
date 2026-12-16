import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  DEFAULT_TTL_SECONDS,
  DEPLOYMENT_ID_PATTERN,
  createFixture,
  createHarness,
  digest,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

describe("场景 4：回退与失败记录", () => {
  it("创建第 2 代后旧记录变为 superseded，旧代次不能再发布、领取或激活", async (t) => {
    const f = createFixture(createHarness(t));
    const gen1 = f.activate(f.publish(f.create()));
    assert.deepStrictEqual(f.current(), gen1);
    f.clock.advance(10);

    const gen2 = f.create();

    assert.equal(gen2.generation, 2);
    assert.equal(gen2.status, "pending");
    const old = f.ledger.getDeployment(gen1.deployment_id);
    assert.equal(old.status, "superseded");
    assert.equal(f.current(), null, "被取代的记录不得继续作为当前部署");
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, null);

    await expectCode(() => f.publish(old), "DEPLOYMENT_SUPERSEDED", "发布");
    await expectCode(() => f.claim(old), "DEPLOYMENT_SUPERSEDED", "领取");
    await expectCode(() => f.activate(old), "DEPLOYMENT_SUPERSEDED", "激活");
    assert.deepStrictEqual(f.ledger.getDeployment(old.deployment_id), old);
    assert.equal(f.current(), null);
  });

  it("rollbackDeployment 生成新的唯一 deployment_id 和递增 generation，记录 rollback_of，不复用旧记录", async (t) => {
    const f = createFixture(createHarness(t));
    const gen1 = f.activate(f.publish(f.create()));
    f.activate(f.publish(f.create()));
    f.clock.advance(10);

    const rollback = f.ledger.rollbackDeployment({
      storeId: f.identity.storeId,
      rollbackOf: gen1.deployment_id,
      requestId: "rollback_1",
      artifactDigest: gen1.artifact_digest,
      instanceKeyThumbprint: gen1.instance_key_thumbprint,
    });

    assert.notEqual(rollback.deployment_id, gen1.deployment_id);
    assert.match(rollback.deployment_id, DEPLOYMENT_ID_PATTERN);
    assert.equal(rollback.generation, 3, "generation 必须递增");
    assert.equal(rollback.rollback_of, gen1.deployment_id);
    assert.equal(rollback.artifact_digest, gen1.artifact_digest, "制品摘要与目标旧记录相同");
    assert.equal(rollback.instance_key_thumbprint, gen1.instance_key_thumbprint);
    assert.equal(rollback.status, "pending");
    assert.equal(rollback.created_at, BASE_TIME + 10);
    assert.equal(rollback.expires_at, rollback.created_at + DEFAULT_TTL_SECONDS);
    assert.equal(f.current(), null);

    // The target keeps its own id and history: it is superseded, not reused.
    assert.deepStrictEqual(
      f.ledger.getDeployment(gen1.deployment_id),
      { ...gen1, status: "superseded" },
      "目标旧记录不得被改写或复用",
    );
    assert.equal(f.ledger.getDeployment(rollback.deployment_id).generation, 3);
    const rows = readRawState(f.dbPath).deployments;
    assert.equal(rows.length, 3, "回退必须新增一条记录");
    assert.equal(new Set(rows.map((row) => row.deployment_id)).size, 3);
    assert.deepEqual(
      rows.map((row) => row.generation).sort((a, b) => a - b),
      [1, 2, 3],
    );
  });

  it("回退记录发布并通过运行证明后成为当前部署", async (t) => {
    const f = createFixture(createHarness(t));
    const gen1 = f.activate(f.publish(f.create()));
    const gen2 = f.activate(f.publish(f.create()));
    const gen1Superseded = f.ledger.getDeployment(gen1.deployment_id);
    assert.equal(gen1Superseded.status, "superseded");

    const rollback = f.ledger.rollbackDeployment({
      storeId: f.identity.storeId,
      rollbackOf: gen1.deployment_id,
      requestId: "rollback_1",
    });
    const active = f.activate(f.publish(rollback));

    assert.equal(active.status, "active");
    assert.equal(active.generation, 3);
    assert.equal(active.rollback_of, gen1.deployment_id);
    assert.deepStrictEqual(f.current(), active);
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, rollback.deployment_id);
    assert.deepStrictEqual(f.ledger.getDeployment(gen1.deployment_id), gen1Superseded);
    assert.equal(f.ledger.getDeployment(gen2.deployment_id).status, "superseded");
  });

  it("回退目标非法时拒绝（ROLLBACK_TARGET_INVALID），不创建记录", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();

    for (const [label, rollbackOf] of [
      ["不存在的部署", "dep_unknown"],
      ["非法 id", "bad id!"],
    ]) {
      await expectCode(
        () => f.ledger.rollbackDeployment({ storeId: f.identity.storeId, rollbackOf, requestId: "rollback_1" }),
        "ROLLBACK_TARGET_INVALID",
        label,
      );
    }

    assert.deepStrictEqual(readRawState(f.dbPath).deployments, [dep]);
  });

  it("发布失败（succeeded:false）的记录为 failed：不得成为当前部署，也不能被激活或领取", async (t) => {
    const f = createFixture(createHarness(t));
    f.activate(f.publish(f.create())); // 第 1 代为当前部署
    const candidate = f.create(); // 第 2 代 pending
    f.clock.advance(5);

    const failed = f.publish(candidate, false);

    assert.equal(failed.status, "failed");
    assert.equal(failed.failed_at, BASE_TIME + 5);
    for (const column of ["published_at", "activated_at", "claimed_at"]) {
      assert.equal(failed[column], null, `失败记录的 ${column} 应为空`);
    }
    assert.equal(f.current(), null, "失败记录不得成为当前部署");
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, null);

    await expectCode(() => f.activate(failed), "DEPLOYMENT_FAILED", "激活");
    await expectCode(() => f.claim(failed), "DEPLOYMENT_FAILED", "领取");
    await expectCode(() => f.publish(failed, true), "DEPLOYMENT_FAILED", "再次发布为成功");
    assert.deepStrictEqual(f.publish(failed, false), failed, "重复报告失败必须幂等");
    assert.deepStrictEqual(f.ledger.getDeployment(failed.deployment_id), failed);
    assert.equal(f.current(), null, "失败不改变“不得标记为当前”的约束");

    // A failed generation does not poison the store.
    const next = f.create({ artifactDigest: digest("artifact:retry") });
    assert.equal(next.generation, 3);
    assert.equal(f.ledger.getDeployment(failed.deployment_id).status, "failed");
  });
});
