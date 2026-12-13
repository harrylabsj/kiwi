import { randomBytes } from "node:crypto";
import type { MutableServiceState } from "../http/merchant-management/service-state.js";
import type { ChatInquiryChange, ChatInquiryState } from "../cloud/connect-service.js";
import { validInquiry, TERMS, inquiryCondition } from "../mcp/public-inquiry-input.js";

type Input = Record<string, unknown>;
type Context = {
  owner: string;
  merchantId: string;
  state: MutableServiceState;
  inspect: (change?: ChatInquiryChange) => Promise<ChatInquiryState>;
  readiness: () => Promise<{ ready: boolean }>;
  admissionOpen: boolean;
  now?: () => Date;
};

export function createPublicInquiryControl(ctx: Context) {
  const reviews = new Map<string, { until: number; key: string; action: string }>();
  const now = () => ctx.now?.().getTime() ?? Date.now();
  const key = (s: ChatInquiryState) =>
    JSON.stringify([
      s.bindingRef,
      s.termsVersion,
      s.lastReview,
      s.desired,
      s.confirmed,
      s.pending,
      s.granted,
      s.policyActive,
      s.localEnabled,
      ctx.state.serviceRevision,
      ctx.state.state,
    ]);
  const blocked = (code: string) => ({ status: "blocked", code });
  return async (
    input: Input,
    owner: string,
    merchant: string,
    canManage: boolean,
  ): Promise<Input> => {
    if (!owner || owner !== ctx.owner || merchant !== ctx.merchantId) return blocked("WRONG_STORE");
    const write = input.action !== "status";
    if (!validInquiry(input, write)) return { status: "invalid" };
    if (write && !canManage) return blocked("INQUIRY_AUTHORIZATION_REQUIRED");
    const ref = input.review_id as string,
      action = input.action as ChatInquiryChange["action"] | "status";
    let attempted = false;
    try {
      const [before, health] = await Promise.all([
        ctx.inspect(),
        ctx.readiness().catch(() => ({ ready: false })),
      ]);
      if (before.termsVersion !== TERMS) return blocked("RECHECK_INQUIRY");
      const mayEnable = () => ctx.state.state === "OPERATING" && ctx.admissionOpen && health.ready;
      const report = (s: ChatInquiryState): Input => {
        const facts = {
          terms_version: TERMS,
          service_state: ctx.state.state,
          runtime_ready: health.ready,
          admission_open: ctx.admissionOpen,
          local_enabled: s.localEnabled,
          gateway_granted: s.granted,
          gateway_active: s.policyActive,
          sync_pending: Boolean(
            s.pending || (s.desired && !s.confirmed) || s.localEnabled !== s.granted,
          ),
          can_manage: canManage,
        };
        return { ...facts, channel_state: inquiryCondition(facts) };
      };
      if (action === "status") {
        const result: Input = { status: "verified", ...report(before) };
        if (!canManage) return result;
        if (
          before.lastReview &&
          !before.confirmed &&
          before.granted === (before.desired === "grant")
        ) {
          result.recheck_id = before.lastReview;
        }
        const next =
          before.granted || before.localEnabled || (before.desired === "grant" && !before.confirmed)
            ? "pause"
            : "enable";
        if (next === "enable" && !mayEnable()) return result;
        const id = "inq_" + randomBytes(24).toString("hex"),
          until = now() + 300000;
        for (const [k, v] of reviews) if (v.until <= now()) reviews.delete(k);
        if (reviews.size >= 256) reviews.delete(reviews.keys().next().value!);
        reviews.set(id, { key: key(before), action: next, until });
        return {
          ...result,
          next_action: next,
          review_id: id,
          expires_at: new Date(until).toISOString(),
        };
      }
      const matched = (s: ChatInquiryState) =>
        s.lastReview === ref &&
        s.desired !== null &&
        (action === "recheck" || s.desired === (action === "enable" ? "grant" : "revoke")) &&
        s.granted === (s.desired === "grant");
      const receipt = (s: ChatInquiryState, replayed: boolean) => ({
        status: "applied",
        review_id: ref,
        action,
        replayed,
        ...report(s),
      });
      if (matched(before) && before.confirmed && before.localEnabled === before.granted)
        return receipt(before, true);
      const review = reviews.get(ref);
      const accept = (s: ChatInquiryState) =>
        action === "recheck"
          ? matched(s) && (!s.granted || mayEnable())
          : !!review &&
            review.action === action &&
            review.until > now() &&
            review.key === key(s) &&
            (action === "pause" || mayEnable());
      if (!accept(before)) return blocked("RECHECK_INQUIRY");
      reviews.clear();
      attempted = true;
      const after = await ctx.inspect({ review: ref, action, accept });
      if (matched(after) && after.confirmed && after.localEnabled === after.granted)
        return receipt(after, false);
    } catch {
      /* Return no transport details or unverified receipt. */
    }
    return { status: "unknown", code: "RECHECK_INQUIRY", ...(attempted ? { review_id: ref } : {}) };
  };
}
