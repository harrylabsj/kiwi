/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 云端 Runtime 配置（设计 v0.1.2 §8.1）：从平台注入的环境变量解析并**强校验**。
 *
 * 三条硬规则（对应 M1 验收）：
 *   - 端口必须显式来自平台，占用即失败、绝不换端口（T013）；
 *   - 持久状态目录必须显式给出、非临时、且不落在制品内（T014）；
 *   - 公网广告地址下禁止 none/loopback 这类弱认证（T015）。
 *
 * 本模块只回答"能不能启动"；"是否就绪"见 readiness.ts。校验失败一律抛
 * CloudConfigError（带稳定 reason code），调用方据此非零退出并打印，不静默降级。
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import type { A2aAdmissionPolicy } from "../a2a/admission.js";
import { parseA2aAdmissionPolicy } from "../a2a/admission.js";
import { resolveA2aThrottle } from "../a2a/throttle-config.js";
import type { ThrottleOptions } from "../a2a/server/throttle.js";
import * as ownedRuntimeModule from "./owned-runtime.js";
import { tmpdir } from "node:os";
import { parseNewStoreRequest } from "./store-opening.js";
import path from "node:path";

/** 配置错误：code 是稳定的机器可读原因，message 面向操作者（不含凭据值）。 */
export class CloudConfigError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CloudConfigError";
    this.code = code;
  }
}

/** A2A 入站认证模式：弱模式（none/loopback）在云端被拒绝。 */
export type CloudA2aAuth =
  | { mode: "signature" }
  | { mode: "bearer"; tokenEnv: string };

export interface CloudRuntimeConfig {
  workbuddyOpening?: import("./store-opening.js").NewStoreRequest;
  conversationEntry?:true;
  /** Enable the stable launcher on the original host, with OAuth credentials provisioned separately. */
  managedUpgrades?: true;
  /** 平台指定端口（云平台注入 PORT）。 */
  port: number;
  /** 监听地址：平台把公网流量转进来，缺省 0.0.0.0。 */
  bindHost: string;
  /** 公网 origin（来自 publicConfig.endpoint；https，不含路径）。 */
  publicOrigin: string;
  /** 权威状态目录：必须在制品之外（deploy 会覆盖制品内同名文件）。 */
  dataDir: string;
  /** 商家 profile 文件路径。 */
  profilePath: string;
  /** 实际使用的配置文件路径（缺省 <artifactRoot>/cloud.config.json）。 */
  configFile: string;
  /** 商家上传的商品表（设计 §10.1 的"商家上传商品表"路径）；缺省回退 HTTP 商品源。 */
  productsFile?: string;
  /** 就绪检查用的探针 SKU（授权测试商品）。 */
  readinessSku?: string;
  /** 制品根目录（缺省 process.cwd()）：用于数据目录落位校验。 */
  artifactRoot: string;
  /** A2A 入站认证（弱模式已被拒绝）。 */
  a2aAuth: CloudA2aAuth;
  /** A2A 陌生调用者准入策略：open（兼容）/ verified / closed。 */
  a2aAdmission: A2aAdmissionPolicy;
  /** A2A 反滥用限流；云端缺省启用默认档位，可显式关闭或覆盖。 */
  a2aThrottle?: ThrottleOptions;
  /** 紧急止损：强制 closed 准入并关闭公开询价会话（不改服务整体状态）。 */
  a2aKillSwitch: boolean;
  /** readyz 单检查超时（毫秒）：探针不得挂起。 */
  readinessTimeoutMs: number;
  /** Catalog 控制面根 URL；部署配置必须显式提供。 */
  catalogUrl: string;
  /** 本地样例部署标记；不得连接生产 Catalog。 */
  sample: boolean;
  /**
   * 可选：WorkBuddy 分享链接（`KIWI_CLOUD_ACCESS_SHARE_LINK`）。设置后首绑会
   * 随绑定提交访问配置；链接必须指向本实例 publicOrigin，否则构造时即失败。
   * 分享码只进请求体，不进日志。
   */
  accessShareLink?: string;
  /** 显式允许 loopback HTTP Catalog，仅用于本地验证。 */
  allowInsecureCatalog: boolean;
  /** owned 运行模式：off 保持既有行为；require 启用持久 owner/计数/期限。 */
  ownedRuntime: "off" | "require";
  /** require 时经严格校验的策略。 */
  ownedPolicy?: import("./owned-runtime.js").OwnedPolicy;
  /** 准备部署时未提供商家显示名，工作台需提示设置。 */
  merchantNameNeedsUpdate: boolean;
}

/** 制品随包发布的目录：权威状态目录不得落在其中（会被 deploy 覆盖）。 */
const SHIPPED_ARTIFACT_DIRS = ["dist", "contracts", "skills", "node_modules"] as const;

function readEnv(env: Record<string, string | undefined>, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    throw new CloudConfigError(
      "PORT_REQUIRED",
      "缺少平台端口：云端模式必须显式提供 PORT（平台注入），不自动回退随机端口",
    );
  }
  if (!/^\d+$/.test(raw)) {
    throw new CloudConfigError("PORT_INVALID", `PORT 必须是十进制整数（收到 ${raw}）`);
  }
  const port = Number(raw);
  if (port < 1 || port > 65535) {
    throw new CloudConfigError("PORT_INVALID", `PORT 超出范围 1..65535（收到 ${port}）`);
  }
  return port;
}

function isLoopbackOrigin(origin: URL): boolean {
  return (
    origin.hostname === "127.0.0.1" ||
    origin.hostname === "localhost" ||
    origin.hostname === "::1" ||
    origin.hostname === "[::1]"
  );
}

/** 解析并校验公网 origin：https（loopback 本地自检允许 http），不得带路径/查询。 */
function parsePublicOrigin(raw: string | undefined): string {
  if (raw === undefined) {
    throw new CloudConfigError(
      "PUBLIC_ORIGIN_REQUIRED",
      "缺少公网地址：必须提供 publicConfig.endpoint 对应的 origin（https://host）",
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CloudConfigError("PUBLIC_ORIGIN_INVALID", `公网地址不是合法 URL：${raw}`);
  }
  const loopback = isLoopbackOrigin(url);
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    throw new CloudConfigError(
      "PUBLIC_ORIGIN_INSECURE",
      `公网地址必须是 https（仅 loopback 本地自检允许 http）：${raw}`,
    );
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new CloudConfigError(
      "PUBLIC_ORIGIN_HAS_PATH",
      `公网地址只接受 origin（不含路径/查询）：${raw}`,
    );
  }
  return url.origin;
}

/**
 * 解析 A2A 入站认证：只接受 signature / bearer:<ENV>。
 * none 与 loopback 在云端是弱认证——公网可达时二者等价于无认证（T015）。
 */
function parseA2aAuth(env: Record<string, string | undefined>, raw: string | undefined): CloudA2aAuth {
  if (raw === undefined) {
    throw new CloudConfigError(
      "A2A_AUTH_REQUIRED",
      "云端模式必须显式配置 KIWI_CLOUD_A2A_AUTH=signature 或 bearer:<TOKEN_ENV>（禁止缺省 loopback）",
    );
  }
  if (raw === "signature") return { mode: "signature" };
  if (raw.startsWith("bearer:")) {
    const tokenEnv = raw.slice("bearer:".length).trim();
    if (tokenEnv === "") {
      throw new CloudConfigError(
        "A2A_AUTH_INVALID",
        "bearer 模式必须给出承载令牌的环境变量名：bearer:<TOKEN_ENV>",
      );
    }
    const token = readEnv(env, tokenEnv);
    if (token === undefined) {
      throw new CloudConfigError(
        "A2A_AUTH_TOKEN_MISSING",
        `bearer 令牌环境变量 ${tokenEnv} 未设置或为空`,
      );
    }
    return { mode: "bearer", tokenEnv };
  }
  throw new CloudConfigError(
    "A2A_AUTH_WEAK",
    `云端拒绝弱认证模式 ${raw}：公网可达时必须使用 signature 或 bearer:<TOKEN_ENV>`,
  );
}

/**
 * 规范化目标路径但不创建任何目录：从最近存在祖先取真实路径，再把不存在的后缀接回去。
 *
 * 语义约束（见 CLOUD-CONFIG-TMPDIR-CANONICALITY 工单）：
 *   - 只容忍 `ENOENT`/`ENOTDIR`（路径尚未创建）——其它错误一律上抛，由调用方转成稳定错误码；
 *   - 绝不回退到纯词面比较，避免 macOS `/var` ↔ `/private/var` 这类别名绕过临时目录拒绝。
 *
 * @internal 仅导出给单元测试使用，不属于公开 API。
 */
export function __canonicalizePathWithoutCreate(target: string): string {
  let current = path.resolve(target);
  const missing: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * 按路径分量判断包含关系（`child` 等于或位于 `parent` 之下）。
 *
 * 与字符串前缀不同，`/a/bc` 不会被判定为在 `/a/b` 内。
 *
 * @internal 仅导出给单元测试使用，不属于公开 API。
 */
export function __isPathInsideOrEqual(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

/** 权威状态目录落位校验：绝对路径、非临时目录、不落在制品随包目录内。 */
function assertDataDirPlacement(dataDir: string, artifactRoot: string): void {
  if (!path.isAbsolute(dataDir)) {
    throw new CloudConfigError("DATA_DIR_NOT_ABSOLUTE", `状态目录必须是绝对路径：${dataDir}`);
  }
  const resolved = path.resolve(dataDir);
  const root = path.resolve(artifactRoot);
  // 临时目录判定走规范化真实路径：词面比较会被 symlink/别名（macOS /var → /private/var）绕过。
  // 规范化失败必须 fail-closed，不得退回词面比较。
  let canonicalData: string;
  let canonicalTmp: string;
  try {
    canonicalTmp = realpathSync.native(path.resolve(tmpdir()));
    canonicalData = __canonicalizePathWithoutCreate(resolved);
  } catch (error) {
    const code = (error as { code?: string }).code ?? "UNKNOWN";
    throw new CloudConfigError(
      "DATA_DIR_CANONICALIZATION_FAILED",
      `状态目录无法规范化为真实路径（${code}），拒绝在无法判定是否临时目录时启动：${dataDir}`,
    );
  }
  if (__isPathInsideOrEqual(canonicalData, canonicalTmp)) {
    throw new CloudConfigError(
      "DATA_DIR_EPHEMERAL",
      `状态目录不得位于临时目录（重启即丢）：${resolved}`,
    );
  }
  if (resolved === root) {
    throw new CloudConfigError("DATA_DIR_IS_ARTIFACT_ROOT", "状态目录不得等于制品根目录");
  }
  const rel = path.relative(root, resolved);
  if (rel !== "" && !rel.startsWith(".." + path.sep) && rel !== "..") {
    const first = rel.split(path.sep)[0] ?? "";
    if ((SHIPPED_ARTIFACT_DIRS as readonly string[]).includes(first)) {
      throw new CloudConfigError(
        "DATA_DIR_INSIDE_SHIPPED_DIR",
        `状态目录落在随包目录 ${first}/ 内，deploy 会用制品同名文件覆盖它：${resolved}`,
      );
    }
  }
}

export interface LoadCloudConfigOptions {
  /** 制品根目录（缺省 process.cwd()；平台实测 cwd=/workspace）。 */
  artifactRoot?: string;
  /**
   * 配置文件路径（缺省 `<artifactRoot>/cloud.config.json`；不存在则跳过）。
   * 平台只注入 PORT，其余非敏感配置随部署包提供；**环境变量优先于文件**。
   */
  configFile?: string;
}

/** 配置文件内容（全部非敏感；凭据一律拒绝）。 */
export interface CloudConfigFile {
  workbuddy_opening?: unknown;
  workbuddy_entry?:unknown;
  managed_upgrades?: boolean;
  public_origin?: string;
  data_dir?: string;
  profile?: string;
  products_file?: string;
  readiness_sku?: string;
  catalog_url?: string;
  sample?: boolean;
  allow_insecure_catalog?: boolean;
  merchant_name_needs_update?: boolean;
  bind_host?: string;
  /** 可选 owned 运行模式（MANAGER-APPROVAL-SCOPE-v2 §B）；缺省/缺字段=off。 */
  owned_runtime?: string;
  /** require 时的最小策略（全部字段必填，严格校验）。 */
  owned_policy?: unknown;
  readyz_timeout_ms?: number;
  a2a_auth?: { mode?: string } | string;
  /** 可选：open | verified | closed；缺省 open（保持现有匿名接待行为）。 */
  a2a_admission?: string;
  /** 可选："1"/"off" 或 ThrottleOptions JSON；缺省启用默认档位。 */
  a2a_throttle?: string;
  /** 可选：true 时强制 closed 准入并关闭公开询价（紧急止损）。 */
  a2a_kill_switch?: boolean;
}

/** 读配置文件（不存在返回 undefined；内容非法即抛错，不静默忽略）。 */
export function readCloudConfigFile(file: string): CloudConfigFile | undefined {
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new CloudConfigError(
      "CONFIG_FILE_INVALID",
      `配置文件不是合法 JSON：${file}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CloudConfigError("CONFIG_FILE_INVALID", `配置文件必须是 JSON 对象：${file}`);
  }
  return parsed as CloudConfigFile;
}

/**
 * 文件里的 A2A 认证：**只接受 signature**。
 * bearer 需要令牌，令牌不得进部署包（密钥不进制品），因此 bearer 只能经环境变量提供。
 */
function parseA2aAuthFromFile(file: CloudConfigFile, source: string): string | undefined {
  const raw = file.a2a_auth;
  if (raw === undefined) return undefined;
  const mode = typeof raw === "string" ? raw : raw.mode;
  if (mode === undefined) return undefined;
  if (mode === "signature") return "signature";
  throw new CloudConfigError(
    "CONFIG_FILE_AUTH_UNSUPPORTED",
    `配置文件（${source}）只能声明 a2a_auth.mode="signature"；` +
      `bearer 令牌必须经环境变量提供（密钥不进部署包）`,
  );
}

/**
 * 装载云端配置：**环境变量 > 配置文件 > 缺省值**。
 * 任何缺失/不安全项都抛 CloudConfigError，绝不回退到不安全缺省。
 */
export function loadCloudConfig(
  env: Record<string, string | undefined> = process.env,
  options: LoadCloudConfigOptions = {},
): CloudRuntimeConfig {
  const artifactRoot = path.resolve(
    options.artifactRoot ?? readEnv(env, "KIWI_CLOUD_ARTIFACT_ROOT") ?? process.cwd(),
  );
  const configFile = path.resolve(
    options.configFile ?? readEnv(env, "KIWI_CLOUD_CONFIG") ?? path.join(artifactRoot, "cloud.config.json"),
  );
  const file = readCloudConfigFile(configFile) ?? {};
  const fromFile = (value: string | undefined): string | undefined =>
    value === undefined || value.trim() === "" ? undefined : value.trim();

  const port = parsePort(readEnv(env, "KIWI_CLOUD_PORT") ?? readEnv(env, "PORT"));
  const publicOrigin = parsePublicOrigin(
    readEnv(env, "KIWI_CLOUD_PUBLIC_ORIGIN") ?? fromFile(file.public_origin),
  );
  const bindHost = readEnv(env, "KIWI_CLOUD_BIND_HOST") ?? fromFile(file.bind_host) ?? "0.0.0.0";
  const dataDir = readEnv(env, "KIWI_CLOUD_DATA_DIR") ?? fromFile(file.data_dir);
  if (dataDir === undefined) {
    throw new CloudConfigError(
      "DATA_DIR_REQUIRED",
      "缺少权威状态目录：必须显式提供 KIWI_CLOUD_DATA_DIR 或配置文件的 data_dir（禁止退回临时目录）",
    );
  }
  assertDataDirPlacement(dataDir, artifactRoot);

  const profilePath = readEnv(env, "KIWI_CLOUD_PROFILE") ?? fromFile(file.profile);
  if (profilePath === undefined) {
    throw new CloudConfigError(
      "PROFILE_REQUIRED",
      "缺少商家 profile：必须显式提供 KIWI_CLOUD_PROFILE 或配置文件的 profile（云端不从交互式 CLI 推导）",
    );
  }
  const a2aAuthRaw =
    readEnv(env, "KIWI_CLOUD_A2A_AUTH") ?? parseA2aAuthFromFile(file, configFile);
  const a2aAuth = parseA2aAuth(env, a2aAuthRaw);
  let a2aThrottle: ThrottleOptions | undefined;
  try {
    // 云端缺省启用默认档位（公网 A2A 必须有基本反滥用）；显式 0/off 才关闭。
    a2aThrottle = resolveA2aThrottle(
      readEnv(env, "KIWI_CLOUD_A2A_THROTTLE") ?? file.a2a_throttle ?? "1",
    );
  } catch (err) {
    throw new CloudConfigError(
      "A2A_THROTTLE_INVALID",
      `A2A 限流配置非法：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const killRaw = readEnv(env, "KIWI_CLOUD_A2A_KILL_SWITCH");
  if (killRaw !== undefined && !["0", "1", "true", "false"].includes(killRaw.trim().toLowerCase())) {
    throw new CloudConfigError("A2A_KILL_SWITCH_INVALID", "KIWI_CLOUD_A2A_KILL_SWITCH 只能是 0/1/true/false");
  }
  if (file.a2a_kill_switch !== undefined && typeof file.a2a_kill_switch !== "boolean") {
    throw new CloudConfigError("A2A_KILL_SWITCH_INVALID", "a2a_kill_switch 必须是布尔值");
  }
  const a2aKillSwitch =
    killRaw === undefined
      ? file.a2a_kill_switch === true
      : ["1", "true"].includes(killRaw.trim().toLowerCase());
  let a2aAdmission: A2aAdmissionPolicy;
  try {
    a2aAdmission = parseA2aAdmissionPolicy(
      readEnv(env, "KIWI_CLOUD_A2A_ADMISSION") ?? file.a2a_admission ?? "open",
    );
  } catch (err) {
    throw new CloudConfigError(
      "A2A_ADMISSION_INVALID",
      `A2A 准入策略非法：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const timeoutRaw =
    readEnv(env, "KIWI_CLOUD_READYZ_TIMEOUT_MS") ??
    (file.readyz_timeout_ms !== undefined ? String(file.readyz_timeout_ms) : undefined);
  const readinessTimeoutMs = timeoutRaw === undefined ? 2000 : Number(timeoutRaw);
  if (!Number.isFinite(readinessTimeoutMs) || readinessTimeoutMs <= 0) {
    throw new CloudConfigError(
      "READYZ_TIMEOUT_INVALID",
      `readyz 超时必须是正数（收到 ${timeoutRaw}）`,
    );
  }

  const productsFile = readEnv(env, "KIWI_CLOUD_PRODUCTS_FILE") ?? fromFile(file.products_file);
  const readinessSku = readEnv(env, "KIWI_CLOUD_READINESS_SKU") ?? fromFile(file.readiness_sku);
  if (file.sample !== undefined && typeof file.sample !== "boolean") {
    throw new CloudConfigError("SAMPLE_FLAG_INVALID", "sample 必须是布尔值");
  }
  if (file.allow_insecure_catalog !== undefined && typeof file.allow_insecure_catalog !== "boolean") {
    throw new CloudConfigError("CATALOG_INSECURE_FLAG_INVALID", "allow_insecure_catalog 必须是布尔值");
  }
  if (file.merchant_name_needs_update !== undefined && typeof file.merchant_name_needs_update !== "boolean") {
    throw new CloudConfigError("MERCHANT_NAME_FLAG_INVALID", "merchant_name_needs_update 必须是布尔值");
  }
  const sample = file.sample === true;
  const allowInsecureCatalog = file.allow_insecure_catalog === true;
  // 只做"字符串存在"判断；链接本身的形状与 origin 归属由连接服务在构造时
  // fail-closed 校验（它才知道本实例的 publicOrigin）。
  const rawAccessLink = (readEnv(env, "KIWI_CLOUD_ACCESS_SHARE_LINK") ?? "").trim();
  const catalogUrl = parseCatalogUrl(readEnv(env, "KIWI_CATALOG_URL") ?? fromFile(file.catalog_url), {
    sample,
    allowInsecureCatalog,
  });

  let opening;
  if (file.workbuddy_opening !== undefined) {
    try {
      opening = parseNewStoreRequest(file.workbuddy_opening);
      if (opening.origin !== publicOrigin || sample || !productsFile || !catalogUrl ||
          !catalogUrl.startsWith("https://") || file.merchant_name_needs_update === true || a2aAuth.mode !== "signature") {
        throw new Error("invalid store configuration");
      }
    } catch {
      throw new CloudConfigError("WORKBUDDY_OPENING_INVALID", "开店请求需匹配本店地址、正式店名、签名及目录配置");
    }
  }
  if(file.workbuddy_entry!==undefined&&(file.workbuddy_entry!=="conversation"||!opening)){
    throw new CloudConfigError("WORKBUDDY_ENTRY_INVALID","会话入口只允许与本次新店安装请求一同配置");
  }
  const ownedRaw = file.owned_runtime ?? "off";
  const managedEnv = readEnv(env, "KIWI_CLOUD_MANAGED_UPGRADES");
  if ((file.managed_upgrades !== undefined && typeof file.managed_upgrades !== "boolean") ||
      (managedEnv !== undefined && managedEnv !== "1" && managedEnv !== "0")) {
    throw new CloudConfigError("MANAGED_UPGRADES_INVALID", "managed_upgrades 须为布尔值，环境变量只接受 1 或 0。");
  }
  const managedUpgrades = managedEnv !== undefined ? managedEnv === "1" : file.managed_upgrades === true;
  if (managedUpgrades && ownedRaw !== "off") {
    throw new CloudConfigError("MANAGED_UPGRADES_OWNED_CONFLICT", "限额运行模式由其原宿主管理升级。");
  }
  if (ownedRaw !== "off" && ownedRaw !== "require") {
    throw new CloudConfigError("OWNED_RUNTIME_INVALID", `OWNED_RUNTIME_INVALID: owned_runtime 只能是 off|require（${String(ownedRaw)}）`);
  }
  let ownedPolicy: import("./owned-runtime.js").OwnedPolicy | undefined;
  if (ownedRaw === "require") {
    if (file.owned_policy === undefined) {
      throw new CloudConfigError("OWNED_POLICY_REQUIRED", "OWNED_POLICY_REQUIRED: owned_runtime=require 必须提供 owned_policy");
    }
    const { validateOwnedPolicy } = ownedRuntimeModule;
    try {
      ownedPolicy = validateOwnedPolicy(file.owned_policy, Date.now());
    } catch (error) {
      const code = (error as { code?: string }).code ?? "OWNED_POLICY_INVALID";
      throw new CloudConfigError(code, `${code}: owned_policy 校验失败（${(error as Error).message}）`);
    }
  }

  return {
    port,
    bindHost,
    ...(managedUpgrades ? { managedUpgrades: true as const } : {}),
    ...(opening ? {workbuddyOpening:opening} : {}),
    ...(file.workbuddy_entry==="conversation"?{conversationEntry:true as const}:{}),
    ownedRuntime: ownedRaw,
    ...(ownedPolicy !== undefined ? { ownedPolicy } : {}),
    publicOrigin,
    dataDir: path.resolve(dataDir),
    profilePath: path.resolve(profilePath),
    artifactRoot,
    configFile,
    ...(productsFile !== undefined ? { productsFile: path.resolve(productsFile) } : {}),
    ...(readinessSku !== undefined ? { readinessSku } : {}),
    catalogUrl,
    sample,
    allowInsecureCatalog,
    ...(rawAccessLink !== "" ? { accessShareLink: rawAccessLink } : {}),
    merchantNameNeedsUpdate: file.merchant_name_needs_update === true,
    a2aAuth,
    a2aAdmission,
    ...(a2aThrottle !== undefined ? { a2aThrottle } : {}),
    a2aKillSwitch,
    readinessTimeoutMs: Math.floor(readinessTimeoutMs),
  };
}

/** Catalog URL 必须是 HTTPS origin；loopback HTTP 需显式测试开关。 */
function parseCatalogUrl(
  raw: string | undefined,
  options: { sample: boolean; allowInsecureCatalog: boolean },
): string {
  if (raw === undefined) throw new CloudConfigError("CATALOG_URL_REQUIRED", "云端配置必须提供 catalog_url");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CloudConfigError("CATALOG_URL_INVALID", `catalog_url 不是合法 URL：${raw}`);
  }
  const loopback = isLoopbackOrigin(url);
  if (url.username || url.password || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new CloudConfigError("CATALOG_URL_INVALID", "catalog_url 必须是 origin，不得带凭据、路径、查询或片段");
  }
  if (url.protocol !== "https:" && !(options.allowInsecureCatalog && loopback && url.protocol === "http:")) {
    throw new CloudConfigError(
      "CATALOG_URL_INSECURE",
      `catalog_url 必须是 https（loopback http 需显式 allow_insecure_catalog）：${raw}`,
    );
  }
  if (options.sample && !loopback) {
    throw new CloudConfigError("SAMPLE_CATALOG_FORBIDDEN", "sample 部署不能连接生产 Catalog");
  }
  if (options.allowInsecureCatalog && !(loopback && url.protocol === "http:")) {
    throw new CloudConfigError("CATALOG_INSECURE_FLAG_INVALID", "allow_insecure_catalog 只适用于 loopback http");
  }
  return url.origin;
}

/** 供启动日志使用的脱敏摘要（不含令牌、密钥与账号标识）。 */
export function describeCloudConfig(config: CloudRuntimeConfig): Record<string, string | number> {
  return {
    port: config.port,
    bindHost: config.bindHost,
    publicOrigin: config.publicOrigin,
    dataDir: config.dataDir,
    a2aAuth: config.a2aAuth.mode === "signature" ? "signature" : `bearer(${config.a2aAuth.tokenEnv})`,
  };
}

/**
 * 生产禁演示价回退（设计 §10.2 / §15.3）：profile 打开演示价兜底即拒绝启动。
 * 演示价会让"商品源失联"看起来像有报价——属于权威状态失真，不做运行时警告了事。
 */
export function assertNoDemoPriceFallback(profile: { commerce?: { allow_demo_price_fallback?: boolean } }): void {
  if (profile.commerce?.allow_demo_price_fallback === true) {
    throw new CloudConfigError(
      "DEMO_PRICE_FALLBACK_FORBIDDEN",
      "云端生产禁止演示价回退（commerce.allow_demo_price_fallback=true）：请改用真实商品源",
    );
  }
}
