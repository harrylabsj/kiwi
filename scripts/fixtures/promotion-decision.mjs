import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

// Synthetic time source for this throwaway SQLite database only.
function sample(Clock, database, merchantId) {
  const db = new DatabaseSync(database);
  try {
    const time = Date.now();
    new Clock({ db }).recordSample({ merchantId, referenceTimeMs: time, localTimeMs: time });
  } finally {
    db.close();
  }
}
async function post(ctx, route, body) {
  const { csrf_token } = await (await ctx.session()).json();
  return ctx.request("/merchant/api/v1/" + route, {
    method: "POST",
    headers: {
      cookie: ctx.cookie,
      origin: ctx.origin,
      "content-type": "application/json",
      "x-csrf-token": csrf_token,
    },
    body: JSON.stringify(body),
  });
}

export async function seedPromotions(ctx) {
  const { Clock, database, owner, LegacyPromotions } = ctx;
  sample(Clock, database, owner);
  const money = {
    currency: "CNY",
    amount_minor: "992",
    currency_table_version: "kiwi-workbench-currency-v1-2026-09-21",
  };
  const toTime = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const cases = [];
  for (const intent of ["reject", "publish", "withdraw"]) {
    const response = await post(ctx, "promotions/drafts", {
      sku_refs: ["SKU-1", "SKU-2"],
      audience: "public",
      timezone: "UTC",
      starts: toTime(Date.now() + 3600000),
      ends: toTime(Date.now() + 7200000),
      rule:
        intent === "publish"
          ? { kind: "quantity_tiers", tiers: [{ min_quantity: 3, unit_price: money }] }
          : { kind: "limited_price", unit_price: money },
    });
    assert.equal(response.status, 201, "historical promotion draft");
    const { promotion_id } = await response.json();
    const withdraw = intent === "withdraw";
    if (withdraw) {
      const db = new DatabaseSync(database);
      try {
        new LegacyPromotions({ db }).publish(owner, promotion_id, 1, {
          publishedBy: ctx.actor,
          approvalRef: "fixture-earlier-publish",
        });
      } finally {
        db.close();
      }
    }
    const prepared = await post(
      ctx,
      "promotions/" + promotion_id + (withdraw ? "/withdraw-drafts" : "/publish-drafts"),
      {
        expected_revision: withdraw ? 2 : 1,
        reason: "fixture-owner-only",
      },
    );
    assert.equal(prepared.status, 201, "historical promotion submission");
    const { candidate } = await prepared.json();
    assert.equal(candidate.status, "pending_approval");
    cases.push({ candidate_id: candidate.candidate_id, promotion_id, intent });
  }
  return cases;
}

export async function verifyPromotionDecisions(ctx, cases) {
  const {
    database,
    Clock,
    owner,
    cookie,
    session,
    device,
    credentialId,
    bindingRef,
    authorizeAdapter,
    verifyDesktop,
    signOneDecision,
    request,
    origin,
    restart,
  } = ctx;
  sample(Clock, database, owner);
  const auth = await authorizeAdapter(cookie, ["merchant:read", "merchant:activity-read"]);
  for (const entry of cases) {
    const { candidate_id, promotion_id, intent } = entry;
    const decision = intent === "reject" ? "reject" : "approve";
    const inspect = async (action) => {
      const reply = await verifyDesktop(auth, bindingRef, { action, candidate_id }, ["approval"]);
      assert.doesNotMatch(
        JSON.stringify(reply),
        /fixture-owner-only|amount_minor|SKU-1|SKU-2|prm_|pwf_|arguments|preconditions/,
      );
      return reply;
    };
    const first = await inspect("status");
    assert.equal(first.candidate_status, "pending_approval");
    assert.equal(first.owner_url, undefined);
    const action =
      decision === "reject" ? "review_promotion_rejection" : "review_promotion_approval";
    const prepared = await inspect(action);
    assert.equal(prepared.status, "awaiting_owner");
    const url = new URL(prepared.owner_url);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, "/merchant/trusted/review");
    assert.equal(url.searchParams.get("promotion_" + decision), candidate_id);
    const page = await request(url.pathname + url.search, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /查看原促销申请/);
    assert.deepEqual(await inspect("status"), first);
    const revision = url.searchParams.get("revision");
    const confirm = (d, r) =>
      post(ctx, "confirmations", { candidate_id, decision: d, promotion_review: r });
    assert.equal(
      (await confirm(decision === "approve" ? "reject" : "approve", revision)).status,
      403,
    );
    assert.equal((await confirm(decision, "0".repeat(64))).status, 403);
    const begun = await confirm(decision, revision);
    assert.equal(begun.status, 201);
    const { request_ref } = await begun.json();
    if (intent === "publish") await restart();
    const route = "/merchant/api/v1/confirmations/by-ref/" + request_ref;
    assert.equal((await request(route)).status, 401);
    const projection = await request(route, { headers: { cookie } });
    assert.equal(projection.status, 200);
    const descriptor = await projection.json();
    assert.equal(descriptor.candidate_id, candidate_id);
    assert.equal(descriptor.decision, decision);
    assert.equal(descriptor.snapshot.promotion_review, revision);
    assert.equal(descriptor.snapshot.preconditions.promotion_id, promotion_id);
    assert.equal(
      descriptor.snapshot.preconditions.rule.kind,
      entry.kind ?? (intent === "publish" ? "quantity_tiers" : "limited_price"),
    );
    assert.deepEqual(descriptor.snapshot.preconditions.sku_refs, ["SKU-1", "SKU-2"]);
    assert.equal(descriptor.snapshot.arguments.broadcast_authorization, undefined);
    if (intent === "publish") {
      // A stale time sample after review must stop the signed submission as well.
      const db = new DatabaseSync(database);
      try {
        db.prepare("UPDATE merchant_clock_safety SET local_at=? WHERE merchant_id=?").run(
          "2000-01-01T00:00:00.000Z",
          owner,
        );
        assert.equal((await inspect("status")).promotion_hold, "PROMOTION_CLOCK_UNVERIFIED");
        await signOneDecision({
          descriptor,
          cookie,
          session,
          device,
          credentialId,
          expected: 403,
        });
        assert.equal(
          db
            .prepare(
              "SELECT count(*) AS n FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=?",
            )
            .get(owner, candidate_id).n,
          0,
        );
      } finally {
        db.close();
      }
      sample(Clock, database, owner);
    }
    await signOneDecision({
      descriptor,
      cookie,
      session,
      device,
      credentialId,
    });
    const deadline = Date.now() + 16000;
    let receipt;
    do {
      receipt = await inspect("status");
      if (receipt.operation_status === "succeeded") break;
      await delay(200);
    } while (Date.now() < deadline);
    assert.equal(receipt.operation_status, "succeeded", intent);
    assert.equal(receipt.decision, decision);
    assert.equal(receipt.candidate_status, decision === "approve" ? "executed" : "rejected");
    assert.deepEqual(await inspect(action), receipt);
    assert.ok((await confirm(decision, revision)).status >= 400);
    entry.operation = receipt.operation_id;
  }
  const checkRollback = (db) => {
    for (const { promotion_id, candidate_id, intent, operation } of cases) {
      const row = db
        .prepare(
          "SELECT status,revision,approval_ref FROM merchant_promotions WHERE merchant_id=? AND promotion_id=?",
        )
        .get(owner, promotion_id);
      assert.equal(
        row.status,
        { publish: "published", withdraw: "withdrawn", reject: "draft" }[intent],
      );
      assert.equal(row.revision, { publish: 2, withdraw: 3, reject: 1 }[intent]);
      if (intent !== "reject") assert.equal(row.approval_ref, operation);
      const decisions = db
        .prepare(
          "SELECT operation_id FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=?",
        )
        .all(owner, candidate_id);
      assert.deepEqual(
        decisions.map((r) => r.operation_id),
        [operation],
      );
    }
    return true;
  };
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    checkRollback(db);
  } finally {
    db.close();
  }
  console.log(
    "PASS historical promotions: reject, publish tiers after restart and withdraw; one signed decision each",
  );
  return checkRollback;
}

// Complete the same path using a new chat proposal, not an old manually seeded candidate.
export async function verifyChatPromotions(ctx) {
  const {
    database,
    Clock,
    owner,
    LegacyPromotions,
    authorizeAdapter,
    verifyDesktop,
    cookie,
    bindingRef,
    restart,
  } = ctx;
  sample(Clock, database, owner);
  const auth = await authorizeAdapter(cookie, [
    "merchant:read",
    "merchant:activity-read",
    "merchant:promotion-prepare",
  ]);
  const call = async (input) => verifyDesktop(auth, bindingRef, input, ["promotions"]);
  const before = await call({ action: "list" });
  const instant = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const input = {
    action: "preview",
    skus: ["SKU-2", "SKU-1"],
    starts: instant(Date.now() - 60000),
    ends: instant(Date.now() + 1800000),
    timezone: "UTC",
    tiers: [
      { min_quantity: 3, price: "10.29" },
      { min_quantity: 5, price: "9.75" },
    ],
  };
  const preview = await call(input);
  assert.equal(preview.status, "preview");
  assert.deepEqual(preview.skus, ["SKU-1", "SKU-2"]);
  assert.equal(preview.can_prepare, true, preview.code);
  assert.deepEqual(await call({ action: "list" }), before);
  const prepare = { action: "prepare", review_id: preview.review_id };
  const row = await call(prepare);
  assert.equal(row.status, "prepared");
  assert.equal(row.replay, false);
  const current = async () =>
    (await call({ action: "list" })).items.find((p) => p.promotion_id === row.promotion_id);
  assert.equal((await current()).state, "draft");
  await restart();
  assert.deepEqual(await call(prepare), { ...row, replay: true });
  const submitted = { ...row, kind: "quantity_tiers" };
  await verifyPromotionDecisions(ctx, [submitted]);
  assert.equal((await current()).state, "active");
  assert.deepEqual(await call(prepare), { ...row, replay: true });
  const checkPrice = (withdrawn) => {
    const db = new DatabaseSync(database);
    try {
      const store = new LegacyPromotions({ db });
      for (const sku of ["SKU-1", "SKU-2"]) {
        const get = (n) =>
          store.activeForSku(owner, sku, n).find((r) => r.promotion_id === row.promotion_id)
            ?.unit_price.amount_minor;
        assert.equal(get(2), undefined);
        assert.equal(get(3), withdrawn ? undefined : "1029");
        assert.equal(get(5), withdrawn ? undefined : "975");
      }
    } finally {
      db.close();
    }
  };
  checkPrice(false);
  const revoke = await call({
    action: "preview_withdraw",
    promotion_id: row.promotion_id,
    expected_revision: 2,
  });
  assert.equal(revoke.intent, "withdraw");
  const withdrawal = { action: "prepare", review_id: revoke.review_id };
  const w = await call(withdrawal);
  assert.equal(w.intent, "withdraw");
  assert.equal(w.promotion_id, row.promotion_id);
  assert.equal((await current()).state, "active");
  assert.deepEqual(await call(withdrawal), { ...w, replay: true });
  const checkWithdrawn = await verifyPromotionDecisions(ctx, [{ ...w, kind: "quantity_tiers" }]);
  await restart();
  assert.equal((await current()).state, "withdrawn");
  assert.equal((await current()).revision, 3);
  assert.deepEqual(await call(withdrawal), { ...w, replay: true });
  checkPrice(true);
  console.log(
    "PASS desktop proposed two SKUs, signed two tiers, verified quantities 2/3/5 and withdrew the same promotion",
  );
  return (db) => {
    assert.equal(checkWithdrawn(db), true);
    assert.deepEqual(
      db
        .prepare(
          "SELECT operation_id FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=?",
        )
        .all(owner, row.candidate_id)
        .map((x) => x.operation_id),
      [submitted.operation],
    );
    return true;
  };
}

// Legacy store and public feed are entirely local to the disposable database.
export async function seedLinkedApprovals(ctx) {
  const requests = [];
  for (const intent of ["reject_promotion", "reject_notice", "approve_notice"]) {
    const start = Date.now() + 3600000 * (10 + requests.length * 3);
    const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
    const draft = await post(ctx, "promotions/drafts", {
      sku_refs: ["SKU-1"],
      audience: "public",
      timezone: "UTC",
      starts: iso(start),
      ends: iso(start + 3600000),
      rule: {
        kind: "limited_price",
        unit_price: {
          currency: "CNY",
          amount_minor: "991",
          currency_table_version: "kiwi-workbench-currency-v1-2026-09-21",
        },
      },
    });
    assert.equal(draft.status, 201, "linked legacy draft");
    const { promotion_id } = await draft.json();
    const broadcast = {
      kind: "promotion_notice",
      title: "历史活动通知",
      body: "本机演练原文 " + intent,
      sku_refs: ["SKU-1"],
      promotion_ref: promotion_id,
      effective_until: iso(start + 3600000),
      audience: "public",
    };
    const prepared = await post(ctx, "promotions/" + promotion_id + "/publish-drafts", {
      expected_revision: 1,
      broadcast,
    });
    assert.equal(prepared.status, 201, "linked legacy candidate");
    const { candidate } = await prepared.json();
    requests.push({ intent, candidate_id: candidate.candidate_id, promotion_id, broadcast });
  }
  return requests;
}
export async function verifyLinkedApprovals(ctx, requests) {
  const {
    owner,
    database,
    Clock,
    cookie,
    session,
    device,
    credentialId,
    bindingRef,
    authorizeAdapter,
    verifyDesktop,
    signOneDecision,
    request,
    origin,
    restart,
  } = ctx;
  const auth = await authorizeAdapter(cookie, ["merchant:read", "merchant:activity-read"]);
  const records = (db) =>
    db
      .prepare("SELECT title,body,promotion_ref FROM merchant_broadcasts WHERE merchant_id=? AND promotion_ref IS NOT NULL")
      .all(owner);
  const checkpoint = (fn) => {
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const inspect = async (candidate_id, action = "status") => {
    const reply = await verifyDesktop(auth, bindingRef, { action, candidate_id }, ["approval"]);
    assert.doesNotMatch(
      JSON.stringify(reply),
      /本机演练原文|历史活动通知|SKU-1|prm_|bct_|pwf_|broadcast_authorization|amount_minor|matched_grant_ids/,
    );
    return reply;
  };
  const checks = [];
  async function decide(entry, id, stage, decision) {
    sample(Clock, database, owner);
    const initial = await inspect(id);
    assert.equal(initial.linked_stage, stage, "pending " + stage);
    assert.equal(initial.owner_url, undefined);
    const action = "review_linked_" + stage + (decision === "approve" ? "_approval" : "_rejection");
    const review = await inspect(id, action);
    assert.equal(review.status, "awaiting_owner");
    const url = new URL(review.owner_url);
    assert.equal(url.origin, origin);
    assert.equal(url.searchParams.get("linked_" + stage + "_" + decision), id);
    const page = await request(url.pathname + url.search, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /查看原广播草稿/);
    const revision = url.searchParams.get("revision");
    const confirm = (d, r) =>
      post(ctx, "confirmations", { candidate_id: id, decision: d, linked_review: r });
    assert.equal(
      (await confirm(decision === "approve" ? "reject" : "approve", revision)).status,
      403,
    );
    assert.equal((await confirm(decision, "0".repeat(64))).status, 403);
    const response = await confirm(decision, revision);
    assert.equal(response.status, 201, "owner confirmation");
    const path = "/merchant/api/v1/confirmations/by-ref/" + (await response.json()).request_ref;
    assert.equal((await request(path)).status, 401);
    const descriptor = await (await request(path, { headers: { cookie } })).json();
    assert.equal(descriptor.snapshot.linked_stage, stage);
    assert.equal(descriptor.snapshot.linked_review, revision);
    assert.equal(descriptor.snapshot.linked_promotion.promotion_id, entry.promotion_id);
    if (stage === "broadcast")
      assert.deepEqual(descriptor.snapshot.arguments.input, entry.broadcast);
    if (stage === "broadcast" && decision === "approve") {
      const db = new DatabaseSync(database);
      try {
        db.prepare("UPDATE merchant_clock_safety SET local_at=? WHERE merchant_id=?").run(
          "2000-01-01T00:00:00.000Z",
          owner,
        );
        assert.equal((await inspect(id)).linked_hold, "LINKED_CLOCK_UNVERIFIED");
        await signOneDecision({ descriptor, cookie, session, device, credentialId, expected: 403 });
        assert.equal(records(db).length, 0);
      } finally {
        db.close();
      }
      sample(Clock, database, owner);
    }
    await signOneDecision({ descriptor, cookie, session, device, credentialId });
    let receipt;
    const deadline = Date.now() + 16000;
    do {
      receipt = await inspect(id);
      if (receipt.operation_status === "succeeded" || receipt.operation_status === "failed") break;
      await delay(200);
    } while (Date.now() < deadline);
    assert.equal(receipt.operation_status, "succeeded", stage + " " + decision);
    assert.equal(receipt.decision, decision);
    assert.equal(receipt.candidate_status, decision === "approve" ? "executed" : "rejected");
    assert.ok((await confirm(decision, revision)).status >= 400);
    assert.deepEqual(await inspect(id, action), receipt);
    checks.push([id, receipt.operation_id]);
    return receipt;
  }
  for (const entry of requests) {
    const rejected = entry.intent === "reject_promotion";
    const receipt = await decide(
      entry,
      entry.candidate_id,
      "promotion",
      rejected ? "reject" : "approve",
    );
    assert.equal(
      checkpoint((db) => records(db).length),
      0,
    );
    if (rejected) {
      assert.equal(receipt.linked_candidate_id, undefined);
      continue;
    }
    assert.ok(receipt.linked_candidate_id && receipt.linked_candidate_id !== entry.candidate_id);
    if (entry.intent === "approve_notice") {
      await restart();
      assert.equal(
        (await inspect(entry.candidate_id)).linked_candidate_id,
        receipt.linked_candidate_id,
      );
      assert.equal(
        checkpoint((db) => records(db).length),
        0,
      );
    }
    const publish = entry.intent === "approve_notice";
    const second = await decide(
      entry,
      receipt.linked_candidate_id,
      "broadcast",
      publish ? "approve" : "reject",
    );
    assert.equal(second.feed_recorded, publish ? true : undefined);
    assert.equal((await inspect(entry.candidate_id)).linked_candidate_id,receipt.linked_candidate_id);
    entry.notice=receipt.linked_candidate_id;
    entry.decision=second.decision;
    entry.operation=second.operation_id;
    assert.equal(
      checkpoint((db) => records(db).length),
      publish ? 1 : 0,
    );
  }
  const verify = (db) => {
    const rows = records(db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].body, requests[2].broadcast.body);
    assert.equal(rows[0].promotion_ref, requests[2].promotion_id);
    assert.equal(
      db.prepare("SELECT count(*) n FROM merchant_feed_events e WHERE merchant_id=? AND EXISTS (SELECT 1 FROM merchant_broadcasts b WHERE b.merchant_id=e.merchant_id AND b.broadcast_id=e.broadcast_id AND b.promotion_ref IS NOT NULL)").get(owner).n,
      1,
    );
    for (const [id, op] of checks)
      assert.deepEqual(
        db
          .prepare(
            "SELECT operation_id FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=?",
          )
          .all(owner, id)
          .map((r) => r.operation_id),
        [op],
      );
    for (const { intent, promotion_id } of requests) {
      const w = db
        .prepare(
          "SELECT status FROM merchant_promotion_broadcast_workflows WHERE merchant_id=? AND promotion_id=?",
        )
        .get(owner, promotion_id);
      assert.equal(
        w.status,
        { reject_promotion: "failed", reject_notice: "partial", approve_notice: "completed" }[
          intent
        ],
      );
      assert.equal(
        db
          .prepare("SELECT status FROM merchant_promotions WHERE merchant_id=? AND promotion_id=?")
          .get(owner, promotion_id).status,
        intent === "reject_promotion" ? "draft" : "published",
      );
    }
    return true;
  };
  assert.equal(checks.length, 5);
  checkpoint(verify);
  console.log("PASS three linked promotions, five individual signatures, one local feed event");
  return verify;
}
