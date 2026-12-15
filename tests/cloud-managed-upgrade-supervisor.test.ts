import { createHash } from "node:crypto";
import { deviceAuthority } from "../src/cloud/device-authority.js";
import { DEVICE_PROTOCOL } from "../src/cloud/device-continuity.js";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ManagedUpgradeStatus } from "../src/cloud/managed-upgrade/ipc.js";

let workspace: string;
const parents = new Set<ChildProcess>();

async function stop(parent: ChildProcess, signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
  if (parent.exitCode !== null || parent.signalCode !== null) return;
  const exited = once(parent, "exit");
  parent.kill(signal);
  await exited;
}

beforeAll(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), "kiwi-managed-supervisor-test-"));
  await build({
    entryPoints: {
      supervisor: "src/cloud/managed-upgrade/supervisor.ts",
      ipc: "src/cloud/managed-upgrade/ipc.ts",
    },
    outdir: workspace,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "node",
  });
  await writeFile(path.join(workspace, "parent.mjs"), `
    import path from "node:path";
    import { unlink, writeFile } from "node:fs/promises";
    import { runManagedSupervisor } from "./supervisor.mjs";
    const root = process.env.TEST_ROOT;
    const bundle = (version) => ({ version, directory: path.join(root, version+"-program"), entrypoint: path.join(root, version + ".mjs") });
    const code = await runManagedSupervisor({
      config: {
        ownedRuntime: "off", dataDir: root, configFile: path.join(root, "persistent.config.json"),
        profilePath: path.join(root, "persistent.profile"), productsFile: path.join(root, "persistent.products"),
        port: Number(process.env.TEST_PORT), bindHost: "127.0.0.1", publicOrigin: "https://upgrade.app.workbuddy.host",
      },
      base: bundle("1.0.0"),
      artifactProvider: {
        async resolveLatest() {
          const target = process.env.TEST_CANDIDATE;
          return target === "" ? undefined : { version: target, handle: target, integrity: "test", sourceCommit: "test" };
        },
        async restore(artifact) {
          if (artifact.handle !== artifact.version) throw new Error("bad artifact");
          if (process.env.TEST_REJECT_CANDIDATE === "1") throw new Error("MANAGED_UPGRADE_PROTOCOL_UNSUPPORTED");
          return bundle(artifact.version);
        },
        async discard(artifact) {
          if (!process.env.TEST_DISCARD) return;
          await writeFile(path.join(root, artifact.handle + ".discarded"), artifact.handle);
          if (artifact.handle === "4.0.0") throw new Error("simulated discard failure");
          await unlink(bundle(artifact.version).entrypoint);
        },
      },
      timing: { startupMs: Number(process.env.TEST_STARTUP_MS ?? 1200), shutdownMs: 350, switchDelayMs: 150 },
    }).catch(error => { console.error(error.code ?? error.message); return 1; });
    process.exitCode = code;
  `);
});

afterAll(async () => {
  await Promise.all([...parents].map((parent) => stop(parent)));
  if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
});

async function createScenario() {
  const root = await mkdtemp(path.join(workspace, "instance-"));
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => {
    reservation.once("error", reject);
    reservation.listen(0, "127.0.0.1", resolve);
  });
  const address = reservation.address();
  if (address === null || typeof address === "string") throw new Error("TCP reservation failed");
  const port = address.port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  async function addBundle(version: string, opts: { changeReceiver?: boolean; deviceProof?: string | null; ready?: boolean; reportsVersion?: string; hangs?: boolean; dropActivationAck?: boolean; loseFirstAck?: boolean; identity?: string; publishOnStop?: boolean; dialogOnStop?: boolean } = {}) {
    await mkdir(path.join(root,version+"-program"),{recursive:true});
    await writeFile(path.join(root, version + ".mjs"), `
      import { createServer } from "node:http";
      import { attachManagedRuntime, guardManagedRuntimeChild, isManagedRuntimeTrafficEnabled, managedUpgradeClient, whenManagedRuntimeActive } from "../ipc.mjs";
      import { existsSync, writeFileSync } from "node:fs";
      import path from "node:path";
import { DatabaseSync } from "node:sqlite";
      await guardManagedRuntimeChild(process.env.KIWI_CLOUD_DATA_DIR);
      const client = managedUpgradeClient();
      const version = ${JSON.stringify(version)};
      if (${Boolean(opts.dropActivationAck)} || (${Boolean(opts.loseFirstAck)} &&
          !existsSync(path.join(process.env.KIWI_CLOUD_DATA_DIR, version + ".activated")))) {
        const original = process.send.bind(process);
        process.send = (message, ...args) => message?.kind === 'activated' ? false : original(message, ...args);
      }
      whenManagedRuntimeActive(() => writeFileSync(path.join(process.env.KIWI_CLOUD_DATA_DIR, version + ".activated"), version));
      const server = createServer(async (req, res) => {
        if (!isManagedRuntimeTrafficEnabled()) {
          res.statusCode = 503;
          res.end(JSON.stringify({ code: "UPGRADE_RETRY" }));
          return;
        }
        try {
          const url = new URL(req.url, "http://test");
          const arg = url.searchParams.get("arg") ?? undefined;
          const method = url.pathname.slice(1);
          if (method === "crash") {
            res.end(JSON.stringify({ stopping: true }));
            setTimeout(() => process.exit(11), 10);
            return;
          }
          const value = method === "identity"
            ? { version, pid: process.pid, config: process.env.KIWI_CLOUD_CONFIG, profile: process.env.KIWI_CLOUD_PROFILE,
                data: process.env.KIWI_CLOUD_DATA_DIR, products: process.env.KIWI_CLOUD_PRODUCTS_FILE }
            : await client[method](arg);
          res.end(JSON.stringify(value));
        } catch (error) {
          res.statusCode = 500;
          res.end(JSON.stringify({ code: error.code }));
        }
      });
      await new Promise((resolve) => server.listen(Number(process.env.KIWI_CLOUD_PORT), "127.0.0.1", resolve));
      writeFileSync(path.join(process.env.KIWI_CLOUD_DATA_DIR, version + ".listening"), version);
      const shutdown = () => {
        if (${Boolean(opts.dialogOnStop)}) {
          writeFileSync(path.join(process.env.KIWI_CLOUD_DATA_DIR, "a2a", "idempotency", "inflight-test.json"), "busy", {mode:0o600});
        }
        if (${Boolean(opts.publishOnStop)}) {
          const op = "d".repeat(64);
          writeFileSync(path.join(process.env.KIWI_CLOUD_DATA_DIR, "excel-publications", op + ".json"),
            JSON.stringify({operation:op, scope:"a".repeat(64), target:"sha256:"+"b".repeat(64),
              rows:[{row:2,sku:"test"}]}), {mode:0o600});
        }
        if (!${Boolean(opts.hangs)}) server.close(() => process.exit(0));
      };
      process.on("SIGTERM", shutdown);
      attachManagedRuntime({
        version: ${JSON.stringify(opts.reportsVersion ?? version)},
        identity: ${JSON.stringify(opts.identity ?? "a".repeat(64))},
        deviceProof: ${JSON.stringify(opts.deviceProof)},
        readiness: async () => {
          if (${Boolean(opts.changeReceiver)}) writeFileSync(path.join(process.env.KIWI_CLOUD_ARTIFACT_ROOT,"app/cloud/receive-device-decision.js"),"// changed during readiness");
          return ${opts.ready ?? true};
        },
        shutdown,
      });
    `);
  }

  function launch(candidate: string, startupMs?: number, rejectCandidate = false, discard = false): ChildProcess {
    const child = spawn(process.execPath, [path.join(workspace, "parent.mjs")], {
      env: {
        ...process.env, TEST_ROOT: root, TEST_PORT: String(port), TEST_CANDIDATE: candidate, TEST_REJECT_CANDIDATE: rejectCandidate ? "1" : "0",
        ...(startupMs === undefined ? {} : { TEST_STARTUP_MS: String(startupMs) }),
        ...(discard ? { TEST_DISCARD: "1" } : {}),
      },
      stdio: "ignore",
    });
    parents.add(child);
    child.once("exit", () => parents.delete(child));
    return child;
  }

  async function request(method: string, argument?: string) {
    const url = new URL(method, `http://127.0.0.1:${port}`);
    if (argument !== undefined) url.searchParams.set("arg", argument);
    const response = await fetch(url, { signal: AbortSignal.timeout(750) });
    return response.json();
  }

  async function waitFor<T>(check: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
    for (let attempt = 0; attempt < 125; attempt++) {
      try {
        const result = await check();
        if (matches(result)) return result;
      } catch { /* The port is expected to be closed during a handoff. */ }
      await delay(40);
    }
    throw new Error("Managed runtime did not reach expected state");
  }

  const status = (id?: string) => request("status", id) as Promise<ManagedUpgradeStatus>;
  async function prepare(key = "operation-key", currentVersion = "1.0.0"): Promise<string> {
    await waitFor(() => status(), (value) => value.runtimeVersion === currentVersion);
    const { operation } = await request("prepare", key) as ManagedUpgradeStatus;
    expect(operation?.state).toBe("preparing");
    const id = operation!.id;
    await waitFor(() => status(id), (value) => value.operation?.state === "prepared");
    return id;
  }

  return { root, port, addBundle, launch, request, waitFor, status, prepare };
}

describe("cloud managed upgrade supervisor", () => {
  it("pins a prepared artifact, fences a second parent, and preserves the runtime and receipt on restart", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0", { hangs: true });
    await instance.addBundle("2.0.0");
    const parent = instance.launch("2.0.0");
    const id = await instance.prepare();
    const duplicate = instance.launch("2.0.0");
    const [exitCode] = await once(duplicate, "exit");
    expect(exitCode).toBe(1);
    expect(await instance.request("prepare", "different-key")).toEqual({ code: "UPGRADE_BUSY" });
    const requested = await instance.request("apply", id) as ManagedUpgradeStatus;
    expect(requested.operation).toMatchObject({ id, state: "applying", fromVersion: "1.0.0", toVersion: "2.0.0" });
    const replay = await instance.request("prepare", "operation-key") as ManagedUpgradeStatus;
    expect(replay.operation?.id).toBe(id);
    const completed = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "succeeded");
    expect(completed.runtimeVersion).toBe("2.0.0");
    expect(await instance.request("identity")).toEqual({
      version: "2.0.0", pid: expect.any(Number), config: path.join(instance.root, "persistent.config.json"),
      profile: path.join(instance.root, "persistent.profile"), data: instance.root,
      products: path.join(instance.root, "persistent.products"),
    });
    await stop(parent);
    instance.launch("3.0.0");
    const afterRestart = await instance.waitFor(() => instance.status(id), (value) => value.runtimeVersion === "2.0.0");
    expect(afterRestart).toEqual(completed);
    expect(await instance.request("apply", id)).toEqual(completed);
  }, 12_000);

  it.each([
    [{ ready: false }, "UPGRADE_CANDIDATE_NOT_READY"],
    [{ reportsVersion: "1.0.0" }, "UPGRADE_RUNTIME_VERSION_UNCONFIRMED"],
    [{ identity: "b".repeat(64) }, "UPGRADE_RUNTIME_IDENTITY_MISMATCH"],
  ] as const)("automatically rolls back a candidate that fails child-owned readiness, version, or identity checks", async (opts, code) => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    await instance.addBundle("2.0.0", opts);
    const parent = instance.launch("2.0.0");
    const id = await instance.prepare();
    await instance.request("apply", id);
    const state = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "rolled_back");
    expect(state).toMatchObject({ runtimeVersion: "1.0.0", operation: { id, code } });
    await stop(parent);
  }, 12_000);

  it("leaves the original process running when the prepared artifact fails revalidation", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    const parent = instance.launch("2.0.0", undefined, true);
    const id = await instance.prepare();
    expect(await instance.request("apply", "/untrusted/runtime.js")).toEqual({ code: "INVALID_UPGRADE_REQUEST" });
    const identity = await instance.request("identity");
    await instance.request("apply", id);
    const state = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "failed");
    expect(state).toMatchObject({
      runtimeVersion: "1.0.0", operation: { id, code: "MANAGED_UPGRADE_PROTOCOL_UNSUPPORTED" },
    });
    expect(await instance.request("identity")).toEqual(identity);
    await stop(parent);
  }, 12_000);

  it("rejects an unrelated process listening on the configured port", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    const unrelated = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        unrelated.once("error", reject);
        unrelated.listen(instance.port, "127.0.0.1", resolve);
      });
      const parent = instance.launch("");
      const [exitCode] = await once(parent, "exit");
      expect(exitCode).toBe(1);
      expect(unrelated.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => unrelated.close(() => resolve()));
    }
  }, 12_000);

  it("never rebinds the persistent merchant fingerprint from a changed base on restart", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    const parent = instance.launch("");
    const accepted = await instance.waitFor(() => instance.status(), (value) => value.runtimeVersion === "1.0.0");
    expect(accepted).toEqual({ runtimeVersion: "1.0.0" });
    await stop(parent);
    await instance.addBundle("1.0.0", { identity: "b".repeat(64) });
    const changedBase = instance.launch("");
    expect((await once(changedBase, "exit"))[0]).toBe(1);
    const db = new DatabaseSync(path.join(instance.root, "managed-upgrade", "state.sqlite"));
    try {
      expect(db.prepare("SELECT fingerprint FROM merchant_identity WHERE id = 1").get()?.fingerprint).toBe("a".repeat(64));
    } finally {
      db.close();
    }
  }, 12_000);

  it("falls back permanently to the base when the selected bundle is missing on restart", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    await instance.addBundle("2.0.0");
    let parent = instance.launch("2.0.0");
    const id = await instance.prepare();
    await instance.request("apply", id);
    await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "succeeded");
    expect(await readFile(path.join(instance.root, "2.0.0.activated"), "utf8")).toBe("2.0.0");
    await stop(parent);
    await unlink(path.join(instance.root, "2.0.0.mjs"));
    parent = instance.launch("3.0.0");
    const restored = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "rolled_back");
    expect(restored).toMatchObject({
      runtimeVersion: "1.0.0", operation: { id, code: "UPGRADE_SELECTED_RUNTIME_UNAVAILABLE" },
    });
    await stop(parent);
    await instance.addBundle("2.0.0");
    instance.launch("3.0.0");
    expect(await instance.waitFor(() => instance.status(id), (value) => value.runtimeVersion === "1.0.0")).toEqual(restored);
  }, 12_000);

  it("keeps the parent running and recovers the last known good release after the selected runtime exits", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    await instance.addBundle("2.0.0");
    await instance.addBundle("3.0.0");
    let parent = instance.launch("2.0.0");
    const first = await instance.prepare();
    await instance.request("apply", first);
    await instance.waitFor(() => instance.status(first), (value) => value.operation?.state === "succeeded");
    await stop(parent);
    parent = instance.launch("3.0.0");
    const second = await instance.prepare("second-key", "2.0.0");
    await instance.request("apply", second);
    await instance.waitFor(() => instance.status(second), (value) => value.operation?.state === "succeeded");
    expect(await instance.request("crash")).toEqual({ stopping: true });
    const restored = await instance.waitFor(() => instance.status(second), (value) => value.operation?.state === "rolled_back");
    expect(restored).toMatchObject({
      runtimeVersion: "2.0.0", operation: { id: second, code: "UPGRADE_SELECTED_RUNTIME_UNAVAILABLE" },
    });
    expect((await instance.status(first)).operation?.state).toBe("succeeded");
    expect(parent.exitCode).toBeNull();
    await stop(parent);
  }, 12_000);

  it("after three upgrades removes only the retired release and preserves the known-good rollback", async () => {
    const instance = await createScenario();
    for (const version of ["1.0.0", "2.0.0", "3.0.0", "4.0.0"]) await instance.addBundle(version);
    let parent;
    let previousVersion = "1.0.0";
    let id = "";
    for (const target of ["2.0.0", "3.0.0", "4.0.0"]) {
      if (parent !== undefined) await stop(parent);
      parent = instance.launch(target, undefined, false, true);
      id = await instance.prepare("promote-" + target, previousVersion);
      await instance.request("apply", id);
      await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "succeeded");
      previousVersion = target;
    }
    await instance.waitFor(() => readFile(path.join(instance.root, "2.0.0.discarded"), "utf8"), (value) => value === "2.0.0");
    await instance.waitFor(
      () => readFile(path.join(instance.root, "2.0.0.mjs"), "utf8").then(() => false, () => true),
      Boolean,
    );
    for (const version of ["1.0.0", "3.0.0", "4.0.0"]) {
      await expect(readFile(path.join(instance.root, version + ".mjs"), "utf8")).resolves.toEqual(expect.any(String));
    }
    expect(await instance.request("crash")).toEqual({ stopping: true });
    const restored = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "rolled_back");
    expect(restored.runtimeVersion).toBe("3.0.0");
    await instance.waitFor(() => readFile(path.join(instance.root, "4.0.0.discarded"), "utf8"), (value) => value === "4.0.0");
    expect(await instance.status(id)).toEqual(restored);
    expect(parent?.exitCode).toBeNull();
  }, 12_000);

  it("never reports success when the candidate has not acknowledged activation", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    await instance.addBundle("2.0.0", { dropActivationAck: true });
    const parent = instance.launch("2.0.0");
    const id = await instance.prepare();
    await instance.request("apply", id);
    const restored = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "rolled_back");
    expect(restored).toMatchObject({
      runtimeVersion: "1.0.0", operation: { id, code: "UPGRADE_RUNTIME_ACTIVATION_FAILED" },
    });
    await stop(parent);
  }, 12_000);

  it("completes an applied selection on restart only after receiving a fresh activation acknowledgment", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    await instance.addBundle("2.0.0", { dropActivationAck: true });
    const parent = instance.launch("2.0.0", 8_000);
    const id = await instance.prepare();
    await instance.request("apply", id);
    const unconfirmed = await instance.waitFor(
      () => instance.status(id),
      (value) => value.runtimeVersion === "2.0.0",
    );
    expect(unconfirmed.operation?.state).toBe("applying");
    await stop(parent, "SIGKILL");
    await instance.addBundle("2.0.0");
    instance.launch("3.0.0");
    const recovered = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "succeeded");
    expect(recovered).toMatchObject({ runtimeVersion: "2.0.0", operation: { id } });
  }, 12_000);

  it("keeps the same business process when preparation cannot write the operation ledger", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    const parent = instance.launch("2.0.0");
    const before = await instance.waitFor(
      () => instance.request("identity") as Promise<{ version: string; pid: number }>,
      (value) => value.version === "1.0.0",
    );
    const database = new DatabaseSync(path.join(instance.root, "managed-upgrade", "state.sqlite"));
    try {
      database.exec(`
        CREATE TRIGGER block_operation_update BEFORE UPDATE ON operations
        BEGIN SELECT RAISE(FAIL, 'simulated storage failure'); END;
      `);
    } finally {
      database.close();
    }
    const accepted = await instance.request("prepare", "storage-failure") as ManagedUpgradeStatus;
    expect(accepted.operation?.state).toBe("preparing");
    const unavailable = await instance.waitFor(
      () => instance.request("prepare", "new-operation") as Promise<{ code: string }>,
      (value) => value.code === "UPGRADE_UNAVAILABLE",
    );
    expect(unavailable.code).toBe("UPGRADE_UNAVAILABLE");
    expect(await instance.request("identity")).toEqual(before);
    await stop(parent);
  }, 12_000);

  it("recovers the previous selection when the parent dies after persisting apply", async () => {
    const instance = await createScenario();
    await instance.addBundle("1.0.0");
    await instance.addBundle("2.0.0", { ready: false });
    const parent = instance.launch("2.0.0", 8_000);
    const id = await instance.prepare();
    await instance.request("apply", id);
    await instance.waitFor(() => readFile(path.join(instance.root, "2.0.0.listening"), "utf8"), (value) => value === "2.0.0");
    expect(await instance.request("identity")).toEqual({ code: "UPGRADE_RETRY" });
    await stop(parent, "SIGKILL");
    instance.launch("3.0.0");
    const recovered = await instance.waitFor(() => instance.status(id), (value) => value.operation?.state === "rolled_back");
    expect(recovered).toMatchObject({
      runtimeVersion: "1.0.0", operation: { id, code: "UPGRADE_APPLICATION_INTERRUPTED" },
    });
  }, 12_000);
});

it("preserves a prepared release while signing and avoids booting an older release over a pending operation",async()=>{
 const instance=await createScenario();
 await instance.addBundle("1.0.0");await instance.addBundle("2.0.0");
 const parent=instance.launch("2.0.0");
 const db=new DatabaseSync(path.join(instance.root,"state.sqlite"));
 try{
   const id=await instance.prepare();
   expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_APPROVAL_STATE_UNVERIFIED"});
   db.exec(`CREATE TABLE action_candidates(status TEXT,expires_at TEXT);
   CREATE TABLE workbench_webauthn_registrations(used_at TEXT,expires_at TEXT);
   CREATE TABLE workbench_confirmation_requests(merchant_id TEXT,candidate_id TEXT,approval_generation INTEGER,consumed_at TEXT,expires_at TEXT);
   CREATE TABLE workbench_approval_decisions(merchant_id TEXT,candidate_id TEXT,approval_generation INTEGER);
   CREATE TABLE workbench_approval_outbox(status TEXT);
   CREATE TABLE workbench_approval_operations(status TEXT);
   CREATE TABLE merchant_management_operations(status TEXT);
   CREATE TABLE workbench_reconciliation_jobs(status TEXT);
   INSERT INTO action_candidates VALUES('pending_approval','2099-01-01T00:00:00Z');`);
   expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_APPROVAL_PENDING"});
   expect((await instance.status(id)).operation?.state).toBe("prepared");
   db.exec("UPDATE action_candidates SET status='rejected'");
   db.exec(`CREATE TABLE workbench_device_operations(kind TEXT,expires_at TEXT,completed_at TEXT);
     INSERT INTO workbench_device_operations VALUES('recovery','2099-01-01T00:00:00Z',NULL);`);
   expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_APPROVAL_PENDING"});
   expect((await instance.status(id)).operation?.state).toBe("prepared");
   db.exec("UPDATE workbench_device_operations SET completed_at='2026-01-01T00:00:00Z'");
   await instance.request("apply",id);
   await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="succeeded");
   const identity=()=>instance.request("identity") as Promise<{pid:number;version:string}>;
   const before=await identity();
   db.exec("INSERT INTO workbench_approval_operations VALUES('unknown')");
   await instance.request("crash");
   const after=await instance.waitFor(identity,v=>Number.isSafeInteger(v.pid)&&v.pid!==before.pid);
   expect(after.version).toBe("2.0.0");
   expect((await instance.status(id)).operation?.state).toBe("succeeded");
   expect(db.prepare("SELECT status FROM workbench_approval_operations").get()?.status).toBe("unknown");
   db.exec("UPDATE workbench_approval_operations SET status='succeeded'");
   await instance.request("crash");
   const restored=await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="rolled_back");
   expect(restored.runtimeVersion).toBe("1.0.0");
 }finally{db.close();await stop(parent);}
},16000);

it("商品上下架回执未核实时保留原版本，进程异常只重启当前程序，办结后才可回退", async () => {
  const instance = await createScenario();
  await instance.addBundle("1.0.0");
  await instance.addBundle("2.0.0");
  const parent = instance.launch("2.0.0");
  const id = await instance.prepare();
  const dir = path.join(instance.root, "listing-operations");
  await mkdir(dir, {mode:0o700});
  const operation = "a".repeat(64);
  const file = path.join(dir, operation + ".json");
  const job = {operation,scope:"b".repeat(64),action:"withdraw",listingId:"original",after:"c".repeat(64),
    newLocal:"sha256:"+"d".repeat(64),sent:true};
  await writeFile(file, "{", {mode:0o600});
  expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_PUBLICATION_STATE_UNVERIFIED"});
  await writeFile(file, JSON.stringify(job));
  expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_PUBLICATION_PENDING"});
  expect((await instance.status(id)).operation?.state).toBe("prepared");
  expect(await readFile(file, "utf8")).toBe(JSON.stringify(job));
  const settled = JSON.stringify({...job, verified:true});
  await writeFile(file,settled);
  await instance.request("apply",id);
  await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="succeeded");
  const identity = () => instance.request("identity") as Promise<{pid:number;version:string}>;
  const before = await identity();
  const next = "e".repeat(64);
  const nextFile = path.join(dir,next+".json");
  const restore = JSON.stringify({...job,operation:next,action:"restore",sent:false});
  await writeFile(nextFile,restore,{mode:0o600});
  await instance.request("crash");
  const after = await instance.waitFor(identity,v=>Number.isSafeInteger(v.pid)&&v.pid!==before.pid);
  expect(after.version).toBe("2.0.0");
  expect(await readFile(nextFile,"utf8")).toBe(restore);
  await writeFile(nextFile,JSON.stringify({...job,operation:next,action:"restore",sent:true,verified:true}));
  await instance.request("crash");
  const restored = await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="rolled_back");
  expect(restored.runtimeVersion).toBe("1.0.0");
  expect(await readFile(file,"utf8")).toBe(settled);
  await stop(parent);
}, 15_000);

it("原进程退出时新增的 Excel 保存记录也必须在试运行前拦下",async()=>{
  const instance = await createScenario();
  await instance.addBundle("1.0.0",{publishOnStop:true});
  await instance.addBundle("2.0.0");
  await mkdir(path.join(instance.root,"excel-publications"),{mode:0o700});
  const parent=instance.launch("2.0.0");
  const id=await instance.prepare();
  await instance.request("apply",id);
  const result=await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="rolled_back");
  expect(result).toMatchObject({runtimeVersion:"1.0.0",operation:{code:"UPGRADE_PUBLICATION_PENDING"}});
  await expect(readFile(path.join(instance.root,"2.0.0.listening"))).rejects.toMatchObject({code:"ENOENT"});
  const journal=path.join(instance.root,"excel-publications","d".repeat(64)+".json");
  expect(JSON.parse(await readFile(journal,"utf8")).rows).toEqual([{row:2,sku:"test"}]);
  await stop(parent);
},12_000);

it("候选已开放接待但启动确认丢失，保留新写入的商品申请并等同版重启确认",async()=>{
  const instance=await createScenario();
  await instance.addBundle("1.0.0");
  await instance.addBundle("2.0.0",{loseFirstAck:true,publishOnStop:true});
  const dir=path.join(instance.root,"excel-publications");
  await mkdir(dir,{mode:0o700});
  const parent=instance.launch("2.0.0");
  const id=await instance.prepare();
  const oldMarker=path.join(instance.root,"1.0.0.listening");
  await unlink(oldMarker);
  await instance.request("apply",id);
  await instance.waitFor(()=>readFile(path.join(instance.root,"2.0.0.activated"),"utf8"),v=>v==="2.0.0");
  const active=await instance.status(id);
  expect(active.operation?.state).toBe("applying");
  const result=await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="succeeded");
  expect(result.runtimeVersion).toBe("2.0.0");
  expect(JSON.parse(await readFile(path.join(dir,"d".repeat(64)+".json"),"utf8")).rows)
    .toEqual([{row:2,sku:"test"}]);
  await expect(readFile(oldMarker)).rejects.toMatchObject({code:"ENOENT"});
  await stop(parent);
},12_000);

function protectStore(root:string) {
  const db=new DatabaseSync(path.join(root,"state.sqlite"));
  try {
    db.exec(`CREATE TABLE action_candidates(status TEXT,expires_at TEXT);
      CREATE TABLE workbench_webauthn_registrations(used_at TEXT,expires_at TEXT);
      CREATE TABLE workbench_confirmation_requests(merchant_id TEXT,candidate_id TEXT,approval_generation INTEGER,consumed_at TEXT,expires_at TEXT);
      CREATE TABLE workbench_approval_decisions(merchant_id TEXT,candidate_id TEXT,approval_generation INTEGER);
      CREATE TABLE workbench_approval_outbox(status TEXT);
      CREATE TABLE workbench_approval_operations(status TEXT);
      CREATE TABLE merchant_management_operations(status TEXT);
      CREATE TABLE workbench_reconciliation_jobs(status TEXT);`);
    const verifier=deviceAuthority(db,{origin:"https://upgrade.app.workbuddy.host",merchantId:"shop",actorId:"owner"},"a".repeat(64));
    return verifier!.proof()!;
  }finally{db.close();}
}

async function devicePackage(root:string,version:string){
  const dir=path.join(root,version+"-program");
  await mkdir(path.join(dir,"app/cloud/managed-upgrade"),{recursive:true});
  const digest=(s:string)=>"sha256:"+createHash("sha256").update(s).digest("hex");
  const files=[];
  for(const name of ["package.json","app/cloud/main.js","app/cloud/device-authority.js",
    "app/cloud/bootstrap.js","app/cloud/first-device.js","app/cloud/receive-device-decision.js",
    "app/cloud/device-continuity.js","app/cloud/managed-upgrade/ipc.js"]){
    const text=name==="package.json"?JSON.stringify({version,kiwiDeviceAuthorityProtocol:DEVICE_PROTOCOL}):"// fixture "+name;
    await writeFile(path.join(dir,name),text);
    files.push({path:name,sha256:digest(text),size:Buffer.byteLength(text)});
  }
  await writeFile(path.join(dir,"build-manifest.json"),JSON.stringify({
    artifact_kind:"kiwi-merchant-cloud-package",runtime_version:version,file_count:files.length,files,
    artifact_sha256:digest(files.map(f=>f.path+"\0"+f.sha256).sort().join("\n")),
  }));
  return dir;
}

it.each(["legacy","missing","changed"] as const)("签名设备店换版前拒绝不兼容候选 %s，原进程不停止",async kind=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  await s.addBundle("1.0.0",{deviceProof:proof});
  await devicePackage(s.root,"1.0.0");
  await s.addBundle("2.0.0",{deviceProof:proof});
  if(kind!=="legacy"){
    const dir=await devicePackage(s.root,"2.0.0");
    const file=path.join(dir,"app/cloud/receive-device-decision.js");
    if(kind==="missing")await unlink(file);
    else await writeFile(file,"// changed");
  }
  const parent=s.launch("2.0.0");
  try {
    const id=await s.prepare();
    const original=await s.request("identity");
    await s.request("apply",id);
    const state=await s.waitFor(()=>s.status(id),v=>v.operation?.state==="failed");
    expect(state.operation?.code).toBe("UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED");
    expect(await s.request("identity")).toEqual(original);
    await expect(readFile(path.join(s.root,"2.0.0.listening"))).rejects.toMatchObject({code:"ENOENT"});
  }finally{await stop(parent);}
},12000);

it.each([null,undefined,"b".repeat(64)])("核验方凭据未实载或不一致时拒绝激活 %s，回原程序",async deviceProof=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  await s.addBundle("1.0.0",{deviceProof:proof});
  await s.addBundle("2.0.0",{deviceProof});
  for(const version of ["1.0.0","2.0.0"])await devicePackage(s.root,version);
  const parent=s.launch("2.0.0");
  try{
    const id=await s.prepare();
    await s.request("apply",id);
    const latest=await s.waitFor(()=>s.status(id),s=>s.operation?.state==="rolled_back");
    expect(latest.runtimeVersion).toBe("1.0.0");
    expect(latest.operation?.code).toBe("UPGRADE_DEVICE_AUTHORITY_UNVERIFIED");
    await expect(readFile(path.join(s.root,"2.0.0.activated"))).rejects.toMatchObject({code:"ENOENT"});
    expect(JSON.stringify(latest)).not.toContain(proof);
  }finally{await stop(parent);}
},12000);

it("原程序核验配置丢失时允许原店保留服务，禁止换版",async()=>{
  const s=await createScenario();
  protectStore(s.root);
  await s.addBundle("1.0.0",{deviceProof:null});
  await devicePackage(s.root,"1.0.0");
  await s.addBundle("2.0.0");
  const parent=s.launch("2.0.0");
  try{
    const id=await s.prepare();
    const before=await s.request("identity");
    expect(await s.request("apply",id)).toEqual({code:"UPGRADE_DEVICE_AUTHORITY_UNVERIFIED"});
    expect(await s.request("identity")).toEqual(before);
  }finally{await stop(parent);}
},12000);

it.each([false,true])("设备核验店首次异常同版重启，再次异常只回退到可核对原核验方的程序，期间重启父进程 %s",async restartParent=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  for(const version of ["1.0.0","2.0.0"]){
    await s.addBundle(version,{deviceProof:proof});
    await devicePackage(s.root,version);
  }
  let parent=s.launch("2.0.0");
  try{
    const id=await s.prepare();
    await s.request("apply",id);
    await s.waitFor(()=>s.status(id),v=>v.operation?.state==="succeeded");
    const read=()=>s.request("identity") as Promise<{pid:number;version:string}>;
    const before=await read();
    await s.request("crash");
    const after=await s.waitFor(read,v=>Number.isSafeInteger(v.pid)&&v.pid!==before.pid);
    expect(after.version).toBe("2.0.0");
    if(restartParent){
      await stop(parent);
      parent=s.launch("");
      await s.waitFor(()=>s.status(id),v=>v.runtimeVersion==="2.0.0"&&v.operation?.state==="succeeded");
    }
    await s.request("crash");
    const rolled=await s.waitFor(()=>s.status(id),v=>v.operation?.state==="rolled_back");
    expect(rolled.runtimeVersion).toBe("1.0.0");
  }finally{await stop(parent);}
},16000);

it("候选进程自检时接收程序变化，不能提交版本或开放流量",async()=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  await s.addBundle("1.0.0",{deviceProof:proof});
  await s.addBundle("2.0.0",{deviceProof:proof,changeReceiver:true});
  for(const version of ["1.0.0","2.0.0"])await devicePackage(s.root,version);
  const parent=s.launch("2.0.0");
  try{
    const id=await s.prepare();
    await s.request("apply",id);
    const state=await s.waitFor(()=>s.status(id),v=>v.operation?.state==="rolled_back");
    expect(state.operation?.code).toBe("UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED");
    expect(state.runtimeVersion).toBe("1.0.0");
    await expect(readFile(path.join(s.root,"2.0.0.activated"))).rejects.toMatchObject({code:"ENOENT"});
  }finally{await stop(parent);}
},12000);

it("即使原商家库丢失核验记录，重启也不会把它当成未启用过的店",async()=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  await s.addBundle("1.0.0",{deviceProof:proof});
  await devicePackage(s.root,"1.0.0");
  const parent=s.launch("");
  await s.waitFor(()=>s.status(),v=>v.runtimeVersion==="1.0.0");
  await stop(parent);
  const db=new DatabaseSync(path.join(s.root,"state.sqlite"));
  try{db.exec("DROP TABLE owner_device_authorizations;DROP TABLE owner_device_authority");}finally{db.close();}
  await unlink(path.join(s.root,"1.0.0.listening"));
  const restarted=s.launch("");
  expect((await once(restarted,"exit"))[0]).toBe(1);
  await expect(readFile(path.join(s.root,"1.0.0.listening"))).rejects.toMatchObject({code:"ENOENT"});
},12000);

it.each([true,false])("主程序丢失，备用程序兼容性为 %s 时只启动可继续核验原店的版本",async compatible=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  for(const version of ["1.0.0","2.0.0"]){
    await s.addBundle(version,{deviceProof:proof});
    await devicePackage(s.root,version);
  }
  const parent=s.launch("2.0.0");
  const id=await s.prepare();
  await s.request("apply",id);
  await s.waitFor(()=>s.status(id),v=>v.operation?.state==="succeeded");
  await stop(parent);
  await unlink(path.join(s.root,"1.0.0.listening"));
  await unlink(path.join(s.root,"2.0.0.mjs"));
  if(!compatible)await unlink(path.join(s.root,"1.0.0-program/app/cloud/device-authority.js"));
  const restart=s.launch("");
  try {
    if(compatible){
      const state=await s.waitFor(()=>s.status(id),v=>v.operation?.state==="rolled_back");
      expect(state.runtimeVersion).toBe("1.0.0");
    }else{
      expect((await once(restart,"exit"))[0]).toBe(1);
      await expect(readFile(path.join(s.root,"1.0.0.listening"))).rejects.toMatchObject({code:"ENOENT"});
      const journal=new DatabaseSync(path.join(s.root,"managed-upgrade","state.sqlite"),{readOnly:true});
      try{
        const row=journal.prepare("select body from selected where id=1").get();
        expect(JSON.parse(String(row?.body)).version).toBe("2.0.0");
      }finally{journal.close();}
    }
  }finally{await stop(restart);}
},16000);

it("同版恢复后重启管理进程，仍有审批在途时第二次异常不能回到旧版",async()=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  for(const version of ["1.0.0","2.0.0"]){
    await s.addBundle(version,{deviceProof:proof});
    await devicePackage(s.root,version);
  }
  let parent=s.launch("2.0.0");
  const db=new DatabaseSync(path.join(s.root,"state.sqlite"));
  try {
    const id=await s.prepare();
    await s.request("apply",id);
    await s.waitFor(()=>s.status(id),v=>v.operation?.state==="succeeded");
    const read=()=>s.request("identity") as Promise<{pid:number; version:string}>;
    const before=await read();
    db.exec("INSERT INTO workbench_approval_operations VALUES('unknown')");
    await s.request("crash");
    const resumed=await s.waitFor(read,v=>Number.isSafeInteger(v.pid)&&v.pid!==before.pid);
    expect(resumed.version).toBe("2.0.0");
    await stop(parent);
    parent=s.launch("");
    await s.waitFor(()=>s.status(id),v=>v.runtimeVersion==="2.0.0");
    await unlink(path.join(s.root,"1.0.0.listening"));
    const closed=once(parent,"exit");
    await s.request("crash");
    expect((await closed)[0]).toBe(1);
    await expect(readFile(path.join(s.root,"1.0.0.listening"))).rejects.toMatchObject({code:"ENOENT"});
    expect(db.prepare("SELECT status FROM workbench_approval_operations").get()?.status).toBe("unknown");
    db.exec("UPDATE workbench_approval_operations SET status='succeeded'");
    parent=s.launch("");
    await s.waitFor(()=>s.status(id),v=>v.runtimeVersion==="2.0.0");
    await s.request("crash");
    const result=await s.waitFor(()=>s.status(id),v=>v.operation?.state==="rolled_back");
    expect(result.runtimeVersion).toBe("1.0.0");
  }finally{db.close();await stop(parent);}
},20000);

it("新选中版本独立计算同版恢复次数，旧版恢复记录不能消耗新版本的机会",async()=>{
  const s=await createScenario();
  const proof=protectStore(s.root);
  for(const version of ["1.0.0","2.0.0","3.0.0"]){
    await s.addBundle(version,{deviceProof:proof});
    await devicePackage(s.root,version);
  }
  const read=()=>s.request("identity") as Promise<{pid:number; version:string}>;
  for(const [from,to] of [["1.0.0","2.0.0"],["2.0.0","3.0.0"]] as const){
    const parent=s.launch(to);
    try{
      const id=await s.prepare("advance-"+to,from);
      await s.request("apply",id);
      await s.waitFor(()=>s.status(id),v=>v.operation?.state==="succeeded");
      const before=await read();
      await s.request("crash");
      const resumed=await s.waitFor(read,v=>Number.isSafeInteger(v.pid)&&v.pid!==before.pid);
      expect(resumed.version).toBe(to);
      expect((await s.status(id)).operation?.state).toBe("succeeded");
    }finally{await stop(parent);}
  }
},20000);

it("买家回复未知时阻止换版，恢复后重用申请，异常退出时只重启当前程序", async () => {
  const instance = await createScenario();
  await instance.addBundle("1.0.0");
  await instance.addBundle("2.0.0");
  const parent = instance.launch("2.0.0");
  try {
    const id = await instance.prepare();
    const dir = path.join(instance.root,"a2a");
    await mkdir(dir,{mode:0o700});
    const file = path.join(dir,"reception-reply-outbox.json");
    const state = (status:string) => JSON.stringify({version:1,records:[{response_id:"reply",status}]});
    await writeFile(file, "{", {mode:0o600});
    expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_DIALOG_STATE_UNVERIFIED"});
    await writeFile(file, state("unknown"));
    expect(await instance.request("apply",id)).toEqual({code:"UPGRADE_DIALOG_PENDING"});
    expect((await instance.status(id)).operation?.state).toBe("prepared");
    expect(await readFile(file,"utf8")).toBe(state("unknown"));
    await writeFile(file,state("suppressed_unsent"));
    await instance.request("apply",id);
    await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="succeeded");
    const identity = () => instance.request("identity") as Promise<{pid:number;version:string}>;
    const before = await identity();
    await writeFile(file,state("unknown"));
    await instance.request("crash");
    const after = await instance.waitFor(identity,v=>Number.isSafeInteger(v.pid)&&v.pid!==before.pid);
    expect(after.version).toBe("2.0.0");
    expect(await readFile(file,"utf8")).toBe(state("unknown"));
    await writeFile(file,state("dispatched"));
    await instance.request("crash");
    const restored = await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="rolled_back");
    expect(restored.runtimeVersion).toBe("1.0.0");
  } finally { await stop(parent); }
}, 15_000);

it("旧服务退出时出现买家消息在途标记，不启动候选程序", async () => {
  const instance = await createScenario();
  await instance.addBundle("1.0.0",{dialogOnStop:true});
  await instance.addBundle("2.0.0");
  const dir = path.join(instance.root,"a2a","idempotency");
  await mkdir(dir,{recursive:true,mode:0o700});
  const parent = instance.launch("2.0.0");
  try {
    const id = await instance.prepare();
    await instance.request("apply",id);
    const result=await instance.waitFor(()=>instance.status(id),v=>v.operation?.state==="rolled_back");
    expect(result).toMatchObject({runtimeVersion:"1.0.0",operation:{code:"UPGRADE_DIALOG_PENDING"}});
    await expect(readFile(path.join(instance.root,"2.0.0.listening"))).rejects.toMatchObject({code:"ENOENT"});
    expect(await readFile(path.join(dir,"inflight-test.json"),"utf8")).toBe("busy");
  } finally { await stop(parent); }
},12_000);
