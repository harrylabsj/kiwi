import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { WriteApprovalCandidateStore } from "../src/agent/merchant/action-candidate.js";
import { openMerchantOperationsFacade } from "../src/merchant-core/ops/facade.js";
import { MerchantPromotionStore } from "../src/merchant/promotion-store.js";
import { PromotionBroadcastWorkflowStore } from "../src/merchant/promotion-broadcast-workflow.js";
import { createPromotionExecutors, PROMOTION_TOOLS } from "../src/merchant/promotion-executors.js";
import { createChatPromotions } from "../src/merchant/chat-promotions.js";
import { promotionReviews } from "../src/merchant/promotion-review.js";
import { runPromotions } from "../src/workbuddy-adapter/promotions.js";
import { PROMO_READ, PROMO_DRAFT } from "../src/mcp/promotion-input.js";
import { PROMOTION_DRAFT_SCOPE } from "../src/auth/merchant-scopes.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { MerchantOAuthVerifier } from "../src/auth/merchant-authorization.js";
import { READ_AUDIT_TOOLS } from "../src/mcp/read-audit.js";
import type { CloudProductRecord } from "../src/cloud/product-source.js";

const shop = "shop",
  owner = "owner",
  grant = "test-grant";
const input = {
  action: "preview",
  skus: ["B", "A"],
  price: "9.80",
  starts: "2032-01-03T10:00:00",
  ends: "2032-01-04T20:00:00",
  timezone: "Asia/Shanghai",
};
const ids = ["merchant:read", "merchant:activity-read", PROMOTION_DRAFT_SCOPE];
type Data = Record<string, unknown>;
const handles: DatabaseSync[] = [];
afterEach(() => {
  for (const db of handles.splice(0)) db.close();
});
function fixture() {
  const db = new DatabaseSync(":memory:");
  handles.push(db);
  let ms = Date.parse("2032-01-01T00:00:00.000Z");
  const now = () => new Date(ms).toISOString();
  migrateMemorySchema(db);
  db.prepare(
    "INSERT INTO principals(principal_id,owner_id,role,created_at,updated_at) VALUES(?,?,'merchant',?,?)",
  ).run(owner, shop, now(), now());
  const operations = openMerchantOperationsFacade({ db, merchantId: shop, now });
  const clock = { assertTimeSensitiveWritesAllowed: vi.fn() };
  const promotions = new MerchantPromotionStore({ db, now, clockSafety: clock });
  const workflows = new PromotionBroadcastWorkflowStore({ db, now });
  const approvals = new WriteApprovalCandidateStore({ db, principalId: owner, now });
  const rows: CloudProductRecord[] = ["A", "B"].map((sku) => ({
    sku,
    title: "Test " + sku,
    price: 12.9,
    stock: 15,
    currency: "CNY",
    unit: "piece",
    status: "active",
    updated_at: now(),
    valid_until: "2032-02-01T00:00:00Z",
  }));
  const policy = { min_unit_price_private: 6.78 };
  const governance = {
    featureEnabled: false,
    writeUnderOwnership: (): never => {
      throw Error("lost owner");
    },
  };
  const ctx = {
    db,
    merchant: shop,
    actor: owner,
    clock,
    promotions,
    governance,
    products: () => ({ rows, binding: "local-binding" }),
    policy: () => policy,
    now: () => ms,
  };
  const app = createChatPromotions(ctx);
  const call = (v: Data) => app.call(v, owner, shop, grant);
  const prepare = (v: Data) => call({ action: "prepare", review_id: v.review_id });
  const pending = () => approvals.readPending();
  const review = () =>
    promotionReviews(pending()[0]!, shop, owner, {
      clock,
      promotions,
      workflows,
      now: () => ms,
      currentProducts: app.current,
    });
  return {
    db,
    now,
    operations,
    rows,
    policy,
    clock,
    governance,
    ctx,
    app,
    call,
    prepare,
    pending,
    review,
    promotions,
    advance: (delta: number) => {
      ms += delta;
    },
  };
}
it("本地时区和精确金额，预览无写入，同一确认跨重启查原申请", () => {
  const f = fixture(),
    trial = f.call(input);
  expect(trial).toMatchObject({
    status: "preview",
    price: "9.80",
    starts_at: "2032-01-03T02:00:00.000Z",
    ends_at: "2032-01-04T12:00:00.000Z",
    skus: ["A", "B"],
    can_prepare: true,
  });
  expect(f.promotions.summary(shop).total).toBe(0);
  expect(f.pending()).toHaveLength(0);
  expect(f.call(input).review_id).toBe(trial.review_id);
  const saved = f.prepare(trial);
  expect(saved).toMatchObject({ status: "prepared", intent: "publish", replay: false });
  expect(f.promotions.getPromotion(shop, String(saved.promotion_id))).toMatchObject({
    status: "draft",
    revision: 1,
    timezone: "Asia/Shanghai",
    rule: { kind: "limited_price", unit_price: { amount_minor: "980" } },
  });
  expect(f.review().promotion_approve).toMatch(/^[a-f0-9]{64}$/);
  expect(f.prepare(trial)).toEqual({ ...saved, replay: true });
  const other = createChatPromotions(f.ctx);
  expect(other.call({ action: "prepare", review_id: trial.review_id }, owner, shop, grant)).toEqual(
    { ...saved, replay: true },
  );
  expect(f.prepare(f.call(input))).toMatchObject({ code: "PROMOTION_PENDING" });
  expect(f.pending()).toHaveLength(1);
  expect(f.promotions.summary(shop).total).toBe(1);
  expect(JSON.stringify([trial, saved])).not.toMatch(
    /6\.78|678 元|floor|chat_products|private|test-grant/,
  );
});
it.each([
  { price: 10 },
  { price: "0" },
  { price: "1.005" },
  { price: "9e1" },
  { price: "12.91" },
  { price: "5.90" },
  { skus: ["A", "A"] },
  { skus: ["missing"] },
  { skus: [] },
  { timezone: "XX/Bad" },
  { timezone: "America/New_York", starts: "2032-03-14T02:30:00", ends: "2032-03-15T00:00:00" },
  { starts: "2032-02-30T10:00:00" },
  { ends: input.starts },
  { ends: "2032-02-02T00:00:00" },
  { ends: "2020-03-01T00:00:00" },
  { broadcast: true },
  { actor: owner },
  { extra: "ignored" },
  { priority: 1 },
  { tiers: [{ min_quantity: 3, price: "9" }] },
])("拒绝无效活动 %j", (patch) => {
  const f = fixture();
  expect(["invalid", "blocked"]).toContain(f.call({ ...input, ...patch }).status);
  expect(f.promotions.summary(shop).total).toBe(0);
});
it.each([
  "changed",
  "missing",
  "paused",
  "converted",
  "price",
  "clock",
  "expired",
  "lost",
  "rebound",
])("核对到提交期间变化 %s", (what) => {
  const f = fixture(),
    trial = f.call(input);
  const row = f.rows[0]!;
  if (what === "changed") row.stock = 7;
  if (what === "missing") f.rows.pop();
  if (what === "paused") row.status = "paused";
  if (what === "converted") row.currency = "USD";
  if (what === "price") f.policy.min_unit_price_private = 11;
  if (what === "clock")
    f.clock.assertTimeSensitiveWritesAllowed.mockImplementation(() => {
      throw Error("time");
    });
  if (what === "expired") f.advance(300001);
  if (what === "rebound") f.ctx.products = () => ({ rows: f.rows, binding: "other" });
  if (what === "lost") f.governance.featureEnabled = true;
  expect(f.prepare(trial).status).not.toBe("prepared");
  expect(f.pending()).toHaveLength(0);
  expect(f.promotions.summary(shop).total).toBe(0);
});
it("时间未核实仍可试算，不发可提交的编号", () => {
  const f = fixture();
  f.clock.assertTimeSensitiveWritesAllowed.mockImplementation(() => {
    throw Error("time");
  });
  const r = f.call(input);
  expect(r).toMatchObject({
    status: "preview",
    can_prepare: false,
    code: "PROMOTION_CLOCK_UNVERIFIED",
  });
  expect(r.review_id).toBeUndefined();
});
it("申请入库或回执写入失败，商品活动及申请共同回滚", () => {
  const f = fixture(),
    p = f.call(input);
  f.db.exec(
    "CREATE TRIGGER simulated_failure BEFORE INSERT ON merchant_command_idempotency BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
  );
  expect(f.prepare(p).status).toBe("unknown");
  expect(f.promotions.summary(shop).total).toBe(0);
  expect(f.pending()).toHaveLength(0);
  f.db.exec("DROP TRIGGER simulated_failure");
  expect(f.prepare(p)).toMatchObject({ status: "prepared", replay: false });
});
it("审批前和执行前复核原商品，保留独立拒绝路径", async () => {
  const f = fixture();
  f.prepare(f.call(input));
  const c = f.pending()[0]!;
  const executor = createPromotionExecutors({
    merchantId: shop,
    getStore: () => f.promotions,
    currentProducts: f.app.current,
  }).find((e) => e.tool === PROMOTION_TOOLS.publish)!;
  expect(await executor.readPreconditions(c.arguments)).toEqual(c.preconditions);
  f.rows[0]!.stock = 7;
  expect(f.review()).toEqual({
    promotion_reject: expect.any(String),
    promotion_hold: "PROMOTION_PRODUCTS_CHANGED",
  });
  expect(await executor.readPreconditions(c.arguments)).toEqual({ changed: true });
  await expect(
    executor.execute(c.arguments, {} as never, {
      kind: "committed",
      actorId: owner,
      operationId: "sample",
    }),
  ).rejects.toThrow("changed");
  expect(f.promotions.summary(shop).draft).toBe(1);
});
it("店铺、店主、授权和核对编号均须一致", () => {
  const f = fixture(),
    r = f.call(input);
  for (const [actor, merchant, g] of [
    ["other", shop, grant],
    [owner, "other", grant],
    [owner, shop, "new"],
    [owner, shop, ""],
  ] as const) {
    expect(
      f.app.call({ action: "prepare", review_id: r.review_id }, actor, merchant, g).status,
    ).toBe("blocked");
  }
  expect(f.pending()).toHaveLength(0);
});
it("促销不重叠，撤回按原单版本核对，提交撤回本身不下线", () => {
  const f = fixture();
  const row = f.promotions.createDraft(shop, {
    skuRefs: ["A"],
    audience: "public",
    starts: input.starts,
    ends: input.ends,
    timezone: input.timezone,
    rule: { kind: "limited_price", unit_price: { currency: "CNY", amount_minor: "780" } },
  });
  f.promotions.publish(shop, row.promotion_id, 1, { publishedBy: owner, approvalRef: "test" });
  expect(f.call(input).code).toBe("PROMOTION_OVERLAP");
  const req = { action: "preview_withdraw", promotion_id: row.promotion_id, expected_revision: 2 };
  expect(f.call({ ...req, expected_revision: 1 }).code).toBe("PROMOTION_CHANGED");
  const q = f.call(req);
  expect(f.prepare(q)).toMatchObject({
    status: "prepared",
    intent: "withdraw",
    promotion_id: row.promotion_id,
  });
  expect(f.promotions.getPromotion(shop, row.promotion_id)?.status).toBe("published");
  expect(f.prepare(f.call(req)).code).toBe("PROMOTION_PENDING");
  f.promotions.withdraw(shop, row.promotion_id, 2, {
    publishedBy: owner,
    approvalRef: "withdrawn",
  });
  expect(f.call(req).code).toBe("PROMOTION_CHANGED");
});
it("桌面只调用明确授权的本店工具，读工具不能建单", async () => {
  const f = fixture();
  const oauth = new MerchantOAuthStore({ db: f.db });
  const app = oauth.registerClient({
    client_name: "test",
    redirect_uris: ["http://127.0.0.1:12345/oauth/callback"],
  });
  const pair = oauth.issueTokenPair({
    principal_id: owner,
    merchant_id: shop,
    client_id: app.client_id,
    scope: ids.join(" "),
  });
  const verdict = new MerchantOAuthVerifier({ store: oauth, expectedMerchantId: shop }).verify({
    authorizationHeader: "Bearer " + pair.access_token,
  });
  if (!verdict.ok || !verdict.authorization) throw Error("auth fixture");
  const actor = verdict.authorization;
  const tools = buildMerchantMcpTools({} as never, {
    fileProducts: {
      merchantId: shop,
      ownerPrincipalId: owner,
      list: async () => f.rows,
      promotions: f.app.call,
    },
    storeActivity: {
      merchantId: shop,
      ownerPrincipalId: owner,
      operations: f.operations,
      pending: f.pending,
    },
  });
  const callTool = vi.fn(async (name: string, v: Data) => {
    const r = await tools.call(name, v, ids, actor);
    return { text: "private", isError: !!r.isError, structuredContent: r.structuredContent };
  });
  const store = {
    ensureToken: async () => ({ scope: ids }),
    clientFor: async () => ({ listTools: async () => tools.listTools(ids), callTool }),
  };
  const noGrant = ids.slice(0, 2);
  expect(tools.listTools(noGrant).some((t) => [PROMO_READ, PROMO_DRAFT].includes(t.name))).toBe(
    false,
  );
  expect((await tools.call(PROMO_READ, input, noGrant, actor)).isError).toBe(true);
  expect((await tools.call(PROMO_READ, input, ids, { ...actor })).isError).toBe(true);
  const trial = await runPromotions(store, input);
  expect(trial.status).toBe("preview");
  const send = { action: "prepare", review_id: trial.review_id };
  expect((await tools.call(PROMO_READ, send, ids, actor)).isError).toBe(true);
  expect(f.pending()).toHaveLength(0);
  expect((await runPromotions(store, send)).status).toBe("prepared");
  expect((await runPromotions(store, { action: "list" })).items).toMatchObject([
    { state: "draft", price: "9.80" },
  ]);
  expect(READ_AUDIT_TOOLS.has(PROMO_DRAFT)).toBe(true);
  expect(f.pending()).toHaveLength(1);
});
