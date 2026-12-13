import { bulkCeiling } from "../auth/merchant-scopes.js";
import { BULK_READ, BULK_WRITE, validBulkRequest, bulkReviewId } from "../cloud/store-bulk.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Data = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
const rate = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const amount = (v: unknown) =>
  v === null || (typeof v === "number" && Number.isSafeInteger(v) && v >= 0);
function rule(value: unknown, target: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const {
    sku,
    unit,
    currency,
    bulk_threshold,
    discount_percent,
    regular_percent,
    regular_bound_minor,
    bulk_price_minor,
    qualifying_bound_minor,
  } = value as Data;
  if (
    sku !== target ||
    typeof currency !== "string" ||
    !/^[A-Z]{3}$/.test(currency) ||
    typeof unit !== "string" ||
    !unit ||
    unit.length > 120 ||
    /[\p{Cc}]/u.test(unit) ||
    !rate(regular_percent) ||
    !amount(regular_bound_minor) ||
    !amount(qualifying_bound_minor) ||
    !amount(bulk_price_minor)
  )
    return;
  if (bulk_threshold === null) {
    if (discount_percent !== null || bulk_price_minor !== null || qualifying_bound_minor !== null)
      return;
  } else if (
    typeof bulk_threshold !== "number" ||
    !Number.isSafeInteger(bulk_threshold) ||
    bulk_threshold < 1 ||
    !rate(discount_percent)
  )
    return;
  return {
    sku,
    unit,
    currency,
    bulk_threshold,
    discount_percent,
    regular_percent,
    regular_bound_minor,
    bulk_price_minor,
    qualifying_bound_minor,
  };
}
const reasons = new Set([
  "STORE_MISMATCH",
  "PRODUCT_NOT_FOUND",
  "PRODUCT_NOT_READY",
  "PRODUCT_CHANGED",
  "REVIEW_EXPIRED",
  "BULK_LIMIT_EXCEEDED",
  "POLICY_CHANGED",
  "REVIEW_QUEUE_FULL",
  "POLICY_UNAVAILABLE",
  "INVALID_BULK_REQUEST",
  "INVALID_GRANT",
]);
export async function runBulkCommand(store: Store, input?: Data): Promise<Data> {
  if (!validBulkRequest(input)) return { status: "invalid", code: "INVALID_BULK_REQUEST" };
  const unknown = { status: "unknown", code: "RECHECK_POLICY" };
  let sent = false;
  try {
    const { scope } = await store.ensureToken();
    const ceiling = bulkCeiling(scope);
    const apply = input.action === "apply";
    if (!scope.includes("merchant:read") || (apply && ceiling === undefined))
      return { status: "blocked", code: "BULK_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = new Set((await client.listTools()).map((t) => t.name));
    if (!tools.has(BULK_READ) || (apply && !tools.has(BULK_WRITE)))
      return { status: "blocked", code: "BULK_UNAVAILABLE" };
    sent = apply;
    const result = await client.callTool(
      apply ? BULK_WRITE : BULK_READ,
      apply ? { sku: input.sku, review_id: input.review_id } : input,
    );
    const body = result.structuredContent;
    if (result.isError || !body || body.truncated) return unknown;
    if (body.status === "blocked" && typeof body.code === "string" && reasons.has(body.code))
      return { status: "blocked", code: body.code };
    const version = body.version;
    if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0)
      return unknown;
    if (apply) {
      const expected = rule(body.rule, input.sku);
      if (
        !expected ||
        body.status !== "applied" ||
        typeof body.replay !== "boolean" ||
        body.review_id !== input.review_id
      )
        return unknown;
      const recheck = await client.callTool(BULK_READ, { action: "read", sku: input.sku });
      const actual = recheck.structuredContent;
      if (
        recheck.isError ||
        !actual ||
        actual.truncated ||
        actual.status !== "verified" ||
        actual.version !== version ||
        JSON.stringify(rule(actual.rule, input.sku)) !== JSON.stringify(expected)
      )
        return unknown;
      return {
        status: "applied",
        version,
        rule: expected,
        replay: body.replay,
        readback: "verified",
      };
    }
    if (body.authorized_limit !== (ceiling ?? null)) return unknown;
    const grant = { version, authorized_limit: ceiling ?? null };
    if (input.action === "read") {
      const active = rule(body.rule, input.sku);
      return active && body.status === "verified"
        ? { status: "verified", rule: active, ...grant }
        : unknown;
    }
    const before = rule(body.before, input.sku),
      after = rule(body.after, input.sku);
    if (
      !before ||
      !after ||
      before.regular_percent !== after.regular_percent ||
      before.currency !== after.currency ||
      before.unit !== after.unit ||
      before.regular_bound_minor !== after.regular_bound_minor ||
      after.bulk_threshold !== input.bulk_threshold ||
      after.discount_percent !== input.discount_percent
    )
      return unknown;
    const summary = { before, after, ...grant };
    if (
      body.status === "unchanged" &&
      body.can_apply === false &&
      JSON.stringify(before) === JSON.stringify(after)
    )
      return { status: "unchanged", can_apply: false, ...summary };
    if (body.status !== "preview") return unknown;
    if (body.can_apply === false && body.code === "BULK_LIMIT_EXCEEDED")
      return { status: "preview", can_apply: false, code: body.code, ...summary };
    if (
      body.can_apply !== true ||
      !bulkReviewId(body.review_id) ||
      ceiling === undefined ||
      (input.discount_percent ?? 0) > ceiling ||
      typeof body.expires_at !== "string" ||
      !(Date.parse(body.expires_at) > Date.now())
    )
      return unknown;
    return {
      status: "preview",
      can_apply: true,
      review_id: body.review_id,
      expires_at: body.expires_at,
      ...summary,
    };
  } catch {
    return sent ? unknown : { status: "blocked", code: "CHECK_STORE_ACCESS" };
  }
}
