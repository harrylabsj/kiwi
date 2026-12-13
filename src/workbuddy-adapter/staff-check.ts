import { STAFF_CHECK, staffChecks, validStaffInput } from "../mcp/staff-check-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};

export async function runStaffRehearsal(store: Store, request?: Record<string, unknown>) {
  if (!validStaffInput(request)) return { status: "invalid", code: "INVALID_STAFF_CHECK" };
  const unavailable = { status: "unverified", code: "RECHECK_STAFF_CHECK" };
  try {
    if (!(await store.ensureToken()).scope.includes("merchant:read"))
      return { status: "blocked", code: "STAFF_CHECK_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    if (!(await client.listTools()).some(t => t.name === STAFF_CHECK))
      return { status: "blocked", code: "STAFF_CHECK_UNAVAILABLE" };
    const reply = await client.callTool(STAFF_CHECK, request);
    const body = reply.structuredContent;
    if (reply.isError || !body || body.truncated || body.simulation !== true ||
        body.sku !== request.sku || body.quantity !== request.quantity ||
        typeof body.checked_at !== "string" || !Number.isFinite(Date.parse(body.checked_at)) ||
        new Date(body.checked_at).toISOString() !== body.checked_at ||
        !Array.isArray(body.checks) || body.checks.length !== staffChecks.length) return unavailable;
    // Treat the eight results as a single snapshot. Never forward remote prose or offer terms.
    const checks = [];
    for (const [index, id] of staffChecks.entries()) {
      const item = body.checks[index];
      if (item?.id !== id || !["pass", "attention", "unknown"].includes(item.status)) return unavailable;
      checks.push({ id, status: item.status as string });
    }
    return {
      status: "verified", simulation: true, inquiry_sent: false, approval_created: false,
      sku: request.sku, quantity: request.quantity, checked_at: body.checked_at, checks,
    };
  } catch {
    return unavailable;
  }
}
