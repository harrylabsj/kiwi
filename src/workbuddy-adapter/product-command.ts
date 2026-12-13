import {
  EDIT_TOOL,
  validEdit,
  RENEW_TOOL,
  validRenewal,
  renewalDeadline,
} from "../cloud/product-edit.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

export async function readCommandInput(): Promise<Record<string, unknown> | undefined> {
  if (process.stdin.isTTY) return undefined;
  const data: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 65536) return undefined;
    data.push(bytes);
  }
  try {
    const value = JSON.parse(Buffer.concat(data).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "listTools" | "callTool">>;
};

async function expiringProducts(store: Store, input: Record<string, unknown>) {
  const days = input.expires_within_days;
  const cursor = input.cursor ?? "0";
  const limit=input.limit===undefined?20:input.limit;
  if (
    typeof days !== "number" ||
    !Number.isSafeInteger(days) ||
    days < 0 ||
    Date.now() + days * 86400000 > 253402300799999 ||
    typeof cursor !== "string" ||
    !/^(0|[1-9]\d{0,8})$/.test(cursor) ||
    input.cursor === null ||
    typeof limit!=="number"||!Number.isInteger(limit)||limit<1||limit>20||
    Object.keys(input).some((k) => k !== "expires_within_days" && k !== "cursor" && k!=="limit")
  )
    return { status: "invalid", code: "INVALID_PRODUCT_COMMAND" };
  const unknown = { status: "unknown", code: "PRODUCT_UNVERIFIED" };
  try {
    if (!(await store.ensureToken()).scope.includes("merchant:read"))
      return { status: "blocked", code: "PRODUCT_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const result = await client.callTool("kiwi_merchant_list_products", {
      expires_within_days: days,
      cursor,
      limit,
    });
    const page = result.structuredContent;
    const stamp = (v: unknown): v is string =>
      typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
    if (
      result.isError ||
      !page ||
      page.truncated ||
      page.source !== "file-product-table" ||
      page.expires_within_days !== days ||
      !stamp(page.observed_at) ||
      !Array.isArray(page.items) ||
      page.count !== page.items.length ||
      typeof page.total !== "number" ||
      !Number.isSafeInteger(page.total) ||
      page.total < Number(cursor) ||
      typeof page.expired_count !== "number" ||
      !Number.isSafeInteger(page.expired_count) ||
      page.expired_count < 0 ||
      page.expired_count > page.total ||
      (days === 0 && page.expired_count !== page.total) ||
      page.items.length !== Math.min(limit, page.total - Number(cursor)) ||
      page.next_cursor !==
        (Number(cursor) + page.items.length < page.total
          ? String(Number(cursor) + page.items.length)
          : null)
    )
      return unknown;
    const now = Date.parse(page.observed_at);
    const expired = page.expired_count;
    const seen = new Set<string>();
    const items = page.items.map((row, i) => {
      if (
        !row ||
        typeof row.sku !== "string" ||
        !row.sku ||
        seen.has(row.sku) ||
        typeof row.title !== "string" ||
        !stamp(row.valid_until) ||
        Date.parse(row.valid_until) > now + days * 86400000 ||
        row.expired !== (Date.parse(row.valid_until) <= now) ||
        row.expired !== (Number(cursor) + i < expired) ||
        typeof row.paused !== "boolean"
      )
        throw Error("Invalid expiry result");
      seen.add(row.sku);
      const { sku, title, valid_until, paused, expired: past } = row;
      return { sku, title, valid_until, paused, expired: past };
    });
    return {
      status: "succeeded",
      source:"file-product-table",count:items.length,
      observed_at: page.observed_at,
      expires_within_days: days,
      total: page.total,
      expired_count: expired,
      expiring_count: page.total - expired,
      items,
      next_cursor: page.next_cursor,
    };
  } catch {
    return unknown;
  }
}

export async function runProductCommand(
  store: Store,
  command: "product" | "edit-product" | "renew-product",
  input: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> {
  if (command === "product" && input && Object.hasOwn(input, "expires_within_days"))
    return expiringProducts(store, input);
  const edit = command === "edit-product";
  const renew = command === "renew-product";
  const byName =
    !edit &&
    !renew &&
    typeof input?.title === "string" &&
    Boolean(input.title.trim()) &&
    input.title.length <= 120;
  if (
    !input ||
    (!byName && (typeof input.sku !== "string" || !input.sku.trim() || input.sku.length > 120)) ||
    (edit ? !validEdit(input) : renew ? !validRenewal(input) : Object.keys(input).length !== 1)
  ) {
    return { status: "invalid", code: "INVALID_PRODUCT_COMMAND" };
  }
  let dispatched = false;
  const uncertain = { status: "unknown", code: "CHECK_ORIGINAL_PRODUCT" };
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || (edit && !scope.includes("merchant:product-edit"))) {
      return { status: "blocked", code: "PRODUCT_AUTHORIZATION_REQUIRED" };
    }
    if (renew && !scope.includes("merchant:product-renewal"))
      return { status: "blocked", code: "RENEWAL_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    let selected = input.sku;
    if (byName) {
      const response = await client.callTool("kiwi_merchant_list_products", {
        title: input.title,
        limit: 5,
      });
      const page = response.structuredContent;
      if (
        response.isError ||
        page?.source !== "file-product-table" ||
        page.matched_title !== input.title ||
        !Array.isArray(page.items) ||
        !Number.isSafeInteger(page.total) ||
        page.items.some(
          (p) =>
            typeof p?.sku !== "string" ||
            typeof p.title !== "string" ||
            p.title.trim().normalize("NFKC") !== String(input.title).trim().normalize("NFKC"),
        )
      ) {
        return { status: "blocked", code: "PRODUCT_UNVERIFIED" };
      }
      if (page.total !== 1 || page.items.length !== 1 || page.next_cursor !== null) {
        return {
          status: "blocked",
          code: page.total === 0 ? "PRODUCT_NOT_FOUND" : "CHOOSE_SKU",
          total: page.total,
          skus: page.items.slice(0, 5).map((p) => p.sku),
        };
      }
      selected = page.items[0].sku;
    }
    const read = async () => {
      const response = await client.callTool("kiwi_merchant_get_product", { sku: selected });
      const product = response.structuredContent?.product as Record<string, unknown> | undefined;
      if (
        response.isError ||
        response.structuredContent?.source !== "file-product-table" ||
        !product ||
        product.sku !== selected ||
        (byName &&
          String(product.title).trim().normalize("NFKC") !==
            String(input.title).trim().normalize("NFKC")) ||
        typeof product.revision !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(product.revision)
      )
        return undefined;
      const { sku, title, category, price, currency, unit, stock, valid_until, paused, revision } =
        product;
      return { sku, title, category, price, currency, unit, stock, valid_until, paused, revision };
    };
    if (!edit && !renew) {
      const product = await read();
      return product
        ? { status: "succeeded", product }
        : { status: "blocked", code: "PRODUCT_UNVERIFIED" };
    }
    const tool = renew ? RENEW_TOOL : EDIT_TOOL;
    if (!(await client.listTools()).some((t) => t.name === tool))
      return { status: "blocked", code: renew ? "RENEWAL_UNAVAILABLE" : "EDIT_UNAVAILABLE" };
    dispatched = true;
    const response = await client.callTool(tool, input);
    const result = response.structuredContent;
    if (response.isError || !result) return uncertain;
    if (result.status !== "succeeded") {
      if (
        !["blocked", "invalid", "failed", "pending", "busy", "unknown"].includes(
          String(result.status),
        )
      )
        return uncertain;
      return {
        status: result.status,
        saved: result.saved === true,
        code: result.code ?? "CHECK_ORIGINAL_PRODUCT",
        operation: result.operation,
      };
    }
    const product = await read();
    if (renew) {
      const info = result.renewal as Record<string, unknown> | undefined;
      if (
        !validRenewal(input) ||
        !product ||
        !info ||
        typeof info.prior !== "string" ||
        typeof info.at !== "string" ||
        typeof info.valid_until !== "string" ||
        typeof info.paused !== "boolean" ||
        info.paused !== product.paused ||
        result.saved !== true ||
        result.published !== 0 ||
        result.catalog_sync !== "not_needed" ||
        typeof result.replay !== "boolean" ||
        typeof result.operation !== "string" ||
        !/^[a-f0-9]{64}$/.test(result.operation) ||
        result.sku !== input.sku ||
        product.revision === input.expected_revision ||
        product.revision !== result.revision ||
        renewalDeadline(input, info.prior, info.at) !== product.valid_until ||
        info.valid_until !== product.valid_until
      )
        return uncertain;
      return {
        status: "succeeded",
        saved: true,
        replay: result.replay,
        operation: result.operation,
        sku: input.sku,
        previous_valid_until: info.prior,
        valid_until: info.valid_until,
        paused: info.paused,
        revision: product.revision,
        catalog_sync: "not_needed",
      };
    }
    if (
      !product ||
      result.saved !== true ||
      result.sku !== input.sku ||
      result.revision !== product.revision ||
      !validEdit(input) ||
      !Object.entries(input.changes).every(
        ([key, value]) =>
          product[key as keyof typeof product] === (key === "price" ? Number(value) : value),
      )
    )
      return uncertain;
    if (result.catalog_sync === "requested") {
      if (
        result.published !== 1 ||
        !Array.isArray(result.rows) ||
        result.rows.length !== 1 ||
        result.rows[0].status !== "succeeded"
      )
        return uncertain;
    } else if (result.catalog_sync !== "not_needed" || result.published !== 0) return uncertain;
    return {
      status: "succeeded",
      saved: true,
      replay: result.replay === true,
      product,
      operation: result.operation,
      catalog_sync: result.catalog_sync === "requested" ? "published" : "not_needed",
      buyer_search: result.buyer_search,
    };
  } catch {
    return dispatched ? uncertain : { status: "blocked", code: "CHECK_STORE_ACCESS" };
  }
}

export async function runListingCommand(
  store: Store,
  input?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const action = input?.action;
  if (
    !input ||
    typeof input.sku !== "string" ||
    !input.sku.trim() ||
    input.sku.length > 120 ||
    !["status", "withdraw", "restore"].includes(String(action)) ||
    typeof action !== "string" ||
    Object.keys(input).some((k) => !["action", "sku", "expected_revision", "retry"].includes(k)) ||
    (input.retry !== undefined && (typeof input.retry !== "boolean" || action === "status")) ||
    (action === "status"
      ? input.expected_revision !== undefined
      : typeof input.expected_revision !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(input.expected_revision))
  )
    return { status: "invalid", code: "INVALID_LISTING_COMMAND" };
  let dispatched = false;
  const unknown = { status: "unknown", code: "CHECK_ORIGINAL_LISTING" };
  try {
    const { scope } = await store.ensureToken();
    if (
      !scope.includes("merchant:read") ||
      (action !== "status" && !scope.includes("merchant:listing-manage"))
    ) {
      return { status: "blocked", code: "LISTING_AUTHORIZATION_REQUIRED" };
    }
    const client = await store.clientFor();
    const name =
      action === "status" ? "kiwi_merchant_listing_status" : "kiwi_merchant_change_listing";
    if (!(await client.listTools()).some((t) => t.name === name))
      return { status: "blocked", code: "LISTING_UNAVAILABLE" };
    dispatched = action !== "status";
    const result = await client.callTool(name, action === "status" ? { sku: input.sku } : input);
    const body = result.structuredContent;
    if (result.isError || !body) return unknown;
    if (
      body.status === "blocked" ||
      body.status === "pending" ||
      body.status === "unknown" ||
      body.status === "busy"
    ) {
      return {
        status: body.status,
        code: body.code,
        operation: body.operation,
        publication_state: body.publication_state,
        local_status: body.local_status,
        slots: body.slots,
      };
    }
    if (
      body.sku !== input.sku ||
      typeof body.revision !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(body.revision)
    )
      return unknown;
    if (
      action === "status"
        ? body.status !== "verified"
        : body.status !== "succeeded" ||
          body.action !== action ||
          body.governance_blocked !== false ||
          body.publication_state !== (action === "restore" ? "ACTIVE" : "WITHDRAWN") ||
          body.local_status !== (action === "restore" ? "active" : "paused")
    )
      return unknown;
    const {
      status,
      sku,
      revision,
      publication_state,
      local_status,
      governance_blocked,
      slots,
      replay,
      operation,
    } = body;
    return {
      status,
      sku,
      revision,
      publication_state,
      local_status,
      governance_blocked,
      slots,
      replay,
      operation,
    };
  } catch {
    return dispatched ? unknown : { status: "blocked", code: "CHECK_STORE_ACCESS" };
  }
}
