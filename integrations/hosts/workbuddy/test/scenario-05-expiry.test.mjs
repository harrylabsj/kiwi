import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  DEFAULT_TTL_SECONDS,
  createFixture,
  createHarness,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

describe("场景 5：过期", () => {
  it("过期的 pending 记录：发布返回 DEPLOYMENT_EXPIRED 并被标记为 expired", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();
    f.clock.set(dep.expires_at);

    await expectCode(() => f.publish(dep), "DEPLOYMENT_EXPIRED");

    const after = f.ledger.getDeployment(dep.deployment_id);
    assert.equal(after.status, "expired", "过期记录必须被标记为 expired");
    assert.equal(after.published_at, null);
    assert.equal(f.current(), null);
    assert.equal(f.ledger.getStore(f.identity.storeId).status, "active");
    assert.equal(readRawState(f.dbPath).deployments[0].status, "expired");
  });

  it("过期的 published 记录：激活返回 DEPLOYMENT_EXPIRED、被标记为 expired，不得成为当前部署", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());
    f.clock.advance(DEFAULT_TTL_SECONDS);

    await expectCode(() => f.activate(dep), "DEPLOYMENT_EXPIRED");

    const after = f.ledger.getDeployment(dep.deployment_id);
    assert.equal(after.status, "expired", "过期记录必须被标记为 expired");
    assert.equal(after.activated_at, null);
    assert.equal(f.current(), null);
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, null);
    assert.equal(readRawState(f.dbPath).deployments[0].status, "expired");
  });

  it("过期的 published 记录：领取返回 DEPLOYMENT_EXPIRED、被标记为 expired", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());
    f.clock.advance(DEFAULT_TTL_SECONDS);

    await expectCode(() => f.claim(dep), "DEPLOYMENT_EXPIRED");

    const after = f.ledger.getDeployment(dep.deployment_id);
    assert.equal(after.status, "expired", "过期记录必须被标记为 expired");
    assert.equal(after.claimed_at, null);
    assert.equal(readRawState(f.dbPath).deployments[0].status, "expired");
  });

  it("过期之后的新请求创建新记录并获得更大的 generation，且旧记录仍保持 expired", async (t) => {
    const f = createFixture(createHarness(t));
    const expired = f.create();
    f.clock.advance(DEFAULT_TTL_SECONDS + 1);
    await expectCode(() => f.publish(expired), "DEPLOYMENT_EXPIRED");

    const fresh = f.create();

    assert.notEqual(fresh.deployment_id, expired.deployment_id);
    assert.ok(fresh.generation > expired.generation, "新记录的 generation 必须更大");
    assert.equal(fresh.status, "pending");
    assert.equal(fresh.created_at, BASE_TIME + DEFAULT_TTL_SECONDS + 1);
    assert.equal(fresh.expires_at, fresh.created_at + DEFAULT_TTL_SECONDS);
    assert.equal(
      f.ledger.getDeployment(expired.deployment_id).status,
      "expired",
      "过期记录不得被改标为其它状态",
    );
    const active = f.activate(f.publish(fresh));
    assert.deepStrictEqual(f.current(), active);
  });

  it("过期后以相同 request_id 重试：返回同一记录（已标记 expired），不创建新代次", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();
    f.clock.advance(DEFAULT_TTL_SECONDS + 1);

    const retry = f.repeat(dep);

    assert.equal(retry.deployment_id, dep.deployment_id);
    assert.equal(retry.generation, 1);
    assert.equal(retry.status, "expired");
    assert.equal(readRawState(f.dbPath).deployments.length, 1);
  });

  it("边界：expires_at 前一秒仍可发布，到达 expires_at 即过期", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();

    f.clock.set(dep.expires_at - 1);
    const published = f.publish(dep);
    assert.equal(published.status, "published");

    f.clock.set(dep.expires_at);
    await expectCode(() => f.activate(dep), "DEPLOYMENT_EXPIRED");
  });

  it("已激活的当前部署不受部署 TTL 影响", async (t) => {
    const f = createFixture(createHarness(t));
    const active = f.activate(f.publish(f.create()));
    f.clock.advance(100_000);

    const claimed = f.claim(active);
    const verified = f.reverify(active);

    assert.equal(claimed.claimed_at, BASE_TIME + 100_000);
    assert.equal(verified.status, "active");
    assert.equal(verified.last_verified_at, BASE_TIME + 100_000);
    assert.deepStrictEqual(f.current(), verified);
  });
});
