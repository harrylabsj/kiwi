import { randomBytes } from "node:crypto";
import { ACTIVITY_TOOL } from "../mcp/store-activity-schema.js";
import {
  isEvidenceSource,
  orderNumberRef,
  orderQueryDigest,
  publicOrder,
  validRecordId,
  validCorrectionRef,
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
export async function runOrder(
  store: Store,
  input?: Input,
  owner?: { origin: string; current: () => boolean; verified: () => Promise<boolean> },
): Promise<Input> {
  const keys = input ? Object.keys(input).sort().join() : "";
  const start =
    input?.action === "review_correction" &&
    keys === "action,record_id" &&
    validRecordId(input.record_id);
  const receipt =
    input?.action === "correction_receipt" &&
    keys === "action,correction_ref,record_id" &&
    validRecordId(input.record_id) &&
    validCorrectionRef(input.correction_ref);
  const query: OrderSelector | undefined =
    input &&
    (start
      ? { record_id: String(input.record_id) }
      : receipt
        ? { record_id: String(input.record_id), correction_ref: String(input.correction_ref) }
        : parseSelector(input));
  if (!query) return { status: "invalid", code: "INVALID_ORDER_QUERY" };
  const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECORD" };
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || !scope.includes("merchant:activity-read"))
      return { status: "blocked", code: "ACTIVITY_AUTHORIZATION_REQUIRED" };
    if ((start || receipt) && (!owner || !owner.current() || !(await owner.verified())))
      return unknown;
    const client = await store.clientFor();
    const response = await client.callTool(ACTIVITY_TOOL, { section: "orders", ...query });
    const body = response.structuredContent;
    if (owner && !owner.current()) return unknown;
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
    const meta = row.correction;
    let correction: Input | undefined;
    if (meta !== undefined) {
      if (
        item.evidence_source !== "manual_report" ||
        !meta ||
        !["available", "protected", "unverified"].includes(meta.status)
      )
        return unknown;
      correction = { status: meta.status };
      if (meta.revision !== undefined) {
        if (
          !Number.isSafeInteger(meta.revision) ||
          meta.revision < 0 ||
          meta.status === "unverified"
        )
          return unknown;
        correction.revision = meta.revision;
        if (meta.revision > 0) {
          if (
            typeof meta.corrected_at !== "string" ||
            new Date(meta.corrected_at).toISOString() !== meta.corrected_at
          )
            return unknown;
          correction.corrected_at = meta.corrected_at;
        }
      }
    }
    if (start) {
      if (
        !owner ||
        correction?.status !== "available" ||
        correction.revision === undefined ||
        row.submission_verified === false ||
        !owner.origin.startsWith("https://") ||
        new URL(owner.origin).origin !== owner.origin
      )
        return { status: "blocked", code: "ORDER_CORRECTION_UNAVAILABLE" };
      const correction_ref = "oc_" + randomBytes(24).toString("hex");
      return {
        status: "awaiting_owner",
        record_id: item.record_id,
        correction_ref,
        revision: correction.revision,
        owner_url:
          owner.origin +
          "/merchant/trusted/review?order=" +
          item.record_id +
          "&request=" +
          correction_ref,
      };
    }
    if (receipt) {
      if (
        !correction ||
        correction.revision === undefined ||
        !Number.isSafeInteger(meta.requested_revision) ||
        meta.requested_revision < 1 ||
        meta.requested_revision > meta.revision
      )
        return unknown;
      return {
        status: "corrected",
        record_id: item.record_id,
        evidence_source: item.evidence_source,
        revision: meta.requested_revision,
        current_revision: meta.revision,
        changed_since: meta.requested_revision !== meta.revision,
        checked_at,
      };
    }
    return {
      ...(correction ? { correction } : {}),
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
