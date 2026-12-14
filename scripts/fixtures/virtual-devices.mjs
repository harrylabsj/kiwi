// Virtual authenticators only. All browser requests are fulfilled from the
// same disposable loopback store; no platform account or physical device.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalize } from "../../dist/negotiation/jcs.js";

const paths = new Set([
  "/merchant/trusted/register",
  "/merchant/trusted/backup",
  "/merchant/trusted/recover",
  "/merchant/trusted/review",
  "/merchant/trusted/confirm",
  "/merchant/api/session",
]);
const api =
  /^\/merchant\/api\/v1\/(?:webauthn\/(?:registrations\/(?:options|[\w-]+\/verify)|(?:backup|recovery)\/(?:options|stage|confirm|receipt))|confirmations(?:\/(?:by-ref\/[\w-]+|[\w-]+\/assertion-options))?|approvals\/[\w-]+\/decisions)$/;

export async function verifyDeviceBrowser(c) {
  const {
    origin,
    base,
    local,
    ownerCookie,
    root,
    state,
    artifact,
    opening,
    ownerAccount,
    args,
    env,
    testVerifier,
    stop,
    start,
    assertConversationEntry,
  } = c;
  assert.equal(origin, "https://kiwi-fixture.app.workbuddy.host");
  assert.match(base, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}$/);
  assert.ok(basename(root).startsWith(".journey-") && dirname(state) === root);
  assert.equal(
    JSON.parse(readFileSync(join(artifact, "build-manifest.json"), "utf8")).local_test_only,
    true,
  );
  const { chromium } = createRequire(import.meta.url)("playwright");
  const owner = opening.runtime_owner;
  assert.match(owner, /^merchant-[0-9a-f]{32}$/);
  const signedCode = randomBytes(32).toString("base64url");
  const account = await ownerAccount.lookup();
  const grant = {
    purpose: "kiwi.first-owner-device.v1",
    origin,
    merchant_id: owner,
    actor_id: "merchant-agent:" + owner,
    binding_ref: account.card.binding_ref,
    code_sha256: createHash("sha256").update(signedCode).digest("hex"),
    issued_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 240000).toISOString(),
  };
  const desktop = async (command, input) => {
    const child = spawn(process.execPath, [...args, ...command], {
      env,
      timeout: 35000,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const done = once(child, "close");
    child.stdin.end(input ? JSON.stringify(input) : "");
    let text = "";
    for await (const chunk of child.stdout) text += chunk;
    const [exit] = await done;
    const value = JSON.parse(text);
    if (exit !== 0) console.log("Device desktop held", command[0], value.status, value.code);
    assert.equal(exit, 0);
    return value;
  };
  const device = (action) => desktop(action ? ["device", action] : ["device"]);
  const read = (sql, ...values) => {
    const db = new DatabaseSync(join(state, "state.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql).all(...values);
    } finally {
      db.close();
    }
  };
  const credentials = () =>
    read(
      "select credential_id,sign_count from workbench_webauthn_credentials where revoked_at is null",
    );
  assert.equal((await device()).device_state, "authorization_required");
  function deliver(grant) {
    const decision = { purpose: "kiwi.owner-device-decision.v1", action: "authorize", grant };
    const signature = sign(
      null,
      Buffer.from(canonicalize(decision)),
      testVerifier.privateKey,
    ).toString("hex");
    const delivery = spawnSync(
      process.execPath,
      [
        "--no-global-search-paths",
        join(artifact, "app/cloud/receive-device-decision.js"),
        "--data-dir",
        state,
      ],
      {
        input: canonicalize({ decision, signature }),
        env: { PATH: process.env.PATH, HOME: root },
        cwd: root,
        timeout: 10000,
        encoding: "utf8",
      },
    );
    assert.equal(delivery.status, 0);
    assert.deepEqual(JSON.parse(delivery.stdout), { status: "recorded" });
  }
  deliver(grant);
  const registration = await device("register");
  assert.equal(registration.status, "awaiting_owner");
  assert.equal(registration.owner_url, origin + "/merchant/trusted/register");
  console.log("PASS independent test verifier authorized registration; no credential exists yet");
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  let phase = "initial",
    calls = 0,
    errors = 0,
    decisions = 0;
  let recoverySubmits = 0,
    receiptReads = 0;
  const screenshots = mkdtempSync(join(tmpdir(), "kiwi-virtual-test-"));
  console.log("VIRTUAL TEST SCREENS", screenshots);
  try {
    const context = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 430, height: 910 },
      serviceWorkers: "block",
      offline: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(18000);
    page.on("pageerror", () => errors++);
    await context.route("**/*", async (route) => {
      try {
        const req = route.request(),
          url = new URL(req.url());
        assert.equal(url.origin, origin);
        assert.ok(paths.has(url.pathname) || api.test(url.pathname));
        assert.ok(["GET", "POST"].includes(req.method()));
        const headers = { cookie: ownerCookie };
        if (req.method() === "POST") {
          assert.equal(req.headers().origin, origin);
          assert.ok(api.test(url.pathname));
          for (const name of [
            "content-type",
            "x-csrf-token",
            "x-registration-authorization",
            "x-recovery-authorization",
            "origin",
          ]) {
            if (req.headers()[name]) headers[name] = req.headers()[name];
          }
          if (url.pathname.endsWith("/decisions")) {
            assert.equal(req.postDataJSON().decision, "reject");
            decisions++;
          }
        }
        const response = await local(base + url.pathname + url.search, {
          method: req.method(),
          headers,
          body: req.postData() ?? undefined,
        });
        const output = {};
        for (const name of [
          "content-type",
          "cache-control",
          "content-security-policy",
          "referrer-policy",
          "x-frame-options",
        ]) {
          if (response.headers.has(name)) output[name] = response.headers.get(name);
        }
        calls++;
        if (url.pathname.endsWith("/recovery/confirm")) {
          assert.equal(response.ok, true);
          assert.equal(++recoverySubmits, 1);
          const recorded = await response.json();
          assert.equal(recorded.status, "recovered");
          assert.equal(recorded.retired, 2);
          // The browser does not get the committed response. The page must
          // independently read its original receipt instead of resubmitting.
          await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
          return;
        }
        if (url.pathname.endsWith("/recovery/receipt")) receiptReads++;
        if (!response.ok) console.log("Browser response", phase, response.status);
        await route.fulfill({
          status: response.status,
          headers: output,
          body: Buffer.from(await response.arrayBuffer()),
        });
      } catch {
        errors++;
        console.log("Blocked unexpected browser request", phase);
        await route.abort().catch(() => {});
      }
    });
    const protocol = await context.newCDPSession(page);
    await protocol.send("WebAuthn.enable", { enableUI: false });
    const add = async () =>
      (
        await protocol.send("WebAuthn.addVirtualAuthenticator", {
          options: {
            protocol: "ctap2",
            transport: "usb",
            hasResidentKey: true,
            hasUserVerification: true,
            isUserVerified: true,
            automaticPresenceSimulation: true,
          },
        })
      ).authenticatorId;
    const presence = (authenticatorId, enabled) =>
      protocol.send("WebAuthn.setAutomaticPresenceSimulation", { authenticatorId, enabled });
    const first = await add();
    const go = async (url) => {
      assert.equal(new URL(url).origin, origin);
      const response = await page.goto(url, { waitUntil: "domcontentloaded" });
      assert.equal(response.status(), 200);
      assert.equal(page.url(), url);
      assert.ok((await page.title()).length > 0);
    };
    const screen = async (name) => {
      assert.ok(await page.locator("h1").isVisible());
      await page.screenshot({
        path: join(screenshots, name + ".png"),
        fullPage: true,
        mask: [
          page.locator("#target:visible"),
          page.locator("#snapshot:visible"),
          page.locator("#code:visible"),
          page.locator("#proof:visible"),
          page.locator("#reference:visible"),
        ],
      });
    };
    const message = async (text) => page.locator("#status").filter({ hasText: text }).waitFor();
    phase = "registration";
    await go(registration.owner_url);
    assert.equal(credentials().length, 0);
    await screen("register");
    await page.locator("#code").fill(signedCode);
    await page.locator("#go").click();
    await message("设备已登记");
    assert.equal(await page.locator("#code").inputValue(), "");
    const original = credentials();
    assert.equal(original.length, 1);
    assert.equal((await device()).credential_count, 1);
    console.log("PASS Chrome WebAuthn registration and original desktop credential readback");
    phase = "backup";
    const backup = await device("backup");
    assert.equal(backup.owner_url, origin + "/merchant/trusted/backup");
    await go(backup.owner_url);
    await presence(first, false);
    const second = await add();
    await page.locator("#prepare").click();
    await message("新凭据尚未获准审批");
    assert.equal(credentials().length, 1);
    await screen("staged");
    await presence(second, false);
    await presence(first, true);
    await page.locator("#confirm").click();
    await message("备用凭据已登记");
    assert.equal((await device()).credential_count, 2);
    const paired = credentials();
    assert.equal(paired.length, 2);
    assert.ok(
      paired.some(
        (row) =>
          row.credential_id === original[0].credential_id &&
          row.sign_count > original[0].sign_count,
      ),
    );
    assert.equal(decisions, 0);
    await screen("backup");
    console.log("PASS backup required the original credential, no business decision submitted");
    phase = "draft";
    const session = await local(base + "/merchant/api/session", {
      headers: { cookie: ownerCookie },
    });
    const response = await local(base + "/merchant/api/v1/broadcasts/drafts", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        origin,
        "content-type": "application/json",
        "x-csrf-token": (await session.json()).csrf_token,
      },
      body: JSON.stringify({
        action: "publish",
        broadcast: {
          kind: "service_notice",
          title: "演练通知",
          body: "只做本地拒绝测试",
          audience: "public",
        },
      }),
    });
    assert.equal(response.status, 201);
    const id = (await response.json()).candidate.candidate_id;
    const activity = (action) => desktop(["approval"], { candidate_id: id, action });
    const review = await activity("review_broadcast_publish_rejection");
    assert.equal(review.status, "awaiting_owner");
    assert.equal(new URL(review.owner_url).searchParams.get("owner_reject"), id);
    const decisionRows = () =>
      read(
        "select decision,operation_id from workbench_approval_decisions where candidate_id=?",
        id,
      );
    phase = "review";
    await go(review.owner_url);
    await message("尚未提交决定");
    assert.equal(decisionRows().length, 0);
    await page.locator("#go").click();
    await page.waitForURL((url) => url.pathname === "/merchant/trusted/confirm");
    await page.locator("#go:enabled").waitFor();
    assert.match(await page.locator("#snapshot").innerText(), /只做本地拒绝测试/);
    assert.equal(decisionRows().length, 0);
    await screen("review");
    phase = "decision";
    await presence(first, false);
    await presence(second, true);
    await page.locator("#go").click();
    await message("签名已提交");
    await screen("decision");
    assert.equal(decisions, 1);
    assert.equal(errors, 0);
    let result;
    for (let n = 0; n < 15; n++) {
      result = await activity("status");
      if (result.candidate_status === "rejected" && result.operation_status === "succeeded") break;
      await delay(200);
    }
    assert.equal(result.candidate_status, "rejected");
    assert.equal(result.operation_status, "succeeded");
    const prior = decisionRows();
    assert.equal(prior.length, 1);
    assert.equal(prior[0].decision, "reject");
    const both = credentials();
    assert.equal(both.length, 2);
    const spare = paired.find((row) => row.credential_id !== original[0].credential_id);
    assert.ok(spare);
    assert.ok(
      both.some(
        (row) => row.credential_id === spare.credential_id && row.sign_count > spare.sign_count,
      ),
    );
    assert.equal(
      both.find((row) => row.credential_id === original[0].credential_id).sign_count,
      paired.find((row) => row.credential_id === original[0].credential_id).sign_count,
    );
    await stop();
    await start();
    await assertConversationEntry(ownerCookie);
    assert.equal((await device()).credential_count, 2);
    assert.deepEqual(await activity("status"), result);
    assert.deepEqual(credentials(), both);
    assert.deepEqual(decisionRows(), prior);
    console.log(
      "PASS backup signed exactly one rejection; original desktop, devices and receipt survived restart",
    );
    phase = "recovery";
    const entry = await device("recover");
    assert.equal(entry.owner_url, origin + "/merchant/trusted/recover");
    assert.equal(entry.recovery_started, false);
    for (const authenticatorId of [first, second])
      await protocol.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    await add();
    await go(entry.owner_url);
    await message("尚未替换任何凭据");
    await page.locator("#begin").click();
    await message("独立核验前新凭据不能审批");
    assert.match(await page.locator("#impact").innerText(), /将停用 2 份/);
    const reference = await page.locator("#reference").innerText();
    assert.match(reference, /^recover_[a-f0-9]{64}$/);
    assert.deepEqual(credentials(), both);
    assert.equal(await page.locator("#finish").isDisabled(), true);
    await screen("recovery-pending");
    const recoveryCode = randomBytes(32).toString("base64url");
    deliver({
      ...grant,
      purpose: "kiwi.owner-device-recovery.v1",
      request_ref: reference,
      code_sha256: createHash("sha256").update(recoveryCode).digest("hex"),
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 240000).toISOString(),
    });
    await page.locator("#proof").fill(recoveryCode);
    assert.equal(await page.locator("#finish").isDisabled(), true);
    await page.locator("#consent").check();
    await page.locator("#finish").click();
    await message("这次恢复已完成，停用了 2 份原凭据");
    assert.equal(await page.locator("#proof").inputValue(), "");
    assert.equal(recoverySubmits, 1);
    assert.equal(receiptReads, 1);
    assert.equal(decisions, 1);
    assert.equal(errors, 0);
    await screen("recovered");
    const latest = credentials();
    assert.equal(latest.length, 1);
    assert.ok(!both.some((row) => row.credential_id === latest[0].credential_id));
    assert.equal(
      read(
        "select count(*) as n from workbench_webauthn_credentials where revoked_at is not null",
      )[0].n,
      2,
    );
    assert.deepEqual(decisionRows(), prior);
    await stop();
    await start();
    const recovered = await device();
    assert.equal(recovered.credential_count, 1);
    assert.ok(Date.parse(recovered.last_recovery_at) > 0);
    assert.deepEqual(credentials(), latest);
    assert.deepEqual(await activity("status"), result);
    assert.deepEqual(decisionRows(), prior);
    console.log(
      "PASS recovered with a third virtual credential; lost response read back once, both old credentials retired",
    );
    return {
      browser: browser.version(),
      virtual_authenticators: 3,
      recovery_submits: recoverySubmits,
      recovery_receipt_reads: receiptReads,
      retired: 2,
      active: 1,
      original_confirmed_backup: true,
      approval_decisions: 1,
      decision: "reject",
      after_restart: true,
      errors,
      local_requests: calls,
    };
  } catch (error) {
    console.error("Virtual browser stopped", phase, error.name, calls, errors);
    throw error;
  } finally {
    await browser.close();
  }
}
