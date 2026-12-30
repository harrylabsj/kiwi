import { singleSheetXlsx } from "../src/fs/office-xml.js";
import { inspectOpeningWorkbook } from "../src/workbuddy-adapter/publish-excel.js";
import { createHash, generateKeyPairSync } from "node:crypto";
import {
  challengeSubject,
  signBindingChallenge,
  type BindingChallenge,
} from "../src/cloud/binding/proofs.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Server } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MerchantOAuthServer, MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { buildBindingClaims } from "../src/trust/binding/claims.js";
import { publicKeyThumbprint } from "../src/trust/binding/thumbprint.js";
import { signCompactJws } from "../src/trust/identity/jws.js";
import { CloudCardSource } from "../src/discovery/catalog-source/cloud-card.js";
import { OFFICIAL_CATALOG_ORIGIN as catalog } from "../src/discovery/catalog-source/official-catalog-trust.js";
import { RECOVERY_GATEWAY as gateway } from "../src/workbuddy-adapter/oauth.js";
import * as ownerBrowser from "../src/workbuddy-adapter/owner-browser.js";
import * as trust from "../src/discovery/catalog-source/official-catalog-trust.js";
import { catalogFinding, findStore } from "../src/workbuddy-adapter/find-store.js";
import { createRecoveryFlow } from "../src/workbuddy-adapter/recovery.js";
import { ownerStoreAction, runWorkbuddyAdapterCli, runOwnerCommand, startSetupServer } from "../src/workbuddy-adapter/cli.js";
import { withStoreOwner } from "../src/workbuddy-adapter/store-owner.js";
import { FixedInstanceMcpClient } from "../src/workbuddy-adapter/mcp-client.js";
import { AdapterTokenStore } from "../src/workbuddy-adapter/token-store.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { recoveryAccess } from "../src/workbuddy-adapter/opening-link.js";
import { storeBindingReference } from "../src/cloud/store-binding-reference.js";

const shop = "https://shop-test.app.workbuddy.host",
  merchant = "mkt_shop",
  agent = "cagt_test";
const platformOwner = {appId:"fixture",
  signOperation:async()=>["sha256:"+"a".repeat(64),"fixture",Date.now()+30000,"b".repeat(64),"c".repeat(128)].join("."),
  scope:"sha256:"+"a".repeat(64), origin:shop, merchantId:merchant, openingRef:"sha256:"+"b".repeat(64)};
const asOwner = (args:string[]) => runOwnerCommand(args, async () => platformOwner, () => dir);
const issuer = generateKeyPairSync("ed25519");
const signer = { keyid: "test-only", algorithm: "ed25519" as const, privateKey: issuer.privateKey };
const runtimeKey = generateKeyPairSync("ed25519");
const runtimeSigner = {
  keyid: shop + "/#key",
  algorithm: "ed25519" as const,
  privateKey: runtimeKey.privateKey,
};
const binding = {
  agentId: agent,
  merchantId: merchant,
  bindingId: "binding_original",
  bindingVersion: 3,
  keyThumbprint: publicKeyThumbprint(runtimeKey.publicKey),
  runtimeOrigin: shop,
  a2aEndpoint: shop + "/a2a",
};
const ref = storeBindingReference(binding);
const owner = { principal_id: "runtime-owner", merchant_id: "runtime-shop", role: "owner" };
let dir: string, databases: DatabaseSync[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kiwi-recovery-"));
  databases = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const db of databases) db.close();
  rmSync(dir, { recursive: true, force: true });
});
function auth(issuer: string, account: boolean) {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const store = new MerchantOAuthStore({ db });
  const oauth = new MerchantOAuthServer({
    store,
    issuer,
    resource: issuer + "/mcp",
    connectorSource: "kiwi-merchant",
    ...(account
      ? { multiMerchant: true }
      : { merchantId: owner.merchant_id, merchantName: "同名店" }),
    scopes: account
      ? ["merchant:read", "catalog:read"]
      : ["merchant:read", "merchant:excel-publish"],
  });
  return { oauth, store, db };
}
function fixture() {
  const account = auth(gateway, true),
    runtime = auth(shop, false);
  const flags = {
    published: true,
    verified: true,
    failRevocation:false,
    state: "recoverable" as string | undefined,
    lookupRef: ref,
    lookupRevision: 5,
    cardRevision: 5,
    agent,
    merchant,
    ref,
    origin: shop,
    expired: false,
    badSignature: false,
    revision: 3,
    localProducts: 2,
    operation: "OPERATING",
    changeAtDispatch: false,
    unsupported: false,
    lostReply: false,
    endpointFault: "",
    failProofAt: 0,
    wrongCardKey: false,
  };
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  const sends: Record<string, unknown>[] = [];
  const approvalTexts: string[] = [];
  let statusReads = 0;
  const challenges: BindingChallenge[] = [];
  let previousProof = "";
  let lookupToken = "",
    storeToken = "";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
    const url = new URL(String(target));
    if (url.hostname === "127.0.0.1") return realFetch(target, init);
    calls.push(url.origin + url.pathname);
    const headers = new Headers(init?.headers);
    expect(init?.redirect).toBe("manual");
    expect(headers.has("x-share-code")).toBe(false);
    if (url.origin === catalog) {
      expect(headers.has("authorization") || headers.has("x-kiwi-authorization")).toBe(false);
      if (url.pathname.endsWith("agent-card.json"))
        return Response.json({
          name: "同名店",
          description: "fixture",
          provider: { organization: "test" },
          version: "1.0.0",
          url: shop,
          securitySchemes: {
            "kiwi-signature": {
              type: "kiwi-http-message-signature",
              algorithm: "ed25519",
              keyid: runtimeSigner.keyid,
              publicKeyPem: (flags.wrongCardKey ? issuer : runtimeKey).publicKey.export({
                format: "pem",
                type: "spki",
              }),
            },
          },
          supportedInterfaces: [
            { url: shop + "/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
          ],
        });
      const claims = buildBindingClaims({
        ...binding,
        bindingVersion: flags.revision,
        keyId: shop + "/#key",
        serviceEpoch: 1,
        workloadRef: "enrollment_original",
        cardUrl: catalog + "/v1/agents/" + agent + "/agent-card.json",
        issuedAt: new Date(Date.now() - (flags.expired ? 600000 : 1000)).toISOString(),
        ttlSeconds: 300,
        issuer: "catalog.kiwi",
      });
      return Response.json({
        claims,
        claims_jws: signCompactJws(
          { ...claims, ...(flags.badSignature ? { merchant_id: "other" } : {}) },
          signer,
        ),
        issuer_kid: signer.keyid,
        issuer_thumbprint: publicKeyThumbprint(issuer.publicKey),
        governance: { publication_state: flags.published ? "ACTIVE" : "PAUSED" },
        card_revision: flags.cardRevision,
        card_etag: "card5",
      });
    }
    if (url.origin !== gateway && url.origin !== shop) throw Error("Unexpected destination");
    const current = url.origin === gateway ? account : runtime;
    const route = url.pathname;
    if (flags.failRevocation && url.origin===gateway && route==="/oauth/revoke")
      return Response.json({error:"unavailable"},{status:503});
    if (url.origin === shop && route === "/control/challenge") {
      expect(init?.credentials).toBe("omit");
      expect(
        headers.has("authorization") ||
          headers.has("x-kiwi-authorization") ||
          headers.has("cookie"),
      ).toBe(false);
      const challenge = JSON.parse(String(init?.body)).challenge as BindingChallenge;
      expect(challenge).toMatchObject({
        purpose: "endpoint",
        agent_id: agent,
        merchant_id: merchant,
        origin: shop,
        path: "/a2a",
        key_thumbprint: binding.keyThumbprint,
        generation: 1,
      });
      challenges.push(challenge);
      const fault =
        !flags.failProofAt || flags.failProofAt === challenges.length ? flags.endpointFault : "";
      const signed = signBindingChallenge(
        challenge,
        fault === "wrong-key"
          ? { ...runtimeSigner, privateKey: issuer.privateKey }
          : fault === "wrong-signer"
            ? { ...runtimeSigner, keyid: "other" }
            : runtimeSigner,
      );
      const proof = {
        proof_jws: fault === "replayed" ? previousProof : signed,
        key_id: runtimeSigner.keyid,
        key_thumbprint: binding.keyThumbprint,
        subject_digest:
          "sha256:" + createHash("sha256").update(challengeSubject(challenge)).digest("hex"),
      };
      previousProof = signed;
      if (fault === "redirect") return Response.redirect(shop + "/wrong", 302);
      if (fault === "offline") throw Error("not reachable");
      if (fault === "gated") return new Response(null, { status: 401 });
      if (fault === "oversize") return Response.json({ ...proof, proof_jws: "x".repeat(9000) });
      if (fault === "digest") return Response.json({ ...proof, subject_digest: "bad" });
      return Response.json(proof);
    }
    if (route === "/mcp") {
      const fromGateway = url.origin === gateway;
      const bearer =
        headers.get(fromGateway ? "authorization" : "x-kiwi-authorization")?.slice(7) ?? "";
      expect(headers.has(fromGateway ? "x-kiwi-authorization" : "authorization")).toBe(false);
      const grant = current.store.getAccessToken(bearer);
      if (!grant) return Response.json({ error: "missing" }, { status: 401 });
      const req = JSON.parse(String(init?.body));
      if (req.method === "tools/list")
        return Response.json({
          result: {
            tools: [
              { name: "kiwi_merchant_store_status" },
              { name: "kiwi_merchant_publish_excel" },
            ],
          },
        });
      if (req.method !== "tools/call") return Response.json({ result: {} });
      if (!fromGateway && req.params.name === "kiwi_merchant_publish_excel") {
        sends.push(req.params.arguments);
        if (flags.lostReply) throw Error("lost");
        return Response.json({
          result: {
            structuredContent: {
              status: "succeeded",
              published: 1,
              operation: "b".repeat(64),
              saved: true,
              rows: [
                {
                  row: 8,
                  status: "succeeded",
                  action: req.params.arguments.update_existing ? "updated" : "added",
                },
              ],
            },
          },
        });
      }
      expect(req.params.arguments).toEqual({});
      if (fromGateway) {
        expect(grant.scope).toEqual(["catalog:read"]);
        expect(req.params.name).toBe("kiwi_catalog_get_service_status");
        lookupToken = bearer;
        const noTarget=flags.state!==undefined && flags.state!=="recoverable";
        return Response.json({
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  listings: { used: noTarget ? 0 : 2 },
                  account: { merchant_id: flags.merchant, email_verified: flags.verified },
                  onboarding: { status: noTarget ? "not_started" : "published" },
                  catalog_store_state: flags.state,
                  card: noTarget ? {origin:"",published:false} : { agent_id: flags.agent, origin: flags.origin, published: true,
                    ...(flags.state===undefined?{}:{binding_ref:flags.lookupRef,card_revision:flags.lookupRevision}) },
                }),
              },
            ],
          },
        });
      }
      expect(req.params.name).toBe("kiwi_merchant_store_status");
      expect(grant.scope).toEqual(["merchant:read", "merchant:excel-publish"]);
      storeToken = bearer;
      statusReads++;
      if (flags.changeAtDispatch && statusReads === 2) flags.revision++;
      return Response.json({
        result: {
          structuredContent: {
            source: "file-product-table",
            binding_ref: flags.ref,
            store_name: "同名店",
            connection: "published",
            card_published: true,
            service_state: flags.operation,
            excel_authorized: true,
            local_products: flags.localProducts,
          },
        },
      });
    }
    const body = () => Object.fromEntries(new URLSearchParams(String(init?.body)));
    const res =
      route === "/.well-known/oauth-authorization-server"
        ? current.oauth.authorizationServerMetadata()
        : route === "/oauth/register"
          ? current.oauth.register(JSON.parse(String(init?.body)))
          : route === "/oauth/token"
            ? current.oauth.token(body())
            : route === "/oauth/revoke"
              ? current.oauth.revoke(body())
              : undefined;
    if (!res) throw Error("Unexpected OAuth request");
    if (
      flags.unsupported &&
      route === "/.well-known/oauth-authorization-server" &&
      url.origin === shop
    )
      return Response.json({
        ...(res.body as Record<string, unknown>),
        kiwi_existing_excel_consent: false,
      });
    return Response.json(res.body ?? {}, { status: res.status });
  });
  const source = new CloudCardSource({
    baseUrl: catalog,
    trust: { resolveIssuerKey: (kid) => (kid === signer.keyid ? issuer.publicKey : undefined) },
  });
  const start = (book?: { file: string; digest: string; update: boolean }) =>
    startSetupServer(dir, undefined, undefined, createRecoveryFlow(source), book);
  async function consent(url: URL, approve = true) {
    const isAccount = url.origin === gateway;
    expect(url.origin).toBe(isAccount ? gateway : shop);
    expect(url.pathname).toBe("/oauth/authorize");
    expect(url.searchParams.get("scope")).toBe(
      isAccount ? "catalog:read" : "merchant:read merchant:excel-publish",
    );
    const server = isAccount ? account.oauth : runtime.oauth;
    const session = isAccount
      ? { principal_id: "account-owner", merchant_id: merchant, role: "owner" }
      : owner;
    const page = server.authorize(Object.fromEntries(url.searchParams), session);
    if (!isAccount) approvalTexts.push(page.html ?? "");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.html ?? "")?.[1];
    expect(csrf).toBeTruthy();
    const decision = server.authorizeSubmit(
      { csrf, decision: approve ? "approve" : "deny" },
      session,
    );
    return new URL(decision.headers!.location!);
  }
  async function run(
    options: {
      deny?: boolean;
      afterLookup?: () => void;
      book?: { file: string; digest: string; update: boolean };
    } = {},
  ) {
    const session = await start(options.book);
    try {
      const first = await fetch(session.link!, { redirect: "manual" });
      expect(first.status).toBe(303);
      const callback = await consent(new URL(first.headers.get("location")!));
      expect(callback.origin).toBe(session.origin);
      expect((await fetch(callback + "&state=bad", { redirect: "manual" })).status).toBe(400);
      const result = await fetch(callback, { redirect: "manual" });
      if (result.status === 303) {
        options.afterLookup?.();
        const storeCallback = await consent(
          new URL(result.headers.get("location")!),
          !options.deny,
        );
        expect(storeCallback.origin).toBe(session.origin);
        await fetch(storeCallback, { redirect: "manual" });
      }
      return await session.completion;
    } finally {
      await session.close();
    }
  }
  return {
    flags,
    challenges,
    sends,
    approvalTexts,
    consent,
    run,
    calls,
    account,
    runtime,
    storeToken: () => storeToken,
    lookupToken: () => lookupToken,
  };
}
it("新设备用两次独立的 PKCE 授权恢复原店，不再创建名片，撤销后可重新授权", async () => {
  const f = fixture();
  const result = await f.run();
  expect(result).toMatchObject({ recovered: true, status: "ready_for_excel", local_products: 2 });
  expect(f.account.store.getAccessToken(f.lookupToken())).toBeUndefined();
  const b = readFileSync(join(dir, "binding.json"), "utf8");
  expect(JSON.parse(b).openingId).toBe(ref);
  expect(b).not.toContain(f.lookupToken());
  expect(b).not.toContain(f.storeToken());
  const previous = f.storeToken();
  f.runtime.store.revokeToken(previous);
  expect(await f.run()).toMatchObject({ recovered: true, local_products: 2 });
  expect(f.storeToken()).not.toBe(previous);
  expect(f.calls.join(" ")).not.toMatch(
    /enrollments|card-publications|runtime-bindings|listings\/publish/,
  );
});
it("旧版目录缺少新字段时仍须验证原店签名及在线设备",async()=>{
  const f=fixture();
  f.flags.state=undefined;
  expect(await f.run()).toMatchObject({status:"ready_for_excel"});
  expect(f.challenges.length).toBeGreaterThan(0);
});

it.each([
  ["multiple","CHOOSE_ORIGINAL_STORE"],["history","ORIGINAL_STORE_HISTORY"],
  ["pending","CHECK_ORIGINAL_OPENING"],["intent_only","CHECK_ORIGINAL_OPENING"],
  ["no_catalog_record","STORE_NOT_ACTIVE"],["unverified","ORIGINAL_STORE_UNVERIFIED"],
  ["new_store","ORIGINAL_STORE_UNVERIFIED"],
])("目录状态 %s 不能选店、发起店主授权或创建本地绑定",async(state,code)=>{
  const f=fixture();
  f.flags.state=state;
  expect(await f.run()).toMatchObject({status:"blocked",code});
  expect(f.calls.some(path => [shop, catalog].includes(new URL(path).origin))).toBe(false);
  expect(existsSync(join(dir,"binding.json"))).toBe(false);
});

it("两次核验间目录和名片一起换版也须停止，不保存过期的授权",async()=>{
  const f=fixture();
  expect(await f.run({afterLookup:()=>{f.flags.lookupRevision=6;f.flags.cardRevision=6;}})).toMatchObject({status:"blocked"});
  expect(existsSync(join(dir,"binding.json"))).toBe(false);
  expect(f.sends).toHaveLength(0);
});
it.each([
  { verified: false },
  { lookupRef:"bound_"+"f".repeat(64) },
  { lookupRevision:4 },
  { lookupRef:undefined },
  { lookupRevision:undefined },
  { merchant: "other" },
  { agent: "" },
  { expired: true },
  { badSignature: true },
  { published: false },
  { origin: "https://wrong.app.workbuddy.host" },
  { origin: "https://invalid.example" },
])("目录状态异常或同名错店 %j 不向实例发送请求", async (change) => {
  const f = fixture();
  Object.assign(f.flags, change);
  expect(await f.run()).toMatchObject({ status: "blocked" });
  expect(f.calls.some((path) => new URL(path).origin === shop)).toBe(false);
  expect(existsSync(join(dir, "binding.json"))).toBe(false);
  expect(f.account.store.getAccessToken(f.lookupToken())).toBeUndefined();
});
it("店主拒绝、换绑、实例证据错误、并发授权不覆盖原授权", async () => {
  const f = fixture();
  expect((await f.run())?.status).toBe("ready_for_excel");
  const before = readFileSync(join(dir, "binding.json"));
  const oldToken = f.storeToken();
  expect(await f.run({ deny: true })).toMatchObject({ code: "AUTHORIZATION_DENIED" });
  expect(
    await f.run({
      afterLookup: () => {
        f.flags.revision = 4;
      },
    }),
  ).toMatchObject({ status: "blocked" });
  f.flags.revision = 3;
  f.flags.ref = "bound_" + "e".repeat(64);
  expect(await f.run()).toMatchObject({ status: "blocked" });
  expect(f.runtime.store.getAccessToken(oldToken)).toBeDefined();
  expect(f.runtime.store.getAccessToken(f.storeToken())).toBeUndefined();
  expect(readFileSync(join(dir, "binding.json"))).toEqual(before);
  f.flags.ref = ref;
  const path = join(dir, "token.enc");
  const changed = Buffer.from("simulated concurrent credential change");
  expect(await f.run({ afterLookup: () => writeFileSync(path, changed) })).toMatchObject({
    status: "blocked",
  });
  expect(readFileSync(path)).toEqual(changed);
});
it("恢复入口拒绝由命令行指定目标或账户", async () => {
  expect(await runWorkbuddyAdapterCli(["recover-store", "--data-dir", dir])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["recover-store", shop])).toBe(2);
});

it("目录有商品而原店返回空表时停止，不落本机授权", async () => {
  const f = fixture();
  f.flags.localProducts = 0;
  expect(await f.run()).toMatchObject({ code: "PRODUCT_DATA_UNVERIFIED" });
  expect(existsSync(join(dir, "binding.json"))).toBe(false);
  expect(f.runtime.store.getAccessToken(f.storeToken())).toBeUndefined();
});
it("宿主门禁凭据只能用于已验证原店，不能指定替代账户或应用", () => {
  const value = { share_link: shop + "/?sharecode=fixture-secret" };
  expect(recoveryAccess(value, shop)).toBe("fixture-secret");
  expect(() => recoveryAccess(value, "https://other.app.workbuddy.host")).toThrow();
  expect(() => recoveryAccess({ ...value, merchant_id: merchant }, shop)).toThrow();
  expect(() =>
    recoveryAccess({ share_link: value.share_link + "&sharecode=other" }, shop),
  ).toThrow();
});

it("到期授权不再可用，退出后仍保留原店定位，恢复不创建第二家店", async () => {
  const f = fixture();
  expect(await f.run()).toMatchObject({ recovered: true });
  const expired = f.storeToken();
  f.runtime.db.prepare("UPDATE oauth_tokens SET expires_at=?").run("2020-01-01T00:00:00Z");
  expect(f.runtime.store.getAccessToken(expired)).toBeUndefined();
  expect(await f.run()).toMatchObject({ recovered: true, local_products: 2 });
  const active = f.storeToken();
  expect(active).not.toBe(expired);
  const silence = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    expect(await asOwner(["logout"])).toBe(0);
  } finally {
    silence.mockRestore();
  }
  expect(f.runtime.store.getAccessToken(active)).toBeUndefined();
  expect(existsSync(join(dir, "token.enc"))).toBe(false);
  expect(JSON.parse(readFileSync(join(dir, "binding.json"), "utf8")).openingId).toBe(ref);
  expect(await f.run()).toMatchObject({ recovered: true, local_products: 2 });
});

function selectedBook(update = false) {
  const file = join(dir, "原店私有表.xlsx");
  writeFileSync(
    file,
    singleSheetXlsx(
      "商品",
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品编号</t></is></c><c r="B1" t="inlineStr"><is><t>商品名</t></is></c><c r="C1" t="inlineStr"><is><t>单价</t></is></c><c r="D1" t="inlineStr"><is><t>成本</t></is></c></row><row r="8"><c r="A8" t="inlineStr"><is><t>TEST-01</t></is></c><c r="B8" t="inlineStr"><is><t>原店模拟扳手</t></is></c><c r="C8"><v>27.88</v></c><c r="D8" t="inlineStr"><is><t>内部成本</t></is></c></row></sheetData></worksheet>',
    ),
  );
  const { digest, report } = inspectOpeningWorkbook(file);
  expect(report.status).toBe("checked");
  return { file, digest: digest!, update };
}
it.each([false, true])(
  "找回原店并按指定文件发布，明确更新意图 %s，公开授权页不带文件数据",
  async (update) => {
    const f = fixture();
    const book = selectedBook(update);
    const result = await f.run({ book });
    expect(result).toMatchObject({
      status: "connected",
      recovered: true,
      excel_authorized: true,
      publication: {
        status: "succeeded",
        ignored_columns: 1,
        rows: [{ row: 8, status: "succeeded", action: update ? "updated" : "added" }],
      },
    });
    expect(f.sends).toHaveLength(1);
    expect(f.challenges).toHaveLength(4);
    expect(new Set(f.challenges.map((c) => c.nonce)).size).toBe(4);
    expect(new Set(f.challenges.map((c) => c.challenge_id)).size).toBe(4);
    expect(Object.keys(f.sends[0]!).sort()).toEqual(["sheet", "update_existing"]);
    expect(f.sends[0]!.update_existing).toBe(update);
    expect(JSON.stringify(f.sends)).not.toMatch(/私有表|内部成本|first_batch|retry_failed/);
    expect(f.approvalTexts[0]).toContain("同意授权并上架");
    expect(f.approvalTexts[0]).toContain(update ? "按商品编号更新" : "本次仅新增");
    expect(f.approvalTexts[0]).not.toMatch(/原店模拟扳手|内部成本|私有表|27\.88/);
    expect(f.account.store.getAccessToken(f.lookupToken())).toBeUndefined();
    expect(existsSync(join(dir, "recent-excel.enc"))).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/私有表|内部成本|原店模拟扳手|TEST-01|27\.88/);
    expect(await f.run()).toMatchObject({ recovered: true });
    expect(f.sends).toHaveLength(1);
  },
);
it.each([
  "denied",
  "replaced",
  "wrong-card",
  "wrong-account",
  "paused",
  "before-dispatch",
  "old-runtime",
  "empty-store",
])("原店找回组合命令遇到 %s 不上传，不创建查单记录", async (mode) => {
  const f = fixture(),
    book = selectedBook();
  if (mode === "old-runtime") f.flags.unsupported = true;
  if (mode === "before-dispatch") f.flags.changeAtDispatch = true;
  if (mode === "paused") f.flags.operation = "PAUSED";
  if (mode === "empty-store") f.flags.localProducts = 0;
  const result = await f.run({
    book,
    deny: mode === "denied",
    afterLookup: () => {
      if (mode === "replaced") writeFileSync(book.file, "changed");
      if (mode === "wrong-card") f.flags.revision++;
      if (mode === "wrong-account") f.flags.merchant = "other";
    },
  });
  if (["paused", "replaced", "before-dispatch"].includes(mode)) {
    expect(result).toMatchObject({
      status: "connected",
      recovered: true,
      publication: { status: "blocked" },
    });
    if (mode === "replaced") expect(result?.publication).toMatchObject({ code: "FILE_CHANGED" });
  } else {
    expect(result).toMatchObject({ status: "blocked" });
    expect(existsSync(join(dir, "token.enc"))).toBe(false);
  }
  expect(f.sends).toHaveLength(0);
  expect(existsSync(join(dir, "recent-excel.enc"))).toBe(false);
});
it("原店上架回包丢失只记原单，不自动重试", async () => {
  const f = fixture();
  f.flags.lostReply = true;
  expect(await f.run({ book: selectedBook() })).toMatchObject({
    publication: { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" },
  });
  expect(f.sends).toHaveLength(1);
  expect(existsSync(join(dir, "recent-excel.enc"))).toBe(true);
});

it("原店组合入口在网络请求前拦截坏表、相对路径、跨店参数和混合的重试参数", async () => {
  const file = join(dir, "未通过.xlsx");
  writeFileSync(file, "not a workbook");
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw Error("no network");
  });
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  for (const args of [
    ["recover-store", "--publish-file", file],
    ["recover-store", "--publish-file", "relative.xlsx"],
    ["publish-excel", "--file", file, "--authorize-if-needed"],
  ]) {
    expect(await asOwner(args)).toBe(2);
    expect(JSON.parse(String(out.mock.calls.at(-1)![0]))).toMatchObject({
      status: "invalid",
      uploaded: false,
      local_only: true,
    });
  }
  const { file: good } = selectedBook();
  for (const args of [
    ["recover-store", "--publish-file", good, "--data-dir", dir],
    ["recover-store", "--publish-file", good, "--store", shop],
    ["recover-store", "--publish-file", good, "--retry-failed"],
    ["publish-excel", "--file", good, "--authorize-if-needed", "--retry-failed"],
    [
      "publish-excel",
      "--file",
      good,
      "--authorize-if-needed",
      "--update-existing",
      "--update-existing",
    ],
  ])
    expect(await asOwner(args)).toBe(2);
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(out.mock.calls)).not.toMatch(/未通过|原店私有表|内部成本/);
});

it.each(["wrong-key", "wrong-signer", "offline", "redirect", "gated", "oversize", "digest"])(
  "旧地址无法证明原店身份时不发出店铺授权或商品 %s",
  async (fault) => {
    const f = fixture();
    f.flags.endpointFault = fault;
    const reply = await f.run({ book: selectedBook() });
    expect(reply).toEqual({ status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" });
    expect(f.calls.filter((url) => new URL(url).origin === shop)).toEqual([shop + "/control/challenge"]);
    expect(f.account.store.getAccessToken(f.lookupToken())).toBeUndefined();
    expect(f.sends).toHaveLength(0);
    expect(existsSync(join(dir, "binding.json"))).toBe(false);
  },
);
it("名片中的公钥与已签名店铺绑定不一致时不联系目标地址", async () => {
  const f = fixture();
  f.flags.wrongCardKey = true;
  expect(await f.run()).toMatchObject({ status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" });
  expect(f.calls.some((url) => new URL(url).origin === shop)).toBe(false);
});
it.each([2, 3, 4])("原店回调、保存授权和发送前拒绝重放第 %i 次证明", async (n) => {
  const f = fixture();
  f.flags.endpointFault = "replayed";
  f.flags.failProofAt = n;
  const result = await f.run({ book: selectedBook() });
  expect(f.challenges).toHaveLength(n);
  expect(f.sends).toHaveLength(0);
  expect(existsSync(join(dir, "recent-excel.enc"))).toBe(false);
  if (n === 2) expect(f.calls).not.toContain(shop + "/oauth/token");
  if (n === 3) expect(f.calls).not.toContain(shop + "/oauth/revoke");
  if (n < 4) {
    expect(result).toMatchObject({ status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" });
    expect(existsSync(join(dir, "token.enc"))).toBe(false);
  } else {
    expect(result).toMatchObject({
      status: "connected",
      publication: { status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" },
    });
  }
});

function savedGrant() {
  return new AdapterTokenStore({
    file: join(dir, "token.enc"),
    binding: createFixedInstanceBinding({ instanceUrl: shop + "/mcp" }),
    secret: readFileSync(join(dir, "adapter-key"), "utf8").trim(),
  });
}
async function invoke(...args: string[]) {
  vi.stubEnv("KIWI_WORKBUDDY_ADAPTER_DIR", dir);
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const code = await asOwner(args);
    const value = String(output.mock.calls.at(-1)?.[0]);
    expect(value).not.toMatch(
      /PUBLIC KEY|binding_original|access_token|private-test|mkt_shop|cagt_test|keyThumbprint|runtime_identity/,
    );
    return { code, body: JSON.parse(value) };
  } finally {
    output.mockRestore();
  }
}

it("换机找回后新会话主动验证原密钥并保留正常续期，身份不进入输出和明文绑定", async () => {
  const f = fixture();
  await f.run();
  const vault = savedGrant(),
    initial = vault.load()!;
  expect(initial.endpoint).toMatchObject({
    installation: ref,
    reference: ref,
    merchantId: merchant,
    agentId: agent,
  });
  for (const n of ["token.enc", "binding.json"])
    expect(readFileSync(join(dir, n), "utf8")).not.toMatch(
      /PUBLIC KEY|binding_original|mkt_shop|cagt_test/,
    );
  f.calls.length = 0;
  expect((await invoke("store")).body).toMatchObject({ status: "ready_for_excel" });
  expect(f.calls[0]).toBe(shop + "/control/challenge");
  expect(f.calls).not.toContain(gateway + "/mcp");
  vault.save({ ...initial, expires_at: "2020-01-01T00:00:00Z" });
  f.calls.length = 0;
  expect((await invoke("store")).body).toMatchObject({ status: "ready_for_excel" });
  expect(f.calls.slice(0, 2)).toEqual([shop + "/control/challenge", shop + "/oauth/token"]);
  const after = vault.load()!;
  expect(after.endpoint).toEqual(initial.endpoint);
  expect(after.access_token).not.toBe(initial.access_token);
  f.calls.length = 0;
  f.flags.endpointFault = "wrong-key";
  expect((await invoke("store")).body).toEqual({
    status: "blocked",
    code: "ORIGINAL_ENDPOINT_UNVERIFIED",
  });
  expect(f.calls).toEqual([shop + "/control/challenge"]);
});

it.each(["store", "followups", "orders", "publish-excel", "authorize", "logout"])(
  "已找回店铺的旧地址无法证明身份时，%s 不发送原凭据",
  async (command) => {
    const f = fixture();
    await f.run();
    const vault = savedGrant();
    const token = vault.load()!;
    vault.save({ ...token, expires_at: "2020-01-01T00:00:00Z" });
    const before = readFileSync(join(dir, "token.enc"));
    f.calls.length = 0;
    f.flags.endpointFault = "replayed";
    let result;
    if (command === "orders" || command === "followups") {
      result = await invoke("activity", command);
    } else if (command === "publish-excel")
      result = await invoke(command, "--file", selectedBook().file);
    else if (command === "authorize") result = await invoke(command, "activity");
    else result = await invoke(command);
    expect(f.calls).toEqual([shop + "/control/challenge"]);
    expect(f.sends).toHaveLength(0);
    expect(existsSync(join(dir, "recent-excel.enc"))).toBe(false);
    if (command === "logout") {
      expect(result.body).toMatchObject({
        cleared: true,
        access_revoked: false,
        refresh_revoked: false,
        code: "ORIGINAL_ENDPOINT_UNVERIFIED",
      });
      expect(existsSync(join(dir, "token.enc"))).toBe(false);
    } else {
      expect(result.code).not.toBe(0);
      expect(readFileSync(join(dir, "token.enc"))).toEqual(before);
    }
  },
);
it("已找回店铺在查店成功后换地址身份，派发 Excel 前拦截且不产生批次", async () => {
  const f = fixture();
  await f.run();
  const book = selectedBook();
  f.calls.length = 0;
  f.flags.failProofAt = f.challenges.length + 2;
  f.flags.endpointFault = "wrong-key";
  const rejected = await invoke("publish-excel", "--file", book.file);
  expect(rejected.body).toMatchObject({ status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" });
  expect(f.calls.filter((s) => s.endsWith("/control/challenge"))).toHaveLength(2);
  expect(f.sends).toHaveLength(0);
  expect(existsSync(join(dir, "recent-excel.enc"))).toBe(false);
  f.flags.endpointFault = "";
  expect((await invoke("publish-excel", "--file", book.file)).body.status).toBe("succeeded");
  expect(f.sends).toHaveLength(1);
});
it("本机绑定文件被替换时不会向另一安装发送任何请求", async () => {
  const f = fixture();
  await f.run();
  const path = join(dir, "binding.json");
  const current = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...current, openingId: "bound_" + "f".repeat(64) }));
  f.calls.length = 0;
  expect((await invoke("store")).body).toMatchObject({ code: "ORIGINAL_ENDPOINT_UNVERIFIED" });
  expect(f.calls).toEqual([]);
});

it.each([
  ["no_catalog_record","verify_workbuddy_inventory"],["intent_only","check_original_application"],
  ["multiple","choose_original_store"],["pending","check_original_opening"],["history","check_original_history"],
])("目录只读查店 %s 不授予重建或访问店铺的能力",(state,action)=>{
  const result=catalogFinding({catalog_store_state:state,account:{merchant_id:merchant,email_verified:true},
    card:{published:false,origin:""},onboarding:{status:"not_started"},listings:{used:0}});
  expect(result).toEqual({status:"checked",scope:"catalog",catalog_store_state:state,next_action:action,can_create_store:false});
});

it("目录缺少身份、原店证据矛盾或状态未知时一律停下",()=>{
  const valid={account:{merchant_id:merchant,email_verified:true},catalog_store_state:"recoverable",
    card:{published:true,agent_id:agent,origin:shop,binding_ref:ref,card_revision:1},
    onboarding:{status:"published"},listings:{used:2}};
  for (const changed of [{account:{merchant_id:merchant,email_verified:false}},
    {catalog_store_state:undefined},{catalog_store_state:"unverified"},{catalog_store_state:"__proto__"},
    {catalog_store_state:"no_catalog_record"},{card:{...valid.card,origin:"https://other.example"}},
    {card:{...valid.card,binding_ref:undefined}},{card:{...valid.card,card_revision:0}}]){
    expect(catalogFinding({...valid,...changed})).toMatchObject({status:"unverified",can_create_store:false});
  }
});

it.each(["allow","deny","revocation-failed"])("查店只在固定目录授权，临时令牌关闭，原店授权保持原样 %s",async mode=>{
  const f=fixture();
  vi.stubEnv("KIWI_WORKBUDDY_ADAPTER_DIR",dir);
  f.flags.failRevocation=mode==="revocation-failed";
  const files=["binding.json","token.enc","adapter-key","first-excel.enc"];
  for(const name of files) writeFileSync(join(dir,name),"existing-"+name);
  let landing="",receipt="",checks=0;
  const run=await findStore(async url=>{
    landing=url;
    const start=await fetch(url,{redirect:"manual"});
    expect(start.status).toBe(303);
    expect(start.headers.get("cache-control")).toBe("no-store");
    expect(start.headers.get("referrer-policy")).toBe("no-referrer");
    expect((await fetch(url,{redirect:"manual"})).status).toBe(404);
    const auth=new URL(start.headers.get("location")!);
    expect(auth.origin).toBe(gateway);
    expect(auth.searchParams.get("scope")).toBe("catalog:read");
    const callback=await f.consent(auth,mode!=="deny");
    expect((await fetch(callback+"&state=wrong",{redirect:"manual"})).status).toBe(400);
    const result=await fetch(callback,{redirect:"manual"});
    expect(result.status).toBe(mode==="deny"?400:200);
    expect(result.headers.has("location")).toBe(false);
    receipt=await result.text();
    checks++;
  });
  expect(checks).toBe(1);
  if(mode==="deny"){
    expect(run).toMatchObject({status:"unverified",code:"AUTHORIZATION_DENIED"});
    expect(f.calls).not.toContain(gateway+"/mcp");
  }else{
    expect(run).toEqual({status:"checked",scope:"catalog",catalog_store_state:"recoverable",
      next_action:"verify_original_account",can_create_store:false,temporary_access_revoked:mode==="allow"});
    expect(!!f.account.store.getAccessToken(f.lookupToken())).toBe(mode==="revocation-failed");
  }
  expect(f.calls.every(call=>new URL(call).origin===gateway)).toBe(true);
  expect(f.challenges).toEqual([]);
  expect(f.sends).toEqual([]);
  expect(f.storeToken()).toBe("");
  expect(JSON.stringify(run)+receipt).not.toMatch(/mkt_|cagt_|bound_|https?:|token|sharecode|oauth|authorization_url|同名店/);
  for(const name of files)expect(readFileSync(join(dir,name),"utf8")).toBe("existing-"+name);
  await expect(fetch(landing)).rejects.toThrow();
});

it("查店不接收网址、目录、文件或业务参数，不能打开本机浏览器时不输出备用链接",async()=>{
  const f=fixture();
  const output=vi.spyOn(process.stdout,"write").mockImplementation(()=>true);
  for(const args of [["--data-dir",dir],[shop],["--file","book.xlsx"],["--publish-file","book.xlsx"]]){
    expect(await asOwner(["find-store",...args])).toBe(2);
  }
  const result=await findStore(async()=>{throw Error("launcher unavailable");});
  expect(result).toEqual({status:"unverified",code:"LOCAL_BROWSER_REQUIRED",scope:"catalog",can_create_store:false});
  expect(output.mock.calls.flat().join("")).not.toMatch(/https?:|mkt_|cagt_/);
  expect(f.calls).toEqual([]);
});

it.each(["recover", "publish", "bound-recover", "bound-publish"])("本机回调端口不可用时停止，不打开浏览器、改绑定或上架 %s", async mode => {
  const f = fixture();
  const bound = mode.startsWith("bound-");
  if (bound) expect(await f.run()).toMatchObject({ recovered: true });
  const requests = [...f.calls];
  const snapshot = () => ["binding.json", "token.enc", "adapter-key"].map(name => {
    const file = join(dir, name);
    return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
  });
  const before = snapshot();
  expect(before.every(value => value !== null)).toBe(bound);
  const book = selectedBook();
  const original = readFileSync(book.file);
  vi.stubEnv("KIWI_WORKBUDDY_ADAPTER_DIR", dir);
  const browser = vi.spyOn(ownerBrowser, "openLocalPage").mockResolvedValue(undefined);
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(Server.prototype, "listen").mockImplementationOnce(function(this: Server) {
    process.nextTick(() => this.emit("error", new Error("simulated local callback failure")));
    return this;
  });
  const args = mode.endsWith("recover") ? ["recover-store"] : ["recover-store", "--publish-file", book.file];
  expect(await asOwner(args)).toBe(2);
  expect(output.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
    {status: "blocked", code: "LOCAL_BROWSER_REQUIRED"},
  ]);
  expect(stderr).not.toHaveBeenCalled();
  expect(browser).not.toHaveBeenCalled();
  expect(f.calls).toEqual(requests);
  expect(snapshot()).toEqual(before);
  expect(readFileSync(book.file)).toEqual(original);
});

it.each(["recover","publish","deny-account","deny-owner","changed","no-browser","switch"])(
  "原店本人确认入口只交本机浏览器，命令输出不含地址或凭据 %s", async mode=>{
    const f=fixture();
    const book=selectedBook();
    const calls:string[]=[];
    vi.stubEnv("KIWI_WORKBUDDY_ADAPTER_DIR",dir);
    vi.spyOn(trust,"officialCatalogTrust").mockReturnValue({
      resolveIssuerKey:kid=>kid===signer.keyid?issuer.publicKey:undefined,
    });
    let landing="", visits=0;
    const browser=vi.spyOn(ownerBrowser,"openLocalPage").mockImplementation(async (link,purpose)=>{
      if(mode==="no-browser")throw Error("no browser");
      expect(purpose).toBe("open");
      expect(link).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d+\/open\/[A-Za-z0-9_-]{43}$/);
      landing=link;
      const first=await fetch(link,{redirect:"manual"});
      expect(first.status).toBe(303);
      expect((await fetch(link,{redirect:"manual"})).status).toBe(404);
      const accountLink=new URL(first.headers.get("location")!);
      expect(accountLink.origin).toBe(gateway);
      const accountBack=await f.consent(accountLink,mode!=="deny-account");
      const second=await fetch(accountBack,{redirect:"manual"});
      if(mode==="deny-account"){
        expect(second.status).toBe(400);
        visits++;
        return;
      }
      expect(second.status).toBe(303);
      const storeLink=new URL(second.headers.get("location")!);
      expect(storeLink.origin).toBe(shop);
      const back=await f.consent(storeLink,mode!=="deny-owner");
      if(mode==="changed")writeFileSync(book.file,"a replacement");
      if(mode==="switch")f.flags.merchant="mkt_different";
      await fetch(back,{redirect:"manual"});
      visits++;
    });
    const output=vi.spyOn(process.stdout,"write").mockImplementation(chunk=>{calls.push(String(chunk));return true;});
    const publish=mode!=="recover" && mode!=="no-browser";
    let exit;
    try {
      exit=await asOwner(["recover-store",...(publish?["--publish-file",book.file]:[])]);
    } finally {output.mockRestore();}
    expect(browser).toHaveBeenCalledOnce();
    expect(calls.join("")).not.toMatch(/https?:|127\.0\.0\.1|authorization_url|oauth|access_token|sharecode|原店私有表|内部成本|cagt_test|mkt_shop|bound_|binding_original/i);
    const lines=calls.map(line=>JSON.parse(line));
    if(mode==="no-browser"){
      expect(lines).toEqual([{status:"blocked",code:"LOCAL_BROWSER_REQUIRED"}]);
      expect(f.calls).toEqual([]);
      expect(exit).toBe(2);
      return;
    }
    expect(visits).toBe(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({status:"awaiting_owner",browser_opened:true});
    expect(f.sends).toHaveLength(mode==="publish"?1:0);
    if(mode==="publish" || mode==="recover"){
      expect(exit).toBe(0);
      expect(lines[1]).toMatchObject({recovered:true});
      if(publish)expect(lines[1].publication.status).toBe("succeeded");
      else expect(lines[1].publication).toBeUndefined();
    }else{
      expect(exit).toBe(2);
      if(mode.startsWith("deny"))expect(lines[1].code).toBe("AUTHORIZATION_DENIED");
      if(mode==="switch" || mode.startsWith("deny")){
        expect(existsSync(join(dir,"binding.json"))).toBe(false);
        expect(existsSync(join(dir,"token.enc"))).toBe(false);
      }
    }
    if(f.lookupToken())expect(f.account.store.getAccessToken(f.lookupToken())).toBeUndefined();
    await expect(fetch(landing)).rejects.toThrow();
  },
);

it("浏览器入口不接受远端目标、工作区文件、错误用途、非法端口或附加参数",async()=>{
  const path="/open/"+"a".repeat(43);
  const local="http://127.0.0.1:51234"+path;
  for(const link of ["https://example.com"+path,"file:///tmp/not-an-entry","http://localhost:51234"+path,
    local+"?foo=1",local+"#state",local.replace("51234","99999"),local.replace("/open/","/find/"),
    local.replace("51234","0"),local+"\n"]){
    await expect(ownerBrowser.openLocalPage(link,"open")).rejects.toThrow("LOCAL_BROWSER_REQUIRED");
  }
});

it.each(["server_error","missing_code","conflict","duplicate_error","deny"])(
  "目录回调只把明确拒绝认作未授权，不照抄网关消息 %s",async mode=>{
    const f=fixture();
    let message="";
    const result=await findStore(async link=>{
      const first=await fetch(link,{redirect:"manual"});
      const callback=await f.consent(new URL(first.headers.get("location")!),false);
      const params=callback.searchParams;
      params.set("error_description","private-gateway-message");
      if(mode==="server_error")params.set("error","server_error");
      if(mode==="missing_code")params.delete("error");
      if(mode==="conflict")params.set("code","other");
      if(mode==="duplicate_error")params.append("error","access_denied");
      const res=await fetch(callback,{redirect:"manual"});
      message=await res.text();
    });
    expect(result).toMatchObject({status:"unverified",code:mode==="deny"?"AUTHORIZATION_DENIED":"ORIGINAL_STORE_UNVERIFIED"});
    expect(message).not.toContain("private-gateway-message");
    if(mode==="deny")expect(message).toContain("未授权");
    else expect(message).not.toContain("拒绝");
    expect(f.calls).not.toContain(gateway+"/mcp");
  },
);

it("本机浏览器已访问后启动器迟报失败，仍以目录的实际结果为准",async()=>{
  const f=fixture();
  let proceed!:()=>void;
  const ready=new Promise<void>(resolve=>{proceed=resolve;});
  let back:URL|undefined;
  const result=findStore(async link=>{
    const first=await fetch(link,{redirect:"manual"});
    back=await f.consent(new URL(first.headers.get("location")!));
    proceed();
    throw Error("launcher returned late");
  });
  await ready;
  await new Promise(resolve=>setImmediate(resolve));
  const reply=await fetch(back!,{redirect:"manual"});
  expect(reply.status).toBe(200);
  expect(await reply.text()).toContain("开店时的 WorkBuddy 账号");
  expect(await result).toMatchObject({status:"checked",catalog_store_state:"recoverable",temporary_access_revoked:true});
});

it.each(["history","multiple","pending","no_catalog_record"])("原店浏览器按目录状态解释停止原因 %s",async state=>{
  const f=fixture();
  f.flags.state=state;
  vi.stubEnv("KIWI_WORKBUDDY_ADAPTER_DIR",dir);
  let text="";
  vi.spyOn(ownerBrowser,"openLocalPage").mockImplementation(async link=>{
    const first=await fetch(link,{redirect:"manual"});
    const back=await f.consent(new URL(first.headers.get("location")!));
    const result=await fetch(back,{redirect:"manual"});
    text=await result.text();
    throw Error("launcher exited late");
  });
  const {body,code}=await invoke("recover-store");
  expect(code).toBe(2);
  const reasons:Record<string,[string,string]>={
    history:["ORIGINAL_STORE_HISTORY","历史"],multiple:["CHOOSE_ORIGINAL_STORE","多家"],
    pending:["CHECK_ORIGINAL_OPENING","原申请"],no_catalog_record:["STORE_NOT_ACTIVE","未核实"],
  };
  expect(body.code).toBe(reasons[state]![0]);
  expect(await ownerStoreAction(true,async()=>platformOwner,()=>dir)).toMatchObject({
    status:"blocked",code:reasons[state]![0],
  });
  expect(text).toContain(reasons[state]![1]);
  expect(text).not.toMatch(/mkt_|cagt_|https?:|binding|token|secret/);
  expect(f.sends).toHaveLength(0);
  expect(f.storeToken()).toBe("");
  expect(existsSync(join(dir,"binding.json"))).toBe(false);
});

it("换号后不能复用已保存的授权，查店、发布、找回及退出均不触碰原账号",async()=>{
  const f=fixture();
  expect(await f.run()).toMatchObject({recovered:true});
  const previous=readFileSync(join(dir,"token.enc"));
  const count=f.calls.length;
  const output=vi.spyOn(process.stdout,"write").mockImplementation(()=>true);
  const directory=vi.fn(()=>dir);
  for (const command of ["store","publish-excel","recover-store","authorize","logout","serve","device","setup"]) {
    expect(await runOwnerCommand([command],async()=>({code:"WORKBUDDY_ACCOUNT_MISMATCH"}),directory)).toBe(2);
    expect(await runWorkbuddyAdapterCli([command,"--data-dir",dir])).toBe(2);
  }
  expect(directory).not.toHaveBeenCalled();
  expect(output.mock.calls.flat().join("")).not.toMatch(/https?:|mkt_|cagt_|token|shop-test/);
  expect(readFileSync(join(dir,"token.enc"))).toEqual(previous);
  expect(f.calls).toHaveLength(count);
});
it("原店授权页面打开后换 WorkBuddy 账号，阻止落盘与首批发布",async()=>{
  const f=fixture();
  let active=platformOwner;
  await withStoreOwner(async()=>active,async()=>{
    const result=await f.run({book:selectedBook(),afterLookup:()=>{
      active={...platformOwner,scope:"sha256:"+"d".repeat(64)};
    }});
    expect(result).toMatchObject({status:"blocked",code:"WORKBUDDY_ACCOUNT_MISMATCH"});
  });
  expect(f.sends).toHaveLength(0);
  expect(existsSync(join(dir,"token.enc"))).toBe(false);
  expect(existsSync(join(dir,"binding.json"))).toBe(false);
});
it("已建立的 MCP 客户端每次发起操作前重验开店账号",async()=>{
  let active=platformOwner;
  const send=vi.fn(async()=>{throw Error("unexpected network")});
  await withStoreOwner(async()=>active,async()=>{
    const client=new FixedInstanceMcpClient({binding:createFixedInstanceBinding({instanceUrl:shop+"/mcp"}),
      accessToken:"fixture-only",shareCode:"",fetchImpl:send});
    active={...platformOwner,scope:"sha256:"+"c".repeat(64)};
    await expect(client.callTool("kiwi_merchant_store_status",{})).rejects.toThrow("WORKBUDDY_ACCOUNT_MISMATCH");
    expect(send).not.toHaveBeenCalled();
  });
});

it.each(["store","publish-excel","runtime","device","authorize"])("命令 %s 中途换号时返回明确错误且不发经营请求",async command=>{
  const f=fixture();
  await f.run();
  const before=f.calls.length;
  const output=vi.spyOn(process.stdout,"write").mockImplementation(()=>true);
  let reads=0;
  const args=command==="publish-excel"?[command,"--file",selectedBook().file]:
    command==="authorize"?[command,"name"]:[command];
  const exit=await runOwnerCommand(args,async()=>++reads===1?platformOwner:{code:"WORKBUDDY_ACCOUNT_MISMATCH"},()=>dir);
  expect(exit).toBe(2);
  expect(JSON.parse(output.mock.calls.flat().join(""))).toEqual({status:"blocked",code:"WORKBUDDY_ACCOUNT_MISMATCH"});
  expect(f.calls).toHaveLength(before);
  expect(f.sends).toHaveLength(0);
});
it("旧刷新令牌作废只提示原账号重新授权",async()=>{
  const f=fixture();
  await f.run();
  const vault=savedGrant(), previous=vault.load()!;
  f.runtime.store.revokeToken(previous.refresh_token!);
  vault.save({...previous,expires_at:"2020-01-01T00:00:00Z"});
  for(const cmd of [["store"],["publish-excel","--file",selectedBook().file]]){
    expect((await invoke(...cmd)).body).toEqual({status:"blocked",code:"OWNER_REAUTHORIZATION_REQUIRED"});
  }
  expect(f.sends).toHaveLength(0);
});

it.each(["multiple","history","pending","intent_only","no_catalog_record"])("查目录时允许 %s 的空店铺地址，仅使用临时只读权限",async state=>{
  const f=fixture();
  f.flags.state=state;
  const result=await withStoreOwner(async()=>platformOwner,()=>findStore(async link=>{
    const first=await fetch(link,{redirect:"manual"});
    const back=await f.consent(new URL(first.headers.get("location")!));
    await fetch(back,{redirect:"manual"});
  }));
  expect(result).toMatchObject({status:"checked",catalog_store_state:state,can_create_store:false,temporary_access_revoked:true});
  expect(f.calls.every(url=>new URL(url).origin===gateway)).toBe(true);
  expect(existsSync(join(dir,"binding.json"))).toBe(false);
});
