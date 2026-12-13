// Offline trial only. Read from stdin so product data never becomes a command-line argument.
import { pathToFileURL } from "node:url";
import { realpathSync, lstatSync, mkdirSync, writeFileSync, readFileSync, unlinkSync, readdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

function field(value, limit) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
    /^[=+@-]/.test(value.trim())
  ) {
    throw new Error(`请使用不超过 ${limit} 字的单行文本，不含表格公式。`);
  }
  return value.trim();
}
function trialQuantity(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
    throw new Error("试算数量必须是 1 至 1000000 的整数。");
  }
  return value;
}
export function tryProduct(input) {
  if (
    !input ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).some(
      (k) => !["title", "price", "unit", "quantity", "category", "currency", "shop"].includes(k),
    )
  ) {
    throw new Error("仅接受店名、商品名称、单价、币种、单位、类目和试算数量，不传成本或凭据。");
  }
  const title = field(input.title, 120);
  const unit = input.unit === undefined ? "" : field(input.unit, 24);
  const category = input.category === undefined ? "" : field(input.category, 120);
  const currency = input.currency ?? "CNY";
  const qty = trialQuantity(input.quantity === undefined ? 100 : input.quantity);
  if (currency !== "CNY") throw new Error("这项试算按人民币计算，请先核实币种。");
  if (
    !["number", "string"].includes(typeof input.price) ||
    !/^\d{1,11}(\.\d{1,2})?$/.test(String(input.price))
  ) {
    throw new Error("需要准确的单价，最多两位小数。");
  }
  const [whole, fraction = ""] = String(input.price).split(".");
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  const money = (n) => String(n / 100n) + "." + String(n % 100n).padStart(2, "0");
  const record = { 商品名: title, 单价: money(cents) };
  if (input.currency) record.币种 = currency;
  if (unit) record.单位 = unit;
  if (category) record.类目 = category;
  const assumptions = [!input.currency && "人民币", !unit && "每件"].filter(Boolean);
  return {
    ...(input.shop === undefined ? {} : { shop: field(input.shop, 80) }),
    simulated: true,
    published: false,
    quantity: qty,
    question: "我想买 " + qty + (unit || " 件") + title + "，多少钱？今天能发货吗？",
    reply: "商品合计 " + money(cents * BigInt(qty)) + " 元，运费、库存和交期需要向店主核实。",
    note:
      "仅试算，未公开，未对外报价。" +
      (assumptions.length ? "暂按" + assumptions.join("、") + "计算，请核实。" : ""),
    paste: Object.keys(record).join("\t") + "\n" + Object.values(record).join("\t"),
  };
}

// The launcher is private local data. Only the owner gesture releases a single
// untrusted preview to the exact application. Never put the price in a URL.
export function makeLauncher(origin, preview, now = Date.now()) {
  if (typeof origin !== "string" ||
      !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(origin)) {
    throw new Error("请先核对原应用的 HTTPS 地址，不含路径、分享码或凭据。");
  }
  const quantity = preview.quantity === undefined ? undefined : trialQuantity(preview.quantity);
  const packet = JSON.stringify({
    type: "kiwi-trial", id: randomUUID(), paste: preview.paste, shop: preview.shop || "",
    quantity, expires: now + 3600000,
  }).replace(/</g, "\\u003c");
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>核对店铺和试算商品</title>' +
    '<style>body{max-width:40em;margin:9vh auto;padding:1rem;font:17px/1.65 system-ui;color:#153b35}button{background:#086957;color:white;border:0;border-radius:.6em;padding:.9em;font:inherit}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>' +
    '<h1>核对店铺和试算商品</h1><p>请确认这是你的应用，再将下面的草稿交给工作台。</p><strong>' +
    origin + '</strong>' +
    (quantity === undefined ? '' : '<p>试算数量：' + quantity + '。若手动粘贴或使用旧版，请在工作台单独核对数量。</p>') +
    '<pre id="review"></pre><button id="open">带到本店工作台</button>' +
    '<p id="state" role="status">资料仅供核对。请在工作台另行确认保存和发布。此页含私有售价，请勿转发。</p>' +
    '<script>const packet=' + packet + ',originUrl=' + JSON.stringify(origin) + ';' +
    'const statusBox=document.getElementById("state");let child=null;' +
    'document.getElementById("review").textContent=packet.shop+"\\n"+packet.paste;' +
    'document.getElementById("open").onclick=()=>{' +
    'if(Date.now()>=packet.expires){statusBox.textContent="入口已过期。请用原草稿重新生成。";return;}' +
    'child=window.open(originUrl+"/merchant/#kiwi-trial="+packet.id,"_blank");' +
    'statusBox.textContent=child?"请在新窗口完成店主登录，并保留本页。若浏览器隔离了窗口，可粘贴上方两行到原店。":"请允许本页打开本店工作台。";};' +
    'addEventListener("message",e=>{if(!child||e.source!==child||e.origin!==originUrl||e.data?.id!==packet.id||Date.now()>=packet.expires)return;' +
    'if(e.data.type==="kiwi-trial-ready")child.postMessage(packet,originUrl);' +
    'if(e.data.type==="kiwi-trial-view"){child=null;statusBox.textContent="工作台已接收草稿，请在本店核对。";}});</script></html>';
}

function privateDraft(action, input) {
  const dir = join(homedir(), ".kiwi-workbuddy-trials");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safe = (file, directory = false) => {
    const stat = lstatSync(file);
    if (!(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
        (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw new Error("请使用本人私有的草稿目录。");
    }
    return stat;
  };
  safe(dir, true);
  for (const name of readdirSync(dir)) {
    if (!/^[a-f0-9-]{36}\.(json|html)$/.test(name)) continue;
    const file = join(dir, name);
    if (Date.now() - safe(file).mtimeMs > (name.endsWith(".html") ? 1 : 24 * 7) * 3600000) unlinkSync(file);
  }
  if (action === "--list") {
    const drafts = readdirSync(dir).filter(name => /^[a-f0-9-]{36}\.json$/.test(name)).map(name => ({
      draft_id: name.slice(0, -5), saved_at: safe(join(dir, name)).mtime.toISOString(),
    }));
    return { drafts: drafts.sort((a, b) => b.saved_at.localeCompare(a.saved_at)) };
  }
  const id = action === "--save" ? randomUUID() : input?.draft_id;
  if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) throw new Error("请指定原草稿编号。");
  const file = join(dir, id + ".json");
  if (action === "--save") {
    const result = tryProduct(input);
    writeFileSync(file, JSON.stringify({ ...input, quantity: result.quantity }), { flag: "wx", mode: 0o600 });
    return { ...result, draft_id: id };
  }
  if (action === "--forget") {
    for (const name of [file, join(dir, id + ".html")]) {
      try { safe(name); unlinkSync(name); } catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    return { removed: true };
  }
  if (!["--resume", "--handoff"].includes(action)) throw new Error("请核对草稿操作。");
  if (safe(file).size > 16384) throw new Error("草稿过大。");
  const preview = tryProduct(JSON.parse(readFileSync(file, "utf8")));
  if (action === "--resume") return { ...preview, draft_id: id };
  if (Object.keys(input).some(k => !["origin","draft_id"].includes(k))) throw new Error("仅需实例来源和草稿编号。");
  const page = makeLauncher(input.origin, preview);
  const target = join(dir, id + ".html");
  try { safe(target); unlinkSync(target); } catch (e) { if (e.code !== "ENOENT") throw e; }
  writeFileSync(target, page, { flag: "wx", mode: 0o600 });
  return { launcher: target, origin: input.origin, expires_in: 3600, published: false };
}

function isEntryPoint() {
  if (typeof import.meta.main === "boolean") return import.meta.main;
  try {
    return (
      Boolean(process.argv[1]) &&
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
    );
  } catch {
    return false;
  }
}
if (isEntryPoint()) {
  try {
    process.stdin.setEncoding("utf8");
    let raw = "";
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (raw.length > 4096) throw new Error("请输入一件商品。");
    }
    const action = process.argv[2];
    const input = action === "--list" ? {} : JSON.parse(raw);
    console.log(JSON.stringify(action ? privateDraft(action, input) : tryProduct(input)));
  } catch (error) {
    console.error(error instanceof SyntaxError ? "请检查商品 JSON 格式。" :
      error.code ? "无法读取私有草稿，请核对编号、权限和有效期。" : error.message);
    process.exitCode = 1;
  }
}
