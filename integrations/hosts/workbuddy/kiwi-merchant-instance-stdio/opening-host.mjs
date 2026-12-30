/** Private host library. No CLI entry point, account lookup, deployment or
 * permission issuance. The platform integration owns all of those decisions.
 * A workspace marker alone has no authority, even if every local hash matches.
 * The Kiwi merchant identity (catalogOpening) may be resolved per call: while
 * the merchant has none, only the trusted host's own enrollment callback may
 * run the browser registration/login round trip, and the identical opening
 * request resumes afterwards through the same verification chain. */
import { ownerDirectory, ownerEnvironment, signedOperation } from "./store-owner.mjs";
import { reservedApplicationDigest } from "./opening-inventory.mjs";
export { createPlatformInventory } from "./opening-inventory.mjs";
// Direct-callable factories wiring the real Catalog connector identity protocol
// and the authenticated service-status read into createOpeningHost /
// createPlatformInventory. Defined in opening-identity.mjs.
export { createConnectedOpeningHost, createConnectedPlatformInventory, createWorkBuddyStoreHost } from "./opening-identity.mjs";
import { publishedRelease } from "./opening-release.mjs";
import { catalogSession } from "./opening-catalog.mjs";
import { spawnSync } from "node:child_process";
import { supportsMerchantOpening } from "../../../../scripts/lib/merchant-opening-package.mjs";
import { installationState, openingReadiness } from "./opening-readiness.mjs";
import { readAdapterReceipt } from "./opening-result.mjs";
import { ownerTarget, waitForOwner } from "./opening-owner.mjs";
import { createHash, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { isAbsolute, join, sep } from "node:path";
import { resolveBoundDirectory } from "../kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/resolve-upgrade-target.mjs";

const hash = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");
const validHash = (v) => typeof v === "string" && /^sha256:[0-9a-f]{64}$/.test(v);
const hostOrigin = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/;
const validApp = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const ttl = 30 * 60000;
class Hold extends Error {}
function requireMatch(condition, code = "OPENING_NOT_VERIFIED") {
  if (!condition) throw new Hold(code);
}
function read(file) {
  const stat = lstatSync(file);
  requireMatch(
    stat.isFile() && stat.nlink === 1 && stat.size <= 64 * 1024 * 1024,
    "INVALID_ARTIFACT",
  );
  return readFileSync(file);
}
function document(file) {
  return JSON.parse(read(file).toString("utf8"));
}
function tree(root) {
  const entries = [];
  function visit(dir, prefix) {
    requireMatch(lstatSync(dir).isDirectory(), "INVALID_ARTIFACT");
    for (const name of readdirSync(dir)) {
      requireMatch(!/[\p{Cc}\\]/u.test(name), "INVALID_ARTIFACT");
      const path = join(dir, name),
        key = prefix + name;
      if (lstatSync(path).isDirectory()) visit(path, key + "/");
      else entries.push(key + "\0" + hash(read(path)));
    }
  }
  visit(root, "");
  return hash(entries.sort().join("\n"));
}
function verifyProgram(release) {
  requireMatch(
    release && typeof release.directory === "string" && isAbsolute(release.directory) && validHash(release.artifactSha256),
    "RELEASE_NOT_VERIFIED",
  );
  const dir = realpathSync(release.directory);
  const manifest = document(join(dir, "build-manifest.json"));
  const pkg = document(join(dir, "package.json"));
  requireMatch(
    manifest.artifact_kind === "kiwi-merchant-cloud-package" &&
      manifest.artifact_sha256 === release.artifactSha256 &&
      pkg.name === "@harrylabsj/kiwi-merchant-cloud" &&
      pkg.version === manifest.runtime_version &&
      pkg.version === release.version &&
      /^\d+\.\d+\.\d+$/.test(release.version) &&
      Array.isArray(manifest.files),
    "RELEASE_NOT_VERIFIED",
  );
  if (release.published) {
    const { sourceCommit, count, bytes } = release.published;
    requireMatch(!Object.hasOwn(manifest,"local_test_only") && manifest.source_commit === sourceCommit &&
      manifest.file_count === count && manifest.files.length === count && manifest.total_bytes === bytes &&
      manifest.files.reduce((sum, file) => sum + file.size, 0) === bytes, "RELEASE_NOT_VERIFIED");
  }
  const paths = new Set();
  const entries = manifest.files.map((item) => {
    requireMatch(
      typeof item.path === "string" &&
        !/[\p{Cc}\\]/u.test(item.path) &&
        item.path.split("/").every((part) => part && part !== "." && part !== "..") &&
        !paths.has(item.path) &&
        validHash(item.sha256),
      "RELEASE_NOT_VERIFIED",
    );
    paths.add(item.path);
    const path = join(dir, item.path);
    requireMatch(realpathSync(path) === path, "RELEASE_NOT_VERIFIED");
    const bytes = read(path);
    requireMatch(bytes.length === item.size && hash(bytes) === item.sha256, "RELEASE_NOT_VERIFIED");
    return item.path + "\0" + item.sha256;
  });
  requireMatch(
    ["index.js", "prepare.mjs", "package.json", "deployment-lock.json", "app/cloud/main.js"].every(
      (p) => paths.has(p),
    ) && hash(entries.sort().join("\n")) === release.artifactSha256,
    "RELEASE_NOT_VERIFIED",
  );
  const nonempty = new Set(manifest.files.filter(item => item.size > 0).map(item => item.path));
  requireMatch(supportsMerchantOpening(pkg, nonempty), "OPENING_RELEASE_UNSUPPORTED");
  return dir;
}
// Only the trusted host can check account-wide store discovery. WorkBuddy's
// task-scoped inspect may return an empty list even for an existing merchant.
// The current reserved placeholder is excluded from existing Kiwi stores.
function requireNewStore(verified, reviewing = false) {
  const inventory = verified?.storeInventory;
  requireMatch(
    validHash(verified?.accountScope) && inventory && inventory.scope === "account" && inventory.complete === true &&
      inventory.accountScope === verified.accountScope &&
      Number.isSafeInteger(inventory.existingStores) && inventory.existingStores >= 0,
    "ACCOUNT_STORES_UNVERIFIED",
  );
  requireMatch(inventory.existingStores === 0,
    inventory.existingStores === 1 ? "EXISTING_STORE" : "CHOOSE_ORIGINAL_STORE");
  // An authenticated Catalog lookup can veto creation. It can never replace
  // the independent, complete WorkBuddy account inventory above.
  if (Object.hasOwn(inventory, "reservedApplication")) {
    requireMatch(validHash(inventory.reservedApplication) && inventory.catalog?.catalog_store_state === "pending" &&
      validHash(inventory.catalog.opening_ref), "CHECK_ORIGINAL_OPENING");
  }
  const original = verified.confirmedOpening;
  if (!Object.hasOwn(inventory,"catalog")) {
    requireMatch(original === undefined, "CHECK_ORIGINAL_OPENING");
    return;
  }
  const evidence = inventory.catalog;
  requireMatch(evidence?.accountScope === verified.accountScope &&
    evidence.account?.email_verified === true && validApp(evidence.account.merchant_id),
    "ACCOUNT_STORES_UNVERIFIED");
  const state = evidence.catalog_store_state;
  if (state === "multiple") throw new Hold("CHOOSE_ORIGINAL_STORE");
  if (state === "recoverable") throw new Hold("EXISTING_STORE");
  if (state === "history") throw new Hold("ORIGINAL_STORE_HISTORY");
  // The private host must independently load the owner's fixed original request.
  // A pending status or a connector reference alone cannot select an application.
  if (original !== undefined) {
    requireMatch(state === "pending" && original?.status === "awaiting_deployment" &&
      original.merchant_id === evidence.account.merchant_id && validHash(original.intent_digest) &&
      typeof original.opening_id === "string" && /^opn_[A-Za-z0-9_-]{32}$/.test(original.opening_id) &&
      typeof original.profile?.name === "string" && original.profile.name.length > 0 &&
      (original.batch === null || validHash(original.batch?.digest)) &&
      Number.isSafeInteger(original.consent_expires_at) && original.consent_expires_at * 1000 > Date.now() &&
      evidence.opening_ref === hash(JSON.stringify([
        "kiwi.opening-resume.v1", original.merchant_id, original.opening_id, original.intent_digest,
      ])), "CHECK_ORIGINAL_OPENING");
    return hash(JSON.stringify(["catalog-opening-v1", verified.accountScope, evidence.opening_ref,
      original.profile.name, original.batch?.digest ?? null, original.batch?.visible_sheet ?? null]));
  }
  if (reviewing && state === "pending") return;
  if (state === "pending" || state === "intent_only") throw new Hold("CHECK_ORIGINAL_OPENING");
  requireMatch(state === "no_catalog_record", "ACCOUNT_STORES_UNVERIFIED");
  return hash(JSON.stringify(["catalog-account-v1", verified.accountScope, evidence.account.merchant_id]));
}

function inspectTarget(workspace, verified, receiptOnly, openingNew) {
  requireMatch(
    verified &&
      (verified.newStore === true || (receiptOnly && verified.newStore === false)) &&
      verified.persistentStorage === true &&
      verified.a2a === true &&
      validHash(verified.accountScope) &&
      validApp(verified.appId) &&
      typeof verified.origin === "string" &&
      hostOrigin.test(verified.origin),
    "HOST_VERIFICATION_REQUIRED",
  );
  const catalogAccount = openingNew ? requireNewStore(verified) : undefined;
  let app;
  try {
    app = resolveBoundDirectory({ workspace, appId: verified.appId, origin: verified.origin },
      { observationOnly: !openingNew });
  } catch (error) {
    if (["TARGET_DIRECTORY_CONFLICT", "TARGET_BINDINGS_UNVERIFIED"].includes(error.message))
      throw new Hold(error.message);
    throw error;
  }
  const marker = join(
    app.workspace,
    "." + (app.app_id.startsWith("wbapp_") ? app.app_id : "wbapp_" + app.app_id) + ".genie",
  );
  // WorkBuddy can update non-identity fields in the marker after publication.
  // The binding is appId + canonical local directory; the marker is never a grant.
  read(marker);
  const target = hash(
    JSON.stringify([verified.accountScope, app.app_id, app.origin, app.workspace, app.local_dir]),
  );
  return { ...app, target, accountScope: verified.accountScope, catalogAccount, openingRef:verified.openingRef,
    reservedApplication: openingNew && verified.newStore ? reservedApplicationDigest(verified) : undefined,
    confirmedOpening: openingNew ? verified.confirmedOpening : undefined };
}
// Apply the same platform evidence checks on every read, including the
// interval between readiness and the first private desktop handoff.
function matchesDeployment(evidence, app, record) {
  return evidence?.appId === app.app_id && evidence.origin === app.origin &&
    evidence.accountScope === app.accountScope && evidence.reused === true &&
    evidence.digest === record.digest &&
    (!Object.hasOwn(evidence, "version") || evidence.version === record.version);
}
// A URL or identical application bytes can survive a second deployment.
// This comparison value never travels to a model, worksheet or desktop adapter.
function deploymentReference(app, installed, artifact) {
  requireMatch(validHash(app.openingRef) && validHash(artifact) &&
    validApp(installed.deploymentId) && Number.isSafeInteger(installed.generation) &&
    installed.generation > 0 && Number.isSafeInteger(installed.serviceEpoch) && installed.serviceEpoch > 0,
    "DEPLOYMENT_NOT_VERIFIED");
  return hash(JSON.stringify(["kiwi.opening-deployment.v1", app.openingRef, app.app_id,
    app.origin, installed.deploymentId, installed.generation, installed.serviceEpoch, artifact]));
}
const defaultCatalog = "https://catalog.kiwi.harrylabsj.com";
function preparedConfig(dir, app, name, catalogOrigin) {
  const config = document(join(dir, "cloud.config.json")),
    o = config.workbuddy_opening;
  const profile = read(join(dir, "pilot", "merchant.yaml")).toString("utf8");
  const owner = o?.runtime_owner;
  requireMatch(
    o &&
      Object.keys(o).sort().join() === "app_id,created_at,origin,runtime_owner,store_name" &&
      o.app_id === app.app_id &&
      o.origin === app.origin &&
      o.store_name === name &&
      /^merchant-[a-f0-9]{32}$/.test(owner) &&
      Number.isFinite(Date.parse(o.created_at)) &&
      config.public_origin === app.origin &&
      config.workbuddy_entry === "conversation" &&
      config.data_dir === "/workspace/.kiwi-runtime" &&
      config.products_file === "/workspace/.kiwi-runtime/products.json" &&
      config.profile === "pilot/merchant.yaml" &&
      config.a2a_auth === "signature" &&
      !config.sample &&
      !config.allow_insecure_catalog &&
      config.catalog_url === catalogOrigin &&
      profile.includes("\nowner_id: " + owner + "\n") &&
      profile.includes("\nagent_id: merchant-agent:" + owner + "\n") &&
      profile.includes("\nname: " + JSON.stringify(name) + "\n"),
    "INSTALLATION_MISMATCH",
  );
  const age = Date.now() - Date.parse(o.created_at);
  requireMatch(age >= 0 && age < ttl, "OPENING_EXPIRED");
  return o;
}
function checkBootstrap(dir, opening, password) {
  const data = document(join(dir, "admin-bootstrap.json"));
  const match = /^scrypt\$16384\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/.exec(
    data.password_hash,
  );
  requireMatch(
    match &&
      password.length === 43 &&
      data.merchant_id === opening.runtime_owner &&
      data.principal_id === "merchant-agent:" + opening.runtime_owner &&
      timingSafeEqual(
        scryptSync(password, match[1], 32, { N: 16384 }),
        Buffer.from(match[2], "base64url"),
      ),
    "CREDENTIAL_MISMATCH",
  );
}
async function guarded(run) {
  try {
    return await run();
  } catch (e) {
    return { status: "blocked", code: e instanceof Hold ? e.message : "CHECK_ORIGINAL_OPENING" };
  }
}

function openingInput(input) {
  requireMatch(
    input &&
      Object.getPrototypeOf(input) === Object.prototype &&
      Object.keys(input).every(
        (k) => k === "storeName" || k === "workbook" || k === "worksheet",
      ) &&
      typeof input.storeName === "string" &&
      input.storeName === input.storeName.trim() &&
      input.storeName.length > 0 &&
      input.storeName.length <= 80 &&
      !/[\p{Cc}]/u.test(input.storeName) &&
      (!Object.hasOwn(input, "worksheet") ||
        (Object.hasOwn(input, "workbook") &&
          typeof input.worksheet === "string" &&
          input.worksheet.trim() &&
          input.worksheet.length <= 128 &&
          !/[\p{Cc}]/u.test(input.worksheet))) &&
      (!Object.hasOwn(input, "workbook") ||
        (typeof input.workbook === "string" && isAbsolute(input.workbook))),
    "INVALID_OPENING_REQUEST",
  );
  return Object.freeze({ ...input });
}

function matchPlaceholder(previous, current) {
  requireMatch(previous === undefined || previous === current, "CHECK_ORIGINAL_OPENING");
}

function matchReservation(expected, actual) {
  matchPlaceholder(expected.reservedApplication, actual.reservedApplication);
  requireMatch(expected.accountScope === actual.accountScope &&
    expected.catalogAccount === actual.catalogAccount, "ACCOUNT_STORES_UNVERIFIED");
  requireMatch(Date.now() < expected.expires, "OPENING_EXPIRED");
}

/** Host-only methods. Providers must obtain current account/application evidence
 * independently. Never implement them using model supplied fields or local markers. */
export function createOpeningHost(host) {
  const fromSession = host && Object.hasOwn(host, "cloudSession") ? publishedRelease(host.cloudSession) : undefined;
  const hasRelease = () => fromSession ? !("verifiedRelease" in host) : typeof host.verifiedRelease === "function";
  const staticCenter = host && Object.hasOwn(host, "catalogOpening") ? catalogSession(host.catalogOpening) : undefined;
  // The merchant identity is resolved per call, not captured once: the merchant
  // may complete the Kiwi registration/login round trip between two calls. The
  // provider returns null only to certify that no verified identity exists for
  // this trusted session yet; any failure to determine it must throw.
  const identityProvider = host && typeof host.catalogIdentity === "function" ? host.catalogIdentity : undefined;
  let center = staticCenter;
  let centerSettings;
  let centerFingerprint;
  async function withCenter() {
    if (!identityProvider) return center;
    requireMatch(!staticCenter, "HOST_VERIFICATION_REQUIRED");
    const settings = await identityProvider();
    requireMatch(settings === null || (settings && typeof settings === "object" && !Array.isArray(settings)),
      "HOST_VERIFICATION_REQUIRED");
    if (settings === null) {
      center = undefined;
      centerSettings = undefined;
      centerFingerprint = undefined;
      return undefined;
    }
    // Re-querying must not rebuild the session while it is the same identity:
    // the session pins the review state that later steps of one flow verify
    // against. Only a different identity replaces it.
    const fingerprint = JSON.stringify([
      settings.origin, settings.requestId, settings.accountScope, settings.merchantId,
    ]);
    if (center && centerFingerprint === fingerprint) return center;
    center = undefined;
    centerSettings = undefined;
    centerFingerprint = undefined;
    const session = catalogSession(settings);
    // Validates the trusted settings eagerly (origin, requestId, accountScope,
    // merchantId, ownerFetch, presentReview) before any state is touched.
    if (typeof session.origin !== "string" || !session.origin.startsWith("https://"))
      throw new Hold("HOST_VERIFICATION_REQUIRED");
    center = session;
    centerSettings = settings;
    centerFingerprint = fingerprint;
    return session;
  }
  // State-managing entries refuse to run while the merchant identity is
  // missing. Legacy hosts without the provider keep their original behavior.
  async function requireSession() {
    const session = await withCenter();
    requireMatch(Boolean(session) || !identityProvider, "IDENTITY_ENROLLMENT_REQUIRED");
    return session;
  }
  // Only the private Catalog session selects the store directory service.
  // Legacy preparations always targeted production; never adopt an old
  // journal as evidence for a different environment.
  const catalogOrigin = () => center ? center.origin : defaultCatalog;
  function checkCatalog(record) {
    const expected = catalogOrigin();
    requireMatch(Object.hasOwn(record, "catalogOriginDigest")
      ? record.catalogOriginDigest === hash(expected)
      : expected === defaultCatalog, "CHECK_ORIGINAL_OPENING");
  }
  // No app, workspace, file, deployment or credential is needed for this
  // private pre-allocation check. Never accept a model-supplied inventory.
  async function accountEvidence() {
    requireMatch(typeof host?.verifiedAccountStores === "function", "ACCOUNT_STORES_UNVERIFIED");
    let evidence;
    try { evidence = await host.verifiedAccountStores(); }
    catch { throw new Hold("ACCOUNT_STORES_UNVERIFIED"); }
    return evidence;
  }
  async function accountSnapshot(continuation = false) {
    const raw = await accountEvidence();
    const evidence = center && continuation ? await center.verified(raw) : raw;
    const catalogAccount = requireNewStore(evidence);
    return { accountScope: evidence.accountScope, catalogAccount, confirmedOpening: evidence.confirmedOpening,
      reservedApplication: evidence.storeInventory.reservedApplication };
  }
  async function openingRelease(reservation) {
    let release;
    try {
      requireMatch(hasRelease(), "RELEASE_NOT_VERIFIED");
      release = { ...await (fromSession
        ? fromSession(Boolean(center && reservation?.confirmedOpening))
        : host.verifiedRelease()) };
    }
    catch { throw new Hold("RELEASE_NOT_VERIFIED"); }
    if (reservation) requireMatch(
      release.artifactSha256 === reservation.artifact && release.version === reservation.version,
      "OPENING_RELEASE_CHANGED",
    );
    const source = verifyProgram(release);
    return { release, source };
  }

  async function checkAccount(...args) {
    return guarded(async () => {
      requireMatch(!args.length, "INVALID_OPENING_REQUEST");
      await accountSnapshot();
      return { status: "no_existing_store" };
    });
  }

  // Before a placeholder exists: no workspace access, selection, credential
  // or platform mutation. Only the original host process can continue.
  async function prepareRequest(request, withReview, extra, prior) {
    return guarded(async () => {
      requireMatch(!extra.length, "INVALID_OPENING_REQUEST");
      await requireSession();
      const input = openingInput(request);
      let raw = await accountEvidence();
      const catalogAccount = requireNewStore(raw, Boolean(center && withReview));
      if (center && withReview && !prior) {
        requireMatch(raw.storeInventory.reservedApplication || typeof host.reserveOriginalApplication === "function",
          "HOST_VERIFICATION_REQUIRED");
      }
      let account = { accountScope: raw.accountScope, catalogAccount, confirmedOpening: raw.confirmedOpening };
      let digest, rows, visibleSheet, recheckWorkbook;
      if (input.workbook) {
        const { inspectOpeningWorkbook } = await import(new URL("./cli.mjs", import.meta.url).href);
        const inspection = inspectOpeningWorkbook(input.workbook, input.worksheet);
        if (inspection.report.status !== "checked") return inspection.report;
        digest = inspection.digest;
        rows = inspection.report.rows.length;
        visibleSheet = inspection.visibleSheet;
        if (input.worksheet !== undefined)
          requireMatch(Number.isSafeInteger(visibleSheet) && visibleSheet > 0 && visibleSheet <= 128, "CHECK_FILE");
        requireMatch(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest), "CHECK_FILE");
        recheckWorkbook = () => {
          const fresh = inspectOpeningWorkbook(input.workbook, input.worksheet);
          requireMatch(fresh.report.status === "checked" && fresh.digest === digest &&
            fresh.visibleSheet === visibleSheet, "CHECK_FILE");
        };
      }
      // Reject an incompatible cloud package before requesting owner consent.
      const { release } = await openingRelease();
      if (center || fromSession) {
        // Both release providers can take time. Check the account and the
        // selected file again before requesting a decision on the draft.
        requireMatch(center, "HOST_VERIFICATION_REQUIRED");
        const fresh = await accountEvidence();
        requireMatch(fresh.accountScope === account.accountScope &&
          requireNewStore(fresh, withReview) === catalogAccount, "ACCOUNT_STORES_UNVERIFIED");
        matchPlaceholder(raw.storeInventory.reservedApplication, fresh.storeInventory.reservedApplication);
        raw = fresh;
        recheckWorkbook?.();
      }
      if (center && !withReview) return { status: "ready_for_review", uploaded: false };
      if (center) {
        const hold = await center.review(raw, input.storeName, digest ? {
          digest: "sha256:" + digest, rows, ...(visibleSheet ? { visible_sheet: visibleSheet } : {}),
        } : null, Boolean(prior));
        if (hold) throw new Hold(hold);
        account = await accountSnapshot(true);
        matchPlaceholder(raw.storeInventory.reservedApplication, account.reservedApplication);
        // Resuming a prepared directory does not call the reservation provider.
        if (prior) recheckWorkbook?.();
      }
      if (account.confirmedOpening) {
        requireMatch(account.confirmedOpening.profile.name === input.storeName &&
          account.confirmedOpening.batch?.rows === rows && account.confirmedOpening.batch?.visible_sheet === visibleSheet &&
          (account.confirmedOpening.batch?.digest ?? null) === (digest ? "sha256:" + digest : null),
          "CHECK_ORIGINAL_OPENING");
      }
      const reservation = {
        ...account, digest, artifact: release.artifactSha256, version: release.version,
        prior, placeholder: release.placeholderSha256,
        expires: Date.now() + ttl,
      };
      let used = false;
      // Neither the file hash nor an authorization handle crosses JSON/IPC.
      // The host must separately establish permission to reserve the application.
      const result = { status: "ready_for_reservation", uploaded: false };
      Object.defineProperty(result, "openReservedStore", {
        async value(...args) {
          if (args.length) return { status: "blocked", code: "INVALID_OPENING_REQUEST" };
          if (used) return { status: "blocked", code: "CHECK_ORIGINAL_OPENING" };
          used = true;
          if (center && !prior) {
            const latest = await accountSnapshot(true);
            matchReservation(reservation, latest);
            // Keep the last file check synchronous and after all owner/account
            // I/O. The provider must still enforce identity, fees and idempotency.
            recheckWorkbook?.();
            const { accountScope, confirmedOpening: view } = latest;
            requireMatch(view.consent_expires_at * 1000 > Date.now(), "CHECK_ORIGINAL_OPENING");
            if (latest.reservedApplication) {
              // The platform already allocated the original placeholder. Never
              // invoke the allocator to recover a lost reply. drive() checks the
              // live account, management rights and workspace before any write.
              reservation.reservedApplication = latest.reservedApplication;
            } else {
              const openingRef = hash(JSON.stringify([
                "kiwi.opening-resume.v1", view.merchant_id, view.opening_id, view.intent_digest,
              ]));
              // New binding mode only: the verified owner view carries the
              // account ref checked by the catalog bridge; pass it through as
              // workbuddyAccountRef, equal to this accountScope. v1 views lack
              // the field and keep the historical two-argument call shape.
              const accountRef = view.workbuddy_account_ref;
              requireMatch(accountRef === undefined ||
                (typeof accountRef === "string" && validHash(accountRef) &&
                  accountRef === accountScope), "CHECK_ORIGINAL_OPENING");
              const reserved = await host.reserveOriginalApplication(Object.freeze({
                accountScope, openingRef,
                ...(accountRef === undefined ? {} : { workbuddyAccountRef: accountRef }),
              }));
              requireMatch(reserved === true, "CHECK_ORIGINAL_OPENING");
            }
          }
          return drive(input, false, reservation);
        },
      });
      return Object.freeze(result);
    });
  }
  function privateRoot() {
    const root = realpathSync(host.privateDir),
      stat = lstatSync(root);
    requireMatch(
      isAbsolute(host.privateDir) &&
        lstatSync(host.privateDir).isDirectory() &&
        stat.isDirectory() &&
        !(stat.mode & 0o077) &&
        (process.getuid?.() === undefined || stat.uid === process.getuid()),
      "PRIVATE_DIRECTORY_REQUIRED",
    );
    return root;
  }
  const pendingCustody = "custody-pending.json";
  function custodyReference(app, recordDigest) {
    requireMatch(validHash(app.openingRef) && validHash(recordDigest), "CHECK_ORIGINAL_OPENING");
    return hash(JSON.stringify(["kiwi.owner-custody.v1", app.openingRef, app.target, recordDigest]));
  }
  // A local journal can prohibit a second reservation, never authorize one.
  // Pin the bytes before any async account checks and compare under the lease.
  function priorPreparation() {
    if (host.privateDir == null) return;
    const dir = join(privateRoot(), "opening");
    const prior = lstatSync(dir, { throwIfNoEntry: false });
    if (!prior) return;
    requireMatch(prior.isDirectory() && !(prior.mode & 0o077) &&
      !lstatSync(join(dir, "submitted.json"), { throwIfNoEntry: false }),
      "CHECK_ORIGINAL_OPENING");
    const pending = !!lstatSync(join(dir, pendingCustody), { throwIfNoEntry: false });
    if (pending) requireMatch(typeof host.readCredentialReceipt === "function" &&
      !lstatSync(join(dir, "prepared.json"), { throwIfNoEntry: false }), "OWNER_CUSTODY_REQUIRED");
    const bytes = read(join(dir, pending ? pendingCustody : "prepared.json"));
    const record = JSON.parse(bytes.toString("utf8"));
    checkCatalog(record);
    requireMatch(validHash(record.catalogAccount) && record.intent?.privateOwner === true &&
      record.intent.withdrawn !== true, "CHECK_ORIGINAL_OPENING");
    if (pending) requireMatch(record.requireCustodyReceipt === true, "OWNER_CUSTODY_REQUIRED");
    return { dir, digest: hash(bytes), pending };
  }
  function applicationPin(ref, record, prepared) {
    requireMatch(validHash(ref), "CHECK_ORIGINAL_OPENING");
    return hash(JSON.stringify(["kiwi.submitted-application.v1", ref, record.target, record.digest, prepared]));
  }
  function submittedProof(root) {
    const dir = join(root, "opening");
    const folder = lstatSync(dir, {throwIfNoEntry:false});
    if (!folder) return;
    requireMatch(folder.isDirectory() && !(folder.mode & 0o077), "PRIVATE_DIRECTORY_REQUIRED");
    const path = join(dir, "submitted.json");
    if (!lstatSync(path, {throwIfNoEntry:false})) return;
    const bytes = read(path);
    const claim = JSON.parse(bytes.toString("utf8"));
    // Old journals never gain a shortcut based on their directory alone.
    if (!Object.hasOwn(claim,"applicationPin")) return;
    const raw = read(join(dir,"prepared.json"));
    const record = JSON.parse(raw.toString("utf8"));
    checkCatalog(record);
    requireMatch(validHash(claim.applicationPin) && validHash(record.catalogAccount) &&
      validHash(record.digest) && record.intent?.privateOwner === true &&
      claim.target === record.target && claim.digest === record.digest &&
      claim.prepared === hash(raw), "INSTALLATION_MISMATCH");
    return {claim, hash:hash(bytes)};
  }
  async function current(receiptOnly = false, openingNew = !receiptOnly) {
    if (fromSession && openingNew) requireMatch(center, "HOST_VERIFICATION_REQUIRED");
    requireMatch(
      typeof host.verifiedApplication === "function" &&
        hasRelease() &&
        typeof host.storeCredential === "function" &&
        typeof host.verifiedDeployment === "function" &&
        typeof host.startAdapter === "function",
      "HOST_VERIFICATION_REQUIRED",
    );
    const root = privateRoot();
    const proof = receiptOnly && !openingNew ? submittedProof(root) : undefined;
    const evidence = proof && typeof host.verifiedSubmittedApplication === "function"
      ? await host.verifiedSubmittedApplication()
      : await host.verifiedApplication();
    const verified = center && openingNew ? await center.verified(evidence) : evidence;
    if (center && openingNew) requireMatch(
      validHash(verified.openingRef) && verified.openingRef === verified.storeInventory.catalog.opening_ref,
      "CHECK_ORIGINAL_OPENING",
    );
    const app = inspectTarget(host.workspace, verified, receiptOnly, openingNew);
    requireMatch(root === privateRoot(), "PRIVATE_DIRECTORY_REQUIRED");
    if (proof) {
      const {claim} = proof;
      requireMatch(claim.target === app.target &&
        applicationPin(verified.openingRef, claim, claim.prepared) === claim.applicationPin &&
        submittedProof(root)?.hash === proof.hash, "INSTALLATION_MISMATCH");
    }
    requireMatch(
      root !== app.workspace &&
        !root.startsWith(app.workspace + sep) &&
        !app.workspace.startsWith(root + sep),
      "PRIVATE_DIRECTORY_REQUIRED",
    );
    return { app, dir: join(root, "opening") };
  }
  // Post-submission readback works even when the owner declined desktop
  // access. Never open the desktop adapter, recover tokens or resume writes.
  async function checkOriginalOpening(...args) {
    return guarded(async () => {
      requireMatch(!args.length, "INVALID_OPENING_REQUEST");
      await requireSession();
      requireMatch(center, "HOST_VERIFICATION_REQUIRED");
      const root = privateRoot();
      const proof = submittedProof(root);
      requireMatch(proof, "CHECK_ORIGINAL_OPENING");
      const {app,dir} = await current(true);
      const result = await center.originalStatus(app.accountScope,app.openingRef);
      if (result.status === "published") {
        const live = await host.verifiedDeployment();
        const prepared = document(join(dir,"prepared.json"));
        requireMatch(matchesDeployment(live, app, prepared) && prepared.digest === proof.claim.digest &&
          installationState(live) === "installed" &&
          deploymentReference(app,live,prepared.artifact) === result.deploymentRef,
          "DEPLOYMENT_NOT_VERIFIED");
      }
      const latest = await current(true);
      requireMatch(latest.dir === dir && latest.app.target === app.target &&
        latest.app.openingRef === app.openingRef && privateRoot() === root &&
        submittedProof(root)?.hash === proof.hash, "CHECK_ORIGINAL_OPENING");
      return {status:"checked",scope:"catalog_opening",opening_status:result.status,
        ...(result.signing ? {signing_pending:true} : {}),
        ...(result.controlReview ? {control_review_required:true} : {})};
    });
  }
  async function prepare(storeName, session) {
    return guarded(async () => {
      await requireSession();
      requireMatch(
        typeof storeName === "string" &&
          storeName === storeName.trim() &&
          storeName.length > 0 &&
          storeName.length <= 80 &&
          !/[\p{Cc}]/u.test(storeName),
        "INVALID_STORE_NAME",
      );
      const { app, dir } = await current();
      if (session) requireMatch(session.catalogAccount === app.catalogAccount, "ACCOUNT_STORES_UNVERIFIED");
      if (app.confirmedOpening)
        requireMatch(storeName === app.confirmedOpening.profile.name, "CHECK_ORIGINAL_OPENING");
      if (session?.reservation) matchReservation(session.reservation, app);
      if (session)
        requireMatch(session.target === app.target && session.dir === dir, "INSTALLATION_MISMATCH");
      const out = join(dir, "deployment"),
        record = join(dir, "prepared.json");
      const prior = lstatSync(dir, { throwIfNoEntry: false });
      if (prior) {
        requireMatch(
          prior.isDirectory() &&
            !(prior.mode & 0o077) &&
            lstatSync(record, { throwIfNoEntry: false })?.isFile(),
          "CHECK_ORIGINAL_OPENING",
        );
        const saved = document(record);
        checkCatalog(saved);
        requireMatch(
          saved.target === app.target && saved.digest === tree(out) && sameIntent(saved, session) &&
            (!saved.catalogAccount || saved.catalogAccount === app.catalogAccount),
          "INSTALLATION_MISMATCH",
        );
        preparedConfig(out, app, storeName, catalogOrigin());
        return {
          status: "prepared",
          directory: out,
          digest: saved.digest,
          version: saved.version,
          replay: true,
        };
      }
      if (fromSession) requireMatch(session?.reservation?.confirmedOpening, "CHECK_ORIGINAL_OPENING");
      const { release, source } = await openingRelease(session?.reservation);
      if (fromSession) {
        const checked = await current();
        matchReservation(session.reservation, checked.app);
        requireMatch(checked.app.target === app.target && checked.dir === dir, "INSTALLATION_MISMATCH");
      }
      requireMatch(
        !source.startsWith(app.workspace + sep) && source !== app.workspace,
        "RELEASE_NOT_VERIFIED",
      );
      // A reserved address must still be a pristine first-publish placeholder.
      requireMatch(
        readdirSync(app.local_dir).sort().join() === "index.js,package.json" &&
          document(join(app.local_dir, "package.json")).name === "kiwi-onboarding-first-publish" &&
          validHash(release.placeholderSha256) &&
          tree(app.local_dir) === release.placeholderSha256,
        "EXISTING_APPLICATION",
      );
      mkdirSync(dir, { mode: 0o700 });
      const child = spawnSync(
        process.execPath,
        [
          join(source, "prepare.mjs"),
          "--origin",
          app.origin,
          "--out",
          out,
          "--catalog-url",
          catalogOrigin(),
          "--merchant-name",
          storeName,
          "--open-store",
          app.app_id,
          "--admin-bootstrap",
          "--data-dir",
          "/workspace/.kiwi-runtime",
          "--skip-install",
        ],
        {
          cwd: source,
          env: { KIWI_PRIVATE_BOOTSTRAP_FD: "3" },
          stdio: ["ignore", "pipe", "pipe", "pipe"],
          maxBuffer: 65536,
          timeout: 90000,
        },
      );
      const password = child.output?.[3];
      try {
        requireMatch(child.status === 0 && Buffer.isBuffer(password), "PREPARATION_FAILED");
        const result = JSON.parse(child.stdout.toString("utf8"));
        requireMatch(
          result.deployment_dir === out &&
            result.artifact_sha256 === release.artifactSha256 &&
            result.version === release.version &&
            !result.sample &&
            !result.allow_insecure_catalog,
          "RELEASE_NOT_VERIFIED",
        );
        requireMatch(document(join(out, "build-manifest.json")).artifact_sha256 === release.artifactSha256,
          "RELEASE_NOT_VERIFIED");
        const opening = preparedConfig(out, app, storeName, catalogOrigin());
        checkBootstrap(out, opening, password);
        const digest = tree(out);
        const verified = await current();
        requireMatch(
          verified.app.target === app.target && verified.dir === dir &&
            verified.app.catalogAccount === app.catalogAccount,
          "INSTALLATION_MISMATCH",
        );
        const recoverable = center && session?.reservation?.confirmedOpening && session.intent.privateOwner &&
          typeof host.readCredentialReceipt === "function";
        const journal = {
          ...(recoverable ? { requireCustodyReceipt: true } : {}),
          target: app.target, digest, version: release.version, artifact: release.artifactSha256,
          catalogOriginDigest: hash(catalogOrigin()),
          ...(app.catalogAccount ? { catalogAccount: app.catalogAccount } : {}),
          storeName, placeholder: release.placeholderSha256,
          ...(session ? { intent: session.intent } : {}),
        };
        const bytes = JSON.stringify(journal);
        const target = session?.intent.privateOwner
          ? ownerTarget(app, opening, digest)
          : { appId: app.app_id, origin: app.origin, owner: opening.runtime_owner };
        const writeOptions = { mode: 0o600, flag: "wx", flush: true };
        // A pending file disallows another attempt. It cannot authorize submission.
        // The vault stores the correlation value alongside the original credential.
        if (recoverable) {
          await session.check();
          const metadata = Object.freeze({ preparationRef: custodyReference(app, hash(bytes)) });
          writeFileSync(join(dir, pendingCustody), bytes, writeOptions);
          let stored;
          try { stored = await host.storeCredential(target, password, metadata); }
          catch { throw new Hold("OWNER_CUSTODY_REQUIRED"); }
          password.fill(0);
          requireMatch(stored === true, "OWNER_CUSTODY_REQUIRED");
          finishCustody(app, dir, session.desktop, journal);
        } else {
          requireMatch(await host.storeCredential(target, password) === true, "OWNER_CUSTODY_REQUIRED");
          writeFileSync(record, bytes, writeOptions);
        }
        if (session) session.preparedDigest = hash(bytes);
        return {
          status: "prepared",
          directory: out,
          digest,
          version: release.version,
          replay: false,
        };
      } finally {
        password?.fill(0);
      }
    });
  }
  // A transport timeout does not prove that the publication failed. Reserve
  // once before calling the host, then only ask for the original receipt.
  async function submitOnce(session) {
    return guarded(async () => {
      await requireSession();
      const { app, dir } = await current();
      requireMatch(lstatSync(dir).isDirectory() && !(lstatSync(dir).mode & 0o077));
      const record = document(join(dir, "prepared.json"));
      checkCatalog(record);
      requireMatch(
        record.target === app.target && validHash(record.digest),
        "INSTALLATION_MISMATCH",
      );
      requireMatch(
        sameIntent(record, session) && (!session || session.dir === dir),
        "INSTALLATION_MISMATCH",
      );
      requireMatch(!record.catalogAccount || record.catalogAccount===app.catalogAccount,
        "ACCOUNT_STORES_UNVERIFIED");
      const preparedDigest = hash(JSON.stringify(record));
      const expected = session?.reservation?.prior?.digest ?? session?.preparedDigest;
      if (expected) requireMatch(preparedDigest === expected, "CHECK_ORIGINAL_OPENING");
      const claim = join(dir, "submitted.json"),
        directory = join(dir, "deployment");
      if (lstatSync(claim, { throwIfNoEntry: false })) {
        const existing = document(claim);
        requireMatch(
          existing.target === app.target && existing.digest === record.digest,
          "INSTALLATION_MISMATCH",
        );
        return { status: "awaiting_deployment", replay: true };
      }
      requireMatch(
        typeof host.publishOriginal === "function" &&
          typeof host.authorizePublication === "function",
        "HOST_PUBLICATION_UNAVAILABLE",
      );
      const request = {
        appId: app.app_id,
        origin: app.origin,
        accountScope: app.accountScope,
        ...(host.scopedDesktop ? {storeEnvironment:await ownerEnvironment({
          scope:app.accountScope,origin:app.origin,appId:app.app_id,
        },host,host.currentAccount)} : {}),
        targetDirectory: app.local_dir,
        directory,
        digest: record.digest,
        version: record.version,
        ...(session
          ? { storeName: record.storeName, publishFirstWorkbook: !!record.intent.selection }
          : {}),
      };
      requireMatch(
        tree(directory) === record.digest && tree(app.local_dir) === record.placeholder,
        "INSTALLATION_MISMATCH",
      );
      preparedConfig(directory, app, record.storeName, catalogOrigin());
      if (session) await session.check();
      const allowed = await host.authorizePublication(Object.freeze(request));
      requireMatch(allowed === true, "PUBLICATION_NOT_AUTHORIZED");
      // Platform approval may outlive custody. Read its independent receipt
      // before rechecking live application control and the original consent.
      if (record.requireCustodyReceipt) await verifyCustodyReceipt(app, preparedDigest);
      const check = await current();
      requireMatch(check.app.catalogAccount === app.catalogAccount,"ACCOUNT_STORES_UNVERIFIED");
      if (session?.reservation) matchReservation(session.reservation, check.app);
      // Re-read the selected file after the final provider calls.
      if (session) await session.check();
      requireMatch(
        check.dir === dir &&
          check.app.target === app.target &&
          tree(directory) === record.digest &&
          tree(app.local_dir) === record.placeholder,
        "INSTALLATION_MISMATCH",
      );
      preparedConfig(directory, app, record.storeName, catalogOrigin());
      const evidence = session ? { prepared: preparedDigest } : {};
      if (center && session?.intent.privateOwner) evidence.catalogDeployment = true;
      if (center && session?.intent.privateOwner && typeof host.verifiedSubmittedApplication === "function") {
        requireMatch(app.confirmedOpening && check.app.confirmedOpening, "CHECK_ORIGINAL_OPENING");
        evidence.applicationPin = applicationPin(check.app.openingRef, record, evidence.prepared);
      }
      requireMatch(
        !session || hash(read(join(dir, "prepared.json"))) === evidence.prepared,
        "INSTALLATION_MISMATCH",
      );
      writeFileSync(
        claim,
        JSON.stringify({ target: app.target, digest: record.digest, ...evidence }),
        {
          mode: 0o600,
          flag: "wx",
          flush: true,
        },
      );
      try {
        await host.publishOriginal(request);
      } catch {
        return { status: "unverified", code: "CHECK_ORIGINAL_DEPLOYMENT" };
      }
      return { status: "awaiting_deployment", replay: false };
    });
  }
  async function handoff(excelSelection, session) {
    return guarded(async () => {
      await requireSession();
      requireMatch(
        excelSelection === undefined ||
          (typeof excelSelection === "string" && /^xsel_[a-f0-9]{48}$/.test(excelSelection)),
        "INVALID_SELECTION",
      );
      const { app, dir } = await current(!!session, false);
      requireMatch(lstatSync(dir).isDirectory() && !(lstatSync(dir).mode & 0o077));
      const record = document(join(dir, "prepared.json"));
      checkCatalog(record);
      requireMatch(
        record.target === app.target && validHash(record.digest),
        "INSTALLATION_MISMATCH",
      );
      requireMatch(
        sameIntent(record, session) &&
          (!session || (session.dir === dir && excelSelection === record.intent.selection)),
        "INSTALLATION_MISMATCH",
      );
      const submitted = document(join(dir, "submitted.json"));
      requireMatch(
        submitted.target === app.target &&
          submitted.digest === record.digest &&
          (session
            ? submitted.prepared === hash(JSON.stringify(record))
            : submitted.prepared === undefined),
        "INSTALLATION_MISMATCH",
      );
      const deployed = await host.verifiedDeployment();
      const phase = installationState(deployed);
      requireMatch(
        matchesDeployment(deployed, app, record) &&
          (phase === "installed" || (session && phase === "pending")),
        "DEPLOYMENT_NOT_VERIFIED",
      );
      if (phase === "pending") return { status: "awaiting_deployment" };
      const managedDeployment = !!(submitted.catalogDeployment || submitted.applicationPin ||
        (center && record.intent?.privateOwner));
      if (managedDeployment)
        requireMatch(center && session?.intent.privateOwner, "CHECK_ORIGINAL_OPENING");
      const deploymentRef = managedDeployment ? deploymentReference(app,deployed,record.artifact) : undefined;
      const refreshed = await current(!!session, false);
      requireMatch(
        refreshed.app.target === record.target &&
          refreshed.dir === dir &&
          tree(app.local_dir) === record.digest,
        "INSTALLATION_MISMATCH",
      );
      const opening = preparedConfig(app.local_dir, app, record.storeName, catalogOrigin());
      // This file belongs to the exact deployment tree checked above. The
      // full tree also contains private configuration, so never forward it.
      const artifact = document(join(app.local_dir, "build-manifest.json")).artifact_sha256;
      requireMatch(validHash(artifact) && (!Object.hasOwn(record, "artifact") || record.artifact === artifact),
        "RELEASE_NOT_VERIFIED");
      if (session && excelSelection) {
        const { openingDesktop } = await import(new URL("./cli.mjs", import.meta.url).href);
        const local = openingDesktop(session.desktop);
        const batch = await local.originalSelection(excelSelection, opening);
        if (batch.status === "blocked") return batch;
        if (session.storeOnly) {
          // Never implicitly drop a selected workbook or claim that a
          // dispatched request has been cancelled. Preserve its receipt.
          if (batch.status === "pending")
            return { status: "blocked", code: "FIRST_WORKBOOK_PENDING" };
          if (batch.status === "dispatched")
            return { status: "blocked", code: "ALREADY_DISPATCHED" };
          requireMatch(batch.status === "inactive", "CHECK_ORIGINAL_SELECTION");
          excelSelection = undefined;
        } else if (batch.status === "inactive") {
          return {
            status: "blocked",
            code: "SELECTION_NOT_ACTIVE",
            next_action: "resume_store_only",
          };
        } else
          requireMatch(
            batch.status === "pending" || batch.status === "dispatched",
            "CHECK_ORIGINAL_SELECTION",
          );
      }
      const share = deployed.shareLink;
      let shareCode;
      if (share !== undefined) {
        requireMatch(typeof share === "string" && share.length <= 12000, "INVALID_ACCESS");
        const url = new URL(share);
        const codes = url.searchParams.getAll("sharecode");
        requireMatch(
          url.origin === app.origin &&
            !url.username &&
            !url.password &&
            !url.hash &&
            codes.length === 1 &&
            /^[!-~]{1,4096}$/.test(codes[0]),
          "INVALID_ACCESS",
        );
        shareCode = codes[0];
      }
      if (session) {
        const check = await openingReadiness(app.origin, shareCode, host.fetchImpl);
        if (check === "starting")
          return { status: "awaiting_deployment", code: "RUNTIME_STARTING" };
        if (check === "unsupported") return { status: "blocked", code: "UNSUPPORTED_RUNTIME" };
        if (check === "unhealthy") return { status: "blocked", code: "RUNTIME_NOT_READY" };
        requireMatch(check === "ready" || check === "empty" || check === "bootstrap", "RUNTIME_NOT_VERIFIED");
        // Nothing in the readiness body is an ownership or deployment proof.
        const stillManaged = async () => {
          const latest = await current(true);
          requireMatch(latest.app.target === app.target && latest.dir === dir &&
            (!managedDeployment || latest.app.openingRef === app.openingRef), "INSTALLATION_MISMATCH");
        };
        await stillManaged();
        if (managedDeployment) {
          const live = await host.verifiedDeployment();
          requireMatch(matchesDeployment(live, app, record) && installationState(live) === "installed" &&
            deploymentReference(app, live, record.artifact) === deploymentRef, "DEPLOYMENT_NOT_VERIFIED");
          // The platform read may outlive the owner's management rights.
          await stillManaged();
        }
        requireMatch(tree(app.local_dir) === record.digest, "INSTALLATION_MISMATCH");
        preparedConfig(app.local_dir, app, record.storeName, catalogOrigin());
        requireMatch(
          hash(read(join(dir, "prepared.json"))) === submitted.prepared &&
            hash(read(join(dir, "submitted.json"))) === hash(JSON.stringify(submitted)) &&
            session.desktop === desktopLocation(app, dir),
          "INSTALLATION_MISMATCH",
        );
        if (check === "bootstrap")
          // The reserved address is still serving the first-publish placeholder:
          // the real deployment has not replaced it yet. Keep the original
          // application and never hand off through a placeholder.
          return { status: "blocked", code: "FIRST_PUBLISH_BOOTSTRAP", next_action: "check_original_store" };
      }
      const privateOwner = session?.intent.privateOwner === true;
      if (privateOwner)
        requireMatch(
          typeof host.presentOwnerAuthorization === "function",
          "PRIVATE_OWNER_REQUIRED",
        );
      const child = session
        ? host.startAdapter(
            Object.freeze({
              desktopDir: session.desktop,
              ...(privateOwner ? { privateOwner: true } : {}),
            }),
          )
        : host.startAdapter();
      if (session) session.hold(child);
      const pipe = child?.stdio?.[3];
      requireMatch(pipe instanceof Socket && pipe.writable, "PRIVATE_CHANNEL_REQUIRED");
      if (privateOwner && !child.connected) {
        pipe.destroy();
        throw new Hold("PRIVATE_OWNER_REQUIRED");
      }
      let final;
      if (session?.receipt) {
        try {
          final = readAdapterReceipt(child);
        } catch {
          pipe.destroy();
          if (child.connected) child.send({ kind: "kiwi.abort" }, () => {});
          throw new Hold("PRIVATE_RECEIPT_REQUIRED");
        }
      }
      const ownerReady = privateOwner ? waitForOwner(child) : undefined;
      const packet = Buffer.from(
        JSON.stringify({
          opening,
          ...(session ? { expected_runtime: record.version, expected_artifact: artifact } : {}),
          ...(privateOwner ? { private_owner: true, owner_checks: "v1" } : {}),
          ...(privateOwner && host.scopedDesktop ? {operation_proof:"v1"} : {}),
          ...(share ? { share_link: share } : {}),
          ...(excelSelection ? { excel_selection: excelSelection } : {}),
        }),
      );
      try {
        await new Promise((ok, fail) => {
          pipe.once("error", fail);
          pipe.end(packet, ok);
        });
      } finally {
        packet.fill(0);
      }
      if (ownerReady) {
        let ownerChecked = false;
        const verifyCurrent = async (stage) => {
          // Ask Catalog for the authenticated original first, then sample
          // the platform again after this asynchronous operation.
          if (managedDeployment && (stage === "dispatch" || stage === "published"))
            await center.verifyPublishedDeployment(app.accountScope, app.openingRef, deploymentRef);
          const evidence = await host.verifiedDeployment();
          const latest = await current(true);
          requireMatch(
            latest.app.target === app.target &&
              latest.dir === dir &&
              matchesDeployment(evidence, app, record) &&
              installationState(evidence) === "installed" &&
              (!managedDeployment ||
                deploymentReference(latest.app,evidence,record.artifact) === deploymentRef) &&
              desktopLocation(latest.app, dir) === session.desktop &&
              tree(latest.app.local_dir) === record.digest &&
              hash(read(join(dir, "prepared.json"))) === submitted.prepared &&
              hash(read(join(dir, "submitted.json"))) === hash(JSON.stringify(submitted)),
          );
          preparedConfig(latest.app.local_dir, latest.app, record.storeName, catalogOrigin());
          if (stage === "bind" || stage === "resume") ownerChecked = true;
        };
        if (host.scopedDesktop) {
          const onOperation=async event=>{
            if(event?.kind!=="kiwi.operation" || !/^[0-9a-f]{48}$/.test(event.nonce))return;
            let proof;
            try {
              await verifyCurrent();
              proof=await signedOperation(host.signStoreOperation,
                {scope:app.accountScope,origin:app.origin,appId:app.app_id},event.digest,host.currentAccount);
            } catch { /* A failed continuity check never grants a request. */ }
            if(child.connected) child.send({kind:"kiwi.operation-proof",nonce:event.nonce,proof},()=>{});
          };
          child.on("message",onOperation);
          child.once("disconnect",()=>child.off("message",onOperation));
        }
        const ready = await ownerReady({
          target: ownerTarget(app, opening, record.digest),
          firstBatch: !!excelSelection,
          verifyCurrent,
          present: (request) => host.presentOwnerAuthorization(request),
        });
        requireMatch(ready, "PRIVATE_OWNER_REQUIRED");
        if (final) {
          const line = await final;
          try {
            await verifyCurrent();
            if (line.status === "blocked" || line.status === "unknown") return line;
            if (!ownerChecked) return { status: "unverified", code: "OWNER_CONTEXT_UNVERIFIED" };
            const { openingDesktop } = await import(new URL("./cli.mjs", import.meta.url).href);
            const observed = await openingDesktop(session.desktop).result(
              opening,
              excelSelection,
              line,
            );
            // Do not disclose even aggregate counts to a replacement account.
            await verifyCurrent(observed.card_verified === true ? "published" : undefined);
            return observed;
          } catch {
            return { status: "unverified", code: "CHECK_ORIGINAL_OPENING" };
          }
        }
      }
      return { status: "handed_off" };
    });
  }
  function sameIntent(record, session) {
    if (!session) return !Object.hasOwn(record, "intent");
    return (
      session.target === record.target &&
      record.storeName === session.storeName &&
      JSON.stringify(record.intent) === JSON.stringify(session.intent)
    );
  }
  function desktopLocation(app, dir) {
    requireMatch(
      typeof host.desktopDir === "string" && isAbsolute(host.desktopDir),
      "PRIVATE_DIRECTORY_REQUIRED",
    );
    const desktop = realpathSync(host.desktopDir);
    const stat = lstatSync(host.desktopDir);
    requireMatch(
      stat.isDirectory() &&
        !(stat.mode & 0o077) &&
        (process.getuid?.() === undefined || stat.uid === process.getuid()) &&
        [app.workspace, dir].every(
          (root) =>
            desktop !== root && !desktop.startsWith(root + sep) && !root.startsWith(desktop + sep),
        ),
      "PRIVATE_DIRECTORY_REQUIRED",
    );
    return host.scopedDesktop ? ownerDirectory(desktop, app.accountScope) : desktop;
  }
  // An unsubmitted opening can be changed only while holding the same
  // cross-process lease as drive(). Submitted records are always immutable.
  async function acquireLease(dir) {
    const file = join(dir, "..", "opening-session.sqlite");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    requireMatch(!stat || (stat.isFile() && stat.nlink === 1), "PRIVATE_DIRECTORY_REQUIRED");
    const { DatabaseSync } = await import("node:sqlite");
    const lease = new DatabaseSync(file);
    try {
      lease.exec("BEGIN EXCLUSIVE");
      return lease;
    } catch (error) {
      lease.close();
      if (error.errcode !== 5) throw error;
    }
  }
  function verifyUnsubmitted(app, dir, desktop, record, pending = false) {
    requireMatch(
      record.target === app.target &&
        record.intent?.desktop === hash(desktop) &&
        record.intent.privateOwner === true &&
        validHash(record.digest) &&
        !lstatSync(join(dir, "submitted.json"), { throwIfNoEntry: false }) &&
        hash(read(join(dir, pending ? pendingCustody : "prepared.json"))) === hash(JSON.stringify(record)) &&
        tree(join(dir, "deployment")) === record.digest &&
        tree(app.local_dir) === record.placeholder,
      "INSTALLATION_MISMATCH",
    );
    return preparedConfig(join(dir, "deployment"), app, record.storeName, catalogOrigin());
  }
  function finishCustody(app, dir, desktop, record) {
    verifyUnsubmitted(app, dir, desktop, record, true);
    const ready = join(dir, "prepared.json");
    requireMatch(!lstatSync(ready, { throwIfNoEntry: false }), "CHECK_ORIGINAL_OPENING");
    renameSync(join(dir, pendingCustody), ready);
  }
  async function verifyCustodyReceipt(app, preparedDigest) {
    const expected = custodyReference(app, preparedDigest);
    let receipt;
    try { receipt = await host.readCredentialReceipt(); }
    catch { throw new Hold("OWNER_CUSTODY_REQUIRED"); }
    requireMatch(receipt?.status === "stored" && receipt.preparationRef === expected &&
      Object.keys(receipt).sort().join() === "preparationRef,status", "OWNER_CUSTODY_REQUIRED");
  }
  async function recoverCustody(app, dir, session, record) {
    await verifyCustodyReceipt(app, session.reservation.prior.digest);
    // Reading the vault may involve an owner interaction. Recheck the same
    // consent, host workspace, private selection and deployment under the lease.
    const latest = await current();
    matchReservation(session.reservation, latest.app);
    requireMatch(latest.app.target === app.target && latest.dir === dir &&
      desktopLocation(latest.app, dir) === session.desktop, "INSTALLATION_MISMATCH");
    await session.check();
    if (session.reservation.prior.pending) finishCustody(latest.app, dir, session.desktop, record);
    else verifyUnsubmitted(latest.app, dir, session.desktop, record);
  }
  function replaceIntent(app, dir, desktop, record, intent) {
    verifyUnsubmitted(app, dir, desktop, record);
    const tmp = join(dir, ".prepared-" + randomUUID());
    writeFileSync(tmp, JSON.stringify({ ...record, intent }), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    renameSync(tmp, join(dir, "prepared.json"));
  }
  async function withdrawPrepared(app, dir, desktop) {
    const lease = await acquireLease(dir);
    if (!lease) return { status: "opening_in_progress" };
    try {
      const { openingDesktop } = await import(new URL("./cli.mjs", import.meta.url).href);
      const record = document(join(dir, "prepared.json"));
      checkCatalog(record);
      const verified = await current(false,false);
      requireMatch(
        verified.app.target === app.target &&
          verified.dir === dir &&
          desktopLocation(verified.app, dir) === desktop,
        "INSTALLATION_MISMATCH",
      );
      const opening = verifyUnsubmitted(verified.app, dir, desktop, record);
      requireMatch(
        validHash(record.intent.source) && /^xsel_[a-f0-9]{48}$/.test(record.intent.selection),
        "NO_FIRST_WORKBOOK",
      );
      const local = openingDesktop(desktop);
      const result = await local.originalSelection(record.intent.selection, opening, true, true);
      if (result.status === "dispatched") return { status: "blocked", code: "ALREADY_DISPATCHED" };
      if (!["cancelled", "inactive"].includes(result.status)) return result;
      // If interrupted after the desktop deletion, another explicit withdrawal
      // may finish clearing the intent. Never claim a missing file was withdrawn.
      const cleared = await local.check();
      requireMatch(cleared.status === "verified", cleared.code);
      const latest = await current(false,false);
      requireMatch(
        latest.app.target === app.target &&
          latest.dir === dir &&
          desktopLocation(latest.app, dir) === desktop,
        "INSTALLATION_MISMATCH",
      );
      replaceIntent(latest.app, dir, desktop, record, {
        desktop: record.intent.desktop,
        privateOwner: true,
        source: null,
        withdrawn: true,
      });
      return { ...result, deployment_submitted: false };
    } finally {
      lease.close();
    }
  }
  // Withdrawal is local: do not require a live cloud deployment or wait for
  // the pending browser handoff. Synchronize with the desktop dispatch claim.
  async function cancelFirstWorkbook() {
    return guarded(async () => {
      const { app, dir } = await current(true);
      const desktop = desktopLocation(app, dir);
      const stat = lstatSync(dir, { throwIfNoEntry: false });
      requireMatch(stat?.isDirectory() && !(stat.mode & 0o077), "NO_SUBMITTED_OPENING");
      const submitted = lstatSync(join(dir, "submitted.json"), { throwIfNoEntry: false });
      if (!submitted) return withdrawPrepared(app, dir, desktop);
      requireMatch(submitted.isFile(), "INSTALLATION_MISMATCH");
      const record = document(join(dir, "prepared.json"));
      checkCatalog(record);
      const claim = document(join(dir, "submitted.json"));
      const target = join(dir, "deployment");
      requireMatch(
        record.target === app.target &&
          record.intent?.desktop === hash(desktop) &&
          claim.target === app.target &&
          validHash(record.digest) &&
          claim.digest === record.digest &&
          claim.prepared === hash(JSON.stringify(record)) &&
          tree(target) === record.digest,
        "INSTALLATION_MISMATCH",
      );
      requireMatch(
        validHash(record.intent.source) && /^xsel_[a-f0-9]{48}$/.test(record.intent.selection),
        "NO_FIRST_WORKBOOK",
      );
      const opening = preparedConfig(target, app, record.storeName, catalogOrigin());
      const { openingDesktop } = await import(new URL("./cli.mjs", import.meta.url).href);
      const latest = await current(true);
      requireMatch(
        latest.app.target === record.target &&
          latest.dir === dir &&
          desktopLocation(latest.app, dir) === desktop &&
          hash(read(join(dir, "prepared.json"))) === claim.prepared &&
          hash(read(join(dir, "submitted.json"))) === hash(JSON.stringify(claim)),
        "INSTALLATION_MISMATCH",
      );
      const result = await openingDesktop(desktop).originalSelection(
        record.intent.selection,
        opening,
        true,
      );
      if (result.status === "dispatched") return { status: "blocked", code: "ALREADY_DISPATCHED" };
      if (result.status === "inactive") return { status: "blocked", code: "SELECTION_NOT_ACTIVE" };
      return result;
    });
  }
  // A process lease only for this host launch, separate from the adapter's
  // short-lived write lock. OS close releases it after a host crash.
  async function drive(input, storeOnly = false, reservation) {
    return guarded(async () => {
      await requireSession();
      const resume = input === undefined;
      if (!resume) input = openingInput(input);
      if (reservation) {
        requireMatch(Date.now() < reservation.expires, "OPENING_EXPIRED");
        const snapshot = await accountSnapshot(true);
        matchReservation(reservation, snapshot);
        // A fresh allocation first appears in the account scan here. Keep
        // its identity across release verification and workspace resolution.
        reservation.reservedApplication ??= snapshot.reservedApplication;
        await openingRelease(reservation);
        requireMatch(typeof host.presentOwnerAuthorization === "function", "PRIVATE_OWNER_REQUIRED");
      }
      const { app, dir } = await current(!reservation);
      if (reservation) matchReservation(reservation, app);
      const desktop = desktopLocation(app, dir);
      const lease = await acquireLease(dir);
      if (!lease) return { status: "opening_in_progress" };
      let exited = false,
        held = false,
        finished = false;
      try {
        const prior = lstatSync(dir, { throwIfNoEntry: false });
        if (reservation) requireMatch(Boolean(prior) === Boolean(reservation.prior), "CHECK_ORIGINAL_OPENING");
        if (prior) requireMatch(prior.isDirectory() && !(prior.mode & 0o077));
        const pending = reservation?.prior?.pending === true;
        const saved = prior ? document(join(dir, pending ? pendingCustody : "prepared.json")) : null;
        if (saved) checkCatalog(saved);
        const submitted = !!lstatSync(join(dir, "submitted.json"), { throwIfNoEntry: false });
        if (reservation?.prior) {
          requireMatch(center && reservation.prior.dir === dir && !submitted &&
            reservation.prior.digest === hash(JSON.stringify(saved)) &&
            saved.catalogAccount === app.catalogAccount && saved.artifact === reservation.artifact &&
            saved.version === reservation.version && saved.placeholder === reservation.placeholder,
            "CHECK_ORIGINAL_OPENING");
          verifyUnsubmitted(app, dir, desktop, saved, pending);
        }
        if (resume && !submitted) return { status: "blocked", code: "NO_SUBMITTED_OPENING" };
        const source = !input?.workbook
          ? null
          : input.worksheet === undefined
            ? hash(input.workbook)
            : hash(JSON.stringify(["worksheet-v1", input.workbook, input.worksheet]));
        const reselect = !submitted && saved?.intent?.withdrawn === true;
        if (prior) {
          requireMatch(
            saved?.target === app.target &&
              saved.intent?.desktop === hash(desktop) &&
              (resume ||
                (saved.storeName === input.storeName &&
                  (reselect || saved.intent.source === source))) &&
              (saved.intent.source === null
                ? saved.intent.selection === undefined
                : validHash(saved.intent.source) &&
                  /^xsel_[a-f0-9]{48}$/.test(saved.intent.selection)),
            "INSTALLATION_MISMATCH",
          );
        }
        const privateOwner = typeof host.presentOwnerAuthorization === "function";
        const receipt = host.waitForReceipt === true;
        if (receipt)
          requireMatch(
            privateOwner && (!saved || saved.intent?.privateOwner === true),
            "PRIVATE_OWNER_REQUIRED",
          );
        if (storeOnly)
          requireMatch(
            saved?.intent?.privateOwner === true && privateOwner,
            "PRIVATE_OWNER_REQUIRED",
          );
        if (saved?.intent?.privateOwner) requireMatch(privateOwner, "PRIVATE_OWNER_REQUIRED");
        const session = {
          reservation,
          target: app.target,
          dir,
          desktop,
          storeName: saved?.storeName ?? input.storeName,
          storeOnly,
          receipt,
          intent: (!reselect ? saved?.intent : undefined) ?? {
            desktop: hash(desktop),
            source,
            ...(privateOwner ? { privateOwner: true } : {}),
          },
          hold(child) {
            requireMatch(
              child?.stdio?.[3] instanceof Socket && child.exitCode === null,
              "PRIVATE_CHANNEL_REQUIRED",
            );
            // The OS process may have exited even if an IPC close event is
            // delayed. Either terminal signal releases exactly this launch.
            const release = () => {
              child.off("exit", release);
              child.off("close", release);
              exited = true;
              if (finished) lease.close();
            };
            child.once("exit", release);
            child.once("close", release);
            held = true;
          },
        };
        if (!submitted) {
          // Only a fresh, explicitly requested opening can reach a deployment.
          const fresh = await current();
          if (reservation) matchReservation(reservation, fresh.app);
          requireMatch(
            fresh.app.target === app.target && fresh.dir === dir,
            "INSTALLATION_MISMATCH",
          );
          const { openingDesktop } = await import(new URL("./cli.mjs", import.meta.url).href);
          const local = openingDesktop(desktop);
          if (reselect) {
            requireMatch(
              saved.intent.source === null && saved.intent.selection === undefined,
              "INSTALLATION_MISMATCH",
            );
            verifyUnsubmitted(fresh.app, dir, desktop, saved);
          }
          const approved = fresh.app.confirmedOpening;
          if (approved) requireMatch(approved.profile.name === input.storeName &&
            Boolean(input.workbook) === Boolean(approved.batch), "CHECK_ORIGINAL_OPENING");
          if (approved?.batch && !reservation) {
            const { inspectOpeningWorkbook } = await import(new URL("./cli.mjs", import.meta.url).href);
            const check = inspectOpeningWorkbook(input.workbook, input.worksheet);
            requireMatch(check.report.status === "checked" && check.report.rows.length === approved.batch.rows &&
              check.visibleSheet === approved.batch.visible_sheet &&
              "sha256:" + check.digest === approved.batch.digest, "CHECK_ORIGINAL_OPENING");
          }
          if (input.workbook && (!saved || reselect)) {
            const selected = await local.prepare(input.workbook, input.worksheet,
              reservation?.digest ?? approved?.batch?.digest.slice(7));
            if (selected.status !== "awaiting_opening") return selected;
            requireMatch(/^xsel_[a-f0-9]{48}$/.test(selected.selection), "INVALID_SELECTION");
            session.intent.selection = selected.selection;
          }
          session.check = async () => {
            if (reservation) requireMatch(Date.now() < reservation.expires, "OPENING_EXPIRED");
            if (session.intent.privateOwner)
              requireMatch(
                typeof host.presentOwnerAuthorization === "function",
                "PRIVATE_OWNER_REQUIRED",
              );
            requireMatch(desktopLocation(app, dir) === desktop, "INSTALLATION_MISMATCH");
            const result = await local.check(session.intent.selection);
            requireMatch(result.status === "verified", result.code);
          };
          await session.check();
          if (reselect) {
            const latest = await current();
            requireMatch(
              latest.app.target === app.target &&
                latest.dir === dir &&
                desktopLocation(latest.app, dir) === desktop,
              "INSTALLATION_MISMATCH",
            );
            replaceIntent(latest.app, dir, desktop, saved, session.intent);
          }
          session.catalogAccount = fresh.app.catalogAccount;
          if (saved?.requireCustodyReceipt) {
            requireMatch(reservation?.prior, "OWNER_CUSTODY_REQUIRED");
            await recoverCustody(fresh.app, dir, session, saved);
          }
          if (!reservation?.prior) {
            const prepared = await prepare(session.storeName, session);
            if (prepared.status !== "prepared") return prepared;
          }
          const submittedOnce = await submitOnce(session);
          if (
            submittedOnce.status !== "awaiting_deployment" &&
            submittedOnce.code !== "CHECK_ORIGINAL_DEPLOYMENT"
          )
            return submittedOnce;
        }
        // No retries of publication, credential creation or identity allocation.
        // Poll only a receipt explicitly reporting the same deployment in progress.
        const deadline = Date.now() + 30000;
        for (let n = 0; ; n++) {
          const result = await handoff(session.intent.selection, session);
          if (result.code === "OPENING_EXPIRED")
            return { ...result, next_action: "check_original_store" };
          const delay = Math.min(500 * 2 ** n, 4000);
          if (result.status !== "awaiting_deployment" || Date.now() + delay >= deadline || n >= 10)
            return result;
          await wait(delay);
        }
      } finally {
        finished = true;
        if (!held || exited) lease.close();
      }
    });
  }
  // The pending record pins the original session and request association in
  // the private directory while the merchant completes Kiwi registration or
  // login. It is an association marker only: never an authorization, never a
  // platform input. Every continuation re-reads it from disk and only the
  // attempt that wrote it may consume it; an unexpired marker for a different
  // account or request pauses untouched.
  const identityPending = "identity-pending.json";
  async function inspectIntent(input) {
    if (!input.workbook) return { intent: { storeName: input.storeName, file: null } };
    const { inspectOpeningWorkbook } = await import(new URL("./cli.mjs", import.meta.url).href);
    const inspection = inspectOpeningWorkbook(input.workbook, input.worksheet);
    if (inspection.report.status !== "checked") return { report: inspection.report };
    requireMatch(
      typeof inspection.digest === "string" && /^[a-f0-9]{64}$/.test(inspection.digest),
      "CHECK_FILE",
    );
    const visibleSheet = inspection.visibleSheet;
    if (input.worksheet !== undefined)
      requireMatch(Number.isSafeInteger(visibleSheet) && visibleSheet > 0 && visibleSheet <= 128, "CHECK_FILE");
    return { intent: { storeName: input.storeName,
      file: { digest: "sha256:" + inspection.digest, rows: inspection.report.rows.length,
        ...(visibleSheet ? { visible_sheet: visibleSheet } : {}) } } };
  }
  function readIdentityPending() {
    if (host.privateDir == null) return undefined;
    const path = join(privateRoot(), identityPending);
    if (!lstatSync(path, { throwIfNoEntry: false })) return undefined;
    const record = JSON.parse(read(path).toString("utf8"));
    requireMatch(
      record?.kind === "kiwi.opening-identity.v1" &&
        validHash(record.accountScope) &&
        typeof record.enrollmentRef === "string" && record.enrollmentRef.length > 0 &&
        typeof record.requestedAt === "string" && Number.isFinite(Date.parse(record.requestedAt)) &&
        Number.isSafeInteger(record.expiresAt) &&
        record.expiresAt === Date.parse(record.requestedAt) + ttl &&
        typeof record.intent?.storeName === "string" && record.intent.storeName.length > 0 &&
        (record.intent.file === null ||
          (validHash(record.intent.file?.digest) && Number.isSafeInteger(record.intent.file?.rows) &&
            record.intent.file.rows >= 0 &&
            (record.intent.file.visible_sheet === undefined ||
              (Number.isSafeInteger(record.intent.file.visible_sheet) &&
                record.intent.file.visible_sheet > 0 && record.intent.file.visible_sheet <= 128)))),
      "CHECK_ORIGINAL_OPENING",
    );
    return record;
  }
  function writeIdentityPending(record) {
    const root = privateRoot();
    const tmp = join(root, ".identity-" + randomUUID());
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, join(root, identityPending));
  }
  function discardIdentityPending(ref) {
    const record = readIdentityPending();
    if (!record) return;
    requireMatch(record.enrollmentRef === ref, "CHECK_ORIGINAL_OPENING");
    unlinkSync(join(privateRoot(), identityPending));
  }
  // Without its own flow, only a stale marker may be cleared: an unexpired
  // record can still belong to another host's live enrollment.
  function discardExpiredIdentityPending() {
    const record = readIdentityPending();
    if (record && record.expiresAt <= Date.now())
      unlinkSync(join(privateRoot(), identityPending));
  }
  // 未登录续办衔接。The trusted host — never this library and never the model —
  // owns the enrollment page, the browser, the callback and the account
  // binding. Completion is re-verified here against the same WorkBuddy account
  // scope, the same intent and the same file bytes before anything is created.
  // The login round trip itself creates no Catalog record and grants nothing,
  // and the returned true alone proves nothing: every check below re-reads
  // disk, re-queries the identity and re-runs the strict account inventory.
  async function continueIdentityEnrollment(input) {
    requireMatch(typeof host.presentIdentityEnrollment === "function", "IDENTITY_ENROLLMENT_REQUIRED");
    requireMatch(hasRelease(), "RELEASE_NOT_VERIFIED");
    requireMatch(host.privateDir != null, "PRIVATE_DIRECTORY_REQUIRED");
    // Complete WorkBuddy-side account inventory first. A reserved application
    // always implies an earlier merchant identity: such accounts pause instead
    // of re-registering, and only the original request may continue.
    const raw = await accountEvidence();
    requireMatch(requireNewStore(raw, false) === undefined, "CHECK_ORIGINAL_OPENING");
    const { intent, report } = await inspectIntent(input);
    if (report) return report;
    const root = privateRoot();
    // An unexpired marker for a different account or a different request is
    // another enrollment in progress: pause without touching, deleting or
    // advancing it. Only the same request's own marker (or an expired one) is
    // replaced by this fresh explicit request.
    const pending = readIdentityPending();
    if (pending && pending.expiresAt > Date.now() &&
        (pending.accountScope !== raw.accountScope ||
          JSON.stringify(pending.intent) !== JSON.stringify(intent)))
      return { status: "blocked", code: "CHECK_ORIGINAL_OPENING" };
    const enrollmentRef = randomUUID();
    const requestedAt = new Date().toISOString();
    writeIdentityPending({ kind: "kiwi.opening-identity.v1", accountScope: raw.accountScope, intent,
      requestedAt, expiresAt: Date.parse(requestedAt) + ttl, enrollmentRef });
    let completed = false;
    try {
      // The correlation ref lets the host bind its one-time connector request
      // to exactly this attempt, so a late or duplicate callback for another
      // request cannot satisfy this one.
      completed = await host.presentIdentityEnrollment(
        Object.freeze({ accountScope: raw.accountScope, enrollmentRef })) === true;
    } catch {
      completed = false;
    }
    if (!completed) return { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" };
    // Read this attempt's own record back from disk before anything else: a
    // replaced or consumed marker belongs to another flow and is left alone.
    const resumed = readIdentityPending();
    if (!resumed || resumed.enrollmentRef !== enrollmentRef ||
      resumed.accountScope !== raw.accountScope ||
      JSON.stringify(resumed.intent) !== JSON.stringify(intent) ||
      resumed.expiresAt <= Date.now())
      return { status: "blocked", code: "IDENTITY_ENROLLMENT_INCOMPLETE" };
    const session = await withCenter();
    requireMatch(session, "IDENTITY_ENROLLMENT_INCOMPLETE");
    // The fresh identity must belong to the same WorkBuddy account scope that
    // was registered, and the same private directory must still hold the
    // marker. Nothing here carries this identity into another session: the
    // session lives in this host instance only.
    requireMatch(centerSettings?.accountScope === raw.accountScope, "ACCOUNT_STORES_UNVERIFIED");
    requireMatch(privateRoot() === root, "PRIVATE_DIRECTORY_REQUIRED");
    // Same WorkBuddy account scope, same intent, same file bytes. The
    // authenticated Catalog lookup vetoes creation again after login.
    const fresh = await accountEvidence();
    requireMatch(validHash(fresh.accountScope) && fresh.accountScope === raw.accountScope,
      "ACCOUNT_STORES_UNVERIFIED");
    requireNewStore(fresh, false);
    const again = await inspectIntent(input);
    if (again.report) return again.report;
    requireMatch(JSON.stringify(again.intent) === JSON.stringify(intent), "CHECK_FILE");
    discardIdentityPending(enrollmentRef);
  }
  // One trusted conversation call. The platform must resolve the same reservation
  // by openingRef on retry, with independent owner approval for resources and fees.
  // Without a verified Kiwi merchant identity the same call first continues the
  // trusted registration/login round trip, then resumes the identical request.
  let reserving = false;
  async function openCatalogStore(request, ...extra) {
    if (reserving) return { status: "opening_in_progress" };
    reserving = true;
    try {
      return await guarded(async () => {
        requireMatch(!extra.length, "INVALID_OPENING_REQUEST");
        if (await withCenter()) discardExpiredIdentityPending();
        else {
          const resumed = await continueIdentityEnrollment(openingInput(request));
          if (resumed !== undefined) return resumed;
        }
        const prior = priorPreparation();
        const checked = await prepareRequest(request, true, [], prior);
        if (checked.status !== "ready_for_reservation") return checked;
        return checked.openReservedStore();
      });
    } finally {
      reserving = false;
    }
  }
  return {
    checkAccount,
    checkOriginalOpening,
    openCatalogStore,
    preflightStore: (request, ...extra) => prepareRequest(request, false, extra),
    openStore: (input) =>
      input === undefined
        ? Promise.resolve({ status: "blocked", code: "INVALID_OPENING_REQUEST" })
        : drive(input),
    cancelFirstWorkbook: (...args) =>
      args.length
        ? Promise.resolve({ status: "blocked", code: "INVALID_OPENING_REQUEST" })
        : cancelFirstWorkbook(),
    resumeStoreOnly: (...args) =>
      args.length
        ? Promise.resolve({ status: "blocked", code: "INVALID_OPENING_REQUEST" })
        : drive(undefined, true),
    resumeStore: (...args) =>
      args.length
        ? Promise.resolve({ status: "blocked", code: "INVALID_OPENING_REQUEST" })
        : drive(),
    prepare: (name) => prepare(name),
    submitOnce: () => submitOnce(),
    handoff: (id) => handoff(id),
  };
}
