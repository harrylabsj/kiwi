import { createHash, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadCloudConfig } from "../src/cloud/config.js";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const prepareSource = path.resolve("packages/merchant-cloud/prepare.mjs");

function fixture(managed = false, opening = "legacy"): { root: string; out: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "kiwi-cloud-package-"));
  roots.push(root);
  const pkg = path.join(root, "package");
  const out = path.join(root, "deploy");
  const cloudSample = path.join(pkg, "cloud-sample");
  const app = path.join(pkg, "app", "cloud");
  const contracts = path.join(pkg, "contracts");
  const nodeModules = path.join(pkg, "node_modules");
  const prepare = path.join(pkg, "prepare.mjs");
  const files = [cloudSample, app, contracts, nodeModules];
  for (const dir of files) mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(nodeModules, ".bin"), { recursive: true });
  cpSync(prepareSource, prepare);
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "fixture", version: "0.11.0", type: "module",
    ...(managed ? { kiwiManagedUpgradeProtocol: "kiwi-managed-upgrade/1", kiwiManagedUpgradeStorageEpoch: 1 } : {}) }));
  writeFileSync(path.join(app, "main.js"), "fixture\n");
  mkdirSync(path.join(nodeModules, "yaml"), { recursive: true });
  writeFileSync(path.join(nodeModules, "yaml", "package.json"), JSON.stringify({ name: "yaml", version: "1.0.0", bin: { yaml: "bin.mjs" } }));
  writeFileSync(path.join(nodeModules, "yaml", "bin.mjs"), "#!/usr/bin/env node\n");
  chmodSync(path.join(nodeModules, "yaml", "bin.mjs"), 0o755);
  symlinkSync("../yaml/bin.mjs", path.join(nodeModules, ".bin", "yaml"));
  writeFileSync(path.join(cloudSample, "merchant.yaml"), "agent_id: merchant-agent:test\nowner_id: merchant-test\n");
  writeFileSync(path.join(cloudSample, "products.json"), JSON.stringify({
    schema_version: "0.1.2", merchant_id: "merchant-test", source: "test_fixture", generated_at: new Date().toISOString(),
    products: [{ sku: "smoke-sku-1", title: "Smoke", currency: "CNY", unit: "piece", price: 10,
      updated_at: new Date().toISOString(), valid_until: new Date(Date.now() + 60_000).toISOString(), status: "active", test: true }],
  }));
  const tracked = [path.join(pkg, "package.json"), prepare, path.join(app, "main.js"), path.join(cloudSample, "merchant.yaml"), path.join(cloudSample, "products.json"), path.join(nodeModules, "yaml", "package.json"), path.join(nodeModules, "yaml", "bin.mjs")];
  if (managed) {
    const directory = path.join(app, "managed-upgrade");
    mkdirSync(path.join(directory, "verifier"), { recursive: true });
    for (const file of [path.join(directory, "supervisor.js"), path.join(directory, "verifier", "published-provenance.mjs")]) {
      writeFileSync(file, "export {};\n");
      tracked.push(file);
    }
  }
  if (opening !== "legacy") {
    const meta = path.join(pkg, "package.json");
    const info = JSON.parse(readFileSync(meta, "utf8"));
    info.kiwiStoreOpeningProtocol = "kiwi-store-opening/1";
    if (opening === "device") info.kiwiDeviceAuthorityProtocol = "kiwi.owner-device-decision.v1";
    if (opening === "managed") {
      info.kiwiManagedUpgradeProtocol = "kiwi-managed-upgrade/1";
      info.kiwiManagedUpgradeStorageEpoch = 1;
    }
    writeFileSync(meta, JSON.stringify(info));
    const check = path.join(pkg, "scripts/merchant-opening-package.mjs");
    mkdirSync(path.dirname(check), { recursive: true });
    if (opening !== "missing-check") {
      cpSync(path.resolve("scripts/lib/merchant-opening-package.mjs"), check);
      tracked.push(check);
    }
    for (const module of ["bootstrap", "conversation-install", "opening-artifact", "opening-request", "store-opening", "merchant-excel"]) {
      if (opening === "partial" && module === "store-opening") continue;
      const file = path.join(app, module + ".js");
      writeFileSync(file, opening === "empty" && module === "merchant-excel" ? "" : "export {};\n");
      tracked.push(file);
    }
  }
  const manifestFiles = tracked.map((file) => ({
    path: path.relative(pkg, file).split(path.sep).join("/"),
    size: readFileSync(file).length,
    sha256: `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`,
  }));
  const aggregate = `sha256:${createHash("sha256").update(manifestFiles.map((item) => `${item.path}\0${item.sha256}`).sort().join("\n")).digest("hex")}`;
  writeFileSync(path.join(pkg, "build-manifest.json"), JSON.stringify({ runtime_version: "0.11.0", artifact_sha256: aggregate, files: manifestFiles }));
  return { root: pkg, out };
}

/** 轻量包夹具：不带 node_modules，只带 package.json + package-lock.json。 */
function thinFixture({ withLock = true } = {}): { root: string; out: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), "kiwi-cloud-thin-"));
  roots.push(root);
  const pkg = path.join(root, "package");
  const out = path.join(root, "deploy");
  const cloudSample = path.join(pkg, "app", "cloud-sample");
  const app = path.join(pkg, "app", "cloud");
  const contracts = path.join(pkg, "contracts");
  const scripts = path.join(pkg, "scripts");
  for (const dir of [cloudSample, app, contracts, scripts]) mkdirSync(dir, { recursive: true });
  cpSync(prepareSource, path.join(pkg, "prepare.mjs"));
  cpSync(path.resolve("scripts/check-install-toolchain.mjs"), path.join(scripts, "check-install-toolchain.mjs"));
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "fixture", version: "0.11.0", type: "module" }));
  writeFileSync(path.join(app, "main.js"), "fixture\n");
  writeFileSync(path.join(cloudSample, "merchant.yaml"), "agent_id: merchant-agent:test\nowner_id: merchant-test\n");
  writeFileSync(path.join(cloudSample, "products.json"), JSON.stringify({
    schema_version: "0.1.2", merchant_id: "merchant-test", source: "test_fixture", generated_at: new Date().toISOString(),
    products: [{ sku: "smoke-sku-1", title: "Smoke", currency: "CNY", unit: "piece", price: 10,
      updated_at: new Date().toISOString(), valid_until: new Date(Date.now() + 60_000).toISOString(), status: "active", test: true }],
  }));
  const tracked = [
    path.join(pkg, "package.json"), path.join(pkg, "prepare.mjs"),
    path.join(app, "main.js"), path.join(cloudSample, "merchant.yaml"), path.join(cloudSample, "products.json"),
    path.join(scripts, "check-install-toolchain.mjs"),
  ];
  if (withLock) {
    const lock = path.join(pkg, "package-lock.json");
    writeFileSync(lock, JSON.stringify({ name: "fixture", version: "0.11.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "0.11.0" } } }));
    tracked.push(lock);
  }
  const manifestFiles = tracked.map((file) => ({
    path: path.relative(pkg, file).split(path.sep).join("/"),
    size: readFileSync(file).length,
    sha256: `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`,
  }));
  const aggregate = `sha256:${createHash("sha256").update(manifestFiles.map((item) => `${item.path}\0${item.sha256}`).sort().join("\n")).digest("hex")}`;
  writeFileSync(path.join(pkg, "build-manifest.json"), JSON.stringify({ runtime_version: "0.11.0", artifact_sha256: aggregate, files: manifestFiles }));
  return { root: pkg, out };
}

/**
 * 轻量包夹具 + 假 npm：按 `npm ci --omit=dev` 的真实语义落盘依赖集合
 * （跳过 dev / devOptional / optional）。0.12.28 的 deployment-lock 把
 * esbuild 标为 devOptional（chord 的 optional peer），正是本夹具复现的场景。
 * scripts/check-install-toolchain.mjs 用 stub 替换：本用例只锁定
 * verifyInstalledLock 与 npm 安装语义的一致性，真实工具链由 verify:package 覆盖。
 */
function lockedInstallFixture(): {
  root: string;
  out: string;
  bin: string;
  fakeNpm: string;
} {
  const base = mkdtempSync(path.join(os.tmpdir(), "kiwi-cloud-locked-install-"));
  roots.push(base);
  const pkg = path.join(base, "package");
  const out = path.join(base, "deploy");
  const bin = path.join(base, "bin");
  const fakeNpm = path.join(base, "fake-npm.cjs");
  for (const dir of [
    path.join(pkg, "app", "cloud"),
    path.join(pkg, "app", "cloud-sample"),
    path.join(pkg, "scripts"),
    bin,
  ]) mkdirSync(dir, { recursive: true });
  cpSync(prepareSource, path.join(pkg, "prepare.mjs"));
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "fixture", version: "0.11.0", type: "module" }));
  writeFileSync(path.join(pkg, "app", "cloud", "main.js"), "fixture\n");
  writeFileSync(path.join(pkg, "app", "cloud-sample", "merchant.yaml"), "agent_id: merchant-agent:test\nowner_id: merchant-test\n");
  writeFileSync(path.join(pkg, "app", "cloud-sample", "products.json"), JSON.stringify({
    schema_version: "0.1.2", merchant_id: "merchant-test", source: "test_fixture", generated_at: new Date().toISOString(), products: [],
  }));
  writeFileSync(path.join(pkg, "scripts", "check-install-toolchain.mjs"), "process.stdout.write('[stub-toolchain] ok\\n');\n");
  const lock = {
    name: "fixture",
    version: "0.11.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "fixture", version: "0.11.0", dependencies: { required: "1.0.0", "dev-optional": "1.0.0", "optional-native": "1.0.0" } },
      "node_modules/required": { version: "1.0.0" },
      // 与 0.12.28 锁里的 node_modules/esbuild 同形：dev + optional ⇒ --omit=dev 不安装。
      "node_modules/dev-optional": { version: "1.0.0", devOptional: true },
      "node_modules/optional-native": { version: "1.0.0", optional: true },
    },
  };
  writeFileSync(path.join(pkg, "deployment-lock.json"), JSON.stringify(lock, null, 2) + "\n");
  // 假 npm：模拟 `npm ci --omit=dev`；FAKE_NPM_SKIP / FAKE_NPM_MANGLE 只用于构造失败场景。
  writeFileSync(fakeNpm, [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'if (process.argv[2] !== "ci") { console.error("fake npm only supports ci"); process.exit(2); }',
    'const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));',
    'const skip = new Set(String(process.env.FAKE_NPM_SKIP || "").split(",").filter(Boolean));',
    'const mangle = new Map(String(process.env.FAKE_NPM_MANGLE || "").split(",").filter(Boolean).map((pair) => pair.split("=")));',
    'for (const [relative, row] of Object.entries(lock.packages)) {',
    '  if (!relative || relative.startsWith("node_modules/.bin")) continue;',
    '  if (row.dev === true || row.devOptional === true || row.optional === true) continue;',
    '  if (skip.has(relative)) continue;',
    '  const dir = path.join(process.cwd(), relative);',
    '  fs.mkdirSync(dir, { recursive: true });',
    '  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: relative.replace(/^node_modules\\//, ""), version: mangle.get(relative) || row.version }));',
    '}',
    'process.stdout.write("fake npm ci --omit=dev: installed production closure\\n");',
    "",
  ].join("\n"));
  writeFileSync(path.join(bin, "npm"), '#!/bin/sh\nexec "$FAKE_NPM_NODE" "$FAKE_NPM_SCRIPT" "$@"\n', { mode: 0o755 });
  const tracked = [
    path.join(pkg, "package.json"),
    path.join(pkg, "prepare.mjs"),
    path.join(pkg, "deployment-lock.json"),
    path.join(pkg, "app", "cloud", "main.js"),
    path.join(pkg, "app", "cloud-sample", "merchant.yaml"),
    path.join(pkg, "app", "cloud-sample", "products.json"),
    path.join(pkg, "scripts", "check-install-toolchain.mjs"),
  ];
  const manifestFiles = tracked
    .map((file) => ({
      path: path.relative(pkg, file).split(path.sep).join("/"),
      size: readFileSync(file).length,
      sha256: `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`,
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const aggregate = `sha256:${createHash("sha256").update(manifestFiles.map((item) => `${item.path}\0${item.sha256}`).sort().join("\n")).digest("hex")}`;
  writeFileSync(path.join(pkg, "build-manifest.json"), JSON.stringify({ runtime_version: "0.11.0", artifact_sha256: aggregate, files: manifestFiles }));
  return { root: pkg, out, bin, fakeNpm };
}

function runWithFakeNpm(
  fixture: { root: string; out: string; bin: string; fakeNpm: string },
  env: Record<string, string> = {},
) {
  return spawnSync(
    process.execPath,
    [path.join(fixture.root, "prepare.mjs"), "--origin", "https://merchant.example", "--out", fixture.out],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${fixture.bin}${path.delimiter}${process.env.PATH ?? ""}`,
        FAKE_NPM_NODE: process.execPath,
        FAKE_NPM_SCRIPT: fixture.fakeNpm,
        KIWI_CLOUD_PLATFORM_WORKSPACE: "/nonexistent-kiwi-locked-install",
        ...env,
      },
    },
  );
}

function run(pkg: string, out: string, ...args: string[]) {
  return spawnSync(process.execPath, [path.join(pkg, "prepare.mjs"), "--origin", "https://merchant.example", "--out", out, ...args], { encoding: "utf8" });
}

function runWithEnv(pkg: string, out: string, env: Record<string, string>, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [path.join(pkg, "prepare.mjs"), "--origin", "https://merchant.example", "--out", out, ...args],
    { encoding: "utf8", env: { ...process.env, ...env } },
  );
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("merchant cloud package prepare", () => {
  it.each(["legacy", "missing-check", "partial", "empty", "device", "managed"])(
    "rejects an internally consistent but incompatible %s opening package before creating output",
    (fault) => {
      const { root, out } = fixture(false, fault);
      const result = spawnSync(process.execPath, [
        path.join(root,"prepare.mjs"), "--origin", "https://shop-test.app.workbuddy.host",
        "--out", out, "--open-store", "app-test-1", "--merchant-name", "临时演练店", "--admin-bootstrap",
      ], { encoding: "utf8", stdio: ["ignore","pipe","pipe","pipe"],
        env: { KIWI_PRIVATE_BOOTSTRAP_FD: "3", KIWI_CLOUD_PLATFORM_WORKSPACE: "/nonexistent-test-root" } });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("未包含完整的会话开店能力");
      expect(result.stdout).toBe("");
      expect(result.output[3]).toBe("");
      expect(existsSync(out)).toBe(false);
    },
  );
  it("一键开店只写非敏感安装请求，管理员初始化走专用通道，标准输出无凭据",()=>{
    const {root,out}=fixture(false, "supported");
    const origin="https://shop-test.app.workbuddy.host";
    const args=["--origin",origin,"--open-store","app-test-1","--merchant-name","五金测试店","--admin-bootstrap",
      "--data-dir","/workspace/.kiwi-runtime"];
    const blocked=run(root,out,...args);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toContain("受保护");
    expect(existsSync(out)).toBe(false);
    const result=spawnSync(process.execPath,[path.join(root,"prepare.mjs"),"--out",out,...args],{
      encoding:"utf8",stdio:["ignore","pipe","pipe","pipe"],
      env:{...process.env,KIWI_PRIVATE_BOOTSTRAP_FD:"3"},
    });
    expect(result.status,result.stderr).toBe(0);
    expect(result.output[3]?.length).toBeGreaterThan(35);
    expect(result.stdout).not.toContain(result.output[3]!);
    expect(result.stdout).not.toContain("口令");
    const config=JSON.parse(readFileSync(path.join(out,"cloud.config.json"),"utf8"));
    expect(config.workbuddy_opening).toMatchObject({app_id:"app-test-1",store_name:"五金测试店",origin});
    expect(JSON.stringify(config)).not.toContain(result.output[3]!);
    const loaded=loadCloudConfig({PORT:"8080"},{artifactRoot:out});
    expect(loaded.workbuddyOpening).toEqual(config.workbuddy_opening);
    expect(config.workbuddy_entry).toBe("conversation");
    const manifest = JSON.parse(readFileSync(path.join(root, "build-manifest.json"), "utf8"));
    for (const file of manifest.files as Array<{path: string; sha256: string}>) {
      if (!file.path.startsWith("app/")) continue;
      const bytes = readFileSync(path.join(out, file.path));
      expect("sha256:" + createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
    }
    for (const file of ["cloud-sample", "app/cloud-sample", "pilot/products.json"]) {
      expect(existsSync(path.join(out, file))).toBe(false);
    }
    expect(loaded.conversationEntry).toBe(true);
    const configFile=path.join(out,"cloud.config.json");
    writeFileSync(configFile,JSON.stringify({...config,workbuddy_opening:undefined}));
    expect(()=>loadCloudConfig({PORT:"8080"},{artifactRoot:out})).toThrow(/会话入口/);
    writeFileSync(configFile,JSON.stringify({...config,workbuddy_entry:"arbitrary"}));
    expect(()=>loadCloudConfig({PORT:"8080"},{artifactRoot:out})).toThrow(/会话入口/);
    writeFileSync(configFile,JSON.stringify(config));
    expect(()=>loadCloudConfig({PORT:"8080",KIWI_CLOUD_PUBLIC_ORIGIN:"https://other.app.workbuddy.host"},
      {artifactRoot:out})).toThrow(/开店请求/);
  });

  it("本机为 WorkBuddy 准备新店不会把桌面临时目录上传或覆盖共享包的凭据文件",()=>{
    const {root,out}=fixture(false, "supported");
    const prior=path.join(root,"admin-bootstrap.json");
    writeFileSync(prior,"unrelated-bootstrap",{mode:0o600});
    const run=(origin:string)=>spawnSync(process.execPath,[path.join(root,"prepare.mjs"),"--out",out,
      "--origin",origin,"--open-store","wbapp_fixture","--merchant-name","示例商店","--admin-bootstrap"],{
      stdio:["ignore","pipe","pipe","pipe"],encoding:"utf8",
      env:{KIWI_PRIVATE_BOOTSTRAP_FD:"3",KIWI_CLOUD_PLATFORM_WORKSPACE:"/nonexistent-test-root"},
    });
    for(const invalid of ["https://store.app.workbuddy.host:8443","https://store.inner.app.workbuddy.host","https://-store.app.workbuddy.host"]){
      expect(run(invalid).status).not.toBe(0);
      expect(existsSync(out)).toBe(false);
    }
    const result=run("https://store.app.workbuddy.host");
    expect(result.status).toBe(0);
    const config=JSON.parse(readFileSync(path.join(out,"cloud.config.json"),"utf8"));
    expect(config.data_dir).toBe("/workspace/.kiwi-runtime");
    expect(config.products_file).toBe("/workspace/.kiwi-runtime/products.json");
    expect(readFileSync(prior,"utf8")).toBe("unrelated-bootstrap");
    expect(readFileSync(path.join(out,"admin-bootstrap.json"),"utf8")).not.toContain(result.output[3]!);
  });
  it("only provisions managed upgrades when the original package carries the signed capability and resources", () => {
    const legacy = fixture();
    const held = run(legacy.root, legacy.out, "--managed-upgrades");
    expect(held.status).not.toBe(0);
    expect(held.stderr).toContain("未包含受管升级协议");
    expect(existsSync(legacy.out)).toBe(false);
    const marked = fixture(true);
    const enabled = run(marked.root, marked.out, "--managed-upgrades");
    expect(enabled.stderr).toBe("");
    expect(enabled.status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(marked.out, "cloud.config.json"), "utf8")).managed_upgrades).toBe(true);
  });
  it("accepts only manifest-bound npm bin symlinks and rejects unknown or escaping entries", () => {
    const first = fixture();
    writeFileSync(path.join(first.root, "node_modules", ".bin", "unknown"), "#!/bin/sh\n");
    const unknown = run(first.root, first.out);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain("包内文件集合与 build-manifest.json 不一致");

    const second = fixture();
    rmSync(path.join(second.root, "node_modules", ".bin", "yaml"));
    symlinkSync("../../outside/bin.mjs", path.join(second.root, "node_modules", ".bin", "yaml"));
    const escaping = run(second.root, second.out);
    expect(escaping.status).not.toBe(0);
    expect(escaping.stderr).toContain("包内文件集合与 build-manifest.json 不一致");

    const third = fixture();
    rmSync(path.join(third.root, "node_modules", ".bin", "yaml"));
    symlinkSync("../yaml/package.json", path.join(third.root, "node_modules", ".bin", "yaml"));
    const wrongDeclaredTarget = run(third.root, third.out);
    expect(wrongDeclaredTarget.status).not.toBe(0);
    expect(wrongDeclaredTarget.stderr).toContain("包内文件集合与 build-manifest.json 不一致");

    const fourth = fixture();
    chmodSync(path.join(fourth.root, "node_modules", "yaml", "bin.mjs"), 0o644);
    const nonExecutable = run(fourth.root, fourth.out);
    expect(nonExecutable.status).not.toBe(0);
    expect(nonExecutable.stderr).toContain("包内文件集合与 build-manifest.json 不一致");

    const fifth = fixture();
    chmodSync(path.join(fifth.root, "node_modules", "yaml", "bin.mjs"), 0o775);
    const groupWritable = run(fifth.root, fifth.out);
    expect(groupWritable.status).not.toBe(0);
    expect(groupWritable.stderr).toContain("包内文件集合与 build-manifest.json 不一致");
  });

  it("enforces owned policy mode and writes the validated policy only for require", () => {
    const { root, out } = fixture();
    const policyFile = path.join(path.dirname(out), "owned-policy.json");
    const valid = {
      version: "1", policy_id: "policy-test", window_id: "window-test",
      window_start_utc: new Date(Date.now() - 60_000).toISOString(),
      window_end_utc: new Date(Date.now() + 3_600_000).toISOString(),
      caps: { business_requests: 2, mcp_calls: 2, core_starts: 1 },
    };
    writeFileSync(policyFile, JSON.stringify(valid));
    const nextOut = () => path.join(path.dirname(out), `deploy-${Math.random().toString(16).slice(2)}`);
    expect(run(root, nextOut(), "--owned-mode", "off", "--owned-policy", policyFile).status).not.toBe(0);
    expect(run(root, nextOut(), "--owned-mode", "require").status).not.toBe(0);
    writeFileSync(policyFile, JSON.stringify({ ...valid, extra: true }));
    expect(run(root, nextOut(), "--owned-mode", "require", "--owned-policy", policyFile).status).not.toBe(0);
    writeFileSync(policyFile, JSON.stringify({ ...valid, window_end_utc: new Date(Date.now() - 1).toISOString() }));
    expect(run(root, nextOut(), "--owned-mode", "require", "--owned-policy", policyFile).status).not.toBe(0);
    writeFileSync(policyFile, JSON.stringify(valid));
    const result = run(root, out, "--owned-mode", "require", "--owned-policy", policyFile);
    expect(result.status).toBe(0);
    expect(JSON.parse(readFileSync(path.join(out, "cloud.config.json"), "utf8"))).toMatchObject({ owned_runtime: "require", owned_policy: valid });
  });

  it.each(["http://merchant.example", "https://merchant.example/path", "https://merchant.example?x=1", "https://merchant.example?", "https://merchant.example#", "https://user:pass@merchant.example"]) (
    "rejects unsafe origin %s", (origin) => {
      const { root, out } = fixture();
      const result = spawnSync(process.execPath, [path.join(root, "prepare.mjs"), "--origin", origin, "--out", out], { encoding: "utf8" });
      expect(result.status).not.toBe(0);
    },
  );

  it("rejects file changes that disagree with the aggregate manifest", () => {
    const { root, out } = fixture();
    writeFileSync(path.join(root, "app", "cloud", "main.js"), "tampered\n");
    const result = run(root, out);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("制品摘要不一致");
  });

  it("generates a unique runtime identity and an empty persistent production product table", () => {
    const { root, out } = fixture();
    const firstOut = path.join(path.dirname(out), "deploy-first");
    const second = runWithEnv(root, out, { KIWI_CLOUD_PLATFORM_WORKSPACE: "/nonexistent-kiwi-wp19" });
    const first = runWithEnv(root, firstOut, { KIWI_CLOUD_PLATFORM_WORKSPACE: "/nonexistent-kiwi-wp19" });
    expect(first.status).toBe(0);
    expect(second.status).toBe(0);
    const firstReceipt = JSON.parse(first.stdout.split("\n")[0] ?? "{}");
    const secondReceipt = JSON.parse(second.stdout.split("\n")[0] ?? "{}");
    expect(firstReceipt.agent_id).not.toBe(secondReceipt.agent_id);
    expect(firstReceipt.sample).toBe(false);
    expect(firstReceipt.catalog_url).toBe("https://catalog.kiwi.harrylabsj.com");
    const profile = readFileSync(path.join(out, "pilot", "merchant.yaml"), "utf8");
    expect(profile).toContain(`agent_id: ${secondReceipt.agent_id}`);
    const config = JSON.parse(readFileSync(path.join(out, "cloud.config.json"), "utf8"));
    // 本机（无 /workspace）缺省用部署目录旁的一次性临时目录（WP17 §3.3 遗留改进）。
    expect(config.data_dir).toMatch(/[/\\]\.kiwi-runtime-[^/\\]+$/);
    expect(path.dirname(config.data_dir as string)).toBe(path.dirname(out));
    expect(String(config.data_dir).startsWith(`${out}${path.sep}`)).toBe(false);
    expect(existsSync(config.data_dir as string)).toBe(true);
    expect(config.products_file).toBe(path.join(config.data_dir as string, "products.json"));
    expect(existsSync(path.join(out, "pilot", "products.json"))).toBe(false);
    expect(existsSync(path.join(out, "app", "cloud-sample"))).toBe(false);
    expect(config.merchant_name_needs_update).toBe(true);
  });

  it("keeps the platform default data dir when the platform workspace exists", () => {
    const { root, out } = fixture();
    const workspace = mkdtempSync(path.join(os.tmpdir(), "kiwi-wp19-workspace-"));
    const result = runWithEnv(root, out, { KIWI_CLOUD_PLATFORM_WORKSPACE: workspace });
    expect(result.status).toBe(0);
    const config = JSON.parse(readFileSync(path.join(out, "cloud.config.json"), "utf8"));
    expect(config.data_dir).toBe(path.join(workspace, ".kiwi-runtime"));
    expect(config.products_file).toBe(path.join(workspace, ".kiwi-runtime", "products.json"));
  });

  it("defaults the sample merchant display name so the smoke passes without extra flags", () => {
    const { root, out } = fixture();
    const sampleOut = path.join(path.dirname(out), "deploy-sample");
    const result = runWithEnv(
      root,
      sampleOut,
      { KIWI_CLOUD_PLATFORM_WORKSPACE: "/nonexistent-kiwi-wp19" },
      "--sample",
      "--catalog-url",
      "http://127.0.0.1:8123",
      "--allow-insecure-catalog",
    );
    expect(result.status).toBe(0);
    const profile = readFileSync(path.join(sampleOut, "pilot", "merchant.yaml"), "utf8");
    expect(profile).toContain('name: "Kiwi A2A Merchant"');
    const config = JSON.parse(readFileSync(path.join(sampleOut, "cloud.config.json"), "utf8"));
    expect(config.merchant_name_needs_update).toBe(true);
    expect(existsSync(path.join(sampleOut, "cloud-sample"))).toBe(false);
    const table = JSON.parse(readFileSync(path.join(sampleOut, "pilot", "products.json"), "utf8"));
    expect(table.products[0]).toMatchObject({ sku: "smoke-sku-1", test: true });
    // 非 sample 部署缺省名保持占位口径，样例名不外溢。
    const plain = run(root, path.join(path.dirname(out), "deploy-plain"));
    expect(plain.status).toBe(0);
    const plainProfile = readFileSync(path.join(path.dirname(out), "deploy-plain", "pilot", "merchant.yaml"), "utf8");
    expect(plainProfile).toContain('name: "待设置商家名称"');
    expect(plainProfile).not.toContain("Kiwi A2A Merchant");
  });

  it("requires HTTPS Catalog; loopback HTTP needs the explicit flag and sample rejects production", () => {
    const { root, out } = fixture();
    expect(run(root, out, "--catalog-url", "http://catalog.example").status).not.toBe(0);
    expect(run(root, out, "--catalog-url", "http://127.0.0.1:8123").status).not.toBe(0);
    expect(run(root, out, "--catalog-url", "not-a-url").status).not.toBe(0);
    const localOut = path.join(path.dirname(out), "sample-local");
    const local = run(root, localOut, "--sample", "--catalog-url", "http://127.0.0.1:8123", "--allow-insecure-catalog");
    expect(local.status).toBe(0);
    const receipt = JSON.parse(local.stdout.split("\n")[0] ?? "{}");
    expect(receipt.sample).toBe(true);
    expect(receipt.allow_insecure_catalog).toBe(true);
    const config = JSON.parse(readFileSync(path.join(localOut, "cloud.config.json"), "utf8"));
    const products = JSON.parse(readFileSync(path.join(localOut, "pilot", "products.json"), "utf8"));
    expect(config.sample).toBe(true);
    expect(config.allow_insecure_catalog).toBe(true);
    expect(products.products[0]?.test).toBe(true);
    expect(products.merchant_id).toBe(receipt.agent_id.replace("merchant-agent:", ""));
    expect(run(root, path.join(path.dirname(out), "sample-prod"), "--sample").status).not.toBe(0);
  });

  it("writes a non-sensitive config and only an scrypt hash for bootstrap", () => {
    const { root, out } = fixture();
    const result = run(root, out, "--admin-bootstrap");
    expect(result.status).toBe(0);
    const receipt = JSON.parse(result.stdout.split("\n")[0] ?? "{}");
    expect(receipt).toMatchObject({ deployment_dir: out, version: "0.11.0", sample: false });
    expect(Object.keys(receipt).sort()).toEqual(["agent_id", "allow_insecure_catalog", "artifact_sha256", "catalog_url", "deployment_dir", "sample", "version"].sort());
    const config = JSON.parse(readFileSync(path.join(out, "cloud.config.json"), "utf8"));
    expect(config.public_origin).toBe("https://merchant.example");
    expect(JSON.stringify(config)).not.toMatch(/password|token|secret/i);
    expect(config.catalog_url).toBe("https://catalog.kiwi.harrylabsj.com");
    expect(config.merchant_name_needs_update).toBe(true);
    const passwordLine = result.stdout.split("\n").find((line) => line.startsWith("一次性管理员口令"));
    expect(passwordLine).toBeTruthy();
    const password = passwordLine!.split("：")[1]!;
    const bootstrap = JSON.parse(readFileSync(path.join(out, "admin-bootstrap.json"), "utf8"));
    expect(bootstrap.principal_id).toBe(receipt.agent_id);
    expect(bootstrap.password_hash).toMatch(/^scrypt\$16384\$/);
    expect(JSON.stringify(bootstrap)).not.toContain(password);
    const [, n, salt, encoded] = bootstrap.password_hash.split("$");
    const actual = scryptSync(password, salt!, 32, { N: Number(n) });
    expect(timingSafeEqual(actual, Buffer.from(encoded!, "base64url"))).toBe(true);
    expect(existsSync(path.join(root, "admin-bootstrap.json"))).toBe(false);
  });

  it("accepts an explicit merchant display name and marks it configured", () => {
    const { root, out } = fixture();
    const result = run(root, out, "--merchant-name", "Acme 商贸");
    expect(result.status).toBe(0);
    const config = JSON.parse(readFileSync(path.join(out, "cloud.config.json"), "utf8"));
    const profile = readFileSync(path.join(out, "pilot", "merchant.yaml"), "utf8");
    expect(config.merchant_name_needs_update).toBe(false);
    expect(profile).toContain('name: "Acme 商贸"');
  });

  it("installs dependencies from the shipped lock instead of bundling node_modules", () => {
    const { root, out } = thinFixture();
    const result = run(root, out);
    expect(result.status).toBe(0);
    expect(existsSync(path.join(out, "package-lock.json"))).toBe(true);
    expect(existsSync(path.join(root, "node_modules"))).toBe(false);
  });

  it("treats devOptional lock entries as legitimately absent from npm ci --omit=dev (0.12.28 esbuild regression)", () => {
    const fixture = lockedInstallFixture();
    const result = runWithFakeNpm(fixture);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(existsSync(path.join(fixture.out, "node_modules", "required", "package.json"))).toBe(true);
    // npm ci --omit=dev 不安装 devOptional / optional；prepare 不得把它们报成缺失。
    expect(existsSync(path.join(fixture.out, "node_modules", "dev-optional"))).toBe(false);
    expect(existsSync(path.join(fixture.out, "node_modules", "optional-native"))).toBe(false);
    expect(existsSync(path.join(fixture.out, "cloud.config.json"))).toBe(true);
  });

  it("still fails closed when a required production dependency is missing from the install", () => {
    const fixture = lockedInstallFixture();
    const result = runWithFakeNpm(fixture, { FAKE_NPM_SKIP: "node_modules/required" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("依赖安装与 package-lock.json 不一致");
    expect(result.stderr).toContain("缺失 node_modules/required");
  });

  it("still fails closed when an installed production dependency drifts from the locked version", () => {
    const fixture = lockedInstallFixture();
    const result = runWithFakeNpm(fixture, { FAKE_NPM_MANGLE: "node_modules/required=9.9.9" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("版本不符 node_modules/required: 9.9.9 != 1.0.0");
  });

  it("fails closed when a lightweight deployment has no lockfile", () => {
    const { root, out } = thinFixture({ withLock: false });
    const result = run(root, out);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("package-lock.json");
  });
});
