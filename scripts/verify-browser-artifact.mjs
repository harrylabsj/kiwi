#!/usr/bin/env node
// Copyright 2026 harrylabsj
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// 浏览器产物泄露检查（BD §15.3/§18.1：核验浏览器产物不含秘密/Node/Pi）。
//
// 检查存量店回退壳与微信、收款、受管升级三个独立本人页。断言渲染产物：
//   1. 可渲染且包含工作台标识；
//   2. 不含 Node/API 泄露形状（require( / node: / process.env）；
//   3. 不含私钥形状与会话/凭据名；
//   4. 不引用 Pi/模型侧词汇（pi-agent、pi-ai、model token 等）。

import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  console.error(`browser artifact leak check failed: ${message}`);
  process.exitCode = 1;
};

const dir = resolve(root, "dist/http/merchant-management");
const legacy = pathToFileURL(resolve(dir, "page.js")).href;
// The previous check required one import-free shell. It may now reference
// exactly the shared owner templates. Check both sources and all rendered
// documents, including paths which are deliberately absent on legacy stores.
const shared = readFileSync(resolve(dir, "owner-controls.js"), "utf8");
const pageSource = readFileSync(resolve(dir, "page.js"), "utf8");
const controls = /^import \{[\s\w,]+\} from ["']\.\/owner-controls\.js["'];$/gm;
if (pageSource.match(controls)?.length !== 1) fail("回退壳应只引用本人页控件模块");
for (const [name, source] of [["page.js", pageSource.replace(controls, "")], ["owner-controls.js", shared]]) {
  if (/\bfrom\s+["'][^"']+["']|\bimport\s*(?:[("'*{]|\w+\s+from)|\brequire\s*\(/.test(source))
    fail(name + " 含额外运行时依赖");
}

// Loading the trusted pages or cloud entry must not eagerly load the old UI.
const hooks = registerHooks({
  load(url, context, next) {
    if (url.split(/[?#]/, 1)[0] === legacy) throw Error("会话入口意外加载旧经营页面");
    return next(url, context);
  },
});
const { channelPage } = await import(pathToFileURL(resolve(dir, "channel-page.js")));
await import(pathToFileURL(resolve(dir, "trusted-page.js")));
await import(pathToFileURL(resolve(root, "dist/cloud/bootstrap.js")));
hooks.deregister();
const pageModule = await import(legacy);
if (typeof pageModule.renderMerchantManagementPage !== "function") {
  fail("dist page 模块缺少 renderMerchantManagementPage()");
  process.exit(process.exitCode ?? 1);
}
const html = pageModule.renderMerchantManagementPage();

if (html.length < 1000) fail("页面产物异常短");
if (!html.includes("商家工作台")) fail("页面缺少工作台标识");
if (!html.includes("/merchant/api/session")) fail("页面缺少管理 API 数据入口");

const leakPatterns = [
  [/require\s*\(/, "Node require("],
  [/node:[a-z]+/, "Node 内置模块引用"],
  [/process\.env/, "process.env 引用"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "私钥形状"],
  [/kiwi_admin/, "管理会话 cookie 名"],
  [/client_secret/, "OAuth client secret 词汇"],
  [/pi-agent-core|pi-ai/, "Pi 依赖词汇"],
  [/api[_-]?key/i, "API key 词汇"],
];
function checkDocument(name, document) {
  if (!document.includes("<title>") || document.length < 1000) fail(name + " 缺少页面内容");
  for (const [pattern, label] of leakPatterns) {
    if (pattern.test(document)) fail(name + " 页面产物包含 " + label);
  }
  if (/<script[^>]+(?:src\s*=|type=["']module)|\bimport\s*(?:\(|\{)/i.test(document))
    fail(name + " 引用了外部脚本或模块");
}
checkDocument("workbench", html);
checkDocument("product-help", pageModule.MERCHANT_PRODUCT_HELP_HTML);
const options = { collection: { maxBytes: 2097152, maxSide: 640 }, weixin: true, upgrade: true };
for (const name of ["collection", "weixin", "upgrade"]) {
  const document = channelPage("fixture", name, options);
  checkDocument(name, document);
  if (!document.includes("/merchant/api/session") || !document.includes("/admin/login?next=%2Fmerchant%2Ftrusted%2F" + name))
    fail(name + " 缺少原店登录回跳");
  if (/工作台|href=["']\/merchant\/|\/admin\/pending|data-v=["']products/.test(document))
    fail(name + " 仍引导到独立经营页面");
}

if (process.exitCode) process.exit(process.exitCode);
console.log("browser artifact leak check passed");
