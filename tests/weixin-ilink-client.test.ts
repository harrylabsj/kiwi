/**
 * iLink 客户端测试——mock node:http server 逐字节断言请求形状与响应解析。
 * 覆盖：登录三端点、getupdates/sendmessage、错误码分类、重定向拒绝。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { IlinkClient } from "../src/weixin/ilink-client.js";
import { WeixinError } from "../src/weixin/types.js";
import type { BotCredentials } from "../src/weixin/types.js";
import pkg from "../package.json" with { type: "json" };

interface MockRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const servers: http.Server[] = [];
const requests: MockRequest[] = [];

function startMock(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => {
      raw += c.toString("utf8");
    });
    req.on("end", () => {
      requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: raw });
      handler(req, res);
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

afterEach(async () => {
  requests.length = 0;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

const CREDS: BotCredentials = {
  ilink_bot_id: "bot-1",
  bot_token: "tok-123",
  base_url: "",
  ilink_user_id: "wxid_owner",
  saved_at: "2026-08-08T12:00:00Z",
};

describe("getBotQrcode", () => {
  it("parses qrcode + qrcode_img_content; sends iLink headers", async () => {
    const base = await startMock((req, res) => {
      json(res, 200, {
        qrcode: "abc123",
        qrcode_img_content: "https://liteapp.weixin.qq.com/q/xyz?qrcode=abc123&bot_type=3",
        ret: 0,
      });
    });
    const client = new IlinkClient({ baseUrl: base });
    const qr = await client.getBotQrcode();
    expect(qr.qrcode).toBe("abc123");
    expect(qr.qrcode_img_content).toContain("liteapp.weixin.qq.com");
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/ilink/bot/get_bot_qrcode?bot_type=3");
    expect(req.headers["ilink-app-id"]).toBe("bot");
    expect(req.headers["ilink-app-clientversion"]).toBe("131584");
    // 官方客户端的取码请求体（kiwi 不携带已知 token）
    expect(JSON.parse(req.body)).toEqual({ local_token_list: [] });
  });

  it("missing qrcode → validation", async () => {
    const base = await startMock((_req, res) => json(res, 200, { ret: 0 }));
    await expect(new IlinkClient({ baseUrl: base }).getBotQrcode()).rejects.toThrow(WeixinError);
  });
});

describe("getQrcodeStatus", () => {
  it("wait/scaned/expired pass through", async () => {
    let n = 0;
    const base = await startMock((_req, res) => {
      n++;
      json(res, 200, { status: n === 1 ? "wait" : "scaned" });
    });
    const client = new IlinkClient({ baseUrl: base });
    expect((await client.getQrcodeStatus("h")).state).toBe("wait");
    expect((await client.getQrcodeStatus("h")).state).toBe("scaned");
  });

  it("need_verifycode / verify_code_blocked / binded_redirect pass through", async () => {
    let n = 0;
    const base = await startMock((_req, res) => {
      n++;
      const status = n === 1 ? "need_verifycode" : n === 2 ? "verify_code_blocked" : "binded_redirect";
      json(res, 200, { status });
    });
    const client = new IlinkClient({ baseUrl: base });
    expect((await client.getQrcodeStatus("h")).state).toBe("need_verifycode");
    expect((await client.getQrcodeStatus("h")).state).toBe("verify_code_blocked");
    expect((await client.getQrcodeStatus("h")).state).toBe("binded_redirect");
  });

  it("verify_code is appended when provided", async () => {
    const base = await startMock((_req, res) => json(res, 200, { status: "scaned" }));
    const client = new IlinkClient({ baseUrl: base });
    await client.getQrcodeStatus("h", { verifyCode: "246810" });
    expect(requests[0]!.url).toBe("/ilink/bot/get_qrcode_status?qrcode=h&verify_code=246810");
    await client.getQrcodeStatus("h", { verifyCode: "" });
    expect(requests[1]!.url).toBe("/ilink/bot/get_qrcode_status?qrcode=h");
  });

  it("confirmed parses credentials", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, {
        status: "confirmed",
        ilink_bot_id: "bot-9",
        bot_token: "tok-9",
        baseurl: "https://ilink-redirect.example.com",
        ilink_user_id: "wxid_scanner",
      }),
    );
    // 审查 K-M6：confirmed baseurl 是 bot_token 直送目标，需白名单放行 fixture 域
    const result = await new IlinkClient({ baseUrl: base, allowedRedirectHosts: [".example.com"] }).getQrcodeStatus(
      "h",
    );
    expect(result.state).toBe("confirmed");
    if (result.state === "confirmed") {
      expect(result.credentials.ilink_bot_id).toBe("bot-9");
      expect(result.credentials.base_url).toBe("https://ilink-redirect.example.com");
      expect(result.credentials.ilink_user_id).toBe("wxid_scanner");
    }
  });

  it("confirmed baseurl outside allowlist → rejected (K-M6)", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, {
        status: "confirmed",
        ilink_bot_id: "bot-9",
        bot_token: "tok-9",
        baseurl: "https://evil.example.com",
        ilink_user_id: "wxid_scanner",
      }),
    );
    await expect(new IlinkClient({ baseUrl: base }).getQrcodeStatus("h")).rejects.toThrow(
      /不在白名单/,
    );
  });

  it("scaned_but_redirect → https baseUrl from redirect_host", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, { status: "scaned_but_redirect", redirect_host: "ilink-2.example.com" }),
    );
    // 审查 K-M6：redirect_host 白名单放行 fixture 域
    const result = await new IlinkClient({
      baseUrl: base,
      allowedRedirectHosts: [".example.com"],
    }).getQrcodeStatus("h");
    expect(result.state).toBe("scaned_but_redirect");
    if (result.state === "scaned_but_redirect") {
      expect(result.baseUrl).toBe("https://ilink-2.example.com");
    }
  });

  it("scaned_but_redirect host outside allowlist → rejected (K-M6)", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, { status: "scaned_but_redirect", redirect_host: "ilink-2.evil.com" }),
    );
    await expect(new IlinkClient({ baseUrl: base }).getQrcodeStatus("h")).rejects.toThrow(
      /不在白名单/,
    );
  });

  it("confirmed missing token → validation", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, { status: "confirmed", ilink_bot_id: "x" }),
    );
    await expect(new IlinkClient({ baseUrl: base }).getQrcodeStatus("h")).rejects.toThrow(WeixinError);
  });
});

describe("getUpdates", () => {
  it.each([{}, { ret: 0 }, { ret: 0, msgs: [], get_updates_buf: "" },
    { ret: 0, msgs: [null], get_updates_buf: "cursor" }, { ret: 0, msgs: [], get_updates_buf: 3 }])(
    "refuses ambiguous migration confirmation %j", async (body) => {
      const base = await startMock((_req, res) => json(res, 200, body));
      await expect(new IlinkClient({ baseUrl: base }).getUpdates("b", CREDS, undefined, true))
        .rejects.toMatchObject({ code: "validation" });
    });

  it("parses messages + next sync buf; sends get_updates_buf + base_info", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, {
        ret: 0,
        msgs: [
          {
            from_user_id: "wxid_friend",
            message_id: "m1",
            context_token: "ctx-1",
            item_list: [{ type: 1, text_item: { text: "你好" } }],
          },
          { from_user_id: "wxid_friend", message_id: "m2", item_list: [{ type: 9 }] },
        ],
        get_updates_buf: "buf-next",
        longpolling_timeout_ms: 30000,
      }),
    );
    const client = new IlinkClient({ baseUrl: base });
    const result = await client.getUpdates("buf-prev", { ...CREDS, base_url: base });
    expect(result.next_sync_buf).toBe("buf-next");
    expect(result.longpoll_timeout_ms).toBe(30000);
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0]).toMatchObject({
      from_user_id: "wxid_friend",
      message_id: "m1",
      text: "你好",
      context_token: "ctx-1",
    });
    expect(result.messages[1]!.text).toBe(""); // 非文本消息
    // 请求形状
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/ilink/bot/getupdates");
    const body = JSON.parse(req.body) as Record<string, unknown>;
    expect(body.get_updates_buf).toBe("buf-prev");
    // iLink 用 bot_agent 标识驱动应用（缺省会显示成 OpenClaw）；凭据不进请求体。
    expect(body.base_info).toEqual({ bot_agent: `Kiwi/${pkg.version}`, channel_version: pkg.version });
  });

  it("only marks single user-to-bot text as eligible for the owner preview", async () => {
    const direct = {
      from_user_id: "wxid_friend", to_user_id: CREDS.ilink_bot_id, message_type: 1,
      message_id: 42, context_token: "test-context", item_list: [{ type: 1, text_item: { text: "询价" } }],
    };
    const base = await startMock((_req, res) => json(res, 200, { ret: 0, msgs: [
      direct,
      { ...direct, message_type: undefined },
      { ...direct, to_user_id: "different-bot" },
      { ...direct, group_id: "test-room" },
      { ...direct, item_list: [...direct.item_list, { type: 9 }] },
    ] }));
    const result = await new IlinkClient({ baseUrl: base }).getUpdates("", CREDS);
    expect(result.messages.map((message) => message.direct_text)).toEqual([true, undefined, undefined, undefined, undefined]);
    expect(result.messages[0]?.message_id).toBe("42");
  });

  it("preserves distinct uint64 message IDs from raw JSON before applying the owner message filter", async () => {
    const direct = {
      from_user_id: CREDS.ilink_user_id, to_user_id: CREDS.ilink_bot_id, message_type: 1,
      context_token: "test-context", item_list: [{ type: 1, text_item: { text: "询价" } }],
    };
    const ids = ["9007199254740992", "9007199254740993", "18446744073709551615", "18446744073709551616"];
    const msg = JSON.stringify(direct).slice(1);
    const base = await startMock((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"ret":0,"msgs":[${ids.map((id) => `{"message_id":${id},${msg}`).join(",")}]}`);
    });
    const result = await new IlinkClient({ baseUrl: base }).getUpdates("", CREDS);
    expect(result.messages.slice(0, 3).map((message) => message.message_id)).toEqual(ids.slice(0, 3));
    expect(result.messages.map((message) => message.direct_text)).toEqual([true, true, true, undefined]);
  });

  it("session expired (-14) → session_stale", async () => {
    const base = await startMock((_req, res) => json(res, 200, { ret: -14, errcode: -14 }));
    await expect(new IlinkClient({ baseUrl: base }).getUpdates("b", CREDS)).rejects.toMatchObject({
      code: "session_stale",
    });
  });

  it("-2 + unknown error → session_stale", async () => {
    const base = await startMock((_req, res) =>
      json(res, 200, { ret: -2, errcode: -2, errmsg: "unknown error" }),
    );
    await expect(new IlinkClient({ baseUrl: base }).getUpdates("b", CREDS)).rejects.toMatchObject({
      code: "session_stale",
    });
  });

  it("generic ret != 0 → protocol", async () => {
    const base = await startMock((_req, res) => json(res, 200, { ret: 99, errmsg: "boom" }));
    await expect(new IlinkClient({ baseUrl: base }).getUpdates("b", CREDS)).rejects.toMatchObject({
      code: "protocol",
    });
  });
});

describe("sendMessage", () => {
  it("sends message shape with context_token echo + base_info", async () => {
    const base = await startMock((_req, res) => json(res, 200, { ret: 0 }));
    const client = new IlinkClient({ baseUrl: base });
    await client.sendMessage({ to_user_id: "wxid_friend", text: "回复", context_token: "ctx-1" }, CREDS);
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/ilink/bot/sendmessage");
    const body = JSON.parse(req.body) as { msg: Record<string, unknown>; base_info: Record<string, unknown> };
    expect(body.msg.to_user_id).toBe("wxid_friend");
    expect(body.msg.context_token).toBe("ctx-1");
    expect(body.msg.message_type).toBe(2);
    expect(body.msg.message_state).toBe(2);
    expect(body.msg.item_list).toEqual([{ type: 1, text_item: { text: "回复" } }]);
    expect(body.base_info).toEqual({ bot_agent: `Kiwi/${pkg.version}`, channel_version: pkg.version });
  });

  it("omits context_token when absent", async () => {
    const base = await startMock((_req, res) => json(res, 200, { ret: 0 }));
    await new IlinkClient({ baseUrl: base }).sendMessage({ to_user_id: "u", text: "hi" }, CREDS);
    const body = JSON.parse(requests[0]!.body) as { msg: Record<string, unknown> };
    expect(body.msg.context_token).toBeUndefined();
  });

  it("issues a fresh client_id per message (server dedupes on client_id)", async () => {
    const base = await startMock((_req, res) => json(res, 200, { ret: 0 }));
    const client = new IlinkClient({ baseUrl: base });
    await client.sendMessage({ to_user_id: "u", text: "第一条" }, CREDS);
    await client.sendMessage({ to_user_id: "u", text: "第二条" }, CREDS);
    const ids = requests.map((r) => (JSON.parse(r.body) as { msg: Record<string, unknown> }).msg.client_id);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe("request 纪律", () => {
  it("authenticates both iLink message endpoints without putting the bot token in the body or QR requests", async () => {
    // 扫码令牌是服务端不透明字符串，不能假定仅使用 Base64 字符集。
    const credentials = { ...CREDS, bot_token: "fixture@opaque:token" };
    const base = await startMock((req, res) => {
      if (req.url?.startsWith("/ilink/bot/get_bot_qrcode?")) {
        json(res, 200, { qrcode: "fixture", qrcode_img_content: "https://liteapp.weixin.qq.com/q/fixture" });
        return;
      }
      if (req.url?.startsWith("/ilink/bot/get_qrcode_status?")) {
        json(res, 200, { status: "wait" });
        return;
      }
      const encodedUin = req.headers["x-wechat-uin"];
      const uin = typeof encodedUin === "string" ? Buffer.from(encodedUin, "base64").toString("ascii") : "";
      const authenticated = req.headers.authorizationtype === "ilink_bot_token" &&
        req.headers.authorization === `Bearer ${credentials.bot_token}` && /^(0|[1-9]\d{0,9})$/.test(uin) &&
        Number(uin) <= 0xffffffff && Buffer.from(uin, "ascii").toString("base64") === encodedUin;
      json(res, 200, authenticated ? { ret: 0, get_updates_buf: "first-cursor" } : { ret: -14 });
    });
    const client = new IlinkClient({ baseUrl: base });
    await client.getBotQrcode();
    await client.getQrcodeStatus("fixture");
    expect((await client.getUpdates("", credentials)).next_sync_buf).toBe("first-cursor");
    await client.sendMessage({ to_user_id: credentials.ilink_user_id, text: "fixture", context_token: "fixture-context" }, credentials);
    expect(requests).toHaveLength(4);
    for (const req of requests.slice(0, 2)) {
      expect(req.headers.authorization).toBeUndefined();
      expect(req.headers.authorizationtype).toBeUndefined();
    }
    for (const req of requests.slice(2)) expect(req.body).not.toContain(credentials.bot_token);
  });

  it.each(["", "  ", "tok\r\ninjected: value", "tok\n"])("rejects invalid message authentication before opening a connection", async (bot_token) => {
    const base = await startMock((_req, res) => json(res, 200, { ret: 0 }));
    const client = new IlinkClient({ baseUrl: base });
    await expect(client.getUpdates("", { ...CREDS, bot_token })).rejects.toMatchObject({ code: "auth" });
    expect(requests).toHaveLength(0);
  });

  it("does not forward message authentication to a redirect destination", async () => {
    const other = await startMock((_req, res) => json(res, 200, { ret: 0 }));
    const base = await startMock((_req, res) => {
      res.writeHead(307, { location: other });
      res.end();
    });
    await expect(new IlinkClient({ baseUrl: base }).getUpdates("", CREDS)).rejects.toMatchObject({ code: "redirect" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${CREDS.bot_token}`);
  });

  it("redirect → WeixinError redirect", async () => {
    const base = await startMock((_req, res) => {
      res.writeHead(302, { location: "https://evil.example.com" });
      res.end();
    });
    await expect(new IlinkClient({ baseUrl: base }).getBotQrcode()).rejects.toMatchObject({
      code: "redirect",
    });
  });

  it("non-2xx → http", async () => {
    const base = await startMock((_req, res) => json(res, 500, { ret: 0 }));
    await expect(new IlinkClient({ baseUrl: base }).getBotQrcode()).rejects.toMatchObject({ code: "http" });
  });

  it("malformed JSON → invalid_json", async () => {
    const base = await startMock((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("not json");
    });
    await expect(new IlinkClient({ baseUrl: base }).getBotQrcode()).rejects.toMatchObject({
      code: "invalid_json",
    });
  });

  it("huge body → response_too_large", async () => {
    const base = await startMock((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ big: "x".repeat(2 * 1024 * 1024) }));
    });
    await expect(new IlinkClient({ baseUrl: base }).getBotQrcode()).rejects.toMatchObject({
      code: "response_too_large",
    });
  });

  it("unreachable → network", async () => {
    const client = new IlinkClient({ baseUrl: "http://127.0.0.1:1" }); // 无服务端口
    await expect(client.getBotQrcode()).rejects.toMatchObject({ code: "network" });
  });

  it("aborts a pending QR request and skips a request whose signal was already aborted", async () => {
    const base = await startMock(() => {});
    const client = new IlinkClient({ baseUrl: base });
    const abort = new AbortController();
    const pending = expect(client.getQrcodeStatus("qr-fixture", { signal: abort.signal })).rejects.toMatchObject({ code: "timeout" });
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    abort.abort();
    await pending;
    await expect(client.getBotQrcode(abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toHaveLength(1);
  });

  it.each([401, 403])("classifies authenticated endpoint HTTP %s as rejected credentials", async (status) => {
    const base = await startMock((_req, res) => json(res, status, {}));
    const client = new IlinkClient({ baseUrl: base });
    await expect(client.getUpdates("", CREDS)).rejects.toMatchObject({ code: "auth" });
    await expect(client.sendMessage({ to_user_id: "wxid_owner", text: "test" }, CREDS)).rejects.toMatchObject({ code: "auth" });
  });
});
