import { contentDigest } from "../negotiation/jcs.js";
import type { MerchantConnectionService } from "./connect-service.js";
import type { createProductPublisher } from "./merchant-excel.js";
import type { createVisibilityController } from "./product-visibility.js";
import { textValue } from "./saved-products.js";

type Data = Record<string, unknown>;
type Options = {
  grant: string;
  appId: string;
  account: string;
  actor: string;
  origin: string;
  connection: Pick<MerchantConnectionService, "getVerifiedBinding">;
  publisher: Pick<ReturnType<typeof createProductPublisher>, "savedProducts" | "publishSaved">;
  visibility: ReturnType<typeof createVisibilityController>;
};
const revision = (x: unknown): x is string =>
  typeof x === "string" && /^sha256:[0-9a-f]{64}$/.test(x);
const refused = { status: "blocked", code: "SINGLE_ITEM_NOT_AUTHORIZED" };
const pending = { status: "unknown", code: "CHECK_ORIGINAL_LISTING" };

// Only called after verification of the signed WorkBuddy operation, including
// its nonce and exact body. The optional deployment pin is never a credential.
export function createSingleItem(options: Options) {
  let busy = false;
  return async (request: Data): Promise<Data> => {
    const { action, sku, expected_revision: expected } = request;
    const read = action === "item_status";
    if (
      !textValue(sku) ||
      Object.hasOwn(Object.prototype, sku) ||
      (!read && action !== "item_publish" && action !== "item_withdraw") ||
      Object.keys(request).sort().join(",") !==
        (read ? "action,sku" : "action,expected_revision,sku") ||
      (!read && !revision(expected)) ||
      !revision(options.grant) ||
      !revision(options.account) ||
      !options.appId ||
      !options.actor
    )
      return refused;
    if (busy) return { status: "busy", code: "STORE_BUSY" };
    busy = true;
    try {
      const binding = await options.connection.getVerifiedBinding();
      if (
        !binding?.bindingId ||
        !binding.merchantId ||
        !binding.agentId ||
        !binding.keyThumbprint ||
        binding.runtimeOrigin !== options.origin ||
        !(Date.parse(binding.expiresAt) > Date.now()) ||
        !binding.cardRevision ||
        binding.cardRevision < 1 ||
        contentDigest([
          "kiwi.single-item.v1",
          options.origin,
          options.appId,
          options.account,
          binding.merchantId,
          binding.agentId,
          binding.bindingId,
          binding.keyThumbprint,
          sku,
        ]) !== options.grant
      )
        return refused;
      const { publisher, visibility, actor } = options;
      const inspect = async (): Promise<Data> => {
        const list = await publisher.savedProducts({ sku }, actor);
        if (list.status !== "verified" || !Array.isArray(list.items) || list.items.length > 1)
          return pending;
        if (list.items.length === 1) {
          const row = list.items[0];
          if (row.sku !== sku || !revision(row.revision) || row.state !== "ready")
            return { status: "blocked", code: "PRODUCT_NOT_READY" };
          return {
            status: "verified",
            sku,
            state: "UNLISTED",
            revision: row.revision,
            title: row.title,
            category: row.category,
          };
        }
        const v = await visibility({ action: "status", sku }, actor);
        if (
          v.status !== "verified" ||
          v.sku !== sku ||
          !revision(v.revision) ||
          v.governance_blocked !== false ||
          !["ACTIVE", "WITHDRAWN"].includes(String(v.publication_state))
        )
          return pending;
        return { status: "verified", sku, state: v.publication_state, revision: v.revision };
      };
      const before = await inspect();
      if (read || before.status !== "verified") return before;
      const publish = action === "item_publish";
      if (before.revision !== expected || before.state !== (publish ? "UNLISTED" : "ACTIVE"))
        return { status: "blocked", code: "PRODUCT_CHANGED" };
      const result = publish
        ? await publisher.publishSaved({ items: [{ sku, revision: expected }] }, actor)
        : await visibility({ action: "withdraw", sku, expected_revision: expected }, actor);
      if (result.status !== "succeeded") return pending;
      const after = await inspect();
      return after.status === "verified" && after.state === (publish ? "ACTIVE" : "WITHDRAWN")
        ? { ...after, status: "succeeded" }
        : pending;
    } catch {
      return pending;
    } finally {
      busy = false;
    }
  };
}
