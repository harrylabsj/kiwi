// Isolated fixture only. Keep real OAuth and MCP payloads, route the simulated host to loopback.
import assert from "node:assert/strict";
import { appendFileSync, fstatSync, writeFileSync } from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
let proofs = 0;
const trace = process.env.KIWI_FIXTURE_PROOF_TRACE;
const base = new URL(process.env.KIWI_FIXTURE_TARGET);
assert.equal(base.hostname, "127.0.0.1");
assert.equal(base.protocol, "http:");
// The test process never launches a desktop application or opens a real URL.
childProcess.execFile = (program, args, options, callback) => {
  assert.ok(["/usr/bin/open","/usr/bin/xdg-open"].includes(program));
  assert.equal(args.length,1);
  assert.match(args[0],/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/open\/[a-zA-Z0-9_-]{43}$/);
  const endpoint = fstatSync(4);
  assert.ok(endpoint.isFIFO() || endpoint.isSocket());
  writeFileSync(4, args[0] + "\n");
  callback(null);
};
syncBuiltinESMExports();
const send = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, "https://kiwi-fixture.app.workbuddy.host");
  if (url.pathname === "/control/challenge") {
    assert.equal(url.search, "");
    assert.equal(init.credentials, "omit");
    assert.deepEqual([...new Headers(init.headers).keys()].sort(), [
      "accept",
      "cache-control",
      "content-type",
    ]);
    proofs++;
    if (trace) appendFileSync(trace, "proof\n", { mode: 0o600 });
    if (trace && Number(process.env.KIWI_FIXTURE_FAIL_PROOF) === proofs)
      return Promise.resolve(new Response(null, { status: 503 }));
    return send(base.origin + url.pathname, init).then(
      (response) =>
        new Response(response.body, { status: response.status, headers: response.headers }),
    );
  }
  // Test a stale process after the platform has accepted a new deployment.
  // Only this disposable loopback fixture reports the prior version.
  if(process.env.KIWI_FIXTURE_STALE_RUNTIME==="1" && url.pathname==="/mcp" &&
     typeof init?.body==="string" && JSON.parse(init.body)?.params?.name==="kiwi_merchant_store_status"){
    return send(base.origin+url.pathname,init).then(async response=>{
      const raw=await response.text();
      const changed=raw.replace(/("runtime_version"\s*:\s*")\d+\.\d+\.\d+"/g,'$10.12.43"');
      assert.notEqual(changed,raw);
      const headers=new Headers(response.headers);
      headers.delete("content-length");
      return new Response(changed,{status:response.status,headers});
    });
  }
  if (trace) {
    const method = url.pathname === "/mcp" ? JSON.parse(init.body).params?.name : undefined;
    const action = method === "kiwi_merchant_publish_excel" ? "publish" : "authenticated";
    appendFileSync(trace, action + "\n", { mode: 0o600 });
  }
  assert.equal(new Headers(init?.headers).get("x-share-code"), "isolated-share-access");
  assert.ok(!url.search && !url.hash);
  if (
    process.env.KIWI_FIXTURE_LOSE_FIRST_RECEIPT === "1" &&
    url.pathname === "/mcp" &&
    typeof init?.body === "string" &&
    JSON.parse(init.body)?.params?.name === "kiwi_merchant_publish_excel"
  ) {
    return send(base.origin + url.pathname, init).then(async (response) => {
      await response.arrayBuffer();
      throw Error("Simulated lost first publication response");
    });
  }
  if (process.env.KIWI_FIXTURE_DROP_SAVED_REPLY==="1" && url.pathname==="/mcp" &&
      typeof init?.body==="string" && JSON.parse(init.body)?.params?.name==="kiwi_merchant_publish_saved") {
    return send(base.origin+url.pathname,init).then(async response=>{
      await response.arrayBuffer();
      throw Error("Simulated lost original-product receipt");
    });
  }
  return send(base.origin + url.pathname, init);
};
