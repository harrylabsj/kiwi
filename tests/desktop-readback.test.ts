import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { MerchantOAuthVerifier, requestGrant } from "../src/auth/merchant-authorization.js";
import { desktopReadback, desktopGrants } from "../src/cloud/desktop-readback.js";
import { storeBindingReference } from "../src/cloud/store-binding-reference.js";
import { projectFileProduct } from "../src/mcp/file-product-tools.js";
import { migrationDigest, VERIFY_MIGRATION } from "../src/mcp/migration-input.js";
import { verifyMigration } from "../src/workbuddy-adapter/verify-migration.js";
const cases: { dir: string; db: DatabaseSync }[] = [];
afterEach(() => {
  for (const c of cases.splice(0)) {
    c.db.close();
    rmSync(c.dir, { recursive: true, force: true });
  }
});
const owner = "original-shop",
  principal = "original-owner";
const active = {
  merchantId: "shop-1",
  agentId: "agent-1",
  bindingId: "binding-1",
  bindingVersion: 1,
  keyThumbprint: "sha256:" + "a".repeat(64),
  runtimeOrigin: "https://test.app.workbuddy.host",
  a2aEndpoint: "https://test.app.workbuddy.host/a2a",
  cardRevision: 1,
  approvedCardDigest:"sha256:"+"2".repeat(64),
  expiresAt: "2099-01-01T00:00:00Z",
};
const ref = storeBindingReference(active);
const makeRows = () =>
  Array.from({ length: 41 }, (_, i) => ({
    sku: "private-sku-" + i,
    title: "商品" + i,
    price: 12.9,
    currency: "CNY",
    unit: "件",
    ...(i ? { stock: i } : {}),
    status: "active" as const,
    valid_until: "2099-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  }));
function fixture(collection?: () => string | undefined, weixin?: () => string | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-desktop-proof-"));
  const db = new DatabaseSync(join(dir, "oauth.sqlite"));
  cases.push({ dir, db });
  let time = Date.parse("2026-12-13T05:00:00Z");
  const store = new MerchantOAuthStore({
    db,
    now: () => new Date(time).toISOString(),
    onGrantRotation: (previous, current) => check.rotate(previous, current),
  });
  const issue = (
    redirect = "http://127.0.0.1:12467/oauth/callback",
    role = principal,
    scope = "merchant:read merchant:excel-publish",
  ) => {
    const app = store.registerClient({
      client_name: "kiwi-workbuddy-adapter",
      redirect_uris: [redirect],
    });
    const pair = store.issueTokenPair({
      client_id: app.client_id,
      principal_id: role,
      merchant_id: owner,
      scope,
    });
    const verdict = new MerchantOAuthVerifier({ store, expectedMerchantId: owner }).verify({
      authorizationHeader: "Bearer " + pair.access_token,
    });
    if (!verdict.ok || !verdict.authorization) throw Error("fixture authorization failed");
    const grant = requestGrant(verdict.authorization)!;
    expect(store.getAccessGrant(pair.access_token)?.reference).toBe(grant);
    const publicToken = store.getAccessToken(pair.access_token);
    expect(publicToken).not.toHaveProperty("access_digest");
    expect(publicToken).not.toHaveProperty("reference");
    expect(JSON.stringify(verdict)).not.toContain(grant);
    expect(requestGrant({ ...verdict.authorization })).toBeUndefined();
    return { pair, grant, clientId: app.client_id };
  };
  const client = issue(),
    rows = makeRows();
  const input = {
    dir,
    owner,
    principal,
    now: () => time,
    products: () => rows,
    collection,
    weixin,
  };
  const check = desktopReadback(input);
  const digest = migrationDigest(
    ref,
    rows.map((r) => projectFileProduct(owner, r)),
  );
  const proof = (grant = client.grant) => {
    check.page(grant, "0", 20, 41);
    check.page(grant, "20", 20, 41);
    return { binding_ref: ref, count: 41, digest, ticket: check.page(grant, "40", 1, 41) };
  };
  return {
    db,
    input,
    check,
    proof,
    issue,
    client,
    rows,
    store,
    advance: (n: number) => (time += n),
    file: join(dir, "workbuddy-migration-check.json"),
  };
}
it("名字和授权均匹配但未做桌面读取时不能切换，顺序读取后一次有效，回执不含原始商品和凭据", () => {
  const f = fixture(),
    { grant } = f.client;
  expect(desktopGrants(f.input).size).toBe(1);
  expect(f.check.valid(active)).toBe(false);
  expect(f.check.page(grant, "20", 20, 41)).toBeUndefined();
  const proof = f.proof();
  expect(f.check.record(proof, f.issue().grant, active).status).toBe("unverified");
  expect(f.check.record(proof, grant, active).status).toBe("verified");
  expect(f.check.record(proof, grant, active).status).toBe("unverified");
  expect(f.check.valid(active)).toBe(true);
  expect(f.check.valid({ ...active, bindingVersion: 2 })).toBe(false);
  const saved = readFileSync(f.file, "utf8");
  expect(saved).not.toMatch(/private-sku|商品|original-shop|original-owner|12\.9/);
  expect(saved).not.toContain(f.client.pair.access_token);
  expect(saved).not.toContain(proof.ticket!);
  expect(statSync(f.file).mode & 0o777).toBe(0o600);
  f.advance(30 * 60000);
  expect(f.check.valid(active)).toBe(false);
});
it("同一授权重新读取第一页后中断，重启不能借用上次的通过记录", () => {
  const f = fixture(), grant = f.client.grant;
  expect(f.check.record(f.proof(), grant, active).status).toBe("verified");
  expect(f.check.valid(active)).toBe(true);
  f.check.page(f.issue().grant, "0", 20, 41);
  expect(desktopReadback(f.input).valid(active)).toBe(true);
  f.check.page(grant, "0", 20, 41);
  expect(desktopReadback(f.input).valid(active)).toBe(false);
  f.advance(300001);
  expect(f.check.page(grant, "20", 20, 41)).toBeUndefined();
  expect(f.check.record(f.proof(), grant, active).status).toBe("verified");
  expect(desktopReadback(f.input).valid(active)).toBe(true);
});

it("复核期间库存变动，恢复旧库存后仍须重新完整读取", () => {
  const f = fixture(), grant = f.client.grant;
  expect(f.check.record(f.proof(), grant, active).status).toBe("verified");
  const retry = f.proof();
  const previous = f.rows[1]!.stock;
  f.rows[1]!.stock = 10;
  expect(f.check.record(retry, grant, active).status).toBe("unverified");
  f.rows[1]!.stock = previous;
  expect(desktopReadback(f.input).valid(active)).toBe(false);
  expect(f.check.record(retry, grant, active).status).toBe("unverified");
  expect(f.check.record(f.proof(), grant, active).status).toBe("verified");
});

it("跳页、重叠、跨授权、回执过期及篡改均不能取得有效核验", () => {
  const f = fixture(),
    g = f.client.grant,
    other = f.issue().grant;
  f.check.page(g, "0", 20, 41);
  expect(f.check.page(g, "40", 1, 41)).toBeUndefined();
  expect(f.check.page(g, "20", 20, 41)).toBeUndefined();
  f.check.page(g, "0", 20, 41);
  expect(f.check.page(other, "20", 20, 41)).toBeUndefined();
  expect(f.check.page(g, "20", 20, 42)).toBeUndefined();
  const proof = f.proof();
  f.advance(300000);
  expect(f.check.record(proof, g, active).status).toBe("unverified");
  expect(f.check.record({ ...f.proof(), digest: "f".repeat(64) }, g, active).status).toBe(
    "unverified",
  );
  expect(f.check.record({ ...f.proof(), count: 1 }, g, active).status).toBe("unverified");
  expect(f.check.record({ ...f.proof(), extra: true }, g, active).status).toBe("unverified");
  expect(f.check.record(f.proof(), g, { ...active, merchantId: "other" }).status).toBe(
    "unverified",
  );
  expect(existsSync(f.file)).toBe(false);
});
it("逐项核对价格、库存、暂停、类目和单位，不使用商品数量代替内容核验", () => {
  const f = fixture();
  expect(f.check.record(f.proof(), f.client.grant, active).status).toBe("verified");
  for (const change of [
    { stock: 0 },
    { price: 13 },
    { title: "changed" },
    { status: "paused" },
    { category: "tools" },
    { unit: "箱" },
  ]) {
    const previous = f.rows[0]!;
    f.rows[0] = { ...previous, ...change } as typeof previous;
    expect(f.check.valid(active)).toBe(false);
    expect(() => f.check.start(active)).toThrow();
    f.rows[0] = previous;
  }
  f.check.start(active);
  f.rows[0]!.price = 13;
  expect(desktopReadback(f.input).valid(active)).toBe(true);
  f.check.leave();
  expect(f.check.valid(active)).toBe(false);
});
it("错误授权来源、缺少范围、其他店主和已经撤销的客户端无法沿用检查", () => {
  const f = fixture();
  for (const invalid of [
    f.issue("https://other.example/callback"),
    f.issue(undefined, "other"),
    f.issue(undefined, principal, "merchant:read"),
  ]) {
    expect(f.check.record(f.proof(invalid.grant), invalid.grant, active).status).toBe("unverified");
  }
  f.check.record(f.proof(), f.client.grant, active);
  f.check.start(active);
  f.store.revokeToken(f.client.pair.access_token);
  f.issue();
  expect(f.check.valid(active)).toBe(false);
  writeFileSync(f.file, "{");
  expect(() => f.check.valid(active)).toThrow();
  const another = f.issue().grant;
  expect(f.check.record(f.proof(another), another, active).status).toBe("verified");
  expect(desktopReadback(f.input).valid(active)).toBe(true);
});
it("残缺记录、过期签名、同名但不同的迁移授权不能替代实际读取", () => {
  const f = fixture();
  f.check.record(f.proof(), f.client.grant, active);
  expect(f.check.valid({ ...active, expiresAt: "2020-01-01T00:00:00Z" })).toBe(false);
  const state = JSON.parse(readFileSync(f.file, "utf8"));
  delete state.client;
  delete state.grant;
  writeFileSync(f.file, JSON.stringify(state));
  expect(f.check.valid(active)).toBe(false);
  expect(() => f.check.start(active)).toThrow();
});
it("仅同一授权的正常轮换能延续已完成迁移，同客户端另发令牌不能替代撤销", () => {
  const f = fixture();
  f.check.record(f.proof(), f.client.grant, active);
  f.check.start(active);
  const rotated = f.store.rotateRefreshToken(f.client.pair.refresh_token, f.client.clientId);
  expect(rotated).toBeDefined();
  expect(f.check.valid(active)).toBe(true);
  expect(
    f.store.rotateRefreshToken(f.client.pair.refresh_token, f.client.clientId),
  ).toBeUndefined();
  f.store.issueTokenPair({
    client_id: f.client.clientId,
    principal_id: principal,
    merchant_id: owner,
    scope: "merchant:read merchant:excel-publish",
  });
  f.store.revokeToken(rotated!.access_token);
  expect(f.check.valid(active)).toBe(false);
});
function desktop(fault = "") {
  const rows = makeRows().map((r) => projectFileProduct(owner, r));
  const list = "kiwi_merchant_list_products";
  const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
    const result = (structuredContent: Record<string, unknown>) => ({
      text: "",
      structuredContent,
      isError: false,
    });
    if (name === "kiwi_merchant_store_status")
      return result({
        source: "file-product-table",
        binding_ref: fault === "other" ? "wrong" : ref,
        service_state: "OPERATING",
        connection: "published",
        card_published: true,
        entry_mode: "legacy",
        local_products: 41,
        excel_authorized: true,
      });
    if (name === VERIFY_MIGRATION)
      return result({
        status: "verified",
        public_card_checked:true,
        ...args,
        entry_mode: "legacy",
        secret: "private",
        ...(fault === "echo" ? { digest: "bad" } : {}),
      });
    if (name !== list || args.migration !== true) throw Error("unexpected request");
    const offset = Number(args.cursor),
      limit = Number(args.limit);
    if (fault === "truncated" && limit === 20) return result({ truncated: true });
    const items = rows.slice(offset, offset + limit);
    if (fault === "duplicate" && offset) items[0] = rows[0]!;
    if (fault === "tenant") items[0] = { ...items[0]!, merchant_id: "wrong" };
    const end = offset + items.length;
    return result({
      source: "file-product-table",
      items,
      count: items.length,
      total: fault === "total" ? 42 : 41,
      next_cursor: fault === "cursor" ? "0" : end === 41 ? null : String(end),
      ...(end === 41 && fault !== "missing-ticket" ? { migration_ticket: "a".repeat(64) } : {}),
    });
  });
  return {
    callTool,
    listTools: async () =>
      [list, "kiwi_merchant_store_status", "kiwi_merchant_publish_excel", VERIFY_MIGRATION].map(
        (name) => ({ name }),
      ),
  };
}
it.each(["", "truncated"])(
  "桌面读取全部分页并仅返回数量，不回显业务值或批次摘要 %s",
  async (reason) => {
    const client = desktop(reason);
    const result = await verifyMigration(client, ref);
    expect(result).toEqual({
      status: "verified",
      entry_mode: "legacy",
      products_checked: 41,
      public_card_checked:true,
      excel_authorized: true,
    });
    expect(client.callTool.mock.calls.at(-1)?.[0]).toBe(VERIFY_MIGRATION);
    expect(
      client.callTool.mock.calls.filter(([name]) => name === "kiwi_merchant_list_products"),
    ).toHaveLength(reason ? 6 : 3);
  },
);
it.each(["other", "total", "tenant", "cursor", "duplicate", "missing-ticket", "echo"])(
  "拒绝错误来源或不连贯的回执 %s",
  async (reason) => {
    const client = desktop(reason);
    expect(await verifyMigration(client, ref)).toMatchObject({ status: "unverified" });
    if (reason !== "echo")
      expect(client.callTool.mock.calls.some(([name]) => name === VERIFY_MIGRATION)).toBe(false);
  },
);

it("启用收款时必须在同一店主授权下连续核对商品与原收款版本，不能移用或重放凭据", () => {
  let version: string | undefined = "7ec66c1b-3b00-4000-8899-7ee6701178a1";
  const f = fixture(() => version);
  const issue = () =>
    f.issue(undefined, undefined, "merchant:read merchant:excel-publish merchant:channels-read");
  const a = issue(),
    b = issue();
  const denied = f.proof();
  expect(f.check.channel(f.client.grant, denied.ticket!)).toBeUndefined();
  expect(f.check.record(denied, f.client.grant, active).status).toBe("unverified");
  const draft = f.proof(a.grant);
  expect(f.check.channel(b.grant, draft.ticket!)).toBeUndefined();
  expect(f.check.channel(a.grant, "0".repeat(64))).toBeUndefined();
  const ticket = f.check.channel(a.grant, draft.ticket!)!;
  expect(ticket).toMatch(/^[a-f0-9]{64}$/);
  expect(f.check.channel(a.grant, draft.ticket!)).toBeUndefined();
  expect(
    f.check.record({ ...draft, collection_ticket: "0".repeat(64) }, a.grant, active).status,
  ).toBe("unverified");
  expect(f.check.record({ ...draft, collection_ticket: ticket }, a.grant, active).status).toBe(
    "unverified",
  );
  const proof = f.proof(a.grant);
  const commit = { ...proof, collection_ticket: f.check.channel(a.grant, proof.ticket!) };
  expect(f.check.record(commit, a.grant, active)).toMatchObject({
    status: "verified",
    collection_checked: true,
  });
  expect(f.check.valid(active)).toBe(true);
  f.check.start(active);
  expect(f.check.valid(active)).toBe(true);
  const receipt = readFileSync(f.file, "utf8");
  for (const secret of [a.pair.access_token, commit.collection_ticket!, proof.ticket!, version!])
    expect(receipt).not.toContain(secret);
  expect(desktopReadback({ ...f.input, collection: undefined }).valid(active)).toBe(false);
  const prev = version;
  version = "new-version";
  expect(f.check.valid(active)).toBe(false);
  version = undefined;
  expect(f.check.valid(active)).toBe(false);
  version = prev;
  f.db.exec("UPDATE oauth_tokens SET scope='merchant:read merchant:excel-publish'");
  expect(f.check.valid(active)).toBe(false);
});
it("收款核对后状态变化、凭据过期或撤销不得放行", () => {
  let version = "current";
  const f = fixture(() => version);
  const { grant, pair } = f.issue(
    undefined,
    undefined,
    "merchant:read merchant:excel-publish merchant:channels-read",
  );
  const prepare = () => {
    const page = f.proof(grant);
    return { ...page, collection_ticket: f.check.channel(grant, page.ticket!) };
  };
  expect(f.check.record(prepare(), grant, active).status).toBe("verified");
  const changed = prepare();
  version = "changed";
  expect(f.check.record(changed, grant, active).status).toBe("unverified");
  version = "current";
  expect(desktopReadback(f.input).valid(active)).toBe(false);
  const expired = prepare();
  f.advance(5 * 60000);
  expect(f.check.record(expired, grant, active).status).toBe("unverified");
  const revoked = prepare();
  f.store.revokeToken(pair.access_token);
  expect(f.check.record(revoked, grant, active).status).toBe("unverified");
  expect(f.check.valid(active)).toBe(false);
});
it.each(["no-grant", "disabled", "extra", "wrong-channel", "missing-ticket", "ignored", "valid"])(
  "桌面只在原店明确要求时核对启用状态，不能用普通通道查询替代 %s",
  async (fault) => {
    const base = desktop();
    const channel = "kiwi_merchant_channel_status";
    let committed = false;
    const client = {
      listTools: async () => [
        ...(await base.listTools()),
        ...(fault === "no-grant" ? [] : [{ name: channel }]),
      ],
      callTool: async (name: string, args: Record<string, unknown>) => {
        const original = async () => (await base.callTool(name, args)).structuredContent;
        const result = (structuredContent: Record<string, unknown>) => ({
          isError: false,
          text: "",
          structuredContent,
        });
        if (name === "kiwi_merchant_store_status")
          return result({
            ...(await original()),
            migration_collection_required: true,
            channel_pages: { alipay: true },
          });
        if (name === channel) {
          expect(args).toEqual({ channel: "alipay", migration_ticket: "a".repeat(64) });
          return result({
            channel: fault === "wrong-channel" ? "weixin" : "alipay",
            state: fault === "disabled" ? "disabled" : "enabled",
            ...(fault === "missing-ticket" ? {} : { collection_ticket: "c".repeat(64) }),
            ...(fault === "extra" ? { recipient: "secret" } : {}),
          });
        }
        if (name === VERIFY_MIGRATION) {
          committed = true;
          expect(args.collection_ticket).toBe("c".repeat(64));
          return result({ ...(await original()), collection_checked: fault !== "ignored" });
        }
        return base.callTool(name, args);
      },
    };
    const reply = await verifyMigration(client, ref);
    expect(committed).toBe(["valid", "ignored"].includes(fault));
    expect(reply.status).toBe(
      fault === "valid" ? "verified" : fault === "no-grant" ? "blocked" : "unverified",
    );
    if (fault === "valid") expect(reply.collection_checked).toBe(true);
    expect(JSON.stringify(reply)).not.toMatch(/recipient|secret|ticket|digest|cccccc/);
  },
);

it.each([true, false])("微信核对只接受同一授权、同一原店和同一绑定，收款同时启用 %s", (both) => {
  let revision: string | undefined = "original-weixin";
  const f = fixture(both ? () => "original-collection" : undefined, () => revision);
  const issue = () =>
    f.issue(undefined, undefined, "merchant:read merchant:excel-publish merchant:channels-read");
  const a = issue(),
    b = issue();
  const denied = f.proof();
  expect(f.check.channel(f.client.grant, denied.ticket!, "weixin")).toBeUndefined();
  const prepare = () => {
    const page = f.proof(a.grant);
    expect(f.check.channel(b.grant, page.ticket!, "weixin")).toBeUndefined();
    const collection = both ? { collection_ticket: f.check.channel(a.grant, page.ticket!) } : {};
    const ticket = f.check.channel(a.grant, page.ticket!, "weixin");
    expect(ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(f.check.channel(a.grant, page.ticket!, "weixin")).toBeUndefined();
    return { ...page, ...collection, weixin_ticket: ticket };
  };
  const wrong = prepare();
  expect(
    f.check.record({ ...wrong, weixin_ticket: wrong.collection_ticket }, a.grant, active).status,
  ).toBe("unverified");
  expect(f.check.record(wrong, a.grant, active).status).toBe("unverified");
  expect(f.check.record(prepare(), a.grant, active).status).toBe("verified");
  const stale = prepare();
  revision = "changed";
  expect(f.check.record(stale, a.grant, active).status).toBe("unverified");
  revision = "original-weixin";
  expect(desktopReadback(f.input).valid(active)).toBe(false);
  const good = prepare();
  expect(f.check.record(good, a.grant, active)).toMatchObject({
    status: "verified",
    weixin_checked: true,
  });
  f.check.start(active);
  expect(f.check.valid(active)).toBe(true);
  for (const secret of [revision, good.weixin_ticket!, a.pair.access_token])
    expect(readFileSync(f.file, "utf8")).not.toContain(secret);
  expect(desktopReadback({ ...f.input, weixin: undefined }).valid(active)).toBe(false);
  revision = "changed";
  expect(f.check.valid(active)).toBe(false);
  revision = undefined;
  expect(f.check.valid(active)).toBe(false);
  revision = "original-weixin";
  f.store.revokeToken(a.pair.access_token);
  expect(f.check.valid(active)).toBe(false);
});

it.each(["no-grant", "unavailable", "extra", "wrong", "missing", "ignored", "valid"])(
  "微信核对拒绝缺权限、泄露详情或无真实回执 %s",
  async (fault) => {
    const base = desktop();
    const channel = "kiwi_merchant_channel_status";
    let committed = false;
    const client = {
      listTools: async () => [
        ...(await base.listTools()),
        ...(fault === "no-grant" ? [] : [{ name: channel }]),
      ],
      callTool: async (name: string, args: Record<string, unknown>) => {
        const result = (structuredContent: Record<string, unknown>) => ({
          isError: false,
          text: "",
          structuredContent,
        });
        if (name === "kiwi_merchant_store_status")
          return result({
            ...(await base.callTool(name, args)).structuredContent,
            migration_weixin_required: true,
            channel_pages: { weixin: true },
          });
        if (name === channel) {
          expect(args).toEqual({ channel: "weixin", migration_ticket: "a".repeat(64) });
          return result({
            channel: fault === "wrong" ? "alipay" : "weixin",
            state: fault === "unavailable" ? "retrying" : "connected",
            ...(fault === "missing" ? {} : { weixin_ticket: "d".repeat(64) }),
            ...(fault === "extra" ? { account: "private" } : {}),
          });
        }
        if (name === VERIFY_MIGRATION) {
          committed = true;
          expect(args.weixin_ticket).toBe("d".repeat(64));
          return result({
            ...(await base.callTool(name, args)).structuredContent,
            weixin_checked: fault !== "ignored",
          });
        }
        return base.callTool(name, args);
      },
    };
    const reply = await verifyMigration(client, ref);
    expect(committed).toBe(["valid", "ignored"].includes(fault));
    expect(reply.status === "verified").toBe(fault === "valid");
    expect(JSON.stringify(reply)).not.toMatch(/private|dddddddd/);
  },
);

it("预检和已切换的原店均须匹配名片版本和全文，不接受旧版不含名片的本地记录",()=>{
  const f=fixture();
  const missing={...active,approvedCardDigest:undefined};
  expect(f.check.record(f.proof(),f.client.grant,missing).status).toBe("unverified");
  expect(existsSync(f.file)).toBe(false);
  expect(f.check.record(f.proof(),f.client.grant,active)).toMatchObject({status:"verified",public_card_checked:true});
  const changed={...active,approvedCardDigest:"sha256:"+"3".repeat(64)};
  for (const b of [missing,changed,{...active,cardRevision:2}]) {
    expect(f.check.valid(b)).toBe(false);
    expect(()=>f.check.start(b)).toThrow();
  }
  expect(readFileSync(f.file,"utf8")).not.toContain(active.approvedCardDigest);
  f.check.start(active);
  expect(f.check.valid(changed)).toBe(false);
  expect(f.check.valid({...active,cardRevision:2})).toBe(false);
  expect(f.check.valid(active)).toBe(true);
  const prior=JSON.parse(readFileSync(f.file,"utf8"));
  delete prior.card;
  writeFileSync(f.file,JSON.stringify(prior));
  expect(f.check.valid(active)).toBe(false);
});

it.each([undefined,false,"true"])("旧客户端或目录没有明确的全文核验结果时不报告完成 %s",async flag=>{
  const base=desktop();
  const result=await verifyMigration({listTools:base.listTools,callTool:async(name,args)=>{
    const response=await base.callTool(name,args);
    if(name===VERIFY_MIGRATION)return {...response,structuredContent:{...response.structuredContent,public_card_checked:flag}};
    return response;
  }},ref);
  expect(result).toEqual({status:"unverified",code:"CHECK_PUBLIC_CARD"});
});

it("名片复查失败只作废本次桌面之前的待切换记录，不接受旧响应或另一台设备的请求",()=>{
  const f=fixture(),grant=f.client.grant;
  expect(f.check.record(f.proof(),grant,active).status).toBe("verified");
  const other=f.issue().grant;
  f.check.discardWalk(other,f.proof(other).ticket);
  expect(f.check.valid(active)).toBe(true);
  const old=f.proof(),fresh=f.proof();
  expect(f.check.record(fresh,grant,active).status).toBe("verified");
  f.check.discardWalk(grant,old.ticket);
  expect(f.check.valid(active)).toBe(true);
  const current=f.proof();
  f.check.discardWalk(grant,old.ticket);
  expect(f.check.record(current,grant,active).status).toBe("verified");
  const last=f.proof();
  f.check.discardWalk(grant,last.ticket);
  expect(f.check.valid(active)).toBe(false);
  expect(f.check.record(last,grant,active).status).toBe("unverified");
  expect(f.check.record(f.proof(),grant,active).status).toBe("verified");
  f.check.start(active);
  f.check.discardWalk(grant,f.proof().ticket);
  expect(f.check.valid(active)).toBe(true);
});

it("迁移复核只接受同一授权的最新完整读取，失败或过期不能再提交", () => {
  const f = fixture(), grant = f.client.grant;
  f.check.page(grant, "0", 20, 41);
  expect(f.check.canReview(grant, undefined, 41)).toBe(false);
  const old = f.proof();
  expect(f.check.canReview(grant, old.ticket, 41)).toBe(true);
  expect(f.check.canReview(grant, old.ticket, 40)).toBe(false);
  expect(f.check.canReview(f.issue().grant, old.ticket, 41)).toBe(false);
  const latest = f.proof();
  f.check.discardWalk(grant, old.ticket);
  expect(f.check.canReview(grant, latest.ticket, 41)).toBe(true);
  f.check.discardWalk(grant, latest.ticket);
  expect(f.check.canReview(grant, latest.ticket, 41)).toBe(false);
  expect(f.check.record(latest, grant, active).status).toBe("unverified");
  const expired = f.proof();
  f.advance(300000);
  expect(f.check.canReview(grant, expired.ticket, 41)).toBe(false);
  const revoked = f.proof();
  f.store.revokeToken(f.client.pair.access_token);
  expect(f.check.canReview(grant, revoked.ticket, 41)).toBe(false);
  expect(existsSync(f.file)).toBe(false);
});

function liveReview(reply: Record<string, unknown>) {
  const base = desktop();
  return verifyMigration({
    listTools: base.listTools,
    callTool: async (name, args) => {
      const result = await base.callTool(name, args);
      if (name !== VERIFY_MIGRATION) return result;
      return { ...result, structuredContent: { ...result.structuredContent, ...reply } };
    },
  }, ref);
}
it("全表核对与实际切换分开，只有本次确认的受控重启状态才可展示", async () => {
  const result = await liveReview({ cutover_check: "restart_required" });
  expect(result).toEqual({
    status: "verified", entry_mode: "legacy", products_checked: 41,
    public_card_checked: true, excel_authorized: true, cutover_check: "restart_required",
  });
  expect(await liveReview({ cutover_check: "enabled" })).toEqual({ status: "unverified", code: "CHECK_ORIGINAL_STORE" });
});
it.each(["pending_approval", "pending_publication", "pending_reconciliation", "device_authority_unverified",
  "protected_channel_in_use", "approval_in_progress", "store_not_ready"])(
  "展示本次原店检查暂停原因，隐藏旧状态和原始回执 %s", async reason => {
    const safe = { status: "blocked", entry_mode: "legacy", code: "CUTOVER_HELD", reason };
    expect(await liveReview({ ...safe, private_detail: "private", account: "secret" })).toEqual(safe);
  });
it.each([{reason:"enabled"}, {reason:"private-value"}, {reason:"pending_approval",entry_mode:"conversation"},
  {reason:"pending_approval",truncated:true}])("不回显未核实的切换原因 %j", async fault => {
  expect(await liveReview({ status: "blocked", code: "CUTOVER_HELD", entry_mode: "legacy", ...fault }))
    .toEqual({ status: "unverified", code: "CHECK_ORIGINAL_STORE" });
});
