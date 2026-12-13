import { orderNumberRef } from "./store-order-query.js";
import { contentDigest } from "../negotiation/jcs.js";
import {
  WORKBENCH_SUPPORTED_CURRENCIES,
  decimalMajorToMinor,
} from "../merchant/application/money.js";
export const RECORD_TOOL = "kiwi_merchant_record_activity";
export const recordSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["manual_order", "followup"] },
    order_no: { type: "string", maxLength: 128 },
    currency: { type: "string", enum: [...WORKBENCH_SUPPORTED_CURRENCIES] },
    observed_at: { type: "string", format: "date-time" },
    lines: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["sku", "quantity", "line_total"],
        properties: {
          sku: { type: "string", maxLength: 128 },
          quantity: { type: "integer", minimum: 1 },
          line_total: { type: "string", description: "本行合计，使用主货币单位的十进制字符串" },
        },
      },
    },
    opportunity_id: { type: "string", maxLength: 128 },
    expected_revision: { type: "integer", minimum: 1 },
    due_at: { type: "string", format: "date-time" },
  },
};

type Input = Record<string, unknown>;
export class InvalidRecord extends Error {}
function reject(code: string): never {
  throw new InvalidRecord(code);
}
function only(args: Input, fields: string[]) {
  if (Object.keys(args).some((k) => !fields.includes(k))) reject("UNSUPPORTED_FIELDS");
}
function identifier(value: unknown) {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    !value ||
    value.length > 128 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  )
    return reject("INVALID_IDENTIFIER");
  return value;
}
function positive(n: unknown) {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) return reject("INVALID_INTEGER");
  return n;
}
export function activityInstant(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    return reject("INVALID_TIMESTAMP");
  return new Date(value).toISOString();
}
export function parseActivity(args: Input) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return reject("INVALID_ACTION");
  if (args.action === "followup") {
    only(args, ["action", "opportunity_id", "expected_revision", "due_at"]);
    const opportunity_id = identifier(args.opportunity_id);
    const due_at = activityInstant(args.due_at);
    return {
      action: "followup" as const,
      key: contentDigest(["followup", opportunity_id, due_at]),
      opportunity_id,
      due_at,
      expected_revision: positive(args.expected_revision),
    };
  }
  if (args.action !== "manual_order") return reject("INVALID_ACTION");
  only(args, ["action", "order_no", "currency", "observed_at", "lines"]);
  const order_no = identifier(args.order_no);
  const currency = args.currency;
  if (typeof currency !== "string" || !WORKBENCH_SUPPORTED_CURRENCIES.has(currency))
    return reject("INVALID_CURRENCY");
  if (!Array.isArray(args.lines) || !args.lines.length || args.lines.length > 100)
    return reject("INVALID_LINES");
  const seen = new Set<string>();
  let total_minor = 0;
  const lines = args.lines
    .map((row: unknown) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return reject("INVALID_LINES");
      const line = row as Input;
      only(line, ["sku", "quantity", "line_total"]);
      const sku = identifier(line.sku);
      if (seen.has(sku)) reject("DUPLICATE_SKU");
      seen.add(sku);
      const quantity = positive(line.quantity);
      const text = line.line_total;
      if (typeof text !== "string" || text.length > 32) return reject("INVALID_AMOUNT");
      let amount_minor: number;
      try {
        amount_minor = Number(decimalMajorToMinor(currency, text).amount_minor);
      } catch {
        return reject("INVALID_AMOUNT");
      }
      total_minor += amount_minor;
      if (!Number.isSafeInteger(total_minor)) reject("INVALID_AMOUNT");
      return { line_id: sku, sku, quantity, amount_minor };
    })
    .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
  return {
    action: "manual_order" as const,
    key: orderNumberRef(order_no),
    order_no,
    currency,
    lines,
    total_minor,
    observed_at: activityInstant(args.observed_at),
  };
}
