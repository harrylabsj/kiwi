import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { expect, test, vi } from "vitest";
import { createAlipayCollectionHttp, createAlipayQrView, hasAlipayReadSignature } from "../src/cloud/alipay-collection-http.js";
import { generateA2aSigningIdentity, resolveA2aSignatureResolver } from "../src/a2a/signing-key.js";
import { HttpMessageSigner, HttpMessageSignatureVerifier, InMemoryNonceStore } from "../src/trust/identity/index.js";
import { createNativeAlipayReader, openPrivateAlipayView } from "../src/agent/alipay-native-view.js";
import * as pinnedTransport from "../src/merchant-gateway/pinned-fetch.js";

const version = "29cb1970-8520-402a-bde0-ea46cc6a666d";
const fields = { negotiationId: "neg-1", offerId: "offer-1", version, agreementId: "agreement-1", termsDigest: `sha256:${"a".repeat(64)}` };
const collection = { enabled: true, version, recipient: "测试商户", account: "demo@example.invalid" };

test("公开落地页不泄露资料，只有匹配协议的验签买家能查看，换绑后旧入口关闭", async () => {
  let active = collection;
  const merchant = generateA2aSigningIdentity("merchant.example");
  const firstBuyer = generateA2aSigningIdentity("buyer-1");
  const secondBuyer = generateA2aSigningIdentity("buyer-2");
  const advertisedOrigin = "https://merchant.example";
  const privatePath = "/buyer/v1/collection/alipay";
  const memory = new InMemoryNonceStore();
  const verifier = new HttpMessageSignatureVerifier({
    resolver: resolveA2aSignatureResolver(merchant, [firstBuyer, secondBuyer]),
    scheme: "https", expectedAuthority: "merchant.example", authoritySource: "declared", nonceStore: {
      checkAndSet: (key) => memory.checkAndSet(key),
      record: (key) => storageAvailable ? (memory.checkAndSet(key) ? "fresh" : "duplicate") : "unavailable",
    },
  });
  let storageAvailable = true;
  const handlers = createAlipayCollectionHttp({
    merchantId: "merchant-1",
    verifyBuyer: async (req, body) => {
      if (!hasAlipayReadSignature(req.headers["signature-input"])) return undefined;
      const result = await verifier.verify({ method: req.method ?? "", url: req.url ?? "", headers: req.headers,
        body, scheme: "http", remoteAddress: req.socket.remoteAddress, authorizationHeader: req.headers.authorization });
      if (result.protocolCode === "temporarily_unavailable") return result.protocolCode;
      return result.authenticated && result.identityVerified === true && result.identity !== undefined
        ? { merchantId: "merchant-1", buyerPrincipalId: result.identity } : undefined;
    },
    lookup: (input) => input.buyerPrincipalId === "buyer-1" && input.agreementId === fields.agreementId
      ? { version, totalMinor: 12345, currency: "CNY", expiresAt: "2099-01-01T00:00:00Z" } : undefined,
    current: () => active,
  });
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/collect/")) handlers.landing(req, res);
    else handlers.privateDetails(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing test address");
    const origin = `http://127.0.0.1:${address.port}`;
    const landing = `${origin}/collect/alipay/neg-1/offer-1/${version}`;
    const get = await fetch(landing);
    expect(get.status).toBe(200);
    expect(await get.text()).not.toContain(collection.account);
    expect((await fetch(`${landing}-unknown`, { method: "HEAD" })).status).toBe(200);
    const payload = JSON.stringify(fields);
    const sign = (buyer: typeof firstBuyer, body = payload, nonce: string | null = randomBytes(16).toString("hex")) => {
      return new HttpMessageSigner({ keyid: buyer.keyid, algorithm: buyer.algorithm, privateKey: buyer.privateKeyPem,
        ...(nonce === null ? {} : { nonce }) }).sign({
        method: "POST", url: `${advertisedOrigin}${privatePath}`, body: Buffer.from(body), headers: { "content-type": "application/json" },
      });
    };
    const request = (signed?: Record<string, string>, body = payload) => fetch(`${origin}${privatePath}`, {
      method: "POST", body,
      headers: { "content-type": "application/json", ...signed },
    });
    expect((await request()).status).toBe(404);
    expect((await request(sign(firstBuyer, payload, null))).status).toBe(404);
    expect((await request(sign(secondBuyer))).status).toBe(404);
    const wrong = JSON.stringify({ ...fields, agreementId: "wrong" });
    expect((await request(sign(firstBuyer), wrong)).status).toBe(404);
    expect((await request(sign(firstBuyer, wrong), wrong)).status).toBe(404);
    storageAvailable = false;
    for (const binding of [payload, wrong]) {
      const unavailable = await request(sign(firstBuyer, binding), binding);
      expect(unavailable.status).toBe(503);
      expect(unavailable.headers.get("retry-after")).toBe("60");
      expect(unavailable.headers.get("cache-control")).toBe("no-store");
      expect(await unavailable.json()).toEqual({ error: "temporarily_unavailable", retry_after: 60 });
    }
    expect((await request()).status).toBe(404);
    storageAvailable = true;
    const signed = sign(firstBuyer);
    const res = await request(signed);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ recipient: collection.recipient, account: collection.account, totalMinor: 12345 });
    expect((await request(signed)).status).toBe(404);
    active = { ...collection, version: "replacement", account: "replacement@example.invalid" };
    expect((await request(sign(firstBuyer))).status).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("原生读取器经钉住的连接签名读取，仅展示与报价绑定的 JSON 响应", async () => {
  const identity = generateA2aSigningIdentity("buyer-native-test");
  const origin = "https://merchant.example";
  const expiresAt = "2099-01-01T00:00:00Z";
  const verifier = new HttpMessageSignatureVerifier({
    resolver: resolveA2aSignatureResolver(identity), scheme: "https", expectedAuthority: "merchant.example",
    nonceStore: new InMemoryNonceStore(),
  });
  const input = { origin, binding: fields, totalMinor: 12345, expiresAt };
  let details = { version, recipient: collection.recipient, account: collection.account, totalMinor: 12345, currency: "CNY", expiresAt };
  const fetchPinned = vi.fn<typeof fetch>(async (url, init) => {
    expect(String(url)).toBe(`${origin}/buyer/v1/collection/alipay`);
    expect(init).toMatchObject({ method: "POST", body: JSON.stringify(fields), redirect: "error" });
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    expect(hasAlipayReadSignature(headers["signature-input"])).toBe(true);
    expect(await verifier.verify({ method: "POST", url: "/buyer/v1/collection/alipay",
      scheme: "https", body: Buffer.from(String(init?.body)), headers: { ...headers, host: "merchant.example" },
      remoteAddress: undefined, authorizationHeader: undefined,
    })).toMatchObject({ authenticated: true, identityVerified: true });
    return Response.json(details);
  });
  const factory = vi.spyOn(pinnedTransport, "createPinnedFetch").mockReturnValue(fetchPinned);
  const launch = vi.fn(async (url: string) => {
    const page = await fetch(url);
    expect(await page.text()).toContain("¥123.45");
  });
  try {
    const reader = createNativeAlipayReader(identity, launch);
    expect(factory).toHaveBeenCalledWith({ timeoutMs: 5000, maxResponseBytes: 768 * 1024 });
    await expect(reader(input)).resolves.toBeUndefined();
    details = { ...details, totalMinor: 12346 };
    await expect(reader(input)).rejects.toThrow("collection_unavailable");
    await expect(reader({ ...input, origin: "http://merchant.example" })).rejects.toThrow();
    fetchPinned.mockResolvedValueOnce(Response.json({ error: "temporarily_unavailable" }, {
      status: 503, headers: { "Retry-After": "60" },
    }));
    await expect(reader(input)).rejects.toMatchObject({ message: "temporarily_unavailable", retryAfterSeconds: 60 });
    expect(fetchPinned).toHaveBeenCalledTimes(3);
    expect(launch).toHaveBeenCalledTimes(1);
  } finally {
    factory.mockRestore();
  }
});

test("私有浏览器页不会被 HEAD 探测消费，仅显示一次，不缓存且转义商家资料", async () => {
  await openPrivateAlipayView({ ...collection, recipient: "<测试商户>", totalMinor: 12345, expiresAt: "2099-01-01T00:00:00Z", currency: "CNY" }, async (url) => {
    expect((await fetch(url, { method: "HEAD" })).status).toBe(404);
    const resp = await fetch(url);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("cache-control")).toBe("no-store");
    const page = await resp.text();
    expect(page).toContain("&lt;测试商户&gt;");
    expect(page).toContain("¥123.45");
    expect(page).toContain(collection.account);
    await expect(fetch(url)).rejects.toThrow();
  });
});

test("协议收款码查看页需要有效的链接，换码、停用和过期即时生效", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/bj0AAAAASUVORK5CYII=";
  let time = Date.parse("2026-12-04T09:00:00Z");
  const active: typeof collection & { qrPngBase64?: string } = { ...collection, recipient: "<测试商户>" };
  const qr = createAlipayQrView({ origin: "https://merchant.example", key: Buffer.alloc(32, 42),
    current: () => active, now: () => time })!;
  expect(await qr.issue("agr-qr")).toEqual({ status: "not_configured" });
  active.qrPngBase64 = png;
  const issued = await qr.issue("agr-qr");
  if (issued.status !== "available") throw new Error("QR fixture not enabled");
  const link = new URL(issued.url);
  const server = createServer(qr.page).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing test address");
    const url = `http://127.0.0.1:${address.port}${link.pathname}`;
    const landing = await fetch(url);
    expect(landing.headers.get("kiwi-collection-qr-view")).toBe("1");
    expect(landing.headers.get("content-security-policy")).toContain("script-src 'sha256-");
    expect(await landing.text()).not.toContain(png);
    const readQr = (token: string) => fetch(url, { method: "POST", body: new URLSearchParams({ token }) });
    const token = link.hash.slice(1);
    const empty = await readQr("");
    expect(empty.status).toBe(404);
    expect(empty.headers.get("kiwi-collection-qr-view")).toBe("1");
    expect((await readQr(`${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`)).status).toBe(404);
    const view = await readQr(token);
    expect(view.status).toBe(200);
    expect(view.headers.get("cache-control")).toBe("no-store");
    const page = await view.text();
    expect(page).toContain(`src="data:image/png;base64,${png}"`);
    expect(page).toContain("&lt;测试商户&gt;");
    expect(page).toContain("agr-qr");
    expect(page).not.toContain(collection.account);
    active.version = "replacement";
    expect((await readQr(token)).status).toBe(404);
    active.version = version;
    active.enabled = false;
    expect((await readQr(token)).status).toBe(404);
    active.enabled = true;
    time = Date.parse(issued.expires_at);
    expect((await readQr(token)).status).toBe(404);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("WorkBuddy only advertises a QR link when the anonymous landing and form reach Kiwi", async () => {
  const origin = "https://shop-fixture.app.workbuddy.host";
  const active = { ...collection, qrPngBase64: "png-fixture" };
  const kiwiHeaders = { "kiwi-collection-qr-view": "1" };
  const probeFetch = vi.fn<typeof fetch>();
  const qr = createAlipayQrView({ origin, key: Buffer.alloc(32, 42), current: () => active, probeFetch })!;
  const denied = { status: "page_unreachable" };
  probeFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  expect(await qr.issue("agr-qr")).toEqual(denied);
  expect(probeFetch).toHaveBeenCalledTimes(1);

  for (const response of [new Response(null, { status: 403 }), new Response(null, { status: 404 })]) {
    probeFetch.mockResolvedValueOnce(new Response(null, { status: 200, headers: kiwiHeaders }))
      .mockResolvedValueOnce(response);
    expect(await qr.issue("agr-qr")).toEqual(denied);
  }
  probeFetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/login" } }));
  expect(await qr.issue("agr-qr")).toEqual(denied);
  probeFetch.mockResolvedValueOnce(new Response(null, { status: 200, headers: kiwiHeaders }))
    .mockResolvedValueOnce(new Response(null, { status: 404, headers: kiwiHeaders }));
  expect(await qr.issue("agr-qr")).toMatchObject({ status: "available", url: expect.stringContaining(`${origin}/collect/alipay/qr#`) });
  expect(probeFetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual(
    ["GET", "GET", "POST", "GET", "POST", "GET", "GET", "POST"].map((method) => [`${origin}/collect/alipay/qr`, method]),
  );
  for (const [, init] of probeFetch.mock.calls) {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    const headers = new Headers(init?.headers);
    expect(headers.has("cookie") || headers.has("authorization")).toBe(false);
    expect(init?.body).toBe(init?.method === "POST" ? "token=" : undefined);
  }
});

test("WorkBuddy QR probe allows a cold start and shares one bounded deadline between GET and POST", async () => {
  vi.useFakeTimers();
  try {
    const origin = "https://shop-fixture.app.workbuddy.host";
    const active = { ...collection, qrPngBase64: "png-fixture" };
    let delay = 3_000;
    const probeFetch = vi.fn<typeof fetch>((_input, init) => new Promise((resolve, reject) => {
      const signal = init?.signal;
      const finish = () => {
        signal?.removeEventListener("abort", abort);
        resolve(new Response(null, {
          status: init?.method === "GET" ? 200 : 404, headers: { "kiwi-collection-qr-view": "1" },
        }));
      };
      const timer = setTimeout(finish, delay);
      const abort = () => { clearTimeout(timer); reject(signal?.reason); };
      signal?.addEventListener("abort", abort, { once: true });
    }));
    const qr = createAlipayQrView({ origin, key: Buffer.alloc(32, 42), current: () => active, probeFetch })!;

    const allowed = qr.issue("agr-qr");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await allowed).toMatchObject({ status: "available" });

    delay = 6_000;
    const late = qr.issue("agr-qr");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await late).toEqual({ status: "page_unreachable" });
    expect(probeFetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "POST", "GET", "POST"]);
  } finally { vi.useRealTimers(); }
});
