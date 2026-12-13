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
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { createA2aAuthVerifier, createA2aNodeCore } from "../src/a2a/node.js";
import { InquiryNonceStore } from "../src/a2a/inquiry-nonce-store.js";
import { StoreInquiryTests } from "../src/cloud/launch-inquiries.js";
import { sendTrial } from "../src/cloud/listing-buyer-check.js";
import { testProfile } from "./helpers.js";

vi.mock("node:dns/promises", { spy: true });

describe("WorkBuddy 商家端询价验收", () => {
  it("真实签名经过商家 KNP 入口。只排除本机登记的那条测试，外部自称测试仍计入触达", async () => {
    const dir = mkdtempSync(join(tmpdir(),"kiwi-trial-inquiry-"));
    const db = new DatabaseSync(":memory:");
    const registry = new StoreInquiryTests(db);
    const nonces = new InquiryNonceStore(dir);
    const origin = "https://merchant.example";
    const inquiries = vi.fn();
    const readProduct = vi.fn(async (sku:string) => {
      if (sku !== "SKU-1") throw new Error("wrong item");
      return {price:2.5,unit:"piece",currency:"CNY",source_evidence:{system:"fixture"}};
    });
    const core = createA2aNodeCore({
      profile:testProfile(), advertisedBase:origin, dataDir:dir,
      productSource: {getProduct:readProduct},
      isStoreTest:(id,sender) => registry.matches(id,sender),
      onCustomerInquiry: inquiries,
      authVerifier:createA2aAuthVerifier({mode:"signature", signingKeyDir:dir,signingKeyId:origin,
        advertisedBase:origin,authoritySource:"declared",openInquiryNonceStore:nonces}),
    });
    const server = createServer(core.server.handler());
    await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
    const target = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/a2a";
    const lookup = vi.spyOn(dns,"lookup").mockResolvedValue([{address:"1.1.1.1",family:4}] as never);
    const relay: typeof fetch = async (_url,init) => {
      if (init?.method !== "POST") return Response.json({available:true,catalog_agent_id:"cagt_test"});
      return fetch(target,init);
    };
    try {
      const check = (own: boolean) => sendTrial({
        catalogUrl:"https://catalog.example", title:"中性笔",fetchImpl:relay,
        binding:{merchant_id:"merchant",agent_id:"cagt_test",runtime_origin:origin,key_id:"kid",binding_id:"binding"},
      },{listing_id:"lst_1",sku:"SKU-1",checked_at:new Date().toISOString(),search:"found",inquiry:"not_sent"},
      (id,sender) => { if (own) registry.reserve(id,sender); return true; });
      const result = await check(true);
      expect(result.inquiry).toBe("received");
      expect(result.receipt).toEqual(expect.any(String));
      // 测试商品受报价底线约束；只展示商家实际回复，不从私有资料合成单价。
      expect(result.reply_text?.includes("非约束性信息")).toBe(true);
      expect(result.reply_text?.includes("2.50")).toBe(false);
      expect(readProduct).toHaveBeenCalledWith("SKU-1");
      expect(inquiries).not.toHaveBeenCalled();
      expect((await check(false)).inquiry).toBe("received");
      expect(inquiries).toHaveBeenCalledOnce();
      const stats = new DatabaseSync(join(dir,"a2a","stats.sqlite"),{readOnly:true});
      try {
        expect(stats.prepare("SELECT COUNT(*) n FROM buyer_contact_events").get()?.n).toBe(1);
      } finally { stats.close(); }
    } finally {
      lookup.mockRestore();
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
      core.close();
      nonces.close();
      db.close();
      rmSync(dir,{recursive:true,force:true});
    }
  });
});
