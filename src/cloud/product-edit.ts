import { contentDigest } from "../negotiation/jcs.js";
import {
  decimalMajorToMinor,
  WORKBENCH_SUPPORTED_CURRENCIES,
} from "../merchant/application/money.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import type { CloudProductRecord, CloudProductTable } from "./product-source.js";

export const EDIT_TOOL = "kiwi_merchant_edit_product";
export const editSchema = {
  type: "object",
  required: ["sku", "expected_revision", "changes"],
  additionalProperties: false,
  properties: {
    sku: { type: "string", maxLength: 120 },
    expected_revision: { type: "string", pattern: "^sha256:[a-f0-9]{64}$" },
    changes: {
      type: "object",
      minProperties: 1,
      additionalProperties: false,
      properties: {
        price: {
          type: "string",
          description: "以元为单位的非负十进制字符串，改价必须同时核对币种和单位。",
        },
        currency: { type: "string" },
        unit: { type: "string" },
        stock: {
          type: ["integer", "null"],
          minimum: 0,
          description: "0 表示无货，null 仅用于明确要求改为库存未知。",
        },
        title: { type: "string", maxLength: 120 },
        category: { type: "string", maxLength: 120 },
      },
    },
    retry_failed: { type: "boolean" },
  },
};

export type ProductEdit = {
  sku: string;
  expected_revision: string;
  changes: {
    title?: string;
    category?: string;
    stock?: number | null;
    price?: string;
    currency?: string;
    unit?: string;
  };
  retry_failed?: boolean;
};
function text(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 120 &&
    value.trim() === value &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  );
}
export function validEdit(input: unknown): input is ProductEdit {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const { sku, expected_revision, changes, retry_failed } = input as ProductEdit;
  if (
    !text(sku) ||
    ["__proto__", "constructor", "prototype"].includes(sku) ||
    typeof expected_revision !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(expected_revision) ||
    (retry_failed !== undefined && typeof retry_failed !== "boolean") ||
    Object.keys(input).some((k) => !Object.hasOwn(editSchema.properties, k)) ||
    !changes ||
    typeof changes !== "object" ||
    Array.isArray(changes) ||
    !Object.keys(changes).length ||
    Object.keys(changes).some(
      (k) =>
        !Object.hasOwn(editSchema.properties.changes.properties, k) ||
        changes[k as keyof typeof changes] === undefined,
    )
  )
    return false;
  const { price, currency, unit, stock, title, category } = changes;
  if ((title !== undefined && !text(title)) || (category !== undefined && !text(category)))
    return false;
  if (stock !== undefined && stock !== null && (!Number.isSafeInteger(stock) || stock < 0))
    return false;
  if (price === undefined) return currency === undefined && unit === undefined;
  if (
    !text(price) ||
    !text(unit) ||
    !text(currency) ||
    !WORKBENCH_SUPPORTED_CURRENCIES.has(currency)
  )
    return false;
  try {
    const amount = decimalMajorToMinor(currency, price);
    const priceNumber = toMinorUnits(Number(price), 2);
    return priceNumber.lossless && String(priceNumber.amount_minor) === amount.amount_minor;
  } catch {
    return false;
  }
}

export const RENEW_TOOL = "kiwi_merchant_renew_product";
export const renewalSchema = {
  type: "object",
  additionalProperties: false,
  required: ["sku", "expected_revision"],
  properties: {
    sku: editSchema.properties.sku,
    expected_revision: editSchema.properties.expected_revision,
    valid_until: { type: "string", format: "date-time" },
    extend_days: { type: "integer", minimum: 1 },
  },
  oneOf: [{ required: ["valid_until"] }, { required: ["extend_days"] }],
};
export type ProductRenewal = { sku: string; expected_revision: string } & (
  { valid_until: string } | { extend_days: number }
);
export function validRenewal(input: unknown): input is ProductRenewal {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const args = input as Record<string, unknown>;
  if (
    !text(args.sku) ||
    Object.hasOwn(Object.prototype, args.sku) ||
    typeof args.expected_revision !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(args.expected_revision)
  )
    return false;
  const keys = Object.keys(args).sort().join();
  if (keys === "expected_revision,extend_days,sku")
    return Number.isSafeInteger(args.extend_days) && Number(args.extend_days) > 0;
  const at = args.valid_until;
  return (
    keys === "expected_revision,sku,valid_until" &&
    typeof at === "string" &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(
      at,
    ) &&
    Number.isFinite(Date.parse(at)) &&
    new Date(at.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) === at.slice(0, 10)
  );
}
// An elapsed term starts again from the store's clock. A still-valid
// product keeps its remaining time. Never shorten a term on a renewal.
export function renewalDeadline(request: ProductRenewal, prior: string, at: string) {
  const base = Math.max(Date.parse(prior), Date.parse(at));
  const target =
    "extend_days" in request
      ? base + request.extend_days * 86400000
      : Date.parse(request.valid_until);
  if (
    !Number.isFinite(base) ||
    !Number.isSafeInteger(target) ||
    target <= base ||
    target > 253402300799999
  )
    return;
  return new Date(target).toISOString();
}
export function planProductRenewal(
  request: ProductRenewal,
  table: CloudProductTable,
  owner: string,
  now: Date,
) {
  const old = table.products.find((r) => r.sku === request.sku);
  if (!old || old.test) return { code: "PRODUCT_NOT_READY" } as const;
  if (productRevision(owner, old) !== request.expected_revision)
    return { code: "PRODUCT_CHANGED" } as const;
  const at = now.toISOString();
  const valid_until = renewalDeadline(request, old.valid_until, at);
  if (!valid_until) return { code: "RENEWAL_MUST_EXTEND" } as const;
  const next = {
    ...old,
    valid_until,
    updated_at: new Date(Math.max(now.getTime(), Date.parse(old.updated_at) + 1)).toISOString(),
  };
  return {
    publish: false,
    revision: productRevision(owner, next),
    renewal: { prior: old.valid_until, at, valid_until, paused: old.status === "paused" },
    table: {
      ...table,
      generated_at: at,
      products: table.products.map((r) => (r === old ? next : r)),
    },
    rows: [{ row: 1, sku: old.sku, category: old.category ?? "", action: "updated" as const }],
  };
}

export function productRevision(owner: string, row: CloudProductRecord) {
  return contentDigest({
    owner,
    sku: row.sku,
    title: row.title,
    category: row.category,
    unit: row.unit,
    currency: row.currency,
    price: row.price,
    stock: row.stock,
    ...(row.moq !== undefined ? { moq: row.moq } : {}),
    status: row.status,
    valid_until: row.valid_until,
    updated_at: row.updated_at,
  });
}

export function planProductEdit(
  input: ProductEdit,
  table: CloudProductTable,
  owner: string,
  now: Date,
  publicCategory?: string,
) {
  const record = table.products.find((row) => row.sku === input.sku);
  if (!record) return { code: "PRODUCT_NOT_FOUND" } as const;
  if (productRevision(owner, record) !== input.expected_revision)
    return { code: "PRODUCT_CHANGED" } as const;
  if (record.test || record.status !== "active" || Date.parse(record.valid_until) <= now.getTime())
    return { code: "PRODUCT_NOT_READY" } as const;
  const { price, currency, unit, title, stock, category } = input.changes;
  if (price !== undefined && (record.currency !== currency || record.unit !== unit))
    return { code: "PRICE_UNIT_MISMATCH" } as const;
  const next = { ...record };
  if (price !== undefined) next.price = Number(price);
  if (stock === null) delete next.stock;
  else if (stock !== undefined) next.stock = stock;
  if (title !== undefined) next.title = title;
  if (category !== undefined) next.category = category;
  const changed = productRevision(owner, next) !== input.expected_revision;
  const publish = next.title !== record.title || next.category !== record.category;
  if (publish && !next.category && !publicCategory) return { code: "CATEGORY_REQUIRED" } as const;
  if (changed) {
    // Avoid reusing a version when two requests complete within the same millisecond.
    next.updated_at = new Date(
      Math.max(now.getTime(), Date.parse(record.updated_at) + 1),
    ).toISOString();
  }
  return {
    publish,
    table: changed
      ? {
          ...table,
          generated_at: now.toISOString(),
          products: table.products.map((row) => (row === record ? next : row)),
        }
      : table,
    rows: [
      {
        row: 1,
        sku: record.sku,
        category: next.category ?? publicCategory ?? "",
        action: changed ? ("updated" as const) : ("unchanged" as const),
      },
    ],
    revision: productRevision(owner, next),
  };
}
