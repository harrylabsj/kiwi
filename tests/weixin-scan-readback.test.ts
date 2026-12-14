import { Script } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { weixinControls } from "../src/http/merchant-management/owner-controls.js";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

type Element = {
  disabled?: boolean;
  hidden?: boolean;
  value?: string;
  textContent?: string;
  onclick?: () => void;
  onsubmit?: (event: { preventDefault(): void }) => void;
  getContext(): { fillRect(): void };
};

async function scan(
  outcome: "lost" | "wrong" | "expired" | "offline" | "invalid-code" | "confirmed",
) {
  const nodes = new Map<string, Element>();
  let panelText = "",
    banner = "",
    error = false,
    reads = 0,
    submits = 0,
    attempts = 0;
  const panel = {
    set innerHTML(html: string) {
      panelText = html;
      nodes.clear();
      for (const [, id] of html.matchAll(/id="([^"]+)"/g))
        nodes.set(id!, { getContext: () => ({ fillRect() {} }) });
    },
  };
  const node = (id: string) => nodes.get("weixin-" + id)!;
  const call = async (method: string, path: string, body?: { verify_code?: string }) => {
    if (method === "GET" && path === "/channels/weixin") {
      reads++;
      if (submits && outcome === "offline" && reads === 2) throw Error("offline");
      const connected = submits > 0 && !["wrong", "expired"].includes(outcome);
      return {
        configured: true,
        status: connected ? "connected" : "reconnect_required",
        can_reconnect: !connected,
      };
    }
    if (method === "POST" && path === "/channels/weixin/reconnect") {
      attempts++;
      return {
        attempt_id: "temporary",
        status: "waiting",
        expires_at: new Date(Date.now() + 30000).toISOString(),
        qr_rows: ["0"],
      };
    }
    if (method === "POST" && path === "/channels/weixin/cancel") {
      if (outcome === "invalid-code") return { status: "cancelled" };
      throw Error("lost cancellation");
    }
    if (method === "POST" && path === "/channels/weixin/poll") {
      if (!body?.verify_code) return { status: "verification_required" };
      submits++;
      if (outcome === "confirmed") return { status: "confirmed" };
      if (outcome === "invalid-code") return { status: "verification_required" };
      if (outcome === "expired") throw Object.assign(Error("扫码已失效"), { status: 404 });
      if (outcome === "wrong") throw Object.assign(Error("未切换绑定"), { status: 409 });
      throw Object.assign(Error("response lost"), { status: 503 });
    }
    throw Error("unexpected action");
  };
  const sandbox = {
    current: "weixin",
    viewSequence: 1,
    WEIXIN_ONLY: false,
    window: { location: { search: "" } },
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Date,
    call,
    bar: (message: string, problem = false) => {
      banner = message;
      error = problem;
    },
    esc: (value: string) => value,
    $: (id: string) =>
      id === "weixin-panel"
        ? panel
        : id === "weixin-model-settings"
          ? { tagName: "DETAILS", addEventListener() {} }
          : nodes.get(id),
  };
  new Script(weixinControls + "\nmountWeixin(1)").runInNewContext(sandbox);
  const advance = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
  };
  await advance();
  node("reconnect").onclick!();
  await advance(1600);
  expect(node("submit-code").disabled).toBe(true);
  const submit = () => node("verify").onsubmit!({ preventDefault() {} });
  node("code").value = "123456";
  submit();
  expect(submits).toBe(0);
  expect(node("code").value).toBe("123456");
  await advance(1600);
  expect(node("submit-code").disabled).toBe(false);
  submit();
  submit();
  await advance();
  return { node, advance, read: () => ({ panelText, banner, error, reads, submits, attempts }) };
}

it.each(["lost", "confirmed"] as const)("核对当前连接，不因 %s 重交配对码", async (outcome) => {
  const t = await scan(outcome);
  expect(t.read()).toMatchObject({ reads: 2, attempts: 1, submits: 1, error: false });
  expect(t.read().panelText).toContain("已连接");
  expect(t.node("qr")).toBeUndefined();
  await t.advance(5000);
  expect(t.read()).toMatchObject({ attempts: 1, submits: 1 });
});
it.each(["wrong", "expired"] as const)(
  "扫码已结束时移除失效的二维码并保留原连接，%s",
  async (outcome) => {
    const t = await scan(outcome);
    expect(t.node("qr")).toBeUndefined();
    expect(t.node("reconnect")).toBeDefined();
    expect(t.read()).toMatchObject({ error: true, reads: 2, attempts: 1, submits: 1 });
    expect(t.read().banner).toContain(outcome === "wrong" ? "未切换绑定" : "已失效");
  },
);
it("状态也读不到时只允许刷新，成功读回后不重复发起扫码", async () => {
  const t = await scan("offline");
  expect(t.read().banner).toContain("勿重复扫码");
  expect(t.node("qr")).toBeUndefined();
  expect(t.node("reconnect")).toBeUndefined();
  t.node("refresh").onclick!();
  await t.advance();
  expect(t.read()).toMatchObject({ reads: 3, error: false, attempts: 1, submits: 1 });
  expect(t.read().panelText).toContain("已连接");
});
it("仅明确要求重新输入时保留原二维码，不保存或自动重交旧配对码", async () => {
  const t = await scan("invalid-code");
  expect(t.node("qr")).toBeDefined();
  expect(t.node("code").value).toBe("");
  expect(t.node("submit-code").disabled).toBe(true);
  await t.advance(3000);
  expect(t.node("submit-code").disabled).toBe(false);
  expect(t.read()).toMatchObject({ reads: 1, submits: 1, attempts: 1 });
});

it("输入错误后取消扫码，原重试按钮和配对提示都失效", async () => {
  const t = await scan("invalid-code");
  const oldButton = t.node("submit-code");
  t.node("cancel").onclick!();
  await t.advance(2000);
  expect(t.read()).toMatchObject({
    banner: "已取消本次扫码。",
    error: false,
    reads: 2,
    attempts: 1,
    submits: 1,
  });
  expect(t.node("qr")).toBeUndefined();
  expect(oldButton.disabled).toBe(true);
});
