export const FLOOR_TOOL = "kiwi_merchant_floor_review";
export const isFloorRef = (v: unknown): v is string =>
  typeof v === "string" && /^fl_[a-f0-9]{48}$/.test(v);
export const floorPath = (v: string) =>
  /^\/merchant\/trusted\/review\?floor=fl_[a-f0-9]{48}$/.test(v);
export const floorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["manage", "receipt"] },
    scope: { type: "string", enum: ["store", "product"] },
    sku: { type: "string", maxLength: 120 },
    request_id: { type: "string", pattern: "^fl_[a-f0-9]{48}$" },
  },
};
export type FloorRequest =
  | { action: "manage"; scope: "store" }
  | { action: "manage"; scope: "product"; sku: string }
  | { action: "receipt"; request_id: string };
export function validFloorRequest(input: Record<string, unknown>): input is FloorRequest {
  const keys = Object.keys(input).sort().join();
  if (input.action === "receipt")
    return keys === "action,request_id" && isFloorRef(input.request_id);
  if (input.action !== "manage") return false;
  if (input.scope === "store") return keys === "action,scope";
  const sku = input.sku;
  return (
    keys === "action,scope,sku" &&
    input.scope === "product" &&
    typeof sku === "string" &&
    !!sku.trim() &&
    sku === sku.trim() &&
    sku.length <= 120 &&
    !Object.hasOwn(Object.prototype, sku) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sku)
  );
}
