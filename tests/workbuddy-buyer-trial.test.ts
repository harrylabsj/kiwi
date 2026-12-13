import { DatabaseSync } from "node:sqlite";
import { describe, it, expect, vi } from "vitest";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { MerchantOAuthVerifier } from "../src/auth/merchant-authorization.js";
import { TRIAL_SCOPE } from "../src/auth/merchant-scopes.js";
import { createBuyerTrial } from "../src/cloud/buyer-trial.js";
import type { BuyerCheck } from "../src/cloud/listing-buyer-check.js";
import { TRIAL_READ, TRIAL_SEND, validTrial } from "../src/mcp/buyer-trial-input.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import { READ_AUDIT_TOOLS, readAuditObjectId } from "../src/mcp/read-audit.js";
import { runBuyerTrial } from "../src/workbuddy-adapter/buyer-trial.js";

const read = { action: "check" as const, sku: "A" };
const send = (review_id: string) => ({ action: "send" as const, sku: read.sku, review_id });
const scope = ["merchant:read", TRIAL_SCOPE];
const store = "fixture";
const owner = "owner";
function fixture() {
  let active = true,
    revision = "listing-v1",
    clock = Date.now(),
    count = 0;
  let during = () => {};
  let history: BuyerCheck | undefined;
  const resolve = vi.fn(async (sku: string) => ({
    revision,
    check: async (permit?: () => boolean): Promise<BuyerCheck> => {
      const current: BuyerCheck = {
        sku,
        listing_id: "fixture-listing",
        checked_at: new Date(clock).toISOString(),
        search: "found",
        inquiry: "not_sent",
        keyword: "private",
      };
      if (history) return { ...history, historical: true };
      if (!permit) return current;
      during();
      if (!permit()) return { ...current, inquiry: "unknown" };
      count++;
      history = { ...current, sent_at: current.checked_at, inquiry: "received" };
      return { ...history, reply_text: "private", receipt: "private" };
    },
  }));
  const trial = createBuyerTrial({ resolve, operating: () => active, now: () => new Date(clock) });
  const preview = async () => String((await trial(read, owner, "grant", true)).review_id);
  return {
    resolve,
    trial,
    preview,
    count: () => count,
    pause: () => {
      active = false;
    },
    expire: () => {
      clock += 300001;
    },
    change: () => {
      revision = "listing-v2";
    },
    during: (fn: () => void) => {
      during = fn;
    },
  };
}

describe("owner trial", () => {
  it("read does not send, concurrent confirmation sends once, later reads contain no raw reply", async () => {
    const f = fixture();
    const initial = await f.trial(read, owner, "grant", false);
    expect(initial).toMatchObject({ search: "found", inquiry: "not_sent" });
    expect(initial.review_id).toBeUndefined();
    const id = await f.preview();
    expect(f.count()).toBe(0);
    const doSend = () => f.trial(send(id), owner, "grant", true);
    const results = await Promise.all([doSend(), doSend()]);
    expect(f.count()).toBe(1);
    expect(results.map((r) => r.status).sort()).toEqual(["blocked", "verified"]);
    expect(results.find((r) => r.status === "verified")).toMatchObject({
      reply_observed: true,
      historical: false,
    });
    const replay = await f.trial(read, owner, "grant", true);
    expect(replay).toMatchObject({ historical: true, reply_observed: false, inquiry: "received" });
    expect(replay.review_id).toBeUndefined();
    expect(JSON.stringify([initial, ...results, replay])).not.toMatch(
      /private|fixture-listing|grant/,
    );
    expect(f.count()).toBe(1);
  });
  it.each(["pause", "expire", "change"] as const)("refuses %s before dispatch", async (key) => {
    const f = fixture(),
      id = await f.preview();
    f[key]();
    expect((await f.trial(send(id), owner, "grant", true)).status).toBe("blocked");
    expect(f.count()).toBe(0);
  });
  it.each(["pause", "expire"] as const)("rechecks %s after slow lookup", async (key) => {
    const f = fixture(),
      id = await f.preview();
    f.during(f[key]);
    expect((await f.trial(send(id), owner, "grant", true)).inquiry).toBe("unknown");
    expect(f.count()).toBe(0);
  });
  it("ties the review to grant, owner, sku and a dedicated permission", async () => {
    const f = fixture(),
      v = send(await f.preview());
    for (const result of await Promise.all([
      f.trial(v, owner, "new", true),
      f.trial(v, "other", "grant", true),
      f.trial({ ...v, sku: "B" }, owner, "grant", true),
      f.trial(v, owner, "grant", false),
    ]))
      expect(result.status).toBe("blocked");
    expect(f.count()).toBe(0);
  });
  it("checks the live OAuth identity and cannot send through the read tool", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const oauth = new MerchantOAuthStore({ db });
      const app = oauth.registerClient({
        client_name: "local",
        redirect_uris: ["http://127.0.0.1:12467/oauth/callback"],
      });
      const pair = oauth.issueTokenPair({
        client_id: app.client_id,
        principal_id: owner,
        merchant_id: store,
        scope: scope.join(" "),
      });
      const verdict = new MerchantOAuthVerifier({ store: oauth, expectedMerchantId: store }).verify(
        { authorizationHeader: "Bearer " + pair.access_token },
      );
      if (!verdict.ok || !verdict.authorization) throw Error("fixture failed");
      const actor = verdict.authorization;
      const f = fixture();
      const tools = buildMerchantMcpTools({} as never, {
        fileProducts: {
          merchantId: store,
          ownerPrincipalId: owner,
          list: async () => [],
          buyerTrial: f.trial,
        },
      });
      expect(tools.listTools().some((t) => t.name === TRIAL_READ || t.name === TRIAL_SEND)).toBe(
        false,
      );
      expect(
        tools
          .listTools(["merchant:read", "merchant:excel-publish", "merchant:public-inquiry-control"])
          .some((t) => t.name === TRIAL_SEND),
      ).toBe(false);
      const check = await tools.call(TRIAL_READ, read, scope, actor);
      const prepared = send(String(check.structuredContent?.review_id));
      expect(validTrial(prepared)).toBe(true);
      for (const outcome of await Promise.all([
        tools.call(TRIAL_READ, prepared, scope, actor),
        tools.call(TRIAL_SEND, read, scope, actor),
        tools.call(TRIAL_SEND, prepared, ["merchant:read"], actor),
        tools.call(TRIAL_SEND, prepared, scope, { ...actor }),
        tools.call(TRIAL_SEND, prepared, scope, { ...actor, merchant_id: "other" }),
        tools.call(TRIAL_SEND, { ...prepared, message: "custom text" }, scope, actor),
      ]))
        expect(outcome.isError).toBe(true);
      expect(f.count()).toBe(0);
      expect(
        (await tools.call(TRIAL_SEND, prepared, scope, actor)).structuredContent?.inquiry,
      ).toBe("received");
      expect(f.count()).toBe(1);
      for (const name of [TRIAL_READ, TRIAL_SEND]) {
        expect(READ_AUDIT_TOOLS.has(name)).toBe(true);
        expect(readAuditObjectId(name, prepared)).toBeUndefined();
      }
    } finally {
      db.close();
    }
  });
});

const checked_at = new Date().toISOString();
const sample = {
  sku: "A",
  checked_at,
  status: "verified",
  historical: false,
  reply_observed: false,
  inquiry: "not_sent",
  search: "found",
};
function desktop(data: Record<string, unknown>, scopes = scope) {
  const callTool = vi.fn(async () => ({
    text: "private",
    isError: false,
    structuredContent: data,
  }));
  return {
    callTool,
    ensureToken: async () => ({ scope: scopes }),
    clientFor: async () => ({
      listTools: async () => [{ name: TRIAL_READ }, { name: TRIAL_SEND }],
      callTool,
    }),
  };
}
it.each([
  { sku: " " },
  { sku: "__proto__" },
  { action: "send" },
  { target: "other" },
  { message: "anything" },
  { sku: "A\nB" },
  { review_id: "x" },
])("rejects invalid trial %j", async (patch) => {
  const d = desktop(sample);
  expect((await runBuyerTrial(d, { ...read, ...patch })).status).toBe("invalid");
  expect(d.callTool).not.toHaveBeenCalled();
});
it.each([
  { sku: "B" },
  { inquiry: "received" },
  { historical: "yes" },
  { checked_at: "bad" },
  { reply_observed: true },
  { truncated: true },
  { review_id: "try_" + "a".repeat(48), expires_at: "2000-12-01T00:00:00.000Z" },
])("refuses inconsistent trial result %j", async (patch) => {
  expect((await runBuyerTrial(desktop({ ...sample, ...patch }), read)).status).toBe("unknown");
});
it("does not assume an old grant can send or surface untrusted fields", async () => {
  const d = desktop({ ...sample, reply_text: "private", price: 8 }, [
    "merchant:read",
    "merchant:public-inquiry-control",
  ]);
  expect(await runBuyerTrial(d, read)).toEqual({ ...sample, authorized: false });
  expect((await runBuyerTrial(d, send("try_" + "a".repeat(48)))).code).toBe(
    "TRIAL_AUTHORIZATION_REQUIRED",
  );
  expect(d.callTool).toHaveBeenCalledExactlyOnceWith(TRIAL_READ, read);
});
