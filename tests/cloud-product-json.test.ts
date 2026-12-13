import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { planJsonImport, reviewJsonImport } from "../src/http/merchant-management/json-import.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { parseLegacyProducts } from "../src/cloud/product-json.js";
import { checkProductJson } from "../src/workbuddy-adapter/product-json.js";
import { productTableDigest, type CloudProductTable } from "../src/cloud/product-source.js";

const close: (() => void)[] = [];
afterEach(() => {
  while (close.length) close.pop()!();
  vi.restoreAllMocks();
});
const binding = "bound_" + "5".repeat(64);
const item = {
  sku: "S-A",
  title: "本店样品",
  price: 19.2,
  currency: "CNY",
  unit: "件",
  updated_at: "2026-10-02T10:00:00Z",
  valid_until: "2027-10-01T10:00:00Z",
  status: "active" as const,
};
const table: CloudProductTable = {
  schema_version: "0.1.2",
  merchant_id: "catalog-original",
  runtime_owner_id: "owner",
  source: "merchant_upload",
  generated_at: item.updated_at,
  products: [
    {
      ...item,
      stock: 8,
      category: "杯具",
      supply_note: "供货说明",
      public_details: { material: "陶瓷" },
      public_details_revision: "sha256:" + "a".repeat(64),
    },
  ],
};
const fresh = { ...item, price: 25.5, updated_at: "2026-11-02T10:00:00Z" };
const raw = (products: unknown[], patch: Record<string, unknown> = {}) =>
  JSON.stringify({ ...table, products, ...patch });
function setup() {
  let time = Date.now(),
    current = structuredClone(table);
  const db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "original-json-"));
  close.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const operations = new MerchantManagementOperationStore({
    db,
    now: () => new Date(time).toISOString(),
  });
  const access = {
    owner: "actor",
    origin: "https://merchant.example",
    dataDir: dir,
    binding: async () => binding,
    table: () => current,
  };
  const commit = vi.fn((next: CloudProductTable) => {
    current = next;
    return { digest: productTableDigest(next) };
  });
  const request = (body: Record<string, unknown>, login = "first") =>
    reviewJsonImport({
      access,
      merchantId: "owner",
      operations,
      binding,
      login,
      commit,
      body: { binding, ...body },
    });
  return {
    request,
    commit,
    dir,
    db,
    current: () => current,
    expire: () => {
      time += 301000;
    },
  };
}

it("原始商品表只读检查不加载店铺或回显原始字段，禁止访问软链接", () => {
  const f = setup(),
    file = join(f.dir, "资料.json");
  const network = vi.spyOn(globalThis, "fetch");
  writeFileSync(
    file,
    raw([...table.products, { ...item, sku: "S-B", stock: 0 }, { ...item, sku: "S-C" }]),
  );
  const report = checkProductJson(file);
  expect(report).toMatchObject({
    local_only: true,
    uploaded: false,
    store_checked: false,
    status: "checked",
    count: 3,
    rows: [
      { stock: "positive", public_details: true, supply_note: true },
      { stock: "zero" },
      { stock: "unspecified" },
    ],
  });
  expect(JSON.stringify(report)).not.toMatch(
    /资料|S-A|19\.2|陶瓷|本店|供货|owner|catalog-original/,
  );
  symlinkSync(file, file + ".json");
  expect(checkProductJson(file + ".json").status).toBe("invalid");
  expect(checkProductJson("资料.json").status).toBe("invalid");
  expect(network).not.toHaveBeenCalled();
});

it("按编号保留未指定商品、库存、类目和原问答版本，显式零写零，不能伪造修订", () => {
  const extra = {
    ...item,
    sku: "S-B",
    price: 13,
    stock: 0,
    public_details: { color: "灰" },
    public_details_revision: "sha256:" + "d".repeat(64),
  };
  const from = raw([{ ...fresh, stock: null }, extra]);
  const plan = planJsonImport(from, table, "owner");
  expect(plan.preview).toMatchObject({ added: 1, updated: 1, removed: 0 });
  expect(plan.table.products[0]).toEqual({
    ...table.products[0],
    price: 25.5,
    updated_at: fresh.updated_at,
  });
  expect(plan.table.products[1]).toMatchObject({
    sku: "S-B",
    stock: 0,
    public_details: { color: "灰" },
  });
  expect(plan.table.products[1]?.public_details_revision).not.toBe(extra.public_details_revision);
  const next = planJsonImport(
    raw([{ ...fresh, updated_at: "2026-12-01T01:20:00Z", stock: 0, public_details: {} }]),
    plan.table,
    "owner",
  );
  expect(next.preview.kept).toBe(1);
  expect(next.table.products[0]).toMatchObject({ stock: 0, public_details: {} });
  expect(next.table.products[0]?.public_details_revision).not.toBe(
    table.products[0]?.public_details_revision,
  );
  expect(next.table.products[1]).toEqual(plan.table.products[1]);
});

it("未提交前核对原店、预览会话和文件，过期或其他操作改变原表则拒绝", () => {
  const f = setup(),
    source = raw([fresh]);
  const preview = f.request({ action: "preview", source });
  if (!("ref" in preview)) throw Error();
  const save = { action: "save", source, ref: preview.ref };
  expect(f.commit).not.toHaveBeenCalled();
  expect(() => f.request({ ...save, binding: "bound_" + "1".repeat(64) })).toThrow();
  expect(() => f.request(save, "second")).toThrow();
  expect(() => f.request({ ...save, source: raw([{ ...fresh, price: 99 }]) })).toThrow();
  f.current().products[0]!.stock = 5;
  expect(() => f.request(save)).toThrow();
  f.current().products[0]!.stock = 8;
  f.expire();
  expect(() => f.request(save)).toThrow();
  expect(f.commit).not.toHaveBeenCalled();
});

it("同一次提交、回执丢失后重查及重复原表最多一次写入", () => {
  const f = setup(),
    source = raw([fresh]);
  const preview = f.request({ action: "preview", source });
  if (!("ref" in preview)) throw Error();
  const save = { action: "save", source, ref: preview.ref };
  expect(() => f.request({ ...save, action: "receipt" })).toThrow();
  const stored = f.request(save);
  expect(stored).toMatchObject({ status: "saved", published: false, replay: false });
  expect(f.request(save)).toEqual({ ...stored, replay: true });
  expect(f.request({ ...save, action: "receipt" }, "later")).toEqual({ ...stored, replay: true });
  expect(f.request({ action: "preview", source })).toMatchObject({ status: "unchanged" });
  expect(f.commit).toHaveBeenCalledTimes(1);
  expect(
    JSON.stringify(f.db.prepare("select * from merchant_management_operations").all()),
  ).not.toMatch(/S-A|25\.5|陶瓷/);
});

it("写入后回读不一致只表示待核实，重复投递不会再写", () => {
  const f = setup(),
    source = raw([fresh]);
  const preview = f.request({ action: "preview", source });
  if (!("ref" in preview)) throw Error();
  const save = { action: "save", source, ref: preview.ref };
  f.commit.mockReturnValueOnce({ digest: "sha256:" + "1".repeat(64) });
  expect(f.request(save)).toMatchObject({ status: "unverified" });
  expect(f.request(save)).toMatchObject({ status: "unverified", replay: true });
  expect(f.commit).toHaveBeenCalledTimes(1);
});

it("原店归属、冲突、测试商品、暂停、重复键和私有列均须核对", () => {
  for (const patch of [
    { merchant_id: "another" },
    { runtime_owner_id: "other" },
    { source: "test_fixture" },
    { schema_version: "0.2.0" },
    { runtime_owner_id: undefined, merchant_id: undefined },
  ]) {
    expect(() => planJsonImport(raw([fresh], patch), table, "owner")).toThrow();
  }
  for (const change of [
    { test: true },
    { stock: -1 },
    { price: 1.001 },
    { price: 0 },
    { cost: 123 },
    { public_details: { floor: "1" } },
    { updated_at: "2001-01-01" },
    { title: "多行\n名称" },
  ]) {
    expect(() => planJsonImport(raw([{ ...fresh, ...change }]), table, "owner")).toThrow();
  }
  expect(() =>
    planJsonImport(raw([fresh]), { ...table, products: [{ ...item, status: "paused" }] }, "owner"),
  ).toThrow();
  expect(() => parseLegacyProducts(raw([item, item]))).toThrow();
  expect(() =>
    parseLegacyProducts(raw([fresh]).replace('"price":', '"pr\\u0069ce":10,"price":')),
  ).toThrow();
  expect(() => parseLegacyProducts(raw([fresh]).replace("25.5", "25.5000000000000001"))).toThrow();
});
