import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
const helper = new URL("../kiwi-merchant-buddy/skills/candidate-archives/kiwi-product-import/0.3.3/scripts/first-product.mjs", import.meta.url);
const { makeLauncher, tryProduct } = await import(helper);

const origin = "https://verified.app.workbuddy.host";
const product = { title: "中性笔", price: "2.50", unit: "支", shop: "文具店" };
const paste = "商品名\t单价\t单位\n中性笔\t2.50\t支";

test("试算按分计算，不把未知库存写成零", () => {
  const trial = tryProduct({ title: "纸箱", quantity: 3, price: "0.29" });
  assert.match(trial.reply, /0\.87 元/);
  assert.match(trial.note, /暂按人民币、每件/);
  assert.equal(trial.paste, "商品名\t单价\n纸箱\t0.29");
  assert.equal(trial.simulated, true);
  assert.equal(trial.published, false);
});

test("试算数量省略默认 100；明确传值只能是 1 至 1000000 的整数", () => {
  assert.equal(tryProduct(product).quantity, 100);
  for (const quantity of [null, false, "12", [12], 0, -1, 1.5, 1_000_001, NaN, Infinity]) {
    assert.throws(() => tryProduct({ ...product, quantity }), /试算数量/);
    assert.throws(() => makeLauncher(origin, { paste, quantity }), /试算数量/);
  }
});

function openLauncher(html) {
  const elements = { state: {}, review: {}, open: {} };
  const sent = [];
  const child = { postMessage: (packet, target) => sent.push({ packet, target }) };
  let link, receive, now = Date.now();
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)];
  assert.equal(scripts.length, 1, "交接页应只包含一个内联脚本");
  runInNewContext(scripts[0][1], {
    document: { getElementById: (key) => elements[key] },
    window: { open: (url) => { link = new URL(url); return child; } },
    addEventListener: (_, handler) => { receive = handler; },
    Date: { now: () => now },
  });
  elements.open.onclick();
  assert.equal(link.origin, origin);
  assert.equal(link.pathname, "/merchant/");
  assert.equal(link.search, "");
  assert.match(link.hash, /^#kiwi-trial=[a-f0-9-]{36}$/);
  const id = link.hash.split("=")[1];
  const ready = { source: child, origin, data: { type: "kiwi-trial-ready", id } };
  return { receive, ready, sent, expire: (time) => { now = time; } };
}

test("私有草稿恢复和交接保留试算数量，不改变手动粘贴的商品表", (t) => {
  const home = mkdtempSync(join(tmpdir(), "kiwi-trial-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (action, input) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(helper), action], {
    encoding: "utf8", input: JSON.stringify(input), env: { ...process.env, HOME: home, USERPROFILE: home },
  }));
  for (const [quantity, total] of [[1, "2.50"], [12, "30.00"], [1_000_000, "2500000.00"]]) {
    const saved = run("--save", { ...product, quantity });
    const ref = { draft_id: saved.draft_id };
    assert.equal(saved.quantity, quantity);
    assert.ok(saved.reply.startsWith(`商品合计 ${total} 元`));
    assert.equal(saved.paste, paste);
    assert.deepEqual(run("--resume", ref), saved);
    const { launcher } = run("--handoff", { ...ref, origin });
    const html = readFileSync(launcher, "utf8");
    assert.ok(html.includes(`试算数量：${quantity}。`));
    const { receive, ready, sent } = openLauncher(html);
    receive({ ...ready, source: {} });
    receive({ ...ready, origin: "https://other.app.workbuddy.host" });
    receive({ ...ready, data: { ...ready.data, id: "other" } });
    assert.equal(sent.length, 0);
    receive(ready);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].target, origin);
    assert.equal(sent[0].packet.quantity, quantity);
    assert.equal(sent[0].packet.paste, paste);
    assert.equal(sent[0].packet.shop, product.shop);
    receive({ ...ready, data: { ...ready.data, type: "kiwi-trial-view" } });
    receive(ready);
    assert.equal(sent.length, 1);
  }
});

test("交接页测试识别大小写混合的脚本标签，拒绝多个脚本", () => {
  const html = makeLauncher(origin, { paste }).replace("<script>", "<SCRIPT>").replace("</script>", "</Script\t\n bar>");
  const launcher = openLauncher(html);
  launcher.receive(launcher.ready);
  assert.equal(launcher.sent[0].packet.paste, paste);
  assert.throws(() => openLauncher(html + "<script></script>"), /只包含一个内联脚本/);
});

test("旧预览不冒填数量；入口到期后不交接", () => {
  const now = Date.now();
  const legacy = openLauncher(makeLauncher(origin, { paste }, now));
  legacy.receive(legacy.ready);
  assert.equal(Object.hasOwn(legacy.sent[0].packet, "quantity"), false);
  const expired = openLauncher(makeLauncher(origin, tryProduct(product), now));
  expired.expire(now + 3_600_000);
  expired.receive(expired.ready);
  assert.deepEqual(expired.sent, []);
});

test("新品试算与导入一致，120 字可用，121 字不生成草稿", () => {
  const title = "商品".repeat(60);
  assert.equal(tryProduct({ title, price: 1 }).paste, `商品名\t单价\n${title}\t1.00`);
  assert.throws(() => tryProduct({ title: `${title}甲`, price: 1 }), /120/);
});

test("不接收额外字段、公式、含糊币种或需要舍入的输入", () => {
  for (const item of [
    { title: "=1+1" },
    { cost: "10" },
    { password: "secret" },
    { currency: "USD" },
    { price: "1.234" },
    { price: -1 },
    { quantity: 0 },
    { unit: "支\n元" },
  ]) {
    assert.throws(() => tryProduct({ title: "笔", price: 1, ...item }));
  }
});
