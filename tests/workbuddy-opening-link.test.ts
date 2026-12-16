import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, expect, vi } from "vitest";
import { publishSelectedWorkbook } from "../src/workbuddy-adapter/publish-excel.js";
import { createAuthorizationRequest } from "../src/workbuddy-adapter/oauth.js";
import { openingId } from "../src/cloud/opening-request.js";
import { InstanceUnavailableError, InstanceAuthorizationError } from "../src/workbuddy-adapter/mcp-client.js";
import * as openingLink from "../src/workbuddy-adapter/opening-link.js";
import { checkOpeningOwner, parseOpeningLink, readOpeningStatus, waitForActivation } from "../src/workbuddy-adapter/opening-link.js";
import { startSetupServer, runWorkbuddyAdapterCli } from "../src/workbuddy-adapter/cli.js";
const origin = "https://test.app.workbuddy.host";
const seed = () => ({
  app_id: "unique-1",
  store_name: "店铺",
  origin,
  runtime_owner: "merchant-" + "b".repeat(32),
  created_at: new Date().toISOString(),
});
const access = origin + "/?sharecode=private-share";
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
it("同名同域不代替原部署，使用原始安装请求匹配，禁止跨域、过期、任意权限和凭据注入", () => {
  const opening = seed();
  const link = parseOpeningLink({ opening, share_link: access });
  expect(link.id).toBe(openingId(opening));
  expect(link.id).not.toBe(openingId({ ...opening, app_id: "other" }));
  expect(link.id).not.toBe(openingId({ ...opening, runtime_owner: "merchant-" + "a".repeat(32) }));
  expect(link.binding.mcpUrl).toBe(origin + "/mcp");
  expect(link.privateOwner).toBeUndefined();
  expect(parseOpeningLink({opening, private_owner:true}).privateOwner).toBe(true);
  expect(() => parseOpeningLink({ opening }, Date.parse(opening.created_at) + 1800000)).toThrow();
  for (const bad of [
    { opening, excel_selection: "/private/merchant.xlsx" },
    { opening, excel_selection: {file: "not-a-reference"} },
    { opening, excel_selection: "xsel_"+"0".repeat(48), file:"/private/merchant.xlsx" },
    { opening, private_owner: false },
    { opening, owner_checks: "v1" },
    { opening, private_owner: true, owner_checks: "off" },
    { opening, private_owner: {url:"https://example.org"} },
    { opening, admin_password: "no" },
    { opening, scopes: ["merchant:owner"] },
    { opening, share_link: access.replace("test.", "other.") },
    { opening, share_link: access + "&sharecode=x" },
    { opening, share_link: access + "%0aBAD" },
    ...[
      "https://example.com",
      "http://127.0.0.1",
      "https://test.app.workbuddy.host:8081",
      origin + "/mcp",
      origin + "?sharecode=bad",
    ].map((origin) => ({ opening: { ...opening, origin } })),
  ]) {
    expect(() => parseOpeningLink(bad)).toThrow();
  }
});
it("老实例没有首批上架提示时拒绝组合授权，常规连接继续可用",()=>{
  const {binding}=parseOpeningLink({opening:seed()});
  const scopes=["merchant:read","merchant:excel-publish"];
  const input={binding,clientId:"fixture",redirectUri:"http://127.0.0.1:7000/oauth/callback",shareCode:"",scopes,
    metadata:{issuer:origin,authorization_endpoint:origin+"/oauth/authorize",registration_endpoint:origin+"/oauth/register",
      token_endpoint:origin+"/oauth/token",scopes_supported:scopes}};
  expect(createAuthorizationRequest(input).state).not.toContain("kw_first_excel_");
  expect(()=>createAuthorizationRequest({...input,firstExcel:true})).toThrow(/开店并上架/);
  const first=createAuthorizationRequest({...input,firstExcel:true,metadata:{...input.metadata,kiwi_first_excel_consent:true}});
  expect(first.state).toMatch(/^kw_first_excel_[A-Za-z0-9_-]{43}$/);
  expect(new URL(first.url).searchParams.get("state")).toBe(first.state);
  expect(()=>createAuthorizationRequest({...input,existingExcel:"add"})).toThrow(/原店授权并上架/);
  const meta={...input.metadata,kiwi_existing_excel_consent:true as const,kiwi_first_excel_consent:true as const};
  expect(()=>createAuthorizationRequest({...input,existingExcel:"update",metadata:meta,firstExcel:true})).toThrow();
  expect(()=>createAuthorizationRequest({...input,existingExcel:"update",metadata:meta,scopes:["merchant:read"]})).toThrow();
  expect(createAuthorizationRequest({...input,existingExcel:"add",metadata:meta}).state).toMatch(/^kw_store_add_[A-Za-z0-9_-]{43}$/);
  expect(createAuthorizationRequest({...input,existingExcel:"update",metadata:meta}).state).toMatch(/^kw_store_update_[A-Za-z0-9_-]{43}$/);

});
it("模型不可用地址、文件或数据目录参数发起绑定", async () => {
  expect(await runWorkbuddyAdapterCli(["finish-opening", "--data-dir", "/tmp"])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["store", origin])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["runtime", origin])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["runtime", "upgrade","--data-dir","/tmp"])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["runtime", "apply"])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["device","backup",origin])).toBe(2);
  expect(await runWorkbuddyAdapterCli(["device","reset"])).toBe(2);
});
it("仅核对已授权的商品发布能力，不返回敏感字段、不将空值冒充零商品", async () => {
  const id = openingId(seed());
  const fields: Record<string, unknown> = {
    opening_id: id,
    source: "file-product-table",
    service_state: "OPERATING",
    connection: "published",
    card_published: true,
    excel_authorized: true,
    local_products: 0,
    token: "secret",
    admin_password: "secret",
  };
  const client = {
    listTools: async () => [
      { name: "kiwi_merchant_store_status" },
      { name: "kiwi_merchant_publish_excel" },
    ],
    callTool: async () => ({ structuredContent: fields, text: "", isError: false }),
  };
  const ready = await readOpeningStatus(client, id);
  expect(ready).toMatchObject({ status: "ready_for_excel", local_products: 0 });
  expect(JSON.stringify(ready)).not.toMatch(/secret|opening_id/);
  Object.assign(fields,{device_state:"registered",backup_available:true,credential_count:2,credential_id:"private"});
  const enrolled=await readOpeningStatus(client,id);
  expect(enrolled).toMatchObject({backup_available:true,credential_count:2});
  expect(JSON.stringify(enrolled)).not.toContain("private");
  for (const pilot_status of ["approval_in_progress","approval_recovery_required"]){
    const changed={...fields,pilot_status,recovery_available:true,last_recovery_at:"2026-12-13T13:00:00.000Z",request_ref:"private",code_sha256:"private"};
    const view=await readOpeningStatus({...client,callTool:async()=>({structuredContent:changed,text:"",isError:false})},id);
    expect(view).toMatchObject({pilot_status,recovery_available:true,last_recovery_at:changed.last_recovery_at});
    expect(JSON.stringify(view)).not.toContain("private");
    const bad=await readOpeningStatus({...client,callTool:async()=>({structuredContent:{...changed,device_state:"available",last_recovery_at:"yesterday"},text:"",isError:false})},id);
    expect(bad).not.toHaveProperty("recovery_available");
    expect(bad).not.toHaveProperty("last_recovery_at");
  }
  for(const patch of [{device_state:"recovery_required"},{credential_count:0},{credential_count:1.5},
    {backup_available:false},{card_published:false}]){
    const old={...fields};
    Object.assign(fields,patch);
    const unavailable=await readOpeningStatus(client,id);
    expect(unavailable).not.toHaveProperty("backup_available");
    expect(unavailable).not.toHaveProperty("credential_count");
    Object.assign(fields,old);
  }
  Object.assign(fields,{runtime_version:"0.12.48",active_products:2,managed_upgrade_available:true,
    owner_url:"https://other.invalid",bootstrapToken:"private"});
  const active=await readOpeningStatus(client,id);
  expect(active).toMatchObject({runtime_version:"0.12.48",active_products:2,managed_upgrade_available:true});
  expect(JSON.stringify(active)).not.toMatch(/other.invalid|private/);
  Object.assign(fields,{runtime_version:"9.9.9\nprivate",active_products:-1,managed_upgrade_available:"yes"});
  const unverified=await readOpeningStatus(client,id);
  for(const key of ["runtime_version","managed_upgrade_available","active_products"])
    expect(unverified).not.toHaveProperty(key);
  fields.local_products = null;
  expect(await readOpeningStatus(client, id)).toMatchObject({
    status: "connected",
    local_products: null,
    code: "CHECK_PRODUCT_SOURCE",
  });
  fields.local_products = 2;
  fields.connection = "paused";
  expect(await readOpeningStatus(client, id)).toMatchObject({
    card_verified: false,
    status: "connected",
  });
  fields.opening_id = "different";
  await expect(readOpeningStatus(client, id)).rejects.toThrow();
});
it.each(["deny", "wrong_store", "race", "extra_scope", "partial_scope", "lost_private_owner"])(
  "新授权失败保留原绑定，错单不保存令牌 %s",
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-opening-"));
    dirs.push(dir);
    const opening = seed();
    const link = parseOpeningLink({
      opening,
      share_link: access,
      ...(mode === "lost_private_owner" ? { private_owner: true, owner_checks: "v1" } : {}),
    });
    if (mode === "lost_private_owner")
      vi.spyOn(openingLink, "checkOpeningOwner").mockResolvedValue(false);
    const server = await startSetupServer(dir, link);
    const original = globalThis.fetch;
    const seen: string[] = [];
    const dispatched: string[] = [];
    const scopes = ["merchant:read", "merchant:excel-publish"];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
      const url = new URL(String(target));
      if (url.origin === server.origin) return original(target, init);
      expect(url.origin).toBe(origin);
      expect(new Headers(init?.headers).get("x-share-code")).toBe("private-share");
      seen.push(url.pathname);
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: origin + "/oauth/authorize",
          token_endpoint: origin + "/oauth/token",
          registration_endpoint: origin + "/oauth/register",
          revocation_endpoint: origin + "/oauth/revoke",
          scopes_supported: scopes,
          code_challenge_methods_supported: ["S256"],
        });
      if (url.pathname === "/oauth/register")
        return Response.json({
          client_id: "test",
          redirect_uris: [server.origin + "/oauth/callback"],
        });
      if (url.pathname === "/oauth/token")
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          token_type: "Bearer",
          // 无表开店只请求 merchant:read；extra_scope 模拟服务端越权多授，
          // 其余模式模拟实例如实授予只读范围。
          scope: mode === "extra_scope" ? scopes.join(" ") : "merchant:read",
          expires_in: 900,
        });
      if (url.pathname === "/oauth/revoke") return Response.json({});
      if (url.pathname === "/mcp") {
        const req = JSON.parse(String(init?.body));
        if (req.method === "tools/call") dispatched.push(req.params?.name);
        const result =
          req.method === "tools/list"
            ? {
                tools: [
                  { name: "kiwi_merchant_store_status" },
                  { name: "kiwi_merchant_publish_excel" },
                ],
              }
            : {
                structuredContent: {
                  source: "file-product-table",
                  opening_id: mode === "wrong_store" ? "other" : link.id,
                  excel_authorized: true,
                },
              };
        return Response.json({ jsonrpc: "2.0", id: req.id, result });
      }
      throw Error("Unexpected route");
    });
    try {
      const entry = await fetch(server.link!, { redirect: "manual" });
      const authorize = new URL(entry.headers.get("location")!);
      expect(authorize.searchParams.has("sharecode")).toBe(false);
      // 无表只读：未带首批选单的开店只申请精确的 merchant:read，无上架前缀 state。
      expect(authorize.searchParams.get("scope")).toBe("merchant:read");
      const state = authorize.searchParams.get("state")!;
      expect(state.startsWith("kw_first_excel_")).toBe(false);
      const callback = authorize.searchParams.get("redirect_uri")!;
      if (mode === "race")
        writeFileSync(
          join(dir, "binding.json"),
          JSON.stringify({ version: 1, clientId: "another-client" }),
        );
      const back = await fetch(
        callback + "?state=" + state + (mode === "deny" ? "&error=access_denied" : "&code=once"),
      );
      const denied = mode === "deny";
      const overGranted = mode === "extra_scope";
      const readOnlyDone = mode === "partial_scope";
      expect(back.status).toBe(denied || readOnlyDone ? 200 : 400);
      if (denied) {
        expect(back.headers.get("content-type")).toContain("text/html");
        expect(back.headers.get("cache-control")).toBe("no-store");
        expect(await back.text()).toContain("不会撤回开店申请");
      }
      expect(await server.completion).toMatchObject({
        ...(readOnlyDone
          ? // 拒绝写入不模糊只读进度：只读授权如实核实原店并完成本次连接，
            // 不再因缺少上架权限阻塞；本店其余状态仍如实投影。
            { status: "connected", code: "CHECK_SERVICE", excel_authorized: true, local_products: null }
          : { status: "blocked" }),
        ...(denied ? { code: "AUTHORIZATION_DENIED" } : {}),
        ...(mode === "lost_private_owner" ? { code: "OWNER_CONTEXT_UNVERIFIED" } : {}),
        ...(mode === "wrong_store" || mode === "race" || overGranted
          ? { code: "CHECK_ORIGINAL_STORE" }
          : {}),
      });
      // 只读授权全程不触发上架工具；本店 excel 能力只来自实例自有记录。
      // deny 与越权多授在令牌交换处即终止，不会发起任何 MCP 调用。
      expect(dispatched).toEqual(
        denied || overGranted ? [] : ["kiwi_merchant_store_status"],
      );
      expect(existsSync(join(dir, "token.enc"))).toBe(readOnlyDone);
      if (mode === "race")
        expect(readFileSync(join(dir, "binding.json"), "utf8")).toContain("another-client");
      else expect(existsSync(join(dir, "binding.json"))).toBe(readOnlyDone);
      if (denied) expect(seen).not.toContain("/oauth/token");
      else if (overGranted || readOnlyDone)
        // 无表额外写入拒绝：服务端越权多授的令牌即拒即弃，不落盘也不需要撤回；
        // 只读成功路径同样没有可撤回的本机令牌以外操作。
        expect(seen.filter((path) => path === "/oauth/revoke")).toHaveLength(0);
      else expect(seen.filter((path) => path === "/oauth/revoke")).toHaveLength(2);
    } finally {
      await server.close();
    }
  },
);

it.each(["granted", "read_only_token", "store_not_authorized"])(
  "首批明确上架必须同时读和 excel-publish，缺一或本店未授权都不得绑定 %s",
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "kiwi-opening-"));
    dirs.push(dir);
    const opening = seed();
    const link = parseOpeningLink({
      opening,
      share_link: access,
      excel_selection: "xsel_" + "0".repeat(48),
    });
    const server = await startSetupServer(dir, link);
    const original = globalThis.fetch;
    const seen: string[] = [];
    const dispatched: string[] = [];
    const granted = ["merchant:read", "merchant:excel-publish"];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (target, init) => {
      const url = new URL(String(target));
      if (url.origin === server.origin) return original(target, init);
      expect(url.origin).toBe(origin);
      expect(new Headers(init?.headers).get("x-share-code")).toBe("private-share");
      seen.push(url.pathname);
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: origin + "/oauth/authorize",
          token_endpoint: origin + "/oauth/token",
          registration_endpoint: origin + "/oauth/register",
          revocation_endpoint: origin + "/oauth/revoke",
          scopes_supported: granted,
          kiwi_first_excel_consent: true,
          code_challenge_methods_supported: ["S256"],
        });
      if (url.pathname === "/oauth/register")
        return Response.json({
          client_id: "test",
          redirect_uris: [server.origin + "/oauth/callback"],
        });
      if (url.pathname === "/oauth/token")
        return Response.json({
          access_token: "access",
          refresh_token: "refresh",
          token_type: "Bearer",
          scope: mode === "read_only_token" ? "merchant:read" : granted.join(" "),
          expires_in: 900,
        });
      if (url.pathname === "/oauth/revoke") return Response.json({});
      if (url.pathname === "/mcp") {
        const req = JSON.parse(String(init?.body));
        if (req.method === "tools/call") dispatched.push(req.params?.name);
        const result =
          req.method === "tools/list"
            ? {
                tools: [
                  { name: "kiwi_merchant_store_status" },
                  { name: "kiwi_merchant_publish_excel" },
                ],
              }
            : {
                structuredContent: {
                  source: "file-product-table",
                  opening_id: link.id,
                  excel_authorized: mode !== "store_not_authorized",
                },
              };
        return Response.json({ jsonrpc: "2.0", id: req.id, result });
      }
      throw Error("Unexpected route");
    });
    try {
      const entry = await fetch(server.link!, { redirect: "manual" });
      const authorize = new URL(entry.headers.get("location")!);
      // 有表读写：首批上架的开店必须精确同时申请读取与发布，并使用上架 state 前缀。
      expect(authorize.searchParams.get("scope")).toBe("merchant:read merchant:excel-publish");
      expect(authorize.searchParams.get("state")).toMatch(/^kw_first_excel_[A-Za-z0-9_-]{43}$/);
      const callback = authorize.searchParams.get("redirect_uri")!;
      const state = authorize.searchParams.get("state")!;
      const back = await fetch(callback + "?state=" + state + "&code=once");
      expect(back.status).toBe(mode === "granted" ? 200 : 400);
      expect(await server.completion).toMatchObject(
        mode === "granted"
          ? // 双 scope 齐备且本店已授权上架：只读核对如实投影，本店其余状态另核。
            { status: "connected", code: "CHECK_SERVICE", excel_authorized: true, local_products: null }
          : { status: "blocked", code: "CHECK_ORIGINAL_STORE" },
      );
      // 授权流程本身只做只读核对；首批上架在之后的 dispatch 阶段单独进行。
      // 实例少授时在令牌校验处即终止，不会发起任何 MCP 调用。
      expect(dispatched).toEqual(
        mode === "read_only_token" ? [] : ["kiwi_merchant_store_status"],
      );
      expect(existsSync(join(dir, "token.enc"))).toBe(mode === "granted");
      if (mode === "granted") {
        const binding = JSON.parse(readFileSync(join(dir, "binding.json"), "utf8")) as Record<string, unknown>;
        expect(binding.excelSelection).toBe("xsel_" + "0".repeat(48));
        expect(binding.openingId).toBe(link.id);
        expect(seen.filter((path) => path === "/oauth/revoke")).toHaveLength(0);
      } else {
        expect(existsSync(join(dir, "binding.json"))).toBe(false);
        // 实例少授或本店未授权上架时，已换取的令牌立即撤回，不保存。
        expect(seen.filter((path) => path === "/oauth/revoke")).toHaveLength(2);
      }
    } finally {
      await server.close();
    }
  },
);

it("开店尚未激活时先停下，不尝试读取或上传本地文件", async () => {
  const clientFor = vi.fn();
  const result = await publishSelectedWorkbook("/never-exists.xlsx", false, {
    ensureToken: async () => ({ scope: ["merchant:read", "merchant:excel-publish"] }),
    checkExcelOpening: async () => "CHECK_ACTIVATION",
    clientFor,
  });
  expect(result).toEqual({ status: "blocked", code: "CHECK_ACTIVATION" });
  expect(clientFor).not.toHaveBeenCalled();
});

it("仅对核实过的原安装、营业中空店和有效 Excel 授权等待，错误实例及暂停不自动推进",async()=>{
  const id=openingId(seed());
  const fields={opening_id:id,source:"file-product-table",service_state:"OPERATING",activation_pending:true,
    connection:"awaiting_confirmation",card_published:false,excel_authorized:true,local_products:0};
  const get=(patch:Record<string,unknown>={},expected?:string)=>readOpeningStatus({
    listTools:async()=>[{name:"kiwi_merchant_store_status"},{name:"kiwi_merchant_publish_excel"}],
    callTool:async()=>({text:"",isError:false,structuredContent:{...fields,...patch}}),
  },expected);
  expect(await get()).not.toHaveProperty("activation_pending");
  for(const connection of ["idle","awaiting_confirmation","authorized","bound"]){
    expect(await get({connection},id)).toMatchObject({status:"connected",code:"CHECK_ACTIVATION",activation_pending:true});
  }
  for(const patch of [{service_state:"PAUSED"},{connection:"paused"},{connection:"revoked"},{connection:"expired"},
    {connection:"unknown"},{connection:"error"},{local_products:2},{local_products:null},{card_published:true},
    {activation_pending:"true"}]){
    expect(await get(patch,id)).not.toHaveProperty("activation_pending");
  }
  // 无 Excel 等待：本店未授权上架（且本次也未申请）时仍只读等待新店激活，
  // 并如实报告 excel_authorized=false，不得伪造成就绪或失败。
  const noExcel = await get({excel_authorized:false},id);
  expect(noExcel).toMatchObject({status:"connected",code:"CHECK_ACTIVATION",activation_pending:true,excel_authorized:false});
  expect(JSON.stringify(noExcel)).not.toContain("ready_for_excel");
  await expect(get({opening_id:"other"},id)).rejects.toThrow("Wrong installation");
});

it("等待只在瞬时断线后继续查询。撤销授权、换店、超时均不伪造就绪状态",async()=>{
  const waiting={status:"connected",code:"CHECK_ACTIVATION",activation_pending:true};
  const ready={status:"ready_for_excel",excel_authorized:true,card_verified:true};
  let ms=0;
  const clock={now:()=>ms,delay:async(n:number)=>{ms+=n}};
  const probe=vi.fn(async()=>ready);
  probe.mockRejectedValueOnce(new InstanceUnavailableError("offline"));
  expect(await waitForActivation(waiting,probe,clock)).toEqual(ready);
  expect(probe).toHaveBeenCalledTimes(2);
  expect(ms).toBe(3000);
  for(const fail of [new InstanceAuthorizationError("revoked"),Error("another store")]){
    const stop=vi.fn(async()=>{throw fail});
    expect(await waitForActivation(waiting,stop,clock)).toEqual({status:"unverified",code:"CHECK_ORIGINAL_STORE"});
    expect(stop).toHaveBeenCalledTimes(1);
  }
  const inactive=vi.fn(async()=>({status:"connected",code:"CHECK_SERVICE"}));
  expect(await waitForActivation(waiting,inactive,clock)).toMatchObject({code:"CHECK_SERVICE"});
  expect(inactive).toHaveBeenCalledTimes(1);
  const stuck=vi.fn(async()=>waiting);
  ms=0;
  expect(await waitForActivation(waiting,stuck,clock)).toEqual(waiting);
  expect(ms).toBeLessThanOrEqual(90000);
  expect(stuck.mock.calls.length).toBeLessThan(24);
  const late=vi.fn(async()=>{ms+=91000;return ready});
  expect(await waitForActivation(waiting,late,clock)).toEqual(waiting);
  const old=vi.fn(async()=>ready);
  const unknown={status:"connected",code:"CHECK_ACTIVATION"};
  expect(await waitForActivation(unknown,old,clock)).toEqual(unknown);
  expect(old).not.toHaveBeenCalled();
});

it.each([
  "current",
  "old",
  "wrong-stage",
  "extra",
  "negative",
  "disconnect",
  "timeout",
  "send-failed",
])("私有开店核验只认本次随机值、阶段和原进程 %s", async (mode) => {
  const sent: Array<Record<string, unknown>> = [];
  const socket = Object.assign(new EventEmitter(), {
    connected: true,
    send: (message: Record<string, unknown>, done: (error: Error | null) => void) => {
      sent.push(message);
      done(mode === "send-failed" ? Error("closed") : null);
    },
  });
  const peer = socket as unknown as typeof process;
  const pending = checkOpeningOwner("dispatch", peer, mode === "timeout" ? 10 : 1500);
  const request = sent[0]!;
  expect(request).toEqual({
    kind: "kiwi.check",
    stage: "dispatch",
    nonce: expect.stringMatching(/^[a-zA-Z0-9_-]{43}$/),
  });
  const reply = { ...request, kind: "kiwi.checked", ok: mode !== "negative" };
  if (mode === "disconnect") socket.emit("disconnect");
  else if (mode !== "timeout")
    socket.emit("message", {
      ...reply,
      ...(mode === "wrong-stage" ? { stage: "bind" } : {}),
      ...(mode === "old" ? { nonce: "f".repeat(43) } : {}),
      ...(mode === "extra" ? { store: "other" } : {}),
    });
  expect(await pending).toBe(mode === "current");
  expect(socket.listenerCount("message")).toBe(0);
  expect(socket.listenerCount("disconnect")).toBe(0);
  const other = checkOpeningOwner("dispatch", peer, 1500);
  expect(sent[1]!.nonce).not.toBe(request.nonce);
  socket.emit("message", reply);
  expect(await other).toBe(false);
});

it("原应用已发布仍须核对本次实际运行版本，未核实前不保存原店绑定",async()=>{
  const opening=seed();
  const link=parseOpeningLink({opening,expected_runtime:"0.12.48"});
  expect(link.expectedRuntime).toBe("0.12.48");
  for(const value of ["latest","0.12","0.12.48\n","0.12.48/path",false,null,12]){
    expect(()=>parseOpeningLink({opening,expected_runtime:value})).toThrow();
  }
  const data:Record<string,unknown>={source:"file-product-table",opening_id:link.id,service_state:"OPERATING",
    connection:"published",card_published:true,excel_authorized:true,local_products:0};
  let bound=0;
  const check=()=>readOpeningStatus({
    listTools:async()=>[{name:"kiwi_merchant_store_status"},{name:"kiwi_merchant_publish_excel"}],
    callTool:async()=>({text:"",structuredContent:data,isError:false}),
  },link.id,undefined,async()=>{bound++},link.expectedRuntime);
  for(const version of [undefined, "0.12.43", "0.12.49",null]){
    data.runtime_version=version;
    await expect(check()).rejects.toThrow("Original runtime version is not confirmed");
  }
  expect(bound).toBe(0);
  data.runtime_version=link.expectedRuntime;
  expect((await check()).status).toBe("ready_for_excel");
  expect(bound).toBe(1);
});

it("只有原安装的明确撤销记录能终止等待，未核实、冲突及其他店的结果不认作撤销", async () => {
  const id = openingId(seed());
  const fields = {opening_id:id, source:"file-product-table", entry_source:"new_store", entry_mode:"conversation",
    service_state:"OPERATING", activation_pending:false, connection:"bound", card_published:false,
    excel_authorized:true, local_products:0, opening_decision:"canceled"};
  const get = (patch:Record<string,unknown> = {}) => readOpeningStatus({
    listTools:async()=>[{name:"kiwi_merchant_store_status"},{name:"kiwi_merchant_publish_excel"}],
    callTool:async()=>({text:"",isError:false,structuredContent:{...fields,...patch}}),
  }, id);
  const canceled = await get();
  expect(canceled).toMatchObject({status:"connected", code:"OPENING_CANCELED", opening_decision:"canceled", card_verified:false});
  const read = vi.fn();
  expect(await waitForActivation(canceled,read)).toBe(canceled);
  expect(read).not.toHaveBeenCalled();
  for(const patch of [{entry_source:"pilot"}, {card_published:true}, {connection:"published"},
    {activation_pending:true},{opening_id:"other"}]) await expect(get(patch)).rejects.toThrow();
  expect(await get({opening_decision:"unverified"})).not.toHaveProperty("opening_decision");
  expect(await get({opening_decision:"pending", activation_pending:true})).toMatchObject({
    code:"CHECK_ACTIVATION", opening_decision:"pending", activation_pending:true});
});

it("版本相同时仍逐次核对准备的制品，缺失或内容不同都在保存身份前停止", async () => {
  const opening = seed(), digest = "sha256:"+"a".repeat(64);
  const link = parseOpeningLink({opening,expected_runtime:"0.12.48",expected_artifact:digest});
  expect(link.expectedArtifact).toBe(digest);
  for (const value of ["latest",null,"sha256:abc",false,digest+"\n"]) {
    expect(()=>parseOpeningLink({opening,expected_runtime:"0.12.48",expected_artifact:value})).toThrow();
  }
  expect(()=>parseOpeningLink({opening,expected_artifact:digest})).toThrow();
  const observed:Record<string, unknown> = {source:"file-product-table",opening_id:link.id,
    runtime_version:"0.12.48",service_state:"OPERATING",connection:"published",card_published:true,
    excel_authorized:true,local_products:0};
  const onPublished = vi.fn();
  const read = () => readOpeningStatus({
    listTools:async()=>[{name:"kiwi_merchant_store_status"},{name:"kiwi_merchant_publish_excel"}],
    callTool:async()=>({text:"",structuredContent:observed,isError:false}),
  },link.id,undefined,onPublished,link.expectedRuntime,link.expectedArtifact);
  for (const wrong of [undefined, null, "sha256:"+"b".repeat(64)]) {
    observed.runtime_artifact = wrong;
    await expect(read()).rejects.toThrow("Original runtime version is not confirmed");
  }
  expect(onPublished).not.toHaveBeenCalled();
  observed.runtime_artifact=digest;
  const result = await read();
  expect(result.status).toBe("ready_for_excel");
  expect(JSON.stringify(result)).not.toContain(digest);
  expect(onPublished).toHaveBeenCalledTimes(1);
});

describe("开店时的浏览器决定与实际进度", () => {
  it("拒绝本次桌面连接不会把 Catalog 原申请显示成已撤回", async () => {
    const { openingDecisionPage } = await import("../src/workbuddy-adapter/owner-browser.js");
    const html = openingDecisionPage("declined", true);
    expect(html).toContain("本次未授权连接店铺");
    expect(html).toContain("不会撤回开店申请");
    expect(html).toContain("不会通过这次请求上传首批商品");
    expect(html).not.toMatch(/开店许可已撤销|已删除|上架成功/);
  });
  it("尚未就绪、已连接与开店撤销给出不同提示，未选文件时不提示首批上架", async () => {
    const { openingDecisionPage } = await import("../src/workbuddy-adapter/owner-browser.js");
    expect(openingDecisionPage("pending", true)).toContain("正在等待新店就绪");
    expect(openingDecisionPage("connected", true)).toContain("以逐行回执为准");
    expect(openingDecisionPage("canceled", true)).toContain("开店许可已撤销");
    expect(openingDecisionPage("unverified", true)).toContain("开店进度待核实");
    for (const state of ["pending","declined","connected","canceled","unverified"] as const) {
      const html = openingDecisionPage(state, false);
      expect(html).toContain('name="viewport"');
      expect(html).toContain("WorkBuddy");
      expect(html).not.toMatch(/首批商品|商品表|<form|<script|href=|商家工作台|access_token|redirect_uri|localhost/);
    }
  });
});
