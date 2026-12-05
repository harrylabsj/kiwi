/**
 * KTH 端到端测试（完成定义 #20：Agreement → Handoff → external destination；
 * #21：Negotiation-to-Handoff Rate 可观测）。
 *
 * 全链路（完全离线）：
 *   Buyer 任务 → negotiate_buyer_task（catalog 发现 + A2A 磋商）→
 *   selected_nonbinding（agreement 快照落任务记录）→ handoff_agreement
 *   （autopilot 审批直通 → executeHandoff）→ delivered（external checkout
 *   URL 目的地）→ launch（LAUNCHED，不证明页面加载）→ local_callback
 *   证据 → OPENED_CONFIRMED。
 *
 * 断言：Ledger 事件序列（created→ready→consumed→delivered）、三副作用
 * 全 false、无订单/支付/库存事件、terms_digest 一致性、无证据永不确认、
 * 指标可观测（agreement_to_handoff_rate=1、launch/opened 率）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { FakeCommerceConnector, fakeConnectorProduct } from "../src/agent/connector/fake-connector.js";
import { BuyerTaskStore } from "../src/agent/buyer/task-store.js";
import { AgentKernel } from "../src/agent/kernel.js";
import { ensurePathsForDir } from "../src/agent/agent-db.js";
import { createFakeChatModels } from "../src/agent/fake-chat-model.js";
import { EnvKeyProvider, PrivateVault, VaultKeyError } from "../src/agent/memory/vault.js";
import { BuyerTaskError } from "../src/agent/buyer/types.js";
import { abandonMerchantApprovalResume, buildBuyerTools, resolveTaskAlipayCollection, type BuyerToolDeps } from "../src/agent/buyer/buyer-tools.js";
import {
  WriteApprovalCandidateStore,
  executeApprovedCandidate,
} from "../src/agent/merchant/action-candidate.js";
import {
  HandoffEventStore,
  HandoffIdempotencyStore,
  deliveryState,
  foldCandidateLifecycle,
  recordLaunch,
  recordOpenEvidence,
  validateHandoffCandidate,
  computeHandoffMetrics,
} from "../src/handoff/index.js";
import { testBuyerProfile, startTestA2aStack, type CapturedInbound } from "./helpers.js";
import { uuidv7 } from "@earendil-works/pi-ai";
import { contentDigest } from "../src/negotiation/jcs.js";
import { NegotiationApprovalStore } from "../src/a2a/server/negotiation-approvals.js";
import { createA2aOutboundSigner, generateA2aSigningIdentity } from "../src/a2a/signing-key.js";
import { OpenInquirySessionSigner, resolveOpenInquirySessionKey } from "../src/a2a/open-inquiry-session.js";
import { HttpMessageSignatureVerifier } from "../src/trust/identity/auth-verifier.js";
import * as pinnedTransport from "../src/merchant-gateway/pinned-fetch.js";
import { createFileProductSource, bindProductTableToCatalog } from "../src/cloud/product-source.js";
import { ShoppingCliCatalogSource } from "../src/discovery/catalog-source/index.js";
import { createAlipayQrView } from "../src/cloud/alipay-collection-http.js";
import { A2ANegotiator } from "../src/buyer-core/a2a-negotiator.js";
import { KiwiBuyerService } from "../src/buyer-core/service.js";
import { TaskApprovalStore } from "../src/buyer-core/store.js";
import { buildKiwiTools } from "../src/mcp/tools.js";
import type { CatalogSearchQuery } from "../src/discovery/catalog-source/types.js";
import type { ReadRequestOptions } from "../src/net/request-budget.js";

const T0 = "2026-08-05T12:00:00+08:00";
const PRINCIPAL = "buyer-agent:buyer-001";

type CallableTool = {
  name: string;
  execute: (id: string, params: Record<string, unknown>) => Promise<{
    content: { type: string; text?: string }[];
    details?: unknown;
  }>;
};

const productSource = {
  async getProduct(sku: string) {
    const prices: Record<string, { price: number; currency: string }> = {
      "sku-001": { price: 99, currency: "CNY" },
    };
    const p = prices[sku];
    if (p === undefined) throw new Error(`no product ${sku}`);
    // A659：补真实已知源事实（unit/stock/source_evidence）——联合 P2 merchant
    // handler 按源事实严格单位门报价（缺 unit → field_unsupported decline →
    // 上游无 offer，e2e-* raw 实证）。不默认未知 piece；缺字段负控在
    // merchant-source 套件保持。
    return { ...p, unit: "piece", stock: 1000, source_evidence: { system: "owned-test-fixture" } };
  },
};

/** 商家 productSource 声明成交入口的栈（merchant→buyer 直传场景）。 */
async function checkoutStack(
  checkoutUrl: string,
  opts: { capture?: CapturedInbound[] } = {},
): Promise<Awaited<ReturnType<typeof startTestA2aStack>>> {
  const stack = await startTestA2aStack({
    ...(opts.capture !== undefined ? { capture: opts.capture } : {}),
    productSource: {
      async getProduct(sku: string) {
        if (sku === "sku-001") {
          // A659：真实已知源事实（同上；缺 unit 会被源事实单位门 decline）。
          return {
            price: 99,
            currency: "CNY",
            handoff_destination: checkoutUrl,
            unit: "piece",
            stock: 1000,
            source_evidence: { system: "owned-test-fixture" },
          };
        }
        throw new Error(`no product ${sku}`);
      },
    },
  });
  stacks.push(stack);
  return stack;
}

const stacks: Awaited<ReturnType<typeof startTestA2aStack>>[] = [];
const capture: CapturedInbound[] = [];

afterEach(async () => {
  for (const s of stacks.splice(0)) await s.stop().catch(() => undefined);
  capture.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  // The buyer profile and assertions are Chinese; pin locale so CI host LANG
  // cannot silently switch the user-visible negotiation summary to English.
  vi.stubEnv("KIWI_LANG", "zh");
});

function buyerPolicyBase() {
  return {
    target_skus: [] as string[],
    quantity: 1,
    max_total_price_private: 100_000,
    acceptable_eta_latest: "2099-12-31T23:59:59+08:00",
    required_after_sales_terms: [] as string[],
    auto_negotiate: true,
    // 审查 P2：handoff 自动执行需显式授权；本套件正是验证 autopilot 全链路。
    auto_handoff: true,
    human_review_on: [] as string[],
  };
}

interface E2eHarness {
  store: BuyerTaskStore;
  getTool: (name: string) => CallableTool;
  ledger: HandoffEventStore;
  idempotency: HandoffIdempotencyStore;
  approvals: WriteApprovalCandidateStore;
  pendingHooks: Map<
    string,
    {
      readPreconditions: () => Promise<Record<string, unknown>> | Record<string, unknown>;
      execute: (args: Record<string, unknown>) => Promise<unknown>;
    }
  >;
}

function setupBuyer(
  catalog: string,
  options: {
    mode?: "autopilot" | "supervised";
    alipayCollectionAvailable?: boolean;
    outboundSigner?: BuyerToolDeps["outboundSigner"];
    storage?: Pick<E2eHarness, "store" | "ledger" | "idempotency">;
    vault?: PrivateVault;
    /**
     * A659：受控 CatalogSource fixture——只覆盖交易来源面（origin/getListing）；
     * discovery 面（searchCandidates/getCandidate）委托既有 ShoppingCliCatalog
     * 测试栈，避免结构 fixture 劫持磋商发现（A659 e2e-t7 raw 实证：
     * searchCandidates is not a function）。
     */
    catalogSourceOverride?: {
      origin: string;
      getListing: (listingId: string) => Promise<unknown>;
    };
  } = {},
): E2eHarness {
  const dir = trackedMkdtemp("kiwi-e2e-");
  const db = new DatabaseSync(":memory:");
  migrateMemorySchema(db);
  db.prepare(
    `INSERT INTO principals (principal_id, owner_id, role, locale, timezone, memory_schema_version, created_at, updated_at)
     VALUES (?, 'buyer-001', 'buyer', 'zh-CN', 'Asia/Shanghai', 3, ?, ?)`,
  ).run(PRINCIPAL, T0, T0);
  const store = options.storage?.store ?? new BuyerTaskStore({ db, principalId: PRINCIPAL, now: () => T0, vault: options.vault });
  const connector = new FakeCommerceConnector([fakeConnectorProduct()]);
  const approvals = new WriteApprovalCandidateStore({ db, principalId: PRINCIPAL, now: () => T0 });
  const ledger = options.storage?.ledger ?? new HandoffEventStore({ dir, now: () => T0 });
  const idempotency = options.storage?.idempotency ?? new HandoffIdempotencyStore({ dir, now: () => T0 });
  const mode = { value: (options.mode ?? "autopilot") as "autopilot" | "supervised" };
  const pendingHooks = new Map<
    string,
    { readPreconditions: () => Promise<Record<string, unknown>> | Record<string, unknown>; execute: (args: Record<string, unknown>) => Promise<unknown> }
  >();
  let catalogSource: BuyerToolDeps["catalogSource"];
  if (options.catalogSourceOverride !== undefined) {
    // discovery 面委托真实 ShoppingCliCatalogSource（与未注入时 negotiate
    // 的缺省路径同实现），交易来源面用受控 fixture——两条路径都不被削弱。
    const discovery = new ShoppingCliCatalogSource({ baseUrl: catalog });
    catalogSource = {
      searchCandidates: (q: CatalogSearchQuery, o?: ReadRequestOptions) => discovery.searchCandidates(q, o),
      getCandidate: (id: string, o?: ReadRequestOptions) => discovery.getCandidate(id, o),
      searchListings: async () => [],
      getListing: (id: string) => options.catalogSourceOverride!.getListing(id),
      origin: options.catalogSourceOverride.origin,
    } as unknown as BuyerToolDeps["catalogSource"];
  }
  const deps: BuyerToolDeps = {
    store,
    connector,
    profile: testBuyerProfile({ buyer_policy: { ...buyerPolicyBase(), auto_negotiate: true } }),
    approvals,
    mode: () => mode.value,
    now: () => T0,
    registerPending: (id, hooks) => pendingHooks.set(id, hooks),
    catalog,
    allowLoopback: true, // 本地 127.0.0.1 测试栈
    handoff: { ledger, idempotency },
    alipayCollectionAvailable: options.alipayCollectionAvailable,
    outboundSigner: options.outboundSigner,
    ...(catalogSource !== undefined ? { catalogSource } : {}),
  };
  const tools = buildBuyerTools(deps);
  return {
    store,
    getTool: (name) => tools.find((t) => t.name === name) as unknown as CallableTool,
    ledger,
    idempotency,
    approvals,
    pendingHooks,
  };
}

async function createReadyTask(store: BuyerTaskStore, overrides: Record<string, unknown> = {}): Promise<string> {
  const task = store.createTask({
    goal_text: "采购 sku-001 磋商",
    intent: { category: "sku-001", quantity: 2, target_unit_price: 800 },
    ...overrides,
    idempotency_key: `create:${uuidv7()}`,
  });
  store.transitionTask({
    task_id: task.task_id,
    to: "ready",
    expected_version: task.version,
    event_type: "status_changed",
    origin: "user",
    idempotency_key: `ready:${uuidv7()}`,
  });
  return task.task_id;
}

const COLLECTION_VERSION = "01890aa1-0000-7000-8000-123456789abc";
const COLLECTION_URL = `https://1.1.1.1/collect/alipay/n/o/${COLLECTION_VERSION}`;

async function seedCollection(buyer: E2eHarness, channelUrl = "https://1.1.1.1/api/a2a", expiresAt = "2026-08-05T12:30:00+08:00") {
  const taskId = await createReadyTask(buyer.store);
  const terms = {
    handoff_destination: COLLECTION_URL,
    kiwi_alipay_collection: {
      version: COLLECTION_VERSION, recipient_summary: "张***", total_minor: 1234,
      currency: "CNY", expires_at: expiresAt,
    },
  };
  for (const to of ["consulting", "negotiating", "selected_nonbinding"] as const) {
    buyer.store.transitionTask({
      task_id: taskId, origin: "model", to, event_type: "status_changed",
      expected_version: buyer.store.getTask(taskId)!.version, idempotency_key: `${taskId}:${to}`,
      ...(to === "selected_nonbinding" ? { payload: {
        negotiation_id: "n", agreement_id: "a", accepted_offer_id: "o", agreed_terms: terms,
        terms_digest: contentDigest(terms), handoff_destination: COLLECTION_URL,
        accepted_channel_url: channelUrl, merchant_identity_ref: "merchant:sample-shop",
      } } : {}),
    });
  }
  return taskId;
}

it("points the buyer to the handoff for collection-bound agreements without fetching a generic QR", async () => {
  const native = setupBuyer("", { alipayCollectionAvailable: true });
  const generic = setupBuyer("");
  const pinnedFetch = vi.fn();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(pinnedTransport, "createPinnedFetch").mockReturnValue(pinnedFetch);
  const cases = [
    { buyer: native, task_id: await seedCollection(native), status: "handoff_required", text: /handoff_agreement.*本人批准.*\/alipay/ },
    { buyer: native, task_id: await seedCollection(native, undefined, T0), status: "expired", text: /已过期/ },
    { buyer: native, task_id: await seedCollection(native, "https://1.1.1.1:8443/a2a"), status: "invalid", text: /未绑定/ },
    { buyer: generic, task_id: await seedCollection(generic), status: "authorization_denied", text: /私有显示/ },
  ];
  for (const { buyer, task_id, status, text } of cases) {
    const result = await buyer.getTool("request_collection_qr").execute("read-qr", { task_id });
    expect(result.details).toMatchObject({ status });
    expect(toolText(result)).toMatch(text);
    expect(toolText(result)).not.toContain(COLLECTION_URL);
  }
  expect(native.pendingHooks.size + generic.pendingHooks.size).toBe(0);
  expect(native.ledger.events("n")).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalled();
  expect(pinnedFetch).not.toHaveBeenCalled();
});

it("requires explicit human approval and shows only bound masked collection facts even in autopilot", async () => {
  const buyer = setupBuyer("", { alipayCollectionAvailable: true });
  const task_id = await seedCollection(buyer);
  const probe = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", probe);
  try {
    const ask = await buyer.getTool("handoff_agreement").execute("t", { task_id });
    expect(toolText(ask)).toMatch(/张\*\*\*.*CNY 12\.34/);
    expect(toolText(ask)).not.toContain(COLLECTION_URL);
    expect(probe).not.toHaveBeenCalled();
    const candidate = ask.details as { candidate_id: string; status: string };
    expect(candidate.status).toBe("pending_approval");
    expect(buyer.ledger.events("n")).toHaveLength(0);
    buyer.approvals.markApproved(candidate.candidate_id);
    const result = await executeApprovedCandidate(buyer.approvals, candidate.candidate_id, buyer.pendingHooks.get(candidate.candidate_id)!);
    expect(result.kind).toBe("executed");
    expect(probe).toHaveBeenCalledExactlyOnceWith(COLLECTION_URL, expect.objectContaining({ method: "HEAD", redirect: "manual" }));
    expect(JSON.stringify(result.kind === "executed" ? result.output : null)).not.toContain(COLLECTION_URL);
    expect(buyer.ledger.events("n").find((event) => event.event_kind === "handoff_delivered")?.destination)
      .toMatchObject({ ref: COLLECTION_URL, final_url: COLLECTION_URL });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("kernel only opens a delivered, unexpired collection bound to its selected task", async () => {
  const dir = trackedMkdtemp("kiwi-alipay-kernel-");
  const paths = ensurePathsForDir(dir);
  const reader = vi.fn(async () => {});
  let now = T0;
  const kernel = await AgentKernel.open({
    profile: testBuyerProfile(), paths, ...createFakeChatModels(), now: () => now,
    connector: new FakeCommerceConnector([fakeConnectorProduct()]), alipayCollectionReader: reader,
  });
  const buyer = setupBuyer("", { alipayCollectionAvailable: true, storage: {
    store: kernel.buyerTasks!,
    ledger: new HandoffEventStore({ dir: path.dirname(paths.db), now: () => now }),
    idempotency: new HandoffIdempotencyStore({ dir: path.dirname(paths.db), now: () => now }),
  } });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
  try {
    const expiresAt = "2026-08-05T12:30:00+08:00";
    const task_id = await seedCollection(buyer, undefined, expiresAt);
    const handoff = await buyer.getTool("handoff_agreement").execute("t", { task_id });
    const { candidate_id } = handoff.details as { candidate_id: string };
    expect(await kernel.openAlipayCollection(candidate_id, "n")).toContain("无法查看");
    expect(reader).not.toHaveBeenCalled();
    buyer.approvals.markApproved(candidate_id);
    expect((await executeApprovedCandidate(buyer.approvals, candidate_id, buyer.pendingHooks.get(candidate_id)!)).kind).toBe("executed");
    const delivered = buyer.ledger.events("n").find((event) => event.event_kind === "handoff_delivered")!;
    expect(await kernel.openAlipayCollection(delivered.handoff_id!, "wrong-negotiation")).toContain("无法查看");
    expect(reader).not.toHaveBeenCalled();
    expect(await kernel.openAlipayCollection(delivered.handoff_id!, "n")).toContain("已在本机浏览器打开");
    expect(reader).toHaveBeenCalledExactlyOnceWith({ origin: "https://1.1.1.1", totalMinor: 1234, expiresAt,
      binding: { negotiationId: "n", offerId: "o", agreementId: "a", version: COLLECTION_VERSION, termsDigest: expect.any(String) },
    });
    now = expiresAt;
    expect(await kernel.openAlipayCollection(delivered.handoff_id!, "n")).toContain("无法查看");
    expect(reader).toHaveBeenCalledTimes(1);
  } finally {
    await kernel.close();
  }
});

it("refuses native collection without private display, exact origin, current expiry or unmodified parameters", async () => {
  const capable = setupBuyer("", { alipayCollectionAvailable: true });
  const generic = setupBuyer("");
  const attempts = [
    { buyer: generic, task_id: await seedCollection(generic), params: {}, status: "authorization_denied" },
    { buyer: capable, task_id: await seedCollection(capable, "https://1.1.1.1:8443/api/a2a"), params: {}, status: "invalid" },
    { buyer: capable, task_id: await seedCollection(capable, undefined, T0), params: {}, status: "expired" },
    { buyer: capable, task_id: await seedCollection(capable), params: { display_summary_text: "substituted" }, status: "invalid_params" },
  ];
  for (const { buyer, task_id, params, status } of attempts) {
    const denied = await buyer.getTool("handoff_agreement").execute("t", { task_id, ...params });
    expect(denied.details).toEqual({ status });
  }
  expect(capable.pendingHooks.size + generic.pendingHooks.size).toBe(0);
  expect(capable.ledger.events("n")).toHaveLength(0);
});

async function startSignedAlipayStack(vault?: PrivateVault, alipayCollectionAvailable = true, useRelayIdentity = false) {
  const origin = "https://1.1.1.1";
  let approvalTime = Date.now();
  const merchantApprovals = new NegotiationApprovalStore(trackedMkdtemp("kiwi-alipay-merchant-"),
    () => new Date(approvalTime).toISOString());
  const signer = generateA2aSigningIdentity("test-independent-buyer");
  const otherSigner = generateA2aSigningIdentity("test-other-buyer");
  const relaySigner = new OpenInquirySessionSigner(signer.privateKeyPem);
  const otherRelaySigner = new OpenInquirySessionSigner(otherSigner.privateKeyPem);
  const verifier = new HttpMessageSignatureVerifier({ resolver: (keyid) => {
    if (keyid === signer.keyid) return { ...signer,
      profile: { identity: "buyer:independent-test", role: "buyer", trustLevel: "T0" } };
    if (keyid === otherSigner.keyid) return { ...otherSigner,
      profile: { identity: "buyer:other-test", role: "buyer", trustLevel: "T0" } };
    if (keyid === relaySigner.keyid || keyid === otherRelaySigner.keyid) return resolveOpenInquirySessionKey(keyid);
    return undefined;
  } });
  const collection = { enabled: true, version: COLLECTION_VERSION, recipient: "张三示例",
    qrPngBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/bj0AAAAASUVORK5CYII=" };
  const qrView = createAlipayQrView({ origin, key: Buffer.alloc(32, 42), current: () => collection })!;
  const issueQr = vi.fn(qrView.issue);
  const requests: CapturedInbound[] = [];
  let serviceState: "PAUSED" | "WITHDRAWN" | undefined;
  const stack = await startTestA2aStack({
    capture: requests,
    serviceAvailability: { check: () => serviceState === undefined ? { accepting: true }
      : { accepting: false, state: serviceState, reason: "fixture" } },
    now: () => new Date().toISOString(),
    publicMerchantOrigin: origin,
    authVerifier: { name: verifier.name, verify: (ctx) => verifier.verify({
      ...(ctx as Parameters<typeof verifier.verify>[0]), scheme: "https", headers: {
        ...(ctx as Parameters<typeof verifier.verify>[0]).headers, host: "1.1.1.1",
      },
    }) },
    productSource: { async getProduct() {
      return { price: 850, currency: "CNY", unit: "piece", stock: 1000, source_evidence: { system: "fixture" } };
    } },
    merchantPolicy: { price_floors: { "sku-001": 810 }, sku_max_discount_percent: { "sku-001": 4 } },
    negotiationApprovals: merchantApprovals,
    alipayCollection: { origin, current: () => collection, requestQr: issueQr },
  });
  stacks.push(stack);
  // Simulate an HTTPS reverse proxy locally while keeping the exact public authority
  // in the signed request, Agent Card and accepted collection link.
  const directFetch = globalThis.fetch;
  const proxyFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== origin) return directFetch(input, init);
    if (url.pathname.startsWith("/collect/alipay/")) return new Response(null, { status: 204 });
    return directFetch(`${stack.merchantUrl}${url.pathname}${url.search}`, init);
  };
  vi.stubGlobal("fetch", proxyFetch);
  vi.spyOn(pinnedTransport, "createPinnedFetch").mockImplementation(() => proxyFetch);
  const buyer = setupBuyer(stack.catalogUrl, { alipayCollectionAvailable, outboundSigner: useRelayIdentity ? relaySigner : createA2aOutboundSigner(signer), vault });
  return { buyer, merchantApprovals, requests, issueQr, collection, signer, otherSigner, relaySigner, otherRelaySigner, proxyFetch,
    negotiator: new A2ANegotiator({ signer: createA2aOutboundSigner(signer), fetchImpl: proxyFetch }),
    otherNegotiator: new A2ANegotiator({ signer: createA2aOutboundSigner(otherSigner), fetchImpl: proxyFetch }),
    setServiceState: (state: typeof serviceState) => { serviceState = state; },
    advanceApprovals: (ms: number) => { approvalTime += ms; } };
}

describe("release protocol acceptance: direct and signed relay", () => {
  it.each(["direct", "relay"] as const)("%s binds QR access to the accepted agreement and buyer", async (route) => {
    const { buyer, merchantApprovals, issueQr, signer, otherSigner, relaySigner, otherRelaySigner, proxyFetch } = await startSignedAlipayStack(undefined, true, route === "relay");
    const taskId = await createReadyTask(buyer.store, {
      intent: { category: "sku-001", quantity: 2, target_unit_price: route === "relay" ? 850 : 750 },
      constraints: { max_total_price: route === "relay" ? 1700 : 1620 },
    });
    const negotiate = buyer.getTool("negotiate_buyer_task");
    const first = toolText(await negotiate.execute("pre-accept", { task_id: taskId }));
    if (route === "direct") {
      expect(first).toContain("merchant_approval_pending");
      const pending = merchantApprovals.list("pending")[0]!;
      merchantApprovals.approve({ approval_id: pending.approval_id, approved_minor: 81_000 });
      expect(toolText(await negotiate.execute("accept", { task_id: taskId }))).toContain("selected_nonbinding");
    } else expect(first).toContain("selected_nonbinding");
    const snapshot = buyer.store.taskEvents(taskId).find(event => event.payload.agreement_id && event.payload.terms_digest)!.payload;
    const binding = { agreement_id: String(snapshot.agreement_id), negotiation_id: String(snapshot.negotiation_id),
      accepted_offer_id: String(snapshot.accepted_offer_id), terms_digest: String(snapshot.terms_digest) };
    const endpoint = "https://1.1.1.1/";
    const relayFetch = vi.fn<typeof fetch>(proxyFetch);
    const directFetch = vi.fn<typeof fetch>(proxyFetch);
    const makeNegotiator = (identity: typeof signer) => new A2ANegotiator({
      signer: createA2aOutboundSigner(identity), fetchImpl: directFetch, relayWired: route === "relay",
      ...(route === "relay" ? { merchantAccess: {
        forMerchant: async () => null,
        forEndpoint: async () => ({ sendUrlFor: (url: string) => url,
          openInquiry: { endpoint, signer: identity === signer ? relaySigner : otherRelaySigner, fetchImpl: relayFetch } }),
      } } : {}),
    });
    const requester = makeNegotiator(signer);
    expect(await requester.requestAlipayQr(endpoint, { ...binding, agreement_id: "other" })).toEqual({ status: "unavailable" });
    expect(await makeNegotiator(otherSigner).requestAlipayQr(endpoint, binding)).toEqual({ status: "unavailable" });
    expect(issueQr).not.toHaveBeenCalled();
    expect(await requester.requestAlipayQr(endpoint, binding)).toMatchObject({ status: "available", url: expect.stringContaining("/collect/alipay/qr#") });
    expect(issueQr).toHaveBeenCalledOnce();
    if (route === "relay") {
      expect(relayFetch).toHaveBeenCalled();
      expect(directFetch).not.toHaveBeenCalled();
      const denied = new A2ANegotiator({ signer: createA2aOutboundSigner(signer), fetchImpl: directFetch, relayWired: true,
        merchantAccess: { forMerchant: async () => null, forEndpoint: async () => ({ sendUrlFor: (url: string) => url, relayRequired: true }) } });
      await expect(denied.requestAlipayQr(endpoint, binding)).rejects.toMatchObject({ code: "RELAY_REQUIRED" });
      expect(directFetch).not.toHaveBeenCalled();
    } else {
      expect(directFetch).toHaveBeenCalled();
      expect(relayFetch).not.toHaveBeenCalled();
    }
  });
});


it("serves the merchant QR on request after an ordinary signed agreement without handoff", async () => {
  const { buyer, merchantApprovals, negotiator, otherNegotiator, issueQr, collection, requests, setServiceState } = await startSignedAlipayStack();
  const taskId = await createReadyTask(buyer.store, {
    intent: { category: "sku-001", quantity: 2, target_unit_price: 750 },
    constraints: { max_total_price: 1620 },
  });
  const negotiate = buyer.getTool("negotiate_buyer_task");
  expect(toolText(await negotiate.execute("neg-1", { task_id: taskId }))).toContain("merchant_approval_pending");
  const pending = merchantApprovals.list("pending")[0]!;
  const endpoint = "https://1.1.1.1/";
  expect(await negotiator.requestAlipayQr(endpoint, {
    negotiation_id: pending.negotiation_id, agreement_id: "missing", accepted_offer_id: "missing",
    terms_digest: `sha256:${"0".repeat(64)}`,
  })).toEqual({ status: "unavailable" });
  merchantApprovals.approve({ approval_id: pending.approval_id, approved_minor: 81_000 });
  expect(toolText(await negotiate.execute("neg-2", { task_id: taskId }))).toContain("selected_nonbinding");
  expect(issueQr).not.toHaveBeenCalled();
  const snapshot = buyer.store.taskEvents(taskId).find(event => event.payload.agreement_id && event.payload.terms_digest)!.payload;
  expect(snapshot.agreed_terms).not.toHaveProperty("kiwi_alipay_collection");
  const binding = {
    agreement_id: String(snapshot.agreement_id), negotiation_id: String(snapshot.negotiation_id),
    accepted_offer_id: String(snapshot.accepted_offer_id), terms_digest: String(snapshot.terms_digest),
  };
  setServiceState("WITHDRAWN");
  await expect(negotiator.requestAlipayQr(endpoint, binding)).rejects.toThrow("not accepting new inquiries");
  setServiceState("PAUSED");
  const newTask = await createReadyTask(buyer.store);
  const inboundBefore = requests.length;
  await negotiate.execute("paused-rfq", { task_id: newTask });
  expect(requests).toHaveLength(inboundBefore);
  expect(buyer.store.getTask(newTask)?.status).not.toBe("selected_nonbinding");
  expect(await otherNegotiator.requestAlipayQr(endpoint, binding)).toEqual({ status: "unavailable" });
  expect(await negotiator.requestAlipayQr(endpoint, { ...binding, agreement_id: "different" })).toEqual({ status: "unavailable" });
  expect(issueQr).not.toHaveBeenCalled();

  const store = new TaskApprovalStore({ dbPath: ":memory:" });
  try {
    const timestamp = new Date().toISOString();
    store.createTask({ task_id: "task-mcp", task_kind: "request_quotes", status: "succeeded",
      idempotency_key: "qr", created_at: timestamp, updated_at: timestamp, resumable: true, owner_hash: "owner-qr", payload: "{}" });
    store.addCandidate("task-mcp", { candidate_id: "candidate-qr", merchant_id: "merchant-qr", status: "succeeded",
      retryable: false, provenance: { a2a_endpoint: endpoint } });
    store.createAgreement({ agreement_id: "agreement-mcp", task_id: "task-mcp", created_at: timestamp,
      payload: JSON.stringify({ task_id: "task-mcp", accepted_candidate_id: "candidate-qr", merchant_agreement: binding }) });
    const service = new KiwiBuyerService({ store, negotiator, principal: "company:qr", buyerAgentId: "buyer:qr",
      sessionId: "session:qr", sessionOwner: "owner-qr", delegationPolicy: {} });
    const tools = buildKiwiTools(service, "legacy13", { collectionQr: true });
    const read = tools.find(tool => tool.name === "kiwi_get_agreement")!;
    await read.handle({ agreement_id: "agreement-mcp" });
    expect(issueQr).not.toHaveBeenCalled();
    const tool = tools.find(tool => tool.name === "kiwi_request_collection_qr")!;
    const result = await tool.handle({ agreement_id: "agreement-mcp" });
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("https://1.1.1.1/collect/alipay/qr#") });
    expect(issueQr).toHaveBeenCalledWith(binding.agreement_id);
    expect(JSON.stringify(result)).not.toContain(collection.qrPngBase64);
    const native = await buyer.getTool("request_collection_qr").execute("request-qr", { task_id: taskId });
    expect(native.details).toMatchObject({ status: "available" });
    expect(buyer.ledger.events(binding.negotiation_id)).toHaveLength(0);
    collection.enabled = false;
    expect(await service.requestAgreementAlipayQr("agreement-mcp")).toEqual({ status: "not_configured" });
  } finally { store.close(); }
});

it("resumes a signed native task after merchant approval and hands off exactly the accepted collection", async () => {
    const { buyer, merchantApprovals, requests, negotiator, collection, issueQr } = await startSignedAlipayStack();
    const task_id = await createReadyTask(buyer.store, {
      intent: { category: "sku-001", quantity: 2, target_unit_price: 750 },
      constraints: { max_total_price: 1630.01 },
    });
    const negotiate = buyer.getTool("negotiate_buyer_task");
    expect(toolText(await negotiate.execute("neg-1", { task_id }))).toContain("merchant_approval_pending");
    expect(buyer.store.getTask(task_id)?.status).toBe("ready");
    const pending = merchantApprovals.list("pending")[0]!;
    merchantApprovals.approve({ approval_id: pending.approval_id, approved_minor: 81_000, alipay_total_minor: 163_001 });
    const text = toolText(await negotiate.execute("neg-2", { task_id }));
    expect(text).toContain("selected_nonbinding");
    expect(text).toContain('"payableTotalMinor":163001');
    expect(text).toContain("支付宝应付总额（含适用费用）：1630.01 元");
    expect(buyer.store.getTask(task_id)?.status).toBe("selected_nonbinding");
    expect(requests.map((request) => request.action)).toEqual(["rfq", "counter_offer", "counter_offer", "accept_nonbinding"]);
    expect(new Set(requests.map((request) => request.envelope.negotiation_id))).toEqual(new Set([pending.negotiation_id]));
    expect(requests[1]?.envelope.message_id).not.toBe(requests[2]?.envelope.message_id);
    expect(requests[1]?.envelope.in_reply_to).toBe(requests[2]?.envelope.in_reply_to);
    expect(requests.every((request) => request.senderIdentity === "buyer:independent-test")).toBe(true);
    const handoff = await buyer.getTool("handoff_agreement").execute("t", { task_id });
    expect(toolText(handoff)).toMatch(/张\*\*\*.*CNY 1630\.01/);
    expect(handoff.details).toMatchObject({ status: "pending_approval" });
    const { candidate_id } = handoff.details as { candidate_id: string };
    buyer.approvals.markApproved(candidate_id);
    const approval = await executeApprovedCandidate(buyer.approvals, candidate_id, buyer.pendingHooks.get(candidate_id)!);
    expect(approval.kind).toBe("executed");
    const binding = resolveTaskAlipayCollection(buyer.store.taskEvents(task_id), Date.now());
    expect(binding.kind).toBe("collection");
    if (binding.kind !== "collection") throw new Error("signed collection binding missing");
    const events = buyer.ledger.events(binding.link.negotiationId);
    const delivered = events.find((event) => event.event_kind === "handoff_delivered");
    expect(delivered?.destination).toMatchObject({ ref: binding.link.url, final_url: binding.link.url });
    expect(approval).toMatchObject({ kind: "executed", output: {
      handoff_id: delivered?.handoff_id, negotiation_id: pending.negotiation_id,
      text: expect.stringContaining(`/alipay ${delivered?.handoff_id} ${pending.negotiation_id}`),
    } });
    const repeated = await buyer.getTool("handoff_agreement").execute("duplicate", { task_id });
    expect(repeated.details).toMatchObject({
      status: "already_delivered", handoff_id: delivered?.handoff_id, negotiation_id: pending.negotiation_id,
    });
    expect(toolText(repeated)).toContain(`/alipay ${delivered?.handoff_id} ${pending.negotiation_id}`);
    expect(buyer.ledger.events(binding.link.negotiationId)).toEqual(events);
    const snapshot = buyer.store.taskEvents(task_id).find(event => event.payload.agreement_id && event.payload.terms_digest)!.payload;
    expect(snapshot.agreed_terms).toHaveProperty("kiwi_alipay_collection");
    const qrBinding = {
      agreement_id: String(snapshot.agreement_id), negotiation_id: String(snapshot.negotiation_id),
      accepted_offer_id: String(snapshot.accepted_offer_id), terms_digest: String(snapshot.terms_digest),
    };
    const endpoint = "https://1.1.1.1/";
    expect(await negotiator.requestAlipayQr(endpoint, qrBinding)).toEqual({ status: "unavailable" });
    collection.version = "replacement";
    collection.recipient = "新收款方";
    expect(await negotiator.requestAlipayQr(endpoint, qrBinding)).toEqual({ status: "unavailable" });
    expect(issueQr).not.toHaveBeenCalled();
    const create = events.find((event) => event.event_kind === "handoff_candidate_created");
    expect(create?.outcome).toMatchObject({ kind: "ok", result: { candidate: {
      creates_order: false, authorizes_payment: false, reserves_inventory: false,
    } } });
});

it.each([undefined, 163_000])("resumes a signed review without a private reader (Alipay total: %s)", async (total) => {
  const { buyer, merchantApprovals, requests } = await startSignedAlipayStack(undefined, false);
  const task_id = await createReadyTask(buyer.store, {
    intent: { category: "sku-001", quantity: 2, target_unit_price: 810 }, constraints: { max_total_price: 1630 },
  });
  const negotiate = buyer.getTool("negotiate_buyer_task");
  expect(toolText(await negotiate.execute("neg-1", { task_id }))).toContain("merchant_approval_pending");
  const [pending] = merchantApprovals.list("pending");
  merchantApprovals.approve({ approval_id: pending!.approval_id, approved_minor: 81_000, alipay_total_minor: total });
  const resumed = toolText(await negotiate.execute("neg-2", { task_id }));
  expect(resumed).toContain(total === undefined ? "selected_nonbinding" : "当前买家终端不支持支付宝私有收款指引");
  expect(buyer.store.getTask(task_id)?.status).toBe(total === undefined ? "selected_nonbinding" : "ready");
  expect(requests.map((request) => request.action)).toEqual(total === undefined
    ? ["rfq", "counter_offer", "counter_offer", "accept_nonbinding"] : ["rfq", "counter_offer", "counter_offer"]);
  expect(requests.every((request) => request.envelope.negotiation_id === pending!.negotiation_id)).toBe(true);
});

it.each([
  { constraints: { max_total_price: 1620 }, single: 81_000, total: 163_000, error: "支付宝应付总额 1630.00 元超过买方预算上限", vaulted: true },
  { constraints: { max_unit_price: 900, max_total_price: 1620 }, single: 81_000, total: 163_000, error: "支付宝应付总额 1630.00 元超过买方预算上限" },
  { constraints: { max_unit_price: 810 }, single: 81_000, total: 163_000, error: "支付宝应付总额 1630.00 元超过买方预算上限" },
  { constraints: {}, single: 81_000, total: 162_001, error: "支付宝应付总额 1620.01 元超过买方还价目标合计" },
  { constraints: { max_total_price: 1620 }, single: 81_001, total: 162_002, error: "成交价 810.01 元/件超过买方预算上限" },
])("rejects a $single/$total collection before accept when constraints are $constraints", async ({ constraints, single, total, error, vaulted }) => {
  const vault = vaulted ? new PrivateVault(new EnvKeyProvider("a".repeat(64))) : undefined;
  const { buyer, merchantApprovals, requests } = await startSignedAlipayStack(vault);
  const task_id = await createReadyTask(buyer.store, {
    intent: { category: "sku-001", quantity: 2, target_unit_price: 810 }, constraints,
  });
  if (vaulted) {
    expect(buyer.store.getTask(task_id)?.constraints).toEqual({ max_total_price_vault_ref: expect.any(String) });
  }
  const negotiate = buyer.getTool("negotiate_buyer_task");
  expect(toolText(await negotiate.execute("neg-1", { task_id }))).toContain("merchant_approval_pending");
  const [pending] = merchantApprovals.list("pending");
  merchantApprovals.approve({ approval_id: pending!.approval_id, approved_minor: single, alipay_total_minor: total });
  expect(toolText(await negotiate.execute("neg-2", { task_id }))).toContain(error);
  expect(buyer.store.getTask(task_id)?.status).toBe("ready");
  expect(buyer.store.taskEvents(task_id)).toContainEqual(expect.objectContaining({
    type: "merchant_approval_resume_closed", payload: { negotiation_id: pending!.negotiation_id, reason: "quoted" },
  }));
  expect(requests.map((request) => request.action)).toEqual(["rfq", "counter_offer", "counter_offer"]);
});

it.each([
  { error: new BuyerTaskError("not_found", "fixture-internal-detail"), code: "not_found" },
  { error: new BuyerTaskError("vault_unavailable", "fixture-internal-detail"), code: "vault_unavailable" },
  { error: new VaultKeyError("fixture-internal-detail"), code: "vault_decryption_failed" },
])("fails closed without disclosing private budget errors: $code", async ({ error, code }) => {
  const { buyer, requests } = await startSignedAlipayStack();
  const task_id = await createReadyTask(buyer.store);
  vi.spyOn(buyer.store, "resolveBudget").mockImplementationOnce(() => { throw error; });
  const result = toolText(await buyer.getTool("negotiate_buyer_task").execute("neg-vault-error", { task_id }));
  expect(result).toContain(code);
  expect(result).not.toContain("fixture-internal-detail");
  expect(requests).toHaveLength(0);
});

it.each(["rejected", "expired", "abandoned"] as const)("does not keep resuming a %s review", async (disposition) => {
  const { buyer, merchantApprovals, requests, advanceApprovals } = await startSignedAlipayStack();
  const task_id = await createReadyTask(buyer.store);
  const negotiate = buyer.getTool("negotiate_buyer_task");
  expect(toolText(await negotiate.execute("neg-1", { task_id }))).toContain("merchant_approval_pending");
  const [original] = merchantApprovals.list("pending");
  expect(toolText(await negotiate.execute("neg-2", { task_id }))).toContain("merchant_approval_pending");
  expect(merchantApprovals.list()).toEqual([original]);
  if (disposition === "abandoned") {
    expect(abandonMerchantApprovalResume(buyer.store, task_id)).toBe(true);
    expect(abandonMerchantApprovalResume(buyer.store, task_id)).toBe(false);
    expect(merchantApprovals.list()).toEqual([original]);
  } else {
    if (disposition === "rejected") {
      merchantApprovals.reject({ approval_id: original!.approval_id, reason: "private test note" });
    } else {
      advanceApprovals(15 * 60_000);
    }
    const terminal = toolText(await negotiate.execute("neg-terminal", { task_id }));
    expect(terminal).toContain(`merchant_approval_${disposition}`);
    expect(terminal).toContain("未重新提交");
    expect(terminal).not.toContain("private test note");
    expect(merchantApprovals.list()).toEqual([expect.objectContaining({ approval_id: original!.approval_id, status: disposition })]);
  }
  expect(buyer.store.getTask(task_id)?.status).toBe("ready");
  const before = requests.length;
  expect(toolText(await negotiate.execute("neg-new", { task_id }))).toContain("merchant_approval_pending");
  expect(requests.slice(before).map((request) => request.action)).toEqual(["rfq", "counter_offer"]);
  expect(requests[before]?.envelope.negotiation_id).not.toBe(original!.negotiation_id);
});

/** 从 created 事件内嵌文档重建候选（kernel launchHandoff 同法）。 */
function rebuildCandidate(
  ledger: HandoffEventStore,
  negotiationId: string,
  candidateId: string,
) {
  const events = ledger.events(negotiationId);
  const created = events.find(
    (e) => e.handoff_candidate_id === candidateId && e.event_kind === "handoff_candidate_created",
  );
  if (created === undefined || created.outcome.kind !== "ok") {
    throw new Error("created event missing candidate document");
  }
  return validateHandoffCandidate(created.outcome.result?.candidate);
}

function toolText(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((c) => ("text" in c && c.text !== undefined ? c.text : "")).join("\n");
}

describe("KTH 端到端（#20、#21）", () => {
  it("Agreement → Handoff → external checkout URL：全链路 + 证据门 + 指标", async () => {
    // 外部 checkout 桩：URL 安全探测（HEAD）要求可达的 2xx 端点；商家 productSource
    // 声明其为成交入口（merchant→buyer 直传，不经 catalog、不现编）。
    const http = await import("node:http");
    const checkoutServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end();
    });
    await new Promise<void>((resolve) =>
      checkoutServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const checkoutAddr = checkoutServer.address() as { port: number };
    const checkoutUrl = `http://127.0.0.1:${checkoutAddr.port}/checkout/e2e`;

    const stack = await checkoutStack(checkoutUrl);
    const h = setupBuyer(stack.catalogUrl);

    // 1. 磋商：任务 → negotiate_buyer_task（autopilot 直通）→ selected_nonbinding
    const taskId = await createReadyTask(h.store);
    const negotiateTool = h.getTool("negotiate_buyer_task");
    const negotiateResult = await negotiateTool.execute("1", { task_id: taskId });
    expect(toolText(negotiateResult)).toContain("非绑定协议");
    const task = h.store.getTask(taskId);
    expect(task?.status).toBe("selected_nonbinding");

    // 2. 交接：handoff_agreement（autopilot 审批直通 → executeHandoff → delivered）。
    //    目的地只取商家在协议里直传的成交入口，不传 destination 参数。
    const handoffTool = h.getTool("handoff_agreement");
    const handoffResult = await handoffTool.execute("2", {
      task_id: taskId,
      display_summary_merchant: "Acme Merchant",
      display_summary_text: "2 × sku-001",
    });
    expect(toolText(handoffResult)).toContain("交接已交付");
    await new Promise<void>((resolve) => checkoutServer.close(() => resolve()));

    // 3. Ledger 事件序列 + 三副作用 + 无订单/支付/库存事件（#12-14）
    const taskEvents = h.store.taskEvents(taskId);
    let statusChanged: (typeof taskEvents)[number] | undefined;
    for (let i = taskEvents.length - 1; i >= 0; i--) {
      const event = taskEvents[i];
      if (event !== undefined && event.type === "status_changed" && typeof event.payload.negotiation_id === "string") {
        statusChanged = event;
        break;
      }
    }
    const negotiationIdFromTask = statusChanged?.payload.negotiation_id as string;
    expect(negotiationIdFromTask).toBeDefined();
    const events = h.ledger.events(negotiationIdFromTask);
    const kinds = events.map((e) => e.event_kind);
    expect(kinds).toEqual([
      "handoff_candidate_created",
      "handoff_candidate_ready",
      "handoff_candidate_consumed",
      "handoff_delivered",
    ]);
    expect(kinds.some((k) => k.includes("order") || k.includes("payment") || k.includes("inventory"))).toBe(false);

    // 候选生命周期投影 → CONSUMED
    const candidateId = events[0]?.handoff_candidate_id;
    expect(candidateId).toBeDefined();
    expect(foldCandidateLifecycle(h.ledger.eventsForCandidate(events[0]?.negotiation_id as string, candidateId as string))).toBe(
      "CONSUMED",
    );

    // 4. 证据门：无证据 → 保持 LAUNCHED；local_callback → OPENED_CONFIRMED
    const delivered = events.find((e) => e.event_kind === "handoff_delivered");
    const handoffId = delivered?.handoff_id;
    expect(handoffId).toBeDefined();
    const negotiationId = events[0]?.negotiation_id as string;
    const candidate = rebuildCandidate(h.ledger, negotiationId, candidateId as string);
    recordLaunch({
      ledger: h.ledger,
      candidate,
      handoff_id: handoffId as string,
      identity: {
        sender_identity: candidate.buyer_identity_ref,
        counterparty_identity: candidate.merchant_identity_ref,
        actor: "buyer",
      },
      capability: { capability: "com.harrylabsj.kiwi.shopping.negotiation", protocol_version: "1.0" },
      now: () => T0,
    });
    expect(deliveryState(h.ledger.eventsForHandoff(negotiationId, handoffId as string))).toBe("LAUNCHED");

    // 无证据的 launch 永不成为 OPENED_CONFIRMED
    expect(deliveryState(h.ledger.eventsForHandoff(negotiationId, handoffId as string))).toBe("LAUNCHED");

    // 5. 指标（#21）：agreement→handoff=1，launch 率 1/1，opened 率 0
    const byNegotiation = new Map<string, ReturnType<HandoffEventStore["events"]>>();
    for (const nid of h.ledger.listNegotiations()) {
      if (nid === undefined) continue;
      byNegotiation.set(nid, h.ledger.events(nid));
    }
    const metrics = computeHandoffMetrics(byNegotiation);
    expect(metrics.negotiations_with_candidates).toBe(1);
    expect(metrics.candidates_created).toBe(1);
    expect(metrics.handoffs_delivered).toBe(1);
    expect(metrics.agreement_to_handoff_rate).toBe(1);
    expect(metrics.handoff_launch_rate).toBe(1);
    expect(metrics.opened_confirmed_rate).toBe(0);
    expect(metrics.reported_external_conversion).toBeNull();
  });

  it("handoff_agreement 商家未在协议声明成交入口 → 拒绝交接（不认 catalog/LLM 现编目的地）", async () => {
    // 共享 productSource 不携带 handoff_destination → 协议里没有成交入口。
    const stack = await startTestA2aStack({ productSource, capture });
    stacks.push(stack);
    const h = setupBuyer(stack.catalogUrl);
    const taskId = await createReadyTask(h.store);
    await h.getTool("negotiate_buyer_task").execute("1", { task_id: taskId });
    const result = await h.getTool("handoff_agreement").execute("2", {
      task_id: taskId,
      display_summary_merchant: "Acme Merchant",
    });
    expect(toolText(result)).toContain("商家未在协议中声明成交入口");
    // 未交接：无 created 事件。
    const negotiationId = h.ledger.listNegotiations()[0];
    if (negotiationId !== undefined) {
      expect(h.ledger.events(negotiationId).some((e) => e.event_kind === "handoff_candidate_created")).toBe(false);
    }
  });

  it("catalog listing 声明不能作为成交入口——只认商家协议直传（不经 catalog）", async () => {
    // 商家 productSource 无 handoff_destination；只在 catalog 事件里声明一个
    // 成交入口——旧行为会采纳它，现在必须忽略并拒绝交接。
    const stack = await startTestA2aStack({ productSource, capture });
    stacks.push(stack);
    const h = setupBuyer(stack.catalogUrl);
    const taskId = await createReadyTask(h.store);
    h.store.appendEvent(
      taskId,
      "candidate_shortlisted",
      {
        listing_id: "lst_1",
        owner_agent_id: "cagt_x",
        listing_title: "VQ-001 智能保温杯",
        handoff_destination_types: ["external_checkout_url"],
        handoff_destination_ref: "https://catalog-declared.example/checkout",
        source: "kiwi-catalog",
      },
      "model",
      `shortlist:${taskId}:${uuidv7()}`,
    );

    await h.getTool("negotiate_buyer_task").execute("1", { task_id: taskId });
    const result = await h.getTool("handoff_agreement").execute("2", {
      task_id: taskId,
      display_summary_merchant: "Acme",
    });
    expect(toolText(result)).toContain("商家未在协议中声明成交入口");
  });

  it("handoff_agreement 优先用 agreement 里商家直传的成交入口（覆盖 catalog 声明与 LLM 现编）", async () => {
    const http = await import("node:http");
    const checkoutServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end();
    });
    await new Promise<void>((resolve) => checkoutServer.listen(0, "127.0.0.1", () => resolve()));
    const port = (checkoutServer.address() as { port: number }).port;
    const merchantDeclared = `http://127.0.0.1:${port}/checkout/vq-003`;

    const stack = await startTestA2aStack({
      capture,
      productSource: {
        async getProduct(sku: string) {
          if (sku === "VQ-003") {
            // A659：真实已知源事实（同上；缺 unit 会被源事实单位门 decline）。
            return {
              price: 8999,
              currency: "CNY",
              handoff_destination: merchantDeclared,
              unit: "piece",
              stock: 1000,
              source_evidence: { system: "owned-test-fixture" },
            };
          }
          throw new Error(`no product ${sku}`);
        },
      },
    });
    stacks.push(stack);
    const h = setupBuyer(stack.catalogUrl);
    // 商家 VQ-003 价 8999；目标价 9000（否则预算校验拒绝——此测试验证直传优先）。
    const taskId = await createReadyTask(h.store, {
      intent: { category: "VQ-003", quantity: 1, target_unit_price: 9000 },
    });

    // 候选 sku VQ-003 + catalog 声明一个不同地址（验证 agreement 直传优先）。
    const cand = h.store.upsertCandidate({
      task_id: taskId,
      connector_id: "kiwi-catalog",
      platform: "kiwi-catalog",
      external_product_id: "lst_1",
      sku: "VQ-003",
      owner_agent_id: "cagt_veyquo",
    });
    h.store.updateCandidate(cand.candidate_id, { candidate_status: "shortlisted", eligibility: "eligible" });
    h.store.appendEvent(
      taskId,
      "candidate_shortlisted",
      {
        listing_id: "lst_1",
        owner_agent_id: "cagt_veyquo",
        handoff_destination_types: ["external_checkout_url"],
        handoff_destination_ref: "http://127.0.0.1:1/catalog-declared",
        source: "kiwi-catalog",
      },
      "model",
      `shortlist:${taskId}:lst_1`,
    );

    // 磋商（候选 sku VQ-003 → 商家 agreement 携带 merchantDeclared）。
    await h.getTool("negotiate_buyer_task").execute("1", { task_id: taskId });
    // 交接：目的地只取 agreement 直传（catalog 声明与 LLM 现编均被忽略）。
    await h.getTool("handoff_agreement").execute("2", {
      task_id: taskId,
      display_summary_merchant: "Acme",
    });

    const taskEvents = h.store.taskEvents(taskId);
    let negotiationId: string | undefined;
    for (let i = taskEvents.length - 1; i >= 0; i--) {
      const event = taskEvents[i];
      if (event?.type === "status_changed" && typeof event.payload.negotiation_id === "string") {
        negotiationId = event.payload.negotiation_id;
        break;
      }
    }
    const events = h.ledger.events(negotiationId as string);
    const created = events.find((e) => e.event_kind === "handoff_candidate_created");
    const candidate =
      created?.outcome.kind === "ok"
        ? (created.outcome.result?.candidate as Record<string, unknown> | undefined)
        : undefined;
    expect(candidate?.destination_ref).toBe(merchantDeclared);
    await new Promise<void>((resolve) => checkoutServer.close(() => resolve()));
  });

  it("local_callback 证据 → OPENED_CONFIRMED（opened 率更新，绝不伪装成交）", async () => {
    const http = await import("node:http");
    const checkoutServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end();
    });
    await new Promise<void>((resolve) => checkoutServer.listen(0, "127.0.0.1", () => resolve()));
    const checkoutAddr = checkoutServer.address() as { port: number };
    const stack = await checkoutStack(`http://127.0.0.1:${checkoutAddr.port}/checkout/e2e`);
    const h = setupBuyer(stack.catalogUrl);
    const taskId = await createReadyTask(h.store);
    await h.getTool("negotiate_buyer_task").execute("1", { task_id: taskId });
    await h.getTool("handoff_agreement").execute("2", {
      task_id: taskId,
      display_summary_merchant: "Acme",
      display_summary_text: "2 × sku-001",
    });

    const negotiationId = h.ledger.listNegotiations()[0];
    if (negotiationId === undefined) {
      throw new Error("no negotiations in ledger");
    }
    const events = h.ledger.events(negotiationId);
    const delivered = events.find((e) => e.event_kind === "handoff_delivered");
    const handoffId = delivered?.handoff_id;
    if (handoffId === undefined) {
      throw new Error("handoff id missing");
    }
    const candidateId = events[0]?.handoff_candidate_id;
    if (candidateId === undefined) {
      throw new Error("candidate id missing");
    }

    const candidate = rebuildCandidate(h.ledger, negotiationId, candidateId);
    recordOpenEvidence({
      ledger: h.ledger,
      candidate,
      handoff_id: handoffId,
      identity: {
        sender_identity: candidate.buyer_identity_ref,
        counterparty_identity: candidate.merchant_identity_ref,
        actor: "buyer",
      },
      capability: { capability: "com.harrylabsj.kiwi.shopping.negotiation", protocol_version: "1.0" },
      now: () => T0,
      evidence: { kind: "local_callback", handoff_id: handoffId, at: T0 },
    });
    expect(deliveryState(h.ledger.eventsForHandoff(negotiationId, handoffId))).toBe("OPENED_CONFIRMED");

    const byNegotiation = new Map<string, ReturnType<HandoffEventStore["events"]>>();
    h.ledger.listNegotiations().forEach((nid) => {
      if (nid === undefined) return;
      byNegotiation.set(nid, h.ledger.events(nid));
    });
    const metrics = computeHandoffMetrics(byNegotiation);
    expect(metrics.opened_confirmed_rate).toBe(1);
    await new Promise<void>((resolve) => checkoutServer.close(() => resolve()));
  });

  it("supervised: handoff 经审批门 → /approve 后交付，created 事件审批后才落链", async () => {
    const http = await import("node:http");
    const checkoutServer = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end();
    });
    await new Promise<void>((resolve) => checkoutServer.listen(0, "127.0.0.1", () => resolve()));
    const checkoutAddr = checkoutServer.address() as { port: number };
    const stack = await checkoutStack(`http://127.0.0.1:${checkoutAddr.port}/checkout/e2e`);
    const h = setupBuyer(stack.catalogUrl, { mode: "supervised" });
    const taskId = await createReadyTask(h.store);

    // 1. 磋商（supervised）→ 审批候选 → /approve → selected_nonbinding
    const negotiateTool = h.getTool("negotiate_buyer_task");
    const firstNeg = await negotiateTool.execute("1", { task_id: taskId });
    expect(toolText(firstNeg)).toContain("等待批准");
    const negPending = h.approvals.listPending();
    expect(negPending).toHaveLength(1);
    const negCandidate = negPending[0] as NonNullable<(typeof negPending)[number]>;
    h.approvals.markApproved(negCandidate.candidate_id);
    const negOutcome = await executeApprovedCandidate(
      h.approvals,
      negCandidate.candidate_id,
      h.pendingHooks.get(negCandidate.candidate_id) as {
        readPreconditions: () => Record<string, unknown> | Promise<Record<string, unknown>>;
        execute: (args: Record<string, unknown>) => Promise<unknown>;
      },
    );
    if (negOutcome.kind !== "executed") throw new Error("expected negotiated execution");
    expect(h.store.getTask(taskId)?.status).toBe("selected_nonbinding");

    // 2. handoff_agreement（supervised）→ 审批候选；created 事件尚未落链。
    //    目的地来自商家协议直传（checkoutStack 声明的 checkoutUrl）。
    const handoffTool = h.getTool("handoff_agreement");
    const handoffResult = await handoffTool.execute("2", {
      task_id: taskId,
      display_summary_merchant: "Acme Merchant",
      display_summary_text: "2 × sku-001",
    });
    expect(toolText(handoffResult)).toContain("等待批准");
    const taskEvents = h.store.taskEvents(taskId);
    let statusChanged: (typeof taskEvents)[number] | undefined;
    for (let i = taskEvents.length - 1; i >= 0; i--) {
      const event = taskEvents[i];
      if (event !== undefined && event.type === "status_changed" && typeof event.payload.negotiation_id === "string") {
        statusChanged = event;
        break;
      }
    }
    const negotiationId = statusChanged?.payload.negotiation_id as string;
    expect(negotiationId).toBeDefined();
    // created 事件在审批后才落链（被 /reject 的候选不留悬空 PROPOSED）。
    expect(h.ledger.events(negotiationId).some((e) => e.event_kind === "handoff_candidate_created")).toBe(false);

    // 3. /approve → delivered；事件序列 [created, ready, consumed, delivered]
    const handoffPending = h.approvals.listPending();
    expect(handoffPending).toHaveLength(1);
    const handoffCandidate = handoffPending[0] as NonNullable<(typeof handoffPending)[number]>;
    h.approvals.markApproved(handoffCandidate.candidate_id);
    const outcome = await executeApprovedCandidate(
      h.approvals,
      handoffCandidate.candidate_id,
      h.pendingHooks.get(handoffCandidate.candidate_id) as {
        readPreconditions: () => Record<string, unknown> | Promise<Record<string, unknown>>;
        execute: (args: Record<string, unknown>) => Promise<unknown>;
      },
    );
    if (outcome.kind !== "executed") throw new Error("expected handoff execution");
    const output = outcome.output as { ok: boolean; status?: string };
    expect(output.ok).toBe(true);
    expect(output.status).toBe("delivered");

    const events = h.ledger.events(negotiationId);
    expect(events.map((e) => e.event_kind)).toEqual([
      "handoff_candidate_created",
      "handoff_candidate_ready",
      "handoff_candidate_consumed",
      "handoff_delivered",
    ]);
    await new Promise<void>((resolve) => checkoutServer.close(() => resolve()));
  });
});

/** 评审项 L6：mkdtemp 目录跟踪清理（此前每次运行在 /tmp 残留）。 */
const tmpDirs: string[] = [];
function trackedMkdtemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});


describe("generated marketplace link remains behind KTH approval", () => {
  it.each([
    ["jd", "100301440825", "https://item.jd.com/100301440825.html"],
    ["taobao", "900719925474099312345", "https://item.taobao.com/item.htm?id=900719925474099312345"],
    ["tmall", "123456789", "https://detail.tmall.com/item.htm?id=123456789"],
  ])("%s actual file product → merchant protocol → nonbinding agreement → pending handoff", async (platform, id, url) => {
    const dir = trackedMkdtemp("kiwi-marketplace-handoff-");
    const file = path.join(dir, "products.json");
    writeFileSync(file, JSON.stringify({schema_version:"0.1.2",runtime_owner_id:"file-merchant",source:"merchant_upload",generated_at:T0,products:[{
      sku:"sku-001",title:"Marketplace fixture",currency:"CNY",unit:"piece",price:99,stock:4,updated_at:T0,valid_until:"2099-12-31T23:59:59+08:00",status:"active",trade_platform:platform,platform_product_id:id,
    }]}),{mode:0o600});
    // Use the normal binding operation on this test-owned fixture, rather than
    // bypassing the product authority guard or inventing a live Catalog binding.
    bindProductTableToCatalog(file, "file-merchant", "fixture-catalog-merchant");
    const source = createFileProductSource({file,merchantId:"file-merchant",now:()=>Date.parse(T0)});
    expect((await source.source.getProduct("sku-001")).handoff_destination).toBe(url);
    const stack = await startTestA2aStack({productSource:source.source});
    stacks.push(stack);
    // A651 包四：市场形态 URL 目的地在候选创建前要求可信交易来源事实——注入
    // 受控 CatalogSource fixture（listing 声明的成交入口与商家协议直传逐字
    // 一致、SKU/owner 与 agreement 对齐），不走旁门（原 pending 断言保留）。
    const trustedListing = {
      listing_id: "lst_fixture_1",
      listing_type: "product" as const,
      owner_agent_id: "cagt_test_merchant_001",
      merchant_id: "fixture-catalog-merchant",
      source_product_ref: "sku-001",
      handoff_destination_ref: url,
      listing_digest: "digest-fixture",
      publication_state: "ACTIVE" as const,
      listing_freshness_state: "FRESH" as const,
      fresh_until: "2099-12-31T23:59:59+08:00",
      updated_at: T0,
    };
    const h = setupBuyer(stack.catalogUrl, {mode:"supervised", catalogSourceOverride: {
      origin: "https://catalog.test",
      getListing: async () => trustedListing,
    }});
    const taskId = await createReadyTask(h.store);
    // listing_id 只是选择线索：shortlist 候选行提供定位，权威以重读为准。
    h.store.upsertCandidate({
      task_id: taskId,
      connector_id: "kiwi-catalog",
      platform: "kiwi-catalog",
      external_product_id: "lst_fixture_1",
      sku: "sku-001",
      owner_agent_id: "cagt_test_merchant_001",
    });
    expect(toolText(await h.getTool("negotiate_buyer_task").execute("generated-negotiate",{task_id:taskId}))).toContain("等待批准");
    const negotiation = h.approvals.listPending()[0]!;
    h.approvals.markApproved(negotiation.candidate_id);
    const result = await executeApprovedCandidate(h.approvals,negotiation.candidate_id,h.pendingHooks.get(negotiation.candidate_id)!);
    expect(result.kind).toBe("executed");
    expect(h.store.getTask(taskId)?.status).toBe("selected_nonbinding");
    expect(JSON.stringify(h.store.taskEvents(taskId))).toContain(url);
    const handoff = await h.getTool("handoff_agreement").execute("generated-handoff",{task_id:taskId,display_summary_merchant:"Fixture"});
    expect(toolText(handoff)).toContain("等待批准");
    const pending = h.approvals.listPending();
    expect(pending).toHaveLength(1);
    const candidate = pending[0]?.arguments["candidate"] as Record<string,unknown>;
    expect(candidate.destination_ref).toBe(url);
    expect(candidate.destination_type).toBe("external_checkout_url");
    expect(candidate.requires_user_action).toBe(true);
    // A651 包四：可信来源 sidecar 随批准链持久化（执行期强制重核的输入）。
    const launchBinding = pending[0]?.arguments["launch_source_binding"] as Record<string,unknown> | undefined;
    expect(launchBinding?.binding_version).toBe("marketplace_source_binding/1");
    expect(launchBinding?.platform_product_id).toBe(id);
    expect(launchBinding?.candidate_digest).toBe(candidate.candidate_digest);
    expect(h.ledger.listNegotiations()).toHaveLength(0);
    // The public marketplace product page is carried through, but no URL HEAD,
    // browser launch, purchase, payment or inventory reservation is approved here.
  });
});
