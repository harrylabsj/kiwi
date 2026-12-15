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
import { checkPublicationRollback } from "../src/cloud/publication-review.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

import { signedListingDigest } from "../src/cloud/listing-publisher.js";
import { productRevision } from "../src/cloud/product-edit.js";
import { createProductPublisher, excelBatchDigest } from "../src/cloud/merchant-excel.js";
import { createFileProductSource, loadProductTableSnapshot } from "../src/cloud/product-source.js";
import { readSelectedWorkbook, publishSelectedWorkbook } from "../src/workbuddy-adapter/publish-excel.js";
import { singleSheetXlsx, columnName, xmlEscape } from "../src/fs/office-xml.js";
import { DEFAULT_TRADE_PLATFORM_RULES } from "../src/handoff/trade-platform-rules.js";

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

function excelFixture(now = () => new Date()) {
  const fixture = createFixture();
  const original = productTable(OWNER);
  const first = {...original.products[0],stock:9,category:"tools"};
  const table = {...original,merchant_id:MERCHANT,products:[first,original.products[1]]};
  writeFileSync(fixture.productsFile,JSON.stringify(table));
  const makeBoth = () => createProductPublisher({
    merchantId:OWNER, dataDir:fixture.dataDir, productsFile:fixture.productsFile,
    publication:newService(fixture,{discoveryOnly:true,now}), operating:()=>true,now,
    refreshRules:async()=>DEFAULT_TRADE_PLATFORM_RULES,
  });
  const file = path.join(fixture.dataDir,"五金 商品.xlsx");
  const save = (grid:string[][]) => {
    const rows = grid.map((cells,r) => '<row r="'+(r+1)+'">'+cells.map((value,c)=>
      '<c r="'+columnName(c)+(r+1)+'" t="inlineStr"><is><t>'+xmlEscape(value)+'</t></is></c>').join("")+'</row>').join("");
    writeFileSync(file,singleSheetXlsx("商品",'<worksheet><sheetData>'+rows+'</sheetData></worksheet>'));
    return readSelectedWorkbook(file);
  };
  const read = () => loadProductTableSnapshot(fixture.productsFile,OWNER).records;
  return {fixture,makeBoth,make:()=>makeBoth().publishExcel,receipt:()=>makeBoth().excelReceipt,retry:()=>makeBoth().retryExcel,edit:()=>makeBoth().editProduct,renew:()=>makeBoth().renewProduct,read,save,file};
}

describe("商品资料续期",()=>{
  it("原资料已过期时从店铺当前时间起算，原价格库存及私有资料不变。重启后原请求不叠加",async()=>{
    let time=Date.now();
    const {fixture,read,renew}=excelFixture(()=>new Date(time));
    const table=JSON.parse(readFileSync(fixture.productsFile,"utf8"));
    table.products[0].valid_until=new Date(time-86400000).toISOString();
    writeFileSync(fixture.productsFile,JSON.stringify(table));
    const [old,other]=read();
    const authority=createFileProductSource({file:fixture.productsFile,merchantId:OWNER,now:()=>time});
    expect(authority.describeSku("SKU-A")).toMatchObject({available:false,code:"PRODUCT_EXPIRED"});
    const args={sku:"SKU-A",expected_revision:productRevision(OWNER,old!),extend_days:30};
    const result=await renew()(args,"alice");
    const until=new Date(time+30*86400000).toISOString();
    expect(result).toMatchObject({status:"succeeded",replay:false,published:0,catalog_sync:"not_needed",
      renewal:{prior:old!.valid_until,valid_until:until,paused:false}});
    expect(read()[0]).toEqual({...old,valid_until:until,updated_at:new Date(time).toISOString()});
    expect(read()[1]).toEqual(other);
    expect(authority.describeSku("SKU-A")).toEqual({available:true});
    expect(JSON.stringify(result)).not.toContain(NOTE_MARKER);
    const saved=readFileSync(fixture.productsFile);
    time+=60000;
    expect(await renew()(args,"alice")).toEqual({...result,replay:true});
    expect(await renew()({...args,extend_days:31},"alice")).toMatchObject({code:"PRODUCT_CHANGED"});
    expect(await renew()(args,"bob")).toMatchObject({code:"PRODUCT_CHANGED"});
    expect(readFileSync(fixture.productsFile)).toEqual(saved);
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(fixture.fetchCalls.every(r=>r.method==="GET")).toBe(true);
  });
  it("模拟续期写表后进程退出。恢复时核对同一回执，不重复延长或创建发布草稿",async()=>{
    const {fixture,read,renew}=excelFixture();
    const original=loadProductTableSnapshot(fixture.productsFile,OWNER).digest;
    const args={sku:"SKU-A",expected_revision:productRevision(OWNER,read()[0]!),extend_days:14};
    const receipt=await renew()(args,"owner");
    expect(receipt.status).toBe("succeeded");
    const file=path.join(fixture.dataDir,"excel-publications",receipt.operation+".json");
    const journal=JSON.parse(readFileSync(file,"utf8"));
    writeFileSync(file,JSON.stringify({...journal,preparing:original}));
    const saved=readFileSync(fixture.productsFile);
    expect(await renew()(args,"owner")).toEqual({...receipt,replay:true});
    expect(JSON.parse(readFileSync(file,"utf8"))).not.toHaveProperty("preparing");
    writeFileSync(file,JSON.stringify({...journal,privateOnly:false}));
    expect(await renew()(args,"owner")).toMatchObject({status:"unknown"});
    expect(readFileSync(fixture.productsFile)).toEqual(saved);
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });
  it("有效商品从原截止起算。允许带时区的绝对截止，拒绝缩短有效期或混入其他操作",async()=>{
    const {fixture,read,renew,edit}=excelFixture();
    const old=read()[0]!;
    const prior={sku:old.sku,expected_revision:productRevision(OWNER,old)};
    const saved=readFileSync(fixture.productsFile);
    for(const more of [{extend_days:0},{extend_days:1.5},{extend_days:-1},{extend_days:"30"},{valid_until:"2031-02-29T12:00:00Z"},
      {valid_until:"2031-02-17"},{valid_until:"2031-01-01T00:00:00+14:30"},{extend_days:30,price:12},
      {extend_days:30,valid_until:"2033-06-20T10:00:00Z"},{extend_days:30,retry_failed:true},{extend_days:30,merchant_id:"other"}])
      expect(await renew()({...prior,...more},"owner")).toMatchObject({status:"invalid"});
    expect(await edit()({...prior,changes:{valid_until:"2031-01-01T00:00:00Z"}},"owner")).toMatchObject({status:"invalid"});
    for(const valid_until of [old.valid_until,"2029-03-01T15:45:03Z"])
      expect(await renew()({...prior,valid_until},"owner")).toMatchObject({code:"RENEWAL_MUST_EXTEND"});
    expect(readFileSync(fixture.productsFile)).toEqual(saved);
    const result=await renew()({...prior,extend_days:1},"owner");
    expect(result).toMatchObject({status:"succeeded",renewal:{valid_until:"2030-01-02T00:00:00.000Z"}});
    const next=await renew()({...prior,expected_revision:result.revision,valid_until:"2030-04-01T08:00:00+08:00"},"owner");
    expect(next).toMatchObject({status:"succeeded",renewal:{valid_until:"2030-04-01T00:00:00.000Z"}});
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });
  it.each(["withdrawn","paused","governance","duplicate","wrong-store","sample"])("下架商品续期不恢复，遇到不一致时停止 %s",async mode=>{
    const {fixture,read,renew}=excelFixture();
    const table=JSON.parse(readFileSync(fixture.productsFile,"utf8"));
    const row=table.products[0];
    row.valid_until="2024-01-01T00:00:00.000Z";
    if(["withdrawn","paused"].includes(mode))row.status="paused";
    if(mode==="wrong-store")table.merchant_id="other";
    if(mode==="sample")row.test=true;
    writeFileSync(fixture.productsFile,JSON.stringify(table));
    const remote={merchant_id:MERCHANT,owner_agent_id:CATALOG_AGENT,source_product_ref:"SKU-A",listing_type:"product",listing_id:"lst_current",
      publication_state:mode==="withdrawn"?"WITHDRAWN":"ACTIVE",governance_hold:mode==="governance"?1:0,republish_required:false};
    const original=fixture.fetchImpl;
    fixture.fetchImpl=async(input,init)=>new URL(String(input)).pathname.endsWith("/listings")?
      Response.json({ok:true,slots:{used:2,total:2,enabled:true},results:mode==="duplicate"?[remote,{...remote,listing_id:"lst_other"}]:[remote]}):
      original(input,init);
    const saved=readFileSync(fixture.productsFile);
    const request={sku:"SKU-A",expected_revision:productRevision(OWNER,read()[0]!),extend_days:1};
    const result=await renew()(request,"owner");
    if(mode==="withdrawn"){
      expect(result).toMatchObject({status:"succeeded",renewal:{paused:true}});
      expect(read()[0]!.status).toBe("paused");
      expect(createFileProductSource({file:fixture.productsFile,merchantId:OWNER}).describeSku("SKU-A")).toMatchObject({code:"PRODUCT_PAUSED"});
    }else{
      expect(result.status).toBe("blocked");
      expect(readFileSync(fixture.productsFile)).toEqual(saved);
    }
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });
});
describe("WorkBuddy 单品编辑",()=>{
  it("仅改价和库存不触发目录写入，保留私有信息，按版本拒绝旧指令",async()=>{
    const {fixture,edit,read}=excelFixture();
    const [prior,other]=read();
    const before=productRevision(OWNER,prior!);
    const request={sku:"SKU-A",expected_revision:before,changes:{price:"0.29",currency:"CNY",unit:"piece",stock:0}};
    const result=await edit()(request,"owner");
    expect(result).toMatchObject({status:"succeeded",catalog_sync:"not_needed",published:0,replay:false});
    expect(read()[0]).toEqual({...prior,price:0.29,stock:0,updated_at:expect.any(String)});
    expect(read()[1]).toEqual(other);
    expect(result.revision).toBe(productRevision(OWNER,read()[0]!));
    expect(await edit()(request,"owner")).toMatchObject({status:"succeeded",replay:true});
    expect(await edit()({...request,changes:{stock:2}},"owner")).toMatchObject({code:"PRODUCT_CHANGED"});
    expect(read()[0]!.stock).toBe(0);
    expect(await edit()({...request,expected_revision:result.revision,changes:{stock:null}},"owner")).toMatchObject({status:"succeeded"});
    expect(read()[0]!.stock).toBeUndefined();
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(NOTE_MARKER);
  });
  it("仅同步指定商品的公开名称类目，重启后回查原回执",async()=>{
    const {fixture,edit,read}=excelFixture();
    const request={sku:"SKU-A",expected_revision:productRevision(OWNER,read()[0]!),changes:{title:"新版商品",category:"工具"}};
    const result=await edit()(request,"owner");
    expect(result).toMatchObject({status:"succeeded",published:1});
    expect(await edit()(request,"owner")).toMatchObject({status:"succeeded",replay:true});
    expect(fixture.stub.publishCalls).toHaveLength(1);
    expect(fixture.stub.publishCalls[0]!.body).toMatchObject({source_product_ref:"SKU-A",title:"新版商品",category:"工具"});
    expect(JSON.stringify(fixture.stub.publishCalls)).not.toMatch(/stock|price|supply_note/);
    expect(read()[0]!.stock).toBe(9);
  });
  it("分店、旧版、禁用商品、币种、单位和未允许字段不符时均不修改",async()=>{
    const {fixture,edit,read}=excelFixture();
    const rows=read();
    const request={sku:"SKU-A",expected_revision:productRevision(OWNER,rows[0]!),changes:{stock:2}};
    for (const changes of [{},{stock:-1},{status:"active"},{price:19},{price:"1.234",currency:"CNY",unit:"piece"},
      {price:"20",currency:"CNY",unit:"箱"},{price:"1",currency:"USD",unit:"piece"},{title:""},{test:false},{supply_note:"override"}]){
      expect(["invalid","blocked"]).toContain((await edit()({...request,changes},"owner")).status);
    }
    for (const patch of [{sku:"SKU-B"},{sku:"missing"},{merchant_id:"other"},{expected_revision:productRevision("other",rows[0]!)}]){
      expect(["invalid","blocked"]).toContain((await edit()({...request,...patch},"owner")).status);
    }
    expect(read()).toEqual(rows);
    expect(fixture.stub.publishCalls).toHaveLength(0);
  });
  it("公开同步未确认时不回滚本店数据，也不重复发送",async()=>{
    const {fixture,edit,read}=excelFixture();
    const request={sku:"SKU-A",expected_revision:productRevision(OWNER,read()[0]!),changes:{title:"待核对商品"}};
    fixture.stub.failSku["SKU-A"]={status:503};
    expect(await edit()(request,"owner")).toMatchObject({status:"pending",saved:true});
    expect(await edit()({...request,retry_failed:true},"owner")).toMatchObject({status:"pending",replay:true});
    expect(read()[0]!.title).toBe("待核对商品");
    expect(fixture.stub.publishCalls).toHaveLength(1);
  });
});

describe("WorkBuddy 商家 Excel 发布",()=>{
  it("换版检查按原索引和逐行回执核对，不创建目录或覆盖原单", async () => {
    const {fixture,make,save} = excelFixture();
    const root = path.join(fixture.dataDir, "excel-publications");
    expect(checkPublicationRollback(fixture.dataDir)).toBe("clear");
    expect(existsSync(root)).toBe(false);
    const sheet = save([["商品名","单价","类目"], ["工具箱","18","工具"]]);
    const result = await make()({sheet},"owner");
    expect(result.status).toBe("succeeded");
    const file = path.join(root, result.operation + ".json");
    const original = readFileSync(file);
    const calls = fixture.stub.publishCalls.length;
    expect(checkPublicationRollback(fixture.dataDir)).toBe("clear");
    expect(readFileSync(file)).toEqual(original);
    rmSync(file);
    expect(checkPublicationRollback(fixture.dataDir)).toBe("unverified");
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, original, {mode:0o600});
    const job = JSON.parse(original.toString());
    const draftFile = path.join(fixture.dataDir, "listing-publication", "drafts", job.draft.id + ".json");
    const draft = JSON.parse(readFileSync(draftFile, "utf8"));
    draft.items[0].sku = "another";
    writeFileSync(draftFile, JSON.stringify(draft));
    expect(checkPublicationRollback(fixture.dataDir)).toBe("unverified");
    expect(fixture.stub.publishCalls).toHaveLength(calls);
  });
  it("跨批次保留未确认行，旧预览和失败单不冒充发送；同原店只补记唯一可核实结果", async()=>{
    const {fixture,make,save}=excelFixture();
    const sheet=save([["商品名","单价","类目","SKU"],["木工锯","19.90","工具","TOOL-Q"]]);
    const sku=sheet.fields.includes("sku")?"TOOL-Q":"";
    expect(sku).toBe("TOOL-Q");
    fixture.stub.failSku[sku]={status:503};
    const pending=await make()({sheet},"owner");
    expect(pending.status).toBe("pending");
    const job=JSON.parse(readFileSync(path.join(fixture.dataDir,"excel-publications",pending.operation+".json"),"utf8"));
    const draft=JSON.parse(readFileSync(path.join(fixture.dataDir,"listing-publication","drafts",job.draft.id+".json"),"utf8"));
    const actual=draft.items[0].listing_digest.slice(7);
    let rows:Record<string,unknown>[]=[];
    let signals=0;
    const service=()=>newService(fixture,{discoveryOnly:true,reserveTest:()=>{},fetchImpl:async(url,init)=>{
      if(String(url).includes("/listings?"))return Response.json({ok:true,results:rows});
      if(String(url).includes("launch-signals")){signals++;return Response.json({ok:true});}
      return fixture.fetchImpl(url,init);
    }});
    const row={listing_type:"product",listing_id:"lst_original",source_product_ref:sku,listing_digest:actual,
      publication_state:"ACTIVE",owner_agent_id:CATALOG_AGENT,merchant_id:MERCHANT,governance_hold:0,republish_required:false};
    const preview=await service().preview([SEL("SKU-A")],"owner");
    const check=async(reconcile=true)=>service().reviewPublications("owner",reconcile);
    const afterExpiry = Date.parse(preview.expires_at) + 1;
    expect(checkPublicationRollback(fixture.dataDir, afterExpiry)).toBe("pending");
    expect(checkPublicationRollback(fixture.dataDir)).toBe("pending");
    expect(await check(false)).toMatchObject({status:"pending",pending_batches:1,uncertain_items:1,open_previews:1,
      examples:[{kind:"excel",uncertain_rows:[2],unsent_rows:[]}]});
    for(const other of [[row,row],[{...row,governance_hold:1}],[{...row,republish_required:true}],
      [{...row,listing_digest:"0".repeat(64)}],[{...row,publication_state:"WITHDRAWN"}]]){
      rows=other;
      expect(await check()).toMatchObject({status:"pending",recovered_items:0});
    }
    rows=[row];
    expect(await service().reviewPublications("another",true)).toEqual({status:"unverified",code:"CHECK_PUBLICATION_HISTORY"});
    expect(await check(false)).toMatchObject({status:"pending",uncertain_items:1});
    const report=await check();
    expect(report).toMatchObject({status:"pending",uncertain_items:0,open_previews:1,recovered_items:1});
    expect(checkPublicationRollback(fixture.dataDir)).toBe("pending");
    expect(checkPublicationRollback(fixture.dataDir, afterExpiry)).toBe("clear");
    expect(JSON.stringify(report)).not.toMatch(/TOOL-Q|木工锯|lst_original|flp_/);
    expect((await service().getDraft(preview.draft_id,"owner")).receipts[0]?.status).toBe("pending");
    expect(await check()).toMatchObject({status:"pending",recovered_items:0});
    expect(fixture.stub.publishCalls).toHaveLength(1);
    expect(signals).toBe(0);
    fixture.rebind("other-binding");
    expect(await check()).toMatchObject({status:"unverified"});
  });
  it.each(["corrupt","missing","empty"])("历史回执丢失或损坏时不得借续办重复发布 %s",async mode=>{
    const {fixture,make,save}=excelFixture();
    const sheet=save([["商品名","单价","类目"],["工具箱","18","工具"]]);
    const sent=await make()({sheet},"owner");
    expect(sent.status).toBe("succeeded");
    const journal=JSON.parse(readFileSync(path.join(fixture.dataDir,"excel-publications",sent.operation+".json"),"utf8"));
    const file=path.join(fixture.dataDir,"listing-publication","receipts",journal.draft.id+".receipts.json");
    if(mode==="missing")rmSync(file);
    else if(mode==="corrupt")writeFileSync(file,"{");
    else writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,"utf8")),items:{}}));
    expect(checkPublicationRollback(fixture.dataDir)).toBe("unverified");
    expect((await newService(fixture,{discoveryOnly:true}).reviewPublications("owner",true)).status).toBe("unverified");
    expect((await make()({sheet,retry_failed:true},"owner")).status).toBe("unknown");
    expect(fixture.stub.publishCalls).toHaveLength(1);
  });
  it("首批保护在云端再次核对空店，历史查单只校验原草稿，不写表或重发",async()=>{
    const {fixture,make,receipt,save}=excelFixture();
    const sheet=save([["商品名","单价","类目","成本"],["白色胶带","19.90","耗材","PRIVATE"]]);
    const batch=excelBatchDigest(sheet,false);
    const before=readFileSync(fixture.productsFile);
    expect(await make()({sheet,first_batch:true,update_existing:true},"alice")).toMatchObject({status:"invalid"});
    expect(await make()({sheet,first_batch:true},"alice")).toMatchObject({code:"CHECK_EXISTING_PRODUCTS",saved:false});
    expect(await receipt()({batch},"alice")).toMatchObject({status:"unknown"});
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(readFileSync(fixture.productsFile)).toEqual(before);
    const published=await make()({sheet},"alice");
    expect(published.status).toBe("succeeded");
    const saved=readFileSync(fixture.productsFile);
    expect(await receipt()({batch},"bob")).toMatchObject({status:"unknown"});
    expect(await receipt()({batch:excelBatchDigest(sheet,true)},"alice")).toMatchObject({status:"unknown"});
    expect(await receipt()({batch,retry_failed:true},"alice")).toMatchObject({status:"invalid"});
    expect(await receipt()({batch:"../wrong"},"alice")).toMatchObject({status:"invalid"});
    const historical=await receipt()({batch},"alice");
    expect(published.rows).toEqual([{row:2,status:"succeeded",action:"added",visibility:"unknown"}]);
    expect(historical).toMatchObject({status:"succeeded",historical:true,operation:published.operation});
    expect(historical.rows).toEqual([{row:2,status:"succeeded",action:"added"}]);
    expect(historical).not.toHaveProperty("visibility_checked_at");
    expect(JSON.stringify(historical)).not.toMatch(/PRIVATE|白色胶带|19\.90/);
    expect(fixture.stub.publishCalls).toHaveLength(1);
    expect(readFileSync(fixture.productsFile)).toEqual(saved);
  });
  it("本地 xlsx 仅上传商品列，两件变三件，签名发布后重启再发不增写",async()=>{
    const {fixture,make,read,save,file}=excelFixture();
    const old=read();
    const sheet=save([["商品名","单价","类目","成本","内部备注"],["钢卷尺","19.90","测量工具","SECRET-COST","SECRET-MEMO"]]);
    expect(sheet.ignored).toBe(2);
    expect(JSON.stringify(sheet)).not.toContain("SECRET");
    const send=()=>publishSelectedWorkbook(file,false,{
      ensureToken:async()=>({scope:["merchant:read","merchant:excel-publish"]}),
      clientFor:async()=>({
        listTools:async()=>[{name:"kiwi_merchant_publish_excel"}],
        callTool:async(name,args)=>{
          expect(name).toBe("kiwi_merchant_publish_excel");
          expect(JSON.stringify(args)).not.toContain(file);
          return {text:"",isError:false,structuredContent:await make()(args,"alice")};
        },
      }),
    });
    expect(await send()).toMatchObject({status:"succeeded",published:1,ignored_columns:2,rows:[{row:2,action:"added"}],
      buyer_search:{row:2,state:"unknown"}});
    expect(fixture.fetchCalls.some(fc=>fc.path.includes("inquiries"))).toBe(false);
    expect(read().slice(0,2)).toEqual(old);
    expect(read()).toHaveLength(3);
    const product=read()[2]!;
    expect(product).toMatchObject({title:"钢卷尺",currency:"CNY",unit:"件",price:19.9,category:"测量工具"});
    expect(product.stock).toBeUndefined();
    const quote = createFileProductSource({file:fixture.productsFile,merchantId:OWNER});
    expect(await quote.source.getProduct(product.sku)).toMatchObject({price:19.9,title:"钢卷尺"});
    expect(fixture.stub.publishCalls).toHaveLength(1);
    expect(fixture.stub.publishCalls[0]!.body).toMatchObject({source_product_ref:product.sku,title:"钢卷尺"});
    expect(JSON.stringify(fixture.stub.publishCalls)).not.toMatch(/19\.9|SECRET|supply_note|stock|price/);
    expect(await send()).toMatchObject({status:"succeeded",replay:true});
    expect(fixture.stub.publishCalls).toHaveLength(1);
    expect(read()).toHaveLength(3);
  });
  it("更新需显式指定，库存留空保留、零值落盘，未列出的商品不变",async()=>{
    const {make,save,read}=excelFixture();
    const old=read();
    const sheet=save([["SKU","商品名","单价","库存"],["SKU-A","Widget Alpha","29.50",""]]);
    const publish=make();
    expect(await publish({sheet},"alice")).toMatchObject({status:"invalid"});
    expect(read()).toEqual(old);
    expect(await publish({sheet,update_existing:true},"alice")).toMatchObject({status:"succeeded"});
    expect(read()[0]).toMatchObject({price:29.5,stock:9,unit:"piece",moq:2,supply_note:old[0]!.supply_note});
    expect(read()[1]).toEqual(old[1]);
    sheet.rows[0]![3]="0";
    expect(await publish({sheet,update_existing:true},"alice")).toMatchObject({status:"succeeded"});
    expect(read()[0]!.stock).toBe(0);
  });
  it("整批拦截重号、空价格、暂停商品和超额，新品无类目标为未分类",async()=>{
    const {make,save,read,fixture}=excelFixture();
    const old=read();
    const publish=make();
    const run=(grid:string[][]) => publish({sheet:save(grid),update_existing:true},"alice");
    expect(await run([["商品名","价格"],["商品一","1"],["商品一","2"]])).toMatchObject({status:"invalid"});
    expect(await run([["商品名","价格"],["商品二",""]])).toMatchObject({status:"invalid"});
    expect(await run([["SKU","商品名","价格"],["SKU-B","暂停项","10"]])).toMatchObject({code:"LISTING_CONFLICT"});
    expect(await run([["商品名","价格"],...["甲","乙","丙","丁"].map(t=>[t,"5"])])).toMatchObject({code:"CAPACITY_EXCEEDED"});
    expect(read()).toEqual(old);
    expect(fixture.stub.publishCalls).toHaveLength(0);
    expect(await run([["商品名","价格"],["商品三","5"]])).toMatchObject({status:"succeeded"});
    expect(read()[2]!.category).toBe("未分类");
  });
  it("整批 100 行逐项核对公开版本。移走文件后重查，分页中断不损坏原回执，不重发或询价",async()=>{
    const {make,receipt,fixture,file,save}=excelFixture();
    const sheet=save([["商品编号","商品名","单价","进价"],...Array.from({length:100},(_,i)=>["REF"+i,"名称"+i,"17.80","13.55"])]);
    const batch=excelBatchDigest(sheet,false);
    const original=fixture.fetchImpl;
    let state="ok",searches=0;
    const sent:string[]=[];
    fixture.fetchImpl=async(input,init)=>{
      const url=new URL(String(input));
      if(init?.method==="POST")sent.push(url.pathname);
      if(url.pathname.endsWith("/listings"))return Response.json({ok:true,slots:{used:2,total:200,enabled:true},results:[],next_cursor:null});
      if(url.pathname!=="/v1/listings/search")return original(input,init);
      searches++;
      const offset=url.searchParams.get("cursor")==="next"?50:0;
      if(state==="broken"&&offset)return new Response(null,{status:503});
      const when=new Date().toISOString();
      const results=fixture.stub.publishCalls.slice(offset,offset+50).map(({body},i)=>({
        listing:{...body,listing_id:"lst_flp_"+(offset+i+1),listing_digest:signedListingDigest(body).slice(7),
          publication_state:"ACTIVE",listing_freshness_state:"FRESH",published_at:when,updated_at:when,fresh_until:"2030-01-01"},
        merchant:{merchant_id:MERCHANT,display_name:"Fixture"},
        agent:{catalog_agent_id:CATALOG_AGENT,verification_level:"commerce_verified",freshness_state:"fresh",administrative_state:"active"},
        authority:"discovery_projection",requires_direct_confirmation:true,listing_freshness_state:"FRESH",
      }));
      if(offset&&state==="changed"){
        results[0]!.listing.listing_digest="c".repeat(64);
        results.pop();
      }
      if(offset&&state==="switch")fixture.rebind("different");
      return Response.json({ok:true,results:results.reverse(),next_cursor:offset?"":"next"});
    };
    const first=await make()({sheet},"alice");
    expect(first).toMatchObject({published:100,status:"succeeded"});
    expect((first.rows as {visibility:string}[]).every(r=>r.visibility==="found")).toBe(true);
    expect(JSON.stringify(first).length).toBeLessThan(12000);
    expect(searches).toBe(2);
    const table=readFileSync(fixture.productsFile);
    rmSync(file);
    const check=()=>receipt()({batch,verify_visibility:true},"alice");
    for(const extra of [{verify_visibility:false},{verify_visibility:1},{verify_visibility:true,send:true}])
      expect(await receipt()({batch,...extra},"alice")).toMatchObject({status:"invalid"});
    expect(await receipt()({batch,verify_visibility:true},"bob")).toMatchObject({status:"unknown"});
    expect(await receipt()({batch},"alice")).not.toHaveProperty("visibility_checked_at");
    expect(searches).toBe(2);
    state="changed";
    const changed=await check();
    expect(changed).toMatchObject({published:100,historical:true});
    expect((changed.rows as {visibility:string}[]).filter(r=>r.visibility!=="found")).toMatchObject([
      {row:52,visibility:"changed"},{row:101,visibility:"not_found"}]);
    expect(JSON.stringify(changed)).not.toMatch(/REF|名称|(?:[:"]13\.55[,}"]|":13\.55)|lst_flp_|private-grant/);
    state="broken";
    const failed=await check();
    expect(failed).toMatchObject({published:100,status:"succeeded"});
    expect((failed.rows as {visibility:string}[]).every(r=>r.visibility==="unknown")).toBe(true);
    state="switch";
    const switched=await check();
    expect((switched.rows as {visibility:string}[]).every(r=>r.visibility==="unknown")).toBe(true);
    expect(fixture.stub.publishCalls).toHaveLength(100);
    expect(sent.every(path=>path==="/v1/listings/publish")).toBe(true);
    expect(readFileSync(fixture.productsFile)).toEqual(table);
  },20000);
  it("原表移走后只续办指定的失败行。成功、结果未知、其他店主及失效回执不会派发",async()=>{
    const {make,save,receipt,retry,fixture,file}=excelFixture();
    const sheet=save([["商品编号","商品名","价格"],["NEW-1","商品甲","1"],["NEW-2","商品乙","2"],["NEW-3","商品丙","3"]]);
    sheet.numbers=[3,7,12];
    const batch=excelBatchDigest(sheet,false);
    fixture.stub.failSku["NEW-2"]={status:410,code:"LISTINGS_CAPACITY_EXCEEDED"};
    fixture.stub.failSku["NEW-3"]={status:503};
    const initial=await make()({sheet},"alice");
    expect(initial).toMatchObject({status:"partial",published:1,failed:1,pending:1});
    const table=readFileSync(fixture.productsFile);
    rmSync(file);
    const reviewed=await receipt()({batch},"alice");
    expect(reviewed.retry_ref).toMatch(/^[a-f0-9]{64}$/);
    const original={batch,operation:initial.operation,retry_ref:reviewed.retry_ref,rows:[7]};
    for(const rows of [[3],[12],[7,12],[2],[3,7]]){
      expect(await retry()({...original,rows},"alice")).toMatchObject({code:"ONLY_FAILED_ROWS"});
    }
    for(const rows of [[],[7,7],[12,7],[3.5],["7"]]){
      expect(await retry()({...original,rows},"alice")).toMatchObject({status:"invalid"});
    }
    expect(await retry()({...original,update_existing:true},"alice")).toMatchObject({status:"invalid"});
    expect(await retry()(original,"bob")).toMatchObject({status:"unknown"});
    expect(await retry()({...original,operation:"0".repeat(64)},"alice")).toMatchObject({status:"blocked"});
    expect(fixture.stub.publishCalls).toHaveLength(3);
    // The same failure code on another attempt must still invalidate the old review.
    const repeated=await Promise.all([retry()(original,"alice"),retry()(original,"alice")]);
    expect(repeated.filter(r=>r.retried_rows)).toHaveLength(1);
    expect(fixture.stub.publishCalls).toHaveLength(4);
    delete fixture.stub.failSku["NEW-2"];
    const next=await receipt()({batch},"alice");
    expect(next.retry_ref).not.toBe(reviewed.retry_ref);
    expect(await retry()(original,"alice")).toMatchObject({code:"REVIEW_CURRENT_BATCH"});
    const result=await retry()({...original,retry_ref:next.retry_ref},"alice");
    expect(result).toMatchObject({status:"partial",published:2,pending:1,failed:0,retried_rows:[7],
      rows:[{row:3,status:"succeeded"},{row:7,status:"succeeded"},{row:12,status:"pending"}]});
    expect(fixture.stub.publishCalls.map(r=>r.body.source_product_ref)).toEqual(["NEW-1","NEW-2","NEW-3","NEW-2","NEW-2"]);
    expect(fixture.stub.publishCalls[4]?.key).toBe(fixture.stub.publishCalls[1]?.key);
    expect(readFileSync(fixture.productsFile)).toEqual(table);
    expect(await receipt()({batch},"alice")).not.toHaveProperty("retry_ref");
  });
  it("两行失败仅续办点名行，原草稿过期后仍能查单但不能续办另一行",async()=>{
    let clock=Date.now();
    const {make,save,receipt,retry,fixture}=excelFixture(()=>new Date(clock));
    const sheet=save([["商品编号","商品名","价格"],["NEW-1","商品甲","1"],["NEW-2","商品乙","2"]]);
    const batch=excelBatchDigest(sheet,false);
    for(const sku of ["NEW-1","NEW-2"])fixture.stub.failSku[sku]={status:410,code:"LISTINGS_CAPACITY_EXCEEDED"};
    const initial=await make()({sheet},"alice");
    const reviewed=await receipt()({batch},"alice");
    for(const sku of ["NEW-1","NEW-2"])delete fixture.stub.failSku[sku];
    const original={batch,operation:initial.operation,retry_ref:reviewed.retry_ref,rows:[3]};
    clock+=14*60000;
    expect(await retry()(original,"alice")).toMatchObject({published:1,failed:1,retried_rows:[3],
      rows:[{row:2,status:"failed"},{row:3,status:"succeeded"}]});
    const latest=await receipt()({batch},"alice");
    expect(latest.retry_ref).toMatch(/^[a-f0-9]{64}$/);
    clock+=60000;
    const after=await receipt()({batch},"alice");
    expect(after).toMatchObject({published:1,failed:1,historical:true});
    expect(after).not.toHaveProperty("retry_ref");
    expect(await retry()({...original,retry_ref:latest.retry_ref,rows:[2]},"alice")).toMatchObject({code:"REVIEW_CURRENT_BATCH"});
    expect(fixture.stub.publishCalls.map(r=>r.body.source_product_ref)).toEqual(["NEW-1","NEW-2","NEW-2"]);
  });
  it("失败项续办不会覆盖变化后的原商品表或使用换绑前的凭据",async()=>{
    const {make,save,receipt,retry,fixture}=excelFixture();
    const sheet=save([["商品编号","商品名","价格"],["NEW-1","商品甲","1"]]);
    const batch=excelBatchDigest(sheet,false);
    fixture.stub.failSku["NEW-1"]={status:410};
    const initial=await make()({sheet},"alice");
    const reviewed=await receipt()({batch},"alice");
    const original={batch,operation:initial.operation,retry_ref:reviewed.retry_ref,rows:[2]};
    const before=readFileSync(fixture.productsFile);
    const table=JSON.parse(before.toString());
    table.products[0].stock=8;
    writeFileSync(fixture.productsFile,JSON.stringify(table));
    expect(await retry()(original,"alice")).toMatchObject({status:"blocked"});
    writeFileSync(fixture.productsFile,before);
    fixture.rebind("new-binding");
    expect(await retry()(original,"alice")).toMatchObject({status:"unknown"});
    expect(fixture.stub.publishCalls).toHaveLength(1);
  });
  it("显式续办只重试明确失败的原商品，变更文件不能当成原单",async()=>{
    const {make,save,fixture}=excelFixture();
    const sheet=save([["商品编号","商品名","价格"],["NEW-A","商品甲","1"],["NEW-B","商品乙","2"]]);
    fixture.stub.failSku["NEW-B"]={status:410,code:"LISTINGS_CAPACITY_EXCEEDED"};
    expect(await make()({sheet},"alice")).toMatchObject({status:"partial",published:1,failed:1});
    delete fixture.stub.failSku["NEW-B"];
    expect(await make()({sheet},"alice")).toMatchObject({status:"partial",replay:true,failed:1});
    expect(fixture.stub.publishCalls).toHaveLength(2);
    expect(await make()({sheet,retry_failed:true},"alice")).toMatchObject({status:"succeeded",published:2});
    expect(fixture.stub.publishCalls.map(c=>c.body.source_product_ref)).toEqual(["NEW-A","NEW-B","NEW-B"]);
    expect(fixture.stub.publishCalls[1]!.key).toBe(fixture.stub.publishCalls[2]!.key);
    sheet.rows[0]![2]="10";
    expect(await make()({sheet,retry_failed:true},"alice")).toMatchObject({code:"NO_ORIGINAL_BATCH"});
    expect(fixture.stub.publishCalls).toHaveLength(3);
  });
  it("响应未知时按原草稿对账，不重复提交，不把部分成功报成全部成功",async()=>{
    const {make,save,fixture}=excelFixture();
    const sheet=save([["商品编号","商品名","价格"],["NEW-A","商品甲","1"],["NEW-B","商品乙","2"]]);
    fixture.stub.failSku["NEW-B"]={status:503};
    expect(await make()({sheet},"alice")).toMatchObject({status:"partial",published:1,pending:1});
    expect(await make()({sheet},"alice")).toMatchObject({status:"partial",replay:true,published:1,pending:1});
    expect(await make()({sheet,retry_failed:true},"alice")).toMatchObject({status:"partial",pending:1});
    expect(fixture.stub.publishCalls).toHaveLength(2);
  });
});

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

  it("会话能找回较早批次，拒绝陈旧确认，与原页面共享同一版测试回执", async () => {
    const fixture = createFixture();
    const table = { ...productTable(OWNER), merchant_id: MERCHANT };
    writeFileSync(fixture.productsFile, JSON.stringify(table));
    const listings: Record<string, unknown>[] = [];
    let sends = 0, reservations = 0, operating = true;
    const service = newService(fixture, {
      discoveryOnly: true,
      operating: () => operating,
      reserveTest: () => { reservations++; },
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/launch-signals")) return Response.json({ ok: true });
        if (url.pathname.endsWith("/listings")) return Response.json({ ok: true, results: listings });
        if (url.pathname === "/v1/listings/publish") {
          const response = await fixture.fetchImpl(input, init);
          const { listing } = await response.json() as { listing: { listing_id: string } };
          const original = JSON.parse(String(init?.body));
          const row = { ...original, ...listing, listing_digest: signedListingDigest(original).slice(7),
            publication_state: "ACTIVE", governance_hold: 0, republish_required: false };
          listings.push(row);
          return Response.json({ ok: true, created: true, idempotent: false, listing: row });
        }
        if (url.pathname === "/v1/listings/search") {
          const when = new Date().toISOString();
          const listing = { ...listings[0], listing_freshness_state:"FRESH", published_at:when, updated_at:when, fresh_until:"2030-01-01" };
          delete (listing as Record<string,unknown>).governance_hold;
          delete (listing as Record<string,unknown>).republish_required;
          return Response.json({ results: [{ listing,
            merchant:{merchant_id:MERCHANT,display_name:"Fixture"},
            agent:{catalog_agent_id:CATALOG_AGENT,verification_level:"commerce_verified",freshness_state:"fresh",administrative_state:"active"},
            authority:"discovery_projection",requires_direct_confirmation:true,listing_freshness_state:"FRESH",
          }]});
        }
        if (url.pathname.endsWith("/public-inquiry")) {
          if (init?.method !== "POST") return Response.json({ available:true,catalog_agent_id:CATALOG_AGENT });
          sends++;
          throw Error("simulated response loss");
        }
        return fixture.fetchImpl(input, init);
      },
    });
    const actor = "owner";
    const publish = async (sku: string) => {
      const draft = await service.preview([SEL(sku)], actor);
      expect((await service.commit(draft.draft_id, draft.digest, actor)).status).toBe("succeeded");
      return draft;
    };
    const first = await publish("SKU-A");
    await publish("SKU-B");
    const check = () => service.buyerTrial!({ action:"check", sku:"SKU-A" },actor,"original",true);
    const send = (review_id: string) => service.buyerTrial!({ action:"send", sku:"SKU-A", review_id },actor,"original",true);
    const ready = await check();
    expect(ready).toMatchObject({search:"found", inquiry:"not_sent",review_id:expect.any(String)});
    expect((await check()).review_id).toBe(ready.review_id);
    table.products[0]!.price = 31;
    writeFileSync(fixture.productsFile,JSON.stringify(table));
    expect((await send(String(ready.review_id))).status).toBe("blocked");
    expect(sends).toBe(0);
    const next = await check();
    expect(next.review_id).not.toBe(ready.review_id);
    operating = false;
    expect((await check()).review_id).toBeUndefined();
    operating = true;
    const lookup = vi.spyOn(dns,"lookup").mockResolvedValue([{address:"1.1.1.1",family:4}] as never);
    const result = await send(String(next.review_id)).finally(() => lookup.mockRestore());
    expect(result).toMatchObject({ historical:false, inquiry:"unknown" });
    expect(sends).toBe(1);
    expect(reservations).toBe(1);
    expect(await service.checkBuyer!(first.draft_id,"SKU-A",true,actor)).toMatchObject({ historical:true,inquiry:"unknown" });
    expect(await check()).toMatchObject({ historical:true,inquiry:"unknown" });
    expect(sends).toBe(1);
    expect(reservations).toBe(1);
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

  it("信号去重表超限只逐出最旧键：近期已上报信号不因容量清空而重发", async () => {
    const fixture = createFixture();
    const db = new DatabaseSync(":memory:");
    const probes = new StoreInquiryTests(db);
    const signals: Array<Record<string, unknown>> = [];
    const skuListing = new Map<string, string>();
    const digest = "d".repeat(64);
    let inquirySeq = 0;
    const service = newService(fixture, {
      discoveryOnly: true,
      sentSignalLimit: 4,
      reserveTest: (id, sender) => { probes.reserve(id, sender); },
      fetchImpl: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === `/v1/agents/${CATALOG_AGENT}/listings`) {
          // 空店起步：基础桩的既有 listings 会让多 SKU 预览命中 LISTING_INACTIVE。
          return Response.json({ ok: true, slots: { used: 0, total: 5, enabled: true }, results: [], next_cursor: null });
        }
        if (url.pathname.endsWith("/launch-signals")) {
          if (new Headers(init?.headers).has("x-kiwi-binding-jws")) signals.push(JSON.parse(String(init?.body)));
          return Response.json({ ok: true });
        }
        if (url.pathname === "/v1/listings/publish") {
          const sku = (JSON.parse(String(init?.body)) as { source_product_ref: string }).source_product_ref;
          const response = await fixture.fetchImpl(input, init);
          const result = await response.json() as { listing: { listing_id: string; listing_digest: string } };
          result.listing.listing_digest = digest;
          skuListing.set(sku, result.listing.listing_id);
          return Response.json(result);
        }
        if (url.pathname === "/v1/listings/search") {
          const q = url.searchParams.get("q");
          const call = fixture.stub.publishCalls.find(p => p.body["title"] === q);
          const when = new Date().toISOString();
          return Response.json({ results: [{
            listing: { ...call!.body, listing_id: skuListing.get(String(call!.body["source_product_ref"])), listing_digest: digest,
              publication_state: "ACTIVE", listing_freshness_state: "FRESH", published_at: when, updated_at: when, fresh_until: "2030-01-01" },
            merchant: { merchant_id: MERCHANT, display_name: "Fixture" },
            agent: { catalog_agent_id: CATALOG_AGENT, verification_level: "commerce_verified", freshness_state: "fresh", administrative_state: "active" },
            authority: "discovery_projection", requires_direct_confirmation: true, listing_freshness_state: "FRESH",
          }] });
        }
        if (url.pathname.endsWith("/public-inquiry")) {
          if (init?.method !== "POST") return Response.json({ available: true, catalog_agent_id: CATALOG_AGENT });
          inquirySeq += 1;
          const rpc = JSON.parse(String(init.body));
          return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { task: { id: `task-${inquirySeq}`, status: { state: "working",
            message: { role: "agent", messageId: `reply-${inquirySeq}`, parts: [{ text: "仅本次查看的单价回复" }] } } } } });
        }
        return fixture.fetchImpl(input, init);
      },
    });
    const draft = await service.preview([SEL("SKU-A"), SEL("SKU-B"), SEL("SKU-C")]);
    await service.commit(draft.draft_id, draft.digest);
    const check = (sku: string, send = false) => service.checkBuyer!(draft.draft_id, sku, send);
    const found = (sku: string) => ({ event: "found", listing_id: skuListing.get(sku), digest });
    const received = (sku: string) => ({ event: "received", listing_id: skuListing.get(sku), digest });
    const lookup = vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "1.1.1.1", family: 4 }] as never);
    try {
      // found×2 → send(A) 的 found 命中去重被抑制、received 入表 → send(B) 同理 →
      // found(C) 入表时容量 4 满：只逐出最旧键（found-A），不得整集清空。
      expect(await check("SKU-A")).toMatchObject({ search: "found", inquiry: "not_sent" });
      expect(await check("SKU-B")).toMatchObject({ search: "found", inquiry: "not_sent" });
      expect(await check("SKU-A", true)).toMatchObject({ search: "found", inquiry: "received", receipt: "task-1" });
      expect(await check("SKU-B", true)).toMatchObject({ search: "found", inquiry: "received", receipt: "task-2" });
      expect(await check("SKU-C")).toMatchObject({ search: "found", inquiry: "not_sent" });
      // 复核 A：found-A 是被正常逐出的最旧键，允许补发一次；但 received-A 仍在表内，禁止重发
      // （旧实现在 found-C 入表时整集清空，会把 received-A 一并重发）。
      expect(await check("SKU-A")).toMatchObject({ search: "found", inquiry: "received", historical: true });
      expect(signals).toEqual([found("SKU-A"), found("SKU-B"), received("SKU-A"), received("SKU-B"), found("SKU-C"), found("SKU-A")]);
    } finally { lookup.mockRestore(); db.close(); }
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
    expect(JSON.stringify(listing)).not.toMatch(/stock|price|450 mL|本机介绍|100057430155|item\.jd\.com|supply_note/);
    await expect(service.commit(preview.draft_id, preview.digest)).resolves.toMatchObject({ status: "succeeded" });
    expect(fixture.stub.publishCalls[0]!.body).toEqual(listing);
    expect(readFileSync(fixture.productsFile,"utf8")).toBe(bytes);
  });
  it("已确认的历史完整商品仅参与原店对账，过期后仍可核对，不能重发", async () => {
    const f = createFixture();
    const table = productTable(OWNER);
    table.products[0] = { ...table.products[0]!, title: "历史标题", valid_until: new Date(Date.now()+120000).toISOString() };
    writeFileSync(f.productsFile, JSON.stringify({ ...table, merchant_id: MERCHANT }));
    const old = newService(f);
    const draft = await old.preview([SEL("SKU-A")]);
    expect(draft.items[0]?.listing.fresh_until).toBeTruthy();
    expect((await old.commit(draft.draft_id, draft.digest)).succeeded).toBe(1);
    const bytes = readFileSync(f.productsFile);
    const current = newService(f, {
      discoveryOnly: true,
      now: () => new Date(Date.parse(String(draft.items[0]!.listing.fresh_until)) + 60000),
    });
    const review = await current.reviewPublications("owner", true);
    expect(review).toMatchObject({ status: "clear", recovered_items: 0, pending_batches: 0 });
    expect(JSON.stringify(review)).not.toMatch(/历史标题|fresh_until|SKU-A|lst_/);
    await expect(current.commit(draft.draft_id, draft.digest)).rejects.toMatchObject({code:"DRAFT_CORRUPTED"});
    f.rebind("different-binding");
    expect((await current.reviewPublications("owner", true)).status).toBe("unverified");
    expect(f.stub.publishCalls).toHaveLength(1);
    expect(readFileSync(f.productsFile)).toEqual(bytes);
  });

  it("0.12.40 旧记录必须逐项匹配原商品和摘要后才能补记，并且不能重发完整草稿", async () => {
    const f = createFixture();
    writeFileSync(f.productsFile, JSON.stringify({ ...productTable(OWNER), merchant_id: MERCHANT }));
    f.stub.failSku["SKU-A"] = { status: 503 };
    const old = newService(f);
    const draft = await old.preview([SEL("SKU-A")]);
    expect((await old.commit(draft.draft_id, draft.digest)).pending).toBe(1);
    const row = {
      listing_type:"product", listing_id:"lst_historical", source_product_ref:"SKU-A",
      listing_digest:draft.items[0]!.listing_digest.slice(7), publication_state:"ACTIVE",
      owner_agent_id:CATALOG_AGENT, merchant_id:MERCHANT, governance_hold:0, republish_required:false,
    };
    let remote = { ...row, listing_digest:"0".repeat(64) };
    const current = newService(f, { discoveryOnly:true, fetchImpl:async(url,init) => {
      if (String(url).includes("/listings?")) return Response.json({ok:true,results:[remote]});
      return f.fetchImpl(url,init);
    }});
    expect(await current.reviewPublications("owner", true)).toMatchObject({status:"pending",recovered_items:0});
    remote = row;
    expect(await current.reviewPublications("owner", false)).toMatchObject({status:"pending",recovered_items:0});
    expect(await current.reviewPublications("owner", true)).toMatchObject({status:"clear",recovered_items:1});
    expect(await current.reviewPublications("owner", true)).toMatchObject({status:"clear",recovered_items:0});
    await expect(current.commit(draft.draft_id, draft.digest)).rejects.toMatchObject({code:"DRAFT_CORRUPTED"});
    expect(f.stub.publishCalls).toHaveLength(1);
  });

  it("未知完整字段即使摘要及原幂等键一致也不能作为旧版发布依据", async () => {
    const f = createFixture();
    writeFileSync(f.productsFile, JSON.stringify({ ...productTable(OWNER), merchant_id: MERCHANT }));
    const original = await newService(f).preview([SEL("SKU-A")]);
    const file = path.join(f.dataDir, "listing-publication", "drafts", original.draft_id + ".json");
    const { createHash } = await import("node:crypto");
    const { canonicalize } = await import("../src/negotiation/jcs.js");
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const draft = JSON.parse(readFileSync(file, "utf8"));
    const item = draft.items[0];
    item.listing.brand = "额外字段";
    item.listing_digest = signedListingDigest(item.listing);
    item.idempotency_key = "kiwi-listing:" + hash(draft.binding.binding_id + ":" + item.listing_digest);
    delete draft.digest;
    draft.digest = "sha256:" + hash(canonicalize(draft));
    writeFileSync(file, JSON.stringify(draft));
    const service = newService(f, { discoveryOnly:true });
    expect(await service.reviewPublications("owner", true)).toEqual({status:"unverified",code:"CHECK_PUBLICATION_HISTORY"});
    expect(f.stub.publishCalls).toHaveLength(0);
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
    await expect(service.preview([SEL("SKU-A")])).rejects.toMatchObject({
      code: "LISTING_PUBLISH_NOT_CONNECTED",
      message: expect.stringContaining("核对原店开通进度"),
    });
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

describe("会话选择本店已保存、尚未发布的商品",()=>{
  function savedFixture(){
    const {fixture,makeBoth}=excelFixture();
    const table=JSON.parse(readFileSync(fixture.productsFile,"utf8"));
    const [first]=table.products;
    const persist=()=>writeFileSync(fixture.productsFile,JSON.stringify(table));
    for(const [i,sku] of ["SKU-C","SKU-NEW","SKU-OTHER","SKU-NOCAT","SKU-EXPIRED","SKU-TEST","SKU-PAUSED"].entries()){
      const row={...first,sku,title:"本地新品"+i,supply_note:"private-only",stock:217};
      if(sku==="SKU-NOCAT") delete row.category;
      if(sku==="SKU-EXPIRED") row.valid_until="2020-01-01T00:00:00Z";
      if(sku==="SKU-TEST") row.test=true;
      if(sku==="SKU-PAUSED")row.status="paused";
      table.products.push(row);
    }
    persist();
    const list=async (query:Record<string,unknown>={},who="owner")=>makeBoth().savedProducts(query,who);
    const select=async(sku:string)=>{
      const page=await list({sku});
      expect(page.status).toBe("verified");
      const [item]=page.items as {sku:string;revision:string}[];
      return {sku:item!.sku,revision:item!.revision};
    };
    const publish=(items:unknown[],who="owner")=>makeBoth().publishSaved({items},who);
    return {fixture,makeBoth,table,persist,list,select,publish};
  }
  it("只读筛出没有目录记录的条目，排除在架、暂停和明确撤回，不返回私有值",async()=>{
    const f=savedFixture();
    const before=readFileSync(f.fixture.productsFile);
    const result=await f.list();
    expect(result).toMatchObject({status:"verified",total:6,count:6,next_cursor:null,items:[
      {sku:"SKU-NEW",state:"ready"},{sku:"SKU-OTHER",state:"ready"},
      {sku:"SKU-NOCAT",state:"category_required"},{sku:"SKU-EXPIRED",state:"expired"},
      {sku:"SKU-TEST",state:"test"},{sku:"SKU-PAUSED",state:"paused"},
    ]});
    expect(JSON.stringify(result)).not.toMatch(/private-only|stock|price|supply_note|SKU-C"/);
    expect(await f.list({title:"本地新品1"})).toMatchObject({total:1,items:[{sku:"SKU-NEW"}]});
    expect(await f.list({sku:"SKU-C"})).toMatchObject({total:0});
    expect(readFileSync(f.fixture.productsFile)).toEqual(before);
    expect(f.fixture.stub.publishCalls).toHaveLength(0);
  });
  it("首次按点名编号发布，重启回读、重放和补齐目录类目均不修改原表",async()=>{
    const f=savedFixture();
    const before=readFileSync(f.fixture.productsFile);
    const selected=[await f.select("SKU-NEW"),{...await f.select("SKU-NOCAT"),category:"工具"}];
    const first=await f.publish(selected);
    expect(first).toMatchObject({status:"succeeded",published:2,replay:false});
    expect(f.fixture.stub.publishCalls.map(c=>c.body.source_product_ref)).toEqual(["SKU-NEW","SKU-NOCAT"]);
    expect(f.fixture.stub.publishCalls[1]?.body.category).toBe("工具");
    expect(JSON.stringify(f.fixture.stub.publishCalls)).not.toMatch(/private-only|供货|stock|price/);
    expect(await f.publish(selected)).toMatchObject({status:"succeeded",operation:first.operation,replay:true});
    const prior=await f.makeBoth().excelReceipt({batch:first.batch},"owner");
    expect(prior).toMatchObject({status:"succeeded",historical:true,operation:first.operation});
    expect((await f.makeBoth().excelReceipt({batch:first.batch},"other")).status).toBe("unknown");
    expect(f.fixture.stub.publishCalls).toHaveLength(2);
    expect(readFileSync(f.fixture.productsFile)).toEqual(before);
  });
  it("旧版本、错人、暂停、缺类目和名额不足都整批拦截",async()=>{
    const f=savedFixture();
    const target=await f.select("SKU-NEW");
    for(const sku of ["SKU-NOCAT","SKU-EXPIRED","SKU-PAUSED","SKU-TEST"]){
      expect((await f.publish([target,await f.select(sku)])).status).toBe("blocked");
    }
    expect((await f.publish([target,target])).status).toBe("invalid");
    expect((await f.publish([{...target,price:"9"}])).status).toBe("invalid");
    expect((await f.publish([{...target,category:"其他"}])).status).toBe("blocked");
    expect((await f.publish([target],"other")).status).toBe("blocked");
    expect((await f.publish([{...target,sku:"SKU-C"}])).status).toBe("blocked");
    f.table.products.find((row:{sku:string})=>row.sku===target.sku).stock=99;
    f.persist();
    expect(await f.publish([target])).toMatchObject({code:"PRODUCT_CHANGED"});
    f.table.products.push(...["X1","X2","X3","X4"].map(sku=>({...f.table.products[0],sku,title:sku})));
    f.persist();
    const full=await Promise.all(["X1","X2","X3","X4"].map(sku=>f.select(sku)));
    expect(await f.publish(full)).toMatchObject({code:"CAPACITY_EXCEEDED"});
    expect(f.fixture.stub.publishCalls).toHaveLength(0);
  });
  it("旧草稿和在途商品不改发，明确失败行走原回执及原签名键",async()=>{
    const f=savedFixture();
    const draft=newService(f.fixture,{discoveryOnly:true});
    const first=await f.select("SKU-NEW");
    await draft.preview([{sku:first.sku,category:"tools"}],"owner");
    expect((await f.list({sku:first.sku})).items).toMatchObject([{state:"review_required"}]);
    expect(await f.publish([first])).toMatchObject({code:"CHECK_ORIGINAL_RECEIPT"});
    const selected=[await f.select("SKU-OTHER"),{...await f.select("SKU-NOCAT"),category:"工具"}];
    f.fixture.stub.failSku["SKU-OTHER"]={status:503};
    f.fixture.stub.failSku["SKU-NOCAT"]={status:410};
    const attempted=await f.publish(selected);
    expect(attempted).toMatchObject({pending:1,failed:1});
    const history=await f.makeBoth().excelReceipt({batch:attempted.batch},"owner");
    const retry={batch:attempted.batch,operation:attempted.operation,retry_ref:history.retry_ref};
    expect((await f.list({sku:"SKU-OTHER"})).items).toMatchObject([{state:"review_required"}]);
    expect(await f.makeBoth().retryExcel({...retry,rows:[1]},"owner")).toMatchObject({code:"ONLY_FAILED_ROWS"});
    delete f.fixture.stub.failSku["SKU-NOCAT"];
    expect(await f.makeBoth().retryExcel({...retry,rows:[2]},"owner")).toMatchObject({published:1,pending:1});
    expect(f.fixture.stub.publishCalls).toHaveLength(3);
    expect(f.fixture.stub.publishCalls[2]?.key).toBe(f.fixture.stub.publishCalls[1]?.key);
  });
});
