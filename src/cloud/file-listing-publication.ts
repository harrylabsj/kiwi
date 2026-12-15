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
 * 文件商品 → Catalog listing 发布内核（A4 桥接；设计 v0.1.2 §10.1 商品表 +
 * product-strategy rev1.1 §4.5 签名发布的最小拼接）。
 *
 * 定位：Cloud Runtime 进程内的发布**内核**，供工作台 API（owner 会话 + CSRF +
 * 本人最终确认）与后续 UI 调用。与 `kiwi merchant publish`（CLI 编排，读
 * shopping-cli 投影）互不替代：
 *   - 输入是**文件商品权威表**（products_file，A1 导入链路的同一事实源）；
 *   - 只发布**显式选定**的 SKU + 用户在预览里逐行填写的非空 category；
 *     绝不隐式全表发布，绝不编造分类；
 *   - 公开投影严格复用 `canonicalizeCatalogListing` 白名单：名称与商家明确提供的
 *     公开问答资料，**不含价格/库存/底价/私有规则/联系方式/owner token**，也不把
 *     major-unit Number 伪装成 exact 金额；
 *   - preview 只读（唯一网络动作是 Catalog 公开绑定状态 GET），冻结 payload、
 *     产品快照 digest、已验证绑定身份与期限后落盘不可变草稿（0600，原子写）；
 *   - commit 是**唯一**发出 publish 写的方法：重验绑定/租户/快照 digest/预览
 *     期限，任一不符拒绝并要求重新预览；逐项持久化回执，部分失败如实返回
 *     partial/pending；远端响应丢失后只以相同 frozen payload + 相同幂等键续办
 *     （幂等键派生自 bindingId+payload digest，与 product-publish.ts 同策略），
 *     重复/并发/重启续办都不会创建重复 listing；
 *   - 本内核绝不撤回/删除任何其他 listing，不新增自动全量同步；GET/导入/
 *     定时器绝不会走到发布写。
 */

import { searchAsBuyer, searchStoreAsBuyer, sendTrial, trialAvailable, type BuyerCheck, type StoreVisibility } from "./listing-buyer-check.js";
import { enrollmentStorePath, readEnrollmentStore } from "./binding/enrollment-challenge.js";
import { createHash, randomBytes } from "node:crypto";
import { opendir } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentProfile } from "../config/profile.js";
import { buildMarketplaceProductLink } from "../handoff/marketplace-product-link.js";
import type { TradePlatformRule } from "../handoff/trade-platform-rules.js";
import { canonicalize } from "../negotiation/jcs.js";
import { CatalogClient, type CatalogClientError, type SignedListingPage } from "./catalog-client.js";
import {
  canonicalizeCatalogListing,
  resolveSignedListingContext,
  signedListingDigest,
} from "./listing-publisher.js";
import { inspectPublicationWork, listingScopeKey } from "./publication-review.js";
import { productRevision } from "./product-edit.js";
import { writeFileAtomic } from "../fs/atomic-write.js";
import { createBuyerTrial } from "./buyer-trial.js";
import { createVisibilityController } from "./product-visibility.js";
import { commitProductTable, loadProductTableSnapshot, type CloudProductRecord } from "./product-source.js";

/** 预览/草稿共同 schema 版本（内核本地文件，随破坏性变更递增）。 */
export const FILE_LISTING_PUBLICATION_SCHEMA_VERSION = "0.1";

/** canonicalizeCatalogListing 的 fresh_until 上限（30 天），本内核不放宽。 */
const MAX_FRESH_DAYS = 30;

/** 草稿 id 严格格式：flp_<epoch36>_<12hex>；路径只允许在匹配后再拼接。 */
const DRAFT_ID_PATTERN = /^flp_[a-z0-9]+_[0-9a-f]{12}$/;
/** One Runtime process owns the state directory; serialize same-draft writers across service instances. */
const draftCommitTails = new Map<string, Promise<void>>();

export class FileListingPublicationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FileListingPublicationError";
    this.code = code;
  }
}

export interface FileListingPublicationOptions {
  /** Runtime dataDir（enrollment/私钥所在；草稿与回执同存此目录下，0700/0600）。 */
  dataDir: string;
  /**
   * 商家 profile：`owner_id` 校验文件商品表租户；`merchant_public.public_url`
   * 作为 runtime origin 的缺省来源（与 CLI 发布编排同语义）。
   */
  profile: AgentProfile;
  /** 文件商品权威表路径（products_file）。 */
  productsFile: string;
  operating?: () => boolean;
  /** WorkBuddy publishes discovery fields only. */
  discoveryOnly?: boolean;
  /** Catalog base URL。 */
  catalogUrl: string;
  /** 运营配置的交易平台规则；缺省使用内置 jd/taobao/tmall。 */
  platformRules?: readonly TradePlatformRule[];
  /** 读取当前规则快照（运营改平台后无需重启；优先于 platformRules）。 */
  platformRulesProvider?: () => readonly TradePlatformRule[];
  /** 当前公网 Runtime origin（地址迁移守卫；缺省读 profile.merchant_public.public_url）。 */
  publicOrigin?: string;
  /** 测试缝。 */
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** 预览有效期（毫秒；缺省 15 分钟）。 */
  previewTtlMs?: number;
  /** Store a local proof of this exact signed session before sending an owner test. */
  reserveTest?: (messageId: string, identity: string) => void;
  /** fresh_until 窗口（天；缺省/上限均为 30，另受商品有效期约束）。 */
  freshDays?: number;
  /** 已上报信号去重表容量（条；缺省 1000；超限逐出最旧键而非整集清空）。 */
  sentSignalLimit?: number;
}

export interface FileListingSelection {
  /** 明确选定的 SKU（文件商品表主键）。 */
  sku: string;
  /** 用户在预览里逐行显式填写的非空分类；内核不做任何猜测或补全。 */
  category: string;
  repair_quarantine?: true;
  create_only?: true;
}

export interface FileListingPreviewItem extends FileListingSelection {
  status: "ready";
  /** 冻结的 canonical 公开 payload（canonicalizeCatalogListing 输出，只读展示）。 */
  listing: Record<string, unknown>;
  listing_digest: string;
  /** 冻结的发布幂等键（派生自 bindingId+digest；重复/续办恒同键）。 */
  idempotency_key: string;
}

export interface FileListingPreview {
  schema_version: string;
  draft_id: string;
  /** 提交时的 expectedDigest。 */
  digest: string;
  created_at: string;
  expires_at: string;
  /** 冻结时的文件商品表快照 digest；commit 复验。 */
  products_digest: string;
  scope_id?: string;
  binding: {
    agent_id: string;
    merchant_id: string;
    binding_id: string;
    key_id: string;
    runtime_origin: string;
  };
  items: FileListingPreviewItem[];
}

export interface FileListingReceiptItem {
  sku: string;
  /** succeeded=已确认；failed=Catalog 稳定拒绝（错误码可展示）；pending=结果未知（可续办）。 */
  status: "succeeded" | "failed" | "pending";
  listing_id?: string;
  /** 稳定错误码（远端码或本地通用码）；绝不含原始错误文本/URL/凭据。 */
  code?: string;
}

export interface FileListingCommitResult {
  draft_id: string;
  digest: string;
  status: "succeeded" | "partial" | "failed" | "pending";
  succeeded: number;
  failed: number;
  pending: number;
  results: FileListingReceiptItem[];
}

interface ExcelRetry {
  revision: string;
  skus: readonly string[];
  current: () => boolean;
}
export interface FileListingDraftView {
  /** Internal optimistic concurrency guard. Not a permission or a client ID. */
  retryRevision?: string;
  draft: FileListingPreview | undefined;
  receipts: FileListingReceiptItem[];
  found: boolean;
}

interface StoredDraft extends FileListingPreview {
  kind: "file_listing_publication";
}

interface StoredReceipts {
  schema_version: string;
  draft_id: string;
  updated_at: string;
  /** sku → 回执；attempts 仅内部续办观察用，不进对外投影。 */
  items: Record<string, { status: FileListingReceiptItem["status"]; listing_id?: string; publishedDigest?: string; code?: string; attempts: number }>;
}

function requireNonEmptyText(value: unknown, field: string, code: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new FileListingPublicationError(code, `${field} 必须是非空文本`);
  }
  return value;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 预览 digest：对冻结内容做 JCS 规范化后整体摘要（digest 字段自身不入摘要）。 */
function previewDigest(draft: Omit<StoredDraft, "digest">): string {
  return `sha256:${sha256Hex(canonicalize(draft))}`;
}

/** dataDir 与 enrollment/私钥同级同规：0700 普通目录，软链/宽松权限直接拒绝。 */
function assertPrivateDir(dir: string, what: string): void {
  // lstat（非 stat）：软链自身不满足 isDirectory，直接拒绝。
  const stats = lstatSync(dir);
  if (!stats.isDirectory() || (stats.mode & 0o077) !== 0) {
    throw new FileListingPublicationError(
      "DATA_DIR_PERMISSIONS",
      `${what} 必须是权限为 0700 的真实目录（拒绝软链/宽松权限）`,
    );
  }
}

/** 草稿/回执文件：0600 普通文件；已存在的软链或宽松权限拒绝读/写。 */
function assertPrivateFile(file: string, what: string): void {
  if (!existsSync(file)) return;
  const stats = lstatSync(file);
  if (!stats.isFile() || (stats.mode & 0o077) !== 0) {
    throw new FileListingPublicationError(
      "DRAFT_FILE_PERMISSIONS",
      `${what} 必须是权限为 0600 的普通文件（拒绝软链/宽松权限）`,
    );
  }
}

function publicationDir(dataDir: string, segment: "drafts" | "receipts"): string {
  if (!existsSync(dataDir)) {
    throw new FileListingPublicationError("DATA_DIR_MISSING", "Runtime dataDir 不存在：无法存取发布草稿");
  }
  assertPrivateDir(dataDir, "Runtime dataDir");
  const root = path.join(dataDir, "listing-publication");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertPrivateDir(root, "发布目录 listing-publication");
  const dir = path.join(root, segment);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertPrivateDir(dir, `发布目录 ${segment}`);
  return dir;
}

/** 原子写 0600：同目录临时文件 + rename（与商品表提交同纪律）；已存在为软链/宽权限则拒绝。 */
function writeAtomic(file: string, value: unknown, what: string): void {
  assertPrivateFile(file, what);
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function readJsonFile(file: string): unknown {
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

/** fresh_until：不晚于 freshDays 窗口，也不晚于商品有效期；秒精度 +00:00。 */
function computeFreshUntil(nowMs: number, validUntil: string, freshDays: number): string {
  const validMs = Date.parse(validUntil);
  const windowMs = nowMs + Math.min(freshDays, MAX_FRESH_DAYS) * 86_400_000;
  const freshMs = Math.min(windowMs, Number.isFinite(validMs) ? validMs : windowMs);
  return new Date(Math.floor(freshMs / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

// Older cloud stores (including 0.12.40) froze a fuller projection.
// It can prove a past operation but is never input to a fresh publish or retry.
const historicalFields = new Set([
  "listing_type", "owner_agent_id", "merchant_id", "source_product_ref", "source_revision",
  "title", "category", "summary", "attributes", "handoff_destination_types",
  "handoff_destination_ref", "fresh_until",
]);
function historicalListing(draft: StoredDraft, item: FileListingPreviewItem): boolean {
  if (draft.scope_id !== undefined || item.create_only !== undefined ||
      item.repair_quarantine !== undefined || item.status !== "ready") return false;
  const { fresh_until, ...body } = item.listing;
  if (typeof fresh_until !== "string" || body.listing_type !== "product" ||
      typeof body.source_revision !== "string" || !body.source_revision.startsWith("file:") ||
      body.category !== item.category || Object.keys(body).some(key => !historicalFields.has(key)) ||
      (body.attributes === undefined) !== (body.summary === undefined) ||
      (body.handoff_destination_ref === undefined) !== (body.handoff_destination_types === undefined) ||
      (body.handoff_destination_types !== undefined &&
        JSON.stringify(body.handoff_destination_types) !== '["external_checkout_url"]')) return false;
  // Expiry constrains the historical snapshot, not when the owner may inspect it.
  const created = Date.parse(draft.created_at);
  const expiry = Date.parse(fresh_until);
  if (!Number.isFinite(created) || !Number.isFinite(expiry) || expiry <= created ||
      expiry - created > MAX_FRESH_DAYS * 86_400_000 ||
      computeFreshUntil(created, fresh_until, MAX_FRESH_DAYS) !== fresh_until) return false;
  const expected = canonicalizeCatalogListing(body, draft.binding.agent_id, draft.binding.merchant_id);
  return canonicalize(expected) === canonicalize(body);
}

/** A repair may not replay a previous normal publish, even when its public content is identical. */
function listingIdempotencyKey(bindingId: string, listingDigest: string, intent?: string): string {
  return `kiwi-listing:${sha256Hex(`${bindingId}:${listingDigest}${intent ? ":" + intent : ""}`)}`;
}

/**
 * Catalog 确定性拒绝码白名单（与 product-publish.ts 的商家指引词汇一致）。
 * 远端错误码是运行时字符串，**绝不原样反射**：白名单之外一律归并为通用码。
 */
const KNOWN_REMOTE_CODES = new Set([
  "LISTINGS_CAPACITY_EXCEEDED",
  "LISTINGS_ENTITLEMENT_SUSPENDED",
  "LISTINGS_ACCOUNT_NOT_READY",
  "LISTINGS_GOVERNANCE_HOLD",
]);

function remoteReceiptCode(remoteCode: string | undefined): string | undefined {
  return remoteCode !== undefined && KNOWN_REMOTE_CODES.has(remoteCode) ? remoteCode : "LISTING_PUBLISH_REJECTED";
}

function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

type ListingChangeKind = "none" | "revision" | "content" | "unknown";

export interface FileListingPublishedItem {
  sku: string;
  listing_id: string;
  publication_state: string;
  change_kind?: ListingChangeKind;
  governance_hold?: number;
  republish_required?: true;
  category?: string;
}

interface PublicationStatus {
  /** Private per-SKU guards for a first publication; never sent to MCP. */
  reserved?: ReadonlySet<string>;
  /** Internal publishing guard. Not returned by the workbench API. */
  catalog_merchant_id?: string;
  results: FileListingPublishedItem[];
  slots?: SignedListingPage["slots"];
  recent_draft_id?: string;
  pending_preview_id?: string;
  scope_id?: string;
}

type RemoteProduct = Record<string, unknown>;

/** 仅比较预览原有的公开字段；来源版本单列，fresh_until 与签名摘要不参与。 */
function compareListing(previous: RemoteProduct, listing: RemoteProduct): Exclude<ListingChangeKind, "unknown"> {
  const content = (record: RemoteProduct) => signedListingDigest({
    title: record["title"] ?? "",
    category: record["category"] ?? "",
    summary: record["summary"] ?? "",
    attributes: record["attributes"] ?? {},
    handoff_destination_ref: record["handoff_destination_ref"] ?? "",
  });
  if (content(previous) !== content(listing)) return "content";
  return (previous["source_revision"] ?? "") === (listing["source_revision"] ?? "") ? "none" : "revision";
}

function indexProducts(rows: RemoteProduct[]): Map<string, RemoteProduct> {
  const bySku = new Map<string, RemoteProduct>();
  for (const row of rows) {
    const sku = String(row["source_product_ref"]);
    if (!bySku.has(sku) || row["publication_state"] === "ACTIVE") bySku.set(sku, row);
  }
  return bySku;
}

function activeProduct(row: RemoteProduct): boolean {
  return row["publication_state"] === "ACTIVE" && !row["governance_hold"] && !row["republish_required"];
}

function canPublish(row: RemoteProduct | undefined, item: FileListingPreviewItem, single: boolean): boolean {
  if (item.create_only) return row === undefined;
  if (!item.repair_quarantine && (row === undefined || activeProduct(row))) return true;
  if (!single || row?.["republish_required"] !== true || typeof row["listing_digest"] !== "string" ||
      !/^[a-f0-9]{64}$/.test(row["listing_digest"]) || row["listing_digest"] === item.listing_digest.slice(7)) return false;
  // Read-side redactions can leave a row ACTIVE. Only a persistent hold needs the repair intent.
  return item.repair_quarantine
    ? row["publication_state"] === "SUSPENDED" && row["governance_hold"] === 2
    : row["publication_state"] === "ACTIVE" && row["governance_hold"] === 0;
}

export function createFileListingPublicationService(options: FileListingPublicationOptions): {
  preview: (selections: readonly FileListingSelection[], actorId?: string) => Promise<FileListingPreview>;
  previewChanges: (categories: readonly FileListingSelection[], actorId?: string) => Promise<{ draft: FileListingPreview | null; missing_categories: string[]; skipped_unready?: Array<{ sku: string; reason: string }>; skipped_inactive: Array<{ sku: string; publication_state: string }> }>;
  commit: (draftId: string, expectedDigest: string, actorId?: string, retry?: ExcelRetry) => Promise<FileListingCommitResult>;
  reconcile: (draftId: string, expectedDigest: string, actorId?: string, forRetry?: boolean) => Promise<FileListingDraftView>;
  getDraft: (draftId: string, actorId?: string) => Promise<FileListingDraftView>;
  listPublished: (actorId?: string, withIdentity?: boolean, reportProgress?: boolean, history?:boolean) => Promise<PublicationStatus>;
  reviewPublications: (actorId: string, reconcile?: boolean, expected?: {merchantId:string;bindingId:string;agentId:string})=>Promise<Record<string,unknown>>;
  buyerTrial?: ReturnType<typeof createBuyerTrial>;
  visibility?: ReturnType<typeof createVisibilityController>;
  checkBatch?: (id: string, digest: string, actorId: string, reportFirst: boolean) => Promise<Map<string,StoreVisibility>>;
  checkBuyer?: (id: string, sku: string, send: boolean, actorId?: string) => Promise<BuyerCheck>;
  recordLaunch?: (event: "saved" | "customer_inquiry" | "stock_overwritten") => void;
} {
  const now = options.now ?? (() => new Date());
  const previewTtlMs = options.previewTtlMs ?? 15 * 60_000;
  const freshDays = Math.min(options.freshDays ?? MAX_FRESH_DAYS, MAX_FRESH_DAYS);
  const sentSignalLimit = options.sentSignalLimit ?? 1000;
  if (!Number.isFinite(previewTtlMs) || previewTtlMs <= 0) {
    throw new FileListingPublicationError("INVALID_OPTIONS", "previewTtlMs 必须是正数");
  }
  if (!Number.isInteger(sentSignalLimit) || sentSignalLimit <= 0) {
    throw new FileListingPublicationError("INVALID_OPTIONS", "sentSignalLimit 必须是正整数");
  }
  const client = new CatalogClient({ baseUrl: options.catalogUrl, ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}) });

  const draftPath = (draftId: string): string => {
    requireNonEmptyText(draftId, "draft_id", "INVALID_DRAFT_ID");
    if (!DRAFT_ID_PATTERN.test(draftId)) {
      throw new FileListingPublicationError("INVALID_DRAFT_ID", "draft_id 格式非法");
    }
    return path.join(publicationDir(options.dataDir, "drafts"), `${draftId}.json`);
  };

  const receiptsPath = (draftId: string): string =>
    path.join(publicationDir(options.dataDir, "receipts"), `${draftId}.receipts.json`);

  /** 只读解析当前可发布绑定；无已发布接入时 fail-closed，不回退 owner token。 */
  const requireActiveBinding = async () => {
    const context = await resolveSignedListingContext({
      dataDir: options.dataDir,
      profile: options.profile,
      catalogBaseUrl: options.catalogUrl,
      ...(options.publicOrigin !== undefined ? { runtimeOrigin: options.publicOrigin } : {}),
      client,
    });
    if (context === null) {
      throw new FileListingPublicationError(
        "LISTING_PUBLISH_NOT_CONNECTED",
        "尚未核实原店的目录绑定和公开名片。请先核对原店开通进度，再发布商品。",
      );
    }
    return context;
  };

  const currentRules = (): readonly TradePlatformRule[] | undefined =>
    options.platformRulesProvider?.() ?? options.platformRules;

  const loadTable = () =>
    loadProductTableSnapshot(options.productsFile, options.profile.owner_id, currentRules());

  // A first listing must be quotable. Already-active listings can still mirror a
  // local pause, so pausing a product never leaves a stale "active" entry.
  function firstListingBlock(p: CloudProductRecord, active: boolean, ms: number): string | undefined {
    if (p.test) return "PRODUCT_TEST_ONLY";
    if (options.discoveryOnly && active && p.status === "paused") return;
    if (p.status !== "active") return "PRODUCT_PAUSED";
    if (Date.parse(p.valid_until) <= ms) return "PRODUCT_EXPIRED";
  }

  async function preview(selections: readonly FileListingSelection[], actorId?: string): Promise<FileListingPreview> {
    if (!Array.isArray(selections) || selections.length === 0) {
      throw new FileListingPublicationError(
        "INVALID_SELECTION",
        "selections 不能为空；本内核只发布显式选定的 SKU，不做隐式全表发布",
      );
    }
    const seen = new Set<string>();
    const cleaned = selections.map((selection) => {
      const sku = requireNonEmptyText(selection?.sku, "selection.sku", "INVALID_SELECTION").trim();
      if (seen.has(sku)) {
        throw new FileListingPublicationError("INVALID_SELECTION", `selections 中存在重复 SKU：${sku}`);
      }
      seen.add(sku);
      const category = requireNonEmptyText(selection?.category, `selection.category（${sku}）`, "CATEGORY_REQUIRED").trim();
      if (selection.repair_quarantine && (!options.discoveryOnly || selections.length !== 1)) {
        throw new FileListingPublicationError("INVALID_SELECTION", "修正隔离内容须单独确认");
      }
      if (selection.create_only && (!options.discoveryOnly || !actorId || selection.repair_quarantine))
        throw new FileListingPublicationError("INVALID_SELECTION", "首次发布必须核实原店。");
      return { sku, category, repair: selection.repair_quarantine === true, create: selection.create_only === true };
    });

    const binding = await requireActiveBinding();
    const snapshot = loadTable();
    const nowMs = now().getTime();
    const bySku = new Map<string, CloudProductRecord>(snapshot.records.map((record) => [record.sku, record]));

    const existing = indexProducts(options.discoveryOnly ? (await readPublished(binding)).results : []);
    const items = cleaned.map(({ sku, category, repair, create }) => {
      const record = bySku.get(sku);
      if (record === undefined) {
        throw new FileListingPublicationError("SKU_UNKNOWN", `SKU 不在文件商品表中：${sku}`);
      }
      const previous = existing.get(sku);
      const blocked = firstListingBlock(record, previous !== undefined && activeProduct(previous), nowMs);
      if (blocked) throw new FileListingPublicationError(blocked, "仅可首发有效期内的正式在售商品");
      const item = publicationItem(record, category, binding, nowMs, repair, create);
      if (!canPublish(previous, item, selections.length === 1)) {
        throw new FileListingPublicationError(repair ? "REPAIR_REQUIRED" : "LISTING_INACTIVE", "商品当前状态不允许发布");
      }
      return item;
    });
    return storeDraft(items, snapshot.digest, binding, nowMs, actorId);
  }

  type ActiveBinding = Awaited<ReturnType<typeof requireActiveBinding>>;

  type Signal = Parameters<CatalogClient["reportLaunchSignal"]>[2];
  // Bounded dedupe: evict the oldest key when over capacity instead of clearing
  // the whole set — a full clear would re-report signals that were already sent.
  const sentSignals = new Map<string, true>();
  function rememberSentSignal(key: string): void {
    while (sentSignals.size >= sentSignalLimit) {
      const oldest = sentSignals.keys().next();
      if (oldest.done) break;
      sentSignals.delete(oldest.value);
    }
    sentSignals.set(key, true);
  }
  async function report(binding: ActiveBinding, signal: Signal): Promise<boolean> {
    const key = [binding.bindingId, signal.event, signal.listing_id, signal.digest].join("|");
    if (sentSignals.has(key)) return true;
    // Activation may occur while an earlier inquiry is in flight. Only a positive
    // acknowledgement may suppress later inquiries, regardless of response order.
    const customer = signal.event === "customer_inquiry";
    if (!customer) rememberSentSignal(key);
    try {
      const receipt = await client.reportLaunchSignal({
        catalogAgentId:binding.agentId, merchantId:binding.merchantId,
        bindingId:binding.bindingId, keyId:binding.keyId,
      },binding.signingIdentity,signal);
      if (customer && receipt.launchStarted) rememberSentSignal(key);
      return true;
    } catch {
      if (!customer) sentSignals.delete(key);
      return false; // Missing telemetry must never change a receipt.
    }
  }

  function recordLaunch(event: "saved" | "customer_inquiry" | "stock_overwritten") {
    if (!options.reserveTest) return;
    // Skip network verification only for a duplicate. A local session cannot authorize a new report.
    if (event === "customer_inquiry") {
      try {
        assertPrivateFile(enrollmentStorePath(options.dataDir), "接入状态");
        const published = readEnrollmentStore(options.dataDir).sessions.filter(s => s.status === "published");
        const current = published.length === 1 ? published[0] : undefined;
        if (current && "binding_id" in current && typeof current.binding_id === "string" &&
            sentSignals.has([current.binding_id, event, "", ""].join("|"))) return;
      } catch { return; }
    }
    void requireActiveBinding().then(binding => report(binding, { event, listing_id: "", digest: "" })).catch(() => {});
  }

  function publicationScope(binding: ActiveBinding, actorId?: string): string {
    return listingScopeKey({
      merchant_id: binding.merchantId, agent_id: binding.agentId, binding_id: binding.bindingId,
      key_id: binding.keyId, runtime_origin: binding.runtimeOrigin,
    }, actorId);
  }

  function matchesScope(draft: StoredDraft, binding: ActiveBinding, actorId?: string): boolean {
    const prior = draft.binding;
    return prior.merchant_id === binding.merchantId && prior.agent_id === binding.agentId &&
      prior.binding_id === binding.bindingId && prior.runtime_origin === binding.runtimeOrigin &&
      prior.key_id === binding.keyId && draft.scope_id === (actorId === undefined ? undefined : publicationScope(binding, actorId));
  }

  async function verifyScope(draft: StoredDraft, actorId?: string): Promise<ActiveBinding> {
    const binding = await requireActiveBinding();
    if (!matchesScope(draft, binding, actorId)) {
      throw new FileListingPublicationError("BINDING_CHANGED", "店主或当前绑定身份与预览不一致");
    }
    return binding;
  }

  function latestPublication(binding: ActiveBinding, actorId?: string): string {
    return path.join(publicationDir(options.dataDir, "receipts"), "recent-" + publicationScope(binding, actorId) + ".json");
  }

  function recentDraftId(binding: ActiveBinding, actorId?: string, preview = false): string | undefined {
    try {
      const file = latestPublication(binding, actorId) + (preview ? ".preview" : "");
      if (!existsSync(file)) return;
      assertPrivateFile(file, "最近发布索引");
      const id = readJsonFile(file);
      if (typeof id !== "string" || !DRAFT_ID_PATTERN.test(id)) return;
      const draft = loadDraft(id);
      if (preview && (Date.parse(draft.expires_at) <= now().getTime() ||
          draft.products_digest !== loadTable().digest || existsSync(receiptsPath(id)))) return;
      if (matchesScope(draft, binding, actorId)) return id;
    } catch { /* An unavailable history index must not hide the current listings. */ }
  }
  function publicationIntent(repair = false, create = false) {
    if (create) return "create_only" as const;
    return options.discoveryOnly ? (repair ? "repair_quarantine" : "update_active") : undefined;
  }

  function publicationItem(record: CloudProductRecord, category: string, binding: ActiveBinding, nowMs: number, repair = false, create = false): FileListingPreviewItem {
    const sku = record.sku;
    const productLink = options.discoveryOnly ? undefined : buildMarketplaceProductLink(
      record.trade_platform,
      record.platform_product_id,
      currentRules(),
    );
    const { overview, ...attributes } = record.public_details ?? {};
    const listing = canonicalizeCatalogListing(
      {
        listing_type: "product",
        source_product_ref: sku,
        title: record.title,
        ...(options.discoveryOnly
          ? { attributes: { trade_platform: record.trade_platform ?? "", status: record.status, listed: true } }
          : record.public_details === undefined ? {} : { summary: overview ?? "", attributes }),
        category,
        source_revision: options.discoveryOnly || record.public_details_revision === undefined ? `file:${record.updated_at}`
          : `file:${record.updated_at}:qa:${record.public_details_revision}`,
        ...(productLink === undefined ? {} : {
          handoff_destination_types: ["external_checkout_url"],
          handoff_destination_ref: productLink,
        }),
        ...(options.discoveryOnly ? {} : { fresh_until: computeFreshUntil(nowMs, record.valid_until, freshDays) }),
      },
      binding.agentId,
      binding.merchantId,
    );
    const listingDigest = signedListingDigest(listing);
    return {
      sku,
      category,
      status: "ready" as const,
      listing,
      listing_digest: listingDigest,
      idempotency_key: listingIdempotencyKey(binding.bindingId, listingDigest, publicationIntent(repair, create)),
      ...(create ? { create_only: true as const } : {}),
      ...(repair ? { repair_quarantine: true } : {}),
    };
  }

  function storeDraft(items: FileListingPreviewItem[], productsDigest: string, binding: ActiveBinding, nowMs: number, actorId?: string): FileListingPreview {
    const stamp = new Date(nowMs).toISOString();
    const draftId = `flp_${nowMs.toString(36)}_${randomBytes(6).toString("hex")}`;
    const base: Omit<StoredDraft, "digest"> = {
      kind: "file_listing_publication",
      schema_version: FILE_LISTING_PUBLICATION_SCHEMA_VERSION,
      draft_id: draftId,
      created_at: stamp,
      expires_at: new Date(nowMs + previewTtlMs).toISOString(),
      products_digest: productsDigest,
      ...(actorId !== undefined ? { scope_id: publicationScope(binding, actorId) } : {}),
      binding: {
        agent_id: binding.agentId,
        merchant_id: binding.merchantId,
        binding_id: binding.bindingId,
        key_id: binding.keyId,
        runtime_origin: binding.runtimeOrigin,
      },
      items,
    };
    const draft: StoredDraft = { ...base, digest: previewDigest(base) };
    writeAtomic(draftPath(draftId), draft, "发布草稿");
    writeAtomic(latestPublication(binding, actorId) + ".preview", draftId, "待核对的商品预览");
    return deepClone(draft);
  }

  function loadDraft(draftId: string, reviewHistory=false): StoredDraft {
    const file = draftPath(draftId);
    assertPrivateFile(file, "发布草稿");
    if (!existsSync(file)) {
      throw new FileListingPublicationError("DRAFT_NOT_FOUND", `发布草稿不存在：${draftId}`);
    }
    let parsed: unknown;
    try {
      parsed = readJsonFile(file);
    } catch {
      throw new FileListingPublicationError("DRAFT_CORRUPTED", "发布草稿文件损坏；请重新预览");
    }
    const draft = parsed as StoredDraft;
    if (draft?.kind !== "file_listing_publication" || draft?.draft_id !== draftId || !Array.isArray(draft?.items)) {
      throw new FileListingPublicationError("DRAFT_CORRUPTED", "发布草稿内容不合法；请重新预览");
    }
    // 完整性重验：不信任文件里的 digest 字段本身——重新计算冻结内容的 JCS
    // 摘要并比对，文件损坏/篡改后即使用旧摘要也签不出改变的 payload。
    const { digest: storedDigest, ...frozen } = draft;
    if (typeof storedDigest !== "string" || previewDigest(frozen) !== storedDigest) {
      throw new FileListingPublicationError("DRAFT_CORRUPTED", "发布草稿冻结内容与摘要不符；请重新预览");
    }
    // 逐项核对：payload 摘要、身份归属、幂等键派生链都必须与冻结绑定自洽。
    for (const item of draft.items) {
      if (options.discoveryOnly && !(reviewHistory && historicalListing(draft, item))) {
        const keys = new Set(["listing_type", "owner_agent_id", "merchant_id", "source_product_ref", "source_revision", "title", "category", "attributes"]);
        const attributes = item.listing["attributes"] as Record<string, unknown> | undefined;
        if (Object.keys(item.listing).some((key) => !keys.has(key)) || !attributes ||
            Object.keys(attributes).some((key) => !["trade_platform", "status", "listed"].includes(key)) ||
            typeof attributes["trade_platform"] !== "string" || !["active", "paused"].includes(String(attributes["status"])) || attributes["listed"] !== true) {
          throw new FileListingPublicationError("DRAFT_CORRUPTED", "网关发布范围已调整；请从商品页重新发起发布");
        }
      }
      if ((item.create_only !== undefined && (item.create_only !== true || item.repair_quarantine || !options.discoveryOnly || !draft.scope_id)) ||
          (item.repair_quarantine !== undefined && (item.repair_quarantine !== true || draft.items.length !== 1 || !options.discoveryOnly)) ||
          item.listing["source_product_ref"] !== item.sku || signedListingDigest(item.listing) !== item.listing_digest ||
          item.listing["owner_agent_id"] !== draft.binding.agent_id ||
          item.listing["merchant_id"] !== draft.binding.merchant_id ||
          listingIdempotencyKey(draft.binding.binding_id, item.listing_digest,
            reviewHistory && draft.scope_id===undefined && !item.repair_quarantine ? undefined : publicationIntent(item.repair_quarantine, item.create_only)) !== item.idempotency_key) {
        throw new FileListingPublicationError("DRAFT_CORRUPTED", "发布草稿条目与冻结身份/摘要不一致；请重新预览");
      }
    }
    return draft;
  }

  function loadReceipts(draftId: string): StoredReceipts {
    const file = receiptsPath(draftId);
    assertPrivateFile(file, "发布回执");
    if (!existsSync(file)) {
      return { schema_version: FILE_LISTING_PUBLICATION_SCHEMA_VERSION, draft_id: draftId, updated_at: "", items: {} };
    }
    try {
      const parsed = readJsonFile(file) as StoredReceipts;
      if (parsed?.draft_id !== draftId || parsed.schema_version!==FILE_LISTING_PUBLICATION_SCHEMA_VERSION ||
          typeof parsed?.items !== "object" || parsed.items === null || Array.isArray(parsed.items) ||
          Object.values(parsed.items).some(r=>!r||!Number.isSafeInteger(r.attempts)||r.attempts<0||
            (r.status==="succeeded"?(!r.attempts||typeof r.listing_id!=="string"||!r.listing_id.trim()):
            r.status==="pending"?(!r.attempts||r.code!=="PUBLISH_UNCERTAIN"):
            r.status!=="failed"||typeof r.code!=="string"||!r.code))) {
        throw new Error("shape");
      }
      return parsed;
    } catch {
      // A corrupt receipt cannot prove that an item was never sent.
      throw new FileListingPublicationError("RECEIPT_CORRUPTED","商品发布回执无法核对，请先恢复原记录。");
    }
  }

  /** 回执合并：并发/先后写同一草稿时按状态优先级收敛，后写不覆盖更优回执。 */
  function mergeReceipts(base: StoredReceipts, incoming: StoredReceipts): StoredReceipts {
    const rank: Record<FileListingReceiptItem["status"], number> = { succeeded: 3, failed: 2, pending: 1 };
    const items = { ...base.items };
    for (const [sku, entry] of Object.entries(incoming.items)) {
      const current = items[sku];
      if (current === undefined ||
          rank[entry.status] > rank[current.status] ||
          (entry.status === current.status && entry.attempts > current.attempts)) {
        items[sku] = entry;
      }
    }
    return { ...base, items };
  }

  function confirmedDraft(draftId: string, expectedDigest: string): StoredDraft {
    requireNonEmptyText(expectedDigest, "expected_digest", "DRAFT_DIGEST_MISMATCH");
    const draft = loadDraft(draftId);
    if (expectedDigest !== draft.digest) {
      throw new FileListingPublicationError("DRAFT_DIGEST_MISMATCH", "预览摘要不匹配；请以最新预览的 digest 提交");
    }
    return draft;
  }

  // Only persisted pending attempts may be reconciled. A missing receipt is not evidence of a write.
  function reconcilePending(draft: StoredDraft, receipts: StoredReceipts, remote: Map<string, RemoteProduct>) {
    let changed = false;
    for (const item of draft.items) {
      const previous = receipts.items[item.sku];
      if (previous?.status !== "pending" || !(previous.attempts > 0)) continue;
      const row = remote.get(item.sku);
      if (!row || !activeProduct(row) || row["listing_digest"] !== item.listing_digest.slice(7) ||
          typeof row["listing_id"] !== "string" || !row["listing_id"].trim()) continue;
      receipts.items[item.sku] = { status: "succeeded", listing_id: row["listing_id"],
        publishedDigest: row["listing_digest"], attempts: previous.attempts };
      changed = true;
    }
    if (changed) {
      receipts.updated_at = now().toISOString();
      writeAtomic(receiptsPath(draft.draft_id), receipts, "发布回执");
    }
  }

  function retryRevision(draft: StoredDraft, receipts: StoredReceipts) {
    // Include the attempt counters, even when another attempt produced the same rejection.
    return sha256Hex(canonicalize([draft.digest, deepClone(receipts.items)]));
  }
  async function reconcile(draftId: string, expectedDigest: string, actorId?: string, forRetry=false): Promise<FileListingDraftView> {
    const draft = confirmedDraft(draftId, expectedDigest);
    const binding = await verifyScope(draft, actorId);
    const receipts = loadReceipts(draftId);
    if (options.discoveryOnly && Object.values(receipts.items).some(entry => entry.status === "pending")) {
      const remote = indexProducts((await readPublished(binding)).results);
      reconcilePending(draft, receipts, remote);
    }
    const view = draftView(draft, receipts);
    if (forRetry && actorId && options.discoveryOnly && view.receipts.some(r=>r.status==="failed"))
      view.retryRevision=retryRevision(draft, receipts);
    return view;
  }

  async function commit(draftId: string, expectedDigest: string, actorId?: string, retry?:ExcelRetry): Promise<FileListingCommitResult> {
    const draft = confirmedDraft(draftId, expectedDigest);
    if (Date.parse(draft.expires_at) <= now().getTime()) {
      throw new FileListingPublicationError("PREVIEW_EXPIRED", "预览已过期；请重新预览后提交");
    }
    const binding = await verifyScope(draft, actorId);
    const receiptsFile = receiptsPath(draftId);
    let receipts = loadReceipts(draftId);
    const needsCheck = options.discoveryOnly && draft.items.some(item => receipts.items[item.sku]?.status !== "succeeded");
    const remote = indexProducts(needsCheck ? (await readPublished(binding)).results : []);
    if (Date.parse(draft.expires_at) <= now().getTime()) {
      throw new FileListingPublicationError("PREVIEW_EXPIRED", "预览已过期；请重新预览后提交");
    }
    const snapshot = loadTable();
    if (snapshot.digest !== draft.products_digest) {
      throw new FileListingPublicationError("PRODUCTS_CHANGED", "文件商品表自预览以来已变化；请基于最新商品重新预览");
    }

    // Check fresh eligibility again before the first attempt. Keep previous
    // success receipts even when the quotation window has since closed.
    const localRows = new Map(snapshot.records.map(row => [row.sku, row]));
    // Verify the reviewed receipt while holding the original draft lock.
    // Reject the whole selection if any requested item has since changed.
    const selected=retry ? new Set(retry.skus) : undefined;
    if(retry && selected){
      receipts=loadReceipts(draftId);
      if(!options.discoveryOnly || !actorId || !retry.current() || !selected.size ||
          selected.size!==retry.skus.length || retryRevision(draft,receipts)!==retry.revision ||
          retry.skus.some(sku=>receipts.items[sku]?.status!=="failed" ||
            !draft.items.some(item=>item.sku===sku&&!item.repair_quarantine)))
        throw new FileListingPublicationError("RECEIPT_CHANGED","请核对最新商品发布回执");
    }
    if (needsCheck) reconcilePending(draft, receipts, remote);
    writeAtomic(latestPublication(binding, actorId), draftId, "最近发布索引");
    const results: FileListingReceiptItem[] = [];
    let succeeded = 0;
    let failed = 0;
    let pending = 0;
    for (const item of draft.items) {
      // 并发/重启续办：每项发布前重读回执并合并——同草稿的另一个 commit 已拿到
      // succeeded 的项直接复用，不重发、不覆盖更优回执。
      receipts = mergeReceipts(receipts, loadReceipts(draftId));
      const previous = receipts.items[item.sku];
      if(selected && !selected.has(item.sku)){
        const status=previous?.status??"pending";
        if(status==="succeeded")succeeded++;
        else if(status==="failed")failed++;
        else pending++;
        results.push({sku:item.sku,status,...(previous?.listing_id?{listing_id:previous.listing_id}:{}),
          ...(previous?.code?{code:previous.code}:{})});
        continue;
      }
      if(retry && (!retry.current() || previous?.status!=="failed" ||
          Date.parse(draft.expires_at)<=now().getTime() || loadTable().digest!==draft.products_digest))
        throw new FileListingPublicationError("RECEIPT_CHANGED","请重新核对原批次");
      if (previous?.status === "succeeded") {
        succeeded += 1;
        results.push({ sku: item.sku, status: "succeeded", listing_id: previous.listing_id });
        continue;
      }
      if (options.discoveryOnly && previous?.status === "pending") {
        results.push({ sku: item.sku, status: "pending", code: "PUBLISH_UNCERTAIN" });
        pending++;
        continue;
      }
      const product = localRows.get(item.sku);
      const current = remote.get(item.sku);
      const code = options.discoveryOnly && !canPublish(current, item, draft.items.length === 1) ? "LISTING_INACTIVE"
        : product ? firstListingBlock(product, current !== undefined && activeProduct(current), now().getTime())
        : "SKU_UNKNOWN";
      if (code) {
        failed++;
        results.push({ sku: item.sku, status: "failed", code });
        receipts.items[item.sku] = { status: "failed", code, attempts: previous?.attempts ?? 0 };
        receipts.updated_at = now().toISOString();
        writeAtomic(receiptsFile, receipts, "发布回执");
        continue;
      }
      const attempts = (previous?.attempts ?? 0) + 1;
      if (options.discoveryOnly) {
        receipts.items[item.sku] = {status:"pending", code:"PUBLISH_UNCERTAIN", attempts};
        receipts.updated_at = now().toISOString();
        writeAtomic(receiptsFile,receipts,"发布回执");
      }
      try {
        const receipt = await client.publishSignedListing(
          {
            catalogAgentId: draft.binding.agent_id,
            merchantId: draft.binding.merchant_id,
            bindingId: draft.binding.binding_id,
            idempotencyKey: item.idempotency_key,
            listingDigest: item.listing_digest,
            publicationIntent: publicationIntent(item.repair_quarantine, item.create_only),
            listing: item.listing,
          },
          binding.signingIdentity,
        );
        succeeded += 1;
        receipts.items[item.sku] = { status: "succeeded", listing_id: receipt.listingId, attempts,
          ...(receipt.publishedDigest ? {publishedDigest:receipt.publishedDigest} : {}) };
        results.push({ sku: item.sku, status: "succeeded", listing_id: receipt.listingId });
      } catch (err) {
        const remoteCode = (err as Partial<CatalogClientError>)?.remoteCode;
        // remoteCode=Catalog 的确定性决定（额度/治理/校验）→ failed，且只透出
        // 白名单内的稳定码；其余（网络中断/响应不完整，无法证明未执行）→
        // pending，统一通用码。两者都绝不反射远端/原始错误文本。
        const status: FileListingReceiptItem["status"] =
          typeof remoteCode === "string" && remoteCode !== "" ? "failed" : "pending";
        const code = status === "failed" ? remoteReceiptCode(remoteCode) : "PUBLISH_UNCERTAIN";
        if (status === "failed") failed += 1;
        else pending += 1;
        receipts.items[item.sku] = { status, code, attempts };
        results.push({ sku: item.sku, status, code });
      }
      // 逐项原子落盘：进程在下一项前崩溃，已得到结果的项回执仍在盘上。
      receipts.updated_at = now().toISOString();
      writeAtomic(receiptsFile, receipts, "发布回执");
    }

    const status: FileListingCommitResult["status"] =
      succeeded === draft.items.length
        ? "succeeded"
        : succeeded > 0
          ? "partial"
          : failed > 0 && pending === 0
            ? "failed"
            : "pending";
    return { draft_id: draft.draft_id, digest: draft.digest, status, succeeded, failed, pending, results };
  }

  async function getDraft(draftId: string, actorId?: string): Promise<FileListingDraftView> {
    if (!existsSync(draftPath(draftId))) return { draft: undefined, receipts: [], found: false };
    const draft = loadDraft(draftId);
    if (!matchesScope(draft, await requireActiveBinding(), actorId)) {
      return { draft: undefined, receipts: [], found: false };
    }
    return draftView(draft, loadReceipts(draftId));
  }

  function draftView(draft: StoredDraft, receipts: StoredReceipts): FileListingDraftView {
    return {
      draft: deepClone(draft),
      receipts: draft.items.map((item) => {
        const entry = receipts.items[item.sku];
        return entry === undefined
          ? { sku: item.sku, status: "pending" as const }
          : {
              sku: item.sku,
              status: entry.status,
              ...(entry.listing_id !== undefined ? { listing_id: entry.listing_id } : {}),
              ...(entry.code !== undefined ? { code: entry.code } : {}),
            };
      }),
      found: true,
    };
  }

  async function serializeDraft<T>(draftId: string, operation: () => Promise<T>): Promise<T> {
    const file = draftPath(draftId);
    const previous = draftCommitTails.get(file) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => held);
    draftCommitTails.set(file, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (draftCommitTails.get(file) === tail) draftCommitTails.delete(file);
    }
  }
  async function previewChanges(categories: readonly FileListingSelection[], actorId?: string): Promise<{ draft: FileListingPreview | null; missing_categories: string[]; skipped_unready?: Array<{ sku: string; reason: string }>; skipped_inactive: Array<{ sku: string; publication_state: string }> }> {
    const binding = await requireActiveBinding();
    const published = indexProducts((await readPublished(binding)).results);
    const overrides = new Map(categories.map(({ sku, category }) => [sku, category]));
    const snapshot = loadTable();
    const nowMs = now().getTime();
    const items: FileListingPreviewItem[] = [];
    const missing_categories: string[] = [];
    const skipped_unready: Array<{ sku: string; reason: string }> = [];
    const skipped_inactive: Array<{ sku: string; publication_state: string }> = [];
    for (const record of snapshot.records) {
      if (!options.discoveryOnly && (record.status !== "active" || Date.parse(record.valid_until) <= nowMs)) continue;
      const previous = published.get(record.sku);
      // 保留商家撤回与平台暂停，批量更新不会重新激活这些条目——但必须让
      // 商家看见「跳过了什么」，否则被撤回的 SKU 从此不可见、无任何提示。
      if (previous !== undefined && !activeProduct(previous)) {
        skipped_inactive.push({ sku: record.sku, publication_state: String(previous["publication_state"]) });
        continue;
      }
      const blocked = firstListingBlock(record, previous !== undefined, nowMs);
      if (blocked) {
        skipped_unready.push({ sku: record.sku, reason: blocked });
        continue;
      }
      const category = (overrides.get(record.sku) ?? record.category ?? String(previous?.["category"] ?? "")).trim();
      if (!category) { missing_categories.push(record.sku); continue; }
      const item = publicationItem(record, category, binding, nowMs);
      if (previous === undefined || compareListing(previous, item.listing) !== "none") items.push(item);
    }
    return {
      draft: items.length > 0 ? storeDraft(items, snapshot.digest, binding, nowMs, actorId) : null,
      missing_categories,
      ...(skipped_unready.length ? { skipped_unready } : {}),
      skipped_inactive,
    };
  }

  async function readPublished(binding: ActiveBinding): Promise<SignedListingPage> {
    const results: Record<string, unknown>[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const listed = await client.listSignedListings(
        {
          catalogAgentId: binding.agentId,
          merchantId: binding.merchantId,
          bindingId: binding.bindingId,
          keyId: binding.keyId,
        },
        binding.signingIdentity,
        { limit: 100, ...(cursor !== undefined ? { cursor } : {}) },
      );
      for (const record of listed.results) {
        if (String(record["listing_type"] ?? "") !== "product") continue;
        const sku = String(record["source_product_ref"] ?? "");
        if (sku === "") continue;
        results.push(record);
      }
      cursor = listed.nextCursor;
      if (cursor === undefined || cursor === "") return { results, ...(listed.slots ? { slots: listed.slots } : {}) };
      if (seenCursors.has(cursor)) {
        throw new FileListingPublicationError("CATALOG_LISTINGS_INCOMPLETE", "Kiwi网关商品列表分页重复，无法完整核对发布状态");
      }
      seenCursors.add(cursor);
    }
    throw new FileListingPublicationError("CATALOG_LISTINGS_INCOMPLETE", "Kiwi网关商品记录超过 100 页，无法完整核对发布状态");
  }

  async function listPublished(actorId?: string, withIdentity = false, reportProgress = true, history = false): Promise<PublicationStatus> {
    const binding = await requireActiveBinding();
    const { results: records, slots } = await readPublished(binding);
    const recent = recentDraftId(binding, actorId);
    const pending = recentDraftId(binding, actorId, true);
    const bySku = new Map<string, CloudProductRecord>();
    try {
      const local = loadTable().records;
      for (const product of local) bySku.set(product.sku, product);
      if (reportProgress && options.reserveTest) {
        if (local.some(p => !p.test)) void report(binding,{event:"saved",listing_id:"",digest:""});
        const live = new Set(records.filter(r => r["publication_state"] === "ACTIVE").map(r => r["source_product_ref"]));
        if (local.some(p => p.test && live.has(p.sku))) void report(binding,{event:"test_published",listing_id:"",digest:""});
      }
    } catch { /* Reading the private table must not obscure public status. */ }
    const nowMs = now().getTime();
    function changeKind(row: RemoteProduct): ListingChangeKind {
      const local = bySku.get(String(row["source_product_ref"]));
      if (!local || !activeProduct(row) || row["source_product_ref"] !== local.sku ||
          ["listing_id", "title", "category", "source_revision"].some(key => typeof row[key] !== "string" || !row[key].trim()) ||
          ["summary", "handoff_destination_ref"].some(key => row[key] !== undefined && typeof row[key] !== "string")) return "unknown";
      const attributes = row["attributes"];
      if (attributes !== undefined && (!attributes || typeof attributes !== "object" || Array.isArray(attributes))) return "unknown";
      try {
        const category = (local.category ?? String(row["category"])).trim();
        return compareListing(row, publicationItem(local, category, binding, nowMs).listing);
      } catch { return "unknown"; } // 单件投影失败不影响其他目录记录。
    }
    let reserved:ReadonlySet<string>|undefined;
    if (history) {
      if (!actorId || !options.discoveryOnly) throw Error("Missing owner publication history");
      const current = await requireActiveBinding();
      if (publicationScope(current,actorId)!==publicationScope(binding,actorId)) throw Error("Binding changed");
      const state = inspectPublicationWork({
        dir:options.dataDir, scope:publicationScope(binding,actorId), now:now().getTime(),
        tableDigest:loadTable().digest, draft:(id)=>{
          const draft=loadDraft(id,true);
          if(!matchesScope(draft,binding,draft.scope_id===undefined?undefined:actorId))throw Error("Unverified scope");
          return draft;
        },
      });
      reserved=state.reserved;
    }
    return { ...(reserved ? {reserved} : {}), ...(withIdentity ? {catalog_merchant_id:binding.merchantId} : {}),
      ...(actorId !== undefined ? { scope_id: publicationScope(binding, actorId) } : {}),
      ...(slots ? { slots } : {}), ...(recent ? { recent_draft_id: recent } : {}),
      ...(pending && pending !== recent ? {pending_preview_id: pending} : {}), results: records.map((record) => ({
      sku: String(record["source_product_ref"]),
      listing_id: String(record["listing_id"] ?? ""),
      publication_state: String(record["publication_state"] ?? ""),
      change_kind: changeKind(record),
      ...(record["republish_required"] === true ? { republish_required: true as const } : {}),
      ...(typeof record["governance_hold"] === "number" ? { governance_hold: record["governance_hold"] } : {}),
      ...(typeof record["category"] === "string" ? { category: record["category"] } : {}),
    })) };
  }

  async function checkBatch(id:string, digest:string, actorId:string, reportFirst:boolean) {
    const draft=confirmedDraft(id,digest);
    if(!actorId||!options.discoveryOnly || !draft.scope_id)throw Error("Missing workbook scope");
    await verifyScope(draft,actorId);
    const receipts=loadReceipts(id);
    const expected=draft.items.flatMap(item=>{
      const r=receipts.items[item.sku];
      if(r?.status!=="succeeded"||!r.listing_id)return [];
      const published=r.publishedDigest??item.listing_digest.slice(7);
      if(!/^[0-9a-f]{64}$/.test(published) || typeof item.listing["title"]!=="string")throw Error("Invalid publication receipt");
      return [{sku:item.sku,id:r.listing_id,digest:published,title:item.listing["title"]}];
    });
    if(new Set(expected.map(item=>item.id)).size!==expected.length)throw Error("Ambiguous publication receipt");
    const states=await searchStoreAsBuyer({
      binding:draft.binding,catalogUrl:options.catalogUrl,fetchImpl:options.fetchImpl,
    },expected);
    const verified=await verifyScope(draft,actorId);
    if(retryRevision(draft,receipts)!==retryRevision(draft,loadReceipts(id)))throw Error("Receipts changed");
    const first=expected.find(item=>states.get(item.sku)==="found");
    if(reportFirst && first && receipts.items[first.sku]?.publishedDigest)
      void report(verified,{event:"found",listing_id:first.id,digest:first.digest});
    return states;
  }

  async function checkBuyer(id: string, sku: string, send: boolean, actorId?: string, permit?: () => boolean, reportProgress = true): Promise<BuyerCheck> {
    const draft = loadDraft(id);
    const item = draft.items.find(it => it.sku === sku);
    const verified = await verifyScope(draft, actorId);
    const receipt = loadReceipts(id).items[sku];
    if (!item || receipt?.status !== "succeeded" || !receipt.listing_id) {
      throw new FileListingPublicationError("BINDING_CHANGED", "请先核对本店发布回执");
    }
    // Separate drafts of the same public revision must share a single exclusive reservation.
    const revision = receipt.publishedDigest ?? item.listing_digest.slice(7);
    const key = sha256Hex(JSON.stringify([publicationScope(verified), receipt.listing_id, revision]));
    const file = path.join(publicationDir(options.dataDir, "receipts"), `buyer-${key}.check`);
    const legacy = receiptsPath(id) + "." + sha256Hex(sku) + ".check";
    const target = { binding: draft.binding, catalogUrl: options.catalogUrl, publishedDigest:revision,
      title: String(item.listing["title"]), fetchImpl: options.fetchImpl };
    const result: BuyerCheck = { listing_id:receipt.listing_id, sku, checked_at:now().toISOString(),
      listing_digest:item.listing_digest, keyword:target.title, search:"unknown", inquiry:"not_sent" };
    result.search = await searchAsBuyer(target, result);
    // Keep both the exclusive placeholder and final receipt metadata-only. Never
    // spread an API response into the file or a stored receipt into the API.
    function receiptOnly({listing_id, sku, checked_at, search, inquiry, sent_at, receipt}: BuyerCheck) {
      return {listing_id, sku, checked_at, search, inquiry, sent_at, receipt};
    }
    function note(event: "received" | "found") {
      if (reportProgress && receipt?.publishedDigest && receipt.listing_id) void report(verified, {
        event, listing_id:receipt.listing_id, digest:receipt.publishedDigest,
      });
    }
    if (result.search === "found") note("found");
    if (existsSync(file) || existsSync(legacy)) {
      const source = existsSync(file) ? file : legacy;
      assertPrivateFile(source, "测试询价回执");
      const prior = readJsonFile(source) as BuyerCheck;
      if (prior.sku !== sku || prior.listing_id !== receipt.listing_id) {
        throw new FileListingPublicationError("DRAFT_CORRUPTED", "测试询价回执不匹配");
      }
      if (prior.inquiry === "received") note("received");
      return { ...result, inquiry: prior.inquiry, receipt: prior.receipt, sent_at: prior.sent_at, historical: true };
    }
    if (result.search !== "found") return result;
    const table = loadTable();
    const product = table.records.find(row => row.sku === sku);
    if (!product || product.test || product.status !== "active" || product.title !== target.title ||
        Date.parse(product.valid_until) <= now().getTime()) return { ...result, inquiry:"unavailable" };
    if (!send) return await trialAvailable(target) ? result : { ...result, inquiry:"unavailable" };
    let claimed = false;
    const checked = await sendTrial(target, result, async (messageId, identity) => {
      // Exclusive reservation before any write to the relay. Lost replies or a
      // process crash must not silently produce another customer conversation.
      try {
        await verifyScope(draft, actorId);
        if (loadTable().digest !== table.digest || Date.parse(product.valid_until) <= now().getTime()) return false;
        if ((permit && !permit()) || (options.operating && !options.operating())) return false;
        result.sent_at = now().toISOString();
        writeFileSync(file, JSON.stringify(receiptOnly({ ...result, inquiry:"unknown" })), { flag:"wx", mode:0o600 });
        claimed = true;
        options.reserveTest?.(messageId, identity);
        return true;
      } catch { return false; }
    });
    if (claimed) {
      writeAtomic(file, receiptOnly(checked), "测试询价回执");
      checked.historical = false;
    }
    if (checked.inquiry === "received") note("received");
    if (checked.reply_text) {
      checked.received_at = now().toISOString();
      await verifyScope(draft, actorId);
      if (loadTable().digest !== table.digest) return { ...result, inquiry:checked.inquiry, receipt:checked.receipt, historical:true };
    }
    return checked;
  }

  // No publish, restore or withdrawal call is reachable from this path.
  async function reviewPublications(actorId:string, reconcile=false, expected?:{merchantId:string;bindingId:string;agentId:string}):Promise<Record<string,unknown>> {
    const unknown={status:"unverified",code:"CHECK_PUBLICATION_HISTORY"};
    try{
      if(!actorId||!options.discoveryOnly)return unknown;
      const binding=await requireActiveBinding();
      if(expected&&(binding.merchantId!==expected.merchantId||binding.agentId!==expected.agentId||binding.bindingId!==expected.bindingId))return unknown;
      const scope=publicationScope(binding,actorId);
      // Pre-scope drafts (including 0.12.43 and 0.12.48) used binding+digest keys. Only this
      // original-owner review may read them; ordinary commit remains strict.
      function reviewDraft(id:string,current:ActiveBinding){
        const draft=loadDraft(id,true);
        if(!matchesScope(draft,current,draft.scope_id===undefined?undefined:actorId))
          throw Error("Unverified scope");
        return draft;
      }
      const scan=()=>{
        const snapshot=loadTable();
        if(!snapshot.table||snapshot.table.merchant_id!==binding.merchantId)throw Error("Original store not verified");
        return inspectPublicationWork({dir:options.dataDir,scope,now:now().getTime(),tableDigest:snapshot.digest,
          draft:(id)=>reviewDraft(id,binding)});
      };
      const before=scan();
      if(!reconcile||(!before.outstanding.size&&!before.visibility.some(v=>v.sent)))
        return {...before.summary,recovered_items:0};
      const listing=(await readPublished(binding)).results;
      // Only unique rows with a matching signed ownership context can settle
      // ambiguous writes. A repeated SKU is not evidence of which write landed.
      const remote=new Map<string,RemoteProduct>();
      const duplicates=new Set<string>();
      for(const row of listing){
        const sku=row.source_product_ref;
        if(typeof sku!=="string"||!sku)continue;
        if(remote.has(sku))duplicates.add(sku);
        remote.set(sku,row);
      }
      for(const [sku,row] of remote)if(duplicates.has(sku)||row.merchant_id!==binding.merchantId||
          row.owner_agent_id!==binding.agentId)remote.delete(sku);
      const verified=await requireActiveBinding();
      if(scope!==publicationScope(verified,actorId))return unknown;
      for(const [id,digest] of before.outstanding){
        await serializeDraft(id,async()=>{
          const draft=reviewDraft(id,verified);
          if(draft.digest!==digest)throw Error("Draft changed");
          reconcilePending(draft,loadReceipts(id),remote);
        });
      }
      if(before.visibility.length){
        const table=loadTable().table;
        if(table?.merchant_id!==binding.merchantId)return unknown;
        for(const job of before.visibility){
          if(!job.sent)continue;
          const rows=[...remote.values()].filter(row=>row.listing_id===job.listingId);
          const match=rows[0];
          const record=table.products.find(item=>item.sku===match?.source_product_ref);
          if(rows.length!==1||!match||!record||match.governance_hold!==0||match.republish_required!==false||
            match.publication_state!==(job.action==="restore"?"ACTIVE":"WITHDRAWN")||
            match.listing_digest!==job.after||productRevision(options.profile.owner_id,record)!==job.newLocal)continue;
          const file=path.join(options.dataDir,"listing-operations",job.operation+".json");
          assertPrivateFile(file,"上下架回执");
          if(canonicalize(readJsonFile(file))===canonicalize(job))
            writeFileAtomic(file,JSON.stringify({...job,verified:true}));
        }
      }
      const after=scan();
      return {...after.summary,recovered_items:Math.max(0,before.summary.uncertain_items-after.summary.uncertain_items)};
    }catch{return unknown;}
  }

  // Confirm a signed current listing against a successful publication owned by this actor.
  // Product changes in another batch must not hide the selected SKU's original receipt.
  const buyerTrial = options.discoveryOnly && options.reserveTest && options.operating
    ? createBuyerTrial({
        now, operating: options.operating,
        resolve: async (sku, actor) => {
          const binding = await requireActiveBinding();
          const remote = (await readPublished(binding)).results.filter(row => row.source_product_ref === sku);
          const listing = remote[0];
          const table = loadTable();
          const product = table.records.find(row => row.sku === sku);
          if (remote.length !== 1 || !listing || !activeProduct(listing) || listing.governance_hold !== 0 ||
              listing.republish_required !== false || typeof listing.listing_digest !== "string" ||
              !/^[a-f0-9]{64}$/.test(listing.listing_digest) || !product || product.test ||
              table.table?.merchant_id !== binding.merchantId || listing.title !== product.title) return;
          const match = (id: string) => {
            const r = loadReceipts(id).items[sku];
            if (!r || r.status !== "succeeded" || r.listing_id !== listing.listing_id) return false;
            const draft = loadDraft(id);
            const item = draft.items.find(row => row.sku === sku);
            return !!item && matchesScope(draft, binding, actor) && item.listing.title === listing.title &&
              (r.publishedDigest ?? item.listing_digest.slice(7)) === listing.listing_digest;
          };
          async function findReceipt() {
            const recent = recentDraftId(binding, actor);
            if (recent && match(recent)) return recent;
            const dir = await opendir(publicationDir(options.dataDir, "receipts"));
            const suffix = ".receipts.json";
            let remaining = 20000;
            const deadline = Date.now() + 2000;
            for await (const entry of dir) {
              if (--remaining < 0 || Date.now() > deadline) return;
              if (!entry.name.endsWith(suffix)) continue;
              const id = entry.name.slice(0, -suffix.length);
              if (id !== recent && DRAFT_ID_PATTERN.test(id) && match(id)) return id;
            }
          }
          const id = await findReceipt();
          if (!id) return;
          const revision = sha256Hex(JSON.stringify([
            publicationScope(binding, actor), sku, listing.listing_id, listing.listing_digest, table.digest,
          ]));
          return {
            revision,
            check: (permit) => checkBuyer(id, sku, !!permit, actor,
              permit ? () => permit() && loadTable().digest === table.digest : undefined, !!permit),
          };
        },
      }) : undefined;

  const visibility = options.discoveryOnly && options.operating ? createVisibilityController({
    owner:options.profile.owner_id,dataDir:options.dataDir,operating:options.operating,now,
    save:(table)=>{
      const result=commitProductTable(options.productsFile,options.profile.owner_id,table,currentRules());
      if(loadTable().digest!==result.digest)throw Error("Product state not verified");
    },
    read:async(sku,actor)=>{
      const binding=await requireActiveBinding();
      const page=await readPublished(binding);
      const matches=page.results.filter(row=>row.source_product_ref===sku);
      const item=matches[0];
      const snapshot=loadTable();
      const row=snapshot.records.find(record=>record.sku===sku);
      if(matches.length!==1||!item||!row||!snapshot.table||snapshot.table.merchant_id!==binding.merchantId||
        typeof item.listing_digest!=="string"||!/^[a-f0-9]{64}$/.test(item.listing_digest)||
        typeof item.listing_id!=="string"||!item.listing_id||typeof item.publication_state!=="string"||
        typeof item.governance_hold!=="number"||typeof item.republish_required!=="boolean")return undefined;
      const listingId=item.listing_id;
      const digest=item.listing_digest;
      const context={catalogAgentId:binding.agentId,merchantId:binding.merchantId,bindingId:binding.bindingId,keyId:binding.keyId};
      return {
        scope:publicationScope(binding,actor),table:snapshot.table,row,listingId,digest,
        state:item.publication_state,hold:item.governance_hold!==0||item.republish_required,
        category:row.category||String(item.category??""),slots:page.slots,
        withdraw:(key)=>client.withdrawSignedListing(context,binding.signingIdentity,
          {listingId,idempotencyKey:key,expectedDigest:digest}),
        restoration:(next,category)=>{
          const candidate=publicationItem(next,category,binding,now().getTime());
          return {digest:candidate.listing_digest.slice(7),send:async(key)=>{
            await client.publishSignedListing({...context,idempotencyKey:key,listing:candidate.listing,
              listingDigest:candidate.listing_digest,
              publicationIntent:{action:"restore_withdrawn",listing_id:listingId,expected_digest:digest}},
              binding.signingIdentity);
          }};
        },
      };
    },
  }) : undefined;
  return {
    ...(buyerTrial ? { buyerTrial } : {}),
    ...(visibility?{visibility}:{}),
    preview, previewChanges, getDraft, listPublished, checkBatch, checkBuyer, recordLaunch, reviewPublications,
    commit: (id, digest, actor, retry) => serializeDraft(id, () => commit(id, digest, actor, retry)),
    reconcile: (id, digest, actor, forRetry) => serializeDraft(id, () => reconcile(id, digest, actor, forRetry)),
  };
}
