/** Shared helpers for the store-deployment-ledger acceptance tests.
 *
 * Every test owns a private `mkdtempSync(tmpdir()/kiwi-ledger-*)` directory,
 * an injected clock, and a harness that closes every ledger handle and removes
 * the directory when the test ends. Nothing here touches the network or any
 * real system.
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  StoreDeploymentError,
  openStoreDeploymentLedger,
} from "../../kiwi-merchant-buddy/platform/store-deployment-ledger.mjs";

export const BASE_TIME = 1_800_000_000;
export const DEFAULT_TTL_SECONDS = 300;
export const DEFAULT_PROOF_MAX_AGE_SECONDS = 120;
export const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export const INSTANCE_KEY = digest("instance-key:default");

export function digest(label) {
  return `sha256:${createHash("sha256").update(`kiwi-ledger-qa:${label}`).digest("hex")}`;
}

/** Injectable clock: `now` is handed to the ledger, the rest drives the test. */
export function makeClock(start = BASE_TIME) {
  let current = start;
  let broken;
  return {
    now: () => (broken === undefined ? current : broken),
    advance: (seconds) => {
      current += seconds;
    },
    set: (value) => {
      current = value;
    },
    break: (value) => {
      broken = value;
    },
    repair: () => {
      broken = undefined;
    },
    get value() {
      return current;
    },
  };
}

const describeError = (error) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Runs `action` and returns whatever it throws (undefined when it succeeds). */
export async function captureError(action) {
  try {
    await action();
    return undefined;
  } catch (error) {
    return error;
  }
}

export async function expectCode(action, code, label = "") {
  const error = await captureError(action);
  const what = label ? `${label} → ` : "";
  assert.ok(error, `${what}期望拒绝（${code}），但调用成功并返回了结果`);
  assert.ok(
    error instanceof StoreDeploymentError,
    `${what}期望 StoreDeploymentError(${code})，实际抛出 ${describeError(error)}`,
  );
  assert.equal(error.code, code, `${what}错误码不符合`);
  assert.equal(error.name, "StoreDeploymentError", `${what}error.name 不符合`);
  return error;
}

/** Acceptance criteria that only require "rejected" without naming a code. */
export async function expectRejection(action, { codes, label = "" } = {}) {
  const error = await captureError(action);
  const what = label ? `${label} → ` : "";
  assert.ok(error, `${what}期望拒绝，但调用成功并返回了结果`);
  assert.ok(
    error instanceof StoreDeploymentError,
    `${what}期望 StoreDeploymentError，实际抛出 ${describeError(error)}`,
  );
  assert.equal(typeof error.code, "string", `${what}缺少稳定错误码`);
  if (codes) assert.ok(codes.includes(error.code), `${what}错误码 ${error.code} 不在 ${codes} 内`);
  return error;
}

/** Direct read of the persisted rows, bypassing the ledger API. */
export function readRawState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const plain = (row) => ({ ...row });
    return {
      stores: db.prepare("select * from stores order by store_id").all().map(plain),
      deployments: db.prepare("select * from deployments order by deployment_id").all().map(plain),
      integrity: Object.values(db.prepare("pragma integrity_check").get())[0],
      foreignKeyViolations: db.prepare("pragma foreign_key_check").all().length,
    };
  } finally {
    db.close();
  }
}

/** chmod everything back to owner-only so read-only trees can be removed. */
function restorePrivateModes(path) {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) return;
  chmodSync(path, info.isDirectory() ? 0o700 : 0o600);
  if (info.isDirectory()) {
    for (const entry of readdirSync(path)) restorePrivateModes(join(path, entry));
  }
}

/** Per-test registry of temp directories and open ledger handles. */
export function createHarness(t) {
  const dirs = [];
  const ledgers = new Set();
  t.after(() => {
    let closeError;
    for (const ledger of ledgers) {
      try {
        ledger.close();
      } catch (error) {
        closeError ??= error;
      }
    }
    for (const dir of dirs) {
      restorePrivateModes(dir);
      rmSync(dir, { recursive: true, force: true });
    }
    if (closeError) throw closeError;
  });
  return {
    tempDir() {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-ledger-")));
      dirs.push(dir);
      return dir;
    },
    open(dbPath, options = {}) {
      const ledger = openStoreDeploymentLedger({ dbPath, ...options });
      ledgers.add(ledger);
      return ledger;
    },
    release(ledger) {
      ledgers.delete(ledger);
      ledger.close();
    },
  };
}

/**
 * One registered store plus convenience wrappers around the ledger API.
 * Defaults always describe a valid call; overrides introduce the deviation
 * under test.
 */
export function createFixture(h, { store = {}, ledger: ledgerOptions = {}, register = true } = {}) {
  const clock = makeClock();
  const dir = h.tempDir();
  const dbPath = join(dir, "ledger.sqlite");
  const options = { now: clock.now, ...ledgerOptions };
  let ledger = h.open(dbPath, options);
  const identity = {
    accountScope: digest("account:default"),
    merchantId: "merchant_default",
    storeId: "store_default",
    openingDigest: digest("opening:default"),
    appId: "app_default",
    origin: "https://default.example.com",
    ...store,
  };
  if (register) ledger.registerStore(identity);

  let requests = 0;
  const create = (overrides = {}) => {
    requests += 1;
    return ledger.createDeployment({
      storeId: identity.storeId,
      requestId: `request_${requests}`,
      openingDigest: identity.openingDigest,
      appId: identity.appId,
      origin: identity.origin,
      artifactDigest: digest(`artifact:${requests}`),
      instanceKeyThumbprint: INSTANCE_KEY,
      ...overrides,
    });
  };
  /** Re-issues byte-for-byte the request that produced `row`. */
  const repeat = (row, overrides = {}) =>
    ledger.createDeployment({
      storeId: row.store_id,
      requestId: row.request_id,
      openingDigest: row.opening_digest,
      appId: row.app_id,
      origin: row.origin,
      artifactDigest: row.artifact_digest,
      instanceKeyThumbprint: row.instance_key_thumbprint,
      rollbackOf: row.rollback_of,
      ...overrides,
    });
  const proof = (row, overrides = {}) => ({
    app_id: row.app_id,
    deployment_id: row.deployment_id,
    observed_at: clock.value,
    origin: row.origin,
    purpose: "kiwi.runtime-verification.v1",
    running_digest: row.artifact_digest,
    verifier: "qa_verifier",
    ...overrides,
  });
  const publish = (row, succeeded = true) =>
    ledger.recordPublishResult({ deploymentId: row.deployment_id, succeeded });
  const claim = (row, instanceKeyThumbprint = INSTANCE_KEY) =>
    ledger.claimDeployment({ deploymentId: row.deployment_id, instanceKeyThumbprint });
  const activate = (row, overrides) =>
    activateWith(row, proof(row, overrides));
  const activateWith = (row, runtimeProof) =>
    ledger.activateDeployment({ deploymentId: row.deployment_id, runtimeProof });
  const reverify = (row, overrides) => reverifyWith(row, proof(row, overrides));
  const reverifyWith = (row, runtimeProof) =>
    ledger.reverifyDeployment({ deploymentId: row.deployment_id, runtimeProof });
  const reportControlLost = (overrides = {}) =>
    ledger.reportControlLost({
      storeId: identity.storeId,
      accountScope: identity.accountScope,
      appId: identity.appId,
      origin: identity.origin,
      ...overrides,
    });
  const reopen = (overrides = {}) => {
    h.release(ledger);
    ledger = h.open(dbPath, { ...options, ...overrides });
    return ledger;
  };
  const current = () => ledger.currentDeployment(identity.storeId);

  return {
    clock,
    dir,
    dbPath,
    identity,
    create,
    repeat,
    proof,
    publish,
    claim,
    activate,
    activateWith,
    reverify,
    reverifyWith,
    reportControlLost,
    reopen,
    current,
    get ledger() {
      return ledger;
    },
  };
}
