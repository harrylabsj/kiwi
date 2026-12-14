// Test process only. Keep the real supervisor, runtime, OAuth client and store.
// The only upstreams are the in-process Catalog bridge and synthetic responses.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

const settings = JSON.parse(readFileSync(process.env.KIWI_LOCAL_UPGRADE_FIXTURE, "utf8"));
const relay = new URL(settings.relay);
assert.equal(relay.hostname, "127.0.0.1");
assert.equal(relay.protocol, "http:");
const root = process.env.KIWI_CLOUD_ARTIFACT_ROOT;
const manifest = JSON.parse(readFileSync(join(root, "build-manifest.json"), "utf8"));
assert.equal(manifest.local_test_only, true);
const fetchLocal = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.href === "https://www.workbuddy.cn/openapi/v2/token") {
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    const form = new URLSearchParams(init.body);
    assert.equal(form.get("client_id"), "app_local_acceptance");
    const challenge = createHash("sha256").update(form.get("code_verifier")).digest("base64url");
    const account = form.get("code").split(".")[0];
    assert.ok(["bound", "different"].includes(account));
    assert.equal(form.get("code"), account + "." + challenge);
    return Response.json({
      access_token: "local-test",
      token_type: "Bearer",
      expires_in: 3600,
      open_id: "offline-" + account,
    });
  }
  assert.ok(
    ["https://catalog.example", "https://kiwi-fixture.app.workbuddy.host"].includes(url.origin),
  );
  const response = await fetchLocal(relay, {
    method: "POST",
    redirect: "error",
    signal: init.signal,
    headers: { "content-type": "application/json", "x-test-key": settings.secret },
    body: JSON.stringify({
      url: url.href,
      method: init.method ?? "GET",
      headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body,
    }),
  });
  if (!response.ok) throw Error("Isolated relay unavailable");
  const result = await response.json();
  return new Response(result.text || null, { status: result.status, headers: result.headers });
};
const releases = JSON.stringify(settings.releases);
const provider = `
const releases=${releases};
export function createOfficialArtifactProvider(){
  return {
    async resolveLatest(current) {
      const target=current===${JSON.stringify(settings.base)}?"9.1.1":"9.1.2";
      return {version:target,handle:target,integrity:"fixture",sourceCommit:"fixture"};
    },
    async restore(artifact) {
      if(!Object.hasOwn(releases,artifact.version)||artifact.version!==artifact.handle)
        throw Error("Unexpected offline release");
      return releases[artifact.version];
    },
  };
}`;
registerHooks({
  load(url, context, next) {
    if (url.endsWith("/app/cloud/managed-upgrade/artifacts.js"))
      return { format: "module", shortCircuit: true, source: provider };
    if (url.endsWith("/app/http/merchant-management/page.js"))
      throw Error("Legacy workbench loaded");
    return next(url, context);
  },
});
if (process.send) {
  appendFileSync(
    settings.starts,
    JSON.stringify({ pid: process.pid, version: manifest.runtime_version }) + "\n",
    { mode: 0o600 },
  );
  setInterval(() => {
    if (
      existsSync(settings.crash) &&
      readFileSync(settings.crash, "utf8") === String(process.pid)
    ) {
      unlinkSync(settings.crash);
      process.exit(17);
    }
  }, 80).unref();
}
