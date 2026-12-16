/** Isolated store-registration and deployment-record ledger.
 *
 * Trusted deployment/verification service only. This module is an isolated
 * prototype for the Kiwi-controlled deployment service described in
 * `outputs/Kiwi-托管归属与部署交接-2026-12-16/自主核验方案.md`:
 *   - one WorkBuddy account maps to at most one registered store;
 *   - every deployment has a unique Kiwi-issued deployment id, a monotonically
 *     increasing generation, and an expiry window;
 *   - only an independently supplied runtime proof matching the approved
 *     artifact digest can activate a deployment;
 *   - rollback creates a new deployment record instead of reusing an old one;
 *   - loss of control or runtime drift blocks further activation/claims.
 *
 * It never talks to the network, WorkBuddy, Catalog or production systems. It
 * deliberately has no HTTP surface and releases no credentials.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const RUNTIME_PROOF_PURPOSE = "kiwi.runtime-verification.v1";
const RUNTIME_PROOF_FIELDS = "app_id deployment_id observed_at origin purpose running_digest verifier";

export class StoreDeploymentError extends Error {
  constructor(code) {
    super(code);
    this.name = "StoreDeploymentError";
    this.code = code;
  }
}

const fail = (code) => {
  throw new StoreDeploymentError(code);
};
const isDigest = (value) => typeof value === "string" && DIGEST.test(value);
const isId = (value) => typeof value === "string" && ID.test(value);
const isPositiveInt = (value) => Number.isSafeInteger(value) && value > 0;
const isCanonicalHttpsOrigin = (value) => {
  if (typeof value !== "string" || !value.startsWith("https://") || value !== value.toLowerCase()) {
    return false;
  }
  try {
    return new URL(value).origin === value && !value.endsWith("/");
  } catch {
    return false;
  }
};

function privateDirectory(directory) {
  if (!isAbsolute(directory) || realpathSync(directory) !== directory) fail("INVALID_LEDGER_PATH");
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.geteuid() || (info.mode & 0o077) !== 0) {
    fail("PRIVATE_DIRECTORY_REQUIRED");
  }
}

function openPrivateDatabase(path) {
  let fd;
  try {
    fd = openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (error?.code !== "EEXIST") fail("INVALID_LEDGER_PATH");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.geteuid() || (info.mode & 0o077) !== 0) {
    fail("PRIVATE_DATABASE_REQUIRED");
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    create table if not exists stores (
      store_id text primary key,
      account_scope text not null unique,
      merchant_id text not null unique,
      opening_digest text not null,
      app_id text not null unique,
      origin text not null unique,
      status text not null check(status in ('active','needs_review','withdrawn')),
      control_status text not null check(control_status in ('verified','lost')),
      current_deployment_id text,
      created_at integer not null,
      control_lost_at integer
    );
    create table if not exists deployments (
      deployment_id text primary key,
      store_id text not null references stores(store_id),
      request_id text not null,
      opening_digest text not null,
      app_id text not null,
      origin text not null,
      artifact_digest text not null,
      instance_key_thumbprint text not null,
      generation integer not null check(generation > 0),
      status text not null check(status in
        ('pending','published','active','failed','expired','superseded','drifted','held')),
      rollback_of text,
      created_at integer not null,
      expires_at integer not null,
      published_at integer,
      failed_at integer,
      activated_at integer,
      claimed_at integer,
      last_verified_at integer,
      unique(store_id, request_id),
      unique(store_id, generation)
    );
    create index if not exists deployments_store_status on deployments(store_id, status);
  `);
  return db;
}

const toStore = (row) => (row ? { ...row } : null);
const toDeployment = (row) => (row ? { ...row } : null);

export function openStoreDeploymentLedger({
  dbPath,
  now = () => Math.floor(Date.now() / 1000),
  deploymentTtlSeconds = 300,
  runtimeProofMaxAgeSeconds = 120,
} = {}) {
  if (typeof dbPath !== "string" || !dbPath.endsWith(".sqlite") || !isAbsolute(dbPath)) {
    fail("INVALID_LEDGER_PATH");
  }
  if (
    typeof now !== "function" ||
    !isPositiveInt(deploymentTtlSeconds) ||
    !isPositiveInt(runtimeProofMaxAgeSeconds) ||
    deploymentTtlSeconds > 3600 ||
    runtimeProofMaxAgeSeconds > 300
  ) {
    fail("INVALID_LEDGER_CONFIGURATION");
  }
  privateDirectory(dirname(dbPath));
  const db = openPrivateDatabase(dbPath);

  const clock = () => {
    const value = now();
    if (!Number.isSafeInteger(value) || value <= 0) fail("INVALID_CLOCK");
    return value;
  };

  const transaction = (work) => {
    db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = work();
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Preserve the original failure.
      }
      throw error;
    }
    // Some rejections also persist a terminal state (expired, superseded,
    // drifted). Surface those errors only after the state change is committed.
    if (result !== null && typeof result === "object" && typeof result.__ledgerError === "string") {
      fail(result.__ledgerError);
    }
    return result;
  };
  const commitThenFail = (code) => ({ __ledgerError: code });

  const storeById = (storeId) => db.prepare("select * from stores where store_id=?").get(storeId);
  const deploymentById = (deploymentId) =>
    db.prepare("select * from deployments where deployment_id=?").get(deploymentId);
  const markExpired = (row, at) => {
    if ((row.status === "pending" || row.status === "published") && at >= row.expires_at) {
      db.prepare("update deployments set status='expired' where deployment_id=? and status=?").run(
        row.deployment_id,
        row.status,
      );
      return true;
    }
    return false;
  };
  const requireStoreActive = (store) => {
    if (store.status === "withdrawn") fail("OWNER_WITHDRAWN");
    if (store.control_status === "lost") fail("CONTROL_LOST");
    if (store.status !== "active") fail("STORE_NEEDS_REVIEW");
  };
  const validateRuntimeProof = (proof, row, store, at) => {
    if (proof === undefined || proof === null) fail("RUNTIME_PROOF_REQUIRED");
    if (typeof proof !== "object" || Array.isArray(proof) || Object.keys(proof).length === 0) {
      fail("RUNTIME_PROOF_REQUIRED");
    }
    if (Object.keys(proof).sort().join(" ") !== RUNTIME_PROOF_FIELDS) fail("RUNTIME_PROOF_INVALID");
    if (
      proof.purpose !== RUNTIME_PROOF_PURPOSE ||
      !isId(proof.verifier) ||
      !isPositiveInt(proof.observed_at) ||
      !isId(proof.deployment_id) ||
      !isId(proof.app_id) ||
      !isCanonicalHttpsOrigin(proof.origin) ||
      !isDigest(proof.running_digest)
    ) {
      fail("RUNTIME_PROOF_INVALID");
    }
    if (
      proof.deployment_id !== row.deployment_id ||
      proof.app_id !== row.app_id ||
      proof.app_id !== store.app_id ||
      proof.origin !== row.origin ||
      proof.origin !== store.origin
    ) {
      fail("RUNTIME_PROOF_MISMATCH");
    }
    if (proof.observed_at > at || at - proof.observed_at > runtimeProofMaxAgeSeconds) {
      fail("RUNTIME_PROOF_STALE");
    }
    if (proof.running_digest !== row.artifact_digest) fail("RUNTIME_VERSION_DRIFT");
  };

  const registerStore = ({
    accountScope,
    merchantId,
    storeId,
    openingDigest,
    appId,
    origin,
  } = {}) => {
    if (
      !isDigest(accountScope) ||
      !isId(merchantId) ||
      !isId(storeId) ||
      !isDigest(openingDigest) ||
      !isId(appId) ||
      !isCanonicalHttpsOrigin(origin)
    ) {
      fail("INVALID_STORE_INPUT");
    }
    const at = clock();
    return transaction(() => {
      const rows = db
        .prepare(
          "select * from stores where store_id=? or account_scope=? or merchant_id=? or app_id=? or origin=?",
        )
        .all(storeId, accountScope, merchantId, appId, origin);
      if (rows.length > 0) {
        const one = rows[0];
        const identical =
          rows.length === 1 &&
          one.store_id === storeId &&
          one.account_scope === accountScope &&
          one.merchant_id === merchantId &&
          one.opening_digest === openingDigest &&
          one.app_id === appId &&
          one.origin === origin;
        if (identical) return toStore(one);
        fail("STORE_CONFLICT");
      }
      try {
        db.prepare(
          "insert into stores(store_id,account_scope,merchant_id,opening_digest,app_id,origin," +
            "status,control_status,current_deployment_id,created_at) " +
            "values(?,?,?,?,?,?,'active','verified',null,?)",
        ).run(storeId, accountScope, merchantId, openingDigest, appId, origin, at);
      } catch (error) {
        if (String(error?.code).includes("CONSTRAINT")) fail("STORE_CONFLICT");
        throw error;
      }
      return toStore(storeById(storeId));
    });
  };

  const getStore = (storeId) => toStore(storeById(storeId));
  const getDeployment = (deploymentId) => toDeployment(deploymentById(deploymentId));

  const currentDeployment = (storeId) => {
    const store = storeById(storeId);
    if (!store?.current_deployment_id) return null;
    return toDeployment(deploymentById(store.current_deployment_id));
  };

  const withdrawStore = ({ storeId, accountScope, appId, origin } = {}) => {
    if (!isId(storeId) || !isDigest(accountScope) || !isId(appId) || !isCanonicalHttpsOrigin(origin)) {
      fail("INVALID_WITHDRAWAL_INPUT");
    }
    const at = clock();
    return transaction(() => {
      const store = storeById(storeId);
      if (!store) fail("STORE_NOT_REGISTERED");
      if (
        store.account_scope !== accountScope ||
        store.app_id !== appId ||
        store.origin !== origin
      ) {
        fail("STORE_MISMATCH");
      }
      if (store.status !== "withdrawn") {
        db.prepare(
          "update stores set status='withdrawn',current_deployment_id=null where store_id=?",
        ).run(storeId);
        db.prepare(
          "update deployments set status='held' where store_id=? and status in ('pending','published','active')",
        ).run(storeId);
      }
      return toStore(storeById(storeId));
    });
  };

  const reportControlLost = ({ storeId, accountScope, appId, origin } = {}) => {
    if (!isId(storeId) || !isDigest(accountScope) || !isId(appId) || !isCanonicalHttpsOrigin(origin)) {
      fail("INVALID_CONTROL_REPORT");
    }
    const at = clock();
    return transaction(() => {
      const store = storeById(storeId);
      if (!store) fail("STORE_NOT_REGISTERED");
      if (
        store.account_scope !== accountScope ||
        store.app_id !== appId ||
        store.origin !== origin
      ) {
        fail("STORE_MISMATCH");
      }
      if (store.control_status !== "lost") {
        db.prepare(
          "update stores set status='needs_review',control_status='lost',current_deployment_id=null," +
            "control_lost_at=? where store_id=?",
        ).run(at, storeId);
        db.prepare(
          "update deployments set status='held' where store_id=? and status in ('pending','published','active')",
        ).run(storeId);
      }
      return toStore(storeById(storeId));
    });
  };

  const createDeployment = ({
    storeId,
    requestId,
    openingDigest,
    appId,
    origin,
    artifactDigest,
    instanceKeyThumbprint,
    rollbackOf = null,
  } = {}) => {
    if (
      !isId(storeId) ||
      !isId(requestId) ||
      !isDigest(openingDigest) ||
      !isId(appId) ||
      !isCanonicalHttpsOrigin(origin) ||
      !isDigest(artifactDigest) ||
      !isDigest(instanceKeyThumbprint) ||
      (rollbackOf !== null && !isId(rollbackOf))
    ) {
      fail("INVALID_DEPLOYMENT_INPUT");
    }
    const at = clock();
    return transaction(() => {
      const priorRequest = db
        .prepare("select * from deployments where store_id=? and request_id=?")
        .get(storeId, requestId);
      if (priorRequest) {
        const identical =
          priorRequest.opening_digest === openingDigest &&
          priorRequest.app_id === appId &&
          priorRequest.origin === origin &&
          priorRequest.artifact_digest === artifactDigest &&
          priorRequest.instance_key_thumbprint === instanceKeyThumbprint &&
          (priorRequest.rollback_of ?? null) === rollbackOf;
        if (!identical) fail("DEPLOYMENT_REQUEST_CONFLICT");
        markExpired(priorRequest, at);
        return toDeployment(deploymentById(priorRequest.deployment_id));
      }
      const store = storeById(storeId);
      if (!store) fail("STORE_NOT_REGISTERED");
      requireStoreActive(store);
      if (
        store.opening_digest !== openingDigest ||
        store.app_id !== appId ||
        store.origin !== origin
      ) {
        fail("STORE_MISMATCH");
      }
      if (rollbackOf !== null) {
        const target = deploymentById(rollbackOf);
        if (!target || target.store_id !== storeId) fail("ROLLBACK_TARGET_INVALID");
      }
      const generation =
        db
          .prepare("select coalesce(max(generation),0) as top from deployments where store_id=?")
          .get(storeId).top + 1;
      let deploymentId = "";
      for (let attempt = 0; attempt < 4; attempt += 1) {
        deploymentId = "dep_" + randomBytes(18).toString("base64url");
        if (!deploymentById(deploymentId)) break;
        deploymentId = "";
      }
      if (deploymentId === "") fail("DEPLOYMENT_ID_UNAVAILABLE");
      // A newer generation invalidates every earlier pending/published/active
      // record, including the target of a rollback, before anything can be
      // claimed or activated.
      db.prepare(
        "update deployments set status='superseded' where store_id=? and status in ('pending','published','active')",
      ).run(storeId);
      db.prepare(
        "update stores set current_deployment_id=null where store_id=? and current_deployment_id is not null",
      ).run(storeId);
      const expiresAt = at + deploymentTtlSeconds;
      db.prepare(
        "insert into deployments(deployment_id,store_id,request_id,opening_digest,app_id,origin," +
          "artifact_digest,instance_key_thumbprint,generation,status,rollback_of,created_at,expires_at) " +
          "values(?,?,?,?,?,?,?,?,?,'pending',?,?,?)",
      ).run(
        deploymentId,
        storeId,
        requestId,
        openingDigest,
        appId,
        origin,
        artifactDigest,
        instanceKeyThumbprint,
        generation,
        rollbackOf,
        at,
        expiresAt,
      );
      return toDeployment(deploymentById(deploymentId));
    });
  };

  const rollbackDeployment = ({
    storeId,
    rollbackOf,
    requestId,
    artifactDigest,
    instanceKeyThumbprint,
  } = {}) => {
    const target = isId(rollbackOf) ? deploymentById(rollbackOf) : undefined;
    if (!target || target.store_id !== storeId) fail("ROLLBACK_TARGET_INVALID");
    return createDeployment({
      storeId,
      requestId,
      openingDigest: target.opening_digest,
      appId: target.app_id,
      origin: target.origin,
      artifactDigest: artifactDigest ?? target.artifact_digest,
      instanceKeyThumbprint: instanceKeyThumbprint ?? target.instance_key_thumbprint,
      rollbackOf,
    });
  };

  const recordPublishResult = ({ deploymentId, succeeded, receiptDigest } = {}) => {
    if (!isId(deploymentId) || typeof succeeded !== "boolean") fail("INVALID_PUBLISH_INPUT");
    if (receiptDigest !== undefined && !isDigest(receiptDigest)) fail("INVALID_PUBLISH_INPUT");
    const at = clock();
    return transaction(() => {
      const row = deploymentById(deploymentId);
      if (!row) fail("DEPLOYMENT_NOT_FOUND");
      const store = storeById(row.store_id);
      requireStoreActive(store);
      // Expiry must win over idempotent publish retries so an old published
      // record cannot be replayed forever after its TTL.
      if (markExpired(row, at)) return commitThenFail("DEPLOYMENT_EXPIRED");
      if (row.status === "published" && succeeded) return toDeployment(row);
      if (row.status === "failed" && !succeeded) return toDeployment(row);
      if (row.status === "superseded") fail("DEPLOYMENT_SUPERSEDED");
      if (row.status === "expired") fail("DEPLOYMENT_EXPIRED");
      if (row.status === "failed") fail("DEPLOYMENT_FAILED");
      if (row.status === "held") fail("CONTROL_LOST");
      if (row.status !== "pending") fail("DEPLOYMENT_NOT_PENDING");
      if (succeeded) {
        db.prepare("update deployments set status='published',published_at=? where deployment_id=?").run(
          at,
          deploymentId,
        );
      } else {
        db.prepare("update deployments set status='failed',failed_at=? where deployment_id=?").run(
          at,
          deploymentId,
        );
      }
      return toDeployment(deploymentById(deploymentId));
    });
  };

  const activateDeployment = ({ deploymentId, runtimeProof } = {}) => {
    if (!isId(deploymentId)) fail("INVALID_DEPLOYMENT_INPUT");
    const at = clock();
    return transaction(() => {
      const row = deploymentById(deploymentId);
      if (!row) fail("DEPLOYMENT_NOT_FOUND");
      const store = storeById(row.store_id);
      requireStoreActive(store);
      if (markExpired(row, at)) return commitThenFail("DEPLOYMENT_EXPIRED");
      if (row.status === "superseded") fail("DEPLOYMENT_SUPERSEDED");
      if (row.status === "expired") fail("DEPLOYMENT_EXPIRED");
      if (row.status === "failed") fail("DEPLOYMENT_FAILED");
      if (row.status === "drifted") fail("RUNTIME_VERSION_DRIFT");
      if (row.status === "held") fail("CONTROL_LOST");
      if (row.status === "active") fail("DEPLOYMENT_ALREADY_ACTIVE");
      if (row.status !== "published") fail("DEPLOYMENT_NOT_PUBLISHED");
      const top = db
        .prepare("select coalesce(max(generation),0) as top from deployments where store_id=?")
        .get(row.store_id).top;
      if (row.generation !== top) {
        db.prepare("update deployments set status='superseded' where deployment_id=?").run(deploymentId);
        return commitThenFail("DEPLOYMENT_SUPERSEDED");
      }
      try {
        validateRuntimeProof(runtimeProof, row, store, at);
      } catch (error) {
        if (error instanceof StoreDeploymentError && error.code === "RUNTIME_VERSION_DRIFT") {
          db.prepare("update deployments set status='drifted',last_verified_at=? where deployment_id=?").run(
            at,
            deploymentId,
          );
          db.prepare(
            "update stores set status='needs_review',current_deployment_id=null where store_id=?",
          ).run(row.store_id);
          return commitThenFail("RUNTIME_VERSION_DRIFT");
        }
        throw error;
      }
      db.prepare(
        "update deployments set status='active',activated_at=?,last_verified_at=? where deployment_id=?",
      ).run(at, at, deploymentId);
      db.prepare("update stores set current_deployment_id=? where store_id=?").run(
        deploymentId,
        row.store_id,
      );
      return toDeployment(deploymentById(deploymentId));
    });
  };

  const reverifyDeployment = ({ deploymentId, runtimeProof } = {}) => {
    if (!isId(deploymentId)) fail("INVALID_DEPLOYMENT_INPUT");
    const at = clock();
    return transaction(() => {
      const row = deploymentById(deploymentId);
      if (!row) fail("DEPLOYMENT_NOT_FOUND");
      const store = storeById(row.store_id);
      requireStoreActive(store);
      if (row.status === "superseded") fail("DEPLOYMENT_SUPERSEDED");
      if (row.status === "drifted") fail("RUNTIME_VERSION_DRIFT");
      if (row.status === "held") fail("CONTROL_LOST");
      if (row.status !== "active" || store.current_deployment_id !== deploymentId) {
        fail("DEPLOYMENT_NOT_ACTIVE");
      }
      try {
        validateRuntimeProof(runtimeProof, row, store, at);
      } catch (error) {
        if (error instanceof StoreDeploymentError && error.code === "RUNTIME_VERSION_DRIFT") {
          db.prepare("update deployments set status='drifted',last_verified_at=? where deployment_id=?").run(
            at,
            deploymentId,
          );
          db.prepare(
            "update stores set status='needs_review',current_deployment_id=null where store_id=?",
          ).run(row.store_id);
          return commitThenFail("RUNTIME_VERSION_DRIFT");
        }
        throw error;
      }
      db.prepare("update deployments set last_verified_at=? where deployment_id=?").run(at, deploymentId);
      return toDeployment(deploymentById(deploymentId));
    });
  };

  const claimDeployment = ({ deploymentId, instanceKeyThumbprint } = {}) => {
    if (!isId(deploymentId) || !isDigest(instanceKeyThumbprint)) fail("INVALID_CLAIM_INPUT");
    const at = clock();
    return transaction(() => {
      const row = deploymentById(deploymentId);
      if (!row) fail("DEPLOYMENT_NOT_FOUND");
      const store = storeById(row.store_id);
      requireStoreActive(store);
      if (markExpired(row, at)) return commitThenFail("DEPLOYMENT_EXPIRED");
      if (row.status === "superseded") fail("DEPLOYMENT_SUPERSEDED");
      if (row.status === "expired") fail("DEPLOYMENT_EXPIRED");
      if (row.status === "failed") fail("DEPLOYMENT_FAILED");
      if (row.status === "drifted") fail("RUNTIME_VERSION_DRIFT");
      if (row.status === "held") fail("CONTROL_LOST");
      if (row.status !== "published" && row.status !== "active") fail("DEPLOYMENT_NOT_ACTIVE");
      if (row.status === "published") {
        const top = db
          .prepare("select coalesce(max(generation),0) as top from deployments where store_id=?")
          .get(row.store_id).top;
        if (row.generation !== top) {
          db.prepare("update deployments set status='superseded' where deployment_id=?").run(deploymentId);
          return commitThenFail("DEPLOYMENT_SUPERSEDED");
        }
      }
      if (row.instance_key_thumbprint !== instanceKeyThumbprint) fail("INSTANCE_KEY_MISMATCH");
      if (row.claimed_at === null) {
        db.prepare("update deployments set claimed_at=? where deployment_id=?").run(at, deploymentId);
      }
      return toDeployment(deploymentById(deploymentId));
    });
  };

  return {
    registerStore,
    getStore,
    currentDeployment,
    withdrawStore,
    reportControlLost,
    createDeployment,
    rollbackDeployment,
    getDeployment,
    recordPublishResult,
    activateDeployment,
    reverifyDeployment,
    claimDeployment,
    close: () => db.close(),
  };
}
