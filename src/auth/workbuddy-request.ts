// A private host signs only the digest of one exact operation. OAuth credentials
// and product data never cross the boundary to the signing provider.
import { createHash } from "node:crypto";
export const OWNER_HEADER = "x-kiwi-owner-proof";
export type OwnerPath = "/oauth/token" | "/oauth/revoke" | "/mcp" | "/control/original-claim";
export function operationDigest(path: OwnerPath, body: string, bearer = "") {
  return createHash("sha256")
    .update(JSON.stringify([path, body, bearer]))
    .digest("hex");
}
