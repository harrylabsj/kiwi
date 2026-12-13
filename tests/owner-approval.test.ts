import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import {
  contentHash,
  type WriteApprovalCandidate,
} from "../src/agent/merchant/action-candidate.js";
import { ownerReview, ownerReceipt } from "../src/merchant/owner-approval.js";
import { MerchantFeedStore } from "../src/merchant/feed-store.js";
import { MerchantGrantStore } from "../src/merchant/grant-store.js";
import { createVerifiedActorContext } from "../src/merchant/application/actor.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { runApproval } from "../src/workbuddy-adapter/approval.js";
import { broadcastPrecondition } from "../src/merchant/feed-executors.js";

type Data = Record<string, unknown>;
const dbs: DatabaseSync[] = [];
const now = "2026-12-13T12:00:00.000Z",
  expires = "2099-01-01T00:00:00.000Z";
const id = "act_12345678-1111-2222-3333-444444444444",
  merchant = "local",
  actor = "owner",
  subject = "operator:fixture";
const b = "bct_" + "x".repeat(22),
  op = "wop_" + "b".repeat(32);
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
function setup() {
  const db = new DatabaseSync(":memory:");
  dbs.push(db);
  const feed = new MerchantFeedStore({ db, cursorKey: Buffer.alloc(32, 3), now: () => now });
  const grants = new MerchantGrantStore({ db, now: () => now });
  const responsible = createVerifiedActorContext({
    role: "owner",
    merchantId: merchant,
    actorId: actor,
    requestId: "test",
    generation: 1,
    expiresAt: expires,
    authMethod: "service-identity",
  });
  const ctx = {
    feed,
    grants,
    actor,
    merchant,
    clock: { assertTimeSensitiveWritesAllowed: vi.fn() },
    now: () => Date.parse(now),
  };
  return { db, ctx, responsible };
}
function candidate(kind: string, args: Data, preconditions: Data): WriteApprovalCandidate {
  return {
    candidate_id: id,
    principal_id: actor,
    tool: "kiwi_workbench_" + kind,
    risk: kind.startsWith("grant") ? "authorization_change" : "broadcast_publish",
    arguments: args,
    arguments_hash: contentHash(args),
    preconditions,
    preconditions_hash: contentHash(preconditions),
    status: "pending_approval",
    created_at: now,
    updated_at: now,
    expires_at: expires,
  };
}
const input = { kind: "notice", title: "Test", body: "Private draft", audience: "public" as const };
const authorization = {
  actor_id: actor,
  actor_role: "owner",
  action: "broadcast.draft",
  matched_grant_ids: [],
  authorization_generation: 0,
};
const publish = (fields: Data = {}) =>
  candidate(
    "broadcast_publish",
    { broadcast_id: b, authorization, input, ...fields },
    { broadcast_id: b, exists: false },
  );
const create = (fields: Data = {}) =>
  candidate(
    "grant_create",
    {
      owner_actor_id: actor,
      subject_id: subject,
      grant_action: "product.read",
      resource_selector: ["SKU-1"],
      resource_type: "product",
      expires_at: expires,
      ...fields,
    },
    { subject_id: subject, authorization_generation: 0 },
  );
it.each([
  { owner_actor_id: "other" },
  { subject_id: "other" },
  { resource_selector: "merchant" },
  { resource_type: "merchant" },
  { resource_selector: [] },
  { resource_selector: ["SKU-1", "SKU-1"] },
  { resource_selector: ["SKU-1\n"] },
  { grant_action: "unknown" },
  { expires_at: "2027-01-01" },
  { override: true },
])("refuses ambiguous or mismatched grant scope %#", (args) => {
  const { ctx } = setup();
  expect(ownerReview(create(args), ctx)).toBeUndefined();
});
it("shop-wide actions cannot be disguised as limited grants", () => {
  const { ctx } = setup();
  const a = { grant_action: "broadcast.draft" };
  expect(ownerReview(create(a), ctx)).toBeUndefined();
  expect(
    ownerReview(create({ ...a, resource_selector: "merchant", resource_type: "merchant" }), ctx)
      ?.kind,
  ).toBe("grant_create");
  const expired = ownerReview(create({ expires_at: now }), ctx);
  expect(expired?.approve).toBeUndefined();
  expect(expired?.reject).toBeTruthy();
});
it.each([
  { workflow_id: "pwf_" + "x".repeat(22) },
  { input: { ...input, promotion_ref: "other" } },
  { input: { ...input, audience: "targeted" } },
  { input: { ...input, recipients: ["someone"] } },
  { input: { ...input, body: "a\u202eb" } },
  { authorization: { ...authorization, actor_id: "other" } },
  { input: { ...input, sku_refs: ["SKU", "SKU"] } },
  { input: { ...input, effective_until: "invalid" } },
])("independent decisions cannot consume other workflows or hidden recipients %#", (args) => {
  const { ctx } = setup();
  expect(ownerReview(publish(args), ctx)).toBeUndefined();
});
it("checks grant revocation at approval time and still offers rejection", () => {
  const { ctx, responsible } = setup();
  const grant = ctx.grants.createGrant(responsible, {
    subjectId: subject,
    action: "broadcast.draft",
    resourceType: "merchant",
    resourceSelector: "merchant",
    expiresAt: expires,
  });
  const c = publish({
    authorization: {
      ...authorization,
      actor_id: subject,
      actor_role: "operator",
      matched_grant_ids: [grant.grant_id],
      authorization_generation: grant.authorization_generation,
    },
  });
  expect(ownerReview(c, ctx)?.approve).toBeTruthy();
  ctx.grants.revokeGrant(responsible, grant.grant_id);
  expect(ownerReview(c, ctx)).toMatchObject({
    hold: "OWNER_DRAFT_AUTH_CHANGED",
    approve: undefined,
    reject: expect.any(String),
  });
});
it("requires an original, current candidate and a matching committed feed receipt", () => {
  const { ctx } = setup();
  const c = publish();
  const view = ownerReview(c, ctx)!;
  expect(view.approve).not.toBe(view.reject);
  expect(ownerReview({ ...c, principal_id: "other" }, ctx)).toBeUndefined();
  expect(ownerReview({ ...c, status: "rejected" }, ctx)).toBeUndefined();
  expect(ownerReview({ ...c, arguments_hash: "changed" }, ctx)).toBeUndefined();
  expect(() => ownerReceipt(c, op, ctx)).toThrow();
  ctx.feed.publishWithId(merchant, b, input, {
    operationId: op,
    operationKind: "broadcast_publish",
    requestHash: contentHash(input),
  });
  expect(ownerReceipt(c, op, ctx)).toEqual({
    owner_recorded: "broadcast_publish",
    changed_since: false,
  });
  const revise = candidate(
    "broadcast_revise",
    { authorization, broadcast_id: b, expected_revision: 1, input: { ...input, title: "New" } },
    broadcastPrecondition(ctx.feed.getBroadcast(merchant, b)),
  );
  expect(ownerReview(revise, ctx)?.approve).toBeTruthy();
  ctx.feed.withdraw(merchant, b, 1);
  expect(ownerReview(revise, ctx)?.hold).toBe("OWNER_TARGET_CHANGED");
  expect(ownerReceipt(c, op, ctx)?.changed_since).toBe(true);
  expect(() => ownerReceipt(revise, op, ctx)).toThrow();
});
it("checks the exact operator, action, SKU set and grant generation, including a later revocation", () => {
  const { ctx, responsible } = setup(),
    c = create();
  const issued = ctx.grants.createGrant(
    responsible,
    {
      subjectId: subject,
      action: "product.read",
      resourceType: "product",
      resourceSelector: ["SKU-1"],
      expiresAt: expires,
    },
    { operationId: op, operationKind: "grant_create", requestHash: contentHash(c.arguments) },
  );
  expect(ownerReceipt(c, op, ctx)).toEqual({
    owner_recorded: "grant_create",
    changed_since: false,
  });
  expect(() => ownerReceipt(create({ resource_selector: ["SKU-2"] }), op, ctx)).toThrow();
  const revoke = candidate(
    "grant_revoke",
    { owner_actor_id: actor, grant_id: issued.grant_id },
    {
      subject_id: subject,
      grant_id: issued.grant_id,
      grant_version: issued.grant_version,
      authorization_generation: issued.authorization_generation,
      revoked_at: null,
    },
  );
  const review = ownerReview(revoke, ctx)!;
  expect(review.target).toMatchObject({
    subject_id: subject,
    grant_action: "product.read",
    resource_selector: ["SKU-1"],
    expires_at: expires,
  });
  ctx.grants.revokeGrant(responsible, issued.grant_id);
  expect(ownerReview(revoke, ctx)?.approve).toBeUndefined();
  expect(ownerReceipt(c, op, ctx)?.changed_since).toBe(true);
});
it("exposes only read-only status and the original owner URL for the exact action", async () => {
  const item: Data = {
    candidate_id: id,
    tool: "kiwi_workbench_grant_create",
    risk: "authorization_change",
    expires_at: expires,
    candidate_status: "pending_approval",
    owner_kind: "grant_create",
    owner_approve: "1".repeat(64),
    owner_reject: "2".repeat(64),
    body: "Private draft",
    subject_id: subject,
    owner_url: "https://other.example",
  };
  const callTool = vi.fn(async () => ({
    text: "",
    isError: false,
    structuredContent: {
      source: "store-operations",
      section: "approvals",
      total: 1,
      items: [item],
      next_cursor: null,
    },
  }));
  const store = {
    ensureToken: async () => ({ scope: ["merchant:read", "merchant:activity-read"] }),
    clientFor: async () => ({ callTool, listTools: async () => [] }),
  };
  const binding = createFixedInstanceBinding({ instanceUrl: "https://example.com/mcp" });
  const ask = (action: string) => runApproval(store, binding, { candidate_id: id, action });
  expect((await ask("status")).owner_url).toBeUndefined();
  expect((await ask("review_grant_revoke_approval")).status).toBe("blocked");
  expect((await ask("review_broadcast_publish_approval")).status).toBe("blocked");
  const reply = await ask("review_grant_create_approval");
  expect(reply.owner_url).toContain(
    "https://example.com/merchant/trusted/review?owner_approve=" + id,
  );
  expect(JSON.stringify(reply)).not.toMatch(/Private draft|operator:|other\.example/);
  item.owner_hold = "OWNER_TARGET_CHANGED";
  expect((await ask("status")).status).toBe("unknown");
  delete item.owner_approve;
  expect((await ask("review_grant_create_approval")).status).toBe("blocked");
  expect((await ask("review_grant_create_rejection")).status).toBe("awaiting_owner");
  for (const args of callTool.mock.calls)
    expect(args).toEqual([
      "kiwi_merchant_store_activity",
      { section: "approvals", candidate_id: id },
    ]);
});

it("distinguishes a recorded expired notice from a changed body under the same revision", () => {
  const { ctx, db } = setup();
  const end = "2026-12-13T12:01:00.000Z";
  const c = publish({ input: { ...input, effective_until: end } });
  ctx.feed.publishWithId(
    merchant,
    b,
    { ...input, effectiveUntil: end },
    { operationId: op, operationKind: "broadcast_publish", requestHash: contentHash(c.arguments) },
  );
  expect(ownerReceipt(c, op, ctx)?.changed_since).toBe(false);
  expect(ownerReceipt(c, op, { ...ctx, now: () => Date.parse(end) })?.changed_since).toBe(true);
  db.prepare(
    "UPDATE merchant_broadcasts SET body='different' WHERE merchant_id=? AND broadcast_id=?",
  ).run(merchant, b);
  expect(() => ownerReceipt(c, op, ctx)).toThrow("Unverified");
});
