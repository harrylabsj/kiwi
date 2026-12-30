import process from "node:process";
import { URL } from "node:url";
// The standalone report skill invokes the adapter in a separate process.
// Simulate the private host there, with transport limited to a fixture port.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { account, app, signFixture } from "./workbuddy-owner-fixture.ts";
const { runOwnerCommand } = await import(new URL("./adapter.mjs", import.meta.url).href);
const dir = process.env.KIWI_WORKBUDDY_ADAPTER_DIR;
let port;
try {
  port = readFileSync(join(dir, "fixture-port"), "utf8");
} catch {
  port = "0";
}
if (!/^\d{1,5}$/.test(port)) throw Error("Unexpected fixture port");
const origin = "https://weekly-" + port + ".app.workbuddy.host";
const transport = globalThis.fetch;
globalThis.fetch = (url, init) => {
  if (String(url) !== origin + "/mcp") throw Error("Unexpected fixture destination");
  return transport("http://127.0.0.1:" + port + "/mcp", init);
};
process.exitCode = await runOwnerCommand(
  process.argv.slice(2),
  async () => ({
    origin,
    appId: app,
    scope: account,
    openingRef: account,
    merchantId: "fixture-" + port,
    signOperation: async (digest) => signFixture(origin, digest),
  }),
  () => dir,
);
