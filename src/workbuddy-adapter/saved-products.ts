import {
  SAVED_LIST,
  SAVED_PUBLISH,
  cursorPattern,
  savedBatch,
  savedStates,
  textValue,
  validQuery,
  validSelection,
} from "../cloud/saved-products.js";
import {
  projectReceipt,
  lookupExcelReceipt,
  type BatchLookup,
  type SelectedStore,
} from "./publish-excel.js";
import { EndpointUnverified } from "./recovery-proof.js";
import type { recentWorkbook } from "./recent-workbook.js";

type Data = Record<string, unknown>;
const invalid = { status: "invalid", code: "INVALID_SAVED_REQUEST" };
const unknown = { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" };

function project(body: Data, keys: string[]): Data {
  if (
    !Array.isArray(body.rows) ||
    body.rows.length !== keys.length ||
    !body.rows.every((r, i) => r?.row === i + 1 && r.action === "unchanged") ||
    !body.operation ||
    body.saved !== true
  )
    return unknown;
  const { saved_skus: _keys, rows, retried_rows, ...safe } = body;
  return {
    ...safe,
    items: rows.map(({ row: _position, action: _action, ...r }, i) => ({ sku: keys[i], ...r })),
    ...(Array.isArray(retried_rows) ? { retried_skus: retried_rows.map((n) => keys[n - 1]) } : {}),
  };
}
function previous(result: Data) {
  if (!Array.isArray(result.saved_skus)) return result;
  return project(result, result.saved_skus);
}

export async function runSavedProducts(
  input: Data | undefined,
  store: SelectedStore,
  history: ReturnType<typeof recentWorkbook>,
): Promise<Data> {
  if (!input) return invalid;
  const { action, ...args } = input;
  if (action === "receipt") {
    if (
      Object.keys(args).some((k) => k !== "visibility") ||
      (args.visibility !== undefined && typeof args.visibility !== "boolean")
    )
      return invalid;
    return previous(await history.lookup(store, args.visibility === true));
  }
  if (action === "retry") return previous(await history.retry(store, args));
  if (
    action === "list"
      ? !validQuery(args)
      : action !== "publish" || Object.keys(args).join() !== "items" || !validSelection(args.items)
  )
    return invalid;
  let sent: { query: BatchLookup; keys: string[] } | undefined;
  try {
    const { scope } = await store.ensureToken();
    if (
      !scope.includes("merchant:read") ||
      (action === "publish" && !scope.includes("merchant:excel-publish"))
    )
      return { status: "blocked", code: "PRODUCT_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const tools = new Set((await client.listTools()).map((t) => t.name));
    if (!tools.has(SAVED_LIST)) return { status: "blocked", code: "SAVED_PRODUCTS_UNAVAILABLE" };
    if (action === "list") {
      const result = await client.callTool(SAVED_LIST, args);
      const page = result.structuredContent;
      const uncertain = { status: "unknown", code: "CHECK_SAVED_PRODUCTS" };
      if (result.isError || !page || page.truncated) return uncertain;
      if (page.status === "blocked" && page.code === "LIST_CHANGED")
        return { status: "blocked", code: "LIST_CHANGED" };
      const { total, count, items, next_cursor } = page;
      const offset = Number(String(args.cursor ?? "0").split(".")[0]);
      if (
        page.status !== "verified" ||
        page.source !== "saved-products" ||
        !Array.isArray(items) ||
        items.length !== count ||
        typeof total !== "number" ||
        !Number.isSafeInteger(total) ||
        total < 0 ||
        count !== Math.min(20, total - offset) ||
        new Set(items.map((r) => r?.sku)).size !== count ||
        (total === offset + count
          ? next_cursor !== null
          : typeof next_cursor !== "string" ||
            !new RegExp(cursorPattern).test(next_cursor) ||
            !next_cursor.startsWith(offset + count + ".") ||
            (typeof args.cursor === "string" &&
              args.cursor.split(".")[1] !== next_cursor.split(".")[1])) ||
        !items.every(
          (row) =>
            row &&
            textValue(row.sku) &&
            textValue(row.title) &&
            (row.category === null || textValue(row.category)) &&
            savedStates.includes(row.state) &&
            (row.state !== "ready" || row.category !== null) &&
            typeof row.revision === "string" &&
            /^sha256:[0-9a-f]{64}$/.test(row.revision) &&
            (args.sku === undefined || row.sku === args.sku) &&
            (typeof args.title !== "string" ||
              row.title.normalize("NFKC") === args.title.normalize("NFKC")),
        )
      )
        return uncertain;
      return {
        status: "verified",
        total,
        count,
        next_cursor,
        items: items.map(({ sku, title, category, state, revision }) => ({
          sku,
          title,
          category,
          state,
          revision,
        })),
      };
    }
    if (!validSelection(args.items)) return invalid;
    if (!tools.has(SAVED_PUBLISH) || !tools.has("kiwi_merchant_excel_receipt"))
      return { status: "blocked", code: "SAVED_PRODUCTS_UNAVAILABLE" };
    const items = args.items
      .map((row) => ({ ...row }))
      .sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
    const keys = items.map((row) => row.sku);
    const query = { batch: savedBatch(items), numbers: items.map((_, i) => i + 1), ignored: 0 };
    const issue = await store.checkExcelOpening?.();
    if (issue) return { status: "blocked", code: issue };
    if (!store.verifyExcelDestination || !(await store.verifyExcelDestination()))
      throw new EndpointUnverified();
    await history.remember(query, undefined, keys);
    sent = { query, keys };
    const response = await client.callTool(SAVED_PUBLISH, { items });
    const body = response.structuredContent;
    if (!body || response.isError || body.truncated || body.batch !== query.batch) return unknown;
    if (["blocked", "invalid", "busy", "unknown"].includes(String(body.status))) {
      return projectReceipt(body, { numbers: query.numbers, ignored: 0, fields: [] });
    }
    return project(projectReceipt(body, { numbers: query.numbers, ignored: 0, fields: [] }), keys);
  } catch (error) {
    if (sent) {
      const recovered = await lookupExcelReceipt(store, sent.query, true);
      return recovered.historical === true ? project(recovered, sent.keys) : unknown;
    }
    return {
      status: "blocked",
      code:
        error instanceof EndpointUnverified ? "ORIGINAL_ENDPOINT_UNVERIFIED" : "CHECK_STORE_ACCESS",
    };
  }
}
