import { lstatSync, opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize, sha256Hex } from "../negotiation/jcs.js";
import type { FileListingPreview } from "./file-listing-publication.js";
import type { Journal } from "./merchant-excel.js";
import type { VisibilityOperation } from "./product-visibility.js";

const hash = /^[0-9a-f]{64}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const draftId = /^flp_[a-z0-9]+_[0-9a-f]{12}$/;
function check(value: unknown): asserts value {
  if (!value) throw Error("Publication history unavailable");
}
function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  check(stat.isDirectory() && !(stat.mode & 0o077));
  return true;
}
function read<T>(file: string): T {
  const stat = lstatSync(file);
  check(stat.isFile() && !(stat.mode & 0o077) && stat.size > 0 && stat.size <= 2 * 1024 * 1024);
  return JSON.parse(readFileSync(file, "utf8")) as T;
}
type Info = {
  kind: "excel" | "edit" | "listing" | "visibility";
  ref: string;
  uncertain: number;
  unsent: number;
  uncertain_rows?: number[];
  unsent_rows?: number[];
};
type Work = { preview?: boolean; job?: Journal; committing?: boolean; indexScope?: string };

// Releases through 0.12.48 keyed recent indices by the verified binding only.
// Newer owner-scoped operations append the actor ID to the exact same tuple.
export function listingScopeKey(binding: FileListingPreview["binding"], actorId?: string): string {
  const fields = [binding.merchant_id, binding.agent_id, binding.binding_id, binding.key_id, binding.runtime_origin];
  check(fields.every(value => typeof value === "string" && value.length > 0));
  if (actorId !== undefined) fields.push(actorId);
  return sha256Hex(JSON.stringify(fields));
}
type Receipt = {
  schema_version: string;
  draft_id: string;
  items: Record<string, { status: string; attempts: number; listing_id?: string; code?: string }>;
};
type Options = {
  dir: string;
  scope: string;
  now: number;
  tableDigest: string;
  draft: (id: string) => FileListingPreview;
};

/** Read the original per-item receipts, not a possibly stale summary from the
 * Excel journal. Never use directory order or just the most recent batch. */
export function inspectPublicationWork(input: Options) {
  check(typeof input.scope === "string" && !!input.scope);
  return scan(input);
}

/** A supervisor cannot authenticate a single actor or re-read Catalog while
 * the runtime is stopped. Inspect all scopes and expose only the hold reason.
 * Never use this offline result to authorize a read or settle a publication. */
export function checkPublicationRollback(dir: string, now = Date.now()): "clear" | "pending" | "unverified" {
  try {
    check(Number.isFinite(now) && lstatSync(dir).isDirectory());
    const result = scan({
      dir, now, scope: null, tableDigest: null,
      draft(id) {
        const draft = read<FileListingPreview & {kind: string}>(
          join(dir, "listing-publication", "drafts", id + ".json"),
        );
        const {digest: stored, ...snapshot} = draft;
        check(draft.kind === "file_listing_publication" && Array.isArray(draft.items) &&
          draft.items.every(item => typeof item.sku === "string" && !!item.sku) &&
          digest.test(draft.products_digest) && stored === "sha256:" + sha256Hex(canonicalize(snapshot)));
        return draft;
      },
    });
    return result.summary.status === "clear" ? "clear" : "pending";
  } catch {
    return "unverified";
  }
}

function scan(input: Options | (Omit<Options, "scope" | "tableDigest"> & {scope: null; tableDigest: null})) {
  const offline = input.scope === null;
  const matches = (scope: unknown) => offline ? typeof scope === "string" && hash.test(scope) : scope === input.scope;
  const excel = join(input.dir, "excel-publications");
  const root = join(input.dir, "listing-publication");
  const receipts = join(root, "receipts");
  const work = new Map<string, Work>();
  const outstanding = new Map<string, string>();
  const reserved = new Set<string>();
  const visibility: VisibilityOperation[] = [];
  const examples: Info[] = [];
  let pending_batches = 0,
    uncertain_items = 0,
    unsent_items = 0,
    open_previews = 0;
  let remaining = 20000;
  function files(path: string, fn: (name: string) => void) {
    if (!directory(path)) return;
    const handle = opendirSync(path);
    try {
      for (let next = handle.readSync(); next; next = handle.readSync()) {
        check(--remaining >= 0);
        fn(next.name);
      }
    } finally {
      handle.closeSync();
    }
  }
  function pending(item: Info) {
    pending_batches++;
    uncertain_items += item.uncertain;
    unsent_items += item.unsent;
    if (examples.length < 6) examples.push(item);
  }
  function include(id: string): Work {
    check(typeof id === "string" && draftId.test(id));
    let item = work.get(id);
    if (!item) {
      item = {};
      work.set(id, item);
    }
    return item;
  }
  files(excel, (name) => {
    if (name === "receipts") {
      const indices = join(excel, name);
      check(directory(indices));
      if (offline) files(indices, (entry) => {
        check(/^[0-9a-f]{64}\.json$/.test(entry));
        const original = read<string>(join(indices, entry));
        check(typeof original === "string" && hash.test(original));
        const job = read<Journal>(join(excel, original + ".json"));
        check(job.operation === original && matches(job.scope) && job.sent === true &&
          typeof job.batch === "string" && hash.test(job.batch) &&
          sha256Hex(canonicalize([job.scope, job.batch])) + ".json" === entry);
      });
      return;
    }
    check(/^[0-9a-f]{64}\.json$/.test(name));
    const job = read<Journal>(join(excel, name));
    check(
      job.operation === name.slice(0, -5) &&
        matches(job.scope) &&
        digest.test(job.target) &&
        (!job.preparing || digest.test(job.preparing)) &&
        Array.isArray(job.rows) &&
        job.rows.length > 0 &&
        job.rows.length <= 100,
    );
    check(
      job.rows.every(
        (r, i) =>
          Number.isSafeInteger(r.row) &&
          r.row > (job.rows[i - 1]?.row ?? 0) &&
          r.row <= 1048576 &&
          typeof r.sku === "string" &&
          !!r.sku,
      ) && new Set(job.rows.map((r) => r.sku)).size === job.rows.length,
    );
    if (job.privateOnly === true) {
      check(
        job.productRevision &&
          digest.test(job.productRevision) &&
          !job.sent &&
          !job.draft &&
          job.rows.length === 1,
      );
      if (job.preparing && job.target !== input.tableDigest)
        pending({ kind: "edit", ref: job.operation.slice(0, 12), uncertain: 0, unsent: 1 });
      return;
    }
    if (!job.draft) {
      check(!job.sent && !job.receipts);
      for (const row of job.rows) reserved.add(row.sku);
      pending({
        kind: job.productRevision ? "edit" : "excel",
        ref: job.operation.slice(0, 12),
        uncertain: 0,
        unsent: job.rows.length,
        ...(!job.productRevision
          ? { uncertain_rows: [], unsent_rows: job.rows.map((r) => r.row) }
          : {}),
      });
      return;
    }
    check(job.sent === true && digest.test(job.draft.digest));
    const item = include(job.draft.id);
    check(!item.job);
    item.job = job;
  });
  const receiptIds = new Set<string>();
  if (directory(root)) {
    files(receipts, (name) => {
      if (name.endsWith(".receipts.json")) {
        const id = name.slice(0, -".receipts.json".length);
        include(id);
        receiptIds.add(id);
      } else if (/^recent-[0-9a-f]{64}\.json(\.preview)?$/.test(name)) {
        const id = read<string>(join(receipts, name));
        const task = include(id);
        const indexScope = name.slice("recent-".length, "recent-".length + 64);
        check(task.indexScope === undefined || task.indexScope === indexScope);
        task.indexScope = indexScope;
        if (name.endsWith(".preview")) task.preview = true;
        else task.committing = true;
      } else if (!name.endsWith(".check")) throw Error("Incomplete receipt directory");
    });
  }
  // Before per-owner preview pointers, the only evidence of an open preview
  // was the frozen draft itself. Do not treat it as an attempted publication.
  if (directory(root))
    files(join(root, "drafts"), (name) => {
      check(name.endsWith(".json"));
      const id = name.slice(0, -5);
      check(draftId.test(id));
      if (!work.has(id)) include(id).preview = true;
    });
  if (work.size) check(directory(join(root, "drafts")));
  for (const [id, task] of work) {
    const draft = input.draft(id);
    const legacy = draft.scope_id === undefined && !task.job;
    // The live draft reader also verifies that all five fields belong to the
    // current store. An index cannot confer ownership or settle a publication.
    if (task.indexScope !== undefined)
      check(task.indexScope === (legacy ? listingScopeKey(draft.binding) : draft.scope_id));
    check(
      (legacy || matches(draft.scope_id)) &&
        draft.items.length &&
        draft.draft_id === id &&
        draft.schema_version === "0.1",
    );
    const job = task.job;
    const keys = new Set(draft.items.map((item) => item.sku));
    check(keys.size === draft.items.length);
    if (job)
      check(
        draft.scope_id === job.scope && job.draft?.digest === draft.digest &&
          job.target === draft.products_digest &&
          job.rows.length === keys.size &&
          job.rows.every((r) => keys.has(r.sku)),
      );
    if (!job && !task.committing && !receiptIds.has(id)) {
      check(task.preview && Number.isFinite(Date.parse(draft.expires_at)));
      // Without a live, verified table we cannot dismiss an unexpired
      // preview as stale. Waiting for expiry never settles dispatched rows.
      if (Date.parse(draft.expires_at) > input.now && (offline || draft.products_digest === input.tableDigest)) {
        open_previews++;
        for (const sku of keys) reserved.add(sku);
      }
      continue;
    }
    const receipt = receiptIds.has(id)
      ? read<Receipt>(join(receipts, id + ".receipts.json"))
      : undefined;
    if (receiptIds.has(id))
      check(
        receipt &&
          receipt.schema_version === draft.schema_version &&
          receipt.schema_version === "0.1" &&
          receipt.draft_id === id &&
          receipt.items &&
          typeof receipt.items === "object" &&
          !Array.isArray(receipt.items) &&
          Object.keys(receipt.items).every((sku) => keys.has(sku)),
      );
    const uncertain: number[] = [],
      unsent: number[] = [];
    for (const [index, item] of draft.items.entries()) {
      const row = job?.rows.find((r) => r.sku === item.sku)?.row ?? index + 1;
      const r =
        receipt && Object.hasOwn(receipt.items, item.sku) ? receipt.items[item.sku] : undefined;
      // A missing directory row is not evidence of a first listing when
      // an original success or an unresolved dispatch still exists locally.
      if (r?.status !== "failed") reserved.add(item.sku);
      const previous = job?.receipts?.find((prior) => prior.sku === item.sku);
      if (previous?.status === "succeeded") check(r?.status === "succeeded");
      if (!r) {
        check(!receipt || !Object.hasOwn(receipt.items, item.sku));
        check(!previous || (previous.status === "pending" && !previous.code));
        // Legacy commits did not persist a pre-dispatch marker. Missing rows
        // there cannot safely be classified as never sent.
        if (legacy) uncertain.push(row);
        else unsent.push(row);
        continue;
      }
      check(Number.isSafeInteger(r.attempts) && r.attempts >= 0);
      if (r.status === "pending") {
        check(r.attempts > 0 && r.code === "PUBLISH_UNCERTAIN");
        uncertain.push(row);
        outstanding.set(id, draft.digest);
      } else if (r.status === "succeeded")
        check(r.attempts > 0 && typeof r.listing_id === "string" && !!r.listing_id.trim());
      else check(r.status === "failed" && typeof r.code === "string" && !!r.code);
    }
    if (uncertain.length || unsent.length) {
      pending({
        kind: job ? (job.productRevision ? "edit" : "excel") : "listing",
        ref: (job?.operation ?? sha256Hex(id)).slice(0, 12),
        uncertain: uncertain.length,
        unsent: unsent.length,
        ...(job && !job.productRevision ? { uncertain_rows: uncertain, unsent_rows: unsent } : {}),
      });
    }
  }
  const operations = join(input.dir, "listing-operations");
  files(operations, (name) => {
    check(/^[0-9a-f]{64}\.json$/.test(name));
    const job = read<VisibilityOperation>(join(operations, name));
    check(
      job.operation === name.slice(0, -5) &&
        matches(job.scope) &&
        (job.action === "withdraw" || job.action === "restore") &&
        typeof job.sent === "boolean" &&
        hash.test(job.after) &&
        digest.test(job.newLocal) &&
        typeof job.listingId === "string" &&
        !!job.listingId,
    );
    if (job.verified === true && job.sent) return;
    visibility.push(job);
    pending({
      kind: "visibility",
      ref: job.operation.slice(0, 12),
      uncertain: job.sent ? 1 : 0,
      unsent: job.sent ? 0 : 1,
    });
  });
  return {
    outstanding,
    reserved,
    visibility,
    summary: {
      status: pending_batches || open_previews ? "pending" : "clear",
      pending_batches,
      uncertain_items,
      unsent_items,
      open_previews,
      examples,
    },
  };
}
