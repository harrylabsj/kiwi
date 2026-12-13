import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { publicationWorkbook } from "./helpers/publication-workbook.js";
import { singleSheetXlsx } from "../src/fs/office-xml.js";
import { openingExcel } from "../src/workbuddy-adapter/opening-excel.js";
import { publishSelectedWorkbook } from "../src/workbuddy-adapter/publish-excel.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function book(price = "19.95", memo = "private") {
  const row = (i: number, values: string[]) =>
    '<row r="' +
    i +
    '">' +
    values
      .map(
        (v, j) =>
          '<c r="' +
          String.fromCharCode(65 + j) +
          i +
          '" t="inlineStr"><is><t>' +
          v +
          "</t></is></c>",
      )
      .join("") +
    "</row>";
  return singleSheetXlsx(
    "新品",
    "<worksheet><sheetData>" +
      row(1, ["商品名", "单价", "内部备注"]) +
      row(3, ["款式A", price, memo]) +
      "</sheetData></worksheet>",
  );
}
const opening = "install_" + "f".repeat(64);
const receipt = {
  status: "succeeded",
  operation: "a".repeat(64),
  saved: true,
  published: 1,
  pending: 0,
  failed: 0,
  rows: [{ row: 3, status: "succeeded", action: "added", source: "private" }],
  buyer_search: { row: 3, state: "found", token: "private" },
  secret: "private",
};
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-first-batch-"));
  dirs.push(dir);
  const file = join(dir, "首批款式.xlsx");
  writeFileSync(file, book());
  const state = join(dir, "first-excel.enc");
  let now = Date.now();
  let binding: { clientId: string; openingId: string; excelSelection: string } | undefined;
  const batch = () =>
    openingExcel({
      dir,
      secret: () => "k".repeat(43),
      now: () => now,
      write: (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 }),
      hasToken: () => !!binding,
      binding: () => binding,
    });
  const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({
    isError: false,
    text: "",
    structuredContent: receipt as Record<string, unknown>,
  }));
  const listTools = vi.fn(async () => [{ name: "kiwi_merchant_publish_excel" }]);
  const store = {
    storeSnapshot: vi.fn(async () => ({ status: "ready_for_excel", local_products: 0 })),
    ensureToken: vi.fn(async () => ({ scope: ["merchant:read", "merchant:excel-publish"] })),
    clientFor: async () => ({ listTools, callTool }),
  };
  const bind = (id: string, target = opening, clientId = "test") =>
    (binding = { excelSelection: id, openingId: target, clientId });
  async function start() {
    const result = await batch().prepare(file);
    expect(result.status).toBe("awaiting_opening");
    const id = result.selection as string;
    expect(await batch().attach(id, opening)).toBe(true);
    const original = bind(id);
    return { id, run: () => batch().resume(id, original, store) };
  }
  return {
    file,
    state,
    batch,
    store,
    listTools,
    callTool,
    bind,
    start,
    expire: () => {
      now += 1800000;
    },
  };
}
it("部署前只核对本机选单，换表、取消、已有授权或关联其他开店请求一律拦截", async () => {
  const f = fixture();
  expect(await f.batch().checkBeforeDeployment()).toEqual({ status: "verified" });
  const id = (await f.batch().prepare(f.file)).selection as string;
  const check = () => f.batch().checkBeforeDeployment(id);
  expect(await check()).toEqual({ status: "verified" });
  expect(await f.batch().checkBeforeDeployment()).toMatchObject({
    code: "OTHER_SELECTION_PENDING",
  });
  writeFileSync(f.file, book("20.00"));
  expect(await check()).toMatchObject({ code: "FILE_CHANGED" });
  await f.batch().cancel(id);
  expect(await check()).toMatchObject({ code: "SELECTION_NOT_ACTIVE" });
  const other = (await f.batch().prepare(f.file)).selection as string;
  await f.batch().attach(other, opening);
  expect(await f.batch().checkBeforeDeployment(other)).toMatchObject({
    code: "SELECTION_NOT_ACTIVE",
  });
  f.bind(other);
  expect(await f.batch().checkBeforeDeployment(other)).toMatchObject({
    code: "CHECK_ORIGINAL_STORE",
  });
  expect(f.callTool).not.toHaveBeenCalled();
});
it("原店撤销只匹配原选择和本机授权，不能误删另一店的选单", async () => {
  const f = fixture();
  const { id, run } = await f.start();
  const inspect = (withdraw: boolean) => f.batch().originalSelection(id, opening, withdraw);
  expect(await inspect(false)).toEqual({ status: "pending" });
  f.bind(id, "install_" + "1".repeat(64));
  expect(await inspect(true)).toMatchObject({ code: "CHECK_ORIGINAL_STORE" });
  f.bind(id);
  expect(await f.batch().originalSelection("xsel_" + "a".repeat(48), opening, true)).toMatchObject({
    status: "blocked",
  });
  expect(await inspect(false)).toEqual({ status: "pending" });
  expect(await inspect(true)).toEqual({ status: "cancelled", uploaded: false });
  expect(await inspect(true)).toEqual({ status: "inactive" });
  expect(await run()).toMatchObject({ code: "SELECTION_NOT_ACTIVE" });
  expect(f.callTool).not.toHaveBeenCalled();
});
it("没有授权也只允许撤回原安装对应的选择，过期记录不能作为已撤回的证据", async () => {
  const f = fixture();
  const id = (await f.batch().prepare(f.file)).selection as string;
  expect(await f.batch().attach(id, opening)).toBe(true);
  expect(await f.batch().originalSelection(id, "install_" + "a".repeat(64), true)).toMatchObject({
    status: "blocked",
  });
  expect(existsSync(f.state)).toBe(true);
  f.expire();
  expect(await f.batch().originalSelection(id, opening, true)).toEqual({ status: "inactive" });
});
it("离线选择只存加密文件引用，错误表和已有绑定都不会创建待发布单", async () => {
  const f = fixture();
  writeFileSync(f.file, book("invalid"));
  expect(await f.batch().prepare(f.file)).toMatchObject({
    status: "invalid",
    uploaded: false,
    rows: [{ row: 3 }],
  });
  expect(existsSync(f.state)).toBe(false);
  writeFileSync(f.file, book());
  f.bind("old");
  expect(await f.batch().prepare(f.file)).toMatchObject({ code: "CHECK_ORIGINAL_STORE" });
  expect(existsSync(f.state)).toBe(false);
});
it("选择只关联一个安装请求，同文件选两次不重开，不暴露路径或表格", async () => {
  const f = fixture();
  const selected = await f.batch().prepare(f.file);
  const id = selected.selection as string;
  expect(JSON.stringify(selected) + readFileSync(f.state, "utf8")).not.toMatch(
    /首批款式|款式A|private|19\.95/,
  );
  expect(await f.batch().prepare(f.file)).toEqual(selected);
  expect(await f.batch().attach(id, opening)).toBe(true);
  expect(await f.batch().attach(id, "another-store")).toBe(false);
  expect(await f.batch().attach("wrong", opening)).toBe(false);
  writeFileSync(f.file, book("7"));
  expect(await f.batch().prepare(f.file)).toMatchObject({ code: "OTHER_SELECTION_PENDING" });
  expect(await f.batch().cancel(id)).toEqual({ status: "cancelled", uploaded: false });
  expect(await f.batch().attach(id, opening)).toBe(false);
  expect(existsSync(f.state)).toBe(false);
});
it.each(["price", "ignored"])(
  "授权期间文件发生变化，连忽略列的变化也停止首发 %s",
  async (change) => {
    const f = fixture();
    const { run } = await f.start();
    writeFileSync(f.file, change === "price" ? book("22") : book("19.95", "changed"));
    expect(await run()).toEqual({ status: "blocked", code: "FILE_CHANGED" });
    expect(existsSync(f.state)).toBe(false);
    expect(f.callTool).not.toHaveBeenCalled();
  },
);
it("只认原实例、本机授权、可用空表和本人许可，不给现有店铺追加商品", async () => {
  const f = fixture();
  const { run, id } = await f.start();
  f.bind(id, "other");
  expect(await run()).toMatchObject({ code: "SELECTION_NOT_ACTIVE" });
  expect(f.store.storeSnapshot).not.toHaveBeenCalled();
  f.bind(id);
  f.store.storeSnapshot.mockResolvedValueOnce({ status: "connected", local_products: 0 });
  expect(await run()).toMatchObject({ status: "blocked" });
  f.store.storeSnapshot.mockResolvedValueOnce({ status: "ready_for_excel", local_products: 1 });
  expect(await run()).toMatchObject({ code: "CHECK_EXISTING_PRODUCTS" });
  f.store.ensureToken.mockResolvedValueOnce({ scope: ["merchant:read"] });
  expect(await run()).toMatchObject({ code: "EXCEL_AUTHORIZATION_REQUIRED" });
  expect(f.callTool).not.toHaveBeenCalled();
  expect(await run()).toMatchObject({ status: "succeeded" });
});
it.each(["cancel", "expire", "replace", "host-withdraw"])(
  "等待工具响应时取消、过期或换店均不派发 %s",
  async (mode) => {
    const f = fixture();
    const { run, id } = await f.start();
    f.listTools.mockImplementationOnce(async () => {
      if (mode === "host-withdraw")
        expect(await f.batch().originalSelection(id, opening, true)).toEqual({
          status: "cancelled",
          uploaded: false,
        });
      if (mode === "expire") f.expire();
      if (mode === "cancel") await f.batch().cancel(id);
      if (mode === "replace") f.bind(id, opening, "next-client");
      return [{ name: "kiwi_merchant_publish_excel" }];
    });
    expect(await run()).toMatchObject({ status: "blocked" });
    expect(f.callTool).not.toHaveBeenCalled();
  },
);
it("并发提交只发一次，重启后仅取行级回执，不再访问本地工作簿", async () => {
  const f = fixture();
  const { run, id } = await f.start();
  const results = await Promise.all([run(), run()]);
  expect(results.some((r) => r.status === "succeeded")).toBe(true);
  expect(f.callTool).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.callTool.mock.calls)).not.toMatch(/首批款式|private|xsel_|install_/);
  expect(f.callTool.mock.calls[0]![1].update_existing).toBe(false);
  writeFileSync(f.file, "no longer a workbook");
  const replay = await run();
  expect(replay).toMatchObject({
    status: "succeeded",
    local_replay: true,
    published: 1,
    buyer_search: { row: 3, state: "found" },
  });
  expect(JSON.stringify(replay)).not.toMatch(/private|首批款式/);
  expect(await f.batch().originalSelection(id, opening, true)).toEqual({ status: "dispatched" });
  expect(await run()).toMatchObject({ local_replay: true, published: 1 });
  expect(await f.batch().cancel(id)).toMatchObject({ code: "ALREADY_DISPATCHED" });
  expect(f.callTool).toHaveBeenCalledTimes(1);
});
it("请求返回前丢失连接或进程只写下派发标记，重启不重发", async () => {
  const f = fixture();
  const { run } = await f.start();
  let marker = "";
  f.callTool.mockImplementationOnce(async () => {
    marker = readFileSync(f.state, "utf8");
    throw Error("transport");
  });
  expect(await run()).toMatchObject({ status: "unknown" });
  expect(await run()).toMatchObject({ status: "unknown", local_replay: true });
  writeFileSync(f.state, marker);
  expect(await run()).toEqual({ status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" });
  expect(f.callTool).toHaveBeenCalledTimes(1);
});
it("云端已收到请求但客户端丢了回包，重启只发送摘要，按原批次核实", async () => {
  const f = fixture();
  const { id, run } = await f.start();
  f.callTool.mockRejectedValueOnce(Error("lost reply"));
  expect(await run()).toMatchObject({ status: "unknown" });
  writeFileSync(f.file, "deleted or replaced");
  f.listTools.mockResolvedValue([{ name: "kiwi_merchant_excel_receipt" }]);
  f.callTool.mockImplementation(async (name, args) => {
    expect(name).toBe("kiwi_merchant_excel_receipt");
    expect(args).toEqual({ batch: expect.stringMatching(/^[a-f0-9]{64}$/) });
    return {
      isError: false,
      text: "",
      structuredContent: { ...receipt, historical: true, replay: true, batch: args.batch },
    };
  });
  const checked = await run();
  const binding = { clientId: "test", openingId: opening, excelSelection: id };
  expect(await f.batch().confirmReceipt(id, binding, checked)).toMatchObject({
    historical: true,
    published: 1,
  });
  expect(await f.batch().confirmReceipt(id, binding, { ...checked, published: 3 })).toMatchObject({
    status: "unknown",
  });
  expect(checked).toMatchObject({
    status: "succeeded",
    historical: true,
    published: 1,
    rows: [{ row: 3 }],
  });
  expect(f.callTool.mock.calls.map(([name]) => name)).toEqual([
    "kiwi_merchant_publish_excel",
    "kiwi_merchant_excel_receipt",
  ]);
  f.callTool.mockResolvedValueOnce({
    isError: false,
    text: "",
    structuredContent: { ...receipt, historical: true, replay: true, batch: "0".repeat(64) },
  });
  expect(await run()).toMatchObject({ status: "unknown" });
});

it("损坏的加密记录不能自动重建或派发", async () => {
  const f = fixture();
  const { run } = await f.start();
  const env = JSON.parse(readFileSync(f.state, "utf8"));
  env.tag = Buffer.alloc(16).toString("base64");
  writeFileSync(f.state, JSON.stringify(env));
  await expect(run()).rejects.toThrow();
  expect(f.callTool).not.toHaveBeenCalled();
});
it("行号、状态、汇总必须一致，搜索证据只能指向本批成功行", async () => {
  const f = fixture();
  const run = () => publishSelectedWorkbook(f.file, false, f.store);
  for (const change of [
    { pending: 1 },
    { status: "partial" },
    { rows: [{ row: 9, status: "succeeded" }] },
    { failed: 1 },
  ]) {
    f.callTool.mockResolvedValueOnce({
      isError: false,
      text: "",
      structuredContent: { ...receipt, ...change },
    });
    expect(await run()).toMatchObject({ status: "unknown", code: "INVALID_PUBLICATION_RECEIPT" });
  }
  f.callTool.mockResolvedValueOnce({
    isError: false,
    text: "",
    structuredContent: { ...receipt, buyer_search: { row: 4, state: "found" } },
  });
  expect(await run()).not.toHaveProperty("buyer_search");
});

it("私有首批申请不能降级为直接命令，核验失败保留原表，恢复后只发一次", async () => {
  const f = fixture();
  const id = (await f.batch().prepare(f.file)).selection as string;
  expect(await f.batch().attach(id, opening, true)).toBe(true);
  expect(await f.batch().attach(id, opening, false)).toBe(false);
  const original = f.bind(id);
  const resume = (check?: () => Promise<boolean>) => f.batch().resume(id, original, f.store, check);
  expect(await resume()).toMatchObject({ code: "PRIVATE_OWNER_REQUIRED" });
  expect(f.store.storeSnapshot).not.toHaveBeenCalled();
  for (const check of [
    async () => false,
    async () => {
      throw Error("unavailable");
    },
  ]) {
    expect(await resume(check)).toMatchObject({ code: "OWNER_CONTEXT_UNVERIFIED" });
    expect(await f.batch().originalSelection(id, opening, false)).toEqual({ status: "pending" });
  }
  expect(f.callTool).not.toHaveBeenCalled();
  const current = vi.fn(async () => true);
  expect(await resume(current)).toMatchObject({ status: "succeeded" });
  expect(await resume(current)).toMatchObject({ status: "succeeded", local_replay: true });
  expect(current).toHaveBeenCalledTimes(1);
  expect(f.callTool).toHaveBeenCalledTimes(1);
});
it.each(["withdraw", "rebind", "expire"])(
  "核对宿主期间 %s，迟到的正常结果不得恢复上传",
  async (mode) => {
    const f = fixture();
    const id = (await f.batch().prepare(f.file)).selection as string;
    expect(await f.batch().attach(id, opening, true)).toBe(true);
    const original = f.bind(id);
    const result = await f.batch().resume(id, original, f.store, async () => {
      if (mode === "withdraw")
        expect(await f.batch().originalSelection(id, opening, true)).toEqual({
          status: "cancelled",
          uploaded: false,
        });
      if (mode === "rebind") f.bind(id, "install_" + "8".repeat(64));
      if (mode === "expire") f.expire();
      return true;
    });
    expect(result).toMatchObject({ code: "SELECTION_NOT_ACTIVE" });
    expect(f.callTool).not.toHaveBeenCalled();
  },
);

it("首批选单绑定具体工作表，重启不重选，不允许同文件换页", async () => {
  const f = fixture();
  writeFileSync(f.file, publicationWorkbook());
  expect(await f.batch().prepare(f.file)).toMatchObject({ code: "WORKSHEET_REQUIRED" });
  expect(existsSync(f.state)).toBe(false);
  const id = (await f.batch().prepare(f.file, "商品 & 新品")).selection as string;
  expect(id).toMatch(/^xsel_/);
  expect(readFileSync(f.state, "utf8")).not.toContain("新品");
  expect(await f.batch().prepare(f.file, "内部成本")).toMatchObject({
    code: "OTHER_SELECTION_PENDING",
  });
  expect(await f.batch().checkBeforeDeployment(id)).toMatchObject({ status: "verified" });
  expect(await f.batch().attach(id, opening)).toBe(true);
  const original = f.bind(id);
  f.callTool.mockResolvedValueOnce({
    isError: false,
    text: "",
    structuredContent: {
      ...receipt,
      buyer_search: { row: 4, state: "found" },
      rows: [{ row: 4, status: "succeeded", action: "added" }],
    },
  });
  const result = await f.batch().resume(id, original, f.store);
  expect(result).toMatchObject({ status: "succeeded", rows: [{ row: 4 }] });
  expect(f.callTool.mock.calls[0]![1].sheet).toMatchObject({
    numbers: [4],
    rows: [["公开商品", "19.95"]],
  });
  expect(JSON.stringify(f.callTool.mock.calls)).not.toMatch(/内部|保密|新品/);
  expect(await f.batch().resume(id, original, f.store)).toMatchObject({ local_replay: true });
  expect(f.callTool).toHaveBeenCalledTimes(1);
});

it("同次开店回执只交回已核对原单的逐行结果，隐藏操作凭据并拒绝换店或篡改", async () => {
  const f = fixture();
  const { id, run } = await f.start();
  const result = await run();
  const binding = { clientId: "test", openingId: opening, excelSelection: id };
  const confirm = (value: Record<string, unknown>) => f.batch().confirmReceipt(id, binding, value);
  const safe = await confirm(result);
  expect(safe).toMatchObject({
    status: "succeeded",
    published: 1,
    rows: [{ row: 3, status: "succeeded" }],
  });
  expect(JSON.stringify(safe)).not.toMatch(/operation|token|retry_ref|private|xsel_|install_/);
  for (const invalid of [
    { ...result, published: 20 },
    { ...result, rows: [{ row: 4, status: "succeeded" }] },
    { ...result, secret: "private" },
    { ...result, historical: true, replay: true },
  ])
    expect(await confirm(invalid)).toEqual({ status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" });
  expect(await confirm(await run())).toMatchObject({ local_replay: true, published: 1 });
  f.bind(id, "install_" + "1".repeat(64));
  expect(await confirm(result)).toMatchObject({ status: "unknown" });
  f.bind(id);
  f.expire();
  expect(await confirm(result)).toMatchObject({ status: "unknown" });
  expect(f.callTool).toHaveBeenCalledTimes(1);
});

it.each(["found", "wrong-batch", "changed-owner", "query-failed"])(
  "私有开店首批回包丢失仅自动核对同批一次 %s",
  async (fault) => {
    const f = fixture();
    const id = (await f.batch().prepare(f.file)).selection as string;
    await f.batch().attach(id, opening, true);
    const original = f.bind(id);
    f.listTools.mockResolvedValue([
      { name: "kiwi_merchant_publish_excel" },
      { name: "kiwi_merchant_excel_receipt" },
    ]);
    f.callTool.mockImplementation(async (name, args) => {
      if (name === "kiwi_merchant_publish_excel") throw Error("simulated loss");
      expect(name).toBe("kiwi_merchant_excel_receipt");
      expect(args).toEqual({
        batch: expect.stringMatching(/^[a-f0-9]{64}$/),
        verify_visibility: true,
      });
      if (fault === "changed-owner") f.bind(id, "install_" + "5".repeat(64));
      if (fault === "query-failed") throw Error("no receipt");
      return {
        isError: false,
        text: "",
        structuredContent: {
          ...receipt,
          replay: true,
          historical: true,
          batch: fault === "wrong-batch" ? "0".repeat(64) : args.batch,
          visibility_checked_at: "2026-12-12T10:00:00.000Z",
          rows: [{ row: 3, status: "succeeded", visibility: "found" }],
        },
      };
    });
    const run = () => f.batch().resume(id, original, f.store, async () => true);
    const result = await run();
    expect(f.callTool.mock.calls.map(([name]) => name)).toEqual([
      "kiwi_merchant_publish_excel",
      "kiwi_merchant_excel_receipt",
    ]);
    if (fault !== "found") {
      expect(result.status).toBe("unknown");
      return;
    }
    const confirmed = await f.batch().confirmReceipt(id, original, result);
    expect(confirmed).toMatchObject({
      status: "succeeded",
      historical: true,
      rows: [{ row: 3, visibility: "found" }],
    });
    const replay = await run();
    expect(await f.batch().confirmReceipt(id, original, replay)).toMatchObject({
      local_replay: true,
      historical: true,
    });
    expect(f.callTool).toHaveBeenCalledTimes(2);
  },
);

it.each([true, false])("续查原单期间换店，不返回云端或旧缓存的行信息 %s", async (found) => {
  const f = fixture();
  const { run } = await f.start();
  f.callTool.mockRejectedValueOnce(Error("lost"));
  expect(await run()).toMatchObject({ status: "unknown" });
  f.listTools.mockResolvedValue([{ name: "kiwi_merchant_excel_receipt" }]);
  f.callTool.mockImplementationOnce(async (_name, args) => {
    f.bind("xsel_" + "f".repeat(48), "install_" + "4".repeat(64));
    return {
      isError: !found,
      text: "",
      structuredContent: { ...receipt, batch: args.batch, historical: true, replay: true },
    };
  });
  expect(await run()).toEqual({ status: "blocked", code: "SELECTION_NOT_ACTIVE" });
  expect(f.callTool).toHaveBeenCalledTimes(2);
});

it.each(["price", "ignored", "deleted", "unchanged"])(
  "最后一次店主核验期间发生 %s，只有原工作簿可以提交",
  async (change) => {
    const f = fixture();
    const id = (await f.batch().prepare(f.file)).selection as string;
    expect(await f.batch().attach(id, opening, true)).toBe(true);
    const original = f.bind(id);
    const rememberExcel = vi.fn(async () => undefined);
    const bytes = readFileSync(f.file);
    const result = await f.batch().resume(id, original, { ...f.store, rememberExcel }, async () => {
      if (change === "deleted") rmSync(f.file);
      else
        writeFileSync(
          f.file,
          change === "price"
            ? book("28.95")
            : change === "ignored"
              ? book("19.95", "changed")
              : bytes,
        );
      return true;
    });
    if (change === "unchanged") {
      expect(result.status).toBe("succeeded");
      expect(f.callTool).toHaveBeenCalledTimes(1);
      expect(rememberExcel).toHaveBeenCalledTimes(1);
    } else {
      expect(result).toEqual({ status: "blocked", code: "FILE_CHANGED" });
      expect(await f.batch().originalSelection(id, opening, false)).toEqual({ status: "inactive" });
      expect(f.callTool).not.toHaveBeenCalled();
      expect(rememberExcel).not.toHaveBeenCalled();
    }
  },
);
it("换表时如另一进程已经提交，不把已发批次报告成未发，仍可按原单回查", async () => {
  const f = fixture();
  const { id, run } = await f.start();
  const original = f.bind(id);
  const result = await f.batch().resume(id, original, {
    ...f.store,
    storeSnapshot: async () => {
      expect((await run()).status).toBe("succeeded");
      writeFileSync(f.file, book("24.95"));
      return { status: "ready_for_excel", local_products: 0 };
    },
  });
  expect(result).toEqual({ status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" });
  expect(await run()).toMatchObject({ status: "succeeded", local_replay: true });
  expect(f.callTool).toHaveBeenCalledTimes(1);
});
