import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  openMerchantOperationsFacade,
  type MerchantOperationsFacade,
} from "../src/merchant-core/ops/facade.js";
import { createActivityManager, taskVersion } from "../src/mcp/manage-activity.js";
import { productRevision } from "../src/cloud/product-edit.js";
import { createStoreRecorder } from "../src/mcp/store-records.js";
import { readStoreActivity } from "../src/mcp/store-activity.js";
import { runManagement } from "../src/workbuddy-adapter/manage-activity.js";

const merchantId = "shop",
  ownerPrincipalId = "owner";
const now = () => "2026-12-13T02:00:00.000Z";
const product = {
  sku: "A",
  title: "螺丝刀",
  price: 99,
  currency: "CNY",
  unit: "把",
  moq: 2,
  stock: 8,
  status: "active" as const,
  updated_at: now(),
  valid_until: "2027-02-01T00:00:00Z",
};
const create = {
  action: "plan_create",
  sku: "A",
  quantity_min: 3,
  product_revision: productRevision(merchantId, product),
  effective_from: "now",
  effective_to: "2027-01-01T00:00:00Z",
};
const governance = {
  featureEnabled: false,
  writeUnderOwnership: (): never => {
    throw Error("lost writer");
  },
};
let operations: MerchantOperationsFacade, db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  operations = openMerchantOperationsFacade({ db, merchantId, now });
});
afterEach(() => db.close());
const context = () => ({
  db,
  operations,
  ownerPrincipalId,
  governance,
  now,
  product: () => product,
});
const manage = (args: Record<string, unknown>) =>
  createActivityManager(context())(args, ownerPrincipalId, merchantId);
function list(section: string) {
  return readStoreActivity(
    { merchantId, ownerPrincipalId, operations, pending: () => [] },
    { section },
  ).items;
}
function createTodo() {
  const source = operations.ingestSource({
    source_namespace: "manual-rfq",
    source_account_id: merchantId,
    external_inquiry_id: "inquiry",
    external_event_id: "event",
    event_kind: "message",
    raw_excerpt: "sensitive-note",
    received_at: now(),
    operator: ownerPrincipalId,
    parse_version: "v1",
  });
  const { opportunity } = operations.createOpportunity({
    source_id: source.source.source_id,
    owner: ownerPrincipalId,
    operator: ownerPrincipalId,
    next_action: "联系",
    required_fields: ["quantity"],
    requirement_fields: [{ field: "quantity", value: 10, status: "UNKNOWN" }],
    basis: "manual",
  });
  const input = {
    action: "followup",
    opportunity_id: opportunity.opportunity_id,
    expected_revision: opportunity.revision,
    due_at: "2026-12-14T10:00:00Z",
  };
  const result = createStoreRecorder(context())(input, ownerPrincipalId, merchantId);
  const task = list("followups").find((t) => t.task_id === result.record_id)!;
  return { target: { task_id: task.task_id, expected_version: task.version }, input };
}

it("同一计划原单重放、暂停保留区间、恢复版本及按时间切换", () => {
  const first = manage(create);
  expect(first).toMatchObject({
    status: "applied",
    state: "ACTIVE",
    revision: 1,
    changed_since: false,
  });
  const target = { plan_id: first.record_id, sku: "A" };
  expect(manage({ ...create, effective_to: "2027-01-01T08:00:00+08:00" })).toMatchObject({
    replay: true,
    record_id: first.record_id,
  });
  expect(manage({ ...target, action: "plan_pause", expected_revision: 1 })).toMatchObject({
    state: "PAUSED",
    revision: 2,
  });
  expect(manage(create)).toMatchObject({ replay: true, changed_since: true });
  expect(manage({ ...create, quantity_min: 9 })).toMatchObject({ code: "INTERVAL_OVERLAP" });
  expect(manage({ ...target, action: "plan_resume", expected_revision: 1 })).toMatchObject({
    status: "blocked",
  });
  expect(manage({ ...target, action: "plan_resume", expected_revision: 2 })).toMatchObject({
    state: "ACTIVE",
    revision: 3,
  });
  const update = {
    action: "plan_change",
    ...target,
    product_revision: create.product_revision,
    expected_revision: 3,
    quantity_min: 8,
  };
  expect(manage(update)).toMatchObject({ code: "FUTURE_SWITCH_REQUIRED" });
  const scheduled = { ...update, switch_at: "2026-12-20T00:00:00Z" };
  const changed = manage(scheduled);
  expect(changed).toMatchObject({ state: "ACTIVE", previous_id: first.record_id, revision: 1 });
  expect(changed.record_id).not.toBe(first.record_id);
  expect(manage(scheduled)).toMatchObject({ replay: true, record_id: changed.record_id });
  const lookup = (at: string) =>
    operations.getEffectivePlan({
      source: "file-product-table",
      sourceAccountId: merchantId,
      sku: "A",
      at,
    });
  expect(lookup("2026-12-19T23:59:59.999Z")?.conditions.quantity_min).toBe(3);
  expect(lookup("2026-12-20T00:00:00.000Z")?.conditions.quantity_min).toBe(8);
  expect(list("plans")).toHaveLength(2);
  expect(
    operations
      .listPlans()
      .every((p) => p.authorization.scopes.length === 0 && !Object.keys(p.actions).length),
  ).toBe(true);
  expect(JSON.stringify(list("plans"))).not.toMatch(
    /authorization|private_rules|source_account|allow.*units/,
  );
});

it("未生效计划允许原地修改，不能提前恢复或越过已撤销的授权", () => {
  const first = manage({ ...create, effective_from: "2026-12-23T00:00:00Z" });
  const target = { sku: "A", plan_id: first.record_id };
  expect(
    manage({
      action: "plan_change",
      ...target,
      product_revision: create.product_revision,
      quantity_min: 6,
      expected_revision: 1,
    }),
  ).toMatchObject({ revision: 2, record_id: first.record_id });
  expect(list("plans")[0]?.quantity_min).toBe(6);
  expect(manage({ action: "plan_pause", ...target, expected_revision: 2 })).toMatchObject({
    state: "PAUSED",
  });
  expect(manage({ action: "plan_resume", ...target, expected_revision: 3 })).toMatchObject({
    code: "PLAN_NOT_STARTED",
  });
  const revoked = operations.createPlan({
    source: "file-product-table",
    source_account_id: merchantId,
    sku: "A",
    effective_from: "2026-12-10T00:00:00.000Z",
    effective_to: "2026-12-18T00:00:00.000Z",
    conditions: { allowed_units: ["把"] },
    actions: {},
    authorization: { owner: ownerPrincipalId, scopes: [], revoked_at: now() },
  });
  operations.pausePlan(revoked.plan_id, 1, ownerPrincipalId);
  expect(
    manage({ action: "plan_resume", sku: "A", plan_id: revoked.plan_id, expected_revision: 2 }),
  ).toMatchObject({ code: "PLAN_AUTHORIZATION_UNAVAILABLE" });
});
it("拒绝身份注入、跨店、过期商品、过小数量、旧版本和越权规则", () => {
  const handler = createActivityManager(context());
  expect(handler(create, "other", merchantId)).toMatchObject({ status: "blocked" });
  expect(handler(create, ownerPrincipalId, "other")).toMatchObject({ status: "blocked" });
  for (const patch of [
    { actor: "other" },
    { source: "host" },
    { merchant_id: "other" },
    { authorization: { scopes: ["publish_quote"] } },
    { actions: { discount: 99 } },
    { quantity_min: 1 },
    { effective_to: "2027-02-30T00:00:00Z" },
    { product_revision: "sha256:" + "0".repeat(64) },
  ]) {
    expect(manage({ ...create, ...patch }).status).toBe("blocked");
  }
  for (const change of [
    { moq: 3 },
    { status: "paused" as const },
    { test: true },
    { valid_until: now() },
  ]) {
    expect(
      createActivityManager({ ...context(), product: () => ({ ...product, ...change }) })(
        create,
        ownerPrincipalId,
        merchantId,
      ).status,
    ).toBe("blocked");
  }
  expect(
    createActivityManager({ ...context(), governance: { ...governance, featureEnabled: true } })(
      create,
      ownerPrincipalId,
      merchantId,
    ).status,
  ).toBe("unknown");
  expect(list("plans")).toHaveLength(0);
});
it("改期失败回滚，重放不创建重复任务，提前手工完成不产生发送尝试", () => {
  const { target, input } = createTodo();
  const move = { action: "followup_reschedule", ...target, due_at: "2026-12-15T10:00:00Z" };
  const fail = vi.spyOn(operations, "scheduleFollowUp").mockImplementationOnce(() => {
    throw Error("injected");
  });
  expect(manage(move)).toMatchObject({ status: "unknown" });
  fail.mockRestore();
  expect(list("followups")).toMatchObject([
    { task_id: target.task_id, status: "PENDING", version: target.expected_version },
  ]);
  const moved = manage(move);
  expect(moved).toMatchObject({ status: "applied", state: "PENDING", previous_id: target.task_id });
  expect(manage(move)).toMatchObject({ record_id: moved.record_id, replay: true });
  expect(
    createStoreRecorder(context())({ ...input, due_at: move.due_at }, ownerPrincipalId, merchantId),
  ).toMatchObject({ code: "DUPLICATE_TODO" });
  expect(manage({ ...target, action: "followup_complete" }).status).toBe("blocked");
  const next = list("followups").find((t) => t.task_id === moved.record_id)!;
  const complete = {
    action: "followup_complete",
    task_id: next.task_id,
    expected_version: next.version,
  };
  expect(manage(complete)).toMatchObject({ state: "SUCCEEDED", replay: false });
  expect(manage(complete)).toMatchObject({ state: "SUCCEEDED", replay: true });
  expect(manage(move)).toMatchObject({ changed_since: true });
  expect(
    operations.listFollowUps().every((t) => t.attempts === 0 && !t.external_call_started),
  ).toBe(true);
  expect(list("followups")).toHaveLength(2);
  expect(JSON.stringify(list("followups"))).not.toContain("sensitive-note");
});
it("仅取消未执行的内部待办，运行中、外部动作及其他来源保持原状", () => {
  const { target } = createTodo();
  const cancel = { action: "followup_cancel", ...target };
  expect(manage({ ...cancel, expected_version: "sha256:" + "f".repeat(64) }).status).toBe(
    "blocked",
  );
  expect(manage(cancel)).toMatchObject({ state: "CANCELLED" });
  expect(manage(cancel)).toMatchObject({ replay: true });
  for (const [trigger_event, action_type] of [
    ["owner_requested", "send_message"],
    ["rule", "merchant_todo"],
    ["owner_requested", "merchant_todo"],
  ] as const) {
    let row = operations.scheduleFollowUp({
      opportunity_id: "opp",
      trigger_event,
      action_type,
      max_attempts: 1,
      payload: {},
    });
    if (action_type === "merchant_todo" && trigger_event === "owner_requested") {
      operations.followups.markDue({ merchant_id: merchantId, task_id: row.task_id });
      row = operations.claimFollowUp(row.task_id, "worker", 30000);
    }
    const bad = {
      action: "followup_cancel",
      task_id: row.task_id,
      expected_version: taskVersion(row),
    };
    expect(manage(bad).status).toBe("blocked");
    expect(operations.followups.get(merchantId, row.task_id)?.status).toBe(row.status);
  }
});
it("客户端拒绝无管理授权和错单回执", async () => {
  const scope = ["merchant:read", "merchant:activity-read"];
  const callTool = vi.fn(async () => ({
    text: "",
    isError: false,
    structuredContent: {
      status: "applied",
      action: "plan_pause",
      record_id: "plan_" + "a".repeat(36),
      receipt_id: "sha256:" + "c".repeat(64),
      replay: false,
      changed_since: false,
      state: "PAUSED",
      revision: 2,
      effective_from: now(),
      effective_to: null,
    },
  }));
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_manage_activity" }],
      callTool,
    }),
  };
  const args = {
    action: "plan_pause",
    plan_id: "plan_" + "b".repeat(36),
    expected_revision: 1,
    sku: "A",
  };
  expect(await runManagement(store, args)).toMatchObject({ status: "blocked" });
  expect(callTool).not.toHaveBeenCalled();
  scope.push("merchant:activity-manage");
  expect(await runManagement(store, args)).toMatchObject({ status: "unknown" });
});
