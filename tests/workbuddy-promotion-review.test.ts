import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { runApproval } from "../src/workbuddy-adapter/approval.js";
import {
  contentHash,
  type WriteApprovalCandidate,
} from "../src/agent/merchant/action-candidate.js";
import { MerchantPromotionStore } from "../src/merchant/promotion-store.js";
import { PromotionBroadcastWorkflowStore } from "../src/merchant/promotion-broadcast-workflow.js";
import { createPromotionExecutors, PROMOTION_TOOLS } from "../src/merchant/promotion-executors.js";
import { promotionReviews } from "../src/merchant/promotion-review.js";

const owner = "merchant-agent:local",
  merchant = "local";
const id = "act_11111111-2222-3333-4444-555555555555";
const now = "2026-12-13T04:00:00Z";
const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
async function fixture(withdraw = false, broadcast = false) {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const promotions = new MerchantPromotionStore({ db, now: () => now });
  const workflows = new PromotionBroadcastWorkflowStore({ db, now: () => now });
  const { promotion_id } = promotions.createDraft(merchant, {
    skuRefs: ["SPECIAL-1", "SPECIAL-2"],
    rule: { kind: "limited_price", unit_price: { currency: "CNY", amount_minor: "1723" } },
    starts: "2026-12-14T00:00:00Z",
    ends: "2026-12-15T00:00:00Z",
    timezone: "UTC",
    audience: "public",
  });
  const args: Record<string, unknown> = {
    promotion_id,
    expected_revision: withdraw ? 2 : 1,
    reason: "private-reason",
  };
  if (withdraw)
    promotions.publish(merchant, promotion_id, 1, { publishedBy: owner, approvalRef: "earlier" });
  else {
    const w = workflows.create({
      merchantId: merchant,
      promotionId: promotion_id,
      ...(broadcast ? { broadcast: { text: "private" } } : {}),
    });
    workflows.bindPromotionCandidate(merchant, w.workflow_id, id);
    args.workflow_id = w.workflow_id;
  }
  const tool = withdraw ? PROMOTION_TOOLS.withdraw : PROMOTION_TOOLS.publish;
  const executor = createPromotionExecutors({
    merchantId: merchant,
    getStore: () => promotions,
  }).find((item) => item.tool === tool)!;
  const preconditions = await executor.readPreconditions(args);
  const candidate: WriteApprovalCandidate = {
    candidate_id: id,
    principal_id: owner,
    risk: "promotion_publish",
    status: "pending_approval",
    tool,
    created_at: now,
    updated_at: now,
    expires_at: "2099-01-01T00:00:00Z",
    arguments: args,
    arguments_hash: contentHash(args),
    preconditions,
    preconditions_hash: contentHash(preconditions),
  };
  const clock = { assertTimeSensitiveWritesAllowed: vi.fn() };
  const ctx = { promotions, workflows, clock, now: () => Date.parse(now) };
  const read = () => promotionReviews(candidate, merchant, owner, ctx);
  return { read, candidate, ctx, promotion_id };
}

it("exact pending activity only, separate locators and no exposure of promotion terms", async () => {
  const f = await fixture();
  const reviews = f.read();
  expect(reviews.promotion_approve).toMatch(/^[a-f0-9]{64}$/);
  expect(reviews.promotion_reject).toMatch(/^[a-f0-9]{64}$/);
  expect(reviews.promotion_approve).not.toEqual(reviews.promotion_reject);
  expect(JSON.stringify(reviews)).not.toMatch(/SPECIAL|private|prm_|amount_minor/);
  expect(f.read()).toEqual(reviews);
  expect(promotionReviews(f.candidate, "wrong", owner, f.ctx)).toEqual({});
  expect(promotionReviews(f.candidate, merchant, "wrong", f.ctx)).toEqual({});
  f.ctx.promotions.publish(merchant, f.promotion_id, 1, {
    publishedBy: owner,
    approvalRef: "another",
  });
  expect(f.read()).toEqual({});
});
it("unknown clock or ended sale prevents publication, but does not force approval", async () => {
  const f = await fixture();
  f.ctx.clock.assertTimeSensitiveWritesAllowed.mockImplementation(() => {
    throw Error("clock stale");
  });
  expect(f.read()).toEqual({
    promotion_reject: expect.any(String),
    promotion_hold: "PROMOTION_CLOCK_UNVERIFIED",
  });
  f.ctx.clock.assertTimeSensitiveWritesAllowed.mockReset();
  f.ctx.now = () => Date.parse("2026-12-16T00:00:00Z");
  expect(f.read()).toEqual({
    promotion_reject: expect.any(String),
    promotion_hold: "PROMOTION_ENDED",
  });
  const w = await fixture(true);
  w.ctx.clock.assertTimeSensitiveWritesAllowed.mockImplementation(() => {
    throw Error("clock stale");
  });
  expect(w.read().promotion_approve).toBeDefined();
});
it("no broadcast in the approved promotion or a competing workflow", async () => {
  expect((await fixture(false, true)).read()).toEqual({});
  const f = await fixture();
  f.ctx.workflows.create({
    merchantId: merchant,
    promotionId: f.promotion_id,
    broadcast: { text: "private" },
  });
  expect(f.read()).toEqual({
    promotion_reject: expect.any(String),
    promotion_hold: "PROMOTION_BROADCAST_PENDING",
  });
});
it.each(["changed", "tampered", "swapped", "broadcast", "expired", "risk", "decided"])(
  "holds %s",
  async (what) => {
    const { candidate: c, read } = await fixture();
    if (what === "changed") {
      c.preconditions.sku_refs = ["B"];
      c.preconditions_hash = contentHash(c.preconditions);
    }
    if (what === "tampered") c.arguments.reason = "other";
    if (what === "swapped") {
      c.arguments.workflow_id = "other";
      c.arguments_hash = contentHash(c.arguments);
    }
    if (what === "broadcast") {
      c.arguments.broadcast_authorization = {};
      c.arguments_hash = contentHash(c.arguments);
    }
    if (what === "expired") c.expires_at = now;
    if (what === "risk") c.risk = "other";
    if (what === "decided") c.status = "executed";
    expect(read()).toEqual({});
  },
);
it("can only ask for a review on the original store, never submit or mix operations", async () => {
  const f = await fixture(),
    c = f.candidate;
  const item: Record<string, unknown> = {
    candidate_id: id,
    tool: c.tool,
    risk: c.risk,
    candidate_status: c.status,
    expires_at: c.expires_at,
    ...f.read(),
    owner_url: "https://other.example",
    args: c.arguments,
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
  const ask = (action: string) => runApproval(store, binding, { candidate_id: id, action });
  const check = await ask("status");
  expect(JSON.stringify(check)).not.toMatch(
    /owner_url|promotion_approve|promotion_reject|private|prm_/,
  );
  for (const [action, d] of [
    ["review_promotion_approval", "approve"],
    ["review_promotion_rejection", "reject"],
  ] as const) {
    const r = await ask(action);
    expect(r.owner_url).toBe(
      "https://example.com/merchant/trusted/review?promotion_" +
        d +
        "=" +
        id +
        "&revision=" +
        item["promotion_" + d],
    );
    expect(r.status).toBe("awaiting_owner");
    expect(JSON.stringify(r)).not.toMatch(/private|prm_|other\.example/);
  }
  item.tool = "draft_product_change";
  expect((await ask("review_promotion_approval")).status).toBe("blocked");
  expect((await ask("approve")).status).toBe("invalid");
  expect(callTool).toHaveBeenCalledTimes(4);
  for (const args of callTool.mock.calls)
    expect(args).toEqual([
      "kiwi_merchant_store_activity",
      { section: "approvals", candidate_id: id },
    ]);
});
