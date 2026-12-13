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
 * Merchant Workbench 的 MCP 工具定义（WorkBuddy Buddy 应用开发计划阶段二）。全部 handler 委托 MerchantWorkbenchService（阶段一 Facade）——
 * 本层只做协议适配：稳定 name/description/inputSchema（JSON Schema，
 * additionalProperties: false）、structuredContent 返回、统一错误映射
 * （MerchantWorkbenchError → isError 带内返回，中文标签与 agent 工具层
 * errorText 一致）、响应体大小保护（超长截断并注明）与单次调用 30s 超时。
 *
 * 写类工具（kiwi_merchant_prepare_product_change）只返回审批候选元数据，绝不直接执行。
 */

import { MERCHANT_OWNER_SCOPE } from "../auth/merchant-scopes.js";
import { requestGrant,type MerchantAuthorization } from "../auth/merchant-authorization.js";
import { VERIFY_MIGRATION,migrationSchema } from "./migration-input.js";
import type {
  DraftProductChangeResult,
  MerchantWorkbenchSurface,
} from "../merchant/workbench-service.js";
import { MerchantWorkbenchError } from "../merchant/workbench-service.js";
import { ACTIVITY_TOOL, activitySchema } from "./store-activity-schema.js";
import { readStoreActivity, type StoreActivitySource } from "./store-activity.js";
import {QUESTIONS_READ,QUESTIONS_CHANGE,questionReadSchema,questionChangeSchema} from "./question-input.js";
import {AUTO_READ,AUTO_SET} from "../cloud/store-auto-quote.js";
import {TERMS_READ,TERMS_WRITE,MAX_TTL_SECONDS} from "../cloud/store-quote-terms.js";
import { EDIT_TOOL, editSchema,RENEW_TOOL,renewalSchema } from "../cloud/product-edit.js";
import { FLOOR_TOOL, floorSchema, validFloorRequest } from "./private-floor-input.js";
import { PLAN_BATCH,batchSchema } from "./plan-batch-input.js";
import {MANAGE_TOOL,manageSchema} from "./manage-activity-input.js";
import { RECORD_TOOL, recordSchema } from "./store-record-input.js";
import { SAVED_LIST,SAVED_PUBLISH,cursorPattern } from "../cloud/saved-products.js";
import { BULK_READ,BULK_WRITE } from "../cloud/store-bulk.js";
import { bulkCeiling, AUTO_QUOTE_SCOPE, ACTIVITY_MANAGE_SCOPE, ACTIVITY_RECORD_SCOPE, ACTIVITY_READ_SCOPE, EXCEL_PUBLISH_SCOPE, PRODUCT_EDIT_SCOPE, PRODUCT_RENEW_SCOPE, LISTING_SCOPE, LEGACY_COUNTER_SCOPE, COUNTER_REVIEW_SCOPE, CHANNEL_READ_SCOPE, INQUIRY_SCOPE, RECEPTION_SCOPE, QUOTE_TERMS_SCOPE, QUESTIONS_SCOPE,RESPONSES_SCOPE, pricingCeiling } from "../auth/merchant-scopes.js";
import {INQUIRY_READ,INQUIRY_WRITE,validInquiry,TERMS} from "./public-inquiry-input.js";
import { OBSERVE,observeSchema,validObservation } from "./observation.js";
import { STORE_NAME_READ, STORE_NAME_REVIEW, validStoreName } from "./store-name-input.js";
import { PROMO_READ, PROMO_DRAFT, validPromo, promotionReadSchema, promotionDraftSchema } from "./promotion-input.js";
import { TRIAL_READ, TRIAL_SEND, trialSchema, validTrial } from "./buyer-trial-input.js";
import { DISPLAY_SCOPE, PROMOTION_DRAFT_SCOPE, TRIAL_SCOPE } from "../auth/merchant-scopes.js";
import { STAFF_CHECK, staffCheckSchema, validStaffInput } from "./staff-check-input.js";
import { STORE_STATUS_TOOL,EXTERNAL_PRODUCT_WRITES, readFileProducts, requireFileOwner, type FileProductTools } from "./file-product-tools.js";
import {
  buildMerchantChatToolDefinition,
  MERCHANT_CHAT_TOOL,
  type MerchantConversationManager,
} from "./merchant-conversation.js";

/** 单次工具调用的响应体大小上限（字符；对齐 agent 侧 experienceMaxChars 缺省）。 */
export const MERCHANT_MCP_MAX_RESPONSE_CHARS = 12_000;

/** 单次工具调用的处理超时（WorkBuddy 连接器 30s 上限）。 */
export const MERCHANT_MCP_REQUEST_TIMEOUT_MS = 30_000;

export interface MerchantMcpToolDefinition {
  name: string;
  description: string;
  /** 原始 JSON Schema（不做 zod 依赖；additionalProperties: false）。 */
  inputSchema: Record<string, unknown>;
}

export interface MerchantMcpCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: true;
}

export interface MerchantMcpToolsOptions {
  storeActivity?: StoreActivitySource;
  fileProducts?: FileProductTools;
  maxChars?: number;
  requestTimeoutMs?: number;
  /** 显式装配的多轮会话管理器；缺失时不暴露对话工具（不虚构能力）。 */
  conversation?: MerchantConversationManager;
}

/** MerchantWorkbenchError kind → 中文标签（与 agent 工具层 errorText 一致）。 */
const KIND_LABEL: Record<MerchantWorkbenchError["kind"], string> = {
  auth: "凭据被拒或缺失",
  not_found: "未找到",
  validation: "参数或服务校验失败",
  unavailable: "暂时性错误",
};

/** 稳定错误码：客户端按 code 分支，不解析中文文案。 */
const KIND_CODE: Record<
  MerchantWorkbenchError["kind"],
  { code: string; retryable: boolean }
> = {
  auth: { code: "UNAUTHORIZED", retryable: false },
  not_found: { code: "NOT_FOUND", retryable: false },
  validation: { code: "INVALID_ARGUMENT", retryable: false },
  unavailable: { code: "UNAVAILABLE", retryable: true },
};

/** 普通 merchant:read / 静态 token 的列表投影不得携带 owner-only 报价金额。 */
function withoutNegotiationPrice<T extends { price_minor?: number }>(
  rows: T[],
  scopes: string[] | undefined,
): T[] {
  if (scopes?.includes(MERCHANT_OWNER_SCOPE) === true) return rows;
  return rows.map((row) => {
    const copy = { ...row };
    delete copy.price_minor;
    return copy;
  });
}

function errorResult(err: unknown): MerchantMcpCallResult {  if (err instanceof MerchantWorkbenchError) {
    return {
      content: [{ type: "text", text: `商家操作失败（${KIND_LABEL[err.kind]}）：${err.message}` }],
      structuredContent: {
        error: {
          code: KIND_CODE[err.kind].code,
          retryable: KIND_CODE[err.kind].retryable,
          message: err.message,
        },
      },
      isError: true,
    };
  }
  // 审查 P2：非业务异常（底层实现错误）不透出内部细节（文件路径/网关 URL
  // 等）——对客户端收敛为统一文案，完整错误进服务端 stderr 日志。
  process.stderr.write(
    `[merchant mcp] 工具调用底层异常：${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  return {
    content: [
      {
        type: "text",
        text: "商家操作失败（暂时性错误）：请稍后重试；若持续失败请查看服务端日志。",
      },
    ],
    structuredContent: {
      error: {
        code: "INTERNAL",
        retryable: true,
        message: "Unexpected error; see server logs.",
      },
    },
    isError: true,
  };
}

/** 响应体大小保护：超长截断并注明（fenceModelPayload maxChars 同思路）。 */
function okResult(payload: Record<string, unknown>, maxChars: number): MerchantMcpCallResult {
  const text = JSON.stringify(payload);
  if (text.length <= maxChars) {
    return { content: [{ type: "text", text }], structuredContent: payload };
  }
  return {
    content: [
      {
        type: "text",
        text:
          `${text.slice(0, Math.max(1, maxChars - 1))}…` +
          `（响应过大已截断：共 ${text.length} 字符，上限 ${maxChars}；请缩小查询范围，例如降低 limit）`,
      },
    ],
    structuredContent: { truncated: true, total_chars: text.length },
  };
}

/** 单次调用超时保护：超时即拒绝，绝不悬挂连接。 */
async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              // 审查 P2：超时不取消底层工作——prepare 可能仍已落库成功，
              // 提示先查待批准列表，避免重试生成重复候选。
              new MerchantWorkbenchError(
                "unavailable",
                `请求超时（${Math.round(timeoutMs / 1000)}s 上限）；底层操作可能仍在完成——` +
                  "写操作请先用只读工具查询待批准候选，确认未生成后再重试",
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** 命令写面（V2 阶段三；merchant-core 提供，facade 不具备——缺失时对应工具报「不可得」）。 */
export type MerchantCommandSurface = {
  prepareProductCreate(input: {
    product: unknown;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  prepareInventoryUpdate(input: {
    sku: string;
    stock: number;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  prepareListingChange(input: {
    sku: string;
    paused: boolean;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  prepareReviewResolve(input: {
    source_protocol: "a2a" | "shopping";
    source_id: string;
    resolution: string;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  preparePolicyChange(input: {
    patch: Record<string, unknown>;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  executeApproved(commandId: string): Promise<unknown>;
  rejectCandidate(commandId: string): Promise<unknown>;
  prepareProductsImport(input: {
    csv: string;
    idempotency_key?: string;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  prepareProductsWithdraw(input: {
    skus: string[];
    idempotency_key?: string;
    reason?: string;
  }): Promise<import("../merchant-core/commands.js").PreparedCommand>;
  getOperation(
    operationId: string,
  ):
    | Promise<import("../merchant-core/operations.js").MerchantOperation>
    | import("../merchant-core/operations.js").MerchantOperation;
};

/** draft_product_change 的候选元数据投影（只含公开字段，绝不回传执行结果）。 */
function draftResultPayload(result: DraftProductChangeResult): Record<string, unknown> {
  const candidate = "candidate" in result.outcome ? result.outcome.candidate : undefined;
  return {
    kind: result.outcome.kind,
    ...(candidate !== undefined
      ? {
          candidate_id: candidate.candidate_id,
          tool: candidate.tool,
          status: candidate.status,
          risk: candidate.risk,
          expires_at: candidate.expires_at,
          created_at: candidate.created_at,
        }
      : {}),
    product: result.product,
  };
}

/** 撤回 SKU 列表校验（审查 P2：此前 .map(String) 把非字符串元素静默变成
 *  "[object Object]"，登记无效命令白烧人工确认）。 */
function parseSkuList(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((s) => typeof s !== "string" || s.trim() === "")) {
    throw new MerchantWorkbenchError("validation", "skus 必须是非空字符串数组");
  }
  return value;
}

/** 命令写面守卫：facade-only 调用方缺命令面时 fail-closed 报「不可得」。 */
function commandSurface(service: MerchantWorkbenchSurface): MerchantCommandSurface {
  const s = service as Partial<MerchantCommandSurface>;
  if (typeof s.prepareProductCreate !== "function") {
    throw new MerchantWorkbenchError("unavailable", "命令写面不可用（需要 merchant-core 服务）");
  }
  return s as MerchantCommandSurface;
}

/** prepare 结果投影：候选元数据 + 预览（prepare 不执行）。 */
function preparedPayload(prepared: {
  candidate: {
    candidate_id: string;
    tool: string;
    status: string;
    risk: string;
    expires_at: string;
    created_at: string;
  };
  preview: Record<string, unknown>;
}): Record<string, unknown> {
  const c = prepared.candidate;
  return {
    kind: "pending_approval",
    command_id: c.candidate_id,
    tool: c.tool,
    status: c.status,
    risk: c.risk,
    expires_at: c.expires_at,
    created_at: c.created_at,
    preview: prepared.preview,
  };
}

/** 写类工具（scope 过滤：要求 merchant:write；其余只读工具要求 merchant:read）。 */
const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "kiwi_merchant_prepare_product_change",
  "kiwi_merchant_prepare_product_create",
  "kiwi_merchant_prepare_inventory_update",
  "kiwi_merchant_prepare_listing_change",
  "kiwi_merchant_prepare_review_resolve",
  "kiwi_merchant_prepare_policy_change",
  "kiwi_merchant_prepare_products_import",
  "kiwi_merchant_prepare_products_withdraw",
]);

/** 工具所需最小 scope。 */
export function requiredScopeForTool(name: string): "merchant:read" | "merchant:write" {
  return WRITE_TOOLS.has(name) ? "merchant:write" : "merchant:read";
}

/** scope 判定：scopes === undefined 表示静态 token 过渡模式（全量放行）。 */
function scopeAllows(scopes: string[] | undefined, required: string): boolean {
  if (scopes === undefined) return true;
  return scopes.includes(required);
}

/**
 * 构建商家工具的定义与分发器。`call(name, args, scopes)` 返回 MCP
 * CallToolResult 形状；业务错误与未知工具名一律带内 isError 返回（中文说明）。
 *
 * scope 过滤（V2 阶段一）：scopes 来自 OAuth access_token 授权上下文；
 * undefined = 静态 token 过渡模式（全量）。`listTools(scopes)` 只列出已授权
 * 工具；`call` 逐次强制校验（服务端不依赖 tools/list 的展示过滤）。
 */
export function buildMerchantMcpTools(
  service: MerchantWorkbenchSurface,
  options: MerchantMcpToolsOptions = {},
): {
  tools: MerchantMcpToolDefinition[];
  listTools: (scopes?: string[]) => MerchantMcpToolDefinition[];
  call: (
    name: string,
    args: Record<string, unknown>,
    scopes?: string[],
    authorization?: MerchantAuthorization,
  ) => Promise<MerchantMcpCallResult>;
} {
  const maxChars = options.maxChars ?? MERCHANT_MCP_MAX_RESPONSE_CHARS;
  const timeoutMs = options.requestTimeoutMs ?? MERCHANT_MCP_REQUEST_TIMEOUT_MS;
  const conversation = options.conversation;
  const reviewName = "kiwi_merchant_publication_review";
  const retryExcelName="kiwi_merchant_retry_excel";
  const receiptName = "kiwi_merchant_excel_receipt";
  const publishName = "kiwi_merchant_publish_excel";
  const recordsAllowed = (scopes?:string[]) => Boolean(options.storeActivity?.record &&
    scopes?.includes("merchant:read") && scopes.includes(ACTIVITY_RECORD_SCOPE));
  const activityAllowed = (scopes?:string[]) => Boolean(options.storeActivity &&
    scopes?.includes("merchant:read") && scopes.includes(ACTIVITY_READ_SCOPE));
  const managementAllowed=(scopes?:string[])=>Boolean(options.storeActivity?.manage &&
    activityAllowed(scopes)&&scopes?.includes(ACTIVITY_MANAGE_SCOPE));
  const displayAllowed = (scopes?: string[]) => !!scopes?.includes("merchant:read") && scopes.includes(DISPLAY_SCOPE);
  const storeNameHandler = (apply: boolean) => async (
    input: Record<string,unknown>, scopes?: string[], actor?: MerchantAuthorization,
  ) => {
    const store=options.fileProducts;
    if (!store?.storeNames || !scopes?.includes("merchant:read") || !validStoreName(input) || apply !== (input.action === "receipt" || input.action === "review_internal"))
      throw new MerchantWorkbenchError("validation","请核对本店显示名操作。");
    const owner=requireFileOwner(store,actor);
    const grant=requestGrant(owner);
    const allowed=displayAllowed(scopes)&&displayAllowed(owner.scopes);
    if (!grant || (apply&&!allowed)) throw new MerchantWorkbenchError("auth","请核对本店内部显示名授权。");
    return store.storeNames(input,owner.principal_id,store.merchantId,grant,allowed);
  };
  const promoAllowed = (scopes?: string[]) => !!activityAllowed(scopes) && !!scopes?.includes(PROMOTION_DRAFT_SCOPE);
  const promotionHandler = (prepare: boolean) => async (
    input: Record<string,unknown>, scopes?: string[], actor?: MerchantAuthorization,
  ) => {
    const store=options.fileProducts;
    if (!store?.promotions || !promoAllowed(scopes) || !promoAllowed(actor?.scopes))
      throw new MerchantWorkbenchError("auth","请核对本店促销申请授权。");
    const owner=requireFileOwner(store,actor);
    const grant=requestGrant(owner);
    if (!grant || !validPromo(input) || prepare !== (input.action === "prepare"))
      throw new MerchantWorkbenchError("validation","请核对促销操作和参数。");
    return store.promotions(input,owner.principal_id,store.merchantId,grant);
  };
  const trialAllowed = (scopes?: string[]) => !!scopes?.includes("merchant:read") && scopes.includes(TRIAL_SCOPE);
  const trialHandler = (send: boolean) => async (
    args: Record<string, unknown>, scopes?: string[], actor?: MerchantAuthorization,
  ) => {
    const store = options.fileProducts;
    if (!store?.buyerTrial || !scopes?.includes("merchant:read") || !validTrial(args) || send !== (args.action === "send"))
      throw new MerchantWorkbenchError("validation", "请核对测试商品与操作。");
    const owner = requireFileOwner(store, actor);
    const grant = requestGrant(owner);
    const allowed = trialAllowed(scopes) && trialAllowed(owner.scopes);
    if (!grant || (send && !allowed)) throw new MerchantWorkbenchError("auth", "需要原店店主单独授权测试询价。");
    return store.buyerTrial(args, owner.principal_id, grant, allowed);
  };
  const channelTool="kiwi_merchant_channel_status";
  const channelAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.channelState &&
    scopes?.includes(CHANNEL_READ_SCOPE)&&scopes.includes("merchant:read"));
  const receptionTool="kiwi_merchant_reception_control";
  const receptionAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.receptionControl &&
    scopes?.includes(RECEPTION_SCOPE)&&scopes.includes("merchant:read"));
  const legacyCounterTool="kiwi_merchant_legacy_quote_review";
  const legacyCounterAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.counterReview &&
    scopes?.includes(LEGACY_COUNTER_SCOPE)&&scopes.includes("merchant:read"));
  const counterTool="kiwi_merchant_quote_review";
  const counterAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.counterReview &&
    scopes?.includes(COUNTER_REVIEW_SCOPE)&&scopes.includes("merchant:read"));
  const questionsAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.questions&&scopes?.includes("merchant:read")&&scopes.includes(QUESTIONS_SCOPE));
  const responsesAllowed=(scopes?:string[])=>questionsAllowed(scopes)&&Boolean(scopes?.includes(RESPONSES_SCOPE));
  const autoAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.autoQuote&&
    scopes?.includes("merchant:read")&&scopes.includes(AUTO_QUOTE_SCOPE));
  const termsAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.quoteTerms&&
    scopes?.includes("merchant:read")&&scopes.includes(QUOTE_TERMS_SCOPE));
  const bulkAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.bulk && scopes?.includes("merchant:read") && bulkCeiling(scopes)!==undefined);
  const pricingRead="kiwi_merchant_discount_rule";
  const pricingWrite="kiwi_merchant_apply_discount";
  const pricingAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.pricing&&scopes?.includes("merchant:read")&&pricingCeiling(scopes)!==undefined);
  const visibilityName="kiwi_merchant_change_listing";
  const visibilityAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.visibility&&scopes?.includes(LISTING_SCOPE)&&scopes.includes("merchant:read"));
  const renewAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.renewProduct&&
    scopes?.includes(PRODUCT_RENEW_SCOPE)&&scopes.includes("merchant:read"));
  const editAllowed=(scopes?:string[])=>Boolean(options.fileProducts?.editProduct &&
    scopes?.includes(PRODUCT_EDIT_SCOPE)&&scopes.includes("merchant:read"));
  const publishAllowed = (scopes?: string[]) => Boolean(options.fileProducts?.publishExcel &&
    scopes?.includes(EXCEL_PUBLISH_SCOPE) && scopes.includes("merchant:read"));

  const handlers: Record<
    string,
    (
      args: Record<string, unknown>,
      scopes?: string[],
      authorization?: MerchantAuthorization,
    ) => Promise<Record<string, unknown>>
  > = {
    ...(options.fileProducts?.storeNames ? {
      [STORE_NAME_READ]: storeNameHandler(false), [STORE_NAME_REVIEW]: storeNameHandler(true),
    } : {}),
    ...(options.fileProducts?.promotions ? {
      [PROMO_READ]: promotionHandler(false), [PROMO_DRAFT]: promotionHandler(true),
    } : {}),
    ...(options.fileProducts?.buyerTrial ? {
      [TRIAL_READ]: trialHandler(false), [TRIAL_SEND]: trialHandler(true),
    } : {}),
    ...(options.fileProducts?.staffCheck ? {
      [STAFF_CHECK]: async (args: Record<string, unknown>, scopes?: string[], actor?: MerchantAuthorization) => {
        const files = options.fileProducts!;
        if (!scopes?.includes("merchant:read")) throw new MerchantWorkbenchError("auth", "请使用本店店主授权。");
        requireFileOwner(files, actor);
        if (!validStaffInput(args)) throw new MerchantWorkbenchError("validation", "请指定商品编号和正整数数量。");
        try {
          const report = files.staffCheck!(args);
          return {
            simulation: true, sku: report.sku, quantity: report.quantity, checked_at: report.checked_at,
            checks: report.checks.map(({ id, status }) => ({ id, status })),
          };
        } catch {
          throw new MerchantWorkbenchError("unavailable", "请核对本店商品编号、资料与当前规则后再试。");
        }
      },
    } : {}),
    ...(options.fileProducts?.visibility?{
      kiwi_merchant_listing_status:async(args:Record<string,unknown>,_scopes:string[]|undefined,actor:MerchantAuthorization|undefined)=>{
        const store=options.fileProducts!;
        const owner=requireFileOwner(store,actor);
        if(Object.keys(args).some(key=>key!=="sku")) throw new MerchantWorkbenchError("validation","只接受当前店铺的 SKU");
        return store.visibility!({sku:args.sku,action:"status"},owner.principal_id);
      },
    }:{}),
    [channelTool]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.channelState||!channelAllowed(scopes)||!actor?.scopes.includes(CHANNEL_READ_SCOPE)){
        throw new MerchantWorkbenchError("auth","本店未授权查询收款和微信状态。");
      }
      const owner=requireFileOwner(store,actor);
      const channel=args.channel;
      if(Object.hasOwn(args,"migration_ticket")){
        const grant=requestGrant(owner);
        const check=channel==="weixin"?store.migrationWeixin:store.migrationCollection;
        const state=channel==="weixin"?"connected":"enabled";
        if((channel!=="alipay"&&channel!=="weixin")||Object.keys(args).length!==2||typeof args.migration_ticket!=="string"||
          !/^[a-f0-9]{64}$/.test(args.migration_ticket)||!grant||!check||
          !publishAllowed(scopes)||!publishAllowed(owner.scopes)||store.channelState(channel)!==state)
          throw new MerchantWorkbenchError("auth","无法核实该店的迁移条件。");
        const ticket=check(grant,args.migration_ticket);
        if(!ticket)throw new MerchantWorkbenchError("validation","请重新核对原店商品和渠道状态。");
        return channel==="weixin"?{channel,state,weixin_ticket:ticket}:{channel,state,collection_ticket:ticket};
      }
      if(Object.keys(args).length!==1||(channel!=="alipay"&&channel!=="weixin")){
        throw new MerchantWorkbenchError("validation","仅接受渠道名称。");
      }
      const values=channel==="alipay"?["enabled","disabled"]:["disconnected","checking","connected","retrying","reconnect_required"];
      const state=store.channelState(channel);
      return {channel,state:values.includes(state)?state:"unavailable"};
    },
    [INQUIRY_READ]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.publicInquiry||!scopes?.includes("merchant:read")||!validInquiry(args,false))
        throw new MerchantWorkbenchError("auth","请先核对原店查询权限。");
      const owner=requireFileOwner(store,actor);
      return store.publicInquiry(args,owner.principal_id,owner.merchant_id,
        scopes.includes(INQUIRY_SCOPE)&&owner.scopes.includes(INQUIRY_SCOPE));
    },
    [INQUIRY_WRITE]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.publicInquiry||!scopes?.includes("merchant:read")||!scopes.includes(INQUIRY_SCOPE)||
         !actor?.scopes.includes(INQUIRY_SCOPE)||!validInquiry(args,true))
        throw new MerchantWorkbenchError("auth","本店未授权更改开放询价或请求无效。");
      const owner=requireFileOwner(store,actor);
      return store.publicInquiry(args,owner.principal_id,owner.merchant_id,true);
    },
    [receptionTool]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.receptionControl||!receptionAllowed(scopes)||!actor?.scopes.includes(RECEPTION_SCOPE)){
        throw new MerchantWorkbenchError("auth","本店未授权控制新询价接待。");
      }
      const owner=requireFileOwner(store,actor);
      return store.receptionControl(args,owner.principal_id,owner.merchant_id);
    },
    [legacyCounterTool]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.counterReview||!legacyCounterAllowed(scopes)||!actor?.scopes.includes(LEGACY_COUNTER_SCOPE)){
        throw new MerchantWorkbenchError("auth","本店未授权核对旧版还价。");
      }
      const owner=requireFileOwner(store,actor);
      return store.counterReview(args,owner.principal_id,owner.merchant_id,true);
    },
    [counterTool]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.counterReview||!counterAllowed(scopes)||!actor?.scopes.includes(COUNTER_REVIEW_SCOPE)){
        throw new MerchantWorkbenchError("auth","本店未授权读取还价与准备单笔确认。");
      }
      const owner=requireFileOwner(store,actor);
      return store.counterReview(args,owner.principal_id,owner.merchant_id);
    },
    [QUESTIONS_READ]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.questions||!questionsAllowed(scopes)||!questionsAllowed(actor?.scopes))
        throw new MerchantWorkbenchError("auth","仅限授权店主查看本店买家待确认问题。");
      if(args.action!=="list"&&args.action!=="status")throw new MerchantWorkbenchError("validation","只允许查询问题。");
      const owner=requireFileOwner(store,actor);
      return store.questions(args,owner.principal_id,owner.merchant_id,false);
    },
    [QUESTIONS_CHANGE]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.questions||!responsesAllowed(scopes)||!responsesAllowed(actor?.scopes))
        throw new MerchantWorkbenchError("auth","需要店主单独授权处理买家问题。");
      if(args.action!=="preview"&&args.action!=="apply")throw new MerchantWorkbenchError("validation","请先核对单笔答复。");
      const owner=requireFileOwner(store,actor);
      return store.questions(args,owner.principal_id,owner.merchant_id,true);
    },
    [AUTO_READ]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.autoQuote||!scopes?.includes("merchant:read")||args.action!=="read"||Object.keys(args).length!==1)
        throw new MerchantWorkbenchError("validation","仅支持查询本店自动报价开关。");
      const owner=requireFileOwner(store,actor);
      return store.autoQuote(args,owner.principal_id,owner.merchant_id,autoAllowed(scopes)&&autoAllowed(owner.scopes));
    },
    [AUTO_SET]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.autoQuote||!autoAllowed(scopes)||!autoAllowed(actor?.scopes))
        throw new MerchantWorkbenchError("auth","需要店主单独授权管理全店自动报价。");
      const owner=requireFileOwner(store,actor);
      if(args.action!=="enable"&&args.action!=="disable")throw new MerchantWorkbenchError("validation","请核对自动报价状态。");
      return store.autoQuote(args,owner.principal_id,owner.merchant_id,true);
    },
    [TERMS_READ]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.quoteTerms || !scopes?.includes("merchant:read") || (args.action!=="read"&&args.action!=="preview"))
        throw new MerchantWorkbenchError("validation","仅支持查询和试算到货交期与报价有效期。");
      const owner=requireFileOwner(store,actor);
      return store.quoteTerms(args,owner.principal_id,owner.merchant_id,termsAllowed(scopes)&&termsAllowed(owner.scopes));
    },
    [TERMS_WRITE]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.quoteTerms||!termsAllowed(scopes)||!termsAllowed(actor?.scopes))
        throw new MerchantWorkbenchError("auth","需要店主授权修改交期和报价有效期。");
      const owner=requireFileOwner(store,actor);
      if(Object.keys(args).length!==1||typeof args.review_id!=="string")throw new MerchantWorkbenchError("validation","请提供原试算编号。");
      return store.quoteTerms({action:"apply",review_id:args.review_id},owner.principal_id,owner.merchant_id,true);
    },
    [BULK_READ]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.bulk||!scopes?.includes("merchant:read")||!["read","preview"].includes(String(args.action)))
        throw new MerchantWorkbenchError("validation","仅支持读取或试算单品批量还价优惠。");
      const owner=requireFileOwner(store,actor);
      const ceiling=bulkCeiling(owner.scopes);
      return store.bulk(args,owner.principal_id,owner.merchant_id,ceiling===bulkCeiling(scopes)?ceiling:undefined);
    },
    [BULK_WRITE]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.bulk||!bulkAllowed(scopes)||bulkCeiling(actor?.scopes)!==bulkCeiling(scopes))
        throw new MerchantWorkbenchError("auth","店主未授权设置单品批量还价优惠。");
      const owner=requireFileOwner(store,actor);
      if(Object.keys(args).sort().join()!=="review_id,sku")throw new MerchantWorkbenchError("validation","请核对商品与试算编号。");
      return store.bulk({action:"apply",sku:args.sku,review_id:args.review_id},owner.principal_id,owner.merchant_id,bulkCeiling(owner.scopes));
    },
    [FLOOR_TOOL]:async(args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.privateFloor||!store.status||!scopes?.includes("merchant:read")||!validFloorRequest(args))
        throw new MerchantWorkbenchError("validation","仅接受本人设置入口或本次回执查询。");
      const owner=requireFileOwner(store,actor);
      const status=await store.status();
      if(!requestGrant(owner)||status.card_published!==true||status.connection!=="published"||
         typeof status.binding_ref!=="string"||!/^bound_[0-9a-f]{64}$/.test(status.binding_ref))
        throw new MerchantWorkbenchError("auth","请重新核对原店。");
      return {...store.privateFloor(args,owner.principal_id,owner.merchant_id,status.binding_ref),binding_ref:status.binding_ref};
    },
    [pricingRead]:async (args,_scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.pricing||!["read","preview"].includes(String(args.action)))throw new MerchantWorkbenchError("validation","仅支持查询或试算折扣。");
      const owner=requireFileOwner(store,actor);
      return store.pricing(args,owner.principal_id,owner.merchant_id,pricingCeiling(owner.scopes));
    },
    [pricingWrite]:async (args,scopes,actor)=>{
      const store=options.fileProducts;
      if(!store?.pricing||!pricingAllowed(scopes)||pricingCeiling(actor?.scopes)!==pricingCeiling(scopes))throw new MerchantWorkbenchError("auth","店主未授权修改自动让利上限。");
      const owner=requireFileOwner(store,actor);
      if(Object.keys(args).length!==1||typeof args.review_id!=="string")throw new MerchantWorkbenchError("validation","请提交本次试算编号。");
      return store.pricing({action:"apply",review_id:args.review_id},owner.principal_id,owner.merchant_id,pricingCeiling(owner.scopes));
    },
    [PLAN_BATCH]:async(args,scopes,actor)=>{
      const store=options.storeActivity,files=options.fileProducts;
      if(!store?.batch||!files?.status||!actor||!activityAllowed(scopes)||!activityAllowed(actor.scopes))
        throw new MerchantWorkbenchError("auth","请核对本店经营只读权限。");
      const owner=requireFileOwner(store,actor);
      const grant=requestGrant(requireFileOwner(files,owner));
      const status=await files.status();
      if(!grant||status.connection!=="published"||status.card_published!==true||
        typeof status.binding_ref!=="string"||!/^bound_[a-f0-9]{64}$/.test(status.binding_ref))
        throw new MerchantWorkbenchError("auth","请重新核对原店。");
      const write=managementAllowed(scopes)&&managementAllowed(owner.scopes);
      return {...store.batch(args,owner.principal_id,owner.merchant_id,grant,status.binding_ref,write),
        source:"store-plan-batch",binding_ref:status.binding_ref};
    },
    [MANAGE_TOOL]:async(args,scopes,actor)=>{
      const store=options.storeActivity;
      if(!store?.manage || !managementAllowed(scopes)||!actor||!managementAllowed(actor.scopes))
        throw new MerchantWorkbenchError("auth","需要店主授权管理本店计划与内部待办。");
      const owner=requireFileOwner(store,actor);
      return store.manage(args,owner.principal_id,owner.merchant_id);
    },
    [RECORD_TOOL]: async (args,scopes,actor) => {
      const store=options.storeActivity;
      if (!store?.record || !recordsAllowed(scopes) || !actor?.scopes.includes(ACTIVITY_RECORD_SCOPE)) {
        throw new MerchantWorkbenchError("auth","本店尚未授权登记订单与跟进待办。");
      }
      const owner=requireFileOwner(store,actor);
      return store.record(args,owner.principal_id,owner.merchant_id);
    },
    [ACTIVITY_TOOL]: async (args, scopes, actor) => {
      const store = options.storeActivity;
      if (!store || !activityAllowed(scopes) || !actor?.scopes.includes(ACTIVITY_READ_SCOPE)) {
        throw new MerchantWorkbenchError("auth", "本店尚未授予经营记录只读权限。");
      }
      requireFileOwner(store,actor);
      return readStoreActivity(store,args);
    },
    ...(options.fileProducts?.observe ? {
      [OBSERVE]: async (args:Record<string,unknown>,scopes:string[]|undefined,actor:MerchantAuthorization|undefined)=>{
        const store=options.fileProducts!;
        const grant=requestGrant(requireFileOwner(store,actor));
        if(!grant||!scopes?.includes("merchant:read"))throw new MerchantWorkbenchError("auth","请核对原店读取权限。");
        if(!validObservation(args))throw new MerchantWorkbenchError("validation","请核对报告周期或磋商查询条件。");
        const state=await store.status?.();
        if(!state||state.connection!=="published"||state.card_published!==true||
           typeof state.binding_ref!=="string"||!/^bound_[0-9a-f]{64}$/.test(state.binding_ref))
          throw new MerchantWorkbenchError("unavailable","原店尚未核实。");
        try {
          return {...store.observe!(args,state.binding_ref,grant),binding_ref:state.binding_ref,source:"store-observation"};
        }catch{
          throw new MerchantWorkbenchError("unavailable","本次记录或统计暂不可核对。");
        }
      }
    } : {}),
    ...(options.fileProducts?.status ? {
      [STORE_STATUS_TOOL]: async (args: Record<string,unknown>, _scopes: string[] | undefined,
        actor: MerchantAuthorization | undefined) => {
        if (Object.keys(args).length) throw new MerchantWorkbenchError("validation", "只能核对当前已授权店铺。");
        const files = options.fileProducts!;
        const owner = requireFileOwner(files,actor);
        return { ...await files.status!(),source:"file-product-table",excel_authorized:publishAllowed(owner.scopes),
          activity_authorized:activityAllowed(owner.scopes),manage_authorized:managementAllowed(owner.scopes),record_authorized:recordsAllowed(owner.scopes),edit_authorized:editAllowed(owner.scopes),listing_authorized:visibilityAllowed(owner.scopes) };
      },
    } : {}),
    kiwi_merchant_list_products: async (args, _scopes, actor) => {
      if (options.fileProducts) {
        const store=options.fileProducts;
        if(args.migration===undefined)return readFileProducts(store,actor,"list",args);
        const owner=requireFileOwner(store,actor), grant=requestGrant(owner);
        if(args.migration!==true||args.title!==undefined||args.expires_within_days!==undefined||!store.migrationPage||!grant||
          !publishAllowed(_scopes)||!owner.scopes.includes(EXCEL_PUBLISH_SCOPE))
          throw new MerchantWorkbenchError("auth","迁移核对仅限原店授权的完整商品列表。");
        const input={...args};delete input.migration;
        const page=await readFileProducts(store,owner,"list",input);
        const ticket=store.migrationPage(grant,String(input.cursor??"0"),Number(page.count),Number(page.total));
        return {...page,...(ticket?{migration_ticket:ticket}:{})};
      }
      const { items, source } = await service.listPublicProducts();
      return { count: items.length, source, items };
    },
    kiwi_merchant_get_product: async (args, _scopes, actor) => {
      if (options.fileProducts) return readFileProducts(options.fileProducts, actor, "get", args);
      const product = await service.getPublicProduct(
        typeof args.sku === "string" ? args.sku : "",
        typeof args.merchant_id === "string" ? args.merchant_id : undefined,
      );
      return { product };
    },
    kiwi_merchant_get_inventory: async (args, _scopes, actor) => {
      if (options.fileProducts) return readFileProducts(options.fileProducts, actor, "inventory", args);
      if (Object.hasOwn(args,"verify_store")) throw new MerchantWorkbenchError("unavailable","请核对原店库存来源。");
      const snapshot = await service.getInventorySnapshot(
        typeof args.sku === "string" ? args.sku : "",
      );
      return { snapshot };
    },
    kiwi_merchant_list_a2a_negotiations: async (args, scopes) => {
      const { total, items, next_cursor } = await service.listA2aNegotiations({
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
      });
      const visible = withoutNegotiationPrice(items, scopes);
      return { total, count: visible.length, next_cursor, items: visible };
    },
    kiwi_merchant_list_human_reviews: async () => {
      const items = await service.listHumanReviews();
      return { count: items.length, items };
    },
    kiwi_merchant_get_analytics: async (args) => {
      const snapshot = await service.getAnalytics(
        typeof args.period === "string" ? args.period : undefined,
      );
      return { snapshot };
    },
    // ---- 只读运营查询（WorkBuddy 直连阶段）：运营报告 + 洽谈详情/进行中列表 ----
    kiwi_merchant_get_operations_report: async (args) => {
      const report = await service.getOperationsReport(args.period);
      return { report };
    },
    kiwi_merchant_get_a2a_negotiation: async (args, scopes) => {
      const id = typeof args.negotiation_id === "string" ? args.negotiation_id : "";
      // 金额只对显式持有 merchant:owner 的 token 返回；静态 token（scopes
      // undefined）与普通 merchant:read 都走脱敏投影。
      const owner = scopes?.includes(MERCHANT_OWNER_SCOPE) === true;
      const negotiation = owner
        ? await service.getA2aNegotiationOwnerTimeline(id)
        : await service.getA2aNegotiationTimeline(id);
      return { negotiation };
    },
    kiwi_merchant_list_active_consultations: async (_args, scopes) => {
      const items = withoutNegotiationPrice(await service.listActiveConsultations(), scopes);
      return { count: items.length, items };
    },
    ...(conversation !== undefined
      ? {
          [MERCHANT_CHAT_TOOL]: async (
            args: Record<string, unknown>,
            _scopes?: string[],
            authorization?: MerchantAuthorization,
          ) => {
            const result = await conversation!.chat(authorization, {
              message: args.message,
              conversation_id: args.conversation_id,
            });
            return { ...result };
          },
        }
      : {}),
    kiwi_merchant_prepare_product_change: async (args) => {
      const result = await service.draftProductChange({
        sku: typeof args.sku === "string" ? args.sku : "",
        changes: args.changes,
        ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        ...(typeof args.merchant_id === "string" ? { merchant_id: args.merchant_id } : {}),
      });
      return draftResultPayload(result);
    },
    // ---- V2 阶段三写闭环工具（命令记录 + 执行器；全部 merchant:write scope）----
    kiwi_merchant_prepare_product_create: async (args) =>
      commandSurface(service)
        .prepareProductCreate({
          product: args.product,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload),
    kiwi_merchant_prepare_inventory_update: async (args) => {
      // 审查 P2：类型不符直接 validation（此前哨兵 -1 静默登记无效命令）。
      if (typeof args.stock !== "number") {
        throw new MerchantWorkbenchError("validation", "stock 必须是数字（非负整数）");
      }
      if (typeof args.sku !== "string" || args.sku.trim() === "") {
        throw new MerchantWorkbenchError("validation", "sku 必须是非空字符串");
      }
      return commandSurface(service)
        .prepareInventoryUpdate({
          sku: args.sku,
          stock: args.stock,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload);
    },
    kiwi_merchant_prepare_listing_change: async (args) => {
      // 审查 P2：paused 非布尔直接拒绝——`"true" === true` 为 false 会把
      // 「下架」请求静默变成「恢复销售」，反转操作者意图。
      if (typeof args.paused !== "boolean") {
        throw new MerchantWorkbenchError(
          "validation",
          "paused 必须是布尔值（true=暂停销售，false=恢复销售）",
        );
      }
      if (typeof args.sku !== "string" || args.sku.trim() === "") {
        throw new MerchantWorkbenchError("validation", "sku 必须是非空字符串");
      }
      return commandSurface(service)
        .prepareListingChange({
          sku: args.sku,
          paused: args.paused,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload);
    },
    kiwi_merchant_prepare_review_resolve: async (args) => {
      // 审查 P2：非法枚举直接拒绝——此前非 "a2a" 一律静默落到 shopping
      // 可执行轨道（含 "A2A"/拼写错误），违背「绝不跨轨」语义。
      if (args.source_protocol !== "a2a" && args.source_protocol !== "shopping") {
        throw new MerchantWorkbenchError(
          "validation",
          'source_protocol 必须是 "a2a" 或 "shopping"',
        );
      }
      if (typeof args.source_id !== "string" || args.source_id.trim() === "") {
        throw new MerchantWorkbenchError("validation", "source_id 必须是非空字符串");
      }
      if (typeof args.resolution !== "string" || args.resolution.trim() === "") {
        throw new MerchantWorkbenchError("validation", "resolution 必须是非空字符串");
      }
      return commandSurface(service)
        .prepareReviewResolve({
          source_protocol: args.source_protocol,
          source_id: args.source_id,
          resolution: args.resolution,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload);
    },
    kiwi_merchant_prepare_policy_change: async (args) =>
      commandSurface(service)
        .preparePolicyChange({
          patch: (args.patch ?? {}) as Record<string, unknown>,
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload),
    // BUG-02：批准/拒绝已从 MCP 工具注册表移除（模型不可见不可调）——
    // 确认只经管理页面（cookie 会话 + 一次性确认凭证）。
    // ---- V2 阶段四：CSV 导入/撤回（长任务 + 幂等）与 operation 查询 ----
    kiwi_merchant_prepare_products_import: async (args) =>
      commandSurface(service)
        .prepareProductsImport({
          csv: typeof args.csv === "string" ? args.csv : "",
          ...(typeof args.idempotency_key === "string"
            ? { idempotency_key: args.idempotency_key }
            : {}),
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload),
    kiwi_merchant_prepare_products_withdraw: async (args) =>
      commandSurface(service)
        .prepareProductsWithdraw({
          skus: parseSkuList(args.skus),
          ...(typeof args.idempotency_key === "string"
            ? { idempotency_key: args.idempotency_key }
            : {}),
          ...(typeof args.reason === "string" ? { reason: args.reason } : {}),
        })
        .then(preparedPayload),
    kiwi_merchant_get_operation: async (args) => {
      const op = await commandSurface(service).getOperation(
        typeof args.operation_id === "string" ? args.operation_id : "",
      );
      return { operation: op as unknown as Record<string, unknown> };
    },
  };

  const skuParam = { type: "string", description: "商品 SKU" } as const;
  const merchantIdParam = {
    type: "string",
    description: "租户校验（可选）：提供时必须等于本商家 merchant_id",
  } as const;

  const tools: MerchantMcpToolDefinition[] = [
    ...(options.storeActivity?.batch && options.fileProducts?.status ? [{
      name:PLAN_BATCH,description:"多商品经营计划。preview 和 receipt 仅核对。准备和提交一批同类变更需店主明确要求并授权管理，任一项冲突整批不生效。",
      inputSchema:batchSchema,
    }]:[]),
    ...(options.storeActivity?.manage ? [{
      name:MANAGE_TOOL,description:"按店主明确要求管理商品经营计划，或完成、改期、取消内部待办。只操作本店，不能向客户发信或发布报价。",
      inputSchema:manageSchema,
    }]:[]),
    ...(options.storeActivity?.record ? [{
      name: RECORD_TOOL, description:"仅按店主明确要求登记线下订单或为现有销售机会建立内部待办。不能确认支付或给客户发信。",
      inputSchema:recordSchema,
    }] : []),
    ...(options.storeActivity ? [{
      name: ACTIVITY_TOOL, description: "按页查询本店待审批、经营计划、销售机会、跟进和订单状态。按单号摘要或记录编号精确核对订单。仅查询，不执行审批或支付。",
      inputSchema:activitySchema,
    }] : []),
    ...(options.fileProducts?.observe ? [{
      name:OBSERVE,description:"按本店当前授权只读核对磋商列表、时间线与 UTC 日周月报告。不会发消息或操作审批。",
      inputSchema:observeSchema,
    }]:[]),
    ...(options.fileProducts?.status ? [{
      name: STORE_STATUS_TOOL,
      description: "核对本店营业、接入、店内商品、目录名额、审批和 Excel 授权。搜索和实际询价须另行核实。",
      inputSchema: {type:"object",properties:{},additionalProperties:false},
    }] : []),
    ...(options.fileProducts?.storeNames ? [{
      name:STORE_NAME_READ, description:"核对本店内部显示名、运行时名称和当前目录名片，或只预览内部改名。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{
        action:{type:"string",enum:["read","preview"]}, display_name:{type:"string",maxLength:80}}},
    },{
      name:STORE_NAME_REVIEW,description:"只发起店内改名复核或查询回执。仅店主能在原店确认页保存，不改变公开名片。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{
        action:{type:"string",enum:["review_internal","receipt"]},
        display_name:{type:"string",maxLength:80},current_display_name:{type:"string",maxLength:80},
        current_card_name:{type:"string",maxLength:80},card_revision:{type:"integer",minimum:1},
        review_id:{type:"string",pattern:"^name_[a-f0-9]{48}$"}}},
    }]:[]),
    ...(options.fileProducts?.promotions ? [{
      name:PROMO_READ, inputSchema:promotionReadSchema,
      description:"查看本店促销或预览限时价、数量阶梯价、撤回。不会建立待办或变更报价。",
    },{
      name:PROMO_DRAFT, inputSchema:promotionDraftSchema,
      description:"按店主明确要求把已核对的方案提交待审批，必须由本人另行签名才能执行。不能群发。",
    }] : []),
    ...(options.fileProducts?.buyerTrial ? [{
      name: TRIAL_READ, inputSchema: trialSchema(false),
      description: "只读核对本店商品的买家搜索与原测试记录，不发送询价。",
    }, {
      name: TRIAL_SEND, inputSchema: trialSchema(true),
      description: "仅按店主明确授权，向刚核对的本店商品发一次固定的单价测试询价，不下单。",
    }] : []),
    ...(options.fileProducts?.staffCheck ? [{
      name: STAFF_CHECK, inputSchema: staffCheckSchema,
      description: "店主只读演练本店指定商品的八项接待表现，不发询价、不建审批、不修改商品。",
    }] : []),
    ...(options.fileProducts?.channelState ? [{
      name:channelTool, description:"仅查询本店支付宝收款开关或微信连接状态。不能修改设置、核实到账或验证消息送达。",
      inputSchema:{type:"object",required:["channel"],additionalProperties:false,properties:{
        channel:{type:"string",enum:["alipay","weixin"]},
        ...(options.fileProducts.migrationCollection||options.fileProducts.migrationWeixin?{migration_ticket:{type:"string",pattern:"^[a-f0-9]{64}$"}}:{}),
      }},
    }]:[]),
    ...(options.fileProducts?.publicInquiry ? [{
      name:INQUIRY_READ,description:"只读核验本店开放询价、接待和就绪状态。不会发送测试询价。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{action:{type:"string",enum:["status"]}}},
    },{
      name:INQUIRY_WRITE,description:"仅按店主明确要求暂停或开启开放询价。开启须接受 Kiwi 转发未注册买家询价。仅复核原回执时用 recheck。",
      inputSchema:{type:"object",required:["action","review_id"],additionalProperties:false,properties:{
        action:{type:"string",enum:["pause","enable","recheck"]},review_id:{type:"string"},terms_version:{type:"string",enum:[TERMS]},
      }},
    }]:[]),
    ...(options.fileProducts?.receptionControl ? [{
      name:receptionTool, description:"核对接待状态。仅按店主明确要求暂停新询价、续办或拒绝原恢复申请。恢复或拒绝均须本人设备确认。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{
        action:{type:"string",enum:["status","pause","resume","reject_resume"]},review_id:{type:"string"},operation_id:{type:"string"},candidate_id:{type:"string"},
      }},
    }]:[]),
    ...(options.fileProducts?.counterReview ? [{
      name:legacyCounterTool,description:"核对旧版未签名人民币还价。仅能按本人指令准备逐笔拒绝，须本人设备签名。禁止批准或报价。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{
        action:{type:"string",enum:["list","status","reject_legacy"]},cursor:{type:"string"},
        approval_id:{type:"string"},negotiation_id:{type:"string"},sku:skuParam,currency:{type:"string"},quantity:{type:"integer"},
        unit:{type:["string","null"]},buyer_offer_minor:{type:"integer"},
      }},
    },{
      name:counterTool,description:"查询签名还价、准备一笔报价批准或拒绝。仅准备，须店主完成独立设备确认并核对结果。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{
        action:{type:"string",enum:["list","status","approve_counter","reject_counter"]},cursor:{type:"string"},
        approval_id:{type:"string"},negotiation_id:{type:"string"},sku:skuParam,currency:{type:"string"},quantity:{type:"integer"},
        unit:{type:["string","null"]},buyer_offer_minor:{type:"integer"},price:{type:"string"},
      }},
    }]:[]),
    ...(options.fileProducts?.questions?[{
      name:QUESTIONS_READ,description:"按页查看本店买家待确认问题，按回执编号核对状态。无买家身份、聊天原文或答复正文。",inputSchema:questionReadSchema,
    },{
      name:QUESTIONS_CHANGE,description:"仅按店主明确指令认领、答复、关闭或撤回一条买家问题。答复供原买家查询，不主动外发。必须先核对内容及版本。",inputSchema:questionChangeSchema,
    }]:[]),
    ...(options.fileProducts?.autoQuote ? [{
      name:AUTO_READ,description:"只查本店自动报价开关、是否支持人工跟进和当前授权。",
      inputSchema:{type:"object",properties:{action:{type:"string",enum:["read"]}},required:["action"],additionalProperties:false},
    },{
      name:AUTO_SET,description:"按店主明确指令和已核对的原规则版本开关自动报价，不改商品、折扣或接待状态。",
      inputSchema:{type:"object",properties:{action:{type:"string",enum:["enable","disable"]},review_id:{type:"string",pattern:"^aq_[a-f0-9]{48}$"}},required:["action","review_id"],additionalProperties:false},
    }]:[]),
    ...(options.fileProducts?.quoteTerms ? [{
      name:TERMS_READ,description:"查看、试算全店到货交期和报价有效期。试算按当前时间计算，商品和促销截止日可能更早。",
      inputSchema:{type:"object",required:["action"],additionalProperties:false,properties:{
        action:{type:"string",enum:["read","preview"]},lead_days:{type:["number","null"],exclusiveMinimum:0},
        ttl_seconds:{type:["integer","null"],minimum:1,maximum:MAX_TTL_SECONDS}
      }},
    },{
      name:TERMS_WRITE,description:"仅按店主明确指令应用刚才试算的全店到货交期与报价有效期，不修改价格和商品库存。",
      inputSchema:{type:"object",required:["review_id"],additionalProperties:false,properties:{review_id:{type:"string"}}},
    }]:[]),
    ...(options.fileProducts?.bulk ? [{
      name:BULK_READ,description:"查单品数量门槛及还价优惠，或试算满量优惠。试算不改规则，不返回私有底价。",
      inputSchema:{type:"object",additionalProperties:false,required:["action","sku"],properties:{
        action:{type:"string",enum:["read","preview"]},sku:skuParam,bulk_threshold:{type:["integer","null"],minimum:1},
        discount_percent:{type:["integer","null"],minimum:1,maximum:100}}},
    },{
      name:BULK_WRITE,description:"按本人明确指令，应用原商品、原版本和授权范围内的批量还价试算。",
      inputSchema:{type:"object",additionalProperties:false,required:["sku","review_id"],properties:{
        sku:skuParam,review_id:{type:"string"}}},
    }]:[]),
    ...(options.fileProducts?.privateFloor?[{
      name:FLOOR_TOOL,description:"只核对原店私有底价设置入口或保存回执。不接受金额，不能查看或写入底价。",
      inputSchema:floorSchema,
    }]:[]),
    ...(options.fileProducts?.pricing ? [{
      name:pricingRead,description:"核对或试算全店默认及指定 SKU 的自动折扣上限。试算仅为公开还价边界，不提供私有底价或真实报价。",
      inputSchema:{type:"object",properties:{action:{type:"string",enum:["read","preview"]},sku:skuParam,
        discount_percent:{type:["integer","null"],minimum:0,maximum:100}},required:["action"],additionalProperties:false},
    },{
      name:pricingWrite,description:"仅按店主明确指令在授权额度内应用已核对的自动折扣规则，不修改私有底价和促销。",
      inputSchema:{type:"object",properties:{review_id:{type:"string"}},required:["review_id"],additionalProperties:false},
    }]:[]),
    ...(options.fileProducts?.visibility ? [{
      name:"kiwi_merchant_listing_status",description:"读取本店 SKU 的目录和本地接待状态、版本和可用名额。",
      inputSchema:{type:"object",properties:{sku:skuParam},required:["sku"],additionalProperties:false},
    },{
      name:visibilityName,description:"按已核实的商品版本下架或恢复原商品，不能解除平台治理限制。",
      inputSchema:{type:"object",properties:{sku:skuParam,action:{type:"string",enum:["withdraw","restore"]},
        expected_revision:{type:"string",pattern:"^sha256:[a-f0-9]{64}$"},retry:{type:"boolean"}},required:["sku","action","expected_revision"],additionalProperties:false},
    }]:[]),
    ...(options.fileProducts?.renewProduct ? [{
      name:RENEW_TOOL,description:"按本店单个商品编号和当前版本延长资料有效期。只允许明确的到期时间或延长天数，不改价、不调整库存、不重新发布。",
      inputSchema:renewalSchema,
    }]:[]),
    ...(options.fileProducts?.editProduct ? [{
      name:EDIT_TOOL,description:"按本店 SKU 和当前版本修改已上架商品。仅名称、类目变更同步公开目录。",
      inputSchema:editSchema,
    }] : []),
    ...(options.fileProducts?.verifyMigration ? [{
      name:VERIFY_MIGRATION,description:"核对桌面已读取的原店商品摘要，只记录本机迁移检查结果。不修改商品或切换入口。",
      inputSchema:migrationSchema,
    }]:[]),
    ...(options.fileProducts?.reviewPublications ? [{
      name:reviewName,description:"核对本店商品发布和上下架记录。只补记已由目录证实的结果，不重发商品，不改变经营状态。",
      inputSchema:{type:"object",properties:{},additionalProperties:false},
    }]:[]),
    ...(options.fileProducts?.savedProducts?[{
      name:SAVED_LIST,description:"只读核对已存入本店但当前目录没有记录的商品，不含撤回和平台暂停项。",
      inputSchema:{type:"object",additionalProperties:false,properties:{
        sku:{type:"string",maxLength:120},title:{type:"string",maxLength:120},cursor:{type:"string",pattern:cursorPattern},
      }},
    }]:[]),
    ...(options.fileProducts?.publishSaved?[{
      name:SAVED_PUBLISH,description:"仅为店主选中的本店商品首次上架。必须提交刚核对的 SKU 和版本，不更新已有目录记录，不更改商品表。",
      inputSchema:{type:"object",additionalProperties:false,required:["items"],properties:{
        items:{type:"array",minItems:1,maxItems:20,items:{type:"object",additionalProperties:false,required:["sku","revision"],
          properties:{sku:{type:"string",maxLength:120},revision:{type:"string",pattern:"^sha256:[a-f0-9]{64}$"},
            category:{type:"string",maxLength:120}}}},
      }},
    }]:[]),
    ...(options.fileProducts?.retryExcel ? [{
      name:retryExcelName,description:"仅按店主明确指定的原表行号重试原批次已确认失败的商品。无新文件，不修改店内表，不重发成功或待核实项。",
      inputSchema:{type:"object",additionalProperties:false,required:["batch","operation","retry_ref","rows"],properties:{
        batch:{type:"string",pattern:"^[a-f0-9]{64}$"},operation:{type:"string",pattern:"^[a-f0-9]{64}$"},
        retry_ref:{type:"string",pattern:"^[a-f0-9]{64}$"},rows:{type:"array",minItems:1,maxItems:100,uniqueItems:true,
          items:{type:"integer",minimum:1,maximum:1048576}}
      }},
    }]:[]),
    ...(options.fileProducts?.excelReceipt ? [{
      name:receiptName,description:"按本店批次核对 Excel 历史回执。仅在 verify_visibility 为 true 时另查本店公开搜索结果。绝不重发商品或发送询价。",
      inputSchema:{type:"object",properties:{batch:{type:"string",pattern:"^[a-f0-9]{64}$"},verify_visibility:{type:"boolean",enum:[true]}},required:["batch"],additionalProperties:false},
    }]:[]),
    ...(options.fileProducts?.publishExcel ? [{
      name: publishName,
      description: "仅由已授权的本机适配器传入校验后的商品列，按本店发布范围执行并返回逐行结果。",
      inputSchema: { type:"object", properties: {sheet:{type:"object"},first_batch:{type:"boolean"},update_existing:{type:"boolean"},retry_failed:{type:"boolean"}},
        required:["sheet"],additionalProperties:false },
    }] : []),
    {
      name: "kiwi_merchant_list_products",
      description: "列出商家自己的目录商品（只读；公开字段白名单，无私有底价/成本）。",
      inputSchema: { type: "object", properties: options.fileProducts ? {
        ...(options.fileProducts.migrationPage?{migration:{type:"boolean",description:"仅供迁移核对读取完整列表"}}:{}),
        title: {type:"string",maxLength:120,description:"按完整商品名查找，重名时请确认 SKU。"},
        expires_within_days:{type:"integer",minimum:0,description:"筛选已到期和未来指定天数内到期的商品资料。0 只列已到期项。"},
        cursor: { type: "string", pattern: "^[0-9]+$" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      } : {}, additionalProperties: false },
    },
    {
      name: "kiwi_merchant_get_product",
      description: "按 SKU 读取商家目录中的一个商品（只读，公开字段白名单）。",
      inputSchema: {
        type: "object",
        properties: { sku: skuParam, merchant_id: merchantIdParam },
        required: ["sku"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_get_inventory",
      description: "读取一个商品的库存快照。读取时间不代表盘点时间，空库存表示未知。",
      inputSchema: {
        type: "object",
        properties: { sku: skuParam, ...(options.fileProducts?.boundInventory ? {verify_store:{type:"boolean",enum:[true]}} : {}) },
        required: ["sku"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_list_a2a_negotiations",
      description:
        "列出商家节点的 A2A 磋商记录（结构化行：negotiation_id、相位、SKU、数量、是否达成协议、时间）；默认不投影金额。",
      inputSchema: {
        type: "object",
        properties: {
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "每页最多返回 N 笔（缺省 20，clamp 1..100）",
          },
          cursor: {
            type: "string",
            pattern: "^\\d+$",
            description: "上一页返回的 next_cursor；首页省略",
          },
          status: {
            type: "string",
            enum: ["active", "agreement", "all"],
            description: "状态过滤：active=进行中、agreement=已达成、all=全部（缺省）",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_list_human_reviews",
      description: "查看商家需要人工处理的队列（升级、超预算/超底价、转人工的磋商）。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "kiwi_merchant_get_analytics",
      description:
        "读取当前商家经营摘要（只读；指标由服务端计算。未配置指标后端时返回明确错误，不给演示数据）。",
      inputSchema: {
        type: "object",
        properties: {
          period: {
            type: "string",
            pattern: "^(?:[1-9]|[1-8][0-9]|90)d$",
            description: "UTC 统计窗口，1d 到 90d，例如 7d、14d、30d",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_get_operations_report",
      description:
        "读取商家自己的运营报告（只读；day/week/month 周期，UTC 口径，含上一周期对比）。指标不可得时明确标注 available=false 与原因，不用 0 代替。",
      inputSchema: {
        type: "object",
        properties: {
          period: {
            type: "string",
            enum: ["day", "week", "month"],
            description: "统计周期（UTC）：day=今日、week=本周、month=本月",
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_get_a2a_negotiation",
      description:
        "按 negotiation_id 读取一笔 A2A 磋商的只读时间线（双方动作、相位、人工标记）；默认不投影金额或私密策略数值，仅店主授权（merchant:owner）时返回金额。",
      inputSchema: {
        type: "object",
        properties: {
          negotiation_id: { type: "string", description: "磋商 id（negotiation_id）" },
        },
        required: ["negotiation_id"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_list_active_consultations",
      description: "列出进行中（非终态）的 A2A 磋商（只读；按最近活动倒序）。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "kiwi_merchant_prepare_product_change",
      description:
        "为一个商品变更生成审批候选（不立即执行，任何模式都不自动执行）。操作者批准后才会真正写入；只返回候选元数据。",
      inputSchema: {
        type: "object",
        properties: {
          sku: skuParam,
          changes: {
            type: "object",
            description: "计划修改的字段（title/price/stock/description 等）",
          },
          reason: { type: "string", description: "变更原因（可选）" },
          merchant_id: merchantIdParam,
        },
        required: ["sku", "changes"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_product_create",
      description:
        "登记商品创建命令（prepare：只产持久命令候选与预览，不执行）。经确认通道批准后才由执行器写入。",
      inputSchema: {
        type: "object",
        properties: {
          product: {
            type: "object",
            description: "sku/title/price/stock 必填；currency/category/tags/description 可选",
          },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["product"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_inventory_update",
      description: "登记库存调整命令（prepare：只产候选与预览，不执行）。stock 必须是非负整数。",
      inputSchema: {
        type: "object",
        properties: {
          sku: skuParam,
          stock: { type: "integer", minimum: 0, description: "新的库存数量（>= 0）" },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["sku", "stock"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_listing_change",
      description:
        "登记商品销售状态变更（F08：暂停/恢复销售）。上游不支持时返回明确「不可得」，不降级为库存写零。",
      inputSchema: {
        type: "object",
        properties: {
          sku: skuParam,
          paused: { type: "boolean", description: "true 暂停销售，false 恢复销售" },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["sku", "paused"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_review_resolve",
      description:
        "登记人工处理命令（F14 两轨路由：仅 shopping 轨可执行；A2A 轨报「不可得」——绝不跨轨调 shopping-cli resolve-review）。",
      inputSchema: {
        type: "object",
        properties: {
          source_protocol: {
            type: "string",
            enum: ["a2a", "shopping"],
            description: "磋商来源轨道",
          },
          source_id: { type: "string", description: "轨道内 id（conversation_id）" },
          resolution: { type: "string", description: "处理结论" },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["source_protocol", "source_id", "resolution"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_policy_change",
      description: "登记策略变更命令（F17：执行器写入后热生效，不重启进程；硬策略由执行器强制）。",
      inputSchema: {
        type: "object",
        properties: {
          patch: { type: "object", description: "策略变更字段（merchant_policy 键）" },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["patch"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_products_import",
      description:
        "CSV 商品导入（prepare：解析预览 + 逐行回执，不执行）。相同幂等键不重复导入；批准后逐行执行，部分成功逐项回执。",
      inputSchema: {
        type: "object",
        properties: {
          csv: {
            type: "string",
            description:
              "CSV 文本（表头 sku,title,price,stock[,currency][,category][,description]）",
          },
          idempotency_key: { type: "string", description: "幂等键（可选；缺省按 CSV 内容 hash）" },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["csv"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_prepare_products_withdraw",
      description:
        "批量撤回商品（listing 销售状态语义；prepare：只产候选，批准后执行；相同幂等键不重复撤回）。上游不支持时逐项回执明确失败。",
      inputSchema: {
        type: "object",
        properties: {
          skus: { type: "array", items: { type: "string" }, description: "要撤回的 SKU 列表" },
          idempotency_key: { type: "string", description: "幂等键（可选）" },
          reason: { type: "string", description: "变更原因（可选）" },
        },
        required: ["skus"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_merchant_get_operation",
      description:
        "查询长任务状态（operation_id；queued/running/succeeded/partially_failed/failed + 逐项回执）。",
      inputSchema: {
        type: "object",
        properties: { operation_id: { type: "string", description: "长任务 id" } },
        required: ["operation_id"],
        additionalProperties: false,
      },
    },
    ...(conversation !== undefined ? [buildMerchantChatToolDefinition()] : []),
  ];

  const call = async (
    name: string,
    args: Record<string, unknown>,
    scopes?: string[],
    authorization?: MerchantAuthorization,
  ): Promise<MerchantMcpCallResult> => {
    if (name===visibilityName) {
      try {
        const store=options.fileProducts;
        if(!store?.visibility||!visibilityAllowed(scopes)||!authorization?.scopes.includes(LISTING_SCOPE)){
          throw new MerchantWorkbenchError("auth","本店未授予上下架权限。");
        }
        const owner=requireFileOwner(store,authorization);
        if(args.action!=="withdraw"&&args.action!=="restore")throw new MerchantWorkbenchError("validation","请指定下架或恢复。");
        return okResult(await store.visibility(args,owner.principal_id),maxChars);
      } catch(err){return errorResult(err);}
    }
    if (name===RENEW_TOOL) {
      try {
        const store=options.fileProducts;
        if(!store?.renewProduct||!renewAllowed(scopes)||!renewAllowed(authorization?.scopes))
          throw new MerchantWorkbenchError("auth","需要店主单独授权商品资料续期。");
        const owner=requireFileOwner(store,authorization);
        return okResult(await store.renewProduct(args,owner.principal_id),maxChars);
      } catch(err){return errorResult(err);}
    }
    if (name===EDIT_TOOL) {
      try {
        const store=options.fileProducts;
        if(!store?.editProduct||!editAllowed(scopes)||!authorization?.scopes.includes(PRODUCT_EDIT_SCOPE)){
          throw new MerchantWorkbenchError("auth","本店未授予商品编辑权限。");
        }
        const owner=requireFileOwner(store,authorization);
        return okResult(await store.editProduct(args,owner.principal_id),maxChars);
      } catch(err){return errorResult(err);}
    }
    if(name===SAVED_LIST){
      try {
        const store=options.fileProducts;
        if(!store?.savedProducts || !scopes?.includes("merchant:read"))
          throw new MerchantWorkbenchError("auth","未授权查看本店商品。");
        const owner=requireFileOwner(store,authorization);
        return okResult(await store.savedProducts(args,owner.principal_id),maxChars);
      } catch(err){return errorResult(err);}
    }
    if (name === SAVED_PUBLISH || name === publishName || name === retryExcelName || name === receiptName || name===reviewName||name===VERIFY_MIGRATION) {
      try {
        const store = options.fileProducts;
        if (!store?.publishExcel || !publishAllowed(scopes) || !authorization?.scopes.includes(EXCEL_PUBLISH_SCOPE)) {
          throw new MerchantWorkbenchError("auth", "本店尚未授予 Excel 发布权限。");
        }
        const owner = requireFileOwner(store,authorization);
        if(name===SAVED_PUBLISH){
          if(!store.publishSaved)throw new MerchantWorkbenchError("validation","本店不支持存量商品首次上架。");
          return okResult(await store.publishSaved(args,owner.principal_id),maxChars);
        }
        if(name===VERIFY_MIGRATION){
          const grant=requestGrant(owner);
          if(!store.verifyMigration||!grant)throw new MerchantWorkbenchError("auth","本店未开启原店桌面核验。");
          return okResult(await store.verifyMigration(args,grant),maxChars);
        }
        if(name===reviewName){
          if(!store.reviewPublications||Object.keys(args).length)
            throw new MerchantWorkbenchError("validation","仅允许核对本店已登记的商品发布记录。");
          return okResult(await store.reviewPublications(owner.principal_id,true),maxChars);
        }
        if(name===retryExcelName){
          if(!store.retryExcel)throw new MerchantWorkbenchError("validation","本店不支持按原回执续办。");
          return okResult(await store.retryExcel(args,owner.principal_id),maxChars);
        }
        if(name===receiptName){
          if(!store.excelReceipt)throw new MerchantWorkbenchError("validation","本店不支持独立查单。");
          return okResult(await store.excelReceipt(args,owner.principal_id),maxChars);
        }
        return okResult(await store.publishExcel(args,owner.principal_id),maxChars);
      } catch (err) {
        return errorResult(err);
      }
    }
    if (options.fileProducts && EXTERNAL_PRODUCT_WRITES.has(name)) {
      return errorResult(new MerchantWorkbenchError("validation", "该工具不适用于本店的文件商品表。"));
    }
    const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
    if (handler === undefined) {
      // 未知工具名：带内 isError（连接器统一处理），而非 JSON-RPC 协议错误。
      return errorResult(new MerchantWorkbenchError("validation", `未知工具 ${name}`));
    }
    // scope 强制校验（服务端逐次执行，不依赖 tools/list 展示过滤）。
    const required = requiredScopeForTool(name);
    if (!scopeAllows(scopes, required)) {
      return errorResult(
        new MerchantWorkbenchError(
          "auth",
          `scope 不足：${name} 需要 ${required}（当前授权：${(scopes ?? []).join(" ") || "无"}）`,
        ),
      );
    }
    try {
      const payload = await withTimeout(handler(args, scopes, authorization), timeoutMs);
      return okResult(payload, maxChars);
    } catch (err) {
      return errorResult(err);
    }
  };

  const listTools = (scopes?: string[]): MerchantMcpToolDefinition[] =>
    tools.filter((t) => t.name===channelTool ? channelAllowed(scopes) :
      t.name === OBSERVE ? !!scopes?.includes("merchant:read") :
      t.name === STORE_NAME_READ ? !!scopes?.includes("merchant:read") :
      t.name === STORE_NAME_REVIEW ? displayAllowed(scopes) :
      t.name === PROMO_READ || t.name === PROMO_DRAFT ? promoAllowed(scopes) :
      t.name === TRIAL_READ ? !!scopes?.includes("merchant:read") :
      t.name === TRIAL_SEND ? trialAllowed(scopes) :
      t.name === STAFF_CHECK ? Boolean(scopes?.includes("merchant:read")) :
      t.name===INQUIRY_READ ? scopes?.includes("merchant:read") :
      t.name===INQUIRY_WRITE ? scopes?.includes("merchant:read")&&scopes.includes(INQUIRY_SCOPE) :
      t.name===receptionTool ? receptionAllowed(scopes) :
      t.name===legacyCounterTool ? legacyCounterAllowed(scopes):
      t.name===counterTool ? counterAllowed(scopes):
      t.name===QUESTIONS_READ ? questionsAllowed(scopes) :
      t.name===QUESTIONS_CHANGE ? responsesAllowed(scopes) :
      t.name===AUTO_READ ? Boolean(scopes?.includes("merchant:read")) :
      t.name===AUTO_SET ? autoAllowed(scopes) :
      t.name===TERMS_READ ? Boolean(scopes?.includes("merchant:read")) :
      t.name===TERMS_WRITE ? termsAllowed(scopes) :
      t.name===BULK_READ ? Boolean(scopes?.includes("merchant:read")) :
      t.name===BULK_WRITE ? bulkAllowed(scopes) :
      t.name===FLOOR_TOOL ? !!scopes?.includes("merchant:read") :
      t.name===pricingWrite ? pricingAllowed(scopes) :
      t.name===visibilityName ? visibilityAllowed(scopes) :
      t.name===RENEW_TOOL ? renewAllowed(scopes) :
      t.name===EDIT_TOOL ? editAllowed(scopes) :
      t.name === PLAN_BATCH ? activityAllowed(scopes) :
      t.name === MANAGE_TOOL ? managementAllowed(scopes) :
      t.name === RECORD_TOOL ? recordsAllowed(scopes) :
      t.name === ACTIVITY_TOOL ? activityAllowed(scopes) :
      t.name === SAVED_LIST ? Boolean(scopes?.includes("merchant:read")) :
      t.name === SAVED_PUBLISH ? publishAllowed(scopes) :
      t.name === VERIFY_MIGRATION ? Boolean(options.fileProducts?.verifyMigration && publishAllowed(scopes)) :
      t.name === reviewName ? Boolean(options.fileProducts?.reviewPublications && publishAllowed(scopes)) :
      t.name === retryExcelName ? Boolean(options.fileProducts?.retryExcel && publishAllowed(scopes)) :
      t.name === receiptName ? Boolean(options.fileProducts?.excelReceipt && publishAllowed(scopes)) :
      t.name === publishName ? publishAllowed(scopes) :
      (!options.fileProducts || !EXTERNAL_PRODUCT_WRITES.has(t.name)) &&
      scopeAllows(scopes, requiredScopeForTool(t.name)));

  return { tools, listTools, call };
}
