/* Copyright 2026 harrylabsj
 * SPDX-License-Identifier: Apache-2.0
 */

import { NONCE_RETRY_AFTER_SECONDS } from "../trust/identity/nonce.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { CloudRequestListener } from "./http-router.js";
import { DEFAULT_COVERED_COMPONENTS, parseSignatureInput } from "../trust/identity/index.js";
import { assertSafeTargetUrl } from "../a2a/client/url-policy.js";
import { ALIPAY_QR_VIEW_PATH, type AlipayQrView } from "../handoff/alipay-qr-request.js";
import { createPinnedFetch } from "../merchant-gateway/pinned-fetch.js";
import { isWorkbuddyAppOrigin } from "./access/workbuddy-share-link.js";
import { createRequestBudget } from "../net/request-budget.js";

export const ALIPAY_PRIVATE_PATH = "/buyer/v1/collection/alipay";
export const ALIPAY_LANDING_PREFIX = "/collect/alipay/";

const PRIVATE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
};

export interface AlipayCollectionReadBinding {
  negotiationId: string;
  offerId: string;
  version: string;
  agreementId: string;
  termsDigest: string;
}

export interface AlipayCollectionQuote {
  version: string;
  totalMinor: number;
  currency: "CNY";
  expiresAt: string;
}

const MAX_SIGNATURE_INPUT_BYTES = 2048;

/** 读敏感资料时要求单个完整签名与随机 nonce；身份、签名及重放仍由 A2A verifier 验证。 */
export function hasAlipayReadSignature(signatureInput: unknown): boolean {
  if (typeof signatureInput !== "string" || signatureInput.length > MAX_SIGNATURE_INPUT_BYTES) return false;
  try {
    const [entry, ...rest] = parseSignatureInput(signatureInput);
    return entry !== undefined && rest.length === 0 && /^[a-f0-9]{32}$/.test(entry.params.nonce ?? "") &&
      DEFAULT_COVERED_COMPONENTS.every((component) => entry.components.includes(component));
  } catch { return false; }
}

type VerifiedCollectionBuyer = { merchantId: string; buyerPrincipalId: string };

interface Options {
  merchantId: string;
  verifyBuyer: (req: IncomingMessage, body: Buffer) => Promise<VerifiedCollectionBuyer | "temporarily_unavailable" | undefined>;
  lookup: (input: AlipayCollectionReadBinding & { buyerPrincipalId: string }) => AlipayCollectionQuote | undefined;
  current: () => { version: string; enabled: boolean; recipient: string; account?: string; qrPngBase64?: string } | undefined;
  now?: () => number;
}

function json(res: ServerResponse, status: number, value: object): void {
  res.writeHead(status, { ...PRIVATE_HEADERS, "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(value));
}

function bindingFrom(raw: Buffer): AlipayCollectionReadBinding | undefined {
  try {
    const input = JSON.parse(raw.toString("utf8")) as Partial<AlipayCollectionReadBinding> | null;
    if (input === null || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 5) return;
    const { negotiationId, offerId, version, agreementId, termsDigest } = input;
    const id = (v: unknown): v is string => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
    if (!id(negotiationId) || !id(offerId) || !id(version) || !id(agreementId) ||
        typeof termsDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(termsDigest)) return;
    return { negotiationId, offerId, version, agreementId, termsDigest };
  } catch { return undefined; }
}

async function readBinding(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Do not destroy the connection on iterator early exit: return a bounded error.
  for await (const value of req.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as string);
    size += chunk.length;
    if (size > 2048) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** 公开地址仅供安全探测；完整收款资料仅从验签 API 返回。 */
export function createAlipayCollectionHttp(options: Options): { landing: CloudRequestListener; privateDetails: CloudRequestListener } {
  const landing: CloudRequestListener = (req, res) => {
    if (req.method !== "HEAD" && req.method !== "GET") {
      res.writeHead(405, { ...PRIVATE_HEADERS, allow: "GET, HEAD" });
      res.end();
      return;
    }
    res.writeHead(200, { ...PRIVATE_HEADERS, "content-type": "text/html; charset=utf-8" });
    res.end(req.method === "HEAD" ? undefined : "<!doctype html><html lang=zh-CN><meta charset=utf-8><title>Kiwi 支付宝收款</title><p>如已确认交接，请回到 Kiwi 买家端查看收款指引。本页不收款，也不确认到账。</p></html>");
  };
  const privateDetails: CloudRequestListener = (req, res) => {
    void (async () => {
      if (req.method !== "POST" || req.url !== ALIPAY_PRIVATE_PATH) {
        json(res, 404, { error: "collection_unavailable" });
        return;
      }
      const raw = await readBinding(req);
      const binding = raw === undefined ? undefined : bindingFrom(raw);
      if (raw === undefined || binding === undefined) {
        json(res, 400, { error: "invalid_collection_request" });
        return;
      }
      const buyer = await options.verifyBuyer(req, raw);
      if (buyer === "temporarily_unavailable") {
        res.setHeader("Retry-After", NONCE_RETRY_AFTER_SECONDS);
        json(res, 503, { error: buyer, retry_after: NONCE_RETRY_AFTER_SECONDS });
        return;
      }
      const quote = buyer?.merchantId === options.merchantId
        ? options.lookup({ ...binding, buyerPrincipalId: buyer.buyerPrincipalId }) : undefined;
      const config = quote === undefined ? undefined : options.current();
      if (quote === undefined || config?.enabled !== true || config.version !== binding.version || quote.version !== config.version ||
          !(Date.parse(quote.expiresAt) > (options.now ?? Date.now)())) {
        json(res, 404, { error: "collection_unavailable" });
        return;
      }
      json(res, 200, { ...quote, recipient: config.recipient,
        ...(config.account === undefined ? {} : { account: config.account }),
        ...(config.qrPngBase64 === undefined ? {} : { qrPngBase64: config.qrPngBase64 }),
      });
    })().catch(() => {
      if (!res.headersSent) json(res, 404, { error: "collection_unavailable" });
      else res.destroy();
    });
  };
  return { landing, privateDetails };
}

const QR_LINK_TTL_MS = 15 * 60 * 1000;
// WorkBuddy can cold-start the public origin. Both GET and POST share this
// deadline, which remains shorter than Catalog's upstream deadline.
const QR_PAGE_PROBE_TIMEOUT_MS = 10_000;
const QR_TOKEN = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const QR_VIEW_HEADER = "kiwi-collection-qr-view";
const QR_VIEW_VERSION = "1";

/** The A2A relay can have gateway access that the buyer's browser does not. */
async function canOpenWorkbuddyQrPage(url: string, fetchPage: typeof fetch): Promise<boolean> {
  const budget = createRequestBudget(QR_PAGE_PROBE_TIMEOUT_MS);
  try {
    const init = { redirect: "error" as const, credentials: "omit" as const, signal: budget.controller.signal };
    const landing = await fetchPage(url, { ...init, method: "GET" });
    if (landing.status !== 200 || landing.headers.get(QR_VIEW_HEADER) !== QR_VIEW_VERSION) return false;
    // Exercise the form route too. An empty token is refused by Kiwi and carries
    // no agreement, share code, or QR data. A gateway-generated 404 is not proof.
    const submit = await fetchPage(url, { ...init, method: "POST", body: "token=",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin } });
    return submit.status === 404 && submit.headers.get(QR_VIEW_HEADER) === QR_VIEW_VERSION;
  } catch {
    return false;
  } finally {
    budget.dispose();
  }
}

// A fragment keeps the token out of HTTP URLs and ordinary access logs.
const QR_OPEN_SCRIPT = `const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
if (/^[A-Za-z0-9_.-]{1,512}$/.test(token)) {
  const form = document.getElementById("qr-form");
  form.elements.namedItem("token").value = token;
  form.submit();
}`;
const QR_OPEN_HASH = createHash("sha256").update(QR_OPEN_SCRIPT).digest("base64");

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function createAlipayQrView(options: {
  origin: string;
  key: Buffer;
  current: Options["current"];
  now?: () => number;
  probeFetch?: typeof fetch;
}): { issue: (agreementId: string) => Promise<AlipayQrView>; page: CloudRequestListener } | undefined {
  let origin: URL;
  try { origin = assertSafeTargetUrl(options.origin, { allowLoopback: false }); }
  catch { return undefined; }
  if (origin.protocol !== "https:" || origin.href !== `${origin.origin}/`) return undefined;
  const viewUrl = `${origin.origin}${ALIPAY_QR_VIEW_PATH}`;
  const probe = isWorkbuddyAppOrigin(origin)
    ? options.probeFetch ?? createPinnedFetch({ maxResponseBytes: 8 * 1024 })
    : undefined;
  const now = options.now ?? Date.now;
  const sign = (payload: string) => createHmac("sha256", options.key)
    .update(`kiwi-alipay-qr-v1\0${origin.origin}\0${payload}`).digest("base64url");
  const issue = async (agreementId: string): Promise<AlipayQrView> => {
    const config = options.current();
    if (config?.enabled !== true || config.qrPngBase64 === undefined) return { status: "not_configured" };
    if (probe !== undefined) {
      if (!(await canOpenWorkbuddyQrPage(viewUrl, probe))) return { status: "page_unreachable" };
      const latest = options.current();
      if (latest?.enabled !== true || latest.qrPngBase64 === undefined) return { status: "not_configured" };
      if (latest.version !== config.version) return { status: "unavailable" };
    }
    const expiry = now() + QR_LINK_TTL_MS;
    const payload = Buffer.from(JSON.stringify([agreementId, config.version, expiry])).toString("base64url");
    return { status: "available", url: `${viewUrl}#${payload}.${sign(payload)}`,
      expires_at: new Date(expiry).toISOString() };
  };

  const page: CloudRequestListener = (req, res) => {
    const html = (status: number, content: string, policy: string) => {
      res.writeHead(status, { ...PRIVATE_HEADERS, "content-type": "text/html; charset=utf-8",
        [QR_VIEW_HEADER]: QR_VIEW_VERSION,
        "content-security-policy": `${PRIVATE_HEADERS["content-security-policy"]}; ${policy}` });
      res.end(req.method === "HEAD" ? undefined :
        `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>支付宝收款码</title><main>${content}</main></html>`);
    };
    if (req.method === "GET" || req.method === "HEAD") {
      html(200, '<p>请使用买家收到的完整链接查看收款码。</p>' +
        '<form id="qr-form" method="post"><input type="hidden" name="token"></form>' +
        `<script>${QR_OPEN_SCRIPT}</script>`, `script-src 'sha256-${QR_OPEN_HASH}'; form-action 'self'`);
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { ...PRIVATE_HEADERS, allow: "GET, HEAD, POST" }).end();
      return;
    }
    const unavailable = () => html(404, "<p>收款码链接不可用，请在原协议重新索取。</p>", "form-action 'none'");
    void (async () => {
      const raw = await readBinding(req);
      const token = raw === undefined ? null : new URLSearchParams(raw.toString("utf8")).get("token");
      const match = token !== null && token.length <= 512 ? QR_TOKEN.exec(token) : null;
      if (match === null || !timingSafeEqual(Buffer.from(match[2]!), Buffer.from(sign(match[1]!)))) {
        return unavailable();
      }
      const [agreementId, version, expiry] = JSON.parse(Buffer.from(match[1]!, "base64url").toString("utf8")) as [string, string, number];
      const config = options.current();
      if (!(expiry > now()) || config?.enabled !== true || config.version !== version || config.qrPngBase64 === undefined) {
        return unavailable();
      }
      html(200, `<h1>商家提供的支付宝收款码</h1><p>收款方：${escapeHtml(config.recipient)}</p><p>协议号：${escapeHtml(agreementId)}</p>` +
        `<img width="280" alt="支付宝收款码" src="data:image/png;base64,${escapeHtml(config.qrPngBase64)}">` +
        "<p>付款前请与商家核对收款方和应付金额，随后在支付宝自行付款。</p>", "img-src data:; form-action 'none'");
    })().catch(() => { if (!res.headersSent) unavailable(); else res.destroy(); });
  };
  return { issue, page };
}
