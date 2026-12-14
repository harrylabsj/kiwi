// Child-process fixture only. Replace the browser and gateway in a disposable
// CLI process. The only actual transport permitted here is its loopback server.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {readFileSync} from "node:fs";
import {syncBuiltinESMExports} from "node:module";
import {DatabaseSync} from "node:sqlite";
import {MerchantOAuthServer,MerchantOAuthStore} from "../../dist/auth/merchant-oauth.js";
import {RECOVERY_GATEWAY as gateway} from "../../dist/workbuddy-adapter/oauth.js";

const status = JSON.parse(readFileSync(0,"utf8"));
const db = new DatabaseSync(":memory:");
const store = new MerchantOAuthStore({db});
const oauth = new MerchantOAuthServer({
  store, issuer:gateway, resource:gateway+"/mcp", connectorSource:"kiwi-merchant",
  multiMerchant:true, scopes:["merchant:read","catalog:read"],
});
const local = globalThis.fetch;
let calls=0, approvals=0, bearer;
globalThis.fetch = async (target, init) => {
  const url=new URL(String(target));
  assert.equal(url.origin,gateway);
  assert.equal(init.redirect,"manual");
  const headers=new Headers(init.headers);
  assert.ok(!headers.has("x-share-code") && !headers.has("x-kiwi-authorization"));
  if(url.pathname==="/mcp"){
    bearer=headers.get("authorization")?.slice(7);
    assert.deepEqual(store.getAccessToken(bearer)?.scope,["catalog:read"]);
    const request=JSON.parse(init.body);
    if(request.method!=="tools/call"){
      assert.ok(["initialize","notifications/initialized"].includes(request.method));
      return Response.json({result:{}});
    }
    assert.equal(request.params.name,"kiwi_catalog_get_service_status");
    assert.deepEqual(request.params.arguments,{});
    assert.equal(++calls,1);
    return Response.json({result:{content:[{type:"text",text:JSON.stringify(status)}]}});
  }
  const form=()=>Object.fromEntries(new URLSearchParams(String(init.body)));
  const reply=url.pathname==="/.well-known/oauth-authorization-server" ? oauth.authorizationServerMetadata()
    : url.pathname==="/oauth/register" ? oauth.register(JSON.parse(init.body))
    : url.pathname==="/oauth/token" ? oauth.token(form())
    : url.pathname==="/oauth/revoke" ? oauth.revoke(form()) : undefined;
  assert.ok(reply);
  return Response.json(reply.body??{},{status:reply.status});
};
async function authorize(link) {
  const address=new URL(link);
  assert.equal(address.hostname,"127.0.0.1");
  assert.match(address.pathname,/^\/find\/[A-Za-z0-9_-]{43}$/);
  const initial=await local(link,{redirect:"manual"});
  assert.equal(initial.status,303);
  const url=new URL(initial.headers.get("location"));
  assert.equal(url.origin,gateway);
  assert.equal(url.pathname,"/oauth/authorize");
  assert.equal(url.searchParams.get("scope"),"catalog:read");
  const owner={principal_id:"isolated",merchant_id:status.account.merchant_id,role:"owner"};
  const page=oauth.authorize(Object.fromEntries(url.searchParams),owner);
  const csrf=/name="csrf" value="([^"]+)"/.exec(page.html)?.[1];
  assert.ok(csrf);
  const approved=oauth.authorizeSubmit({csrf,decision:"approve"},owner);
  const callback=new URL(approved.headers.location);
  assert.equal(callback.origin,address.origin);
  const final=await local(callback,{redirect:"manual"});
  assert.equal(final.status,200);
  assert.equal(final.headers.has("location"),false);
  assert.doesNotMatch(await final.text(),/https?:|mkt_|cagt_|bound_|token|secret|cookie/);
  approvals++;
}
childProcess.execFile = (program,args,options,callback) => {
  assert.ok(["/usr/bin/open","/usr/bin/xdg-open"].includes(program));
  assert.equal(args.length,1);
  void authorize(args[0]).then(()=>callback(null),()=>callback(Error("local consent failed")));
};
syncBuiltinESMExports();
process.once("exit",()=>{
  assert.equal(approvals,1);
  assert.equal(calls,1);
  assert.ok(bearer && !store.getAccessToken(bearer));
  db.close();
});
