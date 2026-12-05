#!/usr/bin/env node
// 部署后离线核验生产验收回执。通过后才可将该发布记为验收完成。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ACCEPTANCE_SCHEMA, ACCEPTANCE_STAGES, PRODUCTION_FIXTURE } from "./lib/release-acceptance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: { file: { type: "string" }, "max-age-hours": { type: "string" } },
});
const fail = (message) => {
  console.error(`RELEASE_ACCEPTANCE_REJECTED ${message}`);
  process.exit(1);
};

if (!values.file || !existsSync(values.file)) {
  fail("缺少线上端到端验收回执：部署后运行 node scripts/run-acceptance.mjs，再用 --file 指定新回执");
}
let receipt;
try {
  receipt = JSON.parse(readFileSync(values.file, "utf8"));
} catch (error) {
  fail(`回执不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
}
if (receipt?.schema !== ACCEPTANCE_SCHEMA) fail(`回执 schema 不是 ${ACCEPTANCE_SCHEMA}`);

const deployedAt = Date.parse(receipt.deployed_at);
const startedAt = Date.parse(receipt.started_at);
const recordedAt = Date.parse(receipt.recorded_at);
const now = Date.now();
if (![deployedAt, startedAt, recordedAt].every(Number.isFinite)
  || deployedAt > startedAt || startedAt > recordedAt || recordedAt > now) {
  fail("回执必须由已完成的服务器部署之后开始的验收生成，时间顺序应为部署、验收开始、回执生成");
}
const maxAgeHours = Number(values["max-age-hours"] ?? process.env.KIWI_ACCEPTANCE_MAX_AGE_HOURS ?? "168");
const ageHours = (now - recordedAt) / 3_600_000;
if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) fail(`--max-age-hours 非法：${maxAgeHours}`);
if (ageHours > maxAgeHours) {
  fail(`回执已过期 ${ageHours.toFixed(1)}h > ${maxAgeHours}h；重跑 node scripts/run-acceptance.mjs`);
}

const { catalog, merchantId, sku, marker } = PRODUCTION_FIXTURE;
if (receipt.catalog_url !== catalog || receipt.merchant_id !== merchantId || receipt.sku !== sku
  || typeof receipt.test_marker !== "string" || !receipt.test_marker.startsWith(marker)
  || receipt.signed_buyer !== true) {
  fail("回执必须来自生产 Catalog 的 Veyquo VQ-001 签名测试，且注明「测试，请勿履约」");
}

const steps = receipt.chain ?? {};
for (const name of ACCEPTANCE_STAGES) {
  if (steps[name]?.ok !== true) fail(`链路阶段 ${name} 未通过`);
}
if (steps.agreement.creates_order !== false || steps.agreement.reserves_inventory !== false
  || steps.agreement.authorizes_payment !== false) {
  fail("协议必须证明不下单、不锁库存、不授权付款");
}
if (steps.handoff.destination_type !== "external_checkout_url"
  || typeof steps.handoff.url !== "string" || steps.handoff.url.trim() === "") {
  fail("handoff 必须是包含 url 的 external_checkout_url");
}

const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
if (receipt.kiwi_version !== pkg.version) {
  fail(`回执记录的 kiwi 版本 ${receipt.kiwi_version} 与当前仓库 ${pkg.version} 不一致`);
}
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
if (receipt.source_commit !== sourceCommit) fail("回执与当前检出的发布 commit 不一致");
const shoppingPin = JSON.parse(readFileSync(path.join(root, "portfolio.lock.json"), "utf8"))
  .repositories?.["shopping-cli"]?.commit;
if (receipt.shopping_cli_commit !== shoppingPin) fail("回执的 shopping-cli pin 与发布锁不一致");

console.log(`release acceptance OK: ${path.resolve(values.file)}（${ageHours.toFixed(1)}h 前，版本 ${receipt.kiwi_version}）`);
