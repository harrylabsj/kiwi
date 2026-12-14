import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { cloudModuleGraph } from "../../../../scripts/lib/cloud-module-graph.mjs";
import { openingModules, supportsMerchantOpening } from "../../../../scripts/lib/merchant-opening-package.mjs";

function program(t) {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-graph-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = new Set();
  const put = (name, text) => {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
    files.add(name);
  };
  for (const name of [...openingModules, "scripts/check-install-toolchain.mjs", "scripts/merchant-opening-package.mjs",
    "app/cloud/receive-device-decision.js", "app/cloud/managed-upgrade/provision.js"]) put(name, "export {};");
  put("index.js", "import './app/cloud/main.js'; throw Error('must never run');");
  put("app/cloud/main.js", "export * from './bootstrap.js';");
  put("app/cloud/bootstrap.js", "import 'node:crypto'; import('./desktop-readback.js');");
  put("app/cloud/desktop-readback.js", "import '../mcp/migration-input.js';");
  put("app/mcp/migration-input.js", "import '@example/allowed/tools';");
  put("prepare.mjs", "import('./scripts/merchant-opening-package.mjs');");
  const check = () => cloudModuleGraph(dir, [...files].map(path => ({ path })), {"@example/allowed":"1.0.0"});
  return { put, files, check };
}

test("cloud release recursively checks imports without executing any module", t => {
  const f = program(t);
  const result = f.check();
  assert.deepEqual(result.external_packages, ["@example/allowed"]);
  assert.ok(result.files.includes("app/mcp/migration-input.js"));
  assert.equal(result.local_edges, 5);
  f.files.delete("app/mcp/migration-input.js");
  assert.ok(supportsMerchantOpening({kiwiStoreOpeningProtocol:"kiwi-store-opening/1"}, f.files));
  assert.throws(f.check, /CLOUD_MODULE_MISSING: app\/cloud\/desktop-readback.js -> app\/mcp\/migration-input.js/);
});

test("cloud release rejects an unavailable entry, an undeclared dependency or an unknown dynamic target", t => {
  const f = program(t);
  f.put("app/cloud/bootstrap.js", "require('unexpected');");
  assert.throws(f.check, /CLOUD_DEPENDENCY_MISSING/);
  f.put("app/cloud/bootstrap.js", "import(name);");
  assert.throws(f.check, /CLOUD_DYNAMIC_IMPORT_UNVERIFIED/);
  f.put("app/cloud/bootstrap.js", "import '../../../outside.js';");
  assert.throws(f.check, /CLOUD_MODULE_MISSING/);
  f.put("app/cloud/bootstrap.js", "import '../../prepare.mjs';");
  assert.throws(f.check, /CLOUD_MODULE_NOT_DEPLOYED/);
  f.put("app/cloud/bootstrap.js", "import {");
  assert.throws(f.check, /CLOUD_MODULE_SYNTAX/);
  f.files.delete("app/cloud/receive-device-decision.js");
  assert.throws(f.check, /CLOUD_MODULE_MISSING/);
});

test("cloud release follows the managed verifier's load calls and enforces its allowlist", t => {
  const f = program(t);
  const loader = "app/cloud/managed-upgrade/artifacts.js";
  f.put("app/cloud/bootstrap.js", "import './managed-upgrade/artifacts.js';");
  const load = 'const verifierDirectory = new URL("./verifier/", import.meta.url); const load = (name) => import(new URL(name, verifierDirectory).href);';
  f.put(loader, load.replace("./verifier/", "./elsewhere/") + 'load("artifact.mjs");');
  assert.throws(f.check, /CLOUD_DYNAMIC_IMPORT_UNVERIFIED/);
  f.put(loader, load + 'load("unknown.mjs");');
  assert.throws(f.check, /CLOUD_VERIFIER_IMPORT_UNVERIFIED/);
  f.put(loader, load + 'load("artifact.mjs");');
  assert.throws(f.check, /CLOUD_MODULE_MISSING/);
  f.put("app/cloud/managed-upgrade/verifier/artifact.mjs", "export {};");
  assert.ok(f.check().files.includes("app/cloud/managed-upgrade/verifier/artifact.mjs"));
});
