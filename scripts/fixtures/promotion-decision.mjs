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
      intent === "publish" ? "quantity_tiers" : "limited_price",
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
