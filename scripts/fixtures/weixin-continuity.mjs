// Isolated channel continuity check. Never scans, opens a network client or enables delivery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

export async function seedWeixinHistory({ old, dataDir, merchantId, principal, load }) {
  const dir = join(dataDir, "weixin-workbench", createHash("sha256").update(merchantId).digest("hex"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const credentialsFile = join(dir, "credentials.json");
  const syncFile = join(dir, "sync.json");
  const database = join(dir, "owner-conversation.v1.sqlite");
  const owner = { principalId: principal, sessionId: "fixture", generation: 1, current: () => true };
  const account = "fixture-paired";
  const now = Date.now();
  const credentials = { ilink_user_id: account, ilink_bot_id: "fixture", bot_token: "dummy",
    base_url: "https://disabled.invalid", saved_at: new Date(now).toISOString() };
  const { saveCredentials, saveSyncState, loadSyncState } = await load(old, "weixin/credentials");
  saveCredentials(credentialsFile, credentials);
  const original = readFileSync(credentialsFile);
  saveSyncState(syncFile, { get_updates_buf: "before", seen: [] });
  const rows = [1, 2, 3].map(n => ({ id: "fixture-" + n, version: "v1", receivedAt: now - n * 100 }));
  const settings = {
    enabled: true, replyToOwner: false, workbenchOrigin: "https://fixture.invalid",
    ownerRevision: id => id === principal ? "fixture-revision" : undefined,
    source: { list: () => rows, get: id => rows.find(item => item.id === id) },
  };
  const { bindingFingerprint, WeixinOwnerConversation } = await load(old, "merchant/weixin-owner-conversation");
  const key = bindingFingerprint(account, credentials.ilink_bot_id, credentials.bot_token, credentials.saved_at);
  const msg = (message_id, text) => ({ message_id, text, account, from_user_id: account,
    direct_text: true, context_token: "fixture" });
  const legacy = new WeixinOwnerConversation(database, settings, () => now);
  let draft, preview, repeated;
  try {
    legacy.bind(principal, key);
    const signal = new AbortController().signal;
    legacy.admit(key, account, [msg("1", "今天哪三笔询价最该跟？")], legacy.consent(key));
    await legacy.prepare(key, signal);
    const ref = legacy.status(principal, key).preview.match(/L-[0-9A-F]{8}/)?.[0];
    assert.ok(ref);
    repeated = msg("2", "给 " + ref + " 的第二笔起草回复");
    legacy.admit(key, account, [repeated], legacy.consent(key));
    await legacy.prepare(key, signal);
    preview = legacy.status(principal, key).preview;
    assert.match(preview, /weixin_draft=/);
    const [item] = legacy.listDrafts(principal);
    draft = legacy.draft(principal, item.id);
    assert.equal(draft.version, 1);
  } finally { legacy.close(); }
  return { owner, credentialsFile, original, syncFile, database, settings, now, loadSyncState,
    key, draft, preview, repeated };
}

export async function verifyWeixinContinuity({ old, root, scratch, load }) {
  const dataDir = join(scratch, "offline-weixin");
  const merchantId = "fixture-merchant", principal = "fixture-owner";
  const sample = await seedWeixinHistory({ old, dataDir, merchantId, principal, load });
  const { owner, credentialsFile, original, syncFile, database, settings, now, loadSyncState,
    preview, repeated } = sample;
  let { draft } = sample;
  let sends = 0;
  let expected = "before";
  for (const [from, next] of [[root, "upgraded"], [root, "restarted"], [old, "rollback"]]) {
    const { MerchantWeixinChannel } = await load(from, "merchant/weixin-channel");
    const polled = [];
    const channel = new MerchantWeixinChannel({
      dataDir, merchantId, now: () => now,
      conversation: { ...settings, conversationEntry: () => from === root },
      client: () => ({
        async getUpdates(cursor) {
          polled.push(cursor);
          return { messages: [repeated, { ...repeated, message_id: "3", from_user_id: "other" }],
            next_sync_buf: next, longpoll_timeout_ms: 35000 };
        },
        async sendMessage() { sends++; throw Error("Unexpected outbound message"); },
      }),
    });
    try {
      channel.restore();
      for (let n = 0; n < 100 && channel.status().status === "checking"; n++) await sleep(5);
      assert.equal(channel.status().status, "connected");
      assert.deepEqual(polled, [expected]);
      const state = channel.status(principal).conversation;
      assert.equal(state.authorized, true);
      assert.equal(state.delivery, "workbench_only");
      if (from === old) assert.equal(state.preview, preview);
      else {
        assert.match(state.preview, /WorkBuddy.*查看店主微信草稿/);
        assert.doesNotMatch(state.preview, /工作台|merchant|weixin_draft/);
        assert.ok(!state.preview.includes(draft.id) && !state.preview.includes(draft.body));
      }
      assert.throws(() => channel.replyDrafts({ ...owner, principalId: "foreign" }), { code: "forbidden" });
      assert.throws(() => channel.replyDraft({ ...owner, current: () => false }, draft.id), { code: "forbidden" });
      assert.equal(channel.replyDrafts(owner).length, 1);
      const current = channel.replyDraft(owner, draft.id);
      assert.equal(current.version, draft.version);
      assert.equal(current.body, draft.body);
      assert.equal(current.inquiry, draft.inquiry);
      assert.equal(current.current, true);
      if (next === "upgraded") {
        draft = channel.replyDraft(owner, draft.id, { version: 1, body: "这笔需求正在核对中。" });
        assert.equal(draft.version, 2);
      } else {
        assert.throws(() => channel.replyDraft(owner, draft.id, { version: 1, body: "旧版" }), { code: "conflict" });
      }
    } finally { await channel.close(); }
    assert.ok(original.equals(readFileSync(credentialsFile)));
    assert.equal(loadSyncState(syncFile).get_updates_buf, next);
    expected = next;
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) n FROM owner_turn").get().n, 2);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM owner_reply_draft").get().n, 1);
    } finally { db.close(); }
  }
  assert.equal(sends, 0);
  return { simulated_channel: true, binding_preserved: true, preview_only: true, cursor_preserved: true,
    duplicate_ignored: true, foreign_owner_denied: true, stale_edit_rejected: true,
    rollback_original_preview: true, rollback_draft_version: draft.version, turns: 2, drafts: 1, sends };
}
