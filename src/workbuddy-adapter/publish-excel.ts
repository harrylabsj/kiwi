import { preserveOwnerFailure } from "./store-owner.js";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { extname, isAbsolute } from "node:path";
import {
  MissingPublicationColumns,
  readOpeningSheet,
  readPublicationSheet,
  readPublicationCsv,
  TabularImportError,
  TABULAR_IMPORT_MAX_BYTES,
} from "../cloud/product-import-tabular.js";
import { excelBatchDigest, planExcel, validSheet } from "../cloud/merchant-excel.js";
import { DEFAULT_TRADE_PLATFORM_RULES } from "../handoff/trade-platform-rules.js";
import { EndpointUnverified } from "./recovery-proof.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

export interface SelectedStore {
  rememberExcel?(query: BatchLookup, signal?: AbortSignal, checkFile?: () => void): Promise<void>;
  rememberProduct?(query: BatchLookup, sku: string): Promise<void>;
  checkExcelOpening?(): Promise<string | undefined>;
  verifyExcelDestination?(): Promise<boolean>;
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "callTool" | "listTools">>;
}

// The absolute file path stays on the desktop. The remote tool has no filesystem arguments.
function readWorkbookBytes(file: string) {
  if (!isAbsolute(file) || ![".xlsx", ".csv"].includes(extname(file).toLowerCase())) {
    throw new TabularImportError("EXPECTED_XLSX", "请指定一个本地 .xlsx 或 .csv 文件。");
  }
  return readSelectedFileBytes(file, TABULAR_IMPORT_MAX_BYTES);
}

export function readSelectedFileBytes(file:string, maxBytes:number) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes || before.size < 1) {
      throw new TabularImportError("LIMIT_BYTES", "请选择 4 MB 以内的商品表。");
    }
    const data = Buffer.alloc(before.size);
    let n = 0;
    while (n < data.length) {
      const count = readSync(fd, data, n, data.length - n, n);
      if (count === 0) throw new TabularImportError("FILE_CHANGED", "文件已更改，请重新选择。");
      n += count;
    }
    const after = fstatSync(fd);
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    ) {
      throw new TabularImportError("FILE_CHANGED", "文件已更改，请重新选择。");
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

function selectedSheet(file: string, bytes: Buffer, worksheet?: string) {
  return extname(file).toLowerCase() === ".csv"
    ? readPublicationCsv(bytes, worksheet)
    : readPublicationSheet(bytes, worksheet);
}

export function readSelectedWorkbook(file: string, worksheet?: string) {
  return selectedSheet(file, readWorkbookBytes(file), worksheet);
}

export function inspectOpeningWorkbook(file: string, worksheet?: string) {
  let digest: string | undefined;
  try {
    const data = readWorkbookBytes(file);
    digest = createHash("sha256").update(data).digest("hex");
    if (worksheet !== undefined && extname(file).toLowerCase() !== ".csv") {
      const { sheet, visibleSheet } = readOpeningSheet(data, worksheet);
      return { report: checkSheet(sheet), digest, visibleSheet };
    }
    const report = checkSheet(selectedSheet(file, data, worksheet));
    return { report, digest };
  } catch (error) {
    const report = fileError(error);
    return { report, digest: report.code === "WORKSHEET_REQUIRED" ? digest : undefined };
  }
}

function fileError(error: unknown) {
  return {
    local_only: true,
    uploaded: false,
    store_checked: false,
    status: "invalid",
    code: error instanceof TabularImportError ? error.code : "CHECK_FILE",
    ...(error instanceof MissingPublicationColumns ? { missing_fields: error.missing } : {}),
  };
}

/** Offline workbook checks. No store credentials, file names, values or raw headers in the report. */
export function checkSelectedWorkbook(file: string, worksheet?: string) {
  try {
    return checkSheet(readSelectedWorkbook(file, worksheet));
  } catch (error) {
    return fileError(error);
  }
}
export function offlinePlan(sheet: ReturnType<typeof readPublicationSheet>) {
  const now = new Date();
  return planExcel(
    sheet,
    {
      schema_version: "0.1.2",
      runtime_owner_id: "offline",
      source: "merchant_upload",
      generated_at: now.toISOString(),
      products: [],
    },
    "offline",
    false,
    DEFAULT_TRADE_PLATFORM_RULES,
    now,
  );
}

function checkSheet(sheet: ReturnType<typeof readPublicationSheet>) {
  const scope = { local_only: true, uploaded: false, store_checked: false };
  if (Buffer.byteLength(JSON.stringify(sheet)) > 700_000)
    return { ...scope, status: "invalid", code: "SHEET_SIZE", row_count: sheet.rows.length };
  if (!validSheet(sheet)) return { ...scope, status: "invalid", code: "INVALID_SHEET_OR_LIMIT" };
  const plan = offlinePlan(sheet);
  const stock = sheet.fields.indexOf("stock");
  const issues = new Map<number, string[]>();
  for (const issue of plan.errors) {
    if (!issue.row) return { ...scope, status: "invalid", code: issue.code };
    const codes = issues.get(issue.row) ?? [];
    codes.push(issue.code);
    issues.set(issue.row, codes);
  }
  return {
    ...scope,
    status: plan.errors.length ? "invalid" : "checked",
    rows: sheet.numbers.map((row, i) => {
      const value = stock < 0 ? "" : sheet.rows[i]![stock]!.trim();
      const inventory = !value
        ? "unspecified"
        : !/^\d+$/.test(value)
          ? "invalid"
          : Number(value) === 0
            ? "zero"
            : "positive";
      return { row, stock: inventory, errors: issues.get(row) ?? [] };
    }),
    ignored_columns: sheet.ignored,
    fields: sheet.fields,
  };
}

export type BatchLookup = { batch: string; numbers: number[]; ignored: number };
const lookupFor = (
  sheet: ReturnType<typeof readPublicationSheet>,
  update: boolean,
): BatchLookup => ({
  batch: excelBatchDigest(sheet, update),
  numbers: sheet.numbers,
  ignored: sheet.ignored,
});

// Receipt lookup has no path, row data, retry switch or publication fallback on the wire.
export async function lookupExcelReceipt(
  store: SelectedStore,
  source: BatchLookup | { file: string; update: boolean; worksheet?: string },
  verifyVisibility = false,
): Promise<Record<string, unknown>> {
  const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };
  try {
    const token = await store.ensureToken();
    if (!token.scope.includes("merchant:read") || !token.scope.includes("merchant:excel-publish"))
      return { status: "blocked", code: "EXCEL_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const name = "kiwi_merchant_excel_receipt";
    if (!(await client.listTools()).some((t) => t.name === name)) return unknown;
    const query =
      "file" in source
        ? lookupFor(readSelectedWorkbook(source.file, source.worksheet), source.update)
        : source;
    const result = await client.callTool(name, {
      batch: query.batch,
      ...(verifyVisibility ? { verify_visibility: true } : {}),
    });
    const body = result.structuredContent;
    if (
      result.isError ||
      !body ||
      body.truncated ||
      body.batch !== query.batch ||
      body.historical !== true ||
      body.replay !== true ||
      typeof body.operation !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.operation)
    )
      return unknown;
    const verified = projectReceipt(body, { ...query, fields: [] });
    if (verifyVisibility && Number(verified.published) > 0 && !verified.visibility_checked_at)
      return { ...unknown, code: "VISIBILITY_NOT_VERIFIED" };
    return verified.operation
      ? {
          ...verified,
          historical: true,
          ...(Number(verified.failed) > 0 &&
          typeof body.retry_ref === "string" &&
          /^[a-f0-9]{64}$/.test(body.retry_ref)
            ? { retry_ref: body.retry_ref }
            : {}),
        }
      : unknown;
  } catch (error) {
    preserveOwnerFailure(error);
    return unknown;
  }
}

export async function retryFailedRows(
  store: SelectedStore,
  query: BatchLookup,
  args: Record<string, unknown>,
  current: () => boolean,
) {
  const { operation, retry_ref, rows } = args;
  if (
    Object.keys(args).sort().join() !== "operation,retry_ref,rows" ||
    typeof operation !== "string" ||
    !/^[a-f0-9]{64}$/.test(operation) ||
    typeof retry_ref !== "string" ||
    !/^[a-f0-9]{64}$/.test(retry_ref) ||
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 100 ||
    rows.some((n, i) => !query.numbers.includes(n) || (i > 0 && n <= rows[i - 1]))
  )
    return { status: "invalid", code: "INVALID_RETRY" };
  const selected = [...rows];
  const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };
  let sent = false;
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || !scope.includes("merchant:excel-publish"))
      return { status: "blocked", code: "EXCEL_AUTHORIZATION_REQUIRED" };
    const issue = await store.checkExcelOpening?.();
    if (issue) return { status: "blocked", code: issue };
    const client = await store.clientFor();
    const name = "kiwi_merchant_retry_excel";
    if (!(await client.listTools()).some((tool) => tool.name === name))
      return { status: "blocked", code: "RETRY_NOT_AVAILABLE" };
    if (store.verifyExcelDestination && !(await store.verifyExcelDestination()))
      return { status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" };
    if (!current()) return { status: "blocked", code: "REVIEW_CURRENT_BATCH" };
    sent = true;
    const result = await client.callTool(name, {
      batch: query.batch,
      operation,
      retry_ref,
      rows: selected,
    });
    const body = result.structuredContent;
    if (result.isError || !body || body.truncated) return unknown;
    if (
      (body.status === "blocked" || body.status === "busy" || body.status === "invalid") &&
      typeof body.code === "string" &&
      [
        "REVIEW_CURRENT_BATCH",
        "ONLY_FAILED_ROWS",
        "INVALID_RETRY",
        "SHOP_PAUSED",
        "PUBLISH_IN_PROGRESS",
        "LISTING_CONFLICT",
      ].includes(body.code)
    )
      return { status: body.status, code: body.code };
    if (
      body.operation !== operation ||
      body.batch !== query.batch ||
      body.replay !== false ||
      JSON.stringify(body.retried_rows) !== JSON.stringify(selected)
    )
      return unknown;
    const verified = projectReceipt(body, { ...query, fields: [] });
    return verified.operation &&
      Array.isArray(verified.rows) &&
      verified.saved === true &&
      typeof verified.published === "number"
      ? { ...verified, retried_rows: selected }
      : unknown;
  } catch (error) {
    if (!sent) preserveOwnerFailure(error);
    if (!sent && error instanceof EndpointUnverified)
      return { status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" };
    return sent ? unknown : { status: "blocked", code: "REVIEW_CURRENT_BATCH" };
  }
}

export async function publishSelectedWorkbook(
  source: string | { file: string; worksheet?: string; expectedDigest?: string },
  updateExisting: boolean,
  store: SelectedStore,
  retryFailed = false,
  selection?: {
    digest: string;
    claim: (query: BatchLookup, checkFile: () => void) => Promise<boolean>;
    existing?: true;
    verifyOnClaim?: true;
  },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return publishPreparedSheet(
    () => {
      const { file, worksheet, expectedDigest } =
        typeof source === "string" ? { file: source } : source;
      let bytes: Buffer;
      try {
        bytes = readWorkbookBytes(file);
      } catch (error) {
        if (selection || expectedDigest !== undefined) return undefined;
        throw error;
      }
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (
        (selection && digest !== selection.digest) ||
        (expectedDigest !== undefined && digest !== expectedDigest)
      )
        return undefined;
      // Check after the last asynchronous owner / destination verification and
      // inside the local dispatch lock. Never parse or upload the replacement.
      const checkFile = () => {
        try {
          if (createHash("sha256").update(readWorkbookBytes(file)).digest("hex") === digest) return;
        } catch {
          // Removed, unreadable or no longer a regular workbook.
        }
        throw new TabularImportError("FILE_CHANGED", "文件已更改，请重新选择。");
      };
      return { sheet: selectedSheet(file, bytes, worksheet), checkFile };
    },
    updateExisting,
    store,
    retryFailed,
    selection,
    signal,
  );
}

// Share one authenticated, journaled publishing path. A chat item has no
// filesystem input, cannot request updates and never replaces Excel history.
export async function publishSingleRow(
  sheet: ReturnType<typeof readPublicationSheet>,
  sku: string,
  store: SelectedStore,
) {
  if (
    !store.rememberProduct ||
    !sku ||
    !validSheet(sheet) ||
    sheet.numbers.length !== 1 ||
    sheet.numbers[0] !== 1
  )
    return { status: "blocked", code: "INVALID_SINGLE_PRODUCT" };
  return publishPreparedSheet(() => ({ sheet }), false, store, false, undefined, undefined, sku);
}

async function publishPreparedSheet(
  read: () => { sheet: ReturnType<typeof readPublicationSheet>; checkFile?: () => void } | undefined,
  updateExisting: boolean,
  store: SelectedStore,
  retryFailed: boolean,
  selection?: Parameters<typeof publishSelectedWorkbook>[4],
  signal?: AbortSignal,
  singleSku?: string,
): Promise<Record<string, unknown>> {
  let sent = false;
  try {
    const token = await store.ensureToken();
    if (!token.scope.includes("merchant:excel-publish") || !token.scope.includes("merchant:read")) {
      return { status: "blocked", code: "EXCEL_AUTHORIZATION_REQUIRED" };
    }
    signal?.throwIfAborted();
    const issue = await store.checkExcelOpening?.();
    signal?.throwIfAborted();
    if (issue) return { status: "blocked", code: issue };
    const prepared = read();
    if (!prepared) return { status: "blocked", code: "FILE_CHANGED" };
    const { sheet, checkFile } = prepared;
    if (
      !sheet.rows.length ||
      sheet.rows.length > 100 ||
      Buffer.byteLength(JSON.stringify(sheet)) > 700_000
    )
      return { status: "invalid", code: "SHEET_SIZE", rows: sheet.rows.length };
    const client = await store.clientFor();
    const name = "kiwi_merchant_publish_excel";
    const tools = new Set((await client.listTools()).map((tool) => tool.name));
    if (
      !tools.has(name) ||
      (singleSku !== undefined &&
        (!tools.has("kiwi_merchant_get_product") || !tools.has("kiwi_merchant_excel_receipt")))
    )
      return { status: "blocked", code: "PUBLISH_NOT_AVAILABLE" };
    if (!updateExisting) {
      const checked = checkSheet(sheet);
      if (checked.status !== "checked") return checked;
    }
    // Claim the exact in-memory bytes only after authorization and tool discovery.
    signal?.throwIfAborted();
    // Combined recovery already re-reads the signed Catalog and proves the
    // endpoint inside its claim. Ordinary uploads need a fresh check here.
    if (
      !selection?.verifyOnClaim &&
      store.verifyExcelDestination &&
      !(await store.verifyExcelDestination())
    )
      return { status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" };
    signal?.throwIfAborted();
    const lookup = lookupFor(sheet, updateExisting);
    if (selection && (!checkFile || !(await selection.claim(lookup, checkFile))))
      return {
        status: "blocked",
        code: selection.existing ? "CHECK_ORIGINAL_STORE" : "SELECTION_NOT_ACTIVE",
      };
    if (singleSku !== undefined) await store.rememberProduct!(lookup, singleSku);
    else {
      // Only a first-batch claim writes the sent marker itself. For all
      // other workbooks the history entry is the dispatch boundary.
      let pending = selection && !selection.existing ? undefined : checkFile;
      const verify = () => {
        pending?.();
        pending = undefined;
      };
      await store.rememberExcel?.(lookup, signal, pending ? verify : undefined);
      // Older clients may not record a history entry.
      verify();
    }
    signal?.throwIfAborted();
    sent = true;
    const result = await client.callTool(name, {
      sheet,
      update_existing: updateExisting,
      ...(retryFailed ? { retry_failed: true } : {}),
      ...(selection && !selection.existing ? { first_batch: true } : {}),
    });
    const body = result.structuredContent;
    if (result.isError || !body || body.truncated || typeof body.status !== "string") {
      return { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };
    }
    return projectReceipt(body, sheet);
  } catch (error) {
    if (!sent) preserveOwnerFailure(error);
    if (!sent && error instanceof EndpointUnverified)
      return { status: "blocked", code: "ORIGINAL_ENDPOINT_UNVERIFIED" };
    if (!sent && signal?.aborted) return { status: "cancelled", uploaded: false };
    if (!sent && error instanceof TabularImportError)
      return { status: error.code === "FILE_CHANGED" ? "blocked" : "invalid", code: error.code };
    return sent
      ? { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" }
      : { status: "blocked", code: "CHECK_FILE_OR_AUTHORIZATION" };
  }
}

// Treat the remote reply as untrusted data. Only cache and surface reconciled
// row numbers, counts and public machine-readable states, never raw payloads.
export function projectReceipt(
  body: Record<string, unknown>,
  sheet: Pick<ReturnType<typeof readPublicationSheet>, "numbers" | "ignored" | "fields">,
): Record<string, unknown> {
  const invalid = { status: "unknown", code: "INVALID_PUBLICATION_RECEIPT" };
  const code = (v: unknown) =>
    typeof v === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(v) ? { code: v } : {};
  const operation =
    typeof body.operation === "string" && /^[0-9a-f]{64}$/.test(body.operation)
      ? { operation: body.operation }
      : {};
  const base = {
    ...operation,
    ignored_columns: sheet.ignored,
    ...(typeof body.saved === "boolean" ? { saved: body.saved } : {}),
    ...(typeof body.replay === "boolean" ? { replay: body.replay } : {}),
  };
  if (
    body.status === "invalid" ||
    body.status === "unknown" ||
    body.status === "busy" ||
    body.status === "blocked"
  ) {
    const issues = Array.isArray(body.errors)
      ? body.errors.slice(0, 100).map((e) => ({
          ...(sheet.numbers.includes(e?.row) ? { row: e.row } : {}),
          ...(sheet.fields.includes(e?.field) ? { field: e.field } : {}),
          ...code(e?.code),
        }))
      : undefined;
    return {
      ...base,
      status: body.status,
      ...code(body.code),
      ...(issues ? { errors: issues } : {}),
      ...(Array.isArray(body.rows)
        ? { rows: sheet.numbers.filter((n) => (body.rows as unknown[]).includes(n)) }
        : {}),
      ...(typeof body.required === "number" &&
      Number.isSafeInteger(body.required) &&
      body.required >= 0 &&
      body.required <= 100
        ? { required: body.required }
        : {}),
    };
  }
  if (
    body.saved !== true ||
    !Array.isArray(body.rows) ||
    body.rows.length !== sheet.numbers.length ||
    !body.rows.every(
      (r, i) =>
        r?.row === sheet.numbers[i] && ["succeeded", "failed", "pending"].includes(r.status),
    )
  )
    return invalid;
  const stamp = body.visibility_checked_at;
  const verifiedVisibility =
    typeof stamp === "string" &&
    Number.isFinite(Date.parse(stamp)) &&
    new Date(stamp).toISOString() === stamp &&
    body.rows.every((r) =>
      r.status === "succeeded"
        ? ["found", "not_found", "changed", "unknown"].includes(r.visibility)
        : r.visibility === undefined,
    );
  const rows = body.rows.map((r) => ({
    row: r.row,
    status: r.status,
    ...(verifiedVisibility && r.status === "succeeded" ? { visibility: r.visibility } : {}),
    ...code(r.code),
    ...(["added", "updated", "unchanged"].includes(r.action) ? { action: r.action } : {}),
  }));
  const published = rows.filter((r) => r.status === "succeeded").length;
  const failed = rows.filter((r) => r.status === "failed").length;
  const pending = rows.length - published - failed;
  const status =
    published === rows.length
      ? "succeeded"
      : failed === rows.length
        ? "failed"
        : published
          ? "partial"
          : "pending";
  if (
    body.status !== status ||
    body.published !== published ||
    (body.failed !== undefined && body.failed !== failed) ||
    (body.pending !== undefined && body.pending !== pending)
  )
    return invalid;
  const check = body.buyer_search as Record<string, unknown> | undefined;
  const search =
    check &&
    rows.some((r) => r.row === check.row && r.status === "succeeded") &&
    typeof check.state === "string" &&
    ["found", "not_found", "unknown"].includes(check.state)
      ? {
          buyer_search: {
            row: check.row,
            state: check.state,
            ...(typeof check.checked_at === "string" &&
            /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/.test(check.checked_at)
              ? { checked_at: check.checked_at }
              : {}),
          },
        }
      : {};
  // Project counts only from validated original rows. Do not accept a
  // contradictory first-row summary alongside a batch visibility result.
  if (verifiedVisibility && published > 0) {
    const first = rows.find((r) => r.status === "succeeded")!;
    const count = (state: string) => rows.filter((r) => r.visibility === state).length;
    return {
      ...base,
      status,
      published,
      failed,
      pending,
      rows,
      visibility_checked_at: stamp,
      visibility_counts: {
        found: count("found"),
        not_found: count("not_found"),
        changed: count("changed"),
        unknown: count("unknown"),
      },
      buyer_search: {
        row: first.row,
        state: first.visibility === "changed" ? "unknown" : first.visibility,
        checked_at: stamp,
      },
    };
  }
  return {
    ...base,
    status,
    published,
    failed,
    pending,
    rows,
    ...(stamp === undefined ? search : {}),
  };
}
