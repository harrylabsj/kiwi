/** Independent device verifier. Only the trusted Runtime pins its public key.
 * The private delivery process has no authority to enroll a credential. */
import { createHash, createPublicKey, verify } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { inImmediateTransaction } from "../merchant-core/storage/transaction.js";
import { jwkThumbprint } from "../trust/binding/thumbprint.js";
import { DEVICE_PROTOCOL, devicePin } from "./device-continuity.js";
import { canonicalize } from "../negotiation/jcs.js";

export const FIRST_DEVICE = "kiwi.first-owner-device.v1";
export const RECOVER_DEVICE = "kiwi.owner-device-recovery.v1";
const DOMAIN = DEVICE_PROTOCOL;
type Scope = { merchantId: string; actorId: string; origin: string };
type Authorization = {
  purpose: typeof FIRST_DEVICE | typeof RECOVER_DEVICE;
  merchant_id: string;
  actor_id: string;
  origin: string;
  binding_ref: string;
  request_ref?: string;
  issued_at: string;
  expires_at: string;
  code_sha256: string;
};
type Decision = { purpose: typeof DOMAIN; action: "authorize" | "withdraw"; grant: Authorization };
type Pin = { merchant_id: string; actor_id: string; origin: string; public_key: string };
type DeliveryResult = "recorded" | "withdrawn" | "completed";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const hex = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const exact = (obj: unknown, keys: string) =>
  !!obj &&
  typeof obj === "object" &&
  !Array.isArray(obj) &&
  Object.keys(obj).sort().join(",") === keys;

const schema = `
CREATE TABLE IF NOT EXISTS owner_device_authority (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  merchant_id TEXT NOT NULL, actor_id TEXT NOT NULL, origin TEXT NOT NULL, public_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS owner_device_authorizations (
  grant_id TEXT PRIMARY KEY, code_digest TEXT NOT NULL UNIQUE,
  target TEXT NOT NULL, grant_digest TEXT NOT NULL, document TEXT NOT NULL,
  expires_at TEXT NOT NULL, received_at TEXT NOT NULL, withdrawn_at TEXT, withdrawal_document TEXT,
  CHECK ((withdrawn_at IS NULL) = (withdrawal_document IS NULL))
);
CREATE INDEX IF NOT EXISTS owner_device_by_target ON owner_device_authorizations(target,expires_at);`;

function pin(db: DatabaseSync): Pin | undefined {
  const row = db.prepare("SELECT * FROM owner_device_authority WHERE singleton=1").get();
  return row as Pin | undefined;
}

function rejected(): never {
  throw new Error("Independent device authorization unavailable");
}

function validate(raw: string, owner: Pin, now: number): Decision {
  if (Buffer.byteLength(raw) > 4096 || !Number.isSafeInteger(now)) return rejected();
  const envelope = JSON.parse(raw);
  if (
    !exact(envelope, "decision,signature") ||
    canonicalize(envelope) !== raw ||
    typeof envelope.signature !== "string" ||
    !/^[0-9a-f]{128}$/.test(envelope.signature)
  )
    return rejected();
  const d: Decision = envelope.decision;
  if (
    !exact(d, "action,grant,purpose") ||
    d.purpose !== DOMAIN ||
    (d.action !== "authorize" && d.action !== "withdraw")
  )
    return rejected();
  const g = d.grant;
  const fields = "actor_id,binding_ref,code_sha256,expires_at,issued_at,merchant_id,origin,purpose";
  const recovery = g?.purpose === RECOVER_DEVICE;
  if (
    !exact(g, fields + (recovery ? ",request_ref" : "")) ||
    (!recovery && g.purpose !== FIRST_DEVICE) ||
    (recovery &&
      (typeof g.request_ref !== "string" || !/^recover_[a-f0-9]{64}$/.test(g.request_ref))) ||
    g.actor_id !== owner.actor_id ||
    g.merchant_id !== owner.merchant_id ||
    g.origin !== owner.origin ||
    typeof g.binding_ref !== "string" ||
    !/^bound_[a-f0-9]{64}$/.test(g.binding_ref) ||
    !hex(g.code_sha256) ||
    typeof g.issued_at !== "string" ||
    typeof g.expires_at !== "string"
  )
    return rejected();
  const start = Date.parse(g.issued_at),
    end = Date.parse(g.expires_at);
  if (
    !(start <= now && now < end && end - start <= 300000) ||
    new Date(start).toISOString() !== g.issued_at ||
    new Date(end).toISOString() !== g.expires_at
  )
    return rejected();
  const key = createPublicKey({
    format: "jwk",
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: Buffer.from(owner.public_key, "hex").toString("base64url"),
    },
  });
  if (!verify(null, Buffer.from(canonicalize(d)), key, Buffer.from(envelope.signature, "hex")))
    return rejected();
  return d;
}

function target(purpose: string, binding: string, reference?: string) {
  return hash(canonicalize([purpose, binding, reference ?? null]));
}

// A valid signature only records the external decision. Runtime checks the live
// binding, signed-in owner and exact WebAuthn ceremony again when it is used.
export function receiveDeviceDecision(
  db: DatabaseSync,
  raw: string,
  clock = Date.now,
): DeliveryResult {
  return inImmediateTransaction(db, () => {
    const owner = pin(db);
    if (!owner || !hex(owner.public_key)) return rejected();
    const stamp = clock();
    const decision = validate(raw, owner, stamp);
    const g = decision.grant;
    const grantId = hash(g.purpose + "\0" + g.code_sha256);
    const digest = hash(canonicalize(g));
    const key = target(g.purpose, g.binding_ref, g.request_ref);
    const withdraw = decision.action === "withdraw";
    const now = new Date(stamp).toISOString();
    const existing = db
      .prepare("SELECT * FROM owner_device_authorizations WHERE code_digest=?")
      .get(g.code_sha256);
    if (
      existing &&
      (existing.grant_digest !== digest || existing.grant_id !== grantId || existing.target !== key)
    )
      return rejected();
    if (existing?.withdrawn_at != null) return "withdrawn";
    if (existing && !withdraw && existing.document !== raw) return rejected();
    const registration = (g.purpose === FIRST_DEVICE ? "wrg_first_" : "wrg_recovered_") + grantId;
    const used = db
      .prepare("SELECT used_at FROM workbench_webauthn_registrations WHERE registration_id=?")
      .get(registration);
    if (used?.used_at != null) return "completed";
    if (!existing) {
      // Never silently replace an active grant. A withdrawn recovery request
      // must be staged again to get a new reference.
      const prior = db
        .prepare(
          `SELECT 1 FROM owner_device_authorizations WHERE target=?
          AND ((withdrawn_at IS NULL AND expires_at>?) OR ?=1) LIMIT 1`,
        )
        .get(key, now, g.purpose === RECOVER_DEVICE ? 1 : 0);
      if (prior && (!withdraw || g.purpose === RECOVER_DEVICE)) return rejected();
      db.prepare(
        `INSERT INTO owner_device_authorizations
        (grant_id,code_digest,target,grant_digest,document,expires_at,received_at,withdrawn_at,withdrawal_document)
        VALUES(?,?,?,?,?,?,?,?,?)`,
      ).run(
        grantId,
        g.code_sha256,
        key,
        digest,
        raw,
        g.expires_at,
        now,
        withdraw ? now : null,
        withdraw ? raw : null,
      );
    } else if (withdraw) {
      db.prepare(
        "UPDATE owner_device_authorizations SET withdrawn_at=?,withdrawal_document=? WHERE grant_id=?",
      ).run(now, raw, grantId);
    }
    if (withdraw && g.purpose === FIRST_DEVICE) {
      db.prepare(
        `UPDATE workbench_webauthn_registrations SET expires_at=? WHERE registration_id=?
        AND merchant_id=? AND actor_id=? AND used_at IS NULL AND expires_at>?`,
      ).run(now, registration, owner.merchant_id, owner.actor_id, now);
    }
    return withdraw ? "withdrawn" : "recorded";
  });
}

export type DeviceAuthority = {
  proof: () => string | null;
  read: (
    purpose: string,
    binding: string,
    now: number,
    reference?: string,
  ) => Authorization | undefined;
};

// undefined permits the existing private-file mode only on an unpinned store.
// null means unavailable: removing or changing the pin cannot enable fallback.
export function deviceAuthority(
  db: DatabaseSync,
  scope: Scope,
  publicKey?: string,
  runtimeThumbprint?: string,
): DeviceAuthority | null | undefined {
  const tables = db
    .prepare(
      "SELECT type FROM sqlite_master WHERE name IN ('owner_device_authority','owner_device_authorizations')",
    )
    .all();
  if (tables.length === 0 && publicKey === undefined) return undefined;
  if (tables.length && (tables.length !== 2 || tables.some((t) => t.type !== "table"))) return null;
  if (
    !hex(publicKey) ||
    /^0+$/.test(publicKey) ||
    !scope.actorId ||
    !scope.merchantId ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(scope.origin)
  )
    return null;
  if (
    jwkThumbprint({
      kty: "OKP",
      crv: "Ed25519",
      x: Buffer.from(publicKey, "hex").toString("base64url"),
    }) === runtimeThumbprint
  )
    return null;
  if (!tables.length) {
    inImmediateTransaction(db, () => {
      db.exec(schema);
      db.prepare("INSERT OR IGNORE INTO owner_device_authority VALUES(1,?,?,?,?)").run(
        scope.merchantId,
        scope.actorId,
        scope.origin,
        publicKey,
      );
    });
  }
  const current = () => {
    const stored = pin(db);
    return stored &&
      stored.public_key === publicKey &&
      stored.actor_id === scope.actorId &&
      stored.merchant_id === scope.merchantId &&
      stored.origin === scope.origin
      ? stored
      : undefined;
  };
  if (!current()) return null;
  return {
    proof: () => current() ? devicePin(db,scope.origin) ?? null : null,
    read(purpose, binding, now, reference) {
      const owner = current();
      if (!owner) return;
      const rows = db
        .prepare(
          `SELECT * FROM owner_device_authorizations
        WHERE target=? AND withdrawn_at IS NULL AND withdrawal_document IS NULL AND expires_at>? LIMIT 2`,
        )
        .all(target(purpose, binding, reference), new Date(now).toISOString());
      const row = rows[0];
      if (!row || rows.length !== 1 || typeof row.document !== "string") return;
      const registration =
        (purpose === FIRST_DEVICE ? "wrg_first_" : "wrg_recovered_") + row.grant_id;
      if (
        db
          .prepare(
            "SELECT 1 FROM workbench_webauthn_registrations WHERE registration_id=? AND used_at IS NOT NULL",
          )
          .get(registration)
      )
        return;
      const d = validate(row.document, owner, now);
      const g = d.grant;
      if (
        d.action !== "authorize" ||
        g.purpose !== purpose ||
        g.binding_ref !== binding ||
        g.request_ref !== reference ||
        g.code_sha256 !== row.code_digest ||
        g.expires_at !== row.expires_at ||
        hash(canonicalize(g)) !== row.grant_digest ||
        hash(purpose + "\0" + g.code_sha256) !== row.grant_id
      )
        return;
      return g;
    },
  };
}
