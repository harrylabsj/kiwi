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

/**
 * A2 连接服务内核（connect-service）独立测试。
 *
 * 全部走本地 stub（loopback 真实 socket）：
 *   - Runtime stub：只提供 /.well-known/agent-card.json（冻结预览来源）；
 *   - Catalog stub：device enrollment / token 轮询 / issuer-keys / 绑定 / 发布 /
 *     激活 / 公开绑定读，逐请求记账，行为可编程（第 N 次 poll 才 authorized、
 *     撤回开关等）。
 *
 * 覆盖任务书要求：begin 幂等、pending 短轮询与节流、绑定验真后才调
 * beforePublish、钩子失败不发布、重启续办、错 origin/key/catalog 拒绝、
 * 过期显式重开、撤销不自动恢复、summary 不含凭据、authorized 轮询结果
 * 不足以盖戳商品（merchant_id 只能来自验真 claim）、CLI 行为兼容。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { canonicalize } from "../src/negotiation/jcs.js";
import { validateAgentCard } from "../src/discovery/agent-card/validate.js";
import { buildBindingClaims } from "../src/trust/binding/claims.js";
import { signCompactJws, type JwsSigningIdentity } from "../src/trust/identity/jws.js";
import { readEnrollmentStore } from "../src/cloud/binding/enrollment-challenge.js";
import { createStoreOpening, parseNewStoreRequest } from "../src/cloud/store-opening.js";
import { createMerchantConnectionService, isAwaitingActivationCode, type VerifiedBinding } from "../src/cloud/connect-service.js";
import { accessModePath } from "../src/cloud/access/access-mode.js";
import { OpenInquiryLocalPolicy } from "../src/cloud/access/open-inquiry-policy.js";
import { connectMerchant } from "../src/cloud/merchant-connect.js";
import type { AgentProfile } from "../src/config/profile.js";

const RUNTIME_ORIGIN = "https://runtime.test";
const CATALOG_ORIGIN = "https://catalog.test";
const A2A_ENDPOINT = `${RUNTIME_ORIGIN}/a2a`;
const AGENT_ID = "cagt_server_assigned";
const BINDING_ID = "bnd_stub";
const MERCHANT_CLAIM = "merchant-claim-1";

/**
 * 唯一的 TLS shim：只把 https://runtime.test / https://catalog.test 降成各自的
 * loopback http 端口（测试进程内；声明里的 URL 保持 https，契约/schema 全走原样）。
 */
function tlsShim(realFetch: typeof fetch, ports: { runtime: number; catalog: number }): typeof fetch {
  return ((input: string | URL | Request, init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const rewritten = url
      .replace(/^https:\/\/runtime\.test/, `http://127.0.0.1:${ports.runtime}`)
      .replace(/^https:\/\/catalog\.test/, `http://127.0.0.1:${ports.catalog}`);
    return realFetch(rewritten, init);
  }) as unknown as typeof fetch;
}

/** 冻结预览卡（Runtime stub 的 well-known 与 Catalog 批准的 digest 都用它）。 */
const CARD = {
  name: "Stub Merchant",
  description: "Merchant commerce negotiation agent",
  provider: { organization: "Stub Merchant" },
  version: "1.0.0",
  url: RUNTIME_ORIGIN,
  supportedInterfaces: [
    { url: A2A_ENDPOINT, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
  ],
};

function approvedDigest(origin: string): string {
  const card = validateAgentCard({ ...CARD, url: origin,
    supportedInterfaces: [{ ...CARD.supportedInterfaces[0], url: origin + "/a2a" }] });
  return `sha256:${createHash("sha256").update(canonicalize(card as unknown as Record<string, unknown>), "utf8").digest("hex")}`;
}

const issuer = generateKeyPairSync("ed25519");
const ISSUER_KID = "catalog-issuer-stub";
const issuerIdentity: JwsSigningIdentity = {
  keyid: ISSUER_KID,
  algorithm: "ed25519",
  privateKey: issuer.privateKey,
};
const issuerJwk = issuer.publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string };
const issuerThumbprint = `sha256:${createHash("sha256")
  .update(JSON.stringify({ crv: issuerJwk.crv, kty: issuerJwk.kty, x: issuerJwk.x }), "utf8")
  .digest("hex")}`;

function futureIso(msFromNow: number): string {
  return new Date(Date.now() + msFromNow).toISOString();
}

function jwsPayload(jws: string): Record<string, unknown> {
  const segment = jws.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8")) as Record<string, unknown>;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk as Buffer));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) });
  response.end(payload);
}

interface CatalogStubOptions {
  failConsentReadOnce?: boolean;
  failAfterChatConsent?:boolean;
  runtimeOrigin?: string;
  inMemory?: boolean;
  /** 第几次 poll 起返回 authorized（默认 0 = 第一次就 authorized）。 */
  pollsBeforeAuthorized?: number;
  /** 非空时：对 bind 签发声明做篡改（模拟 card_url/merchant 等验真失配）。 */
  tamperBindClaims?: (claims: Record<string, unknown>) => Record<string, unknown>;
  /** 非空时：bind 端点固定返回该 403 错误码（模拟 grant 过期等确定性拒绝）。 */
  failBindWith?: { status: 403; code: string };
  /** 非空时：publish 端点固定返回该 HTTP 状态（模拟发布阶段拒绝）。 */
  failPublishWith?: { status: 403 | 409 | 503; code: string; once?: boolean };
  /** publish 返回缺 revision 的回执（模拟回执不完整）。 */
  publishReceiptInvalid?: boolean;
  /** 重签声明用的时钟（缺省真实时钟）；与注入服务的 now 共享即可模拟时间推进。 */
  claimsNow?: () => Date;
  /** bind 回执附带的随绑访问配置处置结果（目录按版本冲突跳过凭据等）。 */
  bindAccessOutcome?: unknown;
  /** runtime-access PUT 固定 403（模拟目录拒绝，验摘要保持 invalid）。 */
  failRuntimeAccessPut?: boolean;
  /** 目录侧 runtime-access 权威版本（stub GET/PUT 语义；0 = 目录无配置）。 */
  accessHeadVersion?: number;
  /** 目录侧 buyer-access 初始模式（null = 旧目录/未设置）。 */
  buyerAccessMode?: "auto" | "share_code" | "no_share_code" | null;
  /** 目录侧 buyer-access 初始 revision。 */
  buyerAccessRevision?: number;
  /** 非空时 buyer-access PUT 固定失败（模拟目录拒绝/不可用）。 */
  failBuyerAccessPutWith?: { status: number; code: string } | null;
}

interface CatalogStub {
  /** 对外 https origin（契约面）。 */
  origin: string;
  /** loopback 实际端口（TLS shim 目标）。 */
  port: number;
  fetch: typeof fetch;
  close: () => Promise<void>;
  counts: { deviceCreates: number; polls: number; binds: number; publications: number; activations: number };
  /** token 端点实际收到的全部 device_code（用于断言外码不外泄）。 */
  seenDeviceCodes: string[];
  /** 打开后：公开绑定读 404（模拟 Catalog 侧撤回/暂停）。 */
  withdrawn: boolean;
  /** 非空时：每次公开读对**重签后**的声明做篡改（模拟 Catalog 侧被换绑/错签）。 */
  corruptClaims: ((claims: Record<string, unknown>) => Record<string, unknown>) | null;
  lastBindingClaims: Record<string, unknown> | null;
  /** buyer-access PUT 的实际请求体（按顺序）。 */
  buyerAccessPuts: Array<{ mode: string; expected_revision: number }>;
  /** 可变：打开后 buyer-access PUT 固定失败。 */
  failBuyerAccessPut: { status: number; code: string } | null;
  /** 当前目录侧 buyer-access 模式/revision（测试可直接改）。 */
  buyerAccessMode: "auto" | "share_code" | "no_share_code" | null;
  buyerAccessRevision: number;
}

async function startRuntimeStub(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    sendJson(res, 200, CARD);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function startCatalogStub(options: CatalogStubOptions = {}): Promise<CatalogStub> {
  const counts = { deviceCreates: 0, polls: 0, binds: 0, publications: 0, activations: 0 };
  const seenDeviceCodes: string[] = [];
  const runtimeOrigin = options.runtimeOrigin ?? RUNTIME_ORIGIN;
  const a2aEndpoint = runtimeOrigin + "/a2a";
  let enrollmentId = "enr_none";
  let withdrawn = false;
  let openInquiryGranted = false;
  let failConsentRead = options.failConsentReadOnce === true;
  let lastBindingClaims: Record<string, unknown> | null = null;
  const pollsBeforeAuthorized = options.pollsBeforeAuthorized ?? 0;
  const failBindWith = options.failBindWith ?? null;
  const failPublishWith = options.failPublishWith ?? null;
  const publishReceiptInvalid = options.publishReceiptInvalid ?? false;
  const tamperBindClaims = options.tamperBindClaims ?? null;
  const claimsNow = options.claimsNow ?? (() => new Date());
  const bindAccessOutcome = options.bindAccessOutcome ?? null;
  const accessHeadVersion = options.accessHeadVersion ?? 0;
  const failRuntimeAccessPut = options.failRuntimeAccessPut === true;
  let buyerAccessMode = options.buyerAccessMode ?? null;
  let buyerAccessRevision = options.buyerAccessRevision ?? 0;
  let failBuyerAccessPut = options.failBuyerAccessPutWith ?? null;
  const buyerAccessPuts: Array<{ mode: string; expected_revision: number }> = [];
  /** 首签声明的基线（bind 时生成）；每次公开读在此基础上重签 expires_at。 */
  let boundClaims: Record<string, unknown> | null = null;
  let corruptClaims: ((claims: Record<string, unknown>) => Record<string, unknown>) | null = null;
  // 对外 origin 是 https 面（由 TLS shim 落到本 socket）；契约里的
  // verification_uri / card_url 都必须能过 https 校验。
  const publicOrigin = CATALOG_ORIGIN;

  const server: Server = createServer((request, response) => {
    void (async () => {
      // 消费请求体，避免连接挂起；内容只解析 device_code 用于防串用断言。
      const rawBody = await readBody(request);
      const url = request.url ?? "";
      const jwsHeader = String(request.headers["x-kiwi-binding-jws"] ?? "");
      if (url === `/v1/agents/${AGENT_ID}/public-inquiry-consent`) {
        if (request.method === "PUT") {
          const body = JSON.parse(rawBody) as { consent: { granted: boolean } };
          openInquiryGranted = body.consent.granted;
          if(options.failAfterChatConsent)failConsentRead=true;
          sendJson(response, 200, { granted: openInquiryGranted, terms_version: "open-inquiry-v1" });
          return;
        }
        if (request.method === "GET") {
          if (failConsentRead) { failConsentRead = false; sendJson(response, 503, { error: "unavailable" }); return; }
          sendJson(response, 200, { granted: openInquiryGranted, policy_active: openInquiryGranted,
            terms_version: "open-inquiry-v1" });
          return;
        }
      }
      if (request.method === "POST" && url === "/v1/enrollments/device") {
        counts.deviceCreates += 1;
        enrollmentId = `enr_${counts.deviceCreates}`;
        sendJson(response, 200, {
          enrollment_id: enrollmentId,
          device_code: `device-code-${counts.deviceCreates}-${"x".repeat(40)}`,
          user_code: `WDJB-00${counts.deviceCreates}`,
          verification_uri: `${publicOrigin}/activate`,
          expires_at: futureIso(600_000),
          interval: 5,
        });
        return;
      }
      if (request.method === "POST" && url === "/v1/enrollments/device/token") {
        counts.polls += 1;
        const tokenBody = JSON.parse(rawBody) as { device_code?: string };
        if (typeof tokenBody.device_code === "string") seenDeviceCodes.push(tokenBody.device_code);
        if (counts.polls <= pollsBeforeAuthorized) {
          sendJson(response, 200, { status: "authorization_pending", interval: 5 });
          return;
        }
        sendJson(response, 200, {
          status: "authorized",
          enrollment_id: enrollmentId,
          grant: "grant-stub",
          catalog_agent_id: AGENT_ID,
          merchant_id: MERCHANT_CLAIM,
          runtime_origin: runtimeOrigin,
          a2a_endpoint: a2aEndpoint,
          expires_at: futureIso(600_000),
          authorization_epoch: 1,
          approved_card_digest: approvedDigest(runtimeOrigin),
          scopes: ["runtime:bind", "card:publish", "heartbeat"],
        });
        return;
      }
      if (request.method === "GET" && url === "/v1/issuer-keys") {
        sendJson(response, 200, {
          issuer: "catalog.stub",
          keys: [{ kid: ISSUER_KID, state: "ACTIVE", jwk: issuerJwk, thumbprint: issuerThumbprint }],
        });
        return;
      }
      if (request.method === "POST" && url === `/v1/agents/${AGENT_ID}/runtime-bindings`) {
        counts.binds += 1;
        if (failBindWith !== null) {
          sendJson(response, failBindWith.status, { error: failBindWith.code });
          return;
        }
        const payload = jwsPayload(jwsHeader);
        let claims = buildBindingClaims({
          bindingId: BINDING_ID,
          bindingVersion: 1,
          merchantId: MERCHANT_CLAIM,
          agentId: AGENT_ID,
          workloadRef: "wbapp_stub",
          runtimeOrigin,
          a2aEndpoint,
          cardUrl: `${publicOrigin}/v1/agents/${AGENT_ID}/agent-card.json`,
          keyId: String(payload["key_id"]),
          keyThumbprint: String(payload["key_thumbprint"]),
          serviceEpoch: 1,
          issuedAt: new Date().toISOString(),
          ttlSeconds: 900, // BINDING_CLAIMS_MAX_TTL_SECONDS 上限
          issuer: "catalog.stub",
        });
        if (tamperBindClaims !== null) {
          claims = tamperBindClaims(claims as unknown as Record<string, unknown>) as unknown as typeof claims;
        }
        boundClaims = claims as unknown as Record<string, unknown>;
        lastBindingClaims = boundClaims;
        sendJson(response, 200, {
          binding_id: BINDING_ID,
          binding_version: 1,
          key_thumbprint: String(payload["key_thumbprint"]),
          binding_claim: {
            // 线格式：信封里既有验签用的 claims_jws，也有明文 claims 摘要
            // （Runtime 据此取 merchant_id/expires_at；二者已由客户端验签把关）。
            claims: { merchant_id: claims.merchant_id, expires_at: claims.expires_at },
            claims_jws: signCompactJws(claims as unknown as Record<string, unknown>, issuerIdentity, {
              extraHeader: { typ: "kiwi-runtime-binding-claims" },
            }),
            issuer_kid: ISSUER_KID,
            issuer_thumbprint: issuerThumbprint,
            card_revision: null,
          },
          ...(bindAccessOutcome !== null ? { access_config_outcome: bindAccessOutcome } : {}),
        });
        return;
      }
      if (request.method === "POST" && url === `/v1/agents/${AGENT_ID}/card-publications`) {
        counts.publications += 1;
        sendJson(response, 200, { revision: 1 });
        return;
      }
      if (request.method === "POST" && url === `/v1/agents/${AGENT_ID}/publish`) {
        counts.activations += 1;
        if (failPublishWith !== null && (!failPublishWith.once || counts.activations === 1)) {
          sendJson(response, failPublishWith.status, { error: failPublishWith.code });
          return;
        }
        // 缺 revision 的回执 → 客户端 PUBLICATION_RECEIPT_INVALID（阶段码
        // CARD_PUBLISH_INVALID 归类路径）。
        sendJson(response, 200, publishReceiptInvalid ? { active_revision: 1 } : { revision: 1 });
        return;
      }
      if (url === `/v1/agents/${AGENT_ID}/buyer-access`) {
        const publicState = buyerAccessMode === "share_code"
          ? "relay"
          : buyerAccessMode === "no_share_code" || buyerAccessMode === "auto"
            ? "direct"
            : "unknown";
        const projection = {
          ok: true,
          mode: buyerAccessMode,
          revision: buyerAccessRevision,
          updated_at: buyerAccessRevision > 0 ? "2026-11-11T00:00:00+00:00" : null,
          public_state: publicState,
        };
        if (request.method === "GET") {
          sendJson(response, 200, projection);
          return;
        }
        if (request.method === "PUT") {
          if (failBuyerAccessPut !== null) {
            sendJson(response, failBuyerAccessPut.status, { ok: false, error: failBuyerAccessPut.code });
            return;
          }
          const body = JSON.parse(rawBody || "{}") as { mode?: unknown; expected_revision?: unknown };
          if (body.expected_revision !== buyerAccessRevision) {
            sendJson(response, 409, { ok: false, error: "buyer access revision conflict" });
            return;
          }
          if (body.mode !== "auto" && body.mode !== "share_code" && body.mode !== "no_share_code") {
            sendJson(response, 400, { ok: false, error: "invalid mode" });
            return;
          }
          buyerAccessPuts.push({ mode: body.mode, expected_revision: buyerAccessRevision });
          buyerAccessMode = body.mode;
          buyerAccessRevision += 1;
          const nextPublicState = buyerAccessMode === "share_code"
            ? "relay"
            : buyerAccessMode === "no_share_code" || buyerAccessMode === "auto"
              ? "direct"
              : "unknown";
          sendJson(response, 200, {
            ok: true,
            mode: buyerAccessMode,
            revision: buyerAccessRevision,
            updated_at: "2026-11-11T00:00:00+00:00",
            public_state: nextPublicState,
          });
          return;
        }
      }
      if (url === `/v1/agents/${AGENT_ID}/runtime-access` && accessHeadVersion > 0) {
        // 目录侧 runtime-access 语义：PUT 带 expected_version 严格 CAS（落后 → 409）；
        // GET 返回权威版本投影。projection 形状与 catalog-client 解析一致。
        const headProjection = {
          provider: "workbuddy", access_mode: "share_parameter", parameter_name: "sharecode",
          config_version: accessHeadVersion, adapter_version: "workbuddy-share-v1",
          auth_mode: "signature", status: "active",
          validated_at: "2026-11-01T00:00:00+00:00", updated_at: "2026-11-01T00:00:00+00:00",
        };
        if (request.method === "GET") {
          sendJson(response, 200, { ok: true, config_version: accessHeadVersion, runtime_access: headProjection });
          return;
        }
        if (failRuntimeAccessPut) {
          sendJson(response, 403, { ok: false, error: "runtime access rejected" });
          return;
        }
        const body = JSON.parse(rawBody || "{}") as { access_config?: { expected_version?: number } };
        if ((body.access_config?.expected_version ?? 0) < accessHeadVersion) {
          sendJson(response, 409, { ok: false, error: "runtime access version conflict" });
          return;
        }
        sendJson(response, 200, { ok: true, config_version: accessHeadVersion, runtime_access: headProjection });
        return;
      }
      if (request.method === "GET" && url === `/v1/agents/${AGENT_ID}/runtime-binding`) {
        if (withdrawn || boundClaims === null) {
          sendJson(response, 404, { ok: false, error: "not found" });
          return;
        }
        // 与真实 Catalog（kiwi_catalog/a2a/binding_claims.py::read_runtime_binding）
        // 一致：每次公开读都**重新签发** issued_at/expires_at（expires_at=时钟
        // +900s 的短期绑定声明）；本地首签 TTL 过期绝不意味着长期绑定终止。
        const stamp = claimsNow();
        const fresh: Record<string, unknown> = {
          ...boundClaims,
          issued_at: stamp.toISOString(),
          expires_at: new Date(stamp.getTime() + 900_000).toISOString(),
        };
        const issued = corruptClaims === null ? fresh : corruptClaims({ ...fresh });
        lastBindingClaims = issued;
        sendJson(response, 200, {
          claims: issued,
          claims_jws: signCompactJws(issued, issuerIdentity, {
            extraHeader: { typ: "kiwi-runtime-binding-claims" },
          }),
          issuer_kid: ISSUER_KID,
          issuer_thumbprint: issuerThumbprint,
          governance: { publication_state: "ACTIVE" },
          card_revision: 1,
          card_etag: '"stub"',
        });
        return;
      }
      sendJson(response, 404, { ok: false, error: "not found" });
    })().catch((err: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, { ok: false, error: `stub failure: ${err instanceof Error ? err.message : String(err)}` });
      }
    });
  });
  if (!options.inMemory) {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  }
  const port = (server.address() as AddressInfo | null)?.port ?? 0;
  const fetchInMemory: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    return await new Promise<Response>((resolve) => {
      const body = typeof init?.body === "string" ? init.body : "";
      const request = Object.assign(Readable.from([Buffer.from(body)]), {
        url: url.pathname + url.search,
        method: init?.method ?? "GET",
        headers: Object.fromEntries(new Headers(init?.headers)),
      });
      let responseInit = { status: 500, headers: {} };
      const response = {
        writeHead(status: number, headers: Record<string, string>) { responseInit = { status, headers }; },
        end(payload: string) { resolve(new Response(payload, responseInit)); },
      };
      server.emit("request", request, response);
    });
  };
  return {
    origin: publicOrigin,
    port,
    fetch: fetchInMemory,
    close: () => options.inMemory ? Promise.resolve() : new Promise<void>((resolve) => server.close(() => resolve())),
    counts,
    seenDeviceCodes,
    get withdrawn() {
      return withdrawn;
    },
    set withdrawn(value: boolean) {
      withdrawn = value;
    },
    get corruptClaims() {
      return corruptClaims;
    },
    set corruptClaims(value: ((claims: Record<string, unknown>) => Record<string, unknown>) | null) {
      corruptClaims = value;
    },
    get lastBindingClaims() {
      return lastBindingClaims;
    },
    buyerAccessPuts,
    get failBuyerAccessPut() {
      return failBuyerAccessPut;
    },
    set failBuyerAccessPut(value: { status: number; code: string } | null) {
      failBuyerAccessPut = value;
    },
    get buyerAccessMode() {
      return buyerAccessMode;
    },
    set buyerAccessMode(value: "auto" | "share_code" | "no_share_code" | null) {
      buyerAccessMode = value;
    },
    get buyerAccessRevision() {
      return buyerAccessRevision;
    },
    set buyerAccessRevision(value: number) {
      buyerAccessRevision = value;
    },
  };
}

// ── 测试夹具 ─────────────────────────────────────────────────────────

const tempDirs: string[] = [];
const servers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kiwi-connect-service-"));
  tempDirs.push(dir);
  return dir;
}

interface Harness {
  dataDir: string;
  catalog: CatalogStub;
  serviceOptions: {
    dataDir: string;
    catalogUrl: string;
    publicOrigin: string;
    generation: number;
    serviceEpoch: number;
    fetchImpl: typeof fetch;
  };
}

async function makeHarness(catalogOptions: CatalogStubOptions = {}): Promise<Harness> {
  const runtime = await startRuntimeStub();
  servers.push(runtime);
  const catalog = await startCatalogStub(catalogOptions);
  servers.push(catalog);
  const dataDir = makeDataDir();
  return {
    dataDir,
    catalog,
    serviceOptions: {
      dataDir,
      catalogUrl: CATALOG_ORIGIN,
      publicOrigin: RUNTIME_ORIGIN,
      generation: 1,
      serviceEpoch: 1,
      fetchImpl: tlsShim(globalThis.fetch, { runtime: runtime.port, catalog: catalog.port }),
    },
  };
}

function sessionRecord(dataDir: string): Record<string, unknown> {
  const sessions = readEnrollmentStore(dataDir).sessions as unknown as Array<Record<string, unknown>>;
  const selected = sessions.find((session) => session["runtime_origin"] === RUNTIME_ORIGIN);
  if (selected === undefined) throw new Error("测试夹具：找不到本会话");
  return selected;
}

function rewriteSessions(dataDir: string, mutate: (session: Record<string, unknown>) => Record<string, unknown>): void {
  const store = JSON.parse(readFileSync(path.join(dataDir, "merchant-enrollments.json"), "utf8")) as {
    sessions: Array<Record<string, unknown>>;
  };
  store.sessions = store.sessions.map((session) =>
    session["runtime_origin"] === RUNTIME_ORIGIN ? mutate(session) : session);
  writeFileSync(path.join(dataDir, "merchant-enrollments.json"), `${JSON.stringify(store)}\n`);
}

const PROFILE = {
  role: "merchant",
  agent_id: "agent_stub",
  owner_id: "owner_stub",
  name: "Stub 商家",
} as unknown as AgentProfile;

const CREDENTIAL_MARKERS = ["user_code", "device_code", "grant", "verification_uri", "device-code-", "WDJB-", "grant-stub"];

function expectNoCredentials(serialized: string): void {
  for (const marker of CREDENTIAL_MARKERS) {
    expect(serialized).not.toContain(marker);
  }
}

// ── 用例 ─────────────────────────────────────────────────────────────

describe("connect-service 内核", () => {
  it("一键开店首次启动自动接入，重启续办，撤回后不重新创建",async()=>{
    const origin = "https://runtime.app.workbuddy.host";
    const catalog = await startCatalogStub({runtimeOrigin:origin,inMemory:true});
    const dataDir = makeDataDir();
    const ownerId="merchant-"+"a".repeat(32);
    const request=parseNewStoreRequest({app_id:"app-original",runtime_owner:ownerId,
      origin,store_name:CARD.name,created_at:new Date().toISOString()});
    const run=()=>{
      const connection=createMerchantConnectionService({
        dataDir,catalogUrl:catalog.origin,publicOrigin:origin,fetchImpl:catalog.fetch,
        loadPublicCard:async()=>validateAgentCard({...CARD,url:origin,
          supportedInterfaces:[{...CARD.supportedInterfaces[0],url:origin+"/a2a"}]}),
      });
      return createStoreOpening({request,connection,dataDir,ownerId,origin,
        currentStoreName:()=>CARD.name,newTable:()=>true,operating:()=>true})();
    };
    expect(await run()).toMatchObject({published:false,status:"awaiting_confirmation"});
    const opened = await run();
    expect(opened.published).toBe(true);
    expectNoCredentials(JSON.stringify(opened));
    expect(catalog.counts.deviceCreates).toBe(1);
    catalog.withdrawn=true;
    expect((await run()).published).toBe(false);
    expect(catalog.counts.deviceCreates).toBe(1);
  });
  it("冷启动公开只读请求失败后续办，实际发起时重新核对原店，未知创建结果不重新发送",async()=>{
    const origin="https://runtime.app.workbuddy.host",ownerId="merchant-"+"a".repeat(32);
    const dataDir=makeDataDir(),catalog=await startCatalogStub({runtimeOrigin:origin,inMemory:true});
    const request=parseNewStoreRequest({app_id:"app-original",runtime_owner:ownerId,origin,
      store_name:CARD.name,created_at:new Date().toISOString()});
    let mode="unavailable",empty=true,probes=0;
    const make=()=>{
      const connection=createMerchantConnectionService({
        dataDir,catalogUrl:catalog.origin,publicOrigin:origin,
        fetchImpl:async(input,init)=>{
          const answer=await catalog.fetch(input,init);
          if(mode==="lost"&&String(input).endsWith("/v1/enrollments/device"))throw Error("response lost");
          return answer;
        },
        loadPublicCard:async()=>{
          probes++;
          if(mode==="unavailable")throw Error("cold start");
          if(mode==="different-card")return validateAgentCard({...CARD,name:"其他商家",url:origin,
            supportedInterfaces:[{...CARD.supportedInterfaces[0],url:origin+"/a2a"}]});
          if(mode==="populated")empty=false;
          return validateAgentCard({...CARD,url:origin,supportedInterfaces:[{...CARD.supportedInterfaces[0],url:origin+"/a2a"}]});
        },
      });
      return createStoreOpening({request,connection,dataDir,ownerId,origin,currentStoreName:()=>CARD.name,
        newTable:()=>empty,operating:()=>true});
    };
    const marker=path.join(dataDir,"workbuddy-opening-started.json");
    await expect(make()()).rejects.toThrow("cold start");
    expect(existsSync(marker)).toBe(false);
    mode="different-card";
    await make()();
    expect(existsSync(marker)).toBe(false);
    mode="populated";
    await make()();
    expect(existsSync(marker)).toBe(false);
    expect(catalog.counts.deviceCreates).toBe(0);
    empty=true;mode="lost";
    await expect(make()()).rejects.toThrow();
    expect(existsSync(marker)).toBe(true);
    expect(catalog.counts.deviceCreates).toBe(1);
    mode="healthy";
    await make()();
    expect(catalog.counts.deviceCreates).toBe(1);
    expect(probes).toBe(4);
  });
  it("开店配置不能用于旧店、错店、过期安装或自动重试结果未知的创建请求",async()=>{
    const origin="https://runtime.app.workbuddy.host";
    const ownerId="merchant-"+"b".repeat(32);
    const request=parseNewStoreRequest({app_id:"app-original",runtime_owner:ownerId,
      origin,store_name:"临时店",created_at:new Date().toISOString()});
    expect(()=>parseNewStoreRequest({...request,origin:"https://somewhere.example"})).toThrow();
    expect(()=>parseNewStoreRequest({...request,token:"injected"})).toThrow();
    const dataDir=makeDataDir();
    const base=createMerchantConnectionService({dataDir,catalogUrl:CATALOG_ORIGIN,publicOrigin:origin});
    let creates=0;
    const connection={getSummary:()=>base.getSummary(),reconcile:()=>base.getSummary(),
      begin:async(claim?:(name:string)=>boolean)=>{if(!claim?.(request.store_name))return base.getSummary();creates++;throw new Error("unknown request outcome");}};
    const input={request,connection,dataDir,ownerId,origin,currentStoreName:()=>"临时店",
      newTable:()=>true,operating:()=>true};
    for (const change of [{ownerId:"other"},{origin:"https://other.app.workbuddy.host"},
      {currentStoreName:()=>"其他店"},{newTable:()=>false},{operating:()=>false},
      {now:()=>Date.now()+3_600_000}]) {
      await createStoreOpening({...input,...change})();
    }
    expect(creates).toBe(0);
    await expect(createStoreOpening(input)()).rejects.toThrow("unknown request");
    await createStoreOpening(input)();
    expect(creates).toBe(1);
  });

  it("免抄码证明只能在当前店铺的待确认窗口生成，且限定到名片摘要", async () => {
    const origin = "https://runtime.app.workbuddy.host";
    const catalog = await startCatalogStub({runtimeOrigin: origin, inMemory:true});
    const dataDir = makeDataDir();
    const service = createMerchantConnectionService({
      dataDir,catalogUrl:catalog.origin,publicOrigin:origin,fetchImpl:catalog.fetch,
      loadPublicCard:async()=>validateAgentCard({...CARD,url:origin,supportedInterfaces:[{...CARD.supportedInterfaces[0],url:origin+"/a2a"}]}),
    });
    await service.begin();
    const session = readEnrollmentStore(dataDir).sessions[0]! as unknown as {
      preview_digest:string;enrollment_id:string;device_code:string;
    };
    const exp = Math.floor(Date.now()/1000)+60;
    const challenge = ["v1", exp, "a".repeat(32), session.preview_digest.slice(7), "b".repeat(64)].join(".");
    const proof = service.ownerProof!(session.enrollment_id,challenge);
    const expected = createHmac("sha256",createHash("sha256").update(session.device_code).digest())
      .update(["kiwi.owner-proof.v1",session.enrollment_id,origin,challenge].join("\n")).digest("hex");
    expect(proof).toBe(expected);
    expect(service.ownerProof!("other",challenge)).toBeNull();
    expect(service.ownerProof!(session.enrollment_id,challenge.replace(String(exp),"1000000000"))).toBeNull();
    expect(service.ownerProof!(session.enrollment_id,challenge.replace(session.preview_digest.slice(7),"c".repeat(64)))).toBeNull();
    expect((await service.reconcile()).published).toBe(true);
    expect(service.ownerProof!(session.enrollment_id,challenge)).toBeNull();
  });

  it("WorkBuddy 发布后自动开启询价：目录暂时失败可重启续办，手动暂停不会被重开", async () => {
    const origin = "https://runtime.app.workbuddy.host";
    const catalog = await startCatalogStub({ runtimeOrigin: origin, failConsentReadOnce: true, inMemory: true });
    const dataDir = makeDataDir();
    const options = {
      dataDir,
      catalogUrl: catalog.origin,
      publicOrigin: origin,
      fetchImpl: catalog.fetch,
      loadPublicCard: async () => validateAgentCard({ ...CARD, url: origin,
        supportedInterfaces: [{ ...CARD.supportedInterfaces[0], url: origin + "/a2a" }] }),
    };
    const service = createMerchantConnectionService(options);
    const policy = new OpenInquiryLocalPolicy(dataDir, origin);
    await service.begin();
    expect(policy.isEnabled()).toBe(false);
    expect((await service.reconcile()).published).toBe(true);
    expect(policy.isEnabled()).toBe(false);
    expect(await service.readPublicInquiryConsent()).toMatchObject({ granted: false, pending: true });

    const restarted = createMerchantConnectionService(options);
    expect((await restarted.reconcile()).published).toBe(true);
    expect(await restarted.readPublicInquiryConsent()).toMatchObject({ granted: true, localEnabled: true });
    await restarted.setPublicInquiryConsent(false);
    await createMerchantConnectionService(options).reconcile();
    expect(await restarted.readPublicInquiryConsent()).toMatchObject({ granted: false, localEnabled: false });
  });
  it("会话开启遇到回读超时，查询和重启不自动开启，只有原请求可复核且不再次写入", async () => {
    const h = await makeHarness({ failAfterChatConsent: true });
    const service = createMerchantConnectionService(h.serviceOptions);
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    const review = "inq_" + "1".repeat(48);
    await expect(
      service.inspectPublicInquiry({ action: "enable", review, accept: () => true }),
    ).rejects.toThrow();
    const restart = createMerchantConnectionService(h.serviceOptions);
    const read = await restart.inspectPublicInquiry();
    expect(read).toMatchObject({
      lastReview: review,
      granted: true,
      localEnabled: false,
      confirmed: false,
    });
    await expect(
      restart.inspectPublicInquiry({
        action: "recheck",
        review: "inq_" + "c".repeat(48),
        accept: () => true,
      }),
    ).rejects.toThrow();
    expect((await restart.inspectPublicInquiry()).localEnabled).toBe(false);
    expect((await restart.readPublicInquiryConsent()).localEnabled).toBe(false);
    const result = await restart.inspectPublicInquiry({
      action: "recheck",
      review,
      accept: () => true,
    });
    expect(result).toMatchObject({ lastReview: review, localEnabled: true, confirmed: true });
    await expect(
      restart.inspectPublicInquiry({
        action: "pause",
        review: "inq_" + "f".repeat(48),
        accept: () => false,
      }),
    ).rejects.toThrow();
    expect((await restart.inspectPublicInquiry()).localEnabled).toBe(true);
    const file = path.join(h.dataDir, "open-inquiry-policy.json");
    const prior = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...prior, bindingVersion: prior.bindingVersion + 1 }));
    expect((await restart.readPublicInquiryConsent()).localEnabled).toBe(false);
    expect((await restart.inspectPublicInquiry()).lastReview).toBeUndefined();
    await expect(
      restart.inspectPublicInquiry({ action: "recheck", review, accept: () => true }),
    ).rejects.toThrow();
    expect((await restart.inspectPublicInquiry()).localEnabled).toBe(false);
  });
  it("开放询价授权回执不确定时本地关闭，权威状态确认后才恢复", async () => {
    const harness = await makeHarness({ failConsentReadOnce: true });
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    await expect(service.setPublicInquiryConsent(true)).rejects.toThrow();
    expect(new OpenInquiryLocalPolicy(harness.dataDir, RUNTIME_ORIGIN).isEnabled()).toBe(false);
    const reconciled = await service.readPublicInquiryConsent();
    expect(reconciled).toMatchObject({ granted: true, policyActive: true, localEnabled: true });
  });
  it("开放询价必须绑定后由商家单独启用，撤回立即关闭本地权限", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await expect(service.setPublicInquiryConsent(true)).rejects.toThrow("尚未建立有效的 Catalog 绑定");
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    expect(await service.setPublicInquiryConsent(true)).toMatchObject({ granted: true, policyActive: true, localEnabled: true });
    expect(await service.readPublicInquiryConsent()).toMatchObject({ granted: true, localEnabled: true });
    expect(await service.setPublicInquiryConsent(false)).toMatchObject({ granted: false, localEnabled: false });
  });
  it("非 WorkBuddy 实例无需分享链接即可发起连接（前置条件按 host 收敛的反面）", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    // publicOrigin = runtime.test，非 *.app.workbuddy.host：begin() 不抛
    // ACCESS_SHARE_LINK_REQUIRED，而是正常推进到配对等待。
    const summary = await service.begin();
    expect(summary.status).toBe("awaiting_confirmation");
  });

  it("WorkBuddy 主机默认自动检测：无码可读时允许连接，无码被拒时保守失败且不创建 enrollment", async () => {
    const harness = await makeHarness();
    const workbuddyOrigin = "https://pilot.example.app.workbuddy.host";
    const allowlistedCard = {
      ...CARD,
      url: workbuddyOrigin,
      supportedInterfaces: [
        { url: `${workbuddyOrigin}/a2a`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      ],
    };
    const allowlistedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === workbuddyOrigin && url.pathname === "/.well-known/agent-card.json")
        return Response.json(allowlistedCard);
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const allowlisted = createMerchantConnectionService({
      ...harness.serviceOptions,
      publicOrigin: workbuddyOrigin,
      fetchImpl: allowlistedFetch,
    });
    expect((await allowlisted.begin()).status).toBe("awaiting_confirmation");

    const deniedHarness = await makeHarness();
    const deniedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === workbuddyOrigin && url.pathname === "/.well-known/agent-card.json")
        return new Response("forbidden", { status: 403 });
      return deniedHarness.serviceOptions.fetchImpl(input, init);
    };
    const denied = createMerchantConnectionService({
      ...deniedHarness.serviceOptions,
      publicOrigin: workbuddyOrigin,
      fetchImpl: deniedFetch,
    });
    await expect(denied.begin()).rejects.toMatchObject({ code: "ACCESS_MODE_UNCERTAIN" });
    expect(deniedHarness.catalog.counts.deviceCreates).toBe(0);
  });

  it("默认自动检测；切换接入方式持久化且不删除已保存分享码", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    expect(service.getAccessMode()).toEqual({ mode: "auto", persisted: false, invalid: false });

    const consent = "workbuddy-share-v1-2026-10-27";
    await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=mode-secret`, consent);
    const vaultFile = path.join(harness.dataDir, "workbuddy-access-vault.json");
    const vaultBefore = readFileSync(vaultFile, "utf8");
    const modeFile = accessModePath(harness.dataDir);
    expect(existsSync(modeFile)).toBe(false);
    const catalogEffectsBeforeModeSwitch = { ...harness.catalog.counts };

    const switched = await service.setAccessMode("no_share_code");
    expect(switched).toMatchObject({
      mode: "no_share_code",
      modePersisted: true,
      modeInvalid: false,
      status: "none",
      statusReason: "local_saved_not_used",
    });
    expect(readFileSync(vaultFile, "utf8")).toBe(vaultBefore);
    expect(readFileSync(modeFile, "utf8")).not.toContain("mode-secret");
    // 模式切换只写本地偏好：不产生 Catalog 读写，因此不会撤销/覆盖分享码。
    expect(harness.catalog.counts).toEqual(catalogEffectsBeforeModeSwitch);

    // 重启后偏好仍在；再切回分享码仍不触碰 vault。
    const restarted = createMerchantConnectionService(harness.serviceOptions);
    expect(restarted.getAccessMode()).toEqual({
      mode: "no_share_code",
      persisted: true,
      invalid: false,
    });
    await restarted.setAccessMode("share_code");
    expect(restarted.getAccessMode().mode).toBe("share_code");
    expect(readFileSync(vaultFile, "utf8")).toBe(vaultBefore);
  });

  it("绑定后保存接入方式经签名同步到目录公开路由（本地文件不含凭据）", async () => {
    const harness = await makeHarness({ accessHeadVersion: 1 });
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    // 首绑后自动补一次对账：默认 auto 也会被明确写入，便于后续 CAS。
    expect(harness.catalog.buyerAccessPuts.map((put) => put.mode)).toContain("auto");

    const summary = await service.setAccessMode("no_share_code");
    expect(summary).toMatchObject({
      mode: "no_share_code",
      catalogMode: "no_share_code",
      catalogSync: "synced",
    });
    expect(summary.catalogRevision).toBeGreaterThanOrEqual(1);
    expect(harness.catalog.buyerAccessMode).toBe("no_share_code");
    expect(harness.catalog.buyerAccessPuts.at(-1)?.mode).toBe("no_share_code");

    const raw = readFileSync(accessModePath(harness.dataDir), "utf8");
    expect(raw).not.toContain("sharecode");
    const parsed = JSON.parse(raw) as { mode: string; catalog?: { mode: string; revision: number } };
    expect(parsed.mode).toBe("no_share_code");
    expect(parsed.catalog?.mode).toBe("no_share_code");
    expect(parsed.catalog?.revision).toBe(summary.catalogRevision);
  });

  it("目录同步失败保留本地模式，刷新后重试成功", async () => {
    const harness = await makeHarness({
      accessHeadVersion: 1,
      failBuyerAccessPutWith: { status: 503, code: "unavailable" },
    });
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");

    const summary = await service.setAccessMode("no_share_code");
    expect(summary.mode).toBe("no_share_code");
    expect(summary.catalogSync).toBe("failed");
    expect(summary.catalogSyncError).toBe("UNREACHABLE");
    expect(harness.catalog.buyerAccessPuts).toHaveLength(0);
    // 本地模式与已保存凭据都保留；不会因为同步失败回滚用户选择。
    expect(JSON.parse(readFileSync(accessModePath(harness.dataDir), "utf8")).mode)
      .toBe("no_share_code");

    harness.catalog.failBuyerAccessPut = null;
    const refreshed = await service.refreshAccess();
    expect(refreshed).toMatchObject({
      mode: "no_share_code",
      catalogMode: "no_share_code",
      catalogSync: "synced",
    });
    expect(harness.catalog.buyerAccessPuts.at(-1)?.mode).toBe("no_share_code");
  });

  it("刷新时采纳另一台设备更新的目录模式", async () => {
    const harness = await makeHarness({ accessHeadVersion: 1 });
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    expect(service.getAccessMode().mode).toBe("auto");

    // 模拟另一台设备在 catalog 直接写入更新 revision。
    harness.catalog.buyerAccessMode = "share_code";
    harness.catalog.buyerAccessRevision = 9;
    const refreshed = await service.refreshAccess();
    expect(refreshed).toMatchObject({
      mode: "share_code",
      catalogMode: "share_code",
      catalogRevision: 9,
      catalogSync: "synced",
    });
    expect(service.getAccessMode().mode).toBe("share_code");
  });

  it("无分享码模式不把已暂存凭据随首次绑定提交，切换回来仍保留", async () => {
    const harness = await makeHarness();
    let sawAccessConfig = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/runtime-bindings") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { access_config?: unknown };
        sawAccessConfig = body.access_config !== undefined;
      }
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const service = createMerchantConnectionService({ ...harness.serviceOptions, fetchImpl });
    await service.submitAccessShareLink(
      `${RUNTIME_ORIGIN}/?sharecode=staged-secret`,
      "workbuddy-share-v1-2026-10-27",
    );
    await service.setAccessMode("no_share_code");
    expect((await service.begin()).status).toBe("awaiting_confirmation");
    expect((await service.reconcile()).status).toBe("published");
    expect(sawAccessConfig).toBe(false);
    expect(readFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "utf8"))
      .not.toContain("staged-secret");
    // 切回使用分享码后，旧的本地凭据仍可用于后续显式更新；这里只证明偏好
    // 切换没有删除/改写 vault。
    await service.setAccessMode("share_code");
    expect(readFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "utf8"))
      .not.toContain("staged-secret");
  });

  it("非法接入方式被拒绝且不新建或破坏偏好文件", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await expect(
      service.setAccessMode("direct" as never),
    ).rejects.toMatchObject({ code: "ACCESS_STATE_UNAVAILABLE" });
    expect(existsSync(accessModePath(harness.dataDir))).toBe(false);

    await service.setAccessMode("no_share_code");
    const before = readFileSync(accessModePath(harness.dataDir), "utf8");
    await expect(
      service.setAccessMode("bogus" as never),
    ).rejects.toMatchObject({ code: "ACCESS_STATE_UNAVAILABLE" });
    expect(readFileSync(accessModePath(harness.dataDir), "utf8")).toBe(before);
  });

  it("损坏的接入方式偏好安全回退自动检测且不删除文件", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    const file = accessModePath(harness.dataDir);
    writeFileSync(file, "{not-json");
    expect(service.getAccessMode()).toEqual({ mode: "auto", persisted: true, invalid: true });
    expect(service.getAccessSummary()).toMatchObject({ mode: "auto", modePersisted: true, modeInvalid: true });
    expect(readFileSync(file, "utf8")).toBe("{not-json");
  });

  it("自动检测：明确 401/403 且已保存分享码时只报告本次可用，不宣称已加白", async () => {
    const harness = await makeHarness();
    const seen: string[] = [];
    const gatedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === RUNTIME_ORIGIN && url.pathname === "/.well-known/agent-card.json") {
        seen.push(url.search);
        if (url.searchParams.get("sharecode") !== "gate-secret")
          return new Response("forbidden", { status: 403 });
      }
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      accessShareLink: `${RUNTIME_ORIGIN}/?sharecode=gate-secret`,
      fetchImpl: gatedFetch,
    });
    const detection = await service.detectAccess();
    expect(detection).toMatchObject({
      status: "share_code_ok",
      code: "sharecode_public_card_readable",
      mode: "auto",
      shareCodeAvailable: true,
    });
    expect(detection.guidance).toContain("平台是否加白仍未确认");
    expect(JSON.stringify(detection)).not.toContain("gate-secret");
    expect(seen).toEqual(["", "?sharecode=gate-secret"]);
    expect((await service.getAccessSummary()).detection).toEqual(detection);
  });

  it("自动检测：单次 401/403、网络错误和重定向都保守报告不确定", async () => {
    const harness = await makeHarness();
    const deniedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === RUNTIME_ORIGIN && url.pathname === "/.well-known/agent-card.json")
        return new Response("forbidden", { status: 403 });
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const noCode = createMerchantConnectionService({ ...harness.serviceOptions, fetchImpl: deniedFetch });
    expect(await noCode.detectAccess()).toMatchObject({
      status: "uncertain",
      code: "gate_rejected",
      shareCodeAvailable: false,
    });
    expect((await noCode.detectAccess()).guidance).toContain("不能判定实例未加白");

    const networkFailure = createMerchantConnectionService({
      ...harness.serviceOptions,
      fetchImpl: async () => { throw new Error("network down"); },
    });
    expect(await networkFailure.detectAccess()).toMatchObject({
      status: "uncertain",
      code: "network_error",
    });

    let redirects = 0;
    const redirected = createMerchantConnectionService({
      ...harness.serviceOptions,
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/.well-known/agent-card.json") {
          redirects += 1;
          return new Response(null, { status: 302, headers: { location: "https://evil.example/card" } });
        }
        return harness.serviceOptions.fetchImpl(input, init);
      },
    });
    expect(await redirected.detectAccess()).toMatchObject({
      status: "uncertain",
      code: "unexpected_redirect",
    });
    expect(redirects).toBe(1);
  });

  it("显式无分享码时不发送已保存的分享码，门禁拒绝不得绕回带码读取", async () => {
    const harness = await makeHarness();
    const seen: string[] = [];
    const gatedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === RUNTIME_ORIGIN && url.pathname === "/.well-known/agent-card.json") {
        seen.push(url.search);
        return new Response("forbidden", { status: 403 });
      }
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      fetchImpl: gatedFetch,
    });
    await service.submitAccessShareLink(
      `${RUNTIME_ORIGIN}/?sharecode=gate-secret`,
      "workbuddy-share-v1-2026-10-27",
    );
    await service.setAccessMode("no_share_code");
    await expect(service.begin()).rejects.toMatchObject({ code: "ACCESS_MODE_UNCERTAIN" });
    expect(seen).toEqual([""]);
    expect((await service.detectAccess())).toMatchObject({
      status: "uncertain",
      code: "gate_rejected",
    });
    expect(seen).toEqual(["", ""]);
    expect(harness.catalog.counts.deviceCreates).toBe(0);
    expect(readFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "utf8"))
      .not.toContain("gate-secret");
  });

  it("随绑凭据被目录按版本冲突跳过：摘要给出唯一可恢复路径，重提交按权威版本完成更换", async () => {
    // 首绑只能声明 expected_version=0；目录已有 v3 配置时保留既有配置并在回执
    // 里说明。本地不得假装码已生效（不得显示 local_staged），摘要给出
    // catalog_access_exists；商家重提交时 409 → 权威读 v3 → 以 v3 重试一次成功，
    // 冲突提示随之清除。
    const harness = await makeHarness({
      bindAccessOutcome: { applied: false, reason: "runtime_access_version_conflict", head_version: 3 },
      accessHeadVersion: 3,
    });
    const service = createMerchantConnectionService(harness.serviceOptions);
    // 冲突只发生在“bind 请求携带随绑凭据”时：商家先暂存链接，目录侧却已有
    // 更高版本的配置（如本地状态丢失后的重新绑定）。
    await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=staged-secret`, "workbuddy-share-v1-2026-10-27");
    await service.begin();
    await service.reconcile();
    expect(await service.getAccessSummary()).toMatchObject({
      configured: false, status: "invalid", statusReason: "catalog_access_exists",
    });
    const updated = await service.submitAccessShareLink(
      `${RUNTIME_ORIGIN}/?sharecode=recovered-secret`, "workbuddy-share-v1-2026-10-27");
    expect(updated).toMatchObject({ configured: true, status: "active", configVersion: 3 });
    const cleared = await service.getAccessSummary();
    expect(cleared).toMatchObject({ configured: true, status: "active" });
    expect(cleared.statusReason).not.toBe("catalog_access_exists");
    // 会话里不再保留冲突信号；权威版本进入 runtime_access 记录。
    expect(sessionRecord(harness.dataDir)["runtime_access_conflict"]).toBeUndefined();
    expect((sessionRecord(harness.dataDir)["runtime_access"] as Record<string, unknown>).config_version).toBe(3);
  });

  it("bind 回执的 outcome 形状不符时按未携带处理（白名单解析，不破坏绑定）", async () => {
    const harness = await makeHarness({
      bindAccessOutcome: "not-an-object" as unknown as Record<string, unknown>,
    });
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=staged-secret`, "workbuddy-share-v1-2026-10-27");
    await service.begin();
    await service.reconcile();
    // 不抛错、不误报冲突；摘要按无 outcome 的历史语义回退。
    const summary = await service.getAccessSummary();
    expect(summary.statusReason).not.toBe("catalog_access_exists");
  });

  it("PUT 被目录拒绝后摘要仍保持 invalid/catalog_access_exists，成功后恢复", async () => {
    const harness = await makeHarness({
      bindAccessOutcome: { applied: false, reason: "runtime_access_version_conflict", head_version: 3 },
      accessHeadVersion: 3,
      failRuntimeAccessPut: true,
    });
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=staged-secret`, "workbuddy-share-v1-2026-10-27");
    await service.begin();
    await service.reconcile();
    await expect(service.submitAccessShareLink(
      `${RUNTIME_ORIGIN}/?sharecode=retry-secret`, "workbuddy-share-v1-2026-10-27",
    )).rejects.toMatchObject({ code: "ACCESS_REJECTED" });
    // PUT 失败不改变目录事实：摘要仍指向唯一的显式更新路径。
    expect(await service.getAccessSummary()).toMatchObject({
      configured: false, status: "invalid", statusReason: "catalog_access_exists",
    });
  });

  it("显式选择使用分享码但未配置时在任何网络动作前明确失败", async () => {
    const harness = await makeHarness();
    let networkCalls = 0;
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      publicOrigin: "https://pilot.example.app.workbuddy.host",
      fetchImpl: async () => { networkCalls += 1; throw new Error("must not reach network"); },
    });
    await service.setAccessMode("share_code");
    await expect(service.begin()).rejects.toMatchObject({ code: "ACCESS_SHARE_LINK_REQUIRED" });
    expect(networkCalls).toBe(0);
    expect(harness.catalog.counts.deviceCreates).toBe(0);
  });

  it("首次连接前经同意加密暂存分享码，重启后续办且不冒充已配置", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    const consent = "workbuddy-share-v1-2026-10-27";
    await expect(service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=stage-secret`)).rejects.toThrow();
    const staged = await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=stage-secret`, consent);
    expect(staged.status).toBe("pending");
    expect(staged.configured).toBe(false);
    expect(staged.statusReason).toBe("local_staged");
    expect(JSON.stringify(staged)).not.toContain("stage-secret");
    expect((await service.begin()).status).toBe("awaiting_confirmation");
    expect(JSON.stringify(readEnrollmentStore(harness.dataDir))).not.toContain("stage-secret");
    expect(readFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "utf8")).not.toContain("stage-secret");
    const restarted = createMerchantConnectionService(harness.serviceOptions);
    expect((await restarted.getAccessSummary()).configured).toBe(false);
    expect((await restarted.getAccessSummary()).status).toBe("pending");
    expect((await service.revokeAccess()).status).toBe("none");
    const withStaleEnvironment = createMerchantConnectionService({
      ...harness.serviceOptions, accessShareLink: `${RUNTIME_ORIGIN}/?sharecode=stage-secret`,
    });
    expect((await withStaleEnvironment.getAccessSummary()).status).toBe("none");
    expect(readFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "utf8")).not.toContain("stage-secret");
  });

  it("重启后已同意的分享码贯穿门禁读取和授权后的首次绑定", async () => {
    const harness = await makeHarness();
    let sawBindConfig = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === RUNTIME_ORIGIN && url.pathname === "/.well-known/agent-card.json" &&
          url.searchParams.get("sharecode") !== "stage-secret") return new Response("forbidden", { status: 403 });
      if (url.pathname.endsWith("/runtime-bindings") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { access_config?: { secret_value?: string } };
        sawBindConfig = body.access_config?.secret_value === "stage-secret";
      }
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const service = createMerchantConnectionService({ ...harness.serviceOptions, fetchImpl });
    await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=stage-secret`, "workbuddy-share-v1-2026-10-27");
    const restarted = createMerchantConnectionService({ ...harness.serviceOptions, fetchImpl });
    expect((await restarted.begin()).status).toBe("awaiting_confirmation");
    expect((await restarted.reconcile()).status).toBe("published");
    expect(sawBindConfig).toBe(true);
    expect(JSON.stringify(readEnrollmentStore(harness.dataDir))).not.toContain("stage-secret");
  });

  it("损坏的分享码密文不阻止工作台启动，且可由商家重新配置", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    const consent = "workbuddy-share-v1-2026-10-27";
    await service.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=old-secret`, consent);
    writeFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "corrupt");
    const restarted = createMerchantConnectionService(harness.serviceOptions);
    expect((await restarted.getAccessSummary()).status).toBe("invalid");
    expect((await restarted.getAccessSummary()).configured).toBe(false);
    await restarted.submitAccessShareLink(`${RUNTIME_ORIGIN}/?sharecode=new-secret`, consent);
    expect((await restarted.getAccessSummary()).status).toBe("pending");
    expect(readFileSync(path.join(harness.dataDir, "workbuddy-access-vault.json"), "utf8")).not.toContain("new-secret");
  });

  it("已授权的首绑分享链接用于读取被 WorkBuddy 门禁保护的名片", async () => {
    const harness = await makeHarness();
    let sawCard = false;
    const gatedFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === RUNTIME_ORIGIN && url.pathname === "/.well-known/agent-card.json") {
        sawCard = true;
        if (url.searchParams.get("sharecode") !== "test-only-gate") return new Response("forbidden", { status: 403 });
      }
      return harness.serviceOptions.fetchImpl(input, init);
    };
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      accessShareLink: `${RUNTIME_ORIGIN}/?sharecode=test-only-gate`,
      fetchImpl: gatedFetch,
    });
    expect((await service.begin()).status).toBe("awaiting_confirmation");
    expect(sawCard).toBe(true);
    expect(harness.catalog.counts.deviceCreates).toBe(1);
  });

  it("读取带分享码的名片失败时不泄露请求地址或分享码", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      accessShareLink: `${RUNTIME_ORIGIN}/?sharecode=test-only-gate`,
      fetchImpl: async (input) => { throw new Error(`network error ${String(input)}`); },
    });
    await expect(service.begin()).rejects.toThrow("暂时无法从外部连接你的商家服务");
    await service.begin().catch((error: Error) => {
      expect(error.message).not.toContain("test-only-gate");
      expect(error.message).not.toContain("sharecode=");
    });
  });

  it("begin 幂等：同 origin/key/卡重复 begin 只创建一个 enrollment", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    const first = await service.begin();
    expect(first.status).toBe("awaiting_confirmation");
    const second = await service.begin();
    expect(second.status).toBe("awaiting_confirmation");
    expect(harness.catalog.counts.deviceCreates).toBe(1);

    const pairing = service.getPairing();
    expect(pairing).not.toBeNull();
    expect(pairing?.userCode).toBe("WDJB-001");
    expect(Object.keys(pairing ?? {}).sort()).toEqual(["expiresAt", "userCode", "verificationUri"]);
  });

  it("summary 与 pairing 分层：summary 永不含凭据", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    const summary = await service.getSummary();
    expectNoCredentials(JSON.stringify(summary));
    expect(summary.status).toBe("awaiting_confirmation");
    expect(summary.published).toBe(false);
  });

  it("pending 短轮询：尊重 interval 节流，slow_down 不轰炸 Catalog", async () => {
    const harness = await makeHarness({ pollsBeforeAuthorized: 2 });
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    await service.reconcile();
    expect(harness.catalog.counts.polls).toBe(1);
    // 间隔内再次 reconcile：不发起新 poll。
    await service.reconcile();
    expect(harness.catalog.counts.polls).toBe(1);
    // 推进 6s（超过 interval=5s）：允许下一次 poll，本次 poll 返回 authorized，
    // 级联走完 bind → publish → activate。
    nowMs += 6_000;
    await service.reconcile();
    expect(harness.catalog.counts.polls).toBe(2);
    nowMs += 6_000;
    const summary = await service.reconcile();
    expect(harness.catalog.counts.polls).toBe(3);
    expect(summary.status).toBe("published");
    expect(harness.catalog.counts.binds).toBe(1);
  });

  it("authorized 轮询结果不足以盖戳：merchant_id 只在验真 claim 后写入", async () => {
    const harness = await makeHarness({ pollsBeforeAuthorized: 1 });
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    expect(await service.getVerifiedBinding()).toBeNull();
    await service.reconcile(); // 仍 pending
    expect(await service.getVerifiedBinding()).toBeNull();
    // preparing 阶段连未验真断言都没有；权威 merchant_id 尚未写入。
    expect(sessionRecord(harness.dataDir)["merchant_id"]).toBeUndefined();
    nowMs += 6_000; // 越过 interval 节流
    const done = await service.reconcile(); // authorized → bind（claim 验真）→ 发布
    expect(done.status).toBe("published");
    const record = sessionRecord(harness.dataDir);
    expect(record["offered_merchant_id"]).toBe(MERCHANT_CLAIM);
    expect(record["merchant_id"]).toBe(MERCHANT_CLAIM);
    expect((await service.getVerifiedBinding())?.merchantId).toBe(MERCHANT_CLAIM);
  });

  it("验证绑定后才调 beforePublish，且拿到的是 claim 里的 merchant_id", async () => {
    const harness = await makeHarness({ pollsBeforeAuthorized: 1 });
    let nowMs = Date.now();
    const hookCalls: VerifiedBinding[] = [];
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
      beforePublish: async (binding) => {
        hookCalls.push(binding);
      },
    });
    await service.begin();
    await service.reconcile(); // 仍 pending：未碰钩子
    expect(hookCalls).toHaveLength(0);
    nowMs += 6_000; // 越过 interval 节流
    const summary = await service.reconcile(); // authorized→bind（验真）→钩子→publish→activate
    expect(summary.status).toBe("published");
    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]?.merchantId).toBe(MERCHANT_CLAIM);
    expect(hookCalls[0]?.agentId).toBe(AGENT_ID);
    expect(hookCalls[0]?.bindingId).toBe(BINDING_ID);
  });

  it("钩子失败：保留 bound，不发布；修复后同一会话续办", async () => {
    const harness = await makeHarness();
    let fail = true;
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      beforePublish: async () => {
        if (fail) throw new Error("商品表暂不可写");
      },
    });
    await service.begin();
    await expect(service.reconcile()).rejects.toThrow("商品表暂不可写");
    expect(harness.catalog.counts.publications).toBe(0);
    const failing = createMerchantConnectionService({
      ...harness.serviceOptions,
      beforePublish: async () => {
        if (fail) throw new Error("商品表暂不可写");
      },
    });
    expect((await failing.getSummary()).status).toBe("bound");
    fail = false;
    const summary = await service.reconcile();
    expect(summary.status).toBe("published");
    expect(harness.catalog.counts.publications).toBe(1);
  });

  it("重启续办：bound 状态跨实例续办且重新验证冻结卡，不重复 bind", async () => {
    const harness = await makeHarness();
    let fail = true;
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      beforePublish: async () => {
        if (fail) throw new Error("先不发布");
      },
    });
    await service.begin();
    await expect(service.reconcile()).rejects.toThrow("先不发布");
    expect(harness.catalog.counts.binds).toBe(1);
    expect(harness.catalog.counts.polls).toBe(1);
    fail = false;
    // 全新实例（模拟进程重启）：只应走 publish/activate，不再 bind/poll。
    const restarted = createMerchantConnectionService({
      ...harness.serviceOptions,
      beforePublish: async () => undefined,
    });
    expect((await restarted.getSummary()).status).toBe("bound");
    const summary = await restarted.reconcile();
    expect(summary.status).toBe("published");
    expect(harness.catalog.counts.binds).toBe(1);
    expect(harness.catalog.counts.polls).toBe(1);
    expect(sessionRecord(harness.dataDir)["merchant_id"]).toBe(MERCHANT_CLAIM);
    expect(harness.catalog.counts.publications).toBe(1);
    expect(harness.catalog.counts.activations).toBe(1);
  });

  it("错 catalog 拒绝复用；错 origin/key 不被选中且不删除旧会话", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    expect(harness.catalog.counts.deviceCreates).toBe(1);

    // ① 换一个 Catalog（同 dataDir/origin/key）：许可不串用，明确拒绝。
    const foreign = createMerchantConnectionService({
      ...harness.serviceOptions,
      catalogUrl: "http://127.0.0.1:9",
    });
    await expect(foreign.begin()).rejects.toMatchObject({ code: "CATALOG_MISMATCH" });

    // ② 会话 runtime_origin 被改写（地址迁移）：不再被选中，begin 显式新建。
    rewriteSessions(harness.dataDir, (session) => ({ ...session, runtime_origin: "https://other.test" }));
    const migrated = createMerchantConnectionService(harness.serviceOptions);
    expect((await migrated.getSummary()).status).toBe("idle");
    expect((await migrated.reconcile()).status).toBe("idle");
    const reopened = await migrated.begin();
    expect(reopened.status).toBe("awaiting_confirmation");
    expect(harness.catalog.counts.deviceCreates).toBe(2);
    const store = readEnrollmentStore(harness.dataDir);
    expect(store.sessions).toHaveLength(2);

    // ③ 换密钥（删除签名密钥文件 = 新身份）：旧会话不选中、保留。
    const keyFile = path.join(harness.dataDir, "a2a-signing-key.json");
    const storeFile = path.join(harness.dataDir, "merchant-enrollments.json");
    const savedStore = readFileSync(storeFile, "utf8");
    rmSync(keyFile);
    writeFileSync(storeFile, savedStore); // rewriteSessions 后的存根恢复为新会话两份
    const rekeyed = createMerchantConnectionService(harness.serviceOptions);
    expect((await rekeyed.getSummary()).status).toBe("idle");
    await rekeyed.begin();
    expect(harness.catalog.counts.deviceCreates).toBe(3);
    expect(readEnrollmentStore(harness.dataDir).sessions.length).toBe(3);
  });

  it("授权过期：不再轮询、显式标记，下一次 begin 显式重开", async () => {
    const harness = await makeHarness();
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    nowMs += 601_000; // 越过 stub 的 600s 授权窗口
    const expired = await service.reconcile();
    expect(expired.status).toBe("expired");
    expect(harness.catalog.counts.polls).toBe(0);
    expect(service.getPairing()).toBeNull();
    const reopened = await service.begin();
    expect(reopened.status).toBe("awaiting_confirmation");
    expect(harness.catalog.counts.deviceCreates).toBe(2);
    expect(readEnrollmentStore(harness.dataDir).sessions).toHaveLength(2);
  });

  it("撤销不自动恢复：published 核对 Catalog 当前绑定，撤回 fail-closed 报 paused、零写请求", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    const published = await service.reconcile();
    expect(published.status).toBe("published");
    expect(published.published).toBe(true);
    expect(published.code).toBeNull();
    expect(await service.getVerifiedBinding()).not.toBeNull();

    harness.catalog.withdrawn = true;
    const revoked = await service.reconcile();
    // fail-closed：撤回后绝不上报 published=true；状态可区分（paused/error/unknown）。
    expect(revoked.status).toBe("paused");
    expect(revoked.published).toBe(false);
    expect(revoked.code).toBe("PUBLICATION_NOT_ACTIVE");
    expect(revoked.detail).toContain("不会自动恢复营业");
    const revokedSummary = await service.getSummary();
    expect(revokedSummary.status).toBe("paused");
    expect(revokedSummary.published).toBe(false);
    expect(await service.getVerifiedBinding()).toBeNull();
    const writesAfterRevoke = harness.catalog.counts.publications + harness.catalog.counts.activations + harness.catalog.counts.binds;
    await service.reconcile();
    expect(harness.catalog.counts.publications + harness.catalog.counts.activations + harness.catalog.counts.binds)
      .toBe(writesAfterRevoke);
  });

  it("重启后未验证：新实例不把本地 published 历史当当前发布回执（unknown），reconcile 核对后才 published", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");

    // 模拟进程重启：全新实例从未核对过 Catalog。
    const restarted = createMerchantConnectionService(harness.serviceOptions);
    const unverified = await restarted.getSummary();
    expect(unverified.status).toBe("unknown");
    expect(unverified.published).toBe(false);
    expect(unverified.code).toBeNull();
    expect(unverified.agentId).not.toBeNull();
    // 纯读：未核对前零出站（getSummary 不发任何 Catalog 请求）。
    const verified = await restarted.reconcile();
    expect(verified.status).toBe("published");
    expect(verified.published).toBe(true);
    expect((await restarted.getSummary()).status).toBe("published");
  });

  it("多会话不遮挡：第一条错 Catalog 的会话被跳过，选中后面正确 Catalog 的会话且外码不外泄", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin(); // 真实会话 enr_1（当前 Catalog）
    const real = sessionRecord(harness.dataDir);
    // 在数组头部插入一条同 origin+key、但属于其他 Catalog 的克隆会话。
    const store = readEnrollmentStore(harness.dataDir);
    const foreign = {
      ...real,
      enrollment_id: "enr_foreign",
      catalog_origin: "https://foreign-catalog.test",
      device_code: "device-code-foreign-yyyy",
      user_code: "WDJB-999",
    };
    writeFileSync(path.join(harness.dataDir, "merchant-enrollments.json"),
      `${JSON.stringify({ ...store, sessions: [foreign, ...store.sessions] })}\n`, { mode: 0o600 });

    // 不返回错 Catalog 会话的配对码，选中正确会话的。
    const pairing = service.getPairing();
    expect(pairing?.userCode).toBe("WDJB-001");
    expect(JSON.stringify(pairing)).not.toContain("WDJB-999");
    // reconcile 用正确会话走完流程；foreign 的 device_code 从未发往当前 Catalog。
    const summary = await service.reconcile();
    expect(summary.status).toBe("published");
    expect(harness.catalog.seenDeviceCodes).not.toContain("device-code-foreign-yyyy");
    expect(harness.catalog.seenDeviceCodes.length).toBeGreaterThan(0);
    // 错 Catalog 会话原样保留（preparing），不被删除/改写。
    const foreignAfter = readEnrollmentStore(harness.dataDir).sessions
      .find((session) => session.enrollment_id === "enr_foreign") as unknown as Record<string, unknown>;
    expect(foreignAfter["status"]).toBe("preparing");
    expect(foreignAfter["catalog_origin"]).toBe("https://foreign-catalog.test");
  });

  it("错 Catalog 无可用会话：reconcile/getPairing/getVerifiedBinding 零出站、不返回配对", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();

    // 只存在错 Catalog 的会话（指向不可达端口，任何出站都会抛错）。
    const foreign = createMerchantConnectionService({
      ...harness.serviceOptions,
      catalogUrl: "http://127.0.0.1:9",
    });
    expect(foreign.getPairing()).toBeNull();
    expect(await foreign.getVerifiedBinding()).toBeNull();
    expect((await foreign.getSummary()).status).toBe("idle");
    expect((await foreign.reconcile()).status).toBe("idle");
    // begin 显式拒绝（CATALOG_MISMATCH），也不发任何出站请求。
    await expect(foreign.begin()).rejects.toMatchObject({ code: "CATALOG_MISMATCH" });
  });

  it("claim TTL 语义：bound 看本地已验真声明；published 越过首签 TTL 后凭 Catalog 重签声明续验", async () => {
    let nowMs = Date.now();
    // stub 重签声明的时钟与服务的注入时钟共享，模拟真实环境两边同钟。
    const harness = await makeHarness({ claimsNow: () => new Date(nowMs) });
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
      beforePublish: async () => undefined,
    });
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    expect(harness.catalog.counts.deviceCreates).toBe(1);
    const initialClaimExpiry = Date.parse(String(sessionRecord(harness.dataDir)["binding_expires_at"]));
    // bind 用真实时钟签发，容差 5s。
    expect(initialClaimExpiry).toBeLessThanOrEqual(nowMs + 900_000 + 5_000);
    expect(initialClaimExpiry).toBeGreaterThan(nowMs + 900_000 - 60_000);

    // 推进 1200s，远超首签声明的 900s TTL：本地 binding_expires_at 早已过期，
    // 但 Catalog 每次公开读都重签新声明——只读续验不得被历史 TTL 阻断。
    nowMs += 1_200_000;
    const binding = await service.getVerifiedBinding();
    expect(binding).not.toBeNull();
    expect(binding?.merchantId).toBe(MERCHANT_CLAIM);
    expect(binding?.bindingId).toBe(BINDING_ID);
    // 投影期限必须是当次重签的新鲜声明，不是历史 claim 的过期时间。
    expect(Date.parse(binding?.expiresAt ?? "")).toBeGreaterThan(nowMs);
    expect(Date.parse(binding?.expiresAt ?? "")).toBeLessThanOrEqual(nowMs + 900_000);
    const summary = await service.reconcile();
    expect(summary.status).toBe("published");
    expect(summary.published).toBe(true);
    // 全程零写、零新建会话：声明过期绝不触发重建 enrollment 或重新授权。
    expect(harness.catalog.counts.deviceCreates).toBe(1);
    expect(harness.catalog.counts.binds).toBe(1);
    expect(harness.catalog.counts.publications).toBe(1);
    expect(harness.catalog.counts.activations).toBe(1);
  });

  it("bound（未发布）签名 claim 已过期：hook 与 publish 不得执行，显式重开", async () => {
    const harness = await makeHarness();
    let nowMs = Date.now();
    let hookCalls = 0;
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
      beforePublish: async () => {
        hookCalls += 1;
        throw new Error("先导入商品，暂不发布");
      },
    });
    await service.begin();
    await expect(service.reconcile()).rejects.toThrow("先导入商品");
    expect(hookCalls).toBe(1);
    expect((await service.getSummary()).status).toBe("bound");
    expect(harness.catalog.counts.publications).toBe(0);

    // 推进 901s，越过首签声明 TTL：未发布的 bound 必须拒绝续用旧凭据。
    nowMs += 901_000;
    expect((await service.reconcile()).status).toBe("idle");
    expect(hookCalls).toBe(1); // 钩子不得执行
    expect(harness.catalog.counts.publications).toBe(0); // publish 不得执行
    expect(harness.catalog.counts.activations).toBe(0);
    expect(await service.getVerifiedBinding()).toBeNull();
    // 显式重开：创建全新 enrollment，不做隐式续期。
    const reopened = await service.begin();
    expect(reopened.status).toBe("awaiting_confirmation");
    expect(harness.catalog.counts.deviceCreates).toBe(2);
  });

  it("bound 恢复按 binding_expires_at：grant 过期不碍续办（无需用户重新授权）", async () => {
    const harness = await makeHarness();
    let nowMs = Date.now();
    let hookCalls = 0;
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
      beforePublish: async () => {
        hookCalls += 1;
        if (hookCalls === 1) throw new Error("先导入商品，暂不发布");
      },
    });
    await service.begin();
    await expect(service.reconcile()).rejects.toThrow("先导入商品");
    expect(harness.catalog.counts.binds).toBe(1);
    expect((await service.getSummary()).status).toBe("bound");

    // 推进 601s：授权 grant（窗口 600s）已过期，但验真绑定（首签 TTL 900s）仍
    // 有效——不应要求用户重新授权，应直接续办发布。
    nowMs += 601_000;
    const resumed = await service.reconcile();
    expect(resumed.status).toBe("published");
    expect(resumed.published).toBe(true);
    expect(hookCalls).toBe(2);
    expect(harness.catalog.counts.binds).toBe(1); // 未重复 bind
    expect(harness.catalog.counts.polls).toBe(1);
    expect(harness.catalog.counts.publications).toBe(1);
  });

  it("Catalog 重签声明与本地绑定不一致：错 merchant/origin/key/binding id/version 一律 fail-closed", async () => {
    const harness = await makeHarness();
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    expect((await service.reconcile()).status).toBe("published");
    nowMs += 30_000; // 声明自然重签窗口内

    // 错 merchant_id：BINDING_MERCHANT_MISMATCH → error/published=false。
    harness.catalog.corruptClaims = (claims) => ({ ...claims, merchant_id: "mkt_evil" });
    expect(await service.getVerifiedBinding()).toBeNull();
    expect((await service.getSummary()).published).toBe(false);
    expect((await service.getSummary()).code).toBe("BINDING_MERCHANT_MISMATCH");
    const wrongMerchant = await service.reconcile();
    expect(wrongMerchant.published).toBe(false);
    expect(wrongMerchant.code).toBe("BINDING_MERCHANT_MISMATCH");

    // 错 binding_id / origin / key / version：PUBLICATION_NOT_ACTIVE → paused。
    const cases: Array<(claims: Record<string, unknown>) => Record<string, unknown>> = [
      (claims) => ({ ...claims, binding_id: "binding_evildoer" }),
      (claims) => ({ ...claims, runtime_origin: "https://evil.test" }),
      (claims) => ({ ...claims, key_thumbprint: `sha256:${"e".repeat(64)}` }),
      (claims) => ({ ...claims, binding_version: 99 }),
    ];
    for (const corrupt of cases) {
      harness.catalog.corruptClaims = corrupt;
      expect(await service.getVerifiedBinding()).toBeNull();
      expect((await service.getSummary()).published).toBe(false);
      const summary = await service.reconcile();
      expect(summary.published).toBe(false);
      expect(summary.code).toBe("PUBLICATION_NOT_ACTIVE");
      expect(["paused", "error"]).toContain(summary.status);
    }

    // 解除篡改后下一趟重读即自愈，无需任何写/重建。
    harness.catalog.corruptClaims = null;
    expect(await service.getVerifiedBinding()).not.toBeNull();
    expect((await service.getSummary()).published).toBe(true);
    expect((await service.reconcile()).published).toBe(true);
    expect(await service.getVerifiedBinding()).not.toBeNull();
    expect(harness.catalog.counts.deviceCreates).toBe(1);
  });

  it("私网/本地 host 边界不放宽：服务构造器与 CLI 同一白名单口径", () => {
    for (const publicOrigin of ["https://localhost", "https://127.0.0.1", "https://192.168.1.1", "https://foo.local"]) {
      expect(() => createMerchantConnectionService({
        dataDir: makeDataDir(),
        catalogUrl: "https://catalog.test",
        publicOrigin,
      })).toThrowError(expect.objectContaining({ code: "PUBLIC_ORIGIN_INVALID" }));
    }
    // 公网 host 正常构造（loadPublicCard 缺省，构造不触网）。
    expect(() => createMerchantConnectionService({
      dataDir: makeDataDir(),
      catalogUrl: "https://catalog.test",
      publicOrigin: "https://shop.example",
    })).not.toThrow();
  });
});

describe("CLI 适配层（connectMerchant 行为兼容）", () => {
  it("完整直连：pending 后 authorized → bind → publish → activate，采用服务端分配的身份", async () => {
    const harness = await makeHarness({ pollsBeforeAuthorized: 1 });
    let nowMs = Date.now();
    const lines: string[] = [];
    const opened: string[] = [];
    const result = await connectMerchant({
      profile: PROFILE,
      dataDir: harness.dataDir,
      catalogUrl: harness.catalog.origin,
      publicOrigin: RUNTIME_ORIGIN,
      output: (line) => lines.push(line),
      openBrowser: (url) => opened.push(url),
      now: () => {
        nowMs += 5_000;
        return new Date(nowMs);
      },
      sleep: () => Promise.resolve(),
      fetchImpl: harness.serviceOptions.fetchImpl,
    });
    expect(result).toEqual({ agentId: AGENT_ID, bindingId: BINDING_ID, cardRevision: 1 });
    expect(lines.some((line) => line.includes("配对码 WDJB-001"))).toBe(true);
    expect(opened).toEqual([`${harness.catalog.origin}/activate`]);
    expect(harness.catalog.counts.binds).toBe(1);
    expect(harness.catalog.counts.publications).toBe(1);
    expect(harness.catalog.counts.activations).toBe(1);
  });

  it("缺少公网入口/非 https：沿用原错误码", async () => {
    await expect(connectMerchant({
      profile: PROFILE,
      dataDir: makeDataDir(),
      catalogUrl: "http://127.0.0.1:9",
    })).rejects.toMatchObject({ code: "PUBLIC_ORIGIN_MISSING" });
    await expect(connectMerchant({
      profile: PROFILE,
      dataDir: makeDataDir(),
      catalogUrl: "http://127.0.0.1:9",
      publicOrigin: "http://runtime.test",
    })).rejects.toMatchObject({ code: "PUBLIC_ORIGIN_INVALID" });
  });

  it("授权超时：抛 AUTHORIZATION_PENDING 且会话保留，重跑可续办", async () => {
    const harness = await makeHarness({ pollsBeforeAuthorized: 999 });
    let nowMs = Date.now();
    const advancingNow = (): Date => {
      nowMs += 5_000;
      return new Date(nowMs);
    };
    await expect(connectMerchant({
      profile: PROFILE,
      dataDir: harness.dataDir,
      catalogUrl: harness.catalog.origin,
      publicOrigin: RUNTIME_ORIGIN,
      now: advancingNow,
      sleep: () => Promise.resolve(),
      timeoutMs: 30_000,
      fetchImpl: harness.serviceOptions.fetchImpl,
    })).rejects.toMatchObject({ code: "AUTHORIZATION_PENDING" });
    // 会话保留在 preparing，重跑命令可以继续等待同一授权。
    expect(sessionRecord(harness.dataDir)["status"]).toBe("preparing");
  });

  it("授权窗口（grant）过期：不再尝试 bind，会话显式转 expired（A13 生产停滞回归）", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    const done = await service.reconcile();
    expect(done.status).toBe("published");
    // 构造生产事故形态：会话停在 authorized 且授权窗口（=Catalog grant 窗口）已过。
    harness.catalog.counts.binds = 0;
    rewriteSessions(harness.dataDir, (session) => ({
      ...session,
      status: "authorized",
      binding_id: undefined,
      binding_version: undefined,
      binding_expires_at: undefined,
      expires_at: new Date(Date.now() - 1_000).toISOString(),
    }));
    const summary = await service.reconcile();
    expect(summary.status).toBe("expired");
    expect(harness.catalog.counts.binds).toBe(0); // 绝不拿过期 grant 出站 bind
  });

  it("bind 阶段失败：自有稳定码进摘要 code/detail，状态保持 authorized 可重试；远端原文不反射", async () => {
    const harness = await makeHarness({
      pollsBeforeAuthorized: 1,
      failBindWith: { status: 403, code: "permission_denied" },
    });
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    await service.reconcile(); // 第一次 poll：authorization_pending（节流生效）
    nowMs += 6_000; // 越过节流：poll 返回 authorized → bind 403
    await expect(service.reconcile()).rejects.toThrow(); // 步骤失败上抛（tick 侧记录）
    const summary = await service.getSummary();
    // 真实 service 路径断言（A20/D2）：稳定码与阶段来自 connect-service 本体。
    expect(summary.status).toBe("authorized");
    expect(summary.stage).toBe("authorize");
    expect(summary.code).toBe("BIND_REJECTED");
    expect(summary.detail).toBe("");
    expect(JSON.stringify(summary)).not.toContain("permission_denied");
  });

  it("首次公开前明确拒绝时，重启沿用原绑定和原草稿，仅重试公开", async () => {
    const h = await makeHarness({
      failPublishWith: { status: 403, code: "OPENING_CONTROL_UNVERIFIED", once: true },
    });
    const service = createMerchantConnectionService(h.serviceOptions);
    await service.begin();
    await expect(service.reconcile()).rejects.toThrow();
    const pending = sessionRecord(h.dataDir);
    expect(pending).toMatchObject({ status: "bound", binding_id: BINDING_ID, card_revision: 1 });
    expect(pending["operation_claim"]).toBeUndefined();
    const firstSummary = await service.getSummary();
    expect(firstSummary).toMatchObject({ status: "bound", stage: "publish", published: false });
    expect(firstSummary.code).toBe("CARD_PUBLISH_CONTROL_UNVERIFIED");
    expect(firstSummary.detail).toBe("");
    expect(JSON.stringify(firstSummary)).not.toContain("OPENING_CONTROL_UNVERIFIED");
    expect(isAwaitingActivationCode(firstSummary.code)).toBe(true);
    const resumed = createMerchantConnectionService(h.serviceOptions);
    expect((await resumed.reconcile()).status).toBe("published");
    expect(h.catalog.counts).toMatchObject({ binds: 1, publications: 1, activations: 2 });
  });

  it("首次公开管理权查询中断时，同一服务下一次协调用原请求自动恢复且只公开一次", async () => {
    const h = await makeHarness({
      failPublishWith: { status: 403, code: "OPENING_CONTROL_UNVERIFIED", once: true },
    });
    const service = createMerchantConnectionService(h.serviceOptions);
    await service.begin();
    await expect(service.reconcile()).rejects.toMatchObject({ code: "CARD_PUBLISH_CONTROL_UNVERIFIED" });
    expect((await service.getSummary()).code).toBe("CARD_PUBLISH_CONTROL_UNVERIFIED");
    expect((await service.reconcile()).status).toBe("published");
    expect((await service.getSummary()).status).toBe("published");
    expect(h.catalog.counts).toMatchObject({ binds: 1, publications: 1, activations: 2 });
  });

  it("等待激活只接受明确可重试码，普通拒绝、失权与未知结果停止等待", () => {
    expect(isAwaitingActivationCode(null)).toBe(true);
    expect(isAwaitingActivationCode("CATALOG_RUNTIME_NOT_READY")).toBe(true);
    expect(isAwaitingActivationCode("CARD_PUBLISH_CONTROL_UNVERIFIED")).toBe(true);
    for (const code of [
      "CARD_PUBLISH_REJECTED",
      "CARD_PUBLISH_INVALID",
      "CONNECTION_OPERATION_UNKNOWN",
      "CONNECT_STEP_FAILED",
      "PAIRING_COMMUNICATION_FAILED",
      "OPENING_CONTROL_UNVERIFIED",
    ])
      expect(isAwaitingActivationCode(code)).toBe(false);
  });

  it.each([403, 409, 503] as const)("普通拒绝或不确定回复 %s 不得放开未知操作", async status => {
    const h = await makeHarness({
      failPublishWith: { status, code: status === 403 ? "OTHER_DENIAL" : "OPENING_CONTROL_UNVERIFIED", once: status !== 409 },
    });
    const service = createMerchantConnectionService(h.serviceOptions);
    await service.begin();
    await expect(service.reconcile()).rejects.toThrow();
    expect(sessionRecord(h.dataDir)).toMatchObject({ status: "bound", operation_claim: { state: "unknown" } });
    const refused = await service.getSummary();
    expect(refused.code).toBe(status === 503 ? "PAIRING_COMMUNICATION_FAILED" : "CARD_PUBLISH_REJECTED");
    expect(isAwaitingActivationCode(refused.code)).toBe(false);
    // The existing CAS path may have retried a changed revision once.
    const attempts = h.catalog.counts.activations;
    await expect(service.reconcile()).rejects.toThrow();
    expect(h.catalog.counts.activations).toBe(attempts);
  });

  it("首配级联：bind 成功后发布阶段 403 → CARD_PUBLISH_REJECTED + stage=publish（A20/D1）", async () => {
    const harness = await makeHarness({
      pollsBeforeAuthorized: 1,
      failPublishWith: { status: 403, code: "permission_denied" },
    });
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    await service.reconcile(); // pending
    nowMs += 6_000;
    // 同一趟级联：preparing→authorized（bind 成功）→bound（publish 403）。
    // 失败必须归类为发布阶段，而非级联起点的 authorized（D1 回归）。
    await expect(service.reconcile()).rejects.toThrow();
    const summary = await service.getSummary();
    expect(summary.status).toBe("bound");
    expect(summary.stage).toBe("publish");
    expect(summary.code).toBe("CARD_PUBLISH_REJECTED");
    expect(summary.bindingId).toBe(BINDING_ID);
    expect(summary.detail).toBe("");
    expect(JSON.stringify(summary)).not.toContain("permission_denied");
    expect(harness.catalog.counts.binds).toBe(1);
    // 会话已持久化为 bound：续办不再重新 bind。
    const before = harness.catalog.counts.binds;
    await expect(service.reconcile()).rejects.toThrow();
    expect(harness.catalog.counts.binds).toBe(before);
  });

  it("发布声明不完整 → CARD_PUBLISH_INVALID；未知异常 → CONNECT_STEP_FAILED 且不反射（A20）", async () => {
    const harness = await makeHarness({ pollsBeforeAuthorized: 1, publishReceiptInvalid: true });
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      beforePublish: async () => { throw new Error("A20_UNKNOWN_BOOM_MUST_NOT_LEAK"); },
      now: () => new Date(nowMs),
    });
    await service.begin();
    await service.reconcile();
    nowMs += 6_000;
    await expect(service.reconcile()).rejects.toThrow();
    const summary = await service.getSummary();
    expect(summary.status).toBe("bound");
    expect(summary.stage).toBe("publish");
    expect(summary.code).toBe("CONNECT_STEP_FAILED");
    expect(JSON.stringify(summary)).not.toContain("A20_UNKNOWN_BOOM_MUST_NOT_LEAK");
  });

  it("bind 已到达但签名声明验真失败：阶段码 BIND_CLAIM_INVALID，绝不透出失配字段原文", async () => {
    const harness = await makeHarness({
      pollsBeforeAuthorized: 1,
      tamperBindClaims: (claims) => ({ ...claims, card_url: "https://catalog.example/v1/agents/x/agent-card.json" }),
    });
    let nowMs = Date.now();
    const service = createMerchantConnectionService({
      ...harness.serviceOptions,
      now: () => new Date(nowMs),
    });
    await service.begin();
    await service.reconcile(); // pending
    nowMs += 6_000;
    await expect(service.reconcile()).rejects.toThrow();
    const summary = await service.getSummary();
    expect(summary.status).toBe("authorized");
    expect(summary.code).toBe("BIND_CLAIM_CARD_URL_MISMATCH");
    expect(JSON.stringify(summary)).not.toContain("catalog.example");
  });

  it("过期提示粘性：expired 不回落 idle，重新 begin 后被新配对取代", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    await service.reconcile(); // 走完 published
    harness.catalog.counts.binds = 0;
    rewriteSessions(harness.dataDir, (session) => ({
      ...session,
      status: "authorized",
      binding_id: undefined,
      binding_version: undefined,
      binding_expires_at: undefined,
      expires_at: new Date(Date.now() - 1_000).toISOString(),
    }));
    const expired = await service.reconcile();
    expect(expired.status).toBe("expired");
    expect(expired.code).toBe("PAIRING_WINDOW_EXPIRED");
    // 粘性：随后的 getSummary 不回落 idle，持续给可重试提示。
    for (let round = 0; round < 2; round += 1) {
      const sticky = await service.getSummary();
      expect(sticky.status).toBe("expired");
      expect(sticky.code).toBe("PAIRING_WINDOW_EXPIRED");
    }
    expect(harness.catalog.counts.binds).toBe(0);
    // 重新 begin：新配对会话取代过期提示。
    const restarted = await service.begin();
    expect(["preparing", "awaiting_confirmation"]).toContain(restarted.status);
    expect((await service.getSummary()).code).toBeNull();
  });

  it("跨进程：另一进程新建健康会话后，过期提示不再遗留（A20/D5）", async () => {
    const harness = await makeHarness();
    const first = createMerchantConnectionService(harness.serviceOptions);
    await first.begin();
    await first.reconcile(); // published
    harness.catalog.counts.binds = 0;
    rewriteSessions(harness.dataDir, (session) => ({
      ...session,
      status: "authorized",
      binding_id: undefined,
      binding_version: undefined,
      binding_expires_at: undefined,
      expires_at: new Date(Date.now() - 1_000).toISOString(),
    }));
    const expired = await first.getSummary();
    expect(expired.code).toBe("PAIRING_WINDOW_EXPIRED");
    // 模拟另一进程 begin 新建会话（写盘），随后原进程 getSummary 不得再贴过期码。
    const second = createMerchantConnectionService(harness.serviceOptions);
    await second.begin();
    const stale = await first.getSummary();
    // preparing 在摘要里投影为 awaiting_confirmation；关键是过期码已清。
    expect(stale.status).toBe("awaiting_confirmation");
    expect(stale.code).toBeNull();
  });

  it("僵尸 claim：authorized 带 unknown bind claim 且授权窗口过期，reconcile 清 claim 后 begin 可重新配对", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    await service.reconcile(); // published
    harness.catalog.counts.binds = 0;
    // 复现「bind 副作用悬而未决（如 Catalog 409）后 grant 窗口过期」的现场：
    // session 停在 authorized，挂着 stage=bind 的 unknown operation_claim。
    rewriteSessions(harness.dataDir, (session) => ({
      ...session,
      status: "authorized",
      binding_id: undefined,
      binding_version: undefined,
      binding_expires_at: undefined,
      expires_at: new Date(Date.now() - 1_000).toISOString(),
      operation_claim: {
        token: "zombie-claim",
        stage: "bind",
        state: "unknown",
        expires_at: new Date(Date.now() - 1_000).toISOString(),
      },
    }));
    const expired = await service.reconcile();
    expect(expired.status).toBe("expired");
    expect(expired.code).toBe("PAIRING_WINDOW_EXPIRED");
    // 标 expired 的同时 claim 被持久化清除，不再留僵尸。
    const store = JSON.parse(
      readFileSync(path.join(harness.dataDir, "merchant-enrollments.json"), "utf8"),
    ) as { sessions: Array<Record<string, unknown>> };
    expect(store.sessions.every((s) => s["operation_claim"] === undefined)).toBe(true);
    // begin 不再被未决副作用检查挡住：直接进入新配对会话。
    const restarted = await service.begin();
    expect(["preparing", "awaiting_confirmation"]).toContain(restarted.status);
    expect((await service.getSummary()).code).toBeNull();
  });

  it("僵尸 claim 存量自愈：expired 会话残留 claim 时 reconcile 清除，begin 直接可重新配对", async () => {
    const harness = await makeHarness();
    const service = createMerchantConnectionService(harness.serviceOptions);
    await service.begin();
    await service.reconcile(); // published
    harness.catalog.counts.binds = 0;
    // 历史版本标记 expired 时未清 claim 的存量数据形态。
    rewriteSessions(harness.dataDir, (session) => ({
      ...session,
      status: "expired",
      binding_id: undefined,
      binding_version: undefined,
      binding_expires_at: undefined,
      expires_at: new Date(Date.now() - 1_000).toISOString(),
      operation_claim: {
        token: "zombie-claim",
        stage: "bind",
        state: "unknown",
        expires_at: new Date(Date.now() - 1_000).toISOString(),
      },
    }));
    // 路径一：reconcile 走 latestExpiredSession 分支，持久化清掉存量僵尸。
    const summary = await service.reconcile();
    expect(summary.status).toBe("expired");
    expect(summary.code).toBe("PAIRING_WINDOW_EXPIRED");
    const store = JSON.parse(
      readFileSync(path.join(harness.dataDir, "merchant-enrollments.json"), "utf8"),
    ) as { sessions: Array<Record<string, unknown>> };
    expect(store.sessions.every((s) => s["operation_claim"] === undefined)).toBe(true);
    // 路径二（不经 reconcile）：begin 的未决副作用检查跳过 expired 会话。
    rewriteSessions(harness.dataDir, (session) => ({
      ...session,
      operation_claim: {
        token: "zombie-claim",
        stage: "bind",
        state: "unknown",
        expires_at: new Date(Date.now() - 1_000).toISOString(),
      },
    }));
    const restarted = await service.begin();
    expect(["preparing", "awaiting_confirmation"]).toContain(restarted.status);
  });
});
