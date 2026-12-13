import { DISPLAY_SCOPE } from "../auth/merchant-scopes.js";
import {
  STORE_NAME_READ,
  STORE_NAME_REVIEW,
  isNameReview,
  safeName,
  validStoreName,
} from "../mcp/store-name-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};
type Data = Record<string, unknown>;
const iso = (s: unknown): s is string =>
  typeof s === "string" && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
export async function runStoreNames(store: Store, input?: Data, origin?: string): Promise<Data> {
  const unknown = { status: "unverified", code: "CHECK_ORIGINAL_STORE" };
  if (!input || !validStoreName(input)) return { status: "invalid", code: "INVALID_DISPLAY_NAME" };
  const edit = input.action === "receipt" || input.action === "review_internal";
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || (edit && !scope.includes(DISPLAY_SCOPE)))
      return { status: "blocked", code: "STORE_NAME_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = await client.listTools();
    const allowed = scope.includes(DISPLAY_SCOPE) && tools.some((t) => t.name === STORE_NAME_REVIEW);
    if (!tools.some((t) => t.name === STORE_NAME_READ) || (edit && !allowed))
      return { status: "blocked", code: "STORE_NAMES_UNAVAILABLE" };
    const invoke = async (change: boolean, args: Data) => {
      const response = await client.callTool(change ? STORE_NAME_REVIEW : STORE_NAME_READ, args);
      const b = response.structuredContent;
      if (response.isError || !b || b.truncated) throw Error();
      return b;
    };
    const b = await invoke(edit, input);
    if (
      b.status === "blocked" &&
      typeof b.code === "string" &&
      [
        "STORE_NAME_CHANGED",
        "STORE_NAME_OWNER_REQUIRED",
        "STORE_NAME_REVIEW_EXPIRED",
        "STORE_NAME_REVIEW_LIMIT",
        "STORE_NAME_AUTHORIZATION_REQUIRED",
      ].includes(b.code)
    )
      return { status: "blocked", code: b.code };
    if (
      !safeName(b.display_name) ||
      !safeName(b.runtime_name) ||
      !safeName(b.card_name) ||
      !iso(b.checked_at) ||
      !Number.isSafeInteger(b.card_revision) ||
      Number(b.card_revision) < 1
    )
      return unknown;
    const names = {
      display_name: b.display_name,
      runtime_name: b.runtime_name,
      card_name: b.card_name,
      card_revision: b.card_revision,
      checked_at: b.checked_at,
    };
    if (input.action === "receipt") {
      if (
        b.status !== "applied" ||
        b.public_change !== false ||
        typeof b.replay !== "boolean" ||
        typeof b.changed_since !== "boolean" ||
        (!b.replay && b.changed_since)
      )
        return unknown;
      const read = await invoke(false, { action: "read" });
      if (
        read.status !== "verified" ||
        read.display_name !== b.display_name ||
        read.card_name !== b.card_name ||
        read.card_revision !== b.card_revision ||
        read.runtime_name !== b.runtime_name ||
        !iso(read.checked_at)
      )
        return unknown;
      return {
        status: "applied",
        ...names,
        checked_at: read.checked_at,
        public_change: false,
        replay: b.replay,
        changed_since: b.changed_since,
      };
    }
    if (b.can_edit !== allowed) return unknown;
    if (input.action === "read")
      return b.status === "verified"
        ? { status: "verified", ...names, can_edit: allowed }
        : unknown;
    if (b.status === "unchanged" && input.display_name === b.display_name)
      return { status: "unchanged", ...names, can_edit: allowed };
    if (
      b.status !== (input.action === "preview" ? "preview" : "awaiting_owner") ||
      b.public_change !== false ||
      b.proposed_display_name !== input.display_name ||
      b.display_name === input.display_name
    )
      return unknown;
    const view = {
      status: "preview",
      ...names,
      can_edit: allowed,
      proposed_display_name: input.display_name,
      public_change: false,
    };
    if (input.action === "preview") {
      if (b.review_id !== undefined || b.expires_at !== undefined || b.scope_required !== true)
        return unknown;
      return { ...view, scope_required: true, next_step: "clarify_internal_or_public" };
    }
    if (
      !allowed ||
      b.scope_required ||
      b.current_display_name !== undefined ||
      input.current_display_name !== b.display_name ||
      input.current_card_name !== b.card_name ||
      input.card_revision !== b.card_revision
    )
      return unknown;
    if (!isNameReview(b.review_id) || !iso(b.expires_at) || Date.parse(b.expires_at) <= Date.now())
      return unknown;
    if (!origin || new URL(origin).origin !== origin || !origin.startsWith("https://"))
      return unknown;
    const owner_url = new URL("/merchant/trusted/review?display=" + b.review_id, origin).href;
    return {
      ...view,
      status: "awaiting_owner",
      owner_url,
      review_id: b.review_id,
      expires_at: b.expires_at,
    };
  } catch {
    return unknown;
  }
}
