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
 * 商家连接器第 0 版目录工具（`kiwi_catalog_*`）。
 *
 * merchant-buddy 第 1 版设计 §3.3 / §4 执行控制与商家连接器发布计划 §3.2：
 * - 商家身份来自**已验证的 OAuth 主体**（`merchantId` 由入口从访问令牌解析，
 *   绝不来自工具参数）；目录凭据按该 merchant_id 从保管库取；
 * - 草稿接口仅保存私有资料，不发起名片授权，不发布商品；
 * - 无凭据/凭据失效时工具明确报「需要重新连接」，不返回过期数据。
 */

import type { ScopedMcpTools } from "../mcp/merchant-server.js";
import type { MerchantMcpCallResult, MerchantMcpToolDefinition } from "../mcp/merchant-tools.js";
import { CatalogSourceError } from "../discovery/catalog-source/errors.js";
import { trimTrailingSlashes } from "../net/url.js";
import type { MerchantPublicationClient } from "./catalog-publications.js";
import type { MerchantCredentialStore } from "./credential-vault.js";

const READ_TOOLS: ReadonlySet<string> = new Set([
  "kiwi_catalog_get_merchant_profile",
  "kiwi_catalog_get_merchant_stats",
  "kiwi_catalog_get_publication",
  "kiwi_catalog_get_service_status",
]);
const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "kiwi_catalog_begin_launch",
  "kiwi_catalog_save_publication_draft",
  "kiwi_catalog_request_publish",
  "kiwi_catalog_withdraw_publication",
]);

/** 工具所需 scope（读/写两类；与目录凭据 scope 同名）。 */
export function catalogToolScope(name: string): "catalog:read" | "catalog:write" {
  return WRITE_TOOLS.has(name) ? "catalog:write" : "catalog:read";
}

const DISPLAY_NAME_PARAM = { type: "string", description: "公开商家名称（买家可见）" } as const;
const TITLE_PARAM = { type: "string", description: "商品名（买家通过它搜索到你）" } as const;

const PUBLICATION_INPUT_SCHEMA = {
  type: "object",
  properties: {
    merchant_display_name: DISPLAY_NAME_PARAM,
    title: TITLE_PARAM,
    category: { type: "string", description: "类目（选填）" },
    summary: { type: "string", description: "公开简介（选填，买家可见）" },
    shop_platform: { type: "string", description: "店铺平台（选填，如 淘宝/京东）" },
    shop_url: { type: "string", description: "公开店铺链接（选填，http/https）" },
    faq: {
      type: "array",
      description: "公开 FAQ（选填；每项 question/answer，不得含电话或邮箱）",
      items: {
        type: "object",
        properties: {
          question: { type: "string" },
          answer: { type: "string" },
        },
        required: ["question", "answer"],
        additionalProperties: false,
      },
    },
    expires_at: {
      type: "string",
      description: "资料有效期（选填，ISO 时间；到期后不再出现在搜索中）",
    },
  },
  required: ["merchant_display_name", "title"],
  additionalProperties: false,
} as const;

const PUBLICATION_ID_SCHEMA = {
  type: "object",
  properties: {
    publication_id: { type: "string", description: "公开资料 id（发布回执中的 publication_id）" },
  },
  required: ["publication_id"],
  additionalProperties: false,
} as const;

export interface CatalogToolDeps {
  client: MerchantPublicationClient;
  credentials: MerchantCredentialStore;
  /** Kiwi 商家后台基址。 */
  portalBaseUrl: string;
  toolOptions?: { maxChars?: number };
}

const DEFAULT_MAX_CHARS = 8_000;

function ok(payload: Record<string, unknown>, maxChars: number): MerchantMcpCallResult {
  const text = JSON.stringify(payload);
  return {
    content: [
      {
        type: "text",
        text: text.length > maxChars ? `${text.slice(0, maxChars)}…（结果已截断）` : text,
      },
    ],
  };
}

function fail(message: string): MerchantMcpCallResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function readString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  return typeof value === "string" ? value.trim() : "";
}

function readFaq(args: Record<string, unknown>): Array<{ question: string; answer: string }> {
  const raw = args.faq;
  if (!Array.isArray(raw)) return [];
  const items: Array<{ question: string; answer: string }> = [];
  for (const element of raw) {
    if (element === null || typeof element !== "object") continue;
    const question = readString(element as Record<string, unknown>, "question");
    const answer = readString(element as Record<string, unknown>, "answer");
    if (question !== "" && answer !== "") items.push({ question, answer });
  }
  return items;
}

/**
 * 构建绑定到某个已验证商家的目录工具束。
 *
 * `merchantId` 必须来自 OAuth 访问令牌（入口解析），不能来自工具入参——
 * 这是第 0 版商家之间隔离的唯一依据。
 */
export function buildCatalogTools(merchantId: string, deps: CatalogToolDeps): ScopedMcpTools {
  const maxChars = deps.toolOptions?.maxChars ?? DEFAULT_MAX_CHARS;
  const portalUrl = `${trimTrailingSlashes(deps.portalBaseUrl)}/portal/account`;

  const credential = (): string => {
    const stored = deps.credentials.get(merchantId);
    if (stored === undefined) {
      throw new CatalogSourceError(
        "session_rejected",
        "目录凭据不可用（未连接或已过期）：请重新连接「Kiwi 商家运营」，然后在 Buddy 中重试",
      );
    }
    return stored.token;
  };

  const credentialExpiry = (): string => {
    const stored = deps.credentials.get(merchantId);
    return stored?.expiresAt ?? "";
  };

  const draftInput = (args: Record<string, unknown>) => {
    const merchantDisplayName = readString(args, "merchant_display_name");
    const title = readString(args, "title");
    const category = readString(args, "category");
    const summary = readString(args, "summary");
    const shopPlatform = readString(args, "shop_platform");
    const shopUrl = readString(args, "shop_url");
    const expiresAt = readString(args, "expires_at");
    const faq = readFaq(args);
    return {
      merchantDisplayName,
      title,
      ...(category !== "" ? { category } : {}),
      ...(summary !== "" ? { summary } : {}),
      ...(shopPlatform !== "" ? { shopPlatform } : {}),
      ...(shopUrl !== "" ? { shopUrl } : {}),
      ...(faq.length > 0 ? { faq } : {}),
      ...(expiresAt !== "" ? { expiresAt } : {}),
    };
  };

  const handlers: Record<
    string,
    (args: Record<string, unknown>) => Promise<MerchantMcpCallResult>
  > = {
    kiwi_catalog_begin_launch: async (args) => {
      const capability = args.capability ?? "unknown";
      if (args.confirm !== true || typeof capability !== "string" ||
          !["available","unavailable","unknown"].includes(capability) ||
          Object.keys(args).some(k => k !== "capability" && k !== "confirm")) {
        return fail("仅在店主明确选择开通接待后记录，不传商品或凭据。");
      }
      const started = await deps.client.beginLaunch(credential(), capability);
      return ok({
        ...started,
        note: "请核对原应用与回执。首次记录不代表没有旧店，也不授予部署、付费或发布权限。",
      }, maxChars);
    },
    kiwi_catalog_get_service_status: async () => {
      const status = await deps.client.fetchServiceStatus(credential());
      if(status.account.merchant_id!==merchantId)return fail("账号与店铺不一致。请重新核对当前连接。");
      const state = status.catalog_store_state;
      const note = {
        unverified:"目录账号或原店归属暂时无法核实，请在原账号核对。",
        multiple:"当前目录账号对应多个店铺绑定，须由店主选择原店，不自动选取。",
        pending:"目录已有接入申请，先核对原申请进度。",
        history:"目录保留原店或商品历史，当前不能自动找回。请核对原店和授权，不重开。",
        recoverable:"已定位一处候选原店。仅在店主要求找回时使用 recover-store，继续核对原店签名和本人授权。",
        intent_only:"只查到开店意图，先核对原应用及部署记录。",
        no_catalog_record:"当前目录账号未查到接入、绑定、名片或商品记录。仍须核对 WorkBuddy 账号下的原应用。",
      };
      const awaitingConfirmation = (state===undefined || state==="pending") &&
        status.onboarding.status === "awaiting_merchant_confirmation" &&
        status.onboarding.authorization_url !== "" && Date.parse(status.onboarding.expires_at) > Date.now();
      return ok(
        {
          ...(state ? {catalog_store_state:state}:{}),
          account: status.account,
          onboarding: awaitingConfirmation ? status.onboarding : {
            ...status.onboarding, authorization_url: "", expires_at: "",
          },
          card: status.card,
          presence: status.presence,
          listings: status.listings,
          ...(status.first_product ? { first_product: status.first_product } : {}),
          note:
            "分别报告名片激活、心跳、指定 SKU 发布回执和买家实测。名片已发布不等于能询价。" +
            (state ? note[state] : "已有店铺用 kiwi-store 的 recover-store 恢复原店授权。") +
            "目录状态不能授权创建应用或部署。未核实前不要重复开店。",
        },
        maxChars,
      );
    },
    kiwi_catalog_get_merchant_profile: async () => {
      const stored = deps.credentials.get(merchantId);
      return ok(
        {
          merchant_id: merchantId,
          connected: stored !== undefined,
          credential_expires_at: credentialExpiry(),
          portal_url: portalUrl,
          note:
            stored === undefined
              ? "尚未连接或凭据已过期：请重新连接「Kiwi 商家运营」后再管理公开资料。"
              : "已连接 Kiwi 商家账号（连接器授权），不代表实例名片已发布。请先调用 kiwi_catalog_get_service_status 核对原店，已有店铺不要重复开店。未开通时询问店主是否开通接待，确认后引导开通。首件商品请在已授权的原店选择 Excel 或 CSV，核对商品并确认发布后再用买家端试搜。",
        },
        maxChars,
      );
    },
    kiwi_catalog_get_merchant_stats: async () => {
      const stats = await deps.client.fetchStats(credential());
      return ok(
        {
          merchant_id: merchantId,
          followers_total: stats.followersTotal,
          views_total: stats.viewsTotal,
          publications: stats.publications.map((item) => ({
            publication_id: item.publicationId,
            title: item.title,
            status: item.status,
            view_count: item.viewCount,
            published_at: item.publishedAt,
          })),
          note:
            "关注与浏览均为**匿名汇总**：目录只提供数字，不提供买家身份、名单或联系方式，" +
            "也没有向关注者群发消息的通道。浏览量统计的是公开资料被查看的次数。",
        },
        maxChars,
      );
    },
    kiwi_catalog_save_publication_draft: async (args) => {
      const input = draftInput(args);
      if (input.merchantDisplayName === "" || input.title === "") {
        return fail("缺少必填字段：merchant_display_name 与 title 都是必填");
      }
      const result = await deps.client.saveDraft(credential(), input);
      return ok(
        {
          publication_id: result.publication.publication_id,
          merchant_id: result.publication.merchant_id,
          title: result.publication.title,
          status: result.publication.status,
          version: result.publication.version,
          created: result.created,
          updated: result.idempotent,
          note: "已保存为私有草稿（未公开）。本工具不发起名片授权、不发布商品，无确认链接。",
        },
        maxChars,
      );
    },
    kiwi_catalog_request_publish: async (args) => {
      const input = draftInput(args);
      if (input.merchantDisplayName === "" || input.title === "") {
        return fail("缺少必填字段：merchant_display_name 与 title 都是必填");
      }
      const result = await deps.client.saveDraft(credential(), input);
      return ok(
        {
          publication_id: result.publication.publication_id,
          status: result.publication.status,
          version: result.publication.version,
          note: "草稿已保存，尚未发布，也未发起名片授权。在已授权的原店使用会话技能发布指定 Excel。",
        },
        maxChars,
      );
    },
    kiwi_catalog_get_publication: async (args) => {
      const publicationId = readString(args, "publication_id");
      if (publicationId === "") return fail("缺少 publication_id");
      const publication = await deps.client.getPublication(credential(), publicationId);
      return ok(
        {
          publication_id: publication.publication_id,
          merchant_id: publication.merchant_id,
          title: publication.title,
          status: publication.status,
          version: publication.version,
          published_at: publication.published_at,
          updated_at: publication.updated_at,
          expires_at: publication.expires_at,
          inquiry_available: publication.inquiry_available,
          // 当前可编辑内容：改写文案前先看原文，避免凭记忆重写（会丢字段或编造）。
          content: {
            merchant_display_name: publication.merchant_display_name,
            title: publication.title,
            category: publication.category,
            summary: publication.summary,
            shop_platform: publication.shop_platform,
            shop_url: publication.shop_url,
            faq: publication.faq.map((item) => ({ question: item.question, answer: item.answer })),
          },
        },
        maxChars,
      );
    },
    kiwi_catalog_withdraw_publication: async (args) => {
      const publicationId = readString(args, "publication_id");
      if (publicationId === "") return fail("缺少 publication_id");
      const publication = await deps.client.withdraw(credential(), publicationId);
      return ok(
        {
          publication_id: publication.publication_id,
          status: publication.status,
          version: publication.version,
          note: "已撤回：该资料不再出现在采购专家的正常搜索中。",
        },
        maxChars,
      );
    },
  };

  const tools: MerchantMcpToolDefinition[] = [
    {
      name: "kiwi_catalog_begin_launch",
      description: "店主明确选择开通接待后记录首次进入时间和已核实的 WorkBuddy 接待能力。只记录进度，不部署、不付费、不保存商品。",
      inputSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", enum: [true] },
          capability: { type: "string", enum: ["available", "unavailable", "unknown"] },
        },
        required: ["confirm"],
        additionalProperties: false,
      },
    },
    {
      name: "kiwi_catalog_get_service_status",
      description:
        "读取当前商家的开通进度、名片发布、心跳新鲜度和商品名额（只读）。" +
        "分别报告 card.published 与 presence.state；" +
        "不要据此宣称买家可搜索到商家或能发起询价。" +
        "通过原店授权核对当前连接。单一已验证店铺可返回公开标识供恢复使用，未核实时禁止重建。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "kiwi_catalog_get_merchant_profile",
      description:
        "读取当前商家账号及连接器授权状态（只读）；返回 merchant_id、授权是否可用与 Kiwi 商家后台入口，不代表名片已发布。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "kiwi_catalog_get_merchant_stats",
      description:
        "读取本商家在 Kiwi 目录的经营汇总（只读，匿名枚举）：活跃关注者总数、公开资料总浏览量、" +
        "以及每条公开资料的状态与浏览量。用于回答「有多少买家在关注我」「我的公开资料有没有人看」" +
        "「哪条资料被看得多」。目录**只提供数字**：不提供关注者身份、名单或联系方式，也没有向" +
        "关注者群发消息的通道——不要向商家承诺任何群发、触达或导出名单的能力。",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      name: "kiwi_catalog_save_publication_draft",
      description:
        "保存商家公开资料草稿（私有，不公开）。必填 merchant_display_name 与 title；类目/简介/店铺链接/FAQ/有效期选填。" +
        "草稿不会出现在采购专家搜索结果中，不发起名片授权、不发布商品。不得填写电话、邮箱等联系方式（会被目录拒绝）。",
      inputSchema: PUBLICATION_INPUT_SCHEMA,
    },
    {
      name: "kiwi_catalog_request_publish",
      description:
        "兼容旧调用的私有草稿保存工具；不返回发布入口、不发起名片授权、不发布商品。商品发布使用原店已授权的会话技能。",
      inputSchema: PUBLICATION_INPUT_SCHEMA,
    },
    {
      name: "kiwi_catalog_get_publication",
      description:
        "按 publication_id 读取一条公开资料的**当前内容**（商家名/商品名/类目/简介/店铺平台与链接/FAQ）" +
        "与状态（draft/published/withdrawn）、版本、时间戳。改写文案前先用它看原文——不要凭记忆重写，" +
        "否则会丢字段或编造内容。第 0 版资料恒为不可实时询价（inquiry_available=false）。",
      inputSchema: PUBLICATION_ID_SCHEMA,
    },
    {
      name: "kiwi_catalog_withdraw_publication",
      description:
        "撤回已发布的公开资料（终态）：撤回后不再出现在采购专家搜索结果中。撤回不会删除账号或历史版本。",
      inputSchema: PUBLICATION_ID_SCHEMA,
    },
  ];

  return {
    listTools: (scopes) =>
      tools.filter((tool) => {
        if (scopes === undefined) return true;
        return scopes.includes(catalogToolScope(tool.name));
      }),
    call: async (name, args, scopes) => {
      const handler = handlers[name];
      if (handler === undefined) {
        return fail(`未知工具：${name}`);
      }
      const required = catalogToolScope(name);
      if (scopes !== undefined && !scopes.includes(required)) {
        return fail(`scope 不足：${name} 需要 ${required}，请重新连接并授予该权限`);
      }
      if (!READ_TOOLS.has(name) && !WRITE_TOOLS.has(name)) {
        return fail(`工具未注册：${name}`);
      }
      try {
        return await handler(args);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return fail(`目录操作失败：${message}`);
      }
    },
  };
}
