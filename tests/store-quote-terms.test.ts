import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStoreQuoteTerms,
  TERMS_READ,
  TERMS_WRITE,
  MAX_TTL_SECONDS,
} from "../src/cloud/store-quote-terms.js";
import { createStorePricing } from "../src/cloud/store-pricing.js";
import { MerchantPolicyRuntime } from "../src/merchant-core/policy-runtime.js";
import { runQuoteTerms } from "../src/workbuddy-adapter/quote-terms.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
type Input = Record<string, unknown>;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-store-terms-"));
  dirs.push(dir);
  const file = join(dir, "policy.json");
  let ms = Date.parse("2031-12-30T22:10:00Z");
  const now = () => ms;
  const basePolicy = {
    min_unit_price_private: 78.45,
    price_floors: { A: 71.13 },
    sku_max_discount_percent: { A: 8 },
    promos: { A: { bulk_threshold: 20, bulk_discount_percent: 6 } },
    delivery_lead_days: 7,
    quote_ttl_seconds: 300,
  };
  const makeRuntime = () =>
    new MerchantPolicyRuntime({
      file,
      now: () => new Date(ms).toISOString(),
      basePolicy,
      log: () => {},
    });
  const runtime = makeRuntime();
  const ctx = { runtime, merchantId: "shop", ownerPrincipalId: "owner", now };
  const terms = createStoreQuoteTerms(ctx);
  const call = (input: Input, write = true) => terms(input, "owner", "shop", write);
  return {
    call,
    terms,
    ctx,
    runtime,
    makeRuntime,
    file,
    basePolicy,
    advance: (n: number) => {
      ms += n;
    },
  };
}
it("交期按实际时间计算，分钟级报价期限与折扣、私有规则独立，重启后保留", () => {
  const f = setup();
  const change = { action: "preview", lead_days: 1.5, ttl_seconds: 1800 };
  const preview = f.call(change);
  expect(preview).toMatchObject({
    status: "preview",
    version: 0,
    before: { lead_days: 7, ttl_seconds: 300 },
    after: {
      lead_days: 1.5,
      delivery_before: "2032-01-01T10:10:00.000Z",
      online_valid_until_limit: "2031-12-30T22:40:00.000Z",
    },
  });
  expect(f.runtime.current().version).toBe(0);
  const apply = { action: "apply", review_id: preview.review_id };
  expect(f.call(apply)).toMatchObject({ status: "applied", version: 1, replay: false });
  expect(f.call(apply)).toMatchObject({ status: "applied", version: 1, replay: true });
  expect(f.call(change)).toMatchObject({ status: "unchanged", can_apply: false });
  expect(f.makeRuntime().effective()).toEqual({
    ...f.basePolicy,
    delivery_lead_days: 1.5,
    quote_ttl_seconds: 1800,
  });
  expect(JSON.stringify(preview)).not.toMatch(/78\.45|price_floors|promos|digest|owner/);
  const clear = f.call({ action: "preview", lead_days: null });
  expect(f.call({ action: "apply", review_id: clear.review_id })).toMatchObject({
    rule: { lead_days: null, delivery_before: null, ttl_seconds: 1800 },
  });
  const reset = f.call({ action: "preview", ttl_seconds: null });
  expect(f.call({ action: "apply", review_id: reset.review_id })).toMatchObject({
    rule: { online_limit_seconds: 86400, ttl_seconds: null },
  });
  expect(f.makeRuntime().effective()).not.toHaveProperty("delivery_lead_days");
});
it("拒绝越权、过期、跨店、伪造输入和重启前的旧编号", () => {
  const f = setup();
  for (const fields of [
    {},
    { sku: "A", lead_days: 3 },
    { lead_days: 0 },
    { lead_days: -1 },
    { lead_days: "3" },
    { ttl_seconds: 0 },
    { ttl_seconds: 1.5 },
    { ttl_seconds: MAX_TTL_SECONDS + 1 },
    { price_floors: {} },
    { approved: true, lead_days: 3 },
    { action: "write", lead_days: 3 },
  ]) {
    expect(f.call({ action: "preview", ...fields }).status).toBe("blocked");
  }
  const request = { action: "preview", lead_days: 3 };
  expect(f.call(request, false)).not.toHaveProperty("review_id");
  const change = { action: "apply", review_id: f.call(request).review_id };
  expect(f.call(change, false)).toMatchObject({ code: "TERMS_AUTHORIZATION_REQUIRED" });
  expect(f.terms(change, "staff", "shop", true).status).toBe("blocked");
  expect(f.terms(change, "owner", "other", true).status).toBe("blocked");
  expect(createStoreQuoteTerms(f.ctx)(change, "owner", "shop", true)).toMatchObject({
    code: "REVIEW_EXPIRED",
  });
  f.advance(300000);
  expect(f.call(change)).toMatchObject({ code: "REVIEW_EXPIRED" });
  expect(f.runtime.current().version).toBe(0);
});
it("报价有效期受在线 24 小时上限约束，不能将旧折扣试算当作交期授权", () => {
  const f = setup();
  const pricing = createStorePricing({ ...f.ctx, products: () => [] });
  const prior = pricing({ action: "preview", discount_percent: 4 }, "owner", "shop", 8);
  expect(f.call({ action: "apply", review_id: prior.review_id })).toMatchObject({
    status: "blocked",
  });
  const changed = f.call({ action: "preview", ttl_seconds: 172800 });
  expect(changed.after).toMatchObject({ ttl_seconds: 172800, online_limit_seconds: 86400 });
  f.call({ action: "apply", review_id: changed.review_id });
  expect(
    pricing({ action: "apply", review_id: prior.review_id }, "owner", "shop", 8),
  ).toMatchObject({ code: "POLICY_CHANGED" });
  const newer = f.call({ action: "preview", lead_days: 4 });
  f.makeRuntime().apply({ max_auto_discount_percent: 3 });
  expect(f.call({ action: "apply", review_id: newer.review_id })).toMatchObject({
    code: "POLICY_CHANGED",
  });
  expect(f.runtime.effective()?.delivery_lead_days).toBe(7);
  writeFileSync(f.file, "broken policy file");
  expect(f.call({ action: "read" })).toMatchObject({ code: "POLICY_UNAVAILABLE" });
});
it("适配器按同一编号和版本回读，不回显额外字段，不把读回错值当作成功", async () => {
  const f = setup();
  const scopes = ["merchant:read"];
  const callTool = vi.fn(async (name: string, input: Input) => {
    const body = f.call(
      name === TERMS_WRITE ? { action: "apply", ...input } : input,
      scopes.includes("merchant:quote-terms"),
    );
    return { text: "", isError: false, structuredContent: { ...body, secret: "private" } as Input };
  });
  const store = {
    ensureToken: async () => ({ scope: scopes }),
    clientFor: async () => ({
      callTool,
      listTools: async () => [{ name: TERMS_READ }, { name: TERMS_WRITE }],
    }),
  };
  const request = { action: "preview", lead_days: 4 };
  expect(await runQuoteTerms(store, request)).toMatchObject({ can_apply: false });
  scopes.push("merchant:quote-terms");
  const trial = await runQuoteTerms(store, request);
  expect(trial.can_apply).toBe(true);
  expect(trial).not.toHaveProperty("secret");
  const apply = { action: "apply", review_id: trial.review_id };
  expect(await runQuoteTerms(store, apply)).toMatchObject({
    status: "applied",
    version: 1,
    rule: { lead_days: 4 },
  });
  const original = callTool.getMockImplementation()!;
  callTool.mockImplementation(async (name, input) => {
    const result = await original(name, input);
    if (name === TERMS_READ) result.structuredContent.version = 2;
    return result;
  });
  expect(await runQuoteTerms(store, apply)).toMatchObject({ status: "unknown" });
});
