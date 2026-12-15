#!/usr/bin/env node
/** Save or restore the merchant's source files, without creating a WorkBuddy application binding. */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readlinkSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { copyDeploymentTree } from "./copy-deployment-tree.mjs";
import { resolveBoundDirectory, resolveUpgradeTarget, restoredReceiptPath } from "./resolve-upgrade-target.mjs";

const schema = "kiwi.workbuddy.source-backup/1";
const hiddenHostState = name => name === ".workbuddy" || name === ".kiwi-upgrades" || /^\.wbapp_.*\.genie$/.test(name);
const hash = value => "sha256:" + createHash("sha256").update(value).digest("hex");
const inside = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);

function fingerprint(root) {
  const aggregate = createHash("sha256");
  let files = 0;
  const buffer = Buffer.alloc(64 * 1024);
  function visit(rel) {
    const file = path.join(root, rel);
    const stat = lstatSync(file);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      aggregate.update(JSON.stringify([rel, "dir", mode]) + "\n");
      const names = readdirSync(file).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      for (const name of names) {
        if (hiddenHostState(name)) throw new Error("PLATFORM_STATE_IN_SOURCE");
        visit(rel ? rel + "/" + name : name);
      }
    } else if (stat.isFile()) {
      const digest = createHash("sha256");
      const fd = openSync(file, "r");
      try {
        let length;
        while ((length = readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, length));
      } finally { closeSync(fd); }
      aggregate.update(JSON.stringify([rel, "file", mode, digest.digest("hex")]) + "\n");
      files++;
    } else if (stat.isSymbolicLink()) {
      const value = readlinkSync(file);
      if (path.isAbsolute(value) || !inside(root, path.resolve(path.dirname(file), value)) || !inside(root, realpathSync(file))) {
        throw new Error("EXTERNAL_SOURCE_LINK");
      }
      aggregate.update(JSON.stringify([rel, "link", value]) + "\n");
    } else throw new Error("UNSUPPORTED_SOURCE_ENTRY");
  }
  visit("");
  return { tree: "sha256:" + aggregate.digest("hex"), files };
}

const backupDigest = record => hash(JSON.stringify([schema, record.app_id, record.origin, record.version, record.tree]));

// Workbench "export deployment config" payload (kiwi-deployment-config-export/1).
// Restores only the two identity files into a platform-bound empty directory;
// the program still comes from the verified staged package. No binding is created.
const exportSchema = "kiwi-deployment-config-export/1";
const exportPaths = ["cloud.config.json", "pilot/merchant.yaml"];
const exportHash = value => "sha256:" + createHash("sha256").update(value, "utf8").digest("hex");
const exportDigest = files => exportHash(JSON.stringify(files.map(file => ({ path: file.path, sha256: file.sha256 }))));

function restoreExport(scope, location, expectedDigest) {
  const target = resolveBoundDirectory(scope);
  if (!lstatSync(location).isFile()) throw new Error("EXPORT_INVALID");
  const file = path.join(realpathSync(location));
  if (inside(target.local_dir, file) || inside(file, target.local_dir)) throw new Error("BACKUP_DIRECTORY_OVERLAP");
  let doc;
  try { doc = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("EXPORT_INVALID"); }
  const files = doc?.files;
  if (doc?.format !== exportSchema || !Array.isArray(files) || files.length !== exportPaths.length ||
      files.some((entry, index) => entry?.path !== exportPaths[index] || typeof entry?.content !== "string" ||
        exportHash(entry.content) !== entry?.sha256)) throw new Error("EXPORT_INVALID");
  if (doc.digest !== exportDigest(files) || doc.digest !== expectedDigest) throw new Error("EXPORT_DIGEST_MISMATCH");
  let config;
  try { config = JSON.parse(files[0].content); } catch { throw new Error("EXPORT_INVALID"); }
  if (String(config?.public_origin).replace(/\/$/, "") !== target.origin) throw new Error("EXPORT_IDENTITY_MISMATCH");
  if (readdirSync(target.local_dir).length) throw new Error("RESTORE_REQUIRES_EMPTY_DIRECTORY");
  const temp = mkdtempSync(path.join(path.dirname(target.local_dir), ".kiwi-export-restore-"));
  try {
    const staged = path.join(temp, "config");
    for (const entry of files) {
      const dest = path.join(staged, entry.path);
      mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, entry.content, { mode: 0o600, flag: "wx" });
      if (exportHash(readFileSync(dest, "utf8")) !== entry.sha256) throw new Error("EXPORT_CHANGED_DURING_RESTORE");
    }
    const current = resolveBoundDirectory(scope);
    if (current.local_dir !== target.local_dir || readdirSync(target.local_dir).length) throw new Error("RESTORE_TARGET_CHANGED");
    const receipt = restoredReceiptPath(target);
    mkdirSync(path.dirname(receipt), { recursive: true, mode: 0o700 });
    const pending = path.join(temp, "restore.json");
    writeFileSync(pending, JSON.stringify({
      schema: "kiwi.workbuddy.restored-export/1", directory: target.local_dir,
      app_id: target.app_id, origin: target.origin, digest: expectedDigest,
      files: files.map(entry => ({ path: entry.path, sha256: entry.sha256 })),
      restored_at: new Date().toISOString(),
    }) + "\n", { mode: 0o600, flag: "wx" });
    // Keep the target empty and retryable if the receipt cannot be persisted.
    renameSync(pending, receipt);
    renameSync(staged, target.local_dir);
    return { status: "export_restored", files: files.length, digest: expectedDigest, origin: target.origin };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}


function checkSource(root, origin, version) {
  const read = name => {
    const file = path.join(root, name);
    if (!lstatSync(file).isFile()) throw new Error("BACKUP_IDENTITY_MISMATCH");
    return JSON.parse(readFileSync(file, "utf8"));
  };
  if (String(read("cloud.config.json").public_origin).replace(/\/$/, "") !== origin ||
      read("package.json").version !== version || !lstatSync(path.join(root, "pilot")).isDirectory() ||
      !lstatSync(path.join(root, "pilot", "merchant.yaml")).isFile()) throw new Error("BACKUP_IDENTITY_MISMATCH");
}

function run(args) {
  const [action, workspace, appId, origin, location, expectedDigest] = args;
  if (!["save", "restore", "restore-export"].includes(action) || args.length !== (action === "save" ? 5 : 6) ||
      !path.isAbsolute(location) || (action !== "save" && !/^sha256:[a-f0-9]{64}$/.test(expectedDigest))) {
    throw new Error("BACKUP_ARGUMENT_INVALID");
  }
  const scope = { workspace, appId, origin };
  if (action === "restore-export") return restoreExport(scope, location, expectedDigest);
  const target = action === "save" ? resolveUpgradeTarget(scope) : resolveBoundDirectory(scope);
  const backup = path.join(realpathSync(path.dirname(location)), path.basename(location));
  if (inside(target.local_dir, backup) || inside(backup, target.local_dir)) throw new Error("BACKUP_DIRECTORY_OVERLAP");
  const source = path.join(backup, "source");
  const manifest = path.join(backup, "backup.json");
  if (action === "save") {
    checkSource(target.local_dir, target.origin, target.version);
    const start = fingerprint(target.local_dir);
    mkdirSync(backup, { mode: 0o700 }); // exclusive; a complete previous backup is never overwritten
    try {
      copyDeploymentTree(target.local_dir, source);
      if (fingerprint(source).tree !== start.tree || fingerprint(target.local_dir).tree !== start.tree) throw new Error("SOURCE_CHANGED_DURING_BACKUP");
      const record = { schema, app_id: target.app_id, origin: target.origin, version: target.version, ...start };
      writeFileSync(manifest, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
      return { status: "source_saved", files: start.files, digest: backupDigest(record) };
    } catch (error) {
      rmSync(backup, { recursive: true, force: true });
      throw error;
    }
  }

  if (!lstatSync(backup).isDirectory() || !lstatSync(source).isDirectory() || !lstatSync(manifest).isFile()) throw new Error("BACKUP_INVALID");
  const record = JSON.parse(readFileSync(manifest, "utf8"));
  if (record.schema !== schema || record.app_id !== target.app_id || record.origin !== target.origin ||
      backupDigest(record) !== expectedDigest || fingerprint(source).tree !== record.tree) throw new Error("BACKUP_TARGET_OR_DIGEST_MISMATCH");
  if (readdirSync(target.local_dir).length) throw new Error("RESTORE_REQUIRES_EMPTY_DIRECTORY");
  checkSource(source, target.origin, record.version);
  const temp = mkdtempSync(path.join(path.dirname(target.local_dir), ".kiwi-source-restore-"));
  try {
    const staged = path.join(temp, "source");
    copyDeploymentTree(source, staged);
    if (fingerprint(staged).tree !== record.tree) throw new Error("BACKUP_CHANGED_DURING_RESTORE");
    const current = resolveBoundDirectory(scope);
    if (current.local_dir !== target.local_dir || readdirSync(target.local_dir).length) throw new Error("RESTORE_TARGET_CHANGED");
    // Same-volume rename succeeds only over an empty directory; if another writer arrived, keep their files.
    renameSync(staged, target.local_dir);
    return { status: "source_restored", files: record.files, digest: expectedDigest, version: record.version };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

try { console.log(JSON.stringify(run(process.argv.slice(2)))); }
catch (error) {
  const code = /^[A-Z][A-Z0-9_]{2,80}$/.test(error.message) ? error.message : "SOURCE_BACKUP_OR_RESTORE_FAILED";
  console.error(JSON.stringify({status: "hold", code}));
  process.exitCode = 1;
}
