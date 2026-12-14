import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export type ManagedUpgradeState =
  | "preparing" | "prepared" | "applying" | "succeeded" | "rolled_back" | "failed" | "already_current";

export interface ManagedUpgradeOperation {
  id: string;
  state: ManagedUpgradeState;
  fromVersion: string;
  toVersion?: string;
  code?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedUpgradeStatus {
  runtimeVersion: string;
  operation?: ManagedUpgradeOperation;
}

export class ManagedUpgradeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "ManagedUpgradeError";
  }
}

export const MANAGED_RUNTIME_TOKEN_ENV = "KIWI_CLOUD_MANAGED_RUNTIME_TOKEN";
export const MANAGED_RUNTIME_IPC = "kiwi-managed-upgrade/1";
const TOKEN_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type ManagedUpgradeRequest =
  | { method: "status"; argument?: string }
  | { method: "prepare" | "apply"; argument: string };

export type ManagedRuntimeMessage = {
  protocol: typeof MANAGED_RUNTIME_IPC;
  token: string;
} & (
  | { kind: "request"; id: string; request: ManagedUpgradeRequest }
  | { kind: "response"; id: string; status?: ManagedUpgradeStatus; code?: string }
  | { kind: "listening"; version: string; identity: string; deviceProof?: string | null }
  | { kind: "activate" | "activated"; id: string }
  | { kind: "probe"; id: string }
  | { kind: "probed"; id: string; ready: boolean }
);

export function readManagedRuntimeMessage(value: unknown, token: string): ManagedRuntimeMessage | undefined {
  if (value === null || typeof value !== "object") return;
  const message = value as Partial<ManagedRuntimeMessage>;
  if (message.protocol !== MANAGED_RUNTIME_IPC || message.token !== token) return;
  return message as ManagedRuntimeMessage;
}

export function isManagedRuntimeChild(): boolean {
  return TOKEN_PATTERN.test(process.env[MANAGED_RUNTIME_TOKEN_ENV] ?? "");
}

function childToken(): string | undefined {
  return isManagedRuntimeChild() && typeof process.send === "function" && process.connected
    ? process.env[MANAGED_RUNTIME_TOKEN_ENV]
    : undefined;
}

export function managedUpgradeDirectory(dataDir: string): string {
  const directory = path.join(dataDir, "managed-upgrade");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  const info = lstatSync(directory);
  if (!info.isDirectory() || (process.getuid !== undefined && info.uid !== process.getuid())) {
    throw new ManagedUpgradeError("UPGRADE_STATE_UNSAFE");
  }
  chmodSync(directory, 0o700);
  return directory;
}

let childShutdown: (() => void) | undefined;
let childTrafficEnabled = false;
const activeCallbacks: Array<() => void> = [];

export function whenManagedRuntimeActive(callback: () => void): void {
  if (!isManagedRuntimeChild() || isManagedRuntimeTrafficEnabled()) callback();
  else activeCallbacks.push(callback);
}

export function isManagedRuntimeTrafficEnabled(): boolean {
  return !isManagedRuntimeChild() || (childTrafficEnabled && childToken() !== undefined);
}

/** Keep a crash-released, cross-process lease before touching shared merchant state. */
export async function guardManagedRuntimeChild(dataDir: string): Promise<void> {
  if (!isManagedRuntimeChild()) return;
  if (childToken() === undefined) throw new ManagedUpgradeError("UPGRADE_PARENT_UNAVAILABLE");
  process.once("disconnect", () => {
    if (childShutdown === undefined) process.exit(1);
    setTimeout(() => process.exit(1), 65_000).unref();
    childShutdown();
  });
  const { DatabaseSync } = await import("node:sqlite");
  const directory = managedUpgradeDirectory(dataDir);
  const lease = new DatabaseSync(path.join(directory, "runtime-lease.sqlite"));
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        lease.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5 || attempt >= 300) throw error;
        await delay(250);
      }
    }
  } catch (error) {
    lease.close();
    throw error;
  }
  // The listener retains the open connection until the process exits.
  process.once("exit", () => lease.close());
}

function sendFromChild(message: Omit<ManagedRuntimeMessage, "protocol" | "token"> & Record<string, unknown>): void {
  const token = childToken();
  if (token !== undefined) {
    process.send?.({ protocol: MANAGED_RUNTIME_IPC, token, ...message }, () => {});
  }
}

export function attachManagedRuntime(instance: {
  version: string;
  identity: string;
  deviceProof?: string | null;
  readiness: () => Promise<boolean>;
  shutdown: () => void;
}): void {
  const token = childToken();
  if (token === undefined) return;
  childShutdown = instance.shutdown;
  let inFlightReadiness: Promise<boolean> | undefined;
  process.on("message", (value: unknown) => {
    const message = readManagedRuntimeMessage(value, token);
    if (message?.kind === "activate" && typeof message.id === "string") {
      childTrafficEnabled = true;
      sendFromChild({ kind: "activated", id: message.id });
      for (const callback of activeCallbacks.splice(0)) callback();
      return;
    }
    if (message?.kind !== "probe" || typeof message.id !== "string") return;
    inFlightReadiness ??= Promise.resolve().then(instance.readiness).catch(() => false).finally(() => {
      inFlightReadiness = undefined;
    });
    void inFlightReadiness.then((ready) => sendFromChild({ kind: "probed", id: message.id, ready }));
  });
  sendFromChild({ kind: "listening", version: instance.version, identity: instance.identity, deviceProof: instance.deviceProof });
}

interface ManagedUpgradeClient {
  status(operationId?: string): Promise<ManagedUpgradeStatus>;
  prepare(idempotencyKey: string): Promise<ManagedUpgradeStatus>;
  apply(operationId: string): Promise<ManagedUpgradeStatus>;
}

const pending = new Map<string, (message?: Extract<ManagedRuntimeMessage, { kind: "response" }>) => void>();
let observing = false;

function requestFromChild(request: ManagedUpgradeRequest): Promise<ManagedUpgradeStatus> {
  const token = childToken();
  if (token === undefined) return Promise.reject(new ManagedUpgradeError("UPGRADE_UNAVAILABLE"));
  if (!observing) {
    observing = true;
    process.on("message", (value: unknown) => {
      const message = readManagedRuntimeMessage(value, token);
      if (message?.kind === "response") pending.get(message.id)?.(message);
    });
    process.once("disconnect", () => {
      for (const complete of pending.values()) complete();
    });
  }
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const timeout = setTimeout(() => complete(), 10_000);
    function complete(message?: Extract<ManagedRuntimeMessage, { kind: "response" }>): void {
      clearTimeout(timeout);
      pending.delete(id);
      if (message?.status !== undefined) resolve(message.status);
      else reject(new ManagedUpgradeError(message?.code ?? "UPGRADE_UNAVAILABLE"));
    }
    pending.set(id, complete);
    process.send?.({ protocol: MANAGED_RUNTIME_IPC, token, kind: "request", id, request }, (error) => {
      if (error) complete();
    });
  });
}

export function managedUpgradeClient(): ManagedUpgradeClient | undefined {
  if (childToken() === undefined) return;
  return {
    status: (operationId) => requestFromChild({ method: "status", argument: operationId }),
    prepare: (idempotencyKey) => requestFromChild({ method: "prepare", argument: idempotencyKey }),
    apply: (operationId) => requestFromChild({ method: "apply", argument: operationId }),
  };
}
