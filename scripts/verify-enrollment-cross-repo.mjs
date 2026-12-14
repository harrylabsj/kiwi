/**
 * Copyright 2026 harrylabsj
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 跨仓接入验证：先 npm run build，再运行本脚本。
 * 使用临时账号/密钥/数据库，ASGI 桥接代替网络；生产签名、验证、挑战应答和发布代码均真实执行。
 * 环境：相邻 kiwi-catalog/.venv，或指定 KIWI_CATALOG_REPO / KIWI_CATALOG_PYTHON。
 * 不部署、不访问公网，失败保留临时目录便于诊断。
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { readFileSync,mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey,generateKeyPairSync, sign } from "node:crypto";
import { canonicalize, contentDigest } from "../dist/negotiation/jcs.js";
import { CatalogClient, runtimePublicKey } from "../dist/cloud/catalog-client.js";
import { generateA2aSigningIdentity, toJwsSigningIdentity } from "../dist/a2a/signing-key.js";
import { buildAgentCard } from "../dist/a2a/server/card.js";
import { createProductPublisher } from "../dist/cloud/merchant-excel.js";
import { createFileListingPublicationService } from "../dist/cloud/file-listing-publication.js";
import { singleSheetXlsx } from "../dist/fs/office-xml.js";

import { createFileProductSource } from "../dist/cloud/product-source.js";
import { startEnrollmentHeartbeat } from "../dist/cloud/binding/enrollment-heartbeat.js";
import {
  canonicalizeCatalogListing,
  signedListingDigest,
} from "../dist/cloud/listing-publisher.js";
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const catalogRoot = path.resolve(
  process.env.KIWI_CATALOG_REPO ?? path.join(repoRoot, "../kiwi-catalog"),
);
const python = process.env.KIWI_CATALOG_PYTHON ?? path.join(catalogRoot, ".venv/bin/python");
const root = mkdtempSync(path.join(os.tmpdir(), "kiwi-enrollment-cross-"));
const managed = process.argv.includes("--opening-center");
const automatic = managed || process.argv.includes("--store-opening");
const origin = automatic ? "https://kiwi-fixture.app.workbuddy.host" : "https://runtime.example";
const catalog = "https://catalog.example";
// Test-only stand-in for a trusted deployment authority. The production
// provisioner must bind the authenticated approval to the exact application.
const openingAuthority = automatic ? generateKeyPairSync("ed25519") : undefined;
const raw = generateA2aSigningIdentity(`${origin}/#key`);
const identity = { signingIdentity: toJwsSigningIdentity(raw), keyId: raw.keyid };
const config = {
  runtimeRepo: repoRoot,
  ...(openingAuthority ? {
    openingDir: path.join(root, "opening-receipts"),
    openingPublicKey: Buffer.from(openingAuthority.publicKey.export({format:"jwk"}).x, "base64url").toString("hex"),
  } : {}),
  responder: fileURLToPath(new URL("./fixtures/enrollment-responder.mjs", import.meta.url)),
  db: `${root}/catalog.sqlite`,
  dataDir: `${root}/runtime`,
  issuer: `${root}/issuer.pem`,
  runtimeKey: `${root}/runtime.pem`,
  keyId: raw.keyid,
};
mkdirSync(config.dataDir, { mode: 0o700 });
writeFileSync(config.runtimeKey, raw.privateKeyPem, { mode: 0o600 });
writeFileSync(
  config.issuer,
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
  { mode: 0o600 },
);
const configPath = `${root}/config.json`;
writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
const calls = [];
function dispatch(method, path, body, headers = {}) {
  const r = spawnSync(
    python,
    [fileURLToPath(new URL("./fixtures/enrollment-bridge.py", import.meta.url)), configPath],
    {
      cwd: catalogRoot,
      env: { ...process.env, PYTHONPATH: catalogRoot },
      input: JSON.stringify({
        method,
        path,
        ...(body === undefined ? {} : { body }),
        headers: { "content-type": "application/json", ...headers },
      }),
      encoding: "utf8",
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  if (r.status !== 0) throw new Error(`Python bridge failed: ${r.stderr}\n${r.stdout}`);
  const result = JSON.parse(r.stdout.trim().split("\n").at(-1));
  calls.push({ method, path, status: result.status });
  if (result.status >= 400)
    console.error(JSON.stringify({ method, path, status: result.status, response: result.text }));
  return result;
}
const fetchImpl = async (url, init = {}) => {
  const response = dispatch(
    init.method ?? "GET",
    `${new URL(url).pathname}${new URL(url).search}`,
    init.body === undefined ? undefined : JSON.parse(init.body),
    Object.fromEntries(new Headers(init.headers)),
  );
  return new Response(response.text, { status: response.status, headers: response.headers });
};
const client = new CatalogClient({ baseUrl: catalog, fetchImpl });
const card = buildAgentCard({
  name: "跨语言测试商家",
  description: "临时测试公开资料",
  providerOrganization: "测试",
  version: "1.0.0",
  baseUrl: origin,
  a2aPath: "/a2a",
  securityScheme: {
    name: "kiwi-signature",
    type: "kiwi-http-message-signature",
    keyid: raw.keyid,
    publicKeyPem: raw.publicKeyPem,
    algorithm: "ed25519",
  },
});
// 邮箱先行（0.5.6 起）：发码 → 验码换一次性 ticket → 凭 ticket 建号。
let r = dispatch("POST", "/v1/accounts/register/code", {
  email: "cross-test@example.com",
});
assert.equal(r.status, 200, r.text);
const issued = JSON.parse(r.text);
r = dispatch("POST", "/v1/accounts/register/verify", {
  email: "cross-test@example.com",
  code: issued.verification_code,
});
assert.equal(r.status, 200, r.text);
const ticket = JSON.parse(r.text).verification_ticket;
r = dispatch("POST", "/v1/accounts/register", {
  merchant_name: "跨语言测试商家",
  password: "cross-test-strong-password",
  phone: "+86 138 0000 0000",
  email: "cross-test@example.com",
  verification_ticket: ticket,
});
assert.equal(r.status, 200, r.text);
const accountId = JSON.parse(r.text).account_id;
const cookie = r.headers["set-cookie"].split(";")[0];
const workbook = path.join(root, "临时商品.xlsx");
if (automatic) {
  writeFileSync(workbook,singleSheetXlsx("商品",
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名称</t></is></c>'+
    '<c r="B1" t="inlineStr"><is><t>售价</t></is></c><c r="C1" t="inlineStr"><is><t>成本</t></is></c></row>'+
    '<row r="2"><c r="A2" t="inlineStr"><is><t>跨仓螺丝刀套装</t></is></c>'+
    '<c r="B2"><v>39.90</v></c><c r="C2"><v>22.85</v></c></row></sheetData></worksheet>'));
}
const fileDigest = () => "sha256:" + createHash("sha256").update(readFileSync(workbook)).digest("hex");
function ownerRequest(method, suffix, body) {
  const reply = dispatch(method, "/v1/accounts/store-openings" + suffix, body, { cookie, origin: catalog });
  assert.equal(reply.status, 200, reply.text);
  return JSON.parse(reply.text);
}
function testConnector() {
    const connector={authorization:"Bearer isolated-recovery-test"};
    const start=dispatch("POST","/v1/connector-identity/requests",{
      return_url:"https://connector.kiwi.example/connect/callback",client_label:"isolated recovery"},connector);
    assert.equal(start.status,200);
    const request_id=JSON.parse(start.text).request.request_id;
    const decision=dispatch("POST","/v1/connector-identity/requests/"+request_id+"/decision",{decision:"approve"},{cookie});
    assert.equal(decision.status,200);
    const code=new URL(JSON.parse(decision.text).redirect_url).searchParams.get("code");
    const exchange=dispatch("POST","/v1/connector-identity/exchange",{request_id,code},connector);
    assert.equal(exchange.status,200);
    return JSON.parse(exchange.text).credential;
}
let intent, lookup;
if (managed) {
  const request = {
    request_id: "isolated-opening-0001",
    profile: { name: card.name, organization: card.provider.organization,
      version: card.version, description: card.description },
    batch: { digest: fileDigest(), rows: 1 },
  };
  intent = ownerRequest("POST", "", request);
  assert.equal(intent.status, "awaiting_consent");
  const confirmed = ownerRequest("POST", "/" + intent.opening_id + "/confirm",
    { intent_digest: intent.intent_digest });
  assert.equal(confirmed.status, "awaiting_deployment");
  assert.deepEqual(ownerRequest("POST", "", request), confirmed);
  const token = testConnector().access_token;
  lookup = () => {
    const reply = dispatch("GET", "/v1/accounts/me/service-status", undefined, { authorization: "Bearer " + token });
    assert.equal(reply.status, 200);
    return { catalog: JSON.parse(reply.text), confirmedOpening: ownerRequest("GET", "/" + intent.opening_id) };
  };
  console.log("PASS isolated Catalog session confirmed profile and workbook once before original app preparation");
}
const stagedOpening = openingAuthority
  ? await (
      await import("./fixtures/opening-host.mjs")
    ).stageIsolatedOpening(root, origin, card.name, lookup)
  : undefined;
const session = await client.createDeviceEnrollment(
  {
    runtimeOrigin: origin,
    a2aEndpoint: `${origin}/a2a`,
    generation: 1,
    serviceEpoch: 1,
    publicPreview: card,
    publicProfileRevision: 1,
    ...(stagedOpening ? { openingAppId: stagedOpening.opening.app_id } : {}),
  },
  identity,
);
console.log("PASS TS signed device creation -> Python API");
if (!openingAuthority) {
  r = dispatch("GET", `/v1/accounts/enrollments/${session.enrollmentId}`, undefined, { cookie });
  assert.equal(r.status, 200, r.text);
}
r = dispatch("GET", "/v1/accounts/me", undefined, { cookie });
assert.equal(r.status, 200, r.text);
assert.deepEqual(JSON.parse(r.text).listing_capacity.active_used, 0);
assert.deepEqual(JSON.parse(r.text).listing_capacity.active_limit, 5);
console.log("PASS verified account automatically receives configurable free Listings capacity");
if (openingAuthority) {
  const authorizedAt = Math.floor(Date.now() / 1000);
  const approval = {
    purpose: "kiwi.open-new-store.v1",
    audience: catalog,
    account_id: accountId,
    merchant_id: JSON.parse(r.text).merchant_id,
    app_id: stagedOpening.opening.app_id,
    enrollment_id: session.enrollmentId,
    runtime_origin: origin,
    key_thumbprint: runtimePublicKey(identity).keyThumbprint,
    card_digest: contentDigest(card),
    generation: 1,
    service_epoch: 1,
    actions: ["runtime:bind", "card:publish", "heartbeat"],
    issued_at: authorizedAt,
    expires_at: authorizedAt + 120,
  };
  if (managed) {
    const { inventory, deployment, release, installed } = stagedOpening.attestation;
    assert.equal(deployment.appId, approval.app_id);
    assert.equal(deployment.origin, approval.runtime_origin);
    assert.equal(deployment.accountScope, inventory.accountScope);
    const host = generateKeyPairSync("ed25519");
    const target = { ...approval };
    delete target.actions;
    const evidence = {
      ...target, purpose: "kiwi.workbuddy-deployment.v1", opening_id: intent.opening_id,
      intent_digest: intent.intent_digest, deployment_id: "isolated-deployment-0001",
      inventory_scope: inventory.scope, inventory_complete: inventory.complete,
      prior_stores: inventory.existingStores, control_verified: deployment.reused,
      installed: deployment.ready, artifact_digest: release, running_digest: installed,
    };
    const fixture = {
      evidence, release, db: config.db, issuer: config.openingPublicKey,
      host: Buffer.from(host.publicKey.export({format:"jwk"}).x, "base64url").toString("hex"),
      testSeed: Buffer.from(openingAuthority.privateKey.export({format:"jwk"}).d, "base64url").toString("hex"),
      signature: sign(null, Buffer.from(canonicalize(evidence)), host.privateKey).toString("hex"),
    };
    for (let retry = 0; retry < 2; retry++) {
      const result = spawnSync(python, [fileURLToPath(new URL("./fixtures/opening-center.py", import.meta.url))],
        { cwd: catalogRoot, env: { ...process.env, PYTHONPATH: catalogRoot },
          input: JSON.stringify(fixture), encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), "issued");
    }
    assert.equal(ownerRequest("GET", "/current").status, "issued");
    console.log("PASS Catalog issuer accepted independent test host evidence and recovered the same approval");
  } else {
    mkdirSync(config.openingDir, { mode: 0o700 });
    const receipt = (value) => {
      const signature = sign(
        null,
        Buffer.from(canonicalize(value)),
        openingAuthority.privateKey,
      ).toString("hex");
      writeFileSync(
        path.join(config.openingDir, session.enrollmentId + ".json"),
        JSON.stringify({ approval: value, signature }),
        { mode: 0o600 },
      );
    };
    receipt({ ...approval, app_id: "other-valid-workbuddy-application" });
    const wrong = await client.pollDeviceEnrollment(session.deviceCode, identity);
    assert.equal(wrong.status, "authorization_pending");
    assert.equal(wrong.grant, undefined);
    console.log("PASS correctly signed receipt for a different application was not consumed");
    receipt(approval);
  }
  assert.equal(
    calls.some((call) => call.path.includes("/accounts/enrollments/")),
    false,
  );
  console.log("PASS isolated store approval issued without a portal pairing or card action");
} else {
  r = dispatch(
    "POST",
    `/v1/accounts/enrollments/${session.enrollmentId}/authorize`,
    { user_code: session.userCode },
    { cookie, origin: catalog },
  );
  assert.equal(r.status, 200, r.text);
  console.log("PASS authenticated merchant preview/authorize");
}
const grant = await client.pollDeviceEnrollment(session.deviceCode, identity);
assert.equal(grant.status, "authorized");
console.log("PASS TS signed grant polling -> Python API");
const { keyThumbprint } = runtimePublicKey(identity);
writeFileSync(
  `${config.dataDir}/merchant-enrollments.json`,
  JSON.stringify({
    version: 1,
    sessions: [
      {
        enrollment_id: session.enrollmentId,
        runtime_origin: origin,
        key_thumbprint: keyThumbprint,
        expires_at: grant.expiresAt,
        status: "authorized",
      },
    ],
    consumed: [],
  }),
  { mode: 0o600 },
);
let binding;
try {
  binding = await client.bindEnrollment(
    {
      enrollmentId: session.enrollmentId,
      grant: grant.grant,
      catalogAgentId: grant.catalogAgentId,
      runtimeOrigin: origin,
      a2aEndpoint: `${origin}/a2a`,
      generation: 1,
      serviceEpoch: 1,
      authorizationEpoch: grant.authorizationEpoch,
      merchantId: grant.merchantId,
    },
    identity,
  );
} catch (error) {
  const debug = dispatch("GET", `/v1/agents/${grant.catalogAgentId}/runtime-binding`);
  let claims = {};
  try {
    const jws = JSON.parse(debug.text).claims_jws;
    claims = JSON.parse(Buffer.from(String(jws).split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    /* Keep diagnostics metadata-only. */
  }
  const fields = [
    "binding_id",
    "binding_version",
    "merchant_id",
    "agent_id",
    "runtime_origin",
    "a2a_endpoint",
    "card_url",
    "key_id",
    "key_thumbprint",
    "service_epoch",
    "issuer",
    "status",
  ];
  console.error(
    JSON.stringify(
      {
        bindingVerificationError: error instanceof Error ? error.message : String(error),
        actual: Object.fromEntries(fields.map((key) => [key, claims[key]])),
        expected: {
          catalogAgentId: grant.catalogAgentId,
          merchantId: grant.merchantId,
          origin,
          endpoint: `${origin}/a2a`,
          keyId: identity.keyId,
          keyThumbprint: runtimePublicKey(identity).keyThumbprint,
          issuerExpectedFromJWKS: config.expectedIssuer ?? "catalog.kiwi",
        },
      },
      null,
      2,
    ),
  );
  throw error;
}
console.log("PASS grant + TS Runtime challenge responder -> Python automatic binding");
const published = await client.publishCard(
  {
    agentId: grant.catalogAgentId,
    bindingId: binding.bindingId,
    generation: 1,
    expectedRevision: 0,
    agentCard: card,
    a2aEndpoint: `${origin}/a2a`,
    runtimeOrigin: origin,
    casRetry: false,
  },
  identity,
);
assert.ok(published.revision);
await client.activateCard(
  {
    agentId: grant.catalogAgentId,
    bindingId: binding.bindingId,
    cardRevision: published.revision,
    expectedRevision: 0,
    casRetry: false,
  },
  identity,
);
r = dispatch("GET", `/v1/agents/${grant.catalogAgentId}/agent-card.json`);
assert.equal(r.status, 200, r.text);
r = dispatch("GET", `/v1/agents/${grant.catalogAgentId}`);
assert.equal(r.status, 200, r.text);
assert.ok(r.text.includes(`/v1/agents/${grant.catalogAgentId}/agent-card.json`), r.text);
r = dispatch("GET", "/v1/agents/search?verification_level=commerce_verified");
assert.equal(r.status, 200, r.text);
assert.ok(
  r.text.includes(grant.catalogAgentId),
  "published merchant missing from verified catalog search: " + r.text,
);
const listingContext = {
  catalogAgentId: grant.catalogAgentId,
  merchantId: grant.merchantId,
  bindingId: binding.bindingId,
  keyId: identity.keyId,
};
const listing = canonicalizeCatalogListing(
  {
    listing_type: "product",
    source_product_ref: "SKU-CROSS-1",
    title: "临时验收商品",
    category: "test-products",
    attributes: { size: "1" },
    regions: ["CN"],
  },
  listingContext.catalogAgentId,
  listingContext.merchantId,
);
const listingDigest = signedListingDigest(listing);
const publishOriginal = () => client.publishSignedListing(
  {
    catalogAgentId: listingContext.catalogAgentId,
    merchantId: listingContext.merchantId,
    bindingId: listingContext.bindingId,
    idempotencyKey: `cross-listing-${listingDigest.slice(-16)}`,
    listingDigest,
    listing,
  },
  identity,
);
const listingResult = await publishOriginal();
assert.ok(listingResult.listingId);
if (openingAuthority) {
  // Modify only the account in this run's disposable Catalog database.
  // Keep the merchant, app, key and binding unchanged across API processes.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(root, "catalog.sqlite"));
  const change = db.prepare(
    "update merchant_accounts set account_id=? where merchant_id=? and account_id=?",
  );
  const other = accountId + 500;
  const original = grant.merchantId;
  assert.equal(change.run(other, original, accountId).changes, 1);
  const prior = calls.length;
  try {
    await assert.rejects(() => client.listSignedListings(listingContext, identity, { limit: 100 }));
    await assert.rejects(publishOriginal);
    await assert.rejects(() => client.withdrawSignedListing(listingContext, identity, {
      listingId: listingResult.listingId,
      idempotencyKey: `cross-withdraw-${listingResult.listingId}`,
    }));
    await assert.rejects(() => client.activateCard({
      agentId: grant.catalogAgentId,
      bindingId: binding.bindingId,
      cardRevision: published.revision,
      expectedRevision: published.revision,
      casRetry: false,
    }, identity));
    assert.deepEqual(calls.slice(prior).map((call) => call.status), [403, 403, 403, 403]);
  } finally {
    assert.equal(change.run(accountId, original, other).changes, 1);
    db.close();
  }
  const restored = await publishOriginal();
  assert.equal(restored.listingId, listingResult.listingId);
  assert.equal(restored.idempotent, true);
  console.log("PASS replacement account denied signed read, replay, withdrawal and card reactivation; original receipt recovered");
}
r = dispatch("GET", "/v1/accounts/me", undefined, { cookie });
assert.equal(JSON.parse(r.text).listing_capacity.active_used, 1);
const selfListings = await client.listSignedListings(listingContext, identity, { limit: 100 });
assert.ok(selfListings.results.some((item) => item["listing_id"] === listingResult.listingId));
await client.withdrawSignedListing(listingContext, identity, {
  listingId: listingResult.listingId,
  idempotencyKey: `cross-withdraw-${listingResult.listingId}`,
});
r = dispatch("GET", "/v1/accounts/me", undefined, { cookie });
assert.equal(JSON.parse(r.text).listing_capacity.active_used, 0);
console.log(
  "PASS signed Runtime publishes, reads and withdraws listings without an owner token; withdrawal frees capacity",
);
writeFileSync(
  `${config.dataDir}/merchant-enrollments.json`,
  JSON.stringify({
    version: 1,
    sessions: [
      {
        enrollment_id: session.enrollmentId,
        runtime_origin: origin,
        key_thumbprint: keyThumbprint,
        expires_at: grant.expiresAt,
        status: "published",
        merchant_id: grant.merchantId,
        catalog_origin: catalog,
        catalog_agent_id: grant.catalogAgentId,
        binding_id: binding.bindingId,
      },
    ],
    consumed: [],
  }),
  { mode: 0o600 },
);
const heartbeat = startEnrollmentHeartbeat({
  dataDir: config.dataDir,
  signingIdentity: identity.signingIdentity,
  fetchImpl,
});
try {
  await heartbeat.tick();
} finally {
  heartbeat.stop();
}
console.log("PASS long-running Runtime heartbeat uses the active binding signature");
if (openingAuthority) {
  // Real local desktop command and MCP transport. Identity issuance and hosted deployment
  // remain isolated fixtures, never an external merchant or WorkBuddy account.
  const { opening, send: sendOpening } = stagedOpening;
  const owner=opening.runtime_owner;
  assert.equal(opening.app_id,"isolated-workbuddy-test");
  console.log("PASS isolated deployment preparation, one private credential handoff and original installation replay");
  const productsFile=path.join(config.dataDir,"products.json");
  writeFileSync(path.join(config.dataDir,"a2a-signing-key.json"),JSON.stringify(raw),{mode:0o600});
  writeFileSync(productsFile,JSON.stringify({
    schema_version:"0.1.2",runtime_owner_id:owner,merchant_id:grant.merchantId,
    source:"merchant_upload",generated_at:new Date().toISOString(),products:[],
  }),{mode:0o600});
  const publication=createFileListingPublicationService({
    dataDir:config.dataDir,productsFile,profile:{owner_id:owner},catalogUrl:catalog,
    publicOrigin:origin,discoveryOnly:true,fetchImpl,operating:()=>true,
  });
  const publishers=createProductPublisher({
    dataDir:config.dataDir,productsFile,merchantId:owner,publication,
    refreshRules:async()=>[],operating:()=>true,
  });
  if (managed) {
    const state = ownerRequest("GET", "/" + intent.opening_id);
    assert.equal(state.status, "published");
    assert.equal(state.batch.digest, fileDigest());
    assert.equal(state.batch.rows, 1);
    console.log("PASS confirmed workbook digest and published opening recovered before separate owner OAuth");
  }
  const before=calls.filter(c=>c.path.endsWith("/listings/publish")).length;
  const {verifyExcelLoopback}=await import("./fixtures/excel-loopback.mjs");
  // Resolve the same store after the first listing. No desktop opening request,
  // private Runtime key or account cookie is passed to the public card reader.
  const verifyRecovery=async()=>{
    const {MerchantPublicationClient}=await import("../dist/merchant-gateway/catalog-publications.js");
    const {buildCatalogTools}=await import("../dist/merchant-gateway/catalog-tools.js");
    const {CloudCardSource}=await import("../dist/discovery/catalog-source/cloud-card.js");
    const {resolveOriginalStore}=await import("../dist/workbuddy-adapter/recovery.js");
    const {storeBindingReference}=await import("../dist/cloud/store-binding-reference.js");
    const credential = testConnector();
    const tools=buildCatalogTools(grant.merchantId,{
      portalBaseUrl:catalog,client:new MerchantPublicationClient({baseUrl:catalog,fetchImpl}),
      credentials:{get:id=>id===grant.merchantId?{token:credential.access_token}:undefined},
    });
    const result=await tools.call("kiwi_catalog_get_service_status",{},["catalog:read"]);
    assert.ok(!result.isError);
    const status=JSON.parse(result.content[0].text);
    assert.equal(status.card.agent_id,grant.catalogAgentId);
    const trusted=createPublicKey(readFileSync(config.issuer));
    const source=new CloudCardSource({baseUrl:catalog,trust:{resolveIssuerKey:kid=>kid==="cross-test-issuer"?trusted:undefined},fetchImpl});
    const {createServer}=await import("node:http");
    const {createChallengeResponder}=await import("../dist/cloud/binding/runtime-challenge.js");
    const server=createServer(createChallengeResponder({
      signingIdentity:identity.signingIdentity, expectedMerchantId:grant.merchantId,
      expectedAgentId:grant.catalogAgentId,currentGeneration:1,expectedOrigin:origin,expectedPath:"/a2a",
    }));
    await new Promise((resolve,reject)=>server.once("error",reject).listen(0,"127.0.0.1",resolve));
    let target;
    try {
      target=await resolveOriginalStore(status,source,Date.now,async(url,init)=>{
        assert.equal(url,origin+"/control/challenge");
        assert.deepEqual([...new Headers(init.headers).keys()].sort(),["accept","cache-control","content-type"]);
        const response=await fetch("http://127.0.0.1:"+server.address().port+"/control/challenge",init);
        return new Response(response.body,{status:response.status,headers:response.headers});
      });
    } finally {
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
    const live=await client.fetchPublicBinding(grant.catalogAgentId);
    assert.equal(target.binding.instanceOrigin,origin);
    assert.equal(target.id,storeBindingReference({...live,agentId:grant.catalogAgentId}));
    console.log("PASS signed recovery lookup matches account, public card, original binding and fresh endpoint proof");
    return target;
  };
  const verifiedPublicCard = () => {
    const cardResponse=dispatch("GET",`/v1/agents/${grant.catalogAgentId}/agent-card.json`);
    return cardResponse.status === 200 && JSON.parse(cardResponse.text).url === origin;
  };
  await verifyExcelLoopback({root,workbook,owner,opening,sendOpening,verifiedPublicCard,verifyRecovery,...publishers,visibility:publication.visibility,reviewPublications:publication.reviewPublications,
    source:createFileProductSource({file:productsFile,merchantId:owner}),
    cli:process.env.KIWI_TEST_ADAPTER_CLI,
  });
  assert.equal(calls.filter(c=>c.path.endsWith("/listings/publish")).length,before+3);
  const saved=createFileProductSource({file:productsFile,merchantId:owner}).list();
  assert.equal(saved.length,1);
  assert.equal(saved[0].price,36.50);
  assert.equal(saved[0].stock,8);
  const signed=await client.listSignedListings(listingContext,identity,{limit:100});
  const live=signed.results.find(row=>row.source_product_ref===saved[0].sku);
  assert.equal(live?.publication_state,"ACTIVE");
  assert.equal(live.title,"跨仓五金套装");
  assert.equal(live.category,"五金工具");
  assert.equal(signed.results.filter(row=>row.source_product_ref===saved[0].sku).length,1);
  assert.ok(!JSON.stringify(live).includes("22.85"));
  assert.equal(live.price,undefined);
  assert.equal(live.stock,undefined);
  const search=dispatch("GET","/v1/listings/search?q="+encodeURIComponent(live.title)+"&listing_type=product&limit=50");
  assert.equal(search.status,200);
  const matches=JSON.parse(search.text).results;
  assert.ok(matches.some(hit=>hit.listing?.listing_id===live.listing_id &&
    hit.listing?.merchant_id===grant.merchantId && hit.listing?.source_product_ref===saved[0].sku));
  console.log("PASS Excel file -> store -> signed listing -> verified buyer search, no duplicate");
}
await assert.rejects(() =>
  client.publishCard(
    {
      agentId: grant.catalogAgentId,
      bindingId: binding.bindingId,
      generation: 1,
      expectedRevision: published.revision,
      agentCard: { ...card, description: "未经批准的内容" },
      a2aEndpoint: `${origin}/a2a`,
      runtimeOrigin: origin,
      casRetry: false,
    },
    identity,
  ),
);
console.log("PASS merchant-approved card cannot be replaced by a differently signed card");
r = dispatch(
  "POST",
  `/v1/agents/${grant.catalogAgentId}/runtime-bindings`,
  {
    enrollment_id: session.enrollmentId,
    grant: grant.grant,
    binding: {
      runtime_origin: origin,
      a2a_endpoint: `${origin}/a2a`,
      key_jwk: runtimePublicKey(identity).keyJwk,
      key_id: identity.keyId,
      generation: 1,
      service_epoch: 1,
    },
  },
  { "x-kiwi-binding-jws": "fake.signature.value" },
);
assert.ok(r.status >= 400, "forged signature accepted");
r = dispatch(
  "POST",
  `/v1/accounts/agents/${grant.catalogAgentId}/card/pause`,
  { expected_revision: published.revision },
  { cookie, origin: catalog },
);
assert.equal(r.status, 200, r.text);
await assert.rejects(() =>
  client.activateCard(
    {
      agentId: grant.catalogAgentId,
      bindingId: binding.bindingId,
      cardRevision: published.revision,
      expectedRevision: published.revision,
      casRetry: false,
    },
    identity,
  ),
);
console.log("PASS paused card cannot be reactivated by automatic Runtime publication");
assert.ok(calls.some((call) => call.path === "/v1/issuer-keys" && call.status === 200));
assert.ok(calls.some((call) => call.path.endsWith("/heartbeat") && call.status === 200));
console.log(
  JSON.stringify({
    result: "PASS",
    steps: [
      "signed device request",
      openingAuthority ? "signed automatic store approval" : "authenticated authorization",
      "signed grant poll",
      "real TS challenge response",
      "automatic binding",
      "Catalog issuer signature verification",
      "signed card publication",
      "activation",
      "public card and discovery",
      "signed heartbeat",
      ...(openingAuthority ? ["published store remains bound to original account across catalog restarts","verified local preparation and application matching","private desktop handoff and owner OAuth PKCE","Excel publication and same-store buyer search","signed original store recovery"] : []),
      "tamper and paused publication rejection",
      "automatic free capacity and signed Listings publish/self-list/withdraw",
    ],
    requests: calls.length,
    temporaryRoot: root,
  }),
);
