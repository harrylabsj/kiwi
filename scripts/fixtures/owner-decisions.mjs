// All identities, public feed rows and signatures here belong to the local rehearsal.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

async function post(c, path, body) {
  const { csrf_token } = await (await c.session()).json();
  return c.request("/merchant/api/v1/" + path, {
    method: "POST",
    headers: {
      cookie: c.cookie,
      origin: c.origin,
      "content-type": "application/json",
      "x-csrf-token": csrf_token,
    },
    body: JSON.stringify(body),
  });
}
export async function seedOwnerDecisions(c, legacy) {
  const db = new DatabaseSync(c.database);
  const cases = {};
  const until = new Date(Date.now() + 86400000).toISOString();
  const create = async (key, path, input) => {
    const response = await post(c, path, input);
    assert.equal(response.status, 201, "old store: " + key);
    const { candidate } = await response.json();
    assert.equal(candidate.status, "pending_approval");
    cases[key] = {
      candidate_id: candidate.candidate_id,
      kind: candidate.tool.slice("kiwi_workbench_".length),
      arguments: candidate.arguments,
    };
  };
  try {
    const feed = new legacy.MerchantFeedStore({ db, cursorKey: Buffer.alloc(32, 71) });
    const grants = new legacy.MerchantGrantStore({ db });
    const base = {
      kind: "service_notice",
      title: "模拟店通知",
      body: "原始公开内容",
      audience: "public",
    };
    const first = feed.publish(c.owner, base),
      second = feed.publish(c.owner, { ...base, title: "拟撤回的通知" });
    const author = legacy.createVerifiedActorContext({
      merchantId: c.owner,
      actorId: c.actor,
      role: "owner",
      authMethod: "service-identity",
      generation: 1,
      requestId: "fixture-owner",
      expiresAt: until,
    });
    const existing = grants.createGrant(author, {
      subjectId: "operator:old",
      action: "broadcast.draft",
      resourceType: "merchant",
      resourceSelector: "merchant",
      expiresAt: until,
    });
    for (const key of ["publish", "decline"])
      await create(key, "broadcasts/drafts", {
        action: "publish",
        broadcast: { ...base, body: "模拟独立动态 " + key },
      });
    for (const key of ["revise", "stale"])
      await create(key, "broadcasts/drafts", {
        action: "revise",
        broadcast_id: first.broadcast_id,
        expected_revision: 1,
        broadcast: { ...base, body: "修订后的正文 " + key, sku_refs: ["SKU-1"] },
      });
    await create("withdraw", "broadcasts/drafts", {
      action: "withdraw",
      broadcast_id: second.broadcast_id,
      expected_revision: 1,
    });
    for (const key of ["create", "superseded"])
      await create(key, "operator-grant-drafts", {
        action: "create",
        subject_id: "operator:stock",
        grant_action: key === "create" ? "product.read" : "product.draft",
        resource_type: "product",
        resource_selector: ["SKU-1"],
        expires_at: until,
      });
    await create("revoke", "operator-grant-drafts", {
      action: "revoke",
      grant_id: existing.grant_id,
    });
    assert.equal(new Set(Object.values(cases).map((i) => i.candidate_id)).size, 8);
    return cases;
  } finally {
    db.close();
  }
}

export async function verifyOwnerDecisions(c, cases) {
  const {
    owner,
    authorizeAdapter,
    verifyDesktop,
    bindingRef,
    cookie,
    session,
    request,
    signOneDecision,
    device,
    credentialId,
    restart,
  } = c;
  const auth = await authorizeAdapter(cookie, ["merchant:read", "merchant:activity-read"]);
  const lookup = async (entry, action = "status", grant = auth) => {
    const r = await verifyDesktop(grant, bindingRef, { candidate_id: entry.candidate_id, action }, [
      "approval",
    ]);
    assert.doesNotMatch(
      JSON.stringify(r),
      /模拟独立|通知|原始公开|修订后|SKU-1|operator:|mgr_|bct_|resource_selector|matched_grant_ids|owner_actor_id/,
    );
    return r;
  };
  const find = (kind) =>
    verifyDesktop(auth, bindingRef, { action: "find_pending", kind }, ["approval"]);
  const unique = await find("grant_revoke");
  assert.equal(unique.status, "verified");
  assert.equal(unique.candidate_id, cases.revoke.candidate_id);
  assert.equal(unique.matches, 1);
  assert.ok(unique.checked_pending > 10);
  assert.equal(unique.candidate_status, "pending_approval");
  assert.equal(unique.owner_url, undefined);
  const multiple = await find("grant_create");
  assert.equal(multiple.status, "ambiguous");
  assert.equal(multiple.matches, 2);
  assert.equal(multiple.candidate_id, undefined);
  const prepare = async (entry, decision) => {
    const { kind, candidate_id } = entry;
    const check = await lookup(entry);
    assert.equal(check.owner_kind, kind);
    assert.equal(check.owner_url, undefined);
    const review = await lookup(
      entry,
      "review_" + kind + (decision === "approve" ? "_approval" : "_rejection"),
    );
    assert.equal(review.status, "awaiting_owner");
    const url = new URL(review.owner_url);
    assert.equal(url.origin, c.origin);
    assert.equal(url.searchParams.get("owner_" + decision), candidate_id);
    const page = await request(url.pathname + url.search, { headers: { cookie } });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /查看原申请和影响范围/);
    const revision = url.searchParams.get("revision");
    const make = (d, m) => post(c, "confirmations", { candidate_id, decision: d, owner_review: m });
    assert.equal((await make(decision === "approve" ? "reject" : "approve", revision)).status, 403);
    assert.equal((await make(decision, "0".repeat(64))).status, 403);
    const response = await make(decision, revision);
    assert.equal(response.status, 201, kind);
    const locator = "/merchant/api/v1/confirmations/by-ref/" + (await response.json()).request_ref;
    assert.equal((await request(locator)).status, 401);
    const descriptor = await (await request(locator, { headers: { cookie } })).json();
    assert.equal(descriptor.snapshot.owner_review, revision);
    assert.equal(descriptor.snapshot.owner_kind, kind);
    assert.deepEqual(descriptor.snapshot.arguments, entry.arguments);
    if (kind === "grant_revoke")
      assert.deepEqual(
        [
          descriptor.snapshot.owner_target.subject_id,
          descriptor.snapshot.owner_target.grant_action,
          descriptor.snapshot.owner_target.resource_selector,
        ],
        ["operator:old", "broadcast.draft", "merchant"],
      );
    return descriptor;
  };
  const sign = (descriptor, expected) =>
    signOneDecision({ descriptor, expected, device, credentialId, cookie, session });
  const decide = async (entry, decision = "approve") => {
    const d = await prepare(entry, decision);
    await sign(d, 202);
    const deadline = Date.now() + 20000;
    let result;
    do {
      result = await lookup(entry);
      if (["succeeded", "failed"].includes(result.operation_status)) break;
      await delay(150);
    } while (Date.now() < deadline);
    assert.equal(result.operation_status, "succeeded", entry.kind);
    assert.equal(result.decision, decision);
    if (decision === "approve") {
      assert.equal(result.owner_recorded, entry.kind);
      assert.equal(result.changed_since, false);
    } else assert.equal(result.owner_recorded, undefined);
    assert.deepEqual(await lookup(entry), result);
    entry.result = result;
  };
  await decide(cases.decline, "reject");
  await decide(cases.publish);
  for (const [first, conflict] of [
    [cases.revise, cases.stale],
    [cases.create, cases.superseded],
  ]) {
    const frozen = await prepare(conflict, "approve");
    await decide(first);
    assert.equal((await lookup(conflict)).owner_hold, "OWNER_TARGET_CHANGED");
    await sign(frozen, 403);
    await decide(conflict, "reject");
  }
  await restart();
  await decide(cases.withdraw);
  await decide(cases.revoke);
  const none = await find("grant_revoke");
  assert.equal(none.status, "no_pending_match");
  assert.equal(none.candidate_id, undefined);
  console.log("PASS full pending lookup: unique original, ambiguous grants, no false completion");
  const verify = (db) => {
    const feed = (id) =>
      db
        .prepare(
          "SELECT body,status,revision FROM merchant_broadcasts WHERE merchant_id=? AND broadcast_id=?",
        )
        .get(owner, id);
    const grant = (id) =>
      db
        .prepare(
          "SELECT action,resource_selector_json,revoked_at FROM merchant_operator_grants WHERE merchant_id=? AND subject_id=?",
        )
        .all(owner, id);
    assert.equal(feed(cases.decline.arguments.broadcast_id), undefined);
    assert.deepEqual(
      { ...feed(cases.publish.arguments.broadcast_id) },
      { body: "模拟独立动态 publish", status: "published", revision: 1 },
    );
    assert.deepEqual(
      { ...feed(cases.revise.arguments.broadcast_id) },
      { body: "修订后的正文 revise", status: "published", revision: 2 },
    );
    assert.equal(feed(cases.withdraw.arguments.broadcast_id).status, "withdrawn");
    assert.equal(feed(cases.withdraw.arguments.broadcast_id).revision, 2);
    assert.equal(grant("operator:stock").length, 1);
    const current = grant("operator:stock")[0];
    assert.equal(current.action, "product.read");
    assert.equal(current.revoked_at, null);
    assert.deepEqual(JSON.parse(current.resource_selector_json), {
      kind: "sku_ids",
      sku_ids: ["SKU-1"],
    });
    assert.ok(grant("operator:old")[0].revoked_at);
    for (const entry of Object.values(cases)) {
      assert.deepEqual(
        db
          .prepare(
            "SELECT operation_id FROM workbench_approval_decisions WHERE merchant_id=? AND candidate_id=?",
          )
          .all(owner, entry.candidate_id)
          .map((r) => r.operation_id),
        [entry.result.operation_id],
      );
    }
    return true;
  };
  const db = new DatabaseSync(c.database, { readOnly: true });
  try {
    verify(db);
  } finally {
    db.close();
  }
  console.log(
    "PASS eight legacy approvals: three public feed changes, two scoped grants, three rejections, two stale decisions held",
  );
  return {
    verify,
    readback: async (grant) => {
      for (const entry of Object.values(cases))
        assert.deepEqual(await lookup(entry, "status", grant), entry.result);
    },
  };
}
