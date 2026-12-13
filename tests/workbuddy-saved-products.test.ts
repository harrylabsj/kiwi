import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import {
  SAVED_LIST,
  SAVED_PUBLISH,
  listSaved,
  savedBatch,
  validQuery,
} from "../src/cloud/saved-products.js";
import { runSavedProducts } from "../src/workbuddy-adapter/saved-products.js";
import { recentWorkbook } from "../src/workbuddy-adapter/recent-workbook.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const items = ["A", "B"].map((sku) => ({ sku, revision: "sha256:" + "e".repeat(64) }));
const operation = "d".repeat(64);
const batch = savedBatch(items);
type Data = Record<string, unknown>;
const retry_ref = "c".repeat(64);
const toolScope = ["merchant:read", "merchant:excel-publish"];
it("读取和首次上架分别检查原店主和授权，不能通过直接调用绕过", async () => {
  const publishSaved = vi.fn(async () => ({ status: "succeeded" }));
  const savedProducts = vi.fn(async () => ({ status: "verified" }));
  const tools = buildMerchantMcpTools({} as never, {
    fileProducts: {
      merchantId: "shop",
      ownerPrincipalId: "actor",
      list: async () => [],
      publishExcel: async () => ({}),
      publishSaved,
      savedProducts,
    },
  });
  const actor = { merchant_id: "shop", principal_id: "actor", scopes: toolScope };
  const read = ["merchant:read"];
  expect(tools.listTools(read).map((t) => t.name)).toContain(SAVED_LIST);
  expect(tools.listTools(read).map((t) => t.name)).not.toContain(SAVED_PUBLISH);
  expect(tools.listTools(toolScope).map((t) => t.name)).toContain(SAVED_PUBLISH);
  for (const other of [
    { ...actor, principal_id: "other" },
    { ...actor, merchant_id: "other" },
    { ...actor, scopes: [] },
  ]) {
    expect((await tools.call(SAVED_LIST, {}, toolScope, other)).isError).toBe(true);
    expect((await tools.call(SAVED_PUBLISH, { items }, toolScope, other)).isError).toBe(true);
  }
  expect(
    (await tools.call(SAVED_PUBLISH, { items }, toolScope, { ...actor, scopes: read })).isError,
  ).toBe(true);
  expect((await tools.call(SAVED_PUBLISH, { items }, read, actor)).isError).toBe(true);
  expect(publishSaved).not.toHaveBeenCalled();
  expect(savedProducts).not.toHaveBeenCalled();
  await tools.call(SAVED_PUBLISH, { items }, toolScope, actor);
  expect(publishSaved).toHaveBeenCalledExactlyOnceWith({ items }, "actor");
});
it("按分页核对一份快照，公开记录、店主或商品变化后拒绝拼接旧页", () => {
  const products = Array.from({ length: 24 }, (_, i) => ({
    sku: "SKU" + i,
    title: "商品" + i,
    unit: "件",
    currency: "CNY",
    price: 29.9,
    category: "工具",
    status: "active" as const,
    updated_at: "2026-01-01T00:00:00Z",
    valid_until: "2030-01-01T00:00:00Z",
  }));
  const ctx = {
    scope: "1",
    table: {
      schema_version: "0.1.2",
      source: "merchant_upload" as const,
      runtime_owner_id: "owner",
      generated_at: "2026-01-01T00:00:00Z",
      products,
    },
    known: new Set(["SKU1"]),
    reserved: new Set<string>(),
    now: Date.parse("2026-12-01"),
  };
  const first = listSaved({}, ctx);
  expect(first).toMatchObject({ status: "verified", count: 20, total: 23 });
  const next = { cursor: first.next_cursor };
  expect(validQuery(next)).toBe(true);
  expect(listSaved(next, ctx)).toMatchObject({ count: 3, next_cursor: null });
  expect(listSaved(next, { ...ctx, scope: "2" })).toMatchObject({ code: "LIST_CHANGED" });
  ctx.known.add("SKU5");
  expect(listSaved(next, ctx)).toMatchObject({ code: "LIST_CHANGED" });
  ctx.known.delete("SKU5");
  products[21]!.price = 33;
  expect(listSaved(next, ctx)).toMatchObject({ code: "LIST_CHANGED" });
});
function fixture(fault = "") {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-saved-"));
  dirs.push(dir);
  const options = {
    dir,
    issuer: "https://test.example",
    installation: "install_" + "a".repeat(64),
    current: () => true,
    secret: () => "k".repeat(48),
    write: (path: string, value: unknown) =>
      writeFileSync(path, JSON.stringify(value), { mode: 0o600 }),
  };
  const history = recentWorkbook(options, "saved");
  const calls = vi.fn(async (name: string, args: Data) => {
    const wrap = (structuredContent: Data) => ({ isError: false, text: "", structuredContent });
    if (name === SAVED_LIST)
      return wrap({
        source: "saved-products",
        status: "verified",
        total: 2,
        count: 2,
        next_cursor: null,
        items: items.map((row) => ({
          ...row,
          title: "商品",
          category: "工具",
          state: "ready",
          private: "hidden",
        })),
      });
    if (name === SAVED_PUBLISH && fault === "lost") throw Error("network");
    const retry = name === "kiwi_merchant_retry_excel";
    const historical = name === "kiwi_merchant_excel_receipt";
    const partial = !retry && fault === "partial";
    return wrap({
      status: partial ? "partial" : "succeeded",
      saved: true,
      batch: fault === "wrong" ? "1".repeat(64) : batch,
      replay: historical,
      operation,
      published: partial ? 1 : 2,
      ...(historical ? { historical: true, retry_ref } : {}),
      ...(retry ? { retried_rows: args.rows } : {}),
      visibility_checked_at: "2026-09-01T00:00:00.000Z",
      rows: [
        { row: 1, status: "succeeded", action: "unchanged", visibility: "found", secret: "hidden" },
        {
          row: fault === "row" ? 5 : 2,
          status: partial ? "failed" : "succeeded",
          action: "unchanged",
          ...(partial ? {} : { visibility: "found" }),
        },
      ],
    });
  });
  const store = {
    ensureToken: async () => ({ scope: fault === "read" ? ["merchant:read"] : toolScope }),
    verifyExcelDestination: async () => fault !== "changed",
    clientFor: async () => ({
      callTool: calls,
      listTools: async () =>
        [SAVED_LIST, SAVED_PUBLISH, "kiwi_merchant_excel_receipt", "kiwi_merchant_retry_excel"].map(
          (name) => ({ name }),
        ),
    }),
  };
  return { dir, run: (value: Data) => runSavedProducts(value, store, history), calls };
}
it.each([
  { action: "publish" },
  { action: "publish", items: [] },
  { action: "publish", items: [items[0], items[0]] },
  { action: "publish", items: [{ ...items[0], price: "12" }] },
  { action: "list", merchant: "other" },
  { action: "list", sku: "A", title: "B" },
  { action: "publish", items, all: true },
  { action: "list", cursor: "1" },
  { action: "receipt", visibility: "yes" },
])("拒绝不明确选择 %j", async (request) => {
  const f = fixture();
  expect((await f.run(request)).status).toBe("invalid");
  expect(f.calls).not.toHaveBeenCalled();
});
it.each(["read", "changed"])("无发布权限或原店变化时不记单、不上架 %s", async (fault) => {
  const f = fixture(fault);
  expect((await f.run({ action: "publish", items })).status).toBe("blocked");
  expect(existsSync(join(f.dir, "recent-saved.enc"))).toBe(false);
  expect(f.calls).not.toHaveBeenCalled();
});
it.each(["wrong", "row"])("错误批次或错行不会被视为成功 %s", async (fault) => {
  const f = fixture(fault);
  expect((await f.run({ action: "publish", items })).status).toBe("unknown");
});
it("丢包只按原摘要查单，不重发，回执按商品编号映射", async () => {
  const f = fixture("lost");
  const page = await f.run({ action: "list" });
  expect(JSON.stringify(page)).not.toContain("hidden");
  const result = await f.run({ action: "publish", items: [...items].reverse() });
  expect(result).toMatchObject({
    status: "succeeded",
    historical: true,
    items: [{ sku: "A" }, { sku: "B" }],
  });
  expect(JSON.stringify(result)).not.toContain("hidden");
  expect(f.calls.mock.calls[1]).toEqual([SAVED_PUBLISH, { items }]);
  expect(f.calls.mock.calls[2]).toEqual([
    "kiwi_merchant_excel_receipt",
    { batch, verify_visibility: true },
  ]);
  expect(readFileSync(join(f.dir, "recent-saved.enc"), "utf8")).not.toContain(batch);
});
it("用原 SKU 选择明确失败项，不能传其他批次行号", async () => {
  const f = fixture("partial");
  await f.run({ action: "publish", items });
  const last = await f.run({ action: "receipt" });
  expect(last).toMatchObject({
    status: "partial",
    items: [
      { sku: "A", status: "succeeded" },
      { sku: "B", status: "failed" },
    ],
    retry_ref,
  });
  const retry = { action: "retry", operation, retry_ref };
  expect((await f.run({ ...retry, rows: [2] })).status).toBe("invalid");
  expect((await f.run({ ...retry, skus: ["Z"] })).status).toBe("invalid");
  expect(await f.run({ ...retry, skus: ["B"] })).toMatchObject({
    status: "succeeded",
    retried_skus: ["B"],
  });
  expect(f.calls.mock.calls.at(-1)).toEqual([
    "kiwi_merchant_retry_excel",
    { batch, operation, retry_ref, rows: [2] },
  ]);
});
