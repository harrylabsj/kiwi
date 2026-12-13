import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { openMerchantOperationsFacade } from "../src/merchant-core/ops/facade.js";
import { createManualCorrections } from "../src/merchant-core/orders/manual-corrections.js";
import { OrderRepository } from "../src/merchant-core/orders/repository.js";
import { reviewOrder } from "../src/http/merchant-management/order-correction.js";
import { createOrderReceiptCheck, createStoreRecorder } from "../src/mcp/store-records.js";
import { readStoreActivity } from "../src/mcp/store-activity.js";
import { runOrder } from "../src/workbuddy-adapter/order.js";
const database: DatabaseSync[] = [];
afterEach(() => {
  for (const db of database.splice(0)) db.close();
});
type Data = Record<string, unknown>;
const merchant = "original",
  actor = "owner",
  at = "2026-12-13T03:00:00.000Z",
  now = () => at;
const binding = "bound_" + "a".repeat(64),
  login = "fixture-login",
  origin = "https://shop.app.workbuddy.host";
const request_id = "oc_" + "a".repeat(48);
const manual = {
  action: "manual_order",
  order_no: "00099",
  currency: "CNY",
  observed_at: at,
  lines: [{ sku: "private-sku", quantity: 3, line_total: "39.92" }],
};
const edit = {
  observed_at: "2026-12-13T10:00:00+08:00",
  lines: [
    { sku: "private-sku", quantity: 2, line_total: "19.99" },
    { sku: "private-b", quantity: 1, line_total: "3.01" },
  ],
};
function fixture() {
  const db = new DatabaseSync(":memory:");
  database.push(db);
  const ops = openMerchantOperationsFacade({ db, merchantId: merchant, now });
  const orders = new OrderRepository({ db, now });
  const governance = {
    featureEnabled: false,
    writeUnderOwnership: (): never => {
      throw Error("writer lost");
    },
  };
  const originalVerified = createOrderReceiptCheck(db, merchant, actor);
  const options = { db, merchant, actor, governance, now, originalVerified };
  const store = createManualCorrections(options);
  const record = createStoreRecorder({
    db,
    operations: ops,
    ownerPrincipalId: actor,
    now,
    governance,
  });
  const record_id = String(record(manual, actor, merchant).record_id);
  const auth = { store, binding, login, current: () => true, now: Date.parse(at) };
  const call = (body: Data, patch: Partial<typeof auth> = {}) =>
    reviewOrder({ ...auth, ...patch, body: { record_id, request_id, ...body } });
  const inspect = (body: Data = {}) => call({ action: "inspect", ...body }) as Data;
  const prepare = (changes: Data = edit, ref = request_id) => {
    const start = inspect({ request_id: ref });
    const fields = {
      ...changes,
      request_id: ref,
      expires_at: start.expires_at,
      snapshot: start.snapshot,
    };
    const preview = call({ ...fields, action: "preview" }) as Data;
    return { action: "confirm", ...fields, snapshot: preview.snapshot };
  };
  const scopes = ["merchant:read", "merchant:activity-read"];
  const client = {
    callTool: vi.fn(async (_: string, args: Data) => ({
      text: "private",
      isError: false,
      structuredContent: readStoreActivity(
        {
          merchantId: merchant,
          ownerPrincipalId: actor,
          operations: ops,
          pending: () => [],
          orderReceipt: originalVerified,
          correction: store.summary,
        },
        args,
      ) as Data,
    })),
  };
  const desktop = { ensureToken: async () => ({ scope: scopes }), clientFor: async () => client };
  const owner = { origin, current: () => true, verified: async () => true };
  const query = (input: Data) => runOrder(desktop, input, owner);
  return {
    db,
    ops,
    orders,
    store,
    record,
    record_id,
    auth,
    call,
    prepare,
    inspect,
    governance,
    options,
    query,
    client,
    desktop,
    owner,
  };
}
it("correcting a local manual report keeps one order, immutable original facts, exact receipt and safe replay", async () => {
  const f = fixture();
  const read = { record_id: f.record_id };
  const link = await f.query({ ...read, action: "review_correction" });
  expect(link.status).toBe("awaiting_owner");
  expect(link.owner_url).toBe(
    origin + "/merchant/trusted/review?order=" + f.record_id + "&request=" + link.correction_ref,
  );
  const receipt = { ...read, action: "correction_receipt", correction_ref: link.correction_ref };
  expect((await f.query(receipt)).status).toBe("unknown");
  const proposed = f.prepare(edit, String(link.correction_ref));
  expect(f.orders.listOrders(merchant)[0]?.total_minor).toBe(3992);
  expect(f.call(proposed)).toMatchObject({ status: "corrected", revision: 1 });
  expect(() => f.call(proposed)).toThrow();
  expect(f.orders.listOrders(merchant)).toHaveLength(1);
  const corrected = f.ops.getOrder(f.record_id)!;
  expect(corrected).toMatchObject({
    evidence_source: "manual_report",
    total_minor: 2300,
    payment_status: null,
    verified_at: null,
    external_order_id: "00099",
    observed_at: "2026-12-13T02:00:00.000Z",
  });
  expect(f.orders.listLines(f.record_id)).toHaveLength(2);
  const reopened = createManualCorrections(f.options);
  expect(reopened.inspect(f.record_id).original.order.total_minor).toBe(3992);
  const found = await f.query(read);
  expect(found).toMatchObject({
    status: "found",
    correction: { revision: 1, status: "available" },
  });
  expect(found).not.toHaveProperty("submission_verified");
  const reply = await f.query(receipt);
  expect(reply).toMatchObject({
    status: "corrected",
    revision: 1,
    current_revision: 1,
    changed_since: false,
  });
  expect(JSON.stringify([found, reply, link])).not.toMatch(
    /private|39\.92|19\.99|2300|3992|00099|source_version/,
  );
  expect(f.record(manual, actor, merchant)).toMatchObject({
    status: "blocked",
    code: "ORDER_ALREADY_CORRECTED",
  });
  const second = f.prepare(
    { observed_at: at, lines: [{ sku: "new", quantity: 1, line_total: "0.10" }] },
    "oc_" + "b".repeat(48),
  );
  expect(f.call(second)).toMatchObject({ status: "corrected", revision: 2 });
  expect(await f.query(receipt)).toMatchObject({
    status: "corrected",
    revision: 1,
    current_revision: 2,
    changed_since: true,
  });
  expect(f.store.inspect(f.record_id).original.order.total_minor).toBe(3992);
  expect(f.ops.listOrders()).toHaveLength(1);
});
it.each([
  "binding",
  "session",
  "expired",
  "subject",
  "other-line",
  "amount",
  "record",
  "owner",
  "owner-lost",
  "writer",
  "payment",
  "changed",
  "failure",
  "direct",
  "wrong-request",
])("refuses a stale or altered confirmation: %s", (scenario) => {
  const f = fixture(),
    save: Data = f.prepare();
  const patch: Partial<typeof f.auth> = {};
  if (scenario === "binding") patch.binding = "bound_" + "d".repeat(64);
  if (scenario === "session") patch.login = "other-login";
  if (scenario === "expired") patch.now = f.auth.now + 300000;
  if (scenario === "subject") save.merchant_id = "other";
  if (scenario === "other-line") save.lines = manual.lines;
  if (scenario === "amount") save.lines = [{ ...edit.lines[0], line_total: "21.00" }];
  if (scenario === "record") save.record_id = "ord_00000000-1111-2222-3333-000000000000";
  if (scenario === "wrong-request") save.request_id = "oc_" + "b".repeat(48);
  if (scenario === "owner") patch.current = () => false;
  if (scenario === "owner-lost")
    patch.current = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
  if (scenario === "writer") f.governance.featureEnabled = true;
  if (scenario === "payment") f.db.exec("UPDATE order_records_v2 SET payment_status='paid'");
  if (scenario === "changed") f.db.exec("UPDATE order_lines_v2 SET quantity=77");
  if (scenario === "failure")
    f.db.exec(
      "CREATE TRIGGER fail_new_lines BEFORE INSERT ON order_lines_v2 BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
  if (scenario === "direct") save.snapshot = f.inspect().snapshot;
  const before = [f.ops.listOrders(), f.orders.listLines(f.record_id)];
  expect(() => f.call(save, patch)).toThrow();
  expect([f.ops.listOrders(), f.orders.listLines(f.record_id)]).toEqual(before);
  expect(f.db.prepare("SELECT COUNT(*) n FROM manual_order_revisions").get()?.n).toBe(0);
});
it.each([
  "attribution",
  "refund",
  "event",
  "cost",
  "contribution",
  "verified",
  "foreign",
  "unit_price",
  "csv",
])("does not change a downstream-linked or protected record: %s", (kind) => {
  const f = fixture(),
    id = f.record_id;
  if (kind === "attribution")
    f.db
      .prepare(
        "INSERT INTO order_attributions_v2 VALUES('attr',?,'test','op',1,1,'method',NULL,'today')",
      )
      .run(id);
  if (kind === "refund")
    f.db
      .prepare(
        "INSERT INTO refunds_v2 VALUES('r','original',?,'a','b','c','d',1,1,'active','today')",
      )
      .run(id);
  if (kind === "event")
    f.db
      .prepare(
        "INSERT INTO order_events_v2 VALUES('e',?,'ex','payment','v','d','d','pending',NULL,NULL,'sha','d')",
      )
      .run(id);
  if (kind === "cost")
    f.db
      .prepare(
        "INSERT INTO private_cost_snapshots VALUES('pc','original','order',?,'CNY','COMPLETE','{}','[]',1,'today')",
      )
      .run(id);
  if (kind === "contribution")
    f.db
      .prepare(
        "INSERT INTO contribution_assessments VALUES('ca','original','order',?,'v','ACTUAL','COMPLETE',1,'{}',1,1,1,'[]','ok','[]',NULL,'today')",
      )
      .run(id);
  if (kind === "verified")
    f.db.exec("UPDATE order_records_v2 SET evidence_source='external_verified'");
  if (kind === "csv") f.db.exec("UPDATE order_records_v2 SET evidence_source='csv_import'");
  if (kind === "foreign") f.db.exec("UPDATE order_records_v2 SET merchant_id='foreign'");
  if (kind === "unit_price") f.db.exec("UPDATE order_lines_v2 SET unit_price_minor=99");
  expect(() => f.inspect()).toThrow();
});
it("only the explicitly selected manual source changes when an imported order shares its number", async () => {
  const f = fixture();
  const legacy = f.ops.recordManualOrder({
    source_namespace: "offline",
    source_account_id: "old",
    external_order_id: "same",
    reported_by: actor,
    observed_at: at,
    lines: [{ sku: "a", line_id: "L", amount_minor: 123, quantity: 1 }],
    currency: "CNY",
    total_minor: 123,
    fulfillment_status: "已发货",
  });
  const csv = f.orders.createOrder({
    identity: {
      merchant_id: merchant,
      source_namespace: "csv",
      source_account_id: "old",
      external_order_id: "same",
    },
    evidenceSource: "csv_import",
    currency: "CNY",
    totalMinor: 500,
    lines: [{ sku: "b", line_id: "L", amount_minor: 500, quantity: 1 }],
  }).order;
  expect((await f.query({ order_no: "same" })).status).toBe("ambiguous");
  expect((await f.query({ action: "review_correction", record_id: csv.record_id })).status).toBe(
    "blocked",
  );
  const begin = f.inspect({ record_id: legacy.record_id });
  const fields = {
    record_id: legacy.record_id,
    expires_at: begin.expires_at,
    snapshot: begin.snapshot,
    observed_at: at,
    lines: [{ sku: "a", quantity: 2, line_total: "3.42" }],
  };
  const preview = f.call({ action: "preview", ...fields }) as Data;
  f.call({ ...fields, action: "confirm", snapshot: preview.snapshot });
  expect(f.ops.getOrder(legacy.record_id)).toMatchObject({
    total_minor: 342,
    fulfillment_status: "已发货",
  });
  expect(f.orders.listLines(legacy.record_id)[0]?.line_id).toBe("L");
  expect(f.ops.getOrder(csv.record_id)).toEqual(csv);
  expect(f.ops.listOrders()).toHaveLength(3);
});
it.each(["revision", "line", "prior", "original-journal"])(
  "does not verify a damaged correction history: %s",
  async (fault) => {
    const f = fixture();
    f.call(f.prepare());
    if (fault === "revision") f.db.exec("DELETE FROM manual_order_revisions");
    if (fault === "prior") f.db.exec("UPDATE manual_order_revisions SET before_json='{}'");
    if (fault === "line") f.db.exec("UPDATE order_lines_v2 SET quantity=33");
    if (fault === "original-journal")
      f.db.exec("UPDATE merchant_command_idempotency SET result_json='{}'");
    expect(() => f.store.inspect(f.record_id)).toThrow();
    const receipt = await f.query({
      action: "correction_receipt",
      record_id: f.record_id,
      correction_ref: request_id,
    });
    expect(receipt.status).toBe("unknown");
  },
);
it("never accepts a correction or confidential fields on the desktop", async () => {
  const f = fixture();
  for (const action of ["preview", "confirm", "review_correction", "correction_receipt"]) {
    expect((await f.query({ action, record_id: f.record_id, lines: edit.lines })).status).toBe(
      "invalid",
    );
  }
  expect(f.client.callTool).not.toHaveBeenCalled();
  const input = { action: "review_correction", record_id: f.record_id };
  expect(
    (await runOrder(f.desktop, input, { ...f.owner, verified: async () => false })).status,
  ).toBe("unknown");
  expect((await runOrder(f.desktop, input, { ...f.owner, current: () => false })).status).toBe(
    "unknown",
  );
});
