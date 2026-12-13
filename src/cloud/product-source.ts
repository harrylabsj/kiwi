/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 文件式商品源（设计 v0.1.2 §10.1「商家上传商品表并在页面确认」路径）。
 *
 * 云端首版允许两种商品来源：可从云端安全访问的 shopping-cli 服务，或商家
 * 上传的商品表。本模块实现后者：读一份受校验的 JSON 商品表。
 *
 * 硬规则（与设计 §10.1 一致）：
 *   - 只读公开字段（SKU/名称/币种/计价单位/单价/起订量/供货说明/时间戳/有效期/状态）；
 *     **底价、成本、自动折扣边界不在商品表里**——它们属于商家私密策略（profile）；
 *   - 商品表按实际内容热加载：商家更新即生效，无需重启；
 *   - 过期（valid_until 已过）、暂停（paused）、查无此 SKU、表不可读 → 一律抛错，
 *     由 merchant handler 走 fail-closed decline；**绝不回退演示价**；
 *   - merchant_id 是租户边界：表内商家与运行实例不一致即拒绝加载。
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MerchantProductSource } from "../a2a/server/merchant-handler.js";
import { PUBLIC_PRODUCT_FIELDS, type PublicProductField } from "../commerce/data-source.js";
import {
  buildMarketplaceProductLink,
  MarketplaceProductLinkError,
  parseMarketplaceProductFields,
  type MarketplaceTradePlatform,
} from "../handoff/marketplace-product-link.js";
import type { TradePlatformRule } from "../handoff/trade-platform-rules.js";

/** 商品表 schema 版本（与交接包控制面同版）。 */
export const PRODUCT_TABLE_SCHEMA_VERSION = "0.1.2";

export interface CloudProductRecord {
  sku: string;
  /** Workbench category retained locally for explicit gateway publication. */
  category?: string;
  /** 公开名称。 */
  title: string;
  currency: string;
  /** 计价单位（piece/box/kg…）。 */
  unit: string;
  /** 单价（major units，元），两位小数精度。 */
  price: number;
  /** 起订量。 */
  moq?: number;
  /** 公开供货说明。 */
  supply_note?: string;
  /** 商家拟公开的问答资料；仅在显式确认 listing 发布后对买家可用。 */
  public_details?: Partial<Record<Exclude<PublicProductField, "title">, string>>;
  /** 本机导入赋予的问答资料修订，不能用上传方提供的值。 */
  public_details_revision?: string;
  /** 数据时间戳（ISO）。 */
  updated_at: string;
  /** 有效期（ISO）：过期后停止自动报价。 */
  valid_until: string;
  status: "active" | "paused";
  /** 库存（可选；未知即不写，不猜）。 */
  stock?: number;
  /** 测试商品显式标记（设计 §5.1：测试商品必须明确标记）。 */
  test?: boolean;
  /** Optional public product trade entry; both fields must be provided together. */
  trade_platform?: MarketplaceTradePlatform;
  /** Decimal ID stays a string, including values beyond Number.MAX_SAFE_INTEGER. */
  platform_product_id?: string;
}

export interface CloudProductTable {
  schema_version: string;
  /** Catalog-confirmed merchant id; omitted until an authorized binding exists. */
  merchant_id?: string;
  /** Local runtime tenant id; never used as a Catalog merchant id. */
  runtime_owner_id?: string;
  /** 来源标记：商家上传 / 测试夹具。 */
  source: "merchant_upload" | "test_fixture";
  generated_at: string;
  products: CloudProductRecord[];
}

/** Seed an empty persistent production table once; never reset merchant data on redeploy. */
export function ensureInitialEmptyProductTable(file: string, runtimeOwnerId: string): void {
  if (existsSync(file)) return;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const emptyTable: CloudProductTable = {
    schema_version: PRODUCT_TABLE_SCHEMA_VERSION,
    runtime_owner_id: runtimeOwnerId,
    source: "merchant_upload",
    generated_at: new Date().toISOString(),
    products: [],
  };
  try {
    writeFileSync(file, `${JSON.stringify(emptyTable, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") throw error;
  }
}

export class ProductTableError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProductTableError";
    this.code = code;
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", `商品表字段 ${field} 必须是非空字符串`);
  }
  return value;
}

function requireIso(value: unknown, field: string): string {
  const text = requireString(value, field);
  if (Number.isNaN(Date.parse(text))) {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", `商品表字段 ${field} 不是合法时间：${text}`);
  }
  return text;
}

function parsePublicDetails(value: unknown, field: string): NonNullable<CloudProductRecord["public_details"]> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", `${field} 必须是公开问答字段对象`);
  }
  const result: NonNullable<CloudProductRecord["public_details"]> = {};
  for (const [key, raw] of Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) {
    const publicField = PUBLIC_PRODUCT_FIELDS.find((name) => name === key);
    if (publicField === undefined || publicField === "title" || typeof raw !== "string" || !raw.trim() || raw.length > 360 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw)) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `${field} 只允许公开问答字段，每项须为不超过 360 字的单行非空文本`);
    }
    result[publicField] = raw.trim();
  }
  return result;
}

/** 读取存量表时保留原名。字段结构、单行文本和交易平台规则仍逐行核对。 */
function parseStoredProductTable(
  value: unknown,
  source: string,
  platformRules?: readonly TradePlatformRule[],
): CloudProductTable {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", `商品表必须是 JSON 对象：${source}`);
  }
  const table = value as Record<string, unknown>;
  const productsRaw = table["products"];
  if (!Array.isArray(productsRaw)) {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", `商品表 products 必须是数组：${source}`);
  }
  const products: CloudProductRecord[] = productsRaw.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}] 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    const status = record["status"];
    if (status !== "active" && status !== "paused") {
      throw new ProductTableError(
        "PRODUCT_TABLE_INVALID",
        `products[${index}].status 必须是 active|paused（收到 ${String(status)}）`,
      );
    }
    const price = record["price"];
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0) {
      throw new ProductTableError(
        "PRODUCT_TABLE_INVALID",
        `products[${index}].price 必须是非负数（收到 ${String(price)}）`,
      );
    }
    const moq = record["moq"];
    if (moq !== undefined && (typeof moq !== "number" || !Number.isInteger(moq) || moq <= 0)) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}].moq 必须是正整数`);
    }
    const stock = record["stock"];
    if (
      stock !== undefined &&
      (typeof stock !== "number" || !Number.isSafeInteger(stock) || stock < 0)
    ) {
      throw new ProductTableError(
        "PRODUCT_TABLE_INVALID",
        `products[${index}].stock 必须是非负整数`,
      );
    }
    let tradeFields;
    try {
      tradeFields = parseMarketplaceProductFields(
        {
          trade_platform: record["trade_platform"],
          platform_product_id: record["platform_product_id"],
          platform_product_url: record["platform_product_url"],
        },
        platformRules,
      );
    } catch (error) {
      if (error instanceof MarketplaceProductLinkError) {
        throw new ProductTableError(
          "PRODUCT_TABLE_INVALID",
          `products[${index}].${error.field}：${error.message}`,
        );
      }
      throw error;
    }
    if (record["category"] !== undefined && (typeof record["category"] !== "string" || record["category"].length > 120 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(record["category"]))) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}].category 须为不超过120字的单行类目`);
    }
    const details = Object.hasOwn(record, "public_details")
      ? parsePublicDetails(record["public_details"], `products[${index}].public_details`) : undefined;
    const detailsRevision = record["public_details_revision"];
    if (detailsRevision !== undefined && (details === undefined || typeof detailsRevision !== "string" || !/^sha256:[a-f0-9]{64}$/.test(detailsRevision))) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}].public_details_revision 不是合法的问答资料修订`);
    }
    const title = requireString(record["title"], `products[${index}].title`);
    if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title)) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}].title 须为单行名称`);
    }
    if (record["supply_note"] !== undefined && (typeof record["supply_note"] !== "string" || record["supply_note"].length > 360)) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}].supply_note 须为不超过360字的供货说明`);
    }
    return {
      sku: requireString(record["sku"], `products[${index}].sku`),
      title,
      ...(typeof record["category"] === "string" ? { category: record["category"].trim() } : {}),
      currency: requireString(record["currency"], `products[${index}].currency`),
      unit: requireString(record["unit"], `products[${index}].unit`),
      price,
      ...(moq !== undefined ? { moq } : {}),
      ...(typeof record["supply_note"] === "string" ? { supply_note: record["supply_note"] } : {}),
      updated_at: requireIso(record["updated_at"], `products[${index}].updated_at`),
      valid_until: requireIso(record["valid_until"], `products[${index}].valid_until`),
      status,
      ...(stock !== undefined ? { stock } : {}),
      ...(record["test"] === true ? { test: true } : {}),
      ...tradeFields,
      ...(details === undefined ? {} : { public_details: details }),
      ...(detailsRevision === undefined ? {} : { public_details_revision: detailsRevision }),
    };
  });
  const merchantId = table["merchant_id"];
  const runtimeOwnerId = table["runtime_owner_id"];
  if (merchantId !== undefined && (typeof merchantId !== "string" || merchantId.trim() === "")) {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", "商品表 merchant_id 必须是非空字符串");
  }
  if (
    runtimeOwnerId !== undefined &&
    (typeof runtimeOwnerId !== "string" || runtimeOwnerId.trim() === "")
  ) {
    throw new ProductTableError("PRODUCT_TABLE_INVALID", "商品表 runtime_owner_id 必须是非空字符串");
  }
  return {
    schema_version: requireString(table["schema_version"], "schema_version"),
    ...(typeof merchantId === "string" ? { merchant_id: merchantId } : {}),
    ...(typeof runtimeOwnerId === "string" ? { runtime_owner_id: runtimeOwnerId } : {}),
    source: table["source"] === "test_fixture" ? "test_fixture" : "merchant_upload",
    generated_at: requireIso(table["generated_at"], "generated_at"),
    products,
  };
}

/** 延迟读取当前商家的权威快照；同一批次只为存量标题建立一次索引。 */
export function existingProductTitles(read: () => readonly CloudProductRecord[]): (sku: string) => string | undefined {
  let bySku: Map<string, string> | undefined;
  return (sku) => {
    bySku ??= new Map(read().map((record) => [record.sku, record.title]));
    return bySku.get(sku);
  };
}

/** 新增或改名应用当前长度限制。旧名只能由同租户存量表中同一个 SKU 继承。 */
export function parseProductTable(
  value: unknown,
  source: string,
  platformRules?: readonly TradePlatformRule[],
  existingTitle?: (sku: string) => string | undefined,
): CloudProductTable {
  const table = parseStoredProductTable(value, source, platformRules);
  for (const [index, product] of table.products.entries()) {
    if (product.title.length > 120 && existingTitle?.(product.sku) !== product.title) {
      throw new ProductTableError("PRODUCT_TABLE_INVALID", `products[${index}].title 新增或改名须为不超过120字的单行名称`);
    }
  }
  return table;
}

export interface FileProductSourceOptions {
  file: string;
  /** 运行实例的商家 id（租户边界；不一致即拒绝）。 */
  merchantId: string;
  /** 已接入目录的会话店须在每次读取时核对当前归属，不能从缓存的商品表反推。 */
  expectedCatalogMerchant?: () => string | undefined;
  /** 运营配置的交易平台规则；缺省使用内置 jd/taobao/tmall。 */
  platformRules?: readonly TradePlatformRule[];
  /** 读取当前规则快照（运营改平台后无需重启；优先于 platformRules）。 */
  platformRulesProvider?: () => readonly TradePlatformRule[];
  /** 读取前用 catalog 最新规则刷新快照；失败时调用方保留旧快照。 */
  refreshPlatformRules?: () => Promise<readonly TradePlatformRule[]>;
  now?: () => number;
}

export interface CloudProductSourceHandle {
  source: MerchantProductSource;
  /** 当前表里该 SKU 是否可自动报价（就绪/诊断用，不泄露价格）。 */
  describeSku: (sku: string) => { available: boolean; code?: string };
  /** 全量商品记录（管理页投影用，BD-03；表不可读时抛 ProductTableError）。 */
  list: () => CloudProductRecord[];
}

/**
 * 构造文件式商品源。实现要点：
 *   - 按实际内容热加载（表更新即生效）；
 *   - 查询路径上的所有失败都抛错（handler 据此 decline），不返回"看起来正常"的价；
 *   - 只在内存保留解析结果，不写任何状态。
 */
export function createFileProductSource(
  options: FileProductSourceOptions,
): CloudProductSourceHandle {
  const now = options.now ?? (() => Date.now());
  let cached: { raw: string; table: CloudProductTable } | undefined;
  const currentRules = (): readonly TradePlatformRule[] | undefined =>
    options.platformRulesProvider?.() ?? options.platformRules;

  const readTable = (): CloudProductTable => {
    let raw: string;
    try {
      raw = readFileSync(options.file, "utf8");
    } catch (err) {
      throw new ProductTableError(
        "PRODUCT_TABLE_UNREADABLE",
        `商品表不可读：${options.file}（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    if (cached !== undefined && cached.raw === raw) return cached.table;
    let table: CloudProductTable;
    try {
      table = parseStoredProductTable(JSON.parse(raw) as unknown, options.file, currentRules());
    } catch (err) {
      if (err instanceof ProductTableError) throw err;
      throw new ProductTableError(
        "PRODUCT_TABLE_INVALID",
        `商品表不是合法 JSON：${options.file}（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    if ((table.runtime_owner_id ?? table.merchant_id) !== options.merchantId) {
      throw new ProductTableError(
        "PRODUCT_TABLE_TENANT_MISMATCH",
        `商品表 runtime owner 与运行实例 ${options.merchantId} 不一致：拒绝加载`,
      );
    }
    cached = { raw, table };
    return table;
  };

  const load = (): CloudProductTable => {
    const table = readTable();
    if (options.expectedCatalogMerchant && table.products.length) {
      const expected = options.expectedCatalogMerchant();
      // Before first binding the authorized owner can still inspect local rows.
      // lookup() independently refuses to quote those unbound products.
      if (expected !== table.merchant_id || table.source !== "merchant_upload") {
        throw new ProductTableError("PRODUCT_TABLE_BINDING_MISMATCH", "无法核实原店商品表归属。");
      }
    }
    return table;
  };

  // Keep availability, quantities and provenance on one atomic table read.
  const lookup = (sku: string) => {
    const table = load();
    if (table.products.length && table.merchant_id === undefined) {
      return { code: "CATALOG_BINDING_REQUIRED" };
    }
    const matches = table.products.filter((product) => product.sku === sku);
    const record = matches[0];
    if (!record) return { code: table.products.length ? "PRODUCT_NOT_IN_TABLE" : "PRODUCTS_NOT_CONFIGURED" };
    if (matches.length !== 1) return { code: "PRODUCT_SKU_AMBIGUOUS" };
    if (options.expectedCatalogMerchant && record.test) return { code: "PRODUCT_TEST_ONLY" };
    if (record.status !== "active") return { code: "PRODUCT_PAUSED" };
    if (Date.parse(record.valid_until) <= now()) return { code: "PRODUCT_EXPIRED" };
    return { record, table };
  };
  const availability = (sku: string): { available: boolean; code?: string } => {
    try {
      const result = lookup(sku);
      return result.record ? { available: true } : { available: false, code: result.code };
    } catch (err) {
      return { available: false, code: err instanceof ProductTableError ? err.code : "PRODUCT_TABLE_ERROR" };
    }
  };

  return {
    describeSku: availability,
    list: () => load().products,
    source: {
      async getProduct(sku: string) {
        // 运营新增平台后无需重启：读取商品与生成成交链接前刷新规则快照。
        await options.refreshPlatformRules?.();
        const { record, table, code } = lookup(sku);
        if (!record) throw new ProductTableError(code, `SKU ${sku} 不可报价（${code}）`);
        const handoffDestination = buildMarketplaceProductLink(
          record.trade_platform,
          record.platform_product_id,
          currentRules(),
        );
        return {
          sku: record.sku,
          unit: record.unit,
          source_evidence: {
            system: "file-product-table",
            table_digest: productTableDigest(table),
            updated_at: record.updated_at,
            // Explicit content version of quote values, not a fabricated upstream revision.
            source_version: `sha256:${createHash("sha256").update(JSON.stringify({ table_source: table.source, merchant_id: table.merchant_id, runtime_owner_id: table.runtime_owner_id ?? null, sku: record.sku, title: record.title, trade_platform: record.trade_platform ?? null, platform_product_id: record.platform_product_id ?? null, price: record.price, currency: record.currency, unit: record.unit, valid_until: record.valid_until, status: record.status, handoff_destination: handoffDestination ?? null })).digest("hex")}`,
          },
          price: record.price,
          currency: record.currency,
          title: record.title,
          ...(record.stock !== undefined ? { stock: record.stock } : {}),
          ...(handoffDestination !== undefined ? { handoff_destination: handoffDestination } : {}),
          // 把有效期一并交给 handler（纵深防御：source 已按有效期拒绝，handler
          // 再按同一条款判定，避免"另一个商品源忘了判"的缺口）。
          valid_until: record.valid_until,
        };
      },
    },
  };
}

// ── 管理面：商品表快照/摘要/原子提交（BD-03 §10.1 导入草稿的落盘通道）────────

/** 规范化摘要：products 按 sku 排序后整体 JSON sha256（内容变则摘要变）。 */
export function productTableDigest(table: CloudProductTable): string {
  const canonical = {
    ...table,
    products: [...table.products].sort((left, right) => left.sku.localeCompare(right.sku)),
  };
  return `sha256:${createHash("sha256").update(JSON.stringify(canonical)).digest("hex")}`;
}

export interface ProductTableSnapshot {
  /** 文件不存在 → undefined（首次导入前的合法空态）。 */
  table: CloudProductTable | undefined;
  /** 空表摘要为空串（CAS 基准）。 */
  digest: string;
  records: CloudProductRecord[];
}

/** 读当前商品表快照（管理面读投影与导入 CAS 共用；解析/租户失败抛错 → 上层 503）。 */
export function loadProductTableSnapshot(
  file: string,
  merchantId: string,
  platformRules?: readonly TradePlatformRule[],
): ProductTableSnapshot {
  if (!existsSync(file)) {
    return { table: undefined, digest: "", records: [] };
  }
  const raw = readFileSync(file, "utf8");
  const table = parseStoredProductTable(JSON.parse(raw) as unknown, file, platformRules);
  if ((table.runtime_owner_id ?? table.merchant_id) !== merchantId) {
    throw new ProductTableError(
      "PRODUCT_TABLE_TENANT_MISMATCH",
      `商品表 runtime owner 与运行实例 ${merchantId} 不一致：拒绝加载`,
    );
  }
  return { table, digest: productTableDigest(table), records: table.products };
}

/**
 * 原子替换商品表：写同目录临时文件（0600）后 rename——要么整表生效、要么
 * 原表原样（全批成功或全批不变，BD §10.1）。写盘前再过一次严格解析与租户
 * 校验（纵深防御：草稿入库时已验过一次）。
 */
export function commitProductTable(
  file: string,
  merchantId: string,
  table: CloudProductTable,
  platformRules?: readonly TradePlatformRule[],
): { digest: string } {
  const checked = parseProductTable(table, file, platformRules,
    existingProductTitles(() => loadProductTableSnapshot(file, merchantId, platformRules).records));
  if ((checked.runtime_owner_id ?? checked.merchant_id) !== merchantId) {
    throw new ProductTableError(
      "PRODUCT_TABLE_TENANT_MISMATCH",
      `商品表 runtime owner 与运行实例 ${merchantId} 不一致：拒绝写入`,
    );
  }
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(table, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return { digest: productTableDigest(checked) };
}

/** Stamp the Catalog-confirmed merchant id after device enrollment; never infer it from local owner_id. */
export function bindProductTableToCatalog(
  file: string,
  runtimeOwnerId: string,
  catalogMerchantId: string,
): void {
  const snapshot = loadProductTableSnapshot(file, runtimeOwnerId);
  const current = snapshot.table;
  if (current === undefined) throw new ProductTableError("PRODUCTS_NOT_CONFIGURED", "商品表尚未初始化");
  if (current.merchant_id !== undefined && current.merchant_id !== catalogMerchantId) {
    throw new ProductTableError("CATALOG_MERCHANT_MISMATCH", "Catalog 确认的商家身份与商品表绑定不一致");
  }
  if (current.merchant_id === catalogMerchantId) return;
  commitProductTable(file, runtimeOwnerId, {
    ...current,
    merchant_id: catalogMerchantId,
    runtime_owner_id: runtimeOwnerId,
  });
}
