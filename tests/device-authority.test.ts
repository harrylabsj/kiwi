import { spawnSync } from "node:child_process";
import { buildSync } from "esbuild";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  deviceAuthority,
  FIRST_DEVICE,
  RECOVER_DEVICE,
  receiveDeviceDecision,
} from "../src/cloud/device-authority.js";
import { firstDevice } from "../src/cloud/first-device.js";
import { WorkbenchConfirmationStore } from "../src/http/merchant-management/webauthn-confirmation.js";
import { canonicalize } from "../src/negotiation/jcs.js";
import { publicKeyThumbprint } from "../src/trust/binding/thumbprint.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const pair = () => generateKeyPairSync("ed25519");
const publicKey = (authority: ReturnType<typeof pair>) =>
  Buffer.from(authority.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-device-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const connect = () => {
    const db = new DatabaseSync(join(root, "state.sqlite"));
    cleanup.push(() => db.close());
    return db;
  };
  const db = connect(),
    authority = pair(),
    key = publicKey(authority);
  const scope = {
    merchantId: "merchant-1",
    actorId: "owner-a",
    origin: "https://fixture.app.workbuddy.host",
  };
  const binding = "bound_" + "a".repeat(64),
    reference = "recover_" + "b".repeat(64);
  const start = Date.parse("2026-12-14T00:00:00.000Z");
  let stamp = start;
  const now = () => stamp;
  const code = randomBytes(32).toString("base64url");
  const grant = {
    purpose: FIRST_DEVICE,
    merchant_id: scope.merchantId,
    actor_id: scope.actorId,
    origin: scope.origin,
    binding_ref: binding,
    code_sha256: sha(code),
    issued_at: new Date(start).toISOString(),
    expires_at: new Date(start + 300000).toISOString(),
  };
  const recovery = { ...grant, purpose: RECOVER_DEVICE, request_ref: reference };
  function signed(g: object, action = "authorize", signer = authority) {
    const decision = { purpose: "kiwi.owner-device-decision.v1", action, grant: g };
    return canonicalize({
      decision,
      signature: sign(null, Buffer.from(canonicalize(decision)), signer.privateKey).toString("hex"),
    });
  }
  const confirmations = new WorkbenchConfirmationStore({
    db,
    now: () => new Date(now()).toISOString(),
  });
  const artifactRoot = join(root, "app"),
    dataDir = join(root, "data");
  mkdirSync(artifactRoot);
  mkdirSync(dataDir);
  const file = join(root, "legacy.json"),
    recoveryFile = join(root, "recovery.json");
  writeFileSync(file, JSON.stringify(grant), { mode: 0o600 });
  writeFileSync(recoveryFile, JSON.stringify(recovery), { mode: 0o600 });
  const gate = (p?: string) =>
    firstDevice({
      ...scope,
      confirmations,
      now,
      file,
      recoveryFile,
      artifactRoot,
      dataDir,
      currentBinding: async () => binding,
      authority: deviceAuthority(db, scope, p),
    });
  const deliver = (raw: string) => receiveDeviceDecision(db, raw, now);
  const actor = {
    authMethod: "admin-session",
    role: "owner",
    actorId: scope.actorId,
    merchantId: scope.merchantId,
  };
  const authorize = (access: ReturnType<typeof firstDevice>, secret = code) =>
    access.registration!.authorize(
      {
        headers: { origin: scope.origin, "x-registration-authorization": secret },
      } as never,
      actor as never,
    );
  return {
    root,
    db,
    connect,
    key,
    authority,
    scope,
    binding,
    reference,
    grant,
    recovery,
    gate,
    deliver,
    signed,
    authorize,
    confirmations,
    code,
    now,
    advance: (delta: number) => {
      stamp = start + delta;
    },
  };
}

it("拒绝未固定的核验方和运行实例自己的签名，密钥缺失或变更不能回到旧授权文件", async () => {
  const f = fixture();
  // Control: both private-file grants are valid before this store opts in.
  const legacy = f.gate();
  expect(legacy.status(f.binding)).toBe("available");
  expect(legacy.recovery?.authorize(f.reference, f.binding, f.code)).toBeDefined();
  expect(() => f.deliver(f.signed(f.grant))).toThrow();
  expect(
    deviceAuthority(f.db, f.scope, f.key, publicKeyThumbprint(f.authority.publicKey)),
  ).toBeNull();
  for (const bad of ["", "0".repeat(64), "private", f.key.toUpperCase()]) {
    expect(f.gate(bad).registration).toBeUndefined();
  }
  const gate = f.gate(f.key);
  expect(gate.status(f.binding)).toBe("authorization_required");
  expect(await f.authorize(gate)).toBe(false);
  expect(gate.recovery?.authorize(f.reference, f.binding, f.code)).toBeUndefined();
  f.deliver(f.signed(f.grant));
  expect(gate.status(f.binding)).toBe("available");
  for (const p of [undefined, publicKey(pair()), ""]) {
    const restarted = f.gate(p);
    expect(restarted.registration).toBeUndefined();
    expect(restarted.recovery).toBeUndefined();
  }
  expect(deviceAuthority(f.db, { ...f.scope, actorId: "other" }, f.key)).toBeNull();
  expect(
    deviceAuthority(f.db, { ...f.scope, origin: "https://else.app.workbuddy.host" }, f.key),
  ).toBeNull();
});

it("只接受本店核验方签署的规范文档，排除猜测身份、额外字段和过长时间窗", () => {
  const f = fixture(),
    gate = f.gate(f.key);
  const valid = f.signed(f.grant);
  for (const raw of [
    valid.replace("merchant-1", "merchant-2"),
    f.signed(f.grant, "authorize", pair()),
    f.signed(f.grant, "approve"),
    valid + " ",
    valid + valid,
    "{",
    "x".repeat(4097),
    valid.replace('{"decision":', '{"signature":"duplicate","decision":'),
    canonicalize({ ...JSON.parse(valid), public_key: f.key }),
  ])
    expect(() => f.deliver(raw)).toThrow();
  for (const extra of [
    { merchant_id: "changed" },
    { actor_id: "operator" },
    { purpose: "kiwi.open-new-store.v1" },
    { origin: "https://other.app.workbuddy.host" },
    { binding_ref: "anything" },
    { code: f.code },
    { request_ref: f.reference },
    { issued_at: "2026-12-14T00:00:01.000Z" },
    { expires_at: "2026-12-14T00:05:00.001Z" },
    { issued_at: "2026-12-14" },
    { expires_at: f.grant.issued_at },
    { purpose: RECOVER_DEVICE },
  ]) {
    expect(() => f.deliver(f.signed({ ...f.grant, ...extra }))).toThrow();
  }
  expect(gate.status(f.binding)).toBe("authorization_required");
  expect(f.db.prepare("select count(*) n from owner_device_authorizations").get()?.n).toBe(0);
});

it("首次登记开始后撤回，旧挑战立即失效，重启和重发不能重开", async () => {
  const f = fixture(),
    gate = f.gate(f.key);
  const raw = f.signed(f.grant);
  expect(f.deliver(raw)).toBe("recorded");
  expect(f.deliver(raw)).toBe("recorded");
  expect(gate.status("bound_" + "c".repeat(64))).toBe("authorization_required");
  expect(await f.authorize(gate, "c".repeat(43))).toBe(false);
  const grant = await f.authorize(gate);
  if (typeof grant !== "object") throw Error("missing grant");
  await f.confirmations.beginCredentialRegistration({
    firstDevice: grant,
    ...f.scope,
    rpName: "Kiwi",
    rpId: new URL(f.scope.origin).hostname,
    userName: "merchant",
    userDisplayName: "merchant",
  });
  expect(gate.status(f.binding)).toBe("started");
  const restart = f.connect();
  expect(receiveDeviceDecision(restart, f.signed(f.grant, "withdraw"), f.now)).toBe("withdrawn");
  expect(grant.isCurrent()).toBe(false);
  const audit = f.db
    .prepare("SELECT document,withdrawal_document FROM owner_device_authorizations")
    .get();
  expect(audit?.document).toBe(raw);
  expect(audit?.withdrawal_document).toBe(f.signed(f.grant, "withdraw"));
  expect(f.deliver(raw)).toBe("withdrawn");
  expect(
    deviceAuthority(restart, f.scope, f.key)?.read(FIRST_DEVICE, f.binding, f.now()),
  ).toBeUndefined();
  expect(await f.authorize(gate)).toBe(false);
  const pending = f.db
    .prepare("select expires_at,used_at from workbench_webauthn_registrations")
    .get();
  expect(pending).toMatchObject({ expires_at: f.grant.issued_at, used_at: null });
  expect(
    JSON.stringify(f.db.prepare("select * from owner_device_authorizations").all()),
  ).not.toContain(f.code);
  expect(f.db.prepare("select 1 from workbench_webauthn_credentials").get()).toBeUndefined();
});

it("恢复授权只用于原申请，先撤回后到达及替换恢复码都不能重开", () => {
  const f = fixture(),
    gate = f.gate(f.key),
    raw = f.signed(f.recovery);
  expect(f.deliver(f.signed(f.recovery, "withdraw"))).toBe("withdrawn");
  expect(f.deliver(raw)).toBe("withdrawn");
  expect(() => f.deliver(f.signed({ ...f.recovery, code_sha256: "c".repeat(64) }))).toThrow();
  expect(gate.recovery?.authorize(f.reference, f.binding, f.code)).toBeUndefined();
  const ref = "recover_" + "a".repeat(64),
    code = randomBytes(32).toString("base64url");
  const replacement = { ...f.recovery, request_ref: ref, code_sha256: sha(code) };
  expect(f.deliver(f.signed(replacement))).toBe("recorded");
  expect(gate.recovery?.authorize(f.reference, f.binding, code)).toBeUndefined();
  expect(gate.recovery?.authorize(ref, f.binding, code)?.issuedAt).toBe(f.grant.issued_at);
  expect(() =>
    f.deliver(f.signed({ ...replacement, code_sha256: "e".repeat(64) }, "withdraw")),
  ).toThrow();
  expect(gate.recovery?.authorize(ref, f.binding, code)).toBeDefined();
  expect(gate.status(f.binding)).toBe("authorization_required");
  expect(() => f.deliver(f.signed({ ...f.grant, code_sha256: sha(code) }))).toThrow();
  f.advance(300000);
  expect(gate.recovery?.authorize(ref, f.binding, code)).toBeUndefined();
  expect(() => f.deliver(f.signed(replacement))).toThrow();
});

it("授权文件不能补救损坏的签名，撤回与待登记失效必须原子提交", async () => {
  const f = fixture(),
    gate = f.gate(f.key);
  f.deliver(f.signed(f.grant));
  const grant = await f.authorize(gate);
  if (typeof grant !== "object") throw Error("missing grant");
  await f.confirmations.beginCredentialRegistration({
    firstDevice: grant,
    ...f.scope,
    rpName: "Kiwi",
    rpId: new URL(f.scope.origin).hostname,
    userName: "merchant",
    userDisplayName: "merchant",
  });
  f.db.exec(
    "CREATE TRIGGER fail_withdraw BEFORE UPDATE ON workbench_webauthn_registrations BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  expect(() => f.deliver(f.signed(f.grant, "withdraw"))).toThrow();
  expect(grant.isCurrent()).toBe(true);
  f.db.exec("DROP TRIGGER fail_withdraw;UPDATE owner_device_authorizations SET document='{}'");
  expect(grant.isCurrent()).toBe(false);
  expect(await f.authorize(gate)).toBe(false);
});

it("核验方记录缺失时保留原店但拒绝文件降级和自动改绑", () => {
  const f = fixture();
  f.gate(f.key);
  f.deliver(f.signed(f.grant));
  f.db.exec("DROP TABLE owner_device_authority");
  expect(f.gate().registration).toBeUndefined();
  expect(f.gate(f.key).recovery).toBeUndefined();
  expect(f.db.prepare("SELECT count(*) n FROM owner_device_authorizations").get()?.n).toBe(1);
});

it("通过程序目录别名启动时仍核验签名，拒绝数据目录替换并只返回状态", () => {
  const f = fixture();
  f.gate(f.key);
  const program = join(f.root, "app", "receiver.mjs");
  buildSync({
    entryPoints: ["src/cloud/receive-device-decision.ts"],
    outfile: program,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22.19",
  });
  const alias = join(f.root, "program");
  symlinkSync(join(f.root, "app"), alias, "dir");
  const dataAlias = join(f.root, "alias");
  symlinkSync(f.root, dataAlias, "dir");
  const now = Date.now();
  const grant = {
    ...f.grant,
    issued_at: new Date(now).toISOString(),
    expires_at: new Date(now + 240000).toISOString(),
  };
  const valid = f.signed(grant);
  function receive(entry: string, data: string, input: string, status: string) {
    const cli = spawnSync(
      process.execPath,
      ["--no-global-search-paths", entry, "--data-dir", data],
      {
        cwd: f.root,
        env: { HOME: f.root, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" },
        input,
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(cli.status).toBe(status === "unverified" ? 1 : 0);
    expect(cli.stdout).toBe(JSON.stringify({ status }) + "\n");
    expect(cli.stderr).toBe("");
  }
  for (const path of [program, join(alias, "receiver.mjs")]) {
    receive(path, dataAlias, valid, "unverified");
    receive(path, f.root, valid.replace("merchant-1", "merchant-2"), "unverified");
    receive(path, f.root, valid + "\n" + valid, "unverified");
    receive(path, f.root, valid + "\n", "recorded");
  }
  receive(join(alias, "receiver.mjs"), f.root, f.signed(grant, "withdraw"), "withdrawn");
  receive(program, f.root, valid, "withdrawn");
  expect(f.db.prepare("SELECT COUNT(*) n FROM owner_device_authorizations").get()?.n).toBe(1);
  expect(f.db.prepare("SELECT COUNT(*) n FROM workbench_webauthn_credentials").get()?.n).toBe(0);
});
