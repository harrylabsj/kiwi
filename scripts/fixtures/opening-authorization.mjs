// Local integration, no real browser, merchant, hosting service or credentials.
import assert from "node:assert/strict";
import { browserEntry } from "./owner-browser.mjs";
import { execFile, spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export async function verifyOpeningAuthorization({
  root,
  verifyAnswer,
  opening,
  sendOpening,
  local,
  oauth,
  actor,
  workbook,
  cli,
}) {
  const adapter =
    cli ?? fileURLToPath(new URL("../../dist/workbuddy-adapter/cli.js", import.meta.url));
  const args = [
    "--import",
    fileURLToPath(new URL("./opening-transport.mjs", import.meta.url)),
    adapter,
  ];
  const dir = join(root, "first-desktop");
  const env = {
    PATH: process.env.PATH,
    KIWI_WORKBUDDY_ADAPTER_DIR: dir,
    KIWI_FIXTURE_TARGET: local,
  };
  const run = async (...command) => {
    const { stdout } = await promisify(execFile)(process.execPath, [...args, ...command], {
      env,
      timeout: 60000,
    });
    assert.doesNotMatch(stdout, /isolated-share-access|refresh_token|access_token/);
    return JSON.parse(stdout);
  };
  const handoff = { opening, share_link: opening.origin + "/?sharecode=isolated-share-access" };
  async function launch(payload, feature = ["manage"]) {
    const child = spawn(
      process.execPath,
      [...args, ...(payload ? ["finish-opening"] : ["authorize", ...feature])],
      {
        env: { ...env, KIWI_OPENING_LINK_FD: "3" },
        stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
        timeout: 60000,
      },
    );
    const closed = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    if(payload?.opening===opening){
      await sendOpening(child,payload.excel_selection);
    }else{
      // Only negative tests intentionally hand a different installation to the adapter.
      child.stdio[3].end(payload ? JSON.stringify(payload) : undefined);
    }
    const next = async () => {
      const { value, done } = await lines.next();
      assert.equal(done, false, "No handoff response");
      assert.doesNotMatch(
        value,
        /authorization_url|127\.0\.0\.1|isolated-share-access|refresh_token|access_token|code_verifier|app.workbuddy.host/,
      );
      return JSON.parse(value);
    };
    return { child, closed, next };
  }
  const offline = await run("check-excel", "--file", workbook);
  assert.equal(offline.status, "checked");
  assert.equal(offline.uploaded, false);
  assert.equal(offline.ignored_columns, 1);
  assert.equal(offline.rows[0].row, 2);
  assert.ok(!JSON.stringify(offline).includes("22.85"));
  assert.equal(existsSync(dir), false);
  console.log("PASS offline workbook check before setup, no credentials or values in receipt");
  const declined = await run("prepare-opening-excel", "--file", workbook);
  const declinedLaunch = await launch({ ...handoff, excel_selection: declined.selection });
  try {
    const entry = await browserEntry(declinedLaunch.child,await declinedLaunch.next());
    const redirect = await fetch(entry, { redirect: "manual" });
    const auth = new URL(redirect.headers.get("location"));
    const ownerSession = { principal_id: actor, merchant_id: opening.runtime_owner, role: "owner" };
    const form = oauth.authorize(Object.fromEntries(auth.searchParams), ownerSession);
    const csrf = /name="csrf" value="([^"]+)"/.exec(form.html)?.[1];
    assert.ok(csrf);
    const denied = oauth.authorizeSubmit({ csrf, decision: "deny" }, ownerSession);
    // A valid first-install decision renders a receipt even when access was denied.
    const callback = new URL(denied.headers.location);
    assert.equal(callback.origin, new URL(entry).origin);
    assert.equal(callback.searchParams.get("error"), "access_denied");
    assert.equal(callback.searchParams.has("code"), false);
    const response = await fetch(callback, { redirect: "error" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    const receipt = await response.text();
    assert.match(receipt, /本次未授权连接店铺/);
    assert.match(receipt, /不会通过这次请求上传首批商品/);
    assert.match(receipt, /拒绝连接不会撤回开店申请/);
    assert.deepEqual(await declinedLaunch.next(), { status: "blocked", code: "AUTHORIZATION_DENIED" });
    assert.equal(await declinedLaunch.closed, 2);
    assert.equal(existsSync(join(dir, "binding.json")), false);
    assert.equal(existsSync(join(dir, "token.enc")), false);
    assert.equal(existsSync(join(dir, "first-excel.enc")), false);
  } finally {
    if (declinedLaunch.child.exitCode === null) declinedLaunch.child.kill();
  }
  console.log("PASS rejecting opening discards the selected workbook and creates no desktop grant");
  const selected = await run("prepare-opening-excel", "--file", workbook);
  assert.notEqual(selected.selection, declined.selection);
  assert.equal(selected.status, "awaiting_opening");
  assert.equal(selected.uploaded, false);
  assert.equal(
    (await run("prepare-opening-excel", "--file", workbook)).selection,
    selected.selection,
  );
  assert.ok(!JSON.stringify(selected).includes(workbook));
  assert.ok(!readFileSync(join(dir, "first-excel.enc"), "utf8").includes(workbook));
  const combined = { ...handoff, excel_selection: selected.selection };
  const session = await launch(combined);
  try {
    const ticket = await session.next();
    assert.equal(ticket.status, "awaiting_owner");
    const entry = new URL(await browserEntry(session.child,ticket));
    assert.equal(entry.hostname, "127.0.0.1");
    assert.equal((await fetch(entry.origin + "/")).status, 404);
    const redirect = await fetch(entry, { redirect: "manual" });
    assert.equal(redirect.status, 303);
    const auth = new URL(redirect.headers.get("location"));
    assert.equal(auth.origin, opening.origin);
    assert.ok(!auth.href.includes(selected.selection));
    assert.equal(auth.pathname, "/oauth/authorize");
    assert.equal(auth.searchParams.has("sharecode"), false);
    assert.equal(auth.searchParams.get("scope"), "merchant:read merchant:excel-publish");
    assert.equal(auth.searchParams.get("redirect_uri"), entry.origin + "/oauth/callback");
    assert.equal((await fetch(entry, { redirect: "manual" })).status, 404);
    const query = Object.fromEntries(auth.searchParams);
    const ownerSession = { principal_id: actor, merchant_id: opening.runtime_owner, role: "owner" };
    assert.equal(oauth.authorize(query, undefined).status, 303);
    assert.equal(oauth.authorize(query, { ...ownerSession, merchant_id: "wrong" }).status, 403);
    assert.equal(
      new URL(
        oauth.authorize(query, { ...ownerSession, role: "viewer" }).headers.location,
      ).searchParams.get("error"),
      "invalid_scope",
    );
    const consent = oauth.authorize(query, ownerSession);
    assert.equal(consent.status, 200);
    assert.match(consent.html,/同意授权并上架/);
    assert.doesNotMatch(consent.html,/不会立即上传文件|xsel_|临时商品.xlsx/);
    const csrf = /name="csrf" value="([^"]+)"/.exec(consent.html)?.[1];
    assert.ok(csrf);
    assert.equal(existsSync(join(dir, "binding.json")), false);
    const approved = oauth.authorizeSubmit({ csrf, decision: "approve" }, ownerSession);
    const back = new URL(approved.headers.location);
    assert.equal(back.origin, entry.origin);
    assert.equal((await fetch(back)).status, 200);
    const completed = await session.next();
    assert.equal(completed.status, "connected");
    const published = completed.publication;
    assert.equal(published.status, "succeeded");
    assert.equal(published.replay, false);
    assert.equal(published.published, 1);
    assert.ok(!JSON.stringify(completed).includes(workbook));
    assert.equal(await session.closed, 0);
    const binding = readFileSync(join(dir, "binding.json"), "utf8");
    assert.doesNotMatch(binding, /isolated-share-access|access_token|refresh_token|code_verifier/);
    assert.ok(!readFileSync(join(dir, "token.enc"), "utf8").includes("isolated-share-access"));
    const replay = await launch(handoff);
    assert.equal((await replay.next()).status, "ready_for_excel");
    assert.equal(await replay.closed, 0);
    const changed = await launch({ ...handoff, opening: { ...opening, app_id: "different" } });
    assert.equal((await changed.next()).code, "EXISTING_STORE");
    assert.equal(await changed.closed, 2);
    assert.equal(readFileSync(join(dir, "binding.json"), "utf8"), binding);
    assert.equal((await run("store")).local_products, 1);
    const runtime = await run("runtime");
    assert.deepEqual(runtime, {
      status: "verified",
      runtime_version: "9.1.0",
      managed_upgrade_available: true,
      service_state: "OPERATING",
      card_verified: true,
      local_products: 1,
      active_products: 1,
    });
    const upgrade = await run("runtime", "upgrade");
    assert.deepEqual(upgrade, {
      ...runtime,
      status: "awaiting_owner",
      owner_url: opening.origin + "/merchant/trusted/upgrade",
    });
    assert.deepEqual(await run("runtime"), runtime);
    console.log(
      "PASS desktop reads the verified original version and returns a fixed owner-only upgrade page without applying",
    );
    const replayBatch = await launch(combined);
    assert.deepEqual((await replayBatch.next()).publication, { ...published, local_replay: true });
    assert.equal(await replayBatch.closed, 0);
    const restarted = await run("resume-opening-excel", selected.selection);
    assert.deepEqual(restarted, { ...published, local_replay: true });
    console.log(
      "PASS selected local workbook published automatically after verified OAuth, cached receipt on restart",
    );
    console.log(
      "PASS packaged opening handoff, owner OAuth PKCE, original store reuse and conflicting app rejection",
    );
    for (const decision of ["deny", "approve"]) {
      const additional = await launch();
      try {
        const next = await additional.next();
        assert.equal(next.status, "awaiting_owner");
        const link = new URL(await browserEntry(additional.child,next));
        const redirected = await fetch(link, { redirect: "manual" });
        const request = new URL(redirected.headers.get("location"));
        assert.equal(request.origin, opening.origin);
        assert.equal(request.searchParams.has("sharecode"), false);
        assert.equal(
          request.searchParams.get("scope"),
          "merchant:read merchant:excel-publish merchant:activity-read merchant:activity-manage",
        );
        const form = oauth.authorize(Object.fromEntries(request.searchParams), ownerSession);
        const csrf = /name="csrf" value="([^"]+)"/.exec(form.html)?.[1];
        assert.ok(csrf);
        const response = oauth.authorizeSubmit({ csrf, decision }, ownerSession);
        const callback = new URL(response.headers.location);
        assert.equal(callback.origin, link.origin);
        assert.equal((await fetch(callback)).status, decision === "approve" ? 200 : 400);
        const result = await additional.next();
        assert.equal(await additional.closed, decision === "approve" ? 0 : 2);
        if (decision === "deny") {
          assert.equal(result.code, "AUTHORIZATION_DENIED");
          assert.equal(readFileSync(join(dir, "binding.json"), "utf8"), binding);
        } else {
          assert.deepEqual(result, {
            status: "authorized",
            added: ["merchant:activity-read", "merchant:activity-manage"],
          });
          assert.equal(
            JSON.parse(readFileSync(join(dir, "binding.json"), "utf8")).openingId,
            JSON.parse(binding).openingId,
          );
        }
        assert.equal((await run("store")).status, "ready_for_excel");
      } finally {
        if (additional.child.exitCode === null) additional.child.kill();
      }
    }
    assert.deepEqual(await run("authorize", "manage"), { status: "authorized", added: [] });
    assert.equal((await run("activity", "plans")).total, 0);
    const grants = [
      "merchant:read",
      "merchant:excel-publish",
      "merchant:activity-read",
      "merchant:activity-manage",
    ];
    for (const [feature, scope] of [
      [["pricing", "8"], "merchant:discount-limit-8"],
      [["pricing", "5"], "merchant:discount-limit-5"],
      [["channels"], "merchant:channels-read"],
      [["terms"], "merchant:quote-terms"],
      [["questions"], "merchant:questions-read"],
      [["replies"], "merchant:questions-manage"],
    ]) {
      const extra = await launch(undefined, feature);
      try {
        const entry = new URL(await browserEntry(extra.child,await extra.next()));
        const request = new URL(
          (await fetch(entry, { redirect: "manual" })).headers.get("location"),
        );
        assert.equal(request.origin, opening.origin);
        if (feature[0] === "pricing" && grants.at(-1).startsWith("merchant:discount-limit-"))
          grants.pop();
        grants.push(scope);
        assert.equal(request.searchParams.get("scope"), grants.join(" "));
        const page = oauth.authorize(Object.fromEntries(request.searchParams), ownerSession);
        const csrf = /name="csrf" value="([^"]+)"/.exec(page.html)?.[1];
        assert.ok(csrf);
        const response = oauth.authorizeSubmit({ csrf, decision: "approve" }, ownerSession);
        const callback = new URL(response.headers.location);
        assert.equal(callback.origin, entry.origin);
        assert.equal((await fetch(callback)).status, 200);
        assert.deepEqual(await extra.next(), { status: "authorized", added: [scope] });
        assert.equal(await extra.closed, 0);
      } finally {
        if (extra.child.exitCode === null) extra.child.kill();
      }
    }
    assert.equal((await run("activity", "plans")).total, 0);
    console.log(
      "PASS explicit owner approval changes a single discount cap without stacking privileges",
    );
    console.log(
      "PASS owner declines then grants plan management for the original shop, retaining Excel permission",
    );
    const command = (input, name = "terms") =>
      new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [...args, name],
          { env, timeout: 30000 },
          (error, stdout) => {
            if (error) return reject(new Error(name + " command failed"));
            try {
              assert.doesNotMatch(
                stdout,
                /isolated-share-access|refresh_token|access_token|private|price_floors|支持单色丝印|neg_isolated/,
              );
              resolve(JSON.parse(stdout));
            } catch (err) {
              reject(err);
            }
          },
        );
        child.stdin.end(JSON.stringify(input));
      });
    for (const [channel, state, path] of [
      ["alipay", "disabled", "collection"],
      ["weixin", "disconnected", "weixin"],
    ]) {
      const link = await command({ action: "manage", channel }, "channels");
      assert.equal(link.status, "awaiting_owner");
      assert.equal(link.owner_url, opening.origin + "/merchant/trusted/" + path);
      assert.deepEqual(await command({ action: "status", channel }, "channels"), {
        status: "verified",
        channel,
        state,
      });
    }
    console.log("PASS owner-only channel links and independently granted state-only reads");
    const ask = (input) => command(input, "questions");
    const incoming = await ask({ action: "list" });
    assert.equal(incoming.items.length, 1);
    const { case_ref, sku, topic, quantity, version } = incoming.items[0];
    const answer = {
      action: "preview",
      decision: "answer",
      case_ref,
      sku,
      topic,
      quantity,
      version,
      answer: "支持单色丝印",
    };
    const pending = await ask(answer);
    assert.equal(pending.status, "preview");
    verifyAnswer("pending");
    const approvedAnswer = { ...answer, action: "apply", review_id: pending.review_id };
    const confirmed = await ask(approvedAnswer);
    assert.equal(confirmed.item.status, "answered");
    assert.equal((await ask(approvedAnswer)).replay, true);
    assert.equal((await ask({ action: "list" })).items.length, 0);
    verifyAnswer("answered");
    const withdrawal = {
      action: "preview",
      decision: "withdraw",
      case_ref,
      sku,
      topic,
      quantity,
      version: confirmed.item.version,
    };
    const review = await ask(withdrawal);
    assert.equal(
      (await ask({ ...withdrawal, action: "apply", review_id: review.review_id })).item.status,
      "closed_without_answer",
    );
    verifyAnswer("closed_without_answer");
    console.log(
      "PASS packaged owner question review, answer, replay, original buyer lookup and withdrawal",
    );
    const terms = (input) => command(input);
    const before = await terms({ action: "read" });
    assert.equal(before.rule.lead_days, null);
    const trial = await terms({ action: "preview", lead_days: 3, ttl_seconds: 1800 });
    assert.equal(trial.can_apply, true);
    assert.equal((await terms({ action: "read" })).version, before.version);
    const apply = { action: "apply", review_id: trial.review_id };
    const applied = await terms(apply);
    assert.equal(applied.status, "applied");
    assert.equal(applied.rule.lead_days, 3);
    assert.equal(applied.rule.online_limit_seconds, 1800);
    assert.equal((await terms(apply)).replay, true);
    console.log(
      "PASS owner-authorized delivery and expiry preview, apply, verified readback and replay",
    );
    assert.equal((await run("store")).local_products, 1);
    const checkedBatches = await run("review-publications");
    assert.equal(checkedBatches.status, "clear");
    assert.equal(checkedBatches.pending_batches, 0);
    assert.equal(checkedBatches.open_previews, 0);
    assert.deepEqual(checkedBatches.examples, []);
    console.log(
      "PASS scoped publication review through the original desktop without a file or repeat write",
    );
    const lookup = await run("excel-receipt", "--file", workbook);
    assert.equal(lookup.operation, published.operation);
    assert.equal(lookup.historical, true);
    assert.deepEqual(lookup.rows, [{ row: 2, status: "succeeded", action: "added" }]);
    assert.equal(lookup.visibility_checked_at, undefined);
    const visible = await run("excel-receipt", "--file", workbook, "--visibility");
    assert.equal(visible.operation, published.operation);
    assert.equal(visible.historical, true);
    assert.deepEqual(visible.rows, published.rows);
    assert.equal(visible.visibility_counts.found, 1);
    assert.ok(!JSON.stringify(lookup).includes(workbook));
    console.log("PASS read-only batch reconciliation after grant changes; no re-upload");
    const retried = await run("publish-excel", "--file", workbook);
    assert.equal(retried.operation, published.operation);
    assert.equal(retried.replay, true);
    return published;
  } finally {
    if (session.child.exitCode === null) session.child.kill();
  }
}
