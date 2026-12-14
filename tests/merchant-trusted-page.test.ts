import { Script } from "node:vm";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTrustedWorkbenchPageHandler } from "../src/http/merchant-management/trusted-page.js";

let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer(createTrustedWorkbenchPageHandler());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("trusted Workbench top-level pages", () => {
  it("channel pages are opt-in", async () => {
    for (const page of ["collection", "weixin", "upgrade"]) {
      expect((await fetch(base + "/merchant/trusted/" + page)).status).toBe(404);
    }
  });

  it("registration page has strict CSP, no third-party assets and requires an enrollment code", async () => {
    const response = await fetch(`${base}/merchant/trusted/register`);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
    const html = await response.text();
    expect(html).toContain("一次性登记码");
    expect(html).toContain("navigator.credentials.create");
    expect(html).not.toMatch(/<script[^>]+src=/);
    expect(html).not.toMatch(/https?:\/\//);
  });

  it("单次商品拒绝入口不接受任意跳转，首次查看不准备决定，必须本人选择后再签名", async () => {
    const id = "act_11111111-2222-3333-4444-555555555555";
    const revision = "e".repeat(64);
    const path = "/merchant/trusted/review?reject=" + id + "&revision=" + revision;
    for (const url of [
      path + "&next=other",
      path + "&reject=" + id,
      path.replace("reject", "approve"),
      path.slice(0, -1),
    ])
      expect((await fetch(base + url)).status).toBe(404);
    const response = await fetch(base + path);
    expect(response.status).toBe(200);
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).not.toContain(id);
    expect(html).not.toContain("innerHTML");
    const script = new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    const calls: Array<[string, { body?: string } | undefined]> = [];
    const go = { disabled: true, onclick: undefined as undefined | (() => Promise<void>) };
    const nodes = { go, target: { textContent: "" }, status: { textContent: "" } };
    let destination = "";
    script.runInNewContext({
      window: {},
      document: { getElementById: (id: keyof typeof nodes) => nodes[id] },
      URLSearchParams,
      location: {
        pathname: "/merchant/trusted/review",
        search: new URL(base + path).search,
        replace: (next: string) => {
          destination = next;
        },
      },
      fetch: async (url: string, init?: { body?: string }) => {
        calls.push([url, init]);
        return Response.json(
          url.endsWith("/session")
            ? { csrf_token: "private" }
            : { request_ref: "wcr_" + "x".repeat(43) },
        );
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(nodes.target.textContent).toContain(id);
    expect(calls.map(([path]) => path)).toEqual(["/merchant/api/session"]);
    expect(go.disabled).toBe(false);
    await go.onclick!();
    expect(go.disabled).toBe(true);
    expect(calls.at(-1)?.[0]).toBe("/merchant/api/v1/confirmations");
    expect(JSON.parse(String(calls.at(-1)?.[1]?.body))).toEqual({
      candidate_id: id,
      decision: "reject",
      rejection_review: revision,
    });
    expect(destination).toBe("/merchant/trusted/confirm?ref=wcr_" + "x".repeat(43));
  });
  it("促销和原店申请核对页仅接受单笔固定决定，查看页面不会发起审批", async () => {
    const id = "act_11111111-2222-3333-4444-555555555555";
    const revision = "a".repeat(64);
    for (const prefix of ["promotion_","linked_promotion_","linked_broadcast_","owner_"]) for (const decision of ["approve","reject"]) {
      const path = "/merchant/trusted/review?" + prefix + decision + "=" + id + "&revision=" + revision;
      for(const invalid of [path+"&next=foo",path+"&reject="+id,path.replace(prefix, "product_"),path.slice(0,-1)])
        expect((await fetch(base+invalid)).status).toBe(404);
      const response=await fetch(base+path);
      expect(response.status).toBe(200);
      const html=await response.text();
      expect(html).not.toContain(id);
      expect(html).not.toContain("innerHTML");
      const go={disabled:true,onclick:undefined as undefined|(()=>Promise<void>)};
      const nodes={go,target:{textContent:""},status:{textContent:""}};
      const calls:Array<{ url:string; body?:string }>=[];
      let destination="";
      const script = new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
      script.runInNewContext({
        window:{}, URLSearchParams, document:{querySelector:()=>({textContent:""}),getElementById:(key:keyof typeof nodes)=>nodes[key]},
        location:{pathname:"/merchant/trusted/review",search:new URL(base+path).search,replace:(v:string)=>{destination=v;}},
        fetch:async(url:string,opts?:{body?:string})=>{
          calls.push({url,body:opts?.body});
          return Response.json(url.endsWith("/session")?{csrf_token:"fixture"}:{request_ref:"wcr_"+"x".repeat(43)});
        },
      });
      await new Promise(resolve=>setImmediate(resolve));
      expect(calls.map(c=>c.url)).toEqual(["/merchant/api/session"]);
      expect(go.disabled).toBe(false);
      await go.onclick!();
      expect(go.disabled).toBe(true);
      expect(calls.at(-1)?.url).toBe("/merchant/api/v1/confirmations");
      expect(JSON.parse(calls.at(-1)!.body!)).toEqual({candidate_id:id,decision,[prefix==="promotion_"?"promotion_review":prefix==="owner_"?"owner_review":"linked_review"]:revision});
      expect(destination).toBe("/merchant/trusted/confirm?ref=wcr_"+"x".repeat(43));
    }
  });

  it("独立广播对照原文与修订内容，授权与撤权都列明操作员、权限、范围与截止时间",async()=>{
    const html=await (await fetch(base+"/merchant/trusted/confirm?ref=wcr_"+"x".repeat(43))).text();
    const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    for(const kind of ["broadcast_publish","broadcast_revise","broadcast_withdraw","grant_create","grant_revoke"]){
      for(const mode of ["approve","reject","other","wrong_scope"]){
        const decision=mode==="reject"?"reject":"approve",grant=kind.startsWith("grant_");
        const nodes={go:{disabled:true,textContent:""},snapshot:{textContent:""},status:{textContent:""}};
        const warning={textContent:""};
        const note={audience:"public",kind:"notice",title:"通知",body:"原文",sku_refs:["SKU-1"]};
        const fresh={...note,body:"<script>newText()</script>"};
        const user={subject_id:"operator:one",grant_action:"product.read",resource_type:"product",resource_selector:["SKU-1"],expires_at:"2099-01-01T00:00:00Z"};
        const target=grant?{...user,grant_id:"mgr_x",grant_version:1}:{author:"owner"};
        const prev=grant?{subject_id:user.subject_id,grant_id:"mgr_x",grant_version:1}:
          kind==="broadcast_publish"?{broadcast_id:"bct_x",exists:false}:{...note,broadcast_id:"bct_x",status:"published",revision:1};
        const args=grant?kind==="grant_create"?user:{grant_id:"mgr_x"}:{
          authorization:{actor_id:"owner",hidden:"private-authorization"},broadcast_id:"bct_x",
          ...(kind==="broadcast_withdraw"?{}:{input:fresh}),expected_revision:1};
        const snapshot={owner_review:"a".repeat(64),owner_kind:kind,merchant_id:"test",candidate_id:"one",decision,
          tool:"kiwi_workbench_"+kind,arguments:args,preconditions:prev,owner_target:mode==="wrong_scope"?{}:target};
        script.runInNewContext({window:{},URLSearchParams,location:{search:"?ref=wcr_"+"x".repeat(43)},
          document:{getElementById:(k:keyof typeof nodes)=>nodes[k],querySelector:()=>warning},
          fetch:async(url:string)=>Response.json(url.endsWith("/session")?{}:{
            candidate_id:mode==="other"?"two":"one",decision,expires_at:"2099-01-01T00:00:00Z",snapshot,
          }),
        });
        await new Promise(resolve=>setImmediate(resolve));
        if(mode==="wrong_scope"||mode==="other"){expect(nodes.go.disabled).toBe(true);continue;}
        expect(nodes.go.disabled).toBe(false);
        expect(nodes.go.textContent).toContain(mode==="reject"?"拒绝":"批准");
        const value=nodes.snapshot.textContent;
        expect(value).not.toContain("private-authorization");
        if(grant){
          for(const field of ["operator:one","读取商品","SKU-1","2099-01-01"])expect(value).toContain(field);
          if(kind==="grant_revoke"&&mode==="approve")expect(warning.textContent).toContain("其他授权仍可能有效");
        }else{
          expect(value).toContain("公开范围");
          if(kind!=="broadcast_publish")expect(value).toContain("原文");
          if(kind!=="broadcast_withdraw")expect(value).toContain("<script>newText()</script>");
          else expect(value).not.toContain("新内容");
        }
      }
    }
  });

  it("关联广播只展示冻结的公开内容与明确决定，不执行正文或展示权限记录",async()=>{
    const html=await (await fetch(base+"/merchant/trusted/confirm?ref=wcr_"+"x".repeat(43))).text();
    const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    for(const mode of ["approve","operator","reject","other","wrong_parent","wrong_audience","unpublished","occupied"]){
      const decision=mode==="reject"?"reject":"approve";
      const nodes={go:{disabled:true,textContent:""},snapshot:{textContent:""},status:{textContent:""}};
      const warning={textContent:""};
      const snapshot={merchant_id:"shop",candidate_id:"act_1",decision,linked_review:"a".repeat(64),
        tool:"kiwi_workbench_broadcast_publish",linked_stage:"broadcast",
        linked_promotion:{promotion_id:"prm_1",revision:2,status:mode==="unpublished"?"withdrawn":"published",
          starts_at:"2026-12-10T00:00:00Z",ends_at:"2026-12-30T00:00:00Z"},
        preconditions:{exists:mode==="occupied",broadcast_id:"bct_1"},
        arguments:{broadcast_id:"bct_1",workflow_id:"pwf_1",authorization:{actor_id:"private-actor",...(mode==="operator"?{actor_role:"operator",matched_grant_ids:["hidden-id"]}:{})},input:{
          title:"原始标题",body:"<script>notExecuted()</script>",kind:"promotion_notice",sku_refs:["SKU-A"],
          promotion_ref:mode==="wrong_parent"?"prm_other":"prm_1",audience:mode==="wrong_audience"?"selected":"public"}}};
      script.runInNewContext({window:{},URLSearchParams,location:{search:"?ref=wcr_"+"x".repeat(43)},
        document:{getElementById:(k:keyof typeof nodes)=>nodes[k],querySelector:()=>warning},
        fetch:async(url:string)=>Response.json(url.endsWith("/session")?{}:{
          candidate_id:mode==="other"?"act_2":"act_1",decision,expires_at:"2099-01-01T00:00:00Z",snapshot,
        }),
      });
      await new Promise(resolve=>setImmediate(resolve));
      if(mode==="approve"||mode==="operator"||mode==="reject"){
        expect(nodes.go.disabled).toBe(false);
        expect(nodes.go.textContent).toContain(decision==="approve"?"批准发布公开广播":"拒绝发布公开广播");
        expect(warning.textContent).toContain(decision==="approve"?"发布不代表送达":"不会因此撤回");
        for(const text of ["原始标题","<script>notExecuted()</script>","公开范围","SKU-A","未设置"])expect(nodes.snapshot.textContent).toContain(text);
        if(mode==="operator")expect(nodes.snapshot.textContent).toContain('原草稿操作员 "private-actor"');
        else expect(nodes.snapshot.textContent).not.toContain("private-actor");
        expect(nodes.snapshot.textContent).not.toContain("hidden-id");
      }else expect(nodes.go.disabled).toBe(true);
    }
  });
  it("促销签名只显示原店、商品、阶梯金额、时间及明确决定，拒绝错配和关联群发", async () => {
    const html=await (await fetch(base+"/merchant/trusted/confirm?ref=wcr_"+"x".repeat(43))).text();
    const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    for(const mode of ["approve","reject","withdraw","replaced","broadcast","other_money","wrong_revision"]){
      const decision=mode==="reject"?"reject":"approve";
      const withdraw=mode==="withdraw";
      const go={disabled:true,textContent:""};
      const nodes={go,snapshot:{textContent:""},status:{textContent:""}};
      const money={currency:mode==="other_money"?"JPY":"CNY",amount_minor:"975"};
      const snapshot={
        promotion_review:"c".repeat(64),merchant_id:"shop",candidate_id:"act_1",decision,
        tool:withdraw?"kiwi_workbench_promotion_withdraw":"kiwi_workbench_promotion_publish",
        arguments:{promotion_id:"prm_1",expected_revision:mode==="wrong_revision"?9:1,
          ...(mode==="broadcast"?{broadcast_authorization:{actor_id:"unrelated"}}:{}),reason:"<script>fixture</script>"},
        preconditions:{status:withdraw?"published":"draft",promotion_id:"prm_1",revision:1,
          sku_refs:["SKU-A","SKU-B"],starts_at:"2026-12-10T00:00:00Z",ends_at:"2026-12-30T00:00:00Z",
          rule:withdraw?{kind:"limited_price",unit_price:money}:{kind:"quantity_tiers",tiers:[{min_quantity:3,unit_price:money}]}},
      };
      script.runInNewContext({
        window:{},URLSearchParams,location:{search:"?ref=wcr_"+"x".repeat(43)},
        document:{ getElementById:(key:keyof typeof nodes)=>nodes[key],querySelector:()=>({textContent:""})},
        fetch:async(url:string)=>Response.json(url.endsWith("/session")?{}:{
          candidate_id:mode==="replaced"?"act_2":"act_1",decision,expires_at:"2099-01-01T00:00:00Z",snapshot,
        }),
      });
      await new Promise(resolve=>setImmediate(resolve));
      if(["approve","reject","withdraw"].includes(mode)){
        expect(go.disabled).toBe(false);
        expect(go.textContent).toContain(mode==="approve"?"批准发布促销":withdraw?"批准撤回促销":"拒绝发布促销");
        expect(nodes.snapshot.textContent).toContain(withdraw?"活动单价 9.75 元":"满 3 件，单价 9.75 元");
        expect(nodes.snapshot.textContent).toContain("SKU-B");
        expect(nodes.snapshot.textContent).toContain("2026-12-30");
        expect(nodes.snapshot.textContent).not.toContain("unrelated");
      }else{
        expect(go.disabled).toBe(true);
        expect(nodes.status.textContent).toContain("促销申请信息不完整");
      }
    }
  });
  it("本人签名前可核对商品变更，金额保留两位小数，不展示授权材料或执行商品标题", async () => {
    const html = await (
      await fetch(base + "/merchant/trusted/confirm?ref=wcr_" + "x".repeat(43))
    ).text();
    const script = new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    for (const valid of [true, false]) {
      const go = { disabled: true, textContent: "" };
      const nodes = { go, snapshot: { textContent: "" }, status: { textContent: "" } };
      const proposal = {
        candidate_id: "act_1",
        decision: "reject",
        expires_at: "2099-01-01T00:00:00Z",
        snapshot: {
          merchant_id: "test-store",
          candidate_id: valid ? "act_1" : "act_2",
          decision: "reject",
          tool: "kiwi_workbench_product_create_exact",
          arguments: {
            sku: "sku-1",
            title: "<script>商品文本</script>",
            money: { currency: "CNY", amount_minor: "2990" },
            stock: 0,
            authorization: { actor_id: "unrelated-data" },
          },
        },
      };
      script.runInNewContext({
        window: {},
        URLSearchParams,
        location: { search: "?ref=wcr_" + "x".repeat(43) },
        document: {
          getElementById: (key: keyof typeof nodes) => nodes[key],
          querySelector: () => ({ textContent: "" }),
        },
        fetch: async (url: string) => Response.json(url.endsWith("/session") ? {} : proposal),
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(go.disabled).toBe(!valid);
      if (valid) {
        expect(nodes.snapshot.textContent).toContain("29.90 元");
        expect(nodes.snapshot.textContent).toContain("库存 0");
        expect(nodes.snapshot.textContent).toContain("<script>商品文本</script>");
        expect(nodes.snapshot.textContent).not.toContain("unrelated-data");
        expect(go.textContent).toContain("签名并拒绝");
      } else expect(nodes.status.textContent).toContain("原商品申请信息不完整");
    }
  });
  it("拒绝恢复接待时只展示原申请，不允许将其它申请拼接进确认页", async () => {
    const html = await (
      await fetch(base + "/merchant/trusted/confirm?ref=wcr_" + "x".repeat(43))
    ).text();
    const script = new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    for (const valid of [true, false]) {
      const go = { disabled: true, textContent: "" };
      const nodes = { go, snapshot: { textContent: "" }, status: { textContent: "" } };
      const proposal = {
        candidate_id: "act_1",
        decision: "reject",
        expires_at: "2099-01-01T00:00:00Z",
        snapshot: {
          candidate_id: valid ? "act_1" : "act_2",
          decision: "reject",
          merchant_id: "fixture",
          tool: "kiwi_workbench_service_resume",
          arguments: { expected_revision: 2, reason: "hidden" },
          preconditions: { state: "PAUSED", revision: 2 },
        },
      };
      script.runInNewContext({
        window: {},
        URLSearchParams,
        location: { search: "?ref=wcr_" + "x".repeat(43) },
        document: {
          getElementById: (key: keyof typeof nodes) => nodes[key],
          querySelector: () => ({ textContent: "" }),
        },
        fetch: async (url: string) => Response.json(url.endsWith("/session") ? {} : proposal),
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(go.disabled).toBe(!valid);
      if (valid) {
        expect(go.textContent).toContain("拒绝恢复申请");
        expect(nodes.snapshot.textContent).toContain("申请时接待版本 2");
        expect(nodes.snapshot.textContent).not.toContain("hidden");
      } else expect(nodes.status.textContent).toContain("无法核对");
    }
  });
  it("confirmation page treats request_ref only as a locator and renders snapshot with textContent", async () => {
    const response = await fetch(`${base}/merchant/trusted/confirm?ref=wcr_demo`);
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("request_ref 不是批准能力");
    expect(html).toContain("confirmations/by-ref/");
    expect(html).toContain("textContent=JSON.stringify(projection.snapshot");
    expect(html).toContain("navigator.credentials.get");
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
    expect(script).toContain("批准本次报价");
    expect(script).toContain("拒绝本次还价");
    expect(script).toContain("拒绝旧版还价");
    expect(script).toContain("旧版记录缺少买家签名");
    expect(script).toContain("旧记录未注明到期时间");
    expect(script).toContain("确认恢复接待");
    expect(script).toContain("签名并拒绝恢复申请");
    expect(script).toContain("登录原店，继续设备确认");
    expect(script).not.toContain("location.href");
    expect(() => new Script(script!)).not.toThrow();
    expect(html).not.toContain("innerHTML");
  });
});

it("店内改名只能由原店页面核对后手动确认，不传入或回显任意外部名称", async () => {
  const id = "name_" + "a".repeat(48);
  const path = "/merchant/trusted/review?display=" + id;
  for (const invalid of [path + "&next=bad", path.slice(0,-1), path + "&display=" + id])
    expect((await fetch(base+invalid)).status).toBe(404);
  const response = await fetch(base + path);
  expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const html = await response.text();
  expect(html).not.toContain(id);
  expect(html).not.toContain("innerHTML");
  const go = {disabled:true,onclick:undefined as undefined|(()=>Promise<void>)};
  const nodes = {go,snapshot:{textContent:""},status:{textContent:""}};
  const calls: object[] = [];
  new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!).runInNewContext({
    window:{}, document:{getElementById:(key:keyof typeof nodes)=>nodes[key]}, URLSearchParams,
    location:new URL(base + path),
    fetch:async(url:string,init?:{body:string})=>{
      if (url.endsWith("/session")) return Response.json({csrf_token:"fixture"});
      expect(url).toEqual("/merchant/api/v1/runtime/display-name/review");
      const body=JSON.parse(init!.body);
      calls.push(body);
      const names={card_name:"公开名",runtime_name:"接待名"};
      return Response.json(body.action==="inspect"
        ? {...names,status:"awaiting_owner",display_name:"原名",proposed_display_name:"新名<店>",snapshot:"one",expires_at:new Date().toISOString()}
        : {...names,status:"applied",display_name:"新名<店>",changed_since:false,public_change:false});
    },
  });
  await new Promise((resolve)=>setImmediate(resolve));
  expect(calls).toEqual([{action:"inspect",review_id:id}]);
  for (const name of ["原名","新名<店>","公开名","接待名"]) expect(nodes.snapshot.textContent).toContain(name);
  expect(go.disabled).toBe(false);
  await go.onclick!();
  expect(go.disabled).toBe(true);
  expect(calls.at(-1)).toEqual({action:"confirm",review_id:id,snapshot:"one"});
  expect(nodes.status.textContent).toContain("已保存店内显示名");
});

it("备用登记页只能由两次独立点击分别创建凭据和使用原凭据签名", async () => {
  expect((await fetch(base + "/merchant/trusted/backup")).status).toBe(404);
  const pageServer = createServer(createTrustedWorkbenchPageHandler({ backup: true }));
  await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
  try {
    const address = pageServer.address();
    if (!address || typeof address === "string") throw Error();
    const path = "http://127.0.0.1:" + address.port + "/merchant/trusted/backup";
    expect((await fetch(path + "?next=untrusted")).status).toBe(404);
    const response = await fetch(path);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html = await response.text();
    expect(html).not.toMatch(/innerHTML|x-registration-authorization|\/approvals\//);
    const button = () => ({
      disabled: true,
      onclick: undefined as undefined | (() => Promise<void>),
    });
    const nodes = {
      prepare: button(),
      confirm: button(),
      receipt: button(), "receipt-panel": {hidden:true},
      shop: { textContent: "" },
      status: { textContent: "" },
    };
    const calls: string[] = [];
    const steps: string[] = [];
    const bytes = Uint8Array.of(1);
    const script = new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    script.runInNewContext({
      window: {},
      atob,
      btoa,
      location: new URL(path),
      URLSearchParams,
      document: { getElementById: (key: keyof typeof nodes) => nodes[key] },
      navigator: {
        credentials: {
          create: async () => {
            steps.push("create");
            return {
              id: "new",
              rawId: bytes,
              type: "public-key",
              getClientExtensionResults: () => ({}),
              response: { clientDataJSON: bytes, attestationObject: bytes },
            };
          },
          get: async ({
            publicKey,
          }: {
            publicKey: { allowCredentials: { id: Uint8Array }[]; userVerification: string };
          }) => {
            steps.push("sign");
            expect(publicKey.userVerification).toBe("required");
            expect(publicKey.allowCredentials.map((row) => row.id[0])).toEqual([2]);
            return {
              id: "old",
              response: { clientDataJSON: bytes, authenticatorData: bytes, signature: bytes },
            };
          },
        },
      },
      fetch: async (url: string, init?: { body: string }) => {
        if (url.endsWith("/session")) return Response.json({ csrf_token: "fixture" });
        const action = url.split("/").at(-1)!;
        calls.push(action);
        const body = JSON.parse(init!.body);
        if (action === "options")
          return Response.json({
            request_id: "test",
            options: { challenge: "AQ", user: { id: "AQ" }, excludeCredentials: [{ id: "Ag" }] },
          });
        expect(body.request_id).toBe("test");
        if (action === "stage")
          return Response.json({
            challenge: "AQ",
            allow_credentials: [{ id: "Ag" }],
            request_ref: "backup_"+"a".repeat(64),
            expires_at: new Date(Date.now() + 2e5).toISOString(),
          });
        expect(body.assertion.credential_id).toBe("old");
        return Response.json({ status: "registered", credential_count: 2 });
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(calls).toEqual([]);
    expect(nodes.confirm.disabled).toBe(true);
    expect(nodes.prepare.disabled).toBe(false);
    await nodes.prepare.onclick!();
    expect(calls).toEqual(["options", "stage"]);
    expect(steps).toEqual(["create"]);
    expect(nodes.status.textContent).toContain("尚未获准");
    expect(nodes.confirm.disabled).toBe(false);
    await nodes.confirm.onclick!();
    expect(nodes.confirm.disabled).toBe(true);
    expect(steps).toEqual(["create", "sign"]);
    expect(calls).toEqual(["options", "stage", "confirm"]);
    expect(nodes.status.textContent).toContain("备用凭据已登记");
    expect(nodes["receipt-panel"].hidden).toBe(false);
    expect(nodes.receipt.disabled).toBe(false);
  } finally {
    pageServer.closeAllConnections();
    await new Promise<void>((resolve) => pageServer.close(() => resolve()));
  }
});

it("人工订单更正仅在原店精确页面预览后确认，预览和返回都不保存",async()=>{
 const id="ord_12345678-1234-4567-8888-123456789abc",ref="oc_"+"b".repeat(48);
 const path="/merchant/trusted/review?order="+id+"&request="+ref;
 for(const wrong of [path+"&next=external",path.slice(0,-1),path+"&order="+id,path.replace("order=","csv=")])
   expect((await fetch(base+wrong)).status).toBe(404);
 const response=await fetch(base+path);
 expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
 const html=await response.text();
 expect(html).not.toContain(id);expect(html).not.toContain(ref);
 expect(html).not.toMatch(/innerHTML|localStorage|postMessage/);
 const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
 class Element{
  children:Element[]=[];textContent="";disabled=false;value="";hidden=false;
  onclick?:()=>Promise<void>;
  appendChild(child:Element){this.children.push(child)}
  querySelectorAll(){return this.children.slice(0,3).map(w=>w.children[0])}
 }
 const elements=new Map<string,Element>();
 const field=(name:string)=>{
  if(!elements.has(name))elements.set(name,new Element());
  return elements.get(name)!;
 };
 const actions:string[]=[];
 const current={observed_at:"2026-12-12T04:00:00.000Z",total:"20.00",lines:[{sku:"<b>test</b>",quantity:1,line_total:"20.00"}]};
 script.runInNewContext({window:{},location:new URL(base+path),URLSearchParams,
   document:{getElementById:field,createElement:()=>new Element()},
   fetch:async(url:string,init?:{body:string})=>{
    if(url.endsWith("/session"))return Response.json({csrf_token:"fixed"});
    expect(url).toBe("/merchant/api/v1/orders/manual-correction");
    const b=JSON.parse(init!.body);
    expect(b.record_id).toBe(id);expect(b.request_id).toBe(ref);
    actions.push(b.action);
    if(b.action==="inspect")return Response.json({order_no:"00007",revision:0,status:"review",current,original:current,snapshot:"initial",expires_at:99});
    expect(b.lines[0].line_total).toBe("31.00");
    if(b.action==="preview"){
     expect(b.snapshot).toBe("initial");
     return Response.json({status:"preview",proposed:{...current,total:"31.00",lines:b.lines},snapshot:"reviewed"});
    }
    expect(b.snapshot).toBe("reviewed");
    return Response.json({status:"corrected",revision:1});
   }});
 await new Promise(resolve=>setImmediate(resolve));
 expect(actions).toEqual(["inspect"]);
 expect(field("before").textContent).toContain("<b>test</b>");
 field("lines").children[0]!.querySelectorAll()[2]!.value="31.00";
 await field("preview").onclick!();
 expect(actions).toEqual(["inspect","preview"]);
 expect(field("after").textContent).toContain("31.00");
 await field("back").onclick!();
 await field("save").onclick!();
 expect(actions).toHaveLength(2);
 await field("preview").onclick!();
 await field("save").onclick!();
 await field("save").onclick!();
 expect(actions).toEqual(["inspect","preview","preview","confirm"]);
 expect(field("status").textContent).toContain("更正已保存");
});

it("私有底价页面需两次一致输入及明确确认，进入页面和返回修改都不保存",async()=>{
 const ref="fl_"+"a".repeat(48);
 const path="/merchant/trusted/review?floor="+ref;
 for(const wrong of [path+"&amount=11",path+"&next=external",path.slice(0,-1),path+"&floor="+ref])
   expect((await fetch(base+wrong)).status).toBe(404);
 const response=await fetch(base+path);
 expect(response.status).toBe(200);
 expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
 const html=await response.text();
 expect(html).not.toMatch(/innerHTML|localStorage|postMessage|price_floors|min_unit_price_private/);
 expect(html).not.toContain(ref);
 expect(html.match(/type="password"/g)).toHaveLength(2);
 const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
 type Node={value:string;checked:boolean;disabled:boolean;hidden:boolean;textContent:string;
  onclick?:()=>Promise<void>;onchange?:()=>void};
 const nodes=new Map<string,Node>();
 const el=(key:string)=>{
  if(!nodes.has(key))nodes.set(key,{value:"",checked:false,disabled:false,hidden:false,textContent:""});
  return nodes.get(key)!;
 };
 const calls:string[]=[];
 const summary={scope:"product",sku:"A",title:"<a>product</a>",default_configured:true,configured:true,affected:1,overrides:0};
 script.runInNewContext({window:{},location:new URL(base+path),URLSearchParams,
   document:{getElementById:el},fetch:async(url:string,init?:{body:string})=>{
     if(url.endsWith("/session"))return Response.json({csrf_token:"fixed"});
     expect(url).toBe("/merchant/api/v1/policy/private-floor");
     const body=JSON.parse(init!.body);
     expect(body.request_id).toBe(ref);calls.push(body.action);
     if(body.action==="inspect")return Response.json({...summary,status:"review",expires_at:new Date(Date.now()+300000).toISOString(),snapshot:"start"});
     if(body.mode==="set")expect(body.amount).toBe("19.37");
     else expect(body).not.toHaveProperty("amount");
     if(body.action==="preview"){
       expect(body.snapshot).toBe("start");
       return Response.json({...summary,status:"preview",snapshot:"check",mode:body.mode});
     }
     expect(body.snapshot).toBe("check");
     return Response.json({status:"applied"});
   }});
 await new Promise(resolve=>setImmediate(resolve));
 expect(calls).toEqual(["inspect"]);
 expect(el("scope").textContent).toContain("<a>product</a>");
 el("value").value="19.37";el("repeat").value="19.36";
 await el("review").onclick!();
 expect(calls).toEqual(["inspect"]);
 el("repeat").value="19.37";
 await el("review").onclick!();
 expect(calls).toEqual(["inspect","preview"]);
 expect(el("value").value+el("repeat").value).toBe("");
 expect([...nodes.values()].map(n=>n.textContent).join("")).not.toContain("19.37");
 await el("back").onclick!();
 await el("save").onclick!();
 expect(calls).toHaveLength(2);
 el("clear").checked=true;el("clear").onchange!();
 await el("review").onclick!();
 expect(el("effect").textContent).toContain("按全店默认底价");
 await el("save").onclick!();
 await el("save").onclick!();
 expect(calls).toEqual(["inspect","preview","preview","confirm"]);
 expect(el("status").textContent).toContain("已保存");
});

it("恢复页分开创建与本人确认，恢复码不进地址、正文或审批请求",async()=>{
  expect((await fetch(base+"/merchant/trusted/recover")).status).toBe(404);
  const recoveryServer=createServer(createTrustedWorkbenchPageHandler({recover:true}));
  await new Promise<void>(resolve=>recoveryServer.listen(0,"127.0.0.1",resolve));
  try {
    const address=recoveryServer.address();if(!address||typeof address==="string")throw Error();
    const path="http://127.0.0.1:"+address.port+"/merchant/trusted/recover";
    expect((await fetch(path+"?code=not-allowed")).status).toBe(404);
    const response=await fetch(path);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const html=await response.text();
    expect(html).not.toMatch(/innerHTML|x-registration-authorization|\/approvals\//);
    const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
    const button=()=>({disabled:true,onclick:undefined as undefined|(()=>Promise<void>)});
    const nodes={begin:button(),finish:button(),receipt:button(),"receipt-panel":{hidden:true},proof:{value:"",oninput:undefined as undefined|(()=>void)},
      consent:{checked:false,onchange:undefined as undefined|(()=>void)},reference:{textContent:""},status:{textContent:""},
      impact:{textContent:""},review:{hidden:true},shop:{textContent:""}};
    const bytes=Uint8Array.of(1);
    const code="A".repeat(43);
    const calls:{url:string;body?:string;headers?:Record<string,string>}[]=[];
    const steps:string[]=[];
    script.runInNewContext({
      window:{},URLSearchParams,location:new URL(path),btoa,atob,
      document:{getElementById:(key:keyof typeof nodes)=>nodes[key]},
      navigator:{credentials:{
        create:async()=>{steps.push("create");return {id:"new",rawId:bytes,type:"public-key",getClientExtensionResults:()=>({}),
          response:{clientDataJSON:bytes,attestationObject:bytes}};},
        get:async({publicKey}:{publicKey:{userVerification:string,allowCredentials:{id:Uint8Array}[]}})=>{
          steps.push("sign");expect(publicKey.userVerification).toBe("required");
          expect(publicKey.allowCredentials.map(c=>c.id[0])).toEqual([1]);
          return {id:"new",response:{clientDataJSON:bytes,authenticatorData:bytes,signature:bytes}};
        }
      }},
      fetch:async(url:string,init?:{body?:string;headers?:Record<string,string>})=>{
        calls.push({url,...init});
        if(url.endsWith("/session"))return Response.json({csrf_token:"local"});
        if(url.endsWith("/options"))return Response.json({request_id:"test",retire_count:2,options:{challenge:"AQ",user:{id:"Ag"},excludeCredentials:[]}});
        if(url.endsWith("/stage"))return Response.json({request_ref:"recover_"+"a".repeat(64),challenge:"AQ",credential_id:"new",rp_id:"127.0.0.1",
             retire_count:2,expires_at:"2099-01-01T00:00:00Z"});
        return Response.json({status:"recovered",credential_count:1,retired:2});
      }});
    await new Promise(r=>setImmediate(r));
    expect(calls.map(c=>c.url)).toEqual(["/merchant/api/session"]);
    await nodes.begin.onclick!();
    expect(steps).toEqual(["create"]);expect(nodes.review.hidden).toBe(false);
    expect(nodes.impact.textContent).toContain("停用 2");
    nodes.proof.value=code;nodes.proof.oninput!();
    expect(nodes.finish.disabled).toBe(true);
    await nodes.finish.onclick!();expect(steps).toEqual(["create"]);
    nodes.consent.checked=true;nodes.consent.onchange!();expect(nodes.finish.disabled).toBe(false);
    await nodes.finish.onclick!();
    expect(steps).toEqual(["create","sign"]);
    expect(nodes.proof.value).toBe("");
    expect(nodes.status.textContent).toContain("已恢复审批设备");
    expect(nodes["receipt-panel"].hidden).toBe(false);
    expect(nodes.receipt.disabled).toBe(false);
    expect(calls.at(-1)?.headers?.["x-recovery-authorization"]).toBe(code);
    expect(calls.slice(0,-1).every(c=>!JSON.stringify(c).includes(code))).toBe(true);
    expect(calls.every(c=>!c.url.includes(code)&&!c.body?.includes(code))).toBe(true);
    expect(JSON.parse(calls.at(-1)!.body!)).toMatchObject({replace_all:true,retire_count:2});
  } finally { recoveryServer.closeAllConnections();await new Promise<void>(resolve=>recoveryServer.close(()=>resolve())); }
});

it.each(["recover","backup"] as const)("设备 %s 确认响应丢失后自动查原单，刷新仅重查且不再触发签名",async kind=>{
 const server=createServer(createTrustedWorkbenchPageHandler({recover:true,backup:true}));
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 try {
  const address=server.address();
  if(!address||typeof address==="string")throw Error();
  const url=new URL("http://127.0.0.1:"+address.port+"/merchant/trusted/"+kind);
  const html=await (await fetch(url)).text();
  const script=new Script(/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)![1]!);
  const ref=(kind==="backup"?"backup_":"recover_")+"9".repeat(64);
  const storage=new Map<string,string>();
  const code="x".repeat(43);
  const bytes=Uint8Array.of(1);
  const calls:string[]=[];
  let created=0,signed=0,canRead=false;
  const button=()=>({disabled:true,value:"",checked:false,textContent:"",hidden:true,
    onclick:undefined as undefined|(()=>Promise<void>),onchange:undefined as undefined|(()=>void)});
  async function render(){
    const nodes:Record<string,ReturnType<typeof button>>={};
    const get=(id:string)=>nodes[id]??=button();
    script.runInNewContext({
     window:{sessionStorage:{setItem:(key:string,value:string)=>storage.set(key,value),
      getItem:(key:string)=>storage.get(key),removeItem:(key:string)=>storage.delete(key)}},
     URLSearchParams,location:url,btoa,atob,document:{getElementById:get},
     navigator:{credentials:{
      create:async()=>{created++;return {id:"new",rawId:bytes,type:"public-key",getClientExtensionResults:()=>({}),
       response:{clientDataJSON:bytes,attestationObject:bytes}};},
      get:async()=>{signed++;return {id:kind==="backup"?"old":"new",response:{
       authenticatorData:bytes,clientDataJSON:bytes,signature:bytes}};},
     }},
     fetch:async(path:string,init:{body:string,headers:Record<string,string>})=>{
      if(path.endsWith("/session"))return Response.json({csrf_token:"session"});
      const action=path.split("/").at(-1)!;
      calls.push(action);
      expect(path).not.toContain(ref);
      if(action==="options")return Response.json({request_id:"original",retire_count:2,
       options:{challenge:"AQ",user:{id:"Ag"},excludeCredentials:[]}});
      if(action==="stage")return Response.json({request_ref:ref,challenge:"AQ",credential_id:"new",
       allow_credentials:[{id:"Ag"}],rp_id:url.hostname,retire_count:2,expires_at:"2099-01-01T00:00:00Z"});
      if(action==="confirm")throw Error("response lost after commit");
      expect(action).toBe("receipt");
      expect(JSON.parse(init.body)).toEqual({request_ref:ref});
      expect(init.headers).not.toHaveProperty("x-recovery-authorization");
      expect(JSON.stringify(init)).not.toContain(code);
      return Response.json(canRead?{status:"completed",retired:kind==="backup"?0:2,credential_state:"revoked",
       completed_at:"2026-12-13T03:00:00.000Z"}:{status:"unverified"});
     },
    });
    await new Promise(r=>setImmediate(r));
    return get;
  }
  const get=await render();
  const start=kind==="backup"?"prepare":"begin",finish=kind==="backup"?"confirm":"finish";
  await get(start).onclick!();
  expect(storage.size).toBe(0);
  if(kind==="recover"){
   get("proof").value=code;get("consent").checked=true;get("consent").onchange!();
  }
  await get(finish).onclick!();
  expect(calls).toEqual(["options","stage","confirm","receipt"]);
  expect(get("status").textContent).toContain("暂时无法核实");
  expect(get("receipt-panel").hidden).toBe(false);
  expect([...storage.values()]).toEqual([ref]);
  await get("receipt").onclick!();
  expect(calls.at(-1)).toBe("receipt");
  canRead=true;
  const second=await render();
  expect(calls).toEqual(["options","stage","confirm","receipt","receipt","receipt"]);
  expect([signed,created]).toEqual([1,1]);
  expect(second(start).disabled).toBe(true);
  expect(second("status").textContent).toContain("后来已停用");
  expect(second("receipt-panel").hidden).toBe(true);
  expect(storage.size).toBe(0);
 }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
