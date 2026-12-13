/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import * as dns from "node:dns/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendTrial } from "../src/cloud/listing-buyer-check.js";

vi.mock("node:dns/promises", { spy: true });
afterEach(() => { vi.restoreAllMocks(); });

/** 经过真实签名和 A2A 客户端，仅替换网络边界。 */
async function trial(state: string, message?: unknown) {
  vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "1.1.1.1", family: 4 }] as never);
  const claim = vi.fn(() => true);
  let sends = 0;
  const result = await sendTrial({
    catalogUrl: "https://catalog.example", title: "笔",
    binding: { merchant_id: "mkt_1", agent_id: "cagt_1", runtime_origin: "https://shop.example", key_id: "key", binding_id: "binding" },
    fetchImpl: async (_url, init) => {
      if (init?.method !== "POST") return Response.json({ available: true, catalog_agent_id: "cagt_1" });
      sends++;
      const rpc = JSON.parse(String(init.body));
      if (state === "timeout") throw new DOMException("timeout", "TimeoutError");
      if (state === "error") return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32603, message: "internal" } });
      return Response.json({ jsonrpc: "2.0", id: state === "wrong-id" ? "other" : rpc.id, result: { task: {
        id: "task", contextId: rpc.params.message.contextId, status: { state: state === "wrong-id" ? "completed" : state, message },
        artifacts: [{ parts: [{ text: "internal" }] }],
      } } });
    },
  }, { sku: "A", listing_id: "lst", checked_at: "2026-12-01T00:00:00Z", search: "found", inquiry: "not_sent" }, claim);
  expect(claim).toHaveBeenCalledOnce();
  expect(sends).toBe(1);
  expect(JSON.stringify(result)).not.toContain("internal");
  return result;
}

const reply = { role: "ROLE_AGENT", messageId: "msg", parts: [{ text: "可见正文" }] };
describe("店主实际测试回包", () => {
  it.each([
    ["submitted", "waiting"], ["input-required", "waiting"], ["failed", "failed"], ["canceled", "failed"],
    ["error", "failed"], ["timeout", "unknown"], ["unknown", "unknown"], ["wrong-id", "unknown"],
  ])("%s 不以任务编号或文本判断成功", async (state, expected) => {
    const result = await trial(state!, reply);
    expect(result.inquiry).toBe(expected);
    expect(result.reply_text).toBeUndefined();
  });

  it("waiting 与无正文的任务、拒绝明确区分", async () => {
    expect((await trial("working")).inquiry).toBe("waiting");
    expect((await trial("completed")).inquiry).toBe("received");
    const declined = await trial("completed", { ...reply, parts: [...reply.parts, { data: { decline: true, reason_code: "internal" } }] });
    expect(declined.inquiry).toBe("declined");
    expect(declined.reply_text).toBeUndefined();
  });

  it("只允许同一任务的商家纯文本，忽略空文本、错配和结构化字段", async () => {
    for (const override of [{ role: "user" }, { taskId: "other" }, { contextId: "other" }, { parts: [{ text: "  " }] },
      { parts: [{ data: { text: "internal" } }] }, { parts: [{ text: "a" + String.fromCodePoint(0x202e) + "b" }] }]) {
      expect((await trial("completed", { ...reply, ...override })).reply_text).toBeUndefined();
    }
    const text = await trial("working", { ...reply, taskId: "task", parts: [{ text: "长".repeat(601) }] });
    expect(text.reply_text).toEqual("长".repeat(599) + "…");
  });
});
