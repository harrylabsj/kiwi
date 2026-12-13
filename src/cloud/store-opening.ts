import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { openingId, type NewStoreRequest } from "./opening-request.js";
export { parseNewStoreRequest, type NewStoreRequest } from "./opening-request.js";
import { readEnrollmentStore } from "./binding/enrollment-challenge.js";
import type { MerchantConnectionService } from "./connect-service.js";

/** The old marker stored only app and creation time. The matching signed
 * profile and the device proof are checked independently by Catalog. */
export function matchesOpeningAttempt(dataDir: string, request: NewStoreRequest): boolean {
  try {
    const marker = JSON.parse(readFileSync(path.join(dataDir, "workbuddy-opening-started.json"), "utf8"));
    return marker.app_id === request.app_id && marker.created_at === request.created_at &&
      (marker.opening_id === undefined || marker.opening_id === openingId(request));
  } catch {
    return false;
  }
}

export function createStoreOpening(input: {
  request: NewStoreRequest;
  connection: Pick<MerchantConnectionService, "begin" | "reconcile" | "getSummary" | "readOpeningDecision">;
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
  let firstPass = true;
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
      if (firstPass) {
        firstPass = false;
        if (request.runtime_owner === input.ownerId && request.origin === input.origin &&
            matchesOpeningAttempt(dataDir, request)) {
          // Recover a previously acknowledged withdrawal before retrying any
          // in-flight step. Catalog independently guards every commit.
          await connection.readOpeningDecision?.(request).catch(() => "unverified");
        }
      }
      if (!eligible()) return await normal();
      return await connection.begin((storeName) => {
        // The public card check is asynchronous. Recheck ownership, time,
        // intent and the empty table immediately before the first remote effect.
        if (storeName !== request.store_name || !eligible()) return false;
        try {
          writeFileSync(
            claim,
            JSON.stringify({ app_id: request.app_id, created_at: request.created_at, opening_id: openingId(request) }),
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
