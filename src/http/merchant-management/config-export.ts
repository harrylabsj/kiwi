/**
 * 工作台「导出部署配置」（设计：docs/workbuddy-upgrade-without-publish-directory.md M2）。
 *
 * 配置的权威副本在云端实例；导出让店主在平台重新绑定的工作区升级原应用时
 * 能取得 `cloud.config.json` 与 `pilot/merchant.yaml` 及独立摘要，无需原发布目录。
 * 两个文件按部署约定不含凭据（bearer 令牌只能走环境变量，profile 只写环境
 * 变量名）；导出前仍做防御性敏感内容检查，命中即拒绝，不输出任何文件内容。
 * 导出动作经本人（直接管理员）确认并写审计，审计不含文件内容。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { ManagementError } from "../../merchant/application/service.js";
import {
  assertVerifiedActor,
  isDirectMerchantOwner,
  type VerifiedActorContext,
} from "../../merchant/application/actor.js";

export interface DeploymentConfigExportFile {
  path: "cloud.config.json" | "pilot/merchant.yaml";
  content: string;
  sha256: string;
}

export interface DeploymentConfigExport {
  format: "kiwi-deployment-config-export/1";
  files: DeploymentConfigExportFile[];
  /** 组合摘要：对 [{path, sha256}] 的规范 JSON 取 SHA-256，供恢复侧独立复核。 */
  digest: string;
}

export interface DeploymentConfigExportAudit {
  event: "deployment_config_export";
  merchantId: string;
  actorId: string;
  requestId: string;
  digest: string;
  files: { path: string; sha256: string }[];
  at: string;
}

export class DeploymentConfigExportError extends Error {
  constructor(readonly code: "CONFIG_EXPORT_INCOMPLETE" | "CONFIG_EXPORT_UNSAFE" | "CONFIG_EXPORT_INVALID") {
    super(code);
  }
}

const SENSITIVE_KEY = /(secret|password|token|credential|private[_-]?key)/i;
const ENV_NAME_KEY = /(_env|_env_file|_environment)$/i;

function sha256Text(text: string): string {
  return "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
}

/** JSON 配置：拒绝任何疑似内联凭据的键（`*_env` 环境变量名引用允许）。 */
function assertJsonConfigSafe(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertJsonConfigSafe(item);
    return;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key) && !ENV_NAME_KEY.test(key)) {
      if (typeof item === "string" && item.trim() !== "") {
        throw new DeploymentConfigExportError("CONFIG_EXPORT_UNSAFE");
      }
    }
    assertJsonConfigSafe(item);
  }
}

/** YAML profile：逐行拒绝 `敏感键: 非空值`（`*_env:` 名称引用与注释允许）。 */
function assertProfileSafe(text: string): void {
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const key = match[1]!;
    const rawValue = match[2]!;
    if (!SENSITIVE_KEY.test(key) || ENV_NAME_KEY.test(key)) continue;
    const value = rawValue.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim();
    if (value !== "" && value !== "null" && value !== "~") {
      throw new DeploymentConfigExportError("CONFIG_EXPORT_UNSAFE");
    }
  }
}

export function exportDeploymentConfig(artifactRoot: string): DeploymentConfigExport {
  const configPath = path.join(artifactRoot, "cloud.config.json");
  const profilePath = path.join(artifactRoot, "pilot", "merchant.yaml");
  let configText: string;
  let profileText: string;
  try {
    configText = readFileSync(configPath, "utf8");
    profileText = readFileSync(profilePath, "utf8");
  } catch {
    throw new DeploymentConfigExportError("CONFIG_EXPORT_INCOMPLETE");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(configText);
  } catch {
    throw new DeploymentConfigExportError("CONFIG_EXPORT_INVALID");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DeploymentConfigExportError("CONFIG_EXPORT_INVALID");
  }
  assertJsonConfigSafe(parsed);
  assertProfileSafe(profileText);
  const files: DeploymentConfigExportFile[] = [
    { path: "cloud.config.json", content: configText, sha256: sha256Text(configText) },
    { path: "pilot/merchant.yaml", content: profileText, sha256: sha256Text(profileText) },
  ];
  const digest = sha256Text(
    JSON.stringify(files.map((file) => ({ path: file.path, sha256: file.sha256 }))),
  );
  return { format: "kiwi-deployment-config-export/1", files, digest };
}

const EXPORT_PATH = "/deployment-config/export";

const SENSITIVE_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

class RouteError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export async function handleDeploymentConfigExport(options: {
  feature?: { artifactRoot: string; ownerActorId: string; audit?: (entry: DeploymentConfigExportAudit) => void };
  merchantId: string;
  allowedOrigins?: readonly string[];
  req: IncomingMessage;
  res: ServerResponse;
  requestId: string;
  authenticate: () => { sessionId: string; ctx: VerifiedActorContext };
  writeGuards: (sessionId: string) => void;
  readBody: () => Promise<unknown>;
  now?: () => Date;
}): Promise<void> {
  const { feature, req, res } = options;
  const headers = { ...SENSITIVE_HEADERS, "x-request-id": options.requestId };
  const writeJson = (status: number, body: object) => {
    res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };
  try {
    const origin = options.allowedOrigins?.length === 1 ? options.allowedOrigins[0] : undefined;
    if (feature === undefined || origin === undefined) {
      writeJson(404, { code: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { ...headers, allow: "POST", "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ code: "method_not_allowed" }));
      return;
    }
    const owner = () => {
      const { sessionId, ctx } = options.authenticate();
      const verified = assertVerifiedActor(ctx, options.now?.() ?? new Date());
      if (verified.merchantId !== options.merchantId || !isDirectMerchantOwner(verified, feature.ownerActorId)) {
        throw new RouteError(403, "forbidden");
      }
      return { sessionId, actorId: verified.actorId, generation: verified.generation };
    };
    const first = owner();
    const origins = req.headersDistinct.origin;
    if (
      origins?.length !== 1 ||
      origins[0] !== origin ||
      req.headersDistinct["x-csrf-token"]?.length !== 1 ||
      (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin")
    ) {
      throw new RouteError(403, "forbidden");
    }
    options.writeGuards(first.sessionId);
    const contentType = req.headersDistinct["content-type"];
    if (contentType?.length !== 1 || !/^application\/json(?:\s*;.*)?$/i.test(contentType[0] ?? "")) {
      throw new RouteError(400, "invalid_input");
    }
    const value = await options.readBody().catch(() => {
      throw new RouteError(400, "invalid_input");
    });
    if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 0) {
      throw new RouteError(400, "invalid_input");
    }
    const fresh = owner();
    if (
      fresh.sessionId !== first.sessionId ||
      fresh.actorId !== first.actorId ||
      fresh.generation !== first.generation
    ) {
      throw new RouteError(401, "unauthorized");
    }
    const exported = exportDeploymentConfig(feature.artifactRoot);
    const at = (options.now?.() ?? new Date()).toISOString();
    feature.audit?.({
      event: "deployment_config_export",
      merchantId: options.merchantId,
      actorId: fresh.actorId,
      requestId: options.requestId,
      digest: exported.digest,
      files: exported.files.map((file) => ({ path: file.path, sha256: file.sha256 })),
      at,
    });
    writeJson(200, { ...exported, exported_at: at });
  } catch (error) {
    if (error instanceof RouteError) {
      writeJson(error.status, { code: error.code });
      return;
    }
    if (error instanceof DeploymentConfigExportError) {
      writeJson(409, { code: error.code });
      return;
    }
    if (error instanceof ManagementError) {
      if (error.code === "unauthorized") writeJson(401, { code: "unauthorized" });
      else if (error.code === "forbidden") writeJson(403, { code: "forbidden" });
      else writeJson(503, { code: "CONFIG_EXPORT_UNAVAILABLE" });
      return;
    }
    writeJson(503, { code: "CONFIG_EXPORT_UNAVAILABLE" });
  }
}

export const DEPLOYMENT_CONFIG_EXPORT_PATH = EXPORT_PATH;
