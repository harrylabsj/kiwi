import { contentDigest } from "../negotiation/jcs.js";
import type { CloudProductRecord, CloudProductTable } from "./product-source.js";

export const SAVED_LIST = "kiwi_merchant_unlisted_products";
export const SAVED_PUBLISH = "kiwi_merchant_publish_saved";
type Data = Record<string, unknown>;
export type Selection = { sku: string; revision: string; category?: string };
export const textValue = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 120 &&
  v === v.trim() &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);
export const cursorPattern = "^[1-9][0-9]{0,8}\\.[0-9a-f]{64}$";
export function validQuery(v: Data) {
  return (
    Object.keys(v).every((k) => ["sku", "title", "cursor"].includes(k)) &&
    !(v.sku !== undefined && v.title !== undefined) &&
    (v.sku === undefined || textValue(v.sku)) &&
    (v.title === undefined || textValue(v.title)) &&
    (v.cursor === undefined ||
      (typeof v.cursor === "string" && new RegExp(cursorPattern).test(v.cursor)))
  );
}
export function validSelection(items: unknown): items is Selection[] {
  return (
    Array.isArray(items) &&
    items.length > 0 &&
    items.length <= 20 &&
    items.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        Object.keys(item).every((k) => ["sku", "revision", "category"].includes(k)) &&
        textValue(item.sku) &&
        !Object.hasOwn(Object.prototype, item.sku) &&
        typeof item.revision === "string" &&
        /^sha256:[a-f0-9]{64}$/.test(item.revision) &&
        (item.category === undefined || textValue(item.category)),
    ) &&
    new Set(items.map((row) => row.sku)).size === items.length
  );
}
export function savedBatch(items: Selection[]) {
  return contentDigest(["saved-products-v1", items]).slice(7);
}
export const savedStates = [
  "ready",
  "category_required",
  "test",
  "paused",
  "expired",
  "review_required",
] as const;
type Context = {
  table: CloudProductTable;
  scope: string;
  known: Set<string>;
  reserved: ReadonlySet<string>;
  now: number;
};
function itemView(row: CloudProductRecord, ctx: Context) {
  const state = ctx.reserved.has(row.sku)
    ? "review_required"
    : row.test
      ? "test"
      : row.status !== "active"
        ? "paused"
        : !(Date.parse(row.valid_until) > ctx.now)
          ? "expired"
          : !row.category?.trim()
            ? "category_required"
            : "ready";
  const revision = contentDigest(["saved-product-v1", ctx.scope, row]);
  return {
    sku: row.sku,
    title: row.title,
    category: row.category?.trim() || null,
    state,
    revision,
  };
}
export function listSaved(query: Data, ctx: Context) {
  const items = ctx.table.products
    .filter(
      (p) =>
        !ctx.known.has(p.sku) &&
        (query.sku === undefined || p.sku === query.sku) &&
        (typeof query.title !== "string" ||
          p.title.trim().normalize("NFKC") === query.title.normalize("NFKC")),
    )
    .map((p) => itemView(p, ctx));
  const version = contentDigest([
    "saved-list-v1",
    ctx.scope,
    query.sku ?? null,
    query.title ?? null,
    items,
  ]).slice(7);
  const offset = query.cursor === undefined ? 0 : Number(String(query.cursor).split(".")[0]);
  if (
    query.cursor !== undefined &&
    (query.cursor !== offset + "." + version || offset >= items.length)
  )
    return { status: "blocked", code: "LIST_CHANGED" };
  const page = items.slice(offset, offset + 20);
  const next = offset + page.length;
  return {
    status: "verified",
    source: "saved-products",
    total: items.length,
    count: page.length,
    items: page,
    next_cursor: next < items.length ? next + "." + version : null,
  };
}

export function planSaved(items: Selection[], ctx: Context) {
  const products = new Map(ctx.table.products.map((row) => [row.sku, row]));
  const rows = [];
  for (const [i, item] of items.entries()) {
    const product = products.get(item.sku);
    if (!product || ctx.known.has(item.sku)) return { code: "LISTING_CONFLICT" };
    const view = itemView(product, ctx);
    if (view.revision !== item.revision) return { code: "PRODUCT_CHANGED" };
    if (view.state === "review_required") return { code: "CHECK_ORIGINAL_RECEIPT" };
    if (view.state !== "ready" && view.state !== "category_required")
      return { code: "PRODUCT_NOT_READY" };
    if (view.category && item.category !== undefined && view.category !== item.category)
      return { code: "PRODUCT_CHANGED" };
    const category = view.category ?? item.category;
    if (!textValue(category)) return { code: "CATEGORY_REQUIRED" };
    rows.push({ row: i + 1, sku: item.sku, category, action: "unchanged" as const });
  }
  return { table: ctx.table, rows };
}
