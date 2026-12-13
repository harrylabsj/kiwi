import { createHmac, randomBytes } from "node:crypto";
import { createNegotiationObserver } from "./negotiation-observer.js";
import { createOperationsReportBuilder } from "./operations-report.js";
import {
  observationEvent,
  observationRow,
  projectReport,
  validObservation,
} from "../mcp/observation.js";
import { join } from "node:path";
import { LedgerStore } from "../negotiation/ledger/index.js";
import { IdempotencyStore } from "../negotiation/idempotency/index.js";
import type { A2ATask } from "../a2a/client/types.js";

type Data = Record<string, unknown>;
// Older stores have only a bounded task receipt. Verify every link to the
// original event and project its timestamp alone. Expiry is not a negative answer.
function textReplies(dir: string, id: string) {
  const ledger = new LedgerStore({ dir }),
    receipts = new IdempotencyStore({ dir });
  const events = ledger.verifiedEvents(id).map((e) => ledger.resolvePayload(e));
  const sent = new Set(
    events
      .filter((e) => e.event_kind === "message_sent")
      .map((e) => e.in_reply_to)
      .filter(Boolean),
  );
  const replies: ReturnType<typeof observationEvent>[] = [];
  let incomplete = false;
  for (const e of events) {
    if (
      e.event_kind !== "message_received" ||
      e.identity.actor !== "buyer" ||
      e.wire_payload?.action !== "inquiry" ||
      !e.message_id ||
      sent.has(e.message_id)
    )
      continue;
    const result = e.outcome.kind === "ok" ? e.outcome.result : undefined;
    let at = result?.inquiry_reply_generated_at;
    if (!at && result?.task_id && e.remote_task_id === result.task_id && result.request_digest) {
      const record = receipts.get(e.identity.sender_identity, e.message_id);
      const task =
        record?.outcome.kind === "ok"
          ? (record.outcome.result as { task?: A2ATask } | undefined)?.task
          : undefined;
      const msg = task?.status?.message;
      if (
        record &&
        task &&
        record.sender_identity === e.identity.sender_identity &&
        record.message_id === e.message_id &&
        record.negotiation_id === id &&
        record.ledger_event_id === e.event_id &&
        record.ledger_event_digest === e.event_digest &&
        record.digest === result.request_digest &&
        task.id === e.remote_task_id &&
        task.contextId === e.remote_context_id &&
        task.status?.state === result.task_state &&
        msg?.role === "agent" &&
        Array.isArray(msg.parts) &&
        msg.parts.length &&
        msg.parts.every((p) => p.kind === "text" && typeof p.text === "string" && p.text.trim())
      )
        at = task.status.timestamp;
    }
    if (!at) {
      incomplete = true;
      continue;
    }
    replies.push(
      observationEvent({
        at,
        kind: "message",
        direction: "merchant",
        action: "text_reply_generated",
        manual_review: false,
      }),
    );
  }
  return { replies, incomplete };
}

export function createChatObservation(dataDir: string, maxChars = 11500) {
  const observer = createNegotiationObserver({ ledgerDir: join(dataDir, "a2a") });
  const reports = createOperationsReportBuilder({ dataDir });
  const key = randomBytes(32);
  return (input: Data, binding: string, grant: string): Data => {
    if (!validObservation(input) || !/^bound_[0-9a-f]{64}$/.test(binding) || !grant)
      throw Error("Invalid observation");
    if (input.action === "report") {
      const result = projectReport(reports.build(input.period), input.period, Date.now());
      if (JSON.stringify(result).length > maxChars)
        return { status: "blocked", code: "OBSERVATION_TOO_LARGE" };
      return result;
    }
    const metadata: Data = {
      action: input.action,
      status: "verified",
      observed_at: new Date().toISOString(),
    };
    let rows: Data[];
    if (input.action === "list") {
      metadata.filter = input.status;
      rows = observer.snapshot(input.status).map((row) => observationRow({ ...row }));
    } else {
      const view = observer.timeline(input.negotiation_id);
      metadata.negotiation = observationRow({ ...view });
      const { replies, incomplete } = textReplies(join(dataDir, "a2a"), input.negotiation_id);
      metadata.reply_evidence_incomplete = incomplete;
      rows = view.timeline
        .map((event) => observationEvent({ ...event }))
        .concat(replies)
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    }
    // A page number alone is ambiguous after another inquiry arrives. Bind the
    // continuation to the original authorization, filter, order and public facts.
    const version = createHmac("sha256", key)
      .update(
        JSON.stringify([
          binding,
          grant,
          input.action,
          metadata.filter,
          metadata.negotiation,
          metadata.reply_evidence_incomplete,
          rows,
        ]),
      )
      .digest();
    const cursor = (offset: number) =>
      "obs_" +
      offset +
      "_" +
      createHmac("sha256", version).update(String(offset)).digest("hex").slice(0, 32);
    const start = input.cursor ? Number(input.cursor.split("_")[1]) : 0;
    if (input.cursor && (input.cursor !== cursor(start) || start >= rows.length))
      return { status: "blocked", code: "OBSERVATION_CHANGED" };
    for (
      let end = Math.min(start + (input.limit ?? 10), rows.length);
      end > start || rows.length === 0;
      end--
    ) {
      const result = {
        ...metadata,
        total: rows.length,
        items: rows.slice(start, end),
        next_cursor: end < rows.length ? cursor(end) : null,
      };
      if (JSON.stringify(result).length <= maxChars) return result;
      if (rows.length === 0) break;
    }
    return { status: "blocked", code: "OBSERVATION_TOO_LARGE" };
  };
}
