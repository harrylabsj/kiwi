import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, describe, it, expect } from "vitest";
import {
  openMerchantOperationsFacade,
  type MerchantOperationsFacade,
} from "../src/merchant-core/ops/facade.js";
import { createStoreRecorder } from "../src/mcp/store-records.js";
const now = () => "2026-12-12T03:00:00.000Z";
let db: DatabaseSync;
let operations: MerchantOperationsFacade;
const manual = {
  action: "manual_order",
  order_no: "A-001",
  currency: "CNY",
  observed_at: "2026-12-12T09:00:00+08:00",
  lines: [
    { sku: "tool", quantity: 3, line_total: "0.87" },
    { sku: "box", quantity: 1, line_total: "1.10" },
  ],
};
const governance = {
  featureEnabled: false,
  writeUnderOwnership: (): never => {
    throw new Error("ownership lost");
  },
};
function writer(guard = governance) {
  return createStoreRecorder({ db, operations, ownerPrincipalId: "owner", governance: guard, now });
}
const record = (args: Record<string, unknown>) => writer()(args, "owner", "store");
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  operations = openMerchantOperationsFacade({ db, merchantId: "store", now });
});
afterEach(() => db.close());
describe("店主经营登记", () => {
  it("同单号按行核对，重放不重复写，改价或改数量返回冲突", () => {
    const first = record(manual);
    expect(first).toMatchObject({ status: "recorded", replay: false });
    const retry = record({
      ...manual,
      lines: [...manual.lines].reverse(),
      observed_at: "2026-12-12T01:00:00Z",
    });
    expect(retry).toMatchObject({ status: "recorded", replay: true, record_id: first.record_id });
    expect(
      record({ ...manual, lines: [{ sku: "tool", quantity: 3, line_total: "1.97" }] }),
    ).toMatchObject({ code: "RECORD_CONFLICT" });
    expect(
      record({ ...manual, lines: [{ ...manual.lines[0], quantity: 4 }, manual.lines[1]] }),
    ).toMatchObject({ code: "RECORD_CONFLICT" });
    expect(operations.listOrders()).toMatchObject([
      { total_minor: 197, payment_status: null, evidence_source: "manual_report" },
    ]);
    expect(JSON.stringify(first)).not.toMatch(/A-001|line_total|payment|0\.87/);
  });
  it("出现跨店、越权、无效日期和不精确金额时不写", () => {
    for (const input of [
      { merchant_id: "store" },
      { currency: "JPY" },
      { action: "approve" },
      { payment_status: "paid" },
      { observed_at: "2026-02-30T01:00:00Z" },
      { observed_at: "2026-12-12T19:00:00" },
      { observed_at: "2026-12-13T00:00:00Z" },
      { reported_by: "other" },
      { lines: [manual.lines[0], manual.lines[0]] },
      ...[2.99, "2.999", "-2.00", "1e2"].map((line_total) => ({
        lines: [{ sku: "s", quantity: 1, line_total }],
      })),
    ]) {
      expect(record({ ...manual, ...input }).status).toBe("blocked");
    }
    expect(writer()(manual, "other", "store").status).toBe("blocked");
    expect(writer()(manual, "owner", "other").status).toBe("blocked");
    expect(operations.listOrders()).toHaveLength(0);
  });
  it("登记和回执同一事务，失去写入所有权时停止", () => {
    expect(writer({ ...governance, featureEnabled: true })(manual, "owner", "store").status).toBe(
      "unknown",
    );
    expect(operations.listOrders()).toHaveLength(0);
    db.exec(
      "CREATE TRIGGER test_write_failure BEFORE INSERT ON merchant_command_idempotency BEGIN SELECT RAISE(ABORT, 'test'); END",
    );
    expect(record(manual).status).toBe("unknown");
    expect(operations.listOrders()).toHaveLength(0);
    db.exec("DROP TRIGGER test_write_failure");
    expect(record(manual).status).toBe("recorded");
  });
  it("只能对本店当前版本的销售机会创建一次店内待办", () => {
    const source = operations.ingestSource({
      source_namespace: "manual-rfq",
      source_account_id: "shop",
      external_inquiry_id: "inquiry",
      external_event_id: "event",
      event_kind: "message",
      raw_excerpt: "询价",
      received_at: now(),
      operator: "owner",
      parse_version: "v1",
    });
    const { opportunity } = operations.createOpportunity({
      source_id: source.source.source_id,
      owner: "owner",
      operator: "owner",
      next_action: "确认尺寸",
      required_fields: ["quantity"],
      requirement_fields: [{ field: "quantity", value: 10, status: "UNKNOWN" }],
      basis: "manual",
    });
    const task = {
      action: "followup",
      opportunity_id: opportunity.opportunity_id,
      expected_revision: opportunity.revision,
      due_at: "2026-12-13T11:00:00+08:00",
    };
    for (const change of [
      { opportunity_id: "other" },
      { expected_revision: 9 },
      { due_at: now() },
      { action_type: "send" },
      { payload: { text: "outbound" } },
    ]) {
      expect(record({ ...task, ...change }).status).toBe("blocked");
    }
    const first = record(task);
    expect(first).toMatchObject({ status: "recorded", replay: false });
    expect(record({ ...task, due_at: "2026-12-13T03:00:00Z" })).toMatchObject({
      status: "recorded",
      replay: true,
      record_id: first.record_id,
    });
    expect(operations.listFollowUps()).toMatchObject([
      { action_type: "merchant_todo", external_call_started: false, payload: {}, attempts: 0 },
    ]);
  });
});
