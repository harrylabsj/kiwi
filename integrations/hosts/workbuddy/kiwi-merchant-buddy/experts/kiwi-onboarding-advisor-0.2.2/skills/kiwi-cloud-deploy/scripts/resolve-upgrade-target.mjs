import { lstatSync, readFileSync, realpathSync } from "node:fs";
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

// The caller supplies the app ID and origin verified in the current WorkBuddy
// account. This check matches that app to one local deployment, before any mutation.
export function resolveBoundDirectory({ workspace, appId, origin }) {
  const expectedOrigin = workBuddyOrigin(origin);
  if (typeof workspace !== "string" || !path.isAbsolute(workspace) ||
      typeof appId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(appId) || !expectedOrigin) {
    throw new Error("WORKSPACE_AND_VERIFIED_APP_ID_AND_ORIGIN_REQUIRED");
  }

  const root = resolveDirectory(workspace, "WORKSPACE_UNAVAILABLE");
  const markerId = appId.startsWith("wbapp_") ? appId : `wbapp_${appId}`;
  const marker = readRegularFile(path.join(root, `.${markerId}.genie`), "TARGET_MARKER_UNAVAILABLE");
  const field = (key) => {
    const matches = [...marker.matchAll(new RegExp(`^${key}:[ \\t]*([^\\r\\n]+)`, "gm"))];
    return matches.length === 1 ? matches[0][1].trim() : undefined;
  };
  const localDir = field("localDir");
  if (field("appId") !== appId || !localDir) throw new Error("TARGET_MARKER_MISMATCH");

  const candidate = path.resolve(workspace, localDir);
  if (!isInside(path.resolve(workspace), candidate) && !isInside(root, candidate)) {
    throw new Error("TARGET_PATH_OUTSIDE_WORKSPACE");
  }
  const deployment = resolveDirectory(candidate, "TARGET_DIRECTORY_UNAVAILABLE");
  if (!isInside(root, deployment)) throw new Error("TARGET_PATH_OUTSIDE_WORKSPACE");
  return { app_id: appId, origin: expectedOrigin, workspace: root, local_dir: deployment };
}

export function locateUpgradeTarget(options) {
  const target = resolveBoundDirectory(options);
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

export function targetGuidance(code) {
  if (code === "TARGET_CONFIG_UNAVAILABLE" || code === "TARGET_VERSION_UNAVAILABLE") {
    return "在官方应用管理核对本次源工作区。如果平台绑定仍在且发布目录为空，可用本店的受控源文件备份及独立保存的摘要执行 recover-source.mjs restore，再重新核对。";
  }
  if (code === "TARGET_ORIGIN_MISMATCH" || code === "TARGET_MARKER_MISMATCH") {
    return "在当前账号及组织的官方应用列表重新选择原商家，核对应用 ID 和原域名。";
  }
  return "从 WorkBuddy「设置 → 数据管理 → 应用」打开原应用及其绑定的源工作区。换机可用官方恢复的工作区，或进入商家已绑定的固定发布工作区，再运行只读核对。";
}
