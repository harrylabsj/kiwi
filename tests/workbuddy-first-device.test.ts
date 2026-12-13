import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, expect } from "vitest";
import { firstDevice } from "../src/cloud/first-device.js";
import { WorkbenchConfirmationStore } from "../src/http/merchant-management/webauthn-confirmation.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-first-")));
  const origin = "https://test.app.workbuddy.host",
    actorId = "principal",
    merchantId = "shop";
  const db = new DatabaseSync(":memory:");
  const stamp = Date.now(),
    now = () => new Date(stamp).toISOString();
  const confirmations = new WorkbenchConfirmationStore({ db, now });
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const dataDir = join(dir, "state"),
    artifactRoot = join(dir, "app"),
    file = join(dir, "authorization.json");
  for (const sub of [dataDir, artifactRoot]) mkdirSync(sub, { mode: 0o700 });
  const code = randomBytes(32).toString("base64url"),
    binding = "bound_" + "a".repeat(64);
  const grant = {
    purpose: "kiwi.first-owner-device.v1",
    origin,
    actor_id: actorId,
    merchant_id: merchantId,
    binding_ref: binding,
    issued_at: now(),
    expires_at: new Date(stamp + 180000).toISOString(),
    code_sha256: createHash("sha256").update(code).digest("hex"),
  };
  const save = (patch: Record<string, unknown> = {}) =>
    writeFileSync(file, JSON.stringify({ ...grant, ...patch }), { mode: 0o600 });
  save();
  const options = {
    origin,
    actorId,
    merchantId,
    dataDir,
    artifactRoot,
    file,
    confirmations,
    now: () => stamp,
    currentBinding: async () => binding,
  };
  const owner = { authMethod: "admin-session", role: "owner", actorId, merchantId };
  const gate = firstDevice(options);
  const auth = (overrides: Record<string, unknown> = {}, proof = code, from = origin) =>
    gate.registration!.authorize(
      { headers: { origin: from, "x-registration-authorization": proof } } as never,
      { ...owner, ...overrides } as never,
    );
  return { gate, auth, save, options, code, binding, stamp, confirmations, db };
}
it("独立授权仅适用于当前原店本人和原来源，过期、串店与错误凭据拒绝", async () => {
  const { gate, auth, save, options, code, binding, stamp } = fixture();
  expect(firstDevice({ ...options, file: undefined }).registration).toBeUndefined();
  expect(gate.status(binding)).toBe("available");
  for (const attempt of [
    { role: "staff" },
    { merchantId: "other" },
    { actorId: "other" },
    { authMethod: "bearer" },
  ])
    expect(await auth(attempt)).toBe(false);
  expect(await auth({}, code, "https://other.app.workbuddy.host")).toBe(false);
  expect(await auth({}, "a".repeat(43))).toBe(false);
  const valid = await auth();
  expect(typeof valid).toBe("object");
  expect(JSON.stringify(valid)).not.toContain(code);
  for (const change of [
    { merchant_id: "other" },
    { actor_id: "other" },
    { binding_ref: "other" },
    { origin: "https://other.app.workbuddy.host" },
    { expires_at: new Date(stamp).toISOString() },
    { expires_at: new Date(stamp + 300001).toISOString() },
    { code },
  ]) {
    save(change);
    expect(await auth()).toBe(false);
    if (typeof valid === "object") expect(valid.isCurrent()).toBe(false);
  }
});
it("不从部署目录、商家数据、共享文件或符号链接接受授权", async () => {
  const { options, gate, binding } = fixture();
  const link = options.file + ".link";
  symlinkSync(options.file, link);
  expect(firstDevice({ ...options, file: link }).status(binding)).toBe("authorization_required");
  for (const root of [options.dataDir, options.artifactRoot]) {
    const path = join(root, "grant");
    const { copyFileSync } = await import("node:fs");
    copyFileSync(options.file, path);
    expect(firstDevice({ ...options, file: path }).status(binding)).toBe("authorization_required");
  }
  chmodSync(options.file, 0o644);
  expect(gate.status(binding)).toBe("authorization_required");
});
it("并发只发一份挑战，重启后不能重发，已撤销设备不会重新开放首登", async () => {
  const { auth, gate, binding, options, confirmations, db } = fixture();
  const grant = await auth();
  if (typeof grant !== "object") throw Error("fixture");
  const request = {
    firstDevice: grant,
    merchantId: options.merchantId,
    actorId: options.actorId,
    origin: options.origin,
    rpName: "Kiwi",
    rpId: new URL(options.origin).hostname,
    userName: "merchant",
    userDisplayName: "merchant",
  };
  const both = await Promise.allSettled([
    confirmations.beginCredentialRegistration(request),
    confirmations.beginCredentialRegistration(request),
  ]);
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(gate.status(binding)).toBe("started");
  const reopened = new WorkbenchConfirmationStore({
    db,
    now: () => new Date(options.now()).toISOString(),
  });
  await expect(reopened.beginCredentialRegistration(request)).rejects.toThrow();
  const row = db.prepare("SELECT challenge FROM workbench_webauthn_registrations").get();
  const success = both.find((r) => r.status === "fulfilled");
  if (success?.status === "fulfilled") expect(row?.challenge).toBe(success.value.options.challenge);
  db.prepare("INSERT INTO workbench_webauthn_credentials VALUES(?,?,?,?,?,?,?,?,?)").run(
    "old",
    options.merchantId,
    options.actorId,
    "fixture",
    request.rpId,
    options.origin,
    0,
    "old",
    "revoked",
  );
  expect(gate.status(binding)).toBe("recovery_required");
  await expect(reopened.beginCredentialRegistration(request)).rejects.toThrow();
});
