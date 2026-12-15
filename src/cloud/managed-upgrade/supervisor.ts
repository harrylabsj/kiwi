import { checkBuyerDialogs } from "../dialog-review.js";
import { checkPublicationRollback } from "../publication-review.js";
import { readDevicePin, supportsDeviceAuthority } from "../device-continuity.js";
import { checkApprovalRollback } from "./approval-check.js";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import type { CloudRuntimeConfig } from "../config.js";
import type { ManagedUpgradeArtifact, ManagedUpgradeArtifactProvider } from "./artifacts.js";
import {
  MANAGED_RUNTIME_IPC,
  MANAGED_RUNTIME_TOKEN_ENV,
  ManagedUpgradeError,
  managedUpgradeDirectory,
  readManagedRuntimeMessage,
  type ManagedRuntimeMessage,
  type ManagedUpgradeOperation,
  type ManagedUpgradeRequest,
  type ManagedUpgradeStatus,
} from "./ipc.js";

interface RuntimeBundle {
  version: string;
  directory: string;
  entrypoint: string;
}

export interface ManagedSupervisorOptions {
  config: CloudRuntimeConfig;
  base: RuntimeBundle;
  artifactProvider: ManagedUpgradeArtifactProvider;
  /** Test timing overrides. Production uses the cloud runtime's normal shutdown allowance. */
  timing?: { startupMs?: number; shutdownMs?: number; switchDelayMs?: number };
}

interface StoredOperation extends ManagedUpgradeOperation {
  artifact?: ManagedUpgradeArtifact;
}

type ListeningRuntime = Extract<ManagedRuntimeMessage, { kind: "listening" }>;

interface RuntimeProcess {
  child: ChildProcess;
  token: string;
  listening: Promise<ListeningRuntime | undefined>;
  exited: Promise<void>;
  dead: boolean;
  bundle: RuntimeBundle;
  deviceProof?: string | null;
  original?: boolean;
  stop?: Promise<void>;
  reportReady?: (ready: boolean) => void;
  probeId?: string;
  activation?: { id: string; complete: (confirmed: boolean) => void };
}

const ACTIVE = new Set<ManagedUpgradeOperation["state"]>(["preparing", "prepared", "applying"]);
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDENTITY = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY = /^[a-zA-Z0-9._:-]{1,128}$/;

function parseRequest(input: unknown): ManagedUpgradeRequest {
  if (input === null || typeof input !== "object") {
    throw new ManagedUpgradeError("INVALID_UPGRADE_REQUEST");
  }
  const { method, argument } = input as Partial<ManagedUpgradeRequest>;
  if (method === "status" && argument === undefined) return { method };
  if (typeof argument === "string") {
    if (method === "prepare" && IDEMPOTENCY_KEY.test(argument)) return { method, argument };
    if ((method === "status" || method === "apply") && OPERATION_ID.test(argument)) return { method, argument };
  }
  throw new ManagedUpgradeError("INVALID_UPGRADE_REQUEST");
}

function readOperation(row: Record<string, unknown> | undefined): StoredOperation | undefined {
  return row === undefined ? undefined : JSON.parse(String(row.body)) as StoredOperation;
}

function publicOperation({ id, state, fromVersion, toVersion, code, createdAt, updatedAt }: StoredOperation): ManagedUpgradeOperation {
  return { id, state, fromVersion, toVersion, code, createdAt, updatedAt };
}

function stableCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^UPGRADE_[A-Z0-9_]{1,70}$/.test(code)) return code;
  if (error instanceof Error && /^MANAGED_UPGRADE_[A-Z0-9_]{1,70}$/.test(error.message)) return error.message;
  return fallback;
}

function send(runtime: RuntimeProcess, message: Record<string, unknown>): void {
  if (runtime.child.connected) {
    runtime.child.send({ protocol: MANAGED_RUNTIME_IPC, token: runtime.token, ...message }, () => {});
  }
}

export async function runManagedSupervisor(options: ManagedSupervisorOptions): Promise<number> {
  const { config } = options;
  if (config.ownedRuntime !== "off") throw new ManagedUpgradeError("UPGRADE_OWNED_RUNTIME_UNSUPPORTED");
  const directory = managedUpgradeDirectory(config.dataDir);
  const lease = new DatabaseSync(path.join(directory, "supervisor-lease.sqlite"));
  try {
    try { lease.exec("BEGIN EXCLUSIVE"); }
    catch (error) {
      if ((error as { errcode?: number }).errcode === 5) throw new ManagedUpgradeError("UPGRADE_SUPERVISOR_ACTIVE");
      throw error;
    }
    const database = new DatabaseSync(path.join(directory, "state.sqlite"));
    try {
      database.exec(`
        CREATE TABLE IF NOT EXISTS operations (
          id TEXT PRIMARY KEY, idempotency_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS selected (
          id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS previous_selected (
          id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS protected_restart (
          id INTEGER PRIMARY KEY CHECK (id = 1), selection_digest TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS device_authority (
          id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS merchant_identity (
          id INTEGER PRIMARY KEY CHECK (id = 1), fingerprint TEXT NOT NULL
        );
      `);
      return await supervise(database, options);
    } finally {
      database.close();
    }
  } finally {
    lease.close();
  }
}

async function supervise(database: DatabaseSync, options: ManagedSupervisorOptions): Promise<number> {
  const { config, base, artifactProvider } = options;
  const startupMs = options.timing?.startupMs ?? 90_000;
  const shutdownMs = options.timing?.shutdownMs ?? 60_000;
  const switchDelayMs = options.timing?.switchDelayMs ?? 750;
  const stopSignal = new AbortController();
  let current: RuntimeProcess | undefined;
  const saved = (table: "selected" | "previous_selected") =>
    database.prepare(`SELECT body FROM ${table} WHERE id = 1`).get()?.body as string | undefined;
  let selected = saved("selected");
  let previous = saved("previous_selected");
  let fingerprint = database.prepare("SELECT fingerprint FROM merchant_identity WHERE id = 1").get()?.fingerprint;
  let deviceFingerprint = database.prepare("SELECT fingerprint FROM device_authority WHERE id=1").get()?.fingerprint;
  const deviceConfigured = process.env.KIWI_WORKBUDDY_DEVICE_AUTHORITY_PUBLIC_KEY_HEX !== undefined;
  const readPin = () => readDevicePin(config.dataDir, config.publicOrigin);

  // Never execute an older, incompatible release over a store that has
  // opted into signed device decisions, even when recovering after a crash.
  function checkBundle(bundle: RuntimeBundle): void {
    const pin = readPin();
    if (deviceFingerprint !== undefined && deviceFingerprint !== pin)
      throw new ManagedUpgradeError("UPGRADE_DEVICE_AUTHORITY_UNVERIFIED");
    if ((pin !== undefined || deviceConfigured) && !supportsDeviceAuthority(bundle.directory,bundle.version))
      throw new ManagedUpgradeError("UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED");
  }

  function checkLoadedDevice(runtime: RuntimeProcess): void {
    checkBundle(runtime.bundle);
    const pin = readPin();
    if (deviceFingerprint !== undefined && pin !== deviceFingerprint)
      throw new ManagedUpgradeError("UPGRADE_DEVICE_AUTHORITY_UNVERIFIED");
    if (!deviceConfigured && pin === undefined && runtime.deviceProof === undefined) return;
    // The original compatible program may continue serving with device
    // enrollment disabled while the operator restores its verifier config.
    if (runtime.original && runtime.deviceProof === null && pin !== undefined) return;
    if (!pin || runtime.deviceProof !== pin)
      throw new ManagedUpgradeError("UPGRADE_DEVICE_AUTHORITY_UNVERIFIED");
    if (deviceFingerprint === undefined) {
      database.prepare("INSERT INTO device_authority(id,fingerprint) VALUES(1,?)").run(pin);
      deviceFingerprint = pin;
    }
  }

  let runtimeVersion = base.version;
  let stopping = false;
  let switching = true;
  let controlFaulted = false;
  // A fresh instance may not have created its merchant database yet. Once
  // observed, a missing or unreadable store is never a clean rollback point.
  let sawMerchantState = false;
  // A supervisor restart must not reset the one retry allowed for the
  // selected installation. Never key it by the public version alone.
  const retryUsed = (digest: string) =>
    !!database.prepare("SELECT 1 FROM protected_restart WHERE id=1 AND selection_digest=?").get(digest);
  const clearRetry = () => database.exec("DELETE FROM protected_restart WHERE id=1");
  const rollbackHold = () => {
    const state = checkApprovalRollback(config.dataDir);
    if (state !== "missing") sawMerchantState = true;
    if (state !== "clear" && !(state === "missing" && !sawMerchantState))
      return state === "unverified" || state === "missing"
        ? "UPGRADE_APPROVAL_STATE_UNVERIFIED" : "UPGRADE_APPROVAL_PENDING";
    const pin = readPin();
    // A child that could not start cannot attest to any state. Validate
    // the fallback itself against the persistent pin before admitting it.
    if (pin === null || (deviceFingerprint !== undefined && deviceFingerprint !== pin) ||
        (current && !current.dead && current.deviceProof !== pin))
      return "UPGRADE_DEVICE_AUTHORITY_UNVERIFIED";
    const dialogs = checkBuyerDialogs(config.dataDir);
    if (dialogs === "unverified") return "UPGRADE_DIALOG_STATE_UNVERIFIED";
    if (dialogs === "pending") return "UPGRADE_DIALOG_PENDING";
    const publication = checkPublicationRollback(config.dataDir);
    if (publication === "unverified") return "UPGRADE_PUBLICATION_STATE_UNVERIFIED";
    if (publication === "pending") return "UPGRADE_PUBLICATION_PENDING";
  };
  const discarding = new Set<string>();

  const latestOperation = () => readOperation(database.prepare("SELECT body FROM operations ORDER BY rowid DESC LIMIT 1").get());
  const getOperation = (id: string) => readOperation(database.prepare("SELECT body FROM operations WHERE id = ?").get(id));
  const getByKey = (key: string) => readOperation(database.prepare("SELECT body FROM operations WHERE idempotency_key = ?").get(key));
  const saveOperation = (operation: StoredOperation, change: Partial<StoredOperation>) => {
    const next = { ...operation, ...change, updatedAt: new Date().toISOString() };
    database.prepare("UPDATE operations SET body = ? WHERE id = ?").run(JSON.stringify(next), operation.id);
    return next;
  };
  const status = (operation?: StoredOperation): ManagedUpgradeStatus =>
    operation === undefined ? { runtimeVersion } : { runtimeVersion, operation: publicOperation(operation) };

  const artifactFrom = (encoded: string) => JSON.parse(encoded) as ManagedUpgradeArtifact;
  const bundleFrom = async (encoded: string | undefined): Promise<RuntimeBundle> => {
    if (encoded === undefined) return base;
    const artifact = artifactFrom(encoded);
    return { ...await artifactProvider.restore(artifact, stopSignal.signal), version: artifact.version };
  };
  function transaction(action: () => void): void {
    database.exec("BEGIN");
    try {
      action();
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }
  function saveSelection(chosen: string | undefined, prior: string | undefined): void {
    for (const [table, value] of [["selected", chosen], ["previous_selected", prior]] as const) {
      if (value === undefined) database.exec(`DELETE FROM ${table} WHERE id = 1`);
      else database.prepare(`INSERT OR REPLACE INTO ${table}(id, body) VALUES (1, ?)`).run(value);
    }
  }

  function discardKnown(encoded: string | undefined): void {
    if (encoded === undefined || artifactProvider.discard === undefined) return;
    try {
      const artifact = artifactFrom(encoded);
      const { handle } = artifact;
      if (discarding.has(handle)) return;
      const protectedSelections = [selected, previous];
      if (protectedSelections.some((pin) => pin !== undefined && artifactFrom(pin).handle === handle)) return;
      const operation = latestOperation();
      if (operation !== undefined && ACTIVE.has(operation.state) && operation.artifact?.handle === handle) return;
      discarding.add(handle);
      void Promise.resolve().then(() => artifactProvider.discard?.(artifact)).catch(() => {
        // An installation cleanup failure cannot change the running selection or receipt.
      }).finally(() => { discarding.delete(handle); });
    } catch {
      // When a persisted protection check fails, retain the artifact.
    }
  }

  let complete!: (code: number) => void;
  const finished = new Promise<number>((resolve) => { complete = resolve; });

  function stop(runtime: RuntimeProcess | undefined): Promise<void> {
    if (runtime === undefined || runtime.dead) return Promise.resolve();
    return runtime.stop ??= (async () => {
      runtime.child.kill("SIGTERM");
      if (await bounded(runtime.exited.then(() => true), shutdownMs) === true) return;
      runtime.child.kill("SIGKILL");
      if (await bounded(runtime.exited.then(() => true), 5_000) !== true) {
        throw new ManagedUpgradeError("UPGRADE_RUNTIME_STOP_FAILED");
      }
    })();
  }

  function finish(code: number): void {
    if (stopping) return;
    stopping = true;
    stopSignal.abort();
    void stop(current).then(() => complete(code), () => complete(1));
  }

  function start(bundle: RuntimeBundle): RuntimeProcess {
    if (stopping) throw new ManagedUpgradeError("UPGRADE_SUPERVISOR_STOPPING");
    const token = randomUUID();
    const child = fork(bundle.entrypoint, [], {
      cwd: base.directory,
      execArgv: [],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      env: {
        ...process.env,
        [MANAGED_RUNTIME_TOKEN_ENV]: token,
        KIWI_CLOUD_ARTIFACT_ROOT: bundle.directory,
        KIWI_CLOUD_CONFIG: config.configFile,
        KIWI_CLOUD_DATA_DIR: config.dataDir,
        KIWI_CLOUD_PROFILE: config.profilePath,
        KIWI_CLOUD_PORT: String(config.port),
        KIWI_CLOUD_BIND_HOST: config.bindHost,
        KIWI_CLOUD_PUBLIC_ORIGIN: config.publicOrigin,
        ...(config.productsFile === undefined ? {} : { KIWI_CLOUD_PRODUCTS_FILE: config.productsFile }),
      },
    });
    let foundListener!: (listener?: ListeningRuntime) => void;
    let exited!: () => void;
    const runtime: RuntimeProcess = {
      child, token, bundle, dead: false,
      listening: new Promise((resolve) => { foundListener = resolve; }),
      exited: new Promise((resolve) => { exited = resolve; }),
    };
    current = runtime;

    const markDead = () => {
      runtime.dead = true;
      foundListener();
      runtime.reportReady?.(false);
      runtime.activation?.complete(false);
      exited();
      onRuntimeLost(runtime);
    };
    child.once("exit", markDead);
    child.once("disconnect", () => {
      runtime.activation?.complete(false);
      onRuntimeLost(runtime);
    });
    child.on("error", () => { if (child.pid === undefined) markDead(); });
    child.on("message", (value: unknown) => {
      if (current !== runtime || stopping || runtime.dead) return;
      const message = readManagedRuntimeMessage(value, token);
      if (message?.kind === "listening") foundListener(message);
      if (message?.kind === "probed" && runtime.probeId === message.id) {
        runtime.reportReady?.(message.ready === true);
      }
      if (message?.kind === "activated" && runtime.activation?.id === message.id) {
        runtime.activation?.complete(true);
      }
      if (message?.kind === "request") serve(runtime, message);
    });
    return runtime;
  }

  async function boot(bundle: RuntimeBundle, mustBeReady: boolean, mayBindIdentity = false, original = false): Promise<void> {
    checkBundle(bundle);
    const runtime = start(bundle);
    runtime.original = original;
    const deadline = Date.now() + startupMs;
    const running = await bounded(runtime.listening, startupMs, stopSignal.signal);
    if (running?.version !== bundle.version || runtime.dead) throw new ManagedUpgradeError("UPGRADE_RUNTIME_VERSION_UNCONFIRMED");
    if (typeof running.identity !== "string" || !IDENTITY.test(running.identity)) {
      throw new ManagedUpgradeError("UPGRADE_RUNTIME_IDENTITY_UNCONFIRMED");
    }
    if (fingerprint === undefined && mayBindIdentity) {
      database.prepare("INSERT INTO merchant_identity(id, fingerprint) VALUES (1, ?)").run(running.identity);
      fingerprint = running.identity;
    }
    if (running.identity !== fingerprint) throw new ManagedUpgradeError("UPGRADE_RUNTIME_IDENTITY_MISMATCH");
    runtime.deviceProof = running.deviceProof;
    checkLoadedDevice(runtime);
    if (mustBeReady) {
      while (!stopping && !runtime.dead && Date.now() < deadline) {
        const ready = new Promise<boolean>((resolve) => { runtime.reportReady = resolve; });
        runtime.probeId = randomUUID();
        send(runtime, { kind: "probe", id: runtime.probeId });
        const reported = await bounded(ready, Math.min(15_000, Math.max(1, deadline - Date.now())), stopSignal.signal);
        runtime.reportReady = undefined;
        runtime.probeId = undefined;
        if (reported && !runtime.dead && !stopping) {
          checkLoadedDevice(runtime);
          return;
        }
        if (!stopping && !runtime.dead) await delay(250);
      }
      throw new ManagedUpgradeError("UPGRADE_CANDIDATE_NOT_READY");
    }
  }

  async function openIngress(): Promise<void> {
    const runtime = current;
    if (runtime === undefined || runtime.dead || !runtime.child.connected) {
      throw new ManagedUpgradeError("UPGRADE_RUNTIME_ACTIVATION_FAILED");
    }
    checkLoadedDevice(runtime);
    const id = randomUUID();
    const confirmation = new Promise<boolean>((complete) => { runtime.activation = { id, complete }; });
    send(runtime, { kind: "activate", id });
    const activated = await bounded(confirmation, Math.min(startupMs, 10_000), stopSignal.signal);
    runtime.activation = undefined;
    if (!activated || runtime.dead || !runtime.child.connected) {
      throw new ManagedUpgradeError("UPGRADE_RUNTIME_ACTIVATION_FAILED");
    }
  }

  function onRuntimeLost(runtime: RuntimeProcess): void {
    if (current !== runtime || stopping || switching) return;
    if (selected === undefined) return finish(1);
    switching = true;
    void recoverRuntime(true).catch(() => finish(1));
  }

  async function recoverRuntime(skipSelected: boolean): Promise<void> {
    const interrupted = latestOperation();
    const original = selected;
    const failed: string[] = [];
    const candidates = [...new Set([selected, previous, undefined])];
    for (const encoded of candidates) {
      if (stopping) return;
      if (encoded !== undefined && encoded === original && skipSelected) {
        await stop(current);
        const hold = rollbackHold();
        const digest = createHash("sha256").update(encoded).digest("hex");
        const repeated = retryUsed(digest);
        if (!hold && (deviceFingerprint === undefined || repeated)) {
          failed.push(encoded);
          continue;
        }
        // Pending work rules out an older version even when the retry
        // is spent. Persist before boot to survive an interrupted retry.
        if (repeated) throw new ManagedUpgradeError(hold ?? "UPGRADE_RESTART_EXHAUSTED");
        database.prepare("INSERT OR REPLACE INTO protected_restart(id,selection_digest) VALUES(1,?)").run(digest);
      }
      const fellBack = encoded !== original;
      try {
        const bundle = await bundleFrom(encoded);
        if (stopping) return;
        const hold = fellBack ? rollbackHold() : undefined;
        if (hold) throw new ManagedUpgradeError(hold);
        await boot(bundle, false, encoded === undefined, !fellBack && interrupted?.state !== "applying");
        if (stopping) return;
        if (encoded !== selected) {
          transaction(() => {
            saveSelection(encoded, undefined);
            clearRetry();
            for (const rejected of failed) {
              let handle: string | undefined;
              try { handle = artifactFrom(rejected)?.handle; } catch { /* No intact receipt ID to match. */ }
              if (handle === undefined) continue;
              const committed = readOperation(database.prepare(
                "SELECT body FROM operations WHERE json_extract(body, '$.state') = 'succeeded' AND json_extract(body, '$.artifact.handle') = ? ORDER BY rowid DESC LIMIT 1",
              ).get(handle));
              if (committed !== undefined) {
                saveOperation(committed, { state: "rolled_back", code: "UPGRADE_SELECTED_RUNTIME_UNAVAILABLE" });
              }
            }
          });
          selected = encoded;
          previous = undefined;
        }
        runtimeVersion = bundle.version;
        await openIngress();
      } catch (error) {
        if (stopping) return;
        await stop(current);
        if (encoded === undefined) throw error;
        failed.push(encoded);
        continue;
      }
      if (stopping) return;
      if (interrupted?.state === "applying") {
        const committed = interrupted.artifact !== undefined &&
          selected !== undefined && interrupted.artifact.handle === artifactFrom(selected).handle;
        transaction(() => {
          if (committed) clearRetry();
          saveOperation(interrupted, committed ? { state: "succeeded" } : {
            state: "rolled_back", code: fellBack ? "UPGRADE_SELECTED_RUNTIME_UNAVAILABLE" : "UPGRADE_APPLICATION_INTERRUPTED",
          });
        });
      } else if (interrupted?.state === "preparing" || (fellBack && interrupted?.state === "prepared")) {
        saveOperation(interrupted, { state: "failed", code: "UPGRADE_PREPARATION_INTERRUPTED" });
      }
      for (const rejected of failed) discardKnown(rejected);
      switching = false;
      return;
    }
  }

  async function prepare(operation: StoredOperation): Promise<void> {
    try {
      const artifact = await artifactProvider.resolveLatest(operation.fromVersion, stopSignal.signal);
      if (!stopping && getOperation(operation.id)?.state === "preparing") {
        if (artifact === undefined || artifact.version === operation.fromVersion) {
          saveOperation(operation, { state: "already_current" });
        } else if (discarding.has(artifact.handle)) {
          saveOperation(operation, { state: "failed", code: "UPGRADE_ARTIFACT_UNAVAILABLE" });
        } else {
          saveOperation(operation, { artifact, state: "prepared", toVersion: artifact.version });
        }
      }
    } catch (error) {
      if (!stopping && getOperation(operation.id)?.state === "preparing") {
        saveOperation(operation, { state: "failed", code: stableCode(error, "UPGRADE_PREPARATION_FAILED") });
      }
    }
  }

  async function apply(operation: StoredOperation): Promise<void> {
    let attemptedStop = false;
    try {
      await delay(switchDelayMs, undefined, { signal: stopSignal.signal });
      if (operation.artifact === undefined) throw new ManagedUpgradeError("UPGRADE_ARTIFACT_MISSING");
      const artifact = operation.artifact;
      const candidate = { ...await artifactProvider.restore(artifact, stopSignal.signal), version: artifact.version };
      const old = await bundleFrom(selected);
      const oldSelection = selected;
      const oldPrevious = previous;
      if (stopping) return;
      const hold = rollbackHold();
      if (hold) throw new ManagedUpgradeError(hold);
      // Reject an incompatible target before taking the serving instance down.
      checkBundle(candidate);
      checkBundle(old);
      attemptedStop = true;
      await stop(current);
      if (stopping) return;
      try {
        // An owner can submit a decision between the initial check and
        // shutdown. Keep the original program when that happens.
        const afterStop = rollbackHold();
        if (afterStop) throw new ManagedUpgradeError(afterStop);
        await boot(candidate, true);
        if (stopping) return;
        const next = JSON.stringify(artifact);
        transaction(() => saveSelection(next, oldSelection));
        selected = next;
        previous = oldSelection;
        runtimeVersion = artifact.version;
        await openIngress();
        if (!stopping) {
          transaction(() => {
            saveOperation(operation, { state: "succeeded" });
            clearRetry();
          });
          discardKnown(oldPrevious);
        }
      } catch (error) {
        if (stopping) return;
        await stop(current);
        if (stopping) return;
        // The child enables ingress before sending its activation ack.
        // On a lost ack or ledger failure it can already have accepted work.
        // Keep its durable selection and require a fresh ack, with the same
        // rollback checks as crash recovery, before considering an older build.
        if (selected !== oldSelection && rollbackHold()) {
          await recoverRuntime(false);
          return;
        }
        if (selected !== oldSelection) {
          transaction(() => saveSelection(oldSelection, oldPrevious));
          selected = oldSelection;
          previous = oldPrevious;
        }
        await boot(old, false, false, true);
        runtimeVersion = old.version;
        await openIngress();
        if (!stopping) {
          saveOperation(operation, { state: "rolled_back", code: stableCode(error, "UPGRADE_CANDIDATE_FAILED") });
          discardKnown(JSON.stringify(artifact));
        }
      }
    } catch (error) {
      if (stopping) return;
      if (attemptedStop || current?.dead) {
        finish(1);
      } else {
        try { saveOperation(operation, { state: "failed", code: stableCode(error, "UPGRADE_APPLY_FAILED") }); }
        catch { controlFaulted = true; }
      }
    } finally {
      switching = false;
    }
  }

  function serve(runtime: RuntimeProcess, message: Extract<ManagedRuntimeMessage, { kind: "request" }>): void {
    if (typeof message.id !== "string" || !OPERATION_ID.test(message.id)) return;
    const reply = (value: ManagedUpgradeStatus) => send(runtime, { kind: "response", id: message.id, status: value });
    try {
      if (controlFaulted) throw new ManagedUpgradeError("UPGRADE_UNAVAILABLE");
      const request = parseRequest(message.request);
      if (request.method === "status" && request.argument === undefined) return reply(status(latestOperation()));
      if (request.method === "prepare") {
        const replay = getByKey(request.argument);
        if (replay !== undefined) return reply(status(replay));
        const latest = latestOperation();
        if (switching || (latest !== undefined && ACTIVE.has(latest.state))) throw new ManagedUpgradeError("UPGRADE_BUSY");
        const time = new Date().toISOString();
        const operation: StoredOperation = {
          id: randomUUID(), state: "preparing", fromVersion: runtimeVersion, createdAt: time, updatedAt: time,
        };
        database.prepare("INSERT INTO operations(id, idempotency_key, body) VALUES (?, ?, ?)")
          .run(operation.id, request.argument, JSON.stringify(operation));
        reply(status(operation));
        void prepare(operation).catch(() => { controlFaulted = true; });
        return;
      }
      const operation = getOperation(request.argument!);
      if (operation === undefined) throw new ManagedUpgradeError("OPERATION_NOT_FOUND");
      if (request.method === "status" || ["applying", "succeeded", "rolled_back", "failed", "already_current"].includes(operation.state)) {
        return reply(status(operation));
      }
      if (switching) throw new ManagedUpgradeError("UPGRADE_BUSY");
      if (operation.state !== "prepared") throw new ManagedUpgradeError("OPERATION_NOT_PREPARED");
      const hold = rollbackHold();
      if (hold) throw new ManagedUpgradeError(hold);
      const applying = saveOperation(operation, { state: "applying" });
      switching = true;
      reply(status(applying));
      void apply(applying).catch(() => finish(1));
    } catch (error) {
      const code = error instanceof ManagedUpgradeError ? error.code : "UPGRADE_UNAVAILABLE";
      send(runtime, { kind: "response", id: message.id, code });
    }
  }

  const shutdown = () => finish(0);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    if (fingerprint === undefined && selected !== undefined) {
      // Older journals can contain a selection without an identity. Only a trusted base can bind it.
      const hold = rollbackHold();
      if (hold) throw new ManagedUpgradeError(hold);
      await boot(base, false, true);
      await stop(current);
    }
    await recoverRuntime(false);
  } catch (error) {
    if (!stopping) {
      process.stderr.write(`[kiwi-cloud] 受控运行时启动失败（${stableCode(error, "UPGRADE_RUNTIME_STARTUP_FAILED")}）。\n`);
      finish(1);
    }
  }
  try {
    return await finished;
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  }
}

async function bounded<T>(work: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T | undefined> {
  const timer = new AbortController();
  try {
    const timeout = delay(timeoutMs, undefined, {
      signal: signal === undefined ? timer.signal : AbortSignal.any([timer.signal, signal]),
    }).catch(() => undefined);
    return await Promise.race([work, timeout]);
  } finally {
    timer.abort();
  }
}
