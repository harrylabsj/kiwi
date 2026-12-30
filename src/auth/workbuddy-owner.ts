import { createPublicKey, verify } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { IncomingMessage } from "node:http";
import { inImmediateTransaction } from "../merchant-core/storage/transaction.js";
import { operationDigest, OWNER_HEADER, type OwnerPath } from "./workbuddy-request.js";

export interface WorkBuddyPolicy {
  origin: string;
  merchantId: string;
  publicKeyHex?: string;
  appId?: string;
  originalScope?: string;
  configuredAppId?: string;
}
export type WorkBuddyCheck = (req: IncomingMessage, path: OwnerPath, body: string) => boolean;

// Only the independently configured original-deployment authority can establish
// the immutable pin. Neither a local OAuth session nor a first login can do so.
export function workBuddyGate(db: DatabaseSync, policy: WorkBuddyPolicy): WorkBuddyCheck {
  const { origin, publicKeyHex, appId, originalScope } = policy;
  const deny = (reason: string): WorkBuddyCheck => {
    process.stderr.write(
      "[kiwi-cloud] WorkBuddy 经营授权已停用 " + reason + "，请核对原始部署与签名配置。\n",
    );
    return () => false;
  };
  if (policy.configuredAppId !== undefined && policy.configuredAppId !== appId)
    return deny("APP_ID_CONFLICT");
  if (
    !originalScope ||
    !/^sha256:[a-f0-9]{64}$/.test(originalScope) ||
    !appId ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(appId)
  )
    return deny("INVALID_OWNER_CONFIGURATION");
  if (!publicKeyHex || !/^[a-f0-9]{64}$/.test(publicKeyHex)) return deny("INVALID_AUTHORITY_KEY");
  const key = createPublicKey({
    format: "der",
    type: "spki",
    key: Buffer.from("302a300506032b6570032100" + publicKeyHex, "hex"),
  });
  db.exec(`CREATE TABLE IF NOT EXISTS workbuddy_original_owner (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL,
    app TEXT NOT NULL, account TEXT NOT NULL, authority TEXT NOT NULL, merchant TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workbuddy_request_nonces (
    nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL);`);
  // Pin from deployment evidence before accepting traffic, never from a request.
  const { merchantId } = policy;
  if (!merchantId) return deny("MISSING_MERCHANT");
  inImmediateTransaction(db, () => {
    const first = db
      .prepare("INSERT OR IGNORE INTO workbuddy_original_owner VALUES(1,?,?,?,?,?)")
      .run(origin, appId, originalScope, publicKeyHex, merchantId);
    if (first.changes !== 1) return;
    // This is the single-store OAuth database. The same transaction pins
    // the original owner and retires that merchant's previous grants once.
    // Rollback cannot resurrect the old pairs by switching digest formats.
    const now = new Date().toISOString();
    db.prepare(
      "UPDATE oauth_tokens SET revoked_at=? WHERE merchant_id=? AND revoked_at IS NULL",
    ).run(now, merchantId);
    db.prepare("UPDATE oauth_codes SET used_at=? WHERE merchant_id=? AND used_at IS NULL").run(
      now,
      merchantId,
    );
    db.prepare(
      "UPDATE oauth_auth_requests SET expires_at=? WHERE merchant_id=? AND expires_at>?",
    ).run(now, merchantId, now);
    db.prepare("UPDATE oauth_consents SET expires_at=? WHERE merchant_id=? AND expires_at>?").run(
      now,
      merchantId,
      now,
    );
  });
  const pin = db.prepare(
    "SELECT 1 FROM workbuddy_original_owner WHERE singleton=1 AND origin=? AND app=? AND account=? AND authority=? AND merchant=?",
  );
  const matchesPin = () => !!pin.get(origin, appId, originalScope, publicKeyHex, merchantId);
  if (!matchesPin()) return deny("OWNER_PIN_CONFLICT");
  return (req, path, body) => {
    try {
      const field = req.headers[OWNER_HEADER];
      if (req.method !== "POST" || typeof field !== "string" || field.length > 512) return false;
      const parts = field.split(".");
      const [account, app, expires, nonce, signature] = parts;
      if (
        parts.length !== 5 ||
        account !== originalScope ||
        app !== appId ||
        !expires ||
        !/^\d{13}$/.test(expires) ||
        !nonce ||
        !/^[a-f0-9]{64}$/.test(nonce) ||
        !signature ||
        !/^[a-f0-9]{128}$/.test(signature)
      )
        return false;
      const now = Date.now();
      // Issuer adds 45s. Accept up to 45s of positive clock skew, without
      // accepting expired proofs or discarding replay protection early.
      if (+expires <= now || +expires > now + 90000) return false;
      const bearer = path === "/mcp" ? req.headers["x-kiwi-authorization"] : "";
      if (typeof bearer !== "string" || (path === "/mcp" && !/^Bearer \S+$/.test(bearer)))
        return false;
      const record = [
        "kiwi.workbuddy-operation.v1",
        origin,
        app,
        account,
        +expires,
        nonce,
        operationDigest(path, body, bearer),
      ];
      if (!verify(null, Buffer.from(JSON.stringify(record)), key, Buffer.from(signature, "hex")))
        return false;
      return inImmediateTransaction(db, () => {
        if (!matchesPin()) return false;
        db.prepare("DELETE FROM workbuddy_request_nonces WHERE expires<=?").run(now);
        return (
          db
            .prepare("INSERT OR IGNORE INTO workbuddy_request_nonces VALUES(?,?)")
            .run(nonce, +expires).changes === 1
        );
      });
    } catch {
      return false;
    }
  };
}
