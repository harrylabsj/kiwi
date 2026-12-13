import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { WriteApprovalCandidateStore, contentHash } from "../agent/merchant/action-candidate.js";
import { APPROVAL_TTL_MS } from "../agent/write-gate.js";
import { merchantFloorMinor } from "../a2a/server/merchant-handler.js";
import type { MerchantPolicy } from "../config/profile.js";
import { productRevision } from "../cloud/product-edit.js";
import type { CloudProductRecord } from "../cloud/product-source.js";
import { FollowUpRepository } from "../merchant-core/followup/repository.js";
import type { GovernanceRuntime } from "../merchant-core/ownership/runtime.js";
import { contentDigest } from "../negotiation/jcs.js";
import { validPromo, type PromoInput } from "../mcp/promotion-input.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import { decimalMajorToMinor } from "./application/money.js";
import type { ClockSafetyStore } from "./clock-safety.js";
import { PROMOTION_TOOLS, promotionSnapshot } from "./promotion-executors.js";
import type {
  MerchantPromotionStore,
  PromotionProjection,
  PromotionRule,
} from "./promotion-store.js";
import { parsePromotionBoundary } from "./promotion-time.js";

type Data = Record<string, unknown>;
type Source = {
  db: DatabaseSync;
  merchant: string;
  actor: string;
  promotions: MerchantPromotionStore;
  clock: Pick<ClockSafetyStore, "assertTimeSensitiveWritesAllowed">;
  governance: Pick<GovernanceRuntime, "featureEnabled" | "writeUnderOwnership">;
  products: () => { rows: readonly CloudProductRecord[]; binding: string } | undefined;
  policy: () => MerchantPolicy | undefined;
  now?: () => number;
};
type Publish = Extract<PromoInput, { action: "preview" }>;
type Terms = Pick<PromotionProjection, "sku_refs" | "rule" | "starts_at" | "ends_at" | "timezone">;
type Proposal = {
  local?: { starts: string; ends: string };
  grant: string;
  until: number;
  stamp: string;
  terms: Terms;
  withdraw?: { id: string; revision: number };
};
class Hold extends Error {}
function stop(code: string): never {
  throw new Hold(code);
}
function terms(input: Publish): Terms {
  const money = (value: string) => decimalMajorToMinor("CNY", value);
  try {
    const rule: PromotionRule =
      input.price !== undefined
        ? { kind: "limited_price", unit_price: money(input.price) }
        : {
            kind: "quantity_tiers",
            tiers: input.tiers!.map((row) => ({
              min_quantity: row.min_quantity,
              unit_price: money(row.price),
            })),
          };
    const boundary = (value: string) =>
      parsePromotionBoundary({ value, timezone: input.timezone }).instant;
    const starts_at = boundary(input.starts),
      ends_at = boundary(input.ends);
    if (Date.parse(starts_at) >= Date.parse(ends_at)) return stop("INVALID_PROMOTION_TIME");
    return { sku_refs: [...input.skus].sort(), rule, starts_at, ends_at, timezone: input.timezone };
  } catch {
    return stop("INVALID_PROMOTION_TERMS");
  }
}
function publicTerms(t: Terms) {
  const yuan = (s: string) =>
    (BigInt(s) / 100n).toString() + "." + (BigInt(s) % 100n).toString().padStart(2, "0");
  const price = (v: { currency: string; amount_minor: string }) => {
    if (v.currency !== "CNY") return stop("UNSUPPORTED_PROMOTION");
    return yuan(v.amount_minor);
  };
  return {
    skus: t.sku_refs,
    starts_at: t.starts_at,
    ends_at: t.ends_at,
    timezone: t.timezone,
    ...(t.rule.kind === "limited_price"
      ? { price: price(t.rule.unit_price) }
      : {
          tiers: t.rule.tiers.map((r) => ({
            min_quantity: r.min_quantity,
            price: price(r.unit_price),
          })),
        }),
  };
}

export function createChatPromotions(ctx: Source) {
  const { merchant, actor, promotions, db, governance } = ctx;
  const time = ctx.now ?? Date.now;
  const now = () => new Date(time()).toISOString();
  const approvals = new WriteApprovalCandidateStore({ db, principalId: actor, now });
  const journal = new FollowUpRepository({ db, now });
  const queue = new Map<string, Proposal>();
  const operation = "workbuddy.promotion.prepare";
  function priceContext(t: Terms) {
    if (Date.parse(t.ends_at) <= time()) return stop("PROMOTION_ENDED");
    const source = ctx.products();
    if (!source?.binding) return stop("STORE_MISMATCH");
    const { binding, rows: products } = source,
      policy = ctx.policy();
    const amounts = (
      t.rule.kind === "limited_price" ? [t.rule.unit_price] : t.rule.tiers.map((r) => r.unit_price)
    ).map((v) => Number(v.amount_minor));
    const stamps = t.sku_refs.map((sku) => {
      const rows = products.filter((p) => p.sku === sku),
        row = rows[0];
      if (
        rows.length !== 1 ||
        !row ||
        row.test ||
        row.status !== "active" ||
        row.currency !== "CNY" ||
        !(Date.parse(row.valid_until) >= Date.parse(t.ends_at))
      )
        return stop("CHECK_PROMOTION_PRODUCTS");
      const floor = merchantFloorMinor(policy, sku);
      const list = toMinorUnits(row.price, 2);
      if (
        !list.lossless ||
        !Number.isSafeInteger(list.amount_minor) ||
        floor === null ||
        !Number.isSafeInteger(floor) ||
        amounts.some((n) => !Number.isSafeInteger(n) || n < 1 || n > list.amount_minor || n < floor)
      )
        return stop("CHECK_PROMOTION_PRICE");
      return productRevision(merchant, row);
    });
    const conflicts = db
      .prepare(
        "SELECT sku_refs_json FROM merchant_promotions WHERE merchant_id=? AND status='published' AND starts_at<? AND ends_at>?",
      )
      .iterate(merchant, t.ends_at, t.starts_at);
    for (const item of conflicts) {
      const skus = JSON.parse(String(item.sku_refs_json)) as string[];
      if (t.sku_refs.some((sku) => skus.includes(sku))) return stop("PROMOTION_OVERLAP");
    }
    return contentHash([merchant, actor, binding, stamps]);
  }
  function current(terms: Terms): string | undefined {
    try {
      return priceContext(terms);
    } catch {
      return undefined;
    }
  }
  function canPublish() {
    try {
      ctx.clock.assertTimeSensitiveWritesAllowed(merchant);
      return true;
    } catch {
      return false;
    }
  }
  function assertProposal(input: Proposal) {
    const w = input.withdraw;
    if (w) {
      const row = promotions.getPromotion(merchant, w.id);
      if (
        !row ||
        row.status !== "published" ||
        row.revision !== w.revision ||
        contentHash(promotionSnapshot(row)) !== input.stamp
      )
        return stop("PROMOTION_CHANGED");
    } else {
      if (!canPublish()) return stop("PROMOTION_CLOCK_UNVERIFIED");
      if (priceContext(input.terms) !== input.stamp) return stop("PROMOTION_CHANGED");
    }
  }
  function prepare(review_id: string, grant: string): Data {
    const request = { merchant, actor, review_id };
    const digest = contentDigest({ operation, request });
    const key = "promotion-v1:" + digest;
    const write = () => {
      const old = journal.readIdempotent(merchant, key);
      if (old) {
        // The current owner may recover a committed receipt after reauthorization.
        // An uncommitted preview remains bound to its original live grant.
        if (old.operation !== operation || old.requestDigest !== digest)
          return stop("PROMOTION_RECEIPT_CONFLICT");
        const saved = JSON.parse(old.result);
        const prior = approvals.get(saved.candidate_id);
        if (
          !prior ||
          !["publish", "withdraw"].includes(saved.intent) ||
          prior.arguments.promotion_id !== saved.promotion_id ||
          prior.tool !== PROMOTION_TOOLS[saved.intent as "publish" | "withdraw"] ||
          prior.arguments_hash !== contentHash(prior.arguments) ||
          prior.preconditions_hash !== contentHash(prior.preconditions)
        )
          return stop("PROMOTION_RECEIPT_CONFLICT");
        return {
          status: "prepared",
          intent: saved.intent,
          promotion_id: saved.promotion_id,
          candidate_id: prior.candidate_id,
          replay: true,
        };
      }
      const review = queue.get(review_id);
      if (!review || review.grant !== grant || review.until <= time())
        return stop("PROMOTION_REVIEW_EXPIRED");
      assertProposal(review);
      const { terms: t, withdraw } = review;
      const intent = withdraw ? "withdraw" : "publish";
      const pending = approvals.readPending().filter((c) => c.tool === PROMOTION_TOOLS[intent]);
      for (const c of pending) {
        const p = c.preconditions;
        if (
          withdraw
            ? p.promotion_id === withdraw.id
            : Array.isArray(p.sku_refs) &&
              p.sku_refs.some((s) => t.sku_refs.includes(s)) &&
              Date.parse(String(p.starts_at)) < Date.parse(t.ends_at) &&
              Date.parse(String(p.ends_at)) > Date.parse(t.starts_at)
        )
          return stop("PROMOTION_PENDING");
      }
      const id =
        withdraw?.id ??
        promotions.createDraft(merchant, {
          skuRefs: t.sku_refs,
          rule: t.rule,
          audience: "public",
          starts: review.local!.starts,
          ends: review.local!.ends,
          timezone: t.timezone,
        }).promotion_id;
      const stored = promotions.getPromotion(merchant, id);
      if (!stored || stored.status !== (withdraw ? "published" : "draft"))
        return stop("PROMOTION_CHANGED");
      const stamp = withdraw ? undefined : review.stamp;
      const candidate = approvals.create({
        tool: PROMOTION_TOOLS[intent],
        risk: "promotion_publish",
        arguments: {
          promotion_id: id,
          expected_revision: stored.revision,
          ...(stamp ? { chat_products: stamp } : {}),
        },
        preconditions: promotionSnapshot(stored, stamp),
        expires_at: new Date(
          Math.min(time() + APPROVAL_TTL_MS, withdraw ? Infinity : Date.parse(t.ends_at)),
        ).toISOString(),
      });
      const result = { intent, promotion_id: id, candidate_id: candidate.candidate_id };
      journal.saveIdempotent({ merchantId: merchant, key, operation, request, result });
      return { status: "prepared", ...result, replay: false };
    };
    const result = governance.featureEnabled
      ? governance.writeUnderOwnership(write)
      : journal.transaction(write);
    queue.delete(review_id);
    return result;
  }
  function call(input: Data, principal: string, shop: string, grant: string): Data {
    if (!actor || !merchant || shop !== merchant || principal !== actor || !grant)
      return { status: "blocked", code: "STORE_MISMATCH" };
    if (!validPromo(input)) return { status: "invalid", code: "INVALID_PROMOTION" };
    try {
      if (input.action === "list") {
        const page = promotions.listPromotions(merchant, {
          limit: 5,
          ...(input.cursor ? { cursor: input.cursor } : {}),
        });
        return {
          status: "verified",
          next_cursor: page.next_cursor,
          items: page.items.map((p) => ({
            promotion_id: p.promotion_id,
            revision: p.revision,
            state: p.effective_state,
            ...publicTerms(p),
          })),
        };
      }
      if (input.action === "prepare") return prepare(input.review_id, grant);
      const until = time() + 300000;
      let proposal: Proposal;
      if (input.action === "preview_withdraw") {
        const p = promotions.getPromotion(merchant, input.promotion_id);
        if (!p || p.revision !== input.expected_revision || p.status !== "published")
          return stop("PROMOTION_CHANGED");
        proposal = {
          grant,
          until,
          terms: p,
          withdraw: { id: p.promotion_id, revision: p.revision },
          stamp: contentHash(promotionSnapshot(p)),
        };
      } else {
        const t = terms(input);
        proposal = {
          grant,
          until,
          terms: t,
          stamp: priceContext(t),
          local: { starts: input.starts, ends: input.ends },
        };
      }
      const summary = {
        status: "preview",
        intent: proposal.withdraw ? "withdraw" : "publish",
        ...publicTerms(proposal.terms),
        ...(proposal.withdraw
          ? { promotion_id: proposal.withdraw.id, revision: proposal.withdraw.revision }
          : {}),
      };
      if (!proposal.withdraw && !canPublish())
        return { ...summary, can_prepare: false, code: "PROMOTION_CLOCK_UNVERIFIED" };
      for (const [k, v] of queue) {
        if (v.until <= time()) queue.delete(k);
        else if (
          v.grant === grant &&
          v.stamp === proposal.stamp &&
          contentHash(publicTerms(v.terms)) === contentHash(publicTerms(proposal.terms)) &&
          v.withdraw?.id === proposal.withdraw?.id
        )
          return {
            ...summary,
            can_prepare: true,
            review_id: k,
            expires_at: new Date(v.until).toISOString(),
          };
      }
      if (queue.size >= 256) return stop("PROMOTION_REVIEW_LIMIT");
      const review_id = "promo_" + randomBytes(24).toString("hex");
      queue.set(review_id, proposal);
      return {
        ...summary,
        can_prepare: true,
        review_id,
        expires_at: new Date(until).toISOString(),
      };
    } catch (e) {
      return e instanceof Hold
        ? { status: "blocked", code: e.message }
        : { status: "unknown", code: "CHECK_PROMOTION_RECEIPT" };
    }
  }
  return { call, current };
}
