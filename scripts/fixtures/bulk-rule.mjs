import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createFileProductSource } from "../../dist/cloud/product-source.js";
import { MerchantPolicyRuntime } from "../../dist/merchant-core/policy-runtime.js";
import { createMerchantHandler } from "../../dist/a2a/server/merchant-handler.js";
import { finalizeEnvelope } from "../../dist/negotiation/domain/envelope.js";
import { LedgerStore } from "../../dist/negotiation/ledger/index.js";

export async function verifyBulkRule({
  root,
  args,
  env,
  state,
  table,
  counts,
  stop,
  start,
  extendOwner,
  verifyBuyer,
  privateFloor,
}) {
  const file = join(state, "products.json"),
    products = readFileSync(file);
  const { sku, unit } = table.products[0];
  async function command(data, name = "bulk") {
    const child = spawn(process.execPath, [...args, name], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60000,
    });
    const closed = once(child, "close");
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
    child.stdin.end(JSON.stringify(data));
    const [status] = await closed;
    assert.doesNotMatch(
      output,
      /price_floor|min_unit_price_private|access_token|digest|refresh_token/,
    );
    const result = JSON.parse(output);
    assert.equal(status, 0, name + " " + data.action + " " + result.code);
    return result;
  }
  const preview = { action: "preview", sku, bulk_threshold: 10, discount_percent: 10 };
  const read = { action: "read", sku };
  assert.equal((await command(read)).authorized_limit, null);
  await extendOwner("pricing", "merchant:discount-limit-5", /单品自动让利上限，最多让利 5%/, 5);
  assert.equal((await command(preview)).can_apply, false);
  const ordinary = await command({ action: "preview", sku, discount_percent: 5 }, "pricing");
  if (ordinary.status !== "unchanged") {
    assert.equal(ordinary.can_apply, true);
    assert.equal(
      (await command({ action: "apply", review_id: ordinary.review_id }, "pricing")).status,
      "applied",
    );
  }
  await extendOwner("bulk", "merchant:bulk-limit-10", /单品批量还价优惠，最多让利 10%/, 10);
  const trial = await command(preview);
  assert.equal(trial.can_apply, true);
  assert.equal(trial.after.regular_bound_minor, 2841);
  assert.equal(trial.after.qualifying_bound_minor, 2691);
  const apply = { action: "apply", sku, review_id: trial.review_id };
  const result = await command(apply);
  assert.equal(result.readback, "verified");
  assert.equal(result.replay, false);
  assert.deepEqual(await command(apply), { ...result, replay: true });
  await stop();
  await start();
  const restored = await command(read);
  assert.deepEqual(restored.rule, trial.after);
  assert.equal(restored.version, result.version);
  const merchantId = table.runtime_owner_id;
  const source = createFileProductSource({ file, merchantId });
  const now = () => new Date().toISOString();
  const policy = new MerchantPolicyRuntime({
    file: join(state, "policy-overrides.json"),
    now,
    basePolicy: {},
  });
  const quotes = [];
  const floorUpdate=async mode=>{
    const target=await command({action:"manage",scope:"product",sku},"floor");
    assert.equal(target.status,"awaiting_owner");
    const request_id=target.request_id;
    const view=await privateFloor({action:"inspect",request_id});
    assert.equal(view.sku,sku);
    assert.equal(view.configured,mode==="clear");
    const input={request_id,mode,...(mode==="set"?{amount:"27.77"}:{})};
    const preview=await privateFloor({...input,action:"preview",snapshot:view.snapshot});
    assert.equal(preview.status,"preview");
    const confirmed=await privateFloor({...input,action:"confirm",snapshot:preview.snapshot});
    assert.equal(confirmed.status,"applied");
    const receipt=await command({action:"receipt",request_id},"floor");
    assert.deepEqual(receipt,{status:"applied",changed_since:false});
    const readBack=await command(read);
    assert.deepEqual(readBack.rule,trial.after);
    if(mode==="set"){
      assert.ok(policy.current().policy.price_floors[sku]===27.77);
      await stop();
      await start();
      assert.deepEqual(await command({action:"receipt",request_id},"floor"),receipt);
    }else assert.equal(policy.current().policy.price_floors?.[sku],undefined);
  };
  // A configured SKU cap and positive private floor route sub-boundary
  // requests to approval. Use distinct negotiations for each offered price.
  assert.equal(policy.current().version, restored.version);
  for (const [value, bid, change] of [
    [9, 2691],
    [9, 2841],
    [10, 2691],
    [11, 2691],
    ...(privateFloor?[[10,2691,"set"],[10,2691,"clear"]]:[]),
  ]) {
    if(change)await floorUpdate(change);
    const attempt = value + "_" + bid + (change??"");
    const handler = createMerchantHandler({
      productSource: source.source,
      ledger: new LedgerStore({ dir: join(root, "bulk-ledger-" + attempt), now }),
      sender: "merchant:" + merchantId,
      counterparty: "buyer:*",
      now,
      merchantPolicy: () => policy.effective(),
    });
    const send = async (action, payload) => {
      const id = "bulk_" + attempt + "_" + action;
      const envelope = finalizeEnvelope({
        capability: "com.harrylabsj.kiwi.shopping.negotiation",
        protocol_version: "1.0",
        negotiation_id: "neg_bulk_" + attempt,
        exchange_id: "ex_" + id,
        message_id: "msg_" + id,
        actor: "buyer",
        action,
        created_at: now(),
        payload,
      });
      const result = await handler.handle({
        envelope,
        message: { role: "user", parts: [], messageId: envelope.message_id },
        taskId: "task_" + id,
        senderIdentity: "buyer:local-fixture",
      });
      assert.doesNotMatch(JSON.stringify(result),/:"?(?:27\.77|2777)"?[,}]|price_floors|min_unit_price_private|floor_minor/);
      if (result.kind === "declined") return { declined: result.reasonCode };
      return result.message?.parts[0]?.data.knp_envelope.payload;
    };
    const item = { sku, quantity: { value, unit } };
    const price = (terms) => terms?.items[0].unit_price.amount_minor;
    const quote = await send("rfq", { items: [item] });
    assert.equal(price(quote?.terms), 2990);
    const counter = await send("counter_offer", {
      offer_id: "off_b",
      proposed_terms: {
        items: [{ ...item, unit_price: { currency: "CNY", amount_minor: bid } }],
      },
    });
    const base = price(counter?.base_terms);
    if ((value === 9 && bid === 2691)||change==="set") {
      assert.equal(counter?.declined, "approval_required");
      quotes.push({ quantity: value, bid_minor: bid, decision: "approval_required" });
      continue;
    }
    assert.equal(base, value < 10 ? 2841 : 2691);
    if (value < 10) {
      const condition = counter.conditions[0];
      assert.ok(condition.when.all.some((c) => c.op === "gte" && c.value === 10));
      assert.equal(price(condition.then_terms), 2691);
    }
    quotes.push({ quantity: value, bid_minor: bid, base_minor: base });
  }
  await extendOwner("bulk", "merchant:bulk-limit-0", /单品批量还价优惠，最多让利 0%/, 0);
  assert.equal((await command(read, "pricing")).authorized_limit, 5);
  assert.equal((await command(read)).authorized_limit, 0);
  assert.equal((await command({ ...preview, discount_percent: 7 })).can_apply, false);
  const clear = await command({ ...preview, bulk_threshold: null, discount_percent: null });
  assert.equal(clear.can_apply, true);
  const removed = await command({ ...apply, review_id: clear.review_id });
  assert.equal(removed.readback, "verified");
  assert.deepEqual(removed.rule, trial.before);
  assert.deepEqual(readFileSync(file), products);
  await verifyBuyer(sku);
  assert.deepEqual(counts(), { device: 1, binding: 1, card: 1, listing: 1 });
  return {
    ...(privateFloor?{private_rule:{applied:true,receipt_after_restart:true,blocked_low_counter:true,
      no_private_amount_in_result:true,clear_restored_ordinary_rules:true}}:{}),
    ordinary_grant_cannot_apply: true,
    ordinary_percent: 5,
    bulk_percent: 10,
    threshold: 10,
    list_minor: 2990,
    quotes,
    verified_replay: true,
    restart_verified: true,
    clear_only_verified: true,
    retained_ordinary_rule: true,
    products_unchanged: true,
  };
}
