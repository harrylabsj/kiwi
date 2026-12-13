import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFileProductSource } from "../../dist/cloud/product-source.js";
import { createMerchantHandler } from "../../dist/a2a/server/merchant-handler.js";
import { finalizeEnvelope } from "../../dist/negotiation/domain/envelope.js";
import { LedgerStore } from "../../dist/negotiation/ledger/index.js";

export async function verifyInventory({
  root,
  state,
  table,
  args,
  env,
  counts,
  stop,
  start,
  verifyBuyer,
}) {
  const file = join(state, "products.json"),
    original = readFileSync(file),
    baseline = counts();
  const row = table.products[0],
    { sku, unit } = row,
    merchantId = table.runtime_owner_id;
  const quantity = 4;
  const source = createFileProductSource({ file, merchantId });
  const now = () => new Date().toISOString();
  async function inspect(success = true) {
    const child = spawn(process.execPath, [...args, "inventory"], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 30000,
    });
    const done = once(child, "close");
    child.stdin.end(JSON.stringify({ sku, quantity }));
    let raw = "";
    for await (const part of child.stdout) raw += part;
    assert.doesNotMatch(
      raw,
      /price|supply_note|bound_|sha256|access_token|merchant_id|private-local|catalog_id|floor|share_code|file:\/\//,
    );
    const result = JSON.parse(raw);
    assert.equal((await done)[0], success ? 0 : 2, result.code);
    if (!success) {
      assert.ok(["unverified", "blocked"].includes(result.status));
      assert.equal(result.recorded_stock, undefined);
      return;
    }
    assert.equal(result.status, "verified");
    assert.equal(result.sku, sku);
    assert.equal(result.quantity, quantity);
    assert.equal(result.source, "file-product-table");
    assert.equal(result.source_declaration, "matches");
    assert.equal(result.unit, unit);
    return result;
  }
  async function ask(id) {
    const handler = createMerchantHandler({
      productSource: source.source,
      ledger: new LedgerStore({ dir: join(root, "stock-ledger-" + id), now }),
      sender: "merchant:" + merchantId,
      counterparty: "buyer:*",
      now,
      merchantPolicy: () => ({ inventory_source: "marketplace" }),
    });
    const envelope = finalizeEnvelope({
      capability: "com.harrylabsj.kiwi.shopping.negotiation",
      protocol_version: "1.0",
      negotiation_id: "neg_stock_" + id,
      exchange_id: "ex_inventory_" + id,
      message_id: "msg_inventory_" + id,
      actor: "buyer",
      action: "rfq",
      created_at: now(),
      payload: { items: [{ sku, quantity: { value: quantity, unit } }] },
    });
    const result = await handler.handle({
      envelope,
      message: { role: "user", parts: [], messageId: envelope.message_id },
      taskId: "task_stock_" + id,
      senderIdentity: "buyer:local-fixture",
    });
    if (result.kind === "declined") {
      assert.equal(result.reasonCode, "temporarily_unavailable");
      assert.doesNotMatch(JSON.stringify(result), /amount_minor/);
      return "declined";
    }
    const offer = result.message?.parts[0]?.data.knp_envelope;
    assert.equal(offer?.payload?.terms?.items[0].unit_price.amount_minor, 2990);
    return offer.public_message?.includes("needs_confirmation") ? "needs_confirmation" : "priced";
  }
  const cases = [];
  let unanswered = 0;
  try {
    for (const [name, patch, comparison, expected] of [
      ["unknown", { stock: undefined }, "unknown", "needs_confirmation"],
      ["zero", { stock: 0 }, "empty", "declined"],
      ["short", { stock: 3 }, "below_requested", "declined"],
      ["equal", { stock: 4 }, "covers_requested", "priced"],
      ["paused", { stock: 8, status: "paused" }, "inactive", "declined"],
      [
        "expired",
        { stock: 8, valid_until: new Date(Date.now() - 60000).toISOString() },
        "inactive",
        "declined",
      ],
    ]) {
      const current = {
        ...row,
        ...patch,
        updated_at: new Date(Date.now() - 86400000).toISOString(),
      };
      const content = JSON.stringify({ ...table, products: [current] });
      writeFileSync(file, content);
      const result = await inspect();
      assert.equal(result.record_updated_at, current.updated_at);
      assert.ok(Date.parse(result.observed_at) > Date.parse(result.record_updated_at));
      assert.equal(result.paused, name === "paused");
      assert.equal(result.expired, name === "expired");
      assert.equal(result.recorded_stock, patch.stock ?? null);
      assert.equal(result.comparison, comparison);
      assert.equal(await ask(name), expected, name);
      assert.equal(readFileSync(file, "utf8"), content);
      cases.push({ name, comparison, rfq: expected });
    }
    for (const bad of [
      { ...table, products: [row, { ...row, stock: 999 }] },
      { ...table, merchant_id: "other-merchant" },
      { ...table, merchant_id: undefined },
      { ...table, source: "test_fixture" },
      { ...table, products: [{ ...row, test: true }] },
    ]) {
      writeFileSync(file, JSON.stringify(bad));
      await inspect(false);
      await verifyBuyer(sku, false, null);
      unanswered++;
    }
    writeFileSync(file, "{");
    await inspect(false);
    await verifyBuyer(sku, false, null);
    unanswered++;
  } finally {
    writeFileSync(file, original);
  }
  await stop();
  await start();
  assert.equal((await inspect()).comparison, "unknown");
  assert.deepEqual(readFileSync(file), original);
  assert.deepEqual(counts(), baseline);
  await verifyBuyer(sku);
  assert.deepEqual(counts(), baseline);
  return {
    cases,
    duplicate_held: true,
    other_merchant_held: true,
    fixture_held: true,
    test_row_held: true,
    missing_merchant_held: true,
    catalog_inquiries_without_price: unanswered,
    corrupt_held: true,
    original_after_restart: true,
    original_catalog_inquiry: true,
  };
}
