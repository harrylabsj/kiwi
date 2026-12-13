import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, expect } from "vitest";
import { loadOrCreateA2aSigningIdentity, A2A_SIGNING_KEY_FILE } from "../src/a2a/signing-key.js";
import { hashAdminPassword } from "../src/auth/merchant-sessions.js";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import { MerchantManagementOperationStore } from "../src/http/merchant-management/operation-store.js";
import { conversationInstall } from "../src/cloud/conversation-install.js";
import { ensureInitialEmptyProductTable } from "../src/cloud/product-source.js";
import { merchantIdentityPath } from "../src/cloud/merchant-identity.js";
import type { CloudRuntimeConfig } from "../src/cloud/config.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const owner = "merchant-" + "a".repeat(32),
  agent = "merchant-agent:" + owner;
const now = Date.parse("2026-12-13T00:00:00Z"),
  origin = "https://temporary.app.workbuddy.host";
const profile = { owner_id: owner, agent_id: agent, name: "隔离商家" };
const password_hash = hashAdminPassword("only-fixture-password");
const save = (file: string, data: object) =>
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
function fresh() {
  const root = mkdtempSync(join(tmpdir(), "kiwi-install-"));
  roots.push(root);
  const dir = join(root, "state"),
    app = join(root, "app");
  mkdirSync(app);
  const bootstrap = join(app, "admin-bootstrap.json");
  save(bootstrap, {
    merchant_id: owner,
    principal_id: agent,
    password_hash,
    created_at: new Date(now).toISOString(),
  });
  const opening = {
    app_id: "wbapp_temporary",
    origin,
    runtime_owner: owner,
    store_name: profile.name,
    created_at: new Date(now).toISOString(),
  };
  const config = {
    workbuddyOpening: opening,
    conversationEntry: true,
    publicOrigin: origin,
    artifactRoot: app,
    dataDir: dir,
    productsFile: join(dir, "products.json"),
    catalogUrl: "https://catalog.example",
    a2aAuth: { mode: "signature" },
    sample: false,
    ownedRuntime: "off",
  } as CloudRuntimeConfig;
  const begin = (ms = now) => conversationInstall(config, profile, ms);
  const marker = join(dir, "workbuddy-chat-install.json"),
    key = join(dir, A2A_SIGNING_KEY_FILE),
    admin = join(dir, "admin-credentials.json");
  function initialize() {
    save(merchantIdentityPath(dir), {
      schema_version: 1,
      ...profile,
      created_at: new Date(now).toISOString(),
    });
    renameSync(bootstrap, admin);
    ensureInitialEmptyProductTable(config.productsFile!, owner);
    loadOrCreateA2aSigningIdentity(dir, origin);
    for (const file of ["state.sqlite", "oauth.sqlite"]) {
      const db = new DatabaseSync(join(dir, file));
      if (file === "state.sqlite") new MerchantManagementOperationStore({ db });
      else new MerchantOAuthStore({ db });
      db.close();
    }
  }
  const complete = () => {
    const installer = begin()!;
    initialize();
    installer.seal();
  };
  return {
    root,
    dir,
    app,
    config,
    bootstrap,
    opening,
    begin,
    initialize,
    complete,
    marker,
    key,
    admin,
  };
}
it("普通部署、旧开店配置和旧店试点不被识别为原生会话店铺", () => {
  const f = fresh();
  expect(
    conversationInstall({ ...f.config, conversationEntry: undefined }, profile, now),
  ).toBeUndefined();
  expect(
    conversationInstall(
      { ...f.config, conversationEntry: undefined, workbuddyOpening: undefined },
      profile,
      now,
    ),
  ).toBeUndefined();
  expect(existsSync(f.dir)).toBe(false);
});
it("首次准备中断后可以续办，只有完整且同属原店的数据允许接待，之后重启不受首次申请窗口限制", () => {
  const f = fresh();
  const started = f.begin()!;
  expect(started.fresh).toBe(true);
  expect(() => started.seal()).toThrow();
  expect(read(f.marker).phase).toBe("initializing");
  f.initialize();
  const retry = f.begin()!;
  expect(retry.fresh).toBe(true);
  retry.seal();
  const checkpoint = readFileSync(f.marker, "utf8");
  expect(checkpoint).not.toMatch(/password|私钥|隔离商家|merchant-agent|BEGIN |scrypt/);
  expect(read(f.marker).phase).toBe("ready");
  expect(f.begin(now + 86400000)?.fresh).toBe(false);
  expect(readFileSync(f.marker, "utf8")).toBe(checkpoint);
  expect(() => started.seal()).toThrow();
});
it.each([
  "products.json",
  "oauth.sqlite",
  "state.sqlite",
  "merchant-identity.json",
  "admin-credentials.json",
  A2A_SIGNING_KEY_FILE,
  "merchant-enrollments.json",
  "any-private-file",
])("拒绝在已有店铺目录初始化，不改动 %s", (name) => {
  const f = fresh();
  mkdirSync(f.dir);
  const old = join(f.dir, name);
  writeFileSync(old, "original-bytes");
  expect(() => f.begin()).toThrow();
  expect(readFileSync(old, "utf8")).toBe("original-bytes");
  expect(existsSync(f.marker)).toBe(false);
  expect(existsSync(f.bootstrap)).toBe(true);
});
it("错店名、错主体、无管理员材料、过期请求均不创建状态目录", () => {
  const f = fresh();
  expect(() => conversationInstall(f.config, { ...profile, name: "其他商家" }, now)).toThrow();
  expect(() => conversationInstall(f.config, { ...profile, agent_id: "foreign" }, now)).toThrow();
  expect(() => f.begin(now + 1800000)).toThrow();
  save(f.bootstrap, { merchant_id: "wrong", principal_id: agent, password_hash });
  expect(() => f.begin()).toThrow();
  rmSync(f.bootstrap);
  expect(() => f.begin()).toThrow();
  expect(existsSync(f.dir)).toBe(false);
});
it.each([
  "identity",
  "key",
  "keyid",
  "catalog",
  "app",
  "removed_mode",
  "damaged_db",
  "empty_db",
  "other_store",
  "other_account",
  "missing_products",
  "symbolic_link",
  "missing_marker",
])("完成开店后身份或数据异常时拒绝重建 %s", (mode) => {
  const f = fresh();
  f.complete();
  const table = f.config.productsFile!;
  if (mode === "identity")
    save(merchantIdentityPath(f.dir), { ...read(merchantIdentityPath(f.dir)), owner_id: "other" });
  if (mode === "key") {
    rmSync(f.key);
    loadOrCreateA2aSigningIdentity(f.dir, origin);
  }
  if (mode === "keyid") save(f.key, { ...read(f.key), keyid: "unverified" });
  if (mode === "catalog") f.config.catalogUrl = "https://different.example";
  if (mode === "app") f.opening.app_id = "wbapp_other";
  if (mode === "removed_mode") delete f.config.conversationEntry;
  if (mode === "damaged_db") writeFileSync(join(f.dir, "state.sqlite"), "damaged");
  if (mode === "empty_db") {
    const file = join(f.dir, "state.sqlite");
    rmSync(file);
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE unrelated(id TEXT)");
    db.close();
  }
  if (mode === "other_store") save(table, { ...read(table), merchant_id: "foreign-catalog-owner" });
  if (mode === "other_account") {
    const db = new DatabaseSync(join(f.dir, "oauth.sqlite"));
    const store = new MerchantOAuthStore({ db });
    store.issueTokenPair({
      client_id: "test",
      scope: "merchant:read",
      merchant_id: "other",
      principal_id: agent,
    });
    db.close();
  }
  if (mode === "missing_products") rmSync(table);
  if (mode === "symbolic_link") {
    renameSync(table, table + ".moved");
    symlinkSync(table + ".moved", table);
  }
  if (mode === "missing_marker") rmSync(f.marker);
  expect(() => f.begin()).toThrow();
  if (mode === "missing_products") expect(existsSync(table)).toBe(false);
  if (mode === "missing_marker") expect(existsSync(f.marker)).toBe(false);
});
it("初始化中的目录出现商品或接入记录时，不自动接管", () => {
  const f = fresh();
  f.begin();
  f.initialize();
  const table = f.config.productsFile!;
  const empty = read(table);
  save(table, { ...empty, products: [{ sku: "real" }] });
  expect(() => f.begin()).toThrow();
  save(table, empty);
  save(join(f.dir, "merchant-enrollments.json"), { version: 1, sessions: [], consumed: [] });
  expect(() => f.begin()).toThrow();
});
