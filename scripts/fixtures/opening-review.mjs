/** Explicit opt-in browser check with a disposable Catalog account. No sign-in
 * secrets are exposed to the browser. Serve only one local request and decision. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { dirname, join } from "node:path";

export async function reviewInBrowser({ python, catalogRepo, root, view, account }) {
  assert.match(view.opening_id, /^opn_[A-Za-z0-9_-]{32}$/);
  const admin = process.env.KIWI_CATALOG_ADMIN_REPO ?? join(dirname(catalogRepo), "kiwi-catalog-admin");
  const html = execFileSync(python, ["-c",
    "import sys; from kiwi_catalog_admin.portal.merchant_pages import portal_store_opening; " +
    "print(portal_store_opening(sys.argv[1])['__html__'])", view.opening_id], {
    cwd: root, timeout: 10000, encoding: "utf8",
    env: { PATH:process.env.PATH, PYTHONPATH:admin, PYTHONDONTWRITEBYTECODE:"1", HOME:root },
  });
  const path = "/v1/accounts/store-openings/" + view.opening_id;
  const page = "/portal/openings/" + view.opening_id;
  const decision = Promise.withResolvers();
  let addr, consumed = false;
  const server = createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("x-frame-options", "DENY");
    try {
      assert.equal(request.headers.host, addr);
      if (request.method === "GET" && request.url === page) {
        response.writeHead(200, { "content-type":"text/html; charset=utf-8" }).end(html);
        return;
      }
      const json = value => response.writeHead(200, { "content-type":"application/json" }).end(JSON.stringify(value));
      if (request.method === "GET" && request.url === path) {
        json(await account.protectedRequest("GET", path));
        return;
      }
      assert.ok(!consumed && request.method === "POST" &&
        [path + "/confirm", path + "/cancel"].includes(request.url));
      assert.equal(request.headers.origin, "http://" + addr);
      assert.equal(request.headers["content-type"],"application/json");
      let body = "";
      for await (const chunk of request) {
        body += chunk;
        assert.ok(body.length <= 256);
      }
      assert.deepEqual(JSON.parse(body), {intent_digest:view.intent_digest});
      assert.equal(consumed,false);
      consumed = true;
      const result = await account.protectedRequest("POST", request.url, JSON.parse(body));
      json(result);
      decision.resolve(result);
    } catch {
      response.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  addr = "127.0.0.1:" + server.address().port;
  const timer = setTimeout(() => decision.reject(Error("No local review decision")), 240000);
  try {
    console.log("LOCAL TEST REVIEW http://" + addr + page);
    return await decision.promise;
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeIdleConnections();
  }
}
