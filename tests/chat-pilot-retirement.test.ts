import { ReceptionReplyOutbox } from "../src/a2a/reception/reply-outbox.js";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { evaluateChatPilot,pilotCollectionRevision } from "../src/cloud/chat-pilot.js";
import { deviceAuthority } from "../src/cloud/device-authority.js";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { WriteApprovalCandidateStore } from "../src/agent/merchant/action-candidate.js";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { WorkbenchReconciliationStore } from "../src/http/merchant-management/reconciliation-worker.js";
import { WorkbenchConfirmationStore } from "../src/http/merchant-management/webauthn-confirmation.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { validCollectionDetails } from "../src/http/merchant-management/api.js";
import { AlipayCollectionStore } from "../src/merchant-core/collection/alipay-store.js";
import type { CloudRuntimeConfig } from "../src/cloud/config.js";
import { readOpeningStatus } from "../src/workbuddy-adapter/opening-link.js";

type Options = Parameters<typeof evaluateChatPilot>[0];
let dir: string, db: DatabaseSync, oauth: DatabaseSync, options: Options;
const owner = "shop-1",
  principal = "merchant-agent:shop-1";
const now = () => Date.parse("2026-12-13T03:00:00Z");
const iso = () => new Date(now()).toISOString();
const origin = "https://original.app.workbuddy.host";
const binding = {
  agentId: "cagt_abc",
  merchantId: "mkt_1",
  bindingId: "b_active",
  bindingVersion: 1,
  keyThumbprint: "sha256:" + "a".repeat(64),
  runtimeOrigin: origin,
  a2aEndpoint: origin + "/a2a",
  cardRevision: 2,
  expiresAt: new Date(now() + 60000).toISOString(),
};
const status = (patch: Partial<Options> = {}) => evaluateChatPilot({ ...options, ...patch });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chat-retire-"));
  db = new DatabaseSync(join(dir, "state.sqlite"));
  oauth = new DatabaseSync(join(dir, "oauth.sqlite"));
  migrateMemorySchema(db);
  new WorkbenchReconciliationStore({ db, now: iso });
  new WorkbenchConfirmationStore({ db, now: iso });
  new MerchantManagementOperationStore({ db, now: iso });
  new AlipayCollectionStore(db, owner);
  const store = new MerchantOAuthStore({ db: oauth, now: iso });
  const client = store.registerClient({
    client_name: "kiwi-workbuddy-adapter",
    redirect_uris: ["http://127.0.0.1:9999/oauth/callback"],
  });
  store.issueTokenPair({
    client_id: client.client_id,
    merchant_id: owner,
    principal_id: principal,
    scope: "merchant:read merchant:excel-publish",
  });
  options = {
    owner,
    principal,
    requested: owner,
    enabled: true,
    db,
    pending: () => 0,
    state: "OPERATING",
    now,
    config: {
      dataDir: dir,
      catalogUrl: "https://catalog.example",
      publicOrigin: origin,
      a2aAuth: { mode: "signature" },
      sample: false,
    } as CloudRuntimeConfig,
    binding: async () => binding,
    approvedCard: async () => ({...binding,approvedCardDigest:"sha256:"+"2".repeat(64)}),
    catalogMerchant: () => binding.merchantId,
    reviewPublications: async()=>({status:"clear",pending_batches:0,open_previews:0,uncertain_items:0,unsent_items:0}),
    ready: async () => true,
    desktopReadVerified:()=>true,
  };
});
afterEach(() => {
  db.close();
  oauth.close();
  rmSync(dir, { recursive: true, force: true });
});

it("只为明确点名的授权原店开启试点，普通实例不做额外远端查询", async () => {
  const check = vi.fn(async () => binding);
  expect(await status({ requested: undefined, binding: check })).toBe("off");
  expect(await status({ requested: "other", binding: check })).toBe("owner_mismatch");
  expect(await status({ enabled: false, binding: check })).toBe("incompatible_runtime");
  expect(await status({ state: "PAUSED", binding: check })).toBe("service_not_operating");
  expect(await status({ pending: () => 2, binding: check })).toBe("pending_approval");
  expect(check).not.toHaveBeenCalled();
  expect(await status({desktopReadVerified:()=>false})).toBe("desktop_read_required");
  expect(await status()).toBe("enabled");
});
it.each(["wrong_principal", "wrong_store", "wrong_scope", "expired", "revoked", "wrong_client"])(
  "无对应店主的有效桌面授权时保留入口 %s",
  async (field) => {
    const mutation = {
      wrong_principal: "UPDATE oauth_tokens SET principal_id='another'",
      wrong_store: "UPDATE oauth_tokens SET merchant_id='another'",
      wrong_scope: "UPDATE oauth_tokens SET scope='merchant:read merchant:write'",
      expired: "UPDATE oauth_tokens SET expires_at='2026-12-13T03:00:00Z'",
      revoked: "UPDATE oauth_tokens SET revoked_at='2026-12-13T02:00:00Z'",
      wrong_client: "UPDATE oauth_clients SET client_name='other'",
    }[field]!;
    oauth.exec(mutation);
    expect(await status()).toBe("desktop_authorization_required");
  },
);
it("目录和商品源要匹配，当次签名不通过或就绪检查失败时保留旧入口", async () => {
  expect(await status({ catalogMerchant: () => "foreign" })).toBe("binding_not_verified");
  expect(await status({ binding: async () => ({ ...binding, expiresAt: iso() }) })).toBe(
    "binding_not_verified",
  );
  expect(
    await status({
      binding: async () => ({ ...binding, runtimeOrigin: "https://other.app.workbuddy.host" }),
    }),
  ).toBe("binding_not_verified");
  expect(await status({ binding: async () => ({ ...binding, cardRevision: null }) })).toBe(
    "binding_not_verified",
  );
  expect(await status({ ready: async () => false })).toBe("store_not_ready");
  expect(
    await status({
      binding: async () => {
        throw Error("private");
      },
    }),
  ).toBe("check_unavailable");
});
it("仅在原绑定、就绪及授权通过后核对商品发布，不完整的回执不能放行", async () => {
  const reviewPublications=vi.fn(async()=>({status:"pending"}));
  expect(await status({reviewPublications,requested:undefined})).toBe("off");
  expect(await status({reviewPublications,ready:async()=>false})).toBe("store_not_ready");
  expect(reviewPublications).not.toHaveBeenCalled();
  expect(await status({reviewPublications})).toBe("pending_publication");
  expect(reviewPublications).toHaveBeenCalledWith(binding);
  for(const report of [{status:"clear"},{status:"unverified"},{status:"clear",pending_batches:0,
    open_previews:0,uncertain_items:0,unsent_items:1}]){
    expect(await status({reviewPublications:async()=>report})).toBe("publication_check_unavailable");
  }
});
it.each(["before", "during"] as const)("已批准但尚未执行的原单阻止切换，且不改写决定 %s", async (when) => {
  db.prepare("INSERT INTO principals(principal_id,owner_id,role,created_at,updated_at) VALUES(?,?,'merchant',?,?)")
    .run(principal, owner, iso(), iso());
  const store = new WriteApprovalCandidateStore({ db, principalId: principal, now: iso });
  const approve = () => {
    const candidate = store.create({
      tool: "draft_product_change", arguments: { sku: "fixture" },
      preconditions: { principal, merchant_id: owner }, risk: "high",
      expires_at: new Date(now() + 60000).toISOString(),
    });
    return store.markApproved(candidate.candidate_id);
  };
  let original = when === "before" ? approve() : undefined;
  const current = {
    pending: () => store.readPending().length,
    approvedCard: async () => {
      original ??= approve();
      return options.approvedCard();
    },
  };
  expect(await status(current)).toBe("pending_reconciliation");
  expect(store.readPending()).toEqual([]);
  expect(store.get(original!.candidate_id)).toEqual(original);
  expect(store.executionWasClaimed(original!.candidate_id)).toBe(false);
  store.supersede(original!.candidate_id);
  expect(await status(current)).toBe("enabled");
});

it("关联收款、微信和仍需核实的在途操作不能被旧入口切换覆盖", async () => {
  db.exec(
    "INSERT INTO alipay_collection_config(merchant_id,version,enabled,recipient) VALUES('shop-1','fixture',1,'fixture')",
  );
  expect(await status()).toBe("protected_channel_in_use");
  db.exec("UPDATE alipay_collection_config SET enabled=0");
  expect(await status()).toBe("protected_channel_in_use");
  new AlipayCollectionStore(db,owner).replace("fixture",{recipient:"fixture",enabled:false,account:"test@example.invalid"},principal,iso());
  const wx = join(dir, "weixin-workbench", createHash("sha256").update(owner).digest("hex"));
  mkdirSync(wx, { recursive: true });
  writeFileSync(join(wx, "credentials.json"), "{}");
  expect(await status()).toBe("protected_channel_in_use");
  rmSync(wx, { recursive: true });
  db.exec(
    "INSERT INTO workbench_reconciliation_jobs VALUES ('op-1','shop-1','a','b',1,'human_required',0,NULL,NULL,NULL,'c')",
  );
  expect(await status()).toBe("pending_reconciliation");
  db.exec("UPDATE workbench_reconciliation_jobs SET status='completed'");
  const receipts = new MerchantManagementOperationStore({ db, now: iso });
  const op = receipts.begin({
    merchantId: owner,
    actorId: principal,
    commandType: "runtime.safety_stop",
    idempotencyKey: "active",
    requestDigest: "fixture",
  });
  expect(op.kind).toBe("execute");
  expect(await status()).toBe("pending_reconciliation");
  if (op.kind === "execute") receipts.release(op.operationId);
  expect(await status()).toBe("enabled");
});
it("会话只显示安全的入口状态，不回显任意错误文本", async () => {
  const data = {
    source: "file-product-table",
    entry_mode: "conversation",
    pilot_status: "enabled",
    private: "hidden",
    entry_source:"pilot",
  };
  const client = {
    listTools: async () => [{ name: "kiwi_merchant_store_status" }],
    callTool: async () => ({ text: "", isError: false, structuredContent: data }),
  };
  expect(await readOpeningStatus(client)).toMatchObject({
    entry_mode: "conversation",
    pilot_status: "enabled",
  });
  expect((await readOpeningStatus(client)).entry_source).toBe("pilot");
  data.pilot_status="device_authority_unverified";
  expect((await readOpeningStatus(client)).pilot_status).toBe("device_authority_unverified");
  data.entry_source="new_store";
  expect((await readOpeningStatus(client)).entry_source).toBe("new_store");
  data.entry_mode="legacy";
  expect(await readOpeningStatus(client)).not.toHaveProperty("entry_source");
  data.entry_source="internal-path";
  data.pilot_status = "internal-path";
  data.entry_mode = "arbitrary";
  expect(JSON.stringify(await readOpeningStatus(client))).not.toMatch(
    /internal-path|arbitrary|hidden/,
  );
});

it("收款试点只认本店原版本及直接店主审计，不绕开微信和待审批保护",async()=>{
 const store=new AlipayCollectionStore(db,owner);
 const data={enabled:true,recipient:"fixture",account:"test@example.invalid"};
 const {version}=store.replace(null,data,principal,iso());
 const collection=()=>pilotCollectionRevision(db,owner,principal,version);
 expect(collection()).toBe(version);
 expect(pilotCollectionRevision(db,owner,"other",version)).toBeUndefined();
 expect(pilotCollectionRevision(db,"other",principal,version)).toBeUndefined();
 expect(await status()).toBe("protected_channel_in_use");
 expect(await status({collection:()=>"*"})).toBe("protected_channel_in_use");
 expect(await status({collection,pending:()=>1})).toBe("pending_approval");
 expect(await status({collection})).toBe("desktop_authorization_required");
 oauth.exec("UPDATE oauth_tokens SET scope='merchant:read merchant:excel-publish merchant:channels-read'");
 expect(await status({collection,desktopReadVerified:()=>false})).toBe("desktop_read_required");
 expect(await status({collection})).toBe("enabled");
 const wx=join(dir,"weixin-workbench",createHash("sha256").update(owner).digest("hex"));
 mkdirSync(wx,{recursive:true});
 writeFileSync(join(wx,"credentials.json"),"{}");
 expect(await status({collection})).toBe("protected_channel_in_use");
});
it("检查过程中更换收款版本、缺少审计或停用配置都要求重新核对",async()=>{
 const store=new AlipayCollectionStore(db,owner);
 const data={enabled:true,recipient:"fixture",account:"test@example.invalid"};
 const {version}=store.replace(null,data,principal,iso());
 const collection=()=>version;
 oauth.exec("UPDATE oauth_tokens SET scope='merchant:read merchant:excel-publish merchant:channels-read'");
 expect(await status({collection,ready:async()=>{
  store.replace(version,{...data,account:"another@example.invalid"},principal,iso());
  return true;
 }})).toBe("protected_channel_in_use");
 const current=store.current()!;
 db.exec("DELETE FROM alipay_collection_audit_changes");
 expect(await status({collection:()=>current.version})).toBe("protected_channel_in_use");
 store.replace(current.version,{...data,enabled:false},principal,iso());
 expect(await status({collection})).toBe("protected_channel_in_use");
});

it("微信试点必须保留原凭据，核对期间原连接失效不能放行", async () => {
  const wx = join(dir, "weixin-workbench", createHash("sha256").update(owner).digest("hex"));
  mkdirSync(wx, {recursive:true});
  const file = join(wx, "credentials.json");
  let revision: string | undefined = "original";
  const weixin = () => revision;
  expect(await status({weixin})).toBe("protected_channel_in_use");
  const history=join(wx,"owner-conversation.v1.sqlite");
  const store=new DatabaseSync(history);
  try {
    store.exec("CREATE TABLE owner_binding (epoch TEXT); CREATE TABLE owner_turn (state TEXT); INSERT INTO owner_binding VALUES ('original')");
    expect(await status()).toBe("protected_channel_in_use");
    store.exec("DELETE FROM owner_binding; INSERT INTO owner_turn VALUES ('unknown')");
    expect(await status()).toBe("protected_channel_in_use");
    store.exec("UPDATE owner_turn SET state='void'");
    expect(await status()).toBe("enabled");
    writeFileSync(join(wx,"sync.json"),"{}");
    expect(await status()).toBe("protected_channel_in_use");
  } finally {store.close();}
  writeFileSync(file, "{}");
  expect(await status({weixin})).toBe("desktop_authorization_required");
  oauth.exec("UPDATE oauth_tokens SET scope='merchant:read merchant:excel-publish merchant:channels-read'");
  expect(await status({weixin, desktopReadVerified:()=>false})).toBe("desktop_read_required");
  expect(await status({weixin, ready:async()=>{revision=undefined;return true;}})).toBe("protected_channel_in_use");
  expect(await status({weixin})).toBe("protected_channel_in_use");
});

it.each([
  "lost",
  "disabled_without_audit",
  "older",
  "missing_changes",
  "wrong_owner",
  "wrong_version",
])("收款配置与最近一次操作不一致时保留原入口并停止报告开关 %s", async (mode) => {
  const store = new AlipayCollectionStore(db, owner);
  const state = () => store.verifiedSwitch(principal, validCollectionDetails);
  expect(state()).toBe("disabled");
  const initial = store.replace(
    null,
    { recipient: "fixture", account: "test@example.invalid", enabled: true },
    principal,
    iso(),
  );
  expect(state()).toBe("enabled");
  const off = store.replace(initial.version, { ...initial, enabled: false }, principal, iso());
  expect(state()).toBe("disabled");
  const active = store.replace(off.version, { ...initial, enabled: true }, principal, iso());
  expect(state()).toBe("enabled");
  expect(store.verifiedSwitch("another", validCollectionDetails)).toBe("unavailable");
  if (mode === "lost") db.exec("DELETE FROM alipay_collection_config");
  if (mode === "disabled_without_audit") db.exec("UPDATE alipay_collection_config SET enabled=0");
  if (mode === "older")
    db.prepare("UPDATE alipay_collection_config SET version=?").run(initial.version);
  if (mode === "missing_changes") db.exec("DELETE FROM alipay_collection_audit_changes");
  if (mode === "wrong_owner") db.exec("UPDATE alipay_collection_audit SET actor_id='other'");
  if (mode === "wrong_version") db.exec("UPDATE alipay_collection_config SET version='unverified'");
  expect(state()).toBe("unavailable");
  expect(await status()).toBe("protected_channel_in_use");
  for (const version of [initial.version, active.version]) {
    expect(pilotCollectionRevision(db, owner, principal, version)).toBeUndefined();
    expect(await status({ collection: () => version })).toBe("protected_channel_in_use");
  }
});
it("收款开关不泄露配置，损坏不能报启用，其他店铺不受影响", () => {
  const first = new AlipayCollectionStore(db, owner);
  const other = new AlipayCollectionStore(db, "other");
  first.replace(
    null,
    { recipient: "private", account: "invalid", enabled: true },
    principal,
    iso(),
  );
  expect(first.verifiedSwitch(principal, validCollectionDetails)).toBe("unavailable");
  expect(other.verifiedSwitch(principal, validCollectionDetails)).toBe("disabled");
});

function enrollPilotCredential(id:string,domain=origin,actor=principal){
 const keys=generateKeyPairSync("ec",{namedCurve:"P-256"});
 const store=new WorkbenchConfirmationStore({db,now:iso});
 store.persistVerifiedCredential({registrationVerified:true,credentialId:id,merchantId:owner,actorId:actor,
   publicKeyPem:keys.publicKey.export({format:"pem",type:"spki"}).toString(),rpId:new URL(domain).hostname,origin:domain});
 return store;
}
it("初次开店无需设备。老店审批凭据全部撤销、来源不符或损坏时不切换",async()=>{
 expect(await status()).toBe("enabled");
 const store=enrollPilotCredential("first");
 enrollPilotCredential("second");
 expect(await status()).toBe("enabled");
 store.revokeCredential("first",owner,principal);
 expect(await status()).toBe("enabled");
 store.revokeCredential("second",owner,principal);
 enrollPilotCredential("foreign",origin,"another");
 expect(await status()).toBe("approval_recovery_required");
 enrollPilotCredential("wrong","https://another.app.workbuddy.host");
 expect(await status()).toBe("approval_recovery_required");
 store.revokeCredential("wrong",owner,principal);
 enrollPilotCredential("valid");
 expect(await status()).toBe("enabled");
 db.exec("UPDATE workbench_webauthn_credentials SET public_key_pem='bad' WHERE credential_id='valid'");
 expect(await status()).toBe("approval_recovery_required");
});
it("已使用的登记历史不因凭据记录缺失而变成新店",async()=>{
 db.prepare("INSERT INTO workbench_webauthn_registrations VALUES(?,?,?,?,?,?,?,?,?)")
  .run("old",owner,principal,"c",new URL(origin).hostname,origin,iso(),iso(),iso());
 expect(await status()).toBe("approval_recovery_required");
});
it("未结束的登记和确认留在旧入口，已决定或已过期的不阻塞",async()=>{
 const end=new Date(now()+60000).toISOString();
 db.prepare("INSERT INTO workbench_webauthn_registrations VALUES(?,?,?,?,?,?,?,?,NULL)")
  .run("one",owner,principal,"c",new URL(origin).hostname,origin,end,iso());
 expect(await status()).toBe("approval_in_progress");
 db.prepare("UPDATE workbench_webauthn_registrations SET expires_at=?").run(iso());
 expect(await status()).toBe("enabled");
 const store=enrollPilotCredential("active");
 store.createRequest({merchantId:owner,actorId:principal,candidateId:"candidate",approvalGeneration:1,decision:"reject",
   operationId:"op",actionDigest:"sha256:"+"b".repeat(64),actionSnapshot:{},expectedVersion:1,expiresAt:end});
 expect(await status()).toBe("approval_in_progress");
 db.prepare("INSERT INTO workbench_approval_decisions VALUES(?,?,?,?,?,?,?,?,?)")
  .run(owner,"candidate",2,"reject",principal,"other-generation","op2","digest",iso());
 expect(await status()).toBe("approval_in_progress");
 db.prepare("INSERT INTO workbench_approval_decisions VALUES(?,?,?,?,?,?,?,?,?)")
  .run(owner,"candidate",1,"approve",principal,"another-page","op1","digest",iso());
 expect(await status()).toBe("enabled");
});
it.each(["credential","pending","grant","store","state","operation"] as const)("切换前再次核实目录检查期间变化的本地事实 %s",async what=>{
 const store=enrollPilotCredential("lost");
 const current={...options};
 current.reviewPublications=async()=>{
   if(what==="credential")store.revokeCredential("lost",owner,principal);
   if(what==="pending")current.pending=()=>1;
   if(what==="grant")oauth.exec("UPDATE oauth_tokens SET revoked_at='2026-12-13T03:00:00Z'");
   if(what==="store")current.catalogMerchant=()=>"other";
   if(what==="state")current.state="PAUSED";
   if(what==="operation")db.prepare("INSERT INTO workbench_approval_operations VALUES(?,?,?,?,?,?,?)").run("op",owner,"c",1,"unknown",iso(),iso());
   return {status:"clear",pending_batches:0,open_previews:0,uncertain_items:0,unsent_items:0};
 };
 expect(await evaluateChatPilot(current)).toBe(({credential:"approval_recovery_required",pending:"pending_approval",
    grant:"desktop_authorization_required",store:"binding_not_verified",state:"service_not_operating",operation:"pending_reconciliation"})[what]);
});

it("切换前须重新读取原店获准的完整名片，不能只凭活动绑定和版本号放行",async()=>{
  const digest="sha256:"+"2".repeat(64);
  const card={...binding,approvedCardDigest:digest};
  const observed=vi.fn(()=>true);
  for(const entry of [null, binding, {...card,approvedCardDigest:"wrong"}, {...card,cardRevision:3},
    {...card,merchantId:"other"}, {...card,bindingVersion:2}, {...card,keyThumbprint:"foreign"},
    {...card,a2aEndpoint:"https://other.invalid/a2a"}, {...card,expiresAt:iso()}]){
    expect(await status({approvedCard:async()=>entry,desktopReadVerified:observed})).toBe("public_card_unverified");
  }
  expect(await status({approvedCard:async()=>{throw Error("unavailable")},desktopReadVerified:observed}))
    .toBe("public_card_unverified");
  expect(observed).not.toHaveBeenCalled();
  expect(await status({approvedCard:async()=>card,desktopReadVerified:observed})).toBe("enabled");
  expect(observed).toHaveBeenCalledWith(card);
});

it("读取公开名片时桌面撤权必须阻止切换，未选中试点不查询名片",async()=>{
  const approvedCard=vi.fn(async()=>{
    oauth.exec("UPDATE oauth_tokens SET revoked_at='2026-12-13T03:00:00Z'");
    return {...binding,approvedCardDigest:"sha256:"+"d".repeat(64)};
  });
  expect(await status({requested:undefined,approvedCard})).toBe("off");
  expect(approvedCard).not.toHaveBeenCalled();
  expect(await status({approvedCard})).toBe("desktop_authorization_required");
});

it.each(["backup","recovery"] as const)("审批设备 %s 开始后阻止切换，重启不丢等待状态，过期后允许复核",async kind=>{
 const store=enrollPilotCredential("YXBwcm92YWw");
 const ctx={merchantId:owner,actorId:principal,origin,login:"session",binding:"bound_"+"c".repeat(64),current:()=>true};
 expect(await status()).toBe("enabled");
 const pending=await (kind==="backup" ? store.beginBackup(ctx) : store.beginRecovery(ctx));
 expect(await status()).toBe("approval_in_progress");
 const rows=db.prepare("SELECT * FROM workbench_device_operations").all();
 expect(rows).toHaveLength(1);
 expect(rows[0]?.kind).toBe(kind);
 expect(JSON.stringify(rows)).not.toContain(pending.request_id);
 expect(JSON.stringify(rows)).not.toContain(pending.options.challenge);
 const restarted=new WorkbenchConfirmationStore({db,now:iso});
 await expect(kind==="backup" ? restarted.stageBackup(ctx,pending.request_id,{} as never)
   : restarted.stageRecovery(ctx,pending.request_id,{} as never)).rejects.toThrow();
 expect(await status()).toBe("approval_in_progress");
 db.prepare("UPDATE workbench_device_operations SET expires_at=?").run(iso());
 expect(await status()).toBe("enabled");
 db.exec("UPDATE workbench_device_operations SET expires_at='bad'");
 expect(await status()).toBe("check_unavailable");
});

it("签名设备店只有原核验方已加载才可切换，发布核对期间更换配置也不能放行",async()=>{
 const scope={merchantId:owner,actorId:principal,origin};
 const authority=deviceAuthority(db,scope,"a".repeat(64))!;
 const deviceProof=()=>authority.proof();
 expect(await status()).toBe("device_authority_unverified");
 expect(await status({deviceProof:()=>null})).toBe("device_authority_unverified");
 expect(await status({deviceProof:()=>"b".repeat(64)})).toBe("device_authority_unverified");
 expect(await status({deviceProof})).toBe("enabled");
 const original=options.reviewPublications;
 expect(await status({deviceProof,reviewPublications:async(active)=>{
   db.prepare("UPDATE owner_device_authority SET public_key=?").run("f".repeat(64));
   return original(active);
 }})).toBe("device_authority_unverified");
 db.exec("DROP TABLE owner_device_authorizations");
 expect(await status({deviceProof})).toBe("device_authority_unverified");
});

it.each([
  ["idempotency/inflight-123.json", "{}", "pending_reconciliation"],
  ["negotiation-approvals.json.lock", "owner", "pending_reconciliation"],
  ["ledger/old.jsonl.lock", "writer", "pending_reconciliation"],
  ["segments/.redactions/item.json.tmp", "writing", "pending_reconciliation"],
  ["reception-conversations.json.tmp", "pending", "pending_reconciliation"],
  ["reception-reply-outbox.json", '{"version":1,"records":[{"response_id":"original","status":"unknown"}]}', "pending_reconciliation"],
  ["reception-reply-outbox.json", '{"version":1,"records":[{"status":"future"}]}', "check_unavailable"],
  ["reception-reply-outbox.json", '{"version":1,"records":[{"status":"dispatched"}]}', "check_unavailable"],
  ["reception-reply-outbox.json", '{"version":1,"records":[{"response_id":"r","status":"dispatched"},{"response_id":"r","status":"dispatched"}]}', "check_unavailable"],
  ["reception-reply-outbox.json", "{", "check_unavailable"],
] as const)("买家会话未核实不得切店 %s", async (file, content, reason) => {
  const path = join(dir, "a2a", file);
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  writeFileSync(path, content, {mode:0o600});
  const record = vi.fn(() => true);
  const remote = vi.fn(options.binding);
  expect(await status({binding:remote, desktopReadVerified:record})).toBe(reason);
  expect(remote).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
  expect(readFileSync(path, "utf8")).toBe(content);
});

it("核对公开名片期间出现未知的买家回复，保留原入口且不记录本次读取", async () => {
  mkdirSync(join(dir,"a2a"), {mode:0o700});
  const file = join(dir,"a2a","reception-reply-outbox.json");
  const outbox = new ReceptionReplyOutbox({ file, now:iso });
  const record = vi.fn(() => true);
  const result = await status({desktopReadVerified:record, approvedCard:async () => {
    outbox.record({merchantId:owner,identity:"buyer",contextId:"context",reply_seq:1,
      response_id:"original", text_digest:"digest", dispatch_class:"automatic",status:"unknown"});
    return options.approvedCard();
  }});
  expect(result).toBe("pending_reconciliation");
  expect(record).not.toHaveBeenCalled();
  expect(outbox.markStatus("original","dispatched")).toBe(true);
  expect(await status({desktopReadVerified:record})).toBe("enabled");
  expect(record).toHaveBeenCalledTimes(1);
});

it("买家回复文件不可安全读取时不能把它当作空队列", async () => {
  mkdirSync(join(dir, "a2a"), { mode:0o700 });
  const target = join(dir, "elsewhere");
  writeFileSync(target, '{"version":1,"records":[]}', {mode:0o600});
  symlinkSync(target, join(dir, "a2a", "reception-reply-outbox.json"));
  expect(await status()).toBe("check_unavailable");
  expect(await status({requested:undefined})).toBe("off");
});
