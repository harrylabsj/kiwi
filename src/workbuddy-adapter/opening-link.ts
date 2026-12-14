import { randomBytes } from "node:crypto";
import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import {
  assertShareLinkMatchesRuntimeOrigin,
  parseWorkbuddyShareLink,
} from "../cloud/access/workbuddy-share-link.js";
import { openingId, parseNewStoreRequest } from "../cloud/opening-request.js";
import { createFixedInstanceBinding } from "./binding.js";
import { InstanceUnavailableError, type FixedInstanceMcpClient } from "./mcp-client.js";

export const OPENING_SCOPES = ["merchant:read", "merchant:excel-publish"] as const;
const statusTool = "kiwi_merchant_store_status";
export type OpeningLink = ReturnType<typeof parseOpeningLink>;

/** Routing data from the deployment process. It cannot authorize the store, grant OAuth or replace a binding. */
export function parseOpeningLink(value: unknown, now = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Invalid opening");
  const data = value as Record<string, unknown>;
  if (
    Object.keys(data).some(
      (k) =>
        k !== "opening" &&
        k !== "share_link" &&
        k !== "excel_selection" &&
        k !== "private_owner" &&
        k !== "expected_runtime" &&
        k !== "expected_artifact" &&
        k !== "owner_checks",
    )
  )
    throw Error("Invalid opening fields");
  if (
    Object.hasOwn(data, "excel_selection") &&
    (typeof data.excel_selection !== "string" || !/^xsel_[a-f0-9]{48}$/.test(data.excel_selection))
  )
    throw Error("Invalid workbook selection");
  if (Object.hasOwn(data, "private_owner") && data.private_owner !== true)
    throw Error("Invalid owner presentation");
  if (
    Object.hasOwn(data, "owner_checks") &&
    (data.owner_checks !== "v1" || data.private_owner !== true)
  )
    throw Error("Invalid owner checks");
  if (Object.hasOwn(data,"expected_runtime") && (typeof data.expected_runtime!=="string" ||
      !/^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/.test(data.expected_runtime)))
    throw Error("Invalid expected runtime");
  if (Object.hasOwn(data,"expected_artifact") && (typeof data.expected_runtime !== "string" ||
      typeof data.expected_artifact !== "string" || !/^sha256:[0-9a-f]{64}$/.test(data.expected_artifact)))
    throw Error("Invalid expected artifact");
  const opening = parseNewStoreRequest(data.opening);
  const created = Date.parse(opening.created_at);
  if (
    now < created ||
    now - created >= 30 * 60000 ||
    new URL(opening.origin).port ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.app\.workbuddy\.host$/.test(
      new URL(opening.origin).hostname,
    )
  )
    throw Error("Invalid opening target or time");
  let shareCode = "";
  if (Object.hasOwn(data, "share_link")) {
    if (typeof data.share_link !== "string") throw Error("Invalid access link");
    const parsed = parseWorkbuddyShareLink(data.share_link);
    assertShareLinkMatchesRuntimeOrigin(parsed, opening.origin);
    if (!/^[\x21-\x7e]+$/.test(parsed.secretValue)) throw Error("Invalid access code");
    shareCode = parsed.secretValue;
  }
  return {
    ...(typeof data.excel_selection === "string" ? { excelSelection: data.excel_selection } : {}),
    ...(data.private_owner === true ? { privateOwner: true as const } : {}),
    ...(typeof data.expected_runtime==="string"?{expectedRuntime:data.expected_runtime}:{}),
    ...(typeof data.expected_artifact==="string"?{expectedArtifact:data.expected_artifact}:{}),
    id: openingId(opening),
    binding: createFixedInstanceBinding({ instanceUrl: opening.origin + "/mcp" }),
    expiresAt: Math.min(created + 30 * 60000, now + 5 * 60000),
    shareCode,
  };
}

// Only on the existing private child-process channel. A reply confirms
// continuity of the pinned installation, never consent or a permission grant.
export function checkOpeningOwner(
  stage: "resume" | "bind" | "dispatch",
  peer: typeof process = process,
  timeout = 15000,
): Promise<boolean> {
  if (!peer.connected || typeof peer.send !== "function") return Promise.resolve(false);
  const nonce = randomBytes(32).toString("base64url");
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      peer.off("message", onMessage);
      peer.off("disconnect", abort);
      resolve(ok);
    };
    const abort = () => finish(false);
    const onMessage = (value: unknown) => {
      const reply = value as Record<string, unknown>;
      finish(
        !!peer.connected &&
          !!reply &&
          typeof reply === "object" &&
          Object.keys(reply).sort().join() === "kind,nonce,ok,stage" &&
          reply.kind === "kiwi.checked" &&
          reply.nonce === nonce &&
          reply.stage === stage &&
          reply.ok === true,
      );
    };
    const timer = setTimeout(abort, timeout);
    peer.once("disconnect", abort);
    peer.once("message", onMessage);
    try {
      peer.send!({ kind: "kiwi.check", stage, nonce }, (err: Error | null) => {
        if (err) abort();
      });
    } catch {
      abort();
    }
  });
}

/** Never accept an admin password, token, address or access code from chat arguments or stdin. */
export async function readOpeningPipe(): Promise<OpeningLink> {
  if (process.env.KIWI_OPENING_LINK_FD !== "3") throw Error("Private launcher required");
  return parseOpeningLink(await privatePipeJson());
}

/** The host can supply an access credential, but cannot select the recovery destination. */
export function recoveryAccess(value: unknown, origin: string) {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 1 ||
    !Object.hasOwn(value, "share_link") ||
    typeof (value as Record<string, unknown>).share_link !== "string"
  )
    throw Error("Invalid recovery handoff");
  const link = parseWorkbuddyShareLink((value as Record<string, unknown>).share_link);
  assertShareLinkMatchesRuntimeOrigin(link, origin);
  if (!/^[\x21-\x7e]+$/.test(link.secretValue)) throw Error("Invalid recovery credential");
  return link.secretValue;
}
export async function readRecoveryPipe(): Promise<unknown> {
  if (process.env.KIWI_RECOVERY_LINK_FD !== "3") return undefined;
  return privatePipeJson();
}
async function privatePipeJson(): Promise<unknown> {
  const stat = fstatSync(3);
  if (!stat.isSocket() && !stat.isFIFO()) throw Error("Private pipe required");
  const pipe = new Socket({ fd: 3, readable: true, writable: false });
  const chunks: Buffer[] = [];
  let size = 0;
  const timer = setTimeout(() => pipe.destroy(new Error("Opening handoff timeout")), 5000);
  try {
    for await (const chunk of pipe) {
      size += chunk.length;
      if (size > 16384) throw Error("Opening handoff too large");
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    clearTimeout(timer);
    pipe.destroy();
  }
}

export class OpeningRuntimeMismatch extends Error {
  constructor(){super("Original runtime version is not confirmed");}
}

export async function readOpeningStatus(
  client: Pick<FixedInstanceMcpClient, "callTool" | "listTools">,
  expectedId?: string,
  priorInstall?: string,
  onPublished?: (status: Record<string, unknown>) => Promise<void>,
  expectedRuntime?: string,
  expectedArtifact?: string,
) {
  const tools = await client.listTools();
  if (!tools.some((t) => t.name === statusTool)) throw Error("Store status unavailable");
  const reply = await client.callTool(statusTool, {});
  const s = reply.structuredContent;
  if (
    reply.isError ||
    !s ||
    s.source !== "file-product-table" ||
    s.truncated ||
    (expectedId !== undefined &&
      (expectedId.startsWith("bound_")
        ? s.binding_ref !== expectedId || s.connection !== "published" || s.card_published !== true
        : s.opening_id !== expectedId)) ||
    (priorInstall !== undefined && s.opening_id !== priorInstall)
  )
    throw Error("Wrong installation");
  // A deployment receipt and an HTTP liveness response do not establish
  // which Kiwi version is serving this authenticated store right now.
  if ((expectedRuntime !== undefined && s.runtime_version !== expectedRuntime) ||
      (expectedArtifact !== undefined && s.runtime_artifact !== expectedArtifact))
    throw new OpeningRuntimeMismatch();
  const excelAuthorized =
    s.excel_authorized === true && tools.some((t) => t.name === "kiwi_merchant_publish_excel");
  const published = s.connection === "published" && s.card_published === true;
  if (published && onPublished) await onPublished(s);
  const operating = s.service_state === "OPERATING";
  const count =
    typeof s.local_products === "number" &&
    Number.isSafeInteger(s.local_products) &&
    s.local_products >= 0
      ? s.local_products
      : null;
  const originalOpening = expectedId?.startsWith("install_") && s.opening_id === expectedId &&
    s.entry_source === "new_store" && s.card_published === false &&
    typeof s.connection === "string" &&
    ["idle", "awaiting_confirmation", "authorized", "bound", "expired", "canceled"].includes(s.connection);
  if (s.opening_decision === "canceled" && (!originalOpening || s.activation_pending !== false))
    throw Error("Inconsistent opening decision");
  const canceled = originalOpening && s.opening_decision === "canceled";
  const ready = published && operating && excelAuthorized && count !== null;
  return {
    status: ready ? "ready_for_excel" : "connected",
    ...(published && typeof s.display_name === "string" && s.display_name.trim() &&
        s.display_name.length <= 80 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s.display_name)
      ? { display_name:s.display_name } : {}),
    store_name:
      typeof s.store_name === "string" &&
      s.store_name.length <= 80 &&
      !/[\p{Cc}]/u.test(s.store_name)
        ? s.store_name
        : null,
    service_state:
      ["OPERATING", "PAUSED", "WITHDRAWN", "DEGRADED"].includes(String(s.service_state)) &&
      typeof s.service_state === "string"
        ? s.service_state
        : "unknown",
    ...(published &&
    typeof s.device_state === "string" &&
    [
      "registered",
      "available",
      "started",
      "recovery_required",
      "not_configured",
      "authorization_required",
    ].includes(s.device_state)
      ? { device_state: s.device_state,
          ...((s.device_state==="registered" || s.device_state==="recovery_required") &&
               typeof s.last_recovery_at==="string" && Number.isFinite(Date.parse(s.last_recovery_at)) &&
               new Date(s.last_recovery_at).toISOString()===s.last_recovery_at ? {last_recovery_at:s.last_recovery_at}:{}),
          ...(s.recovery_available===true && (s.device_state==="registered" || s.device_state==="recovery_required") ? {recovery_available:true}:{}),
          ...(s.device_state==="registered" && s.backup_available===true &&
              typeof s.credential_count==="number" && Number.isSafeInteger(s.credential_count) && s.credential_count>0
            ? { backup_available:true, credential_count:s.credential_count } : {}) }
      : {}),
    ...(typeof s.runtime_version === "string" &&
    /^(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})$/.test(s.runtime_version)
      ? { runtime_version: s.runtime_version }
      : {}),
    ...(published && s.owner_json_import === true ? {owner_json_import:true} : {}),
    ...(typeof s.managed_upgrade_available === "boolean"
      ? { managed_upgrade_available: s.managed_upgrade_available }
      : {}),
    ...(s.entry_mode === "conversation" || s.entry_mode === "legacy"
      ? { entry_mode: s.entry_mode }
      : {}),
    ...((s.entry_mode === "conversation" &&
      (s.entry_source === "new_store" || s.entry_source === "pilot")) ||
    (s.entry_mode === "legacy" && s.entry_source === "legacy")
      ? { entry_source: s.entry_source }
      : {}),
    ...(typeof s.pilot_status === "string" &&
    [
      "off",
      "owner_mismatch",
      "incompatible_runtime",
      "service_not_operating",
      "protected_channel_in_use",
      "pending_approval",
      "pending_reconciliation",
      "approval_recovery_required",
      "device_authority_unverified",
      "approval_in_progress",
      "pending_publication",
      "publication_check_unavailable",
      "desktop_authorization_required",
      "desktop_read_required",
      "binding_not_verified",
      "public_card_unverified",
      "store_not_ready",
      "check_unavailable",
      "enabled",
    ].includes(s.pilot_status)
      ? { pilot_status: s.pilot_status }
      : {}),
    ...(s.channel_pages && typeof s.channel_pages === "object" && !Array.isArray(s.channel_pages)
      ? {
          channel_pages: {
            alipay: (s.channel_pages as Record<string, unknown>).alipay === true,
            weixin: (s.channel_pages as Record<string, unknown>).weixin === true,
          },
        }
      : {}),
    ...(canceled ? {opening_decision:"canceled"} :
      originalOpening && s.opening_decision === "pending" ? {opening_decision:"pending"} : {}),
    ...(!canceled && s.activation_pending === true &&
    operating &&
    excelAuthorized &&
    !published &&
    count === 0 &&
    expectedId?.startsWith("install_") &&
    s.opening_id === expectedId &&
    s.card_published === false &&
    (s.connection === "idle" ||
      s.connection === "awaiting_confirmation" ||
      s.connection === "authorized" ||
      s.connection === "bound")
      ? { activation_pending: true }
      : {}),
    card_verified: published,
    excel_authorized: excelAuthorized,
    ...(typeof s.active_products === "number" &&
    Number.isSafeInteger(s.active_products) &&
    s.active_products >= 0
      ? { active_products: s.active_products }
      : {}),
    local_products: count,
    ...(ready
      ? {}
      : {
          code: canceled ? "OPENING_CANCELED" : !operating
            ? "CHECK_SERVICE"
            : !published
              ? "CHECK_ACTIVATION"
              : count === null
                ? "CHECK_PRODUCT_SOURCE"
                : "EXCEL_AUTHORIZATION_REQUIRED",
        }),
  };
}

/** Only wait on the same authenticated installation. No retries of a write,
 * enrollment, device grant or an unverified user-selected URL. */
export async function waitForActivation(
  initial: Record<string, unknown>,
  read: () => Promise<Record<string, unknown>>,
  clock: { now: () => number; delay: (ms: number) => Promise<void> } = {
    now: Date.now,
    delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
): Promise<Record<string, unknown>> {
  const until = clock.now() + 90000;
  let last = initial;
  let unreachable = false;
  for (let attempt = 0; attempt < 24; attempt++) {
    if (
      last.status !== "connected" ||
      last.code !== "CHECK_ACTIVATION" ||
      last.activation_pending !== true
    )
      return last;
    const pause = Math.min(1000 * 2 ** attempt, 5000);
    if (clock.now() + pause >= until) break;
    await clock.delay(pause);
    if (clock.now() >= until) break;
    try {
      const next = await read();
      if (clock.now() >= until) break;
      last = next;
      unreachable = false;
    } catch (error) {
      if (error instanceof OpeningRuntimeMismatch) return {status:"blocked",code:"OPENING_RUNTIME_MISMATCH"};
      if (!(error instanceof InstanceUnavailableError))
        return { status: "unverified", code: "CHECK_ORIGINAL_STORE" };
      unreachable = true;
    }
  }
  return unreachable ? { status: "unverified", code: "CHECK_ORIGINAL_STORE" } : last;
}
