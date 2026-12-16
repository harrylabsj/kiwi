import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  captureError,
  createFixture,
  createHarness,
  digest,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

/** Every write path must keep refusing once control is lost. */
async function assertAllRefused(f, held) {
  await expectCode(() => f.create({ requestId: "after_loss" }), "CONTROL_LOST", "创建部署");
  await expectCode(() => f.publish(held), "CONTROL_LOST", "发布");
  await expectCode(() => f.activate(held), "CONTROL_LOST", "激活");
  await expectCode(() => f.claim(held), "CONTROL_LOST", "领取");
  await expectCode(() => f.reverify(held), "CONTROL_LOST", "复核");
}

describe("场景 8：失权后拒绝", () => {
  for (const [label, prepare] of [
    ["pending", (f) => f.create()],
    ["published", (f) => f.publish(f.create())],
    ["active", (f) => f.activate(f.publish(f.create()))],
  ]) {
    it(`失权：${label} 部署转为 held，店铺 needs_review/lost，当前部署为空，之后全部返回 CONTROL_LOST`, async (t) => {
      const f = createFixture(createHarness(t));
      const dep = prepare(f);
      f.clock.advance(10);

      const store = f.reportControlLost();

      assert.equal(store.status, "needs_review");
      assert.equal(store.control_status, "lost");
      assert.equal(store.current_deployment_id, null);
      assert.equal(store.control_lost_at, BASE_TIME + 10);
      assert.deepStrictEqual(f.ledger.getStore(f.identity.storeId), store);
      assert.equal(f.current(), null);
      const held = f.ledger.getDeployment(dep.deployment_id);
      assert.equal(held.status, "held", `${label} 部署必须转为 held`);
      assert.deepStrictEqual({ ...held, status: dep.status }, dep, "除 status 外字段不得改变");

      const before = readRawState(f.dbPath);
      await assertAllRefused(f, held);
      assert.deepStrictEqual(readRawState(f.dbPath), before, "失权后的任何操作都不得写入");
      assert.equal(f.current(), null);
    });
  }

  it("关闭并重新打开同一数据库后，失权状态与拒绝行为保持", async (t) => {
    const f = createFixture(createHarness(t));
    const gen1 = f.activate(f.publish(f.create())); // 第 1 代
    const gen2 = f.activate(f.publish(f.create())); // 第 2 代为当前部署
    const gen1Superseded = f.ledger.getDeployment(gen1.deployment_id);
    assert.equal(gen1Superseded.status, "superseded");
    f.reportControlLost();
    const held = f.ledger.getDeployment(gen2.deployment_id);
    assert.equal(held.status, "held");
    const before = readRawState(f.dbPath);

    f.reopen();

    assert.deepStrictEqual(readRawState(f.dbPath), before);
    assert.equal(f.ledger.getStore(f.identity.storeId).control_status, "lost");
    assert.equal(f.ledger.getStore(f.identity.storeId).status, "needs_review");
    assert.deepStrictEqual(f.ledger.getDeployment(gen2.deployment_id), held);
    assert.deepStrictEqual(
      f.ledger.getDeployment(gen1.deployment_id),
      gen1Superseded,
      "已 superseded 的记录不被改标为 held",
    );
    assert.equal(f.current(), null);
    await assertAllRefused(f, held);
    assert.deepStrictEqual(readRawState(f.dbPath), before);
  });

  it("重复报告失权幂等：不改写 control_lost_at，也不改写其它记录", async (t) => {
    const f = createFixture(createHarness(t));
    const active = f.activate(f.publish(f.create()));
    const first = f.reportControlLost();
    f.clock.advance(100);
    const held = f.ledger.getDeployment(active.deployment_id);

    const second = f.reportControlLost();

    assert.deepStrictEqual(second, first);
    assert.deepStrictEqual(f.ledger.getDeployment(active.deployment_id), held);
    assert.equal(readRawState(f.dbPath).deployments.length, 1);
  });

  it("失权后以相同内容重新注册同一店铺不会恢复控制权", async (t) => {
    const f = createFixture(createHarness(t));
    f.reportControlLost();
    const before = readRawState(f.dbPath);

    const again = f.ledger.registerStore(f.identity);

    assert.equal(again.control_status, "lost");
    assert.deepStrictEqual(readRawState(f.dbPath), before);
    await expectCode(() => f.create(), "CONTROL_LOST", "创建部署");
  });

  it("失权后以原 request_id 重试创建部署不得产生新记录", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();
    f.reportControlLost();
    const before = readRawState(f.dbPath);

    const retry = await captureError(() => f.repeat(dep));

    t.diagnostic(
      `失权后相同 request_id 重试：${
        retry === undefined
          ? `返回既有记录（status=${f.ledger.getDeployment(dep.deployment_id).status}），未返回 CONTROL_LOST`
          : `StoreDeploymentError(${retry.code})`
      }`,
    );
    assert.deepStrictEqual(readRawState(f.dbPath), before, "幂等重试不得产生新记录");
    assert.equal(f.ledger.getDeployment(dep.deployment_id).status, "held");
    assert.equal(f.current(), null);
  });
});
