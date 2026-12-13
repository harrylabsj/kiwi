import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { openMerchantOperationsFacade } from "../src/merchant-core/ops/facade.js";
import { createPlanBatch } from "../src/mcp/plan-batch.js";
import { PLAN_BATCH, parsePlanBatch } from "../src/mcp/plan-batch-input.js";
import { productRevision } from "../src/cloud/product-edit.js";
import { readStoreActivity } from "../src/mcp/store-activity.js";
import { runPlanBatch } from "../src/workbuddy-adapter/plan-batch.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import { READ_AUDIT_TOOLS } from "../src/mcp/read-audit.js";

type Data = Record<string, unknown>;
const merchant = "fixture-shop",
  owner = "fixture-owner",
  binding = "bound_" + "a".repeat(64);
const cleanup: DatabaseSync[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of cleanup.splice(0)) db.close();
});
function setup() {
  const db = new DatabaseSync(":memory:");
  cleanup.push(db);
  let stamp = Date.parse("2026-12-13T02:00:00Z");
  const now = () => new Date(stamp).toISOString();
  const ops = openMerchantOperationsFacade({ db, merchantId: merchant, now });
  const products = ["A", "B"].map((sku) => ({
    sku,
    title: "test",
    unit: "件",
    moq: 2,
    price: 98,
    stock: 9,
    currency: "CNY",
    status: "active" as const,
    updated_at: now(),
    valid_until: "2027-02-01T00:00:00Z",
  }));
  const governance = {
    featureEnabled: false,
    writeUnderOwnership: (): never => {
      throw Error("writer unavailable");
    },
  };
  const ctx = {
    db,
    operations: ops,
    ownerPrincipalId: owner,
    governance,
    product: (sku: string) => products.find((p) => p.sku === sku),
    now,
  };
  const service = createPlanBatch(ctx);
  const call = (input: Data, write = true) =>
    service(input, owner, merchant, "grant", binding, write);
  const creates = () =>
    products.map((p) => ({
      sku: p.sku,
      action: "plan_create",
      product_revision: productRevision(merchant, p),
      effective_from: "now",
      effective_to: "2027-01-01T00:00:00Z",
      quantity_min: 3,
    }));
  const targets = (action: string) =>
    products.map((p) => {
      const plan = ops.listPlans({ sku: p.sku })[0]!;
      return { sku: p.sku, action, expected_revision: plan.revision, plan_id: plan.plan_id };
    });
  const review = (items: Data[] = creates()) => {
    const result = call({ action: "prepare", items });
    expect(result).toMatchObject({ status: "preview", review_id: expect.stringMatching(/^pb_/) });
    return { action: "apply", review_id: result.review_id };
  };
  const receipts = () =>
    db
      .prepare(
        "SELECT count(*) AS n FROM merchant_command_idempotency WHERE operation='workbuddy.plan_batch'",
      )
      .get()?.n;
  return {
    db,
    ops,
    governance,
    products,
    call,
    ctx,
    service,
    review,
    creates,
    targets,
    receipts,
    tick: (ms: number) => {
      stamp += ms;
    },
  };
}

it("dry preview never grants a write, prepared rows commit together, receipt survives restart and detects edits", () => {
  const f = setup();
  const input = { action: "preview", items: f.creates() };
  const preview = f.call(input, false);
  expect(preview.status).toBe("preview");
  expect(preview).not.toHaveProperty("review_id");
  expect(f.call({ ...input, action: "prepare" }, false).status).toBe("blocked");
  const apply = f.review();
  expect(f.call(apply, false).status).toBe("blocked");
  expect(f.call({ ...apply, action: "receipt" }).code).toBe("PLAN_RECEIPT_NOT_FOUND");
  expect(f.ops.listPlans()).toHaveLength(0);
  expect(f.receipts()).toBe(0);
  f.tick(2000);
  const created = f.call(apply);
  expect(created).toMatchObject({
    status: "applied",
    replay: false,
    items: [
      { sku: "A", state: "ACTIVE", revision: 1 },
      { sku: "B", state: "ACTIVE", revision: 1 },
    ],
  });
  expect(new Set(f.ops.listPlans().map((p) => p.effective_from)).size).toBe(1);
  const restart = createPlanBatch(f.ctx);
  expect(restart(apply, owner, merchant, "new-grant", binding, true)).toMatchObject({
    replay: true,
    receipt_id: created.receipt_id,
  });
  const first = f.ops.listPlans({ sku: "A" })[0]!;
  f.ops.pausePlan(first.plan_id, 1, owner);
  expect(f.call({ ...apply, action: "receipt" }, false)).toMatchObject({
    replay: true,
    items: [{ changed_since: true }, { changed_since: false }],
  });
  expect(f.ops.listPlans()).toHaveLength(2);
  expect(f.receipts()).toBe(1);
  expect(JSON.stringify(created)).not.toMatch(/private_rules|scopes|price|billing_ref|grant/);
});
it("rolls back the first plan, its history and receipt when the second plan or receipt fails", () => {
  const f = setup(),
    apply = f.review();
  f.db.exec(
    "CREATE TRIGGER fail_second BEFORE INSERT ON merchant_operating_plans WHEN NEW.sku='B' BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  expect(f.call(apply).status).toBe("unknown");
  expect(f.ops.listPlans()).toEqual([]);
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM merchant_operating_plan_events").get()?.n).toBe(0);
  expect(f.receipts()).toBe(0);
  f.db.exec(
    "DROP TRIGGER fail_second; CREATE TRIGGER fail_receipt BEFORE INSERT ON merchant_command_idempotency BEGIN SELECT RAISE(ABORT,'fixture'); END",
  );
  expect(f.call(apply).status).toBe("unknown");
  expect(f.ops.listPlans()).toEqual([]);
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM merchant_operating_plan_events").get()?.n).toBe(0);
  expect(f.receipts()).toBe(0);
  f.db.exec("DROP TRIGGER fail_receipt");
  expect(f.call(apply).status).toBe("applied");
});
it("all four operations work on two products and switch only future conditions", () => {
  const f = setup();
  f.call(f.review());
  for (const action of ["plan_pause", "plan_resume"]) {
    const change = f.review(f.targets(action));
    expect(f.call(change)).toMatchObject({
      status: "applied",
      items: [{ sku: "A" }, { sku: "B" }],
    });
    expect(
      f.ops.listPlans().every((p) => p.status === (action === "plan_pause" ? "PAUSED" : "ACTIVE")),
    ).toBe(true);
  }
  const changes = f.targets("plan_change").map((target, i) => ({
    ...target,
    quantity_min: 5 + i,
    switch_at: "2026-12-20T00:00:00Z",
    product_revision: productRevision(merchant, f.products[i]!),
  }));
  const switched = f.call(f.review(changes));
  expect(switched).toMatchObject({
    status: "applied",
    items: [
      { quantity_min: 5, previous_id: changes[0]!.plan_id },
      { quantity_min: 6, previous_id: changes[1]!.plan_id },
    ],
  });
  expect(f.ops.listPlans()).toHaveLength(4);
  for (const [i, sku] of ["A", "B"].entries()) {
    const query = { sku, source: "file-product-table", sourceAccountId: merchant };
    expect(
      f.ops.getEffectivePlan({ ...query, at: "2026-12-19T23:59:59Z" })?.conditions.quantity_min,
    ).toBe(3);
    expect(
      f.ops.getEffectivePlan({ ...query, at: "2026-12-20T00:00:00Z" })?.conditions.quantity_min,
    ).toBe(5 + i);
  }
});
it.each([
  "expiry",
  "grant",
  "shop",
  "actor",
  "binding",
  "writer",
  "product",
  "resume-product",
  "overlap",
  "conflict",
  "restart",
])("a stale %s cannot apply even one row", (scenario) => {
  const f = setup();
  f.call(f.review());
  f.call(f.review(f.targets("plan_pause")));
  const apply = f.review(f.targets("plan_resume"));
  const second = f.ops.listPlans({ sku: "B" })[0]!;
  if (scenario === "conflict") f.ops.resumePlan(second.plan_id, second.revision, owner);
  if (scenario === "resume-product") f.products[1]!.stock++;
  if (scenario === "product") f.products[1]!.moq = 5;
  if (scenario === "expiry") f.tick(300001);
  if (scenario === "writer") f.governance.featureEnabled = true;
  const service = scenario === "restart" ? createPlanBatch(f.ctx) : f.service;
  if (scenario === "overlap") {
    expect(f.call({ action: "preview", items: f.creates() })).toMatchObject({
      status: "blocked",
      code: "INTERVAL_OVERLAP",
    });
    return;
  }
  const before = f.ops.listPlans();
  const result = service(
    apply,
    scenario === "actor" ? "other" : owner,
    scenario === "shop" ? "other" : merchant,
    scenario === "grant" ? "new" : "grant",
    scenario === "binding" ? "bound_" + "b".repeat(64) : binding,
    true,
  );
  expect(result.status).not.toBe("applied");
  expect(f.ops.listPlans()).toEqual(before);
  expect(f.receipts()).toBe(2);
});
it.each(["scopes", "private", "template", "billing", "source", "revoked", "expired"])(
  "preserves a historical plan with %s and never copies private fields",
  (scenario) => {
    const f = setup();
    const auth = {
      owner,
      scopes: scenario === "scopes" ? ["publish_quote"] : [],
      ...(scenario === "revoked" ? { revoked_at: f.ctx.now() } : {}),
      ...(scenario === "expired" ? { expires_at: f.ctx.now() } : {}),
    };
    for (const sku of ["A", "B"]) {
      const a = sku === "A";
      const p = f.ops.createPlan({
        sku,
        source: !a && scenario === "source" ? "external" : "file-product-table",
        source_account_id: merchant,
        conditions: { allowed_units: ["件"] },
        actions: {},
        authorization: a ? { owner, scopes: [] } : auth,
        effective_from: "2026-12-01T00:00:00.000Z",
        ...(!a && scenario === "private" ? { private_rules_ref: "sensitive" } : {}),
        ...(!a && scenario === "billing" ? { billing_ref: "sensitive" } : {}),
        ...(!a && scenario === "template" ? { template_revision: 3 } : {}),
      });
      f.ops.pausePlan(p.plan_id, 1, owner);
    }
    const result = f.call({ action: "prepare", items: f.targets("plan_resume") });
    expect(result).toMatchObject({ status: "blocked", row: 2 });
    const page = readStoreActivity(
      { operations: f.ops, merchantId: merchant, ownerPrincipalId: owner, pending: () => [] },
      { section: "plans" },
    );
    expect(page.items.find((p) => p.sku === "B")?.plan_access).not.toBe("local");
    expect(JSON.stringify(page)).not.toMatch(
      /publish_quote|sensitive|source_account_id|private_rules_ref/,
    );
    expect(f.ops.listPlans().every((p) => p.status === "PAUSED" && p.revision === 2)).toBe(true);
  },
);
it("rejects mixed actions, repeated SKUs, malformed batches, privilege injection and todo commands", () => {
  const [a, b] = setup().creates();
  for (const items of [
    [a],
    [a, a],
    [a, { ...b, owner: "other" }],
    [a, { ...b, action: "plan_pause" }],
    [a, { ...b, scopes: ["publish"] }],
    [a, { ...b, action: "followup_complete" }],
    Array(21).fill(a),
  ]) {
    expect(() => parsePlanBatch({ action: "prepare", items })).toThrow();
  }
});
it("the desktop validates a fresh receipt and stops on authorization or installation change", async () => {
  const f = setup(),
    scope = ["merchant:read", "merchant:activity-read", "merchant:activity-manage"];
  const tool = vi.fn(async (_name: string, input: Data) => ({
    text: "private",
    isError: false,
    structuredContent: {
      ...f.call(input),
      source: "store-plan-batch",
      binding_ref: binding,
    },
  }));
  const client = { callTool: tool, listTools: async () => [{ name: PLAN_BATCH }] };
  const store = {
    verifiedReference: () => binding,
    clientFor: async () => client,
    ensureToken: async () => ({ scope, access_token: "fixture" }),
  };
  const run = (v: Data) => runPlanBatch(store, v, () => true);
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(f.ctx.now()));
  const preview = await run({ action: "prepare", items: f.creates() });
  expect(preview.status).toBe("preview");
  const apply = { action: "apply", review_id: preview.review_id };
  const saved = await run(apply);
  expect(saved).toMatchObject({ status: "applied", readback: "verified", replay: false });
  expect(tool.mock.calls.map((c) => c[1].action)).toEqual(["prepare", "apply", "receipt"]);
  expect(JSON.stringify(saved)).not.toMatch(/bound_|private/);
  const original = tool.getMockImplementation()!;
  tool.mockImplementationOnce(original).mockRejectedValueOnce(Error("lost receipt"));
  expect((await run(apply)).status).toBe("unknown");
  expect((await run({ ...apply, action: "receipt" })).status).toBe("applied");
  expect((await runPlanBatch(store, apply, () => false)).status).toBe("blocked");
  scope.pop();
  expect((await run(apply)).status).toBe("blocked");
  expect((await run({ ...apply, action: "receipt" })).status).toBe("applied");
});
it("only advertises the batch tool for a scoped store, and cannot act on a different shop", async () => {
  const f = setup();
  const tools = buildMerchantMcpTools({} as never, {
    storeActivity: {
      batch: f.service,
      merchantId: merchant,
      ownerPrincipalId: owner,
      operations: f.ops,
      pending: () => [],
    },
    fileProducts: {
      merchantId: merchant,
      ownerPrincipalId: owner,
      list: async () => [],
      status: async () => ({ binding_ref: binding, card_published: true, connection: "published" }),
    },
  });
  const scope = ["merchant:read", "merchant:activity-read"];
  expect(READ_AUDIT_TOOLS.has(PLAN_BATCH)).toBe(true);
  expect(tools.listTools().some((t) => t.name === PLAN_BATCH)).toBe(false);
  expect(tools.listTools(scope).some((t) => t.name === PLAN_BATCH)).toBe(true);
  expect(
    (
      await tools.call(PLAN_BATCH, { action: "prepare", items: f.creates() }, scope, {
        principal_id: owner,
        merchant_id: "other",
        scopes: scope,
      })
    ).isError,
  ).toBe(true);
});

it("a product change during the second write rolls back both plan rows", () => {
  const f = setup();
  const apply = f.review();
  const create = f.ops.createPlan.bind(f.ops);
  vi.spyOn(f.ops, "createPlan").mockImplementation((input, options) => {
    const result = create(input, options);
    if (input.sku === "B") f.products[0]!.stock++;
    return result;
  });
  expect(f.call(apply)).toMatchObject({ status: "blocked", code: "PRODUCT_CHANGED", row: 1 });
  expect(f.ops.listPlans()).toHaveLength(0);
  expect(f.receipts()).toBe(0);
});

it("a future version cannot take effect after the original plan authorization expires", () => {
  const f = setup();
  const changes = f.products.map((product) => {
    const plan = f.ops.createPlan({
      source: "file-product-table",
      source_account_id: merchant,
      sku: product.sku,
      effective_from: "2026-12-01T00:00:00Z",
      conditions: { allowed_units: [product.unit] },
      actions: {},
      authorization: {
        owner,
        scopes: [],
        expires_at: product.sku === "A" ? "2026-12-25T00:00:00Z" : "2026-12-15T00:00:00Z",
      },
    });
    return {
      action: "plan_change",
      sku: product.sku,
      plan_id: plan.plan_id,
      expected_revision: 1,
      product_revision: productRevision(merchant, product),
      quantity_min: 5,
      switch_at: "2026-12-16T00:00:00Z",
    };
  });
  expect(f.call({ action: "prepare", items: changes })).toMatchObject({
    status: "blocked",
    row: 2,
    code: "PLAN_AUTHORIZATION_UNAVAILABLE",
  });
  expect(f.ops.listPlans().every((p) => p.revision === 1)).toBe(true);
});
it("a damaged journal cannot be replayed or used to overwrite the current plans", () => {
  const f = setup(),
    apply = f.review();
  expect(f.call(apply).status).toBe("applied");
  f.db.exec(
    "UPDATE merchant_command_idempotency SET result_json='{}' WHERE operation='workbuddy.plan_batch'",
  );
  const before = f.ops.listPlans();
  const reply = f.call(apply);
  expect(reply.status).not.toBe("applied");
  expect(f.ops.listPlans()).toEqual(before);
});
