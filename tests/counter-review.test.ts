import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { NegotiationApprovalStore, counterBasis } from "../src/a2a/server/negotiation-approvals.js";
import { counterDecisionExecutor, createCounterReview } from "../src/merchant/counter-review.js";
import { contentDigest } from "../src/negotiation/jcs.js";
import { runQuoteReview } from "../src/workbuddy-adapter/quote-review.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";

let dir: string, queue: NegotiationApprovalStore, now: Date;
const product = {
  sku: "SKU-A",
  title: "示例",
  stock: 6,
  unit: "盒",
  currency: "CNY",
  price: 100,
  updated_at: "2026-01-01T00:00:00Z",
  valid_until: "2030-02-01T00:00:00Z",
  status: "active" as const,
};
const policy = { max_auto_discount_percent: 5, min_unit_price_private: 80 };
const terms = {
  sku: product.sku,
  currency: "CNY",
  unit: "盒",
  quantity: 2,
  negotiation_id: "neg-unit",
  buyer_offer_minor: 7600,
};
const request = {
  ...terms,
  floor_minor: 8000,
  signed_counter: {
    buyer: "local-buyer-hash",
    basis: counterBasis({ ...product, priceMinor: 10000, policy }),
  },
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kiwi-counter-"));
  now = new Date("2026-01-01T00:01:00.000Z");
  queue = new NegotiationApprovalStore(dir, () => now.toISOString());
  queue.reviewSignedCounter(request);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function context() {
  const pending = queue.list("pending")[0]!;
  const approval_id = pending.approval_id;
  const ctx = {
    queue,
    owner: "owner1",
    merchantId: "store1",
    product: () => product,
    policy: () => policy,
    operating: () => true,
    now: () => now,
  };
  const args = {
    ...terms,
    approval_id,
    owner: ctx.owner,
    merchant_id: ctx.merchantId,
    action: "approve_counter",
    approved_minor: 8100,
    expires_at: pending.expires_at,
  };
  const committed_counter = { operationId: "op", expectedRecord: contentDigest(pending) };
  return { ctx, args, proof: { approval_id, committed_counter, approved_minor: 8100 } };
}

it.each([
  { buyer_offer_minor: 7700 },
  { quantity: 5 },
  { unit: "件" },
  { currency: "USD" },
  { signed_counter: { ...request.signed_counter, buyer: "second" } },
  { signed_counter: { ...request.signed_counter, basis: "revised" } },
])("新条件不会消费另一笔会话批准 %j", (change) => {
  const { proof } = context();
  queue.approve(proof);
  expect(queue.consume(terms)).toBeUndefined();
  expect(queue.reviewSignedCounter({ ...request, ...change })).toEqual({ status: "pending" });
  expect(queue.list("expired")[0]?.approval_id).toBe(proof.approval_id);
  expect(queue.list("pending")[0]?.approval_id).not.toBe(proof.approval_id);
});
it("拒绝过期、过低、夹带收款和错版本的决定，失败不能留下成功凭据", () => {
  const { proof, args } = context();
  for (const patch of [
    { approved_minor: 7900 },
    { alipay_total_minor: 16200 },
    { committed_counter: { ...proof.committed_counter, expectedRecord: "old" } },
  ]) {
    expect(() => queue.approve({ ...proof, ...patch })).toThrow();
  }
  now = new Date(args.expires_at!);
  expect(() => queue.approve(proof)).toThrow(/expired/);
  expect(queue.list("expired")[0]).not.toHaveProperty("decision_operation");
});
it("执行前重读商品、授权和营业状态", async () => {
  const { ctx, args } = context();
  const executor = counterDecisionExecutor(ctx);
  await expect(executor.readPreconditions(args)).resolves.toMatchObject({ status: "pending" });
  for (const patch of [
    { product: () => ({ ...product, stock: 0 }) },
    { product: () => ({ ...product, price: 110 }) },
    { policy: () => ({ ...policy, max_auto_discount_percent: 6 }) },
    { operating: () => false },
  ]) {
    await expect(
      counterDecisionExecutor({ ...ctx, ...patch }).readPreconditions(args),
    ).rejects.toThrow();
  }
  await expect(executor.execute(args, {} as never)).rejects.toThrow();
  await expect(
    executor.execute(args, {} as never, { kind: "committed", operationId: "op", actorId: "staff" }),
  ).rejects.toThrow();
  expect(queue.list("pending")).toHaveLength(1);
});
it("列表隔离店铺与主体，拒绝未登记设备和损坏队列", async () => {
  const { ctx, args } = context();
  const prepareCounterDecision = vi.fn();
  const review = createCounterReview({
    ...ctx,
    core: { prepareCounterDecision },
    confirmations: { hasUsableCredential: () => false, createRequest: vi.fn() },
  });
  queue.recordPending({ ...terms, negotiation_id: "unsigned" });
  const list = { action: "list" };
  expect(await review(list, "staff", "store1")).toMatchObject({ status: "blocked" });
  expect(await review(list, "owner1", "other")).toMatchObject({ status: "blocked" });
  expect(await review(list, "owner1", "store1")).toMatchObject({ total: 1 });
  expect(
    await review(
      { ...terms, approval_id: args.approval_id, action: "approve_counter", price: "81.00" },
      "owner1",
      "store1",
    ),
  ).toMatchObject({ code: "DEVICE_REQUIRED" });
  expect(prepareCounterDecision).not.toHaveBeenCalled();
  writeFileSync(join(dir, "negotiation-approvals.json"), "{");
  expect(await review(list, "owner1", "store1")).toMatchObject({ status: "blocked" });
  expect(() => queue.reviewSignedCounter(request)).toThrow();
});
it("本机只用原绑定的确认页，拒绝替代地址、越权输入和错误回执", async () => {
  const { args } = context();
  const binding = createFixedInstanceBinding({ instanceUrl: "https://shop.example/mcp" });
  const scope = ["merchant:read"];
  const input = { ...terms, approval_id: args.approval_id, action: "reject_counter" };
  const response = {
    approval_id: args.approval_id,
    action: input.action,
    status: "awaiting_device",
    expires_at: new Date(Date.now() + 60000).toISOString(),
    request_ref: "wcr_" + "a".repeat(43),
    operation_id: "wop_" + "a".repeat(32),
    url: "https://other.example",
    floor_minor: 8000,
  };
  const callTool = vi.fn(async () => ({ structuredContent: response, isError: false, text: "" }));
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_quote_review" }],
      callTool,
    }),
  };
  expect(await runQuoteReview(store, binding, input)).toMatchObject({ status: "blocked" });
  scope.push("merchant:counter-review");
  expect(await runQuoteReview(store, binding, { ...input, approved: true })).toMatchObject({
    status: "invalid",
  });
  expect(callTool).not.toHaveBeenCalled();
  const result = await runQuoteReview(store, binding, input);
  expect(result.confirmation_url).toBe(
    "https://shop.example/merchant/trusted/confirm?ref=" + response.request_ref,
  );
  expect(JSON.stringify(result)).not.toMatch(/other.example|floor_minor/);
  response.request_ref += "&redirect=other";
  expect(await runQuoteReview(store, binding, input)).toMatchObject({ status: "unknown" });
});

it("旧版还价与签名还价分别授权，不暴露底价、关联消息和内部依据", async () => {
  const { ctx, args } = context();
  const saved = queue.recordPending({
    ...terms,
    negotiation_id: "old",
    floor_minor: 8000,
    buyer_message_id: "old-secret",
  });
  const prepareCounterDecision = vi.fn();
  const review = createCounterReview({
    ...ctx,
    core: { prepareCounterDecision },
    confirmations: { hasUsableCredential: () => false, createRequest: vi.fn() },
  });
  const run = (input: Record<string, unknown>) => review(input, ctx.owner, ctx.merchantId, true);
  const list = await run({ action: "list" });
  expect(list).toMatchObject({
    status: "verified",
    total: 1,
    items: [{ approval_id: saved.approval_id, unverified_buyer: true, expires_at: null }],
  });
  expect(JSON.stringify(list)).not.toMatch(/floor_minor|old-secret|record_digest|signed_counter/);
  expect(await run({ action: "status", approval_id: args.approval_id })).toMatchObject({
    status: "unavailable",
  });
  const cmd = {
    ...terms,
    negotiation_id: "old",
    approval_id: saved.approval_id,
    action: "reject_legacy",
  };
  expect(await run(cmd)).toMatchObject({ code: "DEVICE_REQUIRED" });
  expect(await run({ ...cmd, price: "79.00" })).toMatchObject({ status: "invalid" });
  expect(await run({ ...cmd, quantity: 4 })).toMatchObject({ code: "COUNTER_CHANGED" });
  expect(await run({ ...cmd, approval_id: args.approval_id })).toMatchObject({ status: "blocked" });
  expect(await review(cmd, ctx.owner, ctx.merchantId)).toMatchObject({ status: "invalid" });
  expect(
    await review({ ...cmd, action: "approve_counter", price: "81.00" }, ctx.owner, ctx.merchantId),
  ).toMatchObject({ status: "blocked" });
  expect(prepareCounterDecision).not.toHaveBeenCalled();
});
it("旧版拒绝回执不允许代签、变更、重复使用或用于签名还价", async () => {
  const { ctx, args } = context();
  const row = queue.recordPending({
    ...terms,
    negotiation_id: "old",
    buyer_message_id: "m1",
    floor_minor: 7988,
  });
  const operationId = "wop_" + "d".repeat(32);
  const input = {
    ...terms,
    approval_id: row.approval_id,
    negotiation_id: "old",
    owner: ctx.owner,
    merchant_id: ctx.merchantId,
    action: "reject_legacy",
    unverified_buyer: true,
    record_digest: contentDigest(row),
    expires_at: null,
  };
  const execute = counterDecisionExecutor(ctx);
  const decision = { kind: "committed" as const, operationId, actorId: ctx.owner };
  await expect(execute.execute(input, {} as never)).rejects.toThrow();
  await expect(
    execute.execute(input, {} as never, { ...decision, actorId: "staff" }),
  ).rejects.toThrow();
  for (const change of [
    { record_digest: "invalid" },
    { approved_minor: 7900 },
    { action: "approve_counter" },
    { approval_id: args.approval_id },
  ]) {
    await expect(execute.execute({ ...input, ...change }, {} as never, decision)).rejects.toThrow();
  }
  const original = queue.list();
  const path = join(dir, "negotiation-approvals.json");
  const save = (records: unknown[]) => writeFileSync(path, JSON.stringify({ version: 1, records }));
  save(
    original.map((r) =>
      r.approval_id === row.approval_id ? { ...r, buyer_message_id: "changed" } : r,
    ),
  );
  await expect(execute.execute(input, {} as never, decision)).rejects.toThrow();
  save([...original, row]);
  await expect(execute.execute(input, {} as never, decision)).rejects.toThrow();
  save(original);
  await expect(execute.execute(input, {} as never, decision)).resolves.toMatchObject({
    status: "rejected",
  });
  await expect(execute.execute(input, {} as never, decision)).rejects.toThrow();
  expect(queue.list("rejected")).toHaveLength(1);
  expect(queue.list("pending")).toHaveLength(1);
  expect(queue.list("approved")).toHaveLength(0);
});
it("适配器不会把旧记录当成可批准的签名还价", async () => {
  const saved = queue.recordPending({ ...terms, negotiation_id: "old" });
  const record = { ...saved, unverified_buyer: true, expires_at: null, floor_minor: 3456 };
  const binding = createFixedInstanceBinding({ instanceUrl: "https://shop.example/mcp" });
  const scope = ["merchant:read", "merchant:counter-review"];
  const callTool = vi.fn(async () => ({
    structuredContent: { status: "verified", items: [record], total: 1, next_cursor: null },
    isError: false,
    text: "",
  }));
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_legacy_quote_review" }],
      callTool,
    }),
  };
  const run = (input: Record<string, unknown>) => runQuoteReview(store, binding, input, true);
  expect(await run({ action: "list" })).toMatchObject({ status: "blocked" });
  scope.push("merchant:legacy-counter-review");
  expect(await run({ action: "approve_counter", price: "70" })).toMatchObject({
    status: "invalid",
  });
  expect(callTool).not.toHaveBeenCalled();
  const reply = await run({ action: "list" });
  expect(reply).toMatchObject({
    status: "verified",
    total: 1,
    items: [{ unverified_buyer: true, expires_at: null }],
  });
  expect(JSON.stringify(reply)).not.toContain("floor_minor");
  record.unverified_buyer = false;
  expect(await run({ action: "list" })).toMatchObject({ status: "unknown" });
});
