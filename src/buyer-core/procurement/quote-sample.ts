import { compareChanges } from "./comparison-delivery.js";
import { compareQuotes } from "./quote-comparison.js";
import { observe, sourceVersion } from "./source-observation.js";
import type { Basis } from "./requirements.js";

// A repeatable offline example. It never creates a purchase case or sends an RFQ.
export function paperQuoteSample(freightMinor = 8_000) {
  const at = "2026-01-01T00:00:00Z";
  const basis: Basis = { buyer_item_key: "sample-paper", description: "演示样例 · A4 80g 复印纸，五包装",
    selection_mode: "exact_item", model: "A4-80g-5", quantity: 20, unit: "箱", requirements: [] };
  function snapshot(shipping: number, revision: number) {
    const quotes: [string, number, number][] = [["甲供应商", 11_500, shipping], ["乙供应商", 11_800, 0]];
    const observations = quotes.map(([name, unitPrice, freight], index) => {
      const source = sourceVersion({ id: index ? "paper-b" : "paper-a", name, channel: "ecommerce",
        variant: basis.model!, price_kind: "IMPORTED_REFERENCE", basis_digest: "sample",
        evidence: { reference: "演示报价单 · " + name, captured_at: at, location: "纸品第 1 行" },
        product: { model: basis.model, stock_quantity: 20, values: { invoice: "普通发票（样例）" } },
        costs: { currency: "CNY", mode: "components", complete: true, quantity: 20, unit: "箱",
          goods: { id: "goods", kind: "goods", scope: "per_unit", amount_minor: unitPrice, tax: "gross" },
          charges: [{ id: "freight", kind: "freight", scope: "order", amount_minor: freight, tax: "gross", included: index === 1 }] } });
      return observe(source, undefined, at);
    });
    return { id: "sample-paper", revision, case_id: "sample-only", case_revision: revision, evaluated_at: at,
      data: compareQuotes(basis, observations) };
  }
  const original = snapshot(8_000, 1);
  const current = freightMinor === 8_000 ? original : snapshot(freightMinor, 2);
  return { sample: true as const, basis, snapshot: current,
    ...(current === original ? {} : { changes: compareChanges(original, current) }) };
}
