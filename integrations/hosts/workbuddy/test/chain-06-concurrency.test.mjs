import { strict as assert } from "node:assert";
import { join } from "node:path";
import { describe, it } from "node:test";
import { flattenServiceOutcomes, runServiceWorkers } from "./helpers/service-workers.mjs";
import {
  AUDIENCE,
  BASE_TIME,
  CHAIN_ROLE_SEEDS,
  INSTANCE_KEY,
  createHarness,
  digest,
  readRawState,
} from "./helpers/chain-test-kit.mjs";

const WORKERS = 6;
const CHAIN_WORKER = new URL("./helpers/chain-worker.mjs", import.meta.url);
const SHARED_IDENTITY = {
  accountScope: digest("chain-account:shared"),
  merchantId: "merchant_chain_shared",
  storeId: "store_chain_shared",
  openingDigest: digest("chain-opening:shared"),
  appId: "app_chain_shared",
  origin: "https://chain-shared.runtime.example.com",
};
const step = (method, ...args) => ({ method, args });
const createRequest = (requestId, artifactLabel = requestId) => ({
  actorAccountScope: SHARED_IDENTITY.accountScope,
  storeId: SHARED_IDENTITY.storeId,
  requestId,
  openingDigest: SHARED_IDENTITY.openingDigest,
  appId: SHARED_IDENTITY.appId,
  origin: SHARED_IDENTITY.origin,
  artifactDigest: digest(`chain-artifact:${artifactLabel}`),
  instanceKeyThumbprint: INSTANCE_KEY,
});
const jobs = (now, plan) => ({ now, seeds: CHAIN_ROLE_SEEDS, audience: AUDIENCE, plan });

/** 先由父进程建库并注册店铺，worker 只在受测操作上竞争。 */
function preparedDatabase(h) {
  const dbPath = join(h.tempDir(), "ledger.sqlite");
  const ledger = h.open(dbPath, { now: () => BASE_TIME });
  ledger.registerStore(SHARED_IDENTITY);
  h.release(ledger);
  return dbPath;
}

describe("链路 C6：六角色链路并发（真实多连接子进程）", () => {
  it("同一 requestId 并发创建：全部返回同一部署记录与同一已签名记录，仅一行落库", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h);
    const attempts = 2;

    const outputs = await runServiceWorkers(
      dbPath,
      Array.from({ length: WORKERS }, (_, index) =>
        jobs(BASE_TIME + index, [...Array(attempts)].map(() => step("createDeployment", createRequest("request_same")))),
      ),
      { workerPath: CHAIN_WORKER },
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
    // Ed25519 确定性签名：同一 canonical 文档在六个独立进程里签出同一字节。
    assert.equal(first.record.signedRecord.signature.length, 128);
    assert.equal(first.record.signedRecord.record.issued_at, first.record.deployment.created_at);

    const state = readRawState(dbPath);
    assert.equal(state.deployments.length, 1, "数据库只有一条部署记录，没有重复或半写入");
    assert.equal(state.deployments[0].status, "pending");
    assert.equal(state.deployments[0].generation, 1);
    assert.equal(state.integrity, "ok");
    assert.equal(state.foreignKeyViolations, 0);
  });

  it("不同 requestId 并发创建：generation 唯一连续、deployment_id 唯一，无锁错误与半写入", async (t) => {
    const h = createHarness(t);
    const dbPath = preparedDatabase(h);

    const outputs = await runServiceWorkers(
      dbPath,
      Array.from({ length: WORKERS }, (_, index) =>
        jobs(BASE_TIME + index, [step("createDeployment", createRequest(`request_${index}`, index))]),
      ),
      { workerPath: CHAIN_WORKER },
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
    const state = readRawState(dbPath);
    assert.equal(state.deployments.length, WORKERS);
    assert.equal(state.deployments.filter((row) => row.status === "pending").length, 1, "只有最后创建的一行保持 pending");
    assert.equal(state.deployments.filter((row) => row.status === "superseded").length, WORKERS - 1);
    assert.equal(state.stores[0].current_deployment_id, null);
    assert.equal(state.integrity, "ok");
    assert.equal(state.foreignKeyViolations, 0);
  });
});
