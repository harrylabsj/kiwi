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
 * 商家 Runtime 装配（CLI 与云端入口共用）。
 *
 * 从 `kiwi merchant mcp serve` 抽出：装配 = OAuth/令牌认证 + 审批候选 +
 * 账本/幂等 + 商品源 + 策略 + 询报价子服务 + 管理面 + MCP 工具面，产出
 * `MerchantMcpServerOptions`（挂载方式由调用方决定：CLI 自己 listen，云端把
 * handler 挂进单端口路由，设计 §8.2）。
 *
 * 行为与 CLI 原路径一致，只是把"进程退出码"改为抛出 MerchantAssemblyError，
 * 由调用方决定是退出还是拒绝启动。装配不监听端口、不注册目录、不启动对话。
 */

import { createHash, randomUUID } from "node:crypto";
import { closeDatabase, createCleanup } from "../lifecycle/close.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isLoopbackHost } from "../a2a/client/url-policy.js";
import { ensurePathsForDir, openAgentDatabase } from "../agent/agent-db.js";
import { WriteApprovalCandidateStore } from "../agent/merchant/action-candidate.js";
import { ProfileCredentialBroker } from "../agent/merchant/credential-broker.js";
import { FakeMerchantClient, fakeMerchantProduct } from "../agent/merchant/fake-merchant-client.js";
import { DefaultMerchantIntelligenceBackend } from "../agent/merchant/intelligence/default-backend.js";
import { HttpMerchantClient } from "../agent/merchant/merchant-client.js";
import type { MerchantClient } from "../agent/merchant/types.js";
import { createReceptionMemoryWriter, type ReceptionMemoryWriter } from "../merchant-core/customer-memory/reception-writer.js";
import { CustomerDataMaintenance } from "../merchant-core/customer-memory/maintenance.js";
import { CustomerDeliveryRepository } from "../merchant-core/customer-delivery/repository.js";
import { createRecoveryGatewayVerifierFromEnv } from "../merchant-core/learning/recovery-gateway.js";
import { MemoryStore } from "../agent/memory/store.js";
import { PrivateVault } from "../agent/memory/vault.js";
import { MerchantOAuthVerifier } from "../auth/merchant-authorization.js";
import { GOVERNANCE_FLAGS_DEFAULT, loadGovernanceFeatureFlagsFromEnv } from "../merchant-core/context-governance/feature-flags.js";
import {
  initializeGovernanceRuntime,
  type GovernanceRuntime,
  type GovernanceRuntimeEvent,
} from "../merchant-core/ownership/runtime.js";
import { MerchantOAuthServer, MerchantOAuthStore } from "../auth/merchant-oauth.js";
import { MerchantAdminSessions } from "../auth/merchant-sessions.js";
import { OnboardingStore } from "../cloud/onboarding/store.js";
import { rfqAdminSurface } from "../merchant-admin/rfq-page.js";
import { merchantAdminSurface } from "../merchant-admin/pending-page.js";
import { MerchantOperationStore } from "../merchant-core/operations.js";
import { loadReceptionConfig } from "../a2a/reception/config.js";
import { probeReceptionModel } from "../a2a/reception/probe.js";
import { NegotiationApprovalStore } from "../a2a/server/negotiation-approvals.js";
import { SqliteDailyBudgetStore } from "../merchant/ai-runtime/sqlite-budget-store.js";
import { createNegotiationOps } from "../merchant/negotiation-ops.js";
import type { ReceptionOpsView } from "./merchant-ops-server.js";
import { MerchantPolicyRuntime } from "../merchant-core/policy-runtime.js";
import { RfqArtifactStore, ensureArtifactRoot } from "../merchant-core/rfq/artifacts.js";
import { MerchantClientCommerceDataSource } from "../merchant-core/rfq/data-source-adapter.js";
import { rfqPolicyConfigFromMerchantPolicy } from "../merchant-core/rfq/policy.js";
import { RfqReleaseCoordinator } from "../merchant-core/rfq/release-coordinator.js";
import { RfqRepository } from "../merchant-core/rfq/repository.js";
import { MerchantRfqService } from "../merchant-core/rfq/service.js";
import { MerchantCoreService } from "../merchant-core/service.js";
import type { CommandExecutor } from "../merchant-core/executor.js";
import { SERVICE_CONTROL_TOOLS } from "../merchant/service-control-executors.js";
import { createExactProductExecutors } from "../merchant/exact-product-executors.js";
import { createInventoryExecutors } from "../merchant/inventory-executors.js";
import { createListingExecutors } from "../merchant/listing-executors.js";
import { createNegotiationObserver } from "../merchant/negotiation-observer.js";
import { createOperationsReportBuilder } from "../merchant/operations-report.js";
import { MerchantConversationManager } from "./merchant-conversation.js";
import { decimalMajorToMinor } from "../merchant/application/money.js";
import { BULK_SCOPES, AUTO_QUOTE_SCOPE, ACTIVITY_MANAGE_SCOPE, ACTIVITY_RECORD_SCOPE, ACTIVITY_READ_SCOPE, EXCEL_PUBLISH_SCOPE, PRODUCT_EDIT_SCOPE, PRODUCT_RENEW_SCOPE, LISTING_SCOPE, LEGACY_COUNTER_SCOPE, COUNTER_REVIEW_SCOPE, CHANNEL_READ_SCOPE, DISPLAY_SCOPE, PROMOTION_DRAFT_SCOPE, TRIAL_SCOPE, INQUIRY_SCOPE, RECEPTION_SCOPE, QUOTE_TERMS_SCOPE, QUESTIONS_SCOPE, RESPONSES_SCOPE, PRICING_SCOPES, merchantOAuthScopes } from "../auth/merchant-scopes.js";
import { createReadAuditLog } from "./read-audit.js";
import {
  assertMerchantMcpAuthPolicy,
  CompositeMerchantMcpVerifier,
  PairedCredentialVerifier,
  resolveMerchantMcpVerifier,
  WorkBuddyHeaderAuthVerifier,
} from "./merchant-auth.js";
import type { MerchantMcpAuthVerifier } from "./merchant-auth.js";
import { buildRfqPresentationResources } from "./merchant-rfq-resources.js";
import { buildRfqMcpTools } from "./merchant-rfq-tools.js";
import { buildMerchantPresentationResources } from "./merchant-resources.js";
import type { MerchantMcpServerOptions } from "./merchant-server.js";
import type { AgentProfile, MerchantPolicy } from "../config/profile.js";
import { PRODUCT_VERSION } from "../product-cli.js";
import { createMerchantManagementApiHandler } from "../http/merchant-management/api.js";
import { MerchantImportDraftStore } from "../http/merchant-management/draft-store.js";
import { MerchantManagementOperationStore } from "../http/merchant-management/operation-store.js";
import { MutableServiceState } from "../http/merchant-management/service-state.js";
import { openMerchantOperationsFacade } from "../merchant-core/ops/facade.js";
import { ManualSupportError, ManualSupportService } from "../merchant-core/support/manual-service.js";
import { MerchantOperationsSurface } from "../merchant-core/ops/surface.js";
import { ManagementError } from "../merchant/application/service.js";
import { isFakeProvider } from "../config/provider-kind.js";

/** 装配失败：code 稳定可判，message 面向操作者。 */
export class MerchantAssemblyError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MerchantAssemblyError";
    this.code = code;
  }
}

import { workBuddyGate, type WorkBuddyPolicy } from "../auth/workbuddy-owner.js";
export interface MerchantRuntimeAssemblyOptions {
  workBuddyOwner?:WorkBuddyPolicy;
  recoveryVerifier?: import("../merchant-core/learning/service.js").LearningServiceOptions["recoveryVerifier"];
  profile: AgentProfile;
  /** 商家数据根目录（显式传入；本函数不推导路径）。 */
  dataDir: string;
  /** 监听地址：仅用于认证策略判定（loopback 与公网判据不同）。 */
  host: string;
  /** 监听端口：仅用于 loopback 形态的 OAuth issuer 推导。 */
  port: number;
  /** MCP 端点路径（同时决定 OAuth resource）。 */
  mcpPath: string;
  /**
   * 控制面（Catalog）当前是否可达。缺省 false——"不知道"不等于"正常"，
   * 管理入口据此要求商家先对账（M4 §5.4）。
   */
  catalogReachable?: boolean;
  /** 商家面认证模式：oauth（自建授权服务器）或 token（静态 Bearer，过渡）。 */
  authMode: "oauth" | "token";
  /** oauth 模式的 issuer（生产 https 公网地址；缺省按 loopback 推导）。 */
  issuer?: string;
  /** token 模式承载令牌的环境变量名。 */
  tokenEnv?: string;
  /** 日志出口（缺省 stderr）。 */
  log?: (line: string) => void;
  /** Extra Workbench executors fixed at startup. */
  extraExecutors?: CommandExecutor[];
  /** Require committed Workbench WebAuthn decisions for product writes. */
  requireCommittedProductDecisions?: boolean;
  onGrantRotation?:(previous:string,current:string)=>void;
  excelPublish?: boolean;
  buyerQuestions?:boolean;
  quoteTerms?:boolean;
  autoQuote?:boolean;
  productRenewal?:boolean;
  channelRead?: boolean;
  storeNames?: boolean;
  promotionDrafts?: boolean;
  buyerTrial?: boolean;
  publicInquiry?: boolean;
  receptionControl?: boolean;
  counterReview?: boolean;
  storeActivity?: boolean;
  manageActivity?:boolean;
  storeRecords?: boolean;
  /** 裸登录成功后的落点（云工作台 /merchant/；缺省独立 MCP 的 /admin/pending）。 */
  adminDefaultNext?: string;
  /** 待批准页的返回入口（云工作台传；独立 MCP 不传）。 */
  adminPendingBackLink?: { href: string; label: string };
  /**
   * 是否由本装配初始化 TOP1-3 治理运行时。cloud bootstrap 已经在自己的
   * state.sqlite 装配处初始化，应传 false 避免双运行时；独立 MCP 默认 true。
   */
  initializeGovernance?: boolean;
}

export interface MerchantRuntimeAssembly {
  readPending: WriteApprovalCandidateStore["readPending"];
  /** 交给 startMerchantMcpServer / createMerchantHttpHandler 的装配结果。 */
  serverOptions: MerchantMcpServerOptions;
  service: MerchantCoreService;
  /** 恢复的待批准写命令数量（启动日志用）。 */
  recovered: { recovered: number };
  authMode: "oauth" | "token";
  /** 认证模式的人类可读标签（不含凭据）。 */
  authLabel: string;
  /** 运行中生效策略的版本与摘要（就绪检查用；不含策略内容）。 */
  policy: () => { version: number; digest: string };
  /** 当前完整生效策略（仅管理面用于 per-SKU 表单合并；不进入公开响应）。 */
  currentPolicy: () => MerchantPolicy | undefined;
  pricingRuntime: Pick<MerchantPolicyRuntime,"reviewedSnapshot"|"applyReviewed"|"matchesFloorReceipt">;
  /** Internal only: current private floor converted exactly for quote eligibility. */
  privateFloorMinor: (sku: string, currency: string) => string | undefined;
  merchantOperations: MerchantOperationsSurface | undefined;
  /** 规则任务服务（调度器用；仅治理所有权持有者且已装配时存在）。 */
  operationsJobs: import("../merchant-core/operations-jobs/service.js").OperationsJobsService | undefined;
  governance: Parameters<typeof createMerchantManagementApiHandler>[0]["governance"];
  customerDeliveries: CustomerDeliveryRepository;
  dataMaintenance?: CustomerDataMaintenance;
  /** 逐次核验治理所有权（未初始化/未持有时 undefined）。 */
  assertGovernanceOwner: (() => void) | undefined;
  /** 仅本地工作台显式调用；客服事务使用治理租约所在的同一个连接。 */
  openManualSupportPreview(): ManualSupportService;
  proposeReceptionMemory: ReceptionMemoryWriter | undefined;
  /** 关闭装配持有的数据库连接（不涉及 http server）。 */
  close: () => Promise<void>;
}

/** 读能力探测落盘记录的 listing_pause（F08 接线；记录缺失/损坏 → undefined 不判定）。 */
function probeCapabilitiesListingPause(dataDir: string): boolean | undefined {
  try {
    const probe = JSON.parse(readFileSync(path.join(dataDir, "capability-probe.json"), "utf8")) as {
      capabilities?: { listing_pause?: boolean };
    };
    return probe.capabilities?.listing_pause;
  } catch {
    return undefined;
  }
}

export async function assembleMerchantRuntime(
  options: MerchantRuntimeAssemblyOptions,
): Promise<MerchantRuntimeAssembly> {
  const profile = options.profile;
  const host = options.host;
  const port = options.port;
  const mcpPath = options.mcpPath;
  const authMode = options.authMode;
  const workbuddyHeaderMode = !!options.workBuddyOwner || profile.merchant_mcp?.workbuddy_header === true || options.excelPublish === true || options.storeRecords === true;
  const conversationEnabled = profile.merchant_mcp?.conversation === true;
  if (
    (workbuddyHeaderMode || conversationEnabled) &&
    (authMode !== "oauth" || profile.merchant_mcp?.auth_mode === "token")
  ) {
    throw new MerchantAssemblyError(
      "WORKBUDDY_OAUTH_REQUIRED",
      "merchant_mcp.workbuddy_header/conversation 需要 auth_mode=oauth：" +
        "入口认证变体与商家会话都必须由原 OAuth token 校验主体/scope/撤销",
    );
  }
  const log =
    options.log ??
    ((line: string): void => {
      process.stderr.write(line);
    });

  // 认证模式（V2）：oauth = 自建 OAuth 2.1 授权服务器（正式）；
  // token = V1 静态 Bearer（过渡）。fail-closed 判定见下。
  let oauth: MerchantOAuthServer | undefined;
  let oauthDb: DatabaseSync | undefined;
  let oauthStore: MerchantOAuthStore | undefined;
  let verifier: MerchantMcpAuthVerifier | undefined;
  // 会话与一次性确认凭证的存储**与认证模式无关**：写操作确认页（/admin/*）
  // 在两种模式下都挂载——网关路由形态要求实例接受静态内部令牌（token 模式），
  // 而商家仍必须能批准写候选，否则 prepare_* 只能等到期。
  {
    // 数据目录可能尚未创建（例如从未跑过 admin-passwd）：先建 0700，再预建库文件。
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
    const oauthDbPath = path.join(options.dataDir, "oauth.sqlite");
    // 审查 P2：先以 0600 预建空文件再打开，消除「库已建、chmod 未执行」的
    // 短暂默认权限窗口。
    if (!existsSync(oauthDbPath)) {
      writeFileSync(oauthDbPath, "", { mode: 0o600 });
    }
    oauthDb = new DatabaseSync(oauthDbPath);
    chmodSync(oauthDbPath, 0o600);
    oauthStore = new MerchantOAuthStore({ db: oauthDb, workBuddyOrigin:options.workBuddyOwner?.origin, onGrantRotation:options.onGrantRotation });
  }
  if (authMode === "oauth") {
    // issuer：public_url（生产 https）优先；loopback 开发推导为 http://127.0.0.1:<port>。
    const issuer =
      options.issuer ?? (isLoopbackHost(host) ? `http://127.0.0.1:${port}` : undefined);
    if (issuer === undefined) {
      throw new MerchantAssemblyError(
        "OAUTH_ISSUER_REQUIRED",
        "merchant_mcp.auth_mode=oauth 且监听非 loopback 地址时必须配置 merchant_mcp.public_url（https）作为 OAuth issuer",
      );
    }
    // 授权码/token/客户端注册同样落 oauth.sqlite（上面已按 0600 打开）。
    // owner_scope 必须由实例 profile 显式启用；缺省不进入白名单、不广告。
    const ownerScopeEnabled = profile.merchant_mcp?.owner_scope === true;
    oauth = new MerchantOAuthServer({
      store: oauthStore,
      issuer,
      resource: `${issuer}${mcpPath}`,
      connectorSource: "kiwi-merchant",
      merchantName: profile.name ?? profile.owner_id,
      merchantId: profile.owner_id,
      scopes: [...merchantOAuthScopes(ownerScopeEnabled), ...(options.excelPublish ? [EXCEL_PUBLISH_SCOPE,PRODUCT_EDIT_SCOPE,LISTING_SCOPE,...PRICING_SCOPES,...BULK_SCOPES] : []),
        ...(options.buyerQuestions?[QUESTIONS_SCOPE,RESPONSES_SCOPE]:[]),
        ...(options.quoteTerms?[QUOTE_TERMS_SCOPE]:[]),
        ...(options.autoQuote?[AUTO_QUOTE_SCOPE]:[]),
        ...(options.productRenewal?[PRODUCT_RENEW_SCOPE]:[]),
        ...(options.channelRead?[CHANNEL_READ_SCOPE]:[]),
        ...(options.storeNames ? [DISPLAY_SCOPE] : []),
        ...(options.promotionDrafts && options.storeActivity ? [PROMOTION_DRAFT_SCOPE] : []),
        ...(options.buyerTrial ? [TRIAL_SCOPE] : []),
        ...(options.publicInquiry?[INQUIRY_SCOPE]:[]),
        ...(options.receptionControl?[RECEPTION_SCOPE]:[]),
        ...(options.counterReview?[COUNTER_REVIEW_SCOPE,LEGACY_COUNTER_SCOPE]:[]),
        ...(options.storeActivity ? [ACTIVITY_READ_SCOPE] : []),
        ...(options.manageActivity&&options.storeActivity?[ACTIVITY_MANAGE_SCOPE]:[]),
        ...(options.storeRecords ? [ACTIVITY_RECORD_SCOPE] : [])],
      // 与网关一致：同一连接器/商家/scope 在有效期内不再重复确认。
      rememberConsent: true,
    });
    if (ownerScopeEnabled) {
      log("ℹ️ [kiwi] merchant_mcp.owner_scope 已启用：仅 owner 管理会话可申请 merchant:owner（金额读取）");
    }
    const oauthVerifier = new MerchantOAuthVerifier({
      store: oauthStore,
      expectedMerchantId: profile.owner_id,
    });
    if (workbuddyHeaderMode) {
      // 显式 opt-in：只认 X-Kiwi-Authorization，忽略平台注入的标准 Authorization；
      // 内部仍是同一个 OAuth 校验器（token/owner scope/revocation 语义不变）。
      verifier = new WorkBuddyHeaderAuthVerifier(oauthVerifier);
      log(
        "ℹ️ [kiwi] merchant_mcp.workbuddy_header 已启用：/mcp 只接受 " +
          "X-Kiwi-Authorization: Bearer <OAuth access token>；忽略标准 Authorization，不回退\n",
      );
    } else {
      verifier = oauthVerifier;
    }
  } else {
    verifier = resolveMerchantMcpVerifier(options.tokenEnv);
    // token 模式（含网关路由形态：实例只接受网关的静态内部令牌）下，写操作
    // 确认页同样挂载，商家在 /admin/pending 批准候选。
    log(
      "ℹ️ [kiwi] merchant_mcp.auth_mode=token：/mcp 使用静态内部令牌认证" +
        "（网关路由形态的推荐配置）；写操作确认页仍挂载在 /admin/*，\n" +
        "  需先 `kiwi merchant mcp admin-passwd` 设置管理员口令。\n",
    );
  }
  let authWarning: string | undefined;
  try {
    // 策略按**静态 / OAuth** 校验器判定：组合校验器恒存在，若拿它判定会让
    // 「非 loopback 且未配置任何凭据」的实例误判为已受保护而启动。
    authWarning = assertMerchantMcpAuthPolicy(host, verifier);
  } catch (err) {
    throw new MerchantAssemblyError(
      "A2A_AUTH_POLICY",
      err instanceof Error ? err.message : String(err),
    );
  }
  if (authWarning !== undefined) log(`${authWarning}\n`);

  // 配对凭据（§8.4 第二期，最小授权）：由本实例签发、网关持有；与静态令牌
  // 并存，任一通过即放行。商家重配对即轮换，`unpair` 即吊销。
  // WorkBuddy 专用头模式不得回退到标准 Authorization/配对凭据，否则平台注入
  // 的标准头可能绕过“只认专用头”的约束；该模式下不挂配对校验器。
  if (!workbuddyHeaderMode) {
    verifier = new CompositeMerchantMcpVerifier([
      ...(verifier !== undefined ? [verifier] : []),
      new PairedCredentialVerifier(options.dataDir),
    ]);
  }

  // 依赖装配与 chat kernel 同一套：agent data dir + state.sqlite + 审批候选 store。
  // 审批候选与对话内核共享同一 DB——MCP 生成的 draft 候选在内核侧 /pending 可见。
  const paths = ensurePathsForDir(options.dataDir);
  // 店主经营 `/ops`（loopback-only）：token 未配置时完全不监听，避免 owner
  // 数据面在无凭据时存在。端口非法时回退缺省（仍只绑 127.0.0.1）。
  const opsToken = String(process.env.KIWI_MERCHANT_OPS_TOKEN ?? "").trim();
  const opsPreviousToken = String(process.env.KIWI_MERCHANT_OPS_TOKEN_PREVIOUS ?? "").trim();
  const opsPortRaw = String(process.env.KIWI_MERCHANT_OPS_PORT ?? "").trim();
  const opsPort = /^[0-9]+$/.test(opsPortRaw) ? Number(opsPortRaw) : undefined;
  const negotiationOps =
    opsToken === ""
      ? undefined
      : createNegotiationOps({
          ledgerDir: path.join(paths.dir, "a2a"),
          approvals: NegotiationApprovalStore.forDataDir(options.dataDir),
          merchantId: profile.owner_id,
          version: PRODUCT_VERSION,
        });
  const db = openAgentDatabase(paths.db);
  const now = () => new Date().toISOString();
  // TOP1-3 治理运行时：独立 `merchant runtime start`（Veyquo 等）不经
  // cloud bootstrap，必须在商家装配处注册三个模块账本；feature flags 任一
  // 开启时由本进程 CAS 获取实例所有权（a2a 只读技能/记忆）。
  let governanceRuntime: GovernanceRuntime | undefined;
  let governanceFlags = GOVERNANCE_FLAGS_DEFAULT;
  try {
    if (
      options.initializeGovernance !== false &&
      process.env.KIWI_GOVERNANCE_DISABLE_INIT !== "1"
    ) {
      governanceFlags = loadGovernanceFeatureFlagsFromEnv(process.env);
      governanceRuntime = initializeGovernanceRuntime({
        db,
        merchantId: profile.owner_id,
        flags: governanceFlags,
        ownerId: `governance_${randomUUID()}`,
        onEvent: (event: GovernanceRuntimeEvent) =>
          log(`[kiwi] governance: ${JSON.stringify(event)}\n`),
      });
    }
  } catch (err) {
    throw new MerchantAssemblyError(
      "GOVERNANCE_INIT_FAILED",
      err instanceof Error ? err.message : String(err),
    );
  }
  // P0a 接待运营投影：只读预算用量/降级事件/审批计数；探针按需真实调用。
  const receptionConfig = loadReceptionConfig();
  const receptionBudgetFile = path.join(paths.dir, "a2a", "reception-budget.sqlite");
  const receptionDegradationFile = path.join(paths.dir, "a2a", "reception-degradations.json");
  const receptionApprovals = NegotiationApprovalStore.forDataDir(options.dataDir, now);
  const readReceptionDegradations = (): Array<{ at: string; reason: string }> => {
    try {
      const parsed = JSON.parse(readFileSync(receptionDegradationFile, "utf8")) as {
        events?: Array<{ at?: unknown; reason?: unknown }>;
      };
      return (parsed.events ?? [])
        .filter(
          (event): event is { at: string; reason: string } =>
            typeof event.at === "string" && typeof event.reason === "string",
        )
        .map((event) => ({ at: event.at, reason: event.reason }));
    } catch {
      return [];
    }
  };
  const receptionUsedToday = (): number => {
    if (receptionConfig.mode === "off" || !existsSync(receptionBudgetFile)) return 0;
    try {
      const budget = new SqliteDailyBudgetStore(receptionBudgetFile);
      try {
        return budget.usedTokens(`${profile.owner_id}@${now().slice(0, 10)}`);
      } finally {
        budget.close();
      }
    } catch {
      return 0;
    }
  };
  const receptionOpsView: ReceptionOpsView = {
    status: () => {
      receptionApprovals.sweepExpired();
      const counts = {
        pending: 0,
        approved: 0,
        consumed: 0,
        expired: 0,
        rejected: 0,
      };
      for (const record of receptionApprovals.list()) counts[record.status] += 1;
      return {
        mode: receptionConfig.mode,
        locale: "zh-CN",
        currency: "CNY",
        budget: {
          limit: receptionConfig.dailyOutputTokenLimit,
          usedToday: receptionUsedToday(),
        },
        degradations: readReceptionDegradations(),
        approvals: counts,
      };
    },
    probe: () =>
      probeReceptionModel({
        enabled: receptionConfig.mode === "active",
        ...(profile.model?.model !== undefined ? { model: profile.model.model } : {}),
        ...(profile.model?.api_key_env !== undefined
          ? { apiKeyEnv: profile.model.api_key_env }
          : {}),
        ...(profile.model?.base_url !== undefined ? { baseUrl: profile.model.base_url } : {}),
        channelEnabled: process.env.KIWI_MERCHANT_WATCH_ENABLED === "1",
        now,
      }),
  };
  const store = new MemoryStore({ db, vault: new PrivateVault(), now });
  const principal = store.ensurePrincipal({
    principal_id: profile.agent_id,
    owner_id: profile.owner_id,
    role: profile.role,
  });
  store.bindPrincipal(principal.principal_id);
  const approvals = new WriteApprovalCandidateStore({
    db,
    principalId: principal.principal_id,
    now,
  });
  // merchantClient：fake provider 走离线 Fake，否则真实网关（同 kernel-builder）。
  let merchantClient: MerchantClient;
  if (isFakeProvider(profile)) {
    merchantClient = new FakeMerchantClient({ products: [fakeMerchantProduct()] });
  } else {
    const broker = new ProfileCredentialBroker(profile);
    const httpClient = new HttpMerchantClient(profile.commerce.base_url, broker);
    merchantClient = httpClient;
    // 能力探测（V2 阶段一/P0-5；协议协商升级）：结果落盘供版本组合锁定。
    // verdict=incompatible（网关通告不含 Kiwi 需要的协议版本）→ 硬拒绝启动；
    // indeterminate/unhealthy（不可达/协商不可用且不可判定/健康未过）→ 警示
    // 但不阻塞（网关可能仍在启动，报价路径本身 fail-closed，不产生报价）。
    const probe = await httpClient.probeCapabilities({
      persistPath: path.join(options.dataDir, "capability-probe.json"),
    });
    if (probe.verdict === "incompatible") {
      throw new MerchantAssemblyError(
        "SHOPPING_PROTOCOL_INCOMPATIBLE",
        `shopping-cli 协议不兼容，拒绝启动：${probe.error ?? "未知原因"}。` +
          "升级或更换 shopping-cli 网关（需支持 shopping.negotiation/0.1）后重试。",
      );
    }
    if (!probe.ok) {
      log(
        `⚠️ [kiwi] shopping-cli 能力探测未通过：${probe.error ?? "未知原因"}；` +
          "相关读取/报价在上游恢复前 fail-closed。\n",
      );
    }
  }
  const intelligence =
    profile.merchant_experience?.enabled === true &&
    profile.merchant_experience.intelligence !== false
      ? new DefaultMerchantIntelligenceBackend({
          merchant_id: profile.owner_id,
          data_dir: paths.dir,
          // presentation context 的 principalId 用 owner_id（商家读取口径）——
          // backend 的 principal 校验键与之对齐（MCP 服务侧统一 owner 口径）。
          principal_id: profile.owner_id,
          merchant_client: merchantClient,
          approvals,
          now,
        })
      : undefined;
  // BUG-07：运行中策略提供器（覆盖层 <merchantDataDir>/policy-overrides.json）。
  // 本进程（MCP）为写端：校验 patch + 原子写完整生效策略；A2A 子进程为读端：
  // 按文件 mtime 读取——策略变更跨进程立即生效，不再只落盘不生效。
  const policyRuntime = new MerchantPolicyRuntime({
    basePolicy: profile.merchant_policy,
    file: path.join(options.dataDir, "policy-overrides.json"),
    now,
  });
  // 共享业务入口（V2 阶段二）：merchant-core 包装 V1 facade（facade 语义不变），
  // MCP 工具层经 core 调用；私密读取审计目录落 merchantDataDir/private-audit。
  // ---- 询报价工作台（设计 v0.1.1 §17.2：rfq_core 缺省开；rfq_release 缺省关）----
  const rfqEnabled = process.env.KIWI_RFQ_ENABLED !== "0";
  const rfqReleaseEnabled = process.env.KIWI_RFQ_RELEASE === "1";
  const rfqPriceUnitRaw = process.env.KIWI_RFQ_PRICE_UNIT;
  const rfqPriceUnit =
    rfqPriceUnitRaw === "minor" || rfqPriceUnitRaw === "yuan" ? rfqPriceUnitRaw : undefined;
  const rfqStack = (() => {
    if (!rfqEnabled) return undefined;
    ensureArtifactRoot(options.dataDir);
    const rfqRepo = new RfqRepository({ db, merchantId: profile.owner_id, now });
    const rfqArtifacts = new RfqArtifactStore({ root: options.dataDir, now });
    const rfqPolicyVersion = (): string => {
      const running = policyRuntime.current();
      return `policy-${running.version}-${running.digest.slice(0, 12)}`;
    };
    const rfqCoordinator = new RfqReleaseCoordinator({
      repo: rfqRepo,
      artifacts: rfqArtifacts,
      now,
      // 策略版本 = 运行中生效策略的 digest（变化即报价/候选失效，§7.3）；
      // 硬策略配置从运行中商家策略装配（元→分映射；映射不到的检查不启用）。
      currentPolicy: () => ({
        version: rfqPolicyVersion(),
        config: rfqPolicyConfigFromMerchantPolicy(policyRuntime.current().policy),
      }),
    });
    return {
      executors: rfqCoordinator.buildExecutors(),
      coordinator: rfqCoordinator,
      service: new MerchantRfqService({
        repo: rfqRepo,
        dataSource: new MerchantClientCommerceDataSource({
          client: merchantClient,
          merchantId: profile.owner_id,
          // 价格单位口径必须显式声明（不猜测元/分，§2.3/§21.2）。
          ...(rfqPriceUnit !== undefined ? { priceUnit: rfqPriceUnit } : {}),
        }),
        artifacts: rfqArtifacts,
        coordinator: rfqCoordinator,
        now,
        // 具名确认引用（服务端签发；模型自报确认不作数，§11.2）。
        confirmationMinter: (input) =>
          `cfm_${createHash("sha256")
            .update(
              [
                input.caseId,
                String(input.revision),
                input.lineId,
                input.sku,
                input.actor,
                now(),
              ].join("\u0000"),
            )
            .digest("hex")
            .slice(0, 24)}`,
        // 审批候选状态（恢复同步：候选已死的发布标 SUPERSEDED，§9.5）。
        candidateStatus: (candidateId: string) => approvals.get(candidateId)?.status,
        policyVersion: rfqPolicyVersion,
        quoteValiditySeconds: () => policyRuntime.current().policy?.quote_ttl_seconds,
      }),
    };
  })();
  const extraExecutors = [
    ...createExactProductExecutors({ merchantId: profile.owner_id, client: merchantClient }),
    ...createInventoryExecutors({ merchantId: profile.owner_id, client: merchantClient }),
    ...createListingExecutors({ merchantId: profile.owner_id, client: merchantClient }),
    ...(options.extraExecutors ?? []),
  ];
  // Keep the original pending records for signed decisions that can be rebuilt.
  // A restart neither authorizes them nor clears blockers to the chat pilot.
  const recoverable = new Map(extraExecutors
    .filter(e => e.requiresCommittedDecision === true && e.risk !== undefined)
    .map(e => [e.tool, e.risk]));
  for (const candidate of approvals.listPending()) {
    if (candidate.tool === "draft_product_change") continue;
    const enabled = candidate.tool === SERVICE_CONTROL_TOOLS.resume
      ? options.receptionControl === true
      : options.requireCommittedProductDecisions === true;
    if (enabled && candidate.risk && recoverable.get(candidate.tool) === candidate.risk) continue;
    approvals.expireCandidate(candidate.candidate_id);
  }
  const service = new MerchantCoreService({
    profile,
    merchantClient,
    approvals,
    // MCP 写工具一律 force_pending 只产候选，mode 不影响执行安全；固定 supervised。
    mode: () => "supervised",
    now,
    // 商家 A2A 节点 ledger 基础目录（LedgerStore 会再拼 /ledger）。
    a2aLedgerDir: path.join(paths.dir, "a2a"),
    ...(intelligence !== undefined ? { intelligence } : {}),
    // 只读运营查询（WorkBuddy 直连阶段）：报告与洽谈详情都读本实例数据目录，
    // 不接受任何目标实例/商家参数——跨商家隔离由单实例装配保证。
    operationsReport: createOperationsReportBuilder({ dataDir: options.dataDir }),
    negotiationObserver: createNegotiationObserver({ ledgerDir: path.join(paths.dir, "a2a") }),
    auditDir: path.join(options.dataDir, "private-audit"),
    // 命令记录授权主体 = 审批 store principal（批准/拒绝主体一致性校验）。
    commandPrincipalId: principal.principal_id,
    // BUG-02：一次性确认凭证存储（OAuth 模式；execute/reject 必须携带有效凭证）。
    ...(oauthStore !== undefined ? { confirmations: oauthStore } : {}),
    // 长任务 operation store（与命令记录同一 state.sqlite，单 owner 写）。
    operations: new MerchantOperationStore({ db, now }),
    // F08 能力接线：能力探测落盘记录中 listing_pause=false 时 fail-closed「不可得」。
    ...(probeCapabilitiesListingPause(options.dataDir) !== undefined
      ? { capabilities: { listing_pause: probeCapabilitiesListingPause(options.dataDir) } }
      : {}),
    // F17/BUG-07 策略热更新：经 MerchantPolicyRuntime 校验 + 原子写完整生效
    // 策略（版本/digest 回执进命令记录）；A2A 进程按同一文件 mtime 读取生效。
    applyPolicyOverride: (patch) => policyRuntime.apply(patch),
    // 运行中策略读取：执行器硬策略（底价兜底）按当前生效策略校验。
    currentPolicy: () => policyRuntime.current().policy,
    // 询报价子服务（v0.1.1 §11.1）：未配置时 rfq 工具面 fail-closed「不可得」。
    ...(rfqStack !== undefined
      ? { rfq: { service: rfqStack.service, executors: rfqStack.executors } }
      : {}),
    extraExecutors,
    ...(options.requireCommittedProductDecisions === true
      ? { requireCommittedProductDecisions: true }
      : {}),
  });
  // 审批闭环（阶段三推广版）：恢复全部已注册写工具的 pending 命令（覆盖 V1
  // recoverPendingDrafts 语义）；未注册工具的死候选标 expired。
  const recovered = service.recoverPendingCommands();
  // RFQ 恢复同步：候选已死的发布请求标 SUPERSEDED（不冒充外部已撤销）。
  const rfqRecovered = rfqStack?.service.recoverReleases() ?? 0;
  void rfqRecovered; // 数量仅在需要排障时打日志（避免正常启动噪音）。
  // RFQ 幂等记录保留清理（§10.3：30 天；prepare/移交准备类跟随报价保留）。
  const rfqPruned = rfqStack?.service.pruneExpiredIdempotency() ?? 0;
  void rfqPruned; // 数量仅在需要排障时打日志（避免正常启动噪音）。
  // 七类 presentation → MCP 资源（V2 阶段二；私密类不进资源）。
  const presentations = buildMerchantPresentationResources({
    context: {
      profile,
      // presentation 的 enrich 以 principalId 作为商家读取口径（目录/intelligence
      // 都按 merchant_id 校验）——用 owner_id，不用进程 principal（agent_id）。
      principalId: profile.owner_id,
      merchantClient,
      approvals,
      ...(intelligence !== undefined ? { intelligence } : {}),
    },
  });
  // 商家多轮会话：显式 opt-in 才装配；复用既有 buildChatKernel，不新建智能体。
  const conversation =
    conversationEnabled
      ? new MerchantConversationManager({
          profile,
          dataRoot: path.join(options.dataDir, "conversations"),
          merchantDataDir: options.dataDir,
        })
      : undefined;
  if (conversation !== undefined) {
    log(
      "ℹ️ [kiwi] merchant_mcp.conversation 已启用：MCP 暴露 kiwi_merchant_chat，" +
        "会话按 OAuth 主体/本实例商家绑定（未部署平台路由）\n",
    );
  }
  // 配对兑换：两种认证模式都挂载——凭据由本实例在兑换时新签，不依赖环境变量。
  // 独立运行模式的 Workbench v1 管理 API：与 cloud bootstrap 同一套
  // `createMerchantManagementApiHandler`，挂到本进程 `/merchant/api/*`。
  // 依赖 oauth.sqlite（管理会话）；未配置 OAuth 时保持原行为不挂载。
  // 现有管理路由保持原行为；TOP1-3 新功能路由只在持有治理所有权时挂载，
  // 避免无栅栏写入（管理写者由部署决定：standalone workbench 或 cloud）。
  const recoveryVerifier =
    options.recoveryVerifier ?? createRecoveryGatewayVerifierFromEnv(process.env);
  const operationsFacade = governanceRuntime?.active === true
    ? openMerchantOperationsFacade({ db, merchantId: profile.owner_id, now,
        recoveryWriteGuard: (work) => governanceRuntime.writeUnderOwnership(work),
        ...(recoveryVerifier !== undefined ? { recoveryVerifier } : {}),
      })
    : undefined;
  const merchantOperations = operationsFacade !== undefined
    ? new MerchantOperationsSurface({ facade: operationsFacade, now })
    : undefined;
  const runtime = governanceRuntime;
  const governance = runtime?.active === true
    ? { flags: governanceFlags, write: <T>(work: () => T) => runtime.writeUnderOwnership(work) }
    : undefined;
  const proposeReceptionMemory: ReceptionMemoryWriter | undefined =
    governance !== undefined && governanceFlags.memory_enabled
      ? createReceptionMemoryWriter({ db, merchantId: profile.owner_id, now, write: governance.write })
      : undefined;
  const managementApi =
    oauthDb === undefined
      ? undefined
      : createMerchantManagementApiHandler({
          merchantId: profile.owner_id,
          generation: () => 1,
          runtimeVersion: PRODUCT_VERSION,
          sessions: new MerchantAdminSessions({ db: oauthDb, adminDir: options.dataDir }),
          listPending: () => approvals.listPending(),
          mintCandidateConfirmation: (input) =>
            oauthStore?.createConfirmation(input) ?? "",
          executeDecision: async () => {
            throw new ManagementError(
              "unavailable",
              "standalone MCP 未通过 Workbench API 暴露审批执行；请使用 /admin/pending",
            );
          },
          drafts: new MerchantImportDraftStore({ db, now }),
          operations: new MerchantManagementOperationStore({ db, now }),
          serviceState: new MutableServiceState("OPERATING", { now }),
          readiness: async () => ({ ready: true, checks: {} }),
          ...(merchantOperations !== undefined ? { merchantOperations } : {}),
          ...(governance !== undefined ? { governance } : {}),
          now: () => new Date(now()),
        });
  const serverOptions: MerchantMcpServerOptions = {
    service,
    host,
    port,
    path: mcpPath,
    pairing: {
      dir: options.dataDir,
      instance: () => ({
        ownerId: profile.owner_id,
        principalId: profile.agent_id,
      }),
    },
    ...(verifier !== undefined ? { auth: verifier } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(oauth !== undefined ? { oauth } : {}),
    ...(options.workBuddyOwner ? {checkWorkBuddyOwner:workBuddyGate(oauthDb!,options.workBuddyOwner)} : {}),
    // 私有只读访问审计：与私密阈值审计同目录约定；写入失败时拒绝返回数据。
    readAudit: {
      log: createReadAuditLog({ dir: path.join(options.dataDir, "private-audit") }),
      merchantId: profile.owner_id,
      staticPrincipalId: principal.principal_id,
    },
    presentations,
    // 配套商家确认页面（BUG-01/03）：cookie 会话 + 一次性确认凭证，两种认证
    // 模式下都挂载（会话/凭证存 oauth.sqlite，与 OAuth 授权服务器同库不同表）。
    ...(managementApi !== undefined ? { managementApi } : {}),
    ...(oauthDb !== undefined && oauthStore !== undefined
      ? {
          admin: {
            merchantName: profile.name ?? profile.owner_id,
            surface: merchantAdminSurface(service),
            sessions: new MerchantAdminSessions({ db: oauthDb, adminDir: options.dataDir }),
            store: oauthStore,
            adminDir: options.dataDir,
            secureCookies: (options.issuer ?? "").startsWith("https://"),
            ...(options.adminDefaultNext !== undefined
              ? { defaultNext: options.adminDefaultNext }
              : {}),
            ...(options.adminPendingBackLink !== undefined
              ? { pendingBackLink: options.adminPendingBackLink }
              : {}),
            // M4 §5.4：管理入口如实展示开通状态与本地兜底视图（服务端权威，
            // 不在前端推断）。控制面可达性由本进程已知的配置决定，缺省按不可达
            // ——"不知道"不等于"正常"。
            onboarding: {
              // M4：与bootstrap的Cloud onboarding共用 merchant state.sqlite，避免
              // WorkBuddy /admin/onboarding显示一条空的OAuth库记录。
              store: new OnboardingStore(db),
              enrollmentStateDir: options.dataDir,
              merchantId: profile.owner_id,
              controlPlaneReachable: options.catalogReachable === true,
              readiness: async () => ({ ready: true, checks: {} }),
            },
          },
        }
      : {}),
    // 询报价工具面与管理页（v0.1.1 §11.2/§11.4；rfq_core 开时挂载）。
    ...(rfqStack !== undefined
      ? {
          rfq: {
            tools: buildRfqMcpTools(
              {
                rfq: rfqStack.service,
                // 发布候选登记接缝：经 MerchantCommandLog（release_quote 风险语义）。
                pendingCandidates: service.commands.localRfqPendingCandidates(),
                // AuthContext 服务端工厂：单商家单主体实例的调用主体固定
                // （与命令记录主体一致；不取模型参数，§11.1/§9.3）。
                callContext: () => ({
                  principalId: principal.principal_id,
                  actor: principal.principal_id,
                  traceId: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                }),
              },
              { releaseEnabled: rfqReleaseEnabled },
            ),
            admin: rfqAdminSurface(service),
            // MCP Apps 展示资源（ui://kiwi-rfq/*；宿主不支持时结构化文本降级）。
            resources: buildRfqPresentationResources({
              rfq: rfqStack.service,
              callContext: () => ({
                principalId: principal.principal_id,
                actor: principal.principal_id,
                traceId: `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              }),
            }),
          },
        }
      : {}),
    ...(negotiationOps !== undefined
      ? {
          ops: {
            service: negotiationOps,
            token: opsToken,
            ...(opsPreviousToken !== "" ? { previousToken: opsPreviousToken } : {}),
            ...(opsPort !== undefined && Number.isSafeInteger(opsPort) && opsPort > 0
              ? { port: opsPort }
              : {}),
            reception: receptionOpsView,
          },
        }
      : {}),
    serverInfo: { name: "kiwi-merchant", version: PRODUCT_VERSION },
  };

  // 标签只由配置推导，不从 verifier 实例读属性：CodeQL 会把
  // `verifier.name` 视为敏感对象属性读取（clear-text logging），即使 name
  // 是常量；这里按 authMode/workbuddyHeaderMode 显式映射，语义不变。
  const authLabel =
    authMode === "oauth"
      ? workbuddyHeaderMode
        ? "workbuddy-header-oauth"
        : "oauth-bearer"
      : verifier === undefined
        ? "none（loopback-only）"
        : "static-bearer";

  return {
    serverOptions,
    service,
    readPending: () => approvals.readPending(),
    pricingRuntime: policyRuntime,
    recovered,
    authMode,
    authLabel,
    policy: () => {
      const current = policyRuntime.current();
      return { version: current.version, digest: current.digest };
    },
    currentPolicy: () => policyRuntime.current().policy,
    privateFloorMinor: (sku, currency) => {
      const policy = policyRuntime.current().policy;
      if (policy === undefined) return undefined;
      const floor = policy.price_floors?.[sku] ?? policy.min_unit_price_private;
      if (floor === undefined) return undefined;
      return decimalMajorToMinor(currency, String(floor)).amount_minor;
    },
    merchantOperations,
    operationsJobs: operationsFacade?.operationsJobs,
    governance,
    customerDeliveries: new CustomerDeliveryRepository({ db, now }),
    ...(governance !== undefined
      ? { dataMaintenance: new CustomerDataMaintenance({
          db, now, write: governance.write, log, merchantId: profile.owner_id,
          memory: governanceFlags.memory_enabled, learning: governanceFlags.learning_enabled,
        }) }
      : {}),
    assertGovernanceOwner:
      governance === undefined ? undefined : () => governance.write(() => undefined),
    openManualSupportPreview() {
      if (host !== "127.0.0.1") throw new ManualSupportError("forbidden");
      if (runtime?.active !== true) throw new ManualSupportError("unavailable");
      return new ManualSupportService(db, { merchantId: profile.owner_id, assertOwner: () => runtime.assertOwner() });
    },
    proposeReceptionMemory,
    close: createCleanup([
      { id: "merchant_conversations", run: () => conversation?.close() ?? Promise.resolve() },
      { id: "oauth_database", run: () => { if (oauthDb) closeDatabase(oauthDb); } },
      { id: "governance", run: () => governanceRuntime?.stop() },
      { id: "merchant_database", after: ["governance"], run: () => closeDatabase(db) },
    ]),
  };
}
