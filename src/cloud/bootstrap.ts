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
 * 云端 Runtime 启动装配（设计 v0.1.2 §8.1）。
 *
 * 启动顺序（缺任一项即拒绝启动，不静默降级）：
 *   校验平台契约与配置 → 校验商家绑定与状态目录 → 装配商家面（审批/策略/商品/
 *   工具面）→ 构造 A2A 核心（Ledger/幂等/merchant handler）→ 挂载单端口路由 →
 *   **严格**按平台端口监听（占用即失败）→ 自检并输出脱敏启动行。
 *
 * 与自托管形态的差异（全部是云端硬约束）：
 *   - 不启动交互式 CLI、不启动对话内核；
 *   - 不调用 `startA2aNode` 的 catalog 自动注册分支（目录注册由 M4 Enrollment 编排）；
 *   - 端口占用**不换端口**（T013）；
 *   - 权威状态目录必须显式给出且不在制品内（T014）；
 *   - 公网广告地址下弱认证在配置层已被拒绝（T015）。
 */

import { createServer, type Server } from "node:http";
import { parseStaffCheck, runStaffCheck } from "../http/merchant-management/staff-check.js";
import {createAutoQuoteControl,effectiveQuotePolicy,storeFollowupMode} from "./store-auto-quote.js";
import {createStoreQuoteTerms} from "./store-quote-terms.js";
import {createPublicInquiryControl} from "../merchant/public-inquiry.js";
import {createChatReception} from "../merchant/chat-reception.js";
import { createStoreNames } from "./store-names.js";
import { createChatPromotions } from "../merchant/chat-promotions.js";
import { promotionReviews } from "../merchant/promotion-review.js";
import {ownerReview,ownerReceipt} from "../merchant/owner-approval.js";
import {linkedReview, linkedProjection} from "../merchant/linked-review.js";
import {readApprovalReceipt} from "../merchant/approval-receipt.js";
import {createCounterReview,counterDecisionExecutor} from "../merchant/counter-review.js";
import { createStoreBulk } from "./store-bulk.js";
import { createStorePricing } from "./store-pricing.js";
import { createProductPublisher } from "./merchant-excel.js";
import {createPrivateFloor} from "./private-floor.js";
import {createManualCorrections} from "../merchant-core/orders/manual-corrections.js";
import {createPlanBatch} from "../mcp/plan-batch.js";
import {createActivityManager} from "../mcp/manage-activity.js";
import { createStoreRecorder,createOrderReceiptCheck } from "../mcp/store-records.js";
import {storeBindingReference} from "./store-binding-reference.js";
import {openingId} from "./opening-request.js";
import { openingArtifact } from "./opening-artifact.js";
import {conversationInstall} from "./conversation-install.js";
import {desktopReadback} from "./desktop-readback.js";
import { createStoreOpening } from "./store-opening.js";
import { createHash, randomBytes, randomUUID, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { a2aCardSigningIdentity, createA2aNodeCore, createA2aAuthVerifier } from "../a2a/node.js";
import { isOpenInquiryIdentity } from "../a2a/open-inquiry-identity.js";
import type { NonceWriteResult } from "../trust/identity/nonce.js";
import { InquiryNonceStore, type NonceScope, type NonceStoreUnavailable } from "../a2a/inquiry-nonce-store.js";
import { ALIPAY_QR_MAX_BYTES, ALIPAY_QR_MAX_SIDE, AlipayCollectionStore } from "../merchant-core/collection/alipay-store.js";
import { NegotiationApprovalStore } from "../a2a/server/negotiation-approvals.js";
import { createNegotiationOps } from "../merchant/negotiation-ops.js";
import { ALIPAY_PRIVATE_PATH, createAlipayCollectionHttp, createAlipayQrView, hasAlipayReadSignature } from "./alipay-collection-http.js";
import { ALIPAY_QR_VIEW_PATH } from "../handoff/alipay-qr-request.js";
import {createChatObservation} from "../merchant/chat-observation.js";
import {firstDevice} from "./first-device.js";
import {deviceAuthority} from "./device-authority.js";
import {supportsDeviceAuthority} from "./device-continuity.js";
import { OpenInquiryLocalPolicy } from "./access/open-inquiry-policy.js";
import { isWorkbuddyAppOrigin } from "./access/workbuddy-share-link.js";
import { closeDatabase, closeHttpServer, createCleanup, CleanupError } from "../lifecycle/close.js";
import { A2A_SIGNING_KEY_FILE, loadA2aSigningIdentityFromFile, loadOrCreateA2aSigningIdentity, toJwsSigningIdentity } from "../a2a/signing-key.js";
import { publicKeyThumbprint } from "../trust/binding/thumbprint.js";
import { loadProfile, ProfileError } from "../config/profile.js";
import { createMerchantManagementApiHandler,validStoredCollection,validCollectionDetails } from "../http/merchant-management/api.js";
import { MerchantWeixinChannel } from "../merchant/weixin-channel.js";
import { createWorkbenchWeixinOwnerOptions } from "../merchant/weixin-owner-source.js";
import { WeixinOwnerModelSettings } from "../merchant/weixin-owner-model-settings.js";
import { createMerchantFeedApiHandler } from "../http/merchant-feed-api.js";
import { createMerchantFollowApiHandler } from "../http/merchant-follow-api.js";
import { createMerchantEngagementApiHandler } from "../http/merchant-engagement-api.js";
import { createMerchantPrivacyApiHandler } from "../http/merchant-privacy-api.js";
import { MerchantImportDraftStore } from "../http/merchant-management/draft-store.js";
import { createTrustedWorkbenchPageHandler } from "../http/merchant-management/trusted-page.js";
import { MerchantManagementOperationStore } from "../http/merchant-management/operation-store.js";
import { resumeApproval } from "../http/merchant-management/approval-resume.js";
import { WorkbenchConfirmationStore } from "../http/merchant-management/webauthn-confirmation.js";
import {
  WorkbenchReconciliationStore,
  WorkbenchReconciliationWorker,
  committedDecisionOutcomeResult,
  type OperationResult,
} from "../http/merchant-management/reconciliation-worker.js";
import { MutableServiceState } from "../http/merchant-management/service-state.js";
import { WorkbenchEventProjectionStore } from "../http/merchant-management/event-projection.js";
import { MerchantFeedStore } from "../merchant/feed-store.js";
import { MerchantFollowStore } from "../merchant/follow-store.js";
import { MerchantEngagementStore } from "../merchant/engagement-store.js";
import { createNegotiationObserver } from "../merchant/negotiation-observer.js";
import { createOperationsReportBuilder } from "../merchant/operations-report.js";
import {
  recommendedRetentionPolicy,
  WorkbenchRetentionStore,
} from "../privacy/workbench-retention.js";
import { createLocalBackupDeletionHandler } from "../privacy/local-backup-deletion.js";
import { createLedgerPayloadDeletionHandler } from "../privacy/ledger-payload-deletion.js";
import { createBroadcastExecutors } from "../merchant/feed-executors.js";
import { isCurrentGrantAuthorization, MerchantGrantStore } from "../merchant/grant-store.js";
import { createGrantExecutors } from "../merchant/grant-executors.js";
import { MerchantPromotionStore } from "../merchant/promotion-store.js";
import { ClockSafetyStore, probeReferenceClock } from "../merchant/clock-safety.js";
import { createPromotionExecutors } from "../merchant/promotion-executors.js";
import { PromotionBroadcastWorkflowStore } from "../merchant/promotion-broadcast-workflow.js";
import { recoverPromotionBroadcastWorkflows } from "../merchant/promotion-broadcast-recovery.js";
import { createServiceControlExecutors } from "../merchant/service-control-executors.js";
import { calculateWorkbenchQuote } from "../merchant/quote-calculator.js";
import { openMerchantOperationsFacade } from "../merchant-core/ops/facade.js";
import { CustomerDataMaintenance } from "../merchant-core/customer-memory/maintenance.js";
import { MerchantOperationsSurface } from "../merchant-core/ops/surface.js";
import { createOperationAdviceRunner } from "../merchant-core/operations-jobs/advice-runner.js";
import { createRecoveryGatewayVerifierFromEnv } from "../merchant-core/learning/recovery-gateway.js";
import { OperationsScheduler } from "../merchant-core/operations-jobs/scheduler.js";
import { OperationsProjection } from "../merchant-core/operations-jobs/projection.js";
import { DeliveryConsentRepository } from "../merchant-core/customer-delivery/consent-repository.js";
import { buildModel, realStreamFn } from "../runtime/model.js";
import {
  loadGovernanceFeatureFlagsFromEnv,
} from "../merchant-core/context-governance/feature-flags.js";
import {
  initializeGovernanceRuntime,
  type GovernanceRuntime,
  type GovernanceRuntimeEvent,
} from "../merchant-core/ownership/runtime.js";
import { WORKBENCH_CURRENCY_TABLE_VERSION } from "../merchant/application/money.js";
import { OnboardingStore } from "./onboarding/store.js";
import {createStoreQuestions} from "../mcp/store-questions.js";
import { BuyerFollowups } from "../merchant-core/support/buyer-followups.js";
import { findFileProductQaSku, readPublishedCloudProduct } from "./public-product-qa.js";
import { CatalogClient } from "./catalog-client.js";
import { buildMarketplaceProductLink } from "../handoff/marketplace-product-link.js";
import { createEnrollmentChallengeResponder, readEnrollmentStore } from "./binding/enrollment-challenge.js";
import { startEnrollmentHeartbeat, type EnrollmentHeartbeat } from "./binding/enrollment-heartbeat.js";
import {
  catalogPlatformEvidenceAdapter,
  reconcileBinding,
  type CatalogPipelineDeps,
} from "./onboarding/catalog-pipeline.js";
import {
  ManagementError,
  type MerchantProductPage,
  type MerchantProductProjection,
  type PageQuery,
} from "../merchant/application/service.js";
import {
  assembleMerchantRuntime,
  MerchantAssemblyError,
  type MerchantRuntimeAssembly,
} from "../mcp/merchant-runtime-assembly.js";
import {
  createMerchantHttpHandler,
  DEFAULT_MERCHANT_MCP_PATH as MCP_PATH,
} from "../mcp/merchant-server.js";
import { PRODUCT_VERSION } from "../product-cli.js";
import { isManagedRuntimeTrafficEnabled, managedUpgradeClient, managedUpgradeDirectory, whenManagedRuntimeActive } from "./managed-upgrade/ipc.js";
import { openWorkBuddyUpgradeIdentity, type WorkBuddyUpgradeIdentity } from "./managed-upgrade/workbuddy-identity.js";
import {
  CloudConfigError,
  assertNoDemoPriceFallback,
  describeCloudConfig,
  loadCloudConfig,
  type CloudRuntimeConfig,
} from "./config.js";
import { createChallengeResponder } from "./binding/runtime-challenge.js";
import type { BindingChallengeStore } from "./binding/proofs.js";
import { createSingleItem } from "./single-item.js";
import { originalClaimHandler } from "./original-claim.js";
import { createCloudRouter, type CloudRequestListener } from "./http-router.js";
import {
  bindProductTableToCatalog,
  commitProductTable,
  createFileProductSource,
  ensureInitialEmptyProductTable,
  loadProductTableSnapshot,
  ProductTableError,
  type CloudProductSourceHandle,
  type CloudProductRecord,
} from "./product-source.js";
import { runCardPublicationReadiness, runReadiness, type ReadinessInputs, type ReadinessCheckResult, type ReadinessReport } from "./readiness.js";
import {checkPilotState,evaluateChatPilot,chatPilotPage,pilotTargetsStore,pilotCollectionRevision} from "./chat-pilot.js";
import { loadOrCreateMerchantIdentity } from "./merchant-identity.js";
import { MERCHANT_DISPLAY_NAME_PLACEHOLDER, MerchantDisplayNameStore } from "./merchant-display-name.js";
import { createMerchantConnectionService, isAwaitingActivationCode, MerchantConnectError, type MerchantConnectionService } from "./connect-service.js";
import { createProbeHandler } from "../tools/workbuddy-echo.js";
import { StoreInquiryTests } from "./launch-inquiries.js";
import { createFileListingPublicationService } from "./file-listing-publication.js";
import { createTradePlatformRulesCache } from "./trade-platforms-client.js";
import {
  DEFAULT_TRADE_PLATFORM_RULES,
  type TradePlatformRule,
} from "../handoff/trade-platform-rules.js";

/** 回显探针开关（I-01）：只在测试部署上打开，生产默认关闭。 */
function probeEchoEnabled(): boolean {
  return ["1", "true", "on", "yes"].includes(
    String(process.env["KIWI_CLOUD_PROBE_ECHO"] ?? "").trim().toLowerCase(),
  );
}

/** 把 tools 的纯处理器接成 node 的 (req,res) 监听器。 */
function createProbeRequestListener() {
  const handler = createProbeHandler();
  return (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void => {
    void handler(req)
      .then(({ status, body }) => {
        const payload = JSON.stringify(body);
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(Buffer.byteLength(payload)),
          "cache-control": "no-store",
        });
        res.end(payload);
      })
      .catch(() => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end('{"error":"internal"}');
      });
  };
}

/** 云端 A2A 端点路径（设计 §8.2；与自托管根路径不同，便于同端口分发）。 */
export const CLOUD_A2A_PATH = "/a2a";

/** Public management projection of an already validated file-product record. */
export function projectFileProductRecord(
  record: CloudProductRecord,
  _nowMs: number,
  platformRules: readonly import("../handoff/trade-platform-rules.js").TradePlatformRule[] = DEFAULT_TRADE_PLATFORM_RULES,
): MerchantProductProjection {
  return {
    sku: record.sku,
    title: record.title,
    currency: record.currency,
    price: record.price,
    price_unit: record.unit,
    ...(record.trade_platform === undefined ? {} : { trade_platform: record.trade_platform, trade_platform_label: platformRules.find((rule) => rule.id === record.trade_platform)?.label ?? record.trade_platform }),
    ...(record.platform_product_id === undefined ? {} : { platform_product_id: record.platform_product_id }),
    ...(record.trade_platform === undefined ? {} : {
      platform_product_url: buildMarketplaceProductLink(
        record.trade_platform,
        record.platform_product_id,
        platformRules,
      ),
    }),
    category: record.category ?? null,
    stock: record.stock ?? null,
    supply_note: record.supply_note ?? null,
    public_details: record.public_details ?? {},
    test: record.test ?? false,
    min_order_qty: record.moq ?? null,
    valid_until: record.valid_until,
    updated_at: record.updated_at,
    // 上架状态只看商品源 status；valid_until 是报价数据有效期，不改变上架。
    status: record.status === "paused" ? "paused" : "active",
  };
}

export interface CloudBootstrapOptions {
  env?: Record<string, string | undefined>;
  artifactRoot?: string;
  log?: (line: string) => void;
  /** 一次性挑战存储（缺省进程内；多实例/重启场景由调用方注入）。 */
  challengeStore?: BindingChallengeStore;
  /** 目录连接传输注入；生产默认 fetch，本地集成测试使用签名 Catalog 桩。 */
  catalogFetchImpl?: typeof fetch;
  /**
   * 已校验的不可变配置（owned 路径专用）：提供时**不再读盘**，避免同一启动流程里
   * 多次 loadCloudConfig 造成 dataDir/policy/profile 不一致（TOCTOU）。
   */
  config?: import("./config.js").CloudRuntimeConfig;
  /**
   * owned 模式下的真实请求预留（业务转发 / MCP 调用）。
   * 失败必须抛出带 code 的错误：请求在进入路由前被拒绝，不产生业务副作用。
   */
  reserve?: { business: () => void; mcp: () => void };
}

export interface CloudInstance {
  config: CloudRuntimeConfig;
  /** Private parent/child comparison only. Never returned by a public or management endpoint. */
  managedIdentity?: string;
  managedDeviceProof?: () => string | null | undefined;
  /** 已监听的单端口 http server。 */
  server: Server;
  /** 就绪检查入口（/readyz 与自检共用）。 */
  readiness: () => Promise<ReadinessReport>;
  close: () => Promise<void>;
}

/** 启动失败：code 稳定可判（配置错误/装配错误/端口占用等）。 */
export class CloudStartupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CloudStartupError";
    this.code = code;
  }
}

/**
 * 权威状态目录防覆盖（M0 事实 #2）：deploy 是目录上传覆盖同名文件，若状态目录
 * 里出现制品文件（package.json），说明制品被发布到了状态目录之上——权威状态
 * 已在不可知状态，必须拒绝启动而不是继续写。
 */
function assertDataDirNotClobbered(dataDir: string): void {
  const markers = ["package.json"];
  for (const marker of markers) {
    if (existsSync(path.join(dataDir, marker))) {
      throw new CloudStartupError(
        "DATA_DIR_CLOBBERED",
        `状态目录 ${dataDir} 内出现制品文件 ${marker}：制品可能被发布到状态目录之上，` +
          "权威状态不可信，拒绝启动",
      );
    }
  }
}

/** 首次部署时把随部署目录下发的一次性管理员凭据导入权威状态目录。 */
function importAdminBootstrap(
  artifactRoot: string,
  dataDir: string,
  expectedIdentity: { agent_id: string; owner_id: string },
  log: (line: string) => void,
): void {
  const source = path.join(artifactRoot, "admin-bootstrap.json");
  if (!existsSync(source)) return;
  const target = path.join(dataDir, "admin-credentials.json");
  if (existsSync(target)) {
    log("[kiwi-cloud] 已忽略管理员引导文件：状态目录已有凭据\n");
    rmSync(source, { force: true });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(source, "utf8"));
  } catch {
    throw new CloudStartupError("ADMIN_BOOTSTRAP_INVALID", "管理员引导文件不是合法 JSON");
  }
  if (
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>).principal_id !== "string" ||
    typeof (parsed as Record<string, unknown>).merchant_id !== "string" ||
    typeof (parsed as Record<string, unknown>).password_hash !== "string" ||
    !/^scrypt\$16384\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/.test(String((parsed as Record<string, unknown>).password_hash)) ||
    typeof (parsed as Record<string, unknown>).created_at !== "string"
  ) {
    throw new CloudStartupError("ADMIN_BOOTSTRAP_INVALID", "管理员引导文件格式无效");
  }
  if (
    (parsed as Record<string, unknown>).principal_id !== expectedIdentity.agent_id ||
    (parsed as Record<string, unknown>).merchant_id !== expectedIdentity.owner_id
  ) {
    log("[kiwi-cloud] 已忽略管理员引导文件：身份与状态目录不一致\n");
    rmSync(source, { force: true });
    return;
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(target, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(target, 0o600);
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") {
      log("[kiwi-cloud] 已忽略管理员引导文件：状态目录已有凭据\n");
      rmSync(source, { force: true });
      return;
    }
    throw new CloudStartupError("ADMIN_BOOTSTRAP_IMPORT_FAILED", "无法导入管理员引导凭据");
  }
  rmSync(source, { force: true });
  log("[kiwi-cloud] 已导入一次性管理员引导凭据\n");
}

function loadOrCreateFeedCursorKey(dataDir: string): Buffer {
  const file = path.join(dataDir, "feed-cursor.key");
  const read = (): Buffer => {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
    if (key.length !== 32) {
      throw new CloudStartupError(
        "FEED_CURSOR_KEY_INVALID",
        "Feed cursor key must decode to 32 bytes",
      );
    }
    return key;
  };
  if (existsSync(file)) return read();
  const generated = randomBytes(32);
  try {
    writeFileSync(file, `${generated.toString("base64url")}\n`, { mode: 0o600, flag: "wx" });
    return generated;
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return read();
    throw new CloudStartupError("FEED_CURSOR_KEY_WRITE_FAILED", "cannot persist Feed cursor key");
  }
}

/** 权威存储可读写探针：写一行、读回、回滚（不留痕，也不依赖表结构）。 */
function probeAuthoritativeStorage(dataDir: string): ReadinessCheckResult {
  const dbPath = path.join(dataDir, "state.sqlite");
  if (!existsSync(dbPath)) {
    return { ok: false, code: "STORAGE_MISSING" };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    // P2-1 逃逸口（merchant-core/storage/transaction.ts 模块头的逃逸口规则）：
    // 保留手写事务——这里的**主动 ROLLBACK 不是异常路径，而是探针的目的本身**
    // （写后不留痕）。wrapper 的「fn 返回即 commit」语义与探针目标相反。
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS readyz_probe (id INTEGER PRIMARY KEY, at TEXT NOT NULL)");
    db.prepare("INSERT INTO readyz_probe (at) VALUES (?)").run(new Date().toISOString());
    const row = db.prepare("SELECT COUNT(*) AS count FROM readyz_probe").get() as
      { count?: number } | undefined;
    db.exec("ROLLBACK");
    return (row?.count ?? 0) > 0 ? { ok: true } : { ok: false, code: "STORAGE_READBACK_FAILED" };
  } catch {
    // 只回稳定码：细节（路径、锁持有者）留在启动日志，不对外暴露。
    return { ok: false, code: "STORAGE_WRITE_FAILED" };
  } finally {
    try {
      db?.close();
    } catch {
      // 关闭失败不改变结论
    }
  }
}

/** governance 运行时事件的单行日志渲染：稳定原因码，不含客户数据。 */
function describeGovernanceEvent(event: GovernanceRuntimeEvent): string {
  switch (event.type) {
    case "ownership_acquired":
    case "ownership_renewed":
      return `${event.type} fencing=${event.fencing}`;
    case "ledger_registration_failed":
    case "ownership_acquisition_failed":
    case "ownership_renewal_deferred":
    case "ownership_renewal_callback_failed":
    case "ownership_lost":
    case "ownership_release_failed":
      return `${event.type} reason=${event.reason}`;
    default:
      return event.type;
  }
}

/**
 * 启动云端 Runtime。任何拒绝都抛 CloudStartupError / CloudConfigError，
 * 由入口非零退出并打印（绝不带着错误配置对外服务）。
 */
export async function bootstrapCloudRuntime(
  options: CloudBootstrapOptions = {},
): Promise<CloudInstance> {
  const log =
    options.log ??
    ((line: string): void => {
      process.stdout.write(line);
    });
  const config =
    options.config ??
    loadCloudConfig(options.env ?? process.env, {
      ...(options.artifactRoot !== undefined ? { artifactRoot: options.artifactRoot } : {}),
    });

  // 0) M1 收尾（D-M0-09 / 收尾决议 §1.4）：governance 功能开关严格解析。
  //    非法值与试图启用 customer_delivery 一律启动失败，不静默回落；
  //    解析独立于管理面装配，保证默认关闭行为在任何装配模式下一致。
  let governanceFlags;
  try {
    governanceFlags = loadGovernanceFeatureFlagsFromEnv(options.env ?? process.env);
  } catch (err) {
    throw new CloudStartupError(
      "GOVERNANCE_FLAGS_INVALID",
      `governance 功能开关配置非法：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 1) 商家 profile：云端只接受 merchant 角色（buyer 侧由 Catalog/Buyer 通道承载）。
  let profile;
  try {
    profile = loadProfile(config.profilePath);
  } catch (err) {
    if (err instanceof ProfileError) {
      throw new CloudStartupError("PROFILE_LOAD_FAILED", err.message);
    }
    throw err;
  }
  if (profile.role !== "merchant") {
    throw new CloudStartupError(
      "PROFILE_NOT_MERCHANT",
      `云端 Runtime 需要 merchant profile（收到 role=${profile.role}）`,
    );
  }
  // 生产禁演示价回退（设计 §10.2）：演示价会让"商品源失联"看起来像有报价。
  assertNoDemoPriceFallback(profile);
  assertDataDirNotClobbered(config.dataDir);
  const requestedPilot=(options.env??process.env).KIWI_WORKBUDDY_CHAT_PILOT_OWNER?.trim();
  let installed:ReturnType<typeof conversationInstall>;
  try{
    installed=conversationInstall(config,profile);
  }catch{
    throw new CloudStartupError("CHAT_INSTALL_STATE_INVALID","新店会话入口与原应用或店铺状态不符，已停止初始化。");
  }
  // Read once per process. A later replacement on disk does not change
  // which program this process started with.
  const installedArtifact = installed ? openingArtifact(config.artifactRoot, PRODUCT_VERSION) : undefined;
  // Never run first-install initialization in a targeted upgrade with missing state.
  let pilotPrincipal:string|undefined;
  if(requestedPilot&&!installed){
    try {
      if(pilotTargetsStore(config.dataDir,profile.owner_id,requestedPilot))pilotPrincipal=checkPilotState(config,requestedPilot);
    }catch{
      throw new CloudStartupError("CHAT_PILOT_STATE_INVALID","会话试点需要原店完整的身份、密钥、授权库、经营库与商品表。");
    }
  }
  profile = loadOrCreateMerchantIdentity(config.dataDir, profile, {
    merchantNameNeedsUpdate: config.merchantNameNeedsUpdate,
  });
  let privateFloor:ReturnType<typeof createPrivateFloor>|undefined;
  let storeNames: ReturnType<typeof createStoreNames> | undefined;
  let merchantDisplayName: MerchantDisplayNameStore | undefined;
  let httpReady = false;
  let startOpeningWhenListening:(()=>void)|undefined;
  const excelEnabled = ((options.env ?? process.env).KIWI_WORKBUDDY_EXCEL_PUBLISH === "1" ||
    (config.workbuddyOpening !== undefined && config.workbuddyOpening.runtime_owner === profile.owner_id)) &&
    Boolean(config.productsFile && config.catalogUrl && !config.sample);
  const publicMerchantName = () => merchantDisplayName?.publicPreview() ?? profile.name;
  if (!installed&&requestedPilot===profile.owner_id&&(!pilotPrincipal||pilotPrincipal!==profile.agent_id))
    throw new CloudStartupError("CHAT_PILOT_STATE_INVALID","无法核实原店身份，未进入会话试点。");
  if (config.productsFile !== undefined && !config.sample && !pilotPrincipal && (!installed||installed.fresh)) {
    ensureInitialEmptyProductTable(config.productsFile, profile.owner_id);
  }
  importAdminBootstrap(config.artifactRoot, config.dataDir, profile, log);
  const serviceState = MutableServiceState.fromDeclared(options.env?.KIWI_CLOUD_SERVICE_STATE);

  // 2) 商家面装配（审批/策略/商品/RFQ/工具面）；认证走 OAuth（issuer = 公网 origin）。
  const recordsEnabled = !config.sample && ((options.env ?? process.env).KIWI_WORKBUDDY_ACTIVITY_RECORD === "1" ||
    (config.workbuddyOpening !== undefined && config.workbuddyOpening.runtime_owner === profile.owner_id));
  let assembly: MerchantRuntimeAssembly;
  const signedStoreEnabled=excelEnabled && config.a2aAuth.mode==="signature" && config.publicOrigin.startsWith("https://");
  const followupMode=storeFollowupMode(
    options.env?.KIWI_BUYER_FOLLOWUPS??process.env.KIWI_BUYER_FOLLOWUPS, !!installed, signedStoreEnabled,
  );
  const followupEnabled=!!followupMode;
  const productQaEnabled=(options.env?.KIWI_BUYER_PRODUCT_QA??process.env.KIWI_BUYER_PRODUCT_QA)==="1";
  const buyerCases=followupEnabled?new BuyerFollowups(
    path.join(config.dataDir,"a2a"),profile.owner_id,()=>new Date().toISOString(),followupMode==="quotes",
  ):undefined;
  const counterContext=signedStoreEnabled?{
    owner:profile.agent_id,merchantId:profile.owner_id,
    queue:NegotiationApprovalStore.forDataDir(config.dataDir),
    product:(sku:string)=>fileProductSource?.list().find(row=>row.sku===sku),
    policy:()=>assembly.pricingRuntime.reviewedSnapshot().policy,
    operating:()=>serviceState.state==="OPERATING",
  }:undefined;
  let deviceAccess:ReturnType<typeof firstDevice>|undefined;
  let deviceProof: () => string | null | undefined = () => undefined;
  let publicInquiry:ReturnType<typeof createPublicInquiryControl>|undefined;
  let receptionControl:ReturnType<typeof createChatReception>|undefined;
  let counterReview:ReturnType<typeof createCounterReview>|undefined;
  let feedStoreForExecutors: MerchantFeedStore | undefined;
  let grantStoreForExecutors: MerchantGrantStore | undefined;
  let chatPromotions: ReturnType<typeof createChatPromotions> | undefined;
  let promotionStoreForExecutors: MerchantPromotionStore | undefined;
  let promotionWorkflowStoreForExecutors: PromotionBroadcastWorkflowStore | undefined;
  let readinessForServiceControl:
    (() => Promise<{ ready: boolean; checks: Record<string, { ok: boolean }> }>) | undefined;
  try {
    assembly = await assembleMerchantRuntime({
      ...(!config.sample && isWorkbuddyAppOrigin(new URL(config.publicOrigin)) ? {
        workBuddyOwner:{origin:config.publicOrigin,merchantId:profile.owner_id,
          configuredAppId:(options.env??process.env).KIWI_WORKBUDDY_ORIGINAL_APP_ID,
          appId:config.workbuddyOpening?.app_id ?? (options.env??process.env).KIWI_WORKBUDDY_ORIGINAL_APP_ID,
          originalScope:(options.env??process.env).KIWI_WORKBUDDY_ORIGINAL_ACCOUNT_SCOPE,
          publicKeyHex:(options.env??process.env).KIWI_WORKBUDDY_STORE_AUTHORITY_PUBLIC_KEY_HEX},
      } : {}),
      ...(requestedPilot===profile.owner_id&&!installed?{
        onGrantRotation:(previous:string,current:string)=>desktop.rotate(previous,current),
      }:{}),
      excelPublish: excelEnabled,
      buyerQuestions:signedStoreEnabled&&followupEnabled,
      quoteTerms:signedStoreEnabled,
      autoQuote:signedStoreEnabled,
      productRenewal:signedStoreEnabled,
      channelRead:signedStoreEnabled,
      storeNames: signedStoreEnabled && recordsEnabled,
      promotionDrafts: signedStoreEnabled && recordsEnabled,
      buyerTrial: signedStoreEnabled,
      publicInquiry:signedStoreEnabled,
      receptionControl:signedStoreEnabled,
      counterReview:signedStoreEnabled,
      storeActivity: !config.sample,
      manageActivity: signedStoreEnabled && recordsEnabled,
      storeRecords: recordsEnabled,
      profile,
      dataDir: config.dataDir,
      host: config.bindHost,
      port: config.port,
      mcpPath: MCP_PATH,
      authMode: "oauth",
      issuer: config.publicOrigin,
      // cloud bootstrap 自己初始化治理运行时，避免 MCP 装配重复 acquire。
      initializeGovernance: false,
      requireCommittedProductDecisions: true,
      // 云工作台：裸登录后进入 /merchant/；待批准页提供返回工作台入口。
      // 独立 MCP（cli）不传这两项，保持 /admin/pending 与无返回链接。
      adminDefaultNext: "/merchant/",
      adminPendingBackLink: { href: "/merchant/", label: "返回商家工作台" },
      extraExecutors: [
        ...(counterContext?[counterDecisionExecutor(counterContext)]:[]),
        ...createBroadcastExecutors({
          merchantId: profile.owner_id,
          getStore: () => feedStoreForExecutors,
          authorizeExecution: (args) => {
            const authorization = recordValue(args["authorization"]);
            const actorId = String(authorization["actor_id"] ?? "");
            const grants = grantStoreForExecutors;
            if (
              grants === undefined ||
              !isCurrentGrantAuthorization(grants, {
                merchantId: profile.owner_id,
                actorId,
                action: "broadcast.draft",
                snapshot: authorization,
              })
            ) {
              throw new Error("broadcast draft authorization is missing");
            }
          },
          onPublished: (args) => {
            const workflowId =
              typeof args["workflow_id"] === "string" ? args["workflow_id"] : undefined;
            if (workflowId !== undefined) {
              const workflows = promotionWorkflowStoreForExecutors;
              if (workflows === undefined) {
                throw new Error("promotion workflow authority is unavailable");
              }
              workflows.markCompleted(profile.owner_id, workflowId);
            }
          },
        }),
        ...createGrantExecutors({
          merchantId: profile.owner_id,
          getStore: () => grantStoreForExecutors,
        }),
        ...createPromotionExecutors({
          merchantId: profile.owner_id,
          currentProducts: row => chatPromotions?.current(row),
          getStore: () => promotionStoreForExecutors,
          getWorkflowStore: () => promotionWorkflowStoreForExecutors,
          prepareBroadcast: async ({ broadcast, authorization, workflowId }) => {
            const actorId = String(authorization["actor_id"] ?? "");
            const grants = grantStoreForExecutors;
            if (
              grants === undefined ||
              !isCurrentGrantAuthorization(grants, {
                merchantId: profile.owner_id,
                actorId,
                action: "broadcast.draft",
                snapshot: authorization,
              })
            ) {
              throw new Error("broadcast draft authorization changed after promotion approval");
            }
            const prepared = await assembly.service.prepareBroadcastPublish({
              broadcast,
              authorization,
              workflowId,
              reason: "promotion workflow generated broadcast draft",
            });
            return prepared.candidate.candidate_id;
          },
        }),
        ...createServiceControlExecutors({
          state: serviceState,
          readiness: async () => {
            if (readinessForServiceControl === undefined) {
              throw new Error("readiness provider is not configured");
            }
            return await readinessForServiceControl();
          },
        }),
      ],
      log,
    });
  } catch (err) {
    if (err instanceof MerchantAssemblyError) {
      throw new CloudStartupError(`ASSEMBLY_${err.code}`, err.message);
    }
    throw err;
  }

  // 3) A2A 核心：签名身份 + 入站认证（弱模式已在配置层拒绝）。
  //
  // Runtime 身份**始终**创建（M2 §6.3：Runtime 首次启动生成持久密钥，公钥摘要
  // 绑定到开通意图）。即使入站认证用 bearer，绑定/挑战也需要这把持久密钥；
  // 公钥随 Agent Card 公开（非秘密），私钥留在状态目录、不出进程。
  const signingKeyDir = config.dataDir;
  const signingIdentity = loadOrCreateA2aSigningIdentity(signingKeyDir, config.publicOrigin);
  const a2aSigningIdentity = a2aCardSigningIdentity(config.a2aAuth.mode, signingIdentity);
  const bearerToken =
    config.a2aAuth.mode === "bearer"
      ? (options.env ?? process.env)[config.a2aAuth.tokenEnv]
      : undefined;
  const openInquiryPolicy = new OpenInquiryLocalPolicy(config.dataDir, config.publicOrigin);
  let inquiryNonces: InquiryNonceStore | undefined;
  const lastNonceWarning = new Map<string, number>();
  function warnNonceUnavailable(reason: NonceStoreUnavailable | "open", scope: NonceScope): void {
    const time = Date.now();
    const signal = `${reason}|${scope}`;
    const last = lastNonceWarning.get(signal);
    if (last !== undefined && time - last < 60_000) return;
    lastNonceWarning.set(signal, time);
    log(`[kiwi-cloud] WARNING a2a_nonce_store_unavailable reason=${reason} scope=${scope}; requests fail closed\n`);
  }
  function checkCloudNonce(key: string, scope: "signed" | "open_inquiry"): NonceWriteResult {
    try {
      inquiryNonces ??= new InquiryNonceStore(config.dataDir, { onUnavailable: warnNonceUnavailable });
    } catch {
      warnNonceUnavailable("open", scope);
      return "unavailable";
    }
    return inquiryNonces.record(scope === "signed" ? `signed:${key}` : key, scope);
  }
  function cloudNonceStore(scope: "signed" | "open_inquiry") {
    return {
      record: (key: string) => checkCloudNonce(key, scope),
      checkAndSet: (key: string) => checkCloudNonce(key, scope) === "fresh",
    };
  }
  let collectionStore: AlipayCollectionStore | undefined;
  let alipayQr: ReturnType<typeof createAlipayQrView>;
  const authVerifier = createA2aAuthVerifier({
    mode: config.a2aAuth.mode,
    ...(bearerToken !== undefined ? { bearerToken } : {}),
    signingKeyDir,
    signingKeyId: signingIdentity?.keyid ?? config.publicOrigin,
    advertisedBase: config.publicOrigin,
    ...(config.a2aAuth.mode === "signature" ? {
      signatureNonceStore: cloudNonceStore("signed"),
      openInquiryEnabled: () => !config.a2aKillSwitch && openInquiryPolicy.isEnabled(),
      openInquiryNonceStore: cloudNonceStore("open_inquiry"),
    } : {}),
    // 云端必须按声明 origin 重建目标 URI：平台网关会改写入站 Host（M0 事实 #4）。
    authoritySource: "declared",
    // 陌生调用者准入策略：open 保持兼容；verified/closed 拒绝匿名（见 admission.ts）。
    // 紧急止损时强制 closed，并关闭公开询价会话（见下方 kill switch 日志）。
    admission: config.a2aKillSwitch ? "closed" : config.a2aAdmission,
  });
  log(
    `[kiwi-cloud] A2A 限流：${config.a2aThrottle === undefined ? "未启用" : "已启用（默认/覆盖档位）"}\n`,
  );
  if (config.a2aKillSwitch) {
    log("[kiwi-cloud] ⚠️ A2A 紧急止损已开启：准入强制 closed，公开询价会话关闭\n");
  }
  log(
    `[kiwi-cloud] A2A 准入策略：${config.a2aAdmission}` +
      (config.a2aAdmission === "open"
        ? "（无签名请求将以 anonymous/T0 放行；如不接待陌生买家请设 verified/closed）"
        : "（匿名请求按策略拒绝）") +
      "\n",
  );
  // 商品源：配置文件给了商品表就用"商家上传商品表"路径（设计 §10.1），
  // 否则沿用 HTTP 商品源（shopping-cli 开放层）。两条路径都不含演示价回退。
  // 运营配置的交易平台规则：启动时拉一次作为初始快照；导入/下载模板/商品列表/
  // 发布/报价前按需刷新（catalog 不可达时保留上次成功快照，不回落内置三家）。
  // 刷新走 TTL 缓存：成功后 30s 内直接用快照（买家报价热路径不再每次读取都等
  // catalog），失败后 10s 内不重试（避免每笔报价都吃满 2s 请求超时）。
  const tradePlatformRulesCache = createTradePlatformRulesCache({
    catalogUrl: config.catalogUrl,
    ...(options.catalogFetchImpl !== undefined ? { fetchImpl: options.catalogFetchImpl } : {}),
  });
  await tradePlatformRulesCache.refresh();
  /**
   * Re-read the operator's platform rules. Catalog unreachable keeps the last
   * known-good snapshot: downgrading to the built-in three would make a newly
   * configured platform look invalid, and an operator-disabled platform would
   * silently reappear. Call before every import/list/publish decision so a
   * rules edit takes effect without restarting the instance (within the cache
   * TTL; see createTradePlatformRulesCache).
   */
  const marketplacePlatforms = (): Promise<readonly TradePlatformRule[]> =>
    tradePlatformRulesCache.refresh();
  // Proves possession of this runtime key, never historical WorkBuddy ownership.
  const instanceProof = (nonce: string) => {
    const origin = config.publicOrigin;
    const thumbprint = publicKeyThumbprint(signingIdentity.publicKeyPem);
    const expires = Date.now() + 60_000;
    const message = JSON.stringify(["kiwi.original-instance.v1", origin, thumbprint, PRODUCT_VERSION, nonce, expires]);
    return { origin, thumbprint, version: PRODUCT_VERSION, expires,
      signature: sign(null, Buffer.from(message), signingIdentity.privateKeyPem).toString("hex") };
  };
  let directConnection: MerchantConnectionService | undefined;
  let catalogMerchantIdForProducts: () => string | undefined = () => undefined;
  const fileProductSource: CloudProductSourceHandle | undefined =
    config.productsFile !== undefined
      ? createFileProductSource({
          file: config.productsFile,
          merchantId: profile.owner_id,
          ...(signedStoreEnabled && config.catalogUrl && !config.sample ? {
            expectedCatalogMerchant: () => directConnection
              ? directConnection.getChallengeIdentity()?.merchantId
              : catalogMerchantIdForProducts(),
          } : {}),
          platformRules: tradePlatformRulesCache.current(),
          platformRulesProvider: () => tradePlatformRulesCache.current(),
          refreshPlatformRules: marketplacePlatforms,
        })
      : undefined;
  // 服务可取用性闸门（M4 §5.4/T012 + BD-02）：由可变服务状态驱动——初始值来自
  // 操作者显式环境声明，之后可经管理 API 暂停/恢复（owner + 确认 + 就绪门）。
  //
  // 为什么不接就绪检查：就绪语义与业务可取用性**不是一回事**——就绪里含"探针 SKU
  // 是否配置/商品数据是否新鲜"这类核对项，把它们当成"停业"会让正常营业的商家因探针
  // 没配而被拒绝接待（实测：接就绪后 T018 与"过期商品表"用例当场被拒）。正确映射要
  // 与"过期商品该不该停业"一起决定，属暂停/撤回控制落地时的事；在那之前这里只认
  // **操作者显式声明**的状态，绝不替商家判断。
  const serviceAvailability = {
    check: (): { accepting: true } | { accepting: false; state: string; reason: string } =>
      serviceState.gateCheck(),
  };
  let storeTests: StoreInquiryTests | undefined;
  let filePublication: ReturnType<typeof createFileListingPublicationService> | undefined;
  const core = createA2aNodeCore({
    isStoreTest: (messageId, identity) => storeTests?.matches(messageId, identity) ?? false,
    onCustomerInquiry: () => filePublication?.recordLaunch?.("customer_inquiry"),
    ...(governanceFlags.learning_enabled || governanceFlags.memory_enabled || governanceFlags.jobs_enabled
      ? { assertCustomerWriterOwner: () => {
          if (governanceRuntime === undefined) throw new Error("customer writer not available");
          governanceRuntime.assertOwner();
        } }
      : {}),
    profile,
    // A2A quotes must use the same effective policy that the workbench updates.
    merchantPolicy: signedStoreEnabled ? () => effectiveQuotePolicy(assembly.pricingRuntime, assembly.currentPolicy) : assembly.currentPolicy,
    usePolicyQuoteTtl:signedStoreEnabled,
    enforceAutoQuote:signedStoreEnabled,
    buyerFollowupsEnabled:followupMode,
    buyerProductQaEnabled:productQaEnabled,
    publicMerchantName,
    advertisedBase: config.publicOrigin,
    a2aPath: CLOUD_A2A_PATH,
    dataDir: config.dataDir,
    authVerifier,
    ...(config.a2aAuth.mode === "signature" && new URL(config.publicOrigin).protocol === "https:" ? {
      alipayCollection: { origin: config.publicOrigin, current: () => collectionStore?.current(),
        requestQr: (agreementId) => alipayQr?.issue(agreementId) ?? { status: "unavailable" } },
    } : {}),
    ...(a2aSigningIdentity !== undefined ? { signingIdentity: a2aSigningIdentity } : {}),
    ...(fileProductSource !== undefined ? { productSource: {
      ...fileProductSource.source,
      ...(productQaEnabled && config.catalogUrl !== undefined && !config.sample ? {
        findBuyerQaSku: (question: string) => findFileProductQaSku(fileProductSource, question),
        getPublicProductFacts: readPublishedCloudProduct({
          source: fileProductSource, profile, dataDir: config.dataDir, publicOrigin: config.publicOrigin, catalogUrl: config.catalogUrl,
          ...(options.catalogFetchImpl !== undefined ? { fetchImpl: options.catalogFetchImpl } : {}),
        }),
      } : {}),
    } } : {}),
    ...(serviceAvailability !== undefined ? { serviceAvailability } : {}),
    ...(config.a2aThrottle !== undefined ? { throttle: config.a2aThrottle } : {}),
    promotionPrice: ({ sku, quantity }) => {
      const promotion = promotionStoreForExecutors?.activeForSku(
        profile.owner_id,
        sku,
        quantity,
      )[0];
      return promotion === undefined
        ? undefined
        : {
            promotionId: promotion.promotion_id,
            revision: promotion.revision,
            currency: promotion.unit_price.currency,
            amountMinor: promotion.unit_price.amount_minor,
            endsAt: promotion.ends_at,
          };
    },
  });
  const persistedIdentity = loadA2aSigningIdentityFromFile(path.join(signingKeyDir, A2A_SIGNING_KEY_FILE));
  if (publicKeyThumbprint(persistedIdentity.publicKeyPem) !== publicKeyThumbprint(signingIdentity.publicKeyPem)) {
    await createCleanup([
      { id: "statistics", run: () => core.close({ preserveOwnership: true }) },
      { id: "assembly", run: () => assembly.close() },
      { id: "ownership", after: ["statistics", "assembly"], run: () => core.releaseOwnership() },
    ])();
    throw new CloudStartupError("SIGNING_KEY_CHANGED_DURING_STARTUP", "Runtime key rotated during startup; retry after the rotation completes.");
  }

  // 4) 就绪检查（无敏感值；stale 商品/未配置探针 SKU 都算未就绪，不冒充可用）。
  const probeSku = config.readinessSku;
  const publicationChecks: Omit<ReadinessInputs, "products"> = {
      timeoutMs: config.readinessTimeoutMs,
      identity: () => {
        if (config.a2aAuth.mode === "signature") {
          return signingIdentity !== undefined
            ? { ok: true }
            : { ok: false, code: "IDENTITY_SIGNING_KEY_MISSING" };
        }
        return bearerToken !== undefined
          ? { ok: true }
          : { ok: false, code: "IDENTITY_BEARER_TOKEN_MISSING" };
      },
      storage: () => probeAuthoritativeStorage(config.dataDir),
      policy: () => {
        const current = assembly.policy();
        return current.digest !== "" ? { ok: true } : { ok: false, code: "POLICY_EMPTY" };
      },
  };
  const readiness = async (): Promise<ReadinessReport> =>
    await runReadiness({
      ...publicationChecks,
      products: async () => {
        if (core.productSource === undefined) return { ok: false, code: "PRODUCTS_SOURCE_ABSENT" };
        if (fileProductSource !== undefined) {
          try {
            const products = fileProductSource.list();
            if (products.length === 0) return { ok: false, code: "PRODUCTS_NOT_CONFIGURED" };
            // 显式探针必须可用，但测试 SKU 只证明技术链路，不能代替正式商品。仅 sample 允许用它冒烟。
            if (probeSku !== undefined) {
              const probe = fileProductSource.describeSku(probeSku);
              if (!probe.available) return { ok: false, code: probe.code ?? "PRODUCTS_UNAVAILABLE" };
              if (config.sample || products.some(p => p.sku === probeSku && !p.test)) return { ok: true };
            }
            const candidate = products.find(p => !p.test && p.status === "active" && Date.parse(p.valid_until) > Date.now())
              ?? products.find(p => !p.test);
            if (!candidate) return { ok: false, code: "PRODUCT_TEST_ONLY" };
            const check = fileProductSource.describeSku(candidate.sku);
            return check.available ? { ok: true } : { ok: false, code: check.code ?? "PRODUCTS_UNAVAILABLE" };
          } catch (error) {
            return { ok: false, code: error instanceof ProductTableError ? error.code : "PRODUCTS_UNAVAILABLE" };
          }
        }
        if (probeSku === undefined || probeSku === "") {
          // 未配置探针 SKU：M1 必须用授权真实测试商品，不能凭"进程活着"判就绪。
          return { ok: false, code: "PRODUCTS_PROBE_SKU_UNSET" };
        }
        try {
          const product = await core.productSource.getProduct(probeSku);
          return product !== undefined ? { ok: true } : { ok: false, code: "PRODUCTS_NOT_FOUND" };
        } catch {
          return { ok: false, code: "PRODUCTS_UNREACHABLE" };
        }
      },
    });
  readinessForServiceControl = async () => {
    const report = await readiness();
    return { ready: report.ready, checks: report.checks };
  };

  // 4.5) BD-02：私有管理 API（/merchant/api/*）。会话与 /admin 同源；业务经共用
  //      MerchantApplicationService；权威操作记录落 state.sqlite。管理面未装配
  //      （无 admin 会话）时不挂载——/merchant/api 维持别名/404 旧行为。
  const adminOptions = assembly.serverOptions.admin;
  let storeActivity: import("../mcp/store-activity.js").StoreActivitySource | undefined;
  const productsFilePath = config.productsFile;
  const applyPolicyOverride = assembly.service.policyApplier;
  const weixinEnv = options.env ?? process.env;
  const modelSettings = new WeixinOwnerModelSettings(profile, config.dataDir, weixinEnv);
  let chatPilot = !!installed;
  const weixinChannel = adminOptions === undefined ? undefined : new MerchantWeixinChannel({
    dataDir: config.dataDir,
    merchantId: profile.owner_id,
    modelSettings,
    conversation: createWorkbenchWeixinOwnerOptions({
      flag: weixinEnv.KIWI_WEIXIN_OWNER_PREVIEW,
      conversationEntry: () => chatPilot,
      modelSettings,
      dataDir: config.dataDir,
      adminDir: adminOptions.adminDir,
      merchantId: profile.owner_id,
      agentId: profile.agent_id,
      origin: config.publicOrigin,
      // 文件商品模式不把另一目录的 SKU 或库存视作当前实例的事实。
      ...(fileProductSource === undefined && adminOptions.surface.getExactProduct !== undefined
        ? { readExactProduct: adminOptions.surface.getExactProduct } : {}),
    }),
  });
  let managementDb: DatabaseSync | undefined;
  let upgradeIdentity: WorkBuddyUpgradeIdentity | undefined;
  let merchantApiHandler: CloudRequestListener | undefined;
  let publicFeedHandler: CloudRequestListener | undefined;
  let buyerHandler: CloudRequestListener | undefined;
  let alipayLandingHandler: CloudRequestListener | undefined;
  let approvalWork: Promise<void> | undefined;
  let reconciliationTimer: ReturnType<typeof setInterval> | undefined;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  let bindingReconcileTimer: ReturnType<typeof setInterval> | undefined;
  let directConnectionTimer: ReturnType<typeof setInterval> | undefined;
  let directConnectionWork: Promise<void> | undefined;
  let bindingReconcileWork: Promise<void> | undefined;
  let enrollmentHeartbeat: EnrollmentHeartbeat | undefined;
  let governanceRuntime: GovernanceRuntime | undefined;
  let operationsScheduler: OperationsScheduler | undefined;
  let customerDataMaintenance: CustomerDataMaintenance | undefined;
  // 开关开启但无管理面（无 state.sqlite）时，新功能静默不可用会误导运维：
  // 明确记录「保持关闭」，默认关闭路径行为不变。
  if (
    adminOptions === undefined &&
    (governanceFlags.learning_enabled || governanceFlags.memory_enabled || governanceFlags.jobs_enabled)
  ) {
    log(
      "[kiwi] governance: 功能开关已启用但未装配管理面（state.sqlite）——新功能保持关闭\n",
    );
  }
  if (adminOptions !== undefined) {
    managementDb = new DatabaseSync(path.join(config.dataDir, "state.sqlite"));
    // P2-4：与 merchant-runtime 连接一致。node:sqlite 默认 busy_timeout=0，
    // 并发写者（readiness 探针/备份/第二进程）会让 owner 的 BEGIN IMMEDIATE
    // 立即 SQLITE_BUSY；WAL 允许单写多读。
    managementDb.exec("PRAGMA journal_mode = WAL");
    managementDb.exec("PRAGMA busy_timeout = 5000");
    const displayNames = new MerchantDisplayNameStore(managementDb, profile.owner_id);
    merchantDisplayName = displayNames;
    if (config.a2aAuth.mode === "signature" && new URL(config.publicOrigin).protocol === "https:") {
      collectionStore = new AlipayCollectionStore(managementDb, profile.owner_id);
    }
    // M1 收尾（D-M0-05/D-M0-08）：三个独立迁移账本与 data_grants 在功能装配前
    // 就绪；learning/memory/jobs 任一开启时 CAS 获取实例所有权并心跳续约。
    // 获取失败只关闭新功能并记录原因（X12），现有接待/经营路径保持原行为
    // （设计 §18.2：迁移失败功能保持关闭，原接待继续运行；§1.3：合法询价
    // 必须始终可走现有确定性路径，故不整体拒绝启动）。
    try {
      governanceRuntime = initializeGovernanceRuntime({
        db: managementDb,
        merchantId: profile.owner_id,
        flags: governanceFlags,
        ownerId: `boot_${randomUUID()}`,
        onEvent: (event: GovernanceRuntimeEvent) => log(`[kiwi] governance: ${describeGovernanceEvent(event)}`),
      });
    } catch (err) {
      throw new CloudStartupError(
        "GOVERNANCE_INIT_FAILED",
        `governance 运行时初始化失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    serviceState.attachPersistence(managementDb, profile.owner_id);
    // 商家持续经营（v0.2）：经营计划/机会/方案/跟进共用 state.sqlite；
    // 商家身份由认证主体注入，路由层不再接受请求正文自报 merchant_id。
    const recoveryVerifier = createRecoveryGatewayVerifierFromEnv(process.env);
    const cloudOperationsFacade = openMerchantOperationsFacade({
      db: managementDb,
      merchantId: profile.owner_id,
      now: () => new Date().toISOString(),
      ...(recoveryVerifier !== undefined ? { recoveryVerifier } : {}),
      // P2-3：评测恢复写与会话写一样受单写者栅栏保护；管理 API 的恢复
      // 路由刻意不外包 writeGoverned，栅栏必须由服务内部 guard 提供。
      ...(governanceRuntime !== undefined
        ? { recoveryWriteGuard: (work) => governanceRuntime!.writeUnderOwnership(work) }
        : {}),
    });
    const merchantOperations = new MerchantOperationsSurface({ facade: cloudOperationsFacade });
    const managementContext=signedStoreEnabled && recordsEnabled ? {
      db:managementDb, operations:cloudOperationsFacade, ownerPrincipalId:profile.agent_id, governance:governanceRuntime,
      product:(sku:string)=>fileProductSource?.list().find(p=>p.sku===sku),
    } : undefined;
    if (!config.sample) storeActivity = {
      merchantId: profile.owner_id, ownerPrincipalId: profile.agent_id,
      operations: cloudOperationsFacade, pending: assembly.readPending,
      orderReceipt:createOrderReceiptCheck(managementDb,profile.owner_id,profile.agent_id),
      ...(managementContext ? {manage:createActivityManager(managementContext),batch:createPlanBatch(managementContext)} : {}),
      ...(recordsEnabled ? {record:createStoreRecorder({
        db:managementDb,operations:cloudOperationsFacade,ownerPrincipalId:profile.agent_id,governance:governanceRuntime,
      })} : {}),
    };
    if (governanceRuntime?.active === true) {
      customerDataMaintenance = new CustomerDataMaintenance({
        merchantId: profile.owner_id,
        memory: governanceFlags.memory_enabled,
        learning: governanceFlags.learning_enabled,
        db: managementDb,
        now: () => new Date().toISOString(),
        write: (work) => governanceRuntime!.writeUnderOwnership(work),
        log: (line) => log(line),
      });
      whenManagedRuntimeActive(() => customerDataMaintenance?.start());
    }
    if (
      process.env.KIWI_OPERATIONS_SCHEDULER === "1" &&
      governanceRuntime?.active === true &&
      profile.model?.provider !== undefined &&
      profile.model.provider !== "fake"
    ) {
      const runner = createOperationAdviceRunner({
        streamFn: realStreamFn(),
        model: buildModel(profile),
        ...(profile.model.api_key_env !== undefined
          ? { getApiKey: () => process.env[profile.model.api_key_env as string] }
          : {}),
        now: () => new Date().toISOString(),
      });
      const projection = new OperationsProjection({ db: managementDb, now: () => new Date().toISOString() });
      operationsScheduler = new OperationsScheduler({
        service: cloudOperationsFacade.operationsJobs,
        merchant_id: profile.owner_id,
        prefilter: (rule) => projection.prefilter(rule),
        assertOwner: () => governanceRuntime?.assertOwner(),
        write: (work) => {
          if (governanceRuntime === undefined) throw new Error("governance runtime unavailable");
          return governanceRuntime.writeUnderOwnership(work);
        },
        runner,
        now: () => new Date().toISOString(),
        log: (line: string) => log(line),
      });
      whenManagedRuntimeActive(() => operationsScheduler?.start());
    }

    // 开通向导通道（M4 §5.4 + P3 §4.6）：store 与 /admin 同库；配了 catalog_url 时
    // 接上 Catalog 串联（绑定/发布的权威证据适配器 + DEPLOYED_UNBOUND 后台对账）。
    const onboardingStore = new OnboardingStore(managementDb);
    // 已部署实例自行连接目录，无需伪造平台授权或改写旧部署向导的状态。
    // 活跃旧向导仍由原通道处理，避免两条编排同时改同一份 enrollment。
    if (config.catalogUrl !== undefined && onboardingStore.activeRecord(profile.owner_id) === undefined) {
      directConnection = createMerchantConnectionService({
        dataDir: config.dataDir, catalogUrl: config.catalogUrl, publicOrigin: config.publicOrigin,
        ...(config.accessShareLink !== undefined ? { accessShareLink: config.accessShareLink } : {}),
        a2aAuthMode: config.a2aAuth.mode,
        ...(options.catalogFetchImpl !== undefined ? { fetchImpl: options.catalogFetchImpl } : {}),
        beforePublish: async (binding) => {
          const usesOwnedProductTable = productsFilePath !== undefined && !config.sample;
          const report = usesOwnedProductTable ? await runCardPublicationReadiness(publicationChecks) : await readiness();
          if (!report.ready) throw new MerchantConnectError("CATALOG_RUNTIME_NOT_READY", "名片发布前的运行时检查未通过");
          if (usesOwnedProductTable) {
            try {
              bindProductTableToCatalog(productsFilePath, profile.owner_id, binding.merchantId);
            } catch (error) {
              if (!(error instanceof ProductTableError)) throw error;
              throw new MerchantConnectError("PRODUCT_TABLE_INVALID", "商品表无法校验或与当前商家不匹配");
            }
          }
        },
      });
      const connection = directConnection;
      const advance = config.workbuddyOpening && productsFilePath ? createStoreOpening({
        request: config.workbuddyOpening,
        connection, dataDir: config.dataDir, ownerId: profile.owner_id, origin: config.publicOrigin,
        currentStoreName: publicMerchantName, operating: () => serviceState.state === "OPERATING",
        newTable: () => {
          const table = loadProductTableSnapshot(productsFilePath,profile.owner_id,tradePlatformRulesCache.current()).table;
          return table !== undefined && !table.merchant_id && table.products.length === 0;
        },
      }) : () => connection.reconcile();
      let directRunning = false;
      let ticksSincePublishedCheck = 0;
      let lastSummaryPublished = false;
      const tickConnection = (): void => {
        // 审查 P2：启动快照之外，运行期向导出现 active 记录时必须停掉直连
        // 编排——两套 enrollment 编排并行会竞速同一 origin/key。
        if (onboardingStore.activeRecord(profile.owner_id) !== undefined) {
          if (directConnectionTimer !== undefined) {
            clearInterval(directConnectionTimer);
            directConnectionTimer = undefined;
          }
          return;
        }
        if (directRunning || (config.workbuddyOpening && !httpReady)) return;
        // 审查 P2：published 会话每 5s 无条件打一次 Catalog 公开读（约 17k/天）。
        // 已发布稳定后降为 60s 复查一次；onboarding（preparing/authorized/bound）
        // 仍按 5s 推进。显式 reconcile（用户操作）不受此节流影响。
        ticksSincePublishedCheck += 1;
        if (lastSummaryPublished && ticksSincePublishedCheck < 12) return;
        directRunning = true;
        directConnectionWork = advance()
          .then((summary) => {
            lastSummaryPublished = summary.status === "published";
            ticksSincePublishedCheck = 0;
          })
          .catch(() => log("[kiwi-cloud] 目录连接尚待核验，请按原店铺查询开通进度。\n"))
          .finally(() => { directRunning = false; });
      };
      whenManagedRuntimeActive(() => {
        directConnectionTimer = setInterval(tickConnection, 5_000);
        directConnectionTimer.unref();
        if(config.workbuddyOpening&&!httpReady)startOpeningWhenListening=tickConnection;
        else tickConnection();
      });
    }
    catalogMerchantIdForProducts = () => {
      const active = onboardingStore.activeRecord(profile.owner_id);
      if (active === undefined) return undefined;
      const state = readEnrollmentStore(config.dataDir).sessions
        .map((session) => session as typeof session & { owner_ref?: string; merchant_id?: string })
        .find((session) => session.owner_ref === active.recordId &&
          ["bound", "published"].includes(session.status));
      return typeof state?.merchant_id === "string" && state.merchant_id.trim() !== ""
        ? state.merchant_id
        : undefined;
    };
    type OnboardingChannel = NonNullable<
      Parameters<typeof createMerchantManagementApiHandler>[0]["onboarding"]
    >;
    let onboardingChannel: OnboardingChannel = { store: onboardingStore, enrollmentStateDir: config.dataDir };
    if (config.catalogUrl !== undefined) {
      const catalogPipeline: CatalogPipelineDeps = {
        store: onboardingStore,
        dataDir: config.dataDir,
        client: new CatalogClient({ baseUrl: config.catalogUrl }),
        identity: {
          signingIdentity: toJwsSigningIdentity(signingIdentity),
          keyId: signingIdentity?.keyid ?? config.publicOrigin,
        },
        // runtime_origin 只取自 KIWI_CLOUD_PUBLIC_ORIGIN（loadCloudConfig 已强校验）。
        runtimeOrigin: config.publicOrigin,
        // 单代次实例（与 M2 挑战应答的 currentGeneration 同值）；代次切换属 BD-05。
        generation: 1,
        serviceEpoch: 1,
        // 名片与 A2A server 自发的 well-known 卡同源（name/securityScheme 对齐 node.ts）。
        card: {
          get name() { return publicMerchantName() ?? "Kiwi 商家"; },
          description: "采购方 Agent 可发现并向本店发送询价；本服务仅按商家已配置规则报价。",
          get providerOrganization() { return publicMerchantName() ?? "商家"; },
          version: "1.0.0",
          ...(a2aSigningIdentity !== undefined
            ? {
                securityScheme: {
                  name: "kiwi-signature",
                  type: "kiwi-http-message-signature",
                  keyid: a2aSigningIdentity.keyid,
                  publicKeyPem: a2aSigningIdentity.publicKeyPem,
                  algorithm: a2aSigningIdentity.algorithm,
                },
              }
            : {}),
        },
        serviceCheck: async () => {
          const catalogMerchantId = catalogMerchantIdForProducts();
          if (catalogMerchantId !== undefined && productsFilePath !== undefined && !config.sample) {
            bindProductTableToCatalog(productsFilePath, profile.owner_id, catalogMerchantId);
          }
          const report = await readiness();
          const failed = Object.entries(report.checks)
            .filter(([, result]) => !result.ok)
            .map(([name]) => name);
          return { ok: report.ready, detail: failed.join(", ") || "not ready" };
        },
        // 后台对账的单次等待窗口：短超时、多次 tick，不长时间占住事件循环。
        awaitOptions: { timeoutMs: 10_000, pollIntervalMs: 2_000 },
      };
      onboardingChannel = {
        store: onboardingStore,
        enrollmentStateDir: config.dataDir,
        platformEvidence: catalogPlatformEvidenceAdapter(catalogPipeline),
      };
      // Catalog device enrollment：授权页确认后，绑定、就绪检查和名片发布由后台
      // 按持久状态续办；商家不需要再次批准同一份公开信息。
      let reconcileRunning = false;
      let awaitingHintLogged = false;
      const bindingReconcileTick = (): void => {
        if (reconcileRunning) return;
        const active = onboardingStore.activeRecord(profile.owner_id);
        if (active === undefined || !["DEPLOYED_UNBOUND", "BOUND", "VERIFYING", "READY_TO_PUBLISH"].includes(active.status)) return;
        reconcileRunning = true;
        bindingReconcileWork = reconcileBinding(active, catalogPipeline)
          .then((outcome) => {
            if (outcome.kind === "awaiting_portal_confirmation") {
              if (!awaitingHintLogged) {
                log("[kiwi-cloud] 等待商家本人在 Catalog 授权页核对目录授权。\n");
                awaitingHintLogged = true;
              }
            } else {
              awaitingHintLogged = false;
              log(
                `[kiwi-cloud] 绑定已在门户确认（binding_id=${outcome.confirmed.bindingId}），` +
                  `开通记录推进到 ${outcome.record.status}\n`,
              );
            }
          })
          .catch(() => {
            awaitingHintLogged = false;
            log("[kiwi-cloud] 绑定对账暂未完成，请查询原店开通进度。\n");
          })
          .finally(() => {
            reconcileRunning = false;
          });
      };
      whenManagedRuntimeActive(() => {
        bindingReconcileTimer = setInterval(bindingReconcileTick, 30_000);
        bindingReconcileTimer.unref();
        bindingReconcileTick();
      });
    }
    const workbenchConfirmations = new WorkbenchConfirmationStore({ db: managementDb });
    let verifiedStore: (()=>Promise<string|undefined>)|undefined;
    let orderCorrection:import("../http/merchant-management/order-correction.js").OrderCorrectionAccess|undefined;
    if(signedStoreEnabled&&directConnection&&productsFilePath){
      const connection=directConnection;
      const currentBinding=async()=>{
          const active=await connection.getVerifiedBinding();
          if(!active?.cardRevision||active.runtimeOrigin!==config.publicOrigin||
             active.keyThumbprint!==publicKeyThumbprint(signingIdentity.publicKeyPem)||
             !(Date.parse(active.expiresAt)>Date.now())||
             loadProductTableSnapshot(productsFilePath,profile.owner_id,tradePlatformRulesCache.current()).table?.merchant_id!==active.merchantId)
            return;
          return storeBindingReference(active);
      };
      verifiedStore=currentBinding;
      const deviceKey=(options.env??process.env).KIWI_WORKBUDDY_DEVICE_AUTHORITY_PUBLIC_KEY_HEX;
      const capable=()=>supportsDeviceAuthority(config.artifactRoot, PRODUCT_VERSION, import.meta.url);
      const authority=deviceKey!==undefined && !capable() ? null : deviceAuthority(managementDb, {
        merchantId:profile.owner_id,actorId:profile.agent_id,origin:config.publicOrigin,
      },deviceKey,publicKeyThumbprint(signingIdentity.publicKeyPem));
      deviceProof=()=>authority===undefined ? undefined : authority && capable() ? authority.proof() : null;
      deviceAccess=firstDevice({
        authority,
        file:(options.env??process.env).KIWI_WORKBUDDY_FIRST_DEVICE_GRANT_FILE,
        recoveryFile:(options.env??process.env).KIWI_WORKBUDDY_DEVICE_RECOVERY_GRANT_FILE,
        dataDir:config.dataDir,artifactRoot:config.artifactRoot,origin:config.publicOrigin,
        merchantId:profile.owner_id,actorId:profile.agent_id,confirmations:workbenchConfirmations,currentBinding,
      });
      if(storeActivity&&managementContext&&recordsEnabled){
        const store=createManualCorrections({db:managementDb,actor:profile.agent_id,merchant:profile.owner_id,
          governance:managementContext.governance,originalVerified:createOrderReceiptCheck(managementDb,profile.owner_id,profile.agent_id)});
        storeActivity.correction=store.summary;
        orderCorrection={store,origin:config.publicOrigin,owner:profile.agent_id,binding:currentBinding};
      }
    }
    const approvalDb=managementDb;
    const ownerContext=()=>({actor:profile.agent_id,merchant:profile.owner_id,grants:grantStore,feed:feedStore,clock:clockSafety});
    const reviewOwner = (id:string,resumingApproval=false) => {
      if(!signedStoreEnabled || !storeActivity || !fileProductSource)return;
      const candidate=adminOptions.surface.getCandidate?.(id);
      if(candidate?.candidate_id===id)return ownerReview(candidate,{...ownerContext(),resumingApproval});
    };
    const reviewLinked = (id:string,resumingApproval=false) => {
      if(!signedStoreEnabled || !storeActivity || !fileProductSource) return;
      const candidate=adminOptions.surface.getCandidate?.(id);
      if(!candidate || candidate.candidate_id!==id)return;
      return linkedReview(candidate,{
        resumingApproval,actor:profile.agent_id,merchant:profile.owner_id,workflows:promotionWorkflowStore,grants:grantStore,
        clock:clockSafety,promotions:promotionStore,feed:feedStore,
        approvedPromotion:(parent,operation)=>{
          const prior=adminOptions.surface.getCandidate?.(parent);
          if(!prior || prior.candidate_id!==parent || prior.tool!=="kiwi_workbench_promotion_publish" ||
             prior.arguments.workflow_id!==candidate.arguments.workflow_id) return false;
          const proof=readApprovalReceipt(approvalDb,profile.owner_id,profile.agent_id,prior);
          return "operation_id" in proof && proof.operation_id===operation &&
            proof.decision==="approve" && proof.operation_status==="succeeded";
        },
      });
    };
    if(signedStoreEnabled && storeActivity && fileProductSource){
      const db=managementDb;
      storeActivity.approval=(id)=>{
        const candidate=adminOptions.surface.getCandidate?.(id);
        if(!candidate||candidate.candidate_id!==id)throw Error("Unknown approval");
        const receipt = readApprovalReceipt(db,profile.owner_id,profile.agent_id,candidate);
        if ("operation_id" in receipt || receipt.candidate_status !== "pending_approval") {
          if ("operation_id" in receipt && receipt.operation_status==="succeeded" && receipt.decision==="approve" &&
              typeof candidate.arguments.workflow_id==="string") {
            const flow=promotionWorkflowStore.get(profile.owner_id,candidate.arguments.workflow_id);
            if (flow?.broadcast_requested && flow.promotion_candidate_id===id &&
                candidate.tool==="kiwi_workbench_promotion_publish" && flow.promotion_id===candidate.arguments.promotion_id) {
              if(flow.broadcast_candidate_id && ["broadcast_pending","completed","partial"].includes(flow.status)) {
                const next=adminOptions.surface.getCandidate?.(flow.broadcast_candidate_id);
                if(next?.tool==="kiwi_workbench_broadcast_publish" && next.principal_id===profile.agent_id &&
                   next.arguments.workflow_id===flow.workflow_id && next.candidate_id===flow.broadcast_candidate_id)
                  return {...receipt, linked_candidate_id:next.candidate_id};
              }
              if(flow.status==="partial")return {...receipt, linked_partial:true};
            }
            if (flow?.broadcast_candidate_id===id && candidate.tool==="kiwi_workbench_broadcast_publish") {
              const saved=feedStore.getOperation(profile.owner_id,receipt.operation_id);
              if (!saved || saved.operation_kind!=="broadcast_publish" || saved.broadcast_id!==candidate.arguments.broadcast_id)
                throw Error("Feed operation not verified");
              return {...receipt,feed_recorded:true};
            }
          }
          if("operation_id" in receipt && receipt.operation_status==="succeeded" && receipt.decision==="approve" &&
             workbenchConfirmations.snapshotForOperation(receipt.operation_id)?.owner_review){
            const recorded=ownerReceipt(candidate,receipt.operation_id,ownerContext());
            if(!recorded)throw Error("Operation not verified");
            return {...receipt,...recorded};
          }
          return receipt;
        }
        const owned=reviewOwner(id);
        if(owned)return {...receipt,owner_kind:owned.kind,owner_reject:owned.reject,
          ...(owned.hold ? {owner_hold:owned.hold}:{owner_approve:owned.approve})};
        const linked = reviewLinked(id);
        if(linked)return {...receipt,...linkedProjection(linked)};
        const review = promotionReviews(candidate, profile.owner_id, profile.agent_id, {
          currentProducts: row => chatPromotions?.current(row),
          promotions: promotionStore, workflows: promotionWorkflowStore, clock: clockSafety,
        });
        return { ...receipt, ...review };
      };
    }
    const managementOperations = new MerchantManagementOperationStore({ db: managementDb });
    if(signedStoreEnabled&&directConnection){
      const connection=directConnection;
      publicInquiry=createPublicInquiryControl({
        owner:profile.agent_id,merchantId:profile.owner_id,state:serviceState,readiness,
        admissionOpen:!config.a2aKillSwitch&&config.a2aAdmission!=="closed",
        inspect:change=>connection.inspectPublicInquiry(change),
      });
    }
    const resumeDb=managementDb;
    if(signedStoreEnabled) receptionControl=createChatReception({
      owner:profile.agent_id,merchantId:profile.owner_id,state:serviceState,core:assembly.service,
      confirmations:workbenchConfirmations,operations:managementOperations,readiness,
      resumeReceipt:(id:string)=>{
        const candidate=assembly.service.getCommand(id);
        if(!candidate || candidate.tool!=="kiwi_workbench_service_resume" || candidate.risk!=="service_resume")return;
        return readApprovalReceipt(resumeDb,profile.owner_id,profile.agent_id,candidate);
      },
      pendingResumes:()=>assembly.readPending()
        .filter(candidate=>candidate.tool==="kiwi_workbench_service_resume" && Date.parse(candidate.expires_at)>Date.now())
        .map(candidate=>{
          const receipt=readApprovalReceipt(resumeDb,profile.owner_id,profile.agent_id,candidate);
          return {candidate,decided:"operation_id" in receipt};
        }),
    });
    if(counterContext)counterReview=createCounterReview({...counterContext,core:assembly.service,confirmations:workbenchConfirmations});
    const reconciliationStore = new WorkbenchReconciliationStore({ db: managementDb, merchantId:profile.owner_id });
    const clockSafety = new ClockSafetyStore({ db: managementDb, alerts: reconciliationStore });
    const workbenchCursorKey = loadOrCreateFeedCursorKey(config.dataDir);
    if (collectionStore !== undefined && !config.a2aKillSwitch) {
      alipayQr = createAlipayQrView({ origin: config.publicOrigin, key: workbenchCursorKey,
        current: () => collectionStore?.current() });
    }
    const feedStore = new MerchantFeedStore({
      db: managementDb,
      cursorKey: workbenchCursorKey,
    });
    const grantStore = new MerchantGrantStore({ db: managementDb });
    const followStore = new MerchantFollowStore({ db: managementDb });
    const engagementStore = new MerchantEngagementStore({ db: managementDb });
    const retentionStore = new WorkbenchRetentionStore({
      db: managementDb,
      deletionHandlers: {
        "negotiation-ledger": createLedgerPayloadDeletionHandler({
          dir: path.join(config.dataDir, "a2a"),
        }),
        "controlled-backup": createLocalBackupDeletionHandler({
          dataDir: config.dataDir,
          backupsDir: path.join(config.dataDir, "backups"),
        }),
      },
    });
    const retentionProcessor = String(
      (options.env ?? process.env).KIWI_RETENTION_PROCESSOR ?? "",
    ).trim();
    const retentionBasis = String((options.env ?? process.env).KIWI_RETENTION_BASIS ?? "").trim();
    const retentionReviewAt = String(
      (options.env ?? process.env).KIWI_RETENTION_REVIEW_AT ?? "",
    ).trim();
    if (retentionProcessor !== "" && retentionBasis !== "" && retentionReviewAt !== "") {
      retentionStore.configurePolicy(
        recommendedRetentionPolicy({
          processor: retentionProcessor,
          basis: retentionBasis,
          reviewAt: retentionReviewAt,
        }),
      );
    }
    const promotionStore = new MerchantPromotionStore({ db: managementDb, clockSafety });
    const promotionWorkflowStore = new PromotionBroadcastWorkflowStore({ db: managementDb });
    if(verifiedStore&&governanceRuntime&&fileProductSource&&signedStoreEnabled&&counterContext){
      const products=fileProductSource;
      privateFloor=createPrivateFloor({db:managementDb,merchant:profile.owner_id,actor:profile.agent_id,
        origin:config.publicOrigin,runtime:assembly.pricingRuntime,products:()=>products.list(),
        governance:governanceRuntime,promotions:promotionStore,clock:clockSafety,binding:verifiedStore,
        counters:()=>counterContext.queue.list(undefined,true)});
    }
    const eventProjectionStore = new WorkbenchEventProjectionStore({
      db: managementDb,
      cursorKey: workbenchCursorKey,
    });
    feedStoreForExecutors = feedStore;
    grantStoreForExecutors = grantStore;
    if (signedStoreEnabled && recordsEnabled && directConnection?.readPublishedName && governanceRuntime) {
      const catalog = directConnection.readPublishedName.bind(directConnection);
      storeNames = createStoreNames({
        actor:profile.agent_id, merchant:profile.owner_id, db:managementDb, names:displayNames,
        fallback:profile.name ?? MERCHANT_DISPLAY_NAME_PLACEHOLDER, runtimeName:publicMerchantName,
        catalog, governance:governanceRuntime,
      });
    }
    if (signedStoreEnabled && recordsEnabled && fileProductSource && productsFilePath && governanceRuntime) {
      chatPromotions = createChatPromotions({
        db: managementDb, merchant: profile.owner_id, actor: profile.agent_id,
        promotions: promotionStore, clock: clockSafety, governance: governanceRuntime,
        products: () => {
          const records = loadProductTableSnapshot(productsFilePath,profile.owner_id,tradePlatformRulesCache.current());
          const rows = readEnrollmentStore(config.dataDir).sessions.filter(s => s.status === "published" && s.runtime_origin === config.publicOrigin);
          const current = rows.length === 1 ? rows[0] as import("./connect-service.js").ConnectionSession : undefined;
          if (!current || !config.catalogUrl || current.catalog_origin !== new URL(config.catalogUrl).origin ||
              typeof current.binding_id !== "string" || !current.binding_id || typeof current.merchant_id !== "string" ||
              !current.merchant_id || typeof current.catalog_agent_id !== "string" || !current.catalog_agent_id ||
              current.key_thumbprint !== publicKeyThumbprint(signingIdentity.publicKeyPem) ||
              current.merchant_id !== records.table?.merchant_id) return;
          return {rows:records.records, binding:JSON.stringify([current.merchant_id,current.catalog_agent_id,current.binding_id,current.binding_version,current.key_thumbprint])};
        },
        policy: () => assembly.pricingRuntime.reviewedSnapshot().policy,
      });
    }
    promotionStoreForExecutors = promotionStore;
    promotionWorkflowStoreForExecutors = promotionWorkflowStore;

    const referenceTimeUrl = String(
      (options.env ?? process.env).KIWI_REFERENCE_TIME_URL ?? "",
    ).trim();
    if (referenceTimeUrl !== "") {
      const referenceUrl = requireSecureProbeUrl(referenceTimeUrl, "KIWI_REFERENCE_TIME_URL");
      let clockProbeRunning = false;
      const probeClock = (): void => {
        if (clockProbeRunning) return;
        clockProbeRunning = true;
        void probeReferenceClock(clockSafety, {
          merchantId: profile.owner_id,
          referenceUrl,
        })
          .catch(() => {
            log("[kiwi-cloud] reference clock probe failed; prior clock-safety state retained\n");
          })
          .finally(() => {
            clockProbeRunning = false;
          });
      };
      whenManagedRuntimeActive(() => {
        clockTimer = setInterval(probeClock, 60_000);
        clockTimer.unref();
        probeClock();
      });
    } else {
      log(
        "[kiwi-cloud] KIWI_REFERENCE_TIME_URL is unset; time-sensitive promotion writes remain paused\n",
      );
    }

    await recoverPromotionBroadcastWorkflows({
      merchantId: profile.owner_id,
      matchesPublication: (candidateId, operationId) => {
        const snapshot=workbenchConfirmations.snapshotForOperation(operationId);
        return snapshot?.merchant_id===profile.owner_id && snapshot.candidate_id===candidateId &&
          snapshot.decision==="approve" && snapshot.tool==="kiwi_workbench_promotion_publish";
      },
      workflows: promotionWorkflowStore,
      promotions: promotionStore,
      grants: grantStore,
      listPending: () => adminOptions.surface.listPending(),
      getCandidate: (candidateId) => adminOptions.surface.getCandidate?.(candidateId),
      prepareBroadcast: async ({ broadcast, authorization, workflowId }) => {
        const prepared = await assembly.service.prepareBroadcastPublish({
          broadcast,
          authorization,
          workflowId,
          reason: "startup recovery for published promotion",
        });
        return prepared.candidate.candidate_id;
      },
    });
    publicFeedHandler = createMerchantFeedApiHandler({
      merchantId: profile.owner_id,
      store: feedStore,
    });
    const authenticateBuyerRequest = async (
      request: import("node:http").IncomingMessage,
      body?: Buffer,
    ) => {
      const socketTls = request.socket as { encrypted?: boolean };
      return await authVerifier.verify({
        remoteAddress: request.socket.remoteAddress,
        authorizationHeader: request.headers.authorization,
        method: request.method ?? "",
        url: request.url ?? "",
        scheme: socketTls.encrypted === true ? "https" : "http",
        headers: request.headers,
        body,
      });
    };
    const asVerifiedBuyer = (result: Awaited<ReturnType<typeof authenticateBuyerRequest>>) => {
      if (
        !result.authenticated ||
        result.identityVerified !== true ||
        typeof result.identity !== "string" ||
        result.identity.trim() === "" ||
        isOpenInquiryIdentity(result.identity)
      ) {
        return undefined;
      }
      return {
        merchantId: profile.owner_id,
        buyerPrincipalId: result.identity,
      };
    };
    const resolveVerifiedBuyer = async (request: import("node:http").IncomingMessage, body?: Buffer) =>
      asVerifiedBuyer(await authenticateBuyerRequest(request, body));
    const followHandler = createMerchantFollowApiHandler({
      merchantId: profile.owner_id,
      store: followStore,
      resolveBuyer: resolveVerifiedBuyer,
    });
    const engagementHandler = createMerchantEngagementApiHandler({
      merchantId: profile.owner_id,
      store: engagementStore,
      broadcastExists: (broadcastId) =>
        feedStore.getBroadcast(profile.owner_id, broadcastId) !== undefined,
      resolveBuyer: async (request, body) => await resolveVerifiedBuyer(request, body),
    });
    const privacyHandler = createMerchantPrivacyApiHandler({
      merchantId: profile.owner_id,
      store: retentionStore,
      resolveBuyer: resolveVerifiedBuyer,
    });
    const alipay = collectionStore === undefined || core.resolveAlipayCollection === undefined ? undefined : createAlipayCollectionHttp({
      merchantId: profile.owner_id,
      verifyBuyer: async (request, body) => {
        if (config.a2aKillSwitch || !hasAlipayReadSignature(request.headers["signature-input"])) return undefined;
        const result = await authenticateBuyerRequest(request, body);
        return result.protocolCode === "temporarily_unavailable" ? result.protocolCode : asVerifiedBuyer(result);
      },
      lookup: core.resolveAlipayCollection,
      current: () => collectionStore?.current(),
    });
    if (alipay !== undefined) {
      alipayLandingHandler = (request, response) => {
        const pathname = new URL(request.url ?? "/", "http://buyer.internal").pathname;
        if (pathname === ALIPAY_QR_VIEW_PATH && alipayQr !== undefined) alipayQr.page(request, response);
        else alipay.landing(request, response);
      };
    }
    buyerHandler = (request, response) => {
      const pathname = new URL(request.url ?? "/", "http://buyer.internal").pathname;
      if (pathname === ALIPAY_PRIVATE_PATH && alipay !== undefined) alipay.privateDetails(request, response);
      else if (pathname === "/buyer/v1/follow") followHandler(request, response);
      else if (pathname.startsWith("/buyer/v1/privacy-requests")) {
        privacyHandler(request, response);
      } else engagementHandler(request, response);
    };
    const upgradeClient = config.managedUpgrades ? managedUpgradeClient() : undefined;
    if (upgradeClient) {
      const privateDir = managedUpgradeDirectory(config.dataDir);
      const env = options.env ?? process.env;
      const credentialsFile = env.KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE ?? path.join(privateDir, "workbuddy-oauth.json");
      try {
        if (existsSync(credentialsFile)) {
          upgradeIdentity = openWorkBuddyUpgradeIdentity({
            directory: path.join(privateDir, "identity"),
            origin: config.publicOrigin,
            env: { KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: credentialsFile },
          });
        }
      } catch {
        log("[kiwi-cloud] 后台升级未启用：请核对私有 WorkBuddy OAuth 配置。\n");
      }
    }
    if (productsFilePath !== undefined && config.catalogUrl !== undefined && !config.sample) {
      const registry = new StoreInquiryTests(managementDb);
      storeTests = registry;
      filePublication = createFileListingPublicationService({
        discoveryOnly:true, dataDir:config.dataDir, productsFile:productsFilePath, profile,
        operating:()=>serviceState.state==="OPERATING",
        catalogUrl: config.catalogUrl, publicOrigin:config.publicOrigin,
        platformRules:tradePlatformRulesCache.current(),
        platformRulesProvider: () => tradePlatformRulesCache.current(),
        reserveTest: (message, identity) => registry.reserve(message, identity),
        ...(options.catalogFetchImpl !== undefined ? {fetchImpl:options.catalogFetchImpl} : {}),
      });
    }
    merchantApiHandler = createMerchantManagementApiHandler({
      ...(upgradeClient && upgradeIdentity
        ? { managedUpgrade: { ownerActorId: profile.agent_id, identity: upgradeIdentity, client: upgradeClient } } : {}),
      deploymentConfigExport: {
        artifactRoot: config.artifactRoot,
        ownerActorId: profile.agent_id,
        audit: (entry) => {
          // 审计只含摘要与主体，不含导出文件内容。
          log(`[kiwi-cloud] 部署配置导出 audit=${JSON.stringify(entry)}\n`);
        },
      },
      ...(weixinChannel !== undefined ? { weixinChannel } : {}),
      merchantId: profile.owner_id,
      merchantName: profile.name ?? MERCHANT_DISPLAY_NAME_PLACEHOLDER,
      dialogTools: fileProductSource !== undefined,
      orderCorrection,privateFloor,
      ...(storeNames ? { displayReview: {owner:profile.agent_id, run:storeNames.ownerReview} } : {}),
      merchantDisplayName: {
        current: () => displayNames.current(),
        needsPublicName: () => publicMerchantName() === MERCHANT_DISPLAY_NAME_PLACEHOLDER,
        save: (name) => {
          // A wizard record alone does not freeze a name. Both onboarding paths
          // persist the generated authorization preview in the enrollment store.
          const setPublicName = publicMerchantName() === MERCHANT_DISPLAY_NAME_PLACEHOLDER &&
            onboardingStore.activeRecord(profile.owner_id)?.status !== "PUBLISHED" &&
            !readEnrollmentStore(config.dataDir).sessions.some((session) =>
              session.runtime_origin === config.publicOrigin &&
              ["preparing", "authorized", "bound", "published", "paused"].includes(session.status));
          displayNames.save(name, setPublicName);
        },
      },
      // 单代次实例（与 M2 挑战应答的 currentGeneration 同值）；代次切换属 BD-05。
      generation: () => 1,
      runtimeVersion: PRODUCT_VERSION,
      sessions: adminOptions.sessions,
      ...(adminOptions.secureCookies === true ? { secureCookies: true } : {}),
      allowedOrigins: [config.publicOrigin],
      ...(collectionStore === undefined ? {} : {
        alipayCollection: collectionStore,
        alipayCollectionOwnerActorId: profile.agent_id,
        alipayNegotiationApprovals: createNegotiationOps({
          ledgerDir: path.join(config.dataDir, "a2a"),
          approvals: NegotiationApprovalStore.forDataDir(config.dataDir),
          merchantId: profile.owner_id,
          version: PRODUCT_VERSION,
        }),
      }),
      listPending: () => adminOptions.surface.listPending(),
      reviewOwner: (id,actor) => actor===profile.agent_id ? reviewOwner(id) : undefined,
      reviewLinked: (id,actor) => actor===profile.agent_id ? reviewLinked(id) : undefined,
      reviewPromotion: (id, actor, decision) => actor === profile.agent_id
        ? storeActivity?.approval?.(id)?.["promotion_" + decision] : undefined,
      reviewProductRejection:(id,actor)=>actor===profile.agent_id?storeActivity?.approval?.(id)?.reject_review:undefined,
      mintCandidateConfirmation: (input) => adminOptions.store.createConfirmation(input),
      executeDecision: async (input) => {
        if (input.approve) {
          await adminOptions.surface.executeApproved(
            input.candidateId,
            input.actorId,
            input.confirmationRef,
          );
        } else {
          await adminOptions.surface.rejectCandidate(
            input.candidateId,
            input.actorId,
            input.confirmationRef,
          );
        }
      },
      policy: () => {
        const current = assembly.policy();
        return current.digest === ""
          ? undefined
          : { version: current.version, digest: current.digest };
      },
      policyCurrent: () => assembly.currentPolicy(),
      merchantOperations,
      operationsSchedulerAvailable: () => operationsScheduler !== undefined && governanceRuntime?.active === true,
      deliveryConsent: new DeliveryConsentRepository({ db: managementDb, now: () => new Date().toISOString() }),
      ...(governanceRuntime.active ? {
        governance: {
          flags: governanceFlags,
          write: <T>(work: () => T) => governanceRuntime!.writeUnderOwnership(work),
        },
      } : {}),
      ...(filePublication ? {fileListingPublication:filePublication} : {}),
      // 商品投影/导入：仅在配置了商品表文件时可用；ProductTableError → 503
      //（不让「表不可读」伪装成「无商品」）。价格即商品表的 major units（元），
      // 与 MerchantProductSource 契约同单位，不经换算（金额单位红线）。
      ...(fileProductSource !== undefined && productsFilePath !== undefined
        ? {
            ...(verifiedStore ? {productJson:{
              owner:profile.agent_id, origin:config.publicOrigin, dataDir:config.dataDir, binding:verifiedStore,
              table:()=>loadProductTableSnapshot(productsFilePath,profile.owner_id,tradePlatformRulesCache.current()).table,
            }} : {}),
            fileStaffCheck: { list: fileProductSource.list, describeSku: fileProductSource.describeSku },
            products: async (query: PageQuery): Promise<MerchantProductPage> => {
              let records;
              try {
                records = fileProductSource.list();
              } catch (err) {
                if (err instanceof ProductTableError) {
                  throw new ManagementError(
                    "unavailable",
                    `product table unavailable (${err.code})`,
                  );
                }
                throw err;
              }
              const offset =
                query.cursor !== undefined
                  ? Math.max(0, Number.parseInt(query.cursor, 10) || 0)
                  : 0;
              const limit = Math.min(Math.max(query.limit ?? 50, 1), 100);
              const nowMs = Date.now();
              const items = records.slice(offset, offset + limit).map((record) => projectFileProductRecord(record, nowMs, tradePlatformRulesCache.current()));
              return {
                items,
                next_cursor: offset + limit < records.length ? String(offset + limit) : null,
              };
            },
            productsImport: {
              currentTable: () => {
                const snapshot = loadProductTableSnapshot(
                  productsFilePath,
                  profile.owner_id,
                  tradePlatformRulesCache.current(),
                );
                return { digest: snapshot.digest, records: snapshot.records };
              },
              prepareTable: async (table) => {
                let catalogMerchantId: string | undefined;
                if (directConnection !== undefined) {
                  const verified = await directConnection.getVerifiedBinding();
                  const summary = await directConnection.getSummary();
                  if (verified === null && summary.bindingId !== null) {
                    throw new ProductTableError("CATALOG_BINDING_UNAVAILABLE", "目录绑定暂无法核验，商品表保持不变，请稍后重试。");
                  }
                  catalogMerchantId = verified?.merchantId;
                } else {
                  catalogMerchantId = catalogMerchantIdForProducts();
                }
                const { merchant_id: _untrustedMerchantId, ...unboundTable } = table;
                return {
                  ...unboundTable,
                  runtime_owner_id: profile.owner_id,
                  ...(config.sample
                    ? { merchant_id: profile.owner_id }
                    : catalogMerchantId !== undefined ? { merchant_id: catalogMerchantId } : {}),
                };
              },
              commit: (table: Parameters<typeof commitProductTable>[2]) => {
                const rules = tradePlatformRulesCache.current();
                const written = commitProductTable(productsFilePath, profile.owner_id, table, rules);
                const actual = loadProductTableSnapshot(productsFilePath, profile.owner_id, rules);
                const stocks = new Map(actual.records.map(p => [p.sku,p.stock]));
                if (table.products.some(p => !stocks.has(p.sku) || stocks.get(p.sku) !== p.stock)) {
                  filePublication?.recordLaunch?.("stock_overwritten");
                  throw new Error("商品写入后库存与确认内容不一致，请核对本店库存。");
                }
                if (table.products.some(p => !p.test)) filePublication?.recordLaunch?.("saved");
                return written;
              },
            },
          }
        : {}),
      ...(applyPolicyOverride !== undefined
        ? {
            policyApply: async (patch: Record<string, unknown>) => {
              const applied = await applyPolicyOverride(patch);
              return { version: applied.version, digest: applied.digest };
            },
          }
        : {}),
      drafts: new MerchantImportDraftStore({
        db: managementDb,
        now: () => new Date().toISOString(),
      }),
      operations: managementOperations,
      // M4 §5.4：开通向导与 /admin/onboarding 读**同一份** OnboardingStore（同一个
      // state.sqlite），不复制状态机。`platformEvidence` 适配器分两种情况：
      //   - 配了 catalog_url（KIWI_CATALOG_URL）：由 Catalog 串联（§4.6/P3）接管
      //     「服务检查」与「确认公开信息」两步的权威证据（S3 绑定确认 + S4 发布激活），
      //     其余步骤（平台授权/商品确认）维持未配置 → 503（平台回执能力未落地，
      //       绝不用请求体自报的证据顶上，T029）；
      //   - 未配 catalog_url：适配器整体不配置，需要权威证据的步骤明确 503。
      onboarding: onboardingChannel,
      marketplacePlatforms,
      ...(directConnection !== undefined ? {
        catalogConnection: {
          getSummary: async () => {
            const summary = await directConnection!.getSummary();
            return {
              status: summary.status, published: summary.published,
              stage: summary.stage,
              ...(summary.agentId !== null ? { agentId: summary.agentId } : {}),
              ...(summary.bindingId !== null ? { bindingId: summary.bindingId } : {}),
              ...(summary.bindingExpiresAt !== null ? { bindingExpiresAt: summary.bindingExpiresAt } : {}),
              ...(summary.code !== null ? { errorCode: summary.code } : {}),
            };
          },
          instanceProof,
          ownerProof: (id, challenge) => directConnection!.ownerProof?.(id, challenge) ?? null,
          getPairing: async () => {
            const pairing = directConnection!.getPairing();
            return pairing === null ? null : {
              user_code: pairing.userCode, verification_uri: pairing.verificationUri, expires_at: pairing.expiresAt,
            };
          },
          begin: () => directConnection!.begin(),
          getAccess: async () => directConnection!.getAccessSummary(),
          setAccessMode: (mode) => directConnection!.setAccessMode(mode),
          detectAccess: () => directConnection!.detectAccess(),
          refreshAccess: () => directConnection!.refreshAccess(),
          submitAccessShareLink: (link: string, consentTermsVersion: string) =>
            directConnection!.submitAccessShareLink(link, consentTermsVersion),
          revokeAccess: () => directConnection!.revokeAccess(),
          readBoundAccount: () => directConnection!.readBoundAccount(),
          readPublicInquiryConsent: () => directConnection!.readPublicInquiryConsent(),
          setPublicInquiryConsent: (granted: boolean) => directConnection!.setPublicInquiryConsent(granted),
        },
      } : {}),
      workbenchConfirmations,
      webauthnRegistration:deviceAccess?.registration,
      webauthnBackup:deviceAccess?.backup,
      webauthnRecovery:deviceAccess?.recovery,
      workbenchReconciliation: reconciliationStore,
      workbenchEvents: eventProjectionStore,
      followerSummary: () => followStore.activeCount(profile.owner_id),
      engagementSummary: () => engagementStore.summary(profile.owner_id),
      workbenchRetention: retentionStore,
      workbenchFeed: feedStore,
      workbenchGrants: grantStore,
      workbenchPromotions: promotionStore,
      promotionBroadcastWorkflows: promotionWorkflowStore,
      ...(adminOptions.surface.listA2aNegotiations !== undefined &&
      adminOptions.surface.getA2aNegotiation !== undefined
        ? {
            negotiations: {
              list: (limit?: number) => adminOptions.surface.listA2aNegotiations!(limit),
              get: (negotiationId: string) =>
                adminOptions.surface.getA2aNegotiation!(negotiationId),
            },
          }
        : {}),
      // WP11 会话旁观/运营报告：与 A2A 节点同一事实源（<dataDir>/a2a 账本 +
      // stats.sqlite），只读投影，不新增写路径。
      ...(buyerCases?{buyerFollowups:buyerCases}:{}),
      negotiationObserver: createNegotiationObserver({
        ledgerDir: path.join(config.dataDir, "a2a"),
      }),
      operationsReports: createOperationsReportBuilder({ dataDir: config.dataDir }),
      ...(adminOptions.surface.listExactProducts !== undefined &&
      adminOptions.surface.getExactProduct !== undefined
        ? {
            exactProducts: {
              list: () => adminOptions.surface.listExactProducts!(),
              get: (sku: string) => adminOptions.surface.getExactProduct!(sku),
            },
          }
        : {}),
      ...(adminOptions.surface.getExactProduct !== undefined
        ? {
            quotePreview: async (sku: string, quantity: number) => {
              const product = await adminOptions.surface.getExactProduct!(sku);
              const promotions = promotionStore.activeForSku(profile.owner_id, sku, quantity);
              if (product.currency_table_version !== WORKBENCH_CURRENCY_TABLE_VERSION) {
                throw new Error("exact product currency table version mismatch");
              }
              const privateFloorMinor = assembly.privateFloorMinor(sku, product.currency);
              return calculateWorkbenchQuote({
                base: {
                  currency: product.currency,
                  amount_minor: product.price_minor,
                  currency_table_version: WORKBENCH_CURRENCY_TABLE_VERSION,
                },
                quantity,
                promotions,
                ...(privateFloorMinor !== undefined ? { privateFloorMinor } : {}),
              });
            },
          }
        : {}),
      ...(adminOptions.surface.prepareBroadcastPublish !== undefined
        ? { prepareBroadcastPublish: adminOptions.surface.prepareBroadcastPublish }
        : {}),
      ...(adminOptions.surface.prepareInventoryUpdate !== undefined
        ? { prepareInventoryUpdate: adminOptions.surface.prepareInventoryUpdate }
        : {}),
      ...(adminOptions.surface.prepareListingChange !== undefined
        ? { prepareListingChange: adminOptions.surface.prepareListingChange }
        : {}),
      ...(adminOptions.surface.prepareExactProductCreate !== undefined
        ? { prepareExactProductCreate: adminOptions.surface.prepareExactProductCreate }
        : {}),
      ...(adminOptions.surface.prepareExactProductMoneyUpdate !== undefined
        ? {
            prepareExactProductMoneyUpdate: adminOptions.surface.prepareExactProductMoneyUpdate,
          }
        : {}),
      ...(adminOptions.surface.prepareServiceResume !== undefined
        ? { prepareServiceResume: adminOptions.surface.prepareServiceResume }
        : {}),
      ...(adminOptions.surface.prepareBroadcastRevise !== undefined
        ? { prepareBroadcastRevise: adminOptions.surface.prepareBroadcastRevise }
        : {}),
      ...(adminOptions.surface.prepareBroadcastWithdraw !== undefined
        ? { prepareBroadcastWithdraw: adminOptions.surface.prepareBroadcastWithdraw }
        : {}),
      ...(adminOptions.surface.prepareGrantCreate !== undefined
        ? { prepareGrantCreate: adminOptions.surface.prepareGrantCreate }
        : {}),
      ...(adminOptions.surface.prepareGrantRevoke !== undefined
        ? { prepareGrantRevoke: adminOptions.surface.prepareGrantRevoke }
        : {}),
      ...(adminOptions.surface.preparePromotionPublish !== undefined
        ? { preparePromotionPublish: adminOptions.surface.preparePromotionPublish }
        : {}),
      ...(adminOptions.surface.preparePromotionWithdraw !== undefined
        ? { preparePromotionWithdraw: adminOptions.surface.preparePromotionWithdraw }
        : {}),
      serviceState,
      readiness: async () => {
        const report = await readiness();
        return { ready: report.ready, checks: report.checks };
      },
      log,
    });

    const resumeContext={merchantId:profile.owner_id,surface:adminOptions.surface,decisions:workbenchConfirmations};
    const worker = new WorkbenchReconciliationWorker(reconciliationStore, {
      workerId: `runtime:${profile.agent_id}`,
      merchantId: profile.owner_id,
      execute: async (lease): Promise<OperationResult> => {
        if (adminOptions.surface.executeCommittedDecision === undefined) {
          return { status: "failed", error: "committed-decision execution is not configured" };
        }
        try {
          const recovered=await resumeApproval(resumeContext,lease,false);
          if(recovered)return recovered;
          const frozen=workbenchConfirmations.snapshotForOperation(lease.operationId);
          const grant=frozen?.decision_authorization;
          const authorization=grant && typeof grant==="object" && !Array.isArray(grant)
            ? grant as Record<string,unknown> : undefined;
          if (authorization !== undefined) {
            const action = String(authorization["action"] ?? "");
            const allowed =
              action === "grants.manage" || action === "service.resume" || action==="counter.decide"
                ? authorization["actor_id"] === lease.actorId &&
                  authorization["actor_role"] === "owner"
                : isCurrentGrantAuthorization(grantStore, {
                    merchantId: profile.owner_id,
                    actorId: lease.actorId,
                    action:
                      action === "product.decide" || action === "product.create"
                        ? action
                        : "broadcast.decide",
                    ...(action === "product.decide"
                      ? {
                          resourceType: "product" as const,
                          resourceIds: Array.isArray(authorization["resource_ids"])
                            ? authorization["resource_ids"].map((value) => String(value))
                            : [],
                        }
                      : action === "product.create"
                        ? { resourceType: "merchant" as const }
                        : {}),
                    snapshot: authorization,
                  });
            if (!allowed) {
              return { status: "failed", error: "Workbench decision authorization was revoked" };
            }
          }
          if(frozen && Object.hasOwn(frozen,"owner_review") &&
             (frozen.candidate_id!==lease.candidateId || frozen.decision!==lease.decision || lease.actorId!==profile.agent_id ||
              typeof frozen.owner_review!=="string" || frozen.owner_review!==reviewOwner(lease.candidateId,lease.decision==="approve")?.[lease.decision]))
            return {status:"failed",error:"Owner request changed after signature"};
          if(frozen && Object.hasOwn(frozen,"linked_review") &&
            (frozen.candidate_id!==lease.candidateId || frozen.decision!==lease.decision ||
             typeof frozen.linked_review!=="string" || frozen.linked_review!==reviewLinked(lease.candidateId,lease.decision==="approve")?.[lease.decision]))
              return {status:"failed",error:"Linked proposal changed after signature"};
          const outcome = await adminOptions.surface.executeCommittedDecision(
            {
              operationId: lease.operationId,
              candidateId: lease.candidateId,
              actorId: lease.actorId,
              decision: lease.decision,
            },
            workbenchConfirmations,
          );
          const result=committedDecisionOutcomeResult(outcome);
          if(result.status==="succeeded" && lease.decision==="reject"){
            const candidate=adminOptions.surface.getCandidate?.(lease.candidateId);
            const id=candidate?.arguments.workflow_id;
            if(typeof id==="string" && candidate?.status==="rejected"){
              const w=promotionWorkflowStore.get(profile.owner_id,id);
              if(w?.status==="promotion_pending" && w.promotion_candidate_id===lease.candidateId)
                promotionWorkflowStore.markFailed(profile.owner_id,id,"promotion rejected");
              if(w?.status==="broadcast_pending" && w.broadcast_candidate_id===lease.candidateId)
                promotionWorkflowStore.markPartial(profile.owner_id,id,"broadcast rejected");
            }
          }
          return result;
        } catch (error) {
          // The executor may have crossed an external side-effect boundary before throwing.
          // Never resubmit: persist UNKNOWN and let the query path reconcile the same operation.
          return {
            status: "unknown",
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
      query: async (lease): Promise<OperationResult> =>
        await resumeApproval(resumeContext,lease,true) ?? {status:"unknown",error:"approval receipt unavailable"},
    });
    const tick = (): void => {
      if (approvalWork) return;
      approvalWork=worker.runOnce().then(()=>undefined)
        .catch((error:unknown)=>{
          log(`[kiwi-cloud] Workbench reconciliation tick failed: ${error instanceof Error ? error.message : String(error)}\n`);
        }).finally(()=>{approvalWork=undefined;});
    };
    whenManagedRuntimeActive(() => {
      reconciliationTimer = setInterval(tick, 5_000);
      reconciliationTimer.unref();
      tick();
    });
  }

  // Keep the fallback available, but never import the legacy operating
  // surface for a conversation-only instance. Owner pages stand on their own.
  function legacyEntry({MERCHANT_PRODUCT_HELP_HTML, renderMerchantManagementPage}:
    typeof import("../http/merchant-management/page.js")) {
    // 4.6) 商家工作台首页（/merchant/ 静态壳；数据经 /merchant/api/* 认证获取）。
    const merchantHomePage: CloudRequestListener = (req, res) => {
      if (new URL(req.url ?? "/", config.publicOrigin).pathname === "/merchant/product-help.html") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(req.method === "HEAD" ? undefined : MERCHANT_PRODUCT_HELP_HTML);
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(renderMerchantManagementPage({
        productAuthority: fileProductSource !== undefined ? "file" : "exact",
        catalogConnection: directConnection !== undefined,
        workbuddyAccess: isWorkbuddyAppOrigin(new URL(config.publicOrigin)),
        weixinChannel: weixinChannel !== undefined,
        buyerFollowups: followupEnabled,
        merchantDisplayNamePlaceholder: MERCHANT_DISPLAY_NAME_PLACEHOLDER,
        alipayQrLimits: { maxBytes: ALIPAY_QR_MAX_BYTES, maxSide: ALIPAY_QR_MAX_SIDE },
      }));
    };

    const merchantWeixinPage: CloudRequestListener = (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      });
      res.end(renderMerchantManagementPage({ productAuthority: "exact", weixinOnly: true }));
    };
    return {
      merchantHomePage,
      ...(weixinChannel !== undefined && merchantApiHandler !== undefined ? { merchantWeixinPage } : {}),
    };
  }

  if (signingIdentity !== undefined) {
    whenManagedRuntimeActive(() => {
      enrollmentHeartbeat = startEnrollmentHeartbeat({
        dataDir: config.dataDir,
        runtimeOrigin: config.publicOrigin,
        signingIdentity: toJwsSigningIdentity(signingIdentity),
        isReady: async () => (await readiness()).ready,
        onError: (err) => log(`[kiwi-cloud] ${err.message}\n`),
      });
    });
  }

  // 5) 单端口路由：A2A 面 / 商家面 / 管理面 / 探针，各自鉴权边界不变。
  // Never opt an existing collection into a cutover just because its store
  // was selected. Both pins belong to the operator, never an MCP request.
  const collectionPin=!installed && requestedPilot===profile.owner_id ?
    (options.env??process.env).KIWI_WORKBUDDY_CHAT_PILOT_COLLECTION_VERSION:undefined;
  const collectionCheck=collectionPin===undefined?undefined:()=>{
    if(!managementDb||!collectionStore||!merchantApiHandler||!buyerHandler||
       !alipayLandingHandler||!alipayQr||config.a2aKillSwitch||!adminOptions||
       collectionStore.merchantId!==profile.owner_id||!counterContext)return;
    const current=collectionStore.current();
    if(!current||current.version!==collectionPin||!validStoredCollection(current))return;
    if(counterContext.queue.list("approved",true).some(row=>row.alipay_total_minor!==undefined))return;
    return pilotCollectionRevision(managementDb,profile.owner_id,profile.agent_id,collectionPin);
  };
  const weixinPin=!installed && requestedPilot===profile.owner_id ?
    weixinEnv.KIWI_WORKBUDDY_CHAT_PILOT_WEIXIN_EPOCH:undefined;
  const weixinCheck=weixinPin===undefined?undefined:()=>{
    if(!adminOptions||!merchantApiHandler||!weixinChannel)return;
    return weixinChannel.migrationRevision(profile.agent_id,weixinPin);
  };
  const desktop=desktopReadback({
    collection:collectionCheck,weixin:weixinCheck,
    dir:config.dataDir,owner:profile.owner_id,principal:profile.agent_id,
    products:()=>{
      if(!fileProductSource)throw Error("Product source unavailable");
      return fileProductSource.list();
    },
  });
  let desktopBinding:import("./connect-service.js").VerifiedBinding|undefined;
  // A live desktop check can record a pending read only. Only startup may
  // retain the binding for admission and change the visible entry.
  const admitDesktop = (binding: NonNullable<typeof desktopBinding>) => {
    if (!desktop.valid(binding)) return false;
    desktopBinding = binding;
    return true;
  };
  const evaluatePilot=(desktopReadVerified = admitDesktop)=>evaluateChatPilot({
    collection:collectionCheck,weixin:weixinCheck,
    config,owner:profile.owner_id,principal:profile.agent_id,requested:installed?undefined:requestedPilot,
    enabled:signedStoreEnabled&&recordsEnabled&&!!merchantApiHandler&&!!adminOptions,
    db:managementDb,deviceProof,pending:()=>assembly.readPending().length+
      (counterContext?.queue.list("pending",true).length??0),get state(){return serviceState.state;},
    binding:async()=>directConnection?.getVerifiedBinding(),
    approvedCard:async()=>(await directConnection?.readPublishedName?.())?.binding,
    desktopReadVerified,
    reviewPublications:async(active)=>filePublication?.reviewPublications(profile.agent_id,false,active)??{status:"unverified"},
    catalogMerchant:()=>productsFilePath?loadProductTableSnapshot(productsFilePath,profile.owner_id,tradePlatformRulesCache.current()).table?.merchant_id:undefined,
    ready:async()=> {
      assembly.pricingRuntime.reviewedSnapshot();
      return (await readiness()).ready;
    },
  });
  let pilotStatus=await evaluatePilot();
  if(pilotStatus==="enabled" && weixinPin!==undefined){
    // Recheck the whole admission after long-poll I/O, including revoked grants and pending approvals.
    pilotStatus=await weixinChannel?.checkMigrationConnection(profile.agent_id,weixinPin)
      ? await evaluatePilot() : "protected_channel_in_use";
  }
  chatPilot=!!installed||pilotStatus==="enabled";
  if(requestedPilot&&!installed)log("[kiwi-cloud] chat pilot: "+pilotStatus+"\n");
  const merchantHandler = createMerchantHttpHandler({
    ...assembly.serverOptions,
    ...(installed?{pairing:undefined}:{}),
    ...(chatPilot&&adminOptions?{admin:{...adminOptions,chatPilot:true,defaultNext:"/"}}:{}),
    storeActivity,
    ...(fileProductSource ? { fileProducts: {
      merchantId: profile.owner_id,
      ownerPrincipalId: profile.agent_id,
      ...(signedStoreEnabled && directConnection ? {observe:createChatObservation(config.dataDir)} : {}),
      ...(signedStoreEnabled && directConnection && productsFilePath ? {
        boundInventory: async () => {
          await marketplacePlatforms();
          const active = await directConnection.getVerifiedBinding();
          if (!active?.cardRevision || active.runtimeOrigin !== config.publicOrigin ||
              active.keyThumbprint !== publicKeyThumbprint(signingIdentity.publicKeyPem) ||
              !(Date.parse(active.expiresAt) > Date.now())) throw Error("inventory unavailable");
          const declared = assembly.pricingRuntime.reviewedSnapshot().policy?.inventory_source;
          const {table} = loadProductTableSnapshot(productsFilePath,profile.owner_id,tradePlatformRulesCache.current());
          if (!table || table.merchant_id !== active.merchantId || table.source !== "merchant_upload")
            throw Error("inventory unavailable");
          return {
            rows: table.products,
            bindingRef: storeBindingReference(active),
            declaration: declared === undefined ? "unspecified" as const :
              declared === "file-product-table" ? "matches" as const : "different" as const,
          };
        },
      } : {}),
      ...(storeNames ? { storeNames } : {}),
      ...(privateFloor?{privateFloor:privateFloor.chat}:{}),
      ...(chatPromotions ? { promotions: chatPromotions.call } : {}),
      ...(signedStoreEnabled && filePublication?.buyerTrial ? { buyerTrial: filePublication.buyerTrial } : {}),
      ...(signedStoreEnabled && promotionStoreForExecutors ? {
        staffCheck: (input: { sku: string; quantity: number }) => runStaffCheck({
          ...parseStaffCheck(input),
          merchantId: profile.owner_id,
          checkedAt: new Date().toISOString(),
          accepting: serviceState.gateCheck().accepting,
          source: fileProductSource,
          policy: assembly.pricingRuntime.reviewedSnapshot().policy,
          promotions: promotionStoreForExecutors!,
        }),
      } : {}),
      ...(signedStoreEnabled&&filePublication ? {reviewPublications:filePublication.reviewPublications} : {}),
      ...(!chatPilot&&requestedPilot===profile.owner_id&&signedStoreEnabled&&recordsEnabled&&filePublication?{
        migrationPage:desktop.page,
        ...(collectionCheck?{migrationCollection:desktop.channel}:{}),
        ...(weixinCheck?{migrationWeixin:(grant:string,ticket:string)=>desktop.channel(grant,ticket,"weixin")}:{}),
        verifyMigration:async(args:Record<string,unknown>,grant:string)=>{
          const unavailable = { status: "unverified", code: "CHECK_ORIGINAL_STORE" };
          if (!desktop.canReview(grant, args.ticket, args.count)) return unavailable;
          try {
            const active = await directConnection?.getVerifiedBinding();
            const summary = await directConnection?.getSummary();
            if (!active || !summary?.published || active.bindingId !== summary.bindingId ||
                active.agentId !== summary.agentId || active.cardRevision !== summary.cardRevision ||
                active.runtimeOrigin !== config.publicOrigin ||
                active.keyThumbprint !== publicKeyThumbprint(signingIdentity.publicKeyPem) ||
                args.binding_ref !== storeBindingReference(active)) return unavailable;
            let receipt: ReturnType<typeof desktop.record> | undefined;
            const verdict = await evaluatePilot(binding => {
              if (binding.cardRevision !== active.cardRevision ||
                  storeBindingReference(binding) !== storeBindingReference(active)) return false;
              receipt = desktop.record(args, grant, binding);
              return receipt.status === "verified";
            });
            if (verdict === "public_card_unverified") return { status: "unverified", code: "CHECK_PUBLIC_CARD" };
            if (verdict === "desktop_read_required") return unavailable;
            if (verdict !== "enabled") {
              return { status: "blocked", code: "CUTOVER_HELD", entry_mode: "legacy", reason: verdict };
            }
            if (receipt?.status !== "verified") return unavailable;
            return { ...receipt, cutover_check: "restart_required" };
          } finally {
            desktop.discardWalk(grant, args.ticket);
          }
        },
      }:{}),
      ...(excelEnabled && filePublication?.visibility ? {visibility:filePublication.visibility} : {}),
      ...(signedStoreEnabled && merchantApiHandler ? {channelState:(channel:"alipay"|"weixin") => {
        if(channel==="weixin")return weixinChannel?.connectionState() ?? "unavailable";
        if(!collectionStore)return "unavailable";
        return collectionStore.verifiedSwitch(profile.agent_id,validCollectionDetails);
      }} : {}),
      publicInquiry,
      receptionControl,
      counterReview,
      ...(signedStoreEnabled&&buyerCases?{questions:createStoreQuestions({
        queue:buyerCases,merchantId:profile.owner_id,ownerPrincipalId:profile.agent_id,
      })}:{}),
      ...(signedStoreEnabled?{autoQuote:createAutoQuoteControl({
        runtime:assembly.pricingRuntime,owner:profile.agent_id,merchant:profile.owner_id,followups:!!buyerCases,
      })}:{}),
      ...(signedStoreEnabled?{quoteTerms:createStoreQuoteTerms({
        runtime:assembly.pricingRuntime,merchantId:profile.owner_id,ownerPrincipalId:profile.agent_id,
      })}:{}),
      ...(excelEnabled ? {bulk:createStoreBulk({
        runtime:assembly.pricingRuntime,merchantId:profile.owner_id,ownerPrincipalId:profile.agent_id,
        products:()=>fileProductSource.list(),
      }),pricing:createStorePricing({
        runtime:assembly.pricingRuntime,merchantId:profile.owner_id,ownerPrincipalId:profile.agent_id,
        products:()=>fileProductSource.list(),
      })}:{}),
      status: async () => {
        const activeBinding = signedStoreEnabled ? await directConnection?.getVerifiedBinding().catch(()=>null) : null;
        const connection = await directConnection?.getSummary().catch(() => undefined);
        const listing = connection?.published
          ? await filePublication?.listPublished(profile.agent_id,false,false).catch(() => undefined)
          : undefined;
        let productCount: number | null = null;
        try {
          await marketplacePlatforms();
          productCount = fileProductSource.list().length;
        } catch { /* An unreadable file cannot be reported as an empty shop. */ }
        const verified=connection?.published&&activeBinding&&activeBinding.runtimeOrigin===config.publicOrigin&&
          activeBinding.keyThumbprint===publicKeyThumbprint(signingIdentity.publicKeyPem)&&
          activeBinding.bindingId===connection.bindingId&&activeBinding.agentId===connection.agentId&&
          activeBinding.cardRevision===connection.cardRevision&&Date.parse(activeBinding.expiresAt)>Date.now();
        const request=config.workbuddyOpening;
        const current=request?.runtime_owner===profile.owner_id&&request.origin===config.publicOrigin;
        const age=request?Date.now()-Date.parse(request.created_at):-1;
        const decision = signedStoreEnabled && current && request && connection &&
          ["awaiting_confirmation","authorized","bound","expired","idle","canceled"].includes(connection.status) && !connection.published
          ? await directConnection?.readOpeningDecision?.(request).catch(() => "unverified" as const)
          : undefined;
        // 首次公开仅在 Catalog 明确回复尚未执行（管理权查询暂不可用）时继续
        // 等待同一申请内的重新核对；普通拒绝、失权与结果未知不在此列。
        const waiting=decision!=="canceled"&&current&&!!connection&&serviceState.state==="OPERATING"&&age>=0&&age<30*60000&&
          !connection.published&&["idle","awaiting_confirmation","authorized","bound"].includes(connection.status)&&
          isAwaitingActivationCode(connection.code);
        return {
          ...(verified&&activeBinding?{binding_ref:storeBindingReference(activeBinding)}:{}),
          ...(verified&&activeBinding&&installed&&current&&request?{runtime_identity:{
            agentId:activeBinding.agentId,merchantId:activeBinding.merchantId,bindingId:activeBinding.bindingId,
            bindingVersion:activeBinding.bindingVersion,keyId:signingIdentity.keyid,publicKeyPem:signingIdentity.publicKeyPem,
          }}:{}),
          ...(current&&request?{opening_id:openingId(request),activation_pending:waiting}:{}),
          ...(decision ? { opening_decision: decision } : {}),
          ...(verified&&activeBinding&&deviceAccess?deviceAccess.summary(storeBindingReference(activeBinding)):{}),
          ...(storeNames ? { display_name:merchantDisplayName?.current() ?? profile.name ?? null } : {}),
          store_name: publicMerchantName() ?? null,
          ...(verified && merchantApiHandler && productsFilePath ? {owner_json_import:true} : {}),
          runtime_version: PRODUCT_VERSION,
          ...(installedArtifact && current ? {runtime_artifact: installedArtifact} : {}),
          managed_upgrade_available:!!(upgradeIdentity&&merchantApiHandler),
          entry_mode:chatPilot?"conversation":"legacy",
          entry_source:installed?"new_store":chatPilot?"pilot":"legacy",
          pilot_status:pilotStatus,
          ...(!chatPilot&&collectionCheck?{migration_collection_required:true}:{}),
          ...(!chatPilot&&weixinCheck?{migration_weixin_required:true}:{}),
          ...(signedStoreEnabled && merchantApiHandler ? {
            channel_pages:{alipay:!!collectionStore,weixin:!!weixinChannel},
          }:{}),
          service_state: serviceState.state,
          connection: connection?.status ?? "unknown",
          card_published: signedStoreEnabled ? Boolean(verified) : connection?.published ?? null,
          local_products: productCount,
          active_products: listing?.results.filter(item => item.publication_state === "ACTIVE").length ?? null,
          slots: listing?.slots ?? null,
          pending_approvals: adminOptions ? assembly.readPending().length : null,
          observed_at: new Date().toISOString(),
        };
      },
      ...(excelEnabled && filePublication && productsFilePath
        ? createProductPublisher({
          merchantId: profile.owner_id, dataDir: config.dataDir,
          productsFile: productsFilePath, publication: filePublication,
          refreshRules: marketplacePlatforms, operating: () => serviceState.state === "OPERATING",
        }) : {}),
      list: async () => {
        await marketplacePlatforms();
        return fileProductSource.list();
      },
    } } : {}),
  });
  const itemEnv = options.env ?? process.env;
  const itemGrant = itemEnv.KIWI_WORKBUDDY_SINGLE_ITEM_GRANT;
  // Keep this one-SKU capability outside the general Excel/MCP scope set.
  const singleItem = itemGrant && !installed && !config.workbuddyOpening && !config.sample &&
    directConnection && filePublication?.visibility && productsFilePath && config.a2aAuth.mode === "signature" &&
    assembly.serverOptions.checkWorkBuddyOwner && isWorkbuddyAppOrigin(new URL(config.publicOrigin))
    ? createSingleItem({
        grant:itemGrant,appId:itemEnv.KIWI_WORKBUDDY_ORIGINAL_APP_ID ?? "",
        account:itemEnv.KIWI_WORKBUDDY_ORIGINAL_ACCOUNT_SCOPE ?? "", actor:profile.agent_id,
        origin:config.publicOrigin,connection:directConnection,visibility:filePublication.visibility,
        publisher:createProductPublisher({merchantId:profile.owner_id,dataDir:config.dataDir,
          productsFile:productsFilePath,publication:filePublication,refreshRules:marketplacePlatforms,
          operating:()=>serviceState.state==="OPERATING"}),
      }) : undefined;
  const router = createCloudRouter({
    a2aHandler: core.server.handler(),
    merchantHandler: merchantHandler.handler,
    ...(merchantApiHandler !== undefined ? { merchantApiHandler } : {}),
    ...(publicFeedHandler !== undefined ? { publicFeedHandler } : {}),
    ...(buyerHandler !== undefined ? { buyerHandler } : {}),
    ...(alipayLandingHandler !== undefined ? { alipayLandingHandler } : {}),
    trustedPageHandler: createTrustedWorkbenchPageHandler({
      ...(signedStoreEnabled && merchantApiHandler ? {
        ...(collectionStore ? {collection:{maxBytes:ALIPAY_QR_MAX_BYTES,maxSide:ALIPAY_QR_MAX_SIDE}} : {}),
        weixin:!!weixinChannel,
      } : {}),
      upgrade: !!(upgradeIdentity&&merchantApiHandler),
      productJson: !!(signedStoreEnabled && directConnection && merchantApiHandler && productsFilePath),
      backup: !!(deviceAccess?.backup && merchantApiHandler),
      recover: !!(deviceAccess?.recovery && merchantApiHandler),
    }),
    ...(chatPilot ? {chatPilotPage} : legacyEntry(await import("../http/merchant-management/page.js"))),
    automaticOpening:!!installed,
    ...(!installed && !config.workbuddyOpening && directConnection && assembly.serverOptions.checkWorkBuddyOwner
      ? { originalClaim: originalClaimHandler(assembly.serverOptions.checkWorkBuddyOwner, directConnection,
          nonce => ({...instanceProof(nonce), publicKeyPem: signingIdentity.publicKeyPem}), singleItem) }
      : {}),
    readiness,
    a2aPaths: [CLOUD_A2A_PATH],
    // I-01 回显探针：默认关闭；只有显式 KIWI_CLOUD_PROBE_ECHO=1 才挂载。
    ...(probeEchoEnabled() ? { probeEcho: createProbeRequestListener() } : {}),
    // 绑定挑战应答（M2 §6.3）：只签发给本实例的受限结构挑战，一次性、有速率上限。
    challengeHandler: createChallengeResponder({
      signingIdentity: toJwsSigningIdentity(signingIdentity),
      expectedMerchantId: catalogMerchantIdForProducts,
      expectedAgentId: profile.agent_id,
      ...(directConnection !== undefined ? { expectedBindingIdentity: () => directConnection?.getChallengeIdentity() } : {}),
      currentGeneration: 1,
      expectedOrigin: config.publicOrigin,
      expectedPath: CLOUD_A2A_PATH,
      ...(options.challengeStore !== undefined ? { store: options.challengeStore } : {}),
    }),
    enrollmentChallengeHandler: createEnrollmentChallengeResponder({
      dataDir: config.dataDir,
      signingIdentity: toJwsSigningIdentity(signingIdentity),
    }),
    version: PRODUCT_VERSION,
  });
  const server = createServer((req, res) => {
    if (!isManagedRuntimeTrafficEnabled()) {
      res.writeHead(503, { "content-type": "application/json", "cache-control": "no-store", "retry-after": "2" });
      res.end('{"error":"RUNTIME_SWITCH_IN_PROGRESS"}');
      return;
    }
    if (options.reserve !== undefined) {
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";
      try {
        if (pathname === CLOUD_A2A_PATH || pathname.startsWith(`${CLOUD_A2A_PATH}/`)) {
          options.reserve.business();
        } else if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
          options.reserve.mcp();
        }
      } catch (error) {
        const code = (error as { code?: string }).code ?? "OWNED_RESERVATION_REFUSED";
        const body = JSON.stringify({ error: "reservation_refused", code });
        res.statusCode = 429;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("content-length", Buffer.byteLength(body));
        res.end(body);
        return;
      }
    }
    router(req, res);
  });
  server.on("clientError", () => {
    // 畸形客户端流量（中止的 socket 等）不得让服务崩溃。
  });

  const close = createCleanup([
    { id: "timers", run: () => {
      if (reconciliationTimer !== undefined) clearInterval(reconciliationTimer);
      if (clockTimer !== undefined) clearInterval(clockTimer);
      if (bindingReconcileTimer !== undefined) clearInterval(bindingReconcileTimer);
      if (directConnectionTimer !== undefined) clearInterval(directConnectionTimer);
      reconciliationTimer = clockTimer = bindingReconcileTimer = directConnectionTimer = undefined;
    } },
    { id: "heartbeat", run: () => enrollmentHeartbeat?.stop() },
    { id: "operations_scheduler", run: () => operationsScheduler?.stop() },
    { id: "customer_data_maintenance", run: () => customerDataMaintenance?.stop() },
    { id: "weixin_channel", run: () => weixinChannel?.close() },
    { id: "http_server", run: () => closeHttpServer(server) },
    { id: "background_work", after: ["timers"], run: async () => {
      await Promise.allSettled([directConnectionWork, bindingReconcileWork, approvalWork]);
    } },
    { id: "merchant_handler", after: ["http_server", "background_work"], run: () => merchantHandler.close() },
    { id: "statistics", after: ["http_server", "background_work", "heartbeat", "merchant_handler"],
      run: () => core.close({ preserveOwnership: true }) },
    { id: "assembly", after: ["http_server", "background_work", "merchant_handler"], run: () => assembly.close() },
    { id: "governance", after: ["http_server", "background_work", "merchant_handler"],
      run: () => governanceRuntime?.stop() },
    { id: "management_database", after: ["http_server", "background_work", "merchant_handler", "governance"],
      run: () => { try { upgradeIdentity?.close(); } finally { if (managementDb) closeDatabase(managementDb); } } },
    { id: "inquiry_nonces", after: ["http_server", "background_work"], run: () => { inquiryNonces?.close(); } },
    { id: "ownership", after: ["timers", "heartbeat", "http_server", "background_work", "merchant_handler", "statistics", "assembly", "management_database", "inquiry_nonces"],
      run: () => core.releaseOwnership() },
  ]);
  // 6) 严格监听：端口被占用即失败，绝不换端口（T013）。
  try {
    if(!installed&&pilotStatus!=="enabled"){
      // Once the old entry has been restored a subsequent migration needs
      // a new desktop observation. A broken receipt must not disable recovery.
      try{desktop.leave(requestedPilot!==profile.owner_id||pilotStatus==="desktop_read_required"||
        pilotStatus==="approval_recovery_required"||pilotStatus==="approval_in_progress"||
        pilotStatus==="device_authority_unverified"||pilotStatus==="pending_reconciliation"||pilotStatus==="check_unavailable"||
        pilotStatus==="desktop_authorization_required"||pilotStatus==="binding_not_verified"||pilotStatus==="public_card_unverified"||pilotStatus==="protected_channel_in_use");}catch{log("[kiwi-cloud] 无法核实迁移凭据，保留原入口。\n");}
    }
    if(installed){
      try{
        if(!signedStoreEnabled||!recordsEnabled||!merchantApiHandler||!adminOptions||!directConnection||!filePublication)
          throw Error("Missing conversation support");
        installed.seal();
      }catch{
        throw new CloudStartupError("CHAT_INSTALL_INCOMPLETE","未能核实会话店铺所需的原店数据和权限，已停止启动。");
      }
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: { code?: string }): void => {
        reject(
          new CloudStartupError(
            err.code === "EADDRINUSE" ? "PORT_IN_USE" : "LISTEN_FAILED",
            `监听 ${config.bindHost}:${config.port} 失败（${err.code ?? "unknown"}）：` +
              "云端不换端口——请确认端口未被占用且与平台注入值一致",
          ),
        );
      };
      server.once("error", onError);
      server.listen(config.port, config.bindHost, () => {
        server.removeListener("error", onError);
        if(pilotStatus==="enabled"){
          try{
            if(!desktopBinding)throw Error("Missing admission");
            desktop.start(desktopBinding);
          }catch{
            reject(new CloudStartupError("DESKTOP_READ_CHANGED","迁移核验已变化，无法确认本店桌面读取能力。"));
            return;
          }
        }
        resolve();
      });
    });
  } catch (err) {
    try { await close(); }
    catch (cleanupError) { throw new CleanupError(["startup", "cleanup"], [err, cleanupError]); }
    throw err;
  }

  httpReady = true;
  startOpeningWhenListening?.();
  weixinChannel?.restore();
  const summary = describeCloudConfig(config);
  log(
    `[kiwi-cloud] listening ${config.bindHost}:${config.port}` +
      `（origin=${summary.publicOrigin}，a2a=${CLOUD_A2A_PATH}，auth=${summary.a2aAuth}，` +
      `merchant=${assembly.authLabel}，version=${PRODUCT_VERSION}）\n`,
  );

  // 自检：把就绪结论写进启动日志（不含敏感值）；不就绪只告警不拒绝启动
  // （M1 允许"进程活着但未就绪"——探针语义由 /readyz 精确表达）。
  try {
    const report = await readiness();
    log(
      `[kiwi-cloud] readyz=${report.ready ? "ready" : "not-ready"}` +
        ` checks=${JSON.stringify(report.checks)}\n`,
    );
  } catch {
    log("[kiwi-cloud] readyz 自检异常（不影响启动）\n");
  }

  return {
    config,
    server,
    readiness,
    close,
    ...(config.managedUpgrades ? { managedDeviceProof:deviceProof, managedIdentity: createHash("sha256").update(JSON.stringify([
      config.publicOrigin, config.dataDir, config.profilePath, config.productsFile ?? null,
      profile.owner_id, profile.agent_id, publicKeyThumbprint(signingIdentity.publicKeyPem),
    ])).digest("hex") } : {}),
  };
}

/** 供入口脚本复用的错误渲染：稳定码 + 可读消息，不含凭据。 */
export function renderStartupFailure(err: unknown): string {
  const candidate = err instanceof CloudConfigError || err instanceof CloudStartupError || err instanceof CleanupError
    ? err.code : "RUNTIME_STARTUP_FAILED";
  const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate) ? candidate : "RUNTIME_STARTUP_FAILED";
  return `[kiwi-cloud] 启动失败（${code}）：Runtime启动失败，请检查配置与运行环境。\n`;
}

function recordValue(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("broadcast authorization snapshot is missing");
  }
  return value as Record<string, unknown>;
}

function requireSecureProbeUrl(value: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CloudStartupError("INVALID_CONFIG", `${field} must be a valid URL`);
  }
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
    throw new CloudStartupError("INVALID_CONFIG", `${field} must use HTTPS unless it is loopback`);
  }
  return url;
}
