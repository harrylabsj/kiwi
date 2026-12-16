// One disposable store, real local Runtime, owner OAuth, desktop and Catalog.
// Only platform allocation, release provenance, account consent and issuance
// are simulated. No pre-seeding of Runtime identity, bindings, products or grants.
import assert from "node:assert/strict";
import { verifyConversationEntry } from "./fixtures/conversation-entry.mjs";
import { browserEntry } from "./fixtures/owner-browser.mjs";
import { spawn, fork, execFile, spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { promisify } from "node:util";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay, setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { A2AClient } from "../dist/a2a/client/client.js";
import { OpenInquirySessionSigner } from "../dist/a2a/open-inquiry-session.js";
import { createOpenInquiryTransport } from "../dist/a2a/client/open-inquiry-transport.js";
import { finalizeEnvelope } from "../dist/negotiation/domain/envelope.js";
import { readBuyerFollowup } from "../dist/buyer-core/a2a-buyer-followups.js";
import { envelopeToMessage } from "../dist/buyer-core/a2a-knp.js";
import {
  newMessageId,
  newExchangeId,
  newNegotiationId,
} from "../dist/negotiation/domain/identifiers.js";
import { tmpdir } from "node:os";
import { developmentProgram, installCloud, packDevelopmentProgram, startCloud } from "./fixtures/installed-cloud.mjs";
import { verifyWorkbookForm } from "./fixtures/workbook-form.mjs";
import { createInstallationAttestor, createControlLossAttestor } from "../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/installation-receipt.mjs";
import { openingPlatform } from "./fixtures/opening-platform.mjs";
import { createPlatformInventory } from "../integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/opening-host.mjs";
import { fixtureScope, hostFixture, openingFactory } from "./fixtures/opening-host.mjs";
import { aggregate, sha256 } from "./lib/npm-shipping.mjs";
import { namedWorkbook } from "./fixtures/worksheet-selection.mjs";
import { singleSheetXlsx } from "../dist/fs/office-xml.js";
import { canonicalize, contentDigest } from "../dist/negotiation/jcs.js";
import { publicKeyThumbprint, jwkThumbprint } from "../dist/trust/binding/thumbprint.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const catalogRepo = resolve(process.env.KIWI_CATALOG_REPO ?? join(repo, "../kiwi-catalog"));
const python = process.env.KIWI_CATALOG_PYTHON ?? join(catalogRepo, ".venv/bin/python");
const root = mkdtempSync(join(repo, ".journey-"));
const origin = "https://kiwi-fixture.app.workbuddy.host",
  catalog = "https://catalog.example";
const managed = process.argv.includes("--catalog-center");
const receiptAfterDevice = process.argv.includes("--device-first");
// Control only the test transport's delivery order. A fast installed Runtime
// can start enrolling while the host is still checking its public card.
const firstReceipt = managed && !receiptAfterDevice ? Promise.withResolvers() : undefined;
const virtualDevices = process.argv.includes("--virtual-devices");
const testVerifier = virtualDevices ? generateKeyPairSync("ed25519") : undefined;
const testDevicePublicKey = testVerifier
  ? Buffer.from(testVerifier.publicKey.export({format:"jwk"}).x,"base64url").toString("hex") : undefined;
if (virtualDevices) assert.ok(managed && process.argv.includes("--packed-program") &&
  process.argv.includes("--installed-runtime") && process.argv.includes("--inline-receipt"));
const browserReview = process.argv.includes("--browser-review");
const browserOwner = process.argv.includes("--browser-owner");
let browserOwnerDecision;
const withdrawAfterDenial = process.argv.includes("--withdraw-after-denial");
const continueAfterDenial = process.argv.includes("--continue-after-denial");
if (withdrawAfterDenial || continueAfterDenial)
  assert.ok(browserOwner && process.argv.includes("--deny-owner") && !receiptAfterDevice &&
    !process.argv.includes("--cancel-before-publish") && !(withdrawAfterDenial && continueAfterDenial));
if (browserOwner) assert.ok(browserReview && managed && process.argv.includes("--inline-receipt") &&
  !process.argv.includes("--owner-recheck") && !process.argv.includes("--retry-store-only"));
const restartSigner = process.argv.includes("--restart-signer");
const loseSignature = restartSigner || process.argv.includes("--lost-signature");
if (loseSignature) assert.ok(managed);
const resumePreparation = process.argv.includes("--lost-preparation");
if (resumePreparation) assert.ok(managed);
const resumeReview = process.argv.includes("--lost-catalog-review");
const lostCustody = process.argv.includes("--lost-custody");
const directoryConflict = process.argv.includes("--directory-conflict");
if (directoryConflict) assert.ok(lostCustody);
const interruptPublication = process.argv.includes("--interrupt-publication-review");
if (interruptPublication) assert.ok(lostCustody && process.argv.includes("--named-worksheet"));
if (lostCustody) assert.ok(managed && !resumePreparation && !resumeReview);
const lostReservation = process.argv.includes("--lost-reservation");
if (lostReservation) assert.ok(managed && !resumePreparation && !resumeReview);
if (browserReview || resumeReview) assert.ok(managed);
let confirmed, reviewCount = 0;
const installedRuntime = process.argv.includes("--installed-runtime");
const packedProgram = process.argv.includes("--packed-program");
if (packedProgram) assert.ok(managed && installedRuntime && process.argv.includes("--preflight"));
let installedReport, archiveReport;
const state = join(root, "state"),
  desktop = join(root, "desktop"),
  artifact = installedRuntime
    ? mkdtempSync(join(tmpdir(), "kiwi-installed-runtime-"))
    : join(root, "runtime");
const shop = "本机开店测试",
  title = "青山工具箱";
const cli = process.env.KIWI_TEST_ADAPTER_CLI ?? join(repo, "dist/workbuddy-adapter/cli.js");
const socket = createServer();
await new Promise((ok) => socket.listen(0, "127.0.0.1", ok));
const port = socket.address().port;
await new Promise((ok) => socket.close(ok));
const base = "http://127.0.0.1:" + port;
const systemFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const target = new URL(String(url));
  if (target.hostname !== "127.0.0.1" || target.protocol !== "http:")
    throw Error("External network disabled");
  return systemFetch(target, init);
};
const authority = generateKeyPairSync("ed25519");
const config = {
  issuer: join(root, "issuer.pem"),
  db: join(root, "catalog.sqlite"),
  openingDir: join(root, "approvals"),
  openingPublicKey: Buffer.from(
    authority.publicKey.export({ format: "jwk" }).x,
    "base64url",
  ).toString("hex"),
  loopbackRuntimePort: port,
};
const configFile = join(root, "bridge.json");
const save = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const events = [];
const rowRetry = process.argv.includes("--retry-excel");
const attempts = [];
let ownerCookie, ownerPassword, instance, adapter, ownerAccount, opening, device, observedCard;
let selfReads = 0;
const pending = new Set();
function bridge(...args) {
  return tracked(sendToCatalog(...args));
}
async function sendToCatalog(method, path, body, headers = {}, signedMessage) {
  const child = spawn(python, [join(repo, "scripts/fixtures/enrollment-bridge.py"), configFile], {
    cwd: catalogRepo,
    env: {
      PATH: process.env.PATH,
      PYTHONPATH: catalogRepo,
      ...publicationEnv,
      PYTHONDONTWRITEBYTECODE: "1",
      HOME: root,
    },
    timeout: 20000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.on("data", (b) => (stderr += b));
  const closed = once(child, "close");
  child.stdin.end(
    JSON.stringify({
      method,
      path,
      body,
      signedMessage,
      headers: { "content-type": "application/json", ...headers },
    }),
  );
  if ((await closed)[0] !== 0) {
    const failure = stderr.includes("database is locked") ? "sqlite_busy" :
      (stderr.match(/\b\w+(?:Error|Exception)\b/g)?.at(-1) ?? "transport");
    console.error("Local bridge failure", failure, method, existsSync(configFile) ? "active" : "after_cleanup");
    process.exitCode = 1;
    throw Error("Bridge failed: " + failure);
  }
  const result = JSON.parse(stdout.trim().split("\n").at(-1));
  events.push({ method, route: path.split("?")[0], status: result.status });
  return result;
}
const lookupResults=[];
function directoryOnly(status) {
  if (!process.argv.includes("--find-store")) return;
  const directory = join(root,"without-local-grants");
  const result = spawnSync(process.execPath, ["--import",join(repo,"scripts/fixtures/find-store-transport.mjs"),
    cli,"find-store"], {
    cwd:root, env:{HOME:root,PATH:process.env.PATH,KIWI_WORKBUDDY_ADAPTER_DIR:directory},
    input:JSON.stringify(status),encoding:"utf8",timeout:15000,
  });
  assert.equal(result.status,0,"directory-only lookup failed");
  assert.equal(existsSync(directory),false);
  assert.doesNotMatch(result.stdout,/https?:|mkt_|cagt_|bound_|token|secret|cookie|sha256:|authorization_url/);
  const observed = JSON.parse(result.stdout);
  assert.equal(observed.scope,"catalog");
  assert.equal(observed.status,"checked");
  assert.equal(observed.catalog_store_state,status.catalog_store_state);
  assert.equal(observed.can_create_store,false);
  assert.equal(observed.temporary_access_revoked,true);
  lookupResults.push(observed);
  console.log("PASS directory-only check without a local store grant", observed.catalog_store_state);
}
async function account() {
  const post = async (path, body) => {
    const response = await bridge("POST", "/v1/accounts/register" + path, body);
    assert.equal(response.status, 200);
    return response;
  };
  const email = "isolated-owner@example.com";
  const code = JSON.parse((await post("/code", { email })).text).verification_code;
  const ticket = JSON.parse((await post("/verify", { email, code })).text).verification_ticket;
  const created = await post("", {
    email,
    verification_ticket: ticket,
    merchant_name: shop,
    password: "isolated-merchant-password",
    phone: "+86 138 0000 0000",
  });
  const cookie = created.headers["set-cookie"].split(";")[0];
  const profile = await bridge("GET", "/v1/accounts/me", undefined, { cookie });
  assert.equal(profile.status, 200);
  // Exercise the real account status handler through the temporary connector
  // authorization flow. Credentials stay inside this disposable Catalog fixture.
  let sessionToken;
  const lookup = async () => {
    const { MerchantPublicationClient } = await import("../dist/merchant-gateway/catalog-publications.js");
    if (sessionToken) return new MerchantPublicationClient({baseUrl:catalog, fetchImpl:transport})
      .fetchServiceStatus(sessionToken);
    const root = "/v1/connector-identity/";
    const headers = {authorization:"Bearer isolated-recovery-test"};
    const auth = await bridge("POST",root+"requests",
      {return_url:"https://connector.kiwi.example/connect/callback",client_label:"local store rehearsal"},headers);
    assert.ok(auth.status===200 || auth.status===201);
    const request_id=JSON.parse(auth.text).request.request_id;
    const accepted=await bridge("POST",root+"requests/"+request_id+"/decision",{decision:"approve"},{cookie});
    assert.equal(accepted.status,200);
    const code=new URL(JSON.parse(accepted.text).redirect_url).searchParams.get("code");
    const issued=await bridge("POST",root+"exchange",{request_id,code},headers);
    assert.equal(issued.status,200);
    const token=JSON.parse(issued.text).credential.access_token;
    assert.ok(token);
    if (managed) {
      sessionToken = token;
      return new MerchantPublicationClient({baseUrl:catalog, fetchImpl:transport}).fetchServiceStatus(token);
    }
    try {
      const client=new MerchantPublicationClient({baseUrl:catalog,fetchImpl:transport});
      return await client.fetchServiceStatus(token);
    } finally {
      const revoked=await bridge("POST",root+"revoke",{}, {authorization:"Bearer "+token});
      assert.equal(revoked.status,200);
    }
  };
  if (process.argv.includes("--recovery-proof")) {
    const initial=await lookup();
    assert.equal(initial.catalog_store_state,"no_catalog_record");
    assert.equal(initial.card.binding_ref,undefined);
    directoryOnly(initial);
    console.log("PASS authenticated Catalog read found no prior record before the simulated opening");
  }
  return {
    lookup,
    async installation(openingId) {
      const { CatalogClient } = await import("../dist/cloud/catalog-client.js");
      const client = new CatalogClient({
        baseUrl: catalog,
        fetchImpl: async (url, init) => {
          const path = new URL(url).pathname;
          assert.equal(path, "/v1/accounts/store-openings/" + openingId);
          assert.equal(new Headers(init.headers).get("cookie"), cookie);
          const result = await bridge("GET", path, undefined, { cookie, origin: catalog });
          return new Response(result.text, { status:result.status, headers:{ "content-type":"application/json" } });
        },
      });
      return client.readStoreOpeningInstallation(cookie, openingId);
    },
    async protectedRequest(method, path, body) {
      assert.match(path, /^\/v1\/accounts\/store-openings(?:\/(?:current|opn_[A-Za-z0-9_-]{32})(?:\/(?:confirm|cancel))?)?$/);
      const result = await bridge(method, path, body, { cookie, origin: catalog });
      assert.equal(result.status, 200);
      return JSON.parse(result.text);
    },
    async closeSession() {
      const response = await bridge("POST","/v1/connector-identity/revoke",{}, {authorization:"Bearer "+sessionToken});
      assert.equal(response.status, 200);
    },
    async approveLegacy(id, code) {
      const response = await bridge("POST", "/v1/accounts/enrollments/" + id + "/authorize",
        { user_code: code }, { cookie, origin: catalog });
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.text).status, "authorized");
    },
    accountId: JSON.parse(created.text).account_id,
    merchantId: JSON.parse(profile.text).merchant_id,
  };
}
async function interruptPreparation(providers, request, digest, receipt) {
  const { ownerFetch, origin, accountScope, merchantId, requestId } = providers.catalogOpening;
  const { workspace, desktopDir, privateDir } = providers;
  const input = {
    directories: { workspace, desktopDir, privateDir },
    account: await providers.verifiedAccountStores(),
    application: await providers.verifiedApplication(),
    release: await providers.verifiedRelease(),
    settings: { origin, accountScope, merchantId, requestId }, request, digest, receipt,
  };
  const worker = fork(join(repo, "scripts/fixtures/interrupted-preparation.mjs"), [], {
    execArgv: [], timeout: 90000,
    env: { PATH:process.env.PATH, HOME:root, KIWI_TEST_OPENING_HOST:process.env.KIWI_TEST_OPENING_HOST },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(worker, "exit");
  try {
    const events = [];
    worker.on("message", call => events.push(call));
    worker.send(input);
    let queries = 0;
    while (worker.exitCode === null && worker.signalCode === null) {
      if (!events.length) {
        await delay(10);
        continue;
      }
      const call = events.shift();
      assert.equal(call.type, "read");
      assert.ok(++queries <= 40);
      const path = origin + "/v1/accounts/store-openings/";
      assert.ok(call.url === path + "current" || call.url === path + confirmed.opening_id);
      const result = await ownerFetch(call.url, {method:"GET", redirect:"error"});
      worker.send(await result.json());
    }
    assert.deepEqual(await closed, [73, null]);
    assert.ok(queries > 1);
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
  }
}

async function interruptReservation(providers, request) {
  const { ownerFetch, presentReview, origin, accountScope, merchantId, requestId } = providers.catalogOpening;
  let next = { release: await providers.verifiedRelease(), settings: { origin, accountScope, merchantId, requestId }, request };
  const worker = fork(join(repo, "scripts/fixtures/interrupted-reservation.mjs"), [], {
    execArgv: [], timeout: 260000, stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { PATH: process.env.PATH, HOME: root, KIWI_TEST_OPENING_HOST: process.env.KIWI_TEST_OPENING_HOST },
  });
  const closed = once(worker, "exit");
  try {
    for (let i = 0; i < 32; i++) {
      const message = once(worker, "message");
      worker.send(next);
      const [call] = await Promise.race([message, closed]);
      if (call?.type === "account") next = await providers.verifiedAccountStores();
      else if (call?.type === "catalog") next = await (await ownerFetch(call.url, call)).json();
      else if (call?.type === "review") {
        await presentReview(call.url);
        next = {};
      } else {
        assert.equal(call?.type, "reserve");
        assert.equal(await providers.reserveOriginalApplication(call.request), true);
        worker.send({ exitWithoutReply: true });
        assert.deepEqual(await closed, [74, null]);
        return;
      }
    }
    assert.fail("unexpected number of pre-allocation requests");
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
  }
}

async function interruptReview(providers, request) {
  const {ownerFetch, presentReview, ...settings} = providers.catalogOpening;
  const account = await providers.verifiedAccountStores();
  const release = await providers.verifiedRelease();
  const worker = fork(join(repo,"scripts/fixtures/interrupted-review.mjs"), [], {
    execArgv: [], timeout: 260000,
    env: {PATH:process.env.PATH, HOME:root, KIWI_TEST_OPENING_HOST:process.env.KIWI_TEST_OPENING_HOST},
    stdio: ["ignore","ignore","inherit","ipc"],
  });
  const closed = once(worker,"exit");
  try {
    const created = once(worker,"message");
    worker.send({account,release,settings,request});
    const [call] = await Promise.race([created, closed]);
    assert.equal(call?.type,"create");
    const response = await ownerFetch(call.url, call);
    const asked = once(worker,"message");
    worker.send(await response.json());
    const [review] = await Promise.race([asked, closed]);
    assert.equal(review?.type,"review");
    await presentReview(review.url);
    worker.send({lost:true});
    assert.deepEqual(await closed,[0,null]);
    console.log("PASS isolated first host exited without the decision or an application reservation");
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
  }
}

// The independent test provider can only observe its own reservation,
// release, installation and public Runtime card. No intercepted enrollment
// request, account database ID or browser consent payload is used.
const attestor = generateKeyPairSync("ed25519");
function deliverInstallation(release, payload, expected = "recorded") {
  const result = spawnSync(python, ["-m","kiwi_catalog.scripts.opening_receipt","--db",config.db], {
    cwd:catalogRepo, timeout:20000, encoding:"utf8",
    env:{
      PATH:process.env.PATH, PYTHONPATH:catalogRepo, PYTHONDONTWRITEBYTECODE:"1", HOME:root,
      KIWI_CATALOG_PUBLIC_BASE_URL:catalog, KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX:config.openingPublicKey,
      KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX:Buffer.from(attestor.publicKey.export({format:"jwk"}).x,"base64url").toString("hex"),
      KIWI_CATALOG_OPENING_ARTIFACT_DIGEST:release,
    },
    input:JSON.stringify(payload),
  });
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{status:expected});
}
let publicationService, publicationDir, publicationEnv;
const controlCheck = {receipt_reads:0, signatures:0, denied_before_notice:false};
const delayedLoss = process.argv.includes("--delayed-control-loss");
const controlOutage = process.argv.includes("--control-outage");
let deniedActivation, resumedActivation = false;
if (controlOutage) assert.ok(managed && !process.argv.includes("--cancel-before-publish"));
const holdBeforePublish = process.argv.includes("--hold-before-publish");
const queuedHold = process.argv.includes("--queued-hold");
if (queuedHold || delayedLoss) assert.ok(holdBeforePublish);
let deliveryReport;
if (holdBeforePublish) assert.ok(managed && process.argv.includes("--cancel-before-publish"));
let scanner, workerReport, platform, reportLoss, holdVerified = false;
async function recordInstallation(host, reservation) {
  const release = host.release.artifactSha256;
  const attest = createInstallationAttestor({
    ...platform, audience:catalog, artifactDigest:release, publicKey:attestor.publicKey,
    async observeRuntime(target) {
      assert.equal(target.origin,origin);
      const response = await local(base + "/.well-known/agent-card.json", {redirect:"error"});
      assert.equal(response.status,200);
      return {...platform.inspectProgram(artifact), card:await response.json()};
    },
    sign: bytes => sign(null,bytes,attestor.privateKey),
  });
  const delivery = await attest();
  assert.equal(delivery.receipt.opening_ref,reservation);
  assert.equal(host.publications.length,1);
  const {servePublicationControl} = await import("../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/publication-control.mjs");
  publicationDir = realpathSync(mkdtempSync(join(tmpdir(),"kc-")));
  publicationService = await servePublicationControl({
    directory:publicationDir, audience:catalog, publicKey:attestor.publicKey,
    sourceForReceipt:async digest=>{
      assert.equal(digest,contentDigest(delivery.receipt));
      controlCheck.receipt_reads++;
      if (controlOutage && controlCheck.receipt_reads === 1) throw Error("PLATFORM_LOOKUP_OFFLINE");
      return {...platform, originalInstallation:async()=>structuredClone(delivery)};
    },
    sign:bytes=>{
      controlCheck.signatures++;
      return sign(null,bytes,attestor.privateKey);
    },
  });
  publicationEnv = {
    KIWI_CATALOG_OPENING_CONTROL_SOCKET:publicationService.path,
    KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX:Buffer.from(attestor.publicKey.export({format:"jwk"}).x,"base64url").toString("hex"),
    KIWI_CATALOG_OPENING_ARTIFACT_DIGEST:release,
  };
  deliverInstallation(release,delivery);
  const retry = await attest();
  assert.deepEqual(retry,delivery);
  deliverInstallation(release,retry);
  if (holdBeforePublish) {
    const source = {...platform, audience:catalog, publicKey:attestor.publicKey,
      originalInstallation:async()=>structuredClone(delivery),
      sign:bytes=>sign(null,bytes,attestor.privateKey)};
    reportLoss = async () => {
      platform.setManagement(false);
      if (queuedHold) {
        const {queuedControlLoss} = await import("./fixtures/queued-control-loss.mjs");
        deliveryReport = await queuedControlLoss({root,python,db:config.db,source,release,issuer:config.openingPublicKey});
      } else {
        const notice = await createControlLossAttestor(source)();
        deliverInstallation(release,notice,"held");
        deliverInstallation(release,notice,"held");
      }
      // Restoring the account flag does not undo the signed hold.
      platform.setManagement(true);
      const state = await ownerAccount.protectedRequest("GET","/v1/accounts/store-openings/"+confirmed.opening_id);
      assert.equal(state.status,"needs_review");
      assert.equal(state.control_review_required,true);
      assert.equal(state.signing_pending,undefined);
      assert.equal(state.intent_digest,confirmed.intent_digest);
      const directory = await ownerAccount.lookup();
      assert.equal(directory.catalog_store_state,"unverified");
      assert.equal(directory.card.binding_ref,undefined);
      assert.equal(counts().listing,0);
    };
  }
  console.log("PASS original managed application and full program checked before and after attestation");
  console.log("PASS signed installation recorded twice without a device identifier or an issuer private key");
}
function grant() {
  assert.ok(device && observedCard && opening);
  assert.equal(device.body.binding.runtime_origin, opening.origin);
  assert.equal(device.body.public_preview.name, shop);
  assert.equal(contentDigest(device.body.public_preview), contentDigest(observedCard));
  assert.equal(device.body.binding.key_id, observedCard.securitySchemes["kiwi-signature"].keyid);
  assert.equal(
    jwkThumbprint(device.body.binding.key_jwk),
    publicKeyThumbprint(observedCard.securitySchemes["kiwi-signature"].publicKeyPem),
  );
  const now = Math.floor(Date.now() / 1000);
  const approval = {
    purpose: "kiwi.open-new-store.v1",
    audience: catalog,
    account_id: ownerAccount.accountId,
    merchant_id: ownerAccount.merchantId,
    app_id: opening.app_id,
    enrollment_id: device.id,
    runtime_origin: origin,
    key_thumbprint: jwkThumbprint(device.body.binding.key_jwk),
    card_digest: contentDigest(observedCard),
    generation: 1,
    service_epoch: 1,
    actions: ["runtime:bind", "card:publish", "heartbeat"],
    issued_at: now,
    expires_at: now + 120,
  };
  assert.equal(
    device.body.public_profile_revision,
    contentDigest({
      purpose: "kiwi.workbuddy-opening-profile.v1",
      app_id: opening.app_id,
      runtime_origin: origin,
      key_thumbprint: approval.key_thumbprint,
      generation: 1,
      service_epoch: 1,
      card_digest: approval.card_digest,
    }),
  );
  const signature = sign(null, Buffer.from(canonicalize(approval)), authority.privateKey).toString(
    "hex",
  );
  save(join(config.openingDir, device.id + ".json"), { approval, signature });
}
let changePublicCardForTest = false;
const cancelBeforePublish = process.argv.includes("--cancel-before-publish");
let canceled = false;
const loseDecision = process.argv.includes("--lost-opening-decision");
let decisionLost = false, decisionRestored = false;
async function checkCancellation(replay) {
  if (managed) {
    const result = await ownerAccount.protectedRequest("POST",
      "/v1/accounts/store-openings/" + confirmed.opening_id + "/cancel", {intent_digest:confirmed.intent_digest});
    assert.equal(result.status,"canceled");
    return;
  }
  const { approval } = read(join(config.openingDir, device.id + ".json"));
  const now = Math.floor(Date.now() / 1000);
  const cancellation = { purpose: "kiwi.cancel-new-store.v1", approval, issued_at: now, expires_at: now + 120 };
  const signature = sign(null, Buffer.from(canonicalize(cancellation)), authority.privateKey).toString("hex");
  save(join(config.openingDir, device.id + ".cancel.json"), { cancellation, signature });
  await promisify(execFile)(python, [
    join(repo, "scripts/fixtures/cancel-opening.py"), configFile, device.id, replay ? "retry" : "cancel",
  ], {
    cwd: catalogRepo, timeout: 20000,
    env: { PATH: process.env.PATH, PYTHONPATH: catalogRepo, PYTHONDONTWRITEBYTECODE: "1", HOME: root },
  });
}
async function forward(input, init = {}) {
  const url = new URL(String(input)),
    method = init.method ?? "GET";
  if (url.origin === origin) {
    assert.equal(method, "GET");
    assert.equal(url.pathname, "/.well-known/agent-card.json");
    selfReads++;
    if (selfReads === 1 && process.argv.includes("--cold-start"))
      return new Response(null, { status: 503 });
    const response = await fetch(base + url.pathname, init);
    if (!managed) observedCard = await response.clone().json();
    return response;
  }
  assert.equal(url.origin, catalog);
  if (firstReceipt && method === "POST" && url.pathname === "/v1/enrollments/device") {
    if (!await firstReceipt.promise) throw Error("installation was not verified");
  }
  // Public trial relays sign the exact HTTP body, so never parse and reserialize it.
  if (method === "POST" && url.pathname.endsWith("/public-inquiry")) {
    const result = await bridge(method, url.pathname, undefined,
      Object.fromEntries(new Headers(init.headers)), Buffer.from(init.body).toString("base64"));
    return new Response(result.text, { status: result.status, headers: result.headers });
  }
  const body = init.body ? JSON.parse(init.body) : undefined;
  if (process.argv.includes("--saved-products") && method==="POST" && url.pathname==="/v1/listings/publish" &&
      String(body.source_product_ref).startsWith("OLD-")) {
    const signed = new Headers(init.headers).get("x-kiwi-binding-jws");
    const fields = JSON.parse(Buffer.from(signed.split(".")[1],"base64url").toString("utf8"));
    assert.equal(fields.publication_intent,"create_only");
    assert.ok(["OLD-A","OLD-B"].includes(body.source_product_ref));
    assert.doesNotMatch(JSON.stringify(body),/private-field|supply_note|stock|price/);
  }
  if (rowRetry && method === "POST" && url.pathname === "/v1/listings/publish") {
    const sku = body.source_product_ref;
    const key = new Headers(init.headers).get("idempotency-key");
    assert.ok(key);
    attempts.push({ sku, key });
    if (sku === "SKU7" && attempts.filter((a) => a.sku === sku).length === 1)
      return Response.json({ error: "LISTINGS_CAPACITY_EXCEEDED" }, { status: 410 });
    if (sku === "SKU12") return new Response(null, { status: 503 });
  }
  const result = await bridge(
    method,
    url.pathname + url.search,
    body,
    Object.fromEntries(new Headers(init.headers)),
  );
  if (url.pathname === "/v1/enrollments/device/opening-status") {
    assert.deepEqual(Object.keys(body), ["enrollment_id"]);
    if (!managed) assert.equal(body.enrollment_id, device.id);
    if (canceled && loseDecision && !decisionRestored && result.status === 200) {
      assert.equal(JSON.parse(result.text).opening_status, "canceled");
      decisionLost = true;
      return new Response(null, { status: 503 });
    }
  }
  if (cancelBeforePublish && !canceled && method === "POST" && url.pathname.endsWith("/card-publications")) {
    assert.equal(result.status, 200);
    if (delayedLoss) platform.setManagement(false);
    else if (holdBeforePublish) await reportLoss();
    else {
      await checkCancellation(false);
      canceled = true;
    }
  }
  if (controlOutage && method === "POST" && /^\/v1\/agents\/[^/]+\/publish$/.test(url.pathname)) {
    if (!deniedActivation) {
      assert.equal(result.status,403);
      assert.equal(JSON.parse(result.text).error,"OPENING_CONTROL_UNVERIFIED");
      const original = await ownerAccount.protectedRequest("GET","/v1/accounts/store-openings/"+confirmed.opening_id);
      assert.equal(original.status,"bound");
      assert.equal(original.intent_digest,confirmed.intent_digest);
      assert.equal(counts().listing,0);
      deniedActivation = structuredClone(body);
      console.log("PASS offline management lookup kept the original bound draft with no listings");
    } else {
      assert.equal(result.status,200);
      assert.deepEqual(body,deniedActivation);
      assert.equal(resumedActivation,false);
      resumedActivation = true;
      console.log("PASS fresh management lookup resumed the same initial card revision");
    }
  }
  if (holdBeforePublish && !canceled && method === "POST" && url.pathname.endsWith("/publish")) {
    assert.ok([403,409].includes(result.status));
    if (delayedLoss) {
      const stillBound = await ownerAccount.protectedRequest("GET","/v1/accounts/store-openings/"+confirmed.opening_id);
      assert.equal(stillBound.status,"bound");
      assert.equal(stillBound.control_review_required,undefined);
      assert.equal(stillBound.intent_digest,confirmed.intent_digest);
      assert.equal(controlCheck.receipt_reads,1);
      assert.equal(controlCheck.signatures,0);
      assert.equal(counts().listing,0);
      controlCheck.denied_before_notice=true;
      console.log("PASS first publication refused before a signed loss notification was even created");
      await reportLoss();
    }
    const original = await ownerAccount.protectedRequest("GET","/v1/accounts/store-openings/"+confirmed.opening_id);
    assert.equal(original.status,"needs_review");
    assert.equal(original.control_review_required,true);
    assert.equal(original.intent_digest,confirmed.intent_digest);
    assert.equal(counts().listing,0);
    holdVerified = true;
    console.log("PASS host control loss held first publication before a separate owner withdrawal");
    await checkCancellation(false);
    canceled = true;
  }
  if (changePublicCardForTest && method === "GET" && url.pathname.endsWith("/agent-card.json")) {
    return Response.json({ ...JSON.parse(result.text), name:"unrelated-shop" });
  }
  if (!managed && url.pathname === "/v1/enrollments/device" && result.status < 300) {
    assert.ok(!device, "duplicate enrollment");
    device = { id: JSON.parse(result.text).enrollment_id, body };
  }
  return new Response(result.text || null, { status: result.status, headers: result.headers });
}
function transport(input, init) {
  return tracked(forward(input, init));
}
function tracked(work) {
  pending.add(work);
  work.then(
    () => pending.delete(work),
    () => pending.delete(work),
  );
  return work;
}
const env = {
  PATH: process.env.PATH,
  KIWI_WORKBUDDY_ADAPTER_DIR: desktop,
  KIWI_FIXTURE_TARGET: base,
};
const args = ["--import", join(repo, "scripts/fixtures/opening-transport.mjs"), cli];
let entryChecks = 0;
async function assertConversationEntry(cookie) {
  const headers = cookie ? { cookie } : {};
  for (const route of [
    "/",
    "/merchant",
    "/merchant/",
    "/merchant/product-help.html",
    "/merchant/weixin",
    "/merchant/pending",
    "/admin",
    "/admin/pending",
    "/admin/onboarding",
    "/admin/rfq",
  ]) {
    const response = await local(base + route + "?sharecode=never-echo", { headers });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /WorkBuddy/);
    assert.doesNotMatch(body, /工作台|never-echo|<script|href=|<form|本机开店测试|青山工具箱/);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  for (const [method, route] of [
    ["GET", "/merchant/api/onboarding"],
    ["POST", "/merchant/api/onboarding/intents"],
    ["GET", "/merchant/api/v1/catalog/connect/pairing"],
    ["POST", "/merchant/api/v1/catalog/connect/begin"],
    ["POST", "/merchant/api/v1/catalog/connect/owner-proof"],
    ["POST", "/pairing/redeem"],
  ]) {
    assert.equal((await local(base + route, { method, headers })).status, 404);
  }
  assert.equal(
    (await local(base + "/merchant/api/session", { headers })).status,
    cookie ? 200 : 401,
  );
  assert.equal((await local(base + "/merchant/trusted/register")).status, 200);
  await verifyConversationEntry((route) => local(base + route, { headers }));
  entryChecks++;
}
async function start() {
  if (installedRuntime) {
    instance = await startCloud({ artifact, state, port, transport, report: installedReport, testDevicePublicKey, usePreparedCatalog: managed });
    await assertConversationEntry();
    return;
  }
  const { bootstrapCloudRuntime } = await import(pathToFileURL(join(artifact, "app/cloud/bootstrap.js")).href);
  instance = await bootstrapCloudRuntime({
    artifactRoot: artifact,
    env: {
      PORT: String(port),
      KIWI_CLOUD_BIND_HOST: "127.0.0.1",
      KIWI_CLOUD_CONFIG: join(artifact, "cloud.config.json"),
      KIWI_CLOUD_DATA_DIR: state,
      KIWI_CLOUD_PRODUCTS_FILE: join(state, "products.json"),
      KIWI_CLOUD_PROFILE: join(artifact, "pilot/merchant.yaml"),
      ...(managed ? {} : { KIWI_CATALOG_URL: catalog }),
      ...(process.argv.includes("--no-quote-queue") ? { KIWI_BUYER_FOLLOWUPS: "0" } : {}),
    },
    log: () => {},
    catalogFetchImpl: transport,
  });
  await assertConversationEntry();
}
async function stop() {
  await instance?.close();
  instance = undefined;
  // Completing a background exchange can schedule another Catalog request.
  // Drain the entire chain before removing its temporary DB and bridge config.
  do {
    await Promise.allSettled([...pending]);
    await nextTurn();
  } while (pending.size);
}
const later = async (check, timeout = 45000) => {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    await delay(200);
  } while (Date.now() < deadline);
  throw Error("Expected stage not reached");
};
const counts = () => ({
  device: events.filter((e) => e.route === "/v1/enrollments/device").length,
  binding: events.filter((e) => e.route.endsWith("/runtime-bindings") && e.method === "POST")
    .length,
  card: events.filter((e) => e.route.endsWith("/card-publications") && e.method === "POST").length,
  listing: events.filter((e) => e.route === "/v1/listings/publish").length,
});
const local = (url, init = {}) => fetch(url, { ...init, redirect: "manual" });
// Simulated native owner UI and vault, confined to the loopback test store.
// Production host code never reads back a password or chooses a decision.
async function consent(request, onlyStore, denied, switchDuringCallback) {
  const auth = new URL(request.authorizationUrl);
  const expectedCallback = new URL(auth.searchParams.get("redirect_uri"));
  assert.equal(expectedCallback.hostname, "127.0.0.1");
  assert.equal(expectedCallback.pathname, "/oauth/callback");
  assert.equal(auth.origin, origin);
  assert.equal(auth.pathname, "/oauth/authorize");
  assert.equal(auth.searchParams.has("sharecode"), false);
  const submit = (path, data, headers = {}) =>
    local(base + path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(data),
    });
  const next = auth.pathname + auth.search;
  if (!ownerCookie) {
    const login = await local(base + next);
    const signIn = new URL(login.headers.get("location"), origin);
    assert.equal(signIn.pathname, "/admin/login");
    assert.equal(signIn.searchParams.get("next"), next);
    const signed = await submit("/admin/login", { password: ownerPassword.toString(), next });
    ownerPassword.fill(0);
    assert.equal(signed.status, 303);
    ownerCookie = signed.headers.get("set-cookie").split(";")[0];
  }
  const cookie = ownerCookie;
  await assertConversationEntry(cookie);
  const page = await local(base + next, { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  if (onlyStore) assert.doesNotMatch(html, /同意授权并上架/);
  else assert.match(html, /同意授权并上架/);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  assert.ok(csrf);
  const decide = async decision => {
    const back = await submit("/oauth/authorize", {csrf,decision}, {cookie});
    assert.ok([302,303].includes(back.status));
    return new URL(back.headers.get("location"));
  };
  if (browserOwner) {
    assert.ok(!switchDuringCallback && !browserOwnerDecision);
    const {reviewOwnerInBrowser} = await import("./fixtures/opening-owner-review.mjs");
    browserOwnerDecision = await reviewOwnerInBrowser({html,csrf,decide,expectedCallback});
    assert.equal(browserOwnerDecision,denied?"deny":"approve");
    if (!denied) await later(()=>existsSync(join(desktop,"binding.json")) && existsSync(join(desktop,"token.enc")),30000);
    console.log("PASS original browser form submitted through the packaged desktop callback",browserOwnerDecision);
    return;
  }
  const redirect = await decide(denied ? "deny" : "approve");
  assert.equal(redirect.origin, expectedCallback.origin);
  assert.equal(redirect.pathname, expectedCallback.pathname);
  switchDuringCallback?.();
  const response = await local(redirect);
  if (switchDuringCallback) {
    assert.equal(response.status, 400);
    assert.match(await response.text(), /未能核对原店/);
    return;
  }
  if (denied) {
    assert.equal(response.status, 200);
    assert.match(await response.text(), /未授权连接店铺[\s\S]*不会撤回开店申请/);
    return;
  }
  assert.equal(response.status, 200);
  assert.match(await response.text(), onlyStore ? /已授权|店铺已连接/ : /正在等待新店就绪/);
}
async function extendOwner(feature, scope, label, limit) {
  const auth = spawn(process.execPath, [...args, "authorize", feature, ...(limit === undefined ? [] : [String(limit)])], {
    env,
    stdio: ["ignore", "pipe", "ignore", "ignore", "pipe"],
    timeout: 60000,
  });
  try {
    const closed = once(auth, "close");
    const lines = createInterface({ input: auth.stdout })[Symbol.asyncIterator]();
    const ticket = JSON.parse((await lines.next()).value);
    assert.equal(ticket.status, "awaiting_owner");
    const landing = await browserEntry(auth,ticket);
    const redirect = await local(landing);
    const url = new URL(redirect.headers.get("location"));
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/oauth/authorize");
    const page = await local(base + url.pathname + url.search, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, label);
    if (feature === "manual-quotes") {
      assert.match(html, /允许查看本店买家待确认问题/);
      assert.match(html, /7 天内可查询/);
      assert.doesNotMatch(html, /merchant:questions-manage/);
    }
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(csrf);
    const back = await local(base + "/oauth/authorize", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, decision: "approve" }),
    });
    const callback = new URL(back.headers.get("location"));
    assert.equal(callback.origin, new URL(landing).origin);
    const response = await local(callback);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /本店授权已更新/);
    const result = JSON.parse((await lines.next()).value);
    assert.deepEqual(result, {
      status: "authorized",
      added: Array.isArray(scope) ? scope : [scope],
    });
    assert.equal((await closed)[0], 0);
  } finally {
    if (auth.exitCode === null) auth.kill();
  }
}
async function verifyInquiry() {
  const puts = () =>
    events.filter((e) => e.method === "PUT" && e.route.endsWith("/public-inquiry-consent")).length;
  const prior = puts();
  const run = async (input, code = 0) => {
    const child = spawn(process.execPath, [...args, "inquiry"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 45000,
    });
    const closed = once(child, "close");
    child.stdin.end(JSON.stringify(input));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const line = (await lines.next()).value;
    const result = JSON.parse(line);
    assert.doesNotMatch(line, /access_token|sharecode|https?:|binding_id|private-local/);
    console.log("Inquiry", input.action, result.status, result.channel_state ?? result.code);
    assert.equal((await closed)[0], code);
    return result;
  };
  const check = () => run({ action: "status" });
  const readOnly = await check();
  assert.equal(readOnly.channel_state, "ready");
  assert.equal(readOnly.can_manage, false);
  assert.equal(readOnly.review_id, undefined);
  assert.equal(
    (await run({ action: "pause", review_id: "inq_" + "0".repeat(48) }, 2)).code,
    "INQUIRY_AUTHORIZATION_REQUIRED",
  );
  await extendOwner("inquiry", "merchant:public-inquiry-control", /暂停或开启本店开放询价/);
  const active = await check();
  assert.equal(active.next_action, "pause");
  assert.equal(puts(), prior);
  const pause = { action: "pause", review_id: active.review_id };
  assert.equal((await run(pause)).channel_state, "paused");
  assert.equal((await run(pause)).replayed, true);
  const session = read(join(state, "merchant-enrollments.json")).sessions.find(
    (s) => s.status === "published",
  );
  const info = await bridge("GET", "/v1/agents/" + session.catalog_agent_id + "/public-inquiry");
  assert.equal(info.status, 404);
  await stop();
  await start();
  const paused = await check();
  assert.equal(paused.channel_state, "paused");
  assert.equal(paused.service_state, "OPERATING");
  assert.equal(paused.next_action, "enable");
  assert.equal(puts(), prior + 1);
  const current = JSON.parse(
    (await promisify(execFile)(process.execPath, [...args, "store"], { env, timeout: 30000 }))
      .stdout,
  );
  assert.equal(current.active_products, 1);
  assert.equal(current.card_verified, true);
  assert.equal(
    (
      await run({
        action: "enable",
        review_id: paused.review_id,
        terms_version: paused.terms_version,
      })
    ).channel_state,
    "ready",
  );
  assert.equal((await check()).channel_state, "ready");
  assert.equal(puts(), prior + 2);
  assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
  return {
    owner_scope: true,
    passive_read: true,
    pause_persisted: true,
    public_route_when_paused: info.status,
    store_operating: true,
    consent_writes: puts() - prior,
  };
}
// The private cost 12.73 can also occur in ISO seconds, e.g. :12.731Z.
// Exclude only canonical, round-tripping timestamps. Still check every other
// byte, including private values embedded in the buyer-facing text.
function assertPrivateValuesAbsent(text) {
  const payload = text.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (stamp) =>
    Number.isFinite(Date.parse(stamp)) && new Date(stamp).toISOString() === stamp
      ? "[timestamp]"
      : stamp,
  );
  assert.doesNotMatch(payload, /12\.73|private-local|xsel_|sharecode|device_code|access_token/);
}
// Repeat in new CLI processes, without changing the desktop binding or keys.
async function verifySavedStore(workbook, worksheet) {
  const stored = join(desktop,"token.enc");
  const before = readFileSync(stored);
  const pointer = readFileSync(join(desktop,"recent-excel.enc"));
  for(const file of [stored, join(desktop,"binding.json")])
    assert.doesNotMatch(readFileSync(file,"utf8"),/PUBLIC KEY|bindingVersion|runtime_identity|cagt_/);
  async function run(label,command,fail=0) {
    const trace = join(root,"proof-"+label);
    const { stdout,code=0 } = await promisify(execFile)(process.execPath,[...args,...command],{
      env:{...env,KIWI_FIXTURE_PROOF_TRACE:trace,KIWI_FIXTURE_FAIL_PROOF:String(fail)},timeout:30000,
    }).catch(error=>({stdout:error.stdout,code:error.code}));
    assert.equal(code,fail?2:0);
    assert.doesNotMatch(stdout,/PUBLIC KEY|bindingVersion|runtime_identity|cagt_|x-share-code|access_token/);
    const reply=JSON.parse(stdout);
    const calls=readFileSync(trace,"utf8").trim().split("\n");
    assert.equal(calls[0],"proof");
    assert.equal(calls.includes("publish"),false);
    if (fail) {
      assert.deepEqual(reply,{status:"blocked",code:"ORIGINAL_ENDPOINT_UNVERIFIED"});
      if (fail===1) assert.deepEqual(calls,["proof"]);
      else {
        assert.ok(calls.includes("authenticated"));
        assert.equal(calls.at(-1),"proof");
      }
    } else {
      assert.equal(reply.status,"ready_for_excel");
      assert.equal(reply.local_products,1);
    }
  }
  await run("store",["store"],1);
  await run("orders",["activity","orders"],1);
  await run("upload",["publish-excel","--file",workbook,...(worksheet?["--sheet",worksheet]:[])],2);
  assert.ok(before.equals(readFileSync(stored)));
  assert.ok(pointer.equals(readFileSync(join(desktop,"recent-excel.enc"))));
  await run("restored",["store"]);
  assert.deepEqual(counts(),{device:1,binding:1,card:1,listing:1});
  return { store_held:true, orders_held:true, stopped_before_upload:true, retained_receipt:true, restored_without_login:true };
}

async function verifyOriginalEndpoint(expectedListings = 1, capture) {
  const { CloudCardSource } = await import("../dist/discovery/catalog-source/cloud-card.js");
  const { resolveOriginalStore } = await import("../dist/workbuddy-adapter/recovery.js");
  const session = read(join(state, "merchant-enrollments.json")).sessions.find(s => s.status === "published");
  assert.ok(session);
  const trusted = createPublicKey(readFileSync(config.issuer));
  const source = new CloudCardSource({
    baseUrl: catalog,
    trust: { resolveIssuerKey: kid => kid === "cross-test-issuer" ? trusted : undefined },
    fetchImpl: transport,
  });
  const status = await ownerAccount.lookup();
  assert.equal(status.catalog_store_state,"recoverable");
  directoryOnly(status);
  assert.equal(status.account.merchant_id,ownerAccount.merchantId);
  assert.equal(status.card.agent_id,session.catalog_agent_id);
  assert.equal(status.card.card_revision,session.card_revision);
  const proof = origin + "/control/challenge";
  const nonces = new Set();
  let previous;
  const fetchProof = async (url, init) => {
    assert.equal(url, proof);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "omit");
    assert.deepEqual([...new Headers(init.headers).keys()].sort(), ["accept","cache-control","content-type"]);
    const {challenge} = JSON.parse(init.body);
    assert.equal(challenge.agent_id, session.catalog_agent_id);
    assert.equal(challenge.merchant_id, ownerAccount.merchantId);
    assert.ok(!nonces.has(challenge.nonce));
    nonces.add(challenge.nonce);
    const res = await local(base + "/control/challenge",init);
    assert.equal(res.status,200);
    previous = await res.json();
    return Response.json(previous);
  };
  for (const conflict of [{binding_ref:"bound_"+"f".repeat(64)},{card_revision:status.card.card_revision+1}]) {
    await assert.rejects(resolveOriginalStore({...status,card:{...status.card,...conflict}},source,Date.now,fetchProof),
      {code:"ORIGINAL_STORE_UNVERIFIED"});
    assert.equal(nonces.size,0);
  }
  const first = await resolveOriginalStore(status,source,Date.now,fetchProof);
  assert.equal(first.id,status.card.binding_ref);
  assert.equal(first.binding.instanceOrigin,origin);
  assert.ok(first.id.startsWith("bound_"));
  await assert.rejects(resolveOriginalStore(status,source,Date.now,async (url,init)=>{
    assert.equal(url,proof);
    assert.ok(!nonces.has(JSON.parse(init.body).challenge.nonce));
    return Response.json(previous);
  }),{code:"ORIGINAL_ENDPOINT_UNVERIFIED"});
  const second=await resolveOriginalStore(status,source,Date.now,fetchProof,first.id,capture);
  assert.equal(second.id,first.id);
  assert.equal(nonces.size,2);
  assert.deepEqual(counts(),{device:1,binding:1,card:1,listing:expectedListings});
  return { live_runtime_proofs:nonces.size, replay_rejected:true, credentials_sent:false, original_store_unchanged:true,
    catalog_account_read:true,initial_no_record:process.argv.includes("--recovery-proof"),matched_binding:true,matched_card_revision:true,
    stale_binding_and_revision_held:true };
}

async function verifySingleLaunch() {
  const {verifyChatProduct}=await import("./fixtures/chat-product.mjs");
  const result=await verifyChatProduct({args,env,state,desktop,counts,stop,start,verifyBuyer});
  if (installedReport) {
    await stop();
    assert.equal(installedReport.starts, installedReport.shutdowns);
  }
  console.log(JSON.stringify({result:"PASS",chat_product:result,...counts(),
    ...(installedReport?{installed_runtime:installedReport}:{})}));
}

async function verifyBuyer(sku, manual = false, amount = 2990) {
  const endpoint = origin + "/a2a";
  const session = read(join(state, "merchant-enrollments.json")).sessions.find(
    (s) => s.status === "published",
  );
  assert.ok(session);
  const catalogAgentId = session.catalog_agent_id;
  const route = "/v1/agents/" + catalogAgentId + "/public-inquiry";
  const info = await bridge("GET", route);
  assert.equal(info.status, 200);
  assert.equal(JSON.parse(info.text).available, true);
  const relay = createOpenInquiryTransport({
    catalogOrigin: catalog,
    catalogAgentId,
    merchantEndpoint: endpoint,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), catalog + route);
      assert.equal(init.method, "POST");
      const signed = Buffer.from(init.body).toString("base64");
      const response = await bridge(
        "POST",
        route,
        undefined,
        Object.fromEntries(new Headers(init.headers)),
        signed,
      );
      return new Response(response.text, { status: response.status, headers: response.headers });
    },
  });
  const client = new A2AClient({
    url: endpoint,
    signer: new OpenInquirySessionSigner(),
    fetchImpl: relay,
    timeoutMs: 12000,
  });
  const envelope = finalizeEnvelope({
    capability: "com.harrylabsj.kiwi.shopping.negotiation",
    protocol_version: "1.0",
    negotiation_id: newNegotiationId(),
    exchange_id: newExchangeId(),
    message_id: newMessageId(),
    actor: "buyer",
    action: "inquiry",
    created_at: new Date().toISOString(),
    public_message: "请问这个商品的单价是多少？",
    payload: { type: "inquiry", subject: { sku }, questions: [{ code: "price.list" }] },
  });
  const requests = () => events.filter((e) => e.route === route && e.method === "POST").length;
  const prior = requests();
  const result = await client.sendMessage(envelopeToMessage(envelope));
  const reply = JSON.stringify(result);
  assert.equal(requests(), prior + 1);
  if (amount === null) {
    assertPrivateValuesAbsent(reply);
    assert.match(reply, /暂时无法从商品源确认|could not confirm SKU/);
    assert.doesNotMatch(reply.replace(/T\d\d:\d\d:\d\d\.\d{3}Z/g, ""), /29\.9|amount_minor|unit_price/);
    return;
  }
  if (manual) {
    assertPrivateValuesAbsent(reply);
    assert.doesNotMatch(reply.replace(/T\d\d:\d\d:\d\d\.\d{3}Z/g, ""), /29\.9|amount_minor|unit_price/);
    assert.match(reply, /本店已关闭自动报价/);
    if (process.argv.includes("--no-quote-queue")) {
      assert.match(reply, /本次未登记待办/);
      assert.doesNotMatch(reply, /qa_[0-9a-f]{32}|kiwi_buyer_followup/);
      return;
    }
    const entries = result.artifacts
      ?.flatMap((a) => a.parts)
      .filter((p) => p.kind === "data" && p.data.type === "kiwi_buyer_followup");
    assert.equal(entries?.length, 1);
    const receipt = entries[0].data;
    assert.equal(receipt.topic, "quote_request");
    assert.equal(receipt.sku, sku);
    assert.equal(receipt.status, "pending");
    assert.match(receipt.case_ref, /^qa_[0-9a-f]{32}$/);
    assert.doesNotMatch(JSON.stringify(receipt), /buyer_identity|buyer_message|sender_identity/);
    const original = { case_ref: receipt.case_ref, negotiation_id: envelope.negotiation_id };
    return { ref: receipt.case_ref, check: () => readBuyerFollowup(client, original) };
  }
  assert.ok(
    reply.includes((amount/100).toFixed(2)) || reply.includes(String(amount/100)+" 元") ||
      reply.includes('"amount_minor":'+amount),
  );
  assertPrivateValuesAbsent(reply);
  assert.equal(requests(), prior + 1);
  console.log("PASS signed buyer inquiry through Catalog to the original Runtime after restart");
  return result.status.message;
}
async function verifyRenewal(table) {
  const file = join(state, "products.json");
  const sku = table.products[0].sku;
  const invoke = async (command, input, exit = 0) => {
    const child = spawn(process.execPath, [...args, command], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60000,
    });
    const done = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.end(JSON.stringify(input));
    const line = (await lines.next()).value;
    assert.equal(typeof line, "string");
    assertPrivateValuesAbsent(line);
    const result = JSON.parse(line);
    assert.equal((await done)[0], exit, command + " " + result.status + " " + (result.code ?? ""));
    return result;
  };
  // This is a throwaway store. Simulate elapsed time without expiring its
  // identity, signing material, session or OAuth tokens.
  const expired = new Date(Date.now() - 86400000).toISOString();
  const before = { ...table.products[0], valid_until: expired };
  save(file, { ...table, products: [before] });
  const notReady = await local(base + "/readyz");
  assert.equal(notReady.status, 503);
  assert.match(await notReady.text(), /PRODUCT_EXPIRED/);
  const past = await invoke("product", { expires_within_days: 0 });
  assert.equal(past.expired_count, 1);
  assert.equal(past.items[0].sku, sku);
  assert.equal(past.items[0].expired, true);
  const product = (await invoke("product", { sku })).product;
  assert.equal(product.valid_until, expired);
  const request = { sku, expected_revision: product.revision, extend_days: 30 };
  assert.equal((await invoke("renew-product", request, 2)).code, "RENEWAL_AUTHORIZATION_REQUIRED");
  assert.deepEqual(read(file).products, [before]);
  await extendOwner("renew", "merchant:product-renewal", /延长商品资料有效期/);
  const startAt = Date.now();
  const receipt = await invoke("renew-product", request);
  const deadline = Date.parse(receipt.valid_until);
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.paused, false);
  assert.equal(receipt.replay, false);
  assert.equal(receipt.previous_valid_until, expired);
  assert.equal(receipt.catalog_sync, "not_needed");
  assert.ok(deadline >= startAt + 30 * 86400000 && deadline <= Date.now() + 30 * 86400000);
  const updated = read(file).products[0];
  assert.equal(updated.valid_until, receipt.valid_until);
  assert.deepEqual(
    { ...updated, updated_at: before.updated_at, valid_until: before.valid_until },
    before,
  );
  assert.equal((await local(base + "/readyz")).status, 200);
  await stop();
  await start();
  const future = await invoke("product", { expires_within_days: 31 });
  assert.equal(future.expired_count, 0);
  assert.equal(future.expiring_count, 1);
  assert.equal(future.items[0].valid_until, receipt.valid_until);
  const replay = await invoke("renew-product", request);
  assert.deepEqual(replay, { ...receipt, replay: true });
  assert.equal(
    (await invoke("renew-product", { ...request, extend_days: 45 }, 2)).code,
    "PRODUCT_CHANGED",
  );
  assert.deepEqual(read(file).products, [updated]);
  await verifyBuyer(sku);
  assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
  return {
    expired_before: past.expired_count,
    expired_after: future.expired_count,
    expired_readiness: 503,
    restored_readiness: 200,
    days: 30,
    renewal_without_grant_blocked: true,
    repeated_after_restart: true,
    stale_version_blocked: true,
    additional_listing_writes: 0,
    kept_original_product: true,
    restored_quote_cny: "29.90",
  };
}
async function verifyAutoQuote(sku) {
  const invoke = async (input, expected = 0, command = "auto-quote") => {
    const child = spawn(process.execPath, [...args, command], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 45000,
    });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.end(JSON.stringify(input));
    const line = (await lines.next()).value;
    assertPrivateValuesAbsent(line);
    assert.doesNotMatch(line, /price_floor|auto_negotiate|digest|buyer_identity|buyer_message/);
    const res = JSON.parse(line);
    assert.equal((await closed)[0], expected);
    return res;
  };
  const initial = await invoke({ action: "read" });
  assert.equal(initial.authorized, false);
  assert.equal(initial.enabled, true);
  assert.equal(
    (await invoke({ action: "disable", review_id: "aq_" + "9".repeat(48) }, 2)).code,
    "AUTO_QUOTE_AUTHORIZATION_REQUIRED",
  );
  const available = !process.argv.includes("--no-quote-queue");
  assert.equal(initial.followups, available);
  assert.equal(initial.can_read_cases, false);
  if (available)
    await extendOwner(
      "manual-quotes",
      ["merchant:auto-quote-control", "merchant:questions-read"],
      /关闭或开启全店自动报价/,
    );
  else await extendOwner("auto-quote", "merchant:auto-quote-control", /关闭或开启全店自动报价/);
  const enabled = await invoke({ action: "read" });
  assert.equal(enabled.authorized, true);
  assert.equal(enabled.followups, available);
  assert.equal(enabled.can_read_cases, available);
  const request = { action: "disable", review_id: enabled.review_id };
  const off = await invoke(request);
  assert.equal(off.enabled, false);
  assert.equal(off.version, initial.version + 1);
  assert.equal((await invoke(request)).replay, true);
  await stop();
  await start();
  const current = await invoke({ action: "read" });
  assert.equal(current.enabled, false);
  assert.equal(current.version, off.version);
  assert.equal((await invoke(request, 2)).code, "REVIEW_EXPIRED");
  const receipt = await verifyBuyer(sku, true);
  if (available) {
    const { ref, check } = receipt;
    const cases = await invoke({ action: "list" }, 0, "questions");
    const matches = cases.items.filter(
      (i) =>
        i.case_ref === ref &&
        i.sku === sku &&
        i.topic === "quote_request" &&
        i.status === "pending",
    );
    assert.equal(matches.length, 1);
    const transition = async (item, decision, expected) => {
      const { case_ref, sku, topic, quantity, version } = item;
      const input = { case_ref, sku, topic, quantity, version, decision, action: "preview" };
      const preview = await invoke(input, 0, "questions");
      assert.equal(preview.status, "preview");
      const command = { ...input, action: "apply", review_id: preview.review_id };
      const result = await invoke(command, 0, "questions");
      assert.equal(result.status, "applied");
      assert.equal(result.item.status, expected);
      assert.equal(result.item.case_ref, case_ref);
      assert.equal(result.item.version, version + 1);
      assert.equal((await invoke(command, 0, "questions")).replay, true);
      return result.item;
    };
    const { case_ref, topic, quantity, version } = matches[0];
    const unauth = await invoke(
      { action: "preview", case_ref, topic, sku, quantity, version, decision: "claim" },
      2,
      "questions",
    );
    assert.equal(unauth.code, "QUESTION_AUTHORIZATION_REQUIRED");
    await extendOwner("replies", "merchant:questions-manage", /允许认领、关闭/);
    const claimed = await transition(matches[0], "claim", "in_progress");
    await stop();
    await start();
    const restored = await invoke({ action: "status", case_ref: ref }, 0, "questions");
    assert.deepEqual(restored.item, claimed);
    assert.equal((await check())?.status, "in_progress");
    await transition(claimed, "close", "closed_without_answer");
    const closed = await check();
    assert.equal(closed?.status, "closed_without_answer");
    assert.equal(closed.answer, undefined);
    assert.equal((await invoke({ action: "list" }, 0, "questions")).items.length, 0);
    console.log(
      "PASS one quote follow-up claimed and closed across restart and read back by original buyer",
    );
  }
  const fresh = await invoke({ action: "read" });
  const back = await invoke({ action: "enable", review_id: fresh.review_id });

  assert.equal(back.enabled, true);
  assert.equal(back.version, off.version + 1);
  await verifyBuyer(sku);
  assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
  return {
    prior_unauthorized_blocked: true,
    off_after_restart: true,
    manual_case_matched: available,
    ...(available
      ? {
          one_combined_read_grant: true,
          write_required_separately: true,
          claim_survived_restart: true,
          closed_without_price: true,
          original_buyer_readback: true,
          duplicate_action_replayed: true,
        }
      : { explicitly_disabled: true, missing_case_not_promised: true }),
    automatic_price_hidden: true,
    replay_single_change: true,
    old_review_rejected: true,
    restored_quote_cny: "29.90",
    policy_changes: back.version - initial.version,
  };
}
async function run() {
  const sampleTime = "2026-12-13T06:41:12.731Z";
  assertPrivateValuesAbsent(JSON.stringify({ created_at: sampleTime }));
  for (const cost of [12.73, "成本 12.73", "12.730", sampleTime + " 12.73"]) {
    assert.throws(() =>
      assertPrivateValuesAbsent(JSON.stringify({ created_at: sampleTime, cost })),
    );
  }
  mkdirSync(config.openingDir, { mode: 0o700 });
  writeFileSync(
    config.issuer,
    generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  save(configFile, config);
  ownerAccount = await account();
  if (process.argv.includes("--upgrade-excel") || process.argv.includes("--upgrade-return")) {
    assert.equal(process.argv.length, 4, "Use --upgrade-excel or --upgrade-return with a single original 0.12.40, 0.12.43 or 0.12.48 npm archive");
    assert.ok(["--upgrade-excel","--upgrade-return"].includes(process.argv[2]));
    const { verifyUpgradedWorkbook } = await import("./fixtures/upgraded-workbook.mjs");
    const evidence = await verifyUpgradedWorkbook({
      python, archive: resolve(process.argv[3]), roundTrip:process.argv[2]==="--upgrade-return", root, state, origin, catalog, port, base, args, env, local,
      ownerAccount, counts, transport, bridge, verifyOriginalEndpoint, verifyBuyer,
    });
    console.log(JSON.stringify({result:"PASS", upgraded_excel:evidence, ...counts()}));
    return;
  }
  const csv = process.argv.includes("--csv");
  const workbook = join(root, csv ? "private-local.csv" : "private-local.xlsx");
  const multiSheet = process.argv.includes("--named-worksheet");
  const worksheet = "春季 & 新品";
  const changeBeforeReservation = process.argv.includes("--change-before-reservation");
  let confirmedReads = 0;
  if (changeBeforeReservation) assert.ok(managed && multiSheet && !resumeReview && !resumePreparation &&
    !process.argv.includes("--store-only") && !rowRetry && !process.argv.includes("--excel-direct") &&
    !process.argv.includes("--excel-form"));
  assert.ok(!csv || !multiSheet);
  const sampleWorkbook = (price) =>
    csv ? "\uFEFF商品名称,单价,成本\r\n\r\n\r\n" + title + ',' + price + ',"私有采购,禁止上传"\r\n' :
    (multiSheet ? namedWorkbook : singleSheetXlsx)(
      multiSheet ? worksheet : "商品",
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名称</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c><c r="C1" t="inlineStr"><is><t>成本</t></is></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>' +
        title +
        '</t></is></c><c r="B4"><v>' + price + '</v></c><c r="C4"><v>12.73</v></c></row></sheetData></worksheet>',
    );
  writeFileSync(workbook, sampleWorkbook("29.90"));
  const direct = process.argv.includes("--excel-direct");
  const useForm = direct || process.argv.includes("--excel-form");
  let onlyStore = rowRetry || useForm || process.argv.includes("--store-only");
  const providers = {};
  let openingPosts = 0, reservations = 0;
  if (managed) {
    assert.ok(process.argv.includes("--preflight"));
    providers.catalogOpening = {
      origin: catalog, requestId: "isolated-journey-0001", accountScope:fixtureScope,
      merchantId:ownerAccount.merchantId,
      readOriginalOpeningId:async()=>confirmed?.opening_id,
      async ownerFetch(url, init) {
        assert.equal(new URL(url).origin, catalog);
        assert.equal(init.redirect, "error");
        const path = new URL(url).pathname;
        assert.ok(init.method === "GET" || (init.method === "POST" && path === "/v1/accounts/store-openings"));
        assert.doesNotMatch(init.body ?? "", /私有采购|禁止上传|春季|private-local|12\.73|worksheet/);
        if (init.method === "POST") openingPosts++;
        if (changeBeforeReservation && confirmed && init.method === "GET" && ++confirmedReads === 3) {
          // Keep the same valid sheet, headers, path and row count, change only the price.
          writeFileSync(workbook, sampleWorkbook("39.90"));
        }
        const result = await ownerAccount.protectedRequest(init.method, path, init.body && JSON.parse(init.body));
        return Response.json(result);
      },
      async presentReview(url) {
        assert.equal(new URL(url).origin, catalog);
        const page = new URL(url).pathname;
        assert.match(page, /^\/portal\/openings\/opn_[A-Za-z0-9_-]{32}$/);
        assert.equal(++reviewCount, 1);
        const path = page.replace("/portal/openings/", "/v1/accounts/store-openings/");
        const view = await ownerAccount.protectedRequest("GET", path);
        assert.equal(view.status, "awaiting_consent");
        assert.equal(view.profile.name, shop);
        assert.deepEqual(view.batch, onlyStore ? null : {
          digest: sha256(readFileSync(workbook)), rows:1, ...(multiSheet ? {visible_sheet:2} : {}),
        });
        assert.equal(existsSync(join(root,"application")),false);
        assert.deepEqual(counts(), {device:0,binding:0,card:0,listing:0});
        // The isolated person confirms through a separate session action, never
        // through the host fetch transport or a value returned to the caller.
        if (browserReview) {
          const { reviewInBrowser } = await import("./fixtures/opening-review.mjs");
          confirmed = await reviewInBrowser({ python, catalogRepo, root, view, account:ownerAccount });
        } else {
          confirmed = await ownerAccount.protectedRequest("POST", path + "/confirm",
            {intent_digest:view.intent_digest});
        }
        assert.equal(confirmed.status, "awaiting_deployment");
        if(process.argv.includes("--find-store")) directoryOnly(await ownerAccount.lookup());
        console.log("PASS single protected Catalog confirmation before allocating an application");
      },
    };
  }
  let reservation, stagedProgram, managedLaunch, reservedRef, requestedStore;
  const allocated = Promise.withResolvers();
  const prepared = Promise.withResolvers();
  if (process.argv.includes("--preflight")) {
    const directory = join(root, "package");
    if (packedProgram) {
      const packed = packDevelopmentProgram(root, python);
      stagedProgram = packed.manifest;
      archiveReport = packed.archive;
      console.log("PASS offline npm archive and extracted opening program verified", archiveReport.file_count);
    } else {
      mkdirSync(directory, { mode: 0o700 });
      stagedProgram = developmentProgram(directory);
    }
    providers.verifiedRelease = async () => ({
      directory, version: stagedProgram.runtime_version, artifactSha256: stagedProgram.artifact_sha256,
    });
    assert.ok(process.argv.includes("--recovery-proof") && process.argv.includes("--inline-receipt"));
    if (managed) {
      platform = openingPlatform({accountScope:fixtureScope,merchantId:ownerAccount.merchantId,origin,
        lookupCatalog:async()=>({accountScope:fixtureScope,...await ownerAccount.lookup()})});
      const inventory = process.env.KIWI_TEST_OPENING_HOST
        ? (await import(pathToFileURL(process.env.KIWI_TEST_OPENING_HOST).href)).createPlatformInventory
        : createPlatformInventory;
      Object.assign(providers,inventory(platform));
    } else providers.verifiedAccountStores = async () => ({
      accountScope: fixtureScope,
      storeInventory: {
        scope:"account", complete:true, existingStores:0, accountScope:fixtureScope,
        catalog:{accountScope:fixtureScope,...await ownerAccount.lookup()},
      },
    });
    const host = (await openingFactory())(providers);
    if (multiSheet) {
      const ambiguous = await host.preflightStore({ storeName:shop, workbook });
      assert.equal(ambiguous.code, "WORKSHEET_REQUIRED");
      assert.equal(ambiguous.openReservedStore, undefined);
    }
    requestedStore = {
      storeName:shop, ...(onlyStore ? {} : { workbook }), ...(multiSheet ? { worksheet } : {}),
    };
    if (managed) {
      providers.reserveOriginalApplication = async request => {
        assert.equal(++reservations, 1);
        assert.deepEqual(Object.keys(request).sort(), ["accountScope", "openingRef"]);
        assert.equal(request.accountScope, fixtureScope);
        assert.equal(request.openingRef, contentDigest(["kiwi.opening-resume.v1",
          confirmed.merchant_id, confirmed.opening_id, confirmed.intent_digest]));
        assert.equal(reservedRef, undefined);
        reservedRef = request.openingRef;
        platform.reserve(reservedRef,confirmed.consent_expires_at,confirmed.profile);
        allocated.resolve({status:"ready_for_reservation", uploaded:false});
        return prepared.promise;
      };
      if (multiSheet && !onlyStore) {
        const incomplete = join(root, "private-local-incomplete.xlsx");
        writeFileSync(incomplete, namedWorkbook(worksheet,
          '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名</t></is></c>' +
          '<c r="B1" t="inlineStr"><is><t>成本</t></is></c></row><row r="4">' +
          '<c r="A4" t="inlineStr"><is><t>禁止上传</t></is></c><c r="B4"><v>12.73</v></c>' +
          '</row></sheetData></worksheet>'));
        const invalid = await host.openCatalogStore({ ...requestedStore, workbook: incomplete });
        assert.deepEqual(invalid, {
          local_only: true, uploaded: false, store_checked: false,
          status: "invalid", code: "MISSING_COLUMN", missing_fields: ["price"],
        });
        assert.equal(openingPosts, 0);
        assert.equal(reviewCount, 0);
        assert.equal(reservedRef, undefined);
        assert.deepEqual(counts(), { device: 0, binding: 0, card: 0, listing: 0 });
        console.log("PASS missing price in selected sheet stopped before intent, review and reservation");
      }
      if (changeBeforeReservation) {
        const original = readFileSync(workbook);
        const held = await Promise.race([host.openCatalogStore(requestedStore), allocated.promise]);
        assert.deepEqual(held, { status: "blocked", code: "CHECK_FILE" });
        assert.equal(confirmedReads, 3);
        assert.notEqual(sha256(readFileSync(workbook)), confirmed.batch.digest);
        assert.equal(openingPosts, 1);
        assert.equal(reviewCount, 1);
        assert.equal(reservedRef, undefined);
        assert.equal(existsSync(join(root, "application")), false);
        assert.deepEqual(counts(), { device: 0, binding: 0, card: 0, listing: 0 });
        writeFileSync(workbook, original);
        const resumed = (await openingFactory())(providers);
        managedLaunch = lostReservation ? interruptReservation(providers, requestedStore) : resumed.openCatalogStore(requestedStore);
        console.log("PASS changed price after confirmation held before reserving the original application");
      } else if (resumeReview) {
        await interruptReview(providers, requestedStore);
        assert.equal(reviewCount, 1);
        assert.equal(reservedRef, undefined);
        assert.equal(existsSync(join(root,"application")),false);
        assert.deepEqual(counts(), {device:0,binding:0,card:0,listing:0});
        // Explicitly resume the same operation in a fresh host, with no in-memory consent.
        const resumed = (await openingFactory())(providers);
        managedLaunch = resumed.openCatalogStore(requestedStore);
      } else managedLaunch = lostReservation ? interruptReservation(providers, requestedStore) : host.openCatalogStore(requestedStore);
      reservation = await Promise.race([managedLaunch, allocated.promise]);
      if (changeBeforeReservation) {
        assert.equal(openingPosts, 1);
        assert.equal(reviewCount, 1);
        assert.ok(reservedRef);
        console.log("PASS restored original workbook resumed the same consent without a second intent or review");
      }
    } else reservation = await host.preflightStore(requestedStore);
    assert.deepEqual(JSON.parse(JSON.stringify(reservation)), {status:"ready_for_reservation",uploaded:false});
    assert.equal(existsSync(join(root,"application")), false);
    assert.equal(existsSync(desktop), false);
    assert.equal(existsSync(join(root,"owner")), false);
    assert.deepEqual(counts(), {device:0,binding:0,card:0,listing:0});
    console.log("PASS preflight completed before simulated application reservation or desktop writes");
  }
  const applicationCheck = providers.verifiedApplication;
  const host = await hostFixture(root, origin,
    stagedProgram ? () => stagedProgram : developmentProgram, providers);
  if (managed) {
    platform.attach(host);
    providers.verifiedApplication = applicationCheck;
    const { testOpeningWorker } = await import("./fixtures/opening-worker.mjs");
    scanner = testOpeningWorker({
      python, catalogRepo, db:config.db, issuer:config.openingPublicKey, key:authority.privateKey,
      host:Buffer.from(attestor.publicKey.export({format:"jwk"}).x,"base64url").toString("hex"),
      release:host.release.artifactSha256, loseSignature, restartSigner,
    });
    await scanner.start();
  }
  if (!managed && process.argv.includes("--recovery-proof")) {
    const original = host.providers.verifiedApplication;
    host.providers.verifiedApplication = async () => {
      const verified = await original();
      if (verified.newStore) {
        const status = await ownerAccount.lookup();
        verified.storeInventory.catalog = {accountScope:verified.accountScope, ...status};
      }
      return verified;
    };
  }
  const staleArtifact = process.argv.includes("--stale-artifact");
  const staleRuntime = staleArtifact || process.argv.includes("--stale-runtime");
  let simulateOldVersion=staleRuntime;
  const inline = process.argv.includes("--inline-receipt");
  const switchAtReturn = process.argv.includes("--switch-at-return");
  const lostFirstReceipt = process.argv.includes("--lost-first-receipt");
  if (lostFirstReceipt) assert.ok(inline);
  if (switchAtReturn) assert.ok(inline);
  host.providers.waitForReceipt = inline;
  let startupFailure;
  const starts = [];
  host.providers.fetchImpl = async (url, init) => {
    assert.ok(url === origin + "/livez" || url === origin + "/readyz");
    assert.equal(init.headers["x-share-code"], "isolated-share-access");
    assert.equal(init.redirect, "manual");
    const path = new URL(url).pathname;
    if (process.argv.includes("--cold-start") && !starts.length) {
      starts.push("transient");
      return new Response(null, { status: 502 });
    }
    const response = await local(base + path, init);
    starts.push(path + "=" + response.status);
    assert.equal(response.url, base + path);
    assert.equal(response.redirected, false);
    return new Response(response.body, { status: response.status, headers: response.headers });
  };
  let credentialTarget,
    ownerRequest,
    presentations = 0;
  const recheckOwner = process.argv.includes("--owner-recheck");
  const changeAtDispatch = process.argv.includes("--change-at-dispatch");
  const revokeAtDispatch = process.argv.includes("--revoke-at-dispatch");
  const redeployAtReturn = process.argv.includes("--redeploy-at-return");
  const redeployAtDispatch = process.argv.includes("--redeploy-at-dispatch");
  let priorInstallation;
  if (redeployAtReturn) assert.ok(managed && inline && !onlyStore && !recheckOwner && !changeAtDispatch &&
    !switchAtReturn && !lostFirstReceipt && !cancelBeforePublish && !revokeAtDispatch && !redeployAtDispatch);
  if (redeployAtDispatch) assert.ok(managed && inline && !onlyStore && !recheckOwner && !changeAtDispatch &&
    !switchAtReturn && !lostFirstReceipt && !cancelBeforePublish && !revokeAtDispatch);
  let managementLost = false;
  if (revokeAtDispatch) assert.ok(managed && inline && !onlyStore && !recheckOwner && !changeAtDispatch &&
    !switchAtReturn && !lostFirstReceipt && !cancelBeforePublish);
  if (changeAtDispatch) assert.ok(inline && !recheckOwner && !switchAtReturn && !lostFirstReceipt);
  const originalAccount = host.app.accountScope;
  const differentAccount = "sha256:" + "d".repeat(64);
  assert.notEqual(originalAccount, differentAccount);
  const ownerChecks = [];
  const retryStore = process.argv.includes("--retry-store-only");
  const withdraw = process.argv.includes("--withdraw-first");
  const denied = retryStore || process.argv.includes("--deny-owner");
  const switched = process.argv.includes("--switch-owner");
  const missingUI = process.argv.includes("--owner-ui-unavailable");
  let credentialStores = 0, vaultReceipt, originalBuffer, vaultReads = 0;
  let platformReviews = 0, vaultUnavailable = false, changedAtFinalRead = false;
  if (lostCustody) host.providers.readCredentialReceipt = async () => {
    vaultReads++;
    if (vaultUnavailable) throw Error("isolated vault read unavailable");
    return vaultReceipt;
  };
  host.providers.storeCredential = async (target, bytes, metadata) => {
    credentialStores++;
    credentialTarget = target;
    ownerPassword = Buffer.from(bytes);
    if (lostCustody) {
      assert.equal(credentialStores, 1);
      assert.match(metadata.preparationRef, /^sha256:[a-f0-9]{64}$/);
      originalBuffer = bytes;
      vaultReceipt = { status: "stored", preparationRef: metadata.preparationRef };
      throw Error("isolated reply lost after vault commit");
    }
    return true;
  };
  let responseLost = false;
  host.providers.presentOwnerAuthorization = async (request) => {
    presentations++;
    if (staleRuntime) assert.equal(presentations,simulateOldVersion?1:2);
    else if (recheckOwner) assert.ok(presentations <= 2);
    else assert.equal(presentations, retryStore && onlyStore ? 2 : 1);
    assert.ok(Object.isFrozen(request) && Object.isFrozen(request.target));
    assert.deepEqual(request.target, credentialTarget);
    assert.equal(request.target.accountScope, host.app.accountScope);
    assert.equal(request.target.appId, opening.app_id);
    assert.equal(request.target.origin, opening.origin);
    assert.equal(request.target.owner, opening.runtime_owner);
    assert.equal(request.target.digest, host.publications[0]);
    assert.equal(request.target.loginPath, "/admin/login");
    assert.equal(request.publishFirstWorkbook, !onlyStore);
    assert.doesNotMatch(
      JSON.stringify(request),
      /sharecode|device_code|access_token|private-local|xsel_|password/,
    );
    assert.ok(!JSON.stringify(request).includes(ownerPassword.toString()));
    if (missingUI) return false;
    ownerRequest = request;
    return true;
  };
  const publish = host.providers.publishOriginal;
  host.providers.publishOriginal = async (request) => {
    assert.equal(request.storeName, shop);
    assert.equal(request.publishFirstWorkbook, !onlyStore);
    assertPrivateValuesAbsent(JSON.stringify(request));
    if (managed) {
      // The managed journey must work from the prepared file without an environment override.
      assert.equal(read(join(request.directory, "cloud.config.json")).catalog_url, catalog);
      platform.submit(request);
    }
    await publish(request);
    delete host.deployed.ready;
    host.deployed.installState = "pending";
    try {
      cpSync(host.target, artifact, { recursive: true });
      if (installedRuntime) {
        installedReport = installCloud({ artifact, root });
        if (archiveReport) {
          assert.equal(installedReport.program_digest, stagedProgram.artifact_sha256);
          installedReport.archive = archiveReport;
        }
        console.log(
          "PASS installed locked dependencies outside the repository",
          installedReport.installed,
        );
      }
      if (staleArtifact) {
        // Install a coherent second build with the same version in the
        // disposable runtime only. The host retains the original digest.
        const manifest = read(join(artifact, "build-manifest.json"));
        const main = join(artifact, "app/cloud/main.js");
        const bytes = Buffer.concat([readFileSync(main), Buffer.from("\n// isolated alternate build\n")]);
        writeFileSync(main, bytes);
        const entry = manifest.files.find(item => item.path === "app/cloud/main.js");
        manifest.total_bytes += bytes.length - entry.size;
        Object.assign(entry, {size:bytes.length, sha256:sha256(bytes)});
        manifest.artifact_sha256 = aggregate(manifest.files);
        assert.notEqual(manifest.artifact_sha256, host.release.artifactSha256);
        assert.equal(manifest.runtime_version, host.release.version);
        save(join(artifact, "build-manifest.json"), manifest);
      }
      const preparedConfig = read(join(artifact, "cloud.config.json"));
      assert.equal(preparedConfig.workbuddy_entry, "conversation");
      opening = preparedConfig.workbuddy_opening;
      assert.equal(existsSync(state), false);
      await start();
      const empty = await local(base + "/readyz");
      assert.equal(empty.status, 503);
      const readiness = await empty.json();
      assert.equal(readiness.ready, false);
      assert.equal(readiness.checks.products.code, "PRODUCTS_NOT_CONFIGURED");
      for (const key of ["storage", "identity", "policy"])
        assert.equal(readiness.checks[key].ok, true);
      host.deployed.installState = "installed";
      if (managed) platform.installed();
      if (managed && !receiptAfterDevice) {
        await recordInstallation(host, reservedRef);
        await scanner.waiting();
        assert.equal(counts().device,0);
        console.log("PASS no early authorization before signed device enrollment");
        firstReceipt.resolve(true);
      }
      if (installedReport) installedReport.empty_store_before_first_listing = true;
    } catch (error) {
      firstReceipt?.resolve(false);
      startupFailure = error;
      throw error;
    }
    console.log(
      "PASS real Runtime started with empty persistent data and host-prepared credentials",
    );
    host.app.newStore = false;
    if (process.argv.includes("--lost-deployment")) {
      responseLost = true;
      throw Error("simulated publication response loss");
    }
  };
  let output, closed;
  host.providers.startAdapter = ({ desktopDir, privateOwner }) => {
    assert.equal(privateOwner, true);
    if (switched) host.app.accountScope = "sha256:" + "c".repeat(64);
    assert.equal(desktopDir, desktop);
    adapter = spawn(process.execPath, [...args, "finish-opening"], {
      env: { ...env, KIWI_OPENING_LINK_FD: "3",
        ...(simulateOldVersion&&!staleArtifact?{KIWI_FIXTURE_STALE_RUNTIME:"1"}:{}),
        ...(lostFirstReceipt ? {KIWI_FIXTURE_LOSE_FIRST_RECEIPT:"1"} : {}) },
      stdio: ["ignore", "pipe", "ignore", "pipe", "ipc"],
      timeout: 125000,
    });
    if (recheckOwner || changeAtDispatch || revokeAtDispatch || redeployAtDispatch)
      adapter.on("message", (message) => {
        if (message.kind === "kiwi.check") {
          assert.deepEqual(Object.keys(message).sort(), ["kind", "nonce", "stage"]);
          ownerChecks.push(message.stage);
          if (redeployAtDispatch && message.stage === "dispatch" && !priorInstallation) {
            priorInstallation = structuredClone(host.deployed);
            assert.ok(priorInstallation.deploymentId);
            host.deployed.deploymentId = "replacement-same-app-same-build";
            assert.deepEqual({...host.deployed,deploymentId:priorInstallation.deploymentId},priorInstallation);
          }
          if (revokeAtDispatch && message.stage === "dispatch" && !managementLost) {
            managementLost = true;
            platform.setManagement(false);
          }
          // The selected sheet has been parsed. Replace it before the host
          // replies to the last private owner challenge.
          if (changeAtDispatch && message.stage === "dispatch") {
            writeFileSync(
              workbook,
              (multiSheet ? namedWorkbook : singleSheetXlsx)(
                multiSheet ? worksheet : "商品",
                '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名称</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c><c r="C1" t="inlineStr"><is><t>成本</t></is></c></row><row r="8"><c r="A8" t="inlineStr"><is><t>修正收纳盒</t></is></c><c r="B8"><v>18.40</v></c><c r="C8"><v>12.73</v></c></row></sheetData></worksheet>',
              ),
            );
          }
        }
      });
    closed = once(adapter, "close");
    if (!inline) output = createInterface({ input: adapter.stdout })[Symbol.asyncIterator]();
    if (redeployAtReturn && presentations === 0) adapter.once("exit", () => {
      priorInstallation=structuredClone(host.deployed);
      assert.ok(priorInstallation.deploymentId);
      host.deployed.deploymentId="replacement-at-receipt";
      assert.deepEqual({...host.deployed,deploymentId:priorInstallation.deploymentId},priorInstallation);
    });
    if (switchAtReturn && presentations === 0)
      adapter.once("exit", () => { host.app.accountScope = differentAccount; });
    return adapter;
  };
  const next = async () => {
    const line = await output.next();
    assert.ok(!line.done);
    assertPrivateValuesAbsent(line.value);
    assert.doesNotMatch(line.value, /authorization_url|https?:|oauth\/authorize/);
    return JSON.parse(line.value);
  };
  const lookupDeployment = host.providers.verifiedDeployment;
  host.providers.verifiedDeployment = async () => {
    if (startupFailure) throw Error("Local deployment failed");
    return lookupDeployment();
  };
  const interrupted = process.argv.includes("--interrupt-before-authorization");
  const verify = host.providers.verifiedDeployment;
  if (interrupted)
    host.providers.verifiedDeployment = async () => {
      throw Error("receipt unavailable");
    };
  const correctBeforeDeployment = process.argv.includes("--correct-before-deployment");
  const approvals = [];
  if (correctBeforeDeployment) {
    assert.equal(onlyStore, false);
    const original = join(root, "private-local-old.xlsx");
    writeFileSync(
      original,
      singleSheetXlsx(
        "商品",
        '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名称</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c></row><row r="8"><c r="A8" t="inlineStr"><is><t>旧商品已撤回</t></is></c><c r="B8"><v>91.50</v></c></row></sheetData></worksheet>',
      ),
    );
    const authorize = host.providers.authorizePublication;
    host.providers.authorizePublication = async (request) => {
      assert.equal(request.publishFirstWorkbook, true);
      assertPrivateValuesAbsent(JSON.stringify(request));
      approvals.push(request.digest);
      if (approvals.length === 1) writeFileSync(original, "changed during approval");
      return authorize(request);
    };
    assert.deepEqual(await host.open().openStore({ storeName: shop, workbook: original }), {
      status: "blocked",
      code: "FILE_CHANGED",
    });
    assert.equal(host.publications.length, 0);
    assert.equal(credentialStores, 1);
    assert.equal(presentations, 0);
    assert.equal(
      (await host.open().openStore({ storeName: shop, workbook })).code,
      "INSTALLATION_MISMATCH",
    );
    rmSync(original);
    assert.deepEqual(await host.open().cancelFirstWorkbook(), {
      status: "cancelled",
      uploaded: false,
      deployment_submitted: false,
    });
    assert.equal(existsSync(join(desktop, "first-excel.enc")), false);
    assert.equal((await host.open().resumeStore()).code, "NO_SUBMITTED_OPENING");
    assert.deepEqual(counts(), { device: 0, binding: 0, card: 0, listing: 0 });
    assert.equal(approvals.length, 1);
    console.log("PASS withdrawn before deployment without the old workbook");
  }
  if (multiSheet) {
    assert.ok(!onlyStore && !correctBeforeDeployment);
    const ambiguous = await host.open().openStore({ storeName: shop, workbook });
    assert.equal(ambiguous.code, managed ? "CHECK_ORIGINAL_OPENING" : "WORKSHEET_REQUIRED");
    if (!managed) assert.equal(ambiguous.uploaded, false);
    assert.equal(host.publications.length, 0);
    assert.equal(credentialStores, 0);
    assert.doesNotMatch(JSON.stringify(ambiguous), /私有采购|禁止上传|春季|private-local/);
  }
  // The trusted host owns stdout in this mode. The simulated person uses
  // the protected consent UI while one openStore call remains outstanding.
  if (lostReservation) {
    // The platform has already allocated and recorded the application. Lose
    // its reply before the original host can write a preparation journal.
    prepared.resolve(true);
    await managedLaunch;
    console.log("PASS original reservation host exited before receiving any application reply");
    assert.equal(reservations, 1);
    assert.equal(existsSync(join(host.privateDir, "opening")), false);
    assert.equal(credentialStores, 0);
    assert.equal(host.publications.length, 0);
    assert.deepEqual(counts(), {device:0,binding:0,card:0,listing:0});
    delete providers.reserveOriginalApplication;
    managedLaunch = host.open().openCatalogStore(requestedStore);
    console.log("PASS lost reservation reply before preparation, new host has no allocation callback");
  } else if (resumePreparation) {
    const authorize = providers.authorizePublication;
    providers.authorizePublication = async ({ digest }) => {
      approvals.push(digest);
      return false;
    };
    prepared.resolve(true);
    assert.deepEqual(await managedLaunch, {status:"blocked", code:"PUBLICATION_NOT_AUTHORIZED"});
    assert.equal(approvals.length, 1);
    const directory = join(host.privateDir,"opening");
    const journal = join(directory,"prepared.json");
    const saved = sha256(readFileSync(journal));
    await interruptPreparation(providers, requestedStore, approvals[0]);
    assert.equal(sha256(readFileSync(journal)), saved);
    assert.equal(existsSync(join(directory,"submitted.json")), false);
    assert.equal(host.publications.length, 0);
    assert.equal(credentialStores, 1);
    assert.equal(presentations, 0);
    assert.deepEqual(counts(), {device:0,binding:0,card:0,listing:0});
    providers.authorizePublication = async (request) => {
      assert.equal(sha256(readFileSync(journal)), saved);
      approvals.push(request.digest);
      return authorize(request);
    };
    delete providers.reserveOriginalApplication;
    managedLaunch = host.open().openCatalogStore(requestedStore);
    console.log("PASS prepared host exited under lease without submission; rechecking original application");
  } else if (managed) prepared.resolve(true);
  if (lostCustody) {
    assert.deepEqual(await managedLaunch, { status: "blocked", code: "OWNER_CUSTODY_REQUIRED" });
    assert.equal(credentialStores, 1);
    assert.ok(originalBuffer.every(byte => byte === 0));
    const dir = join(host.privateDir, "opening");
    const pending = join(dir, "custody-pending.json"), ready = join(dir, "prepared.json");
    const journal = readFileSync(pending);
    assert.ok(!journal.includes(ownerPassword) && !journal.includes(vaultReceipt.preparationRef));
    assert.equal(existsSync(ready), false);
    assert.equal(host.publications.length + presentations, 0);
    delete providers.reserveOriginalApplication;
    // The separate worker has no password, no credential writer and no
    // submission capability. Interrupt it at the platform approval boundary.
    await interruptPreparation(providers, requestedStore, credentialTarget.digest, await providers.readCredentialReceipt());
    assert.equal(existsSync(pending), false);
    assert.deepEqual(readFileSync(ready), journal);
    assert.equal(existsSync(join(dir, "submitted.json")), false);
    assert.deepEqual(counts(), { device: 0, binding: 0, card: 0, listing: 0 });
    assert.equal(credentialStores, 1);
    assert.equal(host.publications.length + presentations, 0);
    if (directoryConflict) {
      // Only the simulated platform adds and resolves the second marker.
      const authorize = providers.authorizePublication;
      const original = readFileSync(host.marker);
      const other = join(host.workspace, ".wbapp_second.genie");
      const marker = "appId: wbapp_second\nlocalDir: ./publish/\n";
      const initialFiles = readdirSync(host.target).sort();
      const before = initialFiles.map(name => sha256(readFileSync(join(host.target, name))));
      providers.authorizePublication = async request => {
        assert.equal(await authorize(request), true);
        writeFileSync(other, marker, { flag: "wx", mode: 0o600 });
        return true;
      };
      const held = await host.open().openCatalogStore(requestedStore);
      assert.deepEqual(held, { status: "blocked", code: "TARGET_DIRECTORY_CONFLICT" });
      assert.equal(existsSync(join(dir, "submitted.json")), false);
      assert.equal(host.publications.length + presentations, 0);
      assert.deepEqual(counts(), { device: 0, binding: 0, card: 0, listing: 0 });
      assert.deepEqual(readFileSync(ready), journal);
      assert.deepEqual(readFileSync(host.marker), original);
      assert.equal(readFileSync(other, "utf8"), marker);
      assert.deepEqual(readdirSync(host.target).sort(), initialFiles);
      assert.deepEqual(initialFiles.map(name => sha256(readFileSync(join(host.target, name)))), before);
      renameSync(other, join(root, "simulated-platform-removed-binding"));
      providers.authorizePublication = authorize;
      console.log("PASS conflicting directory after platform approval held submission, both markers and placeholder unchanged");
    }
    if (interruptPublication) {
      const authorize = providers.authorizePublication;
      const verify = providers.verifiedApplication;
      const original = readFileSync(workbook);
      providers.authorizePublication = async request => {
        assert.equal(request.digest, credentialTarget.digest);
        assert.equal(await authorize(request), true);
        platformReviews++;
        if (platformReviews === 1) vaultUnavailable = true;
        return true;
      };
      providers.verifiedApplication = async () => {
        const application = await verify();
        if (platformReviews === 2 && !changedAtFinalRead) {
          changedAtFinalRead = true;
          writeFileSync(workbook, sampleWorkbook("39.90"));
        }
        return application;
      };
      for (const code of ["OWNER_CUSTODY_REQUIRED", "FILE_CHANGED"]) {
        const result = await host.open().openCatalogStore(requestedStore);
        assert.deepEqual(result, { status: "blocked", code });
        assert.equal(existsSync(join(dir, "submitted.json")), false);
        assert.deepEqual(readFileSync(ready), journal);
        assert.equal(host.publications.length + presentations, 0);
        assert.deepEqual(counts(), { device: 0, binding: 0, card: 0, listing: 0 });
        vaultUnavailable = false;
      }
      assert.ok(changedAtFinalRead);
      assert.equal(platformReviews, 2);
      assert.notEqual(sha256(readFileSync(workbook)), confirmed.batch.digest);
      writeFileSync(workbook, original);
      console.log("PASS unavailable vault after approval and changed workbook during final account lookup held both submissions");
    }
    managedLaunch = host.open().openCatalogStore(requestedStore);
    console.log("PASS lost vault reply recovered by receipt alone, separate host exited before publication approval");
  }
  const launch = managedLaunch ?? (reservation ? reservation.openReservedStore() : host.open().openStore({
    storeName: shop, ...(onlyStore ? {} : { workbook }), ...(multiSheet ? { worksheet } : {}),
  }));
  let opened;
  if (inline) {
    let returned = false;
    launch.then(() => { returned = true; });
    await later(() => returned || !!ownerRequest || !!startupFailure, 90000);
    if (startupFailure) throw startupFailure;
    assert.equal(returned, false);
    assert.equal(output, undefined);
  } else opened = await launch;
  if (lostCustody) {
    assert.equal(credentialStores, 1);
    assert.equal(vaultReads, (interruptPublication ? 7 : 3) + (directoryConflict ? 2 : 0));
    if (interruptPublication) assert.equal(platformReviews, 3);
    assert.equal(openingPosts, 1);
    assert.equal(reservations, 1);
    assert.equal(reviewCount, 1);
    assert.deepEqual(host.publications, [credentialTarget.digest]);
    console.log("PASS custody receipt reread, one vault write and one submission of the original program");
  }
  if (lostReservation) {
    assert.equal(reservations, 1);
    assert.equal(openingPosts, 1);
    assert.equal(reviewCount, 1);
    assert.equal(credentialStores, 1);
    assert.equal(host.publications.length, 1);
    console.log("PASS verified original allocation recovered with one reservation, consent, preparation and submission");
  }
  if (resumePreparation) {
    assert.equal(credentialStores, 1);
    assert.equal(reviewCount, 1);
    assert.equal(host.publications.length, 1);
    assert.deepEqual(approvals, [host.publications[0], host.publications[0]]);
    console.log("PASS original preparation resumed with fresh platform approval and a single submission");
  }
  if (correctBeforeDeployment) {
    assert.equal(credentialStores, 1);
    assert.deepEqual(approvals, [host.publications[0], host.publications[0]]);
    assert.equal(host.publications.length, 1);
  }
  if (startupFailure) throw startupFailure;
  assert.equal(responseLost, process.argv.includes("--lost-deployment"));
  if (interrupted) {
    assert.deepEqual(opened, { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
    assert.equal(adapter, undefined);
    assert.equal(host.publications.length, 1);
    host.providers.verifiedDeployment = verify;
    // The original caller and its file handle are gone. No allocation,
    // new credential, path, name or publication is available during recovery.
    const forbidden = async () => {
      throw Error("must not repeat");
    };
    host.providers.verifiedRelease = forbidden;
    host.providers.storeCredential = forbidden;
    host.providers.authorizePublication = forbidden;
    host.providers.publishOriginal = forbidden;
    opened = await host.open().resumeStore();
  }
  if (switched || missingUI) {
    assert.deepEqual(opened, { status: "blocked", code: "PRIVATE_OWNER_REQUIRED" });
    assert.equal(presentations, switched ? 0 : 1);
    assert.equal(ownerRequest, undefined);
    assert.deepEqual(await next(), { status: "blocked", code: "PRIVATE_OWNER_REQUIRED" });
    assert.equal((await Promise.race([closed, delay(5000, [], { ref: false })]))[0], 2);
    const wrongAccount = host.app.accountScope;
    host.app.accountScope = "sha256:" + "0".repeat(64);
    assert.equal((await host.open().resumeStore()).code, "INSTALLATION_MISMATCH");
    host.app.accountScope = wrongAccount;
    assert.equal(existsSync(join(desktop, "token.enc")), false);
    assert.equal(existsSync(join(desktop, "binding.json")), false);
    assert.equal(counts().listing, 0);
    console.log(
      JSON.stringify({
        result: "PASS",
        one_call: true,
        owner_switched: switched,
        ui_unavailable: missingUI,
        presentations,
        authorization_saved: false,
        listing: 0,
      }),
    );
    return;
  }
  if (!inline) assert.deepEqual(opened, { status: "handed_off" });
  assert.deepEqual(await host.open().resumeStore(), { status: "opening_in_progress" });
  assert.equal(presentations, 1);
  assert.deepEqual(starts.slice(-2), ["/livez=200", "/readyz=503"]);
  if(staleRuntime){
    assert.ok(!recheckOwner&&!inline&&!onlyStore&&!denied);
    const prior=ownerRequest;
    await consent(prior,false,false,()=>{});
    assert.deepEqual(await next(),{status:"blocked",code:"OPENING_RUNTIME_MISMATCH"});
    assert.equal((await closed)[0],2);
    for(const f of ["binding.json","token.enc","recent-excel.enc"])assert.equal(existsSync(join(desktop,f)),false);
    assert.equal(existsSync(join(desktop,"first-excel.enc")),true);
    assert.equal(counts().listing,0);
    assert.equal(host.publications.length,1);
    if (staleArtifact) {
      await stop();
      for (const entry of ["app/cloud/main.js", "build-manifest.json"])
        cpSync(join(host.target, entry), join(artifact, entry));
      await start();
    }
    simulateOldVersion=false;
    assert.deepEqual(await host.open().resumeStore(),{status:"handed_off"});
    assert.equal(presentations,2);
    assert.deepEqual(ownerRequest.target,prior.target);
    assert.notEqual(ownerRequest.authorizationUrl,prior.authorizationUrl);
    console.log(staleArtifact ? "PASS same-version alternative build held, original workbook retained" :
      "PASS stale running version held, original workbook retained, no resubmission");
  }
  if (recheckOwner) {
    assert.equal(onlyStore, false);
    assert.equal(denied, false);
    const prior = ownerRequest;
    await consent(ownerRequest, false, false, () => {
      host.app.accountScope = differentAccount;
    });
    assert.deepEqual(await next(), { status: "blocked", code: "OWNER_CONTEXT_UNVERIFIED" });
    assert.equal((await closed)[0], 2);
    assert.deepEqual(ownerChecks, ["bind"]);
    for (const file of ["binding.json", "token.enc", "recent-excel.enc"])
      assert.equal(existsSync(join(desktop, file)), false);
    assert.equal(existsSync(join(desktop, "first-excel.enc")), true);
    assert.equal(counts().listing, 0);
    assert.equal((await host.open().resumeStore()).code, "INSTALLATION_MISMATCH");
    host.app.accountScope = originalAccount;
    assert.deepEqual(await host.open().resumeStore(), { status: "handed_off" });
    assert.equal(presentations, 2);
    assert.deepEqual(ownerRequest.target, prior.target);
    assert.notEqual(ownerRequest.authorizationUrl, prior.authorizationUrl);
    console.log(
      "PASS changed account at callback: no credentials saved, original deployment reused",
    );
  }
  const beforeDenial = browserOwner && denied
    ? await ownerAccount.protectedRequest("GET", "/v1/accounts/store-openings/"+confirmed.opening_id)
    : undefined;
  await consent(ownerRequest, onlyStore, denied);
  if (recheckOwner) host.app.accountScope = differentAccount;
  if (denied) {
    assert.deepEqual(await (inline ? launch : next()), { status: "blocked", code: "AUTHORIZATION_DENIED" });
    assert.equal((await closed)[0], 2);
    for (const file of ["first-excel.enc", "token.enc", "binding.json"])
      assert.equal(existsSync(join(desktop, file)), false);
    assert.equal(counts().listing, 0);
    if (retryStore) {
      const prior = ownerRequest;
      assert.deepEqual(await host.open().resumeStore(), {
        status: "blocked",
        code: "SELECTION_NOT_ACTIVE",
        next_action: "resume_store_only",
      });
      assert.equal(presentations, 1);
      onlyStore = true;
      writeFileSync(workbook, "file no longer available");
      assert.deepEqual(await host.open().resumeStoreOnly(), { status: "handed_off" });
      assert.equal(presentations, 2);
      assert.notEqual(ownerRequest.authorizationUrl, prior.authorizationUrl);
      assert.equal(ownerRequest.publishFirstWorkbook, false);
      assert.deepEqual(ownerRequest.target, prior.target);
      await consent(ownerRequest, true, false);
    } else {
      let retained, afterDenial;
      if (browserOwner) {
        const path = "/v1/accounts/store-openings/" + confirmed.opening_id;
        const current = await ownerAccount.protectedRequest("GET", path);
        assert.equal(current.intent_digest, confirmed.intent_digest);
        assert.equal(current.status, "awaiting_device");
        assert.equal(current.status,beforeDenial.status);
        assert.equal(current.opening_id,beforeDenial.opening_id);
        assert.equal(current.intent_digest,beforeDenial.intent_digest);
        assert.ok(!events.some(e=>e.method==="POST" && e.route.endsWith("/cancel")));
        assert.equal(counts().card,0);
        assert.equal(counts().listing, 0);
        assert.equal(read(join(state, "products.json")).products.length, 0);
        const checkWithoutDesktop = async (expected) => {
          const before = events.length;
          const status = await host.open().checkOriginalOpening();
          assert.equal(status.status,"checked");
          assert.equal(status.scope,"catalog_opening");
          assert.equal(status.opening_status,expected);
          assert.deepEqual(events.slice(before).map(e=>[e.method,e.route]),[["GET",path]]);
          assert.doesNotMatch(JSON.stringify(status),/opn_|mkt_|merchant_id|intent_digest|https?:|sha256:|token|credential/);
          assert.equal(presentations,1);
          assert.equal(host.publications.length,1);
          assert.equal(credentialStores,1);
          for (const file of ["first-excel.enc","token.enc","binding.json","recent-excel.enc"])
            assert.equal(existsSync(join(desktop,file)),false);
        };
        retained = current.status;
        await checkWithoutDesktop(retained);
        console.log("PASS browser denial left the original Catalog approval pending with no withdrawal or product writes");
        if (withdrawAfterDenial) {
          const {reviewInBrowser} = await import("./fixtures/opening-review.mjs");
          const choice = await reviewInBrowser({python, catalogRepo, root, view:current, account:ownerAccount});
          assert.equal(choice.opening_id, current.opening_id);
          assert.equal(choice.intent_digest, current.intent_digest);
          assert.equal(choice.status,"canceled");
        } else if (continueAfterDenial) {
          // The independent Catalog worker has its own explicit approval.
          // It must never acquire desktop credentials or upload this selection.
          await later(()=>counts().device===1, 22000);
          await stop();
          await start();
          await scanner.recover(async()=>{
            const snapshot=await ownerAccount.protectedRequest("GET",path);
            assert.equal(snapshot.status,"awaiting_device");
            assert.equal(snapshot.opening_id,current.opening_id);
            assert.equal(counts().listing,0);
          });
          await later(()=>read(join(state,"merchant-enrollments.json")).sessions.some(s=>s.status==="published"));
          assert.deepEqual(controlCheck,{receipt_reads:2,signatures:1,denied_before_notice:false});
        }
        await stop();
        if (installedReport) assert.equal(installedReport.starts, installedReport.shutdowns);
        const finalView = await ownerAccount.protectedRequest("GET",path);
        assert.equal(finalView.intent_digest, current.intent_digest);
        assert.equal(finalView.opening_id, current.opening_id);
        assert.equal(finalView.status, withdrawAfterDenial ? "canceled" : continueAfterDenial ? "published" : retained);
        await checkWithoutDesktop(finalView.status);
        const withdrawalRequests=events.filter(e=>e.method==="POST" && e.route===path+"/cancel").length;
        assert.equal(withdrawalRequests,Number(withdrawAfterDenial));
        assert.equal(events.filter(e=>e.method==="POST" && e.route===path+"/confirm").length,1);
        assert.equal(counts().card,Number(continueAfterDenial));
        assert.equal(counts().binding,Number(continueAfterDenial));
        assert.equal(counts().listing,0);
        assert.equal(read(join(state,"products.json")).products.length,0);
        for (const f of ["first-excel.enc","token.enc","binding.json","recent-excel.enc"])
          assert.equal(existsSync(join(desktop,f)),false);
        const directory = await ownerAccount.lookup();
        assert.equal(directory.catalog_store_state,withdrawAfterDenial ? "history" : continueAfterDenial ? "recoverable" : "pending");
        assert.equal(directory.card.published,continueAfterDenial);
        afterDenial={readonly_original_checks:2,after_denial:retained, catalog_opening:finalView.status, original_request_retained:true,
          withdrawal_requests:withdrawalRequests, card_requests:counts().card, local_products:0, directory:directory.catalog_store_state,
          retained_token_binding_or_selection:false};
      }
      console.log(
        JSON.stringify({
          result: "PASS",
          one_call: true,
          owner_denied: true,
          ...afterDenial,
          ...(browserOwner ? {browser_review:browserReview, browser_owner:browserOwnerDecision, protected_reviews:reviewCount} : {}),
          ...(inline ? { inline_receipt: true } : {}),
          authorization_saved: false,
          listing: 0,
          presentations,
        }),
      );
      return;
    }
  }
  if (withdraw) {
    assert.equal(existsSync(join(desktop, "binding.json")), true);
    assert.deepEqual(await host.open().cancelFirstWorkbook(), {
      status: "cancelled",
      uploaded: false,
    });
    assert.equal((await host.open().cancelFirstWorkbook()).code, "SELECTION_NOT_ACTIVE");
    assert.equal(existsSync(join(desktop, "token.enc")), true);
    assert.equal(existsSync(join(desktop, "first-excel.enc")), false);
  }
  assert.equal(counts().listing, 0);
  console.log("PASS first owner authorization happened before automatic binding");
  const replaced = process.argv.includes("--replace-file");
  if (replaced)
    writeFileSync(workbook, singleSheetXlsx("另一份", "<worksheet><sheetData/></worksheet>"));
  await later(() => managed ? counts().device > 0 : !!device, 22000);
  if (managed) {
    assert.equal(device, undefined);
    assert.equal(observedCard, undefined);
    assert.equal(counts().device, 1);
  }
  if (process.argv.includes("--cold-start")) assert.ok(selfReads >= 2);
  assert.equal(counts().binding, 0);
  if (process.argv.includes("--restart")) {
    await stop();
    await start();
    console.log("PASS restarted an unactivated store");
  }
  const queryOriginal = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [...args, "store"], {env, timeout:30000});
    assertPrivateValuesAbsent(stdout);
    const summary = JSON.parse(stdout);
    assert.equal(summary.card_verified, false);
    assert.equal(summary.publication, undefined);
    return summary;
  };
  if (cancelBeforePublish) {
    const pending = await queryOriginal();
    assert.equal(pending.code, "CHECK_ACTIVATION");
    assert.equal(pending.opening_decision, "pending");
    assert.deepEqual(counts(), {device:1, binding:0, card:0, listing:0});
  }
  if (managed) {
    if (receiptAfterDevice) await recordInstallation(host,reservedRef);
    workerReport = await scanner.recover(async () => {
      const snapshot = await ownerAccount.protectedRequest("GET", "/v1/accounts/store-openings/" + confirmed.opening_id);
      assert.equal(snapshot.status, "awaiting_device");
      if (loseSignature) assert.equal(snapshot.signing_pending, true);
      assert.equal(counts().binding,0);
      assert.equal(counts().listing,0);
    });
    if (restartSigner) console.log("PASS independent signer replayed committed result after process replacement");
    if (loseSignature) console.log("PASS identical proposal after losing the signed reply and restarting the worker");
    console.log("PASS private worker resumed after signer outage and restart, exactly one external signature");
  } else grant();
  if (cancelBeforePublish) {
    await later(() => canceled && events.some((event) => event.route.endsWith("/publish") && event.status >= 400));
    const checkHeld = async (outcome, lost = false) => {
      if (lost && inline) {
        assert.deepEqual(outcome, {status:"unverified", code:"CHECK_ORIGINAL_STORE"});
        assert.equal((await closed)[0], 0);
        return;
      }
      assert.equal(outcome.status, "connected");
      assert.equal(outcome.code, lost ? "CHECK_ACTIVATION" : "OPENING_CANCELED");
      assert.equal(outcome.opening_decision, lost ? undefined : "canceled");
      assert.equal(outcome.card_verified, false);
      assert.equal(outcome.publication, undefined);
      assert.equal((await closed)[0], 0);
    };
    await checkHeld(await (inline ? launch : next()), loseDecision);
    assert.equal(decisionLost, loseDecision);
    await stop();
    decisionRestored = true;
    await start();
    const beforeRead = counts();
    const recovered = await queryOriginal();
    assert.equal(recovered.code, "OPENING_CANCELED");
    assert.equal(recovered.opening_decision, "canceled");
    assert.deepEqual(counts(), beforeRead);
    const replay = await host.open().resumeStore();
    if (!inline) assert.deepEqual(replay, { status: "handed_off" });
    await checkHeld(inline ? replay : await next());
    assert.equal(presentations, 1);
    await checkCancellation(true);
    assert.equal(counts().device, 1);
    assert.equal(counts().listing, 0);
    assert.equal(host.publications.length, 1);
    assert.equal(existsSync(join(desktop, "recent-excel.enc")), false);
    assert.equal(existsSync(join(desktop, "first-excel.enc")), true);
    assert.equal(read(join(state, "products.json")).products.length, 0);
    // Drain the final restart before certifying withdrawal. A late write
    // must fail the rehearsal, even if the desktop already saw "canceled".
    await stop();
    if (installedReport) assert.equal(installedReport.starts, installedReport.shutdowns);
    assert.deepEqual(counts(), beforeRead);
    assert.equal(read(join(state, "products.json")).products.length, 0);
    if (managed) {
      const original = await ownerAccount.protectedRequest("GET", "/v1/accounts/store-openings/" + confirmed.opening_id);
      assert.equal(original.status, "canceled");
      assert.equal(original.control_review_required, undefined);
      assert.equal(original.intent_digest, confirmed.intent_digest);
      assert.equal(reviewCount, 1);
      assert.equal(events.filter(e => e.route === "/v1/accounts/store-openings" && e.method === "POST").length, 1);
      const directory = await ownerAccount.lookup();
      assert.equal(directory.catalog_store_state, "history");
      assert.equal(directory.card.binding_ref, undefined);
      directoryOnly(directory);
    } else if (process.argv.includes("--find-store")) directoryOnly(await ownerAccount.lookup());
    if (holdBeforePublish) assert.equal(holdVerified,true);
    if (managed) assert.deepEqual(controlCheck,{receipt_reads:delayedLoss?1:0,signatures:0,denied_before_notice:delayedLoss});
    console.log(JSON.stringify({result:"PASS",directory_checks:lookupResults,
      ...(deliveryReport ? {control_delivery:deliveryReport} : {}),
      ...(holdVerified ? {signed_control_loss:true, owner_review_flag_cleared_after_withdrawal:true, held_before_owner_action:true, first_publication_blocked:true} : {}),
      canceled_before_publish:true, draft_preserved:true, resume_held:true,
      ...(managed ? {original_cancellation_after_stop:true, directory_after_stop:"history"} : {}),
      ...(archiveReport ? {installed_runtime:installedReport} : {}),
      ...(managed ? {publication_control:controlCheck,worker:workerReport, platform:platform.report(), independent_installation:true, device_first:receiptAfterDevice, protected_reviews:reviewCount,
        no_captured_device:true, review_process_restarted:resumeReview} : {}),
      published:false, restarted:true, store_products:0, decision_lost:decisionLost,
      original_decision_recovered:true, readonly_pending:true, readonly_canceled:true, ...counts()}));
    return;
  }
  await later(
    () =>
      counts().card === 1 &&
      read(join(state, "merchant-enrollments.json")).sessions.some((s) => s.status === "published"),
  );
  console.log("PASS real challenge, enrollment, binding and card publication");
  if (managed) {
    const status = await ownerAccount.protectedRequest("GET", "/v1/accounts/store-openings/" + confirmed.opening_id);
    assert.equal(status.status,"published");
    assert.deepEqual(controlCheck,{receipt_reads:controlOutage?3:2,signatures:1,denied_before_notice:false});
    if (controlOutage) {
      assert.equal(resumedActivation,true);
      assert.deepEqual(counts(),{device:1,binding:1,card:1,listing:0});
    }
    console.log("PASS live installation control signed exactly one first publication challenge");
    assert.equal(status.intent_digest, confirmed.intent_digest);
    assert.equal(reviewCount,1);
    assert.equal(events.filter(e => e.route === "/v1/accounts/store-openings" && e.method === "POST").length, 1);
  }
  if (recheckOwner) {
    const stopped = await next();
    assert.equal((await closed)[0], 0);
    assert.equal(stopped.status, "connected");
    assert.deepEqual(stopped.publication, { status: "blocked", code: "OWNER_CONTEXT_UNVERIFIED" });
    assert.deepEqual(ownerChecks, ["bind", "bind", "dispatch"]);
    assert.equal(existsSync(join(desktop, "recent-excel.enc")), false);
    assert.equal(existsSync(join(desktop, "first-excel.enc")), true);
    assert.equal(read(join(state, "products.json")).products.length, 0);
    assert.equal(counts().listing, 0);
    assert.equal((await host.open().resumeStore()).code, "INSTALLATION_MISMATCH");
    host.app.accountScope = originalAccount;
    assert.deepEqual(await host.open().resumeStore(), { status: "handed_off" });
    assert.equal(presentations, 2);
    assert.equal(host.publications.length, 1);
    assert.equal(credentialStores, 1);
    console.log("PASS changed account before dispatch: no file sent, resumed on original account");
  }
  let result = await (inline ? launch : next());
  assert.equal((await closed)[0], 0);
  if (redeployAtDispatch) {
    assert.ok(priorInstallation);
    assert.deepEqual(ownerChecks,["bind","dispatch"]);
    assert.deepEqual(result,{status:"unverified",code:"CHECK_ORIGINAL_OPENING"});
    const unchanged=()=>{
      assert.equal(existsSync(join(desktop,"first-excel.enc")),true);
      assert.equal(existsSync(join(desktop,"recent-excel.enc")),false);
      assert.equal(read(join(state,"products.json")).products.length,0);
      assert.equal(counts().listing,0);
      assert.equal(credentialStores,1);
      assert.equal(host.publications.length,1);
    };
    unchanged();
    // The new host sees the replacement from its first read. Only Catalog
    // still has the trusted original deployment, not this process's memory.
    const held = await host.open().resumeStore();
    assert.notEqual(held.publication?.status,"succeeded");
    assert.ok(held.status==="blocked" || held.status==="unverified" ||
      held.publication?.status==="blocked", "changed deployment must be held");
    unchanged();
    console.log("PASS replacement deployment with unchanged URL and bytes held across a fresh host");
    Object.assign(host.deployed,priorInstallation);
    result = await host.open().resumeStore();
    assert.equal(result.publication?.status,"succeeded");
    assert.equal(counts().listing,1);
    assert.equal(credentialStores,1);
    assert.equal(presentations,1);
    assert.equal(host.publications.length,1);
    console.log("PASS restored original deployment consumed only the original selection");
  }
  if (revokeAtDispatch) {
    assert.equal(managementLost,true);
    assert.deepEqual(ownerChecks,["bind","dispatch"]);
    assert.deepEqual(result,{status:"unverified",code:"CHECK_ORIGINAL_OPENING"});
    assert.equal(existsSync(join(desktop,"first-excel.enc")),true);
    assert.equal(existsSync(join(desktop,"recent-excel.enc")),false);
    assert.equal(counts().listing,0);
    assert.equal(read(join(state,"products.json")).products.length,0);
    assert.deepEqual(await host.open().resumeStore(),{status:"blocked",code:"CHECK_ORIGINAL_OPENING"});
    assert.equal(counts().listing,0);
    console.log("PASS fresh management denial held the original worksheet before dispatch and on retry");
    platform.setManagement(true);
    result = await host.open().resumeStore();
    assert.equal(result.publication?.status,"succeeded");
    assert.equal(credentialStores,1);
    assert.equal(presentations,1);
    assert.equal(host.publications.length,1);
    assert.equal(counts().listing,1);
    console.log("PASS management restored on original app, same selection published once");
  }
  if (redeployAtReturn) {
    assert.ok(priorInstallation);
    assert.deepEqual(result,{status:"unverified",code:"CHECK_ORIGINAL_OPENING"});
    assert.equal(counts().listing,1);
    const retry=await host.open().resumeStore();
    assert.deepEqual(retry,{status:"unverified",code:"CHECK_ORIGINAL_OPENING"});
    assert.equal(counts().listing,1);
    console.log("PASS same-byte replacement received no receipt before or after host restart");
    Object.assign(host.deployed,priorInstallation);
    result = await host.open().resumeStore();
    assert.equal(result.publication?.local_replay,true);
    assert.equal(counts().listing,1);
    assert.equal(presentations,1);
    assert.equal(host.publications.length,1);
    console.log("PASS original deployment recovered the previously submitted receipt without another publication");
  }
  if (switchAtReturn) {
    assert.deepEqual(result, {status:"unverified",code:"CHECK_ORIGINAL_OPENING"});
    assert.deepEqual(counts(), { device:1, binding:1, card:1, listing:1 });
    host.app.accountScope = originalAccount;
    result = await host.open().resumeStore();
    assert.equal(result.publication?.local_replay,true);
    assert.equal(presentations,1);
  }
  if (inline) {
    assertPrivateValuesAbsent(JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /https?:|operation|retry_ref|binding_id|store_name|商品名称|春季|worksheet|token/);
  }
  // 只开店（未选择首批商品）只申请 merchant:read：名片核实后状态是 connected，
  // 未申请上架并非开店失败。excel_authorized 在下方 onlyStore 分支单独断言。
  assert.equal(result.status, "connected");
  assert.equal(result.card_verified, true);
  assert.equal(host.publications.length, 1);
  assert.ok(!events.some((e) => e.route.includes("/accounts/enrollments/")));
  if (withdraw) {
    assert.deepEqual(result.publication, { status: "blocked", code: "SELECTION_NOT_ACTIVE" });
    assert.deepEqual(await host.open().resumeStoreOnly(), { status: "handed_off" });
    const resumed = await next();
    assert.equal((await closed)[0], 0);
    assert.equal(presentations, 1);
    assert.equal(resumed.card_verified, true);
    assert.equal(resumed.local_products, 0);
    assert.equal(resumed.publication, undefined);
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 0 });
    console.log(
      JSON.stringify({
        result: "PASS",
        one_call: true,
        withdrawn_while_waiting: true,
        authorization_preserved: true,
        card_verified: true,
        deployments: host.publications.length,
        presentations,
        ...counts(),
      }),
    );
    return;
  }
  if (onlyStore) {
    assert.equal(result.publication, undefined);
    assert.equal(result.excel_authorized, false);
    assert.equal(result.local_products, 0);
    assert.equal(result.entry_source, "new_store");
    assert.equal(existsSync(join(desktop, "first-excel.enc")), false);
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 0 });
    if (process.argv.includes("--chat-product")) return verifySingleLaunch();
    if (rowRetry) {
      const row = (n, values) =>
        '<row r="' +
        n +
        '">' +
        values
          .map(
            (v, i) =>
              '<c r="' +
              String.fromCharCode(65 + i) +
              n +
              '" t="inlineStr"><is><t>' +
              v +
              "</t></is></c>",
          )
          .join("") +
        "</row>";
      writeFileSync(
        workbook,
        singleSheetXlsx(
          "商品",
          "<worksheet><sheetData>" +
            row(1, ["商品编号", "商品名", "价格", "成本"]) +
            [3, 7, 12].map((n) => row(n, ["SKU" + n, "模拟商品" + n, "29.90", "12.73"])).join("") +
            "</sheetData></worksheet>",
        ),
      );
      const call = async (argv, body, expected = 0) => {
        const child = spawn(process.execPath, [...args, ...argv], {
          env,
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 60000,
        });
        const closed = once(child, "close");
        child.stdin.end(body ? JSON.stringify(body) : "");
        let stdout = "";
        for await (const chunk of child.stdout) stdout += chunk;
        assertPrivateValuesAbsent(stdout);
        const result = JSON.parse(stdout);
        console.log(argv[0], result.status, result.code ?? "");
        assert.equal((await closed)[0], expected);
        return result;
      };
      const first = await call(["publish-excel", "--file", workbook], undefined, 2);
      assert.deepEqual(
        first.rows.map((r) => [r.row, r.status]),
        [
          [3, "succeeded"],
          [7, "failed"],
          [12, "pending"],
        ],
      );
      const table = readFileSync(join(state, "products.json"));
      rmSync(workbook);
      await stop();
      await start();
      const searches = () =>
        events.filter((e) => e.method === "GET" && e.route === "/v1/listings/search").length;
      assert.equal(first.rows[0].visibility, "found");
      assert.equal(first.rows[1].visibility, undefined);
      assert.equal(first.rows[2].visibility, undefined);
      const priorSearch = searches();
      const history = await call(["excel-receipt", "--last"]);
      assert.equal(history.visibility_checked_at, undefined);
      assert.equal(searches(), priorSearch);
      assert.equal(history.historical, true);
      assert.equal(history.operation, first.operation);
      assert.match(history.retry_ref, /^[a-f0-9]{64}$/);
      const retry = { operation: history.operation, retry_ref: history.retry_ref, rows: [7] };
      const refused = await call(["retry-excel"], { ...retry, rows: [3, 7, 12] }, 2);
      assert.equal(refused.code, "ONLY_FAILED_ROWS");
      assert.equal(attempts.length, 3);
      const result = await call(["retry-excel"], retry);
      assert.equal(result.operation, first.operation);
      assert.deepEqual(result.retried_rows, [7]);
      assert.deepEqual(
        result.rows.map((r) => [r.row, r.status]),
        [
          [3, "succeeded"],
          [7, "succeeded"],
          [12, "pending"],
        ],
      );
      assert.equal((await call(["retry-excel"], retry, 2)).code, "REVIEW_CURRENT_BATCH");
      const historical = await call(["excel-receipt", "--last"]);
      assert.equal(historical.visibility_checked_at, undefined);
      assert.equal(searches(), priorSearch + 1);
      const final = await call(["excel-receipt", "--last", "--visibility"]);
      assert.equal(searches(), priorSearch + 2);
      assert.equal(final.operation, first.operation);
      assert.deepEqual(final.rows, result.rows);
      assert.deepEqual(final.visibility_counts, { found: 2, not_found: 0, changed: 0, unknown: 0 });
      assert.deepEqual(
        final.rows.map((row) => row.visibility),
        ["found", "found", undefined],
      );
      assert.equal(
        events.filter((e) => e.method === "POST" && e.route.includes("public-inquiry")).length,
        0,
      );
      assert.equal(final.retry_ref, undefined);
      assert.deepEqual(
        attempts.map((a) => a.sku),
        ["SKU3", "SKU7", "SKU12", "SKU7"],
      );
      assert.equal(attempts[1].key, attempts[3].key);
      assert.deepEqual(readFileSync(join(state, "products.json")), table);
      console.log(
        JSON.stringify({
          result: "PASS",
          workbook_removed: true,
          restarted: true,
          sent_rows: [3, 7, 12, 7],
          reused_request_key: true,
          stale_retry_blocked: true,
          visibility_counts: final.visibility_counts,
          visibility_checked_at: final.visibility_checked_at,
          public_searches_per_recheck: 1,
          historical_searches: 0,
          inquiry_sent: false,
          table_unchanged: true,
          published: result.published,
          failed: result.failed,
          pending: result.pending,
          rows: result.rows,
        }),
      );
      return;
    }
    if (useForm) {
      const form = await verifyWorkbookForm({ args, env, workbook, counts, direct });
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [...args, "excel-receipt", "--last"],
        { env, timeout: 30000 },
      );
      const receipt = JSON.parse(stdout);
      assert.equal(receipt.historical, true);
      assert.equal(receipt.rows[0].row, 4);
      assertPrivateValuesAbsent(stdout);
      assert.equal(counts().listing, 1);
      console.log(
        JSON.stringify({ result: "PASS", form, cli_receipt_recovered: true, ...counts() }),
      );
      return;
    }
    console.log(
      JSON.stringify({
        result: "PASS",
        entry_checks: entryChecks,
        one_call: true,
        store_only: true,
        ...(inline ? { inline_receipt: true } : {}),
        ...(retryStore
          ? { resumed_after_denial: true, deployments: host.publications.length }
          : {}),
        private_owner: true,
        presentations,
        card_verified: true,
        ...counts(),
      }),
    );
    return;
  }
  if (changeAtDispatch) {
    assert.deepEqual(ownerChecks, ["bind", "dispatch"]);
    assert.deepEqual(result.publication, { status: "blocked", code: "FILE_CHANGED" });
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 0 });
    assert.equal(read(join(state, "products.json")).products.length, 0);
    for (const f of ["recent-excel.enc", "first-excel.enc"])
      assert.equal(existsSync(join(desktop, f)), false);
    assert.equal((await host.open().resumeStore()).code, "SELECTION_NOT_ACTIVE");
    const binding = readFileSync(join(desktop, "binding.json"));
    await stop();
    await start();
    const run = async (...params) => {
      const { stdout } = await promisify(execFile)(process.execPath, [...args, ...params], {
        env,
        timeout: 35000,
      });
      assertPrivateValuesAbsent(stdout);
      assert.doesNotMatch(stdout, /春季|私有采购|禁止上传|修正收纳盒/);
      return JSON.parse(stdout);
    };
    const store = await run("store");
    assert.equal(store.status, "ready_for_excel");
    assert.equal(store.local_products, 0);
    assert.equal(store.card_verified, true);
    assert.equal(counts().listing, 0);
    // Model a separate explicit instruction to publish the corrected workbook.
    const sent = await run(
      "publish-excel",
      "--file",
      workbook,
      ...(multiSheet ? ["--sheet", worksheet] : []),
      "--authorize-if-needed",
    );
    assert.equal(sent.status, "succeeded");
    assert.equal(sent.published, 1);
    assert.equal(sent.ignored_columns, 1);
    assert.deepEqual(sent.rows, [
      { row: 8, status: "succeeded", action: "added", visibility: "found" },
    ]);
    const products = read(join(state, "products.json")).products;
    assert.equal(products.length, 1);
    assert.equal(products[0].title, "修正收纳盒");
    assert.equal(products[0].price, 18.4);
    assertPrivateValuesAbsent(JSON.stringify(products));
    rmSync(workbook);
    const history = await run("excel-receipt", "--last", "--visibility");
    assert.equal(history.historical, true);
    assert.equal(history.operation, sent.operation);
    assert.deepEqual(history.rows, sent.rows);
    assert.deepEqual(readFileSync(join(desktop, "binding.json")), binding);
    await verifyBuyer(products[0].sku, false, 1840);
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
    assert.equal(presentations, 1);
    assert.equal(credentialStores, 1);
    assert.equal(host.publications.length, 1);
    if (installedReport) {
      await stop();
      assert.equal(installedReport.starts, installedReport.shutdowns);
    }
    console.log(
      JSON.stringify({
        result: "PASS",
        changed_at_dispatch: true,
        blocked: result.publication.code,
        rows_before_new_instruction: 0,
        prior_selection_inactive: true,
        original_binding_preserved: true,
        original_history_absent: true,
        restarted: true,
        deployments: host.publications.length,
        presentations,
        ...counts(),
        corrected_rows: sent.rows,
        history_after_removal: true,
        buyer_price_cny: "18.40",
        ...(installedReport ? { installed_runtime: installedReport } : {}),
      }),
    );
    return;
  }
  if (replaced) {
    assert.deepEqual(result.publication, { status: "blocked", code: "FILE_CHANGED" });
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 0 });
    assert.equal(read(join(state, "products.json")).products.length, 0);
    assert.equal(existsSync(join(desktop, "first-excel.enc")), false);
    console.log(
      JSON.stringify({
        result: "PASS",
        entry_checks: entryChecks,
        one_call: true,
        replaced_file: true,
        private_owner: true,
        presentations,
        code: result.publication.code,
        ...counts(),
      }),
    );
    return;
  }
  assert.equal(result.publication?.status, "succeeded");
  if (lostFirstReceipt) {
    assert.equal(result.publication.historical, true);
    assert.equal(result.publication.replay, true);
    assert.equal(result.publication.local_replay, switchAtReturn ? true : undefined);
  }
  assert.equal((await host.open().cancelFirstWorkbook()).code, "ALREADY_DISPATCHED");
  assert.equal((await host.open().resumeStoreOnly()).code, "ALREADY_DISPATCHED");
  assert.equal(result.publication.published, 1);
  assert.equal(result.publication.ignored_columns, 1);
  if (installedReport) {
    installedReport.public_searches = events.filter(
      (e) => e.method === "GET" && e.route === "/v1/listings/search" && e.status === 200,
    ).length;
    assert.ok(installedReport.public_searches >= 1);
  }
  assert.equal(result.publication.buyer_search?.state, "found");
  assert.equal(result.publication.buyer_search?.row, 4);
  assert.equal(result.publication.rows[0].row, 4);
  // A second host delivery after a full restart must return the first receipt,
  // not another sign-in link and not a second listing request.
  await stop();
  await start();
  const resumedHost = await host.open().resumeStore();
  if (!inline) assert.deepEqual(resumedHost, { status: "handed_off" });
  const replay = inline ? resumedHost : await next();
  assert.deepEqual(starts.slice(-2), ["/livez=200", "/readyz=200"]);
  assert.equal(presentations, recheckOwner||staleRuntime ? 2 : 1);
  assert.equal((await closed)[0], 0);
  if (recheckOwner)
    assert.deepEqual(ownerChecks, ["bind", "bind", "dispatch", "resume", "dispatch", "resume"]);
  assert.deepEqual(replay.publication, { ...result.publication, local_replay: true });
  assert.equal(host.publications.length, 1);
  assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
  const { stdout } = await promisify(execFile)(process.execPath, [...args, "store"], {
    env,
    timeout: 30000,
  });
  const status = JSON.parse(stdout);
  assert.equal(status.entry_mode, "conversation");
  assert.equal(status.entry_source, "new_store");
  assert.equal(status.pilot_status, "off");
  assert.equal(status.local_products, 1);
  assert.equal(status.active_products, 1);
  assert.equal(status.card_verified, true);
  const table = read(join(state, "products.json"));
  assert.equal(table.runtime_owner_id, opening.runtime_owner);
  assert.equal(table.merchant_id, ownerAccount.merchantId);
  assert.equal(table.products.length, 1);
  assert.equal(table.products[0].price, 29.9);
  if (virtualDevices) {
    const {verifyDeviceBrowser}=await import("./fixtures/virtual-devices.mjs");
    await extendOwner("activity","merchant:activity-read",/merchant:activity-read/);
    const devices=await verifyDeviceBrowser({origin,base,local,ownerCookie,root,state,artifact,opening,
      ownerAccount,args,env,testVerifier,stop,start,assertConversationEntry});
    assert.deepEqual(table,read(join(state,"products.json")));
    assert.deepEqual(counts(), {device:1,binding:1,card:1,listing:1});
    await verifyBuyer(table.products[0].sku);
    await stop();
    assert.equal(installedReport.starts,installedReport.shutdowns);
    console.log(JSON.stringify({result:"PASS",devices,entry_checks:entryChecks,
      buyer_verified:true,receipt_retained:true,installed_runtime:installedReport,...counts()}));
    return;
  }
  if (process.argv.includes("--lost-publish-directory")) {
    assert.ok(process.argv.includes("--managed-failover"), "--lost-publish-directory requires --managed-failover");
  }
  if (process.argv.includes("--managed-failover")) {
    assert.ok(managed && installedRuntime && installedReport && inline);
    const {verifyManagedStore}=await import("./fixtures/managed-store.mjs");
    await extendOwner("activity","merchant:activity-read",/merchant:activity-read/);
    const desktopRead = async (command,body) => {
      const child=spawn(process.execPath,[...args,...command],{env,stdio:["pipe","pipe","ignore"],timeout:30000});
      const closed=once(child,"close");
      child.stdin.end(body ? JSON.stringify(body) : "");
      let text="";
      child.stdout.on("data",chunk=>{text+=chunk;});
      const [exit]=await closed;
      assertPrivateValuesAbsent(text);
      const reply=JSON.parse(text);
      if(exit!==0)console.error("Managed desktop",command[0],String(reply.code??"unverified").slice(0,80));
      assert.equal(exit,0);
      return reply;
    };
    let exportData, installedVersion;
    if (process.argv.includes("--lost-publish-directory")) {
      // 先删除整个模拟原工作区（含绑定），再经运行实例的真实导出接口取配置。
      assert.equal(new URL(base).hostname, "127.0.0.1");
      assert.equal(origin, "https://kiwi-fixture.app.workbuddy.host");
      assert.equal(host.workspace, join(root, "application"));
      assert.equal(host.target, join(host.workspace, "publish"));
      assert.ok(existsSync(join(host.target, "package.json")));
      rmSync(host.workspace, { recursive: true });
      assert.equal(existsSync(host.workspace), false);
      installedVersion = read(join(artifact, "package.json")).version;
      assert.equal(installedVersion, host.release.version);
      const current = await local(base + "/merchant/api/v1/runtime/status", { headers: { cookie: ownerCookie } });
      assert.equal(current.status, 200);
      const runtimeStatus = await current.json();
      assert.equal(runtimeStatus.deployment_export_available, true);
      const info = await local(base + "/merchant/api/session", { headers: { cookie: ownerCookie } });
      assert.equal(info.status, 200);
      const session = await info.json();
      assert.ok(session.csrf_token);
      const exportedResponse = await local(base + "/merchant/api/v1/deployment-config/export", {
        method: "POST",
        headers: { cookie: ownerCookie, origin, "content-type": "application/json", "x-csrf-token": session.csrf_token },
        body: JSON.stringify({}),
      });
      assert.equal(exportedResponse.status, 200);
      exportData = await exportedResponse.json();
      assert.equal(exportData.format, "kiwi-deployment-config-export/1");
      assert.equal(exportData.files.length, 2);
      assert.equal(exportData.files[0].content, readFileSync(join(artifact, "cloud.config.json"), "utf8"));
      assert.equal(exportData.files[1].content, readFileSync(join(artifact, "pilot", "merchant.yaml"), "utf8"));
      console.log("PASS original workspace removed first; config exported via the real owner API", installedVersion);
    }
    await stop();
    let managedArtifact = artifact, adoption;
    if (process.argv.includes("--lost-publish-directory")) {
      // M5 串联演练：原发布目录丢失 → 导出配置接管（路径 B）→ 后续受管升级（路径 A）。
      rmSync(artifact, { recursive: true });
      assert.equal(existsSync(artifact), false);
      assert.equal(existsSync(host.workspace), false);
      const {adoptLostPublishDirectory}=await import("./fixtures/lost-publish-directory.mjs");
      const projection = await ownerAccount.installation(confirmed.opening_id);
      assert.equal(projection?.status, "published");
      assert.equal(projection.installation?.app_id, opening.app_id);
      adoption=await adoptLostPublishDirectory({origin,appId:opening.app_id,exportData,fromVersion:installedVersion,projection});
      assert.equal(existsSync(host.workspace), false);
      assert.equal(existsSync(artifact), false);
      managedArtifact=adoption.directory;
    }
    let managedStore;
    try {
      managedStore = await verifyManagedStore({base,port,artifact:managedArtifact,state,ownerCookie,opening,origin,
        ownerAccount,local,transport,assertConversationEntry,verifyOriginalEndpoint,verifyBuyer,
        counts,desktopRead,sku:table.products[0].sku});
    } finally {
      adoption?.dispose();
    }
    console.log(JSON.stringify({result:"PASS",...(adoption?{lost_publish_directory:adoption.evidence}:{}),managed_store:managedStore,installed_runtime:installedReport,
      ...counts(),protected_reviews:reviewCount,entry_checks:entryChecks}));
    return;
  }
  if (process.argv.includes("--json-import")) {
    const { verifyOriginalJson } = await import("./fixtures/original-json.mjs");
    const evidence = await verifyOriginalJson({args,env,root,base,origin,local,ownerCookie,table,
      readTable:()=>read(join(state,"products.json")),restart:async()=>{await stop();await start();},counts});
    console.log(JSON.stringify({result:"PASS",json_import:evidence,...counts()}));
    return;
  }
  if (multiSheet || csv) {
    assert.doesNotMatch(JSON.stringify([table, result.publication]), /私有采购|禁止上传|春季|private-local/);
    const run = async (...params) => {
      const output = await promisify(execFile)(process.execPath, [...args, ...params], { env, timeout: 30000 });
      assert.doesNotMatch(output.stdout, /私有采购|禁止上传|春季|private-local/);
      return JSON.parse(output.stdout);
    };
    const selectedSheet = multiSheet ? ["--sheet",worksheet] : [];
    const checked = await run("check-excel", "--file", workbook, ...selectedSheet);
    assert.equal(checked.status, "checked");
    assert.equal(checked.rows[0].row, 4);
    const prior = await run("excel-receipt", "--file", workbook, ...selectedSheet, "--visibility");
    if (inline) {
      assert.equal(result.publication.operation, undefined);
      assert.deepEqual(prior.rows, result.publication.rows);
    } else assert.equal(prior.operation, result.publication.operation);
    assert.equal(prior.historical, true);
    assert.equal(prior.rows[0].visibility, "found");
    assert.equal(counts().listing, 1);
  }
  if (correctBeforeDeployment) assert.doesNotMatch(JSON.stringify(table), /旧商品已撤回/);
  assertPrivateValuesAbsent(JSON.stringify(table));
  const ready = await local(base + "/readyz");
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).ready, true);
  if (process.argv.includes("--chat-product")) return verifySingleLaunch();
  if (process.argv.includes("--observe")) {
    const sku=table.products[0].sku;
    const ask=async(input,exit=0)=>{
      const child=spawn(process.execPath,[...args,"observe"],{env,stdio:["pipe","pipe","ignore"],timeout:55000});
      const done=once(child,"close");
      child.stdin.end(JSON.stringify(input));
      let text="";
      for await(const part of child.stdout)text+=part;
      assertPrivateValuesAbsent(text);
      assert.doesNotMatch(text,/buyer_ref|bound_|[Pp]olicy_digest|public_message|floor_minor|price_minor|buyer_identity|sender_identity|binding_ref|access_token|https?:/);
      const out=JSON.parse(text);
      console.log("observe",input.action,input.period??input.status??"",out.status,out.code??"",out.total??"",out.items?.length??"");
      assert.equal((await done)[0],exit,out.code??"unexpected observe response");
      return out;
    };
    const list={action:"list",status:"all",limit:1};
    assert.equal((await ask(list)).total,0);
    for(let i=0;i<2;i++) await verifyBuyer(sku);
    const before=counts();
    const sent=()=>events.filter(e=>e.method==="POST" && e.route.endsWith("/public-inquiry")).length;
    const inquiries=sent();
    const first=await ask(list);
    assert.equal(first.total,2);
    assert.equal(first.items[0].sku,sku);
    assert.ok(first.next_cursor);
    const second=await ask({...list,cursor:first.next_cursor});
    assert.notEqual(second.items[0].negotiation_id,first.items[0].negotiation_id);
    assert.equal(second.next_cursor,null);
    assert.equal((await ask({...list,status:"agreement"})).total,0);
    const detail={action:"timeline",negotiation_id:first.items[0].negotiation_id,limit:1};
    const entries=[];
    let page=await ask(detail);
    for(;;){
      assert.ok(entries.length<30);
      entries.push(...page.items);
      if(page.next_cursor===null)break;
      page=await ask({...detail,cursor:page.next_cursor});
    }
    assert.equal(entries.length,page.total);
    assert.ok(entries.some(e=>e.action==="inquiry"&&e.direction==="buyer"&&e.sku===sku&&e.questions.includes("price.list")));
    assert.equal(entries.filter(e=>e.action==="text_reply_generated"&&e.direction==="merchant").length,1);
    assert.equal(page.reply_evidence_incomplete,false);
    for(const period of ["day","week","month"]){
      const result=await ask({action:"report",period});
      assert.equal(result.status,"verified");
      const r=result.report;
      assert.equal(r.window.basis,"UTC");
      assert.match(result.summary,/询价次数 2，询价买家数 2，磋商数 2，非绑定协议数 0，最热商品触达次数 2/);
      assert.ok(result.summary.includes(r.window_beijing.since) && result.summary.includes(r.window_beijing.until_exclusive));
      assert.ok(result.summary.includes(r.generated_at_beijing));
      assert.equal(r.metrics.inquiry_events.value,2);
      assert.equal(r.metrics.negotiations.value,2);
      assert.equal(r.metrics.agreements_reached.value,0);
      assert.equal(r.top_skus[0].sku,sku);
      assert.equal(r.top_skus[0].contact_events,2);
      assert.ok(r.recent_inquiry_terms.some(t=>t.token==="price.list"&&t.count===2));
      assert.equal(r.series.at(-1).day,r.generated_at.slice(0,10));
    }
    await stop();
    await start();
    assert.equal((await ask({...list,cursor:first.next_cursor},2)).code,"OBSERVATION_CHANGED");
    assert.equal((await ask(list)).total,2);
    assert.equal((await ask(detail)).total,entries.length);
    assert.equal(sent(),inquiries);
    assert.deepEqual(counts(),before);
    assert.deepEqual(read(join(state,"products.json")),table);
    console.log(JSON.stringify({result:"PASS",isolated_inquiries:inquiries,negotiations:2,timeline_events:entries.length,periods:["day","week","month"],
      original_sku:true,no_extra_inquiry:true,products_unchanged:true,restart_held_cursor:true,restart_readback:true,...before}));
    return;
  }
  if (process.argv.includes("--store-name")) {
    const before = counts();
    const publication = read(join(state, "merchant-enrollments.json")).sessions.find(s => s.status==="published");
    const cardPath="/v1/agents/"+publication.catalog_agent_id+"/agent-card.json";
    const publicCard=async()=>{
      const response=await bridge("GET",cardPath);
      assert.equal(response.status,200);
      return JSON.parse(response.text);
    };
    const original=await publicCard();
    const runtime=async()=>await (await local(base+"/.well-known/agent-card.json")).json();
    const originalRuntime=await runtime();
    assert.equal(originalRuntime.name,shop);
    assert.equal(original.name,shop);
    async function invoke(input,code=0){
      const child=spawn(process.execPath,[...args,"store-name"],{env,stdio:["pipe","pipe","ignore"],timeout:45000});
      const done=once(child,"close");
      child.stdin.end(JSON.stringify(input));
      let text="";
      for await (const part of child.stdout)text+=part;
      assertPrivateValuesAbsent(text);
      const output=JSON.parse(text);
      const {owner_url,...rest}=output;
      if (owner_url!==undefined) {
        assert.equal(output.status,"awaiting_owner");
        assert.equal(owner_url,origin+"/merchant/trusted/review?display="+output.review_id);
      }
      assert.doesNotMatch(JSON.stringify(rest),/https?:|binding_id|key_thumbprint|publicKeyPem|approved_card_digest|private-key|snapshot/);
      console.log("name",input.action,output.status,output.code??"",output.can_edit,output.replay);
      assert.equal((await done)[0],code,output.code??"invalid name response");
      return output;
    }
    const readName=()=>invoke({action:"read"});
    const rename={action:"preview",display_name:"店主自用 · 北区一店"};
    const readOnly=await readName();
    assert.equal(readOnly.can_edit,false);
    assert.equal(readOnly.card_name,shop);
    assert.equal(readOnly.display_name,shop);
    assert.equal((await invoke(rename)).review_id,undefined);
    assert.equal((await invoke({action:"receipt",review_id:"name_"+"a".repeat(48)},2)).code,"STORE_NAME_AUTHORIZATION_REQUIRED");
    await extendOwner("name","merchant:display-name",/修改本店内部显示名需店主另行确认/);
    const passive = await invoke(rename);
    assert.equal(passive.scope_required,true);
    assert.equal(passive.review_id,undefined);
    const reviewInput = { action:"review_internal", current_display_name:shop, current_card_name:shop,
      card_revision:readOnly.card_revision, display_name:rename.display_name };
    assert.equal((await invoke({...reviewInput,current_display_name:"旧名称"},2)).code,"STORE_NAME_CHANGED");
    const review=await invoke(reviewInput);
    assert.equal(review.status,"awaiting_owner");
    assert.equal(review.display_name,shop);
    assert.equal(review.public_change,false);
    const update={action:"receipt",review_id:review.review_id};
    assert.equal((await invoke({...update,action:"apply"},2)).code,"INVALID_DISPLAY_NAME");
    assert.equal((await invoke(update,2)).code,"STORE_NAME_OWNER_REQUIRED");
    const target=new URL(review.owner_url);
    const confirmPage=await local(base+target.pathname+target.search);
    assert.equal(confirmPage.status,200);
    assert.match(await confirmPage.text(),/确认只改店内显示名/);
    const session=await (await local(base+"/merchant/api/session",{headers:{cookie:ownerCookie}})).json();
    assert.ok(session.csrf_token);
    const page=async(action,snapshot,headers={cookie:ownerCookie,"x-csrf-token":session.csrf_token})=>{
      return local(base+"/merchant/api/v1/runtime/display-name/review",{method:"POST",
        headers:{"content-type":"application/json",origin,...headers},
        body:JSON.stringify({action,review_id:review.review_id,snapshot})});
    };
    assert.equal((await page("inspect",undefined,{})).status,401);
    assert.equal((await page("confirm",undefined,{cookie:ownerCookie})).status,403);
    assert.equal((await page("confirm")).status,403);
    const inspected=await page("inspect");
    assert.equal(inspected.status,200);
    const view=await inspected.json();
    assert.equal(view.proposed_display_name,rename.display_name);
    assert.equal(view.card_name,shop);
    assert.ok(view.snapshot);
    assert.equal((await page("confirm","foreign")).status,403);
    assert.equal((await readName()).display_name,shop);
    changePublicCardForTest = true;
    try {
      assert.equal((await page("confirm",view.snapshot)).status,409);
      const mismatch = await invoke(update, 2);
      assert.equal(mismatch.code, "CHECK_ORIGINAL_STORE");
      assert.doesNotMatch(JSON.stringify(mismatch), /unrelated-shop/);
    } finally { changePublicCardForTest = false; }
    assert.equal((await readName()).display_name, shop);
    const saved=await page("confirm",view.snapshot);
    assert.equal(saved.status,200);
    assert.equal((await saved.json()).replay,false);
    assert.equal((await page("confirm",view.snapshot)).status,409);
    const changed=await invoke(update);
    assert.equal(changed.display_name,rename.display_name);
    assert.equal(changed.card_name,shop);
    assert.equal(changed.runtime_name,shop);
    assert.equal(changed.card_revision,readOnly.card_revision);
    assert.equal(changed.replay,true);
    await stop();
    await start();
    const after=await readName();
    assert.equal(after.display_name,rename.display_name);
    assert.equal(after.card_name,shop);
    assert.equal(after.card_revision,readOnly.card_revision);
    const replayed=await invoke(update);
    assert.equal(replayed.replay,true);
    assert.equal(replayed.changed_since,false);
    const statusAfter=JSON.parse((await promisify(execFile)(process.execPath,[...args,"store"],{env,timeout:30000})).stdout);
    assert.equal(statusAfter.display_name,rename.display_name);
    assert.equal(statusAfter.store_name,shop);
    assert.equal(statusAfter.card_verified,true);
    assert.deepEqual(await publicCard(),original);
    assert.deepEqual(await runtime(),originalRuntime);
    assert.deepEqual(table,read(join(state,"products.json")));
    assert.deepEqual(counts(),before);
    console.log(JSON.stringify({result:"PASS",local_rename:true,chat_cannot_save:true,owner_session_required:true,stale_snapshot_denied:true,card_mismatch_held:true,public_card_unchanged:true,runtime_card_unchanged:true,
      products_unchanged:true,read_only_denied:true,restart_replay:true,card_revision:after.card_revision,...counts()}));
    return;
  }
  if (process.argv.includes("--buyer-trial")) {
    const sku = table.products[0].sku;
    const requests = () => events.filter(e => e.method === "POST" && e.route.endsWith("/public-inquiry")).length;
    async function invoke(input, expected = 0) {
      const child = spawn(process.execPath, [...args, "buyer-check"], {
        env, stdio: ["pipe", "pipe", "ignore"], timeout: 60000,
      });
      const done = once(child, "close");
      child.stdin.end(JSON.stringify(input));
      let text = "";
      for await (const chunk of child.stdout) text += chunk;
      assertPrivateValuesAbsent(text);
      assert.doesNotMatch(text, /青山工具箱|reply_text|binding_id|29\.90 元|cost|https?:/);
      const report = JSON.parse(text);
      console.log("trial", input.action, report.status, report.code ?? report.inquiry, report.search, !!report.historical);
      assert.equal((await done)[0], expected);
      return report;
    }
    const check = { action: "check", sku };
    const signals = () => events.filter(e => e.method === "POST" && e.route.endsWith("/launch-signals")).length;
    const initialSignals = signals();
    const original = await invoke(check);
    assert.equal(signals(), initialSignals);
    assert.equal(original.authorized, false);
    assert.equal(original.review_id, undefined);
    assert.equal(original.search, "found");
    assert.equal((await invoke({action:"send",sku,review_id:"try_"+"0".repeat(48)},2)).code,
      "TRIAL_AUTHORIZATION_REQUIRED");
    assert.equal(requests(), 0);
    await extendOwner("trial", "merchant:trial-inquiry", /单价测试询价/);
    const review = await invoke(check);
    assert.equal(review.authorized, true);
    assert.equal(review.inquiry, "not_sent");
    assert.match(review.review_id, /^try_[a-f0-9]{48}$/);
    const send = {action:"send", sku, review_id:review.review_id};
    assert.equal((await invoke({...send,sku:"ANOTHER-SKU"},2)).status, "blocked");
    assert.equal(requests(), 0);
    const sent = await invoke(send);
    assert.equal(sent.inquiry, "received");
    assert.equal(sent.historical, false);
    assert.ok(sent.sent_at);
    assert.equal(requests(), 1);
    assert.equal((await invoke(send,2)).status,"blocked");
    await stop();
    await start();
    const prior = await invoke(check);
    assert.equal(prior.historical, true);
    assert.equal(prior.inquiry, sent.inquiry);
    assert.equal(prior.sent_at, sent.sent_at);
    assert.equal(prior.review_id, undefined);
    assert.equal(prior.reply_observed, false);
    assert.equal(requests(), 1);
    assert.deepEqual(read(join(state, "products.json")), table);
    assert.deepEqual(counts(), {device:1,binding:1,card:1,listing:1});
    console.log(JSON.stringify({result:"PASS",explicit_owner_scope:true,tests_sent:requests(),
      inquiry:sent.inquiry,reply_observed:sent.reply_observed,restart_receipt:true,unchanged_products:true,...counts()}));
    return;
  }
  if (process.argv.includes("--inventory")) {
    const {verifyInventory}=await import("./fixtures/inventory-check.mjs");
    const inventory=await verifyInventory({root,state,table,args,env,counts,stop,start,verifyBuyer});
    if (installedReport) {
      await stop();
      assert.equal(installedReport.starts, installedReport.shutdowns);
      assert.ok(installedReport.starts >= 2);
    }
    console.log(JSON.stringify({result:"PASS",inventory,...counts(),
      ...(installedReport?{installed_runtime:installedReport}:{})}));
    return;
  }
  if (process.argv.includes("--staff-check")) {
    const before = counts();
    const check = spawn(process.execPath, [...args, "staff-check"], {
      env, stdio: ["pipe", "pipe", "ignore"], timeout: 30000,
    });
    const done = once(check, "close");
    check.stdin.end(JSON.stringify({ sku: table.products[0].sku, quantity: 10 }));
    let text = "";
    for await (const part of check.stdout) text += part;
    assertPrivateValuesAbsent(text);
    const report = JSON.parse(text);
    assert.equal((await done)[0], 0, report.code ?? "internal error");
    assert.equal(report.status, "verified");
    assert.equal(report.sku, table.products[0].sku);
    assert.equal(report.quantity, 10);
    assert.equal(report.simulation, true);
    assert.equal(report.inquiry_sent, false);
    assert.equal(report.approval_created, false);
    assert.equal(report.checks.length, 8);
    assert.equal(report.checks.find(x => x.id === "stock").status, "unknown");
    assert.doesNotMatch(text, /青山工具箱|floor_minor|底价|成本|price_minor|buyer_message/);
    assert.deepEqual(read(join(state, "products.json")), table);
    assert.deepEqual(counts(), before);
    console.log(JSON.stringify({ result: "PASS", staff_check: report.checks, ...before }));
    return;
  }
  if (process.argv.includes("--bulk")||process.argv.includes("--private-floor")) {
    const { verifyBulkRule } = await import("./fixtures/bulk-rule.mjs");
    const ownerApi=async fields=>{
      const info=await local(base+"/merchant/api/session",{headers:{cookie:ownerCookie}});
      assert.equal(info.status,200);
      const session=await info.json();
      const response=await local(base+"/merchant/api/v1/policy/private-floor",{method:"POST",headers:{
        origin,cookie:ownerCookie,"content-type":"application/json","x-csrf-token":session.csrf_token},
        body:JSON.stringify(fields)});
      assert.equal(response.status,200,"floor "+fields.action);
      const text=await response.text();
      assert.doesNotMatch(text,/:"?(?:27\.77|2777)"?[,}]|price_floors|min_unit_price_private|policy_digest/);
      return JSON.parse(text);
    };
    const bulk = await verifyBulkRule({ root, args, env, state, table, counts, stop, start, extendOwner, verifyBuyer,
       privateFloor:process.argv.includes("--private-floor")?ownerApi:undefined });
    if (installedReport) {
      await stop();
      assert.equal(installedReport.starts, installedReport.shutdowns);
    }
    console.log(JSON.stringify({result:"PASS",bulk,...counts(),
      ...(installedReport ? {installed_runtime:installedReport} : {})}));
    return;
  }
  if (process.argv.includes("--saved-products")) {
    const {verifySavedProducts}=await import("./fixtures/saved-products.mjs");
    const saved = await verifySavedProducts({args,env,state,desktop,workbook,counts,stop,start,verifyBuyer});
    if (installedReport) {
      await stop();
      assert.equal(installedReport.starts, installedReport.shutdowns);
    }
    console.log(JSON.stringify({result:"PASS",saved,...counts(),
      ...(installedReport?{installed_runtime:installedReport}:{})}));
    return;
  }
  if (process.argv.includes("--existing-excel")) {
    const { verifyAuthorizedWorkbook } = await import("./fixtures/authorized-workbook.mjs");
    const existing = await verifyAuthorizedWorkbook({
      origin,
      base,
      root,
      desktop,
      state,
      args,
      env,
      cookie: ownerCookie,
      counts,
      multiSheet,
      csv,
      local,
    });
    assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 2 });
    assert.equal(host.publications.length, 1);
    console.log(
      JSON.stringify({
        result: "PASS",
        deployments: host.publications.length,
        ...counts(),
        existing,
        ...(csv ? {csv:true,first_row:4,original_receipt:true,original_replayed:true,private_column_omitted:true} : {}),
        ...(multiSheet ? { named_worksheet: true, first_row: 4, ambiguous_before_deployment: true, receipt_verified: true, restart_replayed: true } : {}),
      }),
    );
    return;
  }
  if (process.argv.includes("--renew-product")) {
    const result = await verifyRenewal(table);
    if (installedReport) {
      await stop();
      assert.equal(installedReport.starts, installedReport.shutdowns);
    }
    console.log(
      JSON.stringify({
        result: "PASS",
        ...result,
        ...counts(),
        ...(installedReport ? { installed_runtime: installedReport } : {}),
      }),
    );
    return;
  }
  if (process.argv.includes("--auto-quote")) {
    const result = await verifyAutoQuote(table.products[0].sku);
    assert.deepEqual(read(join(state, "products.json")), table);
    if (installedReport) {
      await stop();
      assert.equal(installedReport.starts, installedReport.shutdowns);
    }
    console.log(
      JSON.stringify({
        result: "PASS",
        ...result,
        ...counts(),
        unchanged_products: true,
        ...(installedReport ? { installed_runtime: installedReport } : {}),
      }),
    );
    return;
  }
  const inquiry = await verifyInquiry();
  const savedCheck = process.argv.includes("--saved-proof") ?
    await verifySavedStore(workbook, multiSheet ? worksheet : undefined) : undefined;
  const proofCheck = process.argv.includes("--recovery-proof") ? await verifyOriginalEndpoint() : undefined;
  await verifyBuyer(table.products[0].sku);
  if (installedReport) {
    await stop();
    assert.equal(installedReport.starts, installedReport.shutdowns);
    assert.ok(installedReport.starts >= 3);
  }
  console.log(
    JSON.stringify({
      result: "PASS",
      ...(installedReport ? { installed_runtime: installedReport } : {}),
      ...(csv ? {csv:true,original_receipt:true,private_column_omitted:true} : {}),
      ...(managed ? {catalog_center:true,publication_control:controlCheck, worker:workerReport, platform:platform.report(), independent_installation:true, no_captured_device:true, device_first:receiptAfterDevice, browser_review:browserReview, protected_reviews:reviewCount, visible_sheet:confirmed.batch?.visible_sheet} : {}),
      ...(browserOwner ? {browser_owner:browserOwnerDecision} : {}),
      ...(controlOutage ? {same_card_after_control_outage:resumedActivation} : {}),
      ...(resumeReview ? { prior_review_recovered:true } : {}),
      ...(resumePreparation ? { prepared_host_exited:true, original_preparation_recovered:true,
        credential_stores:credentialStores, same_deployment_digest:true, reservations:1 } : {}),
      ...(revokeAtDispatch ? {management_loss_held:true,blocked_retry:true,original_selection_restored:true,
        listings_while_revoked:0,credential_stores:credentialStores} : {}),
      ...(redeployAtDispatch ? {replacement_held:true, fresh_host_held:true, unchanged_application_bytes:true,
        listings_while_replaced:0, original_selection_restored:true, credential_stores:credentialStores} : {}),
      ...(redeployAtReturn ? {receipt_held_for_replacement:true, fresh_host_held:true,
        original_receipt_recovered:true, unchanged_application_bytes:true, additional_listings:0} : {}),
      ...(changeBeforeReservation ? { changed_price_held_before_reservation: true, opening_posts: openingPosts } : {}),
      ...(lostReservation ? { reservation_reply_lost: true, reservation_host_exited: true, reservations, opening_posts: openingPosts,
        recovered_without_allocator: true, credential_stores: credentialStores } : {}),
      ...(directoryConflict ? { directory_conflict_held: true, both_markers_preserved: true, placeholder_preserved: true } : {}),
      ...(interruptPublication ? { publication_reviews: platformReviews, unavailable_vault_held: true,
        changed_at_final_read_held: changedAtFinalRead, held_without_submission_claim: true } : {}),
      ...(lostCustody ? { custody_reply_lost: true, credential_stores: credentialStores, custody_receipt_reads: vaultReads,
        custody_worker_exited: true, same_deployment_digest: true, opening_posts: openingPosts, reservations } : {}),
      one_call: !lostCustody && !lostReservation && !changeBeforeReservation && !redeployAtReturn && !redeployAtDispatch && !revokeAtDispatch && !resumePreparation && !resumeReview && !correctBeforeDeployment && !recheckOwner && !staleRuntime,
      ...(staleArtifact ? {same_version_mismatch_held:true, original_program_restored:true,
        alternate_credentials_saved:false, alternate_uploads:0, original_selection_retained:true} : {}),
      ...(staleRuntime&&!staleArtifact?{old_runtime_held:true,old_runtime_credentials_saved:false,old_runtime_uploads:0,original_selection_retained:true}:{}),
      ...(recheckOwner
        ? {
            owner_checks: ownerChecks,
            changed_account_credentials_saved: false,
            changed_account_uploads: 0,
            retained_original_selection: true,
            credential_stores: credentialStores,
          }
        : {}),
      ...(correctBeforeDeployment
        ? {
            reselected_before_deployment: true,
            blocked_original: "FILE_CHANGED",
            prior_workbook_removed: true,
            approvals: approvals.length,
            credential_stores: credentialStores,
            same_deployment_digest: true,
          }
        : {}),
      deployment_response_lost: responseLost,
      resumed_without_file_argument: interrupted,
      deployments: host.publications.length,
      private_owner: true,
      presentations,
      concurrent_resume_held: true,
      cold_start: process.argv.includes("--cold-start"),
      restart: process.argv.includes("--restart"),
      ...counts(),
      entry_source: status.entry_source,
      entry_checks: entryChecks,
      inquiry,
      replay_after_restart: true,
      late_withdrawal_blocked: true,
      application_profile_matched: true,
      host_startup_checks: starts,
      runtime_ready: true,
      ...(multiSheet ? { named_worksheet: true, ambiguous_before_deployment: true, receipt_verified: true } : {}),
      ...(inline ? {
        inline_receipt: true, returned_rows: result.publication.rows, same_receipt_after_restart: true,
        switched_before_return: switchAtReturn, no_raw_identifiers: true,
        lost_first_receipt_recovered: lostFirstReceipt
      } : {}),
      ...(reservation ? { preflight_before_reservation:true } : {}),
      ...(proofCheck ? {recovery_proof: proofCheck} : {}),
      ...(lookupResults.length ? {directory_checks:lookupResults} : {}),
      ...(savedCheck ? {saved_endpoint: savedCheck} : {}),
      buyer_price_cny: "29.90",
      buyer_search: "found",
      row: 4,
    }),
  );
}
try {
  await run();
} catch (error) {
  const store = join(state, "merchant-enrollments.json");
  console.error(
    "FAIL",
    error.name,
    error.stack
      .split("\n")
      .filter((l) => l.includes("verify-store-journey.mjs:") || l.includes("upgraded-workbook.mjs:") || l.includes("legacy-cutover.mjs:") || l.includes("authorized-workbook.mjs:") || l.includes("original-json.mjs:") || l.includes("bulk-rule.mjs:") || l.includes("inventory-check.mjs:"))
      .slice(0, 2),
    {
      ...(installedRuntime
        ? {
            runtime_failure:
              String(error.message).match(
                /^(?:Runtime (?:startup|shutdown) failed [A-Z_]+|Missing offline npm dependency: [a-zA-Z0-9_@/.-]+)$/,
              )?.[0] ??
              error.code ??
              "not_verified",
            install_error: String(error.stderr ?? "").match(/npm error code ([A-Z0-9_]+)/)?.[1],
          }
        : {}),
      selfReads,
      events: events
        .slice(-12)
        .map((e) => [e.method, e.route.replace(/cagt_[^/]+/g, "agent").replace(/(?:creq|enr)_[^/]+/g, "request"), e.status]),
      ...counts(),
      sessions: existsSync(store) ? read(store).sessions.map((s) => s.status) : [],
    },
  );
  process.exitCode = 1;
} finally {
  firstReceipt?.resolve(false);
  await scanner?.close();
  ownerPassword?.fill(0);
  if (adapter && adapter.exitCode === null) adapter.kill();
  await stop();
  await publicationService?.close();
  if (publicationDir) rmSync(publicationDir,{recursive:true,force:true});
  globalThis.fetch = systemFetch;
  if (managed && ownerAccount) await ownerAccount.closeSession();
  if (installedRuntime) rmSync(artifact, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
