import { excelBatchDigest, validSheet } from "../cloud/merchant-excel.js";
import type { TabularField } from "../cloud/product-import-tabular.js";
import { runProductCommand } from "./product-command.js";
import {
  lookupExcelReceipt,
  offlinePlan,
  publishSingleRow,
  type SelectedStore,
} from "./publish-excel.js";

type Input = Record<string, unknown>;
const allowed = ["title", "price", "sku", "category", "unit", "currency", "stock", "moq"] as const;
const invalid = (code: string, field?: string) => ({
  status: "invalid",
  code,
  ...(field ? { field } : {}),
  local_only: true,
  uploaded: false,
});

function prepare(input: Input | undefined) {
  if (!input || Object.keys(input).some((k) => !allowed.some((f) => f === k)))
    return { error: invalid("INVALID_PRODUCT_FIELDS") };
  if (!input.title || input.price === undefined) return { error: invalid("TITLE_PRICE_REQUIRED") };
  input = { category: "未分类", currency: "CNY", unit: "件", ...input };
  const fields: TabularField[] = [];
  const cells: string[] = [];
  for (const field of allowed) {
    if (!Object.hasOwn(input, field)) continue;
    const value = input[field];
    let cell: string;
    if (field === "stock" || field === "moq") {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < (field === "moq" ? 1 : 0)
      )
        return { error: invalid("INVALID_QUANTITY", field) };
      cell = String(value);
    } else if (field === "price") {
      if (
        typeof value !== "string" ||
        !/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,2})?$/.test(value) ||
        Number(value) <= 0
      )
        return { error: invalid("AMBIGUOUS_PRICE", field) };
      const [major, minor = ""] = value.split(".");
      cell = major + "." + minor.padEnd(2, "0");
    } else {
      if (
        typeof value !== "string" ||
        !value.trim() ||
        value.length > 120 ||
        value.trim() !== value ||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
        /^[=+@]/.test(value) ||
        (field === "currency" && !/^[A-Z]{3}$/.test(value))
      )
        return { error: invalid("INVALID_PRODUCT_FIELD", field) };
      cell = value;
    }
    fields.push(field);
    cells.push(cell);
  }
  const sheet = { fields, rows: [cells], numbers: [1], ignored: 0 };
  if (!validSheet(sheet)) return { error: invalid("INVALID_PRODUCT_FIELDS") };
  try {
    const plan = offlinePlan(sheet);
    const item = plan.table?.products[0];
    if (!item || plan.errors.length || plan.rows.length !== 1)
      return {
        error: invalid(plan.errors[0]?.code ?? "INVALID_PRODUCT_FIELDS", plan.errors[0]?.field),
      };
    if (
      item.price !== Number(input.price) ||
      (input.sku !== undefined && item.sku !== input.sku) ||
      (input.stock !== undefined && item.stock !== input.stock) ||
      (input.moq !== undefined && item.moq !== input.moq)
    )
      return { error: invalid("CHECK_PRODUCT_VALUES") };
    return { sheet, item };
  } catch {
    return { error: invalid("INVALID_PRODUCT_FIELDS") };
  }
}

export function checkChatProduct(input: Input | undefined): Input {
  const prepared = prepare(input);
  if (prepared.error) return prepared.error;
  const { sku, unit, currency, stock, category, moq } = prepared.item;
  return {
    status: "checked",
    sku,
    unit,
    currency,
    category,
    stock: stock ?? null,
    moq: moq ?? null,
    local_only: true,
    uploaded: false,
  };
}

/** One explicit new product. No generic patch, table, URI, retry flag or other shop selector. */
export async function publishChatProduct(
  input: Input | undefined,
  store: SelectedStore,
): Promise<Input> {
  const prepared = prepare(input);
  if (prepared.error) return prepared.error;
  const { sheet, item } = prepared;
  const { sku } = item;
  let receipt = await publishSingleRow(sheet, sku, store);
  if (receipt.status === "unknown") {
    const original = await lookupExcelReceipt(
      store,
      {
        batch: excelBatchDigest(sheet, false),
        numbers: sheet.numbers,
        ignored: 0,
      },
      true,
    );
    if (original.historical === true) receipt = original;
  }
  if (receipt.status !== "succeeded") return { ...receipt, sku };
  if (
    !receipt.operation ||
    receipt.saved !== true ||
    receipt.published !== 1 ||
    !Array.isArray(receipt.rows) ||
    receipt.rows.length !== 1 ||
    !["added", "unchanged"].includes(receipt.rows[0]?.action)
  )
    return { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT", sku };
  const read = await runProductCommand(store, "product", { sku });
  const actual = read.product as Input | undefined;
  if (
    read.status !== "succeeded" ||
    !actual ||
    actual.sku !== sku ||
    actual.title !== item.title ||
    actual.currency !== item.currency ||
    actual.unit !== item.unit ||
    actual.price !== item.price ||
    actual.category !== item.category ||
    actual.paused !== false ||
    (item.stock !== undefined && actual.stock !== item.stock)
  )
    return { status: "unknown", code: "CHECK_ORIGINAL_PRODUCT", sku, receipt };
  return { ...receipt, sku, readback: "verified" };
}
