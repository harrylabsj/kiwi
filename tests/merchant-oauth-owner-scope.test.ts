/**
 * 店主金额 scope（merchant:owner）的 OAuth 授权隔离：
 *   - 不在缺省 scope 中，必须由客户端显式申请；
 *   - authorize 与 authorizeSubmit 两步都要求管理会话 role=owner；
 *   - 缺失/非 owner 角色一律拒绝（缺失也拒绝，不默认 owner）；
 *   - 通用网关（multiMerchant）不得授予该 scope；
 *   - 未申请时 token 不含 owner scope。
 *
 * 仅测试 OAuth 授权行为，不涉及 MCP 金额投影。
 */
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

import {
  MERCHANT_OWNER_SCOPE,
  MerchantOAuthServer,
  MerchantOAuthStore,
  pkceS256,
  workbuddyCallbackUri,
} from "../src/auth/merchant-oauth.js";

const T0 = "2026-11-07T06:00:00.000Z";
const ISSUER = "http://127.0.0.1:9100";
const CALLBACK = workbuddyCallbackUri("kiwi-merchant");
const VERIFIER = "owner-scope-test-verifier-0123456789abcdef";

interface Harness {
  server: MerchantOAuthServer;
  store: MerchantOAuthStore;
  clock: { value: string };
}

function setup(
  options: { multiMerchant?: boolean; scopes?: string[] } = {},
): Harness {
  const clock = { value: T0 };
  const store = new MerchantOAuthStore({
    db: new DatabaseSync(":memory:"),
    now: () => clock.value,
  });
  const server = new MerchantOAuthServer({
    store,
    issuer: ISSUER,
    resource: `${ISSUER}/mcp`,
    connectorSource: "kiwi-merchant",
    ...(options.multiMerchant === true
      ? { multiMerchant: true }
      : { merchantName: "Veyquo 手工陶瓷", merchantId: "merchant-001" }),
    ...(options.scopes !== undefined ? { scopes: options.scopes } : {}),
    now: () => clock.value,
  });
  return { server, store, clock };
}

function metadataScopes(server: MerchantOAuthServer): string[] {
  return (server.authorizationServerMetadata().body as { scopes_supported: string[] })
    .scopes_supported;
}

function register(server: MerchantOAuthServer): string {
  const result = server.register({ client_name: "WorkBuddy", redirect_uris: [CALLBACK] });
  const body = result.body as { client_id: string };
  return body.client_id;
}

function query(clientId: string, scope: string): Record<string, string> {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    scope,
    state: "state-owner",
    code_challenge: pkceS256(VERIFIER),
    code_challenge_method: "S256",
  };
}

const OWNER = {
  principal_id: "merchant-agent:merchant-001",
  merchant_id: "merchant-001",
  role: "owner",
} as const;
const VIEWER = {
  principal_id: "merchant-agent:merchant-001",
  merchant_id: "merchant-001",
  role: "viewer",
} as const;
const OPERATOR = {
  principal_id: "merchant-agent:merchant-001",
  merchant_id: "merchant-001",
  role: "operator",
} as const;
const ENABLED = ["merchant:read", MERCHANT_OWNER_SCOPE];

function exchange(server: MerchantOAuthServer, clientId: string, code: string): string {
  const result = server.token({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_verifier: VERIFIER,
  });
  expect(result.status).toBe(200);
  return String((result.body as { scope?: string }).scope ?? "");
}

it("原店授权只在指定组合意图下说明当次上架，保留原权限提示和独立同意",()=>{
  const scopes=["merchant:read","merchant:activity-read","merchant:excel-publish"];
  const {server}=setup({scopes});
  const id=register(server);
  expect(server.authorizationServerMetadata().body).toMatchObject({kiwi_existing_excel_consent:true});
  expect(setup({multiMerchant:true,scopes}).server.authorizationServerMetadata().body).not.toHaveProperty("kiwi_existing_excel_consent");
  for(const mode of ["add","update"]){
    const req=query(id,scopes.join(" "));
    req.state="kw_store_"+mode+"_"+"s".repeat(43);
    const html=server.authorize(req,OWNER).html!;
    expect(html).toContain("同意授权并上架");
    expect(html).toContain("merchant:activity-read");
    expect(html).toContain(mode==="add"?"本次仅新增商品":"按商品编号更新");
    expect(html).not.toContain("首批商品");
    const csrf=/name="csrf" value="([^"]+)"/.exec(html)?.[1];
    if(!csrf)throw Error("Missing consent token");
    const back=server.authorizeSubmit({csrf,decision:"approve"},OWNER);
    expect(new URL(back.headers?.location??"").searchParams.get("state")).toBe(req.state);
    expect(server.authorizeSubmit({csrf,decision:"approve"},OWNER).status).toBe(400);
  }
  const read=query(id,"merchant:read");
  read.state="kw_store_update_"+"x".repeat(43);
  expect(server.authorize(read,OWNER).html).not.toContain("同意授权并上架");
  const bad=query(id,scopes.join(" "));
  bad.state="kw_store_add_"+"x".repeat(42);
  expect(server.authorize(bad,OWNER).html).not.toContain("同意授权并上架");
});

it("首批自动上架的提示与授权状态一同往返，普通连接不显示首发按钮",()=>{
  const scopes=["merchant:read","merchant:excel-publish"];
  const {server}=setup({scopes});
  const clientId=register(server);
  const first=query(clientId,scopes.join(" "));
  expect(server.authorizationServerMetadata().body).toMatchObject({kiwi_first_excel_consent:true});
  expect(setup({multiMerchant:true,scopes}).server.authorizationServerMetadata().body).not.toHaveProperty("kiwi_first_excel_consent");
  expect(server.authorize(first,OWNER).html).not.toContain("同意授权并上架");
  first.state="kw_first_excel_"+"x".repeat(43);
  const html=server.authorize(first,OWNER).html!;
  expect(html).toContain("同意授权并上架");
  expect(html).toContain("文件变化时停止");
  expect(html).not.toContain("不会立即上传文件");
  const csrf=/name="csrf" value="([^"]+)"/.exec(html)?.[1];
  if(!csrf)throw Error("Missing consent token");
  const back=server.authorizeSubmit({csrf,decision:"approve"},OWNER);
  expect(new URL(back.headers?.location??"").searchParams.get("state")).toBe(first.state);
  expect(server.authorizeSubmit({csrf,decision:"approve"},OWNER).status).toBe(400);
});

it("促销申请只允许本店本人同时授权经营读取，不默认申请，不授予群发", () => {
  const feature = "merchant:promotion-prepare";
  const scopes = ["merchant:read", "merchant:activity-read", feature];
  expect(metadataScopes(setup({multiMerchant:true,scopes}).server)).not.toContain(feature);
  const {server} = setup({scopes});
  const id=register(server);
  const normal=query(id,"");
  delete normal.scope;
  expect(server.authorize(normal,OWNER).html).not.toContain(feature);
  for(const role of [VIEWER,OPERATOR])
    expect(server.authorize(query(id,scopes.join(" ")),role).headers?.location).toContain("invalid_scope");
  expect(server.authorize(query(id,"merchant:read "+feature),OWNER).headers?.location).toContain("invalid_scope");
  const page=()=>server.authorize(query(id,scopes.join(" ")),OWNER).html!;
  const csrf=()=>/name="csrf" value="([^"]+)"/.exec(page())?.[1];
  expect(page()).toContain("不能直接生效或群发");
  expect(server.authorizeSubmit({csrf:csrf(),decision:"approve"},VIEWER).status).toBe(403);
  const back=server.authorizeSubmit({csrf:csrf(),decision:"approve"},OWNER);
  expect(new Set(exchange(server,id,new URL(back.headers!.location!).searchParams.get("code")!).split(" "))).toEqual(new Set(scopes));
});

describe.each(["merchant:bulk-limit-10","merchant:excel-publish","merchant:activity-read","merchant:activity-record","merchant:product-edit","merchant:product-renewal","merchant:listing-manage","merchant:discount-limit-8","merchant:legacy-counter-review","merchant:counter-review","merchant:channels-read","merchant:reception-control","merchant:public-inquiry-control","merchant:display-name","merchant:trial-inquiry","merchant:activity-manage","merchant:quote-terms","merchant:auto-quote-control","merchant:questions-read","merchant:questions-manage"])("%s store-only OAuth scope", (publish) => {
  const scopes = ["merchant:read", "merchant:write", publish];
  it("不会默认授予或由目录网关转授", () => {
    expect(metadataScopes(setup({multiMerchant:true,scopes}).server)).not.toContain(publish);
    const {server}=setup({scopes});
    const id=register(server);
    const defaultRequest=query(id,"");
    delete defaultRequest.scope;
    expect(server.authorize(defaultRequest,OWNER).html).not.toContain(publish);
    for (const session of [VIEWER,OPERATOR]) {
      expect(server.authorize(query(id,"merchant:read "+publish),session).headers?.location).toContain("invalid_scope");
    }
    expect(server.authorize(query(id,publish),OWNER).headers?.location).toContain("invalid_scope");
  });
  it("仅显式申请且提交时仍为店主才签发",()=>{
    const {server}=setup({scopes});
    const id=register(server);
    const request=()=>server.authorize(query(id,"merchant:read "+publish),OWNER);
    const csrf=()=>/name="csrf" value="([^"]+)"/.exec(request().html ?? "")?.[1];
    if(publish==="merchant:excel-publish")expect(request().html).toContain("在会话中新增单件商品");
    expect(request().html).toContain(publish==="merchant:bulk-limit-10"?"单品批量还价优惠，最多让利 10%":publish==="merchant:excel-publish"?"无需逐件确认":publish==="merchant:activity-record"?"允许登记线下订单":publish==="merchant:product-edit"?"仅编辑已在架":publish==="merchant:product-renewal"?"延长商品资料有效期":publish==="merchant:listing-manage"?"按店主指令下架":publish==="merchant:discount-limit-8"?"最多让利 8%":publish==="merchant:legacy-counter-review"?"允许查看本店旧版未签名人民币还价":publish==="merchant:counter-review"?"允许查看本店签名还价":publish==="merchant:channels-read"?"只读本店支付宝收款开关":publish==="merchant:display-name"?"修改本店内部显示名":publish==="merchant:trial-inquiry"?"发送单价测试询价":publish==="merchant:public-inquiry-control"?"允许按店主指令暂停或开启本店开放询价":publish==="merchant:reception-control"?"允许按店主指令暂停本店新询价":publish==="merchant:activity-manage"?"允许管理本店商品经营计划":publish==="merchant:quote-terms"?"允许修改全店到货交期":publish==="merchant:auto-quote-control"?"允许按你的指令关闭或开启全店自动报价和还价":publish==="merchant:questions-read"?"允许查看本店买家待确认":publish==="merchant:questions-manage"?"允许认领、关闭":"只读本店待审批");
    expect(server.authorizeSubmit({csrf:csrf(),decision:"approve"},VIEWER).status).toBe(403);
    const authorized=server.authorizeSubmit({csrf:csrf(),decision:"approve"},OWNER);
    expect(exchange(server,id,new URL(authorized.headers!.location!).searchParams.get("code")!)).toContain(publish);
  });
});

it("批量优惠与普通让利分别授权，不接受多个批量上限",()=>{
 const {server}=setup({scopes:["merchant:read","merchant:discount-limit-5","merchant:bulk-limit-0","merchant:bulk-limit-10"]});
 const id=register(server);
 const both=server.authorize(query(id,"merchant:read merchant:discount-limit-5 merchant:bulk-limit-10"),OWNER);
 expect(both.html).toContain("单品批量还价优惠，最多让利 10%");
 expect(both.html).toContain("普通折扣");
 for(const scope of ["merchant:bulk-limit-0 merchant:bulk-limit-10","merchant:bulk-limit-101","merchant:bulk-limit-05"]){
  expect(server.authorize(query(id,"merchant:read "+scope),OWNER).headers?.location).toContain("invalid_scope");
 }
});
it("拒绝多个或未配置的折扣上限",()=>{
 const {server}=setup({scopes:["merchant:read","merchant:discount-limit-8","merchant:discount-limit-12"]});
 const id=register(server);
 for(const scope of ["merchant:discount-limit-8 merchant:discount-limit-12","merchant:discount-limit-101","merchant:discount-limit-08"]){
   expect(server.authorize(query(id,"merchant:read "+scope),OWNER).headers?.location).toContain("invalid_scope");
 }
});
describe("merchant:owner OAuth scope", () => {
  it("实例显式启用 + 客户端显式申请 + owner 会话：授权页展示，token 含 owner scope", () => {
    const { server } = setup({ scopes: ENABLED });
    expect(metadataScopes(server)).toContain(MERCHANT_OWNER_SCOPE);
    const clientId = register(server);
    const page = server.authorize(query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`), OWNER);
    expect(page.status).toBe(200);
    expect(page.html).toContain(MERCHANT_OWNER_SCOPE);
    expect(page.html).toContain("仅店主授权");
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.html ?? "")?.[1];
    expect(csrf).toBeTruthy();
    const submit = server.authorizeSubmit({ csrf, decision: "approve" }, OWNER);
    expect(submit.status).toBe(302);
    const code = new URL(submit.headers?.location ?? "").searchParams.get("code");
    expect(code).toBeTruthy();
    expect(exchange(server, clientId, code ?? "")).toContain(MERCHANT_OWNER_SCOPE);
  });

  it("已启用但 viewer/operator/缺失 role 申请 owner：authorize 直接拒绝", () => {
    for (const session of [
      VIEWER,
      OPERATOR,
      { principal_id: OWNER.principal_id, merchant_id: OWNER.merchant_id },
    ]) {
      const { server } = setup({ scopes: ENABLED });
      const clientId = register(server);
      const result = server.authorize(
        query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`),
        session,
      );
      expect(result.status).toBe(302);
      expect(result.headers?.location ?? "").toContain("error=invalid_scope");
      expect(result.headers?.location ?? "").not.toContain("code=");
    }
  });

  it("确认时再次校验角色：owner 发起的挂起单被非 owner 会话提交 → 403", () => {
    const { server } = setup({ scopes: ENABLED });
    const clientId = register(server);
    const page = server.authorize(query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`), OWNER);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.html ?? "")?.[1];
    expect(csrf).toBeTruthy();
    const submit = server.authorizeSubmit({ csrf, decision: "approve" }, VIEWER);
    expect(submit.status).toBe(403);
    expect((submit.body as { error?: string }).error).toBe("access_denied");
  });

  it("已启用但客户端未显式申请：token 不含 owner scope（owner 会话也不自动追加）", () => {
    const { server } = setup({ scopes: ENABLED });
    const clientId = register(server);
    const page = server.authorize(query(clientId, "merchant:read"), OWNER);
    expect(page.status).toBe(200);
    expect(page.html).not.toContain(MERCHANT_OWNER_SCOPE);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.html ?? "")?.[1];
    const submit = server.authorizeSubmit({ csrf, decision: "approve" }, OWNER);
    const code = new URL(submit.headers?.location ?? "").searchParams.get("code");
    const scope = exchange(server, clientId, code ?? "");
    expect(scope).toContain("merchant:read");
    expect(scope).not.toContain(MERCHANT_OWNER_SCOPE);
  });

  it("未启用（缺省 read/write 或显式仅 read）：不广告、拒绝 owner 申请", () => {
    for (const scopes of [undefined, ["merchant:read"]]) {
      const { server } = setup(scopes === undefined ? {} : { scopes });
      expect(metadataScopes(server)).not.toContain(MERCHANT_OWNER_SCOPE);
      const clientId = register(server);
      const page = server.authorize(
        query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`),
        OWNER,
      );
      expect(page.status).toBe(302);
      expect(page.headers?.location ?? "").toContain("error=invalid_scope");
    }
  });

  it("未提供 scope 参数：即使实例已启用 owner，也不默认申请/授予", () => {
    const { server } = setup({ scopes: ENABLED });
    const clientId = register(server);
    const withoutScope = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: CALLBACK,
      state: "state-owner",
      code_challenge: pkceS256(VERIFIER),
      code_challenge_method: "S256",
    };
    const page = server.authorize(withoutScope, OWNER);
    expect(page.status).toBe(200);
    expect(page.html).not.toContain(MERCHANT_OWNER_SCOPE);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.html ?? "")?.[1];
    const submit = server.authorizeSubmit({ csrf, decision: "approve" }, OWNER);
    const code = new URL(submit.headers?.location ?? "").searchParams.get("code");
    expect(exchange(server, clientId, code ?? "")).not.toContain(MERCHANT_OWNER_SCOPE);
  });

  it("跨实例：会话 merchant 不属于本实例时 owner 申请被拒", () => {
    const { server } = setup({ scopes: ENABLED });
    const clientId = register(server);
    const page = server.authorize(query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`), {
      principal_id: "merchant-agent:merchant-002",
      merchant_id: "merchant-002",
      role: "owner",
    });
    expect(page.status).toBe(403);
    expect((page.body as { error?: string }).error).toBe("access_denied");
  });

  it("owner token 撤销后不可再通过校验", () => {
    const { server, store } = setup({ scopes: ENABLED });
    const clientId = register(server);
    const page = server.authorize(query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`), OWNER);
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.html ?? "")?.[1];
    const submit = server.authorizeSubmit({ csrf, decision: "approve" }, OWNER);
    const code = new URL(submit.headers?.location ?? "").searchParams.get("code");
    const token = server.token({
      grant_type: "authorization_code",
      code: code ?? "",
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_verifier: VERIFIER,
    });
    const access = String((token.body as { access_token?: string }).access_token ?? "");
    expect(store.getAccessToken(access)).toBeDefined();
    server.revoke({ token: access });
    expect(store.getAccessToken(access)).toBeUndefined();
  });

  it("共享网关（multiMerchant）即使误配 owner scope 也不广告、不授予", () => {
    const { server } = setup({ multiMerchant: true, scopes: ENABLED });
    expect(metadataScopes(server)).not.toContain(MERCHANT_OWNER_SCOPE);
    const clientId = register(server);
    const page = server.authorize(
      query(clientId, `merchant:read ${MERCHANT_OWNER_SCOPE}`),
      OWNER,
    );
    expect(page.status).toBe(302);
    expect(page.headers?.location ?? "").toContain("error=invalid_scope");
  });
});
