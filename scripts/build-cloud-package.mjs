#!/usr/bin/env node
/** Package only the approved current-source full shipping stage; historical artifacts are refused. */
import { cloudModuleGraph } from "./lib/cloud-module-graph.mjs";
import { copyManagedUpgradeVerifier } from "./copy-managed-upgrade-verifier.mjs";
import { packRecord } from "./lib/npm-pack-record.mjs";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  aggregate,
  assertBudget,
  assertFiles,
  assertSource,
  json,
  npm,
  sha256,
} from "./lib/npm-shipping.mjs";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const artifact = path.join(root, "build/cloud-artifact"),
  out = path.join(root, "build/cloud-package");
const source = assertSource(root),
  stage = json(path.join(artifact, "artifact-manifest.json"));
if (
  stage.artifact_kind !== "kiwi-npm-shipping-stage" ||
  stage.source_commit !== source.source_commit ||
  stage.source_contract_sha256 !== source.contract_sha256
)
  throw new Error("SHIPPING_CURRENT_STAGE_REQUIRED");
assertFiles(artifact, stage, { excluded: ["artifact-manifest.json"] });
if (existsSync(out)) throw new Error("SHIPPING_NEW_PACKAGE_OUTPUT_REQUIRED");
mkdirSync(out, { recursive: true });
// 轻量发布包：只带程序、部署锁与校验信息；npm pack 会强制排除 package-lock.json，
// 因此包内使用独立命名的 deployment-lock.json，由 prepare 恢复为部署 package-lock。
// 第三方依赖由安装环境按恢复后的 package-lock.json 执行 npm ci，不随包携带 node_modules。
for (const name of [
  "app",
  "contracts",
  "index.js",
  "package-lock.json",
  "scripts",
  "shipping-source.json",
  "shipping-sbom.cdx.json",
])
  cpSync(path.join(artifact, name), path.join(out, name), {
    recursive: true,
    verbatimSymlinks: true,
  });
copyManagedUpgradeVerifier(root, out);
cpSync(path.join(root, "scripts/lib/merchant-opening-package.mjs"),
  path.join(out, "scripts/merchant-opening-package.mjs"));
cpSync(path.join(artifact, "package.json"), path.join(out, "runtime-package.json"));
cpSync(path.join(root, "packages/merchant-cloud/prepare.mjs"), path.join(out, "prepare.mjs"));
const pkg = json(path.join(root, "packages/merchant-cloud/package.json")),
  runtime = json(path.join(artifact, "package.json"));
for (const key of [
  "dependencies",
  "engines",
  "packageManager",
  "devEngines",
  "allowScripts",
])
  pkg[key] = runtime[key];
// Keep the release's declared managed-upgrade protocol and storage epoch in the signed package.
writeFileSync(path.join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
// 阶段锁是完整生产依赖树；根条目改成云端包身份，其余条目保持逐项锁定。
// npm ci 会校验 package.json 与 lock 的依赖集合一致，并逐包校验 integrity。
const lockPath = path.join(out, "package-lock.json");
const lock = json(lockPath);
if (lock.packages?.[""] === undefined || lock.lockfileVersion < 3)
  throw new Error("SHIPPING_STAGE_LOCK_INVALID");
lock.name = pkg.name;
lock.version = pkg.version;
lock.packages[""] = {
  name: pkg.name,
  version: pkg.version,
  license: pkg.license,
  dependencies: pkg.dependencies,
  engines: pkg.engines,
};
writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
// npm pack 不收录 package-lock.json（npm12 packlist 同样排除 npm-shrinkwrap），
// 使用普通独立文件携带，实际 tarball/manifest 校验仍覆盖其完整字节。
const deploymentLockPath = path.join(out, "deployment-lock.json");
if (existsSync(deploymentLockPath)) throw new Error("SHIPPING_DEPLOYMENT_LOCK_CONFLICT");
renameSync(lockPath, deploymentLockPath);
// Sample data belongs to the npm package only. Every file below app/ must
// survive non-sample preparation for the host and Runtime digest checks.
mkdirSync(path.join(out, "cloud-sample"), { recursive: true });
const merchant = "merchant-001";
writeFileSync(
  path.join(out, "cloud-sample", "merchant.yaml"),
  [
    "# 本地冒烟夹具；生产商家必须替换 profile 和商品数据。",
    "runtime_version: 0.6.0",
    "protocol_version: shopping.negotiation/0.1",
    `agent_id: merchant-agent:${merchant}`,
    'name: "Kiwi A2A Merchant"',
    "role: merchant",
    `owner_id: ${merchant}`,
    "commerce:",
    "  base_url: http://127.0.0.1:1",
    "  token_env: KIWI_PILOT_COMMERCE_TOKEN",
    "  backend: local_marketplace",
    "  allow_demo_price_fallback: false",
    "model:",
    "  provider: fake",
    "  model: fake-merchant-model",
    "runtime:",
    "  mode: once",
    "  poll_interval_seconds: 5",
    "  turn_timeout_seconds: 90",
    "  max_model_steps: 4",
    "  max_retries: 2",
    "merchant_policy:",
    "  min_unit_price_private: 80.00",
    "  max_auto_discount_percent: 10",
    "  inventory_source: file-product-table",
    "  quote_ttl_seconds: 300",
    "  auto_negotiate: true",
    "",
  ].join("\n"),
);
writeFileSync(
  path.join(out, "cloud-sample", "products.json"),
  `${JSON.stringify(
    {
      schema_version: "0.1.2",
      merchant_id: merchant,
      source: "test_fixture",
      generated_at: new Date().toISOString(),
      products: [
        {
          sku: "smoke-sku-1",
          title: "Local smoke fixture",
          currency: "CNY",
          unit: "piece",
          price: 120,
          moq: 1,
          supply_note: "Local smoke fixture only",
          updated_at: new Date().toISOString(),
          valid_until: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          status: "active",
          stock: 5,
          test: true,
        },
      ],
    },
    null,
    2,
  )}\n`,
);

// Normal npm pack defines the exact bundle set. No custom vendor pruning/exclusion.
const plan = packRecord(JSON.parse(npm(out, ["pack", "--dry-run", "--json"])), {
  name: pkg.name,
  version: pkg.version,
});
if (plan.name !== pkg.name || plan.version !== pkg.version)
  throw new Error("SHIPPING_PACK_PLAN_MISMATCH");
const files = plan.files
  .filter((r) => r.path !== "build-manifest.json")
  .map((r) => {
    const file = path.resolve(out, r.path);
    if (!file.startsWith(out + path.sep) || !statSync(file).isFile())
      throw new Error("SHIPPING_PACK_FILE_INVALID");
    return { path: r.path, size: statSync(file).size, sha256: sha256(readFileSync(file)) };
  })
  .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
const total = assertBudget(files);
cloudModuleGraph(out, files, pkg.dependencies);
const manifest = {
  schema_version: "0.1.2",
  artifact_kind: "kiwi-merchant-cloud-package",
  runtime_version: pkg.version,
  source_commit: source.source_commit,
  source_artifact_sha256: stage.artifact_sha256,
  source_contract_sha256: source.contract_sha256,
  artifact_sha256: aggregate(files),
  files,
  file_count: files.length,
  total_bytes: total,
  notes: [
    "Lightweight cloud package: program, deployment-lock.json and integrity manifest only; prepare restores package-lock.json and the deployment environment installs third-party dependencies with npm ci, not bundled.",
  ],
};
writeFileSync(path.join(out, "build-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(
  `[cloud-package] lightweight cloud package ready: ${pkg.name}@${pkg.version}; ${files.length} files; ${total} plain bytes`,
);
