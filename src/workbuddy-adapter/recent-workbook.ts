import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withAdapterStateLock } from "./write-lock.js";
import {
  lookupExcelReceipt,
  retryFailedRows,
  type SelectedStore,
  type BatchLookup,
} from "./publish-excel.js";

// This pointer locates the latest local dispatch attempt, not the last
// successful publication. A missing remote receipt must never cause a retry.
type Context = {
  dir: string;
  installation: string;
  issuer: string;
  current: () => boolean;
  secret: () => string;
  write: (path: string, value: unknown) => void;
};
export function recentWorkbook(ctx: Context, kind: "excel" | "product" | "saved" = "excel") {
  const file = join(ctx.dir, "recent-" + kind + ".enc");
  const key = () =>
    Buffer.from(hkdfSync("sha256", ctx.secret(), "kiwi-workbuddy", "recent-" + kind + "-v1", 32));
  const aad = Buffer.from(JSON.stringify([ctx.issuer, ctx.installation]));
  const valid = (v: BatchLookup) =>
    typeof v.batch === "string" &&
    /^[a-f0-9]{64}$/.test(v.batch) &&
    Number.isSafeInteger(v.ignored) &&
    v.ignored >= 0 &&
    Array.isArray(v.numbers) &&
    v.numbers.length > 0 &&
    v.numbers.length <= 100 &&
    v.numbers.every(
      (n, i) => Number.isSafeInteger(n) && n > 0 && n <= 1048576 && (!i || n > v.numbers[i - 1]!),
    );
  const ensure = () => {
    if (!/^(?:install|bound)_[a-f0-9]{64}$/.test(ctx.installation) || !ctx.current())
      throw Error("Changed installation");
  };
  function validKind(query: BatchLookup, sku?: unknown) {
    if (kind === "saved")
      return (
        Array.isArray(sku) &&
        sku.length === query.numbers.length &&
        sku.length <= 20 &&
        query.ignored === 0 &&
        new Set(sku).size === sku.length &&
        sku.every(
          (key, i) =>
            typeof key === "string" &&
            key.trim() === key &&
            key.length > 0 &&
            key.length <= 120 &&
            query.numbers[i] === i + 1,
        )
      );
    return kind === "excel"
      ? sku === undefined
      : typeof sku === "string" &&
          sku.length > 0 &&
          sku.length <= 120 &&
          query.numbers.length === 1 &&
          query.numbers[0] === 1 &&
          query.ignored === 0;
  }
  async function remember(
    query: BatchLookup, signal?: AbortSignal, sku?: string | string[], checkFile?: () => void,
  ) {
    await withAdapterStateLock(ctx.dir, () => {
      signal?.throwIfAborted();
      ensure();
      if (!valid(query) || !validKind(query, sku)) throw Error("Invalid batch");
      checkFile?.();
      const iv = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", key(), iv);
      cipher.setAAD(aad);
      const { batch, numbers, ignored } = query;
      const payload = JSON.stringify({
        batch,
        numbers,
        ignored,
        ...(sku === undefined ? {} : { sku }),
        attempted_at: new Date().toISOString(),
      });
      const data = Buffer.concat([cipher.update(payload, "utf8"), cipher.final()]);
      ctx.write(file, {
        v: 1,
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        data: data.toString("base64"),
      });
    });
  }
  async function access(
    store: SelectedStore,
    retry?: Record<string, unknown>,
    verifyVisibility = false,
  ): Promise<Record<string, unknown>> {
    const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };
    try {
      const { scope } = await store.ensureToken();
      if (!scope.includes("merchant:read") || !scope.includes("merchant:excel-publish"))
        return { status: "blocked", code: "EXCEL_AUTHORIZATION_REQUIRED" };
      const current = await withAdapterStateLock(ctx.dir, () => {
        ensure();
        if (!existsSync(file)) return;
        const stat = lstatSync(file);
        if (
          !stat.isFile() ||
          stat.size > (kind === "saved" ? 32768 : 8192) ||
          stat.nlink !== 1 ||
          stat.mode & 0o077
        )
          throw Error("Invalid history");
        const raw = readFileSync(file, "utf8");
        const envelope = JSON.parse(raw);
        if (envelope.v !== 1) throw Error("Unknown format");
        const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(envelope.iv, "base64"));
        decipher.setAAD(aad);
        decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
        const record = JSON.parse(
          Buffer.concat([
            decipher.update(Buffer.from(envelope.data, "base64")),
            decipher.final(),
          ]).toString("utf8"),
        );
        if (
          !valid(record) ||
          !validKind(record, record.sku) ||
          new Date(record.attempted_at).toISOString() !== record.attempted_at
        )
          throw Error("Invalid history");
        return {
          record: record as BatchLookup & { attempted_at: string; sku?: string | string[] },
          raw,
        };
      });
      if (!current)
        return {
          status: "unavailable",
          code:
            kind === "saved"
              ? "NO_SAVED_PUBLICATION"
              : kind === "product"
                ? "NO_LOCAL_PRODUCT_ATTEMPT"
                : "NO_LOCAL_EXCEL_ATTEMPT",
        };
      const keys = current.record.sku;
      if (kind === "saved" && retry) {
        const { skus, operation, retry_ref } = retry;
        if (
          !Array.isArray(keys) ||
          Object.keys(retry).sort().join() !== "operation,retry_ref,skus" ||
          !Array.isArray(skus) ||
          !skus.length ||
          new Set(skus).size !== skus.length ||
          !skus.every((sku) => keys.includes(sku))
        )
          return { status: "invalid", code: "INVALID_RETRY" };
        retry = {
          operation,
          retry_ref,
          rows: keys.flatMap((key, i) => (skus.includes(key) ? [i + 1] : [])),
        };
      }
      const result: Record<string, unknown> = retry
        ? await retryFailedRows(store, current.record, retry, () => {
            ensure();
            return readFileSync(file, "utf8") === current.raw;
          })
        : await lookupExcelReceipt(store, current.record, verifyVisibility);
      ensure();
      if ((verifyVisibility || kind !== "excel") && readFileSync(file, "utf8") !== current.raw)
        return { status: "blocked", code: "REVIEW_CURRENT_BATCH" };
      return {
        ...result,
        ...(kind === "saved" && Array.isArray(keys) && (result.historical || result.retried_rows)
          ? { saved_skus: keys }
          : {}),
        ...(kind === "product" && (result.historical || result.retried_rows)
          ? { sku: current.record.sku }
          : {}),
        attempted_at: current.record.attempted_at,
      };
    } catch {
      return unknown;
    }
  }
  return {
    remember,
    rememberExcel: (query: BatchLookup, signal?: AbortSignal, checkFile?: () => void) =>
      remember(query, signal, undefined, checkFile),
    lookup: (store: SelectedStore, verifyVisibility = false) =>
      access(store, undefined, verifyVisibility),
    retry: (store: SelectedStore, request: Record<string, unknown>) => access(store, request),
  };
}
