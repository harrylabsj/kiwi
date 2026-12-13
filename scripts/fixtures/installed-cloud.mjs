/** Local integration only. The test program is built from the working tree,
 * never distributed and never evidence of release approval or provenance. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { assertLockedPiPackages, writeCloudEntrypoint } from "../build-npm-shipping.mjs";
import { copyManagedUpgradeVerifier } from "../copy-managed-upgrade-verifier.mjs";
import {
  aggregate,
  assertBudget,
  distInventory,
  inventory,
  json,
  sha256,
} from "../lib/npm-shipping.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const stage = join(repo, "build-inputs/release0124-stage");
const save = (file, data) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });

export function developmentProgram(source) {
  const compiled = distInventory(repo);
  const runtime = json(join(stage, "package.json")),
    pkg = json(join(repo, "packages/merchant-cloud/package.json"));
  assert.equal(runtime.version, pkg.version);
  assert.deepEqual(runtime.dependencies, json(join(repo, "package.json")).dependencies);
  const lock = json(join(stage, "package-lock.json"));
  for (const key of ["dependencies", "engines", "packageManager", "devEngines", "allowScripts"])
    pkg[key] = runtime[key];
  lock.name = pkg.name;
  lock.version = pkg.version;
  lock.packages[""] = {
    name: pkg.name,
    version: pkg.version,
    license: pkg.license,
    dependencies: pkg.dependencies,
    engines: pkg.engines,
  };
  save(join(source, "package.json"), pkg);
  save(join(source, "deployment-lock.json"), lock);
  cpSync(join(repo, "dist"), join(source, "app"), { recursive: true });
  cpSync(join(repo, "contracts"), join(source, "contracts"), { recursive: true });
  copyManagedUpgradeVerifier(repo, source);
  cpSync(
    join(repo, "scripts/check-install-toolchain.mjs"),
    join(source, "scripts/check-install-toolchain.mjs"),
  );
  cpSync(join(repo, "packages/merchant-cloud/prepare.mjs"), join(source, "prepare.mjs"));
  writeCloudEntrypoint(source);
  const files = inventory(source);
  assert.equal(
    files.some((r) => r.symlink_target),
    false,
  );
  const hashes = new Map(files.map((f) => [f.path, f.sha256]));
  for (const item of compiled) assert.equal(hashes.get("app/" + item.path), item.sha256);
  const manifest = {
    artifact_kind: "kiwi-merchant-cloud-package",
    runtime_version: pkg.version,
    local_test_only: true,
    compiled_files: compiled.length,
    file_count: files.length,
    total_bytes: assertBudget(files),
    files,
    artifact_sha256: aggregate(files),
  };
  save(join(source, "build-manifest.json"), manifest);
  return manifest;
}

// Reuse only lock-addressed npm blobs. Do not inherit credentials, proxy,
// NODE_PATH, preload hooks, installed development modules or the user's home.
export function installCloud({ artifact, root }) {
  const file = join(artifact, "package-lock.json"),
    lock = json(file),
    pkg = json(join(artifact, "package.json"));
  const before = sha256(readFileSync(file)),
    manifest = json(join(artifact, "build-manifest.json"));
  assert.equal(manifest.local_test_only, true);
  assert.equal(before, manifest.files.find((f) => f.path === "deployment-lock.json").sha256);
  assert.equal(existsSync(join(artifact, "node_modules")), false);
  const cache = join(root, "npm-cache"),
    home = join(root, "install-home");
  mkdirSync(home, { mode: 0o700 });
  const base = execFileSync("npm", ["config", "get", "cache"], {
    cwd: repo,
    encoding: "utf8",
  }).trim();
  for (const [name, item] of Object.entries(lock.packages)) {
    if (!name || item.dev || item.devOptional) continue;
    assert.match(item.integrity, /^sha512-[a-zA-Z0-9+/]+=*$/);
    const hash = Buffer.from(item.integrity.slice(7), "base64").toString("hex");
    const blob = join(
      "_cacache",
      "content-v2",
      "sha512",
      hash.slice(0, 2),
      hash.slice(2, 4),
      hash.slice(4),
    );
    if (!existsSync(join(base, blob)) && item.optional) continue;
    assert.ok(existsSync(join(base, blob)), "Missing offline npm dependency: " + name);
    mkdirSync(dirname(join(cache, blob)), { recursive: true, mode: 0o700 });
    cpSync(join(base, blob), join(cache, blob));
  }
  const env = { HOME: home, PATH: process.env.PATH, npm_config_cache: cache };
  const installer = execFileSync("npm", ["--version"], {
    cwd: artifact,
    env,
    encoding: "utf8",
  }).trim();
  assert.equal("npm@" + installer, pkg.packageManager);
  execFileSync("npm", ["ci", "--offline", "--omit=dev", "--no-audit", "--no-fund"], {
    cwd: artifact,
    env,
    timeout: 120000,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(sha256(readFileSync(file)), before);
  let installed = 0;
  for (const [key, row] of Object.entries(lock.packages)) {
    if (!key || row.dev || row.devOptional) continue;
    const path = join(artifact, key, "package.json");
    if (row.optional && !existsSync(path)) continue;
    assert.ok(realpathSync(path).startsWith(realpathSync(artifact) + sep + "node_modules" + sep));
    assert.equal(json(path).version, row.version);
    installed++;
  }
  const pi = assertLockedPiPackages(repo, join(artifact, "node_modules"));
  for (const path of [
    "index.js",
    "app/cloud/main.js",
    "app/cloud/bootstrap.js",
    "app/cloud/conversation-install.js",
    "app/cloud/store-opening.js",
  ]) {
    assert.equal(
      sha256(readFileSync(join(artifact, path))),
      manifest.files.find((r) => r.path === path).sha256,
    );
  }
  return {
    source: "local_compiled_program",
    compiled_files: manifest.compiled_files,
    program_digest: manifest.artifact_sha256,
    lock_digest: before,
    installed,
    pi,
    installer,
    entry: "node index.js",
    starts: 0,
    shutdowns: 0,
  };
}

export async function startCloud({ artifact, state, port, transport, report }) {
  const child = spawn(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--import",
      join(repo, "scripts/fixtures/installed-cloud-transport.mjs"),
      "index.js",
    ],
    {
      cwd: artifact,
      env: {
        PATH: process.env.PATH,
        HOME: join(dirname(state), "install-home"),
        PORT: String(port),
        KIWI_CLOUD_BIND_HOST: "127.0.0.1",
        KIWI_CLOUD_DATA_DIR: state,
        KIWI_CLOUD_PRODUCTS_FILE: join(state, "products.json"),
        KIWI_CATALOG_URL: "https://catalog.example",
      },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  const closed = once(child, "close");
  let failure = "";
  child.stderr.on("data", (data) => {
    const code = /（([A-Z0-9_]+)）/.exec(String(data));
    if (code) failure = code[1];
  });
  child.on("message", async ({ id, url, method, headers, body }) => {
    let message;
    try {
      const response = await transport(url, { method, headers, body });
      message = {
        id,
        status: response.status,
        body: await response.text(),
        headers: Object.fromEntries(response.headers),
      };
    } catch {
      message = { id, failed: true };
    }
    if (child.connected) child.send(message, () => {});
  });
  async function close() {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
      const [code] = await closed;
      assert.equal(code, 0, "Runtime shutdown failed " + failure);
      report.shutdowns++;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      const res = await fetch("http://127.0.0.1:" + port + "/livez", {
        redirect: "manual",
        signal: AbortSignal.timeout(1200),
      }).catch(() => null);
      if (res?.status === 200) {
        const live = await res.json();
        assert.deepEqual(live, { ok: true, node: process.version });
        report.starts++;
        report.node = live.node;
        return { close };
      }
      await delay(100);
    }
    throw Error("Runtime startup failed " + failure);
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
