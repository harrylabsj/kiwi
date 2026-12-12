// Offline trial only. Read from stdin so product data never becomes a command-line argument.
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

function field(value, limit) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > limit ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) ||
    /^[=+@-]/.test(value.trim())
  ) {
    throw new Error("请使用单行商品名、单位和类目，不含表格公式。");
  }
  return value.trim();
}
export function tryProduct(input) {
  if (
    !input ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Object.keys(input).some(
      (k) => !["title", "price", "unit", "quantity", "category", "currency"].includes(k),
    )
  ) {
    throw new Error("仅接受商品名称、单价、币种、单位、类目和试算数量，不传成本或凭据。");
  }
  const title = field(input.title, 140);
  const unit = input.unit === undefined ? "" : field(input.unit, 24);
  const category = input.category === undefined ? "" : field(input.category, 120);
  const currency = input.currency ?? "CNY";
  const qty = input.quantity ?? 100;
  if (currency !== "CNY") throw new Error("这项试算按人民币计算，请先核实币种。");
  if (!Number.isSafeInteger(qty) || qty < 1 || qty > 1000000) throw new Error("请核对采购数量。");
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
    simulated: true,
    published: false,
    question: "我想买 " + qty + (unit || " 件") + title + "，多少钱？今天能发货吗？",
    reply: "商品合计 " + money(cents * BigInt(qty)) + " 元，运费、库存和交期需要向店主核实。",
    note:
      "仅试算，未公开，未对外报价。" +
      (assumptions.length ? "暂按" + assumptions.join("、") + "计算，请核实。" : ""),
    paste: Object.keys(record).join("\t") + "\n" + Object.values(record).join("\t"),
  };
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
    console.log(JSON.stringify(tryProduct(JSON.parse(raw))));
  } catch (error) {
    console.error(error instanceof SyntaxError ? "请检查商品 JSON 格式。" : error.message);
    process.exitCode = 1;
  }
}
