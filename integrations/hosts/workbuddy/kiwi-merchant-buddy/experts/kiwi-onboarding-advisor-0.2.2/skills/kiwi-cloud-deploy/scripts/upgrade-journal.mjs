import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const PRODUCT_HISTORY_SCOPE = "business_devices_channels_publications_dialogs_product_copies_v4";
export const HISTORY_SCOPE = "business_devices_channels_publications_dialogs_v3";

export function inTransaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// One journal per officially selected source workspace. Never put it inside the uploaded tree.
export function withJournal(target, create, work) {
  const directory = path.join(target.workspace, ".kiwi-upgrades");
  if (target.local_dir === directory || target.local_dir.startsWith(directory + path.sep)) throw new Error("TARGET_STATE_OVERLAP");
  const file = path.join(directory, "operations.sqlite");
  if (!create && !existsSync(file)) return work(null);
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dirStat = lstatSync(directory);
  if (!dirStat.isDirectory() || (dirStat.mode & 0o077) ||
      (process.getuid && dirStat.uid !== process.getuid())) throw new Error("PRIVATE_WORKSPACE_STATE_REQUIRED");
  if (create && !existsSync(file)) {
    try { closeSync(openSync(file, "wx", 0o600)); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077)) throw new Error("PRIVATE_WORKSPACE_STATE_REQUIRED");
  const db = new DatabaseSync(file, { readOnly: !create });
  try {
    db.exec("PRAGMA busy_timeout=1500");
    if (create) db.exec(`
      CREATE TABLE IF NOT EXISTS upgrades (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, origin TEXT NOT NULL, directory TEXT NOT NULL,
        from_version TEXT NOT NULL, target_version TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,
        backup TEXT NOT NULL, layout TEXT NOT NULL, config_hash TEXT NOT NULL, profile_hash TEXT NOT NULL,
        receipt_ref TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS upgrade_checks (
        operation_id TEXT PRIMARY KEY REFERENCES upgrades(id), receipt_ref TEXT NOT NULL,
        program_check TEXT NOT NULL CHECK(program_check IN ('observed_digest','installed_copy')),
        history_check TEXT NOT NULL CHECK(history_check IN ('matched','operator_only'))
      );
      CREATE TABLE IF NOT EXISTS upgrade_check_scope (
        operation_id TEXT PRIMARY KEY REFERENCES upgrade_checks(operation_id),
        receipt_ref TEXT NOT NULL, scope TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_upgrade ON upgrades(app_id)
        WHERE state NOT IN ('restored','observed_complete');
    `);
    return work(db);
  } finally { db.close(); }
}

export function lastOperation(db, target) {
  if (!db) return null;
  const row = db.prepare("SELECT * FROM upgrades WHERE app_id=? ORDER BY rowid DESC LIMIT 1").get(target.app_id);
  if (row && (row.origin !== target.origin || row.directory !== target.local_dir)) throw new Error("REGISTERED_TARGET_CHANGED");
  if (row?.state === "observed_complete") {
    // Read-only status also supports workspaces created before evidence labels.
    const known = db.prepare("SELECT 1 FROM sqlite_master WHERE name='upgrade_checks' AND type='table'").get();
    const checks = known && db.prepare(
      "SELECT program_check,history_check FROM upgrade_checks WHERE operation_id=? AND receipt_ref=?"
    ).get(row.id, row.receipt_ref);
    if (checks?.history_check === "matched") {
      const available = db.prepare("SELECT 1 FROM sqlite_master WHERE name='upgrade_check_scope' AND type='table'").get();
      const scope = available && db.prepare(
        "SELECT scope FROM upgrade_check_scope WHERE operation_id=? AND receipt_ref=?"
      ).get(row.id, row.receipt_ref);
      // Completed checks retain their original coverage, even after a tool update.
      checks.history_scope = [PRODUCT_HISTORY_SCOPE, HISTORY_SCOPE, "business_devices_channels_publications_v2", "business_devices_channels_v1"].includes(scope?.scope)
        ? scope.scope : "unrecorded";
    }
    row.checks = checks ?? { program_check: "unrecorded", history_check: "unrecorded" };
  }
  return row ?? null;
}

export function reservePreparation(db, target, pin, layout, kept) {
  return inTransaction(db, () => {
    const prior = lastOperation(db, target);
    if (prior && !["restored", "observed_complete"].includes(prior.state)) {
      if (prior.from_version !== pin.from || prior.target_version !== pin.to || prior.digest !== pin.digest) {
        throw new Error("ANOTHER_UPGRADE_IN_PROGRESS");
      }
      return { row: prior, fresh: false };
    }
    if (target.version !== undefined && target.version !== pin.from) throw new Error("LOCAL_AND_ONLINE_VERSION_DIFFER");
    if (pin.from === pin.to) throw new Error("CHECK_ALREADY_INSTALLED_VERSION");
    const id = randomUUID();
    const backup = target.local_dir + "-" + id + "-backup";
    db.prepare(`INSERT INTO upgrades (id,app_id,origin,directory,from_version,target_version,digest,state,
      backup,layout,config_hash,profile_hash,updated_at) VALUES (?,?,?,?,?,?,?,'preparing',?,?,?,?,?)`)
      .run(id, target.app_id, target.origin, target.local_dir, pin.from, pin.to, pin.digest,
        backup, JSON.stringify(layout), kept.config, kept.profile, new Date().toISOString());
    return { row: lastOperation(db, target), fresh: true };
  });
}

export function setState(db, row, state, receiptRef = row.receipt_ref, checks) {
  const result = db.prepare("UPDATE upgrades SET state=?,receipt_ref=?,updated_at=? WHERE id=? AND state=?")
    .run(state, receiptRef ?? null, new Date().toISOString(), row.id, row.state);
  if (result.changes !== 1) throw new Error("OPERATION_CHANGED");
  if (state === "observed_complete") {
    db.prepare("INSERT INTO upgrade_checks(operation_id,receipt_ref,program_check,history_check) VALUES(?,?,?,?)")
      .run(row.id, receiptRef, checks.program, checks.history);
    if (checks.history === "matched") {
      db.prepare("INSERT INTO upgrade_check_scope(operation_id,receipt_ref,scope) VALUES(?,?,?)")
        .run(row.id, receiptRef, checks.productCopies ? PRODUCT_HISTORY_SCOPE : HISTORY_SCOPE);
    }
  }
}

export function summary(row) {
  if (!row) return { status: "no_local_operation" };
  return { operation_id: row.id, app_id: row.app_id, origin: row.origin,
    ...(row.state === "product_history_pending" ? { products_check: "required" } : {}),
    ...(["history_pending", "product_history_pending"].includes(row.state) ? { status: "validation_pending", history_check: "required" } : { status: row.state }),
    ...row.checks,
    version: { from: row.from_version, to: row.target_version }, artifact_sha256: row.digest,
    backup_dir: row.backup, receipt_ref: row.receipt_ref ?? null };
}
