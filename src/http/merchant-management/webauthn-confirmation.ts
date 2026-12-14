/**
 * Workbench v0.1.1 可信确认与审批仲裁薄切片。
 *
 * 这不是“前端说 WebAuthn 成功”的适配器：服务端解析 clientDataJSON 与
 * authenticatorData，校验 challenge、精确 origin、RP ID hash、UP/UV、签名、凭据归属、
 * 撤销状态和 signCount。确认核销、唯一决定、operation 与 outbox 在同一 SQLite
 * BEGIN IMMEDIATE 原子边界提交。
 *
 * 注册仪式的 attestation/身份恢复仍由上层可信登记流程完成；本存储只接受明确标记为
 * 已验证的注册结果，绝不把普通页面提交的公钥当成已验证认证器。
 */

import {
  createPublicKey,
  createHash,
  randomBytes,
  timingSafeEqual,
  verify as verifySignature,
  webcrypto,
} from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
  type VerifiedRegistrationResponse,
} from "@simplewebauthn/server";
import { COSEALG, convertCOSEtoPKCS } from "@simplewebauthn/server/helpers";

import { ensureColumn } from "../../merchant-core/storage/schema.js";
import { inImmediateTransaction } from "../../merchant-core/storage/transaction.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workbench_webauthn_credentials (
  credential_id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  public_key_pem TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  sign_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS workbench_webauthn_registrations (
  registration_id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  origin TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  used_at TEXT
);
CREATE TABLE IF NOT EXISTS workbench_device_operations (
  operation_digest TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('backup','recovery')),
  expires_at TEXT NOT NULL,
  receipt_digest TEXT UNIQUE,
  credential_digest TEXT,
  retired_count INTEGER,
  completed_at TEXT,
  CHECK ((completed_at IS NULL AND receipt_digest IS NULL AND credential_digest IS NULL AND retired_count IS NULL)
      OR (completed_at IS NOT NULL AND receipt_digest IS NOT NULL AND credential_digest IS NOT NULL
          AND retired_count IS NOT NULL AND retired_count >= 0))
);
CREATE INDEX IF NOT EXISTS workbench_device_pending ON workbench_device_operations(merchant_id,actor_id,expires_at)
  WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS workbench_confirmation_requests (
  confirmation_id TEXT PRIMARY KEY,
  request_ref TEXT UNIQUE NOT NULL,
  merchant_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  approval_generation INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  operation_id TEXT NOT NULL,
  action_digest TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE TABLE IF NOT EXISTS workbench_approval_decisions (
  merchant_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  approval_generation INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  actor_id TEXT NOT NULL,
  confirmation_id TEXT UNIQUE NOT NULL,
  operation_id TEXT UNIQUE NOT NULL,
  action_digest TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (merchant_id, candidate_id, approval_generation)
);
CREATE TABLE IF NOT EXISTS workbench_approval_operations (
  operation_id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  approval_generation INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted','running','succeeded','failed','unknown')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workbench_approval_outbox (
  merchant_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  action_step TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','leased','completed','failed')),
  lease_owner TEXT,
  lease_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (merchant_id, operation_id, action_step)
);
`;

export interface WebAuthnAssertionInput {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

export interface ConfirmationRequest {
  confirmationId: string;
  requestRef: string;
  challenge: string;
  expiresAt: string;
}

export type DecisionOutcome =
  | { kind: "decided"; decision: "approve" | "reject"; operationId: string }
  | {
      kind: "already_decided";
      decision: "approve" | "reject";
      operationId: string;
      actorId: string;
    };

interface ConfirmationRow {
  confirmation_id: string;
  merchant_id: string;
  actor_id: string;
  candidate_id: string;
  approval_generation: number;
  decision: "approve" | "reject";
  operation_id: string;
  action_digest: string;
  expected_version: number;
  challenge: string;
  expires_at: string;
  consumed_at: string | null;
}

interface CredentialRow {
  credential_id: string;
  merchant_id: string;
  actor_id: string;
  public_key_pem: string;
  rp_id: string;
  origin: string;
  sign_count: number;
  revoked_at: string | null;
}

interface DecisionRow {
  decision: "approve" | "reject";
  operation_id: string;
  actor_id: string;
}

export class WorkbenchConfirmationError extends Error {
  readonly code:
    | "invalid_registration"
    | "confirmation_not_found"
    | "confirmation_expired"
    | "confirmation_consumed"
    | "confirmation_binding_mismatch"
    | "credential_unavailable"
    | "assertion_invalid";

  constructor(code: WorkbenchConfirmationError["code"], message: string) {
    super(message);
    this.name = "WorkbenchConfirmationError";
    this.code = code;
  }
}

export interface FirstDeviceGrant {
  grantId: string;
  context: string;
  expiresAt: string;
  isCurrent: () => boolean;
}

export interface BackupContext {
  merchantId: string;
  actorId: string;
  origin: string;
  binding: string;
  login: string;
  current: () => boolean;
}

interface BackupRequest {
  scope: string;
  challenge: string;
  expires_at: string;
  staged?: {
    challenge: string;
    credential: { credentialId: string; publicKeyPem: string; signCount: number };
  };
}

function backupDigest(parts: unknown[]) {
  return createHash("sha256")
    .update(JSON.stringify(["kiwi.backup-device.v1", ...parts]))
    .digest("base64url");
}

type DeviceOperation = "backup" | "recovery";

function deviceReference(kind: DeviceOperation, challenge: string) {
  const prefix = kind === "backup" ? "backup_" : "recover_";
  return prefix + createHash("sha256").update(challenge).digest("hex");
}

function deviceDigest(ctx: BackupContext, kind: DeviceOperation, field: string, value: string) {
  return backupDigest(["device-operation", kind, ctx.merchantId, ctx.actorId, ctx.origin, ctx.binding, field, value]);
}

function backupUnavailable(): never {
  throw new WorkbenchConfirmationError(
    "credential_unavailable",
    "请核对原店、原有审批凭据和本次登记有效期。",
  );
}

export class WorkbenchConfirmationStore {
  private readonly db: DatabaseSync;
  private readonly now: () => string;
  // Unfinished backup ceremonies deliberately expire on a process restart.
  private readonly backups = new Map<string, BackupRequest>();
  private readonly recoveries = new Map<string, BackupRequest & {preparedAt?:string}>();
  private readonly registrationVerifier: typeof verifyRegistrationResponse;

  constructor(options: {
    db: DatabaseSync;
    now?: () => string;
    registrationVerifier?: typeof verifyRegistrationResponse;
  }) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.registrationVerifier = options.registrationVerifier ?? verifyRegistrationResponse;
    this.db.exec("pragma busy_timeout = 5000");
    this.db.exec(SCHEMA);
    ensureColumn(this.db, "workbench_approval_outbox", "lease_owner", "TEXT");
    ensureColumn(this.db, "workbench_approval_outbox", "lease_expires_at", "TEXT");
    ensureColumn(this.db, "workbench_approval_outbox", "attempts", "INTEGER NOT NULL DEFAULT 0");
    ensureColumn(
      this.db,
      "workbench_confirmation_requests",
      "snapshot_json",
      "TEXT NOT NULL DEFAULT '{}'",
    );
  }

  firstDeviceStatus(merchantId:string,actorId:string,origin:string,grantId?:string){
    const credentials=this.db.prepare(
      "SELECT rp_id,origin,revoked_at FROM workbench_webauthn_credentials WHERE merchant_id=? AND actor_id=?"
    ).all(merchantId,actorId);
    if(credentials.some(c=>c.revoked_at===null&&c.origin===origin&&c.rp_id===new URL(origin).hostname))
      return "registered";
    if(credentials.length||this.db.prepare("SELECT 1 FROM workbench_webauthn_registrations WHERE merchant_id=? AND actor_id=? AND used_at IS NOT NULL LIMIT 1").get(merchantId,actorId))
      return "recovery_required";
    if(grantId&&this.db.prepare("SELECT 1 FROM workbench_webauthn_registrations WHERE registration_id=?").get("wrg_first_"+grantId))
      return "started";
    return "none";
  }

  private requireFirstDevice(grant:FirstDeviceGrant,merchant:string,actor:string,origin:string,finishing:boolean){
    if(!/^[a-f0-9]{64}$/.test(grant.grantId)||!/^[a-f0-9]{64}$/.test(grant.context)||
       !(Date.parse(grant.expiresAt)>Date.parse(this.now()))||!grant.isCurrent()||
       this.firstDeviceStatus(merchant,actor,origin,grant.grantId)!==(finishing?"started":"none"))
      throw new WorkbenchConfirmationError("invalid_registration","first device authorization is no longer available");
  }

  async beginCredentialRegistration(input: {
    firstDevice?:FirstDeviceGrant;
    merchantId: string;
    actorId: string;
    rpName: string;
    rpId: string;
    origin: string;
    userName: string;
    userDisplayName: string;
  }): Promise<{
    registration_id: string;
    expires_at: string;
    options: Awaited<ReturnType<typeof generateRegistrationOptions>>;
  }> {
    const merchantId = requireText(input.merchantId, "merchantId");
    const actorId = requireText(input.actorId, "actorId");
    const rpId = requireText(input.rpId, "rpId");
    const origin = requireHttpsOrigin(input.origin);
    if (new URL(origin).hostname !== rpId && !new URL(origin).hostname.endsWith(`.${rpId}`)) {
      throw new WorkbenchConfirmationError(
        "invalid_registration",
        "registration origin is outside the RP ID",
      );
    }
    const challenge = randomBytes(32).toString("base64url");
    const grant=input.firstDevice;
    if(grant)this.requireFirstDevice(grant,merchantId,actorId,origin,false);
    const registrationId = grant?"wrg_first_"+grant.grantId:`wrg_${randomBytes(18).toString("base64url")}`;
    const stamp = this.now();
    const expiresAt = new Date(Math.min(Date.parse(stamp) + 5 * 60 * 1000,
      grant?Date.parse(grant.expiresAt):Infinity)).toISOString();
    const existing = this.db
      .prepare(
        `SELECT credential_id FROM workbench_webauthn_credentials
         WHERE merchant_id=? AND actor_id=? AND revoked_at IS NULL ORDER BY credential_id`,
      )
      .all(merchantId, actorId) as Array<{ credential_id: string }>;
    const options = await generateRegistrationOptions({
      rpName: requireText(input.rpName, "rpName"),
      rpID: rpId,
      userName: requireText(input.userName, "userName"),
      userDisplayName: requireText(input.userDisplayName, "userDisplayName"),
      userID: createHash("sha256").update(`${merchantId}\0${actorId}`).digest(),
      // Pass bytes. Passing a base64url string would encode it a second time.
      challenge: Buffer.from(challenge,"base64url"),
      timeout: Date.parse(expiresAt)-Date.parse(stamp),
      attestationType: "none",
      excludeCredentials: existing.map((credential) => ({ id: credential.credential_id })),
      authenticatorSelection: {
        userVerification: "required",
        residentKey: "preferred",
      },
      supportedAlgorithmIDs: [COSEALG.ES256],
    });
    inImmediateTransaction(this.db,()=>{
      if(grant)this.requireFirstDevice(grant,merchantId,actorId,origin,false);
      this.db
      .prepare(
        `INSERT INTO workbench_webauthn_registrations
         (registration_id, merchant_id, actor_id, challenge, rp_id, origin,
          expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(registrationId, merchantId, actorId, options.challenge, rpId, origin, expiresAt, stamp);
    });
    return { registration_id: registrationId, expires_at: expiresAt, options };
  }

  async finishCredentialRegistration(input: {
    firstDevice?:FirstDeviceGrant;
    registrationId: string;
    merchantId: string;
    actorId: string;
    response: RegistrationResponseJSON;
  }): Promise<{ credential_id: string }> {
    const row = this.db
      .prepare("SELECT * FROM workbench_webauthn_registrations WHERE registration_id=?")
      .get(input.registrationId) as unknown as
      | {
          merchant_id: string;
          actor_id: string;
          challenge: string;
          rp_id: string;
          origin: string;
          expires_at: string;
          used_at: string | null;
        }
      | undefined;
    if (
      row === undefined ||
      row.merchant_id !== input.merchantId ||
      row.actor_id !== input.actorId ||
      row.used_at !== null
    ) {
      throw new WorkbenchConfirmationError("invalid_registration", "registration is missing, used or misbound");
    }
    const grant=input.firstDevice;
    if(grant?input.registrationId!=="wrg_first_"+grant.grantId:input.registrationId.startsWith("wrg_first_"))
      throw new WorkbenchConfirmationError("invalid_registration","registration grant mismatch");
    if(grant)this.requireFirstDevice(grant,input.merchantId,input.actorId,row.origin,true);
    if (Date.parse(row.expires_at) <= Date.parse(this.now())) {
      throw new WorkbenchConfirmationError("invalid_registration", "registration challenge expired");
    }
    const { credentialId, publicKeyPem, signCount } = await this.verifiedRegistration(
      row,
      input.response,
    );

    return inImmediateTransaction(this.db, () => {
      if (grant) this.requireFirstDevice(grant, input.merchantId, input.actorId, row.origin, true);
      const consumed = this.db
        .prepare(
          `UPDATE workbench_webauthn_registrations SET used_at=?
           WHERE registration_id=? AND used_at IS NULL AND expires_at>?`,
        )
        .run(this.now(), input.registrationId, this.now());
      if (consumed.changes !== 1) {
        throw new WorkbenchConfirmationError(
          "invalid_registration",
          "registration was consumed concurrently",
        );
      }
      this.persistVerifiedCredential({
        registrationVerified: true,
        credentialId,
        merchantId: input.merchantId,
        actorId: input.actorId,
        publicKeyPem,
        rpId: row.rp_id,
        origin: row.origin,
        signCount,
      });
      return { credential_id: credentialId };
    });
  }

  private async verifiedRegistration(
    row: { challenge: string; origin: string; rp_id: string },
    response: RegistrationResponseJSON,
  ) {
    let verified: VerifiedRegistrationResponse;
    try {
      verified = await this.registrationVerifier({
        response,
        expectedChallenge: row.challenge,
        expectedOrigin: row.origin,
        expectedRPID: row.rp_id,
        expectedType: "webauthn.create",
        requireUserPresence: true,
        requireUserVerification: true,
        supportedAlgorithmIDs: [COSEALG.ES256],
      });
    } catch {
      throw new WorkbenchConfirmationError(
        "invalid_registration",
        "WebAuthn attestation verification failed",
      );
    }
    if (!verified.verified || !verified.registrationInfo.userVerified) {
      throw new WorkbenchConfirmationError(
        "invalid_registration",
        "WebAuthn registration was not UV verified",
      );
    }
    const rawPublicKey = convertCOSEtoPKCS(verified.registrationInfo.credential.publicKey);
    const cryptoKey = await webcrypto.subtle.importKey(
      "raw",
      rawPublicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"],
    );
    const spki = Buffer.from(await webcrypto.subtle.exportKey("spki", cryptoKey));
    const publicKeyPem = createPublicKey({ key: spki, format: "der", type: "spki" })
      .export({ format: "pem", type: "spki" })
      .toString();

    return {
      credentialId: verified.registrationInfo.credential.id,
      publicKeyPem,
      signCount: verified.registrationInfo.credential.counter,
    };
  }

  persistVerifiedCredential(input: {
    registrationVerified: true;
    credentialId: string;
    merchantId: string;
    actorId: string;
    publicKeyPem: string;
    rpId: string;
    origin: string;
    signCount?: number;
  }): void {
    if (input.registrationVerified !== true) {
      throw new WorkbenchConfirmationError("invalid_registration", "credential registration was not verified");
    }
    this.db
      .prepare(
        `INSERT INTO workbench_webauthn_credentials
         (credential_id, merchant_id, actor_id, public_key_pem, rp_id, origin, sign_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        requireText(input.credentialId, "credentialId"),
        requireText(input.merchantId, "merchantId"),
        requireText(input.actorId, "actorId"),
        requireText(input.publicKeyPem, "publicKeyPem"),
        requireText(input.rpId, "rpId"),
        requireHttpsOrigin(input.origin),
        input.signCount ?? 0,
        this.now(),
      );
  }

  private backupRoster(merchantId: string, actorId: string, origin: string) {
    const rows = this.db
      .prepare(
        `SELECT credential_id, rp_id, origin, public_key_pem FROM workbench_webauthn_credentials
       WHERE merchant_id=? AND actor_id=? AND revoked_at IS NULL ORDER BY credential_id`,
      )
      .all(merchantId, actorId) as Array<
      Pick<CredentialRow, "credential_id" | "rp_id" | "origin" | "public_key_pem">
    >;
    const rpId = new URL(requireHttpsOrigin(origin)).hostname;
    if (rows.some((row) => row.rp_id !== rpId || row.origin !== origin)) return [];
    return rows;
  }

  backupCount(merchantId: string, actorId: string, origin: string) {
    return this.backupRoster(merchantId, actorId, origin).length;
  }

  // Only the short-lived hold and completed receipt survive restart. A
  // challenge, staged credential or login is never restored from this table.
  private holdDeviceOperation(ctx: BackupContext, kind: DeviceOperation, id: string, expiry: string) {
    inImmediateTransaction(this.db, () => {
      const now = this.now();
      if (!ctx.current() || !(Date.parse(now) < Date.parse(expiry))) return backupUnavailable();
      this.db.prepare(`DELETE FROM workbench_device_operations
        WHERE merchant_id=? AND actor_id=? AND completed_at IS NULL AND expires_at<=?`)
        .run(ctx.merchantId,ctx.actorId,now);
      this.db.prepare(`INSERT INTO workbench_device_operations
        (operation_digest,merchant_id,actor_id,kind,expires_at) VALUES (?,?,?,?,?)`)
        .run(deviceDigest(ctx,kind,"request",id),ctx.merchantId,ctx.actorId,kind,expiry);
    });
  }

  private completeDeviceOperation(ctx: BackupContext, kind: DeviceOperation, id: string,
    staged: NonNullable<BackupRequest["staged"]>, retired: number, stamp: string) {
    const reference = deviceReference(kind,staged.challenge);
    const key = staged.credential;
    const credential = backupDigest(["device-key",key.credentialId,key.publicKeyPem.trim()]);
    const saved = this.db.prepare(`UPDATE workbench_device_operations
      SET completed_at=?,receipt_digest=?,credential_digest=?,retired_count=?
      WHERE operation_digest=? AND merchant_id=? AND actor_id=? AND kind=?
        AND completed_at IS NULL AND expires_at>?`).run(
      stamp,deviceDigest(ctx,kind,"receipt",reference),credential,retired,
      deviceDigest(ctx,kind,"request",id),ctx.merchantId,ctx.actorId,kind,stamp);
    if (saved.changes !== 1 || !ctx.current()) return backupUnavailable();
    // A changed roster invalidates all outstanding ceremonies for this owner.
    this.db.prepare(`DELETE FROM workbench_device_operations
      WHERE merchant_id=? AND actor_id=? AND completed_at IS NULL`).run(ctx.merchantId,ctx.actorId);
  }

  deviceReceipt(ctx: BackupContext, kind: DeviceOperation, reference: string) {
    const format = kind === "recovery" ? /^recover_[a-f0-9]{64}$/ : /^backup_[a-f0-9]{64}$/;
    if (!format.test(reference) || !ctx.login || !ctx.current() || !/^bound_[a-f0-9]{64}$/.test(ctx.binding))
      return backupUnavailable();
    const row = this.db.prepare(`SELECT completed_at,retired_count,credential_digest FROM workbench_device_operations
      WHERE receipt_digest=? AND merchant_id=? AND actor_id=? AND kind=? AND completed_at IS NOT NULL`)
      .get(deviceDigest(ctx,kind,"receipt",reference),ctx.merchantId,ctx.actorId,kind);
    const unknown = {status:"unverified"} as const;
    if (!row || typeof row.completed_at!=="string" || !Number.isFinite(Date.parse(row.completed_at)) ||
        new Date(row.completed_at).toISOString()!==row.completed_at || typeof row.retired_count!=="number" ||
        !Number.isSafeInteger(row.retired_count) || row.retired_count<0) return unknown;
    const keys = this.db.prepare(`SELECT credential_id, public_key_pem, revoked_at FROM workbench_webauthn_credentials
      WHERE merchant_id=? AND actor_id=? AND origin=? AND rp_id=?`)
      .all(ctx.merchantId,ctx.actorId,ctx.origin,new URL(requireHttpsOrigin(ctx.origin)).hostname);
    const matched = keys.filter(key => backupDigest(["device-key",key.credential_id,key.public_key_pem])===row.credential_digest);
    if (matched.length !== 1 || !ctx.current()) return unknown;
    return {status:"completed", completed_at:row.completed_at, retired:row.retired_count,
      credential_state:matched[0]!.revoked_at===null ? "registered" : "revoked"} as const;
  }

  private backupOwner(ctx: BackupContext) {
    const { merchantId, actorId, origin, binding, login } = ctx;
    if (
      !merchantId ||
      !actorId ||
      !login ||
      !/^bound_[0-9a-f]{64}$/.test(binding) ||
      !ctx.current()
    )
      return backupUnavailable();
    const roster = this.backupRoster(merchantId, actorId, origin);
    if (!roster.length) return backupUnavailable();
    const scope = backupDigest([merchantId, actorId, origin, binding, login, roster]);
    return { scope, rpId: new URL(origin).hostname, roster };
  }

  private pendingBackup(ctx: BackupContext, id: string) {
    const owner = this.backupOwner(ctx),
      pending = this.backups.get(id);
    if (
      !pending ||
      pending.scope !== owner.scope ||
      !(Date.parse(this.now()) < Date.parse(pending.expires_at))
    )
      return backupUnavailable();
    return { ...owner, pending };
  }

  private deviceRegistrationOptions(ctx:BackupContext,rpId:string,roster:{credential_id:string}[]){
    return generateRegistrationOptions({
      rpName: "Kiwi",
      rpID: rpId,
      userName: ctx.actorId,
      userDisplayName: ctx.actorId,
      userID: createHash("sha256")
        .update(ctx.merchantId + "\0" + ctx.actorId)
        .digest(),
      timeout: 300000,
      attestationType: "none",
      excludeCredentials: roster.map((row) => ({ id: row.credential_id })),
      authenticatorSelection: { userVerification: "required", residentKey: "preferred" },
      supportedAlgorithmIDs: [COSEALG.ES256],
    });
  }

  async beginBackup(ctx: BackupContext) {
    const { scope, rpId, roster } = this.backupOwner(ctx);
    const now = Date.parse(this.now());
    for (const [id, item] of this.backups)
      if (Date.parse(item.expires_at) <= now) this.backups.delete(id);
    const options=await this.deviceRegistrationOptions(ctx,rpId,roster);
    if (this.backups.size >= 64 || this.backupOwner(ctx).scope !== scope)
      return backupUnavailable();
    const id = "backup_" + randomBytes(24).toString("base64url");
    const expires_at = new Date(now + 300000).toISOString();
    this.holdDeviceOperation(ctx,"backup",id,expires_at);
    this.backups.set(id, { scope, challenge: options.challenge, expires_at });
    return { request_id: id, options, expires_at };
  }

  async stageBackup(ctx: BackupContext, id: string, response: RegistrationResponseJSON) {
    const { pending, rpId, roster } = this.pendingBackup(ctx, id);
    if (pending.staged) return backupUnavailable();
    const credential = await this.verifiedRegistration(
      { challenge: pending.challenge, origin: ctx.origin, rp_id: rpId },
      response,
    );
    // The new credential has no authority until an already enrolled credential signs
    // this exact request. Never reactivate an old key under another identifier.
    if (
      this.pendingBackup(ctx, id).pending !== pending ||
      pending.staged ||
      this.db
        .prepare(
          "SELECT 1 FROM workbench_webauthn_credentials WHERE credential_id=? OR public_key_pem=? LIMIT 1",
        )
        .get(credential.credentialId, credential.publicKeyPem)
    )
      return backupUnavailable();
    const challenge = backupDigest([
      pending.scope,
      id,
      pending.challenge,
      pending.expires_at,
      credential,
    ]);
    pending.staged = { challenge, credential };
    return {
      request_ref: deviceReference("backup",challenge),
      challenge,
      rp_id: rpId,
      expires_at: pending.expires_at,
      allow_credentials: roster.map((row) => ({
        id: row.credential_id,
        type: "public-key" as const,
      })),
    };
  }

  confirmBackup(ctx: BackupContext, id: string, assertion: WebAuthnAssertionInput) {
    const result = inImmediateTransaction(this.db, () => {
      const { pending, rpId, roster } = this.pendingBackup(ctx, id);
      const staged = pending.staged;
      if (!staged || !roster.some((c) => c.credential_id === assertion.credentialId))
        return backupUnavailable();
      const old = this.requireCredential(assertion.credentialId, ctx.merchantId, ctx.actorId);
      const next = verifyAssertion(
        { challenge: staged.challenge, expires_at: pending.expires_at },
        old,
        assertion,
        this.now(),
      );
      if (
        next < old.sign_count ||
        this.db
          .prepare(
            "SELECT 1 FROM workbench_webauthn_credentials WHERE credential_id=? OR public_key_pem=? LIMIT 1",
          )
          .get(staged.credential.credentialId, staged.credential.publicKeyPem)
      )
        return backupUnavailable();
      const updated = this.db
        .prepare(
          "UPDATE workbench_webauthn_credentials SET sign_count=? WHERE credential_id=? AND sign_count=? AND revoked_at IS NULL",
        )
        .run(next, old.credential_id, old.sign_count);
      if (updated.changes !== 1) return backupUnavailable();
      this.persistVerifiedCredential({
        registrationVerified: true,
        ...staged.credential,
        merchantId: ctx.merchantId,
        actorId: ctx.actorId,
        origin: ctx.origin,
        rpId,
      });
      this.completeDeviceOperation(ctx,"backup",id,staged,0,this.now());
      return { status: "registered", credential_count: roster.length + 1 };
    });
    this.backups.delete(id);
    return result;
  }

  // An expired request or process restart discards the staged key. A durable
  // grant receipt, retirement of old credentials and enrollment commit together.
  recoveryStatus(merchantId:string,actorId:string,origin:string){
    const rp=new URL(requireHttpsOrigin(origin)).hostname;
    const roster=this.db.prepare("SELECT origin,rp_id FROM workbench_webauthn_credentials WHERE merchant_id=? AND actor_id=?")
      .all(merchantId,actorId);
    const last=this.db.prepare(`SELECT used_at FROM workbench_webauthn_registrations
      WHERE merchant_id=? AND actor_id=? AND origin=? AND rp_id=? AND used_at IS NOT NULL
      AND substr(registration_id,1,14)='wrg_recovered_' AND length(registration_id)=78
      ORDER BY used_at DESC LIMIT 1`).get(merchantId,actorId,origin,rp);
    const at=last?.used_at;
    return {
      eligible:roster.length>0&&roster.every(row=>row.origin===origin&&row.rp_id===rp),
      completedAt:typeof at==="string"&&Number.isFinite(Date.parse(at))&&new Date(at).toISOString()===at?at:undefined,
    };
  }

  private recoveryOwner(ctx:BackupContext){
    const {merchantId,actorId,origin,binding,login}=ctx;
    if(!merchantId||!actorId||!login||!/^bound_[a-f0-9]{64}$/.test(binding)||!ctx.current())
      return backupUnavailable();
    const rpId=new URL(requireHttpsOrigin(origin)).hostname;
    const roster=this.db.prepare(
      "SELECT credential_id,public_key_pem,rp_id,origin,sign_count,created_at,revoked_at FROM workbench_webauthn_credentials WHERE merchant_id=? AND actor_id=? ORDER BY credential_id"
    ).all(merchantId,actorId) as Array<Pick<CredentialRow,"credential_id"|"rp_id"|"origin"|"revoked_at">>;
    if(!roster.length||roster.some(r=>r.origin!==origin||r.rp_id!==rpId))return backupUnavailable();
    const scope=backupDigest(["recovery",merchantId,actorId,origin,binding,login,roster]);
    return {rpId,roster,scope,active:roster.filter(row=>row.revoked_at===null).length};
  }

  private pendingRecovery(ctx:BackupContext,id:string){
    const owner=this.recoveryOwner(ctx),p=this.recoveries.get(id);
    if(!p||p.scope!==owner.scope||!(Date.parse(this.now())<Date.parse(p.expires_at)))return backupUnavailable();
    return {...owner,p};
  }

  async beginRecovery(ctx:BackupContext){
    const {scope,roster,rpId,active}=this.recoveryOwner(ctx);
    const now=Date.parse(this.now());
    for(const [id,row] of this.recoveries)if(Date.parse(row.expires_at)<=now)this.recoveries.delete(id);
    const options=await this.deviceRegistrationOptions(ctx,rpId,roster);
    if(this.recoveries.size>=64||this.recoveryOwner(ctx).scope!==scope)return backupUnavailable();
    const id="restore_"+randomBytes(24).toString("base64url"),expires_at=new Date(now+300000).toISOString();
    this.holdDeviceOperation(ctx,"recovery",id,expires_at);
    this.recoveries.set(id,{scope,challenge:options.challenge,expires_at});
    return {request_id:id,expires_at,options,retire_count:active};
  }

  async stageRecovery(ctx:BackupContext,id:string,response:RegistrationResponseJSON){
    const {p,rpId,active}=this.pendingRecovery(ctx,id);
    if(p.staged)return backupUnavailable();
    const credential=await this.verifiedRegistration({challenge:p.challenge,origin:ctx.origin,rp_id:rpId},response);
    if(this.pendingRecovery(ctx,id).p!==p||p.staged||
       this.db.prepare("SELECT 1 FROM workbench_webauthn_credentials WHERE credential_id=? OR public_key_pem=? LIMIT 1")
         .get(credential.credentialId,credential.publicKeyPem)) return backupUnavailable();
    p.preparedAt=this.now();
    const challenge=backupDigest(["replace-all",p.scope,id,p.challenge,p.expires_at,p.preparedAt,credential]);
    p.staged={challenge,credential};
    return {request_ref:deviceReference("recovery",challenge),challenge,
      credential_id:credential.credentialId,rp_id:rpId,retire_count:active,expires_at:p.expires_at};
  }

  confirmRecovery(ctx:BackupContext,id:string,retireCount:number,assertion:WebAuthnAssertionInput,
    authorize:(reference:string)=>{grantId:string;issuedAt:string;expiresAt:string}|undefined){
    const result=inImmediateTransaction(this.db,()=>{
      const {p,rpId,active}=this.pendingRecovery(ctx,id);
      if(!p.staged||!p.preparedAt||active!==retireCount)return backupUnavailable();
      const {challenge,credential}=p.staged;
      const reference=deviceReference("recovery",challenge);
      const grant=authorize(reference),stamp=this.now();
      if(!grant || !/^[a-f0-9]{64}$/.test(grant.grantId) ||
         !(Date.parse(p.preparedAt)<=Date.parse(grant.issuedAt)&&Date.parse(grant.issuedAt)<=Date.parse(stamp)&&
           Date.parse(stamp)<Date.parse(grant.expiresAt)&&Date.parse(stamp)<Date.parse(p.expires_at))||
         assertion.credentialId!==credential.credentialId||
         this.db.prepare("SELECT 1 FROM workbench_webauthn_credentials WHERE credential_id=? OR public_key_pem=? LIMIT 1")
           .get(credential.credentialId,credential.publicKeyPem))return backupUnavailable();
      const count=verifyAssertion({challenge,expires_at:p.expires_at},{
        merchant_id:ctx.merchantId,actor_id:ctx.actorId,origin:ctx.origin,rp_id:rpId,revoked_at:null,
        credential_id:credential.credentialId,public_key_pem:credential.publicKeyPem,sign_count:credential.signCount
      },assertion,stamp);
      if(count<credential.signCount||!ctx.current())return backupUnavailable();
      const saved=this.db.prepare(`INSERT OR IGNORE INTO workbench_webauthn_registrations
        (registration_id,merchant_id,actor_id,challenge,rp_id,origin,expires_at,created_at,used_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run("wrg_recovered_"+grant.grantId,ctx.merchantId,ctx.actorId,
        challenge,rpId,ctx.origin,p.expires_at,p.preparedAt,stamp);
      if(saved.changes!==1)return backupUnavailable();
      const revoked=this.db.prepare("UPDATE workbench_webauthn_credentials SET revoked_at=? WHERE merchant_id=? AND actor_id=? AND revoked_at IS NULL")
        .run(stamp,ctx.merchantId,ctx.actorId);
      if(revoked.changes!==active)return backupUnavailable();
      this.db.prepare("UPDATE workbench_webauthn_registrations SET expires_at=? WHERE merchant_id=? AND actor_id=? AND used_at IS NULL AND expires_at>?")
        .run(stamp,ctx.merchantId,ctx.actorId,stamp);
      // Do not transfer unsigned challenges to the replacement credential.
      // No candidate, decision, receipt or outbox item is consumed or removed.
      this.db.prepare("UPDATE workbench_confirmation_requests SET expires_at=? WHERE merchant_id=? AND actor_id=? AND consumed_at IS NULL AND expires_at>?")
        .run(stamp,ctx.merchantId,ctx.actorId,stamp);
      this.persistVerifiedCredential({registrationVerified:true,merchantId:ctx.merchantId,actorId:ctx.actorId,
        origin:ctx.origin,rpId,credentialId:credential.credentialId,publicKeyPem:credential.publicKeyPem,signCount:count});
      this.completeDeviceOperation(ctx,"recovery",id,p.staged,active,stamp);
      return {status:"recovered",credential_count:1,retired:active};
    });
    this.recoveries.delete(id);
    return result;
  }

  revokeCredential(credentialId: string, merchantId: string, actorId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE workbench_webauthn_credentials SET revoked_at = ?
         WHERE credential_id = ? AND merchant_id = ? AND actor_id = ? AND revoked_at IS NULL`,
      )
      .run(this.now(), credentialId, merchantId, actorId);
    return result.changes === 1;
  }

  hasUsableCredential(merchantId: string, actorId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 present FROM workbench_webauthn_credentials
         WHERE merchant_id=? AND actor_id=? AND revoked_at IS NULL LIMIT 1`,
      )
      .get(merchantId, actorId) as { present: number } | undefined;
    return row?.present === 1;
  }

  verifyCommittedDecision(input: {
    operationId: string;
    candidateId: string;
    actorId: string;
    decision: "approve" | "reject";
    actionDigest: string;
  }): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 matched FROM workbench_approval_decisions
         WHERE operation_id=? AND candidate_id=? AND actor_id=? AND decision=? AND action_digest=?`,
      )
      .get(
        input.operationId,
        input.candidateId,
        input.actorId,
        input.decision,
        input.actionDigest,
      ) as { matched: number } | undefined;
    return row?.matched === 1;
  }

  snapshotForOperation(operationId: string): Record<string, unknown> | undefined {
    const row = this.db
      .prepare(
        `SELECT r.snapshot_json FROM workbench_approval_decisions d
         JOIN workbench_confirmation_requests r ON r.confirmation_id=d.confirmation_id
         WHERE d.operation_id=?`,
      )
      .get(operationId) as { snapshot_json: string } | undefined;
    if (row === undefined) return undefined;
    return JSON.parse(row.snapshot_json) as Record<string, unknown>;
  }

  authorizationSnapshotForOperation(operationId: string): Record<string, unknown> | undefined {
    const authorization = this.snapshotForOperation(operationId)?.["decision_authorization"];
    return authorization !== null && typeof authorization === "object" && !Array.isArray(authorization)
      ? (authorization as Record<string, unknown>)
      : undefined;
  }

  /** Only reuse an unsigned locator for the identical owner-reviewed service
   * snapshot. A committed decision is terminal even while its worker is pending. */
  pendingServiceConfirmation(input: {
    merchantId: string; actorId: string; candidateId: string; decision: "approve" | "reject";
    actionDigest: string; actionSnapshot: Readonly<Record<string, unknown>>;
  }) {
    if (input.actionSnapshot.tool !== "kiwi_workbench_service_resume" ||
        this.readDecision(input.merchantId, input.candidateId, 1)) {
      throw new WorkbenchConfirmationError("confirmation_expired", "service decision unavailable");
    }
    const row = this.db.prepare(
      `SELECT operation_id, request_ref, expires_at FROM workbench_confirmation_requests
       WHERE merchant_id=? AND actor_id=? AND candidate_id=? AND decision=? AND action_digest=?
       AND snapshot_json=? AND approval_generation=1 AND expected_version=1 AND consumed_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
    ).get(input.merchantId,input.actorId,input.candidateId,input.decision,input.actionDigest,
      JSON.stringify(input.actionSnapshot)) as {operation_id:string;request_ref:string;expires_at:string}|undefined;
    const now = Date.parse(this.now());
    if (!row || !(Date.parse(row.expires_at) > now && Date.parse(row.expires_at) <= now + 300000)) return;
    return {operation_id:row.operation_id,request_ref:row.request_ref,expires_at:row.expires_at};
  }

  createRequest(input: {
    merchantId: string;
    actorId: string;
    candidateId: string;
    approvalGeneration: number;
    decision: "approve" | "reject";
    operationId: string;
    actionDigest: string;
    actionSnapshot: Readonly<Record<string, unknown>>;
    expectedVersion: number;
    expiresAt: string;
  }): ConfirmationRequest {
    const nowMs = Date.parse(this.now());
    const expiresMs = Date.parse(input.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs || expiresMs > nowMs + 5 * 60 * 1000) {
      throw new WorkbenchConfirmationError(
        "confirmation_expired",
        "confirmation expiry must be in the next five minutes",
      );
    }
    if (!Number.isInteger(input.approvalGeneration) || input.approvalGeneration < 1) {
      throw new Error("approvalGeneration must be a positive integer");
    }
    if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 0) {
      throw new Error("expectedVersion must be a non-negative integer");
    }
    const confirmationId = `wcf_${randomBytes(18).toString("base64url")}`;
    const requestRef = `wcr_${randomBytes(32).toString("base64url")}`;
    const challenge = randomBytes(32).toString("base64url");
    this.db
      .prepare(
        `INSERT INTO workbench_confirmation_requests
         (confirmation_id, request_ref, merchant_id, actor_id, candidate_id, approval_generation,
          decision, operation_id, action_digest, snapshot_json, expected_version, challenge,
          expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        confirmationId,
        requestRef,
        requireText(input.merchantId, "merchantId"),
        requireText(input.actorId, "actorId"),
        requireText(input.candidateId, "candidateId"),
        input.approvalGeneration,
        input.decision,
        requireText(input.operationId, "operationId"),
        requireSha256(input.actionDigest),
        JSON.stringify(input.actionSnapshot),
        input.expectedVersion,
        challenge,
        input.expiresAt,
        this.now(),
      );
    return { confirmationId, requestRef, challenge, expiresAt: input.expiresAt };
  }

  requestProjection(input: {
    confirmationId: string;
    merchantId: string;
    actorId: string;
  }): {
    confirmation_id: string;
    candidate_id: string;
    decision: "approve" | "reject";
    operation_id: string;
    expected_version: number;
    snapshot: Record<string, unknown>;
    expires_at: string;
  } {
    const row = this.requireRequest(input.confirmationId);
    if (row.merchant_id !== input.merchantId || row.actor_id !== input.actorId) {
      throw new WorkbenchConfirmationError(
        "confirmation_binding_mismatch",
        "confirmation belongs to another merchant or actor",
      );
    }
    const snapshotRow = this.db
      .prepare("SELECT snapshot_json FROM workbench_confirmation_requests WHERE confirmation_id=?")
      .get(input.confirmationId) as { snapshot_json: string };
    return {
      confirmation_id: row.confirmation_id,
      candidate_id: row.candidate_id,
      decision: row.decision,
      operation_id: row.operation_id,
      expected_version: row.expected_version,
      snapshot: JSON.parse(snapshotRow.snapshot_json) as Record<string, unknown>,
      expires_at: row.expires_at,
    };
  }

  requestProjectionByRef(input: {
    requestRef: string;
    merchantId: string;
    actorId: string;
  }): ReturnType<WorkbenchConfirmationStore["requestProjection"]> {
    const row = this.db
      .prepare(
        `SELECT confirmation_id FROM workbench_confirmation_requests
         WHERE request_ref=? AND merchant_id=? AND actor_id=?`,
      )
      .get(input.requestRef, input.merchantId, input.actorId) as
      | { confirmation_id: string }
      | undefined;
    if (row === undefined) {
      throw new WorkbenchConfirmationError(
        "confirmation_not_found",
        "unknown confirmation request reference",
      );
    }
    return this.requestProjection({
      confirmationId: row.confirmation_id,
      merchantId: input.merchantId,
      actorId: input.actorId,
    });
  }

  assertionOptions(input: {
    confirmationId: string;
    merchantId: string;
    actorId: string;
  }): {
    challenge: string;
    rp_id: string;
    allow_credentials: Array<{ id: string; type: "public-key" }>;
    user_verification: "required";
    expires_at: string;
  } {
    const row = this.requireRequest(input.confirmationId);
    if (row.merchant_id !== input.merchantId || row.actor_id !== input.actorId) {
      throw new WorkbenchConfirmationError(
        "confirmation_binding_mismatch",
        "confirmation belongs to another merchant or actor",
      );
    }
    const credentials = this.db
      .prepare(
        `SELECT credential_id, rp_id FROM workbench_webauthn_credentials
         WHERE merchant_id=? AND actor_id=? AND revoked_at IS NULL ORDER BY credential_id`,
      )
      .all(input.merchantId, input.actorId) as Array<{ credential_id: string; rp_id: string }>;
    if (credentials.length === 0) {
      throw new WorkbenchConfirmationError(
        "credential_unavailable",
        "actor has no verified, non-revoked WebAuthn credential",
      );
    }
    const rpId = credentials[0]!.rp_id;
    if (credentials.some((credential) => credential.rp_id !== rpId)) {
      throw new WorkbenchConfirmationError(
        "credential_unavailable",
        "actor credentials do not share the confirmation RP ID",
      );
    }
    return {
      challenge: row.challenge,
      rp_id: rpId,
      allow_credentials: credentials.map((credential) => ({
        id: credential.credential_id,
        type: "public-key" as const,
      })),
      user_verification: "required",
      expires_at: row.expires_at,
    };
  }

  finalizeDecision(input: {
    confirmationId: string;
    merchantId: string;
    actorId: string;
    candidateId: string;
    approvalGeneration: number;
    decision: "approve" | "reject";
    actionDigest: string;
    expectedVersion: number;
    assertion: WebAuthnAssertionInput;
  }): DecisionOutcome {
    const request = this.requireRequest(input.confirmationId);
    assertRequestBinding(request, input);
    const credential = this.requireCredential(
      input.assertion.credentialId,
      input.merchantId,
      input.actorId,
    );
    const nextSignCount = verifyAssertion(request, credential, input.assertion, this.now());

    try {
      return inImmediateTransaction(this.db, (): DecisionOutcome => {
        const freshRequest = this.requireRequest(input.confirmationId);
        assertRequestBinding(freshRequest, input);
        const freshCredential = this.requireCredential(
          input.assertion.credentialId,
          input.merchantId,
          input.actorId,
        );
        if (freshCredential.sign_count !== credential.sign_count) {
          throw new WorkbenchConfirmationError("assertion_invalid", "credential counter changed");
        }
        const existing = this.readDecision(
          input.merchantId,
          input.candidateId,
          input.approvalGeneration,
        );
        if (existing !== undefined) {
          // 已决定早退：此刻只有只读语句，fn 内 return 由 wrapper 提交空事务——
          // 与原 rollback 完全等价（零持久效果），且不经下方 catch 的 winner 重查。
          return {
            kind: "already_decided",
            decision: existing.decision,
            operationId: existing.operation_id,
            actorId: existing.actor_id,
          };
        }
        const stamp = this.now();
        this.db
          .prepare(
            `UPDATE workbench_webauthn_credentials SET sign_count = ?
             WHERE credential_id = ? AND sign_count = ? AND revoked_at IS NULL`,
          )
          .run(nextSignCount, freshCredential.credential_id, freshCredential.sign_count);
        const consumed = this.db
          .prepare(
            `UPDATE workbench_confirmation_requests SET consumed_at = ?
             WHERE confirmation_id = ? AND consumed_at IS NULL AND expires_at > ?`,
          )
          .run(stamp, freshRequest.confirmation_id, stamp);
        if (consumed.changes !== 1) {
          throw new WorkbenchConfirmationError("confirmation_consumed", "confirmation was already consumed");
        }
        this.db
          .prepare(
            `INSERT INTO workbench_approval_decisions
             (merchant_id, candidate_id, approval_generation, decision, actor_id, confirmation_id,
              operation_id, action_digest, decided_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.merchantId,
            input.candidateId,
            input.approvalGeneration,
            input.decision,
            input.actorId,
            freshRequest.confirmation_id,
            freshRequest.operation_id,
            input.actionDigest,
            stamp,
          );
        this.db
          .prepare(
            `INSERT INTO workbench_approval_operations
             (operation_id, merchant_id, candidate_id, approval_generation, status, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'accepted', ?, ?)`,
          )
          .run(
            freshRequest.operation_id,
            input.merchantId,
            input.candidateId,
            input.approvalGeneration,
            stamp,
            stamp,
          );
        this.db
          .prepare(
            `INSERT INTO workbench_approval_outbox
             (merchant_id, operation_id, action_step, fencing_token, status, created_at)
             VALUES (?, ?, 'execute-approved-candidate', 0, 'pending', ?)`,
          )
          .run(input.merchantId, freshRequest.operation_id, stamp);
        return { kind: "decided", decision: input.decision, operationId: freshRequest.operation_id };
      });
    } catch (error) {
      // 并发败者补偿（原手写 catch 语义逐字保留）：wrapper 已回滚，这里重查
      // 是否已有 winner 先落地——有则按 already_decided 正常返回，否则原样抛出。
      const winner = this.readDecision(
        input.merchantId,
        input.candidateId,
        input.approvalGeneration,
      );
      if (winner !== undefined) {
        return {
          kind: "already_decided",
          decision: winner.decision,
          operationId: winner.operation_id,
          actorId: winner.actor_id,
        };
      }
      throw error;
    }
  }

  private requireRequest(confirmationId: string): ConfirmationRow {
    const row = this.db
      .prepare("SELECT * FROM workbench_confirmation_requests WHERE confirmation_id = ?")
      .get(confirmationId) as unknown as ConfirmationRow | undefined;
    if (row === undefined) {
      throw new WorkbenchConfirmationError("confirmation_not_found", "unknown confirmation request");
    }
    if (row.consumed_at !== null) {
      throw new WorkbenchConfirmationError("confirmation_consumed", "confirmation was already consumed");
    }
    if (Date.parse(row.expires_at) <= Date.parse(this.now())) {
      throw new WorkbenchConfirmationError("confirmation_expired", "confirmation has expired");
    }
    return row;
  }

  private requireCredential(credentialId: string, merchantId: string, actorId: string): CredentialRow {
    const row = this.db
      .prepare(
        `SELECT * FROM workbench_webauthn_credentials
         WHERE credential_id = ? AND merchant_id = ? AND actor_id = ? AND revoked_at IS NULL`,
      )
      .get(credentialId, merchantId, actorId) as unknown as CredentialRow | undefined;
    if (row === undefined) {
      throw new WorkbenchConfirmationError("credential_unavailable", "credential is missing, revoked or belongs to another actor");
    }
    return row;
  }

  private readDecision(
    merchantId: string,
    candidateId: string,
    approvalGeneration: number,
  ): DecisionRow | undefined {
    return this.db
      .prepare(
        `SELECT decision, operation_id, actor_id FROM workbench_approval_decisions
         WHERE merchant_id = ? AND candidate_id = ? AND approval_generation = ?`,
      )
      .get(merchantId, candidateId, approvalGeneration) as unknown as DecisionRow | undefined;
  }
}

function assertRequestBinding(
  request: ConfirmationRow,
  input: {
    merchantId: string;
    actorId: string;
    candidateId: string;
    approvalGeneration: number;
    decision: "approve" | "reject";
    actionDigest: string;
    expectedVersion: number;
  },
): void {
  if (
    request.merchant_id !== input.merchantId ||
    request.actor_id !== input.actorId ||
    request.candidate_id !== input.candidateId ||
    request.approval_generation !== input.approvalGeneration ||
    request.decision !== input.decision ||
    request.action_digest !== input.actionDigest ||
    request.expected_version !== input.expectedVersion
  ) {
    throw new WorkbenchConfirmationError(
      "confirmation_binding_mismatch",
      "confirmation does not match the actor, action snapshot or object version",
    );
  }
}

function verifyAssertion(
  request: Pick<ConfirmationRow,"expires_at"|"challenge">,
  credential: CredentialRow,
  assertion: WebAuthnAssertionInput,
  now: string,
): number {
  if (Date.parse(request.expires_at) <= Date.parse(now)) {
    throw new WorkbenchConfirmationError("confirmation_expired", "confirmation has expired");
  }
  let clientData: Buffer;
  let authenticatorData: Buffer;
  let signature: Buffer;
  let client: Record<string, unknown>;
  try {
    clientData = Buffer.from(assertion.clientDataJSON, "base64url");
    authenticatorData = Buffer.from(assertion.authenticatorData, "base64url");
    signature = Buffer.from(assertion.signature, "base64url");
    client = JSON.parse(clientData.toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new WorkbenchConfirmationError("assertion_invalid", "assertion encoding is invalid");
  }
  if (
    client["type"] !== "webauthn.get" ||
    client["challenge"] !== request.challenge ||
    client["origin"] !== credential.origin ||
    client["crossOrigin"] === true
  ) {
    throw new WorkbenchConfirmationError("assertion_invalid", "client data binding is invalid");
  }
  if (authenticatorData.length < 37) {
    throw new WorkbenchConfirmationError("assertion_invalid", "authenticator data is too short");
  }
  const expectedRpHash = createHash("sha256").update(credential.rp_id).digest();
  if (!timingSafeEqual(authenticatorData.subarray(0, 32), expectedRpHash)) {
    throw new WorkbenchConfirmationError("assertion_invalid", "RP ID hash mismatch");
  }
  const flags = authenticatorData[32] ?? 0;
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new WorkbenchConfirmationError("assertion_invalid", "user presence and verification are required");
  }
  const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
  if (!verifySignature("sha256", signed, credential.public_key_pem, signature)) {
    throw new WorkbenchConfirmationError("assertion_invalid", "assertion signature is invalid");
  }
  const nextSignCount = authenticatorData.readUInt32BE(33);
  if (nextSignCount !== 0 && nextSignCount <= credential.sign_count) {
    throw new WorkbenchConfirmationError("assertion_invalid", "credential counter did not advance");
  }
  return nextSignCount;
}

function requireText(value: string, field: string): string {
  const text = String(value ?? "").trim();
  if (text === "") throw new Error(`${field} must be non-empty`);
  return text;
}

function requireSha256(value: string): string {
  const text = requireText(value, "actionDigest");
  if (!/^sha256:[0-9a-f]{64}$/.test(text)) throw new Error("actionDigest must be sha256:<64 lowercase hex>");
  return text;
}

function requireHttpsOrigin(value: string): string {
  const text = requireText(value, "origin");
  const url = new URL(text);
  if (url.protocol !== "https:" || url.origin !== text || url.pathname !== "/") {
    throw new Error("origin must be an exact HTTPS origin without path, query or fragment");
  }
  return text;
}

