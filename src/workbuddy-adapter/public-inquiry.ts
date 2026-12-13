import {
  INQUIRY_READ,
  INQUIRY_WRITE,
  validInquiry,
  isReview,
  inquiryCondition,
  TERMS,
} from "../mcp/public-inquiry-input.js";
import { INQUIRY_SCOPE } from "../auth/merchant-scopes.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Input = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
export async function runPublicInquiry(store: Store, input?: Input): Promise<Input> {
  const write = input?.action !== "status";
  const unknown = { status: "unknown", code: "RECHECK_INQUIRY" };
  if (!input || !validInquiry(input, write))
    return { status: "invalid", code: "INVALID_INQUIRY_REQUEST" };
  try {
    const { scope } = await store.ensureToken();
    const manage = scope.includes(INQUIRY_SCOPE);
    if (!scope.includes("merchant:read") || (write && !manage))
      return { status: "blocked", code: "INQUIRY_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor(),
      name = write ? INQUIRY_WRITE : INQUIRY_READ;
    if (!(await client.listTools()).some((t) => t.name === name))
      return { status: "blocked", code: "INQUIRY_UNAVAILABLE" };
    const result = await client.callTool(name, input),
      b = result.structuredContent;
    if (!b || result.isError) return unknown;
    if (
      b.status === "blocked" &&
      typeof b.code === "string" &&
      ["WRONG_STORE", "RECHECK_INQUIRY", "INQUIRY_AUTHORIZATION_REQUIRED"].includes(b.code)
    )
      return { status: "blocked", code: b.code };
    const flags = [
      "gateway_granted",
      "gateway_active",
      "local_enabled",
      "sync_pending",
      "runtime_ready",
      "admission_open",
    ];
    if (
      b.status !== (write ? "applied" : "verified") ||
      b.terms_version !== TERMS ||
      b.can_manage !== manage ||
      typeof b.service_state !== "string" ||
      !["PAUSED", "OPERATING", "WITHDRAWN", "DEGRADED"].includes(b.service_state) ||
      flags.some((k) => typeof b[k] !== "boolean") ||
      (b.gateway_active && !b.gateway_granted) ||
      (b.local_enabled !== b.gateway_granted && !b.sync_pending) ||
      inquiryCondition(b) !== b.channel_state
    )
      return unknown;
    const safe: Input = {
      status: b.status,
      terms_version: TERMS,
      service_state: b.service_state,
      channel_state: b.channel_state,
      can_manage: manage,
    };
    for (const k of flags) safe[k] = b[k];
    if (write) {
      if (
        b.action !== input.action ||
        b.review_id !== input.review_id ||
        typeof b.replayed !== "boolean" ||
        b.sync_pending ||
        b.local_enabled !== b.gateway_granted ||
        b.local_enabled !== b.gateway_active ||
        (input.action !== "recheck" && b.gateway_granted !== (input.action === "enable"))
      )
        return unknown;
      return { ...safe, action: b.action, review_id: b.review_id, replayed: b.replayed };
    }
    if (!manage) return safe;
    if (isReview(b.recheck_id) && b.sync_pending) safe.recheck_id = b.recheck_id;
    if (b.next_action !== undefined) {
      if (
        !isReview(b.review_id) ||
        typeof b.expires_at !== "string" ||
        !(Date.parse(b.expires_at) > Date.now()) ||
        new Date(b.expires_at).toISOString() !== b.expires_at ||
        (b.next_action !== "pause" && b.next_action !== "enable") ||
        (b.next_action === "enable" &&
          (b.gateway_granted ||
            b.local_enabled ||
            b.service_state !== "OPERATING" ||
            !b.runtime_ready ||
            !b.admission_open))
      )
        return unknown;
      return {
        ...safe,
        next_action: b.next_action,
        review_id: b.review_id,
        expires_at: b.expires_at,
      };
    }
    return safe;
  } catch {
    return unknown;
  }
}
