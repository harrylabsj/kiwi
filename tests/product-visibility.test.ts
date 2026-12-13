import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createVisibilityController } from "../src/cloud/product-visibility.js";
import type { CloudProductTable } from "../src/cloud/product-source.js";
import { runListingCommand } from "../src/workbuddy-adapter/product-command.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-listing-state-"));
  dirs.push(dir);
  const now = () => new Date("2026-12-13T00:00:00Z");
  const table: CloudProductTable = {
    schema_version: "0.1.2",
    runtime_owner_id: "owner",
    merchant_id: "merchant",
    generated_at: now().toISOString(),
    source: "merchant_upload",
    products: ["A", "B"].map((sku) => ({
      sku,
      status: "active",
      unit: "件",
      currency: "CNY",
      title: "测试" + sku,
      category: "tools",
      stock: 5,
      price: 25,
      valid_until: "2030-10-02T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    })),
  };
  const state = {
    table,
    scope: "one",
    status: "ACTIVE",
    hold: false,
    digest: "a".repeat(64),
    operating: true,
    capacity: true,
    unreachable: false,
  };
  const withdraw = vi.fn(async (_key: string) => {
    expect(state.table.products[0]!.status).toBe("paused");
    state.status = "WITHDRAWN";
  });
  const restore = vi.fn(async (_key: string) => {
    expect(state.table.products[0]!.status).toBe("paused");
    state.status = "ACTIVE";
    state.digest = "b".repeat(64);
  });
  const open = () =>
    createVisibilityController({
      owner: "owner",
      dataDir: dir,
      now,
      operating: () => state.operating,
      save: (next) => {
        state.table = next;
      },
      read: async (sku, actor) => {
        if (state.unreachable) throw Error("offline");
        const row = state.table.products.find((r) => r.sku === sku);
        if (!row) return undefined;
        return {
          scope: state.scope + actor,
          table: structuredClone(state.table),
          row: { ...row },
          listingId: "lst_original",
          digest: state.digest,
          state: state.status,
          hold: state.hold,
          category: "tools",
          slots: { enabled: true, used: state.capacity ? 0 : 1, total: 1 },
          withdraw,
          restoration: () => ({ digest: "b".repeat(64), send: restore }),
        };
      },
    });
  const status = async () => open()({ sku: "A", action: "status" }, "owner");
  const request = async (action: string) => ({
    sku: "A",
    action,
    expected_revision: (await status()).revision,
  });
  return { state, withdraw, restore, open, status, request };
}
describe("店内报价与目录上下架", () => {
  it("本机先停报价，远端回执丢失后以同一版本查证，重复请求不新增写入", async () => {
    const { state, withdraw, restore, open, request } = setup();
    const other = structuredClone(state.table.products[1]);
    const args = await request("withdraw");
    withdraw.mockImplementationOnce(async () => {
      state.status = "WITHDRAWN";
      state.unreachable = true;
      throw Error("response lost");
    });
    expect(await open()(args, "owner")).toMatchObject({
      status: "unknown",
      local_status: "paused",
    });
    state.unreachable = false;
    expect(await open()(args, "owner")).toMatchObject({ status: "succeeded", replay: true });
    expect(withdraw).toHaveBeenCalledTimes(1);
    const active = await request("restore");
    restore.mockImplementationOnce(async () => {
      state.status = "ACTIVE";
      state.digest = "b".repeat(64);
      state.unreachable = true;
    });
    expect((await open()(active, "owner")).status).toBe("unknown");
    expect(state.table.products[0]!.status).toBe("paused");
    state.unreachable = false;
    expect(await open()(active, "owner")).toMatchObject({
      status: "succeeded",
      replay: true,
      local_status: "active",
    });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(state.table.products[1]).toEqual(other);
    expect((await open()(args, "owner")).status).toBe("blocked");
  });
  it("只有明确要求续办才复用原键重发，绝不自动对新商品版本操作", async () => {
    const { withdraw, open, request, state } = setup();
    const args = await request("withdraw");
    expect(await open()({ ...args, retry: true }, "owner")).toMatchObject({
      code: "ORIGINAL_REQUEST_REQUIRED",
    });
    withdraw.mockRejectedValueOnce(Error("lost"));
    expect(await open()(args, "owner")).toMatchObject({
      status: "pending",
      local_status: "paused",
      publication_state: "ACTIVE",
    });
    expect((await open()(args, "owner")).status).toBe("pending");
    expect(withdraw).toHaveBeenCalledTimes(1);
    expect((await open()({ ...args, retry: true }, "owner")).status).toBe("succeeded");
    expect(withdraw.mock.calls[1]![0]).toBe(withdraw.mock.calls[0]![0]);
    state.digest = "f".repeat(64);
    expect((await open()({ ...args, retry: true }, "owner")).status).not.toBe("succeeded");
  });
  it("名额已满、营业暂停、平台治理、过期、换绑、换人、商品内容变化均不恢复", async () => {
    const { open, state, restore, request } = setup();
    await open()(await request("withdraw"), "owner");
    const args = await request("restore");
    expect((await open()(args, "other")).status).toBe("blocked");
    for (const change of [
      { capacity: false },
      { hold: true },
      { operating: false },
      { status: "SUSPENDED" },
      { scope: "another" },
      { digest: "f".repeat(64) },
    ]) {
      const original = { ...state };
      Object.assign(state, change);
      expect((await open()(args, "owner")).status).toBe("blocked");
      Object.assign(state, original);
    }
    state.table.products[0]!.price = 19;
    expect((await open()(args, "owner")).status).toBe("blocked");
    state.table.products[0]!.valid_until = "2020-01-01T00:00:00Z";
    expect((await open()(await request("restore"), "owner")).status).toBe("blocked");
    expect(state.table.products[0]!.status).toBe("paused");
    expect(restore).not.toHaveBeenCalled();
  });
  it("目录显示已上架但摘要不符时不恢复本店报价", async () => {
    const { open, state, restore, request } = setup();
    await open()(await request("withdraw"), "owner");
    restore.mockImplementationOnce(async () => {
      state.status = "ACTIVE";
      state.digest = "f".repeat(64);
    });
    expect((await open()(await request("restore"), "owner")).status).toBe("pending");
    expect(state.table.products[0]!.status).toBe("paused");
  });
  it("旧授权不能上下架，回执不一致时桌面不报成功", async () => {
    const input = { action: "restore", sku: "A", expected_revision: "sha256:" + "a".repeat(64) };
    const callTool = vi.fn(async () => ({
      text: "",
      isError: false,
      structuredContent: {
        status: "succeeded",
        action: "restore",
        sku: "A",
        revision: input.expected_revision,
        local_status: "paused",
        publication_state: "ACTIVE",
        governance_blocked: false,
      },
    }));
    const scope = ["merchant:read", "merchant:excel-publish", "merchant:product-edit"];
    const store = {
      ensureToken: async () => ({ scope }),
      clientFor: async () => ({
        listTools: async () => [{ name: "kiwi_merchant_change_listing" }],
        callTool,
      }),
    };
    expect((await runListingCommand(store, input)).status).toBe("blocked");
    expect(callTool).not.toHaveBeenCalled();
    scope.push("merchant:listing-manage");
    expect((await runListingCommand(store, input)).status).toBe("unknown");
    expect(callTool).toHaveBeenCalledTimes(1);
  });
});
