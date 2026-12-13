import { activityInstant, InvalidRecord } from "./store-record-input.js";

export const MANAGE_TOOL = "kiwi_merchant_manage_activity";
const actions = [
  "plan_create",
  "plan_pause",
  "plan_resume",
  "plan_change",
  "followup_cancel",
  "followup_complete",
  "followup_reschedule",
] as const;
export const manageSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: [...actions] },
    sku: { type: "string", maxLength: 120 },
    product_revision: { type: "string" },
    plan_id: { type: "string" },
    expected_revision: { type: "integer", minimum: 1 },
    effective_from: { type: "string" },
    effective_to: { type: "string" },
    switch_at: { type: "string" },
    quantity_min: { type: "integer", minimum: 1 },
    task_id: { type: "string" },
    expected_version: { type: "string" },
    due_at: { type: "string" },
  },
};
type Args = Record<string, unknown>;
function invalid(): never {
  throw new InvalidRecord("INVALID_MANAGEMENT_REQUEST");
}
function positive(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return invalid();
  return value;
}
function text(value: unknown, re: RegExp) {
  if (typeof value !== "string" || !re.test(value) || value !== value.trim()) return invalid();
  return value;
}
const revision = /^sha256:[a-f0-9]{64}$/;
export const planId = /^plan_[a-f0-9-]{36}$/;
export const taskId = /^fu_[a-f0-9-]{36}$/;
export function parseManagement(args: Args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return invalid();
  const { action } = args;
  const only = (...keys: string[]) => {
    if (Object.keys(args).some((k) => k !== "action" && !keys.includes(k))) invalid();
  };
  if (
    action === "followup_complete" ||
    action === "followup_cancel" ||
    action === "followup_reschedule"
  ) {
    only("task_id", "expected_version", ...(action === "followup_reschedule" ? ["due_at"] : []));
    return {
      action,
      task_id: text(args.task_id, taskId),
      expected_version: text(args.expected_version, revision),
      ...(action === "followup_reschedule" ? { due_at: activityInstant(args.due_at) } : {}),
    } as const;
  }
  const sku = text(args.sku, /^[^\p{Cc}\p{Zl}\p{Zp}]{1,120}$/u);
  const target = () => ({
    sku,
    plan_id: text(args.plan_id, planId),
    expected_revision: positive(args.expected_revision),
  });
  if (action === "plan_pause" || action === "plan_resume") {
    only("sku", "plan_id", "expected_revision");
    return { action, ...target() } as const;
  }
  if (action !== "plan_create" && action !== "plan_change") return invalid();
  const terms = {
    product_revision: text(args.product_revision, revision),
    ...(args.quantity_min !== undefined ? { quantity_min: positive(args.quantity_min) } : {}),
    ...(args.effective_to !== undefined
      ? { effective_to: activityInstant(args.effective_to) }
      : {}),
  };
  if (action === "plan_create") {
    only("sku", "product_revision", "effective_from", "effective_to", "quantity_min");
    return {
      action,
      sku,
      ...terms,
      effective_from: args.effective_from === "now" ? "now" : activityInstant(args.effective_from),
    } as const;
  }
  only(
    "sku",
    "product_revision",
    "plan_id",
    "expected_revision",
    "effective_to",
    "quantity_min",
    "switch_at",
  );
  if (!terms.effective_to && !terms.quantity_min) return invalid();
  return {
    action,
    ...target(),
    ...terms,
    ...(args.switch_at !== undefined ? { switch_at: activityInstant(args.switch_at) } : {}),
  } as const;
}
export type ManagementInput = ReturnType<typeof parseManagement>;
