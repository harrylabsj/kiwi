import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";

/** An older program can expire open candidates during startup. Inspect the
 * whole instance under one read transaction, not just one desktop's grants. */
export function checkApprovalRollback(dir: string, now = Date.now()) {
  let db: DatabaseSync | undefined;
  try {
    const file = join(dir, "state.sqlite");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (!stat.isFile() || !stat.size || !Number.isFinite(now)) return "unverified";
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("BEGIN");
    const check = (query: string) => !!db!.prepare(query).get();
    if (
      check(
        "SELECT 1 FROM workbench_approval_outbox WHERE status IN ('pending','leased') LIMIT 1",
      ) ||
      check(
        "SELECT 1 FROM workbench_approval_operations WHERE status IN ('accepted','running','unknown') LIMIT 1",
      ) ||
      check("SELECT 1 FROM workbench_reconciliation_jobs WHERE status<>'completed' LIMIT 1") ||
      check(
        "SELECT 1 FROM merchant_management_operations WHERE status IN ('accepted','running','unknown') LIMIT 1",
      )
    )
      return "in_flight";
    if (check("SELECT 1 FROM action_candidates WHERE status='approved' LIMIT 1"))
      return "in_flight";
    // Older installations have no operation table. If present, all owners
    // must finish or let their pending backup/recovery window expire.
    const devices = check("SELECT 1 FROM sqlite_master WHERE name='workbench_device_operations'")
      ? db.prepare("SELECT expires_at FROM workbench_device_operations WHERE completed_at IS NULL").all()
      : [];
    const pages = db
      .prepare(
        `SELECT expires_at FROM action_candidates WHERE status='pending_approval'
       UNION ALL SELECT expires_at FROM workbench_webauthn_registrations WHERE used_at IS NULL
       UNION ALL SELECT r.expires_at FROM workbench_confirmation_requests r WHERE r.consumed_at IS NULL
       AND NOT EXISTS(SELECT 1 FROM workbench_approval_decisions d WHERE d.merchant_id=r.merchant_id
         AND d.candidate_id=r.candidate_id AND d.approval_generation=r.approval_generation)`,
      )
      .all();
    for (const page of [...pages, ...devices]) {
      const deadline = Date.parse(String(page.expires_at));
      if (!Number.isFinite(deadline)) return "unverified";
      if (deadline > now) return "unsigned";
    }
    return "clear";
  } catch {
    return "unverified";
  } finally {
    db?.close();
  }
}
