import { contentDigest } from "../negotiation/jcs.js";

export const correctionPattern = "^oc_[a-f0-9]{48}$";
export function validCorrectionRef(v: unknown): v is string {
  return typeof v === "string" && new RegExp(correctionPattern).test(v);
}
export const orderRecordPattern =
  "^ord_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
export const isOrderReviewPath = (value: string) =>
  /^\/merchant\/trusted\/review\?order=ord_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}&request=oc_[a-f0-9]{48}$/.test(
    value,
  );
export const evidenceSources = ["manual_report", "csv_import", "external_verified"] as const;
export const orderNumberRef = (orderNo: string) => contentDigest(["manual_order", orderNo]);
export type OrderSelector =
  { order_ref: string; evidence_source?: string } | { record_id: string; correction_ref?: string };
type Fields = Record<string, unknown>;
export function validRecordId(value: unknown): value is string {
  return typeof value === "string" && new RegExp(orderRecordPattern).test(value);
}
export function isEvidenceSource(value: unknown): value is (typeof evidenceSources)[number] {
  return evidenceSources.some((entry) => entry === value);
}

export function orderSelector(args: Fields): OrderSelector | undefined {
  const keys = Object.keys(args).sort().join();
  if (
    keys === "correction_ref,record_id,section" &&
    validRecordId(args.record_id) &&
    validCorrectionRef(args.correction_ref)
  )
    return { record_id: args.record_id, correction_ref: args.correction_ref };
  if (keys === "record_id,section" && validRecordId(args.record_id))
    return { record_id: args.record_id };
  if (typeof args.order_ref !== "string" || !/^sha256:[a-f0-9]{64}$/.test(args.order_ref)) return;
  if (keys === "order_ref,section") return { order_ref: args.order_ref };
  if (keys === "evidence_source,order_ref,section" && isEvidenceSource(args.evidence_source))
    return { order_ref: args.order_ref, evidence_source: args.evidence_source };
}
export const orderQueryDigest = (query: OrderSelector) =>
  contentDigest(["kiwi.order-status.v1", query]);

// CSV/manual status columns are free text. Never pass arbitrary source
// strings, customer details or monetary amounts through the read-only scope.
const states = {
  payment_status: [
    "pending",
    "unpaid",
    "已支付",
    "已付款",
    "待支付",
    "待付款",
    "未支付",
    "未付款",
    "部分付款",
    "部分支付",
    "支付失败",
    "已退款",
    "部分退款",
    "paid",
    "partially_paid",
    "failed",
    "authorized",
    "captured",
    "refunded",
    "partially_refunded",
    "cancelled",
    "canceled",
    "unknown",
  ],
  fulfillment_status: [
    "pending",
    "unfulfilled",
    "已发货",
    "待发货",
    "未发货",
    "部分发货",
    "已签收",
    "已履约",
    "待履约",
    "已退货",
    "已完成",
    "processing",
    "fulfilled",
    "partially_fulfilled",
    "shipped",
    "partially_shipped",
    "delivered",
    "returned",
    "cancelled",
    "canceled",
    "unknown",
  ],
  refund_status: [
    "已退款",
    "未退款",
    "部分退款",
    "退款中",
    "已撤销",
    "none",
    "pending",
    "refunded",
    "partially_refunded",
    "partial",
    "full",
    "reversed",
    "failed",
    "unknown",
  ],
  cancellation_status: [
    "已取消",
    "未取消",
    "取消中",
    "none",
    "pending",
    "cancelled",
    "canceled",
    "not_cancelled",
    "rejected",
    "unknown",
  ],
};
function status(field: keyof typeof states, value: unknown) {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw Error("Invalid order state");
  const normalized = value.trim().toLowerCase();
  return states[field].includes(normalized) ? normalized : "unrecognized";
}
function instant(value: unknown) {
  if (value === null) return null;
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== value.slice(0, 10)
  )
    return null;
  return new Date(value).toISOString();
}
export function publicOrder(
  row: Record<
    "record_id" | "evidence_source" | "observed_at" | "verified_at" | keyof typeof states,
    unknown
  >,
) {
  const { record_id, evidence_source } = row;
  if (!validRecordId(record_id) || !isEvidenceSource(evidence_source)) throw Error("Invalid order");
  return {
    record_id,
    evidence_source,
    payment_status: status("payment_status", row.payment_status),
    fulfillment_status: status("fulfillment_status", row.fulfillment_status),
    refund_status: status("refund_status", row.refund_status),
    cancellation_status: status("cancellation_status", row.cancellation_status),
    observed_at: instant(row.observed_at),
    verified_at: evidence_source === "external_verified" ? instant(row.verified_at) : null,
  };
}
