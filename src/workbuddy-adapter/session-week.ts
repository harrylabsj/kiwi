import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { MerchantOperationsReport } from "../merchant/operations-report.js";

const countMetrics = [
  "distinct_buyers",
  "contact_events",
  "negotiations",
  "agreements_reached",
  "human_escalations",
] as const;

export class ReportAccessDenied extends Error {}

export interface WeekRead {
  dataDir: string;
  sessionId: string | undefined;
  /** Key derived inside the credential-owning adapter, never sent to WorkBuddy. */
  credentialKey: Buffer;
  source: string;
  refresh: boolean;
  fetchReport(): Promise<unknown>;
  verifyRemoteAccess(): Promise<boolean>;
  verifyLocalAccess(): Promise<void>;
  now?: () => number;
}

function inspect(value: unknown, now: number) {
  const report = value as MerchantOperationsReport | undefined;
  const today = new Date(now).toISOString().slice(0, 10);
  const since = report?.window?.since;
  const until = report?.window?.until_exclusive;
  if (
    !report ||
    report.period !== "week" ||
    report.window?.basis !== "UTC" ||
    !since ||
    !until ||
    !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(until) ||
    !(since <= today && today < until) ||
    new Date(since).getUTCDay() !== 1 ||
    Date.parse(until) - Date.parse(since) !== 7 * 86_400_000 ||
    typeof report.generated_at !== "string" ||
    !Number.isFinite(Date.parse(report.generated_at)) ||
    Date.parse(report.generated_at) < Date.parse(since) ||
    Date.parse(report.generated_at) >= Date.parse(until)
  ) {
    throw new Error("Invalid report window or generation time");
  }
  let partial = false;
  let any = false;
  // Older servers did not provide inquiry metrics. When supplied, their
  // availability and non-zero values also determine the week status.
  const inquiry=(["inquiry_buyers","inquiry_events"] as const).filter(k=>Object.hasOwn(report.metrics??{},k));
  for (const k of [...countMetrics,...inquiry]) {
    const metric = report.metrics?.[k];
    if (metric?.available === false) partial = true;
    else if (
      metric?.available === true &&
      typeof metric.value === "number" &&
      Number.isSafeInteger(metric.value) &&
      metric.value >= 0
    ) {
      if (metric.value > 0) any = true;
    } else throw new Error("Invalid report metric");
  }
  return {
    report,
    status: partial ? ("partial" as const) : any ? ("ready" as const) : ("empty" as const),
  };
}

function openReports(dataDir: string) {
  const dir = path.join(dataDir, "insights-reports");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "week.sqlite");
  closeSync(openSync(file, "a", 0o600));
  return new DatabaseSync(file);
}

async function waitForSqlite(operation: () => void) {
  const deadline = Date.now() + 35_000;
  for (;;) {
    try {
      operation();
      return;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5 || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}

function seal(key: Buffer, id: string, expires: number, report: MerchantOperationsReport) {
  const nonce = randomBytes(12);
  const encoder = createCipheriv("aes-256-gcm", key, nonce);
  encoder.setAAD(Buffer.from(JSON.stringify([id, expires])));
  const body = Buffer.concat([encoder.update(JSON.stringify(report), "utf8"), encoder.final()]);
  return Buffer.concat([nonce, encoder.getAuthTag(), body]);
}

function unseal(key: Buffer, id: string, expires: number, value: Uint8Array) {
  const decoder = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
  decoder.setAAD(Buffer.from(JSON.stringify([id, expires])));
  decoder.setAuthTag(value.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decoder.update(value.subarray(28)), decoder.final()]).toString("utf8"),
  ) as unknown;
}

export async function readSessionWeek(request: WeekRead) {
  const now = request.now ?? Date.now;
  const source = { tool: "kiwi_merchant_get_operations_report", instance: request.source };
  async function fresh() {
    const result = inspect(await request.fetchReport(), now());
    await request.verifyLocalAccess();
    return { ...result, source, read: "fetched" as const };
  }
  // Only the shell host supplies the conversation ID. Interactive shells and
  // unexpanded placeholders can still read a fresh report, without shared state.
  if (!request.sessionId || !/^[a-zA-Z0-9._:-]{1,256}$/.test(request.sessionId)) return fresh();
  const id = createHmac("sha256", request.credentialKey)
    .update(JSON.stringify(["week-v1", request.sessionId]))
    .digest("hex");
  let db: DatabaseSync;
  try {
    db = openReports(request.dataDir);
  } catch {
    return fresh();
  }
  try {
    // Each host shell invocation is a distinct process. SQLite releases this
    // cross-process lock on exit or crash. A concurrent follower checks again
    // only after the first authorized read has committed its result.
    await waitForSqlite(() =>
      db.exec(
        "CREATE TABLE IF NOT EXISTS week_reports (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, payload BLOB NOT NULL);" +
          "CREATE INDEX IF NOT EXISTS week_reports_expiry ON week_reports(expires)",
      ),
    );
    await waitForSqlite(() => db.exec("BEGIN IMMEDIATE"));
    const discard = db.prepare("DELETE FROM week_reports WHERE id = ?");
    try {
      // Bound the cost of cleanup, not the lifetime of another live conversation.
      // The active row is checked below against the authenticated UTC window.
      db.prepare(
        "DELETE FROM week_reports WHERE id IN (SELECT id FROM week_reports WHERE expires <= ? AND id <> ? ORDER BY expires LIMIT 128)",
      ).run(now(), id);
      const row = db.prepare("SELECT expires, payload FROM week_reports WHERE id = ?").get(id);
      if (
        !request.refresh &&
        row &&
        typeof row.expires === "number" &&
        row.payload instanceof Uint8Array
      ) {
        let saved;
        try {
          saved = inspect(unseal(request.credentialKey, id, row.expires, row.payload), now());
        } catch {
          discard.run(id);
        }
        if (saved && saved.status !== "partial") {
          const authorized = await request.verifyRemoteAccess();
          if (authorized) await request.verifyLocalAccess();
          const weekEnd = Date.parse(saved.report.window.until_exclusive);
          if (authorized && now() < weekEnd) {
            // An earlier local candidate sealed rows with a shorter expiry.
            if (row.expires !== weekEnd)
              db.prepare("UPDATE week_reports SET expires = ?, payload = ? WHERE id = ?").run(
                weekEnd,
                seal(request.credentialKey, id, weekEnd, saved.report),
                id,
              );
            db.exec("COMMIT");
            return { ...saved, source, read: "reused" as const };
          }
        }
      }
      discard.run(id);
      const result = await fresh();
      if (result.status !== "partial") {
        const expires = Date.parse(result.report.window.until_exclusive);
        db.prepare("INSERT INTO week_reports (id, expires, payload) VALUES (?, ?, ?)").run(
          id,
          expires,
          seal(request.credentialKey, id, expires, result.report),
        );
      }
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // A denied recheck or failed refresh must invalidate any old result.
      discard.run(id);
      db.exec("COMMIT");
      throw error;
    }
  } finally {
    db.close();
  }
}
