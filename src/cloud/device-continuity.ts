/** Private compatibility checks shared by admission, bootstrap and the upgrade parent. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

export const DEVICE_PROTOCOL = "kiwi.owner-device-decision.v1";

// undefined means never enabled. Null means the evidence is incomplete.
// Only the digest crosses the private parent/child channel.
export function devicePin(db: DatabaseSync, origin?: string): string | undefined | null {
  try {
    const tables = db
      .prepare(
        "SELECT type FROM sqlite_master WHERE name IN ('owner_device_authority','owner_device_authorizations')",
      )
      .all();
    if (tables.length === 0) return;
    if (tables.length !== 2 || tables.some((t) => t.type !== "table")) return null;
    const rows = db
      .prepare(
        "SELECT singleton,merchant_id,actor_id,origin,public_key FROM owner_device_authority LIMIT 2",
      )
      .all();
    const pin = rows[0];
    if (
      rows.length !== 1 ||
      !pin ||
      pin.singleton !== 1 ||
      typeof pin.origin !== "string" ||
      !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(pin.origin) ||
      (origin !== undefined && pin.origin !== origin) ||
      typeof pin.merchant_id !== "string" ||
      !pin.merchant_id ||
      typeof pin.actor_id !== "string" ||
      !pin.actor_id ||
      typeof pin.public_key !== "string" ||
      !/^[a-f0-9]{64}$/.test(pin.public_key) ||
      /^0+$/.test(pin.public_key)
    )
      return null;
    db.prepare(
      `SELECT grant_id,code_digest,target,grant_digest,document,expires_at,received_at,
      withdrawn_at,withdrawal_document FROM owner_device_authorizations LIMIT 0`,
    ).all();
    return createHash("sha256")
      .update(
        JSON.stringify([
          DEVICE_PROTOCOL,
          pin.merchant_id,
          pin.actor_id,
          pin.origin,
          pin.public_key,
        ]),
      )
      .digest("hex");
  } catch {
    return null;
  }
}

export function readDevicePin(dir: string, origin?: string) {
  let db: DatabaseSync | undefined;
  try {
    const file = join(dir, "state.sqlite");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isFile() || info.nlink !== 1) return null;
    if (!info.size) return;
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("BEGIN");
    return devicePin(db, origin);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// This supplements the existing release verification and executable-tree
// integrity check. A version string or package declaration alone is insufficient.
export function supportsDeviceAuthority(
  directory: string,
  version: string,
  bootstrapUrl?: string,
): boolean {
  try {
    const root = realpathSync(directory);
    if (bootstrapUrl && fileURLToPath(bootstrapUrl) !== join(root, "app/cloud/bootstrap.js"))
      return false;
    const read = (relative: string, limit: number) => {
      const file = join(root, relative);
      const info = lstatSync(file);
      if (!info.isFile() || !info.size || info.size > limit || realpathSync(file) !== file)
        throw Error();
      return readFileSync(file);
    };
    const manifest = JSON.parse(read("build-manifest.json", 8 * 1024 * 1024).toString("utf8"));
    if (
      manifest?.artifact_kind !== "kiwi-merchant-cloud-package" ||
      manifest.runtime_version !== version ||
      !Array.isArray(manifest.files) ||
      manifest.files.length !== manifest.file_count ||
      manifest.files.length > 30000
    )
      return false;
    const required = new Set([
      "package.json",
      "app/cloud/main.js",
      "app/cloud/bootstrap.js",
      "app/cloud/first-device.js",
      "app/cloud/device-authority.js",
      "app/cloud/receive-device-decision.js",
      "app/cloud/device-continuity.js",
      "app/cloud/managed-upgrade/ipc.js",
    ]);
    const paths = new Set<string>();
    const lines: string[] = [];
    for (const entry of manifest.files) {
      if (
        typeof entry?.path !== "string" ||
        paths.has(entry.path) ||
        typeof entry.sha256 !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(entry.sha256)
      )
        return false;
      paths.add(entry.path);
      lines.push(entry.path + "\0" + entry.sha256);
      if (!required.delete(entry.path)) continue;
      const bytes = read(entry.path, 4 * 1024 * 1024);
      if (
        bytes.length !== entry.size ||
        "sha256:" + createHash("sha256").update(bytes).digest("hex") !== entry.sha256
      )
        return false;
      if (entry.path === "package.json") {
        const pkg = JSON.parse(bytes.toString("utf8"));
        if (pkg.version !== version || pkg.kiwiDeviceAuthorityProtocol !== DEVICE_PROTOCOL)
          return false;
      }
    }
    return (
      required.size === 0 &&
      manifest.artifact_sha256 ===
        "sha256:" + createHash("sha256").update(lines.sort().join("\n")).digest("hex")
    );
  } catch {
    return false;
  }
}

/** Read-only compatibility check for a stopped store copy, including the
 * supervisor's last verified pin when it exists. No trust is placed in a
 * user-supplied release name alone. */
export function deviceRollbackStatus(dir: string, target?: { directory: string; version: string }) {
  let journal: DatabaseSync | undefined;
  try {
    const pin = readDevicePin(dir);
    if (pin === null) return "unverified";
    const parent = join(dir, "managed-upgrade");
    const folder = lstatSync(parent, { throwIfNoEntry: false });
    if (folder && !folder.isDirectory()) return "unverified";
    const file = join(parent, "state.sqlite");
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (info) {
      if (!info.isFile() || info.nlink !== 1 || !info.size) return "unverified";
      journal = new DatabaseSync(file, { readOnly: true });
      journal.exec("BEGIN");
      if (journal.prepare("SELECT 1 FROM sqlite_master WHERE name='device_authority'").get()) {
        const row = journal.prepare("SELECT fingerprint FROM device_authority WHERE id=1").get();
        if (row && (!pin || row.fingerprint !== pin)) return "unverified";
      }
    }
    if (pin === undefined) return "not_required";
    if (!target) return "target_required";
    return supportsDeviceAuthority(target.directory, target.version) ? "compatible" : "unsupported";
  } catch {
    return "unverified";
  } finally {
    journal?.close();
  }
}
