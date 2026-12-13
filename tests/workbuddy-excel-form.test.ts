import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, it, expect, vi } from "vitest";
import {
  workbookForm,
  workbookTool,
  workbookSchema,
} from "../src/workbuddy-adapter/workbook-form.js";
import { recentWorkbook } from "../src/workbuddy-adapter/recent-workbook.js";
import { publicationWorkbook } from "./helpers/publication-workbook.js";
import { singleSheetXlsx } from "../src/fs/office-xml.js";
import { publishSelectedWorkbook } from "../src/workbuddy-adapter/publish-excel.js";
import { McpServer } from "../src/mcp/server.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "form-input-"));
  dirs.push(dir);
  const file = join(dir, "私有表.xlsx");
  const book = (price: string) =>
    singleSheetXlsx(
      "商品",
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名称</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c><c r="C1" t="inlineStr"><is><t>进价</t></is></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>私有示例</t></is></c><c r="B4"><v>' +
        price +
        '</v></c><c r="C4"><v>101.25</v></c></row></sheetData></worksheet>',
    );
  writeFileSync(file, book("119.90"));
  const scope = ["merchant:read", "merchant:excel-publish"];
  let active = true;
  const context = {
    dir,
    issuer: "https://one.app.workbuddy.host",
    installation: "install_" + "a".repeat(64),
    secret: () => "9".repeat(48),
    current: () => active,
    write: (path: string, data: unknown) =>
      writeFileSync(path, JSON.stringify(data), { mode: 0o600 }),
  };
  const h = recentWorkbook(context);
  const success = {
    status: "succeeded",
    published: 1,
    saved: true,
    operation: "e".repeat(64),
    rows: [{ row: 4, status: "succeeded", action: "added" }],
  };
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => ({
    isError: false,
    text: "",
    structuredContent:
      name === "kiwi_merchant_excel_receipt"
        ? { ...success, batch: args.batch, replay: true, historical: true }
        : success,
  }));
  const store = {
    ensureToken: async () => ({ scope }),
    rememberExcel: h.rememberExcel,
    clientFor: async () => ({
      listTools: async () => [
        { name: "kiwi_merchant_excel_receipt" },
        { name: "kiwi_merchant_publish_excel" },
      ],
      callTool,
    }),
  };
  const connect = vi.fn(() => ({ origin: context.issuer, store, last: () => h.lookup(store) }));
  const requestText = vi.fn(async (): Promise<string | null | undefined> => file);
  const run = (args: Record<string, unknown>) => workbookForm(args, { connect, requestText });
  return {
    dir,
    file,
    book,
    scope,
    connect,
    requestText,
    callTool,
    run,
    context,
    store,
    h,
    replace: () => {
      active = false;
    },
  };
}
it("本机表单只有动作参数，拒绝模型给出的路径、目标和伪造确认", async () => {
  const f = fixture();
  const manifest = JSON.parse(
    readFileSync(
      "integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/mcp-excel.json",
      "utf8",
    ),
  );
  expect(manifest.tools[0]).toMatchObject({ name: workbookTool, inputSchema: workbookSchema });
  for (const more of [
    { file: f.file },
    { path: f.file },
    { approved: true },
    { origin: "https://other" },
    { retry_failed: true },
  ])
    expect(await f.run({ action: "publish_new", ...more })).toMatchObject({ status: "invalid" });
  expect(f.requestText).not.toHaveBeenCalled();
  expect(f.connect).not.toHaveBeenCalled();
  const server = new McpServer({ tools: [], serverInfo: { name: "test", version: "1" } });
  expect(await server.requestText("check", "input", 40)).toBeUndefined();
  expect(await server.confirm("approve")).toBe(false);
});
it("只查不联网，未授权、无表单支持、拒绝和非法路径均不上传", async () => {
  const f = fixture();
  expect(await f.run({ action: "check" })).toMatchObject({
    status: "checked",
    uploaded: false,
    ignored_columns: 1,
  });
  expect(f.connect).not.toHaveBeenCalled();
  f.requestText
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce("./relative.xlsx");
  for (const status of ["blocked", "cancelled", "invalid"])
    expect(await f.run({ action: "publish_new" })).toMatchObject({ status });
  f.scope.pop();
  expect(await f.run({ action: "publish_new" })).toMatchObject({
    code: "EXCEL_AUTHORIZATION_REQUIRED",
  });
  expect(f.requestText).toHaveBeenCalledTimes(4);
  expect(f.callTool).not.toHaveBeenCalled();
});
it("商品价格有歧义时在本机返回原行号，没有把表发往店铺", async () => {
  const f = fixture();
  writeFileSync(f.file, f.book("9.999"));
  const result = await f.run({ action: "publish_new" });
  expect(result).toMatchObject({
    status: "invalid",
    uploaded: false,
    rows: [{ row: 4, errors: ["AMBIGUOUS_PRICE"] }],
  });
  expect(f.callTool).not.toHaveBeenCalled();
});
it("发送后断线也能在新进程查单，查询无需原表且不能重发", async () => {
  const f = fixture();
  f.callTool.mockRejectedValueOnce(new Error("lost"));
  expect(await f.run({ action: "publish_new" })).toMatchObject({ status: "unknown" });
  rmSync(f.file);
  const prior = await recentWorkbook(f.context).lookup(f.store);
  expect(prior).toMatchObject({
    status: "succeeded",
    historical: true,
    rows: [{ row: 4 }],
    ignored_columns: 1,
  });
  expect(f.callTool).toHaveBeenCalledTimes(2);
  const [name, query] = f.callTool.mock.calls[1]!;
  expect(name).toBe("kiwi_merchant_excel_receipt");
  expect(Object.keys(query)).toEqual(["batch"]);
  const saved = readFileSync(join(f.dir, "recent-excel.enc"), "utf8");
  expect(saved).not.toContain(String(query.batch));
  expect(saved + JSON.stringify(prior)).not.toMatch(/私有示例|私有表|101\.25|119\.90/);
  expect(f.requestText).toHaveBeenCalledTimes(1);
});
it("不同原店和失效权限不可复用上次查单，途中换店不派发", async () => {
  const f = fixture();
  expect(await f.run({ action: "last_receipt" })).toMatchObject({ code: "NO_LOCAL_EXCEL_ATTEMPT" });
  expect(await publishSelectedWorkbook(f.file, false, f.store)).toMatchObject({
    status: "succeeded",
  });
  for (const change of [
    { installation: "install_" + "b".repeat(64) },
    { issuer: "https://other.app.workbuddy.host" },
    { secret: () => "new" },
  ])
    expect(await recentWorkbook({ ...f.context, ...change }).lookup(f.store)).toMatchObject({
      status: "unknown",
    });
  f.replace();
  expect(await f.run({ action: "publish_new" })).toMatchObject({ status: "blocked" });
  expect(await f.run({ action: "last_receipt" })).toMatchObject({ status: "unknown" });
  f.scope.pop();
  expect(await f.run({ action: "last_receipt" })).toMatchObject({ status: "blocked" });
  expect(f.callTool).toHaveBeenCalledTimes(1);
});

it("表单返回后用户已取消，即使路径合法也不读取或上传文件", async () => {
  const f = fixture(),
    controller = new AbortController();
  const result = await workbookForm(
    { action: "publish_new" },
    {
      signal: controller.signal,
      connect: f.connect,
      requestText: async () => {
        controller.abort();
        return f.file;
      },
    },
  );
  expect(result).toEqual({ status: "cancelled", uploaded: false });
  expect(f.callTool).not.toHaveBeenCalled();
  expect(await f.run({ action: "last_receipt" })).toMatchObject({ code: "NO_LOCAL_EXCEL_ATTEMPT" });
});
it("工具发现期间取消时不保留虚假批次，取消不会覆盖已有查单指针", async () => {
  const f = fixture(),
    controller = new AbortController();
  const original = { batch: "4".repeat(64), numbers: [4], ignored: 1 };
  await f.h.remember(original);
  const client = await f.store.clientFor();
  const store = {
    ...f.store,
    clientFor: async () => ({
      ...client,
      listTools: async () => {
        controller.abort();
        return client.listTools();
      },
    }),
  };
  expect(
    await publishSelectedWorkbook(f.file, false, store, false, undefined, controller.signal),
  ).toMatchObject({ status: "cancelled", uploaded: false });
  expect(f.callTool).not.toHaveBeenCalled();
  await expect(
    f.h.remember({ ...original, batch: "8".repeat(64) }, controller.signal),
  ).rejects.toThrow();
  expect(await f.h.lookup(f.store)).toMatchObject({ status: "succeeded", historical: true });
  expect(f.callTool).toHaveBeenCalledWith("kiwi_merchant_excel_receipt", { batch: original.batch });
});
it("发出以后中断不承诺撤销，保留原单查询且不重发", async () => {
  const f = fixture(),
    controller = new AbortController();
  f.callTool.mockImplementationOnce(async () => {
    controller.abort();
    throw Error("lost response");
  });
  expect(
    await publishSelectedWorkbook(f.file, false, f.store, false, undefined, controller.signal),
  ).toMatchObject({ status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" });
  expect(await f.h.lookup(f.store)).toMatchObject({ status: "succeeded", historical: true });
  expect(f.callTool.mock.calls.map((c) => c[0])).toEqual([
    "kiwi_merchant_publish_excel",
    "kiwi_merchant_excel_receipt",
  ]);
});
it("续办发现工具时若本机批次已变，或授权不足，不能派发", async () => {
  const f = fixture();
  const original = { batch: "4".repeat(64), numbers: [4], ignored: 1 };
  await f.h.remember(original);
  const request = { operation: "e".repeat(64), retry_ref: "7".repeat(64), rows: [4] };
  const store = {
    ...f.store,
    clientFor: async () => ({
      callTool: f.callTool,
      listTools: async () => {
        await f.h.remember({ ...original, batch: "5".repeat(64) });
        return [{ name: "kiwi_merchant_retry_excel" }];
      },
    }),
  };
  for (const extra of [{ rows: [] }, { rows: [4, 4] }, { rows: [7] }, { path: f.file }])
    expect(await f.h.retry(store, { ...request, ...extra })).toMatchObject({
      code: "INVALID_RETRY",
    });
  expect(await f.h.retry(f.store, request)).toMatchObject({ code: "RETRY_NOT_AVAILABLE" });
  expect(await f.h.retry(store, request)).toMatchObject({ code: "REVIEW_CURRENT_BATCH" });
  f.scope.pop();
  expect(await f.h.retry(store, request)).toMatchObject({ code: "EXCEL_AUTHORIZATION_REQUIRED" });
  expect(f.callTool).not.toHaveBeenCalled();
});
it.each(["lost", "wrong-row", "wrong-batch"])(
  "续办回执异常 %s 时不能误报成功或重发",
  async (mode) => {
    const f = fixture();
    const batch = "4".repeat(64);
    await f.h.remember({ batch, numbers: [4], ignored: 1 });
    const request = { operation: "e".repeat(64), retry_ref: "7".repeat(64), rows: [4] };
    const callTool = vi.fn(async () => {
      if (mode === "lost") throw Error("lost");
      return {
        isError: false,
        text: "",
        structuredContent: {
          batch: mode === "wrong-batch" ? "2".repeat(64) : batch,
          operation: request.operation,
          retried_rows: mode === "wrong-row" ? [7] : [4],
          replay: false,
          status: "succeeded",
          published: 1,
          saved: true,
          rows: [{ row: 4, status: "succeeded", action: "added" }],
        },
      };
    });
    const store = {
      ...f.store,
      clientFor: async () => ({
        callTool,
        listTools: async () => [{ name: "kiwi_merchant_retry_excel" }],
      }),
    };
    expect(await f.h.retry(store, request)).toMatchObject({
      status: "unknown",
      code: "CHECK_ORIGINAL_RECEIPT",
    });
    expect(callTool.mock.calls).toEqual([["kiwi_merchant_retry_excel", { batch, ...request }]]);
  },
);

it("查上次可见性仅发摘要与查询开关。按原行号重新计数并屏蔽伪造统计", async () => {
  const f = fixture();
  const original = { batch: "e".repeat(64), numbers: [3, 7, 12, 15, 16], ignored: 2 };
  await f.h.remember(original);
  rmSync(f.file);
  const stamp = "2026-12-12T01:02:03.000Z";
  const rows = original.numbers.map((row, i) => ({
    row,
    status: i === 4 ? "pending" : "succeeded",
    ...(i === 4 ? {} : { visibility: ["not_found", "found", "changed", "unknown"][i] }),
    secret: "secret",
  }));
  const body = {
    historical: true,
    replay: true,
    operation: "5".repeat(64),
    batch: original.batch,
    saved: true,
    published: 4,
    status: "partial",
    visibility_checked_at: stamp,
    buyer_search: { row: 3, state: "found" },
    visibility_counts: { found: 99 },
    rows,
  };
  const callTool = vi.fn(async () => ({ isError: false, text: "", structuredContent: body }));
  const store = {
    ...f.store,
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_excel_receipt" }],
      callTool,
    }),
  };
  const checked = await f.h.lookup(store, true);
  expect(checked).toMatchObject({
    visibility_checked_at: stamp,
    visibility_counts: { found: 1, not_found: 1, changed: 1, unknown: 1 },
    buyer_search: { row: 3, state: "not_found" },
    published: 4,
    pending: 1,
  });
  expect(JSON.stringify(checked)).not.toContain("secret");
  expect(callTool.mock.calls).toEqual([
    ["kiwi_merchant_excel_receipt", { batch: original.batch, verify_visibility: true }],
  ]);
  rows[4]!.visibility = "found";
  expect(await f.h.lookup(store, true)).toMatchObject({ code: "VISIBILITY_NOT_VERIFIED" });
  delete rows[4]!.visibility;
  body.visibility_checked_at = "invalid";
  expect(await f.h.lookup(store, true)).toMatchObject({ code: "VISIBILITY_NOT_VERIFIED" });
  body.visibility_checked_at = stamp;
  rows[0]!.visibility = "unexpected";
  expect(await f.h.lookup(store, true)).toMatchObject({ code: "VISIBILITY_NOT_VERIFIED" });
  rows[0]!.visibility = "found";
  callTool.mockImplementationOnce(async () => {
    await f.h.remember({ ...original, batch: "f".repeat(64) });
    return { isError: false, text: "", structuredContent: body };
  });
  expect(await f.h.lookup(store, true)).toMatchObject({ code: "REVIEW_CURRENT_BATCH" });
  expect(f.requestText).not.toHaveBeenCalled();
});

it("多表时只向本人询问名称，不展示其他工作表；换文件或取消不发出", async () => {
  const f = fixture();
  const name = "商品 & 新品";
  writeFileSync(f.file, publicationWorkbook());
  f.requestText.mockResolvedValueOnce(f.file).mockResolvedValueOnce(name);
  expect(await f.run({action:"check"})).toMatchObject({status:"checked",uploaded:false});
  expect(f.connect).not.toHaveBeenCalled();
  f.requestText.mockResolvedValueOnce(f.file).mockResolvedValueOnce(null);
  expect(await f.run({action:"publish_new"})).toEqual({status:"cancelled",uploaded:false});
  f.requestText.mockResolvedValueOnce(f.file).mockImplementationOnce(async()=>{
    writeFileSync(f.file, publicationWorkbook({price:"10.10"}));
    return name;
  });
  expect(await f.run({action:"publish_new"})).toMatchObject({code:"FILE_CHANGED"});
  expect(f.callTool).not.toHaveBeenCalled();
  f.requestText.mockResolvedValueOnce(f.file).mockResolvedValueOnce(name);
  expect(await f.run({action:"publish_new"})).toMatchObject({status:"succeeded",published:1});
  expect(JSON.stringify(f.requestText.mock.calls)).not.toMatch(/内部成本|保密采购|新品/);
  expect(JSON.stringify(f.callTool.mock.calls)).not.toMatch(/内部|保密采购|新品/);
  expect(f.callTool.mock.calls[0]![1].sheet).toMatchObject({numbers:[4],rows:[["公开商品","10.10"]]});
});

it.each(["discovery", "destination", "recovery", "locked", "deleted"])(
  "派发前 %s 期间工作簿变化时保留前次查单指针，不上传原表或替换表",
  async (stage) => {
    const f = fixture();
    const prior = { batch: "4".repeat(64), numbers: [4], ignored: 1 };
    await f.h.remember(prior);
    const before = readFileSync(join(f.dir, "recent-excel.enc"));
    const replace = () => writeFileSync(f.file, f.book("129.90"));
    const client = await f.store.clientFor();
    const h = recentWorkbook({
      ...f.context,
      current: () => {
        if (stage === "locked") replace();
        return true;
      },
    });
    const store = {
      ...f.store,
      rememberExcel: h.rememberExcel,
      clientFor: async () => ({
        ...client,
        listTools: async () => {
          if (stage === "discovery") replace();
          return client.listTools();
        },
      }),
      verifyExcelDestination: async () => {
        if (stage === "destination") replace();
        if (stage === "deleted") rmSync(f.file);
        return true;
      },
    };
    const digest = createHash("sha256").update(readFileSync(f.file)).digest("hex");
    const result = await publishSelectedWorkbook(
      f.file,
      false,
      store,
      false,
      stage === "recovery"
        ? {
            existing: true,
            verifyOnClaim: true,
            digest,
            claim: async () => {
              replace();
              return true;
            },
          }
        : undefined,
    );
    expect(result).toEqual({ status: "blocked", code: "FILE_CHANGED" });
    expect(f.callTool).not.toHaveBeenCalled();
    expect(readFileSync(join(f.dir, "recent-excel.enc"))).toEqual(before);
  },
);

it("本机表单接受明确选择的 CSV，先检查再新增，表单路径和成本不出本机", async()=>{
  const f=fixture();
  const file=join(f.dir,"原店商品.csv");
  writeFileSync(file,"商品名,单价,成本\r\n\r\n\r\n茶杯,19.50,11.28");
  f.requestText.mockResolvedValue(file);
  expect(await f.run({action:"check"})).toMatchObject({status:"checked",uploaded:false,rows:[{row:4}]});
  expect(f.connect).not.toHaveBeenCalled();
  expect(f.callTool).not.toHaveBeenCalled();
  const receipt=await f.run({action:"publish_new"});
  expect(receipt).toMatchObject({status:"succeeded",ignored_columns:1});
  expect(f.callTool).toHaveBeenCalledExactlyOnceWith("kiwi_merchant_publish_excel",{
    sheet:{fields:["title","price"],rows:[["茶杯","19.50"]],numbers:[4],ignored:1},update_existing:false});
  expect(JSON.stringify([receipt,f.callTool.mock.calls])).not.toMatch(/原店商品|成本|11\.28/);
});
