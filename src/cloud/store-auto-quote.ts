import { randomBytes } from "node:crypto";
import type { MerchantPolicyRuntime } from "../merchant-core/policy-runtime.js";

export const AUTO_READ = "kiwi_merchant_auto_quote";
export const AUTO_SET = "kiwi_merchant_set_auto_quote";
type Input = Record<string, unknown>;
type Review = {
  version: number;
  digest: string;
  enabled: boolean;
  expires: number;
  result?: string;
};
// A damaged override must not re-enable quotes from an older base profile.
// Keep existing rules available to the non-price paths, but withhold new prices.
export function effectiveQuotePolicy(
  runtime: Pick<MerchantPolicyRuntime, "reviewedSnapshot">,
  fallback: () => ReturnType<MerchantPolicyRuntime["current"]>["policy"],
) {
  try {
    return runtime.reviewedSnapshot().policy;
  } catch {
    return { ...fallback(), auto_negotiate: false };
  }
}

// Existing deployments keep their explicit setting. A verified native
// conversation install may collect only unanswered price requests by default.
export function storeFollowupMode(
  configured: string | undefined,
  installed: boolean,
  signedStore: boolean,
): boolean | "quotes" {
  if (configured !== undefined) return configured === "1";
  return installed && signedStore ? "quotes" : false;
}

export function createAutoQuoteControl(options: {
  runtime: Pick<MerchantPolicyRuntime, "reviewedSnapshot" | "applyReviewed">;
  owner: string;
  merchant: string;
  followups: boolean;
  now?: () => number;
}) {
  const reviews = new Map<string, Review>();
  const blocked = (code: string) => ({ status: "blocked", code });
  const now = options.now ?? Date.now;
  return (args: Input, actor: string, merchant: string, authorized: boolean): Input => {
    if (!actor || actor !== options.owner || merchant !== options.merchant)
      return blocked("STORE_MISMATCH");
    try {
      const stamp = now();
      for (const [key, item] of reviews) if (item.expires <= stamp) reviews.delete(key);
      const live = options.runtime.reviewedSnapshot();
      const enabled = live.policy?.auto_negotiate !== false;
      const current = { enabled, version: live.version, followups: options.followups };
      if (args.action === "read" && Object.keys(args).length === 1) {
        if (!authorized) return { status: "verified", authorized, ...current };
        const review_id = "aq_" + randomBytes(24).toString("hex");
        const expires = stamp + 300000;
        if (reviews.size >= 256) reviews.delete(reviews.keys().next().value!);
        reviews.set(review_id, { version: live.version, digest: live.digest, enabled, expires });
        return {
          status: "verified",
          authorized,
          ...current,
          review_id,
          expires_at: new Date(expires).toISOString(),
        };
      }
      if (!authorized) return blocked("AUTO_QUOTE_AUTHORIZATION_REQUIRED");
      const { action, review_id } = args;
      if (
        (action !== "enable" && action !== "disable") ||
        typeof review_id !== "string" ||
        Object.keys(args).sort().join() !== "action,review_id"
      )
        return blocked("INVALID_AUTO_QUOTE_CHANGE");
      const review = reviews.get(review_id);
      if (!review) return blocked("REVIEW_EXPIRED");
      const next = action === "enable";
      if (review.enabled === next) return blocked("REVIEW_ACTION_MISMATCH");
      const replay = review.result !== undefined;
      if (
        live.version !== review.version + (replay ? 1 : 0) ||
        live.digest !== (review.result ?? review.digest) ||
        enabled !== (replay ? next : review.enabled)
      )
        return blocked("POLICY_CHANGED");
      if (!replay) {
        const applied = options.runtime.applyReviewed({ auto_negotiate: next }, review);
        review.result = applied.digest;
      }
      const after = options.runtime.reviewedSnapshot();
      if (
        after.version === review.version + 1 &&
        after.digest === review.result &&
        after.policy?.auto_negotiate === next
      )
        return { status: "applied", enabled: next, version: after.version, replay, review_id };
    } catch {
      /* Never disclose policy data or guess whether a write completed. */
    }
    return { status: "unknown", code: "RECHECK_AUTO_QUOTE" };
  };
}
