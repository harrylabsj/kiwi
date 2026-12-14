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
 * 表格商品导入（WP12）：CSV / .xlsx → 云端商品表（`product-source.ts`）的
 * 唯一转换与校验实现。工作台「商品与导入」、shopping-cli 导出脚本与技能
 * `kiwi-product-import` 的列说明都以本模块为准。
 *
 * 设计要点：
 *   - 解析在**服务端**：一份实现同时服务工作台与脚本（浏览器端会在无构建步
 *     的内联页面脚本里复制逻辑，必然漂移）；xlsx 用 node:zlib 解 DEFLATE，
 *     **零新增依赖**（供应链锁定不变）；
 *   - 表头映射容错：中文/英文/常见别名（大小写、空格、全半角标点归一化后
 *     匹配）；模板表头为「中文名/字段名」双写；
 *   - **疑似底价/成本/进价列 → 整表拒绝**：私密策略值不属于商品表（设计
 *     §10.1 硬规则），宁可拒收也不让底价混进公开表；
 *   - 无法识别的列不阻断导入，逐列列出交商家确认；
 *   - 转换出的表**再过一次** `parseProductTable`（纵深防御），最终落盘仍走
 *     既有 import-drafts 严格校验与按 SKU 合并预览；
 *   - 上限：数据行 5000、列 64、单文件 4 MiB、单元格 2000 字符。
 */

import { toMinorUnits as losslessToMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import { columnName, singleSheetXlsx, xmlEscape } from "../fs/office-xml.js";
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import {
  MarketplaceProductLinkError,
  parseMarketplaceProductFields,
  type MarketplaceProductFields,
} from "../handoff/marketplace-product-link.js";
import {
  DEFAULT_TRADE_PLATFORM_RULES,
  buildTradePlatformUrl,
  type TradePlatformRule,
} from "../handoff/trade-platform-rules.js";

import {
  parseProductTable,
  PRODUCT_TABLE_SCHEMA_VERSION,
  ProductTableError,
  type CloudProductRecord,
  type CloudProductTable,
} from "./product-source.js";

// ── 上限与常量 ─────────────────────────────────────────────────────────

export const TABULAR_IMPORT_MAX_ROWS = 5000;
export const TABULAR_IMPORT_MAX_COLUMNS = 64;
export const TABULAR_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const TABULAR_IMPORT_MAX_CELL_CHARS = 2000;

/** 结构性失败（CSV/xlsx 解不开、超上限）抛出；逐行/逐格问题进 errors 数组。 */
export class TabularImportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "TabularImportError";
    this.code = code;
  }
}

/** Only these canonical field names may be reported outside the reader. */
export class MissingPublicationColumns extends TabularImportError {
  constructor(readonly missing: readonly ("title" | "price")[]) {
    super("MISSING_COLUMN", "至少需要商品名和单价。");
  }
}

// ── 列定义：字段、中文表头、别名 ───────────────────────────────────────

export type TabularField =
  | "sku"
  | "title"
  | "category"
  | "currency"
  | "unit"
  | "price"
  | "moq"
  | "stock"
  | "supply_note"
  | "updated_at"
  | "valid_until"
  | "status"
  | "trade_platform"
  | "platform_product_id"
  | "platform_product_url";

export interface TabularFieldSpec {
  field: TabularField;
  /** 模板中文表头（模板表头为「中文/字段」双写）。 */
  zh: string;
  required: boolean;
  /** 归一化后匹配的别名（英文/常见变体）。 */
  aliases: readonly string[];
}

export const TABULAR_FIELDS: readonly TabularFieldSpec[] = [
  {
    field: "sku",
    zh: "商品编号",
    required: true,
    aliases: ["sku", "skucode", "skuno", "商品编号", "商品编码", "货号", "商品sku", "itemcode"],
  },
  {
    field: "title",
    zh: "名称",
    required: true,
    aliases: [
      "title",
      "name",
      "productname",
      "producttitle",
      "商品名称",
      "商品名",
      "产品名称",
      "品名",
      "名称",
      "商品标题",
    ],
  },
  {
    field: "currency",
    zh: "币种",
    required: true,
    aliases: ["currency", "currencycode", "币种", "币别", "货币", "计价币种"],
  },
  {
    field: "unit",
    zh: "计价单位",
    required: true,
    aliases: [
      "unit",
      "units",
      "pricingunit",
      "unitofmeasure",
      "uom",
      "计价单位",
      "单位",
      "计量单位",
      "价格单位",
    ],
  },
  {
    field: "price",
    zh: "单价",
    required: true,
    aliases: [
      "price",
      "unitprice",
      "listprice",
      "sellingprice",
      "单价",
      "价格",
      "销售价",
      "销售单价",
      "售价",
      "公开价",
      "报价",
    ],
  },
  {
    field: "category",
    zh: "类目",
    required: false,
    aliases: ["分类", "商品分类", "商品类目", "品类", "category", "分类/category"],
  },
  {
    field: "moq",
    zh: "起订量",
    required: false,
    aliases: ["moq", "minorderqty", "minimumorderquantity", "起订量", "最小起订量", "起订数量"],
  },
  {
    field: "stock",
    zh: "库存",
    required: false,
    aliases: [
      "stock",
      "stockqty",
      "inventory",
      "qty",
      "quantity",
      "库存",
      "库存数量",
      "可用库存",
      "剩余库存",
    ],
  },
  {
    field: "supply_note",
    zh: "供货说明",
    required: false,
    aliases: [
      "supplynote",
      "note",
      "notes",
      "remark",
      "remarks",
      "供货说明",
      "供货备注",
      "备注",
      "说明",
      "商品说明",
      "描述",
      "description",
    ],
  },
  {
    field: "updated_at",
    zh: "更新时间",
    required: false,
    aliases: [
      "updatedat",
      "updatetime",
      "lastupdated",
      "更新时间",
      "数据时间",
      "修改时间",
      "最近更新",
    ],
  },
  {
    field: "valid_until",
    zh: "有效期至",
    required: true,
    aliases: [
      "validuntil",
      "validtill",
      "validity",
      "expiry",
      "expireat",
      "有效期",
      "有效期至",
      "有效期限",
      "有效期到",
      "截止日期",
      "截止时间",
      "到期日",
      "失效日期",
    ],
  },
  {
    field: "status",
    zh: "状态",
    required: false,
    aliases: ["status", "listingstatus", "active", "状态", "商品状态", "销售状态", "上架状态"],
  },
  {
    field: "trade_platform",
    zh: "交易平台",
    required: false,
    aliases: ["tradeplatform", "交易平台", "商品交易平台"],
  },
  {
    field: "platform_product_id",
    zh: "平台商品ID",
    required: false,
    aliases: ["platformproductid", "平台商品id", "交易平台商品id"],
  },
  {
    field: "platform_product_url",
    zh: "商品链接",
    required: false,
    aliases: [
      "platformproducturl",
      "producturl",
      "productlink",
      "商品链接",
      "商品详情页链接",
      "商品详情链接",
      "平台商品链接",
      "交易链接",
      "详情页链接",
      "链接",
      "url",
      "link",
    ],
  },
];

/**
 * 疑似底价/成本/进价列（归一化后**包含**即命中）：整表拒绝。底价、成本
 * 属于商家私密策略，绝不能进公开商品表（设计 §10.1 硬规则）。
 */
const COST_COLUMN_TOKENS: readonly string[] = [
  "底价",
  "成本",
  "进价",
  "进货价",
  "采购价",
  "购入价",
  "内部价",
  "cost",
  "costprice",
  "floorprice",
  "floor",
  "baseprice",
  "purchaseprice",
  "buyprice",
  "buyingprice",
];

/** 表头归一化：小写、去空白与中英文标点（模板「中文/字段」双写靠这个收敛）。 */
function normalizeHeader(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\-_·•、，,。.：:；;（）()[\]【】{}*#"'’“”]/g, "");
}

function buildAliasIndex(): Map<string, TabularField> {
  const index = new Map<string, TabularField>();
  for (const spec of TABULAR_FIELDS) {
    index.set(normalizeHeader(spec.field), spec.field);
    index.set(normalizeHeader(spec.zh), spec.field);
    index.set(normalizeHeader(`${spec.zh}/${spec.field}`), spec.field);
    for (const alias of spec.aliases) {
      const key = normalizeHeader(alias);
      if (!index.has(key)) index.set(key, spec.field);
    }
  }
  return index;
}

const ALIAS_INDEX: ReadonlyMap<string, TabularField> = buildAliasIndex();

function isCostColumn(normalized: string): boolean {
  return COST_COLUMN_TOKENS.some((token) => normalized.includes(token));
}

// ── 值解析：数字 / 日期 / 币种 / 状态 ─────────────────────────────────

const NUMBER_STRIP_RE = /[￥¥$€\s,，]/g;

/** 解析数字：允许货币符号前缀与千分位分隔；必须是非空有限数。 */
function parseCellNumber(raw: string): number {
  const cleaned = raw.replace(NUMBER_STRIP_RE, "");
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return Number.NaN;
  return Number(cleaned);
}

const CURRENCY_MAP: Readonly<Record<string, string>> = {
  人民币: "CNY",
  人民币元: "CNY",
  元: "CNY",
  cny: "CNY",
  rmb: "CNY",
  美元: "USD",
  美金: "USD",
  usd: "USD",
  欧元: "EUR",
  eur: "EUR",
  港币: "HKD",
  港元: "HKD",
  hkd: "HKD",
  日元: "JPY",
  jpy: "JPY",
  英镑: "GBP",
  gbp: "GBP",
};

function parseCellCurrency(raw: string): string {
  const key = raw.trim().normalize("NFKC").toLowerCase();
  const mapped = CURRENCY_MAP[key];
  if (mapped !== undefined) return mapped;
  if (/^[a-z]{3}$/.test(key)) return key.toUpperCase();
  return "";
}

const STATUS_ACTIVE = new Set([
  "active",
  "在售",
  "正常",
  "销售",
  "销售中",
  "售卖",
  "售卖中",
  "上架",
  "已上架",
  "启用",
  "1",
  "yes",
  "true",
]);
const STATUS_PAUSED = new Set([
  "paused",
  "暂停",
  "已暂停",
  "暂停销售",
  "停售",
  "下架",
  "已下架",
  "停用",
  "0",
  "no",
  "false",
]);

function parseCellStatus(raw: string): "active" | "paused" | "" {
  const key = raw.trim().normalize("NFKC").toLowerCase();
  if (STATUS_ACTIVE.has(key)) return "active";
  if (STATUS_PAUSED.has(key)) return "paused";
  return "";
}

const DATE_RE =
  /^(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})日?(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

/**
 * 解析日期单元格：YYYY-MM-DD / YYYY/M/D / YYYY年M月D日（可带时间）或 ISO
 * 时间戳。纯日期按 UTC 解释；`endOfDay=true`（有效期）取当日 23:59:59，
 * 避免商家填「2027-12-31」当天上午就过期。其余返回空串（由调用方报错）。
 */
function parseCellDate(raw: string, options: { endOfDay: boolean }): string {
  const text = raw.trim();
  const match = DATE_RE.exec(text);
  if (match !== null) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = match[4] !== undefined ? Number(match[4]) : 0;
    const minute = match[5] !== undefined ? Number(match[5]) : 0;
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    const hasTime = match[4] !== undefined;
    if (month < 1 || month > 12 || day < 1 || day > 31) return "";
    const date = new Date(
      Date.UTC(
        year,
        month - 1,
        day,
        hasTime ? hour : options.endOfDay ? 23 : 0,
        hasTime ? minute : options.endOfDay ? 59 : 0,
        hasTime ? second : options.endOfDay ? 59 : 0,
      ),
    );
    // 回读校验：Date.UTC 会静默滚动非法日期（如 2 月 30 日），必须拒绝。
    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month - 1 ||
      date.getUTCDate() !== day
    ) {
      return "";
    }
    return date.toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const parsed = Date.parse(text);
    if (Number.isNaN(parsed)) return "";
    return new Date(parsed).toISOString();
  }
  return "";
}

// ── CSV 解析（RFC 4180 风格：引号、双引号转义、CRLF、BOM）────────────

export function parseCsv(text: string): string[][] {
  return csvRecords(text);
}

// For publication retain the physical start line, including blank lines and
// embedded newlines in quoted fields. The legacy importer still receives rows.
function csvRecords(text: string, starts?: number[]): string[][] {
  if (text.length > TABULAR_IMPORT_MAX_BYTES) {
    throw new TabularImportError("LIMIT_BYTES", `文件超过上限 ${TABULAR_IMPORT_MAX_BYTES} 字节`);
  }
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let closedQuote = false;
  let line = 1, start = 1;
  function endCell() {
    if (starts && row.length >= TABULAR_IMPORT_MAX_COLUMNS)
      throw new TabularImportError("LIMIT_COLUMNS", "商品表列数超过上限。");
    row.push(cell);
    cell = "";
    closedQuote = false;
  }
  function endRecord() {
    endCell();
    if (!(row.length === 1 && row[0] === "") && (!starts || row.some(value => value.trim()))) {
      if (starts && (rows.length >= 101 || start > 1_048_576))
        throw new TabularImportError("LIMIT_ROWS", "请按每份最多 100 件商品分批处理。");
      rows.push(row);
      starts?.push(start);
    }
    row = [];
  }
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inQuotes) {
      if (ch === '"') {
        if (stripped[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
          closedQuote = true;
        }
      } else {
        if (ch === "\n" || (ch === "\r" && stripped[i+1] !== "\n")) line++;
        cell += ch;
      }
      continue;
    }
    if (closedQuote && ch !== "," && ch !== "\n" && ch !== "\r") {
      throw new TabularImportError("INVALID_CSV", "引号字段结束后必须为分隔符或换行");
    }
    if (ch === '"') {
      if (cell !== "") throw new TabularImportError("INVALID_CSV", "裸字段中不能出现双引号");
      inQuotes = true;
    } else if (ch === ",") {
      endCell();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && stripped[i + 1] === "\n") i++;
      endRecord();
      start = ++line;
    } else {
      cell += ch;
    }
  }
  if (inQuotes) throw new TabularImportError("INVALID_CSV", "引号字段未闭合");
  if (cell !== "" || row.length > 0) endRecord();
  return rows;
}

// ── xlsx 读取（ZIP + sheet XML；零依赖）───────────────────────────────

/**
 * xlsx 读取的 zip 炸弹防护上限（验收修复）：入口已有压缩文件 ≤4 MiB 的限制，
 * 但 deflate 可把 4 MiB 膨胀到 GB 级——单条目与全部条目的解压总量都必须封顶。
 */
export const XLSX_MAX_ZIP_ENTRIES = 128;
export const XLSX_MAX_ENTRY_BYTES = 32 * 1024 * 1024;
export const XLSX_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

interface ZipReader {
  /** 按需解压单个条目（缓存结果并计入总量）；不存在 → undefined。 */
  read: (name: string) => Uint8Array | undefined;
}

/**
 * 最小 ZIP 读取器：EOCD → 中央目录（只登记，不解压）→ 按需读本地头与数据。
 * 只在 read() 时才解压（未引用的条目不消耗内存），解压前后都按声明的大小
 * 校验，任何超限或声明不实都按 zip 炸弹拒绝。
 */
function createZipReader(bytes: Uint8Array): ZipReader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65536; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new TabularImportError("PARSE_ERROR", "不是合法的 xlsx 文件（找不到 ZIP 目录）");
  const entryCount = view.getUint16(eocd + 10, true);
  if (entryCount > XLSX_MAX_ZIP_ENTRIES) {
    throw new TabularImportError(
      "LIMIT_ZIP_ENTRIES",
      `xlsx 的 ZIP 条目数 ${entryCount} 超过上限 ${XLSX_MAX_ZIP_ENTRIES}，拒绝读取`,
    );
  }
  const cdOffset = view.getUint32(eocd + 16, true);
  const entries = new Map<string, ZipEntry>();
  let cursor = cdOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new TabularImportError("PARSE_ERROR", "xlsx 的 ZIP 中央目录损坏");
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (entries.has(name)) throw new TabularImportError("PARSE_ERROR", "xlsx 包含重复文件。");
    entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  const cache = new Map<string, Uint8Array>();
  let totalInflated = 0;
  const read = (name: string): Uint8Array | undefined => {
    const cached = cache.get(name);
    if (cached !== undefined) return cached;
    const entry = entries.get(name);
    if (entry === undefined) return undefined;
    if (entry.uncompressedSize > XLSX_MAX_ENTRY_BYTES) {
      throw new TabularImportError(
        "ZIP_BOMB",
        `xlsx 内部文件 ${name} 声明解压后 ${entry.uncompressedSize} 字节，超过单条目上限 ${XLSX_MAX_ENTRY_BYTES} 字节（疑似 zip 炸弹），拒绝读取`,
      );
    }
    const local = entry.localOffset;
    if (local + 30 > bytes.length || view.getUint32(local, true) !== 0x04034b50) {
      throw new TabularImportError("PARSE_ERROR", `xlsx 的本地文件头损坏：${entry.name}`);
    }
    const localNameLength = view.getUint16(local + 26, true);
    const localExtraLength = view.getUint16(local + 28, true);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + entry.compressedSize);
    let content: Uint8Array;
    if (entry.method === 0) {
      content = data;
      if (content.length !== entry.uncompressedSize) {
        throw new TabularImportError(
          "ZIP_BOMB",
          `xlsx 内部文件 ${name} 声明大小 ${entry.uncompressedSize} 字节与实际 ${content.length} 字节不符（疑似 zip 炸弹），拒绝读取`,
        );
      }
    } else if (entry.method === 8) {
      try {
        content = new Uint8Array(
          inflateRawSync(Buffer.from(data), { maxOutputLength: XLSX_MAX_ENTRY_BYTES }),
        );
      } catch (err) {
        // 输出超过 maxOutputLength 时 Node 抛 RangeError/ERR_BUFFER_TOO_LARGE。
        if (err instanceof RangeError) {
          throw new TabularImportError(
            "ZIP_BOMB",
            `xlsx 内部文件 ${name} 解压输出超过单条目上限 ${XLSX_MAX_ENTRY_BYTES} 字节（疑似 zip 炸弹），拒绝读取`,
          );
        }
        throw new TabularImportError("PARSE_ERROR", `xlsx 内部文件解压失败：${entry.name}`);
      }
      if (content.length !== entry.uncompressedSize) {
        throw new TabularImportError(
          "ZIP_BOMB",
          `xlsx 内部文件 ${name} 解压后 ${content.length} 字节与声明的 ${entry.uncompressedSize} 字节不符（疑似 zip 炸弹），拒绝读取`,
        );
      }
    } else {
      throw new TabularImportError("PARSE_ERROR", `xlsx 使用了不支持的压缩方式：${entry.name}`);
    }
    totalInflated += content.length;
    if (totalInflated > XLSX_MAX_TOTAL_BYTES) {
      throw new TabularImportError(
        "ZIP_BOMB",
        `xlsx 内部文件累计解压 ${totalInflated} 字节，超过总上限 ${XLSX_MAX_TOTAL_BYTES} 字节（疑似 zip 炸弹），拒绝读取`,
      );
    }
    cache.set(name, content);
    return content;
  };

  return { read };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Excel 序列日（1900 系，历元 1899-12-30）→ ISO 字符串；整数为纯日期。 */
function excelSerialToIso(serial: number): string {
  const rounded = Math.round(serial * 86400) / 86400;
  const ms = Math.round((rounded - 25569) * 86400000);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  const hasTime = Math.abs(serial - Math.round(serial)) > 1e-9;
  if (!hasTime) return date.toISOString().slice(0, 10);
  return date.toISOString();
}

function columnToIndex(ref: string): number {
  const match = /^([A-Z]+)/.exec(ref);
  if (match === null) return -1;
  let index = 0;
  for (const ch of match[1] ?? "") index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

/** 解析第一张工作表为字符串矩阵；数值保持原文，日期样式数值转 ISO。 */
export function parseXlsx(bytes: Uint8Array): string[][] {
  return parseXlsxGrid(bytes).rows;
}

/** Resolve a visible tab by its actual workbook relationship. Publication must
 * never fall back to sheet1, nor infer the target from headers or tab order. */
function publicationWorksheet(reader: ZipReader, requested?: string): { path: string; visibleSheet: number } {
  const reject = (): never => {
    throw new TabularImportError("WORKSHEET_SELECTION", "请指定一个可见的商品工作表。");
  };
  const xml = (file: string) => {
    const data = reader.read(file);
    if (!data) return reject();
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(data);
    // Comments separate XML tokens. Never splice two tag fragments together.
    const chunks: string[] = [];
    let offset = 0;
    for (;;) {
      const start = raw.indexOf("<!--", offset);
      if (start === -1) break;
      const end = raw.indexOf("--", start + 4);
      if (end === -1 || raw[end + 2] !== ">") return reject();
      chunks.push(raw.slice(offset, start));
      offset = end + 3;
    }
    chunks.push(raw.slice(offset));
    const text = chunks.join(" ");
    if (/<!|<\w+:(?:sheets?|Relationship)\b/.test(text)) return reject();
    return text;
  };
  // Restrict metadata to complete tags with quoted, non-duplicated attributes.
  const attributes = (raw: string) => {
    const values = new Map<string, string>();
    const re = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/gy;
    let pos = 0;
    while (pos < raw.length) {
      const match = re.exec(raw);
      if (!match) {
        if (raw.slice(pos).trim()) return reject();
        break;
      }
      const name = match[1]!;
      if (values.has(name)) return reject();
      values.set(name, decodeXmlEntities(match[2] ?? match[3] ?? ""));
      pos = re.lastIndex;
    }
    return values;
  };
  const book = xml("xl/workbook.xml");
  const sheets = [...book.matchAll(/<sheet\b([^<>]*?)(?:\/>|>\s*<\/sheet\s*>)/g)];
  if (!sheets.length || sheets.length > XLSX_MAX_ZIP_ENTRIES ||
      sheets.length !== book.match(/<sheet\b/g)?.length) return reject();
  const relations = xml("xl/_rels/workbook.xml.rels");
  const links = new Map<string, Map<string, string>>();
  for (const match of relations.matchAll(/<Relationship\b([^<>]*?)(?:\/>|>\s*<\/Relationship\s*>)/g)) {
    const fields = attributes(match[1]!);
    const id = fields.get("Id");
    if (!id || links.has(id)) return reject();
    links.set(id, fields);
  }
  if (links.size !== relations.match(/<Relationship\b/g)?.length) return reject();
  const names = new Set<string>(), paths = new Set<string>();
  const choices: { path: string; visibleSheet: number }[] = [];
  let visibleSheet = 0;
  for (const sheet of sheets) {
    const attrs = attributes(sheet[1]!);
    const name = attrs.get("name");
    const state = attrs.get("state") ?? "visible";
    const link = links.get(attrs.get("r:id") ?? "");
    if (!name?.trim() || /[\p{Cc}]/u.test(name) || !link ||
        !["visible", "hidden", "veryHidden"].includes(state)) return reject();
    const key = name.normalize("NFC").toLowerCase();
    const target = link.get("Target") ?? "";
    if ((link.get("TargetMode") ?? "Internal") !== "Internal" ||
        !/^(?:\/xl\/|\.\/)?worksheets\/[a-zA-Z0-9_.-]+\.xml$/.test(target) ||
        !link.get("Type")?.endsWith("/worksheet")) return reject();
    const path = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
    if (names.has(key) || paths.has(path)) return reject();
    names.add(key);
    paths.add(path);
    if (state === "visible") {
      visibleSheet++;
      if (requested === undefined || requested === name) choices.push({ path, visibleSheet });
    }
  }
  if (choices.length > 1 && requested === undefined)
    throw new TabularImportError("WORKSHEET_REQUIRED", "请说出要使用的工作表名称。");
  if (choices.length !== 1) return reject();
  return choices[0]!;
}

function parseXlsxGrid(bytes: Uint8Array, forPublication = false, worksheet?: string): {
  visibleSheet?: number;
  rows: string[][]; nonTextCells: ReadonlySet<string>; rowNumbers: number[];
} {
  if (bytes.length > TABULAR_IMPORT_MAX_BYTES) {
    throw new TabularImportError("LIMIT_BYTES", `文件超过上限 ${TABULAR_IMPORT_MAX_BYTES} 字节`);
  }
  const reader = createZipReader(bytes);
  const selection = forPublication ? publicationWorksheet(reader, worksheet) : undefined;
  const sheetPath = selection?.path ?? resolveFirstSheetPath(reader);
  const sheetXml = reader.read(sheetPath);
  if (sheetXml === undefined) {
    throw new TabularImportError("PARSE_ERROR", `xlsx 里找不到工作表：${sheetPath}`);
  }
  const shared = readSharedStrings(reader.read("xl/sharedStrings.xml"));
  const dateStyles = readDateStyles(reader.read("xl/styles.xml"));
  const xml = new TextDecoder().decode(sheetXml);
  if (forPublication && /<(?:\w+:)?f[\s/>]/.test(xml)) {
    throw new TabularImportError("FORMULA", "请把公式转为实际商品值后再发布。");
  }
  if (forPublication && /<(?:row|col)\b[^>]*\bhidden\s*=\s*["'](?:1|true)["']/i.test(xml)) {
    throw new TabularImportError("HIDDEN_CELLS", "请核对表格中的隐藏行或列。");
  }
  const rowNumbers: number[] = [];

  const rows: string[][] = [];
  const nonTextCells = new Set<string>();
  const rowRe = /<row\b[^>]*\br="(\d+)"[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    if (rows.length >= TABULAR_IMPORT_MAX_ROWS + 1) {
      throw new TabularImportError("LIMIT_ROWS", `数据行超过上限 ${TABULAR_IMPORT_MAX_ROWS} 行`);
    }
    const cells: string[] = [];
    const rowNonText: number[] = [];
    const body = rowMatch[2] ?? "";
    // A styled blank cell <c .../> must not consume the following cell's value.
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    let fallbackColumn = 0;
    while ((cellMatch = cellRe.exec(body)) !== null) {
      const attrs = cellMatch[1] ?? "";
      const inner = cellMatch[2] ?? "";
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? "";
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? "";
      const style = /\bs="(\d+)"/.exec(attrs)?.[1];
      const column = ref !== "" ? columnToIndex(ref) : fallbackColumn;
      fallbackColumn = column + 1;
      if (column < 0 || column >= TABULAR_IMPORT_MAX_COLUMNS) {
        if (column >= TABULAR_IMPORT_MAX_COLUMNS) {
          throw new TabularImportError("LIMIT_COLUMNS", `列数超过上限 ${TABULAR_IMPORT_MAX_COLUMNS}`);
        }
        continue;
      }
      if (forPublication && (type === "e" || type === "b" || cells[column] !== undefined)) {
        throw new TabularImportError("CELL_TYPE", "请检查商品表的单元格类型或重复坐标。");
      }
      const value = readCellValue(inner, type, style, shared, dateStyles);
      cells[column] = value;
      const sharedIndex = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
      const textCell =
        type === "inlineStr" || type === "str" || (type === "s" && /^[0-9]+$/.test(sharedIndex));
      if (value !== "" && (!textCell || /<f[\s/>]/.test(inner))) rowNonText.push(column);
    }
    // cells 是稀疏数组（按列号落位）；map/forEach 会跳过空洞导致错位，
    // 必须先稠密化。
    const normalized = Array.from({ length: cells.length }, (_, index) => cells[index] ?? "");
    if (!normalized.every((cell) => cell === "")) {
      for (const column of rowNonText) nonTextCells.add(`${rows.length}:${column}`);
      rowNumbers.push(Number(rowMatch[1]));
      rows.push(normalized.slice(0, TABULAR_IMPORT_MAX_COLUMNS));
    }
  }
  return { rows, nonTextCells, rowNumbers, visibleSheet: selection?.visibleSheet };
}

/** One-based visible tab position for an explicit selection. Never expose workbook tab names. */
export function readOpeningSheet(bytes: Uint8Array, worksheet: string) {
  const grid = parseXlsxGrid(bytes, true, worksheet);
  return { sheet: mapPublicationSheet(grid), visibleSheet: grid.visibleSheet! };
}

/** Only mapped product columns cross the device boundary. Omit workbook bytes,
 * unrelated sheets, absolute paths, comments, private columns and free-form notes. */
export function readPublicationSheet(bytes: Uint8Array, worksheet?: string): {
  fields: TabularField[]; rows: string[][]; numbers: number[]; ignored: number;
} {
  return mapPublicationSheet(parseXlsxGrid(bytes, true, worksheet));
}

export function readPublicationCsv(bytes: Uint8Array, worksheet?: string): ReturnType<typeof readPublicationSheet> {
  if (worksheet !== undefined) throw new TabularImportError("CSV_NO_WORKSHEET", "CSV 文件没有工作表。");
  if (bytes.length > TABULAR_IMPORT_MAX_BYTES) throw new TabularImportError("LIMIT_BYTES", "CSV 文件过大。");
  let text: string;
  try {
    text = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
    if (text.includes("\0")) throw Error();
  } catch {
    throw new TabularImportError("CSV_ENCODING", "请选择 UTF-8 编码的 CSV 文件。");
  }
  const rowNumbers: number[] = [];
  const rows = csvRecords(text, rowNumbers);
  if (rows.some(row => row.length !== rows[0]?.length))
    throw new TabularImportError("CSV_COLUMN_COUNT", "CSV 商品行与表头列数不同。");
  const sheet = mapPublicationSheet({rows, rowNumbers, nonTextCells:new Set<string>()});
  if (sheet.rows.some(row => row.some(value => /^[=+@]/.test(value.normalize("NFKC")))))
    throw new TabularImportError("FORMULA", "请使用实际商品值。");
  if (sheet.rows.some(row => row.some(value => /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
      value.length > TABULAR_IMPORT_MAX_CELL_CHARS)))
    throw new TabularImportError("INVALID_CSV_CELL", "请核对商品字段长度和换行。");
  return sheet;
}

function mapPublicationSheet({ rows, nonTextCells, rowNumbers }: {
  rows: string[][]; nonTextCells: ReadonlySet<string>; rowNumbers: number[];
}) {
  const header = rows[0] ?? [];
  const fields: TabularField[] = [];
  const columns: number[] = [];
  let ignored = 0;
  for (const [index, raw] of header.entries()) {
    const name = normalizeHeader(raw.trim());
    const field = ALIAS_INDEX.get(name);
    if (!field || field === "supply_note" || field === "updated_at") {
      if (raw.trim()) ignored++;
      continue;
    }
    if (fields.includes(field)) throw new TabularImportError("DUPLICATE_COLUMN", "存在重复商品列，请先核对。");
    fields.push(field);
    columns.push(index);
  }
  const missing = (["title", "price"] as const).filter((field) => !fields.includes(field));
  if (missing.length) throw new MissingPublicationColumns(missing);
  const body = rows.slice(1).map((row, i) => columns.map((col, index) => {
    const cell = row[col]?.trim() ?? "";
    const field = fields[index];
    if (cell && (field === "platform_product_id" || field === "platform_product_url" || field === "sku") &&
        nonTextCells.has((i + 1) + ":" + col)) {
      throw new TabularImportError("IDENTIFIER_TYPE", "第 " + rowNumbers[i + 1] + " 行商品编号或链接须为文本，防止丢失有效数字。");
    }
    return cell;
  }));
  return { fields, rows: body, numbers: rowNumbers.slice(1), ignored };
}

export function publicationCsv(fields: TabularField[], rows: string[][]): string {
  return [fields.map(f => TABULAR_FIELDS.find(spec => spec.field === f)!.zh), ...rows]
    .map(row => row.map(csvEscape).join(",")).join("\n");
}

function resolveFirstSheetPath(reader: ZipReader): string {
  const workbook = reader.read("xl/workbook.xml");
  const rels = reader.read("xl/_rels/workbook.xml.rels");
  if (workbook !== undefined && rels !== undefined) {
    const rid = /<sheet[^>]*\br:id="(rId\d+)"/.exec(new TextDecoder().decode(workbook))?.[1];
    if (rid !== undefined) {
      const relXml = new TextDecoder().decode(rels);
      const relRe = new RegExp(`<Relationship[^>]*\\bId="${rid}"[^>]*\\bTarget="([^"]+)"`);
      const target = relRe.exec(relXml)?.[1];
      if (target !== undefined) {
        return target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
      }
    }
  }
  return "xl/worksheets/sheet1.xml";
}

function readCellValue(
  inner: string,
  type: string,
  style: string | undefined,
  shared: readonly string[],
  dateStyles: ReadonlySet<number>,
): string {
  if (type === "inlineStr") {
    const parts: string[] = [];
    const textRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let textMatch: RegExpExecArray | null;
    while ((textMatch = textRe.exec(inner)) !== null) parts.push(decodeXmlEntities(textMatch[1] ?? ""));
    return parts.join("");
  }
  const value = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1] ?? "";
  if (value === "") return "";
  if (type === "s") {
    const index = Number.parseInt(value, 10);
    return shared[index] ?? "";
  }
  if (type === "str" || type === "b") {
    if (type === "b") return value === "1" ? "true" : "false";
    return decodeXmlEntities(value);
  }
  // 数值单元格：日期样式 → ISO；否则保留原文（由列转换按数字解析）。
  if (style !== undefined && dateStyles.has(Number(style))) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return excelSerialToIso(numeric);
  }
  return decodeXmlEntities(value);
}

function readSharedStrings(xml: Uint8Array | undefined): string[] {
  if (xml === undefined) return [];
  const text = new TextDecoder().decode(xml);
  const strings: string[] = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(text)) !== null) {
    const parts: string[] = [];
    const textRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let textMatch: RegExpExecArray | null;
    while ((textMatch = textRe.exec(siMatch[1] ?? "")) !== null) {
      parts.push(decodeXmlEntities(textMatch[1] ?? ""));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

/** 内建日期数字格式（14–22、45–47）+ 自定义含 y/m/d/h/s 的格式。 */
function readDateStyles(xml: Uint8Array | undefined): Set<number> {
  const styles = new Set<number>();
  if (xml === undefined) return styles;
  const text = new TextDecoder().decode(xml);
  const customFormats = new Map<number, string>();
  const fmtRe = /<numFmt[^>]*\bnumFmtId="(\d+)"[^>]*\bformatCode="([^"]*)"/g;
  let fmtMatch: RegExpExecArray | null;
  while ((fmtMatch = fmtRe.exec(text)) !== null) {
    customFormats.set(Number(fmtMatch[1]), fmtMatch[2] ?? "");
  }
  const cellXfs = /<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(text)?.[1] ?? "";
  const xfRe = /<xf\b[^>]*?(?:\/>|>)/g;
  let xfMatch: RegExpExecArray | null;
  let styleIndex = 0;
  while ((xfMatch = xfRe.exec(cellXfs)) !== null) {
    // xf 可省略 numFmtId（继承样式 0）；索引按 xf 出现顺序递增，不能跳过。
    const numFmtId = Number(/\bnumFmtId="(\d+)"/.exec(xfMatch[0])?.[1] ?? 0);
    if (
      (numFmtId >= 14 && numFmtId <= 22) ||
      (numFmtId >= 45 && numFmtId <= 47) ||
      (customFormats.get(numFmtId) ?? "").replace(/\[[^\]]*\]|"[^"]*"/g, "").match(/[ymdhs]/i) !==
        null
    ) {
      styles.add(styleIndex);
    }
    styleIndex += 1;
  }
  return styles;
}

// ── 模板生成（CSV + xlsx；同一份表头与示例行）────────────────────────

/** 模板表头（「中文名/字段名」双写），CSV 与 xlsx 模板、别名索引共用。 */
export const TABULAR_TEMPLATE_HEADER: readonly string[] = [
  "商品编号/sku",
  "名称/title",
  "币种/currency",
  "计价单位/unit",
  "单价/price",
  "起订量/moq",
  "库存/stock",
  "供货说明/supply_note",
  "更新时间/updated_at",
  "有效期至/valid_until",
  "状态/status",
  "交易平台/trade_platform",
  "平台商品ID/platform_product_id",
  "商品链接/platform_product_url",
  "类目/category",
];

export function templateExampleRows(
  rules: readonly TradePlatformRule[] = DEFAULT_TRADE_PLATFORM_RULES,
): string[][] {
  // 运营停用全部平台（rules=[]）时两行都不填平台/ID/链接：第一行若回退硬编码
  // 「京东」，未修改的模板导入时整行会被拒（平台不在允许范围内）。
  const first = rules[0]?.label ?? "";
  const second = rules[1]?.label ?? first;
  const firstId = first === "" ? "" : "12345678901234567890";
  const secondId = "98765432101234567890";
  const secondUrl = rules[1] !== undefined ? (buildTradePlatformUrl(rules[1], secondId) ?? "") : "";
  // 平台列只在链接能按模板生成时才填：单平台配置（或模板缺 {id}）下第二示例行
  // 平台已填而 ID/链接均空，会让未修改的模板导入时整行被拒；留空则两行都是
  // 合法的「平台可留空」示例。
  const secondPlatform = secondUrl === "" ? "" : second;
  return [
    [
      "DEMO-001",
      "示例保温杯（请替换为实际商品）",
      "CNY",
      "piece",
      "29.90",
      "50",
      "2000",
      "仅格式示例；商品ID或商品链接不代表已核实商品，请替换",
      "",
      "2027-12-31",
      "在售",
      first,
      firstId,
      "",
      "日用百货",
    ],
    [
      "DEMO-002",
      "示例纸箱（请替换为实际商品）",
      "CNY",
      "box",
      "3.50",
      "100",
      "8000",
      "仅格式示例；商品ID或商品链接不代表已核实商品，请替换",
      "2026-09-01",
      "2028-06-30",
      "在售",
      secondPlatform,
      "",
      secondUrl,
      "包装材料",
    ],
  ];
}

export const TABULAR_TEMPLATE_EXAMPLE_ROWS: readonly string[][] = templateExampleRows();

function csvEscape(cell: string): string {
  return /[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}

/** CSV 模板（带 BOM，Excel 直接打开中文不乱码；本模块的解析器会剥掉 BOM）。 */
export function renderImportTemplateCsv(
  rules: readonly TradePlatformRule[] = DEFAULT_TRADE_PLATFORM_RULES,
): string {
  const lines = [TABULAR_TEMPLATE_HEADER, ...templateExampleRows(rules)].map((row) =>
    row.map(csvEscape).join(","),
  );
  return `\ufeff${lines.join("\r\n")}\r\n`;
}

// ── xlsx 模板写出（stored ZIP：无需压缩，只算 CRC32）──────────────────

function sheetXmlFromGrid(
  rows: readonly (readonly string[])[],
  platformLabels: readonly string[] = [],
): string {
  const columnCount = Math.max(...rows.map((row) => row.length));
  const body = rows
    .map((row, rowIndex) => {
      const cells = row
        .map((cell, columnIndex) =>
          cell === ""
            ? ""
            : `<c r="${columnName(columnIndex)}${rowIndex + 1}"${columnIndex === 12 ? ' s="1"' : ""} t="inlineStr"><is><t xml:space="preserve">${xmlEscape(cell)}</t></is></c>`,
        )
        .join("");
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join("");
  const cols = Array.from({ length: columnCount }, (_, index) => {
    const width = index === 0 || index === 7 ? 260 : 110;
    return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"${index === 12 || index === 13 ? ' style="1"' : ""}/>`;
  }).join("");
  // 平台下拉来自运营配置；Excel 的 formula1 列表上限 255 字符，超长时省略
  // 下拉（导入解析仍会按规则拒绝未知平台）。
  const labels = platformLabels
    .map((label) => label.replace(/["\r\n]/g, "").trim())
    .filter((label) => label !== "")
    .join(",");
  const validation =
    labels !== "" && labels.length <= 255
      ? `<dataValidations count="1"><dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="L2:L5001"><formula1>"${labels.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] ?? c)}"</formula1></dataValidation></dataValidations>`
      : "";
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<cols>${cols}</cols><sheetData>${body}</sheetData>` +
    `${validation}</worksheet>`
  );
}

/** xlsx 模板（单工作表「商品导入模板」；单元格为内联字符串，stored ZIP）。 */
export function renderImportTemplateXlsx(
  rules: readonly TradePlatformRule[] = DEFAULT_TRADE_PLATFORM_RULES,
): Uint8Array {
  const grid = [TABULAR_TEMPLATE_HEADER, ...templateExampleRows(rules)];
  const platformLabels = rules.map((rule) => rule.label);
  return singleSheetXlsx("商品导入模板", sheetXmlFromGrid(grid, platformLabels));
}

// ── 转换主流程：表格矩阵 → CloudProductTable ──────────────────────────

export interface TabularImportIssue {
  row?: number;
  column?: string;
  field?: TabularField;
  code: string;
  message: string;
}

export interface TabularImportReport {
  format: "csv" | "xlsx";
  /** 数据行数（不含表头、不含空行）。 */
  rows: number;
  /** 每列的识别结果（含未识别列，按原表顺序）。 */
  header_mapping: Array<{ column: string; field?: TabularField }>;
  /** 无法识别的列名（原样），交商家确认；不阻断导入。 */
  unrecognized_columns: string[];
  /** 未提供而按默认值处理的字段。 */
  defaulted_fields: TabularField[];
  skipped_empty_rows: number;
}

export interface TabularImportResult {
  ok: boolean;
  /** ok=true 时给出可直接提交 import-drafts 的商品表。 */
  table?: CloudProductTable;
  report: TabularImportReport;
  /** ok=false 时的全部问题（整表拒绝，任一行错误都不导入）。 */
  errors: TabularImportIssue[];
}

export interface TabularImportOptions {
  /** 运行实例租户 id（写入 runtime_owner_id；Catalog 确认后的 merchant_id 由
   *  import-drafts 的服务端 prepareTable 注入，转换层不猜、不采信上传方）。 */
  merchantId: string;
  /** 运营配置的交易平台规则；缺省使用内置 jd/taobao/tmall。 */
  platformRules?: readonly TradePlatformRule[];
  /** 当前商家已保存的名称，用于逐字保留同 SKU 的存量数据。 */
  existingTitle?: (sku: string) => string | undefined;
  /** Opt in only for the guided preview. Never infer fields for existing SKUs. */
  assisted?: { existing: readonly CloudProductRecord[] };
  now?: () => Date;
}

export type TabularImportInput =
  | { kind: "csv"; text: string }
  | { kind: "xlsx"; bytes: Uint8Array };

/**
 * CSV/xlsx → 云端商品表。任何行级/格级问题都进 `errors`（整表拒绝、逐条列
 * 出）；成功时再过一次 `parseProductTable`（复用既有严格校验，纵深防御）。
 */
export function convertTabularImport(
  input: TabularImportInput,
  options: TabularImportOptions,
): TabularImportResult {
  const now = options.now ?? (() => new Date());
  const errors: TabularImportIssue[] = [];
  let grid: string[][];
  let nonTextCells: ReadonlySet<string> = new Set();
  try {
    if (input.kind === "csv") grid = parseCsv(input.text);
    else {
      const parsed = parseXlsxGrid(input.bytes);
      grid = parsed.rows;
      nonTextCells = parsed.nonTextCells;
    }
  } catch (err) {
    if (err instanceof TabularImportError) {
      return {
        ok: false,
        report: {
          format: input.kind,
          rows: 0,
          header_mapping: [],
          unrecognized_columns: [],
          defaulted_fields: [],
          skipped_empty_rows: 0,
        },
        errors: [{ code: err.code, message: err.message }],
      };
    }
    throw err;
  }
  const report: TabularImportReport = {
    format: input.kind,
    rows: 0,
    header_mapping: [],
    unrecognized_columns: [],
    defaulted_fields: [],
    skipped_empty_rows: 0,
  };

  const headerRow = grid[0];
  if (headerRow === undefined || headerRow.every((cell) => cell.trim() === "")) {
    return {
      ok: false,
      report,
      errors: [{ code: "EMPTY_TABLE", message: "表格是空的：第一行应为表头" }],
    };
  }
  if (grid.length - 1 <= 0) {
    return {
      ok: false,
      report,
      errors: [{ code: "EMPTY_TABLE", message: "表格只有表头，没有商品行" }],
    };
  }
  if (headerRow.length > TABULAR_IMPORT_MAX_COLUMNS) {
    return {
      ok: false,
      report,
      errors: [
        {
          code: "LIMIT_COLUMNS",
          message: `表头有 ${headerRow.length} 列，超过上限 ${TABULAR_IMPORT_MAX_COLUMNS} 列`,
        },
      ],
    };
  }

  // 表头识别 + 成本列拒绝。
  const columnField: Array<TabularField | undefined> = [];
  headerRow.forEach((raw, index) => {
    const trimmed = raw.trim();
    if (trimmed === "") {
      report.header_mapping.push({ column: trimmed });
      columnField.push(undefined);
      return;
    }
    const normalized = normalizeHeader(trimmed);
    const field = ALIAS_INDEX.get(normalized);
    if (field !== undefined) {
      report.header_mapping.push({ column: trimmed, field });
      columnField.push(field);
      return;
    }
    if (isCostColumn(normalized)) {
      errors.push({
        column: trimmed,
        code: "COST_COLUMN",
        message: `第 ${index + 1} 列「${trimmed}」疑似底价/成本/进价列：底价与成本属于私密报价策略，不能出现在公开商品表里。请删除该列（及同类列）后重新导出再导入。`,
      });
      report.header_mapping.push({ column: trimmed });
      columnField.push(undefined);
      return;
    }
    report.header_mapping.push({ column: trimmed });
    report.unrecognized_columns.push(trimmed);
    columnField.push(undefined);
  });
  const hasCostColumn = errors.some((issue) => issue.code === "COST_COLUMN");
  if (hasCostColumn) return { ok: false, report, errors };

  // 必需列检查（缺价格单独点名，其余列出一并报）。
  const present = new Set(columnField.filter((field): field is TabularField => field !== undefined));
  const assisted = options.assisted;
  const suggested = new Set<TabularField>();
  for (const spec of TABULAR_FIELDS) {
    if (assisted && !present.has(spec.field) && spec.required && !["title", "price"].includes(spec.field)) {
      suggested.add(spec.field);
      report.defaulted_fields.push(spec.field);
      continue;
    }
    if (spec.required && !present.has(spec.field)) {
      const label = spec.field === "price" ? "单价/价格" : `${spec.zh}（${spec.field}）`;
      errors.push({
        field: spec.field,
        code: "MISSING_COLUMN",
        message: `表头缺少必需列：${label}。请按导入模板补齐后再导入（模板可在工作台「商品与导入」页下载）。`,
      });
    }
    if (!spec.required && !present.has(spec.field)) {
      report.defaulted_fields.push(spec.field);
    }
  }
  if (errors.length > 0) return { ok: false, report, errors };

  // 数据行 → CloudProductRecord。
  const columnIndex = new Map<TabularField, number>();
  columnField.forEach((field, index) => {
    if (field !== undefined && !columnIndex.has(field)) columnIndex.set(field, index);
  });
  const cellOf = (row: string[], field: TabularField): string => {
    const index = columnIndex.get(field);
    return index === undefined ? "" : (row[index] ?? "").trim();
  };

  const products: CloudProductRecord[] = [];
  const skuRows = new Map<string, number>();
  const bySku = new Map(assisted?.existing.map(p => [p.sku, p]));
  const byTitle = new Set(assisted?.existing.map(p => p.title.trim().normalize("NFKC")));
  const suggestedExpiry = new Date(now().getTime() + 30 * 86_400_000).toISOString().slice(0, 10);
  for (let index = 1; index < grid.length; index += 1) {
    const row = grid[index] ?? [];
    const rowNumber = index + 1; // 表头是第 1 行，与 Excel 行号一致。
    if (row.every((cell) => cell.trim() === "")) {
      report.skipped_empty_rows += 1;
      continue;
    }
    if (products.length >= TABULAR_IMPORT_MAX_ROWS) {
      errors.push({
        code: "LIMIT_ROWS",
        message: `数据行超过上限 ${TABULAR_IMPORT_MAX_ROWS} 行（第 ${rowNumber} 行起未读取）。请分批导入或精简表格。`,
      });
      break;
    }
    report.rows += 1;

    for (const [field] of columnIndex) {
      const cell = cellOf(row, field);
      if (cell.length > TABULAR_IMPORT_MAX_CELL_CHARS) {
        errors.push({
          row: rowNumber,
          field,
          code: "CELL_TOO_LONG",
          message: `第 ${rowNumber} 行「${field}」超过 ${TABULAR_IMPORT_MAX_CELL_CHARS} 字符`,
        });
      }
    }

    const name = cellOf(row, "title").normalize("NFKC");
    const sku = suggested.has("sku")
      ? "KW-" + createHash("sha256").update(name).digest("hex").slice(0, 16).toUpperCase()
      : cellOf(row, "sku");
    if (suggested.has("sku") && (byTitle.has(name) || bySku.has(sku))) {
      errors.push({ row: rowNumber, field: "sku", code: "SKU_REQUIRED_FOR_UPDATE",
        message: "第 " + rowNumber + " 行与店内商品重复。请核对商品编号后用完整模板更新，以免重复建品。" });
    } else if (suggested.size > 0 && bySku.has(sku)) {
      errors.push({ row: rowNumber, field: "sku", code: "UPDATE_REQUIRES_FULL_ROW",
        message: "第 " + rowNumber + " 行是已有商品。请用完整模板提供币种、单位和报价有效期，或在工作台直接修改。" });
    }
    if (sku === "") {
      errors.push({
        row: rowNumber,
        field: "sku",
        code: "EMPTY_REQUIRED",
        message: `第 ${rowNumber} 行商品编号（sku）为空`,
      });
    }
    const titleIndex = columnIndex.get("title");
    const originalTitle = titleIndex === undefined ? "" : (row[titleIndex] ?? "");
    const trimmedTitle = originalTitle.trim();
    const title = originalTitle !== trimmedTitle && options.existingTitle?.(sku) === originalTitle
      ? originalTitle : trimmedTitle;
    if (title === "") {
      errors.push({
        row: rowNumber,
        field: "title",
        code: "EMPTY_REQUIRED",
        message: `第 ${rowNumber} 行名称（title）为空`,
      });
    }
    const unit = suggested.has("unit") ? "件" : cellOf(row, "unit");
    if (unit === "") {
      errors.push({
        row: rowNumber,
        field: "unit",
        code: "EMPTY_REQUIRED",
        message: `第 ${rowNumber} 行计价单位（unit）为空`,
      });
    }

    const priceRaw = cellOf(row, "price");
    const price = parseCellNumber(priceRaw);
    if (priceRaw === "") {
      errors.push({
        row: rowNumber,
        field: "price",
        code: "EMPTY_REQUIRED",
        message: `第 ${rowNumber} 行单价（price）为空：价格必须由商家提供，不能缺省`,
      });
    } else if (!Number.isFinite(price) || price < 0 || !losslessToMinorUnits(price, 2).lossless) {
      errors.push({
        row: rowNumber,
        field: "price",
        code: "BAD_NUMBER",
        message: `第 ${rowNumber} 行单价必须是非负且可无损表示为两位小数（收到「${priceRaw}」）`,
      });
    }

    const currencyRaw = suggested.has("currency") && !/[$€]/.test(priceRaw) ? "CNY" : cellOf(row, "currency");
    const currency = parseCellCurrency(currencyRaw);
    if (currencyRaw === "") {
      errors.push({
        row: rowNumber,
        field: "currency",
        code: "EMPTY_REQUIRED",
        message: `第 ${rowNumber} 行币种为空`,
      });
    } else if (currency === "") {
      errors.push({
        row: rowNumber,
        field: "currency",
        code: "BAD_CURRENCY",
        message: `第 ${rowNumber} 行币种无法识别（收到「${currencyRaw}」）：请填三字母代码（如 CNY/USD）或常见中文名（人民币/美元/欧元/港币/日元/英镑）`,
      });
    }

    const validRaw = suggested.has("valid_until") ? suggestedExpiry : cellOf(row, "valid_until");
    const validUntil = parseCellDate(validRaw, { endOfDay: true });
    if (validRaw === "") {
      errors.push({
        row: rowNumber,
        field: "valid_until",
        code: "EMPTY_REQUIRED",
        message: `第 ${rowNumber} 行有效期至为空：请填商品可报价的截止日期（如 2027-12-31）`,
      });
    } else if (validUntil === "") {
      errors.push({
        row: rowNumber,
        field: "valid_until",
        code: "BAD_DATE",
        message: `第 ${rowNumber} 行有效期不是合法日期（收到「${validRaw}」）：请用 2027-12-31、2027/12/31 或 2027年12月31日 格式`,
      });
    }

    const updatedRaw = cellOf(row, "updated_at");
    const updatedAt =
      updatedRaw === "" ? now().toISOString() : parseCellDate(updatedRaw, { endOfDay: false });
    if (updatedRaw !== "" && updatedAt === "") {
      errors.push({
        row: rowNumber,
        field: "updated_at",
        code: "BAD_DATE",
        message: `第 ${rowNumber} 行更新时间不是合法日期（收到「${updatedRaw}」）：留空将自动使用导入时间`,
      });
    }

    const statusRaw = cellOf(row, "status");
    const status = statusRaw === "" ? (bySku.get(sku)?.status ?? "active") : parseCellStatus(statusRaw);
    if (statusRaw !== "" && status === "") {
      errors.push({
        row: rowNumber,
        field: "status",
        code: "BAD_STATUS",
        message: `第 ${rowNumber} 行状态无法识别（收到「${statusRaw}」）：留空=在售；或填 在售/暂停`,
      });
    }

    const moqRaw = cellOf(row, "moq");
    let moq: number | undefined;
    if (moqRaw !== "") {
      const parsed = parseCellNumber(moqRaw);
      if (Number.isNaN(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
        errors.push({
          row: rowNumber,
          field: "moq",
          code: "BAD_NUMBER",
          message: `第 ${rowNumber} 行起订量必须是正整数（收到「${moqRaw}」）`,
        });
      } else {
        moq = parsed;
      }
    }

    const stockRaw = cellOf(row, "stock");
    // 缺列/留空保持未知语义（不填 0）：0 会被报价门禁恒拒绝，unknown 走 needs_confirmation。
    let stock: number | undefined;
    if (stockRaw !== "") {
      const parsed = parseCellNumber(stockRaw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        errors.push({
          row: rowNumber,
          field: "stock",
          code: "BAD_NUMBER",
          message: `第 ${rowNumber} 行库存必须是非负整数（收到「${stockRaw}」）；请填写真实可供数量，0 表示无库存`,
        });
      } else {
        stock = parsed;
      }
    }
    let tradeFields: MarketplaceProductFields = {};
    const platformRaw = cellOf(row, "trade_platform");
    const productIdRaw = cellOf(row, "platform_product_id");
    const productUrlRaw = cellOf(row, "platform_product_url");
    const productIdColumn = columnIndex.get("platform_product_id");
    const productUrlColumn = columnIndex.get("platform_product_url");
    const idNotText =
      productIdRaw !== "" &&
      productIdColumn !== undefined &&
      nonTextCells.has(`${index}:${productIdColumn}`);
    const urlNotText =
      productUrlRaw !== "" &&
      productUrlColumn !== undefined &&
      nonTextCells.has(`${index}:${productUrlColumn}`);
    // ID 与链接单元格类型问题各自独立报告，方便商家一次改完两列。
    if (idNotText) {
      errors.push({
        row: rowNumber,
        field: "platform_product_id",
        code: "BAD_PLATFORM_PRODUCT_ID_TYPE",
        message: `第 ${rowNumber} 行平台商品ID必须是文本单元格，不能用数字或公式；请从平台重新复制准确ID到文本列`,
      });
    }
    if (urlNotText) {
      errors.push({
        row: rowNumber,
        field: "platform_product_url",
        code: "BAD_PLATFORM_PRODUCT_URL_TYPE",
        message: `第 ${rowNumber} 行商品链接必须是文本单元格，不能用数字或公式；请粘贴完整商品详情页链接`,
      });
    }
    if (!idNotText && !urlNotText) {
      try {
        tradeFields = parseMarketplaceProductFields(
          {
            trade_platform: platformRaw,
            platform_product_id: productIdRaw,
            platform_product_url: productUrlRaw,
          },
          options.platformRules,
        );
      } catch (error) {
        if (!(error instanceof MarketplaceProductLinkError)) throw error;
        errors.push({
          row: rowNumber,
          field: error.field,
          code: "BAD_PRODUCT_TRADE_ENTRY",
          message: `第 ${rowNumber} 行：${error.message}`,
        });
      }
    }

    if (sku !== "") {
      const firstRow = skuRows.get(sku);
      if (firstRow !== undefined) {
        errors.push({
          row: rowNumber,
          field: "sku",
          code: "DUPLICATE_SKU",
          message: `第 ${rowNumber} 行商品编号「${sku}」与第 ${firstRow} 行重复：同一 SKU 只能出现一次`,
        });
      } else {
        skuRows.set(sku, rowNumber);
      }
    }

    products.push({
      sku,
      title,
      ...(cellOf(row, "category") ? { category: cellOf(row, "category") } : {}),
      ...(/^DEMO-00[12]$/.test(sku) && title.includes("请替换为实际商品") ? { test: true } : {}),
      currency: currency === "" ? currencyRaw : currency,
      unit,
      price: Number.isNaN(price) ? 0 : price,
      ...(moq !== undefined ? { moq } : {}),
      ...(stock !== undefined ? { stock } : {}),
      ...(cellOf(row, "supply_note") !== "" ? { supply_note: cellOf(row, "supply_note") } : {}),
      updated_at: updatedAt === "" ? now().toISOString() : updatedAt,
      valid_until: validUntil === "" ? validRaw : validUntil,
      status: status === "" ? "active" : status,
      ...tradeFields,
    });
  }

  if (errors.length > 0) return { ok: false, report, errors };
  if (products.length === 0) {
    return { ok: false, report, errors: [{ code: "EMPTY_TABLE", message: "表格没有有效商品行" }] };
  }

  const table: CloudProductTable = {
    schema_version: PRODUCT_TABLE_SCHEMA_VERSION,
    // WP5 语义：merchant_id 是 Catalog 确认后的身份，只在绑定后由服务端注入；
    // 转换产物只声明本地租户边界 runtime_owner_id（绑定前导入即保存，不因此被拒）。
    runtime_owner_id: options.merchantId,
    source: "merchant_upload",
    generated_at: now().toISOString(),
    products,
  };
  try {
    // 复用 product-source 的严格校验（任何结构问题都不放行）。
    parseProductTable(table, "tabular import", options.platformRules, options.existingTitle);
  } catch (err) {
    if (!(err instanceof ProductTableError)) throw err;
    const message = err.message;
    return {
      ok: false,
      report,
      errors: [{ code: "TABLE_INVALID", message: `转换结果未通过商品表校验：${message}` }],
    };
  }
  return { ok: true, table, report, errors: [] };
}
