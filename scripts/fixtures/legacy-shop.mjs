// Disposable local shop shared by both historical runtime rehearsals.
import { writeFileSync } from "node:fs";

export function prepareLegacyShop({ profile, productFile, owner, actor, merchant, catalog }) {
  const now = () => new Date().toISOString();
  writeFileSync(
    profile,
    [
      "runtime_version: 0.6.0",
      "protocol_version: shopping.negotiation/0.1",
      "agent_id: " + actor,
      "role: merchant",
      "owner_id: " + owner,
      "name: 本地演练",
      "commerce:",
      "  base_url: " + catalog,
      "  token_env: KIWI_TEST_COMMERCE_TOKEN",
      "  backend: local_marketplace",
      "  allow_demo_price_fallback: false",
      "model:",
      "  provider: fake",
      "  model: fake-merchant-model",
      "runtime:",
      "  mode: once",
      "  poll_interval_seconds: 5",
      "  turn_timeout_seconds: 90",
      "  max_model_steps: 4",
      "  max_retries: 2",
      "merchant_policy:",
      "  min_unit_price_private: 1",
      "  max_auto_discount_percent: 5",
      "  inventory_source: marketplace",
      "  quote_ttl_seconds: 300",
      "  auto_negotiate: true",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const initial = {
    schema_version: "0.1.2",
    runtime_owner_id: owner,
    merchant_id: merchant,
    source: "merchant_upload",
    generated_at: now(),
    products: [1, 2].map((i) => ({
      sku: "SKU-" + i,
      title: "演练商品" + i,
      unit: "件",
      price: 12.75 * i,
      currency: "CNY",
      stock: i * 8,
      status: "active",
      updated_at: now(),
      valid_until: new Date(Date.now() + 86400000).toISOString(),
    })),
  };
  writeFileSync(productFile, JSON.stringify(initial), { mode: 0o600 });
  return initial;
}
