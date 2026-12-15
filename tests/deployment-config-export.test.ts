/**
 * 工作台「导出部署配置」测试（设计：docs/workbuddy-upgrade-without-publish-directory.md M2）。
 *
 * 覆盖：导出内容与组合摘要、缺文件/非法配置/疑似内联凭据的拒绝、
 * 直接管理员 + 同源 CSRF + 写保护门禁、审计只含摘要不含文件内容。
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SESSION_COOKIE, MerchantAdminSessions } from "../src/auth/merchant-sessions.js";
import { createCloudRouter } from "../src/cloud/http-router.js";
import {
  exportDeploymentConfig,
  type DeploymentConfigExportAudit,
} from "../src/http/merchant-management/config-export.js";
import { createMerchantManagementApiHandler } from "../src/http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../src/http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";

const MERCHANT = "test-merchant";
const OWNER = "agent:direct-merchant";
const ORIGIN = "https://merchant.example.test";

function writeArtifact(dir: string, config = "{\n  \"public_origin\": \"https://merchant.example.test\"\n}\n", profile?: string) {
  writeFileSync(join(dir, "cloud.config.json"), config);
  mkdirSync(join(dir, "pilot"), { recursive: true });
  writeFileSync(
    join(dir, "pilot", "merchant.yaml"),
    profile ?? [
      "# 商家 profile：仅环境变量名，不含凭据。",
      "runtime_version: 0.12.49",
      "agent_id: merchant-agent:test",
      "commerce:",
      "  token_env: KIWI_PILOT_COMMERCE_TOKEN",
      "",
    ].join("\n"),
  );
}

describe("exportDeploymentConfig（纯函数）", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kiwi-config-export-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("导出两份部署配置与稳定的组合摘要", () => {
    writeArtifact(dir);
    const first = exportDeploymentConfig(dir);
    expect(first.format).toBe("kiwi-deployment-config-export/1");
    expect(first.files.map((file) => file.path)).toEqual(["cloud.config.json", "pilot/merchant.yaml"]);
    expect(first.files[0]!.content).toBe(readFileSync(join(dir, "cloud.config.json"), "utf8"));
    expect(first.files.every((file) => /^sha256:[0-9a-f]{64}$/.test(file.sha256))).toBe(true);
    expect(/^sha256:[0-9a-f]{64}$/.test(first.digest)).toBe(true);
    expect(exportDeploymentConfig(dir).digest).toBe(first.digest);
    writeArtifact(dir, "{\n  \"public_origin\": \"https://other.example.test\"\n}\n");
    expect(exportDeploymentConfig(dir).digest).not.toBe(first.digest);
  });

  it("缺少任一配置文件时拒绝导出", () => {
    writeArtifact(dir);
    rmSync(join(dir, "pilot", "merchant.yaml"));
    expect(() => exportDeploymentConfig(dir)).toThrowError("CONFIG_EXPORT_INCOMPLETE");
    rmSync(join(dir, "cloud.config.json"));
    expect(() => exportDeploymentConfig(dir)).toThrowError("CONFIG_EXPORT_INCOMPLETE");
  });

  it("非法 JSON 配置拒绝导出", () => {
    writeArtifact(dir, "{not-json");
    expect(() => exportDeploymentConfig(dir)).toThrowError("CONFIG_EXPORT_INVALID");
  });

  it("cloud.config.json 出现内联凭据时拒绝，环境变量名引用允许", () => {
    writeArtifact(dir, JSON.stringify({ a2a_auth: { mode: "bearer", token: "abc123" } }));
    expect(() => exportDeploymentConfig(dir)).toThrowError("CONFIG_EXPORT_UNSAFE");
    writeArtifact(dir, JSON.stringify({ commerce: { token_env: "KIWI_COMMERCE_TOKEN" } }));
    expect(() => exportDeploymentConfig(dir)).not.toThrow();
  });

  it("merchant.yaml 出现内联秘密时拒绝，token_env 与注释不受影响", () => {
    writeArtifact(dir, undefined, "commerce:\n  api_token: abc123\n");
    expect(() => exportDeploymentConfig(dir)).toThrowError("CONFIG_EXPORT_UNSAFE");
    writeArtifact(dir, undefined, "# client_secret 由平台保管\ncommerce:\n  token_env: KIWI_TOKEN\n");
    expect(() => exportDeploymentConfig(dir)).not.toThrow();
  });
});

describe("deployment config export HTTP", () => {
  let dir: string;
  let db: DatabaseSync;
  let sessions: MerchantAdminSessions;
  let server: Server;
  let base: string;
  let audit: ReturnType<typeof vi.fn<(entry: DeploymentConfigExportAudit) => void>>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kiwi-config-export-http-"));
    db = new DatabaseSync(":memory:");
    sessions = new MerchantAdminSessions({ db });
    audit = vi.fn();
  });

  afterEach(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function listen(configured: boolean) {
    const fallback: Parameters<typeof createCloudRouter>[0]["merchantHandler"] = (_, res) => {
      res.writeHead(404).end();
    };
    const readiness = async () => ({ ready: true, checks: {}, checked_at: new Date().toISOString() });
    server = createServer(
      createCloudRouter({
        version: "1.0.0",
        readiness,
        a2aHandler: fallback,
        merchantHandler: fallback,
        merchantApiHandler: createMerchantManagementApiHandler({
          merchantId: MERCHANT,
          generation: () => 1,
          runtimeVersion: "1.0.0",
          sessions,
          allowedOrigins: [ORIGIN],
          ...(configured
            ? { deploymentConfigExport: { artifactRoot: dir, ownerActorId: OWNER, audit } }
            : {}),
          listPending: () => [],
          mintCandidateConfirmation: () => "",
          executeDecision: async () => {},
          drafts: new MerchantImportDraftStore({ db }),
          operations: new MerchantManagementOperationStore({ db }),
          serviceState: new MutableServiceState("OPERATING"),
          readiness,
        }),
      }),
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("test server did not bind");
    base = `http://127.0.0.1:${address.port}`;
  }

  async function login(principalId = OWNER) {
    const sessionId = sessions.createSession({ principalId, merchantId: MERCHANT }).sessionId;
    const cookie = `${ADMIN_SESSION_COOKIE}=${sessionId}`;
    const result = await fetch(base + "/merchant/api/session", { headers: { cookie } });
    expect(result.status).toBe(200);
    const { csrf_token: csrf } = (await result.json()) as { csrf_token: string };
    return { sessionId, cookie, csrf };
  }

  function postExport(session: { cookie: string; csrf: string }, body: object = {}, headers: Record<string, string> = {}) {
    return fetch(base + "/merchant/api/v1/deployment-config/export", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: session.cookie,
        "x-csrf-token": session.csrf,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  it("未配置时路由与状态字段均不出现", async () => {
    await listen(false);
    const { cookie } = await login();
    const status = await fetch(base + "/merchant/api/v1/runtime/status", { headers: { cookie } });
    expect(await status.json()).not.toHaveProperty("deployment_export_available");
    const session = await login();
    expect((await postExport(session)).status).toBe(404);
  });

  it("直接管理员导出成功，审计只含摘要不含文件内容", async () => {
    writeArtifact(dir);
    await listen(true);
    const session = await login();
    const status = await fetch(base + "/merchant/api/v1/runtime/status", { headers: { cookie: session.cookie } });
    expect(await status.json()).toHaveProperty("deployment_export_available", true);
    const response = await postExport(session);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { digest: string; files: unknown[]; exported_at: string };
    expect(body.digest).toBe(exportDeploymentConfig(dir).digest);
    expect(body.files).toHaveLength(2);
    expect(typeof body.exported_at).toBe("string");
    expect(audit).toHaveBeenCalledTimes(1);
    const entry = audit.mock.calls[0]![0];
    expect(entry.event).toBe("deployment_config_export");
    expect(entry.actorId).toBe(OWNER);
    expect(entry.digest).toBe(body.digest);
    expect(JSON.stringify(entry)).not.toContain("public_origin");
  });

  it("非直接管理员、匿名与跨站请求被拒绝", async () => {
    writeArtifact(dir);
    await listen(true);
    const gateway = await login(`merchant:${MERCHANT}`);
    const status = await fetch(base + "/merchant/api/v1/runtime/status", { headers: { cookie: gateway.cookie } });
    expect(await status.json()).not.toHaveProperty("deployment_export_available");
    expect((await postExport(gateway)).status).toBe(403);
    expect((await postExport({ cookie: "", csrf: "x" })).status).toBe(401);
    const direct = await login();
    expect((await postExport(direct, {}, { origin: "https://evil.example.test" })).status).toBe(403);
    expect((await postExport(direct, {}, { "x-csrf-token": "wrong" })).status).toBe(403);
    expect(audit).not.toHaveBeenCalled();
  });

  it("方法、空体以外的输入与疑似凭据部署按约定失败", async () => {
    writeArtifact(dir);
    await listen(true);
    const session = await login();
    expect((await fetch(base + "/merchant/api/v1/deployment-config/export", { headers: { cookie: session.cookie } })).status).toBe(405);
    expect((await postExport(session, { confirm: true })).status).toBe(400);
    writeArtifact(dir, JSON.stringify({ client_secret: "abc" }));
    const unsafe = await postExport(session);
    expect(unsafe.status).toBe(409);
    expect(await unsafe.json()).toEqual({ code: "CONFIG_EXPORT_UNSAFE" });
    expect(audit).not.toHaveBeenCalled();
  });
});
