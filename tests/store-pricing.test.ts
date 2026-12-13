import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStorePricing } from "../src/cloud/store-pricing.js";
import { MerchantPolicyRuntime } from "../src/merchant-core/policy-runtime.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "store-pricing-"));
  dirs.push(dir);
  const file = path.join(dir, "policy.json");
  let time = Date.parse("2026-12-01T01:00:00Z");
  const runtime = new MerchantPolicyRuntime({
    file,
    now: () => new Date(time).toISOString(),
    log: () => {},
    basePolicy: {
      max_auto_discount_percent: 3,
      sku_max_discount_percent: { A: 6, B: 9 },
      promos: { B: { bulk_discount_percent: 12 } },
      price_floors: { A: 19.64 },
      min_unit_price_private: 11.15,
      delivery_lead_days: 7,
    },
  });
  const rows = ["A", "B", "C"].map((sku) => ({
    sku,
    title: "item",
    price: 19.99,
    stock: 4,
    status: "active" as const,
    unit: "件",
    currency: "CNY",
    updated_at: "2026-11-01T00:00:00Z",
    valid_until: "2027-12-01T00:00:00Z",
  }));
  const price = createStorePricing({
    runtime,
    now: () => time,
    merchantId: "store",
    ownerPrincipalId: "owner",
    products: () => rows,
  });
  const preview = (discount_percent: number | null, sku?: string) =>
    price({ action: "preview", discount_percent, sku }, "owner", "store", 10);
  const apply = (id: unknown, limit = 10) =>
    price({ action: "apply", review_id: id }, "owner", "store", limit);
  return {
    file,
    price,
    preview,
    apply,
    runtime,
    rows,
    expire: () => {
      time += 300001;
    },
  };
}
it("店主只改指定商品，保存后回读，重试不改版本，撤销覆盖恢复默认", () => {
  const { price, preview, apply, runtime } = fixture();
  const trial = preview(8, "A");
  expect(trial).toMatchObject({
    can_apply: true,
    before: { effective_percent: 6 },
    after: { effective_percent: 8, public_counter_bound_minor: 1839 },
  });
  expect(JSON.stringify(trial)).not.toMatch(/19\.64|11\.15|floor|digest|private/);
  expect(runtime.current().version).toBe(0);
  expect(apply(trial.review_id, 5).status).toBe("blocked");
  expect(apply(trial.review_id)).toMatchObject({ version: 1, replay: false });
  expect(apply(trial.review_id)).toMatchObject({ version: 1, replay: true });
  expect(runtime.effective()).toMatchObject({
    price_floors: { A: 19.64 },
    delivery_lead_days: 7,
    sku_max_discount_percent: { A: 8, B: 9 },
  });
  expect(apply(preview(null, "A").review_id).status).toBe("applied");
  expect(price({ action: "read", sku: "A" }, "owner", "store")).toMatchObject({
    rule: { sku_discount_percent: null, effective_percent: 3 },
  });
  expect(runtime.effective()?.sku_max_discount_percent).toEqual({ B: 9 });
});
it("篡改、跨店、私有字段、促销冲突及越权不生效", () => {
  const { price, preview, apply, runtime } = fixture();
  const trial = preview(7, "A");
  const input = { action: "apply", review_id: trial.review_id };
  for (const [actor, store] of [
    ["other", "store"],
    ["owner", "other"],
  ])
    expect(price(input, actor!, store!, 10).status).toBe("blocked");
  expect(price(input, "owner", "store").status).toBe("blocked");
  for (const extra of [{ approved: true }, { price_floors: {} }, { discount_percent: 99 }]) {
    expect(price({ ...input, ...extra }, "owner", "store", 10).status).toBe("blocked");
  }
  expect(preview(8, "B")).toMatchObject({
    code: "PROMOTION_OVERRIDES_LIMIT",
    after: { effective_percent: 12 },
  });
  expect(preview(15)).toMatchObject({ can_apply: false });
  expect(preview(8, "__proto__").status).toBe("blocked");
  expect(preview(7, "missing").status).toBe("blocked");
  expect(apply("spoofed").status).toBe("blocked");
  expect(runtime.current().version).toBe(0);
});
it("策略、商品版本或有效期变化必须重新试算", () => {
  const { preview, apply, rows, runtime, expire } = fixture();
  const first = preview(7, "A");
  rows[0]!.price = 15;
  expect(apply(first.review_id).code).toBe("PRODUCT_CHANGED");
  const second = preview(7, "A");
  runtime.apply({ delivery_lead_days: 10 });
  expect(apply(second.review_id).code).toBe("POLICY_CHANGED");
  const third = preview(6);
  expire();
  expect(apply(third.review_id).code).toBe("REVIEW_EXPIRED");
  expect(runtime.current().version).toBe(1);
});
it("配置损坏后既不覆盖文件也不宣布修改成功", () => {
  const { file, preview, apply, runtime } = fixture();
  runtime.apply({ delivery_lead_days: 10 });
  const trial = preview(6);
  writeFileSync(file, "{corrupt");
  expect(apply(trial.review_id).code).toBe("POLICY_UNAVAILABLE");
  expect(readFileSync(file, "utf8")).toBe("{corrupt");
});
