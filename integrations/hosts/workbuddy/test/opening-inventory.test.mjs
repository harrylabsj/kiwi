import assert from "node:assert/strict";
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "node:test";
import { chmodSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createControlLossCapture, deliverControlLoss } from "../kiwi-merchant-buddy/platform/control-loss-delivery.mjs";
import { canonicalize, contentDigest } from "../../../../dist/negotiation/jcs.js";
import { createOpeningHost, createPlatformInventory } from "../kiwi-merchant-instance-stdio/opening-host.mjs";
import { createInstallationAttestor, createControlLossAttestor, createPublicationResponder } from "../kiwi-merchant-buddy/platform/installation-receipt.mjs";

const hash = value => contentDigest([value]);
const accountScope = hash("organization-and-user");
const openingRef = hash("confirmed");
const origin = "https://original.app.workbuddy.host";
const appId = "independent-platform-id";
const artifactDigest = hash("program");
const merchantId = "mkt_merchant";

function fixture() {
  const now = Math.floor(Date.now()/1000);
  const keys = generateKeyPairSync("ed25519");
  const device = generateKeyPairSync("ed25519");
  const app = {accountScope,appId,openingRef,origin,canManage:true,newStore:true,persistentStorage:true,a2a:true};
  const row = {accountScope,appId,openingRef,origin,canManage:true,kind:"reserved"};
  const pages = [
    {scope:"account",accountScope,snapshot:"v1",total:2,next:"more",items:[{kind:"other",appId:"other",accountScope}]},
    {scope:"account",accountScope,snapshot:"v1",total:2,next:null,items:[row]},
  ];
  const catalog = {accountScope,account:{merchant_id:merchantId,email_verified:true},
    catalog_store_state:"pending",opening_ref:openingRef};
  const profile = {name:"原店",description:"交流与询价",organization:"测试商家",version:"1.0.0"};
  const original = {profile,accountScope,openingRef,merchantId,appId,origin,active:true,
    submissionDigest:hash("prepared"),artifactDigest,confirmedAt:now-20,expiresAt:now+300};
  const deployment = {...app,submissionDigest:original.submissionDigest,artifactDigest,
    deploymentId:"unique-receipt",current:true,installState:"installed",generation:3,serviceEpoch:5,verifiedAt:now-2};
  const card = {url:origin,name:profile.name,description:profile.description,version:profile.version,
    provider:{organization:profile.organization},supportedInterfaces:[{url:origin+"/a2a"}],
    securitySchemes:{"kiwi-signature":{type:"kiwi-http-message-signature",algorithm:"ed25519",
      publicKeyPem:device.publicKey.export({type:"spki",format:"pem"})}}};
  const runtime = {appId,deploymentId:deployment.deploymentId,card,runningDigest:artifactDigest};
  const calls = {pages:0,sign:0};
  const source = {
    audience:"https://catalog.example",artifactDigest, publicKey:keys.publicKey,
    currentAccount:async()=>accountScope,
    async readPage({cursor,snapshot}) {
      calls.pages++;
      if (cursor === null) {
        assert.equal(snapshot,null);
        return pages[0];
      }
      assert.equal(cursor,"more");
      assert.equal(snapshot,"v1");
      return pages[1];
    },
    lookupCatalog:async()=>catalog,originalApplication:async()=>app,
    originalReservation:async()=>original,currentDeployment:async()=>deployment,
    observeRuntime:async target=>{
      assert.deepEqual(target,{appId,origin,deploymentId:deployment.deploymentId});
      return runtime;
    },
    sign:bytes=>{calls.sign++;return sign(null,bytes,keys.privateKey);},
  };
  return {app,row,pages,catalog,original,deployment,runtime,source,calls,keys};
}
function installed() {
  const f = fixture();
  f.row.kind = "merchant";
  f.app.newStore = false;
  return f;
}

test("account search follows pages and excludes only a controlled original placeholder",async()=>{
  const f = fixture(), api = createPlatformInventory(f.source);
  const account = await api.verifiedAccountStores();
  assert.equal(f.calls.pages,2);
  assert.equal(account.storeInventory.existingStores,0);
  assert.equal((await api.verifiedApplication()).appId,appId);
  f.row.kind = "merchant";
  f.catalog.catalog_store_state = "no_catalog_record";
  assert.equal((await createOpeningHost(api).checkAccount()).code,"EXISTING_STORE");
  f.pages[1].items.push({...f.row,origin:"https://other.app.workbuddy.host",appId:"another",openingRef:hash("other")});
  for (const p of f.pages) p.total++;
  assert.equal((await createOpeningHost(api).checkAccount()).code,"CHOOSE_ORIGINAL_STORE");
});

test("missing or inconsistent pages never authorize creation or leak account records",async()=>{
  for (const mutate of [
    f=>{f.pages[0].scope="task";}, f=>{f.pages[0].next=null;},
    f=>{delete f.pages[1].next;}, f=>{f.pages[1].snapshot="v2";},
    f=>{f.pages[1].accountScope=hash("changed");}, f=>{f.pages[1].total=3;},
    f=>{f.pages[1].next="more"; for(const p of f.pages)p.total=4;},
    f=>{f.row.accountScope=hash("other");}, f=>{f.row.kind="unknown";},
    f=>{f.row.appId="other";}, f=>{f.app.canManage=false;}, f=>{f.row.canManage=false;},
    f=>{f.app.origin="https://switched.app.workbuddy.host";},
    f=>{f.catalog.accountScope=hash("different");},
    f=>{let n=0;f.source.currentAccount=async()=>++n===1?accountScope:hash("changed");},
  ]) {
    const f=fixture();
    mutate(f);
    const result=await createOpeningHost(createPlatformInventory(f.source)).checkAccount();
    assert.deepEqual(result,{status:"blocked",code:"ACCOUNT_STORES_UNVERIFIED"});
    assert.ok(f.calls.pages<=2);
  }
});

test("attestation uses the actual platform IDs, generations and public identity and replays unchanged",async()=>{
  const f=installed(), attest=createInstallationAttestor(f.source);
  const receipt=await attest();
  assert.equal(f.calls.pages,4);
  assert.equal(receipt.receipt.generation,3);
  assert.equal(receipt.receipt.service_epoch,5);
  assert.equal(receipt.receipt.deployment_id,f.deployment.deploymentId);
  assert.equal(receipt.receipt.app_id,appId);
  assert.equal(receipt.receipt.card_digest,contentDigest(f.runtime.card));
  assert.equal(receipt.receipt.issued_at,f.deployment.verifiedAt);
  assert.equal(receipt.receipt.expires_at,f.deployment.verifiedAt+240);
  assert.ok(verify(null,Buffer.from(canonicalize(receipt.receipt)),f.keys.publicKey,Buffer.from(receipt.signature,"hex")));
  assert.deepEqual(await createInstallationAttestor(f.source)(),receipt);
  assert.doesNotMatch(JSON.stringify(receipt),/accountScope|submissionDigest|device_code|enrollment_id|privateKey|publicKeyPem/);
  await assert.rejects(attest({appId}),/INSTALLATION_NOT_VERIFIED/);
});

test("incomplete ownership, changed program, unknown application or stale evidence never reach signing",async()=>{
  for (const mutate of [
    f=>{f.row.kind="reserved";}, f=>{f.row.canManage=false;}, f=>{f.deployment.canManage=false;},
    f=>{f.original.active=false;}, f=>{f.original.accountScope=hash("other");},
    f=>{f.deployment.installState="pending";}, f=>{f.deployment.current=false;},
    f=>{f.deployment.submissionDigest=hash("replaced");},f=>{f.deployment.openingRef=hash("switched");},
    f=>{f.deployment.generation=0;}, f=>{f.deployment.verifiedAt-=400;},
    f=>{f.deployment.verifiedAt+=300;}, f=>{f.original.expiresAt-=400;},
    f=>{f.runtime.runningDigest=hash("earlier");}, f=>{f.runtime.deploymentId="different";},
    f=>{f.runtime.card.name="另一家店";},f=>{f.runtime.card.description="其他说明";},
    f=>{f.runtime.card.version="2.0.0";},f=>{f.runtime.card.provider.organization="其他主体";},
    f=>{delete f.original.profile;},f=>{f.runtime.card.url="https://unrelated.app.workbuddy.host";},
    f=>{f.runtime.card.securitySchemes["kiwi-signature"].publicKeyPem="unknown";},
    f=>{f.pages[0].items[0]={...f.row,appId:"another",origin:"https://old.app.workbuddy.host"};},
  ]) {
    const f=installed();
    mutate(f);
    await assert.rejects(createInstallationAttestor(f.source)(),/INSTALLATION_NOT_VERIFIED/);
    assert.equal(f.calls.sign,0);
  }
});

test("a late signature is discarded when the owner, original application or runtime changes during signing",async()=>{
  for (const change of [f=>{f.original.active=false;},f=>{f.row.canManage=false;},
    f=>{f.deployment.serviceEpoch++;},f=>{f.runtime.card.name="changed";},
    f=>{f.deployment.deploymentId="replacement";},f=>{f.deployment.current=false;}]) {
    const f=installed();
    const first=f.source.sign;
    f.source.sign=async bytes=>{
      const signature=first(bytes);
      change(f);
      return signature;
    };
    await assert.rejects(createInstallationAttestor(f.source)(),/INSTALLATION_NOT_VERIFIED/);
    assert.equal(f.calls.sign,1);
  }
  const f=installed();
  f.source.sign=bytes=>sign(null,bytes,generateKeyPairSync("ed25519").privateKey);
  await assert.rejects(createInstallationAttestor(f.source)(),/INSTALLATION_NOT_VERIFIED/);
});

test("a fresh application lookup cannot stand in for an account-wide search",async()=>{
  const f=installed();
  let reads=0;
  f.source.readApplication=async query=>{
    reads++;
    assert.deepEqual(query,{accountScope,appId});
    assert.ok(Object.isFrozen(query));
    return {scope:"application",accountScope,openingMatches:1,item:{...f.row}};
  };
  const api=createPlatformInventory(f.source);
  const original=await api.verifiedSubmittedApplication();
  assert.equal(original.openingRef,openingRef);
  assert.equal(original.storeInventory,undefined);
  assert.equal(f.calls.pages,0);
  assert.equal((await createOpeningHost({verifiedAccountStores:api.verifiedSubmittedApplication})
    .checkAccount()).code,"ACCOUNT_STORES_UNVERIFIED");
  assert.equal((await createOpeningHost(api).checkAccount()).code,"EXISTING_STORE");
  assert.equal(f.calls.pages,2);
  assert.equal(reads,2);
  f.row.canManage=false;
  await assert.rejects(api.verifiedSubmittedApplication(),/ACCOUNT_STORES_UNVERIFIED/);
  assert.equal(reads,3);
  assert.equal(f.calls.pages,2);
});

test("a scoped lookup stops on partial, stale or cross-account evidence and never retries via pages",async()=>{
  for (const mutate of [
    (f,r)=>{r.openingMatches=0;}, (f,r)=>{r.openingMatches=2;},
    (f,r)=>{delete r.openingMatches;},(f,r)=>{r.scope="task";},
    (f,r)=>{r.accountScope=hash("other");},(f,r)=>{r.item.accountScope=hash("other");},
    (f,r)=>{r.item.openingRef=hash("replaced");},(f,r)=>{r.item.canManage=false;},
    (f,r)=>{r.item.origin="https://another.app.workbuddy.host";},
    (f,r)=>{r.item.kind="reserved";},(f,r)=>{r.item.appId="another";},
    f=>{f.app.canManage=false;},f=>{f.app.openingRef=undefined;},
    f=>{let n=0;f.source.currentAccount=async()=>++n===1?accountScope:hash("switched");},
  ]) {
    const f=installed();
    const row={scope:"application",accountScope,openingMatches:1,item:{...f.row}};
    mutate(f,row);
    f.source.readApplication=async()=>row;
    await assert.rejects(createPlatformInventory(f.source).verifiedSubmittedApplication(),/ACCOUNT_STORES_UNVERIFIED/);
    assert.equal(f.calls.pages,0);
  }
});

test("a submitted but still reserved application needs the same pending Catalog request",async()=>{
  const f=fixture();
  f.source.readApplication=async()=>({scope:"application",accountScope,openingMatches:1,item:{...f.row}});
  const api=createPlatformInventory(f.source);
  assert.equal((await api.verifiedSubmittedApplication()).newStore,true);
  f.catalog.opening_ref=hash("different");
  await assert.rejects(api.verifiedSubmittedApplication(),/ACCOUNT_STORES_UNVERIFIED/);
  f.catalog.opening_ref=openingRef;
  f.catalog.catalog_store_state="history";
  await assert.rejects(api.verifiedSubmittedApplication(),/ACCOUNT_STORES_UNVERIFIED/);
  assert.equal(f.calls.pages,0);
});

async function lostControl() {
  const f = installed();
  f.installation = await createInstallationAttestor(f.source)();
  f.row.canManage = false;
  f.deployment.canManage = false;
  f.source.originalInstallation = async () => f.installation;
  f.request = {scope:"application",accountScope,openingMatches:1,item:f.row};
  f.source.readApplication = async request => {
    assert.deepEqual(request,{accountScope,appId});
    return f.request;
  };
  f.calls.sign = 0;
  return f;
}

test("a separately signed hold requires two current denials for the exact original application",async()=>{
  const f = await lostControl();
  const loss = createControlLossAttestor(f.source);
  const notice = await loss();
  assert.deepEqual(notice.installation,f.installation);
  assert.equal(notice.control_loss.receipt_digest,contentDigest(f.installation.receipt));
  assert.equal(notice.control_loss.purpose,"kiwi.workbuddy-installation-control-lost.v1");
  assert.equal(notice.control_loss.audience,f.source.audience);
  assert.equal(notice.control_loss.expires_at-notice.control_loss.issued_at,120);
  assert.ok(verify(null,Buffer.from(canonicalize(notice.control_loss)),f.keys.publicKey,Buffer.from(notice.signature,"hex")));
  assert.doesNotMatch(JSON.stringify(notice),/accountScope|submissionDigest|device_code|enrollment_id|privateKey|publicKeyPem/);
  await assert.rejects(loss({appId}),/CONTROL_LOSS_NOT_VERIFIED/);
  assert.equal(f.calls.sign,1);
});

test("an absent, stale, mixed or contradictory platform record is not a loss decision",async()=>{
  for(const mutate of [
    f=>{f.row.canManage=true;},f=>{f.deployment.canManage=true;},f=>{delete f.row.canManage;},
    f=>{delete f.deployment.canManage;},f=>{f.deployment.current=false;},f=>{f.row.kind="reserved";},
    f=>{f.deployment.deploymentId="changed";},f=>{f.deployment.serviceEpoch++;},f=>{f.deployment.generation++;},
    f=>{f.original.openingRef=hash("next");},f=>{f.original.active=false;},f=>{f.original.merchantId="different";},
    f=>{f.deployment.artifactDigest=hash("new");},f=>{f.request.scope="task";},
    f=>{f.request.openingMatches=2;},f=>{f.row.appId="another";},f=>{f.row.origin="https://other.app.workbuddy.host";},
    f=>{f.request.accountScope=hash("replaced");},f=>{f.source.currentAccount=async()=>hash("switched");},
    f=>{f.installation.receipt.generation++;},f=>{f.installation.signature="0".repeat(128);},
    f=>{f.source.readApplication=async()=>{throw Error("unavailable");};},
    f=>{f.source.originalInstallation=async()=>undefined;},
  ]){
    const f = await lostControl();
    mutate(f);
    await assert.rejects(createControlLossAttestor(f.source)(),/CONTROL_LOSS_NOT_VERIFIED/);
    assert.equal(f.calls.sign,0);
  }
});

test("a change while the host signs discards the loss notification",async()=>{
  for (const change of [
    f=>{f.row.canManage=true;},f=>{f.deployment.canManage=true;},
    f=>{f.original.accountScope=hash("new");},f=>{f.deployment.openingRef=hash("not-original");},
    f=>{f.installation.signature="a".repeat(128);},
  ]) {
    const f = await lostControl(), signBefore = f.source.sign;
    f.source.sign = data=>{const seal=signBefore(data);change(f);return seal;};
    await assert.rejects(createControlLossAttestor(f.source)(),/CONTROL_LOSS_NOT_VERIFIED/);
    assert.equal(f.calls.sign,1);
  }
});

async function queuedLoss(t) {
  const f = await lostControl();
  const directory = realpathSync(mkdtempSync(join(tmpdir(),"control-queue-")));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  let clock=Date.now();
  t.mock.method(Date,"now",()=>clock);
  const options={directory,publicKey:f.keys.publicKey,audience:f.source.audience};
  const capture=createControlLossCapture({...f.source,directory});
  const file=join(directory,"opening-control.sqlite");
  const run=send=>deliverControlLoss({...options,send});
  const later=seconds=>{clock+=seconds*1000;};
  const ack=(input,status="held")=>({delivery_digest:contentDigest(JSON.parse(input)),status});
  const inspect=callback=>{
    const db=new DatabaseSync(file);
    try{return callback(db);}finally{db.close();}
  };
  await assert.rejects(capture({appId}));
  assert.deepEqual(await capture(),{status:"queued"});
  return {f,options,capture,run,later,ack,file,inspect};
}

test("private queue persists the same observation over lost replies and deduplicates delivery",async t=>{
  const {capture,run,later,ack,file,inspect} = await queuedLoss(t);
  assert.equal(statSync(file).mode & 0o777,0o600);
  let original;
  assert.equal(run(input=>{original=input;throw Error("reply lost");}).queued,1);
  assert.equal(run(()=>{}).attempts,0);
  later(1);
  assert.deepEqual(await capture(),{status:"queued"});
  const delivered=run(input=>{
    assert.equal(input,original);
    assert.equal(run(()=>{}).attempts,0);
    return ack(input);
  });
  assert.equal(delivered.held,1);
  assert.equal(delivered.queued,0);
  assert.equal(run(()=>{}).attempts,0);
  assert.equal(inspect(db=>db.prepare("select body from deliveries").get().body),null);
  assert.doesNotMatch(JSON.stringify(delivered),/https|sha256|merchant|opening_ref|signature/);
});

test("wrong, stale, incomplete or unrelated acknowledgements never settle a queued notice",async t=>{
  const {run,later,ack}=await queuedLoss(t);
  for(const reply of [
    ()=>undefined,()=>({status:"held"}),input=>({...ack(input),delivery_digest:hash("other")}),
    input=>ack(input,"recorded"),input=>({...ack(input),other:"unrelated"}),
  ]){
    const result=run(reply);
    assert.equal(result.queued,1);
    assert.equal(result.attempts,1);
    assert.equal(result.held,0);
    later(30);
  }
  assert.equal(run(input=>ack(input,"owner_canceled")).owner_canceled,1);
});

test("expired without acceptance requires fresh evidence and cannot be extended by delivery",async t=>{
  const {f,capture,run,later,ack}=await queuedLoss(t);
  const signed=f.calls.sign;
  later(125);
  assert.equal(run(input=>ack(input,"recheck_required")).recheck_required,1);
  assert.equal(f.calls.sign,signed);
  assert.equal(run(()=>{}).attempts,0);
  f.row.canManage=true;
  await assert.rejects(capture(),/CONTROL_LOSS_NOT_VERIFIED/);
  assert.equal(run(()=>{}).recheck_required,1);
  f.row.canManage=false;
  assert.equal((await capture()).status,"queued");
  assert.equal(f.calls.sign,signed+1);
  assert.equal(run(input=>ack(input,"already_held")).already_held,1);
});

test("a changed identity, unsafe permissions and altered persisted bytes stop delivery",async t=>{
  const {options,run,file,inspect}=await queuedLoss(t);
  const send=()=>assert.fail("not sent");
  assert.throws(()=>deliverControlLoss({...options,publicKey:generateKeyPairSync("ed25519").publicKey,send}));
  assert.throws(()=>deliverControlLoss({...options,audience:"https://other.example",send}));
  chmodSync(file,0o644);
  assert.throws(()=>run(send));
  chmodSync(file,0o600);
  chmodSync(options.directory,0o755);
  assert.throws(()=>run(send));
  chmodSync(options.directory,0o700);
  inspect(db=>db.prepare("update deliveries set body=?").run("{}"));
  let calls=0;
  assert.equal(run(()=>{calls++;}).invalid,1);
  assert.equal(calls,0);
});

test("a worker cannot confirm a replacement after its own lease was reclaimed",async t=>{
  const {run,later,ack}=await queuedLoss(t);
  let reclaimed;
  const result=run(input=>{
    later(31);
    reclaimed=run(newInput=>ack(newInput,"published"));
    return ack(input);
  });
  assert.equal(reclaimed.published,1);
  assert.equal(result.held,0);
  assert.equal(result.published,1);
  assert.equal(result.queued,0);
});

test("the empty queue can be watched before capture and a missing store cannot be silently replaced",async t=>{
  const f=await lostControl();
  const directory=realpathSync(mkdtempSync(join(tmpdir(),"control-store-")));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const capture=createControlLossCapture({...f.source,directory});
  const options={directory,audience:f.source.audience,publicKey:f.keys.publicKey,send:()=>assert.fail("not sent")};
  assert.equal(deliverControlLoss(options).attempts,0);
  const file=join(directory,"opening-control.sqlite");
  renameSync(file,file+".stopped");
  await assert.rejects(capture(),{code:"ENOENT"});
  assert.throws(()=>deliverControlLoss(options),{code:"ENOENT"});
});

async function publicationFixture(){
  const f=await lostControl();
  f.row.canManage=f.deployment.canManage=true;
  const challenge={purpose:"kiwi.workbuddy-first-publication.v1",audience:f.source.audience,
    nonce:"a".repeat(64),receipt_digest:contentDigest(f.installation.receipt),
    publication_digest:hash("publication")};
  let lookups=0;
  const read=f.source.readApplication;
  f.source.readApplication=async input=>{lookups++;return read(input);};
  const issue=(sign=f.source.sign)=>createPublicationResponder({
    audience:f.source.audience,publicKey:f.keys.publicKey,sign,sourceForReceipt:async()=>f.source,
  });
  return {f,challenge,issue,lookups:()=>lookups,bytes:change=>Buffer.from(canonicalize({...challenge,...change}))};
}

test("first publication signs only the current challenge after fresh reads of the original application",async()=>{
  const {f,issue,lookups,bytes}=await publicationFixture();
  const reply=issue();
  for(const nonce of ["a".repeat(64),"b".repeat(64)]){
    const request=bytes({nonce});
    const seal=await reply(request);
    assert.ok(verify(null,request,f.keys.publicKey,seal));
    assert.equal(verify(null,bytes({nonce:"c".repeat(64)}),f.keys.publicKey,seal),false);
  }
  assert.equal(lookups(),4);
  assert.equal(f.calls.sign,2);
  f.row.canManage=false;
  await assert.rejects(reply(bytes()),/PUBLICATION_CONTROL_UNVERIFIED/);
  assert.equal(f.calls.sign,2);
});

test("malformed challenges, another receipt or missing current control do not reach the signing provider",async()=>{
  const {f,issue,bytes}=await publicationFixture();
  const reply=issue();
  for(const request of [bytes({nonce:"invalid"}),bytes({extra:true}),bytes({purpose:"kiwi.catalog-opening.v1"}),
    bytes({audience:"https://other.example"}),bytes({receipt_digest:hash("other")}),
    bytes({publication_digest:null}),Buffer.concat([bytes(),Buffer.from("\n")]),Buffer.alloc(1025)]){
    await assert.rejects(reply(request),/PUBLICATION_CONTROL_UNVERIFIED/);
  }
  assert.equal(f.calls.sign,0);
  for (const change of [
    v=>{v.deployment.canManage=false;},v=>{v.row.canManage=false;},v=>{v.deployment.current=false;},
    v=>{v.request.openingMatches=2;},v=>{v.original.active=false;},v=>{v.deployment.deploymentId="new";},
    v=>{v.source.currentAccount=async()=>hash("wrong");},v=>{v.source.readApplication=async()=>{throw Error("offline");};},
  ]){
    const item=await publicationFixture();
    change(item.f);
    await assert.rejects(item.issue()(item.bytes()),/PUBLICATION_CONTROL_UNVERIFIED/);
    assert.equal(item.f.calls.sign,0);
  }
});

test("late control changes discard an already computed first-publication proof",async()=>{
  for(const change of [
    f=>{f.row.canManage=false;},f=>{f.deployment.generation++;},
    f=>{f.source.currentAccount=async()=>hash("changed");},f=>{f.request.openingMatches=0;},
  ]){
    const {f,issue,bytes}=await publicationFixture();
    const reply=issue(data=>{const seal=f.source.sign(data);change(f);return seal;});
    await assert.rejects(reply(bytes()),/PUBLICATION_CONTROL_UNVERIFIED/);
    assert.equal(f.calls.sign,1);
  }
});

test("an expired local challenge must not be signed after the provider returns",async()=>{
  const {f,issue,bytes}=await publicationFixture();
  const controller=new AbortController();
  const current=f.source.currentDeployment;
  f.source.currentDeployment=async()=>{controller.abort();return current();};
  await assert.rejects(issue()(bytes(),controller.signal),/PUBLICATION_CONTROL_UNVERIFIED/);
  assert.equal(f.calls.sign,0);
});
