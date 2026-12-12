/**
 * 商品发布体验回归：勾选已导入/已有商品 + 填分类 → 表格预览 → 确认 → 表格结果。
 *
 * 断言页面脚本真实行为（VM 执行全部 <script>）：
 *  - 不再手输 "SKU | 分类"，不再原样展示 JSON；
 *  - 预览/结果表格化，数量准确，链接严格转义且拒绝非 http(s)；
 *  - 预览展示实际链接、fresh_until 与其余公开字段，并区分草稿到期/商品新鲜期；
 *  - 预览后锁定选择；选择变化使旧确认失效；失败不丢旧草稿引用；
 *  - 商品超过 100 件时跟随 next_cursor，全部可选且计数准确；
 *  - checkPublication 保留 pending 原草稿续办。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { convertTabularImport } from "../src/cloud/product-import-tabular.js";
import { describe, expect, it } from "vitest";

import { MERCHANT_PRODUCT_HELP_HTML, renderMerchantManagementPage } from "../src/http/merchant-management/page.js";

type El = {
  value: string;
  innerHTML: string;
  textContent: string;
  className: string;
  style: { display: string };
  disabled: boolean;
  setAttribute: () => void;
  removeAttribute: () => void;
  addEventListener: () => void;
  querySelectorAll: () => never[];
  classList: { add: () => void; remove: () => void };
};
function el(): El {
  return {
    value: "", innerHTML: "", textContent: "", className: "", style: { display: "" }, disabled: false,
    setAttribute: () => {}, removeAttribute: () => {}, addEventListener: () => {},
    querySelectorAll: () => [], classList: { add: () => {}, remove: () => {} },
  };
}
type Control = { checked: boolean; value: string; disabled?: boolean };
type Row = {
  getAttribute: (name: string) => string | null;
  querySelector: (selector: string) => Control | null;
  box: Control;
  input: Control;
};
function row(sku: string, checked: boolean, category: string): Row {
  const box: Control = { checked, value: "", disabled: false };
  const input: Control = { checked: false, value: category, disabled: false };
  return {
    box,
    input,
    getAttribute: (name: string) => (name === "data-sku" ? sku : null),
    querySelector: (selector: string) =>
      selector.includes("pub-pick") ? box : selector.includes("pub-category") ? input : null,
  };
}

function pageScript(): string {
  const html = renderMerchantManagementPage({ productAuthority: "file", catalogConnection: true });
  // 页面有两个 <script>（视图与命令实现分片），必须全部执行才能共享全局函数。
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)]
    .map((match) => match[1] ?? "")
    .join("\n");
}

const DRAFT = {
  draft_id: "flp_test_0123456789ab",
  digest: "sha256:preview-digest",
  expires_at: "2030-12-31T00:00:00Z",
  items: [
    {
      sku: "SKU-1", category: "陶瓷杯", status: "ready",
      listing: {
        title: "手工陶瓷杯", source_product_ref: "SKU-1", category: "陶瓷杯",
        handoff_destination_ref: "https://shop.example/p?a=1&b=2",
        fresh_until: "2027-01-31T00:00:00+00:00",
        summary: "手工拉坯", brand: "陶社", regions: ["华东"], tags: ["陶瓷", "手作"],
        attributes: { trade_platform: "jd", status: "active", listed: true, capacity: "450 mL", features: "杯身 <手绘> & 双层", internal_note: "private-note" },
        commercial_hints: { moq: 2, lead_time_hint: "3-5天", supports_customization: true },
        handoff_destination_types: ["commerce"],
        owner_agent_id: "private-owner", merchant_id: "private-merchant",
      },
    },
    {
      sku: "SKU-2", category: "玻璃杯", status: "ready",
      listing: {
        title: "耐热玻璃杯", source_product_ref: "SKU-2", category: "玻璃杯",
        summary: "", attributes: {},
        handoff_destination_ref: "javascript:alert(1)",
      },
    },
  ],
};
const RECEIPT = {
  draft_id: DRAFT.draft_id,
  digest: DRAFT.digest,
  status: "succeeded",
  succeeded: 2, failed: 0, pending: 0,
  results: [
    { sku: "SKU-1", status: "succeeded", listing_id: "lst_1" },
    { sku: "SKU-2", status: "succeeded", listing_id: "lst_2" },
  ],
};

type MountOptions = {
  rows?: Row[];
  productPages?: Array<{ items: Array<Record<string, unknown>>; next_cursor?: string | null }>;
  commitFailsOnCall?: number;
  receipts?: Array<Record<string, unknown>>;
  saveFailsOnce?: boolean;
  saveStatus?: string;
  saveConflictOnce?: boolean;
  platforms?: Array<{ id: string; label: string }>;
  published?: Array<{ sku: string; listing_id?: string; publication_state: string; category?: string; governance_hold?: number; republish_required?: boolean }>;
  storage?: Map<string,string>;
  session?: Record<string, unknown>;
  scope?: string;
  statusFailed?: boolean;
  recentDraft?: string;
  draft?: typeof DRAFT;
  commitReceipt?: Record<string, unknown>;
  reconciled?: Array<Record<string, unknown>>;
  reconcileFailed?: boolean;
  buyerFailed?: boolean;
  confirm?: boolean;
  missingCategories?: string[];
};

async function mount(options: MountOptions = {}) {
  const elements: Record<string, El> = {};
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  const paths: string[] = [];
  const confirmations: string[] = [];
  const storage = options.storage ?? new Map<string,string>();
  const rows = options.rows ?? [];
  const pages = options.productPages ?? [{ items: [
    { sku: "SKU-1", title: "陶瓷杯", status: "在售" },
    { sku: "SKU-2", title: "玻璃杯", status: "在售" },
  ], next_cursor: null }];
  let commitCalls = 0;
  let saveCalls = 0;
  const fetchImpl = async (path: string, init?: { method?: string; body?: string }) => {
    paths.push(path);
    if (path === "/merchant/api/session") {
      return Response.json({ csrf_token: "tok", role: "owner", merchant_id: "mkt_1", actor_id: "owner_1", ...options.session });
    }
    if (path.startsWith("/merchant/api/products?limit=100")) {
      const url = new URL("https://x" + path);
      const cursor = url.searchParams.get("cursor");
      const page = cursor === null ? pages[0] : pages.find((_, index) => String(index) === cursor);
      return Response.json(page ?? { items: [], next_cursor: null });
    }
    if (path.startsWith("/merchant/api/v1/products/edit-state?")) {
      return Response.json({ base_digest: "sha256:edit-base", platforms: options.platforms ?? [{ id: "custom", label: "配置的平台" }], table: {
        schema_version: "0.1.2", runtime_owner_id: "runtime-owner", source: "merchant_upload", generated_at: "2026-11-27T00:00:00Z",
        products: [{ sku: "SKU-1", title: "原名称", price: 19.7, currency: "CNY", unit: "件", stock: 5, updated_at: "2026-11-27T00:00:00Z", valid_until: "2099-01-01T00:00:00Z", status: "active", public_details: { overview: "原简介", capacity: "450 mL" } }],
      } });
    }
    if (path === "/merchant/api/v1/products/import-drafts" && init?.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return Response.json({ draft_id: "edit-1", digest: "sha256:edit-1" });
    }
    if (path === "/merchant/api/v1/products/import-drafts/edit-1/commit") {
      saveCalls += 1;
      posts.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      if (options.saveConflictOnce && saveCalls === 1) return Response.json({ code: "precondition_changed", message: "资料已变化" }, { status: 409 });
      if (options.saveFailsOnce && saveCalls === 1) return Response.json({ message: "网络中断" }, { status: 503 });
      return Response.json({ status: options.saveStatus ?? "succeeded", operation_id: "saved-1" });
    }
    if (path === "/merchant/api/v1/products/publication-status") {
      if (options.statusFailed) return Response.json({}, {status:503});
      return Response.json({ results: options.published ?? [], scope_id:options.scope, recent_draft_id:options.recentDraft });
    }
    if (path === "/merchant/api/v1/products/publication-drafts" && init?.method === "POST") {
      posts.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      if (posts.at(-1)?.body["changes_only"] === false) return Response.json(options.draft ?? {...DRAFT,items:[DRAFT.items[0]]});
      return Response.json({ draft: DRAFT, missing_categories: options.missingCategories ?? [] });
    }
    if (path.endsWith("/commit") && init?.method === "POST") {
      commitCalls += 1;
      posts.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      if (options.commitFailsOnCall !== undefined && commitCalls === options.commitFailsOnCall) {
        return Response.json({ message: "暂不可用" }, { status: 503 });
      }
      return Response.json(options.commitReceipt ?? RECEIPT);
    }
    if (path.startsWith("/merchant/api/v1/products/publication-drafts/")) {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push({path,body});
        if (path.endsWith("/buyer-check")) {
          if (options.buyerFailed) return Response.json({}, {status:503});
          const listing = RECEIPT.results.find(r => r.sku === body["sku"]);
          return Response.json({sku:body["sku"],listing_id:listing?.listing_id,search:"found",inquiry:body["confirm_test_inquiry"] ? "received" : "not_sent",checked_at:"2026-12-01T00:00:00Z"});
        }
        if (options.reconcileFailed) return Response.json({message:"核对失败"}, {status:503});
        return Response.json({draft:options.draft ?? DRAFT, found:true, receipts:options.reconciled ?? RECEIPT.results});
      }
      return Response.json({ draft: options.draft ?? DRAFT, found: true, receipts: options.receipts ?? RECEIPT.results });
    }
    return Response.json({});
  };
  const context = createContext({
    URL, Date, Math, Response, JSON, Promise, Array, String, Object, Error, setTimeout, clearTimeout,
    document: {
      getElementById: (id: string) => (elements[id] ??= el()),
      querySelectorAll: (selector: string) =>
        selector === "#pub-rows tr" ? rows
          : selector === "#pub-rows input.pub-pick" ? rows.map((item) => item.box)
            : [],
    },
    window: {confirm: (message:string) => { confirmations.push(message); return options.confirm === true; }},
    sessionStorage: {
      getItem: (key:string) => storage.get(key) ?? null,
      setItem: (key:string, value:string) => storage.set(key,value),
      removeItem: (key:string) => storage.delete(key),
    },
    fetch: fetchImpl,
  });
  await runInContext(pageScript(), context);
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { context, elements, posts, paths, rows, confirmations };
}

describe("商品发布体验（自动识别变更）", () => {
  it("一句话试算、空店和状态未知时都不产生对外写入", async () => {
    const m = await mount();
    const csv = runInContext('trialCsv("我卖得力中性笔，每支 2.50 元")', m.context);
    const quote = runInContext('trialQuote({title:"中性笔",price:2.5,unit:"支",currency:"CNY"})', m.context);
    const unknown = runInContext('renderProducts([{sku:"P01",title:"中性笔"}],{canPublish:true,known:false,published:{}})',m.context);
    const status = runInContext('storeGuide({service_state:"OPERATING",readiness:{ready:false,failed_checks:["products"],product_reason:"PRODUCTS_NOT_CONFIGURED"}})',m.context);
    expect(csv).toContain('"得力中性笔","2.50","支","CNY"');
    expect(quote).toContain("250.00元");
    expect(() => runInContext('trialCsv("商品 成本 2.50 元")', m.context)).toThrow();
    expect(runInContext("listingSlots({used:2,total:5,enabled:true})", m.context)).toContain("剩余 3 个");
    expect(runInContext("listingSlots(null)", m.context)).toContain("待核验");
    expect(quote).toContain("库存和交期待确认");
    expect(status).toContain("请添加第一件商品");
    expect(unknown).not.toContain("未发布 1 件");
    expect(unknown).not.toContain("预览待发布商品");
    expect(unknown).toContain("查看店铺与名片");
    expect(unknown).toContain("待核验");
    expect(m.posts).toHaveLength(0);
  });
  it("草稿只交给已核对的应用与原窗口，跨登录恢复，不自动写入或发布", async () => {
    const home = mkdtempSync(join(tmpdir(),"kiwi-first-product-"));
    try {
      const tool = "integrations/hosts/workbuddy/kiwi-merchant-buddy/skills/candidate-archives/kiwi-product-import/0.3.1/scripts/first-product.mjs";
      const command = (arg: string, input: unknown) => spawnSync(process.execPath,[tool,arg],{
        input:JSON.stringify(input),encoding:"utf8",env:{...process.env,HOME:home,USERPROFILE:home},
      });
      const value = {shop:"星河文具店",title:"得力中性笔</script>",unit:"支",price:"2.50",category:"办公文具"};
      const saved = JSON.parse(command("--save",value).stdout);
      const ref = {draft_id:saved.draft_id};
      const origin = "https://verified.app.workbuddy.host";
      expect(saved.reply).toContain("250.00");
      const listed = command("--list",{}).stdout;
      expect(listed).toContain(ref.draft_id);
      expect(listed).not.toContain(value.title);
      expect(listed).not.toContain(value.price);
      expect(JSON.parse(command("--resume",ref).stdout).paste).toBe(saved.paste);
      for (const destination of [origin + "?sharecode=x",origin+"/merchant/",origin+".example","http://shop.app.workbuddy.host"]) {
        expect(command("--handoff",{...ref,origin:destination}).status).not.toBe(0);
      }
      const file = JSON.parse(command("--handoff",{...ref,origin}).stdout).launcher;
      expect(statSync(file).mode & 0o077).toBe(0);
      const html = readFileSync(file,"utf8");
      expect(html.match(/<\/script>/g)).toHaveLength(1);
      const bridge = createContext({origin});
      runInContext("var buttons={state:{},review:{},open:{}}, launched, listener, sent, receiver;" +
        "var document={getElementById:k=>buttons[k]}, receiver={postMessage:(d,h)=>{sent={d,h}}};" +
        "var window={open:u=>{launched=u; return receiver}},addEventListener=(k,fn)=>{listener=fn}",bridge);
      runInContext(html.split("<script>")[1]!.split("</script>")[0]! + ";buttons.open.onclick();",bridge);
      const link = new URL(bridge.launched);
      expect(link.origin).toBe(origin);
      expect(link.search).toBe("");
      expect(link.hash).toMatch(/^#kiwi-trial=[a-f0-9-]{36}$/);
      const model = await mount();
      model.context["link"]=link;
      runInContext("var listener,ack,removed,shown=false, storage=new Map();" +
        "var sessionStorage={setItem:(k,v)=>storage.set(k,v),getItem:k=>storage.get(k),removeItem:k=>storage.delete(k)};" +
        "var history={replaceState:(a,b,p)=>{removed=p}};" +
        "var window={opener:{postMessage:d=>{ack=d}},location:link,addEventListener:(k,fn)=>{listener=fn},removeEventListener:()=>{},setTimeout:()=>{}};" +
        "openProducts=()=>{shown=true};trialId=captureTrialId();window.location.hash='';trialId=captureTrialId();receiveTrial()",model.context);
      expect(model.context["removed"]).toBe("/merchant/");
      bridge["ready"]=model.context["ack"];
      runInContext("listener({source:child,origin:'https://other.app.workbuddy.host',data:ready})",bridge);
      expect(bridge["sent"]).toBeUndefined();
      runInContext("listener({source:child,origin:origin,data:ready})",bridge);
      expect(bridge["sent"].h).toBe(origin);
      model.context["packet"]=bridge["sent"].d;
      runInContext("listener({source:{},origin:'null',data:packet});listener({source:window.opener,origin:'https://other.example',data:packet})",model.context);
      expect(model.context["shown"]).toBe(false);
      runInContext("listener({source:window.opener,origin:'null',data:packet})",model.context);
      expect(model.context["shown"]).toBe(true);
      expect(model.context["trialShop"]).toBe(value.shop);
      expect(model.context["transferred"]).toBe(saved.paste);
      expect(model.posts).toHaveLength(0);
      expect(command("--forget",ref).status).toBe(0);
      expect(existsSync(file)).toBe(false);
      expect(command("--resume",ref).status).not.toBe(0);
    } finally { rmSync(home,{recursive:true,force:true}); }
  });

  it("上云前生成的两行草稿能直接粘贴到原工作台并保留报价单位和类目", async () => {
    const m = await mount();
    const helper = "integrations/hosts/workbuddy/kiwi-merchant-buddy/skills/candidate-archives/kiwi-product-import/0.3.1/scripts/first-product.mjs";
    const input = JSON.stringify({ title: "得力中性笔", price: "2.50", unit: "支", category: "文具" });
    const trial = JSON.parse(execFileSync(process.execPath, [helper], { input, encoding: "utf8" })) as {
      paste: string; reply: string;
    };
    m.context["trialPaste"] = trial.paste;
    const text = runInContext("trialCsv(trialPaste)", m.context);
    const parsed = convertTabularImport({ kind: "csv", text }, { merchantId: "merchant-001", assisted: { existing: [] } });
    expect(parsed.ok).toBe(true);
    const item = parsed.table!.products[0]!;
    expect(item).toMatchObject({ title: "得力中性笔", unit: "支", price: 2.5, category: "文具", currency: "CNY" });
    expect(item.stock).toBeUndefined();
    m.context["trialItem"] = item;
    expect(runInContext("trialQuote(trialItem)", m.context)).toContain("250.00元");
    expect(trial.reply).toContain("250.00 元");
    expect(m.posts).toHaveLength(0);
  });

  it("只预览当前商品，不提交其他待发布商品", async () => {
    const m = await mount({ productPages:[{items:[
      {sku:"SKU-1",title:"杯子",category:"陶瓷杯",status:"active"},
      {sku:"SKU-2",title:"玻璃杯",category:"玻璃杯",status:"active"}]}]});
    await runInContext("views.products()",m.context);
    await runInContext("publishOne(0)",m.context);
    expect(m.posts.map(p=>p.body)).toEqual([{changes_only:false,selections:[{sku:"SKU-1",category:"陶瓷杯"}]}]);
    const preview=m.elements["publication-result"]!.innerHTML;
    expect(preview).toContain("确认发布这 1 件");
    expect(runInContext("resumeDraft", m.context)).toBe("flp_test_0123456789ab");
    runInContext("resetPublication()", m.context);
    expect(runInContext("resumeDraft", m.context)).toBe("");
    expect(preview).not.toContain("SKU-2");
    expect(preview).not.toContain("private-note");
  });

  it("导入在表格上方，发布在下方，详细说明通过链接打开", async () => {
    const { context } = await mount();
    const html = (await runInContext("views.products()", context)) as string;
    expect(html).toContain('id="pub-rows"');
    expect(html).toContain('data-sku="SKU-1"');
    expect(html).not.toContain('class="pub-pick"');
    expect(html).not.toContain('id="pub-select-all"');
    expect((html.match(/onclick="publishProducts\(\)"/g) ?? []).length).toBe(1);
    expect(html).toContain("预览待发布商品");
    expect(html).not.toContain("预览公开内容");
    expect(html).toContain('href="/merchant/product-help.html"');
    expect(html.indexOf("导入文件</button>")).toBeLessThan(html.indexOf('id="pub-rows"'));
    expect(html.indexOf("</table>")).toBeLessThan(html.indexOf('id="pub-submit"'));
    expect(html).not.toContain("下载 CSV 模板");
    expect(MERCHANT_PRODUCT_HELP_HTML).toContain("导入按 SKU");
    expect(MERCHANT_PRODUCT_HELP_HTML).toContain('"public_details":');
    expect(MERCHANT_PRODUCT_HELP_HTML).toContain("下载 CSV 模板");
    expect(html).not.toContain("整表替换");
    // 只有一个商品表：不再出现上下重复的列表。
    expect((html.match(/id="pub-rows"/g) ?? []).length).toBe(1);
    expect(html).not.toContain("publication-selection");
    expect(html).not.toContain("用英文竖线分隔");
  });

  it("错误提示自动消失，新提示重置计时，切换页面立即清除", async () => {
    const { context, elements } = await mount();
    const timers = new Map<number, { callback: () => void; delay: number }>();
    let nextTimer = 0;
    context.setTimeout = (callback: () => void, delay: number) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    };
    context.clearTimeout = (id: number) => timers.delete(id);

    runInContext('bar("旧提示"); bar("新错误", true)', context);
    expect(timers.size).toBe(1);
    expect(elements["bar"]).toMatchObject({ textContent: "新错误", style: { display: "block" } });
    const errorTimer = timers.get(nextTimer)!;
    expect(errorTimer.delay).toBe(6000);
    errorTimer.callback();
    expect(elements["bar"]).toMatchObject({ textContent: "", style: { display: "none" } });

    runInContext('bar("保存成功"); previousView = "status"; current = "products"; refresh()', context);
    expect(elements["bar"]).toMatchObject({ textContent: "", style: { display: "none" } });
    expect(timers.size).toBe(0);
  });

  it("长商品名显示安全转义的短预览，可通过原生折叠控件查看全名", async () => {
    const { context } = await mount({
      productPages: [{ items: [
        { sku: "SHORT", title: "短商品名" },
        { sku: "LONG", title: "😀一二三四五六七八九十甲乙<测试>" },
      ] }],
    });
    const html = (await runInContext("views.products()", context)) as string;
    expect(html).toContain("<td>短商品名</td>");
    expect(html).toContain('<details class="product-name"><summary>');
    expect(html).toContain("😀一二三四五六七八九十甲…");
    expect(html).toContain("查看全名");
    expect(html).toContain("收起");
    expect(html).toContain("<div>😀一二三四五六七八九十甲乙&lt;测试&gt;</div>");
    expect(html).not.toContain("<测试>");
  });

  it("文件商品展示零库存及完整资料，并提供逐行修改与保存", async () => {
    const { context } = await mount({
      productPages: [{ items: [{
        sku: "SKU-1", title: "陶瓷杯", stock: 0, supply_note: "三天发货",
        public_details: { overview: "手工陶瓷", capacity: "450 mL" },
      }] }],
    });
    const html = (await runInContext("views.products()", context)) as string;
    expect(html).toContain("<th>库存</th>");
    expect(html).toContain("<td>0</td>");
    expect(html).toContain("三天发货");
    expect(html).toContain("商品简介：</strong>手工陶瓷");
    expect(html).toContain("容量：</strong>450 mL");
    expect(html).toContain('onclick="editProduct(0)">修改');
    expect(html).not.toContain('class="act pub-row"');
  });

  it("提交失败后保留同一发布草稿以便续办", async () => {
    const m = await mount({ commitFailsOnCall: 1 });
    await runInContext("publishProducts()", m.context);
    expect(m.posts).toHaveLength(1);
    await runInContext("commitPublication()", m.context);
    expect(m.elements["publication-result"]?.innerHTML).toContain("继续本次发布");
    await runInContext("commitPublication()", m.context);
    expect(m.posts[1]).toEqual(m.posts[2]);
  });
});

describe("按店主和绑定续办发布", () => {
  const uncertain = {sku:"SKU-2",status:"pending",code:"PUBLISH_UNCERTAIN"};
  const mixed = [RECEIPT.results[0]!, uncertain];
  const path = `/merchant/api/v1/products/publication-drafts/${DRAFT.draft_id}`;
  const products = [{items:[{sku:"SKU-1",title:"陶瓷杯",category:"陶瓷杯",status:"active"}]}];

  it("只有同店、同账号、同绑定才能恢复；状态不可用或旧服务时不猜测，恢复连接后可重读", async () => {
    const storage = new Map([["kiwi-first:mkt_1:sku", "旧商品"], ["kiwi-first:mkt_1:publication", DRAFT.draft_id]]);
    const options = {storage,scope:"scope-1",productPages:products,receipts:mixed};
    const m = await mount(options);
    await runInContext("views.products()",m.context);
    expect(runInContext("[resumeDraft,nextProduct,lastCheck]",m.context)).toEqual(["","",null]);
    await runInContext("publishOne(0)",m.context);
    await runInContext("checkPublication()",m.context);
    expect([...storage.values()].join("")).not.toContain(DRAFT.digest);
    for (const changed of [
      {scope:"scope-2"}, {scope:undefined}, {statusFailed:true},
      {session:{actor_id:"other"}}, {session:{merchant_id:"other"}}, {session:{actor_id:""}},
    ]) {
      const n = await mount({...options,...changed,session:{first_product:{status:"committed",sku:"SKU-1"},...changed.session}});
      await runInContext("views.products()",n.context);
      await runInContext("restorePublication(viewSequence)",n.context);
      expect(runInContext("[resumeDraft,nextProduct,lastCheck]",n.context)).toEqual(["","",null]);
      expect(n.paths).not.toContain(path);
      expect(n.posts).toEqual([]);
    }
    const restored = await mount(options);
    await runInContext("views.products()",restored.context);
    expect(runInContext("[resumeDraft,nextProduct,lastCheck.skus]",restored.context)).toEqual([DRAFT.draft_id,"SKU-1",["SKU-1"]]);
    await runInContext("restorePublication(viewSequence)",restored.context);
    expect(restored.paths).toContain(path);
    expect(restored.posts).toEqual([]);
    options.scope = "scope-2";
    await runInContext("refreshPublicationStatus()",restored.context);
    expect(runInContext("[resumeDraft,nextProduct,lastCheck,publicationDraft,publicationResult]",restored.context)).toEqual(["","",null,null,""]);
  });

  it("提交后刷新状态失败不丢部分回执；旧服务可手动读取当前回执，但不跨重载恢复", async () => {
    const options = {statusFailed:false,storage:new Map<string,string>(),recentDraft:DRAFT.draft_id,receipts:mixed,
      commitReceipt:{...RECEIPT,status:"partial",succeeded:1,failed:1,results:[RECEIPT.results[0],{sku:"SKU-2",status:"failed",code:"LISTING_INACTIVE"}]}};
    const m = await mount(options);
    await runInContext("views.products()",m.context);
    await runInContext("publishProducts()",m.context);
    options.statusFailed = true;
    await runInContext("commitPublication()",m.context);
    expect(m.elements["publication-result"]!.innerHTML).toContain("买家端验证 · SKU-1");
    expect(m.elements["publication-result"]!.innerHTML).toContain("已撤回或暂停");
    expect(m.elements["publication-result"]!.innerHTML).not.toContain("LISTING_INACTIVE");
    expect(m.elements["publication-result"]!.innerHTML).not.toContain("继续本次发布");
    expect(m.elements["pub-summary"]!.innerHTML).toContain("暂不可读取");
    await runInContext("commitPublication()",m.context);
    expect(m.posts).toHaveLength(2);
    expect(options.storage.size).toBe(0);
    options.statusFailed = false;
    const n = await mount(options);
    await runInContext("views.products()",n.context);
    expect(runInContext("[resumeDraft,nextProduct,lastCheck]",n.context)).toEqual(["","",null]);
    await runInContext("viewRecentPublication()",n.context);
    expect(n.elements["publication-result"]!.innerHTML).toContain("仅核对发布结果");
    expect(n.posts).toHaveLength(0);
  });

  it("撤回后停止重试并解除预览锁，但批次里仍有可重试项时允许继续", async () => {
    const inactive = {sku:"SKU-1",status:"failed",code:"LISTING_INACTIVE"};
    const m = await mount({recentDraft:DRAFT.draft_id, draft:{...DRAFT,items:DRAFT.items.slice(0,1)}, receipts:[inactive],
      published:[{sku:"SKU-1",publication_state:"WITHDRAWN"}]});
    await runInContext("views.products()",m.context);
    await runInContext("viewRecentPublication()",m.context);
    const html = m.elements["publication-result"]!.innerHTML;
    expect(html).toContain("已撤回或暂停");
    expect(html).toContain("返回商品列表");
    expect(html).not.toContain("commitPublication()");
    expect(runInContext("[publicationDraft,resumeDraft]",m.context)).toEqual([null,""]);
    await runInContext("commitPublication()",m.context);
    expect(m.posts).toHaveLength(0);
    const retry = await mount({recentDraft:DRAFT.draft_id,receipts:[inactive,{sku:"SKU-2",status:"pending"}]});
    await runInContext("views.products()",retry.context);
    await runInContext("viewRecentPublication()",retry.context);
    expect(retry.elements["publication-result"]!.innerHTML).toContain("继续本次发布");
  });

  it("对账插入另一成功项后按版本恢复原商品核对结果和时间，不重查、不串项", async () => {
    const draft = {...DRAFT, items:DRAFT.items.map(item => ({...item, listing_digest:"sha256:"+"a".repeat(64)}))};
    const options = {scope:"scope",storage:new Map<string,string>(),recentDraft:DRAFT.draft_id,draft,
      receipts:[{...uncertain,sku:"SKU-1"},RECEIPT.results[1]!]};
    const m = await mount(options);
    await runInContext("views.products()",m.context);
    await runInContext("viewRecentPublication()",m.context);
    const result = m.elements["publication-result"]!;
    expect(result.innerHTML).not.toContain("PUBLISH_UNCERTAIN");
    await runInContext("checkBuyer(false,0)",m.context);
    expect(await runInContext("views.products()",m.context)).toContain("上次核对：买家搜索已命中本店商品");
    await runInContext("reconcilePublication()",m.context);
    const time = new Date("2026-12-01T00:00:00Z").toLocaleString();
    expect(result.innerHTML).toContain("搜索核对时间 " + time);
    expect(result.innerHTML).toMatch(/SKU-1<\/h3>.*待核验.*SKU-2<\/h3>.*买家搜索已命中本店商品/);
    expect(result.innerHTML).toContain("checkBuyer(false,1)");
    expect(m.posts.map(p=>p.path)).toEqual([path+"/buyer-check",path+"/reconcile"]);
    const restored = await mount(options);
    expect(await runInContext("views.products()",restored.context)).toContain("搜索核对时间 " + time);
    expect(restored.posts).toHaveLength(0);
    const changed = await mount({...options,scope:"new-scope"});
    expect(await runInContext("views.products()",changed.context)).not.toContain(time);
    for (const change of ["listing", "digest"]) {
      const n = await mount({...options,storage:new Map(options.storage),
        draft: change === "digest" ? {...draft,items:draft.items.map(item=>({...item,listing_digest:"sha256:"+"b".repeat(64)}))} : draft,
        receipts: change === "listing" ? RECEIPT.results.map(r=>({...r,listing_id:"other"})) : RECEIPT.results});
      await runInContext("views.products()",n.context);
      await runInContext("viewRecentPublication()",n.context);
      expect(n.elements["publication-result"]!.innerHTML).not.toContain(time);
    }
  });

  it("更新商品表、预览过期后仍能仅核对实际待确认项，失败保留回执，永不重发", async () => {
    const options = {scope:"scope", recentDraft:DRAFT.draft_id, draft:{...DRAFT,expires_at:"2000-01-01T00:00:00Z"},
      productPages:[{items:[]}], receipts:mixed, reconcileFailed:true};
    const m = await mount(options);
    expect(await runInContext("views.products()",m.context)).toContain('id="publication-result"');
    await runInContext("viewRecentPublication()",m.context);
    await runInContext("checkPublication()",m.context);
    const result = m.elements["publication-result"]!;
    expect(result.innerHTML).toContain("仅核对发布结果");
    expect(result.innerHTML).toContain("已过期");
    expect(result.innerHTML).not.toContain("commitPublication()");
    expect(result.innerHTML).toContain("买家端验证 · SKU-1");
    expect(result.innerHTML).not.toContain("买家端验证 · SKU-2");
    await runInContext("commitPublication()",m.context);
    expect(m.posts).toEqual([]);
    await runInContext("reconcilePublication()",m.context);
    expect(result.innerHTML).toContain("仅核对发布结果");
    expect(result.innerHTML).toContain("lst_1");
    options.reconcileFailed = false;
    await runInContext("reconcilePublication()",m.context);
    expect(result.innerHTML).toContain("买家端验证 · SKU-2");
    expect(result.innerHTML).not.toContain("仅核对发布结果");
    expect(runInContext("resumeDraft",m.context)).toBe("");
    const request = {path:path+"/reconcile",body:{expected_digest:DRAFT.digest}};
    expect(m.posts).toEqual([request,request]);
  });

  it("只有占位 pending 的草稿不能核对；预览中途过期不能继续提交", async () => {
    const m = await mount({recentDraft:DRAFT.draft_id,receipts:DRAFT.items.map(({sku}) => ({sku,status:"pending"}))});
    await runInContext("views.products()",m.context);
    await runInContext("viewRecentPublication()",m.context);
    const result = m.elements["publication-result"]!;
    expect(result.innerHTML).toContain("确认发布");
    expect(result.innerHTML).not.toContain("reconcilePublication");
    await runInContext("reconcilePublication()",m.context);
    await runInContext("publicationDraft.expires_at='2000-01-01'; commitPublication()",m.context);
    expect(result.innerHTML).toContain("已过期");
    expect(result.innerHTML).not.toContain("commitPublication");
    expect(m.posts).toEqual([]);
  });

  it("部分成功与完整批次都支持逐件验证；重载只恢复本批成功项，询价逐条确认", async () => {
    const options = {scope:"scope",storage:new Map<string,string>(),confirm:false,buyerFailed:false,
      commitReceipt:{...RECEIPT,status:"pending",succeeded:1,pending:1,results:mixed}};
    const m = await mount(options);
    await runInContext("views.products()",m.context);
    await runInContext("publishProducts()",m.context);
    await runInContext("commitPublication()",m.context);
    const result = m.elements["publication-result"]!;
    expect(result.innerHTML).toContain("仅核对发布结果");
    expect(result.innerHTML).toContain("买家端验证 · SKU-1");
    expect(result.innerHTML).not.toContain("买家端验证 · SKU-2");
    await runInContext("reconcilePublication()",m.context);
    const n = await mount(options);
    const html = await runInContext("views.products()",n.context);
    expect(html).toContain("买家端验证 · SKU-1");
    expect(html).toContain("买家端验证 · SKU-2");
    expect(n.posts).toEqual([]);
    await runInContext("Promise.all([checkBuyer(false,0),checkBuyer(false,1)])",n.context);
    expect(n.elements["buyer-check"]!.innerHTML).toContain("checkBuyer(true,0)");
    expect(n.elements["buyer-check-1"]!.innerHTML).toContain("checkBuyer(true,1)");
    await runInContext("checkBuyer(true,0)",n.context);
    options.confirm = true;
    await runInContext("checkBuyer(true,1)",n.context);
    expect(n.confirmations[0]).toContain("SKU-1");
    expect(n.confirmations[1]).toContain("SKU-2");
    expect(n.posts.map(p=>p.body)).toEqual([{sku:"SKU-1",confirm_test_inquiry:false},{sku:"SKU-2",confirm_test_inquiry:false},{sku:"SKU-2",confirm_test_inquiry:true}]);
    options.buyerFailed = true;
    await runInContext("checkBuyer(true,0)",n.context);
    expect(n.elements["buyer-check"]!.innerHTML).toContain("请勿重复发送");
    expect(n.elements["buyer-check-1"]!.innerHTML).toContain("已收到任务回执");
  });

  it("刷新后只允许已标记可修正的暂停商品单件重新发布，明确确认且保留单件搜索", async () => {
    const eligible = {sku:"SKU-1",publication_state:"SUSPENDED",republish_required:true,governance_hold:2};
    const options: MountOptions = {scope:"scope",productPages:products,confirm:false,
      commitReceipt:{...RECEIPT,succeeded:1,results:RECEIPT.results.slice(0,1)}};
    const m = await mount(options);
    for (const change of [{publication_state:"WITHDRAWN"},{publication_state:"PAUSED"},{governance_hold:1},{republish_required:false}]) {
      options.published = [{...eligible,...change}];
      expect(await runInContext("views.products()",m.context)).not.toContain("修正后重新发布");
      await runInContext("publishOne(0)",m.context);
    }
    expect(m.confirmations).toEqual([]);
    options.published = [eligible];
    await runInContext("refreshPublicationStatus()",m.context);
    expect(runInContext("publicationAction('SKU-1',0)",m.context)).toContain("修正后重新发布");
    await runInContext("publishOne(0)",m.context);
    expect(m.posts).toEqual([]);
    options.confirm = true;
    await runInContext("publishOne(0)",m.context);
    expect(m.posts.map(p=>p.body)).toEqual([{changes_only:false,selections:[{sku:"SKU-1",category:"陶瓷杯",repair_quarantine:true}]}]);
    expect(m.elements["publication-result"]!.innerHTML).toContain("确认修正并重新发布这 1 件");
    options.published = [{sku:"SKU-1",publication_state:"ACTIVE"}];
    await runInContext("commitPublication()",m.context);
    expect(m.posts.at(-1)).toEqual({path:path+"/buyer-check",body:{sku:"SKU-1",confirm_test_inquiry:false}});
    expect(runInContext("publicationAction('SKU-1',0)",m.context)).not.toContain("修正后重新发布");
    await runInContext("publishProducts()",m.context);
    expect(m.posts.at(-1)?.body).toEqual({changes_only:true,selections:[]});
  });
});

async function startProductEdit(mounted: Awaited<ReturnType<typeof mount>>) {
  const { context, elements } = mounted;
  await runInContext("current = 'products'; views.products()", context);
  await runInContext("editProduct(0)", context);
  const state = runInContext("productEdit", context) as { table: { products: Array<Record<string, unknown>> } };
  const record = state.table.products[0]!;
  const fields = runInContext("productFields", context) as Array<[string, string, string]>;
  for (const [key, , type] of fields) {
    elements[`product-edit-${key}`] ??= el();
    elements[`product-edit-${key}`]!.value = type === "boolean" ? "" : String(record[key] ?? "");
  }
  elements["product-detail-overview"] ??= el(); elements["product-detail-overview"]!.value = "原简介";
  elements["product-detail-capacity"] ??= el(); elements["product-detail-capacity"]!.value = "450 mL";
  return state;
}

describe("商品直接编辑与发布", () => {
  it("未填写库存显示「未知」，明确为 0 显示 0；规格完整展示并转义", async () => {
    const { context } = await mount();
    const html = runInContext(`renderProducts([
      {sku:'A',title:'<商品>',stock:null,public_details:{}},
      {sku:'B',title:'其他',stock:0,price_unit:'件',public_details:{overview:'<简介>'}},
      {sku:'C',title:'有货',stock:5,price_unit:'件'},
      {sku:'D',title:'未填写库存'}
    ],{canPublish:true,known:true,published:{}})`, context) as string;
    expect(html).toContain('<th>库存</th>');
    expect(html.match(/<td>未知<\/td>/g)).toHaveLength(2);
    expect(html.match(/<td>0<\/td>/g)).toHaveLength(1);
    expect(html).toContain('<td>5 件</td>');
    expect(html).toContain('商品简介'); expect(html).toContain('供货说明'); expect(html).toContain('更新时间');
    expect(html).toContain('&lt;简介&gt;'); expect(html).toContain('修改</button>');
    expect(html).toContain('发布商品');
  });
  it("修改打开所有业务字段，平台为配置下拉；取消不发写请求", async () => {
    const m = await mount(); await startProductEdit(m);
    const html = m.elements['view']!.innerHTML;
    expect(html).toContain('<select id="product-edit-trade_platform"');
    expect(html).toContain('<option value="custom">配置的平台</option>');
    expect(html).not.toContain('<input type="platform"');
    expect(html).toContain('id="product-detail-overview"');
    expect(html).toContain('id="product-edit-stock" min="0" step="1"');
    expect(runInContext('delete productEdit.table.products[0].stock; renderProductEditor()', m.context))
      .toContain('id="product-edit-stock" min="0" step="1" value=""');
    await runInContext('cancelProductEdit()', m.context);
    expect(m.posts).toEqual([]); expect(runInContext('productEdit',m.context)).toBeNull();
  });
  it("名称和价格为空阻止保存，库存留空保留未知语义；保存不自动发布", async () => {
    const m = await mount(); await startProductEdit(m);
    for (const key of ['title','price']) {
      const value = m.elements['product-edit-'+key]!.value;
      m.elements['product-edit-'+key]!.value = '';
      await runInContext('saveProduct()',m.context);
      expect(m.posts).toEqual([]);
      expect(m.elements['product-edit-message']!.textContent).toContain('不能为空');
      m.elements['product-edit-'+key]!.value = value;
    }
    const stock = m.elements['product-edit-stock']!;
    stock.value = '';
    Object.assign(stock, { validity: { badInput: true } });
    await runInContext('saveProduct()', m.context);
    expect(m.posts).toEqual([]);
    expect(m.elements['product-edit-message']!.textContent).toContain('库存格式不正确');
    Object.assign(stock, { validity: { badInput: false } });
    m.elements['product-edit-price']!.value = '0';
    await runInContext('saveProduct()',m.context);
    expect(m.posts).toHaveLength(2);
    const body=m.posts[0]!.body;
    expect(body['base_digest']).toBe('sha256:edit-base');
    expect(body['table']).toMatchObject({products:[{sku:'SKU-1',price:0,public_details:{overview:'原简介',capacity:'450 mL'}}]});
    expect((body['table'] as {products:Array<Record<string,unknown>>}).products[0]).not.toHaveProperty('stock');
    expect(m.posts.every(p=>!p.path.includes('publication'))).toBe(true);
    expect(m.elements['view']!.innerHTML).toContain('修改待发布');
  });
  it("保存网络错误沿用原草稿和幂等键重试，不重新创建变更", async () => {
    const m=await mount({saveFailsOnce:true}); await startProductEdit(m);
    await runInContext('saveProduct()',m.context);
    expect(runInContext('productEdit !== null',m.context)).toBe(true);
    expect(m.elements['product-edit-message']!.textContent).toContain('重试原保存');
    await runInContext('saveProduct()',m.context);
    expect(m.posts).toHaveLength(3);
    expect(m.posts[1]).toEqual(m.posts[2]);
    expect(runInContext('productEdit',m.context)).toBeNull();
  });
  it("保存冲突时阻止再次写入，可取消并重读最新商品", async () => {
    const m = await mount({ saveConflictOnce: true }); await startProductEdit(m);
    await runInContext('saveProduct()', m.context);
    expect(m.elements['product-edit-message']!.textContent).toContain('请取消后重新修改');
    expect(m.elements['view']!.innerHTML).toContain('id="product-edit-save" onclick="saveProduct()" disabled');
    expect(m.elements['view']!.innerHTML).not.toContain('onclick="cancelProductEdit()" disabled');
    await runInContext('saveProduct()', m.context);
    expect(m.posts).toHaveLength(2);
    await runInContext('cancelProductEdit()', m.context);
    expect(runInContext('productEdit',m.context)).toBeNull();
  });
  it("平台配置为空时不插入默认平台；停用原平台不可重新选择", async () => {
    const m = await mount({ platforms: [] }); await startProductEdit(m);
    const html = runInContext("productEdit.table.products[0].trade_platform = 'retired'; renderProductEditor()",m.context) as string;
    expect(html).toContain('selected disabled>retired（已停用，请重新选择）');
    expect(html).not.toContain('value="jd"');
    expect(html).not.toContain('value="custom"');
  });
  it("保存回执未知时保留编辑状态，阻止发布", async () => {
    const m=await mount({saveStatus:'unknown'}); await startProductEdit(m);
    await runInContext('saveProduct()',m.context);
    await runInContext('publishProducts()',m.context);
    expect(runInContext('productEdit !== null',m.context)).toBe(true);
    expect(m.posts.every(p=>!p.path.includes('publication'))).toBe(true);
  });
  it("显示冻结预览而不直接发布；只在确认后提交原摘要", async () => {
    const m = await mount({ rows: [row("SKU-1", true, "工具")], missingCategories: ["SKU-HIDDEN"] });
    await runInContext('publishProducts()', m.context);
    expect(m.posts.map((post) => post.body)).toEqual([{changes_only:true,selections:[]}]);
    const preview = m.elements["publication-result"]!.innerHTML;
    expect(preview).toContain("手工陶瓷杯");
    expect(preview).toContain("SKU-HIDDEN");
    expect(preview).toContain("确认发布这批商品");
    expect(preview).not.toContain("https://shop.example");
    expect(preview).not.toContain("private-note");
    // SKU-2 的恶意 handoff_destination_ref 不得出网（marketplaceLink 仅 https + 白名单）。
    expect(preview).not.toContain("javascript:");
    await runInContext('commitPublication()', m.context);
    expect(m.posts).toHaveLength(2);
    expect(m.posts[1]!.body).toEqual({confirm_publication:true,expected_digest:DRAFT.digest});
  });

  it("取消预览不发布；编辑中禁止生成发布草稿", async () => {
    const m = await mount();
    await runInContext('publishProducts()', m.context);
    runInContext('resetPublication()', m.context);
    await runInContext('commitPublication()', m.context);
    expect(m.posts).toHaveLength(1);
    const n = await mount();
    await startProductEdit(n);
    await runInContext('publishProducts()', n.context);
    expect(n.posts).toEqual([]);
  });

  it("分页达到显示上限时明确提示，不把撤回商品算作已发布", async () => {
    const m = await mount({
      productPages: Array.from({ length: 52 }, (_, i) => ({ items: [{ sku: `SKU-${i}`, title: "商品" }], next_cursor: String(i + 1) })),
      published: [{ sku: "SKU-0", publication_state: "WITHDRAWN" }],
    });
    const html = await runInContext('views.products()', m.context) as string;
    expect(html).toContain("此处仅显示前 51 件商品");
    expect(html).toContain("已撤回");
    expect(html).toContain("已发布到Kiwi网关 0 件");
    expect(html).not.toContain('data-sku="SKU-51"');
  });
});
