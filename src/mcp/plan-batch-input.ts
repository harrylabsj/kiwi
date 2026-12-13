import { manageSchema, parseManagement, planId } from "./manage-activity-input.js";
import { InvalidRecord } from "./store-record-input.js";
import type { PlanInput } from "./manage-activity.js";

export const PLAN_BATCH = "kiwi_merchant_plan_batch";
const actions = ["plan_create", "plan_pause", "plan_resume", "plan_change"];
const reference = "^pb_[a-f0-9]{48}$";
export const batchReference = (v: unknown): v is string =>
  typeof v === "string" && new RegExp(reference).test(v);
type Data = Record<string, unknown>;
const {
  sku,
  plan_id,
  product_revision,
  expected_revision,
  effective_from,
  effective_to,
  switch_at,
  quantity_min,
} = manageSchema.properties;
export const batchSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["preview", "prepare", "apply", "receipt"] },
    review_id: { type: "string", pattern: reference },
    items: {
      type: "array",
      minItems: 2,
      maxItems: 20,
      items: {
        type: "object",
        required: ["action", "sku"],
        additionalProperties: false,
        properties: {
          action: { type: "string", enum: actions },
          sku,
          plan_id,
          product_revision,
          expected_revision,
          effective_from,
          effective_to,
          switch_at,
          quantity_min,
        },
      },
    },
  },
};
type Query =
  | { action: "preview" | "prepare"; items: PlanInput[] }
  | { action: "apply" | "receipt"; review_id: string };
export function parsePlanBatch(v: Data): Query {
  const bad = (): never => {
    throw new InvalidRecord("INVALID_PLAN_BATCH");
  };
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length !== 2) return bad();
  const action = v.action;
  if (action === "apply" || action === "receipt") {
    if (!batchReference(v.review_id)) return bad();
    return { action, review_id: v.review_id };
  }
  if (
    (action !== "preview" && action !== "prepare") ||
    !Array.isArray(v.items) ||
    v.items.length < 2 ||
    v.items.length > 20
  )
    return bad();
  const first = v.items[0]?.action;
  const seen = new Set<string>();
  const ids = new Set<string>();
  const items: PlanInput[] = v.items.map((row) => {
    const item = parseManagement(row);
    if ("task_id" in item || seen.has(item.sku) || item.action !== first) return bad();
    if ("plan_id" in item) {
      if (ids.has(item.plan_id)) return bad();
      ids.add(item.plan_id);
    }
    seen.add(item.sku);
    return item;
  });
  return { action, items };
}

export function planRow(raw: Data, applied: boolean): Data {
  const { sku, action, state, effective_from, effective_to, quantity_min } = raw;
  const bad = (): never => {
    throw Error("Invalid plan result");
  };
  const validTime = (t: unknown) =>
    typeof t === "string" && Number.isFinite(Date.parse(t)) && /^\d{4}-\d\d-\d\dT/.test(t);
  const positive = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
  const id = (v: unknown) => typeof v === "string" && planId.test(v);
  if (
    typeof sku !== "string" ||
    !sku ||
    sku.trim() !== sku ||
    sku.length > 120 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(sku) ||
    typeof action !== "string" ||
    !actions.includes(action) ||
    state !== (action === "plan_pause" ? "PAUSED" : "ACTIVE") ||
    !(
      validTime(effective_from) ||
      (!applied && action === "plan_create" && effective_from === "now")
    ) ||
    !(effective_to === null || validTime(effective_to)) ||
    (typeof effective_to === "string" &&
      effective_from !== "now" &&
      Date.parse(effective_to) <= Date.parse(String(effective_from))) ||
    !(quantity_min === null || positive(quantity_min))
  )
    return bad();
  const base = { sku, action, state, effective_from, effective_to, quantity_min };
  if (!applied) {
    if (action !== "plan_create" && (!id(raw.plan_id) || !positive(raw.expected_revision)))
      return bad();
    if (
      raw.switch_at !== undefined &&
      (action !== "plan_change" || raw.switch_at !== effective_from)
    )
      return bad();
    return {
      ...base,
      ...(action === "plan_create"
        ? {}
        : { plan_id: raw.plan_id, expected_revision: raw.expected_revision }),
      ...(raw.switch_at !== undefined ? { switch_at: raw.switch_at } : {}),
    };
  }
  if (
    !id(raw.record_id) ||
    !positive(raw.revision) ||
    typeof raw.changed_since !== "boolean" ||
    (raw.previous_id !== undefined &&
      (action !== "plan_change" || !id(raw.previous_id) || raw.previous_id === raw.record_id))
  )
    return bad();
  return {
    ...base,
    record_id: raw.record_id,
    revision: raw.revision,
    changed_since: raw.changed_since,
    ...(raw.previous_id !== undefined ? { previous_id: raw.previous_id } : {}),
  };
}
