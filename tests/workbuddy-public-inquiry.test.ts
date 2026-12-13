import { it, expect, vi } from "vitest";
import { createPublicInquiryControl } from "../src/merchant/public-inquiry.js";
import { MutableServiceState } from "../src/http/merchant-management/service-state.js";
import type { ChatInquiryState, ChatInquiryChange } from "../src/cloud/connect-service.js";
import { runPublicInquiry } from "../src/workbuddy-adapter/public-inquiry.js";
import { INQUIRY_READ, INQUIRY_WRITE, TERMS } from "../src/mcp/public-inquiry-input.js";
import { INQUIRY_SCOPE } from "../src/auth/merchant-scopes.js";

const status = { action: "status" };
function setup() {
  const state = new MutableServiceState();
  let ms = Date.now();
  const current: ChatInquiryState = {
    bindingRef: "original",
    granted: true,
    localEnabled: true,
    policyActive: true,
    confirmed: true,
    desired: "grant",
    termsVersion: TERMS,
  };
  const writes: string[] = [];
  const ctx = {
    owner: "one",
    merchantId: "shop",
    state,
    now: () => new Date(ms),
    admissionOpen: true,
    readiness: async () => ({ ready: true }),
    inspect: async (change?: ChatInquiryChange) => {
      if (change) {
        if (!change.accept({ ...current })) throw Error("conflict");
        if (change.action !== "recheck") {
          writes.push(change.action);
          current.granted = current.policyActive = change.action === "enable";
          current.desired = current.granted ? "grant" : "revoke";
          current.lastReview = change.review;
        }
        current.confirmed = true;
        current.localEnabled = current.granted;
      }
      return { ...current };
    },
  };
  const invoke = createPublicInquiryControl(ctx);
  const call = (input: Record<string, unknown>, manage = true) =>
    invoke(input, "one", "shop", manage);
  const pause = async () => ({ action: "pause", review_id: (await call(status)).review_id });
  return { ctx, call, invoke, current, writes, pause, expire: () => (ms += 300000) };
}

it("只读权限不签发写凭据，错店、跨账号和过期请求不能改授权", async () => {
  const { call, invoke, pause, expire, writes, ctx } = setup();
  expect(await call(status, false)).not.toHaveProperty("review_id");
  const p = await pause();
  expect(await call(p, false)).toMatchObject({ status: "blocked" });
  expect(await invoke(p, "other", "shop", true)).toMatchObject({ code: "WRONG_STORE" });
  expect(await invoke(p, "one", "other", true)).toMatchObject({ code: "WRONG_STORE" });
  expect(await call({ ...p, admin: true })).toMatchObject({ status: "invalid" });
  expect(await createPublicInquiryControl(ctx)(p, "one", "shop", true)).toMatchObject({
    status: "blocked",
  });
  expire();
  expect(await call(p)).toMatchObject({ status: "blocked" });
  expect(writes).toEqual([]);
});
it("停用只影响开放询价，重放不重写，开启须绑定当前条款", async () => {
  const { call, pause, ctx, writes } = setup();
  const p = await pause(),
    stale = await pause();
  expect(await call(p)).toMatchObject({
    status: "applied",
    channel_state: "paused",
    service_state: "OPERATING",
  });
  expect(await createPublicInquiryControl(ctx)(p, "one", "shop", true)).toMatchObject({
    replayed: true,
  });
  const enable = { action: "enable", review_id: (await call(status)).review_id };
  expect(await call(enable)).toMatchObject({ status: "invalid" });
  expect(await call({ ...enable, terms_version: "future" })).toMatchObject({ status: "invalid" });
  expect(await call({ ...enable, terms_version: TERMS })).toMatchObject({
    status: "applied",
    channel_state: "ready",
  });
  for (const old of [stale, p]) expect(await call(old)).toMatchObject({ status: "blocked" });
  expect(writes).toEqual(["pause", "enable"]);
});
it("签名绑定、店铺版本或目录策略发生变化，旧编号失效", async () => {
  const { current, call, ctx, pause, writes } = setup();
  const p = await pause();
  current.bindingRef = "changed";
  expect(await call(p)).toMatchObject({ status: "blocked" });
  const p2 = await pause();
  current.policyActive = false;
  expect(await call(p2)).toMatchObject({ status: "blocked" });
  expect(await call(status)).toMatchObject({ channel_state: "gateway_unavailable" });
  const p3 = await pause();
  ctx.state.pause("暂停接待");
  expect(await call(p3)).toMatchObject({ status: "blocked" });
  expect(await call(status)).toMatchObject({ channel_state: "service_paused" });
  expect(writes).toEqual([]);
});
it("未就绪、拒绝接入和全店暂停均不允许开启", async () => {
  const { call, ctx, pause, writes } = setup();
  await call(await pause());
  const enable = {
    action: "enable",
    terms_version: TERMS,
    review_id: (await call(status)).review_id,
  };
  ctx.admissionOpen = false;
  expect(await call(status)).toMatchObject({ channel_state: "admission_closed" });
  expect(await call(enable)).toMatchObject({ status: "blocked" });
  ctx.admissionOpen = true;
  ctx.readiness = async () => ({ ready: false });
  expect(await call(status)).toMatchObject({ channel_state: "not_ready" });
  expect(await call(enable)).toMatchObject({ status: "blocked" });
  ctx.state.pause("暂停");
  expect(await call(status)).not.toHaveProperty("next_action");
  expect(writes).toEqual(["pause"]);
});
it("不确定的开启仅允许原回执复核，目录不再写入", async () => {
  const { call, current, writes } = setup();
  const review_id = "inq_" + "a".repeat(48);
  Object.assign(current, { confirmed: false, localEnabled: false, lastReview: review_id });
  expect(await call(status)).toMatchObject({ channel_state: "pending", recheck_id: review_id });
  expect(await call({ action: "recheck", review_id: "inq_" + "2".repeat(48) })).toMatchObject({
    status: "blocked",
  });
  expect(await call({ action: "recheck", review_id })).toMatchObject({
    status: "applied",
    channel_state: "ready",
  });
  expect(writes).toEqual([]);
});
it("适配器只返回可信字段，拒绝伪造状态、错误编号和越权写入", async () => {
  const { call, pause } = setup();
  const p = await pause(),
    reply = await call(status);
  const callTool = vi.fn(async () => ({ structuredContent: { ...reply, secret: "private" } }));
  const scope = ["merchant:read", INQUIRY_SCOPE];
  const store = {
    ensureToken: async () => ({ scope }),
    clientFor: async () => ({
      listTools: async () => [{ name: INQUIRY_READ }, { name: INQUIRY_WRITE }],
      callTool,
    }),
  } as unknown as Parameters<typeof runPublicInquiry>[0];
  expect(await runPublicInquiry(store, status)).toEqual(reply);
  reply.gateway_active = false;
  expect(await runPublicInquiry(store, status)).toMatchObject({ status: "unknown" });
  Object.assign(reply, await call(p), { review_id: "inq_" + "2".repeat(48) });
  expect(await runPublicInquiry(store, p)).toMatchObject({ status: "unknown" });
  scope.pop();
  expect(await runPublicInquiry(store, p)).toMatchObject({ status: "blocked" });
  expect(await runPublicInquiry(store, { ...status, url: "elsewhere" })).toMatchObject({
    status: "invalid",
  });
  expect(callTool).toHaveBeenCalledTimes(3);
});
