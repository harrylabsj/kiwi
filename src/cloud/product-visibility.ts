import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { contentDigest } from "../negotiation/jcs.js";
import { writeFileAtomic } from "../fs/atomic-write.js";
import { productRevision } from "./product-edit.js";
import type { CloudProductRecord, CloudProductTable } from "./product-source.js";
import type { SignedListingPage } from "./catalog-client.js";

type Action = "withdraw" | "restore";
type Input = Record<string, unknown>;
type View = {
  scope: string;
  table: CloudProductTable;
  row: CloudProductRecord;
  listingId: string;
  digest: string;
  state: string;
  hold: boolean;
  category: string;
  slots: SignedListingPage["slots"];
  withdraw: (key: string) => Promise<void>;
  restoration: (
    row: CloudProductRecord,
    category: string,
  ) => { digest: string; send: (key: string) => Promise<void> };
};
export interface VisibilityOperation {
  verified?: true;
  scope: string;
  operation: string;
  action: Action;
  listingId: string;
  before: string;
  after: string;
  oldLocal: string;
  newLocal: string;
  updated: string;
  sent: boolean;
}
interface Options {
  owner: string;
  dataDir: string;
  operating: () => boolean;
  now: () => Date;
  read: (sku: string, actor: string) => Promise<View | undefined>;
  save: (table: CloudProductTable) => void;
}
const local = (view: View) => productRevision(view.table.runtime_owner_id!, view.row);
function summary(view: View) {
  const revision = contentDigest([
    view.scope,
    local(view),
    view.listingId,
    view.digest,
    view.state,
    view.hold,
  ]);
  return {
    sku: view.row.sku,
    revision,
    local_status: view.row.status,
    publication_state: view.state,
    governance_blocked: view.hold,
    slots: view.slots ?? null,
  };
}
function nextRow(row: CloudProductRecord, action: Action, updated: string): CloudProductRecord {
  return { ...row, status: action === "withdraw" ? "paused" : "active", updated_at: updated };
}
function save(options: Options, view: View, next: CloudProductRecord) {
  options.save({
    ...view.table,
    generated_at: options.now().toISOString(),
    products: view.table.products.map((r) => (r.sku === next.sku ? next : r)),
  });
}
export function createVisibilityController(options: Options) {
  let busy = false;
  return async (args: Input, actor: string): Promise<Input> => {
    const { sku, action, expected_revision: revision } = args;
    if (
      !actor ||
      typeof sku !== "string" ||
      !sku.trim() ||
      sku.length > 120 ||
      !["status", "withdraw", "restore"].includes(String(action)) ||
      typeof action !== "string" ||
      Object.keys(args).some((k) => !["action", "sku", "expected_revision", "retry"].includes(k)) ||
      (args.retry !== undefined && (typeof args.retry !== "boolean" || action === "status")) ||
      (action === "status"
        ? revision !== undefined
        : typeof revision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(revision))
    ) {
      return { status: "invalid", code: "INVALID_VISIBILITY_REQUEST" };
    }
    if (busy) return { status: "busy", code: "STORE_BUSY" };
    busy = true;
    let operation: string | undefined;
    let paused = false;
    try {
      const view = await options.read(sku, actor);
      if (!view || view.table.runtime_owner_id !== options.owner)
        return { status: "blocked", code: "LISTING_UNVERIFIED" };
      const current = summary(view);
      if (action === "status") return { status: "verified", ...current };
      if (action !== "restore" && action !== "withdraw") return { status: "invalid" };
      if (view.hold || !["ACTIVE", "WITHDRAWN"].includes(view.state))
        return { status: "blocked", code: "LISTING_RESTRICTED", ...current };
      const restoring = action === "restore";
      const target = restoring ? "ACTIVE" : "WITHDRAWN";
      const key = contentDigest(["change-visibility", view.scope, sku, action, revision]).slice(7);
      operation = key;
      const file = path.join(options.dataDir, "listing-operations", key + ".json");
      const prior = existsSync(file);
      let job: VisibilityOperation;
      if (prior) {
        job = JSON.parse(readFileSync(file, "utf8"));
        if (
          job.operation !== key ||
          job.scope !== view.scope ||
          job.action !== action ||
          job.listingId !== view.listingId ||
          ![job.oldLocal, job.newLocal].includes(local(view))
        )
          return { status: "blocked", code: "PRODUCT_CHANGED" };
      } else {
        if (args.retry === true) return { status: "blocked", code: "ORIGINAL_REQUEST_REQUIRED" };
        if (revision !== current.revision) return { status: "blocked", code: "PRODUCT_CHANGED" };
        if (view.state === target)
          return { status: "blocked", code: "ALREADY_IN_TARGET_STATE", ...current };
        if (
          restoring &&
          (!options.operating() ||
            view.row.test ||
            Date.parse(view.row.valid_until) <= options.now().getTime() ||
            !view.category ||
            !view.slots?.enabled ||
            view.slots.used >= view.slots.total)
        ) {
          return { status: "blocked", code: "RESTORE_NOT_READY", ...current };
        }
        const updated = new Date(
          Math.max(options.now().getTime(), Date.parse(view.row.updated_at) + 1),
        ).toISOString();
        const next = nextRow(view.row, action, updated);
        const after = restoring ? view.restoration(next, view.category).digest : view.digest;
        job = {
          scope: view.scope,
          action,
          operation: key,
          listingId: view.listingId,
          before: view.digest,
          after,
          oldLocal: local(view),
          newLocal: productRevision(options.owner, next),
          updated,
          sent: false,
        };
        writeFileAtomic(file, JSON.stringify(job));
      }
      const changed = () => ({ status: "blocked", code: "LISTING_CHANGED", operation });
      // Only an explicit retry can resend, with the original key and condition.
      // A receipt already reflected in the signed read is never sent again.
      if (!job.sent || (args.retry === true && view.state !== target)) {
        if (
          view.digest !== job.before ||
          view.state === target ||
          (local(view) !== job.oldLocal && (restoring || local(view) !== job.newLocal))
        )
          return changed();
        const next = nextRow(view.row, action, job.updated);
        if (productRevision(options.owner, next) !== job.newLocal) return changed();
        const restore = restoring ? view.restoration(next, view.category) : undefined;
        if (restore && restore.digest !== job.after) return changed();
        if (
          restoring &&
          (!options.operating() ||
            view.row.test ||
            Date.parse(view.row.valid_until) <= options.now().getTime() ||
            !view.slots?.enabled ||
            view.slots.used >= view.slots.total)
        )
          return { status: "blocked", code: "RESTORE_NOT_READY" };
        // Stop new quotes before withdrawal. Do not resume quotes until the
        // signed listing is found in the active store with exactly this digest.
        if (!restoring) {
          if (local(view) !== job.newLocal) save(options, view, next);
          paused = true;
        }
        job.sent = true;
        writeFileAtomic(file, JSON.stringify(job));
        try {
          if (restore) await restore.send(key);
          else await view.withdraw(key);
        } catch {
          /* A lost response is resolved solely by the signed self-list. */
        }
      }
      const checked = await options.read(sku, actor);
      if (
        !checked ||
        checked.scope !== job.scope ||
        checked.listingId !== job.listingId ||
        checked.hold ||
        checked.table.runtime_owner_id !== options.owner
      )
        return changed();
      if (checked.state !== target || checked.digest !== job.after) {
        return {
          status: "pending",
          code: "CHECK_ORIGINAL_LISTING",
          operation,
          ...summary(checked),
        };
      }
      if (restoring && local(checked) === job.oldLocal) {
        if (
          !options.operating() ||
          Date.parse(checked.row.valid_until) <= options.now().getTime() ||
          checked.row.test
        )
          return changed();
        const next = nextRow(checked.row, action, job.updated);
        if (productRevision(options.owner, next) !== job.newLocal) return changed();
        save(options, checked, next);
        checked.row = next;
      }
      if (local(checked) !== job.newLocal) return changed();
      if (!job.verified) {
        job.verified = true;
        writeFileAtomic(file, JSON.stringify(job));
      }
      return { status: "succeeded", action, replay: prior, operation, ...summary(checked) };
    } catch {
      return {
        status: "unknown",
        code: "CHECK_ORIGINAL_LISTING",
        operation,
        ...(paused ? { local_status: "paused" } : {}),
      };
    } finally {
      busy = false;
    }
  };
}
