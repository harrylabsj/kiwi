import type { WriteApprovalCandidate } from "../agent/merchant/action-candidate.js";
import type { MerchantOperationsFacade } from "../merchant-core/ops/facade.js";
import { MerchantWorkbenchError } from "../merchant/workbench-service.js";

import {
  orderSelector,
  orderNumberRef,
  orderQueryDigest,
  publicOrder,
} from "./store-order-query.js";
import { localPlan, planAuthority, ownerTodo, taskVersion } from "./manage-activity.js";
import { activitySchema, sections, candidatePattern, pendingKind } from "./store-activity-schema.js";
export interface StoreActivitySource {
  merchantId: string;
  ownerPrincipalId: string;
  operations: Pick<
    MerchantOperationsFacade,
    "listPlans" | "listOpportunities" | "listFollowUps" | "listOrders"
  >;
  pending: () => WriteApprovalCandidate[];
  approval?: (candidateId: string) => Record<string, unknown>;
  correction?: ReturnType<typeof import("../merchant-core/orders/manual-corrections.js").createManualCorrections>["summary"];
  orderReceipt?: (order: ReturnType<MerchantOperationsFacade["listOrders"]>[number]) => boolean;
  batch?: ReturnType<typeof import("./plan-batch.js").createPlanBatch>;
  manage?: ReturnType<typeof import("./manage-activity.js").createActivityManager>;
  record?: ReturnType<typeof import("./store-records.js").createStoreRecorder>;
}

export function readStoreActivity(source: StoreActivitySource, args: Record<string, unknown>) {
  const { section, limit = 10, cursor = "0" } = args;
  const lookup = orderSelector(args);
  const targeted = ["order_ref", "record_id", "evidence_source","correction_ref"].some((field) =>
    Object.hasOwn(args, field),
  );
  if (
    Object.keys(args).some((k) => !Object.hasOwn(activitySchema.properties, k)) ||
    (Object.hasOwn(args,"pending_kind") &&
      (section!=="approvals" || Object.keys(args).length!==2 || !pendingKind(args.pending_kind))) ||
    (Object.hasOwn(args, "candidate_id") &&
      (section !== "approvals" ||
        Object.keys(args).length !== 2 ||
        typeof args.candidate_id !== "string" ||
        !new RegExp(candidatePattern).test(args.candidate_id))) ||
    (targeted && (!lookup || section !== "orders")) ||
    typeof cursor !== "string" ||
    !/^(0|[1-9][0-9]{0,8})$/.test(cursor) ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20 ||
    typeof section !== "string" ||
    !sections.some((value) => value === section)
  ) {
    throw new MerchantWorkbenchError("validation", "请指定经营项目和有效的分页参数。");
  }
  const start = Number(cursor);
  const end = start + limit;
  const { merchantId, ownerPrincipalId, operations } = source;
  function page<T extends { merchant_id: string } | { principal_id: string }>(
    rows: T[],
    project: (row: T) => Record<string, unknown>,
  ) {
    if (
      rows.some((r) =>
        "merchant_id" in r ? r.merchant_id !== merchantId : r.principal_id !== ownerPrincipalId,
      )
    ) {
      throw new Error("store mismatch");
    }
    const items = rows.slice(start, end).map(project);
    return {
      source: "store-operations",
      section,
      total: rows.length,
      items,
      next_cursor: start + items.length < rows.length ? String(start + items.length) : null,
      observed_at: new Date().toISOString(),
    };
  }
  try {
    switch (section) {
      case "approvals":
        if(pendingKind(args.pending_kind)){
          // Do not let a client select the first row of a paged list. Resolve
          // all matches and the sole receipt in this synchronous owner read.
          const kind=args.pending_kind,at=Date.now();
          const rows=source.pending().filter(r=>r.status==="pending_approval"&&Date.parse(r.expires_at)>at);
          if(rows.some(r=>r.principal_id!==ownerPrincipalId)||new Set(rows.map(r=>r.candidate_id)).size!==rows.length)
            throw Error("Unverified approval list");
          const matches=rows.filter(r=>r.tool==="kiwi_workbench_"+kind);
          const response={source:"store-operations",section,pending_kind:kind,
            checked_pending:rows.length,total:matches.length,next_cursor:null,observed_at:new Date(at).toISOString()};
          if(matches.length!==1)return {...response,items:[]};
          const row=matches[0]!;
          if(!new RegExp(candidatePattern).test(row.candidate_id))throw Error("Invalid approval reference");
          const item=source.approval?.(row.candidate_id);
          if(!item||item.candidate_id!==row.candidate_id||item.tool!==row.tool||item.risk!==row.risk||
             item.expires_at!==row.expires_at||item.candidate_status!=="pending_approval")throw Error("Approval changed");
          // No confirmation references or draft details are returned for a
          // type lookup. A later decision requires an explicit original id.
          const {candidate_id,tool,risk,expires_at,candidate_status,operation_id,operation_status,decision}=item;
          return {...response,items:[{candidate_id,tool,risk,expires_at,candidate_status,
            ...(operation_id!==undefined||operation_status!==undefined||decision!==undefined?{operation_id,operation_status,decision}:{})}]};
        }
        if (typeof args.candidate_id === "string") {
          const item = source.approval?.(args.candidate_id);
          if (!item || item.candidate_id !== args.candidate_id) throw Error("Missing approval");
          return {
            source: "store-operations",
            section,
            total: 1,
            items: [item],
            next_cursor: null,
            observed_at: new Date().toISOString(),
          };
        }
        return page(
          source
            .pending()
            .filter(
              (r) => r.status === "pending_approval" && Date.parse(r.expires_at) > Date.now(),
            ),
          ({ candidate_id, tool, risk, created_at, expires_at }) => ({
            candidate_id,
            tool,
            risk,
            created_at,
            expires_at,
          }),
        );
      case "plans":
        return page(operations.listPlans(), (plan) => {
          const { plan_id, sku, status, effective_from, effective_to, revision } = plan;
          const local = localPlan(plan, ownerPrincipalId);
          return {
            plan_id,
            sku,
            status,
            effective_from,
            effective_to: effective_to ?? null,
            revision,
            local_plan: local,
            plan_access: planAuthority(plan,ownerPrincipalId,new Date().toISOString()),
            ...(local && Number.isSafeInteger(plan.conditions.quantity_min)
              ? { quantity_min: plan.conditions.quantity_min }
              : {}),
          };
        });
      case "opportunities":
        return page(
          operations.listOpportunities(),
          ({ opportunity_id, status, next_action_due_at, revision }) => ({
            opportunity_id,
            status,
            next_action_due_at,
            revision,
          }),
        );
      case "followups":
        return page(operations.listFollowUps(), (task) => {
          const { task_id, opportunity_id, action_type, status, due_at, attempts, max_attempts } =
            task;
          return {
            task_id,
            opportunity_id,
            action_type,
            status,
            due_at,
            attempts,
            max_attempts,
            ...(ownerTodo(task) ? { version: taskVersion(task) } : {}),
          };
        });
      case "orders": {
        const orders = operations.listOrders();
        if (!lookup) return page(orders, publicOrder);
        if (orders.some((row) => row.merchant_id !== merchantId)) throw Error("Store mismatch");
        const matches = orders.filter((row) =>
          "record_id" in lookup
            ? row.record_id === lookup.record_id
            : orderNumberRef(row.external_order_id) === lookup.order_ref &&
              (!lookup.evidence_source || row.evidence_source === lookup.evidence_source),
        );
        // An ambiguous number must not produce a guessed payment state.
        const single = matches.length === 1 ? matches[0] : undefined;
        const sources = [...new Set(matches.map((row) => publicOrder(row).evidence_source))].sort();
        const items: Record<string, unknown>[] = single
          ? [
              {
                ...publicOrder(single),
                ...(single.evidence_source==="manual_report" && source.correction
                  ? {correction:source.correction(single,"record_id" in lookup?lookup.correction_ref:undefined)}:{}),
                ...(single.source_namespace === "workbuddy-manual" && !single.source_version?.startsWith("kiwi.manual.v1.")
                  ? { submission_verified: source.orderReceipt?.(single) === true }
                  : {}),
              },
            ]
          : [];
        return {
          source: "store-operations",
          section,
          total: matches.length,
          items,
          next_cursor: null,
          order_query: orderQueryDigest(lookup),
          sources,
          observed_at: new Date().toISOString(),
        };
      }
      default:
        throw new Error("invalid section");
    }
  } catch {
    throw new MerchantWorkbenchError("unavailable", "无法核实本店经营记录，请稍后重试。");
  }
}
