import { describe, expect, it, vi } from "vitest";
import { runProductCommand } from "../src/workbuddy-adapter/product-command.js";
import { EDIT_TOOL, RENEW_TOOL } from "../src/cloud/product-edit.js";

const revision = "sha256:" + "a".repeat(64);
const edit = { sku: "A", expected_revision: revision, changes: { stock: 0 } };
function mockStore(scope = ["merchant:read", "merchant:product-edit"]) {
  const callTool = vi.fn(
    async (
      _name: string,
      _args: Record<string, unknown>,
    ): Promise<{
      text: string;
      isError: boolean;
      structuredContent: Record<string, unknown>;
    }> => {
      throw new Error("unexpected request");
    },
  );
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({ listTools: async () => [{ name: EDIT_TOOL }], callTool }),
  };
  return { store, callTool };
}
const ok = (structuredContent: Record<string, unknown>) => ({
  text: "",
  isError: false,
  structuredContent,
});
describe("会话单品编辑", () => {
  it("同名只列出可选编号，不自动选择或写入", async () => {
    const { store, callTool } = mockStore();
    callTool.mockResolvedValueOnce(
      ok({
        source: "file-product-table",
        matched_title: "套装",
        total: 2,
        next_cursor: null,
        items: [
          { sku: "A", title: "套装", price: 10 },
          { sku: "B", title: "套装", price: 15 },
        ],
      }),
    );
    expect(await runProductCommand(store, "product", { title: "套装" })).toEqual({
      status: "blocked",
      code: "CHOOSE_SKU",
      total: 2,
      skus: ["A", "B"],
    });
    expect(callTool).toHaveBeenCalledTimes(1);
  });
  it("旧实例未验证名称筛选时不自动认定唯一商品", async () => {
    const { store, callTool } = mockStore();
    callTool.mockResolvedValueOnce(
      ok({
        source: "file-product-table",
        total: 1,
        next_cursor: null,
        items: [{ sku: "A", title: "套装" }],
      }),
    );
    expect(await runProductCommand(store, "product", { title: "套装" })).toMatchObject({
      code: "PRODUCT_UNVERIFIED",
    });
    expect(callTool).toHaveBeenCalledTimes(1);
  });
  it("仅 Excel 授权不能改单品，未授权不传商品值", async () => {
    const { store, callTool } = mockStore([
      "merchant:read",
      "merchant:excel-publish",
      "merchant:write",
    ]);
    expect((await runProductCommand(store, "edit-product", edit)).status).toBe("blocked");
    expect(callTool).not.toHaveBeenCalled();
  });
  it("写回响应与实际数据不符或丢失时不宣称成功，不自动重发", async () => {
    const { store, callTool } = mockStore();
    callTool
      .mockResolvedValueOnce(
        ok({
          saved: true,
          status: "succeeded",
          sku: "A",
          catalog_sync: "not_needed",
          published: 0,
          revision,
        }),
      )
      .mockResolvedValueOnce(
        ok({ source: "file-product-table", product: { sku: "A", revision, stock: 10 } }),
      );
    expect((await runProductCommand(store, "edit-product", edit)).status).toBe("unknown");
    expect(callTool).toHaveBeenCalledTimes(2);
    callTool.mockRejectedValueOnce(new Error("interrupted"));
    expect((await runProductCommand(store, "edit-product", edit)).status).toBe("unknown");
    expect(callTool).toHaveBeenCalledTimes(3);
  });
  it("任意地址、币种不明、过度精确的价格和审批字段不会送进实例", async () => {
    const { store, callTool } = mockStore();
    for (const changes of [
      { price: "1" },
      { price: "1.239", unit: "件", currency: "CNY" },
      { approved: true },
      { stock: -1 },
      { sku: "B" },
    ]) {
      expect((await runProductCommand(store, "edit-product", { ...edit, changes })).status).toBe(
        "invalid",
      );
    }
    expect(
      (await runProductCommand(store, "edit-product", { ...edit, url: "https://other.example" }))
        .status,
    ).toBe("invalid");
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("已核验的单品资料续期", () => {
  const input = { sku: "A", expected_revision: revision, extend_days: 30 };
  const next = "sha256:" + "9".repeat(64);
  const until = "2030-01-31T00:00:00.000Z";
  it("普通编辑权限不能续期，续期权限不能改价，同时指定期限和库存直接拒绝", async () => {
    const { store, callTool } = mockStore();
    expect(await runProductCommand(store, "renew-product", input)).toMatchObject({
      code: "RENEWAL_AUTHORIZATION_REQUIRED",
    });
    expect(await runProductCommand(store, "renew-product", { ...input, stock: 1 })).toMatchObject({
      status: "invalid",
    });
    const renewal = mockStore(["merchant:read", "merchant:product-renewal"]);
    expect(await runProductCommand(renewal.store, "edit-product", edit)).toMatchObject({
      status: "blocked",
    });
    expect(await runProductCommand(renewal.store, "renew-product", input)).toMatchObject({
      code: "RENEWAL_UNAVAILABLE",
    });
    expect(renewal.callTool).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });
  it.each(["ok", "stale", "paused", "wrong-day", "published", "wrong-sku", "disconnect"])(
    "仅准确匹配的本机回读可报成功 %s",
    async (mode) => {
      const { store, callTool } = mockStore(["merchant:read", "merchant:product-renewal"]);
      const runtime = {
        ...store,
        clientFor: async () => ({ listTools: async () => [{ name: RENEW_TOOL }], callTool }),
      };
      const valid_until = mode === "wrong-day" ? "2030-02-01T00:00:00.000Z" : until;
      const result = {
        status: "succeeded",
        sku: "A",
        saved: true,
        operation: "3".repeat(64),
        replay: false,
        revision: next,
        catalog_sync: "not_needed",
        published: mode === "published" ? 1 : 0,
        renewal: {
          at: "2029-09-09T00:00:00.000Z",
          prior: "2030-01-01T00:00:00.000Z",
          valid_until,
          paused: false,
        },
      };
      if (mode === "disconnect") callTool.mockRejectedValueOnce(Error("no reply"));
      else
        callTool.mockResolvedValueOnce(ok(result)).mockResolvedValueOnce(
          ok({
            source: "file-product-table",
            product: {
              sku: mode === "wrong-sku" ? "B" : "A",
              revision: mode === "stale" ? revision : next,
              paused: mode === "paused",
              valid_until,
              supply_note: "private",
            },
          }),
        );
      const answer = await runProductCommand(runtime, "renew-product", input);
      expect(answer).toMatchObject(
        mode === "ok"
          ? { status: "succeeded", valid_until: until, paused: false }
          : { status: "unknown" },
      );
      expect(JSON.stringify(answer)).not.toContain("private");
      expect(callTool.mock.calls.filter(([tool]) => tool === RENEW_TOOL)).toEqual([
        [RENEW_TOOL, input],
      ]);
    },
  );
});

describe("只读到期商品", () => {
  const observed_at = "2026-12-12T00:00:00.000Z";
  const page = {
    source: "file-product-table",
    observed_at,
    expires_within_days: 7,
    total: 2,
    expired_count: 1,
    count: 2,
    next_cursor: null,
    items: [
      {
        sku: "a",
        title: "甲",
        valid_until: observed_at,
        expired: true,
        paused: false,
        supply_note: "private",
      },
      {
        sku: "b",
        title: "乙",
        valid_until: "2026-12-19T00:00:00.000Z",
        expired: false,
        paused: true,
      },
    ],
  };
  it("核对过期和到期日边界，保留暂停状态，不改商品", async () => {
    const { store, callTool } = mockStore(["merchant:read"]);
    callTool.mockResolvedValueOnce(ok(page));
    const reply = await runProductCommand(store, "product", { expires_within_days: 7 });
    expect(reply).toMatchObject({
      status: "succeeded",
      expired_count: 1,
      expiring_count: 1,
      items: [
        { sku: "a", expired: true },
        { sku: "b", paused: true },
      ],
    });
    expect(JSON.stringify(reply)).not.toContain("private");
    expect(callTool.mock.calls).toEqual([
      ["kiwi_merchant_list_products", { expires_within_days: 7, cursor: "0", limit: 20 }],
    ]);
  });
  it("不把全表、错页、异常时间和旧实例未识别的筛选结果报成过期商品", async () => {
    const { store, callTool } = mockStore(["merchant:read"]);
    for (const extra of [
      { expires_within_days: undefined },
      { expired_count: 2 },
      { observed_at: "not-a-date" },
      { items: [page.items[0], page.items[0]] },
      { next_cursor: "1" },
      { items: [page.items[0], { ...page.items[1], valid_until: "2030-01-01T00:00:00.000Z" }] },
    ]) {
      callTool.mockResolvedValueOnce(ok({ ...page, ...extra }));
      expect(await runProductCommand(store, "product", { expires_within_days: 7 })).toMatchObject({
        status: "unknown",
      });
    }
    for (const extra of [
      { title: "a" },
      { sku: "b" },
      { extend_days: 3 },
      { cursor: "-2" },
      { expires_within_days: 0.01 },
      { limit: 21 },
    ]) {
      expect(
        await runProductCommand(store, "product", { expires_within_days: 7, ...extra }),
      ).toMatchObject({ status: "invalid" });
    }
    expect(callTool).toHaveBeenCalledTimes(6);
  });
});
