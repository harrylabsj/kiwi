import type { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import type { MerchantDisplayNameStore } from "./merchant-display-name.js";
import type { GovernanceRuntime } from "../merchant-core/ownership/runtime.js";
import { FollowUpRepository } from "../merchant-core/followup/repository.js";
import { contentDigest } from "../negotiation/jcs.js";
import { safeName, validStoreName } from "../mcp/store-name-input.js";
import { storeBindingReference } from "./store-binding-reference.js";
import type { VerifiedBinding } from "./connect-service.js";

type Data = Record<string, unknown>;
type Evidence = { binding: VerifiedBinding; name: string };
type Review = { grant: string; before: string; binding: string; until: number; name: string };
type Options = {
  merchant: string;
  actor: string;
  db: DatabaseSync;
  names: MerchantDisplayNameStore;
  fallback: string;
  runtimeName: () => string | undefined;
  catalog: () => Promise<Evidence | null>;
  governance: Pick<GovernanceRuntime, "featureEnabled" | "writeUnderOwnership">;
  now?: () => number;
};

// Internal labels and the active public card have independent lifecycles.
// This service has no method for publishing, withdrawing or rebinding a card.
export function createStoreNames(options: Options) {
  const { merchant, actor, db, names, governance } = options;
  const time = options.now ?? Date.now;
  const now = () => new Date(time()).toISOString();
  const reviews = new Map<string, Review>();
  const journal = new FollowUpRepository({ db, now });
  const operation = "workbuddy.display-name";
  const local = () => {
    const display = names.current() ?? options.fallback;
    const runtime = options.runtimeName();
    if (!safeName(display) || !safeName(runtime)) throw Error("Invalid store name");
    return { display_name: display, runtime_name: runtime };
  };
  const unverified = { status: "unverified", code: "CHECK_ORIGINAL_STORE" };
  const stale = { status: "blocked", code: "STORE_NAME_CHANGED" };
  const missing = { status: "blocked", code: "STORE_NAME_REVIEW_EXPIRED" };
  async function invoke(
    v: Data,
    principal: string,
    shop: string,
    grant: string,
    write: boolean,
    page?: { mode: "inspect" | "confirm"; stillOwner: () => boolean },
  ): Promise<Data> {
    if (!merchant || !actor || !grant || principal !== actor || shop !== merchant)
      return unverified;
    if (!validStoreName(v)) return { status: "invalid", code: "INVALID_DISPLAY_NAME" };
    if ((v.action === "receipt" || v.action === "review_internal") && !write)
      return { status: "blocked", code: "STORE_NAME_AUTHORIZATION_REQUIRED" };
    try {
      const evidence = await options.catalog();
      const valid = () =>
        evidence &&
        Number.isSafeInteger(evidence.binding.cardRevision) &&
        Number(evidence.binding.cardRevision) > 0 &&
        Date.parse(evidence.binding.expiresAt) > time() &&
        safeName(evidence.name);
      if (!evidence || !valid()) return unverified;
      const ref = contentDigest([
        storeBindingReference(evidence.binding),
        evidence.binding.cardRevision,
        evidence.name,
      ]);
      const view = () => ({
        ...local(),
        card_name: evidence.name,
        card_revision: evidence.binding.cardRevision,
        checked_at: now(),
      });
      const stamp = () => contentDigest([local(), names.generation()]);
      if (v.action === "read") return { status: "verified", ...view(), can_edit: write };
      if (v.action === "preview" || v.action === "review_internal") {
        const row = view();
        if (
          v.action === "review_internal" &&
          (v.current_display_name !== row.display_name ||
            v.current_card_name !== row.card_name ||
            v.card_revision !== row.card_revision)
        )
          return stale;
        if (row.display_name === v.display_name)
          return { status: "unchanged", ...row, can_edit: write };
        const summary = {
          status: "preview",
          ...row,
          proposed_display_name: v.display_name,
          public_change: false,
          can_edit: write,
        };
        // A generic preview must never issue a writable review, even for a previously authorized owner.
        if (v.action === "preview") return { ...summary, scope_required: true };
        const before = stamp();
        for (const [key, item] of reviews) {
          if (item.until <= time()) reviews.delete(key);
          else if (
            item.grant === grant &&
            item.binding === ref &&
            item.name === v.display_name &&
            item.before === before
          )
            return {
              ...summary,
              status: "awaiting_owner",
              review_id: key,
              expires_at: new Date(item.until).toISOString(),
            };
        }
        if (reviews.size >= 128) return { status: "blocked", code: "STORE_NAME_REVIEW_LIMIT" };
        const id = "name_" + randomBytes(24).toString("hex"),
          until = time() + 300000;
        reviews.set(id, { grant, until, before, binding: ref, name: v.display_name });
        return {
          ...summary,
          status: "awaiting_owner",
          review_id: id,
          expires_at: new Date(until).toISOString(),
        };
      }
      const request = { actor, merchant, binding: ref, review_id: v.review_id };
      const digest = contentDigest({ operation, request });
      const key = "name-v1:" + digest;
      const change = () => {
        if (!valid()) return unverified;
        if (page && !page.stillOwner()) return unverified;
        const prior = journal.readIdempotent(merchant, key);
        if (prior) {
          if (prior.operation !== operation || prior.requestDigest !== digest) return unverified;
          const receipt = JSON.parse(prior.result);
          if (typeof receipt.saved !== "string" || !/^sha256:[a-f0-9]{64}$/.test(receipt.saved))
            return unverified;
          const row = view();
          return {
            status: "applied",
            ...row,
            public_change: false,
            replay: true,
            changed_since: receipt.saved !== contentDigest(row.display_name),
          };
        }
        const review = reviews.get(v.review_id);
        if (!review || review.grant !== grant || review.until <= time()) return missing;
        if (review.binding !== ref || review.before !== stamp()) return stale;
        // The tool can only look up a receipt. Its identifier is not consent.
        if (!page) return { status: "blocked", code: "STORE_NAME_OWNER_REQUIRED" };
        if (page.mode === "inspect")
          return {
            status: "awaiting_owner",
            ...view(),
            proposed_display_name: review.name,
            expires_at: new Date(review.until).toISOString(),
          };
        const preview = names.publicPreview(),
          runtime = options.runtimeName();
        names.save(review.name, false);
        const row = view();
        if (
          row.display_name !== review.name ||
          names.publicPreview() !== preview ||
          runtime !== row.runtime_name
        )
          throw Error("Display name did not round trip");
        journal.saveIdempotent({
          merchantId: merchant,
          key,
          operation,
          request,
          result: { saved: contentDigest(row.display_name) },
        });
        return {
          status: "applied",
          ...row,
          public_change: false,
          replay: false,
          changed_since: false,
        };
      };
      const result = governance.featureEnabled
        ? governance.writeUnderOwnership(change)
        : journal.transaction(change);
      if (result.status === "applied") reviews.delete(v.review_id);
      return result;
    } catch {
      return unverified;
    }
  }
  const tool = (input: Data, principal: string, shop: string, grant: string, write: boolean) =>
    invoke(input, principal, shop, grant, write);
  // Only wired to the first-party owner session, never to the MCP arguments.
  const ownerReview = async (
    id: string,
    mode: "inspect" | "confirm",
    stillOwner: () => boolean,
  ) => {
    const review = reviews.get(id);
    if (!review || review.until <= time()) return missing;
    return invoke({ action: "receipt", review_id: id }, actor, merchant, review.grant, true, {
      mode,
      stillOwner,
    });
  };
  return Object.assign(tool, { ownerReview });
}
