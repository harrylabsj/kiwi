import { createHmac } from "node:crypto";
import { parseActivity } from "../../mcp/store-record-input.js";
import { validRecordId, validCorrectionRef } from "../../mcp/store-order-query.js";
import {
  CorrectionError,
  type createManualCorrections,
} from "../../merchant-core/orders/manual-corrections.js";
import { ManagementError } from "../../merchant/application/service.js";

type Store = ReturnType<typeof createManualCorrections>;
type Snapshot = ReturnType<Store["inspect"]>["current"];
export type OrderCorrectionAccess = {
  owner: string;
  origin: string;
  binding: () => Promise<string | undefined>;
  store: Store;
};
const yuan = (minor: number) =>
  String(BigInt(minor) / 100n) + "." + String(BigInt(minor) % 100n).padStart(2, "0");
const visible = (s: Snapshot) => ({
  observed_at: s.order.observed_at,
  total: yuan(s.order.total_minor!),
  lines: s.lines.map((l) => ({
    sku: l.sku,
    quantity: l.quantity,
    line_total: yuan(l.amount_minor),
  })),
});
function stop(): never {
  throw new ManagementError("conflict", "原店、订单或核对内容已变化，请回会话复查本次更正。");
}
export function reviewOrder(input: {
  body: Record<string, unknown>;
  store: Store;
  binding: string;
  login: string;
  current: () => boolean;
  now: number;
}) {
  const { body, store, binding, login, current, now } = input;
  const { action, record_id, request_id, expires_at } = body;
  const inspect = action === "inspect";
  if (
    !validRecordId(record_id) ||
    !validCorrectionRef(request_id) ||
    (!inspect && action !== "preview" && action !== "confirm") ||
    Object.keys(body).sort().join() !==
      (inspect
        ? "action,record_id,request_id"
        : "action,expires_at,lines,observed_at,record_id,request_id,snapshot")
  )
    throw new ManagementError("invalid_input", "请使用原店的人工订单更正页。");
  if (!/^bound_[0-9a-f]{64}$/.test(binding) || !current() || !login) return stop();
  try {
    const s = store.inspect(record_id);
    if (s.history.some((r) => r.request_id === request_id)) return stop();
    const expiry = inspect ? now + 300000 : expires_at;
    if (
      typeof expiry !== "number" ||
      !Number.isSafeInteger(expiry) ||
      expiry <= now ||
      expiry > now + 300000
    )
      return stop();
    const tag = (after?: ReturnType<typeof visible>) =>
      createHmac("sha256", login)
        .update(
          JSON.stringify([
            "manual-review-v1",
            binding,
            record_id,
            request_id,
            s.stamp,
            expiry,
            after ?? null,
          ]),
        )
        .digest("base64url");
    if (inspect)
      return {
        status: "review",
        order_no: s.current.order.external_order_id,
        revision: s.revision,
        original: visible(s.original),
        current: visible(s.current),
        snapshot: tag(),
        expires_at: expiry,
      };
    let parsed;
    try {
      parsed = parseActivity({
        action: "manual_order",
        order_no: s.current.order.external_order_id,
        currency: "CNY",
        observed_at: body.observed_at,
        lines: body.lines,
      });
      if (parsed.action !== "manual_order" || Date.parse(parsed.observed_at) > now) throw Error();
    } catch {
      throw new ManagementError(
        "invalid_input",
        "请核对商品编号、正整数数量、人民币行合计及实际发生时间。",
      );
    }
    const proposed = store.propose(s.current, parsed.lines, parsed.total_minor, parsed.observed_at);
    const next = visible(proposed);
    if (action === "preview") {
      if (body.snapshot !== tag()) return stop();
      return {
        status: "preview",
        current: visible(s.current),
        proposed: next,
        snapshot: tag(next),
        expires_at: expiry,
      };
    }
    if (body.snapshot !== tag(next)) return stop();
    return store.save(record_id, request_id, s.stamp, proposed, current);
  } catch (error) {
    if (error instanceof ManagementError) throw error;
    if (error instanceof CorrectionError && error.message === "NO_CHANGE")
      throw new ManagementError("invalid_input", "本次内容与当前申报一致，未保存。");
    return stop();
  }
}
