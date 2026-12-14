// Test the private host boundary without a registry call. The deployment
// verifier itself is exercised separately with the published npm package.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

const policy = new URL("../kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/cloud-session.mjs",
  import.meta.url);
const requests = [];
let answer, duringCheck;
mock.module(policy, { namedExports: { verifyCloudSession: async options => {
  requests.push(options);
  duringCheck?.(options);
  return structuredClone(options.authorized ? {...answer, executionAuthorized:true} : answer);
} } });
const { hostFixture } = await import("../../../../scripts/fixtures/opening-host.mjs");
const root = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-release-host-")));
try {
  const f = await hostFixture(root);
  const { accountScope } = f.app;
  const merchantId = "mkt_test";
  const catalog = {accountScope,account:{merchant_id:merchantId,email_verified:true},
    catalog_store_state:"no_catalog_record"};
  const inventory = {scope:"account", complete:true, accountScope, existingStores:0, catalog};
  f.app.storeInventory = inventory;
  const digest = value => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
  let view, creates = 0, reservations = 0, reviews = 0;
  f.providers.catalogOpening = {
    origin:"https://catalog.example", merchantId, accountScope, requestId:"original-private-session",
    async ownerFetch(url, init) {
      if (init.method === "POST") {
        assert.equal(++creates,1);
        const {profile,request_id} = JSON.parse(init.body);
        view = {status:"awaiting_consent",opening_id:"opn_" + "c".repeat(32), merchant_id:merchantId,
          intent_digest:digest(profile), batch:null, profile, actions:["runtime:bind","card:publish","heartbeat"],
          request_ref:digest(["kiwi.opening-request.v1", merchantId, request_id])};
        catalog.catalog_store_state = "pending";
      }
      return Response.json(view);
    },
    async presentReview() {
      reviews++;
      view.status = "awaiting_deployment";
      view.consent_expires_at = Math.floor(Date.now()/1000) + 300;
      catalog.opening_ref = digest(["kiwi.opening-resume.v1",merchantId,view.opening_id,view.intent_digest]);
    },
  };
  f.providers.reserveOriginalApplication = async ({openingRef}) => {
    assert.equal(catalog.opening_ref,openingRef);
    f.app.openingRef = openingRef;
    reservations++;
    return true;
  };
  f.providers.verifiedAccountStores = async () => ({accountScope,storeInventory:inventory});
  f.providers.presentOwnerAuthorization = async () => false;
  f.providers.authorizePublication = async () => false;
  const sessionDirectory = join(root, "session");
  const parent = join(sessionDirectory, "node_modules", "@harrylabsj");
  mkdirSync(parent, {recursive:true,mode:0o700});
  const dir = join(parent,"kiwi-merchant-cloud");
  renameSync(f.source,dir);
  const file = join(dir,"build-manifest.json");
  const manifest = JSON.parse(readFileSync(file));
  const sourceCommit = "1".repeat(40);
  const {version,artifactSha256} = f.release;
  const integrity = "sha512-" + Buffer.alloc(64,42).toString("base64");
  const settings = {sessionDirectory, sourceCommit, version, integrity, artifactSha256,
    pythonBinary:"/test/python3"};
  f.providers.cloudSession = {...settings};
  const files = manifest.files.length;
  const bytes = manifest.files.reduce((sum,row)=>sum+row.size,0);
  const valid = { name:"@harrylabsj/kiwi-merchant-cloud", version, integrity, sourceCommit,
    npmVersion:"12.2.2", executionAuthorized:false,
    tree:{ version, files, bytes, sourceCommit, aggregate:artifactSha256, installed:{files} } };
  const approved = {...manifest,source_commit:sourceCommit,file_count:files,total_bytes:bytes};
  writeFileSync(file,JSON.stringify(approved));
  const request = {storeName:"测试店铺"};
  const blocked = async host => {
    assert.deepEqual(await host.preflightStore(request), {status:"blocked",code:"RELEASE_NOT_VERIFIED"});
    assert.equal(f.custody.length,0);
    assert.equal(f.publications.length,0);
    assert.equal(existsSync(join(f.privateDir,"opening")),false);
  };
  answer = valid;
  // Multiple providers must not fall through to the legacy callback.
  await blocked(f.open());
  delete f.providers.verifiedRelease;
  for (const patch of [{version:"latest"}, {integrity:""}, {pythonBinary:"python3"},
    {sourceCommit:"main"}, {artifactSha256:undefined}, {sessionDirectory:"relative"}]) {
    f.providers.cloudSession = {...settings,...patch};
    await blocked(f.open());
  }
  f.providers.cloudSession = {...settings};
  const host = f.open();
  f.providers.cloudSession.sourceCommit = "2".repeat(40);
  assert.equal((await host.preflightStore({...request,cloudSession:settings})).code,"INVALID_OPENING_REQUEST");
  inventory.existingStores = 1;
  assert.equal((await host.preflightStore(request)).code,"EXISTING_STORE");
  inventory.existingStores = 0;
  assert.equal(requests.length,0);
  for (const change of [{name:"other"}, {version:"1.2.3"}, {sourceCommit:"2".repeat(40)},
    {executionAuthorized:true}, {recovered:true}, {resumed:true}, {npmVersion:"1.0.0"},
    {integrity:"other"}, ...[{sourceCommit:"3".repeat(40)}, {aggregate:"other"},
      {files:0}, {installed:{files:0}}, {bytes:bytes+1}].map(patch => ({tree:{...valid.tree,...patch}}))]) {
    answer = {...valid,...change};
    await blocked(host);
  }
  answer = valid;
  for (const patch of [{local_test_only:true},{source_commit:"4".repeat(40)},
    {file_count:files-1},{total_bytes:bytes+1}]) {
    writeFileSync(file,JSON.stringify({...approved,...patch}));
    await blocked(host);
  }
  writeFileSync(file,JSON.stringify(approved));
  const other = join(root,"moved");
  renameSync(dir,other);
  symlinkSync(other,dir,"dir");
  const prior = requests.length;
  await blocked(host);
  assert.equal(requests.length,prior);
  rmSync(dir);
  renameSync(other,dir);
  const ready = await host.preflightStore(request);
  assert.deepEqual(ready,{status:"ready_for_review",uploaded:false});
  assert.deepEqual(requests.at(-1),{sessionDirectory,pythonBinary:settings.pythonBinary,npmBinary:undefined,
    nodeBinary:process.execPath,pin:{version,integrity},authorized:false});
  duringCheck = () => { inventory.existingStores = 1; };
  assert.equal((await host.openCatalogStore(request)).code,"EXISTING_STORE");
  inventory.existingStores = 0;
  assert.equal(creates,0);
  const main = join(dir,"app","cloud","main.js");
  const original = readFileSync(main);
  duringCheck = ({authorized}) => { if (authorized) writeFileSync(main, "changed"); };
  assert.equal((await host.openCatalogStore(request)).code,"RELEASE_NOT_VERIFIED");
  assert.equal(f.custody.length,0);
  writeFileSync(main,original);
  let verified = 0;
  duringCheck = ({authorized}) => { if (authorized && ++verified === 2) view.status = "canceled"; };
  assert.equal((await host.openCatalogStore(request)).code,"CHECK_ORIGINAL_OPENING");
  assert.equal(f.custody.length,0);
  assert.equal(existsSync(join(f.privateDir,"opening")),false);
  // Restore the fixture snapshot to exercise the separate, successful check.
  view.status = "awaiting_deployment";
  duringCheck = undefined;
  const result = await host.openCatalogStore(request);
  assert.equal(creates,1);
  assert.equal(reviews,1);
  assert.equal(reservations,3);
  assert.equal(requests.at(-1).authorized,true);
  assert.equal(result.code,"PUBLICATION_NOT_AUTHORIZED");
  assert.equal(f.custody.length,1);
  assert.equal(f.publications.length,0);
  assert.equal(JSON.parse(readFileSync(join(f.privateDir,"opening","prepared.json"))).placeholder,
    f.release.placeholderSha256);
} finally {
  rmSync(root,{recursive:true,force:true});
}
