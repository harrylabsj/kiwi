import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MerchantPolicyRuntime } from "../src/merchant-core/policy-runtime.js";
import {
  createAutoQuoteControl,
  effectiveQuotePolicy,
  storeFollowupMode,
  AUTO_READ,
  AUTO_SET,
} from "../src/cloud/store-auto-quote.js";
import { runAutoQuote } from "../src/workbuddy-adapter/auto-quote.js";
import { createMerchantHandler } from "../src/a2a/server/merchant-handler.js";
import { LedgerStore } from "../src/negotiation/ledger/index.js";
import { finalizeEnvelope } from "../src/negotiation/domain/envelope.js";
import { BuyerFollowups } from "../src/merchant-core/support/buyer-followups.js";
import { createStoreQuestions } from "../src/mcp/store-questions.js";
import { createReceptionResponder } from "../src/a2a/reception/responder.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-auto-quote-"));
  dirs.push(dir);
  const file = join(dir, "policy.json");
  let clock = Date.now();
  const now = () => new Date(clock).toISOString();
  const basePolicy = {
    auto_negotiate: true,
    quote_ttl_seconds: 1800,
    min_unit_price_private: 21.17,
    price_floors: { A: 20.01 },
    max_auto_discount_percent: 5,
  };
  const runtime = () => new MerchantPolicyRuntime({ file, now, basePolicy, log: () => {} });
  const live = runtime();
  const params = {
    runtime: live,
    owner: "owner",
    merchant: "shop",
    followups: true,
    now: () => clock,
  };
  const control = createAutoQuoteControl(params);
  const call = (args: Record<string, unknown>, write = true) =>
    control(args, "owner", "shop", write);
  const read = () => call({ action: "read" });
  const set = (enabled: boolean) =>
    call({ action: enabled ? "enable" : "disable", review_id: read().review_id });
  const queue = new BuyerFollowups(dir, "shop", now);
  const getProduct = vi.fn(async (sku: string) => ({
    sku,
    price: 39.5,
    stock: 10,
    currency: "CNY",
    unit: "piece",
    source_evidence: { system: "fixture" },
  }));
  const handler = createMerchantHandler({
    now,
    sender: "merchant:shop",
    counterparty: "buyer:*",
    ledger: new LedgerStore({ dir, now }),
    enforceAutoQuote: true,
    merchantPolicy: () => live.current().policy,
    buyerFollowups: queue,
    productSource: { getProduct },
  });
  let count = 0;
  function request(action: string, verified = true, topic = "price.list") {
    const id = ++count;
    const items = [{ sku: "A", quantity: { value: 3, unit: "piece" } }];
    const payload =
      action === "inquiry"
        ? { type: "inquiry", subject: { sku: "A" }, questions: [{ code: topic }] }
        : action === "rfq"
          ? { type: "rfq", items }
          : action === "offer"
            ? { type: "offer", terms: { items } }
            : { type: "counter_offer", proposed_terms: { items } };
    const envelope = finalizeEnvelope({
      capability: "com.harrylabsj.kiwi.shopping.negotiation",
      protocol_version: "1.0",
      negotiation_id: "neg_" + id,
      exchange_id: "ex_" + id,
      message_id: "msg_" + id,
      actor: "buyer",
      action,
      created_at: now(),
      payload,
    } as never);
    return () =>
      handler.handle({
        envelope,
        message: { role: "user", messageId: "msg_" + id, parts: [] },
        taskId: "task_" + id,
        senderIdentity: "buyer:shop-test",
        identityVerified: verified,
      } as never);
  }
  return {
    dir,
    call,
    read,
    set,
    runtime,
    live,
    basePolicy,
    params,
    control,
    queue,
    file,
    request,
    getProduct,
    advance: () => {
      clock += 300000;
    },
  };
}
it("只改自动应价。读权限、交期、错误店主和错店不能写，回读及重启保留原价和其他规则", () => {
  const f = fixture();
  expect(f.call({ action: "read" }, false)).not.toHaveProperty("review_id");
  const before = f.read();
  const change = { action: "disable", review_id: before.review_id };
  expect(f.control(change, "another", "shop", true)).toMatchObject({ code: "STORE_MISMATCH" });
  expect(f.control(change, "owner", "other", true)).toMatchObject({ code: "STORE_MISMATCH" });
  expect(f.call(change, false)).toMatchObject({ code: "AUTO_QUOTE_AUTHORIZATION_REQUIRED" });
  expect(f.call({ ...change, price_floors: { A: 0 } })).toMatchObject({ status: "blocked" });
  expect(f.call({ ...change, action: "enable" })).toMatchObject({ code: "REVIEW_ACTION_MISMATCH" });
  expect(f.call(change)).toMatchObject({
    status: "applied",
    enabled: false,
    replay: false,
    version: 1,
  });
  expect(f.call(change)).toMatchObject({
    status: "applied",
    enabled: false,
    replay: true,
    version: 1,
  });
  expect(f.runtime().current().policy).toEqual({ ...f.basePolicy, auto_negotiate: false });
  expect(JSON.stringify([before, f.read(), f.call(change)])).not.toMatch(
    /floor|21\.17|20\.01|digest|discount/,
  );
  expect(createAutoQuoteControl(f.params)(change, "owner", "shop", true)).toMatchObject({
    code: "REVIEW_EXPIRED",
  });
  f.set(true);
  expect(f.call(change)).toMatchObject({ code: "POLICY_CHANGED" });
  expect(f.live.current().policy).toEqual(f.basePolicy);
});
it("核对过期、并发改动与损坏的策略文件不允许继续操作", () => {
  const f = fixture();
  const change = () => ({ action: "disable", review_id: f.read().review_id });
  const stale = change();
  f.advance();
  expect(f.call(stale)).toMatchObject({ code: "REVIEW_EXPIRED" });
  const pending = change();
  f.live.apply({ quote_ttl_seconds: 300 });
  expect(f.call(pending)).toMatchObject({ code: "POLICY_CHANGED" });
  const before = change();
  writeFileSync(f.file, "bad");
  expect(f.call(before)).toMatchObject({ status: "unknown" });
  const restarted = f.runtime();
  expect(restarted.current().policy?.auto_negotiate).toBe(true);
  expect(effectiveQuotePolicy(restarted, () => restarted.current().policy)?.auto_negotiate).toBe(
    false,
  );
});
it.each(["inquiry", "rfq", "offer", "counter_offer"])(
  "关闭后 %s 不自动出价，重复消息只产生一个可认领的真实跟进",
  async (action) => {
    const f = fixture();
    f.set(false);
    const send = f.request(action);
    const blocked = await send();
    expect(JSON.stringify(blocked)).not.toMatch(/39\.5|3950|amount_minor|price_floor/);
    expect(JSON.stringify(blocked)).toContain("已登记待办");
    if (action !== "inquiry")
      expect(blocked).toMatchObject({ kind: "declined", reasonCode: "approval_required" });
    await send();
    const page = f.queue.chatPage("open", 0);
    expect(page.items).toHaveLength(1);
    const item = page.items[0]!;
    expect(item).toMatchObject({ sku: "A", topic: "quote_request" });
    const handle = createStoreQuestions({
      queue: f.queue,
      merchantId: "shop",
      ownerPrincipalId: "owner",
    });
    const input = {
      case_ref: item.case_ref,
      topic: item.topic,
      sku: item.sku,
      quantity: item.quantity ?? null,
      version: item.version,
      action: "preview",
    };
    expect(handle({ ...input, decision: "claim" }, "owner", "shop", true)).toMatchObject({
      status: "preview",
    });
    expect(
      handle({ ...input, decision: "answer", answer: "特殊报价" }, "owner", "shop", true),
    ).toMatchObject({ status: "blocked" });
  },
);
it("身份不明不记录待办，库存咨询照常，重新开启后可按原价报价", async () => {
  const f = fixture();
  f.set(false);
  const anonymous = await f.request("inquiry", false)();
  expect(JSON.stringify(anonymous)).toContain("未登记待办");
  const stock = await f.request("inquiry", true, "stock.available")();
  expect(JSON.stringify(stock)).toMatch(/库存|Stock/);
  expect(JSON.stringify(stock)).not.toMatch(/3950|39\.5/);
  expect(f.queue.chatPage("open", 0).items).toHaveLength(0);
  f.set(true);
  expect(JSON.stringify(await f.request("rfq")())).toContain('"amount_minor":3950');
});
it("取商品期间关掉开关不能发出晚到的报价。普通文本也不能绕过开关", async () => {
  const f = fixture();
  f.getProduct.mockImplementationOnce(async (sku) => {
    f.set(false);
    return {
      sku,
      price: 39.5,
      stock: 10,
      currency: "CNY",
      unit: "piece",
      source_evidence: { system: "fixture" },
    };
  });
  const reply = await f.request("rfq")();
  expect(reply).toMatchObject({ kind: "declined", reasonCode: "approval_required" });
  const respond = vi.fn();
  const text = createReceptionResponder({ respond }, "shop", { autoQuote: () => false });
  const out = await text({ message: { parts: [{ text: "价格是多少" }] } } as never);
  expect(JSON.stringify(out)).toContain("已关闭自动报价");
  expect(respond).not.toHaveBeenCalled();
});
it("桌面端只发起一次变更，核对同一版本才报成功", async () => {
  const f = fixture();
  const scope = ["merchant:read", "merchant:auto-quote-control"];
  let writes = 0,
    wrong = false;
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: AUTO_READ }, { name: AUTO_SET }],
      callTool: async (name: string, args: Record<string, unknown>) => {
        if (name === AUTO_SET) writes++;
        const body = f.call(args);
        if (wrong && name === AUTO_READ) body.version = 0;
        return { isError: false, text: "", structuredContent: body };
      },
    }),
  };
  const state = await runAutoQuote(store, { action: "read" });
  expect(state.can_read_cases).toBe(false);
  scope.push("merchant:questions-read");
  expect((await runAutoQuote(store, { action: "read" })).can_read_cases).toBe(false);
  const readCases = {
    ...store,
    clientFor: async () => ({
      ...(await store.clientFor()),
      listTools: async () => [
        { name: AUTO_READ },
        { name: AUTO_SET },
        { name: "kiwi_merchant_buyer_questions" },
      ],
    }),
  };
  expect((await runAutoQuote(readCases, { action: "read" })).can_read_cases).toBe(true);
  scope.pop();
  expect(
    await runAutoQuote(store, { action: "disable", review_id: state.review_id }),
  ).toMatchObject({ status: "applied", enabled: false });
  const next = await runAutoQuote(store, { action: "read" });
  wrong = true;
  expect(await runAutoQuote(store, { action: "enable", review_id: next.review_id })).toMatchObject({
    status: "unknown",
  });
  scope.pop();
  expect(
    await runAutoQuote(store, { action: "disable", review_id: state.review_id }),
  ).toMatchObject({ status: "blocked" });
  expect(writes).toBe(2);
});

it("人工报价待办只能认领和关闭，不能从旧版答复接口发出价格", async () => {
  const f = fixture();
  f.set(false);
  await f.request("inquiry")();
  const item = f.queue.chatPage("open", 0).items[0]!;
  f.queue.changeOwner("owner", item.case_ref, 1, { kind: "claim" });
  expect(() =>
    f.queue.changeOwner("owner", item.case_ref, 2, { kind: "answer", answer: "29.90" }),
  ).toThrow();
  expect(f.queue.chatCase(item.case_ref)?.status).toBe("in_progress");
  f.queue.changeOwner("owner", item.case_ref, 2, { kind: "close" });
  expect(f.queue.chatCase(item.case_ref)?.status).toBe("closed_without_answer");
});

it("只有签名会话新店默认开启报价待办，显式关闭或普通旧店不扩大功能", () => {
  expect(storeFollowupMode(undefined, true, true)).toBe("quotes");
  for (const flag of ["0", "false", "", "invalid"])
    expect(storeFollowupMode(flag, true, true)).toBe(false);
  expect(storeFollowupMode(undefined, false, true)).toBe(false);
  expect(storeFollowupMode(undefined, true, false)).toBe(false);
  expect(storeFollowupMode("1", false, true)).toBe(true);
});
it("收到手工价格请求后返回结构化回执，回执与待办一致且不含身份和价格", async () => {
  const f = fixture();
  f.set(false);
  const send = f.request("inquiry");
  const result = await send();
  const entry = f.queue.chatPage("open", 0).items[0]!;
  expect(result).toMatchObject({
    artifactParts: [
      {
        kind: "data",
        data: {
          type: "kiwi_buyer_followup",
          version: 1,
          sku: "A",
          topic: "quote_request",
          status: "pending",
          case_ref: entry.case_ref,
        },
      },
    ],
  });
  expect(JSON.stringify(result)).not.toMatch(/buyer:shop-test|unit_price|39\.5|3950/);
  const other = f.queue.readBuyer("other", "neg_1", entry.case_ref);
  expect(other).toBeUndefined();
  expect(f.queue.readBuyer("buyer:shop-test", "neg_1", entry.case_ref)).toMatchObject({
    status: "pending",
  });
});
