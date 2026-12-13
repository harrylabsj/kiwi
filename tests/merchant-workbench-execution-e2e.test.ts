import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { WriteApprovalCandidateStore } from "../src/agent/merchant/action-candidate.js";
import { FakeMerchantClient, fakeMerchantProduct } from "../src/agent/merchant/fake-merchant-client.js";
import { ADMIN_SESSION_COOKIE, MerchantAdminSessions } from "../src/auth/merchant-sessions.js";
import { createMerchantManagementApiHandler } from "../src/http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../src/http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import {
  WorkbenchReconciliationStore,
  WorkbenchReconciliationWorker,
  type OperationResult,
} from "../src/http/merchant-management/reconciliation-worker.js";
import {createChatReception} from "../src/merchant/chat-reception.js";
import {createServiceControlExecutors} from "../src/merchant/service-control-executors.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";
import { WorkbenchConfirmationStore } from "../src/http/merchant-management/webauthn-confirmation.js";
import { merchantAdminSurface } from "../src/merchant-admin/pending-page.js";
import { MerchantCoreService } from "../src/merchant-core/service.js";
import { testProfile } from "./helpers.js";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { counterBasis,NegotiationApprovalStore } from "../src/a2a/server/negotiation-approvals.js";
import { counterDecisionExecutor,createCounterReview } from "../src/merchant/counter-review.js";

const MERCHANT = "merchant-001";
const PRINCIPAL = "merchant-agent:merchant-001";
const HUMAN = "owner:merchant-001";
const ORIGIN = "https://merchant.example";
const RP_ID = "merchant.example";
const NOW = new Date("2026-09-21T12:00:00.000Z");

const db = new DatabaseSync(":memory:");
const sessions = new MerchantAdminSessions({ db: new DatabaseSync(":memory:") });
const confirmations = new WorkbenchConfirmationStore({ db, now: () => NOW.toISOString() });
const reconciliations = new WorkbenchReconciliationStore({ db, now: () => NOW.toISOString(), jitter: () => 0 });
const client = new FakeMerchantClient({ products: [fakeMerchantProduct()] });
const keyPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const credentialId = "credential-e2e";
const quoteDir=mkdtempSync(join(tmpdir(),"kiwi-quote-device-"));
const queue=NegotiationApprovalStore.forDataDir(quoteDir,()=>NOW.toISOString());
const stock={sku:"SKU-001",title:"测试商品",currency:"CNY",unit:"件",stock:10,price:100,
  status:"active" as const,updated_at:NOW.toISOString(),valid_until:"2032-01-01T00:00:00Z"};
const policy={min_unit_price_private:72.55,sku_max_discount_percent:{"SKU-001":5}};
const quoteContext={queue,merchantId:MERCHANT,owner:HUMAN,product:()=>stock,policy:()=>policy,operating:()=>true,now:()=>NOW};
let signCount=0;
const state=new MutableServiceState("OPERATING");
const readiness=async()=>({ready:true,checks:{identity:{ok:true},storage:{ok:true},policy:{ok:true},products:{ok:true}}});

let core: MerchantCoreService;
let server: Server;
let base: string;
let auth: { cookie: string; csrf: string };

beforeAll(async () => {
  migrateMemorySchema(db);
  state.attachPersistence(db,MERCHANT);
  db.prepare(
    `INSERT INTO principals
     (principal_id, owner_id, role, locale, timezone, memory_schema_version, created_at, updated_at)
     VALUES (?, ?, 'merchant', 'zh-CN', 'Asia/Shanghai', 3, ?, ?)`,
  ).run(PRINCIPAL, MERCHANT, NOW.toISOString(), NOW.toISOString());
  const approvals = new WriteApprovalCandidateStore({
    db,
    principalId: PRINCIPAL,
    now: () => NOW.toISOString(),
  });
  core = new MerchantCoreService({
    profile: testProfile(),
    merchantClient: client,
    approvals,
    mode: () => "supervised",
    now: () => NOW.toISOString(),
    commandPrincipalId: PRINCIPAL,
    extraExecutors:[counterDecisionExecutor(quoteContext),...createServiceControlExecutors({state,readiness})],
  });
  const admin = merchantAdminSurface(core);
  confirmations.persistVerifiedCredential({
    registrationVerified: true,
    credentialId,
    merchantId: MERCHANT,
    actorId: HUMAN,
    publicKeyPem: keyPair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    rpId: RP_ID,
    origin: ORIGIN,
  });
  const operations = new MerchantManagementOperationStore({ db, now: () => NOW.toISOString() });
  server = createServer(
    createMerchantManagementApiHandler({
      merchantId: MERCHANT,
      generation: () => 1,
      runtimeVersion: "test",
      sessions,
      allowedOrigins: [ORIGIN],
      listPending: () => admin.listPending(),
      mintCandidateConfirmation: () => "legacy-not-used",
      executeDecision: async () => {},
      drafts: new MerchantImportDraftStore({ db, now: () => NOW.toISOString() }),
      operations,
      serviceState: state,
      readiness: async () => ({ ready: true, checks: {} }),
      workbenchConfirmations: confirmations,
      now: () => NOW,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  const session = sessions.createSession({ principalId: HUMAN, merchantId: MERCHANT, role: "owner" });
  const sessionResponse = await fetch(`${base}/merchant/api/session`, {
    headers: { cookie: `${ADMIN_SESSION_COOKIE}=${session.sessionId}` },
  });
  const sessionBody = (await sessionResponse.json()) as { csrf_token: string };
  auth = { cookie: `${ADMIN_SESSION_COOKIE}=${session.sessionId}`, csrf: sessionBody.csrf_token };
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  rmSync(quoteDir,{recursive:true,force:true});
});

async function post(path: string, body: unknown): Promise<Response> {
  return await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      cookie: auth.cookie,
      origin: ORIGIN,
      "x-csrf-token": auth.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function makeAssertion(challenge: string): Record<string, string> {
  const clientData = Buffer.from(
    JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false }),
  );
  const authenticatorData = Buffer.alloc(37);
  createHash("sha256").update(RP_ID).digest().copy(authenticatorData);
  authenticatorData[32] = 0x05;
  authenticatorData.writeUInt32BE(++signCount, 33);
  const signed = Buffer.concat([
    authenticatorData,
    createHash("sha256").update(clientData).digest(),
  ]);
  return {
    credential_id: credentialId,
    client_data_json: clientData.toString("base64url"),
    authenticator_data: authenticatorData.toString("base64url"),
    signature: sign("sha256", signed, keyPair.privateKey).toString("base64url"),
  };
}

describe("Workbench WebAuthn → outbox → Merchant Core E2E", () => {
  it("executes exactly the committed candidate and the worker becomes idle", async () => {
    const prepared = await core.prepareInventoryUpdate({ sku: "sku-001", stock: 5 });
    const candidateId = prepared.candidate.candidate_id;
    const created = await post("/merchant/api/v1/confirmations", {
      candidate_id: candidateId,
      decision: "approve",
    });
    const descriptor = (await created.json()) as { confirmation_id: string };
    const optionResponse = await post(
      `/merchant/api/v1/confirmations/${encodeURIComponent(descriptor.confirmation_id)}/assertion-options`,
      {},
    );
    const assertionOptions = (await optionResponse.json()) as { challenge: string };
    const decision = await post(
      `/merchant/api/v1/approvals/${encodeURIComponent(candidateId)}/decisions`,
      {
        confirmation_id: descriptor.confirmation_id,
        decision: "approve",
        expected_version: 1,
        assertion: makeAssertion(assertionOptions.challenge),
      },
    );
    expect(decision.status).toBe(202);

    const admin = merchantAdminSurface(core);
    const worker = new WorkbenchReconciliationWorker(reconciliations, {
      workerId: "test-worker",
      merchantId: MERCHANT,
      execute: async (lease): Promise<OperationResult> => {
        await admin.executeCommittedDecision!(
          {
            operationId: lease.operationId,
            candidateId: lease.candidateId,
            actorId: lease.actorId,
            decision: lease.decision,
          },
          confirmations,
        );
        return { status: "succeeded" };
      },
      query: async () => ({ status: "unknown", error: "not expected" }),
    });
    expect(await worker.runOnce()).toBe("outbox");
    expect((await client.getProduct("sku-001")).stock).toBe(5);
    expect(core.getCommand(candidateId)?.status).toBe("executed");
    expect(await worker.runOnce()).toBe("idle");
  });
});

describe("单笔还价从会话到 WebAuthn 和实际报价队列",()=>{
  it.each(["approve_counter","reject_counter","reject_legacy"])("没有签名不执行，签名后只执行一次 %s",async(action)=>{
    const fact={negotiation_id:"neg-"+action,sku:stock.sku,currency:"CNY",unit:"件",quantity:2,
      buyer_offer_minor:7600,public_bound_minor:9500,floor_minor:7255,
      signed_counter:{buyer:"hash-of-test-buyer",basis:counterBasis({...stock,priceMinor:10000,policy})}};
    const legacy=action==="reject_legacy";
    if(legacy)queue.recordPending({...fact,signed_counter:undefined});
    else expect(queue.reviewSignedCounter(fact)).toEqual({status:"pending"});
    const review=createCounterReview({...quoteContext,core,confirmations});
    const pending=queue.list("pending").find(r=>r.negotiation_id===fact.negotiation_id)!;
    const {negotiation_id,sku,currency,unit,quantity,buyer_offer_minor}=fact;
    const choice={action,approval_id:pending.approval_id,negotiation_id,sku,currency,unit,quantity,buyer_offer_minor,
      ...(action==="approve_counter"?{price:"79.50"}:{})};
    expect((await review({...choice,approved:true},HUMAN,MERCHANT)).status).toBe("invalid");
    expect((await review({...choice,quantity:9},HUMAN,MERCHANT,legacy)).status).toBe("blocked");
    expect((await review(choice,HUMAN,"other")).status).toBe("blocked");
    if(legacy){
      expect((await review(choice,HUMAN,MERCHANT)).status).toBe("invalid");
      expect((await review({...choice,action:"approve_counter",price:"79.50"},HUMAN,MERCHANT,true)).status).toBe("invalid");
      expect((await review({...choice,price:"79.50"},HUMAN,MERCHANT,true)).status).toBe("invalid");
      expect((await review({...choice,quantity:9},HUMAN,MERCHANT,true)).status).toBe("blocked");
      expect((await review(choice,HUMAN,"other",true)).status).toBe("blocked");
    }
    const proposal=await review(choice,HUMAN,MERCHANT,legacy);
    expect(proposal.status).toBe("awaiting_device");
    expect(queue.list("pending").some(r=>r.approval_id===choice.approval_id)).toBe(true);
    const descriptor=confirmations.requestProjectionByRef({requestRef:String(proposal.request_ref),merchantId:MERCHANT,actorId:HUMAN});
    expect(JSON.stringify(descriptor.snapshot)).not.toMatch(/floor_minor|signed_counter|hash-of-test-buyer/);
    const id=descriptor.candidate_id;
    await expect(core.executeApproved(id,"fake")).rejects.toThrow();
    const request=await post("/merchant/api/v1/confirmations/"+descriptor.confirmation_id+"/assertion-options",{});
    expect(request.status).toBe(200);
    const signed=makeAssertion(((await request.json()) as {challenge:string}).challenge);
    const result=await post("/merchant/api/v1/approvals/"+id+"/decisions",{
      confirmation_id:descriptor.confirmation_id,decision:"approve",expected_version:1,assertion:signed,
    });
    expect(result.status,await result.text()).toBe(202);
    expect(queue.list("pending").some(r=>r.approval_id===choice.approval_id)).toBe(true);
    const worker=new WorkbenchReconciliationWorker(reconciliations,{
      workerId:"test-counter-worker",merchantId:MERCHANT,
      execute:async lease=>{
        await core.executeCommittedDecision({operationId:lease.operationId,candidateId:lease.candidateId,actorId:lease.actorId,decision:lease.decision},confirmations);
        return {status:"succeeded"};
      },query:async()=>({status:"unknown",error:"not expected"}),
    });
    expect(await worker.runOnce()).toBe("outbox");
    expect(core.getCommand(id)?.status).toBe("executed");
    expect(await worker.runOnce()).toBe("idle");
    const check=await review({action:"status",approval_id:pending.approval_id},HUMAN,MERCHANT,legacy);
    expect(check.item).toMatchObject({status:action==="approve_counter"?"approved":"rejected",operation_id:proposal.operation_id});
    expect(JSON.stringify(check)).not.toMatch(/floor_minor|signed_counter|hash-of-test-buyer/);
    if(action==="approve_counter"){
      expect(queue.consume(fact)).toBeUndefined();
      expect(queue.reviewSignedCounter(fact)).toMatchObject({status:"approved",record:{approved_minor:7950}});
      expect(queue.reviewSignedCounter(fact)).toEqual({status:"consumed"});
    }else if(legacy){
      expect(check.item).toMatchObject({unverified_buyer:true,expires_at:null});
      expect(queue.consume(fact)).toBeUndefined();
      expect(queue.list("rejected").find(r=>r.approval_id===pending.approval_id)?.approved_minor).toBeUndefined();
    }else expect(queue.reviewSignedCounter(fact)).toEqual({status:"rejected"});
  });
});

it("会话暂停 → 本人签名 → 异步恢复 → 查询原操作编号",async()=>{
  const service=createChatReception({state,core,merchantId:MERCHANT,owner:HUMAN,readiness,confirmations,
    operations:new MerchantManagementOperationStore({db}),now:()=>NOW});
  const call=(params:Record<string,unknown>)=>service(params,HUMAN,MERCHANT);
  const pause={action:"pause",review_id:(await call({action:"status"})).review_id};
  expect(await call(pause)).toMatchObject({status:"paused"});
  const resume={action:"resume",review_id:(await call({action:"status"})).review_id};
  const request=await call(resume);
  expect(request).toMatchObject({status:"awaiting_device"});
  expect(await call(resume)).toMatchObject({status:"blocked"});
  const receipt={action:"status",operation_id:request.operation_id};
  expect(await call(receipt)).toMatchObject({matched:false,service_state:"PAUSED"});
  const descriptor=confirmations.requestProjectionByRef({requestRef:String(request.request_ref),merchantId:MERCHANT,actorId:HUMAN});
  const options=await post("/merchant/api/v1/confirmations/"+descriptor.confirmation_id+"/assertion-options",{});
  const assertion=makeAssertion(((await options.json()) as {challenge:string}).challenge);
  const reply=await post("/merchant/api/v1/approvals/"+descriptor.candidate_id+"/decisions",{
    confirmation_id:descriptor.confirmation_id,decision:"approve",expected_version:1,assertion});
  expect(reply.status,await reply.text()).toBe(202);
  expect(state.gateCheck().accepting).toBe(false);
  const worker=new WorkbenchReconciliationWorker(reconciliations,{
    workerId:"reception-worker",merchantId:MERCHANT,execute:async lease=>{
      const result=await core.executeCommittedDecision({operationId:lease.operationId,candidateId:lease.candidateId,
        actorId:lease.actorId,decision:lease.decision},confirmations);
      expect(result).toMatchObject({kind:"executed"});
      return {status:"succeeded"};
    },query:async()=>({status:"unknown",error:"not expected"}),
  });
  expect(await worker.runOnce()).toBe("outbox");
  expect(await worker.runOnce()).toBe("idle");
  expect(state.gateCheck().accepting).toBe(true);
  expect(await call(receipt)).toMatchObject({matched:true,service_state:"OPERATING",service_revision:3});
  expect(await call({...receipt,operation_id:"wop_"+"b".repeat(32)})).toMatchObject({matched:false});
  expect(await call(pause)).toMatchObject({status:"blocked"});
  expect(state.gateCheck().accepting).toBe(true);
});
