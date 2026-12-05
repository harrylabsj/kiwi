export const ACCEPTANCE_SCHEMA = "kiwi.release-acceptance/2";

export const PRODUCTION_FIXTURE = {
  catalog: "https://catalog.kiwi.harrylabsj.com",
  merchantId: "mkt_veyquo_A0UPvj7XuYk",
  sku: "VQ-001",
  marker: "【测试，请勿履约】",
};

export const ACCEPTANCE_STAGES = [
  "search", "catalog_card", "quote", "negotiation", "preaccept",
  "agreement_terms", "agreement", "handoff",
];
