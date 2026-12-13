// End-to-end check for a merchant describing one product with no file.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export async function verifyChatProduct({
  args,
  env,
  state,
  desktop,
  counts,
  stop,
  start,
  verifyBuyer,
}) {
  const file = join(state, "products.json");
  const products = () => JSON.parse(readFileSync(file, "utf8")).products;
  const original = products();
  const before = counts();
  const upload = join(desktop, "recent-excel.enc"),
    single = join(desktop, "recent-product.enc");
  const previous = existsSync(upload) ? readFileSync(upload) : undefined;
  assert.ok(!existsSync(single));
  const run = async (command, input, exit = 0, lose = false) => {
    const child = spawn(process.execPath, [...args, ...command], {
      env: { ...env, ...(lose ? { KIWI_FIXTURE_LOSE_FIRST_RECEIPT: "1" } : {}) },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60000,
    });
    const done = once(child, "close");
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    const [code] = await done;
    assert.doesNotMatch(
      stdout,
      /sharecode|access_token|xsel_|青山收纳盒|内部成本|PUBLIC KEY|private-local/,
    );
    const result = JSON.parse(stdout);
    assert.equal(code, exit, command[0] + " " + result.status + " " + (result.code ?? ""));
    return result;
  };
  const item = { title: "青山收纳盒", price: "18.4", stock: 8 };
  const checked = await run(["check-product"], item);
  assert.equal(checked.status, "checked");
  assert.equal(checked.uploaded, false);
  assert.ok(!existsSync(single));
  assert.equal(
    (await run(["publish-product"], { ...item, cost: "内部成本" }, 2)).code,
    "INVALID_PRODUCT_FIELDS",
  );
  assert.deepEqual(products(), original);
  assert.deepEqual(counts(), before);
  const receipt = await run(["publish-product"], item, 0, true);
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.historical, true);
  assert.equal(receipt.readback, "verified");
  assert.equal(receipt.sku, checked.sku);
  assert.equal(receipt.visibility_counts.found, 1);
  assert.equal(receipt.published, 1);
  const current = products();
  assert.equal(current.length, original.length + 1);
  const target = current.find((row) => row.sku === receipt.sku);
  assert.equal(target.title, item.title);
  assert.equal(target.price, 18.4);
  assert.equal(target.stock, 8);
  assert.equal(target.category, "未分类");
  assert.equal(target.unit, "件");
  assert.equal(target.currency, "CNY");
  assert.deepEqual(
    current.filter((row) => row.sku !== receipt.sku),
    original,
  );
  assert.equal(counts().listing, before.listing + 1);
  assert.doesNotMatch(readFileSync(single, "utf8"), /青山收纳盒|KW-|18\.40/);
  await stop();
  await start();
  const historical = await run(["product-receipt", "--last", "--visibility"]);
  assert.equal(historical.operation, receipt.operation);
  assert.equal(historical.sku, receipt.sku);
  assert.equal(historical.visibility_counts.found, 1);
  const replay = await run(["publish-product"], {
    ...item,
    price: "18.40",
    currency: "CNY",
    unit: "件",
    category: "未分类",
  });
  assert.equal(replay.operation, receipt.operation);
  assert.equal(replay.replay, true);
  assert.equal(replay.readback, "verified");
  const conflict = await run(["publish-product"], { ...item, sku: receipt.sku, price: "14.00" }, 2);
  assert.equal(conflict.status, "invalid");
  assert.equal(conflict.saved, false);
  assert.equal(conflict.errors[0].code, "UPDATE_REQUIRES_EXPLICIT_SKU_AND_INTENT");
  assert.deepEqual(products(), current);
  if (previous) {
    assert.ok(previous.equals(readFileSync(upload)));
    const sheet = await run(["excel-receipt", "--last"]);
    assert.equal(sheet.historical, true);
    assert.equal(sheet.rows[0].row, 4);
    assert.notEqual(sheet.operation, receipt.operation);
  } else assert.equal(existsSync(upload), false);
  await verifyBuyer(target.sku, false, 1840);
  assert.deepEqual(counts(), { ...before, listing: before.listing + 1 });
  return {
    original_products: original.length,
    final_products: current.length,
    listing_writes: 1,
    checked_without_file: true,
    lost_reply_recovered: true,
    verified_readback: true,
    unchanged_retry: true,
    price_change_blocked: true,
    prior_excel_preserved: !!previous,
    visible: true,
    stock: 8,
    quoted_cny: "18.40",
  };
}
