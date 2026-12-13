import { createHash, createPublicKey } from "node:crypto";
import type { CloudAgentResolution } from "../discovery/catalog-source/cloud-card.js";
import { storeBindingReference } from "../cloud/store-binding-reference.js";
import { publicKeyThumbprint } from "../trust/binding/thumbprint.js";
import {
  BindingChallengeStore,
  challengeSubject,
  createBindingChallenge,
  verifyBindingChallengeProof,
} from "../cloud/binding/proofs.js";

async function readProof(response: Response) {
  if (!response.body) throw Error("Missing response");
  const reader = response.body.getReader();
  const bytes: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) {
        await reader.cancel();
        throw Error("Oversized response");
      }
      bytes.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes)));
}

// Called only after matching the authenticated merchant to signed Catalog
// claims. A reassigned hostname alone must never receive recovery credentials.
// This proves possession of the original runtime key, not platform ownership.
export async function verifyRecoveryEndpoint(
  evidence: CloudAgentResolution,
  now: () => number,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const claims = evidence.claims;
    const key = evidence.card.securitySchemes?.["kiwi-signature"];
    if (
      !key ||
      key.type !== "kiwi-http-message-signature" ||
      key.algorithm !== "ed25519" ||
      key.keyid !== claims.key_id ||
      typeof key.publicKeyPem !== "string" ||
      key.publicKeyPem.length > 1024 ||
      !key.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
      publicKeyThumbprint(key.publicKeyPem) !== claims.key_thumbprint ||
      !(Date.parse(claims.expires_at) > now())
    )
      return false;
    return proveEndpoint(claims, key.publicKeyPem, now, fetchImpl);
  } catch {
    return false;
  }
}

export interface StoreEndpoint {
  installation: string;
  reference: string;
  origin: string;
  merchantId: string;
  agentId: string;
  bindingId: string;
  bindingVersion: number;
  keyId: string;
  publicKeyPem: string;
}

export class EndpointUnverified extends Error {
  constructor() {
    super("ORIGINAL_ENDPOINT_UNVERIFIED");
  }
}

// Recompute the reference over the actual public key, never just the hostname.
export function readStoreEndpoint(value: unknown): StoreEndpoint {
  if (!value || typeof value !== "object") throw new EndpointUnverified();
  const {
    installation,
    reference,
    origin,
    merchantId,
    agentId,
    bindingId,
    bindingVersion,
    keyId,
    publicKeyPem,
  } = value as StoreEndpoint;
  if (
    ![installation, reference, origin, merchantId, agentId, bindingId, keyId, publicKeyPem].every(
      (s) => typeof s === "string" && s.length > 0 && s.length <= 1024,
    ) ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(origin) ||
    !/^(?:install|bound)_[a-f0-9]{64}$/.test(installation) ||
    (installation.startsWith("bound_") && installation !== reference) ||
    !/^cagt_[a-zA-Z0-9_-]{1,90}$/.test(agentId) ||
    !publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
    createPublicKey(publicKeyPem).asymmetricKeyType !== "ed25519" ||
    storeBindingReference({
      merchantId,
      agentId,
      bindingId,
      bindingVersion,
      keyThumbprint: publicKeyThumbprint(publicKeyPem),
      runtimeOrigin: origin,
      a2aEndpoint: origin + "/a2a",
    }) !== reference
  )
    throw new EndpointUnverified();
  return {
    installation,
    reference,
    origin,
    merchantId,
    agentId,
    bindingId,
    bindingVersion,
    keyId,
    publicKeyPem,
  };
}

export async function verifySavedEndpoint(
  pin: StoreEndpoint,
  installation: string | undefined,
  origin: string,
  fetchImpl: typeof fetch = fetch,
) {
  const current = readStoreEndpoint(pin);
  if (
    current.installation !== installation ||
    current.origin !== origin ||
    !(await proveEndpoint(
      {
        runtime_origin: origin,
        merchant_id: current.merchantId,
        agent_id: current.agentId,
        key_id: current.keyId,
        key_thumbprint: publicKeyThumbprint(current.publicKeyPem),
      },
      current.publicKeyPem,
      Date.now,
      fetchImpl,
    ))
  )
    throw new EndpointUnverified();
}

async function proveEndpoint(
  claims: {
    runtime_origin: string;
    merchant_id: string;
    agent_id: string;
    key_id: string;
    key_thumbprint: string;
    expires_at?: string;
  },
  pem: string,
  now: () => number,
  fetchImpl: typeof fetch,
): Promise<boolean> {
  try {
    const publicKey = createPublicKey(pem);
    if (publicKey.asymmetricKeyType !== "ed25519") return false;
    const challenge = createBindingChallenge({
      purpose: "endpoint",
      agentId: claims.agent_id,
      merchantId: claims.merchant_id,
      origin: claims.runtime_origin,
      path: "/a2a",
      keyThumbprint: claims.key_thumbprint,
      // Mirrors the single-generation responder in cloud/bootstrap.
      generation: 1,
      ttlSeconds: 30,
      now: () => new Date(now()),
    });
    const target = claims.runtime_origin + "/control/challenge";
    const response = await fetchImpl(target, {
      method: "POST",
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "cache-control": "no-store",
      },
      body: JSON.stringify({ challenge }),
    });
    if (
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== target) ||
      response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
        "application/json"
    ) {
      await response.body?.cancel();
      return false;
    }
    const proof = await readProof(response);
    if (
      !proof ||
      Object.keys(proof).sort().join() !== "key_id,key_thumbprint,proof_jws,subject_digest" ||
      proof.key_id !== claims.key_id ||
      proof.key_thumbprint !== claims.key_thumbprint ||
      typeof proof.proof_jws !== "string" ||
      (claims.expires_at !== undefined && !(Date.parse(claims.expires_at) > now())) ||
      proof.subject_digest !==
        "sha256:" + createHash("sha256").update(challengeSubject(challenge)).digest("hex")
    )
      return false;
    verifyBindingChallengeProof({
      challenge,
      proofJws: proof.proof_jws,
      publicKey,
      store: new BindingChallengeStore(),
      options: { expectedKeyId: claims.key_id, now: () => new Date(now()) },
    });
    return true;
  } catch {
    return false;
  }
}
