// Local integration only. Real Catalog, runtime, signatures and MCP over
// disposable state. Platform attestation and browser approval are simulated.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
const { createClaimMcpServer } = await import(
  process.env.KIWI_TEST_CLAIM_MODULE ??
    "../integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/opening-mcp.mjs"
);
import { createMerchantConnectionService } from "../dist/cloud/connect-service.js";
import { loadOrCreateA2aSigningIdentity, toJwsSigningIdentity } from "../dist/a2a/signing-key.js";
import { runtimePublicKey } from "../dist/cloud/catalog-client.js";
import { contentDigest } from "../dist/negotiation/jcs.js";
import { buildAgentCard } from "../dist/a2a/server/card.js";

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
const retained = JSON.stringify({ products: [{ sku: "QA1230", title: "仅验收，不销售" }] });
writeFileSync(products, retained, { mode: 0o600 });
const create = () =>
  createMerchantConnectionService({
    dataDir: root,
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
const server = createClaimMcpServer({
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
  async openBrowser(url) {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    const text = await (await fetch(url)).text();
    assert.ok(text.includes(card.name));
    const csrf = text.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    approvalCount++;
    const decision = await fetch(url, {
      method: "POST",
      headers: { origin: new URL(url).origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, decision: "yes" }),
    });
    assert.equal(decision.status, 200);
  },
  async stageAccess() {
    const access = await service.submitAccessShareLink(
      origin + "/?sharecode=" + config.claimFixture.testAccess,
      "workbuddy-share-v1-2026-10-27",
    );
    return access.consentGranted;
  },
  async runtime(_, path, body) {
    if (path.endsWith("/connect")) return service.getSummary();
    if (path.endsWith("/begin")) {
      begins++;
      await service.begin();
      return { status: "succeeded" };
    }
    if (path.endsWith("/reference")) {
      const pairing = service.getPairing();
      return {
        enrollment_id: pairing ? new URL(pairing.verificationUri).pathname.split("/").at(-1) : null,
      };
    }
    if (path.endsWith("/owner-proof"))
      return { proof: service.ownerProof(body.enrollment_id, body.challenge) };
    throw Error("unsupported route");
  },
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
const client = new Client({ name: "claim-local", version: "1.0.0" });
const [a, b] = InMemoryTransport.createLinkedPair();
const call = async (name) =>
  JSON.parse((await client.callTool({ name, arguments: {} })).content[0].text);
try {
  await server.connect(b);
  await client.connect(a);
  const read = "kiwi_check_original_claim",
    claim = "kiwi_claim_original_store";
  assert.equal((await call(read)).status, "unbound");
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
  console.log(
    "PASS original application, one approval, automatic binding, public card, restart and replay",
  );
} finally {
  await client.close();
  await server.close();
  rmSync(root, { recursive: true, force: true });
}
