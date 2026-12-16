import { strict as assert } from "node:assert";
import { join } from "node:path";
import { describe, it } from "node:test";
import { flattenOutcomes, runWorkers } from "./helpers/ledger-workers.mjs";
import {
  BASE_TIME,
  DEFAULT_TTL_SECONDS,
  createHarness,
  digest,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

const WORKERS = 6;

const registration = (label, overrides = {}) => ({
  accountScope: digest(`account:${label}`),
  merchantId: `merchant_${label}`,
  storeId: `store_${label}`,
  openingDigest: digest(`opening:${label}`),
  appId: `app_${label}`,
  origin: `https://${label}.example.com`,
  ...overrides,
});
/** The persisted store row (snake_case) that registering `input` must produce. */
const registered = (input, createdAt = BASE_TIME) => ({
  store_id: input.storeId,
  account_scope: input.accountScope,
  merchant_id: input.merchantId,
  opening_digest: input.openingDigest,
  app_id: input.appId,
  origin: input.origin,
  status: "active",
  control_status: "verified",
  current_deployment_id: null,
  created_at: createdAt,
  control_lost_at: null,
});
const deploymentRequest = (requestId, artifactLabel = requestId) => ({
  storeId: "store_shared",
  requestId,
  openingDigest: digest("opening:shared"),
  appId: "app_shared",
  origin: "https://shared.example.com",
  artifactDigest: digest(`artifact:${artifactLabel}`),
  instanceKeyThumbprint: digest("instance-key:shared"),
});
const step = (method, ...args) => ({ method, args });
const jobs = (...steps) => ({ now: BASE_TIME, plan: steps });
const times = (count, oneStep) => Array.from({ length: count }, () => oneStep);
const onePerWorker = (buildStep) =>
  Array.from({ length: WORKERS }, (_, index) => jobs(buildStep(index)));

/** Creates the database up front so workers only contend on the operation under test. */
function preparedDatabase(h, store = null) {
  const dbPath = join(h.tempDir(), "ledger.sqlite");
  const ledger = h.open(dbPath, { now: () => BASE_TIME });
  if (store) ledger.registerStore(store);
  h.release(ledger);
  return dbPath;
}

/** Exactly one winner, every other attempt rejected, exactly one persisted row. */
function assertSingleWinner(dbPath, results) {
  assert.equal(results.length, WORKERS);
  const winners = results.filter((result) => result.ok);
  const losers = results.filter((result) => !result.ok);
  assert.equal(winners.length, 1, "恰好一次尝试成功");
  assert.deepStrictEqual(
    losers.map((result) => result.code),
    Array(WORKERS - 1).fill("STORE_CONFLICT"),
  );
  const state = readRawState(dbPath);
  assert.equal(state.stores.length, 1, "数据库最终只有一条登记，没有重复或半写入");
  assert.deepStrictEqual(state.stores, [winners[0].record], "落库的正是成功那次写入的完整记录");
  assert.equal(state.integrity, "ok");
  assert.equal(state.foreignKeyViolations, 0);
  return state;
}

describe("场景 2：同账号并发", () => {
  it("同一账号并发注册同一家店：全部幂等返回同一记录，数据库只有一条登记", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h);
    const shared = registration("shared");
    const attempts = 4;

    const outputs = await runWorkers(
      dbPath,
      times(WORKERS, jobs(...times(attempts, step("registerStore", shared)))),
    );

    const results = flattenOutcomes(outputs);
    assert.equal(results.length, WORKERS * attempts);
    const expected = registered(shared);
    for (const { worker, step: index, record } of results) {
      assert.deepStrictEqual(record, expected, `worker ${worker} step ${index} 返回的登记记录不一致`);
    }
    const state = readRawState(dbPath);
    assert.deepStrictEqual(state.stores, [expected]);
    assert.equal(state.integrity, "ok");
    assert.equal(state.foreignKeyViolations, 0);
    const reopened = h.open(dbPath, { now: () => BASE_TIME });
    assert.deepStrictEqual(reopened.getStore(shared.storeId), expected);
  });

  it("同一账号并发注册不同店铺：只有一个成功，其余 STORE_CONFLICT，只保留一条登记", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h);
    const contended = digest("account:contended");

    const outputs = await runWorkers(
      dbPath,
      onePerWorker((index) => step("registerStore", registration(index, { accountScope: contended }))),
    );

    const state = assertSingleWinner(dbPath, flattenOutcomes(outputs, ["STORE_CONFLICT"]));
    assert.equal(state.stores[0].account_scope, contended);
  });

  it("不同账号抢占同一 app_id / origin：只有一个成功，其余 STORE_CONFLICT", async (t) => {
    const h = createHarness(t);
    const held = { appId: "app_held", origin: "https://held.example.com" };
    for (const [label, overrides, column, key] of [
      ["app_id 与 origin 均相同", held, "app_id", "appId"],
      ["仅 app_id 相同", { appId: held.appId }, "app_id", "appId"],
      ["仅 origin 相同", { origin: held.origin }, "origin", "origin"],
    ]) {
      await t.test(label, async () => {
        const dbPath = preparedDatabase(h);

        const outputs = await runWorkers(
          dbPath,
          onePerWorker((index) => step("registerStore", registration(index, overrides))),
        );

        const state = assertSingleWinner(dbPath, flattenOutcomes(outputs, ["STORE_CONFLICT"]));
        assert.equal(state.stores[0][column], overrides[key]);
        assert.equal(state.deployments.length, 0);
      });
    }
  });

  it("跨连接连续注册：同一账号的不同店铺、不同账号的同一 app_id / origin 均冲突", async (t) => {
    const h = createHarness(t);
    const dbPath = join(h.tempDir(), "ledger.sqlite");
    const first = h.open(dbPath, { now: () => BASE_TIME });
    const second = h.open(dbPath, { now: () => BASE_TIME });
    const original = registration("original");
    first.registerStore(original);

    await expectCode(
      () => second.registerStore(registration("clone", { accountScope: original.accountScope })),
      "STORE_CONFLICT",
      "同一账号、不同店铺",
    );
    await expectCode(
      () => second.registerStore(registration("clone", { appId: original.appId })),
      "STORE_CONFLICT",
      "不同账号、同一 app_id",
    );
    await expectCode(
      () => second.registerStore(registration("clone", { origin: original.origin })),
      "STORE_CONFLICT",
      "不同账号、同一 origin",
    );

    assert.deepStrictEqual(readRawState(dbPath).stores, [registered(original)]);
    assert.deepStrictEqual(second.registerStore(original), first.getStore(original.storeId));
  });

  it("并发以相同 request_id 和内容创建部署：返回同一记录，不新增 generation", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h, registration("shared"));

    const outputs = await runWorkers(
      dbPath,
      times(WORKERS, jobs(...times(3, step("createDeployment", deploymentRequest("request_same"))))),
    );

    const results = flattenOutcomes(outputs);
    assert.equal(results.length, WORKERS * 3);
    for (const { worker, step: index, record } of results) {
      assert.deepStrictEqual(record, results[0].record, `worker ${worker} step ${index}`);
    }
    assert.equal(results[0].record.generation, 1);
    assert.deepStrictEqual(readRawState(dbPath).deployments, [results[0].record]);
  });

  it("并发以不同 request_id 创建部署：generation 唯一连续，无重复或半写入", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h, registration("shared"));

    const outputs = await runWorkers(
      dbPath,
      Array.from({ length: WORKERS }, (_, index) => ({
        now: BASE_TIME + index,
        plan: [step("createDeployment", deploymentRequest(`request_${index}`, index))],
      })),
    );

    const results = flattenOutcomes(outputs);
    assert.deepEqual(
      results.map(({ record }) => record.generation).sort((a, b) => a - b),
      Array.from({ length: WORKERS }, (_, index) => index + 1),
    );
    assert.equal(new Set(results.map(({ record }) => record.deployment_id)).size, WORKERS);
    const state = readRawState(dbPath);
    assert.equal(state.deployments.length, WORKERS);
    assert.equal(state.deployments.filter((row) => row.status === "pending").length, 1);
    assert.equal(state.deployments.filter((row) => row.status === "superseded").length, WORKERS - 1);
    assert.equal(state.stores[0].current_deployment_id, null);
    for (const row of state.deployments) {
      assert.equal(row.expires_at, row.created_at + DEFAULT_TTL_SECONDS);
    }
    assert.equal(state.integrity, "ok");
  });

  it("并发领取同一部署：claimed_at 只写一次", async (t) => {
    const h = createHarness(t);
    const dbPath = join(h.tempDir(), "ledger.sqlite");
    const ledger = h.open(dbPath, { now: () => BASE_TIME });
    ledger.registerStore(registration("shared"));
    const request = deploymentRequest("request_seed");
    const dep = ledger.createDeployment(request);
    ledger.recordPublishResult({ deploymentId: dep.deployment_id, succeeded: true });
    ledger.activateDeployment({
      deploymentId: dep.deployment_id,
      runtimeProof: {
        app_id: dep.app_id,
        deployment_id: dep.deployment_id,
        observed_at: BASE_TIME,
        origin: dep.origin,
        purpose: "kiwi.runtime-verification.v1",
        running_digest: dep.artifact_digest,
        verifier: "qa_verifier",
      },
    });
    h.release(ledger);
    const claimStep = step("claimDeployment", {
      deploymentId: dep.deployment_id,
      instanceKeyThumbprint: request.instanceKeyThumbprint,
    });

    // Distinct clocks per worker: without write-once semantics a later claim
    // would overwrite claimed_at with its own value.
    const outputs = await runWorkers(
      dbPath,
      Array.from({ length: WORKERS }, (_, index) => ({
        now: BASE_TIME + 1000 * (index + 1),
        clockStep: 1,
        plan: times(3, claimStep),
      })),
    );

    const results = flattenOutcomes(outputs);
    assert.equal(results.length, WORKERS * 3);
    const claimedAt = new Set(results.map(({ record }) => record.claimed_at));
    assert.equal(claimedAt.size, 1, "所有领取结果必须返回同一个 claimed_at");
    const [only] = claimedAt;
    assert.equal(readRawState(dbPath).deployments[0].claimed_at, only);
    assert.ok(
      results.some(({ worker, record }) => record.claimed_at === BASE_TIME + 1000 * (worker + 1)),
      "保留下来的 claimed_at 必须来自某一次率先完成的领取",
    );
  });
});
