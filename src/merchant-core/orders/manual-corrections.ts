import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { contentDigest } from "../../negotiation/jcs.js";
import { inImmediateTransaction } from "../storage/transaction.js";
import type { GovernanceRuntime } from "../ownership/runtime.js";
import { OrderRepository, type OrderRecordV2 } from "./repository.js";
import type { OrderLineFact } from "./model.js";

type Snapshot = { order: OrderRecordV2; lines: OrderLineFact[] };
type Entry = {
  revision: number;
  request_id: string;
  actor: string;
  changed_at: string;
  before_json: string;
  next_digest: string;
};
type Options = {
  db: DatabaseSync;
  merchant: string;
  actor: string;
  governance: Pick<GovernanceRuntime, "featureEnabled" | "writeUnderOwnership">;
  originalVerified: (row: OrderRecordV2, lines: OrderLineFact[]) => boolean;
  now?: () => string;
};
const versionPrefix = "kiwi.manual.v1.";
export class CorrectionError extends Error {}
function check(ok: unknown, code = "ORDER_HISTORY_UNVERIFIED"): asserts ok {
  if (!ok) throw new CorrectionError(code);
}
function hash(snapshot: Snapshot) {
  return contentDigest({ ...snapshot, order: { ...snapshot.order } });
}
function version(row: Entry, record: string) {
  return (
    versionPrefix +
    contentDigest([
      record,
      row.revision,
      row.request_id,
      row.actor,
      row.changed_at,
      row.before_json,
      row.next_digest,
    ]).slice(7)
  );
}
function facts(snapshot: Snapshot) {
  return contentDigest([
    snapshot.order.observed_at,
    snapshot.order.total_minor,
    snapshot.lines.map((l) => [l.sku, l.quantity, l.amount_minor]),
  ]);
}

// The ledger lives beside the original private order, never in the desktop
// receipt or an MCP response. No new sales row is created by a correction.
export function createManualCorrections(options: Options) {
  const { db, merchant, actor, governance } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const orders = new OrderRepository({ db, now });
  db.exec(`CREATE TABLE IF NOT EXISTS manual_order_revisions (
  merchant_id TEXT NOT NULL, record_id TEXT NOT NULL, revision INTEGER NOT NULL,
  request_id TEXT NOT NULL, actor TEXT NOT NULL, changed_at TEXT NOT NULL,
  before_json TEXT NOT NULL, next_digest TEXT NOT NULL,
  PRIMARY KEY(merchant_id,record_id,revision), UNIQUE(merchant_id,request_id)
 )`);
  function snapshot(id: string) {
    const order = orders.getOrder(merchant, id);
    check(
      order && order.merchant_id === merchant && order.evidence_source === "manual_report",
      "NOT_MANUAL_REPORT",
    );
    check(
      order.currency === "CNY" &&
        order.verified_at === null &&
        (order.source_version === null || order.source_version.startsWith(versionPrefix)),
      "ORDER_PROTECTED",
    );
    check(
      !db
        .prepare(
          "SELECT 1 FROM order_lines_v2 WHERE record_id=? AND unit_price_minor IS NOT NULL LIMIT 1",
        )
        .get(id),
      "ORDER_PROTECTED",
    );
    const lines = orders
      .listLines(id)
      .map((l) => ({ ...l }))
      .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
    check(
      lines.length > 0 &&
        lines.length <= 100 &&
        new Set(lines.map((l) => l.sku)).size === lines.length &&
        lines.every(
          (l) =>
            l.sku &&
            l.sku.trim() === l.sku &&
            l.sku.length <= 128 &&
            Number.isSafeInteger(l.quantity) &&
            l.quantity > 0 &&
            Number.isSafeInteger(l.amount_minor) &&
            l.amount_minor >= 0,
        ) &&
        Number.isSafeInteger(order.total_minor) &&
        lines.reduce((sum, l) => sum + l.amount_minor, 0) === order.total_minor &&
        order.observed_at &&
        Number.isFinite(Date.parse(order.observed_at)),
      "ORDER_PROTECTED",
    );
    return { order: { ...order }, lines };
  }
  function linked(row: OrderRecordV2) {
    const id = row.record_id;
    return (
      row.payment_status !== null ||
      row.refund_status !== null ||
      row.cancellation_status !== null ||
      !!db
        .prepare(
          `SELECT 1 FROM order_events_v2 WHERE record_id=?
       UNION ALL SELECT 1 FROM order_attributions_v2 WHERE record_id=?
       UNION ALL SELECT 1 FROM refunds_v2 WHERE record_id=?
       UNION ALL SELECT 1 FROM private_cost_snapshots WHERE merchant_id=? AND ref_kind='order' AND ref_id=?
       UNION ALL SELECT 1 FROM contribution_assessments WHERE merchant_id=? AND ref_kind='order' AND ref_id=? LIMIT 1`,
        )
        .get(id, id, id, merchant, id, merchant, id)
    );
  }
  function state(id: string) {
    const current = snapshot(id);
    const history = db
      .prepare(
        "SELECT revision,request_id,actor,changed_at,before_json,next_digest FROM manual_order_revisions WHERE merchant_id=? AND record_id=? ORDER BY revision DESC",
      )
      .all(merchant, id) as unknown as Entry[];
    let prior: Snapshot = current;
    for (const [i, entry] of history.entries()) {
      check(
        entry.revision === history.length - i &&
          prior.order.source_version === version(entry, id) &&
          hash({ ...prior, order: { ...prior.order, source_version: null } }) === entry.next_digest,
      );
      prior = JSON.parse(entry.before_json) as Snapshot;
      check(
        prior.order.record_id === id &&
          prior.order.merchant_id === merchant &&
          prior.order.external_order_id === current.order.external_order_id &&
          prior.order.source_namespace === current.order.source_namespace &&
          prior.order.source_account_id === current.order.source_account_id &&
          prior.order.evidence_source === "manual_report",
      );
    }
    check(prior.order.source_version === null);
    if (prior.order.source_namespace === "workbuddy-manual")
      check(options.originalVerified(prior.order, prior.lines));
    return {
      current,
      history,
      original: prior,
      revision: history.length,
      stamp: hash(current),
      protected: linked(current.order),
    };
  }
  function summary(row: OrderRecordV2, request?: string) {
    try {
      check(row.merchant_id === merchant && row.evidence_source === "manual_report");
      const s = state(row.record_id);
      check(contentDigest({ ...row }) === contentDigest(s.current.order));
      const found = request
        ? s.history.find((r) => r.request_id === request && r.actor === actor)
        : undefined;
      return {
        status: s.protected ? "protected" : "available",
        revision: s.revision,
        ...(s.revision ? { corrected_at: s.history[0]!.changed_at } : {}),
        ...(request ? { requested_revision: found?.revision ?? null } : {}),
      };
    } catch (error) {
      return {
        status:
          error instanceof CorrectionError && error.message === "ORDER_PROTECTED"
            ? "protected"
            : "unverified",
      };
    }
  }
  function inspect(id: string) {
    const s = state(id);
    check(!s.protected, "ORDER_PROTECTED");
    return s;
  }
  function propose(
    before: Snapshot,
    lines: OrderLineFact[],
    total_minor: number,
    observed_at: string,
  ) {
    const old = new Map(before.lines.map((l) => [l.sku, l.line_id]));
    const next: Snapshot = {
      order: { ...before.order, observed_at, total_minor },
      lines: lines.map((l) => ({
        ...l,
        line_id:
          old.get(l.sku) ??
          (before.order.source_namespace === "workbuddy-manual" ? l.sku : "manual_" + randomUUID()),
      })),
    };
    check(facts(before) !== facts(next), "NO_CHANGE");
    return next;
  }
  function save(
    id: string,
    request: string,
    expected: string,
    proposed: Snapshot,
    stillOwner: () => boolean,
  ) {
    const commit = () => {
      const s = inspect(id);
      check(stillOwner() && s.stamp === expected, "ORDER_CHANGED");
      check(
        !db
          .prepare("SELECT 1 FROM manual_order_revisions WHERE merchant_id=? AND request_id=?")
          .get(merchant, request),
        "ALREADY_REVIEWED",
      );
      const at = now();
      const next: Snapshot = {
        order: {
          ...s.current.order,
          total_minor: proposed.order.total_minor,
          observed_at: proposed.order.observed_at,
          updated_at: at,
          source_version: null,
        },
        lines: proposed.lines,
      };
      check(
        Date.parse(next.order.observed_at!) <= Date.parse(at) && facts(s.current) !== facts(next),
        "ORDER_CHANGED",
      );
      const entry = {
        revision: s.revision + 1,
        request_id: request,
        actor,
        changed_at: at,
        before_json: JSON.stringify(s.current),
        next_digest: hash(next),
      };
      db.prepare(
        "INSERT INTO manual_order_revisions (merchant_id,record_id,revision,request_id,actor,changed_at,before_json,next_digest) VALUES (?,?,?,?,?,?,?,?)",
      ).run(merchant, id, entry.revision, request, actor, at, entry.before_json, entry.next_digest);
      const updated = db
        .prepare(
          `UPDATE order_records_v2 SET observed_at=?,total_minor=?,updated_at=?,source_version=?
        WHERE record_id=? AND merchant_id=? AND source_version IS ? AND evidence_source='manual_report'`,
        )
        .run(
          next.order.observed_at,
          next.order.total_minor,
          at,
          version(entry, id),
          id,
          merchant,
          s.current.order.source_version,
        );
      check(updated.changes === 1, "ORDER_CHANGED");
      db.prepare("DELETE FROM order_lines_v2 WHERE record_id=?").run(id);
      const insert = db.prepare(
        "INSERT INTO order_lines_v2(record_id,line_id,sku,quantity,amount_minor,unit_price_minor) VALUES(?,?,?,?,?,NULL)",
      );
      for (const line of next.lines)
        insert.run(id, line.line_id, line.sku, line.quantity, line.amount_minor);
      const fresh = inspect(id);
      check(
        fresh.revision === entry.revision &&
          facts(fresh.current) === facts(next) &&
          fresh.history[0]?.request_id === request,
      );
      return { status: "corrected", revision: fresh.revision, corrected_at: at };
    };
    return governance.featureEnabled
      ? governance.writeUnderOwnership(commit)
      : inImmediateTransaction(db, commit);
  }
  return { inspect, summary, propose, save };
}
