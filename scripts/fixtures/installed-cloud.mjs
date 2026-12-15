/** Local integration only. Use the working tree for the candidate and a
 * pinned npm package for a historical deployment rehearsal. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { assertLockedPiPackages, writeCloudEntrypoint } from "../build-npm-shipping.mjs";
import { cloudModuleGraph } from "../lib/cloud-module-graph.mjs";
import { packRecord } from "../lib/npm-pack-record.mjs";
import { copyManagedUpgradeVerifier } from "../copy-managed-upgrade-verifier.mjs";
import {
  aggregate,
  assertBudget,
  assertFiles,
  verifyTarball,
  distInventory,
  inventory,
  json,
  sha256,
} from "../lib/npm-shipping.mjs";
import { deploymentPlan } from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const stage = join(repo, "build-inputs/release0124-stage");
const save = (file, data) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });

export function developmentProgram(source, { rehearsalVersion } = {}) {
  const compiled = distInventory(repo);
  const runtime = json(join(stage, "package.json")),
    pkg = json(join(repo, "packages/merchant-cloud/package.json"));
  assert.equal(runtime.version, pkg.version);
  if (rehearsalVersion !== undefined) {
    // Synthetic versions in a disposable tree. The checkout and release inputs stay intact.
    assert.match(rehearsalVersion, /^9\.1\.[012]$/);
    pkg.version = rehearsalVersion;
  }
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
  cpSync(join(repo, "scripts/lib/merchant-opening-package.mjs"), join(source, "scripts/merchant-opening-package.mjs"));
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

// Exercise the npm pack boundary without freezing or publishing a release.
// Never accept an arbitrary archive: only the files built for this test run.
export function packDevelopmentProgram(root, python) {
  const source = join(root, "local-build");
  const directory = join(root, "package");
  const home = join(root, "pack-home");
  assert.equal(existsSync(directory), false);
  mkdirSync(source, {mode:0o700});
  mkdirSync(home, {mode:0o700});
  const manifest = developmentProgram(source);
  const env = { PATH: process.env.PATH, HOME: home, PYTHONDONTWRITEBYTECODE:"1",
    npm_config_userconfig:"/dev/null", npm_config_globalconfig:join(home,"empty-npmrc"),
    npm_config_cache:join(home,"cache") };
  const options = { cwd:source, env, timeout:60000, maxBuffer:8 * 1024 * 1024 };
  const packed = packRecord(JSON.parse(execFileSync("npm",
    ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", root],
    {...options, encoding:"utf8"})), {name:"@harrylabsj/kiwi-merchant-cloud", version:manifest.runtime_version});
  const file = join(root, packed.filename);
  const bytes = readFileSync(file);
  const archive = verifyTarball(bytes, inventory(source));
  assert.equal(archive.integrity, packed.integrity);
  assert.equal(archive.file_count, manifest.file_count + 1);
  execFileSync("tar", ["-xzf", "-", "-C", root], {...options, input:bytes});
  const extracted = json(join(directory,"build-manifest.json"));
  assert.deepEqual(extracted, manifest);
  assertFiles(directory, manifest);
  const graph = cloudModuleGraph(directory, manifest.files, json(join(directory, "package.json")).dependencies);
  const inspector = join(repo,"integrations/hosts/workbuddy/kiwi-merchant-buddy/experts",
    "kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/inspect_cloud_cli.py");
  const checked = JSON.parse(execFileSync(python,[inspector,file,manifest.runtime_version,directory],
    {...options, encoding:"utf8"}));
  assert.equal(checked.aggregate, manifest.artifact_sha256);
  assert.equal(checked.installed.files, manifest.file_count);
  assert.equal(checked.sourceCommit, null);
  return {manifest:extracted, archive:{...archive,local_test_only:true,installed_files:checked.installed.files,
    runtime_modules:graph.files.length,local_import_edges:graph.local_edges}};
}

// Reuse only lock-addressed npm blobs. Do not inherit credentials, proxy,
// NODE_PATH, preload hooks, installed development modules or the user's home.
function installDependencies({ artifact, root, file, lock, pkg, before, ignoreScripts = false }) {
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
  execFileSync("npm", ["ci", "--offline", ...(ignoreScripts ? ["--ignore-scripts"] : []), "--omit=dev", "--no-audit", "--no-fund"], {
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
  return { installed, installer };
}

// Only original npm archives with known registry integrity are eligible.
// Neither a filename nor a version in the archive can select the baseline.
const historicalPackages = [
  {
    version: "0.12.40",
    size: 3647305,
    integrity: "sha512-q/UN2/+6EzCEDJyPe6iDj5egK1UnNQ2ZGdiNgPRfn9kCT0tyAZzINXGCIVSUBYxvSFwKUQUUkxn+NH7t6mTnhw==",
    digest: "sha256:9cee046ce098141e109ce7387600bb7903b628a200af0f0906a8597629fd2c9e",
    commit: "33b94e4227028c9ab0ea0bc8ead668264b754018",
  },
  {
    version: "0.12.43",
    size: 3661973,
    integrity: "sha512-1tqoPQKmkIaPszft/OCl9w2HQzy7LgNKH8bz3M2OwCtazIfD5Szsk279v9gxrE4AEfmfh109y6tDol4Fz8ZMUw==",
    digest: "sha256:d271865b9838fb00648900130f3baaeb182a961a15a9b8138fd5e5c2323ddd48",
    commit: "b53828f0a9d65dcb8141d2eab64f3dee4519e541",
  },
  {
    version: "0.12.48",
    size: 3790859,
    integrity: "sha512-fQhMCNkMAbcJj6ptoMS8iwO5p5455U345g6tKnBZt2zGQBTmC0NslHykJOHEmuIQWFIS+AjxzYN7ewPDNCnbmw==",
    digest: "sha256:9bcff7639e61c85f8fbce6041dbb9dced7d7676e677d14e881f95e1143a47107",
    commit: "6d2a006d9994744fe54015fb3d300ac234a5a3fa",
  },
  {
    version: "0.12.49",
    size: 4340360,
    integrity: "sha512-hgF6Iy/KqNWWhYhiHscAvS920/cK4jjyOJTYSBZm9FJinh//aMMQnjbYd9oYeOZ4IWYBQPccyXqqU+8GTJQBUA==",
    digest: "sha256:77e00a2a52375eb86724d555082101338cb8fd31b8bce28c323928fde098953c",
    commit: "6b42384ff4b479629b55ea1ba431feba936c2d7c",
  },
];

// Keep each historical program with its own locked dependencies.
// Never execute modules from a merchant workspace or use its configuration.
export function installHistoricalCloud({ archive, root, artifact, workbookTrial = false }) {
  const info = lstatSync(archive);
  assert.ok(info.isFile() && historicalPackages.some(pkg => pkg.size === info.size),
    "Expected an original historical npm tarball");
  const bytes = readFileSync(archive);
  const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const pinned = historicalPackages.find(pkg => pkg.integrity === integrity && pkg.size === bytes.length);
  assert.ok(pinned, "Historical npm archive mismatch");
  const { version, digest, commit } = pinned;
  assert.ok(version !== "0.12.40" || workbookTrial, "Use --upgrade-excel for the historical full listing format");
  const source = join(root, "package");
  execFileSync("tar", ["-xzf", "-", "-C", root], { input: bytes });
  const plan = deploymentPlan(source, artifact, version, digest);
  assert.equal(json(join(source, "build-manifest.json")).source_commit, commit);
  plan.copyTo(artifact);
  const file = join(artifact, "package-lock.json");
  const before = sha256(readFileSync(file));
  const dependencies = installDependencies({
    artifact, root, file, before, lock: json(file), pkg: json(join(artifact, "package.json")), ignoreScripts: true,
  });
  plan.verifyInstalled(artifact);
  return {
    source: "published_cloud_package", version, integrity, program_digest: digest, lock_digest: before,
    source_commit: commit, ...dependencies,
  };
}

export function installCloud({ artifact, root }) {
  const file = join(artifact, "package-lock.json"),
    lock = json(file),
    pkg = json(join(artifact, "package.json"));
  const before = sha256(readFileSync(file)),
    manifest = json(join(artifact, "build-manifest.json"));
  assert.equal(manifest.local_test_only, true);
  assert.equal(before, manifest.files.find((f) => f.path === "deployment-lock.json").sha256);
  const { installed, installer } = installDependencies({ artifact, root, file, lock, pkg, before });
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

// Run upgrade rehearsals against an isolated npm installation. The archive is
// produced by this test, never chosen from a merchant directory or user input.
export function installPackedTrial(root, python) {
  const { manifest, archive } = packDevelopmentProgram(root, python);
  const artifact = join(root, "program");
  mkdirSync(artifact, { mode: 0o700 });
  const plan = deploymentPlan(join(root, "package"), artifact, manifest.runtime_version, manifest.artifact_sha256);
  plan.copyTo(artifact);
  const installed = installCloud({ artifact, root });
  assert.equal(installed.program_digest, manifest.artifact_sha256);
  const verify = () => plan.verifyInstalled(artifact);
  verify();
  return { artifact, manifest, archive, installed, verify };
}

export async function startCloud({ artifact, state, port, transport, report, testDevicePublicKey, usePreparedCatalog = false }) {
  if (usePreparedCatalog) {
    assert.equal(JSON.parse(readFileSync(join(artifact, "cloud.config.json"), "utf8")).catalog_url,
      "https://catalog.example");
  }
  if (testDevicePublicKey) assert.match(testDevicePublicKey, /^[a-f0-9]{64}$/);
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
        ...(testDevicePublicKey ? {KIWI_WORKBUDDY_DEVICE_AUTHORITY_PUBLIC_KEY_HEX:testDevicePublicKey} : {}),
        KIWI_CLOUD_DATA_DIR: state,
        KIWI_CLOUD_PRODUCTS_FILE: join(state, "products.json"),
        ...(usePreparedCatalog ? {} : { KIWI_CATALOG_URL: "https://catalog.example" }),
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
