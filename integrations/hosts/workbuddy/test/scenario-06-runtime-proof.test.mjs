import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import {
  BASE_TIME,
  DEFAULT_PROOF_MAX_AGE_SECONDS,
  createFixture,
  createHarness,
  expectCode,
  expectRejection,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

const PROOF_FIELDS = [
  "app_id",
  "deployment_id",
  "observed_at",
  "origin",
  "purpose",
  "running_digest",
  "verifier",
];

/** A fresh fixture whose single deployment is published and not yet activated. */
function published(t, options = {}) {
  const f = createFixture(createHarness(t), options);
  return { f, dep: f.publish(f.create()), before: readRawState(f.dbPath) };
}

/** Rejected proofs must leave the deployment published and the store untouched. */
function assertStillUnactivated({ f, dep, before }) {
  assert.deepStrictEqual(f.ledger.getDeployment(dep.deployment_id), dep);
  assert.equal(f.ledger.getStore(f.identity.storeId).status, "active");
  assert.equal(f.current(), null, "被拒绝的证明不得激活部署或使其成为当前部署");
  assert.deepStrictEqual(readRawState(f.dbPath), before, "被拒绝的证明不得改写任何持久化状态");
}

describe("场景 6：无运行证明", () => {
  it("缺少运行证明、null、空对象、空数组必须拒绝（RUNTIME_PROOF_REQUIRED）", async (t) => {
    const ctx = published(t);

    for (const [label, proof] of [
      ["未提供", undefined],
      ["null", null],
      ["空对象", {}],
      ["空数组", []],
      ["空字符串", ""],
      ["数字", 0],
    ]) {
      await expectCode(() => ctx.f.activateWith(ctx.dep, proof), "RUNTIME_PROOF_REQUIRED", label);
      assertStillUnactivated(ctx);
    }
  });

  it("字段不完整、多出字段或字段非法必须拒绝（RUNTIME_PROOF_INVALID）", async (t) => {
    const ctx = published(t);
    const { f, dep } = ctx;
    const without = (field) => {
      const proof = f.proof(dep);
      delete proof[field];
      return proof;
    };
    const cases = [
      ...PROOF_FIELDS.map((field) => [`缺少 ${field}`, without(field)]),
      ["多出字段", f.proof(dep, { extra: "x" })],
      ["purpose 不符", f.proof(dep, { purpose: "kiwi.other.v1" })],
      ["running_digest 非摘要", f.proof(dep, { running_digest: "sha256:ABC" })],
      ["verifier 非法 ID", f.proof(dep, { verifier: "bad verifier!" })],
      ["observed_at 非正整数", f.proof(dep, { observed_at: 0 })],
      ["observed_at 为小数", f.proof(dep, { observed_at: dep.created_at + 0.5 })],
      ["origin 非规范", f.proof(dep, { origin: `${dep.origin}/` })],
      ["app_id 非法", f.proof(dep, { app_id: "" })],
    ];

    for (const [label, proof] of cases) {
      await expectCode(() => f.activateWith(dep, proof), "RUNTIME_PROOF_INVALID", label);
      assertStillUnactivated(ctx);
    }
  });

  it("观察时间过旧或位于未来必须拒绝（RUNTIME_PROOF_STALE）", async (t) => {
    const ctx = published(t);

    for (const [label, offset] of [
      ["过旧（max age + 1 秒）", -(DEFAULT_PROOF_MAX_AGE_SECONDS + 1)],
      ["过旧（1 小时前）", -3600],
      ["未来（+1 秒）", 1],
      ["未来（1 小时后）", 3600],
    ]) {
      await expectCode(
        () => ctx.f.activate(ctx.dep, { observed_at: ctx.f.clock.value + offset }),
        "RUNTIME_PROOF_STALE",
        label,
      );
      assertStillUnactivated(ctx);
    }
  });

  it("边界：观察时间恰为 max age 之前仍视为新鲜", async (t) => {
    const maxAge = 30;
    const { f, dep } = published(t, { ledger: { runtimeProofMaxAgeSeconds: maxAge } });
    f.clock.advance(maxAge);

    const active = f.activate(dep, { observed_at: dep.created_at });

    assert.equal(active.status, "active");
    assert.equal(active.last_verified_at, BASE_TIME + maxAge);
  });

  it("deployment / app / origin 与记录不一致的证明必须拒绝，不得激活", async (t) => {
    const ctx = published(t);

    for (const [label, override] of [
      ["deployment_id 指向其它部署", { deployment_id: "dep_other" }],
      ["app_id 不符", { app_id: "app_other" }],
      ["origin 不符", { origin: "https://other.example.com" }],
    ]) {
      const error = await expectRejection(() => ctx.f.activate(ctx.dep, override), { label });
      assert.notEqual(error.code, "RUNTIME_VERSION_DRIFT", `${label} → 不得被误判为版本漂移`);
      assertStillUnactivated(ctx);
    }

    // 只有 deployment / app / origin 一致的证明才能激活。
    const active = ctx.f.activate(ctx.dep);
    assert.equal(active.status, "active");
    assert.deepStrictEqual(ctx.f.current(), active);
  });
});
