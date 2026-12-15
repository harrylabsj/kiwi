import type { IncomingMessage, ServerResponse } from "node:http";
import { ManagedUpgradeError } from "../../cloud/managed-upgrade/ipc.js";
import type { managedUpgradeClient } from "../../cloud/managed-upgrade/ipc.js";
import {
  WORKBUDDY_UPGRADE_CALLBACK_PATH,
  WorkBuddyUpgradeIdentityError,
} from "../../cloud/managed-upgrade/workbuddy-identity.js";
import type {
  WorkBuddyUpgradeContext,
  WorkBuddyUpgradeIdentity,
} from "../../cloud/managed-upgrade/workbuddy-identity.js";
import { isDirectMerchantOwner } from "../../merchant/application/actor.js";
import type { VerifiedActorContext } from "../../merchant/application/actor.js";
import { ManagementError } from "../../merchant/application/service.js";

export interface MerchantManagedUpgrade {
  ownerActorId: string;
  identity: WorkBuddyUpgradeIdentity;
  client: NonNullable<ReturnType<typeof managedUpgradeClient>>;
}

interface CurrentOwner extends WorkBuddyUpgradeContext {
  generation: number;
}

const PREFIX = "/merchant/api/v1/runtime-upgrade";
const STATUS_PATH = PREFIX + "/status";
const AUTHORIZE_PATH = PREFIX + "/workbuddy/authorize";
const PREPARE_PATH = PREFIX + "/prepare";
const APPLY_PATH = PREFIX + "/apply";
const OPERATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const IDEMPOTENCY_KEY = /^[a-zA-Z0-9._:-]{1,128}$/;
const BOOTSTRAP_TOKEN = /^[A-Za-z0-9_-]{43}$/;

const SENSITIVE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function trustedUpgradeOrigin(origins: readonly string[] | undefined): string | undefined {
  const origin = origins?.length === 1 ? origins[0] : undefined;
  if (origin === undefined) return;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "https:" && parsed.origin === origin) return origin;
  } catch {
    return;
  }
}

export function managedUpgradeAvailable(
  feature: MerchantManagedUpgrade | undefined,
  merchantId: string,
  origins: readonly string[] | undefined,
  actor: VerifiedActorContext,
): boolean {
  return (
    feature !== undefined &&
    trustedUpgradeOrigin(origins) !== undefined &&
    actor.merchantId === merchantId &&
    isDirectMerchantOwner(actor, feature.ownerActorId)
  );
}

class RouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function mapError(error: unknown): RouteError {
  if (error instanceof RouteError) return error;
  if (error instanceof ManagementError) {
    if (error.code === "unauthorized") return new RouteError(401, "unauthorized");
    if (error.code === "forbidden") return new RouteError(403, "forbidden");
  }
  if (error instanceof WorkBuddyUpgradeIdentityError) {
    switch (error.code) {
      case "configuration":
      case "exchange_failed":
        return new RouteError(503, error.code);
      case "session_inactive":
        return new RouteError(401, "unauthorized");
      default:
        return new RouteError(403, error.code);
    }
  }
  if (error instanceof ManagedUpgradeError) {
    switch (error.code) {
      case "INVALID_UPGRADE_REQUEST":
        return new RouteError(400, error.code);
      case "OPERATION_NOT_FOUND":
        return new RouteError(404, error.code);
      case "OPERATION_NOT_PREPARED":
      case "UPGRADE_DIALOG_PENDING":
      case "UPGRADE_DIALOG_STATE_UNVERIFIED":
      case "UPGRADE_PUBLICATION_PENDING":
      case "UPGRADE_PUBLICATION_STATE_UNVERIFIED":
      case "UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED":
      case "UPGRADE_DEVICE_AUTHORITY_UNVERIFIED":
      case "UPGRADE_APPROVAL_PENDING":
      case "UPGRADE_APPROVAL_STATE_UNVERIFIED":
      case "UPGRADE_BUSY":
        return new RouteError(409, error.code);
    }
  }
  return new RouteError(503, "UPGRADE_UNAVAILABLE");
}

function queryFields(url: URL, allowed: readonly string[]): void {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || seen.has(key)) throw new RouteError(400, "invalid_input");
    seen.add(key);
  }
}

function bodyFields(value: unknown, field: string): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => key !== field)
  ) {
    throw new RouteError(400, "invalid_input");
  }
  return value as Record<string, unknown>;
}

function routeMethod(pathname: string): "GET" | "POST" | undefined {
  switch (pathname) {
    case STATUS_PATH:
    case WORKBUDDY_UPGRADE_CALLBACK_PATH:
      return "GET";
    case AUTHORIZE_PATH:
    case PREPARE_PATH:
    case APPLY_PATH:
      return "POST";
  }
}

export async function handleManagedUpgrade(options: {
  feature?: MerchantManagedUpgrade;
  merchantId: string;
  allowedOrigins?: readonly string[];
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  requestId: string;
  authenticate: () => { sessionId: string; ctx: VerifiedActorContext };
  writeGuards: (sessionId: string) => void;
  readBody: () => Promise<unknown>;
}): Promise<void> {
  const { feature, req, res, url } = options;
  const headers = { ...SENSITIVE_HEADERS, "x-request-id": options.requestId };
  const writeJson = (status: number, body: object, extra: Record<string, string> = {}) => {
    res.writeHead(status, {
      ...headers,
      ...extra,
      "content-type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify(body));
  };

  const origin = trustedUpgradeOrigin(options.allowedOrigins);
  const method = routeMethod(url.pathname);
  if (feature === undefined || origin === undefined || method === undefined) {
    writeJson(404, { code: "not_found" });
    return;
  }
  if (req.method !== method) {
    writeJson(405, { code: "method_not_allowed" }, { allow: method });
    return;
  }

  const { identity, client } = feature;
  function getOwner(): CurrentOwner {
    const { sessionId, ctx } = options.authenticate();
    if (!managedUpgradeAvailable(feature, options.merchantId, options.allowedOrigins, ctx)) {
      throw new RouteError(403, "forbidden");
    }
    return {
      merchantId: ctx.merchantId,
      ownerId: ctx.actorId,
      sessionId,
      generation: ctx.generation,
    };
  }
  function sessionActive(owner: CurrentOwner): boolean {
    try {
      const fresh = getOwner();
      return (
        fresh.sessionId === owner.sessionId &&
        fresh.ownerId === owner.ownerId &&
        fresh.merchantId === owner.merchantId &&
        fresh.generation === owner.generation
      );
    } catch {
      return false;
    }
  }
  function assertActive(owner: CurrentOwner): void {
    if (sessionActive(owner)) return;
    identity.revoke(owner);
    throw new RouteError(401, "unauthorized");
  }
  function assertVerified(owner: CurrentOwner): void {
    if (!identity.verified(owner)) throw new RouteError(403, "workbuddy_verification_required");
  }

  try {
    const owner = getOwner();
    if (url.pathname === STATUS_PATH) {
      queryFields(url, ["operation_id"]);
      const id = url.searchParams.get("operation_id") ?? undefined;
      if (id !== undefined && !OPERATION_ID.test(id)) throw new RouteError(400, "invalid_input");
      const status = await client.status(id);
      assertActive(owner);
      writeJson(200, {
        ...status,
        verified: identity.verified(owner),
        needs_bootstrap: identity.needsBootstrap(owner),
      });
      return;
    }
    if (url.pathname === WORKBUDDY_UPGRADE_CALLBACK_PATH) {
      queryFields(url, ["state", "code", "error", "error_description", "error_uri"]);
      const state = url.searchParams.get("state");
      if (state === null) throw new RouteError(400, "invalid_input");
      const entry = await identity.finish(owner, {
        state,
        code: url.searchParams.get("code") ?? undefined,
        error: url.searchParams.get("error") ?? undefined,
        sessionActive: () => sessionActive(owner),
      });
      assertActive(owner);
      res.writeHead(303, {
        ...headers,
        location: entry === "conversation" ? "/merchant/trusted/upgrade" : "/merchant/",
      });
      res.end();
      return;
    }

    queryFields(url, []);
    const origins = req.headersDistinct.origin;
    if (
      origins?.length !== 1 ||
      origins[0] !== origin ||
      req.headersDistinct["x-csrf-token"]?.length !== 1 ||
      (req.headers["sec-fetch-site"] !== undefined &&
        req.headers["sec-fetch-site"] !== "same-origin")
    ) {
      throw new RouteError(403, "forbidden");
    }
    options.writeGuards(owner.sessionId);
    const contentType = req.headersDistinct["content-type"];
    if (
      contentType?.length !== 1 ||
      !/^application\/json(?:\s*;.*)?$/i.test(contentType[0] ?? "")
    ) {
      throw new RouteError(400, "invalid_input");
    }

    const path = url.pathname;
    if (path !== AUTHORIZE_PATH) assertVerified(owner);
    const value = await options.readBody().catch(() => {
      throw new RouteError(400, "invalid_input");
    });
    assertActive(owner);
    if (path === AUTHORIZE_PATH) {
      const conversation = req.headersDistinct["x-kiwi-upgrade-entry"];
      if (conversation !== undefined && (conversation.length !== 1 || conversation[0] !== "conversation"))
        throw new RouteError(400, "invalid_input");
      const token = bodyFields(value, "bootstrapToken").bootstrapToken;
      if (token !== undefined && (typeof token !== "string" || !BOOTSTRAP_TOKEN.test(token))) {
        throw new RouteError(400, "invalid_input");
      }
      writeJson(200, { authorization_url: identity.begin(owner, { bootstrapToken: token, conversation: !!conversation }) });
      return;
    }

    assertVerified(owner);
    const prepare = path === PREPARE_PATH;
    const field = prepare ? "idempotency_key" : "operation_id";
    const argument = bodyFields(value, field)[field];
    if (
      typeof argument !== "string" ||
      !(prepare ? IDEMPOTENCY_KEY : OPERATION_ID).test(argument)
    ) {
      throw new RouteError(400, "invalid_input");
    }
    const status = await (prepare ? client.prepare(argument) : client.apply(argument));
    assertActive(owner);
    assertVerified(owner);
    writeJson(200, status);
  } catch (error) {
    const problem = mapError(error);
    writeJson(problem.status, { code: problem.code });
  }
}
