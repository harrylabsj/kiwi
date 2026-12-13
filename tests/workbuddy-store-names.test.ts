import { DatabaseSync } from "node:sqlite";
import { afterEach, it, expect, vi } from "vitest";
import { openMerchantOperationsFacade } from "../src/merchant-core/ops/facade.js";
import { createStoreNames } from "../src/cloud/store-names.js";
import { MerchantDisplayNameStore } from "../src/cloud/merchant-display-name.js";
import { STORE_NAME_READ, STORE_NAME_REVIEW } from "../src/mcp/store-name-input.js";
import { runStoreNames } from "../src/workbuddy-adapter/store-names.js";
import { DISPLAY_SCOPE } from "../src/auth/merchant-scopes.js";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import { READ_AUDIT_TOOLS, readAuditObjectId } from "../src/mcp/read-audit.js";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const preview = { action: "preview", display_name: "内部北店" };
const review = (current = "原店") => ({
  action: "review_internal",
  display_name: preview.display_name,
  current_display_name: current,
  current_card_name: "原店",
  card_revision: 1,
});
const read = { action: "read" };
const receipt = (review_id: unknown) => ({ action: "receipt", review_id });
const owner = "owner",
  shop = "shop";
type Data = Record<string, unknown>;
function setup() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  let time = Date.now();
  const now = () => new Date(time).toISOString();
  openMerchantOperationsFacade({ db, merchantId: shop, now });
  const names = new MerchantDisplayNameStore(db, shop);
  const evidence = {
    name: "原店",
    binding: {
      merchantId: "mkt_1",
      agentId: "cagt_a",
      bindingId: "b1",
      bindingVersion: 1,
      keyThumbprint: "key",
      runtimeOrigin: "https://store.example",
      a2aEndpoint: "https://store.example/a2a",
      expiresAt: new Date(time + 600000).toISOString(),
      cardRevision: 1,
    },
  };
  const catalog = vi.fn(async (): Promise<typeof evidence | null> => evidence);
  const governance = {
    featureEnabled: false,
    writeUnderOwnership: (): never => {
      throw Error("unavailable");
    },
  };
  const options = {
    merchant: shop,
    actor: owner,
    db,
    names,
    fallback: "初始名称",
    runtimeName: () => names.publicPreview() ?? "原店",
    catalog,
    governance,
    now: () => time,
  };
  const store = createStoreNames(options);
  const call = (v: Data, write = true) => store(v, owner, shop, "access-A", write);
  return {
    db,
    names,
    store,
    options,
    call,
    catalog,
    evidence,
    governance,
    tick: () => {
      time += 300001;
    },
  };
}
it("read and preview do not change the storefront or the signed public card", async () => {
  const f = setup();
  expect(await f.call(read, false)).toMatchObject({
    display_name: "初始名称",
    card_name: "原店",
    runtime_name: "原店",
    can_edit: false,
  });
  const result = await f.call(preview, false);
  expect(result).toMatchObject({ status: "preview", can_edit: false, public_change: false });
  expect(result.review_id).toBeUndefined();
  const passive = await f.call(preview);
  expect(passive.scope_required).toBe(true);
  expect(passive.review_id).toBeUndefined();
  expect((await f.call(review("初始名称"), false)).status).toBe("blocked");
  const trial = await f.call(review("初始名称"));
  expect(trial.review_id).toMatch(/^name_/);
  expect((await f.call(review("初始名称"))).review_id).toEqual(trial.review_id);
  expect((await f.call(receipt(trial.review_id), false)).status).toBe("blocked");
  expect(f.names.current()).toBeUndefined();
  expect(f.names.publicPreview()).toBeUndefined();
});
it("CAS saves the internal name alone, original grant replays without restoring a changed label", async () => {
  const f = setup();
  f.names.save("原店", true);
  const ticket = receipt((await f.call(review())).review_id);
  expect((await f.call(ticket)).code).toBe("STORE_NAME_OWNER_REQUIRED");
  expect((await f.call({ ...ticket, action: "apply" })).status).toBe("invalid");
  expect((await f.call({ ...ticket, action: "confirm" })).status).toBe("invalid");
  expect((await f.call({ ...ticket, snapshot: "from-chat" })).status).toBe("invalid");
  const inspect = await f.store.ownerReview(String(ticket.review_id), "inspect", () => true);
  expect(inspect).toMatchObject({
    status: "awaiting_owner",
    proposed_display_name: preview.display_name,
  });
  expect((await f.store.ownerReview(String(ticket.review_id), "confirm", () => false)).status).toBe(
    "unverified",
  );
  expect(f.names.current()).toBe("原店");
  const changed = await f.store.ownerReview(String(ticket.review_id), "confirm", () => true);
  expect((await f.store.ownerReview(String(ticket.review_id), "confirm", () => true)).status).toBe(
    "blocked",
  );
  expect(changed).toMatchObject({
    status: "applied",
    display_name: preview.display_name,
    card_name: "原店",
    runtime_name: "原店",
    card_revision: 1,
    replay: false,
  });
  expect(f.names.publicPreview()).toBe("原店");
  expect((await f.call(preview)).status).toBe("unchanged");
  const fresh = createStoreNames(f.options);
  expect(await fresh(ticket, owner, shop, "access-B", true)).toMatchObject({
    replay: true,
    changed_since: false,
  });
  f.names.save("新标记", false);
  expect(await f.call(ticket)).toMatchObject({
    status: "applied",
    replay: true,
    changed_since: true,
    display_name: "新标记",
  });
  expect(new MerchantDisplayNameStore(f.db, shop).current()).toBe("新标记");
  expect(new MerchantDisplayNameStore(f.db, "other").current()).toBeUndefined();
});
it.each([
  "local",
  "ABA",
  "change_card",
  "new_binding",
  "timeout",
  "owner",
  "shop",
  "grant",
  "blocked",
  "lost",
  "public_time",
  "writer",
  "restart",
])("stale or unverified display edit: %s", async (scenario) => {
  const f = setup();
  f.names.save("原店", true);
  const change = receipt((await f.call(review())).review_id);
  if (scenario === "local") f.names.save("外部修改", false);
  if (scenario === "ABA") {
    f.names.save("外部修改", false);
    f.names.save("原店", false);
  }
  if (scenario === "change_card") f.evidence.binding.cardRevision++;
  if (scenario === "new_binding") f.evidence.binding.bindingId = "b2";
  if (scenario === "timeout") f.tick();
  if (scenario === "blocked") f.catalog.mockResolvedValue(null);
  if (scenario === "lost") f.catalog.mockRejectedValue(Error("private"));
  if (scenario === "public_time") f.evidence.binding.expiresAt = "2000-01-01T00:00:00Z";
  if (scenario === "writer") f.governance.featureEnabled = true;
  const before = f.names.current();
  const invoke = scenario === "restart" ? createStoreNames(f.options) : f.store;
  const result = await invoke(
    change,
    scenario === "owner" ? "different" : owner,
    scenario === "shop" ? "wrong" : shop,
    scenario === "grant" ? "access-B" : "access-A",
    true,
  );
  expect(result.status).not.toBe("applied");
  if (!["owner", "shop", "grant"].includes(scenario))
    expect(
      (await invoke.ownerReview(String(change.review_id), "confirm", () => true)).status,
    ).not.toBe("applied");
  expect(f.names.current()).toBe(before);
  expect(f.names.publicPreview()).toBe("原店");
  expect(JSON.stringify(result)).not.toContain("private");
});
it("a lost journal write rolls back the actual display change", async () => {
  const f = setup();
  const ticket = receipt((await f.call(review("初始名称"))).review_id);
  f.db.exec(
    "CREATE TRIGGER simulated_failure BEFORE INSERT ON merchant_command_idempotency BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
  );
  expect((await f.store.ownerReview(String(ticket.review_id), "confirm", () => true)).status).toBe(
    "unverified",
  );
  expect(f.names.current()).toBeUndefined();
});
it.each([
  { display_name: "待设置商家名称" },
  { display_name: "name\nsecond" },
  { display_name: "\u202Ename" },
  { display_name: " " },
  { display_name: "店".repeat(81) },
  { card_name: "外部" },
  { publish: true },
  { action: "apply" },
  { owner: "test" },
])("invalid input stays offline %j", async (patch) => {
  const f = setup();
  expect((await f.call({ ...preview, ...patch })).status).toBe("invalid");
  expect(f.catalog).not.toHaveBeenCalled();
});
it("ordinary reads and publication scopes never authorize the internal write", async () => {
  const f = setup();
  const tools = buildMerchantMcpTools({} as never, {
    fileProducts: {
      merchantId: shop,
      ownerPrincipalId: owner,
      list: async () => [],
      storeNames: f.store,
    },
  });
  expect(tools.listTools().some((t) => t.name === STORE_NAME_READ)).toBe(false);
  expect(
    tools
      .listTools(["merchant:read", "merchant:excel-publish", "merchant:write"])
      .some((t) => t.name === STORE_NAME_REVIEW),
  ).toBe(false);
  const scopes = ["merchant:read", DISPLAY_SCOPE];
  expect(tools.listTools(scopes).some((t) => t.name === STORE_NAME_REVIEW)).toBe(true);
  expect(
    (await tools.call(STORE_NAME_READ, receipt("name_" + "0".repeat(48)), scopes)).isError,
  ).toBe(true);
  expect(
    (
      await tools.call(STORE_NAME_REVIEW, receipt("name_" + "0".repeat(48)), scopes, {
        principal_id: owner,
        merchant_id: shop,
        scopes,
      })
    ).isError,
  ).toBe(true);
  for (const tool of [STORE_NAME_READ, STORE_NAME_REVIEW]) {
    expect(READ_AUDIT_TOOLS.has(tool)).toBe(true);
    expect(readAuditObjectId(tool, preview)).toBeUndefined();
  }
});
it.each(["changed", "unavailable", "same", "truncated"])(
  "the adapter checks a fresh owner read after a receipt: %s",
  async (mode) => {
    const body = {
      display_name: "内部北店",
      card_name: "原店",
      card_revision: 1,
      runtime_name: "原店",
      checked_at: new Date().toISOString(),
      secret: "private",
    };
    const callTool = vi.fn(async (name: string) => ({
      text: "private",
      isError: mode === "unavailable" && name === STORE_NAME_READ,
      structuredContent:
        name === STORE_NAME_REVIEW
          ? {
              ...body,
              status: "applied",
              public_change: false,
              replay: false,
              changed_since: false,
            }
          : {
              ...body,
              display_name: mode === "changed" ? "later" : body.display_name,
              status: "verified",
              truncated: mode === "truncated",
            },
    }));
    const client = {
      callTool,
      listTools: async () => [{ name: STORE_NAME_READ }, { name: STORE_NAME_REVIEW }],
    };
    const result = await runStoreNames(
      {
        ensureToken: async () => ({ scope: ["merchant:read", DISPLAY_SCOPE] }),
        clientFor: async () => client,
      },
      receipt("name_" + "a".repeat(48)),
    );
    expect(result.status).toBe(mode === "same" ? "applied" : "unverified");
    expect(JSON.stringify(result)).not.toContain("private");
    expect(callTool.mock.calls.map((a) => a[0])).toEqual([STORE_NAME_REVIEW, STORE_NAME_READ]);
  },
);

it("ordinary preview cannot yield a commit locator; explicit review must match all three observations", async () => {
  const f = setup();
  const muted = await f.call(preview);
  expect(muted.scope_required).toBe(true);
  expect(muted.review_id).toBeUndefined();
  expect(muted.expires_at).toBeUndefined();
  for (const change of [
    { current_card_name: "不符" },
    { current_display_name: "不符" },
    { card_revision: 2 },
  ]) {
    expect(await f.call({ ...review("初始名称"), ...change })).toMatchObject({
      status: "blocked",
      code: "STORE_NAME_CHANGED",
    });
  }
  for (const v of [
    { ...preview, action: "review_internal" },
    { ...preview, confirm: true },
    { ...review("初始名称"), publish: true },
  ]) {
    expect((await f.call(v)).status).toBe("invalid");
  }
  expect(f.names.current()).toBeUndefined();
});

it("an old server issuing a preview id cannot authorize a desktop write", async () => {
  const f = setup();
  const callTool = vi.fn(async (name: string, v: Data) => {
    const body = await f.call(v);
    if (name === STORE_NAME_READ && v.action === "preview")
      Object.assign(body, {
        review_id: "name_" + "b".repeat(48),
        expires_at: new Date(Date.now() + 50000).toISOString(),
      });
    return { isError: false, structuredContent: body, text: "" };
  });
  const client = {
    callTool,
    listTools: async () => [{ name: STORE_NAME_READ }, { name: STORE_NAME_REVIEW }],
  };
  const store = {
    ensureToken: async () => ({ scope: ["merchant:read", DISPLAY_SCOPE] }),
    clientFor: async () => client,
  };
  const response = await runStoreNames(store, preview);
  expect(response.status).toBe("unverified");
  expect(response.review_id).toBeUndefined();
  expect(callTool.mock.calls.map((row) => row[0])).toEqual([STORE_NAME_READ]);
  const ready = await runStoreNames(store, review("初始名称"), "https://store.example");
  expect(ready.status).toBe("awaiting_owner");
  expect(ready.owner_url).toBe(
    "https://store.example/merchant/trusted/review?display=" + ready.review_id,
  );
  expect(ready.review_id).toMatch(/^name_/);
  expect(callTool.mock.calls.at(-1)?.[0]).toBe(STORE_NAME_REVIEW);
  expect(f.names.current()).toBeUndefined();
});
