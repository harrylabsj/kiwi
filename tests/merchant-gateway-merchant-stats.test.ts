/**
 * 经营汇总客户端（`MerchantPublicationClient.fetchStats`）的 HTTP 行为基线。
 *
 * 覆盖端到端链路的**网关→目录**这一段（工具层测试用的是假客户端，盖不到这里）：
 * - 打的是目录的 `GET /v1/merchant-publications/stats`；
 * - 带该商家的 `cmt_` 凭据（Bearer）；
 * - 不跟随重定向（出站纪律）；
 * - 关注数/浏览数缺失或不是非负数字时 **fail-closed 报错**，不把 undefined 当成 0
 *   （"看起来没人关注/没人看"和"读不到"是两件事，不能混）。
 */
import { describe, expect, it } from "vitest";

import { MerchantPublicationClient } from "../src/merchant-gateway/catalog-publications.js";

interface Call {
  url: string;
  method: string;
  redirect: string | undefined;
  authorization: string | undefined;
}

function stubFetch(response: { status?: number; body?: unknown; capture?: Call[] }): typeof fetch {
  return (async (
    input: string,
    init?: { method?: string; redirect?: string; headers?: unknown },
  ) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    response.capture?.push({
      url: String(input),
      method: String(init?.method ?? "GET"),
      redirect: init?.redirect === undefined ? undefined : String(init.redirect),
      authorization: headers.authorization,
    });
    return new Response(JSON.stringify(response.body ?? {}), {
      status: response.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const BASE = "https://catalog.kiwi.example";

function client(fetchImpl: typeof fetch): MerchantPublicationClient {
  return new MerchantPublicationClient({ baseUrl: BASE, fetchImpl });
}

const FULL = {
  ok: true,
  stats: {
    merchant_id: "mkt_1",
    followers_total: 7,
    views_total: 120,
    publications: [
      {
        publication_id: "mpub_1",
        title: "明前龙井",
        status: "published",
        view_count: 100,
        published_at: "2026-09-01T00:00:00Z",
      },
      {
        publication_id: "mpub_2",
        title: "保温杯",
        status: "draft",
        view_count: 20,
        published_at: "",
      },
    ],
  },
};

describe("fetchStats", () => {
  it("GET stats 端点，带商家 Bearer 凭据，且不跟随重定向", async () => {
    const capture: Call[] = [];
    const result = await client(stubFetch({ capture, body: FULL })).fetchStats("cmt_merchant_token");
    expect(capture).toHaveLength(1);
    expect(capture[0]?.url).toBe(`${BASE}/v1/merchant-publications/stats`);
    expect(capture[0]?.method).toBe("GET");
    expect(capture[0]?.redirect).toBe("manual");
    expect(capture[0]?.authorization).toBe("Bearer cmt_merchant_token");
    expect(result.followersTotal).toBe(7);
    expect(result.viewsTotal).toBe(120);
    expect(result.publications.map((p) => [p.publicationId, p.status, p.viewCount])).toEqual([
      ["mpub_1", "published", 100],
      ["mpub_2", "draft", 20],
    ]);
  });

  it("0 是合法值（确实没人关注/没人看），不是错误", async () => {
    const result = await client(
      stubFetch({ body: { ok: true, stats: { followers_total: 0, views_total: 0 } } }),
    ).fetchStats("cmt_t");
    expect(result.followersTotal).toBe(0);
    expect(result.viewsTotal).toBe(0);
    // 没有资料时 publications 缺省为空数组，而不是 undefined。
    expect(result.publications).toEqual([]);
  });

  it("关注数 / 浏览数缺失或非法时 fail-closed（不把读不到当成 0）", async () => {
    await expect(
      client(stubFetch({ body: { ok: true, stats: { views_total: 1 } } })).fetchStats("cmt_t"),
    ).rejects.toThrowError(/followers_total/);
    await expect(
      client(stubFetch({ body: { ok: true, stats: { followers_total: 1 } } })).fetchStats("cmt_t"),
    ).rejects.toThrowError(/views_total/);
    await expect(
      client(
        stubFetch({ body: { ok: true, stats: { followers_total: -1, views_total: 0 } } }),
      ).fetchStats("cmt_t"),
    ).rejects.toThrowError(/followers_total/);
    await expect(
      client(
        stubFetch({ body: { ok: true, stats: { followers_total: "7", views_total: 0 } } }),
      ).fetchStats("cmt_t"),
    ).rejects.toThrowError(/followers_total/);
  });

  it("空凭据直接拒绝（不发出请求）", async () => {
    const capture: Call[] = [];
    await expect(
      client(stubFetch({ capture, body: {} })).fetchStats("   "),
    ).rejects.toThrowError(/merchant credential/);
    expect(capture).toHaveLength(0);
  });
});

describe("fetchServiceStatus", () => {
  it("开通记录只传账号能力，状态投影只允许时间字段", async () => {
    const started_at = "2026-12-12T01:00:00+00:00";
    const capture: Call[] = [];
    expect(await client(stubFetch({capture,body:{ok:true,first:false,started_at}}))
      .beginLaunch("cmt_token","unknown")).toEqual({first:false,started_at});
    expect(capture[0]).toMatchObject({method:"POST",url:BASE+"/v1/accounts/me/launch"});
    const view = await client(stubFetch({body:{
      ok:true,account:{merchant_id:"mkt_1",email_verified:true},
      onboarding:{status:"published",authorization_url:"",expires_at:""},
      card:{published:true,origin:"https://shop.example",verification_level:"commerce_verified"},
      presence:{state:"fresh",last_seen_at:started_at},listings:{used:1,total:5,plan:"lite"},
      first_product:{started_at,published_at:started_at,received_at:null,customer_at:"invalid",title:"private"},
    }})).fetchServiceStatus("cmt_token");
    expect(view.first_product).toEqual({started_at,published_at:started_at,received_at:null});
  });

  it("读取服务状态并把请求绑定到当前商家凭据", async () => {
    const capture: Call[] = [];
    const expected = {
      account: { merchant_id: "mkt_1", email_verified: true },
      onboarding: {
        status: "awaiting_merchant_confirmation",
        authorization_url: `${BASE}/portal/connect/enr_1`,
        expires_at: "2026-09-17T10:10:00.000Z",
      },
      card: { published: false, origin: "", verification_level: "discovered" },
      presence: { state: "unknown", last_seen_at: "" },
      listings: { used: 0, total: 5, plan: "lite" },
    };
    const result = await client(stubFetch({ capture, body: { ok: true, ...expected } })).fetchServiceStatus("cmt_merchant_token");
    expect(capture).toEqual([{
      url: `${BASE}/v1/accounts/me/service-status`,
      method: "GET",
      redirect: "manual",
      authorization: "Bearer cmt_merchant_token",
    }]);
    expect(result).toEqual(expected);
  });

  it("拒绝非 Catalog 授权 URL 和无效新鲜度状态", async () => {
    const expected = {
      account: { merchant_id: "mkt_1", email_verified: true },
      onboarding: { status: "awaiting_merchant_confirmation", authorization_url: "https://evil.example/x", expires_at: "" },
      card: { published: false, origin: "", verification_level: "unknown" },
      presence: { state: "unknown", last_seen_at: "" },
      listings: { used: 0, total: 5, plan: "lite" },
    };
    await expect(client(stubFetch({ body: { ok: true, ...expected } })).fetchServiceStatus("cmt_t")).rejects.toThrow(/Catalog page URL/);
    await expect(client(stubFetch({ body: { ok: true, ...expected, onboarding: { ...expected.onboarding, authorization_url: "", status: "mystery" } } })).fetchServiceStatus("cmt_t"))
      .rejects.toThrow(/violates its schema/);
  });

  it("透传 plan_label，旧 Catalog 缺少该字段时保持兼容", async () => {
    const withLabel = {
      account: { merchant_id: "mkt_1", email_verified: true },
      onboarding: { status: "published", authorization_url: "", expires_at: "" },
      card: { published: true, origin: "https://shop.example", verification_level: "verified" },
      presence: { state: "fresh", last_seen_at: "" },
      listings: { used: 1, total: 20, plan: "plus", plan_label: "Plus" },
    };
    const result = await client(stubFetch({ body: { ok: true, ...withLabel } })).fetchServiceStatus("cmt");
    expect(result.listings).toEqual({ used: 1, total: 20, plan: "plus", plan_label: "Plus" });

    const legacy = { ...withLabel, listings: { used: 1, total: 5, plan: "lite" } };
    const old = await client(stubFetch({ body: { ok: true, ...legacy } })).fetchServiceStatus("cmt");
    expect(old.listings).toEqual({ used: 1, total: 5, plan: "lite" });
  });
});

it("目录查店保留原绑定和名片版本，拒绝候选冲突、缺失证据或虚构空店",async()=>{
  const data={
    ok:true,catalog_store_state:"recoverable",account:{merchant_id:"mkt_a",email_verified:true},
    onboarding:{status:"published",authorization_url:"",expires_at:""},
    card:{published:true,origin:"https://original.app.workbuddy.host",agent_id:"cagt_original",
      binding_ref:"bound_"+"a".repeat(64),card_revision:2,verification_level:"verified"},
    presence:{state:"fresh",last_seen_at:""},listings:{used:1,total:5,plan:"lite"},
  };
  const lookup=(patch:Record<string,unknown>)=>client(stubFetch({body:{...data,...patch}})).fetchServiceStatus("fixture");
  expect((await lookup({})).card).toEqual(data.card);
  for (const patch of [
    {catalog_store_state:"multiple"},{catalog_store_state:"no_catalog_record"},
    {catalog_store_state:"bogus"},{card:{...data.card,binding_ref:undefined}},
    {card:{...data.card,card_revision:0}}, {card:{...data.card,card_revision:2.5}},
    {card:{...data.card,published:false}},{account:{...data.account,email_verified:false}},
    {catalog_store_state:"no_catalog_record",card:{published:false,origin:"",verification_level:"unknown"},
      onboarding:{status:"not_started",authorization_url:"",expires_at:""}},
  ])await expect(lookup(patch)).rejects.toThrow(/inconsistent Catalog store history/);
});

it("只在未分配原应用的本人待办中保留有效续办引用", async () => {
  const opening_ref = "sha256:" + "b".repeat(64);
  const data = {
    ok: true, catalog_store_state: "pending", opening_ref, account:{merchant_id:"mkt_a",email_verified:true},
    onboarding:{status:"not_started",authorization_url:"",expires_at:""},
    card:{published:false,origin:"",verification_level:"unknown"},
    presence:{state:"unknown",last_seen_at:""},listings:{used:0,total:5,plan:"lite"},
  };
  const lookup = (patch: Record<string,unknown>) =>
    client(stubFetch({ body: { ...data, ...patch } })).fetchServiceStatus("fixture");
  expect((await lookup({})).opening_ref).toBe(opening_ref);
  expect((await lookup({opening_ref:undefined})).opening_ref).toBeUndefined();
  for (const patch of [
    {opening_ref: "bad"}, {catalog_store_state:"no_catalog_record"}, {catalog_store_state:"history"},
    {account:{...data.account,email_verified:false}}, {listings:{...data.listings,used:1}},
    {onboarding:{...data.onboarding,status:"binding"}}, {card:{...data.card,published:true}},
  ]) await expect(lookup(patch)).rejects.toThrow(/inconsistent Catalog opening reference/);
});
