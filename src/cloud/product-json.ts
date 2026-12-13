import {
  parseProductTable,
  PRODUCT_TABLE_SCHEMA_VERSION,
  type CloudProductTable,
} from "./product-source.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import type { TradePlatformRule } from "../handoff/trade-platform-rules.js";

export const JSON_TABLE_BYTES = 256 * 1024;
export const tableKeys = [
  "schema_version",
  "merchant_id",
  "runtime_owner_id",
  "source",
  "generated_at",
  "products",
];
export const productKeys = [
  "sku",
  "title",
  "currency",
  "unit",
  "category",
  "price",
  "moq",
  "stock",
  "status",
  "updated_at",
  "valid_until",
  "supply_note",
  "public_details",
  "public_details_revision",
  "test",
  "trade_platform",
  "platform_product_id",
  "platform_product_url",
];
export class JsonImportError extends Error {
  constructor(
    readonly code: string,
    readonly row?: number,
  ) {
    super(code);
  }
}

function record(value: unknown, allowed: string[], row?: number): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k))
  )
    throw new JsonImportError("JSON_FIELDS", row);
  return value as Record<string, unknown>;
}

// JSON.parse keeps the last duplicate. Reject ambiguous keys (including
// escaped spellings) and lossy number literals before treating data as facts.
function checkTokens(raw: string) {
  const stack: Set<string>[] = [];
  for (const match of raw.matchAll(
    /"(?:\\.|[^"\\])*"\s*:?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
  )) {
    const token = match[0];
    if (token === "{" || token === "[") {
      if (stack.length > 5) throw new JsonImportError("JSON_FIELDS");
      stack.push(new Set());
    } else if (token === "}" || token === "]") stack.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const seen = stack.at(-1);
      if (!seen || seen.has(key)) throw new JsonImportError("JSON_DUPLICATE_FIELD");
      seen.add(key);
    } else if (!token.startsWith('"') && !/^\d+(?:\.\d{1,2})?$/.test(token))
      throw new JsonImportError("JSON_NUMBER");
  }
}

export function parseLegacyProducts(
  raw: string,
  rules?: readonly TradePlatformRule[],
  existingTitle?: (sku: string) => string | undefined,
): CloudProductTable {
  if (!raw || Buffer.byteLength(raw) > JSON_TABLE_BYTES) throw new JsonImportError("JSON_SIZE");
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new JsonImportError("JSON_INVALID");
  }
  checkTokens(raw);
  const input = record(decoded, tableKeys);
  if (
    input.schema_version !== PRODUCT_TABLE_SCHEMA_VERSION ||
    input.source !== "merchant_upload" ||
    (!input.merchant_id && !input.runtime_owner_id)
  )
    throw new JsonImportError("JSON_SOURCE");
  if (!Array.isArray(input.products) || !input.products.length || input.products.length > 100)
    throw new JsonImportError("JSON_COUNT");
  const seen = new Set<string>();
  const products = input.products.map((item, i) => {
    const row = i + 1;
    const product = record(item, productKeys, row);
    if (
      typeof product.sku !== "string" ||
      !product.sku.trim() ||
      product.sku.trim() !== product.sku ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(product.sku) ||
      seen.has(product.sku.normalize("NFKC"))
    )
      throw new JsonImportError("JSON_SKU", row);
    seen.add(product.sku.normalize("NFKC"));
    if (
      (product.category !== undefined &&
        (typeof product.category !== "string" ||
          !product.category.trim() ||
          product.category.length > 120 ||
          /[\p{Cc}\p{Zl}\p{Zp}]/u.test(product.category))) ||
      (typeof product.supply_note === "string" && /[\p{Cc}\p{Zl}\p{Zp}]/u.test(product.supply_note))
    )
      throw new JsonImportError("JSON_VALUE", row);
    if (
      typeof product.price !== "number" ||
      product.price <= 0 ||
      !toMinorUnits(product.price, 2).lossless ||
      !Number.isSafeInteger(toMinorUnits(product.price, 2).amount_minor) ||
      (product.moq !== undefined && !Number.isSafeInteger(product.moq)) ||
      (product.test !== undefined && typeof product.test !== "boolean")
    )
      throw new JsonImportError("JSON_VALUE", row);
    if (product.stock === null || (typeof product.stock === "string" && !product.stock.trim()))
      delete product.stock;
    // Revisions are assigned by this instance, never by the input file.
    delete product.public_details_revision;
    try {
      return parseProductTable({ ...input, products: [product] }, "json", rules, existingTitle)
        .products[0]!;
    } catch {
      throw new JsonImportError("JSON_VALUE", row);
    }
  });
  return { ...input, products } as CloudProductTable;
}
