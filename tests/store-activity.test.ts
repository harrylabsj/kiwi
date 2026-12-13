import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import {
  openMerchantOperationsFacade,
  type MerchantOperationsFacade,
} from "../src/merchant-core/ops/facade.js";
import { readStoreActivity, type StoreActivitySource } from "../src/mcp/store-activity.js";
import type { WriteApprovalCandidate } from "../src/agent/merchant/action-candidate.js";
import { readFileSync } from "node:fs";
import { activitySchema, ACTIVITY_TOOL } from "../src/mcp/store-activity-schema.js";

let db: DatabaseSync;
let ops: MerchantOperationsFacade;
let source: StoreActivitySource;
const secret = "private-content-omit";
const now = () => "2026-10-29T10:00:00.000Z";
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  ops = openMerchantOperationsFacade({ db, merchantId: "a", now });
  source = { merchantId: "a", ownerPrincipalId: "owner", pending: () => [], operations: ops };
});
afterEach(() => db.close());
describe("本店经营只读", () => {
  it("共库商家隔离，查询按页返回，用户提供的店铺或操作指令被拒", () => {
    const second = openMerchantOperationsFacade({ db, merchantId: "b", now });
    const task = {
      trigger_event: "quote_not_answered",
      action_type: "merchant_todo",
      max_attempts: 3,
      payload: { note: secret },
    };
    for (const id of ["o-1", "o-2"]) ops.scheduleFollowUp({ ...task, opportunity_id: id });
    second.scheduleFollowUp({ ...task, opportunity_id: "other-shop" });
    const page = readStoreActivity(source, { section: "followups", limit: 1 });
    expect(page).toMatchObject({
      total: 2,
      next_cursor: "1",
      items: [{ action_type: "merchant_todo", attempts: 0 }],
    });
    expect(JSON.stringify(page)).not.toMatch(/private-content-omit|other-shop|lease|payload/);
    const end = readStoreActivity(source, { section: "followups", cursor: page.next_cursor });
    expect(end.items[0]?.task_id).not.toBe(page.items[0]?.task_id);
    expect(end.next_cursor).toBeNull();
    for (const args of [
      { merchant_id: "b" },
      { limit: 0 },
      { cursor: "-1" },
      { decision: "approve" },
      { section: "__proto__" },
    ]) {
      expect(() => readStoreActivity(source, { section: "followups", ...args })).toThrow();
    }
    expect(() =>
      readStoreActivity({ ...source, operations: second }, { section: "followups" }),
    ).toThrow(/无法核实/);
  });
  it("只展示未过期待核准的摘要，不暴露批准引用、参数、密钥或费用", () => {
    const valid: WriteApprovalCandidate = {
      candidate_id: "first",
      principal_id: "owner",
      tool: "policy_change",
      status: "pending_approval",
      created_at: now(),
      updated_at: now(),
      expires_at: "2099-01-01T00:00:00Z",
      arguments: { note: secret },
      arguments_hash: secret,
      preconditions: { details: secret },
      preconditions_hash: secret,
      risk: "high",
    };
    source.pending = () => [
      valid,
      { ...valid, candidate_id: "expired", expires_at: "2000-01-01T00:00:00Z" },
    ];
    const page = readStoreActivity(source, { section: "approvals" });
    expect(page).toMatchObject({ total: 1, items: [{ candidate_id: "first", risk: "high" }] });
    expect(JSON.stringify(page)).not.toContain(secret);
    source.pending = () => [{ ...valid, principal_id: "other" }];
    expect(() => readStoreActivity(source, { section: "approvals" })).toThrow(/无法核实/);
  });
  it("经营计划和人工申报保留来源，隐藏订单、客户、经营策略和金额明细", () => {
    ops.createPlan({
      source: "shopping-cli",
      source_account_id: secret,
      sku: "ABC",
      effective_from: "2026-11-01T00:00:00.000Z",
      conditions: {},
      actions: {},
      authorization: { owner: secret, scopes: [] },
      private_rules_ref: secret,
    });
    ops.recordManualOrder({
      source_namespace: "offline",
      source_account_id: secret,
      external_order_id: secret,
      reported_by: secret,
      lines: [{ line_id: "line", sku: "ABC", quantity: 1, amount_minor: 332211 }],
      currency: "CNY",
      total_minor: 332211,
      observed_at: now(),
    });
    const plans = readStoreActivity(source, { section: "plans" });
    const orders = readStoreActivity(source, { section: "orders" });
    expect(plans.items).toMatchObject([{ sku: "ABC" }]);
    expect(orders.items).toMatchObject([{ evidence_source: "manual_report" }]);
    expect(JSON.stringify({ plans, orders })).not.toMatch(
      /private-content-omit|332211|external_order_id|total_minor/,
    );
  });
  it("单笔审批核对不接受分页、跨项目或混入决定，缺失和错单不返回空列表", () => {
    const candidate_id = "act_11111111-2222-3333-4444-555555555555";
    const args = { section: "approvals", candidate_id };
    expect(() => readStoreActivity(source, args)).toThrow();
    source.approval = () => ({ candidate_id: "wrong" });
    expect(() => readStoreActivity(source, args)).toThrow();
    source.approval = () => ({ candidate_id, candidate_status: "expired" });
    for (const extra of [
      { cursor: "1" },
      { limit: 1 },
      { section: "orders" },
      { decision: "reject" },
      { candidate_id: "other" },
    ])
      expect(() => readStoreActivity(source, { ...args, ...extra })).toThrow();
    expect(readStoreActivity(source, args)).toMatchObject({
      total: 1,
      items: [{ candidate_id, candidate_status: "expired" }],
    });
  });
  it("真实能力声明与连接器一致", () => {
    const config = JSON.parse(
      readFileSync("integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/mcp.json", "utf8"),
    );
    expect(
      config.tools.find((t: { name: string }) => t.name === ACTIVITY_TOOL)?.inputSchema,
    ).toEqual(activitySchema);
  });
});
