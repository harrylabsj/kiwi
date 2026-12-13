import { randomUUID } from "node:crypto";
import type { MerchantPolicy } from "../config/profile.js";
import type { MerchantPolicyRuntime, RunningPolicy } from "../merchant-core/policy-runtime.js";
import { onlineValidityMs, resolveDeliveryBefore } from "../merchant-core/quote-time.js";

export const TERMS_READ = "kiwi_merchant_quote_terms";
export const TERMS_WRITE = "kiwi_merchant_apply_quote_terms";
type Input = Record<string, unknown>;
export type TermChange = { lead_days?: number | null; ttl_seconds?: number | null };
export const MAX_TTL_SECONDS = 366 * 86400;

export function validTermChange(input: Input): input is Input & TermChange {
  const { lead_days: lead, ttl_seconds: ttl } = input;
  if (Object.keys(input).some((k) => !["action", "lead_days", "ttl_seconds"].includes(k)))
    return false;
  if (lead === undefined && ttl === undefined) return false;
  if (
    lead !== undefined &&
    lead !== null &&
    (typeof lead !== "number" ||
      !(lead > 0) ||
      !Number.isSafeInteger(lead * 86400000) ||
      lead * 86400000 < 1)
  )
    return false;
  return (
    ttl === undefined ||
    ttl === null ||
    (typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl > 0 && ttl <= MAX_TTL_SECONDS)
  );
}
function toPatch(input: TermChange) {
  const patch: Input = {};
  if (input.lead_days !== undefined) patch.delivery_lead_days = input.lead_days;
  if (input.ttl_seconds !== undefined) patch.quote_ttl_seconds = input.ttl_seconds;
  return patch;
}

export function quoteTimeSummary(policy: MerchantPolicy | undefined, at: string) {
  const lead_days = policy?.delivery_lead_days ?? null;
  const ttl_seconds = policy?.quote_ttl_seconds ?? null;
  const delivery_before = resolveDeliveryBefore(policy, at) ?? null;
  if (lead_days !== null && !delivery_before) throw Error("Unrepresentable delivery date");
  const duration = onlineValidityMs(policy?.quote_ttl_seconds);
  return {
    lead_days,
    ttl_seconds,
    delivery_before,
    online_limit_seconds: duration / 1000,
    online_valid_until_limit: new Date(Date.parse(at) + duration).toISOString(),
  };
}

type Snapshot = Pick<RunningPolicy, "version" | "digest">;
type Review = { owner: string; until: number; base: Snapshot; patch: Input; applied?: Snapshot };

export function createStoreQuoteTerms(options: {
  runtime: Pick<MerchantPolicyRuntime, "reviewedSnapshot" | "applyReviewed">;
  merchantId: string;
  ownerPrincipalId: string;
  now?: () => number;
}) {
  const { runtime } = options;
  const now = options.now ?? Date.now;
  const queue = new Map<string, Review>();
  const blocked = (code: string) => ({ status: "blocked", code });
  const unknown = { status: "unknown", code: "RECHECK_QUOTE_TERMS" };
  return (args: Input, owner: string, merchant: string, canWrite: boolean): Input => {
    if (!owner || owner !== options.ownerPrincipalId || merchant !== options.merchantId)
      return blocked("STORE_MISMATCH");
    let applying = false;
    try {
      const stamp = now();
      for (const [key, entry] of queue) if (entry.until <= stamp) queue.delete(key);
      const observed_at = new Date(stamp).toISOString();
      const current = runtime.reviewedSnapshot();
      const { policy, version, digest } = current;
      if (args.action === "apply") {
        if (!canWrite) return blocked("TERMS_AUTHORIZATION_REQUIRED");
        const id = args.review_id;
        if (typeof id !== "string" || Object.keys(args).length !== 2)
          return blocked("INVALID_REVIEW");
        const review = queue.get(id);
        if (!review || review.owner !== owner) return blocked("REVIEW_EXPIRED");
        const expected = review.applied ?? review.base;
        if (expected.version !== version || expected.digest !== digest)
          return blocked("POLICY_CHANGED");
        const replay = review.applied !== undefined;
        if (!replay) {
          applying = true;
          const result = runtime.applyReviewed(review.patch, review.base);
          const live = runtime.reviewedSnapshot();
          if (
            result.digest !== live.digest ||
            result.version !== version + 1 ||
            live.version !== result.version ||
            Object.entries(review.patch).some(
              ([k, v]) => (live.policy?.[k as keyof MerchantPolicy] ?? null) !== v,
            )
          )
            return unknown;
          review.applied = { version: live.version, digest: live.digest };
        }
        const live = runtime.reviewedSnapshot();
        if (live.version !== review.applied?.version || live.digest !== review.applied.digest)
          return unknown;
        return {
          status: "applied",
          version: live.version,
          observed_at,
          rule: quoteTimeSummary(live.policy, observed_at),
          replay,
          review_id: id,
        };
      }
      const before = quoteTimeSummary(policy, observed_at);
      if (args.action === "read" && Object.keys(args).length === 1)
        return { status: "verified", version, observed_at, rule: before, authorized: canWrite };
      if (args.action !== "preview" || !validTermChange(args))
        return blocked("INVALID_QUOTE_TERMS");
      const patch = toPatch(args);
      const next = { ...policy };
      if (args.lead_days === null) delete next.delivery_lead_days;
      else if (args.lead_days !== undefined) next.delivery_lead_days = args.lead_days;
      if (args.ttl_seconds === null) delete next.quote_ttl_seconds;
      else if (args.ttl_seconds !== undefined) next.quote_ttl_seconds = args.ttl_seconds;
      const after = quoteTimeSummary(next, observed_at);
      const summary = { version, observed_at, before, after };
      if (before.lead_days === after.lead_days && before.ttl_seconds === after.ttl_seconds)
        return { ...summary, status: "unchanged", can_apply: false };
      if (!canWrite)
        return {
          ...summary,
          status: "preview",
          can_apply: false,
          code: "TERMS_AUTHORIZATION_REQUIRED",
        };
      if (queue.size >= 256) return blocked("REVIEW_QUEUE_FULL");
      const id = randomUUID(),
        until = stamp + 300000;
      queue.set(id, { owner, until, patch, base: { version, digest } });
      return {
        ...summary,
        status: "preview",
        can_apply: true,
        review_id: id,
        expires_at: new Date(until).toISOString(),
      };
    } catch {
      return applying ? unknown : blocked("POLICY_UNAVAILABLE");
    }
  };
}
