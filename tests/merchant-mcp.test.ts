/**
 * Merchant Workbench MCP Server tests（WorkBuddy Buddy 应用开发计划 阶段二）：
 * 用官方 SDK 客户端（StreamableHTTPClientTransport）对真实启动的 server
 * （ephemeral 端口）测 initialize / tools/list / tools/call：
 * 工具的 schema 稳定、正常路径与错误路径（isError）、limit clamp、
 * draft 只产审批候选不执行、超长响应截断。
 *
 * Deterministic: in-memory SQLite, FakeMerchantClient, 注入时钟。
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LedgerStore } from "../src/negotiation/ledger/index.js";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { WriteApprovalCandidateStore } from "../src/agent/merchant/action-candidate.js";
import {
  FakeMerchantClient,
  fakeMerchantProduct,
} from "../src/agent/merchant/fake-merchant-client.js";
import type { MerchantIntelligenceBackend } from "../src/agent/merchant/intelligence/backend.js";
import type { MerchantBusinessSnapshot } from "../src/agent/merchant/intelligence/types.js";
import {
  MerchantWorkbenchService,
  type MerchantWorkbenchServiceDeps,
} from "../src/merchant/workbench-service.js";
import {
  startMerchantMcpServer,
  type MerchantMcpServerHandle,
  type MerchantMcpServerOptions,
} from "../src/mcp/merchant-server.js";
import { createReadAuditLog } from "../src/mcp/read-audit.js";
import { StaticBearerTokenVerifier } from "../src/mcp/merchant-auth.js";
import { createNegotiationObserver } from "../src/merchant/negotiation-observer.js";
import { testProfile } from "./helpers.js";

const T0 = "2026-08-05T12:00:00+08:00";
const PRINCIPAL = "merchant-agent:merchant-001";

const EXPECTED_TOOL_NAMES = [
  "kiwi_merchant_list_products",
  "kiwi_merchant_get_product",
  "kiwi_merchant_get_inventory",
  "kiwi_merchant_list_a2a_negotiations",
  "kiwi_merchant_list_human_reviews",
  "kiwi_merchant_get_analytics",
  // WorkBuddy 直连阶段只读运营查询
  "kiwi_merchant_get_operations_report",
  "kiwi_merchant_get_a2a_negotiation",
  "kiwi_merchant_list_active_consultations",
  "kiwi_merchant_prepare_product_change",
  // V2 阶段三写闭环（prepare_* + 确认通道）
  "kiwi_merchant_prepare_product_create",
  "kiwi_merchant_prepare_inventory_update",
  "kiwi_merchant_prepare_listing_change",
  "kiwi_merchant_prepare_review_resolve",
  "kiwi_merchant_prepare_policy_change",
  // V2 阶段四（CSV 导入/撤回长任务 + operation 查询）
  // BUG-02：execute_approved/reject_candidate 不在 MCP 注册表（模型不可见）
  "kiwi_merchant_prepare_products_import",
  "kiwi_merchant_prepare_products_withdraw",
  "kiwi_merchant_get_operation",
];

interface McpHarness {
  handle: MerchantMcpServerHandle;
  url: string;
  merchantClient: FakeMerchantClient;
  approvals: WriteApprovalCandidateStore;
  cleanup: () => void;
}

async function setupMcpServer(
  options: {
    a2aLedgerDir?: string;
    intelligence?: MerchantIntelligenceBackend;
    maxChars?: number;
    readAudit?: MerchantMcpServerOptions["readAudit"];
    auth?: MerchantMcpServerOptions["auth"];
    fileProducts?: MerchantMcpServerOptions["fileProducts"];
    negotiationObserver?: MerchantWorkbenchServiceDeps["negotiationObserver"];
  } = {},
): Promise<McpHarness> {
  const db = new DatabaseSync(":memory:");
  migrateMemorySchema(db);
  db.prepare(
    `INSERT INTO principals (principal_id, owner_id, role, locale, timezone, memory_schema_version, created_at, updated_at)
     VALUES (?, 'merchant-001', 'merchant', 'zh-CN', 'Asia/Shanghai', 3, ?, ?)`,
  ).run(PRINCIPAL, T0, T0);
  const approvals = new WriteApprovalCandidateStore({ db, principalId: PRINCIPAL, now: () => T0 });
  const merchantClient = new FakeMerchantClient({ products: [fakeMerchantProduct()] });
  const service = new MerchantWorkbenchService({
    profile: testProfile(),
    merchantClient,
    approvals,
    mode: () => "supervised",
    now: () => T0,
    ...(options.a2aLedgerDir !== undefined ? { a2aLedgerDir: options.a2aLedgerDir } : {}),
    ...(options.negotiationObserver !== undefined
      ? { negotiationObserver: options.negotiationObserver }
      : {}),
    ...(options.intelligence !== undefined ? { intelligence: options.intelligence } : {}),
  });
  const handle = await startMerchantMcpServer({
    service,
    host: "127.0.0.1",
    port: 0,
    ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
    ...(options.readAudit !== undefined ? { readAudit: options.readAudit } : {}),
    ...(options.auth !== undefined ? { auth: options.auth } : {}),
    fileProducts: options.fileProducts,
  });
  return {
    handle,
    url: handle.url,
    merchantClient,
    approvals,
    cleanup: () => db.close(),
  };
}

async function connectClient(url: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: "mcp-test-client", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
  });
  await client.connect(transport);
  return client;
}

const handles: MerchantMcpServerHandle[] = [];
afterEach(async () => {
  while (handles.length > 0) {
    const h = handles.pop();
    if (h !== undefined) await h.close();
  }
});

/** 写一条进行中磋商到临时 ledger，供 kiwi_merchant_list_a2a_negotiations 测试。 */
function writeLedgerFixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "merchant-mcp-ledger-"));
  const ledger = new LedgerStore({ dir, now: () => T0 });
  const identity = {
    sender_identity: "mkt_veyquo",
    counterparty_identity: "buyer:*",
    actor: "merchant",
  } as const;
  const capability = {
    capability: "com.harrylabsj.kiwi.shopping.negotiation",
    protocol_version: "1.0",
  } as const;
  ledger.append({
    event_kind: "message_sent",
    negotiation_id: "neg_mcp_001",
    identity,
    capability,
    wire_payload: {
      action: "conditional_offer",
      payload: {
        type: "conditional_offer",
        base_terms: {
          items: [
            {
              sku: "sku-001",
              quantity: { value: 2, unit: "piece" },
              unit_price: { currency: "CNY", amount_minor: 18800 },
            },
          ],
        },
      },
    },
    outcome: { kind: "ok" },
    occurred_at: T0,
  });
  return dir;
}

describe("merchant MCP server", () => {
  it("云端商品读取与接待同源，隔离店铺，保留未知库存并拒绝串用旧写工具", async () => {
    let actor = PRINCIPAL;
    let tenant = "merchant-001";
    const list = vi.fn(async () => ["A", "B"].map((sku, i) => ({
      sku, title: "测试商品" + sku, price: 19.9, currency: "CNY", unit: "把",
      status: "active" as const, stock: i ? 0 : undefined, updated_at: T0,
      valid_until: "2030-01-01T00:00:00Z", supply_note: "hidden",
    })));
    const h = await setupMcpServer({
      fileProducts: { merchantId: tenant, ownerPrincipalId: actor, list },
      auth: { name: "test", verify: () => ({ ok: true, authorization: {
        principal_id: actor, merchant_id: tenant, scopes: ["merchant:read","merchant:write"],
      } }) },
    });
    handles.push(h.handle);
    const client = await connectClient(h.url);
    const call = (name: string, args: Record<string,unknown> = {}) =>
      client.callTool({name: "kiwi_merchant_" + name, arguments: args});
    try {
      const first = await call("list_products", {limit:1});
      expect(first.structuredContent).toMatchObject({source:"file-product-table",total:2,
        next_cursor:"1",items:[{sku:"A",stock:null,price:19.9,currency:"CNY",unit:"把"}]});
      expect(JSON.stringify(first)).not.toContain("hidden");
      expect((await call("list_products",{cursor:"1"})).structuredContent).toMatchObject({next_cursor:null,items:[{sku:"B",stock:0}]});
      expect((await call("get_inventory",{sku:"A"})).structuredContent).toMatchObject({snapshot:{stock:null}});
      expect((await call("get_product",{sku:"B"})).structuredContent).toMatchObject({product:{stock:0}});
      expect((await call("get_product",{sku:"A",merchant_id:"other"})).isError).toBe(true);
      expect((await client.listTools()).tools.map(t=>t.name)).not.toContain("kiwi_merchant_prepare_products_import");
      expect((await call("prepare_products_import",{csv:"unused"})).isError).toBe(true);
      list.mockRejectedValueOnce(new Error("PRIVATE-FILE-PATH"));
      const failed = await call("list_products");
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed)).not.toContain("PRIVATE-FILE-PATH");
      const count = list.mock.calls.length;
      actor = "other-actor";
      expect((await call("list_products")).isError).toBe(true);
      actor = PRINCIPAL;
      tenant = "other-shop";
      expect((await call("list_products")).isError).toBe(true);
      expect(list).toHaveBeenCalledTimes(count);
    } finally {
      await client.close();
      h.cleanup();
    }
  });

  it("initialize + tools/list：18 个工具（10 只读 + 8 写；execute/reject 不在注册表），schema 稳定", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const client = await connectClient(h.url);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED_TOOL_NAMES].sort());
    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    }
    const getProduct = tools.find((t) => t.name === "kiwi_merchant_get_product");
    expect(getProduct?.inputSchema).toMatchObject({ required: ["sku"] });
    const listA2a = tools.find((t) => t.name === "kiwi_merchant_list_a2a_negotiations");
    expect(listA2a?.inputSchema).toMatchObject({
      properties: { limit: { type: "integer", minimum: 1, maximum: 100 } },
    });
    await client.close();
    h.cleanup();
  });

  it("kiwi_merchant_list_products / get_product / get_inventory 正常路径返回 structuredContent", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const client = await connectClient(h.url);

    const list = await client.callTool({ name: "kiwi_merchant_list_products", arguments: {} });
    expect(list.isError).toBeUndefined();
    expect(list.structuredContent).toMatchObject({ count: 1, source: "merchant_client" });
    const items = (list.structuredContent as { items: Array<Record<string, unknown>> }).items;
    expect(items[0]).toMatchObject({ sku: "sku-001", title: "手写陶瓷杯", price: 99 });
    expect(JSON.stringify(items)).not.toContain("floor_price");

    const get = await client.callTool({
      name: "kiwi_merchant_get_product",
      arguments: { sku: "sku-001" },
    });
    expect(get.isError).toBeUndefined();
    expect((get.structuredContent as { product: Record<string, unknown> }).product).toMatchObject({
      sku: "sku-001",
      merchant_id: "merchant-001",
    });

    const inv = await client.callTool({
      name: "kiwi_merchant_get_inventory",
      arguments: { sku: "sku-001" },
    });
    expect(inv.isError).toBeUndefined();
    expect((inv.structuredContent as { snapshot: Record<string, unknown> }).snapshot).toMatchObject(
      {
        sku: "sku-001",
        stock: 12,
      },
    );
    await client.close();
    h.cleanup();
  });

  it("错误路径：not_found / validation 映射为 isError 带中文标签", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const client = await connectClient(h.url);

    const notFound = await client.callTool({
      name: "kiwi_merchant_get_product",
      arguments: { sku: "no-such" },
    });
    expect(notFound.isError).toBe(true);
    expect((notFound.content as Array<{ text: string }>)[0]?.text).toContain(
      "商家操作失败（未找到）",
    );

    const validation = await client.callTool({
      name: "kiwi_merchant_get_product",
      arguments: { sku: "sku-001", merchant_id: "merchant-999" },
    });
    expect(validation.isError).toBe(true);
    expect((validation.content as Array<{ text: string }>)[0]?.text).toContain(
      "商家操作失败（参数或服务校验失败）",
    );
    await client.close();
    h.cleanup();
  });

  it("kiwi_merchant_list_a2a_negotiations：结构化返回 + limit clamp；未配置 ledger 时 fail-closed", async () => {
    const dir = writeLedgerFixture();
    try {
      const h = await setupMcpServer({
        a2aLedgerDir: dir,
        negotiationObserver: createNegotiationObserver({ ledgerDir: dir }),
      });
      handles.push(h.handle);
      const client = await connectClient(h.url);
      const res = await client.callTool({ name: "kiwi_merchant_list_a2a_negotiations", arguments: {} });
      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toMatchObject({ total: 1, count: 1 });
      const items = (res.structuredContent as { items: Array<Record<string, unknown>> }).items;
      expect(items[0]).toMatchObject({
        negotiation_id: "neg_mcp_001",
        last_action: "conditional_offer",
        sku: "sku-001",
        quantity: 2,
        agreement: false,
      });
      // 公共列表不投影金额（A40-1）。
      expect(items[0]).not.toHaveProperty("price_minor");
      // limit clamp：0 / 999 都被夹住，不报错
      const clamped = await client.callTool({
        name: "kiwi_merchant_list_a2a_negotiations",
        arguments: { limit: 0 },
      });
      expect(clamped.isError).toBeUndefined();
      await client.close();
      h.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const noLedger = await setupMcpServer();
    handles.push(noLedger.handle);
    const client2 = await connectClient(noLedger.url);
    const res2 = await client2.callTool({ name: "kiwi_merchant_list_a2a_negotiations", arguments: {} });
    expect(res2.isError).toBe(true);
    expect((res2.content as Array<{ text: string }>)[0]?.text).toContain("暂时性错误");
    await client2.close();
    noLedger.cleanup();
  });

  it("kiwi_merchant_list_human_reviews 空队列返回 count 0", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const client = await connectClient(h.url);
    const res = await client.callTool({ name: "kiwi_merchant_list_human_reviews", arguments: {} });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ count: 0, items: [] });
    await client.close();
    h.cleanup();
  });

  it("kiwi_merchant_get_analytics：有 intelligence 正常返回；未配置时 fail-closed", async () => {
    const snapshot = {
      merchant_id: "merchant-001",
      period: "7d",
      generated_at: T0,
      metrics: [],
      alerts: { active_negotiations: 0, human_reviews: 0, pending_actions: 0, low_stock: null },
      limitations: [],
    } as MerchantBusinessSnapshot;
    const intelligence = {
      getBusinessSnapshot: vi.fn(async () => snapshot),
    } as unknown as MerchantIntelligenceBackend;

    const h = await setupMcpServer({ intelligence });
    handles.push(h.handle);
    const client = await connectClient(h.url);
    const res = await client.callTool({
      name: "kiwi_merchant_get_analytics",
      arguments: { period: "7d" },
    });
    expect(res.isError).toBeUndefined();
    expect((res.structuredContent as { snapshot: Record<string, unknown> }).snapshot).toMatchObject(
      {
        merchant_id: "merchant-001",
        period: "7d",
      },
    );
    const badPeriod = await client.callTool({
      name: "kiwi_merchant_get_analytics",
      arguments: { period: "0d" },
    });
    expect(badPeriod.isError).toBe(true);
    await client.close();
    h.cleanup();

    const noInt = await setupMcpServer();
    handles.push(noInt.handle);
    const client2 = await connectClient(noInt.url);
    const res2 = await client2.callTool({ name: "kiwi_merchant_get_analytics", arguments: {} });
    expect(res2.isError).toBe(true);
    expect((res2.content as Array<{ text: string }>)[0]?.text).toContain("暂时性错误");
    await client2.close();
    noInt.cleanup();
  });

  it("kiwi_merchant_prepare_product_change：只产审批候选元数据，绝不执行 updateProduct", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const spy = vi.spyOn(h.merchantClient, "updateProduct");
    const client = await connectClient(h.url);
    const res = await client.callTool({
      name: "kiwi_merchant_prepare_product_change",
      arguments: { sku: "sku-001", changes: { price: 88 }, reason: "促销调价" },
    });
    expect(res.isError).toBeUndefined();
    const payload = res.structuredContent as Record<string, unknown>;
    expect(payload).toMatchObject({
      kind: "pending_approval",
      tool: "draft_product_change",
      status: "pending_approval",
      risk: "write_catalog",
    });
    expect(typeof payload.candidate_id).toBe("string");
    expect(payload.product).toMatchObject({ sku: "sku-001", price: 99 });
    expect(spy).not.toHaveBeenCalled();
    // 候选确实落库
    expect(h.approvals.get(String(payload.candidate_id))?.status).toBe("pending_approval");
    await client.close();
    h.cleanup();
  });

  it("超长响应截断并注明（structuredContent.truncated）", async () => {
    const h = await setupMcpServer({ maxChars: 50 });
    handles.push(h.handle);
    const client = await connectClient(h.url);
    const res = await client.callTool({ name: "kiwi_merchant_list_products", arguments: {} });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({ truncated: true });
    const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(text).toContain("响应过大已截断");
    await client.close();
    h.cleanup();
  });

  it("未知工具名返回 isError", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const client = await connectClient(h.url);
    const res = await client.callTool({ name: "merchant_no_such_tool", arguments: {} });
    expect(res.isError).toBe(true);
    await client.close();
    h.cleanup();
  });

  it("静态 token 模式：MCP 工具可用，但 owner 金额仍脱敏", async () => {
    const ledgerDir = writeLedgerFixture();
    try {
      const h = await setupMcpServer({
        a2aLedgerDir: ledgerDir,
        negotiationObserver: createNegotiationObserver({ ledgerDir }),
        auth: new StaticBearerTokenVerifier("static-test-token"),
      });
      handles.push(h.handle);
      const client = await connectClient(h.url, {
        authorization: "Bearer static-test-token",
      });
      const res = await client.callTool({
        name: "kiwi_merchant_get_a2a_negotiation",
        arguments: { negotiation_id: "neg_mcp_001" },
      });
      expect(res.isError).toBeUndefined();
      // 静态 token 没有 OAuth scope，不能获得 owner 投影。
      expect(JSON.stringify(res.structuredContent)).not.toContain("18800");
      await client.close();
      h.cleanup();
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });

  it("私有只读工具写读审计：操作者/实例/工具/结果，不记正文", async () => {
    const auditDir = mkdtempSync(path.join(tmpdir(), "merchant-read-audit-"));
    const ledgerDir = writeLedgerFixture();
    try {
      const h = await setupMcpServer({
        a2aLedgerDir: ledgerDir,
        readAudit: {
          log: createReadAuditLog({ dir: auditDir, now: () => T0 }),
          merchantId: "merchant-001",
          now: () => T0,
        },
      });
      handles.push(h.handle);
      const client = await connectClient(h.url);
      await client.callTool({ name: "kiwi_merchant_list_a2a_negotiations", arguments: {} });
      await client.close();
      h.cleanup();

      const file = path.join(auditDir, "read-access.jsonl");
      const lines = readFileSync(file, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      const event = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(event).toMatchObject({
        at: T0,
        principal_id: "static-token",
        merchant_id: "merchant-001",
        tool: "kiwi_merchant_list_a2a_negotiations",
        outcome: "ok",
      });
      // 审计不记正文/金额/SKU。
      expect(lines[0]).not.toContain("sku-001");
      expect(lines[0]).not.toContain("18800");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(auditDir, { recursive: true, force: true });
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });

  it("审计写入失败时拒绝返回私有数据（fail-closed）", async () => {
    const ledgerDir = writeLedgerFixture();
    try {
      const h = await setupMcpServer({
        a2aLedgerDir: ledgerDir,
        readAudit: {
          log: {
            record() {
              throw new Error("audit disk full");
            },
          },
          merchantId: "merchant-001",
        },
      });
      handles.push(h.handle);
      const client = await connectClient(h.url);
      const res = await client.callTool({
        name: "kiwi_merchant_list_a2a_negotiations",
        arguments: {},
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: "AUDIT_UNAVAILABLE" },
      });
      const text = (res.content as Array<{ text: string }>)[0]?.text ?? "";
      expect(text).toContain("审计不可用");
      expect(text).not.toContain("sku-001");
      await client.close();
      h.cleanup();
    } finally {
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });
  it("商家 MCP/管理面响应带 no-referrer / no-store 安全头", async () => {
    const h = await setupMcpServer();
    handles.push(h.handle);
    const res = await fetch(`${h.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    h.cleanup();
  });

});
