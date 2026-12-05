#!/usr/bin/env node
// 正式制品发布并部署后，从已发布包运行线上 Veyquo 非约束验收。
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ACCEPTANCE_SCHEMA, PRODUCTION_FIXTURE } from "./lib/release-acceptance.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
  options: {
    "kiwi-root": { type: "string" },
    "deployed-at": { type: "string" },
    output: { type: "string" },
    quantity: { type: "string" },
  },
});

const { catalog: catalogUrl, merchantId, sku, marker } = PRODUCTION_FIXTURE;
const query = process.env.KIWI_ACCEPTANCE_QUERY ?? "商品";
const unit = process.env.KIWI_ACCEPTANCE_UNIT ?? "个";
const quantity = Number(values.quantity ?? process.env.KIWI_ACCEPTANCE_QUANTITY ?? "2");
const signingKeyDir = process.env.KIWI_A2A_SIGNING_KEY_DIR ?? "";
const timeoutMs = Number(process.env.KIWI_ACCEPTANCE_TIMEOUT_MS ?? "240000");

const testMarker = `${marker}Veyquo 上线验收询价：SKU ${sku}，${quantity} ${unit}；仅用于非约束报价、协议与交接，不下单、不付款、不锁库存。`;
let stage = "preflight";
let child;
const fail = (message) => {
  child?.kill("SIGTERM");
  console.error(`ACCEPTANCE_FAILED stage=${stage} ${message}`);
  process.exit(1);
};
if (!values["kiwi-root"] || !values["deployed-at"] || !values.output) {
  fail("需要 --kiwi-root <已验证的 npm 安装目录> --deployed-at <UTC 部署完成时间> --output <新回执路径>");
}
const out = path.resolve(values.output);
if (existsSync(out) || !statSync(path.dirname(out), { throwIfNoEntry: false })?.isDirectory()) {
  fail("回执应写到已存在目录内的全新文件");
}
if (!signingKeyDir || !statSync(signingKeyDir, { throwIfNoEntry: false })?.isDirectory()) {
  fail("需要 KIWI_A2A_SIGNING_KEY_DIR 指向受控签名买家目录");
}
if (!Number.isSafeInteger(quantity) || quantity <= 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
  fail("数量和超时必须为正整数");
}
const startedAt = new Date();
const deployedAt = new Date(values["deployed-at"]);
if (!Number.isFinite(deployedAt.getTime()) || deployedAt > startedAt) {
  fail("--deployed-at 应为已完成的服务器部署时间");
}

const kiwiRoot = path.resolve(values["kiwi-root"]);
const release = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
let installedKiwi;
try {
  installedKiwi = JSON.parse(readFileSync(path.join(kiwiRoot, "package.json"), "utf8"));
} catch {
  fail("无法读取已验证 npm 安装的 package.json");
}
if (installedKiwi.name !== release.name || installedKiwi.version !== release.version) {
  fail(`npm 安装必须是本次发布的 ${release.name}@${release.version}`);
}
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const loadKiwiModule = (relative) => import(pathToFileURL(path.join(kiwiRoot, "dist", relative)).href);
const [{ findNegotiationExtensions, parseAgentCard }, { jsonRpcEndpoints }] = await Promise.all([
  loadKiwiModule("discovery/agent-card/index.js"),
  loadKiwiModule("discovery/catalog-source/cloud-card.js"),
]).catch(() => fail("无法加载已发布 Kiwi 的 MCP 依赖"));

function validateQuotedTerms(offer, expected) {
  const terms = offer?.payload?.terms;
  if (terms === null || typeof terms !== "object" || Array.isArray(terms)) {
    fail("商家报价缺少结构化 terms，不能确认 SKU/数量/单价");
  }
  const items = Array.isArray(terms.items) ? terms.items : [];
  if (items.length !== 1) fail(`商家报价明细必须恰好 1 行，实际 ${items.length}`);
  const item = items[0];
  if (item?.sku !== expected.sku) fail(`商家报价 SKU 不一致：${String(item?.sku)} != ${expected.sku}`);
  const q = item?.quantity;
  if (q?.value !== expected.quantity || q?.unit !== expected.unit) {
    fail(`商家报价数量/单位不一致：${String(q?.value)} ${String(q?.unit)} != ${expected.quantity} ${expected.unit}`);
  }
  const price = item?.unit_price;
  if (!Number.isSafeInteger(price?.amount_minor) || price.amount_minor < 0
    || typeof price?.currency !== "string" || price.currency === "") {
    fail("商家报价单价不是安全的 minor 金额或缺少币种");
  }
  const subtotal = price.amount_minor * q.value;
  let declaredTotal = null;
  if (terms.total_price !== undefined) {
    const total = terms.total_price;
    if (total === null || typeof total !== "object" || Array.isArray(total)
      || !Number.isSafeInteger(total.amount_minor) || total.amount_minor < 0
      || total.currency !== price.currency) {
      fail("商家明示总价格式/币种不合法");
    }
    declaredTotal = total.amount_minor;
    if (declaredTotal !== subtotal) {
      fail(`商家明示总价与单价×数量不一致：${declaredTotal} != ${subtotal}`);
    }
  }
  return {
    sku: item.sku, quantity: q.value, unit: q.unit,
    unit_price_minor: price.amount_minor, currency: price.currency,
    subtotal_price_minor: subtotal,
    total_price_minor: declaredTotal,
    total_source: declaredTotal === null ? "computed_subtotal_merchant_total_absent" : "merchant_declared",
  };
}

async function verifyCatalogCardBinding(found, catalogUrl, expectedMerchantId, expectedSku, timeoutMs) {
  if (found.merchant_id !== expectedMerchantId) fail("catalog 返回的 merchant_id 与请求商家不一致");
  const catalogAgentId = typeof found.catalog_agent_id === "string" ? found.catalog_agent_id.trim() : "";
  if (catalogAgentId === "") fail("catalog 记录缺少 catalog_agent_id，不能用官方 agent-card 路径绑定");
  if (!Array.isArray(found.matching_skus) || !found.matching_skus.map(String).includes(expectedSku)) {
    fail("catalog 搜索结果未把目标 SKU 绑定到该商家");
  }
  let catalog;
  try { catalog = new URL(catalogUrl); } catch { fail("catalog URL 无效"); }
  if (catalog.protocol !== "https:" || catalog.username !== "" || catalog.password !== "") {
    fail("Catalog agent-card 验证要求无凭据的 HTTPS catalog URL");
  }
  const cardUrl = new URL(`/v1/agents/${encodeURIComponent(catalogAgentId)}/agent-card.json`, catalog);
  let returnedCardUrl;
  try {
    if (typeof found.agent_card_url !== "string" || found.agent_card_url.trim() === "") throw new Error("missing");
    returnedCardUrl = new URL(found.agent_card_url);
  } catch { fail("catalog 搜索结果缺少合法 agent_card_url；拒绝用构造路由替代"); }
  if (returnedCardUrl.username !== "" || returnedCardUrl.password !== "" || returnedCardUrl.protocol !== "https:") {
    fail("catalog agent_card_url 必须是无凭据 HTTPS 地址");
  }
  if (returnedCardUrl.href !== cardUrl.href) {
    fail(`catalog 返回 agent_card_url 与 catalog_agent_id 路由不一致：${returnedCardUrl.href} != ${cardUrl.href}`);
  }
  let response;
  try {
    response = await fetch(cardUrl, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(Math.min(timeoutMs, 15_000)),
    });
  } catch { fail("Catalog agent-card 读取失败"); }
  if (response.status !== 200 || response.type === "opaqueredirect") fail("Catalog agent-card 非 200 或被重定向");
  let raw;
  try { raw = await response.json(); } catch { fail("Catalog agent-card JSON 无效"); }
  let card;
  try { card = parseAgentCard(raw); } catch { fail("Catalog agent-card 未通过既有 parser"); }
  const extensions = findNegotiationExtensions(card);
  const hasNegotiation = extensions.some((uri) => {
    try { return new URL(uri).pathname === "/a2a/extensions/negotiation/1.0"; } catch { return false; }
  });
  if (!hasNegotiation) fail("Catalog agent-card 未声明 negotiation/1.0 扩展");
  let endpoints;
  try { endpoints = jsonRpcEndpoints(card); } catch { fail("Catalog agent-card 未声明 JSONRPC 1.0 端点"); }
  if (endpoints.length === 0) fail("Catalog agent-card 未声明 JSONRPC 1.0 端点");
  if (card.supportedInterfaces.some((entry) => entry.protocolBinding === "JSONRPC" && entry.protocolVersion !== "1.0")) {
    fail("Catalog agent-card 的 JSONRPC 端点不是 1.0");
  }
  return { catalog_agent_id: catalogAgentId, card_url: cardUrl.toString(), extension: "/a2a/extensions/negotiation/1.0", jsonrpc_endpoints: endpoints };
}

stage = "initialize";
child = spawn(
  process.execPath,
  [path.join(kiwiRoot, "dist/cli.js"), "mcp", "serve", "--catalog-url", catalogUrl,
    "--rfq-public-message", testMarker,
    "--a2a-signing-key-dir", signingKeyDir],
  { stdio: ["pipe", "pipe", "inherit"] },
);
child.once("error", () => fail("已发布 Kiwi MCP 无法启动"));
child.once("exit", (code) => fail(`已发布 Kiwi MCP 提前退出（${String(code)}）`));
child.stdin.once("error", () => fail("已发布 Kiwi MCP 的输入流已关闭"));
let buffer = "";
let seq = 0;
const pending = new Map();
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line === "") continue;
    try {
      const message = JSON.parse(line);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    } catch { /* 非 JSON-RPC 输出忽略 */ }
  }
});
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
const call = async (name, params) => {
  const result = await rpc("tools/call", { name, arguments: params });
  const text = result?.result?.content?.[0]?.text ?? JSON.stringify(result?.result ?? result?.error ?? {});
  return { text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() };
};
const deadline = setTimeout(() => {
  fail(`链路超时 ${timeoutMs}ms`);
}, timeoutMs);

const chain = {};
const record = (name, ok, detail, extra = {}) => {
  chain[name] = { ok, detail, ...extra };
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${detail}`);
};

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "kiwi-acceptance", version: "1" } });
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

// 1) 发现
stage = "search";
const search = await call("kiwi_search", { query, limit: 5 });
const merchants = search.json?.merchants ?? [];
const found = merchants.find((entry) => entry.merchant_id === merchantId);
if (found === undefined) {
  record("search", false, `catalog 未搜到商家 ${merchantId}（返回 ${merchants.length} 个）`);
  fail("discovery failed");
}
const listing = (found.products ?? []).find((product) => String(product.title ?? "").includes(query)) ?? found.products?.[0];
record("search", true, `命中 ${found.name ?? merchantId}，listing ${listing?.listing_id ?? "?"}`, {
  merchant_id: merchantId,
  merchant_name: found.name ?? "",
  listing_id: String(listing?.listing_id ?? ""),
});

// 2a) Bind the exact merchant/SKU to the Catalog-hosted official card before any RFQ.
stage = "catalog_card";
const catalogCard = await verifyCatalogCardBinding(found, catalogUrl, merchantId, sku, timeoutMs);
record("catalog_card", true, `Catalog agent-card ${catalogCard.catalog_agent_id}：JSONRPC 1.0 + negotiation/1.0`, catalogCard);

// 2) 询价
stage = "quote";
const rfq = await call("kiwi_request_quotes", {
  merchant_ids: [merchantId],
  intent: {
    intent_id: `acceptance-${randomUUID()}`,
    intent_type: "inquiry",
    items: [{ query, sku, quantity: { value: quantity, unit } }],
  },
});
const task = rfq.json?.task;
const candidate = task?.candidates?.[0];
if (task?.status !== "succeeded" || candidate?.status !== "succeeded") {
  record("quote", false, candidate?.failure?.detail ?? rfq.text.slice(0, 200));
  fail("quote failed");
}
const offer = (() => { try { return JSON.parse(candidate.provenance?.reply_text ?? "{}"); } catch { return {}; } })();
const quoted = validateQuotedTerms(offer, { sku, quantity, unit });
const terms = offer.payload.terms;
record("quote", true, `报价 ${quoted.unit_price_minor} ${quoted.currency} × ${quoted.quantity} ${quoted.unit}（小计 ${quoted.subtotal_price_minor}；${quoted.total_source === "merchant_declared" ? "商家明示总价" : "商家未声明总价"}）`, {
  offer_id: String(candidate.provenance?.offer_id ?? ""),
  sku: quoted.sku,
  quantity_value: String(quoted.quantity),
  quantity_unit: quoted.unit,
  unit_price_minor: String(quoted.unit_price_minor),
  subtotal_price_minor: String(quoted.subtotal_price_minor),
  declared_total_price_minor: quoted.total_price_minor === null ? null : String(quoted.total_price_minor),
  total_source: quoted.total_source,
  currency: quoted.currency,
  trade_entry: terms.handoff_destination ?? null,
});

// 2b) 一轮非约束磋商：明确测试/不履约，不改变商业承诺。
stage = "negotiation";
const negotiation = await call("kiwi_negotiate", {
  task_id: task.task_id,
  action: "clarification",
  summary: `${testMarker} 请确认本询价为测试用途，且回复不创建订单、不锁库存、不授权付款。`,
});
const step = negotiation.json?.step;
if (step?.action !== "clarification" || typeof step.reply !== "string" || step.reply.trim() === "") {
  record("negotiation", false, negotiation.text.slice(0, 200));
  fail("clarification negotiation failed or produced no merchant reply");
}
record("negotiation", true, "一轮 clarification 已获商家回复", { action: step.action });

// Re-read the task after negotiation; accept must bind the current offer, not a stale snapshot.
stage = "preaccept";
const afterNegotiation = await call("kiwi_get_task", { task_id: task.task_id });
const currentCandidate = (afterNegotiation.json?.task?.candidates ?? []).find(
  (entry) => entry.status === "succeeded" && entry.candidate_id === candidate.candidate_id,
);
if (currentCandidate === undefined) fail("磋商之后未找到原商家的有效报价");

// 2c) Pre-accept evidence. KNP exposes no merchant-side "nonbinding" flag on an
// offer; the strongest available evidence is the advertised negotiation
// capability, an offer-like merchant reply, and the protocol's dedicated
// accept_nonbinding action. A merchant cannot be proven nonbinding before it
// returns the agreement; the agreement flags are rechecked immediately below
// before handoff. Missing capability/reply stops here.
// Catalog card was verified before the first outbound RFQ; repeat the evidence
// record at the accept boundary. A catalog extension is a declaration, not
// merchant consent to this test and not proof of zero side effects.
const replyForEvidence = (() => { try { return JSON.parse(currentCandidate.provenance?.reply_text ?? "{}"); } catch { return {}; } })();
if (!["offer", "conditional_offer"].includes(replyForEvidence.action)) {
  record("preaccept", false, "商家最新回复不是 offer-like，不能进入非约束接受");
  fail("pre-accept nonbinding evidence missing: offer-like reply");
}
const currentQuote = validateQuotedTerms(replyForEvidence, { sku, quantity, unit });
const preacceptEvidence = {
  negotiation_capability: catalogCard.extension,
  catalog_agent_id: catalogCard.catalog_agent_id,
  catalog_card_url: catalogCard.card_url,
  offer_action: replyForEvidence.action,
  accept_action: "accept_nonbinding",
  merchant_preaccept_nonbinding_flag: null,
};
record("preaccept", true, "Catalog card + offer/conditional_offer 回复 + accept_nonbinding；商家未提供接受前 nonbinding 字段", preacceptEvidence);

// 3) 接受（非约束性协议，带审批）
stage = "agreement";
const acceptedCandidate = currentCandidate;
let accept = await call("kiwi_accept_agreement", { task_id: task.task_id, candidate_id: acceptedCandidate.candidate_id });
const approvalId = accept.json?.approval_required?.approval_id;
if (approvalId !== undefined) {
  await call("kiwi_approve", { approval_id: approvalId });
  accept = await call("kiwi_accept_agreement", {
    task_id: task.task_id,
    candidate_id: acceptedCandidate.candidate_id,
    approval_id: approvalId,
  });
}
const agreement = accept.json?.agreement;
const agreementId = typeof agreement?.agreement_id === "string" ? agreement.agreement_id : "";
if (agreementId === "") {
  record("agreement", false, accept.text.slice(0, 200));
  fail("agreement failed");
}
if (agreement?.creates_order !== false || agreement?.reserves_inventory !== false || agreement?.authorizes_payment !== false) {
  record("agreement", false, "协议不是非约束性的（creates_order/reserves_inventory/authorizes_payment 必须为 false）");
  fail("agreement is not non-binding");
}
const agreedTerms = agreement?.agreed_terms;
if (agreedTerms === null || typeof agreedTerms !== "object" || Array.isArray(agreedTerms)) {
  record("agreement", false, "协议缺少 agreed_terms，不能确认接受的就是目标报价");
  fail("agreement terms missing");
}
stage = "agreement_terms";
const agreedQuote = validateQuotedTerms({ payload: { terms: agreedTerms } }, { sku, quantity, unit });
if (agreedQuote.unit_price_minor !== currentQuote.unit_price_minor || agreedQuote.currency !== currentQuote.currency) {
  fail("协议单价或币种与接受时的报价不一致");
}
record("agreement_terms", true, "协议条款与目标 SKU/数量/单位/价格一致", agreedQuote);
record("agreement", true, `非约束性协议 ${agreementId}（不下单/不锁库/不付款）`, {
  agreement_id: agreementId,
  binding_effect: String(agreement.binding_effect ?? ""),
  creates_order: agreement.creates_order,
  reserves_inventory: agreement.reserves_inventory,
  authorizes_payment: agreement.authorizes_payment,
});

// 4) 交接（成交入口）
stage = "handoff";
const destination = agreedTerms.handoff_destination ?? replyForEvidence.payload.terms.handoff_destination;
let handoff = await call("kiwi_handoff", {
  agreement_id: agreementId,
  destination_type: "external_checkout_url",
  ...(typeof destination === "string" && destination !== "" ? { url: destination } : {}),
});
const handoffApproval = handoff.json?.approval_required?.approval_id;
if (handoffApproval !== undefined) {
  await call("kiwi_approve", { approval_id: handoffApproval });
  handoff = await call("kiwi_handoff", {
    agreement_id: agreementId,
    destination_type: "external_checkout_url",
    approval_id: handoffApproval,
    ...(typeof destination === "string" && destination !== "" ? { url: destination } : {}),
  });
}
const handoffRef = handoff.json?.handoff_ref;
if (handoffRef?.destination_type !== "external_checkout_url" || typeof handoffRef.url !== "string" || handoffRef.url.trim() === "") {
  record("handoff", false, handoff.text.slice(0, 200));
  fail("handoff failed");
}
record("handoff", true, "返回商家交接入口", {
  destination_type: handoffRef.destination_type,
  url: handoffRef.url,
});

clearTimeout(deadline);
child.removeAllListeners("exit");
child.kill("SIGTERM");

const receipt = {
  schema: ACCEPTANCE_SCHEMA,
  source_commit: sourceCommit,
  deployed_at: deployedAt.toISOString(),
  started_at: startedAt.toISOString(),
  recorded_at: new Date().toISOString(),
  catalog_url: catalogUrl,
  merchant_id: merchantId,
  sku,
  quantity,
  unit,
  quoted_quantity: quoted.quantity,
  quoted_unit: quoted.unit,
  quoted_unit_price_minor: quoted.unit_price_minor,
  quoted_subtotal_price_minor: quoted.subtotal_price_minor,
  quoted_declared_total_price_minor: quoted.total_price_minor,
  quoted_total_source: quoted.total_source,
  quoted_currency: quoted.currency,
  test_marker: testMarker,
  preaccept_evidence: preacceptEvidence,
  kiwi_version: installedKiwi.version,
  shopping_cli_commit: JSON.parse(readFileSync(path.join(root, "portfolio.lock.json"), "utf8")).repositories?.["shopping-cli"]?.commit,
  signed_buyer: true,
  chain,
};
stage = "write_receipt";
try {
  writeFileSync(out, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
} catch {
  fail("无法写入新的验收回执");
}
console.log(`acceptance receipt written: ${path.relative(root, out)}`);
