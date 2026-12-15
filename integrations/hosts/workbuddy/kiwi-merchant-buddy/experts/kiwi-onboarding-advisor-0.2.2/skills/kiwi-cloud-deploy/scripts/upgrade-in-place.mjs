#!/usr/bin/env node
/** Prepare or reconcile one existing WorkBuddy application in its verified workspace. */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { copyDeploymentTree } from "./copy-deployment-tree.mjs";
import { deploymentPlan, hashFile } from "./deployment-files.mjs";
import { checkRestoredIdentity, discoverUpgradeTarget, checkCatalogInstallation, locateUpgradeTarget, resolveUpgradeTarget, targetGuidance } from "./resolve-upgrade-target.mjs";
import { ensureNoDowngrade } from "./transaction.mjs";
import { HISTORY_SCOPE, PRODUCT_HISTORY_SCOPE, inTransaction, lastOperation, reservePreparation, setState, summary, withJournal } from "./upgrade-journal.mjs";

const ACTIONS = {
  prepare: ["--staged", "--from-version", "--version", "--artifact-sha256"],
  status: [],
  "claim-publish": ["--operation", "--staged"],
  reconcile: ["--operation", "--observation"],
  "restore-local": ["--operation"],
};

function parse(argv) {
  const args = [...argv];
  const action = args[0] && !args[0].startsWith("--") ? args.shift() : "prepare";
  if (!Object.hasOwn(ACTIONS, action)) throw new Error("UNKNOWN_ACTION");
  if (args.includes("--publish-dir")) throw new Error("OPEN_BOUND_WORKSPACE");
  const values = {};
  const fields = ["--workspace", "--app-id", "--origin", ...ACTIONS[action]];
  if (action === "prepare") fields.push("--catalog-installation");
  if (action === "reconcile") fields.push("--staged", "--installed", "--before-store", "--after-store", "--before-products", "--after-products");
  while (args.length) {
    const key = args.shift();
    if (action === "prepare" && (key === "--dry-run" || key === "--adopted-config") && !values[key]) { values[key] = true; continue; }
    if (!fields.includes(key) || Object.hasOwn(values, key) || !args.length || args[0].startsWith("--")) {
      throw new Error("UPGRADE_ARGUMENT_INVALID");
    }
    values[key] = args.shift();
  }
  if (["--app-id", "--origin", ...ACTIONS[action]].some(key => !values[key])) throw new Error("UPGRADE_ARGUMENT_REQUIRED");
  if (action === "reconcile") {
    if (values["--before-products"] && !values["--before-store"]) throw new Error("UPGRADE_ARGUMENT_REQUIRED");
    for (const [a, b] of [["--staged", "--installed"], ["--before-store", "--after-store"],
      ["--before-products", "--after-products"]]) {
      if ((Object.hasOwn(values, a) || Object.hasOwn(values, b)) && (!values[a] || !values[b])) {
        throw new Error("UPGRADE_ARGUMENT_REQUIRED");
      }
    }
  }
  return { action, values, workspace: values["--workspace"] ?? process.cwd(), appId: values["--app-id"], origin: values["--origin"] };
}

function stageDirectory(raw, target) {
  if (!path.isAbsolute(raw) || !lstatSync(raw).isDirectory()) throw new Error("STAGED_DIRECTORY_REQUIRED");
  const stage = realpathSync(raw);
  const publish = target.local_dir;
  if (stage === publish || stage.startsWith(publish + path.sep) || publish.startsWith(stage + path.sep)) throw new Error("DIRECTORY_OVERLAP");
  return stage;
}

function identity(dir) {
  if (!lstatSync(path.join(dir, "pilot")).isDirectory()) throw new Error("TARGET_IDENTITY_UNAVAILABLE");
  return { config: hashFile(path.join(dir, "cloud.config.json")), profile: hashFile(path.join(dir, "pilot", "merchant.yaml")) };
}

function checkIdentity(row) {
  const kept = identity(row.directory);
  if (kept.config !== row.config_hash || kept.profile !== row.profile_hash) throw new Error("PRESERVED_IDENTITY_CHANGED");
}

function verifyPrepared(plan, row) {
  const recorded = JSON.parse(row.layout).map(entry => entry.name);
  if (JSON.stringify(recorded) !== JSON.stringify(plan.names)) throw new Error("DEPLOYMENT_LAYOUT_CHANGED");
  checkIdentity(row);
  plan.verifyInstalled(row.directory);
}

function current(db, target, id) {
  const row = lastOperation(db, target);
  if (!row || row.id !== id) throw new Error("OPERATION_NOT_FOUND");
  return row;
}

function restoreFiles(row) {
  checkIdentity(row);
  const rejected = path.join(row.backup, ".withdrawn");
  const layout = JSON.parse(row.layout);
  // All candidate bytes and both identity copies are prepared before the first live rename.
  if (!existsSync(path.join(row.backup, ".swapping"))) return;
  mkdirSync(rejected, { recursive: true, mode: 0o700 });
  for (const { name, existed } of layout.slice().reverse()) {
    const live = path.join(row.directory, name);
    const saved = path.join(row.backup, name);
    const pending = path.join(row.backup, ".candidate", name);
    if (existed && !existsSync(saved)) continue;
    if (existsSync(pending) && (!existed || existsSync(live))) continue;
    if (existsSync(live)) renameSync(live, path.join(rejected, name));
    if (existed) renameSync(saved, live);
  }
}

function replaceFiles(target, row, plan) {
  const pending = path.join(row.backup, ".candidate");
  mkdirSync(row.backup, { mode: 0o700 });
  mkdirSync(pending, { mode: 0o700 });
  const saveTemp = path.join(row.backup, ".saving");
  mkdirSync(saveTemp, { mode: 0o700 });
  mkdirSync(path.join(row.backup, "pilot"), { mode: 0o700 });
  copyDeploymentTree(path.join(row.directory, "cloud.config.json"), path.join(row.backup, "cloud.config.json"));
  copyDeploymentTree(path.join(row.directory, "pilot", "merchant.yaml"), path.join(row.backup, "pilot", "merchant.yaml"));
  plan.copyTo(pending);
  const savedIdentity = identity(row.backup);
  if (savedIdentity.config !== row.config_hash || savedIdentity.profile !== row.profile_hash) throw new Error("BACKUP_IDENTITY_CHANGED");
  const scope = { workspace: target.workspace, appId: target.app_id, origin: target.origin };
  const again = target.adopted ? discoverUpgradeTarget(scope) : resolveUpgradeTarget(scope);
  if (again.local_dir !== row.directory || (again.version !== undefined && again.version !== row.from_version)) throw new Error("REGISTERED_TARGET_CHANGED");
  checkIdentity(row);
  if (target.adopted && again.local_program !== "absent") throw new Error("ADOPTION_DIRECTORY_NOT_CONFIG_ONLY");
  mkdirSync(path.join(row.backup, ".swapping"));
  for (const { name, existed } of JSON.parse(row.layout)) {
    const live = path.join(row.directory, name);
    const stat = lstatSync(live, { throwIfNoEntry: false });
    if (Boolean(stat) !== existed || (stat && !stat.isDirectory() && !stat.isFile())) throw new Error("DEPLOYMENT_LAYOUT_CHANGED");
    if (existed) {
      const saved = path.join(row.backup, name);
      if (stat.isDirectory()) renameSync(live, saved);
      else {
        const temp = path.join(saveTemp, name);
        copyDeploymentTree(live, temp);
        renameSync(temp, saved);
      }
    }
    renameSync(path.join(pending, name), live);
  }
  checkIdentity(row);
  plan.verifyInstalled(row.directory);
}

function prepare(request) {
  // --adopted-config is only for a directory restored by restore-export with no
  // local program. A directory that still has a program keeps the ordinary
  // version check, adopted flag or not; the online version always comes from
  // the merchant workbench via --from-version.
  const adopted = request.values["--adopted-config"] === true;
  const target = adopted ? discoverUpgradeTarget(request) : resolveUpgradeTarget(request);
  target.adopted = target.local_program === "absent";
  const v = request.values;
  const pin = { from: v["--from-version"], to: v["--version"], digest: v["--artifact-sha256"] };
  ensureNoDowngrade(pin.to, pin.from);
  const stage = stageDirectory(v["--staged"], target);
  const plan = deploymentPlan(stage, target.local_dir, pin.to, pin.digest);
  const kept = identity(target.local_dir);
  checkCatalogInstallation(v["--catalog-installation"], target);
  if (v["--dry-run"]) {
    if (target.version !== undefined && target.version !== pin.from) throw new Error("LOCAL_AND_ONLINE_VERSION_DIFFER");
    return { status: "dry_run", app_id: target.app_id, origin: target.origin, version: { from: pin.from, to: pin.to },
      artifact_sha256: pin.digest, files: plan.names, kept, backup_dir: null, local_program: target.local_program ?? "present" };
  }
  const layout = plan.names.map(name => ({ name, existed: existsSync(path.join(target.local_dir, name)) }));
  return withJournal(target, true, db => {
    const { row, fresh } = reservePreparation(db, target, pin, layout, kept);
    if (!fresh) {
      if (row.state === "prepared") verifyPrepared(plan, row);
      return { ...summary(row), resumed: true };
    }
    // The reservation is durable before a live file can move. A crash leaves the backup and recovery handle.
    return inTransaction(db, () => {
      const active = current(db, target, row.id);
      if (active.state !== "preparing") throw new Error("OPERATION_CHANGED");
      try {
        replaceFiles(target, active, plan);
        setState(db, active, "prepared");
      } catch {
        let state = "needs_recovery";
        try { restoreFiles(active); state = "restored"; } catch { /* preserve the recovery handle */ }
        setState(db, active, state);
        return { ...summary(lastOperation(db, target)), code: "PREPARATION_FAILED" };
      }
      return summary(lastOperation(db, target));
    });
  });
}

// A version string is not a program identity. A trusted platform may
// report a running digest, or an operator can compare an independent copy.
// Neither path authenticates where the operator obtained the observation.
function programCheck(row, item, values) {
  const reported = Object.hasOwn(item, "running_digest");
  if (reported && item.running_digest !== row.digest) throw new Error("PLATFORM_PROGRAM_MISMATCH");
  if (!values["--installed"]) return reported ? "observed_digest" : "missing";
  const staged = stageDirectory(values["--staged"], { local_dir: row.directory });
  const installed = stageDirectory(values["--installed"], { local_dir: row.directory });
  for (const dir of [staged, row.backup]) {
    if (installed === dir || installed.startsWith(dir + path.sep) || dir.startsWith(installed + path.sep)) {
      throw new Error("DIRECTORY_OVERLAP");
    }
  }
  const plan = deploymentPlan(staged, installed, row.target_version, row.digest);
  verifyPrepared(plan, { ...row, directory: installed });
  return "installed_copy";
}

// Optional local comparison on the authorized host. Do not move private
// snapshots to a desktop just to populate a platform observation.
function historyCheck(row, item, values) {
  if (!values["--before-store"] && !item.data_verified) return "not_checked";
  const profile = path.join(row.directory, "pilot", "merchant.yaml");
  checkIdentity(row);
  const copies = values["--before-products"] ? [values["--before-products"], values["--after-products"]] : [];
  // A stale default table must not stand in for a known nonstandard product source.
  const config = JSON.parse(readFileSync(path.join(row.directory, "cloud.config.json"), "utf8"));
  if (!copies.length && config.products_file &&
      (!config.data_dir || config.products_file !== path.join(config.data_dir, "products.json"))) {
    throw new Error("STORE_PRODUCT_COPIES_REQUIRED");
  }
  if (!values["--before-store"]) return "operator_only";
  const script = fileURLToPath(new URL("./check_store_history.py", import.meta.url));
  const result = spawnSync("python3", ["-I", "-B", script, values["--before-store"], values["--after-store"], profile, ...copies], {
    encoding: "utf8", env: { PATH: process.env.PATH }, timeout: 120000, maxBuffer: 4096,
  });
  let report;
  try { report = JSON.parse(result.stdout); } catch { throw new Error("STORE_HISTORY_UNVERIFIED"); }
  const scope = copies.length ? PRODUCT_HISTORY_SCOPE : HISTORY_SCOPE;
  if (result.status !== 0 || report?.status !== "matched" || report.scope !== scope) {
    const reason = report?.reason;
    if (["products_changed", "orders_changed", "approvals_changed", "operations_changed", "publications_changed",
      "devices_changed", "collection_changed", "weixin_changed", "dialogs_changed", "dialogs_unsettled",
      "identity_changed", "identity_unverified", "database_not_settled"].includes(reason)) {
      throw new Error("STORE_" + reason.toUpperCase());
    }
    throw new Error("STORE_HISTORY_UNVERIFIED");
  }
  checkIdentity(row);
  return "matched";
}

function observationState(row, values) {
  const file = values["--observation"];
  const st = lstatSync(file);
  if (!st.isFile() || st.size > 8192) throw new Error("PLATFORM_OBSERVATION_INVALID");
  const item = JSON.parse(readFileSync(file, "utf8"));
  if (item.operation_id !== row.id || item.app_id !== row.app_id || item.origin !== row.origin ||
      typeof item.receipt_ref !== "string" || !/^[A-Za-z0-9._:-]{1,160}$/.test(item.receipt_ref) ||
      (row.state !== "submission_reserved" && item.receipt_ref !== row.receipt_ref)) throw new Error("PLATFORM_OBSERVATION_MISMATCH");
  // A local note cannot authorize a second upload after a missing response.
  if (item.outcome === "not_accepted" && row.state === "submission_reserved") return ["submission_reserved", item.receipt_ref];
  if (item.outcome !== "published" || item.runtime_version !== row.target_version ||
      typeof item.ready !== "boolean" || typeof item.data_verified !== "boolean") throw new Error("PLATFORM_OBSERVATION_INCOMPLETE");
  const program = programCheck(row, item, values);
  if (row.state === "history_pending" && !values["--before-store"]) throw new Error("STORE_HISTORY_REQUIRED");
  const productCopies = Boolean(values["--before-products"]);
  if (row.state === "product_history_pending" && !productCopies) throw new Error("STORE_PRODUCT_COPIES_REQUIRED");
  let history;
  try {
    history = historyCheck(row, item, values);
  } catch (error) {
    // Commit the hold with its original receipt. A subsequent invocation
    // must not simply omit the copies after a discrepancy or an interrupted read.
    const code = /^STORE_[A-Z_]+$/.test(error.message) ? error.message : "STORE_HISTORY_UNVERIFIED";
    const requireProducts = productCopies || code === "STORE_PRODUCT_COPIES_REQUIRED";
    return [requireProducts ? "product_history_pending" : "history_pending", item.receipt_ref, program, "required", code];
  }
  const complete = item.ready && item.data_verified && program !== "missing";
  const pending = productCopies ? "product_history_pending" :
    history === "matched" ? "history_pending" : "validation_pending";
  return [complete ? "observed_complete" : pending, item.receipt_ref, program, history];
}

function operation(request) {
  if (request.action === "prepare") return prepare(request);
  // A conflicting upload path must not prevent a prior receipt from being
  // reconciled. Neither of these operations replaces or publishes files.
  const target = locateUpgradeTarget(request, {
    observationOnly: request.action === "status" || request.action === "reconcile",
  });
  const v = request.values;
  const confirmDirectory = () => {
    const latest = locateUpgradeTarget(request);
    if (latest.local_dir !== target.local_dir || latest.workspace !== target.workspace)
      throw new Error("REGISTERED_TARGET_CHANGED");
  };
  if (request.action === "status") return withJournal(target, false, db => summary(lastOperation(db, target)));
  return withJournal(target, true, db => inTransaction(db, () => {
    const row = current(db, target, v["--operation"]);
    switch (request.action) {
      case "restore-local":
        if (!["preparing", "prepared", "needs_recovery"].includes(row.state)) throw new Error("CHECK_PLATFORM_BEFORE_RESTORE");
        confirmDirectory();
        restoreFiles(row);
        setState(db, row, "restored");
        break;
      case "claim-publish": {
        if (row.state !== "prepared") throw new Error("RECONCILE_BEFORE_PUBLISH");
        const plan = deploymentPlan(stageDirectory(v["--staged"], target), row.directory, row.target_version, row.digest);
        verifyPrepared(plan, row);
        if (JSON.parse(row.layout).some(item => item.name === "package.json" && !item.existed)) {
          checkRestoredIdentity(target);
        }
        confirmDirectory();
        setState(db, row, "submission_reserved");
        break;
      }
      case "reconcile": {
        if (!["submission_reserved", "validation_pending", "history_pending", "product_history_pending"].includes(row.state)) throw new Error("NO_SUBMISSION_TO_RECONCILE");
        const [next, ref, program, history, code] = observationState(row, v);
        setState(db, row, next, ref, { program, history, productCopies: Boolean(v["--before-products"]) });
        if (code) return { status: "hold", code, history_check: history };
        return { ...summary(lastOperation(db, target)), ...(program ? { program_check: program, history_check: history } : {}) };
      }
    }
    return summary(lastOperation(db, target));
  }));
}

try {
  const result = operation(parse(process.argv.slice(2)));
  console.log(JSON.stringify(result));
  if (result.code) process.exitCode = 1;
} catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "UPGRADE_CHECK_FAILED";
  console.error(JSON.stringify({ status: "hold", code, next: code.startsWith("TARGET_") || code === "OPEN_BOUND_WORKSPACE"
    ? targetGuidance(code) : "从原应用查询本次升级记录及实际状态，核对后续办。" }));
  process.exitCode = 1;
}
