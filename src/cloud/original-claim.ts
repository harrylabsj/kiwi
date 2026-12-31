import type { WorkBuddyCheck } from "../auth/workbuddy-owner.js";
import { OWNER_HEADER } from "../auth/workbuddy-request.js";
import { WORKBUDDY_CUSTODY_TERMS_VERSION } from "./access/workbuddy-share-link.js";
import type { MerchantConnectionService } from "./connect-service.js";
import type { CloudRequestListener } from "./http-router.js";

export const CLAIM_PATH = "/control/original-claim";

// Only an authenticated, original WorkBuddy host may call this narrow interface.
// Never delegate to the management router or accept a browser session as proof.
export function originalClaimHandler(
  check: WorkBuddyCheck,
  service: MerchantConnectionService,
  prove: (nonce: string) => object,
  singleItem?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>,
): CloudRequestListener {
  let starting = false;
  return async (req, res) => {
    const send = (status: number, data: object) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(data));
    };
    const deny = () => send(403, { error: "OWNER_PROOF_REQUIRED" });
    if (
      req.method !== "POST" ||
      !req.headers[OWNER_HEADER] ||
      req.headers["content-type"]?.split(";")[0]?.trim() !== "application/json"
    )
      return deny();
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16384) return send(413, { error: "REQUEST_TOO_LARGE" });
        parts.push(chunk);
      }
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
      if (!check(req, CLAIM_PATH, raw)) return deny();
      const data = JSON.parse(raw);
      if (!data || typeof data !== "object" || Array.isArray(data) || JSON.stringify(data) !== raw)
        return deny();
      if (singleItem && ["item_status", "item_publish", "item_withdraw"].includes(data.action))
        return send(200, await singleItem(data));
      const only = (...keys: string[]) =>
        Object.keys(data).length === keys.length + 1 && keys.every((k) => Object.hasOwn(data, k));
      if (
        data.action === "instance" &&
        only("nonce") &&
        typeof data.nonce === "string" &&
        /^[a-f0-9]{64}$/.test(data.nonce)
      )
        return send(200, prove(data.nonce));
      if (data.action === "status" && only()) {
        await service.getVerifiedBinding();
        const { status, published, bindingId } = await service.getSummary();
        return send(200, { status, published, bindingId });
      }
      const state = await service.getSummary();
      if (state.bindingId || state.published || starting)
        return send(409, { error: "CHECK_ORIGINAL_CLAIM" });
      if (data.action === "reference" && only()) {
        const pairing = service.getPairing();
        const match =
          pairing &&
          /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/portal\/connect\/(enr_[A-Za-z0-9_-]{24})$/.exec(
            pairing.verificationUri,
          );
        if (pairing && !match) return deny();
        return send(200, { enrollment_id: match?.[1] ?? null });
      }
      if (
        data.action === "handoff" &&
        only("enrollment_id", "challenge") &&
        typeof data.enrollment_id === "string" &&
        /^enr_[A-Za-z0-9_-]{24}$/.test(data.enrollment_id) &&
        typeof data.challenge === "string" &&
        state.status === "awaiting_confirmation"
      ) {
        const proof = service.ownerProof?.(data.enrollment_id, data.challenge);
        if (proof) return send(200, { proof });
        return deny();
      }
      if (
        // An expired grant requires a separately signed renewal. Never treat
        // an in-flight or uncertain operation as an absent application.
        ((data.action === "begin" && state.status === "idle") ||
          (data.action === "renew" && state.status === "expired" && !service.getPairing())) &&
        only("storeName", "consent", "link", "idempotency_key") &&
        typeof data.storeName === "string" &&
        data.storeName.trim() &&
        data.storeName.length <= 80 &&
        data.consent === WORKBUDDY_CUSTODY_TERMS_VERSION &&
        typeof data.link === "string" &&
        typeof data.idempotency_key === "string" &&
        /^claim-[a-f0-9]{64}$/.test(data.idempotency_key)
      ) {
        starting = true;
        try {
          const access = await service.submitAccessShareLink(data.link, data.consent);
          if (!access.consentGranted) return deny();
          const result = await service.begin((name) => name === data.storeName);
          if (result.status === "awaiting_confirmation") return send(200, { status: "succeeded" });
          return send(409, { error: "CHECK_ORIGINAL_CLAIM" });
        } finally {
          starting = false;
        }
      }
      return deny();
    } catch {
      send(409, { error: "CHECK_ORIGINAL_CLAIM" });
    }
  };
}
