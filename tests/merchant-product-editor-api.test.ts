import { afterEach, describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ADMIN_SESSION_COOKIE, MerchantAdminSessions } from "../src/auth/merchant-sessions.js";
import { createMerchantManagementApiHandler } from "../src/http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../src/http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";
import { commitProductTable, loadProductTableSnapshot, parseProductTable } from "../src/cloud/product-source.js";
import { columnName, singleSheetXlsx, xmlEscape } from "../src/fs/office-xml.js";

const LEGACY_TITLE = "螺丝刀".repeat(40) + "甲";
const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
function fixture(legacyTitle?: string) {
  const db = new DatabaseSync(":memory:"); cleanup.push(() => db.close());
  const dir = mkdtempSync(path.join(tmpdir(), "kiwi-editor-api-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "products.json");
  const merchantId = "editor-merchant";
  const table = parseProductTable({ schema_version: "0.1.2", merchant_id: merchantId, source: "merchant_upload", generated_at: new Date().toISOString(), products: [
    { sku: "A", title: "螺丝刀", price: 19.7, currency: "CNY", unit: "件", valid_until: "2099-01-01T00:00:00Z", updated_at: "2026-11-27T00:00:00Z", status: "active", supply_note: "原供货说明", public_details: { overview: "25合一" } },
    { sku: "B", title: "其他商品", price: 1, currency: "CNY", unit: "件", stock: 5, valid_until: "2099-01-01T00:00:00Z", updated_at: "2026-11-27T00:00:00Z", status: "active" },
  ] }, "fixture");
  if (legacyTitle === undefined) {
    commitProductTable(file, merchantId, table);
  } else {
    table.products[0]!.title = legacyTitle;
    writeFileSync(file, JSON.stringify(table));
  }
  const sessions = new MerchantAdminSessions({ db });
  const handler = createMerchantManagementApiHandler({
    merchantId, generation: () => 1, runtimeVersion: "test", sessions,
    listPending: () => [], mintCandidateConfirmation: () => "unused", executeDecision: async () => {},
    drafts: new MerchantImportDraftStore({ db }), operations: new MerchantManagementOperationStore({ db }),
    serviceState: new MutableServiceState("OPERATING"), readiness: async () => ({ ready: true, checks: {} }),
    marketplacePlatforms: async () => [{ id: "custom-shop", label: "配置的平台", domain: "shop.example", url_template: "https://shop.example/{id}", sort_order: 1 }],
    productsImport: { currentTable: () => { const s = loadProductTableSnapshot(file, merchantId); return { digest: s.digest, records: s.records }; }, commit: (table) => commitProductTable(file, merchantId, table) },
  });
  async function request(method: string, url: string, cookie?: string, csrf?: string, body?: unknown, raw?: string | Uint8Array) {
    const data = raw ?? (body === undefined ? "" : JSON.stringify(body));
    const req = Object.assign(Readable.from(data ? [Buffer.from(data)] : []), {
      method, url, headers: { ...(cookie ? { cookie } : {}), ...(csrf ? { "x-csrf-token": csrf } : {}), host: "merchant.example", "content-type": typeof raw === "string" ? "text/csv" : raw ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/json" },
    }) as unknown as IncomingMessage;
    return await new Promise<{ status: number; body: Record<string, unknown> }>((resolve) => {
      const res = { headersSent: false, status: 200,
        writeHead(status: number) { this.status = status; this.headersSent = true; },
        end(value = "{}") { resolve({ status: this.status, body: JSON.parse(String(value)) as Record<string, unknown> }); },
      };
      handler(req, res as unknown as ServerResponse);
    });
  }
  async function login(role: "owner" | "viewer" = "owner", tenant = merchantId) {
    const { sessionId } = sessions.createSession({ principalId: `admin:${tenant}`, merchantId: tenant, role });
    const cookie = `${ADMIN_SESSION_COOKIE}=${sessionId}`;
    const session = await request("GET", "/merchant/api/session", cookie);
    return { cookie, csrf: String(session.body["csrf_token"]) };
  }
  return { request, login, file, merchantId };
}

function tabularProducts(format: "csv" | "xlsx", sku: string, title: string): string | Uint8Array {
  const rows = [
    ["sku", "title", "currency", "unit", "price", "valid_until", "stock"],
    [sku, title, "CNY", "件", "20.5", "2099-01-01", "7"],
  ];
  if (format === "csv") return rows.map((row) => row.map((cell) => `"${cell}"`).join(",")).join("\n");
  const sheetRows = rows.map((row, index) => {
    const rowNumber = index + 1;
    const cells = row.map((cell, column) =>
      `<c r="${columnName(column)}${rowNumber}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(cell)}</t></is></c>`);
    return `<row r="${rowNumber}">${cells.join("")}</row>`;
  });
  return singleSheetXlsx("商品", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows.join("")}</sheetData></worksheet>`);
}

describe("商品页面直接编辑 API（无监听端口）", () => {
  it("编辑保留同 SKU 的历史长标题，拒绝超长改名和借用，自其他 SKU 合并时保留历史商品", async () => {
    const f = fixture(LEGACY_TITLE), auth = await f.login();
    const endpoint = "/merchant/api/v1/products/import-drafts";
    const state = await f.request("GET", "/merchant/api/v1/products/edit-state?sku=A", auth.cookie);
    expect(state.status).toBe(200);
    const table = state.body["table"] as { products: Array<Record<string, unknown>> };
    const original = table.products[0]!;
    expect(original["title"]).toBe(LEGACY_TITLE);
    const raw = readFileSync(f.file, "utf8");
    for (const change of [{ title: LEGACY_TITLE + "新" }, { sku: "B" }, { sku: "C" }]) {
      const invalid = await f.request("POST", endpoint, auth.cookie, auth.csrf, {
        table: { ...table, products: [{ ...original, ...change }] },
      });
      expect(invalid.status).toBe(422);
      expect(JSON.stringify(invalid.body)).toContain("120");
      expect(readFileSync(f.file, "utf8")).toBe(raw);
    }
    const edit = await f.request("POST", endpoint, auth.cookie, auth.csrf, {
      table: { ...table, products: [{ ...original, price: 20.5, stock: 7 }] },
      base_digest: state.body["base_digest"],
    });
    expect(edit.status).toBe(200);
    expect(edit.body["preview"]).toMatchObject({ added: 0, updated: 1, kept: 1 });
    expect(readFileSync(f.file, "utf8")).toBe(raw);
    const saved = await f.request("POST", `${endpoint}/${String(edit.body["draft_id"])}/commit`, auth.cookie, auth.csrf, {
      expected_draft_digest: edit.body["digest"], idempotency_key: "save-legacy",
    });
    expect(saved.body["status"]).toBe("succeeded");
    const updated = loadProductTableSnapshot(f.file, f.merchantId);
    expect(updated.records[0]).toMatchObject({ sku: "A", title: LEGACY_TITLE, price: 20.5, stock: 7 });
    expect(updated.records[1]).toMatchObject({ sku: "B", stock: 5 });

    const other = await f.request("GET", "/merchant/api/v1/products/edit-state?sku=B", auth.cookie);
    expect(other.status).toBe(200);
    const otherTable = other.body["table"] as { products: Array<Record<string, unknown>> };
    otherTable.products[0]!["stock"] = 9;
    const merge = await f.request("POST", endpoint, auth.cookie, auth.csrf, {
      table: otherTable,
      base_digest: other.body["base_digest"],
    });
    expect(merge.status).toBe(200);
    expect(merge.body["preview"]).toMatchObject({ added: 0, updated: 1, kept: 1 });
    const merged = await f.request("POST", `${endpoint}/${String(merge.body["draft_id"])}/commit`, auth.cookie, auth.csrf, {
      expected_draft_digest: merge.body["digest"], idempotency_key: "save-other-with-legacy",
    });
    expect(merged.body["status"]).toBe("succeeded");
    const records = loadProductTableSnapshot(f.file, f.merchantId).records;
    expect(records[0]).toEqual(updated.records[0]);
    expect(records[1]).toMatchObject({ sku: "B", stock: 9 });
  });

  it.each(["csv", "xlsx"] as const)("%s 解析和提交逐字保留同 SKU 带首尾空格的历史长标题，拒绝借用", async (format) => {
    const title = ` ${LEGACY_TITLE} `;
    const f = fixture(title), auth = await f.login();
    const parse = `/merchant/api/v1/products/import-parse?format=${format}`;
    const draftEndpoint = "/merchant/api/v1/products/import-drafts";
    const before = readFileSync(f.file, "utf8");
    const invalid = await f.request("POST", parse, auth.cookie, auth.csrf, undefined, tabularProducts(format, "B", title));
    expect(invalid.body["ok"]).toBe(false);
    expect(JSON.stringify(invalid.body["errors"])).toContain("120");
    const parsed = await f.request("POST", parse, auth.cookie, auth.csrf, undefined, tabularProducts(format, "A", title));
    expect(parsed.body).toMatchObject({ ok: true, table: { products: [{ sku: "A", title, stock: 7 }] } });
    const draft = await f.request("POST", draftEndpoint, auth.cookie, auth.csrf, { table: parsed.body["table"] });
    expect(draft.status).toBe(200);
    expect(draft.body["preview"]).toMatchObject({ updated: 1, kept: 1 });
    expect(readFileSync(f.file, "utf8")).toBe(before);
    const saved = await f.request("POST", `${draftEndpoint}/${String(draft.body["draft_id"])}/commit`, auth.cookie, auth.csrf, {
      expected_draft_digest: draft.body["digest"], idempotency_key: "import-legacy",
    });
    expect(saved.body["status"]).toBe("succeeded");
    const records = loadProductTableSnapshot(f.file, f.merchantId).records;
    expect(records[0]).toMatchObject({ sku: "A", title, price: 20.5, stock: 7 });
    expect(records[1]).toMatchObject({ sku: "B", stock: 5 });
  });

  it("读取原商品与平台配置 → 未填库存保留未知语义（不写 0）→ 同键重放，保留其他商品及规格", async () => {
    const f = fixture(), auth = await f.login();
    const state = await f.request("GET", "/merchant/api/v1/products/edit-state?sku=A", auth.cookie);
    expect(state.status).toBe(200);
    expect(state.body["platforms"]).toEqual([{ id: "custom-shop", label: "配置的平台" }]);
    const table = state.body["table"] as { products: Array<Record<string, unknown>> };
    expect(table.products[0]).not.toHaveProperty("stock");
    table.products[0]!["title"] = "更新名称"; table.products[0]!["category"] = "工具";
    const draft = await f.request("POST", "/merchant/api/v1/products/import-drafts", auth.cookie, auth.csrf, { table, base_digest: state.body["base_digest"] });
    expect(draft.status).toBe(200);
    const endpoint = `/merchant/api/v1/products/import-drafts/${String(draft.body["draft_id"])}/commit`;
    const body = { expected_draft_digest: draft.body["digest"], idempotency_key: "save-a" };
    const saved = await f.request("POST", endpoint, auth.cookie, auth.csrf, body);
    expect(saved.body["status"]).toBe("succeeded");
    const replay = await f.request("POST", endpoint, auth.cookie, auth.csrf, body);
    expect(replay.body["operation_id"]).toBe(saved.body["operation_id"]);
    const records = loadProductTableSnapshot(f.file, f.merchantId).records;
    expect(records[0]).toMatchObject({ sku: "A", title: "更新名称", category: "工具", supply_note: "原供货说明", public_details: { overview: "25合一" } });
    expect(records[0]).not.toHaveProperty("stock");
    expect(records[1]).toMatchObject({ sku: "B", stock: 5 });
  });
  it.each([null, "", "  "])("JSON 库存 %j 按未知处理（不写 0），不修改未参与导入的 SKU", async (stock) => {
    const f = fixture(), auth = await f.login();
    const state = await f.request("GET", "/merchant/api/v1/products/edit-state?sku=B", auth.cookie);
    const table = state.body["table"] as { products: Array<Record<string, unknown>> };
    table.products[0]!["stock"] = stock;
    const draft = await f.request("POST", "/merchant/api/v1/products/import-drafts", auth.cookie, auth.csrf, { table });
    expect(draft.status).toBe(200);
    expect(draft.body["preview"]).toMatchObject({ added: 0, updated: 1, kept: 1 });
    expect(loadProductTableSnapshot(f.file, f.merchantId).records[1]?.stock).toBe(5);
    const endpoint = `/merchant/api/v1/products/import-drafts/${String(draft.body["draft_id"])}/commit`;
    const saved = await f.request("POST", endpoint, auth.cookie, auth.csrf, { expected_draft_digest: draft.body["digest"], idempotency_key: "save-b" });
    expect(saved.body["status"]).toBe("succeeded");
    const records = loadProductTableSnapshot(f.file, f.merchantId).records;
    expect(records[0]).not.toHaveProperty("stock");
    expect(records[1]).not.toHaveProperty("stock");
    expect(records[1]).toMatchObject({ sku: "B" });
  });
  it("拒绝缺少商品名或价格的 JSON，并按行提醒；不改变原数据", async () => {
    const f = fixture(), auth = await f.login();
    const state = await f.request("GET", "/merchant/api/v1/products/edit-state?sku=A", auth.cookie);
    const table = state.body["table"] as { products: Array<Record<string, unknown>> };
    delete table.products[0]!["title"]; delete table.products[0]!["price"];
    const result = await f.request("POST", "/merchant/api/v1/products/import-drafts", auth.cookie, auth.csrf, { table });
    expect(result.status).toBe(422);
    expect(JSON.stringify(result.body)).toContain("第 1 行缺少必填信息：商品名、价格");
    expect(JSON.stringify(result.body)).not.toContain("库存");
    expect(loadProductTableSnapshot(f.file, f.merchantId).records[0]?.title).toBe("螺丝刀");
  });
  it.each([{ price: 19.995, stock: 1 }, { price: 1, stock: 9007199254740992 }])("拒绝无法精确表示的商品数据 %j", async (values) => {
    const f = fixture(), auth = await f.login();
    const state = await f.request("GET", "/merchant/api/v1/products/edit-state?sku=A", auth.cookie);
    const table = state.body["table"] as { products: Array<Record<string, unknown>> };
    Object.assign(table.products[0]!, values);
    const result = await f.request("POST", "/merchant/api/v1/products/import-drafts", auth.cookie, auth.csrf, { table });
    expect(result.status).toBe(422);
    expect(loadProductTableSnapshot(f.file, f.merchantId).records[0]?.price).toBe(19.7);
  });
  it("CSV 缺库存列或库存为空时保留未知语义，保留给定数量并拒绝无效库存", async () => {
    const f = fixture(), a = await f.login();
    const endpoint = "/merchant/api/v1/products/import-parse?format=csv";
    const header = "sku,title,currency,unit,price,valid_until";
    const row = "A,螺丝刀,CNY,件,19.7,2099-01-01";
    const missing = await f.request("POST", endpoint, a.cookie, a.csrf, undefined, header + "\n" + row);
    expect(missing.body["ok"]).toBe(true);
    const missingProducts = (missing.body["table"] as { products: Array<Record<string, unknown>> }).products;
    expect(missingProducts[0]).not.toHaveProperty("stock");
    for (const [input, expected] of [["", undefined], ["0", 0], ["7", 7]] as const) {
      const parsed = await f.request("POST", endpoint, a.cookie, a.csrf, undefined, header + ",stock\n" + row + "," + input);
      const products = (parsed.body["table"] as { products: Array<Record<string, unknown>> }).products;
      if (expected === undefined) expect(products[0]).not.toHaveProperty("stock");
      else expect(products[0]).toMatchObject({ stock: expected });
    }
    for (const input of ["-1", "1.5", "缺货"]) {
      const invalid = await f.request("POST", endpoint, a.cookie, a.csrf, undefined, header + ",stock\n" + row + "," + input);
      expect(invalid.body).toMatchObject({ ok: false, errors: [{ row: 2, field: "stock", code: "BAD_NUMBER" }] });
    }
  });
  it("旧快照保存返回冲突；未登录、viewer 和其他商户不能读取编辑信息", async () => {
    const f = fixture(), a = await f.login();
    const endpoint = "/merchant/api/v1/products/edit-state?sku=A";
    expect((await f.request("GET", endpoint)).status).toBe(401);
    expect((await f.request("GET", endpoint, (await f.login("viewer")).cookie)).status).toBe(403);
    expect((await f.request("GET", endpoint, (await f.login("owner", "other")).cookie)).status).toBe(404);
    const state = await f.request("GET", endpoint, a.cookie);
    const current = loadProductTableSnapshot(f.file, f.merchantId).table;
    if (!current) throw new Error("missing fixture table");
    current.products[1]!.stock = 9; commitProductTable(f.file, f.merchantId, current);
    const table = state.body["table"] as { products: Array<Record<string, unknown>> }; table.products[0]!["stock"] = 1;
    const result = await f.request("POST", "/merchant/api/v1/products/import-drafts", a.cookie, a.csrf, { table, base_digest: state.body["base_digest"] });
    expect(result.status).toBe(409); expect(loadProductTableSnapshot(f.file, f.merchantId).records[1]?.stock).toBe(9);
  });
});
