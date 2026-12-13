import { AUTO_READ, AUTO_SET } from "../cloud/store-auto-quote.js";
import { AUTO_QUOTE_SCOPE } from "../auth/merchant-scopes.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Input = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "callTool" | "listTools">>;
};
export async function runAutoQuote(store: Store, args?: Input): Promise<Input> {
  const action = args?.action;
  const read = action === "read";
  const review = (v: unknown): v is string => typeof v === "string" && /^aq_[a-f0-9]{48}$/.test(v);
  if (
    !args ||
    (read
      ? Object.keys(args).length !== 1
      : (action !== "enable" && action !== "disable") ||
        Object.keys(args).sort().join() !== "action,review_id" ||
        !review(args.review_id))
  )
    return { status: "invalid", code: "INVALID_AUTO_QUOTE_CHANGE" };
  const unknown = { status: "unknown", code: "RECHECK_AUTO_QUOTE" };
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || (!read && !scope.includes(AUTO_QUOTE_SCOPE)))
      return { status: "blocked", code: "AUTO_QUOTE_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = (await client.listTools()).map((t) => t.name);
    if (!tools.includes(AUTO_READ) || (!read && !tools.includes(AUTO_SET)))
      return { status: "blocked", code: "AUTO_QUOTE_UNAVAILABLE" };
    const canReadCases =
      scope.includes("merchant:questions-read") && tools.includes("kiwi_merchant_buyer_questions");
    const response = await client.callTool(read ? AUTO_READ : AUTO_SET, args);
    const body = response.structuredContent;
    if (response.isError || !body || body.truncated) return unknown;
    if (
      body.status === "blocked" &&
      typeof body.code === "string" &&
      [
        "STORE_MISMATCH",
        "POLICY_CHANGED",
        "REVIEW_EXPIRED",
        "REVIEW_ACTION_MISMATCH",
        "AUTO_QUOTE_AUTHORIZATION_REQUIRED",
        "INVALID_AUTO_QUOTE_CHANGE",
      ].includes(body.code)
    )
      return { status: "blocked", code: body.code };
    const { version, enabled, followups, review_id, expires_at } = body;
    if (
      typeof enabled !== "boolean" ||
      typeof version !== "number" ||
      !Number.isSafeInteger(version) ||
      version < 0
    )
      return unknown;
    if (read) {
      if (
        body.status !== "verified" ||
        typeof followups !== "boolean" ||
        typeof body.authorized !== "boolean"
      )
        return unknown;
      const authorized =
        scope.includes(AUTO_QUOTE_SCOPE) && tools.includes(AUTO_SET) && body.authorized;
      if (!authorized)
        return {
          status: "verified",
          enabled,
          version,
          authorized: false,
          followups,
          can_read_cases: followups && canReadCases,
        };
      if (
        !review(review_id) ||
        typeof expires_at !== "string" ||
        !(Date.parse(expires_at) > Date.now()) ||
        new Date(expires_at).toISOString() !== expires_at
      )
        return unknown;
      return {
        status: "verified",
        enabled,
        version,
        authorized,
        followups,
        can_read_cases: followups && canReadCases,
        review_id,
        expires_at,
      };
    }
    if (
      body.status !== "applied" ||
      review_id !== args.review_id ||
      typeof body.replay !== "boolean" ||
      enabled !== (action === "enable")
    )
      return unknown;
    const check = await client.callTool(AUTO_READ, { action: "read" });
    const state = check.structuredContent;
    if (
      check.isError ||
      !state ||
      state.truncated ||
      state.status !== "verified" ||
      state.version !== version ||
      state.enabled !== enabled ||
      typeof state.followups !== "boolean"
    )
      return unknown;
    return {
      status: "applied",
      enabled,
      version,
      review_id,
      replay: body.replay,
      followups: state.followups,
      can_read_cases: state.followups && canReadCases,
    };
  } catch {
    return unknown;
  }
}
