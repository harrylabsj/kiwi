/**
 * 云端单实例启动（M1 薄切片）：单端口里同时提供 A2A 面、商家面与探针。
 *
 * 覆盖：
 *   - T013 端口占用 → 启动失败，不换端口；
 *   - T014 缺持久状态目录 / 状态目录被制品覆盖 → 拒绝启动；
 *   - T015 弱认证 → 拒绝启动（配置层）；
 *   - T016 单端口路由：Card / 后台 / A2A / 平台保留路径分流；
 *   - 就绪语义：真实商品可读 + 存储可写 + 策略已装载 → ready；探针 SKU 未配置 → not ready。
 *
 * 本文件是**本机故障注入验证**，不代替真实平台/真实制品的实机证据。
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { OnboardingStore } from "../src/cloud/onboarding/store.js";
import { bootstrapCloudRuntime, CloudStartupError } from "../src/cloud/bootstrap.js";
import { enrollmentStorePath } from "../src/cloud/binding/enrollment-challenge.js";
import { writeAdminCredentials, verifyAdminPassword } from "../src/auth/merchant-sessions.js";
import { CloudConfigError } from "../src/cloud/config.js";
import { generateA2aSigningIdentity } from "../src/a2a/signing-key.js";
import { HttpMessageSigner } from "../src/trust/identity/index.js";

const dirs: string[] = [];
const servers: Server[] = [];
const envBackup: Record<string, string | undefined> = {};

function trackEnv(key: string, value: string | undefined): void {
  if (!(key in envBackup)) envBackup[key] = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete envBackup[k];
  }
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

/**
 * 状态目录必须落在系统临时目录之外（配置层硬规则：临时目录重启即丢，
 * 云端拒绝）。测试用 HOME 下的短命目录，afterEach 清理。
 */
function tempDir(prefix: string): string {
  const root = path.join(homedir(), ".kiwi-cloud-test");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(root, `${prefix}${process.pid}-`));
  dirs.push(dir);
  return dir;
}

/** 假 shopping-cli：只提供 /products/{sku} 公开读（就绪检查与报价共用）。 */
async function startFakeCommerce(sku: string): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && url.pathname === `/products/${sku}`) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          product: {
            sku,
            merchant_id: "merchant-001",
            title: "M1 测试商品",
            description: "",
            category: "",
            tags: [],
            price: 100,
            currency: "CNY",
            stock: 10,
            delivery_attributes: [],
            paused: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

const TEST_SKU = "test-sku-m1";
/** 云端测试 profile 的商家身份（与 writeCloudProfile 写出的 owner_id 一致）。 */
const MERCHANT_ID = "merchant-001";
const ADMIN_PASSWORD = "cloud-admin-password-1";

function writeCloudProfile(
  dataDir: string,
  commerceUrl: string,
  options: { demoPriceFallback?: boolean; name?: string } = {},
): string {
  const profilePath = path.join(dataDir, "merchant.yaml");
  writeFileSync(
    profilePath,
    [
      "runtime_version: 0.6.0",
      "protocol_version: shopping.negotiation/0.1",
      "agent_id: merchant-agent:merchant-001",
      ...(options.name !== undefined ? [`name: ${JSON.stringify(options.name)}`] : []),
      "role: merchant",
      "owner_id: merchant-001",
      "commerce:",
      `  base_url: ${commerceUrl}`,
      "  token_env: KIWI_TEST_COMMERCE_TOKEN",
      "  backend: local_marketplace",
      // 云端生产禁演示价回退：profile 打开时启动必须失败（T018 的前置约束）。
      `  allow_demo_price_fallback: ${options.demoPriceFallback === true ? "true" : "false"}`,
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
      "  min_unit_price_private: 80.00",
      "  max_auto_discount_percent: 10",
      "  inventory_source: marketplace",
      "  quote_ttl_seconds: 300",
      "  auto_negotiate: true",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  return profilePath;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  const address = s.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

function cloudEnv(options: {
  port: number;
  dataDir: string;
  profilePath: string;
  auth?: string;
  sku?: string;
}): Record<string, string | undefined> {
  return {
    PORT: String(options.port),
    KIWI_CLOUD_PUBLIC_ORIGIN: "https://m1-runtime.example.app.workbuddy.host",
    KIWI_CLOUD_DATA_DIR: options.dataDir,
    KIWI_CLOUD_PROFILE: options.profilePath,
    KIWI_CLOUD_A2A_AUTH: options.auth ?? "bearer:KIWI_TEST_A2A_TOKEN",
    KIWI_CATALOG_URL: "https://catalog.test",
    KIWI_TEST_A2A_TOKEN: "test-bearer-token",
    ...(options.sku !== undefined ? { KIWI_CLOUD_READINESS_SKU: options.sku } : {}),
  };
}

describe("云端单实例启动（T013/T014/T015/T016）", () => {
  it("签名请求的 nonce 在云端重启后仍有效，存储不可打开时限频告警", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-signature-nonce-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const buyer = generateA2aSigningIdentity("buyer-cloud-nonce-test");
    writeFileSync(path.join(dataDir, "a2a-trusted-keys.json"), JSON.stringify([{
      keyid: buyer.keyid, algorithm: buyer.algorithm, publicKeyPem: buyer.publicKeyPem,
    }]));
    const port = await freePort();
    const env = cloudEnv({ port, dataDir, profilePath, auth: "signature", sku: TEST_SKU });
    const logs: string[] = [];
    const start = () => bootstrapCloudRuntime({ env, artifactRoot: "/workspace", log: (line) => logs.push(line),
      catalogFetchImpl: async () => new Response(null, { status: 503 }) });
    const body = JSON.stringify({ jsonrpc: "2.0", id: "nonce-fixture", method: "SendMessage", params: {
      message: { role: "ROLE_USER", parts: [{ text: `咨询 ${TEST_SKU}` }], messageId: "msg_nonce_fixture" },
    } });
    const signedRequest = (nonce: string, pathname = "/a2a", requestBody = body) => {
      const headers = { "content-type": "application/json", "A2A-Version": "1.0" };
      const signed = new HttpMessageSigner({ keyid: buyer.keyid, algorithm: buyer.algorithm,
        privateKey: buyer.privateKeyPem, nonce }).sign({
        url: `${env.KIWI_CLOUD_PUBLIC_ORIGIN}${pathname}`, method: "POST", body: Buffer.from(requestBody), headers,
      });
      return () => fetch(`http://127.0.0.1:${port}${pathname}`, { method: "POST", body: requestBody, headers: { ...headers, ...signed } });
    };
    const nonceFile = path.join(dataDir, "open-inquiry-nonces.sqlite");
    mkdirSync(nonceFile); // Test-only storage initialization failure.
    let instance = await start();
    try {
      for (const nonce of ["1".repeat(32), "2".repeat(32)]) {
        const res = await signedRequest(nonce)();
        expect(res.status).toBe(503);
        expect(res.headers.get("retry-after")).toBe("60");
        expect(await res.json()).toMatchObject({ error: { data: { protocol_code: "temporarily_unavailable", retry_after: 60 } } });
      }
      const privateRead = await signedRequest("4".repeat(32), "/buyer/v1/collection/alipay", JSON.stringify({
        negotiationId: "unknown-negotiation", offerId: "unknown-offer", version: "01890aa1-0000-7000-8000-123456789abc",
        agreementId: "unknown-agreement", termsDigest: `sha256:${"a".repeat(64)}`,
      }))();
      expect(privateRead.status).toBe(503);
      expect(privateRead.headers.get("retry-after")).toBe("60");
      expect(privateRead.headers.get("cache-control")).toBe("no-store");
      expect(await privateRead.json()).toEqual({ error: "temporarily_unavailable", retry_after: 60 });
      expect(logs.filter((line) => line.includes("a2a_nonce_store_unavailable reason=open scope=signed"))).toHaveLength(1);
      expect(logs.join("")).not.toContain(nonceFile);
    } finally { await instance.close(); }
    rmSync(nonceFile, { recursive: true });
    instance = await start();
    let send: ReturnType<typeof signedRequest>;
    try {
      send = signedRequest("3".repeat(32));
      const first = await send();
      expect(await first.json()).toHaveProperty("result");
      expect(first.status).toBe(200);
    } finally { await instance.close(); }
    instance = await start();
    try {
      const replay = await send();
      expect(replay.status).toBe(401);
      expect(await replay.json()).toMatchObject({ error: { data: { protocol_code: "replay_detected" } } });
    } finally { await instance.close(); }
  });
  it("签名模式挂载支付宝工作台和公开说明，但不向匿名买家提供收款资料", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-alipay-");
    const profilePath = writeCloudProfile(dataDir, commerce, { name: "Harbor Tools" });
    trackEnv("KIWI_COMMERCE_URL", commerce);
    writeAdminCredentials(dataDir, { principalId: "merchant-agent:merchant-001", merchantId: MERCHANT_ID, password: ADMIN_PASSWORD });
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU, auth: "signature" }), artifactRoot: "/workspace", log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const landing = await fetch(`${base}/collect/alipay/neg-fixture/offer-fixture/version-fixture`);
      expect(landing.status).toBe(200);
      expect(await landing.text()).toContain("本页不收款");
      const qrPage = await fetch(`${base}/collect/alipay/qr`);
      expect(qrPage.status).toBe(200);
      expect(qrPage.headers.get("content-security-policy")).toContain("script-src 'sha256-");
      expect(await qrPage.text()).toContain('id="qr-form"');
      expect((await fetch(`${base}/collect/alipay/qr`, { method: "POST" })).status).toBe(404);
      const workbench = await fetch(`${base}/merchant/`);
      expect(await workbench.text()).toContain('var ALIPAY_QR_LIMITS = {"maxBytes":524288,"maxSide":4096};');
      const login = await fetch(`${base}/admin/login`, {
        method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ password: ADMIN_PASSWORD }),
      });
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
      const response = await fetch(`${base}/merchant/api/v1/collection/alipay`, { headers: { cookie } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ enabled: false, version: null });
      const privateRead = await fetch(`${base}/buyer/v1/collection/alipay`, {
        method: "POST", headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ negotiationId: "neg-fixture", offerId: "offer-fixture", version: "version-fixture", agreementId: "agr-fixture", termsDigest: `sha256:${"0".repeat(64)}` }),
      });
      expect(privateRead.status).toBe(404);
      expect(await privateRead.json()).toEqual({ error: "collection_unavailable" });
    } finally { await instance.close(); }
  });
  it("首次导入 admin-bootstrap.json 并确保该文件不可经 HTTP 读取", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-admin-bootstrap-");
    const profilePath = writeCloudProfile(dataDir, commerce, { name: "Harbor Tools" });
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const artifactRoot = path.join(dataDir, "artifact");
    mkdirSync(artifactRoot, { recursive: true });
    const staged = path.join(artifactRoot, "admin-bootstrap.json");
    const stagedDir = path.join(dataDir, "staged");
    const importedPassword = "bootstrap-password-for-test";
    const credentials = writeAdminCredentials(stagedDir, {
      principalId: "merchant-agent:merchant-001", merchantId: MERCHANT_ID, password: importedPassword,
    });
    writeFileSync(staged, `${JSON.stringify(credentials)}\n`, { mode: 0o600 });
    chmodSync(staged, 0o600);
    const logLines: string[] = [];
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }), artifactRoot,
      log: (line) => logLines.push(line),
    });
    try {
      const imported = JSON.parse(readFileSync(path.join(dataDir, "admin-credentials.json"), "utf8"));
      expect(verifyAdminPassword(importedPassword, imported.password_hash)).toBe(true);
      expect(existsSync(staged)).toBe(false);
      const bootstrapFetch = await fetch(`http://127.0.0.1:${port}/admin-bootstrap.json`);
      expect(bootstrapFetch.status).toBe(404);
      const login = await fetch(`http://127.0.0.1:${port}/admin/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: importedPassword }).toString(), redirect: "manual" });
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      expect(cookie).toBeDefined();
      const connection = await fetch(`http://127.0.0.1:${port}/merchant/api/v1/catalog/connect`, { headers: { cookie: cookie! } });
      expect(connection.status).toBe(200);
      expect(await connection.json()).toMatchObject({ status: "idle", published: false });
      const pairing = await fetch(`http://127.0.0.1:${port}/merchant/api/v1/catalog/connect/pairing`, { headers: { cookie: cookie! } });
      expect(await pairing.json()).toEqual({ pairing: null });
      expect(logLines.join(" ")).toContain("已导入一次性管理员引导凭据");
    } finally { await instance.close(); }
  });

  it("状态目录已有 admin-credentials.json 时忽略并删除引导文件", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-admin-existing-");
    const profilePath = writeCloudProfile(dataDir, commerce, { name: "Harbor Tools" });
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const original = writeAdminCredentials(dataDir, { principalId: "merchant-agent:merchant-001", merchantId: MERCHANT_ID, password: "existing-password-for-test" });
    const artifactRoot = path.join(dataDir, "artifact");
    mkdirSync(artifactRoot, { recursive: true });
    writeFileSync(path.join(artifactRoot, "admin-bootstrap.json"), JSON.stringify({ ...original, password_hash: "scrypt$16384$ignored$ignored" }), { mode: 0o600 });
    const logLines: string[] = [];
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({ env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }), artifactRoot, log: (line) => logLines.push(line) });
    try {
      const saved = JSON.parse(readFileSync(path.join(dataDir, "admin-credentials.json"), "utf8"));
      expect(saved.password_hash).toBe(original.password_hash);
      expect(existsSync(path.join(artifactRoot, "admin-bootstrap.json"))).toBe(false);
      expect(logLines.join(" ")).toContain("已忽略管理员引导文件：状态目录已有凭据");
    } finally { await instance.close(); }
  });

  it("单端口同时提供 Card / 商家面 / 探针，平台保留路径不被接管", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-ok-");
    const profilePath = writeCloudProfile(dataDir, commerce, { name: "Harbor Tools" });
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }),
      artifactRoot: "/workspace",
      log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;

      // A2A 面：公开 Card（真实能力来自实际配置的端点与路径）。
      const card = await fetch(`${base}/.well-known/agent-card.json`);
      expect(card.status).toBe(200);
      const cardBody = (await card.json()) as { name?: string; url?: string };
      expect(cardBody.name).toBe("Harbor Tools");

      // 商家面：/admin/login 可达（会话鉴权在 handler 内部，公开路径给人脸看）。
      const admin = await fetch(`${base}/admin/login`);
      expect(admin.status).toBe(200);
      expect(admin.headers.get("content-type")).toContain("text/html");

      // 探针：/livez 最小应答；/readyz 反映真实就绪（商品可读 + 存储可写 + 策略装载）。
      const live = await fetch(`${base}/livez`);
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ ok: true, node: process.version });
      const ready = await fetch(`${base}/readyz`);
      expect(ready.status).toBe(200);
      const readyBody = (await ready.json()) as {
        ready: boolean;
        checks: Record<string, { ok: boolean }>;
      };
      expect(readyBody.ready).toBe(true);
      expect(readyBody.checks.products?.ok).toBe(true);
      expect(readyBody.checks.storage?.ok).toBe(true);

      // Workbench Feed：匿名公开读，不接收凭据；空 Feed 仍返回可推进 cursor。
      const feed = await fetch(`${base}/public/v1/updates`);
      expect(feed.status).toBe(200);
      expect(feed.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect((await feed.json()) as { events: unknown[] }).toMatchObject({ events: [] });
      const credentialedFeed = await fetch(`${base}/public/v1/updates`, {
        headers: { authorization: "Bearer forbidden-on-public-feed" },
      });
      expect(credentialedFeed.status).toBe(422);

      // Shared A2A bearer authenticates a service channel but cannot identify an
      // individual Buyer for a follow relationship.
      const sharedBearerFollow = await fetch(`${base}/buyer/v1/follow`, {
        headers: { authorization: "Bearer test-bearer-token" },
      });
      expect(sharedBearerFollow.status).toBe(401);
      expect(await sharedBearerFollow.json()).toMatchObject({ code: "UNAUTHENTICATED" });

      // 平台数据面路径：业务不接管。
      const reserved = await fetch(`${base}/.cloud/database/rest/items`);
      expect(reserved.status).toBe(404);
      expect((await reserved.json()) as { error: string }).toMatchObject({
        error: "reserved_path",
      });

      // 绑定挑战（M2 已实装）：空 body / 结构不完整 → 400，绝不空实现。
      const challenge = await fetch(`${base}/control/challenge`, { method: "POST" });
      expect(challenge.status).toBe(400);
      expect((await challenge.json()) as { error?: string }).toMatchObject({
        error: "invalid_challenge",
      });
    } finally {
      await instance.close();
    }
  });

  it("状态目录未配置探针 SKU 时 readyz 不冒充就绪（但进程仍存活）", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-nosku-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath }),
      artifactRoot: "/workspace",
      log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      expect((await fetch(`${base}/livez`)).status).toBe(200);
      const ready = await fetch(`${base}/readyz`);
      expect(ready.status).toBe(503);
      const body = (await ready.json()) as { checks: Record<string, { code?: string }> };
      expect(body.checks.products?.code).toBe("PRODUCTS_PROBE_SKU_UNSET");
    } finally {
      await instance.close();
    }
  });

  it("端口被占用 → 启动失败且不换端口（T013）", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-busy-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    const blocker = createServer((_req, res) => res.end());
    servers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(port, "0.0.0.0", () => resolve()));

    await expect(
      bootstrapCloudRuntime({
        env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }),
        artifactRoot: "/workspace",
        log: () => {},
      }),
    ).rejects.toMatchObject({ code: "PORT_IN_USE" });
  });

  it("弱认证配置在云端被拒绝（T015）", async () => {
    const dataDir = tempDir("kiwi-cloud-weakauth-");
    const profilePath = writeCloudProfile(dataDir, "http://127.0.0.1:1");
    const port = await freePort();
    await expect(
      bootstrapCloudRuntime({
        env: cloudEnv({ port, dataDir, profilePath, auth: "none" }),
        artifactRoot: "/workspace",
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(CloudConfigError);
  });

  it("状态目录含制品文件（被 deploy 覆盖）→ 拒绝启动（T014）", async () => {
    const dataDir = tempDir("kiwi-cloud-clobber-");
    const profilePath = writeCloudProfile(dataDir, "http://127.0.0.1:1");
    writeFileSync(path.join(dataDir, "package.json"), "{}");
    const port = await freePort();
    await expect(
      bootstrapCloudRuntime({
        env: cloudEnv({ port, dataDir, profilePath }),
        artifactRoot: "/workspace",
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(CloudStartupError);
  });

  it("T043：A2A 侧身份不得调用商家管理与策略接口（会话门 + 无任何私密数据）", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-admin-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }),
      artifactRoot: "/workspace",
      log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      // 管理面：未持会话一律被会话门挡住，不返回任何业务数据。
      // /admin/*（HTML 页）→ 303 登录页；/merchant/api/*（BD-02 管理 API，
      // 契约 merchant-management/1）→ 401 JSON——同一会话门，不同的响应格式。
      for (const path of ["/admin/pending", "/admin/rfq", "/admin/onboarding"]) {
        const res = await fetch(`${base}${path}`, { redirect: "manual" });
        expect([302, 303]).toContain(res.status);
        const body = await res.text();
        expect(body).not.toMatch(/price_floors|min_unit_price_private|amount_minor/);
      }
      for (const path of [
        "/merchant/api/policy",
        "/merchant/api/status",
        "/merchant/api/approvals",
      ]) {
        const res = await fetch(`${base}${path}`, { redirect: "manual" });
        expect(res.status).toBe(401);
        const body = await res.text();
        const json = JSON.parse(body) as { code?: string };
        expect(json["code"]).toBe("unauthorized");
        expect(body).not.toMatch(/price_floors|min_unit_price_private|amount_minor/);
      }
      // 提交审批同样需要会话（POST 亦被拒，不可能凭 A2A 身份批准任何写命令）。
      const decision = await fetch(`${base}/admin/decision`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "command_id=x&decision=approve&confirmation=y",
      });
      expect([302, 303]).toContain(decision.status);
      // A2A 面没有任何 approve 动作（KNP 词表内不存在审批动作）。
      const a2a = await fetch(`${base}/a2a`, {
        method: "POST",
        headers: { "content-type": "application/json", "A2A-Version": "1.0" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "t043",
          method: "SendMessage",
          params: {
            message: {
              role: "ROLE_USER",
              parts: [
                {
                  data: { knp_envelope: { action: "approve", capability: "x" } },
                  mediaType: "application/json",
                },
              ],
              messageId: "msg_t043",
            },
          },
        }),
      });
      const a2aBody = await a2a.text();
      expect(a2aBody).not.toContain("agreement");
      expect(a2aBody).not.toMatch(/amount_minor/);
    } finally {
      await instance.close();
    }
  });

  it("M4：管理入口如实展示开通状态（首次未发布 = 不接待，且要求先对账）", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-onboarding-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    // 管理员口令初始化（与 CLI `merchant mcp admin-passwd` 同一落盘格式）
    writeAdminCredentials(dataDir, {
      principalId: `merchant-agent:${MERCHANT_ID}`,
      merchantId: MERCHANT_ID,
      password: ADMIN_PASSWORD,
    });
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }),
      artifactRoot: "/workspace",
      log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      // 未持会话：被会话门挡住，不返回任何数据
      const gated = await fetch(`${base}/admin/onboarding`, { redirect: "manual" });
      expect(gated.status).toBe(303);
      expect(gated.headers.get("location")).toContain("/admin/login");

      // 登录后：拿到**服务端权威**的开通状态（新商家 = 无记录 + 首次未发布）
      const login = await fetch(`${base}/admin/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `password=${ADMIN_PASSWORD}&next=/admin/onboarding`,
      });
      expect(login.status).toBe(303);
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      expect(cookie).toContain("kiwi_admin=");

      const response = await fetch(`${base}/admin/onboarding`, {
        redirect: "manual",
        headers: { cookie },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        record: unknown;
        plan: unknown;
        fallback: {
          state: string;
          acceptsNewInquiries: boolean;
          requiresControlPlaneReconciliation: boolean;
          authorityNote: string;
        };
        recovery_ask: string[];
      };
      expect(body.ok).toBe(true);
      expect(body.record).toBeNull();
      expect(body.plan).toBeNull();
      expect(body.fallback.state).toBe("FIRST_TIME_UNPUBLISHED");
      // 关键闸门：首次未发布**不接待**，且本地不冒充权威
      expect(body.fallback.acceptsNewInquiries).toBe(false);
      expect(body.fallback.requiresControlPlaneReconciliation).toBe(true);
      expect(body.fallback.authorityNote).toContain("不是权威状态");
      expect(body.recovery_ask.length).toBeGreaterThan(0);
      // 该响应含开通状态，绝不进缓存
      expect(response.headers.get("cache-control")).toContain("no-store");
    } finally {
      await instance.close();
    }
  });

  it("保存商家显示名并在重启后保留；已授权名片不随工作台改名", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-display-name-");
    const profilePath = writeCloudProfile(dataDir, commerce, { name: "待设置商家名称" });
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    const env = cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU });
    const start = () => bootstrapCloudRuntime({
      env, artifactRoot: "/workspace", log: () => {},
      catalogFetchImpl: async () => new Response(null, { status: 503 }),
    });
    writeAdminCredentials(dataDir, {
      principalId: `merchant-agent:${MERCHANT_ID}`, merchantId: MERCHANT_ID, password: ADMIN_PASSWORD,
    });
    const base = `http://127.0.0.1:${port}`;
    const card = async () => (await fetch(`${base}/.well-known/agent-card.json`)).json();
    let cookie = "";
    let csrf = "";
    const login = async () => {
      const res = await fetch(`${base}/admin/login`, {
        method: "POST", redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `password=${ADMIN_PASSWORD}&next=/merchant/`,
      });
      expect(res.status).toBe(303);
      cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
      const session = await fetch(`${base}/merchant/api/session`, { headers: { cookie } });
      csrf = ((await session.json()) as { csrf_token: string }).csrf_token;
    };
    const status = async () => (await fetch(`${base}/merchant/api/v1/runtime/status`, { headers: { cookie } })).json();
    const rename = async (name: string, token = csrf) => fetch(`${base}/merchant/api/v1/runtime/display-name`, {
      method: "POST",
      headers: { cookie, "x-csrf-token": token, "content-type": "application/json" },
      body: JSON.stringify({ display_name: name }),
    });
    const instance = await start();
    try {
      expect((await rename("商家")).status).toBe(401);
      await login();
      expect(await status()).toMatchObject({ merchant_name_needs_update: true, merchant_name_editable: true });
      expect((await rename("待设置商家名称")).status).toBe(422);
      expect((await rename("商家", "invalid")).status).toBe(403);
      // A previously started legacy wizard has reserved an identity, not a card preview.
      const db = new DatabaseSync(path.join(dataDir, "state.sqlite"));
      try {
        const record = new OnboardingStore(db).openIntent({
          merchantId: MERCHANT_ID, intentId: "legacy-name-setup", versionDigest: "sha256:artifact",
          idempotencyKey: "legacy-name-intent", requestDigest: "name-test-intent",
        });
        expect(record.status).toBe("DRAFT");
      } finally {
        db.close();
      }
      const initialCard = await card();
      const pendingEnrollment = {
        enrollment_id: "pending-test", runtime_origin: env.KIWI_CLOUD_PUBLIC_ORIGIN,
        status: "preparing", frozen_card: initialCard,
      };
      writeFileSync(enrollmentStorePath(dataDir), JSON.stringify({ version: 1, consumed: [], sessions: [pendingEnrollment] }));
      expect((await rename("只修改工作台名称")).status).toBe(200);
      expect(await card()).toEqual(initialCard);
      writeFileSync(enrollmentStorePath(dataDir), JSON.stringify({ version: 1, consumed: [], sessions: [] }));
      const firstSave = await rename("  第一版商家名  ");
      expect(firstSave.status).toBe(200);
      expect(await firstSave.json()).toEqual({ merchant_name: "第一版商家名" });
      expect(await status()).toMatchObject({ merchant_name: "第一版商家名", merchant_name_needs_update: false });
      const original = await card();
      expect(original).toMatchObject({ name: "第一版商家名", provider: { organization: "第一版商家名" } });
      writeFileSync(enrollmentStorePath(dataDir), JSON.stringify({ version: 1, consumed: [], sessions: [{
        enrollment_id: "published-test", runtime_origin: env.KIWI_CLOUD_PUBLIC_ORIGIN,
        status: "published", frozen_card: original,
      }] }));
      expect((await rename("新版商家名")).status).toBe(200);
      expect(await status()).toMatchObject({ merchant_name: "新版商家名" });
      expect(await card()).toEqual(original);
    } finally {
      await instance.close();
    }
    const restarted = await start();
    try {
      await login();
      expect(await status()).toMatchObject({ merchant_name: "新版商家名" });
      expect(await card()).toMatchObject({ name: "第一版商家名" });
    } finally {
      await restarted.close();
    }
  });

  it("云工作台：裸登录进入 /merchant/，待批准页返回工作台，失败保留合法 next", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-login-next-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    writeAdminCredentials(dataDir, {
      principalId: `merchant-agent:${MERCHANT_ID}`,
      merchantId: MERCHANT_ID,
      password: ADMIN_PASSWORD,
    });
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }),
      artifactRoot: "/workspace",
      log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      const form = { "content-type": "application/x-www-form-urlencoded" } as const;
      // 裸登录（无 next）→ 云工作台 /merchant/
      const login = await fetch(`${base}/admin/login`, {
        method: "POST",
        redirect: "manual",
        headers: form,
        body: `password=${ADMIN_PASSWORD}`,
      });
      expect(login.status).toBe(303);
      expect(login.headers.get("location")).toBe("/merchant/");
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const workbench = await fetch(`${base}/merchant/`, { headers: { cookie } });
      expect(await workbench.text()).toContain("var WEIXIN_CHANNEL = true");
      const productHelp = await fetch(`${base}/merchant/product-help.html`);
      expect(productHelp.status).toBe(200);
      expect(await productHelp.text()).toContain("商品导入与发布使用说明");
      const pairingPage = await fetch(`${base}/merchant/weixin`);
      expect(pairingPage.status).toBe(200);
      expect(pairingPage.headers.get("cache-control")).toBe("no-store");
      const pairingHtml = await pairingPage.text();
      expect(pairingHtml).toContain("var WEIXIN_ONLY = true");
      expect(pairingHtml).not.toContain('<nav id="tabs"');
      const pairingLogin = await fetch(`${base}/admin/login`, {
        method: "POST", redirect: "manual", headers: form,
        body: `password=${ADMIN_PASSWORD}&next=%2Fmerchant%2Fweixin`,
      });
      expect(pairingLogin.status).toBe(303);
      expect(pairingLogin.headers.get("location")).toBe("/merchant/weixin");
      const weixin = await fetch(`${base}/merchant/api/v1/channels/weixin`, { headers: { cookie } });
      expect(weixin.status).toBe(200);
      expect(await weixin.json()).toEqual({ status: "disconnected", configured: false });
      // 待批准页提供返回商家工作台入口
      const pending = await fetch(`${base}/admin/pending`, { headers: { cookie } });
      expect(pending.status).toBe(200);
      const pendingHtml = await pending.text();
      expect(pendingHtml).toContain('href="/merchant/"');
      expect(pendingHtml).toContain("返回商家工作台");
      // 口令失败时保留合法 next（重试不丢目标）
      const failed = await fetch(`${base}/admin/login`, {
        method: "POST",
        redirect: "manual",
        headers: form,
        body: `password=wrong-password&next=${encodeURIComponent("/admin/onboarding")}`,
      });
      expect(failed.status).toBe(200);
      expect(await failed.text()).toContain('name="next" value="/admin/onboarding"');
    } finally {
      await instance.close();
    }
  });

  it("T030：首访者不能自动成为管理员（未初始化口令时任何登录尝试都不发放会话）", async () => {
    const commerce = await startFakeCommerce(TEST_SKU);
    const dataDir = tempDir("kiwi-cloud-firstvisitor-");
    const profilePath = writeCloudProfile(dataDir, commerce);
    trackEnv("KIWI_COMMERCE_URL", commerce);
    const port = await freePort();
    const instance = await bootstrapCloudRuntime({
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU }),
      artifactRoot: "/workspace",
      log: () => {},
    });
    try {
      const base = `http://127.0.0.1:${port}`;
      // 未初始化管理员口令时：任何口令都不会签发会话（页面明确说明"未初始化"）。
      const login = await fetch(`${base}/admin/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "password=let-me-in&next=/admin/pending",
      });
      expect(login.status).toBe(200);
      const body = await login.text();
      expect(body).toContain("未初始化");
      expect(login.headers.get("set-cookie")).toBeNull();
      // 没有会话 → 管理面仍然进不去。
      const pending = await fetch(`${base}/admin/pending`, { redirect: "manual" });
      expect([302, 303]).toContain(pending.status);
      // 也不存在任何"自助注册管理员"的入口。
      for (const path of ["/admin/register", "/merchant/api/admin", "/admin/setup"]) {
        const res = await fetch(`${base}${path}`, { method: "POST", redirect: "manual" });
        expect([302, 303, 404, 405]).toContain(res.status);
      }
    } finally {
      await instance.close();
    }
  });

  it("演示价回退开启的 profile → 拒绝启动", async () => {
    const dataDir = tempDir("kiwi-cloud-demo-");
    const profilePath = writeCloudProfile(dataDir, "http://127.0.0.1:1", {
      demoPriceFallback: true,
    });
    const port = await freePort();
    await expect(
      bootstrapCloudRuntime({
        env: cloudEnv({ port, dataDir, profilePath }),
        artifactRoot: "/workspace",
        log: () => {},
      }),
    ).rejects.toMatchObject({ code: "DEMO_PRICE_FALLBACK_FORBIDDEN" });
  });
});
