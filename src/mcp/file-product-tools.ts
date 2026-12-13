import type { MerchantAuthorization } from "../auth/merchant-authorization.js";
import { productRevision } from "../cloud/product-edit.js";
import type { CloudProductRecord } from "../cloud/product-source.js";
import { MerchantWorkbenchError } from "../merchant/workbench-service.js";

/** This optional capability belongs to file-backed stores only. */
export const STORE_STATUS_TOOL="kiwi_merchant_store_status";
export interface FileProductTools {
  merchantId: string;
  ownerPrincipalId: string;
  list: () => Promise<readonly CloudProductRecord[]>;
  boundInventory?: () => Promise<{
    rows: readonly CloudProductRecord[];
    bindingRef: string;
    declaration: "matches" | "different" | "unspecified";
  }>;
  observe?:ReturnType<typeof import("../merchant/chat-observation.js").createChatObservation>;
  privateFloor?:ReturnType<typeof import("../cloud/private-floor.js").createPrivateFloor>["chat"];
  storeNames?: ReturnType<typeof import("../cloud/store-names.js").createStoreNames>;
  promotions?: ReturnType<typeof import("../merchant/chat-promotions.js").createChatPromotions>["call"];
  buyerTrial?: ReturnType<typeof import("../cloud/buyer-trial.js").createBuyerTrial>;
  staffCheck?: (request: { sku: string; quantity: number }) =>
    ReturnType<typeof import("../http/merchant-management/staff-check.js").runStaffCheck>;
  status?: () => Promise<Record<string, unknown>>;
  migrationWeixin?:(grant:string,ticket:string)=>string|undefined;
  migrationCollection?:(grant:string,ticket:string)=>string|undefined;
  migrationPage?:(grant:string,cursor:string,count:number,total:number)=>string|undefined;
  verifyMigration?:(args:Record<string,unknown>,grant:string)=>Promise<Record<string,unknown>>;
  questions?:ReturnType<typeof import("./store-questions.js").createStoreQuestions>;
  autoQuote?:ReturnType<typeof import("../cloud/store-auto-quote.js").createAutoQuoteControl>;
  quoteTerms?:ReturnType<typeof import("../cloud/store-quote-terms.js").createStoreQuoteTerms>;
  channelState?:(channel:"alipay"|"weixin")=>string;
  publicInquiry?:ReturnType<typeof import("../merchant/public-inquiry.js").createPublicInquiryControl>;
  receptionControl?:ReturnType<typeof import("../merchant/chat-reception.js").createChatReception>;
  counterReview?:ReturnType<typeof import("../merchant/counter-review.js").createCounterReview>;
  bulk?: ReturnType<typeof import("../cloud/store-bulk.js").createStoreBulk>;
  pricing?: ReturnType<typeof import("../cloud/store-pricing.js").createStorePricing>;
  visibility?: ReturnType<typeof import("../cloud/product-visibility.js").createVisibilityController>;
  renewProduct?: ReturnType<typeof import("../cloud/merchant-excel.js").createProductPublisher>["renewProduct"];
  editProduct?: (
    args: Record<string, unknown>,
    actorId: string,
  ) => Promise<Record<string, unknown>>;
  reviewPublications?:(actor:string,reconcile:boolean)=>Promise<Record<string,unknown>>;
  savedProducts?:ReturnType<typeof import("../cloud/merchant-excel.js").createProductPublisher>["savedProducts"];
  publishSaved?:ReturnType<typeof import("../cloud/merchant-excel.js").createProductPublisher>["publishSaved"];
  retryExcel?:ReturnType<typeof import("../cloud/merchant-excel.js").createProductPublisher>["retryExcel"];
  excelReceipt?:ReturnType<typeof import("../cloud/merchant-excel.js").createProductPublisher>["excelReceipt"];
  publishExcel?: (
    args: Record<string, unknown>,
    actorId: string,
  ) => Promise<Record<string, unknown>>;
}

// These commands address a separate commerce backend. Never let a file-backed
// store report a successful edit to a different catalogue.
export const EXTERNAL_PRODUCT_WRITES = new Set([
  "kiwi_merchant_prepare_product_change",
  "kiwi_merchant_prepare_product_create",
  "kiwi_merchant_prepare_inventory_update",
  "kiwi_merchant_prepare_listing_change",
  "kiwi_merchant_prepare_products_import",
  "kiwi_merchant_prepare_products_withdraw",
]);

export function requireFileOwner(
  authority: Pick<FileProductTools, "merchantId" | "ownerPrincipalId">,
  actor: MerchantAuthorization | undefined,
): MerchantAuthorization {
  if (
    !actor ||
    !actor.scopes.includes("merchant:read") ||
    actor.merchant_id !== authority.merchantId ||
    actor.principal_id !== authority.ownerPrincipalId
  ) {
    throw new MerchantWorkbenchError("auth", "请用本店店主身份授权读取数据。");
  }
  return actor;
}

export function projectFileProduct(merchantId:string,row:CloudProductRecord){
  return {
    sku: row.sku,
    title: row.title,
    merchant_id: merchantId,
    price: row.price,
    currency: row.currency,
    unit: row.unit,
    price_unit: "major",
    stock: row.stock ?? null,
    paused: row.status === "paused",
    valid_until: row.valid_until,
    ...(row.category ? { category: row.category } : {}),
  };
}

export async function readFileProducts(
  authority: FileProductTools,
  actor: MerchantAuthorization | undefined,
  action: "list" | "get" | "inventory",
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  requireFileOwner(authority, actor);
  const allowed =
    action === "list"
      ? ["cursor", "limit", "title","expires_within_days"]
      : action === "get"
        ? ["sku", "merchant_id"]
        : ["sku", "verify_store"];
  if (
    Object.keys(args).some((key) => !allowed.includes(key)) ||
    (args.merchant_id !== undefined && args.merchant_id !== authority.merchantId)
  ) {
    throw new MerchantWorkbenchError("validation", "查询范围须属于当前店铺。");
  }
  const cursor = args.cursor ?? "0";
  const limit = args.limit ?? 20;
  if (
    typeof cursor !== "string" ||
    !/^(0|[1-9]\d{0,8})$/.test(cursor) ||
    typeof limit !== "number" ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20
  ) {
    throw new MerchantWorkbenchError("validation", "商品分页参数无效。");
  }
  let rows: readonly CloudProductRecord[];
  let bound: Awaited<ReturnType<NonNullable<FileProductTools["boundInventory"]>>> | undefined;
  if (Object.hasOwn(args, "verify_store") && (args.verify_store !== true || !authority.boundInventory))
    throw new MerchantWorkbenchError("unavailable", "暂时无法核实原店库存。");
  try {
    if (args.verify_store === true) {
      bound = await authority.boundInventory!();
      rows = bound.rows;
    } else rows = await authority.list();
  } catch {
    throw new MerchantWorkbenchError("unavailable", "暂时无法核实本店商品表，请稍后重试。");
  }
  const source = "file-product-table";
  const project = (row:CloudProductRecord)=>projectFileProduct(authority.merchantId,row);
  if (action === "list") {
    if (Object.hasOwn(args, "expires_within_days")) {
      const days = args.expires_within_days;
      const at = Date.now();
      if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 0 ||
          at + days * 86400000 > 253402300799999 || Object.hasOwn(args, "title"))
        throw new MerchantWorkbenchError("validation", "请指定非负整数天数，不能同时筛选商品名称。");
      const end = at + days * 86400000;
      const due = rows.filter((r) => !r.test && Date.parse(r.valid_until) <= end)
        .sort((a, b) => Date.parse(a.valid_until) - Date.parse(b.valid_until) ||
          (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
      const offset = Number(cursor);
      const items = due.slice(offset, offset + limit).map((r) => ({
        sku: r.sku, title: r.title, paused: r.status === "paused",
        valid_until: new Date(r.valid_until).toISOString(), expired: Date.parse(r.valid_until) <= at,
      }));
      return {
        source, expires_within_days: days, observed_at: new Date(at).toISOString(),
        expired_count: due.filter((r) => Date.parse(r.valid_until) <= at).length,
        total: due.length, items, count: items.length,
        next_cursor: offset + items.length < due.length ? String(offset + items.length) : null,
      };
    }
    if (args.title !== undefined) {
      if (typeof args.title !== "string" || !args.title.trim() || args.title.length > 120) {
        throw new MerchantWorkbenchError("validation", "请提供完整的商品名称。");
      }
      const title = args.title.trim().normalize("NFKC");
      rows = rows.filter((row) => row.title.trim().normalize("NFKC") === title);
    }
    const offset = Number(cursor);
    const items = rows.slice(offset, offset + limit).map(project);
    return {
      source,
      count: items.length,
      total: rows.length,
      ...(typeof args.title === "string" ? { matched_title: args.title } : {}),
      items,
      next_cursor: offset + items.length < rows.length ? String(offset + items.length) : null,
    };
  }
  if (typeof args.sku !== "string" || !args.sku.trim()) {
    throw new MerchantWorkbenchError("validation", "请提供商品编号。");
  }
  const matches = rows.filter((row) => row.sku === args.sku);
  if (matches.length > 1) throw new MerchantWorkbenchError("unavailable", "商品编号不唯一，请核对原表。");
  const record = matches[0];
  if (!record) throw new MerchantWorkbenchError("not_found", "本店没有该编号的商品。");
  if (action === "inventory") {
    if (bound && record.test) throw new MerchantWorkbenchError("unavailable", "请核对本店正式商品。");
    return {
      source,
      ...(bound ? {binding_ref: bound.bindingRef, source_declaration: bound.declaration} : {}),
      snapshot: {
        ...(bound ? {
          revision: productRevision(authority.merchantId, record),
          updated_at: new Date(record.updated_at).toISOString(),
          valid_until: new Date(record.valid_until).toISOString(),
          paused: record.status === "paused",
        } : {}),
        sku: record.sku,
        unit: record.unit,
        stock: record.stock ?? null,
        observed_at: new Date().toISOString(),
      },
    };
  }
  return {
    source,
    product: { ...project(record), revision: productRevision(authority.merchantId, record) },
  };
}
