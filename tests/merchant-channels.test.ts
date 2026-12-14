import { createServer } from "node:http";
import { Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { createTrustedWorkbenchPageHandler } from "../src/http/merchant-management/trusted-page.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { runChannels } from "../src/workbuddy-adapter/channels.js";
import { renderAdminLoginPage } from "../src/auth/merchant-sessions.js";

const origin = "https://original.app.workbuddy.host";
const binding = createFixedInstanceBinding({ instanceUrl: origin + "/mcp" });
function fixture(scope = ["merchant:read", "merchant:channels-read"]) {
  const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({
    text: "private",
    isError: false,
    structuredContent: {
      channel: "alipay",
      state: "enabled",
      secret: "private",
      owner_url: "https://elsewhere.invalid",
    } as Record<string, unknown>,
  }));
  const store = {
    storeSnapshot: vi.fn(async () => ({
      card_verified:true,channel_pages: { alipay: true, weixin: true },
      owner_url: "https://elsewhere.invalid",
    })),
    ensureToken: vi.fn(async () => ({ scope,access_token:"fixture" })),
    clientFor: async () => ({
      listTools: async () => [{ name: "kiwi_merchant_channel_status" }],
      callTool,
    }),
  };
  return { store, callTool };
}
it("opens only an original-store page, sends no command and never substitutes a channel credential", async () => {
  const { store, callTool } = fixture(["merchant:read", "merchant:owner"]);
  for (const [channel, path] of [
    ["alipay", "collection"],
    ["weixin", "weixin"],
  ]) {
    expect(await runChannels(store, binding, { channel, action: "manage" })).toEqual({
      status: "awaiting_owner",
      channel,
      owner_url: origin + "/merchant/trusted/" + path,
    });
    expect(await runChannels(store, binding, { channel, action: "status" })).toMatchObject({
      code: "CHANNEL_AUTHORIZATION_REQUIRED",
    });
  }
  for (const input of [
    { channel: "alipay", action: "manage", account: "private" },
    { channel: "weixin", action: "disconnect" },
    { channel: "../admin", action: "manage" },
  ]) {
    expect(await runChannels(store, binding, input)).toMatchObject({ status: "invalid" });
  }
  expect(callTool).not.toHaveBeenCalled();
  expect(store.storeSnapshot).toHaveBeenCalledTimes(4);
  store.storeSnapshot.mockRejectedValueOnce(Error("other installation"));
  expect(await runChannels(store, binding, { channel: "weixin", action: "manage" })).toEqual({
    status: "unverified",
    code: "RECHECK_CHANNEL",
  });
  store.storeSnapshot.mockResolvedValueOnce({
    card_verified:true,channel_pages: { alipay: false, weixin: false },
    owner_url: "https://elsewhere.invalid",
  });
  expect(await runChannels(store, binding, { channel: "weixin", action: "manage" })).toMatchObject({
    code: "CHANNEL_UNAVAILABLE",
  });
});
it("projects only the requested status, rejecting mismatched, incomplete and unknown replies", async () => {
  const { store, callTool } = fixture();
  const input = { channel: "alipay", action: "status" };
  expect(await runChannels(store, binding, input)).toEqual({
    status: "verified",
    channel: "alipay",
    state: "enabled",
  });
  expect(callTool).toHaveBeenCalledWith("kiwi_merchant_channel_status", { channel: "alipay" });
  const unknown = {status:"unverified",code:"RECHECK_CHANNEL"};
  const prior=await store.storeSnapshot();
  store.storeSnapshot.mockResolvedValueOnce({...prior,card_verified:false});
  expect(await runChannels(store,binding,{...input,action:"manage"})).toEqual(unknown);
  let checks=0;
  expect(await runChannels(store,binding,input,()=>++checks===1)).toEqual(unknown);
  store.ensureToken.mockResolvedValueOnce({scope:["merchant:read","merchant:channels-read"],access_token:"old"});
  expect(await runChannels(store,binding,input)).toEqual(unknown);
  for (const data of [
    { state: "connected" },
    { channel: "weixin" },
    { state: "private" },
    { truncated: true },
    { state: "unavailable" },
  ]) {
    callTool.mockResolvedValueOnce({
      text: "private",
      isError: false,
      structuredContent: { channel: "alipay", state: "enabled", ...data },
    });
    expect(await runChannels(store, binding, input)).toEqual({
      status: "unverified",
      code: "RECHECK_CHANNEL",
    });
  }
});
it("serves one owner action at a time, with nonce enforcement, no redirects or third-party assets", async () => {
  const server = createServer(
    createTrustedWorkbenchPageHandler({
      collection: { maxBytes: 4096, maxSide: 128 },
      weixin: true,
      upgrade: true,
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw Error("missing loopback");
    const local = "http://127.0.0.1:" + address.port;
    for (const name of ["collection", "weixin", "upgrade"]) {
      const path = "/merchant/trusted/" + name;
      const url = local + path;
      const response = await fetch(url);
      expect(response.status).toBe(200);
      const csp = response.headers.get("content-security-policy");
      const html = await response.text();
      const script = /<script nonce="([^"]+)">([\s\S]*?)<\/script>/.exec(html)!;
      expect(() => new Script(script[2]!)).not.toThrow();
      expect(csp).toContain("script-src 'nonce-" + script[1] + "'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain(name === "collection" ? "img-src data:" : "img-src 'none'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(html).toContain("/admin/login?next=" + encodeURIComponent(path));
      expect(html).toContain("x-csrf-token");
      expect(html).not.toMatch(
        /工作台|\/merchant\/weixin|<nav|<script[^>]+src=|localStorage|postMessage/,
      );
      expect(html).not.toContain(name === "collection" ? "weixin-panel" : "alipay-form");
      if(name==="weixin"){
        expect(html).toContain("用原微信重连");
        expect(html).toContain("仅在配对时使用店主本人的微信");
        expect(html).not.toContain("请用店主自己的微信扫码。");
        expect(html).toContain("/reconnect");
        expect(html).not.toContain("请断开后重新扫码");
      }
      if (name === "upgrade") {
        expect(html).toContain("x-kiwi-upgrade-entry");
        expect(html).toContain("can_manage_runtime_upgrade");
        expect(html).not.toContain("weixin-panel");
        expect(html).toContain("升级记录与运行版本不一致");
        expect(html).toContain("上次记录");
      }
      expect(renderAdminLoginPage({ next: path })).not.toContain("工作台");
      expect((await fetch(url + "?next=bad")).status).toBe(404);
      expect((await fetch(url, { method: "POST" })).status).toBe(405);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
