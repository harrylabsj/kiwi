import { productKeys, tableKeys, JSON_TABLE_BYTES } from "../../cloud/product-json.js";
import { PUBLIC_PRODUCT_FIELDS } from "../../commerce/data-source.js";

export function jsonImportPage() {
  const body = `<h1>核对原店商品表</h1>
    <p id="shop"></p>
    <p class="warn">仅接受本店的 Kiwi 商品表 JSON。选择文件后点击预览，文件内容将提交到本店核对。确认保存会更新店内商品，可能影响接待与报价。不会发布目录、恢复已暂停商品或删除未列出的商品。</p>
    <label>原店商品表（UTF-8，最多 256 KiB、100 件）<br>
      <input id="file" type="file" accept=".json,application/json" disabled></label>
    <button id="preview" type="button" disabled>核对文件并预览</button>
    <section hidden id="summary"><h2>本次变更</h2><pre id="changes"></pre>
      <p>空白库存保留原值，零表示无库存。公开资料和供货说明可能供接待使用。请逐项核对名称、价格、库存、交易平台、状态和供货内容。</p>
      <button id="save" type="button" disabled>确认保存到原店</button>
      <button id="check" type="button" hidden>核对本次保存结果</button>
    </section>`;
  const script = String.raw`
const el=id=>document.getElementById(id), binding=new URLSearchParams(location.search).get("products");
const file=el("file"),preview=el("preview"),save=el("save"),check=el("check");
el("shop").textContent="原店 "+location.origin;
const call=async(action,data={})=>post("/merchant/api/v1/products/json-import",{binding,action,...data},(await session()).csrf_token);
let selected,raw,ref,original,busy=false;
const clear=()=>{selected=undefined;raw=undefined;ref=undefined;el("summary").hidden=true;el("changes").textContent="";save.disabled=true;};
const labels={sku:"商品编号",title:"名称",price:"单价",stock:"库存",currency:"币种",unit:"单位",category:"类目",
  status:"状态",supply_note:"供货说明",public_details:"公开资料",updated_at:"更新时间",valid_until:"有效期",
  trade_platform:"交易平台",platform_product_id:"平台商品编号",moq:"起订量"};
const messages={JSON_FIELDS:"存在未支持的字段，请先核对原文件。",JSON_SKU:"商品编号重复或无效。",
 JSON_SOURCE:"请使用本店导出的正式商品表。",JSON_DUPLICATE_FIELD:"文件中有重复字段，请核对。",
 JSON_STALE:"已有商品更新时间相同或更新，请先核对原店最新记录。",JSON_PROTECTED:"涉及测试商品、编号冲突或恢复暂停商品，请单独核对。",
 JSON_NUMBER:"请使用无损的数字格式，金额最多两位小数。",JSON_COUNT:"每批限 1 至 100 件商品。"};
const keys=(obj,list)=>obj&&typeof obj==="object"&&!Array.isArray(obj)&&Object.keys(obj).every(k=>list.includes(k));
const read=async f=>{
  if(!f||!f.name.toLowerCase().endsWith(".json")||!f.size||f.size>${JSON_TABLE_BYTES})throw Error("请选择规定大小的 JSON 文件。");
  const text=new TextDecoder("utf-8",{fatal:true}).decode(await f.arrayBuffer());
  const d=JSON.parse(text);
  if(!keys(d,${JSON.stringify(tableKeys)})||!Array.isArray(d.products)||!d.products.length||d.products.length>100||
    !d.products.every(p=>keys(p,${JSON.stringify(productKeys)})&&Object.entries(p).every(([k,v])=>
      k==="public_details"?keys(v,${JSON.stringify(PUBLIC_PRODUCT_FIELDS.filter((k) => k !== "title"))})&&Object.values(v).every(x=>typeof x==="string"):
      (v===null||["string","number","boolean"].includes(typeof v)))))throw Error("请检查商品字段，勿包含私有列。");
  const localCheck=async id=>{
    if(typeof id!=="string"||!id.trim())throw Error();
    const data=new TextEncoder().encode(JSON.stringify(["kiwi-json-target-v1",binding,id]));
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),n=>n.toString(16).padStart(2,"0")).join("");
  };
  if(!original||(!d.runtime_owner_id&&!d.merchant_id))throw Error();
  if(d.runtime_owner_id!==undefined && await localCheck(d.runtime_owner_id)!==original.local_owner)throw Error();
  if(d.merchant_id!==undefined){
    const id=await localCheck(d.merchant_id);
    if(id!==original.catalog_owner && !(d.runtime_owner_id===undefined && id===original.local_owner))throw Error();
  }
  return text;
};
const details={overview:"简介",features:"特性",capacity:"容量",material:"材质",dimensions:"尺寸",weight:"重量",color:"颜色",customization:"定制"};
const display=(v,key)=>{
  if(v===null)return "未设置";
  if(key==="status")return v==="active"?"正常":"已暂停";
  if(key==="price")return Number(v).toFixed(2);
  if(key==="valid_until"||key==="updated_at")
    return new Date(v).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})+" 北京时间";
  if(key==="public_details")return Object.entries(v).map(([k,val])=>(details[k]||k)+" "+val).join("、")||"无";
  return String(v);
};
file.onchange=()=>{clear();preview.disabled=!file.files.length;show("文件已更换，尚未上传或保存。");};
preview.onclick=async()=>{
  if(busy||!file.files.length)return;
  busy=true;clear();file.disabled=preview.disabled=true;
  try{
    selected=file.files[0];raw=await read(selected);
    const r=await call("preview",{source:raw});
    if(r.status==="invalid"){show((r.row?"第 "+r.row+" 件：":"")+(messages[r.code]||"请核对格式、价格、日期和商品字段。"));return;}
    if(r.status==="unchanged"){show("与本店记录相同，无需保存。");return;}
    if(r.status!=="review"||!r.ref)throw Error();
    ref=r.ref;
    el("changes").textContent=["新增 "+r.added+" 件，更新 "+r.updated+" 件，相同 "+r.unchanged+" 件，保留未列商品 "+r.kept+" 件。",...r.changes.map(c=>
      "第 "+c.row+" 件 · "+c.title+"（"+c.sku+"） · "+c.currency+"/"+c.unit+" · "+({added:"新增",updated:"更新",unchanged:"相同"})[c.action]+"\n"+
      c.fields.map(x=>(labels[x.field]||x.field)+"  "+display(x.before,x.field)+" → "+display(x.after,x.field)).join("\n"))].join("\n\n");
    el("summary").hidden=false;save.disabled=false;show("尚未保存。请在 5 分钟内确认。");
  }catch{clear();show("无法预览。请核对文件、原店归属和未办结的商品发布记录。");}
  finally{busy=false;file.disabled=preview.disabled=false;}
};
const finish=async action=>{
  if(busy||!ref)return;
  busy=true;file.disabled=save.disabled=preview.disabled=check.disabled=true;
  try {
    if(action==="save"&&(file.files[0]!==selected||await read(selected).catch(()=>null)!==raw)){
      clear();file.disabled=preview.disabled=false;show("文件发生变化，请重新预览。");return;
    }
    const r=await call(action,{ref,source:raw});
    if(r.status!=="saved")throw Error();
    clear();check.hidden=true;file.value="";show("已保存到原店，未发布到目录。请回到 WorkBuddy 核对商品。");
  } catch {
    check.hidden=false;show("尚未核实保存结果，请查原回执，不要重复提交。");
  } finally {busy=false;check.disabled=false;}
};
save.onclick=()=>finish("save");check.onclick=()=>finish("receipt");
call("inspect").then(r=>{
  if(r.status!=="verified")throw Error();
  original=r;file.disabled=false;show("已核对原店。请选择需要导入的文件。");
}).catch(()=>show("请登录原店并核对店主权限。"));
`;
  return { body, script };
}
