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
 * 商家连接器入口 → kiwi-catalog 商家公开资料客户端（写侧，凭据为 `cmt_…`）。
 *
 *   POST {base}/v1/merchant-publications                （action=draft|publish）
 *   GET  {base}/v1/merchant-publications/{id}
 *   POST {base}/v1/merchant-publications/{id}/withdraw
 *
 * 契约来源：kiwi-catalog 仓 kiwi_catalog/services/merchant_publications.py 的
 * validate_payload / public_projection（schema v29+，M0 工作包 A）。
 *
 * 硬边界：
 *   - merchant_id 由目录按凭据绑定决定，**客户端永远不传**；
 *   - 本客户端只把 `action=draft` 用于常规保存；`publish` 只应由商家在门户
 *     确认页触发（入口不替商家确认，见第 1 版设计 §3.3 / §4 执行控制）；
 *   - 出站加固与既有 catalog 客户端一致：不跟随重定向、超时、响应字段校验。
 */

import { PRODUCT_VERSION } from "../product-cli.js";
import { isRedirectResponse, readJsonBody } from "../net/safe-http.js";
import { CatalogSourceError } from "../discovery/catalog-source/errors.js";
import { validateBaseUrl } from "../discovery/catalog-source/source.js";

const DEFAULT_TIMEOUT_MS = 15_000;

/** 商家公开资料（目录公开投影；写路径同样返回该投影）。 */
export interface MerchantPublicationView {
  readonly publication_id: string;
  readonly merchant_id: string;
  readonly merchant_display_name: string;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly shop_platform: string;
  readonly shop_url: string;
  readonly faq: ReadonlyArray<{ question: string; answer: string }>;
  readonly source_kind: string;
  readonly status: string;
  readonly version: number;
  readonly published_at: string;
  readonly expires_at: string;
  readonly updated_at: string;
  readonly inquiry_available: false;
}

export interface PublicationDraftInput {
  merchantDisplayName: string;
  title: string;
  category?: string;
  summary?: string;
  shopPlatform?: string;
  shopUrl?: string;
  faq?: ReadonlyArray<{ question: string; answer: string }>;
  expiresAt?: string;
}

/** 汇总里的一条公开资料（不含正文——正文由 `getPublication` 单独取）。 */
export interface MerchantStatsPublication {
  readonly publicationId: string;
  readonly title: string;
  readonly status: string;
  readonly viewCount: number;
  readonly publishedAt: string;
}

/**
 * 商家经营汇总（匿名聚合）。目录只给数字，不给买家身份或名单。
 */
export interface MerchantStats {
  readonly followersTotal: number;
  readonly viewsTotal: number;
  readonly publications: ReadonlyArray<MerchantStatsPublication>;
}

/** 商家当前上云/名片/心跳/商品名额状态，只读自 Catalog。 */
export interface MerchantServiceStatus {
  /** Catalog-account evidence only. Never establishes WorkBuddy ownership. */
  /** Private correlation only. Never forward this as an MCP result or as authorization. */
  readonly opening_ref?: string;
  readonly catalog_store_state?: "unverified" | "multiple" | "pending" | "history" | "recoverable" |
    "intent_only" | "no_catalog_record";
  readonly first_product?: Partial<Record<
    "started_at" | "saved_at" | "published_at" | "found_at" | "received_at" | "customer_at", string | null
  >>;
  readonly account: { readonly merchant_id: string; readonly merchant_name?: string; readonly email_verified: boolean };
  readonly onboarding: {
    readonly status:
      | "not_started"
      | "awaiting_merchant_confirmation"
      | "binding"
      | "published"
      | "paused"
      | "failed";
    readonly authorization_url: string;
    readonly expires_at: string;
  };
  readonly card: {
    readonly agent_id?:string;
    readonly binding_ref?:string;
    readonly card_revision?:number;
    readonly published: boolean;
    readonly origin: string;
    readonly verification_level: string;
  };
  readonly presence: {
    readonly state: "fresh" | "stale" | "unknown";
    readonly last_seen_at: string;
  };
  readonly listings: {
    readonly used: number;
    readonly total: number;
    readonly plan: string | null;
    /** Display label from the catalog plan table; absent on older catalogs. */
    readonly plan_label?: string | null;
  };
}

export interface PublicationSaveResult {
  readonly publication: MerchantPublicationView;
  readonly created: boolean;
  readonly idempotent: boolean;
}

function asRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new CatalogSourceError(
      "response_invalid",
      `merchant-publications response is missing object field "${field}"`,
    );
  }
  return value as Record<string, unknown>;
}

function asString(record: Record<string, unknown>, field: string): string {
  return typeof record[field] === "string" ? (record[field] as string) : "";
}

function toPublication(value: unknown): MerchantPublicationView {
  const record = asRecord(value, "publication");
  const faq = Array.isArray(record.faq)
    ? record.faq.map((item) => {
        const entry = asRecord(item, "publication.faq[]");
        return { question: asString(entry, "question"), answer: asString(entry, "answer") };
      })
    : [];
  const publicationId = asString(record, "publication_id");
  const merchantId = asString(record, "merchant_id");
  if (publicationId === "" || merchantId === "") {
    throw new CatalogSourceError(
      "response_invalid",
      "merchant-publications response is missing publication_id or merchant_id",
    );
  }
  if (record.inquiry_available !== false) {
    // 第 0 版公开资料恒不可实时询价；为 true 视为协议级违规（不得向上传播）。
    throw new CatalogSourceError(
      "contract_violation",
      "merchant-publications projected inquiry_available must be false",
    );
  }
  return {
    publication_id: publicationId,
    merchant_id: merchantId,
    merchant_display_name: asString(record, "merchant_display_name"),
    title: asString(record, "title"),
    category: asString(record, "category"),
    summary: asString(record, "summary"),
    shop_platform: asString(record, "shop_platform"),
    shop_url: asString(record, "shop_url"),
    faq,
    source_kind: asString(record, "source_kind"),
    status: asString(record, "status"),
    version: typeof record.version === "number" ? record.version : 0,
    published_at: asString(record, "published_at"),
    expires_at: asString(record, "expires_at"),
    updated_at: asString(record, "updated_at"),
    inquiry_available: false,
  };
}

export interface MerchantPublicationClientDeps {
  /** Catalog 服务根 URL。 */
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class MerchantPublicationClient {
  private readonly baseUrl: string;
  private readonly deps: MerchantPublicationClientDeps;

  constructor(deps: MerchantPublicationClientDeps) {
    this.baseUrl = validateBaseUrl(deps.baseUrl);
    this.deps = deps;
  }

  /** 保存草稿（action=draft；发布不由入口执行）。 */
  async saveDraft(token: string, input: PublicationDraftInput): Promise<PublicationSaveResult> {
    const body = await this.request(token, "POST", "/v1/merchant-publications", {
      action: "draft",
      merchant_display_name: input.merchantDisplayName,
      title: input.title,
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      ...(input.shopPlatform !== undefined ? { shop_platform: input.shopPlatform } : {}),
      ...(input.shopUrl !== undefined ? { shop_url: input.shopUrl } : {}),
      ...(input.faq !== undefined ? { faq: input.faq } : {}),
      ...(input.expiresAt !== undefined ? { expires_at: input.expiresAt } : {}),
    });
    return {
      publication: toPublication(body.publication),
      created: body.created === true,
      idempotent: body.idempotent === true,
    };
  }

  async getPublication(token: string, publicationId: string): Promise<MerchantPublicationView> {
    const body = await this.request(
      token,
      "GET",
      `/v1/merchant-publications/${encodeURIComponent(publicationId)}`,
    );
    return toPublication(body.publication);
  }

  async withdraw(token: string, publicationId: string): Promise<MerchantPublicationView> {
    const body = await this.request(
      token,
      "POST",
      `/v1/merchant-publications/${encodeURIComponent(publicationId)}/withdraw`,
      {},
    );
    return toPublication(body.publication);
  }

  /**
   * 商家本人的匿名经营汇总（只读）：关注者总数 + 公开资料浏览量明细。
   *
   * 目录侧该接口的设计是**只回聚合数字**——不返回买家身份、不返回关注列表、也
   * 不提供向关注者发消息的通道（kiwi-catalog `publication_stats` 的契约）。
   * 本方法只透出聚合数与资料本身的可公开字段，响应里的其它内容不进入返回值，
   * 也就不会进模型上下文。
   */
  async fetchStats(token: string): Promise<MerchantStats> {
    const body = await this.request(token, "GET", "/v1/merchant-publications/stats");
    const stats = asRecord(body.stats, "stats");
    const followersTotal = stats.followers_total;
    const viewsTotal = stats.views_total;
    if (typeof followersTotal !== "number" || !Number.isFinite(followersTotal) || followersTotal < 0) {
      throw new CatalogSourceError(
        "response_invalid",
        "merchant-publications stats response is missing a non-negative numeric followers_total",
      );
    }
    if (typeof viewsTotal !== "number" || !Number.isFinite(viewsTotal) || viewsTotal < 0) {
      throw new CatalogSourceError(
        "response_invalid",
        "merchant-publications stats response is missing a non-negative numeric views_total",
      );
    }
    const rawPublications = stats.publications;
    const publications: MerchantStatsPublication[] = [];
    if (Array.isArray(rawPublications)) {
      for (const item of rawPublications) {
        const record = asRecord(item, "stats.publications[]");
        publications.push({
          publicationId: asString(record, "publication_id"),
          title: asString(record, "title"),
          status: asString(record, "status"),
          viewCount:
            typeof record.view_count === "number" && Number.isFinite(record.view_count)
              ? record.view_count
              : 0,
          publishedAt: asString(record, "published_at"),
        });
      }
    }
    return { followersTotal, viewsTotal, publications };
  }

  /** Idempotent merchant intent. Never forward a draft, merchant id or private credential in the body. */
  async beginLaunch(token: string, capability: string): Promise<{first: boolean; started_at: string}> {
    const result = await this.request(token, "POST", "/v1/accounts/me/launch", {capability});
    if (result.ok !== true || typeof result.first !== "boolean" || typeof result.started_at !== "string" ||
        !Number.isFinite(Date.parse(result.started_at))) {
      throw new CatalogSourceError("response_invalid", "无法确认开通进度，请先核对原应用。");
    }
    return { first: result.first, started_at: result.started_at };
  }

  async fetchServiceStatus(token: string): Promise<MerchantServiceStatus> {
    const body = await this.request(token, "GET", "/v1/accounts/me/service-status");
    const account = asRecord(body.account, "account");
    const onboarding = asRecord(body.onboarding, "onboarding");
    const card = asRecord(body.card, "card");
    const presence = asRecord(body.presence, "presence");
    const listings = asRecord(body.listings, "listings");
    const onboardingStatuses = new Set([
      "not_started",
      "awaiting_merchant_confirmation",
      "binding",
      "published",
      "paused",
      "failed",
    ]);
    const presenceStates = new Set(["fresh", "stale", "unknown"]);
    const status = asString(onboarding, "status");
    const presenceState = asString(presence, "state");
    const used = listings.used;
    const total = listings.total;
    if (
      asString(account, "merchant_id") === "" ||
      typeof account.email_verified !== "boolean" ||
      !onboardingStatuses.has(status) ||
      !presenceStates.has(presenceState) ||
      typeof card.published !== "boolean" ||
      typeof used !== "number" || !Number.isSafeInteger(used) || used < 0 ||
      typeof total !== "number" || !Number.isSafeInteger(total) || total < 0 ||
      !(typeof listings.plan === "string" || listings.plan === null) ||
      !(
        listings.plan_label === undefined ||
        typeof listings.plan_label === "string" ||
        listings.plan_label === null
      )
    ) {
      throw new CatalogSourceError("response_invalid", "service-status response violates its schema");
    }
    const authorizationUrl = asString(onboarding, "authorization_url");
    if (authorizationUrl !== "") {
      let parsed: URL;
      try {
        parsed = new URL(authorizationUrl);
      } catch {
        throw new CatalogSourceError("response_invalid", "service-status authorization_url is invalid");
      }
      const configuredOrigin = new URL(this.baseUrl).origin;
      if (
        parsed.origin !== configuredOrigin ||
        !/^\/portal\/connect\/[A-Za-z0-9_-]+$/.test(parsed.pathname) ||
        parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== ""
      ) {
        throw new CatalogSourceError("response_invalid", "service-status authorization_url is not a Catalog page URL");
      }
    }
    const first: NonNullable<MerchantServiceStatus["first_product"]> = {};
    if (body.first_product !== undefined) {
      const progress = asRecord(body.first_product, "first_product");
      for (const key of ["started_at", "saved_at", "published_at", "found_at", "received_at", "customer_at"] as const) {
        const value = progress[key];
        if (value === null || (typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.+Z-]{8,30}$/.test(value)
          && Number.isFinite(Date.parse(value)))) first[key] = value;
      }
    }
    const state = body.catalog_store_state;
    const modern = state !== undefined;
    const reference = body.opening_ref;
    if (reference !== undefined && (typeof reference !== "string" || !/^sha256:[a-f0-9]{64}$/.test(reference) ||
        state !== "pending" || account.email_verified !== true || status !== "not_started" || authorizationUrl ||
        asString(onboarding, "expires_at") || card.published || asString(card, "origin") || used !== 0))
      throw new CatalogSourceError("response_invalid", "inconsistent Catalog opening reference");
    const recoverable = state === "recoverable";
    const target = typeof card.agent_id==="string" && /^cagt_[a-zA-Z0-9_-]{1,90}$/.test(card.agent_id) &&
      account.email_verified===true && status==="published" && card.published===true;
    if ((modern && (typeof state!=="string" ||
        !["unverified","multiple","pending","history","recoverable","intent_only","no_catalog_record"].includes(state))) ||
        (recoverable && (!target || typeof card.binding_ref!=="string" ||
          !/^bound_[a-f0-9]{64}$/.test(card.binding_ref) || !Number.isSafeInteger(card.card_revision) ||
          Number(card.card_revision)<1 || !asString(card,"origin"))) ||
        (!recoverable && (card.binding_ref!==undefined || card.card_revision!==undefined ||
          (modern && card.agent_id!==undefined))) ||
        ((state==="no_catalog_record" || state==="intent_only") &&
          (status!=="not_started" || card.published || used>0 || authorizationUrl!=="" || asString(card,"origin")!=="")))
      throw new CatalogSourceError("response_invalid","inconsistent Catalog store history");
    return {
      ...(reference === undefined ? {} : { opening_ref: reference }),
      ...(modern ? {catalog_store_state:state as MerchantServiceStatus["catalog_store_state"]} : {}),
      ...(body.first_product === undefined ? {} : { first_product: first }),
      account: {
        merchant_id: asString(account, "merchant_id"),
        ...(asString(account, "merchant_name") ? { merchant_name: asString(account, "merchant_name") } : {}),
        email_verified: account.email_verified,
      },
      onboarding: {
        status: status as MerchantServiceStatus["onboarding"]["status"],
        authorization_url: authorizationUrl,
        expires_at: asString(onboarding, "expires_at"),
      },
      card: {
        ...(target && (!modern || recoverable) ? {agent_id:card.agent_id as string} : {}),
        ...(recoverable ? {binding_ref:card.binding_ref as string,card_revision:card.card_revision as number}:{}),
        published: card.published,
        origin: modern && !recoverable ? "" : asString(card, "origin"),
        verification_level: asString(card, "verification_level"),
      },
      presence: {
        state: presenceState as MerchantServiceStatus["presence"]["state"],
        last_seen_at: asString(presence, "last_seen_at"),
      },
      listings: {
        used,
        total,
        plan: listings.plan as string | null,
        // Keep older catalog responses byte-compatible: only include the field
        // when the catalog actually sent it (string or explicit null).
        ...(typeof listings.plan_label === "string"
          ? { plan_label: listings.plan_label }
          : listings.plan_label === null
            ? { plan_label: null }
            : {}),
      },
    };
  }

  private async request(
    token: string,
    method: "GET" | "POST",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (typeof token !== "string" || token.trim() === "") {
      throw new CatalogSourceError(
        "invalid_input",
        "merchant publication request requires a merchant credential",
      );
    }
    const fetchImpl = this.deps.fetchImpl ?? globalThis.fetch;
    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let raw: unknown;
    try {
      try {
        response = await fetchImpl(url, {
          method,
          redirect: "manual",
          signal: controller.signal,
          headers: {
            accept: "application/json",
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            authorization: `Bearer ${token}`,
            "user-agent": `kiwi-merchant-entry/${PRODUCT_VERSION}`,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (err) {
        const name = (err as { name?: string } | null)?.name;
        const detail = err instanceof Error ? err.message : String(err);
        throw new CatalogSourceError(
          "request_failed",
          name === "AbortError"
            ? `kiwi-catalog merchant request timed out after ${timeoutMs}ms: ${url}`
            : `kiwi-catalog merchant request failed: ${url} (${detail})`,
        );
      }
      if (isRedirectResponse(response)) {
        throw new CatalogSourceError(
          "request_failed",
          `kiwi-catalog merchant request must not follow redirects (HTTP ${response.status} from ${url})`,
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new CatalogSourceError(
          "session_rejected",
          `kiwi-catalog rejected the merchant credential (HTTP ${response.status} from ${url})`,
        );
      }
      if (!response.ok) {
        throw new CatalogSourceError(
          "request_failed",
          `kiwi-catalog merchant request returned HTTP ${response.status} from ${url}`,
        );
      }
      try {
        raw = await readJsonBody(response, { signal: controller.signal });
      } catch {
        throw new CatalogSourceError(
          "response_invalid",
          `kiwi-catalog merchant response from ${url} is not valid JSON`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
    const envelope = asRecord(raw, "envelope");
    if (envelope.ok !== true) {
      throw new CatalogSourceError(
        "response_invalid",
        `merchant-publications response is not ok: ${
          typeof envelope.error === "string" ? envelope.error : "unknown error"
        }`,
      );
    }
    return envelope;
  }
}
