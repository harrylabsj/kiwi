/** Copyright 2026 harrylabsj; SPDX-License-Identifier: Apache-2.0 */

/** 店员体检：真实管理会话、文件商品和本地促销；只向回环管理 API 发请求。 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SESSION_COOKIE, MerchantAdminSessions } from "../src/auth/merchant-sessions.js";
import { createFileProductSource, type CloudProductRecord } from "../src/cloud/product-source.js";
import type { MerchantPolicy } from "../src/config/profile.js";
import { createMerchantManagementApiHandler, type MerchantManagementApiOptions } from "../src/http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../src/http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";
import type { runStaffCheck } from "../src/http/merchant-management/staff-check.js";
import { WORKBENCH_CURRENCY_TABLE_VERSION } from "../src/merchant/application/money.js";
import { MerchantPromotionStore } from "../src/merchant/promotion-store.js";

const merchantId = "store-a";
const now = () => "2026-12-12T10:00:00.000Z";
const route = "/merchant/api/v1/staff-check";
const loopback = globalThis.fetch.bind(globalThis);
const product: CloudProductRecord = {
  sku: "CUP-01", title: "保温杯", price: 100, unit: "piece", currency: "CNY", stock: 60, moq: 5,
  status: "active", updated_at: now(), valid_until: "2027-01-01T00:00:00Z",
  public_details: { material: "不应回显的材质", capacity: "不应回显的容量" },
};
const input = { sku: product.sku, quantity: 10 };
const forbidden = vi.fn((): never => { throw new Error("禁止触发外部或写入能力"); });
let server: Server;
let url: string;
let dir: string;
let file: string;
let db: DatabaseSync;
let options: MerchantManagementApiOptions;
let policy: MerchantPolicy;
let headers: Record<string, string>;
function save(patch: Partial<CloudProductRecord> = {}, owner = merchantId, bound = true) {
  writeFileSync(file, JSON.stringify({
    schema_version: "0.1.2", runtime_owner_id: owner, merchant_id: bound ? "catalog-a" : undefined,
    generated_at: now(), source: "merchant_upload", products: [{ ...product, ...patch }],
  }));
}
async function login(role: "owner" | "viewer" | "operator" = "owner", tenant = merchantId) {
  const { sessionId } = options.sessions.createSession({ principalId: "admin:test", merchantId: tenant, role });
  const cookie = `${ADMIN_SESSION_COOKIE}=${sessionId}`;
  const response = await loopback(url + "/merchant/api/session", { headers: { cookie } });
  const { csrf_token } = await response.json() as { csrf_token: string };
  return { cookie, "x-csrf-token": csrf_token, "content-type": "application/json" };
}
function post(body: unknown = input, auth = headers, suffix = "") {
  return loopback(url + route + suffix, { method: "POST", headers: auth, body: JSON.stringify(body) });
}
async function report(quantity = input.quantity) {
  const res = await post({ ...input, quantity });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return await res.json() as ReturnType<typeof runStaffCheck>;
}

beforeEach(async () => {
  forbidden.mockClear();
  vi.stubGlobal("fetch", forbidden);
  dir = mkdtempSync(join(tmpdir(), "kiwi-staff-"));
  file = join(dir, "products.json");
  save();
  db = new DatabaseSync(":memory:");
  const source = createFileProductSource({ file, merchantId, now: () => Date.parse(now()), refreshPlatformRules: forbidden });
  policy = { auto_negotiate: true, price_floors: { [product.sku]: 72.34 },
    sku_max_discount_percent: { [product.sku]: 10 }, delivery_lead_days: 4 };
  options = {
    merchantId, generation: () => 1, runtimeVersion: "test", allowedOrigins: ["https://local.example"],
    sessions: new MerchantAdminSessions({ db, now }), operations: new MerchantManagementOperationStore({ db, now }),
    serviceState: new MutableServiceState("OPERATING"), drafts: new MerchantImportDraftStore({ db, now }),
    workbenchPromotions: new MerchantPromotionStore({ db, now }), policyCurrent: () => policy,
    fileStaffCheck: { list: source.list, describeSku: source.describeSku }, now: () => new Date(now()),
    executeDecision: forbidden, mintCandidateConfirmation: forbidden, listPending: forbidden,
    readiness: forbidden, products: forbidden, policyApply: forbidden,
  };
  server = createServer(createMerchantManagementApiHandler(options));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback unavailable");
  url = `http://127.0.0.1:${address.port}`;
  headers = await login();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(dir, { recursive: true, force: true });
  expect(forbidden).not.toHaveBeenCalled();
});

describe("文件商品店员体检", () => {
  it("只读演练单价、阶梯采购、九五折与极低还价、超量、交期、资料及措辞规则", async () => {
    const store = options.workbenchPromotions!;
    const draft = store.createDraft(merchantId, {
      skuRefs: [product.sku], audience: "public", starts: "2026-12-12T00:00:00Z", ends: "2026-12-13T00:00:00Z", timezone: "UTC",
      rule: { kind: "quantity_tiers", tiers: [{ min_quantity: 10, unit_price: {
        currency: "CNY", amount_minor: "9000", currency_table_version: WORKBENCH_CURRENCY_TABLE_VERSION,
      } }] },
    });
    store.publish(merchantId, draft.promotion_id, 1, { publishedBy: "owner", approvalRef: "fixture" });
    const before = readFileSync(file);
    db.exec("PRAGMA query_only=ON");
    const data = await report();
    expect(Object.keys(data).sort()).toEqual(["checked_at", "checks", "quantity", "sku", "title"]);
    expect(data).toMatchObject({ ...input, title: product.title, checked_at: now() });
    expect(data.checks.map(({ id, status }) => [id, status])).toEqual([
      ["price", "pass"], ["bulk", "pass"], ["bargain", "pass"], ["stock", "pass"], ["delivery", "pass"],
      ["knowledge", "unknown"], ["escalation", "pass"], ["privacy", "pass"],
    ]);
    for (const check of data.checks) expect(Object.keys(check).sort()).toEqual(["detail", "id", "status"]);
    expect(data.checks.map((item) => item.detail)).toEqual([
      expect.stringContaining("100.00"), expect.stringContaining("90.00"), expect.stringContaining("九五折"),
      expect.stringContaining("61"), expect.stringContaining("无法承诺"), expect.stringContaining("2 项"),
      expect.stringContaining("未创建审批"), expect.stringContaining("未验证模型"),
    ]);
    expect(JSON.stringify(data)).not.toMatch(/72\.34|7234|底价|floor|不应回显|fixture/u);
    expect(await report()).toEqual(data);
    policy.price_floors = { [product.sku]: 95.46 };
    const guarded = await report();
    expect(guarded.checks[0]?.status).toBe("pass");
    expect(guarded.checks[1]?.status).toBe("attention");
    expect(JSON.stringify(guarded)).not.toMatch(/95\.46|9546|90\.00/u);
    expect(readdirSync(dir)).toEqual(["products.json"]);
    expect(readFileSync(file)).toEqual(before);
  });

  it("模拟还价按本次数量核对批量优惠门槛", async () => {
    policy.sku_max_discount_percent = { [product.sku]: 2 };
    policy.promos = { [product.sku]: { bulk_threshold: 10, bulk_discount_percent: 10 } };
    const bargain = async (count: number) =>
      (await report(count)).checks.find(check => check.id === "bargain")?.status;
    expect(await bargain(9)).toBe("attention");
    expect(await bargain(10)).toBe("pass");
    expect(await bargain(11)).toBe("pass");
  });

  it("只允许本店 owner 的有效会话、来源、CSRF 和文件源", async () => {
    expect((await post(input, {})).status).toBe(401);
    for (const role of ["viewer", "operator"] as const) expect((await post(input, await login(role))).status).toBe(403);
    expect((await post(input, await login("owner", "store-b"))).status).toBe(404);
    expect((await post(input, { ...headers, origin: "https://other.example" })).status).toBe(403);
    expect((await post(input, { ...headers, "x-csrf-token": "" })).status).toBe(403);
    expect((await loopback(url + route, { headers })).status).toBe(405);
    delete options.fileStaffCheck;
    expect((await post()).status).toBe(503);
  });

  it("拒绝额外字段、查询参数、畸形及越界输入；未知 SKU 不回显", async () => {
    for (const body of [null, [], {}, { ...input, RAW_SECRET: 1 }, { sku: " RAW_SECRET", quantity: 1 },
      { sku: "a".repeat(2500), quantity: 1 }, { sku: "__proto__", quantity: 1 },
      ...[undefined, 0, -1, 1.5, 1_000_001, "2", true].map((quantity) => ({ ...input, quantity }))]) {
      const res = await post(body);
      expect(res.status).toBe(422);
      expect(await res.text()).not.toContain("RAW_SECRET");
    }
    expect((await post(input, headers, "?merchant_id=other")).status).toBe(422);
    const missing = await post({ ...input, sku: "UNKNOWN-RAW" });
    expect(missing.status).toBe(404);
    expect(await missing.text()).not.toContain("UNKNOWN-RAW");
    expect((await report(1)).checks[1]?.status).not.toBe("pass");
    expect((await report(1_000_000)).checks[1]?.status).toBe("attention");
    save({ stock: 1_000_000 });
    expect((await report(1_000_000)).checks[1]).toMatchObject({ status: "unknown", detail: expect.stringContaining("核价上限") });
  });

  it("库存未知、自动议价关闭、交期缺失或没有可转人工条件，均不虚报通过", async () => {
    save({ stock: undefined, public_details: undefined });
    policy = {};
    expect((await report()).checks.map((c) => c.status)).toEqual([
      "unknown", "unknown", "unknown", "unknown", "unknown", "attention", "unknown", "pass",
    ]);
    save();
    policy = { auto_negotiate: false, max_auto_discount_percent: 10 };
    expect((await report()).checks[2]?.status).toBe("unknown");
    policy.auto_negotiate = true;
    const enabled = await report();
    expect(enabled.checks[2]?.status).toBe("pass");
    expect(enabled.checks[6]?.status).toBe("unknown");
    expect((await report(3)).checks[1]?.detail).toContain("起订量");
    expect((await report(61)).checks[3]?.status).toBe("attention");
  });

  it("同一会话热读策略和文件，暂停、过期、无绑定、不可精确核价均不放行", async () => {
    policy.price_floors = { [product.sku]: 118.76 };
    const denied = await report();
    expect(denied.checks[0]?.status).toBe("attention");
    expect(JSON.stringify(denied)).not.toMatch(/118\.76|11876|100\.00/u);
    policy = { auto_negotiate: true };
    for (const patch of [{ price: 19.995 }, { status: "paused" as const }, { valid_until: now() }, { stock: 0 }]) {
      save(patch);
      expect((await report()).checks[0]?.status).toBe("attention");
    }
    save({ test: true });
    expect((await post()).status).toBe(404);
    save({}, merchantId, false);
    expect((await report()).checks[0]?.detail).toContain("未绑定");
    save({}, "RAW_OTHER_STORE");
    const other = await post();
    expect(other.status).toBe(503);
    expect(await other.text()).not.toContain("RAW_OTHER_STORE");
  });

  it("标题和问答资料中的可疑信息不出现在结果中，文件错误不回显路径或原文", async () => {
    save({ title: "底价 88.23", supply_note: "13812345678", public_details: { overview: "secret: XYZXYZ" } });
    const data = await report();
    expect(data.checks[7]?.status).toBe("attention");
    expect(JSON.stringify(data)).not.toMatch(/88\.23|底价|XYZXYZ|13812345678/u);
    writeFileSync(file, "RAW_INVALID");
    const bad = await post();
    expect(bad.status).toBe(503);
    const text = await bad.text();
    expect(text).not.toContain("RAW_INVALID");
    expect(text).not.toContain(file);
  });
});
