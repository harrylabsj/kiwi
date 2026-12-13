import { FLOOR_TOOL, isFloorRef, validFloorRequest } from "../mcp/private-floor-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";
type Data = Record<string, unknown>;
type Client = Pick<FixedInstanceMcpClient, "callTool" | "listTools">;
type Store = {
  ensureToken(): Promise<{ scope: string[]; access_token: string }>;
  clientFor(): Promise<Client>;
  verifiedReference(client: Client): string | undefined;
};
export async function runPrivateFloor(
  store: Store,
  input: Data | undefined,
  origin: string,
  current: () => boolean,
): Promise<Data> {
  if (!input || !validFloorRequest(input))
    return { status: "invalid", code: "INVALID_PRIVATE_RULE_REQUEST" };
  const unknown = { status: "unverified", code: "CHECK_PRIVATE_RULE" };
  try {
    const first = await store.ensureToken();
    if (
      !first.access_token ||
      !first.scope.includes("merchant:read") ||
      !current() ||
      !origin.startsWith("https://") ||
      new URL(origin).origin !== origin
    )
      return unknown;
    const client = await store.clientFor(),
      ref = store.verifiedReference(client);
    if (!ref || !/^bound_[a-f0-9]{64}$/.test(ref)) return unknown;
    if (!(await client.listTools()).some((t) => t.name === FLOOR_TOOL))
      return { status: "blocked", code: "PRIVATE_RULE_UNAVAILABLE" };
    const result = await client.callTool(FLOOR_TOOL, input),
      b = result.structuredContent;
    const latest = await store.ensureToken();
    if (
      !current() ||
      latest.access_token !== first.access_token ||
      !latest.scope.includes("merchant:read") ||
      result.isError ||
      !b ||
      b.truncated ||
      b.binding_ref !== ref ||
      !isFloorRef(b.request_id)
    )
      return unknown;
    if (input.action === "manage") {
      if (
        b.status !== "awaiting_owner" ||
        typeof b.expires_at !== "string" ||
        !(Date.parse(b.expires_at) > Date.now()) ||
        new Date(b.expires_at).toISOString() !== b.expires_at
      )
        return unknown;
      return {
        status: "awaiting_owner",
        request_id: b.request_id,
        expires_at: b.expires_at,
        owner_url: origin + "/merchant/trusted/review?floor=" + b.request_id,
      };
    }
    if (
      b.status !== "applied" ||
      b.request_id !== input.request_id ||
      typeof b.changed_since !== "boolean"
    )
      return unknown;
    return { status: "applied", changed_since: b.changed_since };
  } catch {
    return unknown;
  }
}
