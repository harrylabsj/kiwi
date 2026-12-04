/** Copyright 2026 harrylabsj; SPDX-License-Identifier: Apache-2.0 */
import type { A2AClient } from "../a2a/client/client.js";
import { assertSafeTargetUrl } from "../a2a/client/url-policy.js";
import { finalizeEnvelope } from "../negotiation/domain/envelope.js";
import { newExchangeId, newMessageId, newNegotiationId } from "../negotiation/domain/identifiers.js";

export const ALIPAY_QR_REQUEST = "kiwi_alipay_collection_qr";
export const ALIPAY_QR_VIEW_PATH = "/collect/alipay/qr";

export interface AlipayQrAgreement {
  negotiation_id: string;
  agreement_id: string;
  accepted_offer_id: string;
  terms_digest: string;
}

export type AlipayQrView =
  | { status: "available"; url: string; expires_at: string }
  | { status: "not_configured" | "unavailable" };

export function hasAlipayQrRequest(subject: unknown): boolean {
  return subject !== null && typeof subject === "object" && Object.hasOwn(subject, ALIPAY_QR_REQUEST);
}

export function parseAlipayQrAgreement(value: unknown): AlipayQrAgreement | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { agreement_id, negotiation_id, accepted_offer_id, terms_digest } = value as Record<string, unknown>;
  const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  // BuyerProtocolRecovery uses `neg_${contentDigest(...)}` for durable RFQ IDs.
  if (typeof negotiation_id !== "string" || (!id(negotiation_id) && !/^neg_sha256:[a-f0-9]{64}$/.test(negotiation_id))) return undefined;
  if (!id(agreement_id) || !id(accepted_offer_id) ||
      typeof terms_digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(terms_digest)) return undefined;
  return { agreement_id, negotiation_id, accepted_offer_id, terms_digest };
}

export function parseAlipayQrInquiry(subject: unknown): AlipayQrAgreement | undefined {
  if (!hasAlipayQrRequest(subject)) return undefined;
  const query = (subject as Record<string, unknown>)[ALIPAY_QR_REQUEST];
  if (query === null || typeof query !== "object" || (query as { version?: unknown }).version !== 1) return undefined;
  return parseAlipayQrAgreement(query);
}

export async function requestAlipayQr(
  client: Pick<A2AClient, "sendMessage">,
  endpoint: string,
  agreement: AlipayQrAgreement,
  now: () => string = () => new Date().toISOString(),
): Promise<AlipayQrView> {
  const envelope = finalizeEnvelope({
    protocol_version: "1.0", capability: "com.harrylabsj.kiwi.shopping.negotiation",
    negotiation_id: newNegotiationId(), exchange_id: newExchangeId(), message_id: newMessageId(),
    actor: "buyer", action: "inquiry", created_at: now(),
    payload: { type: "inquiry", subject: { [ALIPAY_QR_REQUEST]: { version: 1, ...agreement } } },
  });
  const task = await client.sendMessage({ role: "user", messageId: envelope.message_id,
    parts: [{ kind: "data", data: { knp_envelope: envelope } }] });
  const parts = task.artifacts?.flatMap((artifact) => artifact.parts)
    .filter((part) => part.kind === "data" && part.data.type === ALIPAY_QR_REQUEST);
  const part = parts?.[0];
  if (task.status.state !== "completed" || parts?.length !== 1 || part?.kind !== "data") return { status: "unavailable" };
  const data = part.data;
  if (data.version !== 1 || data.agreement_id !== agreement.agreement_id) return { status: "unavailable" };
  if (data.status === "not_configured") return { status: "not_configured" };
  if (data.status !== "available" || typeof data.url !== "string" || typeof data.expires_at !== "string" ||
      !(Date.parse(data.expires_at) > Date.parse(now()))) return { status: "unavailable" };
  try {
    const url = assertSafeTargetUrl(data.url, { allowLoopback: false });
    if (url.protocol === "https:" && url.origin === new URL(endpoint).origin && url.pathname === ALIPAY_QR_VIEW_PATH &&
        url.search === "" && /^#[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(url.hash) && url.hash.length <= 512) {
      return { status: "available", url: url.href, expires_at: data.expires_at };
    }
  } catch { /* Unverifiable links are not presented. */ }
  return { status: "unavailable" };
}
