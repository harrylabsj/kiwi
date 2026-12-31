// Local integration only. Real Catalog, runtime, signatures and MCP over
// disposable state. Platform attestation and in-conversation approval are simulated.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { MerchantOAuthStore } from "../dist/auth/merchant-oauth.js";
import { workBuddyGate } from "../dist/auth/workbuddy-owner.js";
import { originalClaimHandler, CLAIM_PATH } from "../dist/cloud/original-claim.js";
const { createClaimMcpServer, signedClaimTransport } = await import(
  process.env.KIWI_TEST_CLAIM_MODULE ??
    "../integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/opening-mcp.mjs"
);
import { createMerchantConnectionService } from "../dist/cloud/connect-service.js";
import { loadOrCreateA2aSigningIdentity, toJwsSigningIdentity } from "../dist/a2a/signing-key.js";
import { runtimePublicKey } from "../dist/cloud/catalog-client.js";
import { contentDigest } from "../dist/negotiation/jcs.js";
import { buildAgentCard } from "../dist/a2a/server/card.js";

import { createSingleItem } from "../dist/cloud/single-item.js";
import { createProductPublisher } from "../dist/cloud/merchant-excel.js";
import { createFileListingPublicationService } from "../dist/cloud/file-listing-publication.js";
const single = process.argv.includes("--single-item");
const sku = "QA1230",
  owner = "original-owner";
let handleItem;
const repo = fileURLToPath(new URL("../", import.meta.url));
const cwd = resolve(process.env.KIWI_CATALOG_REPO ?? join(repo, "../kiwi-catalog"));
const python = process.env.KIWI_CATALOG_PYTHON ?? join(cwd, ".venv/bin/python");
const root = mkdtempSync(join(tmpdir(), "kiwi-claim-"));
const origin = "https://kiwi-fixture.app.workbuddy.host",
  catalog = "https://catalog.example";
const raw = loadOrCreateA2aSigningIdentity(root, origin);
const { keyThumbprint } = runtimePublicKey({
  signingIdentity: toJwsSigningIdentity(raw),
  keyId: raw.keyid,
});
const card = buildAgentCard({
  name: "原应用认领验收店",
  description: "仅限隔离验收",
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
const config = {
  runtimeRepo: repo,
  responder: join(repo, "scripts/fixtures/enrollment-responder.mjs"),
  db: join(root, "catalog.sqlite"),
  dataDir: root,
  issuer: join(root, "issuer.pem"),
  runtimeKey: join(root, "runtime.pem"),
  keyId: raw.keyid,
  claimFixture: {
    testAccess: randomBytes(16).toString("hex"),
    pins: {},
    key: randomBytes(32).toString("base64url") + "=",
  },
};
writeFileSync(config.runtimeKey, raw.privateKeyPem, { mode: 0o600 });
writeFileSync(
  config.issuer,
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
  { mode: 0o600 },
);
function dispatch(method, path, body, headers = {}) {
  const file = join(root, "config.json");
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const r = spawnSync(python, [join(repo, "scripts/fixtures/enrollment-bridge.py"), file], {
    cwd,
    env: { PATH: process.env.PATH, HOME: root, PYTHONPATH: cwd, PYTHONDONTWRITEBYTECODE: "1" },
    input: JSON.stringify({
      method,
      path,
      body,
      headers: { "content-type": "application/json", ...headers },
    }),
    encoding: "utf8",
  });
  if (r.status !== 0) throw Error("local bridge failed");
  const response = JSON.parse(r.stdout.trim().split("\n").at(-1));
  if (response.status >= 400) console.error(method, path.split("/")[2], response.status);
  return response;
}
const fetchImpl = async (url, init = {}) => {
  const u = new URL(url);
  assert.equal(u.origin, catalog);
  const r = dispatch(
    init.method ?? "GET",
    u.pathname + u.search,
    init.body ? JSON.parse(init.body) : undefined,
    Object.fromEntries(new Headers(init.headers)),
  );
  return new Response(r.text, { status: r.status, headers: r.headers });
};
const post = (path, body) => dispatch("POST", "/v1/accounts/register" + path, body);
const email = "original-claim@example.com";
const code = JSON.parse(post("/code", { email }).text).verification_code;
const ticket = JSON.parse(post("/verify", { email, code }).text).verification_ticket;
const registered = post("", {
  email,
  verification_ticket: ticket,
  merchant_name: card.name,
  password: randomBytes(24).toString("hex") + "Ab!",
  phone: "+86 138 0000 0000",
});
assert.equal(registered.status, 200);
const cookie = registered.headers["set-cookie"].split(";")[0];
function account(path, body) {
  const res = dispatch(body ? "POST" : "GET", path, body, { cookie, origin: catalog });
  assert.equal(res.status, 200);
  return JSON.parse(res.text);
}
const merchantId = account("/v1/accounts/me").merchant_id;
config.claimFixture.pins[merchantId] = { [origin]: keyThumbprint };
const products = join(root, "products.json");
const retained = JSON.stringify(
  single
    ? {
        schema_version: "0.1.2",
        runtime_owner_id: owner,
        merchant_id: merchantId,
        source: "merchant_upload",
        generated_at: new Date().toISOString(),
        products: [
          {
            sku,
            title: "蓝杉工具盒",
            category: "五金工具/工具箱",
            currency: "CNY",
            unit: "piece",
            price: 29.9,
            updated_at: new Date().toISOString(),
            valid_until: new Date(Date.now() + 86400000).toISOString(),
            status: "active",
          },
        ],
      }
    : { products: [{ sku: "QA1230", title: "仅验收，不销售" }] },
);
writeFileSync(products, retained, { mode: 0o600 });
const renewal = process.argv.includes("--expired");
const create = (now = () => new Date()) =>
  createMerchantConnectionService({
    dataDir: root,
    now,
    catalogUrl: catalog,
    publicOrigin: origin,
    fetchImpl,
    loadPublicCard: async () => card,
  });
let service = create(),
  approvalCount = 0,
  begins = 0;
const authority = generateKeyPairSync("ed25519");
const target = {
  accountScope: contentDigest(["test", merchantId]),
  merchantId,
  appId: "wbapp_local",
  origin,
  deploymentId: "fixture",
  keyThumbprint,
  cardDigest: contentDigest(card),
  storeName: card.name,
  description: card.description,
};
const db = new DatabaseSync(":memory:");
new MerchantOAuthStore({ db, workBuddyOrigin: origin });
const gate = workBuddyGate(db, {
  origin,
  merchantId,
  appId: target.appId,
  originalScope: target.accountScope,
  publicKeyHex: authority.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-32)
    .toString("hex"),
});
const listener = createServer((req, res) => {
  assert.equal(req.url, CLAIM_PATH);
  assert.equal(req.headers.cookie, undefined);
  assert.equal(req.headers["x-share-code"], config.claimFixture.testAccess);
  originalClaimHandler(
    gate,
    service,
    (nonce) => {
      const expires = Date.now() + 60000,
        version = "0.12.56";
      const message = ["kiwi.original-instance.v1", origin, keyThumbprint, version, nonce, expires];
      return {
        origin,
        thumbprint: keyThumbprint,
        version,
        expires,
        publicKeyPem: raw.publicKeyPem,
        signature: sign(null, Buffer.from(JSON.stringify(message)), raw.privateKeyPem).toString(
          "hex",
        ),
      };
    },
    handleItem,
  )(req, res);
});
listener.listen(0, "127.0.0.1");
await once(listener, "listening");
const transport = signedClaimTransport({
  currentAccount: async () => target.accountScope,
  signOperation: async (raw) => sign(null, raw, authority.privateKey).toString("hex"),
  readAccess: async () => config.claimFixture.testAccess,
  async fetchImpl(url, init) {
    assert.equal(url, origin + CLAIM_PATH);
    assert.equal(init.credentials, "omit");
    const action = JSON.parse(init.body).action;
    if (action === "begin" || action === "renew") {
      assert.equal(action, renewal ? "renew" : "begin");
      begins++;
    }
    const r = await fetch("http://127.0.0.1:" + listener.address().port + CLAIM_PATH, {
      ...init,
      headers: { ...init.headers, connection: "close" },
    });
    return new Response(await r.text(), { status: r.status, headers: r.headers });
  },
});
const server = createClaimMcpServer({
  singleItemSku: single ? sku : undefined,
  authorityKey: authority.publicKey,
  async currentOwner() {
    return {
      ...target,
      merchantId: account("/v1/accounts/me").merchant_id,
      pinnedOrigin: origin,
      pinnedThumbprint: keyThumbprint,
    };
  },
  async attestOriginal(nonce) {
    const proof = {
      purpose: "kiwi.original-claim.v1",
      nonce,
      ...target,
      originalOwner: true,
      canManage: true,
      free: true,
      expires: Date.now() + 30000,
    };
    return {
      proof,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(Object.values(proof))),
        authority.privateKey,
      ).toString("hex"),
    };
  },
  async verifyConversationOwner(binding, requestId) {
    return (
      binding.accountScope === target.accountScope &&
      requestId !== undefined &&
      binding.merchantId === merchantId
    );
  },
  runtime: transport,
  async catalog(_, path, body) {
    return account(path, body);
  },
  async readBinding() {
    const live = await service.getVerifiedBinding();
    return live
      ? {
          state: "active",
          merchantId: live.merchantId,
          origin: live.runtimeOrigin,
          keyThumbprint,
          bindingId: live.bindingId,
          expiresAt: live.expiresAt,
          published: !!live.cardRevision,
        }
      : { state: "absent" };
  },
});
const client = new Client(
  { name: "claim-local", version: "1.0.0" },
  { capabilities: { elicitation: { form: {} } } },
);
client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
  assert.equal(params.mode, "form");
  assert.equal(params.url, undefined);
  assert.ok(params.message.includes(card.name));
  if (params.message.includes("SKU：")) {
    assert.ok(params.message.includes(sku));
    return {
      action: "accept",
      content: {
        decision: params.message.includes("上架") ? "确认上架单件商品" : "确认撤下单件商品",
      },
    };
  }
  assert.equal(begins, 0);
  approvalCount++;
  return { action: "accept", content: { decision: "确认认领并发布名片" } };
});
const [a, b] = InMemoryTransport.createLinkedPair();
const call = async (name) =>
  JSON.parse((await client.callTool({ name, arguments: {} })).content[0].text);
try {
  await server.connect(b);
  await client.connect(a);
  const read = "kiwi_check_original_claim",
    claim = "kiwi_claim_original_store";
  assert.equal((await call(read)).status, "unbound");
  if (renewal) {
    // Exercise the real expiry transition in isolated state. No private
    // operation or grant is edited to release an outstanding request.
    await service.submitAccessShareLink(
      origin + "/?sharecode=" + config.claimFixture.testAccess,
      "workbuddy-share-v1-2026-10-27",
    );
    assert.equal((await service.begin()).status, "awaiting_confirmation");
    const expired = create(() => new Date(Date.now() + 3600000));
    assert.equal((await expired.reconcile()).status, "expired");
    service = create();
    assert.deepEqual(await call(read), { status: "expired", code: "OWNER_REVIEW_REQUIRED" });
    assert.equal(approvalCount, 0);
    assert.equal(begins, 0);
  }
  const receipt = await call(claim);
  console.log("Owner review", approvalCount, "starts", begins, "receipt", receipt);
  assert.equal(receipt.status, "pending");
  for (let i = 0; i < 4; i++) {
    const result = await service.reconcile();
    console.log("Runtime", result.status, result.code);
    if (result.published) break;
  }
  service = create();
  assert.deepEqual(await call(read), { status: "bound", card_published: true });
  assert.equal((await call(claim)).status, "bound");
  assert.equal(approvalCount, 1);
  assert.equal(begins, 1);
  const binding = await service.getVerifiedBinding();
  assert.equal(binding.merchantId, merchantId);
  assert.equal(binding.keyThumbprint, keyThumbprint);
  assert.equal(readFileSync(products, "utf8"), retained);
  assert.equal(
    contentDigest(loadOrCreateA2aSigningIdentity(root, origin).publicKeyPem),
    contentDigest(raw.publicKeyPem),
  );
  const publicCard = dispatch("GET", "/v1/agents/" + binding.agentId + "/agent-card.json");
  assert.equal(publicCard.status, 200);
  assert.equal(JSON.parse(publicCard.text).name, card.name);
  if (single) {
    await assert.rejects(transport(target, "item_status", { sku }));
    const opts = { dataDir: root, productsFile: products, operating: () => true };
    const publication = createFileListingPublicationService({
      ...opts,
      profile: { owner_id: owner },
      catalogUrl: catalog,
      publicOrigin: origin,
      discoveryOnly: true,
      fetchImpl,
    });
    const publisher = createProductPublisher({
      ...opts,
      merchantId: owner,
      publication,
      refreshRules: async () => [],
    });
    handleItem = createSingleItem({
      grant: contentDigest([
        "kiwi.single-item.v1",
        origin,
        target.appId,
        target.accountScope,
        merchantId,
        binding.agentId,
        binding.bindingId,
        keyThumbprint,
        sku,
      ]),
      appId: target.appId,
      account: target.accountScope,
      origin,
      actor: owner,
      connection: service,
      publisher,
      visibility: publication.visibility,
    });
    assert.equal((await transport(target, "item_status", { sku: "other" })).status, "blocked");
    assert.equal(
      (await transport(target, "item_publish", { sku, expected_revision: contentDigest([]) }))
        .status,
      "blocked",
    );
    const search = () => {
      const r = dispatch(
        "GET",
        "/v1/listings/search?q=" +
          encodeURIComponent("蓝杉工具盒") +
          "&listing_type=product&limit=50",
      );
      assert.equal(r.status, 200);
      return r.text.includes("蓝杉工具盒");
    };
    assert.equal(search(), false);
    for (const [action, state] of [
      ["check", "UNLISTED"],
      ["publish", "ACTIVE"],
      ["withdraw", "WITHDRAWN"],
    ]) {
      const result = await call("kiwi_" + action + "_single_item");
      assert.deepEqual(result, {
        status: action === "check" ? "verified" : "succeeded",
        sku,
        state,
      });
      assert.equal(search(), state === "ACTIVE");
    }
    console.log("PASS signed single item, public search and withdrawal");
  }
  console.log(
    "PASS original application, one approval, automatic binding, public card, restart and replay",
  );
} finally {
  await client.close();
  await server.close();
  listener.close();
  listener.closeAllConnections();
  db.close();
  rmSync(root, { recursive: true, force: true });
}
