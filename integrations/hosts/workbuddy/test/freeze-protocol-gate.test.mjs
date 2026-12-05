import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));

test("freeze leaves the source contract untouched when protocol acceptance fails", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "kiwi-freeze-gate-")));
  try {
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    cpSync(path.join(repo, "scripts/lib"), path.join(root, "scripts/lib"), { recursive: true });
    cpSync(path.join(repo, "scripts/build-npm-shipping.mjs"), path.join(root, "scripts/build-npm-shipping.mjs"));
    mkdirSync(path.join(root, "build-inputs/release0124-stage"), { recursive: true });
    for (const file of ["package.json", "package-lock.json", "build-inputs/release0124-stage/package.json", "build-inputs/release0124-stage/package-lock.json"]) {
      cpSync(path.join(repo, file), path.join(root, file));
    }
    const contract = path.join(root, "build-inputs/release0124-source.json");
    writeFileSync(contract, "existing contract\n");
    symlinkSync(path.join(repo, "node_modules"), path.join(root, "node_modules"), "dir");
    mkdirSync(path.join(root, "tests"));
    for (const file of ["handoff-e2e.test.ts", "open-inquiry-relay-denial.test.ts", "alipay-private-route.test.ts"]) {
      const outcome = file === "handoff-e2e.test.ts" ? "expect(false).toBe(true)" : "expect(true).toBe(true)";
      writeFileSync(path.join(root, "tests", file), `import { test, expect } from "vitest"; test("protocol fixture", () => { ${outcome}; });\n`);
    }
    const result = spawnSync(process.execPath, [path.join(root, "scripts/build-npm-shipping.mjs"), "--freeze-source"], { cwd: root, encoding: "utf8", timeout: 60000 });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr + result.stdout, /protocol fixture/);
    assert.match(result.stderr + result.stdout, /expected false to be true/);
    assert.equal(readFileSync(contract, "utf8"), "existing contract\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
