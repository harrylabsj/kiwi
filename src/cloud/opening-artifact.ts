import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const digest = (bytes: Buffer | string) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const directories = new Set(["app", "contracts", "scripts"]);
const required = ["index.js", "package.json", "package-lock.json", "app/cloud/main.js",
  "app/cloud/bootstrap.js", "app/cloud/opening-artifact.js"];

/**
 * Check the immutable files actually shipped by prepare.mjs. The aggregate
 * includes package-only metadata, but only the deployed files can be checked
 * here. The original, independent digest comes from the desktop release check.
 * No state directory, profile, secrets or installed dependencies are scanned.
 */
export function openingArtifact(root: string, version: string, moduleUrl: string = import.meta.url): string | undefined {
  try {
    const base = realpathSync(root);
    if (fileURLToPath(moduleUrl) !== join(base, "app/cloud/opening-artifact.js")) return;
    const file = join(base, "build-manifest.json");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return;
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    if (manifest?.artifact_kind !== "kiwi-merchant-cloud-package" || manifest.runtime_version !== version ||
        !Array.isArray(manifest.files) || manifest.files.length > 30000 ||
        manifest.files.length !== manifest.file_count) return;
    const expected = new Map<string, {size: number; sha256: string}>();
    const paths = new Set<string>();
    const lines: string[] = [];
    let size = 0;
    for (const entry of manifest.files) {
      const name = entry.path;
      if (typeof name !== "string" || /[\p{Cc}\\]/u.test(name) ||
          name.split("/").some((part) => !part || part === "." || part === "..") || paths.has(name) ||
          typeof entry.sha256 !== "string" || !/^sha256:[a-f0-9]{64}$/.test(entry.sha256) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0) return;
      size += entry.size;
      if (size > 256 * 1024 * 1024) return;
      paths.add(name);
      lines.push(name + "\0" + entry.sha256);
      if (name === "deployment-lock.json") expected.set("package-lock.json", entry);
      else if (name === "package-lock.json") return;
      else if (name === "index.js" || name === "package.json" || directories.has(name.split("/")[0]!))
        expected.set(name, entry);
    }
    const aggregate = digest(lines.sort().join("\n"));
    if (aggregate !== manifest.artifact_sha256 || required.some(name => !expected.has(name))) return;
    function verify(name: string): boolean {
      const path = join(base, name);
      const info = lstatSync(path);
      if (info.isDirectory() && directories.has(name.split("/")[0]!))
        return readdirSync(path).every(child => verify(name + "/" + child));
      const entry = expected.get(name);
      if (!entry || !info.isFile() || info.size !== entry.size || digest(readFileSync(path)) !== entry.sha256)
        return false;
      expected.delete(name);
      return true;
    }
    for (const name of ["index.js", "package.json", "package-lock.json", ...directories]) {
      const present = lstatSync(join(base, name), {throwIfNoEntry:false});
      if (present && !verify(name)) return;
    }
    return expected.size === 0 ? aggregate : undefined;
  } catch {
    // Legacy deployments and unreadable artifacts cannot prove a match.
    return;
  }
}
