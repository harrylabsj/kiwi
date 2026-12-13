import { pricingCeiling } from "../auth/merchant-scopes.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Data = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
const reviewId = (value: unknown) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
export async function runPricingCommand(store: Store, input?: Data): Promise<Data> {
  const bad = { status: "invalid", code: "INVALID_PRICING_REQUEST" };
  const unknown = { status: "unknown", code: "RECHECK_POLICY" };
  if (!input) return bad;
  const { action, sku, discount_percent: pct, review_id: id } = input;
  if (action === "apply") {
    if (!reviewId(id) || Object.keys(input).length !== 2) return bad;
  } else {
    if (action !== "read" && action !== "preview") return bad;
    if (
      Object.keys(input).some(
        (k) => k !== "action" && k !== "sku" && !(action === "preview" && k === "discount_percent"),
      )
    )
      return bad;
    if (sku !== undefined && (typeof sku !== "string" || !sku.trim() || sku.length > 120))
      return bad;
    if (
      action === "preview" &&
      !(pct === null && sku) &&
      (typeof pct !== "number" || !Number.isInteger(pct) || pct < 0 || pct > 100)
    )
      return bad;
  }
  let dispatched = false;
  try {
    const { scope } = await store.ensureToken();
    if (
      !scope.includes("merchant:read") ||
      (action === "apply" && pricingCeiling(scope) === undefined)
    ) {
      return { status: "blocked", code: "PRICING_AUTHORIZATION_REQUIRED" };
    }
    const client = await store.clientFor();
    const name =
      action === "apply" ? "kiwi_merchant_apply_discount" : "kiwi_merchant_discount_rule";
    if (!(await client.listTools()).some((tool) => tool.name === name))
      return { status: "blocked", code: "PRICING_UNAVAILABLE" };
    dispatched = action === "apply";
    const result = await client.callTool(name, dispatched ? { review_id: id } : input);
    const body = result.structuredContent;
    if (result.isError || !body) return unknown;
    if (body.status === "blocked") return { status: "blocked", code: body.code };
    if (!Number.isSafeInteger(body.version)) return unknown;
    if (action === "apply") {
      if (body.status !== "applied" || body.review_id !== id || typeof body.replay !== "boolean")
        return unknown;
      const live = await client.callTool("kiwi_merchant_discount_rule", { action: "read" });
      if (
        live.isError ||
        live.structuredContent?.status !== "verified" ||
        live.structuredContent.version !== body.version
      )
        return unknown;
      return { status: "applied", version: body.version, replay: body.replay };
    }
    if (action === "read" && body.status === "verified" && body.rule) return body;
    if (
      action === "preview" &&
      (body.status === "preview" || body.status === "unchanged") &&
      body.before &&
      body.after &&
      (body.can_apply === false || (body.can_apply === true && reviewId(body.review_id)))
    )
      return body;
    return unknown;
  } catch {
    return dispatched ? unknown : { status: "blocked", code: "CHECK_STORE_ACCESS" };
  }
}
