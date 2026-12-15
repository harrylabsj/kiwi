import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertReleaseDependencies } from "../../../../scripts/lib/release-dependencies.mjs";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const files = ["package.json", "package-lock.json", "build-inputs/release0124-stage/package.json", "build-inputs/release0124-stage/package-lock.json"];
test("release dependency guard accepts the current input and rejects drift", () => {
  const root = mkdtempSync(path.join(tmpdir(), "kiwi-release-deps-"));
  try {
    for (const file of files) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      cpSync(path.join(repo, file), path.join(root, file));
    }
    assert.doesNotThrow(() => assertReleaseDependencies(root));
    for (const [file, mutate] of [
      [files[2], value => { value.dependencies.ajv = "0.0.1"; }],
      [files[2], value => { value.overrides.minimatch = "0.0.1"; }],
      [files[3], value => { value.packages[""].dependencies.ajv = "0.0.1"; }],
      [files[3], value => {
        value.packages["node_modules/@earendil-works/pi-coding-agent"].dependencies.minimatch = "11.0.9";
      }],
      [files[3], value => { value.packages["node_modules/ajv"].integrity = "changed"; }],
      [files[3], value => { delete value.packages["node_modules/ajv"]; }],
      [files[3], value => { delete value.packages["node_modules/ajv"]; value.packages["node_modules/not-in-root"] = { version: "1.0.0" }; }],
    ]) {
      const target = path.join(root, file), original = readFileSync(target, "utf8");
      const data = JSON.parse(original);
      mutate(data);
      writeFileSync(target, JSON.stringify(data));
      assert.throws(() => assertReleaseDependencies(root), /RELEASE_DEPENDENCY_MISMATCH/);
      writeFileSync(target, original);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
