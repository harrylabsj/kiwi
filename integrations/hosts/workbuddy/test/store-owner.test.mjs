import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifyStoreOwner, ownerDirectory } from "../kiwi-merchant-instance-stdio/store-owner.mjs";

const a = "sha256:" + "a".repeat(64),
  b = "sha256:" + "b".repeat(64);
const origin = "https://shop.app.workbuddy.host";
function fixture() {
  const view = {
    status: "published",
    workbuddy_account_ref: a,
    merchant_id: "shop",
    deployment_ref: b,
    intent_digest: a,
    opening_id: "opn_" + "x".repeat(32),
    installation: { app_id: "app", runtime_origin: origin },
  };
  const openingRef =
    "sha256:" +
    createHash("sha256")
      .update(JSON.stringify(["kiwi.opening-resume.v1", "shop", view.opening_id, a]))
      .digest("hex");
  const app = { accountScope: a, openingRef, appId: "app", origin, newStore: false };
  const providers = {
    currentAccount: async () => a,
    verifiedApplication: async () => app,
    catalogIdentity: async () => ({
      accountScope: a,
      merchantId: "shop",
      origin: "https://catalog.example",
      ownerFetch: async () => ({ status: 200, json: async () => view }),
    }),
  };
  return { app, providers, view };
}
test("原账号换设备，依据目录原单和原应用核实，无需设备的旧请求编号", async () => {
  const { app, providers } = fixture();
  assert.deepEqual(await verifyStoreOwner(providers), {
    scope: a,
    appId: app.appId,
    origin,
    openingRef: app.openingRef,
    merchantId: "shop",
  });
});
test("即使同一商家登录且有应用管理权，也不能替代开店账号", async () => {
  const { providers, view } = fixture();
  view.workbuddy_account_ref = b;
  providers.originalOwner = async () => assert.fail();
  assert.deepEqual(await verifyStoreOwner(providers), { code: "WORKBUDDY_ACCOUNT_MISMATCH" });
});
test("历史店只接受原始部署证明，损坏的绑定不回退", async () => {
  const { providers, view, app } = fixture();
  delete view.workbuddy_account_ref;
  await assert.rejects(verifyStoreOwner(providers));
  providers.originalOwner = async () => ({ ...app, originalDeployment: true });
  assert.equal((await verifyStoreOwner(providers)).scope, a);
  providers.originalOwner = async () => ({ ...app, originalDeployment: true, accountScope: b });
  assert.equal((await verifyStoreOwner(providers)).code, "WORKBUDDY_ACCOUNT_MISMATCH");
  view.workbuddy_account_ref = null;
  await assert.rejects(verifyStoreOwner(providers));
});
test("跨店、撤权、原单变化、核验期间换号均停止", async () => {
  for (const change of [
    ({ app }) => (app.origin = "https://other.app.workbuddy.host"),
    ({ app }) => (app.openingRef = b),
    ({ app }) => (app.appId = "foreign"),
    ({ view }) => (view.status = "needs_review"),
    ({ view }) => (view.merchant_id = "other"),
    ({ providers }) =>
      (providers.verifiedApplication = async () => {
        throw Error("revoked");
      }),
    ({ providers, app }) => {
      let active = a;
      providers.currentAccount = async () => active;
      providers.verifiedApplication = async () => {
        active = b;
        return app;
      };
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(verifyStoreOwner(f.providers));
  }
});
test("同机账号目录独立，不借用旧目录或跟随软链接", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "owner-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = ownerDirectory(dir, a);
  writeFileSync(join(first, "token.enc"), "dummy");
  assert.equal(existsSync(join(ownerDirectory(dir, b), "token.enc")), false);
  symlinkSync(first, join(dir, "owner-" + "c".repeat(64)));
  assert.throws(() => ownerDirectory(dir, "sha256:" + "c".repeat(64)));
  assert.throws(() => ownerDirectory(dir, "../other"));
});

test("历史回调的商家或名片绑定不匹配时拒绝", async () => {
  const { providers, view, app } = fixture();
  delete view.workbuddy_account_ref;
  const identity = await providers.catalogIdentity();
  const bindingRef = "bound_" + "a".repeat(64);
  providers.catalogIdentity = async () => ({
    ...identity,
    historicalCard: { binding_ref: bindingRef, origin },
  });
  const record = { ...app, originalDeployment: true, merchantId: "shop", bindingRef };
  for (const patch of [
    { merchantId: "other" },
    { bindingRef: undefined },
    { bindingRef: "bound_" + "b".repeat(64) },
  ]) {
    providers.originalOwner = async () => ({ ...record, ...patch });
    await assert.rejects(verifyStoreOwner(providers));
  }
  providers.originalOwner = async () => record;
  assert.equal((await verifyStoreOwner(providers)).scope, a);
});
