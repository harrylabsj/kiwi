import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { NewStoreRequest } from "./opening-request.js";
export { parseNewStoreRequest, type NewStoreRequest } from "./opening-request.js";
import { readEnrollmentStore } from "./binding/enrollment-challenge.js";
import type { MerchantConnectionService } from "./connect-service.js";

export function createStoreOpening(input: {
  request: NewStoreRequest;
  connection: Pick<MerchantConnectionService, "begin" | "reconcile" | "getSummary">;
  dataDir: string;
  ownerId: string;
  origin: string;
  currentStoreName: () => string | undefined;
  newTable: () => boolean;
  operating: () => boolean;
  now?: () => number;
}) {
  const { request, connection, dataDir } = input;
  const appId = request.app_id;
  const claim = path.join(dataDir, "workbuddy-opening-started.json");
  let attempting = false;
  return async () => {
    const normal = () => connection.reconcile();
    if (attempting) return connection.getSummary();
    attempting = true;
    try {
      const eligible = () => {
        const prior = readEnrollmentStore(dataDir);
        // Never revive a revoked or replaced store, even after a key rotation.
        if (prior.sessions.length || prior.consumed.length || existsSync(claim)) return false;
        const age = (input.now?.() ?? Date.now()) - Date.parse(request.created_at);
        return (
          input.operating() &&
          request.app_id === appId &&
          request.runtime_owner === input.ownerId &&
          request.origin === input.origin &&
          request.store_name === input.currentStoreName() &&
          age >= 0 &&
          age < 30 * 60_000 &&
          input.newTable()
        );
      };
      if (!eligible()) return await normal();
      return await connection.begin((storeName) => {
        // The public card check is asynchronous. Recheck ownership, time,
        // intent and the empty table immediately before the first remote effect.
        if (storeName !== request.store_name || !eligible()) return false;
        try {
          writeFileSync(
            claim,
            JSON.stringify({ app_id: request.app_id, created_at: request.created_at }),
            { flag: "wx", mode: 0o600, flush: true },
          );
          return true;
        } catch (error) {
          if ((error as { code?: string }).code === "EEXIST") return false;
          throw error;
        }
      }, appId);
    } finally {
      attempting = false;
    }
  };
}
