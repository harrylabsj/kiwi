import type { FixedInstanceBinding } from "./binding.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  storeSnapshot(): Promise<{card_verified:boolean; channel_pages?: { alipay: boolean; weixin: boolean } }>;
  ensureToken(): Promise<{ scope: string[]; access_token:string }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};

/** No credentials, recipient data or browser-supplied redirects are accepted. */
export async function runChannels(
  store: Store,
  binding: FixedInstanceBinding,
  input?: Record<string, unknown>,
  current:()=>boolean=()=>true,
): Promise<Record<string, unknown>> {
  const channel = input?.channel,
    action = input?.action;
  if (
    !input ||
    Object.keys(input).length !== 2 ||
    (channel !== "alipay" && channel !== "weixin") ||
    (action !== "status" && action !== "manage")
  )
    return { status: "invalid", code: "INVALID_CHANNEL_REQUEST" };
  const unknown = { status: "unverified", code: "RECHECK_CHANNEL" };
  try {
    const snapshot = await store.storeSnapshot();
    if(snapshot.card_verified!==true || !current())return unknown;
    if (snapshot.channel_pages?.[channel] !== true)
      return { status: "blocked", code: "CHANNEL_UNAVAILABLE" };
    if (action === "manage") {
      const path =
        channel === "alipay" ? "/merchant/trusted/collection" : "/merchant/trusted/weixin";
      return { status: "awaiting_owner", channel, owner_url: binding.instanceOrigin + path };
    }
    const { scope,access_token } = await store.ensureToken();
    if (!scope.includes("merchant:read") || !scope.includes("merchant:channels-read"))
      return { status: "blocked", code: "CHANNEL_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor(),
      name = "kiwi_merchant_channel_status";
    if (!(await client.listTools()).some((t) => t.name === name)) return unknown;
    const result = await client.callTool(name, { channel });
    const data = result.structuredContent;
    const allowed =
      channel === "alipay"
        ? ["enabled", "disabled"]
        : ["connected", "disconnected", "checking", "retrying", "reconnect_required"];
    if (
      result.isError ||
      !data ||
      data.channel !== channel ||
      data.truncated ||
      typeof data.state !== "string" ||
      !allowed.includes(data.state)
    )
      return unknown;
    const latest=await store.ensureToken();
    if (!access_token || latest.access_token!==access_token || !current() ||
      !latest.scope.includes("merchant:read")||!latest.scope.includes("merchant:channels-read"))return unknown;
    return { status: "verified", channel, state: data.state };
  } catch {
    return unknown;
  }
}
