import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { operationDigest, OWNER_HEADER, type OwnerPath } from "../src/auth/workbuddy-request.js";

const keys = generateKeyPairSync("ed25519");
export const account = "sha256:" + "d".repeat(64);
export const app = "app-fixture";
export const publicKeyHex = keys.publicKey
  .export({ type: "spki", format: "der" })
  .subarray(-32)
  .toString("hex");
export const fixtureEnv = {
  KIWI_WORKBUDDY_ORIGINAL_ACCOUNT_SCOPE: account,
  KIWI_WORKBUDDY_ORIGINAL_APP_ID: app,
  KIWI_WORKBUDDY_STORE_AUTHORITY_PUBLIC_KEY_HEX: publicKeyHex,
};
export function signFixture(origin: string, op: string) {
  const expires = Date.now() + 45000;
  const nonce = randomBytes(32).toString("hex");
  const record = ["kiwi.workbuddy-operation.v1", origin, app, account, expires, nonce, op];
  return [
    account,
    app,
    expires,
    nonce,
    sign(null, Buffer.from(JSON.stringify(record)), keys.privateKey).toString("hex"),
  ].join(".");
}

// The loopback transport stands in for the platform forwarding the signed operation.
export function signedFixtureRequest(origin: string, path: string, init?: Parameters<typeof fetch>[1]) {
  if (!["/mcp", "/oauth/token", "/oauth/revoke"].includes(path)) return init;
  const headers = new Headers(init?.headers);
  const digest = operationDigest(
    path as OwnerPath,
    String(init?.body),
    headers.get("x-kiwi-authorization") ?? "",
  );
  headers.set(OWNER_HEADER, signFixture(origin, digest));
  headers.set("connection", "close");
  return { ...init, headers };
}
