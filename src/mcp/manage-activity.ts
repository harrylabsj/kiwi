import type { DatabaseSync } from "node:sqlite";
import { contentDigest } from "../negotiation/jcs.js";
import type { MerchantOperationsFacade } from "../merchant-core/ops/facade.js";
import { FollowUpRepository, type FollowUpTask } from "../merchant-core/followup/repository.js";
import { FollowUpError } from "../merchant-core/followup/types.js";
import { OperatingPlanError, type OperatingPlan } from "../merchant-core/operating/types.js";
import type { GovernanceRuntime } from "../merchant-core/ownership/runtime.js";
import { inImmediateTransaction } from "../merchant-core/storage/transaction.js";
import type { CloudProductRecord } from "../cloud/product-source.js";
import { productRevision } from "../cloud/product-edit.js";
import { InvalidRecord } from "./store-record-input.js";
import { parseManagement, type ManagementInput } from "./manage-activity-input.js";

const source = "file-product-table";
type Context = {
  db: DatabaseSync;
  operations: MerchantOperationsFacade;
  ownerPrincipalId: string;
  governance: Pick<GovernanceRuntime, "featureEnabled" | "writeUnderOwnership">;
  product: (sku: string) => CloudProductRecord | undefined;
  now?: () => string;
};
function reject(code: string): never {
  throw new InvalidRecord(code);
}

export function taskVersion(t: FollowUpTask) {
  return contentDigest({
    id: t.task_id,
    shop: t.merchant_id,
    opportunity: t.opportunity_id,
    state: t.status,
    due: t.due_at,
    updated: t.updated_at,
    attempts: t.attempts,
    version: t.target_version,
    trigger: t.trigger_event,
    action: t.action_type,
  });
}
export function ownerTodo(t: FollowUpTask) {
  return (
    t.action_type === "merchant_todo" &&
    t.trigger_event === "owner_requested" &&
    t.opportunity_id !== null &&
    (t.status === "PENDING" || t.status === "READY") &&
    t.lease_owner === null &&
    t.attempts === 0 &&
    !t.stop_requested &&
    !t.external_call_started &&
    Object.keys(t.payload).length === 0
  );
}
export function localPlan(plan: OperatingPlan, actor: string) {
  return (
    plan.source === source &&
    plan.source_account_id === plan.merchant_id &&
    plan.authorization.owner === actor &&
    !plan.authorization.scopes.length &&
    !plan.private_rules_ref &&
    !plan.billing_ref &&
    !plan.template_id &&
    !Object.keys(plan.actions).length &&
    Object.keys(plan.conditions).every((k) => ["allowed_units", "quantity_min"].includes(k))
  );
}
type PlanInput = Exclude<ManagementInput, { task_id: string }>;
type TodoInput = Extract<ManagementInput, { task_id: string }>;
type Receipt = {
  record_id: string;
  state: string;
  revision?: number;
  previous_id?: string;
  due_at?: string;
  effective_from?: string;
  effective_to?: string | null;
};

function planChange(ctx: Context, input: PlanInput, actor: string, now: string): Receipt {
  const ops = ctx.operations;
  const existing =
    "plan_id" in input
      ? ops.listPlans({ sku: input.sku }).find((p) => p.plan_id === input.plan_id)
      : undefined;
  if (
    "plan_id" in input &&
    (!existing ||
      existing.merchant_id !== ops.merchantId ||
      existing.sku !== input.sku ||
      existing.revision !== input.expected_revision ||
      !localPlan(existing, actor))
  )
    return reject("PLAN_CHANGED_OR_UNSUPPORTED");
  const receipt = (p: OperatingPlan): Receipt => {
    if (p.merchant_id !== ops.merchantId || p.sku !== input.sku || !localPlan(p, actor))
      return reject("PLAN_MISMATCH");
    return {
      record_id: p.plan_id,
      state: p.status,
      revision: p.revision,
      effective_from: p.effective_from,
      effective_to: p.effective_to ?? null,
    };
  };
  if (input.action === "plan_pause") {
    if (existing?.status !== "ACTIVE") return reject("PLAN_CHANGED");
    return receipt(ops.pausePlan(input.plan_id, input.expected_revision, actor));
  }
  const product = ctx.product(input.sku);
  if (
    !product ||
    product.sku !== input.sku ||
    product.status !== "active" ||
    product.test ||
    !(Date.parse(product.valid_until) > Date.parse(now))
  )
    return reject("PRODUCT_UNAVAILABLE");
  if (existing) {
    const units = existing.conditions.allowed_units;
    if (!Array.isArray(units) || units.length !== 1 || units[0] !== product.unit)
      return reject("PRODUCT_CHANGED");
    if (
      existing.authorization.revoked_at ||
      (existing.authorization.expires_at &&
        !(Date.parse(existing.authorization.expires_at) > Date.parse(now)))
    )
      return reject("PLAN_AUTHORIZATION_UNAVAILABLE");
  }
  if (input.action === "plan_resume") {
    if (existing?.status !== "PAUSED") return reject("PLAN_CHANGED");
    if (Date.parse(existing.effective_from) > Date.parse(now)) return reject("PLAN_NOT_STARTED");
    return receipt(ops.resumePlan(input.plan_id, input.expected_revision, actor));
  }
  if (
    !("product_revision" in input) ||
    productRevision(ops.merchantId, product) !== input.product_revision
  )
    return reject("PRODUCT_CHANGED");
  const min = input.quantity_min ?? existing?.conditions.quantity_min ?? product.moq;
  if (
    min !== undefined &&
    (typeof min !== "number" || !Number.isSafeInteger(min) || min < (product.moq ?? 1))
  )
    return reject("CHECK_MINIMUM");
  const conditions = {
    allowed_units: [product.unit],
    ...(min !== undefined ? { quantity_min: min } : {}),
  };
  if (input.effective_to && Date.parse(input.effective_to) <= Date.parse(now))
    return reject("PLAN_EXPIRED");
  if (input.action === "plan_create") {
    const effective_from = input.effective_from === "now" ? now : input.effective_from;
    if (Date.parse(effective_from) >= Date.parse(product.valid_until))
      return reject("PRODUCT_EXPIRES_BEFORE_START");
    return receipt(
      ops.createPlan(
        {
          sku: input.sku,
          source,
          source_account_id: ops.merchantId,
          effective_from,
          ...(input.effective_to ? { effective_to: input.effective_to } : {}),
          conditions,
          actions: {},
          authorization: { owner: actor, scopes: [] },
        },
        { actor },
      ),
    );
  }
  if (existing?.status !== "ACTIVE") return reject("PLAN_CHANGED");
  const patch = { conditions, ...(input.effective_to ? { effective_to: input.effective_to } : {}) };
  const target = { plan_id: input.plan_id, expected_revision: input.expected_revision, patch };
  if (input.switch_at) {
    if (Date.parse(input.switch_at) >= Date.parse(product.valid_until))
      return reject("PRODUCT_EXPIRES_BEFORE_START");
    const result = ops.switchPlanVersion({ ...target, effective_from: input.switch_at }, { actor });
    return { ...receipt(result.next), previous_id: result.previous.plan_id };
  }
  if (Date.parse(existing.effective_from) <= Date.parse(now))
    return reject("FUTURE_SWITCH_REQUIRED");
  return receipt(ops.updatePlan(target, { actor }));
}

function todoChange(
  ops: MerchantOperationsFacade,
  input: TodoInput,
  now: string,
  key: string,
): Receipt {
  const merchant = ops.merchantId;
  const t = ops.followups.get(merchant, input.task_id);
  if (
    !t ||
    t.merchant_id !== merchant ||
    !ownerTodo(t) ||
    !t.opportunity_id ||
    taskVersion(t) !== input.expected_version
  )
    return reject("TASK_CHANGED_OR_UNSUPPORTED");
  if (input.action === "followup_complete") {
    const done = ops.followups.completeOwnerTodo(merchant, t.task_id);
    if (done.status !== "SUCCEEDED" || done.merchant_id !== merchant) return reject("TASK_CHANGED");
    return { record_id: done.task_id, state: done.status };
  }
  if (input.action === "followup_cancel") {
    const stopped = ops.stopFollowUp(t.task_id, false);
    if (stopped.status !== "CANCELLED") return reject("TASK_CHANGED");
    return { record_id: stopped.task_id, state: stopped.status };
  }
  const target = ops.getOpportunity(t.opportunity_id);
  if (
    !target ||
    target.merchant_id !== merchant ||
    target.status === "CLOSED" ||
    String(target.revision) !== t.target_version
  )
    return reject("OPPORTUNITY_CHANGED");
  if (!input.due_at || Date.parse(input.due_at) <= Date.parse(now)) return reject("DUE_NOT_FUTURE");
  if (
    ops
      .listFollowUps({ opportunityId: t.opportunity_id })
      .some(
        (other) =>
          other.action_type === "merchant_todo" &&
          other.due_at === input.due_at &&
          !["CANCELLED", "SUCCEEDED"].includes(other.status),
      )
  )
    return reject("DUPLICATE_TODO");
  const stopped = ops.stopFollowUp(t.task_id, false);
  if (stopped.status !== "CANCELLED") return reject("TASK_CHANGED");
  const next = ops.scheduleFollowUp({
    opportunity_id: t.opportunity_id,
    trigger_event: t.trigger_event,
    action_type: t.action_type,
    target_version: t.target_version,
    due_at: input.due_at,
    max_attempts: t.max_attempts,
    idempotency_key: key,
    payload: {},
  });
  if (
    next.merchant_id !== merchant ||
    next.opportunity_id !== t.opportunity_id ||
    next.status !== "PENDING" ||
    next.due_at !== input.due_at
  )
    return reject("TASK_CHANGED");
  return {
    record_id: next.task_id,
    previous_id: t.task_id,
    state: next.status,
    due_at: input.due_at,
  };
}

export function createActivityManager(ctx: Context) {
  const { db, operations: ops, governance } = ctx;
  const merchantId = ops.merchantId;
  const now = ctx.now ?? (() => new Date().toISOString());
  const journal = new FollowUpRepository({ db, now });
  return (args: Record<string, unknown>, actor: string, store: string): Record<string, unknown> => {
    if (!actor || actor !== ctx.ownerPrincipalId || store !== merchantId)
      return { status: "blocked", code: "STORE_MISMATCH" };
    try {
      const input = parseManagement(args);
      const operation = "workbuddy." + input.action;
      const request = { merchantId, actor, input };
      const digest = contentDigest({ operation, request });
      const key = "manage-v1:" + digest;
      const write = () => {
        const prior = journal.readIdempotent(merchantId, key);
        if (prior && (prior.operation !== operation || prior.requestDigest !== digest))
          return reject("RECEIPT_CONFLICT");
        const todo = "task_id" in input;
        const result: Receipt = prior
          ? JSON.parse(prior.result)
          : todo
            ? todoChange(ops, input, now(), key)
            : planChange(ctx, input, actor, now());
        const current = todo
          ? ops.followups.get(merchantId, result.record_id)
          : ops.listPlans({ sku: input.sku }).find((p) => p.plan_id === result.record_id);
        const unchanged =
          current?.merchant_id === merchantId &&
          current.status === result.state &&
          (!("revision" in current) || result.revision === current.revision);
        if (!prior) {
          if (!unchanged) return reject("READBACK_FAILED");
          journal.saveIdempotent({ merchantId, key, operation, request, result });
        }
        return {
          status: "applied",
          action: input.action,
          receipt_id: digest,
          replay: Boolean(prior),
          changed_since: !unchanged,
          ...result,
        };
      };
      return governance.featureEnabled
        ? governance.writeUnderOwnership(write)
        : inImmediateTransaction(db, write);
    } catch (error) {
      if (error instanceof InvalidRecord) return { status: "blocked", code: error.message };
      if (error instanceof OperatingPlanError || error instanceof FollowUpError)
        return { status: "blocked", code: error.code.toUpperCase() };
      return { status: "unknown", code: "RECHECK_ACTIVITY" };
    }
  };
}
