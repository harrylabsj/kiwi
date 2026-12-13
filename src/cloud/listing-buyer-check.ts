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
import { NEGOTIATE_CAPABILITY } from "../a2a/negotiate.js";
import { envelopeToMessage } from "../buyer-core/a2a-knp.js";
import { finalizeEnvelope } from "../negotiation/domain/envelope.js";
import { newMessageId, newExchangeId, newNegotiationId } from "../negotiation/domain/identifiers.js";
import { A2AClient } from "../a2a/client/client.js";
import { A2AClientError } from "../a2a/client/error.js";
import type { A2ATask } from "../a2a/client/types.js";
import { OpenInquirySessionSigner } from "../a2a/open-inquiry-session.js";
import { createOpenInquiryTransport } from "../a2a/client/open-inquiry-transport.js";
import { KiwiCatalogSource } from "../discovery/catalog-source/kiwi-source.js";
import { createPinnedFetch } from "../merchant-gateway/pinned-fetch.js";
import { readJsonBody } from "../net/safe-http.js";
import type { FileListingPreview } from "./file-listing-publication.js";

export interface BuyerCheck {
  listing_id: string;
  sku: string;
  checked_at: string;
  search: "found" | "not_found" | "unknown";
  inquiry: "not_sent" | "unavailable" | "unknown" | "received" | "waiting" | "declined" | "failed";
  receipt?: string;
  sent_at?: string;
  // 仅用于店主当次响应。持久化回执只写入以上白名单字段。
  listing_digest?: string;
  keyword?: string;
  card?: { title: string; category: string; merchant: string };
  historical?: boolean;
  reply_text?: string;
  received_at?: string;
}
type Target = {
  catalogUrl: string;
  binding: FileListingPreview["binding"];
  title: string;
  publishedDigest?: string;
  fetchImpl?: typeof fetch;
};

// Only the frozen, already published title goes to public search. Never
// substitute the private product table or the signed publisher's list.
export async function searchAsBuyer(
  target: Target,
  result: BuyerCheck,
): Promise<BuyerCheck["search"]> {
  const { binding } = target;
  try {
    const source = new KiwiCatalogSource({
      baseUrl: target.catalogUrl,
      timeoutMs: 6000,
      fetchImpl: target.fetchImpl ?? createPinnedFetch(),
    });
    const matches = await source.searchListings({
      q: target.title,
      listing_type: "product",
      limit: 50,
    });
    if (!target.publishedDigest) return "unknown";
    const match = matches.slice(0, 50).find(
      ({ listing: l, merchant, agent }) =>
        l.listing_id === result.listing_id &&
        l.listing_digest === target.publishedDigest &&
        l.listing_type === "product" &&
        l.owner_agent_id === binding.agent_id &&
        agent.catalog_agent_id === binding.agent_id &&
        l.merchant_id === binding.merchant_id &&
        merchant.merchant_id === binding.merchant_id &&
        l.title === target.title &&
        l.source_product_ref === result.sku &&
        l.publication_state === "ACTIVE" &&
        agent.administrative_state === "active",
    );
    if (!match) return "not_found";
    result.card = {
      title: match.listing.title,
      category: match.listing.category,
      merchant: match.merchant.display_name,
    };
    return "found";
  } catch {
    return "unknown";
  }
}

/** 只读查询开放询价状态，不签发消息、不占用测试名额。 */
export async function trialAvailable(target: Target): Promise<boolean> {
  try {
    const signal = AbortSignal.timeout(6000);
    const transport = target.fetchImpl ?? createPinnedFetch();
    const response = await transport(
      new URL("/v1/agents/" + target.binding.agent_id + "/public-inquiry", target.catalogUrl),
      { redirect: "manual", signal, headers: { accept: "application/json" } },
    );
    if (!response.ok) return false;
    const capability = (await readJsonBody(response, { signal, maxBytes: 4096 })) as Record<string, unknown>;
    return capability.available === true && capability.catalog_agent_id === target.binding.agent_id;
  } catch {
    return false;
  }
}

// A2AClient 已核对本次 JSON-RPC id。商家 textReply 默认是 working，
// 而 pipeline 的拒绝也可能是 completed；两者都不能只看终态或任务编号。
function trialOutcome(task: A2ATask, context: string, requestId: string): Pick<BuyerCheck, "inquiry" | "receipt" | "reply_text"> {
  const { state, message } = task.status;
  if (!/^[\w:.-]{1,180}$/.test(task.id) || (task.contextId !== undefined && task.contextId !== context) ||
      (message?.taskId !== undefined && message.taskId !== task.id) ||
      (message?.contextId !== undefined && message.contextId !== context)) return { inquiry: "unknown" };
  const receipt = task.id;
  if (state === "failed" || state === "canceled") return { receipt, inquiry: "failed" };
  if (state === "unknown") return { receipt, inquiry: "unknown" };
  const parts = message?.role === "agent" && message.messageId !== requestId ? message.parts : [];
  if (parts.some(part => part.kind === "data" && part.data.decline === true)) return { receipt, inquiry: "declined" };
  if (state === "submitted" || state === "input-required") return { receipt, inquiry: "waiting" };
  // 只认商家正常询价返回的纯文本，不拼接 artifact、metadata 或结构化数据。
  const text = parts.length === 1 && parts[0]?.kind === "text" ? parts[0].text.trim() : "";
  if (!text || /[\p{Cc}\p{Cf}]/u.test(text.replace(/[\r\n\t]/g, ""))) {
    return { receipt, inquiry: state === "working" ? "waiting" : "received" };
  }
  const chars = Array.from(text);
  return { receipt, inquiry: "received", reply_text: chars.length <= 600 ? text : chars.slice(0, 599).join("") + "…" };
}

export type StoreVisibility = BuyerCheck["search"] | "changed";

// One bounded public scan for the whole workbook. Do not send the file,
// titles, private SKU list, owner credentials, or a test inquiry to search.
export async function searchStoreAsBuyer(
  target: Pick<Target, "binding" | "catalogUrl" | "fetchImpl">,
  expected: ReadonlyArray<{ sku: string; id: string; digest: string; title: string }>,
): Promise<Map<string, StoreVisibility>> {
  const {binding}=target;
  const result = new Map<string, StoreVisibility>();
  if (!expected.length) return result;
  const source=new KiwiCatalogSource({
    baseUrl:target.catalogUrl, timeoutMs:6000,fetchImpl:target.fetchImpl??createPinnedFetch(),
  });
  const matches=await source.searchListings({
    merchant_id:binding.merchant_id, owner_agent_id:binding.agent_id, listing_type:"product",
  },{completeStore:true,signal:AbortSignal.timeout(6000)});
  const bySku=new Map<string,typeof matches[number]["listing"]>();
  for(const {listing,merchant,agent} of matches){
    if(listing.merchant_id!==binding.merchant_id || merchant.merchant_id!==binding.merchant_id ||
       listing.owner_agent_id!==binding.agent_id || agent.catalog_agent_id!==binding.agent_id ||
       listing.listing_type!=="product" || listing.publication_state!=="ACTIVE" ||
       agent.administrative_state!=="active" || !listing.source_product_ref ||
       bySku.has(listing.source_product_ref)) throw Error("Unverified store search");
    bySku.set(listing.source_product_ref,listing);
  }
  for(const item of expected){
    const hit=bySku.get(item.sku);
    result.set(item.sku,!hit?"not_found":
      hit.listing_id===item.id && hit.listing_digest===item.digest && hit.title===item.title?"found":"changed");
  }
  return result;
}

// This probe is strictly opt-in. The caller verifies binding, receipt, local
// readiness and ownership. The public endpoint additionally enforces consent.
export async function sendTrial(
  target: Target,
  result: BuyerCheck,
  claim: (messageId: string, identity: string) => boolean | Promise<boolean>,
): Promise<BuyerCheck> {
  const { catalogUrl, binding } = target;
  if (result.search !== "found") return result;
  const unavailable = { ...result, inquiry: "unavailable" as const };
  let sent = false;
  try {
    const endpoint = new URL("/a2a", binding.runtime_origin).href;
    const transport = target.fetchImpl ?? createPinnedFetch();
    const relay = createOpenInquiryTransport({
      catalogOrigin: catalogUrl,
      catalogAgentId: binding.agent_id,
      merchantEndpoint: endpoint,
      fetchImpl: transport,
    });
    if (!await trialAvailable(target)) return unavailable;
    const signer = new OpenInquirySessionSigner();
    const client = new A2AClient({
      url: endpoint,
      signer,
      fetchImpl: relay,
      timeoutMs: 10000,
    });
    const probe = finalizeEnvelope({
      capability: NEGOTIATE_CAPABILITY, protocol_version: "1.0",
      negotiation_id: newNegotiationId(), exchange_id: newExchangeId(), message_id: newMessageId(),
      actor: "buyer", action: "inquiry", created_at: new Date().toISOString(),
      public_message: "【店主上线测试，不下单】请问这件商品的单价是多少？",
      payload: {type:"inquiry", subject:{sku:result.sku}, questions:[{code:"price.list"}]},
    });
    if (!await claim(probe.message_id, signer.keyid)) return { ...result, inquiry: "unknown" };
    sent = true;
    const task = await client.sendMessage({
      ...envelopeToMessage(probe, {kiwi_store_test:true}), contextId: probe.negotiation_id,
    });
    return { ...result, ...trialOutcome(task, probe.negotiation_id, probe.message_id) };
  } catch (error) {
    if (sent && error instanceof A2AClientError && error.kind === "jsonrpc_error") return { ...result, inquiry: "failed" };
    return sent ? { ...result, inquiry: "unknown" } : unavailable;
  }
}
