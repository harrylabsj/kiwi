/**
 * §4.6 Runtime 侧 Catalog 客户端（catalog-client.ts）。
 *
 * 覆盖验收要点（§8 runtime 行）：
 *   - 绑定请求：JWS 覆盖字段完整（agent_id/key_id/key_thumbprint/runtime_origin/
 *     a2a_endpoint/generation/service_epoch）+ 每次请求 nonce 唯一；
 *   - 匿名确认轮询：绝不带任何凭据；未确认 → CONFIRMATION_TIMEOUT（不放行发布）；
 *   - 名片构造：url 与全部 supportedInterfaces[].url 必须在自身 origin 内、
 *     至少一项等于绑定的 a2a_endpoint——**发出前**自查（fetch 不得被调用）；
 *   - 本地产物用 contracts/*.0.1.2 schema 自检（结构与契约锁一致）；
 *   - 目录不可达 → CATALOG_UNREACHABLE（由调用方标 pending_publication）；
 *   - CAS 409 → 匿名重读 + 重试一次；仍 409 → CONFLICT 报人工；
 *   - card_digest = 发布方计算的 JCS sha256。
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";

import { generateA2aSigningIdentity, toJwsSigningIdentity } from "../src/a2a/signing-key.js";
import {
  CatalogClient,
  CatalogClientError,
  assertCardWithinOrigin,
  runtimePublicKey,
  type RuntimeSigningIdentity,
} from "../src/cloud/catalog-client.js";
import { validateCloudContract } from "../src/contracts/cloud-contracts.js";
import { canonicalize } from "../src/negotiation/jcs.js";
import { buildBindingClaims, type BindingClaims } from "../src/trust/binding/claims.js";
import { verifyCompactJws, signCompactJws } from "../src/trust/identity/jws.js";
import { jwkThumbprint } from "../src/trust/binding/thumbprint.js";
import type { JsonWebKey } from "../src/trust/identity/jwk.js";
import type { AgentCard } from "../src/discovery/agent-card/types.js";

const ORIGIN = "https://merchant-demo.example";
const A2A = `${ORIGIN}/a2a`;
const CATALOG = "https://catalog.example";
const AGENT = "cagt_demo";

const issuerPair = generateKeyPairSync("ed25519");
const issuerJwk = issuerPair.publicKey.export({ format: "jwk" }) as JsonWebKey;
const issuerThumb = jwkThumbprint(issuerJwk);
const issuerIdentity = {
  keyid: "catalog_demo",
  algorithm: "ed25519" as const,
  privateKey: issuerPair.privateKey,
};

function identity(): RuntimeSigningIdentity {
  const a2a = generateA2aSigningIdentity(ORIGIN);
  return { signingIdentity: toJwsSigningIdentity(a2a), keyId: a2a.keyid };
}

interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function mockFetch(handler: (call: FetchCall) => { status: number; json?: unknown }): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (
    url: string | URL,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) => {
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        String(v),
      ]),
    );
    const call: FetchCall = {
      url: String(url),
      method: String(init?.method ?? "GET"),
      headers,
      ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) as unknown } : {}),
    };
    calls.push(call);
    const result = call.url.endsWith("/v1/issuer-keys")
      ? {
          status: 200,
          json: {
            issuer: "catalog_demo",
            keys: [
              { kid: "catalog_demo", state: "ACTIVE", jwk: issuerJwk, thumbprint: issuerThumb },
            ],
          },
        }
      : handler(call);
    return new Response(result.json === undefined ? "" : JSON.stringify(result.json), {
      status: result.status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function bindingDocument(id: RuntimeSigningIdentity, overrides: Partial<BindingClaims> = {}) {
  const { keyThumbprint } = runtimePublicKey(id);
  const claims = buildBindingClaims({
    bindingId: "binding_demo",
    bindingVersion: 1,
    merchantId: "merchant_demo",
    agentId: AGENT,
    workloadRef: "workload_demo",
    runtimeOrigin: ORIGIN,
    a2aEndpoint: A2A,
    cardUrl: `${CATALOG}/v1/agents/${AGENT}/agent-card.json`,
    keyId: id.keyId,
    keyThumbprint,
    serviceEpoch: 1,
    issuedAt: new Date().toISOString(),
    ttlSeconds: 900,
    issuer: "catalog_demo",
    ...overrides,
  });
  return {
    claims,
    claims_jws: signCompactJws(claims as unknown as Record<string, unknown>, issuerIdentity),
    issuer_kid: "catalog_demo",
    issuer_thumbprint: issuerThumb,
    governance: { publication_state: "ACTIVE" },
    card_revision: 3,
    card_etag: '"etag-3"',
  };
}

function validCard(): AgentCard {
  return {
    name: "Kiwi A2A Merchant",
    description: "Kiwi A2A node",
    provider: { organization: "Kiwi" },
    version: "1.0.0",
    url: ORIGIN,
    supportedInterfaces: [{ url: A2A, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    skills: [],
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
  };
}

function decodeJwsPayload(jws: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jws.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

describe("requestBinding", () => {
  it("body 符合 0.1.2 契约；JWS 覆盖七个字段 + nonce，签名可验", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({
      status: 200,
      json: { binding_request_id: "breq_1" },
    }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const result = await client.requestBinding(
      { agentId: AGENT, runtimeOrigin: ORIGIN, a2aEndpoint: A2A, generation: 1, serviceEpoch: 7 },
      id,
    );

    expect(result.bindingRequestId).toBe("breq_1");
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toBe(`${CATALOG}/v1/agents/${AGENT}/runtime-bindings`);

    // 本地产物结构自检（contracts/runtime-binding/0.1.2/binding-request.schema.json）。
    expect(validateCloudContract("runtime-binding-request", call.body)).toEqual([]);
    const binding = (call.body as { binding: Record<string, unknown> }).binding;
    expect(binding["runtime_origin"]).toBe(ORIGIN);
    expect(binding["a2a_endpoint"]).toBe(A2A);
    expect(binding["generation"]).toBe(1);
    expect(binding["service_epoch"]).toBe(7);
    expect(binding["key_id"]).toBe(id.keyId);
    expect((binding["key_jwk"] as { kty: string }).kty).toBe("OKP");

    // JWS 覆盖字段完整 + issued_at（catalog 300s 时钟窗强制）+ 签名真实可验（Ed25519）。
    const jws = call.headers["x-kiwi-binding-jws"]!;
    const { keyJwk, keyThumbprint } = runtimePublicKey(id);
    const verified = verifyCompactJws(jws, keyJwk);
    expect(verified.alg).toBe("EdDSA");
    const payload = JSON.parse(verified.payload.toString("utf8")) as Record<string, unknown>;
    expect(payload).toMatchObject({
      agent_id: AGENT,
      key_id: id.keyId,
      key_thumbprint: keyThumbprint,
      runtime_origin: ORIGIN,
      a2a_endpoint: A2A,
      generation: 1,
      service_epoch: 7,
      nonce: result.nonce,
    });
    expect(typeof payload["issued_at"]).toBe("string");
    expect(Number.isNaN(Date.parse(String(payload["issued_at"])))).toBe(false);
    expect(Object.keys(payload).sort()).toEqual([
      "a2a_endpoint",
      "agent_id",
      "generation",
      "issued_at",
      "key_id",
      "key_thumbprint",
      "nonce",
      "runtime_origin",
      "service_epoch",
    ]);
  });

  it("每次请求生成新 nonce（客户端绝不复用）", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, json: {} }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    for (let i = 0; i < 3; i++) {
      await client.requestBinding(
        { agentId: AGENT, runtimeOrigin: ORIGIN, a2aEndpoint: A2A, generation: 1, serviceEpoch: 1 },
        id,
      );
    }
    const nonces = calls.map(
      (call) => decodeJwsPayload(call.headers["x-kiwi-binding-jws"]!)["nonce"],
    );
    expect(new Set(nonces).size).toBe(3);
  });

  it("runtime_origin 不从别处推导：非 https / 跨域端点直接拒绝（不发出请求）", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, json: {} }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.requestBinding(
        {
          agentId: AGENT,
          runtimeOrigin: "http://merchant.example",
          a2aEndpoint: A2A,
          generation: 1,
          serviceEpoch: 1,
        },
        id,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      client.requestBinding(
        {
          agentId: AGENT,
          runtimeOrigin: ORIGIN,
          a2aEndpoint: "https://other.example/a2a",
          generation: 1,
          serviceEpoch: 1,
        },
        id,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(calls).toHaveLength(0);
  });
});

describe("awaitBindingConfirmation（匿名轮询）", () => {
  it("确认后返回绑定；匿名读不带任何凭据", async () => {
    const id = identity();
    const { keyThumbprint } = runtimePublicKey(id);
    let gets = 0;
    const { fetchImpl, calls } = mockFetch(() => {
      gets += 1;
      // 前两次：未确认（404）；第三次：确认后的公开绑定。
      return gets < 3 ? { status: 404 } : { status: 200, json: bindingDocument(id) };
    });
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const binding = await client.awaitBindingConfirmation({
      agentId: AGENT,
      runtimeOrigin: ORIGIN,
      keyThumbprint,
      pollIntervalMs: 1,
      timeoutMs: 1_000,
    });
    expect(binding.bindingId).toBe("binding_demo");
    expect(binding.cardRevision).toBe(3);
    for (const call of calls) {
      expect(call.method).toBe("GET");
      expect(call.headers["authorization"]).toBeUndefined();
      expect(call.headers["x-kiwi-binding-jws"]).toBeUndefined();
      expect(call.headers["cookie"]).toBeUndefined();
    }
  });

  it("未确认 → CONFIRMATION_TIMEOUT（不是失败，不放行发布）", async () => {
    const id = identity();
    const { keyThumbprint } = runtimePublicKey(id);
    const { fetchImpl } = mockFetch(() => ({ status: 404 }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.awaitBindingConfirmation({
        agentId: AGENT,
        runtimeOrigin: ORIGIN,
        keyThumbprint,
        pollIntervalMs: 1,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_TIMEOUT" });
  });

  it("公开读到的绑定与本实例不一致 → 继续等，最终超时并带上观测信息", async () => {
    const id = identity();
    const other = identity();
    const { keyThumbprint } = runtimePublicKey(id);
    const { fetchImpl } = mockFetch(() => ({ status: 200, json: bindingDocument(other) }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.awaitBindingConfirmation({
        agentId: AGENT,
        runtimeOrigin: ORIGIN,
        keyThumbprint,
        pollIntervalMs: 1,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ code: "CONFIRMATION_TIMEOUT" });
  });

  it("403（绑定已存在但文档暂不可读，首发布前窗口）→ 区分于 404，继续等并在超时信息里如实带上", async () => {
    const id = identity();
    const { keyThumbprint } = runtimePublicKey(id);
    const { fetchImpl } = mockFetch(() => ({
      status: 403,
      json: { ok: false, error: "agent is not publishable: no published card for this agent" },
    }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const err = await client
      .awaitBindingConfirmation({
        agentId: AGENT,
        runtimeOrigin: ORIGIN,
        keyThumbprint,
        pollIntervalMs: 1,
        timeoutMs: 20,
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "CONFIRMATION_TIMEOUT" });
    expect((err as Error).message).toContain("403");
  });

  it("fetchPublicBinding：403 → BINDING_UNREADABLE（区别于 404 的 null）", async () => {
    const { fetchImpl } = mockFetch(() => ({ status: 403, json: { ok: false, error: "x" } }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(client.fetchPublicBinding(AGENT)).rejects.toMatchObject({
      code: "BINDING_UNREADABLE",
    });
    const notFound = new CatalogClient({
      baseUrl: CATALOG,
      fetchImpl: mockFetch(() => ({ status: 404 })).fetchImpl,
    });
    await expect(notFound.fetchPublicBinding(AGENT)).resolves.toBeNull();
  });
});

describe("publishCard", () => {
  it("body 符合 0.1.2 契约；card_digest 是发布方算的 JCS sha256；JWS 覆盖 binding_id", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, json: { revision: 4 } }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const card = validCard();
    const result = await client.publishCard(
      {
        agentId: AGENT,
        bindingId: "binding_demo",
        generation: 1,
        expectedRevision: 3,
        agentCard: card,
        a2aEndpoint: A2A,
        runtimeOrigin: ORIGIN,
      },
      id,
    );

    expect(result.revision).toBe(4);
    const expectedDigest = `sha256:${createHash("sha256").update(canonicalize(card), "utf8").digest("hex")}`;
    expect(result.cardDigest).toBe(expectedDigest);

    const call = calls[0]!;
    expect(call.url).toBe(`${CATALOG}/v1/agents/${AGENT}/card-publications`);
    expect(validateCloudContract("card-publication-request", call.body)).toEqual([]);
    const publication = (call.body as { publication: Record<string, unknown> }).publication;
    expect(publication["schema_version"]).toBe("0.1.2");
    expect(publication["wire_profile"]).toBe("a2a-1.0");
    expect(publication["card_digest"]).toBe(expectedDigest);
    expect(publication["expected_revision"]).toBe(3);

    const payload = decodeJwsPayload(call.headers["x-kiwi-binding-jws"]!);
    expect(payload["binding_id"]).toBe("binding_demo");
    expect(payload["card_digest"]).toBe(expectedDigest);
    expect(payload["expected_revision"]).toBe(3);
    expect(typeof payload["nonce"]).toBe("string");
    expect(typeof payload["issued_at"]).toBe("string");
  });

  it("名片接口在自身 origin 之外 → 发出前拒绝（fetch 不被调用）", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, json: {} }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const badCard: AgentCard = {
      ...validCard(),
      supportedInterfaces: [
        { url: A2A, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        { url: "https://evil.example/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
      ],
    };
    await expect(
      client.publishCard(
        {
          agentId: AGENT,
          bindingId: "binding_demo",
          generation: 1,
          expectedRevision: 0,
          agentCard: badCard,
          a2aEndpoint: A2A,
          runtimeOrigin: ORIGIN,
        },
        id,
      ),
    ).rejects.toMatchObject({ code: "CARD_ORIGIN_VIOLATION" });
    expect(calls).toHaveLength(0);
  });

  it("没有任何接口等于绑定的 a2a_endpoint → 发出前拒绝", async () => {
    expect(() =>
      assertCardWithinOrigin(
        {
          ...validCard(),
          supportedInterfaces: [
            { url: `${ORIGIN}/other`, protocolBinding: "JSONRPC", protocolVersion: "1.0" },
          ],
        },
        ORIGIN,
        A2A,
      ),
    ).toThrowError(/a2a_endpoint/);
  });

  it("card.url 不是运行时 origin → 发出前拒绝", async () => {
    expect(() =>
      assertCardWithinOrigin({ ...validCard(), url: "https://catalog.example/card" }, ORIGIN, A2A),
    ).toThrowError(CatalogClientError);
  });

  it("目录不可达 → CATALOG_UNREACHABLE（调用方标 pending_publication，不谎报）", async () => {
    const id = identity();
    const fetchImpl = (async () => {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }) as typeof fetch;
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.publishCard(
        {
          agentId: AGENT,
          bindingId: "binding_demo",
          generation: 1,
          expectedRevision: 0,
          agentCard: validCard(),
          a2aEndpoint: A2A,
          runtimeOrigin: ORIGIN,
        },
        id,
      ),
    ).rejects.toMatchObject({ code: "CATALOG_UNREACHABLE" });
  });

  it("CAS 409 → 匿名重读最新 revision 后用新 nonce 重试一次，成功", async () => {
    const id = identity();
    let posts = 0;
    const { fetchImpl, calls } = mockFetch((call) => {
      if (call.method === "GET") return { status: 200, json: bindingDocument(id) }; // card_revision=3
      posts += 1;
      return posts === 1 ? { status: 409 } : { status: 200, json: { revision: 4 } };
    });
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const result = await client.publishCard(
      {
        agentId: AGENT,
        bindingId: "binding_demo",
        generation: 1,
        expectedRevision: 1,
        agentCard: validCard(),
        a2aEndpoint: A2A,
        runtimeOrigin: ORIGIN,
      },
      id,
    );
    expect(result.revision).toBe(4);
    const posts2 = calls.filter((call) => call.method === "POST");
    expect(posts2).toHaveLength(2);
    // 重试用了重读到的 revision 与新的 nonce。
    const second = (posts2[1]!.body as { publication: Record<string, unknown> }).publication;
    expect(second["expected_revision"]).toBe(3);
    const nonces = posts2.map(
      (call) => decodeJwsPayload(call.headers["x-kiwi-binding-jws"]!)["nonce"],
    );
    expect(new Set(nonces).size).toBe(2);
  });

  it("CAS 409 重试一次后仍 409 → CONFLICT 报人工（恰好两次 POST）", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch((call) =>
      call.method === "GET" ? { status: 200, json: bindingDocument(id) } : { status: 409 },
    );
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.publishCard(
        {
          agentId: AGENT,
          bindingId: "binding_demo",
          generation: 1,
          expectedRevision: 1,
          agentCard: validCard(),
          a2aEndpoint: A2A,
          runtimeOrigin: ORIGIN,
        },
        id,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(2);
  });
});

describe("activateCard（kiwi-catalog activate_card_publication 实际契约）", () => {
  it("body 平铺（card_revision/expected_revision/binding_id 顶层），JWS 覆盖四字段 + issued_at + nonce", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({
      status: 200,
      json: { active_revision: 4, etag: '"e4"' },
    }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const result = await client.activateCard(
      { agentId: AGENT, bindingId: "binding_demo", cardRevision: 4, expectedRevision: 3 },
      id,
    );
    expect(result.revision).toBe(4);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(`${CATALOG}/v1/agents/${AGENT}/publish`);
    // body 平铺，不是 publication 嵌套。
    expect(call.body).toEqual({
      agent_id: AGENT,
      binding_id: "binding_demo",
      card_revision: 4,
      expected_revision: 3,
    });
    const payload = decodeJwsPayload(call.headers["x-kiwi-binding-jws"]!);
    expect(payload).toMatchObject({
      agent_id: AGENT,
      binding_id: "binding_demo",
      card_revision: 4,
      expected_revision: 3,
      nonce: result.nonce,
    });
    expect(typeof payload["issued_at"]).toBe("string");
  });

  it("缺 card_revision / binding_id → INVALID_INPUT（不发出请求）", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, json: {} }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.activateCard(
        { agentId: AGENT, bindingId: "binding_demo", cardRevision: 0, expectedRevision: 0 },
        id,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      client.activateCard(
        { agentId: AGENT, bindingId: "", cardRevision: 4, expectedRevision: 3 },
        id,
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(calls).toHaveLength(0);
  });

  it("CAS 激活：409 重读重试一次后成功（重试用重读到的 revision 与新 nonce）", async () => {
    const id = identity();
    let posts = 0;
    const { fetchImpl, calls } = mockFetch((call) => {
      if (call.method === "GET") return { status: 200, json: bindingDocument(id) };
      posts += 1;
      return posts === 1 ? { status: 409 } : { status: 200, json: { active_revision: 4 } };
    });
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const result = await client.activateCard(
      { agentId: AGENT, bindingId: "binding_demo", cardRevision: 4, expectedRevision: 1 },
      id,
    );
    expect(result.revision).toBe(4);
    const postCalls = calls.filter((call) => call.method === "POST");
    expect(postCalls).toHaveLength(2);
    // card_revision（要激活的版本）在重试中不变；expected_revision 用重读到的 3。
    expect((postCalls[1]!.body as Record<string, unknown>)["card_revision"]).toBe(4);
    const payload = decodeJwsPayload(postCalls[1]!.headers["x-kiwi-binding-jws"]!);
    expect(payload["expected_revision"]).toBe(3);
    const nonces = postCalls.map(
      (call) => decodeJwsPayload(call.headers["x-kiwi-binding-jws"]!)["nonce"],
    );
    expect(new Set(nonces).size).toBe(2);
  });

  it("409 且公开文档不可读（403 窗口）→ 直接 CONFLICT 报人工（无从重读）", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch((call) =>
      call.method === "GET"
        ? { status: 403, json: { ok: false, error: "agent is not publishable" } }
        : { status: 409 },
    );
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.activateCard(
        { agentId: AGENT, bindingId: "binding_demo", cardRevision: 1, expectedRevision: 0 },
        id,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("4xx（非 409）→ REQUEST_REJECTED（重试不会变好）", async () => {
    const id = identity();
    const { fetchImpl } = mockFetch(() => ({ status: 400, json: { error: "bad" } }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.activateCard(
        { agentId: AGENT, bindingId: "binding_demo", cardRevision: 4, expectedRevision: 0 },
        id,
      ),
    ).rejects.toMatchObject({ code: "REQUEST_REJECTED" });
  });
});

it("public legacy dummy JWS is rejected, never accepted as a verified binding", async () => {
  const id = identity(),
    doc = bindingDocument(id);
  doc.claims_jws = "header.payload.sig";
  const { fetchImpl } = mockFetch(() => ({ status: 200, json: doc }));
  const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
  await expect(client.fetchPublicBinding(AGENT)).rejects.toMatchObject({
    code: "RESPONSE_INVALID",
  });
});

describe("buyer-access sync（非凭据路由状态）", () => {
  it("PUT 的 JWS 覆盖 mode/expected_revision，并解析 public_state", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({
      status: 200,
      json: {
        ok: true,
        mode: "no_share_code",
        revision: 3,
        updated_at: "2026-11-11T00:00:00Z",
        public_state: "direct",
      },
    }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const context = {
      agentId: AGENT,
      bindingId: "binding_demo",
      keyId: id.keyId,
      runtimeOrigin: ORIGIN,
      serviceEpoch: 7,
    };
    const result = await client.updateBuyerAccess(context, id, "no_share_code", 2);
    expect(result).toEqual({
      mode: "no_share_code",
      revision: 3,
      updatedAt: "2026-11-11T00:00:00Z",
      publicState: "direct",
    });
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.method).toBe("PUT");
    expect(call.url).toBe(`${CATALOG}/v1/agents/${AGENT}/buyer-access`);
    expect(call.body).toEqual({
      binding: { binding_id: "binding_demo" },
      mode: "no_share_code",
      expected_revision: 2,
    });
    const jws = call.headers["x-kiwi-binding-jws"]!;
    const { keyJwk } = runtimePublicKey(id);
    const verified = verifyCompactJws(jws, keyJwk);
    const payload = JSON.parse(verified.payload.toString("utf8")) as Record<string, unknown>;
    expect(payload).toMatchObject({
      method: "PUT",
      path: `/v1/agents/${AGENT}/buyer-access`,
      audience: "kiwi-catalog",
      catalog_agent_id: AGENT,
      binding_id: "binding_demo",
      key_id: id.keyId,
      runtime_origin: ORIGIN,
      service_epoch: 7,
    });
    expect(typeof payload["body_digest"]).toBe("string");
    expect(typeof payload["nonce"]).toBe("string");
  });

  it("GET 解析旧目录的 null mode / revision 0", async () => {
    const id = identity();
    const { fetchImpl, calls } = mockFetch(() => ({
      status: 200,
      json: { ok: true, mode: null, revision: 0, updated_at: null, public_state: "unknown" },
    }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const result = await client.readBuyerAccess(
      {
        agentId: AGENT,
        bindingId: "binding_demo",
        keyId: id.keyId,
        runtimeOrigin: ORIGIN,
        serviceEpoch: 7,
      },
      id,
    );
    expect(result).toEqual({
      mode: null,
      revision: 0,
      updatedAt: null,
      publicState: "unknown",
    });
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url).toBe(`${CATALOG}/v1/agents/${AGENT}/buyer-access`);
  });

  it("409 → CONFLICT（调用方重读后决定是否重试）", async () => {
    const id = identity();
    const { fetchImpl } = mockFetch(() => ({ status: 409, json: { ok: false } }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(
      client.updateBuyerAccess(
        {
          agentId: AGENT,
          bindingId: "binding_demo",
          keyId: id.keyId,
          runtimeOrigin: ORIGIN,
          serviceEpoch: 7,
        },
        id,
        "share_code",
        1,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

it("首次开店签名绑定应用、原店和名片版本，普通接入仍使用原版本", async () => {
  const runtimeOrigin = "https://small-shop.app.workbuddy.host";
  const id = identity(),
    mock = mockFetch(() => ({
      status: 200,
      json: {
        enrollment_id: "enr_test",
        device_code: "x".repeat(43),
        user_code: "test",
        verification_uri: "/portal/connect/enr_test",
        expires_at: new Date(Date.now() + 60000).toISOString(),
        interval: 5,
      },
    }));
  const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl: mock.fetchImpl });
  const input = {
    runtimeOrigin,
    a2aEndpoint: runtimeOrigin + "/a2a",
    generation: 1,
    serviceEpoch: 1,
    publicPreview: { name: "新店" },
    publicProfileRevision: 1,
  };
  const digest = (value: unknown) =>
    "sha256:" + createHash("sha256").update(canonicalize(value)).digest("hex");
  const { keyThumbprint, keyJwk } = runtimePublicKey(id);
  for (const appId of ["app-original", "app-another", undefined]) {
    await client.createDeviceEnrollment({ ...input, openingAppId: appId }, id);
    const call = mock.calls.at(-1)!;
    const proof = verifyCompactJws(call.headers["x-kiwi-binding-jws"]!, keyJwk);
    const signed = JSON.parse(proof.payload.toString("utf8"));
    expect(signed.body_digest).toBe(digest(call.body));
    expect(call.body).toMatchObject({
      public_profile_revision: appId
        ? digest({
            purpose: "kiwi.workbuddy-opening-profile.v1",
            app_id: appId,
            runtime_origin: runtimeOrigin,
            key_thumbprint: keyThumbprint,
            generation: 1,
            service_epoch: 1,
            card_digest: digest(input.publicPreview),
          })
        : 1,
    });
    expect(JSON.stringify(call.body)).not.toMatch(/app-original|app-another|openingAppId/);
  }
  const before = mock.calls.length;
  for (const change of [
    { openingAppId: "app/other" },
    { openingAppId: "" },
    { publicProfileRevision: 2 },
    { runtimeOrigin: ORIGIN, a2aEndpoint: A2A },
  ]) {
    await expect(
      client.createDeviceEnrollment({ ...input, openingAppId: "app", ...change }, id),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  expect(mock.calls).toHaveLength(before);
});

it("公开名称核对只读指定名片，完整内容与原授权不一致时不采信", async () => {
  const card=validCard();
  const expected="sha256:"+createHash("sha256").update(canonicalize(card as unknown as Record<string,unknown>)).digest("hex");
  let result:unknown=card;
  const client=new CatalogClient({baseUrl:CATALOG,fetchImpl:async(url,init)=>{
    expect(String(url)).toBe(CATALOG+"/v1/agents/"+AGENT+"/agent-card.json");
    expect(init?.method).toBe("GET");
    const headers=new Headers(init?.headers);
    for(const key of ["authorization","x-share-code","cookie","x-kiwi-binding-jws"])expect(headers.get(key)).toBeNull();
    return Response.json(result);
  }});
  expect((await client.readPublishedCard(AGENT,expected))?.name).toBe(card.name);
  result={...card,name:"replacement"};
  expect(await client.readPublishedCard(AGENT,expected)).toBeNull();
  result={...card,unknown_field:"no"};
  expect(await client.readPublishedCard(AGENT,expected)).toBeNull();
});

it("开店结果只查询本设备原申请，拒绝旧回执、含额外字段和未经支持的结果", async () => {
  const id = identity();
  const origin = "https://sample.app.workbuddy.host";
  const input = { runtimeOrigin: origin, a2aEndpoint: origin + "/a2a", generation: 1, serviceEpoch: 7,
    publicPreview: { name: "new store" }, publicProfileRevision: 1, openingAppId: "original" };
  const device = "a".repeat(48);
  let prior: unknown;
  let variant = "canceled";
  const { fetchImpl, calls } = mockFetch(({ url, headers, body }) => {
    expect(url).toBe(CATALOG + "/v1/enrollments/device/opening-status");
    expect(body).toEqual({enrollment_id:"enr_test"});
    const fields = decodeJwsPayload(headers["x-kiwi-binding-jws"]!);
    expect(fields).toMatchObject({ path: "/v1/enrollments/device/opening-status", enrollment_id:"enr_test",
      public_profile_revision: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    expect(JSON.stringify(fields)).not.toContain(device);
    const reply = { request_nonce: variant === "stale" ? prior : fields.nonce,
      opening_status: ["stale","extra"].includes(variant) ? "canceled" : variant,
      ...(variant === "extra" ? {grant:"not-a-grant"} : {}) };
    prior = fields.nonce;
    return {status:200, json:reply};
  });
  const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
  for (variant of ["canceled", "stale", "extra", "published", "pending"]) {
    expect(await client.readOpeningDecision("enr_test", device, input, id))
      .toBe(["canceled", "pending"].includes(variant) ? variant : "unverified");
  }
  expect(calls).toHaveLength(5);
});

describe("readStoreOpeningInstallation（升级交叉核对只读投影）", () => {
  const installation = {
    app_id: "wbapp_demo",
    runtime_origin: "https://shop.app.workbuddy.host",
    deployment_id: "dep_1",
    generation: 2,
    service_epoch: 1,
    artifact_digest: "sha256:" + "a".repeat(64),
  };
  const deploymentRef = "sha256:" + "b".repeat(64);

  it("返回已发布安装回执的只读字段，cookie 仅经请求头发送", async () => {
    const { fetchImpl, calls } = mockFetch(({ url, method, headers }) => {
      expect(url).toBe(CATALOG + "/v1/accounts/store-openings/current");
      expect(method).toBe("GET");
      expect(headers.cookie).toBe("catalog_session=owner");
      expect(headers["x-kiwi-binding-jws"]).toBeUndefined();
      return {
        status: 200,
        json: { status: "published", deployment_ref: deploymentRef, installation, signature: "hidden" },
      };
    });
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    const view = await client.readStoreOpeningInstallation("catalog_session=owner");
    expect(view).toEqual({ status: "published", deploymentRef, installation });
    expect(JSON.stringify(view)).not.toContain("hidden");
    expect(calls).toHaveLength(1);
  });

  it("未发布时只回状态；原单不存在返回 null；可指定申请编号", async () => {
    const { fetchImpl } = mockFetch(({ url }) =>
      url.endsWith("/missing")
        ? { status: 404 }
        : { status: 200, json: { status: "awaiting_consent" } });
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    expect(await client.readStoreOpeningInstallation("cookie")).toEqual({ status: "awaiting_consent" });
    expect(await client.readStoreOpeningInstallation("cookie", "missing")).toBeNull();
  });

  it("投影缺半或字段非法时拒绝，不替调用方猜测", async () => {
    for (const json of [
      { status: "published", deployment_ref: deploymentRef },
      { status: "published", installation },
      { status: "published", deployment_ref: "not-a-digest", installation },
      { status: "published", deployment_ref: deploymentRef, installation: { ...installation, app_id: "bad id" } },
      { status: "published", deployment_ref: deploymentRef, installation: { ...installation, generation: 0 } },
    ]) {
      const { fetchImpl } = mockFetch(() => ({ status: 200, json }));
      const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
      await expect(client.readStoreOpeningInstallation("cookie")).rejects.toThrowError(CatalogClientError);
    }
  });

  it("cookie 或申请编号非法时拒绝且不发请求", async () => {
    const { fetchImpl, calls } = mockFetch(() => ({ status: 200, json: {} }));
    const client = new CatalogClient({ baseUrl: CATALOG, fetchImpl });
    await expect(client.readStoreOpeningInstallation("bad\r\ncookie")).rejects.toThrowError(CatalogClientError);
    await expect(client.readStoreOpeningInstallation("cookie", "../escape")).rejects.toThrowError(CatalogClientError);
    expect(calls).toHaveLength(0);
  });
});
