import { requestOwnerConfirmation } from "./owner-confirmation.js";
import {
  counterBasis,
  type NegotiationApprovalRecord,
  type NegotiationApprovalStore,
} from "../a2a/server/negotiation-approvals.js";
import type { CloudProductRecord } from "../cloud/product-source.js";
import type { MerchantPolicy } from "../config/profile.js";
import type { WorkbenchConfirmationStore } from "../http/merchant-management/webauthn-confirmation.js";
import type { CommandExecutor } from "../merchant-core/executor.js";
import type { MerchantCoreService } from "../merchant-core/service.js";
import { contentDigest } from "../negotiation/jcs.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import { decimalMajorToMinor } from "./application/money.js";

export const COUNTER_TOOL = "kiwi_owner_counter_decision";
type Input = Record<string, unknown>;
interface Context {
  queue: NegotiationApprovalStore;
  owner: string;
  merchantId: string;
  product: (sku: string) => CloudProductRecord | undefined;
  policy: () => MerchantPolicy | undefined;
  operating: () => boolean;
  now?: () => Date;
}
function legacyRecord(r: NegotiationApprovalRecord) {
  return !Object.hasOwn(r, "signed_counter") && r.currency === "CNY";
}
function legacyFields(r: NegotiationApprovalRecord) {
  const text = (s: unknown) =>
    typeof s === "string" && s.trim().length > 0 && s.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(s);
  if (
    !legacyRecord(r) ||
    !/^nap_[a-f0-9-]{36}$/.test(r.approval_id) ||
    !text(r.sku) ||
    !text(r.negotiation_id) ||
    (r.unit !== undefined && !text(r.unit)) ||
    !Number.isSafeInteger(r.quantity) ||
    r.quantity < 1 ||
    !Number.isSafeInteger(r.buyer_offer_minor) ||
    r.buyer_offer_minor < 0 ||
    (r.expires_at !== undefined && !Number.isFinite(Date.parse(r.expires_at))) ||
    (r.status === "pending" &&
      (r.decision_operation !== undefined ||
        r.approved_minor !== undefined ||
        r.alipay_total_minor !== undefined ||
        r.approved_by !== undefined ||
        r.rejected_by !== undefined))
  )
    throw Error("Invalid legacy record");
  return {
    approval_id: r.approval_id,
    negotiation_id: r.negotiation_id,
    sku: r.sku,
    quantity: r.quantity,
    unit: r.unit ?? null,
    currency: r.currency,
    buyer_offer_minor: r.buyer_offer_minor,
    expires_at: r.expires_at ?? null,
    status: r.status,
    unverified_buyer: true,
    ...(r.decision_operation ? { operation_id: r.decision_operation } : {}),
  };
}
function fields(r: NegotiationApprovalRecord) {
  return {
    approval_id: r.approval_id,
    negotiation_id: r.negotiation_id,
    sku: r.sku,
    currency: r.currency,
    ...(r.decision_operation
      ? {
          operation_id: r.decision_operation,
          ...(r.approved_minor !== undefined ? { approved_minor: r.approved_minor } : {}),
        }
      : {}),
    quantity: r.quantity,
    unit: r.unit ?? null,
    buyer_offer_minor: r.buyer_offer_minor,
    expires_at: r.expires_at,
    status: r.status,
  };
}
function current(ctx: Context, id: unknown, legacy = false) {
  const matches = ctx.queue.list(undefined, true).filter((x) => x.approval_id === id);
  if (matches.length !== 1) throw Error("No unique counter");
  const record = matches[0]!;
  if (legacy) {
    legacyFields(record);
    if (
      record.status !== "pending" ||
      (record.expires_at !== undefined &&
        !(Date.parse(record.expires_at) > (ctx.now?.() ?? new Date()).getTime()))
    )
      throw Error("Legacy counter no longer pending");
    return record;
  }
  if (
    !record?.signed_counter ||
    record.status !== "pending" ||
    record.currency !== "CNY" ||
    !Number.isSafeInteger(record.quantity) ||
    record.quantity < 1 ||
    !Number.isSafeInteger(record.buyer_offer_minor) ||
    record.buyer_offer_minor < 0 ||
    !record.expires_at ||
    !(Date.parse(record.expires_at) > (ctx.now?.() ?? new Date()).getTime())
  )
    throw Error("Counter no longer available");
  return record;
}
function verify(ctx: Context, args: Input) {
  const legacy = args.action === "reject_legacy";
  const r = current(ctx, args.approval_id, legacy);
  if (
    legacy &&
    (args.record_digest !== contentDigest(r) ||
      args.unverified_buyer !== true ||
      args.approved_minor !== undefined ||
      args.subtotal_minor !== undefined ||
      args.price !== undefined)
  )
    throw Error("Legacy rejection changed");
  if (
    args.owner !== ctx.owner ||
    args.merchant_id !== ctx.merchantId ||
    (!legacy && args.action !== "approve_counter" && args.action !== "reject_counter") ||
    args.approval_id !== r.approval_id ||
    args.sku !== r.sku ||
    args.negotiation_id !== r.negotiation_id ||
    args.quantity !== r.quantity ||
    args.unit !== (r.unit ?? null) ||
    args.currency !== r.currency ||
    args.buyer_offer_minor !== r.buyer_offer_minor ||
    args.expires_at !== (r.expires_at ?? null)
  )
    throw Error("Counter changed");
  if (args.action === "approve_counter") {
    const row = ctx.product(r.sku);
    if (
      !ctx.operating() ||
      !row ||
      row.sku !== r.sku ||
      row.status !== "active" ||
      row.test ||
      row.currency !== r.currency ||
      !(Date.parse(row.valid_until) > (ctx.now?.() ?? new Date()).getTime()) ||
      row.stock === undefined ||
      row.stock < r.quantity
    )
      throw Error("Product no longer eligible");
    const price = toMinorUnits(row.price, 2);
    if (
      !price.lossless ||
      !Number.isSafeInteger(args.approved_minor) ||
      Number(args.approved_minor) < r.buyer_offer_minor ||
      Number(args.approved_minor) > price.amount_minor ||
      !r.signed_counter ||
      r.signed_counter.basis !==
        counterBasis({ ...row, priceMinor: price.amount_minor, policy: ctx.policy() })
    )
      throw Error("Quote terms changed");
  }
  return r;
}

export function counterDecisionExecutor(ctx: Context): CommandExecutor {
  return {
    tool: COUNTER_TOOL,
    risk: "release_quote",
    requiresCommittedDecision: true,
    async readPreconditions(args) {
      const record = verify(ctx, args);
      return args.action === "reject_legacy" ? legacyFields(record) : fields(record);
    },
    async execute(args, _context, decision) {
      if (decision?.kind !== "committed" || decision.actorId !== ctx.owner || !decision.operationId)
        throw Error("Verified owner decision required");
      const record = verify(ctx, args);
      const proof = { operationId: decision.operationId, expectedRecord: contentDigest(record) };
      const result =
        args.action === "approve_counter"
          ? ctx.queue.approve({
              approval_id: record.approval_id,
              approved_minor: Number(args.approved_minor),
              approved_by: ctx.owner,
              committed_counter: proof,
            })
          : ctx.queue.reject({
              approval_id: record.approval_id,
              rejected_by: ctx.owner,
              ...(args.action === "reject_legacy"
                ? { committed_legacy_rejection: proof }
                : { committed_counter: proof }),
            });
      return { approval_id: result.approval_id, status: result.status };
    },
    async queryOutcome(args, _context, decision) {
      const record = ctx.queue
        .list(undefined, true)
        .find((r) => r.approval_id === args.approval_id);
      return decision.actorId === ctx.owner && record?.decision_operation === decision.operationId
        ? { status: "succeeded" }
        : { status: "unknown", error: "Counter decision receipt unavailable" };
    },
  };
}
export function counterAuthorization(actor: string) {
  return {
    actor_id: actor,
    actor_role: "owner",
    action: "counter.decide",
    authorization_generation: 0,
    matched_grant_ids: [],
  };
}
export function createCounterReview(
  ctx: Context & {
    core: Pick<MerchantCoreService, "prepareCounterDecision">;
    confirmations: Pick<WorkbenchConfirmationStore, "hasUsableCredential" | "createRequest">;
  },
) {
  return async (input: Input, actor: string, merchant: string, legacy = false): Promise<Input> => {
    if (!actor || actor !== ctx.owner || merchant !== ctx.merchantId)
      return { status: "blocked", code: "WRONG_STORE" };
    try {
      const display = legacy ? legacyFields : fields;
      const eligible = (r: NegotiationApprovalRecord) =>
        legacy ? legacyRecord(r) : !!r.signed_counter && r.currency === "CNY";
      if (
        input.action === "list" &&
        Object.keys(input).every((k) => ["action", "cursor"].includes(k))
      ) {
        const cursor = input.cursor ?? "0";
        if (typeof cursor !== "string" || !/^(0|[1-9]\d{0,7})$/.test(cursor))
          return { status: "invalid" };
        const all = ctx.queue.list("pending", true).filter(eligible);
        const start = Number(cursor),
          page = all.slice(start, start + 10);
        return {
          status: "verified",
          total: all.length,
          items: page.map((r) => display(r)),
          next_cursor: start + page.length < all.length ? String(start + page.length) : null,
        };
      }
      if (typeof input.approval_id !== "string" || !/^nap_[a-f0-9-]{36}$/.test(input.approval_id))
        return { status: "invalid" };
      if (input.action === "status" && Object.keys(input).length === 2) {
        const matches = ctx.queue
          .list(undefined, true)
          .filter((r) => r.approval_id === input.approval_id);
        const item = matches.length === 1 ? matches[0] : undefined;
        return item && eligible(item)
          ? { status: "verified", item: display(item) }
          : { status: "unavailable" };
      }
      if (
        (legacy
          ? input.action !== "reject_legacy"
          : input.action !== "approve_counter" && input.action !== "reject_counter") ||
        Object.keys(input).some(
          (k) =>
            ![
              "action",
              "approval_id",
              "negotiation_id",
              "sku",
              "buyer_offer_minor",
              "quantity",
              "unit",
              "currency",
              "price",
            ].includes(k),
        )
      )
        return { status: "invalid" };
      const item = current(ctx, input.approval_id, legacy);
      const summary = display(item);
      if (
        ["negotiation_id", "sku", "buyer_offer_minor", "quantity", "unit", "currency"].some(
          (k) => input[k] !== summary[k as keyof typeof summary],
        )
      )
        return { status: "blocked", code: "COUNTER_CHANGED" };
      let price: number | undefined;
      if (input.action === "approve_counter") {
        if (typeof input.price !== "string" || input.price.length > 32)
          return { status: "invalid" };
        price = Number(decimalMajorToMinor("CNY", input.price).amount_minor);
        if (!Number.isSafeInteger(price * item.quantity)) return { status: "invalid" };
      } else if (input.price !== undefined) return { status: "invalid" };
      if (!ctx.confirmations.hasUsableCredential(merchant, actor))
        return { status: "blocked", code: "DEVICE_REQUIRED" };
      const args = {
        ...summary,
        ...(legacy ? { record_digest: contentDigest(item) } : {}),
        owner: actor,
        merchant_id: merchant,
        action: input.action,
        ...(price !== undefined
          ? { approved_minor: price, subtotal_minor: price * item.quantity }
          : {}),
      };
      const { candidate } = await ctx.core.prepareCounterDecision(args);
      const expiresAt = new Date(
        Math.min(
          item.expires_at === undefined ? Infinity : Date.parse(item.expires_at),
          Date.parse(candidate.expires_at),
          (ctx.now?.() ?? new Date()).getTime() + 300000,
        ),
      ).toISOString();
      return {
        status: "awaiting_device",
        approval_id: item.approval_id,
        action: input.action,
        ...requestOwnerConfirmation(
          ctx.confirmations,
          candidate,
          merchant,
          actor,
          counterAuthorization(actor),
          expiresAt,
        ),
      };
    } catch {
      return { status: "blocked", code: "VERIFY_COUNTER_AND_PRODUCT" };
    }
  };
}
