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
/**
 * 文件商品目录发布内核（file-listing-publication）：预览/提交/续办全链路，
 * 本地签名 Catalog 桩；覆盖任务书要求的全部拒绝路径与幂等保证。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as dns from "node:dns/promises";
vi.mock("node:dns/promises", { spy: true });
import { loadOrCreateA2aSigningIdentity } from "../src/a2a/signing-key.js";
import { buildBindingClaims } from "../src/trust/binding/claims.js";
import { generateKeyPairSync } from "node:crypto";
import { signCompactJws } from "../src/trust/identity/jws.js";
import { publicKeyThumbprint, jwkThumbprint } from "../src/trust/binding/thumbprint.js";
import {
  createFileListingPublicationService,
} from "../src/cloud/file-listing-publication.js";
import { createFileProductSource } from "../src/cloud/product-source.js";
import { findFileProductQaSku, readPublishedCloudProduct } from "../src/cloud/public-product-qa.js";
import type { AgentProfile } from "../src/config/profile.js";
import { testProfile, testBuyerProfile } from "./helpers.js";
import { DatabaseSync } from "node:sqlite";
import { StoreInquiryTests } from "../src/cloud/launch-inquiries.js";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { BuyerTaskStore } from "../src/agent/buyer/task-store.js";
import { buildBuyerTools } from "../src/agent/buyer/buyer-tools.js";
import { FakeCommerceConnector } from "../src/agent/connector/fake-connector.js";
import type { KiwiCatalogSource } from "../src/discovery/index.js";
import { KiwiCatalogMerchantIndex } from "../src/buyer-core/merchant-index.js";
import { KiwiBuyerService } from "../src/buyer-core/service.js";
import { TaskApprovalStore } from "../src/buyer-core/store.js";
import { buildKiwiTools } from "../src/mcp/tools.js";

const CATALOG = "https://catalog.example";
const ORIGIN = "https://shop.example";
const CATALOG_AGENT = "cagt_flp_001";
const BINDING_ID = "binding_flp_001";
const MERCHANT = "mkt_flp_001";
const OWNER = "runtime-owner-flp-1";
/** 只应存在于 enrollment 私有文件/商品私有列里的标记，绝不可出现在任何响应。 */
const GRANT_MARKER = "MUST_NOT_LEAK-private-grant";
const NOTE_MARKER = "MUST_NOT_LEAK-internal-note";
const PRICE_TEXT = "29.9";

function expectNoPriceLeak(value: unknown): void {
  if (typeof value === "number") expect(value).not.toBe(Number(PRICE_TEXT));
  else if (typeof value === "string") {
    // ISO timestamps can coincidentally contain the price in their seconds or
    // milliseconds; inspect every other string, including embedded text.
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
      expect(value).not.toContain(PRICE_TEXT);
    }
  } else if (Array.isArray(value)) value.forEach(expectNoPriceLeak);
  else if (value !== null && typeof value === "object") Object.values(value).forEach(expectNoPriceLeak);
}

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

interface StubState {
  publishCalls: Array<{ key: string; body: Record<string, unknown> }>;
  /** sku → 稳定拒绝（410+码）/不可达（503）/undefined（正常放行） */
  failSku: Record<string, { status: 410 | 503; code?: string } | undefined>;
  bindingId: string;
  listingSeq: number;
  listingIdByKey: Map<string, string>;
}

function productTable(ownerId: string) {
  return {
    schema_version: "0.1.2",
    runtime_owner_id: ownerId,
    source: "merchant_upload",
    generated_at: "2026-09-01T00:00:00.000Z",
    products: [
      {
        sku: "SKU-A",
        title: "Widget Alpha",
        currency: "CNY",
        unit: "piece",
        price: 29.9,
        moq: 2,
        supply_note: `internal ${NOTE_MARKER}`,
        updated_at: "2026-09-01T00:00:00.000Z",
        valid_until: "2030-01-01T00:00:00.000Z",
        status: "active",
      },
      {
        sku: "SKU-B",
        title: "Widget Beta",
        currency: "CNY",
        unit: "box",
        price: 12,
        updated_at: "2026-09-02T00:00:00.000Z",
        valid_until: "2030-06-01T00:00:00.000Z",
        status: "active",
      },
      {
        sku: "SKU-C",
        title: "Widget Gamma",
        currency: "CNY",
        unit: "piece",
        price: 7,
        updated_at: "2026-09-03T00:00:00.000Z",
        valid_until: "2030-12-01T00:00:00.000Z",
        status: "active",
      },
      {
        sku: "SKU-PAUSED",
        title: "Widget Paused",
        currency: "CNY",
        unit: "piece",
        price: 5,
        updated_at: "2026-09-04T00:00:00.000Z",
        valid_until: "2030-01-01T00:00:00.000Z",
        status: "paused",
      },
      {
        sku: "SKU-EXPIRED",
        title: "Widget Expired",
        currency: "CNY",
        unit: "piece",
        price: 5,
        updated_at: "2026-09-05T00:00:00.000Z",
        valid_until: "2020-01-01T00:00:00.000Z",
        status: "active",
      },
    ],
  };
}

function createFixture(options: { ownerId?: string; enrollmentStatus?: string } = {}): {
  dataDir: string;
  productsFile: string;
  productsBytes: string;
  stub: StubState;
  fetchCalls: Array<{ method: string; path: string }>;
  profile: AgentProfile;
  rebind: (bindingId: string) => void;
  fetchImpl: typeof fetch;
} {
  const dataDir = mkdtempSync(path.join(tmpdir(), "kiwi-flp-"));
  dirs.push(dataDir);
  const productsFile = path.join(dataDir, "products-file.json");
  const productsBytes = `${JSON.stringify(productTable(options.ownerId ?? OWNER), null, 2)}\n`;
  writeFileSync(productsFile, productsBytes, { mode: 0o600 });

  const identity = loadOrCreateA2aSigningIdentity(dataDir, ORIGIN);
  const thumbprint = publicKeyThumbprint(identity.publicKeyPem);
  const issuer = generateKeyPairSync("ed25519");
  const issuerJwk = issuer.publicKey.export({ format: "jwk" });
  const issuerThumbprint = jwkThumbprint(issuerJwk);
  const issuerIdentity = { keyid: "catalog-issuer", algorithm: "ed25519" as const, privateKey: issuer.privateKey };
  const stub: StubState = {
    publishCalls: [],
    failSku: {},
    bindingId: BINDING_ID,
    listingSeq: 0,
    listingIdByKey: new Map(),
  };
  const writeEnrollment = (bindingId: string, status = options.enrollmentStatus ?? "published"): void => {
    const exp = new Date(Date.now() + 10 * 60_000).toISOString();
    writeFileSync(path.join(dataDir, "merchant-enrollments.json"), JSON.stringify({
      version: 1,
      sessions: [{
        enrollment_id: "enrollment_flp",
        runtime_origin: ORIGIN,
        key_thumbprint: thumbprint,
        catalog_origin: CATALOG,
        catalog_agent_id: CATALOG_AGENT,
        merchant_id: MERCHANT,
        binding_id: bindingId,
        status,
        expires_at: exp,
        grant: GRANT_MARKER,
      }],
      consumed: [],
    }), { mode: 0o600 });
  };
  writeEnrollment(BINDING_ID);

  const bindingDocument = (bindingId: string) => {
    const claims = buildBindingClaims({
      bindingId,
      bindingVersion: 2,
      merchantId: MERCHANT,
      agentId: CATALOG_AGENT,
      workloadRef: "enrollment_flp",
      runtimeOrigin: ORIGIN,
      a2aEndpoint: `${ORIGIN}/a2a`,
      cardUrl: `${CATALOG}/v1/agents/${CATALOG_AGENT}/agent-card.json`,
      keyId: identity.keyid,
      keyThumbprint: thumbprint,
      serviceEpoch: 1,
      issuedAt: new Date(Date.now() - 1000).toISOString(),
      ttlSeconds: 600,
      issuer: CATALOG,
    });
    return {
      claims,
      claims_jws: signCompactJws(claims as unknown as Record<string, unknown>, issuerIdentity),
      issuer_kid: "catalog-issuer",
      issuer_thumbprint: issuerThumbprint,
      governance: { publication_state: "ACTIVE" },
      card_revision: 1,
      card_etag: '"card-v1"',
    };
  };

  const fetchCalls: Array<{ method: string; path: string }> = [];
  const fetchImpl = (async (url: string | URL, init?: Parameters<typeof fetch>[1]) => {
    const parsed = new URL(String(url));
    const method = String(init?.method ?? "GET");
    fetchCalls.push({ method, path: parsed.pathname });
    if (method === "GET" && parsed.pathname !== `/v1/agents/${CATALOG_AGENT}/listings`) {
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBeNull();
      expect(headers.get("x-kiwi-binding-jws")).toBeNull();
      expect(headers.get("x-owner-token")).toBeNull();
      expect(JSON.stringify([...headers])).not.toContain(GRANT_MARKER);
      expect(init?.body).toBeUndefined();
    }
    if (parsed.pathname === "/v1/issuer-keys" && method === "GET") {
      return Response.json({ issuer: CATALOG, keys: [{ kid: issuerIdentity.keyid, state: "ACTIVE", jwk: issuerJwk, thumbprint: issuerThumbprint }] });
    }
    if (parsed.pathname === `/v1/agents/${CATALOG_AGENT}/runtime-binding` && method === "GET") {
      return new Response(JSON.stringify(bindingDocument(stub.bindingId)), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.pathname === `/v1/agents/${CATALOG_AGENT}/listings` && method === "GET") {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-kiwi-binding-jws")).not.toBeNull();
      return Response.json({
        ok: true,
        slots: { used: 2, total: 5, enabled: true },
        results: [
          { listing_type: "product", source_product_ref: "SKU-A", publication_state: "ACTIVE", listing_id: "lst_a", category: "tools", title: "Widget Alpha", source_revision: "file:2026-09-01T00:00:00.000Z", owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT },
          { listing_type: "product", source_product_ref: "SKU-B", publication_state: "PAUSED", listing_id: "lst_b", owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT },
          { listing_type: "product", source_product_ref: "SKU-C", publication_state: "WITHDRAWN", listing_id: "lst_c", owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT },
        ],
        next_cursor: null,
      });
    }
    if (parsed.pathname === "/v1/listings/publish" && method === "POST") {
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const key = String(headers.get("idempotency-key"));
      const sku = String(body["source_product_ref"]);
      stub.publishCalls.push({ key, body });
      expect(headers.has("x-kiwi-binding-jws")).toBe(true);
      expect(headers.get("authorization")).toBeNull();
      expect(key.startsWith("kiwi-listing:")).toBe(true);
      expect(body).not.toHaveProperty("owner_token");
      const fail = stub.failSku[sku];
      if (fail?.status === 410) {
        return new Response(JSON.stringify({ error: fail.code ?? "LISTINGS_CAPACITY_EXCEEDED" }), { status: 410, headers: { "content-type": "application/json" } });
      }
      if (fail?.status === 503) {
        return new Response(JSON.stringify({ error: "TEMPORARILY_UNAVAILABLE" }), { status: 503, headers: { "content-type": "application/json" } });
      }
      const known = stub.listingIdByKey.get(key);
      if (known !== undefined) {
        return new Response(JSON.stringify({ ok: true, created: false, idempotent: true, listing: { listing_id: known } }), { status: 200, headers: { "content-type": "application/json" } });
      }
      stub.listingSeq += 1;
      const listingId = `lst_flp_${stub.listingSeq}`;
      stub.listingIdByKey.set(key, listingId);
      return new Response(JSON.stringify({ ok: true, created: true, idempotent: false, listing: { listing_id: listingId } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected request: ${method} ${parsed.pathname}`);
  }) as typeof fetch;

  const profile = testProfile({
    agent_id: MERCHANT,
    owner_id: OWNER,
    merchant_public: { public_url: ORIGIN, catalog_url: CATALOG },
  });

  const rebind = (bindingId: string): void => {
    stub.bindingId = bindingId;
    writeEnrollment(bindingId);
  };

  return { dataDir, productsFile, productsBytes, stub, fetchCalls, profile, rebind, fetchImpl };
}

function newService(
  fixture: ReturnType<typeof createFixture>,
  overrides: Partial<Parameters<typeof createFileListingPublicationService>[0]> = {},
) {
  return createFileListingPublicationService({
    dataDir: fixture.dataDir,
    profile: fixture.profile,
    productsFile: fixture.productsFile,
    catalogUrl: CATALOG,
    publicOrigin: ORIGIN,
    fetchImpl: fixture.fetchImpl,
    ...overrides,
  });
}

const SEL = (sku: string, category = "widgets") => ({ sku, category });

describe("file listing publication core", () => {
  it("单件与批量均拦截测试品、暂停、过期及已撤回的首次上架", async () => {
    const fixture = createFixture();
    const table = productTable(OWNER);
    table.products.push({...table.products[0]!,sku:"SAMPLE"});
    Object.assign(table.products.at(-1)!,{test:true,category:"office"});
    writeFileSync(fixture.productsFile,JSON.stringify(table));
    const service = newService(fixture, {discoveryOnly:true});
    const batch = await service.previewChanges([]);
    expect(batch.skipped_unready?.map(p=>p.sku)).toEqual(["SKU-PAUSED","SKU-EXPIRED","SAMPLE"]);
    for (const sku of ["SKU-PAUSED","SKU-EXPIRED","SAMPLE","SKU-B","SKU-C"]) {
      await expect(service.preview([SEL(sku)])).rejects.toThrow();
    }
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("同一个实例重启可找回预览，换绑不能沿用原选择", async () => {
    const fixture = createFixture();
    const service = newService(fixture, {discoveryOnly:true});
    const draft = await service.preview([SEL("SKU-A")]);
    expect((await newService(fixture,{discoveryOnly:true}).listPublished()).pending_preview_id).toBe(draft.draft_id);
    fixture.rebind("binding-new");
    expect((await service.listPublished()).pending_preview_id).toBeUndefined();
  });

  it("同店切换店主和重新绑定后，草稿的读取、提交、对账和验证均隔离", async () => {
    const fixture = createFixture();
    const service = newService(fixture, { discoveryOnly: true });
    const draft = await service.preview([SEL("SKU-A")], "owner-a");
    expect(draft.scope_id).toMatch(/^[a-f0-9]{64}$/);
    expect(await service.listPublished("owner-a")).toMatchObject({ scope_id: draft.scope_id, pending_preview_id: draft.draft_id });
    expect((await service.getDraft(draft.draft_id, "owner-a")).found).toBe(true);
    async function isolated(actor: string) {
      const status = await service.listPublished(actor);
      expect(status.scope_id).not.toBe(draft.scope_id);
      expect(status.pending_preview_id).toBeUndefined();
      expect((await service.getDraft(draft.draft_id, actor)).found).toBe(false);
      await expect(service.commit(draft.draft_id, draft.digest, actor)).rejects.toMatchObject({ code: "BINDING_CHANGED" });
      await expect(service.reconcile(draft.draft_id, draft.digest, actor)).rejects.toMatchObject({ code: "BINDING_CHANGED" });
      await expect(service.checkBuyer!(draft.draft_id, "SKU-A", true, actor)).rejects.toMatchObject({ code: "BINDING_CHANGED" });
    }
    await isolated("owner-b");
    fixture.rebind("replacement");
    await isolated("owner-a");
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("单件与批量预览后撤回或目录不可读，不能通过旧预览恢复上架", async () => {
    const fixture = createFixture();
    let state = "ACTIVE";
    const service = newService(fixture, { discoveryOnly: true, fetchImpl: async (url, init) => {
      if (!String(url).includes("/listings?")) return fixture.fetchImpl(url, init);
      if (state === "offline") throw new Error("unreachable");
      return Response.json({ ok: true, results: [{ listing_type: "product", source_product_ref: "SKU-A",
        owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT, publication_state: state, listing_id: "lst_a" }] });
    } });
    const single = await service.preview([SEL("SKU-A")]);
    const batch = (await service.previewChanges([SEL("SKU-A"), SEL("SKU-B")])).draft!;
    state = "offline";
    await expect(service.commit(single.draft_id, single.digest)).rejects.toThrow();
    state = "WITHDRAWN";
    expect((await service.commit(single.draft_id, single.digest)).results[0]).toMatchObject({ code: "LISTING_INACTIVE" });
    state = "SUSPENDED";
    expect((await service.commit(batch.draft_id, batch.digest)).status).toBe("partial");
    expect(fixture.stub.publishCalls.map(c => c.body.source_product_ref)).toEqual(["SKU-B"]);
  });

  it("仅历史隔离项可以单件修正重发；修正意图在签名中，不在商品投影中", async () => {
    const fixture = createFixture();
    const row = { listing_type: "product", source_product_ref: "SKU-A", publication_state: "SUSPENDED",
      listing_id: "lst_a", owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT,
      governance_hold: 2, republish_required: true, listing_digest: "0".repeat(64) };
    const intents: string[] = [];
    const service = newService(fixture, { discoveryOnly: true, fetchImpl: async (url, init) => {
      if (String(url).includes("/listings?")) return Response.json({ ok: true, results: [row] });
      if (String(url).endsWith("/listings/publish")) {
        const payload = new Headers(init?.headers).get("x-kiwi-binding-jws")!.split(".")[1]!;
        intents.push(JSON.parse(Buffer.from(payload, "base64url").toString()).publication_intent);
      }
      return fixture.fetchImpl(url, init);
    } });
    const selection = { ...SEL("SKU-A"), repair_quarantine: true as const };
    expect((await service.listPublished()).results[0]).toMatchObject({ republish_required: true, governance_hold: 2 });
    expect((await service.previewChanges([selection])).skipped_inactive[0]?.sku).toBe("SKU-A");
    await expect(service.preview([SEL("SKU-A")])).rejects.toMatchObject({ code: "LISTING_INACTIVE" });
    await expect(service.preview([selection, SEL("SKU-B")])).rejects.toThrow();
    const repair = await service.preview([selection]);
    row.listing_digest = repair.items[0]!.listing_digest.slice(7);
    await expect(service.preview([selection])).rejects.toMatchObject({ code: "REPAIR_REQUIRED" });
    row.listing_digest = "0".repeat(64);
    row.governance_hold = 1;
    expect((await service.commit(repair.draft_id, repair.digest)).failed).toBe(1);
    row.governance_hold = 2;
    expect((await service.commit(repair.draft_id, repair.digest)).succeeded).toBe(1);
    Object.assign(row, { publication_state: "ACTIVE", governance_hold: 0, republish_required: false });
    const ordinary = await service.preview([SEL("SKU-A")]);
    await service.commit(ordinary.draft_id, ordinary.digest);
    expect(intents).toEqual(["repair_quarantine", "update_active"]);
    expect(ordinary.items[0]!.idempotency_key).not.toBe(repair.items[0]!.idempotency_key);
    expect(fixture.stub.publishCalls[0]?.body).not.toHaveProperty("repair_quarantine");
  });

  it.each(["expired", "changed"])("重启后只核对实际发送过的商品，不受过期或改表影响：%s", async reason => {
    const fixture = createFixture();
    let time = Date.now();
    let digest = "";
    const open = () => newService(fixture, { discoveryOnly: true, now: () => new Date(time), fetchImpl: async (url, init) => {
      if (!String(url).includes("/listings?") || !digest) return fixture.fetchImpl(url, init);
      return Response.json({ ok: true, results: [{ listing_id: "lst_original", listing_digest: digest,
        listing_type: "product", source_product_ref: "SKU-A", publication_state: "ACTIVE",
        owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT }] });
    } });
    const initial = open();
    const draft = await initial.preview([SEL("SKU-A")]);
    const unsent = await initial.preview([SEL("SKU-A")]);
    fixture.stub.failSku["SKU-A"] = { status: 503 };
    expect((await initial.commit(draft.draft_id, draft.digest)).pending).toBe(1);
    if (reason === "expired") time += 86400000;
    else {
      const table = productTable(OWNER);
      table.products[1]!.price = 42;
      writeFileSync(fixture.productsFile, JSON.stringify(table));
    }
    digest = draft.items[0]!.listing_digest.slice(7);
    const service = open();
    await expect(service.commit(draft.draft_id, draft.digest)).rejects.toMatchObject({
      code: reason === "expired" ? "PREVIEW_EXPIRED" : "PRODUCTS_CHANGED",
    });
    await expect(service.reconcile(draft.draft_id, "wrong")).rejects.toMatchObject({ code: "DRAFT_DIGEST_MISMATCH" });
    expect((await service.reconcile(unsent.draft_id, unsent.digest)).receipts[0]?.status).not.toBe("succeeded");
    const recovered = await service.reconcile(draft.draft_id, draft.digest);
    expect(recovered.receipts[0]).toMatchObject({ status: "succeeded", listing_id: "lst_original" });
    expect((await open().getDraft(draft.draft_id)).receipts).toEqual(recovered.receipts);
    expect(fixture.stub.publishCalls).toHaveLength(1);
  });

  it("网关响应丢失时只查原内容，不重发，命中同版记录后补齐回执", async () => {
    const fixture = createFixture();
    let digest = "";
    const service = newService(fixture, {discoveryOnly:true, fetchImpl: async (input, init) => {
      if (digest && new URL(String(input)).pathname.endsWith("/listings")) {
        return Response.json({ok:true,results:[{listing_id:"lst_original",listing_digest:digest,
          listing_type:"product",source_product_ref:"SKU-A",publication_state:"ACTIVE",
          owner_agent_id:CATALOG_AGENT,merchant_id:MERCHANT}],next_cursor:null});
      }
      return fixture.fetchImpl(input,init);
    }});
    const draft = await service.preview([SEL("SKU-A")]);
    fixture.stub.failSku["SKU-A"]={status:503};
    const commit = () => service.commit(draft.draft_id,draft.digest);
    expect((await commit()).pending).toBe(1);
    digest = "0".repeat(64);
    expect((await commit()).pending).toBe(1);
    digest = draft.items[0]!.listing_digest.slice(7);
    expect((await commit()).results[0]).toMatchObject({status:"succeeded",listing_id:"lst_original"});
    expect(fixture.stub.publishCalls).toHaveLength(1);
  });

  it("老店开通前的询价不占用开通后首次上报，换绑无需先打开商品列表", async () => {
    const fixture = createFixture();
    const signals: string[] = [];
    let respondBeforeLaunch!: (response: Response) => void;
    const beforeLaunch = new Promise<Response>(resolve => { respondBeforeLaunch = resolve; });
    const service = newService(fixture, {
      discoveryOnly: true,
      reserveTest: () => {},
      fetchImpl: async (url, init) => {
        if (!String(url).endsWith("/launch-signals")) return fixture.fetchImpl(url, init);
        const signed = new Headers(init?.headers).get("x-kiwi-binding-jws")!.split(".")[1]!;
        signals.push(JSON.parse(Buffer.from(signed, "base64url").toString()).binding_id);
        if (signals.length === 1) return beforeLaunch;
        return Response.json({ ok: true, launch_started: true });
      },
    });
    const contact = () => service.recordLaunch!("customer_inquiry");
    contact();
    await vi.waitFor(() => expect(signals).toEqual([BINDING_ID]));
    contact();
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    respondBeforeLaunch(Response.json({ ok: true, launch_started: false }));
    await new Promise(resolve => setImmediate(resolve));
    const requests = fixture.fetchCalls.length;
    contact();
    expect(fixture.fetchCalls).toHaveLength(requests);
    fixture.rebind("new-store-binding");
    contact();
    await vi.waitFor(() => expect(signals).toEqual([BINDING_ID, BINDING_ID, "new-store-binding"]));
  });

  it("买家验证须命中同一商品、发布回执和店铺，点击后才发送一次测试询价", async () => {
    const fixture = createFixture();
    let same = false, sends = 0;
    const db = new DatabaseSync(":memory:");
    const probes = new StoreInquiryTests(db);
    const signals: Array<Record<string,unknown>> = [];
    let proof: string[] = [];
    const digest = "d".repeat(64);
    let observed: Parameters<typeof fetch>[1];
    const service = newService(fixture, {discoveryOnly:true,
      reserveTest: (id,sender) => { probes.reserve(id,sender); proof=[id,sender]; },
      fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/launch-signals")) {
        if (new Headers(init?.headers).has("x-kiwi-binding-jws")) signals.push(JSON.parse(String(init?.body)));
        return Response.json({ok:true});
      }
      if (url.pathname === "/v1/listings/publish") {
        const response = await fixture.fetchImpl(input,init);
        const result = await response.json() as {listing:{listing_digest:string}};
        result.listing.listing_digest=digest;
        return Response.json(result);
      }
      if (url.pathname === "/v1/listings/search") {
        const when = new Date().toISOString();
        return Response.json({results:[{
          listing:{...fixture.stub.publishCalls[0]!.body,listing_id:same?"lst_flp_1":"lst_other",listing_digest:digest,
            publication_state:"ACTIVE",listing_freshness_state:"FRESH",published_at:when,updated_at:when,fresh_until:"2030-01-01"},
          merchant:{merchant_id:MERCHANT,display_name:"Fixture"},
          agent:{catalog_agent_id:CATALOG_AGENT,verification_level:"commerce_verified",freshness_state:"fresh",administrative_state:"active"},
          authority:"discovery_projection",requires_direct_confirmation:true,listing_freshness_state:"FRESH",
        }]});
      }
      if (url.pathname.endsWith("/public-inquiry")) {
        if(init?.method !== "POST") return Response.json({available:true,catalog_agent_id:CATALOG_AGENT});
        sends++;
        observed = init;
        const rpc = JSON.parse(String(init.body));
        return Response.json({jsonrpc:"2.0",id:rpc.id,result:{task:{id:"test-task",status:{state:"working",
          message:{role:"agent",messageId:"reply-id",parts:[{text:"仅本次查看的单价回复"}]},
        }}}});
      }
      return fixture.fetchImpl(input,init);
    }});
    const draft = await service.preview([SEL("SKU-A")]);
    const check = (send:boolean) => service.checkBuyer!(draft.draft_id,"SKU-A",send);
    await expect(check(true)).rejects.toThrow();
    await service.commit(draft.draft_id,draft.digest);
    expect(await check(true)).toMatchObject({search:"not_found",inquiry:"not_sent"});
    same=true;
    expect(await check(false)).toMatchObject({search:"found",inquiry:"not_sent"});
    expect(sends).toBe(0);
    const lookup = vi.spyOn(dns,"lookup").mockResolvedValue([{address:"1.1.1.1",family:4}] as never);
    try {
      const result = await check(true);
      expect(result).toMatchObject({search:"found",inquiry:"received",receipt:"test-task", historical:false,
        keyword:"Widget Alpha", card:{merchant:"Fixture",title:"Widget Alpha",category:"widgets"}, reply_text:"仅本次查看的单价回复"});
      const dir = path.join(fixture.dataDir, "listing-publication", "receipts");
      const checks = (await import("node:fs")).readdirSync(dir).filter(name => name.endsWith(".check"));
      expect(checks).toHaveLength(1);
      expect(JSON.parse(readFileSync(path.join(dir, checks[0]!), "utf8"))).toEqual({
        sku:"SKU-A",listing_id:"lst_flp_1",search:"found",checked_at:result.checked_at,
        inquiry:"received",receipt:"test-task",sent_at:result.sent_at,
      });
      const changed = productTable(OWNER);
      changed.products[0]!.price = 31.5;
      writeFileSync(fixture.productsFile, JSON.stringify(changed));
      const recheck = await check(false);
      expect(recheck).toMatchObject({historical:true,inquiry:"received",receipt:"test-task",sent_at:result.sent_at});
      expect(recheck).not.toHaveProperty("reply_text");
      expect(await check(true)).toMatchObject({historical:true,inquiry:"received",receipt:"test-task"});
      const copy = await service.preview([SEL("SKU-A")]);
      expect(copy.draft_id).not.toBe(draft.draft_id);
      await service.commit(copy.draft_id, copy.digest);
      expect(await service.checkBuyer!(copy.draft_id, "SKU-A", true)).toMatchObject({ inquiry: "received", receipt: "test-task" });
      expect(sends).toBe(1);
      expect(String(observed?.body)).toContain("店主上线测试");
      expect(String(observed?.body)).toContain('"action":"inquiry"');
      expect(String(observed?.body)).toContain('"sku":"SKU-A"');
      expect(proof[1]).toMatch(/^kiwi-inquiry-session-v1:/);
      expect(new StoreInquiryTests(db).matches(proof[0]!,proof[1]!)).toBe(true);
      expect(probes.matches(proof[0]!,"unrelated")).toBe(false);
      db.close();
      expect(signals).toEqual(["found","received"].map(event=>({event,listing_id:"lst_flp_1",digest})));
      expect(String(observed?.body)).not.toContain(NOTE_MARKER);
      expect(new Headers(observed?.headers).has("authorization")).toBe(false);
      expect(new Headers(observed?.headers).has("signature")).toBe(true);
    } finally { lookup.mockRestore(); }
  });

  it("工作台仅发送五项发现字段；库存、价格、介绍、规格、交易链接保留本机", async () => {
    const fixture = createFixture();
    const table = productTable(OWNER);
    Object.assign(table.products[0]!, { stock: 17, trade_platform: "jd", platform_product_id: "100057430155", public_details: { overview: "本机介绍", capacity: "450 mL" } });
    writeFileSync(fixture.productsFile, JSON.stringify(table));
    const bytes = readFileSync(fixture.productsFile, "utf8");
    const service = newService(fixture, { discoveryOnly: true });
    const preview = await service.preview([SEL("SKU-A", "工具")]);
    const listing = preview.items[0]!.listing;
    expect(Object.keys(listing).sort()).toEqual(["attributes", "category", "listing_type", "merchant_id", "owner_agent_id", "source_product_ref", "source_revision", "title"]);
    expect(listing).toMatchObject({ title: "Widget Alpha", category: "工具", attributes: { trade_platform: "jd", status: "active", listed: true } });
    expect(Object.keys(listing.attributes as object).sort()).toEqual(["listed", "status", "trade_platform"]);
    expect(JSON.stringify(listing)).not.toMatch(/stock|price|450 mL|本机介绍|100057430155|item.jd.com|supply_note/);
    await expect(service.commit(preview.draft_id, preview.digest)).resolves.toMatchObject({ status: "succeeded" });
    expect(fixture.stub.publishCalls[0]!.body).toEqual(listing);
    expect(readFileSync(fixture.productsFile,"utf8")).toBe(bytes);
  });
  it("工作台拒绝继续发送旧版包含额外字段的发布草稿，必须重新预览", async () => {
    const fixture = createFixture();
    const legacy = await newService(fixture).preview([SEL("SKU-A")]);
    await expect(newService(fixture, { discoveryOnly: true }).commit(legacy.draft_id, legacy.digest)).rejects.toMatchObject({ code: "DRAFT_CORRUPTED" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("previews and publishes only the merchant's reviewed QA fields for the selected SKU", async () => {
    const fixture = createFixture();
    const table = productTable(OWNER);
    const qa = { overview: "Reusable test cup", features: "Double wall", capacity: "450 mL" };
    writeFileSync(fixture.productsFile, JSON.stringify({ ...table, products: table.products.map((record) =>
      record.sku === "SKU-A" ? { ...record, public_details: qa } : record) }));
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B")]);
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(preview.items[0]?.listing).toMatchObject({ source_product_ref: "SKU-A", summary: qa.overview,
      attributes: { features: qa.features, capacity: qa.capacity } });
    expect(preview.items[1]?.listing).not.toHaveProperty("attributes");
    expect(JSON.stringify(preview)).not.toContain(NOTE_MARKER);
    await expect(service.commit(preview.draft_id, preview.digest)).resolves.toMatchObject({ status: "succeeded" });
    expect(fixture.stub.publishCalls[0]?.body).toEqual(preview.items[0]?.listing);
    const again = await service.preview([SEL("SKU-A")]);
    expect(again.items[0]?.listing).toMatchObject({ summary: qa.overview, attributes: { features: qa.features, capacity: qa.capacity } });
    const setDetails = (value: object, revision?: string) => writeFileSync(fixture.productsFile, JSON.stringify({
      ...table, products: table.products.map((record) => record.sku === "SKU-A" ? {
        ...record, public_details: value, ...(revision === undefined ? {} : { public_details_revision: revision }),
      } : record),
    }));
    setDetails({}, `sha256:${"a".repeat(64)}`);
    await expect(service.commit(again.draft_id, again.digest)).rejects.toMatchObject({ code: "PRODUCTS_CHANGED" });
    const cleared = await service.preview([SEL("SKU-A")]);
    expect(cleared.items[0]?.listing).toMatchObject({ summary: "", attributes: {} });
    expect(fixture.stub.publishCalls).toHaveLength(2);
    await expect(service.commit(cleared.draft_id, cleared.digest)).resolves.toMatchObject({ status: "succeeded" });
    expect(fixture.stub.publishCalls[2]?.body).toEqual(cleared.items[0]?.listing);
    setDetails(qa, `sha256:${"b".repeat(64)}`);
    const restored = await service.preview([SEL("SKU-A")]);
    expect(restored.items[0]?.idempotency_key).not.toBe(preview.items[0]?.idempotency_key);
    expect(restored.items[0]?.listing).toMatchObject({ summary: qa.overview, attributes: { capacity: qa.capacity } });
    setDetails({ ...qa, stock: 120 });
    await expect(service.preview([SEL("SKU-A")])).rejects.toMatchObject({ code: "PRODUCT_TABLE_INVALID" });
  });

  it("reads product QA only from an exact, active and fresh public listing of the signed runtime", async () => {
    const fixture = createFixture();
    writeFileSync(fixture.productsFile, JSON.stringify({ ...productTable(OWNER), merchant_id: MERCHANT }));
    const source = createFileProductSource({ file: fixture.productsFile, merchantId: OWNER });
    expect(findFileProductQaSku(source, "Widget Alpha 的材质是什么？")).toBe("SKU-A");
    expect(findFileProductQaSku(source, "Widget Alpha 和 Widget Beta 的材质是什么？")).toBeUndefined();
    expect(findFileProductQaSku(source, "Widget Paused 的材质是什么？")).toBeUndefined();
    const listing = {
      listing_id: "lst_qa_1", listing_type: "product", source_product_ref: "SKU-A",
      owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT, title: "Published Alpha", category: "widgets",
      summary: "Published introduction", attributes: { material: "Aluminum", private_note: NOTE_MARKER },
      listing_digest: "fixture-digest", publication_state: "ACTIVE", listing_freshness_state: "FRESH",
      published_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-01T00:00:00Z", fresh_until: "2030-01-01T00:00:00Z",
    };
    const row = (patch: Record<string, unknown> = {}) => ({
      listing: { ...listing, ...patch },
      merchant: { merchant_id: MERCHANT, display_name: "Fixture Merchant" },
      agent: { catalog_agent_id: CATALOG_AGENT, verification_level: "commerce_verified", freshness_state: "fresh", administrative_state: "active" },
      listing_freshness_state: "FRESH", authority: "discovery_projection", requires_direct_confirmation: true,
    });
    let results = [row()];
    const read = readPublishedCloudProduct({
      profile: fixture.profile, dataDir: fixture.dataDir, publicOrigin: ORIGIN, catalogUrl: CATALOG, source,
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname !== "/v1/listings/search") return fixture.fetchImpl(input, init);
        expect(url.searchParams.get("q")).toBe("SKU-A");
        expect(url.searchParams.get("merchant_id")).toBe(MERCHANT);
        expect(url.searchParams.get("owner_agent_id")).toBe(CATALOG_AGENT);
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        return Response.json({ results, next_cursor: "" });
      },
    });
    expect(await read("SKU-A")).toEqual({ merchant_id: OWNER, sku: "SKU-A", revision: listing.listing_digest, valid_until: listing.fresh_until,
      fields: { title: "Published Alpha", overview: "Published introduction", material: "Aluminum" } });
    for (const unrelated of [
      row({ source_product_ref: "SKU-AB" }), row({ merchant_id: "other-merchant" }), row({ owner_agent_id: "other-agent" }),
      row({ publication_state: "SUSPENDED" }), row({ listing_freshness_state: "STALE" }),
    ]) {
      results = [unrelated];
      expect(await read("SKU-A")).toBeUndefined();
    }
    results = [];
    expect(await read("SKU-A")).toBeUndefined();
    expect(await read("SKU-PAUSED")).toBeUndefined();
  });

  it("价格泄露断言区分 ISO 时间与数值或文本中的价格", () => {
    expect(() => expectNoPriceLeak({ created_at: "2026-11-18T01:57:29.961Z" })).not.toThrow();
    expect(() => expectNoPriceLeak({ nested: [29.9] })).toThrow();
    expect(() => expectNoPriceLeak({ message: "价格 29.9 元" })).toThrow();
  });

  it("未完成 published 接入时预览拒绝，不回退 owner token", async () => {
    const fixture = createFixture({ enrollmentStatus: "bound" });
    const service = newService(fixture);
    await expect(service.preview([SEL("SKU-A")])).rejects.toMatchObject({ code: "ENROLLMENT_NOT_PUBLISHED" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("文件商品表租户不匹配时预览拒绝（PRODUCT_TABLE_TENANT_MISMATCH）", async () => {
    const fixture = createFixture({ ownerId: "some-other-runtime-owner" });
    const service = newService(fixture);
    await expect(service.preview([SEL("SKU-A")])).rejects.toMatchObject({ code: "PRODUCT_TABLE_TENANT_MISMATCH" });
  });

  it("无接入文件时预览拒绝（LISTING_PUBLISH_NOT_CONNECTED）", async () => {
    const fixture = createFixture();
    rmSync(path.join(fixture.dataDir, "merchant-enrollments.json"));
    const service = newService(fixture);
    await expect(service.preview([SEL("SKU-A")])).rejects.toMatchObject({ code: "LISTING_PUBLISH_NOT_CONNECTED" });
  });

  it("listPublished：如实报告目录中已发布、暂停和撤回的商品状态", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const result = await service.listPublished();
    expect(result.slots).toEqual({ used: 2, total: 5, enabled: true });
    expect(result.results).toEqual([
      { sku: "SKU-A", listing_id: "lst_a", publication_state: "ACTIVE", category: "tools", change_kind: "none" },
      { sku: "SKU-B", listing_id: "lst_b", publication_state: "PAUSED", change_kind: "unknown" },
      { sku: "SKU-C", listing_id: "lst_c", publication_state: "WITHDRAWN", change_kind: "unknown" },
    ]);
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("目录比较不泄漏私有字段，仅来源版本变化仍按原预览规则同步，公开变化优先", async () => {
    const fixture = createFixture();
    const table = productTable(OWNER);
    const product = table.products[0]!;
    product.price = 42;
    const clock = new Date();
    const service = newService(fixture, { now: () => clock });
    const kind = async () => {
      writeFileSync(fixture.productsFile, JSON.stringify(table));
      const status = await service.listPublished();
      expectNoPriceLeak(status);
      return status.results[0]?.change_kind;
    };
    expect(await kind()).toBe("none");
    expect((await service.previewChanges([])).draft).toBeNull();
    product.updated_at = "2026-09-05T00:00:00.000Z";
    expect(await kind()).toBe("revision");
    const changes = (await service.previewChanges([])).draft!;
    expect(changes.items).toEqual((await service.preview([SEL("SKU-A", "tools")])).items);
    Object.assign(product, { category: "new tools" });
    expect(await kind()).toBe("content");
    expect((await service.previewChanges([])).draft?.items[0]?.category).toBe("new tools");
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("发现模式按真实公开属性比较；缺失版本、本地记录或商品表时保留目录状态，差异待核对", async () => {
    const fixture = createFixture();
    const row = {
      listing_type: "product", source_product_ref: "SKU-A", publication_state: "ACTIVE", listing_id: "lst_a",
      owner_agent_id: CATALOG_AGENT, merchant_id: MERCHANT, category: "tools", title: "Widget Alpha",
      source_revision: "file:2026-09-01T00:00:00.000Z", attributes: { listed: true, status: "active", trade_platform: "" },
    };
    const service = newService(fixture, { discoveryOnly: true, fetchImpl: async (input, init) => {
      if (new URL(String(input)).pathname !== `/v1/agents/${CATALOG_AGENT}/listings`) return fixture.fetchImpl(input, init);
      return Response.json({ ok: true, results: [row, { ...row, listing_id: "lst_b", source_product_ref: "SKU-B", source_revision: undefined },
        { ...row, listing_id: "lst_x", source_product_ref: "no-local" }] });
    } });
    const status = await service.listPublished();
    expect(status.results.map(p => p.change_kind)).toEqual(["none", "unknown", "unknown"]);
    expect(status.pending_preview_id).toBeUndefined();
    row.attributes.status = "paused";
    expect((await service.listPublished()).results[0]?.change_kind).toBe("content");
    writeFileSync(fixture.productsFile, "not JSON");
    expect((await service.listPublished()).results[0]).toMatchObject({ publication_state: "ACTIVE", change_kind: "unknown" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("目录签名自查支持超过 50 页；分页重复时停止，不使用不完整状态", async () => {
    const fixture = createFixture();
    let pages = 0;
    let repeat = false;
    const service = newService(fixture, { fetchImpl: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname !== `/v1/agents/${CATALOG_AGENT}/listings`) return fixture.fetchImpl(input, init);
      pages += 1;
      return Response.json({ ok: true, results: [], next_cursor: repeat ? "repeated" : pages < 52 ? `page-${pages}` : null });
    } });
    await expect(service.listPublished()).resolves.toEqual({ results: [] });
    expect(pages).toBe(52);
    repeat = true;
    await expect(service.previewChanges([])).rejects.toMatchObject({ code: "CATALOG_LISTINGS_INCOMPLETE" });
    expect(pages).toBe(54);
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("自动发布跳过未变更及暂停、撤回商品，只选新增或已修改的 SKU", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    expect(await service.previewChanges([])).toEqual({
      draft: null,
      missing_categories: [],
      skipped_inactive: [
        { sku: "SKU-B", publication_state: "PAUSED" },
        { sku: "SKU-C", publication_state: "WITHDRAWN" },
      ],
    });

    const table = productTable(OWNER);
    const updated = { ...table.products[0]!, title: "Updated Alpha" };
    table.products[0] = updated;
    table.products.push({ ...updated, sku: "SKU-NEW" });
    writeFileSync(fixture.productsFile, JSON.stringify(table));
    const partial = await service.previewChanges([]);
    expect(partial.missing_categories).toEqual(["SKU-NEW"]);
    expect(partial.draft?.items.map(({ sku }) => sku)).toEqual(["SKU-A"]);

    const plan = await service.previewChanges([SEL("SKU-NEW", "new tools")]);
    expect(plan.draft?.items.map(({ sku, category }) => ({ sku, category }))).toEqual([
      { sku: "SKU-A", category: "tools" },
      { sku: "SKU-NEW", category: "new tools" },
    ]);
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("预览只读：不产生发布写、不改商品表、投影无价格/库存/私有列，且带冻结幂等键", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B", "tools")]);
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(fixture.fetchCalls).toEqual([
      { method: "GET", path: `/v1/agents/${CATALOG_AGENT}/runtime-binding` },
      { method: "GET", path: "/v1/issuer-keys" },
    ]);
    expect(readFileSync(fixture.productsFile, "utf8")).toBe(fixture.productsBytes);
    expect(preview.items).toHaveLength(2);
    for (const item of preview.items) {
      expect(Object.keys(item.listing).sort()).toEqual([
        "category", "fresh_until", "listing_type", "merchant_id", "owner_agent_id",
        "source_product_ref", "source_revision", "title",
      ]);
      expect(item.listing).not.toHaveProperty("price");
      expect(item.listing).not.toHaveProperty("stock");
      expect(item.idempotency_key).toMatch(/^kiwi-listing:[a-f0-9]{64}$/);
      expect(item.listing_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    }
    expect(preview.items[0]?.listing).toMatchObject({
      listing_type: "product",
      source_product_ref: "SKU-A",
      title: "Widget Alpha",
      category: "widgets",
      merchant_id: MERCHANT,
      owner_agent_id: CATALOG_AGENT,
    });
    // 有效期 2030 远于 30 天窗口 → fresh_until 取窗口上限（约 30 天后）。
    const freshMs = Date.parse(String(preview.items[0]?.listing.fresh_until));
    expect(freshMs).toBeGreaterThan(Date.now());
    expect(freshMs).toBeLessThanOrEqual(Date.now() + 30 * 86_400_000 + 60_000);
    // 序列化响应不含价格、私有供货说明与 enrollment 凭据。
    const text = JSON.stringify(preview);
    expectNoPriceLeak(preview);
    expect(text).not.toContain(NOTE_MARKER);
    expect(text).not.toContain(GRANT_MARKER);
    expect(preview.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(preview.expires_at > preview.created_at).toBe(true);
  });

  it("选择校验：空选择/重复 SKU/未知 SKU/暂停/过期/分类必填", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    await expect(service.preview([])).rejects.toMatchObject({ code: "INVALID_SELECTION" });
    await expect(service.preview([SEL("SKU-A"), SEL("SKU-A")])).rejects.toMatchObject({ code: "INVALID_SELECTION" });
    await expect(service.preview([SEL("SKU-NOPE")])).rejects.toMatchObject({ code: "SKU_UNKNOWN" });
    await expect(service.preview([SEL("SKU-PAUSED")])).rejects.toMatchObject({ code: "PRODUCT_PAUSED" });
    await expect(service.preview([SEL("SKU-EXPIRED")])).rejects.toMatchObject({ code: "PRODUCT_EXPIRED" });
    await expect(service.preview([{ sku: "SKU-A", category: "   " }])).rejects.toMatchObject({ code: "CATEGORY_REQUIRED" });
    await expect(service.preview([{ sku: "SKU-A", category: undefined as unknown as string }])).rejects.toMatchObject({ code: "CATEGORY_REQUIRED" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("commit：digest 不符 / 预览过期 / 商品快照变化 / 绑定变更 均拒绝且零发布写", async () => {
    const fixture = createFixture();
    // 假时钟锚在真实当前时间附近：canonicalizeCatalogListing 用真实时钟校验
    // fresh_until TTL，假时钟偏离过远会被上游拒绝。
    const nowMs = Date.now() - 5_000;
    let current = nowMs;
    const service = newService(fixture, { now: () => new Date(current), previewTtlMs: 60_000 });
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B")]);
    expect(fixture.stub.publishCalls).toHaveLength(0);

    await expect(service.commit(preview.draft_id, `sha256:${"0".repeat(64)}`))
      .rejects.toMatchObject({ code: "DRAFT_DIGEST_MISMATCH" });

    current += 61_000;
    await expect(service.commit(preview.draft_id, preview.digest))
      .rejects.toMatchObject({ code: "PREVIEW_EXPIRED" });
    current = nowMs;

    // 绑定身份变更（重新 enrollment 到新 binding）→ 冻结绑定不匹配。
    fixture.rebind("binding_flp_002");
    await expect(service.commit(preview.draft_id, preview.digest))
      .rejects.toMatchObject({ code: "BINDING_CHANGED" });
    fixture.rebind(BINDING_ID);

    // 商品表变化 → 快照 digest 不匹配。
    const table = JSON.parse(fixture.productsBytes) as { products: Array<Record<string, unknown>> };
    table.products.push({
      sku: "SKU-D", title: "Widget Delta", currency: "CNY", unit: "piece", price: 3,
      updated_at: "2026-09-06T00:00:00.000Z", valid_until: "2030-01-01T00:00:00.000Z", status: "active",
    });
    writeFileSync(fixture.productsFile, `${JSON.stringify(table, null, 2)}\n`, { mode: 0o600 });
    await expect(service.commit(preview.draft_id, preview.digest))
      .rejects.toMatchObject({ code: "PRODUCTS_CHANGED" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("commit 成功：frozen payload 签名发布、回执持久、getDraft 可读；路径与凭据边界成立", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B")]);
    const result = await service.commit(preview.draft_id, preview.digest);
    expect(result.status).toBe("succeeded");
    expect(result.succeeded).toBe(2);
    expect(result.results.map((r) => r.listing_id)).toEqual(["lst_flp_1", "lst_flp_2"]);
    expect(fixture.stub.publishCalls).toHaveLength(2);

    // 幂等键 = bindingId + payload digest（与 product-publish.ts 同策略）。
    expect(fixture.stub.publishCalls[0]?.key).toBe(preview.items[0]?.idempotency_key);
    expect(fixture.stub.publishCalls[1]?.key).toBe(preview.items[1]?.idempotency_key);

    // 重启/重放同一 commit：不再产生新的发布调用，回执照实返回。
    const replay = await service.commit(preview.draft_id, preview.digest);
    expect(replay.status).toBe("succeeded");
    expect(fixture.stub.publishCalls).toHaveLength(2);

    expect((await newService(fixture).listPublished()).recent_draft_id).toBe(preview.draft_id);
    const view = await service.getDraft(preview.draft_id);
    expect(view.found).toBe(true);
    expect(view.draft?.draft_id).toBe(preview.draft_id);
    expect(view.receipts.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
    const viewText = JSON.stringify(view);
    expect(viewText).not.toContain(GRANT_MARKER);
    expect(viewText).not.toContain(NOTE_MARKER);
    expectNoPriceLeak(view);

    // 路径校验：用户输入永不拼路径；格式非法立即拒绝。
    await expect(service.getDraft("../../../../etc/passwd")).rejects.toMatchObject({ code: "INVALID_DRAFT_ID" });
    await expect(service.getDraft("not-a-draft-id")).rejects.toMatchObject({ code: "INVALID_DRAFT_ID" });
    await expect(service.commit("../escape", preview.digest)).rejects.toMatchObject({ code: "INVALID_DRAFT_ID" });
    const missing = await service.getDraft(`flp_${Date.now().toString(36)}_${"0".repeat(12)}`);
    expect(missing.found).toBe(false);

    // 私钥与 enrollment 文件权限：0600，目录 0700（落盘纪律）。
    const keyStat = (await import("node:fs")).statSync(path.join(fixture.dataDir, "a2a-signing-key.json"));
    expect(keyStat.mode & 0o777).toBe(0o600);
  });

  it("部分失败如实返回 partial；续办只用同 payload 同键，成功项不再重发，且绝不撤回他人 listing", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B"), SEL("SKU-C")]);
    fixture.stub.failSku["SKU-B"] = { status: 410 };
    fixture.stub.failSku["SKU-C"] = { status: 503 };
    const first = await service.commit(preview.draft_id, preview.digest);
    expect(first.status).toBe("partial");
    expect(first.succeeded).toBe(1);
    expect(first.failed).toBe(1);
    expect(first.pending).toBe(1);
    const bySku = new Map(first.results.map((r) => [r.sku, r]));
    expect(bySku.get("SKU-A")).toMatchObject({ status: "succeeded", listing_id: "lst_flp_1" });
    expect(bySku.get("SKU-B")).toMatchObject({ status: "failed", code: "LISTINGS_CAPACITY_EXCEEDED" });
    expect(bySku.get("SKU-C")).toMatchObject({ status: "pending" });
    const firstText = JSON.stringify(first);
    expect(firstText).not.toContain(GRANT_MARKER);
    // pending 回执统一通用码，不带任何原始错误文本/远端字符串反射。
    expect(bySku.get("SKU-C")?.code).toBe("PUBLISH_UNCERTAIN");

    // 续办：SKU-C 恢复（同键同 payload），SKU-A 不重发，SKU-B 维持稳定拒绝。
    const keysBefore = new Set(fixture.stub.publishCalls.map((c) => c.key));
    fixture.stub.failSku["SKU-C"] = undefined;    const second = await service.commit(preview.draft_id, preview.digest);
    expect(second.status).toBe("partial");
    expect(second.succeeded).toBe(2);
    expect(second.failed).toBe(1);
    const skuACalls = fixture.stub.publishCalls.filter((c) => c.body["source_product_ref"] === "SKU-A");
    expect(skuACalls).toHaveLength(1);
    const skuCCalls = fixture.stub.publishCalls.filter((c) => c.body["source_product_ref"] === "SKU-C");
    expect(skuCCalls).toHaveLength(2);
    expect(new Set(skuCCalls.map((c) => c.key))).toEqual(new Set([preview.items[2]?.idempotency_key]));
    // SKU-C 两次调用 payload 逐字相同（frozen payload 续办）。
    expect(JSON.stringify(skuCCalls[0]?.body)).toBe(JSON.stringify(skuCCalls[1]?.body));
    // 没有引入新的幂等键（无重复 listing 风险）。
    expect(fixture.stub.publishCalls.every((c) => keysBefore.has(c.key))).toBe(true);

    // 本内核从不调用 withdraw / delete。
    expect(fixture.fetchCalls.every((c) => !c.path.includes("/withdraw") && c.method !== "DELETE")).toBe(true);
  });

  it("并发 commit 不会产生重复 listing（同键回放原结果）", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B")]);
    const [left, right] = await Promise.all([
      service.commit(preview.draft_id, preview.digest),
      service.commit(preview.draft_id, preview.digest),
    ]);
    expect(left.status).toBe("succeeded");
    expect(right.status).toBe("succeeded");
    // 每个 SKU 只有一个稳定幂等键；同键两次调用由桩回放同一 listing_id。
    const keysBySku = new Map<string, Set<string>>();
    for (const call of fixture.stub.publishCalls) {
      const sku = String(call.body["source_product_ref"]);
      keysBySku.set(sku, (keysBySku.get(sku) ?? new Set()).add(call.key));
    }
    for (const keys of keysBySku.values()) expect(keys.size).toBe(1);
    const ids = new Set([
      ...(left.results.map((r) => r.listing_id)),
      ...(right.results.map((r) => r.listing_id)),
    ]);
    expect(ids.size).toBe(2);
  });

  it("重新预览生成同内容同幂等键（跨草稿续办仍无重复）", async () => {
    const fixture = createFixture();
    const nowMs = Date.now() - 5_000;
    const service = newService(fixture, { now: () => new Date(nowMs) });
    const first = await service.preview([SEL("SKU-A")]);
    const second = await service.preview([SEL("SKU-A")]);
    expect(second.draft_id).not.toBe(first.draft_id);
    // 摘要覆盖完整冻结内容（含 draft_id，防摘要跨草稿重放）→ 不同草稿摘要不同；
    // 跨草稿防重复靠的是内容派生的幂等键一致。
    expect(second.digest).not.toBe(first.digest);
    expect(second.items[0]?.idempotency_key).toBe(first.items[0]?.idempotency_key);
    await service.commit(first.draft_id, first.digest);
    const result = await service.commit(second.draft_id, second.digest);
    // 第二份草稿没有第一份的回执 → 会重发请求，但幂等键相同（内容派生），
    // Catalog 回放原结果：**远端永远只有一条 listing**，不产生重复。
    expect(result.status).toBe("succeeded");
    expect(fixture.stub.publishCalls).toHaveLength(2);
    expect(fixture.stub.publishCalls[1]?.key).toBe(fixture.stub.publishCalls[0]?.key);
    expect(fixture.stub.listingIdByKey.size).toBe(1);
    expect(result.results[0]?.listing_id).toBe("lst_flp_1");
  });

  it("草稿完整性：篡改冻结正文/digest/幂等键任一处，commit 拒绝且零发布写", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B")]);
    const draftFile = path.join(fixture.dataDir, "listing-publication", "drafts", `${preview.draft_id}.json`);

    // 篡改 payload（保持原 digest）→ 重算摘要不符。
    const original = JSON.parse(readFileSync(draftFile, "utf8")) as Record<string, unknown>;
    const items = original["items"] as Array<Record<string, unknown>>;
    (items[0]!["listing"] as Record<string, unknown>)["title"] = "Tampered Title";
    writeFileSync(draftFile, `${JSON.stringify(original, null, 2)}\n`, { mode: 0o600 });
    await expect(service.commit(preview.draft_id, preview.digest))
      .rejects.toMatchObject({ code: "DRAFT_CORRUPTED" });
    expect(fixture.stub.publishCalls).toHaveLength(0);

    // 只改 digest 字段（正文未动）→ 重算摘要与存储 digest 不符。
    const digestOnly = JSON.parse(fixture.productsBytes ? readFileSync(draftFile, "utf8") : "{}") as Record<string, unknown>;
    void digestOnly;
    const restored = JSON.parse(readFileSync(draftFile, "utf8")) as Record<string, unknown>;
    restored["items"] = items.map((item, index) => index === 0
      ? { ...(item as Record<string, unknown>), listing: { ...((item as Record<string, unknown>)["listing"] as Record<string, unknown>), title: "Widget Alpha" } }
      : item);
    restored["digest"] = `sha256:${"f".repeat(64)}`;
    writeFileSync(draftFile, `${JSON.stringify(restored, null, 2)}\n`, { mode: 0o600 });
    await expect(service.commit(preview.draft_id, preview.digest))
      .rejects.toMatchObject({ code: "DRAFT_CORRUPTED" });

    // 篡改幂等键（内容与 digest 自洽重建后仍须被逐项派生链核对拦下）。
    // 用真实重算流程无法伪造自洽文件（攻击者无签名链），这里验证派生链核对本身：
    const coherent = JSON.parse(readFileSync(draftFile, "utf8")) as Record<string, unknown>;
    coherent["digest"] = preview.digest;
    const coherentItems = coherent["items"] as Array<Record<string, unknown>>;
    coherentItems[0]!["idempotency_key"] = "kiwi-listing:" + "0".repeat(64);
    // 同步重算 digest 使其"自洽"（模拟有能力重算摘要的篡改者）。
    const { createHash } = await import("node:crypto");
    const { canonicalize } = await import("../src/negotiation/jcs.js");
    const { digest: _omit, ...frozen } = coherent as Record<string, unknown> & { digest?: string };
    coherent["digest"] = `sha256:${createHash("sha256").update(canonicalize(frozen), "utf8").digest("hex")}`;
    writeFileSync(draftFile, `${JSON.stringify(coherent, null, 2)}\n`, { mode: 0o600 });
    await expect(service.commit(preview.draft_id, preview.digest))
      .rejects.toMatchObject({ code: "DRAFT_CORRUPTED" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });

  it("未知远端拒绝码归并为通用码，不反射远端字符串", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A")]);
    fixture.stub.failSku["SKU-A"] = { status: 410, code: "BRAND_NEW_GOVERNANCE_WORDING_XYZ" };
    const result = await service.commit(preview.draft_id, preview.digest);
    expect(result.status).toBe("failed");
    expect(result.results[0]).toMatchObject({ status: "failed", code: "LISTING_PUBLISH_REJECTED" });
    expect(JSON.stringify(result)).not.toContain("BRAND_NEW_GOVERNANCE_WORDING_XYZ");
  });

  it("逐项持久化：后续项失败时已成功项的回执已原子落盘；并发 commit 回执收敛不覆盖", async () => {
    const fixture = createFixture();
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A"), SEL("SKU-B"), SEL("SKU-C")]);
    fixture.stub.failSku["SKU-B"] = { status: 503 };
    fixture.stub.failSku["SKU-C"] = { status: 410, code: "LISTINGS_GOVERNANCE_HOLD" };
    const result = await service.commit(preview.draft_id, preview.digest);
    expect(result.status).toBe("partial");
    // 模拟"进程在第二个商品前崩溃"：首个成功项的回执在盘上可独立恢复。
    const receiptsFile = path.join(fixture.dataDir, "listing-publication", "receipts", `${preview.draft_id}.receipts.json`);
    const stored = JSON.parse(readFileSync(receiptsFile, "utf8")) as { items: Record<string, { status: string; listing_id?: string }> };
    expect(stored.items["SKU-A"]).toMatchObject({ status: "succeeded", listing_id: "lst_flp_1" });
    expect(stored.items["SKU-C"]).toMatchObject({ status: "failed", code: "LISTINGS_GOVERNANCE_HOLD" });

    // 并发两个 commit（SKU-B 仍不可达）：SKU-A 均不重发、回执合并后仍收敛为 succeeded。
    fixture.stub.failSku["SKU-C"] = undefined;
    await Promise.all([
      service.commit(preview.draft_id, preview.digest),
      service.commit(preview.draft_id, preview.digest),
    ]);
    const final = JSON.parse(readFileSync(receiptsFile, "utf8")) as { items: Record<string, { status: string }> };
    expect(final.items["SKU-A"]).toMatchObject({ status: "succeeded", listing_id: "lst_flp_1" });
    expect(final.items["SKU-B"]?.status).toBe("pending");
    expect(final.items["SKU-C"]).toMatchObject({ status: "succeeded" });
    // 全程每个 sku 至多一个幂等键（远端不可能出现重复对象）。
    const keysBySku = new Map<string, Set<string>>();
    for (const call of fixture.stub.publishCalls) {
      const sku = String(call.body["source_product_ref"]);
      keysBySku.set(sku, (keysBySku.get(sku) ?? new Set()).add(call.key));
    }
    for (const keys of keysBySku.values()) expect(keys.size).toBe(1);
  });

  it("same-draft concurrent service instances serialize publication and reuse the persisted success", async () => {
    const fixture = createFixture();
    const originalFetch = fixture.fetchImpl;
    let active = 0;
    let maxActive = 0;
    fixture.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      if (args[1]?.method === "POST") {
        active += 1;
        maxActive = Math.max(maxActive, active);
        try {
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
          return await originalFetch(...args);
        } finally { active -= 1; }
      }
      return await originalFetch(...args);
    }) as typeof fetch;
    const first = newService(fixture);
    const second = newService(fixture);
    const draft = await first.preview([SEL("SKU-A")]);
    const results = await Promise.all([first.commit(draft.draft_id, draft.digest), second.commit(draft.draft_id, draft.digest)]);
    expect(results.every((result) => result.status === "succeeded")).toBe(true);
    expect(maxActive).toBe(1);
    expect(fixture.stub.publishCalls).toHaveLength(1);
  });
  it("目录与文件守卫：dataDir 宽权限 / drafts 软链 均拒绝；0600/0700 落盘", async () => {
    const loose = createFixture();
    const { chmodSync } = await import("node:fs");
    chmodSync(loose.dataDir, 0o755);
    // preview 先过 enrollment 读取守卫（上游同样拒绝宽权限 dataDir），两层守卫
    // 任一生效均为拒绝：ENROLLMENT_STORAGE_PERMISSIONS（上游）或
    // DATA_DIR_PERMISSIONS（本内核写路径纵深防御）。
    await expect(newService(loose).preview([SEL("SKU-A")]))
      .rejects.toMatchObject({ code: expect.stringMatching(/_PERMISSIONS$/) });
    chmodSync(loose.dataDir, 0o700);

    const linked = createFixture();
    const draftsDir = path.join(linked.dataDir, "listing-publication", "drafts");
    const { mkdirSync, symlinkSync, rmSync } = await import("node:fs");
    const outside = mkdtempSync(path.join(tmpdir(), "kiwi-flp-outside-"));
    dirs.push(outside);
    rmSync(draftsDir, { recursive: true, force: true });
    mkdirSync(path.join(linked.dataDir, "listing-publication"), { recursive: true });
    symlinkSync(outside, draftsDir, "dir");
    await expect(newService(linked).preview([SEL("SKU-A")]))
      .rejects.toMatchObject({ code: "DATA_DIR_PERMISSIONS" });

    // 正常流：草稿与回执文件 0600。
    const ok = createFixture();
    const okService = newService(ok);
    const preview = await okService.preview([SEL("SKU-A")]);
    const draftFile = path.join(ok.dataDir, "listing-publication", "drafts", `${preview.draft_id}.json`);
    const { statSync } = await import("node:fs");
    expect(statSync(draftFile).mode & 0o777).toBe(0o600);
    await okService.commit(preview.draft_id, preview.digest);
    const receiptsFile = path.join(ok.dataDir, "listing-publication", "receipts", `${preview.draft_id}.receipts.json`);
    expect(statSync(receiptsFile).mode & 0o777).toBe(0o600);
  });
});

describe("A409 fixture trust boundary", () => {
  it.each(["missing", "bad_thumbprint", "bad_signature"] as const)("issuer %s refuses before publication without credential fallback", async (fault) => {
    const fixture = createFixture();
    const original = fixture.fetchImpl;
    fixture.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      const response = await original(...args);
      const pathname = new URL(String(args[0])).pathname;
      const document = await response.json() as Record<string, unknown>;
      if (pathname === "/v1/issuer-keys") {
        if (fault === "missing") document["keys"] = [];
        else if (fault === "bad_thumbprint") {
          const keys = document["keys"] as Record<string, unknown>[];
          keys[0]!["thumbprint"] = `sha256:${"c".repeat(64)}`;
        }
      } else if (fault === "bad_signature" && pathname.endsWith("/runtime-binding")) {
        const parts = String(document["claims_jws"]).split(".");
        const signature = parts[2]!;
        parts[2] = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
        document["claims_jws"] = parts.join(".");
      }
      return Response.json(document, { status: response.status, headers: response.headers });
    }) as typeof fetch;
    await expect(newService(fixture).preview([SEL("SKU-A")])).rejects.toMatchObject({ code: "RESPONSE_INVALID" });
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(fixture.fetchCalls).toEqual([
      { method: "GET", path: `/v1/agents/${CATALOG_AGENT}/runtime-binding` },
      { method: "GET", path: "/v1/issuer-keys" },
    ]);
    expect(readFileSync(fixture.productsFile, "utf8")).toBe(fixture.productsBytes);
  });
});


describe("marketplace product table → public listing → buyer candidate", () => {
  it.each([
    ["jd", "100301440825", "https://item.jd.com/100301440825.html"],
    ["taobao", "900719925474099312345", "https://item.taobao.com/item.htm?id=900719925474099312345"],
    ["tmall", "123456789", "https://detail.tmall.com/item.htm?id=123456789"],
  ])("%s public product URL survives actual publication and buyer shortlist", async (platform, id, url) => {
    const fixture = createFixture();
    const table = JSON.parse(fixture.productsBytes);
    table.products[0].trade_platform = platform;
    table.products[0].platform_product_id = id;
    writeFileSync(fixture.productsFile, JSON.stringify(table), { mode: 0o600 });
    const service = newService(fixture);
    const preview = await service.preview([SEL("SKU-A")]);
    expect(preview.items[0]?.listing).toMatchObject({
      handoff_destination_types: ["external_checkout_url"], handoff_destination_ref: url,
    });
    const receipt = await service.commit(preview.draft_id, preview.digest);
    expect(receipt.status).toBe("succeeded");
    const published = fixture.stub.publishCalls[0]?.body;
    expect(published?.handoff_destination_ref).toBe(url);
    expect(published).not.toHaveProperty("price");
    expect(JSON.stringify(published)).not.toContain(NOTE_MARKER);

    const db = new DatabaseSync(":memory:");
    try {
      migrateMemorySchema(db);
      const now = preview.created_at;
      const principal = "buyer-agent:marketplace-link-test";
      db.prepare("INSERT INTO principals (principal_id,owner_id,role,locale,timezone,memory_schema_version,created_at,updated_at) VALUES (?, 'buyer-link-test', 'buyer', 'zh-CN', 'Asia/Shanghai', 2, ?, ?)").run(principal, now, now);
      const store = new BuyerTaskStore({ db, principalId: principal, now: () => now });
      const catalogSource = { searchListings: async () => [{
        listing: { ...published, listing_id: receipt.results[0]?.listing_id, listing_digest: preview.items[0]?.listing_digest,
          publication_state: "ACTIVE", listing_freshness_state: "FRESH", published_at: now, updated_at: now },
        merchant: { merchant_id: MERCHANT, display_name: "Fixture merchant" },
        agent: { catalog_agent_id: CATALOG_AGENT, verification_level: "commerce_verified", freshness_state: "fresh", administrative_state: "active" },
        listing_freshness_state: "FRESH", authority: "discovery_projection", requires_direct_confirmation: true,
      }] } as unknown as KiwiCatalogSource;
      const tools = buildBuyerTools({store, connector: new FakeCommerceConnector([]), profile: testBuyerProfile(), catalogSource, now: () => now});
      const search = tools.find((tool) => tool.name === "search_listings")!;
      const result = await search.execute("marketplace-search", {need_description: "Widget Alpha"});
      const raw = result.content.map((c) => "text" in c ? c.text : "").join("\n");
      const body = /^<kiwi_external_data_[a-z_]+>\n([\s\S]*)\n<\/kiwi_external_data_[a-z_]+>$/.exec(raw)?.[1] ?? raw;
      const rows = JSON.parse(body);
      expect(rows[0]?.handoff_destination_ref).toBe(url);
      expect(rows[0]?.handoff_destination_types).toEqual(["external_checkout_url"]);
      const task = store.createTask({goal_text: "Find a Widget", intent:{category:"widgets"}, constraints:{}, idempotency_key:"marketplace-task"});
      const ready = store.transitionTask({task_id:task.task_id,to:"ready",expected_version:task.version,event_type:"status_changed",origin:"user",idempotency_key:"marketplace-ready"});
      await tools.find((tool) => tool.name === "shortlist_listing")!.execute("marketplace-shortlist", {task_id:ready.task_id,listing_id:rows[0].listing_id,owner_agent_id:rows[0].owner_agent_id,handoff_destination_types:rows[0].handoff_destination_types,handoff_destination_ref:rows[0].handoff_destination_ref});
      expect(store.taskEvents(ready.task_id).find((event) => event.type === "candidate_shortlisted")?.payload.handoff_destination_ref).toBe(url);
      expect(store.taskEvents(ready.task_id).some((event) => /order|payment|handoff_delivered/.test(event.type))).toBe(false);
    } finally { db.close(); }
  });
});


describe("actual Hermes kiwi_search preserves published marketplace URLs", () => {
  it.each([
    ["jd", "100301440825", "https://item.jd.com/100301440825.html"],
    ["taobao", "900719925474099312345", "https://item.taobao.com/item.htm?id=900719925474099312345"],
    ["tmall", "123456789", "https://detail.tmall.com/item.htm?id=123456789"],
  ])("%s file publication → schema-validated Catalog HTTP → MerchantIndex → BuyerService → MCP", async (platform, id, url) => {
    const fixture = createFixture();
    const table = JSON.parse(fixture.productsBytes);
    table.products[0].trade_platform = platform;
    table.products[0].platform_product_id = id;
    writeFileSync(fixture.productsFile, JSON.stringify(table), {mode:0o600});
    const publication = newService(fixture);
    const preview = await publication.preview([SEL("SKU-A")]);
    const receipt = await publication.commit(preview.draft_id, preview.digest);
    expect(receipt.status).toBe("succeeded");
    const published = fixture.stub.publishCalls[0]!.body;
    const now = preview.created_at;
    const requested: string[] = [];
    // Only transport is mocked: the original KiwiCatalogSource validates each
    // real generated/published listing DTO; no source, index or service callback is replaced.
    const fetchImpl = (async (input: string | URL | Request) => {
      const pathname = new URL(String(input)).pathname;
      requested.push(pathname);
      if (pathname === "/v1/listings/search") return Response.json({results:[{
        listing:{...published,listing_id:receipt.results[0]!.listing_id,listing_digest:preview.items[0]!.listing_digest,publication_state:"ACTIVE",listing_freshness_state:"FRESH",published_at:now,updated_at:now},
        merchant:{merchant_id:MERCHANT,display_name:"Fixture merchant"},
        agent:{catalog_agent_id:CATALOG_AGENT,verification_level:"commerce_verified",freshness_state:"fresh",administrative_state:"active"},
        listing_freshness_state:"FRESH",authority:"discovery_projection",requires_direct_confirmation:true,
      }],next_cursor:null});
      if (pathname === "/v1/agents/search") return Response.json({results:[{
        catalog_agent_id:CATALOG_AGENT,principal_type:"merchant",merchant_id:MERCHANT,display_name:"Fixture merchant",canonical_domain:"shop.example",agent_card_url:ORIGIN+"/.well-known/agent-card.json",capabilities:["com.harrylabsj.kiwi.shopping.negotiation"],hosting_mode:"direct_only",verification_level:"commerce_verified",freshness_state:"fresh",administrative_state:"active",created_at:now,updated_at:now,
      }],next_cursor:null});
      if (pathname === "/v1/merchant-publications/search") return Response.json({results:[],next_cursor:null});
      throw new Error("unexpected fixture route "+pathname);
    }) as typeof fetch;
    const index = new KiwiCatalogMerchantIndex({baseUrl:CATALOG,fetchImpl,now:()=>now});
    const store = new TaskApprovalStore({dbPath:":memory:"});
    try {
      const service = new KiwiBuyerService({store,principal:"fixture-buyer",buyerAgentId:"fixture-agent",sessionId:"fixture-session",now:()=>now,merchantIndex:index,delegationPolicy:{policy_id:"fixture-policy",expires_at:"2099-01-01T00:00:00Z",actions:{discover:{mode:"auto"},accept_nonbinding:{mode:"ask"},handoff:{mode:"ask"},payment:{mode:"never"}}}});
      const output = await buildKiwiTools(service).find((tool)=>tool.name==="kiwi_search")!.handle({query:"Widget Alpha"});
      expect(output.isError).not.toBe(true);
      const result = JSON.parse(output.content.map((item)=>item.type==="text"?item.text:"").join("\n"));
      expect(result.network_search.status).toBe("completed");
      expect(result.merchants).toHaveLength(1);
      const product = result.merchants[0].products[0];
      expect(product.handoff_destination_ref).toBe(url);
      expect(product.handoff_destination_types).toEqual(["external_checkout_url"]);
      expect(product.basis).toBe("merchant_listed");
      expect(product.authority).toBe("discovery_projection");
      expect(product.price).toEqual({kind:"to_be_quoted"});
      expect(product).not.toHaveProperty("paid");
      expect(requested.sort()).toEqual(["/v1/agents/search","/v1/listings/search","/v1/merchant-publications/search"]);
    } finally { store.close(); }
  });
});
