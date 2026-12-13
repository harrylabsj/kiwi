import { PROMOTION_DRAFT_SCOPE, ACTIVITY_READ_SCOPE } from "../auth/merchant-scopes.js";
import { candidatePattern } from "../mcp/store-activity-schema.js";
import {
  PROMO_DRAFT,
  PROMO_READ,
  promoCursor,
  promoReviewId,
  promotionId,
  promoSku,
  validPromo,
  validOffer,
  type Tier,
} from "../mcp/promotion-input.js";
import { parsePromotionBoundary } from "../merchant/promotion-time.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
type Data = Record<string, unknown>;
const exactInstant = (v: unknown): v is string =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const revision = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
function offer(b: Data) {
  if (
    !Array.isArray(b.skus) ||
    !b.skus.length ||
    b.skus.length > 50 ||
    !b.skus.every(promoSku) ||
    new Set(b.skus).size !== b.skus.length ||
    !exactInstant(b.starts_at) ||
    !exactInstant(b.ends_at) ||
    b.starts_at >= b.ends_at ||
    typeof b.timezone !== "string" ||
    !/^[a-zA-Z_0-9+/-]{1,70}$/.test(b.timezone) ||
    !validOffer(b)
  )
    throw Error();
  new Intl.DateTimeFormat("en-US", { timeZone: b.timezone });
  return {
    skus: b.skus,
    starts_at: b.starts_at,
    ends_at: b.ends_at,
    timezone: b.timezone,
    ...(typeof b.price === "string"
      ? { price: b.price }
      : {
          tiers: (b.tiers as Tier[]).map((t) => ({ min_quantity: t.min_quantity, price: t.price })),
        }),
  };
}
export async function runPromotions(store: Store, input?: Data): Promise<Data> {
  const unknown = { status: "unknown", code: "CHECK_PROMOTION_RECEIPT" };
  if (!input || !validPromo(input)) return { status: "invalid", code: "INVALID_PROMOTION" };
  try {
    const { scope } = await store.ensureToken();
    if (
      !["merchant:read", ACTIVITY_READ_SCOPE, PROMOTION_DRAFT_SCOPE].every((s) => scope.includes(s))
    )
      return { status: "blocked", code: "PROMOTION_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const names = (await client.listTools()).map((t) => t.name);
    const write = input.action === "prepare";
    if (!names.includes(PROMO_READ) || (write && !names.includes(PROMO_DRAFT)))
      return { status: "blocked", code: "PROMOTION_UNAVAILABLE" };
    const response = await client.callTool(write ? PROMO_DRAFT : PROMO_READ, input);
    const b = response.structuredContent;
    if (!b || response.isError || b.truncated) return unknown;
    if (
      b.status === "blocked" &&
      typeof b.code === "string" &&
      [
        "STORE_MISMATCH",
        "PROMOTION_REVIEW_EXPIRED",
        "PROMOTION_PENDING",
        "PROMOTION_REVIEW_LIMIT",
        "PROMOTION_RECEIPT_CONFLICT",
        "PROMOTION_CLOCK_UNVERIFIED",
        "PROMOTION_CHANGED",
        "INVALID_PROMOTION_TERMS",
        "INVALID_PROMOTION_TIME",
        "CHECK_PROMOTION_PRICE",
        "CHECK_PROMOTION_PRODUCTS",
        "PROMOTION_ENDED",
        "PROMOTION_OVERLAP",
        "UNSUPPORTED_PROMOTION",
      ].includes(b.code)
    )
      return { status: "blocked", code: b.code };
    if (input.action === "list") {
      if (
        b.status !== "verified" ||
        !Array.isArray(b.items) ||
        b.items.length > 5 ||
        (b.next_cursor !== null &&
          (!promoCursor(b.next_cursor) ||
            !b.items.length ||
            Number(b.next_cursor) !== Number(input.cursor ?? 0) + b.items.length))
      )
        return unknown;
      const seen = new Set<string>();
      return {
        status: "verified",
        next_cursor: b.next_cursor,
        items: b.items.map((p: Data) => {
          if (
            !promotionId(p.promotion_id) ||
            seen.has(p.promotion_id) ||
            !revision(p.revision) ||
            typeof p.state !== "string" ||
            !["draft", "scheduled", "active", "ended", "withdrawn"].includes(p.state)
          )
            throw Error();
          seen.add(p.promotion_id);
          return {
            promotion_id: p.promotion_id,
            revision: p.revision,
            state: p.state,
            ...offer(p),
          };
        }),
      };
    }
    if (input.action === "prepare") {
      if (
        b.status !== "prepared" ||
        typeof b.candidate_id !== "string" ||
        !new RegExp(candidatePattern).test(b.candidate_id) ||
        !promotionId(b.promotion_id) ||
        typeof b.replay !== "boolean" ||
        (b.intent !== "publish" && b.intent !== "withdraw")
      )
        return unknown;
      return {
        status: "prepared",
        intent: b.intent,
        candidate_id: b.candidate_id,
        promotion_id: b.promotion_id,
        replay: b.replay,
      };
    }
    if (b.status !== "preview" || typeof b.can_prepare !== "boolean") return unknown;
    const view = offer(b);
    if (input.action === "preview") {
      const instant = (value: string) =>
        parsePromotionBoundary({ value, timezone: input.timezone }).instant;
      if (
        b.intent !== "publish" ||
        view.timezone !== input.timezone ||
        view.starts_at !== instant(input.starts) ||
        view.ends_at !== instant(input.ends) ||
        JSON.stringify(view.skus) !== JSON.stringify([...input.skus].sort())
      )
        return unknown;
      if (input.price !== undefined) {
        if (!("price" in view) || Number(view.price) !== Number(input.price)) return unknown;
      } else if (
        !("tiers" in view) ||
        view.tiers.length !== input.tiers!.length ||
        view.tiers.some(
          (v, i) =>
            v.min_quantity !== input.tiers![i]!.min_quantity ||
            Number(v.price) !== Number(input.tiers![i]!.price),
        )
      )
        return unknown;
    } else if (
      b.intent !== "withdraw" ||
      b.promotion_id !== input.promotion_id ||
      b.revision !== input.expected_revision
    )
      return unknown;
    const result = {
      status: "preview",
      intent: b.intent,
      ...view,
      ...(input.action === "preview_withdraw"
        ? { promotion_id: input.promotion_id, revision: input.expected_revision }
        : {}),
    };
    if (!b.can_prepare)
      return b.code === "PROMOTION_CLOCK_UNVERIFIED" && b.intent === "publish"
        ? { ...result, can_prepare: false, code: b.code }
        : unknown;
    if (
      !promoReviewId(b.review_id) ||
      !exactInstant(b.expires_at) ||
      Date.parse(b.expires_at) <= Date.now()
    )
      return unknown;
    return { ...result, can_prepare: true, review_id: b.review_id, expires_at: b.expires_at };
  } catch {
    return unknown;
  }
}
