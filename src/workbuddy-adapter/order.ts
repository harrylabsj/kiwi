import { ACTIVITY_TOOL } from "../mcp/store-activity-schema.js";
import {
  isEvidenceSource,
  orderNumberRef,
  orderQueryDigest,
  publicOrder,
  validRecordId,
  type OrderSelector,
} from "../mcp/store-order-query.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Input = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "callTool">>;
};

function parseSelector(input: Input): OrderSelector | undefined {
  const keys = Object.keys(input).sort().join();
  if (keys === "record_id" && validRecordId(input.record_id)) return { record_id: input.record_id };
  const number = input.order_no;
  if (
    typeof number !== "string" ||
    !number ||
    number !== number.trim() ||
    number.length > 256 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(number)
  )
    return;
  const order_ref = orderNumberRef(number);
  if (keys === "order_no") return { order_ref };
  if (keys === "evidence_source,order_no" && isEvidenceSource(input.evidence_source))
    return { order_ref, evidence_source: input.evidence_source };
}

// Exact lookup only. A failed write is never used to test for a prior order.
export async function runOrder(store: Store, input?: Input): Promise<Input> {
  const query = input && parseSelector(input);
  if (!query) return { status: "invalid", code: "INVALID_ORDER_QUERY" };
  const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECORD" };
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || !scope.includes("merchant:activity-read"))
      return { status: "blocked", code: "ACTIVITY_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const response = await client.callTool(ACTIVITY_TOOL, { section: "orders", ...query });
    const body = response.structuredContent;
    if (
      response.isError ||
      !body ||
      body.truncated ||
      body.source !== "store-operations" ||
      body.section !== "orders" ||
      body.order_query !== orderQueryDigest(query) ||
      body.next_cursor !== null ||
      typeof body.total !== "number" ||
      !Number.isSafeInteger(body.total) ||
      body.total < 0 ||
      !Array.isArray(body.items) ||
      !Array.isArray(body.sources) ||
      !body.sources.every(isEvidenceSource) ||
      body.sources.length > body.total ||
      new Set(body.sources).size !== body.sources.length ||
      typeof body.observed_at !== "string" ||
      !Number.isFinite(Date.parse(body.observed_at)) ||
      new Date(body.observed_at).toISOString() !== body.observed_at
    )
      return unknown;
    const checked_at = body.observed_at;
    if (body.total === 0)
      return body.items.length === 0 ? { status: "not_found", checked_at } : unknown;
    if (
      !body.sources.length ||
      ("evidence_source" in query &&
        body.sources.some((source) => source !== query.evidence_source))
    )
      return unknown;
    if (body.total > 1)
      return "order_ref" in query && body.items.length === 0
        ? { status: "ambiguous", matches: body.total, sources: body.sources, checked_at }
        : unknown;
    if (body.items.length !== 1 || body.sources.length !== 1) return unknown;
    const row = body.items[0];
    const item = publicOrder(row);
    if (
      item.evidence_source !== body.sources[0] ||
      ("record_id" in query && query.record_id !== item.record_id)
    )
      return unknown;
    if (row.submission_verified !== undefined && typeof row.submission_verified !== "boolean")
      return unknown;
    return {
      status: "found",
      checked_at,
      item,
      ...(typeof row.submission_verified === "boolean"
        ? { submission_verified: row.submission_verified }
        : {}),
    };
  } catch {
    return unknown;
  }
}
