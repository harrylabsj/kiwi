import { recheckOwner } from "./store-owner.js";
import { explicitDenial } from "./owner-browser.js";
import { CloudCardSource } from "../discovery/catalog-source/cloud-card.js";
import {
  OFFICIAL_CATALOG_ORIGIN,
  officialCatalogTrust,
} from "../discovery/catalog-source/official-catalog-trust.js";
import { verifyRecoveryEndpoint, readStoreEndpoint, type StoreEndpoint } from "./recovery-proof.js";
import { storeBindingReference } from "../cloud/store-binding-reference.js";
import { createFixedInstanceBinding } from "./binding.js";
import { FixedInstanceMcpClient } from "./mcp-client.js";
import {
  RECOVERY_GATEWAY,
  discoverOAuth,
  registerAdapterClient,
  createAuthorizationRequest,
  exchangeAdapterCode,
  revokeAdapterToken,
  type AdapterOAuthMetadata,
  type AdapterAuthorizationRequest,
} from "./oauth.js";
import type { StoredAdapterToken } from "./token-store.js";
import { recoveryAccess, type OpeningLink } from "./opening-link.js";

type Reader = Pick<CloudCardSource, "resolveCloudAgent">;
type Status = {
  catalog_store_state?: string;
  listings?: { used?: number };
  account?: { merchant_id?: string; email_verified?: boolean };
  onboarding?: { status?: string };
  card?: { published?: boolean; agent_id?: string; origin?: string; binding_ref?: string; card_revision?: number };
};
export class RecoveryError extends Error {
  constructor(
    readonly code:
      | "ORIGINAL_STORE_UNVERIFIED"
      | "ORIGINAL_ENDPOINT_UNVERIFIED"
      | "STORE_NOT_ACTIVE"
      | "CHOOSE_ORIGINAL_STORE"
      | "ORIGINAL_STORE_HISTORY"
      | "CHECK_ORIGINAL_OPENING"
      | "ACCOUNT_NOT_VERIFIED"
      | "AUTHORIZATION_DENIED"
      | "EXISTING_STORE"
      | "RECOVERY_EXPIRED"
      | "PRODUCT_DATA_UNVERIFIED",
  ) {
    super(code);
  }
}

/** Catalog OAuth identifies the account. Signed evidence resolves the shop.
 * The store separately authenticates an owner before any local grant is saved. */
export async function resolveOriginalStore(
  status: Status,
  source: Reader,
  now = Date.now,
  fetchImpl: typeof fetch = fetch,
  expectedId?: string,
  capture?: (pin: StoreEndpoint) => void,
): Promise<OpeningLink> {
  const merchant = status.account?.merchant_id;
  const { origin, agent_id: agentId, published } = status.card ?? {};
  if (!merchant || typeof merchant !== "string" || status.account?.email_verified !== true)
    throw new RecoveryError("ACCOUNT_NOT_VERIFIED");
  const state=status.catalog_store_state;
  if (state==="multiple") throw new RecoveryError("CHOOSE_ORIGINAL_STORE");
  if (state==="history") throw new RecoveryError("ORIGINAL_STORE_HISTORY");
  if (state==="pending" || state==="intent_only") throw new RecoveryError("CHECK_ORIGINAL_OPENING");
  if (state==="no_catalog_record") throw new RecoveryError("STORE_NOT_ACTIVE");
  if (state!==undefined && state!=="recoverable") throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
  if (status.onboarding?.status !== "published" || published !== true)
    throw new RecoveryError("STORE_NOT_ACTIVE");
  if (
    typeof origin !== "string" ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.app\.workbuddy\.host$/.test(origin) ||
    typeof agentId !== "string" ||
    !/^cagt_[a-zA-Z0-9_-]{1,90}$/.test(agentId)
  )
    throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
  const evidence = await source.resolveCloudAgent(agentId);
  const c = evidence.claims;
  if (
    evidence.publicationState !== "ACTIVE" ||
    !evidence.cardRevision ||
    evidence.agentId !== agentId ||
    c.agent_id !== agentId ||
    c.merchant_id !== merchant ||
    c.runtime_origin !== origin ||
    c.a2a_endpoint !== origin + "/a2a" ||
    c.status !== "active" ||
    !(Date.parse(c.expires_at) > now())
  )
    throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
  const id = storeBindingReference({
    merchantId: merchant,
    agentId,
    bindingId: c.binding_id,
    bindingVersion: c.binding_version,
    keyThumbprint: c.key_thumbprint,
    runtimeOrigin: c.runtime_origin,
    a2aEndpoint: c.a2a_endpoint,
  });
  // Never mix an older account lookup with a newer binding on the same URL.
  // Legacy gateways did not supply either field. Partial evidence is invalid.
  if ((state!==undefined || status.card?.binding_ref!==undefined || status.card?.card_revision!==undefined) &&
      (state!=="recoverable" || status.card?.binding_ref!==id ||
       status.card.card_revision!==evidence.cardRevision))
    throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
  if (expectedId !== undefined && id !== expectedId)
    throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
  if (!(await verifyRecoveryEndpoint(evidence, now, fetchImpl)))
    throw new RecoveryError("ORIGINAL_ENDPOINT_UNVERIFIED");
  capture?.(
    readStoreEndpoint({
      installation: id,
      reference: id,
      origin,
      merchantId: merchant,
      agentId,
      bindingId: c.binding_id,
      bindingVersion: c.binding_version,
      keyId: c.key_id,
      publicKeyPem: evidence.card.securitySchemes?.["kiwi-signature"]?.publicKeyPem,
    }),
  );
  return {
    id,
    binding: createFixedInstanceBinding({ instanceUrl: origin + "/mcp" }),
    expiresAt: Math.min(now() + 300000, Date.parse(c.expires_at)),
    shareCode: "",
  };
}

/** Short-lived directory grant only. It never selects or contacts a merchant. */
export function createCatalogSession() {
  const gateway = createFixedInstanceBinding({ instanceUrl: RECOVERY_GATEWAY + "/mcp" });
  const scopes = ["catalog:read"];
  const expiresAt = Date.now() + 300000;
  let metadata: AdapterOAuthMetadata | undefined,
    auth: AdapterAuthorizationRequest | undefined,
    token: StoredAdapterToken | undefined;
  let pending = false,
    closed = false;
  function ensureLive() {
    if (closed || Date.now() >= expiresAt) throw new RecoveryError("RECOVERY_EXPIRED");
  }
  async function read(): Promise<Status> {
    ensureLive();
    if (!token) throw new RecoveryError("AUTHORIZATION_DENIED");
    const client = new FixedInstanceMcpClient({
      binding: gateway,
      accessToken: token.access_token,
      shareCode: "",
      // The account gateway uses standard bearer authentication, never a store
      // token or a WorkBuddy access code. Never forward to an arbitrary target.
      fetchImpl: async (url, init) => {
        if (String(url) !== gateway.mcpUrl || !token) throw Error("Wrong gateway");
        const headers = new Headers(init?.headers);
        headers.delete("x-kiwi-authorization");
        headers.delete("x-share-code");
        headers.set("authorization", "Bearer " + token.access_token);
        return fetch(url, { ...init, redirect: "manual", headers });
      },
    });
    await client.initialize();
    const reply = await client.callTool("kiwi_catalog_get_service_status", {});
    if (reply.isError) throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
    const status = reply.structuredContent ?? JSON.parse(reply.text);
    ensureLive();
    return status;
  }
  return {
    expiresAt,
    ensureLive,
    read,
    async begin(redirectUri: string) {
      ensureLive();
      if (metadata) throw Error("Already started");
      metadata = await discoverOAuth(gateway, "");
      const clientId = await registerAdapterClient(gateway, metadata, redirectUri, "");
      auth = createAuthorizationRequest({
        binding: gateway,
        metadata,
        clientId,
        redirectUri,
        shareCode: "",
        scopes,
      });
      pending = true;
      return auth.url;
    },
    matches(callback: URL) {
      return (
        pending &&
        auth !== undefined &&
        callback.searchParams.getAll("state").length === 1 &&
        callback.searchParams.get("state") === auth.state
      );
    },
    async accept(callback: URL) {
      ensureLive();
      if (
        !pending ||
        !auth ||
        !metadata ||
        callback.origin + callback.pathname !== auth.redirectUri ||
        !this.matches(callback)
      )
        throw Error("Invalid callback");
      pending = false;
      const codes = callback.searchParams.getAll("code");
      if (callback.searchParams.has("error") || codes.length !== 1 || !codes[0])
        throw new RecoveryError(explicitDenial(callback.searchParams) ? "AUTHORIZATION_DENIED" : "ORIGINAL_STORE_UNVERIFIED");
      const result = await exchangeAdapterCode({
        binding: gateway,
        metadata,
        clientId: auth.clientId,
        redirectUri: auth.redirectUri,
        verifier: auth.verifier,
        code: codes[0],
        shareCode: "",
        scopes,
      });
      if (closed) {
        await revoke(result);
        throw new RecoveryError("RECOVERY_EXPIRED");
      }
      token = result;
      return read();
    },
    async close() {
      closed = true;
      const old = token;
      token = undefined;
      return old ? revoke(old) : undefined;
    },
  };
  async function revoke(value: StoredAdapterToken) {
    const results = await Promise.all(
      [value.access_token, value.refresh_token]
        .filter((v): v is string => !!v)
        .map((t) =>
          revokeAdapterToken({ binding: gateway, metadata: metadata!, token: t, shareCode: "" }),
        ),
    );
    return results.every(Boolean);
  }
}

export function createRecoveryFlow(
  source: Reader = new CloudCardSource({
    baseUrl: OFFICIAL_CATALOG_ORIGIN,
    trust: officialCatalogTrust(OFFICIAL_CATALOG_ORIGIN)!,
  }),
  access?: unknown,
) {
  const gateway = createCatalogSession();
  const { ensureLive } = gateway;
  let endpoint: StoreEndpoint | undefined;
  let verifiedAt = 0;
  let originalRevision: number | undefined;
  async function resolve(status: Status, localProducts?: number, expectedId?: string) {
    ensureLive();
    if (originalRevision!==undefined && status.card?.card_revision!==originalRevision)
      throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
    await recheckOwner(status.card?.origin || undefined, status.account?.merchant_id);
    const link = await resolveOriginalStore(status, source, Date.now, fetch, expectedId, (pin) => {
      endpoint = pin;
      verifiedAt = Date.now();
    });
    const used = status.listings?.used;
    if (
      localProducts !== undefined &&
      (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0 ||
        (used > 0 && localProducts === 0))
    )
      throw new RecoveryError("PRODUCT_DATA_UNVERIFIED");
    originalRevision = status.card?.card_revision;
    if (access !== undefined) link.shareCode = recoveryAccess(access, link.binding.instanceOrigin);
    ensureLive();
    return link;
  }
  return {
    expiresAt: gateway.expiresAt,
    begin: gateway.begin,
    matches: gateway.matches,
    async accept(callback: URL) {
      return resolve(await gateway.accept(callback));
    },
    verifiedEndpoint(id: string) {
      ensureLive();
      if (!endpoint || endpoint.installation !== id)
        throw new RecoveryError("ORIGINAL_ENDPOINT_UNVERIFIED");
      return { endpoint: { ...endpoint }, at: verifiedAt };
    },
    async verify(id: string, localProducts?: number) {
      await resolve(await gateway.read(), localProducts, id);
    },
    async close() {
      await gateway.close();
    },
  };
}
