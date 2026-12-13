import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// Simulate an older store with products entered locally but no original workbook.
export async function verifySavedProducts({
  args,
  env,
  state,
  desktop,
  workbook,
  counts,
  stop,
  start,
  verifyBuyer,
}) {
  const tablePath = join(state, "products.json");
  const latestExcel = join(desktop, "recent-excel.enc");
  const excel = readFileSync(latestExcel);
  const run = async (input, exit = 0, drop = false) => {
    const child = spawn(process.execPath, [...args, "saved-products"], {
      env: { ...env, ...(drop ? { KIWI_FIXTURE_DROP_SAVED_REPLY: "1" } : {}) },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 90000,
    });
    const closed = once(child, "close");
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stdin.end(JSON.stringify(input));
    const [code] = await closed;
    const reply = JSON.parse(stdout);
    assert.doesNotMatch(
      stdout,
      /supply_note|private-field|stock|price|credential|access_token|sharecode|runtime_owner_id/,
    );
    assert.equal(code, exit, input.action + " " + reply.status + " " + (reply.code ?? ""));
    return reply;
  };
  await stop();
  const table = JSON.parse(readFileSync(tablePath, "utf8"));
  assert.equal(table.products.length, 1);
  unlinkSync(workbook);
  const original = table.products[0];
  const item = (sku, title) => ({
    ...original,
    sku,
    title,
    category: "五金",
    stock: 8,
    supply_note: "private-field",
    price: 18.4,
  });
  const missing = item("OLD-A", "库存收纳架");
  delete missing.category;
  table.products.push(missing, item("OLD-B", "备用收纳架"), item("OLD-C", "未选中的收纳架"), {
    ...item("OLD-D", "暂停收纳架"),
    status: "paused",
  });
  writeFileSync(tablePath, JSON.stringify(table), { mode: 0o600 });
  const originalBytes = readFileSync(tablePath);
  const before = counts();
  await start();
  const page = await run({ action: "list" });
  assert.deepEqual(
    page.items.map((i) => [i.sku, i.state]),
    [
      ["OLD-A", "category_required"],
      ["OLD-B", "ready"],
      ["OLD-C", "ready"],
      ["OLD-D", "paused"],
    ],
  );
  const [a, b, , d] = page.items.map(({ sku, revision }) => ({ sku, revision }));
  assert.equal((await run({ action: "publish", items: [a, b] }, 2)).code, "CATEGORY_REQUIRED");
  assert.equal((await run({ action: "publish", items: [b, d] }, 2)).code, "PRODUCT_NOT_READY");
  assert.deepEqual(counts(), before);
  const request = { action: "publish", items: [b, { ...a, category: "家居收纳" }] };
  const receipt = await run(request, 0, true);
  assert.equal(receipt.historical, true);
  assert.equal(receipt.published, 2);
  assert.equal(receipt.visibility_counts.found, 2);
  assert.deepEqual(
    receipt.items.map((i) => i.sku),
    ["OLD-A", "OLD-B"],
  );
  assert.equal(counts().listing, before.listing + 2);
  await stop();
  await start();
  const previous = await run({ action: "receipt", visibility: true });
  assert.equal(previous.operation, receipt.operation);
  assert.deepEqual(previous.items, receipt.items);
  const replay = await run({ ...request, items: [...request.items].reverse() });
  assert.equal(replay.replay, true);
  assert.equal(replay.operation, receipt.operation);
  const remaining = await run({ action: "list" });
  assert.deepEqual(
    remaining.items.map((i) => i.sku),
    ["OLD-C", "OLD-D"],
  );
  assert.deepEqual(counts(), { ...before, listing: before.listing + 2 });
  assert.ok(originalBytes.equals(readFileSync(tablePath)));
  assert.ok(excel.equals(readFileSync(latestExcel)));
  assert.equal(existsSync(workbook), false);
  await verifyBuyer("OLD-A", false, 1840);
  return {
    original_file_removed: true,
    stored_products: table.products.length,
    not_in_directory: page.total,
    missing_category_held: true,
    paused_held: true,
    selected: 2,
    visible: 2,
    listing_writes: 2,
    lost_reply_recovered: true,
    order_independent_replay: true,
    remaining: remaining.total,
    original_table_preserved: true,
    original_excel_receipt_preserved: true,
    buyer_price_cny: "18.40",
  };
}
