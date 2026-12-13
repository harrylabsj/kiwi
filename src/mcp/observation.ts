import type { MerchantOperationsReport, ReportPeriod } from "../merchant/operations-report.js";
import {
  beijingIso,
  daysBetween,
  reportWindow,
  reportWindowBeijing,
  utcDay,
} from "../merchant/report-window.js";
import { NEGOTIATION_PHASES, TERMINAL_PHASES } from "../negotiation/state/phase.js";

export const OBSERVE = "kiwi_merchant_observe";
type Data = Record<string, unknown>;
type Query =
  | { action: "report"; period: ReportPeriod }
  | { action: "list"; status: "all" | "agreement" | "active"; limit?: number; cursor?: string }
  | { action: "timeline"; negotiation_id: string; limit?: number; cursor?: string };

export const observeSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["list", "timeline", "report"] },
    status: { type: "string", enum: ["all", "active", "agreement"] },
    period: { type: "string", enum: ["day", "week", "month"] },
    negotiation_id: { type: "string", maxLength: 256 },
    limit: { type: "integer", minimum: 1, maximum: 20 },
    cursor: { type: "string", pattern: "^obs_[1-9][0-9]{0,14}_[0-9a-f]{32}$" },
  },
};

const safe = (s: unknown, n = 256): s is string =>
  typeof s === "string" &&
  !!s.trim() &&
  s === s.trim() &&
  s.length <= n &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const instant = (s: unknown): s is string =>
  safe(s, 48) && Number.isFinite(Date.parse(s)) && /(?:Z|[+-]\d\d:\d\d)$/.test(s);
const cursor = (s: unknown): s is string =>
  typeof s === "string" && /^obs_[1-9]\d{0,14}_[a-f0-9]{32}$/.test(s);
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Observation unavailable");
}
export function validObservation(q: Data): q is Query {
  if (q.action === "report")
    return (
      Object.keys(q).sort().join() === "action,period" &&
      (q.period === "week" || q.period === "month" || q.period === "day")
    );
  if (q.action !== "list" && q.action !== "timeline") return false;
  const allowed = ["action", q.action === "list" ? "status" : "negotiation_id", "limit", "cursor"];
  return (
    Object.keys(q).every((k) => allowed.includes(k)) &&
    (q.limit === undefined || (count(q.limit) && q.limit > 0 && q.limit <= 20)) &&
    (q.cursor === undefined || cursor(q.cursor)) &&
    (q.action === "list"
      ? q.status === "all" || q.status === "active" || q.status === "agreement"
      : safe(q.negotiation_id))
  );
}

export function observationRow(row: Data) {
  const {
    negotiation_id,
    phase,
    sku,
    quantity,
    recorded_at,
    needs_attention,
    agreement,
    last_action,
  } = row;
  check(
    safe(negotiation_id) &&
      typeof phase === "string" &&
      (NEGOTIATION_PHASES as readonly string[]).includes(phase) &&
      (sku === "" || safe(sku)) &&
      (quantity === undefined ||
        (typeof quantity === "number" && Number.isFinite(quantity) && quantity > 0)) &&
      instant(recorded_at) &&
      typeof needs_attention === "boolean" &&
      agreement === (phase === "AGREEMENT_REACHED") &&
      (last_action === undefined || last_action === "" || safe(last_action, 80)),
  );
  return {
    negotiation_id,
    phase,
    sku,
    recorded_at,
    needs_attention,
    agreement,
    ...(quantity === undefined ? {} : { quantity }),
    ...(last_action === undefined ? {} : { last_action }),
  };
}
export function observationEvent(row: Data) {
  const {
    at,
    kind,
    direction,
    action,
    manual_review,
    sku,
    quantity,
    questions,
    valid_until,
    delivery_before,
  } = row;
  check(
    instant(at) &&
      (kind === "message" || kind === "phase" || kind === "handoff") &&
      (kind === "message"
        ? direction === "buyer" || direction === "merchant"
        : direction === null) &&
      (safe(action, 80) || action === "") &&
      typeof manual_review === "boolean" &&
      (sku === undefined || safe(sku)) &&
      (quantity === undefined ||
        (typeof quantity === "number" && Number.isFinite(quantity) && quantity > 0)) &&
      (questions === undefined ||
        (Array.isArray(questions) && questions.every((v) => safe(v, 256)))) &&
      (valid_until === undefined || safe(valid_until, 64)) &&
      (delivery_before === undefined || safe(delivery_before, 64)),
  );
  // Never pass through raw summaries, messages, prices, policy digests or addressing data.
  const rule_engine =
    row.rule_engine === true ||
    (typeof row.rule_summary === "string" && row.rule_summary.length > 0);
  return {
    at,
    kind,
    direction,
    action,
    manual_review,
    rule_engine,
    ...(sku === undefined ? {} : { sku }),
    ...(quantity === undefined ? {} : { quantity }),
    ...(questions === undefined ? {} : { questions }),
    ...(valid_until === undefined ? {} : { valid_until }),
    ...(delivery_before === undefined ? {} : { delivery_before }),
  };
}

const metrics = [
  "distinct_buyers",
  "contact_events",
  "inquiry_events",
  "inquiry_buyers",
  "negotiations",
  "agreements_reached",
  "human_escalations",
] as const;
export function projectReport(report: MerchantOperationsReport, period: ReportPeriod, now: number) {
  const time = report.generated_at;
  check(
    report.period === period &&
      instant(time) &&
      new Date(time).toISOString() === time &&
      Math.abs(Date.parse(time) - now) <= 300000,
  );
  const { current, previous } = reportWindow(period, new Date(time));
  check(
    report.window.basis === "UTC" &&
      current.since === report.window.since &&
      current.until_exclusive === report.window.until_exclusive &&
      previous.since === report.previous_window.since &&
      previous.until_exclusive === report.previous_window.until_exclusive &&
      reportWindow(period, new Date(now)).current.since === current.since,
  );
  const projected: Data = {};
  let partial = false;
  for (const k of metrics) {
    const m = report.metrics[k];
    if (m.available === false) {
      check(
        m.reason === "merchant_stats_unavailable" || m.reason === "negotiation_ledger_unavailable",
      );
      projected[k] = { available: false, reason: m.reason };
      partial = true;
      continue;
    }
    check(m.available === true && count(m.value) && count(m.previous));
    const delta = m.value - m.previous;
    projected[k] = {
      available: true,
      value: m.value,
      previous: m.previous,
      delta,
      change_pct: m.previous ? Math.round((delta / m.previous) * 1000) / 10 : null,
    };
  }
  const stats = report.metrics.contact_events.available;
  const ledger = report.metrics.agreements_reached.available;
  check(metrics.every((k, i) => report.metrics[k].available === (i < 5 ? stats : ledger)));
  const top_skus = stats
    ? report.top_skus.map(({ sku, contact_events, distinct_buyers, negotiations }) => {
        check(safe(sku) && count(contact_events) && count(distinct_buyers) && count(negotiations));
        return { sku, contact_events, distinct_buyers, negotiations };
      })
    : null;
  const recent_inquiry_terms = ledger
    ? report.recent_inquiry_terms.map(({ token, count: n }) => {
        check(safe(token) && count(n));
        return { token, count: n };
      })
    : null;
  check((top_skus?.length ?? 0) <= 10 && (recent_inquiry_terms?.length ?? 0) <= 20);
  const today = utcDay(new Date(time));
  const days = daysBetween(current).filter((d) => d <= today);
  const series = stats
    ? days.map((day, i) => {
        const row = report.series[i];
        check(row?.day === day && count(row.contact_events) && count(row.negotiations));
        return { day, contact_events: row.contact_events, negotiations: row.negotiations };
      })
    : null;
  return {
    status: partial ? "partial" : "verified",
    action: "report",
    report: {
      period,
      window: { ...current, basis: "UTC" },
      previous_window: previous,
      window_beijing: reportWindowBeijing(current),
      generated_at: time,
      generated_at_beijing: beijingIso(time),
      metrics: projected,
      top_skus,
      recent_inquiry_terms,
      series,
    },
  };
}

export function projectPage(q: Exclude<Query, { action: "report" }>, body: Data) {
  const { items, total, next_cursor, observed_at } = body;
  const offset = q.cursor ? Number(q.cursor.split("_")[1]) : 0;
  check(
    body.status === "verified" &&
      body.action === q.action &&
      count(total) &&
      Array.isArray(items) &&
      items.length <= (q.limit ?? 10) &&
      offset + items.length <= total &&
      (total === 0 || items.length > 0) &&
      instant(observed_at),
  );
  const end = offset + items.length;
  check(
    end === total
      ? next_cursor === null
      : cursor(next_cursor) && Number(next_cursor.split("_")[1]) === end,
  );
  const common = { status: "verified", action: q.action, observed_at, total, next_cursor };
  if (q.action === "list") {
    const rows = items.map(observationRow);
    check(
      body.filter === q.status &&
        new Set(rows.map((row) => row.negotiation_id)).size === rows.length,
    );
    for (const row of rows) {
      check(row.last_action !== undefined);
      if (q.status === "agreement") check(row.agreement);
      if (q.status === "active") check(!(TERMINAL_PHASES as readonly string[]).includes(row.phase));
    }
    return { ...common, filter: q.status, items: rows };
  }
  const row = observationRow(body.negotiation as Data);
  check(row.negotiation_id === q.negotiation_id);
  check(typeof body.reply_evidence_incomplete === "boolean");
  return {
    ...common,
    negotiation: row,
    reply_evidence_incomplete: body.reply_evidence_incomplete,
    items: items.map(observationEvent),
  };
}
