import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it, expect, vi } from "vitest";
import { openMerchantOperationsFacade } from "../src/merchant-core/ops/facade.js";
import { MerchantPolicyRuntime } from "../src/merchant-core/policy-runtime.js";
import { merchantFloorMinor, merchantCounterDecision } from "../src/a2a/server/merchant-handler.js";
import { createPrivateFloor } from "../src/cloud/private-floor.js";
import { runPrivateFloor } from "../src/workbuddy-adapter/private-floor.js";
import { FLOOR_TOOL, validFloorRequest } from "../src/mcp/private-floor-input.js";
import { READ_AUDIT_TOOLS, readAuditObjectId } from "../src/mcp/read-audit.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import type { PromotionProjection } from "../src/merchant/promotion-store.js";
type Data = Record<string, unknown>;
const close: (() => void)[] = [];
afterEach(() => {
  for (const f of close.splice(0)) f();
  vi.restoreAllMocks();
});
const merchant = "shop",
  actor = "owner",
  binding = "bound_" + "a".repeat(64),
  origin = "https://shop.app.workbuddy.host";
const single = { action: "manage", scope: "product", sku: "A" },
  global = { action: "manage", scope: "store" };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-floor-")),
    file = join(dir, "policy.json"),
    db = new DatabaseSync(":memory:");
  close.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let ms = Date.now();
  const now = () => new Date(ms).toISOString();
  openMerchantOperationsFacade({ db, merchantId: merchant, now });
  const opts = {
    file,
    now,
    log: () => {},
    basePolicy: {
      min_unit_price_private: 8.61,
      price_floors: { B: 14.83 },
      max_auto_discount_percent: 10,
      delivery_lead_days: 4,
      promos: { A: { bulk_discount_percent: 12, bulk_threshold: 3 } },
    },
  };
  const runtime = new MerchantPolicyRuntime(opts);
  const products = ["A", "B", "C"].map((sku) => ({
    sku,
    title: "test",
    price: 20,
    unit: "件",
    currency: "CNY",
    status: "active" as const,
    stock: 5,
    updated_at: now(),
    valid_until: new Date(ms + 86400000).toISOString(),
  }));
  const rows: PromotionProjection[] = [];
  const counters: { sku: string; status: string }[] = [];
  const clock = { assertTimeSensitiveWritesAllowed: vi.fn() };
  const governance = {
    featureEnabled: false,
    writeUnderOwnership: (): never => {
      throw Error("no writer");
    },
  };
  const ctx = {
    db,
    actor,
    merchant,
    origin,
    runtime,
    products: () => products,
    governance,
    clock,
    counters: () => counters,
    promotions: { listPromotions: () => ({ items: rows, next_cursor: null }) },
    binding: async () => binding,
    now: () => ms,
  };
  const service = createPrivateFloor(ctx);
  const chat = (input: Data) => service.chat(input, actor, merchant, binding);
  const page = (input: Data) => service.review(input, binding, "login", () => true);
  const prepare = (scope: Data = single, amount: string | null = "18.37") => {
    const { request_id } = chat(scope);
    const viewed = page({ action: "inspect", request_id });
    const input =
      amount === null ? { mode: "clear", request_id } : { mode: "set", amount, request_id };
    const preview = page({ action: "preview", ...input, snapshot: viewed.snapshot });
    const confirm = { action: "confirm", ...input, snapshot: preview.snapshot };
    const receipt = { action: "receipt", request_id };
    return { request_id, viewed, preview, confirm, receipt };
  };
  return {
    file,
    db,
    service,
    runtime,
    products,
    rows,
    counters,
    governance,
    clock,
    chat,
    page,
    prepare,
    reopen: () => createPrivateFloor({ ...ctx, runtime: new MerchantPolicyRuntime(opts) }),
    advance: () => {
      ms += 300001;
    },
  };
}
it("changes one floor without revealing it, rechecks a durable receipt and falls back to the store default on clear", () => {
  const f = setup(),
    p = f.prepare();
  expect(p.viewed).toMatchObject({ configured: false, default_configured: true, affected: 1 });
  expect(f.chat(p.receipt).status).toBe("unverified");
  expect(f.runtime.current().version).toBe(0);
  const result = f.page(p.confirm);
  expect(result).toEqual({ status: "applied" });
  expect(() => f.page(p.confirm)).toThrow();
  expect(f.runtime.current().policy).toMatchObject({
    price_floors: { A: 18.37, B: 14.83 },
    min_unit_price_private: 8.61,
    promos: { A: { bulk_discount_percent: 12, bulk_threshold: 3 } },
    delivery_lead_days: 4,
    max_auto_discount_percent: 10,
  });
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  const reply = f.reopen().chat(p.receipt, actor, merchant, binding);
  expect(reply).toEqual({ status: "applied", request_id: p.request_id, changed_since: false });
  const journal = f.db.prepare("SELECT * FROM merchant_command_idempotency").all();
  expect(JSON.stringify([reply, result, p.viewed, p.preview, journal])).not.toMatch(
    /18\.37|14\.83|8\.61|price_floors|min_unit_price_private|policy_digest|bot_token/,
  );
  expect(merchantFloorMinor(f.runtime.effective(), "A")).toBe(1837);
  const bid = () =>
    merchantCounterDecision({
      priceMinor: 2000,
      publicBoundMinor: 1800,
      buyerCounterMinor: 1810,
      floorMinor: merchantFloorMinor(f.runtime.effective(), "A")!,
      promotionMinor: undefined,
      skuDiscountConfigured: false,
    });
  expect(bid()).toEqual({ policyResponsiveMinorFinal: 1810, requiresApproval: true });
  const clear = f.prepare(single, null);
  expect(clear.viewed.configured).toBe(true);
  f.page(clear.confirm);
  expect(merchantFloorMinor(f.runtime.effective(), "A")).toBe(861);
  expect(bid().requiresApproval).toBe(false);
  expect(f.chat(p.receipt).changed_since).toBe(true);
  expect(f.chat(clear.receipt).changed_since).toBe(false);
});
it("changes and removes only the default and retains explicit SKU exceptions", () => {
  const f = setup(),
    p = f.prepare(global, "13.01");
  expect(p.preview).toMatchObject({ scope: "store", affected: 2, overrides: 1 });
  f.page(p.confirm);
  expect(merchantFloorMinor(f.runtime.effective(), "C")).toBe(1301);
  expect(merchantFloorMinor(f.runtime.effective(), "B")).toBe(1483);
  f.page(f.prepare(global, null).confirm);
  expect(merchantFloorMinor(f.runtime.effective(), "C")).toBe(0);
  expect(merchantFloorMinor(f.runtime.effective(), "B")).toBe(1483);
});
it.each(["1.222", "1e3", "-1", "0", "0.00", "0x12", "20.01", " 1", "1 ", "00.2", "", null])(
  "rejects invalid, conflicting or absent values %j",
  (value) => {
    const f = setup();
    expect(() => f.prepare(single, value)).toThrow();
    expect(f.runtime.current().version).toBe(0);
  },
);
it.each([
  "store",
  "actor",
  "binding",
  "login",
  "authority",
  "amount",
  "clear",
  "expiry",
  "product",
  "price",
  "policy",
  "damaged",
  "writer",
  "extra-field",
  "pending",
  "approved",
  "restart",
  "tier",
  "limited",
  "clock",
  "unknown-sku",
])("will not commit after %s changes", (scenario) => {
  const f = setup(),
    p = f.prepare(),
    body: Data = { ...p.confirm };
  if (scenario === "store" || scenario === "actor") {
    expect(
      f.service.chat(
        single,
        scenario === "actor" ? "other" : actor,
        scenario === "store" ? "other" : merchant,
        binding,
      ).status,
    ).toBe("unverified");
    return;
  }
  if (scenario === "unknown-sku") {
    expect(f.chat({ ...single, sku: "unknown" }).status).toBe("unverified");
    return;
  }
  if (scenario === "amount") body.amount = "18.38";
  if (scenario === "clear") {
    body.mode = "clear";
    delete body.amount;
  }
  if (scenario === "expiry") f.advance();
  if (scenario === "product") f.products[0]!.stock++;
  if (scenario === "price") f.products[0]!.price = 18;
  if (scenario === "policy") f.runtime.apply({ delivery_lead_days: 3 });
  if (scenario === "damaged") writeFileSync(f.file, "broken");
  if (scenario === "writer") f.governance.featureEnabled = true;
  if (scenario === "extra-field") body.price_floors = { B: 1 };
  if (scenario === "pending" || scenario === "approved")
    f.counters.push({ sku: "A", status: scenario });
  if (["tier", "limited", "clock"].includes(scenario)) {
    const price = { amount_minor: "1700", currency: "CNY" };
    f.rows.push({
      status: "published",
      sku_refs: ["A"],
      ends_at: new Date(Date.now() + (scenario === "clock" ? -20000 : 86400000)).toISOString(),
      rule:
        scenario === "tier"
          ? { kind: "quantity_tiers", tiers: [{ min_quantity: 10, unit_price: price }] }
          : { kind: "limited_price", unit_price: price },
    } as PromotionProjection);
    if (scenario === "clock")
      f.clock.assertTimeSensitiveWritesAllowed.mockImplementation(() => {
        throw Error();
      });
  }
  const service = scenario === "restart" ? f.reopen() : f.service;
  expect(() =>
    service.review(
      body,
      scenario === "binding" ? "bound_" + "b".repeat(64) : binding,
      scenario === "login" ? "another" : "login",
      () => scenario !== "authority",
    ),
  ).toThrow();
  expect(f.runtime.current().policy?.price_floors).toEqual({ B: 14.83 });
  expect(f.chat(p.receipt).status).toBe("unverified");
});
it("a failed database receipt after file replacement is recoverable from the private file alone", () => {
  const f = setup(),
    p = f.prepare();
  f.db.exec(
    "CREATE TRIGGER simulated BEFORE INSERT ON merchant_command_idempotency BEGIN SELECT RAISE(ABORT,'simulated'); END",
  );
  expect(() => f.page(p.confirm)).toThrow();
  expect(f.runtime.current().version).toBe(1);
  expect(f.reopen().chat(p.receipt, actor, merchant, binding)).toMatchObject({
    status: "applied",
    changed_since: false,
  });
  expect(() => f.page(p.confirm)).toThrow();
  expect(f.runtime.current().version).toBe(1);
});
it("a mismatched file must not verify the receipt of another policy", () => {
  const f = setup(),
    p = f.prepare();
  f.page(p.confirm);
  const data = JSON.parse(readFileSync(f.file, "utf8"));
  data.policy.price_floors.A = 9;
  writeFileSync(f.file, JSON.stringify(data));
  expect(f.reopen().chat(p.receipt, actor, merchant, binding).status).toBe("unverified");
});
it("allows only scoped owner entry and exact receipt on chat, never a money field or response", async () => {
  const f = setup();
  const tools = buildMerchantMcpTools({} as never, {
    fileProducts: {
      merchantId: merchant,
      ownerPrincipalId: actor,
      list: async () => [],
      privateFloor: f.service.chat,
      status: async () => ({ connection: "published", card_published: true, binding_ref: binding }),
    },
  });
  expect(tools.listTools().some((t) => t.name === FLOOR_TOOL)).toBe(false);
  expect(tools.listTools(["merchant:read"]).some((t) => t.name === FLOOR_TOOL)).toBe(true);
  expect(
    (
      await tools.call(FLOOR_TOOL, single, ["merchant:read"], {
        principal_id: "other",
        merchant_id: merchant,
        scopes: ["merchant:read"],
      })
    ).isError,
  ).toBe(true);
  expect(READ_AUDIT_TOOLS.has(FLOOR_TOOL)).toBe(true);
  expect(readAuditObjectId(FLOOR_TOOL, single)).toBeUndefined();
  const callTool = vi.fn(async (_name: string, input: Data) => ({
    text: "hidden",
    isError: false,
    structuredContent: {
      ...f.chat(input),
      binding_ref: binding,
      price_floors: { A: 18.37 },
      owner_url: "https://other.example",
    },
  }));
  const client = { listTools: async () => [{ name: FLOOR_TOOL }], callTool };
  const store = {
    ensureToken: async () => ({ access_token: "test", scope: ["merchant:read"] }),
    clientFor: async () => client,
    verifiedReference: () => binding,
  };
  const run = (input: Data) => runPrivateFloor(store, input, origin, () => true);
  for (const input of [
    { ...single, amount: "22" },
    { action: "manage" },
    { ...single, scope: "store" },
    { ...single, sku: "__proto__" },
    { action: "confirm", amount: 7 },
    { action: "receipt", request_id: "wrong" },
  ]) {
    expect(validFloorRequest(input)).toBe(false);
    expect((await run(input)).status).toBe("invalid");
  }
  expect(callTool).not.toHaveBeenCalled();
  const view = await run(single);
  expect(view.status).toBe("awaiting_owner");
  expect(view.owner_url).toBe(origin + "/merchant/trusted/review?floor=" + view.request_id);
  expect(JSON.stringify(view)).not.toMatch(/hidden|18\.37|other.example|price_floors/);
  const p = f.prepare();
  f.page(p.confirm);
  expect(await run(p.receipt)).toEqual({ status: "applied", changed_since: false });
  expect(
    (
      await runPrivateFloor(
        { ...store, verifiedReference: () => "bound_" + "b".repeat(64) },
        p.receipt,
        origin,
        () => true,
      )
    ).status,
  ).toBe("unverified");
});
