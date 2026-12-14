// Local-only acceptance for the packaged owner browser entry. Default to the
// automated loopback probe. Opening a real browser requires explicit opt-in.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const modes = process.argv.slice(2);
const browser = modes[0] === "--system-browser";
if (browser) modes.shift();
const waitForExpiry = browser && modes[0] === "--expect-expiry";
if (waitForExpiry) modes.shift();
assert.ok(modes.length === 1 && ["find-store", "recover-store"].includes(modes[0]));
const command = modes[0];
const cli =
  process.env.KIWI_TEST_ADAPTER_CLI ??
  fileURLToPath(new URL("../dist/workbuddy-adapter/cli.js", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/owner-browser-loopback.mjs", import.meta.url));

async function run(probe) {
  const root = mkdtempSync(join(tmpdir(), "kiwi-owner-review-"));
  const dir = join(root, "temporary-store");
  const child = spawn(process.execPath, ["--import", fixture, resolve(cli), command], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, KIWI_WORKBUDDY_ADAPTER_DIR: dir },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    timeout: 330000,
  });
  const closed = once(child, "close");
  let reviewed = false,
    visited = false,
    decision,
    summary,
    unsafe = false,
    sent = false;
  const replies = [];
  const safe = (line) =>
    !/https?:|127\.0\.0\.1|authorization_url|sharecode|token|code_verifier|mkt_|client_id|oauth\/callback/i.test(
      line,
    );
  child.on("message", (m) => {
    if (m.event === "origin_rejected") console.error("Local form origin unavailable");
    if (m.event === "visited") visited = true;
    if (m.event === "review") {
      reviewed = true;
      if (browser) console.log("LOCAL TEST", "review", command, m.port);
    }
    if (m.event === "decision") decision = m.decision;
    if (m.event === "summary") summary = m;
  });
  child.stderr.on("data", (data) => {
    if (!safe(String(data))) unsafe = true;
    const line = String(data).match(/owner-browser-loopback\.mjs:(\d+)/);
    if (line) console.error("Fixture error at line", line[1]);
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!safe(line)) {
      unsafe = true;
      return;
    }
    const reply = JSON.parse(line);
    replies.push(reply);
    if (reply.status !== "awaiting_owner" && !sent) {
      sent = true;
      child.send({ event: "summary" });
    }
  });
  try {
    child.stdin.end(JSON.stringify({ fixture: "kiwi-local-owner-browser", command, probe }));
    const [code] = await closed;
    assert.ok(!unsafe && reviewed && visited && summary?.started);
    assert.ok(!existsSync(dir) || readdirSync(dir).length === 0);
    const last = replies.at(-1);
    if (command === "recover-store")
      assert.deepEqual(replies[0], { status: "awaiting_owner", browser_opened: true });
    if (waitForExpiry) {
      assert.equal(summary.approvals, 0);
      assert.equal(summary.calls, 0);
      assert.equal(decision, undefined);
      assert.equal(last.code, "RECOVERY_EXPIRED");
      assert.equal(code, 2);
      console.log(
        JSON.stringify({
          result: "PASS",
          command,
          system_browser: true,
          reviewed,
          visited,
          decision: "none",
          catalog_reads: 0,
          files_created: 0,
          owner_address_in_output: false,
          code: last.code,
        }),
      );
      return;
    }
    assert.equal(summary.approvals, 1);
    assert.ok(decision === "approve" || decision === "deny");
    if (probe) assert.equal(decision, probe);
    const approved = decision === "approve";
    assert.equal(summary.calls, approved ? 1 : 0);
    assert.equal(summary.revoked, approved);
    if (!approved) assert.equal(last.code, "AUTHORIZATION_DENIED");
    else if (command === "recover-store") assert.equal(last.code, "ORIGINAL_STORE_HISTORY");
    else
      assert.deepEqual(last, {
        status: "checked",
        scope: "catalog",
        catalog_store_state: "history",
        next_action: "check_original_history",
        can_create_store: false,
        temporary_access_revoked: true,
      });
    assert.equal(code, approved && command === "find-store" ? 0 : 2);
    console.log(
      JSON.stringify({
        result: "PASS",
        command,
        system_browser: browser,
        decision,
        reviewed,
        visited,
        catalog_reads: summary.calls,
        temporary_access_revoked: summary.revoked,
        files_created: 0,
        owner_address_in_output: false,
        code: last.code ?? last.catalog_store_state,
      }),
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await closed;
    }
    rmSync(root, { recursive: true, force: true });
  }
}
if (browser) await run();
else for (const action of ["deny", "approve"]) await run(action);
