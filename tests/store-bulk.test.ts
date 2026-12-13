import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MerchantPolicyRuntime } from "../src/merchant-core/policy-runtime.js";
import { publicDiscountBoundMinor } from "../src/merchant-core/public-discount.js";
import { BULK_READ, BULK_WRITE, createStoreBulk } from "../src/cloud/store-bulk.js";
import { runBulkCommand } from "../src/workbuddy-adapter/bulk-command.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import { bulkScope, bulkCeiling } from "../src/auth/merchant-scopes.js";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
type Data = Record<string, unknown>;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-volume-"));
  dirs.push(dir);
  const file = join(dir, "policy.json");
  let now = Date.now();
  const open = () =>
    new MerchantPolicyRuntime({
      file,
      now: () => new Date(now).toISOString(),
      log: () => {},
      basePolicy: {
        max_auto_discount_percent: 5,
        sku_max_discount_percent: { A: 2 },
        delivery_lead_days: 7,
        price_floors: { A: 17.43 },
        promos: { B: { bulk_discount_percent: 9 } },
      },
    });
  const runtime = open();
  const products = ["A", "B", "C"].map((sku) => ({
    sku,
    title: "商品" + sku,
    status: "active" as const,
    price: 19.99,
    currency: "CNY",
    unit: "件",
    stock: 80,
    updated_at: new Date(now).toISOString(),
    valid_until: new Date(now + 86400000).toISOString(),
  }));
  const bulk = createStoreBulk({
    runtime,
    merchantId: "shop",
    ownerPrincipalId: "owner",
    now: () => now,
    products: () => products,
  });
  const scopes = ["merchant:read", bulkScope(10)];
  const actor = { principal_id: "owner", merchant_id: "shop", scopes };
  const tools = buildMerchantMcpTools({} as never, {
    fileProducts: {
      merchantId: "shop",
      ownerPrincipalId: "owner",
      list: async () => products,
      bulk,
    },
  });
  const call = (v: Data, cap = 10) => bulk(v, "owner", "shop", cap);
  const preview = { action: "preview", sku: "A", bulk_threshold: 10, discount_percent: 10 };
  const apply = (review_id: unknown) => ({ action: "apply", sku: "A", review_id });
  return {
    file,
    open,
    runtime,
    products,
    bulk,
    tools,
    actor,
    call,
    preview,
    apply,
    advance: () => {
      now += 300001;
    },
  };
}
it("门槛上下分别试算，按原版本生效和取消，保留其他 SKU、普通折扣与底价", () => {
  const f = fixture();
  const trial = f.call(f.preview);
  expect(trial).toMatchObject({
    status: "preview",
    can_apply: true,
    after: {
      regular_percent: 2,
      regular_bound_minor: 1959,
      bulk_price_minor: 1799,
      qualifying_bound_minor: 1799,
    },
  });
  expect(JSON.stringify(trial)).not.toMatch(/17\.43|1743|private|floor|digest/);
  expect(f.runtime.current().version).toBe(0);
  const request = f.apply(trial.review_id);
  expect(f.call(request, 8).code).toBe("BULK_LIMIT_EXCEEDED");
  expect(f.call(request)).toMatchObject({ status: "applied", version: 1, replay: false });
  expect(f.call(request)).toMatchObject({ status: "applied", version: 1, replay: true });
  expect(f.call(f.preview)).toMatchObject({ status: "unchanged", can_apply: false });
  const policy = f.open().effective();
  expect(policy).toMatchObject({
    price_floors: { A: 17.43 },
    sku_max_discount_percent: { A: 2 },
    delivery_lead_days: 7,
    promos: {
      A: { bulk_threshold: 10, bulk_discount_percent: 10 },
      B: { bulk_discount_percent: 9 },
    },
  });
  expect(publicDiscountBoundMinor(1999, "A", policy, 9)).toBe(1959);
  expect(publicDiscountBoundMinor(1999, "A", policy, 10)).toBe(1799);
  expect(publicDiscountBoundMinor(1999, "B", policy, 99)).toBe(1899);
  expect(publicDiscountBoundMinor(1999, "B", policy, 100)).toBe(1819);
  const remove = f.call(
    { action: "preview", sku: "A", bulk_threshold: null, discount_percent: null },
    0,
  );
  expect(f.call(f.apply(remove.review_id), 0)).toMatchObject({
    version: 2,
    rule: { bulk_threshold: null, discount_percent: null },
  });
  expect(f.open().effective()?.promos).toEqual({ B: { bulk_discount_percent: 9 } });
});
it.each([
  { sku: "constructor" },
  { discount_percent: 1.25 },
  { discount_percent: 101 },
  { discount_percent: 0 },
  { bulk_threshold: 0 },
  { bulk_threshold: 2.5 },
  { bulk_threshold: null },
  { discount_percent: null },
  { price_floors: {} },
  { approved: true },
  { promos: {} },
])("拒绝额外指令与错误字段 %j", (extra) => {
  const f = fixture();
  expect(f.call({ ...f.preview, ...extra })).toMatchObject({ status: "blocked" });
  expect(f.runtime.current().version).toBe(0);
});
it.each(["version", "product", "time", "actor", "wrong-sku", "store", "file"])(
  "提交前复核 %s",
  (fault) => {
    const f = fixture(),
      review = f.call(f.preview);
    const args = f.apply(review.review_id);
    if (fault === "version") f.runtime.apply({ delivery_lead_days: 12 });
    if (fault === "product") f.products[0]!.price = 20;
    if (fault === "time") f.advance();
    if (fault === "file") writeFileSync(f.file, "broken");
    if (fault === "wrong-sku") args.sku = "B";
    expect(
      f.bulk(args, fault === "actor" ? "other" : "owner", fault === "store" ? "other" : "shop", 10)
        .status,
    ).toBe("blocked");
    expect(f.runtime.effective()?.promos?.A).toBeUndefined();
    if (fault === "file") expect(readFileSync(f.file, "utf8")).toBe("broken");
  },
);
it("普通让利权限不能修改批量规则，跨店、过量或读写权限不一致时拒绝", async () => {
  const f = fixture();
  const ordinary = ["merchant:read", "merchant:discount-limit-20"];
  const names = (s: string[]) => f.tools.listTools(s).map((x) => x.name);
  expect(names(ordinary)).toContain(BULK_READ);
  expect(names(ordinary)).not.toContain(BULK_WRITE);
  expect(names(f.actor.scopes)).toContain(BULK_WRITE);
  expect(bulkCeiling([bulkScope(1), bulkScope(2)])).toBeUndefined();
  expect(() => bulkScope(-1)).toThrow();
  const body = { sku: "A", review_id: f.call(f.preview).review_id };
  for (const actor of [
    { ...f.actor, scopes: ordinary },
    { ...f.actor, merchant_id: "wrong" },
    { ...f.actor, principal_id: "wrong" },
  ])
    expect((await f.tools.call(BULK_WRITE, body, f.actor.scopes, actor)).isError).toBe(true);
  expect(
    (await f.tools.call(BULK_READ, f.apply(body.review_id), f.actor.scopes, f.actor)).isError,
  ).toBe(true);
  expect(f.runtime.current().version).toBe(0);
});
it("只接受同商品、同版本回读，不转述响应中的内部字段和错误原文", async () => {
  const f = fixture();
  let changed = false;
  const callTool = vi.fn(async (name: string, args: Data) => {
    const raw = f.call(name === BULK_WRITE ? { ...args, action: "apply" } : args);
    const rule: Data = { ...(raw.rule as Data), secret: "private" };
    if (changed && name === BULK_READ) rule.sku = "other";
    return { isError: false, text: "", structuredContent: { ...raw, rule, extra: "hidden" } };
  });
  const store = {
    ensureToken: async () => ({ scope: f.actor.scopes }),
    clientFor: async () => ({
      callTool,
      listTools: async () => [{ name: BULK_READ }, { name: BULK_WRITE }],
    }),
  };
  const trial = await runBulkCommand(store, f.preview);
  expect(trial.can_apply).toBe(true);
  const submit = f.apply(trial.review_id);
  const result = await runBulkCommand(store, submit);
  expect(result).toMatchObject({ status: "applied", version: 1, readback: "verified" });
  expect(JSON.stringify([trial, result])).not.toMatch(/hidden|private|secret|floor/);
  changed = true;
  expect(await runBulkCommand(store, submit)).toMatchObject({ status: "unknown" });
  expect(f.runtime.current().version).toBe(1);
});
