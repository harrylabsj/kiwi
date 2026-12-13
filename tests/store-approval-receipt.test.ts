import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import {
  contentHash,
  WriteApprovalCandidateStore,
} from "../src/agent/merchant/action-candidate.js";
import { WorkbenchConfirmationStore } from "../src/http/merchant-management/webauthn-confirmation.js";
import { readApprovalReceipt } from "../src/merchant/approval-receipt.js";
import { runApproval } from "../src/workbuddy-adapter/approval.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";

const actor = "merchant-agent:a",
  merchant = "a",
  stamp = new Date().toISOString();
const binding = createFixedInstanceBinding({ instanceUrl: "https://store.example/mcp" });
const op = "wop_" + "4".repeat(32);
let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  migrateMemorySchema(db);
  db.prepare(
    "INSERT INTO principals(principal_id,owner_id,role,created_at,updated_at) VALUES(?,?,'merchant',?,?)",
  ).run(actor, merchant, stamp, stamp);
  new WorkbenchConfirmationStore({ db });
});
afterEach(() => db.close());
function draft(tool = "draft_product_change", expires_at = "2099-01-01T00:00:00.000Z") {
  const pending = new WriteApprovalCandidateStore({ db, principalId: actor });
  const c = pending.create({
    tool,
    risk: "write_catalog",
    arguments: { sku: "private-SKU", changes: { title: "private-title" } },
    preconditions: { sku: "private-SKU" },
    expires_at,
  });
  const candidate_id = c.candidate_id;
  const read = () => readApprovalReceipt(db, merchant, actor, pending.get(candidate_id)!);
  const decide = (decision = "reject") => {
    const digest = contentHash({ arguments: c.arguments, preconditions: c.preconditions });
    db.prepare("INSERT INTO workbench_approval_decisions VALUES(?,?,1,?,?,?, ?,?,?)").run(
      merchant,
      candidate_id,
      decision,
      actor,
      "wcf_abc",
      op,
      digest,
      stamp,
    );
    db.prepare("INSERT INTO workbench_approval_operations VALUES(?,?,?,1,'accepted',?,?)").run(
      op,
      merchant,
      candidate_id,
      stamp,
      stamp,
    );
  };
  return { pending, c, candidate_id, read, decide };
}
it("核对原店、主体、快照及版本，不返回草稿正文", () => {
  const { read, c, pending } = draft();
  const summary = read();
  expect(summary).toMatchObject({
    candidate_status: "pending_approval",
    reject_review: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(JSON.stringify(summary)).not.toMatch(
    /private|arguments|preconditions|merchant-agent|wcr_/,
  );
  expect(() => readApprovalReceipt(db, "other", actor, c)).toThrow();
  expect(() => readApprovalReceipt(db, merchant, "other", c)).toThrow();
  expect(() =>
    readApprovalReceipt(db, merchant, actor, { ...c, arguments: { sku: "substituted" } }),
  ).toThrow();
  pending.reject(c.candidate_id);
  expect(() => readApprovalReceipt(db, merchant, actor, c)).toThrow();
  expect(read()).not.toHaveProperty("reject_review");
});
it("过期只读查询不修改记录。非商品申请无拒绝入口", () => {
  const { read, pending, c } = draft("draft_product_change", "2000-01-01T00:00:00.000Z");
  expect(read()).toMatchObject({ candidate_status: "expired" });
  expect(read()).not.toHaveProperty("reject_review");
  expect(pending.get(c.candidate_id)?.status).toBe("pending_approval");
  for (const tool of ["kiwi_owner_counter_decision", "kiwi_workbench_service_resume", "unknown"])
    expect(draft(tool).read()).not.toHaveProperty("reject_review");
});
it("签名已受理和执行成功分别报告。缺记录、签名内容不符或冲突时不报成功", () => {
  const { decide, read, pending, c } = draft();
  decide();
  for (const stage of ["accepted", "running", "unknown", "failed"]) {
    db.prepare("UPDATE workbench_approval_operations SET status=?").run(stage);
    expect(read()).toMatchObject({
      operation_status: stage,
      decision: "reject",
      candidate_status: "pending_approval",
    });
    expect(read()).not.toHaveProperty("reject_review");
  }
  db.exec("UPDATE workbench_approval_operations SET status='succeeded'");
  expect(read).toThrow();
  pending.reject(c.candidate_id);
  expect(read()).toMatchObject({
    operation_status: "succeeded",
    operation_id: op,
    candidate_status: "rejected",
  });
  db.exec("UPDATE workbench_approval_decisions SET decision='approve'");
  expect(read).toThrow();
  db.exec("UPDATE workbench_approval_decisions SET decision='reject', actor_id='other'");
  expect(read).toThrow();
  db.exec("UPDATE workbench_approval_operations SET merchant_id='other'");
  db.prepare("UPDATE workbench_approval_decisions SET actor_id=?").run(actor);
  expect(read).toThrow();
  db.exec(
    "UPDATE workbench_approval_operations SET merchant_id='a'; UPDATE workbench_approval_decisions SET action_digest='changed'",
  );
  expect(read).toThrow();
});
it("桌面只读一次原申请，链接只指向固定原店。域名、批量和批准意图均拒绝", async () => {
  const { candidate_id, read } = draft();
  const scope = ["merchant:read", "merchant:activity-read"];
  const item: Record<string, unknown> = {
    ...read(),
    arguments: { secret: "private" },
    owner_url: "https://wrong.example",
  };
  const callTool = vi.fn(async () => ({
    isError: false,
    text: "",
    structuredContent: {
      source: "store-operations",
      section: "approvals",
      items: [item],
      total: 1,
      next_cursor: null,
    },
  }));
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({ listTools: async () => [], callTool }),
  };
  const args = { candidate_id, action: "review_rejection" };
  for (const extra of [
    { action: "approve" },
    { candidate_id: [candidate_id] },
    { url: "https://wrong.example" },
    { actor },
    { approved: true },
  ]) {
    expect(await runApproval(store, binding, { ...args, ...extra })).toMatchObject({
      status: "invalid",
    });
  }
  expect(callTool).not.toHaveBeenCalled();
  const result = await runApproval(store, binding, args);
  expect(callTool.mock.calls).toEqual([
    ["kiwi_merchant_store_activity", { section: "approvals", candidate_id }],
  ]);
  expect(result.owner_url).toBe(
    "https://store.example/merchant/trusted/review?reject=" +
      candidate_id +
      "&revision=" +
      item.reject_review,
  );
  expect(JSON.stringify(result)).not.toMatch(/wrong|private|arguments/);
  const status = await runApproval(store, binding, { ...args, action: "status" });
  expect(status).not.toHaveProperty("owner_url");
  expect(status).not.toHaveProperty("reject_review");
  item.candidate_id = "act_other";
  expect(await runApproval(store, binding, args)).toMatchObject({ status: "unknown" });
  item.candidate_id = candidate_id;
  delete item.reject_review;
  Object.assign(item, { operation_id: op, operation_status: "succeeded", decision: "reject" });
  expect(await runApproval(store, binding, args)).toMatchObject({ status: "unknown" });
  scope.pop();
  expect(await runApproval(store, binding, args)).toMatchObject({
    code: "ACTIVITY_AUTHORIZATION_REQUIRED",
  });
  expect(callTool).toHaveBeenCalledTimes(4);
});
