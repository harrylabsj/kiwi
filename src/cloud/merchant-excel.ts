import { createHash } from "node:crypto";
import {
  planProductEdit,
  validEdit,
  type ProductEdit,
  planProductRenewal,
  validRenewal,
  type ProductRenewal,
  renewalDeadline,
  productRevision,
} from "./product-edit.js";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../fs/atomic-write.js";
import { canonicalize } from "../negotiation/jcs.js";
import type { TradePlatformRule } from "../handoff/trade-platform-rules.js";
import {
  convertTabularImport,
  publicationCsv,
  TABULAR_FIELDS,
  TABULAR_IMPORT_MAX_CELL_CHARS,
  type TabularField,
  type readPublicationSheet,
} from "./product-import-tabular.js";
import {
  commitProductTable,
  loadProductTableSnapshot,
  parseProductTable,
  productTableDigest,
  existingProductTitles,
  type CloudProductRecord,
  type CloudProductTable,
} from "./product-source.js";
import type {
  createFileListingPublicationService,
  FileListingReceiptItem,
} from "./file-listing-publication.js";

import { listSaved,planSaved,savedBatch,validQuery,validSelection,type Selection } from "./saved-products.js";

type Sheet = ReturnType<typeof readPublicationSheet>;
type Publisher = Pick<
  ReturnType<typeof createFileListingPublicationService>,
  | "listPublished"
  | "preview"
  | "commit"
  | "reconcile"
  | "recordLaunch"
  | "checkBuyer"
  | "checkBatch"
>;
interface ExcelOptions {
  merchantId: string;
  dataDir: string;
  productsFile: string;
  publication: Publisher;
  refreshRules: () => Promise<readonly TradePlatformRule[]>;
  operating: () => boolean;
  now?: () => Date;
}
type Action = {
  row: number;
  sku: string;
  category: string;
  action: "added" | "updated" | "unchanged";
};
export interface Journal {
  preparing?: string;
  batch?: string;
  operation: string;
  scope: string;
  target: string;
  privateOnly?: boolean;
  productRevision?: string;
  renewal?: { prior: string; at: string; valid_until: string; paused: boolean };
  rows: Action[];
  draft?: { id: string; digest: string };
  sent?: boolean;
  receipts?: FileListingReceiptItem[];
}
type Issue = { row?: number; field?: string; code: string };
const hash = (value: unknown) => createHash("sha256").update(canonicalize(value)).digest("hex");
// This lookup key covers exactly the columns already sent to this store. It
// deliberately excludes the raw file, source path and unmapped columns.
export function excelBatchDigest(sheet: Sheet, update: boolean) {
  return hash(["excel-receipt-v1", sheet.fields, sheet.rows, sheet.numbers, update]);
}
const allowed = new Set<TabularField>(
  TABULAR_FIELDS.map((f) => f.field).filter((f) => f !== "supply_note" && f !== "updated_at"),
);
const norm = (name: string) => name.trim().normalize("NFKC");

export function validSheet(x: unknown): x is Sheet {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const { fields, numbers, rows, ignored } = x as Sheet;
  return (
    Object.keys(x).every((k) => ["fields", "numbers", "rows", "ignored"].includes(k)) &&
    Array.isArray(fields) &&
    new Set(fields).size === fields.length &&
    fields.every((f) => allowed.has(f)) &&
    fields.includes("title") &&
    fields.includes("price") &&
    Number.isSafeInteger(ignored) &&
    ignored >= 0 &&
    ignored <= 64 &&
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.length <= 100 &&
    Array.isArray(numbers) &&
    numbers.length === rows.length &&
    numbers.every(
      (n, i) => Number.isSafeInteger(n) && n > (numbers[i - 1] ?? 0) && n <= 1_048_576,
    ) &&
    rows.every(
      (row) =>
        Array.isArray(row) &&
        row.length === fields.length &&
        row.every(
          (cell) =>
            typeof cell === "string" &&
            cell.length <= TABULAR_IMPORT_MAX_CELL_CHARS &&
            !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(cell),
        ),
    ) &&
    Buffer.byteLength(JSON.stringify(x)) <= 700_000
  );
}

/** Explicit SKU is required for an edit. Missing values do not clear saved facts.
 * Legacy file prices are major units; indexing a catalogue never exports those prices. */
export function planExcel(
  sheet: Sheet,
  table: CloudProductTable,
  owner: string,
  updates: boolean,
  rules: readonly TradePlatformRule[],
  now: Date,
): { errors: Issue[]; table?: CloudProductTable; rows: Action[] } {
  const errors: Issue[] = [];
  const existing = new Map(table.products.map((p) => [p.sku, p]));
  const byTitle = new Set(table.products.map((p) => norm(p.title)));
  const fileTitles = new Map<string, boolean>();
  const rows: Action[] = [];
  const seen = new Set<string>();
  const next = new Map(existing);
  for (const [index, cells] of sheet.rows.entries()) {
    const row = sheet.numbers[index]!;
    const fields: TabularField[] = [];
    const values: string[] = [];
    for (const [i, field] of sheet.fields.entries()) {
      const cell = cells[i]!.trim();
      if (cell) {
        fields.push(field);
        values.push(cell);
      }
    }
    const input = (key: TabularField) => values[fields.indexOf(key)];
    const add = (field: TabularField, value: string) => {
      if (!input(field)) {
        fields.push(field);
        values.push(value);
      }
    };
    const title = norm(input("title") ?? "");
    const sku =
      input("sku") ||
      "KW-" + createHash("sha256").update(title).digest("hex").slice(0, 16).toUpperCase();
    const old = existing.get(sku);
    const explicitSku = Boolean(input("sku"));
    if (fileTitles.has(title) && (!explicitSku || !fileTitles.get(title))) {
      errors.push({ row, code: "AMBIGUOUS_TITLE" });
      continue;
    }
    fileTitles.set(title, explicitSku);
    if (seen.has(sku)) {
      errors.push({ row, code: "DUPLICATE_SKU" });
      continue;
    }
    seen.add(sku);
    if (
      (!input("sku") && !old && byTitle.has(title)) ||
      (old && !input("sku") && norm(old.title) !== title)
    ) {
      errors.push({ row, code: "SKU_REQUIRED_FOR_UPDATE" });
      continue;
    }
    if (["__proto__", "prototype", "constructor"].includes(sku) || sku.length > 120) {
      errors.push({ row, code: "INVALID_SKU" });
      continue;
    }
    if (!title || !input("price")) {
      errors.push({ row, code: "TITLE_PRICE_REQUIRED" });
      continue;
    }
    const rawPrice = input("price")!;
    if (
      !/^(?:[¥￥]\s*)?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(rawPrice) ||
      (/[¥￥]/.test(rawPrice) &&
        !["CNY", "人民币", "元"].includes(input("currency") ?? old?.currency ?? "CNY"))
    ) {
      errors.push({ row, code: "AMBIGUOUS_PRICE" });
      continue;
    }
    if (
      ["moq", "stock"].some((key) => {
        const value = input(key as TabularField);
        return (
          value !== undefined && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        );
      })
    ) {
      errors.push({ row, code: "INVALID_QUANTITY" });
      continue;
    }
    add("sku", sku);
    add("category", old?.category || "未分类");
    if (old) {
      add("unit", old.unit);
      add("currency", old.currency);
      add("valid_until", old.valid_until);
    }
    const parsed = convertTabularImport(
      { kind: "csv", text: publicationCsv(fields, [values]) },
      { merchantId: owner, assisted: { existing: [] }, platformRules: rules, now: () => now },
    );
    const item = parsed.table?.products[0];
    if (!parsed.ok || !item) {
      errors.push(...parsed.errors.map((e) => ({ row, field: e.field, code: e.code })));
      continue;
    }
    if (
      item.test ||
      old?.test ||
      old?.status === "paused" ||
      item.status === "paused" ||
      Date.parse(item.valid_until) <= now.getTime()
    ) {
      errors.push({ row, code: "PRODUCT_NOT_READY" });
      continue;
    }
    const candidate: CloudProductRecord = { ...old, ...item };
    const same = old && hash(old) === hash({ ...candidate, updated_at: old.updated_at });
    if (old && !same && (!updates || !explicitSku)) {
      errors.push({ row, code: "UPDATE_REQUIRES_EXPLICIT_SKU_AND_INTENT" });
      continue;
    }
    if (!same) next.set(sku, candidate);
    rows.push({
      row,
      sku,
      category: item.category!,
      action: same ? "unchanged" : old ? "updated" : "added",
    });
  }
  if (errors.length) return { errors, rows: [] };
  const merged = rows.every((r) => r.action === "unchanged")
    ? table
    : parseProductTable(
        {
          ...table,
          generated_at: now.toISOString(),
          products: [...next.values()],
        },
        "excel",
        rules,
        existingProductTitles(() => table.products),
      );
  return { errors: [], rows, table: merged };
}

function response(job: Journal, replay: boolean) {
  const receipts = new Map(job.receipts?.map((r) => [r.sku, r]));
  const rows = job.rows.map(({ row, sku, action }) => {
    const receipt = receipts.get(sku);
    return {
      row,
      action,
      status: receipt?.status ?? "pending",
      ...(receipt?.code ? { code: receipt.code } : {}),
    };
  });
  const succeeded = rows.filter((r) => r.status === "succeeded").length;
  const failed = rows.filter((r) => r.status === "failed").length;
  return {
    operation: job.operation,
    replay,
    saved: true,
    status:
      succeeded === rows.length
        ? "succeeded"
        : failed === rows.length
          ? "failed"
          : succeeded
            ? "partial"
            : "pending",
    published: succeeded,
    failed,
    pending: rows.length - succeeded - failed,
    rows,
  };
}

/** One owner process per data directory. Serialize requests and persist a reference
 * to the exact signed draft before dispatch. Never blindly repeat a remote write. */
export function createExcelPublisher(options: ExcelOptions) {
  return createProductPublisher(options).publishExcel;
}

export function createProductPublisher(options: ExcelOptions) {
  const { publication, merchantId, productsFile } = options;
  // An unavailable search must never turn a saved publication into a failed
  // one. Keep the old first-row field for clients which predate per-row checks.
  async function checkedReceipt(job: Journal, actorId: string, replay: boolean) {
    const result = response(job, replay);
    if (!result.published || !job.draft || !publication.checkBatch) return result;
    const states = await publication
      .checkBatch(job.draft.id, job.draft.digest, actorId, !replay)
      .catch(() => undefined);
    const checked_at = (options.now?.() ?? new Date()).toISOString();
    const rows = result.rows.map((item, i) =>
      item.status === "succeeded"
        ? { ...item, visibility: states?.get(job.rows[i]!.sku) ?? "unknown" }
        : item,
    );
    const first = result.rows.findIndex((item) => item.status === "succeeded");
    const state = states?.get(job.rows[first]!.sku) ?? "unknown";
    return {
      ...result,
      rows,
      visibility_checked_at: checked_at,
      buyer_search: {
        row: job.rows[first]!.row,
        state: state === "changed" ? "unknown" : state,
        checked_at,
      },
    };
  }
  // Single-product editing and older adapters use the original single-row check.
  // Never generate an inquiry as a side effect of importing a workbook.
  async function finish(job: Journal, actorId: string, replay: boolean) {
    if (!job.productRevision && publication.checkBatch) return checkedReceipt(job, actorId, replay);
    const receipt = job.receipts?.find((item) => item.status === "succeeded");
    const item = job.rows.find((row) => row.sku === receipt?.sku);
    const outcome = {
      ...response(job, replay),
      ...(job.productRevision
        ? { revision: job.productRevision, sku: job.rows[0]?.sku, catalog_sync: "requested" }
        : {}),
    };
    if (!job.draft || !item || !publication.checkBuyer) return outcome;
    try {
      const check = await publication.checkBuyer(job.draft.id, item.sku, false, actorId);
      return {
        ...outcome,
        buyer_search: { row: item.row, state: check.search, checked_at: check.checked_at },
      };
    } catch {
      return { ...outcome, buyer_search: { row: item.row, state: "unknown" } };
    }
  }
  const lookupFile = (scope: string, batch: string) =>
    path.join(options.dataDir, "excel-publications", "receipts", hash([scope, batch]) + ".json");
  // The index is a pointer only. Always validate the original journal and its
  // scope. Reconcile may refresh receipt state but never write products or send a listing.
  async function inspectReceipt(
    args: Record<string, unknown>,
    actorId: string,
    retry?: { operation: string; retry_ref: string; rows: number[] },
  ): Promise<Record<string, unknown>> {
    const batch = args.batch;
    const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };
    if (
      (Object.keys(args).sort().join() !== "batch" &&
        (Object.keys(args).sort().join() !== "batch,verify_visibility" ||
          args.verify_visibility !== true ||
          retry !== undefined)) ||
      typeof batch !== "string" ||
      !/^[a-f0-9]{64}$/.test(batch)
    )
      return { status: "invalid", code: "INVALID_BATCH" };
    try {
      const live = await publication.listPublished(actorId, true, false);
      if (!live.scope_id || !live.catalog_merchant_id) return unknown;
      const index = lookupFile(live.scope_id, batch);
      if (!existsSync(index)) return unknown;
      const operation = JSON.parse(readFileSync(index, "utf8"));
      if (typeof operation !== "string" || !/^[a-f0-9]{64}$/.test(operation)) return unknown;
      const job = JSON.parse(
        readFileSync(path.join(options.dataDir, "excel-publications", operation + ".json"), "utf8"),
      ) as Journal;
      if (
        job.operation !== operation ||
        job.scope !== live.scope_id ||
        job.batch !== batch ||
        !job.sent ||
        !job.draft ||
        job.productRevision
      )
        return unknown;
      const state = await publication.reconcile(job.draft.id, job.draft.digest, actorId, true);
      if (
        !state.found ||
        state.draft?.scope_id !== live.scope_id ||
        state.draft.products_digest !== job.target ||
        state.draft.binding.merchant_id !== live.catalog_merchant_id ||
        state.receipts.length !== job.rows.length ||
        !job.rows.every((r) => state.receipts.some((item) => item.sku === r.sku))
      )
        return unknown;
      // A single damaged receipt must not undo a previously confirmed
      // success or convert an uncertain dispatch into a retryable rejection.
      const consistent =
        !job.receipts ||
        (job.receipts.length === job.rows.length &&
          new Set(job.receipts.map((r) => r.sku)).size === job.rows.length &&
          job.receipts.every((old) => {
            const found = state.receipts.find((r) => r.sku === old.sku);
            return (
              found &&
              (found.status === "succeeded" ||
                (old.status === "failed" && found.status === "failed" && found.code === old.code) ||
                (old.status === "pending" && found.status === "pending" && old.code === found.code))
            );
          }));
      if (!consistent) return unknown;
      const ref = state.retryRevision
        ? hash([
            "excel-retry-v1",
            job.scope,
            batch,
            operation,
            job.rows,
            job.draft,
            state.retryRevision,
          ])
        : undefined;
      const fresh = Date.parse(state.draft.expires_at) > (options.now?.() ?? new Date()).getTime();
      if (!retry) {
        const historical = { ...job, receipts: state.receipts };
        if (
          args.verify_visibility === true &&
          (job.rows.length !== state.draft.items.length ||
            job.rows.some(
              (r, i) =>
                r.sku !== state.draft!.items[i]?.sku ||
                !Number.isSafeInteger(r.row) ||
                r.row <= 0 ||
                (i > 0 && r.row <= job.rows[i - 1]!.row),
            ))
        )
          return unknown;
        const receipt =
          args.verify_visibility === true
            ? await checkedReceipt(historical, actorId, true)
            : response(historical, true);
        return { ...receipt, batch, historical: true, ...(ref && fresh ? { retry_ref: ref } : {}) };
      }
      const blocked = (code: string) => ({ status: "blocked", code });
      if (
        !fresh ||
        !state.retryRevision ||
        !ref ||
        ref !== retry.retry_ref ||
        operation !== retry.operation ||
        job.rows.length !== state.draft.items.length ||
        new Set(job.rows.map((r) => r.sku)).size !== job.rows.length ||
        job.rows.some(
          (r, i) =>
            r.sku !== state.draft!.items[i]?.sku ||
            !Number.isSafeInteger(r.row) ||
            r.row < 1 ||
            (i > 0 && r.row <= job.rows[i - 1]!.row),
        )
      )
        return blocked("REVIEW_CURRENT_BATCH");
      const skus = job.rows.filter((row) => retry.rows.includes(row.row)).map((r) => r.sku);
      if (
        skus.length !== retry.rows.length ||
        skus.some((sku) => !state.receipts.some((r) => r.sku === sku && r.status === "failed"))
      )
        return blocked("ONLY_FAILED_ROWS");
      if (
        skus.some((sku) =>
          live.results.some(
            (r) =>
              r.sku === sku &&
              (r.publication_state !== "ACTIVE" || r.governance_hold || r.republish_required),
          ),
        )
      )
        return blocked("LISTING_CONFLICT");
      const rules = await options.refreshRules();
      const snapshot = loadProductTableSnapshot(productsFile, merchantId, rules);
      if (
        !options.operating() ||
        snapshot.table?.merchant_id !== live.catalog_merchant_id ||
        snapshot.digest !== job.target
      )
        return blocked("REVIEW_CURRENT_BATCH");
      const file = path.join(options.dataDir, "excel-publications", operation + ".json");
      const original = hash(job);
      const check = () =>
        options.operating() &&
        hash(JSON.parse(readFileSync(file, "utf8"))) === original &&
        JSON.parse(readFileSync(index, "utf8")) === operation;
      if (!check()) return blocked("REVIEW_CURRENT_BATCH");
      const committed = await publication.commit(job.draft.id, job.draft.digest, actorId, {
        skus,
        revision: state.retryRevision,
        current: check,
      });
      if (!check()) return unknown;
      job.receipts = committed.results;
      writeFileAtomic(file, JSON.stringify(job));
      return { ...(await checkedReceipt(job, actorId, false)), batch, retried_rows: retry.rows };
    } catch {
      return unknown;
    }
  }
  const excelReceipt = (args: Record<string, unknown>, actorId: string) =>
    inspectReceipt(args, actorId);
  let busy = false;
  async function retryExcel(
    args: Record<string, unknown>,
    actorId: string,
  ): Promise<Record<string, unknown>> {
    const { batch, operation, retry_ref, rows } = args;
    const id = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    if (
      Object.keys(args).sort().join() !== "batch,operation,retry_ref,rows" ||
      !id(batch) ||
      !id(operation) ||
      !id(retry_ref) ||
      !Array.isArray(rows) ||
      !rows.length ||
      rows.length > 100 ||
      rows.some(
        (n, i) => !Number.isSafeInteger(n) || n <= 0 || n > 1048576 || (i > 0 && n <= rows[i - 1]),
      )
    )
      return { status: "invalid", code: "INVALID_RETRY" };
    if (busy) return { status: "busy", code: "PUBLISH_IN_PROGRESS" };
    if (!options.operating()) return { status: "blocked", code: "SHOP_PAUSED" };
    busy = true;
    try {
      return await inspectReceipt({ batch }, actorId, { operation, retry_ref, rows: [...rows] });
    } finally {
      busy = false;
    }
  }
  async function execute(
    args: Record<string, unknown>,
    actorId: string,
    edit?: ProductEdit | ProductRenewal,
    selected?: Selection[],
  ): Promise<Record<string, unknown>> {
    const sheet = args.sheet;
    if (
      !edit && !selected &&
      (Object.keys(args).some(
        (k) => !["sheet", "update_existing", "retry_failed", "first_batch"].includes(k),
      ) ||
        !validSheet(sheet) ||
        (args.first_batch !== undefined &&
          (args.first_batch !== true ||
            args.update_existing === true ||
            args.retry_failed === true)) ||
        (args.retry_failed !== undefined && typeof args.retry_failed !== "boolean") ||
        (args.update_existing !== undefined && typeof args.update_existing !== "boolean"))
    ) {
      return { status: "invalid", code: "INVALID_SHEET" };
    }
    if (busy) return { status: "busy", code: "PUBLISH_IN_PROGRESS" };
    busy = true;
    let saved = false;
    let checking = false;
    try {
      if (!options.operating()) return { status: "blocked", code: "SHOP_PAUSED" };
      const rules = await options.refreshRules();
      const live = await publication.listPublished(actorId, true, false, !!selected);
      if (!live.scope_id || !live.catalog_merchant_id || (selected && !live.reserved))
        return { status: "blocked", code: "STORE_NOT_VERIFIED" };
      const snapshot = () => loadProductTableSnapshot(productsFile, merchantId, rules);
      const current = snapshot();
      if (!current.table || current.table.merchant_id !== live.catalog_merchant_id) {
        return { status: "blocked", code: "STORE_NOT_VERIFIED" };
      }
      const renewal = edit && !("changes" in edit) ? edit : undefined;
      const operation = selected ? hash([live.scope_id,"saved-only-v1",selected]) : edit
        ? "changes" in edit
          ? hash([live.scope_id, "edit-v1", edit.sku, edit.expected_revision, edit.changes])
          : hash([live.scope_id, "renew-product-v1", edit])
        : hash([
            live.scope_id,
            (sheet as Sheet).fields,
            (sheet as Sheet).rows,
            (sheet as Sheet).numbers,
            args.update_existing === true,
          ]);
      const file = path.join(options.dataDir, "excel-publications", operation + ".json");
      const batch = selected ? savedBatch(selected) : edit
        ? undefined
        : excelBatchDigest(sheet as Sheet, args.update_existing === true);
      const persist = (job: Journal) => {
        if (batch) job.batch = batch;
        writeFileAtomic(file, JSON.stringify(job));
        if (batch && job.sent) {
          const index = lookupFile(job.scope, batch);
          if (!existsSync(index)) writeFileAtomic(index, JSON.stringify(operation));
        }
      };
      const remote = new Map(live.results.map((r) => [r.sku, r]));
      const active = (sku: string) => {
        const item = remote.get(sku);
        if (renewal) {
          const row = current.table?.products.find((p) => p.sku === sku);
          return (
            !!row &&
            !row.test &&
            !!item?.listing_id &&
            !item.governance_hold &&
            !item.republish_required &&
            live.results.filter((r) => r.sku === sku).length === 1 &&
            ((row.status === "active" && item.publication_state === "ACTIVE") ||
              (row.status === "paused" && item.publication_state === "WITHDRAWN"))
          );
        }
        return (
          !item ||
          (item.publication_state === "ACTIVE" && !item.governance_hold && !item.republish_required)
        );
      };
      if (edit && (!remote.has(edit.sku) || !active(edit.sku)))
        return { status: "blocked", code: "LISTING_NOT_ACTIVE" };
      const localResult = (job: Journal, replay: boolean) => ({
        status: "succeeded",
        sku: edit?.sku,
        revision: job.productRevision,
        operation,
        replay,
        saved: true,
        published: 0,
        catalog_sync: "not_needed",
        action: job.rows[0]?.action,
        ...(renewal ? { renewal: job.renewal } : {}),
      });
      let job: Journal;
      const prior = existsSync(file)
        ? (JSON.parse(readFileSync(file, "utf8")) as Journal)
        : undefined;
      // A crash before the table rename leaves only a prepare marker. An
      // explicit retry of the exact same input may plan against the original snapshot.
      const beforeRename =
        prior !== undefined &&
        prior.preparing === current.digest &&
        prior.scope === live.scope_id &&
        prior.operation === operation &&
        !prior.sent &&
        !prior.draft &&
        !prior.receipts;
      if (prior && !beforeRename) {
        job = prior;
        if (
          job.operation !== operation ||
          job.scope !== live.scope_id ||
          (selected && (job.batch!==batch || job.rows.length!==selected.length ||
            job.rows.some((r,i)=>r.sku!==selected[i]?.sku||r.row!==i+1))) ||
          !job.rows.every((r) => active(r.sku))
        ) {
          return { status: "blocked", code: "PUBLICATION_CHANGED" };
        }
        if (job.target !== current.digest) return { status: "blocked", code: "TABLE_CHANGED" };
        saved = true;
        if (renewal) {
          const row = current.table.products.find((r) => r.sku === renewal.sku);
          const info = job.renewal;
          if (
            !info ||
            !job.privateOnly ||
            !row ||
            job.sent ||
            job.draft ||
            job.rows.length !== 1 ||
            job.rows[0]?.sku !== renewal.sku ||
            job.productRevision !== productRevision(merchantId, row) ||
            info.paused !== (row.status === "paused") ||
            info.valid_until !== row.valid_until ||
            renewalDeadline(renewal, info.prior, info.at) !== row.valid_until
          )
            return { status: "unknown", code: "CHECK_ORIGINAL_PRODUCT" };
          if (job.preparing) {
            delete job.preparing;
            persist(job);
          }
          return localResult(job, true);
        }
        if (edit && job.privateOnly) return localResult(job, true);
        if (job.sent && job.draft) {
          checking = true;
          const result = await publication.reconcile(job.draft.id, job.draft.digest, actorId);
          if (
            !result.found ||
            job.receipts?.some((previous) => {
              const item = result.receipts.find((r) => r.sku === previous.sku);
              return (
                !item ||
                (previous.status === "succeeded" && item.status !== "succeeded") ||
                (previous.status === "pending" &&
                  previous.code === "PUBLISH_UNCERTAIN" &&
                  item.status !== "succeeded" &&
                  item.code !== "PUBLISH_UNCERTAIN") ||
                (previous.status === "failed" && item.status === "pending" && !item.code)
              );
            })
          )
            return { status: "unknown", saved, operation, code: "CHECK_ORIGINAL_RECEIPT" };
          job.receipts = result.receipts;
          persist(job);
          if (
            args.retry_failed === true &&
            result.draft &&
            result.receipts.some(
              (item) => item.status === "failed" || (item.status === "pending" && !item.code),
            )
          ) {
            if (
              Date.parse(result.draft.expires_at) <= Date.now() ||
              !options.operating() ||
              result.draft.products_digest !== current.digest ||
              result.draft.scope_id !== live.scope_id
            ) {
              return { status: "blocked", code: "REVIEW_CURRENT_BATCH", saved, operation };
            }
            // The signed publisher skips every success and unknown dispatch and only
            // reuses the original idempotency keys for unsent or definitively rejected items.
            job.receipts = (
              await publication.commit(job.draft.id, job.draft.digest, actorId)
            ).results;
            persist(job);
          }
          return await finish(job, actorId, true);
        }
      } else {
        if (args.retry_failed === true) return { status: "blocked", code: "NO_ORIGINAL_BATCH" };
        if (
          args.first_batch === true &&
          (current.table.products.length !== 0 ||
            live.results.some((item) => item.publication_state !== "WITHDRAWN"))
        )
          return { status: "blocked", code: "CHECK_EXISTING_PRODUCTS", saved: false };
        const now = options.now?.() ?? new Date();
        const renewed = renewal
          ? planProductRenewal(renewal, current.table, merchantId, now)
          : undefined;
        const plan =
          renewed ??
          (selected ? planSaved(selected,{table:current.table,scope:live.scope_id,
            known:new Set(remote.keys()),reserved:live.reserved!,now:now.getTime()}) :
          edit && "changes" in edit
            ? planProductEdit(edit, current.table, merchantId, now, remote.get(edit.sku)?.category)
            : planExcel(
                sheet as Sheet,
                current.table,
                merchantId,
                args.update_existing === true,
                rules,
                now,
              ));
        if ("code" in plan) return { status: "blocked", code: plan.code, saved: false };
        if (!plan.table)
          return {
            status: "invalid",
            errors: "errors" in plan ? plan.errors.slice(0, 100) : [],
            saved: false,
          };
        const blocked = plan.rows.filter(
          (r) => !active(r.sku) || (r.action === "added" && remote.has(r.sku)),
        );
        if (blocked.length)
          return { status: "blocked", code: "LISTING_CONFLICT", rows: blocked.map((r) => r.row) };
        const extra = plan.rows.filter((r) => !remote.has(r.sku)).length;
        if (!live.slots?.enabled || (extra > 0 && live.slots.used + extra > live.slots.total)) {
          return {
            status: "blocked",
            code: live.slots?.enabled ? "CAPACITY_EXCEEDED" : "CAPACITY_UNVERIFIED",
            required: extra,
          };
        }
        if (!options.operating()) return { status: "blocked", code: "SHOP_PAUSED" };
        const target = productTableDigest(plan.table);
        job = {
          operation,
          scope: live.scope_id,
          target,
          rows: plan.rows,
          ...(renewed?.renewal ? { renewal: renewed.renewal } : {}),
          ...("publish" in plan
            ? { privateOnly: !plan.publish, productRevision: plan.revision }
            : {}),
        };
        // No await between the snapshot and the atomic, tenant-checked commit.
        if (current.digest !== target) {
          // A cutover must see work interrupted between the local write and the
          // frozen publication draft, even if the process dies during the rename.
          job.preparing = current.digest;
          persist(job);
          commitProductTable(productsFile, merchantId, plan.table, rules);
          saved = true;
          if (snapshot().digest !== target)
            return { status: "unknown", code: "TABLE_WRITE_UNVERIFIED", operation };
          delete job.preparing;
          publication.recordLaunch?.("saved");
        }
        saved = true;
        if(!selected)persist(job);
        if (edit && job.privateOnly) return localResult(job, false);
      }
      if (renewal) return { status: "unknown", code: "CHECK_ORIGINAL_PRODUCT" };
      const draft = await publication.preview(
        job.rows.map(({ sku, category }) => ({ sku, category, ...(selected ? {create_only:true as const}:{}) })),
        actorId,
      );
      if (
        !options.operating() ||
        draft.scope_id !== job.scope ||
        (selected && (draft.items.length!==selected.length || draft.items.some((item,i)=>
          !item.create_only || item.sku!==selected[i]?.sku || item.category!==job.rows[i]?.category))) ||
        draft.products_digest !== job.target ||
        draft.binding.merchant_id !== live.catalog_merchant_id ||
        snapshot().digest !== job.target
      ) {
        return { status: "blocked", code: "STORE_CHANGED", saved, operation };
      }
      job.draft = { id: draft.draft_id, digest: draft.digest };
      delete job.preparing;
      job.sent = true;
      checking = true;
      persist(job);
      job.receipts = (await publication.commit(draft.draft_id, draft.digest, actorId)).results;
      persist(job);
      return await finish(job, actorId, false);
    } catch {
      return checking || saved
        ? { status: "unknown", saved, code: "CHECK_ORIGINAL_RECEIPT" }
        : { status: "blocked", code: "CHECK_STORE_AND_BINDING" };
    } finally {
      busy = false;
    }
  }
  return {
    excelReceipt,
    retryExcel,
    async savedProducts(query:Record<string,unknown>,actorId:string):Promise<Record<string,unknown>>{
      if(!actorId || !validQuery(query))return {status:"invalid",code:"INVALID_SAVED_QUERY"};
      try{
        const rules=await options.refreshRules();
        const live=await publication.listPublished(actorId,true,false,true);
        const {table}=loadProductTableSnapshot(productsFile,merchantId,rules);
        if(!live.scope_id||!live.catalog_merchant_id||!live.reserved||!table||table.merchant_id!==live.catalog_merchant_id)
          return {status:"blocked",code:"STORE_NOT_VERIFIED"};
        return listSaved(query,{table,scope:live.scope_id,known:new Set(live.results.map(r=>r.sku)),
          reserved:live.reserved,now:(options.now?.()??new Date()).getTime()});
      }catch{return {status:"unknown",code:"CHECK_PUBLICATION_HISTORY"};}
    },
    async publishSaved(args:Record<string,unknown>,actorId:string):Promise<Record<string,unknown>>{
      if(!actorId || Object.keys(args).join()!=="items" || !validSelection(args.items))
        return {status:"invalid",code:"INVALID_SAVED_SELECTION"};
      const items=args.items.map(item=>({...item}));
      const result=await execute({},actorId,undefined,items);
      return {...result,batch:savedBatch(items)};
    },
    publishExcel: (args: Record<string, unknown>, actorId: string) => execute(args, actorId),
    renewProduct: async (
      args: Record<string, unknown>,
      actorId: string,
    ): Promise<Record<string, unknown>> => {
      if (!validRenewal(args)) return { status: "invalid", code: "INVALID_RENEWAL" };
      return execute(args, actorId, args);
    },
    editProduct: async (
      args: Record<string, unknown>,
      actorId: string,
    ): Promise<Record<string, unknown>> => {
      if (!validEdit(args)) return { status: "invalid", code: "INVALID_EDIT" };
      return execute(args, actorId, args);
    },
  };
}
