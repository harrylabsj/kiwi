// Local rehearsal. Use pinned sources or a pinned npm archive, never run git checkout,
// deploy or read a real shop. The original and candidate use one disposable store.
import { prepareLegacyShop } from "./fixtures/legacy-shop.mjs";
import assert from "node:assert/strict";
import { migrationDigest, VERIFY_MIGRATION } from "../dist/mcp/migration-input.js";
import { verifyConversationEntry } from "./fixtures/conversation-entry.mjs";
import { canonicalize, contentDigest } from "../dist/negotiation/jcs.js";
import { supportsDeviceAuthority, readDevicePin } from "../dist/cloud/device-continuity.js";
import { checkApprovalRollback } from "../dist/cloud/managed-upgrade/approval-check.js";
import { checkPublicationRollback } from "../dist/cloud/publication-review.js";
import {seedOwnerDecisions,verifyOwnerDecisions} from "./fixtures/owner-decisions.mjs";
import {verifyApprovalInterruption} from "./fixtures/approval-interruption.mjs";
import {verifyApprovalRecovery} from "./fixtures/approval-recovery.mjs";
import { verifyResumeDecision } from "./fixtures/resume-decision.mjs";
import { verifyWeixinCutover } from "./fixtures/weixin-cutover.mjs";
import { verifyWeixinContinuity } from "./fixtures/weixin-continuity.mjs";
import { execFileSync, execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { seedLinkedApprovals,verifyLinkedApprovals,seedPromotions, verifyPromotionDecisions, verifyChatPromotions } from "./fixtures/promotion-decision.mjs";
import { AdapterTokenStore } from "../dist/workbuddy-adapter/token-store.js";
import { generateKeyPairSync, randomBytes, createHash, sign } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { tmpdir } from "node:os";
import { developmentProgram, installCloud, installHistoricalCloud } from "./fixtures/installed-cloud.mjs";
import { deploymentPlan } from "../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";
import { testDevices } from "./fixtures/test-devices.mjs";
import { buildBindingClaims } from "../dist/trust/binding/claims.js";
import { publicKeyThumbprint } from "../dist/trust/binding/thumbprint.js";
import { signCompactJws } from "../dist/trust/identity/jws.js";
import { createFixedInstanceBinding } from "../dist/workbuddy-adapter/binding.js";
import { FixedInstanceMcpClient } from "../dist/workbuddy-adapter/mcp-client.js";

const baseline = "ae38aa2871980b955c83e5db2776773dc143c0dd";
const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const browserChannels = args[0] === "--browser-channels";
if (browserChannels) args.shift();
const signedDevices = args[0] === "--signed-devices";
if (signedDevices) args.shift();
if (args.length && !(args.length === 2 && ["--history", "--cloud-tgz"].includes(args[0])))
  throw Error("Optional: [--browser-channels] [--signed-devices] --history original-git-repo OR --cloud-tgz <0.12.43 or 0.12.48 npm archive>");
const published = args[0] === "--cloud-tgz";
if (browserChannels) assert.ok(published, "channel browser requires a pinned historical package");
// Keep disposable store data on a persistent volume, as required by the cloud
// runtime. Isolate the published program from the checkout's node_modules.
const scratch = mkdtempSync(join(root, ".kiwi-upgrade-rehearsal-"));
const programRoot = published ? mkdtempSync(join(tmpdir(), "kiwi-historical-")) : scratch;
const data = join(scratch, "state"),
  old = join(programRoot, "baseline"),
  app = join(scratch, "app");
const origin = "https://migration-fixture.app.workbuddy.host",
  catalog = "https://catalog.example";
const owner = "merchant-trial",
  actor = "merchant-agent:" + owner,
  merchant = "mkt_fixture";
const {testCredential,signChallenge}=testDevices(origin);
const password = randomBytes(32).toString("hex");
const deviceFile = join(scratch, "test-first-device.json");
const productFile = join(data, "products.json");
const profile = join(app, "merchant.yaml");
const now = () => new Date().toISOString();
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const load = (from, path) => import(pathToFileURL(join(from, published && from === old ? "app" : "dist", path + ".js")).href);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const save = (file, value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
// A dedicated synthetic identity verifier. The store and private receiver
// get its public key only. This key is unrelated to the Catalog fixture.
let receiverRoot, receiverProgram, receiver;
function installReceiver(){
  receiverRoot=mkdtempSync(join(tmpdir(),"kiwi-device-verifier-"));
  const source=join(receiverRoot,"source"),artifact=join(receiverRoot,"program");
  for(const dir of [source,artifact])mkdirSync(dir,{mode:0o700});
  const manifest=developmentProgram(source);
  const files=deploymentPlan(source,artifact,manifest.runtime_version,manifest.artifact_sha256);
  files.copyTo(artifact);
  const report=installCloud({artifact,root:receiverRoot});
  files.verifyInstalled(artifact);
  assert.equal(supportsDeviceAuthority(artifact,manifest.runtime_version),true);
  assert.equal(supportsDeviceAuthority(artifact,"0.0.0"),false);
  receiver=join(artifact,"app/cloud/receive-device-decision.js");
  for(const name of ["app/cloud/device-authority.js","app/cloud/receive-device-decision.js"])
    assert.equal("sha256:"+digest(join(artifact,name)),manifest.files.find(row=>row.path===name).sha256);
  receiverProgram={program_digest:report.program_digest,installed:report.installed,entrypoint_verified:true};
  console.log("PASS private receiver installed offline outside source tree",report.installed);
}
const deviceVerifier = generateKeyPairSync("ed25519");
const devicePublic = Buffer.from(deviceVerifier.publicKey.export({format:"jwk"}).x,"base64url").toString("hex");
function deliverDevice(grant, action="authorize", tamper) {
  const decision={purpose:"kiwi.owner-device-decision.v1",action,grant};
  const signature=sign(null,Buffer.from(canonicalize(decision)),deviceVerifier.privateKey).toString("hex");
  const input=canonicalize({decision:tamper?{...decision,grant:{...grant,...tamper}}:decision,signature});
  const reply=spawnSync(process.execPath,["--no-global-search-paths",receiver,"--data-dir",data],
    {cwd:receiverRoot,env:{PATH:process.env.PATH,HOME:receiverRoot},input,encoding:"utf8",timeout:10000});
  assert.equal(reply.status,tamper?1:0);
  const result=JSON.parse(reply.stdout);
  assert.deepEqual(Object.keys(result),["status"]);
  assert.ok(["unverified","recorded","withdrawn","completed"].includes(result.status));
  return result.status;
}
const issuer = generateKeyPairSync("ed25519");
const signing = { keyid: "local-rehearsal", algorithm: "ed25519", privateKey: issuer.privateKey };
const thumbprint = publicKeyThumbprint(issuer.publicKey);
const agent = "cagt_upgrade_fixture",
  bindingId = "binding_rehearsal";
let priorDispatch = 0,
  priorDigest = "",
  acceptOriginal = false,
  simulateLostReply = false;
let approvedCard, cardMode = "original", cardReads = 0;
let trusted = true,
  unexpectedWrites = 0;
function catalogRead(raw, init = {}) {
  const url = new URL(raw);
  if (url.origin !== catalog) throw Error("Offline fixture only");
  if (url.pathname.includes("/heartbeat")) return Response.json({ ok: true });
  if (url.pathname === "/v1/listings/publish" && init.method === "POST" && simulateLostReply) {
    priorDispatch++;
    return new Response(null, { status: 503 });
  }
  if (url.pathname === "/v1/agents/" + agent + "/listings" && (init.method ?? "GET") === "GET") {
    assert.ok(new Headers(init.headers).get("x-kiwi-binding-jws"));
    return Response.json({
      ok: true,
      slots: { used: 1, total: 10, enabled: true },
      results: priorDigest
        ? [
            {
              merchant_id: merchant,
              owner_agent_id: agent,
              source_product_ref: "SKU-1",
              listing_type: "product",
              publication_state: "ACTIVE",
              listing_id: "lst_original",
              listing_digest: acceptOriginal ? priorDigest : "0".repeat(64),
              governance_hold: 0,
              republish_required: false,
            },
          ]
        : [],
      next_cursor: null,
    });
  }
  if ((init.method ?? "GET") !== "GET") {
    unexpectedWrites++;
    return new Response(null, { status: 403 });
  }
  if (url.pathname === "/v1/agents/" + agent + "/agent-card.json") {
    assert.ok(approvedCard);
    cardReads++;
    if (cardMode==="unavailable") return new Response(null,{status:503});
    return Response.json(cardMode==="changed" ? {...approvedCard,description:"changed same-revision public description"} : approvedCard);
  }
  if (url.pathname === "/v1/issuer-keys")
    return Response.json({
      issuer: "catalog.kiwi",
      keys: [
        {
          kid: signing.keyid,
          jwk: issuer.publicKey.export({ format: "jwk" }),
          state: "ACTIVE",
          thumbprint,
        },
      ],
    });
  if (url.pathname === "/v1/agents/" + agent + "/runtime-binding" && trusted) {
    const key = read(join(data, "a2a-signing-key.json"));
    const claims = buildBindingClaims({
      bindingId,
      bindingVersion: 1,
      merchantId: merchant,
      agentId: agent,
      workloadRef: "workload_fixture",
      runtimeOrigin: origin,
      a2aEndpoint: origin + "/a2a",
      cardUrl: catalog + "/v1/agents/" + agent + "/agent-card.json",
      keyId: key.keyid,
      keyThumbprint: publicKeyThumbprint(key.publicKeyPem),
      serviceEpoch: 1,
      issuedAt: now(),
      ttlSeconds: 300,
      issuer: "catalog.kiwi",
    });
    return Response.json({
      claims,
      claims_jws: signCompactJws(claims, signing),
      issuer_kid: signing.keyid,
      issuer_thumbprint: thumbprint,
      governance: { publication_state: "ACTIVE" },
      card_revision: 1,
      card_etag: "test-etag",
    });
  }
  return new Response(null, { status: 503 });
}
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin === catalog) return catalogRead(url, init);
  if (url.hostname !== "127.0.0.1") throw Error("Outbound traffic disabled");
  return localFetch(input, init);
};
let current, base, legacyHeader;
async function stop() {
  if (current) {
    await current.close();
    current = undefined;
  }
}
async function boot(from, options = {}) {
  await stop();
  legacyHeader = from === old;
  const socket = createServer();
  await new Promise((ok) => socket.listen(0, "127.0.0.1", ok));
  const port = socket.address().port;
  await new Promise((ok) => socket.close(ok));
  const deployed = signedDevices && from === root ? join(receiverRoot,"program") : undefined;
  const { bootstrapCloudRuntime } = deployed
    ? await import(pathToFileURL(join(deployed,"app/cloud/bootstrap.js")).href)
    : await load(from, "cloud/bootstrap");
  current = await bootstrapCloudRuntime({
    env: {
      PORT: String(port),
      KIWI_CLOUD_BIND_HOST: "127.0.0.1",
      KIWI_CLOUD_PUBLIC_ORIGIN: origin,
      KIWI_CLOUD_DATA_DIR: data,
      KIWI_CLOUD_PROFILE: profile,
      KIWI_CLOUD_PRODUCTS_FILE: productFile,
      KIWI_CLOUD_A2A_AUTH: "signature",
      KIWI_CATALOG_URL: catalog,
      KIWI_TEST_COMMERCE_TOKEN: "fixture",
      ...(from === root
        ? {
            KIWI_WORKBUDDY_FIRST_DEVICE_GRANT_FILE: deviceFile,
            ...(signedDevices ? {KIWI_WORKBUDDY_DEVICE_AUTHORITY_PUBLIC_KEY_HEX:devicePublic} : {}),
            KIWI_WORKBUDDY_EXCEL_PUBLISH: "1",
            KIWI_WORKBUDDY_ACTIVITY_RECORD: "1",
            KIWI_BUYER_FOLLOWUPS: "1",
          }
        : {}),
      ...options,
    },
    artifactRoot: deployed ?? app,
    catalogFetchImpl: async (url, init) => catalogRead(url, init),
    log: () => {},
  });
  base = "http://127.0.0.1:" + port;
}
const request = (path, options = {}) => fetch(base + path, { redirect: "manual", ...options });
const login = async (next) =>
  request("/admin/login", { method: "POST", body: new URLSearchParams({ password, next }) });
async function adapter(accessToken) {
  const client = new FixedInstanceMcpClient({
    binding: createFixedInstanceBinding({ instanceUrl: base + "/mcp" }),
    accessToken,
    shareCode: "",
    ...(legacyHeader
      ? {
          fetchImpl: (url, init) => {
            const headers = new Headers(init.headers);
            headers.set("authorization", headers.get("x-kiwi-authorization"));
            headers.delete("x-kiwi-authorization");
            return fetch(url, { ...init, headers });
          },
        }
      : {}),
  });
  await client.initialize();
  return client;
}
function token(from, scopes) {
  const db = new DatabaseSync(join(data, "oauth.sqlite"));
  try {
    const store = new from.MerchantOAuthStore({ db });
    const app = store.registerClient({
      client_name: "kiwi-workbuddy-adapter",
      redirect_uris: ["http://127.0.0.1:41322/oauth/callback"],
    });
    return store.issueTokenPair({
      merchant_id: owner,
      principal_id: actor,
      scope: scopes,
      client_id: app.client_id,
    }).access_token;
  } finally {
    db.close();
  }
}
async function authorizeAdapter(cookie, requested) {
  const { discoverOAuth, registerAdapterClient, createAuthorizationRequest, exchangeAdapterCode } =
    await load(root, "workbuddy-adapter/oauth");
  const binding = createFixedInstanceBinding({ instanceUrl: origin + "/mcp" });
  const fetchImpl = (target, init) => {
    const url = new URL(target);
    assert.equal(url.origin, origin);
    return request(url.pathname + url.search, init);
  };
  const metadata = await discoverOAuth(binding, "", fetchImpl);
  const redirectUri = "http://127.0.0.1:41324/oauth/callback";
  const clientId = await registerAdapterClient(binding, metadata, redirectUri, "", fetchImpl);
  const scopes = requested ?? [
    "merchant:read",
    "merchant:excel-publish",
    "merchant:activity-read",
    "merchant:activity-manage",
    "merchant:channels-read",
  ];
  const args = { binding, metadata, redirectUri, clientId, scopes, shareCode: "" };
  const auth = createAuthorizationRequest(args);
  const consent = await fetchImpl(auth.url, { headers: { cookie } });
  assert.equal(consent.status, 200);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await consent.text())?.[1];
  assert.ok(csrf);
  const granted = await request("/oauth/authorize", {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams({ csrf, decision: "approve" }),
  });
  const callback = new URL(granted.headers.get("location"));
  assert.equal(callback.origin + callback.pathname, redirectUri);
  assert.equal(callback.searchParams.get("state"), auth.state);
  const result = await exchangeAdapterCode({
    ...args,
    fetchImpl,
    code: callback.searchParams.get("code"),
    verifier: auth.verifier,
  });
  assert.deepEqual(new Set(result.scope), new Set(scopes));
  return { result, binding, clientId, metadata, redirectUri };
}
async function verifyDesktop(auth, bindingRef, legacyInput, deviceArgs) {
  const dir = join(scratch, legacyInput ? "legacy-desktop" : "desktop");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = join(dir, "adapter-key");
  if (!existsSync(key)) writeFileSync(key, randomBytes(32).toString("base64url"), { mode: 0o600 });
  const { binding, clientId, metadata, redirectUri, result } = auth;
  save(join(dir, "binding.json"), {
    version: 1,
    openingId: bindingRef,
    instanceUrl: binding.mcpUrl,
    mcpUrl: binding.mcpUrl,
    issuer: binding.issuer,
    clientId,
    metadata,
    redirectUri,
    createdAt: now(),
  });
  new AdapterTokenStore({
    file: join(dir, "token.enc"),
    binding,
    secret: readFileSync(key, "utf8"),
  }).save(result);
  // Only the test desktop transport is replaced. The actual installed script
  // must decrypt its token, read the original store, page products and report.
  const fixture = join(dir, "loopback.mjs");
  writeFileSync(
    fixture,
    `import assert from "node:assert/strict";
    const send=globalThis.fetch;
    globalThis.fetch=(url,opts)=>{
      assert.equal(String(url),${JSON.stringify(origin + "/mcp")});
      return send(${JSON.stringify(base + "/mcp")},opts);
    };
  `,
    { mode: 0o600 },
  );
  const cli = process.env.KIWI_TEST_ADAPTER_CLI ?? join(root, "dist/workbuddy-adapter/cli.js");
  const processResult = promisify(execFile)(
    process.execPath,
    [
      "--import",
      fixture,
      cli,
      ...(deviceArgs ?? [legacyInput ? "legacy-quotes" : "verify-migration"]),
    ],
    { env: { PATH: process.env.PATH, KIWI_WORKBUDDY_ADAPTER_DIR: dir }, timeout: 20000 },
  );
  if (legacyInput) processResult.child.stdin.end(JSON.stringify(legacyInput));
  const { stdout } = await processResult;
  if (legacyInput) {
    assert.doesNotMatch(
      stdout,
      /buyer_message_id|floor_minor|signed_counter|record_digest|bound_|access_token|client_id|binding_rehearsal/,
    );
    assert.ok(!stdout.includes(result.access_token));
    return JSON.parse(stdout);
  }
  assert.doesNotMatch(
    stdout,
    /SKU-|演练商品|bound_|access_token|digest|client_id|binding_rehearsal/,
  );
  assert.ok(!stdout.includes(result.access_token));
  return JSON.parse(stdout);
}

// A synthetic, initially empty authenticator. Use the store's actual options,
// attestation verifier, credential database and subsequent device challenge.
async function registerFirstDevice({ auth, bindingRef, cookie, session }) {
  const readDevice = (register = false) =>
    verifyDesktop(auth, bindingRef, undefined, register ? ["device", "register"] : ["device"]);
  assert.equal((await readDevice()).device_state, "authorization_required");
  const code = randomBytes(32).toString("base64url");
  const grant = {
    purpose: "kiwi.first-owner-device.v1",
    origin,
    merchant_id: owner,
    actor_id: actor,
    binding_ref: bindingRef,
    code_sha256: createHash("sha256").update(code).digest("hex"),
    issued_at: now(),
    expires_at: new Date(Date.now() + 240000).toISOString(),
  };
  save(deviceFile, grant);
  const withdrawnCode = randomBytes(32).toString("base64url");
  const withdrawnGrant = {...grant,code_sha256:createHash("sha256").update(withdrawnCode).digest("hex")};
  if (signedDevices) {
    assert.equal((await readDevice()).device_state,"authorization_required");
    assert.equal(deliverDevice(grant,"authorize",{merchant_id:"other"}),"unverified");
    assert.equal(deliverDevice(withdrawnGrant),"recorded");
    assert.equal(deliverDevice(withdrawnGrant),"recorded");
  }
  const link = await readDevice(true);
  assert.deepEqual(link, {
    status: "awaiting_owner",
    device_state: "available",
    owner_url: origin + "/merchant/trusted/register",
  });
  const page = await request(new URL(link.owner_url).pathname, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /navigator.credentials.create/);
  const post = async (path, body, proof, other = cookie) => {
    const authSession =
      other === cookie
        ? await session()
        : await request("/merchant/api/session", { headers: { cookie: other } });
    return request("/merchant/api/v1/webauthn/registrations/" + path, {
      method: "POST",
      headers: {
        cookie: other,
        origin,
        "content-type": "application/json",
        "x-csrf-token": (await authSession.json()).csrf_token,
        ...(proof ? { "x-registration-authorization": proof } : {}),
      },
      body: JSON.stringify(body),
    });
  };
  for (const invalid of [undefined, randomBytes(32).toString("base64url")]) {
    const refused = await post("options", {}, invalid);
    assert.equal(refused.status, 503);
    assert.match(await refused.text(), /CONFIRMATION_CHANNEL_UNAVAILABLE/);
  }
  if(signedDevices){
    const previous=await post("options",{},withdrawnCode);
    assert.equal(previous.status,201);
    const challenge=await previous.json();
    const pending=testCredential(challenge.options);
    assert.equal(deliverDevice(withdrawnGrant,"withdraw"),"withdrawn");
    assert.equal(deliverDevice(withdrawnGrant),"withdrawn");
    assert.ok((await post(challenge.registration_id+"/verify",pending.build(),withdrawnCode)).status>=400);
    assert.equal((await readDevice()).device_state,"authorization_required");
    assert.equal(deliverDevice(grant),"recorded");
    console.log("PASS independent first-device authorization, no unsigned fallback, stale challenge held after withdrawal");
  }
  const start = await post("options", {}, code);
  assert.equal(start.status, 201);
  const { registration_id, options } = await start.json();
  assert.equal(options.rp.id, new URL(origin).hostname);
  assert.equal(options.authenticatorSelection.userVerification, "required");
  assert.equal(options.excludeCredentials.length, 0);
  assert.equal((await readDevice()).device_state, "started");
  assert.ok((await post("options", {}, code)).status >= 400);
  const {device,credentialId,build}=testCredential(options);
  const finish = registration_id + "/verify";
  const secondLogin = await login("/merchant/trusted/register");
  const another = secondLogin.headers.get("set-cookie").split(";")[0];
  assert.notEqual(another, cookie);
  assert.ok((await post(finish, build(), code, another)).status >= 400);
  assert.ok((await post(finish, build(false), code)).status >= 400);
  assert.equal((await readDevice()).device_state, "started");
  const result = await post(finish, build(), code);
  assert.equal(result.status, 201);
  assert.equal((await result.json()).credential_id, credentialId);
  if (signedDevices) assert.equal(deliverDevice(grant,"withdraw"),"completed");
  assert.ok((await post(finish, build(), code)).status >= 400);
  assert.ok((await post("options", {}, code)).status >= 400);
  assert.deepEqual(await readDevice(true), { status: "verified", device_state: "registered", credential_count:1 });
  console.log("PASS empty device registry -> private registration -> verified WebAuthn credential");
  return { device, credentialId };
}

async function registerBackup({ auth, bindingRef, cookie, session, device, credentialId }) {
  const desktop = (backup = false) =>
    verifyDesktop(auth, bindingRef, undefined, backup ? ["device", "backup"] : ["device"]);
  const entry = await desktop(true);
  assert.deepEqual(entry, {
    status: "awaiting_owner",
    device_state: "registered",
    credential_count: 1,
    owner_url: origin + "/merchant/trusted/backup",
  });
  const page = await request("/merchant/trusted/backup");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /navigator.credentials.create/);
  assert.match(html, /navigator.credentials.get/);
  assert.doesNotMatch(html, /x-registration-authorization/);
  const second = await login("/merchant/trusted/backup");
  assert.equal(second.headers.get("location"), "/merchant/trusted/backup");
  const other = second.headers.get("set-cookie").split(";")[0];
  const post = async (action, body, who = cookie, from = origin) => {
    const authSession =
      who === cookie
        ? await session()
        : await request("/merchant/api/session", { headers: { cookie: who } });
    return request("/merchant/api/v1/webauthn/backup/" + action, {
      method: "POST",
      headers: {
        cookie: who,
        origin: from,
        "content-type": "application/json",
        "x-csrf-token": (await authSession.json()).csrf_token,
      },
      body: JSON.stringify(body),
    });
  };
  assert.equal((await post("options", {}, cookie, "https://other.app.workbuddy.host")).status, 403);
  const start = await post("options", {});
  assert.equal(start.status, 200);
  const { request_id, options } = await start.json();
  assert.deepEqual(
    options.excludeCredentials.map((c) => c.id),
    [credentialId],
  );
  const next = testCredential(options);
  const stage = { request_id, response: next.build() };
  assert.ok((await post("stage", stage, other)).status >= 400);
  assert.ok((await post("stage", { request_id, response: next.build(false) })).status >= 400);
  const staged = await post("stage", stage);
  assert.equal(staged.status, 200);
  const proof = await staged.json();
  assert.match(proof.request_ref,/^backup_[a-f0-9]{64}$/);
  const lookup = () => post("receipt", {request_ref:proof.request_ref});
  assert.deepEqual(await (await lookup()).json(),{status:"unverified"});
  assert.deepEqual(
    proof.allow_credentials.map((c) => c.id),
    [credentialId],
  );
  assert.equal((await desktop()).credential_count, 1);
  assert.ok(
    (
      await post("confirm", {
        request_id,
        assertion: signChallenge(proof, next.device, next.credentialId),
      })
    ).status >= 400,
  );
  assert.ok(
    (
      await post("confirm", {
        request_id,
        assertion: signChallenge(proof, device, credentialId, 1),
      })
    ).status >= 400,
  );
  const signed = { request_id, assertion: signChallenge(proof, device, credentialId) };
  assert.ok((await post("confirm", signed, other)).status >= 400);
  assert.equal((await desktop()).credential_count, 1);
  const saved = await post("confirm", signed);
  assert.equal(saved.status, 201);
  assert.deepEqual(await saved.json(), { status: "registered", credential_count: 2 });
  const receipt = await (await lookup()).json();
  assert.deepEqual(receipt,{status:"completed",credential_state:"registered",retired:0,completed_at:receipt.completed_at});
  assert.ok(Number.isFinite(Date.parse(receipt.completed_at)));
  assert.ok((await post("confirm", signed)).status >= 400);
  assert.deepEqual(await desktop(), {
    status: "verified",
    device_state: "registered",
    credential_count: 2,
  });
  console.log(
    "PASS existing credential signed backup registration, only two active, no approval submitted",
  );
  return {...next, receiptRef:proof.request_ref};
}

async function signOneDecision({ descriptor, cookie, session, device, credentialId, expected = 202 }) {
  const post = async (path, value) => {
    const sessionData = await (await session()).json();
    return request("/merchant/api/v1/" + path, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "content-type": "application/json",
        "x-csrf-token": sessionData.csrf_token,
      },
      body: JSON.stringify(value),
    });
  };
  const opts = await post("confirmations/" + descriptor.confirmation_id + "/assertion-options", {});
  assert.equal(opts.status, 200);
  const options = await opts.json();
  assert.equal(options.rp_id, new URL(origin).hostname);
  assert.ok(options.allow_credentials.some((c) => c.id === credentialId));
  const assertion=signChallenge(options,device,credentialId);
  const decided = await post("approvals/" + descriptor.candidate_id + "/decisions", {
    confirmation_id: descriptor.confirmation_id,
    decision: descriptor.decision,
    expected_version: descriptor.expected_version,
    assertion,
  });
  assert.equal(decided.status, expected);
}
async function rejectOldDraft({
  cookie,
  session,
  device,
  credentialId,
  bindingRef,
  oldDraft,
  existing,
}) {
  const candidate_id = oldDraft.candidate_id;
  const query = { section: "approvals", candidate_id };
  const unauthorized = await adapter(existing);
  assert.equal((await unauthorized.callTool("kiwi_merchant_store_activity", query)).isError, true);
  const auth = await authorizeAdapter(cookie, ["merchant:read", "merchant:activity-read"]);
  const call = async (action) => {
    const result = await verifyDesktop(auth, bindingRef, { action, candidate_id }, ["approval"]);
    assert.doesNotMatch(
      JSON.stringify(result),
      /SKU-1|旧标题|changes|preconditions|request_ref|confirmation_id/,
    );
    return result;
  };
  const first = await call("status");
  assert.equal(first.candidate_status, "pending_approval");
  assert.equal(first.owner_url, undefined);
  const proposal = await call("review_rejection");
  assert.equal(proposal.status, "awaiting_owner");
  const url = new URL(proposal.owner_url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, "/merchant/trusted/review");
  assert.equal(url.searchParams.get("reject"), candidate_id);
  const page = await request(url.pathname + url.search, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /查看待拒绝的变更/);
  const revision = url.searchParams.get("revision");
  const prepare = async (decision, rejection_review) => {
    const { csrf_token } = await (await session()).json();
    return request("/merchant/api/v1/confirmations", {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json", "x-csrf-token": csrf_token },
      body: JSON.stringify({ decision, candidate_id, rejection_review }),
    });
  };
  assert.equal((await prepare("approve", revision)).status, 403);
  assert.equal((await prepare("reject", "0".repeat(64))).status, 403);
  const confirmation = await prepare("reject", revision);
  assert.equal(confirmation.status, 201);
  const ref = (await confirmation.json()).request_ref;
  const frozen = await request("/merchant/api/v1/confirmations/by-ref/" + ref, {
    headers: { cookie },
  });
  assert.equal(frozen.status, 200);
  const descriptor = await frozen.json();
  assert.equal(descriptor.decision, "reject");
  assert.equal(descriptor.candidate_id, candidate_id);
  assert.equal(descriptor.snapshot.tool, oldDraft.tool);
  assert.deepEqual(descriptor.snapshot.arguments, oldDraft.arguments);
  assert.deepEqual(await call("status"), first);
  await signOneDecision({ descriptor, cookie, session, device, credentialId });
  const deadline = Date.now() + 16000;
  let receipt;
  do {
    receipt = await call("status");
    if (receipt.operation_status === "succeeded") break;
    await new Promise((ok) => setTimeout(ok, 200));
  } while (Date.now() < deadline);
  assert.equal(receipt.candidate_status, "rejected");
  assert.equal(receipt.decision, "reject");
  assert.equal(receipt.operation_status, "succeeded");
  assert.match(receipt.operation_id, /^wop_[a-f0-9]{32}$/);
  assert.deepEqual(await call("review_rejection"), receipt);
  assert.ok((await prepare("reject", revision)).status >= 400);
  console.log(
    "PASS original product draft: read-only locator, signed rejection, worker execution and desktop receipt",
  );
  return { call, receipt, reviewPath: url.pathname + url.search };
}
async function declineOldCounter({ pending, queue, cookie, session, bindingRef, existing }) {
  const client = await adapter(existing);
  assert.equal(
    (await client.callTool("kiwi_merchant_legacy_quote_review", { action: "list" })).isError,
    true,
  );
  const auth = await authorizeAdapter(cookie, ["merchant:read", "merchant:legacy-counter-review"]);
  const run = (input) => verifyDesktop(auth, bindingRef, input);
  const listed = await run({ action: "list" });
  assert.equal(listed.total, 1);
  const item = listed.items[0];
  assert.equal(item.approval_id, pending.approval_id);
  assert.equal(item.unverified_buyer, true);
  assert.equal(item.buyer_offer_minor, 1100);
  const { approval_id, negotiation_id, sku, currency, unit, quantity, buyer_offer_minor } = item;
  const choice = {
    action: "reject_legacy",
    approval_id,
    negotiation_id,
    sku,
    currency,
    unit,
    quantity,
    buyer_offer_minor,
  };
  const scoped = await adapter(auth.result.access_token);
  const wrong = await scoped.callTool("kiwi_merchant_legacy_quote_review", {
    ...choice,
    action: "approve_counter",
    price: "11.00",
  });
  assert.ok(wrong.isError || wrong.structuredContent?.status === "invalid");
  assert.equal(
    (await scoped.callTool("kiwi_merchant_quote_review", { action: "list" })).isError,
    true,
  );
  const noDevice = await scoped.callTool("kiwi_merchant_legacy_quote_review", choice);
  assert.equal(noDevice.structuredContent?.code, "DEVICE_REQUIRED");
  const { device, credentialId } = await registerFirstDevice({ auth, bindingRef, cookie, session });
  assert.equal(queue.list("pending").length, 1);
  const proposal = await run(choice);
  assert.equal(proposal.status, "awaiting_device");
  const url = new URL(proposal.confirmation_url);
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, "/merchant/trusted/confirm");
  const page = await request(url.pathname + url.search, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /拒绝旧版还价/);
  const ref = url.searchParams.get("ref");
  const projection = await request("/merchant/api/v1/confirmations/by-ref/" + ref, {
    headers: { cookie },
  });
  assert.equal(projection.status, 200);
  const descriptor = await projection.json();
  const frozen = descriptor.snapshot.arguments;
  assert.equal(frozen.action, "reject_legacy");
  assert.equal(frozen.approval_id, approval_id);
  assert.equal(frozen.unverified_buyer, true);
  assert.equal(frozen.approved_minor, undefined);
  assert.doesNotMatch(JSON.stringify(descriptor), /floor_minor|buyer_message_id|signed_counter/);
  assert.equal(queue.list("pending").length, 1);
  await signOneDecision({ descriptor, cookie, session, device, credentialId });
  const deadline = Date.now() + 16000;
  while (queue.list("pending").length && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 200));
  const receipt = await run({ action: "status", approval_id });
  assert.equal(receipt.item.status, "rejected");
  assert.equal(receipt.item.operation_id, proposal.operation_id);
  assert.equal(queue.list("rejected").length, 1);
  assert.equal(queue.list("approved").length, 0);
  assert.equal(queue.list("rejected")[0].approved_minor, undefined);
  console.log("PASS legacy quote rejected through desktop, owner device and worker");
  const backup=await registerBackup({auth,bindingRef,cookie,session,device,credentialId});
  return { decisionRef: receipt.item.operation_id, device, credentialId, backup };
}

async function prepareBaseline() {
  if (published) return installHistoricalCloud({ archive: resolve(args[1]), root: programRoot, artifact: old });
  const history = resolve(args[1] ?? root);
  const archive = join(scratch, "source.tar");
  execFileSync("git", [
    "-C",
    history,
    "archive",
    "--format=tar",
    "-o",
    archive,
    baseline,
    "src",
    "package.json",
    "tsconfig.json",
  ]);
  execFileSync("tar", ["-xf", archive, "-C", old]);
  assert.equal(read(join(old, "package.json")).version, "0.12.43");
  symlinkSync(join(root, "node_modules"), join(old, "node_modules"), "dir");
  await build({
    absWorkingDir: old,
    entryPoints: ["src/**/*.ts"],
    outbase: "src",
    outdir: join(old, "dist"),
    platform: "node",
    target: "node22",
    format: "esm",
  });
  return { source: "historical_sources", version: read(join(old, "package.json")).version, source_commit: baseline };
}

async function rehearse() {
  for (const dir of [old, data, app]) mkdirSync(dir, { mode: 0o700 });
  const baselineProgram = await prepareBaseline();
  if(signedDevices){
    installReceiver();
    assert.equal(supportsDeviceAuthority(old,baselineProgram.version),false);
    console.log("PASS signed device compatibility accepts candidate and holds unmodified legacy package");
  }
  console.log("PASS prepared", baselineProgram.version, "baseline", baselineProgram.source);
  const weixin = await verifyWeixinContinuity({ old, root, scratch, load });
  const { writeAdminCredentials } = await load(old, "auth/merchant-sessions");
  writeAdminCredentials(data, { principalId: actor, merchantId: owner, password });
  const initial = prepareLegacyShop({ profile, productFile, owner, actor, merchant, catalog });
  await boot(old);
  assert.match(await (await request("/merchant/")).text(), /商家工作台/);
  const signedIn = await login("/merchant/");
  assert.equal(signedIn.status, 303);
  const cookie = signedIn.headers.get("set-cookie").split(";")[0];
  const session = async () => request("/merchant/api/session", { headers: { cookie } });
  assert.equal((await session()).status, 200);
  const promotionContext = {
    Clock: (await load(old, "merchant/clock-safety")).ClockSafetyStore,
    LegacyPromotions: (await load(old, "merchant/promotion-store")).MerchantPromotionStore,
    database: join(data,"state.sqlite"), owner, actor, session, request, cookie, origin,
  };
  const promotions = await seedPromotions(promotionContext);
  const linkedRequests = await seedLinkedApprovals(promotionContext,{
    sessions:await load(old,"auth/merchant-sessions"),
    MerchantGrantStore:(await load(old,"merchant/grant-store")).MerchantGrantStore,
    createVerifiedActorContext:(await load(old,"merchant/application/actor")).createVerifiedActorContext,
    oauth:join(data,"oauth.sqlite"),
  });
  const ownerRequests=await seedOwnerDecisions(promotionContext,{
    MerchantFeedStore:(await load(old,"merchant/feed-store")).MerchantFeedStore,
    MerchantGrantStore:(await load(old,"merchant/grant-store")).MerchantGrantStore,
    createVerifiedActorContext:(await load(old,"merchant/application/actor")).createVerifiedActorContext,
  });
  const existing = token(await load(old, "auth/merchant-oauth"), "merchant:read");
  await adapter(existing);
  const response = await request("/.well-known/agent-card.json");
  assert.equal(response.status,200);
  approvedCard = await response.json();
  assert.ok(approvedCard.securitySchemes?.["kiwi-signature"]?.publicKeyPem);
  await stop();
  const enrollment = join(data, "merchant-enrollments.json");
  const keyFile = join(data, "a2a-signing-key.json");
  save(enrollment, {
    version: 1,
    sessions: [
      {
        enrollment_id: "enr_rehearsal",
        frozen_card: approvedCard,
        preview_digest: contentDigest(approvedCard),
        runtime_origin: origin,
        key_thumbprint: publicKeyThumbprint(read(keyFile).publicKeyPem),
        expires_at: now(),
        status: "published",
        merchant_id: merchant,
        catalog_origin: catalog,
        catalog_agent_id: agent,
        binding_id: bindingId,
        binding_version: 1,
        card_revision: 1,
        generation: 1,
      },
    ],
    consumed: [],
  });
  const { createMerchantConnectionService } = await load(root, "cloud/connect-service");
  const cardReader = createMerchantConnectionService({
    dataDir:data, publicOrigin:origin, catalogUrl:catalog, fetchImpl:catalogRead,
  });
  const verified = await cardReader.readPublishedName();
  assert.ok(verified && verified.name===approvedCard.name &&
    verified.binding.approvedCardDigest===contentDigest(approvedCard),"original public preview");
  console.log("PASS historical runtime card matches the signed store and the original public card");
  const { createFileListingPublicationService: openLegacy } = await load(
    old,
    "cloud/file-listing-publication",
  );
  const legacyOptions = {
    discoveryOnly: true,
    dataDir: data,
    productsFile: productFile,
    profile: { owner_id: owner },
    catalogUrl: catalog,
    publicOrigin: origin,
    fetchImpl: catalogRead,
  };
  const originalPublisher = openLegacy(legacyOptions);
  const legacyDraft = await originalPublisher.preview([{ sku: "SKU-1", category: "五金" }]);
  simulateLostReply = true;
  const lost = await originalPublisher.commit(legacyDraft.draft_id, legacyDraft.digest);
  simulateLostReply = false;
  assert.equal(lost.pending, 1);
  assert.equal(priorDispatch, 1);
  priorDigest = legacyDraft.items[0].listing_digest.slice(7);
  const { NegotiationApprovalStore } = await load(old, "a2a/server/negotiation-approvals");
  const queue = NegotiationApprovalStore.forDataDir(data);
  const pending = queue.recordPending({
    negotiation_id: "neg_trial",
    sku: "SKU-1",
    currency: "CNY",
    quantity: 1,
    unit: "件",
    buyer_offer_minor: 1100,
    ttl_seconds: 1800,
  });
  const { openMerchantOperationsFacade } = await load(old, "merchant-core/ops/facade");
  const opsDb = new DatabaseSync(join(data, "state.sqlite"));
  const { WriteApprovalCandidateStore } = await load(old, "agent/merchant/action-candidate");
  const oldDraft = new WriteApprovalCandidateStore({ db: opsDb, principalId: actor, now }).create({
    tool: "draft_product_change",
    risk: "write_catalog",
    arguments: { sku: "SKU-1", changes: { title: "未采用的旧标题" } },
    preconditions: { sku: "SKU-1", title: "演练商品1" },
    expires_at: new Date(Date.now() + 1800000).toISOString(),
  });
  const legacyStore = new WriteApprovalCandidateStore({ db: opsDb, principalId: actor, now });
  const money = { currency:"CNY", amount_minor:"1299", currency_table_version:"kiwi-workbench-currency-v1-2026-09-21" };
  const oldChanges = [
    ["kiwi_merchant_prepare_inventory_update", {sku:"SKU-1",stock:19}],
    ["kiwi_merchant_prepare_listing_change", {sku:"SKU-1",paused:true}],
    ["kiwi_workbench_product_money_update_exact", {sku:"SKU-1",money,expected_authority_version:1}],
    ["kiwi_workbench_product_create_exact", {sku:"SKU-3",title:"第三件模拟商品",money,stock:6,expected_authority_version:1}],
  ].map(([tool,values])=>legacyStore.create({
    tool,risk:"write_catalog",arguments:values,preconditions:{sku:values.sku,authority_version:1},
    expires_at:new Date(Date.now()+1800000).toISOString(),
  }));
  const ops = openMerchantOperationsFacade({ db: opsDb, merchantId: owner, now });
  // The old page can hold duplicate external numbers under different
  // sources. The conversation must never silently pick either result.
  const oldNumber = "ORDER-SAME-0008";
  const oldManual = ops.recordManualOrder({
    source_namespace: "offline",
    source_account_id: "private-account",
    external_order_id: oldNumber,
    reported_by: actor,
    observed_at: now(),
    lines: [{ line_id: "first", sku: "SKU-1", quantity: 1, amount_minor: 3270 }],
    currency: "CNY",
    total_minor: 3270,
    fulfillment_status: "已发货",
  });
  const [oldCsv] = ops.recordCsvOrderReport({
    reportedBy: actor,
    observedAtFallback: now(),
    csv: [
      "source_namespace,source_account_id,external_order_id,line_id,sku,quantity,amount_minor,observed_at,currency,total_minor,payment_status",
      [
        "legacy-csv",
        "private-account",
        oldNumber,
        "line",
        "SKU-2",
        "1",
        "3791",
        now(),
        "CNY",
        "3791",
        "paid",
      ].join(","),
    ].join("\n"),
  });
  const plan = ops.createPlan({
    sku: "SKU-1",
    source: "file-product-table",
    source_account_id: owner,
    effective_from: now(),
    conditions: { allowed_units: ["件"] },
    actions: {},
    authorization: { owner: actor, scopes: [] },
  });
  const secondPlan=ops.createPlan({
    sku:"SKU-2", source:"file-product-table",source_account_id:owner,
    effective_from:new Date(Date.now()-60000).toISOString(),
    conditions:{allowed_units:["件"],quantity_min:2}, actions:{},
    authorization:{owner:actor,scopes:[]},
  });
  ops.pausePlan(secondPlan.plan_id,1,actor);
  const protectedPlan=ops.createPlan({
    sku:"SKU-1",source:"legacy-source",source_account_id:"fixture-private-account",
    effective_from:new Date(Date.now()-120000).toISOString(),
    conditions:{allowed_units:["件"]},actions:{publish_quote:true},
    private_rules_ref:"fixture-private",authorization:{owner:actor,scopes:["publish_quote"]},
  });
  const todo = ops.scheduleFollowUp({
    opportunity_id: "op_fixture",
    action_type: "merchant_todo",
    trigger_event: "owner_requested",
    max_attempts: 1,
    due_at: new Date(Date.now() + 3600000).toISOString(),
    payload: {},
  });
  opsDb.close();
  const pins = [
    productFile,
    keyFile,
    enrollment,
    join(data, "merchant-identity.json"),
    join(data, "admin-credentials.json"),
  ];
  const original = pins.map(digest);
  let planRevision = 1;
  const check = async () => {
    assert.deepEqual(pins.map(digest), original);
    assert.equal((await session()).status, 200);
    const after = new DatabaseSync(join(data, "state.sqlite"), { readOnly: true });
    try {
      assert.equal(
        after
          .prepare(
            "SELECT revision FROM merchant_operating_plans WHERE merchant_id=? AND plan_id=?",
          )
          .get(owner, plan.plan_id).revision,
        planRevision,
      );
      assert.equal(
        after
          .prepare("SELECT status FROM followup_tasks WHERE merchant_id=? AND task_id=?")
          .get(owner, todo.task_id).status,
        "PENDING",
      );
    } finally {
      after.close();
    }
    await adapter(existing);
  };
  const pilot = { KIWI_WORKBUDDY_CHAT_PILOT_OWNER: owner };
  const mode = async (accessToken) => {
    const client = await adapter(accessToken);
    const reply = await client.callTool("kiwi_merchant_store_status", {});
    assert.equal(reply.structuredContent?.local_products, 2);
    return reply.structuredContent;
  };
  await boot(root);
  await check();
  assert.equal((await mode(existing)).entry_mode, "legacy");
  assert.equal((await mode(existing)).entry_source, "legacy");
  assert.equal(queue.list("pending")[0].approval_id, pending.approval_id);
  await boot(root, pilot);
  assert.equal((await mode(existing)).pilot_status, "pending_approval");
  assert.match(await (await request("/merchant/")).text(), /商家工作台/);
  const bindingRef = (await mode(existing)).binding_ref;
  assert.match(bindingRef, /^bound_[a-f0-9]{64}$/);
  const { decisionRef, device, credentialId, backup } = await declineOldCounter({
    pending,
    queue,
    cookie,
    session,
    bindingRef,
    existing,
  });
  await boot(root, pilot);
  assert.equal((await mode(existing)).pilot_status, "pending_approval");
  const productDecision = await rejectOldDraft({
    cookie,
    session,
    device:backup.device,
    credentialId:backup.credentialId,
    bindingRef,
    oldDraft,
    existing,
  });
  await check();
  await boot(root, pilot);
  assert.deepEqual(await productDecision.call("status"), productDecision.receipt);
  assert.equal((await mode(existing)).pilot_status,"pending_approval");
  const oldChangeReceipts = [];
  for (const draft of oldChanges) {
    const decision = await rejectOldDraft({cookie,session,device,credentialId,bindingRef,oldDraft:draft,existing});
    oldChangeReceipts.push(decision.receipt);
  }
  await check();
  await boot(root,pilot);
  assert.equal((await mode(existing)).pilot_status,"pending_approval");
  const ownerDecisions=await verifyOwnerDecisions({
    ...promotionContext, device, credentialId, bindingRef, authorizeAdapter, verifyDesktop, signOneDecision,
    restart: () => boot(root,pilot),
  },ownerRequests);
  const checkPromotionRollback = await verifyPromotionDecisions({
    ...promotionContext, device, credentialId, bindingRef, authorizeAdapter, verifyDesktop, signOneDecision,
    restart: () => boot(root,pilot),
  },promotions);
  const checkLinkedRollback=await verifyLinkedApprovals({
    ...promotionContext, device, credentialId, bindingRef, authorizeAdapter, verifyDesktop, signOneDecision,
    restart: () => boot(root,pilot),
  },linkedRequests);
  await check();
  await boot(root,pilot);
  assert.equal((await mode(existing)).pilot_status, "desktop_authorization_required");
  const {checkRollback,...resumeDecision}=await verifyResumeDecision({
    cookie,session,device,credentialId,bindingRef,authorizeAdapter,verifyDesktop,
    signOneDecision,request,origin,
    restart:()=>boot(root,pilot),
  });
  await check();
  assert.equal((await mode(existing)).pilot_status, "desktop_authorization_required");
  console.log("PASS interrupted service approvals resumed without duplicate candidates or decisions");
  const checkChatPromotions = await verifyChatPromotions({
    ...promotionContext, device, credentialId, bindingRef, authorizeAdapter, verifyDesktop, signOneDecision,
    restart: () => boot(root,pilot),
  });
  await check();
  const desktopAuth = await authorizeAdapter(cookie);
  const granted = desktopAuth.result.access_token;
  assert.equal((await mode(granted)).entry_mode, "legacy");
  trusted = false;
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "binding_not_verified");
  trusted = true;
  await boot(root, pilot);
  const held = await mode(granted);
  const checkHeld = async reason => {
    await assert.rejects(verifyDesktop(desktopAuth, held.binding_ref), error => {
      assert.equal(error.code, 2);
      assert.deepEqual(JSON.parse(error.stdout), {
        status: "blocked", code: "CUTOVER_HELD", entry_mode: "legacy", reason,
      });
      return true;
    });
    assert.equal((await mode(granted)).entry_mode, "legacy");
  };
  await checkHeld("pending_publication");
  assert.equal(held.pilot_status, "pending_publication");
  assert.equal(checkPublicationRollback(data), "pending");
  assert.equal(held.entry_mode, "legacy");
  const review = async () =>
    (await (await adapter(granted)).callTool("kiwi_merchant_publication_review", {}))
      .structuredContent;
  const mismatch = await review();
  assert.equal(mismatch.status, "pending");
  assert.equal(mismatch.uncertain_items, 1);
  assert.equal(mismatch.recovered_items, 0);
  assert.doesNotMatch(
    JSON.stringify(mismatch),
    /SKU-1|lst_original|演练商品|binding_rehearsal|flp_/,
  );
  acceptOriginal = true;
  // A restart must not silently modify the store even when a match now exists.
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "pending_publication");
  assert.equal(checkPublicationRollback(data), "pending");
  const settled = await review();
  assert.equal(settled.status, "clear");
  assert.equal(settled.recovered_items, 1);
  assert.equal(checkPublicationRollback(data), "clear");
  console.log("PASS offline upgrade check held original publication until explicit reconciliation");
  assert.equal((await review()).recovered_items, 0);
  assert.equal((await mode(granted)).entry_mode, "legacy");
  await boot(root, pilot);
  const untested = await mode(granted);
  assert.equal(untested.entry_mode, "legacy");
  assert.equal(untested.pilot_status, "desktop_read_required");
  const checkRead = async () => {
    const checked = await verifyDesktop(desktopAuth, untested.binding_ref);
    assert.deepEqual(checked, {
      status: "verified",
      entry_mode: "legacy",
      products_checked: 2,
      public_card_checked: true,
      cutover_check: "restart_required",
      excel_authorized: true,
    });
    assert.equal((await mode(granted)).entry_mode, "legacy");
  };
  await checkRead();
  if(signedDevices){
    const pin=readDevicePin(data,origin);
    assert.match(pin,/^[a-f0-9]{64}$/);
    for(const key of [undefined,"f".repeat(64)]){
      await boot(root,{...pilot,KIWI_WORKBUDDY_DEVICE_AUTHORITY_PUBLIC_KEY_HEX:key});
      const held=await mode(granted);
      assert.equal(held.pilot_status,"device_authority_unverified");
      await checkHeld("device_authority_unverified");
      assert.equal(held.entry_mode,"legacy");
      assert.equal(JSON.stringify(held).includes(pin),false);
      assert.equal(JSON.stringify(held).includes(devicePublic),false);
      assert.equal(readDevicePin(data,origin),pin);
      await check();
      await boot(root,pilot);
      assert.equal((await mode(granted)).pilot_status,"desktop_read_required");
      assert.equal(readDevicePin(data,origin),pin);
      await checkRead();
    }
    await stop();
    const offline = (target,version) => {
      const extra=target?["--target-root",target,"--target-version",version]:[];
      const result=spawnSync(process.execPath,[join(root,"scripts/check-approval-rollback.mjs"),
        "--data-dir",data,"--include-publications",...extra], {
          cwd:scratch,env:{PATH:process.env.PATH,HOME:scratch},encoding:"utf8",timeout:10000,
        });
      const report=JSON.parse(result.stdout);
      assert.doesNotMatch(result.stdout,/public_key|fingerprint|bound_|https:|merchant-trial/);
      assert.equal(result.status,report.status==="clear"?0:1);
      return report;
    };
    const candidate=join(receiverRoot,"program"),version=read(join(candidate,"package.json")).version;
    assert.equal(offline().device_authority,"target_required");
    const originalCheck=offline(old,baselineProgram.version);
    assert.equal(originalCheck.device_authority,"unsupported");
    assert.equal(originalCheck.status,"hold");
    assert.equal(offline(candidate,version).device_authority,"compatible");
    const originalReceiver=readFileSync(receiver);
    try {
      writeFileSync(receiver,"// simulated incompatible receiver");
      assert.equal(offline(candidate,version).device_authority,"unsupported");
      await boot(root,pilot);
      assert.equal((await mode(granted)).pilot_status,"device_authority_unverified");
      assert.equal((await mode(granted)).entry_mode,"legacy");
      assert.equal(readDevicePin(data,origin),pin);
      await check();
    } finally {
      await stop();
      writeFileSync(receiver,originalReceiver);
    }
    await boot(root,pilot);
    assert.equal((await mode(granted)).pilot_status,"desktop_read_required");
    await checkRead();
    console.log("PASS missing or replaced verifier and altered receiver held original entry, original restored");
  }
  const priorCardReads = cardReads;
  cardMode = "changed";
  await assert.rejects(verifyDesktop(desktopAuth, untested.binding_ref),error=>{
    assert.equal(error.code,2);
    assert.deepEqual(JSON.parse(error.stdout),{status:"unverified",code:"CHECK_PUBLIC_CARD"});
    return true;
  });
  assert.ok(cardReads>priorCardReads);
  assert.equal((await mode(granted)).entry_mode,"legacy");
  cardMode="original";
  await boot(root,pilot);
  assert.equal((await mode(granted)).pilot_status,"desktop_read_required");
  for (const failure of ["changed","unavailable"]) {
    cardMode="original";
    await checkRead();
    cardMode=failure;
    await boot(root,pilot);
    const refused=await mode(granted);
    assert.equal(refused.pilot_status,"public_card_unverified");
    assert.equal(refused.entry_mode,"legacy");
    cardMode="original";
    await boot(root,pilot);
    assert.equal((await mode(granted)).pilot_status,"desktop_read_required");
  }
  console.log("PASS same-revision card change and unavailable publication held, original proof required again");
  // Simulate an old process stopping after approval and before claiming
  // execution. There is no pending decision, outbox or operation to count.
  await checkRead();
  const beforeApproval = digest(productFile);
  const withApprovals = (run) => {
    const db = new DatabaseSync(join(data, "state.sqlite"));
    try {
      return run(new WriteApprovalCandidateStore({ db, principalId: actor, now }));
    } finally {
      db.close();
    }
  };
  const interruptedDecision = withApprovals((store) => {
    const candidate = store.create({
      tool: "draft_product_change", risk: "write_catalog",
      arguments: { sku: "SKU-1", changes: { title: "不应自动改写" } },
      preconditions: { sku: "SKU-1", title: "演练商品1" },
      expires_at: new Date(Date.now() + 1800000).toISOString(),
    });
    return store.markApproved(candidate.candidate_id);
  });
  // The startup result predates this synthetic decision. The live review
  // must re-read the store and cannot use the prior successful observation.
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  await checkHeld("pending_reconciliation");
  assert.equal(read(join(data, "workbuddy-migration-check.json")).phase, "inactive");
  await stop();
  assert.equal(checkApprovalRollback(data), "in_flight");
  console.log("PASS live desktop review held a new unclaimed decision without a restart or a new admission");
  await boot(root, pilot);
  const approvalHold = await mode(granted);
  assert.equal(approvalHold.entry_mode, "legacy");
  assert.equal(approvalHold.pilot_status, "pending_reconciliation");
  await stop();
  assert.equal(digest(productFile), beforeApproval);
  withApprovals((store) => {
    assert.deepEqual(store.get(interruptedDecision.candidate_id), interruptedDecision);
    assert.equal(store.executionWasClaimed(interruptedDecision.candidate_id), false);
    // Resolve only this synthetic fixture while the test Runtime is stopped.
    store.supersede(interruptedDecision.candidate_id);
  });
  assert.equal(checkApprovalRollback(data), "clear");
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  console.log("PASS approved but unclaimed legacy command held admission and rollback without execution");
  // A newer check supersedes the previous pass even if it never finishes,
  // or the inventory changes and then returns to its earlier value.
  for (const interrupted of [true, false]) {
    await checkRead();
    const desktop = await adapter(granted);
    const list = async (migration) => {
      const result = await desktop.callTool("kiwi_merchant_list_products", {
        cursor: "0", limit: interrupted ? 1 : 2, ...(migration ? { migration: true } : {}),
      });
      assert.ok(!result.isError && result.structuredContent?.total === 2);
      return result.structuredContent;
    };
    const proofPath = join(data, "workbuddy-migration-check.json");
    const before = readFileSync(proofPath);
    await list(false);
    assert.deepEqual(readFileSync(proofPath), before);
    const page = await list(true);
    if (interrupted) {
      assert.equal(page.next_cursor, "1");
      assert.equal(page.migration_ticket, undefined);
    } else {
      assert.match(page.migration_ticket, /^[a-f0-9]{64}$/);
      const original = readFileSync(productFile);
      const changed = read(productFile);
      changed.products[0].stock += 1;
      try {
        save(productFile, changed);
        const rejected = await desktop.callTool(VERIFY_MIGRATION, {
          binding_ref: untested.binding_ref, count: 2, ticket: page.migration_ticket,
          digest: migrationDigest(untested.binding_ref, page.items),
        });
        assert.deepEqual(rejected.structuredContent, { status: "unverified", code: "CHECK_ORIGINAL_STORE" });
      } finally {
        writeFileSync(productFile, original);
      }
    }
    await boot(root, pilot);
    const restored = await mode(granted);
    assert.equal(restored.entry_mode, "legacy");
    assert.equal(restored.pilot_status, "desktop_read_required");
  }
  console.log("PASS unfinished and changed desktop rechecks retired the previous pass, ordinary reads preserved it");
  await checkRead();
  await stop();
  const previousTable = readFileSync(productFile);
  const edited = read(productFile);
  edited.products[0].stock += 1;
  save(productFile, edited);
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  await stop();
  writeFileSync(productFile, previousTable);
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  await checkRead();
  await boot(root, pilot);
  const live = await mode(granted);
  assert.equal(live.pilot_status, "enabled");
  assert.equal(live.entry_source, "pilot");
  assert.equal(live.entry_mode, "conversation");
  await verifyConversationEntry(request);
  await check();
  for (const route of [
    "/",
    "/merchant",
    "/merchant/",
    "/merchant/weixin",
    "/merchant/product-help.html",
    "/admin/pending",
    "/merchant/pending",
    "/admin/onboarding",
    "/admin/rfq",
  ]) {
    const res = await request(route + "?sharecode=do-not-reflect", { headers: { cookie } });
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.match(body, /WorkBuddy/);
    assert.doesNotMatch(body, /工作台|SKU-1|do-not-reflect|<script|href=|<form/);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal((await request("/admin/decision", { method: "POST" })).status, 405);
  assert.equal((await request("/merchant/api/session")).status, 401);
  assert.equal((await request("/merchant/trusted/confirm?ref=wcr_demo")).status, 200);
  assert.equal((await request("/merchant/trusted/register")).status, 200);
  assert.deepEqual(await verifyDesktop(desktopAuth,bindingRef,undefined,["device","backup"]),{
    status:"awaiting_owner", device_state:"registered", credential_count:2,
    owner_url:origin+"/merchant/trusted/backup",
  });
  assert.equal((await request("/.well-known/agent-card.json")).status, 200);
  assert.equal((await request("/readyz")).status, 200);
  assert.equal((await login("/merchant/")).headers.get("location"), "/");
  const reviewPath = productDecision.reviewPath;
  assert.equal((await login(reviewPath)).headers.get("location"), reviewPath);
  assert.equal((await login(reviewPath + "&next=external")).headers.get("location"), "/");
  assert.deepEqual(await productDecision.call("status"), productDecision.receipt);
  for (const page of ["/merchant/trusted/collection", "/merchant/trusted/weixin", "/merchant/trusted/backup"]) {
    assert.equal((await request(page)).status, 200);
    assert.equal((await login(page)).headers.get("location"), page);
    assert.equal((await login(page + "?next=external")).headers.get("location"), "/");
  }
  const upgrade = "/merchant/trusted/upgrade";
  assert.equal((await request(upgrade)).status, 404);
  assert.equal((await login(upgrade)).headers.get("location"), upgrade);
  assert.equal((await login(upgrade + "?target=other")).headers.get("location"), "/");
  assert.equal(live.managed_upgrade_available, false);
  assert.equal(live.runtime_version, read(join(root, "package.json")).version);
  const next = "/oauth/authorize?state=isolated";
  assert.equal((await login(next)).headers.get("location"), next);
  const confirm = "/merchant/trusted/confirm?ref=wcr_" + "a".repeat(43);
  assert.equal((await login(confirm)).headers.get("location"), confirm);
  const items = (await (await adapter(granted)).callTool("kiwi_merchant_list_products", {}))
    .structuredContent;
  assert.deepEqual(
    items.items.map((i) => [i.sku, i.price, i.stock]),
    initial.products.map((i) => [i.sku, i.price, i.stock]),
  );
  // Authorized local access to the same ops database survives a page-only cutover.
  const reader = await adapter(granted);
  const plans = await reader.callTool("kiwi_merchant_store_activity", { section: "plans" });
  const followups = await reader.callTool("kiwi_merchant_store_activity", { section: "followups" });
  assert.equal(plans.structuredContent.items[0].plan_id, plan.plan_id);
  assert.equal(plans.structuredContent.total,3);
  assert.equal(plans.structuredContent.items.find(p=>p.plan_id===protectedPlan.plan_id).plan_access,"protected");
  assert.doesNotMatch(JSON.stringify(plans.structuredContent),/fixture-private|private_rules|publish_quote/);
  assert.equal(followups.structuredContent.items[0].task_id, todo.task_id);
  const verifyInventory = async () => {
    const sample=initial.products[1];
    const report=await verifyDesktop(desktopAuth,bindingRef,{sku:sample.sku,quantity:sample.stock+1},["inventory"]);
    assert.equal(report.status,"verified");
    assert.equal(report.source,"file-product-table");
    assert.equal(report.source_declaration,"different");
    assert.equal(report.recorded_stock,sample.stock);
    assert.equal(report.comparison,"below_requested");
    assert.equal(report.record_updated_at,sample.updated_at);
    assert.deepEqual(read(productFile).products[1],sample);
  };
  await verifyInventory();
  const floorCommand=async input=>{
    const reply=await verifyDesktop(desktopAuth,bindingRef,input,["floor"]);
    assert.doesNotMatch(JSON.stringify(reply).replace(/T\d\d:\d\d:\d\d\.\d{3}Z/g,""),/8\.73|25\.17|price_floors|private_floor|discount|digest|SKU-2/);
    return reply;
  };
  const floorLink=await floorCommand({action:"manage",scope:"product",sku:"SKU-2"});
  assert.equal(floorLink.status,"awaiting_owner");
  const floorPath="/merchant/trusted/review?floor="+floorLink.request_id;
  assert.equal(floorLink.owner_url,origin+floorPath);
  assert.equal((await login(floorPath)).headers.get("location"),floorPath);
  assert.equal((await login(floorPath+"&next=external")).headers.get("location"),"/");
  const floorShell=await request(floorPath);
  assert.equal(floorShell.status,200);
  assert.match(await floorShell.text(),/确认保存新底价/);
  const floorPost=async(action,fields={},who=cookie,site=origin)=>{
    const headers={origin:site,"content-type":"application/json"};
    if(who){
      headers.cookie=who;
      headers["x-csrf-token"]=(await (await request("/merchant/api/session",{headers:{cookie:who}})).json()).csrf_token;
    }
    const response=await request("/merchant/api/v1/policy/private-floor",{method:"POST",headers,
      body:JSON.stringify({action,request_id:floorLink.request_id,...fields})});
    const text=await response.text();
    assert.doesNotMatch(text,/8\.73(?:0+)?["，}]|25\.17["，}]|price_floors|min_unit_price_private|floor_receipt/);
    return {status:response.status,data:JSON.parse(text)};
  };
  assert.equal((await floorPost("inspect",{},null)).status,401);
  assert.equal((await floorPost("inspect",{},cookie,"https://different.example")).status,403);
  const floorView=await floorPost("inspect");
  assert.equal(floorView.status,200);
  assert.equal(floorView.data.configured,false);
  assert.equal(floorView.data.sku,"SKU-2");
  const floorFile=join(data,"policy-overrides.json");
  const floorInitial=existsSync(floorFile)?digest(floorFile):null;
  const floorFields={mode:"set",amount:"8.73",snapshot:floorView.data.snapshot};
  assert.equal((await floorPost("confirm",floorFields)).status,409);
  assert.equal((await floorPost("preview",{...floorFields,amount:"25.17"})).status,409);
  const floorPreview=await floorPost("preview",floorFields);
  assert.equal(floorPreview.status,200);
  const floorSave={...floorFields,snapshot:floorPreview.data.snapshot};
  const otherOwner=(await login(floorPath)).headers.get("set-cookie").split(";")[0];
  assert.equal((await floorPost("confirm",floorSave,otherOwner)).status,409);
  assert.equal((await floorPost("confirm",{...floorSave,amount:"8.74"})).status,409);
  assert.equal(existsSync(floorFile)?digest(floorFile):null,floorInitial);
  const floorConfirmed=await floorPost("confirm",floorSave);
  assert.deepEqual(floorConfirmed,{status:200,data:{status:"applied"}});
  assert.equal((await floorPost("confirm",floorSave)).status,409);
  const floorVersion=digest(floorFile);
  assert.ok(read(floorFile).policy.price_floors["SKU-2"]===8.73);
  const floorQuery={action:"receipt",request_id:floorLink.request_id};
  assert.deepEqual(await floorCommand(floorQuery),{status:"applied",changed_since:false});
  await check();
  console.log("PASS scoped owner floor, scheduled promotion conflicts held, no amount in chat or HTTP result");
  const orderAuth = await authorizeAdapter(cookie, [
    "merchant:read",
    "merchant:activity-read",
    "merchant:activity-record",
  ]);
  const runOrder = async (input, command = "order") => {
    const reply = await verifyDesktop(orderAuth, bindingRef, input, [command]);
    assert.doesNotMatch(
      JSON.stringify(reply),
      /private-account|ORDER-SAME|CHAT-ORDER|SKU-|amount_minor|total_minor|line_total|order_ref|order_query/,
    );
    return reply;
  };
  const ambiguous = await runOrder({ order_no: oldNumber });
  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.item, undefined);
  assert.equal(ambiguous.matches, 2);
  const reported = await runOrder({ order_no: oldNumber, evidence_source: "manual_report" });
  assert.equal(reported.item.record_id, oldManual.record_id);
  assert.equal(reported.item.fulfillment_status, "已发货");
  assert.equal(reported.item.payment_status, null);
  const imported = await runOrder({ order_no: oldNumber, evidence_source: "csv_import" });
  assert.equal(imported.item.record_id, oldCsv.record_id);
  assert.equal(imported.item.payment_status, "paid");
  assert.equal(imported.item.verified_at, null);
  // Only the original owner page sees amounts. A same-number CSV report stays immutable.
  const correctionLink=await runOrder({action:"review_correction",record_id:oldManual.record_id});
  assert.equal(correctionLink.status,"awaiting_owner");
  assert.equal(correctionLink.revision,0);
  const orderPath="/merchant/trusted/review?order="+oldManual.record_id+"&request="+correctionLink.correction_ref;
  assert.equal(correctionLink.owner_url,origin+orderPath);
  assert.equal((await login(orderPath)).headers.get("location"),orderPath);
  assert.equal((await login(orderPath+"&next=external")).headers.get("location"),"/");
  const shell=await request(orderPath);
  assert.equal(shell.status,200);
  assert.match(await shell.text(),/确认保存更正/);
  const recordSnapshot=()=>{
    const db=new DatabaseSync(join(data,"state.sqlite"),{readOnly:true});
    try{
      const get=id=>({...db.prepare("SELECT * FROM order_records_v2 WHERE record_id=?").get(id),
        lines:db.prepare("SELECT * FROM order_lines_v2 WHERE record_id=?").all(id)});
      return {manual:get(oldManual.record_id),csv:get(oldCsv.record_id),
        count:db.prepare("SELECT count(*) n FROM order_records_v2 WHERE merchant_id=?").get(owner).n,
        history:db.prepare("SELECT count(*) n FROM manual_order_revisions WHERE record_id=?").get(oldManual.record_id).n};
    }finally{db.close();}
  };
  const beforeCorrection=recordSnapshot();
  const correct=async(action,fields={},auth=cookie,site=origin)=>{
    const headers={"content-type":"application/json",origin:site};
    if(auth){
      const r=await request("/merchant/api/session",{headers:{cookie:auth}});
      headers.cookie=auth;
      headers["x-csrf-token"]=(await r.json()).csrf_token;
    }
    return request("/merchant/api/v1/orders/manual-correction",{method:"POST",headers,
      body:JSON.stringify({record_id:oldManual.record_id,request_id:correctionLink.correction_ref,action,...fields})});
  };
  assert.equal((await correct("inspect",{},null)).status,401);
  assert.equal((await correct("inspect",{},cookie,"https://foreign.example")).status,403);
  assert.ok((await correct("inspect",{record_id:oldCsv.record_id})).status>=400);
  const ownerView=await correct("inspect");
  assert.equal(ownerView.status,200);
  const view=await ownerView.json();
  assert.equal(view.current.total,"32.70");
  assert.equal(view.order_no,oldNumber);
  const changes={observed_at:view.current.observed_at,lines:[{sku:"SKU-1",quantity:2,line_total:"45.67"}],
    expires_at:view.expires_at,snapshot:view.snapshot};
  assert.ok((await correct("confirm",changes)).status>=400);
  const previewCorrection=await correct("preview",changes);
  assert.equal(previewCorrection.status,200);
  const proposed=await previewCorrection.json();
  assert.equal(proposed.proposed.total,"45.67");
  assert.deepEqual(recordSnapshot(),beforeCorrection);
  const saveCorrection={...changes,snapshot:proposed.snapshot};
  const another=(await login(orderPath)).headers.get("set-cookie").split(";")[0];
  assert.ok((await correct("confirm",saveCorrection,another)).status>=400);
  assert.ok((await correct("confirm",{...saveCorrection,lines:[{sku:"SKU-1",quantity:2,line_total:"90.92"}]})).status>=400);
  assert.deepEqual(recordSnapshot(),beforeCorrection);
  const committedCorrection=await correct("confirm",saveCorrection);
  assert.equal(committedCorrection.status,200);
  assert.equal((await committedCorrection.json()).revision,1);
  assert.ok((await correct("confirm",saveCorrection)).status>=400);
  const corrected=recordSnapshot();
  assert.deepEqual(corrected.csv,beforeCorrection.csv);
  assert.equal(corrected.history,1);
  assert.equal(corrected.count,beforeCorrection.count);
  assert.equal(corrected.manual.total_minor,4567);
  assert.equal(corrected.manual.lines[0].line_id,"first");
  assert.equal(corrected.manual.lines[0].quantity,2);
  assert.equal(corrected.manual.fulfillment_status,"已发货");
  assert.equal(corrected.manual.payment_status,null);
  const receiptQuery={action:"correction_receipt",record_id:oldManual.record_id,correction_ref:correctionLink.correction_ref};
  const confirmedCorrection=await runOrder(receiptQuery);
  assert.equal(confirmedCorrection.status,"corrected");
  assert.equal(confirmedCorrection.changed_since,false);
  assert.equal(confirmedCorrection.revision,1);
  console.log("PASS same-number manual correction confirmed once on owner page, original CSV and order count retained");
  const newOrder = {
    action: "manual_order",
    order_no: "CHAT-ORDER-009",
    observed_at: now(),
    currency: "CNY",
    lines: [{ sku: "SKU-1", quantity: 2, line_total: "39.92" }],
  };
  const entered = await runOrder(newOrder, "record");
  assert.equal(entered.status, "recorded");
  assert.equal(entered.replay, false);
  assert.equal(entered.readback, "verified");
  const confirmed = await runOrder({ order_no: newOrder.order_no });
  assert.equal(confirmed.submission_verified, true);
  assert.equal(confirmed.item.record_id, entered.record_id);
  assert.equal(confirmed.item.payment_status, null);
  console.log(
    "PASS ambiguous historical order separated by evidence; new report read back without amounts",
  );
  const pausePlan = {
    action: "plan_pause",
    sku: plan.sku,
    plan_id: plan.plan_id,
    expected_revision: 1,
  };
  const operation = (await reader.callTool("kiwi_merchant_manage_activity", pausePlan))
    .structuredContent;
  assert.equal(operation.status, "applied");
  assert.equal(operation.state, "PAUSED");
  planRevision = 2;
  const batch=async input=>{
    const reply=await verifyDesktop(desktopAuth,bindingRef,input,["plan-batch"]);
    assert.doesNotMatch(JSON.stringify(reply),/fixture-private|publish_quote|private_rules|floor_minor|billing_ref/);
    return reply;
  };
  const planRows=(action,revision)=>[plan,secondPlan].map(p=>({
    action,sku:p.sku,plan_id:p.plan_id,expected_revision:revision,
  }));
  const planSnapshot=()=>{
    const db=new DatabaseSync(join(data,"state.sqlite"),{readOnly:true});
    try{
      const rows=db.prepare("SELECT plan_id,status,revision,authorization_json,actions_json,private_rules_ref FROM merchant_operating_plans WHERE merchant_id=?").all(owner);
      const prior=rows.find(p=>p.plan_id===protectedPlan.plan_id);
      assert.equal(rows.length,3);
      assert.ok(prior.revision===1 && prior.private_rules_ref==="fixture-private"&&prior.status==="ACTIVE");
      assert.deepEqual(JSON.parse(prior.authorization_json),protectedPlan.authorization);
      assert.deepEqual(JSON.parse(prior.actions_json),protectedPlan.actions);
      return [plan,secondPlan].map(p=>rows.find(r=>r.plan_id===p.plan_id)).map(row=>[row.status,row.revision]);
    }finally{db.close();}
  };
  const resumeRows=planRows("plan_resume",2);
  const passive=await batch({action:"preview",items:resumeRows});
  assert.equal(passive.review_id,undefined);
  assert.equal(passive.items.length,2);
  const locked=await reader.callTool("kiwi_merchant_plan_batch",{action:"prepare",items:[
    {action:"plan_pause",sku:protectedPlan.sku,plan_id:protectedPlan.plan_id,expected_revision:1},
    {action:"plan_pause",sku:secondPlan.sku,plan_id:secondPlan.plan_id,expected_revision:2},
  ]});
  assert.equal(locked.structuredContent.code,"PLAN_CHANGED_OR_UNSUPPORTED");
  assert.deepEqual(planSnapshot(),[["PAUSED",2],["PAUSED",2]]);
  const prepared=await batch({action:"prepare",items:resumeRows});
  const applyBatch={action:"apply",review_id:prepared.review_id};
  const applied=await batch(applyBatch);
  assert.equal(applied.readback,"verified");
  assert.equal(applied.replay,false);
  assert.deepEqual(planSnapshot(),[["ACTIVE",3],["ACTIVE",3]]);
  assert.equal((await batch(applyBatch)).replay,true);
  const pauseReview=await batch({action:"prepare",items:planRows("plan_pause",3)});
  const paused=await batch({action:"apply",review_id:pauseReview.review_id});
  assert.equal(paused.readback,"verified");
  assert.deepEqual(planSnapshot(),[["PAUSED",4],["PAUSED",4]]);
  planRevision=4;
  await check();
  console.log("PASS two legacy plans resumed and paused atomically. Protected rules and internal todo retained");
  // Simulate an owner opting into collection after cutover. No transaction or
  // external account is involved. A restart must preserve and protect the setting.
  const collectionPath = "/merchant/api/v1/collection/alipay";
  const readCollection = async () => {
    const res = await request(collectionPath, { headers: { cookie } });
    assert.equal(res.status, 200);
    return res.json();
  };
  const updateCollection = async (path, payload) => {
    const sessionState = await (await session()).json();
    return request(collectionPath + path, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "content-type": "application/json",
        "x-csrf-token": sessionState.csrf_token,
      },
      body: JSON.stringify(payload),
    });
  };
  const channel = async () => {
    const result = await (
      await adapter(granted)
    ).callTool("kiwi_merchant_channel_status", { channel: "alipay" });
    assert.deepEqual(Object.keys(result.structuredContent).sort(), ["channel", "state"]);
    return result.structuredContent.state;
  };
  const draft = {
    expected_version: null,
    recipient: "本机演练",
    account: "trial@example.invalid",
    enabled: true,
  };
  const preview = await updateCollection("/preview", draft);
  assert.equal(preview.status, 200);
  const commit = {
    ...draft,
    confirmation_ref: (await preview.json()).confirmation_ref,
    confirm_owner_rights: true,
  };
  assert.equal(await channel(), "disabled");
  const saved = await updateCollection("", commit);
  assert.equal(saved.status, 200);
  const summary = await saved.json();
  assert.ok(summary.version && summary.enabled);
  assert.equal(await channel(), "enabled");
  assert.ok([409, 412].includes((await updateCollection("", commit)).status));
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "protected_channel_in_use");
  assert.equal((await mode(granted)).entry_mode, "legacy");
  assert.deepEqual(await readCollection(), summary);
  await check();
  // No payment request. Only the original owner can read the protected
  // settings. An ordinary pilot, wrong revision or a stale desktop proof
  // must continue to leave the legacy entry available.
  const pinned = { ...pilot, KIWI_WORKBUDDY_CHAT_PILOT_COLLECTION_VERSION: summary.version };
  const unchangedCollection = async () => {
    assert.deepEqual(await readCollection(), summary);
    assert.equal(await channel(), "enabled");
    const db = new DatabaseSync(join(data, "state.sqlite"), { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT recipient,account,enabled,version FROM alipay_collection_config WHERE merchant_id=?",
        )
        .get(owner);
      assert.ok(
        row.version === summary.version &&
          row.enabled === 1 &&
          row.recipient === draft.recipient &&
          row.account === draft.account,
      );
      assert.equal(
        db
          .prepare("SELECT count(*) AS n FROM alipay_collection_audit WHERE merchant_id=?")
          .get(owner).n,
        1,
      );
    } finally {
      db.close();
    }
    await check();
  };
  await boot(root, {
    ...pilot,
    KIWI_WORKBUDDY_CHAT_PILOT_COLLECTION_VERSION: "00000000-0000-4000-8000-000000000000",
  });
  assert.equal((await mode(granted)).pilot_status, "protected_channel_in_use");
  await boot(root, pinned);
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  const paidCheck = await verifyDesktop(desktopAuth, untested.binding_ref);
  assert.deepEqual(paidCheck, {
    status: "verified",
    entry_mode: "legacy",
    products_checked: 2,
    public_card_checked:true,
    cutover_check: "restart_required",
    excel_authorized: true,
    collection_checked: true,
  });
  assert.equal((await mode(granted)).entry_mode, "legacy");
  const storage = readFileSync(join(data, "workbuddy-migration-check.json"), "utf8");
  for (const raw of [draft.recipient, draft.account, summary.version, granted])
    assert.equal(storage.includes(raw), false);
  await boot(root, pinned);
  assert.equal((await mode(granted)).entry_mode, "conversation");
  assert.equal((await mode(granted)).entry_source, "pilot");
  assert.equal((await request("/merchant/api/v1/collection/alipay")).status, 401);
  assert.equal((await request("/merchant/trusted/collection")).status, 200);
  assert.match(await (await request("/merchant/")).text(), /请回到 WorkBuddy 会话/);
  await unchangedCollection();
  await boot(root, pinned);
  assert.equal((await mode(granted)).entry_mode, "conversation");
  await unchangedCollection();
  await boot(root, pilot);
  assert.equal((await mode(granted)).entry_mode, "legacy");
  assert.equal((await mode(granted)).pilot_status, "protected_channel_in_use");
  await unchangedCollection();
  await boot(root, pinned);
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  await unchangedCollection();
  console.log(
    "PASS pinned collection retained, protected login and original data survived cutover and rollback",
  );
  const weixinCutover = await verifyWeixinCutover({
    old, root, data, scratch, load, owner, actor, origin, boot, stop, pinned, mode, granted, browserChannels,
    request, cookie, unchangedCollection, checkDesktop: () => verifyDesktop(desktopAuth, untested.binding_ref),
    readChannel: (channel,action="status") => verifyDesktop(desktopAuth, untested.binding_ref, {action,channel}, ["channels"]),
  });
  console.log("PASS simulated linked Weixin and active collection retained through restart and rollback");
  await boot(root, { KIWI_WORKBUDDY_CHAT_PILOT_OWNER: "another-store" });
  assert.equal((await mode(granted)).entry_mode, "legacy");
  await check();
  await stop();
  renameSync(productFile, productFile + ".held");
  await assert.rejects(boot(root, pilot), { code: "CHAT_PILOT_STATE_INVALID" });
  assert.equal(existsSync(productFile), false);
  renameSync(productFile + ".held", productFile);
  await boot(old);
  await check();
  assert.deepEqual(await readCollection(), summary);
  const reverted = new DatabaseSync(join(data, "state.sqlite"), { readOnly: true });
  try {
    const roster=reverted.prepare("SELECT credential_id,sign_count FROM workbench_webauthn_credentials WHERE merchant_id=? AND actor_id=? AND revoked_at IS NULL").all(owner,actor);
    assert.equal(roster.length,2);
    for(const id of [credentialId,backup.credentialId])assert.ok(roster.some(row=>row.credential_id===id && row.sign_count>0));
    assert.equal(checkRollback(reverted),true);
    assert.equal(checkPromotionRollback(reverted),true);
    assert.equal(checkLinkedRollback(reverted),true);
    assert.equal(ownerDecisions.verify(reverted),true);
    assert.equal(checkChatPromotions(reverted),true);
    for (const receipt of oldChangeReceipts) {
      const decisions = reverted.prepare("SELECT operation_id FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=? AND decision='reject'").all(owner,receipt.candidate_id);
      assert.deepEqual(decisions.map(row=>row.operation_id),[receipt.operation_id]);
    }
    const retainedLines = reverted
      .prepare("SELECT line_id,sku,quantity,amount_minor FROM order_lines_v2 WHERE record_id=?")
      .all(entered.record_id);
    assert.deepEqual(
      retainedLines.map((r) => ({ ...r })),
      [{ line_id: "SKU-1", sku: "SKU-1", quantity: 2, amount_minor: 3992 }],
    );
    assert.equal(
      reverted
        .prepare("SELECT status FROM action_candidates WHERE principal_id=? AND candidate_id=?")
        .get(actor, oldDraft.candidate_id).status,
      "rejected",
    );
    assert.equal(
      reverted
        .prepare(
          "SELECT count(*) AS n FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=? AND operation_id=? AND decision='reject'",
        )
        .get(owner, oldDraft.candidate_id, productDecision.receipt.operation_id).n,
      1,
    );
  } finally {
    reverted.close();
  }
  const historicalReceipt = await openLegacy(legacyOptions).getDraft(legacyDraft.draft_id);
  assert.equal(historicalReceipt.receipts[0].status, "succeeded");
  assert.equal(historicalReceipt.receipts[0].listing_id, "lst_original");
  assert.equal(priorDispatch, 1);
  const oldPolicy=await request("/merchant/api/v1/policy",{headers:{cookie}});
  assert.equal(oldPolicy.status,200);
  const oldRules=await oldPolicy.json();
  assert.ok(oldRules.sku_floors_configured.includes("SKU-2"));
  assert.doesNotMatch(JSON.stringify(oldRules),/8\.73|price_floors|min_unit_price_private|floor_receipt/);
  assert.equal(digest(floorFile),floorVersion);
  const oldOrders = await request("/merchant/api/v1/orders", { headers: { cookie } });
  assert.equal(oldOrders.status, 200);
  const restoredOrders = (await oldOrders.json()).orders;
  assert.equal(restoredOrders.length, 3);
  assert.equal(restoredOrders.find(o=>o.record_id===oldManual.record_id)?.total_minor,4567);
  assert.equal(restoredOrders.find(o=>o.record_id===oldCsv.record_id)?.total_minor,3791);
  assert.deepEqual(recordSnapshot(),{...corrected,count:3});
  assert.equal(restoredOrders.filter((o) => o.external_order_id === oldNumber).length, 2);
  assert.equal(restoredOrders.find((o) => o.record_id === entered.record_id)?.total_minor, 3992);
  const oldPlans = await request("/merchant/api/operating-plans", { headers: { cookie } });
  assert.equal(oldPlans.status, 200);
  const rollbackPlans=(await oldPlans.json()).plans;
  const preserved = rollbackPlans.find((p) => p.plan_id === plan.plan_id);
  assert.deepEqual(planSnapshot(),[["PAUSED",4],["PAUSED",4]]);
  assert.equal(rollbackPlans.find(p=>p.plan_id===secondPlan.plan_id).status,"PAUSED");
  assert.equal(preserved.revision, 4);
  assert.equal(preserved.status, "PAUSED");
  assert.match(await (await request("/merchant/")).text(), /商家工作台/);
  assert.equal(
    queue
      .list("rejected")
      .some((q) => q.approval_id === pending.approval_id && q.decision_operation === decisionRef),
    true,
  );
  await boot(root);
  await check();
  assert.equal((await mode(granted)).entry_mode, "legacy");
  assert.deepEqual(await readCollection(), summary);
  assert.equal(await channel(), "enabled");
  assert.equal((await mode(granted)).credential_count,2);
  const disabled = await updateCollection("/disable", {
    expected_version: summary.version,
    confirm_disable: true,
  });
  assert.equal(disabled.status, 200);
  assert.equal(await channel(), "disabled");
  await boot(root, pilot);
  assert.equal((await mode(granted)).pilot_status, "desktop_read_required");
  await checkRead();
  await boot(root, pilot);
  assert.equal((await mode(granted)).entry_mode, "conversation");
  assert.deepEqual(await readCollection(), await disabled.json());
  await check();
  const replay = (
    await (await adapter(granted)).callTool("kiwi_merchant_manage_activity", pausePlan)
  ).structuredContent;
  assert.equal(replay.replay, true);
  assert.equal(replay.receipt_id, operation.receipt_id);
  assert.equal(replay.changed_since,true);
  const resumedReceipt=await batch({action:"receipt",review_id:prepared.review_id});
  assert.equal(resumedReceipt.receipt_id,applied.receipt_id);
  assert.ok(resumedReceipt.items.every(p=>p.changed_since));
  const latestReceipt=await batch({action:"receipt",review_id:pauseReview.review_id});
  assert.equal(latestReceipt.receipt_id,paused.receipt_id);
  assert.ok(latestReceipt.items.every(p=>p.changed_since===false));
  assert.deepEqual(planSnapshot(),[["PAUSED",4],["PAUSED",4]]);
  assert.deepEqual(await floorCommand(floorQuery),{status:"applied",changed_since:false});
  assert.equal(digest(floorFile),floorVersion);
  await verifyInventory();
  await ownerDecisions.readback(desktopAuth);
  for(const entry of linkedRequests.filter(r=>r.notice)){
    const parent=await verifyDesktop(desktopAuth,bindingRef,{candidate_id:entry.candidate_id,action:"status"},["approval"]);
    assert.equal(parent.linked_candidate_id,entry.notice);
    const receipt=await verifyDesktop(desktopAuth,bindingRef,{candidate_id:entry.notice,action:"status"},["approval"]);
    assert.equal(receipt.operation_id,entry.operation);
    assert.equal(receipt.operation_status,"succeeded");
    assert.equal(receipt.decision,entry.decision);
    assert.equal(receipt.feed_recorded,entry.decision==="approve"?true:undefined);
  }
  const priorCorrection=await runOrder(receiptQuery);
  assert.equal(priorCorrection.status,"corrected");
  assert.equal(priorCorrection.revision,1);
  assert.equal(priorCorrection.changed_since,false);
  assert.deepEqual(recordSnapshot(),{...corrected,count:3});
  const reloaded = await runOrder({ record_id: entered.record_id });
  assert.equal(reloaded.submission_verified, true);
  assert.deepEqual(reloaded.item, confirmed.item);
  const duplicate = await runOrder(newOrder, "record");
  assert.equal(duplicate.replay, true);
  assert.equal(duplicate.record_id, entered.record_id);
  assert.equal(duplicate.readback, "verified");
  const afterReplay = await (
    await adapter(granted)
  ).callTool("kiwi_merchant_store_activity", { section: "orders" });
  assert.equal(afterReplay.structuredContent.total, 3);
  assert.equal(replay.revision, 2);
  await boot(root, pilot);
  assert.equal((await mode(granted)).entry_mode, "conversation");
  const interrupted=await verifyApprovalInterruption({
    owner,origin,session,request,cookie,device,credentialId,auth:desktopAuth,bindingRef,verifyDesktop,signOneDecision,
    database:join(data,"state.sqlite"),stop,check,checkRead,mode:()=>mode(granted),
    boot:()=>boot(root,pilot),restoreEntry:()=>boot(root),rollback:()=>boot(old),
  });
  const grantFile=join(scratch,"test-device-recovery.json");
  const approvalRecovery=await verifyApprovalRecovery({
    owner,actor,origin,cookie,session,request,login,verifyDesktop,bindingRef,auth:desktopAuth,signChallenge,
    testCredential,signOneDecision,save,grantFile,stop,check,checkRead,mode:()=>mode(granted),
    backupReceipt:backup.receiptRef,deliver:signedDevices?deliverDevice:undefined,
    database:join(data,"state.sqlite"),Store:(await load(root,"http/merchant-management/webauthn-confirmation")).WorkbenchConfirmationStore,
    boot:()=>boot(root,{...pilot,KIWI_WORKBUDDY_DEVICE_RECOVERY_GRANT_FILE:grantFile}),rollback:()=>boot(old),
  });
  const renew = await request("/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: desktopAuth.clientId,
      refresh_token: desktopAuth.result.refresh_token,
    }),
  });
  assert.equal(renew.status, 200);
  const replacement = (await renew.json()).access_token;
  assert.ok(replacement && replacement !== granted);
  await boot(root, pilot);
  assert.equal((await mode(replacement)).entry_mode, "conversation");
  const otherGrant = token(
    await load(root, "auth/merchant-oauth"),
    "merchant:read merchant:excel-publish",
  );
  const revokedOriginal = await request("/oauth/revoke", {
    method: "POST",
    body: new URLSearchParams({ token: replacement }),
  });
  assert.equal(revokedOriginal.status, 200);
  await boot(root, pilot);
  const revoked = await mode(otherGrant);
  assert.equal(revoked.entry_mode, "legacy");
  assert.equal(revoked.pilot_status, "desktop_read_required");
  assert.match(await (await request("/merchant/")).text(), /商家工作台/);
  await check();
  assert.equal(unexpectedWrites, 0);
  console.log(
    JSON.stringify({
      baseline: baselineProgram.version,
      baseline_program: baselineProgram,
      weixin,
      weixin_cutover: weixinCutover,
      plan_batch:{legacy_plans:3,local_targets:2,external_plan_unchanged:true,paused_revision:4,
        replay_verified:true,rollback_verified:true,old_receipt_changed:true,latest_receipt_current:true,products_preserved:true,todo_preserved:true},
      retained_old_product_decisions: oldChangeReceipts.length + 1,
      chat_promotions: {skus:2, min_quantities:[3,5], prices_minor:[1029,975], replay_after_restart:true, withdrawal_verified:true, rollback_verified:true},
      owner_approvals:{legacy_requests:8,approved_feed:3,approved_grants:2,rejected:3,stale_decisions_held:2,rollback_verified:true,receipts_after_upgrade:8},
      linked_approvals:{original_requests:5,operator_requests:2,signatures:9,feed_events:2,revoked_operator_held:true,receipt_after_upgrade:true,restart_verified:true,rollback_verified:true,clock_held:true},
      promotion_decisions: {approved: 2, rejected: 1, unsigned_restart: true, rollback_verified: true},
      resume_decision: {...resumeDecision,rollback_verified:true},
      commit: baselineProgram.source_commit,
      candidate: read(join(root, "package.json")).version,
      sku_count: 2,
      storage_preserved: true,
      legacy_header_restored: true,
      required_desktop_grant: true,
      desktop_product_readback: true,
      approved_command_held: true,
      live_migration_review: { publication_held: true, changed_after_start_held: true,
        previous_pass_invalidated: true, restart_required: true, device_authority_held: signedDevices },
      desktop_recheck: { partial_held: true, restored_stock_held: true, ordinary_read_preserved: true },
      self_reported_client_insufficient: true,
      stale_stock_blocked: true,
      rechecked_after_rollback: true,
      public_card:{legacy_preview:true,checked_at_read:true,failed_recheck_invalidated:true,changed_same_revision_held:true,
        unavailable_held:true,prior_check_invalidated:true,reads:cardReads},
      publication_rollback_held_until_reconciled: true,
      revoked_desktop_restored_legacy: true,
      refreshed_grant_preserved_entry: true,
      blocked_unverified_binding: true,
      held_pending_approval: true,
      first_device_from_empty: true,
      interrupted_approvals:interrupted,
      approval_recovery:approvalRecovery,
      ...(signedDevices?{signed_device_verifier:{receiver:receiverProgram,first_withdrawal:true,
        candidate_supported:true, installed_runtime:true, modified_receiver_held:true, legacy_package_held:true, missing_key_held:true, replacement_key_held:true,
        original_key_retained:true, desktop_read_after_restore:true, offline_target_guard:true,old_challenge_held:true,
        legacy_file_ignored:true,late_withdrawal_kept_credential:true}}:{}),
      backup_device:{active:2,old_signature_required:true,staged_not_active:true,cross_session_denied:true,
        replay_denied:true,backup_signed_product_rejection:true,both_retained_on_rollback:true,rechecked_after_upgrade:true,conversation_login:true},
      registration_independent_grant: true,
      rejected_missing_user_verification: true,
      rejected_cross_session_registration: true,
      rejected_grant_reuse: true,
      product_draft_held_migration: true,
      product_rejection_owner_signature: true,
      product_rejection_readback: true,
      product_rejection_trusted_login: true,
      rejected_approval_and_stale_revision: true,
      rollback_kept_product_decision: true,
      inventory:{legacy_label_preserved:true,source:"file-product-table",shortfall_verified:true,rechecked_after_rollback:true},
      private_floor:{owner_only:true,explicit_confirmation:true,wrong_session_held:true,changed_input_held:true,
       scheduled_conflict_held:true,original_policy_preserved:true,masked_on_rollback:true,receipt_after_upgrade:true},
      manual_correction:{same_number_csv_unchanged:true,owner_only:true,preview_no_write:true,stale_session_held:true,
        altered_confirmation_held:true,record_count_unchanged:true,history_entries:1,original_line_id:true,
        fulfillment_preserved:true,rollback_readback:true,receipt_after_upgrade:true},
      order_number_conflict_held: true,
      manual_and_csv_evidence_separated: true,
      order_readback_verified: true,
      rollback_kept_order_lines: true,
      order_replay_count: 1,
      orders_after_replay: 3,
      legacy_counter_owner_signature: true,
      legacy_counter_desktop_receipt: true,
      legacy_counter_rejection_only: true,
      rollback_kept_counter_receipt: true,
      refused_empty_replacement: true,
      chat_pilot: true,
      rollback: true,
      pkce_authorization: true,
      post_switch_write_replayed_once: true,
      restored_desktop_grant: true,
      held_legacy_publication: true,
      rejected_mismatched_listing: true,
      reconciled_without_repeat: true,
      rollback_read_original_receipt: true,
      trusted_channel_login: true,
      collection_duplicate_rejected: true,
      active_collection_held: true,
      collection_wrong_version_held: true,
      collection_same_scope_readback: true,
      collection_enabled_during_cutover: true,
      collection_restart_preserved: true,
      collection_original_config_unchanged: true,
      collection_rollback_without_disabling: true,
      collection_recheck_after_rollback: true,
      collection_preserved_across_rollback: true,
      pilot_after_owner_disable: true,
    }),
  );
}
try {
  await rehearse();
} finally {
  await stop();
  globalThis.fetch = localFetch;
  if (receiverRoot) rmSync(receiverRoot,{recursive:true,force:true});
  if (published) rmSync(programRoot, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
}
