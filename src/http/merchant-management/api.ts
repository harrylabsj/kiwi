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
 * 商家私有管理 API（BD 设计 §9/§10/§11：`/merchant/api/*`，契约
 * `merchant-management/1`，schemas 见 contracts/merchant-management/1.0/）。
 *
 * 职责边界（BD §8.1 的「HTTP／MCP 适配层」行）：
 *   - 路由、会话→已验证主体、CSRF/Origin、输入 Schema 校验、幂等与错误映射；
 *   - **不**重写报价/审批规则：业务全部经 BD-01 `MerchantApplicationService`
 *     与 core 命令日志；本层只编排权威操作记录（§10.2 的幂等顺序）。
 *
 * 鉴权（一个部署单元 ≠ 一个权限域，红线 4）：
 *   - 会话与 /admin 同源（`MerchantAdminSessions`，kiwi_admin cookie，12h）；
 *     A2A Bearer/签名与 Catalog OAuth **不是**管理凭据（UC11）；
 *   - 写请求必须携带会话绑定的 CSRF 头（HMAC(sessionId, 进程密钥)，恒定时间
 *     比较）；请求带 Origin 且装配了列表时必须精确命中允许 Origin（精确匹配，BD §7.2；
 *     CORS 不是认证）；
 *   - 主体只从会话派生：正文/路径/头里的 merchant_id/actor_id 一律不认（UC10）；
 *     跨商家对象统一 404，不透露对方存在（UC09）。
 *
 * 幂等（§10.2）：先认证与归属 → 规范化输入 → 权威存储查
 * `(merchant_id, actor_id, command_type, idempotency_key)`；同键同摘要回放原
 * 回执，同键异摘要 409。校验/授权类失败在触达执行前 `release()` 回滚占位，
 * 允许修正后用原键重试；执行层异常且无法证明「未执行」→ 记 unknown 并保留
 * operation_id 查询路径（§11.1），绝不当作失败自动重做。
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { WriteApprovalCandidate } from "../../agent/merchant/action-candidate.js";
import { MerchantWeixinError, type MerchantWeixinChannel } from "../../merchant/weixin-channel.js";
import { OwnerConversationError } from "../../merchant/weixin-owner-conversation.js";
import { BuyerFollowupError, type BuyerFollowups } from "../../merchant-core/support/buyer-followups.js";
import { ManualSupportError, type ManualSupportService } from "../../merchant-core/support/manual-service.js";
import type { MerchantPolicy } from "../../config/profile.js";
import { contentHash } from "../../agent/merchant/action-candidate.js";
import type { AdminSession, MerchantAdminSessions } from "../../auth/merchant-sessions.js";
import { ADMIN_SESSION_COOKIE } from "../../auth/merchant-sessions.js";
import {
  FileListingPublicationError,
  type createFileListingPublicationService,
} from "../../cloud/file-listing-publication.js";
import { toMinorUnits } from "../../protocol/legacy-shopping-negotiation/money.js";
import {
  parseProductTable,
  existingProductTitles,
  ProductTableError,
  productTableDigest,
  type CloudProductRecord,
  type CloudProductSourceHandle,
  type CloudProductTable,
} from "../../cloud/product-source.js";
import { parseStaffCheck, runStaffCheck } from "./staff-check.js";
import {
  convertTabularImport,
  renderImportTemplateCsv,
  renderImportTemplateXlsx,
  TABULAR_IMPORT_MAX_BYTES,
} from "../../cloud/product-import-tabular.js";
import {
  normalizeTradePlatformRules,
  type TradePlatformRule,
} from "../../handoff/trade-platform-rules.js";
import { MerchantImportDraftStore } from "./draft-store.js";
import {
  ActorContextError,
  assertVerifiedActor,
  createVerifiedActorContext,
  hasPermission,
  isDirectMerchantOwner,
  type MerchantPermission,
  type VerifiedActorContext,
} from "../../merchant/application/actor.js";
import {
  MANAGEMENT_API_MAJOR,
  MANAGEMENT_ERROR_STATUS,
  ManagementError,
  MerchantApplicationService,
  type MerchantApplicationDeps,
  type MerchantProductPage,
  type OperationReceipt,
  type PageQuery,
} from "../../merchant/application/service.js";
import { managementRequestDigest, MerchantManagementOperationStore } from "./operation-store.js";
import { handleManagedUpgrade, managedUpgradeAvailable, type MerchantManagedUpgrade } from "./managed-upgrade.js";
import { handleDeploymentConfigExport, type DeploymentConfigExportAudit } from "./config-export.js";
import type { MutableServiceState } from "./service-state.js";
import { OnboardingStore } from "../../cloud/onboarding/store.js";
import { readEnrollmentStore } from "../../cloud/binding/enrollment-challenge.js";
import {
  MerchantConnectError,
  type AccessDetectionResult,
} from "../../cloud/connect-service.js";
import {
  isMerchantAccessMode,
  type MerchantAccessMode,
} from "../../cloud/access/access-mode.js";
import { requestsDisabledLocalImplementation } from "../../cloud/onboarding/local-fallback.js";
import { checkStepSubmission, planWizard, WIZARD_STEPS } from "../../cloud/onboarding/steps.js";
import type { Evidence, PlatformEvidenceResult } from "../../cloud/onboarding/types.js";
import { createWorkbenchProblem, type WorkbenchProblemCode } from "./problem.js";
import {
  WorkbenchConfirmationError,
  type WebAuthnAssertionInput,
  type FirstDeviceGrant,
  type WorkbenchConfirmationStore,
} from "./webauthn-confirmation.js";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import {
  MerchantWorkbenchError,
  type A2aNegotiationRow,
} from "../../merchant/workbench-service.js";
import { NegotiationOpsError, type NegotiationOps } from "../../merchant/negotiation-ops.js";
import {
  NEGOTIATION_STATUS_FILTERS,
  type NegotiationObserver,
  type NegotiationStatusFilter,
} from "../../merchant/negotiation-observer.js";
import {
  parseReportPeriod,
  type OperationsReportBuilder,
} from "../../merchant/operations-report.js";
import type { ExactMerchantProduct } from "../../agent/merchant/types.js";
import type { MerchantOperationsSurface } from "../../merchant-core/ops/surface.js";
import {
  ALIPAY_QR_MAX_BYTES,
  ALIPAY_QR_MAX_SIDE,
  AlipayCollectionConflict,
  isBoundedAlipayQrPng,
  type AlipayCollectionConfig,
  type AlipayCollectionStore,
} from "../../merchant-core/collection/alipay-store.js";
import { OrderFactError } from "../../merchant-core/orders/model.js";
import { OperatingPlanError } from "../../merchant-core/operating/types.js";
import { OpportunityError } from "../../merchant-core/opportunity/types.js";
import { ProposalError } from "../../merchant-core/proposal/types.js";
import { FollowUpError } from "../../merchant-core/followup/types.js";
import type { GovernanceFeatureFlags } from "../../merchant-core/context-governance/feature-flags.js";
import { GovernanceRuntimeError } from "../../merchant-core/ownership/runtime.js";
import { InstanceOwnershipError } from "../../merchant-core/ownership/instance-ownership.js";
import { LearningError } from "../../merchant-core/learning/types.js";
import { OperationsJobsError } from "../../merchant-core/operations-jobs/service.js";
import {
  parseExactMoney,
  WorkbenchMoneyError,
  WORKBENCH_CURRENCY_TABLE_VERSION,
  type ExactMoney,
} from "../../merchant/application/money.js";
import { CONNECTION_PAIRING_SAFE_CODES, type PublicInquiryConsentSummary } from "../../cloud/connect-service.js";
import {reviewJsonImport,type ProductJsonAccess} from "./json-import.js";
import {reviewOrder,type OrderCorrectionAccess} from "./order-correction.js";
import { normalizeMerchantDisplayName } from "../../cloud/merchant-display-name.js";
import { EXACT_PRODUCT_TOOLS } from "../../merchant/exact-product-executors.js";
import { serviceAuthorization } from "../../merchant/chat-reception.js";
import { COUNTER_TOOL,counterAuthorization } from "../../merchant/counter-review.js";
import { SERVICE_CONTROL_TOOLS } from "../../merchant/service-control-executors.js";
import type { WorkbenchQuoteResult } from "../../merchant/quote-calculator.js";
import type { WorkbenchRetentionStore } from "../../privacy/workbench-retention.js";
import { BROADCAST_TOOLS } from "../../merchant/feed-executors.js";
import { MerchantFeedError, type MerchantFeedStore } from "../../merchant/feed-store.js";
import { GRANT_TOOLS } from "../../merchant/grant-executors.js";
import { PROMOTION_TOOLS } from "../../merchant/promotion-executors.js";
import {
  MerchantPromotionError,
  type MerchantPromotionStore,
} from "../../merchant/promotion-store.js";
import type { PromotionBroadcastWorkflowStore } from "../../merchant/promotion-broadcast-workflow.js";
import type { WorkbenchReconciliationStore } from "./reconciliation-worker.js";
import {
  WorkbenchEventProjectionError,
  type WorkbenchEventProjectionStore,
} from "./event-projection.js";
import {
  GRANT_ACTIONS,
  MerchantGrantError,
  type GrantAction,
  type GrantResourceType,
  type MerchantGrantStore,
} from "../../merchant/grant-store.js";

const API_PREFIX = "/merchant/api";
const WORKBENCH_API_PREFIX = "/merchant/api/v1";
const ALIPAY_COLLECTION_PATH = "/collection/alipay";
const ALIPAY_APPROVAL_PATH = `${ALIPAY_COLLECTION_PATH}/approvals`;
const CATALOG_CONNECTION_SAFE_CODES = new Set([
  "PUBLICATION_NOT_ACTIVE", "PUBLICATION_NOT_VERIFIED", "CATALOG_UNREACHABLE",
  "CATALOG_MISMATCH", "BINDING_MERCHANT_MISMATCH", "BINDING_CLAIM_EXPIRED",
  "BINDING_EXPIRED", "AUTHORIZATION_PENDING", "PREVIEW_CHANGED", "RUNTIME_CARD_CHANGED",
  // 配对诊断阶段码（A15）：单源 = connect-service 导出的固定集合。
  ...CONNECTION_PAIRING_SAFE_CODES,
]);
/**
 * `begin` 的失败必须分两类：本地校验类错误在触达目录**之前**就已确定（没有
 * 不确定的远端副作用）——释放幂等占位并明确报错，商家修正后可用原键重试
 * （`release()` 只删 running 占位）。`ACCESS_SHARE_LINK_REQUIRED` 单独在下面
 * 处理；这里列其余同族码。其它错误可能已在远端创建 enrollment，必须保留
 * unknown 回执、先对账，不盲目重试（BD §11.1）。页面把 begin 的幂等键持久化
 * 在 sessionStorage 里，所以这张表是"结果未知"与"确定没开始"的正确分界；
 * 新增码前必须确认它一定发生在 `createDeviceEnrollment` 之前，否则会把
 * "可能已执行"误报成"未执行"。
 */
const CONNECT_BEGIN_PRE_EFFECT_CODES = new Set([
  "CATALOG_MISMATCH", "STATE_INVALID", "PREVIEW_CHANGED", "RUNTIME_CARD_CHANGED",
  // 接入方式/公开名片读取发生在本机，且在任何 create enrollment 之前：
  // 失败没有不确定的远端副作用，商家修正后可用同一幂等键重试。
  "ACCESS_SHARE_LINK_REQUIRED", "ACCESS_MODE_UNCERTAIN", "MERCHANT_DISPLAY_NAME_REQUIRED",
]);
const MAX_BODY_BYTES = 1_048_576;
/** 非候选写命令确认引用的有效期（BD §7.3：短时、单次）。 */
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

/**
 * WorkBuddy 访问配置对工作台可见的脱敏视图（M-04）：平台门禁是独立于
 * 运行时健康与 Catalog 绑定的第三个信号，工作台必须分开显示。
 */
export interface CatalogAccessSummary {
  configured: boolean;
  status: string;
  configVersion: number;
  provider: string | null;
  adapterVersion: string | null;
  authMode: string | null;
  updatedAt: string | null;
  /** 本地接入方式偏好；旧调用方可以省略（接口保持向后兼容）。 */
  mode?: MerchantAccessMode;
  modePersisted?: boolean;
  modeInvalid?: boolean;
  /** 仅本进程最近一次显式检测结果；不持久化，可以为空。 */
  detection?: AccessDetectionResult | null;
  /** 目录侧最近一次确认的接入方式（旧目录/未同步为 null）。 */
  catalogMode?: MerchantAccessMode | null;
  catalogRevision?: number | null;
  catalogSynced?: boolean;
  catalogSync?: "synced" | "pending" | "failed" | "unsupported" | "unbound";
  catalogSyncError?: string | null;
}

export interface MerchantManagementApiOptions {
  /** Runtime advertises a private product reader. Client connection/consent remain separate. */
  dialogTools?: boolean;
  weixinChannel?: MerchantWeixinChannel;
  receiveCustomerIdentity?: ReturnType<typeof import("../../a2a/server/customer-identity-gateway.js").createCustomerIdentityReceiver>;
  /** 本实例商家（服务端绑定；不来自请求）。 */
  merchantId: string;
  merchantName?: string;
  merchantNameNeedsUpdate?: boolean;
  privateFloor?:ReturnType<typeof import("../../cloud/private-floor.js").createPrivateFloor>;
  orderCorrection?:OrderCorrectionAccess;
  productJson?:ProductJsonAccess;
  displayReview?: {
    owner: string;
    run: (id:string,mode:"inspect"|"confirm",stillOwner:()=>boolean)=>Promise<Record<string,unknown>>;
  };
  merchantDisplayName?: {
    current: () => string | undefined;
    needsPublicName: () => boolean;
    save: (name: string) => void;
  };
  /** 当前部署代次（单代次实例恒 1；代次切换后旧代次不得再产生业务写入）。 */
  generation: () => number;
  runtimeVersion: string;
  /** 管理会话存储（与 /admin 同源：kiwi_admin cookie）。 */
  sessions: MerchantAdminSessions;
  managedUpgrade?: MerchantManagedUpgrade;
  /** 工作台「导出部署配置」：仅直接管理员可导出，审计不含文件内容。 */
  deploymentConfigExport?: {
    artifactRoot: string;
    ownerActorId: string;
    audit?: (entry: DeploymentConfigExportAudit) => void;
  };
  /** 允许的写请求 Origin（精确匹配，含 scheme；请求未带 Origin 时仅 CSRF 防护）。 */
  allowedOrigins?: readonly string[];
  alipayCollection?: AlipayCollectionStore;
  /** Exact principal of the direct admin login, not a Catalog gateway owner-role session. */
  alipayCollectionOwnerActorId?: string;
  alipayNegotiationApprovals?: Pick<NegotiationOps, "listApprovals" | "approve">;
  /** 待审批候选（core 命令日志 pending 列表）。 */
  listPending: () => WriteApprovalCandidate[];
  /** Optional read-only check for the owner’s single-product rejection flow. */
  reviewOwner?: (id:string,actor:string)=>ReturnType<typeof import("../../merchant/owner-approval.js").ownerReview>;
  reviewLinked?: (id:string,actor:string)=>ReturnType<typeof import("../../merchant/linked-review.js").linkedReview>;
  reviewPromotion?: (id: string, actor: string, decision: "approve" | "reject") => unknown;
  reviewProductRejection?: (id: string, actor: string) => unknown;
  /** 一次性候选确认凭证签发（core 凭证存储；执行层逐项核销）。 */
  mintCandidateConfirmation: (input: {
    candidateId: string;
    candidateDigest: string;
    principalId: string;
    merchantId: string;
    action: "approve" | "reject";
  }) => string;
  /** 审批执行（core 命令日志；确认凭证由执行层核销；失败向上抛）。 */
  executeDecision: (input: {
    candidateId: string;
    actorId: string;
    merchantId: string;
    approve: boolean;
    confirmationRef: string;
    idempotencyKey: string;
  }) => Promise<void>;
  /** 当前规则版本与摘要（脱敏；缺省 → 503，不伪造规则）。 */
  policy?: () => { version: number; digest: string } | undefined;
  /** 公开商品分页投影（真实商品源接入属 BD-03；缺省 → 503，不伪造空目录）。 */
  products?: (query: PageQuery) => Promise<MerchantProductPage>;
  /** 仅本实例文件商品源，刻意不给演练传入联网的 getProduct。 */
  fileStaffCheck?: Pick<CloudProductSourceHandle, "list" | "describeSku">;
  /**
   * 商品导入落盘通道（配置 KIWI_CLOUD_PRODUCTS_FILE 后可用；缺省 → 503）。
   * currentTable 供预览与 CAS 基准；commit 必须**原子**（temp+rename，
   * 全批成功或全批不变，BD §10.1）。
   */
  productsImport?: {
    currentTable: () => { digest: string; records: CloudProductRecord[] };
    /** Attach local runtime ownership and the Catalog-confirmed merchant id. */
    prepareTable?: (table: CloudProductTable) => CloudProductTable | Promise<CloudProductTable>;
    commit: (table: CloudProductTable) => { digest: string };
  };
  /** Explicit owner preview/confirmation for public Catalog product metadata. */
  fileListingPublication?: Omit<ReturnType<typeof createFileListingPublicationService>,"reviewPublications">;
  /** 策略草稿提交（MerchantPolicyRuntime.apply；缺省 → 503）。回执只含版本与摘要。 */
  policyApply?: (patch: Record<string, unknown>) => Promise<{ version: number; digest: string }>;
  /** 当前生效策略（仅用于 per-SKU 表单的服务端合并；缺省 → per-SKU 表单 503）。 */
  policyCurrent?: () => MerchantPolicy | undefined;
  /** 管理草稿存储（权威存储；**策略草稿原文不出现在任何 API 响应**，红线 6）。 */
  drafts: MerchantImportDraftStore;
  /** 权威操作/确认记录（state.sqlite）。 */
  operations: MerchantManagementOperationStore;
  serviceState: MutableServiceState;
  /** 就绪结论提供者（/status 与 resume 就绪门共用；只回检查名，不回细节）。 */
  readiness: () => Promise<{ ready: boolean; checks: Record<string, { ok: boolean; code?: string }> }>;
  /**
   * 开通向导（M4 §5.4；读写同一份 `OnboardingStore`）。
   *
   * **权威证据只从 `platformEvidence` 取**（服务端适配器），**绝不接受请求体自报**——
   * 否则客户端就能伪造"平台查询回执"，正是 T029 要挡的事。未配置该适配器时：
   * 需要权威证据的步骤一律 **503**（不推进），确定性步骤（登录绑定）照常可走。
   */
  onboarding?: {
    store: OnboardingStore;
    /** 只读安全配对信息的目录；设备码和许可永不经此 API 返回。 */
    enrollmentStateDir?: string;
    platformEvidence?: (input: {
      stepId: string;
      recordId: string;
      /** 平台报告的 applicationId（适配器从真实回执里取，不来自请求）。 */
    }) => Promise<PlatformEvidenceResult>;
  };
  /** 运营配置的交易平台规则（商家导入/模板）；缺省内置 jd/taobao/tmall。 */
  marketplacePlatforms?: () => Promise<readonly TradePlatformRule[]>;
  /** 已部署实例的目录连接；独立于需要平台回执的部署向导。 */
  catalogConnection?: {
    getSummary: () => Promise<{
      status: string;
      /** 自有固定阶段词（prepare/authorize/publish）；响应侧再做白名单校验。 */
      stage?: string;
      published: boolean;
      agentId?: string;
      bindingId?: string;
      bindingExpiresAt?: string;
      errorCode?: string;
    }>;
    instanceProof?: (nonce: string) => {
      origin: string; thumbprint: string; version: string; expires: number; signature: string;
    };
    ownerProof?: (enrollmentId: string, challenge: string) => string | null;
    getPairing: () => Promise<{
      user_code: string;
      verification_uri: string;
      expires_at: string;
    } | null>;
    begin: () => Promise<unknown>;
    /**
     * WorkBuddy 访问配置（M-03/M-04）。全部只返回脱敏投影：分享码由 Catalog
     * 受控保存，运行时与工作台都从不回显。缺省（undefined）时对应路由 503。
     */
    getAccess?: () => Promise<CatalogAccessSummary>;
    setAccessMode?: (mode: MerchantAccessMode) => Promise<CatalogAccessSummary>;
    detectAccess?: () => Promise<AccessDetectionResult>;
    refreshAccess?: () => Promise<CatalogAccessSummary>;
    submitAccessShareLink?: (link: string, consentTermsVersion: string) => Promise<CatalogAccessSummary>;
    revokeAccess?: () => Promise<CatalogAccessSummary>;
    readBoundAccount?: () => Promise<string | null>;
    readPublicInquiryConsent?: () => Promise<PublicInquiryConsentSummary>;
    setPublicInquiryConsent?: (granted: boolean) => Promise<PublicInquiryConsentSummary>;
  };
  /** Workbench v1 trusted confirmation authority; absent means strong-confirmation routes fail closed. */
  workbenchConfirmations?: WorkbenchConfirmationStore;
  /** Workbench Feed authority. Writes remain candidate-only through the prepare callbacks. */
  workbenchFeed?: MerchantFeedStore;
  /** Scoped Operator grant authority (owner is explicitly exempt from scoped grants). */
  workbenchGrants?: MerchantGrantStore;
  workbenchPromotions?: MerchantPromotionStore;
  promotionBroadcastWorkflows?: PromotionBroadcastWorkflowStore;
  negotiations?: {
    list: (limit?: number) => Promise<{ total: number; items: A2aNegotiationRow[] }>;
    get: (negotiationId: string) => Promise<A2aNegotiationRow>;
  };
  /**
   * 会话旁观投影（WP11）：分页（offset cursor）+ 状态过滤 + 单条时间线。
   * 配置后 `/negotiations` 走本通道（limit-only 查询语义不变）；未配置时
   * 维持上面的 legacy 通道（仅 limit）。
   */
  negotiationObserver?: NegotiationObserver;
  /** 运营报告聚合（WP11）：stats-store + 磋商账本 → day/week/month 报告。 */
  operationsReports?: OperationsReportBuilder;
  workbenchReconciliation?: WorkbenchReconciliationStore;
  exactProducts?: {
    list: () => Promise<ExactMerchantProduct[]>;
    get: (sku: string) => Promise<ExactMerchantProduct>;
  };
  workbenchEvents?: WorkbenchEventProjectionStore;
  /** 商家持续经营（v0.2）：经营计划/机会/方案/跟进；未配置时对应路由 404。 */
  merchantOperations?: MerchantOperationsSurface;
  operationsSchedulerAvailable?: () => boolean;
  /** 私有 M0 验收装配显式提供；默认不注册客服路由。 */
  manualSupport?: ManualSupportService;
  buyerFollowups?: BuyerFollowups;
  /** M6-3 收件人绑定/订阅（P1 管理面；无则路由不存在）。 */
  deliveryConsent?: import("../../merchant-core/customer-delivery/consent-repository.js").DeliveryConsentRepository;
  /** M6 投递记录（UNKNOWN 核对路径；无则路由不存在）。 */
  customerDeliveries?: import("../../merchant-core/customer-delivery/repository.js").CustomerDeliveryRepository;
  governance?: {
    flags: GovernanceFeatureFlags;
    write: <T>(work: () => T) => T;
  };
  quotePreview?: (sku: string, quantity: number) => Promise<WorkbenchQuoteResult>;
  followerSummary?: () => number;
  engagementSummary?: () => { received: number; presented: number; clicked: number };
  workbenchRetention?: WorkbenchRetentionStore;
  prepareBroadcastPublish?: (input: {
    broadcast: Record<string, unknown>;
    authorization: Record<string, unknown>;
    workflowId?: string;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareInventoryUpdate?: (input: {
    sku: string;
    stock: number;
    authorization: Record<string, unknown>;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareListingChange?: (input: {
    sku: string;
    paused: boolean;
    authorization: Record<string, unknown>;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareExactProductCreate?: (input: {
    sku: string;
    title: string;
    money: ExactMoney;
    stock: number;
    expectedAuthorityVersion: number;
    authorization: Record<string, unknown>;
    description?: string;
    category?: string;
    tags?: string[];
    deliveryAttributes?: string[];
    handoffDestination?: string;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareExactProductMoneyUpdate?: (input: {
    sku: string;
    money: ExactMoney;
    expectedAuthorityVersion: number;
    authorization: Record<string, unknown>;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareServiceResume?: (input: {
    expectedRevision: number;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareBroadcastRevise?: (input: {
    broadcastId: string;
    expectedRevision: number;
    broadcast: Record<string, unknown>;
    authorization: Record<string, unknown>;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareBroadcastWithdraw?: (input: {
    broadcastId: string;
    expectedRevision: number;
    authorization: Record<string, unknown>;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareGrantCreate?: (input: {
    ownerActorId: string;
    subjectId: string;
    action: GrantAction;
    resourceType: GrantResourceType;
    resourceSelector: "merchant" | "all_products" | readonly string[];
    expiresAt: string;
    reason?: string;
  }) => Promise<unknown> | unknown;
  prepareGrantRevoke?: (input: {
    ownerActorId: string;
    grantId: string;
    reason?: string;
  }) => Promise<unknown> | unknown;
  preparePromotionPublish?: (input: {
    promotionId: string;
    expectedRevision: number;
    workflowId?: string;
    broadcastAuthorization?: Record<string, unknown>;
    reason?: string;
  }) => Promise<unknown> | unknown;
  preparePromotionWithdraw?: (input: {
    promotionId: string;
    expectedRevision: number;
    reason?: string;
  }) => Promise<unknown> | unknown;
  webauthnRecovery?:{
    actorId:string; origin:string; currentBinding:()=>Promise<string|undefined>;
    authorize:(reference:string,binding:string,code:string)=>{grantId:string;issuedAt:string;expiresAt:string}|undefined;
  };
  webauthnBackup?: {
    actorId: string;
    origin: string;
    currentBinding: () => Promise<string | undefined>;
  };
  /** Independent registration authorization. Management session alone must never satisfy this callback. */
  webauthnRegistration?: {
    rpName: string;
    rpId: string;
    origin: string;
    authorize: (
      request: IncomingMessage,
      actor: VerifiedActorContext,
    ) => boolean | FirstDeviceGrant | Promise<boolean | FirstDeviceGrant>;
  };
  log?: (line: string) => void;
  now?: () => Date;
}

class BodyTooLarge {}

async function resolvePlatformRules(
  options: MerchantManagementApiOptions,
): Promise<readonly TradePlatformRule[]> {
  try {
    return normalizeTradePlatformRules(await options.marketplacePlatforms?.());
  } catch {
    return normalizeTradePlatformRules(undefined);
  }
}

function alipayCollectionSummary(config: (Omit<AlipayCollectionConfig, "version"> & { version?: string }) | undefined) {
  const mask = (value: string): string => {
    const letters = Array.from(value);
    return letters.length > 1 ? `${letters[0]}***` : "***";
  };
  return {
    version: config?.version ?? null,
    enabled: config?.enabled ?? false,
    recipient_masked: config === undefined ? null : mask(config.recipient),
    account_masked: config?.account === undefined ? null : mask(config.account),
    has_qr: config?.qrPngBase64 !== undefined,
  };
}

function alipayFields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  const fields = requireObject(body, "body");
  if (Object.keys(fields).some((key) => !allowed.includes(key))) {
    // Field names are also user input; never echo them on this settings surface.
    throw new ManagementError("invalid_input", "支付宝收款请求包含不支持的字段");
  }
  return fields;
}

function alipayExpectedVersion(value: unknown): string | null {
  if (value === null || (typeof value === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(value))) return value;
  throw new ManagementError("invalid_input", "需要有效的收款配置版本（首次设置为 null）");
}

function alipayCollectionInput(fields: Record<string, unknown>): Omit<AlipayCollectionConfig, "version"> {
  const enabled = fields["enabled"];
  const recipient = requireString(fields["recipient"], "recipient").trim();
  const account = fields["account"] === undefined ? undefined : requireString(fields["account"], "account").trim();
  const qrPngBase64 = fields["qr_png_base64"];
  if (typeof enabled !== "boolean" || recipient.length > 80 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(recipient)) {
    throw new ManagementError("invalid_input", "收款主体名称或启用状态无效");
  }
  if (account !== undefined && (account.length > 128 || !/^(?:\+?[0-9]{5,20}|[A-Za-z0-9._+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/.test(account))) {
    throw new ManagementError("invalid_input", "支付宝账号须为手机号或邮箱");
  }
  if (qrPngBase64 !== undefined && !isBoundedAlipayQrPng(qrPngBase64)) {
    throw new ManagementError("invalid_input", `仅支持不超过 ${ALIPAY_QR_MAX_BYTES / 1024} KiB、宽高各不超过 ${ALIPAY_QR_MAX_SIDE} 像素的静态 PNG`);
  }
  if (account === undefined && qrPngBase64 === undefined) {
    throw new ManagementError("invalid_input", "请填写支付宝账号或上传官方静态收款码");
  }
  return { enabled, recipient, ...(account === undefined ? {} : { account }), ...(qrPngBase64 === undefined ? {} : { qrPngBase64 }) };
}

/** Apply the same input checks at an isolated cutover, without returning
 * any raw or masked payment data to the migration client. */
export function validStoredCollection(config:AlipayCollectionConfig):boolean {
  return config.enabled && validCollectionDetails(config);
}

export function validCollectionDetails(config:AlipayCollectionConfig):boolean {
  try {
    const parsed=alipayCollectionInput({enabled:config.enabled,recipient:config.recipient,
      account:config.account,qr_png_base64:config.qrPngBase64});
    return parsed.enabled===config.enabled && parsed.recipient===config.recipient && parsed.account===config.account;
  }catch{return false;}
}

function deliveryField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ManagementError("invalid_input", `${key} must be a non-empty string`);
  }
  return value;
}

function deliveryNumber(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (!Number.isSafeInteger(value)) {
    throw new ManagementError("invalid_input", `${key} must be an integer`);
  }
  return value as number;
}

function deliveryCall<T>(work: () => T): T {
  try {
    return work();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === "string" && code !== "") {
      throw new ManagementError("invalid_input", err instanceof Error ? err.message : code);
    }
    throw err;
  }
}

export function createMerchantManagementApiHandler(
  options: MerchantManagementApiOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const log =
    options.log ??
    ((line: string): void => {
      process.stderr.write(line);
    });
  const now = options.now ?? (() => new Date());
  const operations = options.operations;
  // CSRF 进程密钥：令牌 = HMAC(sessionId, key)。重启后页面重新拉取 /session
  // 即可取到新令牌；跨进程不可推导，持 Cookie 者本就可推导（CSRF 威胁模型成立）。
  const csrfKey = randomBytes(32);
  const alipayPreviewKey = randomBytes(32);

  const baseDeps: MerchantApplicationDeps = {
    merchantId: options.merchantId,
    generation: options.generation,
    runtimeVersion: options.runtimeVersion,
    readiness: options.readiness,
    serviceState: () => options.serviceState.state,
    capabilities: () => ({ management_page: true, dialog_tools: options.dialogTools === true }),
    listCandidates: options.listPending,
    getCandidate: (candidateId) =>
      options.listPending().find((item) => item.candidate_id === candidateId),
    getOperation: (operationId) => operations.get(operationId, options.merchantId),
    decide: async () => {
      // 只读实例不携带执行通道；审批执行必须走 executionService（带 operationId）。
      throw new ManagementError("invalid_input", "decision execution requires the write path");
    },
    ...(options.policy !== undefined ? { policy: options.policy } : {}),
    ...(options.products !== undefined ? { products: options.products } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };
  const readService = new MerchantApplicationService(baseDeps);

  /** 执行实例：deps.decide 绑定本次幂等占位的 operationId（回执可对账）。 */
  function executionService(operationId: string): MerchantApplicationService {
    return new MerchantApplicationService({
      ...baseDeps,
      decide: async (input) => {
        await options.executeDecision({
          candidateId: input.candidateId,
          actorId: input.actorId,
          merchantId: input.merchantId,
          approve: input.approve,
          confirmationRef: input.confirmationRef,
          idempotencyKey: input.idempotencyKey,
        });
        return { operationId, status: "succeeded" as const };
      },
    });
  }

  return (req, res) => {
    void handle(req, res).catch((err: unknown) => {
      respondError(res, err);
    });
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://merchant-management.internal");
    } catch {
      writeJson(res, 400, errorBody("invalid_input", "invalid request target"));
      return;
    }
    const pathname = url.pathname;
    if (pathname !== API_PREFIX && !pathname.startsWith(`${API_PREFIX}/`)) {
      writeJson(res, 404, errorBody("not_found", "unknown management api path"));
      return;
    }
    if (pathname === `${API_PREFIX}/internal/customer-identity` && method === "POST") {
      const result = await options.receiveCustomerIdentity?.(
        req.headers["x-kiwi-identity-channel-token"],
        () => readJsonBody(req),
      );
      writeJson(res, result?.status ?? 404, result?.body ?? { ok: false });
      return;
    }
    if (pathname === WORKBENCH_API_PREFIX || pathname.startsWith(`${WORKBENCH_API_PREFIX}/`)) {
      const requestId = `req_${randomBytes(12).toString("hex")}`;
      const rest =
        pathname === WORKBENCH_API_PREFIX ? "/" : pathname.slice(WORKBENCH_API_PREFIX.length);
      try {
        if (rest === "/runtime-upgrade" || rest.startsWith("/runtime-upgrade/")) {
          await handleManagedUpgrade({
            feature: options.managedUpgrade,
            merchantId: options.merchantId,
            allowedOrigins: options.allowedOrigins,
            req, res, url, requestId,
            authenticate: () => requireActor(req),
            writeGuards: (sessionId) => assertWriteGuards(req, sessionId),
            readBody: () => readJsonBody(req, 4096),
          });
          return;
        }
        if (rest === "/deployment-config/export") {
          await handleDeploymentConfigExport({
            feature: options.deploymentConfigExport,
            merchantId: options.merchantId,
            allowedOrigins: options.allowedOrigins,
            req, res, requestId,
            authenticate: () => requireActor(req),
            writeGuards: (sessionId) => assertWriteGuards(req, sessionId),
            readBody: () => readJsonBody(req, 4096),
          });
          return;
        }
        if (rest === "/buyer-followups" || rest.startsWith("/buyer-followups/")) {
          await routeBuyerFollowups(req, res, method, rest);
          return;
        }
        if (options.manualSupport !== undefined && (rest === "/support" || rest.startsWith("/support/"))) {
          await routeManualSupport(options.manualSupport, req, res, method, rest);
          return;
        }
        if (rest === "/channels/weixin" || rest.startsWith("/channels/weixin/")) {
          await routeWeixin(req, res, method, rest);
          return;
        }
        if (rest === "/staff-check" && method !== "POST") {
          writeJson(res, 405, errorBody("invalid_input", "请使用 POST。"), { allow: "POST", "x-request-id": requestId });
          return;
        }
        if (method === "GET") {
          await routeWorkbenchV1Get(req, res, url, rest, requestId);
          return;
        }
        if (method === "POST") {
          await routeWorkbenchV1Post(req, res, rest, requestId, url);
          return;
        }
        {
          writeWorkbenchProblem(
            res,
            "VALIDATION_ERROR",
            requestId,
            "请求方法不可用",
            "该 Workbench 路由当前只接受 GET/POST。",
            { allow: "GET, POST" },
          );
          return;
        }
      } catch (error) {
        respondWorkbenchError(res, error, requestId);
      }
      return;
    }
    const rest = pathname === API_PREFIX ? "/" : pathname.slice(API_PREFIX.length);

    try {
      if (method === "GET") {
        await routeGet(req, res, url, rest);
        return;
      }
      if (method === "POST") {
        await routePost(req, res, rest);
        return;
      }
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        writeJson(res, 413, errorBody("invalid_input", "request body too large"));
        return;
      }
      respondError(res, err);
      return;
    }
    if (isKnownPath(rest)) {
      writeJson(res, 405, errorBody("invalid_input", "method not allowed"), { allow: "GET, POST" });
      return;
    }
    writeJson(res, 404, errorBody("not_found", "unknown management api path"));
  }

  async function routeManualSupport(
    support: ManualSupportService, req: IncomingMessage, res: ServerResponse, method: string, rest: string,
  ): Promise<void> {
    const auth = requireActor(req);
    if (auth.ctx.merchantId !== options.merchantId) throw new ManagementError("not_found", "工单不存在。");
    if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "当前预览仅店主可处理售后工单。");
    const match = /^\/support\/cases\/(CS-[0-9a-f-]{36})(?:\/(claim|reply|resolve|revoke))?$/.exec(rest);
    try {
      if (method === "GET" && rest === "/support/cases") { writeJson(res, 200, { cases: support.list(auth.ctx) }); return; }
      if (method === "GET" && match?.[1] !== undefined && match[2] === undefined) {
        writeJson(res, 200, support.detail(auth.ctx, match[1]));
        return;
      }
      if (method === "POST" && match?.[1] !== undefined && match[2] !== undefined) {
        assertWriteGuards(req, auth.sessionId);
        const kind = match[2];
        const fields = objectFields(await readJsonBody(req, 8192), kind === "reply" || kind === "resolve"
          ? ["expected_revision", "text"] : ["expected_revision"]);
        const revision = fields.expected_revision;
        if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
          throw new ManagementError("invalid_input", "工单版本无效。");
        }
        // 请求体读取期间可能已经注销或撤销授权；不要提交旧会话已缓存的权限。
        const fresh = requireActor(req);
        if (fresh.ctx.generation !== auth.ctx.generation) throw new ManagementError("forbidden", "管理部署代次已变化。");
        if (kind === "reply" || kind === "resolve") {
          if (typeof fields.text !== "string") throw new ManagementError("invalid_input", "请输入人工说明。");
          writeJson(res, 200, support.change(fresh.ctx, match[1], revision, { kind, text: fields.text }));
        } else if (kind === "claim" || kind === "revoke") {
          writeJson(res, 200, support.change(fresh.ctx, match[1], revision, { kind }));
        }
        return;
      }
    } catch (error) {
      if (error instanceof BodyTooLarge) throw new ManagementError("invalid_input", "工单请求过大。");
      if (error instanceof ManualSupportError) {
        switch (error.code) {
          case "validation": throw new ManagementError("invalid_input", "工单输入无效。");
          case "not_found": throw new ManagementError("not_found", "工单不存在。");
          case "conflict": throw new ManagementError("precondition_changed", "工单版本、坐席或浏览器权限已变化。");
          case "forbidden": throw new ManagementError("forbidden", "当前主体无权处理该工单。");
          default: throw new ManagementError("unavailable", "工单服务暂不可用。");
        }
      }
      throw error;
    }
    throw new ManagementError("not_found", "工单路由不存在。");
  }

  async function routeBuyerFollowups(req: IncomingMessage, res: ServerResponse, method: string, rest: string): Promise<void> {
    const service = options.buyerFollowups;
    if (service === undefined) throw new ManagementError("not_found", "买家确认待办未启用。");
    const auth = requireActor(req);
    const requireOwner = (context: typeof auth.ctx) => {
      const actor = assertVerifiedActor(context, now());
      if (actor.merchantId !== options.merchantId) throw new ManagementError("not_found", "确认待办不存在。");
      if (actor.role !== "owner") throw new ManagementError("forbidden", "仅店主可处理买家确认待办。");
      return actor;
    };
    const actor = requireOwner(auth.ctx);
    try {
      if (method === "GET" && rest === "/buyer-followups") {
        writeJson(res, 200, { cases: service.listOwner() }, { "cache-control": "no-store" });
        return;
      }
      const match = /^\/buyer-followups\/(qa_[0-9a-f]{32})\/(claim|answer|close)$/u.exec(rest);
      if (method !== "POST" || match?.[1] === undefined) throw new ManagementError("not_found", "确认待办不存在。");
      assertWriteGuards(req, auth.sessionId);
      const kind = match[2];
      const body = objectFields(await readJsonBody(req, 4_096), kind === "answer" ? ["version", "answer"] : ["version"]);
      if (typeof body.version !== "number" || !Number.isSafeInteger(body.version) || (kind === "answer" && typeof body.answer !== "string")) {
        throw new ManagementError("invalid_input", "确认待办版本或答复无效。");
      }
      const fresh = requireActor(req);
      const current = requireOwner(fresh.ctx);
      if (current.generation !== actor.generation || current.actorId !== actor.actorId || fresh.sessionId !== auth.sessionId) {
        throw new ManagementError("forbidden", "管理会话已变化。");
      }
      if (kind === "claim" || kind === "close") service.changeOwner(current.actorId, match[1], body.version, { kind });
      if (kind === "answer" && typeof body.answer === "string") service.changeOwner(current.actorId, match[1], body.version, { kind, answer: body.answer });
      writeJson(res, 200, { ok: true }, { "cache-control": "no-store" });
    } catch (error) {
      if (error instanceof ManagementError || error instanceof BodyTooLarge) throw error;
      if (error instanceof BuyerFollowupError) {
        throw new ManagementError(error.code === "conflict" ? "precondition_changed" : error.code, "未提交更改，请刷新确认待办后检查。");
      }
      throw new ManagementError("unavailable", "确认待办暂不可用，请刷新后核对状态。");
    }
  }

  async function routeWeixin(req: IncomingMessage, res: ServerResponse, method: string, rest: string): Promise<void> {
    const channel = options.weixinChannel;
    if (channel === undefined) throw new ManagementError("not_found", "微信通道未启用。");
    const auth = requireActor(req);
    const actor = assertVerifiedActor(auth.ctx, now());
    if (actor.merchantId !== options.merchantId) throw new ManagementError("not_found", "微信通道不存在。");
    if (actor.role !== "owner") throw new ManagementError("forbidden", "仅店主可管理微信通道。");
    const base = "/channels/weixin";
    const owner = {
      sessionId: auth.sessionId,
      principalId: actor.actorId,
      generation: actor.generation,
      current: () => {
        if (actor.generation !== options.generation()) return false;
        const session = options.sessions.getSession(auth.sessionId);
        return session?.role === "owner" && session.merchant_id === options.merchantId &&
          session.principal_id === actor.actorId;
      },
    };
    const action = rest.slice(base.length + 1);
    const draftRoute = /^reply-drafts\/([0-9a-f-]{36})(\/discard)?$/.exec(action);
    const draftId = draftRoute?.[1];
    const discarding = draftRoute?.[2] !== undefined;
    try {
      if (method === "GET" && rest === base) {
        const status = channel.status(owner.principalId);
        writeJson(res, 200, !("conversation" in status) ? status : {
          ...status, operations_available: options.governance?.flags.jobs_enabled === true && options.merchantOperations !== undefined &&
            options.operationsSchedulerAvailable?.() === true,
        });
        return;
      }
      if (method === "GET" && action === "followup-preference") {
        writeJson(res, 200, channel.followupPreference(owner));
        return;
      }
      if (action === "model") {
        const headers = { "cache-control": "no-store" };
        if (method === "GET") {
          writeJson(res, 200, channel.modelStatus(owner), headers);
          return;
        }
        if (method !== "POST") throw new ManagementError("not_found", "微信通道路由不存在。");
        assertWriteGuards(req, auth.sessionId);
        const body = objectFields(await readJsonBody(req, 8192), ["provider", "model", "credential"]);
        const result = await channel.setModel(owner, { provider: body.provider, model: body.model, apiKey: body.credential });
        writeJson(res, 200, result, headers);
        return;
      }
      if (method === "GET" && action === "reply-drafts") {
        writeJson(res, 200, { items: channel.replyDrafts(owner) });
        return;
      }
      if (method === "GET" && draftId !== undefined && !discarding) {
        writeJson(res, 200, channel.replyDraft(owner, draftId));
        return;
      }
      if (method !== "POST" || (draftId === undefined &&
          !["begin", "reconnect", "poll", "cancel", "disconnect", "confirm-replies", "confirm-conversation", "stop-model", "clear-conversation", "revoke-conversation", "followup-preference"].includes(action))) {
        throw new ManagementError("not_found", "微信通道路由不存在。");
      }
      assertWriteGuards(req, auth.sessionId);
      let fields: Record<string, unknown>;
      try {
        fields = objectFields(await readJsonBody(req, draftId === undefined ? 2048 : 8192),
          draftId !== undefined ? (discarding ? ["version"] : ["version", "body"]) : action === "followup-preference" ? ["version", "style"] : action === "poll" ? ["attempt_id", "verify_code"] : action === "cancel" ? ["attempt_id"] : action === "confirm-conversation" ? ["model_consent"] : []);
      } catch (error) {
        if (error instanceof BodyTooLarge || error instanceof ManagementError) {
          throw new ManagementError("invalid_input", "微信通道请求字段无效或请求过大。");
        }
        throw error;
      }
      if (draftId !== undefined) {
        const version = fields["version"];
        if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
          throw new ManagementError("invalid_input", "草稿版本无效。");
        }
        if (discarding) {
          channel.discardReplyDraft(owner, draftId, version);
          writeJson(res, 200, { ok: true });
        } else {
          writeJson(res, 200, channel.replyDraft(owner, draftId, { version, body: requireString(fields["body"], "body") }));
        }
      } else if (action === "followup-preference") {
        const version = fields["version"];
        const style = fields["style"];
        if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 ||
            (style !== null && style !== "concise" && style !== "warm")) {
          throw new ManagementError("invalid_input", "偏好的版本或语气无效。");
        }
        writeJson(res, 200, channel.followupPreference(owner, { version, style }));
      } else if (action === "confirm-replies") {
        channel.confirmReplies(owner);
        writeJson(res, 200, { ok: true });
      } else if (action === "stop-model") {
        channel.stopModel(owner);
        writeJson(res, 200, { ok: true });
      } else if (action === "confirm-conversation" || action === "clear-conversation" || action === "revoke-conversation") {
        if (action === "confirm-conversation") {
          const consent = fields["model_consent"];
          if (consent !== undefined && (typeof consent !== "string" || !/^[a-f0-9]{64}$/.test(consent))) {
            throw new ManagementError("invalid_input", "模型授权标识无效。");
          }
          channel.confirmConversation(owner, consent);
        } else if (action === "clear-conversation") channel.clearConversation(owner);
        else channel.revokeConversation(owner);
        writeJson(res, 200, { ok: true });
      } else if (action === "begin" || action === "reconnect") {
        writeJson(res, 200, await channel.begin(owner, action==="reconnect"));
      } else if (action === "disconnect") {
        await channel.disconnect(owner);
        writeJson(res, 200, { status: "disconnected" });
      } else {
        const id = requireString(fields["attempt_id"], "attempt_id");
        if (action === "cancel") {
          channel.cancel(owner, id);
          writeJson(res, 200, { status: "cancelled" });
        } else {
          const code = fields["verify_code"];
          writeJson(res, 200, await channel.poll(owner, id, code === undefined ? undefined : requireString(code, "verify_code")));
        }
      }
    } catch (error) {
      if (error instanceof MerchantWeixinError || error instanceof OwnerConversationError) {
        throw new ManagementError(error.code, error.message);
      }
      throw error;
    }
  }

  // ── 只读路由（认证即鉴权入口；业务授权在服务层逐次复核）────────────────

  /** Workbench v1 读取面复用同一应用服务；未实现路由明确失败，不返回假数据。 */
  function governanceRouteDisabled(rest: string): boolean {
    if (rest.startsWith("/learning/")) return options.governance?.flags.learning_enabled !== true;
    if (rest.startsWith("/automation/")) return options.governance?.flags.jobs_enabled !== true;
    return false;
  }

  function writeGoverned<T>(work: () => T): T {
    if (options.governance === undefined) {
      throw new ManagementError("conflict", "governance runtime is not initialized");
    }
    try {
      return options.governance.write(work);
    } catch (error) {
      if (error instanceof GovernanceRuntimeError || error instanceof InstanceOwnershipError) {
        throw new ManagementError("conflict", "governance ownership is not held by this process");
      }
      throw error;
    }
  }

  function requireAlipayCollectionOwner(req: IncomingMessage): ReturnType<typeof requireActor> {
    const auth = requireActor(req);
    const ctx = assertVerifiedActor(auth.ctx, now());
    if (ctx.merchantId !== options.merchantId) {
      throw new ManagementError("not_found", "resource does not belong to this merchant");
    }
    if (!isDirectMerchantOwner(ctx, options.alipayCollectionOwnerActorId)) {
      throw new ManagementError("forbidden", "支付宝收款设置仅限直接登录的商家管理员");
    }
    return auth;
  }

  function requireAlipayCollection(): AlipayCollectionStore {
    const store = options.alipayCollection;
    if (store === undefined || store.merchantId !== options.merchantId) {
      throw new ManagementError("unavailable", "支付宝收款设置暂不可用");
    }
    return store;
  }

  function requireAlipayApprovals(): Pick<NegotiationOps, "listApprovals" | "approve"> {
    const approvals = options.alipayNegotiationApprovals;
    if (approvals === undefined) throw new ManagementError("unavailable", "支付宝报价审批暂不可用");
    return approvals;
  }

  async function routeWorkbenchV1Get(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    rest: string,
    requestId: string,
  ): Promise<void> {
    if (rest === ALIPAY_COLLECTION_PATH) {
      requireAlipayCollectionOwner(req);
      const store = requireAlipayCollection();
      try {
        writeJson(res, 200, alipayCollectionSummary(store.current()), { "x-request-id": requestId });
      } catch {
        throw new ManagementError("unavailable", "支付宝收款设置暂不可用");
      }
      return;
    }
    if (rest === ALIPAY_APPROVAL_PATH) {
      requireAlipayCollectionOwner(req);
      const store = requireAlipayCollection();
      const approvals = requireAlipayApprovals();
      try {
        const items = store.current()?.enabled === true ? approvals.listApprovals("pending")
          .filter((item) => item.currency === "CNY").slice(0, 100).map((item) => ({
            approval_id: item.approval_id, negotiation_id: item.negotiation_id,
            sku: item.sku, quantity: item.quantity, unit: item.unit ?? null,
            buyer_offer_minor: item.buyer_offer_minor, currency: item.currency, expires_at: item.expires_at ?? null,
          })) : [];
        writeJson(res, 200, { items }, { "x-request-id": requestId });
      } catch {
        throw new ManagementError("unavailable", "支付宝报价审批暂不可用");
      }
      return;
    }
    if (governanceRouteDisabled(rest)) {
      writeWorkbenchProblem(res, "RESOURCE_NOT_FOUND", requestId, "资源不存在", "Workbench API 路由不存在或尚未实现。");
      return;
    }
    if (options.customerDeliveries !== undefined && rest === "/delivery/unknown") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "followups:read");
      writeJson(res, 200, {
        deliveries: options.customerDeliveries.listByStatus(auth.ctx.merchantId, "UNKNOWN"),
        reconciliation_audit: options.customerDeliveries.listReconciliationAudit(auth.ctx.merchantId),
      }, { "x-request-id": requestId });
      return;
    }
    if (options.deliveryConsent !== undefined && rest.startsWith("/delivery/")) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "followups:read");
      if (rest === "/delivery/bindings") {
        writeJson(res, 200, { bindings: options.deliveryConsent.listBindings(auth.ctx.merchantId) }, { "x-request-id": requestId });
        return;
      }
      if (rest === "/delivery/subscriptions") {
        const bindingId = url.searchParams.get("binding_id") ?? undefined;
        writeJson(res, 200, {
          subscriptions: options.deliveryConsent.listSubscriptions(auth.ctx.merchantId, bindingId),
        }, { "x-request-id": requestId });
        return;
      }
    }
    if (rest === "/products/publication-status") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:import");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can publish products");
      const channel = options.fileListingPublication;
      if (channel === undefined) throw new ManagementError("unavailable", "product publication is unavailable");
      try {
        const result = await channel.listPublished(auth.ctx.actorId);
        writeJson(res, 200, result, { "x-request-id": requestId, "cache-control": "no-store" });
      } catch (err) {
        if (err instanceof FileListingPublicationError) {
          // 不反射远端错误或凭据；页面按“状态未知”降级。
          throw new ManagementError("precondition_changed", "Kiwi网关发布状态暂不可读取，请检查连接状态后刷新。");
        }
        throw err;
      }
      return;
    }
    const listingDraftMatch = /^\/products\/publication-drafts\/(flp_[a-z0-9]+_[0-9a-f]{12})$/.exec(rest);
    if (listingDraftMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:import");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can publish products");
      const channel = options.fileListingPublication;
      if (channel === undefined) throw new ManagementError("unavailable", "product publication is unavailable");
      const result = await channel.getDraft(listingDraftMatch[1]!, auth.ctx.actorId).catch(() => {
        throw new ManagementError("precondition_changed", "无法核对当前店铺绑定，请重新检查发布记录。");
      });
      if (!result.found) throw new ManagementError("not_found", "publication draft does not exist");
      writeJson(res, 200, result, { "x-request-id": requestId, "cache-control": "no-store" });
      return;
    }
    if (rest === "/catalog/access") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can manage Catalog access");
      const channel = options.catalogConnection;
      if (channel?.getAccess === undefined) {
        throw new ManagementError("unavailable", "Catalog access configuration is not configured");
      }
      await runAccessRoute(res, requestId, () => channel.getAccess!());
      return;
    }
    if (rest === "/catalog/bound-account") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can view the bound account");
      const read = options.catalogConnection?.readBoundAccount;
      if (read === undefined) throw new ManagementError("unavailable", "Kiwi网关账户信息不可用");
      writeJson(res, 200, { email: await read() }, { "x-request-id": requestId, "cache-control": "no-store" });
      return;
    }
    if (rest === "/catalog/connect" || rest === "/catalog/connect/pairing" || rest === "/catalog/connect/reference") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can manage Catalog connection");
      const channel = options.catalogConnection;
      if (channel === undefined) throw new ManagementError("unavailable", "Catalog connection is not configured");
      if (rest.endsWith("/reference")) {
        const pairing = await channel.getPairing();
        const match = pairing && /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/portal\/connect\/(enr_[A-Za-z0-9_-]{24})$/.exec(pairing.verification_uri);
        writeJson(res, 200, { enrollment_id: match?.[1] ?? null }, { "cache-control": "no-store" });
      } else if (rest.endsWith("/pairing")) {
        const pairing = await channel.getPairing();
        writeJson(res, 200, { pairing: pairing === null ? null : {
          user_code: pairing.user_code,
          verification_uri: pairing.verification_uri,
          expires_at: pairing.expires_at,
        } }, { "x-request-id": requestId });
      } else {
        const summary = await channel.getSummary();
        // 默认状态响应白名单：配对码与设备凭据不能混入助手可读取的摘要。
        const SAFE_STAGES = new Set(["prepare", "authorize", "publish"]);
        writeJson(res, 200, {
          status: summary.status, published: summary.published,
          stage: summary.stage != null && SAFE_STAGES.has(summary.stage) ? summary.stage : null,
          agentId: summary.agentId ?? null, bindingId: summary.bindingId ?? null,
          bindingExpiresAt: summary.bindingExpiresAt ?? null,
          errorCode: summary.errorCode == null ? null : CATALOG_CONNECTION_SAFE_CODES.has(summary.errorCode)
            ? summary.errorCode : "CATALOG_CONNECTION_UNAVAILABLE",
        }, { "x-request-id": requestId });
      }
      return;
    }
    if (rest === "/overview") {
      const auth = requireActor(req);
      const runtime = await readService.getStatus(auth.ctx);
      const pendingApprovals = options
        .listPending()
        .filter((candidate) => candidate.status === "pending_approval").length;
      let negotiationsOverview: Record<string, unknown> = {
        observable: false,
        value: null,
        reason: "unified_negotiation_projection_unavailable",
      };
      if (options.negotiations !== undefined) {
        try {
          const result = await options.negotiations.list(1);
          negotiationsOverview = { observable: true, value: { total: result.total } };
        } catch {
          negotiationsOverview = {
            observable: false,
            value: null,
            reason: "negotiation_authority_unavailable",
          };
        }
      }
      writeJson(
        res,
        200,
        {
          generated_at: now().toISOString(),
          runtime,
          approvals: { observable: true, pending: pendingApprovals },
          broadcasts:
            options.workbenchFeed === undefined
              ? { observable: false, value: null, reason: "feed_authority_unavailable" }
              : {
                  observable: true,
                  value: options.workbenchFeed.summary(auth.ctx.merchantId),
                },
          promotions:
            options.workbenchPromotions === undefined
              ? { observable: false, value: null, reason: "promotion_authority_unavailable" }
              : {
                  observable: true,
                  value: options.workbenchPromotions.summary(auth.ctx.merchantId),
                },
          followers:
            options.followerSummary === undefined
              ? {
                  observable: false,
                  value: null,
                  reason: "verified_buyer_identity_resolver_unavailable",
                }
              : {
                  observable: true,
                  value: { active_verified_subjects: options.followerSummary() },
                },
          engagement:
            options.engagementSummary === undefined
              ? { observable: false, value: null, reason: "engagement_authority_unavailable" }
              : { observable: true, value: options.engagementSummary() },
          negotiations: negotiationsOverview,
        },
        { "x-request-id": requestId },
      );
      return;
    }
    if (rest === "/policy") {
      // Workbench 页面（v1）与旧 v0 页面读取同一份脱敏策略投影；
      // 此前 v1 缺少该路由，商家后台「报价规则」报 API 路由不存在。
      const auth = requireActor(req);
      writeJson(
        res,
        200,
        {
          ...await readService.getPolicy(auth.ctx),
          ...policyWorkbenchSummary(options.policyCurrent?.()),
        },
        { "x-request-id": requestId },
      );
      return;
    }
    if (rest === "/runtime/status") {
      const auth = requireActor(req);
      writeJson(res, 200, {
        ...await readService.getStatus(auth.ctx),
        merchant_name: options.merchantDisplayName?.current() ?? options.merchantName ?? null,
        merchant_name_needs_update: (options.merchantDisplayName?.needsPublicName() ?? options.merchantNameNeedsUpdate) === true,
        merchant_name_editable: options.merchantDisplayName !== undefined && auth.ctx.role === "owner",
        ...(managedUpgradeAvailable(options.managedUpgrade, options.merchantId, options.allowedOrigins, auth.ctx)
          ? { runtime_upgrade_available: true }
          : {}),
        ...(options.deploymentConfigExport !== undefined &&
          isDirectMerchantOwner(auth.ctx, options.deploymentConfigExport.ownerActorId)
          ? { deployment_export_available: true }
          : {}),
      }, { "x-request-id": requestId });
      return;
    }
    if (rest === "/products/edit-state") {
      await getProductEditState(req, res, url);
      return;
    }
    if (rest === "/products") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:read");
      const channel = options.exactProducts;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "exact product authority is not configured");
      }
      const query = pageQuery(url);
      const offset = query.cursor === undefined ? 0 : Number.parseInt(query.cursor, 10);
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new ManagementError("invalid_input", "product cursor is invalid");
      }
      const limit = Math.min(query.limit ?? 50, 100);
      const all = await channel.list();
      writeJson(
        res,
        200,
        {
          items: all.slice(offset, offset + limit).map(exactProductProjection),
          next_cursor: offset + limit < all.length ? String(offset + limit) : null,
          total: all.length,
        },
        { "x-request-id": requestId },
      );
      return;
    }
    if (rest === "/products/import-template") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:read");
      const format = url.searchParams.get("format");
      if (format !== "csv" && format !== "xlsx") {
        throw new ManagementError("invalid_input", "format must be csv or xlsx");
      }
      if (res.headersSent) {
        res.end();
        return;
      }
      const platforms = await resolvePlatformRules(options);
      if (format === "csv") {
        const body = renderImportTemplateCsv(platforms);
        res.writeHead(200, {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="kiwi-product-import-template.csv"',
          "cache-control": "no-store",
          "x-request-id": requestId,
        });
        res.end(body);
        return;
      }
      const bytes = renderImportTemplateXlsx(platforms);
      res.writeHead(200, {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": 'attachment; filename="kiwi-product-import-template.xlsx"',
        "cache-control": "no-store",
        "x-request-id": requestId,
      });
      res.end(Buffer.from(bytes));
      return;
    }
    const productMatch = /^\/products\/([^/]+)$/.exec(rest);
    if (productMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:read");
      const channel = options.exactProducts;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "exact product authority is not configured");
      }
      writeJson(
        res,
        200,
        exactProductProjection(await channel.get(pathSegment(productMatch[1] ?? ""))),
        { "x-request-id": requestId },
      );
      return;
    }
    if (rest === "/approvals") {
      const auth = requireActor(req);
      writeJson(res, 200, await readService.listApprovals(auth.ctx, pageQuery(url)), {
        "x-request-id": requestId,
      });
      return;
    }
    if (rest === "/negotiations") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "approvals:read");
      const query = pageQuery(url);
      const statusRaw = url.searchParams.get("status");
      if (statusRaw !== null && statusRaw !== "" && !(NEGOTIATION_STATUS_FILTERS as readonly string[]).includes(statusRaw)) {
        throw new ManagementError("invalid_input", "status must be active, agreement or all");
      }
      const observer = options.negotiationObserver;
      if (observer !== undefined) {
        writeJson(
          res,
          200,
          observer.list({
            ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
            ...(statusRaw !== null && statusRaw !== ""
              ? { status: statusRaw as NegotiationStatusFilter }
              : {}),
          }),
          { "x-request-id": requestId },
        );
        return;
      }
      if (statusRaw !== null && statusRaw !== "") {
        throw new ManagementError(
          "unavailable",
          "status filtering requires the negotiation observer projection",
        );
      }
      const channel = options.negotiations;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "negotiation authority is not configured");
      }
      writeJson(res, 200, await channel.list(query.limit), { "x-request-id": requestId });
      return;
    }
    const negotiationMatch = /^\/negotiations\/([^/]+)$/.exec(rest);
    if (negotiationMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "approvals:read");
      const observer = options.negotiationObserver;
      if (observer !== undefined) {
        writeJson(res, 200, observer.timeline(pathSegment(negotiationMatch[1] ?? "")), {
          "x-request-id": requestId,
        });
        return;
      }
      const channel = options.negotiations;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "negotiation authority is not configured");
      }
      writeJson(res, 200, await channel.get(pathSegment(negotiationMatch[1] ?? "")), {
        "x-request-id": requestId,
      });
      return;
    }
    if (rest === "/reports") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "operations:read");
      const builder = options.operationsReports;
      if (builder === undefined) {
        throw new ManagementError("unavailable", "operations report authority is not configured");
      }
      const periodRaw = url.searchParams.get("period");
      writeJson(res, 200, builder.build(parseReportPeriod(periodRaw)), {
        "x-request-id": requestId,
      });
      return;
    }
    if (rest === "/broadcasts") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "approvals:read");
      const feed = requireWorkbenchFeed();
      writeJson(res, 200, feed.listBroadcasts(auth.ctx.merchantId, pageQuery(url)), {
        "x-request-id": requestId,
      });
      return;
    }
    if (rest === "/operator-grants") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "grants:manage");
      const grants = requireWorkbenchGrants();
      writeJson(res, 200, grants.listGrants(auth.ctx.merchantId, pageQuery(url)), {
        "x-request-id": requestId,
      });
      return;
    }
    if (rest === "/promotions") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:read");
      writeJson(
        res,
        200,
        requireWorkbenchPromotions().listPromotions(auth.ctx.merchantId, pageQuery(url)),
        { "x-request-id": requestId },
      );
      return;
    }
    const promotionMatch = /^\/promotions\/([^/]+)$/.exec(rest);
    if (promotionMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "products:read");
      const value = requireWorkbenchPromotions().getPromotion(
        auth.ctx.merchantId,
        pathSegment(promotionMatch[1] ?? ""),
      );
      if (value === undefined) throw new ManagementError("not_found", "unknown promotion");
      writeJson(res, 200, value, { "x-request-id": requestId });
      return;
    }
    const promotionWorkflowMatch = /^\/promotion-workflows\/([^/]+)$/.exec(rest);
    if (promotionWorkflowMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "operations:read");
      const workflow = options.promotionBroadcastWorkflows?.get(
        auth.ctx.merchantId,
        pathSegment(promotionWorkflowMatch[1] ?? ""),
      );
      if (workflow === undefined) {
        throw new ManagementError("not_found", "unknown promotion broadcast workflow");
      }
      writeJson(res, 200, workflow, { "x-request-id": requestId });
      return;
    }
    const broadcastMatch = /^\/broadcasts\/([^/]+)$/.exec(rest);
    if (broadcastMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "approvals:read");
      const value = requireWorkbenchFeed().getBroadcast(
        auth.ctx.merchantId,
        pathSegment(broadcastMatch[1] ?? ""),
      );
      if (value === undefined) throw new ManagementError("not_found", "unknown broadcast");
      writeJson(res, 200, value, { "x-request-id": requestId });
      return;
    }
    const approvalMatch = /^\/approvals\/([^/]+)$/.exec(rest);
    if (approvalMatch !== null) {
      const auth = requireActor(req);
      writeJson(
        res,
        200,
        await readService.getApproval(auth.ctx, pathSegment(approvalMatch[1] ?? "")),
        { "x-request-id": requestId },
      );
      return;
    }
    const operationMatch = /^\/operations\/([^/]+)$/.exec(rest);
    if (operationMatch !== null) {
      const auth = requireActor(req);
      writeJson(
        res,
        200,
        readService.getOperation(auth.ctx, pathSegment(operationMatch[1] ?? "")),
        { "x-request-id": requestId },
      );
      return;
    }
    if (rest === "/alerts") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "operations:read");
      const store = options.workbenchReconciliation;
      if (store === undefined) {
        throw new ManagementError("unavailable", "Workbench alert authority is not configured");
      }
      writeJson(res, 200, store.listAlerts(auth.ctx.merchantId, pageQuery(url)), {
        "x-request-id": requestId,
      });
      return;
    }
    if (rest === "/events") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "operations:read");
      const store = options.workbenchEvents;
      if (store === undefined) {
        throw new ManagementError("unavailable", "Workbench event projection is not configured");
      }
      const query = pageQuery(url);
      writeJson(
        res,
        200,
        store.list(auth.ctx.merchantId, {
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        }),
        { "x-request-id": requestId },
      );
      return;
    }
    const privacyRequestMatch = /^\/privacy-requests\/([^/]+)$/u.exec(rest);
    if (privacyRequestMatch !== null) {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "operations:read");
      const request = options.workbenchRetention?.getRequest(
        pathSegment(privacyRequestMatch[1] ?? ""),
        auth.ctx.merchantId,
      );
      if (request === undefined) {
        throw new ManagementError("not_found", "unknown privacy request");
      }
      writeJson(
        res,
        200,
        {
          request_id: request.requestId,
          status: request.status,
          consent_generation: request.consentGeneration,
          received_at: request.receivedAt,
          updated_at: request.updatedAt,
          ...(request.limitationReason !== undefined
            ? { limitation_reason: request.limitationReason }
            : {}),
        },
        { "x-request-id": requestId },
      );
      return;
    }
    const confirmationMatch = /^\/confirmations\/([^/]+)$/.exec(rest);
    if (confirmationMatch !== null) {
      const auth = requireActor(req);
      writeJson(
        res,
        200,
        requireWorkbenchConfirmations().requestProjection({
          confirmationId: pathSegment(confirmationMatch[1] ?? ""),
          merchantId: auth.ctx.merchantId,
          actorId: auth.ctx.actorId,
        }),
        { "x-request-id": requestId },
      );
      return;
    }
    const confirmationRefMatch = /^\/confirmations\/by-ref\/([^/]+)$/.exec(rest);
    if (confirmationRefMatch !== null) {
      const auth = requireActor(req);
      writeJson(
        res,
        200,
        requireWorkbenchConfirmations().requestProjectionByRef({
          requestRef: pathSegment(confirmationRefMatch[1] ?? ""),
          merchantId: auth.ctx.merchantId,
          actorId: auth.ctx.actorId,
        }),
        { "x-request-id": requestId },
      );
      return;
    }
    if (options.merchantOperations !== undefined) {
      const ops = options.merchantOperations;
      if (rest === "/operating-plans") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "plans:read");
        writeJson(res, 200, { plans: ops.listPlans() }, { "x-request-id": requestId });
        return;
      }
      const planMatch = /^\/operating-plans\/([^/]+)$/.exec(rest);
      if (planMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "plans:read");
        writeJson(res, 200, ops.getPlan(pathSegment(planMatch[1] ?? "")), { "x-request-id": requestId });
        return;
      }
      if (rest === "/opportunities") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "opportunities:read");
        writeJson(res, 200, { opportunities: ops.listOpportunities() }, { "x-request-id": requestId });
        return;
      }
      const opportunityMatch = /^\/opportunities\/([^/]+)$/.exec(rest);
      if (opportunityMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "opportunities:read");
        writeJson(res, 200, ops.getOpportunity(pathSegment(opportunityMatch[1] ?? "")), { "x-request-id": requestId });
        return;
      }
      const proposalsMatch = /^\/opportunities\/([^/]+)\/proposals$/.exec(rest);
      if (proposalsMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "opportunities:read");
        writeJson(res, 200, { proposals: ops.listProposals(pathSegment(proposalsMatch[1] ?? "")) }, { "x-request-id": requestId });
        return;
      }
      if (rest === "/followups") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "followups:read");
        writeJson(res, 200, { followups: ops.listFollowUps() }, { "x-request-id": requestId });
        return;
      }
      if (rest === "/orders") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "orders:read");
        writeJson(res, 200, { orders: ops.listOrders() }, { "x-request-id": requestId });
        return;
      }
      if (rest === "/learning/corrections") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, { corrections: ops.listCorrections() }, { "x-request-id": requestId });
        return;
      }
      const recoveryMatch = /^\/learning\/evaluations\/([^/]+)\/recovery$/.exec(rest);
      if (recoveryMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:review");
        writeJson(res, 200, ops.getEvaluationRecovery(pathSegment(recoveryMatch[1] ?? ""), {
          actor_id: auth.ctx.actorId, merchant_id: auth.ctx.merchantId, auth_method: auth.ctx.authMethod, permissions: [...auth.ctx.permissions],
        }), { "x-request-id": requestId });
        return;
      }
      const correctionMatch = /^\/learning\/corrections\/([^/]+)$/.exec(rest);
      if (correctionMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, ops.getCorrection(pathSegment(correctionMatch[1] ?? "")), {
          "x-request-id": requestId,
        });
        return;
      }
      if (rest === "/learning/candidates") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, { candidates: ops.listCandidates() }, { "x-request-id": requestId });
        return;
      }
      const candidateMatch = /^\/learning\/candidates\/([^/]+)$/.exec(rest);
      if (candidateMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, ops.getCandidate(pathSegment(candidateMatch[1] ?? "")), {
          "x-request-id": requestId,
        });
        return;
      }
      if (rest === "/learning/reviews") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, { reviews: ops.listReviews() }, { "x-request-id": requestId });
        return;
      }
      const reviewMatch = /^\/learning\/reviews\/([^/]+)$/.exec(rest);
      if (reviewMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, ops.getReview(pathSegment(reviewMatch[1] ?? "")), {
          "x-request-id": requestId,
        });
        return;
      }
      if (rest === "/learning/releases/active") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        const skillKey = url.searchParams.get("skill_key");
        if (skillKey === null || skillKey.trim() === "") {
          throw new ManagementError("invalid_input", "skill_key query parameter is required");
        }
        writeJson(res, 200, ops.getActiveRelease(skillKey));
        return;
      }
      if (rest === "/learning/releases") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        const skillKey = url.searchParams.get("skill_key") ?? undefined;
        writeJson(res, 200, { releases: ops.listReleases(skillKey) }, {
          "x-request-id": requestId,
        });
        return;
      }
      const releaseMatch = /^\/learning\/releases\/([^/]+)$/.exec(rest);
      if (releaseMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "learning:read");
        writeJson(res, 200, ops.getRelease(pathSegment(releaseMatch[1] ?? "")), {
          "x-request-id": requestId,
        });
        return;
      }
      if (rest === "/automation/rules") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "followups:read");
        writeJson(res, 200, { rules: ops.listRules() }, { "x-request-id": requestId });
        return;
      }
      const ruleMatch = /^\/automation\/rules\/([^/]+)$/.exec(rest);
      if (ruleMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "followups:read");
        writeJson(res, 200, ops.getRule(pathSegment(ruleMatch[1] ?? "")), {
          "x-request-id": requestId,
        });
        return;
      }
      if (rest === "/automation/artifacts") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "followups:read");
        const taskId = url.searchParams.get("task_id") ?? undefined;
        writeJson(res, 200, { artifacts: ops.listArtifacts(taskId) }, {
          "x-request-id": requestId,
        });
        return;
      }
    }
    writeWorkbenchProblem(
      res,
      "RESOURCE_NOT_FOUND",
      requestId,
      "资源不存在",
      "Workbench API 路由不存在或尚未实现。",
    );
  }

  function alipayPreviewMac(
    auth: ReturnType<typeof requireActor>,
    expectedVersion: string | null,
    draft: Omit<AlipayCollectionConfig, "version">,
    expiry: number,
  ): string {
    return createHmac("sha256", alipayPreviewKey).update(JSON.stringify([
      auth.sessionId, auth.ctx.actorId, auth.ctx.merchantId, auth.ctx.generation, expectedVersion, draft, expiry,
    ])).digest("base64url");
  }

  async function writeAlipayCollection(req: IncomingMessage, res: ServerResponse, requestId: string, action: "preview" | "save" | "disable"): Promise<void> {
    try {
      const auth = requireAlipayCollectionOwner(req);
      assertWriteGuards(req, auth.sessionId);
      const store = requireAlipayCollection();
      const allowed = action === "disable" ? ["expected_version", "confirm_disable"]
        : ["expected_version", "enabled", "recipient", "account", "qr_png_base64"];
      if (action === "save") allowed.push("confirmation_ref", "confirm_owner_rights");
      const fields = alipayFields(await readJsonBody(req), allowed);
      const expectedVersion = alipayExpectedVersion(fields["expected_version"]);
      // Body streaming awaited above; recheck owner authority before creating a preview or writing.
      if (auth.ctx.generation !== requireAlipayCollectionOwner(req).ctx.generation) {
        throw new AlipayCollectionConflict();
      }
      const current = store.current();
      if ((current?.version ?? null) !== expectedVersion) throw new AlipayCollectionConflict();
      if (action === "disable") {
        if (fields["confirm_disable"] !== true) throw new ManagementError("invalid_input", "请明确确认停用收款方式");
        if (current?.enabled !== true) throw new AlipayCollectionConflict();
        const { version, ...details } = current;
        const disabled = store.replace(version, { ...details, enabled: false }, auth.ctx.actorId, now().toISOString());
        writeJson(res, 200, alipayCollectionSummary(disabled), { "x-request-id": requestId });
        return;
      }
      const draft = alipayCollectionInput(fields);
      if (action === "preview") {
        const expiry = now().getTime() + CONFIRMATION_TTL_MS;
        const token = `${expiry}.${alipayPreviewMac(auth, expectedVersion, draft, expiry)}`;
        writeJson(res, 200, { ...alipayCollectionSummary(draft), confirmation_ref: token }, { "x-request-id": requestId });
        return;
      }
      if (fields["confirm_owner_rights"] !== true) {
        throw new ManagementError("invalid_input", "请明确确认你有权使用该收款主体及账号或收款码");
      }
      const token = fields["confirmation_ref"];
      const parsed = typeof token === "string" ? /^(\d{1,15})\.([A-Za-z0-9_-]{43})$/.exec(token) : null;
      if (parsed === null || Number(parsed[1]) <= now().getTime() || !timingSafeEqual(
        Buffer.from(parsed[2]!), Buffer.from(alipayPreviewMac(auth, expectedVersion, draft, Number(parsed[1]))),
      )) {
        throw new ManagementError("precondition_changed", "收款信息、会话或确认有效期已变化，请重新预览");
      }
      const result = store.replace(expectedVersion, draft, auth.ctx.actorId, now().toISOString());
      writeJson(res, 200, alipayCollectionSummary(result), { "x-request-id": requestId });
    } catch (error) {
      if (error instanceof ManagementError || error instanceof ActorContextError) throw error;
      if (error instanceof AlipayCollectionConflict) throw new ManagementError("precondition_changed", error.message);
      if (error instanceof BodyTooLarge) {
        writeJson(res, 413, errorBody("invalid_input", "request body too large"), { "x-request-id": requestId });
        return;
      }
      // No unexpected exception (including SQLite diagnostics) is reflected or logged here.
      throw new ManagementError("unavailable", "支付宝收款设置暂不可用");
    }
  }

  async function approveAlipayTotal(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<void> {
    const auth = requireAlipayCollectionOwner(req);
    assertWriteGuards(req, auth.sessionId);
    const approvals = requireAlipayApprovals();
    const store = requireAlipayCollection();
    try {
      const fields = alipayFields(await readJsonBody(req), [
        "approval_id", "expected_version", "approved_minor", "alipay_total_minor", "confirm_final_total",
      ]);
      const approvalId = requireString(fields["approval_id"], "approval_id");
      const expectedVersion = alipayExpectedVersion(fields["expected_version"]);
      const approvedMinor = requirePositiveInteger(fields["approved_minor"], "approved_minor");
      const totalMinor = requirePositiveInteger(fields["alipay_total_minor"], "alipay_total_minor");
      if (!Number.isSafeInteger(approvedMinor) || !Number.isSafeInteger(totalMinor)) {
        throw new ManagementError("invalid_input", "单价与最终应付总额必须是安全整数分");
      }
      if (fields["confirm_final_total"] !== true) {
        throw new ManagementError("invalid_input", "请明确确认包含适用运费、税费及其他费用的 CNY 最终应付总额");
      }
      const current = store.current();
      // The session or generation could have changed while the request body was streaming.
      if (auth.ctx.generation !== requireAlipayCollectionOwner(req).ctx.generation ||
          current?.enabled !== true || current.version !== expectedVersion) throw new AlipayCollectionConflict();
      const pending = approvals.listApprovals("pending").find((item) => item.approval_id === approvalId && item.currency === "CNY");
      if (pending === undefined) throw new ManagementError("not_found", "未找到待审批的人民币报价");
      const subtotal = approvedMinor * pending.quantity;
      if (subtotal <= 0 || !Number.isSafeInteger(subtotal) || totalMinor < subtotal) {
        throw new ManagementError("invalid_input", "最终应付总额不得低于已确认单价与数量计算的商品小计");
      }
      const receipt = approvals.approve({
        approval_id: approvalId, approved_minor: approvedMinor, alipay_total_minor: totalMinor, actor: auth.ctx.actorId,
      });
      writeJson(res, 200, {
        approval_id: receipt.approval_id, status: receipt.status,
        approved_minor: receipt.approved_minor, alipay_total_minor: receipt.alipay_total_minor,
      }, { "x-request-id": requestId });
    } catch (error) {
      if (error instanceof ManagementError || error instanceof ActorContextError) throw error;
      if (error instanceof AlipayCollectionConflict) throw new ManagementError("precondition_changed", error.message);
      if (error instanceof BodyTooLarge) {
        writeJson(res, 413, errorBody("invalid_input", "request body too large"), { "x-request-id": requestId });
        return;
      }
      if (error instanceof NegotiationOpsError) {
        if (error.code === "not_found" || error.code === "conflict") {
          throw new ManagementError("precondition_changed", "待审批报价已变更，请刷新后再试");
        }
        if (error.code === "forbidden" || error.code === "invalid_request") {
          throw new ManagementError("invalid_input", "金额不符合当前报价规则，请核对后再试");
        }
      }
      throw new ManagementError("unavailable", "支付宝报价审批暂不可用");
    }
  }

  async function routeWorkbenchV1Post(
    req: IncomingMessage,
    res: ServerResponse,
    rest: string,
    requestId: string,
    url: URL,
  ): Promise<void> {
    if (rest === "/staff-check") {
      const owner = () => {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "products:read");
        if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "仅店主可演练店员接待。");
        return auth.ctx;
      };
      const actor = owner();
      if (url.search !== "") throw new ManagementError("invalid_input", "体检不接受查询参数。");
      const source = options.fileStaffCheck;
      if (!source || !options.policyCurrent || !options.workbenchPromotions) {
        throw new ManagementError("unavailable", "仅支持本店文件商品源及本地报价规则。");
      }
      const input = parseStaffCheck(await readJsonBody(req, 2048).catch(() => {
        throw new ManagementError("invalid_input", "请提交有效且不超过 2 KB 的体检参数。");
      }));
      const latest = owner();
      if (latest.actorId !== actor.actorId || latest.generation !== actor.generation) {
        throw new ManagementError("conflict", "管理权限已变更，请刷新后重试。");
      }
      try {
        const result = runStaffCheck({
          ...input, source, merchantId: actor.merchantId, checkedAt: now().toISOString(),
          accepting: options.serviceState.gateCheck().accepting,
          policy: options.policyCurrent(), promotions: options.workbenchPromotions,
        });
        writeJson(res, 200, result, { "x-request-id": requestId });
      } catch (error) {
        if (error instanceof ManagementError) throw error;
        throw new ManagementError("unavailable", "本店商品资料或规则暂不可读取。");
      }
      return;
    }
    if (rest === "/products/json-import") {
      const access = options.productJson;
      const channel = options.productsImport;
      if (!access || !channel || url.search || singleHeader(req,"origin") !== access.origin)
        throw new ManagementError("forbidden","请在原店本人页核对商品。");
      const auth = requireActor(req);
      const checkOwner = () => {
        const live = requireActor(req);
        assertWriteGuards(req,live.sessionId);
        authorizeOrThrow(live.ctx,"products:import");
        if (live.sessionId !== auth.sessionId || live.ctx.role !== "owner" || live.ctx.actorId !== access.owner ||
            live.ctx.merchantId !== options.merchantId || live.ctx.generation !== auth.ctx.generation)
          throw new ManagementError("forbidden","仅原店店主可以确认导入。");
      };
      checkOwner();
      const body = requireObject(await readJsonBody(req),"input");
      const rules = await options.marketplacePlatforms?.();
      const binding = await access.binding().catch(()=>undefined);
      checkOwner();
      if (!binding) throw new ManagementError("unavailable","原店暂时无法核实。");
      const login = createHmac("sha256",csrfKey).update(JSON.stringify(
        ["json-import",auth.sessionId,auth.ctx.generation,access.owner,options.merchantId])).digest("hex");
      writeJson(res,200,reviewJsonImport({body,access,binding,login,merchantId:options.merchantId,
        operations,rules,commit:table=>channel.commit(table)}),{"x-request-id":requestId});
      return;
    }
    if (rest === "/policy/private-floor") {
      const floor=options.privateFloor;
      if(!floor||singleHeader(req,"origin")!==floor.origin)
        throw new ManagementError("forbidden","请在原店本人页核对报价规则。");
      const auth=requireActor(req);
      assertWriteGuards(req,auth.sessionId);
      authorizeOrThrow(auth.ctx,"policy:draft");
      const current=()=>{
        const live=requireActor(req);
        return live.sessionId===auth.sessionId&&live.ctx.authMethod==="admin-session"&&live.ctx.role==="owner"&&
          live.ctx.actorId===floor.owner&&live.ctx.merchantId===options.merchantId&&live.ctx.generation===auth.ctx.generation;
      };
      if(!current())throw new ManagementError("forbidden","仅原店店主可以更改私有规则。");
      const body=requireObject(await readJsonBody(req,2048),"input");
      const binding=await floor.binding().catch(()=>undefined);
      if(!binding)throw new ManagementError("unavailable","暂时无法核实原店。");
      const login=createHmac("sha256",csrfKey).update(JSON.stringify(["floor",auth.sessionId,auth.ctx.generation,floor.owner,options.merchantId])).digest("hex");
      writeJson(res,200,floor.review(body,binding,login,current),{"x-request-id":requestId});
      return;
    }
    if (rest === "/orders/manual-correction") {
      const access=options.orderCorrection;
      if(!access || singleHeader(req,"origin")!==access.origin)
        throw new ManagementError("forbidden","请从原店本人页核对订单。");
      const auth=requireActor(req);
      assertWriteGuards(req,auth.sessionId);
      authorizeOrThrow(auth.ctx,"orders:report");
      const current=()=>{
        const latest=requireActor(req);
        return latest.sessionId===auth.sessionId&&latest.ctx.role==="owner"&&latest.ctx.authMethod==="admin-session"&&
          latest.ctx.actorId===access.owner&&latest.ctx.merchantId===options.merchantId&&latest.ctx.generation===auth.ctx.generation;
      };
      if(!current())throw new ManagementError("forbidden","仅原店店主能更正人工申报。");
      const body=requireObject(await readJsonBody(req,65536),"input");
      const binding=await access.binding().catch(()=>undefined);
      if(!binding)throw new ManagementError("unavailable","暂时无法核实原店。");
      const login=createHmac("sha256",csrfKey).update(JSON.stringify(["order-review",auth.sessionId,auth.ctx.generation,access.owner,options.merchantId])).digest("hex");
      const result=reviewOrder({body,binding,current,store:access.store,login,now:now().getTime()});
      writeJson(res,200,result,{"x-request-id":requestId});
      return;
    }
    if (rest === "/runtime/display-name/review") {
      const review = options.displayReview;
      if (!review) throw new ManagementError("unavailable", "本店暂不支持会话改名。");
      const checkOwner = () => {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "onboarding:manage");
        if (auth.ctx.role !== "owner" || auth.ctx.merchantId !== options.merchantId || auth.ctx.actorId !== review.owner)
          throw new ManagementError("forbidden", "请由原店店主核对显示名。");
        return auth;
      };
      const initial = checkOwner();
      const fields = objectFields(await readJsonBody(req, 1024), ["review_id","action","snapshot"]);
      const id = fields["review_id"], action = fields["action"];
      if (typeof id !== "string" || !/^name_[a-f0-9]{48}$/.test(id) || (action !== "inspect" && action !== "confirm"))
        throw new ManagementError("invalid_input", "请从原会话重新打开改名请求。");
      // Bind the displayed review to this login and generation, outside the chat channel.
      const snapshot = createHmac("sha256", csrfKey)
        .update(JSON.stringify(["display-review", initial.sessionId, initial.ctx.generation, id]))
        .digest("base64url");
      if (action === "confirm" ? fields["snapshot"] !== snapshot : fields["snapshot"] !== undefined)
        throw new ManagementError("forbidden", "请先在原店核对本次改名。");
      const result = await review.run(id,action,()=>{
        const latest = checkOwner();
        return latest.sessionId === initial.sessionId && latest.ctx.generation === initial.ctx.generation;
      });
      if (result.status !== "awaiting_owner" && result.status !== "applied")
        throw new ManagementError("conflict", "请回原会话核对当前名称及请求有效期。");
      writeJson(res, 200, action === "inspect" ? {...result,snapshot} : result, { "x-request-id": requestId });
      return;
    }
    if (rest === "/runtime/display-name") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "只有店主可以修改商家显示名。");
      const displayName = options.merchantDisplayName;
      if (displayName === undefined) throw new ManagementError("unavailable", "此实例暂不支持修改商家显示名。");
      const fields = objectFields(await readJsonBody(req), ["display_name"]);
      const name = normalizeMerchantDisplayName(fields["display_name"]);
      if (name === undefined) throw new ManagementError("invalid_input", "请输入 1 至 80 个字符的商家显示名，不能使用占位名或控制字符。");
      const latest = requireActor(req);
      authorizeOrThrow(latest.ctx, "onboarding:manage");
      if (latest.ctx.role !== "owner" || latest.ctx.generation !== auth.ctx.generation) {
        throw new ManagementError("conflict", "当前管理权限或部署代次已变更，请刷新后重试。");
      }
      displayName.save(name);
      writeJson(res, 200, { merchant_name: name }, { "x-request-id": requestId });
      return;
    }
    if (rest === ALIPAY_APPROVAL_PATH) {
      await approveAlipayTotal(req, res, requestId);
      return;
    }
    if (rest === ALIPAY_COLLECTION_PATH || rest === `${ALIPAY_COLLECTION_PATH}/preview` || rest === `${ALIPAY_COLLECTION_PATH}/disable`) {
      await writeAlipayCollection(req, res, requestId, rest.endsWith("/preview") ? "preview" : rest.endsWith("/disable") ? "disable" : "save");
      return;
    }
    if (governanceRouteDisabled(rest)) {
      writeWorkbenchProblem(res, "RESOURCE_NOT_FOUND", requestId, "资源不存在", "Workbench API 路由不存在或尚未实现。");
      return;
    }
    if (options.deliveryConsent !== undefined && rest.startsWith("/delivery/")) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "followups:manage");
      const body = await readJsonBody(req);
      const fields = objectFields(body, [
        "channel",
        "address_ref",
        "proof_ref",
        "expected_epoch",
        "binding_id",
        "purpose",
        "max_per_day",
        "expires_at",
        "consent_evidence_ref",
        "verified_not_executed",
        "channel_idempotent",
      ]);
      const retryMatch = /^\/delivery\/unknown\/([^/]+)\/retry$/.exec(rest);
      if (retryMatch !== null) {
        if (options.customerDeliveries === undefined) {
          writeWorkbenchProblem(res, "RESOURCE_NOT_FOUND", requestId, "资源不存在", "投递记录不可用。");
          return;
        }
        // The deployed SMTP adapter cannot prove non-execution or deduplicate a retry.
        // Keep UNKNOWN available for inspection until a trusted reconciliation adapter exists.
        throw new ManagementError(
          "precondition_changed",
          "渠道尚未提供可验证的未发送回执，结果未知的通知不能重发",
        );
      }
      if (rest === "/delivery/bindings") {
        writeJson(res, 201, deliveryCall(() =>
          options.deliveryConsent!.createBinding({
            merchant_id: auth.ctx.merchantId,
            channel: deliveryField(fields, "channel") as "wechat" | "sms" | "email" | "in_app",
            address_ref: deliveryField(fields, "address_ref"),
            proof_ref: deliveryField(fields, "proof_ref"),
          }),
        ), { "x-request-id": requestId });
        return;
      }
      const revokeBindingMatch = /^\/delivery\/bindings\/([^/]+)\/revoke$/.exec(rest);
      if (revokeBindingMatch !== null) {
        writeJson(res, 200, deliveryCall(() =>
          options.deliveryConsent!.revokeBinding(
            auth.ctx.merchantId,
            pathSegment(revokeBindingMatch[1] ?? ""),
            deliveryNumber(fields, "expected_epoch"),
          ),
        ), { "x-request-id": requestId });
        return;
      }
      if (rest === "/delivery/subscriptions") {
        const expiresAt = typeof fields["expires_at"] === "string" ? fields["expires_at"] : null;
        writeJson(res, 201, deliveryCall(() =>
          options.deliveryConsent!.createSubscription({
            merchant_id: auth.ctx.merchantId,
            binding_id: deliveryField(fields, "binding_id"),
            purpose: deliveryField(fields, "purpose") as "arrival_notification" | "status_notification" | "service_reply",
            max_per_day: deliveryNumber(fields, "max_per_day"),
            expires_at: expiresAt,
            consent_evidence_ref: deliveryField(fields, "consent_evidence_ref"),
          }),
        ), { "x-request-id": requestId });
        return;
      }
      const unsubscribeMatch = /^\/delivery\/subscriptions\/([^/]+)\/unsubscribe$/.exec(rest);
      if (unsubscribeMatch !== null) {
        writeJson(res, 200, deliveryCall(() =>
          options.deliveryConsent!.unsubscribe(
            auth.ctx.merchantId,
            pathSegment(unsubscribeMatch[1] ?? ""),
            deliveryNumber(fields, "expected_epoch"),
          ),
        ), { "x-request-id": requestId });
        return;
      }
    }
    if (options.merchantOperations !== undefined) {
      const ops = options.merchantOperations;
      const readOpsBody = async (): Promise<{ body: unknown; idempotencyKey?: string }> => {
        const body = await readJsonBody(req);
        if (body !== null && typeof body === "object" && !Array.isArray(body)) {
          const key = (body as Record<string, unknown>).idempotency_key;
          if (typeof key === "string" && key !== "") return { body, idempotencyKey: key };
        }
        return { body };
      };
      if (rest === "/operating-plans") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "plans:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.createPlan(body, auth.ctx.actorId, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      const planActionMatch = /^\/operating-plans\/([^/]+)\/(pause|resume)$/.exec(rest);
      if (planActionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "plans:manage");
        const planId = pathSegment(planActionMatch[1] ?? "");
        const { body } = await readOpsBody();
        writeJson(res, 200,
          planActionMatch[2] === "pause"
            ? ops.pausePlan(planId, body, auth.ctx.actorId)
            : ops.resumePlan(planId, body, auth.ctx.actorId),
          { "x-request-id": requestId });
        return;
      }
      if (rest === "/opportunities") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.createOpportunity(body, auth.ctx.actorId, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      const requirementMatch = /^\/opportunities\/([^/]+)\/requirements$/.exec(rest);
      if (requirementMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 200, ops.recordRequirement(pathSegment(requirementMatch[1] ?? ""), body, auth.ctx.actorId, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      const advanceOpportunityMatch = /^\/opportunities\/([^/]+)\/advance$/.exec(rest);
      if (advanceOpportunityMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 200, ops.advanceOpportunity(pathSegment(advanceOpportunityMatch[1] ?? ""), body, auth.ctx.actorId, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      if (rest === "/proposal-sets") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.prepareProposal(body, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      if (rest === "/proposal-sets/select") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.selectProposal(body, auth.ctx.actorId, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      if (rest === "/proposal-sets/approve") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "approvals:decide");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.approveProposal(body, idempotencyKey), { "x-request-id": requestId });
        return;
      }
      if (rest === "/followups") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const { body } = await readOpsBody();
        writeJson(res, 201, ops.scheduleFollowUp(body), { "x-request-id": requestId });
        return;
      }
      const followUpActionMatch = /^\/followups\/([^/]+)\/(claim|finish|stop)$/.exec(rest);
      if (followUpActionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const taskId = pathSegment(followUpActionMatch[1] ?? "");
        const { body } = await readOpsBody();
        const action = followUpActionMatch[2];
        writeJson(res, 200,
          action === "claim" ? ops.claimFollowUp(taskId, body)
            : action === "finish" ? ops.finishFollowUp(taskId, body)
              : ops.stopFollowUp(taskId, body),
          { "x-request-id": requestId });
        return;
      }
      if (rest === "/orders/reports") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "orders:report");
        const { body } = await readOpsBody();
        writeJson(res, 201, ops.recordOrderReport(body, auth.ctx.actorId), { "x-request-id": requestId });
        return;
      }
      if (rest === "/orders/csv") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "orders:report");
        const { body } = await readOpsBody();
        writeJson(res, 201, { orders: ops.recordCsvOrderReport(body, auth.ctx.actorId) }, { "x-request-id": requestId });
        return;
      }
      const orderAttributionMatch = /^\/orders\/([^/]+)\/attributions$/.exec(rest);
      if (orderAttributionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "orders:report");
        const { body } = await readOpsBody();
        writeJson(res, 200, ops.attributeOrder(pathSegment(orderAttributionMatch[1] ?? ""), body), { "x-request-id": requestId });
        return;
      }
      const orderRefundMatch = /^\/orders\/([^/]+)\/refunds$/.exec(rest);
      if (orderRefundMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "orders:report");
        const { body } = await readOpsBody();
        writeJson(res, 200, ops.recordOrderRefund(pathSegment(orderRefundMatch[1] ?? ""), body), { "x-request-id": requestId });
        return;
      }
      const orderContributionMatch = /^\/orders\/([^/]+)\/contribution$/.exec(rest);
      if (orderContributionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "contribution:manage");
        const { body } = await readOpsBody();
        writeJson(res, 200, ops.assessOrderContribution(pathSegment(orderContributionMatch[1] ?? ""), body), { "x-request-id": requestId });
        return;
      }
      if (rest === "/learning/corrections") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          201,
          writeGoverned(() => ops.submitCorrection(
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      const recoveryMatch = /^\/learning\/evaluations\/([^/]+)\/recovery$/.exec(rest);
      if (recoveryMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:review");
        const { body } = await readOpsBody();
        let result: unknown;
        try {
          result = await ops.resolveEvaluationRecovery(pathSegment(recoveryMatch[1] ?? ""), body, {
            actor_id: auth.ctx.actorId, merchant_id: auth.ctx.merchantId, auth_method: auth.ctx.authMethod, permissions: [...auth.ctx.permissions],
          });
        } catch (error) {
          if (error instanceof GovernanceRuntimeError || error instanceof InstanceOwnershipError) {
            throw new ManagementError("conflict", "governance ownership is not held by this process");
          }
          throw error;
        }
        writeJson(res, 200, result, { "x-request-id": requestId });
        return;
      }
      const promoteCorrectionMatch = /^\/learning\/corrections\/([^/]+)\/promote$/.exec(rest);
      if (promoteCorrectionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          writeGoverned(() => ops.promoteCorrection(
            pathSegment(promoteCorrectionMatch[1] ?? ""),
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      if (rest === "/learning/candidates") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          201,
          writeGoverned(() => ops.proposeCandidate(
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      const reviseCandidateMatch = /^\/learning\/candidates\/([^/]+)\/revise$/.exec(rest);
      if (reviseCandidateMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          writeGoverned(() => ops.reviseCandidate(
            pathSegment(reviseCandidateMatch[1] ?? ""),
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      const reviewCandidateMatch = /^\/learning\/candidates\/([^/]+)\/review$/.exec(rest);
      if (reviewCandidateMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:review");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          writeGoverned(() => ops.reviewCandidate(
            pathSegment(reviewCandidateMatch[1] ?? ""),
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      if (rest === "/learning/releases/publish") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:publish");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          201,
          writeGoverned(() => ops.publishRelease(
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      const rollbackReleaseMatch = /^\/learning\/releases\/([^/]+)\/rollback$/.exec(rest);
      if (rollbackReleaseMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:publish");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          writeGoverned(() => ops.rollbackRelease(
            pathSegment(rollbackReleaseMatch[1] ?? ""),
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      const revokeReleaseMatch = /^\/learning\/releases\/([^/]+)\/revoke$/.exec(rest);
      if (revokeReleaseMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "learning:publish");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          writeGoverned(() => ops.revokeRelease(
            pathSegment(revokeReleaseMatch[1] ?? ""),
            body,
            {
              actor_id: auth.ctx.actorId,
              merchant_id: auth.ctx.merchantId,
              auth_method: auth.ctx.authMethod,
              permissions: [...auth.ctx.permissions],
            },
            idempotencyKey,
          )),
          { "x-request-id": requestId },
        );
        return;
      }
      if (rest === "/automation/rules/prepare") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const { body } = await readOpsBody();
        writeJson(res, 201, writeGoverned(() => ops.prepareRule(body)), { "x-request-id": requestId });
        return;
      }
      if (rest === "/automation/rules/activate") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const { body } = await readOpsBody();
        writeJson(res, 201, writeGoverned(() => ops.activateRule(body)), { "x-request-id": requestId });
        return;
      }
      const ruleControlMatch = /^\/automation\/rules\/([^/]+)\/(pause|resume)$/.exec(rest);
      if (ruleControlMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const { body } = await readOpsBody();
        const id = pathSegment(ruleControlMatch[1] ?? "");
        writeJson(res, 200, writeGoverned(() => ruleControlMatch[2] === "pause" ? ops.pauseRule(id, body) : ops.resumeRule(id, body)), {
          "x-request-id": requestId,
        });
        return;
      }
    }
    const buyerCheck = /^\/products\/publication-drafts\/(flp_[a-z0-9]+_[0-9a-f]{12})\/buyer-check$/.exec(rest);
    if (buyerCheck) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "products:import");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can check this listing");
      const check = options.fileListingPublication?.checkBuyer;
      if (!check) throw new ManagementError("unavailable", "买家端验证暂不可用");
      const fields = objectFields(await readJsonBody(req), ["sku", "confirm_test_inquiry"]);
      const sku = requireString(fields["sku"], "sku");
      const send = fields["confirm_test_inquiry"] === true;
      if (send && options.serviceState.state !== "OPERATING") {
        throw new ManagementError("precondition_changed", "店铺已暂停，未发送测试询价");
      }
      try {
        const result = await check(buyerCheck[1]!, sku, send, auth.ctx.actorId);
        writeJson(res, 200, result, { "x-request-id":requestId });
      } catch {
        throw new ManagementError("precondition_changed", "无法核实买家端结果，请先查看本店发布回执");
      }
      return;
    }
    const publicationCommitMatch = /^\/products\/publication-drafts\/(flp_[a-z0-9]+_[0-9a-f]{12})\/(commit|reconcile)$/.exec(rest);
    if (rest === "/products/publication-drafts" || publicationCommitMatch !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "products:import");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can publish products");
      const channel = options.fileListingPublication;
      if (channel === undefined) throw new ManagementError("unavailable", "product publication is unavailable");
      try {
        if (publicationCommitMatch?.[2] === "reconcile") {
          const fields = objectFields(await readJsonBody(req), ["expected_digest"]);
          const result = await channel.reconcile(publicationCommitMatch[1]!,
            requireString(fields["expected_digest"], "expected_digest"), auth.ctx.actorId);
          writeJson(res, 200, result, { "x-request-id": requestId, "cache-control": "no-store" });
          return;
        }
        await options.marketplacePlatforms?.();
        if (publicationCommitMatch !== null) {
          const fields = objectFields(await readJsonBody(req), ["expected_digest", "confirm_publication"]);
          if (fields["confirm_publication"] !== true) throw new ManagementError("invalid_input", "explicit publication confirmation is required");
          const result = await channel.commit(publicationCommitMatch[1]!, requireString(fields["expected_digest"], "expected_digest"), auth.ctx.actorId);
          writeJson(res, result.status === "pending" ? 202 : 200, result, { "x-request-id": requestId });
        } else {
          const fields = objectFields(await readJsonBody(req), ["selections", "changes_only"]);
          const selections = fields["selections"];
          const changesOnly = fields["changes_only"] === true;
          if (!Array.isArray(selections) || (changesOnly ? selections.length > 5100 : selections.length === 0 || selections.length > 100)) {
            throw new ManagementError("invalid_input", "select between 1 and 100 products");
          }
          const selected = selections.map((item: unknown) => {
            const entry = objectFields(item, ["sku", "category", "repair_quarantine"]);
            if (entry["repair_quarantine"] !== undefined &&
                (entry["repair_quarantine"] !== true || changesOnly || selections.length !== 1)) {
              throw new ManagementError("invalid_input", "隔离商品只能单独确认修正后重新发布");
            }
            return { sku: requireString(entry["sku"], "sku"), category: requireString(entry["category"], "category"),
              ...(entry["repair_quarantine"] === true ? { repair_quarantine: true as const } : {}) };
          });
          writeJson(res, 200, await (changesOnly ? channel.previewChanges(selected, auth.ctx.actorId) : channel.preview(selected, auth.ctx.actorId)), { "x-request-id": requestId });
        }
      } catch (err) {
        if (err instanceof FileListingPublicationError) {
          const reasons: Record<string, string> = {
            PRODUCT_TEST_ONLY: "测试品不能公开。请添加真实商品。",
            PRODUCT_EXPIRED: "报价已过期，请先更新有效期。",
            PRODUCT_PAUSED: "该商品已暂停，请先恢复在售。",
            BINDING_CHANGED: "店主或绑定已变化，请在当前店铺重新核对。",
            REPAIR_REQUIRED: "请先修正隔离内容，再单独确认此商品。",
            LISTING_INACTIVE: "商品已撤回或被平台暂停，请先在网关核对。",
            LISTING_PUBLISH_NOT_CONNECTED: "商品已保存在本店，请先确认店铺并发布名片。",
            PREVIEW_EXPIRED: "发布预览已过期，请重新预览。",
            PRODUCTS_CHANGED: "商品已变更，请重新核对本次公开内容。",
          };
          if (Object.hasOwn(reasons, err.code)) throw new ManagementError("precondition_changed", reasons[err.code]!);
          if (err.code === "CATALOG_LISTINGS_INCOMPLETE") {
            throw new ManagementError("precondition_changed", "未能完整核对 Kiwi 网关商品清单，未尝试发布。请联系管理员检查目录分页后重试。");
          }
          // Never reflect remote errors or credential-bearing URLs to the page.
          throw new ManagementError("precondition_changed", "商品发布条件已变化或Kiwi网关暂不可用，请检查连接状态后重试。");
        }
        if (err instanceof ManagementError) throw err;
        throw new ManagementError("unavailable", "商品发布结果暂无法确认，请查看原草稿回执后决定是否续办。");
      }
      return;
    }
    if (rest === "/catalog/public-inquiry/status" || rest === "/catalog/public-inquiry/consent") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can manage open inquiry consent");
      const channel = options.catalogConnection;
      if (channel?.readPublicInquiryConsent === undefined || channel.setPublicInquiryConsent === undefined)
        throw new ManagementError("unavailable", "开放询价配置暂不可用");
      try {
        let result;
        if (rest === "/catalog/public-inquiry/status") {
          objectFields(await readJsonBody(req), []);
          result = await channel.readPublicInquiryConsent();
        } else {
          const fields = objectFields(await readJsonBody(req), ["granted", "terms_version"]);
          if (typeof fields["granted"] !== "boolean" || fields["terms_version"] !== "open-inquiry-v1")
            throw new ManagementError("invalid_input", "需要明确选择并确认当前开放询价授权条款");
          result = await channel.setPublicInquiryConsent(fields["granted"]);
        }
        writeJson(res, 200, { consent: result }, { "x-request-id": requestId });
      } catch (error) {
        if (error instanceof ManagementError) throw error;
        throw new ManagementError("unavailable", "开放询价状态尚未确认，请先查询状态后再决定是否重试。");
      }
      return;
    }
    if (
      rest === "/catalog/access/refresh" ||
      rest === "/catalog/access/share-link" ||
      rest === "/catalog/access/revoke" ||
      rest === "/catalog/access/mode" ||
      rest === "/catalog/access/detect"
    ) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can manage Catalog access");
      const channel = options.catalogConnection;
      if (rest === "/catalog/access/mode") {
        if (channel?.setAccessMode === undefined) {
          throw new ManagementError("unavailable", "Catalog access configuration is not configured");
        }
        const fields = objectFields(await readJsonBody(req), ["mode"]);
        const mode = fields["mode"];
        if (!isMerchantAccessMode(mode)) {
          throw new ManagementError("invalid_input", "接入方式必须是 auto、share_code 或 no_share_code");
        }
        await runAccessRoute(res, requestId, () => channel.setAccessMode!(mode));
        return;
      }
      if (rest === "/catalog/access/detect") {
        if (channel?.detectAccess === undefined) {
          throw new ManagementError("unavailable", "Catalog access configuration is not configured");
        }
        // 探测目标固定为运行时已验证的 publicOrigin；请求体不允许携带 URL、
        // 分享码或任何目标，避免把公开探测变成任意 SSRF/凭据试探入口。
        objectFields(await readJsonBody(req), []);
        let detection: AccessDetectionResult;
        try {
          detection = await channel.detectAccess();
        } catch {
          throw new ManagementError("unavailable", "接入方式检测未完成，请稍后重试。");
        }
        writeJson(res, 200, { detection }, {
          "x-request-id": requestId,
          "cache-control": "no-store",
        });
        return;
      }
      if (rest === "/catalog/access/refresh") {
        if (channel?.refreshAccess === undefined) {
          throw new ManagementError("unavailable", "Catalog access configuration is not configured");
        }
        await runAccessRoute(res, requestId, () => channel.refreshAccess!());
        return;
      }
      if (rest === "/catalog/access/revoke") {
        if (channel?.revokeAccess === undefined) {
          throw new ManagementError("unavailable", "Catalog access configuration is not configured");
        }
        await runAccessRoute(res, requestId, () => channel.revokeAccess!());
        return;
      }
      if (channel?.submitAccessShareLink === undefined) {
        throw new ManagementError("unavailable", "Catalog access configuration is not configured");
      }
      // 分享链接只作为输入被解析；任何回执都不回显链接或其中的分享码。
      // 代管授权是必填项：没有它，服务层会直接拒绝（fail-closed）。
      const fields = objectFields(await readJsonBody(req), ["link", "consent_terms_version"]);
      const link = requireString(fields["link"], "link");
      const consentTermsVersion = requireString(
        fields["consent_terms_version"],
        "consent_terms_version",
      );
      await runAccessRoute(res, requestId, () =>
        channel.submitAccessShareLink!(link, consentTermsVersion),
      );
      return;
    }
    if (rest === "/catalog/connect/instance-proof") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can verify this store");
      const fields = objectFields(await readJsonBody(req), ["nonce"]);
      const nonce = requireString(fields["nonce"], "nonce");
      if (!/^[0-9a-f]{64}$/.test(nonce)) throw new ManagementError("invalid_input", "invalid instance nonce");
      const prove = options.catalogConnection?.instanceProof;
      if (!prove) throw new ManagementError("unavailable", "instance confirmation unavailable");
      writeJson(res, 200, prove(nonce), { "cache-control": "no-store" });
      return;
    }
    if (rest === "/catalog/connect/owner-proof") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can verify this store");
      const fields = objectFields(await readJsonBody(req), ["enrollment_id", "challenge"]);
      const proof = options.catalogConnection?.ownerProof?.(
        requireString(fields["enrollment_id"], "enrollment_id"),
        requireString(fields["challenge"], "challenge"),
      );
      if (!proof) throw new ManagementError("precondition_changed", "请在确认页手动核对配对码");
      writeJson(res, 200, { proof }, { "x-request-id": requestId });
      return;
    }
    if (rest === "/catalog/connect/begin") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      if (auth.ctx.role !== "owner") throw new ManagementError("forbidden", "only owner can begin Catalog connection");
      const channel = options.catalogConnection;
      if (channel === undefined) throw new ManagementError("unavailable", "Catalog connection is not configured");
      const fields = objectFields(await readJsonBody(req), ["idempotency_key"]);
      const begun = operations.begin({
        merchantId: auth.ctx.merchantId, actorId: auth.ctx.actorId,
        commandType: "catalog.connection.begin",
        idempotencyKey: requireString(fields["idempotency_key"], "idempotency_key"),
        requestDigest: managementRequestDigest({ generation: options.generation() }),
      });
      if (begun.kind === "conflict") throw new ManagementError("conflict", "idempotency key was reused with another request");
      if (begun.kind === "replay") {
        writeJson(res, 200, begun.receipt, { "x-request-id": requestId });
        return;
      }
      let status: "succeeded" | "unknown" = "succeeded";
      try {
        await channel.begin();
      } catch (error) {
        if (error instanceof MerchantConnectError && error.code === "ACCESS_SHARE_LINK_REQUIRED") {
          // This condition is checked before the remote enrollment call, so the
          // operation has no uncertain external effect and can safely be retried.
          operations.release(begun.operationId);
          throw new ManagementError("invalid_input", "请先提交并授权本实例的 WorkBuddy 分享链接，再点击「发布名片」。");
        }
        if (error instanceof MerchantConnectError && CONNECT_BEGIN_PRE_EFFECT_CODES.has(error.code)) {
          // 其余本地校验类失败同样发生在触达目录之前（见常量处的约束）：释放占位
          // 并明确报错，商家修正后可用原键重试。
          operations.release(begun.operationId);
          throw new ManagementError("invalid_input", error.message);
        }
        // 远端创建可能已发生：保留幂等回执，先查连接状态，不盲目重复创建。
        status = "unknown";
        console.warn("[merchant-management] catalog.connection.begin result unknown; query connection status before retry");
      }
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "catalog.connection.begin", status),
        resource_ref: "catalog:connection", completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, status, receipt);
      writeJson(res, status === "unknown" ? 202 : 200, receipt, { "x-request-id": requestId });
      return;
    }
    if (rest === "/runtime/safety-stops") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "service:pause");
      const fields = objectFields(await readJsonBody(req), [
        "expected_revision",
        "reason",
        "idempotency_key",
      ]);
      const expectedRevision = requireInteger(fields["expected_revision"], "expected_revision");
      const reason = optionalString(fields["reason"], "reason");
      const idempotencyKey = requireString(fields["idempotency_key"], "idempotency_key");
      const requestDigest = managementRequestDigest({
        expected_revision: expectedRevision,
        reason: reason ?? null,
      });
      const begun = operations.begin({
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        commandType: "runtime.safety_stop",
        idempotencyKey,
        requestDigest,
      });
      if (begun.kind === "conflict") {
        throw new ManagementError("conflict", "idempotency key was reused with another request");
      }
      if (begun.kind === "replay") {
        writeJson(res, 200, begun.receipt, { "x-request-id": requestId });
        return;
      }
      if (expectedRevision !== options.serviceState.serviceRevision) {
        operations.release(begun.operationId);
        throw new ManagementError("precondition_changed", "service revision changed");
      }
      try {
        const applied = options.serviceState.pause(reason);
        const receipt: OperationReceipt = {
          ...staticReceipt(begun.operationId, "runtime.safety_stop", "succeeded"),
          resource_ref: "service",
          result_revision: applied.service_revision,
          completed_at: now().toISOString(),
        };
        operations.complete(begun.operationId, "succeeded", receipt);
        writeJson(res, 200, receipt, { "x-request-id": requestId });
      } catch (error) {
        operations.release(begun.operationId);
        throw error;
      }
      return;
    }

    if (rest === "/pricing/previews") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "products:read");
      const fields = objectFields(await readJsonBody(req), ["sku", "quantity"]);
      const channel = options.quotePreview;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "shared quote calculator is unavailable");
      }
      const result = await channel(
        requireString(fields["sku"], "sku"),
        requirePositiveInteger(fields["quantity"], "quantity"),
      );
      writeJson(res, 200, result, { "x-request-id": requestId });
      return;
    }

    if (rest === "/runtime/mode-drafts") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "service:resume");
      if (auth.ctx.role !== "owner") {
        throw new ManagementError("forbidden", "only owner can prepare service recovery");
      }
      const fields = objectFields(await readJsonBody(req), [
        "target_state",
        "expected_revision",
        "reason",
      ]);
      if (fields["target_state"] !== "OPERATING") {
        throw new ManagementError(
          "invalid_input",
          "runtime mode draft currently supports target_state=OPERATING only",
        );
      }
      const expectedRevision = requirePositiveInteger(
        fields["expected_revision"],
        "expected_revision",
      );
      if (expectedRevision !== options.serviceState.serviceRevision) {
        throw new ManagementError("precondition_changed", "service revision changed");
      }
      const channel = options.prepareServiceResume;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "service recovery candidate is unavailable");
      }
      const reason = optionalString(fields["reason"], "reason");
      const prepared = await channel({
        expectedRevision,
        ...(reason !== undefined ? { reason } : {}),
      });
      writeJson(res, 201, prepared, { "x-request-id": requestId });
      return;
    }

    if (/^\/webauthn\/(backup|recovery)\/(options|stage|confirm|receipt)$/.test(rest)) {
      const recovery=rest.startsWith("/webauthn/recovery/");
      const feature = recovery ? options.webauthnRecovery : options.webauthnBackup;
      if (!feature || singleHeader(req, "origin") !== feature.origin)
        throw new ManagementError("forbidden", "请在原店独立确认页办理。");
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "approvals:decide");
      const current = () => {
        const latest = requireActor(req);
        return (
          latest.sessionId === auth.sessionId &&
          latest.ctx.generation === auth.ctx.generation &&
          latest.ctx.merchantId === options.merchantId &&
          latest.ctx.actorId === feature.actorId &&
          latest.ctx.role === "owner" &&
          latest.ctx.authMethod === "admin-session"
        );
      };
      if (!current()) throw new ManagementError("forbidden", "仅原店店主可办理审批设备。");
      const store = requireWorkbenchConfirmations();
      const body = await readJsonBody(req, 65536);
      const binding = await feature.currentBinding().catch(() => undefined);
      if (!binding) throw new ManagementError("unavailable", "暂时无法核实原店。");
      const ctx = {
        merchantId: options.merchantId,
        actorId: feature.actorId,
        origin: feature.origin,
        binding,
        login: createHmac("sha256", csrfKey)
          .update(JSON.stringify([recovery?"recovery":"backup", auth.sessionId, auth.ctx.generation]))
          .digest("hex"),
        current,
      };
      if (rest.endsWith("/receipt")) {
        const fields = objectFields(body, ["request_ref"]);
        const receipt = store.deviceReceipt(ctx,recovery ? "recovery" : "backup",
          requireString(fields.request_ref,"request_ref"));
        writeJson(res, 200, receipt, { "x-request-id": requestId, "cache-control": "no-store" });
      } else if (rest.endsWith("/options")) {
        objectFields(body, []);
        writeJson(res, 200, recovery ? await store.beginRecovery(ctx) : await store.beginBackup(ctx), { "x-request-id": requestId });
      } else if (rest.endsWith("/stage")) {
        const fields = objectFields(body, ["request_id", "response"]);
        const response = requireObject(
          fields["response"],
          "response",
        ) as unknown as RegistrationResponseJSON;
        const id=requireString(fields.request_id,"request_id");
        const result = recovery ? await store.stageRecovery(ctx,id,response) : await store.stageBackup(ctx,id,response);
        writeJson(res, 200, result, { "x-request-id": requestId });
      } else {
        const fields = objectFields(body, recovery ? ["request_id","assertion","replace_all","retire_count"] : ["request_id", "assertion"]);
        const proof = objectFields(fields["assertion"], [
          "credential_id",
          "client_data_json",
          "authenticator_data",
          "signature",
        ]);
        const assertion = {
          credentialId: requireString(proof["credential_id"], "credential_id"),
          clientDataJSON: requireString(proof["client_data_json"], "client_data_json"),
          authenticatorData: requireString(proof["authenticator_data"], "authenticator_data"),
          signature: requireString(proof["signature"], "signature"),
        };
        const id=requireString(fields.request_id,"request_id");
        if(recovery && fields.replace_all!==true)throw new ManagementError("forbidden","请本人核对本次替换范围。");
        const result = recovery
          ? store.confirmRecovery(ctx,id,requireInteger(fields.retire_count,"retire_count"),assertion,
              reference=>options.webauthnRecovery?.authorize(reference,binding,singleHeader(req,"x-recovery-authorization")??""))
          : store.confirmBackup(ctx,id,assertion);
        writeJson(res, 201, result, { "x-request-id": requestId });
      }
      return;
    }

    if (rest === "/webauthn/registrations/options") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      const registration = await requireRegistrationAuthorization(req, auth.ctx,auth.sessionId);
      const begun = await requireWorkbenchConfirmations().beginCredentialRegistration({
        firstDevice:registration.grant,
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        rpName: registration.rpName,
        rpId: registration.rpId,
        origin: registration.origin,
        userName: auth.ctx.actorId,
        userDisplayName: auth.ctx.actorId,
      });
      writeJson(res, 201, registration.reference?{...begun,registration_id:registration.reference}:begun, { "x-request-id": requestId });
      return;
    }

    const registrationVerify = /^\/webauthn\/registrations\/([^/]+)\/verify$/.exec(rest);
    if (registrationVerify !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      const registration=await requireRegistrationAuthorization(req,auth.ctx,auth.sessionId);
      const ref=pathSegment(registrationVerify[1]??"");
      if(registration.grant&&ref!==registration.reference)
        throw new WorkbenchConfirmationError("invalid_registration","registration is missing, used or misbound");
      const body = await readJsonBody(req);
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new ManagementError("invalid_input", "registration response must be an object");
      }
      const result = await requireWorkbenchConfirmations().finishCredentialRegistration({
        registrationId: registration.grant?"wrg_first_"+registration.grant.grantId:ref,
        firstDevice:registration.grant,
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        response: body as unknown as RegistrationResponseJSON,
      });
      writeJson(res, 201, result, { "x-request-id": requestId });
      return;
    }

    if (rest === "/confirmations") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "approvals:decide");
      const confirmations = requireWorkbenchConfirmations();
      if (!confirmations.hasUsableCredential(auth.ctx.merchantId, auth.ctx.actorId)) {
        throw new WorkbenchConfirmationError(
          "credential_unavailable",
          "actor has no verified WebAuthn credential",
        );
      }
      const fields = objectFields(await readJsonBody(req), ["candidate_id", "decision", "rejection_review", "promotion_review", "linked_review", "owner_review"]);
      const candidateId = requireString(fields["candidate_id"], "candidate_id");
      const decision = requireDecision(fields["decision"]);
      const candidate = options.listPending().find((item) => item.candidate_id === candidateId);
      if (candidate === undefined || candidate.status !== "pending_approval") {
        throw new ManagementError("not_found", `unknown pending candidate: ${candidateId}`);
      }
      const owned=Object.hasOwn(fields,"owner_review")?options.reviewOwner?.(candidateId,auth.ctx.actorId):undefined;
      if(Object.hasOwn(fields,"owner_review") && (!owned || Object.keys(fields).length!==3 ||
        auth.ctx.role!=="owner" || auth.ctx.authMethod!=="admin-session" || candidate.principal_id!==auth.ctx.actorId ||
        candidate.tool!=="kiwi_workbench_"+owned.kind || typeof fields.owner_review!=="string" ||
        !/^[a-f0-9]{64}$/.test(fields.owner_review) || owned[decision]!==fields.owner_review))
        throw new ManagementError("forbidden","请重新核对原店申请、范围与决定。");
      const linked=Object.hasOwn(fields,"linked_review")?options.reviewLinked?.(candidateId,auth.ctx.actorId):undefined;
      if(Object.hasOwn(fields,"linked_review") && (!linked || Object.hasOwn(fields,"promotion_review") ||
        Object.hasOwn(fields,"rejection_review") || auth.ctx.role!=="owner" || auth.ctx.authMethod!=="admin-session" ||
        candidate.principal_id!==auth.ctx.actorId || typeof fields.linked_review!=="string" ||
        !/^[a-f0-9]{64}$/.test(fields.linked_review) || linked[decision]!==fields.linked_review ||
        candidate.tool!==(linked.stage==="promotion"?PROMOTION_TOOLS.publish:BROADCAST_TOOLS.publish)))
        throw new ManagementError("forbidden","请重新核对原活动、关联广播和本次决定。");
      const promotionReview = fields["promotion_review"];
      if (Object.hasOwn(fields, "promotion_review")) {
        if (Object.hasOwn(fields, "rejection_review") || auth.ctx.role !== "owner" ||
            auth.ctx.authMethod !== "admin-session" || candidate.principal_id !== auth.ctx.actorId ||
            !(candidate.tool === PROMOTION_TOOLS.publish || candidate.tool === PROMOTION_TOOLS.withdraw) ||
            typeof promotionReview !== "string" || !/^[a-f0-9]{64}$/.test(promotionReview) ||
            options.reviewPromotion?.(candidateId, auth.ctx.actorId, decision) !== promotionReview)
          throw new ManagementError("forbidden", "请回原店核对促销、决定及当前有效期。");
      }
      if (Object.hasOwn(fields, "rejection_review")) {
        const review = fields["rejection_review"];
        if (
          decision !== "reject" ||
          auth.ctx.role !== "owner" ||
          auth.ctx.authMethod !== "admin-session" ||
          typeof review !== "string" ||
          !/^[a-f0-9]{64}$/.test(review) ||
          candidate.principal_id !== auth.ctx.actorId ||
          options.reviewProductRejection?.(candidateId, auth.ctx.actorId) !== review
        ) throw new ManagementError("forbidden", "请回原会话重新核对本笔商品变更");
      }
      const expiresAt = new Date(
        Math.min(Date.parse(candidate.expires_at), now().getTime() + CONFIRMATION_TTL_MS),
      ).toISOString();
      const decisionAuthorization =
        authorizeBroadcastCandidate(auth.ctx, candidate, "broadcast.decide") ??
        authorizeGrantCandidate(auth.ctx, candidate) ??
        authorizePromotionCandidate(auth.ctx, candidate) ??
        authorizeProductCandidate(auth.ctx, candidate) ??
        authorizeServiceControlCandidate(auth.ctx, candidate);
      const confirmation = confirmations.createRequest({
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        candidateId,
        approvalGeneration: 1,
        decision,
        operationId: `wop_${randomBytes(16).toString("hex")}`,
        actionDigest: contentHash({
          arguments: candidate.arguments,
          preconditions: candidate.preconditions,
        }),
        actionSnapshot: {
          merchant_id: auth.ctx.merchantId,
          candidate_id: candidateId,
          decision,
          tool: candidate.tool,
          arguments: candidate.arguments,
          preconditions: candidate.preconditions,
          risk: candidate.risk,
          candidate_expires_at: candidate.expires_at,
          ...(promotionReview !== undefined ? { promotion_review: promotionReview } : {}),
          ...(owned ? {owner_review:fields.owner_review,owner_kind:owned.kind,owner_target:owned.target} : {}),
          ...(linked ? {linked_review:fields.linked_review,linked_stage:linked.stage,linked_promotion:linked.promotion} : {}),
          ...(decisionAuthorization !== undefined
            ? { decision_authorization: decisionAuthorization }
            : {}),
        },
        expectedVersion: 1,
        expiresAt,
      });
      writeJson(
        res,
        201,
        {
          confirmation_id: confirmation.confirmationId,
          request_ref: confirmation.requestRef,
          expires_at: confirmation.expiresAt,
        },
        { "x-request-id": requestId },
      );
      return;
    }

    const optionsMatch = /^\/confirmations\/([^/]+)\/assertion-options$/.exec(rest);
    if (optionsMatch !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      writeJson(
        res,
        200,
        requireWorkbenchConfirmations().assertionOptions({
          confirmationId: pathSegment(optionsMatch[1] ?? ""),
          merchantId: auth.ctx.merchantId,
          actorId: auth.ctx.actorId,
        }),
        { "x-request-id": requestId },
      );
      return;
    }

    const decisionMatch = /^\/approvals\/([^/]+)\/decisions$/.exec(rest);
    if (decisionMatch !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "approvals:decide");
      const candidateId = pathSegment(decisionMatch[1] ?? "");
      const fields = objectFields(await readJsonBody(req), [
        "confirmation_id",
        "decision",
        "expected_version",
        "assertion",
      ]);
      const assertionFields = objectFields(fields["assertion"], [
        "credential_id",
        "client_data_json",
        "authenticator_data",
        "signature",
      ]);
      const assertion: WebAuthnAssertionInput = {
        credentialId: requireString(assertionFields["credential_id"], "credential_id"),
        clientDataJSON: requireString(assertionFields["client_data_json"], "client_data_json"),
        authenticatorData: requireString(
          assertionFields["authenticator_data"],
          "authenticator_data",
        ),
        signature: requireString(assertionFields["signature"], "signature"),
      };
      const candidate = options.listPending().find((item) => item.candidate_id === candidateId);
      if (candidate === undefined || candidate.status !== "pending_approval") {
        throw new ManagementError("not_found", `unknown pending candidate: ${candidateId}`);
      }
      const currentAuthorization =
        authorizeBroadcastCandidate(auth.ctx, candidate, "broadcast.decide") ??
        authorizeGrantCandidate(auth.ctx, candidate) ??
        authorizePromotionCandidate(auth.ctx, candidate) ??
        authorizeProductCandidate(auth.ctx, candidate) ??
        authorizeServiceControlCandidate(auth.ctx, candidate);
      if (currentAuthorization !== undefined) {
        const confirmationId = requireString(fields["confirmation_id"], "confirmation_id");
        const snapshot = requireWorkbenchConfirmations().requestProjection({
          confirmationId,
          merchantId: auth.ctx.merchantId,
          actorId: auth.ctx.actorId,
        }).snapshot;
        if (Object.hasOwn(snapshot,"owner_review") && (auth.ctx.role!=="owner" ||
            auth.ctx.authMethod!=="admin-session" || candidate.principal_id!==auth.ctx.actorId ||
            typeof snapshot.owner_review!=="string" || snapshot.tool!==candidate.tool ||
            options.reviewOwner?.(candidateId,auth.ctx.actorId)?.[requireDecision(fields.decision)]!==snapshot.owner_review))
          throw new ManagementError("forbidden","原店申请或适用范围已变化，请重新核对。");
        if (Object.hasOwn(snapshot,"linked_review") && (auth.ctx.role!=="owner" ||
            auth.ctx.authMethod!=="admin-session" || candidate.principal_id!==auth.ctx.actorId ||
            typeof snapshot.linked_review!=="string" ||
            options.reviewLinked?.(candidateId,auth.ctx.actorId)?.[requireDecision(fields.decision)]!==snapshot.linked_review))
          throw new ManagementError("forbidden","关联审批内容或原店权限已变化，请重新核对。");
        if (Object.hasOwn(snapshot, "promotion_review") &&
            (auth.ctx.role !== "owner" || auth.ctx.authMethod !== "admin-session" ||
             candidate.principal_id !== auth.ctx.actorId || typeof snapshot.promotion_review !== "string" ||
             options.reviewPromotion?.(candidateId, auth.ctx.actorId, requireDecision(fields["decision"])) !== snapshot.promotion_review))
          throw new ManagementError("forbidden", "促销或店主授权已变化，请重新核对。");
        if (!sameAuthorizationGeneration(snapshot["decision_authorization"], currentAuthorization)) {
          throw new ManagementError(
            "forbidden",
            "broadcast authorization changed after confirmation was created",
          );
        }
      }
      const outcome = requireWorkbenchConfirmations().finalizeDecision({
        confirmationId: requireString(fields["confirmation_id"], "confirmation_id"),
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        candidateId,
        approvalGeneration: 1,
        decision: requireDecision(fields["decision"]),
        actionDigest: contentHash({
          arguments: candidate.arguments,
          preconditions: candidate.preconditions,
        }),
        expectedVersion: requireInteger(fields["expected_version"], "expected_version"),
        assertion,
      });
      writeJson(
        res,
        outcome.kind === "decided" ? 202 : 200,
        {
          operation_id: outcome.operationId,
          status: outcome.kind === "decided" ? "accepted" : "already_decided",
          decision: outcome.decision,
          ...(outcome.kind === "already_decided" ? { decided_by: outcome.actorId } : {}),
        },
        { "x-request-id": requestId },
      );
      return;
    }

    // The v1 Workbench page uses these same application services. Keeping the
    // handlers shared avoids a second import/policy implementation while the
    // surrounding v1 dispatcher maps thrown errors to RFC 9457 Problem Details.
    if (rest === "/products/import-drafts") {
      await postProductsImportDraft(req, res);
      return;
    }
    const importCommitMatch = /^\/products\/import-drafts\/([^/]+)\/commit$/.exec(rest);
    if (importCommitMatch !== null) {
      await postProductsImportCommit(req, res, pathSegment(importCommitMatch[1] ?? ""));
      return;
    }
    if (rest === "/products/import-parse") {
      await postProductsImportParse(req, res, url);
      return;
    }
    if (rest === "/policy/drafts") {
      await postPolicyDraft(req, res);
      return;
    }
    if (rest === "/policy/form-drafts") {
      await postPolicyFormDraft(req, res);
      return;
    }
    const policyCommitMatch = /^\/policy\/drafts\/([^/]+)\/commit$/.exec(rest);
    if (policyCommitMatch !== null) {
      await postPolicyCommit(req, res, pathSegment(policyCommitMatch[1] ?? ""));
      return;
    }

    if (rest === "/broadcasts/drafts") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "broadcast:draft");
      const fields = objectFields(await readJsonBody(req), [
        "action",
        "broadcast_id",
        "expected_revision",
        "broadcast",
        "reason",
      ]);
      const action = requireString(fields["action"], "action");
      if (action !== "publish" && action !== "revise" && action !== "withdraw") {
        throw new ManagementError("invalid_input", "action must be publish, revise or withdraw");
      }
      const scoped = authorizeBroadcastAction(auth.ctx, "broadcast.draft");
      const authorization: Record<string, unknown> = {
        actor_id: auth.ctx.actorId,
        actor_role: auth.ctx.role,
        action: "broadcast.draft",
        authorization_generation: scoped.generation,
        matched_grant_ids: scoped.grantIds,
      };
      const reason = optionalString(fields["reason"], "reason");
      let prepared: unknown;
      if (action === "publish") {
        const channel = options.prepareBroadcastPublish;
        if (channel === undefined)
          throw new ManagementError("unavailable", "broadcast prepare is unavailable");
        prepared = await channel({
          broadcast: requireObject(fields["broadcast"], "broadcast"),
          authorization,
          ...(reason !== undefined ? { reason } : {}),
        });
      } else if (action === "revise") {
        const channel = options.prepareBroadcastRevise;
        if (channel === undefined)
          throw new ManagementError("unavailable", "broadcast prepare is unavailable");
        prepared = await channel({
          broadcastId: requireString(fields["broadcast_id"], "broadcast_id"),
          expectedRevision: requireInteger(fields["expected_revision"], "expected_revision"),
          broadcast: requireObject(fields["broadcast"], "broadcast"),
          authorization,
          ...(reason !== undefined ? { reason } : {}),
        });
      } else {
        const channel = options.prepareBroadcastWithdraw;
        if (channel === undefined)
          throw new ManagementError("unavailable", "broadcast prepare is unavailable");
        prepared = await channel({
          broadcastId: requireString(fields["broadcast_id"], "broadcast_id"),
          expectedRevision: requireInteger(fields["expected_revision"], "expected_revision"),
          authorization,
          ...(reason !== undefined ? { reason } : {}),
        });
      }
      writeJson(res, 201, prepared, { "x-request-id": requestId });
      return;
    }

    if (rest === "/change-drafts") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "products:draft");
      const fields = objectFields(await readJsonBody(req), [
        "kind",
        "sku",
        "title",
        "money",
        "expected_authority_version",
        "stock",
        "paused",
        "description",
        "category",
        "tags",
        "delivery_attributes",
        "handoff_destination",
        "reason",
      ]);
      const kind = requireString(fields["kind"], "kind");
      const sku = requireString(fields["sku"], "sku");
      const createExact = kind === "product_create_exact";
      const scoped = createExact
        ? authorizeProductCreateAction(auth.ctx)
        : authorizeProductAction(auth.ctx, "product.draft", [sku]);
      const authorization: Record<string, unknown> = {
        actor_id: auth.ctx.actorId,
        actor_role: auth.ctx.role,
        action: createExact ? "product.create" : "product.draft",
        resource_type: createExact ? "merchant" : "product",
        resource_ids: [sku],
        authorization_generation: scoped.generation,
        matched_grant_ids: scoped.grantIds,
      };
      const reason = optionalString(fields["reason"], "reason");
      let prepared: unknown;
      if (kind === "inventory_update") {
        const channel = options.prepareInventoryUpdate;
        if (channel === undefined) {
          throw new ManagementError(
            "unavailable",
            "inventory candidate preparation is unavailable",
          );
        }
        const stock = requireInteger(fields["stock"], "stock");
        if (stock < 0) throw new ManagementError("invalid_input", "stock must be non-negative");
        prepared = await channel({
          sku,
          stock,
          authorization,
          ...(reason !== undefined ? { reason } : {}),
        });
      } else if (kind === "listing_change") {
        const channel = options.prepareListingChange;
        if (channel === undefined) {
          throw new ManagementError("unavailable", "listing candidate preparation is unavailable");
        }
        if (typeof fields["paused"] !== "boolean") {
          throw new ManagementError("invalid_input", "paused must be a boolean");
        }
        prepared = await channel({
          sku,
          paused: fields["paused"],
          authorization,
          ...(reason !== undefined ? { reason } : {}),
        });
      } else if (kind === "product_create_exact") {
        const channel = options.prepareExactProductCreate;
        if (channel === undefined) {
          throw new ManagementError(
            "unavailable",
            "exact product creation candidate preparation is unavailable",
          );
        }
        prepared = await channel({
          sku,
          title: requireString(fields["title"], "title"),
          money: requireExactMoneyInput(fields["money"]),
          stock: requireNonNegativeInteger(fields["stock"], "stock"),
          expectedAuthorityVersion: requirePositiveInteger(
            fields["expected_authority_version"],
            "expected_authority_version",
          ),
          authorization,
          ...(typeof fields["description"] === "string"
            ? { description: fields["description"] }
            : {}),
          ...(typeof fields["category"] === "string" ? { category: fields["category"] } : {}),
          ...(fields["tags"] !== undefined
            ? { tags: requireStringArray(fields["tags"], "tags") }
            : {}),
          ...(fields["delivery_attributes"] !== undefined
            ? {
                deliveryAttributes: requireStringArray(
                  fields["delivery_attributes"],
                  "delivery_attributes",
                ),
              }
            : {}),
          ...(typeof fields["handoff_destination"] === "string"
            ? { handoffDestination: fields["handoff_destination"] }
            : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
      } else if (kind === "product_money_update_exact") {
        const channel = options.prepareExactProductMoneyUpdate;
        if (channel === undefined) {
          throw new ManagementError(
            "unavailable",
            "exact product money candidate preparation is unavailable",
          );
        }
        prepared = await channel({
          sku,
          money: requireExactMoneyInput(fields["money"]),
          expectedAuthorityVersion: requirePositiveInteger(
            fields["expected_authority_version"],
            "expected_authority_version",
          ),
          authorization,
          ...(reason !== undefined ? { reason } : {}),
        });
      } else {
        throw new ManagementError(
          "invalid_input",
          "kind must be inventory_update, listing_change, product_create_exact or product_money_update_exact",
        );
      }
      writeJson(res, 201, prepared, { "x-request-id": requestId });
      return;
    }

    if (rest === "/operator-grant-drafts") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "grants:manage");
      if (auth.ctx.role !== "owner") {
        throw new ManagementError("forbidden", "only owner can prepare grant changes");
      }
      const fields = objectFields(await readJsonBody(req), [
        "action",
        "subject_id",
        "grant_action",
        "resource_type",
        "resource_selector",
        "expires_at",
        "grant_id",
        "reason",
      ]);
      const action = requireString(fields["action"], "action");
      const reason = optionalString(fields["reason"], "reason");
      let prepared: unknown;
      if (action === "create") {
        const channel = options.prepareGrantCreate;
        if (channel === undefined)
          throw new ManagementError("unavailable", "grant prepare is unavailable");
        prepared = await channel({
          ownerActorId: auth.ctx.actorId,
          subjectId: requireString(fields["subject_id"], "subject_id"),
          action: requireGrantAction(fields["grant_action"]),
          resourceType: requireGrantResourceType(fields["resource_type"]),
          resourceSelector: requireGrantSelector(fields["resource_selector"]),
          expiresAt: requireString(fields["expires_at"], "expires_at"),
          ...(reason !== undefined ? { reason } : {}),
        });
      } else if (action === "revoke") {
        const channel = options.prepareGrantRevoke;
        if (channel === undefined)
          throw new ManagementError("unavailable", "grant prepare is unavailable");
        prepared = await channel({
          ownerActorId: auth.ctx.actorId,
          grantId: requireString(fields["grant_id"], "grant_id"),
          ...(reason !== undefined ? { reason } : {}),
        });
      } else {
        throw new ManagementError("invalid_input", "action must be create or revoke");
      }
      writeJson(res, 201, prepared, { "x-request-id": requestId });
      return;
    }

    if (rest === "/promotions/drafts") {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "products:draft");
      const fields = objectFields(await readJsonBody(req), [
        "sku_refs",
        "rule",
        "audience",
        "starts",
        "ends",
        "timezone",
        "ends_date_inclusive",
        "stackable",
        "priority",
      ]);
      const skuRefs = requireStringArray(fields["sku_refs"], "sku_refs");
      authorizeProductAction(auth.ctx, "product.draft", skuRefs);
      const created = requireWorkbenchPromotions().createDraft(auth.ctx.merchantId, {
        skuRefs,
        rule: fields["rule"],
        audience: requirePublicAudience(fields["audience"]),
        starts: requireString(fields["starts"], "starts"),
        ends: requireString(fields["ends"], "ends"),
        timezone: requireString(fields["timezone"], "timezone"),
        ...(fields["ends_date_inclusive"] === true ? { endsDateInclusive: true } : {}),
        ...(fields["stackable"] === true ? { stackable: true } : {}),
        ...(fields["priority"] !== undefined
          ? { priority: requireInteger(fields["priority"], "priority") }
          : {}),
      });
      writeJson(res, 201, created, { "x-request-id": requestId });
      return;
    }

    const promotionDraftMatch = /^\/promotions\/([^/]+)\/(publish|withdraw)-drafts$/.exec(rest);
    if (promotionDraftMatch !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "products:draft");
      const promotionId = pathSegment(promotionDraftMatch[1] ?? "");
      const promotion = requireWorkbenchPromotions().getPromotion(auth.ctx.merchantId, promotionId);
      if (promotion === undefined) throw new ManagementError("not_found", "unknown promotion");
      authorizeProductAction(auth.ctx, "product.draft", promotion.sku_refs);
      const fields = objectFields(await readJsonBody(req), [
        "expected_revision",
        "reason",
        "broadcast",
      ]);
      const expectedRevision = requireInteger(fields["expected_revision"], "expected_revision");
      const reason = optionalString(fields["reason"], "reason");
      const publish = promotionDraftMatch[2] === "publish";
      const channel = publish ? options.preparePromotionPublish : options.preparePromotionWithdraw;
      if (channel === undefined) {
        throw new ManagementError("unavailable", "promotion candidate preparation is unavailable");
      }
      const broadcast =
        fields["broadcast"] === undefined
          ? undefined
          : requireObject(fields["broadcast"], "broadcast");
      let workflowId: string | undefined;
      let broadcastAuthorization: Record<string, unknown> | undefined;
      if (publish) {
        if (options.promotionBroadcastWorkflows === undefined) {
          throw new ManagementError("unavailable", "promotion workflow authority is unavailable");
        }
        if (broadcast !== undefined) {
          authorizeOrThrow(auth.ctx, "broadcast:draft");
          const scoped = authorizeBroadcastAction(auth.ctx, "broadcast.draft");
          broadcastAuthorization = {
            actor_id: auth.ctx.actorId,
            actor_role: auth.ctx.role,
            action: "broadcast.draft",
            authorization_generation: scoped.generation,
            matched_grant_ids: scoped.grantIds,
          };
        }
        workflowId = options.promotionBroadcastWorkflows.create({
          merchantId: auth.ctx.merchantId,
          promotionId,
          ...(broadcast !== undefined ? { broadcast } : {}),
          ...(broadcastAuthorization !== undefined ? { broadcastAuthorization } : {}),
        }).workflow_id;
      }
      let prepared: unknown;
      try {
        prepared = await channel({
          promotionId,
          expectedRevision,
          ...(workflowId !== undefined ? { workflowId } : {}),
          ...(broadcastAuthorization !== undefined ? { broadcastAuthorization } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
        if (workflowId !== undefined) {
          const candidateId = candidateIdFromPreparation(prepared);
          if (
            !options.promotionBroadcastWorkflows!.bindPromotionCandidate(
              auth.ctx.merchantId,
              workflowId,
              candidateId,
            )
          ) {
            throw new Error("promotion workflow candidate binding failed");
          }
        }
      } catch (error) {
        if (workflowId !== undefined) {
          options.promotionBroadcastWorkflows?.markFailed(
            auth.ctx.merchantId,
            workflowId,
            error instanceof Error ? error.message : String(error),
          );
        }
        throw error;
      }
      const response =
        workflowId !== undefined &&
        prepared !== null &&
        typeof prepared === "object" &&
        !Array.isArray(prepared)
          ? { ...(prepared as Record<string, unknown>), workflow_id: workflowId }
          : prepared;
      writeJson(res, 201, response, { "x-request-id": requestId });
      return;
    }

    const retryPromotionBroadcast = /^\/promotion-workflows\/([^/]+)\/retry-broadcast$/.exec(rest);
    if (retryPromotionBroadcast !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "broadcast:draft");
      const workflows = options.promotionBroadcastWorkflows;
      const prepare = options.prepareBroadcastPublish;
      if (workflows === undefined || prepare === undefined) {
        throw new ManagementError("unavailable", "promotion broadcast retry is unavailable");
      }
      const workflowId = pathSegment(retryPromotionBroadcast[1] ?? "");
      if (workflows.get(auth.ctx.merchantId, workflowId)?.status !== "partial") {
        throw new ManagementError("conflict", "workflow is not in a retryable partial state");
      }
      const broadcast = workflows.broadcastContent(auth.ctx.merchantId, workflowId);
      if (broadcast === undefined) {
        throw new ManagementError("conflict", "workflow is not in a retryable partial state");
      }
      const scoped = authorizeBroadcastAction(auth.ctx, "broadcast.draft");
      const authorization = {
        actor_id: auth.ctx.actorId,
        actor_role: auth.ctx.role,
        action: "broadcast.draft",
        authorization_generation: scoped.generation,
        matched_grant_ids: scoped.grantIds,
      };
      const prepared = await prepare({
        broadcast,
        authorization,
        workflowId,
        reason: "retry promotion workflow broadcast draft only",
      });
      const candidateId = candidateIdFromPreparation(prepared);
      const workflow = workflows.markBroadcastPending(auth.ctx.merchantId, workflowId, candidateId);
      writeJson(
        res,
        201,
        {
          ...(prepared as Record<string, unknown>),
          workflow,
        },
        { "x-request-id": requestId },
      );
      return;
    }

    const acknowledgeAlert = /^\/alerts\/([^/]+)\/acknowledgements$/.exec(rest);
    if (acknowledgeAlert !== null) {
      const auth = requireActor(req);
      assertWriteGuards(req, auth.sessionId);
      authorizeOrThrow(auth.ctx, "alerts:ack");
      objectFields(await readJsonBody(req), []);
      const store = options.workbenchReconciliation;
      if (store === undefined) {
        throw new ManagementError("unavailable", "Workbench alert authority is not configured");
      }
      const alertId = pathSegment(acknowledgeAlert[1] ?? "");
      if (!store.acknowledgeAlert(auth.ctx.merchantId, alertId, auth.ctx.actorId)) {
        throw new ManagementError("not_found", "unknown alert");
      }
      writeJson(res, 200, { alert_id: alertId, acknowledged: true }, { "x-request-id": requestId });
      return;
    }

    writeWorkbenchProblem(
      res,
      "RESOURCE_NOT_FOUND",
      requestId,
      "资源不存在",
      "Workbench 写路由不存在或尚未实现。",
    );
  }

  function assertTrustedConfirmationOrigin(): void {
    const configured = options.webauthnRegistration?.origin ??
      (options.allowedOrigins?.length === 1 ? options.allowedOrigins[0] : undefined);
    if (configured === undefined) return;
    let origin: URL;
    try { origin = new URL(configured); } catch {
      throw new WorkbenchConfirmationError("credential_unavailable", "可信确认 origin 配置无效；必须配置精确 HTTPS origin 与 RP");
    }
    if (origin.protocol === "http:") {
      throw new WorkbenchConfirmationError("credential_unavailable", "本地 HTTP 不支持 WebAuthn 可信确认；请配置 HTTPS origin 与匹配的 RP。HTTP 自检和普通管理读取仍可用。");
    }
  }

  function requireWorkbenchConfirmations(): WorkbenchConfirmationStore {
    assertTrustedConfirmationOrigin();
    if (options.workbenchConfirmations === undefined) {
      throw new WorkbenchConfirmationError(
        "credential_unavailable",
        "trusted confirmation channel is not configured",
      );
    }
    return options.workbenchConfirmations;
  }

  function requireWorkbenchFeed(): MerchantFeedStore {
    if (options.workbenchFeed === undefined) {
      throw new ManagementError("unavailable", "Workbench Feed authority is not configured");
    }
    return options.workbenchFeed;
  }

  function requireWorkbenchGrants(): MerchantGrantStore {
    if (options.workbenchGrants === undefined) {
      throw new ManagementError("unavailable", "Workbench grant authority is not configured");
    }
    return options.workbenchGrants;
  }

  function requireWorkbenchPromotions(): MerchantPromotionStore {
    if (options.workbenchPromotions === undefined) {
      throw new ManagementError("unavailable", "Workbench promotion authority is not configured");
    }
    return options.workbenchPromotions;
  }

  function authorizeBroadcastAction(
    actor: VerifiedActorContext,
    action: "broadcast.draft" | "broadcast.decide",
  ): { generation: number; grantIds: string[] } {
    if (actor.role === "owner") {
      return {
        generation:
          options.workbenchGrants?.authorizationGeneration(actor.merchantId, actor.actorId) ?? 0,
        grantIds: [],
      };
    }
    const grants = options.workbenchGrants;
    if (grants === undefined)
      throw new ManagementError("forbidden", "scoped grants are unavailable");
    const result = grants.authorize(actor, { action, resourceType: "merchant" });
    if (!result.authorized)
      throw new ManagementError("forbidden", `missing scoped grant: ${action}`);
    return { generation: result.generation, grantIds: result.grantIds };
  }

  function authorizeProductAction(
    actor: VerifiedActorContext,
    action: "product.draft" | "product.decide",
    resourceIds: readonly string[],
  ): { generation: number; grantIds: string[] } {
    if (actor.role === "owner") {
      return {
        generation:
          options.workbenchGrants?.authorizationGeneration(actor.merchantId, actor.actorId) ?? 0,
        grantIds: [],
      };
    }
    const grants = options.workbenchGrants;
    if (grants === undefined)
      throw new ManagementError("forbidden", "scoped grants are unavailable");
    const result = grants.authorize(actor, {
      action,
      resourceType: "product",
      resourceIds,
    });
    if (!result.authorized)
      throw new ManagementError("forbidden", `missing scoped grant: ${action}`);
    return { generation: result.generation, grantIds: result.grantIds };
  }

  function authorizeProductCreateAction(actor: VerifiedActorContext): {
    generation: number;
    grantIds: string[];
  } {
    if (actor.role === "owner") {
      return {
        generation:
          options.workbenchGrants?.authorizationGeneration(actor.merchantId, actor.actorId) ?? 0,
        grantIds: [],
      };
    }
    const grants = options.workbenchGrants;
    if (grants === undefined)
      throw new ManagementError("forbidden", "scoped grants are unavailable");
    const result = grants.authorize(actor, {
      action: "product.create",
      resourceType: "merchant",
    });
    if (!result.authorized) {
      throw new ManagementError("forbidden", "missing scoped grant: product.create");
    }
    return { generation: result.generation, grantIds: result.grantIds };
  }

  function authorizeBroadcastCandidate(
    actor: VerifiedActorContext,
    candidate: WriteApprovalCandidate,
    action: "broadcast.decide",
  ): Record<string, unknown> | undefined {
    if (
      !Object.values(BROADCAST_TOOLS).includes(
        candidate.tool as (typeof BROADCAST_TOOLS)[keyof typeof BROADCAST_TOOLS],
      )
    ) {
      return undefined;
    }
    authorizeOrThrow(actor, "broadcast:decide");
    const scoped = authorizeBroadcastAction(actor, action);
    return {
      actor_id: actor.actorId,
      actor_role: actor.role,
      action,
      authorization_generation: scoped.generation,
      matched_grant_ids: scoped.grantIds,
    };
  }

  function authorizeGrantCandidate(
    actor: VerifiedActorContext,
    candidate: WriteApprovalCandidate,
  ): Record<string, unknown> | undefined {
    if (
      !Object.values(GRANT_TOOLS).includes(
        candidate.tool as (typeof GRANT_TOOLS)[keyof typeof GRANT_TOOLS],
      )
    ) {
      return undefined;
    }
    authorizeOrThrow(actor, "grants:manage");
    if (actor.role !== "owner") {
      throw new ManagementError("forbidden", "only owner can decide grant changes");
    }
    return {
      actor_id: actor.actorId,
      actor_role: actor.role,
      action: "grants.manage",
    };
  }

  function authorizePromotionCandidate(
    actor: VerifiedActorContext,
    candidate: WriteApprovalCandidate,
  ): Record<string, unknown> | undefined {
    if (
      !Object.values(PROMOTION_TOOLS).includes(
        candidate.tool as (typeof PROMOTION_TOOLS)[keyof typeof PROMOTION_TOOLS],
      )
    ) {
      return undefined;
    }
    authorizeOrThrow(actor, "products:decide");
    const promotionId = String(candidate.arguments["promotion_id"] ?? "");
    const promotion = requireWorkbenchPromotions().getPromotion(actor.merchantId, promotionId);
    if (promotion === undefined) throw new ManagementError("not_found", "unknown promotion");
    const scoped = authorizeProductAction(actor, "product.decide", promotion.sku_refs);
    return {
      actor_id: actor.actorId,
      actor_role: actor.role,
      action: "product.decide",
      resource_type: "product",
      resource_ids: promotion.sku_refs,
      authorization_generation: scoped.generation,
      matched_grant_ids: scoped.grantIds,
    };
  }

  function authorizeProductCandidate(
    actor: VerifiedActorContext,
    candidate: WriteApprovalCandidate,
  ): Record<string, unknown> | undefined {
    const productScopedTools = new Set([
      "draft_product_change",
      "kiwi_merchant_prepare_product_update",
      "kiwi_merchant_prepare_inventory_update",
      "kiwi_merchant_prepare_listing_change",
      EXACT_PRODUCT_TOOLS.updateMoney,
    ]);
    const createsProduct =
      candidate.tool === "kiwi_merchant_prepare_product_create" ||
      candidate.tool === EXACT_PRODUCT_TOOLS.create;
    if (!createsProduct && !productScopedTools.has(candidate.tool)) return undefined;
    authorizeOrThrow(actor, "products:decide");
    if (createsProduct) {
      const sku =
        candidate.tool === EXACT_PRODUCT_TOOLS.create
          ? requireString(candidate.arguments["sku"], "candidate sku")
          : requireString(
              requireObject(candidate.arguments["product"], "candidate product")["sku"],
              "candidate product.sku",
            );
      const generation =
        options.workbenchGrants?.authorizationGeneration(actor.merchantId, actor.actorId) ?? 0;
      if (actor.role !== "owner") {
        const grants = options.workbenchGrants;
        if (grants === undefined) {
          throw new ManagementError("forbidden", "scoped grants are unavailable");
        }
        const result = grants.authorize(actor, {
          action: "product.create",
          resourceType: "merchant",
        });
        if (!result.authorized) {
          throw new ManagementError("forbidden", "missing scoped grant: product.create");
        }
        return {
          actor_id: actor.actorId,
          actor_role: actor.role,
          action: "product.create",
          resource_type: "merchant",
          resource_ids: [sku],
          authorization_generation: result.generation,
          matched_grant_ids: result.grantIds,
        };
      }
      return {
        actor_id: actor.actorId,
        actor_role: actor.role,
        action: "product.create",
        resource_type: "merchant",
        resource_ids: [sku],
        authorization_generation: generation,
        matched_grant_ids: [],
      };
    }
    const sku = requireString(candidate.arguments["sku"], "candidate sku");
    const scoped = authorizeProductAction(actor, "product.decide", [sku]);
    return {
      actor_id: actor.actorId,
      actor_role: actor.role,
      action: "product.decide",
      resource_type: "product",
      resource_ids: [sku],
      authorization_generation: scoped.generation,
      matched_grant_ids: scoped.grantIds,
    };
  }

  function authorizeServiceControlCandidate(
    actor: VerifiedActorContext,
    candidate: WriteApprovalCandidate,
  ): Record<string, unknown> | undefined {
    if(candidate.tool===COUNTER_TOOL){
      if(actor.role!=="owner" || actor.authMethod!=="admin-session" ||
         candidate.arguments["owner"]!==actor.actorId || candidate.arguments["merchant_id"]!==actor.merchantId ||
         actor.actorId==="merchant:"+actor.merchantId){
        throw new ManagementError("forbidden","only the original store owner can confirm a counter");
      }
      return counterAuthorization(actor.actorId);
    }
    if (candidate.tool !== SERVICE_CONTROL_TOOLS.resume) return undefined;
    authorizeOrThrow(actor, "service:resume");
    if (actor.role !== "owner") {
      throw new ManagementError("forbidden", "only owner can decide service recovery");
    }
    return serviceAuthorization(actor.actorId);
  }

  async function requireRegistrationAuthorization(
    req: IncomingMessage,
    actor: VerifiedActorContext,sessionId:string,
  ) {
    assertTrustedConfirmationOrigin();
    const registration = options.webauthnRegistration;
    const allowed=await registration?.authorize(req,actor);
    if (!registration || !allowed) {
      throw new WorkbenchConfirmationError(
        "credential_unavailable",
        "independent WebAuthn registration authorization is unavailable",
      );
    }
    // The store uses one durable key per independent grant. The browser sees
    // only a reference bound to the exact signed-in session and current shop.
    const grant=allowed===true?undefined:{...allowed,isCurrent:()=>{
      const live=options.sessions.getSession(sessionId);
      return live?.merchant_id===actor.merchantId&&live.principal_id===actor.actorId&&live.role==="owner"&&allowed.isCurrent();
    }};
    const reference=grant?"wrg_"+createHmac("sha256",sessionId)
      .update(JSON.stringify(["first-device",grant.grantId,grant.context,registration.origin])).digest("base64url"):undefined;
    return {...registration,grant,reference};
  }

  async function routeGet(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    rest: string,
  ): Promise<void> {
    if (rest === "/session") {
      const auth = requireActor(req);
      writeJson(res, 200, {
        api_version: `${MANAGEMENT_API_MAJOR}`,
        actor_id: auth.session.principal_id,
        merchant_id: auth.session.merchant_id,
        role: auth.session.role,
        expires_at: auth.session.expires_at,
        csrf_token: csrfTokenFor(auth.sessionId),
        ...(options.productsImport && auth.ctx.role === "owner" ? {
          first_product: options.drafts.latestProduct(auth.ctx.merchantId, auth.ctx.actorId),
        } : {}),
        ...(managedUpgradeAvailable(options.managedUpgrade,options.merchantId,options.allowedOrigins,auth.ctx)
          ? {can_manage_runtime_upgrade:true} : {}),
        can_manage_alipay_collection: options.alipayCollection?.merchantId === auth.ctx.merchantId &&
          auth.ctx.merchantId === options.merchantId && isDirectMerchantOwner(auth.ctx, options.alipayCollectionOwnerActorId),
      });
      return;
    }
    if (rest === "/status") {
      const auth = requireActor(req);
      writeJson(res, 200, await readService.getStatus(auth.ctx));
      return;
    }
    if (rest === "/products/edit-state") {
      await getProductEditState(req, res, url);
      return;
    }
    if (rest === "/products") {
      const auth = requireActor(req);
      // 列表里的成交链接要按运营当前规则生成；catalog 不可达时保留上次快照。
      await options.marketplacePlatforms?.();
      const page = await readService.listProducts(auth.ctx, pageQuery(url));
      if (options.productsImport && auth.ctx.role === "owner" && !url.searchParams.get("cursor")) {
        const ref = options.drafts.latestProduct(auth.ctx.merchantId, auth.ctx.actorId);
        if (ref?.status === "draft") {
          authorizeOrThrow(auth.ctx, "products:import");
          const draft = options.drafts.getPayload(auth.ctx.merchantId, ref.draft_id);
          if (draft?.kind === "products_import" && draft.status === "draft") {
            const table = JSON.parse(draft.payload_json) as CloudProductTable;
            const row = table.products.find(p => p.sku === ref.sku);
            if (row && (draft.base_digest ?? "") === currentImportTable(options.productsImport).digest) {
              writeJson(res, 200, {...page, pending_product: {
                draft_id: ref.draft_id, source_digest: draft.base_digest ?? "", table: {...table, products: [row]},
              }});
              return;
            }
          }
        }
      }
      writeJson(res, 200, page);
      return;
    }
    if (rest === "/onboarding") {
      const auth = requireActor(req);
      authorizeOrThrow(auth.ctx, "onboarding:manage");
      const channel = onboardingChannel();
      const record = channel.store.activeRecord(auth.ctx.merchantId) ?? null;
      const readiness = await options.readiness();
      const setupNotices = [
        ...(readiness.checks.products?.code === "PRODUCTS_NOT_CONFIGURED"
          ? [{ code: "products_required", message: "请先导入商品；导入后系统会自动继续服务检查，当前不会报价或发布名片。" }]
          : []),
        ...((options.merchantDisplayName?.needsPublicName() ?? options.merchantNameNeedsUpdate) === true
          ? [{ code: "merchant_name_required", message: "请设置商家显示名后再确认公开资料。" }]
          : []),
      ];
      const enrollment = record === null || channel.enrollmentStateDir === undefined
        ? undefined
        : readEnrollmentStore(channel.enrollmentStateDir).sessions
            .map((session) => session as typeof session & { owner_ref?: string; user_code?: string; verification_uri?: string })
            .find((session) => session.owner_ref === record.recordId);
      writeJson(res, 200, {
        record,
        plan: record === null ? null : planWizard(record),
        setup_notices: setupNotices,
        ...(enrollment !== undefined ? {
          connect: {
            enrollment_id: enrollment.enrollment_id,
            status: enrollment.status,
            user_code: enrollment.user_code,
            verification_uri: enrollment.verification_uri,
            expires_at: enrollment.expires_at,
          },
        } : {}),
      });
      return;
    }
    if (rest === "/policy") {
      const auth = requireActor(req);
      writeJson(res, 200, {
        ...await readService.getPolicy(auth.ctx),
        ...policyWorkbenchSummary(options.policyCurrent?.()),
      });
      return;
    }
    if (rest === "/approvals") {
      const auth = requireActor(req);
      writeJson(res, 200, await readService.listApprovals(auth.ctx, pageQuery(url)));
      return;
    }
    const approvalMatch = /^\/approvals\/([^/]+)$/.exec(rest);
    if (approvalMatch !== null) {
      const auth = requireActor(req);
      writeJson(
        res,
        200,
        await readService.getApproval(auth.ctx, pathSegment(approvalMatch[1] ?? "")),
      );
      return;
    }
    const operationMatch = /^\/operations\/([^/]+)$/.exec(rest);
    if (operationMatch !== null) {
      const auth = requireActor(req);
      writeJson(res, 200, readService.getOperation(auth.ctx, pathSegment(operationMatch[1] ?? "")));
      return;
    }
    if (options.merchantOperations !== undefined) {
      const ops = options.merchantOperations;
      if (rest === "/operating-plans") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "plans:read");
        writeJson(res, 200, { plans: ops.listPlans() });
        return;
      }
      const planMatch = /^\/operating-plans\/([^/]+)$/.exec(rest);
      if (planMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "plans:read");
        writeJson(res, 200, ops.getPlan(pathSegment(planMatch[1] ?? "")));
        return;
      }
      if (rest === "/opportunities") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "opportunities:read");
        writeJson(res, 200, { opportunities: ops.listOpportunities() });
        return;
      }
      const opportunityMatch = /^\/opportunities\/([^/]+)$/.exec(rest);
      if (opportunityMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "opportunities:read");
        writeJson(res, 200, ops.getOpportunity(pathSegment(opportunityMatch[1] ?? "")));
        return;
      }
      const proposalsMatch = /^\/opportunities\/([^/]+)\/proposals$/.exec(rest);
      if (proposalsMatch !== null) {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "opportunities:read");
        writeJson(res, 200, {
          proposals: ops.listProposals(pathSegment(proposalsMatch[1] ?? "")),
        });
        return;
      }
      if (rest === "/followups") {
        const auth = requireActor(req);
        authorizeOrThrow(auth.ctx, "followups:read");
        writeJson(res, 200, { followups: ops.listFollowUps() });
        return;
      }
    }
    if (isKnownPath(rest)) {
      writeJson(res, 405, errorBody("invalid_input", "method not allowed"), { allow: "POST" });
      return;
    }
    writeJson(res, 404, errorBody("not_found", "unknown management api path"));
  }

  // ── 写路由（BD §10.1；每条都过 CSRF/Origin + 幂等 + 服务层复检）──────────

  async function routePost(req: IncomingMessage, res: ServerResponse, rest: string): Promise<void> {
    if (options.merchantOperations !== undefined) {
      const ops = options.merchantOperations;

      const readOpsBody = async (): Promise<{ body: unknown; idempotencyKey?: string }> => {
        const body = await readJsonBody(req);
        if (body !== null && typeof body === "object" && !Array.isArray(body)) {
          const key = (body as Record<string, unknown>).idempotency_key;
          if (typeof key === "string" && key !== "") return { body, idempotencyKey: key };
        }
        return { body };
      };

      if (rest === "/operating-plans") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "plans:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.createPlan(body, auth.ctx.actorId, idempotencyKey));
        return;
      }
      const planActionMatch = /^\/operating-plans\/([^/]+)\/(pause|resume)$/.exec(rest);
      if (planActionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "plans:manage");
        const planId = pathSegment(planActionMatch[1] ?? "");
        const { body } = await readOpsBody();
        writeJson(
          res,
          200,
          planActionMatch[2] === "pause"
            ? ops.pausePlan(planId, body, auth.ctx.actorId)
            : ops.resumePlan(planId, body, auth.ctx.actorId),
        );
        return;
      }
      if (rest === "/opportunities") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.createOpportunity(body, auth.ctx.actorId, idempotencyKey));
        return;
      }
      const requirementMatch = /^\/opportunities\/([^/]+)\/requirements$/.exec(rest);
      if (requirementMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          ops.recordRequirement(
            pathSegment(requirementMatch[1] ?? ""),
            body,
            auth.ctx.actorId,
            idempotencyKey,
          ),
        );
        return;
      }
      const advanceOpportunityMatch = /^\/opportunities\/([^/]+)\/advance$/.exec(rest);
      if (advanceOpportunityMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(
          res,
          200,
          ops.advanceOpportunity(
            pathSegment(advanceOpportunityMatch[1] ?? ""),
            body,
            auth.ctx.actorId,
            idempotencyKey,
          ),
        );
        return;
      }
      if (rest === "/proposal-sets") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.prepareProposal(body, idempotencyKey));
        return;
      }
      if (rest === "/proposal-sets/select") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "opportunities:manage");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.selectProposal(body, auth.ctx.actorId, idempotencyKey));
        return;
      }
      if (rest === "/proposal-sets/approve") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "approvals:decide");
        const { body, idempotencyKey } = await readOpsBody();
        writeJson(res, 201, ops.approveProposal(body, idempotencyKey));
        return;
      }
      if (rest === "/followups") {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const { body } = await readOpsBody();
        writeJson(res, 201, ops.scheduleFollowUp(body));
        return;
      }
      const followUpActionMatch = /^\/followups\/([^/]+)\/(claim|finish|stop)$/.exec(rest);
      if (followUpActionMatch !== null) {
        const auth = requireActor(req);
        assertWriteGuards(req, auth.sessionId);
        authorizeOrThrow(auth.ctx, "followups:manage");
        const taskId = pathSegment(followUpActionMatch[1] ?? "");
        const { body } = await readOpsBody();
        const action = followUpActionMatch[2];
        writeJson(
          res,
          200,
          action === "claim"
            ? ops.claimFollowUp(taskId, body)
            : action === "finish"
              ? ops.finishFollowUp(taskId, body)
              : ops.stopFollowUp(taskId, body),
        );
        return;
      }
    }
    if (rest === "/confirmations") {
      await postConfirmation(req, res);
      return;
    }
    if (rest === "/onboarding/intents") {
      await postOnboardingIntent(req, res);
      return;
    }
    const advanceMatch = /^\/onboarding\/([^/]+)\/advance$/.exec(rest);
    if (advanceMatch !== null) {
      await postOnboardingAdvance(req, res, pathSegment(advanceMatch[1] ?? ""));
      return;
    }
    const cancelMatch = /^\/onboarding\/([^/]+)\/cancel$/.exec(rest);
    if (cancelMatch !== null) {
      await postOnboardingCancel(req, res, pathSegment(cancelMatch[1] ?? ""));
      return;
    }
    const refusedMatch = /^\/onboarding\/([^/]+)\/consent-refused$/.exec(rest);
    if (refusedMatch !== null) {
      await postOnboardingConsentRefused(req, res, pathSegment(refusedMatch[1] ?? ""));
      return;
    }
    if (rest === "/service/pause") {
      await postServicePause(req, res);
      return;
    }
    if (rest === "/service/resume") {
      await postServiceResume(req, res);
      return;
    }
    const decisionMatch = /^\/approvals\/([^/]+)\/(approve|reject)$/.exec(rest);
    if (decisionMatch !== null) {
      await postApprovalDecision(
        req,
        res,
        pathSegment(decisionMatch[1] ?? ""),
        decisionMatch[2] === "approve",
      );
      return;
    }
    if (rest === "/products/import-drafts") {
      await postProductsImportDraft(req, res);
      return;
    }
    const importCommitMatch = /^\/products\/import-drafts\/([^/]+)\/commit$/.exec(rest);
    if (importCommitMatch !== null) {
      await postProductsImportCommit(req, res, pathSegment(importCommitMatch[1] ?? ""));
      return;
    }
    if (rest === "/policy/drafts") {
      await postPolicyDraft(req, res);
      return;
    }
    const policyCommitMatch = /^\/policy\/drafts\/([^/]+)\/commit$/.exec(rest);
    if (policyCommitMatch !== null) {
      await postPolicyCommit(req, res, pathSegment(policyCommitMatch[1] ?? ""));
      return;
    }
    if (isKnownPath(rest)) {
      writeJson(res, 405, errorBody("invalid_input", "method not allowed"), { allow: "GET" });
      return;
    }
    writeJson(res, 404, errorBody("not_found", "unknown management api path"));
  }

  /**
   * POST /confirmations —— 生成短时单次确认引用（BD §10.1）。
   * 候选审批确认绑定候选摘要/主体/商家/动作（core 凭证存储，执行层核销）；
   * 非候选命令目前仅 service.resume（管理确认表，单次核销）。
   * **确认引用不能由普通对话工具申请**（§7.3）——本端点只接受页面会话。
   */

  // ── 开通向导（M4 §5.4）──────────────────────────────────────────────
  //
  // 写在这里而不是 /admin/*：那是"审核面"（一次性确认凭证、无 CSRF），本 API 面
  // 已有会话→主体 + CSRF + 幂等四元组 + 错误码映射，向导是商家自己的操作（BD §9）。

  /** 向导依赖；未配置 → 503（不伪造一个能用的向导）。 */
  function onboardingChannel(): NonNullable<MerchantManagementApiOptions["onboarding"]> {
    const channel = options.onboarding;
    if (channel === undefined) {
      throw new ManagementError("unavailable", "onboarding is not configured");
    }
    return channel;
  }

  /**
   * POST /onboarding/intents —— 打开/复用开通意图（§7.1：重复点击只返回同一条）。
   *
   * 幂等：同键同摘要回原结果、同键不同摘要 409（与其它写命令同口径）。
   */
  async function postOnboardingIntent(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    authorizeOrThrow(auth.ctx, "onboarding:manage");
    if (options.catalogConnection !== undefined) {
      throw new ManagementError("conflict", "本实例通过Kiwi网关发布名片。不能同时启动旧部署向导，请使用工作台的「发布名片」入口。");
    }
    const body = await readJsonBody(req);
    const fields = objectFields(body, [
      "intent_id",
      "version_digest",
      "idempotency_key",
      "new_generation",
    ]);
    authorizeOrThrow(auth.ctx, "onboarding:manage");
    const channel = onboardingChannel();
    const intentId = requireString(fields["intent_id"], "intent_id");
    const versionDigest = requireString(fields["version_digest"], "version_digest");
    const idempotencyKey = requireString(fields["idempotency_key"], "idempotency_key");
    const newGeneration = fields["new_generation"] === true;
    const requestDigest = managementRequestDigest({
      intent_id: intentId,
      version_digest: versionDigest,
      new_generation: newGeneration,
    });
    const probed = operations.probe({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "onboarding.open_intent",
      idempotencyKey,
      requestDigest,
    });
    if (probed.kind === "replay") {
      writeJson(res, 200, probed.receipt);
      return;
    }
    if (probed.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "onboarding.open_intent",
      idempotencyKey,
      requestDigest,
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    try {
      const record = channel.store.openIntent({
        merchantId: auth.ctx.merchantId,
        intentId,
        versionDigest,
        idempotencyKey: `onb-open:${idempotencyKey}`,
        requestDigest,
        ...(newGeneration ? { newGeneration: true } : {}),
      });
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "onboarding.open_intent", "succeeded"),
        resource_ref: `onboarding:${record.recordId}`,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, { ...receipt, record });
      return;
    } catch (err) {
      // 存储层拒绝（非法输入/冲突）→ 释放占位；未产生业务效果，可修正后原键重试。
      operations.release(begun.operationId);
      respondError(res, err);
      return;
    }
  }

  /**
   * POST /onboarding/{id}/advance —— 推进**一步**（§5.4）。
   *
   * 证据纪律（T007/T029）：请求体**只能给 `note`（留痕用）**，不能给权威证据。
   * 需要权威证据的步骤由服务端 `platformEvidence` 适配器去平台取回执；适配器未配置
   * 或取不到 → **不推进**（503 / 拒绝），绝不接受客户端自称的"查询回执"。
   */
  async function postOnboardingAdvance(
    req: IncomingMessage,
    res: ServerResponse,
    recordId: string,
  ): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["step", "expected_revision", "idempotency_key", "note"]);
    authorizeOrThrow(auth.ctx, "onboarding:manage");
    const channel = onboardingChannel();
    const stepId = requireString(fields["step"], "step");
    const expectedRevision = requireInteger(fields["expected_revision"], "expected_revision");
    const idempotencyKey = requireString(fields["idempotency_key"], "idempotency_key");
    const note = optionalString(fields["note"], "note");

    const record = channel.store.getRecord(recordId);
    if (record === undefined || record.merchantId !== auth.ctx.merchantId) {
      // 不区分"不存在"与"不归本商家"（防枚举）
      throw new ManagementError("not_found", `unknown onboarding record: ${recordId}`);
    }
    const definition = WIZARD_STEPS.find((step) => step.id === stepId);
    if (definition === undefined) {
      throw new ManagementError("invalid_input", `unknown wizard step: ${stepId}`);
    }

    const requestDigest = managementRequestDigest({
      record_id: recordId,
      step: stepId,
      expected_revision: expectedRevision,
    });
    const probed = operations.probe({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "onboarding.advance",
      idempotencyKey,
      requestDigest,
    });
    if (probed.kind === "replay") {
      writeJson(res, 200, probed.receipt);
      return;
    }
    if (probed.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "onboarding.advance",
      idempotencyKey,
      requestDigest,
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    try {
      // 证据获取与准入判定排在**幂等探测之后**：同键重放必须先回原回执（UC20），
      // 不能被"适配器未配置/取不到回执"的 503 抢先——那是两条不同的语义。
      let evidence: Evidence | undefined;
      if (definition.requiresAuthoritativeEvidence) {
        const adapter = channel.platformEvidence;
        if (adapter === undefined) {
          operations.release(begun.operationId);
          throw new ManagementError(
            "tool_binding_unavailable",
            `step ${stepId} needs authoritative platform evidence; the platform adapter is not configured`,
          );
        }
        const obtained = await adapter({ stepId, recordId: record.recordId });
        if (requestsDisabledLocalImplementation(obtained)) {
          throw new ManagementError(
            "unavailable",
            `platform capability ${obtained.code || "cloud_service_unavailable"} is unavailable; local implementation fallback is disabled`,
          );
        }
        if (obtained?.kind === "platform_failure") {
          throw new ManagementError(
            "unavailable",
            `platform did not return an authoritative receipt (${obtained.code || "platform_failure"})`,
          );
        }
        if (obtained === undefined) {
          operations.release(begun.operationId);
          throw new ManagementError(
            "unavailable",
            `platform did not return an authoritative receipt for step ${stepId}`,
          );
        }
        evidence = obtained;
      } else if (note !== undefined) {
        // 非权威留痕（例如商家拒绝的原因）：记录，但不推进任何状态（§7.2）。
        channel.store.recordPendingEvidence(record.recordId, {
          kind: "text_claim",
          summary: note,
          observedAt: now().toISOString(),
        });
      }

      // 提交前准入判定（状态不对/证据不足都在写之前拒，避免半途改状态）。
      const verdict = checkStepSubmission(record, definition.id, evidence);
      if (!verdict.ok) {
        operations.release(begun.operationId);
        throw new ManagementError(
          verdict.code === "evidence_not_authoritative" ? "forbidden" : "conflict",
          verdict.reason,
        );
      }

      const advanced = channel.store.advance({
        recordId: record.recordId,
        expectedRevision,
        nextStatus: definition.advancesTo,
        step: definition.id,
        ...(evidence !== undefined ? { evidence } : {}),
      });
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "onboarding.advance", "succeeded"),
        resource_ref: `onboarding:${advanced.recordId}`,
        result_revision: advanced.revision,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, { ...receipt, record: advanced });
      return;
    } catch (err) {
      // 状态/证据被存储层拒 → 未产生效果，释放占位。
      operations.release(begun.operationId);
      respondError(res, err);
      return;
    }
  }

  /** POST /onboarding/{id}/cancel —— 撤销开通意图（终态；不自动删已有云资源）。 */
  async function postOnboardingCancel(
    req: IncomingMessage,
    res: ServerResponse,
    recordId: string,
  ): Promise<void> {
    await onboardSimpleCommand(res, req, recordId, "onboarding.cancel", (store, record) =>
      store.cancel(record.recordId, record.revision),
    );
  }

  /** POST /onboarding/{id}/consent-refused —— T007：商家拒绝授权 = 保持等待。 */
  async function postOnboardingConsentRefused(
    req: IncomingMessage,
    res: ServerResponse,
    recordId: string,
  ): Promise<void> {
    await onboardSimpleCommand(
      res,
      req,
      recordId,
      "onboarding.consent_refused",
      (store, record, note) =>
        store.recordConsentRefused(
          record.recordId,
          record.revision,
          note !== undefined ? { note } : {},
        ),
    );
  }

  /** cancel / consent-refused 共用的薄编排（同幂等口径，避免两份重复代码）。 */
  async function onboardSimpleCommand(
    res: ServerResponse,
    req: IncomingMessage,
    recordId: string,
    commandType: string,
    run: (
      store: OnboardingStore,
      record: { recordId: string; merchantId: string; revision: number },
      note: string | undefined,
    ) => unknown,
  ): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["expected_revision", "idempotency_key", "note"]);
    authorizeOrThrow(auth.ctx, "onboarding:manage");
    const channel = onboardingChannel();
    const expectedRevision = requireInteger(fields["expected_revision"], "expected_revision");
    const idempotencyKey = requireString(fields["idempotency_key"], "idempotency_key");
    const note = optionalString(fields["note"], "note");
    const record = channel.store.getRecord(recordId);
    if (record === undefined || record.merchantId !== auth.ctx.merchantId) {
      throw new ManagementError("not_found", `unknown onboarding record: ${recordId}`);
    }
    if (record.revision !== expectedRevision) {
      throw new ManagementError(
        "precondition_changed",
        `record is at revision ${record.revision}, expected ${expectedRevision}`,
      );
    }
    const requestDigest = managementRequestDigest({
      record_id: recordId,
      expected_revision: expectedRevision,
    });
    const probed = operations.probe({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType,
      idempotencyKey,
      requestDigest,
    });
    if (probed.kind === "replay") {
      writeJson(res, 200, probed.receipt);
      return;
    }
    if (probed.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType,
      idempotencyKey,
      requestDigest,
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    try {
      const updated = run(channel.store, record, note);
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, commandType, "succeeded"),
        resource_ref: `onboarding:${record.recordId}`,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, { ...receipt, record: updated });
      return;
    } catch (err) {
      operations.release(begun.operationId);
      respondError(res, err);
      return;
    }
  }

  async function postConfirmation(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, [
      "candidate_id",
      "action",
      "arguments_hash",
      "preconditions_hash",
      "target",
      "expected_service_revision",
    ]);

    if (fields.target !== undefined || fields.expected_service_revision !== undefined) {
      const target = requireString(fields.target, "target");
      if (target !== "service.resume") {
        throw new ManagementError("invalid_input", `unsupported confirmation target: ${target}`);
      }
      authorizeOrThrow(auth.ctx, "service:resume");
      const expectedRevision = requireInteger(
        fields.expected_service_revision,
        "expected_service_revision",
      );
      if (expectedRevision !== options.serviceState.serviceRevision) {
        throw new ManagementError("precondition_changed", "service revision changed");
      }
      const targetDigest = managementRequestDigest({
        target,
        expected_service_revision: expectedRevision,
      });
      const confirmation = operations.createConfirmation({
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        target,
        targetDigest,
        ttlMs: CONFIRMATION_TTL_MS,
      });
      writeJson(res, 200, {
        target,
        confirmation_ref: confirmation.ref,
        expires_at: confirmation.expires_at,
      });
      return;
    }

    authorizeOrThrow(auth.ctx, "approvals:decide");
    const candidateId = requireString(fields.candidate_id, "candidate_id");
    const action = requireString(fields.action, "action");
    if (action !== "approve" && action !== "reject") {
      throw new ManagementError("invalid_input", "action must be approve or reject");
    }
    const candidate = options.listPending().find((item) => item.candidate_id === candidateId);
    if (candidate === undefined) {
      throw new ManagementError("not_found", `unknown candidate: ${candidateId}`);
    }
    if (candidate.status !== "pending_approval") {
      throw new ManagementError(
        "conflict",
        `candidate is not awaiting approval (status: ${candidate.status})`,
      );
    }
    const argumentsHash = requireString(fields.arguments_hash, "arguments_hash");
    const preconditionsHash = requireString(fields.preconditions_hash, "preconditions_hash");
    if (
      candidate.arguments_hash !== argumentsHash ||
      candidate.preconditions_hash !== preconditionsHash
    ) {
      throw new ManagementError("precondition_changed", "candidate changed since preview");
    }
    if (Date.parse(candidate.expires_at) <= now().getTime()) {
      throw new ManagementError("precondition_changed", "candidate has expired");
    }
    const confirmationRef = options.mintCandidateConfirmation({
      candidateId,
      candidateDigest: contentHash({
        arguments: candidate.arguments,
        preconditions: candidate.preconditions,
      }),
      principalId: auth.session.principal_id,
      merchantId: auth.session.merchant_id,
      action,
    });
    writeJson(res, 200, {
      target: "approval",
      candidate_id: candidateId,
      action,
      confirmation_ref: confirmationRef,
      expires_at: candidate.expires_at,
    });
  }

  /** POST /approvals/{id}/approve|reject —— 幂等占位 → 服务层复检 → 执行 → 落回执。 */
  async function postApprovalDecision(
    req: IncomingMessage,
    res: ServerResponse,
    candidateId: string,
    approve: boolean,
  ): Promise<void> {
    const commandType = `approval.${approve ? "approve" : "reject"}`;
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, [
      "arguments_hash",
      "preconditions_hash",
      "confirmation_ref",
      "reason",
      "idempotency_key",
    ]);
    const argumentsHash = requireString(fields.arguments_hash, "arguments_hash");
    const preconditionsHash = requireString(fields.preconditions_hash, "preconditions_hash");
    const confirmationRef = requireString(fields.confirmation_ref, "confirmation_ref");
    const idempotencyKey = requireString(fields.idempotency_key, "idempotency_key");
    const reason = optionalString(fields.reason, "reason");

    const requestDigest = managementRequestDigest({
      candidate_id: candidateId,
      arguments_hash: argumentsHash,
      preconditions_hash: preconditionsHash,
      confirmation_ref: confirmationRef,
      ...(reason !== undefined ? { reason } : {}),
    });
    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType,
      idempotencyKey,
      requestDigest,
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }

    try {
      // expected_revision 传 0：本版契约用 arguments/preconditions 哈希作为
      // 条件更新证明（BD §11.2 的等价机制；候选对象暂无持久 revision 字段）。
      const receipt = await executionService(begun.operationId).decideApproval(
        auth.ctx,
        candidateId,
        {
          expected_revision: 0,
          arguments_hash: argumentsHash,
          preconditions_hash: preconditionsHash,
          confirmation_ref: confirmationRef,
        },
        { approve, idempotencyKey, ...(reason !== undefined ? { reason } : {}) },
      );
      operations.complete(begun.operationId, toStorageStatus(receipt.status), receipt);
      writeJson(res, 200, receipt);
      return;
    } catch (err) {
      const domain = domainErrorStatus(err);
  if (domain !== undefined) {
    writeJson(res, domain.status, errorBody(domain.code, err instanceof Error ? err.message : "domain error"));
    return;
  }
  if (err instanceof ManagementError) {
        // 校验/授权/摘要/状态/过期类失败：未触达执行 → 释放占位，原键可重试。
        operations.release(begun.operationId);
        respondError(res, err);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("确认凭证")) {
        // core 凭证校验拒绝 = 未执行（凭证未被核销）：释放占位，重新签确认后原键可重试。
        operations.release(begun.operationId);
        respondError(
          res,
          new ManagementError("forbidden", "confirmation reference is invalid or expired"),
        );
        return;
      }
      // 无法证明「未执行」→ 记 unknown，保留对账路径（BD §11.1），绝不自动重做。
      log(`[merchant-management] ${commandType} 执行异常：${message}\n`);
      const receipt = staticReceipt(begun.operationId, commandType, "unknown");
      operations.complete(begun.operationId, "unknown", receipt);
      respondError(
        res,
        new ManagementError(
          "unavailable",
          `execution outcome unknown; query operation ${begun.operationId} before retrying`,
        ),
      );
    }
  }

  /** POST /service/pause —— 拒新询价；既有任务不受影响（T012 语义）。 */
  async function postServicePause(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["reason", "expected_service_revision", "idempotency_key"]);
    authorizeOrThrow(auth.ctx, "service:pause");
    const expectedRevision = requireInteger(
      fields.expected_service_revision,
      "expected_service_revision",
    );
    const idempotencyKey = requireString(fields.idempotency_key, "idempotency_key");
    const reason = optionalString(fields.reason, "reason");
    if (expectedRevision !== options.serviceState.serviceRevision) {
      throw new ManagementError("precondition_changed", "service revision changed");
    }

    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "service.pause",
      idempotencyKey,
      requestDigest: managementRequestDigest({
        expected_service_revision: expectedRevision,
        ...(reason !== undefined ? { reason } : {}),
      }),
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    try {
      const applied = options.serviceState.pause(reason);
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "service.pause", "succeeded"),
        resource_ref: "service",
        result_revision: applied.service_revision,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, receipt);
      return;
    } catch (err) {
      const domain = domainErrorStatus(err);
  if (domain !== undefined) {
    writeJson(res, domain.status, errorBody(domain.code, err instanceof Error ? err.message : "domain error"));
    return;
  }
  if (err instanceof ManagementError) {
        operations.release(begun.operationId);
        respondError(res, err);
        return;
      }
      throw err;
    }
  }

  /** POST /service/resume —— owner 专属 + 确认引用 + 就绪门（BD §10.1）。 */
  async function postServiceResume(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, [
      "expected_service_revision",
      "confirmation_ref",
      "idempotency_key",
    ]);
    authorizeOrThrow(auth.ctx, "service:resume");
    const expectedRevision = requireInteger(
      fields.expected_service_revision,
      "expected_service_revision",
    );
    const confirmationRef = requireString(fields.confirmation_ref, "confirmation_ref");
    const idempotencyKey = requireString(fields.idempotency_key, "idempotency_key");
    if (expectedRevision !== options.serviceState.serviceRevision) {
      throw new ManagementError("precondition_changed", "service revision changed");
    }
    // 确认引用在触达执行前核销（单次）；失败 = 未授权确认 → 403，不留占位。
    if (
      !operations.consumeConfirmation({
        ref: confirmationRef,
        merchantId: auth.ctx.merchantId,
        actorId: auth.ctx.actorId,
        target: "service.resume",
        targetDigest: managementRequestDigest({
          target: "service.resume",
          expected_service_revision: expectedRevision,
        }),
      })
    ) {
      throw new ManagementError("forbidden", "confirmation reference is invalid or expired");
    }

    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "service.resume",
      idempotencyKey,
      requestDigest: managementRequestDigest({ expected_service_revision: expectedRevision }),
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    // 就绪门：恢复前重新取就绪结论；失败/异常都发生在迁移之前 → 释放占位。
    let readiness: { ready: boolean; checks: Record<string, { ok: boolean }> };
    try {
      readiness = await options.readiness();
    } catch {
      operations.release(begun.operationId);
      respondError(
        res,
        new ManagementError("unavailable", "readiness check failed; refusing to resume"),
      );
      return;
    }
    const failedChecks = Object.entries(readiness.checks)
      .filter(([, check]) => !check.ok)
      .map(([name]) => name);
    try {
      const applied = options.serviceState.resume(readiness.ready, failedChecks);
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "service.resume", "succeeded"),
        resource_ref: "service",
        result_revision: applied.service_revision,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, receipt);
      return;
    } catch (err) {
      const domain = domainErrorStatus(err);
  if (domain !== undefined) {
    writeJson(res, domain.status, errorBody(domain.code, err instanceof Error ? err.message : "domain error"));
    return;
  }
  if (err instanceof ManagementError) {
        operations.release(begun.operationId);
        respondError(res, err);
        return;
      }
      throw err;
    }
  }

  /** A tenant-bound editable snapshot. Imports reuse its CAS digest and original SKU. */
  async function getProductEditState(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const auth = requireActor(req);
    authorizeOrThrow(auth.ctx, "products:import");
    const channel = options.productsImport;
    if (channel === undefined) throw new ManagementError("unavailable", "product import storage is not configured");
    const sku = requireString(url.searchParams.get("sku"), "sku");
    const snapshot = channel.currentTable();
    const record = snapshot.records.find((item) => item.sku === sku);
    if (record === undefined) throw new ManagementError("not_found", "商品不存在，请刷新列表");
    writeJson(res, 200, {
      base_digest: snapshot.digest,
      platforms: (await resolvePlatformRules(options)).map(({ id, label }) => ({ id, label })),
      table: { schema_version: "0.1.2", runtime_owner_id: options.merchantId,
        source: "merchant_upload", generated_at: now().toISOString(), products: [record] },
    });
  }

  // ── 商品导入（BD §10.1：校验预览 → 确认提交；全批成功或全批不变）────────

  function currentImportTable(channel: NonNullable<MerchantManagementApiOptions["productsImport"]>) {
    try {
      return channel.currentTable();
    } catch (err) {
      if (err instanceof ProductTableError) {
        throw new ManagementError("unavailable", `current product table unavailable (${err.code})`);
      }
      throw err;
    }
  }

  /**
   * POST /products/import-drafts —— 严格校验上传表（任何行错误 → 整批拒绝并报
   * 行号）+ 当前表 CAS（base_digest）+ 增/改/留预览；只存草稿，不动商品表。
   * 语义是**按 SKU 合并追加**：文件里的 SKU 新增或覆盖同 SKU 的本机记录，
   * 未出现在文件中的现有商品保持不变（removed 恒为 0）；省略 public_details 保留原资料。
   */
  async function postProductsImportDraft(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["table", "base_digest", "source_digest", "idempotency_key"]);
    authorizeOrThrow(auth.ctx, "products:import");
    const importChannel = options.productsImport;
    if (importChannel === undefined) {
      throw new ManagementError("unavailable", "product import storage is not configured");
    }
    let snapshot: ReturnType<typeof importChannel.currentTable> | undefined;
    const current = () => snapshot ??= currentImportTable(importChannel);
    let table: CloudProductTable;
    // 商品表只持久化 test:true；显式取消与表格未提供标记必须在规范化前区分。
    const clearTest = new Set<string>();
    try {
      // 导入预览/提交都用运营规则校验平台与链接；规则来自 TTL 缓存（成功后最多
      // 30s 陈旧、失败后 10s 不重试），不是进程启动快照，也不保证每次实时。
      const platformRules = await options.marketplacePlatforms?.();
      const rawTable = fields["table"] as { products?: unknown[] } | undefined;
      let inputTable = fields["table"];
      if (Array.isArray(rawTable?.products)) {
        const missing: string[] = [];
        const products = rawTable.products.map((item, index) => {
          if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
          const record = item as Record<string, unknown>;
          const required = [
            ...(typeof record["title"] !== "string" || !record["title"].trim() ? ["商品名"] : []),
            ...(record["price"] === undefined || record["price"] === null || record["price"] === "" ? ["价格"] : []),
          ];
          if (required.length) missing.push(`第 ${index + 1} 行缺少必填信息：${required.join("、")}`);
          if (record["test"] !== undefined && typeof record["test"] !== "boolean") {
            throw new ProductTableError("PRODUCT_TABLE_INVALID", `第 ${index + 1} 行测试标记必须是布尔值`);
          }
          if (record["test"] === false && typeof record["sku"] === "string") clearTest.add(record["sku"]);
          // 库存未知不得写成 0：0 会被报价门禁视为无库存并恒拒绝（unknown 语义走 needs_confirmation）。
          // null / 空白串统一归一为「未填写」（删除字段），与 parseProductTable 的 number 校验对齐。
          const stock = record["stock"];
          return stock == null || (typeof stock === "string" && !stock.trim()) ? { ...record, stock: undefined } : record;
        });
        if (missing.length) throw new ProductTableError("PRODUCT_TABLE_INVALID", missing.join("；"));
        inputTable = { ...rawTable, products };
      }
      table = parseProductTable(inputTable, "request body", platformRules, existingProductTitles(() => current().records));
      for (const [index, record] of table.products.entries()) {
        const price = toMinorUnits(record.price, 2);
        if (!price.lossless || !Number.isSafeInteger(price.amount_minor)) {
          throw new ProductTableError("PRODUCT_TABLE_INVALID", `第 ${index + 1} 行价格须为可精确表示的两位小数，不能自动舍入`);
        }
        if (record.stock !== undefined && (!Number.isSafeInteger(record.stock) || record.stock < 0)) {
          throw new ProductTableError("PRODUCT_TABLE_INVALID", `第 ${index + 1} 行库存须为安全范围内的非负整数`);
        }
      }
      table = await importChannel.prepareTable?.(table) ?? table;
    } catch (err) {
      if (err instanceof ProductTableError) {
        throw new ManagementError("invalid_input", err.message);
      }
      throw err;
    }
    if ((table.runtime_owner_id ?? table.merchant_id) !== options.merchantId) {
      throw new ManagementError(
        "forbidden",
        "product table runtime owner does not match this instance",
      );
    }
    const base = current();
    if (fields["source_digest"] !== undefined && fields["source_digest"] !== base.digest) {
      throw new ManagementError("precondition_changed", "商品表已改变，请重新检查后再导入");
    }
    const baseDigest = optionalString(fields["base_digest"], "base_digest");
    if (baseDigest !== undefined && baseDigest !== base.digest) {
      throw new ManagementError("precondition_changed", "product table changed since preview");
    }
    const currentBySku = new Map(base.records.map((record) => [record.sku, record]));
    const incomingBySku = new Map<string, CloudProductRecord>();
    for (const record of table.products) {
      if (incomingBySku.has(record.sku)) {
        throw new ManagementError("invalid_input", `商品表存在重复 SKU：${record.sku}`);
      }
      const previous = currentBySku.get(record.sku);
      const { public_details: providedDetails, public_details_revision: _untrustedRevision, ...product } = record;
      // 省略时保留本机资料；显式空对象才清除。用前一修订派生新修订，恢复旧内容
      // 也不会在 Catalog 命中更早的发布回执。同一基准的重复预览仍然稳定。
      const details = providedDetails ?? previous?.public_details;
      const previousRevision = previous?.public_details_revision;
      const revision = providedDetails !== undefined && JSON.stringify(providedDetails) !== JSON.stringify(previous?.public_details)
        ? managementRequestDigest({ sku: record.sku, previous_revision: previousRevision, public_details: providedDetails })
        : previousRevision;
      const incoming: CloudProductRecord = {
        ...product,
        ...(product.category === undefined && previous?.category !== undefined ? { category: previous.category } : {}),
        ...(product.test === undefined && previous?.test === true && !clearTest.has(product.sku) ? { test: true } : {}),
        ...(details === undefined ? {} : { public_details: details }),
        ...(revision === undefined ? {} : { public_details_revision: revision }),
      };
      if (previous !== undefined) {
        const sameData = managementRequestDigest({ ...previous, updated_at: incoming.updated_at }) === managementRequestDigest({ ...incoming });
        if (sameData && Date.parse(previous.updated_at) > Date.parse(incoming.updated_at)) incoming.updated_at = previous.updated_at;
        if (!sameData && previous.updated_at === incoming.updated_at) {
          incoming.updated_at = new Date(Math.max(now().getTime(), Date.parse(previous.updated_at) + 1)).toISOString();
        }
      }
      incomingBySku.set(record.sku, incoming);
    }
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    const changes: Array<{sku: string; fields: string[]; prior_stock?: number; prior_price?: number}> = [];
    const visibleFields = ["title","category","currency","unit","price","moq","stock","supply_note",
      "valid_until","status","test","trade_platform","platform_product_id","public_details","updated_at"] as const;
    const stockCleared = [...incomingBySku.values()].filter(row =>
      currentBySku.get(row.sku)?.stock !== undefined && row.stock === undefined).map(row => row.sku);
    for (const record of incomingBySku.values()) {
      const previous = currentBySku.get(record.sku);
      if (previous === undefined) added += 1;
      else if (JSON.stringify(previous) === JSON.stringify(record)) unchanged += 1;
      else {
        updated += 1;
        const changed = visibleFields.filter(k => JSON.stringify(previous[k]) !== JSON.stringify(record[k]));
        if (changed.length) changes.push({sku: record.sku, fields: changed,
          ...(changed.includes("stock") && previous.stock !== undefined ? {prior_stock: previous.stock} : {}),
          ...(changed.includes("price") ? {prior_price: previous.price} : {})});
      }
    }
    // 按 SKU 合并：现有商品保持原顺序，同 SKU 用上传行覆盖，新 SKU 追加。
    // 未出现在文件里的现有商品不删除——导入永远不是“整表替换”。
    const kept = base.records.filter((record) => !incomingBySku.has(record.sku)).length;
    const mergedProducts: CloudProductRecord[] = base.records.map(
      (record) => incomingBySku.get(record.sku) ?? record,
    );
    for (const record of table.products) {
      if (!currentBySku.has(record.sku)) mergedProducts.push(record);
    }
    const mergedTable: CloudProductTable = { ...table, products: mergedProducts };
    const digest = productTableDigest(mergedTable);
    const created = options.drafts.create({
      merchantId: auth.ctx.merchantId,
      kind: "products_import",
      payloadJson: JSON.stringify(mergedTable),
      payloadDigest: digest,
      ...(base.digest !== "" ? { baseDigest: base.digest } : {}),
    });
    if (auth.ctx.role === "owner" && table.products.length === 1) {
      options.drafts.selectProduct(auth.ctx.merchantId, auth.ctx.actorId, created.draftId, table.products[0]!.sku);
    }
    writeJson(res, 200, {
      draft_id: created.draftId,
      digest,
      reused: created.reused,
      base_digest: base.digest === "" ? null : base.digest,
      preview: {
        rows_total: table.products.length,
        added,
        updated,
        unchanged,
        kept,
        removed: 0,
        ...(stockCleared.length ? { stock_cleared: stockCleared } : {}),
        ...(changes.length ? { changes } : {}),
      },
    });
  }

  /**
   * POST /products/import-parse?format=csv|xlsx —— 把商家上传的 CSV/xlsx 原文
   * （WP12）转换为商品表草稿：表头映射报告 + 逐行问题清单。无状态（不落盘），
   * 商家确认后仍走 import-drafts 严格校验与按 SKU 合并预览；服务端解析保证工作
   * 台、脚本与技能共用同一实现（`product-import-tabular.ts`）。
   */
  async function postProductsImportParse(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    authorizeOrThrow(auth.ctx, "products:import");
    const format = url.searchParams.get("format");
    if (format !== "csv" && format !== "xlsx") {
      throw new ManagementError("invalid_input", "format must be csv or xlsx");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > TABULAR_IMPORT_MAX_BYTES) {
        throw new ManagementError(
          "invalid_input",
          `文件超过上限 ${TABULAR_IMPORT_MAX_BYTES} 字节，请分批导入或精简表格`,
        );
      }
      chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) {
      throw new ManagementError("invalid_input", "request body required");
    }
    const buffer = Buffer.concat(chunks);
    const channel = options.productsImport;
    const assisted = channel && req.headers["x-kiwi-import-mode"] === "guided" ? currentImportTable(channel) : undefined;
    const result = convertTabularImport(
      format === "csv"
        ? { kind: "csv", text: buffer.toString("utf8") }
        : { kind: "xlsx", bytes: new Uint8Array(buffer) },
      {
        merchantId: options.merchantId,
        platformRules: await resolvePlatformRules(options),
        ...(channel ? { existingTitle: existingProductTitles(() => (assisted ?? currentImportTable(channel)).records) } : {}),
        ...(assisted ? { assisted: { existing: assisted.records } } : {}),
        now: () => now(),
      },
    );
    writeJson(res, 200, {
      ok: result.ok,
      ...(result.table !== undefined ? { table: result.table } : {}),
      report: result.report,
      ...(assisted ? { source_digest: assisted.digest } : {}),
      errors: result.errors,
    });
  }

  /** POST /products/import-drafts/{id}/commit —— 原子落盘；结果不可分辨时记 unknown。 */
  async function postProductsImportCommit(
    req: IncomingMessage,
    res: ServerResponse,
    draftId: string,
  ): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["expected_draft_digest", "idempotency_key"]);
    authorizeOrThrow(auth.ctx, "products:import");
    const importChannel = options.productsImport;
    if (importChannel === undefined) {
      throw new ManagementError("unavailable", "product import storage is not configured");
    }
    const draft = options.drafts.getPayload(auth.ctx.merchantId, draftId);
    if (draft === undefined) {
      throw new ManagementError("not_found", `unknown draft: ${draftId}`);
    }
    if (draft.kind !== "products_import") {
      throw new ManagementError("invalid_input", "draft is not a products import");
    }
    const expectedDigest = requireString(fields["expected_draft_digest"], "expected_draft_digest");
    if (expectedDigest !== draft.payload_digest) {
      throw new ManagementError("precondition_changed", "draft digest does not match");
    }
    let table: CloudProductTable;
    try {
      table = JSON.parse(draft.payload_json) as CloudProductTable;
    } catch {
      throw new ManagementError("invalid_input", "draft payload is corrupted");
    }
    const idempotencyKey = requireString(fields["idempotency_key"], "idempotency_key");
    const requestDigest = managementRequestDigest({
      draft_id: draftId,
      expected_draft_digest: expectedDigest,
    });
    // 幂等探测先于草稿状态检查：同键重放必须回原回执，不能被「已提交」挡住（UC20）。
    const probed = operations.probe({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "products.import_commit",
      idempotencyKey,
      requestDigest,
    });
    if (probed.kind === "replay") {
      writeJson(res, 200, probed.receipt);
      return;
    }
    if (probed.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    if (draft.status === "committed") {
      throw new ManagementError("conflict", "draft has already been committed");
    }
    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "products.import_commit",
      idempotencyKey,
      requestDigest,
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    try {
      // 落盘前再刷一次运营规则：运营新增平台后无需重启实例即可提交。
      await options.marketplacePlatforms?.();
      if (importChannel.currentTable().digest !== (draft.base_digest ?? "")) {
        operations.release(begun.operationId);
        respondError(res, new ManagementError("precondition_changed", "product table changed since draft creation"));
        return;
      }
      const written = importChannel.commit(table);
      const marked = options.drafts.markCommitted(auth.ctx.merchantId, draftId);
      if (!marked) {
        // 并发重复提交：文件已写入同一内容，占位释放即可（不产生第二份业务效果）。
        operations.release(begun.operationId);
        writeJson(res, 409, errorBody("conflict", "draft has already been committed"));
        return;
      }
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "products.import_commit", "succeeded"),
        resource_ref: `products-table:${written.digest}`,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, receipt);
      return;
    } catch (err) {
      if (err instanceof ProductTableError) {
        // 落盘前的校验/租户失败：商品表未动 → 释放占位，可修正后原键重试。
        operations.release(begun.operationId);
        respondError(res, new ManagementError("invalid_input", err.message));
        return;
      }
      // 文件系统失败且无法证明「未生效」→ 记 unknown，先查 GET /products 对账。
      log(
        `[merchant-management] products.import_commit 执行异常：${err instanceof Error ? err.message : String(err)}\n`,
      );
      const receipt = staticReceipt(begun.operationId, "products.import_commit", "unknown");
      operations.complete(begun.operationId, "unknown", receipt);
      respondError(
        res,
        new ManagementError(
          "unavailable",
          `commit outcome unknown; query operation ${begun.operationId} and GET /products before retrying`,
        ),
      );
    }
  }

  // ── 策略草稿（BD §7.4：敏感原文只进私有存储；API 只见摘要与版本）──────────

  /** POST /policy/drafts —— patch 原文入库；响应只含 draft_id 与摘要。 */
  async function postPolicyDraft(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["patch", "expected_policy_revision"]);
    authorizeOrThrow(auth.ctx, "policy:draft");
    const patch = fields["patch"];
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new ManagementError("invalid_input", "patch must be a JSON object");
    }
    const current = options.policy?.();
    const expectedRevision = fields["expected_policy_revision"];
    if (expectedRevision !== undefined) {
      const expected = requireInteger(expectedRevision, "expected_policy_revision");
      if (current === undefined || current.version !== expected) {
        throw new ManagementError("precondition_changed", "policy revision changed");
      }
    }
    const patchObject = patch as Record<string, unknown>;
    const digest = managementRequestDigest({patch:patchObject,base:current?.digest??null,revision:current?.version??null});
    const created = options.drafts.create({
      merchantId: auth.ctx.merchantId,
      kind: "policy_override",
      payloadJson: JSON.stringify(patchObject),
      payloadDigest: digest,
      ...(current !== undefined ? { baseDigest: current.digest } : {}),
    });
    writeJson(res, 200, {
      draft_id: created.draftId,
      digest,
      reused: created.reused,
      base_digest: current?.digest ?? null,
    });
  }

  /**
   * POST /policy/form-drafts —— 常用规则表单（WP11）：表单友好字段 → 服务端映射
   * 为 policy schema 字段，走与 JSON patch 完全相同的草稿→确认提交流程。
   * schema 字段名只出现在服务端（页面壳不含策略内部字段名，隐私守卫不变）。
   */
  async function postPolicyFormDraft(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    authorizeOrThrow(auth.ctx, "policy:draft");
    const fields = objectFields(await readJsonBody(req), [
      "auto",
      "floor",
      "discount",
      "lead_days",
      "ttl_seconds",
      "human_review",
      "sku_rules",
    ]);
    const patch: Record<string, unknown> = {};
    if (fields["auto"] !== undefined) {
      if (fields["auto"] !== "on" && fields["auto"] !== "off") {
        throw new ManagementError("invalid_input", "auto must be on or off");
      }
      patch["auto_negotiate"] = fields["auto"] === "on";
    }
    if (fields["floor"] !== undefined) {
      patch["min_unit_price_private"] = requireNonNegativeNumber(fields["floor"], "floor");
    }
    if (fields["discount"] !== undefined) {
      const discount = requireNonNegativeNumber(fields["discount"], "discount");
      if (discount > 100) {
        throw new ManagementError("invalid_input", "discount must be between 0 and 100");
      }
      patch["max_auto_discount_percent"] = discount;
    }
    if (fields["lead_days"] !== undefined) {
      patch["delivery_lead_days"] = requirePositiveNumber(fields["lead_days"], "lead_days");
    }
    if (fields["ttl_seconds"] !== undefined) {
      patch["quote_ttl_seconds"] = requirePositiveInteger(fields["ttl_seconds"], "ttl_seconds");
    }
    if (fields["human_review"] !== undefined) {
      const triggers = requireStringArray(fields["human_review"], "human_review");
      for (const trigger of triggers) {
        if (!HUMAN_REVIEW_TRIGGERS.includes(trigger)) {
          throw new ManagementError(
            "invalid_input",
            `human_review trigger must be one of ${HUMAN_REVIEW_TRIGGERS.join(", ")}`,
          );
        }
      }
      patch["human_review_on"] = triggers;
    }
    if (fields["sku_rules"] !== undefined) {
      const rules = fields["sku_rules"];
      if (!Array.isArray(rules)) {
        throw new ManagementError("invalid_input", "sku_rules must be an array");
      }
      if (options.policyCurrent === undefined) {
        throw new ManagementError(
          "unavailable",
          "per-SKU rules require a readable current policy",
        );
      }
      const current = options.policyCurrent();
      const floors: Record<string, number> = { ...(current?.price_floors ?? {}) };
      const discounts: Record<string, number> = {
        ...(current?.sku_max_discount_percent ?? {}),
      };
      const seen = new Set<string>();
      for (const raw of rules) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          throw new ManagementError("invalid_input", "sku_rules entries must be objects");
        }
        const entry = raw as Record<string, unknown>;
        const sku = typeof entry["sku"] === "string" ? entry["sku"].trim() : "";
        if (sku === "" || sku.length > 128) {
          throw new ManagementError(
            "invalid_input",
            "sku_rules.sku must be a non-empty string (<=128)",
          );
        }
        if (seen.has(sku)) {
          throw new ManagementError("invalid_input", `duplicate SKU in sku_rules: ${sku}`);
        }
        seen.add(sku);
        let touched = false;
        if (entry["floor"] !== undefined) {
          touched = true;
          if (entry["floor"] === null) delete floors[sku];
          else floors[sku] = requireNonNegativeNumber(entry["floor"], `sku_rules.${sku}.floor`);
        }
        if (entry["discount"] !== undefined) {
          touched = true;
          if (entry["discount"] === null) delete discounts[sku];
          else {
            const discount = requireNonNegativeNumber(
              entry["discount"],
              `sku_rules.${sku}.discount`,
            );
            if (discount > 100) {
              throw new ManagementError(
                "invalid_input",
                `sku_rules.${sku}.discount must be 0-100`,
              );
            }
            discounts[sku] = discount;
          }
        }
        if (!touched) {
          throw new ManagementError(
            "invalid_input",
            `sku_rules.${sku} must include floor or discount`,
          );
        }
      }
      patch["price_floors"] = floors;
      patch["sku_max_discount_percent"] = discounts;
    }
    if (Object.keys(patch).length === 0) {
      throw new ManagementError("invalid_input", "form submitted no changes");
    }
    const current = options.policy?.();
    const digest = managementRequestDigest({patch,base:current?.digest??null,revision:current?.version??null});
    const created = options.drafts.create({
      merchantId: auth.ctx.merchantId,
      kind: "policy_override",
      payloadJson: JSON.stringify(patch),
      payloadDigest: digest,
      ...(current !== undefined ? { baseDigest: current.digest } : {}),
    });
    writeJson(res, 200, {
      draft_id: created.draftId,
      digest,
      reused: created.reused,
      base_digest: current?.digest ?? null,
      applied_keys: Object.keys(patch),
    });
  }

  /** POST /policy/drafts/{id}/commit —— 应用策略补丁；回执只含版本与摘要（红线 6）。 */
  async function postPolicyCommit(
    req: IncomingMessage,
    res: ServerResponse,
    draftId: string,
  ): Promise<void> {
    const auth = requireActor(req);
    assertWriteGuards(req, auth.sessionId);
    const body = await readJsonBody(req);
    const fields = objectFields(body, ["expected_draft_digest", "idempotency_key"]);
    authorizeOrThrow(auth.ctx, "policy:draft");
    const apply = options.policyApply;
    if (apply === undefined) {
      throw new ManagementError("unavailable", "policy apply is not configured");
    }
    const draft = options.drafts.getPayload(auth.ctx.merchantId, draftId);
    if (draft === undefined) {
      throw new ManagementError("not_found", `unknown draft: ${draftId}`);
    }
    if (draft.kind !== "policy_override") {
      throw new ManagementError("invalid_input", "draft is not a policy override");
    }
    const expectedDigest = requireString(fields["expected_draft_digest"], "expected_draft_digest");
    if (expectedDigest !== draft.payload_digest) {
      throw new ManagementError("precondition_changed", "draft digest does not match");
    }
    const idempotencyKey = requireString(fields["idempotency_key"], "idempotency_key");
    const requestDigest = managementRequestDigest({
      draft_id: draftId,
      expected_draft_digest: expectedDigest,
    });
    // 幂等探测先于草稿状态检查（同 UC20：重放不被「已提交」挡住）。
    const probed = operations.probe({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "policy.commit",
      idempotencyKey,
      requestDigest,
    });
    if (probed.kind === "replay") {
      writeJson(res, 200, probed.receipt);
      return;
    }
    if (probed.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    if (draft.status === "committed") {
      throw new ManagementError("conflict", "draft has already been committed");
    }
    // Replays return their original receipt above. Never let an old form
    // overwrite a newer conversational change to the same SKU map.
    if (draft.base_digest !== (options.policy?.()?.digest ?? null)) {
      throw new ManagementError("precondition_changed", "policy changed since draft creation");
    }
    const begun = operations.begin({
      merchantId: auth.ctx.merchantId,
      actorId: auth.ctx.actorId,
      commandType: "policy.commit",
      idempotencyKey,
      requestDigest,
    });
    if (begun.kind === "replay") {
      writeJson(res, 200, begun.receipt);
      return;
    }
    if (begun.kind === "conflict") {
      writeJson(
        res,
        409,
        errorBody("conflict", "idempotency key was already used with a different request"),
      );
      return;
    }
    let patch: Record<string, unknown>;
    try {
      patch = JSON.parse(draft.payload_json) as Record<string, unknown>;
    } catch {
      throw new ManagementError("invalid_input", "draft payload is corrupted");
    }
    try {
      const applied = await apply(patch);
      options.drafts.markCommitted(auth.ctx.merchantId, draftId);
      const receipt: OperationReceipt = {
        ...staticReceipt(begun.operationId, "policy.commit", "succeeded"),
        resource_ref: `policy:v${applied.version}`,
        result_revision: applied.version,
        completed_at: now().toISOString(),
      };
      operations.complete(begun.operationId, "succeeded", receipt);
      writeJson(res, 200, receipt);
      return;
    } catch (err) {
      // apply 是「校验 + 原子写」：校验失败未生效 → 释放占位可修正重试
      // （错误消息来自 runtime 校验层，不含策略数值本身）。
      operations.release(begun.operationId);
      respondError(
        res,
        new ManagementError("invalid_input", err instanceof Error ? err.message : String(err)),
      );
    }
  }

  // ── 认证与防护 ─────────────────────────────────────────────────────

  function requireActor(req: IncomingMessage): {
    sessionId: string;
    session: AdminSession;
    ctx: VerifiedActorContext;
  } {
    const sessionId = cookieValue(req, ADMIN_SESSION_COOKIE);
    const session = sessionId !== undefined ? options.sessions.getSession(sessionId) : undefined;
    if (sessionId === undefined || session === undefined) {
      throw new ManagementError("unauthorized", "management session required");
    }
    const ctx = createVerifiedActorContext({
      actorId: session.principal_id,
      merchantId: session.merchant_id,
      role: session.role,
      authMethod: "admin-session",
      generation: options.generation(),
      requestId: `mreq_${randomBytes(8).toString("hex")}`,
      expiresAt: session.expires_at,
    });
    return { sessionId, session, ctx };
  }

  /**
   * 适配层授权门（confirmations/pause/resume 在进入服务层之前先挡越权；
   * 服务层仍逐次复检——两层都要过，类型检查通过不算授权）。
   */
  function authorizeOrThrow(ctx: VerifiedActorContext, permission: MerchantPermission): void {
    const actor = assertVerifiedActor(ctx, now());
    if (!hasPermission(actor, permission)) {
      throw new ManagementError("forbidden", `missing permission: ${permission}`);
    }
    if (actor.merchantId !== options.merchantId) {
      throw new ManagementError("not_found", "resource does not belong to this merchant");
    }
  }

  function assertWriteGuards(req: IncomingMessage, sessionId: string): void {
    const presented = singleHeader(req, "x-csrf-token");
    if (!csrfValid(sessionId, presented)) {
      throw new ManagementError("forbidden", "missing or invalid CSRF token");
    }
    const origin = singleHeader(req, "origin");
    if (
      origin !== undefined &&
      options.allowedOrigins !== undefined &&
      !options.allowedOrigins.includes(origin)
    ) {
      throw new ManagementError("forbidden", "origin is not allowed for management writes");
    }
  }

  function csrfTokenFor(sessionId: string): string {
    return createHmac("sha256", csrfKey).update(sessionId).digest("base64url");
  }

  function csrfValid(sessionId: string, presented: string | undefined): boolean {
    if (presented === undefined || presented === "") return false;
    const expected = Buffer.from(csrfTokenFor(sessionId));
    const actual = Buffer.from(presented);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  // ── 输入与输出辅助 ─────────────────────────────────────────────────

  async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBytes) throw new BodyTooLarge();
      chunks.push(chunk as Buffer);
    }
    if (chunks.length === 0) {
      throw new ManagementError("invalid_input", "JSON body required");
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new ManagementError("invalid_input", "body must be valid JSON");
    }
  }

  function staticReceipt(
    operationId: string,
    commandType: string,
    status: OperationReceipt["status"],
  ): OperationReceipt {
    const stamp = now().toISOString();
    return {
      operation_id: operationId,
      command_type: commandType,
      status,
      resource_ref: null,
      result_revision: null,
      created_at: stamp,
      ...(status === "succeeded" || status === "failed"
        ? { completed_at: stamp }
        : { completed_at: null }),
      support_id: `sup_${operationId.slice(-8)}`,
    };
  }

  function toStorageStatus(status: OperationReceipt["status"]): "succeeded" | "failed" | "unknown" {
    if (status === "succeeded" || status === "failed") return status;
    return "unknown";
  }
}

// ── 模块级纯函数 ───────────────────────────────────────────────────────

function isKnownPath(rest: string): boolean {
  if (
    rest === "/session" ||
    rest === "/status" ||
    rest === "/products" ||
    rest === "/policy" ||
    rest === "/approvals" ||
    rest === "/confirmations" ||
    rest === "/service/pause" ||
    rest === "/service/resume" ||
    rest === "/products/edit-state" ||
    rest === "/products/import-drafts" ||
    rest === "/products/import-parse" ||
    rest === "/products/import-template" ||
    rest === "/policy/drafts" ||
    rest === "/onboarding"
  ) {
    return true;
  }
  return (
    /^\/approvals\/[^/]+(\/approve|\/reject)?$/.test(rest) ||
    /^\/operations\/[^/]+$/.test(rest) ||
    /^\/products\/import-drafts\/[^/]+\/commit$/.test(rest) ||
    /^\/policy\/drafts\/[^/]+\/commit$/.test(rest) ||
    /^\/onboarding\/([^/]+)\/(advance|cancel|consent-refused)$/.test(rest)
  );
}

function pageQuery(url: URL): PageQuery {
  const out: { cursor?: string; limit?: number } = {};
  const cursor = url.searchParams.get("cursor");
  if (cursor !== null && cursor !== "") out.cursor = cursor;
  const limitRaw = url.searchParams.get("limit");
  if (limitRaw !== null) {
    const limit = Number.parseInt(limitRaw, 10);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new ManagementError("invalid_input", "limit must be a positive integer");
    }
    out.limit = limit;
  }
  return out;
}

function pathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ManagementError("invalid_input", "invalid path encoding");
  }
}

function objectFields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new ManagementError("invalid_input", "body must be a JSON object");
  }
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!allowed.includes(key)) {
      throw new ManagementError("invalid_input", `unknown field: ${key}`);
    }
  }
  return body as Record<string, unknown>;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ManagementError("invalid_input", `${field} must be a non-empty string`);
  }
  return value;
}

function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ManagementError("invalid_input", `${field} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function sameAuthorizationGeneration(
  frozen: unknown,
  current: Readonly<Record<string, unknown>>,
): boolean {
  if (frozen === null || typeof frozen !== "object" || Array.isArray(frozen)) return false;
  const value = frozen as Record<string, unknown>;
  return (
    value["actor_id"] === current["actor_id"] &&
    value["actor_role"] === current["actor_role"] &&
    value["action"] === current["action"] &&
    value["authorization_generation"] === current["authorization_generation"]
  );
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, field);
}

function requireInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ManagementError("invalid_input", `${field} must be an integer`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  const integer = requireInteger(value, field);
  if (integer < 0) throw new ManagementError("invalid_input", `${field} must be non-negative`);
  return integer;
}

function requirePositiveInteger(value: unknown, field: string): number {
  const integer = requireInteger(value, field);
  if (integer < 1) throw new ManagementError("invalid_input", `${field} must be positive`);
  return integer;
}

/** 表单数值允许小数（元/百分比），但必须有限且非负（或正数，见下）。 */
function requireNonNegativeNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new ManagementError("invalid_input", `${field} must be a non-negative number`);
  }
  return value;
}

function requirePositiveNumber(value: unknown, field: string): number {
  const number = requireNonNegativeNumber(value, field);
  if (number === 0) throw new ManagementError("invalid_input", `${field} must be positive`);
  return number;
}

/** human_review_on 已知触发词（product-init/supervisor 初始化口径）。 */
const HUMAN_REVIEW_TRIGGERS = ["below_floor", "exceptional_warranty", "suspicious_content"];

function requireDecision(value: unknown): "approve" | "reject" {
  if (value !== "approve" && value !== "reject") {
    throw new ManagementError("invalid_input", "decision must be approve or reject");
  }
  return value;
}

function requireGrantAction(value: unknown): GrantAction {
  if (typeof value !== "string" || !GRANT_ACTIONS.includes(value as GrantAction)) {
    throw new ManagementError("invalid_input", "grant_action is invalid");
  }
  return value as GrantAction;
}

function requireGrantResourceType(value: unknown): GrantResourceType {
  if (value !== "merchant" && value !== "product") {
    throw new ManagementError("invalid_input", "resource_type must be merchant or product");
  }
  return value;
}

function requireGrantSelector(value: unknown): "merchant" | "all_products" | readonly string[] {
  if (value === "merchant" || value === "all_products") return value;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== "string")
  ) {
    throw new ManagementError("invalid_input", "resource_selector is invalid");
  }
  return value;
}

function requireStringArray(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== "string")
  ) {
    throw new ManagementError("invalid_input", `${field} must be a non-empty string array`);
  }
  return value;
}

function requirePublicAudience(value: unknown): "public" {
  if (value !== "public") {
    throw new ManagementError("invalid_input", "audience must be public");
  }
  return value;
}

function candidateIdFromPreparation(value: unknown): string {
  const prepared = requireObject(value, "prepared candidate");
  const candidate = requireObject(prepared["candidate"], "prepared candidate.candidate");
  return requireString(candidate["candidate_id"], "prepared candidate.candidate_id");
}

/**
 * 工作台规则页的安全投影：只回显**公开/可判定**的值与私有值的“是否已设置”，
 * 不返回底价金额。字段名用页面别名，避免把策略 schema 字段名带进页面壳。
 */
function policyWorkbenchSummary(policy: MerchantPolicy | undefined): Record<string, unknown> {
  if (policy === undefined) return {};
  return {
    auto_quote: policy.auto_negotiate !== false,
    global_floor_configured: policy.min_unit_price_private !== undefined,
    global_discount: policy.max_auto_discount_percent ?? null,
    lead_days: policy.delivery_lead_days ?? null,
    quote_ttl_seconds: policy.quote_ttl_seconds ?? null,
    human_review: policy.human_review_on ?? [],
    sku_discounts: policy.sku_max_discount_percent ?? {},
    sku_floors_configured: Object.keys(policy.price_floors ?? {}),
  };
}

function exactProductProjection(product: ExactMerchantProduct): Record<string, unknown> {
  if (product.currency_table_version !== WORKBENCH_CURRENCY_TABLE_VERSION) {
    throw new ManagementError(
      "unavailable",
      "exact product currency table version does not match Workbench v1",
    );
  }
  return {
    sku: product.sku,
    merchant_id: product.merchant_id,
    title: product.title,
    description: product.description,
    category: product.category,
    tags: product.tags,
    stock: product.stock,
    money: {
      currency: product.currency,
      amount_minor: product.price_minor,
      currency_table_version: product.currency_table_version,
    },
    authority_version: product.authority_version,
    delivery_attributes: product.delivery_attributes,
    handoff_destination: product.handoff_destination,
  };
}

function requireExactMoneyInput(value: unknown): ExactMoney {
  const record = requireObject(value, "money");
  if (record["currency_table_version"] !== WORKBENCH_CURRENCY_TABLE_VERSION) {
    throw new ManagementError(
      "invalid_input",
      `money.currency_table_version must be ${WORKBENCH_CURRENCY_TABLE_VERSION}`,
    );
  }
  return parseExactMoney(record, { requireOperatingSupport: true });
}

function cookieValue(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function errorBody(
  code: string,
  message: string,
  opts: { retryable?: boolean; supportId?: string } = {},
): Record<string, unknown> {
  return {
    code,
    message,
    retryable: opts.retryable ?? false,
    support_id: opts.supportId ?? `sup_${randomBytes(4).toString("hex")}`,
  };
}

function writeJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    ...extra,
  });
  res.end(JSON.stringify(body));
}

function writeWorkbenchProblem(
  res: ServerResponse,
  code: WorkbenchProblemCode,
  requestId: string,
  title: string,
  detail: string,
  details?: Readonly<Record<string, unknown>>,
): void {
  const body = createWorkbenchProblem(code, {
    title,
    detail,
    requestId,
    ...(details !== undefined ? { details } : {}),
  });
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(body.status, {
    "content-type": "application/problem+json; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    "x-request-id": requestId,
  });
  res.end(JSON.stringify(body));
}

/**
 * WorkBuddy 访问配置路由的统一出口：成功只回脱敏摘要，失败按自有码翻译成
 * Workbench problem（不反射远端原文、不含分享码或带码 URL）。
 */
async function runAccessRoute(
  res: ServerResponse,
  requestId: string,
  run: () => Promise<CatalogAccessSummary>,
): Promise<void> {
  try {
    const access = await run();
    writeJson(res, 200, { access }, { "x-request-id": requestId });
  } catch (error) {
    const rawCode = (error as { code?: unknown } | null)?.code;
    const code = typeof rawCode === "string" ? rawCode : "";
    const mapping: Record<string, WorkbenchProblemCode> = {
      ACCESS_VERSION_CONFLICT: "VERSION_CONFLICT",
      ACCESS_REJECTED: "VALIDATION_ERROR",
      ACCESS_NOT_CONFIGURED: "VALIDATION_ERROR",
      ACCESS_NOT_FOUND: "RESOURCE_NOT_FOUND",
      ACCESS_UNAVAILABLE: "DEPENDENCY_UNAVAILABLE",
      ACCESS_MODE_UNCERTAIN: "DEPENDENCY_UNAVAILABLE",
      ACCESS_STATE_UNAVAILABLE: "DEPENDENCY_UNAVAILABLE",
      STATE_INVALID: "VALIDATION_ERROR",
      MALFORMED_URL: "VALIDATION_ERROR",
      NOT_HTTPS: "VALIDATION_ERROR",
      USERINFO: "VALIDATION_ERROR",
      FRAGMENT: "VALIDATION_ERROR",
      INVALID_PORT: "VALIDATION_ERROR",
      MISSING_SHARECODE: "VALIDATION_ERROR",
      DUPLICATE_SHARECODE: "VALIDATION_ERROR",
      EMPTY_SHARECODE: "VALIDATION_ERROR",
      SHARECODE_TOO_LONG: "VALIDATION_ERROR",
      ORIGIN_MISMATCH: "VALIDATION_ERROR",
    };
    writeWorkbenchProblem(
      res,
      mapping[code] ?? "DEPENDENCY_UNAVAILABLE",
      requestId,
      "访问配置未完成",
      error instanceof Error && error.message.trim() !== "" ? error.message : "访问配置未完成",
    );
  }
}

function respondWorkbenchError(res: ServerResponse, error: unknown, requestId: string): void {
  const domain = domainErrorStatus(error);
  if (domain !== undefined) {
    const code: WorkbenchProblemCode =
      domain.status === 404
        ? "RESOURCE_NOT_FOUND"
        : domain.status === 409
          ? "VERSION_CONFLICT"
          : domain.status === 403
            ? "PERMISSION_REVOKED"
            : "VALIDATION_ERROR";
    writeWorkbenchProblem(
      res,
      code,
      requestId,
      "经营请求未完成",
      error instanceof Error ? error.message : "经营请求未完成",
    );
    return;
  }
  if (error instanceof OperationsJobsError) {
    const mapping: Readonly<Record<OperationsJobsError["code"], WorkbenchProblemCode>> = {
      validation: "VALIDATION_ERROR",
      not_found: "RESOURCE_NOT_FOUND",
      conflict: "VERSION_CONFLICT",
      version_conflict: "VERSION_CONFLICT",
      invalid_transition: "VERSION_CONFLICT",
      budget_exhausted: "RATE_LIMITED",
      idempotency_conflict: "IDEMPOTENCY_KEY_REUSED",
    };
    writeWorkbenchProblem(res, mapping[error.code], requestId, "经营任务请求未完成", error.message);
    return;
  }
  if (error instanceof LearningError) {
    const mapping: Readonly<Record<LearningError["code"], WorkbenchProblemCode>> = {
      validation: "VALIDATION_ERROR",
      sensitive_content: "VALIDATION_ERROR",
      unsupported_capability: "VALIDATION_ERROR",
      access_denied: "PERMISSION_REVOKED",
      not_found: "RESOURCE_NOT_FOUND",
      version_conflict: "VERSION_CONFLICT",
      idempotency_conflict: "IDEMPOTENCY_KEY_REUSED",
      schema_unavailable: "DEPENDENCY_UNAVAILABLE",
    };
    writeWorkbenchProblem(res, mapping[error.code], requestId, "学习请求未完成", error.message);
    return;
  }
  if (error instanceof WorkbenchEventProjectionError) {
    writeWorkbenchProblem(res, "VALIDATION_ERROR", requestId, "事件游标无效", error.message);
    return;
  }
  if (error instanceof WorkbenchMoneyError) {
    writeWorkbenchProblem(
      res,
      error.code === "MONEY_RANGE_EXCEEDED" || error.code === "MONEY_PRECISION_UNRECOVERABLE"
        ? error.code
        : "VALIDATION_ERROR",
      requestId,
      "金额请求未完成",
      error.message,
    );
    return;
  }
  if (error instanceof MerchantWorkbenchError) {
    const code: WorkbenchProblemCode =
      error.kind === "not_found"
        ? "RESOURCE_NOT_FOUND"
        : error.kind === "validation"
          ? "VALIDATION_ERROR"
          : error.kind === "auth"
            ? "PERMISSION_REVOKED"
            : "DEPENDENCY_UNAVAILABLE";
    writeWorkbenchProblem(res, code, requestId, "磋商请求未完成", error.message);
    return;
  }
  if (error instanceof MerchantPromotionError) {
    const code: WorkbenchProblemCode =
      error.code === "clock_skew"
        ? "RUNTIME_PAUSED"
        : error.code === "not_found"
          ? "RESOURCE_NOT_FOUND"
          : error.code === "version_conflict"
            ? "VERSION_CONFLICT"
            : "VALIDATION_ERROR";
    writeWorkbenchProblem(res, code, requestId, "促销请求未完成", error.message);
    return;
  }
  if (error instanceof MerchantGrantError) {
    const code: WorkbenchProblemCode =
      error.code === "not_found"
        ? "RESOURCE_NOT_FOUND"
        : error.code === "invalid_input"
          ? "VALIDATION_ERROR"
          : "PERMISSION_REVOKED";
    writeWorkbenchProblem(res, code, requestId, "授权未通过", error.message);
    return;
  }
  if (error instanceof MerchantFeedError) {
    const code: WorkbenchProblemCode =
      error.code === "not_found"
        ? "RESOURCE_NOT_FOUND"
        : error.code === "version_conflict"
          ? "VERSION_CONFLICT"
          : "VALIDATION_ERROR";
    writeWorkbenchProblem(res, code, requestId, "广播请求未完成", error.message);
    return;
  }
  if (error instanceof WorkbenchConfirmationError) {
    const mapping: Record<WorkbenchConfirmationError["code"], WorkbenchProblemCode> = {
      invalid_registration: "CONFIRMATION_INVALID",
      confirmation_not_found: "RESOURCE_NOT_FOUND",
      confirmation_expired: "CONFIRMATION_EXPIRED",
      confirmation_consumed: "CONFIRMATION_INVALID",
      confirmation_binding_mismatch: "CONFIRMATION_INVALID",
      credential_unavailable: "CONFIRMATION_CHANNEL_UNAVAILABLE",
      assertion_invalid: "CONFIRMATION_INVALID",
    };
    writeWorkbenchProblem(res, mapping[error.code], requestId, "可信确认未完成", error.message);
    return;
  }
  if (error instanceof ActorContextError) {
    if (error.code === "expired_context") {
      writeWorkbenchProblem(
        res,
        "UNAUTHENTICATED",
        requestId,
        "需要重新登录",
        "管理会话或主体上下文已经过期。",
      );
      return;
    }
    writeWorkbenchProblem(
      res,
      "INTERNAL_ERROR",
      requestId,
      "主体校验失败",
      "主体上下文完整性校验失败。",
    );
    return;
  }
  if (error instanceof ManagementError) {
    const mapping: Readonly<Record<string, WorkbenchProblemCode>> = {
      unauthorized: "UNAUTHENTICATED",
      forbidden: "PERMISSION_REVOKED",
      not_found: "RESOURCE_NOT_FOUND",
      conflict: "VERSION_CONFLICT",
      precondition_changed: "VERSION_CONFLICT",
      invalid_input: "VALIDATION_ERROR",
      rate_limited: "RATE_LIMITED",
      unavailable: "DEPENDENCY_UNAVAILABLE",
      tool_binding_unavailable: "DEPENDENCY_UNAVAILABLE",
      update_required: "VERSION_CONFLICT",
    };
    // 写门令牌失效只回 403 不回日志时无法凭请求号排查；这里记一行，不含令牌/会话值。
    if (error.code === "forbidden" && error.message === "missing or invalid CSRF token") {
      process.stderr.write(`[merchant-management] CSRF 校验失败 request_id=${requestId}\n`);
    }
    writeWorkbenchProblem(
      res,
      mapping[error.code] ?? "INTERNAL_ERROR",
      requestId,
      "请求未完成",
      error.message,
      { support_id: error.supportId },
    );
    return;
  }
  process.stderr.write(
    `[merchant-management] Workbench 未预期异常：${error instanceof Error ? error.message : String(error)}\n`,
  );
  writeWorkbenchProblem(
    res,
    "INTERNAL_ERROR",
    requestId,
    "内部错误",
    "请求未完成，请使用请求编号联系支持。",
  );
}

function domainErrorStatus(err: unknown): { status: number; code: "invalid_input" | "not_found" | "conflict" | "forbidden" } | undefined {
  if (err instanceof OrderFactError) {
    if (err.code === "not_found") return { status: 404, code: "not_found" };
    if (err.code === "identity_conflict") return { status: 409, code: "conflict" };
    return { status: 400, code: "invalid_input" };
  }
  if (err instanceof OperatingPlanError) {
    if (err.code === "not_found") return { status: 404, code: "not_found" };
    if (err.code === "authorization_revoked") return { status: 403, code: "forbidden" };
    if (err.code === "validation" || err.code === "invalid_interval") {
      return { status: 400, code: "invalid_input" };
    }
    return { status: 409, code: "conflict" };
  }
  if (err instanceof OpportunityError) {
    if (err.code === "not_found") return { status: 404, code: "not_found" };
    if (err.code === "validation") return { status: 400, code: "invalid_input" };
    return { status: 409, code: "conflict" };
  }
  if (err instanceof ProposalError) {
    if (err.code === "not_found") return { status: 404, code: "not_found" };
    if (err.code === "validation") return { status: 400, code: "invalid_input" };
    return { status: 409, code: "conflict" };
  }
  if (err instanceof FollowUpError) {
    if (err.code === "validation") return { status: 400, code: "invalid_input" };
    return { status: 409, code: "conflict" };
  }
  return undefined;
}

function respondError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err instanceof ActorContextError) {
    if (err.code === "expired_context") {
      writeJson(res, 401, errorBody("unauthorized", "management session or actor context expired"));
      return;
    }
    process.stderr.write(`[merchant-management] 主体上下文完整性异常：${err.message}\n`);
    writeJson(res, 503, errorBody("unavailable", "actor context integrity failure"));
    return;
  }
  const domain = domainErrorStatus(err);
  if (domain !== undefined) {
    writeJson(res, domain.status, errorBody(domain.code, err instanceof Error ? err.message : "domain error"));
    return;
  }
  if (err instanceof ManagementError) {
    writeJson(
      res,
      MANAGEMENT_ERROR_STATUS[err.code],
      errorBody(err.code, err.message, { retryable: err.retryable, supportId: err.supportId }),
    );
    return;
  }
  process.stderr.write(
    `[merchant-management] 未预期异常：${err instanceof Error ? err.message : String(err)}\n`,
  );
  writeJson(res, 503, errorBody("unavailable", "internal error"));
}
