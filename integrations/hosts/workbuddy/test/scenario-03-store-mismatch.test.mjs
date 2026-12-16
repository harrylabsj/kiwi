import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  createFixture,
  createHarness,
  digest,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

describe("场景 3：错店", () => {
  it("同一账号更换 store_id / merchant_id / app_id / origin / opening_digest 注册被拒（STORE_CONFLICT）", async (t) => {
    const f = createFixture(createHarness(t));
    const before = readRawState(f.dbPath);

    for (const [label, override] of [
      ["store_id", { storeId: "store_other" }],
      ["merchant_id", { merchantId: "merchant_other" }],
      ["app_id", { appId: "app_other" }],
      ["origin", { origin: "https://other.example.com" }],
      ["opening_digest", { openingDigest: digest("opening:other") }],
    ]) {
      await expectCode(
        () => f.ledger.registerStore({ ...f.identity, ...override }),
        "STORE_CONFLICT",
        label,
      );
    }
    // Another account may not take over this store's identity either.
    const intruder = { accountScope: digest("account:intruder") };
    await expectCode(
      () => f.ledger.registerStore({ ...f.identity, ...intruder }),
      "STORE_CONFLICT",
      "其它账号 + 同一 store_id",
    );
    await expectCode(
      () =>
        f.ledger.registerStore({
          ...f.identity,
          ...intruder,
          storeId: "store_intruder",
        }),
      "STORE_CONFLICT",
      "其它账号 + 同一 merchant_id/app_id/origin",
    );

    assert.deepStrictEqual(readRawState(f.dbPath), before, "被拒的注册不得留下任何记录");
    assert.equal(readRawState(f.dbPath).stores.length, 1);
  });

  it("创建部署时 app_id / origin / opening_digest 与已登记店不符返回 STORE_MISMATCH", async (t) => {
    const f = createFixture(createHarness(t));

    for (const [label, override] of [
      ["app_id", { appId: "app_other" }],
      ["origin", { origin: "https://other.example.com" }],
      ["opening_digest", { openingDigest: digest("opening:other") }],
    ]) {
      await expectCode(() => f.create(override), "STORE_MISMATCH", label);
    }

    assert.deepStrictEqual(readRawState(f.dbPath).deployments, []);
    assert.equal(f.current(), null);
  });

  it("用甲店的 opening_digest / app_id / origin 给乙店创建部署返回 STORE_MISMATCH", async (t) => {
    const f = createFixture(createHarness(t));
    const other = {
      accountScope: digest("account:other"),
      merchantId: "merchant_other",
      storeId: "store_other",
      openingDigest: digest("opening:other"),
      appId: "app_other",
      origin: "https://other.example.com",
    };
    f.ledger.registerStore(other);

    await expectCode(
      () => f.create({ storeId: other.storeId, openingDigest: other.openingDigest }),
      "STORE_MISMATCH",
      "乙店 + 甲店的 app_id / origin",
    );
    await expectCode(
      () => f.create({ storeId: other.storeId }),
      "STORE_MISMATCH",
      "乙店 + 甲店的 opening_digest / app_id / origin",
    );
    await expectCode(() => f.create({ storeId: "store_unknown" }), "STORE_NOT_REGISTERED", "未登记的店");

    assert.deepStrictEqual(readRawState(f.dbPath).deployments, []);
  });

  it("使用错误实例公钥指纹领取返回 INSTANCE_KEY_MISMATCH，claimed_at 不被改写", async (t) => {
    const f = createFixture(createHarness(t));
    const wrongKey = digest("instance-key:wrong");

    // published（尚未激活）
    const published = f.publish(f.create());
    await expectCode(() => f.claim(published, wrongKey), "INSTANCE_KEY_MISMATCH", "published 记录");
    assert.deepStrictEqual(f.ledger.getDeployment(published.deployment_id), published);

    // active（已领取过一次）
    const active = f.activate(published);
    const claimed = f.claim(active);
    f.clock.advance(10);
    await expectCode(() => f.claim(claimed, wrongKey), "INSTANCE_KEY_MISMATCH", "active 记录");
    assert.deepStrictEqual(f.ledger.getDeployment(claimed.deployment_id), claimed);
    assert.deepStrictEqual(f.current(), claimed);
  });

  it("对错误的账号 / 应用 / 地址报告失权返回 STORE_MISMATCH，店铺不受影响", async (t) => {
    const f = createFixture(createHarness(t));
    const active = f.activate(f.publish(f.create()));
    const before = readRawState(f.dbPath);

    for (const [label, override] of [
      ["accountScope", { accountScope: digest("account:other") }],
      ["appId", { appId: "app_other" }],
      ["origin", { origin: "https://other.example.com" }],
    ]) {
      await expectCode(() => f.reportControlLost(override), "STORE_MISMATCH", label);
    }
    await expectCode(() => f.reportControlLost({ storeId: "store_unknown" }), "STORE_NOT_REGISTERED", "未登记的店");

    assert.deepStrictEqual(readRawState(f.dbPath), before);
    assert.equal(f.ledger.getStore(f.identity.storeId).control_status, "verified");
    assert.deepStrictEqual(f.current(), active);
  });
});
