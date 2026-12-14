// Rehearse local upgrade reconciliation with two pinned historical releases.
// Only the fixture platform receipt is simulated. No platform API is called.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installHistoricalCloud } from "./fixtures/installed-cloud.mjs";
import { prepareLegacyShop } from "./fixtures/legacy-shop.mjs";
import { deploymentPlan } from "../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

const args = process.argv.slice(2);
assert.equal(args.length, 2, "Expected two pinned historical npm archives in upgrade order");
const root = fileURLToPath(new URL("../", import.meta.url));
const cli = join(root, "integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/upgrade-in-place.mjs");
const scratch = mkdtempSync(join(root, ".kiwi-upgrade-rehearsal-"));
const programs = mkdtempSync(join(tmpdir(), "kiwi-observation-"));
const workspace = join(scratch, "workspace"), live = join(workspace, "publish");
const data = join(scratch, "state"), productFile = join(data, "products.json");
const owner = "merchant-trial", actor = "merchant-agent:" + owner;
const appId = "wbapp_upgrade_fixture", origin = "https://upgrade-fixture.app.workbuddy.host";
const catalog = "https://catalog.example";
const password = randomBytes(32).toString("hex");
const target = ["--workspace", workspace, "--app-id", appId, "--origin", origin];
const load = (dir, name) => import(pathToFileURL(join(dir, "app", name + ".js")).href);
const json = file => JSON.parse(readFileSync(file, "utf8"));
function run(action, options = [], ok = true) {
  const r = spawnSync(process.execPath, [cli, action, ...target, ...options], {
    encoding: "utf8", env: { PATH: process.env.PATH, HOME: scratch }, timeout: 60000,
  });
  const reply = JSON.parse((r.stdout + "\n" + r.stderr).split("\n").find(line => line.startsWith("{")));
  assert.equal(r.status, ok ? 0 : 1, action + " " + (reply.code ?? reply.status));
  return reply;
}
function install(name, file) {
  const base = join(programs, name), artifact = join(base, "runtime");
  mkdirSync(artifact, { recursive: true, mode: 0o700 });
  const report = installHistoricalCloud({ archive: resolve(file), root: base, artifact });
  return { artifact, staged: join(base, "package"), ...report };
}
const localFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  assert.equal(new URL(String(url)).hostname, "127.0.0.1");
  return localFetch(url, { ...init, redirect: "manual" });
};
async function checkRuntime(artifact, initial) {
  const net = createServer();
  await new Promise(resolve => net.listen(0, "127.0.0.1", resolve));
  const port = net.address().port;
  await new Promise(resolve => net.close(resolve));
  const { bootstrapCloudRuntime } = await load(artifact, "cloud/bootstrap");
  const instance = await bootstrapCloudRuntime({
    env: { PORT: String(port), KIWI_CLOUD_BIND_HOST: "127.0.0.1", KIWI_CLOUD_PUBLIC_ORIGIN: origin,
      KIWI_CLOUD_DATA_DIR: data, KIWI_CLOUD_PROFILE: join(artifact, "pilot/merchant.yaml"),
      KIWI_CLOUD_PRODUCTS_FILE: productFile, KIWI_CLOUD_A2A_AUTH: "signature", KIWI_CATALOG_URL: catalog,
      KIWI_TEST_COMMERCE_TOKEN: "fixture" },
    artifactRoot: artifact, catalogFetchImpl: async () => new Response(null, { status: 503 }), log: () => {},
  });
  try {
    const base = "http://127.0.0.1:" + port;
    assert.equal((await fetch(base + "/livez")).status, 200);
    const ready = await fetch(base + "/readyz");
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).ready, true);
    const login = await fetch(base + "/admin/login", { method: "POST", body: new URLSearchParams({ password }) });
    assert.equal(login.status, 303);
    const cookie = login.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(base + "/merchant/api/session", { headers: { cookie } })).status, 200);
    const { createFileProductSource } = await load(artifact, "cloud/product-source");
    const source = createFileProductSource({ file: productFile, merchantId: owner });
    assert.deepEqual(source.list(), initial.products);
  } finally { await instance.close(); }
}
try {
  for (const dir of [live, data]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prior = install("before", args[0]), next = install("after", args[1]);
  console.log("PASS pinned historical packages installed offline", prior.version, next.version);
  const config = JSON.stringify({ public_origin: origin, data_dir: "/workspace/.kiwi-runtime" });
  const profile = join(live, "pilot/merchant.yaml");
  mkdirSync(join(live, "pilot"));
  const initial = prepareLegacyShop({ profile, productFile, owner, actor, merchant: "mkt_fixture", catalog });
  (await load(prior.artifact, "auth/merchant-sessions")).writeAdminCredentials(data, { principalId: actor, merchantId: owner, password });
  deploymentPlan(prior.staged, live, prior.version, prior.program_digest).copyTo(live);
  writeFileSync(join(live, "cloud.config.json"), config);
  writeFileSync(join(workspace, "." + appId + ".genie"), "appId: " + appId + "\nlocalDir: publish\n");
  for (const dir of [prior.artifact, next.artifact]) {
    mkdirSync(join(dir, "pilot"));
    writeFileSync(join(dir, "pilot/merchant.yaml"), readFileSync(profile), { mode: 0o600 });
    writeFileSync(join(dir, "cloud.config.json"), config);
  }
  await checkRuntime(prior.artifact, initial);
  const retained = ["a2a-signing-key.json", "admin-credentials.json", "merchant-identity.json", "products.json"];
  const snapshots = retained.map(name => readFileSync(join(data, name)));
  const staged = ["--staged", next.staged];
  const prep = run("prepare", [...staged, "--from-version", prior.version,
    "--version", next.version, "--artifact-sha256", next.program_digest]);
  const op = ["--operation", prep.operation_id];
  assert.equal(run("claim-publish", [...op, ...staged]).status, "submission_reserved");
  const receipt = join(scratch, "observed.json");
  // Deliberately overstate readiness first. Version and booleans are insufficient.
  const observation = { operation_id: prep.operation_id, app_id: appId, origin, outcome: "published",
    receipt_ref: "fixture-observation", runtime_version: next.version, ready: true, data_verified: true };
  const lookup = [...op, "--observation", receipt];
  const compare = [...lookup, ...staged, "--installed", next.artifact];
  writeFileSync(receipt, JSON.stringify(observation));
  assert.equal(run("reconcile", lookup).status, "validation_pending");
  const main = join(next.artifact, "app/cloud/main.js");
  const original = readFileSync(main);
  writeFileSync(main, Buffer.concat([original, Buffer.from("\n// different bytes, same version\n")]));
  assert.equal(json(join(next.artifact, "package.json")).version, next.version);
  assert.equal(json(join(next.artifact, "build-manifest.json")).artifact_sha256, next.program_digest);
  assert.equal(run("reconcile", compare, false).code, "DEPLOYMENT_FILES_CHANGED");
  assert.equal(run("status").status, "validation_pending");
  assert.equal(run("claim-publish", [...op, ...staged], false).code, "RECONCILE_BEFORE_PUBLISH");
  writeFileSync(main, original);
  console.log("PASS version alone held, same-version replacement refused before execution, no repeated submission");
  await checkRuntime(next.artifact, initial);
  retained.forEach((name, i) => assert.ok(readFileSync(join(data, name)).equals(snapshots[i]), name));
  // Only after independent readiness and data checks, record a fresh observation.
  writeFileSync(receipt, JSON.stringify({ ...observation, ready: true, data_verified: true }));
  const verified = run("reconcile", compare);
  assert.equal(verified.status, "observed_complete");
  assert.equal(verified.program_check, "installed_copy");
  assert.equal(run("status").status, "observed_complete");
  console.log(JSON.stringify({ result: "PASS", from: prior.version, to: next.version, simulated_platform: true,
    version_only_held: true, same_version_change_held: true, repeated_submission_held: true,
    program_check: verified.program_check, runtime_ready: true, retained_login: true,
    retained_identity: true, retained_signer: true, products: initial.products.length }));
} finally {
  globalThis.fetch = localFetch;
  for (const dir of [scratch, programs]) rmSync(dir, { recursive: true, force: true });
}
