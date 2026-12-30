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
import {fixtureEnv,signedFixtureRequest,signFixture} from "./workbuddy-owner-fixture.js";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {startSetupServer} from "../src/workbuddy-adapter/cli.js";
import {parseOpeningLink} from "../src/workbuddy-adapter/opening-link.js";
import { DatabaseSync } from "node:sqlite";
import {BuyerFollowups} from "../src/merchant-core/support/buyer-followups.js";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { FixedInstanceMcpClient } from "../src/workbuddy-adapter/mcp-client.js";
import { OnboardingStore } from "../src/cloud/onboarding/store.js";
import { bootstrapCloudRuntime, CloudStartupError } from "../src/cloud/bootstrap.js";
import { enrollmentStorePath } from "../src/cloud/binding/enrollment-challenge.js";
import { writeAdminCredentials, verifyAdminPassword } from "../src/auth/merchant-sessions.js";
import { CloudConfigError } from "../src/cloud/config.js";
import { JSONRPC_CODES } from "../src/a2a/server/errors.js";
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

const fixtureOrigin="https://m1-runtime.example.app.workbuddy.host";
const signedLocalFetch:typeof fetch=(url,init)=>fetch(url,signedFixtureRequest(fixtureOrigin,new URL(String(url)).pathname,init));
function cloudEnv(options: {
  port: number;
  dataDir: string;
  profilePath: string;
  auth?: string;
  sku?: string;
}): Record<string, string | undefined> {
  return {
    ...fixtureEnv,
    PORT: String(options.port),
    KIWI_CLOUD_PUBLIC_ORIGIN: fixtureOrigin,
    KIWI_CLOUD_DATA_DIR: options.dataDir,
    KIWI_CLOUD_PROFILE: options.profilePath,
    KIWI_CLOUD_A2A_AUTH: options.auth ?? "bearer:KIWI_TEST_A2A_TOKEN",
    KIWI_CATALOG_URL: "https://catalog.test",
    KIWI_TEST_A2A_TOKEN: "test-bearer-token",
    ...(options.sku !== undefined ? { KIWI_CLOUD_READINESS_SKU: options.sku } : {}),
  };
}

describe("云端单实例启动（T013/T014/T015/T016）", () => {
  it("云端文件店经桌面适配器读到本店商品，目录发布需独立授权和有效绑定",async()=>{
    const commerce=await startFakeCommerce(TEST_SKU);
    const dataDir=tempDir("kiwi-store-reads-");
    const profilePath=writeCloudProfile(dataDir,commerce,{name:"测试用品店"});
    const port=await freePort();
    const file=path.join(dataDir,"products.json");
    const table={ schema_version:"0.1.2",runtime_owner_id:MERCHANT_ID,source:"merchant_upload",
      generated_at:"2026-12-12T00:00:00Z",
      products:["TEST-A","TEST-B"].map(sku=>({sku,title:sku,price:19.9,unit:"把",currency:"CNY",
        status:"active",updated_at:"2026-12-12T00:00:00Z",valid_until:"2099-01-01T00:00:00Z"})) };
    writeFileSync(file,JSON.stringify(table));
    const instance=await bootstrapCloudRuntime({
      env:{...cloudEnv({port,dataDir,profilePath,auth:"signature"}),KIWI_CLOUD_PRODUCTS_FILE:file,
        KIWI_WORKBUDDY_EXCEL_PUBLISH:"1",KIWI_WORKBUDDY_ACTIVITY_RECORD:"1",KIWI_BUYER_FOLLOWUPS:"1"},artifactRoot:"/workspace",log:()=>{},
      catalogFetchImpl:async()=>new Response(null,{status:503}),
    });
    const db=new DatabaseSync(path.join(dataDir,"oauth.sqlite"));
    try {
      const store=new MerchantOAuthStore({db,workBuddyOrigin:fixtureOrigin});
      const clientFor=async(scope:string,principal="merchant-agent:"+MERCHANT_ID)=>{
        const issued=store.issueTokenPair({client_id:"test-client",merchant_id:MERCHANT_ID,
          principal_id:principal,scope});
        const binding=createFixedInstanceBinding({instanceUrl:"http://127.0.0.1:"+port+"/mcp"});
        const client=new FixedInstanceMcpClient({binding,accessToken:issued.access_token,shareCode:"",fetchImpl:signedLocalFetch});
        await client.initialize();
        return client;
      };
      const read=await clientFor("merchant:read merchant:write merchant:owner");
      const summary=await read.callTool("kiwi_merchant_store_status",{});
      expect(summary.structuredContent).toMatchObject({local_products:2,active_products:null,excel_authorized:false});
      expect(JSON.stringify(summary)).not.toContain("device_code");
      const list=await read.callTool("kiwi_merchant_list_products",{});
      expect(list.structuredContent).toMatchObject({source:"file-product-table",total:2,items:[{sku:"TEST-A"},{sku:"TEST-B"}]});
      const upcoming={expires_within_days:100000,limit:1};
      const expiryPage=(await read.callTool("kiwi_merchant_list_products",upcoming)).structuredContent;
      expect(expiryPage).toMatchObject({source:"file-product-table",expires_within_days:100000,total:2,count:1,next_cursor:"1"});
      const second=(await read.callTool("kiwi_merchant_list_products",{...upcoming,cursor:"1"})).structuredContent;
      expect(second).toMatchObject({count:1,next_cursor:null});
      expect(JSON.stringify(expiryPage)).not.toMatch(/supply_note|floor|price|merchant_id/);
      for(const bad of [{title:"other"},{expires_within_days:-1},{migration:true},{expires_within_days:1.5}]){
        expect((await read.callTool("kiwi_merchant_list_products",{...upcoming,...bad})).isError).toBe(true);
      }
      expect(summary.structuredContent?.channel_pages).toEqual({alipay:true,weixin:true});
      const channel="kiwi_merchant_channel_status";
      const inspect="merchant:read merchant:channels-read";
      expect((await read.listTools()).map(t=>t.name)).not.toContain(channel);
      expect((await read.callTool(channel,{channel:"alipay"})).isError).toBe(true);
      const observer=await clientFor(inspect);
      expect((await observer.listTools()).map(t=>t.name)).toContain(channel);
      expect((await observer.callTool(channel,{channel:"alipay"})).structuredContent).toEqual({channel:"alipay",state:"disabled"});
      const forged={channel:"alipay",migration_ticket:"a".repeat(64)};
      expect((await observer.callTool(channel,forged)).isError).toBe(true);
      const channelEditor=await clientFor("merchant:read merchant:channels-read merchant:excel-publish");
      expect((await channelEditor.callTool(channel,forged)).isError).toBe(true);
      expect((await channelEditor.callTool(channel,{...forged,channel:"weixin"})).isError).toBe(true);
      expect((await channelEditor.callTool(channel,{channel:"alipay"})).structuredContent).toEqual({channel:"alipay",state:"disabled"});
      expect((await observer.callTool(channel,{channel:"weixin"})).structuredContent).toEqual({channel:"weixin",state:"disconnected"});
      expect((await observer.callTool(channel,{channel:"weixin",action:"begin"})).isError).toBe(true);
      expect((await (await clientFor(inspect,"other-owner")).callTool(channel,{channel:"alipay"})).isError).toBe(true);
      const activity="kiwi_merchant_store_activity";
      expect((await read.listTools()).map(t=>t.name)).not.toContain(activity);
      expect((await read.callTool(activity,{section:"orders"})).isError).toBe(true);
      const ops=await clientFor("merchant:read merchant:activity-read");
      expect((await ops.listTools()).map(t=>t.name)).toContain(activity);
      for(const section of ["plans","followups","orders","opportunities","approvals"]) {
        const result=await ops.callTool(activity,{section});
        expect(result.structuredContent).toMatchObject({section,source:"store-operations",total:0,items:[]});
      }
      expect((await ops.callTool(activity,{section:"orders",merchant_id:"other"})).isError).toBe(true);
      const qr="kiwi_merchant_buyer_questions",qw="kiwi_merchant_handle_question";
      const queue=new BuyerFollowups(path.join(dataDir,"a2a"),MERCHANT_ID,()=>new Date().toISOString());
      const createdQuestion=queue.create({buyer:"buyer:private",negotiation:"neg_member",message:"msg_private",sku:"TEST-A",topic:"material",wireDigest:"d",index:0});
      for(const user of [read,ops,await clientFor("merchant:read merchant:questions-manage")]){
        const visible=(await user.listTools()).map(t=>t.name);
        expect(visible).not.toContain(qr);
        expect(visible).not.toContain(qw);
        expect((await user.callTool(qr,{action:"list"})).isError).toBe(true);
      }
      const qReader=await clientFor("merchant:read merchant:questions-read");
      const qOwner=await clientFor("merchant:read merchant:questions-read merchant:questions-manage");
      const cases=(await qReader.callTool(qr,{action:"list"})).structuredContent;
      expect(cases).toMatchObject({items:[{case_ref:createdQuestion?.case_ref,status:"pending"}]});
      expect(JSON.stringify(cases)).not.toMatch(/buyer:private|neg_member|msg_private/);
      const prepare={action:"preview",case_ref:createdQuestion?.case_ref,sku:"TEST-A",version:1,topic:"material",
         quantity:null,decision:"answer",answer:"不锈钢"};
      expect((await qReader.callTool(qw,prepare)).isError).toBe(true);
      expect((await qOwner.callTool(qr,prepare)).isError).toBe(true);
      const check=(await qOwner.callTool(qw,prepare)).structuredContent;
      expect(check?.status).toBe("preview");
      const commitAnswer=await qOwner.callTool(qw,{...prepare,action:"apply",review_id:check?.review_id});
      expect(commitAnswer.structuredContent).toMatchObject({status:"applied",item:{status:"answered",version:3}});
      expect(JSON.stringify(commitAnswer)).not.toContain("不锈钢");
      expect(queue.readBuyer("buyer:private","neg_member",createdQuestion!.case_ref)?.answer).toBe("不锈钢");
      expect(queue.readBuyer("buyer:wrong","neg_member",createdQuestion!.case_ref)).toBeUndefined();
      const record="kiwi_merchant_record_activity";
      const manual={action:"manual_order",order_no:"store-test-1",currency:"CNY",observed_at:"2026-01-01T00:00:00Z",
        lines:[{sku:"TEST-A",quantity:2,line_total:"39.80"}]};
      expect((await ops.callTool(record,manual)).isError).toBe(true);
      const writer=await clientFor("merchant:read merchant:activity-record");
      expect((await writer.listTools()).map(t=>t.name)).toContain(record);
      expect((await writer.callTool(activity,{section:"orders"})).isError).toBe(true);
      expect((await writer.callTool(record,manual)).structuredContent).toMatchObject({status:"recorded",replay:false});
      expect((await writer.callTool(record,manual)).structuredContent).toMatchObject({status:"recorded",replay:true});
      expect((await ops.callTool(activity,{section:"orders"})).structuredContent).toMatchObject({
        total:1,items:[{evidence_source:"manual_report",payment_status:null,fulfillment_status:null}]});
      const {orderNumberRef}=await import("../src/mcp/store-order-query.js");
      const query={section:"orders",order_ref:orderNumberRef(manual.order_no)};
      const match=(await ops.callTool(activity,query)).structuredContent;
      expect(match).toMatchObject({total:1,items:[{evidence_source:"manual_report",submission_verified:true}]});
      expect(JSON.stringify(match)).not.toMatch(/store-test-1|TEST-A|39\.80|total_minor/);
      for(const user of [read,writer,await clientFor("merchant:read merchant:activity-read","other-owner")]){
        expect((await user.callTool(activity,query)).isError).toBe(true);
      }
      expect((await ops.callTool(activity,{...query,merchant_id:"other"})).isError).toBe(true);
      const manage="kiwi_merchant_manage_activity";
      for(const other of [read,writer,ops,await clientFor("merchant:read merchant:activity-manage")]){
        expect((await other.listTools()).map(t=>t.name)).not.toContain(manage);
        expect((await other.callTool(manage,{action:"plan_create"})).isError).toBe(true);
      }
      const manager=await clientFor("merchant:read merchant:activity-read merchant:activity-manage");
      expect((await manager.listTools()).map(t=>t.name)).toContain(manage);
      expect((await manager.listTools()).map(t=>t.name)).not.toContain(record);
      const found=await manager.callTool("kiwi_merchant_get_product",{sku:"TEST-A"});
      const argsPlan={action:"plan_create",sku:"TEST-A",product_revision:(found.structuredContent?.product as {revision:string}).revision,
        effective_from:"now",quantity_min:2};
      const created=await manager.callTool(manage,argsPlan);
      expect(created.structuredContent).toMatchObject({status:"applied",state:"ACTIVE",revision:1});
      expect((await manager.callTool(manage,argsPlan)).structuredContent).toMatchObject({replay:true,changed_since:false});
      expect((await ops.callTool(activity,{section:"plans"})).structuredContent)
        .toMatchObject({total:1,items:[{sku:"TEST-A",local_plan:true,quantity_min:2}]});
      const name="kiwi_merchant_publish_excel";
      expect((await ops.listTools()).map(t=>t.name)).not.toContain(name);
      const args={sheet:{fields:["title","price"],numbers:[2],rows:[["测试","12"]],ignored:0}};
      expect((await read.listTools()).map(t=>t.name)).not.toContain(name);
      expect((await read.callTool(name,args)).isError).toBe(true);
      const authorized=await clientFor("merchant:read merchant:excel-publish");
      const reviewTool="kiwi_merchant_publication_review";
      expect((await authorized.listTools()).map(tool=>tool.name)).toContain(reviewTool);
      expect((await read.listTools()).map(tool=>tool.name)).not.toContain(reviewTool);
      expect((await read.callTool(reviewTool,{})).isError).toBe(true);
      expect((await authorized.callTool(reviewTool,{publish:true})).isError).toBe(true);
      expect((await (await clientFor("merchant:read merchant:excel-publish","other-owner")).callTool(reviewTool,{})).isError).toBe(true);
      expect((await authorized.callTool(reviewTool,{})).structuredContent).toMatchObject({status:"unverified"});
      const retryTool="kiwi_merchant_retry_excel";
      expect((await authorized.listTools()).map(tool=>tool.name)).toContain(retryTool);
      expect((await read.listTools()).map(tool=>tool.name)).not.toContain(retryTool);
      const attempt={operation:"a".repeat(64),batch:"b".repeat(64),retry_ref:"c".repeat(64),rows:[4]};
      expect((await read.callTool(retryTool,attempt)).isError).toBe(true);
      expect((await (await clientFor("merchant:read merchant:excel-publish","other-owner")).callTool(retryTool,attempt)).isError).toBe(true);
      const receiptTool="kiwi_merchant_excel_receipt";
      expect((await authorized.listTools()).map(tool=>tool.name)).toContain(receiptTool);
      expect((await read.listTools()).map(tool=>tool.name)).not.toContain(receiptTool);
      expect((await read.callTool(receiptTool,{batch:"0".repeat(64)})).isError).toBe(true);
      const visibilityQuery={batch:"a".repeat(64),verify_visibility:true};
      expect((await read.callTool(receiptTool,visibilityQuery)).isError).toBe(true);
      expect((await (await clientFor("merchant:read merchant:excel-publish","other-owner")).callTool(receiptTool,visibilityQuery)).isError).toBe(true);
      expect((await authorized.callTool(receiptTool,{...visibilityQuery,send:true})).structuredContent).toMatchObject({status:"invalid"});
      expect((await (await clientFor("merchant:read merchant:excel-publish","other-owner")).callTool(receiptTool,
        {batch:"0".repeat(64)})).isError).toBe(true);
      expect((await authorized.listTools()).map(t=>t.name)).toContain(name);
      expect((await authorized.callTool("kiwi_merchant_store_status",{})).structuredContent).toMatchObject({excel_authorized:true});
      expect((await authorized.callTool(activity,{section:"approvals"})).isError).toBe(true);
      expect((await authorized.callTool(record,manual)).isError).toBe(true);
      const price="kiwi_merchant_discount_rule";
      const apply="kiwi_merchant_apply_discount";
      expect((await authorized.listTools()).map(t=>t.name)).not.toContain(apply);
      expect((await authorized.callTool(apply,{review_id:"fake"})).isError).toBe(true);
      const reception="kiwi_merchant_reception_control";
      expect((await read.listTools()).map(t=>t.name)).not.toContain(reception);
      expect((await read.callTool(reception,{action:"status"})).isError).toBe(true);
      const quotes="kiwi_merchant_quote_review";
      expect((await read.listTools()).map(t=>t.name)).not.toContain(quotes);
      expect((await read.callTool(quotes,{action:"list"})).isError).toBe(true);
      const legacyQuotes="kiwi_merchant_legacy_quote_review";
      const reviewer=await clientFor("merchant:read merchant:counter-review");
      expect((await reviewer.listTools()).map(t=>t.name)).not.toContain(legacyQuotes);
      expect((await reviewer.callTool(legacyQuotes,{action:"list"})).isError).toBe(true);
      const legacyReviewer=await clientFor("merchant:read merchant:legacy-counter-review");
      expect((await legacyReviewer.listTools()).map(t=>t.name)).toContain(legacyQuotes);
      expect((await legacyReviewer.listTools()).map(t=>t.name)).not.toContain(quotes);
      expect((await legacyReviewer.callTool(quotes,{action:"list"})).isError).toBe(true);
      expect((await legacyReviewer.callTool(legacyQuotes,{action:"list"})).structuredContent)
        .toMatchObject({status:"verified",items:[],total:0});
      const wrongLegacy=await clientFor("merchant:read merchant:legacy-counter-review","other-owner");
      expect((await wrongLegacy.callTool(legacyQuotes,{action:"list"})).isError).toBe(true);
      expect((await reviewer.listTools()).map(t=>t.name)).toContain(quotes);
      expect((await reviewer.callTool(quotes,{action:"list"})).structuredContent)
        .toMatchObject({status:"verified",items:[],total:0});
      expect((await reviewer.callTool(quotes,{action:"approve_counter",approved:true})).structuredContent?.status)
        .not.toBe("awaiting_device");
      const pricer=await clientFor("merchant:read merchant:discount-limit-8");
      expect((await pricer.listTools()).map(t=>t.name)).toContain(apply);
      expect((await pricer.callTool(price,{action:"apply",review_id:"fake"})).isError).toBe(true);
      const blocked=await pricer.callTool(price,{action:"preview",sku:"TEST-A",discount_percent:10});
      expect(blocked.structuredContent).toMatchObject({status:"preview",can_apply:false});
      const quote=await pricer.callTool(price,{action:"preview",sku:"TEST-A",discount_percent:8});
      expect(quote.structuredContent).toMatchObject({can_apply:true,after:{sku_discount_percent:8,public_counter_bound_minor:1831}});
      const commit=await pricer.callTool(apply,{review_id:quote.structuredContent?.review_id});
      expect(commit.structuredContent).toMatchObject({status:"applied",version:1});
      expect((await read.callTool(price,{action:"read",sku:"TEST-B"})).structuredContent).toMatchObject({rule:{sku_discount_percent:null}});
      const termsRead="kiwi_merchant_quote_terms",termsWrite="kiwi_merchant_apply_quote_terms";
      const termsOwner=await clientFor("merchant:read merchant:quote-terms");
      const readTerms=async()=> (await read.callTool(termsRead,{action:"read"})).structuredContent;
      expect(await readTerms()).toMatchObject({status:"verified",authorized:false,rule:{lead_days:null,ttl_seconds:300}});
      for(const unauthorized of [read,pricer,manager,writer]){
        expect((await unauthorized.listTools()).map(t=>t.name)).not.toContain(termsWrite);
        expect((await unauthorized.callTool(termsRead,{action:"preview",lead_days:2})).structuredContent)
          .toMatchObject({status:"preview",can_apply:false});
        expect((await unauthorized.callTool(termsWrite,{review_id:"bad"})).isError).toBe(true);
      }
      expect((await termsOwner.listTools()).map(t=>t.name)).toContain(termsWrite);
      expect((await termsOwner.listTools()).map(t=>t.name)).not.toContain(apply);
      expect((await termsOwner.callTool(termsRead,{action:"apply",review_id:"bad"})).isError).toBe(true);
      const timing=(await termsOwner.callTool(termsRead,{action:"preview",lead_days:3,ttl_seconds:1800})).structuredContent;
      expect(timing).toMatchObject({status:"preview",can_apply:true});
      const reviewed={review_id:timing?.review_id};
      expect((await termsOwner.callTool(termsWrite,reviewed)).structuredContent).toMatchObject({status:"applied",version:2,replay:false});
      expect((await termsOwner.callTool(termsWrite,reviewed)).structuredContent).toMatchObject({status:"applied",version:2,replay:true});
      expect(await readTerms()).toMatchObject({rule:{lead_days:3,ttl_seconds:1800}});
      expect((await read.callTool(price,{action:"read",sku:"TEST-A"})).structuredContent).toMatchObject({rule:{sku_discount_percent:8}});
      const autoRead="kiwi_merchant_auto_quote",autoSet="kiwi_merchant_set_auto_quote";
      const autoOwner=await clientFor("merchant:read merchant:auto-quote-control");
      for(const user of [read,authorized,termsOwner,pricer,manager]){
        expect((await user.listTools()).map(t=>t.name)).not.toContain(autoSet);
        expect((await user.callTool(autoRead,{action:"read"})).structuredContent).toMatchObject({enabled:true,authorized:false});
        expect((await user.callTool(autoSet,{action:"disable",review_id:"fake"})).isError).toBe(true);
      }
      const autoState=(await autoOwner.callTool(autoRead,{action:"read"})).structuredContent;
      expect(autoState).toMatchObject({enabled:true,authorized:true});
      expect((await autoOwner.callTool(autoRead,{action:"disable",review_id:autoState?.review_id})).isError).toBe(true);
      expect((await (await clientFor("merchant:read merchant:auto-quote-control","other-owner")).callTool(autoSet,
        {action:"disable",review_id:autoState?.review_id})).isError).toBe(true);
      expect((await autoOwner.callTool(autoSet,{action:"disable",review_id:autoState?.review_id})).structuredContent)
        .toMatchObject({status:"applied",enabled:false});
      const stopped=(await autoOwner.callTool(autoRead,{action:"read"})).structuredContent;
      expect(stopped?.enabled).toBe(false);
      expect((await autoOwner.callTool(autoSet,{action:"enable",review_id:stopped?.review_id})).structuredContent)
        .toMatchObject({status:"applied",enabled:true});
      const editName="kiwi_merchant_edit_product";
      expect((await authorized.listTools()).map(t=>t.name)).not.toContain(editName);
      expect((await authorized.callTool(editName,{})).isError).toBe(true);
      const editor=await clientFor("merchant:read merchant:product-edit");
      const editorNames=(await editor.listTools()).map(t=>t.name);
      expect(editorNames).toContain(editName);
      expect(editorNames).not.toContain(name);
      expect(editorNames).not.toContain(record);
      const visibility="kiwi_merchant_change_listing";
      expect(editorNames).not.toContain(visibility);
      expect((await editor.callTool(visibility,{action:"withdraw",sku:"TEST-A"})).isError).toBe(true);
      const shelf=await clientFor("merchant:read merchant:listing-manage");
      const renewTool="kiwi_merchant_renew_product";
      const extend={sku:"TEST-A",expected_revision:"sha256:"+"1".repeat(64),extend_days:30};
      for(const who of [read,editor,authorized,shelf,termsOwner]){
        expect((await who.listTools()).map(t=>t.name)).not.toContain(renewTool);
        expect((await who.callTool(renewTool,extend)).isError).toBe(true);
      }
      const renewer=await clientFor("merchant:read merchant:product-renewal");
      const renewalTools=(await renewer.listTools()).map(t=>t.name);
      expect(renewalTools).toContain(renewTool);
      for(const other of [editName,name,visibility,termsWrite])expect(renewalTools).not.toContain(other);
      expect((await (await clientFor("merchant:read merchant:product-renewal","other-owner")).callTool(renewTool,extend)).isError).toBe(true);
      expect((await renewer.callTool(renewTool,{...extend,price:"0.01"})).structuredContent).toMatchObject({status:"invalid"});
      expect((await editor.callTool(editName,{sku:extend.sku,expected_revision:extend.expected_revision,
        changes:{valid_until:"2032-01-01T00:00:00.000Z"}})).structuredContent).toMatchObject({status:"invalid"});
      const tools=(await shelf.listTools()).map(t=>t.name);
      expect(tools).toContain(visibility);
      expect(tools).toContain("kiwi_merchant_listing_status");
      expect(tools).not.toContain(editName);
      expect((await read.callTool("kiwi_merchant_listing_status",{action:"restore",sku:"TEST-A"})).isError).toBe(true);
      const result=await authorized.callTool(name,args);
      expect(result.structuredContent).toMatchObject({status:"blocked",code:"CHECK_STORE_AND_BINDING"});
      expect(readFileSync(file,"utf8")).toBe(JSON.stringify(table));
    } finally { db.close(); await instance.close(); }
  });

  it("开店后桌面授权直达原实例，无需手填地址或分享码，目录未激活不报成功",async()=>{
    const dataDir=tempDir("kiwi-desktop-opening-"),desktop=tempDir("kiwi-desktop-local-");
    const port=await freePort(), commerce=await startFakeCommerce(TEST_SKU);
    const name="隔离开店样例",owner="merchant-"+"a".repeat(32);
    const profilePath=writeCloudProfile(dataDir,commerce,{name});
    writeFileSync(profilePath,readFileSync(profilePath,"utf8").replaceAll("merchant-001",owner));
    writeAdminCredentials(dataDir,{merchantId:owner,principalId:"merchant-agent:"+owner,password:ADMIN_PASSWORD});
    const env=cloudEnv({port,dataDir,profilePath,auth:"signature"});
    env.KIWI_CLOUD_PUBLIC_ORIGIN="https://kiwi-fixture.app.workbuddy.host";
    env.KIWI_CLOUD_PRODUCTS_FILE=path.join(dataDir,"products.json");
    env.KIWI_CLOUD_CONFIG=path.join(dataDir,"cloud.config.json");
    const opening={origin:env.KIWI_CLOUD_PUBLIC_ORIGIN!,app_id:"app-fixture",runtime_owner:owner,store_name:name,created_at:new Date().toISOString()};
    writeFileSync(env.KIWI_CLOUD_CONFIG,JSON.stringify({workbuddy_opening:opening}));
    const runtime=await bootstrapCloudRuntime({env,artifactRoot:"/workspace",log:()=>{},catalogFetchImpl:async()=>new Response(null,{status:503})});
    const local="http://127.0.0.1:"+port;
    const original=globalThis.fetch;
    const request=vi.spyOn(globalThis,"fetch").mockImplementation(async(input,init)=>{
      const url=new URL(String(input));
      if(url.origin===opening.origin)return original(local+url.pathname+url.search,signedFixtureRequest(opening.origin,url.pathname,init));
      if(url.hostname!=="127.0.0.1")throw Error("external request blocked");
      return original(input,init);
    });
    // A pre-existing installation without an explicit new-store mode remains compatible.
    expect(await (await fetch(local+"/merchant/")).text()).toContain("商家工作台");
    const launch=()=>startSetupServer(desktop,parseOpeningLink({opening}));
    let session:Awaited<ReturnType<typeof launch>>|undefined;
    try{
      session=await launch();
      expect((await fetch(session.origin+"/")).status).toBe(404);
      const start=await fetch(session.link!,{redirect:"manual"});
      expect(start.status).toBe(303);
      const authorize=new URL(start.headers.get("location")!);
      expect(authorize.origin).toBe(opening.origin);
      expect(authorize.searchParams.get("redirect_uri")).toBe(session.origin+"/oauth/callback");
      // 未选择首批商品的新店只申请基础读取；写入权限按需另行授权。
      expect(authorize.searchParams.get("scope")).toBe("merchant:read");
      const loginUrl=new URL((await fetch(authorize,{redirect:"manual"})).headers.get("location")!,opening.origin);
      expect(loginUrl.pathname).toBe("/admin/login");
      const loginPage=await (await fetch(loginUrl,{redirect:"manual"})).text();
      expect(loginPage).toContain("登录原店，继续授权");
      expect(loginPage).not.toContain("工作台");
      const next=loginUrl.searchParams.get("next")!;
      expect(next).toBe(authorize.pathname+authorize.search);
      const logged=await fetch(local+"/admin/login",{method:"POST",redirect:"manual",headers:{"content-type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({password:ADMIN_PASSWORD,next})});
      const cookie=logged.headers.get("set-cookie")?.split(";")[0]??"";
      expect(logged.headers.get("location")).toBe(next);
      const page=await fetch(new URL(logged.headers.get("location")!,opening.origin),{headers:{cookie},redirect:"manual"});
      const text=await page.text();
      expect(text).toContain("本次为只读授权，不包含商品写入权限");
      expect(text).toContain("写入权限按需单独申请");
      expect(text).not.toContain("同意授权并上架");
      expect(text).not.toMatch(/工作台|逐次确认/);
      const csrf=/name="csrf" value="([^"]+)"/.exec(text)?.[1];
      expect(csrf).toBeTruthy();
      const confirmed=await fetch(local+"/oauth/authorize",{method:"POST",headers:{cookie,"content-type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({csrf:csrf!,decision:"approve"}),redirect:"manual"});
      const back=new URL(confirmed.headers.get("location")!);
      expect(back.origin).toBe(session.origin);
      expect((await fetch(back+"&state=duplicate")).status).toBe(400);
      expect((await fetch(back)).status).toBe(200);
      expect(await session.completion).toMatchObject({status:"connected",code:"CHECK_ACTIVATION",local_products:0,
        card_verified:false,excel_authorized:false,store_name:name});
      expect((await fetch(back)).status).toBe(400);
      await expect(launch()).rejects.toThrow(/Existing store/);
      expect(readFileSync(path.join(desktop,"binding.json"),"utf8")).not.toContain(ADMIN_PASSWORD);
    }finally{request.mockRestore();await session?.close();await runtime.close();}
  },30000);

  it("会话暂停后拒绝新签名询价，重启不复活且保留原商品与暂停回执",async()=>{
    const commerce=await startFakeCommerce(TEST_SKU);
    const dataDir=tempDir("kiwi-chat-reception-"), port=await freePort();
    const profilePath=writeCloudProfile(dataDir,commerce);
    const file=path.join(dataDir,"products.json");
    const original=JSON.stringify({schema_version:"0.1.2",runtime_owner_id:MERCHANT_ID,source:"merchant_upload",
      generated_at:"2026-01-01T00:00:00Z",products:[{sku:"TEST-X",title:"示例",price:99,stock:9,
      unit:"件",currency:"CNY",status:"active",updated_at:"2026-01-01T00:00:00Z",valid_until:"2099-01-01T00:00:00Z"}]});
    writeFileSync(file,original);
    const buyer=generateA2aSigningIdentity("buyer-reception-test");
    writeFileSync(path.join(dataDir,"a2a-trusted-keys.json"),JSON.stringify([{
      keyid:buyer.keyid,algorithm:buyer.algorithm,publicKeyPem:buyer.publicKeyPem}]));
    const env={...cloudEnv({port,dataDir,profilePath,auth:"signature"}),KIWI_CLOUD_PRODUCTS_FILE:file,KIWI_WORKBUDDY_EXCEL_PUBLISH:"1"};
    const start=()=>bootstrapCloudRuntime({env,artifactRoot:"/workspace",log:()=>{},catalogFetchImpl:async()=>new Response(null,{status:503})});
    const inquiry=async(n:string)=>{
      const body=JSON.stringify({jsonrpc:"2.0",id:n,method:"SendMessage",params:{message:{role:"ROLE_USER",parts:[{text:"咨询商品"}],messageId:"msg-reception-"+n}}});
      const headers={"content-type":"application/json","A2A-Version":"1.0"};
      const signed=new HttpMessageSigner({keyid:buyer.keyid,algorithm:buyer.algorithm,privateKey:buyer.privateKeyPem,nonce:n.repeat(32)}).sign({
        url:"https://m1-runtime.example.app.workbuddy.host/a2a",method:"POST",body:Buffer.from(body),headers});
      const res=await fetch("http://127.0.0.1:"+port+"/a2a",{method:"POST",body,headers:{...headers,...signed,connection:"close"}});
      return await res.json();
    };
    let runtime=await start();
    const db=new DatabaseSync(path.join(dataDir,"oauth.sqlite"));
    try{
      const issued=new MerchantOAuthStore({db,workBuddyOrigin:fixtureOrigin}).issueTokenPair({client_id:"reception-test",merchant_id:MERCHANT_ID,
        principal_id:"merchant-agent:"+MERCHANT_ID,scope:"merchant:read merchant:reception-control"});
      const binding=createFixedInstanceBinding({instanceUrl:"http://127.0.0.1:"+port+"/mcp"});
      const connect=async()=>{
        // Keep the test process from pooling a socket from the previous Runtime.
        const client=new FixedInstanceMcpClient({binding,accessToken:issued.access_token,shareCode:"",
          fetchImpl:signedLocalFetch});
        await client.initialize();
        return async(args:Record<string,unknown>)=>(await client.callTool("kiwi_merchant_reception_control",args)).structuredContent;
      };
      let control=await connect();
      expect(await inquiry("1")).toHaveProperty("result");
      const before=await control({action:"status"});
      expect(before).toMatchObject({service_state:"OPERATING",next_action:"pause"});
      const pause={action:"pause",review_id:before?.review_id};
      const stopped=await control(pause);
      expect(stopped).toMatchObject({status:"paused",service_state:"PAUSED",service_revision:2,replayed:false});
      expect(await inquiry("2")).toMatchObject({error:{code:JSONRPC_CODES.UNAVAILABLE,message:expect.stringContaining("PAUSED")}});
      await runtime.close();
      runtime=await start();
      control=await connect();
      expect(await inquiry("3")).toMatchObject({error:{code:JSONRPC_CODES.UNAVAILABLE,message:expect.stringContaining("PAUSED")}});
      expect(await control(pause)).toMatchObject({operation_id:stopped?.operation_id,replayed:true,service_revision:2});
      const paused=await control({action:"status"});
      expect(paused).toMatchObject({next_action:"resume",service_revision:2});
      // The local product exists, but is not yet linked to a catalog merchant.
      expect(await control({action:"resume",review_id:paused?.review_id})).toMatchObject({status:"blocked",code:"NOT_READY",failed_checks:["products"]});
      expect(await inquiry("4")).toMatchObject({error:{code:JSONRPC_CODES.UNAVAILABLE,message:expect.stringContaining("PAUSED")}});
      expect(readFileSync(file,"utf8")).toBe(original);
    } finally {db.close();await runtime.close();}
  },30000);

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
      env: cloudEnv({ port, dataDir, profilePath, sku: TEST_SKU, auth: "signature" }), artifactRoot,
      log: (line) => logLines.push(line),
    });
    try {
      const imported = JSON.parse(readFileSync(path.join(dataDir, "admin-credentials.json"), "utf8"));
      expect(verifyAdminPassword(importedPassword, imported.password_hash)).toBe(true);
      expect(existsSync(staged)).toBe(false);
      const bootstrapFetch = await fetch(`http://127.0.0.1:${port}/admin-bootstrap.json`);
      expect(bootstrapFetch.status).toBe(404);
      // Native claim works before login. A cookie, replay or modified body cannot authorize it.
      const {operationDigest,OWNER_HEADER}=await import("../src/auth/workbuddy-request.js");
      const pathForClaim="/control/original-claim";
      const claimUrl="http://127.0.0.1:"+port+pathForClaim;
      const command=JSON.stringify({action:"instance",nonce:"e".repeat(64)});
      const signature=signFixture(fixtureOrigin,operationDigest(pathForClaim,command));
      const postClaim=(body:string,proof?:string,cookie?:string)=>fetch(claimUrl,{
        method:"POST",body,headers:{"content-type":"application/json",
          ...(proof?{[OWNER_HEADER]:proof}:{}),...(cookie?{cookie}:{})},
      });
      expect((await postClaim(command)).status).toBe(403);
      expect((await postClaim(JSON.stringify({action:"status"}),signature)).status).toBe(403);
      const claimResponse=await postClaim(command,signature);
      expect(claimResponse.status).toBe(200);
      const signed=await claimResponse.json() as {origin:string;thumbprint:string;version:string;expires:number;signature:string};
      expect(signed.origin).toBe(fixtureOrigin);
      expect((await postClaim(command,signature)).status).toBe(403);
      const referenceBody=JSON.stringify({action:"reference"});
      const reference=await postClaim(referenceBody,signFixture(fixtureOrigin,operationDigest(pathForClaim,referenceBody)));
      expect(await reference.json()).toEqual({enrollment_id:null});
      const login = await fetch(`http://127.0.0.1:${port}/admin/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: importedPassword }).toString(), redirect: "manual" });
      expect(login.status).toBe(303);
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      expect(cookie).toBeDefined();
      expect((await postClaim(command,undefined,cookie)).status).toBe(403);
      const connection = await fetch(`http://127.0.0.1:${port}/merchant/api/v1/catalog/connect`, { headers: { cookie: cookie! } });
      expect(connection.status).toBe(200);
      expect(await connection.json()).toMatchObject({ status: "idle", published: false });
      const pairing = await fetch(`http://127.0.0.1:${port}/merchant/api/v1/catalog/connect/pairing`, { headers: { cookie: cookie! } });
      expect(await pairing.json()).toEqual({ pairing: null });
      const base = "http://127.0.0.1:" + port;
      const session = await fetch(base + "/merchant/api/session", { headers: { cookie: cookie! } });
      const { csrf_token } = await session.json() as { csrf_token:string };
      const nonce = "b".repeat(64);
      const proof = await fetch(base + "/merchant/api/v1/catalog/connect/instance-proof", {
        method: "POST", headers: { cookie:cookie!, "x-csrf-token":csrf_token, "content-type":"application/json" },
        body: JSON.stringify({nonce}),
      });
      expect(proof.status).toBe(200);
      const record = await proof.json() as {origin:string;thumbprint:string;version:string;expires:number;signature:string};
      const card = await (await fetch(base+"/.well-known/agent-card.json")).json() as {securitySchemes:Record<string,{publicKeyPem:string}>};
      const pem = card.securitySchemes["kiwi-signature"]!.publicKeyPem;
      const { verify } = await import("node:crypto");
      const valid = (n:string) => verify(null,Buffer.from(JSON.stringify(["kiwi.original-instance.v1",
        record.origin,record.thumbprint,record.version,n,record.expires])),pem,Buffer.from(record.signature,"hex"));
      expect(verify(null,Buffer.from(JSON.stringify(["kiwi.original-instance.v1",signed.origin,
        signed.thumbprint,signed.version,"e".repeat(64),signed.expires])),pem,Buffer.from(signed.signature,"hex"))).toBe(true);
      expect(valid(nonce)).toBe(true);
      expect(valid("c".repeat(64))).toBe(false);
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
