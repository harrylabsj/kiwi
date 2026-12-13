import { expect, it, vi } from "vitest";
import { checkChatProduct, publishChatProduct } from "../src/workbuddy-adapter/chat-product.js";
import { recentWorkbook } from "../src/workbuddy-adapter/recent-workbook.js";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type RecordData = Record<string, unknown>;
const item = { title: "不锈钢收纳盒", price: "19.9", sku: "CASE-2", stock: 0 };
const operation = "a".repeat(64);
function fixture(fault = "") {
  const flags = { canPublish: true, live: true };
  const rememberExcel = vi.fn(async () => {});
  const rememberProduct = vi.fn(async () => {});
  const row = { row: 1, status: "succeeded", action: "added", visibility: "found" };
  const receipt = {
    status: "succeeded",
    operation,
    saved: true,
    replay: false,
    published: 1,
    rows: [row],
    visibility_checked_at: "2026-12-13T00:00:00.000Z",
    private_field: "sensitive",
  };
  const callTool = vi.fn(async (name: string, args: RecordData) => {
    const result = (structuredContent: RecordData) => ({
      structuredContent,
      isError: false,
      text: "",
    });
    if (name === "kiwi_merchant_publish_excel") {
      if (fault === "lost" || fault === "unconfirmed") throw Error("Lost");
      if (fault === "update") return result({ ...receipt, rows: [{ ...row, action: "updated" }] });
      if (fault === "wrong-row") return result({ ...receipt, rows: [{ ...row, row: 9 }] });
      if (fault === "denied") return result({ status: "blocked", code: "CAPACITY_EXCEEDED" });
      return result(receipt);
    }
    if (name === "kiwi_merchant_excel_receipt")
      return result({
        ...receipt,
        historical: true,
        replay: true,
        batch: fault === "lost" ? args.batch : "f".repeat(64),
      });
    if (name === "kiwi_merchant_get_product")
      return result({
        source: "file-product-table",
        product: {
          ...item,
          stock: fault === "wrong-stock" ? 2 : 0,
          price: fault === "wrong-price" ? 20 : 19.9,
          paused: fault === "paused",
          currency: "CNY",
          unit: "件",
          category: "未分类",
          revision: "sha256:" + "b".repeat(64),
        },
      });
    throw Error("unexpected");
  });
  const store = {
    rememberExcel,
    rememberProduct,
    verifyExcelDestination: async () => flags.live,
    checkExcelOpening: async () => (fault === "closed" ? "SHOP_PAUSED" : undefined),
    ensureToken: vi.fn(async () => ({
      scope: flags.canPublish ? ["merchant:read", "merchant:excel-publish"] : ["merchant:read"],
    })),
    clientFor: async () => ({
      callTool,
      listTools: async () =>
        [
          "kiwi_merchant_publish_excel",
          "kiwi_merchant_excel_receipt",
          ...(fault === "old" ? [] : ["kiwi_merchant_get_product"]),
        ].map((name) => ({ name })),
    }),
  };
  return { store, flags, callTool, rememberProduct, rememberExcel };
}
it("最小输入只在本机检查，生成稳定编号，未知库存与零库存分开", () => {
  const network = vi.spyOn(globalThis, "fetch");
  try {
    const data = { title: "样品", price: "29.90" };
    const checked = checkChatProduct(data);
    expect(checked).toMatchObject({
      status: "checked",
      currency: "CNY",
      unit: "件",
      category: "未分类",
      stock: null,
      uploaded: false,
    });
    expect(checked.sku).toMatch(/^KW-[0-9A-F]{16}$/);
    expect(checkChatProduct({ ...data, stock: 0 })).toMatchObject({ sku: checked.sku, stock: 0 });
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
  }
});
it.each([
  { price: 2 },
  { price: "0" },
  { price: "12.000" },
  { price: "-1" },
  { price: "1e3" },
  { sku: "__proto__" },
  { title: "" },
  { title: "=IMPORT()" },
  { title: "商品\n第二件" },
  { stock: -1 },
  { stock: null },
  { stock: 1.2 },
  { moq: 0 },
  { cost: "7" },
  { supply_note: "内部信息" },
  { file: "/private/abc" },
  { update_existing: true },
  { retry_failed: true },
  { merchant_id: "another" },
])("不接受歧义或额外指令 %j", async (change) => {
  const f = fixture();
  const result = await publishChatProduct({ ...item, ...change }, f.store);
  expect(result).toMatchObject({ status: "invalid", uploaded: false });
  expect(f.store.ensureToken).not.toHaveBeenCalled();
  expect(f.callTool).not.toHaveBeenCalled();
});
it("只添加选定商品，单品和 Excel 分开，并在原店回读价格与库存", async () => {
  const f = fixture();
  const output = await publishChatProduct(item, f.store);
  expect(output).toMatchObject({
    status: "succeeded",
    readback: "verified",
    sku: item.sku,
    published: 1,
  });
  expect(f.callTool.mock.calls[0]).toEqual([
    "kiwi_merchant_publish_excel",
    {
      update_existing: false,
      sheet: {
        fields: ["title", "price", "sku", "category", "unit", "currency", "stock"],
        rows: [[item.title, "19.90", "CASE-2", "未分类", "件", "CNY", "0"]],
        numbers: [1],
        ignored: 0,
      },
    },
  ]);
  expect(f.callTool.mock.calls[1]).toEqual(["kiwi_merchant_get_product", { sku: item.sku }]);
  expect(f.rememberExcel).not.toHaveBeenCalled();
  expect(f.rememberProduct).toHaveBeenCalledOnce();
  expect(JSON.stringify(output)).not.toMatch(/sensitive|不锈钢|19\.90/);
});
it.each(["old", "closed", "wrong-owner", "read-only"])(
  "未授权、错店、缺少回读或暂停均不提交 %s",
  async (fault) => {
    const f = fixture(fault);
    if (fault === "wrong-owner") f.flags.live = false;
    if (fault === "read-only") f.flags.canPublish = false;
    expect(await publishChatProduct(item, f.store)).toMatchObject({ status: "blocked" });
    expect(f.callTool).not.toHaveBeenCalled();
    expect(f.rememberProduct).not.toHaveBeenCalled();
  },
);
it.each([
  "wrong-stock",
  "wrong-price",
  "wrong-row",
  "paused",
  "update",
  "unconfirmed",
  "denied",
  "lost",
])("回执、只读补查或店内记录不一致时不重发 %s", async (fault) => {
  const f = fixture(fault);
  const result = await publishChatProduct(item, f.store);
  expect(result.status).toBe(
    fault === "lost" ? "succeeded" : fault === "denied" ? "blocked" : "unknown",
  );
  expect(f.callTool.mock.calls.filter(([n]) => n === "kiwi_merchant_publish_excel")).toHaveLength(
    1,
  );
  if (fault === "lost") {
    expect(result.historical).toBe(true);
    expect(f.callTool.mock.calls[1]).toEqual([
      "kiwi_merchant_excel_receipt",
      {
        batch: expect.stringMatching(/^[a-f0-9]{64}$/),
        verify_visibility: true,
      },
    ]);
  }
});
it("单件回执与 Excel 用不同加密记录，不串店，不允许复制替换", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-single-"));
  try {
    const ctx = {
      dir,
      installation: "install_" + "f".repeat(64),
      issuer: "https://test.example",
      current: () => true,
      secret: () => "x".repeat(48),
      write: (path: string, value: unknown) =>
        writeFileSync(path, JSON.stringify(value), { mode: 0o600 }),
    };
    const single = recentWorkbook(ctx, "product"),
      excel = recentWorkbook(ctx);
    const batch = { batch: "a".repeat(64), numbers: [1], ignored: 0 };
    await single.remember(batch, undefined, item.sku);
    const saved = readFileSync(join(dir, "recent-product.enc"));
    expect(saved.toString()).not.toContain(item.sku);
    const f = fixture("lost");
    expect(await recentWorkbook(ctx, "product").lookup(f.store)).toMatchObject({
      historical: true,
      sku: item.sku,
    });
    expect(await excel.lookup(f.store)).toMatchObject({ code: "NO_LOCAL_EXCEL_ATTEMPT" });
    await excel.remember({ ...batch, numbers: [2] });
    expect(readFileSync(join(dir, "recent-product.enc"))).toEqual(saved);
    const prior = f.callTool.mock.calls.length;
    expect(
      await recentWorkbook({ ...ctx, installation: "bound_" + "b".repeat(64) }, "product").lookup(
        f.store,
      ),
    ).toMatchObject({ status: "unknown" });
    writeFileSync(join(dir, "recent-excel.enc"), saved);
    expect(await excel.lookup(f.store)).toMatchObject({ status: "unknown" });
    expect(f.callTool).toHaveBeenCalledTimes(prior);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

it("仅按单件回执重试失败项，不能通过重试上传新数据或覆盖 Excel 记录", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-single-retry-"));
  try {
    const ctx = {
      dir,
      installation: "bound_" + "c".repeat(64),
      issuer: "https://test.example",
      current: () => true,
      secret: () => "k".repeat(48),
      write: (path: string, value: unknown) =>
        writeFileSync(path, JSON.stringify(value), { mode: 0o600 }),
    };
    const single = recentWorkbook(ctx, "product"),
      excel = recentWorkbook(ctx);
    const batch = "b".repeat(64),
      retry_ref = "d".repeat(64);
    await excel.remember({ batch: "a".repeat(64), numbers: [4], ignored: 1 });
    const original = readFileSync(join(dir, "recent-excel.enc"));
    await single.remember({ batch, numbers: [1], ignored: 0 }, undefined, item.sku);
    let sent = false;
    const callTool = vi.fn(async (name: string, args: RecordData) => {
      const result = (structuredContent: RecordData) => ({
        structuredContent,
        isError: false,
        text: "",
      });
      if (name === "kiwi_merchant_excel_receipt")
        return result({
          historical: true,
          replay: true,
          status: "failed",
          rows: [{ row: 1, status: "failed", action: "added" }],
          batch,
          operation,
          retry_ref,
          saved: true,
          published: 0,
        });
      expect(name).toBe("kiwi_merchant_retry_excel");
      expect(args).toEqual({ batch, operation, retry_ref, rows: [1] });
      if (sent) return result({ status: "blocked", code: "REVIEW_CURRENT_BATCH" });
      sent = true;
      return result({
        status: "succeeded",
        published: 1,
        replay: false,
        rows: [{ row: 1, status: "succeeded", action: "added" }],
        batch,
        operation,
        saved: true,
        retried_rows: [1],
      });
    });
    const store = {
      ensureToken: async () => ({ scope: ["merchant:read", "merchant:excel-publish"] }),
      clientFor: async () => ({
        callTool,
        listTools: async () => [
          { name: "kiwi_merchant_excel_receipt" },
          { name: "kiwi_merchant_retry_excel" },
        ],
      }),
    };
    const latest = await single.lookup(store);
    expect(latest).toMatchObject({ status: "failed", retry_ref, sku: item.sku });
    const request = { operation: latest.operation, retry_ref: latest.retry_ref, rows: [1] };
    for (const invalid of [
      { ...request, rows: [2] },
      { ...request, price: "1.00" },
    ])
      expect(await single.retry(store, invalid)).toMatchObject({ status: "invalid" });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(await single.retry(store, request)).toMatchObject({
      status: "succeeded",
      sku: item.sku,
      retried_rows: [1],
    });
    expect(await single.retry(store, request)).toMatchObject({
      status: "blocked",
      code: "REVIEW_CURRENT_BATCH",
    });
    expect(readFileSync(join(dir, "recent-excel.enc"))).toEqual(original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
