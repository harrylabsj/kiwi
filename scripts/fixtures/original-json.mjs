import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

export async function verifyOriginalJson({
  args,
  env,
  root,
  base,
  origin,
  local,
  ownerCookie,
  table,
  readTable,
  restart,
  counts,
}) {
  const invoke = async (...command) => {
    const { stdout } = await promisify(execFile)(process.execPath, [...args, ...command], {
      env,
      timeout: 30000,
    });
    assert.doesNotMatch(stdout, /json-fixture|JSON-TEST|保温杯|仅本店|19\.25|admin-bootstrap/);
    return JSON.parse(stdout);
  };
  const file = join(root, "json-fixture.json");
  const at = new Date().toISOString();
  const row = {
    sku: "JSON-TEST",
    title: "保温杯",
    currency: "CNY",
    unit: "件",
    category: "杯具",
    status: "active",
    price: 19.25,
    stock: 6,
    public_details: { capacity: "450 mL", material: "钢" },
    public_details_revision: "sha256:" + "0".repeat(64),
    supply_note: "仅本店核对用",
    updated_at: at,
    valid_until: new Date(Date.now() + 86400000).toISOString(),
  };
  const data = { ...table, products: [row], generated_at: at };
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  const offline = await invoke("check-json", "--file", file);
  assert.equal(offline.status, "checked");
  assert.equal(offline.uploaded, false);
  assert.equal(offline.store_checked, false);
  const ticket = await invoke("import-json");
  assert.equal(ticket.status, "awaiting_owner");
  const target = new URL(ticket.owner_url);
  assert.equal(target.origin, origin);
  assert.equal(target.pathname, "/merchant/trusted/review");
  const binding = target.searchParams.get("products");
  assert.match(binding, /^bound_[0-9a-f]{64}$/);
  const review = await local(base + target.pathname + target.search);
  assert.equal(review.status, 200);
  assert.match(await review.text(), /确认保存到原店/);
  const login = await local(
    base + "/admin/login?next=" + encodeURIComponent(target.pathname + target.search),
  );
  assert.ok((await login.text()).includes(target.pathname + target.search));
  const source = JSON.stringify(data);
  async function request(body, expected = 200, auth = "owner") {
    const session = await (
      await local(base + "/merchant/api/session", { headers: { cookie: ownerCookie } })
    ).json();
    assert.ok(session.csrf_token);
    const res = await local(base + "/merchant/api/v1/products/json-import", {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        ...(auth !== "none" ? { cookie: ownerCookie } : {}),
        ...(auth === "owner" ? { "x-csrf-token": session.csrf_token } : {}),
      },
      body: JSON.stringify({ binding, ...body }),
    });
    assert.equal(res.status, expected);
    return res.json();
  }
  await request({ action: "inspect" }, 401, "none");
  await request({ action: "preview", source }, 403, "missing_csrf");
  assert.equal((await request({ action: "inspect" })).status, "verified");
  for (const change of [{ merchant_id: "another" }, { runtime_owner_id: "wrong" }])
    await request({ action: "preview", source: JSON.stringify({ ...data, ...change }) }, 409);
  const preview = await request({ action: "preview", source });
  assert.equal(preview.status, "review");
  assert.equal(preview.added, 1);
  assert.equal(preview.kept, 1);
  assert.deepEqual(readTable(), table);
  const save = { action: "save", ref: preview.ref, source };
  await request({ ...save, source: source.replace("19.25", "29.25") }, 409);
  assert.deepEqual(readTable(), table);
  const stored = await request(save);
  assert.equal(stored.status, "saved");
  assert.equal(stored.published, false);
  const replay = await request(save);
  assert.equal(replay.operation_id, stored.operation_id);
  assert.equal(replay.replay, true);
  const saved = readTable();
  assert.equal(saved.products.length, 2);
  assert.deepEqual(saved.products[0], table.products[0]);
  assert.deepEqual(saved.products[1].public_details, row.public_details);
  assert.notEqual(saved.products[1].public_details_revision, row.public_details_revision);
  assert.equal(saved.products[1].supply_note, row.supply_note);
  assert.equal(saved.products[1].stock, 6);
  await restart();
  const receipt = await request({ ...save, action: "receipt" });
  assert.equal(receipt.status, "saved");
  assert.equal(receipt.operation_id, stored.operation_id);
  assert.deepEqual(readTable(), saved);
  const status = await invoke("store");
  assert.equal(status.local_products, 2);
  assert.equal(status.active_products, 1);
  assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
  return {
    checked_offline: true,
    owner_required: true,
    wrong_store_held: true,
    file_change_held: true,
    retained: 1,
    added: 1,
    details_preserved: true,
    local_products: 2,
    catalog_products: 1,
    replayed: true,
    receipt_after_restart: true,
    additional_publications: 0,
  };
}
