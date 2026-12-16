import { strict as assert } from "node:assert";
import { join } from "node:path";
import { describe, it } from "node:test";
import { flattenServiceOutcomes, runServiceWorkers } from "./helpers/service-workers.mjs";
import {
  BASE_TIME,
  INSTANCE_KEY,
  createHarness,
  digest,
  readRawState,
} from "./helpers/service-test-kit.mjs";

const WORKERS = 6;
const SHARED_IDENTITY = {
  accountScope: digest("account:shared"),
  merchantId: "merchant_shared",
  storeId: "store_shared",
  openingDigest: digest("opening:shared"),
  appId: "app_shared",
  origin: "https://shared.example.com",
};
const SEEDS = { issuer: "issuer", control: "control", runtime: "runtime" };
const step = (method, ...args) => ({ method, args });
const createRequest = (requestId, artifactLabel = requestId) => ({
  actorAccountScope: SHARED_IDENTITY.accountScope,
  storeId: SHARED_IDENTITY.storeId,
  requestId,
  openingDigest: SHARED_IDENTITY.openingDigest,
  appId: SHARED_IDENTITY.appId,
  origin: SHARED_IDENTITY.origin,
  artifactDigest: digest(`artifact:${artifactLabel}`),
  instanceKeyThumbprint: INSTANCE_KEY,
});
const jobs = (now, plan) => ({ now, seeds: SEEDS, plan });

/** Creates the database up front so workers only contend on the operation under test. */
function preparedDatabase(h) {
  const dbPath = join(h.tempDir(), "ledger.sqlite");
  const ledger = h.open(dbPath, { now: () => BASE_TIME });
  ledger.registerStore(SHARED_IDENTITY);
  h.release(ledger);
  return dbPath;
}

describe("场景 S11：服务层并发（真实多连接子进程）", () => {
  it("同一 request_id 并发创建：全部返回同一部署记录与同一已签名记录，仅一行落库", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h);
    const attempts = 2;

    const outputs = await runServiceWorkers(
      dbPath,
      Array.from({ length: WORKERS }, (_, index) => ({
        ...jobs(BASE_TIME + index, [...Array(attempts)].map(() => step("createDeployment", createRequest("request_same")))),
      })),
    );

    const results = flattenServiceOutcomes(outputs);
    assert.equal(results.length, WORKERS * attempts);
    const [first] = results;
    assert.equal(first.record.deployment.generation, 1, "首个部署 generation=1");
    for (const { worker, step: index, record } of results) {
      assert.deepStrictEqual(
        record,
        first.record,
        `worker ${worker} step ${index} 的部署记录与已签名记录必须完全一致`,
      );
    }
    // 已签名记录逐字节一致意味着 Ed25519 确定性签名覆盖了同一 canonical 文档。
    assert.equal(first.record.signedRecord.record.deployment_id, first.record.deployment.deployment_id);
    assert.equal(first.record.signedRecord.record.issued_at, first.record.deployment.created_at);

    const state = readRawState(dbPath);
    assert.equal(state.deployments.length, 1, "数据库只有一条部署记录，没有重复或半写入");
    assert.equal(state.deployments[0].status, "pending");
    assert.equal(state.deployments[0].generation, 1);
    assert.equal(state.integrity, "ok");
    assert.equal(state.foreignKeyViolations, 0);
    const reopened = h.open(dbPath, { now: () => BASE_TIME });
    assert.deepStrictEqual(reopened.getDeployment(state.deployments[0].deployment_id), state.deployments[0]);
  });

  it("不同 request_id 并发创建：generation 唯一连续、deployment_id 唯一，无锁错误与半写入", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h);

    const outputs = await runServiceWorkers(
      dbPath,
      Array.from({ length: WORKERS }, (_, index) =>
        jobs(BASE_TIME + index, [step("createDeployment", createRequest(`request_${index}`, index))]),
      ),
    );

    const results = flattenServiceOutcomes(outputs);
    assert.equal(results.length, WORKERS);
    // generation 恰好是 1..WORKERS 的一个排列。
    assert.deepEqual(
      results.map(({ record }) => record.deployment.generation).sort((a, b) => a - b),
      Array.from({ length: WORKERS }, (_, index) => index + 1),
    );
    assert.equal(new Set(results.map(({ record }) => record.deployment.deployment_id)).size, WORKERS, "deployment_id 全部唯一");
    assert.equal(
      new Set(results.map(({ record }) => record.signedRecord.signature)).size,
      WORKERS,
      "已签名记录互不相同",
    );
    // 最新代次之外的全部被取代：恰好一行 pending。
    const state = readRawState(dbPath);
    assert.equal(state.deployments.length, WORKERS);
    assert.equal(state.deployments.filter((row) => row.status === "pending").length, 1, "只有最后创建的一行保持 pending");
    assert.equal(state.deployments.filter((row) => row.status === "superseded").length, WORKERS - 1);
    assert.equal(state.stores[0].current_deployment_id, null);
    for (const row of state.deployments) {
      assert.equal(row.expires_at, row.created_at + 300, "TTL 一致");
    }
    assert.equal(state.integrity, "ok");
    assert.equal(state.foreignKeyViolations, 0);
  });
});
