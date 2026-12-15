import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_SESSION_COOKIE, MerchantAdminSessions } from "../src/auth/merchant-sessions.js";
import { createCloudRouter } from "../src/cloud/http-router.js";
import { ManagedUpgradeError } from "../src/cloud/managed-upgrade/ipc.js";
import type { ManagedUpgradeStatus } from "../src/cloud/managed-upgrade/ipc.js";
import {
  openWorkBuddyUpgradeIdentity,
  WORKBUDDY_UPGRADE_CALLBACK_PATH,
} from "../src/cloud/managed-upgrade/workbuddy-identity.js";
import type { WorkBuddyUpgradeIdentity } from "../src/cloud/managed-upgrade/workbuddy-identity.js";
import {
  createMerchantManagementApiHandler,
  type MerchantManagementApiOptions,
} from "../src/http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../src/http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";

const MERCHANT = "test-merchant";
const OWNER = "agent:direct-merchant";
const ORIGIN = "https://merchant.example.test";
const RUNTIME = "/merchant/api/v1/runtime";
const UPGRADE = RUNTIME + "-upgrade";
const BOOTSTRAP = Buffer.alloc(32, 123).toString("base64url");
const OPERATION_ID = "6c3e29cb-73ac-4a42-ae03-8ac3a3dc762a";

describe("merchant workbench managed upgrade HTTP", () => {
  let dir: string;
  let db: DatabaseSync;
  let sessions: MerchantAdminSessions;
  let identity: WorkBuddyUpgradeIdentity;
  let server: Server;
  let base: string;
  let feature: NonNullable<MerchantManagementApiOptions["managedUpgrade"]>;
  let account: string;
  let fetchToken: ReturnType<typeof vi.fn<typeof fetch>>;
  let prepare: ReturnType<typeof vi.fn<(key: string) => Promise<ManagedUpgradeStatus>>>;
  let apply: ReturnType<typeof vi.fn<(id: string) => Promise<ManagedUpgradeStatus>>>;
  let status: ReturnType<typeof vi.fn<(id?: string) => Promise<ManagedUpgradeStatus>>>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kiwi-upgrade-http-"));
    db = new DatabaseSync(":memory:");
    sessions = new MerchantAdminSessions({ db });
    account = "op_workbuddy_a";
    const credentials = join(dir, "credentials.json");
    writeFileSync(
      credentials,
      JSON.stringify({
        clientId: "app_test",
        clientSecret: "example-client-secret",
        pkce: "S256",
        scope: "user.profile.readable",
        bootstrapTokenSha256: createHash("sha256").update(BOOTSTRAP).digest("hex"),
      }),
      { mode: 0o600 },
    );
    fetchToken = vi.fn<typeof fetch>(async () => successfulToken());
    identity = openWorkBuddyUpgradeIdentity({
      directory: join(dir, "identity"),
      origin: ORIGIN,
      env: { KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: credentials },
      fetch: fetchToken,
    })!;

    const operation = {
      id: OPERATION_ID,
      fromVersion: "1.0.0",
      toVersion: "1.0.1",
      createdAt: "2026-12-02T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
    };
    let last: ManagedUpgradeStatus["operation"];
    prepare = vi.fn(async () => {
      last ??= { ...operation, state: "prepared" };
      return { runtimeVersion: "1.0.0", operation: last };
    });
    apply = vi.fn(async (id) => {
      if (last?.id !== id) throw new ManagedUpgradeError("OPERATION_NOT_FOUND");
      last = { ...operation, state: "applying" };
      return { runtimeVersion: "1.0.0", operation: last };
    });
    status = vi.fn(async (id) => {
      if (id !== undefined && id !== last?.id) throw new ManagedUpgradeError("OPERATION_NOT_FOUND");
      return { runtimeVersion: "1.0.0", operation: last };
    });
    feature = { ownerActorId: OWNER, identity, client: { status, prepare, apply } };
  });

  afterEach(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    identity.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function successfulToken() {
    return Response.json({
      access_token: "example-token",
      refresh_token: "example-refresh",
      token_type: "Bearer",
      expires_in: 3600,
      open_id: account,
    });
  }

  async function listen(managedUpgrade?: typeof feature) {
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
          managedUpgrade,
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
    if (address === null || typeof address === "string")
      throw new Error("test server did not bind");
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

  function get(path: string, cookie?: string) {
    return fetch(base + path, { headers: cookie ? { cookie } : undefined, redirect: "manual" });
  }

  function post(
    path: string,
    session: Awaited<ReturnType<typeof login>>,
    data: object,
    origin = ORIGIN,
    csrf = session.csrf,
    entry?: string,
  ) {
    return fetch(base + UPGRADE + path, {
      method: "POST",
      headers: {
        origin,
        cookie: session.cookie,
        "x-csrf-token": csrf,
        ...(entry ? {"x-kiwi-upgrade-entry":entry}:{}),
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    });
  }

  async function authorize(session: Awaited<ReturnType<typeof login>>, token?: string) {
    const response = await post(
      "/workbuddy/authorize",
      session,
      token === undefined ? {} : { bootstrapToken: token },
    );
    expect(response.status).toBe(200);
    const { authorization_url } = (await response.json()) as { authorization_url: string };
    return new URL(authorization_url).searchParams.get("state")!;
  }

  function callback(state: string, cookie: string, code = "oauth-code") {
    const query = new URLSearchParams({ state, code });
    return get(`${WORKBUDDY_UPGRADE_CALLBACK_PATH}?${query}`, cookie);
  }

  it("hides the capability and upgrade routes on ordinary installations", async () => {
    await listen();
    const { cookie } = await login();
    const runtime = await get(RUNTIME + "/status", cookie);
    expect(runtime.status).toBe(200);
    expect(await runtime.json()).not.toHaveProperty("runtime_upgrade_available");
    expect((await get(UPGRADE + "/status", cookie)).status).toBe(404);
    expect((await callback("opaque-value", cookie)).status).toBe(404);
  });

  it("requires the direct owner plus same-origin CSRF for every write", async () => {
    await listen(feature);
    const gateway = await login(`merchant:${MERCHANT}`);
    const direct = await login();
    const runtime = await get(RUNTIME + "/status", gateway.cookie);
    expect(await runtime.json()).not.toHaveProperty("runtime_upgrade_available");
    expect((await get(UPGRADE + "/status", gateway.cookie)).status).toBe(403);
    expect((await get(UPGRADE + "/status")).status).toBe(401);
    expect(
      (await post("/workbuddy/authorize", gateway, { bootstrapToken: BOOTSTRAP })).status,
    ).toBe(403);
    expect(
      (
        await post(
          "/workbuddy/authorize",
          direct,
          { bootstrapToken: BOOTSTRAP },
          "https://attacker.test",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          "/workbuddy/authorize",
          direct,
          { bootstrapToken: BOOTSTRAP },
          ORIGIN,
          gateway.csrf,
        )
      ).status,
    ).toBe(403);
    const absentOrigin = await fetch(base + UPGRADE + "/workbuddy/authorize", {
      method: "POST",
      headers: {
        cookie: direct.cookie,
        "x-csrf-token": direct.csrf,
        "content-type": "application/json",
      },
      body: JSON.stringify({ bootstrapToken: BOOTSTRAP }),
    });
    expect(absentOrigin.status).toBe(403);
    expect((await post("/prepare", direct, { idempotency_key: "first" })).status).toBe(403);
    expect((await post("/apply", direct, { operation_id: OPERATION_ID })).status).toBe(403);
    expect(prepare).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("pins the conversation return path to a one-use owner authorization, never a caller URL",async()=>{
    await listen(feature);
    const owner=await login(),other=await login();
    const session=await get("/merchant/api/session",owner.cookie);
    expect(await session.json()).toMatchObject({can_manage_runtime_upgrade:true});
    const gateway=await login("merchant:"+MERCHANT);
    expect(await (await get("/merchant/api/session",gateway.cookie)).json()).not.toHaveProperty("can_manage_runtime_upgrade");
    const route="/workbuddy/authorize";
    const begin=(flag:string)=>post(route,owner,{bootstrapToken:BOOTSTRAP},ORIGIN,owner.csrf,flag);
    expect((await begin("https://wrong.test")).status).toBe(400);
    expect((await post(route,owner,{bootstrapToken:BOOTSTRAP,next:"/merchant/"})).status).toBe(400);
    const response=await begin("conversation");
    expect(response.status).toBe(200);
    const {authorization_url}=await response.json() as {authorization_url:string};
    const state=new URL(authorization_url).searchParams.get("state")!;
    expect(authorization_url).not.toContain("trusted/upgrade");
    expect((await callback(state,other.cookie)).status).toBe(403);
    expect((await get(WORKBUDDY_UPGRADE_CALLBACK_PATH+"?state="+state+"&code=x&next=/merchant/",owner.cookie)).status).toBe(400);
    const back=await callback(state,owner.cookie);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/merchant/trusted/upgrade");
    expect((await callback(state,owner.cookie)).status).toBe(403);
    expect(prepare).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it.each(["UPGRADE_DIALOG_PENDING", "UPGRADE_DIALOG_STATE_UNVERIFIED",
    "UPGRADE_PUBLICATION_PENDING", "UPGRADE_PUBLICATION_STATE_UNVERIFIED",
    "UPGRADE_DEVICE_AUTHORITY_UNVERIFIED", "UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED"])(
    "保留买家会话、商品发布和审批设备检查的状态码 %s，查询原操作仍是已准备", async (code) => {
      await listen(feature);
      const owner = await login();
      expect((await callback(await authorize(owner, BOOTSTRAP), owner.cookie)).status).toBe(303);
      expect((await post("/prepare",owner,{idempotency_key:"original"})).status).toBe(200);
      apply.mockRejectedValueOnce(new ManagedUpgradeError(code));
      const held = await post("/apply", owner, {operation_id:OPERATION_ID});
      expect(held.status).toBe(409);
      expect(await held.json()).toEqual({code});
      const state = await get(UPGRADE + `/status?operation_id=${OPERATION_ID}`, owner.cookie);
      expect(await state.json()).toMatchObject({operation:{id:OPERATION_ID,state:"prepared"}});
    },
  );

  it("binds the owner, verifies subsequent sessions, and delegates idempotent prepare and apply", async () => {
    await listen(feature);
    const a = await login();
    const b = await login();
    const runtime = await get(RUNTIME + "/status", a.cookie);
    expect(await runtime.json()).toHaveProperty("runtime_upgrade_available", true);
    expect(await (await get(UPGRADE + "/status", a.cookie)).json()).toEqual({
      runtimeVersion: "1.0.0",
      verified: false,
      needs_bootstrap: true,
    });
    const bindingState = await authorize(a, BOOTSTRAP);
    expect((await callback(bindingState, b.cookie)).status).toBe(403);
    const binding = await callback(bindingState, a.cookie);
    expect(binding.status).toBe(303);
    expect(binding.headers.get("location")).toBe("/merchant/");
    expect(binding.headers.get("referrer-policy")).toBe("no-referrer");
    expect(binding.headers.get("cache-control")).toBe("no-store");
    expect((await callback(bindingState, a.cookie)).status).toBe(403);

    expect(await (await get(UPGRADE + "/status", b.cookie)).json()).toEqual({
      runtimeVersion: "1.0.0",
      verified: false,
      needs_bootstrap: false,
    });
    account = "op_workbuddy_other";
    const wrong = await callback(await authorize(b), b.cookie, "private-code");
    expect(wrong.status).toBe(403);
    expect(await wrong.text()).toBe('{"code":"account_mismatch"}');
    expect((await post("/prepare", b, { idempotency_key: "one" })).status).toBe(403);

    account = "op_workbuddy_a";
    expect((await callback(await authorize(b), b.cookie)).status).toBe(303);
    const rejected = await post("/prepare", b, {
      idempotency_key: "one",
      "private-field-marker": "sensitive",
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toBe('{"code":"invalid_input"}');
    const statusDuplicateQuery = await get(
      UPGRADE + `/status?operation_id=${OPERATION_ID}&operation_id=${OPERATION_ID}`,
      b.cookie,
    );
    expect(statusDuplicateQuery.status).toBe(400);
    expect((await get(UPGRADE + `/status?operation_id=${OPERATION_ID}`, b.cookie)).status).toBe(
      404,
    );

    const p1 = await post("/prepare", b, { idempotency_key: "one" });
    const p2 = await post("/prepare", b, { idempotency_key: "one" });
    expect(p1.status).toBe(200);
    expect(await p1.json()).toEqual(await p2.json());
    expect(prepare.mock.calls).toEqual([["one"], ["one"]]);

    const a1 = await post("/apply", b, { operation_id: OPERATION_ID });
    const a2 = await post("/apply", b, { operation_id: OPERATION_ID });
    expect(a1.status).toBe(200);
    expect(await a1.json()).toEqual(await a2.json());
    expect(apply.mock.calls).toEqual([[OPERATION_ID], [OPERATION_ID]]);
    const progress = await get(UPGRADE + `/status?operation_id=${OPERATION_ID}`, b.cookie);
    expect(await progress.json()).toMatchObject({
      runtimeVersion: "1.0.0",
      verified: true,
      needs_bootstrap: false,
      operation: { id: OPERATION_ID, state: "applying" },
    });
  });

  it("rejects initial binding when the owner is revoked during token exchange", async () => {
    await listen(feature);
    const a = await login();
    const state = await authorize(a, BOOTSTRAP);
    fetchToken.mockImplementationOnce(async () => {
      sessions.revoke(a.sessionId);
      return successfulToken();
    });
    expect((await callback(state, a.cookie)).status).toBe(401);
    const b = await login();
    expect(await (await get(UPGRADE + "/status", b.cookie)).json()).toMatchObject({
      needs_bootstrap: true,
      verified: false,
    });
  });
});
