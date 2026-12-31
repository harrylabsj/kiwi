// Host-only transport. No browser cookies, admin credentials or pairing codes.
import { createHash } from "node:crypto";
import { signedOperation } from "./store-owner.mjs";

const path = "/control/original-claim";
const requireValid = (ok) => {
  if (!ok) throw Error("CLAIM_TRANSPORT_UNVERIFIED");
};

export function signedClaimTransport({
  currentAccount,
  signOperation,
  readAccess,
  fetchImpl = globalThis.fetch,
}) {
  requireValid(
    [currentAccount, signOperation, readAccess, fetchImpl].every((fn) => typeof fn === "function"),
  );
  return async (target, action, fields, signal) => {
    const { origin, appId, accountScope: scope } = target;
    requireValid(
      typeof origin === "string" &&
        /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(origin) &&
        [
          "instance",
          "status",
          "reference",
          "begin",
          "renew",
          "handoff",
          "item_status",
          "item_publish",
          "item_withdraw",
        ].includes(action) &&
        (await currentAccount()) === scope,
    );
    const access = await readAccess(target, signal);
    requireValid(typeof access === "string" && /^[A-Za-z0-9._~-]{1,4096}$/.test(access));
    const request = { ...fields, action };
    if (action === "begin" || action === "renew") {
      request.storeName = target.storeName;
      request.consent = "workbuddy-share-v1-2026-10-27";
      request.link = origin + "/?sharecode=" + encodeURIComponent(access);
    }
    const body = JSON.stringify(request);
    const digest = createHash("sha256")
      .update(JSON.stringify([path, body, ""]))
      .digest("hex");
    const signature = await signedOperation(
      signOperation,
      { origin, appId, scope },
      digest,
      currentAccount,
    );
    signal?.throwIfAborted();
    const response = await fetchImpl(origin + path, {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "x-kiwi-owner-proof": signature,
        "x-share-code": access,
      },
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal,
    });
    requireValid(
      response.ok &&
        !response.redirected &&
        (!response.url || response.url === origin + path) &&
        response.headers.get("content-type")?.split(";")[0] === "application/json",
    );
    const result = await response.json();
    requireValid((await currentAccount()) === scope);
    return result;
  };
}
