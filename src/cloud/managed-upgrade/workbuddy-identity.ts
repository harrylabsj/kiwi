import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const WORKBUDDY_UPGRADE_CALLBACK_PATH =
  "/merchant/api/v1/runtime-upgrade/workbuddy/callback";
const AUTHORIZE_URL = "https://www.workbuddy.cn/openapi/v2/authorize";
const TOKEN_URL = "https://www.workbuddy.cn/openapi/v2/token";
const STATE_TTL_MS = 5 * 60_000;
const VERIFICATION_TTL_MS = 10 * 60_000;
const RANDOM_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const PRIVATE_MODE = 0o077;

export interface WorkBuddyUpgradeContext {
  merchantId: string;
  ownerId: string;
  sessionId: string;
}

export interface WorkBuddyUpgradeIdentity {
  needsBootstrap(context: WorkBuddyUpgradeContext): boolean;
  begin(context: WorkBuddyUpgradeContext, input?: { bootstrapToken?: string; conversation?: boolean }): string;
  finish(
    context: WorkBuddyUpgradeContext,
    input: { state: string; code?: string; error?: string; sessionActive?: () => boolean },
  ): Promise<"conversation" | void>;
  verified(context: WorkBuddyUpgradeContext): boolean;
  revoke(context: WorkBuddyUpgradeContext): void;
  close(): void;
}

export class WorkBuddyUpgradeIdentityError extends Error {
  constructor(
    readonly code:
      | "configuration"
      | "bootstrap_required"
      | "binding_mismatch"
      | "invalid_state"
      | "authorization_denied"
      | "exchange_failed"
      | "account_mismatch"
      | "session_inactive",
  ) {
    super(code);
    this.name = "WorkBuddyUpgradeIdentityError";
  }
}

interface Credentials {
  clientId: string;
  clientSecret: string;
  scope: string;
  pkce: "S256";
  bootstrapTokenSha256?: string;
}

interface Binding {
  merchant_id: string;
  owner_id: string;
  client_id: string;
  account_hash: string;
}

interface PendingAuthorization {
  stateHash: string;
  verifier: string;
  expiresAt: number;
  bootstrap: boolean;
  conversation: boolean;
  consumed: boolean;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest();
}

function isOwnedByProcess(uid: number) {
  return process.getuid?.() === uid;
}

export function openPrivateWorkBuddyFile(path: string, flags: number) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  const stat = fstatSync(fd);
  if (!stat.isFile() || !isOwnedByProcess(stat.uid) || (stat.mode & PRIVATE_MODE) !== 0) {
    closeSync(fd);
    throw new WorkBuddyUpgradeIdentityError("configuration");
  }
  return fd;
}

export function loadWorkBuddyUpgradeCredentials(path: string): Credentials {
  if (!isAbsolute(path)) throw new WorkBuddyUpgradeIdentityError("configuration");
  const fd = openPrivateWorkBuddyFile(path, constants.O_RDONLY);
  try {
    if (fstatSync(fd).size > 16_384) throw new WorkBuddyUpgradeIdentityError("configuration");
    const config: Partial<Credentials> & { pkce?: unknown } = JSON.parse(readFileSync(fd, "utf8"));
    // The public Open API reference does not specify PKCE. Enable only after the
    // deployment operator verifies that this client enforces S256 at the token endpoint.
    if (
      config?.pkce !== "S256" ||
      typeof config.clientId !== "string" ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(config.clientId) ||
      typeof config.clientSecret !== "string" ||
      !/^\S{1,2048}$/.test(config.clientSecret) ||
      typeof config.scope !== "string" ||
      !/^[A-Za-z0-9._:-]+(?: [A-Za-z0-9._:-]+)*$/.test(config.scope) ||
      (config.bootstrapTokenSha256 !== undefined &&
        (typeof config.bootstrapTokenSha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(config.bootstrapTokenSha256)))
    ) {
      throw new WorkBuddyUpgradeIdentityError("configuration");
    }
    return {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      scope: config.scope,
      pkce: config.pkce,
      bootstrapTokenSha256: config.bootstrapTokenSha256,
    };
  } finally {
    closeSync(fd);
  }
}

function openBindingDatabase(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || !isOwnedByProcess(stat.uid) || (stat.mode & PRIVATE_MODE) !== 0) {
    throw new WorkBuddyUpgradeIdentityError("configuration");
  }
  const path = join(directory, "workbuddy-identity.sqlite");
  closeSync(openPrivateWorkBuddyFile(path, constants.O_RDWR | constants.O_CREAT));
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS workbuddy_upgrade_binding (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        merchant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        account_hash TEXT NOT NULL
      ) STRICT;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openWorkBuddyUpgradeIdentity(options: {
  directory: string;
  origin: string;
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  now?: () => number;
}): WorkBuddyUpgradeIdentity | undefined {
  const credentialsFile = (options.env ?? process.env).KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE;
  if (!credentialsFile) return undefined;
  let config: Credentials;
  let redirectUri: string;
  let db: DatabaseSync;
  try {
    const origin = new URL(options.origin);
    if (origin.protocol !== "https:" || origin.origin !== options.origin) {
      throw new WorkBuddyUpgradeIdentityError("configuration");
    }
    redirectUri = new URL(WORKBUDDY_UPGRADE_CALLBACK_PATH, origin).href;
    config = loadWorkBuddyUpgradeCredentials(credentialsFile);
    db = openBindingDatabase(options.directory);
  } catch {
    throw new WorkBuddyUpgradeIdentityError("configuration");
  }

  const exchange = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const pending = new Map<string, PendingAuthorization>();
  const verifications = new Map<string, number>();
  const bindingQuery = db.prepare("SELECT * FROM workbuddy_upgrade_binding WHERE singleton = 1");
  const insertBinding = db.prepare(`
    INSERT OR IGNORE INTO workbuddy_upgrade_binding
      (singleton, merchant_id, owner_id, client_id, account_hash) VALUES (1, ?, ?, ?, ?)
  `);
  const getBinding = () => bindingQuery.get() as unknown as Binding | undefined;
  const matchesOwner = (binding: Binding, context: WorkBuddyUpgradeContext) =>
    binding.merchant_id === context.merchantId &&
    binding.owner_id === context.ownerId &&
    binding.client_id === config.clientId;

  function sessionKey(context: WorkBuddyUpgradeContext) {
    if (
      ![context.merchantId, context.ownerId, context.sessionId].every(
        (id) => typeof id === "string" && id.length > 0,
      )
    ) {
      throw new WorkBuddyUpgradeIdentityError("invalid_state");
    }
    return JSON.stringify([context.merchantId, context.ownerId, context.sessionId]);
  }

  return {
    needsBootstrap(context) {
      sessionKey(context);
      return getBinding() === undefined;
    },

    begin(context, input) {
      const key = sessionKey(context);
      const timestamp = now();
      for (const [id, authorization] of pending) {
        if (authorization.expiresAt <= timestamp) pending.delete(id);
      }
      for (const [id, expiresAt] of verifications) {
        if (expiresAt <= timestamp) verifications.delete(id);
      }

      const binding = getBinding();
      if (binding) {
        if (!matchesOwner(binding, context))
          throw new WorkBuddyUpgradeIdentityError("binding_mismatch");
      } else if (
        !config.bootstrapTokenSha256 ||
        !input?.bootstrapToken ||
        !RANDOM_TOKEN.test(input.bootstrapToken) ||
        !timingSafeEqual(
          sha256(input.bootstrapToken),
          Buffer.from(config.bootstrapTokenSha256, "hex"),
        )
      ) {
        throw new WorkBuddyUpgradeIdentityError("bootstrap_required");
      }

      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      pending.set(key, {
        stateHash: sha256(state).toString("hex"),
        verifier,
        expiresAt: timestamp + STATE_TTL_MS,
        bootstrap: !binding,
        conversation: input?.conversation === true,
        consumed: false,
      });
      verifications.delete(key);
      const url = new URL(AUTHORIZE_URL);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: config.clientId,
        redirect_uri: redirectUri,
        scope: config.scope,
        state,
        prompt: "consent",
        code_challenge: sha256(verifier).toString("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return url.href;
    },

    async finish(context, input) {
      const key = sessionKey(context);
      const authorization = pending.get(key);
      if (
        !authorization ||
        authorization.consumed ||
        authorization.expiresAt <= now() ||
        !RANDOM_TOKEN.test(input.state) ||
        !timingSafeEqual(sha256(input.state), Buffer.from(authorization.stateHash, "hex"))
      ) {
        throw new WorkBuddyUpgradeIdentityError("invalid_state");
      }

      authorization.consumed = true;
      try {
        if (input.error !== undefined || !input.code || !/^\S{1,4096}$/.test(input.code)) {
          throw new WorkBuddyUpgradeIdentityError("authorization_denied");
        }
        let accountHash: string;
        let lifetime: number;
        try {
          const response = await exchange(TOKEN_URL, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
            headers: {
              Accept: "application/json",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              code: input.code,
              client_id: config.clientId,
              client_secret: config.clientSecret,
              redirect_uri: redirectUri,
              code_verifier: authorization.verifier,
            }),
          });
          if (!response.ok) throw new WorkBuddyUpgradeIdentityError("exchange_failed");
          const result = (await response.json()) as {
            access_token?: unknown;
            token_type?: unknown;
            expires_in?: unknown;
            open_id?: unknown;
            error?: unknown;
          };
          if (
            result.error !== undefined ||
            result.token_type !== "Bearer" ||
            typeof result.access_token !== "string" ||
            result.access_token.length === 0 ||
            typeof result.open_id !== "string" ||
            !/^\S{1,512}$/.test(result.open_id) ||
            typeof result.expires_in !== "number" ||
            !Number.isSafeInteger(result.expires_in) ||
            result.expires_in <= 0
          ) {
            throw new WorkBuddyUpgradeIdentityError("exchange_failed");
          }
          accountHash = sha256(JSON.stringify([config.clientId, result.open_id])).toString("hex");
          lifetime = Math.min(result.expires_in * 1000, VERIFICATION_TTL_MS);
        } catch {
          throw new WorkBuddyUpgradeIdentityError("exchange_failed");
        }

        const timestamp = now();
        if (pending.get(key) !== authorization || authorization.expiresAt <= timestamp) {
          throw new WorkBuddyUpgradeIdentityError("invalid_state");
        }
        if (input.sessionActive !== undefined && !input.sessionActive()) {
          throw new WorkBuddyUpgradeIdentityError("session_inactive");
        }

        if (authorization.bootstrap) {
          if (
            insertBinding.run(context.merchantId, context.ownerId, config.clientId, accountHash)
              .changes !== 1
          ) {
            throw new WorkBuddyUpgradeIdentityError("binding_mismatch");
          }
        } else {
          const binding = getBinding();
          if (!binding || !matchesOwner(binding, context)) {
            throw new WorkBuddyUpgradeIdentityError("binding_mismatch");
          }
          if (binding.account_hash !== accountHash) {
            throw new WorkBuddyUpgradeIdentityError("account_mismatch");
          }
        }
        verifications.set(key, timestamp + lifetime);
        // The destination is fixed before redirect and bound to the one-use
        // state, merchant, owner and admin session. Never trust a callback URL.
        if (authorization.conversation) return "conversation";
      } finally {
        if (pending.get(key) === authorization) pending.delete(key);
      }
    },

    verified(context) {
      const key = sessionKey(context);
      const expiresAt = verifications.get(key);
      if (expiresAt === undefined) return false;
      if (expiresAt <= now()) {
        verifications.delete(key);
        return false;
      }
      const binding = getBinding();
      return binding !== undefined && matchesOwner(binding, context);
    },

    revoke(context) {
      const key = sessionKey(context);
      pending.delete(key);
      verifications.delete(key);
    },

    close() {
      pending.clear();
      verifications.clear();
      db.close();
    },
  };
}
