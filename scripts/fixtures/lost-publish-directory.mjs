// "Original publish directory lost" rehearsal for verify-store-journey
// --managed-failover --lost-publish-directory.
//
// Chain under test (docs/workbuddy-upgrade-without-publish-directory.md M5):
//   export config from the stopped instance -> restore-export into a fresh
//   platform-bound empty directory -> adopted-config prepare/claim with a
//   verified next program -> hand the restored directory to the managed
//   (workbench) upgrade path. The second upgrade then needs no publish directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { developmentProgram, installCloud } from "./installed-cloud.mjs";
import { deploymentPlan } from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

const scripts = path.join(path.dirname(fileURLToPath(import.meta.url)),
  "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts");
const hashText = value => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");

export async function adoptLostPublishDirectory({ artifact, origin, appId }) {
  assert.ok(appId, "platform app id is required for the fresh binding");
  const work = mkdtempSync(path.join(tmpdir(), "kiwi-lost-publish-"));
  const retained = mkdtempSync(path.join(tmpdir(), "kiwi-adopted-store-"));
  const adopted = path.join(retained, "publish");
  let completed = false;
  try {
    const configText = readFileSync(path.join(artifact, "cloud.config.json"), "utf8");
    const profileText = readFileSync(path.join(artifact, "pilot", "merchant.yaml"), "utf8");
    // The declared online version comes from the workbench, not from local files.
    // The adopted program stays a real development build: the managed launcher
    // rejects synthetic rehearsal versions as its starting program.
    const fromVersion = "0.12.48";
    const files = [
      { path: "cloud.config.json", content: configText, sha256: hashText(configText) },
      { path: "pilot/merchant.yaml", content: profileText, sha256: hashText(profileText) },
    ];
    const digest = hashText(JSON.stringify(files.map(file => ({ path: file.path, sha256: file.sha256 }))));
    const exported = path.join(work, "export.json");
    writeFileSync(exported, JSON.stringify({ format: "kiwi-deployment-config-export/1", files, digest }), { mode: 0o600 });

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
    const manifest = developmentProgram(source);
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

    const prep = ["prepare", "--workspace", workspace, "--app-id", appId, "--origin", origin,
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
    return { directory: adopted, evidence: { from: fromVersion, to: toVersion, operation_id: row.operation_id } };
  } finally {
    rmSync(work, { recursive: true, force: true });
    if (!completed) rmSync(retained, { recursive: true, force: true });
  }
}
