import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canonicalize, contentDigest } from "../../../../dist/negotiation/jcs.js";
import { createWorkBuddyAccountProof } from "../kiwi-merchant-buddy/platform/opening-account.mjs";
import { createInstallationAttestor } from "../kiwi-merchant-buddy/platform/installation-receipt.mjs";
import { captureInstallation, deliverInstallations } from "../kiwi-merchant-buddy/platform/installation-delivery.mjs";

// 全部隔离：临时 Ed25519 测试身份 + mock 授权服务器，无真实平台登录。
const audience = "https://catalog.example";
const clientId = "kiwi-workbuddy-store-client";
const clientSecret = "fixture-only-secret";
const oauthScope = "merchant:read";
const redirectUri = "https://kiwi-host.example/workbuddy/callback";
const openId = "wb-open-fixture-0001";
const accountScope =
  "sha256:" + createHash("sha256").update(JSON.stringify([clientId, openId])).digest("hex");
const merchantId = "mkt_fixture";
const requestId = "req_" + "a".repeat(63);

// mock token 端点：校验 PKCE 表单形状，可注入错误 open_id、重放拒绝与自定义响应。
function tokenServer({ returnedOpenId = openId, allowReplay = false, body } = {}) {
  const calls = [];
  const used = new Set();
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://www.workbuddy.cn/openapi/v2/token");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const form = new URLSearchParams(String(init.body));
    const code = form.get("code");
    calls.push(Object.fromEntries(form));
    assert.equal(form.get("grant_type"), "authorization_code");
    assert.equal(form.get("client_id"), clientId);
    assert.equal(form.get("client_secret"), clientSecret);
    assert.equal(form.get("redirect_uri"), redirectUri);
    assert.match(form.get("code_verifier"), /^[A-Za-z0-9_-]{43}$/);
    assert.match(code, /^\S{1,4096}$/);
    if (!allowReplay && used.has(code)) return Response.json({ error: "invalid_grant" }, { status: 400 });
    used.add(code);
    if (body) return Response.json(typeof body === "function" ? body(form) : body);
    return Response.json({
      access_token: "fixture-access-token",
      refresh_token: "fixture-refresh-token",
      token_type: "Bearer",
      open_id: returnedOpenId,
      expires_in: 900,
    });
  };
  return { fetchImpl, calls };
}

// mock 浏览器呈现与回流：记录授权页 URL 形状；默认每次回流使用新 code，
// 可注入固定 code（模拟重放）、错 state、OAuth error 回调、迟到与账号切换。
let fixtureCode = 0;
function browserSession({ code, stateOverride, afterPresent, error, omitCode } = {}) {
  const presented = [];
  const presentAuthorization = async (location) => {
    presented.push(String(location));
    const url = new URL(String(location));
    assert.equal(url.href, String(location));
    assert.equal(url.origin + url.pathname, "https://www.workbuddy.cn/openapi/v2/authorize");
    const p = url.searchParams;
    assert.deepEqual(
      [...p.keys()].sort(),
      ["client_id", "code_challenge", "code_challenge_method", "prompt", "redirect_uri", "response_type", "scope", "state"],
    );
    assert.equal(p.get("response_type"), "code");
    assert.equal(p.get("client_id"), clientId);
    assert.equal(p.get("redirect_uri"), redirectUri);
    assert.equal(p.get("scope"), oauthScope);
    assert.equal(p.get("prompt"), "consent");
    assert.equal(p.get("code_challenge_method"), "S256");
    assert.match(p.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    afterPresent?.();
  };
  const awaitCallback = async (context) => {
    assert.ok(Object.isFrozen(context));
    assert.match(context.state, /^[A-Za-z0-9_-]{43}$/);
    const reply = { state: stateOverride ?? context.state };
    if (!omitCode) reply.code = code ?? "auth-code-fixture-" + (++fixtureCode);
    if (error !== undefined) reply.error = error;
    return reply;
  };
  return { presented, presentAuthorization, awaitCallback };
}

function proofFixture({ keys = generateKeyPairSync("ed25519"), server = tokenServer(), session = browserSession(), live = () => accountScope, duringSign } = {}) {
  const create = () =>
    createWorkBuddyAccountProof({
      audience,
      clientId,
      redirectUri,
      scope: oauthScope,
      clientSecret,
      currentAccount: async () => live(),
      presentAuthorization: session.presentAuthorization,
      awaitCallback: session.awaitCallback,
      sign: async (bytes) => {
        const seal = sign(null, bytes, keys.privateKey);
        duringSign?.();
        return seal;
      },
      publicKey: keys.publicKey,
      fetchImpl: server.fetchImpl,
    });
  return { create, keys, server, session, live };
}

const UNVERIFIED = /WORKBUDDY_ACCOUNT_UNVERIFIED/;

test("账号证明按 canonical bytes 用受信宿主密钥签名，绑定统一客户端 scope 与 240 秒有效期", async (t) => {
  let seconds = 1_800_000_000;
  t.mock.method(Date, "now", () => seconds * 1000);
  const f = proofFixture();
  const issued = await f.create()({ accountScope, merchantId, requestId, audience });
  // 证明字段精确：purpose/audience/scope/merchant/request/时间，绝无 open_id、code、
  // verifier、access_token 或任何会话、设备标识。
  assert.deepEqual(issued.proof, {
    purpose: "kiwi.workbuddy-account.v1",
    audience,
    account_scope: accountScope,
    merchant_id: merchantId,
    request_id: requestId,
    issued_at: seconds,
    expires_at: seconds + 240,
  });
  assert.ok(issued.proof.expires_at > issued.proof.issued_at);
  assert.ok(issued.proof.expires_at - issued.proof.issued_at <= 300);
  assert.doesNotMatch(JSON.stringify(issued), /open_id|access_token|refresh|code_verifier|auth-code|device|session/);
  // 小写 128 hex 签名只对 canonical_bytes(proof) 有效，可用受信测试公钥独立验证。
  assert.match(issued.signature, /^[0-9a-f]{128}$/);
  assert.ok(verify(null, Buffer.from(canonicalize(issued.proof)), f.keys.publicKey, Buffer.from(issued.signature, "hex")));
  assert.equal(
    verify(null, Buffer.from(canonicalize({ ...issued.proof, merchant_id: "mkt_other" })), f.keys.publicKey, Buffer.from(issued.signature, "hex")),
    false,
  );
  // 恰好一次 code 兑换；scope 是统一固定客户端的 sha256(JSON.stringify([clientId, open_id]))，
  // 不含会话或设备：不同设备的同一账号推导出同一摘要。
  assert.equal(f.server.calls.length, 1);
  assert.equal(
    "sha256:" + createHash("sha256").update(JSON.stringify([clientId, openId])).digest("hex"),
    accountScope,
  );
  assert.notEqual(
    "sha256:" + createHash("sha256").update(JSON.stringify([clientId, "wb-open-someone-else"])).digest("hex"),
    accountScope,
  );
});

test("同一账号与请求重复出证保持确定性字段，换请求即换证明", async (t) => {
  let seconds = 1_800_000_000;
  t.mock.method(Date, "now", () => seconds * 1000);
  const first = proofFixture();
  const proofFn = first.create();
  const issued = await proofFn({ accountScope, merchantId, requestId, audience });
  seconds += 1;
  const second = await proofFn({ accountScope, merchantId, requestId, audience });
  assert.deepEqual(second.proof, { ...issued.proof, issued_at: seconds, expires_at: seconds + 240 });
  assert.notEqual(second.signature, issued.signature);
  // 另一请求 id 得到绑定其自身 request_id 的独立证明。
  const other = await proofFn({ accountScope, merchantId, requestId: "req_" + "b".repeat(63), audience });
  assert.equal(other.proof.request_id, "req_" + "b".repeat(63));
  assert.notEqual(other.signature, issued.signature);
  assert.equal(first.server.calls.length, 3);
});

test("错误用户、回流 state 不一致、迟到回流、错账号、重复与中途账号变更都不能取得证明", async (t) => {
  let seconds = 1_800_000_000;
  t.mock.method(Date, "now", () => seconds * 1000);
  // 错误用户：兑换返回另一账号的 open_id，推导 scope 与待证账号不符。
  {
    const f = proofFixture({ server: tokenServer({ returnedOpenId: "wb-open-someone-else" }) });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 1);
    assert.equal(f.session.presented.length, 1);
  }
  // 回流 state 不一致：回调绑定到另一次授权。
  {
    const f = proofFixture({ session: browserSession({ stateOverride: "z".repeat(43) }) });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 0);
  }
  // 迟到回流：超过 state 300 秒有效期。
  {
    let live = accountScope;
    const f = proofFixture({
      session: browserSession({ afterPresent: () => { seconds += 301; } }),
      live: () => live,
    });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 0);
  }
  // 错账号：流程开始前宿主核实的账号与待证账号不一致。
  {
    const f = proofFixture({ live: () => "sha256:" + "9".repeat(64) });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.session.presented.length, 0);
    assert.equal(f.server.calls.length, 0);
  }
  // 携带 error 的回调：即使同时附有 code 也拒绝，绝不发起兑换。
  {
    const f = proofFixture({ session: browserSession({ error: "access_denied" }) });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 0);
    assert.equal(f.session.presented.length, 1);
  }
  {
    const f = proofFixture({ session: browserSession({ error: "access_denied", omitCode: true }) });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 0);
  }
  // 重复：同一授权 code 被再次回流，授权服务器以 invalid_grant 拒绝重放。
  {
    const server = tokenServer({ allowReplay: false });
    const proofFn = proofFixture({ server, session: browserSession({ code: "replayed-auth-code" }) }).create();
    const issued = await proofFn({ accountScope, merchantId, requestId, audience });
    assert.equal(issued.proof.request_id, requestId);
    await assert.rejects(proofFn({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(server.calls.length, 2);
  }
  // 重复：旧流程的 state 回流进新流程，常量时间比对失败，且不会发起兑换。
  {
    const server = tokenServer();
    let reusedState;
    const first = proofFixture({ server });
    const originalAwait = first.session.awaitCallback;
    first.session.awaitCallback = async (context) => {
      reusedState = context.state;
      return originalAwait(context);
    };
    await first.create()({ accountScope, merchantId, requestId, audience });
    const replay = proofFixture({ server, session: browserSession({ stateOverride: reusedState }) });
    await assert.rejects(replay.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.match(reusedState, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(server.calls.length, 1);
  }
  // 账号变更：呈现授权后宿主核实账号切换，兑换成功也拒绝出证。
  {
    let live = accountScope;
    const f = proofFixture({ live: () => live, session: browserSession({ afterPresent: () => { live = "sha256:" + "8".repeat(64); } }) });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 1);
    assert.equal(f.session.presented.length, 1);
  }
  // 签名过程中账号切换：签署等待后的账号复核拒绝释放已计算出的证明。
  {
    let live = accountScope;
    const f = proofFixture({ live: () => live, duringSign: () => { live = "sha256:" + "7".repeat(64); } });
    await assert.rejects(f.create()({ accountScope, merchantId, requestId, audience }), UNVERIFIED);
    assert.equal(f.server.calls.length, 1);
    assert.equal(f.session.presented.length, 1);
  }
});

test("伪造入参、错误回调地址或非 Ed25519 宿主密钥在出证前即拒绝", async (t) => {
  let seconds = 1_800_000_000;
  t.mock.method(Date, "now", () => seconds * 1000);
  const badKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  assert.throws(
    () =>
      createWorkBuddyAccountProof({
        audience,
        clientId,
        redirectUri,
        scope: oauthScope,
        clientSecret,
        currentAccount: async () => accountScope,
        presentAuthorization: async () => {},
        awaitCallback: async () => ({ state: "x".repeat(43), code: "c" }),
        sign: async () => Buffer.alloc(64),
        publicKey: badKeys.publicKey,
        fetchImpl: async () => Response.json({}),
      }),
    UNVERIFIED,
  );
  for (const [field, value] of [
    ["audience", "http://catalog.example"],
    ["audience", "https://catalog.example/catalog"],
    ["redirectUri", "https://kiwi-host.example/workbuddy/callback?next=1"],
    ["redirectUri", "http://kiwi-host.example/workbuddy/callback"],
    ["clientId", "bad client"],
    ["scope", "merchant:read;drop"],
  ]) {
    const f = proofFixture();
    assert.throws(
      () =>
        createWorkBuddyAccountProof({
          audience,
          clientId,
          redirectUri,
          scope: oauthScope,
          clientSecret,
          currentAccount: async () => accountScope,
          presentAuthorization: f.session.presentAuthorization,
          awaitCallback: f.session.awaitCallback,
          sign: (bytes) => sign(null, bytes, f.keys.privateKey),
          publicKey: f.keys.publicKey,
          fetchImpl: f.server.fetchImpl,
          [field]: value,
        }),
      UNVERIFIED,
    );
  }
  const f = proofFixture();
  const proofFn = f.create();
  for (const args of [
    { accountScope: "sha256:short", merchantId, requestId, audience },
    { accountScope, merchantId: "bad merchant id!", requestId, audience },
    { accountScope, merchantId, requestId, audience: "https://other.example" },
    { accountScope, merchantId, audience },
  ]) {
    await assert.rejects(proofFn(args), UNVERIFIED);
  }
  assert.equal(f.session.presented.length, 0);
  assert.equal(f.server.calls.length, 0);
});

// 安装回执 v2 fixture：复用隔离平台记录形状，可切换 v2 预留与 v1 兼容。
function receiptFixture({ v2 = true } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const keys = generateKeyPairSync("ed25519");
  const device = generateKeyPairSync("ed25519");
  const appId = "independent-platform-id";
  const openingRef = contentDigest(["confirmed"]);
  const origin = "https://original.app.workbuddy.host";
  const artifactDigest = contentDigest(["program"]);
  const app = { accountScope, appId, openingRef, origin, canManage: true, newStore: false, persistentStorage: true, a2a: true };
  const row = { accountScope, appId, openingRef, origin, canManage: true, kind: "merchant" };
  const pages = [
    { scope: "account", accountScope, snapshot: "v1", total: 1, next: null, items: [row] },
  ];
  const profile = { name: "原店", description: "交流与询价", organization: "测试商家", version: "1.0.0" };
  const original = {
    profile, accountScope, openingRef, merchantId, appId, origin, active: true,
    submissionDigest: contentDigest(["prepared"]), artifactDigest, confirmedAt: now - 20, expiresAt: now + 300,
    ...(v2 ? { workbuddyAccountRef: accountScope } : {}),
  };
  const deployment = {
    ...app, submissionDigest: original.submissionDigest, artifactDigest,
    deploymentId: "unique-receipt", current: true, installState: "installed",
    generation: 3, serviceEpoch: 5, verifiedAt: now - 2,
  };
  const card = {
    url: origin, name: profile.name, description: profile.description, version: profile.version,
    provider: { organization: profile.organization }, supportedInterfaces: [{ url: origin + "/a2a" }],
    securitySchemes: { "kiwi-signature": { type: "kiwi-http-message-signature", algorithm: "ed25519",
      publicKeyPem: device.publicKey.export({ type: "spki", format: "pem" }) } },
  };
  const calls = { sign: 0 };
  const source = {
    audience, artifactDigest, publicKey: keys.publicKey,
    currentAccount: async () => accountScope,
    async readPage({ cursor }) {
      assert.equal(cursor, null);
      return pages[0];
    },
    originalReservation: async () => original,
    currentDeployment: async () => deployment,
    observeRuntime: async (target) => {
      assert.deepEqual(target, { appId, origin, deploymentId: deployment.deploymentId });
      return { appId, deploymentId: deployment.deploymentId, card, runningDigest: artifactDigest };
    },
    sign: (bytes) => { calls.sign++; return sign(null, bytes, keys.privateKey); },
  };
  return { original, deployment, row, pages, source, keys, calls, artifactDigest, openingRef };
}

const V2_FIELDS = "account_scope app_id artifact_digest audience card_digest control_verified "
  + "deployment_id expires_at generation installed inventory_complete inventory_scope issued_at "
  + "key_thumbprint merchant_id opening_ref prior_stores purpose running_digest runtime_origin service_epoch";
const V1_FIELDS = V2_FIELDS.replace("account_scope ", "");

test("安装回执 v2 只在 v1 正文上恰好增加 account_scope，等于已核实账号摘要且签名可验", async () => {
  const f = receiptFixture({ v2: true });
  const receipt = await createInstallationAttestor(f.source)();
  assert.equal(receipt.receipt.purpose, "kiwi.workbuddy-installation.v2");
  assert.equal(receipt.receipt.account_scope, accountScope);
  assert.equal(Object.keys(receipt.receipt).sort().join(" "), V2_FIELDS);
  assert.equal(receipt.receipt.issued_at, f.deployment.verifiedAt);
  assert.ok(receipt.receipt.expires_at > receipt.receipt.issued_at);
  assert.ok(receipt.receipt.expires_at - receipt.receipt.issued_at <= 300);
  assert.match(receipt.signature, /^[0-9a-f]{128}$/);
  assert.ok(verify(null, Buffer.from(canonicalize(receipt.receipt)), f.keys.publicKey, Buffer.from(receipt.signature, "hex")));
  assert.doesNotMatch(JSON.stringify(receipt), /accountScope|submissionDigest|privateKey|publicKeyPem|open_id/);
  // 重放收集一致：同一部署状态再次出证得到相同正文与签名。
  assert.deepEqual(await createInstallationAttestor(f.source)(), receipt);
});

test("未预留账号的原始申请保持 v1 形状，绝不携带 account_scope", async () => {
  const f = receiptFixture({ v2: false });
  const receipt = await createInstallationAttestor(f.source)();
  assert.equal(receipt.receipt.purpose, "kiwi.workbuddy-installation.v1");
  assert.equal(Object.keys(receipt.receipt).sort().join(" "), V1_FIELDS);
  assert.equal(receipt.receipt.account_scope, undefined);
  assert.ok(verify(null, Buffer.from(canonicalize(receipt.receipt)), f.keys.publicKey, Buffer.from(receipt.signature, "hex")));
});

test("预留摘要与实际账号不符、格式非法或签署期间变更都不得出 v2 回执", async () => {
  for (const mutate of [
    (f) => { f.original.workbuddyAccountRef = contentDigest(["another-account"]); },
    (f) => { f.original.workbuddyAccountRef = "sha256:short"; },
    (f) => { f.original.workbuddyAccountRef = 12345; },
    (f) => { f.source.currentAccount = async () => contentDigest(["switched"]); },
  ]) {
    const f = receiptFixture({ v2: true });
    mutate(f);
    await assert.rejects(createInstallationAttestor(f.source)(), /INSTALLATION_NOT_VERIFIED/);
    assert.equal(f.calls.sign, 0);
  }
  // 签署期间账号绑定被替换：第一次收集已签名，第二次收集不一致即整体作废。
  const f = receiptFixture({ v2: true });
  const before = f.source.sign;
  f.source.sign = (bytes) => {
    const seal = before(bytes);
    f.original.workbuddyAccountRef = contentDigest(["rotated"]);
    return seal;
  };
  await assert.rejects(createInstallationAttestor(f.source)(), /INSTALLATION_NOT_VERIFIED/);
  assert.equal(f.calls.sign, 1);
});

test("安装回执正常投递到本机测试接收方：验签入队、recorded 结清且不重发", async (t) => {
  for (const v2 of [true, false]) {
    const f = receiptFixture({ v2 });
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "installation-outbox-")));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const options = { directory, audience, publicKey: f.keys.publicKey, artifact: f.artifactDigest };
    const captured = await captureInstallation({ ...options, attest: createInstallationAttestor(f.source) });
    assert.deepEqual(captured, { opening_ref: f.openingRef, status: "queued", changed: false });
    const received = [];
    const send = (body) => {
      const document = JSON.parse(body);
      assert.equal(canonicalize(document), body);
      assert.equal(document.receipt.purpose, v2 ? "kiwi.workbuddy-installation.v2" : "kiwi.workbuddy-installation.v1");
      assert.equal(Object.keys(document).sort().join(" "), "receipt signature");
      if (v2) assert.equal(document.receipt.account_scope, accountScope);
      else assert.equal(document.receipt.account_scope, undefined);
      assert.ok(verify(null, Buffer.from(canonicalize(document.receipt)), f.keys.publicKey, Buffer.from(document.signature, "hex")));
      received.push(body);
      return "recorded";
    };
    const delivered = deliverInstallations({ ...options, send });
    assert.equal(delivered.recorded, 1);
    assert.equal(delivered.queued, 0);
    assert.equal(delivered.attempts, 1);
    assert.equal(received.length, 1);
    // 已 recorded 不再重发；同一文档重复入队也不产生新投递。
    assert.equal(deliverInstallations({ ...options, send }).attempts, 0);
    assert.equal(received.length, 1);
  }
});
