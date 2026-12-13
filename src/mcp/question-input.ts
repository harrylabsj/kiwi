import { PUBLIC_PRODUCT_FIELDS } from "../commerce/data-source.js";
export const QUESTIONS_READ = "kiwi_merchant_buyer_questions";
export const QUESTIONS_CHANGE = "kiwi_merchant_handle_question";
const topics = [...PUBLIC_PRODUCT_FIELDS, "delivery", "stock", "quote_request"];
const statuses = ["pending", "in_progress", "answered", "closed_without_answer"] as const;
const decisions = ["claim", "answer", "close", "withdraw"] as const;
type Data = Record<string, unknown>;
export const questionReadSchema = {
  type: "object",
  required: ["action"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["list", "status"] },
    case_ref: { type: "string" },
    cursor: { type: "string" },
    filter: { type: "string", enum: ["open", "answered", "closed"] },
  },
};
export const questionChangeSchema = {
  type: "object",
  required: ["action", "decision", "case_ref", "version", "sku", "topic", "quantity"],
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["preview", "apply"] },
    decision: { type: "string", enum: [...decisions] },
    case_ref: { type: "string" },
    version: { type: "integer", minimum: 1 },
    sku: { type: "string", maxLength: 240 },
    topic: { type: "string", enum: topics },
    quantity: { type: ["integer", "null"], minimum: 1 },
    answer: { type: "string", maxLength: 600 },
    review_id: { type: "string" },
  },
};
const ref = (v: unknown): v is string => typeof v === "string" && /^qa_[a-f0-9]{32}$/.test(v);
const text = (v: unknown, n: number): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= n &&
  v.trim() === v &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v);
export const questionReviewId = (v: unknown): v is string =>
  typeof v === "string" && /^qrv_[a-f0-9]{32}$/.test(v);
function target(d: Data) {
  const { case_ref, sku, version, topic, quantity } = d;
  if (
    !ref(case_ref) ||
    !text(sku, 240) ||
    !text(topic, 32) ||
    !topics.includes(topic) ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    (quantity !== null &&
      (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1))
  )
    throw Error("Invalid case");
  return { case_ref, sku, version, topic, quantity };
}
export function questionSummary(data: unknown) {
  if (!data || typeof data !== "object") throw Error("Missing case");
  const d = data as Data;
  const status = statuses.find((s) => s === d.status);
  if (!status || typeof d.expires_at !== "string" || !Number.isFinite(Date.parse(d.expires_at)))
    throw Error("Invalid state");
  return { ...target(d), status, expires_at: d.expires_at };
}
export type QuestionSummary = ReturnType<typeof questionSummary>;
/** Basic rejection of obvious secrets, contact details, links and monetary offers.
 * A human still decides whether the facts can be disclosed to this specific buyer. */
function fact(value: unknown) {
  if (!text(value, 600)) throw Error("Invalid answer");
  const normalized = value.normalize("NFKC");
  if (
    /https?:|www\.|@|\d{11,}|验证码|密码|口令|密钥|私钥|成本|底价|进价|付款|收款|折扣|[¥$€£]|\d\s*(?:元|块钱)|\b(?:bearer|password|api[_ -]?key|token|CNY|USD|RMB)\b/i.test(
      normalized,
    )
  )
    throw Error("Restricted answer");
  return value;
}
export function parseQuestion(d: Data) {
  const { action } = d;
  if (action === "list") {
    if (Object.keys(d).some((k) => !["action", "filter", "cursor"].includes(k)))
      throw Error("Invalid list");
    const filter = d.filter === undefined ? "open" : d.filter;
    const cursor = d.cursor === undefined ? "0" : d.cursor;
    if (
      (filter !== "open" && filter !== "answered" && filter !== "closed") ||
      typeof cursor !== "string" ||
      !/^(0|[1-9]\d{0,3})$/.test(cursor)
    )
      throw Error("Invalid list");
    return { action, filter, cursor } as const;
  }
  if (action === "status" && Object.keys(d).length === 2 && ref(d.case_ref))
    return { action, case_ref: d.case_ref } as const;
  if (action !== "preview" && action !== "apply") throw Error("Invalid action");
  const decision = decisions.find((v) => v === d.decision);
  if (
    !decision ||
    (d.topic==="quote_request"&&decision==="answer")||
    Object.keys(d).some((k) => !Object.hasOwn(questionChangeSchema.properties, k)) ||
    (decision !== "answer" && Object.hasOwn(d, "answer")) ||
    (action === "apply" ? !questionReviewId(d.review_id) : Object.hasOwn(d, "review_id"))
  )
    throw Error("Invalid change");
  return {
    action,
    decision,
    ...target(d),
    ...(decision === "answer" ? { answer: fact(d.answer) } : {}),
    ...(action === "apply" ? { review_id: String(d.review_id) } : {}),
  } as const;
}
export function expectedState(decision: (typeof decisions)[number]) {
  return decision === "answer"
    ? "answered"
    : decision === "claim"
      ? "in_progress"
      : "closed_without_answer";
}
