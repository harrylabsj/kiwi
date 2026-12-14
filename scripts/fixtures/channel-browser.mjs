// Temporary legacy store only. No live QR, external service, payments, model
// calls or messages. Browser requests go to this fixture's loopback Runtime.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function verifyChannelBrowser({
  origin,
  cookie,
  request,
  draft,
  ownerLink,
  collectionLink,
  setPairing,
  wrongHeld,
  unchangedCollection,
}) {
  assert.equal(origin, "https://migration-fixture.app.workbuddy.host");
  assert.equal(ownerLink.owner_url, origin + "/merchant/trusted/weixin");
  assert.equal(collectionLink.owner_url, origin + "/merchant/trusted/collection");
  const weixin = "/merchant/api/v1/channels/weixin";
  const collection = "/merchant/api/v1/collection/alipay";
  const get = new Set([
    "/merchant/api/session",
    "/merchant/trusted/weixin",
    "/merchant/trusted/collection",
    weixin,
    weixin + "/followup-preference",
    weixin + "/reply-drafts",
    weixin + "/reply-drafts/" + draft.id,
    collection,
    collection + "/approvals",
    "/merchant/api/v1/automation/rules",
    "/merchant/api/v1/automation/artifacts",
  ]);
  const post = new Set([weixin + "/reconnect", weixin + "/poll"]);
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  const screens = mkdtempSync(join(tmpdir(), "kiwi-channel-test-"));
  console.log("CHANNEL TEST SCREENS", screens);
  let stage = "start",
    lost = 0,
    errors = 0,
    attempts = 0,
    polls = 0,
    reads = 0;
  const responses = [];
  try {
    const context = await browser.newContext({
      offline: true,
      serviceWorkers: "block",
      locale: "zh-CN",
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", () => {
      errors++;
      console.error("Channel page exception", stage);
    });
    await context.route("**/*", async (route) => {
      const req = route.request(),
        url = new URL(req.url());
      try {
        assert.equal(url.origin, origin);
        assert.equal(url.search, "");
        const method = req.method();
        assert.ok(
          method === "GET" ? get.has(url.pathname) : method === "POST" && post.has(url.pathname),
        );
        const headers = { cookie };
        if (method === "POST") {
          assert.equal(req.headers().origin, origin);
          for (const name of ["content-type", "origin", "x-csrf-token"])
            headers[name] = req.headers()[name];
          if (url.pathname.endsWith("/reconnect")) attempts++;
          else polls++;
        }
        if (url.pathname === weixin) reads++;
        const reply = await request(url.pathname, {
          method,
          headers,
          body: req.postData() ?? undefined,
        });
        const out = {};
        for (const name of [
          "content-type",
          "cache-control",
          "content-security-policy",
          "referrer-policy",
          "x-frame-options",
        ]) {
          if (reply.headers.has(name)) out[name] = reply.headers.get(name);
        }
        const bytes = Buffer.from(await reply.arrayBuffer());
        if (url.pathname === weixin + "/poll") {
          responses.push(reply.status);
          if (reply.status === 200 && JSON.parse(bytes).status === "confirmed") {
            assert.equal(++lost, 1);
            return route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
          }
        }
        await route.fulfill({ status: reply.status, headers: out, body: bytes });
      } catch {
        errors++;
        console.error("Unexpected channel request", stage, req.method());
        await route.abort().catch(() => {});
      }
    });
    const shot = async (name) => {
      await page.screenshot({
        path: join(screens, name + ".png"),
        fullPage: true,
        maskColor: "#d9e3dc",
        mask: [
          page.locator("#who:visible"),
          page.locator("#weixin-qr:visible"),
          page.locator("#weixin-preview-text:visible"),
          page.locator("#weixin-draft-editor:visible"),
          page.locator("#alipay-form input:visible"),
        ],
      });
    };
    const open = async (target, title) => {
      const response = await page.goto(target, { waitUntil: "domcontentloaded" });
      assert.equal(response.status(), 200);
      assert.equal(page.url(), target);
      assert.ok((await page.title()).includes(title));
      assert.equal(await page.locator('a[href^="/merchant/"]').count(), 0);
    };
    const draftRead = async () => {
      await page.locator("#weixin-draft-list button").first().click();
      await page.locator("#weixin-draft-body").waitFor();
      assert.ok((await page.locator("#weixin-draft-body").inputValue()) === draft.body);
    };
    stage = "collection";
    await open(collectionLink.owner_url, "支付宝收款设置");
    await page.locator("#alipay-disable").waitFor();
    assert.equal(await page.locator("#alipay-account").inputValue(), "");
    assert.equal(await page.locator("#alipay-recipient").inputValue(), "");
    await shot("collection");
    await unchangedCollection();
    stage = "expired";
    await open(ownerLink.owner_url, "店主微信");
    const reconnect = page.locator("#weixin-reconnect");
    await reconnect.waitFor();
    await draftRead();
    await shot("expired");
    stage = "wrong";
    setPairing("wrong");
    await reconnect.click();
    await page.locator("#weixin-qr").waitFor();
    await reconnect.waitFor();
    assert.deepEqual(responses, [409]);
    wrongHeld();
    await shot("wrong");
    console.log("PASS wrong account refused in browser, old cursor, binding and draft retained");
    stage = "same";
    setPairing("same");
    await reconnect.click();
    await page.locator("#weixin-code").fill("321654");
    const oldReads = reads;
    await page.locator("#weixin-submit-code").click();
    await page
      .locator("#weixin-panel [role=status]")
      .filter({ hasText: "微信连接：已连接" })
      .waitFor();
    assert.ok(reads > oldReads);
    await draftRead();
    await shot("restored");
    assert.equal(await page.locator("#weixin-qr").count(), 0);
    assert.equal(await page.locator("#bar.err").count(), 0);
    assert.equal(errors, 0);
    assert.equal(attempts, 2);
    assert.equal(lost, 1);
    assert.deepEqual(responses, [409, 200, 200]);
    await unchangedCollection();
    return {
      browser: browser.version(),
      attempts,
      polls,
      confirmed_replies_lost: lost,
      readback: true,
      draft_retained: true,
      collection_untouched: true,
      unexpected_requests_or_script_errors: errors,
    };
  } catch (error) {
    console.error("Channel verification stopped", stage, error.name, {
      errors,
      attempts,
      polls,
      lost,
      reads,
      responses,
    });
    throw error;
  } finally {
    await browser.close();
  }
}
