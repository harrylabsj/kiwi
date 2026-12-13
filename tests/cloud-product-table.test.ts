/**
 * 文件式商品源（设计 §10.1「商家上传商品表」路径）+ 与云端入口的集成。
 *
 * 覆盖：
 *   - 严格解析（结构/类型/状态/价格），任何问题即拒绝整表；
 *   - 租户边界（表 merchant_id 必须等于运行实例的商家）；
 *   - 过期 / 暂停 / 查无此 SKU → 不可报价（fail-closed），不产生任何价格；
 *   - mtime 热加载：商家改表即生效；
 *   - 集成：`cloud.config.json` + 商品表 → 单端口实例里真实 RFQ 得到确定性报价。
 *
 * 本文件是本地验证；平台侧仍需在真实制品上复验。
 */
import { createServer, type Server } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { A2AV1Task } from "../src/a2a/v1/types.js";
import { writeAdminCredentials } from "../src/auth/merchant-sessions.js";
import { bootstrapCloudRuntime } from "../src/cloud/bootstrap.js";
import {
  bindProductTableToCatalog,
  commitProductTable,
  createFileProductSource,
  ensureInitialEmptyProductTable,
  loadProductTableSnapshot,
  parseProductTable,
  ProductTableError,
} from "../src/cloud/product-source.js";
import { finalizeEnvelope } from "../src/negotiation/domain/envelope.js";
import { CAPABILITY } from "./negotiation-helpers.js";

const dirs: string[] = [];
const servers: Server[] = [];
const instances: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.close().catch(() => undefined);
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections();
        }),
    ),
  );
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const root = path.join(homedir(), ".kiwi-cloud-test");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, `${prefix}${process.pid}-`));
  dirs.push(dir);
  return dir;
}

function productTradeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kiwi-product-trade-"));
  dirs.push(dir);
  return dir;
}

const SKU = "table-sku-1";
const MERCHANT = "merchant-001";
const LEGACY_TITLE = "商品".repeat(60) + "甲";

function productTable(overrides: Partial<Record<string, unknown>> = {}): string {
  const now = Date.now();
  return JSON.stringify({
    schema_version: "0.1.2",
    merchant_id: MERCHANT,
    source: "test_fixture",
    generated_at: new Date(now).toISOString(),
    products: [
      {
        sku: SKU,
        title: "商品表测试商品",
        currency: "CNY",
        unit: "piece",
        price: 128.5,
        moq: 2,
        supply_note: "现货",
        updated_at: new Date(now - 60_000).toISOString(),
        valid_until: new Date(now + 3_600_000).toISOString(),
        status: "active",
        stock: 20,
        test: true,
        ...overrides,
      },
    ],
  });
}

describe("商品表解析与查询（fail-closed）", () => {
  it("120 字可新增，超长标题仅允许对应旧 SKU 保留，失败写入保持原文件", () => {
    const file = path.join(productTradeTempDir(), "products.json");
    const legacy = JSON.parse(productTable({ title: LEGACY_TITLE }));
    expect(() => commitProductTable(file, MERCHANT, legacy)).toThrow(/120/);
    expect(existsSync(file)).toBe(false);
    expect(() => parseProductTable(legacy, "test")).toThrow(/120/);
    writeFileSync(file, JSON.stringify(legacy));
    const stored = loadProductTableSnapshot(file, MERCHANT);
    expect(stored.records[0]?.title).toBe(LEGACY_TITLE);
    expect(() => loadProductTableSnapshot(file, "another-merchant")).toThrow(
      expect.objectContaining({ code: "PRODUCT_TABLE_TENANT_MISMATCH" }),
    );

    const before = readFileSync(file, "utf8");
    for (const fields of [
      { title: LEGACY_TITLE + "新" },
      { sku: "another-sku" },
      { title: "   " },
      { title: LEGACY_TITLE + "\n" },
    ]) {
      const invalid = { ...legacy, products: [{ ...legacy.products[0], ...fields }] };
      expect(() => commitProductTable(file, MERCHANT, invalid)).toThrow(ProductTableError);
      expect(readFileSync(file, "utf8")).toBe(before);
    }

    const table = parseProductTable(JSON.parse(productTable({ title: "商品".repeat(60) })), "test");
    const newProduct = { ...table.products[0]!, sku: "new-sku" };
    commitProductTable(file, MERCHANT, { ...table, products: [newProduct] });
    expect(loadProductTableSnapshot(file, MERCHANT).records).toEqual([newProduct]);
  });

  it.each([" ", "\n", LEGACY_TITLE + "\u2028", 123])("拒绝读取非法存量标题 %j", (title) => {
    const file = path.join(productTradeTempDir(), "products.json");
    writeFileSync(file, productTable({ title }));
    expect(() => loadProductTableSnapshot(file, MERCHANT)).toThrow(ProductTableError);
    expect(createFileProductSource({ file, merchantId: MERCHANT }).describeSku(SKU))
      .toMatchObject({ available: false, code: "PRODUCT_TABLE_INVALID" });
  });

  it("保存每行平台和完整文本ID，文件源透传既有 handoff destination", async () => {
    const table = parseProductTable(
      JSON.parse(
        productTable({ trade_platform: "天猫", platform_product_id: "90071992547409931234567890" }),
      ),
      "test",
    );
    expect(table.products[0]).toMatchObject({
      trade_platform: "tmall",
      platform_product_id: "90071992547409931234567890",
    });
    const file = path.join(productTradeTempDir(), "products.json");
    commitProductTable(file, MERCHANT, table);
    const source = createFileProductSource({ file, merchantId: MERCHANT });
    expect(await source.source.getProduct(SKU)).toMatchObject({
      handoff_destination: "https://detail.tmall.com/item.htm?id=90071992547409931234567890",
    });
  });

  it("任一行非法交易入口拒绝整表，已提交表保持不变", () => {
    const valid = JSON.parse(productTable());
    const file = path.join(productTradeTempDir(), "products.json");
    commitProductTable(file, MERCHANT, valid);
    const before = readFileSync(file, "utf8");
    const invalid = {
      ...valid,
      products: [
        ...valid.products,
        { ...valid.products[0], sku: "other", trade_platform: "jd", platform_product_id: "1e20" },
      ],
    };
    expect(() => commitProductTable(file, MERCHANT, invalid)).toThrow(ProductTableError);
    expect(readFileSync(file, "utf8")).toBe(before);
    for (const fields of [
      { trade_platform: "jd" },
      { platform_product_id: "123" },
      { trade_platform: "jd", platform_product_id: 123 },
    ]) {
      expect(() => parseProductTable(JSON.parse(productTable(fields)), "test")).toThrow(
        ProductTableError,
      );
    }
  });
  it("合法商品表可解析，且保留测试商品标记", () => {
    const table = parseProductTable(JSON.parse(productTable()), "inline");
    expect(table.merchant_id).toBe(MERCHANT);
    expect(table.source).toBe("test_fixture");
    expect(table.products[0]?.test).toBe(true);
    expect(table.products[0]?.price).toBe(128.5);
  });

  it("结构问题一律拒绝整表（不部分解析）", () => {
    for (const bad of [
      { products: [] },
      { products: [{ sku: SKU }] },
      {
        schema_version: "0.1.2",
        merchant_id: MERCHANT,
        generated_at: new Date().toISOString(),
        products: [{ ...JSON.parse(productTable()).products[0], status: "unknown" }],
      },
      {
        schema_version: "0.1.2",
        merchant_id: MERCHANT,
        generated_at: new Date().toISOString(),
        products: [{ ...JSON.parse(productTable()).products[0], price: -1 }],
      },
      {
        schema_version: "0.1.2",
        merchant_id: MERCHANT,
        generated_at: new Date().toISOString(),
        products: [{ ...JSON.parse(productTable()).products[0], valid_until: "not-a-date" }],
      },
    ]) {
      expect(() => parseProductTable(bad, "inline")).toThrow(ProductTableError);
    }
  });

  it("租户不一致拒绝加载；过期/暂停/查无 SKU 都不可报价", () => {
    const dir = tempDir("kiwi-table-");
    const file = path.join(dir, "products.json");
    writeFileSync(file, productTable());

    const handle = createFileProductSource({ file, merchantId: MERCHANT });
    expect(handle.describeSku(SKU)).toEqual({ available: true });

    const otherTenant = createFileProductSource({ file, merchantId: "merchant-999" });
    expect(otherTenant.describeSku(SKU).code).toBe("PRODUCT_TABLE_TENANT_MISMATCH");

    // 过期
    writeFileSync(
      file,
      productTable({ valid_until: new Date(Date.now() - 1000).toISOString() }),
    );
    utimesSync(file, new Date(), new Date());
    expect(createFileProductSource({ file, merchantId: MERCHANT }).describeSku(SKU).code).toBe(
      "PRODUCT_EXPIRED",
    );

    // 暂停
    writeFileSync(file, productTable({ status: "paused" }));
    utimesSync(file, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
    expect(createFileProductSource({ file, merchantId: MERCHANT }).describeSku(SKU).code).toBe(
      "PRODUCT_PAUSED",
    );

    // 查无此 SKU
    expect(handle.describeSku("no-such-sku").code).toBe("PRODUCT_NOT_IN_TABLE");
  });

  it("Catalog merchant_id 只在绑定确认后写入，绑定保留历史商品长标题", () => {
    const dir = tempDir("kiwi-table-catalog-bind-");
    const file = path.join(dir, "products.json");
    writeFileSync(
      file,
      JSON.stringify({
        schema_version: "0.1.2",
        runtime_owner_id: MERCHANT,
        source: "merchant_upload",
        generated_at: new Date().toISOString(),
        products: JSON.parse(productTable({ title: LEGACY_TITLE })).products,
      }),
    );
    const unbound = createFileProductSource({ file, merchantId: MERCHANT });
    expect(unbound.describeSku(SKU).code).toBe("CATALOG_BINDING_REQUIRED");
    bindProductTableToCatalog(file, MERCHANT, "catalog-confirmed-merchant");
    const bound = createFileProductSource({ file, merchantId: MERCHANT });
    expect(bound.describeSku(SKU)).toEqual({ available: true });
    const stored = JSON.parse(readFileSync(file, "utf8"));
    expect(stored.merchant_id).toBe("catalog-confirmed-merchant");
    expect(stored.runtime_owner_id).toBe(MERCHANT);
    expect(stored.products[0].title).toBe(LEGACY_TITLE);
  });

  it("只在首次启动 seed 空表；升级时保留已经导入的商品", () => {
    const dir = tempDir("kiwi-table-initial-seed-");
    const file = path.join(dir, "products.json");
    ensureInitialEmptyProductTable(file, MERCHANT);
    let table = JSON.parse(readFileSync(file, "utf8"));
    expect(table.products).toEqual([]);
    expect(table.merchant_id).toBeUndefined();
    expect(table.runtime_owner_id).toBe(MERCHANT);
    const imported = JSON.parse(productTable());
    imported.runtime_owner_id = MERCHANT;
    commitProductTable(file, MERCHANT, imported);
    ensureInitialEmptyProductTable(file, "new-deployment-owner");
    table = JSON.parse(readFileSync(file, "utf8"));
    expect(table.products).toHaveLength(1);
    expect(table.runtime_owner_id).toBe(MERCHANT);
  });

  it("表不可读 → 明确错误码（不是空结果）", async () => {
    const dir = tempDir("kiwi-table-missing-");
    const handle = createFileProductSource({
      file: path.join(dir, "nope.json"),
      merchantId: MERCHANT,
    });
    expect(handle.describeSku(SKU).code).toBe("PRODUCT_TABLE_UNREADABLE");
    await expect(handle.source.getProduct(SKU)).rejects.toBeInstanceOf(ProductTableError);
  });

  it("过期商品查询抛错（报价路径 fail-closed）", async () => {
    const dir = tempDir("kiwi-table-expired-");
    const file = path.join(dir, "products.json");
    writeFileSync(file, productTable({ valid_until: new Date(Date.now() - 1000).toISOString() }));
    const handle = createFileProductSource({ file, merchantId: MERCHANT });
    await expect(handle.source.getProduct(SKU)).rejects.toMatchObject({ code: "PRODUCT_EXPIRED" });
  });
});

// ---------------------------------------------------------------------------
// 集成：配置文件 + 商品表 → 单端口实例 → 真实 RFQ 确定性报价
// ---------------------------------------------------------------------------

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  const address = s.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

function writePilotFiles(dataDir: string, options: { validUntil?: string } = {}) {
  const profilePath = path.join(dataDir, "merchant.yaml");
  writeFileSync(
    profilePath,
    [
      "runtime_version: 0.6.0",
      "protocol_version: shopping.negotiation/0.1",
      `agent_id: merchant-agent:${MERCHANT}`,
      "role: merchant",
      `owner_id: ${MERCHANT}`,
      "commerce:",
      "  base_url: http://127.0.0.1:1",
      "  token_env: KIWI_TEST_COMMERCE_TOKEN",
      "  backend: local_marketplace",
      "  allow_demo_price_fallback: false",
      "model:",
      "  provider: fake",
      "  model: fake-merchant-model",
      "runtime:",
      "  mode: once",
      "  poll_interval_seconds: 5",
      "  turn_timeout_seconds: 90",
      "  max_model_steps: 4",
      "  max_retries: 2",
      "merchant_policy:",
      "  min_unit_price_private: 100.00",
      "  max_auto_discount_percent: 10",
      "  inventory_source: marketplace",
      "  quote_ttl_seconds: 300",
      "  auto_negotiate: true",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const productsFile = path.join(dataDir, "products.json");
  writeFileSync(
    productsFile,
    productTable(
      options.validUntil !== undefined ? { valid_until: options.validUntil } : {},
    ),
  );
  return { profilePath, productsFile };
}

function writeConfigFile(artifactDir: string, values: Record<string, unknown>): string {
  const file = path.join(artifactDir, "cloud.config.json");
  writeFileSync(file, `${JSON.stringify({ catalog_url: "https://catalog.test", ...values }, null, 2)}\n`);
  return file;
}

async function sendRfq(base: string, messageId: string) {
  const card = (await (await fetch(`${base}/.well-known/agent-card.json`)).json()) as {
    capabilities?: { extensions?: { uri?: string }[] };
  };
  const extensionUri = card.capabilities?.extensions?.[0]?.uri;
  const res = await fetch(`${base}/a2a`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "A2A-Version": "1.0",
      ...(extensionUri !== undefined ? { "A2A-Extensions": extensionUri } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: messageId,
      method: "SendMessage",
      params: {
        message: {
          role: "ROLE_USER",
          parts: [
            {
              data: {
                knp_envelope: finalizeEnvelope({
                  capability: CAPABILITY,
                  protocol_version: "1.0",
                  negotiation_id: "neg_table",
                  exchange_id: "ex_table",
                  message_id: messageId,
                  actor: "buyer",
                  action: "rfq",
                  created_at: new Date().toISOString(),
                  payload: {
                    type: "rfq",
                    items: [{ sku: SKU, quantity: { value: 5, unit: "piece" } }],
                  },
                }),
              },
              mediaType: "application/json",
            },
          ],
          messageId,
        },
      },
    }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("集成：配置文件 + 商品表驱动的云端实例", () => {
  it("空商品部署保持未就绪且明确拒绝报价，不猜 Catalog merchant_id", async () => {
    const artifactDir = tempDir("kiwi-pilot-empty-artifact-");
    const dataDir = tempDir("kiwi-pilot-empty-data-");
    const { profilePath, productsFile } = writePilotFiles(dataDir);
    writeFileSync(productsFile, `${JSON.stringify({
      schema_version: "0.1.2",
      runtime_owner_id: MERCHANT,
      source: "merchant_upload",
      generated_at: new Date().toISOString(),
      products: [],
    })}\n`);
    const port = await freePort();
    writeConfigFile(artifactDir, {
      public_origin: "https://pilot-runtime.example.app.workbuddy.host",
      data_dir: dataDir,
      profile: profilePath,
      products_file: productsFile,
      a2a_auth: { mode: "signature" },
    });
    const instance = await bootstrapCloudRuntime({
      env: { PORT: String(port) }, // 平台只注入 PORT
      artifactRoot: artifactDir,
      log: () => {},
    });
    instances.push(instance);
    const base = `http://127.0.0.1:${port}`;
    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(503);
    const readyBody = (await ready.json()) as { checks: Record<string, { code?: string }> };
    expect(readyBody.checks.products?.code).toBe("PRODUCTS_NOT_CONFIGURED");
    const { body } = await sendRfq(base, "msg_table_empty");
    const serialized = JSON.stringify(body);
    expect(serialized).toContain("暂无可报价商品");
    expect(serialized).toContain("temporarily_unavailable");
    expect(serialized).not.toMatch(/amount_minor/);
    const stored = JSON.parse(readFileSync(productsFile, "utf8"));
    expect(stored.merchant_id).toBeUndefined();
    expect(stored.runtime_owner_id).toBe(MERCHANT);
    expect(existsSync(path.join(dataDir, "merchant-identity.json"))).toBe(true);
  });

  it.each([false, true])("显式测试 SKU 只验证探针，正式就绪另需可报价商品（sample=%s）", async (sample) => {
    const artifactDir = tempDir("kiwi-probe-artifact-");
    const dataDir = tempDir("kiwi-probe-data-");
    const { profilePath, productsFile } = writePilotFiles(dataDir);
    const port = await freePort();
    writeConfigFile(artifactDir, {
      public_origin: "https://pilot-runtime.example.app.workbuddy.host",
      data_dir: dataDir,
      profile: profilePath,
      products_file: productsFile,
      readiness_sku: SKU,
      sample,
      catalog_url: "https://127.0.0.1",
      a2a_auth: { mode: "signature" },
    });
    instances.push(await bootstrapCloudRuntime({
      env: { PORT: String(port) }, artifactRoot: artifactDir, log: () => {},
      catalogFetchImpl: async () => new Response(null, { status: 503 }),
    }));
    const check = async (code?: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(response.status).toBe(code ? 503 : 200);
      expect(await response.json()).toMatchObject({
        ready: !code, checks: { products: code ? { ok: false, code } : { ok: true } },
      });
    };
    await check(sample ? undefined : "PRODUCT_TEST_ONLY");
    const table = JSON.parse(productTable());
    const probe = table.products[0];
    const real = { ...probe, sku: "sale-sku", test: false };
    const replace = (...products: unknown[]) => writeFileSync(productsFile, JSON.stringify({ ...table, products }));
    replace(probe, { ...real, status: "paused" });
    await check(sample ? undefined : "PRODUCT_PAUSED");
    replace(probe, { ...real, valid_until: new Date(Date.now() - 1000).toISOString() });
    await check(sample ? undefined : "PRODUCT_EXPIRED");
    replace(probe, { ...real, sku: "paused-sku", status: "paused" }, real);
    await check();
    replace(real);
    await check("PRODUCT_NOT_IN_TABLE");
  });

  it.each([false, true])("配置全部来自 cloud.config.json：历史长标题=%s 时 ready 且报价取表内价格", async (legacyTitle) => {
    const artifactDir = tempDir("kiwi-pilot-artifact-");
    const dataDir = tempDir("kiwi-pilot-data-");
    const { profilePath, productsFile } = writePilotFiles(dataDir);
    writeFileSync(productsFile, productTable({ test: false, ...(legacyTitle ? { title: LEGACY_TITLE } : {}) }));
    const before = readFileSync(productsFile, "utf8");
    const port = await freePort();
    writeConfigFile(artifactDir, {
      public_origin: "https://pilot-runtime.example.app.workbuddy.host",
      data_dir: dataDir,
      profile: profilePath,
      products_file: productsFile,
      readiness_sku: SKU,
      a2a_auth: { mode: "signature" },
    });

    const instance = await bootstrapCloudRuntime({
      env: { PORT: String(port) }, // 平台只注入 PORT
      artifactRoot: artifactDir,
      log: () => {},
    });
    instances.push(instance);

    const base = `http://127.0.0.1:${port}`;
    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(200);

    const { status, body } = await sendRfq(base, "msg_table_quote");
    expect(status).toBe(200);
    const serialized = JSON.stringify(body);
    // 表内价 128.50 元 → 12850 minor（确定性：等于表内价，未被模型或折扣改写）
    expect(serialized).toContain('"amount_minor":12850');
    expect(serialized).toContain('"currency":"CNY"');
    if (legacyTitle) expect(readFileSync(productsFile, "utf8")).toBe(before);
  });

  it("工作台提交交期后，不重启即可在新 A2A 报价中看到交期", async () => {
    const artifactDir = tempDir("kiwi-pilot-policy-artifact-");
    const dataDir = tempDir("kiwi-pilot-policy-data-");
    const { profilePath, productsFile } = writePilotFiles(dataDir);
    const publicOrigin = "https://pilot-runtime.example.app.workbuddy.host";
    const port = await freePort();
    writeConfigFile(artifactDir, {
      public_origin: publicOrigin,
      data_dir: dataDir,
      profile: profilePath,
      products_file: productsFile,
      a2a_auth: { mode: "signature" },
    });
    const password = "test-workbench-policy-password";
    writeAdminCredentials(dataDir, { principalId: `merchant-agent:${MERCHANT}`, merchantId: MERCHANT, password });
    instances.push(await bootstrapCloudRuntime({
      env: { PORT: String(port) },
      artifactRoot: artifactDir,
      log: () => {},
      catalogFetchImpl: async () => new Response(null, { status: 503 }),
    }));

    const base = `http://127.0.0.1:${port}`;
    const login = await fetch(`${base}/admin/login`, {
      method: "POST",
      redirect: "manual",
      body: new URLSearchParams({ password, next: "/merchant/" }),
    });
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    const session = await fetch(`${base}/merchant/api/session`, { headers: { cookie } });
    expect(session.status).toBe(200);
    const { csrf_token } = (await session.json()) as { csrf_token: string };
    const postPolicy = (suffix: string, body: object) => fetch(`${base}/merchant/api/v1/policy${suffix}`, {
      method: "POST",
      headers: { cookie, origin: publicOrigin, "x-csrf-token": csrf_token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const draft = await postPolicy("/form-drafts", { lead_days: 3 });
    expect(draft.status).toBe(200);
    const { draft_id, digest } = (await draft.json()) as { draft_id: string; digest: string };
    const commit = await postPolicy(`/drafts/${draft_id}/commit`, {
      expected_draft_digest: digest,
      idempotency_key: "commit-workbench-delivery-lead",
    });
    expect(commit.status).toBe(200);
    const current = await fetch(`${base}/merchant/api/v1/policy`, { headers: { cookie } });
    expect(current.status).toBe(200);
    expect(await current.json()).toMatchObject({ lead_days: 3 });

    const requestedAt = Date.now();
    const { status, body } = await sendRfq(base, "msg_table_updated_lead");
    expect(status).toBe(200);
    const task = (body["result"] as { task?: A2AV1Task } | undefined)?.task;
    const data = task?.status.message?.parts.find((part) => "data" in part)?.data;
    const offer = data?.["knp_envelope"] as {
      action: string;
      created_at: string;
      payload: { terms?: { fulfillment_terms?: { delivery_before?: string } } };
    } | undefined;
    expect(offer?.action).toBe("offer");
    const deliveryBefore = offer?.payload.terms?.fulfillment_terms?.delivery_before;
    expect(deliveryBefore).toBeDefined();
    const threeDaysMs = 3 * 86_400_000;
    expect(Date.parse(deliveryBefore ?? "")).toBeGreaterThanOrEqual(requestedAt + threeDaysMs);
    // 交期和随后的报价信封使用同一单调时钟，连续取样时它可能领先墙钟。
    expect(Date.parse(deliveryBefore ?? "")).toBeLessThanOrEqual(Date.parse(offer?.created_at ?? "") + threeDaysMs);
  });

  it("商品过期：readyz 未就绪且 RFQ 明确 decline（无任何价格）", async () => {
    const artifactDir = tempDir("kiwi-pilot-expired-");
    const dataDir = tempDir("kiwi-pilot-expired-data-");
    const { profilePath, productsFile } = writePilotFiles(dataDir, {
      validUntil: new Date(Date.now() - 1000).toISOString(),
    });
    const port = await freePort();
    writeConfigFile(artifactDir, {
      public_origin: "https://pilot-runtime.example.app.workbuddy.host",
      data_dir: dataDir,
      profile: profilePath,
      products_file: productsFile,
      readiness_sku: SKU,
      a2a_auth: { mode: "signature" },
    });

    const instance = await bootstrapCloudRuntime({
      env: { PORT: String(port) },
      artifactRoot: artifactDir,
      log: () => {},
    });
    instances.push(instance);

    const base = `http://127.0.0.1:${port}`;
    const ready = await fetch(`${base}/readyz`);
    expect(ready.status).toBe(503);
    const readyBody = (await ready.json()) as { checks: Record<string, { code?: string }> };
    expect(readyBody.checks.products?.code).toBe("PRODUCT_EXPIRED");

    const { body } = await sendRfq(base, "msg_table_expired");
    const serialized = JSON.stringify(body);
    expect(serialized).toContain("temporarily_unavailable");
    expect(serialized).not.toMatch(/amount_minor/);
  });

  it("配置文件里声明 bearer（需要令牌）→ 拒绝：密钥不进部署包", async () => {
    const artifactDir = tempDir("kiwi-pilot-bearer-");
    const dataDir = tempDir("kiwi-pilot-bearer-data-");
    const { profilePath, productsFile } = writePilotFiles(dataDir);
    const port = await freePort();
    writeConfigFile(artifactDir, {
      public_origin: "https://pilot-runtime.example.app.workbuddy.host",
      data_dir: dataDir,
      profile: profilePath,
      products_file: productsFile,
      a2a_auth: { mode: "bearer" },
    });
    await expect(
      bootstrapCloudRuntime({
        env: { PORT: String(port) },
        artifactRoot: artifactDir,
        log: () => {},
      }),
    ).rejects.toMatchObject({ code: "CONFIG_FILE_AUTH_UNSUPPORTED" });
  });
});

it("报价核对中换表时，状态、价格、库存与来源摘要属于同一份商品表",async()=>{
  const file=path.join(tempDir("kiwi-one-snapshot-"),"products.json");
  writeFileSync(file,productTable({stock:2,price:9.99}));
  const first=loadProductTableSnapshot(file,MERCHANT);
  const replacement=productTable({stock:0,price:18,status:"paused"});
  const source=createFileProductSource({file,merchantId:MERCHANT,now:()=>{
    writeFileSync(file,replacement);
    return Date.now();
  }});
  expect(await source.source.getProduct(SKU)).toMatchObject({
    stock:2,price:9.99,source_evidence:{system:"file-product-table",table_digest:first.digest},
  });
  await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"PRODUCT_PAUSED"});
});

it("同编号多行或库存超出安全整数时拒绝报价",async()=>{
  const file=path.join(tempDir("kiwi-stock-collision-"),"products.json");
  const table=JSON.parse(productTable());
  table.products.push({...table.products[0],stock:0});
  writeFileSync(file,JSON.stringify(table));
  const source=createFileProductSource({file,merchantId:MERCHANT});
  expect(source.describeSku(SKU)).toMatchObject({available:false,code:"PRODUCT_SKU_AMBIGUOUS"});
  await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"PRODUCT_SKU_AMBIGUOUS"});
  writeFileSync(file,productTable({stock:Number.MAX_SAFE_INTEGER+1}));
  await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"PRODUCT_TABLE_INVALID"});
});

it("相同表内容的目录绑定变化也要重新核实，测试表和测试商品不能参与会话店报价", async () => {
  const file = path.join(tempDir("kiwi-stock-binding-"), "products.json");
  const table = { ...JSON.parse(productTable({ test:false })), source:"merchant_upload", runtime_owner_id:"local" };
  writeFileSync(file, JSON.stringify(table));
  let expected: string | undefined = MERCHANT;
  const source = createFileProductSource({file, merchantId:"local", expectedCatalogMerchant:()=>expected});
  expect((await source.source.getProduct(SKU)).stock).toBe(20);
  for (expected of ["other", undefined]) {
    expect(()=>source.list()).toThrow("无法核实原店商品表归属");
    await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"PRODUCT_TABLE_BINDING_MISMATCH"});
  }
  expected = undefined;
  writeFileSync(file,JSON.stringify({...table,merchant_id:undefined}));
  expect(source.list()).toHaveLength(1);
  await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"CATALOG_BINDING_REQUIRED"});
  expected = MERCHANT;
  writeFileSync(file, JSON.stringify({...table,source:"test_fixture"}));
  await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"PRODUCT_TABLE_BINDING_MISMATCH"});
  writeFileSync(file, JSON.stringify({...table,products:[{...table.products[0],test:true}]}));
  await expect(source.source.getProduct(SKU)).rejects.toMatchObject({code:"PRODUCT_TEST_ONLY"});
});
