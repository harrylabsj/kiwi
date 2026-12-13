/** The adapter only needs the wire contract, never the pricing engine. */
export const STAFF_CHECK = "kiwi_merchant_staff_check";
export const staffChecks = [
  "price", "bulk", "bargain", "stock", "delivery", "knowledge", "escalation", "privacy",
] as const;
export const staffCheckSchema = {
  type: "object",
  required: ["sku", "quantity"],
  additionalProperties: false,
  properties: {
    sku: { type: "string", minLength: 1, maxLength: 128 },
    quantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
  },
};

export function validStaffInput(v?: Record<string, unknown>): v is { sku: string; quantity: number } {
  return !!v && Object.keys(v).sort().join() === "quantity,sku" &&
    typeof v.sku === "string" && /^[\p{L}\p{N}._:/-]{1,128}$/u.test(v.sku) &&
    !Object.hasOwn(Object.prototype, v.sku) && typeof v.quantity === "number" &&
    Number.isSafeInteger(v.quantity) && v.quantity >= 1 && v.quantity <= 1_000_000;
}
