import { strict as assert } from "node:assert";
import { chmodSync, existsSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { StoreDeploymentError } from "../kiwi-merchant-buddy/platform/store-deployment-ledger.mjs";
import {
  BASE_TIME,
  INSTANCE_KEY,
  captureError,
  createFixture,
  createHarness,
  digest,
  expectCode,
  readRawState,
} from "./helpers/ledger-test-kit.mjs";

const notOnRoot = process.geteuid?.() === 0 ? "需要非 root 用户才能验证文件权限" : false;
const describeError = (error) =>
  error instanceof StoreDeploymentError
    ? `StoreDeploymentError(${error.code})`
    : `${error.name}: ${error.message}`;

describe("场景 9：持久化与边界", () => {
  it("关闭并重新打开同一数据库后状态保持", async (t) => {
    const f = createFixture(createHarness(t));
    const gen1 = f.claim(f.activate(f.publish(f.create())));
    const gen2 = f.create(); // 第 2 代 pending，第 1 代 superseded
    const before = {
      store: f.ledger.getStore(f.identity.storeId),
      gen1: f.ledger.getDeployment(gen1.deployment_id),
      gen2: f.ledger.getDeployment(gen2.deployment_id),
      current: f.current(),
      raw: readRawState(f.dbPath),
    };

    f.reopen();

    assert.deepStrictEqual(f.ledger.getStore(f.identity.storeId), before.store);
    assert.deepStrictEqual(f.ledger.getDeployment(gen1.deployment_id), before.gen1);
    assert.deepStrictEqual(f.ledger.getDeployment(gen2.deployment_id), before.gen2);
    assert.deepStrictEqual(f.current(), before.current);
    assert.deepStrictEqual(readRawState(f.dbPath), before.raw);
    // The reopened ledger continues the same history.
    const gen3 = f.create();
    assert.equal(gen3.generation, 3);
  });

  it("注册店铺的非法输入失败关闭（INVALID_STORE_INPUT）", async (t) => {
    const f = createFixture(createHarness(t), { register: false });

    for (const [label, override] of [
      ["accountScope 非摘要", { accountScope: "account_plain" }],
      ["accountScope 大写摘要", { accountScope: f.identity.accountScope.toUpperCase() }],
      ["merchantId 为空", { merchantId: "" }],
      ["merchantId 含空格", { merchantId: "merchant 1" }],
      ["merchantId 超过 128 字符", { merchantId: "m".repeat(129) }],
      ["storeId 非字符串", { storeId: 42 }],
      ["openingDigest 非 sha256 摘要", { openingDigest: "md5:abc" }],
      ["openingDigest 缺失", { openingDigest: undefined }],
      ["origin 非 https", { origin: "http://default.example.com" }],
      ["origin 带路径", { origin: "https://default.example.com/app" }],
      ["origin 带尾斜杠", { origin: "https://default.example.com/" }],
      ["origin 含大写", { origin: "https://Default.Example.com" }],
      ["origin 带默认端口", { origin: "https://default.example.com:443" }],
      ["origin 带查询串", { origin: "https://default.example.com?x=1" }],
      ["参数缺失", undefined],
    ]) {
      await expectCode(
        () => (override === undefined ? f.ledger.registerStore() : f.ledger.registerStore({ ...f.identity, ...override })),
        "INVALID_STORE_INPUT",
        label,
      );
    }

    assert.deepStrictEqual(readRawState(f.dbPath).stores, [], "非法输入不得留下登记");
    // Boundary that stays valid.
    f.ledger.registerStore({ ...f.identity, merchantId: "m".repeat(128) });
    assert.equal(readRawState(f.dbPath).stores.length, 1);
  });

  it("创建部署的非法输入失败关闭（INVALID_DEPLOYMENT_INPUT）", async (t) => {
    const f = createFixture(createHarness(t));

    for (const [label, override] of [
      ["storeId 非法", { storeId: "bad store" }],
      ["requestId 为空", { requestId: "" }],
      ["openingDigest 非摘要", { openingDigest: "nope" }],
      ["appId 非法", { appId: "app.id" }],
      ["origin 非法", { origin: "https://default.example.com/" }],
      ["artifactDigest 非摘要", { artifactDigest: "sha256:short" }],
      ["instanceKeyThumbprint 非摘要", { instanceKeyThumbprint: "" }],
      ["rollbackOf 非法", { rollbackOf: "not an id" }],
      ["参数缺失", undefined],
    ]) {
      await expectCode(
        () => (override === undefined ? f.ledger.createDeployment() : f.create(override)),
        "INVALID_DEPLOYMENT_INPUT",
        label,
      );
    }

    assert.deepStrictEqual(readRawState(f.dbPath).deployments, []);
  });

  it("发布 / 激活 / 领取 / 失权报告的非法输入与未知引用失败关闭，状态不变", async (t) => {
    const f = createFixture(createHarness(t));
    const dep = f.publish(f.create());
    const before = readRawState(f.dbPath);

    for (const [label, code, action] of [
      ["发布：succeeded 非布尔", "INVALID_PUBLISH_INPUT", () => f.ledger.recordPublishResult({ deploymentId: dep.deployment_id, succeeded: "yes" })],
      ["发布：receiptDigest 非摘要", "INVALID_PUBLISH_INPUT", () => f.ledger.recordPublishResult({ deploymentId: dep.deployment_id, succeeded: true, receiptDigest: "abc" })],
      ["发布：deploymentId 非法", "INVALID_PUBLISH_INPUT", () => f.ledger.recordPublishResult({ deploymentId: "bad id", succeeded: true })],
      ["发布：部署不存在", "DEPLOYMENT_NOT_FOUND", () => f.ledger.recordPublishResult({ deploymentId: "dep_unknown", succeeded: true })],
      ["激活：deploymentId 非法", "INVALID_DEPLOYMENT_INPUT", () => f.ledger.activateDeployment({ deploymentId: "bad id", runtimeProof: f.proof(dep) })],
      ["激活：部署不存在", "DEPLOYMENT_NOT_FOUND", () => f.ledger.activateDeployment({ deploymentId: "dep_unknown", runtimeProof: f.proof(dep) })],
      ["复核：deploymentId 缺失", "INVALID_DEPLOYMENT_INPUT", () => f.ledger.reverifyDeployment({})],
      ["复核：部署不存在", "DEPLOYMENT_NOT_FOUND", () => f.ledger.reverifyDeployment({ deploymentId: "dep_unknown", runtimeProof: f.proof(dep) })],
      ["领取：指纹非摘要", "INVALID_CLAIM_INPUT", () => f.claim(dep, "not-a-digest")],
      ["领取：deploymentId 为空", "INVALID_CLAIM_INPUT", () => f.ledger.claimDeployment({ deploymentId: "", instanceKeyThumbprint: INSTANCE_KEY })],
      ["领取：部署不存在", "DEPLOYMENT_NOT_FOUND", () => f.ledger.claimDeployment({ deploymentId: "dep_unknown", instanceKeyThumbprint: INSTANCE_KEY })],
      ["失权报告：accountScope 非摘要", "INVALID_CONTROL_REPORT", () => f.reportControlLost({ accountScope: "plain" })],
      ["失权报告：origin 非法", "INVALID_CONTROL_REPORT", () => f.reportControlLost({ origin: "http://default.example.com" })],
      ["失权报告：参数缺失", "INVALID_CONTROL_REPORT", () => f.ledger.reportControlLost()],
    ]) {
      await expectCode(action, code, label);
    }

    assert.deepStrictEqual(readRawState(f.dbPath), before);
  });

  it("账本配置非法时失败关闭（INVALID_LEDGER_CONFIGURATION），不创建文件", async (t) => {
    const h = createHarness(t);
    const dir = h.tempDir();

    for (const [label, options] of [
      ["deploymentTtlSeconds = 0", { deploymentTtlSeconds: 0 }],
      ["deploymentTtlSeconds 为负", { deploymentTtlSeconds: -1 }],
      ["deploymentTtlSeconds 为小数", { deploymentTtlSeconds: 1.5 }],
      ["deploymentTtlSeconds 超过 3600", { deploymentTtlSeconds: 3601 }],
      ["deploymentTtlSeconds 为字符串", { deploymentTtlSeconds: "300" }],
      ["runtimeProofMaxAgeSeconds = 0", { runtimeProofMaxAgeSeconds: 0 }],
      ["runtimeProofMaxAgeSeconds 超过 300", { runtimeProofMaxAgeSeconds: 301 }],
      ["now 不是函数", { now: null }],
    ]) {
      const dbPath = join(dir, `${digest(label).slice(-16)}.sqlite`);
      await expectCode(() => h.open(dbPath, options), "INVALID_LEDGER_CONFIGURATION", label);
      assert.equal(existsSync(dbPath), false, `${label} → 不得创建数据库文件`);
    }

    // Upper bounds themselves remain valid.
    h.open(join(dir, "boundary.sqlite"), { now: () => BASE_TIME, deploymentTtlSeconds: 3600, runtimeProofMaxAgeSeconds: 300 });
  });

  it("非法时钟：操作失败关闭（INVALID_CLOCK），不写入任何记录，恢复后可继续", async (t) => {
    for (const [label, value] of [
      ["NaN", NaN],
      ["0", 0],
      ["负数", -1],
      ["小数", BASE_TIME + 0.5],
      ["字符串", String(BASE_TIME)],
      ["Infinity", Infinity],
      ["超出安全整数", 2 ** 53],
    ]) {
      await t.test(label, async (t) => {
        const f = createFixture(createHarness(t));
        const before = readRawState(f.dbPath);
        f.clock.break(value);

        await expectCode(() => f.create(), "INVALID_CLOCK", "创建部署");
        await expectCode(
          () =>
            f.ledger.registerStore({
              ...f.identity,
              storeId: "store_x",
              merchantId: "merchant_x",
              appId: "app_x",
              origin: "https://x.example.com",
            }),
          "INVALID_CLOCK",
          "注册店铺",
        );
        await expectCode(() => f.reportControlLost(), "INVALID_CLOCK", "失权报告");
        assert.deepStrictEqual(readRawState(f.dbPath), before, "非法时钟下不得有任何写入");

        f.clock.repair();
        const dep = f.create();
        assert.equal(dep.created_at, BASE_TIME);
      });
    }
  });

  it("数据库路径非法时失败关闭（INVALID_LEDGER_PATH），不创建文件", async (t) => {
    const h = createHarness(t);
    const dir = h.tempDir();
    const symlinkedDir = join(dir, "via-symlink");
    symlinkSync(dir, symlinkedDir, "dir");

    for (const [label, dbPath] of [
      ["相对路径", "ledger.sqlite"],
      ["非字符串", 123],
      ["空字符串", ""],
      ["扩展名不符", join(dir, "ledger.db")],
      ["经符号链接的目录", join(symlinkedDir, "ledger.sqlite")],
    ]) {
      await expectCode(() => h.open(dbPath), "INVALID_LEDGER_PATH", label);
    }

    assert.equal(existsSync(join(dir, "ledger.db")), false);
    assert.equal(existsSync(join(dir, "ledger.sqlite")), false);
  });

  it("私有目录 / 数据库文件权限过于开放时失败关闭，不创建文件", { skip: notOnRoot }, async (t) => {
    const h = createHarness(t);

    // Directory readable by group/others.
    const openDir = h.tempDir();
    chmodSync(openDir, 0o755);
    const openPath = join(openDir, "ledger.sqlite");
    await expectCode(() => h.open(openPath), "PRIVATE_DIRECTORY_REQUIRED", "目录 0o755");
    assert.equal(existsSync(openPath), false, "不得创建数据库文件");

    // Directory not writable: the database cannot even be created.
    const readOnlyDir = h.tempDir();
    chmodSync(readOnlyDir, 0o500);
    const readOnlyPath = join(readOnlyDir, "ledger.sqlite");
    await expectCode(() => h.open(readOnlyPath), "INVALID_LEDGER_PATH", "目录 0o500");
    assert.equal(existsSync(readOnlyPath), false, "不得创建数据库文件");

    const dir = h.tempDir();
    // Database file accessible by group/others.
    const looseFile = join(dir, "loose.sqlite");
    writeFileSync(looseFile, "", { mode: 0o600 });
    chmodSync(looseFile, 0o644);
    await expectCode(() => h.open(looseFile), "PRIVATE_DATABASE_REQUIRED", "文件 0o644");

    // Database file with a second hard link.
    const linkedFile = join(dir, "linked.sqlite");
    writeFileSync(linkedFile, "", { mode: 0o600 });
    linkSync(linkedFile, join(dir, "alias.sqlite"));
    await expectCode(() => h.open(linkedFile), "PRIVATE_DATABASE_REQUIRED", "硬链接 nlink=2");
  });

  it("探索：其它不可用的路径同样被拒绝且不留下文件（错误类型仅记录，不断言）", { skip: notOnRoot }, async (t) => {
    const h = createHarness(t);
    const dir = h.tempDir();
    const realFile = join(dir, "real.sqlite");
    writeFileSync(realFile, "", { mode: 0o600 });
    symlinkSync(realFile, join(dir, "link.sqlite"));
    mkdirSync(join(dir, "folder.sqlite"));
    const ownerReadOnly = join(dir, "owner-read-only.sqlite");
    writeFileSync(ownerReadOnly, "", { mode: 0o400 });

    for (const [label, dbPath] of [
      ["父目录不存在", join(dir, "missing", "ledger.sqlite")],
      ["路径本身是目录", join(dir, "folder.sqlite")],
      ["数据库文件是符号链接", join(dir, "link.sqlite")],
      ["数据库文件属主只读 0o400", ownerReadOnly],
    ]) {
      const error = await captureError(() => h.open(dbPath));
      assert.ok(error, `${label} → 期望拒绝`);
      t.diagnostic(`${label} → ${describeError(error)}`);
    }
  });

  it("多个连接交错读写不会出现 SQLite 锁错误", async (t) => {
    const h = createHarness(t);
    const dbPath = join(h.tempDir(), "ledger.sqlite");
    const a = h.open(dbPath, { now: () => BASE_TIME });
    const b = h.open(dbPath, { now: () => BASE_TIME });
    const identity = {
      accountScope: digest("account:multi"),
      merchantId: "merchant_multi",
      storeId: "store_multi",
      openingDigest: digest("opening:multi"),
      appId: "app_multi",
      origin: "https://multi.example.com",
    };

    a.registerStore(identity);
    const dep = b.createDeployment({
      storeId: identity.storeId,
      requestId: "request_1",
      openingDigest: identity.openingDigest,
      appId: identity.appId,
      origin: identity.origin,
      artifactDigest: digest("artifact:multi"),
      instanceKeyThumbprint: INSTANCE_KEY,
    });
    assert.equal(readRawState(dbPath).deployments.length, 1);
    a.recordPublishResult({ deploymentId: dep.deployment_id, succeeded: true });
    assert.equal(readRawState(dbPath).deployments[0].status, "published");
    const active = b.activateDeployment({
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
    assert.equal(readRawState(dbPath).stores[0].current_deployment_id, dep.deployment_id);
    a.claimDeployment({ deploymentId: dep.deployment_id, instanceKeyThumbprint: INSTANCE_KEY });

    assert.equal(active.status, "active");
    assert.deepStrictEqual(a.getDeployment(dep.deployment_id), b.getDeployment(dep.deployment_id));
    assert.equal(a.getDeployment(dep.deployment_id).claimed_at, BASE_TIME);
  });
});
