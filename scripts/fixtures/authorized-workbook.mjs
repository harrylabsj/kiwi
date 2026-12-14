// Exercise the existing-store path from a second desktop with no Excel
// permission. Only the transport is redirected to the disposable Runtime.
import assert from "node:assert/strict";
import { browserEntry } from "./owner-browser.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { writeFileSync, readFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createFixedInstanceBinding } from "../../dist/workbuddy-adapter/binding.js";
import { AdapterTokenStore } from "../../dist/workbuddy-adapter/token-store.js";
import {
  discoverOAuth,
  registerAdapterClient,
  createAuthorizationRequest,
  exchangeAdapterCode,
} from "../../dist/workbuddy-adapter/oauth.js";
import { namedWorkbook } from "./worksheet-selection.mjs";
import { singleSheetXlsx } from "../../dist/fs/office-xml.js";

export async function verifyAuthorizedWorkbook({
  origin,
  base,
  root,
  desktop,
  state,
  args,
  env,
  cookie,
  counts,
  multiSheet,
  csv,
  local,
  upgraded,
}) {
  const dir = join(root, "second-desktop");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, csv ? "本机测试商品表.csv" : "本机测试商品表.xlsx");
  const table = () => JSON.parse(readFileSync(join(state, "products.json"), "utf8"));
  const before = table().products;
  assert.equal(before.length, upgraded ? 2 : 1);
  const originalListings = counts().listing;
  const binding = createFixedInstanceBinding({ instanceUrl: origin + "/mcp" });
  const fetchImpl = (target, init) => {
    const url = new URL(target);
    assert.equal(url.origin, origin);
    return local(base + url.pathname + url.search, init);
  };
  const metadata = await discoverOAuth(binding, "", fetchImpl);
  const redirectUri = "http://127.0.0.1:41324/oauth/callback";
  const clientId = await registerAdapterClient(binding, metadata, redirectUri, "", fetchImpl);
  const scopes = ["merchant:read", "merchant:activity-read"];
  const authArgs = { binding, metadata, redirectUri, clientId, scopes, shareCode: "" };
  const auth = createAuthorizationRequest(authArgs);
  async function decide(url, decision, excel) {
    const response = await fetchImpl(url, { headers: { cookie } });
    assert.equal(response.status, 200);
    const text = await response.text();
    if (excel) {
      assert.match(text, /本次仅新增商品/);
      assert.match(text, /同意授权并上架/);
      assert.match(text, /merchant:activity-read/);
      assert.doesNotMatch(text, /本机测试商品表|内部成本|kw_store_|新店就绪/);
    } else assert.doesNotMatch(text, /同意授权并上架/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1];
    assert.ok(csrf);
    const response2 = await local(base + "/oauth/authorize", {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams({ csrf, decision }),
    });
    const callback = new URL(response2.headers.get("location"));
    assert.equal(callback.searchParams.get("state"), new URL(url).searchParams.get("state"));
    assert.equal(
      callback.origin + callback.pathname,
      new URL(url).searchParams.get("redirect_uri"),
    );
    return callback;
  }
  const initial = await decide(auth.url, "approve", false);
  const token = await exchangeAdapterCode({
    ...authArgs,
    fetchImpl,
    code: initial.searchParams.get("code"),
    verifier: auth.verifier,
  });
  assert.deepEqual(token.scope, scopes);
  const openingId = upgraded?.bindingRef ?? JSON.parse(readFileSync(join(desktop, "binding.json"), "utf8")).openingId;
  const key = randomBytes(32).toString("base64url");
  writeFileSync(join(dir, "adapter-key"), key, { mode: 0o600 });
  const bindingFile = join(dir, "binding.json");
  writeFileSync(
    bindingFile,
    JSON.stringify({
      version: 1,
      openingId,
      instanceUrl: binding.mcpUrl,
      mcpUrl: binding.mcpUrl,
      issuer: binding.issuer,
      clientId,
      metadata,
      redirectUri,
      createdAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  const tokens = new AdapterTokenStore({ file: join(dir, "token.enc"), binding, secret: key });
  tokens.save({ ...token, share_code: "isolated-share-access", ...(upgraded ? {endpoint:upgraded.endpoint} : {}) });
  writeFileSync(
    file,
    csv ? '商品名,单价,成本' + "\r\n".repeat(7) + '隔离收纳盒,18.40,"内部成本\r\n禁止上传"\r\n' :
    (multiSheet ? namedWorkbook : singleSheetXlsx)(
      multiSheet ? "补货 & 上架" : "商品",
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c><c r="C1" t="inlineStr"><is><t>成本</t></is></c></row><row r="8"><c r="A8" t="inlineStr"><is><t>隔离收纳盒</t></is></c><c r="B8"><v>18.40</v></c><c r="C8" t="inlineStr"><is><t>内部成本</t></is></c></row></sheetData></worksheet>',
    ),
  );
  let approvals = 0;
  async function run(decision, lookup = false) {
    const loseReply = upgraded && decision === "approve";
    const child = spawn(
      process.execPath,
      lookup ? [...args, "excel-receipt", "--last", "--visibility"] :
      [...args, "publish-excel", "--file", file, ...(multiSheet ? ["--sheet", "补货 & 上架"] : []), "--authorize-if-needed"],
      {
        env: { ...env, KIWI_WORKBUDDY_ADAPTER_DIR: dir, ...(loseReply ? {KIWI_FIXTURE_LOSE_FIRST_RECEIPT:"1"} : {}) },
        stdio: ["ignore", "pipe", "ignore", "ignore", "pipe"],
        timeout: 90000,
      },
    );
    const ended = once(child, "close");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => {
      const { done, value } = await lines.next();
      assert.equal(done, false);
      assert.doesNotMatch(
        value,
        /authorization_url|127\.0\.0\.1|私有采购|禁止上传|补货|本机测试商品表|内部成本|access_token|sharecode|binding_id|kw_store_|隔离收纳盒/,
      );
      return JSON.parse(value);
    };
    try {
      if (decision) {
        const ticket = await next();
        assert.equal(ticket.status, "awaiting_owner");
        const landing = await browserEntry(child,ticket);
        const redirect = await local(landing);
        assert.equal(redirect.status, 303);
        const url = new URL(redirect.headers.get("location"));
        assert.equal(url.pathname, "/oauth/authorize");
        assert.match(url.searchParams.get("state"), /^kw_store_add_[A-Za-z0-9_-]{43}$/);
        assert.deepEqual(
          new Set(url.searchParams.get("scope").split(" ")),
          new Set([...scopes, "merchant:excel-publish"]),
        );
        assert.equal(counts().listing, originalListings);
        const callback = await decide(url, decision, true);
        assert.equal(callback.origin, new URL(landing).origin);
        assert.equal((await local(callback)).status, decision === "approve" ? 200 : 400);
        if (decision === "approve") approvals++;
      }
      const response = await next();
      if (upgraded) console.log("Original shop", decision ?? (lookup ? "lookup" : "replay"), response.status, response.publication?.status ?? "", response.publication?.code ?? "");
      assert.equal((await ended)[0], decision === "deny" || loseReply ? 2 : 0);
      return response;
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }
  assert.equal((await run("deny")).code, "AUTHORIZATION_DENIED");
  assert.equal(tokens.load().access_token, token.access_token);
  assert.deepEqual(table().products, before);
  assert.equal(existsSync(join(dir, "recent-excel.enc")), false);
  const result = await run("approve");
  assert.equal(result.status, "connected");
  if (csv) assert.doesNotMatch(JSON.stringify(table()), /内部成本|禁止上传|本机测试商品表/);
  let receipt = result.publication;
  if (upgraded) {
    assert.deepEqual(receipt, { status: "unknown", code: "CHECK_ORIGINAL_RECEIPT" });
    assert.equal(counts().listing, originalListings + 1);
    await upgraded.restart();
    // Simulate removal from the desktop. Lookup must use the saved receipt,
    // with no path or re-upload. Restore the same bytes to test explicit replay.
    const moved = join(root, "offline.xlsx");
    renameSync(file, moved);
    receipt = await run(undefined, true);
    renameSync(moved, file);
    assert.deepEqual(tokens.load().endpoint, upgraded.endpoint);
    assert.equal(counts().listing, originalListings + 1);
    assert.match(receipt.operation, /^[a-f0-9]{64}$/);
  }
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.published, 1);
  assert.equal(receipt.ignored_columns, 1);
  assert.deepEqual(receipt.rows, [
    { row: 8, status: "succeeded", action: "added", visibility: "found" },
  ]);
  assert.deepEqual(new Set(tokens.load().scope), new Set([...scopes, "merchant:excel-publish"]));
  const replay = await run();
  assert.equal(replay.replay, true);
  assert.equal(replay.operation, receipt.operation);
  assert.equal(counts().listing, originalListings + 1);
  assert.equal(table().products.length, before.length + 1);
  assert.deepEqual(table().products.slice(0, before.length), before);
  assert.equal(table().products.at(-1).price, 18.4);
  assert.doesNotMatch(JSON.stringify(table().products), /内部成本|私有采购|禁止上传|补货/);
  assert.equal(JSON.parse(readFileSync(bindingFile, "utf8")).openingId, openingId);
  return {
    denied_kept_existing_grant: true,
    approved: approvals,
    ...(upgraded ? { reply_lost:true, receipt_after_restart:true, receipt_without_file:true } : {}),
    retained_prior_scopes: true,
    original_product_unchanged: true,
    rows: receipt.rows,
    ignored_columns: receipt.ignored_columns,
    repeated_command_replayed: true,
    additional_publish_requests: 1,
  };
}
