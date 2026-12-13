import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BuyerFollowups } from "../src/merchant-core/support/buyer-followups.js";
import { createStoreQuestions } from "../src/mcp/store-questions.js";
import { runQuestions } from "../src/workbuddy-adapter/questions.js";
import { QUESTIONS_CHANGE, QUESTIONS_READ } from "../src/mcp/question-input.js";

const merchantId = "test-shop",
  ownerPrincipalId = "test-owner";
let dir: string,
  ms: number,
  queue: BuyerFollowups,
  service: ReturnType<typeof createStoreQuestions>;
const clock = () => new Date(ms).toISOString();
const reopen = () => new BuyerFollowups(dir, merchantId, clock);
const start = () =>
  createStoreQuestions({ queue: reopen(), merchantId, ownerPrincipalId, now: () => ms });
const call = (args: Record<string, unknown>, write = true) =>
  service(args, ownerPrincipalId, merchantId, write);
function add(n = 1) {
  const data = {
    buyer: "buyer:private-" + n,
    negotiation: "neg-private-" + n,
    message: "m" + n,
    sku: "SKU",
    quantity: 6,
    index: 0,
    topic: "customization",
    wireDigest: "do-not-share",
  };
  const record = queue.create(data)!;
  const target = {
    case_ref: record.case_ref,
    sku: data.sku,
    quantity: data.quantity,
    topic: data.topic,
    version: 1,
  };
  const reply = { ...target, action: "preview", decision: "answer", answer: "可以印单色图案" };
  const buyer = () => reopen().readBuyer(data.buyer, data.negotiation, target.case_ref)!;
  return { target, data, reply, buyer };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shop-questions-"));
  ms = Date.now();
  queue = reopen();
  service = start();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("窗口按到期时间分页，隐藏身份、磋商与正文，不混同其他店铺", () => {
  const first = add();
  for (let i = 2; i <= 14; i++) {
    ms += 10;
    add(i);
  }
  const page = call({ action: "list" });
  expect(page).toMatchObject({ filter: "open", next_cursor: "10" });
  expect((page.items as unknown[])[0]).toMatchObject({ case_ref: first.target.case_ref });
  expect(call({ action: "list", cursor: "10" }).items).toHaveLength(4);
  expect(JSON.stringify(page)).not.toMatch(/private|negotiation|digest|message|buyer|do-not-share/);
  const other = new BuyerFollowups(dir, "other", clock);
  expect(other.chatCase(first.target.case_ref)).toBeUndefined();
  expect(() => createStoreQuestions({ queue: other, merchantId, ownerPrincipalId })).toThrow();
  for (const [actor, shop] of [
    ["staff", merchantId],
    [ownerPrincipalId, "other"],
  ] as const) {
    expect(service({ action: "list" }, actor, shop, true)).toEqual({
      status: "blocked",
      code: "STORE_MISMATCH",
    });
  }
});
it("认领后明确关闭，不能把已答复误当作关闭或重新打开", () => {
  const { target, buyer } = add();
  const apply = (request: Record<string, unknown>) =>
    call({ ...request, action: "apply", review_id: call(request).review_id });
  expect(apply({ ...target, action: "preview", decision: "claim" })).toMatchObject({
    item: { version: 2, status: "in_progress" },
  });
  expect(apply({ ...target, version: 2, action: "preview", decision: "close" })).toMatchObject({
    item: { version: 3, status: "closed_without_answer" },
  });
  expect(
    call({ ...target, version: 3, action: "preview", decision: "answer", answer: "新的答复" })
      .status,
  ).toBe("blocked");
  expect(buyer()).not.toHaveProperty("answer");
  expect(call({ action: "list", filter: "closed" }).items).toHaveLength(1);
});
it("答复使用原始版本和内容，重启后保留买家查询能力，旧单不能撤销或重发", () => {
  const { target, reply, data, buyer } = add();
  const review = call(reply);
  expect(buyer().status).toBe("pending");
  const apply = { ...reply, action: "apply", review_id: review.review_id };
  for (const delta of [
    { answer: "内容变了" },
    { case_ref: add(2).target.case_ref },
    { version: 2 },
    { quantity: 5 },
    { sku: "other" },
    { confirmed: true },
    { merchant_id: merchantId },
  ]) {
    expect(call({ ...apply, ...delta }).status).toBe("blocked");
  }
  expect(call(apply, false)).toMatchObject({ status: "blocked" });
  expect(call(apply)).toMatchObject({
    status: "applied",
    item: { version: 3, status: "answered" },
    replay: false,
  });
  expect(call(apply)).toMatchObject({ status: "applied", replay: true });
  expect(buyer()).toMatchObject({ answer: reply.answer, status: "answered" });
  expect(queue.readBuyer("buyer:other", data.negotiation, target.case_ref)).toBeUndefined();
  expect(queue.readBuyer(data.buyer, "wrong", target.case_ref)).toBeUndefined();
  const summary = call({ action: "list", filter: "answered" });
  expect(JSON.stringify(summary)).not.toContain(reply.answer);
  expect(call({ ...target, version: 3, decision: "close", action: "preview" })).toMatchObject({
    code: "INVALID_QUESTION_STATE",
  });
  service = start();
  expect(call(apply)).toMatchObject({ code: "REVIEW_EXPIRED_OR_CHANGED" });
  expect(buyer().answer).toBe(reply.answer);
  const withdraw = { ...target, version: 3, action: "preview", decision: "withdraw" };
  expect(call({ ...withdraw, action: "apply", review_id: call(withdraw).review_id })).toMatchObject(
    { item: { version: 4, status: "closed_without_answer" } },
  );
  expect(buyer()).not.toHaveProperty("answer");
});
it("自动认领和提交答复是单一事务，写回失败不留下半完成状态", () => {
  const { reply, buyer } = add();
  const preview = call(reply);
  const db = new DatabaseSync(join(dir, "buyer-followups.sqlite"));
  try {
    db.exec(
      "CREATE TRIGGER fail_update BEFORE INSERT ON buyer_followup_event WHEN NEW.event='answered' BEGIN SELECT RAISE(ABORT,'fixture'); END",
    );
    expect(call({ ...reply, action: "apply", review_id: preview.review_id }).status).toBe(
      "unknown",
    );
    expect(buyer().status).toBe("pending");
    expect(db.prepare("SELECT count(*) AS total FROM buyer_followup_event").get()?.total).toBe(1);
  } finally {
    db.close();
  }
});
it("原管理界面并发认领、预览过期与回执七天截止均会拦截", () => {
  const a = add();
  const old = call(a.reply);
  queue.changeOwner(ownerPrincipalId, a.target.case_ref, 1, { kind: "claim" });
  expect(call({ ...a.reply, action: "apply", review_id: old.review_id })).toMatchObject({
    code: "QUESTION_CHANGED",
  });
  const updated = { ...a.reply, version: 2 };
  const preview = call(updated);
  ms += 300000;
  expect(call({ ...updated, action: "apply", review_id: preview.review_id })).toMatchObject({
    code: "REVIEW_EXPIRED_OR_CHANGED",
  });
  ms += 7 * 86400000 - 300001;
  const last = call(updated);
  expect(last.expires_at).toBe(new Date(ms + 1).toISOString());
  ms++;
  expect(call({ ...updated, action: "apply", review_id: last.review_id })).toMatchObject({
    code: "QUESTION_UNAVAILABLE",
  });
  expect(a.buyer()).toMatchObject({ status: "expired" });
  expect(call({ action: "list" }).items).toHaveLength(0);
});
it("本机拒绝凭据、联系方式、报价及未授权写请求，过滤非白名单回执", async () => {
  const { reply } = add();
  const scope = ["merchant:read", "merchant:questions-read"];
  const callTool = vi.fn(async (_tool: string, input: Record<string, unknown>) => {
    const result = call(input);
    if (result.items)
      result.items = (result.items as object[]).map((row) => ({
        ...row,
        buyer: "private",
        answer: "hidden",
      }));
    return { text: "", isError: false, structuredContent: result };
  });
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: QUESTIONS_READ }, { name: QUESTIONS_CHANGE }],
      callTool,
    }),
  };
  expect(await runQuestions(store, reply)).toMatchObject({ status: "blocked" });
  scope.push("merchant:questions-manage");
  for (const answer of [
    "",
    "请访问 https://test.example",
    "报价 35 元",
    "请联系 13800138000",
    "a@b.example",
    "密码 abc",
    "底价 9.90",
    "一".repeat(601),
    "多行\n内容",
  ]) {
    expect((await runQuestions(store, { ...reply, answer })).status).toBe("invalid");
  }
  expect(callTool).not.toHaveBeenCalled();
  expect(JSON.stringify(await runQuestions(store, { action: "list" }))).not.toMatch(
    /private|hidden/,
  );
  const preview = await runQuestions(store, reply);
  const result = await runQuestions(store, {
    ...reply,
    action: "apply",
    review_id: preview.review_id,
  });
  expect(result).toMatchObject({ status: "applied", item: { status: "answered" } });
  expect(JSON.stringify(result)).not.toContain(reply.answer);
});

it("报价专用模式不收集、不列出或处理其他主题，切回原模式后历史记录仍然存在", () => {
  const narrow = new BuyerFollowups(dir, merchantId, clock, true);
  const other = add(20);
  expect(narrow.create({ ...other.data, message: "other-message" })).toBeUndefined();
  expect(narrow.listOwner()).toEqual([]);
  expect(narrow.chatCase(other.target.case_ref)).toBeUndefined();
  expect(
    narrow.readBuyer(other.data.buyer, other.data.negotiation, other.target.case_ref),
  ).toBeUndefined();
  expect(() => narrow.changeOwner("owner", other.target.case_ref, 1, { kind: "claim" })).toThrow();
  expect(() =>
    narrow.changeFromChat("owner", other.target.case_ref, 1, { kind: "close" }, "pending"),
  ).toThrow();
  const cases = Array.from({ length: 12 }, (_, i) =>
    narrow.create({
      ...other.data,
      topic: "quote_request",
      buyer: "verified:" + i,
      message: "request-" + i,
    })!,
  );
  const first = narrow.chatPage("open", 0);
  const second = narrow.chatPage("open", 10);
  expect(first.items).toHaveLength(10);
  expect(first.next_cursor).toBe("10");
  expect(second.items).toHaveLength(2);
  expect(second.next_cursor).toBeNull();
  expect(narrow.listOwner()).toHaveLength(12);
  expect([...first.items, ...second.items].map((r) => r.case_ref).sort()).toEqual(
    cases.map((r) => r.case_ref).sort(),
  );
  const id = cases[0]!.case_ref;
  narrow.changeOwner("owner", id, 1, { kind: "claim" });
  const restarted = new BuyerFollowups(dir, merchantId, clock, true);
  expect(restarted.chatCase(id)).toMatchObject({ status: "in_progress", version: 2 });
  expect(restarted.readBuyer("verified:0", other.data.negotiation, id)).toMatchObject({
    status: "in_progress",
  });
  expect(restarted.readBuyer("verified:1", other.data.negotiation, id)).toBeUndefined();
  expect(new BuyerFollowups(dir, "another-store", clock, true).chatCase(id)).toBeUndefined();
  expect(() => restarted.changeOwner("owner", id, 2, { kind: "answer", answer: "100" })).toThrow();
  restarted.changeOwner("owner", id, 2, { kind: "close" });
  expect(restarted.chatPage("closed", 0).items[0]).toMatchObject({
    case_ref: id,
    status: "closed_without_answer",
  });
  expect(reopen().chatCase(other.target.case_ref)).toMatchObject({ status: "pending", version: 1 });
  expect(reopen().listOwner()).toHaveLength(13);
  ms += 7 * 86400000;
  expect(restarted.chatCase(id)).toBeUndefined();
  expect(restarted.readBuyer("verified:0", other.data.negotiation, id)).toMatchObject({
    status: "expired",
  });
});
