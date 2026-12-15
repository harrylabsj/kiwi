/** Private bridge for authenticated platform providers. These are normalized
 * provider records, not a public WorkBuddy endpoint or model input. */
import { createHash } from "node:crypto";

// A private continuity check only. No app address or identifier is returned
// to the conversation, and a digest alone cannot establish management rights.
export function reservedApplicationDigest(app) {
  return "sha256:" + createHash("sha256").update(JSON.stringify([
    "kiwi.reserved-application.v1", app.accountScope, app.openingRef, app.appId, app.origin,
  ])).digest("hex");
}

const digest = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const cursor = value => typeof value === "string" && value.length > 0 && value.length <= 1024 &&
  !/[\p{Cc}\s]/u.test(value);
const origin = value => typeof value === "string" &&
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(value);
function check(ok) {
  if (!ok) throw Error("ACCOUNT_STORES_UNVERIFIED");
}

// Never infer an empty account from an empty task, a short page or a lost cursor.
export async function accountApplications(readPage, accountScope) {
  check(digest(accountScope));
  const ids = new Set(), origins = new Set(), cursors = new Set(), stores = [];
  let snapshot, total, next = null;
  do {
    check(cursors.size < 1000 && !cursors.has(next));
    cursors.add(next);
    const page = await readPage(Object.freeze({cursor:next, snapshot: snapshot ?? null}));
    check(page?.scope === "account" && page.accountScope === accountScope &&
      cursor(page.snapshot) && Number.isSafeInteger(page.total) && page.total >= 0 && page.total <= 100000 &&
      Array.isArray(page.items) && (page.next === null || (cursor(page.next) && page.items.length > 0)));
    snapshot ??= page.snapshot;
    total ??= page.total;
    check(page.snapshot === snapshot && page.total === total && ids.size + page.items.length <= total);
    for (const row of page.items) {
      check(id(row?.appId) && !ids.has(row.appId) && row.accountScope === accountScope);
      ids.add(row.appId);
      if (row.kind === "other") {
        check(row.openingRef === undefined);
        continue;
      }
      check(["merchant","reserved"].includes(row.kind) && origin(row.origin) && !origins.has(row.origin) &&
        typeof row.canManage === "boolean" && (row.openingRef === undefined || digest(row.openingRef)) &&
        (row.kind !== "reserved" || digest(row.openingRef)));
      origins.add(row.origin);
      stores.push(Object.freeze({appId:row.appId, origin:row.origin, kind:row.kind,
        openingRef:row.openingRef, canManage:row.canManage}));
    }
    next = page.next;
    if (next !== null) check(ids.size < total);
  } while (next !== null);
  check(ids.size === total);
  return Object.freeze(stores);
}

export function managedApplication(stores, app) {
  const row = stores.find(item => item.appId === app?.appId);
  check(row && row.origin === app.origin && row.canManage && app.canManage === true &&
    row.openingRef === app.openingRef && digest(row.openingRef) &&
    stores.filter(item => item.openingRef === row.openingRef).length === 1);
  return row;
}

// Only the original placeholder may be left out while counting existing stores.
// A pending Catalog reference on its own is insufficient to exclude an app.
// `identityEnrollment: true` is the platform's explicit declaration that this
// host wires the trusted pre-registration enrollment round trip. Only that
// declaration, and only on the application-free read-only account scan, may an
// explicit null stand for "no verified Catalog identity yet".
export function createPlatformInventory({currentAccount, readPage, lookupCatalog, originalApplication,
  readApplication, identityEnrollment}) {
  check(identityEnrollment === undefined || identityEnrollment === true);
  async function inspect(requireApplication) {
    const accountScope = await currentAccount();
    const stores = await accountApplications(readPage, accountScope);
    let app;
    if (requireApplication) {
      app = structuredClone(await originalApplication());
      check(app?.accountScope === accountScope && typeof app.newStore === "boolean");
      const row = managedApplication(stores, app);
      check(row.kind === (app.newStore ? "reserved" : "merchant"));
    }
    let catalog;
    if (!app || app.newStore) {
      catalog = structuredClone(await lookupCatalog());
      // An explicit null certifies only that the platform has no verified
      // Catalog identity for this account yet, and is honored solely on the
      // declared pre-registration read-only branch: no application, enrollment
      // wired. A missing or malformed reply is never converted into "no
      // identity" or "no record"; verifiedApplication, the submitted lookup
      // and the first reservation still require the full authenticated record,
      // and the authenticated lookup vetoes creation once the merchant
      // identity exists.
      check(catalog === null
        ? identityEnrollment === true && !app
        : (catalog.accountScope === accountScope &&
          catalog.account?.email_verified === true && id(catalog.account.merchant_id)));
    }
    let reservedApplication;
    if (catalog?.catalog_store_state === "pending" && digest(catalog.opening_ref) &&
        stores.some(item => item.kind === "reserved" && item.openingRef === catalog.opening_ref)) {
      const original = app ?? structuredClone(await originalApplication());
      check(original?.accountScope === accountScope && original.newStore === true &&
        original.openingRef === catalog.opening_ref && managedApplication(stores, original).kind === "reserved");
      reservedApplication = reservedApplicationDigest(original);
    }
    if (!app && stores.length === 0 && catalog?.catalog_store_state === "pending" && digest(catalog.opening_ref)) {
      // The allocation journal can lead the paginated list. Only an explicit
      // absence permits a first reservation. A missing reply is not absence.
      check(await originalApplication() === null);
    }
    if (app?.newStore) check(reservedApplication);
    check(await currentAccount() === accountScope);
    return {
      accountScope,
      ...(app ? {appId:app.appId,origin:app.origin,openingRef:app.openingRef,
        newStore:app.newStore,persistentStorage:app.persistentStorage,a2a:app.a2a} : {}),
      storeInventory: {scope:"account",complete:true,accountScope,existingStores:stores.length-Number(!!reservedApplication),
        ...(reservedApplication ? {reservedApplication} : {}),
        ...(catalog ? {catalog} : {})},
    };
  }
  // Only for a previously submitted application. Never supply a store count
  // from this path. Look up the live record on every call, even after restart.
  async function submitted() {
    const accountScope = await currentAccount();
    const app = structuredClone(await originalApplication());
    check(digest(accountScope) && app?.accountScope === accountScope && id(app.appId) &&
      origin(app.origin) && digest(app.openingRef) && typeof app.newStore === "boolean" && app.canManage === true);
    const result = await readApplication(Object.freeze({accountScope, appId:app.appId}));
    check(result?.scope === "application" && result.accountScope === accountScope &&
      result.openingMatches === 1 && result.item?.accountScope === accountScope &&
      result.item.canManage === true && result.item.kind === (app.newStore ? "reserved" : "merchant"));
    managedApplication([result.item], app);
    if (app.newStore) {
      const catalog = await lookupCatalog();
      check(catalog?.accountScope === accountScope && catalog.account?.email_verified === true &&
        id(catalog.account.merchant_id) && catalog.catalog_store_state === "pending" &&
        catalog.opening_ref === app.openingRef);
    }
    check(await currentAccount() === accountScope);
    return {accountScope, appId:app.appId, origin:app.origin, openingRef:app.openingRef,
      newStore:app.newStore, persistentStorage:app.persistentStorage, a2a:app.a2a};
  }
  return {
    ...(typeof readApplication === "function" ? {verifiedSubmittedApplication:submitted} : {}),
    verifiedAccountStores: () => inspect(false),
    verifiedApplication: () => inspect(true),
  };
}
