import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { it, expect, vi } from "vitest";
import { workBuddyGate } from "../src/auth/workbuddy-owner.js";
import { OWNER_HEADER } from "../src/auth/workbuddy-request.js";
import { MerchantOAuthStore, MerchantOAuthServer, pkceS256 } from "../src/auth/merchant-oauth.js";
import { MerchantOAuthVerifier } from "../src/auth/merchant-authorization.js";
import { WorkBuddyHeaderAuthVerifier } from "../src/mcp/merchant-auth.js";
import { createMerchantHttpHandler } from "../src/mcp/merchant-server.js";
import { withStoreOwner, operationHeaders } from "../src/workbuddy-adapter/store-owner.js";
import { refreshAdapterToken, RenewalRequired } from "../src/workbuddy-adapter/oauth.js";
import { FixedInstanceMcpClient } from "../src/workbuddy-adapter/mcp-client.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { MerchantWorkbenchService } from "../src/merchant/workbench-service.js";
import {
  FakeMerchantClient,
  fakeMerchantProduct,
} from "../src/agent/merchant/fake-merchant-client.js";
import { WriteApprovalCandidateStore } from "../src/agent/merchant/action-candidate.js";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { testProfile } from "./helpers.js";

const origin = "https://historical.app.workbuddy.host",
  appId = "app_original";
const keys = generateKeyPairSync("ed25519");
const policy = {
  origin,
  appId,
  merchantId: "merchant-001",
  originalScope: "sha256:" + "a".repeat(64),
  publicKeyHex: keys.publicKey
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("hex"),
};
const a = "sha256:" + "a".repeat(64),
  b = "sha256:" + "b".repeat(64);
const owner = (scope = a) => ({
  origin,
  appId,
  scope,
  openingRef: a,
  merchantId: "merchant-001",
  async signOperation(op: string) {
    const { signedOperation } = await import(
      "../integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/" + "store-owner.mjs"
    );
    return signedOperation(
      (message: Buffer) => sign(null, message, keys.privateKey).toString("hex"),
      { origin, appId, scope },
      op,
      async () => scope,
    );
  },
});
const roles = {
  client_id: "fixture",
  principal_id: "merchant-agent:merchant-001",
  merchant_id: "merchant-001",
  scope: "merchant:read",
};
const verifier = "test-code-verifier-0123456789abcdef0123456789";
const codeInput = {
  ...roles,
  redirect_uri: "http://127.0.0.1:54321/oauth/callback",
  code_challenge: pkceS256(verifier),
};
it("旧授权码、访问令牌和刷新令牌不能升级为新授权，新授权跨重启可用并能撤销", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const old = new MerchantOAuthStore({ db });
    const previous = old.issueTokenPair(roles);
    const code = old.createCode(codeInput);
    const unrelated = old.issueTokenPair({ ...roles, merchant_id: "unrelated" });
    workBuddyGate(db, policy);
    expect(old.getAccessToken(previous.access_token)).toBeUndefined();
    expect(old.rotateRefreshToken(previous.refresh_token, "fixture")).toBeUndefined();
    expect(old.consumeCode(code)).toBeUndefined();
    expect(old.getAccessToken(unrelated.access_token)?.merchant_id).toBe("unrelated");
    const next = new MerchantOAuthStore({ db, workBuddyOrigin: origin });
    expect(next.consumeCode(code)).toBeUndefined();
    expect(next.getAccessToken(previous.access_token)).toBeUndefined();
    expect(next.rotateRefreshToken(previous.refresh_token, "fixture")).toBeUndefined();
    const fresh = next.issueTokenPair(roles);
    expect(old.getAccessToken(fresh.access_token)).toBeUndefined();
    workBuddyGate(db, policy);
    const restarted = new MerchantOAuthStore({ db, workBuddyOrigin: origin });
    const rotated = restarted.rotateRefreshToken(fresh.refresh_token, "fixture")!;
    expect(restarted.getAccessToken(rotated.access_token)?.merchant_id).toBe("merchant-001");
    restarted.revokeToken(rotated.refresh_token);
    expect(restarted.getAccessToken(rotated.access_token)).toBeUndefined();
  } finally {
    db.close();
  }
});
it("同一店铺重启后仍拒绝另一账号、篡改的请求、重放和缺失的信任配置", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    const headers = await withStoreOwner(
      async () => owner(),
      () => operationHeaders(origin, "/oauth/token", "x"),
    );
    const req = { method: "POST", headers } as IncomingMessage;
    new MerchantOAuthStore({ db });
    expect(
      workBuddyGate(db, { origin, merchantId: roles.merchant_id })(req, "/oauth/token", "x"),
    ).toBe(false);
    const check = workBuddyGate(db, policy);
    const other = await withStoreOwner(
      async () => owner(b),
      () => operationHeaders(origin, "/oauth/token", "x"),
    );
    expect(check({ method: "POST", headers: other } as IncomingMessage, "/oauth/token", "x")).toBe(
      false,
    );
    expect(
      workBuddyGate(db, { ...policy, originalScope: b })(
        { method: "POST", headers: other } as IncomingMessage,
        "/oauth/token",
        "x",
      ),
    ).toBe(false);
    expect(check(req, "/oauth/token", "y")).toBe(false);
    expect(check(req, "/oauth/token", "x")).toBe(true);
    const reboot = workBuddyGate(db, policy);
    expect(reboot(req, "/oauth/token", "x")).toBe(false);
    req.headers = await withStoreOwner(
      async () => owner(b),
      () => operationHeaders(origin, "/oauth/token", "x"),
    );
    expect(reboot(req, "/oauth/token", "x")).toBe(false);
    req.headers = await withStoreOwner(
      async () => owner(),
      () => operationHeaders(origin, "/oauth/token", "x"),
    );
    expect(reboot(req, "/oauth/token", "x")).toBe(true);
  } finally {
    db.close();
  }
});
it("真实 HTTP 与 SQLite 模拟老店升级，原号重新授权、经营和续期，换号即使拿到令牌也不能读店", async () => {
  const db = new DatabaseSync(":memory:");
  const old = new MerchantOAuthStore({ db }).issueTokenPair(roles);
  const store = new MerchantOAuthStore({ db, workBuddyOrigin: origin });
  const oauth = new MerchantOAuthServer({
    store,
    issuer: origin,
    resource: origin + "/mcp",
    connectorSource: "kiwi-merchant",
    merchantName: "测试",
    merchantId: roles.merchant_id,
  });
  migrateMemorySchema(db);
  const now = () => new Date().toISOString();
  db.prepare(
    "INSERT INTO principals (principal_id, owner_id, role, locale, timezone, memory_schema_version, created_at, updated_at) VALUES (?, ?, 'merchant', 'zh-CN', 'Asia/Shanghai', 3, ?, ?)",
  ).run(roles.principal_id, roles.merchant_id, now(), now());
  const service = new MerchantWorkbenchService({
    profile: testProfile(),
    merchantClient: new FakeMerchantClient({ products: [fakeMerchantProduct()] }),
    approvals: new WriteApprovalCandidateStore({ db, principalId: roles.principal_id, now }),
    mode: () => "supervised",
    now,
  });
  const api = createMerchantHttpHandler({
    service,
    oauth,
    checkWorkBuddyOwner: workBuddyGate(db, policy),
    auth: new WorkBuddyHeaderAuthVerifier(
      new MerchantOAuthVerifier({ store, expectedMerchantId: roles.merchant_id }),
    ),
  });
  const http = createServer(api.handler);
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const local = "http://127.0.0.1:" + (http.address() as { port: number }).port;
  const post = async (data: Record<string, string>, scope?: string) => {
    const body = new URLSearchParams({ client_id: roles.client_id, ...data }).toString();
    const proof = scope
      ? await withStoreOwner(
          async () => owner(scope),
          () => operationHeaders(origin, "/oauth/token", body),
        )
      : {};
    return fetch(local + "/oauth/token", {
      method: "POST",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded", ...proof },
    });
  };
  try {
    const auth = {
      grant_type: "authorization_code",
      code: store.createCode(codeInput),
      redirect_uri: codeInput.redirect_uri,
      code_verifier: verifier,
    };
    expect((await post(auth)).status).toBe(403);
    const decision = await post(auth, a);
    expect(decision.status).toBe(200);
    const pair = (await decision.json()) as { access_token: string; refresh_token: string };
    const connect = async (token: string, scope?: string) => {
      const client = new FixedInstanceMcpClient({
        binding: createFixedInstanceBinding({ instanceUrl: origin + "/mcp" }),
        accessToken: token,
        shareCode: "",
        fetchImpl: async (url, init) => {
          expect(String(url)).toBe(origin + "/mcp");
          if (scope) expect(new Headers(init?.headers).has(OWNER_HEADER)).toBe(true);
          return fetch(local + "/mcp", init);
        },
      });
      const call = async () => {
        await client.initialize();
        const list = await client.listTools();
        const products = await client.callTool("kiwi_merchant_list_products", {});
        expect(products.isError).toBe(false);
        expect(products.text).toMatch(/"count":\s*1/);
        return list;
      };
      return scope ? withStoreOwner(async () => owner(scope), call) : call();
    };
    await expect(connect(old.access_token, a)).rejects.toThrow();
    await expect(connect(pair.access_token, b)).rejects.toThrow();
    await expect(connect(pair.access_token)).rejects.toThrow();
    expect((await connect(pair.access_token, a)).length).toBeGreaterThan(0);
    const refresh = (refresh_token: string, scope: string) =>
      post({ grant_type: "refresh_token", refresh_token }, scope);
    expect((await refresh(old.refresh_token, a)).status).toBe(400);
    expect((await refresh(pair.refresh_token, b)).status).toBe(403);
    const rotated = await refresh(pair.refresh_token, a);
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as { access_token: string };
    const body = new URLSearchParams({ token: next.access_token }).toString();
    const revoke = async (scope: string) =>
      fetch(local + "/oauth/revoke", {
        method: "POST",
        body,
        headers: await withStoreOwner(
          async () => owner(scope),
          () => operationHeaders(origin, "/oauth/revoke", body),
        ),
      });
    expect((await revoke(b)).status).toBe(403);
    expect(store.getAccessToken(next.access_token)).toBeDefined();
    expect((await revoke(a)).status).toBe(200);
    expect(store.getAccessToken(next.access_token)).toBeUndefined();
  } finally {
    http.closeAllConnections();
    http.close();
    await api.close();
    db.close();
  }
});

it("撤销旧授权失败时整笔回滚，不会留下半绑定或影响其他商家", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const store = new MerchantOAuthStore({ db });
    const old = store.issueTokenPair(roles);
    store.createCode(codeInput);
    db.exec(
      "CREATE TRIGGER simulate_failure BEFORE UPDATE ON oauth_codes BEGIN SELECT RAISE(ABORT,'fixture failure'); END;",
    );
    expect(() => workBuddyGate(db, policy)).toThrow("fixture failure");
    expect(db.prepare("SELECT * FROM workbuddy_original_owner").all()).toHaveLength(0);
    expect(store.getAccessToken(old.access_token)).toBeDefined();
    db.exec("DROP TRIGGER simulate_failure");
    workBuddyGate(db, policy);
    expect(store.getAccessToken(old.access_token)).toBeUndefined();
  } finally {
    db.close();
  }
});

it.each(["", "<html>proxy</html>", "null", "{broken"])(
  "代理返回 400 时不误判授权过期 %s",
  async (raw) => {
    const refresh = (body: string) =>
      refreshAdapterToken({
        binding: createFixedInstanceBinding({ instanceUrl: origin + "/mcp" }),
        metadata: {
          issuer: origin,
          registration_endpoint: origin + "/oauth/register",
          authorization_endpoint: origin + "/oauth/authorize",
          token_endpoint: origin + "/oauth/token",
          scopes_supported: ["merchant:read"],
        },
        clientId: "fixture",
        refreshToken: "fixture",
        shareCode: "",
        fetchImpl: async () => new Response(body, { status: 400 }),
      });
    await expect(refresh(raw)).rejects.toThrow("远端 HTTP 400");
    await expect(refresh('{"error":"invalid_grant"}')).rejects.toBeInstanceOf(RenewalRequired);
  },
);

it("正负 30 秒时钟偏差可用，过期、过远未来和重放仍拒绝", async () => {
  const db = new DatabaseSync(":memory:");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now");
  try {
    new MerchantOAuthStore({ db });
    const gate = workBuddyGate(db, policy);
    for (const delta of [-46000, -30000, 30000, 46000]) {
      clock.mockReturnValue(now + delta);
      const headers = await withStoreOwner(
        async () => owner(),
        () => operationHeaders(origin, "/oauth/token", "x"),
      );
      clock.mockReturnValue(now);
      const request = { method: "POST", headers } as IncomingMessage;
      expect(gate(request, "/oauth/token", "x")).toBe(Math.abs(delta) === 30000);
      expect(gate(request, "/oauth/token", "x")).toBe(false);
    }
  } finally {
    clock.mockRestore();
    db.close();
  }
});

it("原应用和部署配置冲突时告警，不泄露标识、不撤销原授权或改绑", () => {
  const db = new DatabaseSync(":memory:");
  const warnings = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const store = new MerchantOAuthStore({ db });
    const grant = store.issueTokenPair(roles);
    for (const invalid of [
      { configuredAppId: "other" },
      { publicKeyHex: "bad" },
      { originalScope: undefined },
    ]) {
      const gate = workBuddyGate(db, { ...policy, ...invalid });
      expect(gate({} as IncomingMessage, "/mcp", "")).toBe(false);
      expect(store.getAccessToken(grant.access_token)).toBeDefined();
    }
    workBuddyGate(db, policy);
    workBuddyGate(db, { ...policy, originalScope: b });
    const log = warnings.mock.calls.flat().join("");
    expect(log).toMatch(/APP_ID_CONFLICT/);
    expect(log).toMatch(/OWNER_PIN_CONFLICT/);
    expect(warnings).toHaveBeenCalledTimes(4);
    for (const field of [appId, origin, a, b, policy.publicKeyHex, roles.merchant_id])
      expect(log).not.toContain(field);
  } finally {
    warnings.mockRestore();
    db.close();
  }
});
