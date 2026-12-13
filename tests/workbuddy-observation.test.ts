import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LedgerStore } from "../src/negotiation/ledger/index.js";
import { IdempotencyStore } from "../src/negotiation/idempotency/index.js";
import { createChatObservation } from "../src/merchant/chat-observation.js";
import { createOperationsReportBuilder } from "../src/merchant/operations-report.js";
import { openMerchantStatsStore } from "../src/merchant/stats-store.js";
import { OBSERVE, validObservation, projectReport } from "../src/mcp/observation.js";
import { reportSummary, runObservation } from "../src/workbuddy-adapter/observe.js";
import { READ_AUDIT_TOOLS, readAuditObjectId } from "../src/mcp/read-audit.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
type Data = Record<string, unknown>;
const binding = "bound_" + "a".repeat(64);
const list = { action: "list", status: "all", limit: 1 };
const timeline = { action: "timeline", negotiation_id: "neg_test" };
const now = "2026-01-01T09:00:00.000Z";
const digest = "sha256:" + "a".repeat(64);

function setup() {
  const root = mkdtempSync(join(tmpdir(), "kiwi-observation-"));
  roots.push(root);
  const dir = join(root, "a2a");
  const ledger = new LedgerStore({ dir });
  const read = createChatObservation(root);
  const add = (id = "neg_test", index = 0, reply = true) => {
    const msg = "msg_" + id + index;
    return ledger.append({
      event_kind: "message_received",
      message_id: msg,
      negotiation_id: id,
      identity: {
        sender_identity: "buyer-private",
        counterparty_identity: "buyer-private",
        actor: "buyer",
      },
      capability: {
        capability: "com.harrylabsj.kiwi.shopping.negotiation",
        protocol_version: "1.0",
      },
      remote_task_id: "task_" + msg,
      wire_payload: {
        action: "inquiry",
        public_message: "private-message",
        payload: {
          type: "inquiry",
          subject: { sku: "SKU-test" },
          questions: [{ code: "price.list" }],
        },
      },
      outcome: {
        kind: "ok",
        result: {
          task_id: "task_" + msg,
          task_state: "working",
          request_digest: digest,
          ...(reply ? { inquiry_reply_generated_at: now } : {}),
        },
      },
      occurred_at: now,
    });
  };
  return { root, dir, read, add, stats: join(dir, "stats.sqlite") };
}
it("paginates a long, non-price timeline without splicing a changed store, grant or ledger", () => {
  const { add, read } = setup();
  for (let i = 0; i < 35; i++) add("neg_test", i);
  add("neg_other");
  const first = read(list, binding, "grant");
  expect(first.total).toBe(2);
  const next = { ...list, cursor: first.next_cursor };
  for (const bad of [
    read(next, "bound_" + "b".repeat(64), "grant"),
    read(next, binding, "changed"),
    read({ ...next, status: "active" }, binding, "grant"),
  ])
    expect(bad.code).toBe("OBSERVATION_CHANGED");
  const firstPage = read(timeline, binding, "grant");
  let page = firstPage;
  const rows: Data[] = [];
  for (;;) {
    rows.push(...(page.items as Data[]));
    expect(JSON.stringify(page)).not.toMatch(
      /buyer-private|private-message|policy_digest|price_minor/,
    );
    if (page.next_cursor === null) break;
    expect(rows.length).toBeLessThan(70);
    page = read({ ...timeline, cursor: page.next_cursor }, binding, "grant");
  }
  expect(rows).toHaveLength(70);
  expect(rows.filter((e) => e.action === "text_reply_generated")).toHaveLength(35);
  expect(firstPage.reply_evidence_incomplete).toBe(false);
  add("neg_test", 99);
  expect(read({ ...timeline, cursor: firstPage.next_cursor }, binding, "grant").code).toBe(
    "OBSERVATION_CHANGED",
  );
  expect(read(next, binding, "grant").code).toBe("OBSERVATION_CHANGED");
});
it.each(["matched", "missing", "mismatched"])(
  "old plain-text task receipt %s never exposes reply text or identities",
  (mode) => {
    const { dir, read, add } = setup();
    const e = add("neg_test", 0, false);
    if (mode !== "missing")
      new IdempotencyStore({ dir }).commit({
        sender_identity: e.identity.sender_identity,
        message_id: e.message_id!,
        negotiation_id: e.negotiation_id,
        digest,
        ledger_event_id: e.event_id,
        ledger_event_digest: mode === "matched" ? e.event_digest : digest,
        outcome: {
          kind: "ok",
          result: {
            task: {
              id: e.remote_task_id,
              status: {
                state: "working",
                timestamp: now,
                message: { role: "agent", parts: [{ kind: "text", text: "private-response" }] },
              },
            },
          },
        },
      });
    const result = read(timeline, binding, "grant");
    expect(result.reply_evidence_incomplete).toBe(mode !== "matched");
    expect(result.total).toBe(mode === "matched" ? 2 : 1);
    expect(JSON.stringify(result)).not.toMatch(/private|sender_identity|price_minor/);
  },
);
it("ranks only contacts inside the UTC period and does not zero-fill future dates in the chat", () => {
  const { root, stats } = setup();
  const db = openMerchantStatsStore({ dbPath: stats });
  for (const [id, stamp, sku] of [
    ["one", now, "a"],
    ["two", "2026-01-02T07:59:59+08:00", "a"],
    ["next", "2026-02-01T08:00:00+08:00", "future"],
    ["prev", "2025-12-31T22:00:00Z", "old"],
  ] as const)
    db.recordBuyerContact({
      action: "inquiry",
      buyer_identity: "private",
      message_id: id,
      exchange_id: "",
      negotiation_id: id,
      occurred_at: stamp,
      skus: [sku],
    });
  db.close();
  const at = new Date("2026-01-01T23:59:59.500Z"),
    builder = createOperationsReportBuilder({ dataDir: root, now: () => at });
  for (const period of ["day", "month"] as const) {
    const raw = builder.build(period);
    const projected = projectReport(raw, period, at.getTime());
    expect(projected.report.top_skus).toEqual([
      { sku: "a", contact_events: 2, distinct_buyers: 1, negotiations: 2 },
    ]);
    expect(reportSummary(projected)).toContain(
      "询价次数 2，询价买家数 1，磋商数 2，非绑定协议数 0，最热商品触达次数 2",
    );
    expect(reportSummary(projected)).toContain(projected.report.window_beijing.until_exclusive);
    expect(projected.report.series).toHaveLength(1);
    expect(projected.report.metrics.inquiry_events).toMatchObject({
      value: 2,
      previous: 1,
      delta: 1,
    });
    expect(projected.report.window_beijing.since).toBe("2026-01-01T08:00:00+08:00");
    expect(() => projectReport(raw, "week", at.getTime())).toThrow();
    expect(() => projectReport(raw, period, at.getTime() + 600000)).toThrow();
  }
});
it("keeps valid ledger metrics while missing or broken contact storage remains untouched", () => {
  const { read, stats, add } = setup();
  add();
  for (const broken of [false, true]) {
    if (broken) writeFileSync(stats, "bad database");
    const data = read({ action: "report", period: "month" }, binding, "grant");
    expect(data).toMatchObject({
      status: "partial",
      report: {
        metrics: {
          contact_events: { available: false, reason: "merchant_stats_unavailable" },
          agreements_reached: { available: true, value: 0 },
        },
        top_skus: null,
        series: null,
      },
    });
    expect(reportSummary(data as ReturnType<typeof projectReport>)).toContain("询价次数 不可得");
    if (broken) expect(readFileSync(stats, "utf8")).toBe("bad database");
    else expect(existsSync(stats)).toBe(false);
  }
});
function fake(body: Data) {
  const callTool = vi.fn(async () => ({
    text: "private",
    isError: false,
    structuredContent: { source: "store-observation", binding_ref: binding, ...body },
  }));
  const client = { callTool, listTools: async () => [{ name: OBSERVE }] };
  return {
    callTool,
    store: {
      ensureToken: vi.fn(async () => ({ scope: ["merchant:read"], access_token: "fixture" })),
      clientFor: async () => client,
      verifiedReference: () => binding,
    },
  };
}
it.each([
  { cursor: "0" },
  { status: "bogus" },
  { limit: 21 },
  { limit: -1 },
  { url: "elsewhere" },
  { period: "week" },
  { action: "reply" },
])("rejects non-read inputs %j locally", async (patch) => {
  const { store, callTool } = fake({});
  expect(validObservation({ ...list, ...patch })).toBe(false);
  expect((await runObservation(store, { ...list, ...patch }, () => true)).status).toBe("invalid");
  expect(callTool).not.toHaveBeenCalled();
});
it("rechecks local and remote identity and rejects incomplete or inconsistent pages", async () => {
  const { read, add } = setup();
  add();
  const ok = read(list, binding, "grant");
  for (const patch of [
    { binding_ref: "other" },
    { source: "other" },
    { truncated: true },
    { total: 2 },
    { filter: "agreement" },
    { next_cursor: "opaque" },
    { items: [] },
    { observed_at: now },
  ]) {
    const { store } = fake({ ...ok, ...patch });
    expect((await runObservation(store, list, () => true)).status).toBe("unverified");
  }
  const { store } = fake({
    ...ok,
    items: [{ ...(ok.items as Data[])[0], public_message: "private", price_minor: 1234 }],
  });
  const result = await runObservation(store, list, () => true);
  expect(result.status).toBe("verified");
  expect(JSON.stringify(result)).not.toMatch(/bound_|price_minor|private/);
  let checks = 0;
  expect((await runObservation(store, list, () => ++checks === 1)).status).toBe("unverified");
  store.ensureToken.mockResolvedValueOnce({ scope: ["merchant:read"], access_token: "prior" });
  expect((await runObservation(store, list, () => true)).status).toBe("unverified");
});
it("requires a scoped owner on the original store and audits reads without content", async () => {
  const observe = vi.fn();
  const tools = buildMerchantMcpTools({} as never, {
    fileProducts: { merchantId: "shop", ownerPrincipalId: "owner", list: async () => [], observe },
  });
  expect(tools.listTools().some((t) => t.name === OBSERVE)).toBe(false);
  expect(tools.listTools(["merchant:read"]).some((t) => t.name === OBSERVE)).toBe(true);
  expect(
    (
      await tools.call(OBSERVE, list, ["merchant:read"], {
        merchant_id: "other",
        principal_id: "owner",
        scopes: ["merchant:read"],
      })
    ).isError,
  ).toBe(true);
  expect(observe).not.toHaveBeenCalled();
  expect(READ_AUDIT_TOOLS.has(OBSERVE)).toBe(true);
  expect(readAuditObjectId(OBSERVE, { action: "report", period: "month" })).toBe("month");
  expect(
    readAuditObjectId(OBSERVE, { ...timeline, negotiation_id: "private text" }),
  ).toBeUndefined();
});
