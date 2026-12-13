import { randomBytes } from "node:crypto";
import type { TrialRequest } from "../mcp/buyer-trial-input.js";
import type { BuyerCheck } from "./listing-buyer-check.js";

type Target = {
  revision: string;
  check: (permit?: () => boolean) => Promise<BuyerCheck>;
};
type Review = { actor: string; grant: string; sku: string; revision: string; until: number };

/** Short-lived review; the owner UI and chat share one durable reservation per revision. */
export function createBuyerTrial(options: {
  resolve: (sku: string, actor: string) => Promise<Target | undefined>;
  now: () => Date;
  operating: () => boolean;
}) {
  const pending = new Map<string, Review>();
  const now = () => options.now().getTime();
  return async (
    input: TrialRequest,
    actor: string,
    grant: string,
    allowed: boolean,
  ): Promise<Record<string, unknown>> => {
    const blocked = { status: "blocked", code: "RECHECK_BUYER_TRIAL" };
    const uncertain = { status: "unknown", code: "CHECK_TRIAL_RECEIPT" };
    const { sku } = input;
    if (!actor || !grant) return blocked;
    const send = input.action === "send";
    const review = send ? pending.get(input.review_id) : undefined;
    if (send) {
      if (
        !allowed ||
        !review ||
        review.sku !== sku ||
        review.actor !== actor ||
        review.grant !== grant ||
        review.until <= now() ||
        !options.operating()
      )
        return blocked;
      // Only one request can take this review, even when the transport is slow.
      pending.delete(input.review_id);
    }
    try {
      const target = await options.resolve(sku, actor);
      if (!target || (review && review.revision !== target.revision)) return blocked;
      const permit = review ? () => options.operating() && review.until > now() : undefined;
      if (permit && !permit()) return blocked;
      const result = await target.check(permit);
      if (result.sku !== sku) return uncertain;
      const summary = {
        status: "verified",
        sku,
        search: result.search,
        inquiry: result.inquiry,
        checked_at: result.checked_at,
        historical: !!result.historical,
        // A task or a text reply proves neither a firm quote nor an order.
        reply_observed: !result.historical && result.inquiry === "received" && !!result.reply_text,
        ...(result.sent_at ? { sent_at: result.sent_at } : {}),
      };
      if (
        send ||
        !allowed ||
        !options.operating() ||
        result.historical ||
        result.search !== "found" ||
        result.inquiry !== "not_sent"
      )
        return summary;
      const until = now() + 5 * 60_000;
      for (const [id, entry] of pending) {
        if (entry.until <= now()) pending.delete(id);
        else if (
          entry.actor === actor &&
          entry.grant === grant &&
          entry.sku === sku &&
          entry.revision === target.revision
        )
          return { ...summary, review_id: id, expires_at: new Date(entry.until).toISOString() };
      }
      if (pending.size >= 256) return summary;
      const id = "try_" + randomBytes(24).toString("hex");
      pending.set(id, { actor, grant, sku, revision: target.revision, until });
      return { ...summary, review_id: id, expires_at: new Date(until).toISOString() };
    } catch {
      return send ? uncertain : blocked;
    }
  };
}
