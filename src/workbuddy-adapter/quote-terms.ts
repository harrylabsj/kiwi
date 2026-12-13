import {
  TERMS_READ,
  TERMS_WRITE,
  validTermChange,
  quoteTimeSummary,
} from "../cloud/store-quote-terms.js";
import { QUOTE_TERMS_SCOPE } from "../auth/merchant-scopes.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";
type Data = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
const id = (v: unknown) =>
  typeof v === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
function projected(raw: unknown, at: unknown) {
  if (!raw || typeof raw !== "object" || typeof at !== "string" || !Number.isFinite(Date.parse(at)))
    throw Error("Invalid time");
  const { lead_days, ttl_seconds } = raw as Data;
  for (const v of [lead_days, ttl_seconds]) {
    if (v !== null && (typeof v !== "number" || !Number.isFinite(v) || v <= 0))
      throw Error("Invalid terms");
  }
  const summary = quoteTimeSummary(
    {
      ...(typeof lead_days === "number" ? { delivery_lead_days: lead_days } : {}),
      ...(typeof ttl_seconds === "number" ? { quote_ttl_seconds: ttl_seconds } : {}),
    },
    at,
  );
  if (!Object.entries(summary).every(([key, value]) => (raw as Data)[key] === value))
    throw Error("Inconsistent quote timing");
  return summary;
}
export async function runQuoteTerms(store: Store, input?: Data): Promise<Data> {
  const invalid = { status: "invalid", code: "INVALID_QUOTE_TERMS" };
  const unknown = { status: "unknown", code: "RECHECK_QUOTE_TERMS" };
  if (!input) return invalid;
  const { action, review_id } = input;
  if (
    action === "read"
      ? Object.keys(input).length !== 1
      : action === "preview"
        ? !validTermChange(input)
        : action !== "apply" || !id(review_id) || Object.keys(input).length !== 2
  )
    return invalid;
  let dispatched = false;
  try {
    const { scope } = await store.ensureToken();
    const canWrite = scope.includes(QUOTE_TERMS_SCOPE);
    if (!scope.includes("merchant:read") || (!canWrite && action === "apply"))
      return { status: "blocked", code: "TERMS_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = new Set((await client.listTools()).map((t) => t.name));
    if (!tools.has(TERMS_READ) || (action === "apply" && !tools.has(TERMS_WRITE)))
      return { status: "blocked", code: "TERMS_UNAVAILABLE" };
    dispatched = action === "apply";
    const reply = await client.callTool(
      dispatched ? TERMS_WRITE : TERMS_READ,
      dispatched ? { review_id } : input,
    );
    const b = reply.structuredContent;
    if (reply.isError || !b || b.truncated) return unknown;
    if (b.status === "blocked" && typeof b.code === "string" && /^[A-Z_]{1,64}$/.test(b.code))
      return { status: "blocked", code: b.code };
    if (!Number.isSafeInteger(b.version) || Number(b.version) < 0) return unknown;
    const base = { version: b.version, observed_at: b.observed_at };
    if (action === "read" && b.status === "verified")
      return {
        ...base,
        status: "verified",
        authorized: canWrite && b.authorized === true && tools.has(TERMS_WRITE),
        rule: projected(b.rule, b.observed_at),
      };
    if (action === "preview" && (b.status === "preview" || b.status === "unchanged")) {
      const before = projected(b.before, b.observed_at);
      const after = projected(b.after, b.observed_at);
      for (const key of ["lead_days", "ttl_seconds"] as const) {
        if (after[key] !== (Object.hasOwn(input, key) ? input[key] : before[key])) return unknown;
      }
      if (b.can_apply === false)
        return {
          ...base,
          status: b.status,
          before,
          after,
          can_apply: false,
          ...(b.code === "TERMS_AUTHORIZATION_REQUIRED" ? { code: b.code } : {}),
        };
      if (
        b.can_apply !== true ||
        !canWrite ||
        b.status !== "preview" ||
        !tools.has(TERMS_WRITE) ||
        !id(b.review_id) ||
        typeof b.expires_at !== "string" ||
        !(Date.parse(b.expires_at) > Date.now())
      )
        return unknown;
      return {
        ...base,
        status: "preview",
        before,
        after,
        can_apply: true,
        review_id: b.review_id,
        expires_at: b.expires_at,
      };
    }
    if (
      action === "apply" &&
      b.status === "applied" &&
      b.review_id === review_id &&
      typeof b.replay === "boolean"
    ) {
      const expected = projected(b.rule, b.observed_at);
      const check = await client.callTool(TERMS_READ, { action: "read" });
      const live = check.structuredContent;
      if (
        check.isError ||
        !live ||
        live.truncated ||
        live.status !== "verified" ||
        live.version !== b.version
      )
        return unknown;
      const rule = projected(live.rule, live.observed_at);
      if (rule.lead_days !== expected.lead_days || rule.ttl_seconds !== expected.ttl_seconds)
        return unknown;
      return {
        status: "applied",
        version: b.version,
        rule,
        observed_at: live.observed_at,
        review_id,
        replay: b.replay,
      };
    }
    return unknown;
  } catch {
    return dispatched ? unknown : { status: "blocked", code: "RECHECK_STORE_AND_TERMS" };
  }
}
