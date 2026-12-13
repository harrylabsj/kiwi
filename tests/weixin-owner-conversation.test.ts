/**
 * Copyright 2026 harrylabsj
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LedgerStore } from "../src/negotiation/ledger/index.js";
import { rankOwnerInquiries, WeixinOwnerConversation, type OwnerInquiry, type OwnerRangeStats, type WeixinOwnerConversationOptions } from "../src/merchant/weixin-owner-conversation.js";
import { createOwnerA2aInquirySource, createWorkbenchWeixinOwnerOptions } from "../src/merchant/weixin-owner-source.js";
import type { InboundMessage } from "../src/weixin/types.js";
import type { OwnerAgentDecision, WeixinOwnerAgent } from "../src/merchant/weixin-owner-agent.js";
import { ownerInventorySku, type OwnerInventoryObservation } from "../src/merchant/weixin-owner-inventory.js";

const scope = "fixture-key";
const account = "fixture-bound-account";
const principal = "fixture-owner";
const question = "今天哪三笔询价最该跟？";
const askDraft = "给第二笔起草回复，先给我看";
const signal = new AbortController().signal;

function message(id: string, text: string): InboundMessage {
  return { account, from_user_id: account, message_id: id, context_token: "test-context", text, direct_text: true };
}

describe("persisted owner follow-up", () => {
  let dir: string;
  let dbPath: string;
  let data: OwnerInquiry[];
  let revision: string | undefined;
  let store: WeixinOwnerConversation | undefined;
  let now: number;

  function open(compose?: WeixinOwnerConversationOptions["compose"], inventory?: WeixinOwnerConversationOptions["inventory"],
    delivery: Pick<WeixinOwnerConversationOptions, "replyToOwner" | "agent" | "conversationEntry"> = {},
    rangeStats?: ReturnType<typeof vi.fn<(since: number) => OwnerRangeStats>>) {
    const result = new WeixinOwnerConversation(dbPath, {
      enabled: true, workbenchOrigin: "https://merchant.example", ownerRevision: (p) => p === principal ? revision : undefined,
      source: { list: () => data, get: (id) => data.find((item) => item.id === id),
        ...(rangeStats === undefined ? {} : { rangeStats }) },
      ...(compose === undefined ? {} : { compose }),
      ...(inventory === undefined ? {} : { inventory }),
      ...delivery,
    }, () => now);
    store = result;
    return result;
  }

  function admit(c: WeixinOwnerConversation, ...messages: InboundMessage[]) {
    c.admit(scope, account, messages, c.consent(scope));
  }

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kiwi-weixin-owner-"));
    dbPath = path.join(dir, "owner.sqlite");
    now = Date.UTC(2026, 10, 23, 9);
    data = [
      { id: "inquiry-a", version: "v1", dueAt: now + 1000, receivedAt: now - 700, sku: "SKU-A" },
      { id: "inquiry-b", version: "v1", receivedAt: now - 200, sku: "SKU-B" },
      { id: "inquiry-c", version: "v1", dueAt: now - 1, receivedAt: now - 500, sku: "SKU-C" },
    ];
    revision = "owner-credentials-v1";
  });

  afterEach(() => {
    store?.close();
    store = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps draft history and deduplication across two credential rotations and a restart", async () => {
    const first = open();
    first.bind(principal, scope);
    admit(first, message("one", question));
    await first.prepare(scope, signal);
    const ref = first.status(principal, scope).preview!.match(/L-[0-9A-F]{8}/)![0];
    admit(first, message("two", `给 ${ref} 的第二笔起草回复`));
    await first.prepare(scope, signal);
    const draft = first.listDrafts(principal)[0]!;
    first.stageReconnect(principal, scope, "next", first.reconnectProof(principal, scope));
    first.close();
    const resumed = open();
    resumed.finishReconnect(scope);
    expect(resumed.status(principal, scope).authorized).toBe(true);
    resumed.finishReconnect("next");
    resumed.finishReconnect("next");
    expect(resumed.status(principal, scope).authorized).toBe(false);
    expect(resumed.status(principal, "next").authorized).toBe(true);
    resumed.admit(
      "next",
      account,
      [message("one", question), message("three", question)],
      resumed.consent("next"),
    );
    await resumed.prepare("next", signal);
    resumed.stageReconnect(principal, "next", "third", resumed.reconnectProof(principal, "next"));
    resumed.finishReconnect("third");
    resumed.admit(
      "third",
      account,
      [message("one", question), message("two", question), message("three", question)],
      resumed.consent("third"),
    );
    expect(resumed.listDrafts(principal)).toEqual([draft]);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) n FROM owner_turn").get()?.n).toBe(3);
      expect(db.prepare("SELECT COUNT(*) n FROM owner_reconnect WHERE committed=1").get()?.n).toBe(
        2,
      );
    } finally {
      db.close();
    }
  });

  it("never transfers model consent or reissues uncertain and queued sends on reconnection", async () => {
    const decide = vi
      .fn<Extract<WeixinOwnerAgent, { state: "configured" }>["decide"]>()
      .mockResolvedValue({ kind: "reply", text: "text" });
    const agent = {
      state: "configured" as const,
      provider: "fixture",
      model: "fixture",
      endpoint: "https://model.example",
      consent: "e".repeat(64),
      decide,
    };
    const c = open(undefined, undefined, { replyToOwner: true, agent });
    c.bind(principal, scope, agent.consent);
    admit(c, message("old", "你好"), message("old2", "你好"));
    const failed = vi.fn(async () => {
      throw Error("unknown send");
    });
    await expect(c.process(scope, signal, failed)).rejects.toThrow();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(c.status(principal, scope)).toMatchObject({ model_authorized: true, unknown_count: 1 });
    c.stageReconnect(principal, scope, "new", c.reconnectProof(principal, scope));
    c.finishReconnect("new");
    expect(c.status(principal, "new")).toMatchObject({
      authorized: true,
      model_authorized: false,
      unknown_count: 1,
    });
    const send = vi.fn(async () => {});
    c.admit("new", account, [message("old", "你好"), message("old2", "你好")], c.consent("new"));
    await c.process("new", signal, send);
    expect(send).not.toHaveBeenCalled();
    c.admit("new", account, [message("new", "你好")], c.consent("new"));
    await c.process("new", signal, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(decide).toHaveBeenCalledTimes(1);
  });
  it("cannot renew after a revocation or a change of principal authority", () => {
    const c = open();
    c.bind(principal, scope);
    const proof = c.reconnectProof(principal, scope);
    expect(() => c.reconnectProof("another", scope)).toThrow();
    c.stageReconnect(principal, scope, "new", proof);
    revision = "changed";
    expect(() => c.finishReconnect("new")).toThrow();
    c.revoke();
    expect(() => c.stageReconnect(principal, scope, "new", proof)).toThrow();
    expect(() => c.finishReconnect("new")).toThrow();
    expect(c.status(principal, "new").authorized).toBe(false);
  });

  it("rank is deterministic and uses a stable ID on ties", () => {
    const z = { ...data[0]!, id: "inquiry-z" };
    expect(rankOwnerInquiries([z, ...data], now).map((row) => row.id)).toEqual(["inquiry-c", "inquiry-a", "inquiry-z"]);
  });

  it("keeps real owner results local and uses explicit references from Workbench previews after restart", async () => {
    const a = open();
    a.bind(principal, scope);
    admit(a, message("1", question));
    const send = vi.fn(async () => {});
    await a.process(scope, signal, send);
    expect(send).not.toHaveBeenCalled();
    await a.prepare(scope, signal);
    const preview = a.status(principal, scope).preview as string;
    expect(preview).toContain("SKU-C");
    expect(preview.indexOf("SKU-C")).toBeLessThan(preview.indexOf("SKU-A"));
    const ref = preview.match(/L-[0-9A-F]{8}/)?.[0];
    expect(ref).toBeDefined();
    expect(a.status("someone-else", scope).preview).toBeNull();
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    a.close();
    const b = open();
    admit(b, message("1", question), message("2", `给 ${ref} 的第二笔起草回复`), message("2", `给 ${ref} 的第二笔起草回复`));
    await b.prepare(scope, signal);
    const [draft] = b.listDrafts(principal);
    expect(b.listDrafts(principal)).toHaveLength(1);
    expect(draft?.inquiry).toBe("inquiry-a");
    const offlineSend = vi.fn(async () => {});
    await b.process(scope, signal, offlineSend);
    expect(offlineSend).not.toHaveBeenCalled();
    expect(b.draft(principal, draft!.id)).toMatchObject({ current: true, publication: "not_configured" });
    expect(b.edit(principal, draft!.id, 1, "商品需求正在核对，谢谢。特别需求请补充。" )).toMatchObject({ version: 2 });
    expect(() => b.edit(principal, draft!.id, 1, "旧版编辑")).toThrow(/版本|变化/);
    expect(() => b.draft("someone-else", draft!.id)).toThrow();
    data = [];
    expect(b.draft(principal, draft!.id).current).toBe(false);
    expect(() => b.edit(principal, draft!.id, 2, "事实已变化")).toThrow(/变化/);
  });

  it("only accepts paired private text with an ID, and clears old consent without losing dedupe", async () => {
    const a = open();
    a.bind(principal, scope);
    const previousConsent = a.consent(scope);
    admit(a, { ...message("1", question), direct_text: undefined } as unknown as InboundMessage,
      { ...message("2", question), from_user_id: "other" }, message("", question));
    await a.prepare(scope, signal);
    expect(a.status(principal, scope).preview).toBeNull();
    admit(a, message("3", question));
    await a.prepare(scope, signal);
    expect(a.status(principal, scope).preview).not.toBeNull();
    a.clear(principal, scope);
    a.admit(scope, account, [message("4", question)], previousConsent);
    admit(a, message("3", question));
    await a.prepare(scope, signal);
    expect(a.status(principal, scope).preview).toBeNull();
  });

  it("does not use a short list reference that matches two saved previews", async () => {
    const a = open();
    a.bind(principal, scope);
    admit(a, message("first", question), message("second", question));
    await a.prepare(scope, signal);
    const second = new DatabaseSync(dbPath);
    try {
      second.exec(`UPDATE owner_turn SET list=json_set(list, '$.ref', 'L-0123ABCD') WHERE list IS NOT NULL`);
    } finally { second.close(); }
    admit(a, message("pick", "给 L-0123ABCD 的第一笔起草回复"));
    await a.prepare(scope, signal);
    expect(a.status(principal, scope).preview).toContain("未能确认");
    expect(a.listDrafts(principal)).toHaveLength(0);
  });

  it("validates the batch before any cursor advancement can be acknowledged", () => {
    const a = open();
    a.bind(principal, scope);
    const second = new DatabaseSync(dbPath);
    try {
      second.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON owner_turn WHEN NEW.text = 'fixture batch failure'
        BEGIN SELECT RAISE(ABORT, 'fixture'); END;`);
      expect(() => admit(a, message("1", question), message("2", "fixture batch failure"))).toThrow();
      expect(second.prepare("SELECT COUNT(*) count FROM owner_turn").get()).toMatchObject({ count: 0 });
    } finally { second.close(); }
  });

  it("answers range and today stats with local counts only and stays honest when the source is not provisioned", async () => {
    const stats = vi.fn((_since: number): OwnerRangeStats => ({ inquiries: 3, pending: 2 }));
    const c = open(undefined, undefined, { replyToOwner: true }, stats);
    c.bind(principal, scope);
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    admit(c, message("1", "请查询一下过去 7 天有没有来咨询的客户"), message("2", "今天有买家来咨询吗？"));
    await c.process(scope, signal, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[0].text).toBe(
      "过去 7 天有 3 笔买家咨询进入询价链路，其中 2 笔仍待回复。仅覆盖已接入的 A2A 询价链路，不含其他渠道；明细请在工作台核对。");
    expect(stats.mock.calls[0]?.[0]).toBe(now - 7 * 24 * 60 * 60_000);
    // 「今天」按对话时区本地零点：2026-11-23 09:00Z = 北京时间 17:00，零点回推为 2026-11-22T16:00Z。
    expect(send.mock.calls[1]?.[0].text).toBe(
      "今天有 3 笔买家咨询进入询价链路，其中 2 笔仍待回复。仅覆盖已接入的 A2A 询价链路，不含其他渠道；明细请在工作台核对。");
    expect(stats.mock.calls[1]?.[0]).toBe(Date.UTC(2026, 10, 22, 16));
    c.close();
    const d = open(undefined, undefined, { replyToOwner: true });
    d.bind(principal, scope);
    const send2 = vi.fn(async (_input: { text: string; context: string }) => {});
    admit(d, message("range-noprovision", "过去 3 天有没有来咨询的客户"));
    await d.process(scope, signal, send2);
    expect(send2.mock.calls[0]?.[0].text).toContain("未接入按时间的咨询统计来源");
  });

  it.each([["十五", 15], ["二十", 20], ["二十一", 21], ["三十", 30], ["１２", 12]] as const)(
    "uses all of %s to select a %i-day ledger interval", async (phrase, days) => {
      const stats = vi.fn((_since: number): OwnerRangeStats => ({ inquiries: 3, pending: 2 }));
      const c = open(undefined, undefined, { replyToOwner: true }, stats);
      c.bind(principal, scope);
      const send = vi.fn(async (_input: { text: string; context: string }) => {});
      admit(c, message("range", `过去${phrase}天有哪些询价？`));
      await c.process(scope, signal, send);
      expect(stats.mock.calls).toEqual([[now - days * 86_400_000]]);
      expect(send.mock.calls[0]?.[0].text).toContain(`过去 ${days} 天有 3 笔`);
    });

  it.each(["过去三十一天", "过去0天", "过去1.5天", "过去半天", "过去 -2 天", "过去 5 到 10 天", "最近 5 天和过去 10 天"])(
    "asks about the interval in %s without querying the ledger", async (phrase) => {
      const stats = vi.fn((_since: number): OwnerRangeStats => ({ inquiries: 3, pending: 2 }));
      const c = open(undefined, undefined, { replyToOwner: true }, stats);
      c.bind(principal, scope);
      const send = vi.fn(async (_input: { text: string; context: string }) => {});
      admit(c, message("range", `${phrase}有几笔买家咨询？`));
      await c.process(scope, signal, send);
      expect(stats).not.toHaveBeenCalled();
      expect(send.mock.calls[0]?.[0].text).toContain("本次没有查询");
    });

  it("does not send explicit or ambiguous intervals to an authorized model", async () => {
    const decide = vi.fn<Extract<WeixinOwnerAgent, { state: "configured" }>["decide"]>()
      .mockResolvedValue({ kind: "range", days: 5 });
    const agent = { state: "configured" as const, provider: "fixture", model: "fixture", endpoint: "https://model.example", consent: "a".repeat(64), decide };
    const stats = vi.fn((_since: number): OwnerRangeStats => ({ inquiries: 3, pending: 2 }));
    const c = open(undefined, undefined, { replyToOwner: true, agent }, stats);
    c.bind(principal, scope, agent.consent);
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    admit(c, message("valid", "过去十五天有几笔咨询？"), message("ambiguous", "过去 15 到 20 天有几笔咨询？"));
    await c.process(scope, signal, send);
    expect(decide).not.toHaveBeenCalled();
    expect(stats.mock.calls).toEqual([[now - 15 * 86_400_000]]);
    expect(send.mock.calls.map(([input]) => input.text)).toEqual([
      expect.stringContaining("过去 15 天有 3 笔"), expect.stringContaining("本次没有查询"),
    ]);
  });

  it("answers unsupported requests with an explicit scope statement instead of a substituted query", async () => {
    const c = open(undefined, undefined, { replyToOwner: true });
    c.bind(principal, scope);
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    admit(c, message("u1", "帮我看看上个月的销售趋势怎么样"));
    await c.process(scope, signal, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0].text).toContain("超出了我目前能核实的范围");
    expect(send.mock.calls[0]?.[0].text).not.toMatch(/\d+ 笔/);
  });

  it("reports the pending count but lists only the top three and can repeat it in natural language", async () => {
    data.push({ id: "inquiry-d", version: "v1", receivedAt: now - 100 });
    const c = open(undefined, undefined, { replyToOwner: true });
    c.bind(principal, scope);
    admit(c, message("list", question), message("repeat", "刚才聊到哪里？"));
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    await c.process(scope, signal, send);
    expect(send).toHaveBeenCalledTimes(2);
    const first = send.mock.calls[0]?.[0].text;
    expect(first).toContain("有 4 笔待跟进询价，先列优先的 3 笔");
    expect(first?.match(/^\d+\. /gm)).toHaveLength(3);
    expect(send.mock.calls[1]?.[0].text).toBe(first);
  });

  it("does not guess when a newer list send is unknown or automatically resend it on restart", async () => {
    const a = open(undefined, undefined, { replyToOwner: true });
    a.bind(principal, scope);
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    admit(a, message("1", question));
    await a.process(scope, signal, send);
    admit(a, message("2", question));
    await expect(a.process(scope, signal, async () => { throw new Error("timeout after request"); })).rejects.toThrow();
    expect(a.status(principal, scope).unknown_count).toBe(1);
    a.close();
    const b = open(undefined, undefined, { replyToOwner: true });
    admit(b, message("2", question), message("3", askDraft));
    await b.process(scope, signal, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ text: expect.stringContaining("未能确认") });
    expect(send.mock.calls.at(-1)?.[0].text).not.toMatch(/L-[0-9A-F]{8}/);
    expect(b.listDrafts(principal)).toHaveLength(0);
  });

  it("keeps scheduling and private preferences separate from formal policy and outbound", async () => {
    const a = open();
    a.bind(principal, scope);
    expect(a.preference(principal)).toMatchObject({ version: 0, style: null });
    expect(a.setPreference(principal, 0, "concise")).toMatchObject({ version: 1, style: "concise" });
    expect(() => a.setPreference(principal, 0, "warm")).toThrow(/版本/);
    expect(a.setPreference(principal, 1, null)).toMatchObject({ version: 2, style: null });
    expect(() => a.preference("other-principal")).toThrow();
    admit(a, message("digest", "工作日下午五点，把待回复询价发给我"));
    await a.prepare(scope, signal);
    expect(a.status(principal, scope).rule_proposal).toMatchObject({ delivery: "workbench_only", prepare: {
      template: "unfinished_inquiry_digest", trigger_spec: { local_time: "17:00", day_filter: "weekdays" },
    } });
    admit(a, message("policy", "以后大额报价先找我"));
    await a.prepare(scope, signal);
    expect(a.status(principal, scope)).toMatchObject({ preview: expect.stringContaining("未更改任何政策"), rule_proposal: null });
  });

  it("only accepts exact stock queries and drops the result of an in-flight read after clear", async () => {
    expect(ownerInventorySku("查询库存：SKU-01？")).toBe("SKU-01");
    expect(ownerInventorySku("查库存 SKU-01 SKU-02")).toBeUndefined();
    expect(ownerInventorySku("查库存 https://example.com/item")).toBeUndefined();
    expect(ownerInventorySku("把 SKU-01 的库存改为 0")).toBeUndefined();
    let finish!: (observation: OwnerInventoryObservation) => void;
    const inventory = vi.fn((_sku: string) => new Promise<OwnerInventoryObservation>((resolve) => { finish = resolve; }));
    const a = open(undefined, inventory);
    a.bind(principal, scope);
    admit(a, message("inventory", "查库存 SKU-01"));
    const pending = a.prepare(scope, signal);
    expect(inventory).toHaveBeenCalledExactlyOnceWith("SKU-01");
    a.clear(principal, scope);
    finish({ sku: "SKU-01", stock: 0, listingPaused: false, observedAt: now });
    await pending;
    expect(a.status(principal, scope).preview).toBeNull();
  });

  it("requires the exact owner epoch, consent, and a settled inbox for migration", async () => {
    const c = open(undefined, undefined, { replyToOwner: true });
    c.bind(principal, scope);
    const db = new DatabaseSync(dbPath);
    try {
      const epoch = db.prepare("SELECT epoch FROM owner_binding").get()!.epoch as string;
      const current = () => c.migrationBinding(principal, epoch, scope);
      const first = current();
      expect(first).toMatch(/^[a-f0-9]{64}$/);
      expect(c.migrationBinding("another", epoch, scope)).toBeUndefined();
      expect(c.migrationBinding(principal, epoch, "changed")).toBeUndefined();
      expect(c.migrationBinding(principal, "*", scope)).toBeUndefined();
      revision = "new-owner";
      expect(current()).toBeUndefined();
      revision = "owner-credentials-v1";
      admit(c, message("question", question));
      expect(current()).toBeUndefined();
      const send = vi.fn(async () => { throw Error("indeterminate"); });
      await expect(c.process(scope, signal, send)).rejects.toThrow("indeterminate");
      expect(current()).toBeUndefined();
      expect(c.status(principal, scope).unknown_count).toBe(1);
      db.exec("UPDATE owner_turn SET state='ready'");
      expect(current()).toBeUndefined();
      db.exec("UPDATE owner_turn SET state='accepted'");
      expect(current()).toBe(first);
      c.clear(principal, scope);
      expect(current()).not.toBe(first);
      c.revoke();
      expect(current()).toBeUndefined();
    } finally { db.close(); }
  });

  it("routes new and replayed owner replies through WorkBuddy without echoing a draft", async () => {
    let chat = false;
    const a = open(undefined, undefined, { replyToOwner: true, conversationEntry: () => chat });
    a.bind(principal, scope);
    const received: string[] = [];
    const send = async ({ text }: { text: string }) => { received.push(text); };
    admit(a, message("1", question), message("2", askDraft));
    await a.process(scope, signal, send);
    expect(received.at(-1)).toContain("/merchant/weixin");
    chat = true;
    admit(a, message("3", "刚才的回复再说一遍"), message("4", "查库存 SKU-01"), message("5", askDraft));
    await a.process(scope, signal, send);
    expect(received).toHaveLength(5);
    for (const text of received.slice(2)) {
      expect(text).toContain("WorkBuddy");
      expect(text).not.toMatch(/工作台|merchant|您好|SKU-/);
    }
    expect(received[2]).toContain("查看店主微信草稿");
    expect(received[4]).toContain("尚未发送给买家");
    expect(a.listDrafts(principal)).toHaveLength(2);
  });

  it("does not read exact stock on the simulated outbound path", async () => {
    const inventory = vi.fn(async (sku: string) => ({ sku, stock: 12345, listingPaused: false, observedAt: now }));
    const a = open(undefined, inventory, { replyToOwner: true });
    a.bind(principal, scope);
    admit(a, message("inventory", "查库存 SKU-01"));
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    await a.process(scope, signal, send);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining("请在工作台查看") }));
    expect(send.mock.calls[0]?.[0].text).not.toContain("12345");
    expect(inventory).not.toHaveBeenCalled();
  });

  it("requires new consent when upgrading a preview and never sends a previously queued message", async () => {
    const preview = open();
    preview.bind(principal, scope);
    const oldConsent = preview.consent(scope);
    admit(preview, message("old", question));
    preview.close();
    const direct = open(undefined, undefined, { replyToOwner: true });
    const send = vi.fn(async (_input: { text: string; context: string }) => {});
    expect(direct.status(principal, scope)).toMatchObject({ delivery: "paired_owner", authorized: false });
    await direct.process(scope, signal, send);
    direct.bind(principal, scope);
    direct.admit(scope, account, [message("old-batch", question)], oldConsent);
    admit(direct, message("old", question), message("new", "你是谁？"));
    await direct.process(scope, signal, send);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining("Kiwi 商家智能体") }));
    expect(direct.listDrafts(principal)).toHaveLength(0);
  });

  it("drops queued replies on revoke and does not replay the in-flight reply into a new binding", async () => {
    let finish!: () => void;
    const send = vi.fn<(reply: { text: string; context: string }) => Promise<void>>();
    send.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue(undefined);
    const c = open(undefined, undefined, { replyToOwner: true });
    c.bind(principal, scope);
    admit(c, message("1", question), message("2", askDraft));
    const first = c.process(scope, signal, send);
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    c.revoke();
    finish();
    await first;
    expect(send).toHaveBeenCalledTimes(1);
    expect(c.listDrafts(principal)).toHaveLength(0);
    c.bind(principal, scope);
    admit(c, message("2", askDraft), message("3", "刚才的清单再说一遍"));
    await c.process(scope, signal, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0].text).toContain("没有可复述的近期回复");
  });

  it("keeps rule replies separate from model consent and does not restore a stale consent after restart", async () => {
    const decide = vi.fn<Extract<WeixinOwnerAgent, { state: "configured" }>["decide"]>().mockResolvedValue({ kind: "reply", text: "模型回复" });
    const agent = { state: "configured" as const, provider: "fixture", model: "fixture", endpoint: "https://model.example", consent: "a".repeat(64), decide };
    const opts = { replyToOwner: true, agent };
    const channel = open(undefined, undefined, opts);
    const send = vi.fn(async () => {});
    channel.bind(principal, scope);
    admit(channel, message("rules", "你好"));
    await channel.process(scope, signal, send);
    expect(channel.status(principal, scope)).toMatchObject({ authorized: true, model_authorized: false });
    expect(decide).not.toHaveBeenCalled();
    const rulesEpoch = channel.consent(scope);
    channel.bind(principal, scope, agent.consent);
    channel.admit(scope, account, [message("late-rules", "不应送给模型")], rulesEpoch);
    admit(channel, message("model", "你好"));
    await channel.process(scope, signal, send);
    expect(decide).toHaveBeenCalledExactlyOnceWith({ text: "你好", history: [] }, expect.any(AbortSignal));
    channel.stopModel(principal, scope);
    expect(channel.status(principal, scope)).toMatchObject({ authorized: true, model_authorized: false });
    channel.bind(principal, scope, agent.consent);
    channel.close();
    const unavailable = open(undefined, undefined, { replyToOwner: true, agent: { state: "unavailable" } });
    expect(unavailable.status(principal, scope)).toMatchObject({ authorized: true, model_authorized: false });
    unavailable.close();
    const restored = open(undefined, undefined, opts);
    expect(restored.status(principal, scope)).toMatchObject({ authorized: true, model_authorized: false });
  });

  it("aborts the current model call on clear, drops its late result and starts with empty history", async () => {
    let release!: (value: OwnerAgentDecision) => void;
    let modelSignal: AbortSignal | undefined;
    const decide = vi.fn<Extract<WeixinOwnerAgent, { state: "configured" }>["decide"]>();
    decide.mockImplementationOnce((_turn, current) => {
      modelSignal = current;
      return new Promise((resolve) => { release = resolve; });
    }).mockResolvedValue({ kind: "reply", text: "新对话" });
    const c = open(undefined, undefined, { replyToOwner: true,
      agent: { state: "configured", provider: "fixture", model: "fixture", endpoint: "https://model.example", consent: "a".repeat(64), decide } });
    c.bind(principal, scope, "a".repeat(64));
    const send = vi.fn(async () => {});
    admit(c, message("old", "这是旧对话"));
    const pending = c.process(scope, signal, send);
    expect(modelSignal?.aborted).toBe(false);
    c.clear(principal, scope);
    expect(modelSignal?.aborted).toBe(true);
    release({ kind: "reply", text: "不应该发送" });
    await pending;
    expect(send).not.toHaveBeenCalled();
    admit(c, message("new", "这是新对话"));
    await c.process(scope, signal, send);
    expect(decide.mock.calls[1]?.[0].history).toEqual([]);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "新对话" }));
  });

  it("does not repeat a reserved model attempt after a worker restart", async () => {
    const decide = vi.fn<Extract<WeixinOwnerAgent, { state: "configured" }>["decide"]>();
    const delivery = { replyToOwner: true, agent: { state: "configured" as const,
      provider: "fixture", model: "fixture", endpoint: "https://model.example", consent: "a".repeat(64), decide } };
    const c = open(undefined, undefined, delivery);
    c.bind(principal, scope, delivery.agent.consent);
    admit(c, message("interrupted", "你好"));
    const restart = new AbortController();
    decide.mockImplementationOnce(async () => {
      restart.abort();
      throw new Error("worker interrupted");
    });
    const send = vi.fn(async () => {});
    await c.process(scope, restart.signal, send);
    c.close();
    const reopened = open(undefined, undefined, delivery);
    await reopened.process(scope, signal, send);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining("未自动重试") }));
  });

  it("fences a late composer after owner credential rotation and a concurrent clear", async () => {
    let release: ((s: string) => void) | undefined;
    const c = open(() => new Promise((resolve) => { release = resolve; }));
    c.bind(principal, scope);
    admit(c, message("1", question));
    await c.prepare(scope, signal);
    const preview = c.status(principal, scope).preview;
    const ref = typeof preview === "string" ? preview.match(/L-[0-9A-F]{8}/)?.[0] : undefined;
    expect(ref).toBeDefined();
    admit(c, message("2", `给 ${ref} 的第二笔起草回复`));
    const processing = c.prepare(scope, signal);
    expect(release).toBeTypeOf("function");
    c.clear(principal, scope);
    revision = "rotated";
    release!("fixture late reply");
    await processing;
    expect(c.status(principal, scope).authorized).toBe(false);
    expect(c.listDrafts(principal)).toHaveLength(0);
  });
});

it("keeps real owner replies off by default and enables them only through the separate switch", () => {
  const input = { flag: "1", dataDir: "/unused", adminDir: "/unused", merchantId: "fixture", agentId: "fixture-agent",
    origin: "https://merchant.example" };
  expect(createWorkbenchWeixinOwnerOptions(input)).toMatchObject({ enabled: true, replyToOwner: false });
  const disabled = createWorkbenchWeixinOwnerOptions({ ...input, flag: undefined, replyFlag: "true" });
  expect(disabled).toMatchObject({ enabled: false, replyToOwner: false });
  const direct = createWorkbenchWeixinOwnerOptions({ ...input, flag: undefined, replyFlag: "1", origin: undefined });
  expect(direct).toMatchObject({ enabled: true, replyToOwner: true });
});

describe("A2A inquiry source", () => {
  it("requires the local merchant binding, skips already answered and avoids raw buyer payload", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kiwi-weixin-ledger-"));
    const data = createOwnerA2aInquirySource(dir, "agent-local");
    const ledger = new LedgerStore({ dir: path.join(dir, "a2a") });
    const cap = { capability: "com.harrylabsj.kiwi.shopping.negotiation", protocol_version: "1.0" };
    const at = "2026-11-23T00:00:00.000Z";
    try {
      for (const [id, local] of [["pending", "agent-local"], ["foreign", "agent-other"], ["answered", "agent-local"]] as const) {
        expect(ledger.ensureCounterpartyBinding({ negotiationId: id, actor: "buyer", localIdentity: local, senderIdentity: "buyer-1" })).toBe("bound");
        if (id === "answered") ledger.append({
          event_kind: "message_sent", negotiation_id: id, message_id: "out", in_reply_to: "in",
          identity: { sender_identity: local, counterparty_identity: "buyer-1", actor: "merchant" },
          capability: cap, outcome: { kind: "ok" }, occurred_at: at,
        });
        ledger.appendSegmented({
          event_kind: "message_received", negotiation_id: id, message_id: "in",
          identity: { sender_identity: "buyer-1", counterparty_identity: "buyer-1", actor: "buyer" },
          capability: cap, outcome: { kind: "ok" }, occurred_at: at,
          wire_payload: { action: "rfq", public_message: "buyer free text", payload: { items: [{ sku: "SKU-1", quantity: { value: 2 } }] } },
        });
      }
      expect(data.list()).toEqual([expect.objectContaining({ id: "pending", sku: "SKU-1", quantity: 2 })]);
      expect(JSON.stringify(data.get("pending"))).not.toContain("buyer free text");
      expect(data.get("foreign")).toBeUndefined();
      expect(data.get("answered")).toBeUndefined();
      // 区间统计按链路计：已回复的计入 inquiries 但不算 pending；未绑定本商家的不计；区间外不计。
      expect(data.rangeStats!(Date.now() - 7 * 24 * 60 * 60_000)).toEqual({ inquiries: 2, pending: 1 });
      expect(data.rangeStats!(Date.now() + 60_000)).toEqual({ inquiries: 0, pending: 0 });
      expect(JSON.stringify(data.rangeStats!(0))).not.toContain("buyer free text");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
