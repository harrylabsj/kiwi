import { MANAGE_TOOL, parseManagement, planId, taskId } from "../mcp/manage-activity-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
type Input = Record<string, unknown>;

export async function runManagement(store: Store, args?: Input): Promise<Input> {
  const uncertain = { status: "unknown", code: "RECHECK_ACTIVITY" };
  let input;
  try {
    if (!args) throw Error("empty input");
    input = parseManagement(args);
  } catch {
    return { status: "invalid", code: "INVALID_MANAGEMENT_REQUEST" };
  }
  let sent = false;
  try {
    const { scope } = await store.ensureToken();
    if (
      !["merchant:read", "merchant:activity-read", "merchant:activity-manage"].every((s) =>
        scope.includes(s),
      )
    )
      return { status: "blocked", code: "MANAGEMENT_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    if (!(await client.listTools()).some((t) => t.name === MANAGE_TOOL))
      return { status: "blocked", code: "MANAGEMENT_UNAVAILABLE" };
    sent = true;
    const response = await client.callTool(MANAGE_TOOL, input);
    const b = response.structuredContent;
    if (response.isError || !b) return uncertain;
    if (b.status === "blocked" && typeof b.code === "string" && /^[A-Z_]{1,64}$/.test(b.code))
      return { status: "blocked", code: b.code };
    if (
      b.status !== "applied" ||
      b.action !== input.action ||
      typeof b.replay !== "boolean" ||
      typeof b.changed_since !== "boolean" ||
      (b.changed_since && !b.replay) ||
      typeof b.record_id !== "string" ||
      typeof b.receipt_id !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(b.receipt_id)
    )
      return uncertain;
    const common = {
      status: "applied",
      action: input.action,
      receipt_id: b.receipt_id,
      record_id: b.record_id,
      replay: b.replay,
      changed_since: b.changed_since,
    };
    if ("task_id" in input) {
      if (!taskId.test(b.record_id)) return uncertain;
      if (input.action === "followup_reschedule") {
        if (
          b.previous_id !== input.task_id ||
          b.record_id === input.task_id ||
          b.due_at !== input.due_at ||
          b.state !== "PENDING"
        )
          return uncertain;
        return { ...common, previous_id: input.task_id, due_at: input.due_at, state: b.state };
      }
      if (
        b.record_id !== input.task_id ||
        b.state !== (input.action === "followup_complete" ? "SUCCEEDED" : "CANCELLED")
      )
        return uncertain;
      return { ...common, state: b.state };
    }
    const switching = input.action === "plan_change" && input.switch_at !== undefined;
    const revision = input.action === "plan_create" || switching ? 1 : input.expected_revision + 1;
    if (
      !planId.test(b.record_id) ||
      b.revision !== revision ||
      b.state !== (input.action === "plan_pause" ? "PAUSED" : "ACTIVE") ||
      typeof b.effective_from !== "string" ||
      !Number.isFinite(Date.parse(b.effective_from)) ||
      (b.effective_to !== null &&
        (typeof b.effective_to !== "string" ||
          !(Date.parse(b.effective_to) > Date.parse(b.effective_from)))) ||
      ("effective_to" in input &&
        input.effective_to !== undefined &&
        input.effective_to !== b.effective_to)
    )
      return uncertain;
    if (input.action === "plan_create") {
      if (input.effective_from !== "now" && input.effective_from !== b.effective_from)
        return uncertain;
    } else if (switching) {
      if (
        input.action !== "plan_change" ||
        b.previous_id !== input.plan_id ||
        b.record_id === input.plan_id ||
        b.effective_from !== input.switch_at
      )
        return uncertain;
    } else if (b.record_id !== input.plan_id) return uncertain;
    return {
      ...common,
      revision,
      state: b.state,
      ...(switching ? { previous_id: b.previous_id } : {}),
      effective_from: b.effective_from,
      effective_to: b.effective_to,
    };
  } catch {
    return sent ? uncertain : { status: "blocked", code: "RECHECK_AUTHORIZATION" };
  }
}
