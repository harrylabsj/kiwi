import { TRIAL_READ, TRIAL_SEND, validTrial, trialId } from "../mcp/buyer-trial-input.js";
import { TRIAL_SCOPE } from "../auth/merchant-scopes.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Data = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
function instant(v: unknown): v is string {
  return typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
}
export async function runBuyerTrial(store: Store, input?: Data): Promise<Data> {
  if (!input || !validTrial(input)) return { status: "invalid", code: "INVALID_BUYER_TRIAL" };
  const send = input.action === "send";
  const unknown = { status: "unknown", code: "CHECK_TRIAL_RECEIPT" };
  const blocked = { status: "blocked", code: "RECHECK_BUYER_TRIAL" };
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || (send && !scope.includes(TRIAL_SCOPE)))
      return { status: "blocked", code: "TRIAL_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = (await client.listTools()).map((t) => t.name);
    const allowed = scope.includes(TRIAL_SCOPE) && tools.includes(TRIAL_SEND);
    if (!tools.includes(TRIAL_READ) || (send && !allowed))
      return { status: "blocked", code: "BUYER_TRIAL_UNAVAILABLE" };
    const reply = await client.callTool(send ? TRIAL_SEND : TRIAL_READ, input);
    const b = reply.structuredContent;
    if (!b || reply.isError || b.truncated) return unknown;
    if (b.status === "blocked" && b.code === "RECHECK_BUYER_TRIAL") return blocked;
    if (
      b.status !== "verified" ||
      b.sku !== input.sku ||
      !instant(b.checked_at) ||
      typeof b.search !== "string" ||
      !["found", "not_found", "unknown"].includes(b.search) ||
      typeof b.inquiry !== "string" ||
      !["received", "waiting", "declined", "failed", "unknown", "not_sent", "unavailable"].includes(
        b.inquiry,
      ) ||
      typeof b.historical !== "boolean" ||
      typeof b.reply_observed !== "boolean" ||
      (b.sent_at !== undefined && !instant(b.sent_at)) ||
      (b.reply_observed && (b.inquiry !== "received" || b.historical)) ||
      (!send &&
        !b.historical &&
        (b.sent_at !== undefined || !["not_sent", "unavailable"].includes(b.inquiry))) ||
      (["received", "waiting", "declined", "failed"].includes(b.inquiry) && !b.sent_at) ||
      (["not_sent", "unavailable"].includes(b.inquiry) && (b.sent_at || b.historical)) ||
      (b.sent_at && !b.historical && b.search !== "found")
    )
      return unknown;
    const result: Data = {
      status: "verified",
      sku: input.sku,
      checked_at: b.checked_at,
      search: b.search,
      inquiry: b.inquiry,
      historical: b.historical,
      reply_observed: b.reply_observed,
      authorized: allowed,
      ...(b.sent_at ? { sent_at: b.sent_at } : {}),
    };
    if (b.review_id !== undefined || b.expires_at !== undefined) {
      if (
        send ||
        !allowed ||
        b.historical ||
        b.search !== "found" ||
        b.inquiry !== "not_sent" ||
        !trialId(b.review_id) ||
        !instant(b.expires_at) ||
        Date.parse(b.expires_at) <= Date.now()
      )
        return unknown;
      result.review_id = b.review_id;
      result.expires_at = b.expires_at;
    }
    return result;
  } catch {
    return unknown;
  }
}
