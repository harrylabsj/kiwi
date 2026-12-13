import { expect, it, vi } from "vitest";
import type { WriteApprovalCandidate } from "../src/agent/merchant/action-candidate.js";
import { readStoreActivity, type StoreActivitySource } from "../src/mcp/store-activity.js";
import { runApproval } from "../src/workbuddy-adapter/approval.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
const origin = createFixedInstanceBinding({ instanceUrl: "https://local.example/mcp" });
const query = { section: "approvals", pending_kind: "grant_revoke" };
const find = { action: "find_pending", kind: "grant_revoke" };
type Data = Record<string, unknown>;
function fixture() {
  const rows = Array.from({ length: 19 }, (_, i): WriteApprovalCandidate => ({
    candidate_id: "act_11111111-2222-3333-4444-" + String(i).padStart(12, "0"),
    principal_id: "owner",
    tool: i === 18 ? "kiwi_workbench_grant_revoke" : "kiwi_workbench_grant_create",
    status: "pending_approval",
    risk: "authorization_change",
    created_at: "2026-12-12T00:00:00Z",
    updated_at: "2026-12-12T00:00:00Z",
    expires_at: "2099-01-01T00:00:00Z",
    arguments: { subject_id: "private-operator" },
    arguments_hash: "private",
    preconditions: {},
    preconditions_hash: "private",
  }));
  const single = vi.fn((id: string) => {
    const row = rows.find((r) => r.candidate_id === id)!;
    return {
      candidate_id: id,
      tool: row.tool,
      risk: row.risk,
      candidate_status: row.status,
      expires_at: row.expires_at,
      owner_approve: "private-approve",
      owner_reject: "private-reject",
      ...row.arguments,
    };
  });
  const source: StoreActivitySource = {
    merchantId: "shop",
    ownerPrincipalId: "owner",
    operations: {} as StoreActivitySource["operations"],
    pending: () => rows,
    approval: single,
  };
  const fetch = () => readStoreActivity(source, query);
  const callTool = vi.fn(async (name: string, args: Data) => ({
    text: "",
    isError: false,
    structuredContent: readStoreActivity(source, args) as Data,
  }));
  const ensureToken = vi.fn(async () => ({
    access_token: "local",
    scope: ["merchant:read", "merchant:activity-read"],
  }));
  const run = (input: Data = find) =>
    runApproval(
      { ensureToken, clientFor: async () => ({ listTools: async () => [], callTool }) },
      origin,
      input,
    );
  return { rows, source, single, fetch, callTool, ensureToken, run };
}
it("finds the only match beyond the first page and returns only a read receipt", async () => {
  const f = fixture();
  const answer = await f.run();
  expect(f.callTool.mock.calls).toEqual([["kiwi_merchant_store_activity", query]]);
  expect(f.single.mock.calls).toEqual([[f.rows[18]!.candidate_id]]);
  expect(answer).toMatchObject({
    status: "verified",
    candidate_id: f.rows[18]!.candidate_id,
    candidate_status: "pending_approval",
    checked_pending: 19,
    matches: 1,
  });
  expect(JSON.stringify([answer, f.fetch()])).not.toMatch(
    /private|owner_url|owner_approve|owner_reject|subject_id/,
  );
});
it("does not choose among duplicates or treat absence as success", async () => {
  const f = fixture();
  expect(await f.run({ ...find, kind: "grant_create" })).toMatchObject({
    status: "ambiguous",
    matches: 18,
    checked_pending: 19,
  });
  f.rows[18]!.status = "executed";
  expect(await f.run()).toMatchObject({
    status: "no_pending_match",
    matches: 0,
    checked_pending: 18,
  });
  f.rows[18]!.status = "pending_approval";
  f.rows[18]!.expires_at = "2000-01-01T00:00:00Z";
  expect((await f.run()).status).toBe("no_pending_match");
  expect(f.single).not.toHaveBeenCalled();
});
it.each([
  { section: "orders" },
  { cursor: "0" },
  { limit: 1 },
  { candidate_id: "act_11111111-2222-3333-4444-000000000018" },
  { pending_kind: "grant" },
  { decision: "approve" },
])("refuses mixed scope and caller-controlled pagination %#", (input) => {
  const f = fixture();
  expect(() => readStoreActivity(f.source, { ...query, ...input })).toThrow();
  expect(f.single).not.toHaveBeenCalled();
});
it("withholds results on wrong principals, repeated IDs or a changed single receipt", async () => {
  const f = fixture();
  f.rows[0]!.principal_id = "another";
  expect((await f.run()).status).toBe("unknown");
  f.rows[0]!.principal_id = "owner";
  f.rows[0]!.candidate_id = f.rows[1]!.candidate_id;
  expect((await f.run()).status).toBe("unknown");
  f.rows.shift();
  f.source.approval = () => ({ tool: "other" });
  expect((await f.run()).status).toBe("unknown");
});
it.each([
  { kind: "unknown" },
  { decision: "reject" },
  { candidate_id: "other" },
  { action: "approve" },
  { section: "orders" },
])("cannot use the type lookup to request a decision %#", (args) => {
  const f = fixture();
  return f.run({ ...find, ...args }).then((r) => {
    expect(r.status).toBe("invalid");
    expect(f.callTool).not.toHaveBeenCalled();
  });
});
it.each([
  { pending_kind: undefined },
  { pending_kind: "grant_create" },
  { checked_pending: 0 },
  { total: 0 },
  { next_cursor: "10" },
  { observed_at: "invalid" },
  { truncated: true },
])("does not accept a legacy or incomplete list response %#", (patch) => {
  const f = fixture();
  f.callTool.mockResolvedValueOnce({
    text: "",
    isError: false,
    structuredContent: { ...f.fetch(), ...patch },
  });
  return f.run().then((r) => expect(r.status).toBe("unknown"));
});
it("does not continue across lost permission or a changed login", async () => {
  const f = fixture();
  f.ensureToken.mockResolvedValueOnce({ scope: ["merchant:read"], access_token: "first" });
  expect((await f.run()).status).toBe("blocked");
  expect(f.callTool).not.toHaveBeenCalled();
  f.ensureToken.mockResolvedValueOnce({
    scope: ["merchant:read", "merchant:activity-read"],
    access_token: "different",
  });
  expect((await f.run()).status).toBe("unknown");
});
