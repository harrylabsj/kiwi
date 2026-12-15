import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

function workBuddyOrigin(value) {
  if (typeof value !== "string" || !/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.app\.workbuddy\.host\/?$/.test(value)) {
    return undefined;
  }
  return value.replace(/\/$/, "");
}

function resolveDirectory(directory, errorCode) {
  try {
    if (lstatSync(directory).isDirectory()) return realpathSync(directory);
  } catch {
    // Report only the reason, without exposing an unchecked path.
  }
  throw new Error(errorCode);
}

function readRegularFile(file, errorCode) {
  try {
    if (lstatSync(file).isFile()) return readFileSync(file, "utf8");
  } catch {
    // Report only the reason, without exposing an unchecked path.
  }
  throw new Error(errorCode);
}

function isInside(parent, directory) {
  const relative = path.relative(parent, directory);
  return relative !== "" && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function markerField(marker, key) {
  const matches = [...marker.matchAll(new RegExp(`^${key}:[ \\t]*([^\\r\\n]+)`, "gm"))];
  return matches.length === 1 ? matches[0][1].trim() : undefined;
}

// Resolve existing ancestors even when a second app targets a directory
// which has not been created yet. An unresolved link is not evidence of absence.
function canonicalDestination(candidate) {
  let ancestor = candidate;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("TARGET_BINDINGS_UNVERIFIED");
    ancestor = parent;
  }
  return path.resolve(realpathSync(ancestor), path.relative(ancestor, candidate));
}

// A WorkBuddy web upload is routed by directory. A matching app marker alone
// cannot distinguish two applications that share an upload tree.
function checkPublicationDirectory(root, markerName, deployment) {
  const overlaps = other => other === deployment || isInside(other, deployment) || isInside(deployment, other);
  let conflict = false;
  try {
    for (const name of readdirSync(root)) {
      if (name === markerName || !/^\.wbapp_.*\.genie$/i.test(name)) continue;
      const file = path.join(root, name);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 65536) throw new Error();
      const other = markerField(readFileSync(file, "utf8"), "localDir");
      if (!other || /^["']|\p{Cc}/u.test(other)) throw new Error();
      const candidate = path.resolve(root, other);
      // Compare the written path too: an inactive app may point at a
      // not-yet-created subdirectory or at a link inside the upload tree.
      if (overlaps(candidate) || overlaps(canonicalDestination(candidate))) {
        conflict = true;
        break;
      }
    }
  } catch {
    throw new Error("TARGET_BINDINGS_UNVERIFIED");
  }
  if (conflict) throw new Error("TARGET_DIRECTORY_CONFLICT");
}

// The caller supplies the app ID and origin verified in the current WorkBuddy
// account. This check matches that app to one local deployment, before any mutation.
export function resolveBoundDirectory({ workspace, appId, origin }, { observationOnly = false } = {}) {
  const expectedOrigin = workBuddyOrigin(origin);
  if (typeof workspace !== "string" || !path.isAbsolute(workspace) ||
      typeof appId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(appId) || !expectedOrigin) {
    throw new Error("WORKSPACE_AND_VERIFIED_APP_ID_AND_ORIGIN_REQUIRED");
  }

  const root = resolveDirectory(workspace, "WORKSPACE_UNAVAILABLE");
  const markerId = appId.startsWith("wbapp_") ? appId : `wbapp_${appId}`;
  const marker = readRegularFile(path.join(root, `.${markerId}.genie`), "TARGET_MARKER_UNAVAILABLE");
  const localDir = markerField(marker, "localDir");
  if (markerField(marker, "appId") !== appId || !localDir) throw new Error("TARGET_MARKER_MISMATCH");

  const candidate = path.resolve(workspace, localDir);
  if (!isInside(path.resolve(workspace), candidate) && !isInside(root, candidate)) {
    throw new Error("TARGET_PATH_OUTSIDE_WORKSPACE");
  }
  const deployment = resolveDirectory(candidate, "TARGET_DIRECTORY_UNAVAILABLE");
  if (!isInside(root, deployment)) throw new Error("TARGET_PATH_OUTSIDE_WORKSPACE");
  if (!observationOnly) checkPublicationDirectory(root, `.${markerId}.genie`, deployment);
  return { app_id: appId, origin: expectedOrigin, workspace: root, local_dir: deployment };
}

export function locateUpgradeTarget(options, mode) {
  const target = resolveBoundDirectory(options, mode);
  let config;
  try {
    config = JSON.parse(readRegularFile(path.join(target.local_dir, "cloud.config.json"), "TARGET_CONFIG_UNAVAILABLE"));
  } catch {
    throw new Error("TARGET_CONFIG_UNAVAILABLE");
  }
  if (workBuddyOrigin(config?.public_origin) !== target.origin) throw new Error("TARGET_ORIGIN_MISMATCH");
  return target;
}

export function resolveUpgradeTarget(options) {
  const target = locateUpgradeTarget(options);
  let version;
  try {
    version = JSON.parse(readRegularFile(path.join(target.local_dir, "package.json"), "TARGET_VERSION_UNAVAILABLE"))?.version;
  } catch {
    throw new Error("TARGET_VERSION_UNAVAILABLE");
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(version)) {
    throw new Error("TARGET_VERSION_UNAVAILABLE");
  }
  return { ...target, version };
}

const digest = data => "sha256:" + createHash("sha256").update(data).digest("hex");

export function restoredReceiptPath(target) {
  const root = path.join(target.workspace, ".kiwi-upgrades");
  const state = lstatSync(root, { throwIfNoEntry: false });
  if (state && (!state.isDirectory() || (state.mode & 0o077) ||
      (process.getuid && state.uid !== process.getuid()))) throw new Error("PRIVATE_WORKSPACE_STATE_REQUIRED");
  if (root === target.local_dir || isInside(root, target.local_dir)) throw new Error("TARGET_STATE_OVERLAP");
  const key = digest(JSON.stringify([target.app_id, target.origin, target.local_dir])).slice(7);
  return path.join(root, "restored-" + key + ".json");
}

export function checkRestoredIdentity(target) {
  const file = restoredReceiptPath(target);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new Error("ADOPTION_RECEIPT_REQUIRED");
  if (!stat.isFile() || stat.size > 8192) throw new Error("ADOPTION_RECEIPT_INVALID");
  let doc;
  try { doc = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("ADOPTION_RECEIPT_INVALID"); }
  if (doc?.schema !== "kiwi.workbuddy.restored-export/1" ||
      doc.app_id !== target.app_id || doc.origin !== target.origin ||
      doc.directory !== target.local_dir || !Array.isArray(doc.files) ||
      doc.files.length !== 2 || doc.digest !== digest(JSON.stringify(doc.files))) {
    throw new Error("ADOPTION_RECEIPT_INVALID");
  }
  if (!lstatSync(path.join(target.local_dir, "pilot")).isDirectory()) throw new Error("TARGET_IDENTITY_UNAVAILABLE");
  for (const [index, name] of ["cloud.config.json","pilot/merchant.yaml"].entries()) {
    const hash = digest(readRegularFile(path.join(target.local_dir, name), "TARGET_IDENTITY_UNAVAILABLE"));
    if (doc.files[index]?.path !== name || doc.files[index]?.sha256 !== hash) throw new Error("PRESERVED_IDENTITY_CHANGED");
  }
}

// Only an intact two-file restore can stand in for a missing local version.
export function discoverUpgradeTarget(options) {
  const target = locateUpgradeTarget(options);
  if (lstatSync(path.join(target.local_dir, "package.json"), { throwIfNoEntry: false })) {
    return { ...resolveUpgradeTarget(options), local_program: "present" };
  }
  checkRestoredIdentity(target);
  const entries = readdirSync(target.local_dir);
  const pilot = readdirSync(path.join(target.local_dir, "pilot"));
  if (entries.length !== 2 || pilot.length !== 1) throw new Error("ADOPTION_DIRECTORY_NOT_CONFIG_ONLY");
  return { ...target, local_program: "absent" };
}

/**
 * Optional Catalog installation receipt projection (readStoreOpeningInstallation).
 * Cross-checks the published original store against this exact app and origin.
 * Never grants permission and never reads cookies or signatures; the file must
 * come from the merchant's own read-only Catalog session.
 */
export function checkCatalogInstallation(file, target) {
  if (file === undefined) return;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!path.isAbsolute(file) || !stat?.isFile() || stat.size > 8192) throw new Error("CATALOG_INSTALLATION_INVALID");
  let doc;
  try { doc = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error("CATALOG_INSTALLATION_INVALID"); }
  const installation = doc?.installation;
  if (doc?.status !== "published" || typeof doc?.deploymentRef !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(doc.deploymentRef) ||
      typeof installation?.deployment_id !== "string" || !installation.deployment_id || installation.deployment_id.length > 160 ||
      !Number.isSafeInteger(installation.generation) || installation.generation < 1 ||
      !Number.isSafeInteger(installation.service_epoch) || installation.service_epoch < 1 ||
      typeof installation.artifact_digest !== "string" || !installation.artifact_digest || installation.artifact_digest.length > 160 ||
      installation.app_id !== target.app_id || workBuddyOrigin(installation?.runtime_origin) !== target.origin) {
    throw new Error("CATALOG_INSTALLATION_MISMATCH");
  }
}

export function targetGuidance(code) {
  if (code === "TARGET_DIRECTORY_CONFLICT" || code === "TARGET_BINDINGS_UNVERIFIED") {
    return "请从 WorkBuddy 应用管理核对原应用的独立发布目录。不要删除或改写绑定标记，不要另建应用。";
  }
  if (code === "TARGET_CONFIG_UNAVAILABLE" || code === "TARGET_VERSION_UNAVAILABLE") {
    return "在官方应用管理核对本次源工作区。如果平台绑定仍在且发布目录为空，可用本店的受控源文件备份及独立保存的摘要执行 recover-source.mjs restore，或用本店工作台导出的部署配置及独立摘要执行 recover-source.mjs restore-export，再重新核对。导出配置恢复后本机没有旧程序，prepare 需加 --adopted-config，线上版本仍以原店工作台为准。";
  }
  if (code === "TARGET_ORIGIN_MISMATCH" || code === "TARGET_MARKER_MISMATCH") {
    return "在当前账号及组织的官方应用列表重新选择原商家，核对应用 ID 和原域名。";
  }
  return "从 WorkBuddy「设置 → 数据管理 → 应用」打开原应用及其绑定的源工作区。换机可用官方恢复的工作区，或进入商家已绑定的固定发布工作区，再运行只读核对。";
}
