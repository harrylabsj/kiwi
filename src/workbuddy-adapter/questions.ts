import {
  expectedState,
  parseQuestion,
  questionReviewId,
  questionSummary,
  QUESTIONS_CHANGE,
  QUESTIONS_READ,
} from "../mcp/question-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";
import { QUESTIONS_SCOPE, RESPONSES_SCOPE } from "../auth/merchant-scopes.js";
type Data = Record<string, unknown>;
type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
export async function runQuestions(store: Store, input?: Data): Promise<Data> {
  let request;
  try {
    request = parseQuestion(input ?? {});
  } catch {
    return { status: "invalid", code: "INVALID_QUESTION_REQUEST" };
  }
  const write = request.action === "preview" || request.action === "apply";
  const unknown = { status: "unknown", code: "CHECK_ORIGINAL_QUESTION" };
  let dispatched = false;
  try {
    const { scope } = await store.ensureToken();
    if (
      !scope.includes("merchant:read") ||
      !scope.includes(QUESTIONS_SCOPE) ||
      (write && !scope.includes(RESPONSES_SCOPE))
    )
      return { status: "blocked", code: "QUESTION_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = new Set((await client.listTools()).map((t) => t.name));
    if (!tools.has(QUESTIONS_READ) || (write && !tools.has(QUESTIONS_CHANGE)))
      return { status: "blocked", code: "QUESTIONS_UNAVAILABLE" };
    dispatched = request.action === "apply";
    const reply = await client.callTool(write ? QUESTIONS_CHANGE : QUESTIONS_READ, request);
    const b = reply.structuredContent;
    if (reply.isError || !b || b.truncated) return unknown;
    if (b.status === "blocked" && typeof b.code === "string" && /^[A-Z_]{1,64}$/.test(b.code))
      return { status: "blocked", code: b.code };
    if (request.action === "list") {
      if (
        b.status !== "verified" ||
        b.filter !== request.filter ||
        !Array.isArray(b.items) ||
        b.items.length > 10 ||
        !(
          b.next_cursor === null ||
          (b.items.length === 10 && b.next_cursor === String(Number(request.cursor) + 10))
        )
      )
        return unknown;
      const items = b.items.map(questionSummary);
      const filter = request.filter;
      if (
        items.some((t) =>
          filter === "open"
            ? !["pending", "in_progress"].includes(t.status)
            : t.status !== (filter === "answered" ? "answered" : "closed_without_answer"),
        )
      )
        return unknown;
      return { status: "verified", filter, items, next_cursor: b.next_cursor };
    }
    const item = questionSummary(b.item);
    if (item.case_ref !== request.case_ref) return unknown;
    if (request.action === "status")
      return b.status === "verified" ? { status: "verified", item } : unknown;
    if (
      b.decision !== request.decision ||
      !questionReviewId(b.review_id) ||
      item.sku !== request.sku ||
      item.topic !== request.topic ||
      item.quantity !== request.quantity
    )
      return unknown;
    if (request.action === "preview") {
      if (
        b.status !== "preview" ||
        item.version !== request.version ||
        typeof b.expires_at !== "string" ||
        !(
          Date.parse(b.expires_at) > Date.now() &&
          Date.parse(b.expires_at) <= Date.parse(item.expires_at)
        )
      )
        return unknown;
      return {
        status: "preview",
        item,
        decision: request.decision,
        review_id: b.review_id,
        expires_at: b.expires_at,
      };
    }
    if (
      b.status !== "applied" ||
      b.review_id !== request.review_id ||
      typeof b.replay !== "boolean" ||
      item.status !== expectedState(request.decision) ||
      item.version !==
        request.version + (request.decision === "answer" && request.version === 1 ? 2 : 1)
    )
      return unknown;
    const check = await client.callTool(QUESTIONS_READ, {
      action: "status",
      case_ref: item.case_ref,
    });
    if (
      check.isError ||
      check.structuredContent?.status !== "verified" ||
      check.structuredContent.truncated ||
      JSON.stringify(questionSummary(check.structuredContent.item)) !== JSON.stringify(item)
    )
      return unknown;
    return {
      status: "applied",
      decision: request.decision,
      item,
      replay: b.replay,
      review_id: b.review_id,
    };
  } catch {
    return dispatched ? unknown : { status: "blocked", code: "CHECK_QUESTION_ACCESS" };
  }
}
