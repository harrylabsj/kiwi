import { deviceConfirmation, type FixedInstanceBinding } from "./binding.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
type Input = Record<string, unknown>;
const fields = [
  "approval_id",
  "negotiation_id",
  "sku",
  "quantity",
  "unit",
  "currency",
  "buyer_offer_minor",
];
function projection(value: unknown, pendingOnly = false, legacy = false) {
  if (!value || typeof value !== "object") throw Error("Invalid counter");
  const item = value as Input;
  if (
    typeof item.approval_id !== "string" ||
    !/^nap_[a-f0-9-]{36}$/.test(item.approval_id) ||
    typeof item.negotiation_id !== "string" ||
    !item.negotiation_id ||
    typeof item.sku !== "string" ||
    !item.sku ||
    item.currency !== "CNY" ||
    (item.unit !== null && typeof item.unit !== "string") ||
    !Number.isSafeInteger(item.quantity) ||
    Number(item.quantity) < 1 ||
    !Number.isSafeInteger(item.buyer_offer_minor) ||
    Number(item.buyer_offer_minor) < 0 ||
    typeof item.status !== "string" ||
    !["pending", "approved", "rejected", "expired", "consumed"].includes(item.status) ||
    (legacy && (item.unverified_buyer !== true || item.approved_minor !== undefined)) ||
    (!legacy && item.unverified_buyer !== undefined) ||
    (!(legacy && item.expires_at === null) &&
      (typeof item.expires_at !== "string" || !Number.isFinite(Date.parse(item.expires_at)))) ||
    (pendingOnly && item.status !== "pending") ||
    (item.operation_id !== undefined &&
      (typeof item.operation_id !== "string" || !/^wop_[a-f0-9]{32}$/.test(item.operation_id))) ||
    (item.approved_minor !== undefined &&
      (!Number.isSafeInteger(item.approved_minor) || Number(item.approved_minor) < 0))
  )
    throw Error("Invalid counter");
  return Object.fromEntries(
    [
      ...fields,
      ...(legacy ? ["unverified_buyer"] : []),
      "status",
      "approved_minor",
      "expires_at",
      "operation_id",
    ]
      .filter((key) => Object.hasOwn(item, key))
      .map((key) => [key, item[key]]),
  );
}

export async function runQuoteReview(
  store: Store,
  binding: FixedInstanceBinding,
  input?: Input,
  legacy = false,
): Promise<Input> {
  const invalid = { status: "invalid", code: "INVALID_QUOTE_REQUEST" };
  const unavailable = { status: "unknown", code: "CHECK_QUOTE_STATUS" };
  if (!input) return invalid;
  const { action } = input;
  const prepare = legacy
    ? action === "reject_legacy"
    : action === "approve_counter" || action === "reject_counter";
  const allowed =
    action === "list"
      ? ["cursor"]
      : action === "status"
        ? ["approval_id"]
        : prepare
          ? [...fields, ...(action === "approve_counter" ? ["price"] : [])]
          : [];
  if (
    !allowed.length ||
    Object.keys(input).some((k) => k !== "action" && !allowed.includes(k)) ||
    (action !== "list" &&
      (typeof input.approval_id !== "string" || !/^nap_[a-f0-9-]{36}$/.test(input.approval_id))) ||
    (action === "list" &&
      input.cursor !== undefined &&
      (typeof input.cursor !== "string" || !/^(0|[1-9]\d{0,7})$/.test(input.cursor))) ||
    (prepare &&
      (!fields.every((key) => Object.hasOwn(input, key)) ||
        input.currency !== "CNY" ||
        typeof input.negotiation_id !== "string" ||
        typeof input.sku !== "string" ||
        (input.unit !== null && typeof input.unit !== "string") ||
        !Number.isSafeInteger(input.quantity) ||
        !Number.isSafeInteger(input.buyer_offer_minor))) ||
    (action === "approve_counter" &&
      (typeof input.price !== "string" || !/^\d{1,14}(?:\.\d{1,2})?$/.test(input.price)))
  )
    return invalid;
  try {
    const token = await store.ensureToken();
    if (
      !token.scope.includes(
        legacy ? "merchant:legacy-counter-review" : "merchant:counter-review",
      ) ||
      !token.scope.includes("merchant:read")
    )
      return { status: "blocked", code: "QUOTE_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const name = legacy ? "kiwi_merchant_legacy_quote_review" : "kiwi_merchant_quote_review";
    if (!(await client.listTools()).some((t) => t.name === name))
      return { status: "blocked", code: "QUOTE_REVIEW_UNAVAILABLE" };
    const result = await client.callTool(name, input);
    const body = result.structuredContent;
    if (result.isError || !body) return unavailable;
    if (
      body.status === "blocked" &&
      typeof body.code === "string" &&
      /^[A-Z_]{1,64}$/.test(body.code)
    )
      return { status: "blocked", code: body.code };
    if (
      body.status === "verified" &&
      action === "list" &&
      Array.isArray(body.items) &&
      body.items.length <= 10 &&
      (body.next_cursor === null ||
        (typeof body.next_cursor === "string" && /^[1-9]\d{0,7}$/.test(body.next_cursor))) &&
      Number.isSafeInteger(body.total) &&
      Number(body.total) >= body.items.length
    ) {
      return {
        status: "verified",
        items: body.items.map((item) => projection(item, true, legacy)),
        total: body.total,
        next_cursor: body.next_cursor,
      };
    }
    if (
      body.status === "verified" &&
      action === "status" &&
      body.item &&
      (body.item as Input).approval_id === input.approval_id
    ) {
      return { status: "verified", item: projection(body.item as Input, false, legacy) };
    }
    if (
      prepare &&
      body.status === "awaiting_device" &&
      body.action === action &&
      body.approval_id === input.approval_id
    ) {
      return { ...deviceConfirmation(binding, body), action, approval_id: input.approval_id };
    }
    return unavailable;
  } catch {
    return unavailable;
  }
}
