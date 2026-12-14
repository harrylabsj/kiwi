// Disposable store only. The fixture owns the synthetic login. The browser
// gets the unmodified Runtime form and follows the real adapter callback.
// Do not pass a test password, session cookie, callback code or auth URL to stdout.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export async function reviewOwnerInBrowser({ html, csrf, decide, expectedCallback }) {
  assert.equal(expectedCallback.hostname, "127.0.0.1");
  assert.equal(expectedCallback.protocol, "http:");
  assert.equal(expectedCallback.pathname, "/oauth/callback");
  assert.ok(!expectedCallback.search && !expectedCallback.hash && expectedCallback.port);
  assert.match(html, /<form method="post" action="\/oauth\/authorize">/);
  assert.doesNotMatch(
    html,
    /\/merchant\/|\/admin\/login|(?:code_challenge|redirect_uri|access_token|sharecode)=/,
  );
  const page = "/review/" + randomBytes(24).toString("hex");
  const result = Promise.withResolvers();
  let address,
    used = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    // Chrome sends Origin: null on a form POST under no-referrer. Keep
    // same-origin POST verification; the cross-port callback gets no referrer.
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    try {
      assert.equal(req.headers.host, address);
      assert.ok(!used);
      if (req.method === "GET" && req.url === page) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
        return;
      }
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/oauth/authorize");
      assert.equal(req.headers.origin, "http://" + address);
      assert.equal(req.headers["content-type"], "application/x-www-form-urlencoded");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        assert.ok(body.length <= 1024);
      }
      const fields = new URLSearchParams(body);
      assert.deepEqual([...fields.keys()].sort(), ["csrf", "decision"]);
      assert.ok(fields.get("csrf") === csrf);
      const choice = fields.get("decision");
      assert.ok(!used && ["approve", "deny"].includes(choice));
      used = true;
      try {
        const target = await decide(choice);
        assert.equal(target.origin, expectedCallback.origin);
        assert.equal(target.pathname, expectedCallback.pathname);
        assert.ok(!target.username && !target.password && !target.hash);
        assert.equal(target.searchParams.getAll("state").length, 1);
        assert.equal(target.searchParams.getAll("code").length, choice === "approve" ? 1 : 0);
        assert.equal(target.searchParams.get("error"), choice === "deny" ? "access_denied" : null);
        res.once("finish", () => result.resolve(choice));
        res.writeHead(303, { location: target.href }).end();
      } catch {
        result.reject(Error("Test owner callback not verified"));
        res.writeHead(502).end();
      }
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  address = "127.0.0.1:" + server.address().port;
  const deadline = setTimeout(() => result.reject(Error("No test owner decision")), 90000);
  try {
    console.log("LOCAL TEST OWNER http://" + address + page);
    return await result.promise;
  } finally {
    clearTimeout(deadline);
    server.close();
    server.closeIdleConnections();
  }
}
