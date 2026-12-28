// Copyright 2026 harrylabsj
// SPDX-License-Identifier: Apache-2.0

import { McpError } from "../buyer-core/errors.js";
import type { KiwiBuyerService } from "../buyer-core/service.js";
import { tr } from "../i18n.js";

// A number by itself may be a model, SKU or capacity. Strip only price phrases
// and standalone price ranges, leaving e.g. WH-1000XM5 and 24-70mm intact.
const number = String.raw`(?:\d{1,3}(?:,\d{3}){1,3}|\d{1,10})(?:\.\d{1,2})?(?:万|千|k)?`;
const currency = "人民币|RMB|CNY|USD";
const amount = String.raw`(?:(?:[¥￥$€£]|${currency})\s*)?${number}(?:\s*(?:元钱?|块钱?|美元|美金|${currency}))?`;
const pricePhrase = new RegExp(
  [
    String.raw`(?:(预算(?:范围|上限)?|价格(?:区间|范围|上限)?|价位|单价|\bbudget|\bprice)\s*[:：在为是]?\s*(?:大?约\s*)?)?`,
    String.raw`(?:(不超过|不高于|不低于|不超|低于|高于|最多|至多|[<>≤≥]=?|\bunder|\bup to|\bbelow)\s*)?`,
    String.raw`(?<![\w.-])(${amount})(?:\s*(?:[-~～—–至到]|to)\s*(${amount}))?`,
    String.raw`(?:\s*(以内|以下|以上|左右|上下|之内|之间|内(?!存)|(?:预算|价位)(?=$|的|[,，。；;])))?(?![\w.-])(?:\s*的)?`,
  ].join(""),
  "giu",
);

// Without a currency or budget marker, be conservative about sizes, years and technical ranges.
function barePriceRange(low: string, high: string, rest: string): boolean {
  if (/^\s*(?:[a-z]+\b|毫米|厘米|英寸|公斤|千克|伏|瓦|码|岁|年)/iu.test(rest)) return false;
  const year = /^(?:19|20)\d{2}$/;
  if (year.test(low) && year.test(high)) return false;
  return (/^\d{2,}/.test(low) && /^\d{3,}/.test(high)) || /[k千万]$/i.test(high);
}

function productTerm(raw: string): string {
  const term = raw.trim().replace(/\s+/gu, " ");
  const cleaned = term.replace(pricePhrase, (match, label, limit, low, high, bound, offset) => {
    if (label || limit || bound || /[¥￥$€£元块]|人民币|美金|RMB|CNY|USD/i.test(match)) return " ";
    return high && barePriceRange(low, high, term.slice(offset + match.length)) ? " " : match;
  });
  if (cleaned === term) return term;
  return cleaned
    .replace(/\(\s*\)|（\s*）|[,，；;、。]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Only the read-only discovery tool may broaden a query. RFQ intent stays untouched. */
export async function searchProducts(
  service: KiwiBuyerService,
  rawQuery: string,
  rawCategory?: string,
) {
  const query = productTerm(rawQuery);
  const category = productTerm(rawCategory ?? "") || undefined;
  if (query) {
    const result = await service.search({ query, category });
    if (
      !category ||
      category === query ||
      result.network_search.status !== "completed" ||
      result.network_search.result_state !== "no_match"
    ) {
      return result;
    }
  }
  if (!category) {
    throw new McpError(
      "invalid_params",
      tr("Provide a product name or category.", "请提供商品名、型号或品类。"),
    );
  }

  // Search the category as text: the caller's wording need not equal a catalog taxonomy ID.
  const fallback = await service.search({ query: category });
  const notes = [
    ...fallback.network_search.notes,
    tr(
      "Searched by category. Verify the model and price separately.",
      "已按品类检索，候选的型号和价格需另行核对。",
    ),
  ];
  return {
    ...fallback,
    note: notes.join("；"),
    network_search: { ...fallback.network_search, notes },
  };
}
