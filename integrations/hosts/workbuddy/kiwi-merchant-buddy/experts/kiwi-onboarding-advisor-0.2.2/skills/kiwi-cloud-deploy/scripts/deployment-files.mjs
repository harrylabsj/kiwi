import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { copyDeploymentTree } from "./copy-deployment-tree.mjs";

const PROGRAM = ["app", "contracts", "scripts", "index.js", "package.json"];
// Some older publication directories also contain files from the npm distribution.
const HISTORICAL = ["prepare.mjs", "runtime-package.json", "deployment-lock.json", "shipping-source.json", "shipping-sbom.cdx.json"];
const HASH = /^sha256:[0-9a-f]{64}$/;

export function hashFile(file) {
  if (!lstatSync(file).isFile()) throw new Error("REGULAR_FILE_REQUIRED");
  return "sha256:" + createHash("sha256").update(readFileSync(file)).digest("hex");
}

function verifiedEntries(manifest, version, digest) {
  if (!HASH.test(digest) || manifest.runtime_version !== version || manifest.artifact_sha256 !== digest ||
      !Array.isArray(manifest.files) || !manifest.files.length) throw new Error("ARTIFACT_PIN_MISMATCH");
  const entries = new Map();
  for (const item of manifest.files) {
    const name = item.path;
    if (typeof name !== "string" || name.includes("\\") || name.includes("\0") ||
        name.split("/").some(part => !part || part === "." || part === "..") || entries.has(name) ||
        !HASH.test(item.sha256)) throw new Error("MANIFEST_INVALID");
    entries.set(name, item.sha256);
  }
  const lines = [...entries].map(([name, hash]) => Buffer.from(name + "\0" + hash)).sort(Buffer.compare);
  const aggregate = createHash("sha256").update(lines.map(line => line.toString()).join("\n")).digest("hex");
  if ("sha256:" + aggregate !== digest) throw new Error("ARTIFACT_PIN_MISMATCH");
  return entries;
}

function treeFiles(root, rel) {
  const full = path.join(root, rel);
  const st = lstatSync(full);
  if (st.isFile()) return [rel];
  if (!st.isDirectory()) throw new Error("UNSUPPORTED_DEPLOYMENT_ENTRY");
  return readdirSync(full).flatMap(name => treeFiles(root, rel + "/" + name));
}

// Verify the files actually sent to WorkBuddy, including the deployment lock renamed for npm.
export function deploymentPlan(staged, live, version, digest) {
  const manifestPath = path.join(staged, "build-manifest.json");
  hashFile(manifestPath);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const entries = verifiedEntries(manifest, version, digest);
  const pkg = JSON.parse(readFileSync(path.join(staged, "package.json"), "utf8"));
  if (pkg.version !== version) throw new Error("ARTIFACT_VERSION_MISMATCH");
  const names = [...PROGRAM, ...HISTORICAL.filter(name => existsSync(path.join(live, name)))];
  const files = [];
  for (const name of names) {
    const present = [...entries.keys()].some(rel => rel === name || rel.startsWith(name + "/"));
    if (present) files.push({ source: name, dest: name });
    else if (existsSync(path.join(live, name)) || !["contracts", "scripts"].includes(name)) {
      throw new Error("DEPLOYMENT_LAYOUT_CHANGED");
    }
  }
  const lock = entries.has("deployment-lock.json") ? "deployment-lock.json" : "package-lock.json";
  if (!entries.has(lock)) throw new Error("DEPLOYMENT_LOCK_MISSING");
  files.push({ source: lock, dest: "package-lock.json" }, { source: "build-manifest.json", dest: "build-manifest.json" });
  const manifestHash = hashFile(manifestPath);
  function verify(root, copied) {
    for (const { source, dest } of files) {
      const prefix = copied ? dest : source;
      if (source === "build-manifest.json") {
        if (hashFile(path.join(root, prefix)) !== manifestHash) throw new Error("DEPLOYMENT_FILES_CHANGED");
        continue;
      }
      const expected = [...entries.keys()].filter(rel => rel === source || rel.startsWith(source + "/"));
      const actual = treeFiles(root, prefix);
      if (actual.length !== expected.length) throw new Error("DEPLOYMENT_FILE_SET_MISMATCH");
      for (const rel of actual) {
        const name = source + rel.slice(prefix.length);
        if (hashFile(path.join(root, rel)) !== entries.get(name)) throw new Error("DEPLOYMENT_FILES_CHANGED");
      }
    }
  }
  verify(staged, false);
  return {
    names: files.map(item => item.dest),
    copyTo(directory) {
      for (const { source, dest } of files) {
        copyDeploymentTree(path.join(staged, source), path.join(directory, dest));
      }
      verify(directory, true);
    },
    verifyInstalled(directory) { verify(directory, true); },
  };
}
