import { preserveOwnerFailure } from "./store-owner.js";
import { isAbsolute } from "node:path";
import {
  inspectOpeningWorkbook,
  publishSelectedWorkbook,
  type SelectedStore,
} from "./publish-excel.js";

export const workbookTool = "kiwi_merchant_local_excel";
export const workbookSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["check", "publish_new", "update_existing", "last_receipt"] },
  },
};
type Result = Record<string, unknown>;
type Context = {
  signal?: AbortSignal;
  requestText: (prompt: string, title: string, limit: number) => Promise<string | null | undefined>;
  connect: () => { origin: string; store: SelectedStore; last: () => Promise<Result> } | undefined;
};
export async function workbookForm(input: Result, ctx: Context): Promise<Result> {
  const { action } = input;
  if (
    Object.keys(input).length !== 1 ||
    typeof action !== "string" ||
    !workbookSchema.properties.action.enum.includes(action)
  )
    return { status: "invalid", code: "INVALID_EXCEL_ACTION" };
  try {
    if (ctx.signal?.aborted) return { status: "cancelled", uploaded: false };
    const current = action === "check" ? undefined : ctx.connect();
    if (!current && action !== "check")
      return { status: "blocked", code: "VERIFY_ORIGINAL_INSTALLATION" };
    if (current && action === "last_receipt") return await current.last();
    if (current) {
      const { scope } = await current.store.ensureToken();
      if (!scope.includes("merchant:read") || !scope.includes("merchant:excel-publish"))
        return { status: "blocked", code: "EXCEL_AUTHORIZATION_REQUIRED" };
    }
    if (ctx.signal?.aborted) return { status: "cancelled", uploaded: false };
    const message = current
      ? "将商品发布到 " +
        current.origin +
        "。" +
        (action === "update_existing"
          ? "按表中 SKU 更新已有商品，并新增新商品。"
          : "仅新增，不覆盖店内已有商品。") +
        "提交即按此意图上架。只发送映射后的商品字段。"
      : "仅在本机检查商品表，不连接店铺、不上传。";
    const selected = await ctx.requestText(message, "本机 .xlsx 或 .csv 文件的完整路径", 4096);
    if (ctx.signal?.aborted) return { status: "cancelled", uploaded: false };
    if (selected === undefined) return { status: "blocked", code: "FORM_UNAVAILABLE" };
    if (selected === null) return { status: "cancelled", uploaded: false };
    if (
      !isAbsolute(selected) ||
      selected.length > 4096 ||
      /[\p{Cc}]/u.test(selected) ||
      !/\.(xlsx|csv)$/i.test(selected)
    )
      return { status: "invalid", code: "EXPECTED_XLSX" };
    const initial = inspectOpeningWorkbook(selected);
    let worksheet: string | undefined;
    if ("code" in initial.report && initial.report.code === "WORKSHEET_REQUIRED") {
      const choice = await ctx.requestText(
        "这份文件有多张可见工作表。请填写本次" + (current ? "上架" : "检查") + "的商品表名称，只处理这一张。",
        "工作表名称", 128,
      );
      if (ctx.signal?.aborted || choice === null) return { status: "cancelled", uploaded: false };
      if (choice === undefined) return { status: "blocked", code: "FORM_UNAVAILABLE" };
      if (!choice.trim() || choice.length > 128 || /[\p{Cc}]/u.test(choice))
        return { status: "invalid", code: "WORKSHEET_SELECTION" };
      worksheet = choice;
    }
    if (!initial.digest) return initial.report;
    if (!current) {
      if (worksheet === undefined) return initial.report;
      const checked = inspectOpeningWorkbook(selected, worksheet);
      if (checked.digest && checked.digest !== initial.digest) return { status: "blocked", code: "FILE_CHANGED" };
      return checked.report;
    }
    return await publishSelectedWorkbook(
      { file: selected, worksheet, expectedDigest: initial.digest },
      action === "update_existing",
      current.store,
      false,
      undefined,
      ctx.signal,
    );
  } catch (error) {
    preserveOwnerFailure(error);
    return { status: "blocked", code: "CHECK_FILE_OR_AUTHORIZATION" };
  }
}
