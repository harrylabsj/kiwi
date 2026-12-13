import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { enrollmentStorePath, readEnrollmentStore } from "./binding/enrollment-challenge.js";
import { A2A_SIGNING_KEY_FILE, loadA2aSigningIdentityFromFile } from "../a2a/signing-key.js";
import { writeFileAtomic } from "../fs/atomic-write.js";
import { publicKeyThumbprint } from "../trust/binding/thumbprint.js";
import type { CloudRuntimeConfig } from "./config.js";
import { merchantIdentityPath } from "./merchant-identity.js";
import { openingId, parseNewStoreRequest } from "./opening-request.js";
import { checkPilotState } from "./chat-pilot.js";

const invalid = () => {
  throw Error("Conversation installation does not match this store");
};
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
function read(file: string) {
  const info = stat(file);
  if (!info?.isFile() || info.nlink !== 1 || info.size === 0) invalid();
  return JSON.parse(readFileSync(file, "utf8"));
}
function verifiedState(config: CloudRuntimeConfig, profile: Profile) {
  const dir = config.dataDir;
  if (checkPilotState(config, profile.owner_id) !== profile.agent_id) invalid();
  const signer = loadA2aSigningIdentityFromFile(join(dir, A2A_SIGNING_KEY_FILE));
  if (signer.keyid !== config.publicOrigin) invalid();
  const key = publicKeyThumbprint(signer.publicKeyPem);
  const product = read(join(dir, "products.json"));
  if (product.runtime_owner_id !== profile.owner_id) invalid();
  const enrollments = enrollmentStorePath(dir);
  if (stat(enrollments)) read(enrollments);
  const { sessions } = readEnrollmentStore(dir);
  const original = sessions.filter(
    (s) => s.runtime_origin === config.publicOrigin && s.key_thumbprint === key,
  );
  if (sessions.length !== original.length) invalid();
  if (
    product.merchant_id &&
    !original.some((s) => "merchant_id" in s && s.merchant_id === product.merchant_id)
  )
    invalid();
  if (
    original.some(
      (s) =>
        s.status === "published" &&
        (!product.merchant_id || !("merchant_id" in s) || s.merchant_id !== product.merchant_id),
    )
  )
    invalid();
  // SQLite quick_check alone accepts an empty but valid replacement database.
  for (const [name, table] of [
    ["state.sqlite", "merchant_management_operations"],
    ["oauth.sqlite", "oauth_tokens"],
  ] as const) {
    const db = new DatabaseSync(join(dir, name), { readOnly: true });
    try {
      if (
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) ||
        db.prepare("SELECT 1 FROM " + table + " WHERE merchant_id<>? LIMIT 1").get(profile.owner_id)
      )
        invalid();
    } finally {
      db.close();
    }
  }
  return key;
}
type Profile = { owner_id: string; agent_id: string; name?: string };

/** Only a newly provisioned private data directory can enter this mode.
 * This is a local continuity guard, never proof of platform ownership. An
 * existing store without the marker must use the separate migration checks. */
export function conversationInstall(
  config: CloudRuntimeConfig,
  profile: Profile,
  now = Date.now(),
) {
  const dir = config.dataDir;
  const file = join(dir, "workbuddy-chat-install.json");
  const existing = stat(file);
  if (!config.conversationEntry && !existing) return;
  if (!config.conversationEntry || !config.workbuddyOpening)
    throw Error("Original installation required");
  const request = parseNewStoreRequest(config.workbuddyOpening);
  if (
    request.runtime_owner !== profile.owner_id ||
    profile.agent_id !== "merchant-agent:" + profile.owner_id ||
    request.store_name !== profile.name ||
    request.origin !== config.publicOrigin ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(
      request.origin,
    ) ||
    !config.catalogUrl?.startsWith("https://") ||
    config.sample ||
    config.merchantNameNeedsUpdate ||
    config.a2aAuth.mode !== "signature" ||
    config.productsFile !== join(dir, "products.json")
  )
    invalid();
  const record = { version: 1, installation: openingId(request), catalog: config.catalogUrl };
  const info = stat(dir);
  if (info && !info.isDirectory()) invalid();
  const metadata = existing ? read(file) : undefined;
  if (
    metadata &&
    (metadata.version !== 1 ||
      metadata.installation !== record.installation ||
      metadata.catalog !== record.catalog)
  )
    invalid();
  if (existing && metadata?.phase === "ready") {
    if (metadata.key !== verifiedState(config, profile)) invalid();
    return { fresh: false, seal: () => {} };
  }
  const age = now - Date.parse(request.created_at);
  if (age < 0 || age >= 1800000) invalid();
  if (!existing) {
    if (stat(dir)) {
      for (const entry of readdirSync(dir)) {
        if (
          !(
            (entry === "managed-upgrade" && config.managedUpgrades) ||
            (entry === "owned" && config.ownedRuntime === "require")
          ) ||
          !stat(join(dir, entry))?.isDirectory()
        )
          invalid();
      }
    }
  } else {
    // A partially initialized store can only continue before admission.
    if (
      metadata?.phase !== "initializing" ||
      stat(join(dir, "merchant-enrollments.json")) ||
      stat(join(dir, "workbuddy-opening-started.json"))
    )
      invalid();
    const identity = merchantIdentityPath(dir);
    if (stat(identity)) {
      const owner = read(identity);
      if (owner?.owner_id !== profile.owner_id || owner.agent_id !== profile.agent_id) invalid();
    }
    const table = join(dir, "products.json");
    if (stat(table)) {
      const data = read(table);
      if (
        data?.runtime_owner_id !== profile.owner_id ||
        data.merchant_id ||
        !Array.isArray(data.products) ||
        data.products.length
      )
        invalid();
    }
  }
  const original = join(dir, "admin-credentials.json");
  const admin = read(stat(original) ? original : join(config.artifactRoot, "admin-bootstrap.json"));
  if (
    admin?.merchant_id !== profile.owner_id ||
    admin.principal_id !== profile.agent_id ||
    typeof admin.password_hash !== "string" ||
    !/^scrypt\$16384\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/.test(admin.password_hash)
  )
    invalid();
  if (!existing) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ ...record, phase: "initializing" }), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  }
  // Called before listening, after durable stores and owner authentication
  // are initialized. Never use the absence of products as proof of freshness.
  return {
    fresh: true,
    seal: () => {
      const prior = read(file);
      if (
        prior.phase !== "initializing" ||
        prior.installation !== record.installation ||
        prior.catalog !== record.catalog
      )
        invalid();
      writeFileAtomic(
        file,
        JSON.stringify({ ...record, phase: "ready", key: verifiedState(config, profile) }),
      );
    },
  };
}
