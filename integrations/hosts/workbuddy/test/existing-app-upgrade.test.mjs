import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { ReceptionReplyOutbox } from "../../../../dist/a2a/reception/reply-outbox.js";
import { BuyerFollowups } from "../../../../dist/merchant-core/support/buyer-followups.js";
import { AlipayCollectionStore } from "../../../../dist/merchant-core/collection/alipay-store.js";
import { deviceAuthority } from "../../../../dist/cloud/device-authority.js";
import { seedWeixinHistory } from "../../../../scripts/fixtures/weixin-continuity.mjs";
import { copyStoppedStore } from "../../../../scripts/fixtures/stopped-store-copy.mjs";
import { migrateMemorySchema } from "../../../../dist/agent/memory/schema.js";
import { openMerchantOperationsFacade } from "../../../../dist/merchant-core/ops/facade.js";
import { WorkbenchConfirmationStore } from "../../../../dist/http/merchant-management/webauthn-confirmation.js";
import { WorkbenchReconciliationStore } from "../../../../dist/http/merchant-management/reconciliation-worker.js";

const runAsync = promisify(execFile);
const host = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(path.join(tmpdir(), "kiwi-existing-upgrade-"));
const bundleManifest = JSON.parse(readFileSync(path.join(host, "release-bundle-manifest.json"), "utf8"));
const advisorVersion = bundleManifest.assets
  .filter(row => row.id === "oe_eee5ab6349f00203" && /^\d+\.\d+\.\d+$/.test(row.source_version ?? "") && row.bundle_mode === "candidate-source")
  .map(row => row.source_version)
  .sort((a, b) => {
    const left = a.split(".").map(Number), right = b.split(".").map(Number);
    return right[0] - left[0] || right[1] - left[1] || right[2] - left[2];
  })[0];
assert.ok(advisorVersion, "No candidate onboarding advisor is declared");
const assets = [
  ["skill", "os_1ea25f81ce98fea3", "0.4.0", "kiwi-cloud-deploy"],
  ["advisor", "oe_eee5ab6349f00203", advisorVersion, "kiwi-onboarding-advisor/skills/kiwi-cloud-deploy"],
  ["team", "oe_a1da12ace3d9c62c", "0.1.6", "kiwi-launch-team/skills/kiwi-cloud-deploy"],
];
const packs = {};
const id = "wbapp_fixture";
const origin = "https://test-shop.app.workbuddy.host";
const hash = data => "sha256:" + createHash("sha256").update(data).digest("hex");

function inventory(dir, parent = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => {
    const name = parent + item.name;
    const file = path.join(dir, item.name);
    return item.isDirectory() ? inventory(file, name + "/") : [[name, hash(readFileSync(file))]];
  }).sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

before(() => {
  for (const [kind, asset, version, root] of assets) {
    const output = path.join(temp, kind);
    execFileSync(process.execPath, [path.join(host, "build-asset-zips.mjs"), "--out-dir", output, "--asset", asset, "--version", version]);
    const report = JSON.parse(readFileSync(path.join(output, "BUILD-REPORT.json")));
    assert.deepEqual(report.status_counts, { built: 0, candidate: 1, hold: 0 });
    execFileSync("unzip", ["-q", path.join(output, asset + "-v" + version + ".zip"), "-d", path.join(output, "unpacked")]);
    packs[kind] = path.join(output, "unpacked", root);
  }
});
after(() => rmSync(temp, { recursive: true, force: true }));

function write(dir, name, body) {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
}

function fixture() {
  const dir = mkdtempSync(path.join(temp, "case-"));
  const workspace = path.join(dir, "work-B");
  const live = path.join(workspace, "publish");
  const stage = path.join(dir, "candidate");
  write(workspace, "." + id + ".genie", "appId: " + id + "\nname: demo\nlocalDir: publish\n");
  write(live, "cloud.config.json", { public_origin: origin, data_dir: "/workspace/.kiwi-runtime-shop" });
  write(live, "pilot/merchant.yaml", "agent_id: original-shop\n");
  for (const [folder, version] of [[live, "0.12.32"], [stage, "0.12.43"]]) {
    write(folder, "app/main.js", "export const version = " + JSON.stringify(version));
    write(folder, "index.js", 'export * from "./app/main.js";');
    write(folder, "package.json", { name: "@harrylabsj/kiwi-merchant-cloud", version });
    write(folder, "runtime-package.json", { version });
  }
  write(live, "package-lock.json", { version: "0.12.32" });
  write(stage, "deployment-lock.json", { version: "0.12.43" });
  const files = inventory(stage).map(([name, sha256]) => ({ path: name, sha256 }));
  const digest = hash(files.map(f => f.path + "\0" + f.sha256).join("\n"));
  write(stage, "build-manifest.json", { runtime_version: "0.12.43", artifact_sha256: digest, files });
  const target = ["--workspace", workspace, "--app-id", id, "--origin", origin];
  const prep = ["prepare", ...target, "--staged", stage, "--from-version", "0.12.32", "--version", "0.12.43", "--artifact-sha256", digest];
  return { dir, workspace, live, stage, digest, target, prep };
}

function script(name, kind = "skill") { return path.join(packs[kind], "scripts", name + ".mjs"); }

function run(args, pass = true, name = "upgrade-in-place", kind = "skill") {
  const out = spawnSync(process.execPath, [script(name, kind), ...args], { encoding: "utf8" });
  if (pass) assert.equal(out.status, 0, out.stderr + out.stdout);
  else assert.notEqual(out.status, 0, out.stdout);
  const json = (out.stdout + "\n" + out.stderr).split("\n").find(line => line.startsWith("{"));
  return JSON.parse(json);
}

test("all three distributed skills contain the same executable files and guidance", () => {
  const baseline = inventory(packs.skill);
  for (const pack of [packs.advisor, packs.team]) assert.deepEqual(inventory(pack), baseline);
  assert.match(readFileSync(path.join(packs.skill, "SKILL.md"), "utf8"), /claim-publish/);
  const fallback = readFileSync(path.join(packs.skill, "references", "fallback-prompt.md"), "utf8");
  assert.match(fallback, /打开商家已登记的云端任务/);
  assert.match(fallback, /待恢复绑定/);
});

test("empty directory, missing binding, migrated absolute path and legacy calls are read-only", () => {
  const f = fixture();
  const before = inventory(f.live);
  const backup = path.join(f.dir, "backup");
  renameSync(f.live, backup);
  mkdirSync(f.live);
  for (const kind of ["skill", "advisor", "team"]) {
    assert.equal(run([f.workspace, id, origin], false, "discover-target", kind).code, "TARGET_CONFIG_UNAVAILABLE");
    assert.equal(run(f.prep, false, "upgrade-in-place", kind).code, "TARGET_CONFIG_UNAVAILABLE");
  }
  assert.deepEqual(readdirSync(f.live), []);
  assert.equal(existsSync(path.join(f.workspace, ".kiwi-upgrades")), false);
  rmSync(f.live, { recursive: true }); renameSync(backup, f.live);
  assert.deepEqual(inventory(f.live), before);
  assert.equal(run([f.workspace, id, origin], true, "discover-target").status, "local_binding_matched");
  assert.equal(run(["--publish-dir", f.live, "--staged", f.stage], false).code, "OPEN_BOUND_WORKSPACE");
  const fresh = path.join(f.dir, "other"); mkdirSync(fresh);
  assert.equal(run([fresh, id, origin], false, "discover-target").code, "TARGET_MARKER_UNAVAILABLE");
  write(fresh, "." + id + ".genie", "appId: " + id + "\nlocalDir: " + f.live + "\n");
  assert.equal(run([fresh, id, origin], false, "discover-target").code, "TARGET_PATH_OUTSIDE_WORKSPACE");
  assert.equal(run([f.workspace, id, "https://other.app.workbuddy.host"], false, "discover-target").code, "TARGET_ORIGIN_MISMATCH");
});

function restoredExport(f, archive = false) {
  const hashText = value => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
  const configText = readFileSync(path.join(f.live, "cloud.config.json"), "utf8");
  const profileText = readFileSync(path.join(f.live, "pilot/merchant.yaml"), "utf8");
  const files = [
    { path: "cloud.config.json", content: configText, sha256: hashText(configText) },
    { path: "pilot/merchant.yaml", content: profileText, sha256: hashText(profileText) },
  ];
  const digest = hashText(JSON.stringify(files.map(file => ({ path: file.path, sha256: file.sha256 }))));
  const exported = path.join(f.dir, "export.json");
  write(f.dir, "export.json", { format: "kiwi-deployment-config-export/1", files, digest });
  // The original publish directory is gone (or unreadable); only the binding remains.
  if (archive) {
    const old = path.join(f.dir, "archived");
    renameSync(f.live, old);
    chmodSync(old, 0o000);
  } else rmSync(f.live, { recursive: true });
  mkdirSync(f.live);
  assert.equal(run(["restore-export", f.workspace, id, origin, exported, "sha256:" + "0".repeat(64)], false, "recover-source").code, "EXPORT_DIGEST_MISMATCH");
  assert.equal(run(["restore-export", f.workspace, id, "https://other.app.workbuddy.host", exported, digest], false, "recover-source").code, "EXPORT_IDENTITY_MISMATCH");
  const tampered = JSON.parse(readFileSync(exported, "utf8"));
  tampered.files[0].content = tampered.files[0].content.replace(origin, "https://evil.app.workbuddy.host");
  write(f.dir, "tampered.json", tampered);
  assert.equal(run(["restore-export", f.workspace, id, origin, path.join(f.dir, "tampered.json"), digest], false, "recover-source").code, "EXPORT_INVALID");
  const restore = run(["restore-export", f.workspace, id, origin, exported, digest], true, "recover-source");
  assert.equal(restore.status, "export_restored");
  assert.equal(readFileSync(path.join(f.live, "cloud.config.json"), "utf8"), configText);
  assert.equal(readFileSync(path.join(f.live, "pilot/merchant.yaml"), "utf8"), profileText);
  assert.equal(run(["restore-export", f.workspace, id, origin, exported, digest], false, "recover-source").code, "RESTORE_REQUIRES_EMPTY_DIRECTORY");
  return { exported, digest, configText, profileText };
}

test("restores a workbench config export into a bound empty directory and adopts it for upgrade", () => {
  const f = fixture();
  const { configText, profileText } = restoredExport(f);
  // Without a previous local program the ordinary prepare still refuses; the
  // adopted path pins the online version from the workbench and keeps identity.
  assert.equal(run(f.prep, false).code, "TARGET_VERSION_UNAVAILABLE");
  const dry = run([...f.prep, "--adopted-config", "--dry-run"]);
  assert.equal(dry.status, "dry_run");
  assert.equal(dry.local_program, "absent");
  const row = run([...f.prep, "--adopted-config"]);
  assert.equal(row.status, "prepared");
  assert.equal(readFileSync(path.join(f.live, "cloud.config.json"), "utf8"), configText);
  assert.equal(readFileSync(path.join(f.live, "pilot/merchant.yaml"), "utf8"), profileText);
  assert.equal(JSON.parse(readFileSync(path.join(f.live, "package.json"))).version, "0.12.43");
  assert.match(readFileSync(path.join(f.live, "app/main.js"), "utf8"), /0\.12\.43/);
  assert.equal(run(["claim-publish", ...f.target, "--operation", row.operation_id, "--staged", f.stage]).status, "submission_reserved");
});

test("discovery accepts a verified config-only restore and cross-checks the Catalog receipt", () => {
  const f = fixture();
  restoredExport(f);
  const discovered = run([f.workspace, id, origin], true, "discover-target");
  assert.equal(discovered.status, "config_restored");
  assert.equal(discovered.local_program, "absent");
  const projection = path.join(f.dir, "installation.json");
  write(f.dir, "installation.json", { status: "published", deploymentRef: "sha256:" + "b".repeat(64),
    installation: { app_id: id, runtime_origin: origin, deployment_id: "dep1", generation: 1, service_epoch: 1,
      artifact_digest: "sha256:" + "a".repeat(64) } });
  assert.equal(run([f.workspace, id, origin, "--catalog-installation", projection], true, "discover-target").status, "config_restored");
  const wrong = path.join(f.dir, "wrong-shop.json");
  write(f.dir, "wrong-shop.json", { status: "published", deploymentRef: "sha256:" + "b".repeat(64),
    installation: { app_id: "wbapp_other", runtime_origin: origin, deployment_id: "dep1", generation: 1,
      service_epoch: 1, artifact_digest: "sha256:" + "a".repeat(64) } });
  assert.equal(run([f.workspace, id, origin, "--catalog-installation", wrong], false, "discover-target").code, "CATALOG_INSTALLATION_MISMATCH");
  const dry = run([...f.prep, "--adopted-config", "--catalog-installation", projection, "--dry-run"]);
  assert.equal(dry.status, "dry_run");
  assert.equal(dry.local_program, "absent");
  assert.equal(run([...f.prep, "--adopted-config", "--catalog-installation", wrong, "--dry-run"], false).code, "CATALOG_INSTALLATION_MISMATCH");
});

test("discovery and adoption require the exact two restored files", () => {
  const f = fixture();
  restoredExport(f);
  write(f.live, "app/main.js", "export const legacy = true;");
  assert.equal(run([f.workspace, id, origin], false, "discover-target").code, "ADOPTION_DIRECTORY_NOT_CONFIG_ONLY");
  assert.equal(run([...f.prep, "--adopted-config"], false).code, "ADOPTION_DIRECTORY_NOT_CONFIG_ONLY");
  rmSync(path.join(f.live, "app"), { recursive: true });
  write(f.live, "pilot/merchant.yaml", "agent_id: changed-profile\n");
  assert.equal(run([f.workspace, id, origin], false, "discover-target").code, "PRESERVED_IDENTITY_CHANGED");
});

test("a recovery receipt is scoped to its application and directory", () => {
  const f = fixture(), g = fixture();
  restoredExport(f);
  const other = "wbapp_other", site = "https://other-shop.app.workbuddy.host";
  write(f.workspace, "." + other + ".genie", "appId: " + other + "\nlocalDir: other\n");
  cpSync(g.live, path.join(f.workspace, "other"), { recursive: true });
  write(f.workspace, "other/cloud.config.json", { public_origin: site, data_dir: "/workspace/other" });
  const args = g.prep.map(x => x === id ? other : x === origin ? site : x === g.workspace ? f.workspace : x);
  assert.equal(run([...args, "--dry-run"]).local_program, "present");
  assert.equal(run([f.workspace, id, origin], true, "discover-target").status, "config_restored");
});

test("a retry joins the same adoption and a missing receipt stops the claim", () => {
  const f = fixture();
  restoredExport(f);
  const prep = [...f.prep, "--adopted-config"];
  const row = run(prep);
  assert.equal(run(prep).operation_id, row.operation_id);
  const folder = path.join(f.workspace, ".kiwi-upgrades");
  const receipts = readdirSync(folder).filter(name => /^restored-.*\.json$/.test(name));
  assert.equal(receipts.length, 1);
  renameSync(path.join(folder, receipts[0]), path.join(f.dir, "held-receipt"));
  assert.equal(run(["claim-publish", ...f.target, "--operation", row.operation_id, "--staged", f.stage], false).code,
    "ADOPTION_RECEIPT_REQUIRED");
});

test("Catalog app and origin alone are not a complete installation", () => {
  const f = fixture();
  restoredExport(f);
  const file = path.join(f.dir, "partial.json");
  write(f.dir, "partial.json", { status: "published", deploymentRef: "sha256:" + "b".repeat(64),
    installation: { app_id: id, runtime_origin: origin } });
  assert.equal(run([...f.prep, "--adopted-config", "--catalog-installation", file], false).code,
    "CATALOG_INSTALLATION_MISMATCH");
});

test("adoption keeps the ordinary version check on a directory that still has a program", () => {
  const f = fixture();
  const wrong = f.prep.map(value => value === "0.12.32" ? "0.12.31" : value);
  assert.equal(run([...wrong, "--dry-run"], false).code, "LOCAL_AND_ONLINE_VERSION_DIFFER");
  assert.equal(run([...wrong, "--adopted-config", "--dry-run"], false).code, "LOCAL_AND_ONLINE_VERSION_DIFFER");
  // Even with the adopted flag, a versioned install reports a local program.
  const dry = run([...f.prep, "--adopted-config", "--dry-run"]);
  assert.equal(dry.local_program, "present");
});

test("prepare and claim reject a profile swapped after the verified restore", () => {
  const f = fixture();
  restoredExport(f);
  write(f.live, "pilot/merchant.yaml", "owner_id: different-fixture-shop\nagent_id: other-shop\n");
  assert.equal(run([...f.prep, "--adopted-config", "--dry-run"], false).code, "PRESERVED_IDENTITY_CHANGED");
  assert.equal(run([...f.prep, "--adopted-config"], false).code, "PRESERVED_IDENTITY_CHANGED");
});

test("claim re-checks the restore receipt before reserving a submission", () => {
  const f = fixture();
  restoredExport(f);
  const row = run([...f.prep, "--adopted-config"]);
  assert.equal(row.status, "prepared");
  write(f.live, "pilot/merchant.yaml", "owner_id: different-fixture-shop\nagent_id: other-shop\n");
  assert.equal(run(["claim-publish", ...f.target, "--operation", row.operation_id, "--staged", f.stage], false).code, "PRESERVED_IDENTITY_CHANGED");
});

test("a hand-assembled config directory without a restore receipt cannot be adopted", () => {
  const f = fixture();
  const configText = readFileSync(path.join(f.live, "cloud.config.json"), "utf8");
  rmSync(f.live, { recursive: true });
  mkdirSync(path.join(f.live, "pilot"), { recursive: true });
  writeFileSync(path.join(f.live, "cloud.config.json"), configText);
  writeFileSync(path.join(f.live, "pilot", "merchant.yaml"), "agent_id: original-shop\n");
  assert.equal(run([...f.prep, "--adopted-config", "--dry-run"], false).code, "ADOPTION_RECEIPT_REQUIRED");
});

test("the original archive is unreadable but the adopted directory still prepares", () => {
  const f = fixture();
  restoredExport(f, true);
  const old = path.join(f.dir, "archived");
  try {
    assert.equal(run([...f.prep, "--adopted-config"]).status, "prepared");
  } finally { chmodSync(old, 0o700); }
});

test("verifies the pinned program, repairs old distribution metadata and restores the full previous file set", () => {
 for (const kind of ["skill", "advisor", "team"]) {
  const f = fixture();
  const before = inventory(f.live);
  assert.equal(run([...f.prep, "--dry-run"], true, "upgrade-in-place", kind).status, "dry_run");
  assert.deepEqual(inventory(f.live), before);
  assert.equal(existsSync(path.join(f.workspace, ".kiwi-upgrades")), false);
  const row = run(f.prep, true, "upgrade-in-place", kind);
  assert.equal(row.status, "prepared");
  assert.equal(JSON.parse(readFileSync(path.join(f.live, "runtime-package.json"))).version, "0.12.43");
  assert.equal(JSON.parse(readFileSync(path.join(f.live, "package-lock.json"))).version, "0.12.43");
  assert.equal(run(f.prep, true, "upgrade-in-place", kind).operation_id, row.operation_id);
  assert.equal(run(["restore-local", ...f.target, "--operation", row.operation_id], true, "upgrade-in-place", kind).status, "restored");
  assert.deepEqual(inventory(f.live), before);
  write(f.stage, "app/main.js", "changed after verification");
  assert.equal(run(f.prep, false, "upgrade-in-place", kind).code, "DEPLOYMENT_FILES_CHANGED");
  assert.deepEqual(inventory(f.live), before);
 }
});

test("concurrent preparation joins one operation, and a lost publication response prevents resubmission", async () => {
  const f = fixture();
  const worker = () => runAsync(process.execPath, [script("upgrade-in-place"), ...f.prep], { encoding: "utf8" });
  const results = await Promise.all([worker(), worker()]);
  const ids = results.map(out => JSON.parse(out.stdout).operation_id);
  assert.equal(ids[0], ids[1]);
  assert.equal(readdirSync(f.workspace).filter(name => name.endsWith("-backup")).length, 1);
  assert.equal(run(f.prep.map(value => value === "0.12.32" ? "0.12.31" : value), false).code, "ANOTHER_UPGRADE_IN_PROGRESS");
  const op = [...f.target, "--operation", ids[0]];
  const claim = ["claim-publish", ...op, "--staged", f.stage];
  assert.equal(run(claim).status, "submission_reserved");
  assert.equal(run(claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  assert.equal(run(["status", ...f.target]).status, "submission_reserved");
  assert.equal(run(["restore-local", ...op], false).code, "CHECK_PLATFORM_BEFORE_RESTORE");
  const file = path.join(f.dir, "observation.json");
  const reconcile = ["reconcile", ...op, "--observation", file];
  write(f.dir, "observation.json", { operation_id: ids[0], app_id: id, origin, receipt_ref: "fixture-query", outcome: "not_accepted" });
  assert.equal(run(reconcile).status, "submission_reserved");
  assert.equal(run(claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  const observed = { operation_id: ids[0], app_id: id, origin, receipt_ref: "fixture-deploy-002", outcome: "published",
    runtime_version: "0.12.43", ready: false, data_verified: false };
  write(f.dir, "observation.json", { ...observed, app_id: "wbapp_other" });
  assert.equal(run(reconcile, false).code, "PLATFORM_OBSERVATION_MISMATCH");
  write(f.dir, "observation.json", observed);
  assert.equal(run(reconcile).status, "validation_pending");
  assert.equal(run(claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  write(f.dir, "observation.json", { ...observed, running_digest: f.digest, ready: true, data_verified: true });
  assert.equal(run(reconcile).status, "observed_complete");
});

function submittedUpgrade(withHistory = false, productsFile) {
  const f = fixture();
  if (productsFile) write(f.live, "cloud.config.json", {
    public_origin: origin, data_dir: "/workspace/.kiwi-runtime-shop", products_file: productsFile,
  });
  if (withHistory) write(f.live, "pilot/merchant.yaml", "owner_id: fixture-shop\nagent_id: original-shop\n");
  const row = run(f.prep);
  const op = [...f.target, "--operation", row.operation_id];
  const claim = ["claim-publish", ...op, "--staged", f.stage];
  assert.equal(run(claim).status, "submission_reserved");
  const file = path.join(f.dir, "observed.json");
  const receipt = { operation_id: row.operation_id, app_id: id, origin, receipt_ref: "deploy-unique",
    outcome: "published", runtime_version: row.version.to, ready: true, data_verified: true };
  const reconcile = (fields = {}, pass = true, options = []) => {
    write(f.dir, "observed.json", { ...receipt, ...fields });
    return run(["reconcile", ...op, "--observation", file, ...options], pass);
  };
  const status = () => run(["status", ...f.target]);
  return { ...f, claim, reconcile, status };
}

test("upgrade receipts cannot finish from version and readiness alone or reuse a different release", () => {
  const f = submittedUpgrade();
  const pending = f.reconcile();
  assert.equal(pending.status, "validation_pending");
  assert.equal(pending.program_check, "missing");
  assert.equal(f.reconcile({ running_digest: hash("different build, same version") }, false).code,
    "PLATFORM_PROGRAM_MISMATCH");
  assert.equal(f.reconcile({ receipt_ref: "other-deploy", running_digest: f.digest }, false).code,
    "PLATFORM_OBSERVATION_MISMATCH");
  assert.equal(f.status().status, "validation_pending");
  assert.equal(run(f.claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  assert.equal(f.reconcile({ running_digest: f.digest, data_verified: false }).status, "validation_pending");
  assert.equal(f.reconcile({ running_digest: f.digest, ready: false }).status, "validation_pending");
  const verified = f.reconcile({ running_digest: f.digest });
  assert.equal(verified.status, "observed_complete");
  assert.equal(verified.program_check, "observed_digest");
  assert.equal(verified.history_check, "operator_only");
  assert.equal(f.status().history_check, "operator_only");
  assert.equal(f.status().program_check, "observed_digest");
});

test("upgrade receipts compare the independent program copy and original shop identity without modifying them", () => {
  const f = submittedUpgrade();
  const installed = path.join(f.dir, "observed");
  cpSync(f.live, installed, { recursive: true });
  const source = inventory(f.live);
  const staged = inventory(f.stage);
  const observed = inventory(installed);
  const options = ["--staged", f.stage, "--installed", installed];
  for (const [file, code] of [["app/main.js", "DEPLOYMENT_FILES_CHANGED"], ["package-lock.json", "DEPLOYMENT_FILES_CHANGED"],
    ["pilot/merchant.yaml", "PRESERVED_IDENTITY_CHANGED"], ["cloud.config.json", "PRESERVED_IDENTITY_CHANGED"]]) {
    const prior = readFileSync(path.join(installed, file));
    write(installed, file, "different at the same runtime version");
    const changed = inventory(installed);
    assert.equal(f.reconcile({ running_digest: f.digest }, false, options).code, code);
    assert.equal(f.status().status, "submission_reserved");
    assert.deepEqual(inventory(installed), changed);
    write(installed, file, prior.toString());
  }
  assert.equal(f.reconcile({ running_digest: hash("unrelated") }, false, options).code, "PLATFORM_PROGRAM_MISMATCH");
  for (const other of [f.live, f.stage, f.workspace]) {
    assert.equal(f.reconcile({}, false, ["--staged", f.stage, "--installed", other]).code, "DIRECTORY_OVERLAP");
  }
  for (const partial of [["--installed", installed], ["--staged", f.stage], ["--staged", "", "--installed", ""]]) {
    assert.equal(f.reconcile({ running_digest: f.digest }, false, partial).code, "UPGRADE_ARGUMENT_REQUIRED");
  }
  assert.equal(f.reconcile({ ready: false }, true, options).status, "validation_pending");
  const verified = f.reconcile({}, true, options);
  assert.equal(verified.status, "observed_complete");
  assert.equal(verified.program_check, "installed_copy");
  assert.deepEqual(inventory(f.live), source);
  assert.deepEqual(inventory(installed), observed);
  assert.deepEqual(inventory(f.stage), staged);
});

function historyFixture(productsFile) {
  const f = submittedUpgrade(true, productsFile);
  const before = path.join(realpathSync(f.dir), "before"), after = path.join(realpathSync(f.dir), "after");
  mkdirSync(before, { mode: 0o700 });
  write(before, "merchant-identity.json", { owner_id: "fixture-shop", agent_id: "original-shop" });
  write(before, "products.json", { runtime_owner_id: "fixture-shop", products: [{ sku: "private-sku", price: 10 }] });
  const db = new DatabaseSync(path.join(before, "state.sqlite"));
  const now = () => "2026-12-14T12:00:00.000Z";
  try {
    migrateMemorySchema(db);
    db.prepare("INSERT INTO principals(principal_id,owner_id,role,created_at,updated_at) VALUES(?,?,'merchant',?,?)")
      .run("original-shop", "fixture-shop", now(), now());
    new WorkbenchConfirmationStore({ db, now });
    new WorkbenchReconciliationStore({ db, now });
    new AlipayCollectionStore(db, "fixture-shop").replace(null, {
      enabled: true, recipient: "fixture", account: "fixture@example.invalid",
    }, "original-shop", now());
    assert.ok(deviceAuthority(db, { merchantId: "fixture-shop", actorId: "original-shop", origin }, "a".repeat(64)));
    db.prepare("INSERT INTO workbench_webauthn_credentials VALUES(?,?,?,?,?,?,0,?,NULL)")
      .run("private-key-id", "fixture-shop", "original-shop", "fixture-public", new URL(origin).hostname, origin, now());
    const ops = openMerchantOperationsFacade({ db, now, merchantId: "fixture-shop" });
    ops.recordManualOrder({ source_namespace: "test", source_account_id: "fixture", external_order_id: "private-order",
      reported_by: "original-shop", observed_at: now(), currency: "CNY", total_minor: 1000,
      lines: [{ line_id: "line", sku: "private-sku", quantity: 1, amount_minor: 1000 }] });
  } finally { db.close(); }
  for (const file of readdirSync(before)) chmodSync(path.join(before, file), 0o600);
  cpSync(before, after, { recursive: true });
  chmodSync(after, 0o700);
  assert.equal(existsSync(path.join(packs.skill, "scripts/check_store_history.py")), true);
  const compare = (ok, fields = {}, destination = after) =>
    f.reconcile({ running_digest: f.digest, ...fields }, ok, ["--before-store", before, "--after-store", destination]);
  return { ...f, before, after, compare };
}

test("configured external product source cannot be replaced by matching stale directory copies", () => {
  const f = historyFixture("/workspace/catalog/goods.json");
  assert.equal(f.compare(false).code, "STORE_PRODUCT_COPIES_REQUIRED");
  assert.equal(f.status().history_check, "required");
  assert.equal(f.reconcile({running_digest: f.digest}, false).code, "STORE_PRODUCT_COPIES_REQUIRED");
  assert.equal(run(f.claim, false).code, "RECONCILE_BEFORE_PUBLISH");
});

function selectedProducts(f) {
  const oldFile = path.join(realpathSync(f.dir), "private-before.json");
  const newFile = path.join(realpathSync(f.dir), "private-after.json");
  const opts = ["--before-store", f.before, "--after-store", f.after];
  const run = (pass, fields = {}, first = oldFile, second = newFile) => f.reconcile(
    { running_digest: f.digest, ...fields }, pass,
    [...opts, "--before-products", first, "--after-products", second],
  );
  for (const file of [oldFile, newFile]) cpSync(path.join(f.before, "products.json"), file);
  return { oldFile, newFile, opts, run };
}

test("a nonstandard configured product file needs evidence even with positive operator flags", () => {
  const f = historyFixture("/workspace/catalog/goods.json");
  const result = f.reconcile({ running_digest: f.digest }, false);
  assert.equal(result.code, "STORE_PRODUCT_COPIES_REQUIRED");
  assert.equal(f.status().products_check, "required");
  const pair = selectedProducts(f);
  for (const dir of [f.before, f.after]) rmSync(path.join(dir, "products.json"));
  assert.equal(pair.run(true).status, "observed_complete");
  assert.equal(f.status().history_scope, "business_devices_channels_publications_dialogs_product_copies_v4");
});

test("external price drift holds the original receipt across retries even with identical stale default files", () => {
  const f = historyFixture();
  const pair = selectedProducts(f);
  const current = readFileSync(pair.oldFile, "utf8");
  writeFileSync(pair.newFile, current.replace('"price":10', '"price":20'));
  const result = pair.run(false);
  assert.equal(result.code, "STORE_PRODUCTS_CHANGED");
  assert.doesNotMatch(JSON.stringify(result), /private-before|private-after|private-sku|price/);
  assert.equal(f.status().products_check, "required");
  assert.equal(f.compare(false).code, "STORE_PRODUCT_COPIES_REQUIRED");
  assert.equal(pair.run(false, { receipt_ref: "replacement" }).code, "PLATFORM_OBSERVATION_MISMATCH");
  assert.equal(run(f.claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  writeFileSync(pair.newFile, current);
  assert.equal(pair.run(true, {ready:false}).status, "validation_pending");
  assert.equal(f.compare(false).code, "STORE_PRODUCT_COPIES_REQUIRED");
  assert.equal(pair.run(true).status, "observed_complete");
  assert.equal(f.status().history_scope, "business_devices_channels_publications_dialogs_product_copies_v4");
});

test("selecting product copies cannot hide a changed or missing state-directory table", () => {
  const f = historyFixture();
  const pair = selectedProducts(f);
  const table = path.join(f.after, "products.json");
  writeFileSync(table, readFileSync(table, "utf8").replace('"price":10', '"price":11'));
  assert.equal(f.compare(false).code, "STORE_PRODUCTS_CHANGED");
  assert.equal(pair.run(false).code, "STORE_PRODUCTS_CHANGED");
  rmSync(table);
  assert.equal(pair.run(false).code, "STORE_PRODUCTS_CHANGED");
  cpSync(path.join(f.before, "products.json"), table);
  assert.equal(pair.run(true).status, "observed_complete");
});

test("explicit products require independent private copies and the original owner", () => {
  const f = historyFixture();
  const { run, oldFile, newFile } = selectedProducts(f);
  const table = readFileSync(oldFile, "utf8");
  for (const file of ["relative", oldFile, path.join(f.after, "products.json"), path.join(f.before,"products.json")]) {
    assert.equal(run(false, {}, oldFile, file).code, "STORE_HISTORY_UNVERIFIED");
  }
  chmodSync(newFile, 0o644);
  assert.equal(run(false).code, "STORE_HISTORY_UNVERIFIED");
  rmSync(newFile);
  assert.equal(run(false).code, "STORE_HISTORY_UNVERIFIED");
  symlinkSync(oldFile, newFile);
  assert.equal(run(false).code, "STORE_HISTORY_UNVERIFIED");
  rmSync(newFile);
  for (const file of [oldFile, newFile]) {
    writeFileSync(file, table.replace("fixture-shop", "different-shop"), {mode:0o600});
  }
  assert.equal(run(false).code, "STORE_IDENTITY_UNVERIFIED");
  for (const file of [oldFile, newFile]) writeFileSync(file, table);
  changeHistoryFile(path.join(f.after, "state.sqlite"), "UPDATE order_lines_v2 SET amount_minor=1001");
  assert.equal(run(false).code, "STORE_ORDERS_CHANGED");
  assert.equal(f.status().products_check, "required");
});

test("partial product arguments fail without changing the submission or standard history scope", () => {
  const f = historyFixture("/workspace/.kiwi-runtime-shop/products.json");
  const { opts, oldFile, newFile } = selectedProducts(f);
  for (const flags of [[...opts, "--before-products", oldFile], [...opts, "--after-products", newFile],
    ["--before-products",oldFile,"--after-products",newFile]]) {
    assert.equal(f.reconcile({ running_digest:f.digest }, false, flags).code, "UPGRADE_ARGUMENT_REQUIRED");
    assert.equal(f.status().status,"submission_reserved");
  }
  assert.equal(f.compare(true).history_scope, "business_devices_channels_publications_dialogs_v3");
});

function changeHistoryFile(file, query) {
  const db = new DatabaseSync(file);
  try { db.exec(query); } finally { db.close(); }
}

for (const [name, group, query] of [
  ["revoked approval key", "DEVICES", "UPDATE workbench_webauthn_credentials SET revoked_at='2026-12-14'"],
  ["device authority", "DEVICES", "UPDATE owner_device_authority SET public_key='different'"],
  ["removed authority history", "DEVICES", "DROP TABLE owner_device_authorizations"],
  ["collection account", "COLLECTION", "UPDATE alipay_collection_config SET account='other@example.invalid'"],
  ["collection audit", "COLLECTION", "UPDATE alipay_collection_audit SET enabled=0"],
]) {
  test("protected history detects " + name, () => {
    const f = historyFixture();
    changeHistoryFile(path.join(f.after, "state.sqlite"), query);
    const before = inventory(f.before), after = inventory(f.after);
    const result = f.compare(false);
    assert.equal(result.code, "STORE_" + group + "_CHANGED");
    assert.doesNotMatch(JSON.stringify(result), /example.invalid|private|fixture|credential|owner_id/);
    assert.deepEqual(inventory(f.before), before);
    assert.deepEqual(inventory(f.after), after);
    assert.equal(f.status().history_check, "required");
  });
}

test("protected history checks which collection audit is current, not just the set of rows", () => {
  const f = historyFixture();
  for (const dir of [f.before, f.after]) {
    changeHistoryFile(path.join(dir, "state.sqlite"), `
      INSERT INTO alipay_collection_audit(rowid, version, merchant_id, actor_id, changed_at, enabled)
      VALUES(-1, 'earlier', 'fixture-shop', 'original-shop', '2026-12-13T12:00:00.000Z', 0);
      INSERT INTO alipay_collection_audit_changes VALUES('earlier', 0, 0, 0, 1);`);
  }
  changeHistoryFile(path.join(f.after, "state.sqlite"), "UPDATE alipay_collection_audit SET rowid=10 WHERE version='earlier'");
  assert.equal(f.compare(false).code, "STORE_COLLECTION_CHANGED");
});

test("protected history allows a newly introduced empty device table but not new recovery activity", () => {
  const f = historyFixture();
  changeHistoryFile(path.join(f.before, "state.sqlite"), "DROP TABLE workbench_device_operations");
  const busy = path.join(f.before, "..", "pending-recovery");
  copyStoppedStore(f.after, busy);
  changeHistoryFile(path.join(busy, "state.sqlite"), `
    INSERT INTO workbench_device_operations(operation_digest,merchant_id,actor_id,kind,expires_at)
    VALUES('fixture-operation','fixture-shop','original-shop','recovery','2099-01-01T00:00:00Z')`);
  assert.equal(f.compare(false, {}, busy).code, "STORE_DEVICES_CHANGED");
  assert.equal(f.compare(true).history_scope, "business_devices_channels_publications_dialogs_v3");
});

test("protected history distinguishes unconfigured collection from missing collection records", () => {
  const f = historyFixture();
  const remove = "DROP TABLE alipay_collection_audit_changes; DROP TABLE alipay_collection_audit; DROP TABLE alipay_collection_config";
  const empty = path.join(f.before, "..", "unconfigured");
  copyStoppedStore(f.after, empty);
  changeHistoryFile(path.join(empty, "state.sqlite"), remove);
  assert.equal(f.compare(false, {}, empty).code, "STORE_COLLECTION_CHANGED");
  changeHistoryFile(path.join(f.before, "state.sqlite"), remove);
  assert.equal(f.compare(false).code, "STORE_COLLECTION_CHANGED");
  changeHistoryFile(path.join(f.after, "state.sqlite"),
    "DELETE FROM alipay_collection_audit_changes; DELETE FROM alipay_collection_audit; DELETE FROM alipay_collection_config");
  assert.equal(f.compare(true).history_scope, "business_devices_channels_publications_dialogs_v3");
  const second = historyFixture();
  for (const dir of [second.before, second.after]) changeHistoryFile(path.join(dir, "state.sqlite"), remove);
  assert.equal(second.compare(true).history_check, "matched");
});

test("protected history compares offline Weixin records without touching them", async () => {
  const f = historyFixture();
  const load = async (_from, name) => import(new URL("../../../../dist/" + name + ".js", import.meta.url));
  const sample = await seedWeixinHistory({ old: null, dataDir: f.before, merchantId: "fixture-shop",
    principal: "original-shop", load });
  const channel = path.relative(f.before, path.dirname(sample.database));
  const before = inventory(f.before);
  assert.equal(f.compare(false).code, "STORE_WEIXIN_CHANGED");
  for (const [name, change, code = "STORE_WEIXIN_CHANGED"] of [
    ["owner", dir => changeHistoryFile(path.join(dir, "owner-conversation.v1.sqlite"), "UPDATE owner_binding SET epoch='changed'")],
    ["draft", dir => changeHistoryFile(path.join(dir, "owner-conversation.v1.sqlite"), "UPDATE owner_reply_draft SET body='changed'")],
    ["cursor", dir => write(dir, "sync.json", { get_updates_buf: "other", seen: [] })],
    ["account", dir => write(dir, "credentials.json", { ilink_user_id: "other-account" })],
    ["journal", dir => write(dir, "owner-conversation.v1.sqlite-wal", "pending"), "STORE_DATABASE_NOT_SETTLED"],
    ["permissions", dir => chmodSync(path.join(dir, "sync.json"), 0o644), "STORE_HISTORY_UNVERIFIED"],
  ]) {
    const copy = path.join(f.before, "..", "fixture-" + name);
    copyStoppedStore(f.before, copy);
    change(path.join(copy, channel));
    const snapshot = inventory(copy);
    const result = f.compare(false, {}, copy);
    assert.equal(result.code, code);
    assert.doesNotMatch(JSON.stringify(result), /other-account|fixture|draft|weixin-workbench|sync.json|dummy/);
    assert.deepEqual(inventory(copy), snapshot);
  }
  const original = path.join(f.before, "..", "fixture-original");
  copyStoppedStore(f.before, original);
  const verified = f.compare(true, {}, original);
  assert.equal(verified.history_check, "matched");
  assert.equal(f.status().history_scope, "business_devices_channels_publications_dialogs_v3");
  assert.deepEqual(inventory(f.before), before);
  assert.deepEqual(inventory(original), before);
});

test("buyer history holds a lost follow-up, altered answer or event even with the original listing", () => {
  const f = historyFixture();
  const dir = path.join(f.before, "a2a");
  const cases = new BuyerFollowups(dir, "fixture-shop", () => "2026-12-14T13:00:00.000Z");
  const { case_ref: ref } = cases.create({ buyer: "private-buyer", negotiation: "private-dialog",
    message: "message", index: 0, sku: "private-sku", topic: "stock", wireDigest: "private-digest" });
  cases.changeOwner("original-shop", ref, 1, { kind: "claim" });
  cases.changeOwner("original-shop", ref, 2, { kind: "answer", answer: "private-answer" });
  const first = inventory(f.before);
  assert.equal(f.compare(false).code, "STORE_DIALOGS_CHANGED");
  assert.equal(f.reconcile({ running_digest: f.digest }, false).code, "STORE_HISTORY_REQUIRED");
  for (const [name, change, expected = "STORE_DIALOGS_CHANGED"] of [
    ["event", db => changeHistoryFile(db, "DELETE FROM buyer_followup_event WHERE version=2")],
    ["answer", db => changeHistoryFile(db, "UPDATE buyer_followup_case SET answer='changed'")],
    ["journal", db => writeFileSync(db + "-wal", "pending"), "STORE_DATABASE_NOT_SETTLED"],
    ["permissions", db => chmodSync(db, 0o644), "STORE_HISTORY_UNVERIFIED"],
    ["missing-table", db => changeHistoryFile(db, "DROP TABLE buyer_followup_event"), "STORE_HISTORY_UNVERIFIED"],
  ]) {
    const copy = path.join(f.before, "..", "dialog-" + name);
    copyStoppedStore(f.before, copy);
    change(path.join(copy, "a2a", "buyer-followups.sqlite"));
    const saved = inventory(copy);
    const result = f.compare(false, {}, copy);
    assert.equal(result.code, expected);
    assert.doesNotMatch(JSON.stringify(result), /private-|buyer-followups|qa_|fixture-shop/);
    assert.deepEqual(inventory(copy), saved);
  }
  const complete = path.join(f.before, "..", "dialog-complete");
  copyStoppedStore(f.before, complete);
  changeHistoryFile(path.join(complete, "a2a", "buyer-followups.sqlite"), "VACUUM");
  assert.equal(f.compare(true, {}, complete).history_check, "matched");
  assert.deepEqual(inventory(f.before), first);
});

test("buyer history checks ledger, reply outbox, approval and replay records in stopped copies", () => {
  const f = historyFixture();
  const files = ["ledger/test.jsonl", "segments/sample.json", "segments/.redactions/sample.json",
    "context-map/context.json", "idempotency/idem-1.json", "negotiation-approvals.json",
    "reception-conversations.json", "reception-reply-outbox.json"];
  for (const file of files) putPublication(f.before, "a2a/" + file,
    file === "reception-reply-outbox.json" ? '{"version":1,"records":[]}' : '{"value":"private-old"}');
  const snapshot = inventory(f.before);
  for (const [i, file] of files.entries()) {
    const copy = path.join(f.before, "..", "dialog-file-" + i);
    copyStoppedStore(f.before, copy);
    putPublication(copy, "a2a/" + file, '{"value":"private-new"}');
    const saved = inventory(copy);
    const result = f.compare(false, {}, copy);
    assert.equal(result.code, "STORE_DIALOGS_CHANGED", file);
    assert.doesNotMatch(JSON.stringify(result), /private-|ledger|idempotency|\.json/);
    assert.deepEqual(inventory(copy), saved);
  }
  const ok = path.join(f.before, "..", "intact");
  copyStoppedStore(f.before, ok);
  assert.equal(f.compare(true, {}, ok).history_check, "matched");
  assert.deepEqual(inventory(f.before), snapshot);
});

test("buyer history permits a newly initialized empty follow-up store but no new case", () => {
  const f = historyFixture();
  const cases = new BuyerFollowups(path.join(f.after, "a2a"), "fixture-shop", () => "2026-12-14T13:00:00.000Z");
  cases.listOwner();
  const empty = path.join(f.before, "..", "empty");
  copyStoppedStore(f.after, empty);
  cases.create({ buyer: "private-buyer", negotiation: "private-dialog", message: "message",
    index: 0, sku: "private-sku", topic: "stock", wireDigest: "private-digest" });
  assert.equal(f.compare(false).code, "STORE_DIALOGS_CHANGED");
  assert.equal(f.compare(true, {}, empty).history_check, "matched");
});

test("buyer history holds unfinished work even when both copies have identical in-flight markers", () => {
  const f = historyFixture();
  for (const root of [f.before, f.after]) putPublication(root, "a2a/idempotency/inflight-abc.json", '{"message":"private"}');
  assert.equal(f.compare(false).code, "STORE_DIALOGS_UNSETTLED");
  assert.equal(f.status().history_check, "required");
  assert.equal(f.reconcile({ running_digest: f.digest }, false).code, "STORE_HISTORY_REQUIRED");
  assert.equal(run(f.claim, false).code, "RECONCILE_BEFORE_PUBLISH");
});

test("buyer history keeps uncertain replies on hold even when both outboxes match", () => {
  const f = historyFixture();
  const emit = root => {
    const dir = path.join(root, "a2a");
    mkdirSync(dir, { mode: 0o700 });
    const outbox = new ReceptionReplyOutbox({ file:path.join(dir, "reception-reply-outbox.json"),
      now: () => "2026-12-15T00:00:00Z" });
    outbox.record({ merchantId:"fixture-shop", identity:"private-buyer", contextId:"private-dialog",
      response_id:"private-reply", reply_seq:1, text_digest:"fixture", dispatch_class:"automatic", status:"unknown" });
  };
  emit(f.before);
  emit(f.after);
  const before = inventory(f.before), after = inventory(f.after);
  const result = f.compare(false);
  assert.equal(result.code, "STORE_DIALOGS_UNSETTLED");
  assert.doesNotMatch(JSON.stringify(result), /private-|outbox|fixture-shop/);
  assert.deepEqual(inventory(f.before), before);
  assert.deepEqual(inventory(f.after), after);
  assert.equal(f.status().history_check, "required");
});

test("buyer history requires distinct original reply IDs even when the two copies match", () => {
  const f = historyFixture();
  const reply = {response_id:"duplicate", status:"dispatched"};
  for (const rows of [[{status:"dispatched"}], [reply,reply], [{...reply,status:"future"}]]) {
    for (const root of [f.before, f.after])
      putPublication(root, "a2a/reception-reply-outbox.json", JSON.stringify({version:1,records:rows}));
    assert.equal(f.compare(false).code, "STORE_HISTORY_UNVERIFIED");
    assert.equal(f.status().history_check, "required");
  }
});

test("buyer history accepts settled replies and rejects an unfinished conversation write", () => {
  const f = historyFixture();
  for (const root of [f.before, f.after])
    putPublication(root, "a2a/reception-reply-outbox.json", JSON.stringify({ version:1, records:[
      {response_id:"r1", status:"dispatched"}, {response_id:"r2",status:"suppressed_unsent"}] }));
  const busy = path.join(f.before, "..", "unfinished");
  copyStoppedStore(f.after, busy);
  putPublication(busy, "a2a/reception-conversations.json.tmp", "private");
  assert.equal(f.compare(false, {}, busy).code, "STORE_DIALOGS_UNSETTLED");
  assert.equal(f.compare(true).history_check, "matched");
});

function putPublication(root, relative, value) {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, value, { mode: 0o600 });
}

for (const [name, relative] of [
  ["Excel batch", "excel-publications/" + "a".repeat(64) + ".json"],
  ["listing preview", "listing-publication/drafts/example.json"],
  ["per-SKU receipt", "listing-publication/receipts/example.receipts.json"],
  ["visibility operation", "listing-operations/" + "f".repeat(64) + ".json"],
]) {
  test("upgrade compares the complete " + name + " without exporting contents", () => {
    const f = historyFixture();
    const prefix = "private-synthetic-".repeat(9000);
    putPublication(f.before, relative, prefix + "1");
    putPublication(f.after, relative, prefix + "2");
    const before = inventory(f.before), after = inventory(f.after);
    const result = f.compare(false);
    assert.equal(result.code, "STORE_PUBLICATIONS_CHANGED");
    assert.doesNotMatch(JSON.stringify(result), /private-synthetic|\.json|[a-f0-9]{64}/);
    assert.deepEqual(inventory(f.before), before);
    assert.deepEqual(inventory(f.after), after);
    putPublication(f.after, relative, prefix + "1");
    assert.equal(f.compare(true).history_scope, "business_devices_channels_publications_dialogs_v3");
  });
}

test("empty publication directories are compatible but new records and links stop reconciliation", () => {
  const f = historyFixture();
  const receipts = path.join(f.after, "listing-publication", "receipts");
  mkdirSync(receipts, { recursive: true, mode: 0o700 });
  const file = path.join(receipts, "example.receipts.json");
  writeFileSync(file, "{}", { mode: 0o600 });
  assert.equal(f.compare(false).code, "STORE_PUBLICATIONS_CHANGED");
  renameSync(file, path.join(f.dir, "removed-receipt"));
  symlinkSync(path.join(f.dir, "removed-receipt"), file);
  assert.equal(f.compare(false).code, "STORE_HISTORY_UNVERIFIED");
  renameSync(file, path.join(f.dir, "removed-link"));
  assert.equal(f.compare(true).status, "observed_complete");
});

test("lost Excel receipt blocks reconciliation even when products and orders match", () => {
  const f = historyFixture();
  const receipt = "excel-publications/receipts/" + "b".repeat(64) + ".json";
  const value = JSON.stringify("a".repeat(64));
  putPublication(f.before, receipt, value);
  const result = f.compare(false);
  assert.equal(result.code, "STORE_PUBLICATIONS_CHANGED");
  assert.equal(f.status().history_check, "required");
  assert.equal(f.reconcile({ running_digest: f.digest }, false).code, "STORE_HISTORY_REQUIRED");
  assert.equal(run(f.claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  putPublication(f.after, receipt, value);
  assert.equal(f.compare(true).status, "observed_complete");
  assert.equal(f.status().history_scope, "business_devices_channels_publications_dialogs_v3");
});

test("history comparison cannot be dropped after a discrepancy, including across CLI restarts", () => {
  const f = historyFixture();
  const original = inventory(f.before), file = path.join(f.after, "state.sqlite");
  const db = new DatabaseSync(file);
  try { db.exec("UPDATE order_lines_v2 SET amount_minor=1001"); } finally { db.close(); }
  const changed = inventory(f.after);
  const result = f.compare(false);
  assert.equal(result.code, "STORE_ORDERS_CHANGED");
  assert.doesNotMatch(JSON.stringify(result), /private-sku|private-order|state.sqlite|1001/);
  assert.deepEqual(inventory(f.after), changed);
  assert.deepEqual(inventory(f.before), original);
  assert.equal(f.status().status, "validation_pending");
  assert.equal(f.status().history_check, "required");
  assert.equal(f.reconcile({ running_digest: f.digest }, false).code, "STORE_HISTORY_REQUIRED");
  assert.equal(f.compare(false, { receipt_ref: "different" }).code, "PLATFORM_OBSERVATION_MISMATCH");
  assert.equal(run(f.claim, false).code, "RECONCILE_BEFORE_PUBLISH");
  cpSync(path.join(f.before, "state.sqlite"), file);
  const held = f.compare(true, { data_verified: false });
  assert.equal(held.status, "validation_pending");
  assert.equal(held.history_check, "matched");
  const completed = f.compare(true);
  assert.equal(completed.history_check, "matched");
  assert.equal(completed.status, "observed_complete");
  assert.equal(f.status().history_check, "matched");
  assert.deepEqual(inventory(f.after), original);
  const legacy = new DatabaseSync(path.join(f.workspace, ".kiwi-upgrades", "operations.sqlite"));
  try {
    legacy.exec("UPDATE upgrade_check_scope SET scope='business_devices_channels_publications_v2'");
    assert.equal(f.status().history_scope, "business_devices_channels_publications_v2");
    legacy.exec("UPDATE upgrade_check_scope SET scope='business_devices_channels_v1'");
    assert.equal(f.status().history_scope, "business_devices_channels_v1");
    legacy.exec("UPDATE upgrade_check_scope SET scope='unknown_future_coverage'");
    assert.equal(f.status().history_scope, "unrecorded");
    legacy.exec("ALTER TABLE upgrade_check_scope RENAME TO previous_scope");
    assert.equal(f.status().history_check, "matched");
    assert.equal(f.status().history_scope, "unrecorded");
    legacy.exec("ALTER TABLE upgrade_checks RENAME TO previous_checks");
  } finally { legacy.close(); }
  assert.equal(f.status().status, "observed_complete");
  assert.equal(f.status().history_check, "unrecorded");
  assert.equal(f.status().program_check, "unrecorded");
});

test("history comparison requires independent, private, settled copies of this shop", () => {
  const f = historyFixture();
  assert.equal(f.compare(false, {}, f.before).code, "STORE_HISTORY_UNVERIFIED");
  const file = path.join(f.after, "state.sqlite");
  write(f.after, "state.sqlite-wal", "not checkpointed");
  assert.equal(f.compare(false).code, "STORE_DATABASE_NOT_SETTLED");
  renameSync(file + "-wal", path.join(f.dir, "removed-sidecar"));
  chmodSync(file, 0o644);
  assert.equal(f.compare(false).code, "STORE_HISTORY_UNVERIFIED");
  chmodSync(file, 0o600);
  const identity = path.join(f.after, "merchant-identity.json");
  write(f.after, "merchant-identity.json", { owner_id: "other", agent_id: "original-shop" });
  assert.equal(f.compare(false).code, "STORE_IDENTITY_CHANGED");
  cpSync(identity, path.join(f.before, "merchant-identity.json"));
  assert.equal(f.compare(false).code, "STORE_IDENTITY_UNVERIFIED");
  renameSync(identity, path.join(f.dir, "prior-identity"));
  symlinkSync(path.join(f.dir, "prior-identity"), identity);
  assert.equal(f.compare(false).code, "STORE_HISTORY_UNVERIFIED");
});

test("uses a restored local binding in a different workspace and rejects changed identity before submission", () => {
  const f = fixture();
  const next = path.join(f.dir, "recovered");
  cpSync(f.workspace, next, { recursive: true });
  renameSync(f.workspace, f.workspace + "-offline");
  const prep = f.prep.map(v => v === f.workspace ? next : v);
  const row = run(prep);
  const op = ["--workspace", next, "--app-id", id, "--origin", origin, "--operation", row.operation_id];
  write(path.join(next, "publish"), "pilot/merchant.yaml", "agent_id: changed\n");
  assert.equal(run(["claim-publish", ...op, "--staged", f.stage], false).code, "PRESERVED_IDENTITY_CHANGED");
  assert.equal(run(["status", "--workspace", next, "--app-id", id, "--origin", origin]).status, "prepared");
});

test("restores verified source files to the selected app's empty directory on a different local path", () => {
  const f = fixture();
  const before = inventory(f.live);
  const backup = path.join(f.dir, "private-backup");
  chmodSync(path.join(f.live, "app"), 0o755);
  chmodSync(path.join(f.live, "app", "main.js"), 0o755);
  const oldMask = process.umask(0o077);
  let saved;
  try { saved = run(["save", f.workspace, id, origin, backup], true, "recover-source"); }
  finally { process.umask(oldMask); }
  assert.equal(statSync(backup).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(backup, "source", "app", "main.js")).mode & 0o777, 0o755);
  const other = path.join(f.dir, "B-after-import");
  const pub = path.join(other, "publish"); mkdirSync(pub, { recursive: true });
  const restore = ["restore", other, id, origin, backup, saved.digest];
  assert.equal(run(restore, false, "recover-source").code, "TARGET_MARKER_UNAVAILABLE");
  cpSync(path.join(f.workspace, "." + id + ".genie"), path.join(other, "." + id + ".genie"));
  renameSync(f.workspace, f.workspace + "-offline");
  assert.equal(run([...restore.slice(0, -1), "sha256:" + "0".repeat(64)], false, "recover-source").code, "BACKUP_TARGET_OR_DIGEST_MISMATCH");
  assert.deepEqual(readdirSync(pub), []);
  assert.equal(run(restore, true, "recover-source").status, "source_restored");
  assert.deepEqual(inventory(pub), before);
  assert.equal(run(restore, false, "recover-source").code, "RESTORE_REQUIRES_EMPTY_DIRECTORY");
  assert.equal(run([other, id, origin], true, "discover-target").status, "local_binding_matched");
  assert.equal(run(f.prep.map(arg => arg === f.workspace ? other : arg)).status, "prepared");
});

test("a previously prepared deployment cannot lose release metadata before claiming submission", () => {
  const f = fixture();
  const row = run(f.prep);
  renameSync(path.join(f.live, "runtime-package.json"), path.join(f.dir, "moved-metadata.json"));
  assert.equal(run(["claim-publish", ...f.target, "--operation", row.operation_id, "--staged", f.stage], false).code, "DEPLOYMENT_LAYOUT_CHANGED");
  assert.equal(run(["status", ...f.target]).status, "prepared");
});

test("a shared publication directory holds discovery and upgrade before any file or journal changes", () => {
  const f = fixture();
  const before = inventory(f.live);
  symlinkSync(f.live, path.join(f.workspace, "alias"));
  for (const other of ["publish", "old/../publish", f.live, "alias", "publish/app", ".", "alias/future/subdir"]) {
    write(f.workspace, ".wbapp_other.genie", "appId: wbapp_other\nlocalDir: " + other + "\n");
    const result = run([f.workspace, id, origin], false, "discover-target");
    assert.equal(result.code, "TARGET_DIRECTORY_CONFLICT");
    assert.ok(!JSON.stringify(result).includes(f.workspace));
    assert.equal(run(f.prep, false).code, "TARGET_DIRECTORY_CONFLICT");
    assert.equal(existsSync(path.join(f.workspace, ".kiwi-upgrades")), false);
    assert.deepEqual(inventory(f.live), before);
  }
});

test("an app added after preparation cannot reserve publication or replace files, but status survives", () => {
  const f = fixture();
  const original = inventory(f.live);
  const row = run(f.prep);
  const prepared = inventory(f.live);
  const conflict = ".wbapp_unrelated.genie";
  write(f.workspace, conflict, "appId: wbapp_unrelated\nlocalDir: ./publish/\n");
  const op = [...f.target, "--operation", row.operation_id];
  assert.equal(run(["claim-publish", ...op, "--staged", f.stage], false).code, "TARGET_DIRECTORY_CONFLICT");
  assert.equal(run(["restore-local", ...op], false).code, "TARGET_DIRECTORY_CONFLICT");
  assert.equal(run(["status", ...f.target]).status, "prepared");
  assert.deepEqual(inventory(f.live), prepared);
  renameSync(path.join(f.workspace, conflict), path.join(f.dir, "fixture-marker"));
  assert.equal(run(["restore-local", ...op]).status, "restored");
  assert.deepEqual(inventory(f.live), original);
});

test("a later conflicting binding cannot prevent reconciliation of a submission already made", () => {
  const f = fixture();
  const row = run(f.prep);
  const op = [...f.target, "--operation", row.operation_id];
  assert.equal(run(["claim-publish", ...op, "--staged", f.stage]).status, "submission_reserved");
  write(f.workspace, ".wbapp_other.genie", "appId: wbapp_other\nlocalDir: publish\n");
  const file = path.join(f.dir, "observation.json");
  write(f.dir, "observation.json", { operation_id: row.operation_id, app_id: id, origin,
    receipt_ref: "fixture-deploy-003", outcome: "published", runtime_version: "0.12.43", running_digest: f.digest,
    ready: true, data_verified: true });
  assert.equal(run(["reconcile", ...op, "--observation", file]).status, "observed_complete");
  assert.equal(run(["status", ...f.target]).status, "observed_complete");
});

test("a shared publication directory cannot receive a restored source tree on a new device", () => {
  const f = fixture();
  const backup = path.join(f.dir, "backup");
  const saved = run(["save", f.workspace, id, origin, backup], true, "recover-source");
  const other = path.join(f.dir, "other");
  const pub = path.join(other, "publish");
  mkdirSync(pub, { recursive: true });
  cpSync(path.join(f.workspace, "." + id + ".genie"), path.join(other, "." + id + ".genie"));
  write(other, ".wbapp_other.genie", "appId: wbapp_other\nlocalDir: publish\n");
  const restore = ["restore", other, id, origin, backup, saved.digest];
  assert.equal(run(restore, false, "recover-source").code, "TARGET_DIRECTORY_CONFLICT");
  assert.deepEqual(readdirSync(pub), []);
  assert.deepEqual(inventory(path.join(backup, "source")), inventory(f.live));
});

test("a shared publication directory check distinguishes incomplete markers from independent work", () => {
  const f = fixture();
  const another = ".wbapp_other.genie";
  for (const body of ["appId: wbapp_other\n", "localDir: publish\nlocalDir: second\n", "localDir: publish\u007f\n"]) {
    write(f.workspace, another, body);
    const held = run(f.prep, false);
    assert.equal(held.code, "TARGET_BINDINGS_UNVERIFIED");
    assert.ok(!JSON.stringify(held).includes(f.workspace));
  }
  write(f.workspace, another, "appId: wbapp_other\nlocalDir: publish-other/future\n");
  assert.equal(run([f.workspace, id, origin], true, "discover-target").status, "local_binding_matched");
  renameSync(path.join(f.workspace, another), path.join(f.dir, "saved-marker"));
  symlinkSync(path.join(f.dir, "saved-marker"), path.join(f.workspace, another));
  assert.equal(run(f.prep, false).code, "TARGET_BINDINGS_UNVERIFIED");
  assert.equal(existsSync(path.join(f.workspace, ".kiwi-upgrades")), false);
});

test("disambiguates stores with identical display names using the selected platform id and origin", () => {
  const f = fixture();
  const other = path.join(f.workspace, "second-source");
  const otherId = "wbapp_another_fixture";
  const otherOrigin = "https://second-shop.app.workbuddy.host";
  cpSync(f.live, other, { recursive: true });
  write(other, "cloud.config.json", { public_origin: otherOrigin });
  write(f.workspace, "." + otherId + ".genie", "appId: " + otherId + "\nname: demo\nlocalDir: second-source\n");
  const previous = inventory(other);
  assert.equal(run([f.workspace, otherId, origin], false, "discover-target").code, "TARGET_ORIGIN_MISMATCH");
  assert.equal(run([f.workspace, otherId, otherOrigin], true, "discover-target").local_dir, realpathSync(other));
  assert.equal(run(f.prep).app_id, id);
  assert.deepEqual(inventory(other), previous);
});

test("restores steps already completed when a later live entry cannot be replaced", () => {
  const f = fixture();
  renameSync(path.join(f.live, "index.js"), path.join(f.live, "original-index.js"));
  symlinkSync("original-index.js", path.join(f.live, "index.js"));
  const before = inventory(f.live);
  const outcome = run(f.prep, false);
  assert.equal(outcome.status, "restored");
  assert.equal(outcome.code, "PREPARATION_FAILED");
  assert.equal(readlinkSync(path.join(f.live, "index.js")), "original-index.js");
  assert.deepEqual(inventory(f.live), before);
});
