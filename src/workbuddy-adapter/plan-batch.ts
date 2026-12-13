import { PLAN_BATCH, batchReference, parsePlanBatch, planRow } from "../mcp/plan-batch-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";
import { contentDigest } from "../negotiation/jcs.js";

type Data = Record<string, unknown>;
type Client = Pick<FixedInstanceMcpClient, "callTool" | "listTools">;
type Store = {
  ensureToken(): Promise<{ scope: string[]; access_token: string }>;
  clientFor(): Promise<Client>;
  verifiedReference(client: Client): string | undefined;
};
export async function runPlanBatch(
  store: Store,
  args: Data | undefined,
  current: () => boolean,
): Promise<Data> {
  const uncertain = { status: "unknown", code: "CHECK_PLAN_BATCH_RECEIPT" };
  const blocked = { status: "blocked", code: "RECHECK_AUTHORIZATION" };
  let input;
  try {
    if (!args) throw Error();
    input = parsePlanBatch(args);
  } catch {
    return { status: "invalid", code: "INVALID_PLAN_BATCH" };
  }
  let sent = false;
  try {
    const token = await store.ensureToken();
    const scopes = ["merchant:read", "merchant:activity-read"];
    if (input.action === "apply" || input.action === "prepare")
      scopes.push("merchant:activity-manage");
    if (!scopes.every((s) => token.scope.includes(s)) || !token.access_token || !current())
      return { status: "blocked", code: "MANAGEMENT_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor(),
      ref = store.verifiedReference(client);
    if (!ref || !/^bound_[0-9a-f]{64}$/.test(ref) || !current()) return blocked;
    if (!(await client.listTools()).some((t) => t.name === PLAN_BATCH))
      return { status: "blocked", code: "PLAN_BATCH_UNAVAILABLE" };
    const call = async (q: Data) => {
      if (!current()) throw Error();
      sent = true;
      const result = await client.callTool(PLAN_BATCH, q);
      const body = result.structuredContent;
      const latest = await store.ensureToken();
      if (
        result.isError ||
        !body ||
        body.truncated ||
        body.binding_ref !== ref ||
        body.source !== "store-plan-batch" ||
        !current() ||
        latest.access_token !== token.access_token ||
        !scopes.every((s) => latest.scope.includes(s))
      )
        throw Error();
      return body;
    };
    const b = await call(input);
    if (b.status === "blocked" && typeof b.code === "string" && /^[A-Z_]{1,64}$/.test(b.code)) {
      const row = b.row;
      return {
        status: "blocked",
        code: b.code,
        ...(Number.isSafeInteger(row) && Number(row) > 0 && Number(row) <= 20 ? { row } : {}),
      };
    }
    if ("items" in input) {
      if (
        b.status !== "preview" ||
        !Array.isArray(b.items) ||
        b.items.length !== input.items.length
      )
        return uncertain;
      const items = b.items.map((row, i) => {
        const item = planRow(row, false),
          source = input.items[i]!;
        if (
          item.sku !== source.sku ||
          item.action !== source.action ||
          ("plan_id" in source &&
            (item.plan_id !== source.plan_id ||
              item.expected_revision !== source.expected_revision)) ||
          ("effective_from" in source && source.effective_from !== item.effective_from) ||
          ("effective_to" in source &&
            source.effective_to !== undefined &&
            source.effective_to !== item.effective_to) ||
          ("quantity_min" in source &&
            source.quantity_min !== undefined &&
            source.quantity_min !== item.quantity_min) ||
          (source.action === "plan_change" && source.switch_at !== item.switch_at)
        )
          throw Error();
        return item;
      });
      if (input.action === "preview")
        return b.review_id === undefined && b.expires_at === undefined
          ? { status: "preview", items }
          : uncertain;
      if (
        !batchReference(b.review_id) ||
        typeof b.expires_at !== "string" ||
        !(Date.parse(b.expires_at) > Date.now())
      )
        return uncertain;
      return { status: "preview", review_id: b.review_id, expires_at: b.expires_at, items };
    }
    const id = input.review_id;
    const read = (body: Data) => {
      if (
        body.status !== "applied" ||
        body.review_id !== id ||
        typeof body.replay !== "boolean" ||
        typeof body.receipt_id !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(body.receipt_id) ||
        !Array.isArray(body.items) ||
        body.items.length < 2 ||
        body.items.length > 20
      )
        throw Error();
      const items = body.items.map((row) => planRow(row, true));
      if (
        new Set(items.map((i) => i.sku)).size !== items.length ||
        new Set(items.map((i) => i.record_id)).size !== items.length ||
        items.some((i) => i.action !== items[0]?.action || (!body.replay && i.changed_since))
      )
        throw Error();
      return { items, receipt_id: body.receipt_id };
    };
    const first = read(b);
    if (input.action === "apply") {
      const check = await call({ action: "receipt", review_id: id });
      if (check.replay !== true || contentDigest(first) !== contentDigest(read(check)))
        return uncertain;
    } else if (!b.replay) return uncertain;
    return { status: "applied", ...first, review_id: id, replay: b.replay, readback: "verified" };
  } catch {
    return sent ? uncertain : blocked;
  }
}
