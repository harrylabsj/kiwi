/**
 * Copyright 2026 harrylabsj
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 * http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
/** 已部署实例目录连接入口：认证、CSRF、幂等及凭据投影边界。 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createContext, runInContext } from "node:vm";
import { renderMerchantManagementPage } from "../src/http/merchant-management/page.js";
import { ADMIN_SESSION_COOKIE, MerchantAdminSessions } from "../src/auth/merchant-sessions.js";
import { createMerchantManagementApiHandler } from "../src/http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../src/http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";
import { MerchantConnectError, type AccessDetectionResult } from "../src/cloud/connect-service.js";

const ORIGIN = "https://merchant.example";
const db = new DatabaseSync(":memory:");
const sessions = new MerchantAdminSessions({ db });
let server: Server;
let base: string;
let beginCalls = 0;
let failBegin = false;
let missingShareLink = false;
let publicConsentCalls = 0;
let summaryErrorCode: string | undefined;
  let summaryStage: string | undefined = "authorize";
let publicationCalls = 0;
let buyerMessages = 0;
let publicationFail = false;
const accessState = {
  configured: false,
  status: "none",
  configVersion: 0,
  provider: null as string | null,
  adapterVersion: null as string | null,
  authMode: null as string | null,
  updatedAt: null as string | null,
};
let submittedLink = "";
let submittedConsent = "";
let accessMode: "auto" | "share_code" | "no_share_code" = "auto";
let accessModeCalls = 0;
let detectCalls = 0;
let detection: AccessDetectionResult = {
  status: "uncertain",
  code: "network_error",
  checkedAt: "2026-11-11T00:00:00.000Z",
  mode: "auto",
  shareCodeAvailable: false,
  httpStatus: null,
  detail: "公开名片请求未能建立连接。",
  guidance: "单次 401/403、网络错误、重定向或不完整响应都不能判定实例未加白。已保存的分享码不会被删除。",
};
function currentAccess() {
  return {
    ...accessState,
    mode: accessMode,
    modePersisted: true,
    modeInvalid: false,
    detection,
  };
}
const publicationDraft = {
  schema_version: "0.1", draft_id: "flp_test_123456789abc", digest: "sha256:test",
  created_at: "2026-09-30T00:00:00Z", expires_at: "2026-09-30T00:15:00Z", products_digest: "sha256:products",
  binding: { agent_id: "cagt_test", merchant_id: "mkt_test", binding_id: "binding_test", key_id: "key_test", runtime_origin: ORIGIN },
  items: [],
};
beforeAll(async () => {
  server = createServer(createMerchantManagementApiHandler({
    merchantId: "owner-connection-test", generation: () => 1, runtimeVersion: "test",
    sessions, allowedOrigins: [ORIGIN], listPending: () => [],
    mintCandidateConfirmation: () => "unused", executeDecision: async () => {},
    drafts: new MerchantImportDraftStore({ db }), operations: new MerchantManagementOperationStore({ db }),
    serviceState: new MutableServiceState("OPERATING"),
    readiness: async () => ({ ready: false, checks: {} }),
    fileListingPublication: {
      checkBuyer: async (_draftId, sku, send) => {
        if (send) buyerMessages += 1;
        return { sku, listing_id: "listing_test", checked_at: "2026-09-30T00:00:00Z",
          search: "found", inquiry: send ? "received" : "not_sent" };
      },
      preview: async () => publicationDraft,
      previewChanges: async () => ({ draft: publicationDraft, missing_categories: [], skipped_inactive: [] }),
      getDraft: async () => ({ found: true, draft: publicationDraft, receipts: [] }),
      reconcile: async (id, digest, actor) => {
        expect([id, digest, actor]).toEqual([publicationDraft.draft_id, publicationDraft.digest, "actor-owner"]);
        return { found: true, draft: publicationDraft, receipts: [] };
      },
      listPublished: async () => ({ results: [{ sku: "SKU1", listing_id: "listing_test", publication_state: "ACTIVE" }] }),
      commit: async () => {
        publicationCalls += 1;
        if (publicationFail) throw new Error("upstream URL contains MUST_NOT_LEAK");
        return { draft_id: publicationDraft.draft_id, digest: publicationDraft.digest, status: "succeeded", succeeded: 1, failed: 0, pending: 0,
          results: [{ sku: "SKU1", status: "succeeded", listing_id: "listing_test" }] };
      },
    },
    catalogConnection: {
      ownerProof: (id, nonce) => id === "enr_test" && nonce === "challenge" ? "proof" : null,
      getSummary: async () => ({ status: "preparing", published: false, stage: summaryStage,
        device_code: "MUST_NOT_LEAK", user_code: "SAMPLE-CODE",
        ...(summaryErrorCode !== undefined ? { errorCode: summaryErrorCode } : {}),
      }),
      getPairing: async () => ({ user_code: "SAMPLE-CODE", verification_uri: "https://catalog.example/portal/connect/enr_123456789012345678901234", expires_at: "2030-01-01T00:00:00Z", grant: "MUST_NOT_LEAK" }),
      begin: async () => { beginCalls += 1; if (missingShareLink) throw new MerchantConnectError("ACCESS_SHARE_LINK_REQUIRED", "safe"); if (failBegin) throw new Error("MUST_NOT_LEAK"); },
      getAccess: async () => currentAccess(),
      setAccessMode: async (mode: "auto" | "share_code" | "no_share_code") => {
        accessModeCalls += 1;
        accessMode = mode;
        return currentAccess();
      },
      detectAccess: async () => {
        detectCalls += 1;
        return detection;
      },
      readBoundAccount: async () => "owner@example.test",
      readPublicInquiryConsent: async () => ({ granted: false, policyActive: false, localEnabled: false, termsVersion: "open-inquiry-v1" }),
      setPublicInquiryConsent: async (granted: boolean) => {
        publicConsentCalls += 1;
        return { granted, policyActive: granted, localEnabled: granted, termsVersion: "open-inquiry-v1" };
      },
      refreshAccess: async () => currentAccess(),
      submitAccessShareLink: async (link: string, consentTermsVersion: string) => {
        submittedLink = link;
        submittedConsent = consentTermsVersion;
        if (link.includes("evil")) {
          throw Object.assign(new Error("分享链接指向的不是本实例的公网入口"), { code: "ORIGIN_MISMATCH" });
        }
        if (link.includes("denied")) {
          throw Object.assign(new Error("Catalog 拒绝了访问配置，请确认绑定仍有效后重试"), { code: "ACCESS_REJECTED" });
        }
        return currentAccess();
      },
      revokeAccess: async () => currentAccess(),
    },
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});
async function login(role: "owner" | "operator" = "owner") {
  const { sessionId } = sessions.createSession({ principalId: `actor-${role}`, merchantId: "owner-connection-test", role });
  const cookie = `${ADMIN_SESSION_COOKIE}=${sessionId}`;
  const response = await fetch(base + "/merchant/api/session", { headers: { cookie } });
  const session = await response.json() as { csrf_token: string };
  return { cookie, csrf: session.csrf_token };
}
async function begin(auth: Awaited<ReturnType<typeof login>>, key: string, guards = true) {
  return fetch(base + "/merchant/api/v1/catalog/connect/begin", {
    method: "POST",
    headers: { cookie: auth.cookie, "content-type": "application/json", ...(guards ? { origin: ORIGIN, "x-csrf-token": auth.csrf } : {}) },
    body: JSON.stringify({ idempotency_key: key }),
  });
}

/**
 * 提取页面内联脚本正文。结束标签必须**完整匹配**（允许 `</script >`、大小写变体），
 * 不使用只认小写精确 `</script>` 的正则——后者会被 CodeQL `js/bad-tag-filter`
 * 判为不完整标签过滤（main 上 alert #32）。本文件所有脚本提取统一走这里。
 */
function inlineScriptBodies(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].map((match) => match[1] ?? "");
}

describe("runtime Catalog connection API", () => {
  it("店主快速确认与买家测试需要同源写权限，搜索不会触发询价", async () => {
    const owner = await login();
    const operator = await login("operator");
    const proof = "/catalog/connect/owner-proof";
    const check = "/products/publication-drafts/" + publicationDraft.draft_id + "/buyer-check";
    const post = (auth: typeof owner, path: string, body: unknown, guards = true) =>
      fetch(base + "/merchant/api/v1" + path, {
        method: "POST", body: JSON.stringify(body),
        headers: { cookie: auth.cookie, "content-type": "application/json",
          ...(guards ? { origin: ORIGIN, "x-csrf-token": auth.csrf } : {}) },
      });
    const challenge = { enrollment_id: "enr_test", challenge: "challenge" };
    const test = { sku: "SKU1", confirm_test_inquiry: true };
    for (const [path, body] of [[proof, challenge], ["/catalog/connect/instance-proof", {nonce:"a".repeat(64)}], [check, test]] as const) {
      expect((await post(operator, path, body)).status).toBe(403);
      expect((await post(owner, path, body, false)).status).toBe(403);
    }
    expect((await post(owner, "/catalog/connect/instance-proof", {nonce:"short"})).status).toBe(422);
    expect(await (await post(owner, proof, challenge)).json()).toEqual({ proof: "proof" });
    expect((await post(owner, proof, { ...challenge, enrollment_id: "enr_wrong" })).status).toBe(409);
    expect((await post(owner, check, { sku: "SKU1" })).status).toBe(200);
    expect(buyerMessages).toBe(0);
    expect((await post(owner, check, test)).status).toBe(200);
    expect(buyerMessages).toBe(1);
  });

  it("product publication requires owner, CSRF and explicit confirmation; reads and preview cannot publish", async () => {
    const owner = await login();
    const operator = await login("operator");
    const post = (auth: typeof owner, path: string, body: unknown, guards = true) => fetch(base + "/merchant/api/v1" + path, {
      method: "POST", headers: { cookie: auth.cookie, "content-type": "application/json", ...(guards ? { origin: ORIGIN, "x-csrf-token": auth.csrf } : {}) }, body: JSON.stringify(body),
    });
    const draftPath = "/products/publication-drafts/" + publicationDraft.draft_id;
    const commitPath = draftPath + "/commit";
    const confirmation = { expected_digest: publicationDraft.digest, confirm_publication: true };
    const before = publicationCalls;
    expect((await fetch(base + "/merchant/api/v1" + draftPath)).status).toBe(401);
    expect((await fetch(base + "/merchant/api/v1" + draftPath, { headers: { cookie: operator.cookie } })).status).toBe(403);
    expect((await fetch(base + "/merchant/api/v1" + draftPath, { headers: { cookie: owner.cookie } })).status).toBe(200);
    expect((await post(owner, "/products/publication-drafts", { selections: [{ sku: "SKU1", category: "验收测试" }] })).status).toBe(200);
    const changes = await post(owner, "/products/publication-drafts", { changes_only: true, selections: [] });
    expect(changes.status).toBe(200);
    expect(await changes.json()).toEqual({ draft: publicationDraft, missing_categories: [], skipped_inactive: [] });
    expect((await post(owner, "/products/publication-drafts", { selections: [{ sku: "SKU1", category: "验收测试", merchant_id: "evil" }] })).status).toBe(422);
    const repair = { sku: "SKU1", category: "验收测试", repair_quarantine: true };
    expect((await post(owner, "/products/publication-drafts", { selections: [repair] })).status).toBe(200);
    expect((await post(owner, "/products/publication-drafts", { selections: [repair], changes_only: true })).status).toBe(422);
    expect((await post(owner, "/products/publication-drafts", { selections: [repair, repair] })).status).toBe(422);
    const reconcile = draftPath + "/reconcile";
    const expected = { expected_digest: publicationDraft.digest };
    expect((await post(operator, reconcile, expected)).status).toBe(403);
    expect((await post(owner, reconcile, expected, false)).status).toBe(403);
    expect((await post(owner, reconcile, confirmation)).status).toBe(422);
    expect((await post(owner, reconcile, expected)).status).toBe(200);
    expect((await post(owner, commitPath, confirmation, false)).status).toBe(403);
    expect((await post(operator, commitPath, confirmation)).status).toBe(403);
    expect((await post(owner, commitPath, { expected_digest: publicationDraft.digest })).status).toBe(422);
    expect(publicationCalls).toBe(before);
    expect((await post(owner, commitPath, confirmation)).status).toBe(200);
    expect(publicationCalls).toBe(before + 1);
    publicationFail = true;
    try {
      const result = await post(owner, commitPath, confirmation);
      expect(result.status).toBe(503);
      expect(await result.text()).not.toContain("MUST_NOT_LEAK");
    } finally { publicationFail = false; }
  });
  it("returns published product status only to the owner", async () => {
    const owner = await login();
    const operator = await login("operator");
    const path = base + "/merchant/api/v1/products/publication-status";
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { cookie: operator.cookie } })).status).toBe(403);
    const result = await fetch(path, { headers: { cookie: owner.cookie } });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(await result.json()).toEqual({
      results: [{ sku: "SKU1", listing_id: "listing_test", publication_state: "ACTIVE" }],
    });
  });
  it("returns the bound account only to the owner and disables caching", async () => {
    const owner = await login();
    const operator = await login("operator");
    const path = base + "/merchant/api/v1/catalog/bound-account";
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { cookie: operator.cookie } })).status).toBe(403);
    const result = await fetch(path, { headers: { cookie: owner.cookie } });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(await result.json()).toEqual({ email: "owner@example.test" });
  });

  it("requires an owner session for summary and pairing", async () => {
    const operator = await login("operator");
    for (const path of ["/catalog/connect", "/catalog/connect/pairing", "/catalog/connect/reference"]) {
      expect((await fetch(base + "/merchant/api/v1" + path)).status).toBe(401);
      expect((await fetch(base + "/merchant/api/v1" + path, { headers: { cookie: operator.cookie } })).status).toBe(403);
    }
  });
  it("an enabled direct connection cannot be raced by opening the legacy deployment wizard", async () => {
    const owner = await login();
    const response = await fetch(base + "/merchant/api/onboarding/intents", {
      method: "POST", headers: { cookie: owner.cookie, origin: ORIGIN, "x-csrf-token": owner.csrf, "content-type": "application/json" },
      body: JSON.stringify({ intent_id: "racing-wizard", version_digest: "sha256:test", idempotency_key: "racing-wizard" }),
    });
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("不能同时启动旧部署向导");
  });
  it("rendered product publication page commits only after the merchant confirms the preview", async () => {
    const elements: Record<string, { value: string; innerHTML: string; textContent: string; className: string; style: { display: string } }> = {};
    const requests: Array<{ path: string; body: unknown }> = [];
    const draft = { ...publicationDraft, expires_at: new Date(Date.now() + 900_000).toISOString(), items: [{ sku: "SKU1", listing: { title: "<验收商品>", category: "验收测试" } }] };
    const category = { value: "验收测试", defaultValue: "", disabled: false };
    const selectionRow = {
      getAttribute: (name: string) => (name === "data-sku" ? "SKU1" : null),
      querySelector: (selector: string) =>
        selector.includes("pub-category") ? category : null,
    };
    const context = createContext({
      setTimeout: () => 0, clearTimeout: () => {},
      URL, Date, Math,
      document: {
        querySelectorAll: (selector: string) => (selector === "#pub-rows tr" ? [selectionRow] : []),
        getElementById: (id: string) => elements[id] ??= { value: "", innerHTML: "", textContent: "", className: "", style: { display: "" } },
      },
      fetch: async (path: string, init?: { body?: unknown }) => {
        if (path === "/merchant/api/session") return Response.json(null);
        requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (path.endsWith("/publication-status")) return Response.json({ results: [] });
        if (path.endsWith("/publication-drafts")) return Response.json({ draft, missing_categories: [] });
        if (path.endsWith("/commit")) return Response.json({ status: "succeeded", succeeded: 1, failed: 0, pending: 0, results: [] });
        return Response.json({ items: [{ sku: "SKU1", title: "商品", status: "active" }] });
      },
    });
    const script = inlineScriptBodies(renderMerchantManagementPage({ productAuthority: "file", catalogConnection: true })).join("\n");
    await runInContext(script!, context);
    runInContext('ROLE = "owner"', context);
    expect(await runInContext('views.products()', context)).toContain("发布商品");
    // 错误码只在 HTML 拼接点转义一次；函数本身返回纯文本。
    const failure = '{ catalogSync: "failed", catalogSyncError: "A<B" }';
    expect(await runInContext(`accessSyncText(${failure})`, context)).toContain("A<B");
    expect(await runInContext(`esc(accessSyncText(${failure}))`, context)).toContain("A&lt;B");
    expect(requests.filter((r) => r.path.includes("publication-drafts"))).toHaveLength(0);
    await runInContext('publishProducts()', context);
    expect(elements["publication-result"]?.innerHTML).toContain("&lt;验收商品&gt;");
    expect(elements["publication-result"]?.innerHTML).toContain("确认发布这批商品");
    expect(requests.filter((r) => r.path.endsWith("/commit"))).toEqual([]);
    await runInContext('commitPublication()', context);
    expect(elements["publication-result"]?.innerHTML).toContain("发布结果");
    expect(requests.filter((r) => r.path.endsWith("/commit"))).toEqual([{ path: "/merchant/api/v1/products/publication-drafts/flp_test_123456789abc/commit", body: { expected_digest: "sha256:test", confirm_publication: true } }]);
  });
  it("summary never exposes pairing or device credentials; pairing has an explicit whitelist", async () => {
    const owner = await login();
    const summary = await (await fetch(base + "/merchant/api/v1/catalog/connect", { headers: { cookie: owner.cookie } })).json();
    expect(summary).toEqual({ status: "preparing", stage: "authorize", published: false, agentId: null, bindingId: null, bindingExpiresAt: null, errorCode: null });
    const reference = await fetch(base + "/merchant/api/v1/catalog/connect/reference", { headers: { cookie: owner.cookie } });
    expect(reference.headers.get("cache-control")).toContain("no-store");
    expect(await reference.json()).toEqual({ enrollment_id: "enr_123456789012345678901234" });
    const pairing = await (await fetch(base + "/merchant/api/v1/catalog/connect/pairing", { headers: { cookie: owner.cookie } })).json();
    expect(pairing).toEqual({ pairing: { user_code: "SAMPLE-CODE", verification_uri: "https://catalog.example/portal/connect/enr_123456789012345678901234", expires_at: "2030-01-01T00:00:00Z" } });
    summaryErrorCode = "upstream body MUST_NOT_LEAK";
    try {
      const rejected = await (await fetch(base + "/merchant/api/v1/catalog/connect", { headers: { cookie: owner.cookie } })).json() as { errorCode: string };
      expect(rejected.errorCode).toBe("CATALOG_CONNECTION_UNAVAILABLE");
      expect(JSON.stringify(rejected)).not.toContain("MUST_NOT_LEAK");
    } finally { summaryErrorCode = undefined; }
    // A15：配对诊断阶段安全码按白名单透传（自有固定词汇，非远端原文）。
    for (const safeCode of ["BIND_REJECTED", "BIND_CLAIM_CARD_URL_MISMATCH", "PAIRING_WINDOW_EXPIRED", "PAIRING_COMMUNICATION_FAILED"]) {
      summaryErrorCode = safeCode;
      try {
        const visible = await (await fetch(base + "/merchant/api/v1/catalog/connect", { headers: { cookie: owner.cookie } })).json() as { errorCode: string };
        expect(visible.errorCode).toBe(safeCode);
      } finally { summaryErrorCode = undefined; }
    }
    // stage 只放行自有固定三值。
    summaryStage = "authorize";
    try {
      const withStage = await (await fetch(base + "/merchant/api/v1/catalog/connect", { headers: { cookie: owner.cookie } })).json() as { stage: string };
      expect(withStage.stage).toBe("authorize");
    } finally { summaryStage = undefined; }
    summaryStage = "pwn";
    const stageFiltered = await (await fetch(base + "/merchant/api/v1/catalog/connect", { headers: { cookie: owner.cookie } })).json() as { stage: string | null };
    expect(stageFiltered.stage).toBeNull();
    // 其余两个合法 stage 值同样放行（A20/D2：三值白名单完整锁定）。
    for (const legalStage of ["prepare", "publish"]) {
      summaryStage = legalStage;
      const ok = await (await fetch(base + "/merchant/api/v1/catalog/connect", { headers: { cookie: owner.cookie } })).json() as { stage: string };
      expect(ok.stage).toBe(legalStage);
    }
    summaryStage = undefined;
  });
  it("begin requires CSRF and owner; replay never creates another enrollment", async () => {
    const owner = await login();
    const operator = await login("operator");
    expect((await begin(owner, "missing-guards", false)).status).toBe(403);
    expect((await begin(operator, "operator-begin")).status).toBe(403);
    const before = beginCalls;
    const first = await begin(owner, "same-begin");
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(await (await begin(owner, "same-begin")).json()).toEqual(receipt);
    expect(beginCalls - before).toBe(1);
  });
  it("开放询价授权仅限 owner、要求 CSRF 与明确条款", async () => {
    const owner = await login();
    const operator = await login("operator");
    const path = "/catalog/public-inquiry/consent";
    const body = { granted: true, terms_version: "open-inquiry-v1" };
    const call = (auth: typeof owner, value: unknown, guards = true) => fetch(base + "/merchant/api/v1" + path, {
      method: "POST", headers: { cookie: auth.cookie, "content-type": "application/json",
        ...(guards ? { origin: ORIGIN, "x-csrf-token": auth.csrf } : {}) }, body: JSON.stringify(value),
    });
    const before = publicConsentCalls;
    expect((await call(owner, body, false)).status).toBe(403);
    expect((await call(operator, body)).status).toBe(403);
    expect((await call(owner, { granted: true })).status).toBe(422);
    expect(publicConsentCalls).toBe(before);
    const response = await call(owner, body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ consent: { granted: true, localEnabled: true } });
    expect(publicConsentCalls).toBe(before + 1);
  });
  it("uncertain external outcome is retained, without leaking the error or blindly retrying", async () => {
    const owner = await login();
    failBegin = true;
    try {
      const before = beginCalls;
      const response = await begin(owner, "uncertain-begin");
      expect(response.status).toBe(202);
      const receipt = await response.json() as { status: string };
      expect(receipt.status).toBe("unknown");
      expect(JSON.stringify(receipt)).not.toContain("MUST_NOT_LEAK");
      expect(await (await begin(owner, "uncertain-begin")).json()).toEqual(receipt);
      expect(beginCalls - before).toBe(1);
    } finally { failBegin = false; }
  });
  it("缺少分享链接是确定的前置失败，同一操作键可在补充后安全重试", async () => {
    const owner = await login();
    missingShareLink = true;
    try {
      const before = beginCalls;
      const response = await begin(owner, "need-share-then-retry");
      expect([400, 422]).toContain(response.status);
      expect(await response.text()).toContain("请先提交并授权本实例的 WorkBuddy 分享链接");
      missingShareLink = false;
      expect((await begin(owner, "need-share-then-retry")).status).toBe(200);
      expect(beginCalls - before).toBe(2);
    } finally { missingShareLink = false; }
  });
  it("loads pairing automatically only for owners awaiting confirmation and rejects credential-bearing links", async () => {
    let pairingReads = 0;
    let status = "awaiting_confirmation";
    let verificationUri = "https://user:example@catalog.example/portal/connect/test";
    const elements: Record<string, {
      innerHTML: string; textContent: string; className: string; style: { display: string };
      setAttribute: () => void; querySelectorAll: () => unknown[];
    }> = {};
    const context = createContext({
      setTimeout: () => 0, clearTimeout: () => {},
      URL,
      document: {
        querySelectorAll: () => [],
        getElementById: (id: string) => elements[id] ??= {
          innerHTML: "", textContent: "", className: "", style: { display: "" },
          setAttribute: () => {}, querySelectorAll: () => [],
        },
      },
      fetch: async (requestPath: string) => {
        if (requestPath === "/merchant/api/session") return new Response("null");
        if (requestPath.endsWith("/runtime/status")) {
          return Response.json({ service_state: "OPERATING", capabilities: {} });
        }
        if (requestPath.endsWith("/pairing")) {
          pairingReads += 1;
          return Response.json({ pairing: { user_code: "<SAMPLE-CODE>", verification_uri: verificationUri, expires_at: "2030-01-01" } });
        }
        return Response.json({ status, published: false });
      },
    });
    for (const script of inlineScriptBodies(renderMerchantManagementPage({ catalogConnection: true }))) {
      await runInContext(script, context);
    }
    const refreshPage = async () => {
      runInContext("refresh()", context);
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    runInContext('ROLE = "operator"', context);
    await refreshPage();
    expect(elements["view"]?.innerHTML).not.toContain('id="catalog-pairing"');
    expect(pairingReads).toBe(0);

    status = "idle";
    runInContext('ROLE = "owner"', context);
    await refreshPage();
    expect(elements["view"]?.innerHTML).toContain(">发布名片</button>");
    expect(elements["view"]?.innerHTML).not.toContain('id="catalog-pairing"');
    expect(pairingReads).toBe(0);

    status = "awaiting_confirmation";
    await refreshPage();
    expect(elements["view"]?.innerHTML).toContain('id="catalog-pairing"');
    expect(elements["view"]?.innerHTML).not.toContain("SAMPLE-CODE");
    expect(elements["catalog-pairing"]?.innerHTML).toBe("");
    expect(elements["catalog-pairing"]?.textContent).toContain("无法读取配对信息");
    expect(pairingReads).toBe(1);

    verificationUri = "https://catalog.example/portal/connect/test";
    await refreshPage();
    expect(elements["catalog-pairing"]?.innerHTML).toContain("&lt;SAMPLE-CODE&gt;");
    expect(elements["catalog-pairing"]?.innerHTML).toContain('rel="noopener noreferrer"');
    expect(pairingReads).toBe(2);
  });

  it("连接卡透出稳定错误码与固定可重试文案（A15 诊断呈现面）", async () => {
    await login();
    summaryErrorCode = "PAIRING_WINDOW_EXPIRED";
    try {
      const elements: Record<string, { innerHTML: string; textContent: string; className: string; style: { display: string } }> = {};
      const context = createContext({
        setTimeout: () => 0, clearTimeout: () => {},
        document: { querySelectorAll: () => [], getElementById: (id: string) => elements[id] ??= { innerHTML: "", textContent: "", className: "", style: { display: "" } } },
        fetch: async (requestPath: string) => {
          if (requestPath === "/merchant/api/session") return new Response("null");
          if (requestPath.endsWith("/pairing")) return Response.json({ pairing: null });
          return Response.json({ status: "expired", published: false, errorCode: "PAIRING_WINDOW_EXPIRED" });
        },
      });
      const script = inlineScriptBodies(renderMerchantManagementPage({ productAuthority: "file", catalogConnection: true }))[0];
      await runInContext(script!, context);
      runInContext('ROLE = "owner"', context);
      const panel = await runInContext('appendCatalogSetup("")', context) as string;
      expect(panel).toContain("授权已过期，请重新发起");
      expect(panel).toContain("[PAIRING_WINDOW_EXPIRED]");
      expect(panel).toContain("上次授权已过期：请重新发起，并在 10 分钟内到Kiwi网关完成确认");
      expect(panel).not.toContain("MUST_NOT_LEAK");
    } finally { summaryErrorCode = undefined; }
  });
  it("inline script extraction matches complete end tags case-insensitively (CodeQL js/bad-tag-filter regression)", () => {
    // 大小写变体 + 带属性的完整结束标签（`</SCRIPT >`）都必须完整提取正文，
    // 断言提取结果可用（而非仅仅"能编译"）。
    const html = '<SCRIPT type="text/javascript" data-x="1">var marker = "<script>kept";</SCRIPT >'
      + "<script>second()</script>";
    expect(inlineScriptBodies(html)).toEqual(['var marker = "<script>kept";', "second()"]);
    expect(inlineScriptBodies("<p>no script here</p>")).toEqual([]);
    const rendered = inlineScriptBodies(renderMerchantManagementPage({ productAuthority: "file", catalogConnection: true }));
    expect(rendered.join("\n")).toContain("appendCatalogSetup");
  });
});

/**
 * WorkBuddy 访问配置（M-03/M-04）：只回脱敏摘要，分享码与链接永不回显。
 */
describe("catalog access configuration API", () => {
  it("GET /merchant/api/v1/catalog/access returns the redacted summary", async () => {
    const auth = await login();
    const response = await fetch(base + "/merchant/api/v1/catalog/access", {
      headers: { cookie: auth.cookie },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { access: typeof accessState };
    expect(body.access).toMatchObject({ status: "none", configVersion: 0 });
    expect(JSON.stringify(body)).not.toContain("sharecode");
  });

  it("POST share-link forwards the pasted link but never echoes it", async () => {
    const auth = await login();
    submittedLink = "";
    const link = "https://pilot.example.app.workbuddy.host/a2a?sharecode=SECRET-CODE";
    const response = await fetch(base + "/merchant/api/v1/catalog/access/share-link", {
      method: "POST",
      headers: {
        cookie: auth.cookie,
        "content-type": "application/json",
        origin: ORIGIN,
        "x-csrf-token": auth.csrf,
      },
      body: JSON.stringify({ link, consent_terms_version: "workbuddy-share-v1-2026-10-27" }),
    });
    expect(response.status).toBe(200);
    expect(submittedLink).toBe(link);
    expect(submittedConsent).toBe("workbuddy-share-v1-2026-10-27");
    const text = await response.text();
    expect(text).not.toContain("SECRET-CODE");
    expect(text).not.toContain(link);
  });

  it("maps a share-link origin mismatch to a validation problem without leaking the link", async () => {
    const auth = await login();
    const response = await fetch(base + "/merchant/api/v1/catalog/access/share-link", {
      method: "POST",
      headers: {
        cookie: auth.cookie,
        "content-type": "application/json",
        origin: ORIGIN,
        "x-csrf-token": auth.csrf,
      },
      body: JSON.stringify({
        link: "https://evil.example/a2a?sharecode=SECRET-CODE",
        consent_terms_version: "workbuddy-share-v1-2026-10-27",
      }),
    });
    expect(response.status).toBe(422);
    const text = await response.text();
    expect(text).not.toContain("SECRET-CODE");
  });

  it("rejects unknown fields instead of guessing", async () => {
    const auth = await login();
    const response = await fetch(base + "/merchant/api/v1/catalog/access/share-link", {
      method: "POST",
      headers: {
        cookie: auth.cookie,
        "content-type": "application/json",
        origin: ORIGIN,
        "x-csrf-token": auth.csrf,
      },
      body: JSON.stringify({
        link: "https://x.example/a2a?sharecode=a",
        sharecode: "a",
        consent_terms_version: "workbuddy-share-v1-2026-10-27",
      }),
    });
    expect(response.status).toBe(422);
  });

  it("rejects a submission without the custody consent field", async () => {
    const auth = await login();
    const response = await fetch(base + "/merchant/api/v1/catalog/access/share-link", {
      method: "POST",
      headers: {
        cookie: auth.cookie,
        "content-type": "application/json",
        origin: ORIGIN,
        "x-csrf-token": auth.csrf,
      },
      body: JSON.stringify({ link: "https://x.example/a2a?sharecode=a" }),
    });
    expect(response.status).toBe(422);
  });

  it("requires the write guards (csrf + origin)", async () => {
    const auth = await login();
    const response = await fetch(base + "/merchant/api/v1/catalog/access/revoke", {
      method: "POST",
      headers: { cookie: auth.cookie, "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it("接入方式仅限 owner + CSRF，非法值不落盘，响应不含凭据", async () => {
    const owner = await login();
    const operator = await login("operator");
    const post = (auth: typeof owner, body: unknown, guards = true) => fetch(
      base + "/merchant/api/v1/catalog/access/mode",
      {
        method: "POST",
        headers: {
          cookie: auth.cookie,
          "content-type": "application/json",
          ...(guards ? { origin: ORIGIN, "x-csrf-token": auth.csrf } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    const before = accessModeCalls;
    expect((await post(owner, { mode: "auto" }, false)).status).toBe(403);
    expect((await post(operator, { mode: "auto" })).status).toBe(403);
    expect((await post(owner, { mode: "direct" })).status).toBe(422);
    expect((await post(owner, { mode: "auto", target: "https://evil.example" })).status).toBe(422);
    expect(accessModeCalls).toBe(before);

    const response = await post(owner, { mode: "no_share_code" });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("SECRET-CODE");
    expect(JSON.parse(text)).toMatchObject({ access: { mode: "no_share_code", modePersisted: true } });
    expect(accessModeCalls).toBe(before + 1);
  });

  it("检测只允许 owner + CSRF，目标固定为本实例且请求体不得携带 URL", async () => {
    const owner = await login();
    const operator = await login("operator");
    const post = (auth: typeof owner, body: unknown, guards = true) => fetch(
      base + "/merchant/api/v1/catalog/access/detect",
      {
        method: "POST",
        headers: {
          cookie: auth.cookie,
          "content-type": "application/json",
          ...(guards ? { origin: ORIGIN, "x-csrf-token": auth.csrf } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    const before = detectCalls;
    expect((await post(owner, {}, false)).status).toBe(403);
    expect((await post(operator, {})).status).toBe(403);
    expect((await post(owner, { target: "https://evil.example" })).status).toBe(422);
    expect(detectCalls).toBe(before);

    const response = await post(owner, {});
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const body = await response.json() as { detection: AccessDetectionResult };
    expect(body.detection).toMatchObject({ status: "uncertain", code: "network_error" });
    expect(JSON.stringify(body)).not.toContain("SECRET-CODE");
    expect(detectCalls).toBe(before + 1);
  });
});
