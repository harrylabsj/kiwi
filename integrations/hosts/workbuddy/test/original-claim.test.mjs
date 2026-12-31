import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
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
  const counts = { prompts: 0, stage: 0, begin: 0, grant: 0 };
  let state = opts.state ?? "idle",
    switched = false,
    promptError;
  const provider = {
    singleItemSku: opts.item ? "QA01" : undefined,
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
    async verifyConversationOwner(binding, requestId) {
      return (
        !opts.untrusted && binding.accountScope === target.accountScope && requestId !== undefined
      );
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
      if (path === "item_status")
        return {
          status: "verified",
          sku: "QA01",
          title: "工具盒",
          category: "五金",
          revision: target.cardDigest,
          state: "UNLISTED",
        };
      if (path === "item_publish") {
        counts.stage++;
        assert.deepEqual(body, { sku: "QA01", expected_revision: target.cardDigest });
        return { status: "succeeded", state: "ACTIVE", sku: "QA01" };
      }
      if (path === "instance") {
        const expires = Date.now() + 60000,
          version = "0.12.56";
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
      if (path === "begin" || path === "renew") {
        assert.equal(path, state === "expired" ? "renew" : "begin");
        counts.stage++;
        counts.begin++;
        state = "awaiting_confirmation";
        return { status: "succeeded" };
      }
      if (path === "reference")
        return opts.old ? {} : { enrollment_id: ["idle", "expired"].includes(state) ? null : id };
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
  const client = new Client(
    { name: "qa", version: "1.0.0" },
    {
      capabilities: opts.unsupported
        ? {}
        : { elicitation: opts.urlOnly ? { url: {} } : { form: {} } },
    },
  );
  if (!opts.unsupported && !opts.urlOnly)
    client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
      counts.prompts++;
      try {
        assert.equal(params.mode, "form");
        assert.equal(params.url, undefined);
        assert.match(params.message, /验收店 <QA>/);
        if (opts.state === "expired") assert.match(params.message, /上次申请已过期/);
        assert.match(params.message, opts.item ? /QA01/ : /分享码/);
        assert.doesNotMatch(params.message, /sharecode=|user_code|127\.0\.0\.1|https?:/);
        assert.deepEqual(params.requestedSchema.required, ["decision"]);
        assert.equal(params.requestedSchema.properties.decision.default, undefined);
        assert.equal(counts.stage, 0);
        if (opts.switch) switched = true;
        if (opts.pause) await opts.pause.promise;
        if (opts.cancel) return { action: "cancel" };
        if (opts.deny) return { action: "decline" };
        if (opts.empty) return { action: "accept" };
        return {
          action: "accept",
          content: {
            decision:
              opts.item && !opts.wrong
                ? "确认上架单件商品"
                : opts.no
                  ? "暂不认领"
                  : "确认认领并发布名片",
            ...(opts.extra ? { other: true } : {}),
          },
        };
      } catch (e) {
        promptError = e;
        throw e;
      }
    });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
    if (promptError) throw promptError;
  });
  await server.connect(b);
  await client.connect(a);
  const call = async (name, args = {}) =>
    JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  return { counts, call, client };
}

test("原应用经会话内确认后绑定，查询与重复请求无写入", async (t) => {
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
  assert.deepEqual(counts, { prompts: 1, stage: 1, begin: 1, grant: 1 });
});
for (const [flag, code] of Object.entries({
  unsupported: "CLAIM_CHAT_REQUIRED",
  urlOnly: "CLAIM_CHAT_REQUIRED",
  untrusted: "OWNER_CONTEXT_UNVERIFIED",
  empty: "AUTHORIZATION_DENIED",
  no: "AUTHORIZATION_DENIED",
  cancel: "CLAIM_CANCELLED",
  extra: "AUTHORIZATION_DENIED",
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

test("过期原申请只读不写，重新确认才允许续办", async (t) => {
  const { counts, call } = await setup(t, { state: "expired" });
  assert.deepEqual(await call(read), { status: "expired", code: "OWNER_REVIEW_REQUIRED" });
  assert.equal(counts.prompts, 0);
  assert.equal((await call(claim)).status, "bound");
  assert.deepEqual(counts, { prompts: 1, stage: 1, begin: 1, grant: 1 });
});
test("有效待绑定申请不能当成已过期重办", async (t) => {
  const { counts, call } = await setup(t, { state: "authorized" });
  assert.equal((await call(claim)).code, "CHECK_ORIGINAL_CLAIM");
  assert.equal(counts.prompts + counts.begin + counts.grant, 0);
});
test("拒绝过期续办不提交", async (t) => {
  const { counts, call } = await setup(t, { state: "expired", deny: true });
  assert.equal((await call(claim)).code, "AUTHORIZATION_DENIED");
  assert.equal(counts.begin + counts.grant, 0);
});

for (const flag of ["unsupported", "switch", "deny", "untrusted", "wrong", "extra", "ok"]) {
  test("仅会话内店主可授权指定单品 " + flag, async (t) => {
    const { call, counts } = await setup(t, { state: "published", item: true, [flag]: true });
    const name = "kiwi_publish_single_item";
    assert.equal((await call(name, { sku: "OTHER" })).code, "INVALID_CLAIM_REQUEST");
    assert.equal((await call(name, { confirm: true })).code, "INVALID_CLAIM_REQUEST");
    assert.equal((await call("kiwi_check_single_item")).state, "UNLISTED");
    assert.equal((await call(name)).status, flag === "ok" ? "succeeded" : "blocked");
    assert.equal(counts.stage, flag === "ok" ? 1 : 0);
  });
}
