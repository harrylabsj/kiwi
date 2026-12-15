// "Original publish directory lost" rehearsal for verify-store-journey
// --managed-failover --lost-publish-directory.
//
// Chain under test (docs/workbuddy-upgrade-without-publish-directory.md M5):
//   the original simulated workspace (binding included) is deleted first, then
//   config is exported through the running instance's real owner API. After
//   shutdown the installed program copy is removed too. Only the export and an
//   independently built next package are used: restore-export into a fresh
//   platform-bound empty directory -> discover -> adopted-config prepare/claim
//   -> dependency install -> managed (workbench) upgrade path.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { developmentProgram, installCloud } from "./installed-cloud.mjs";
import { deploymentPlan } from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)),
  "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts");

export async function adoptLostPublishDirectory({ exportData, origin, appId, fromVersion, projection }) {
  assert.ok(appId, "platform app id is required for the fresh binding");
  assert.equal(exportData?.format, "kiwi-deployment-config-export/1");
  assert.ok(/^\d+\.\d+\.\d+$/.test(fromVersion), "the online version comes from the real installation");
  const work = mkdtempSync(path.join(tmpdir(), "kiwi-lost-publish-"));
  const retained = mkdtempSync(path.join(tmpdir(), "kiwi-adopted-store-"));
  const adopted = path.join(retained, "publish");
  let completed = false;
  try {
    const configText = exportData.files[0].content;
    const profileText = exportData.files[1].content;
    const digest = exportData.digest;
    const exported = path.join(work, "export.json");
    writeFileSync(exported, JSON.stringify(exportData), { mode: 0o600, flag: "wx" });

    // A different, freshly bound workspace. Nothing is copied from the old directory.
    const workspace = path.join(work, "workspace");
    const restored = path.join(workspace, "publish");
    mkdirSync(restored, { recursive: true });
    const markerId = appId.startsWith("wbapp_") ? appId : `wbapp_${appId}`;
    writeFileSync(path.join(workspace, `.${markerId}.genie`), `appId: ${appId}\nlocalDir: publish\n`, { mode: 0o600 });

    // The verified next program, produced independently of the old directory.
    const scratch = path.join(work, "candidate");
    const source = path.join(scratch, "src");
    const staged = path.join(scratch, "program");
    for (const folder of [scratch, source, staged]) mkdirSync(folder, { mode: 0o700 });
    const manifest = developmentProgram(source, { rehearsalVersion: "9.1.0" });
    const toVersion = JSON.parse(readFileSync(path.join(source, "package.json"), "utf8")).version;
    const plan = deploymentPlan(source, staged, toVersion, manifest.artifact_sha256);
    plan.copyTo(staged);
    // PROGRAM 不含部署锁；upgrade-in-place 需要 staged 的 deployment-lock.json
    // （发送时重命名为 package-lock.json），从发行源目录补齐。
    copyFileSync(path.join(source, "deployment-lock.json"), path.join(staged, "deployment-lock.json"));
    installCloud({ root: scratch, artifact: staged });
    plan.verifyInstalled(staged);

    const run = (name, args) => {
      try {
        const out = execFileSync(process.execPath, [path.join(scripts, name), ...args], { encoding: "utf8" });
        return JSON.parse(out);
      } catch (error) {
        console.error("adoption step failed", name, args[0], error.status, String(error.stdout ?? ""), String(error.stderr ?? "").slice(0, 600));
        throw error;
      }
    };
    const restore = run("recover-source.mjs", ["restore-export", workspace, appId, origin, exported, digest]);
    assert.equal(restore.status, "export_restored");
    assert.equal(readFileSync(path.join(restored, "cloud.config.json"), "utf8"), configText);
    assert.equal(readFileSync(path.join(restored, "pilot/merchant.yaml"), "utf8"), profileText);

    // Discovery runs before any preparation, exactly as the skill instructs.
    const projectionFile = path.join(work, "installation.json");
    writeFileSync(projectionFile, JSON.stringify(projection), { mode: 0o600, flag: "wx" });
    const catalog = ["--catalog-installation", projectionFile];
    const discovered = run("discover-target.mjs", [workspace, appId, origin, ...catalog]);
    assert.equal(discovered.status, "config_restored");
    assert.equal(discovered.local_program, "absent");

    console.log("PASS restored store matched the original Catalog installation");
    const prep = ["prepare", ...catalog, "--workspace", workspace, "--app-id", appId, "--origin", origin,
      "--staged", staged, "--from-version", fromVersion, "--version", toVersion,
      "--artifact-sha256", manifest.artifact_sha256, "--adopted-config"];
    const dry = run("upgrade-in-place.mjs", [...prep, "--dry-run"]);
    assert.equal(dry.local_program, "absent");
    const row = run("upgrade-in-place.mjs", prep);
    assert.equal(row.status, "prepared");
    const claim = run("upgrade-in-place.mjs", ["claim-publish", "--workspace", workspace, "--app-id", appId,
      "--origin", origin, "--operation", row.operation_id, "--staged", staged]);
    assert.equal(claim.status, "submission_reserved");
    assert.equal(readFileSync(path.join(restored, "cloud.config.json"), "utf8"), configText);
    // Platform-side dependency installation after publication: prepare only ships
    // program files, while `node index.js` needs the locked node_modules present.
    mkdirSync(path.join(work, "adopted-install"), { mode: 0o700 });
    installCloud({ root: path.join(work, "adopted-install"), artifact: restored });
    renameSync(restored, adopted);
    completed = true;
    return {
      directory: adopted,
      evidence: { from: fromVersion, to: toVersion, operation_id: row.operation_id },
      dispose: () => rmSync(retained, { recursive: true, force: true }),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (!completed) rmSync(retained, { recursive: true, force: true });
  }
}
