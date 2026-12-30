import { randomBytes } from "node:crypto";
import { operationDigest, OWNER_HEADER, type OwnerPath } from "../auth/workbuddy-request.js";

import { AsyncLocalStorage } from "node:async_hooks";

export interface StoreOwner {
  scope: string;
  origin: string;
  openingRef: string;
  merchantId: string;
  appId?: string;
  recoveryAccess?: () => Promise<unknown>;
  signOperation?: (digest: string) => Promise<string>;
}
export type OwnerReader = () => Promise<StoreOwner | { code: "WORKBUDDY_ACCOUNT_MISMATCH" }>;
const context = new AsyncLocalStorage<{ owner: StoreOwner; read: OwnerReader }>();
export const currentOwner = () => context.getStore()?.owner;
export class OwnerError extends Error {
  constructor(mismatch = false) {
    super(mismatch ? "WORKBUDDY_ACCOUNT_MISMATCH" : "WORKBUDDY_ACCOUNT_UNVERIFIED");
  }
}
export class RenewalRequired extends Error {}
export function ownerFailureCode(error: unknown) {
  if (error instanceof RenewalRequired) return "OWNER_REAUTHORIZATION_REQUIRED";
  if (error instanceof OwnerError)
    return error.message === "WORKBUDDY_ACCOUNT_MISMATCH"
      ? "WORKBUDDY_ACCOUNT_MISMATCH"
      : "WORKBUDDY_ACCOUNT_UNVERIFIED";
  return undefined;
}
export function preserveOwnerFailure(error: unknown) {
  if (ownerFailureCode(error)) throw error;
}
async function readOwner(read: OwnerReader) {
  const value = await read().catch((error) => {
    preserveOwnerFailure(error);
    return undefined;
  });
  if (value && "code" in value) throw new OwnerError(value.code === "WORKBUDDY_ACCOUNT_MISMATCH");
  if (
    !value ||
    ![value.scope, value.openingRef].every(
      (x) => typeof x === "string" && /^sha256:[a-f0-9]{64}$/.test(x),
    ) ||
    typeof value.origin !== "string" ||
    !/^https:\/\/[a-z0-9][a-z0-9-]*\.app\.workbuddy\.host$/.test(value.origin) ||
    typeof value.merchantId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.merchantId)
  )
    throw new OwnerError();
  return Object.freeze({ ...value });
}
export async function withStoreOwner<T>(read: OwnerReader, run: (owner: StoreOwner) => Promise<T>) {
  const owner = await readOwner(read);
  return context.run({ owner, read }, () => run(owner));
}

// Bind every operation, including callbacks and cached MCP clients, to the
// same live host account and the same original deployment as at dispatch.
export async function recheckOwner(origin?: string, merchantId?: string) {
  const session = context.getStore();
  if (!session) return; // Private opening handoff has its own IPC challenge.
  const { owner, read } = session;
  const next = await readOwner(read);
  if (next.scope !== owner.scope) throw new OwnerError(true);
  if (
    next.appId !== owner.appId ||
    next.origin !== owner.origin ||
    next.openingRef !== owner.openingRef ||
    next.merchantId !== owner.merchantId ||
    (origin !== undefined && owner.origin !== origin) ||
    (merchantId !== undefined && owner.merchantId !== merchantId)
  )
    throw new OwnerError();
}

const openingChannel = new AsyncLocalStorage<string>();
export function withOpeningSigner<T>(origin: string, run: () => Promise<T>) {
  return openingChannel.run(origin, run);
}
async function openingSignature(digest: string): Promise<string> {
  if (!process.connected || !process.send) throw new OwnerError();
  const nonce = randomBytes(24).toString("hex");
  return new Promise((resolve, reject) => {
    const finish = (signature?: string) => {
      clearTimeout(timer);
      process.off("message", receive);
      process.off("disconnect", fail);
      if (signature) resolve(signature);
      else reject(new OwnerError());
    };
    const fail = () => finish();
    const receive = (event: { kind?: string; nonce?: string; proof?: string }) => {
      if (event?.kind === "kiwi.operation-proof" && event.nonce === nonce) finish(event.proof);
    };
    const timer = setTimeout(fail, 15000);
    process.on("message", receive);
    process.once("disconnect", fail);
    try {
      process.send!({ kind: "kiwi.operation", nonce, digest }, (error: Error | null) => {
        if (error) fail();
      });
    } catch {
      fail();
    }
  });
}

export async function operationHeaders(
  origin: string,
  path: OwnerPath,
  body: string,
  bearer = "",
): Promise<Record<string, string>> {
  const owner = currentOwner();
  const opening = openingChannel.getStore();
  if (!owner && !opening) return {};
  if ((owner?.origin ?? opening) !== origin) throw new OwnerError();
  const op = operationDigest(path, body, bearer);
  if (owner) await recheckOwner(origin);
  let proof;
  try {
    proof = owner ? await owner.signOperation?.(op) : await openingSignature(op);
  } catch (error) {
    preserveOwnerFailure(error);
    if (owner) await recheckOwner(origin);
    throw new OwnerError();
  }

  if (
    typeof proof !== "string" ||
    !/^sha256:[a-f0-9]{64}\.[a-zA-Z0-9_-]{1,128}\.\d{13}\.[a-f0-9]{64}\.[a-f0-9]{128}$/.test(proof)
  )
    throw new OwnerError();
  if (owner && (!proof.startsWith(owner.scope + "." + owner.appId + ".") || !owner.appId))
    throw new OwnerError();
  return { [OWNER_HEADER]: proof };
}
