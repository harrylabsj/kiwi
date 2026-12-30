import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClaimMcpServer } from "../kiwi-merchant-instance-stdio/opening-mcp.mjs";

const id = "enr_" + "a".repeat(24);
const claim = "kiwi_claim_original_store",
  read = "kiwi_check_original_claim";
async function setup(t, opts = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const instance = generateKeyPairSync("ed25519");
  const { crv, kty, x } = instance.publicKey.export({ format: "jwk" });
  const target = {
    accountScope: "sha256:" + "3".repeat(64),
    merchantId: "merchant_test",
    appId: "wbapp_test",
    origin: "https://qa.app.workbuddy.host",
    deploymentId: "deploy_1",
    keyThumbprint:
      "sha256:" + createHash("sha256").update(JSON.stringify({ crv, kty, x })).digest("hex"),
    cardDigest: "sha256:" + "5".repeat(64),
    storeName: "验收店 <QA>",
    description: "仅验收，不销售",
  };
  const counts = { pages: 0, stage: 0, begin: 0, grant: 0 };
  let state = "idle",
    switched = false,
    pageError;
  const provider = {
    authorityKey: publicKey,
    async currentOwner() {
      return {
        ...target,
        pinnedOrigin: target.origin,
        pinnedThumbprint: target.keyThumbprint,
        merchantId: switched ? "other" : target.merchantId,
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
      const signature = sign(
        null,
        Buffer.from(JSON.stringify(Object.values(proof))),
        privateKey,
      ).toString("hex");
      if (opts.invalid) proof.appId = "different";
      return { proof, signature };
    },
    async openBrowser(url) {
      counts.pages++;
      try {
        const page = await fetch(url);
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.match(html, /验收店 &lt;QA&gt;/);
        assert.doesNotMatch(html, /sharecode|user_code|<QA>/);
        const csrf = html.match(/name="csrf" value="([a-f0-9]+)"/)[1];
        const post = (origin, token) =>
          fetch(url, {
            method: "POST",
            headers: { origin, "content-type": "application/x-www-form-urlencoded" },
            body: "csrf=" + token + "&decision=" + (opts.deny ? "no" : "yes"),
          });
        assert.equal((await post("https://unrelated.example", csrf)).status, 403);
        assert.equal((await post(new URL(url).origin, "invalid")).status, 403);
        assert.equal(counts.stage, 0);
        if (opts.switch) switched = true;
        if (opts.pause) await opts.pause.promise;
        assert.equal((await post(new URL(url).origin, csrf)).status, 200);
      } catch (e) {
        pageError = e;
        throw e;
      }
    },
    async readBinding() {
      return state === "published"
        ? {
            ...target,
            state: "active",
            bindingId: "b",
            published: true,
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          }
        : { state: "absent" };
    },
    async runtime(_, path, body) {
      if (path === "instance") {
        const expires = Date.now() + 60000,
          version = "0.12.54";
        const message = [
          "kiwi.original-instance.v1",
          target.origin,
          target.keyThumbprint,
          version,
          opts.replay ? "0".repeat(64) : body.nonce,
          expires,
        ];
        return {
          expires,
          version,
          origin: target.origin,
          thumbprint: target.keyThumbprint,
          publicKeyPem: instance.publicKey.export({ type: "spki", format: "pem" }),
          signature: sign(null, Buffer.from(JSON.stringify(message)), instance.privateKey).toString(
            "hex",
          ),
        };
      }
      if (path === "status")
        return {
          status: state,
          published: state === "published",
          bindingId: state === "published" ? "b" : null,
        };
      if (path === "begin") {
        counts.stage++;
        counts.begin++;
        state = "awaiting_confirmation";
        return { status: "succeeded" };
      }
      if (path === "reference")
        return opts.old ? {} : { enrollment_id: state === "idle" ? null : id };
      if (path === "handoff" && body.enrollment_id === id) return { proof: "f".repeat(64) };
      throw Error("Unexpected path");
    },
    async catalog(_, path, body) {
      if (!body)
        return {
          enrollment_id: id,
          runtime_origin: target.origin,
          merchant_name: target.storeName,
          public_preview: {
            name: target.storeName,
            description: opts.changed ? "changed" : target.description,
          },
          status: "ready_for_authorization",
          owner_challenge: opts.unpinned
            ? undefined
            : "v1." +
              (Math.floor(Date.now() / 1000) + 90) +
              "." +
              "a".repeat(32) +
              "." +
              "5".repeat(64) +
              "." +
              "6".repeat(64),
        };
      assert.equal(path, "/v1/accounts/enrollments/" + id + "/authorize");
      assert.equal(body.handoff.proof, "f".repeat(64));
      counts.grant++;
      state = "published";
      if (opts.lost) throw Error("private exception");
      return { status: "authorized", enrollment_id: id };
    },
  };
  const server = createClaimMcpServer(provider);
  const client = new Client({ name: "qa", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    if (pageError) throw pageError;
  });
  await server.connect(b);
  await client.connect(a);
  const call = async (name, args = {}) =>
    JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  return { counts, call, client };
}

test("原应用经独立确认后绑定，查询与重复请求无写入", async (t) => {
  const { counts, call, client } = await setup(t);
  assert.deepEqual(
    (await client.listTools()).tools.map((x) => x.name),
    [claim, read],
  );
  assert.equal((await call(claim, { confirm: true })).code, "INVALID_CLAIM_REQUEST");
  assert.equal((await call(read)).status, "unbound");
  assert.deepEqual(await call(claim), { status: "bound", card_published: true });
  assert.equal((await call(read)).status, "bound");
  assert.equal((await call(claim)).status, "bound");
  assert.deepEqual(counts, { pages: 1, stage: 1, begin: 1, grant: 1 });
});
for (const [flag, code] of Object.entries({
  replay: "ORIGINAL_INSTANCE_MISMATCH",
  old: "CLAIM_RUNTIME_REQUIRED",
  deny: "AUTHORIZATION_DENIED",
  invalid: "ORIGINAL_CONTROL_UNVERIFIED",
  switch: "ORIGINAL_OWNER_MISMATCH",
  changed: "CLAIM_PREVIEW_CHANGED",
  unpinned: "TRUSTED_OWNER_PROOF_REQUIRED",
}))
  test("拒绝错误认领 " + flag, async (t) => {
    const { counts, call } = await setup(t, { [flag]: true });
    assert.equal((await call(claim)).code, code);
    assert.equal(counts.grant, 0);
    if (!["changed", "unpinned"].includes(flag)) assert.equal(counts.begin, 0);
  });
test("回执丢失只读查回", async (t) => {
  const { counts, call } = await setup(t, { lost: true });
  assert.equal((await call(claim)).status, "pending");
  assert.equal((await call(read)).status, "bound");
  assert.equal(counts.grant, 1);
});
test("并发认领只显示一次确认", async (t) => {
  const pause = Promise.withResolvers();
  const { counts, call } = await setup(t, { pause });
  const first = call(claim);
  try {
    assert.equal((await call(claim)).status, "claim_in_progress");
  } finally {
    pause.resolve();
  }
  assert.equal((await first).status, "bound");
  assert.equal(counts.grant, 1);
});
