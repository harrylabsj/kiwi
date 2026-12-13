import { expect, it, vi } from "vitest";
import {
  contentHash,
  type WriteApprovalCandidate,
} from "../src/agent/merchant/action-candidate.js";
import { linkedReview, linkedProjection } from "../src/merchant/linked-review.js";
import { promotionSnapshot } from "../src/merchant/promotion-executors.js";
import type { PromotionProjection } from "../src/merchant/promotion-store.js";
import { runApproval } from "../src/workbuddy-adapter/approval.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";

const owner = "owner",
  merchant = "shop",
  id = "act_11111111-2222-3333-4444-555555555555",
  second = "act_22222222-2222-3333-4444-555555555555";
const now = "2026-12-13T10:00:00.000Z";
type Data = Record<string, unknown>;
function example(broadcast = false) {
  const row = {
    promotion_id: "prm_" + "a".repeat(22),
    status: broadcast ? "published" : "draft",
    sku_refs: ["TEST"],
    revision: broadcast ? 2 : 1,
    rule: { kind: "limited_price", unit_price: { currency: "CNY", amount_minor: "200" } },
    audience: "public",
    starts_at: now,
    ends_at: "2026-12-30T12:00:00.000Z",
    approval_ref: broadcast ? "op" : null,
  } as PromotionProjection;
  const auth = {
    actor_id: owner,
    actor_role: "owner",
    action: "broadcast.draft",
    authorization_generation: 0,
    matched_grant_ids: [] as string[],
  };
  const w = {
    workflow_id: "pwf_" + "x".repeat(22),
    promotion_id: row.promotion_id,
    promotion_candidate_id: id,
    broadcast_requested: true,
    broadcast_candidate_id: broadcast ? second : null,
    promotion_revision: broadcast ? 2 : null,
    status: broadcast ? ("broadcast_pending" as const) : ("promotion_pending" as const),
    last_error: null,
    created_at: now,
    updated_at: now,
  };
  const input: Data = {
    kind: "promotion_notice",
    title: "Private test draft",
    body: "Original\nnotice",
    sku_refs: ["TEST"],
    audience: "public",
    promotion_ref: row.promotion_id,
  };
  const entry = { workflow: w, broadcast: input, broadcastAuthorization: auth };
  const list = [entry];
  const ctx: Parameters<typeof linkedReview>[1] = {
    actor: owner,
    merchant,
    clock: { assertTimeSensitiveWritesAllowed: vi.fn() },
    workflows: { get: () => w, listForRecovery: () => list },
    feed: { getBroadcast: () => undefined },
    promotions: { getPromotion: () => row },
    now: () => Date.parse(now),
    approvedPromotion: (key, op) => key === id && op === "op",
  };
  const broadcast_id = "bct_" + "y".repeat(22);
  const args: Data = broadcast
    ? {
        broadcast_id,
        input: structuredClone(input),
        workflow_id: w.workflow_id,
        authorization: { ...auth },
      }
    : {
        promotion_id: row.promotion_id,
        expected_revision: 1,
        workflow_id: w.workflow_id,
        broadcast_authorization: { ...auth },
      };
  const preconditions = broadcast ? { broadcast_id, exists: false } : promotionSnapshot(row);
  const candidate: WriteApprovalCandidate = {
    candidate_id: broadcast ? second : id,
    principal_id: owner,
    status: "pending_approval",
    risk: broadcast ? "broadcast_publish" : "promotion_publish",
    tool: broadcast ? "kiwi_workbench_broadcast_publish" : "kiwi_workbench_promotion_publish",
    created_at: now,
    updated_at: now,
    expires_at: "2099-01-01T00:00:00Z",
    arguments: args,
    arguments_hash: contentHash(args),
    preconditions,
    preconditions_hash: contentHash(preconditions),
  };
  const read = () => linkedReview(candidate, ctx);
  return { ctx, row, candidate, w, input, read, list, auth };
}

it.each([true, false])(
  "requires exact owner, proposal, workflow and payload at both stages (%s)",
  (broadcast) => {
    const f = example(broadcast);
    const original = f.read()!;
    expect(original.approve).toMatch(/^[0-9a-f]{64}$/);
    expect(original.reject).not.toBe(original.approve);
    expect(JSON.stringify(linkedProjection(original))).not.toMatch(
      /Original|TEST|pwf_|prm_|owner|Private/,
    );
    f.input.body = "changed";
    if (broadcast) expect(f.read()).toBeUndefined();
    else expect(f.read()?.approve).not.toBe(original.approve);
    f.input.body = "Original\nnotice";
    f.auth.actor_id = "other";
    expect(f.read()).toBeUndefined();
    f.auth.actor_id = owner;
    f.candidate.principal_id = "other";
    expect(f.read()).toBeUndefined();
    f.candidate.principal_id = owner;
    f.candidate.arguments_hash = "other";
    expect(f.read()).toBeUndefined();
  },
);
it.each([
  { audience: "targeted" },
  { sku_refs: ["OTHER"] },
  { body: "hidden\u202etext" },
  { recipient: "someone" },
  { promotion_ref: "other" },
  { title: "" },
  { body: "a".repeat(4001) },
])("cannot broaden the original public notice %#", (change) => {
  const f = example();
  Object.assign(f.input, change);
  expect(f.read()).toBeUndefined();
});
it("blocks approval when another request could be triggered or the parent decision is unverified", () => {
  const f = example();
  f.list.push({ ...f.list[0]!, workflow: { ...f.w, workflow_id: "different" } });
  expect(f.read()).toMatchObject({
    approve: undefined,
    reject: expect.any(String),
    hold: "LINKED_WORKFLOW_CONFLICT",
  });
  const b = example(true);
  b.ctx.approvedPromotion = () => false;
  expect(b.read()).toMatchObject({ approve: undefined, hold: "LINKED_PROMOTION_CHANGED" });
});
it("keeps rejection available when time or the original activity can no longer be confirmed", () => {
  const f = example(true);
  f.ctx.clock.assertTimeSensitiveWritesAllowed = () => {
    throw Error();
  };
  expect(f.read()).toMatchObject({
    hold: "LINKED_CLOCK_UNVERIFIED",
    approve: undefined,
    reject: expect.any(String),
  });
  f.row.status = "withdrawn";
  expect(f.read()?.hold).toBe("LINKED_PROMOTION_CHANGED");
  const p = example();
  p.input.effective_until = "2027-01-01T01:00:00Z";
  expect(p.read()?.hold).toBe("LINKED_TIME_INVALID");
});
it.each([true, false])(
  "chat never chooses the next stage, writes a decision or forwards draft content (%s)",
  (broadcast) => {
    const f = example(broadcast),
      c = f.candidate;
    const item: Data = {
      candidate_id: c.candidate_id,
      tool: c.tool,
      risk: c.risk,
      expires_at: c.expires_at,
      candidate_status: c.status,
      ...linkedProjection(f.read()!),
      ...f.input,
      owner_url: "https://other.example/",
    };
    const callTool = vi.fn(async () => ({
      isError: false,
      text: "",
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
    const ask = (action: string) =>
      runApproval(store, binding, { action, candidate_id: c.candidate_id });
    return (async () => {
      const stage = broadcast ? "broadcast" : "promotion";
      expect(await ask("status")).toMatchObject({ status: "verified", linked_stage: stage });
      for (const choice of ["approval", "rejection"]) {
        const r = await ask("review_linked_" + stage + "_" + choice);
        expect(r.status).toBe("awaiting_owner");
        expect(r.owner_url).toContain(
          "https://example.com/merchant/trusted/review?linked_" + stage + "_",
        );
        expect(JSON.stringify(r)).not.toMatch(/Original|Private|TEST|other\.example/);
      }
      expect((await ask("review_promotion_approval")).status).toBe("blocked");
      expect(
        (
          await ask(
            broadcast ? "review_linked_promotion_approval" : "review_linked_broadcast_approval",
          )
        ).status,
      ).toBe("blocked");
      delete item.linked_approve;
      item.linked_hold = "LINKED_DRAFT_AUTH_CHANGED";
      expect(await ask("status")).toMatchObject({
        status: "verified",
        linked_hold: "LINKED_DRAFT_AUTH_CHANGED",
      });
      expect(await ask("review_linked_" + stage + "_approval")).toEqual({
        status: "blocked",
        code: "LINKED_DRAFT_AUTH_CHANGED",
      });
      expect(await ask("review_linked_" + stage + "_rejection")).toMatchObject({
        status: "awaiting_owner",
        decision: "reject",
      });
      delete item.linked_hold;
      item.linked_approve = item.linked_reject;
      expect((await ask("status")).status).toBe("unknown");
      for (const args of callTool.mock.calls)
        expect(args).toEqual([
          "kiwi_merchant_store_activity",
          { section: "approvals", candidate_id: c.candidate_id },
        ]);
    })();
  },
);

it("old versions write an empty reason by default", () => {
  const f = example();
  f.candidate.arguments.reason = "";
  f.candidate.arguments_hash = contentHash(f.candidate.arguments);
  expect(f.read()?.approve).toMatch(/^[0-9a-f]{64}$/);
});

it("does not treat a pending or mismatched receipt as a public feed write", async () => {
  const item: Data = {
    tool: "kiwi_workbench_broadcast_publish",
    candidate_id: second,
    candidate_status: "executed",
    risk: "broadcast_publish",
    decision: "approve",
    operation_id: "wop_" + "a".repeat(32),
    operation_status: "succeeded",
    expires_at: now,
    feed_recorded: true,
  };
  const store = {
    ensureToken: async () => ({ scope: ["merchant:read", "merchant:activity-read"] }),
    clientFor: async () => ({
      listTools: async () => [],
      callTool: async () => ({
        isError: false,
        text: "",
        structuredContent: {
          source: "store-operations",
          section: "approvals",
          total: 1,
          items: [item],
          next_cursor: null,
        },
      }),
    }),
  };
  const binding = createFixedInstanceBinding({ instanceUrl: "https://example.com/mcp" });
  const ask = () => runApproval(store, binding, { action: "status", candidate_id: second });
  expect(await ask()).toMatchObject({ status: "verified", feed_recorded: true });
  item.operation_status = "running";
  expect(await ask()).toMatchObject({ status: "unknown" });
  item.operation_status = "succeeded";
  item.tool = "kiwi_workbench_promotion_publish";
  item.risk = "promotion_publish";
  expect((await ask()).status).toBe("unknown");
  delete item.feed_recorded;
  item.linked_candidate_id = id;
  expect((await ask()).linked_candidate_id).toBe(id);
  item.linked_candidate_id = second;
  expect((await ask()).status).toBe("unknown");
  item.linked_candidate_id = id;
  item.linked_partial = true;
  expect((await ask()).status).toBe("unknown");
  delete item.linked_candidate_id;
  expect((await ask()).linked_partial).toBe(true);
});

it.each([false, true])(
  "操作员拟稿须核对原授权、全部促销商品及授权代次，审批和执行均适用 %s",
  (broadcast) => {
    const f = example(broadcast);
    const subject = "operator:limited",
      noticeId = "mgr_" + "a".repeat(22),
      productId = "mgr_" + "b".repeat(22);
    const freeze = () => {
      f.candidate.arguments[broadcast ? "authorization" : "broadcast_authorization"] =
        structuredClone(f.auth);
      f.candidate.arguments_hash = contentHash(f.candidate.arguments);
    };
    Object.assign(f.auth, {
      actor_id: subject,
      actor_role: "operator",
      matched_grant_ids: [noticeId],
      authorization_generation: 4,
    });
    freeze();
    const noApproval = {
      hold: "LINKED_DRAFT_AUTH_CHANGED",
      approve: undefined,
      reject: expect.any(String),
    };
    expect(f.read()).toMatchObject(noApproval);
    let notice = { authorized: true, grantIds: [noticeId], generation: 4 };
    let product = { authorized: true, grantIds: [productId], generation: 4 };
    const authorizeSubject = vi.fn((shop: string, actor: string, request: { action: string }) => {
      expect(shop).toBe(merchant);
      expect(actor).toBe(subject);
      if (request.action === "broadcast.draft") {
        expect(request).toEqual({ action: "broadcast.draft", resourceType: "merchant" });
        return notice;
      }
      expect(request).toEqual({
        action: "product.draft",
        resourceType: "product",
        resourceIds: ["TEST"],
      });
      return product;
    });
    f.ctx.grants = { authorizeSubject };
    const initial = f.read()!;
    expect(initial.approve).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(linkedProjection(initial))).not.toMatch(
      /operator:|mgr_|Private|Original|TEST/,
    );
    f.ctx.resumingApproval = true;
    f.candidate.status = "approved";
    expect(f.read()?.approve).toBe(initial.approve);
    for (const change of [
      { authorized: false },
      { generation: 5 },
      { grantIds: [] },
      { grantIds: ["mgr_" + "c".repeat(22)] },
    ]) {
      notice = { authorized: true, generation: 4, grantIds: [noticeId], ...change };
      expect(f.read()).toMatchObject(noApproval);
      expect(f.read()?.reject).toBe(initial.reject);
    }
    notice = { authorized: true, generation: 4, grantIds: [noticeId] };
    product = { ...product, authorized: false };
    expect(f.read()).toMatchObject(noApproval);
    product = { authorized: true, generation: 4, grantIds: ["mgr_" + "d".repeat(22)] };
    expect(f.read()?.approve).not.toBe(initial.approve);
    f.ctx.grants = {
      authorizeSubject: () => {
        throw Error("offline");
      },
    };
    expect(f.read()).toMatchObject(noApproval);
    for (const patch of [
      { actor_role: "viewer" },
      { actor_id: owner },
      { actor_id: "other\ninvalid" },
      { matched_grant_ids: [] },
      { matched_grant_ids: [noticeId, noticeId] },
      { matched_grant_ids: ["unknown"] },
    ]) {
      Object.assign(
        f.auth,
        { actor_id: subject, actor_role: "operator", matched_grant_ids: [noticeId] },
        patch,
      );
      freeze();
      expect(f.read()).toBeUndefined();
    }
  },
);
