import { expect, it, vi, describe } from "vitest";
import { runInventory } from "../src/workbuddy-adapter/inventory.js";
import type { MerchantAuthorization } from "../src/auth/merchant-authorization.js";
import { readFileProducts } from "../src/mcp/file-product-tools.js";
import { productRevision } from "../src/cloud/product-edit.js";
import type { CloudProductRecord } from "../src/cloud/product-source.js";

const now = Date.parse("2026-12-13T16:00:00.000Z");
const ref = "bound_" + "1".repeat(64);
const row: CloudProductRecord = {
  sku: "工具-2",
  title: "private-title",
  currency: "CNY",
  unit: "件",
  price: 22,
  stock: 8,
  updated_at: new Date(now - 90000).toISOString(),
  status: "active",
  valid_until: new Date(now + 360000).toISOString(),
};
type Data = Record<string, unknown>;
function fixture(patch: Data = {}, snapshot: Data = {}, detail: Data = {}, body: Data = {}) {
  const r = { ...row, ...patch };
  const product = {
    ...r,
    stock: r.stock ?? null,
    paused: r.status === "paused",
    revision: productRevision("tenant", r),
    ...detail,
  };
  const result = {
    binding_ref: ref,
    source_declaration: "different",
    source: "file-product-table",
    snapshot: {
      sku: r.sku,
      stock: r.stock ?? null,
      unit: r.unit,
      updated_at: r.updated_at,
      valid_until: r.valid_until,
      paused: r.status === "paused",
      revision: productRevision("tenant", r),
      observed_at: new Date(now).toISOString(),
      private: "hidden",
      ...snapshot,
    },
    ...body,
  };
  const callTool = vi.fn(async (name: string) => ({
    isError: false,
    text: "hidden",
    structuredContent: name.endsWith("_product")
      ? { source: "file-product-table", product }
      : result,
  }));
  const listTools = vi.fn(async () => [
    {
      name: "kiwi_merchant_get_inventory",
      inputSchema: { properties: { verify_store: { type: "boolean" } } },
    },
    { name: "kiwi_merchant_get_product" },
  ]);
  const ensureToken = vi.fn(async () => ({ access_token: "hidden", scope: ["merchant:read"] }));
  const current = vi.fn(() => true);
  const store = {
    ensureToken,
    clientFor: async () => ({ listTools, callTool }),
    verifiedReference: () => ref,
  };
  return {
    current,
    ensureToken,
    callTool,
    listTools,
    run: (data: Data = { sku: row.sku, quantity: 8 }) =>
      runInventory(store, data, current, () => now),
  };
}
describe("WorkBuddy original store inventory", () => {
  it.each([
    [undefined, "unknown"],
    [0, "empty"],
    [7, "below_requested"],
    [8, "covers_requested"],
    [9, "covers_requested"],
  ] as const)(
    "compares recorded stock %s without reserving or quoting",
    async (stock, comparison) => {
      const a = fixture({ stock });
      const answer = await a.run();
      expect(answer).toMatchObject({
        status: "verified",
        source: "file-product-table",
        source_declaration: "different",
        comparison,
        recorded_stock: stock ?? null,
        unit: "件",
        quantity: 8,
        record_updated_at: row.updated_at,
      });
      expect(JSON.stringify(answer)).not.toMatch(
        /private|hidden|price|revision|bound_|sha256|merchant_id/,
      );
      expect(a.callTool.mock.calls).toEqual([
        ["kiwi_merchant_get_product", { sku: row.sku }],
        ["kiwi_merchant_get_inventory", { sku: row.sku, verify_store: true }],
      ]);
    },
  );
  it("does not invent a requested quantity", async () => {
    const answer = await fixture().run({ sku: row.sku });
    expect(answer.comparison).toBe("recorded");
    expect(answer).not.toHaveProperty("quantity");
  });
  it.each([{ status: "paused" }, { valid_until: new Date(now).toISOString() }])(
    "marks paused or expired inventory as historical",
    async (patch) => {
      expect(await fixture(patch).run()).toMatchObject({
        status: "verified",
        comparison: "inactive",
        recorded_stock: 8,
      });
    },
  );
  it.each([
    { sku: " " },
    { sku: "A", quantity: 0 },
    { sku: "A", quantity: 2.2 },
    { sku: "A", quantity: "5" },
    { sku: "A", quantity: Number.MAX_SAFE_INTEGER + 1 },
    { sku: "A", url: "file:invalid" },
    { sku: "A", stock: 88 },
  ])("rejects invalid or mutating inputs before reading", async (data) => {
    const a = fixture();
    expect((await a.run(data)).status).toBe("invalid");
    expect(a.ensureToken).not.toHaveBeenCalled();
  });
  it.each([
    [{ stock: -1 }],
    [{ stock: 1.5 }],
    [{ stock: Number.MAX_SAFE_INTEGER + 1 }],
    [{}, { stock: 7 }],
    [{}, { stock: undefined }],
    [{}, { sku: "other" }],
    [{}, { unit: "箱" }],
    [{}, { paused: true }],
    [{}, { revision: "sha256:" + "4".repeat(64) }],
    [{}, { updated_at: "invalid" }],
    [{}, { observed_at: new Date(now - 180000).toISOString() }],
    [{}, { updated_at: new Date(now + 180000).toISOString() }],
    [{}, { valid_until: new Date(now + 1).toISOString() }],
    [{}, {}, { revision: "" }],
    [{}, {}, {}, { binding_ref: "bound_" + "2".repeat(64) }],
    [{}, {}, {}, { source: "marketplace" }],
    [{}, {}, {}, { truncated: true }],
    [{}, {}, {}, { source_declaration: "unrecognized" }],
  ] as Data[][])("withholds counts for malformed, mixed or stale snapshots %#", async (...args) => {
    expect(await fixture(...args).run()).toEqual({
      status: "unverified",
      code: "RECHECK_STORE_INVENTORY",
    });
  });
  it("stops when the endpoint or grant changes, or the original runtime cannot verify the source", async () => {
    const a = fixture();
    a.current.mockReturnValueOnce(true).mockReturnValue(false);
    expect((await a.run()).status).toBe("unverified");
    expect(a.callTool).toHaveBeenCalledTimes(1);
    const b = fixture();
    b.ensureToken.mockResolvedValueOnce({ scope: ["merchant:read"], access_token: "rotated" });
    expect((await b.run()).status).toBe("unverified");
    const c = fixture();
    c.listTools.mockResolvedValueOnce([
      { name: "kiwi_merchant_get_inventory" },
      { name: "kiwi_merchant_get_product" },
    ]);
    expect((await c.run()).status).toBe("blocked");
    expect(c.callTool).not.toHaveBeenCalled();
  });
});
it("keeps legacy reads compatible and rejects duplicate, foreign, test or unavailable bound rows", async () => {
  const actor: MerchantAuthorization = {
    merchant_id: "shop",
    principal_id: "owner",
    scopes: ["merchant:read"],
  };
  const list = vi.fn(async () => [row]);
  const boundInventory = vi.fn(async () => ({
    rows: [row],
    bindingRef: ref,
    declaration: "unspecified" as const,
  }));
  const authority = { merchantId: "shop", ownerPrincipalId: "owner", list, boundInventory };
  const args = { sku: row.sku, verify_store: true };
  const read = () => readFileProducts(authority, actor, "inventory", args);
  expect(await read()).toMatchObject({
    source_declaration: "unspecified",
    binding_ref: ref,
    snapshot: { stock: 8, revision: productRevision("shop", row) },
  });
  expect(list).not.toHaveBeenCalled();
  await expect(
    readFileProducts(authority, { ...actor, merchant_id: "other" }, "inventory", args),
  ).rejects.toThrow();
  expect(boundInventory).toHaveBeenCalledTimes(1);
  for (const rows of [[row, row], [{ ...row, test: true }], []]) {
    boundInventory.mockResolvedValueOnce({ rows, bindingRef: ref, declaration: "unspecified" });
    await expect(read()).rejects.toThrow();
  }
  boundInventory.mockRejectedValueOnce(Error("private path"));
  await expect(read()).rejects.toThrow("暂时无法核实");
  expect(list).not.toHaveBeenCalled();
  const legacy = await readFileProducts(authority, actor, "inventory", { sku: row.sku });
  expect(legacy).not.toHaveProperty("binding_ref");
  expect(Object.keys(legacy.snapshot as Data).sort()).toEqual([
    "observed_at",
    "sku",
    "stock",
    "unit",
  ]);
});
