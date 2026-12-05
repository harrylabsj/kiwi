/** Copyright 2026 harrylabsj; SPDX-License-Identifier: Apache-2.0 */
import type { A2AClient } from "../a2a/client/client.js";
import { A2AClientError } from "../a2a/client/error.js";
import { assertSafeTargetUrl } from "../a2a/client/url-policy.js";
import { tr } from "../i18n.js";
import { finalizeEnvelope } from "../negotiation/domain/envelope.js";
import { newExchangeId, newMessageId, newNegotiationId } from "../negotiation/domain/identifiers.js";

export const ALIPAY_QR_REQUEST = "kiwi_alipay_collection_qr";
export const ALIPAY_QR_VIEW_PATH = "/collect/alipay/qr";
// Leave time for the Catalog's 24-second upstream deadline to return its status.
export const ALIPAY_QR_TRANSPORT_TIMEOUT_MS = 28_000;

export interface AlipayQrAgreement {
  negotiation_id: string;
  agreement_id: string;
  accepted_offer_id: string;
  terms_digest: string;
}

export type AlipayQrFailure = "not_configured" | "page_unreachable" | "transport_timeout" | "unavailable";

export type AlipayQrView =
  | { status: "available"; url: string; expires_at: string }
  | { status: AlipayQrFailure };

export function describeAlipayQrFailure(status: AlipayQrFailure): string {
  switch (status) {
    case "not_configured":
      return tr("The merchant has not enabled an Alipay collection QR.", "商家当前未启用支付宝收款码。");
    case "page_unreachable":
      return tr("The merchant's collection QR page could not be reached or verified.", "商家的收款码查看页无法访问或未通过验证。");
    case "transport_timeout":
      return tr("The merchant did not respond before the collection QR request timed out.", "查询收款码的传输超时，未收到商家结果。");
    case "unavailable":
      return tr("The collection QR query returned no usable result.", "本次未取得可用的收款码查询结果。");
  }
}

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
  let task;
  try {
    task = await client.sendMessage({ role: "user", messageId: envelope.message_id,
      parts: [{ kind: "data", data: { knp_envelope: envelope } }] });
  } catch (error) {
    if (error instanceof A2AClientError &&
        (error.kind === "timeout" || error.httpStatus === 504 || error.httpStatus === 408)) {
      return { status: "transport_timeout" };
    }
    throw error;
  }
  const parts = task.artifacts?.flatMap((artifact) => artifact.parts)
    .filter((part) => part.kind === "data" && part.data.type === ALIPAY_QR_REQUEST);
  const part = parts?.[0];
  if (task.status.state !== "completed" || parts?.length !== 1 || part?.kind !== "data") return { status: "unavailable" };
  const data = part.data;
  if (data.version !== 1 || data.agreement_id !== agreement.agreement_id) return { status: "unavailable" };
  if (data.status === "not_configured") return { status: "not_configured" };
  if (data.status === "page_unreachable") return { status: "page_unreachable" };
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
