import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildStoredZip, columnName, singleSheetXlsx, xmlEscape } from "../../fs/office-xml.js";
import type { Comparison } from "./cases.js";
import type { Basis } from "./requirements.js";

type Row = Comparison["data"]["rows"][number];
type Snapshot = Pick<Comparison, "id" | "revision" | "evaluated_at" | "case_id" | "case_revision" | "data">;
type MoneyLine = NonNullable<Row["terms"]["goods"]>;
const pending = "待确认";
const currency = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" });
const money = (minor: number) => currency.format(minor / 100);
const sources = { KNP_OFFER: "Kiwi 商家报价", SUPPLIER_QUOTE: "已核验供应商报价", CHECKOUT_SNAPSHOT: "结算页快照",
  PAGE_REFERENCE: "网页参考价", IMPORTED_REFERENCE: "用户提供材料" };

export function compareChanges(before: Snapshot, after: Snapshot) {
  const oldRows = new Map(before.data.rows.map(row => [row.source_id, row]));
  const changes = after.data.rows.flatMap(row => {
    const old = oldRows.get(row.source_id);
    oldRows.delete(row.source_id);
    if (old?.offer_digest === row.offer_digest && old?.terms?.landed_minor === row.terms?.landed_minor) return [];
    return [{ supplier: row.supplier, source_id: row.source_id, before_minor: old?.terms?.landed_minor ?? null,
      after_minor: row.terms?.landed_minor ?? null, change: old ? "updated" : "added" }];
  });
  for (const old of oldRows.values()) changes.push({ supplier: old.supplier, source_id: old.source_id,
    before_minor: old.terms?.landed_minor ?? null, after_minor: null, change: "removed" });
  return { previous_revision: before.revision, changes,
    previous_lowest: before.data.price_summary?.lowest.map(row => row.supplier) ?? [],
    current_lowest: after.data.price_summary?.lowest.map(row => row.supplier) ?? [] };
}

export type PriceChanges = ReturnType<typeof compareChanges>;
function summaryText(snapshot: Snapshot) {
  const price = snapshot.data.price_summary;
  if (!price) {
    const prior = snapshot.data.rows.find(row => row.source_id === snapshot.data.recommendation);
    return prior ? "该版本正式推荐 " + prior.supplier : "现有材料不足以比较最低到货价，请补齐报价或费用条件。";
  }
  const prefix = price.basis === "confirmed" ? "正式可比方案" : "按已提供材料试算";
  const parties = price.lowest.map(entry => entry.supplier).join("、");
  const gap = price.difference_minor === null || price.lowest.length > 1 ? "" : "，较次低方案少 " + money(price.difference_minor);
  return prefix + "，" + parties + (price.lowest.length > 1 ? "并列最低" : "价格最低") +
    "，含税到货 " + money(price.lowest[0]!.amount_minor) + gap + "。";
}

function lineText(line: MoneyLine, freight = false) {
  const tax = line.tax === "gross" ? "含税" : line.tax === "net" ? "未税" : "税额待确认";
  if (line.included) return "已含于报价";
  return (line.amount_minor === null ? pending : money(line.amount_minor)) + (line.scope === "order" ? "/整单" : "/单位") + " " + tax + (freight && line.included == null ? "（是否另收待确认）" : "");
}

function fieldLabel(field: string) {
  const labels: Record<string, string> = { all_required_fees: "税运和必付费用是否齐全", goods: "商品价", costs: "费用口径",
    quantity_unit: "数量与单位", quantity_applicability: "报价数量适用性", available_quantity: "可供数量", arrival_deadline: "到货时间",
    delivery_destination: "收货地区", item_matching: "规格型号", freshness: "有效期", formal_valid_until: "正式报价有效期",
    model: "型号", specification: "规格", quantity: "采购数量", unit: "单位", destination: "收货地区", delivery_before: "期望到货日" };
  return labels[field] ?? field.replace(/^tax_or_amount:/, "税费待核对 ").replace(/^requirement:/, "需求条款 ").replace(/^inclusion:/, "费用是否已含 ");
}

function xml(value: string) {
  return xmlEscape(Array.from(value).filter(character => {
    const c = character.codePointAt(0)!;
    return c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd) || c >= 0x10000;
  }).join(""));
}
function compact(value: string, limit: number) {
  const normalized = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : normalized;
}

function workbook(grid: (string | number)[][]) {
  const widths = [23, 22, 26, 12, 12, 25, 28, 18, 18, 27, 21, 23, 36, 33, 28, 36, 36, 18];
  const cols = widths.map((width, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + width + '" customWidth="1"/>').join("");
  const body = grid.map((row, i) => '<row r="' + (i + 1) + '">' + row.map((value, j) => {
    const pos = columnName(j) + (i + 1);
    return typeof value === "number" ? '<c r="' + pos + '"><v>' + value + '</v></c>' :
      '<c r="' + pos + '" t="inlineStr"><is><t xml:space="preserve">' + xml(value) + '</t></is></c>';
  }).join("") + '</row>').join("");
  return singleSheetXlsx("含税到货比价", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>' +
    cols + '</cols><sheetData>' + body + '</sheetData></worksheet>');
}

function brief(paragraphs: { text: string; size: number; bold?: boolean }[]) {
  const body = paragraphs.map(({ text, size, bold }) => '<w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="宋体"/>' +
    (bold ? "<w:b/>" : "") + '<w:sz w:val="' + size + '"/></w:rPr><w:t xml:space="preserve">' + xml(text) + '</w:t></w:r></w:p>').join("");
  return buildStoredZip([
    { name: "[Content_Types].xml", content: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: "_rels/.rels", content: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: "word/document.xml", content: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:bottom="1134" w:left="1300" w:right="1300"/></w:sectPr></w:body></w:document>' },
  ]);
}

export function exportComparison(root: string, snapshot: Snapshot, basis: Basis, options: {
  sample?: boolean; history?: boolean; changes?: PriceChanges;
}) {
  const { sample, history, changes } = options;
  const label = sample ? "演示样例" : history ? "历史快照，请复核" : "内部报审草稿";
  const conclusion = summaryText(snapshot);
  const headers = ["供应商", "来源类别", "规格型号", "数量", "单位", "商品报价及税口径", "整单或单位运费", "正式含税到货价（元）",
    "材料试算到货价（元）", "交期", "开票条件", "报价版本", "原件出处", "原件位置", "采集时间", "有效期或复核时间", "待确认条件", "比选状态"];
  const grid: (string | number)[][] = [headers];
  for (const row of snapshot.data.rows) {
    const terms = row.terms;
    const reference = row.group === "REFERENCE";
    const amount = terms?.landed_minor ?? row.cash_total_minor;
    grid.push([row.supplier, sources[row.price_kind], terms?.model ?? row.variant, terms?.quantity ?? basis.quantity ?? pending,
      terms?.unit ?? basis.unit ?? pending, terms?.goods ? lineText(terms.goods) : "未单列", terms?.freight.length ? terms.freight.map(line => lineText(line, true)).join("、") : terms?.fees_complete ? "未单列" : pending,
      !reference && row.cash_total_minor !== null ? row.cash_total_minor / 100 : pending,
      reference && amount != null ? amount / 100 : pending, terms?.arrival ?? pending, terms?.invoice ?? pending,
      row.offer_digest, row.evidence.reference, row.evidence.location ?? "", row.evidence.captured_at, row.evidence.valid_until ?? row.evidence.freshness_due_at ?? pending,
      row.missing.map(fieldLabel).join("、"), { CONFIRMED: "已核验可比", INCOMPLETE: "正式报价有缺项", REFERENCE: "参考材料" }[row.group] ?? row.group]);
  }
  grid.push([], ["材料类型", label], ["采购基准", basis.description], ["事项与比选", snapshot.case_id, snapshot.id, snapshot.revision],
    ["生成基准时间", snapshot.evaluated_at], ["结论", conclusion], ["需求待补", snapshot.data.requirements.map(fieldLabel).join("、")]);
  const pendingItems = [...new Set([...snapshot.data.requirements, ...snapshot.data.rows.flatMap(row => row.missing)].map(fieldLabel))];
  const paragraphs = [{ text: (sample ? "演示样例 · " : "") + "采购报审建议", size: 36, bold: true },
    { text: label + "  ·  v" + snapshot.revision + "  ·  " + snapshot.evaluated_at, size: 19 },
    { text: "采购需求", size: 24, bold: true }, { text: compact([basis.description, [basis.quantity, basis.unit].filter(Boolean).join(""),
      basis.destination, basis.delivery_before].filter(Boolean).join("  ·  "), 120), size: 22 },
    { text: "比价结论", size: 24, bold: true }, { text: compact(conclusion, 165), size: 23, bold: true }];
  if (changes) {
    const old = changes.previous_lowest.join("、") || "待确认", current = changes.current_lowest.join("、") || "待确认";
    const shift = "v" + changes.previous_revision + " → v" + snapshot.revision + "，最低方 " + old + " → " + current;
    grid.push(["版本变化", shift], ["变更供应商", "上一版到货价（元）", "本版到货价（元）", "金额变化（元）"]);
    for (const row of changes.changes) grid.push([row.supplier, row.before_minor == null ? pending : row.before_minor / 100,
      row.after_minor == null ? pending : row.after_minor / 100, row.after_minor == null || row.before_minor == null ? pending : (row.after_minor - row.before_minor) / 100]);
    paragraphs.push({ text: compact(shift, 90), size: 21 });
  }
  paragraphs.push({ text: "证据和待确认条件", size: 24, bold: true });
  for (const row of snapshot.data.rows.slice(0, 3)) {
    const amount = row.terms?.landed_minor ?? row.cash_total_minor;
    paragraphs.push({ text: compact(row.supplier + "  ·  " + (amount == null ? pending : money(amount)) + "  ·  " +
      row.evidence.reference + (row.evidence.location ? " / " + row.evidence.location : ""), 90), size: 20 });
  }
  paragraphs.push({ text: compact("待核对 " + (pendingItems.join("、") || "无已知缺项") + "。完整来源和各项费用见随附 Excel。", 125), size: 20 });
  const files = { xlsx: workbook(grid), docx: brief(paragraphs) };
  const digest = createHash("sha256").update(files.xlsx).update(files.docx).digest("hex").slice(0, 24);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = join(root, digest);
  const names = { xlsx: (sample ? "样例_" : "") + "含税到货比价表_v" + snapshot.revision + ".xlsx",
    docx: (sample ? "样例_" : "") + "一页采购报审建议_v" + snapshot.revision + ".docx" };
  if (!existsSync(target)) {
    const stage = mkdtempSync(join(root, ".draft-"));
    try {
      for (const kind of ["xlsx", "docx"] as const) writeFileSync(join(stage, names[kind]), files[kind], { mode: 0o600 });
      try { renameSync(stage, target); } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes((error as { code?: string }).code ?? "")) throw error;
      }
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  return { xlsx_path: join(target, names.xlsx), brief_path: join(target, names.docx), label, conclusion };
}
