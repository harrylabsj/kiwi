// This fixture wraps only the existing loopback-only transport. The synthetic
// account must never leave the test process, even on a failed assertion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

export async function verifyWeixinCutover({
  old,
  root,
  data,
  scratch,
  load,
  owner,
  actor,
  origin,
  boot,
  stop,
  pinned,
  mode,
  granted,
  request,
  cookie,
  unchangedCollection,
  checkDesktop,
}) {
  await stop();
  const dir = join(data, "weixin-workbench", createHash("sha256").update(owner).digest("hex"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "credentials.json");
  const sync = join(dir, "sync.json");
  const dbPath = join(dir, "owner-conversation.v1.sqlite");
  const { saveCredentials, saveSyncState, loadSyncState } = await load(old, "weixin/credentials");
  const { createWorkbenchWeixinOwnerOptions } = await load(old, "merchant/weixin-owner-source");
  const { bindingFingerprint, WeixinOwnerConversation } = await load(
    old,
    "merchant/weixin-owner-conversation",
  );
  const { ILINK_DEFAULT_BASE_URL } = await load(root, "weixin/types");
  const account = "fixture-weixin-account";
  const credentials = {
    ilink_user_id: account,
    ilink_bot_id: "fixture-bot",
    bot_token: "fictional-token",
    base_url: ILINK_DEFAULT_BASE_URL,
    saved_at: new Date().toISOString(),
  };
  const key = bindingFingerprint(
    account,
    credentials.ilink_bot_id,
    credentials.bot_token,
    credentials.saved_at,
  );
  saveCredentials(file, credentials);
  const original = readFileSync(file);
  let cursor = "fixture-first";
  saveSyncState(sync, { get_updates_buf: cursor, seen: [] });
  const options = createWorkbenchWeixinOwnerOptions({
    dataDir: data,
    adminDir: data,
    merchantId: owner,
    agentId: actor,
    flag: "1",
    origin,
  });
  const rows = [1, 2, 3].map((n) => ({
    id: "fixture-inquiry-" + n,
    version: "v1",
    receivedAt: Date.now() - n * 100,
  }));
  const legacy = new WeixinOwnerConversation(
    dbPath,
    { ...options, source: { list: () => rows, get: (id) => rows.find((r) => r.id === id) } },
    Date.now,
  );
  let draft;
  try {
    legacy.bind(actor, key);
    const add = async (id, text) => {
      legacy.admit(
        key,
        account,
        [
          {
            message_id: id,
            from_user_id: account,
            account,
            direct_text: true,
            text,
            context_token: "fixture",
          },
        ],
        legacy.consent(key),
      );
      await legacy.prepare(key, new AbortController().signal);
    };
    await add("1", "今天哪三笔询价最该跟？");
    const ref = legacy.status(actor, key).preview.match(/L-[0-9A-F]{8}/)?.[0];
    assert.ok(ref);
    await add("2", "给 " + ref + " 的第二笔起草回复");
    draft = legacy.draft(actor, legacy.listDrafts(actor)[0].id);
  } finally {
    legacy.close();
  }
  const snapshot = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const binding = db.prepare("SELECT * FROM owner_binding").get();
      assert.equal(binding.fingerprint, key);
      assert.equal(binding.principal, actor);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM owner_reply_draft").get().n, 1);
      return binding;
    } finally {
      db.close();
    }
  };
  const binding = snapshot();
  const env = { ...pinned, KIWI_WEIXIN_OWNER_PREVIEW: "1", KIWI_WEIXIN_OWNER_REPLIES: "0" };
  const selected = { ...env, KIWI_WORKBUDDY_CHAT_PILOT_WEIXIN_EPOCH: binding.epoch };
  const local = globalThis.fetch;
  let polls = 0,
    unexpected = 0,
    fail = false,
    busy = false;
  const pollPath = ILINK_DEFAULT_BASE_URL + "/ilink/bot/getupdates";
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== ILINK_DEFAULT_BASE_URL) return local(input, init);
    if (
      url.href !== pollPath ||
      init?.method !== "POST" ||
      init.headers.Authorization !== "Bearer " + credentials.bot_token ||
      JSON.parse(init.body).get_updates_buf !== cursor
    ) {
      unexpected++;
      throw Error("Unexpected simulated channel call");
    }
    polls++;
    if (fail) {
      fail = false;
      return new Response(null, { status: 401 });
    }
    const msgs = busy ? [{
      from_user_id: account, to_user_id: credentials.ilink_bot_id, message_id: "3",
      message_type: 1, context_token: "fixture-context",
      item_list: [{ type: 1, text_item: { text: "你好" } }],
    }] : [];
    busy = false;
    cursor = "fixture-next-" + polls;
    return Response.json({ ret: 0, msgs, get_updates_buf: cursor });
  };
  const endpoint = "/merchant/api/v1/channels/weixin";
  const assertConnected = async () => {
    let result;
    for (let i = 0; i < 50; i++) {
      const res = await request(endpoint, { headers: { cookie } });
      assert.equal(res.status, 200);
      result = await res.json();
      if (result.status !== "checking") break;
      await sleep(10);
    }
    assert.equal(result.status, "connected");
    assert.equal(result.conversation.authorized, true);
    assert.equal(result.conversation.delivery, "workbench_only");
    assert.deepEqual(snapshot(), binding);
    assert.ok(original.equals(readFileSync(file)));
    assert.equal(loadSyncState(sync).get_updates_buf, cursor);
    const path = endpoint + "/reply-drafts/" + draft.id;
    assert.equal((await request(path)).status, 401);
    const reply = await request(path, { headers: { cookie } });
    assert.equal(reply.status, 200);
    const item = await reply.json();
    assert.equal(item.body, draft.body);
    assert.equal(item.version, draft.version);
    assert.equal(unexpected, 0);
    await unchangedCollection();
  };
  const phase = async (settings, expected) => {
    await boot(root, settings);
    const status = await mode(granted);
    assert.equal(status.pilot_status, expected);
    const live = expected === "enabled";
    assert.equal(status.entry_mode, live ? "conversation" : "legacy");
    assert.match(
      await (await request("/merchant/")).text(),
      live ? /请回到 WorkBuddy/ : /商家工作台/,
    );
    if (live) {
      const oldPage = await request("/merchant/weixin");
      assert.equal(oldPage.status, 200);
      const text = await oldPage.text();
      assert.match(text, /请回到 WorkBuddy/);
      assert.doesNotMatch(text, /工作台|<script|<form|weixin_draft/);
      assert.equal((await request("/merchant/trusted/weixin")).status, 200);
    }
    await assertConnected();
  };
  const prove = async () => {
    assert.deepEqual(await checkDesktop(), {
      status: "verified",
      entry_mode: "legacy",
      products_checked: 2,
      excel_authorized: true,
      collection_checked: true,
      weixin_checked: true,
    });
    const saved = readFileSync(join(data, "workbuddy-migration-check.json"), "utf8");
    for (const raw of [
      binding.epoch,
      key,
      account,
      cursor,
      draft.id,
      credentials.bot_token,
      granted,
    ])
      assert.equal(saved.includes(raw), false);
  };
  try {
    await phase(env, "protected_channel_in_use");
    await phase(
      {
        ...selected,
        KIWI_WORKBUDDY_CHAT_PILOT_WEIXIN_EPOCH: "00000000-0000-4000-8000-000000000000",
      },
      "protected_channel_in_use",
    );
    await phase(selected, "desktop_read_required");
    await prove();
    await stop();
    fail = true;
    await phase(selected, "protected_channel_in_use");
    assert.equal(fail, false);
    await prove();
    await stop();
    busy = true;
    await phase(selected, "protected_channel_in_use");
    assert.equal(busy, false);
    const history = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(history.prepare("SELECT COUNT(*) n FROM owner_turn").get().n, 3);
      assert.equal(history.prepare("SELECT state FROM owner_turn ORDER BY seq DESC LIMIT 1").get().state, "previewed");
    } finally { history.close(); }
    await prove();
    await phase(selected, "enabled");
    await phase(selected, "enabled");
    await phase(env, "protected_channel_in_use");
    await phase(selected, "desktop_read_required");
    await boot(old, env);
    assert.match(await (await request("/merchant/")).text(), /商家工作台/);
    // The old server has no pilot fields. Check the actual original owner endpoint again.
    const res = await request(endpoint + "/reply-drafts/" + draft.id, { headers: { cookie } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).body, draft.body);
    assert.deepEqual(snapshot(), binding);
    assert.equal(unexpected, 0);
    assert.ok(polls >= 10);
    assert.ok(original.equals(readFileSync(file)));
    assert.equal(loadSyncState(sync).get_updates_buf, cursor);
  } finally {
    await stop();
    globalThis.fetch = local;
  }
  // Keep this fixture outside the following independent scenarios.
  renameSync(dir, join(scratch, "completed-weixin-fixture"));
  return {
    simultaneous_collection: true,
    original_owner: true,
    old_draft_readback: true,
    wrong_epoch_held: true,
    failed_poll_held: true,
    busy_poll_held: true,
    incoming_previewed_once: true,
    desktop_grant_verified: true,
    cutover: true,
    restart: true,
    rollback: true,
    original_version_readback: true,
    cursor_continuity: true,
    fresh_desktop_check_after_rollback: true,
    simulated_polls: polls,
    unexpected_requests: unexpected,
  };
}
