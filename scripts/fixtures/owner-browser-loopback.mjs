// Test-only transport loaded by verify-owner-browser.mjs in a disposable child.
// Keep the real packaged CLI, its local callback, OS opener, PKCE and OAuth page.
// No remote redirect is allowed to leave the fixture, even on a failed check.
import assert from "node:assert/strict";
import http from "node:http";
import childProcess from "node:child_process";
const local = globalThis.fetch;
import { syncBuiltinESMExports } from "node:module";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { MerchantOAuthServer, MerchantOAuthStore } from "../../dist/auth/merchant-oauth.js";
import { RECOVERY_GATEWAY as gateway } from "../../dist/workbuddy-adapter/oauth.js";

const input = JSON.parse(readFileSync(0, "utf8"));
assert.equal(input.fixture, "kiwi-local-owner-browser");
assert.ok(["find-store", "recover-store"].includes(input.command));
assert.equal(process.argv[2], input.command);
const status = {
  account: { merchant_id: "mkt_local_demo", email_verified: true },
  catalog_store_state: "history",
  listings: { used: 0 },
  card: { published: false, origin: "" },
  onboarding: { status: "not_started" },
};
const db = new DatabaseSync(":memory:");
const store = new MerchantOAuthStore({ db });
const oauth = new MerchantOAuthServer({
  store,
  issuer: gateway,
  resource: gateway + "/mcp",
  connectorSource: "kiwi-merchant",
  multiMerchant: true,
  scopes: ["merchant:read", "catalog:read"],
});

let calls = 0,
  approvals = 0,
  bearer;
globalThis.fetch = async (target, init) => {
  const url = new URL(String(target));
  assert.equal(url.origin, gateway);
  assert.equal(init.redirect, "manual");
  const headers = new Headers(init.headers);
  assert.ok(!headers.has("x-share-code") && !headers.has("x-kiwi-authorization"));
  if (url.pathname === "/mcp") {
    bearer = headers.get("authorization")?.slice(7);
    assert.deepEqual(store.getAccessToken(bearer)?.scope, ["catalog:read"]);
    const request = JSON.parse(init.body);
    if (request.method !== "tools/call") {
      assert.ok(["initialize", "notifications/initialized"].includes(request.method));
      return Response.json({ result: {} });
    }
    assert.equal(request.params.name, "kiwi_catalog_get_service_status");
    assert.deepEqual(request.params.arguments, {});
    assert.equal(++calls, 1);
    return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(status) }] } });
  }
  const form = () => Object.fromEntries(new URLSearchParams(String(init.body)));
  const reply =
    url.pathname === "/.well-known/oauth-authorization-server"
      ? oauth.authorizationServerMetadata()
      : url.pathname === "/oauth/register"
        ? oauth.register(JSON.parse(init.body))
        : url.pathname === "/oauth/token"
          ? oauth.token(form())
          : url.pathname === "/oauth/revoke"
            ? oauth.revoke(form())
            : undefined;
  assert.ok(reply);
  return Response.json(reply.body ?? {}, { status: reply.status });
};

const owner = {
  principal_id: "isolated-owner",
  merchant_id: status.account.merchant_id,
  role: "owner",
};
const create = http.createServer;
let server,
  started = false,
  page,
  delivered = false,
  callbackOrigin,
  pending;
const start = input.command === "find-store" ? "/find/" : "/open/";
const send = (data) => process.send(data);

// The authorization form comes from the real Kiwi gateway implementation,
// served as a local page. Only the test sign-in identity is preselected.
http.createServer = (handler) => {
  assert.equal(server, undefined);
  server = create(async (req, res) => {
    const origin = "http://127.0.0.1:" + server.address().port;
    const url = req.url ?? "";
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (req.headers.host !== "127.0.0.1:" + server.address().port) {
      res.writeHead(421).end();
      return;
    }
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (code, headers = {}) => {
      if (code >= 300 && code < 400) {
        assert.equal(code, 303);
        const location = new URL(headers.location);
        assert.equal(location.origin, gateway);
        assert.equal(location.pathname, "/oauth/authorize");
        assert.equal(location.searchParams.get("redirect_uri"), origin + "/oauth/callback");
        assert.equal(location.searchParams.get("scope"), "catalog:read");
        assert.equal(location.searchParams.get("code_challenge_method"), "S256");
        assert.equal(page, undefined);
        const result = oauth.authorize(Object.fromEntries(location.searchParams), owner);
        assert.equal(result.status, 200);
        assert.ok(result.html.includes("授权读取目录账号和店铺状态"));
        page = result.html
          .replace("<title>", "<title>本机隔离演练 · ")
          .replace(
            '<main class="auth-shell">',
            '<main class="auth-shell"><p>本机隔离演练 · 临时账号 · 不访问真实店铺</p>',
          );
        callbackOrigin = origin;
        return writeHead(303, { location: "/kiwi-local-review" });
      }
      return writeHead(code, headers);
    };
    if (req.method === "GET" && url === "/kiwi-local-review" && page && !delivered) {
      // Only the fixed, non-secret review path may be sent on the local form POST.
      res.setHeader("referrer-policy", "same-origin");
      res.setHeader(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      );
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" }).end(page);
      send({ event: "review", port: server.address().port });
      return;
    }
    if (req.method === "POST" && url === "/oauth/authorize" && page && !delivered) {
      if (req.headers.origin !== origin) {
        send({ event: "origin_rejected" });
        res.writeHead(403).end("Local test origin not verified");
        return;
      }
      assert.equal(callbackOrigin, origin);
      let raw = "";
      for await (const part of req) {
        raw += part;
        assert.ok(raw.length <= 2048);
      }
      const form = Object.fromEntries(new URLSearchParams(raw));
      assert.ok(["approve", "deny"].includes(form.decision));
      assert.equal(delivered, false);
      delivered = true;
      const decision = oauth.authorizeSubmit(form, owner);
      const target = new URL(decision.headers.location);
      assert.equal(target.origin, origin);
      assert.equal(target.pathname, "/oauth/callback");
      approvals++;
      send({ event: "decision", decision: form.decision });
      // Keep even the temporary OAuth callback query out of browser history.
      pending = target.pathname + target.search;
      writeHead(303, { location: "/kiwi-local-result" }).end();
      return;
    }
    if (req.method === "GET" && url === "/kiwi-local-result" && pending) {
      req.url = pending;
      pending = undefined;
      await handler(req, res);
      return;
    }
    if (req.method === "GET" && url.startsWith(start) && !started) {
      assert.match(url.slice(start.length), /^[a-zA-Z0-9_-]{43}$/);
      started = true;
      send({ event: "visited", port: server.address().port });
      await handler(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  return server;
};
if (input.probe) {
  // Verify this exact local redirection path without starting a browser.
  childProcess.execFile = (program, args, options, callback) => {
    const check = async () => {
      assert.ok(["/usr/bin/open", "/usr/bin/xdg-open"].includes(program));
      const entry = new URL(args[0]);
      assert.equal(entry.origin, "http://127.0.0.1:" + server.address().port);
      const initial = await local(entry, { redirect: "manual" });
      assert.equal(initial.headers.get("location"), "/kiwi-local-review");
      const review = await local(entry.origin + "/kiwi-local-review", { redirect: "manual" });
      const html = await review.text();
      assert.ok(html.includes("本机隔离演练"));
      assert.doesNotMatch(html, /<script|<img|<link|<iframe/i);
      const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
      assert.ok(csrf);
      const next = await local(entry.origin + "/oauth/authorize", {
        method: "POST",
        headers: { origin: entry.origin },
        body: new URLSearchParams({ csrf, decision: input.probe }),
        redirect: "manual",
      });
      assert.equal(next.headers.get("location"), "/kiwi-local-result");
      const final = await local(entry.origin + "/kiwi-local-result", { redirect: "manual" });
      assert.equal(final.headers.has("location"), false);
      assert.equal(
        final.status,
        input.command === "find-store" && input.probe === "approve" ? 200 : 400,
      );
      await final.text();
    };
    void check().then(
      () => callback(null),
      () => callback(Error("local fixture did not finish")),
    );
  };
}
syncBuiltinESMExports();
process.once("disconnect", () => {
  if (!finished) process.exit(1);
});
let finished = false;
process.on("message", (msg) => {
  assert.deepEqual(msg, { event: "summary" });
  finished = true;
  send({
    event: "summary",
    started,
    approvals,
    calls,
    revoked: !!bearer && !store.getAccessToken(bearer),
  });
  db.close();
  process.disconnect();
});
