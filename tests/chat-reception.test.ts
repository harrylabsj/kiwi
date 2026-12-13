import {
  contentHash,
  type WriteApprovalCandidate,
} from "../src/agent/merchant/action-candidate.js";
import { DatabaseSync } from "node:sqlite";
import { it, expect, afterEach, vi } from "vitest";
import { WorkbenchConfirmationStore } from "../src/http/merchant-management/webauthn-confirmation.js";
import { createChatReception } from "../src/merchant/chat-reception.js";
import { createServiceControlExecutors } from "../src/merchant/service-control-executors.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { runReception } from "../src/workbuddy-adapter/reception.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";

const owner = "owner-A",
  merchantId = "shop-A";
const good = {
  ready: true,
  checks: {
    identity: { ok: true },
    storage: { ok: true },
    products: { ok: true },
    policy: { ok: true },
  },
};
let db: DatabaseSync | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});
function setup(
  initial: ConstructorParameters<typeof MutableServiceState>[0] = "OPERATING",
  readiness: () => Promise<{
    ready: boolean;
    checks: Record<string, { ok: boolean }>;
  }> = async () => good,
) {
  db = new DatabaseSync(":memory:");
  const state = new MutableServiceState(initial);
  state.attachPersistence(db, merchantId);
  const operations = new MerchantManagementOperationStore({ db });
  const prepareServiceResume = vi.fn();
  let ms = Date.now();
  const ctx = {
    state,
    operations,
    merchantId,
    owner,
    core: { prepareServiceResume },
    confirmations: { hasUsableCredential: () => false, createRequest: vi.fn() },
    readiness,
    now: () => new Date(ms),
  };
  const invoke = createChatReception(ctx);
  const call = (input: Record<string, unknown>) => invoke(input, owner, merchantId);
  return {
    ctx,
    invoke,
    state,
    call,
    prepareServiceResume,
    advance: (time: number) => {
      ms += time;
    },
  };
}
it("拒绝错店、跨用户、过期、重启前与其他版本的暂停请求", async () => {
  const { ctx, state, call, invoke, advance } = setup();
  const pause = { action: "pause", review_id: (await call({ action: "status" })).review_id };
  expect(await invoke(pause, "other", merchantId)).toEqual({
    status: "blocked",
    code: "WRONG_STORE",
  });
  expect(await invoke(pause, owner, "other")).toEqual({ status: "blocked", code: "WRONG_STORE" });
  expect(await call({ ...pause, approved: true })).toMatchObject({ status: "invalid" });
  expect(await createChatReception(ctx)(pause, owner, merchantId)).toMatchObject({
    status: "blocked",
  });
  expect(await call({ ...pause, action: "resume" })).toMatchObject({ status: "blocked" });
  advance(300000);
  expect(await call(pause)).toMatchObject({ status: "blocked" });
  expect(state.gateCheck().accepting).toBe(true);
  const fresh = { action: "pause", review_id: (await call({ action: "status" })).review_id };
  state.pause("operator");
  state.resume(true, []);
  expect(await call(fresh)).toMatchObject({ status: "blocked" });
  expect(state.state).toBe("OPERATING");
});
it.each(["DEGRADED", "WITHDRAWN"] as const)("无法从会话重启 %s 店铺", async (initial) => {
  const { state, call } = setup(initial);
  expect(await call({ action: "status" })).toEqual({
    status: "verified",
    service_state: initial,
    service_revision: 1,
  });
  expect(await call({ action: "resume", review_id: "srv_" + "a".repeat(48) })).toMatchObject({
    status: "blocked",
  });
  expect(state.state).toBe(initial);
});
it("通过就绪检查仍需店主已登记设备", async () => {
  const { call, state, prepareServiceResume } = setup("PAUSED");
  const result = await call({
    action: "resume",
    review_id: (await call({ action: "status" })).review_id,
  });
  expect(result).toMatchObject({ status: "blocked", code: "DEVICE_REQUIRED" });
  expect(prepareServiceResume).not.toHaveBeenCalled();
  expect(state.state).toBe("PAUSED");
});

it.each(["identity", "storage", "products", "policy"])(
  "就绪失败拦截 %s 且不披露原始异常",
  async (key) => {
    const { state, call, prepareServiceResume } = setup("PAUSED", async () => ({
      ready: false,
      checks: { ...good.checks, [key]: { ok: false, code: "sensitive" } },
    }));
    const result = await call({
      action: "resume",
      review_id: (await call({ action: "status" })).review_id,
    });
    expect(result).toMatchObject({ status: "blocked", code: "NOT_READY", failed_checks: [key] });
    expect(JSON.stringify(result)).not.toContain("sensitive");
    expect(prepareServiceResume).not.toHaveBeenCalled();
    expect(state.gateCheck().accepting).toBe(false);
  },
);
it("等待检查期间若接待经历了恢复和再次暂停，旧签名不能覆盖新的暂停", async () => {
  const { state } = setup("PAUSED");
  const [executor] = createServiceControlExecutors({
    state,
    readiness: async () => {
      state.resume(true, [], "other");
      state.pause("newer");
      return good;
    },
  });
  await expect(
    executor!.execute({ expected_revision: 1 }, {} as never, {
      kind: "committed",
      actorId: owner,
      operationId: "old",
    }),
  ).rejects.toThrow(/revision/);
  expect(state.serviceRevision).toBe(3);
  expect(state.state).toBe("PAUSED");
});
it("未授权不会请求工具，异常回执、外部地址及伪造成功均不采信", async () => {
  const scope = ["merchant:read"];
  const binding = createFixedInstanceBinding({ instanceUrl: "https://shop.example/mcp" });
  const body: Record<string, unknown> = {
    status: "awaiting_device",
    service_state: "PAUSED",
    service_revision: 2,
    request_ref: "wcr_" + "x".repeat(43),
    operation_id: "wop_" + "a".repeat(32),
    expires_at: new Date(Date.now() + 60000).toISOString(),
    confirmation_url: "https://outside.example",
    secret: "private",
  };
  const callTool = vi.fn(async () => ({ text: "", isError: false, structuredContent: body }));
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_reception_control" }],
      callTool,
    }),
  };
  const request = { action: "resume", review_id: "srv_" + "b".repeat(48) };
  const call = (input: Record<string, unknown>) => runReception(store, binding, input);
  expect(await call(request)).toMatchObject({ status: "blocked" });
  scope.push("merchant:reception-control");
  expect(await call({ ...request, force: true })).toMatchObject({ status: "invalid" });
  expect(callTool).not.toHaveBeenCalled();
  const result = await call(request);
  expect(result.confirmation_url).toBe(
    "https://shop.example/merchant/trusted/confirm?ref=" + body.request_ref,
  );
  expect(JSON.stringify(result)).not.toMatch(/outside|private/);
  body.status = "verified";
  body.matched = true;
  expect(await call(request)).toMatchObject({ status: "unknown" });
  expect(await call({ action: "status", operation_id: body.operation_id })).toMatchObject({
    status: "unknown",
  });
  body.service_state = "OPERATING";
  expect(await call({ action: "status", operation_id: "wop_" + "c".repeat(32) })).toMatchObject({
    status: "unknown",
  });
});

function serviceRequest(index: number, revision = 1): WriteApprovalCandidate {
  const args = { expected_revision: revision, reason: "private-note" };
  const conditions = { state: "PAUSED", revision };
  return {
    candidate_id: "act_11111111-1111-4111-8111-" + String(index).padStart(12, "0"),
    principal_id: owner,
    tool: "kiwi_workbench_service_resume",
    risk: "service_resume",
    arguments: args,
    preconditions: conditions,
    arguments_hash: contentHash(args),
    preconditions_hash: contentHash(conditions),
    status: "pending_approval",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 1800000).toISOString(),
  };
}
function resumeFixture(entries = [serviceRequest(1)]) {
  const f = setup("PAUSED");
  const rows = entries.map((candidate) => ({ candidate, decided: false }));
  const createRequest = vi.fn(() => ({
    requestRef: "wcr_" + "z".repeat(43),
    confirmationId: "wcf_a",
    challenge: "never-export",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  }));
  const ctx = {
    ...f.ctx,
    pendingResumes: () => rows,
    confirmations: { hasUsableCredential: () => true, createRequest },
  };
  const command = createChatReception(ctx);
  const call = (args: Record<string, unknown>) => command(args, owner, merchantId);
  return { ...f, ctx, rows, call, createRequest, status: () => call({ action: "status" }) };
}
it("只读状态和续办同一笔恢复申请，不重建命令也不暴露原因", async () => {
  const f = resumeFixture();
  const status = await f.status();
  expect(status).toMatchObject({
    pending_count: 1,
    pending_resumes: [{ current: true, decided: false }],
  });
  expect(JSON.stringify(status)).not.toMatch(
    /private-note|reason|arguments|preconditions|request_ref/,
  );
  expect(f.createRequest).not.toHaveBeenCalled();
  const result = await f.call({ action: "resume", review_id: status.review_id });
  expect(result).toMatchObject({
    candidate_id: f.rows[0]!.candidate.candidate_id,
    decision: "approve",
    reused_candidate: true,
    status: "awaiting_device",
  });
  expect(f.prepareServiceResume).not.toHaveBeenCalled();
  expect(f.state.state).toBe("PAUSED");
  expect((await f.call({ action: "resume", review_id: status.review_id })).status).toBe("blocked");
  expect(f.createRequest).toHaveBeenCalledTimes(1);
});
it("多笔需指明原申请，不能通过错店或伪造指令决定", async () => {
  const f = resumeFixture([serviceRequest(1), serviceRequest(2)]);
  const { review_id } = await f.status();
  const candidate_id = f.rows[1]!.candidate.candidate_id;
  expect(await f.call({ action: "resume", review_id })).toMatchObject({
    code: "CHOOSE_RESUME_REQUEST",
  });
  expect(await f.call({ action: "reject_resume", review_id })).toMatchObject({ status: "invalid" });
  expect(
    await f.call({ action: "reject_resume", review_id, candidate_id, approved: true }),
  ).toMatchObject({ status: "invalid" });
  expect(
    await f.call({ action: "resume", review_id, candidate_id: serviceRequest(7).candidate_id }),
  ).toMatchObject({ status: "blocked" });
  expect(
    await createChatReception(f.ctx)(
      { action: "resume", review_id, candidate_id },
      "other",
      merchantId,
    ),
  ).toMatchObject({ code: "WRONG_STORE" });
  expect(f.createRequest).not.toHaveBeenCalled();
  expect(await f.call({ action: "reject_resume", review_id, candidate_id })).toMatchObject({
    candidate_id,
    decision: "reject",
    status: "awaiting_device",
  });
  expect(f.createRequest).toHaveBeenCalledWith(
    expect.objectContaining({
      decision: "reject",
      actionSnapshot: expect.objectContaining({ decision: "reject", candidate_id }),
    }),
  );
  expect(f.state.state).toBe("PAUSED");
});
it.each(["changed", "different-owner", "wrong-tool", "expired", "decided", "newer-stop"])(
  "中断后的旧申请不可复用 %s",
  async (fault) => {
    const f = resumeFixture();
    const { review_id } = await f.status();
    const row = f.rows[0]!,
      c = row.candidate;
    if (fault === "changed") c.arguments.reason = "changed";
    if (fault === "different-owner") c.principal_id = "other";
    if (fault === "wrong-tool") c.tool = "draft_product_change";
    if (fault === "expired") c.expires_at = new Date(0).toISOString();
    if (fault === "decided") row.decided = true;
    if (fault === "newer-stop") {
      f.state.resume(true, []);
      f.state.pause("again");
    }
    const args = { action: "resume", review_id, candidate_id: c.candidate_id };
    expect((await f.call(args)).status).not.toBe("awaiting_device");
    expect((await f.call({ ...args, review_id: (await f.status()).review_id })).status).not.toBe(
      "awaiting_device",
    );
    expect(f.createRequest).not.toHaveBeenCalled();
    expect(f.prepareServiceResume).not.toHaveBeenCalled();
  },
);
it("并发续办期间再次复核决策，已经受理的原单不创建第二次签名", async () => {
  const f = resumeFixture();
  const first = await f.status(),
    second = await f.status();
  const task = f.call({ action: "resume", review_id: first.review_id });
  const duplicate = f.call({ action: "resume", review_id: second.review_id });
  f.rows[0]!.decided = true;
  expect((await duplicate).status).toBe("blocked");
  expect((await task).status).toBe("blocked");
  expect((await f.call({ action: "resume", review_id: (await f.status()).review_id })).code).toBe(
    "CHECK_APPROVAL_RECEIPT",
  );
  expect(f.createRequest).not.toHaveBeenCalled();
});

it("在新会话复用同一未签名入口，确认到期后仍续办原申请，拒绝与批准不混用", async () => {
  const f = resumeFixture();
  const confirmations = new WorkbenchConfirmationStore({
    db: db!,
    now: () => f.ctx.now().toISOString(),
  });
  vi.spyOn(confirmations, "hasUsableCredential").mockReturnValue(true);
  const run = async (action: string) => {
    const handle = createChatReception({ ...f.ctx, confirmations });
    const info = await handle({ action: "status" }, owner, merchantId);
    return handle(
      { action, candidate_id: f.rows[0]!.candidate.candidate_id, review_id: info.review_id },
      owner,
      merchantId,
    );
  };
  const original = await run("resume");
  expect(original).toMatchObject({
    status: "awaiting_device",
    decision: "approve",
    reused_candidate: true,
  });
  expect(await run("resume")).toEqual(original);
  const denied = await run("reject_resume");
  expect(denied.operation_id).not.toBe(original.operation_id);
  expect(denied.decision).toBe("reject");
  expect(await run("reject_resume")).toEqual(denied);
  f.advance(300001);
  const replacement = await run("resume");
  expect(replacement.candidate_id).toBe(original.candidate_id);
  expect(replacement.operation_id).not.toBe(original.operation_id);
  expect(replacement.request_ref).not.toBe(original.request_ref);
  expect(f.prepareServiceResume).not.toHaveBeenCalled();
  expect(f.state.state).toBe("PAUSED");
});
it("按原恢复申请回读拒绝和批准，拒绝矛盾回执、替换申请和伪造成功", async () => {
  const binding = createFixedInstanceBinding({ instanceUrl: "https://shop.example/mcp" });
  const id = serviceRequest(1).candidate_id;
  const body: Record<string, unknown> = {
    status: "verified",
    candidate_id: id,
    candidate_status: "rejected",
    service_state: "PAUSED",
    service_revision: 1,
    decision: "reject",
    operation_id: "wop_" + "a".repeat(32),
    operation_status: "succeeded",
    matched: false,
    arguments: "private",
    confirmation_url: "https://other.invalid/",
  };
  const callTool = vi.fn(async () => ({ isError: false, text: "", structuredContent: body }));
  const store = {
    ensureToken: async () => ({ scope: ["merchant:read", "merchant:reception-control"] }),
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_reception_control" }],
      callTool,
    }),
  };
  const ask = () => runReception(store, binding, { action: "status", candidate_id: id });
  expect(await ask()).toMatchObject({ candidate_status: "rejected", matched: false });
  expect(JSON.stringify(await ask())).not.toMatch(/other.invalid|private|arguments/);
  body.matched = true;
  expect((await ask()).status).toBe("unknown");
  body.decision = "approve";
  body.service_state = "OPERATING";
  expect((await ask()).status).toBe("unknown");
  body.candidate_status = "executed";
  expect(await ask()).toMatchObject({
    status: "verified",
    decision: "approve",
    operation_status: "succeeded",
    matched: true,
  });
  body.candidate_id = serviceRequest(3).candidate_id;
  expect((await ask()).status).toBe("unknown");
});
