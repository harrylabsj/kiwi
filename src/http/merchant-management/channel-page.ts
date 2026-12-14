import { MERCHANT_THEME_CSS } from "../../merchant-ui/theme.js";
import {
  collectionControls,
  collectionView,
  weixinControls,
  weixinView,
  managedUpgradeClientScript,
  managedUpgradePanel,
} from "./owner-controls.js";

export type ChannelPages = {
  collection?: { maxBytes: number; maxSide: number };
  weixin?: boolean;
  upgrade?: boolean;
};

/** No OAuth token, handoff data or return URL. The only authority is the direct owner session. */
export function channelPage(nonce: string, page: keyof ChannelPages, options: ChannelPages) {
  const payments = page === "collection";
  const upgrade = page === "upgrade";
  const title = upgrade ? "升级云端接待服务" : payments ? "支付宝收款设置" : "店主微信";
  const hint = upgrade
    ? "请核对店铺和目标版本。确认升级后，接待服务会短暂重启。请勿把口令或授权码发到对话中。"
    : payments
      ? "仅在这里填写收款资料，预览后再确认。"
      : "仅在配对时使用店主本人的微信。请勿把二维码、配对码或密钥发到对话中。";
  const view = upgrade
    ? 'upgrade:async function(){return $("upgrade-template").innerHTML}'
    : payments
      ? collectionView
      : weixinView(true);
  const controls = upgrade
    ? managedUpgradeClientScript(true)
    : payments
      ? collectionControls(JSON.stringify(options.collection))
      : weixinControls;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} — Kiwi</title>
<style nonce="${nonce}">${MERCHANT_THEME_CSS}
*{box-sizing:border-box}body{margin:0;background:#f5f8f5;color:#1b3428;line-height:1.65}
main{max-width:720px;margin:0 auto;padding:28px 16px 48px;overflow-wrap:anywhere}
header{display:flex;align-items:center;justify-content:space-between;gap:18px}
h1{font-size:24px;margin:20px 0 4px}h2{font-size:18px;margin:0 0 12px}
p{margin:8px 0 14px}#who,.muted,footer{font-size:14px;color:#516459}
.card{padding:clamp(14px,4vw,24px);margin:18px 0;background:white;border:1px solid #dbe4dd;border-radius:14px}
.card .card{background:#f5f8f5}button,a{display:inline-block;padding:10px 16px;margin:5px 5px 5px 0;background:#186144;color:white;border:0;border-radius:8px;font:inherit;text-decoration:none;cursor:pointer}
summary{cursor:pointer;font-weight:600}button:disabled{opacity:.55;cursor:default}label{display:block;margin:14px 0}
input:not([type=checkbox]),select,textarea{display:block;max-width:100%;width:100%;margin:5px 0;padding:10px;border-radius:7px;border:1px solid #bccbc0;font:inherit}
input[type=checkbox]{accent-color:#186144;vertical-align:middle;width:18px;height:18px}
img,canvas{max-width:100%;height:auto}pre{white-space:pre-wrap}
#bar:not(:empty){position:sticky;top:8px;padding:12px;border-radius:8px;background:#d8f1df}
#bar.err{background:#ffebe4;color:#822d0a}footer{padding-top:4px}
</style></head><body><main>
<header><span class="brand-name">kiwi</span><span id="who"></span></header>
<h1>${title}</h1><p${upgrade ? ' id="upgrade-hint"' : ""}>${hint}</p><div id="bar" role="status"></div>
${upgrade ? `<template id="upgrade-template">${managedUpgradePanel}</template>` : ""}
<div id="view" aria-live="polite">正在核对店主身份…</div>
<footer>完成后可关闭此页，回到 WorkBuddy 查询当前状态。</footer>
</main><script nonce="${nonce}">"use strict";
if(window.top!==window.self)throw Error("Top-level page required");
var current="${page}", WEIXIN_ONLY=false, viewSequence=0, csrf="", owner;
${
  upgrade
    ? `
function key(prefix){return prefix+"-"+crypto.randomUUID()}
async function refreshCsrf(){
  const response=await fetch("/merchant/api/session",{credentials:"same-origin",cache:"no-store",redirect:"error"});
  const session=response.ok?await response.json():null;
  if(!csrf||!session||!session.csrf_token||session.role!=="owner"||session.can_manage_runtime_upgrade!==true||
    session.merchant_id!==owner.merchant_id||session.actor_id!==owner.actor_id){
    login();throw Error("请重新登录原店");
  }
  csrf=session.csrf_token;
}`
    : ""
}
function $(id){return document.getElementById(id)}
function esc(v){var span=document.createElement("span");span.textContent=String(v==null?"":v);return span.innerHTML.replace(/"/g,"&quot;").replace(/'/g,"&#39;")}
function bar(message,error){$("bar").className=error?"err":"";$("bar").textContent=message}
function login(){
  ++viewSequence;csrf="";$("who").textContent="";bar("");
  $("view").innerHTML='<section class="card"><p>仅本店店主可以管理此设置。</p><a href="/admin/login?next=%2Fmerchant%2Ftrusted%2F${page}">店主登录</a></section>';
}
async function call(method,path,body){
  if(!csrf)throw Error("需要登录");
  var headers=body===undefined?{}:{"content-type":"application/json","x-csrf-token":csrf};
  ${upgrade ? 'if(path==="/runtime-upgrade/workbuddy/authorize")headers["x-kiwi-upgrade-entry"]="conversation";' : ""}
  var response=await fetch("/merchant/api/v1"+path,{method:method,credentials:"same-origin",redirect:"error",cache:"no-store",
    headers:headers,
    body:body===undefined?undefined:JSON.stringify(body)});
  if(response.status===401||(response.status===403&&current!=="upgrade")){login();throw Error("需要登录")}
  if(!response.ok){
    var problem=await response.json().catch(function(){return {}});
    var error=Error(problem.detail||"操作结果未确认，请刷新核对后再操作。");
    error.status=response.status;error.code=problem.code;throw error;
  }
  return response.json();
}
var views={${view}};
${controls}
async function refresh(){
  var sequence=++viewSequence;
  $("view").textContent="正在核对最新状态…";
  try{
    var html=await views[current]();
    if(sequence!==viewSequence)return;
    $("view").innerHTML=html;
    ${upgrade ? "mountRuntimeUpgrade(sequence);" : payments ? "bindAlipayCollection();bindAlipayApprovals();" : "mountWeixin(sequence);"}
  }catch(e){if(sequence===viewSequence)$("view").textContent="无法确认当前状态，请刷新重试。"}
}
fetch("/merchant/api/session",{credentials:"same-origin",cache:"no-store",redirect:"error"}).then(async function(response){
  if(response.status===401||response.status===403)return login();
  if(!response.ok)throw Error("session");
  var s=await response.json();
  if(s.role!=="owner"||!s.csrf_token||!s.actor_id||!s.merchant_id${upgrade ? "||s.can_manage_runtime_upgrade!==true" : payments ? "||s.can_manage_alipay_collection!==true" : ""})return login();
  owner={merchant_id:s.merchant_id,actor_id:s.actor_id};csrf=s.csrf_token;$("who").textContent="店铺 · "+s.merchant_id;
  await refresh();
}).catch(function(){$("view").textContent="身份核对失败，请刷新重试。"});
window.addEventListener("pagehide",function(){++viewSequence;csrf="";$("view").replaceChildren()});
window.addEventListener("pageshow",function(event){if(event.persisted)location.reload()});
</script></body></html>`;
}
