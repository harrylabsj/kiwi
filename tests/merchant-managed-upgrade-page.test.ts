/**
 * Copyright 2026 harrylabsj
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { channelPage } from "../src/http/merchant-management/channel-page.js";
import { renderMerchantManagementPage } from "../src/http/merchant-management/page.js";

const SESSION = "/merchant/api/session";
const RUNTIME = "/merchant/api/v1/runtime/status";
const UPGRADE = "/merchant/api/v1/runtime-upgrade";
const AUTHORIZE = "https://www.workbuddy.cn/openapi/v2/authorize?state=fixture";
const OPERATION = { id: "6c3e29cb-73ac-4a42-ae03-8ac3a3dc762a", fromVersion: "1.0.0", toVersion: "1.0.1" };
const TRACKED = "kiwi-runtime-upgrade-operation";
const STATUS = UPGRADE + "/status";
const TRACKED_STATUS = STATUS + "?operation_id=" + OPERATION.id;

class Element {
  children: Element[] = [];
  style = { display: "" };
  textContent = "";
  innerHTML = "";
  value = "";
  onclick?: () => void;

  constructor(readonly tag: string) {}

  setAttribute() {}
  appendChild(child: Element) { this.children.push(child); }
  replaceChildren() { this.children.length = 0; }
  querySelectorAll(tag: string): Element[] { return this.children.filter((child) => child.tag === tag); }
}

interface Call {
  method: string;
  path: string;
  token: string | null;
  body: unknown;
}

const page = renderMerchantManagementPage({ productAuthority: "file" });
const script = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)]
  .map((match) => match[1]).join("\n");

function startPage(
  options: { available?: boolean; role?: string; token?: () => string; storage?: Map<string, string> } = {},
  reply: (call: Call) => Response | Promise<Response> = () => { throw new Error("unexpected upgrade request"); },
) {
  const elements = new Map<string, Element>();
  for (const id of ["view", "who", "collection-tab", "page-title", "page-description", "bar"]) {
    elements.set(id, new Element("div"));
  }
  const view = elements.get("view")!;
  let html = "";
  Object.defineProperty(view, "innerHTML", {
    get: () => html,
    set: (value: string) => {
      html = value;
      for (const id of ["runtime-upgrade", "runtime-upgrade-status", "runtime-upgrade-actions"]) {
        elements.delete(id);
        if (value.includes(`id="${id}"`)) elements.set(id, new Element("div"));
      }
    },
  });
  const calls: Call[] = [];
  const redirects: string[] = [];
  const storage = options.storage ?? new Map<string, string>();
  const timers = new Map<number, () => void>();
  let lastTimer = 0;
  runInContext(script, createContext({
    URL,
    URLSearchParams,
    window: { location: { search: "", assign: (url: string) => redirects.push(url) } },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    setTimeout: (cb: () => void) => { timers.set(++lastTimer, cb); return lastTimer; },
    clearTimeout: (id: number) => { timers.delete(id); },
    document: {
      createElement: (tag: string) => new Element(tag),
      querySelectorAll: () => [],
      getElementById: (id: string) => elements.get(id) ?? null,
    },
    fetch: async (path: string, request?: Parameters<typeof fetch>[1]) => {
      const call: Call = {
        method: request?.method ?? "GET", path,
        token: new Headers(request?.headers).get("x-csrf-token"),
        body: typeof request?.body === "string" ? JSON.parse(request.body) : undefined,
      };
      calls.push(call);
      if (path === SESSION) {
        return Response.json({ role: options.role ?? "owner", csrf_token: options.token?.() ?? "fixture-token" });
      }
      if (path === RUNTIME) {
        return Response.json({ capabilities: {}, runtime_upgrade_available: options.available });
      }
      return reply(call);
    },
  }));
  const actions = () => elements.get("runtime-upgrade-actions");
  const buttons = () => actions()?.querySelectorAll("button") ?? [];
  return {
    calls, redirects, storage, view, actions, buttons,
    report: () => elements.get("runtime-upgrade-status")?.textContent,
    click(label: string) {
      const button = buttons().find((item) => item.textContent === label);
      expect(button?.onclick).toBeTypeOf("function");
      button?.onclick?.();
    },
    poll() {
      const timer = timers.entries().next().value;
      expect(timer).toBeDefined();
      if (timer) { timers.delete(timer[0]); timer[1](); }
    },
  };
}

describe("工作台运行时升级入口", () => {
  it.each(["owner", "operator", "viewer"])("服务端不开放能力时，%s 看不到升级入口", async (role) => {
    const pane = startPage({ role });
    await vi.waitFor(() => expect(pane.view.innerHTML).toContain("运行状态"));
    expect(pane.view.innerHTML).not.toContain('id="runtime-upgrade"');
    expect(pane.calls.map(({ path }) => path)).toEqual([SESSION, RUNTIME]);
  });

  it.each([
    { authorization: AUTHORIZE, permitted: true },
    { authorization: "https://www.workbuddy.cn.evil.example/openapi/v2/authorize", permitted: false },
    { authorization: "https://www.workbuddy.cn/openapi/v2/unexpected", permitted: false },
    { authorization: "https://user:password@www.workbuddy.cn/openapi/v2/authorize", permitted: false },
  ])("首次绑定仅向工作台发送绑定码，授权地址受约束 $authorization", async ({ authorization, permitted }) => {
    let csrf = "boot";
    const pane = startPage({ available: true, token: () => csrf }, ({ path }) => {
      if (path === STATUS) return Response.json({ runtimeVersion: "1.0.0", needs_bootstrap: true });
      if (path === UPGRADE + "/workbuddy/authorize") return Response.json({ authorization_url: authorization });
      throw new Error(`unexpected request ${path}`);
    });
    await vi.waitFor(() => expect(pane.buttons().map((item) => item.textContent)).toEqual(["绑定 WorkBuddy 账号"]));
    const pin = pane.actions()?.querySelectorAll("label")[0]?.querySelectorAll("input")[0];
    expect(pin).toMatchObject({ type: "password", autocomplete: "off", value: "" });
    expect(pane.calls.every(({ method }) => method === "GET")).toBe(true);
    pin!.value = "fixture-bootstrap-pin";
    csrf = "binding-version-csrf";
    pane.click("绑定 WorkBuddy 账号");
    if (permitted) {
      await vi.waitFor(() => expect(pane.redirects).toEqual([authorization]));
    } else {
      await vi.waitFor(() => expect(pane.buttons().map((item) => item.textContent)).toContain("查询当前状态"));
      expect(pane.redirects).toEqual([]);
    }
    expect(pane.calls.slice(-2)).toEqual([
      { method: "GET", path: SESSION, token: null, body: undefined },
      { method: "POST", path: UPGRADE + "/workbuddy/authorize", token: csrf, body: { bootstrapToken: "fixture-bootstrap-pin" } },
    ]);
    expect(pin?.value).toBe("");
    expect(pane.report()).not.toContain("fixture-bootstrap-pin");
    expect([...pane.storage]).toEqual([]);
  });

  it("换版受阻时保持原申请及明确说明，不自动重试或掩盖原因",async()=>{
    const pane=startPage({available:true},({path})=>{
      if (path===STATUS || path===TRACKED_STATUS)
        return Response.json({verified:true, runtimeVersion:"1.0.0", operation:{...OPERATION,state:"prepared"}});
      if (path===UPGRADE+"/apply") return Response.json({code:"UPGRADE_PUBLICATION_PENDING"},{status:409});
      throw Error("unexpected request");
    });
    await vi.waitFor(()=>expect(pane.report()).toContain("确认后本店将短暂重启"));
    pane.click("升级到 1.0.1");
    await vi.waitFor(()=>expect(pane.report()).toContain("核对原批次结果"));
    expect(pane.storage.get(TRACKED)).toBe(OPERATION.id);
    expect(pane.buttons().map(b=>b.textContent)).toEqual(["查询当前状态"]);
    expect(()=>pane.poll()).toThrow();
    expect(pane.calls.filter(c=>c.path===UPGRADE+"/apply")).toHaveLength(1);
  });

  it.each([
    { state: "succeeded", code: undefined, summary: "已升级，就绪检查通过" },
    { state: "rolled_back", code: "CANDIDATE_NOT_READY", summary: "候选启动失败，已恢复上一版本" },
    { state: "failed", code: "DOWNLOAD_FAILED", summary: "升级未完成" },
    { state: "rolled_back", code: "UPGRADE_DIALOG_PENDING", summary: "买家消息仍在处理或回复结果未知" },
    { state: "failed", code: "UPGRADE_DIALOG_STATE_UNVERIFIED", summary: "无法核对买家会话记录" },
    { state: "rolled_back", code: "UPGRADE_PUBLICATION_PENDING", summary: "暂缓换版，当前仍运行 1.0.0。商品预览" },
    { state: "failed", code: "UPGRADE_PUBLICATION_STATE_UNVERIFIED", summary: "无法核对原店商品发布记录" },
    { state: "failed", code: "UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED", summary: "目标程序不支持本店已启用的设备签名核验" },
    { state: "rolled_back", code: "UPGRADE_DEVICE_AUTHORITY_UNVERIFIED", summary: "请先恢复原核验配置，勿重新登记" },
  ])("店主确认后仅提交一次，断线按状态恢复并展示 $state", async ({ state, code, summary }) => {
    let csrf = "initial";
    let phase = "original";
    const pane = startPage({ available: true, token: () => csrf }, ({ path }) => {
      const route = new URL(path, "https://merchant.example.test").pathname;
      if (route === UPGRADE + "/status") {
        if (phase === "disconnected") throw new Error("restart in progress");
        const operationState = phase === "reconnected" ? state : phase;
        return Response.json({
          verified: true,
          runtimeVersion: operationState === "succeeded" ? "1.0.1" : "1.0.0",
          ...(phase === "original" ? {} : { operation: { ...OPERATION, state: operationState, code } }),
        });
      }
      if (route === UPGRADE + "/prepare") {
        phase = "prepared";
        return Response.json({ operation: { ...OPERATION, state: "prepared" } });
      }
      if (route === UPGRADE + "/apply") {
        phase = "disconnected";
        throw new Error("apply response lost during restart");
      }
      throw new Error(`unexpected request ${path}`);
    });
    await vi.waitFor(() => expect(pane.buttons().map((item) => item.textContent)).toEqual(["检查可用版本"]));
    csrf = "token-before-prepare";
    pane.click("检查可用版本");
    await vi.waitFor(() => expect(pane.report()).toContain("确认后本店将短暂重启"));
    const prepareIndex = pane.calls.findIndex(({ path }) => path === UPGRADE + "/prepare");
    expect(pane.calls[prepareIndex - 1]?.path).toBe(SESSION);
    expect(pane.calls[prepareIndex]).toMatchObject({
      method: "POST", token: csrf, body: { idempotency_key: expect.stringMatching(/^runtime-upgrade-/) },
    });
    expect(pane.calls.some(({ path }) => path === UPGRADE + "/apply")).toBe(false);
    expect(pane.calls.at(-1)?.path).toBe(TRACKED_STATUS);
    expect(pane.storage.get(TRACKED)).toBe(OPERATION.id);

    csrf = "token-before-apply";
    pane.click("升级到 1.0.1");
    await vi.waitFor(() => expect(pane.buttons().map((item) => item.textContent)).toContain("查询当前状态"));
    const applyIndex = pane.calls.findIndex(({ path }) => path === UPGRADE + "/apply");
    expect(pane.calls[applyIndex - 1]?.path).toBe(SESSION);
    expect(pane.calls[applyIndex]).toMatchObject({ method: "POST", token: csrf, body: { operation_id: OPERATION.id } });
    expect(pane.report()).not.toContain("已升级");

    pane.poll();
    await vi.waitFor(() => expect(pane.report()).toContain("等待原工作台"));
    phase = "reconnected";
    csrf = "token-after-restart";
    pane.poll();
    await vi.waitFor(() => expect(pane.report()).toContain(summary));
    if (code) {
      expect(pane.report()).toContain(code);
      expect(pane.report()).not.toContain("已升级");
    }
    expect(pane.calls.slice(applyIndex + 1)).toMatchObject([
      { method: "GET", path: TRACKED_STATUS },
      { method: "GET", path: TRACKED_STATUS },
    ]);
    expect(pane.storage.has(TRACKED)).toBe(false);
    pane.click("检查可用版本");
    await vi.waitFor(() => expect(pane.calls.filter(({ path }) => path === UPGRADE + "/prepare")).toHaveLength(2));
    const nextPrepareIndex = pane.calls.findIndex(({ path }, index) => index > applyIndex && path === UPGRADE + "/prepare");
    expect(pane.calls.slice(nextPrepareIndex - 1, nextPrepareIndex + 1)).toMatchObject([
      { method: "GET", path: SESSION },
      { method: "POST", path: UPGRADE + "/prepare", token: csrf },
    ]);
  });

  it.each(["different-operation","wrong-target","rollback-mismatch"])("版本或原单不一致不显示成功也不允许写入 %s",async mode=>{
    const storage=new Map([[TRACKED,OPERATION.id]]);
    const pane=startPage({available:true,storage},()=>Response.json({
      verified:true,runtimeVersion:mode==="wrong-target"?"1.0.0":"1.0.1",
      operation:{...OPERATION,id:mode==="different-operation"?"55d2d29f-60b7-49a2-b58b-d7310a77dbae":OPERATION.id,
        state:mode==="rollback-mismatch"?"rolled_back":"succeeded"},
    }));
    await vi.waitFor(()=>expect(pane.report()).toContain("升级记录与运行版本不一致"));
    expect(pane.buttons().map(b=>b.textContent)).toEqual(["刷新升级状态"]);
    expect(pane.calls.every(c=>c.method==="GET")).toBe(true);
    expect(storage.get(TRACKED)).toBe(OPERATION.id);
  });

  it("刷新页面仍查询原操作，记录丢失时需手动查看最近的操作", async () => {
    const storage = new Map([[TRACKED, OPERATION.id]]);
    const pane = startPage({ available: true, storage }, ({ path }) => {
      if (path === TRACKED_STATUS) return Response.json({ code: "OPERATION_NOT_FOUND" }, { status: 404 });
      if (path === STATUS) return Response.json({ verified: true, runtimeVersion: "1.0.0" });
      throw new Error(`unexpected request ${path}`);
    });
    await vi.waitFor(() => expect(pane.report()).toBe("未找到原升级记录。"));
    expect(pane.calls.map(({ path }) => path)).toEqual([SESSION, RUNTIME, TRACKED_STATUS]);
    expect(pane.storage.get(TRACKED)).toBe(OPERATION.id);
    pane.click("查看最近的升级");
    await vi.waitFor(() => expect(pane.report()).toBe("当前运行版本 1.0.0"));
    expect(pane.calls.at(-1)).toMatchObject({ method: "GET", path: STATUS });
    expect(pane.storage.has(TRACKED)).toBe(false);
  });
});


it("升级控件使用独立 HTML 模板，脚本不嵌入控件标记", () => {
  const html = channelPage("fixture", "upgrade", { upgrade: true });
  const [markup, code] = html.split('<script nonce="fixture">');
  expect(markup).toContain('<template id="upgrade-template"><section class="card" id="runtime-upgrade">');
  expect(code).toContain('$("upgrade-template").innerHTML');
  expect(code).not.toContain('<section class="card" id="runtime-upgrade">');
  expect(channelPage("fixture", "weixin", { weixin: true })).not.toContain("upgrade-template");
});
