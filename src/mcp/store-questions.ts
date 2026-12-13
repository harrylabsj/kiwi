import { randomBytes } from "node:crypto";
import { contentDigest } from "../negotiation/jcs.js";
import {
  BuyerFollowupError,
  type BuyerFollowups,
} from "../merchant-core/support/buyer-followups.js";
import {
  expectedState,
  parseQuestion,
  questionSummary,
  type QuestionSummary,
} from "./question-input.js";

type Data = Record<string, unknown>;
type Review = { actor: string; digest: string; until: number; result?: QuestionSummary };
const blocked = (code: string) => ({ status: "blocked", code });
/** The review cache holds a digest only, never a second copy of the buyer-facing answer. */
export function createStoreQuestions(options: {
  queue: BuyerFollowups;
  merchantId: string;
  ownerPrincipalId: string;
  now?: () => number;
}) {
  const { queue, merchantId, ownerPrincipalId } = options;
  if (!queue.belongsTo(merchantId)) throw Error("Question store mismatch");
  const clock = options.now ?? Date.now;
  const reviews = new Map<string, Review>();
  return (input: Data, actor: string, store: string, write: boolean): Data => {
    if (!actor || actor !== ownerPrincipalId || store !== merchantId)
      return blocked("STORE_MISMATCH");
    let request;
    try {
      request = parseQuestion(input);
    } catch {
      return blocked("INVALID_QUESTION_REQUEST");
    }
    let submitting = false;
    try {
      const now = clock();
      for (const [key, review] of reviews) if (review.until <= now) reviews.delete(key);
      if (request.action === "list") {
        const page = queue.chatPage(request.filter, Number(request.cursor));
        return {
          status: "verified",
          filter: request.filter,
          items: page.items.map(questionSummary),
          next_cursor: page.next_cursor,
        };
      }
      const found = queue.chatCase(request.case_ref);
      if (!found) return blocked("QUESTION_UNAVAILABLE");
      const item = questionSummary(found);
      if (request.action === "status") return { status: "verified", item };
      if (!write) return blocked("QUESTION_AUTHORIZATION_REQUIRED");
      const { action, review_id, ...change } = request;
      const { decision } = change;
      const digest = contentDigest({ merchantId, actor, change });
      const review = review_id ? reviews.get(review_id) : undefined;
      if (action === "apply") {
        if (!review || review.actor !== actor || review.digest !== digest)
          return blocked("REVIEW_EXPIRED_OR_CHANGED");
        if (review.result) {
          if (review.result.version !== item.version || review.result.status !== item.status)
            return blocked("QUESTION_CHANGED");
          return { status: "applied", item, decision, review_id, replay: true };
        }
      }
      if (
        change.version !== item.version ||
        change.sku !== item.sku ||
        change.topic !== item.topic ||
        change.quantity !== item.quantity ||
        !(Date.parse(item.expires_at) > now)
      )
        return blocked("QUESTION_CHANGED");
      if (
        decision === "withdraw"
          ? item.status !== "answered"
          : decision === "claim"
            ? item.status !== "pending"
            : item.status !== "pending" && item.status !== "in_progress"
      )
        return blocked("INVALID_QUESTION_STATE");
      if (action === "preview") {
        if (reviews.size >= 256) return blocked("REVIEW_QUEUE_FULL");
        const key = "qrv_" + randomBytes(16).toString("hex");
        const until = Math.min(now + 300000, Date.parse(item.expires_at));
        reviews.set(key, { actor, digest, until });
        return {
          status: "preview",
          item,
          decision,
          review_id: key,
          expires_at: new Date(until).toISOString(),
        };
      }
      if (!review) return blocked("REVIEW_EXPIRED_OR_CHANGED");
      submitting = true;
      const result = queue.changeFromChat(
        actor,
        item.case_ref,
        item.version,
        decision === "answer"
          ? { kind: "answer", answer: change.answer! }
          : { kind: decision === "claim" ? "claim" : "close" },
        item.status,
      );
      const live = questionSummary(queue.chatCase(item.case_ref));
      if (
        live.version !== result.version ||
        live.status !== expectedState(decision) ||
        live.sku !== item.sku ||
        live.topic !== item.topic ||
        live.quantity !== item.quantity
      )
        throw Error("Not current");
      review.result = live;
      return { status: "applied", item: live, decision, review_id, replay: false };
    } catch (error) {
      if (
        error instanceof BuyerFollowupError &&
        (error.code === "conflict" || error.code === "not_found")
      )
        return blocked("QUESTION_CHANGED");
      return submitting
        ? { status: "unknown", code: "CHECK_ORIGINAL_QUESTION" }
        : blocked("QUESTION_QUEUE_UNAVAILABLE");
    }
  };
}
