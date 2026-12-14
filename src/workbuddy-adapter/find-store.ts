/** A directory check stops before store discovery, owner authorization or deployment. */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { createCatalogSession, RecoveryError } from "./recovery.js";

type Status = Awaited<ReturnType<ReturnType<typeof createCatalogSession>["read"]>>;
const actions = {
  recoverable: "ask_owner_to_recover",
  multiple: "choose_original_store",
  pending: "check_original_opening",
  history: "check_original_history",
  intent_only: "check_original_application",
  no_catalog_record: "verify_workbuddy_inventory",
} as const;

function blocked(code: string) {
  return {
    status: "unverified" as const,
    code,
    scope: "catalog" as const,
    can_create_store: false as const,
  };
}

export function catalogFinding(value: Status) {
  const state = value?.catalog_store_state;
  const card = value?.card;
  const used = value?.listings?.used;
  if (
    value?.account?.email_verified !== true ||
    typeof value.account.merchant_id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.account.merchant_id)
  )
    return blocked("ACCOUNT_NOT_VERIFIED");
  if (
    typeof state !== "string" ||
    !Object.hasOwn(actions, state) ||
    !card ||
    typeof card.published !== "boolean" ||
    typeof value.onboarding?.status !== "string" ||
    typeof used !== "number" ||
    !Number.isSafeInteger(used) ||
    used < 0
  )
    return blocked("ORIGINAL_STORE_UNVERIFIED");
  if (state === "recoverable") {
    if (
      !card.published ||
      value.onboarding.status !== "published" ||
      typeof card.agent_id !== "string" ||
      !/^cagt_[a-zA-Z0-9_-]{1,90}$/.test(card.agent_id) ||
      typeof card.binding_ref !== "string" ||
      !/^bound_[a-f0-9]{64}$/.test(card.binding_ref) ||
      typeof card.card_revision !== "number" ||
      !Number.isSafeInteger(card.card_revision) ||
      card.card_revision < 1 ||
      typeof card.origin !== "string" ||
      !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(card.origin)
    )
      return blocked("ORIGINAL_STORE_UNVERIFIED");
  } else if (
    card.agent_id !== undefined ||
    card.binding_ref !== undefined ||
    card.card_revision !== undefined ||
    card.origin !== "" ||
    ((state === "no_catalog_record" || state === "intent_only") &&
      (card.published || value.onboarding.status !== "not_started" || value.listings?.used !== 0))
  ) {
    return blocked("ORIGINAL_STORE_UNVERIFIED");
  }
  // Never echo a merchant, target, signed reference, authorization URL or server text.
  return {
    status: "checked" as const,
    scope: "catalog" as const,
    catalog_store_state: state,
    next_action: actions[state as keyof typeof actions],
    can_create_store: false as const,
  };
}

function openLocalPage(url: string): Promise<void> {
  const binary =
    process.platform === "darwin"
      ? "/usr/bin/open"
      : process.platform === "linux"
        ? "/usr/bin/xdg-open"
        : undefined;
  if (!binary || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/find\/[a-zA-Z0-9_-]{43}$/.test(url))
    return Promise.reject(Error("LOCAL_BROWSER_REQUIRED"));
  return new Promise((resolve, reject) => {
    execFile(binary, [url], { timeout: 10000 }, (error) =>
      error ? reject(Error("LOCAL_BROWSER_REQUIRED")) : resolve(),
    );
  });
}

export async function findStore(present: (url: string) => Promise<void> = openLocalPage) {
  const account = createCatalogSession();
  const path = "/find/" + randomBytes(32).toString("base64url");
  let started = false,
    done = false,
    origin = "";
  let resolve!: (value: ReturnType<typeof catalogFinding>) => void;
  const result = new Promise<ReturnType<typeof catalogFinding>>((accept) => {
    resolve = accept;
  });
  const finish = (finding: ReturnType<typeof catalogFinding>) => {
    done = true;
    resolve(finding);
  };
  const server = createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    response.setHeader("content-type", "text/plain; charset=utf-8");
    if (
      done ||
      !origin ||
      request.method !== "GET" ||
      "http://" + request.headers.host !== origin
    ) {
      response.writeHead(400).end("无法处理此请求。");
      return;
    }
    try {
      if (!started && request.url === path) {
        started = true;
        const location = await account.begin(origin + "/oauth/callback");
        if (!done) response.writeHead(303, { location }).end();
        return;
      }
      if (!started || !request.url?.startsWith("/oauth/callback?")) {
        response.writeHead(404).end("无效的请求。");
        return;
      }
      const callback = new URL(request.url, origin);
      if (!account.matches(callback)) {
        response.writeHead(400).end("未匹配本次查店。");
        return;
      }
      const finding = catalogFinding(await account.accept(callback));
      response.once("finish", () => finish(finding));
      response.end(
        finding.status === "checked"
          ? "已查询目录，请返回 WorkBuddy 查看结果。未连接店铺或创建应用。"
          : "暂时无法核对原店，请返回 WorkBuddy。",
      );
    } catch (error) {
      const code = error instanceof RecoveryError ? error.code : "ORIGINAL_STORE_UNVERIFIED";
      response.once("finish", () => finish(blocked(code)));
      response.writeHead(400).end("未完成目录查店。没有更改店铺。");
    }
  });
  const timer = setTimeout(
    () => finish(blocked("RECOVERY_EXPIRED")),
    Math.max(0, account.expiresAt - Date.now()),
  );
  let revoked: boolean | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No local callback");
    origin = "http://127.0.0.1:" + address.port;
    await present(origin + path);
    await result;
  } catch {
    finish(blocked("LOCAL_BROWSER_REQUIRED"));
  } finally {
    done = true;
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    revoked = await account.close();
  }
  return {
    ...(await result),
    ...(revoked === undefined ? {} : { temporary_access_revoked: revoked }),
  };
}
