import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  DEFAULT_TTL_SECONDS,
  DEPLOYMENT_ID_PATTERN,
  INSTANCE_KEY,
  createFixture,
  createHarness,
  digest,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

const registeredStore = (f) => ({
  store_id: f.identity.storeId,
  account_scope: f.identity.accountScope,
  merchant_id: f.identity.merchantId,
  opening_digest: f.identity.openingDigest,
  app_id: f.identity.appId,
  origin: f.identity.origin,
  status: "active",
  control_status: "verified",
  current_deployment_id: null,
  created_at: BASE_TIME,
  control_lost_at: null,
});

describe("场景 1：正常流程与幂等", () => {
  it("注册一家店：返回完整登记记录，当前部署为空", async (t) => {
    const f = createFixture(createHarness(t), { register: false });

    const registered = f.ledger.registerStore(f.identity);

    assert.deepStrictEqual(registered, registeredStore(f));
    assert.deepStrictEqual(f.ledger.getStore(f.identity.storeId), registered);
    assert.equal(f.current(), null);
    assert.deepStrictEqual(readRawState(f.dbPath).stores, [registeredStore(f)]);
  });

  it("创建部署：deployment_id 由 Kiwi 生成且唯一，generation=1，expires_at 受 TTL 约束", async (t) => {
    const h = createHarness(t);
    for (const [label, ttl, expectedTtl] of [
      ["默认 TTL", undefined, DEFAULT_TTL_SECONDS],
      ["自定义 TTL", 120, 120],
    ]) {
      const f = createFixture(h, { ledger: ttl === undefined ? {} : { deploymentTtlSeconds: ttl } });

      const first = f.create({
        deploymentId: "dep_caller_supplied",
        generation: 99,
        status: "active",
        expires_at: 1,
      });
      const second = f.create();

      assert.match(first.deployment_id, DEPLOYMENT_ID_PATTERN, `${label}：deployment_id 格式`);
      assert.notEqual(first.deployment_id, "dep_caller_supplied", `${label}：不得采用调用方提供的 id`);
      assert.notEqual(first.deployment_id, second.deployment_id, `${label}：两次部署的 id 必须不同`);
      assert.equal(first.generation, 1, `${label}：首个部署 generation`);
      assert.equal(second.generation, 2, `${label}：第二个部署 generation`);
      assert.equal(first.status, "pending", `${label}：初始状态`);
      assert.equal(first.created_at, BASE_TIME);
      assert.equal(first.expires_at, BASE_TIME + expectedTtl, `${label}：expires_at = created_at + TTL`);
      assert.equal(first.rollback_of, null);
      assert.equal(first.request_id, "request_1");
      assert.equal(first.opening_digest, f.identity.openingDigest);
      assert.equal(first.app_id, f.identity.appId);
      assert.equal(first.origin, f.identity.origin);
      assert.equal(first.artifact_digest, digest("artifact:1"));
      assert.equal(first.instance_key_thumbprint, INSTANCE_KEY);
      for (const column of ["published_at", "failed_at", "activated_at", "claimed_at", "last_verified_at"]) {
        assert.equal(first[column], null, `${label}：${column} 初始应为空`);
      }
      assert.equal(readRawState(f.dbPath).deployments.length, 2);
    }
  });

  it("记录发布成功后为 published，重复发布幂等，且不自动成为当前部署", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();
    f.clock.advance(10);

    const published = f.publish(dep);

    assert.equal(published.status, "published");
    assert.equal(published.published_at, BASE_TIME + 10);
    assert.deepStrictEqual(f.publish(published), published);
    assert.deepStrictEqual(f.ledger.getDeployment(dep.deployment_id), published);
    assert.equal(f.current(), null);
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, null);
  });

  it("提交独立运行证明后激活为 active 并成为当前部署", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());
    f.clock.advance(5);

    const active = f.activate(dep);

    assert.equal(active.status, "active");
    // create 与 publish 均发生在 BASE_TIME，advance(5) 后激活。
    assert.equal(active.activated_at, BASE_TIME + 5);
    assert.equal(active.last_verified_at, BASE_TIME + 5);
    assert.equal(active.claimed_at, null);
    assert.deepStrictEqual(f.ledger.getDeployment(dep.deployment_id), active);
    assert.deepStrictEqual(f.current(), active);
    assert.equal(f.ledger.getStore(f.identity.storeId).current_deployment_id, dep.deployment_id);
  });

  it("实例用匹配的公钥指纹领取：claimed_at 只写一次", async (t) => {
    const f = createFixture(createHarness(t));
    const active = f.activate(f.publish(f.create()));

    const claimed = f.claim(active);
    f.clock.advance(60);
    const again = f.claim(claimed);

    assert.equal(claimed.status, "active");
    assert.equal(claimed.claimed_at, BASE_TIME);
    assert.deepStrictEqual(again, claimed, "再次领取不得改写 claimed_at");
    assert.equal(readRawState(f.dbPath).deployments[0].claimed_at, BASE_TIME);
  });

  it("幂等：相同 request_id 相同内容重试返回同一部署记录，不新增 generation", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();
    const active = f.activate(f.publish(dep));
    const before = readRawState(f.dbPath);
    f.clock.advance(30);

    const retry = f.repeat(dep);

    assert.deepStrictEqual(retry, active);
    assert.equal(retry.deployment_id, dep.deployment_id);
    assert.equal(retry.generation, 1);
    assert.deepStrictEqual(readRawState(f.dbPath), before, "幂等重试不得改写任何持久化状态");
    assert.deepStrictEqual(f.current(), active);
  });

  it("冲突：相同 request_id 不同内容必须拒绝（DEPLOYMENT_REQUEST_CONFLICT），状态不变", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.create();
    const before = readRawState(f.dbPath);

    for (const [field, value] of [
      ["artifactDigest", digest("artifact:other")],
      ["instanceKeyThumbprint", digest("instance-key:other")],
      ["openingDigest", digest("opening:other")],
      ["appId", "app_other"],
      ["origin", "https://other.example.com"],
      ["rollbackOf", "dep_other"],
    ]) {
      await expectCode(() => f.repeat(dep, { [field]: value }), "DEPLOYMENT_REQUEST_CONFLICT", field);
    }

    assert.deepStrictEqual(readRawState(f.dbPath), before);
  });
});
