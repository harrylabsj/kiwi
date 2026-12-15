import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {merchantHome, homeIcons, homeMarket} from "../kiwi-merchant-buddy/platform/merchant-home.mjs";
import {createChatPreview, renderPlatformChat} from "../kiwi-merchant-buddy/platform/chat-pilot.mjs";
import {buildMarketCandidate} from "../kiwi-merchant-buddy/platform/chat-experts.mjs";
const read = name => JSON.parse(readFileSync(new URL("../kiwi-merchant-buddy/platform/"+name,import.meta.url)));
const base = read("import/industry-config.1.8.3.json");
const local = createChatPreview(read("out/industry-config.json"));
const modes = c => c.ui.nav.items.find(i=>i.id==="home").config.modes.items;
const routes = c => modes(c).flatMap(m=>m.scenes.flatMap(s=>s.templates.map(t=>
  [t.id,m.modeId,s.expertId??s.expert.id,
   c.i18n?.source?.["zh-CN"]?.[t.title] ?? t.title,
   c.i18n?.source?.["zh-CN"]?.[t.prompt] ?? t.prompt,
   c.i18n?.source?.en?.[t.title] ?? t.titleEn,
   c.i18n?.source?.en?.[t.prompt] ?? t.promptEn]))).sort((a,b)=>a[0].localeCompare(b[0]));

test("精简首页每组五项，示例不跨专家、不丢失，不触碰原授权和模型",()=>{
  const translated = renderPlatformChat(base,local);
  assert.equal(translated.i18n.source["zh-CN"]["brand.title"],base.i18n.source["zh-CN"]["brand.title"]);
  for(const source of [local,translated]){
    const original=structuredClone(source);
    const result=merchantHome(source);
    assert.deepEqual(source,original);
    assert.deepEqual(routes(result),routes(source));
    assert.equal(routes(result).length,105);
    assert.deepEqual(modes(result).map(m=>m.scenes.length),[5,5,5,5]);
    assert.deepEqual(modes(result).map(m=>m.scenes[0].id),["cap-cloud","cap-products","cap-overview","cap-approvals"]);
    for(const key of ["brand","authConfig","jointAuth","templateId","models","version"])
      assert.deepEqual(result[key],source[key]);
    const slots=modes(result).flatMap(m=>[m,...m.scenes]);
    assert.deepEqual(slots.map(s=>s.iconFileName),homeIcons);
    assert.equal(new Set(homeIcons).size,24);
    const labels=slots.map(x=>result.i18n?.source?.["zh-CN"]?.[x.title]??x.title);
    assert.equal(new Set(labels).size,24);
    assert.ok(labels.every(s=>s.length<=5));
    for(const s of modes(result).flatMap(m=>m.scenes)) {
      assert.ok(s.templates.length>=4 && s.templates.length<=10);
      if(s.id==="cap-products")assert.match(s.systemPromptAppend,/不上传、不上架/);
      if(s.id==="cap-scripts")assert.doesNotMatch(s.systemPromptAppend,/kiwi-store/);
    }
  }
  const market=homeMarket(buildMarketCandidate(read("out/market.json"),local),modes(merchantHome(local)));
  assert.equal(market.experts.flatMap(e=>e.sceneIds).length,20);
  assert.equal(market.experts.length,5);
});
test("拒绝迁移到错误专家和重复的模板编号",()=>{
  const bad=structuredClone(local);
  modes(bad)[0].scenes.find(s=>s.id==="cap-email").expertId="another";
  assert.throws(()=>merchantHome(bad),/跨专家/);
  const dup=structuredClone(local);
  modes(dup)[0].scenes[0].templates[0].id=modes(dup)[0].scenes[1].templates[0].id;
  assert.throws(()=>merchantHome(dup),/示例重复/);
});
