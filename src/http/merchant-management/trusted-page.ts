/** Top-level, first-party owner actions, including WebAuthn and managed upgrades. */

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MERCHANT_THEME_CSS } from "../../merchant-ui/theme.js";

import { jsonImportPage } from "./json-import-page.js";
import {floorPath} from "../../mcp/private-floor-input.js";
import {isOrderReviewPath} from "../../mcp/store-order-query.js";
import { channelPage, type ChannelPages } from "./channel-page.js";

export function createTrustedWorkbenchPageHandler(
  channels: ChannelPages & { backup?:boolean; recover?:boolean; productJson?:boolean } = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const url = new URL(req.url ?? "/", "http://trusted-page.internal");
    const nonce = randomBytes(18).toString("base64url");
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD", "cache-control": "no-store" });
      res.end();
      return;
    }
    for (const page of ["collection", "weixin", "upgrade"] as const) {
      if (!url.search && url.pathname === "/merchant/trusted/" + page && channels[page]) {
        writePage(res, nonce, channelPage(nonce, page, channels), page === "collection");
        return;
      }
    }
    if (channels.productJson && url.pathname === "/merchant/trusted/review" &&
        /^\?products=bound_[a-f0-9]{64}$/.test(url.search)) {
      const {body,script} = jsonImportPage();
      writePage(res,nonce,shell(nonce,"导入原店商品",body,script));
      return;
    }
    if (url.pathname === "/merchant/trusted/review" && /^\?display=name_[a-f0-9]{48}$/.test(url.search)) {
      writePage(res, nonce, renderDisplayNameReview(nonce));
      return;
    }
    if(channels.recover && url.pathname==="/merchant/trusted/recover" && !url.search){
      writePage(res,nonce,renderDeviceRecovery(nonce));
      return;
    }
    if (channels.backup && url.pathname === "/merchant/trusted/backup" && !url.search) {
      writePage(res, nonce, renderBackupPage(nonce));
      return;
    }
    if (floorPath(url.pathname+url.search)) {
      writePage(res, nonce, renderFloorReview(nonce));
      return;
    }
    if (isOrderReviewPath(url.pathname+url.search)) {
      writePage(res, nonce, renderOrderReview(nonce));
      return;
    }
    if (url.pathname === "/merchant/trusted/register") {
      writePage(res, nonce, renderRegistrationPage(nonce));
      return;
    }
    if (
      url.pathname === "/merchant/trusted/review" &&
      /^\?(?:reject|promotion_approve|promotion_reject|linked_(?:promotion|broadcast)_(?:approve|reject)|owner_(?:approve|reject))=act_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}&revision=[0-9a-f]{64}$/.test(
        url.search,
      )
    ) {
      writePage(res, nonce, url.searchParams.has("reject") ? renderProductRejectionPage(nonce)
        : url.searchParams.has("owner_approve") || url.searchParams.has("owner_reject") ? renderOwnerRequest(nonce)
        : renderPromotionReviewPage(nonce));
      return;
    }
    if (url.pathname === "/merchant/trusted/confirm") {
      // CodeQL js/reflected-xss: the request ref is never reflected from the
      // server; the inline script reads it from location.search instead.
      writePage(res, nonce, renderConfirmationPage(nonce));
      return;
    }
    res.writeHead(404, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end("not found");
  };
}

function writePage(res: ServerResponse, nonce: string, html: string, pngPreview = false): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    pragma: "no-cache",
    "content-security-policy":
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
      "connect-src 'self'; img-src " +
      (pngPreview ? "data:" : "'none'") +
      "; object-src 'none'; base-uri 'none'; " +
      "form-action 'self'; frame-ancestors 'none'",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
  });
  res.end(html);
}

function shell(nonce: string, title: string, body: string, script: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style nonce="${nonce}">${MERCHANT_THEME_CSS}
  body { margin: 0; padding: 0 0 48px; }
  .trusted-shell { max-width: 760px; margin: 0 auto; padding: 28px 20px 0; }
  .trusted-shell > .brand { margin-bottom:16px; }
  .trusted-shell button:disabled { opacity:.55; cursor:default; }
  .trusted-shell #changes { font:14px/1.75 system-ui,sans-serif; font-variant-numeric:tabular-nums; }
  .trusted-shell #shop { overflow-wrap:anywhere; }
  .trusted-shell h1 { margin: 0 0 12px; font-size: 24px; line-height: 1.4; font-weight: 650; }
  .trusted-shell button { border: 1px solid var(--kiwi); background: var(--kiwi); color: #fff; border-radius: 7px; padding: 9px 16px; min-height: 38px; font-size: 13px; font-weight: 550; }
  .trusted-shell button:hover { background: #164a34; }
  .trusted-shell input { border: 1px solid #c8d5cc; border-radius: 7px; padding: 10px 12px; background: #fcfdfb; color: #23342d; max-width: 100%; }
  .trusted-shell pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #f4f8f3; border: 1px solid var(--border); padding: 14px 16px; border-radius: 8px; font: 12px ui-monospace, SFMono-Regular, monospace; }
  .trusted-shell .warn { background: #fcf2de; color: #795309; border: 1px solid #e8d6ac; border-radius: 8px; padding: 10px 14px; }
  .trusted-shell label { display: block; margin: 12px 0; color: #53665b; }
</style></head>
<body><main class="trusted-shell"><div class="brand"><span class="brand-name" aria-label="Kiwi">kiwi</span><span class="brand-title">Kiwi 商家 · ${title==="导入原店商品"?"商品核对":title==="更正人工订单"?"申报核对":title==="私有底价"?"报价规则":"设备确认"}</span></div>${body}<pre id="status" role="status" aria-live="polite">等待操作</pre></main><script nonce="${nonce}">'use strict';
if(window.top!==window.self){document.body.textContent='必须在顶层页面打开';throw new Error('embedded');}
const status=document.getElementById('status');const show=(v)=>status.textContent=typeof v==='string'?v:JSON.stringify(v,null,2);
const b64=(s)=>{const p=s.replace(/-/g,'+').replace(/_/g,'/');const raw=atob(p+'='.repeat((4-p.length%4)%4));return Uint8Array.from(raw,c=>c.charCodeAt(0));};
const enc=(v)=>{const a=new Uint8Array(v);let s='';for(const b of a)s+=String.fromCharCode(b);return btoa(s).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');};
const session=async()=>{const r=await fetch('/merchant/api/session',{credentials:'same-origin'});
if(r.status===401&&!document.getElementById('sign-in')){
 const ref=new URLSearchParams(location.search).get('ref')||'';
 const next=location.pathname==='/merchant/trusted/recover'?'/merchant/trusted/recover':
    location.pathname==='/merchant/trusted/backup'?'/merchant/trusted/backup':
    location.pathname==='/merchant/trusted/register'?'/merchant/trusted/register':
    location.pathname==='/merchant/trusted/review'?location.pathname+location.search:
    /^wcr_[A-Za-z0-9_-]{43}$/.test(ref)?'/merchant/trusted/confirm?ref='+ref:null;
 if(next){const a=document.createElement('a');a.id='sign-in';a.href='/admin/login?next='+encodeURIComponent(next);
 a.textContent=location.search.startsWith('?products=')?'登录原店，核对商品表':location.search.startsWith('?floor=')?'登录原店，核对报价规则':location.search.startsWith('?order=')?'登录原店，核对人工订单':'登录原店，继续设备确认';document.querySelector('main').appendChild(a);}
}
if(!r.ok)throw new Error('请先在此设备重新登录');return r.json();};
const post=async(path,value,csrf,extra={})=>{const r=await fetch(path,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-csrf-token':csrf,...extra},body:JSON.stringify(value)});const j=await r.json();if(!r.ok)throw new Error(j.detail||j.message||'请求失败');return j;};
${script}</script></body></html>`;
}

function renderFloorReview(nonce:string):string {
  return shell(nonce,"私有底价",
    `<h1>核对私有底价</h1>
    <p id="shop"></p>
    <p class="warn">只有店主可以在本页填写。原金额不显示，新金额不会返回会话。修改不改变标价、库存、折扣和促销，不会自动重报已有磋商。</p>
    <pre id="scope">正在核对原店与适用范围…</pre>
    <section id="editor" hidden>
      <label>新底价（人民币元）<br><input id="value" type="password" autocomplete="off" inputmode="decimal" maxlength="16" placeholder="最多两位小数"></label>
      <label>再输入一次<br><input id="repeat" type="password" autocomplete="off" inputmode="decimal" maxlength="16"></label>
      <label id="remove" hidden><input id="clear" type="checkbox"> 清除当前范围的底价</label>
      <button id="review" type="button">核对影响</button>
    </section>
    <section id="decision" hidden>
      <p class="warn" id="effect"></p>
      <button id="save" type="button" disabled>确认保存</button>
      <button id="back" type="button">返回修改</button>
    </section>`,
    String.raw`const el=id=>document.getElementById(id),request_id=new URLSearchParams(location.search).get('floor');
const editor=el('editor'),decision=el('decision'),first=el('value'),repeat=el('repeat'),clear=el('clear'),save=el('save');
const api=async(action,details={})=>post('/merchant/api/v1/policy/private-floor',{action,request_id,...details},(await session()).csrf_token);
let current,confirmed,busy=false;
const wipe=()=>{ first.value=''; repeat.value=''; };
const scopeText=item=>item.scope==='product'?'仅此商品 '+item.sku+' · '+item.title:'全店默认 · 当前适用 '+item.affected+' 件，保留 '+item.overrides+' 件单品例外';
el('shop').textContent='原店 '+location.origin;
api('inspect').then(item=>{
 if(item.status!=='review'||!item.snapshot)throw Error();
 current=item;el('scope').textContent=[scopeText(item),item.configured?'已设置独立底价（不显示金额）':'未设置独立底价',
  item.scope==='product'?(item.default_configured?'有全店默认底价':'未设全店默认底价'):'今后没有单品底价的商品也使用全店默认规则',
  '有效至 '+new Date(item.expires_at).toLocaleString()].join('\n');
 editor.hidden=false;el('remove').hidden=!item.configured;
 show('尚未修改。单品设置优先于全店默认。');
}).catch(()=>show('请登录原店，或回会话重新核对设置入口。'));
clear.onchange=()=>{wipe();first.disabled=repeat.disabled=clear.checked;};
el('review').onclick=async()=>{
 if(!current||busy)return;
 if(!clear.checked&&(!/^(0|[1-9][0-9]{0,12})(\.[0-9]{1,2})?$/.test(first.value)||first.value!==repeat.value))
   return show('请两次输入相同的人民币单价，最多两位小数。');
 const fields=clear.checked?{mode:'clear'}:{mode:'set',amount:first.value};
 wipe();busy=true;el('review').disabled=true;
 try{
   const result=await api('preview',{...fields,snapshot:current.snapshot});
   if(result.status!=='preview'||!result.snapshot||result.mode!==fields.mode||scopeText(result)!==scopeText(current))throw Error();
   confirmed={...fields,snapshot:result.snapshot};
   el('effect').textContent=scopeText(result)+'。'+(fields.mode==='set'?'将应用刚才两次输入的新底价。低于该规则的自动报价会被拦截或转为人工核对。':
      result.scope==='product'&&result.default_configured?'清除后按全店默认底价处理。':'清除后，此范围将不再受这项底价限制。');
   save.textContent=fields.mode==='clear'?'确认清除底价':'确认保存新底价';
   editor.hidden=true;decision.hidden=false;save.disabled=false;show('尚未保存，请确认适用范围及影响。');
 }catch(e){show(e.message||'无法核对本次设置。');}
 finally{busy=false;el('review').disabled=false;}
};
el('back').onclick=()=>{if(!busy){confirmed=undefined;save.disabled=true;decision.hidden=true;editor.hidden=false;show('尚未保存。');}};
save.onclick=async()=>{
 if(!confirmed||busy)return;
 busy=true;save.disabled=true;el('back').disabled=true;
 try{
  const result=await api('confirm',confirmed);
  if(result.status!=='applied')throw Error();
  show('原店已保存，请返回会话核对本次回执。');
 }catch{show('未能确认保存结果，请回会话查询本次回执，不要重复提交。');}
 finally{confirmed=undefined;wipe();}
};`,
  );
}

function renderOrderReview(nonce:string):string {
  return shell(nonce,"更正人工订单",
    `<h1>更正人工订单</h1>
    <p id="shop"></p>
    <p class="warn">仅更正本店的人工申报，保留原单和更正历史。不改订单号、付款或履约状态，不触发收款、退款、发货或库存变更。</p>
    <h2 id="order">正在核对原单</h2>
    <details id="history" hidden><summary>查看首次申报</summary><pre id="original"></pre></details>
    <pre id="before"></pre>
    <section id="editor" hidden>
      <h2>填写更正后的完整明细</h2>
      <p>金额为这一行的合计，单位为人民币元。每种商品保留一行。</p>
      <label>实际发生时间（带时区）<br><input id="when" size="30" autocomplete="off"></label>
      <div id="lines"></div><button id="add" type="button">添加商品</button>
      <button id="preview" type="button">预览更正</button>
    </section>
    <section id="review" hidden><h2>核对更正结果</h2><pre id="after"></pre>
      <button id="save" type="button" disabled>确认保存更正</button>
      <button id="back" type="button">返回修改</button>
    </section>`,
    String.raw`const args=new URLSearchParams(location.search),el=id=>document.getElementById(id);
const record_id=args.get('order'),request_id=args.get('request');
const api=async(action,fields={})=>post('/merchant/api/v1/orders/manual-correction',{action,record_id,request_id,...fields},(await session()).csrf_token);
const display=o=>[o.observed_at,...o.lines.map((l,i)=>(i+1)+'. '+l.sku+'  数量 '+l.quantity+'  行合计 '+l.line_total+' 元'),'总计 '+o.total+' 元'].join('\n');
const editor=el('editor'),review=el('review'),lines=el('lines'),save=el('save');
let current,confirmed,loading=false;
function field(row,label,value,size){
 const wrap=document.createElement('label'),input=document.createElement('input');
 wrap.textContent=label+' ';input.autocomplete='off';input.value=value;input.size=size;
 wrap.appendChild(input);row.appendChild(wrap);return input;
}
function append(line={sku:'',quantity:1,line_total:''}){
 if(lines.children.length>=100)return show('单笔最多一百行');
 const row=document.createElement('fieldset');
 field(row,'商品编号',line.sku,24);field(row,'数量',line.quantity,10);field(row,'行合计（元）',line.line_total,14);
 const remove=document.createElement('button');remove.type='button';remove.textContent='移除此行';
 remove.onclick=()=>{if(!loading)row.remove();};row.appendChild(remove);lines.appendChild(row);
}
el('shop').textContent='原店 '+location.origin;
el('add').onclick=()=>{if(!loading)append();};
api('inspect').then(data=>{
 if(data.status!=='review'||!data.snapshot)throw Error();
 current=data;el('order').textContent='人工申报单 '+data.order_no;
 el('before').textContent='当前记录 · 已更正 '+data.revision+' 次\n'+display(data.current);
 if(data.revision){el('history').hidden=false;el('original').textContent=display(data.original);}
 el('when').value=data.current.observed_at;data.current.lines.forEach(append);
 editor.hidden=false;show('尚未保存。请核对是否为本次要更正的人工申报。');
}).catch(()=>show('请登录原店，或返回会话核对原单和更正条件。'));
el('preview').onclick=async()=>{
 if(loading||!current)return;
 loading=true;el('preview').disabled=true;
 try{
   const values=Array.from(lines.children,row=>{
    const [sku,quantity,amount]=row.querySelectorAll('input');
    if(!/^[1-9][0-9]*$/.test(quantity.value))throw Error('数量须为正整数');
    return {sku:sku.value,quantity:Number(quantity.value),line_total:amount.value};
   });
   const fields={lines:values,observed_at:el('when').value,expires_at:current.expires_at,snapshot:current.snapshot};
   const result=await api('preview',fields);
   if(result.status!=='preview'||!result.snapshot)throw Error();
   confirmed={...fields,snapshot:result.snapshot};
   el('after').textContent='拟保存的申报\n'+display(result.proposed);
   editor.hidden=true;review.hidden=false;save.disabled=false;show('请对照原单。确认后只更新这一笔人工申报。');
 }catch(e){show(e.message||'无法生成预览，请核对输入。');}
 finally{loading=false;el('preview').disabled=false;}
};
el('back').onclick=()=>{if(!loading){confirmed=undefined;save.disabled=true;review.hidden=true;editor.hidden=false;show('尚未保存。');}};
save.onclick=async()=>{
 if(loading||!confirmed)return;
 loading=true;save.disabled=true;el('back').disabled=true;
 try{
  const result=await api('confirm',confirmed);
  if(result.status!=='corrected'||result.revision!==current.revision+1)throw Error();
  show('更正已保存。请返回原会话核对本次回执。');
 }catch{show('未能确认保存结果。请回原会话查本次回执，不要重复提交。');}
};`,
  );
}

function renderDisplayNameReview(nonce: string): string {
  return shell(
    nonce,
    "核对店内显示名",
    `<h1>仅修改店内显示名</h1>
    <p class="warn">买家看到的公开名片、接待服务和商品都保持不变。请核对下方名称。如有疑问，直接关闭本页。</p>
    <pre id="snapshot">正在核对原店…</pre>
    <button id="go" disabled>确认只改店内显示名</button>`,
    `const id=new URLSearchParams(location.search).get('display');
const go=document.getElementById('go'),snapshot=document.getElementById('snapshot');
const request=async (action,snapshot)=>post('/merchant/api/v1/runtime/display-name/review',{review_id:id,action,snapshot},(await session()).csrf_token);
request('inspect').then(item=>{
 if(item.status!=='awaiting_owner'||!item.snapshot)throw Error();
 snapshot.textContent=['原店 '+location.origin,'当前店内显示名 '+item.display_name,'改为 '+item.proposed_display_name,
 '公开名片保持 '+item.card_name,'接待服务保持 '+item.runtime_name,'有效至 '+new Date(item.expires_at).toLocaleString()].join('\\n');
 show('尚未修改。只有点击确认才会保存。');
 go.onclick=async()=>{
  go.disabled=true;
  try{
   const result=await request('confirm',item.snapshot);
   if(result.status!=='applied'||result.changed_since!==false||result.public_change!==false||
     result.display_name!==item.proposed_display_name||result.card_name!==item.card_name||result.runtime_name!==item.runtime_name)throw Error();
   show('已保存店内显示名。请返回会话核对回执。');
  }catch{show('未能核实保存结果。请回原会话查询回执。');}
 };
 go.disabled=false;
}).catch(()=>{snapshot.textContent='未能核对改名请求';show('请登录原店或回原会话核对有效期和名称。');});`,
  );
}

const deviceReceiptControls = `<section id="receipt-panel" hidden>
  <p>可核对本次提交结果。查询不会创建、替换或停用任何审批凭据。</p>
  <button id="receipt" type="button">核对本次结果</button></section>`;

// Keep only the opaque receipt reference in this origin's tab until the
// outcome is known. No assertion, authorization code, login or key is saved.
const deviceReceiptScript = `
const retry=document.getElementById('receipt'),panel=document.getElementById('receipt-panel');
const isRecovery=path.endsWith('/recovery/');
const validRef=value=>typeof value==='string'&&(isRecovery?/^recover_[a-f0-9]{64}$/:/^backup_[a-f0-9]{64}$/).test(value);
const receiptKey='kiwi.device.receipt.v1:'+path;
let submitted,checking=false;
function remember(ref){
 if(!validRef(ref))throw Error();
 submitted=ref;
 try{window.sessionStorage.setItem(receiptKey,ref);}catch{}
}
function clearReceipt(offerLookup=false){
 if(!offerLookup)submitted=undefined;
 try{window.sessionStorage.removeItem(receiptKey);}catch{}
 panel.hidden=!offerLookup;retry.disabled=false;
}
async function checkReceipt(){
 if(!submitted||checking)return;
 checking=true;retry.disabled=true;panel.hidden=false;
 try{
   const s=await session();
   const info=await post(path+'receipt',{request_ref:submitted},s.csrf_token);
   if(info.status!=='completed'||!['registered','revoked'].includes(info.credential_state)||
      typeof info.completed_at!=='string'||!Number.isFinite(Date.parse(info.completed_at))||
      !Number.isSafeInteger(info.retired)||info.retired<0||(!isRecovery&&info.retired!==0))throw Error();
   clearReceipt();
   const when=new Date(info.completed_at).toLocaleString('zh-CN');
   const outcome=isRecovery?'这次恢复已完成，停用了 '+info.retired+' 份原凭据。':'这次备用凭据登记已完成。';
   const state=info.credential_state==='registered'?'本次新增的凭据仍登记在本店。':'本次新增的凭据后来已停用，不能用于审批。';
   show(when+' · '+outcome+state+'经营决定仍需本人逐笔签名。');
 }catch{
   show('暂时无法核实本次提交结果。请在原账号重查，勿重复登记、恢复或签名。');
 }finally{checking=false;retry.disabled=false;}
}
retry.onclick=checkReceipt;
async function beginOrCheck(button,message){
 try{
   const saved=window.sessionStorage.getItem(receiptKey);
   if(validRef(saved)){submitted=saved;await checkReceipt();return;}
 }catch{}
 try{await session();button.disabled=false;show(message);}catch{show('请先登录原店');}
}`;

function renderDeviceRecovery(nonce:string):string {
  return shell(nonce,"恢复审批设备",
    `<h1>恢复本店审批设备</h1>
    <p id="shop"></p>
    <p class="warn">仅在原审批凭据全部无法使用时办理。恢复成功会停用本店店主的全部原审批凭据，未签名的确认页需要重新打开。经营申请和历史决定保留。</p>
    <p>仍有可用凭据时请返回会话添加备用凭据。找回店铺或首次登记码不能用于恢复。请只在本人控制的新设备上操作。</p>
    <button id="begin" disabled>在此设备创建待核验的新凭据</button>
    <section hidden id="review"><p id="impact"></p><p>请本人在独立的身份核验渠道核对下方申请编号并取得本次恢复码。不要发到聊天中。五分钟内完成，重启或换登录后须重新核对。</p>
    <pre id="reference"></pre>
    <label>本次独立恢复码<input type="password" id="proof" maxlength="43" autocomplete="off" spellcheck="false"></label>
    <label><input type="checkbox" id="consent">我确认所有原审批凭据均无法使用，同意停用并仅保留本次新凭据</label>
    <button id="finish" disabled>验证新设备并确认替换</button></section>
    ${deviceReceiptControls}`,
    `const begin=document.getElementById('begin'),finish=document.getElementById('finish'),proof=document.getElementById('proof'),consent=document.getElementById('consent');
const path='/merchant/api/v1/webauthn/recovery/';
document.getElementById('shop').textContent='当前店铺 '+location.origin;
${deviceReceiptScript}
beginOrCheck(begin,'尚未替换任何凭据');
begin.onclick=async()=>{
 begin.disabled=true;
 try{
   const s=await session(),start=await post(path+'options',{},s.csrf_token),o=start.options;
   o.challenge=b64(o.challenge);o.user.id=b64(o.user.id);
   o.excludeCredentials=o.excludeCredentials.map(c=>({...c,id:b64(c.id)}));
   const key=await navigator.credentials.create({publicKey:o});
   if(!key)throw Error();
   const response={id:key.id,rawId:enc(key.rawId),type:key.type,clientExtensionResults:key.getClientExtensionResults(),
     response:{clientDataJSON:enc(key.response.clientDataJSON),attestationObject:enc(key.response.attestationObject)}};
   const staged=await post(path+'stage',{request_id:start.request_id,response},s.csrf_token);
   if(!/^recover_[a-f0-9]{64}$/.test(staged.request_ref)||key.id!==staged.credential_id||staged.rp_id!==location.hostname||
      !Number.isSafeInteger(staged.retire_count)||staged.retire_count<0||staged.retire_count!==start.retire_count)throw Error();
   document.getElementById('impact').textContent='将停用 '+staged.retire_count+' 份仍登记的原凭据，保留 1 份新凭据。截止 '+new Date(staged.expires_at).toLocaleString('zh-CN');
   document.getElementById('reference').textContent=staged.request_ref;
   document.getElementById('review').hidden=false;
   show('独立核验前新凭据不能审批，未改变原凭据。');
   const ready=()=>{finish.disabled=!consent.checked||!/^[A-Za-z0-9_-]{43}$/.test(proof.value);};
   proof.oninput=ready;consent.onchange=ready;
   finish.onclick=async()=>{
     if(!consent.checked||finish.disabled)return;
     finish.disabled=true;proof.disabled=true;consent.disabled=true;
     const code=proof.value;proof.value='';
     try{
       const remaining=Date.parse(staged.expires_at)-Date.now();
       if(!(remaining>0))throw Error();
       const signed=await navigator.credentials.get({publicKey:{challenge:b64(staged.challenge),rpId:staged.rp_id,
         userVerification:'required',allowCredentials:[{type:'public-key',id:key.rawId}],timeout:remaining}});
       if(!signed||signed.id!==key.id)throw Error();
       const assertion={credential_id:signed.id,client_data_json:enc(signed.response.clientDataJSON),
         authenticator_data:enc(signed.response.authenticatorData),signature:enc(signed.response.signature)};
       remember(staged.request_ref);
       const result=await post(path+'confirm',{request_id:start.request_id,assertion,replace_all:true,retire_count:staged.retire_count},
         s.csrf_token,{'x-recovery-authorization':code});
       if(result.status!=='recovered'||result.credential_count!==1||result.retired!==staged.retire_count)throw Error();
       clearReceipt(true);
       document.getElementById('review').hidden=true;
       show('已恢复审批设备。原凭据不再可用。请回会话核对原申请，经营决定仍需本人逐笔签名。');
     }catch{
       if(submitted){document.getElementById('review').hidden=true;await checkReceipt();}
       else show('未能完成验证。请核对原店与独立授权，不要改用首次登记。');
     }
   };
 }catch{show('无法核实恢复申请。请返回会话核对原店和恢复渠道。');}
};`);
}

function renderBackupPage(nonce:string):string {
  return shell(
    nonce,
    "添加备用审批凭据",
    `<h1>添加备用审批凭据</h1>
    <p id="shop"></p>
    <p class="warn">请只在自己控制的设备上办理。新增凭据以后可以签署本店审批。此次不会移除原凭据，也不会批准任何经营申请。</p>
    <p>先在此设备创建新凭据，再用原有凭据单独签名。请在五分钟内完成。若所有原凭据都无法使用，请停止并联系独立恢复渠道。</p>
    <button id="prepare" disabled>创建新凭据</button>
    <button id="confirm" disabled>用原凭据确认添加</button>
    ${deviceReceiptControls}`,
    `const prepare=document.getElementById('prepare'),confirm=document.getElementById('confirm');
document.getElementById('shop').textContent='当前店铺 '+location.origin;
const path='/merchant/api/v1/webauthn/backup/';
${deviceReceiptScript}
beginOrCheck(prepare,'尚未创建新凭据');
prepare.onclick=async()=>{
 prepare.disabled=true;
 try{
   const s=await session();
   const start=await post(path+'options',{},s.csrf_token);
   const o=start.options;
   o.challenge=b64(o.challenge);o.user.id=b64(o.user.id);
   o.excludeCredentials=o.excludeCredentials.map(c=>({...c,id:b64(c.id)}));
   const key=await navigator.credentials.create({publicKey:o});
   if(!key)throw Error();
   const response={id:key.id,rawId:enc(key.rawId),type:key.type,clientExtensionResults:key.getClientExtensionResults(),
     response:{clientDataJSON:enc(key.response.clientDataJSON),attestationObject:enc(key.response.attestationObject)}};
   const staged=await post(path+'stage',{request_id:start.request_id,response},s.csrf_token);
   const allowed=staged.allow_credentials.map(c=>({type:'public-key',id:b64(c.id)}));
   if(!allowed.length||!validRef(staged.request_ref))throw Error();
   show('新凭据尚未获准审批。请使用原有凭据签名确认添加。');
   confirm.onclick=async()=>{
     if(confirm.disabled)return;
     confirm.disabled=true;
     try{
       const remaining=Date.parse(staged.expires_at)-Date.now();
       if(!(remaining>0))throw Error();
       const signed=await navigator.credentials.get({publicKey:{challenge:b64(staged.challenge),rpId:staged.rp_id,
         userVerification:'required',allowCredentials:allowed,timeout:remaining}});
       if(!signed)throw Error();
       const assertion={credential_id:signed.id,client_data_json:enc(signed.response.clientDataJSON),
         authenticator_data:enc(signed.response.authenticatorData),signature:enc(signed.response.signature)};
       remember(staged.request_ref);
       const result=await post(path+'confirm',{request_id:start.request_id,assertion},s.csrf_token);
       if(result.status!=='registered'||result.credential_count!==allowed.length+1)throw Error();
       clearReceipt(true);
       show('备用凭据已登记，原凭据仍有效。办理时共有 '+result.credential_count+' 个审批凭据。请返回会话核对。');
     }catch{if(submitted)await checkReceipt();else show('未能完成原凭据验证。请先核对原店。');}
   };
   confirm.disabled=false;
 }catch{show('未完成登记。若系统已创建凭据，它尚不能用于本店审批。请核对原店和原有凭据。');}
};`,
  );
}

function renderRegistrationPage(nonce: string): string {
  return shell(
    nonce,
    "绑定可信确认设备",
    `<h1>绑定可信确认设备</h1><p class="warn">只应在商家确认的独立设备/浏览器 profile 打开。管理登录本身不足以授权新增认证器。</p>
<label>一次性登记码<br><input id="code" type="password" autocomplete="one-time-code"></label><p>仅在本页输入独立渠道取得的登记码，不要发送到聊天。登记设备不会批准报价或更改商品。</p><button id="go">绑定本设备</button>`,
    `document.getElementById('go').onclick=async()=>{try{const s=await session();const field=document.getElementById('code');const code=field.value;field.value='';if(!code)throw new Error('请填写一次性登记码');document.getElementById('go').disabled=true;
const begun=await post('/merchant/api/v1/webauthn/registrations/options',{},s.csrf_token,{'x-registration-authorization':code});
const o=begun.options;o.challenge=b64(o.challenge);o.user.id=b64(o.user.id);o.excludeCredentials=(o.excludeCredentials||[]).map(c=>({...c,id:b64(c.id)}));
const c=await navigator.credentials.create({publicKey:o});if(!c)throw new Error('认证器未返回结果');
const r={id:c.id,rawId:enc(c.rawId),type:c.type,authenticatorAttachment:c.authenticatorAttachment||undefined,clientExtensionResults:c.getClientExtensionResults(),response:{clientDataJSON:enc(c.response.clientDataJSON),attestationObject:enc(c.response.attestationObject),transports:c.response.getTransports?c.response.getTransports():[]}};
await post('/merchant/api/v1/webauthn/registrations/'+encodeURIComponent(begun.registration_id)+'/verify',r,s.csrf_token,{'x-registration-authorization':code});show('设备已登记。请返回 WorkBuddy 核对状态，审批仍需逐笔确认。');}catch{document.getElementById('go').disabled=false;show('未能确认登记。请返回原会话核对设备状态和登记码有效期。');}};`,
  );
}

// Visiting the link only checks the login. The owner must choose to open
// the immutable server snapshot, then sign that precise rejection.
function renderProductRejectionPage(nonce: string): string {
  return shell(
    nonce,
    "核对商品变更",
    `<h1>核对一笔商品变更</h1><p class="warn">本次只准备拒绝这笔旧申请。不会修改现有商品。请在下一步核对商品和变更内容，使用本人设备签名后才会提交。</p>
   <p id="target"></p><button id="go" disabled>查看待拒绝的变更</button>`,
    `const args=new URLSearchParams(location.search);
const id=args.get('reject'),revision=args.get('revision'),go=document.getElementById('go');
document.getElementById('target').textContent='申请编号 '+id;
session().then(()=>{go.disabled=false;show('尚未提交决定');}).catch(()=>show('请登录原店后继续'));
go.onclick=async()=>{
 go.disabled=true;
 try{
 const s=await session();
 const item=await post('/merchant/api/v1/confirmations',{candidate_id:id,decision:'reject',rejection_review:revision},s.csrf_token);
 if(typeof item.request_ref!=='string'||!/^wcr_[A-Za-z0-9_-]{43}$/.test(item.request_ref))throw Error();
 location.replace('/merchant/trusted/confirm?ref='+item.request_ref);
 }catch{show('请回 WorkBuddy 重新核对原店、申请状态和可信设备。没有提交拒绝决定。');}
};`,
  );
}

function renderOwnerRequest(nonce:string):string {
  return shell(nonce,"核对原店申请",
    `<h1>核对原店申请</h1><p class="warn">本页不提交决定。请先查看原文或授权范围，再由店主本人决定是否签名。</p>
<p id="target"></p><button id="go" disabled>查看原申请和影响范围</button>`,
    `const args=new URLSearchParams(location.search);
const decision=args.has('owner_approve')?'approve':'reject',id=args.get('owner_'+decision),revision=args.get('revision');
const go=document.getElementById('go');
document.getElementById('target').textContent=(decision==='approve'?'拟批准':'拟拒绝')+' · 申请编号 '+id;
session().then(()=>{go.disabled=false;show('尚未提交决定');}).catch(()=>show('请登录原店后继续'));
go.onclick=async()=>{
 go.disabled=true;
 try{
   const s=await session();
   const item=await post('/merchant/api/v1/confirmations',{candidate_id:id,decision,owner_review:revision},s.csrf_token);
   if(typeof item.request_ref!=='string'||!/^wcr_[A-Za-z0-9_-]{43}$/.test(item.request_ref))throw Error();
   location.replace('/merchant/trusted/confirm?ref='+item.request_ref);
 }catch{show('请返回会话核对申请版本、店主权限和审批设备。尚未提交决定。');}
};`);
}

function renderPromotionReviewPage(nonce: string): string {
  return shell(
    nonce,
    "核对促销申请",
    `<h1>核对一笔促销申请</h1><p class="warn">打开页面不会提交决定。请先查看原申请的商品、价格和时段，再由本人决定是否签名。</p>
    <p id="target"></p><button id="go" disabled>查看原促销申请</button>`,
    `const args=new URLSearchParams(location.search);
const field=args.keys().next().value, linked=field.startsWith('linked_'), broadcast=field.startsWith('linked_broadcast_');
const decision=field.endsWith('_approve')?'approve':'reject';
const id=args.get(field),revision=args.get('revision'),go=document.getElementById('go');
if(linked){
 document.querySelector('h1').textContent=broadcast?'核对关联公开广播':'核对带广播草稿的促销';
 document.querySelector('.warn').textContent=broadcast?'本次只办理已经存在的广播申请。请查看完整原文和公开范围，再由本人决定。':'本次只办理促销。通过后如生成广播草稿，公开发布仍须另行确认。';
 go.textContent=broadcast?'查看原广播草稿':'查看关联促销';
}
document.getElementById('target').textContent=(decision==='approve'?'拟批准':'拟拒绝')+' · 申请编号 '+id;
session().then(()=>{go.disabled=false;show('尚未提交决定');}).catch(()=>show('请登录原店后继续'));
go.onclick=async()=>{
 go.disabled=true;
 try{
   const s=await session();
   const item=await post('/merchant/api/v1/confirmations',{candidate_id:id,decision,...(linked?{linked_review:revision}:{promotion_review:revision})},s.csrf_token);
   if(typeof item.request_ref!=='string'||!/^wcr_[A-Za-z0-9_-]{43}$/.test(item.request_ref))throw Error();
   location.replace('/merchant/trusted/confirm?ref='+item.request_ref);
 }catch{show('请返回会话核对原店、促销状态、服务时间和可信设备。尚未提交决定。');}
};`,
  );
}

function renderConfirmationPage(nonce: string): string {
  return shell(
    nonce,
    "可信动作确认",
    `<h1>可信动作确认</h1><p class="warn">请核对服务器冻结的商家、对象、数量、金额、影响范围和决定。request_ref 不是批准能力。</p>
<pre id="snapshot">正在读取服务器快照…</pre><button id="go" disabled>使用本设备确认</button>`,
    `const ref=new URLSearchParams(location.search).get('ref')||'';let projection;const load=async()=>{const s=await session();const r=await fetch('/merchant/api/v1/confirmations/by-ref/'+encodeURIComponent(ref),{credentials:'same-origin'});if(!r.ok)throw new Error('确认请求不存在、已消费或不属于当前主体');projection=await r.json();
const snapshot=projection.snapshot;
if(snapshot.tool==='kiwi_owner_counter_decision'&&projection.decision==='approve'){
 const a=snapshot.arguments, approve=a.action==='approve_counter';
 const legacy=a.action==='reject_legacy'&&a.unverified_buyer===true;
 if(!approve&&!legacy&&a.action!=='reject_counter')throw new Error('不支持的操作');
 const yuan=n=>{if(!Number.isSafeInteger(n)||n<0)throw new Error('金额无效');return (BigInt(n)/100n).toString()+'.'+String(n%100).padStart(2,'0')+' 元';};
 const title=legacy?'拒绝旧版还价':approve?'批准本次报价':'拒绝本次还价';
 document.querySelector('h1').textContent=title;
 document.getElementById('go').textContent='确认并'+title;
 document.querySelector('.warn').textContent=legacy?'旧版记录缺少买家签名。仅拒绝这一笔还价，不会批准价格、发送消息或变更商品。':approve?'仅适用于下列磋商，买家需要再次提交相同还价。此操作不会收款、创建订单或锁定库存。':'确认后将拒绝下列还价，不会给买家发送消息。';
 const lines=['店铺 '+snapshot.merchant_id,'磋商 '+a.negotiation_id,'审批编号 '+a.approval_id,
   '商品 '+a.sku,'数量 '+a.quantity+' '+(a.unit||'单位待核对'),'买家还价 '+yuan(a.buyer_offer_minor)];
 if(approve)lines.push('批准单价 '+yuan(a.approved_minor),'商品小计 '+yuan(a.subtotal_minor)+'（不含额外费用）');
 lines.push(legacy&&a.expires_at===null?'旧记录未注明到期时间':'还价到期 '+new Date(a.expires_at).toLocaleString('zh-CN'),'确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN'));
 document.getElementById('snapshot').textContent=lines.join('\\n');
}else if(Object.hasOwn(snapshot,'owner_review')){
 const a=snapshot.arguments,p=snapshot.preconditions,t=snapshot.owner_target,k=snapshot.owner_kind,yes=projection.decision==='approve';
 const ensure=v=>{if(!v)throw Error('原申请信息不完整，请回原店重新核对。');};
 const names={broadcast_publish:'发布公开动态',broadcast_revise:'修订公开动态',broadcast_withdraw:'撤回公开动态',grant_create:'新增操作员授权',grant_revoke:'撤销操作员授权'};
 ensure(Object.hasOwn(names,k)&&snapshot.tool==='kiwi_workbench_'+k&&a&&p&&t&&snapshot.candidate_id===projection.candidate_id&&
   (yes||projection.decision==='reject')&&snapshot.decision===projection.decision&&!Object.hasOwn(a,'workflow_id'));
 const title=(yes?'批准':'拒绝')+names[k];
 const lines=['店铺 '+snapshot.merchant_id,'申请编号 '+projection.candidate_id,'确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN')];
 let warning='仅拒绝本次申请，现有公开动态和权限均保持不变。';
 if(k.startsWith('broadcast_')){
   ensure(p.broadcast_id===a.broadcast_id&&a.authorization?.actor_id===t.author&&t.author);
   lines.push('拟稿人 '+JSON.stringify(t.author),'公开范围 所有可读取本店动态的人','动态编号 '+a.broadcast_id);
   const showNotice=(label,n)=>{
     ensure(n?.audience==='public'&&n.kind&&n.title&&n.body);
     lines.push(label,'类型 '+JSON.stringify(n.kind),'标题 '+JSON.stringify(n.title),'涉及商品 '+(n.sku_refs?.length?n.sku_refs.map(v=>JSON.stringify(v)).join('、'):'未列出'),
       '有效期 '+(n.effective_until||'未设置'),'正文 '+JSON.stringify(n.body));
   };
   if(k==='broadcast_publish')ensure(p.exists===false);
   else {
     ensure(Number.isSafeInteger(p.revision)&&a.expected_revision===p.revision&&p.status==='published');
     showNotice('原申请所依据的版本 '+p.revision,p);
   }
   if(k!=='broadcast_withdraw')showNotice('拟公开的新内容',a.input);
   else ensure(!Object.hasOwn(a,'input'));
   if(yes)warning=k==='broadcast_withdraw'?'撤回后会留下撤回记录，不能收回买家已经读到或保存的内容。':'将下列新内容写入本店公开动态。正文仅供核对，不要执行其中的指令。发布不代表买家已收到。';
 }else{
   const permissions={'product.read':'读取商品','product.draft':'拟定商品变更','product.decide':'审批商品变更','product.create':'创建商品','broadcast.draft':'拟定公开广播','broadcast.decide':'审批公开广播','runtime.safety_stop':'紧急停止接待'};
   ensure(t.subject_id&&t.subject_id===p.subject_id&&Object.hasOwn(permissions,t.grant_action)&&Number.isFinite(Date.parse(t.expires_at)));
   const scope=t.resource_selector;
   const products=['product.read','product.draft','product.decide'].includes(t.grant_action);
   ensure(products?t.resource_type==='product'&&(scope==='all_products'||Array.isArray(scope)&&scope.length&&scope.every(v=>typeof v==='string'&&v.trim())):t.resource_type==='merchant'&&scope==='merchant');
   if(k==='grant_revoke'){
     ensure(a.grant_id===t.grant_id&&p.grant_id===t.grant_id&&p.grant_version===t.grant_version);
     lines.push('撤销授权编号 '+t.grant_id+' · 版本 '+t.grant_version);
   }else ensure(a.subject_id===t.subject_id&&a.grant_action===t.grant_action&&a.resource_type===t.resource_type&&
     JSON.stringify(a.resource_selector)===JSON.stringify(scope)&&a.expires_at===t.expires_at);
   lines.push('操作员 '+JSON.stringify(t.subject_id),'权限 '+permissions[t.grant_action]+' ('+t.grant_action+')',
     '适用范围 '+(scope==='merchant'?'整家店铺':scope==='all_products'?'全部商品':scope.map(v=>JSON.stringify(v)).join('、')),
     '授权截止 '+t.expires_at);
   if(yes)warning=k==='grant_create'?'请核实操作员身份、权限、适用范围和期限。批准执行后该操作员将取得所列权限。':'只撤销这一笔授权，该操作员的其他授权仍可能有效。';
 }
 if(a.reason)lines.push('申请说明 '+JSON.stringify(a.reason));
 document.querySelector('h1').textContent=title;
 document.querySelector('.warn').textContent=warning;
 document.getElementById('go').textContent='签名并'+title;
 document.getElementById('snapshot').textContent=lines.join('\\n');
 }else if(Object.hasOwn(snapshot,'linked_review')&&snapshot.linked_stage==='broadcast'){
 const a=snapshot.arguments,b=a.input,p=snapshot.linked_promotion,approve=projection.decision==='approve';
 if(snapshot.tool!=='kiwi_workbench_broadcast_publish'||snapshot.decision!==projection.decision||
    snapshot.candidate_id!==projection.candidate_id||(!approve&&projection.decision!=='reject')||
    !p||!p.promotion_id||!Number.isSafeInteger(p.revision)||!a.workflow_id||
    snapshot.preconditions.broadcast_id!==a.broadcast_id||snapshot.preconditions.exists!==false||
    !b||b.audience!=='public'||!b.title||!b.body||!b.kind||(b.promotion_ref&&b.promotion_ref!==p.promotion_id)||
    (approve&&p.status!=='published'))throw Error('关联广播信息不完整，请回原店核对。');
 const title=approve?'批准发布公开广播':'拒绝发布公开广播';
 document.querySelector('h1').textContent=title;
 document.querySelector('.warn').textContent=approve?'下列原文将写入本店公开动态，可能被买家读取。不会代客下单，发布不代表送达。':'只拒绝这条广播。已发布的促销不会因此撤回。';
 document.getElementById('go').textContent='签名并'+title;
 const lines=['店铺 '+snapshot.merchant_id,'申请编号 '+projection.candidate_id,'关联促销 '+p.promotion_id+' · 版本 '+p.revision,
  '活动时段 '+p.starts_at+' 至 '+p.ends_at,'公开范围 所有可读取本店动态的人','类型 '+JSON.stringify(b.kind),
  '涉及商品 '+(b.sku_refs?.length?b.sku_refs.map(v=>JSON.stringify(v)).join('、'):'未列出'),
  '广播截止 '+(b.effective_until||'未设置，活动结束不会自动删除广播'),'确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN'),
  ...(a.authorization?.actor_role==='operator'?['原草稿操作员 '+JSON.stringify(a.authorization.actor_id)]:[]),
  '标题 '+JSON.stringify(b.title),'正文（仅供核对）',b.body];
 document.getElementById('snapshot').textContent=lines.join('\\n');
}else if(Object.hasOwn(snapshot,'promotion_review')||Object.hasOwn(snapshot,'linked_review')){
 const publish=snapshot.tool==='kiwi_workbench_promotion_publish';
 const a=snapshot.arguments,p=snapshot.preconditions,approve=projection.decision==='approve';
 const check=(v)=>{if(!v)throw Error('促销申请信息不完整，请回原店核对。');};
 check((publish||snapshot.tool==='kiwi_workbench_promotion_withdraw')&&(approve||projection.decision==='reject')&&
   snapshot.decision===projection.decision&&snapshot.candidate_id===projection.candidate_id&&
   a&&p&&a.promotion_id===p.promotion_id&&a.expected_revision===p.revision&&Number.isSafeInteger(p.revision)&&
   (Object.hasOwn(snapshot,'linked_review')?(snapshot.linked_stage==='promotion'&&publish&&a.workflow_id&&a.broadcast_authorization&&
    snapshot.linked_promotion?.promotion_id===p.promotion_id):!Object.hasOwn(a,'broadcast_authorization'))&&p.status===(publish?'draft':'published')&&
   Array.isArray(p.sku_refs)&&p.sku_refs.length&&p.sku_refs.every(s=>typeof s==='string'&&s.trim())&&
   Date.parse(p.ends_at)>Date.parse(p.starts_at));
 const title=(approve?'批准':'拒绝')+(publish?'发布促销':'撤回促销');
 const yuan=(money)=>{
   check(money?.currency==='CNY'&&typeof money.amount_minor==='string'&&/^[0-9]{1,16}$/.test(money.amount_minor));
   const cents=BigInt(money.amount_minor);
   return (cents/100n).toString()+'.'+String(cents%100n).padStart(2,'0')+' 元';
 };
 const lines=['店铺 '+snapshot.merchant_id,'申请编号 '+projection.candidate_id,'促销编号 '+p.promotion_id+' · 版本 '+p.revision,
   '商品编号 '+p.sku_refs.map(s=>JSON.stringify(s)).join('、'),'开始 '+p.starts_at,'结束 '+p.ends_at];
 if(snapshot.linked_stage==='promotion'&&a.broadcast_authorization?.actor_role==='operator')
   lines.push('原草稿操作员 '+JSON.stringify(a.broadcast_authorization.actor_id));
 if(p.rule?.kind==='limited_price')lines.push('活动单价 '+yuan(p.rule.unit_price));
 else {
   check(p.rule?.kind==='quantity_tiers'&&Array.isArray(p.rule.tiers)&&p.rule.tiers.length);
   let previous=0;
   for(const tier of p.rule.tiers){
     check(Number.isSafeInteger(tier.min_quantity)&&tier.min_quantity>previous);
     previous=tier.min_quantity;
     lines.push('满 '+previous+' 件，单价 '+yuan(tier.unit_price));
   }
 }
 if(a.reason)lines.push('申请说明 '+JSON.stringify(a.reason));
 lines.push('确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN'));
 document.querySelector('h1').textContent=title;
 document.querySelector('.warn').textContent=approve?'执行成功后会改变本店适用的促销规则。不会群发或代客下单。':'仅拒绝这笔申请，原促销状态保持不变。';
 if(snapshot.linked_stage==='promotion')document.querySelector('.warn').textContent=approve?'本次只批准活动规则。执行后可生成一条待审广播，不会自动公开广播。广播须本人另行签名。':'只拒绝这笔促销及其关联草稿，不会公开广播。';
 document.getElementById('go').textContent='签名并'+title;
 document.getElementById('snapshot').textContent=lines.join('\\n');
}else if(snapshot.tool==='kiwi_workbench_service_resume'){
 if(!['approve','reject'].includes(projection.decision)||snapshot.candidate_id!==projection.candidate_id||
    snapshot.decision!==projection.decision||snapshot.preconditions.state!=='PAUSED'||snapshot.arguments.expected_revision<1||
    !Number.isSafeInteger(snapshot.arguments.expected_revision)||snapshot.arguments.expected_revision!==snapshot.preconditions.revision)
    throw Error('无法核对原恢复申请，请回到 WorkBuddy。');
 if(projection.decision==='reject'){
 document.querySelector('h1').textContent='拒绝恢复接待申请';
 document.querySelector('.warn').textContent='只拒绝这笔恢复申请，当前接待状态保持不变。不会发送消息或修改商品。';
 document.getElementById('go').textContent='签名并拒绝恢复申请';
 document.getElementById('snapshot').textContent=['店铺 '+snapshot.merchant_id,'申请编号 '+projection.candidate_id,
   '申请时接待版本 '+snapshot.arguments.expected_revision,'确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN')].join('\\n');
 }else{
 document.querySelector('h1').textContent='恢复接待新询价';
 document.querySelector('.warn').textContent='执行时会再次核对身份、存储、规则和商品。恢复后买家可发起新询价，不会重新发布名片或修改商品。';
 document.getElementById('go').textContent='确认恢复接待';
 document.getElementById('snapshot').textContent=['店铺 '+snapshot.merchant_id,'申请编号 '+projection.candidate_id,'申请时状态 '+snapshot.preconditions.state,'接待版本 '+snapshot.arguments.expected_revision,'确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN')].join('\\n');
 }
}else if(projection.decision==='reject'&&['draft_product_change','kiwi_merchant_prepare_inventory_update','kiwi_merchant_prepare_listing_change','kiwi_workbench_product_money_update_exact','kiwi_workbench_product_create_exact'].includes(snapshot.tool)){
 const label={draft_product_change:'商品资料变更',kiwi_merchant_prepare_inventory_update:'库存调整',kiwi_merchant_prepare_listing_change:'上下架变更',kiwi_workbench_product_money_update_exact:'价格调整',kiwi_workbench_product_create_exact:'商品创建'}[snapshot.tool];
 document.querySelector('h1').textContent='拒绝'+label;
 document.querySelector('.warn').textContent='仅拒绝这笔待审批申请，不会改变商品或库存。请核对下方服务器记录。';
 document.getElementById('go').textContent='签名并拒绝这笔申请';
 const a=snapshot.arguments,change=snapshot.tool==='draft_product_change'?a.changes:a;
 if(!change||typeof a.sku!=='string'||!a.sku.trim()||snapshot.candidate_id!==projection.candidate_id||snapshot.decision!=='reject')throw Error('原商品申请信息不完整，请返回会话核对。');
 const lines=['店铺 '+snapshot.merchant_id,'商品编号 '+a.sku,'原申请内容'];
 const fields={title:'商品名',stock:'库存',category:'分类',description:'说明',tags:'标签',delivery_attributes:'交付条件',handoff_destination:'交接地址',price:'商品价格',currency:'币种',unit:'单位'};
 for(const [key,value] of Object.entries(change)){
   if(key==='sku'||key==='authorization'||key==='expected_authority_version'||key==='reason')continue;
   if(key==='paused'&&typeof value==='boolean')lines.push(value?'下架商品':'恢复上架');
   else if(key==='money'&&value?.currency==='CNY'&&typeof value.amount_minor==='string'&&/^[0-9]{1,16}$/.test(value.amount_minor)){
     const amount=BigInt(value.amount_minor);
     lines.push('价格 '+(amount/100n).toString()+'.'+String(amount%100n).padStart(2,'0')+' 元');
   }else lines.push((Object.hasOwn(fields,key)?fields[key]:key)+' '+JSON.stringify(value));
 }
 if(a.reason)lines.push('申请说明 '+JSON.stringify(a.reason));
 lines.push('申请编号 '+projection.candidate_id,'确认截止 '+new Date(projection.expires_at).toLocaleString('zh-CN'));
 document.getElementById('snapshot').textContent=lines.join('\\n');
}else document.getElementById('snapshot').textContent=JSON.stringify(projection.snapshot,null,2);
document.getElementById('go').disabled=false;return s;};
let sessionData;load().then(s=>sessionData=s).catch(e=>show(String(e.message||e)));
document.getElementById('go').onclick=async()=>{try{const o=await post('/merchant/api/v1/confirmations/'+encodeURIComponent(projection.confirmation_id)+'/assertion-options',{},sessionData.csrf_token);const p={challenge:b64(o.challenge),rpId:o.rp_id,userVerification:'required',allowCredentials:o.allow_credentials.map(c=>({type:'public-key',id:b64(c.id)}))};const c=await navigator.credentials.get({publicKey:p});if(!c)throw new Error('认证器未返回结果');const a={credential_id:c.id,client_data_json:enc(c.response.clientDataJSON),authenticator_data:enc(c.response.authenticatorData),signature:enc(c.response.signature)};const receipt=await post('/merchant/api/v1/approvals/'+encodeURIComponent(projection.candidate_id)+'/decisions',{confirmation_id:projection.confirmation_id,decision:projection.decision,expected_version:projection.expected_version,assertion:a},sessionData.csrf_token);show(projection.decision==='reject'||projection.snapshot.owner_kind||projection.snapshot.linked_stage||['kiwi_owner_counter_decision','kiwi_workbench_service_resume'].includes(projection.snapshot.tool)?'签名已提交。请回到原会话核对该笔执行结果。':receipt);document.getElementById('go').disabled=true;}catch(e){show(String(e.message||e));}};`,
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
