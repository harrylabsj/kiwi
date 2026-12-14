// Only for the disposable child. No HTTP gateway, tunnel or external network.
// Relay the test store's public card and signed Catalog calls to the parent.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { readFileSync } from "node:fs";
// Run the actual installed conversation-only program with the legacy
// browser shell unavailable. Any load, including a lazy fallback, fails here.
const legacyPage = pathToFileURL(join(process.cwd(), "app/http/merchant-management/page.js")).href;
registerHooks({
  load(url, context, next) {
    if (url.split(/[?#]/,1)[0] === legacyPage) throw Error("Unexpected legacy workbench load");
    return next(url, context);
  },
});
assert.equal(typeof process.send, "function");
const permitted = new Set(["https://kiwi-fixture.app.workbuddy.host", "https://catalog.example"]);
const waiting = new Map();
let next = 0;
process.on("disconnect", () => process.exit(1));
process.on("message", (event) => {
  const finish = waiting.get(event.id);
  if (!finish) return;
  waiting.delete(event.id);
  finish(event);
});
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  assert.ok(permitted.has(url.origin) && !url.username && !url.password && !url.hash);
  if (url.hostname === "kiwi-fixture.app.workbuddy.host")
    assert.equal(url.pathname + url.search, "/.well-known/agent-card.json");
  const id = ++next;
  const response = await new Promise((resolve, reject) => {
    const abort = () => {
      waiting.delete(id);
      reject(Error("local runtime request cancelled"));
    };
    init.signal?.throwIfAborted();
    init.signal?.addEventListener("abort", abort, { once: true });
    waiting.set(id, (result) => {
      init.signal?.removeEventListener("abort", abort);
      resolve(result);
    });
    process.send(
      {
        id,
        url: url.href,
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        body: init.body === undefined ? undefined : Buffer.from(init.body).toString("utf8"),
      },
      (error) => {
        if (error) abort();
      },
    );
  });
  if (response.failed) throw Error("isolated catalog unavailable");
  return new Response(response.body || null, {
    status: response.status,
    headers: response.headers,
  });
};

// Installed buyer checks use a separate transport. Route only public search
// and the synthetic store's inquiry check/relay to the local Catalog. Preserve
// the original signed request bytes and let Catalog decide availability.
assert.equal(JSON.parse(readFileSync("build-manifest.json", "utf8")).local_test_only, true);
const network = pathToFileURL(join(process.cwd(), "app/merchant-gateway/pinned-fetch.js"));
const actual = await import(network.href);
mock.module(network, {
  namedExports: {
    ...actual,
    createPinnedFetch:
      () =>
      async (input, init = {}) => {
        const target = new URL(String(input));
        assert.equal(target.origin, "https://catalog.example");
        const method = init.method ?? "GET";
        if (target.pathname === "/v1/listings/search") {
          assert.equal(method, "GET");
        } else {
          assert.match(target.pathname, /^\/v1\/agents\/cagt_[A-Za-z0-9_-]{1,123}\/public-inquiry$/);
          assert.equal(target.search, "");
          assert.ok(method === "GET" || method === "POST");
        }
        return globalThis.fetch(target, init);
      },
  },
});
