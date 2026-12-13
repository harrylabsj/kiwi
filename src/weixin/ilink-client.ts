/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * iLink Bot API 客户端（微信远程控制通道）——腾讯 iLink 协议实现。
 *
 * 协议学习自 Hermes Agent weixin adapter（gateway/platforms/weixin.py）：
 * - 登录：get_bot_qrcode → 轮询 get_qrcode_status → confirmed 得凭证；
 * - 消息：getupdates 长轮询（get_updates_buf 游标）；sendmessage 回显 context_token；
 * - 头：iLink-App-Id / iLink-App-ClientVersion；收发另带腾讯协议的 Bearer 认证和 X-WECHAT-UIN；
 * - 错误：ret/errcode 非 0 → protocol；-14 或 (-2+"unknown error") → session_stale。
 * 出站纪律全走 safe-http（manual redirect / 超时覆盖 body / 1 MiB 上限）。
 */

import { randomBytes } from "node:crypto";
import { isRedirectResponse, readJsonBody, SafeHttpError } from "../net/safe-http.js";
import { WEIXIN_BOT_AGENT, WEIXIN_CHANNEL_VERSION } from "./brand.js";
import { ILINK_DEFAULT_BASE_URL, WeixinError } from "./types.js";
import type {
  BotCredentials,
  BotQrcode,
  GetUpdatesResult,
  InboundMessage,
  QrcodeStatus,
  SendMessageInput,
} from "./types.js";

/** iLink 端点（相对 base URL）。 */
const EP_GET_UPDATES = "ilink/bot/getupdates";
const EP_SEND_MESSAGE = "ilink/bot/sendmessage";
const EP_GET_BOT_QR = "ilink/bot/get_bot_qrcode";
const EP_GET_QR_STATUS = "ilink/bot/get_qrcode_status";

/** 协议常量（Hermes weixin.py 对齐）。 */
const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = String((2 << 16) | (2 << 8) | 0); // "131584"
const MSG_TYPE_BOT = 2;
const MSG_STATE_FINISH = 2;
const ITEM_TEXT = 1;
const LONG_POLL_DEFAULT_MS = 35_000;
const API_TIMEOUT_MS = 15_000;
const QR_TIMEOUT_MS = 35_000;
const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB（iLink 响应远小于默认 8 MiB）
const SESSION_EXPIRED_ERRCODE = -14;
const RATE_LIMIT_ERRCODE = -2;
const UINT64_LIMIT = "18446744073709551615";

/** iLink 在 JSON 数字中传 uint64；从原字面量恢复消息 ID，不能对已舍入的 number 转字符串。 */
function preserveUpdateMessageId(key: string, value: unknown, context?: { source?: string }): unknown {
  if (key !== "message_id" || typeof value !== "number" || Number.isSafeInteger(value)) return value;
  const source = context?.source;
  if (source !== undefined && /^[1-9][0-9]{0,19}$/.test(source) &&
      (source.length < UINT64_LIMIT.length || source <= UINT64_LIMIT)) return source;
  return value;
}

/** redirect_host / confirmed baseurl 默认主机白名单（iLink 官方腾讯域）。 */
const DEFAULT_ALLOWED_REDIRECT_HOSTS: readonly string[] = [".qq.com"];

/** 主机白名单判定：等于自身 baseUrl 主机，或精确匹配/域名后缀匹配白名单。 */
function isAllowedRedirectHost(host: string, selfHost: string, allowlist: readonly string[]): boolean {
  const h = host.toLowerCase();
  if (h === selfHost.toLowerCase()) return true;
  return allowlist.some((entry) => {
    const e = entry.toLowerCase();
    return e.startsWith(".") ? h.endsWith(e) : h === e;
  });
}

export interface IlinkClientOptions {
  /** iLink base URL（confirmed 的 baseurl 或默认）。 */
  baseUrl?: string;
  /**
   * redirect_host / confirmed baseurl 主机白名单（审查 K-M6）：bot_token 直送
   * 目标只允许这些主机/域名后缀（缺省 *.qq.com —— iLink 官方腾讯域）。自定义
   * iLink 部署/自建端点需显式扩展；自身 baseUrl 主机恒允许。
   */
  allowedRedirectHosts?: string[];
  log?: (line: string) => void;
}

/**
 * iLink 客户端：登录三端点 + 消息收发。所有请求带 iLink 头，响应严格
 * 解析（未知字段忽略，必需字段缺失 fail-closed），错误类型化分类。
 */
export class IlinkClient {
  private baseUrl: string;
  private readonly log?: (line: string) => void;
  private readonly allowedRedirectHosts: readonly string[];

  constructor(options: IlinkClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? ILINK_DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.log = options.log;
    this.allowedRedirectHosts = options.allowedRedirectHosts ?? [...DEFAULT_ALLOWED_REDIRECT_HOSTS];
  }

  /** 当前 baseUrl 的主机（bot_token 直送白名单里的"自身"主机）。 */
  private selfHost(): string {
    try {
      return new URL(this.baseUrl).hostname;
    } catch {
      return "";
    }
  }

  /** scaned_but_redirect 时切换 base URL（进程内生效；持久化由调用方负责）。 */
  setBaseUrl(url: string): void {
    this.baseUrl = url.replace(/\/+$/, "");
  }

  get base(): string {
    return this.baseUrl;
  }

  /**
   * POST ilink/bot/get_bot_qrcode?bot_type=3 → 二维码（hex token + 完整可扫 URL）。
   *
   * 官方客户端用 POST + `local_token_list`（已存 bot_token）：服务端据此判断
   * "该微信号已绑定过本 bot"并返回 `binded_redirect`。kiwi 每次绑定都建立
   * 独立 bot 身份，不带已知 token（空列表），由调用方处理绑定冲突。
   */
  async getBotQrcode(signal?: AbortSignal): Promise<BotQrcode> {
    const body = (await this.request("POST", `${EP_GET_BOT_QR}?bot_type=3`, {
      timeoutMs: QR_TIMEOUT_MS,
      payload: { local_token_list: [] },
      ...(signal !== undefined ? { signal } : {}),
    })) as Record<string, unknown>;
    const qrcode = body.qrcode;
    const qrcodeImgContent = body.qrcode_img_content;
    if (typeof qrcode !== "string" || qrcode === "" || typeof qrcodeImgContent !== "string") {
      throw new WeixinError("validation", "get_bot_qrcode 响应缺少 qrcode/qrcode_img_content");
    }
    return { qrcode, qrcode_img_content: qrcodeImgContent };
  }

  /**
   * GET ilink/bot/get_qrcode_status?qrcode=<hex>[&verify_code=<digits>] → 扫码状态。
   *
   * `need_verifycode` 时手机微信会显示一串数字，必须带上 `verify_code` 重新
   * 轮询；配对码错误会再次返回 `need_verifycode`。
   */
  async getQrcodeStatus(qrcode: string, options: { verifyCode?: string; signal?: AbortSignal } = {}): Promise<QrcodeStatus> {
    const verify =
      options.verifyCode !== undefined && options.verifyCode !== ""
        ? `&verify_code=${encodeURIComponent(options.verifyCode)}`
        : "";
    const body = (await this.request("GET", `${EP_GET_QR_STATUS}?qrcode=${encodeURIComponent(qrcode)}${verify}`, {
      timeoutMs: QR_TIMEOUT_MS,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })) as Record<string, unknown>;
    const status = String(body.status ?? "");
    if (status === "confirmed") {
      const accountId = body.ilink_bot_id;
      const token = body.bot_token;
      const baseUrl = body.baseurl;
      const userId = body.ilink_user_id;
      if (typeof accountId !== "string" || accountId === "" || typeof token !== "string" || token === "") {
        throw new WeixinError("validation", "get_qrcode_status confirmed 缺少凭证字段");
      }
      // 审查 K-M6：confirmed 的 baseurl 是消息认证目标——与 redirect_host 同一白名单，
      // 必须 https，防 iLink 被攻破时把凭证流量导到任意主机。
      if (typeof baseUrl === "string" && baseUrl !== "") {
        let parsedBase: URL;
        try {
          parsedBase = new URL(baseUrl);
        } catch {
          throw new WeixinError("validation", "confirmed baseurl 非法");
        }
        if (parsedBase.protocol !== "https:") {
          throw new WeixinError("validation", "confirmed baseurl 必须 https");
        }
        if (!isAllowedRedirectHost(parsedBase.hostname, this.selfHost(), this.allowedRedirectHosts)) {
          throw new WeixinError(
            "validation",
            `confirmed baseurl 主机 ${parsedBase.hostname} 不在白名单（默认 *.qq.com）`,
          );
        }
      }
      const credentials: BotCredentials = {
        ilink_bot_id: accountId,
        bot_token: token,
        base_url: typeof baseUrl === "string" && baseUrl !== "" ? baseUrl : ILINK_DEFAULT_BASE_URL,
        ilink_user_id: typeof userId === "string" ? userId : "",
        saved_at: "",
      };
      return { state: "confirmed", credentials };
    }
    if (status === "scaned_but_redirect") {
      const redirectHost = String(body.redirect_host ?? "");
      if (redirectHost === "") {
        throw new WeixinError("validation", "scaned_but_redirect 缺少 redirect_host");
      }
      // 审查 P3：redirect_host 是后续消息认证的目标——
      // 此前零校验直接拼 https://${redirectHost}。至少校验是纯 hostname
      // （无 scheme/path/port/userinfo），防 iLink 被攻破时把凭证流量导到
      // 任意主机（协议内信任模型可接受，但语法边界必须 fail-closed）。
      let parsed: URL;
      try {
        parsed = new URL(`https://${redirectHost}`);
      } catch {
        throw new WeixinError("validation", `scaned_but_redirect 非法 redirect_host: ${redirectHost}`);
      }
      if (
        parsed.hostname !== redirectHost.toLowerCase() ||
        parsed.pathname !== "/" ||
        parsed.port !== "" ||
        parsed.username !== "" ||
        parsed.password !== ""
      ) {
        throw new WeixinError(
          "validation",
          `scaned_but_redirect redirect_host 必须是无 scheme/path/port 的纯 hostname`,
        );
      }
      // 审查 K-M6：纯 hostname 校验之外加主机白名单（默认 *.qq.com）纵深防御——
      // iLink 被攻破时凭证流量不能被导到任意主机。
      if (!isAllowedRedirectHost(parsed.hostname, this.selfHost(), this.allowedRedirectHosts)) {
        throw new WeixinError(
          "validation",
          `scaned_but_redirect redirect_host ${parsed.hostname} 不在白名单（默认 *.qq.com）`,
        );
      }
      return { state: "scaned_but_redirect", baseUrl: `https://${redirectHost}` };
    }
    if (status === "wait" || status === "scaned" || status === "expired") {
      return { state: status };
    }
    if (status === "need_verifycode") {
      return { state: "need_verifycode" };
    }
    if (status === "verify_code_blocked") {
      return { state: "verify_code_blocked" };
    }
    if (status === "binded_redirect") {
      return { state: "binded_redirect" };
    }
    throw new WeixinError("validation", `get_qrcode_status 未知状态 "${status}"`);
  }

  /** POST ilink/bot/getupdates（长轮询）→ 消息 + 新游标。 */
  async getUpdates(
    syncBuf: string,
    credentials: BotCredentials,
    signal?: AbortSignal,
    requireConfirmation = false,
  ): Promise<GetUpdatesResult> {
    const body = (await this.request("POST", EP_GET_UPDATES, {
      timeoutMs: LONG_POLL_DEFAULT_MS + 20_000, // 长轮询需覆盖服务端 longpoll
      botToken: credentials.bot_token,
      payload: {
        get_updates_buf: syncBuf,
        base_info: baseInfo(),
      },
      ...(signal !== undefined ? { signal } : {}),
    })) as Record<string, unknown>;
    assertOk(body, "getupdates");
    // A permissive empty response may keep polling but cannot prove a linked store is ready.
    if (requireConfirmation && (body.ret !== 0 || !Array.isArray(body.msgs) ||
        !body.msgs.every(isRecord) || typeof body.get_updates_buf !== "string" || !body.get_updates_buf))
      throw new WeixinError("validation", "微信连接状态待核实。");
    const messages: InboundMessage[] = [];
    for (const raw of Array.isArray(body.msgs) ? body.msgs : []) {
      if (!isRecord(raw)) continue;
      const text = extractText(raw);
      const message = {
        account: String(raw.from_user_id ?? ""),
        from_user_id: String(raw.from_user_id ?? ""),
        message_id: String(raw.message_id ?? ""),
        text,
        context_token: String(raw.context_token ?? ""),
        // 店主业务消息走保守判定：纯文本、来自用户、发给当前 bot。缺元数据时仍保留旧通道行为。
        ...(raw.message_type === 1 && raw.to_user_id === credentials.ilink_bot_id &&
          (raw.group_id === undefined || raw.group_id === "") && (raw.room_id === undefined || raw.room_id === "") &&
          Array.isArray(raw.item_list) && raw.item_list.length === 1 && text.trim() !== "" &&
          (typeof raw.message_id === "string" || Number.isSafeInteger(raw.message_id)) &&
          typeof raw.context_token === "string" ? { direct_text: true as const } : {}),
      };
      messages.push(message);
    }
    const nextSyncBuf = String(body.get_updates_buf ?? syncBuf);
    const longpoll = Number(body.longpolling_timeout_ms ?? LONG_POLL_DEFAULT_MS);
    return {
      messages,
      next_sync_buf: nextSyncBuf,
      longpoll_timeout_ms: Number.isFinite(longpoll) && longpoll > 0 ? longpoll : LONG_POLL_DEFAULT_MS,
    };
  }

  /** POST ilink/bot/sendmessage → 回显 context_token（协议要求）。client_id 每条消息新 uuid：服务端按 client_id 幂等判重，进程级复用会让第 2..N 条被判重丢弃；本层每条逻辑消息只调用一次（上层不落自动重发），按调用生成不会重复计费。注意：watch 的上层 retryQueue 会对失败（含可能已达服务端的 timeout/network）自动重发同文且每次新 client_id——服务端去重对重试无效，防重复送达靠有界重试上限，不幂等。 */
  async sendMessage(input: SendMessageInput, credentials: BotCredentials, signal?: AbortSignal): Promise<void> {
    const message: Record<string, unknown> = {
      from_user_id: "",
      to_user_id: input.to_user_id,
      client_id: crypto.randomUUID(),
      message_type: MSG_TYPE_BOT,
      message_state: MSG_STATE_FINISH,
      item_list: [{ type: ITEM_TEXT, text_item: { text: input.text } }],
    };
    if (input.context_token !== undefined && input.context_token !== "") {
      message.context_token = input.context_token;
    }
    const body = (await this.request("POST", EP_SEND_MESSAGE, {
      timeoutMs: API_TIMEOUT_MS,
      botToken: credentials.bot_token,
      ...(signal !== undefined ? { signal } : {}),
      payload: { msg: message, base_info: baseInfo() },
    })) as Record<string, unknown>;
    assertOk(body, "sendmessage");
  }

  // ── 内部：统一请求（safe-http 纪律）──────────────────────────────────

  private async request(
    method: "GET" | "POST",
    path: string,
    options: { timeoutMs: number; payload?: Record<string, unknown>; signal?: AbortSignal; botToken?: string },
  ): Promise<unknown> {
    options.signal?.throwIfAborted();
    const headers: Record<string, string> = {
      "iLink-App-Id": ILINK_APP_ID,
      "iLink-App-ClientVersion": ILINK_APP_CLIENT_VERSION,
    };
    const requiresAuth = path === EP_GET_UPDATES || path === EP_SEND_MESSAGE;
    if (requiresAuth) {
      const token = options.botToken ?? "";
      // 扫码令牌不透明，只校验它是非空、可安全传输的 HTTP 头值。
      if (token === "" || /[^\x21-\x7e]/.test(token)) {
        throw new WeixinError("auth", `iLink ${path} 缺少有效的 bot 凭证`);
      }
      headers.AuthorizationType = "ilink_bot_token";
      headers.Authorization = `Bearer ${token}`;
      // iLink 约定：随机 uint32 的十进制字符串做 Base64，而不是编码原始字节。
      headers["X-WECHAT-UIN"] = Buffer.from(String(randomBytes(4).readUInt32BE()), "ascii").toString("base64");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    // 审查 P2-M：外部 abort（通道 stop()）转发到内部 controller——长轮询
    // 在飞时 Ctrl+C 不再等满轮询超时（此前 pollAbort 声明后从未赋值，
    // stop() 的 abort 是空操作，进程退出卡 ~55s）。
    const onExternalAbort = (): void => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const init: Parameters<typeof fetch>[1] = {
        method,
        headers,
        signal: controller.signal,
        redirect: "manual",
      };
      if (options.payload !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(options.payload);
      }
      const response = await fetch(`${this.baseUrl}/${path}`, init);
      if (isRedirectResponse(response)) {
        throw new WeixinError("redirect", `iLink ${path} 重定向被拒绝 (${response.status})`);
      }
      if (!response.ok) {
        if (requiresAuth && (response.status === 401 || response.status === 403)) {
          throw new WeixinError("auth", `iLink ${path} 拒绝凭证 (${response.status})`);
        }
        throw new WeixinError("http", `iLink ${path} HTTP ${response.status}`);
      }
      try {
        return await readJsonBody(response, {
          maxBytes: MAX_RESPONSE_BYTES,
          signal: controller.signal,
          ...(path === EP_GET_UPDATES ? { reviver: preserveUpdateMessageId } : {}),
        });
      } catch (err) {
        if (err instanceof SafeHttpError) {
          if (err.code === "response_too_large") throw new WeixinError("response_too_large", err.message);
          if (err.code === "invalid_json") throw new WeixinError("invalid_json", err.message);
        }
        throw err;
      }
    } catch (err) {
      if (err instanceof WeixinError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new WeixinError("timeout", `iLink ${path} 超时 (${options.timeoutMs}ms)`);
      }
      throw new WeixinError("network", `iLink ${path} 网络错误: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * base_info（getupdates/sendmessage 通用）。
 *
 * 只包含客户端标识，凭据只送认证头。`bot_agent` 缺省为 `OpenClaw`；
 * 这里声明 `Kiwi/<version>`，与实际驱动应用一致。
 */
function baseInfo(): Record<string, unknown> {
  return {
    channel_version: WEIXIN_CHANNEL_VERSION,
    bot_agent: WEIXIN_BOT_AGENT,
  };
}

/** 解析 ret/errcode（-14 / -2+"unknown error" → session_stale；其余 → protocol）。 */
function assertOk(body: Record<string, unknown>, endpoint: string): void {
  const ret = body.ret;
  const errcode = body.errcode;
  if (ret === undefined && errcode === undefined) return;
  const retNum = Number(ret ?? 0);
  const errNum = Number(errcode ?? 0);
  if (retNum === 0 && errNum === 0) return;
  if (retNum === SESSION_EXPIRED_ERRCODE || errNum === SESSION_EXPIRED_ERRCODE) {
    throw new WeixinError("session_stale", `${endpoint}: 会话过期 (ret=${ret}, errcode=${errcode})`);
  }
  if (
    (retNum === RATE_LIMIT_ERRCODE || errNum === RATE_LIMIT_ERRCODE) &&
    String(body.errmsg ?? "").toLowerCase() === "unknown error"
  ) {
    throw new WeixinError("session_stale", `${endpoint}: 会话过期 (ret=-2 unknown error)`);
  }
  throw new WeixinError("protocol", `${endpoint}: ret=${ret} errcode=${errcode} errmsg=${String(body.errmsg ?? "")}`);
}

/** 从 item_list 提取文本（type:1 的 text_item.text；非文本消息返回空串）。 */
function extractText(raw: Record<string, unknown>): string {
  const items = raw.item_list;
  if (!Array.isArray(items)) return "";
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (item.type === ITEM_TEXT) {
      const textItem = item.text_item;
      if (isRecord(textItem) && typeof textItem.text === "string") return textItem.text;
    }
  }
  return "";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
