#!/usr/bin/env node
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
 * kiwi — standalone commerce negotiation agent runtime.
 *
 * Commands:
 *   kiwi doctor --profile <file>            Read-only diagnostics.
 *   kiwi agent run --profile <file> --once  Process at most one claimed message.
 *   kiwi agent run --profile <file>         Foreground serial polling until
 *                                           SIGINT/SIGTERM (exit 0).
 *   kiwi tui --profile <file>               Interactive operator TUI
 *                                           (supervised by default).
 *   kiwi init|up|status|logs|down --dir <instance-dir>
 *                                           Managed-local product lifecycle.
 */

import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { isIP } from "node:net";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { NegotiationApprovalStore } from "./a2a/server/negotiation-approvals.js";
import { createNegotiationOps } from "./merchant/negotiation-ops.js";
import { MerchantWatchService } from "./merchant/watch/service.js";
import { WecomWebhookChannel, type WatchChannel } from "./merchant/watch/notify.js";
import { WeixinOpsBot } from "./merchant/watch/weixin.js";
import { loadWatchState, watchStatePath } from "./merchant/watch/state.js";
import { fileURLToPath } from "node:url";
import { Writable } from "node:stream";

import { startA2aNode, type A2aNodeHandle } from "./a2a/node.js";
import type { ChatA2aNode } from "./agent/chat-tui.js";
import { runChatTui } from "./agent/chat-tui.js";
import { buildChatKernel, buildClient, defaultChatProfile } from "./agent/kernel-builder.js";

import { AgentKernel } from "./agent/kernel.js";
import { loadProfile, ProfileError, type AgentProfile } from "./config/profile.js";
import { toMinorUnits } from "./protocol/legacy-shopping-negotiation/money.js";
import {
  catalogOwnerTokenEnv,
  DEFAULT_CATALOG_OWNER_TOKEN_ENV,
  shoppingCredentialIsSeparate,
  shoppingTokenEnv,
} from "./config/credentials.js";

import type { CommerceClient } from "./commerce/types.js";
import { CommerceError } from "./commerce/types.js";
import { runDoctor } from "./doctor.js";
import { EXIT } from "./exit-codes.js";
import { createDeterministicStreamFn } from "./runtime/fake-model.js";
import { runForeground } from "./runtime/foreground.js";
import { runNegotiationTurn, type TurnReport } from "./runtime/negotiation-turn.js";
import { isFakeProvider, realStreamFn } from "./runtime/model.js";
import { OperatorController } from "./operator/controller.js";
import { DeterministicNegotiationRunner } from "./operator/runner.js";
import { FileOperatorEventStore, OperatorStoreError } from "./operator/store.js";
import { createStrategyEngine } from "./operator/strategy.js";
import { runTui } from "./operator/tui.js";
import { runInit } from "./supervisor/init.js";
import { runMcpServe } from "./mcp/cli.js";
import { runHttpServe } from "./http/cli.js";
import { runGatewayServe } from "./merchant-gateway/cli.js";
import {
  DEFAULT_MERCHANT_MCP_HOST,
  DEFAULT_MERCHANT_MCP_PATH,
  DEFAULT_MERCHANT_MCP_PORT,
  startMerchantMcpServer,
} from "./mcp/merchant-server.js";
import { resolveMerchantMcpDirs } from "./mcp/merchant-dirs.js";
import {
  DEFAULT_MERCHANT_WORKBENCH_PORT,
  startStandaloneMerchantWorkbench,
} from "./merchant/workbench-server.js";
import { MerchantPolicyRuntime } from "./merchant-core/policy-runtime.js";
import { MerchantAdminSessions, writeAdminCredentials } from "./auth/merchant-sessions.js";
import { createPairingCode, revokePairedCredential } from "./auth/merchant-pairing.js";
import {
  assembleMerchantRuntime,
  type MerchantRuntimeAssembly,
} from "./mcp/merchant-runtime-assembly.js";
import { MerchantRuntimeManager } from "./merchant-runtime/manager.js";
import { buildRuntimeServiceSpecs } from "./merchant-runtime/services.js";
import { collectMerchantHealth } from "./merchant-runtime/health.js";
import { MerchantJobs, standardMerchantJobs } from "./merchant-runtime/jobs.js";
import { runBackup } from "./merchant-runtime/backup.js";
import { expireOverdueOffers } from "./merchant-runtime/expire-offers.js";
import { connectMerchant } from "./cloud/merchant-connect.js";
import { rotateEnrollmentSigningKey } from "./cloud/binding/enrollment-key-recovery.js";
import { credentialFingerprint, rotateMerchantCredential, type MerchantCredentialRotationOptions } from "./merchant-credential-rotation.js";
import { runMerchantCredentialDoctor } from "./merchant-runtime/credential-doctor.js";
import { runCredentialRotationSchedule, type CredentialRotationScheduleStatus, writeCredentialRotationScheduleStatus } from "./merchant-runtime/credential-rotation-scheduler.js";

function readRegistrationStatus(dataDir: string): { ok: boolean; error?: string } | undefined {
  try {
    const value = JSON.parse(readFileSync(path.join(dataDir, "registration.json"), "utf8")) as {
      ok?: unknown;
      error?: unknown;
    };
    return {
      ok: value.ok === true,
      ...(typeof value.error === "string" ? { error: value.error } : {}),
    };
  } catch {
    return undefined;
  }
}

function countPendingMerchantCommands(dataDir: string): number | undefined {
  try {
    const db = new DatabaseSync(path.join(dataDir, "state.sqlite"));
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS count FROM action_candidates WHERE status = 'pending_approval'")
        .get() as { count?: number } | undefined;
      return typeof row?.count === "number" ? row.count : 0;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

function merchantCredentialRotationSettings(env: Record<string, string | undefined> = process.env):
  | { pollIntervalSeconds: number; rotateBeforeSeconds: number }
  | { error: string } {
  const parse = (name: string, fallback: number, minimum: number, maximum: number): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : undefined;
  };
  const pollIntervalSeconds = parse("KIWI_MERCHANT_TOKEN_ROTATION_POLL_SECONDS", 300, 60, 300);
  const rotateBeforeSeconds = parse("KIWI_MERCHANT_TOKEN_ROTATE_BEFORE_SECONDS", 7 * 86400, 3600, 30 * 86400);
  if (pollIntervalSeconds === undefined || rotateBeforeSeconds === undefined) return { error: "invalid_rotation_schedule_env" };
  return { pollIntervalSeconds, rotateBeforeSeconds };
}
import { agentDirName, DEFAULT_AGENTS_ROOT } from "./agent/agent-db.js";
import { writeFileAtomic } from "./fs/atomic-write.js";
import { ProfileCredentialBroker } from "./agent/merchant/credential-broker.js";
import { HttpMerchantClient } from "./agent/merchant/merchant-client.js";
import { runDown, runStatus, runUp, SupervisorError } from "./supervisor/manage.js";
import { parseLogLines, runLogs } from "./supervisor/logs.js";
import { StackConfigError } from "./supervisor/stack-config.js";
import {
  cmdProductDoctor,
  productHelp,
  PRODUCT_VERSION,
  DEFAULT_CATALOG_URL,
  DEFAULT_PROFILE_PATH,
} from "./product-cli.js";
import { cmdWeixin, weixinUsage } from "./weixin/cli-weixin.js";
import {
  DEFAULT_SHOPPING_DB_PATH,
  DEFAULT_CREDENTIALS_ENV_PATH,
  loadMerchantCredentials,
  reloadMerchantCredential,
  inspectMerchantCredentialStorage,
  merchantInit,
  generateMerchantId,
  slugifyMerchantId,
} from "./product-init.js";
import readline from "node:readline";
import { buyerInit, buyerSearch, buyerTasks } from "./product-buyer.js";
import {
  supplierList,
  supplierMetrics,
  supplierPause,
  supplierPrefer,
  supplierRemove,
  supplierSave,
  supplierWatch,
} from "./product-supplier.js";
import { merchantStats } from "./product-merchant.js";
import { merchantPublish } from "./product-publish.js";
import { catalogServe } from "./product-catalog.js";
import {
  detectPublicIp,
  extractPublicDomain,
  runMerchantSetupPublic,
  SetupPublicError,
  validatePublicDomain,
} from "./product-setup-public.js";

const USAGE = `kiwi ${PRODUCT_VERSION} — commerce negotiation agent runtime

Usage:
  kiwi init --dir <dir> [--shopping-cli-src <path>] [--fake]
                                          Create a managed-local instance
  kiwi up --dir <dir>                     Start gateway + enabled agents (idempotent)
  kiwi status --dir <dir>                 Structured JSON instance status
  kiwi logs --dir <dir> [--lines N]       Redacted, labeled tail of instance logs
  kiwi down --dir <dir>                   Verified shutdown of this instance only
  kiwi doctor --profile <file>            Read-only diagnostics (no writes)
  kiwi agent run --profile <file> --once  Run one negotiation turn, then exit
  kiwi agent run --profile <file>         Foreground serial polling (SIGINT/SIGTERM to stop)
  kiwi agent serve --profile <file> [--catalog <url>] [--port N] [--no-chat]
                                          Run a merchant A2A server + register in kiwi-catalog
                                          (default: also opens the kiwi> conversation)
  kiwi tui --profile <file> [--data-dir <dir>]
                                          Interactive operator TUI (supervised by default;
                                          approves candidates before any formal submit)
  kiwi [--no-a2a]                         Conversation TUI + auto A2A node (merchant
                                          registers in kiwi-catalog); /profile /a2a
                                          /discover /negotiate /register in-session
  kiwi chat --profile <file> [--data-dir <dir>]
                                          Main conversation with Principal Memory (v0.3.0-A)
  kiwi weixin [--profile <file>] [--allow id,...] [--relogin] [--a2a]
                                          WeChat remote control (scan QR to log in)
  kiwi metrics --dir <dir>                Handoff/negotiation ledger metrics (JSONL)
  kiwi catalog serve [--db <file>] [--host <host>] [--port <port>]
                                          Start the standalone kiwi-catalog service
                                          (foreground; requires pip install kiwi-catalog)
  kiwi locks list --data-dir <dir>        List residual ledger/enrollment lock files
  kiwi locks recover-ledger --data-dir <dir> --negotiation-id <id> [--force]
                                          Explicitly clear one negotiation's lock files
  kiwi locks recover-enrollment --data-dir <dir> [--claim <file>] [--force]
                                          Explicitly clear the enrollment store lock / claim

Product layer (product-strategy rev1.1 §10/§19):
  kiwi buyer --help                       Kiwi Buyer command tree
  kiwi merchant --help                    Kiwi Merchant command tree
  kiwi setup-hermes                       One-click: wire kiwi-buyer-mcp into Hermes
                                          (hermes mcp add + skills install)
  kiwi mcp serve-aily                     Start the read-only Kiwi search MCP for Feishu Aily
  kiwi network --help                     Kiwi Network command tree
  kiwi demo [a|b]                         One-command local multi-merchant demo
                                          (Issue 13; 1 buyer + catalog + 3 merchants
                                          + fan-out RFQ → Agreement → Handoff, no
                                          LLM/API key/no internet/no real transaction)
  kiwi doctor                             Aggregate health: kiwi runtime +
                                          shopping-cli presence + kiwi-catalog
                                          reachability (no --profile needed)

  kiwi --version                          Print version
  kiwi --help                             This help

Profiles select the role (buyer or merchant); both share the same runtime.
Turn reports are printed as JSONL (one JSON object per line) and never
contain secrets or private policy values. Secrets come from environment
variables named in the profile (commerce.token_env, model.api_key_env);
they are never read from or written to the profile file.

Public A2A exposure: KIWI_A2A_PUBLIC_URL=https://<domain> advertises the
public address (the node still binds 127.0.0.1 behind a reverse proxy);
KIWI_A2A_AUTH selects inbound auth — "loopback" (local development /
proxy-is-the-boundary only; a public advertised address prints a loud
warning), "none" (trusted networks/tests), or "bearer:<token>"
(recommended for public nodes).
`;

interface ParsedArgs {
  command: string[];
  profile?: string;
  dir?: string;
  lines?: string;
  shoppingCliSrc?: string;
  shoppingCliDb?: string;
  shoppingCliPath?: string;
  shoppingCliMerchant?: string;
  allowEmptyProjectionReconcile: boolean;
  merchantId?: string;
  merchantName?: string;
  merchantToken?: string;
  publicUrl?: string;
  output?: string;
  force: boolean;
  noInstall: boolean;
  agentId?: string;
  ownerId?: string;
  autoNegotiate: boolean;
  limit?: string;
  days?: string;
  category?: string;
  region?: string;
  listingType?: string;
  dataDir?: string;
  catalogDb?: string;
  catalogHost?: string;
  once: boolean;
  fake: boolean;
  catalog?: string;
  port?: number;
  noChat: boolean;
  noA2a: boolean;
  a2aExplicit: boolean;
  weixinAllow?: string;
  relogin: boolean;
  qrScale: number;
  noQr: boolean;
  domain?: string;
  check: boolean;
  caddyfile?: string;
  file?: string;
  yes: boolean;
  query?: string;
  interval?: string;
  scope?: string;
  expires?: string;
}

/** 导出供测试（审查 P2-L：--a2a flag 解析回归锁定）。 */
export function parseArgs(argv: string[]): ParsedArgs {
  const command: string[] = [];
  let profile: string | undefined;
  let dir: string | undefined;
  let lines: string | undefined;
  let shoppingCliSrc: string | undefined;
  let shoppingCliDb: string | undefined;
  let shoppingCliPath: string | undefined;
  let shoppingCliMerchant: string | undefined;
  let merchantId: string | undefined;
  let merchantName: string | undefined;
  let merchantToken: string | undefined;
  let publicUrl: string | undefined;
  let output: string | undefined;
  let force = false;
  let noInstall = false;
  let allowEmptyProjectionReconcile = false;
  let agentId: string | undefined;
  let ownerId: string | undefined;
  let autoNegotiate = false;
  let limit: string | undefined;
  let days: string | undefined;
  let category: string | undefined;
  let region: string | undefined;
  let listingType: string | undefined;
  let dataDir: string | undefined;
  let catalog: string | undefined;
  let port: number | undefined;
  let catalogDb: string | undefined;
  let catalogHost: string | undefined;
  let once = false;
  let fake = false;
  let noChat = false;
  let noA2a = false;
  let a2aExplicit = false;
  let weixinAllow: string | undefined;
  let relogin = false;
  let qrScale = 1;
  let noQr = false;
  let domain: string | undefined;
  let check = false;
  let caddyfile: string | undefined;
  let file: string | undefined;
  let yes = false;
  let query: string | undefined;
  let interval: string | undefined;
  let scope: string | undefined;
  let expires: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--profile") {
      profile = argv[++i];
    } else if (arg === "--dir") {
      dir = argv[++i];
    } else if (arg === "--lines") {
      lines = argv[++i];
    } else if (arg === "--shopping-cli-src") {
      shoppingCliSrc = argv[++i];
    } else if (arg === "--shopping-cli-db") {
      shoppingCliDb = argv[++i];
    } else if (arg === "--shopping-cli-path") {
      shoppingCliPath = argv[++i];
    } else if (arg === "--shopping-cli-merchant") {
      shoppingCliMerchant = argv[++i];
    } else if (arg === "--merchant-id") {
      merchantId = argv[++i];
    } else if (
      arg === "--merchant-token" ||
      (arg !== undefined && arg.startsWith("--merchant-token="))
    ) {
      // 审查 P2：密钥参数会进 shell history 与 `ps` 输出。与 admin-passwd
      // 的 promptSecret 纪律一致——不接受裸令牌；非交互场景用
      // --merchant-token-env / --merchant-token-file。
      throw new Error(
        "--merchant-token is not accepted on the command line (visible in shell history/ps); " +
          "use --merchant-token-env <ENV_NAME>, --merchant-token-file <0600 file>, or run interactively",
      );
    } else if (arg === "--merchant-token-env") {
      const name = argv[++i] ?? "";
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error("--merchant-token-env requires a valid environment variable name");
      }
      const value = (process.env[name] ?? "").trim();
      if (value === "") {
        throw new Error(`--merchant-token-env ${name}: environment variable is not set or empty`);
      }
      merchantToken = value;
    } else if (arg === "--merchant-token-file") {
      const file = argv[++i] ?? "";
      if (file === "") throw new Error("--merchant-token-file requires a path");
      // lstat：statSync 会跟随符号链接，isSymbolicLink() 恒 false（审查 C-6）。
      const info = lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error("--merchant-token-file must be a regular file");
      }
      if (info.size > 8 * 1024) throw new Error("--merchant-token-file is too large");
      // POSIX 权限：只接受 0600（所有者可读写），避免同机其他用户读取。
      if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
        throw new Error("--merchant-token-file must be mode 0600 (chmod 600 <file>)");
      }
      const value = readFileSync(file, "utf8").trim();
      if (value === "") throw new Error("--merchant-token-file is empty");
      merchantToken = value;
    } else if (arg === "--public-url") {
      publicUrl = argv[++i];
    } else if (arg === "--name") {
      merchantName = argv[++i];
    } else if (arg === "--output") {
      output = argv[++i];
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--allow-empty-projection") {
      // 审查 P1-B：显式放行"投影为空时 reconcile 全量下架"（默认拒绝）
      allowEmptyProjectionReconcile = true;
    } else if (arg === "--no-install") {
      noInstall = true;
    } else if (arg === "--agent-id") {
      agentId = argv[++i];
    } else if (arg === "--owner-id") {
      ownerId = argv[++i];
    } else if (arg === "--auto-negotiate") {
      autoNegotiate = true;
    } else if (arg === "--limit") {
      limit = argv[++i];
    } else if (arg === "--days") {
      days = argv[++i];
    } else if (arg === "--category") {
      category = argv[++i];
    } else if (arg === "--region") {
      region = argv[++i];
    } else if (arg === "--listing-type") {
      listingType = argv[++i];
    } else if (arg === "--data-dir") {
      dataDir = argv[++i];
    } else if (arg === "--catalog") {
      catalog = argv[++i];
    } else if (arg === "--port") {
      // 只接受十进制正整数（评审项 L5：Number("abc")=NaN 会流入 server.listen）
      const raw = argv[++i];
      const parsed = /^\d+$/.test(raw ?? "") ? Number(raw) : Number.NaN;
      // 审查 P3：补范围校验（0 = 由系统选随机端口，保持支持）。
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`--port must be an integer in 0..65535 (got ${raw ?? ""})`);
      }
      port = parsed;
    } else if (arg === "--host") {
      catalogHost = argv[++i];
    } else if (arg === "--db") {
      catalogDb = argv[++i];
    } else if (arg === "--once") {
      once = true;
    } else if (arg === "--fake") {
      fake = true;
    } else if (arg === "--no-chat") {
      noChat = true;
    } else if (arg === "--no-a2a") {
      noA2a = true;
    } else if (arg === "--a2a") {
      // 审查 P2-L：weixin 命令文档承诺"A2A 节点默认关，--a2a 开启"——
      // 此前 parseArgs 无此分支（Unknown argument: --a2a，实测 exit 2），
      // 且默认 noA2a=false 让 A2A 恒开（与文档相反，需 --no-a2a 才能关）。
      // 裸 kiwi 命令的 A2A 默认开不受影响（见 cmdWeixin 的解析）。
      a2aExplicit = true;
    } else if (arg === "--allow") {
      weixinAllow = argv[++i];
    } else if (arg === "--relogin") {
      relogin = true;
    } else if (arg === "--qr-scale") {
      const raw = argv[++i];
      qrScale = raw === "2" ? 2 : 1;
    } else if (arg === "--no-qr") {
      noQr = true;
    } else if (arg === "--domain") {
      domain = argv[++i];
    } else if (arg === "--check") {
      check = true;
    } else if (arg === "--caddyfile") {
      caddyfile = argv[++i];
    } else if (arg === "--file") {
      file = argv[++i];
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--query") {
      query = argv[++i];
    } else if (arg === "--interval") {
      interval = argv[++i];
    } else if (arg === "--scope") {
      scope = argv[++i];
    } else if (arg === "--expires") {
      expires = argv[++i];
    } else if (arg !== undefined && arg.startsWith("--profile=")) {
      profile = arg.slice("--profile=".length);
    } else if (arg !== undefined && arg.startsWith("--dir=")) {
      dir = arg.slice("--dir=".length);
    } else if (arg !== undefined && arg.startsWith("--lines=")) {
      lines = arg.slice("--lines=".length);
    } else if (arg !== undefined && arg.startsWith("--shopping-cli-src=")) {
      shoppingCliSrc = arg.slice("--shopping-cli-src=".length);
    } else if (arg !== undefined && arg.startsWith("--merchant-id=")) {
      merchantId = arg.slice("--merchant-id=".length);
    } else if (arg !== undefined && arg.startsWith("--public-url=")) {
      publicUrl = arg.slice("--public-url=".length);
    } else if (arg !== undefined && arg.startsWith("--name=")) {
      merchantName = arg.slice("--name=".length);
    } else if (arg !== undefined && arg.startsWith("--data-dir=")) {
      dataDir = arg.slice("--data-dir=".length);
    } else if (arg !== undefined && arg.startsWith("--days=")) {
      days = arg.slice("--days=".length);
    } else if (arg !== undefined && arg.startsWith("--domain=")) {
      domain = arg.slice("--domain=".length);
    } else if (arg !== undefined && arg.startsWith("--caddyfile=")) {
      caddyfile = arg.slice("--caddyfile=".length);
    } else if (arg !== undefined && arg.startsWith("--file=")) {
      file = arg.slice("--file=".length);
    } else if (arg !== undefined && arg.startsWith("--query=")) {
      query = arg.slice("--query=".length);
    } else if (arg !== undefined && arg.startsWith("--interval=")) {
      interval = arg.slice("--interval=".length);
    } else if (arg !== undefined && arg.startsWith("--scope=")) {
      scope = arg.slice("--scope=".length);
    } else if (arg !== undefined && arg.startsWith("--expires=")) {
      expires = arg.slice("--expires=".length);
    } else if (arg !== undefined && !arg.startsWith("-")) {
      command.push(arg);
    } else {
      throw new ProfileError(`Unknown argument: ${arg ?? ""}`);
    }
  }
  const out: ParsedArgs = {
    command,
    once,
    fake,
    noChat,
    noA2a,
    a2aExplicit,
    force,
    noInstall,
    autoNegotiate,
    allowEmptyProjectionReconcile,
    weixinAllow,
    relogin,
    qrScale,
    noQr,
    check,
    yes,
  };
  if (profile !== undefined) out.profile = profile;
  if (dir !== undefined) out.dir = dir;
  if (lines !== undefined) out.lines = lines;
  if (shoppingCliSrc !== undefined) out.shoppingCliSrc = shoppingCliSrc;
  if (shoppingCliDb !== undefined) out.shoppingCliDb = shoppingCliDb;
  if (shoppingCliPath !== undefined) out.shoppingCliPath = shoppingCliPath;
  if (shoppingCliMerchant !== undefined) out.shoppingCliMerchant = shoppingCliMerchant;
  if (allowEmptyProjectionReconcile) out.allowEmptyProjectionReconcile = true;
  if (merchantId !== undefined) out.merchantId = merchantId;
  if (merchantName !== undefined) out.merchantName = merchantName;
  if (merchantToken !== undefined) out.merchantToken = merchantToken;
  if (publicUrl !== undefined) out.publicUrl = publicUrl;
  if (output !== undefined) out.output = output;
  if (agentId !== undefined) out.agentId = agentId;
  if (ownerId !== undefined) out.ownerId = ownerId;
  if (limit !== undefined) out.limit = limit;
  if (days !== undefined) out.days = days;
  if (category !== undefined) out.category = category;
  if (region !== undefined) out.region = region;
  if (listingType !== undefined) out.listingType = listingType;
  if (dataDir !== undefined) out.dataDir = dataDir;
  if (catalog !== undefined) out.catalog = catalog;
  if (port !== undefined) out.port = port;
  if (catalogDb !== undefined) out.catalogDb = catalogDb;
  if (domain !== undefined) out.domain = domain;
  if (caddyfile !== undefined) out.caddyfile = caddyfile;
  if (file !== undefined) out.file = file;
  if (catalogHost !== undefined) out.catalogHost = catalogHost;
  if (query !== undefined) out.query = query;
  if (interval !== undefined) out.interval = interval;
  if (scope !== undefined) out.scope = scope;
  if (expires !== undefined) out.expires = expires;
  return out;
}

function requireDir(args: ParsedArgs): string {
  if (!args.dir) {
    throw new ProfileError("--dir <instance-dir> is required");
  }
  return args.dir;
}

function requireProfile(args: ParsedArgs): AgentProfile {
  if (!args.profile) {
    throw new ProfileError("--profile <file> is required");
  }
  return loadProfile(args.profile);
}

/**
 * 读取 profile：`--profile` 优先；缺省回退 `KIWI_DEFAULT_PROFILE` env 或
 * `DEFAULT_PROFILE_PATH`（`kiwi merchant init` 写入的默认路径）。文件不存在 →
 * fail-closed 提示先 init。供商家命令（start/publish/setup-public）参数化使用，
 * 让第 4-5 步不带 `--profile`。
 */
function requireProfileOrDefault(args: ParsedArgs): AgentProfile {
  if (args.profile) return loadProfile(args.profile);
  const fallback = process.env.KIWI_DEFAULT_PROFILE ?? DEFAULT_PROFILE_PATH;
  if (existsSync(fallback)) return loadProfile(fallback);
  throw new ProfileError(
    `未找到商家配置（${fallback}）——先运行 kiwi merchant init，或用 --profile <file> 指定`,
  );
}

function printReportJsonl(report: TurnReport): void {
  process.stdout.write(`${JSON.stringify(report)}\n`);
}

// A closed stdout (e.g. `kiwi ... | head -1`) must not crash the CLI.
process.stdout.on("error", (err: { code?: string }) => {
  if (err.code !== "EPIPE") throw err;
});
function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function cmdDoctor(args: ParsedArgs): Promise<number> {
  const profile = requireProfile(args);
  let client: CommerceClient | undefined;
  try {
    client = buildClient(profile);
  } catch {
    // doctor reports the missing env var as a failed check instead of dying
    client = undefined;
  }
  const report = await runDoctor(args.profile as string, client);
  printJson(report);
  if (report.ok) return EXIT.OK;
  const authFailed = report.checks.some(
    (c) => !c.ok && (c.name === "commerce_token_env" || c.detail.startsWith("auth:")),
  );
  return authFailed ? EXIT.AUTH : EXIT.CONFIG;
}

function commerceErrorExit(err: CommerceError): number {
  process.stderr.write(`commerce error (${err.kind}): ${err.message}\n`);
  return err.kind === "auth" ? EXIT.AUTH : err.kind === "transient" ? EXIT.TRANSIENT : EXIT.CONFIG;
}

function outcomeExit(report: TurnReport): number {
  switch (report.outcome.kind) {
    case "accepted":
    case "no_work":
    case "already_claimed":
      return EXIT.OK;
    case "human_required":
      return EXIT.HUMAN;
    case "no_decision":
    case "timeout":
    case "aborted":
      return EXIT.TRANSIENT;
    case "failed":
      return report.outcome.retriable ? EXIT.TRANSIENT : EXIT.MODEL;
  }
}

async function cmdAgentRun(args: ParsedArgs): Promise<number> {
  const profile = requireProfile(args);

  let client: CommerceClient;
  try {
    client = buildClient(profile);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }

  const fake = isFakeProvider(profile);
  const streamFn = fake ? createDeterministicStreamFn(profile) : realStreamFn();
  const getApiKey = fake
    ? undefined
    : (): string | undefined => {
        const envName = profile.model.api_key_env;
        if (!envName) return undefined;
        return process.env[envName];
      };

  if (args.once) {
    // Same shutdown semantics as the foreground loop: SIGINT/SIGTERM aborts
    // the in-flight turn, which abandons an unsettled claim (never
    // completes it) instead of orphaning it until the stale-claim TTL.
    const shutdown = new AbortController();
    const onSignal = (): void => shutdown.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    let report: TurnReport;
    try {
      report = await runNegotiationTurn({
        profile,
        client,
        streamFn,
        ...(getApiKey !== undefined ? { getApiKey } : {}),
        signal: shutdown.signal,
      });
    } catch (err) {
      if (err instanceof CommerceError) return commerceErrorExit(err);
      process.stderr.write(
        `unexpected error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return EXIT.TRANSIENT;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
    printReportJsonl(report);
    return outcomeExit(report);
  }

  // Foreground serial polling. SIGINT/SIGTERM abort the in-flight turn
  // (unsettled claims are abandoned, never completed) and stop the loop
  // cleanly with exit 0.
  const shutdown = new AbortController();
  const onSignal = (): void => shutdown.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await runForeground({
      profile,
      client,
      streamFn,
      ...(getApiKey !== undefined ? { getApiKey } : {}),
      signal: shutdown.signal,
      onReport: printReportJsonl,
    });
    return EXIT.OK;
  } catch (err) {
    if (err instanceof CommerceError) return commerceErrorExit(err);
    process.stderr.write(`unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.TRANSIENT;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

/**
 * Interactive operator TUI (v0.2). Candidate generation uses the
 * deterministic runner wired to the real CommerceClient boundary — formal
 * writes still go through CommerceClient and the gateway policy gate. The
 * embedded-Pi candidate backend is the documented next integration hook.
 */
async function cmdTui(args: ParsedArgs): Promise<number> {
  const profile = requireProfile(args);

  let client: CommerceClient;
  try {
    client = buildClient(profile);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }

  const dataDir = resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir);
  const legacyDir = path.resolve(".kiwi", "agents", profile.agent_id);
  if (args.dataDir === undefined && profile.merchant_runtime?.data_dir === undefined &&
      dataDir !== legacyDir && existsSync(legacyDir)) {
    process.stderr.write(`[tui] 发现旧状态目录 ${legacyDir}；未自动迁移，需恢复旧状态时显式 --data-dir 指向该目录。\n`);
  }
  const controller = new OperatorController({
    profile,
    store: new FileOperatorEventStore(dataDir),
    engine: createStrategyEngine(),
    runner: new DeterministicNegotiationRunner(profile, client, {
      // review P1-4（A327 补充）：supervised 模式同样挂持久 unknown 围栏
      unknownFenceDir: path.join(dataDir, "submit-unknown"),
    }),
  });
  try {
    await controller.start();
    return await runTui({ controller, input: process.stdin, output: process.stdout });
  } catch (err) {
    if (err instanceof CommerceError) return commerceErrorExit(err);
    if (err instanceof OperatorStoreError) {
      process.stderr.write(`${err.message}\n`);
      return EXIT.CONFIG;
    }
    process.stderr.write(`unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.TRANSIENT;
  }
}

/**
 * `kiwi agent serve`：把 merchant profile 变成可被 catalog 发现的 A2A merchant。
 *
 * 从 merchant profile 构建身份 + Agent Card，起 A2AServer（生产 KNP merchant
 * handler），启动时注册进 kiwi-catalog，buyer 可经 catalog 发现并磋商。
 *
 *   kiwi agent serve --profile <merchant.yaml> [--catalog <url>]  # 缺省官方 catalog，本地自托管用 --catalog http://127.0.0.1:8600
 *                    [--port 9000] [--data-dir <dir>]
 *
 * 公网暴露：节点仍监听 127.0.0.1，但可用 KIWI_A2A_PUBLIC_URL=<https://domain>
 * 覆盖 Agent Card / UCP / catalog 注册广告的公网地址（配合 Caddy/Nginx 反代）。
 */

/** 审查 P1-09：agent serve 的 A2A 状态目录。缺省用稳定路径
 *  `<cwd>/.kiwi/agents/<消毒后 agent_id>`——与写端（merchant mcp serve 的
 *  policy-overrides / agent-db）同一消毒口径（审查 P2：此前读端用原始
 *  agent_id、写端消毒，非 ASCII agent_id 下策略热更新对 A2A 静默不生效）；
 *  重启后 Ledger/幂等/终态可恢复；显式 --data-dir 覆盖。绝不回退到临时目录。 */
export function resolveServeDataDir(dataDir: string | undefined, agentId: string, profileDataDir?: string): string {
  return dataDir ?? profileDataDir ?? path.resolve(DEFAULT_AGENTS_ROOT, agentDirName(agentId));
}

function configuredDataDir(args: ParsedArgs, profile: AgentProfile): string | undefined {
  return args.dataDir ?? profile.merchant_runtime?.data_dir;
}

/** Accept a domain or bare IP as shorthand for its HTTPS origin. */
export function normalizeMerchantRuntimeOriginInput(input: string): string {
  const value = input.trim();
  if (value === "" || /^https?:\/\//i.test(value)) return value;
  const unwrapped = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
  return isIP(unwrapped) === 6 ? `https://[${unwrapped}]` : `https://${value}`;
}
async function cmdAgentServe(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi agent serve 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  loadMerchantCredentials(); // 加载 init 写入的 credentials.env（KIWI_MERCHANT_TOKEN）
  const catalog = args.catalog ?? process.env.KIWI_CATALOG_URL ?? DEFAULT_CATALOG_URL;
  const merchantToken = process.env.KIWI_MERCHANT_TOKEN || "";
  // 审查 P1-09：serve 的初始 A2A 节点必须用稳定 dataDir——此前初始节点缺省走
  // mkdtemp 临时目录且 stop 时删除，重启后 Ledger/幂等/终态全丢：已终态
  // negotiation 可重开、已发 conditional offer 返回 offer_unknown。稳定目录
  // 让重启可恢复状态（resolveServeDataDir 见上）。
  const serveDataDir = resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir);
  // BUG-07：A2A 进程的策略读端——与 MCP 写端共享 <dataDir>/policy-overrides.json，
  // 每次报价 stat 文件 mtime，变化才重载（策略热更新跨进程立即生效）。
  const policyRuntime = new MerchantPolicyRuntime({
    basePolicy: profile.merchant_policy,
    file: path.join(serveDataDir, "policy-overrides.json"),
    now: () => new Date().toISOString(),
  });
  const profilePublicUrl = profile.merchant_public?.public_url;
  let node: A2aNodeHandle | null = await startA2aNode({
    profile,
    catalog,
    preferredPort: args.port ?? profile.merchant_public?.a2a_port,
    dataDir: serveDataDir,
    merchantPolicy: () => policyRuntime.current().policy,
    ...(profilePublicUrl ? { publicBaseUrl: `https://${profilePublicUrl}` } : {}),
    ...(merchantToken ? { ownerToken: merchantToken } : {}),
    ownerTokenSecret: process.env.KIWI_CATALOG_OWNER_TOKEN_SECRET,
  });
  console.log(
    `[agent serve] merchant ${profile.agent_id} A2A server: ${node.agentCardUrl}` +
      (node.advertisedUrl !== node.url ? ` (local ${node.url})` : ""),
  );
  console.log(`[agent serve] registered in catalog ${catalog}: ${node.catalogAgentId ?? "?"}`);

  const a2aNode: ChatA2aNode = {
    status: () =>
      node === null
        ? null
        : {
            role: node.role,
            url: node.url,
            agentCardUrl: node.agentCardUrl,
            ...(node.catalogAgentId !== undefined ? { catalogAgentId: node.catalogAgentId } : {}),
          },
    rebuild: async (p) => {
      await node?.stop().catch(() => undefined);
      node = await startA2aNode({
        profile: p as AgentProfile,
        catalog,
        preferredPort: args.port,
        dataDir: serveDataDir,
        merchantPolicy: () => policyRuntime.current().policy,
        ...(merchantToken ? { ownerToken: merchantToken } : {}),
        ownerTokenSecret: process.env.KIWI_CATALOG_OWNER_TOKEN_SECRET,
      });
    },
    stop: async () => {
      await node?.stop().catch(() => undefined);
      node = null;
    },
  };

  // --no-chat 或非交互 stdin（后台/重定向）：仅 A2A server 常驻，不进入对话。
  if (args.noChat === true || process.stdin.isTTY !== true) {
    const shutdown = async (): Promise<void> => {
      await a2aNode.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    console.log(
      args.noChat === true
        ? "[agent serve] listening（--no-chat）— Ctrl+C to stop"
        : "[agent serve] listening（非交互 stdin，仅 A2A server）— Ctrl+C to stop",
    );
    await new Promise<never>(() => {});
    return EXIT.OK;
  }

  // 内置对话（缺省）：同一进程既是 A2A 节点又能 `kiwi>` 对话。/quit 退出整个进程。
  const kernel = await buildChatKernel(profile, args.dataDir, catalog);
  const kernels: AgentKernel[] = [kernel];
  const reload = async (file: string): Promise<AgentKernel> => {
    const next = await buildChatKernel(
      loadProfile(resolveProfilePath(file)),
      args.dataDir,
      catalog,
    );
    kernels.push(next);
    return next;
  };
  const shutdown = async (): Promise<void> => {
    await a2aNode.stop();
    for (const k of kernels) await k.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  console.log("[agent serve] A2A server + 内置对话（/quit 退出整个进程）");
  try {
    return await runChatTui({
      kernel,
      input: process.stdin,
      output: process.stdout,
      reload,
      a2aNode,
      catalog,
    });
  } finally {
    await a2aNode.stop();
    for (const k of kernels) await k.close().catch(() => undefined);
  }
}

/**
 * 裸 `kiwi` 的默认聊天 profile：底层大模型**可配置**（从环境变量读取，不 hardcode）。
 * - KIWI_MODEL_PROVIDER（默认 deepseek）
 * - KIWI_MODEL（默认 deepseek-v4-flash）
 * - KIWI_MODEL_API_KEY_ENV（默认 DEEPSEEK_API_KEY）
 * - KIWI_MODEL_BASE_URL（可选覆盖）
 */

/**
 * Main conversation (v0.3.0-A): build the AgentKernel for a profile.
 * provider=fake runs the deterministic offline chat fake; real providers
 * resolve models and auth through pi-ai's built-in provider catalog.
 * `catalog` 是 agent catalog base URL（buyer 的 negotiate_buyer_task 发现商家用）。
 */

/** kiwi 包根目录（dist/cli.js 的上级）——全局 `kiwi` 在任意 cwd 也能解析示例 profile。 */
function packageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..");
}

/**
 * `/profile <name>` 快捷解析：`merchant` → <包根>/examples/profiles/merchant.fake.yaml
 * （依次试 fake/local/裸名）。含路径或 .yaml/.yml 后缀时原样使用（相对 cwd）。
 */
function resolveProfilePath(file: string): string {
  if (file.includes("/") || file.endsWith(".yaml") || file.endsWith(".yml")) return file;
  const root = packageRoot();
  const candidates = [
    path.join(root, "examples", "profiles", `${file}.fake.yaml`),
    path.join(root, "examples", "profiles", `${file}.local.yaml`),
    path.join(root, "examples", "profiles", `${file}.yaml`),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return file; // 原路径，让 loadProfile 抛原始错误
}

/**
 * Main conversation (v0.3.0-A): the AgentKernel with persistent session and
 * Principal Memory. 裸 `kiwi`（无 --profile）用 defaultChatProfile 直接进入
 * `kiwi>` 对话；`/profile <file>` 在对话内切换 kernel。
 */
export function resolveChatProfile(
  explicitProfile: string | undefined,
  requiredRole?: AgentProfile["role"],
  defaultProfilePath: string = DEFAULT_PROFILE_PATH,
): AgentProfile {
  // 裸 `kiwi`：优先用 `kiwi buyer/merchant init` 写下的默认 profile
  //（~/.kiwi/kiwi.yaml）；没有才回退内置 buyer 默认。
  let profile: AgentProfile;
  if (explicitProfile !== undefined) {
    profile = loadProfile(explicitProfile);
  } else if (existsSync(defaultProfilePath)) {
    profile = loadProfile(defaultProfilePath);
  } else {
    profile = defaultChatProfile();
  }

  if (requiredRole === undefined || profile.role === requiredRole) return profile;

  // `kiwi buyer start` is an explicit product entry point.  A merchant
  // default profile must not silently turn it into a merchant conversation;
  // use the built-in buyer profile when no profile was explicitly supplied.
  if (explicitProfile === undefined && requiredRole === "buyer") {
    return defaultChatProfile();
  }

  throw new ProfileError(
    `kiwi ${requiredRole} start 需要 ${requiredRole} profile；当前 profile 的 role 是 ${profile.role}。` +
      ` 请使用 --profile 指向 ${requiredRole} profile。`,
  );
}

async function cmdChat(args: ParsedArgs, requiredRole?: AgentProfile["role"]): Promise<number> {
  const profile = resolveChatProfile(args.profile, requiredRole);
  // A2A 节点 + buyer 磋商工具共用一个 catalog：kernel 构建前先解析。
  const catalog = args.catalog ?? process.env.KIWI_CATALOG_URL ?? DEFAULT_CATALOG_URL;
  const merchantToken = process.env.KIWI_MERCHANT_TOKEN || "";
  const nativeLimits = { nativeAlipayView: process.stdin.isTTY === true && process.stdout.isTTY === true };
  const kernel = await buildChatKernel(profile, args.dataDir, catalog, undefined, undefined, undefined, nativeLimits);
  const kernels: AgentKernel[] = [kernel];
  const reload = async (file: string): Promise<AgentKernel> => {
    const next = await buildChatKernel(
      loadProfile(resolveProfilePath(file)),
      args.dataDir,
      catalog, undefined, undefined, undefined, nativeLimits,
    );
    kernels.push(next);
    return next;
  };
  let node: A2aNodeHandle | null = null;
  const a2aNode: ChatA2aNode = {
    status: () =>
      node === null
        ? null
        : {
            role: node.role,
            url: node.url,
            agentCardUrl: node.agentCardUrl,
            ...(node.catalogAgentId !== undefined ? { catalogAgentId: node.catalogAgentId } : {}),
          },
    rebuild: async (p) => {
      await node?.stop().catch(() => undefined);
      node = await startA2aNode({
        profile: p as AgentProfile,
        catalog,
        preferredPort: args.port,
        // 审查：chat 起的 A2A 节点同样要持久 dataDir——否则 Ledger/幂等/签名密钥
        // 全落临时目录，重启后磋商状态与签名身份丢失（Issue 16 B）。
        dataDir: resolveServeDataDir(args.dataDir, (p as AgentProfile).agent_id, (p as AgentProfile).merchant_runtime?.data_dir),
        ...(merchantToken ? { ownerToken: merchantToken } : {}),
        ownerTokenSecret: process.env.KIWI_CATALOG_OWNER_TOKEN_SECRET,
      });
      process.stderr.write(
        `[a2a] ${node.role}@${node.url}${node.catalogAgentId !== undefined ? ` registered ${node.catalogAgentId}` : ""}\n`,
      );
    },
    stop: async () => {
      await node?.stop().catch(() => undefined);
      node = null;
    },
  };
  if (!args.noA2a) {
    try {
      await a2aNode.rebuild(profile);
    } catch (err) {
      process.stderr.write(
        `[a2a] 节点启动失败（对话继续）：${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  // SIGINT/SIGTERM → 优雅关闭（flush harness 会话 + close kernel/DB）。
  // 此前裸 `kiwi`/`kiwi chat` 在模型回合中途 Ctrl+C 直接终止，kernel.close()
  // 被跳过（与 agent serve 的信号处理对齐）。
  const shutdown = async (): Promise<void> => {
    for (const k of kernels) await k.close().catch(() => undefined);
    await a2aNode.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    return await runChatTui({
      kernel,
      input: process.stdin,
      output: process.stdout,
      reload,
      a2aNode,
      catalog,
    });
  } catch (err) {
    process.stderr.write(`unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.TRANSIENT;
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    for (const k of kernels) await k.close().catch(() => undefined);
    await a2aNode.stop().catch(() => undefined);
  }
}

/**
 * 产品层 buyer 命令树（rev1.1 §2.2/§19 D4）。
 * - start = chat 别名（Buyer 对话入口，既有实现）；
 * - init/search/tasks = D4 骨架（输出"尚未实现"提示，不假装可用）。
 */
async function routeBuyer(sub: string | undefined, args: ParsedArgs): Promise<number> {
  if (sub === undefined) {
    process.stdout.write(productHelp("buyer"));
    return EXIT.OK;
  }
  if (sub === "start") return await cmdChat(args, "buyer");
  if (sub === "init") return await cmdBuyerInit(args);
  if (sub === "search") return await cmdBuyerSearch(args);
  if (sub === "tasks") return await cmdBuyerTasks(args);
  if (sub === "supplier") return await cmdBuyerSupplier(args);
  process.stderr.write(`unknown buyer command: ${sub}\n`);
  return EXIT.CONFIG;
}

/**
 * `kiwi buyer supplier ...`（pull-relationship 设计 v0.1 §11，M1）：
 * Buyer-owned 本地供应商关系命令。save/watch/prefer 需要经 kiwi-catalog
 * 解析 Merchant 公开 record；list/pause/remove 只操作本地 store。
 */
async function cmdBuyerSupplier(args: ParsedArgs): Promise<number> {
  // command = ["buyer", "supplier", <action>, <id...>]
  const action = args.command[2];
  const id = args.command[3];
  const base = {
    ...(args.dataDir !== undefined ? { dataDir: args.dataDir } : {}),
    ...(args.agentId !== undefined ? { agentId: args.agentId } : {}),
  };
  const catalog = args.catalog ?? process.env.KIWI_CATALOG_URL ?? DEFAULT_CATALOG_URL;
  /** watched/preferred 的人类明确确认：TTY 交互提问；非交互必须显式 --yes。 */
  const consent = {
    yes: args.yes,
    ...(process.stdin.isTTY && !args.yes
      ? {
          confirm: async (): Promise<boolean> => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            try {
              const answer = await new Promise<string>((resolve) => {
                rl.question(
                  "确认建立该供应商观察/偏好关系（Buyer 本地定期拉取公开信息）？[y/N] ",
                  resolve,
                );
              });
              return answer.trim().toLowerCase() === "y";
            } finally {
              rl.close();
            }
          },
        }
      : {}),
  };
  try {
    if (action === "save" || action === "watch" || action === "prefer") {
      if (id === undefined || id === "") {
        process.stderr.write(`supplier ${action} 需要 <merchant-id>\n`);
        return EXIT.CONFIG;
      }
      if (action === "save") {
        printJson({
          ok: true,
          relationship: await supplierSave({ ...base, merchantId: id, catalogUrl: catalog }),
        });
      } else if (action === "watch") {
        const intervalSeconds = args.interval !== undefined ? Number(args.interval) : undefined;
        if (args.interval !== undefined && !Number.isInteger(intervalSeconds)) {
          process.stderr.write("--interval 必须是整数秒（≥3600）\n");
          return EXIT.CONFIG;
        }
        printJson({
          ok: true,
          relationship: await supplierWatch({
            ...base,
            merchantId: id,
            catalogUrl: catalog,
            ...(args.query !== undefined ? { query: args.query } : {}),
            ...(args.region !== undefined ? { region: args.region } : {}),
            ...(intervalSeconds !== undefined ? { intervalSeconds } : {}),
            ...(args.expires !== undefined ? { expires: args.expires } : {}),
            ...consent,
          }),
        });
      } else {
        printJson({
          ok: true,
          relationship: await supplierPrefer({
            ...base,
            merchantId: id,
            catalogUrl: catalog,
            ...(args.scope !== undefined ? { scope: args.scope } : {}),
            ...(args.expires !== undefined ? { expires: args.expires } : {}),
            ...consent,
          }),
        });
      }
      return EXIT.OK;
    }
    if (action === "list") {
      const relationships = await supplierList(base);
      printJson({ ok: true, count: relationships.length, relationships });
      return EXIT.OK;
    }
    if (action === "metrics") {
      printJson({ ok: true, metrics: await supplierMetrics(base) });
      return EXIT.OK;
    }
    if (action === "pause" || action === "remove") {
      if (id === undefined || id === "") {
        process.stderr.write(`supplier ${action} 需要 <relationship-id>\n`);
        return EXIT.CONFIG;
      }
      const relationship =
        action === "pause"
          ? await supplierPause({ ...base, relationshipId: id })
          : await supplierRemove({ ...base, relationshipId: id });
      printJson({ ok: true, relationship });
      return EXIT.OK;
    }
    process.stderr.write(
      `unknown supplier command: ${action ?? ""}（save|watch|prefer|list|metrics|pause|remove）\n`,
    );
    return EXIT.CONFIG;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

/** `kiwi buyer init`（D4）：生成 buyer profile（无需 shopping-cli）。 */
async function cmdBuyerInit(args: ParsedArgs): Promise<number> {
  // 身份可选：缺省自动生成（buyer-<hostname>-<随机>）；显式指定用于跨设备延续
  const agentId = args.agentId ?? process.env.KIWI_BUYER_AGENT_ID ?? "";
  const report = buyerInit({
    agentId,
    ...(args.ownerId !== undefined ? { ownerId: args.ownerId } : {}),
    ...(args.autoNegotiate ? { autoNegotiate: true } : {}),
    ...(args.output !== undefined ? { outputPath: args.output } : {}),
    ...(args.force ? { force: true } : {}),
  });
  printJson(report);
  if (report.ok) {
    // review 3-45：buyer 形态的成功文案（此前 copy-paste 自 merchant init，
    // 引导到 `kiwi merchant up` 造成形态串味）。
    process.stdout.write(
      "✓ Buyer 配置完成。下一步：`kiwi buyer search …` 开始询价，或 `kiwi buyer mcp serve` 把 Buyer Core 接入宿主。\n",
    );
  }
  return report.ok ? EXIT.OK : EXIT.CONFIG;
}

/** `kiwi buyer search`（D4）：Product-first 搜索（M3 链路）。 */
async function cmdBuyerSearch(args: ParsedArgs): Promise<number> {
  // command = ["buyer", "search", <query...>]
  const query = args.command.slice(2).join(" ");
  if (!query) {
    process.stderr.write("search 需要一个查询描述（如：kiwi buyer search 21.5寸工业触摸屏）\n");
    return EXIT.CONFIG;
  }
  const catalog = args.catalog ?? process.env.KIWI_CATALOG_URL ?? DEFAULT_CATALOG_URL;
  const limit = args.limit !== undefined ? Number(args.limit) : undefined;
  if (args.limit !== undefined && (!Number.isInteger(limit) || (limit ?? 0) <= 0)) {
    process.stderr.write("--limit 必须是正整数\n");
    return EXIT.CONFIG;
  }
  try {
    const hits = await buyerSearch({
      query,
      catalogUrl: catalog,
      ...(limit !== undefined ? { limit } : {}),
      ...(args.category !== undefined ? { category: args.category } : {}),
      ...(args.listingType === "product" || args.listingType === "capability"
        ? { listingType: args.listingType }
        : {}),
    });
    printJson({ ok: true, count: hits.length, results: hits });
    return hits.length > 0 ? EXIT.OK : EXIT.CONFIG;
  } catch (err) {
    process.stderr.write(
      `搜索失败：${err instanceof Error ? err.message : String(err)}（Kiwi Network ${catalog} 不可达？）\n`,
    );
    return EXIT.CONFIG;
  }
}

/** `kiwi buyer tasks`（D4）：读本地任务列表。 */
async function cmdBuyerTasks(args: ParsedArgs): Promise<number> {
  try {
    const tasks = await buyerTasks({
      ...(args.dataDir !== undefined ? { dataDir: args.dataDir } : {}),
      ...(args.agentId !== undefined ? { agentId: args.agentId } : {}),
    });
    printJson({ ok: true, count: tasks.length, tasks });
    return EXIT.OK;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

/**
 * 产品层 merchant 命令树（rev1.1 §2.3/§19 D1-D3）。
 * - start = agent serve 别名（Merchant A2A server + 注册 Kiwi Network）；
 * - init/publish/listings/status = 骨架；merchant doctor 与凭据恢复已实现。
 */
/**
 * A199：本地 owner 会话 CLI（用户批准件范围）——仅本地受信进程内调用。
 * 双开关（KIWI_OWNER_SESSION_ENABLED && KIWI_AI_RUNTIME_ENABLED）缺省 off：
 * 任一关闭时本命令不做任何文件创建/SDK 加载，直接退出并如实说明。
 */
async function cmdMerchantOwner(ownerArgv: string[]): Promise<number> {
  const {
    readOwnerSessionSwitches,
    ownerSessionFullyEnabled,
    LocalMerchantOwnerSession,
    OwnerSessionError,
  } = await import("./merchant/ai-runtime/owner-session.js");
  const switches = readOwnerSessionSwitches(process.env);
  const rest = ownerArgv; // ["owner", <sub>, ...flags]
  const sub2 = rest[0];
  const opt = (name: string): string | undefined => {
    const idx = rest.indexOf(name);
    return idx !== -1 ? rest[idx + 1] : undefined;
  };
  if (!ownerSessionFullyEnabled(switches)) {
    process.stdout.write(
      "owner session disabled（KIWI_OWNER_SESSION_ENABLED / KIWI_AI_RUNTIME_ENABLED 任一未显式开启）——" +
        "零副作用退出：无文件创建、无 SDK 加载、无存储写入。\n",
    );
    return EXIT.OK;
  }
  const storageRoot = opt("--storage-root");
  const grantFile = opt("--grant-file");
  const merchantId = opt("--merchant-id");
  const principal = opt("--principal") ?? "cli:local";
  if (storageRoot === undefined || grantFile === undefined || merchantId === undefined) {
    process.stderr.write(
      "用法：kiwi merchant owner submit --storage-root <dir> --grant-file <file> --merchant-id <opaque> --principal <id> --text <text>\n       kiwi merchant owner reconcile --storage-root <dir> --grant-file <file> --merchant-id <opaque> --operation-id <id> --decision settled_no_new_effect [--evidence <text>]\n       kiwi merchant owner expire-for-recovery --storage-root <dir> --merchant-id <opaque>\n",
    );
    return EXIT.CONFIG;
  }
  // Trusted execution authority is never created from CLI flags or configuration JSON.
  if (sub2 === "factory-check") {
    const file = opt("--factory-config");
    if (file === undefined) {
      process.stdout.write(JSON.stringify({ ok: false, code: "factory_config_required" }) + "\n");
      return EXIT.CONFIG;
    }
    try {
      const { readOwnerFactoryConfig } =
        await import("./merchant/ai-runtime/owner-factory-config.js");
      readOwnerFactoryConfig(file, { merchantId, principal });
      process.stdout.write(
        JSON.stringify({
          ok: false,
          state: "factory_references_validated_only",
          code: "factory_authority_required",
          credentialValuesResolved: false,
          modelActivated: false,
          businessTransportActivated: false,
        }) + "\n",
      );
    } catch (error) {
      const { OwnerFactoryError } = await import("./merchant/ai-runtime/owner-factory-config.js");
      process.stdout.write(
        JSON.stringify({
          ok: false,
          code: error instanceof OwnerFactoryError ? error.code : "factory_config_invalid",
        }) + "\n",
      );
    }
    return EXIT.CONFIG;
  }
  // A221 validates only named configuration refs; no token/model/transport resolution.
  if (sub2 === "config" || sub2 === "facts") {
    const file = opt("--owner-config");
    if (file === undefined) {
      process.stdout.write(JSON.stringify({ ok: false, code: "owner_config_required" }) + "\n");
      return EXIT.CONFIG;
    }
    try {
      const { readOwnerBusinessConfig } =
        await import("./merchant/ai-runtime/owner-business-config.js");
      const config = readOwnerBusinessConfig(file, { merchantId, principal });
      if (sub2 === "facts") {
        process.stdout.write(
          JSON.stringify({ ok: false, code: "owner_readonly_transport_required" }) + "\n",
        );
        return EXIT.CONFIG;
      }
      process.stdout.write(
        JSON.stringify({
          ok: true,
          state: "references_validated_only",
          sourceKind: config.source.kind,
          modelProvider: config.model.provider,
          credentialValuesResolved: false,
          modelActivated: false,
          businessTransportActivated: false,
        }) + "\n",
      );
      return EXIT.OK;
    } catch (error) {
      const { OwnerBusinessConfigError } =
        await import("./merchant/ai-runtime/owner-business-config.js");
      process.stdout.write(
        JSON.stringify({
          ok: false,
          code: error instanceof OwnerBusinessConfigError ? error.code : "owner_config_invalid",
        }) + "\n",
      );
      return EXIT.CONFIG;
    }
  }
  // CLI has no authenticated business connector/facts/provider assembly.
  // Do not turn local implementation approval into a default business approval.
  if (sub2 === "submit" || sub2 === "reconcile") {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        code:
          sub2 === "submit"
            ? "owner_host_configuration_required"
            : "authoritative_verifier_configuration_required",
        message:
          "请通过受信本地进程装配业务事实读取、工具执行、正常审批、持久预算和 SDK runtime；CLI 不生成默认批准或权威对账。",
      }) + "\n",
    );
    return EXIT.CONFIG;
  }
  let session:
    import("./merchant/ai-runtime/owner-session.js").LocalMerchantOwnerSession | undefined;
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    const { merchantStorageDir } = await import("./merchant/ai-runtime/owner-session.js");
    const { createFileGrantResolver } = await import("./merchant/ai-runtime/owner-file-grant.js");
    const grant = createFileGrantResolver({ merchantId, principal }).readStrong(grantFile);
    if (!grant.ok) throw new OwnerSessionError(grant.code, grant.message);
    const directory = merchantStorageDir(storageRoot, merchantId);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const metaFile = path.join(directory, "owner-approvals.sqlite");
    if (!existsSync(metaFile)) writeFileSync(metaFile, "", { flag: "wx", mode: 0o600 });
    chmodSync(metaFile, 0o600);
    const { migrateMemorySchema } = await import("./agent/memory/schema.js");
    const { WriteApprovalCandidateStore } = await import("./agent/merchant/action-candidate.js");
    db = new DatabaseSync(metaFile);
    migrateMemorySchema(db); // Only new independent owner storage, never legacy CLI meta.
    db.prepare(
      "INSERT OR IGNORE INTO principals (principal_id, owner_id, role, display_name, created_at, updated_at) VALUES (?, ?, 'merchant', ?, datetime('now'), datetime('now'))",
    ).run(principal, principal, principal);
    const approvals = new WriteApprovalCandidateStore({
      db,
      principalId: principal,
      ownerMerchantId: merchantId,
    });
    session = new LocalMerchantOwnerSession({
      storageRoot,
      merchantId,
      grantFile,
      principal,
      approvals,
    });
    if (sub2 === "history") {
      process.stdout.write(JSON.stringify(await session.history()) + "\n");
      return EXIT.OK;
    }
    if (sub2 === "expire-for-recovery") {
      process.stdout.write(`expired=${session.recoveredApprovalCount}\n`);
      return EXIT.OK;
    }
    process.stderr.write(`unknown owner subcommand: ${sub2 ?? ""}\n`);
    return EXIT.CONFIG;
  } catch (err) {
    const code = err instanceof OwnerSessionError ? err.code : "owner_error";
    process.stderr.write(`${code}: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  } finally {
    session?.release();
    db?.close();
  }
}

async function routeMerchant(sub: string | undefined, args: ParsedArgs): Promise<number> {
  if (sub === undefined) {
    process.stdout.write(productHelp("merchant"));
    return EXIT.OK;
  }
  if (sub === "start") return await cmdAgentServe(args);
  if (sub === "mcp") return await cmdMerchantMcp(args);
  if (sub === "admin-passwd") return await cmdMerchantAdminPasswd(args);
  if (sub === "workbench") return await cmdMerchantWorkbench(args);
  if (sub === "model") return await cmdMerchantModel(args);
  if (sub === "runtime") return await cmdMerchantRuntime(args);
  if (sub === "connect") return await cmdMerchantConnect(args);
  if (sub === "credentials") return await cmdMerchantCredentials(args);
  if (sub === "init") return await cmdMerchantInit(args);
  if (sub === "publish") return await cmdMerchantPublish(args);
  if (sub === "setup-public") return await cmdMerchantSetupPublic(args);
  if (sub === "up") return await cmdMerchantUp(args);
  if (sub === "stats") return await cmdMerchantStats(args);
  if (sub === "receipt-outbox") return await cmdMerchantReceiptOutbox(args);
  if (sub === "listings") return notImplementedProduct("kiwi merchant listings", "D2");
  if (sub === "status") return notImplementedProduct("kiwi merchant status", "D1");
  if (sub === "doctor") return await cmdMerchantDoctor(args);
  if (sub === "approvals") return await cmdMerchantApprovals(args);
  if (sub === "watch") return await cmdMerchantWatch(args);
  process.stderr.write(`unknown merchant command: ${sub}\n`);
  return EXIT.CONFIG;
}

/**
 * `kiwi merchant approvals`：查看/批准低于自动折扣边界的还价（B2）。
 *
 *   kiwi merchant approvals list
 *   kiwi merchant approvals approve <approval_id> <price_cny>
 *
 * 批准价写进一次性授权，买家下一轮还价命中后即消费；文件与 A2A 节点同目录
 * （`<dataDir>/a2a/negotiation-approvals.json`）。
 */
async function cmdMerchantApprovals(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant approvals 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  const action = args.command[2] ?? "list";
  const dataDir = resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir);
  const store = NegotiationApprovalStore.forDataDir(dataDir, () => new Date().toISOString());
  try {
    if (action === "list") {
      printJson({ ok: true, approvals: store.list() });
      return EXIT.OK;
    }
    if (action === "approve") {
      const approvalId = args.command[3];
      const priceText = args.command[4];
      if (approvalId === undefined || priceText === undefined) {
        process.stderr.write("用法：kiwi merchant approvals approve <approval_id> <price_cny>\n");
        return EXIT.CONFIG;
      }
      const price = Number(priceText);
      if (!Number.isFinite(price) || price < 0) {
        process.stderr.write("price_cny 必须是非负数字\n");
        return EXIT.CONFIG;
      }
      const approved = toMinorUnits(price, 2);
      if (!approved.lossless) {
        process.stderr.write("price_cny 超过两位小数，无法无损换算为 minor units\n");
        return EXIT.CONFIG;
      }
      const record = store.approve({
        approval_id: approvalId,
        approved_minor: approved.amount_minor,
        approved_by: profile.agent_id,
      });
      printJson({ ok: true, approval: record });
      return EXIT.OK;
    }
    if (action === "reject") {
      const approvalId = args.command[3];
      if (approvalId === undefined) {
        process.stderr.write("用法：kiwi merchant approvals reject <approval_id> [reason]\n");
        return EXIT.CONFIG;
      }
      const reason = args.command.slice(4).join(" ").trim();
      const record = store.reject({
        approval_id: approvalId,
        ...(reason !== "" ? { reason } : {}),
        rejected_by: profile.agent_id,
      });
      printJson({ ok: true, approval: record });
      return EXIT.OK;
    }
    process.stderr.write(`unknown approvals command: ${action}\n`);
    return EXIT.CONFIG;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

/**
 * `kiwi merchant watch`：磋商/审批通知守护（企业微信群机器人 + 可选个人微信）。
 *
 *   watch serve    前台守护（runtime 受管子进程用）
 *   watch login    扫码绑定独立 ops bot 凭证
 *   watch relogin  重新扫码
 *   watch test     向已配置渠道发一条测试消息（不含业务数据）
 *   watch status   渠道与去重状态摘要
 */
async function cmdMerchantWatch(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant watch 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  const action = args.command[2] ?? "status";
  const dataDir = resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir);
  const approvals = NegotiationApprovalStore.forDataDir(dataDir, () => new Date().toISOString());
  const ops = createNegotiationOps({
    ledgerDir: path.join(dataDir, "a2a"),
    approvals,
    merchantId: profile.owner_id,
    version: PRODUCT_VERSION,
  });

  const webhook = (process.env.KIWI_MERCHANT_WATCH_WECOM_WEBHOOK ?? "").trim();
  const weixinEnabled = process.env.KIWI_MERCHANT_WATCH_WEIXIN === "1";
  const allowUsers = (process.env.KIWI_MERCHANT_WATCH_WEIXIN_ALLOW ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");
  const allowed = [...new Set([...(profile.weixin?.allow_users ?? []), ...allowUsers])];

  const openBot = async (relogin: boolean): Promise<WeixinOpsBot> =>
    WeixinOpsBot.open({
      dataDir,
      allowUsers: allowed,
      forceRelogin: relogin,
      ...(process.env.KIWI_MERCHANT_WATCH_WEIXIN_BASE_URL !== undefined
        ? { apiBaseUrl: process.env.KIWI_MERCHANT_WATCH_WEIXIN_BASE_URL }
        : {}),
    });

  if (action === "login" || action === "relogin") {
    try {
      const bot = await openBot(action === "relogin");
      process.stdout.write(`微信 ops bot 已绑定：${bot.credentialsRef().ilink_user_id}\n`);
      bot.stop();
      return EXIT.OK;
    } catch (err) {
      process.stderr.write(`微信扫码失败：${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT.AUTH;
    }
  }

  const channels: WatchChannel[] = [];
  if (webhook !== "") channels.push(new WecomWebhookChannel(webhook));

  if (action === "status") {
    let bot = "disabled";
    if (weixinEnabled) {
      try {
        bot = existsSync(path.join(dataDir, "weixin-ops-credentials.json"))
          ? `enabled (${allowed.length + 1} recipient(s))`
          : "enabled 但未扫码";
      } catch {
        bot = "unknown";
      }
    }
    let state: string | undefined;
    try {
      const loaded = loadWatchState(watchStatePath(dataDir), new Date().toISOString());
      state = `${Object.keys(loaded.negotiations).length} negotiation(s), ${Object.keys(loaded.approvals).length} approval(s), queue ${loaded.queue.length}`;
    } catch (err) {
      state = err instanceof Error ? err.message : String(err);
    }
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          data_dir: dataDir,
          channels: { wecom: webhook !== "" ? "configured" : "off", weixin: bot },
          state,
        },
        null,
        2,
      )}\n`,
    );
    return EXIT.OK;
  }

  if (action === "test") {
    if (channels.length === 0 && !weixinEnabled) {
      process.stderr.write("没有配置通知渠道（KIWI_MERCHANT_WATCH_WECOM_WEBHOOK / KIWI_MERCHANT_WATCH_WEIXIN=1）\n");
      return EXIT.CONFIG;
    }
    try {
      let sent = 0;
      for (const channel of channels) {
        await channel.send("Kiwi 商家通知测试：通道已接通。");
        sent += 1;
      }
      if (weixinEnabled) {
        const bot = await openBot(false);
        await bot.send("Kiwi 商家通知测试：个人微信通道已接通。");
        bot.stop();
        sent += 1;
      }
      process.stdout.write(`测试消息已发送（${sent} 个渠道）\n`);
      return EXIT.OK;
    } catch (err) {
      process.stderr.write(`测试消息发送失败：${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT.TRANSIENT;
    }
  }

  if (action !== "serve") {
    process.stderr.write(`unknown watch command: ${action}\n`);
    return EXIT.CONFIG;
  }
  if (channels.length === 0 && !weixinEnabled) {
    process.stderr.write("没有配置通知渠道，拒绝启动 watch\n");
    return EXIT.CONFIG;
  }

  let bot: WeixinOpsBot | undefined;
  if (weixinEnabled) {
    if (!existsSync(path.join(dataDir, "weixin-ops-credentials.json"))) {
      process.stderr.write("个人微信已启用但未扫码：先运行 kiwi merchant watch login\n");
      return EXIT.CONFIG;
    }
    try {
      bot = await openBot(false);
      channels.push(bot.channel());
    } catch (err) {
      process.stderr.write(`个人微信通道启动失败：${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT.AUTH;
    }
  }

  const service = new MerchantWatchService({
    dataDir,
    ops,
    channels,
    intervalMs: Math.max(5_000, Number(process.env.KIWI_MERCHANT_WATCH_INTERVAL_SECONDS ?? "10") * 1_000),
  });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    service.stop();
    bot?.stop();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    service.start();
    if (bot !== undefined) {
      void bot.run(ops).then((ok) => {
        if (!ok) process.stderr.write("[watch] 个人微信通道已停止；企业微信通道继续\n");
      });
    }
    process.stderr.write(`[watch] started: ${channels.map((channel) => channel.name).join(",")}\n`);
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (stopping) {
          clearInterval(timer);
          resolve();
        }
      }, 500);
    });
    return EXIT.OK;
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    bot?.stop();
  }
}

async function cmdMerchantDoctor(args: ParsedArgs): Promise<number> {
  try {
    const profile = requireProfileOrDefault(args);
    if (profile.role !== "merchant") throw new Error("kiwi merchant doctor requires a merchant profile");
    const dirs = resolveMerchantMcpDirs({
      ...(configuredDataDir(args, profile) !== undefined ? { dataDir: configuredDataDir(args, profile) } : {}),
      agentId: profile.agent_id,
    });
    const cliEntry = fileURLToPath(import.meta.url);
    const profileArgs = args.profile !== undefined ? ["--profile", args.profile] : [];
    const manager = new MerchantRuntimeManager({
      dir: dirs.merchantDataDir,
      readOnly: true,
      services: buildRuntimeServiceSpecs({
        dirs, cliEntry, profileArgs,
        credentialEnvFile: { path: DEFAULT_CREDENTIALS_ENV_PATH, names: [profile.commerce.token_env] },
        credentialSwitchMarker: path.join(dirs.merchantDataDir, "runtime", "credential-rotation.lock"),
      }),
    });
    const report = await runMerchantCredentialDoctor({ profile, dataDir: dirs.merchantDataDir, services: manager.status() });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.status === "ok" ? EXIT.OK : report.status === "unknown" ? EXIT.TRANSIENT : EXIT.CONFIG;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

function merchantCredentialRotationOptions(
  profile: AgentProfile,
  dirs: ReturnType<typeof resolveMerchantMcpDirs>,
  manager: MerchantRuntimeManager,
): MerchantCredentialRotationOptions {
  const markerPath = path.join(dirs.merchantDataDir, "runtime", "credential-rotation.lock");
  const proofPath = path.join(dirs.merchantDataDir, "runtime", "merchant-credential-consumer.json");
  return {
    baseUrl: process.env.KIWI_COMMERCE_URL ?? profile.commerce.base_url,
    merchantId: profile.agent_id,
    tokenEnv: profile.commerce.token_env,
    credentialsPath: DEFAULT_CREDENTIALS_ENV_PATH,
    pendingPath: path.join(homedir(), ".kiwi", "credential-rotation.json"),
    operationLockPath: path.join(homedir(), ".kiwi", "credential-rotation-operation.lock"),
    runningServices: () => manager.status().filter((entry) => entry.running).map((entry) => entry.name),
    beginRuntimeSwitch: () => writeFileAtomic(markerPath, `${JSON.stringify({ merchant_id: profile.agent_id, started_at: new Date().toISOString() })}\n`, { mode: 0o600 }),
    endRuntimeSwitch: () => { rmSync(markerPath, { force: true }); },
    waitForRuntimeCredential: async (token) => {
      const expected = credentialFingerprint(token);
      const deadline = Date.now() + 95_000;
      let sawA2a = false;
      while (Date.now() < deadline) {
        try {
          const a2a = manager.status().find((entry) => entry.name === "a2a" && entry.running);
          if (a2a?.pid !== undefined) sawA2a = true;
          const observed = JSON.parse(readFileSync(proofPath, "utf8")) as { merchant_id?: string; token_env?: string; credential_fingerprint?: string; pid?: number };
          if (a2a?.pid !== undefined && observed.merchant_id === profile.agent_id && observed.token_env === profile.commerce.token_env &&
              observed.credential_fingerprint === expected && observed.pid === a2a.pid) return;
        } catch { /* wait for the A2A child to record its protected API proof */ }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(
        sawA2a
          ? "A2A child did not prove the new credential against the protected merchant endpoint; confirmation is withheld and recovery state is retained"
          : "managed A2A service is not running, so no process can attest the new credential; start it and re-run `kiwi merchant credentials recover`",
      );
    },
    stopServices: async (services) => {
      for (const name of [...services].reverse()) await manager.stopForCredentialRotation(name);
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && manager.status().some((entry) => services.includes(entry.name) && entry.running)) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (manager.status().some((entry) => services.includes(entry.name) && entry.running)) {
        throw new Error("managed services have not stopped; rotation remains pending and recoverable");
      }
      if (services.length > 0) await new Promise((resolve) => setTimeout(resolve, 250));
    },
    startRuntime: async (services) => {
      for (const name of services) await manager.start(name);
      if (services.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const status = new Map(manager.status().map((entry) => [entry.name, entry.running]));
        if (services.some((name) => status.get(name) !== true)) {
          throw new Error("managed service did not remain running with the new credential; rotation remains recoverable");
        }
      }
    },
  };
}

async function cmdMerchantCredentials(args: ParsedArgs): Promise<number> {
  const action = args.command[2];
  if (action !== "rotate" && action !== "recover") {
    process.stderr.write("usage: kiwi merchant credentials <rotate|recover> [--profile <file>]\n");
    return EXIT.CONFIG;
  }
  try {
    const profile = requireProfileOrDefault(args);
    if (profile.role !== "merchant") throw new Error("kiwi merchant credentials requires a merchant profile");
    if (profile.commerce.credentials?.catalog?.token_env === profile.commerce.token_env) {
      throw new Error(`shopping-cli token env (${profile.commerce.token_env}) is also configured as the Catalog credential; separate commerce.token_env to SHOPPING_MERCHANT_TOKEN before rotation`);
    }
    const pendingPath = path.join(homedir(), ".kiwi", "credential-rotation.json");
    if (action === "recover" && !existsSync(pendingPath)) throw new Error("there is no pending merchant credential rotation to recover");
    const dirs = resolveMerchantMcpDirs({
      ...(configuredDataDir(args, profile) !== undefined ? { dataDir: configuredDataDir(args, profile) } : {}),
      agentId: profile.agent_id,
    });
    const cliEntry = fileURLToPath(import.meta.url);
    const profileArgs = args.profile !== undefined ? ["--profile", args.profile] : [];
    const manager = new MerchantRuntimeManager({
      dir: dirs.merchantDataDir,
      services: buildRuntimeServiceSpecs({
        dirs, cliEntry, profileArgs,
        credentialEnvFile: { path: DEFAULT_CREDENTIALS_ENV_PATH, names: [profile.commerce.token_env] },
        credentialSwitchMarker: path.join(dirs.merchantDataDir, "runtime", "credential-rotation.lock"),
      }),
    });
    const result = await rotateMerchantCredential(merchantCredentialRotationOptions(profile, dirs, manager));
    process.stdout.write(`${result.recovered ? "待完成的" : "新的"}商家凭据轮换已确认。受管服务已切换并重启：${result.restarted.join(", ") || "当前无运行中的服务"}。\n`);
    return EXIT.OK;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

/** 本机执行设备授权；实际 Runtime 持钥留在本机文件，远端控制器不伪造其身份。 */
async function cmdMerchantConnect(args: ParsedArgs): Promise<number> {
  try {
    const profile = requireProfileOrDefault(args);
    const dataDir = resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir);
    const catalog = args.catalog ?? process.env.KIWI_CATALOG_URL ?? profile.merchant_public?.catalog_url ?? DEFAULT_CATALOG_URL;
    const publicOrigin = process.env.KIWI_CLOUD_PUBLIC_ORIGIN ?? process.env.KIWI_A2A_PUBLIC_URL ?? profile.merchant_public?.public_url;
    // 分享码只存在于平台「发布为网站」的链接里，没有可自动获取的接口；实施方用
    // `KIWI_CLOUD_ACCESS_SHARE_LINK` 一次性提供，首绑即随附提交，省掉商家到工作台
    // 手工粘贴。后续换码仍走工作台的签名更新（不覆盖已有配置之外的语义）。
    const accessShareLink = (process.env.KIWI_CLOUD_ACCESS_SHARE_LINK ?? "").trim();
    const result = await connectMerchant({
      profile,
      dataDir,
      catalogUrl: catalog,
      ...(accessShareLink !== "" ? { accessShareLink } : {}),
      ...(publicOrigin !== undefined ? { publicOrigin } : {}),
      ...(process.platform !== "win32" ? { openBrowser: (url: string) => {
        const command = process.platform === "darwin" ? "open" : "xdg-open";
        const commandArgs = [url];
        const child = spawn(command, commandArgs, { detached: true, stdio: "ignore" });
        child.once("error", () => {
          process.stderr.write("无法自动打开浏览器；请使用上方授权链接在手机或其他设备打开。\n");
        });
        child.unref();
      } } : {}),
    });
    process.stdout.write(
      `已上线：Catalog Agent ${result.agentId}，绑定 ${result.bindingId}，名片 revision ${result.cardRevision}。\n` +
      "商品发布使用当前 Runtime 绑定签名，并受 Catalog 商家方案额度限制；可在商家后台查看已用名额。\n",
    );
    return EXIT.OK;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

/**
 * `kiwi merchant runtime start|stop|status|health`：Merchant 实例运行时管理
 * （V2 阶段一 src/merchant-runtime/）。A2A 接待服务与 MCP 管理服务作为受管
 * 子进程，异常退出自动重启（退避）；停止 A2A 后本管理入口可重启它。
 *
 *   kiwi merchant runtime start [--profile <file>] [--data-dir <dir>]   前台监控（Ctrl+C 停全部）
 *   kiwi merchant runtime stop                                          停全部受管服务
 *   kiwi merchant runtime status                                        进程状态（JSON）
 *   kiwi merchant runtime health                                        分项健康报告（JSON）
 */
async function cmdMerchantRuntime(args: ParsedArgs): Promise<number> {
  const action = args.command[2];
  if (action === undefined || !["start", "stop", "status", "health", "rotate-key"].includes(action)) {
    process.stderr.write(
      "usage: kiwi merchant runtime <start|stop|status|health|rotate-key> [--profile <file>] [--data-dir <dir>]\n",
    );
    return EXIT.CONFIG;
  }
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant runtime 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  const dirs = resolveMerchantMcpDirs({
    ...(configuredDataDir(args, profile) !== undefined ? { dataDir: configuredDataDir(args, profile) } : {}),
    agentId: profile.agent_id,
  });
  if (action === "rotate-key") {
    const publicOrigin = process.env.KIWI_A2A_PUBLIC_URL ?? profile.merchant_public?.public_url;
    let keyId = `merchant:${profile.agent_id}`;
    if (publicOrigin !== undefined && publicOrigin.trim() !== "") {
      try {
        const parsed = new URL(publicOrigin);
        if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" ||
            parsed.pathname !== "/" && parsed.pathname !== "" || parsed.search !== "" || parsed.hash !== "") {
          throw new Error("public origin must be a bare HTTPS origin");
        }
        keyId = parsed.origin;
      } catch (err) {
        process.stderr.write(`Runtime key rotation refused: ${err instanceof Error ? err.message : String(err)}\n`);
        return EXIT.CONFIG;
      }
    }
    try {
      rotateEnrollmentSigningKey(dirs.merchantDataDir, keyId);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return EXIT.CONFIG;
    }
    process.stdout.write(
      "Runtime持久签名密钥已轮换。旧Catalog绑定可能仍有效，直到新Runtime使用新密钥完成Catalog登录确认、绑定和名片发布；本地不会假报撤销。若旧密钥确认泄漏，请先在Catalog暂停/撤回旧服务。\n" +
      "下一步：启动Runtime，然后运行 kiwi merchant connect 重新登录并批准新的公开预览。地址或公开卡片发生变化时，Catalog会展示新预览并要求确认。\n",
    );
    return EXIT.OK;
  }
  const cliEntry = fileURLToPath(import.meta.url);
  const profileArgs = args.profile !== undefined ? ["--profile", args.profile] : [];
  const manager = new MerchantRuntimeManager({
    dir: dirs.merchantDataDir,
    // BUG-04：子进程显式携带统一 --data-dir 与确定 cwd（三槽位解析结果）。
    services: buildRuntimeServiceSpecs({
      dirs, cliEntry, profileArgs,
      credentialEnvFile: { path: DEFAULT_CREDENTIALS_ENV_PATH, names: [profile.commerce.token_env] },
      credentialSwitchMarker: path.join(dirs.merchantDataDir, "runtime", "credential-rotation.lock"),
    }),
  });

  if (action === "status") {
    process.stdout.write(`${JSON.stringify(manager.status(), null, 2)}\n`);
    return EXIT.OK;
  }
  if (action === "health") {
    const registration = readRegistrationStatus(dirs.merchantDataDir);
    const pendingCommands = countPendingMerchantCommands(dirs.merchantDataDir);
    const report = collectMerchantHealth({
      dataDir: dirs.merchantDataDir,
      services: manager.status(),
      ...(registration !== undefined ? { registration } : {}),
      ...(pendingCommands !== undefined ? { pendingCommands } : {}),
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? EXIT.OK : EXIT.TRANSIENT;
  }
  if (action === "stop") {
    for (const state of [...manager.status()].reverse()) {
      await manager.stop(state.name);
    }
    process.stdout.write("[merchant runtime] 全部受管服务已停止\n");
    return EXIT.OK;
  }
  // start：前台监控，异常退出自动重启；Ctrl+C 优雅关闭全部。
  // 周期任务（V2 阶段四 + BUG-05）：健康轮询先**实时**执行能力探测（不只读
  // 启动时落盘的旧记录），再产出健康报告；持续备份。
  // fake provider（离线演示）无真实上游：探测写 ok 桩并注明。
  const probeClient = isFakeProvider(profile)
    ? undefined
    : new HttpMerchantClient(profile.commerce.base_url, new ProfileCredentialBroker(profile));
  const probePath = path.join(dirs.merchantDataDir, "capability-probe.json");
  const jobs = new MerchantJobs();
  for (const job of standardMerchantJobs({
    healthPoll: async () => {
      if (probeClient !== undefined) {
        const shoppingToken = reloadMerchantCredential(profile.commerce.token_env) ?? process.env[profile.commerce.token_env] ?? "";
        if (shoppingToken === "") throw new Error(`${profile.commerce.token_env} is not configured`);
        await probeClient.probeCapabilities({ persistPath: probePath });
      } else {
        writeFileAtomic(
          probePath,
          `${JSON.stringify({ ok: true, version: "fake", probed_at: new Date().toISOString(), verdict: "compatible", capabilities: { catalog_read: true, catalog_write: true, inventory_write: true, listing_pause: true, resolve_review: true } }, null, 2)}\n`,
          { mode: 0o600 },
        );
      }
      const registration = readRegistrationStatus(dirs.merchantDataDir);
      const pendingCommands = countPendingMerchantCommands(dirs.merchantDataDir);
      const report = collectMerchantHealth({
        dataDir: dirs.merchantDataDir,
        services: manager.status(),
        ...(registration !== undefined ? { registration } : {}),
        ...(pendingCommands !== undefined ? { pendingCommands } : {}),
      });
      // 审查 P2：原子写（health.json 被监控/一次性命令并发读，防撕裂读假告警）。
      writeFileAtomic(
        path.join(dirs.merchantDataDir, "runtime", "health.json"),
        `${JSON.stringify(report, null, 2)}\n`,
        { mode: 0o600 },
      );
    },
    backupHook: async () => {
      runBackup({
        dataDir: dirs.merchantDataDir,
        backupsDir: path.join(dirs.merchantDataDir, "backups"),
      });
    },
    expireOffers: async () => {
      const result = await expireOverdueOffers({ dataDir: dirs.merchantDataDir });
      if (result.expired > 0) {
        process.stderr.write(`[kiwi] expired ${result.expired} overdue offer(s)\n`);
      }
    },
    healthIntervalMs: 60_000,
    backupIntervalMs: 5 * 60_000,
    offerExpiryIntervalMs: 5 * 60_000,
  })) {
    jobs.register(job);
  }
  const rotationSettings = merchantCredentialRotationSettings();
  const rotationStatusPath = path.join(dirs.merchantDataDir, "runtime", "credential-rotation-schedule.json");
  const credentialStorage = inspectMerchantCredentialStorage(profile.commerce.token_env);
  const credentialScopeSeparate = shoppingCredentialIsSeparate(profile);
  let rotationScheduleStatus: CredentialRotationScheduleStatus = {
    version: 1,
    merchant_id: profile.agent_id,
    enabled: rotationSettings !== undefined && "pollIntervalSeconds" in rotationSettings && credentialScopeSeparate && credentialStorage.status === "ready",
    poll_interval_seconds: rotationSettings !== undefined && "pollIntervalSeconds" in rotationSettings ? rotationSettings.pollIntervalSeconds : 300,
    rotate_before_seconds: rotationSettings !== undefined && "rotateBeforeSeconds" in rotationSettings ? rotationSettings.rotateBeforeSeconds : 7 * 86400,
    supervisor_pid: process.pid,
    started_at: new Date().toISOString(),
    ...("error" in rotationSettings ? { disabled_reason: "invalid_schedule_config" as const } : {}),
    ...(!credentialScopeSeparate ? { disabled_reason: "catalog_token_ref_conflict" as const } : {}),
    ...(credentialStorage.status !== "ready" ? { disabled_reason: "credential_file_unavailable" as const } : {}),
  };
  writeCredentialRotationScheduleStatus(rotationStatusPath, rotationScheduleStatus);
  let firstRotationCheck: ReturnType<typeof setTimeout> | undefined;
  if (rotationScheduleStatus.enabled && rotationSettings !== undefined && "pollIntervalSeconds" in rotationSettings) {
    jobs.register({
      name: "merchant-credential-rotation",
      intervalMs: rotationSettings.pollIntervalSeconds * 1000,
      run: async () => {
        rotationScheduleStatus = await runCredentialRotationSchedule({
          statusPath: rotationStatusPath,
          status: rotationScheduleStatus,
          rotation: {
            ...merchantCredentialRotationOptions(profile, dirs, manager),
            rotateBeforeSeconds: rotationSettings.rotateBeforeSeconds,
            beforeRotation: () => {
              if (!manager.status().some((service) => service.name === "a2a" && service.running)) {
                throw new Error("managed A2A service is not running; automatic token rotation is deferred until its protected credential proof can be checked");
              }
            },
          },
        }).catch((error: unknown) => {
          process.stderr.write("[kiwi] automatic merchant token rotation failed; inspect `kiwi merchant doctor` and recover before expiry if needed.\n");
          throw error;
        });
      },
    });
  }
  jobs.start();
  // 启动即扫一次过期报价（不等首个 5 分钟间隔）。
  void jobs.runOnce("offer-expiry");
  if (rotationScheduleStatus.enabled) {
    firstRotationCheck = setTimeout(() => { void jobs.runOnce("merchant-credential-rotation"); }, 120_000);
    firstRotationCheck.unref();
  }
  // Node.js 在没有活动 I/O 句柄时会退出；runtime manager 的受管子进程
  // 使用 detached + unref，单靠下面的 never-resolving Promise 不能维持
  // systemd 主进程。显式保活，确保 7×24 监控/备份/自动重启持续运行。
  const keepAlive = setInterval(() => undefined, 60_000);
  console.log(
    "[merchant runtime] 监控 a2a + mcp（异常退出自动重启；健康轮询 + 持续备份；Ctrl+C 停全部）",
  );
  await manager.supervise();
  const shutdown = async (): Promise<void> => {
    clearInterval(keepAlive);
    if (firstRotationCheck !== undefined) clearTimeout(firstRotationCheck);
    jobs.stop();
    await manager.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise<never>(() => {});
  return EXIT.OK;
}

/**
 * 读取管理员口令：优先环境变量（脚本/CI），交互终端则静默输入两次确认。
 * 口令绝不进入 argv；错误信息不回显口令。
 */
async function readNewAdminPassword(): Promise<string | undefined> {
  const fromEnv = (process.env.KIWI_MERCHANT_ADMIN_PASSWORD ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  if (!process.stdin.isTTY) {
    process.stderr.write(
      "非交互环境请通过环境变量 KIWI_MERCHANT_ADMIN_PASSWORD 提供新口令（至少 8 位）\n",
    );
    return undefined;
  }
  const first = await promptSecret("设置管理员口令（至少 8 位）: ");
  if (first.length < 8) {
    process.stderr.write("管理员口令至少 8 位\n");
    return undefined;
  }
  const second = await promptSecret("再次输入确认: ");
  if (first !== second) {
    process.stderr.write("两次输入不一致\n");
    return undefined;
  }
  return first;
}

/**
 * `kiwi merchant admin-passwd`：初始化/重置本实例管理员口令。
 * 交互终端直接运行即可；脚本可用 KIWI_MERCHANT_ADMIN_PASSWORD。
 * 已存在凭据时必须显式 `--force`。
 */
async function cmdMerchantAdminPasswd(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant admin-passwd 需要 merchant profile\n");
    return EXIT.CONFIG;
  }
  const password = await readNewAdminPassword();
  if (password === undefined) return EXIT.CONFIG;
  const dirs = resolveMerchantMcpDirs({
    ...(configuredDataDir(args, profile) !== undefined
      ? { dataDir: configuredDataDir(args, profile) as string }
      : {}),
    agentId: profile.agent_id,
  });
  try {
    writeAdminCredentials(dirs.merchantDataDir, {
      principalId: profile.agent_id,
      merchantId: profile.owner_id,
      password,
      force: args.force,
    });
    const sessionPath = path.join(dirs.merchantDataDir, "oauth.sqlite");
    if (args.force && existsSync(sessionPath)) {
      const sessionDb = new DatabaseSync(sessionPath);
      try {
        sessionDb.exec("PRAGMA busy_timeout = 5000");
        new MerchantAdminSessions({ db: sessionDb }).revokeMerchantSessions(profile.owner_id);
      } finally {
        sessionDb.close();
      }
    }
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
  process.stdout.write(
    `${args.force ? "管理员口令已重置" : "管理员口令已设置"}（哈希落盘 admin-credentials.json，0600）\n`,
  );
  return EXIT.OK;
}

/**
 * `kiwi merchant mcp serve`：Merchant Workbench 标准远程 MCP server
 * （WorkBuddy Buddy 应用开发计划 阶段二；官方 @modelcontextprotocol/sdk
 * streamableHttp，独立端口/路径，不复用 A2A 端点）。
 *
 * 单商家一服务（MVP）：租户 = profile.owner_id。认证 = Bearer token
 * （merchant_mcp.token_env 指向的环境变量，缺省 KIWI_MERCHANT_MCP_TOKEN）；
 * fail-closed：非 loopback 监听且未配置 token 时拒绝启动。
 *
 * 审批闭环（阶段四）：draft 候选的执行钩子是进程级的——本进程生成的候选
 * 直接可批准执行；启动时为库内遗留的 draft_product_change 候选重建钩子
 * （recoverPendingDrafts），其他工具的遗留候选按 expireForRecovery 语义失效。
 *
 *   kiwi merchant mcp serve [--profile <file>] [--host <host>] [--port N] [--data-dir <dir>]
 */
async function cmdMerchantMcp(args: ParsedArgs): Promise<number> {
  // `kiwi merchant mcp admin-passwd`：兼容入口，委派到
  // `kiwi merchant admin-passwd`（交互提示/环境变量，落盘 scrypt 哈希）。
  if (args.command[2] === "admin-passwd") {
    return await cmdMerchantAdminPasswd(args);
  }
  // `kiwi merchant mcp pair`：生成一次性配对码（§8.4 第二期）。商家把它填进
  // 商家连接器网关的绑定页，网关据此兑换内部凭据——不必把长期令牌贴进表单。
  if (args.command[2] === "pair") {
    const profile = requireProfileOrDefault(args);
    if (profile.role !== "merchant") {
      process.stderr.write("kiwi merchant mcp pair 需要 merchant profile（role: merchant）\n");
      return EXIT.CONFIG;
    }
    const dirs = resolveMerchantMcpDirs({
      ...(configuredDataDir(args, profile) !== undefined ? { dataDir: configuredDataDir(args, profile) } : {}),
      agentId: profile.agent_id,
    });
    const { code, expiresAt } = createPairingCode(dirs.merchantDataDir);
    const publicUrl = profile.merchant_mcp?.public_url?.replace(/\/+$/, "");
    const port = args.port ?? profile.merchant_mcp?.port ?? DEFAULT_MERCHANT_MCP_PORT;
    const mcpUrl = publicUrl !== undefined ? `${publicUrl}/mcp` : `http://127.0.0.1:${port}/mcp`;
    const ttlMinutes = Math.max(1, Math.round((Date.parse(expiresAt) - Date.now()) / 60000));
    process.stdout.write(
      [
        "一次性配对码已生成（本码只显示一次，用完或过期即失效）：",
        "",
        `  实例 MCP 地址：${mcpUrl}`,
        `  配对码：       ${code}`,
        `  有效期：       约 ${ttlMinutes} 分钟（至 ${expiresAt}）`,
        "",
        "在商家连接器网关的实例绑定页（https://<网关域名>/instance）选择「用配对码绑定」，",
        "填入上面的地址与配对码即可；网关会用它兑换一份**新签发的**配对凭据"
          + "（由本实例生成并持有，重配对即轮换），并加密保存。",
        "配对码证明你能操作实例；网关还会核对实例 profile.owner_id 与目录 OAuth 返回的 merchant_id 一致后才绑定。",
        "",
      ].join("\n"),
    );
    return EXIT.OK;
  }
  // `kiwi merchant mcp unpair`：吊销配对凭据（网关随后的调用会 401，直到重新配对）。
  if (args.command[2] === "unpair") {
    const profile = requireProfileOrDefault(args);
    if (profile.role !== "merchant") {
      process.stderr.write("kiwi merchant mcp unpair 需要 merchant profile（role: merchant）\n");
      return EXIT.CONFIG;
    }
    const dirs = resolveMerchantMcpDirs({
      ...(configuredDataDir(args, profile) !== undefined ? { dataDir: configuredDataDir(args, profile) } : {}),
      agentId: profile.agent_id,
    });
    const revoked = revokePairedCredential(dirs.merchantDataDir);
    process.stdout.write(
      revoked
        ? "已吊销配对凭据：网关侧需重新配对才能继续调用本实例。\n"
        : "没有已签发的配对凭据（无需吊销）。\n",
    );
    return EXIT.OK;
  }
  if (args.command[2] !== "serve") {
    process.stderr.write(
      "usage: kiwi merchant mcp serve [--profile <file>] [--host <host>] [--port N] [--data-dir <dir>]\n" +
        "       kiwi merchant mcp pair [--profile <file>] [--data-dir <dir>]\n" +
        "       kiwi merchant mcp unpair [--profile <file>] [--data-dir <dir>]\n" +
        "       kiwi merchant mcp admin-passwd [--profile <file>] [--data-dir <dir>]\n",
    );
    return EXIT.CONFIG;
  }
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant mcp serve 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  loadMerchantCredentials(); // 加载 init 写入的 credentials.env（KIWI_MERCHANT_TOKEN）
  const mcpConfig = profile.merchant_mcp;
  if (mcpConfig?.enabled === false) {
    process.stderr.write("profile merchant_mcp.enabled=false：MCP server 未启用\n");
    return EXIT.CONFIG;
  }
  // 正式 WorkBuddy Connector 省略 auth_mode 即走 OAuth；显式 token 仅保留给
  // 过渡连接器。无 public_url 时的 OAuth 默认只监听 loopback，避免意外把
  // 未配置公网 issuer 的服务暴露在 0.0.0.0。
  const authMode = mcpConfig?.auth_mode ?? "oauth";
  const host =
    args.catalogHost ??
    mcpConfig?.host ??
    (authMode === "oauth" && mcpConfig?.public_url === undefined
      ? "127.0.0.1"
      : DEFAULT_MERCHANT_MCP_HOST);
  const port = args.port ?? mcpConfig?.port ?? DEFAULT_MERCHANT_MCP_PORT;
  const mcpPath = mcpConfig?.path ?? DEFAULT_MERCHANT_MCP_PATH;
  // 数据目录接线（V2 §5.1）：merchant/principal/transportSessionId 显式注入，
  // 路径是 (dataDir, agentId) 的纯函数——重启稳定，传输会话不影响目录。
  const dirs = resolveMerchantMcpDirs({
    ...(configuredDataDir(args, profile) !== undefined ? { dataDir: configuredDataDir(args, profile) } : {}),
    agentId: profile.agent_id,
  });

  let assembly: MerchantRuntimeAssembly;
  try {
    assembly = await assembleMerchantRuntime({
      profile,
      dataDir: dirs.merchantDataDir,
      host,
      port,
      mcpPath,
      authMode,
      ...(mcpConfig?.public_url !== undefined ? { issuer: mcpConfig.public_url } : {}),
      ...(mcpConfig?.token_env !== undefined ? { tokenEnv: mcpConfig.token_env } : {}),
    });
  } catch (err) {
    // 装配失败（认证策略/上游协议/issuer 等）→ 拒绝启动，不回退弱配置。
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
  const handle = await startMerchantMcpServer(assembly.serverOptions);
  console.log(
    `[merchant mcp] merchant ${profile.agent_id} MCP server: ${handle.url}` +
      `（auth: ${assembly.authLabel}${assembly.authMode === "oauth" ? "，OAuth 端点已挂载" : ""}；kiwi_merchant_* 工具 + 展示资源）` +
      (assembly.recovered.recovered > 0 ? `；恢复 ${assembly.recovered.recovered} 个待批准写命令` : ""),
  );
  const shutdown = async (): Promise<void> => {
    await handle.close().catch(() => undefined);
    await assembly.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise<never>(() => {});
  return EXIT.OK;
}

/**
 * `kiwi merchant workbench serve`：独立部署的商家工作台。
 *
 * 复用云端 `/merchant/` 页面与管理 API，但只装配本地能力：
 *   - 本地 owner 登录复用 `/admin/login`（先用 `kiwi merchant mcp admin-passwd` 设口令）；
 *   - 商品列表来自 shopping-cli 开放层（只读）；
 *   - 报价规则提交到运行中 policy runtime；
 *   - 目录连接/商品导入/经营计划等云端页签未装配，接口明确 503。
 *
 *   kiwi merchant workbench serve [--profile <file>] [--host <host>] [--port N] [--data-dir <dir>] [--public-url <origin>]
 */
async function cmdMerchantModel(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  const dataDir = configuredDataDir(args, profile);
  const dirs = resolveMerchantMcpDirs({ ...(dataDir === undefined ? {} : { dataDir }), agentId: profile.agent_id });
  const { runMerchantModelCli } = await import("./merchant/weixin-owner-model-cli.js");
  return await runMerchantModelCli({
    action: args.command[2] ?? "configure",
    profile, dataDir: dirs.merchantDataDir, env: process.env,
    log: (line) => process.stdout.write(`${line}\n`),
    ...(process.stdin.isTTY ? { ask: (label: string) => promptLine(label, "") } : {}),
  });
}

async function cmdMerchantWorkbench(args: ParsedArgs): Promise<number> {
  if (args.command[2] !== "serve") {
    process.stderr.write(
      "usage: kiwi merchant workbench serve [--profile <file>] [--host <host>] [--port N] [--data-dir <dir>] [--public-url <origin>]\n",
    );
    return EXIT.CONFIG;
  }
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant workbench serve 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  loadMerchantCredentials();
  const dirs = resolveMerchantMcpDirs({
    ...(configuredDataDir(args, profile) !== undefined
      ? { dataDir: configuredDataDir(args, profile) as string }
      : {}),
    agentId: profile.agent_id,
  });
  const host = args.catalogHost ?? profile.merchant_mcp?.host ?? "127.0.0.1";
  const port = args.port ?? DEFAULT_MERCHANT_WORKBENCH_PORT;
  const publicOrigin = args.publicUrl ?? profile.merchant_mcp?.public_url;
  let handle;
  try {
    handle = await startStandaloneMerchantWorkbench({
      profile,
      dataDir: dirs.merchantDataDir,
      host,
      port,
      ...(publicOrigin !== undefined ? { publicOrigin } : {}),
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
  console.log(
    `[merchant workbench] merchant ${profile.agent_id}: ${handle.url}` +
      "（本地 owner 登录；报价规则在此修改，商品上下架在目录商家后台）",
  );
  const shutdown = async (): Promise<void> => {
    await handle.close().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise<never>(() => {});
  return EXIT.OK;
}

/**
 * `kiwi merchant stats`：商家侧运营统计（本地数据，不上报）——
 * 多少个不同的买家联系过我、讨论了哪些 SKU。数据由 merchant A2A 节点
 * 在收到买家 KNP 消息时自动写入 <dataDir>/a2a/stats.sqlite。
 */
async function cmdMerchantStats(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant stats 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  let days: number | undefined;
  if (args.days !== undefined) {
    const parsed = Number(args.days);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      process.stderr.write("--days 必须是正整数\n");
      return EXIT.CONFIG;
    }
    days = parsed;
  }
  try {
    const report = merchantStats({
      agentId: profile.agent_id,
      dataDir: resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir),
      ...(days !== undefined ? { days } : {}),
    });
    printJson(report);
    return EXIT.OK;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
}

/** Local operator access only; the running dispatcher signs and submits retryable rows. */
async function cmdMerchantReceiptOutbox(args: ParsedArgs): Promise<number> {
  const [, , action, id, ...extra] = args.command;
  if (args.dataDir === undefined || extra.length ||
      !(action === "status" && id === undefined || action === "retry" && id?.trim())) {
    process.stderr.write("usage: kiwi merchant receipt-outbox status --data-dir <merchant-data-dir>\n" +
      "       kiwi merchant receipt-outbox retry <event-id> --data-dir <merchant-data-dir>\n");
    return EXIT.CONFIG;
  }
  const file = path.join(args.dataDir, "a2a", "commerce-receipt-outbox.sqlite");
  try {
    if (!lstatSync(file).isFile()) throw new Error("outbox must be an existing regular file");
    const { ReceiptOutbox } = await import("./commerce/receipt/receipts.js");
    const db = new DatabaseSync(file, { readOnly: action === "status" });
    try {
      // reporterScope: null——巡检覆盖全部 scope；运行时的 scope 与 CLI 不同也不会
      // 在非空 outbox 上误报 pending: 0。
      const outbox = new ReceiptOutbox({ db, reporterScope: null, initializeSchema: false, now: () => new Date().toISOString() });
      if (action === "status") {
        printJson({ ok: true, pending: outbox.pendingCount(), blocked: outbox.blockedCount(), blocked_event_ids: outbox.blockedEventIds() });
        return EXIT.OK;
      }
      const requeued = outbox.retryBlocked(id!);
      printJson({ ok: requeued, requeued });
      return requeued ? EXIT.OK : EXIT.CONFIG;
    } finally { db.close(); }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      /SQLITE_BUSY|database is locked/iu.test(message)
        ? "回执队列数据库正被运行中的实例占用；请先停止实例或稍后重试。\n"
        : message === "outbox must be an existing regular file"
          ? "回执队列文件不存在或不是普通文件，请核对商家数据目录。\n"
          : `无法读取或更新现有回执队列（${message}），请核对商家数据目录、文件权限和实例版本。\n`,
    );
    return EXIT.CONFIG;
  }
}

/**
 * `kiwi merchant init`（D1）：首次初始化引导（rev1.1 §3.2/§19 D1）。
 * 生成可直接使用的 merchant profile（agent_id = shopping-cli merchant_id，
 * D2 身份统一）；shopping-cli 缺失/不可达记 warning 不阻塞。
 */
/** TTY 交互提示一行（非 TTY 返回缺省，不阻塞脚本）。 */
function promptLine(text: string, fallback: string): Promise<string> {
  if (!process.stdin.isTTY) return Promise.resolve(fallback);
  process.stdout.write(text);
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question("", (answer) => {
      rl.close();
      resolve(answer.trim() !== "" ? answer.trim() : fallback);
    });
  });
}

/** Read a secret in a TTY without echoing it. */
function promptSecret(text: string): Promise<string> {
  if (!process.stdin.isTTY) return Promise.resolve("");
  process.stdout.write(text);
  const hiddenOutput = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: hiddenOutput, terminal: true });
    rl.question("", (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

async function cmdMerchantInit(args: ParsedArgs): Promise<number> {
  // 无参数时续用默认 profile；首次运行仅询问商家名称，其余使用默认值。
  let merchantId = args.merchantId ?? process.env.KIWI_MERCHANT_ID ?? "";
  let name = args.merchantName ?? process.env.KIWI_MERCHANT_NAME ?? "";
  const outputPath = args.output ?? args.profile ?? process.env.KIWI_DEFAULT_PROFILE ?? DEFAULT_PROFILE_PATH;
  let existingProfile: AgentProfile | undefined;
  if (existsSync(outputPath) && !args.force && merchantId === "" && name === "") {
    try {
      const existing = loadProfile(outputPath);
      existingProfile = existing;
      if (existing.role === "merchant") {
        merchantId = existing.agent_id;
        name = existing.name ?? existing.owner_id;
      }
    } catch {
      // merchantInit reports safely and preserves unknown/corrupt files.
    }
  }
  let publicUrl = args.publicUrl ?? process.env.KIWI_A2A_PUBLIC_URL ?? "";
  if (publicUrl === "" && existsSync(outputPath)) {
    try { publicUrl = loadProfile(outputPath).merchant_public?.public_url ?? ""; } catch { /* validated by init */ }
  }
  // 商品服务令牌仅连接 shopping-cli；TTY 隐藏输入并写入本机 credentials 文件。
  let merchantToken = args.merchantToken ?? "";
  if (process.stdin.isTTY) {
    merchantId = await promptLine(
      `merchant_id（回车自动生成${name !== "" ? `，建议 ${slugifyMerchantId(name)}` : ""}）: `,
      merchantId,
    );
    name = await promptLine(`商家名称（回车用缺省）: `, name);
    let addressPrompt = "公网 Runtime 地址（域名或 HTTPS 地址；回车稍后配置）: ";
    if (publicUrl === "") {
      const detectedIp = await detectPublicIp();
      if (detectedIp !== null) {
        process.stdout.write(`检测到服务器出口公网 IPv4：${detectedIp}\n` +
          "它只是候选地址；是否可用还要验证公网 HTTPS 证书、端口和 Agent Card。已有域名建议优先使用。\n");
        addressPrompt = `公网 Runtime 地址（域名或 https://${detectedIp}；回车稍后配置）: `;
      } else {
        process.stdout.write("暂时无法自动检测服务器公网 IP；你仍可输入公网域名或 HTTPS 地址。\n");
      }
    }
    publicUrl = await promptLine(addressPrompt, publicUrl);
    if (publicUrl !== "") {
      publicUrl = normalizeMerchantRuntimeOriginInput(publicUrl);
    }
    if (merchantToken === "") {
      loadMerchantCredentials();
      // 这里要的是 **shopping-cli** 令牌；`KIWI_MERCHANT_TOKEN` 是 Kiwi Catalog 的
      // owner token，把它填进 SHOPPING_MERCHANT_TOKEN 会让数据引擎全部 401，还把
      // catalog 凭据复制到另一个槽位。
      const shoppingEnv = existingProfile !== undefined ? shoppingTokenEnv(existingProfile) : "SHOPPING_MERCHANT_TOKEN";
      const catalogEnv = existingProfile !== undefined ? catalogOwnerTokenEnv(existingProfile) : DEFAULT_CATALOG_OWNER_TOKEN_ENV;
      merchantToken = shoppingEnv === catalogEnv ? "" : (process.env[shoppingEnv] ?? "");
      if (merchantToken === "") merchantToken = await promptSecret("shopping-cli 商品服务令牌（回车稍后配置；输入不回显）: ");
    }
  }
  if (merchantId === "") {
    if (process.stdin.isTTY || name === "") {
      merchantId = generateMerchantId();
      process.stderr.write(`本次自动生成商家号 ${merchantId}。对接已有商家时请通过 --merchant-id 指定原商家号。\n`);
    } else {
      merchantId = slugifyMerchantId(name);
    }
  }
  if (name === "") name = merchantId;
  const report = await merchantInit({
    merchantName: name,
    ...(merchantId !== "" ? { merchantId } : {}),
    ...(publicUrl !== "" ? { publicUrl } : {}),
    ...(merchantToken !== "" ? { merchantToken } : {}),
    shoppingCliUrl: process.env.SHOPPING_CLI_URL ?? "http://127.0.0.1:8765",
    shoppingCliDb: args.shoppingCliDb ?? process.env.SHOPPING_DB_PATH,
    catalogUrl: args.catalog ?? process.env.KIWI_CATALOG_URL ?? DEFAULT_CATALOG_URL,
    ...(args.dataDir !== undefined ? { dataDir: args.dataDir } : {}),
    floorPriceMinor: 0,
    outputPath,
    ...(args.force ? { force: true } : {}),
    // 数据引擎默认自动安装（合一体验）；--no-install 显式禁用（受限/CI）
    autoInstallShoppingCli: !args.noInstall,
  });
  if (merchantToken !== "") process.env.SHOPPING_MERCHANT_TOKEN = merchantToken;
  else loadMerchantCredentials();
  let sourceCapabilities = report.steps.product_source_capabilities;
  if (report.steps.shopping_cli_reachable.ok) {
    try {
      const profile = loadProfile(report.profile_path);
      const probe = await new HttpMerchantClient(profile.commerce.base_url, new ProfileCredentialBroker(profile)).probeCapabilities();
      sourceCapabilities = {
        ok: probe.ok,
        detail: [probe.verdict, probe.version ? `shopping-cli ${probe.version}` : undefined,
          probe.protocol_versions ? `protocols ${probe.protocol_versions.join(", ")}` : undefined,
          probe.error].filter(Boolean).join("；"),
      };
    } catch (err) {
      sourceCapabilities = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
  let enrollment: { ok: boolean; detail: string } | undefined;
  const configuredOrigin = args.publicUrl ?? publicUrl;
  if (configuredOrigin !== "") {
    try {
      const profile = loadProfile(report.profile_path);
      const result = await connectMerchant({
        profile,
        dataDir: resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir),
        catalogUrl: args.catalog ?? process.env.KIWI_CATALOG_URL ?? profile.merchant_public?.catalog_url ?? DEFAULT_CATALOG_URL,
        publicOrigin: configuredOrigin,
        output: (line) => process.stdout.write(`${line}\n`),
        ...(process.platform !== "win32" ? { openBrowser: (url: string) => {
          const command = process.platform === "darwin" ? "open" : "xdg-open";
          const child = spawn(command, [url], { detached: true, stdio: "ignore" });
          child.once("error", () => process.stderr.write("无法自动打开浏览器；请使用上方授权链接打开。\n"));
          child.unref();
        } } : {}),
      });
      enrollment = { ok: true, detail: `绑定 ${result.bindingId}，Agent ${result.agentId}，名片 revision ${result.cardRevision}` };
    } catch (err) {
      enrollment = { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }
  printJson({ ...report, steps: { ...report.steps, product_source_capabilities: sourceCapabilities,
    ...(enrollment !== undefined ? { runtime_enrollment: enrollment } : {}) } });
  for (const warning of report.warnings) {
    process.stderr.write(`warning: ${warning}\n`);
  }
  if (!sourceCapabilities.ok) process.stderr.write(`商品源能力尚未通过：${sourceCapabilities.detail ?? "未验证"}\n`);
  if (enrollment !== undefined && !enrollment.ok) {
    process.stderr.write(`Runtime enrollment 未完成：${enrollment.detail}\n`);
    return EXIT.TRANSIENT;
  }
  if (configuredOrigin === "") {
    process.stderr.write("尚未提供公网 Runtime 地址；Catalog 账号授权和绑定未完成。先让 Agent Card 可经 HTTPS 公网访问，再设置 --public-url 重跑 init 继续。\n");
  }
  if (args.merchantToken !== undefined && report.ok) {
    process.stderr.write("shopping-cli 商家令牌已写入 ~/.kiwi/credentials.env（0600）；Kiwi Catalog 凭据保持独立。\n");
  }
  return report.ok ? EXIT.OK : EXIT.CONFIG;
}

/**
 * `kiwi merchant publish`（D2）：编排 agent 注册 + listing 发布（rev1.1 §4.5）。
 * fail-closed：任一步失败 → 非零退出 + 分步报告，不假装全成功。
 */
async function cmdMerchantPublish(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant publish 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  loadMerchantCredentials(); // 加载 init 写入的 credentials.env（KIWI_MERCHANT_TOKEN）
  // 缺省路径与 shopping-cli 的 DEFAULT_DB_PATH 一致——商家无需设置 SHOPPING_DB_PATH。
  const shoppingCliDb =
    args.shoppingCliDb ??
    profile.merchant_public?.shopping_db_path ??
    process.env.SHOPPING_DB_PATH ??
    DEFAULT_SHOPPING_DB_PATH;
  // `--file <csv>`：先导入商品（shopping-cli import-csv-excel）再发布。
  if (args.file !== undefined && args.file !== "") {
    const imp = spawnSync(
      "shopping-cli",
      ["import-csv-excel", "--file", args.file, "--merchant", profile.agent_id, "--format", "json"],
      { env: { ...process.env, SHOPPING_DB_PATH: shoppingCliDb }, stdio: "inherit" },
    );
    if (imp.status !== 0) {
      process.stderr.write(
        `商品导入失败（shopping-cli import-csv-excel 退出码 ${imp.status ?? "?"}）——请检查 CSV 格式\n`,
      );
      return EXIT.CONFIG;
    }
    process.stdout.write(`已导入商品：${args.file}\n`);
  }
  if (!existsSync(shoppingCliDb)) {
    process.stderr.write(
      `shopping-cli 数据库不存在：${shoppingCliDb}（先运行 shopping-cli import-csv-excel 导入商品）\n`,
    );
    return EXIT.CONFIG;
  }
  const ownerTokenSecret = process.env.KIWI_CATALOG_OWNER_TOKEN_SECRET;
  const merchantTokenEnv = profile.merchant_public?.merchant_token_env;
  const merchantToken =
    (merchantTokenEnv ? process.env[merchantTokenEnv] : undefined) ||
    process.env.KIWI_MERCHANT_TOKEN ||
    "";
  const catalog =
    args.catalog ??
    profile.merchant_public?.catalog_url ??
    process.env.KIWI_CATALOG_URL ??
    DEFAULT_CATALOG_URL;
  const report = await merchantPublish({
    profile,
    catalogBaseUrl: catalog,
    ...(merchantToken ? { ownerToken: merchantToken } : {}),
    ...(ownerTokenSecret ? { ownerTokenSecret } : {}),
    shoppingCliDb,
    dataDir: resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir),
    ...(process.env.KIWI_A2A_PUBLIC_URL ?? profile.merchant_public?.public_url
      ? { runtimeOrigin: process.env.KIWI_A2A_PUBLIC_URL ?? profile.merchant_public?.public_url }
      : {}),
    ...(args.shoppingCliPath !== undefined ? { shoppingCliPath: args.shoppingCliPath } : {}),
    ...(args.shoppingCliMerchant !== undefined
      ? { shoppingCliMerchant: args.shoppingCliMerchant }
      : {}),
    ...(args.allowEmptyProjectionReconcile ? { allowEmptyProjectionReconcile: true } : {}),
  });
  printJson(report);
  return report.ok ? EXIT.OK : EXIT.CONFIG;
}

/** 产品层 network 命令树（rev1.1 §5）——Operator 面规划中，全部骨架。 */
async function routeNetwork(sub: string | undefined): Promise<number> {
  if (sub === undefined) {
    process.stdout.write(productHelp("network"));
    return EXIT.OK;
  }
  return notImplementedProduct(`kiwi network ${sub}`, "§5（Network Operator 面）");
}

/**
 * `kiwi demo [a|b]`（Issue 13）：一条命令本地多商家演示。
 * 阶段可视化输出到 stderr，stdout 保持干净（可 JSON 消费）。
 */
async function cmdDemo(args: ParsedArgs): Promise<number> {
  const scenarioKey = args.command[1] ?? "a";
  const { runDemo, DEMO_SCENARIOS } = await import("./demo/demo-runner.js");
  if (DEMO_SCENARIOS[scenarioKey] === undefined) {
    process.stderr.write(`unknown demo scenario: ${scenarioKey}（可用 a / b）\n`);
    return EXIT.CONFIG;
  }
  try {
    const summary = await runDemo(scenarioKey, {
      onLog: (phase: string, detail: string) => process.stderr.write(`  [${phase}] ${detail}\n`),
    });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    return EXIT.OK;
  } catch (err) {
    process.stderr.write(`demo failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.TRANSIENT;
  }
}

/**
 * `kiwi merchant setup-public`（D3）——公网 A2A 暴露引导向导。
 * 检测公网 IP、检查域名 DNS、生成 Caddy 反代配置、输出启动与验证命令。
 * well-known 文件由跑着的 `kiwi merchant start` 节点自动生成，商家无需手写。
 */
async function cmdMerchantSetupPublic(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args); // 无 --profile 时回退缺省 ~/.kiwi/kiwi.yaml
  const port =
    args.port ??
    profile.merchant_public?.a2a_port ??
    (Number(process.env.KIWI_A2A_PORT ?? "") || 9000); // 与 startA2aNode 缺省一致
  // 单一来源：--domain 显式 > profile.merchant_public.public_url（init 引导写入）>
  // KIWI_A2A_PUBLIC_URL env 提取；TTY 下再交互提示。
  let domain =
    args.domain ??
    profile.merchant_public?.public_url ??
    extractPublicDomain(process.env.KIWI_A2A_PUBLIC_URL) ??
    "";
  if (domain === "" && process.stdin.isTTY) {
    domain = await promptLine("公网域名（如 merchant.example.com，TLS 证书就用它）: ", "");
  }
  if (domain === "") {
    process.stderr.write(
      "--domain <公网域名> 必填（TTY 下可交互输入）。例：kiwi merchant setup-public --domain merchant.example.com\n",
    );
    return EXIT.CONFIG;
  }
  let normalized: string;
  try {
    normalized = validatePublicDomain(domain);
  } catch (err) {
    if (err instanceof SetupPublicError) {
      process.stderr.write(`${err.message}\n`);
      return EXIT.CONFIG;
    }
    throw err;
  }
  const caddyfilePath = args.caddyfile ?? "Caddyfile.kiwi";
  try {
    const report = await runMerchantSetupPublic({
      domain: normalized,
      port,
      caddyfilePath,
      merchantAgentId: profile.agent_id,
      profilePath: args.profile,
      checkNow: args.check,
    });
    process.stdout.write(
      `merchant ${report.merchantAgentId} · 端口 ${report.port} · 域名 ${report.domain}\n`,
    );
    process.stdout.write(`公网 IP：${report.publicIp ?? "（未能自动检测，请手动确认）"}\n`);
    const dnsMsg: Record<"ok" | "mismatch" | "unresolved" | "skipped", string> = {
      ok: `DNS 已指向本机（${report.dns.resolved}）`,
      mismatch: `DNS 解析到 ${report.dns.resolved}，与公网 IP ${report.dns.expected} 不一致——请到域名服务商把 ${report.domain} 的 A 记录指向 ${report.dns.expected}`,
      unresolved: `域名 ${report.domain} 当前无法解析——请先到域名服务商添加 A 记录指向服务器公网 IP`,
      skipped: `无法对比 DNS（未检测到公网 IP），请手动确认 ${report.domain} 的 A 记录指向本机`,
    };
    process.stdout.write(`DNS：${dnsMsg[report.dns.status]}\n`);
    process.stdout.write(`已写入 ${report.caddyfilePath}：\n${report.caddyfile}`);
    for (const line of report.instructions) process.stdout.write(`${line}\n`);
    if (report.check !== null) {
      const status = report.check.httpStatus;
      process.stdout.write(
        `\n--check：${status === 200 ? "✓" : status === null ? "✗ 无法连接" : `✗ HTTP ${status}`} ${report.check.url}\n`,
      );
    }
    return EXIT.OK;
  } catch (err) {
    if (err instanceof SetupPublicError) {
      process.stderr.write(`${err.message}\n`);
      return EXIT.CONFIG;
    }
    throw err;
  }
}

/**
 * `kiwi merchant up`（D3）——一条命令上线：setup-public（生成 Caddyfile）→ 起 Caddy
 * 反代（子进程）→ 起 A2A 节点 → 退出时清理 Caddy。把第 4 步三命令合成一个。
 */
async function cmdMerchantUp(args: ParsedArgs): Promise<number> {
  const profile = requireProfileOrDefault(args);
  if (profile.role !== "merchant") {
    process.stderr.write("kiwi merchant up 需要 merchant profile（role: merchant）\n");
    return EXIT.CONFIG;
  }
  loadMerchantCredentials(); // 加载 init 写入的 credentials.env（KIWI_MERCHANT_TOKEN）

  // ── 域名 / 端口 / Caddyfile（profile 兜底）──
  const domain =
    args.domain ??
    profile.merchant_public?.public_url ??
    extractPublicDomain(process.env.KIWI_A2A_PUBLIC_URL) ??
    "";
  if (domain === "") {
    process.stderr.write("需要公网域名——先 `kiwi merchant init` 填公网域名，或 --domain <域名>\n");
    return EXIT.CONFIG;
  }
  const port =
    args.port ??
    profile.merchant_public?.a2a_port ??
    (Number(process.env.KIWI_A2A_PORT ?? "") || 9000);
  const caddyfilePath = args.caddyfile ?? "Caddyfile.kiwi";

  // ── setup-public：检测 IP / DNS 检查 / 生成 Caddyfile（幂等）──
  try {
    await runMerchantSetupPublic({
      domain,
      port,
      caddyfilePath,
      merchantAgentId: profile.agent_id,
      profilePath: args.profile,
    });
  } catch (err) {
    if (err instanceof SetupPublicError) {
      process.stderr.write(`${err.message}\n`);
      return EXIT.CONFIG;
    }
    throw err;
  }
  process.stdout.write(
    `[merchant up] 域名 ${domain} · 端口 ${port} · Caddyfile ${caddyfilePath}\n`,
  );

  // ── 检查 Caddy 是否安装（fail-closed）──
  const caddyOk = spawnSync("caddy", ["version"], { stdio: "ignore" }).status === 0;
  if (!caddyOk) {
    process.stderr.write(
      "未检测到 Caddy（反代 + TLS）。请先安装：`brew install caddy`（或 https://caddyserver.com/download），然后重试。\n",
    );
    return EXIT.CONFIG;
  }

  // ── 起 Caddy 反代（子进程，日志透传）──
  const caddy = spawn("caddy", ["run", "--config", caddyfilePath], { stdio: "inherit" });

  // ── 起 A2A 节点（与 merchant start --no-chat 同一路径）──
  const catalog =
    args.catalog ??
    profile.merchant_public?.catalog_url ??
    process.env.KIWI_CATALOG_URL ??
    DEFAULT_CATALOG_URL;
  const merchantToken = process.env.KIWI_MERCHANT_TOKEN || "";
  const serveDataDir = resolveServeDataDir(args.dataDir, profile.agent_id, profile.merchant_runtime?.data_dir);
  let node: A2aNodeHandle | null = null;
  try {
    node = await startA2aNode({
      profile,
      catalog,
      preferredPort: port,
      dataDir: serveDataDir,
      ...(domain ? { publicBaseUrl: `https://${domain}` } : {}),
      ...(merchantToken ? { ownerToken: merchantToken } : {}),
      ownerTokenSecret: process.env.KIWI_CATALOG_OWNER_TOKEN_SECRET,
    });
  } catch (err) {
    // review 2-26：节点启动失败不能孤儿化已 spawn 的 Caddy（继续持有
    // 80/443 与 TLS）——先杀 Caddy 再抛。
    caddy.kill("SIGTERM");
    throw err;
  }
  process.stdout.write(
    `[merchant up] A2A server: ${node.agentCardUrl}（local ${node.url}）· catalog: ${node.catalogAgentId ?? "?"}\n`,
  );
  process.stdout.write("[merchant up] 已上线 — Ctrl+C to stop（会同时停掉 Caddy 与节点）\n");

  const shutdown = async (): Promise<void> => {
    await node?.stop().catch(() => undefined);
    node = null;
    caddy.kill(); // SIGTERM → Caddy 优雅退出
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise<never>(() => {});
  return EXIT.OK;
}

/**
 * `kiwi setup-hermes`（买家侧）——一键把 Kiwi 买家连接器接入 Hermes：
 * 配置 kiwi-buyer-mcp MCP server + 安装 kiwi-buyer skill。之后 Hermes 重启
 * 即可调用 13 个采购工具。等价于手动执行：
 *   hermes mcp add kiwi-buyer-mcp --command node --args <cli> mcp serve ...
 *   hermes skills install <SKILL.md URL>
 */
async function cmdSetupHermes(): Promise<number> {
  // 1. 检查 Hermes CLI
  const hermesOk = spawnSync("hermes", ["--version"], { stdio: "ignore" }).status === 0;
  if (!hermesOk) {
    process.stderr.write("未检测到 Hermes CLI（hermes）——请先安装 Hermes，再运行本命令。\n");
    return EXIT.CONFIG;
  }

  // 2. 本机 kiwi cli 路径（dist/cli.js）、principal、db 路径、skill 落盘路径
  const cliPath = fileURLToPath(import.meta.url);
  let username = "";
  try {
    username = userInfo().username;
  } catch {
    username = process.env.USER ?? "user";
  }
  const dbPath = path.join(homedir(), ".kiwi", "buyer.sqlite");
  const skillUrl =
    "https://raw.githubusercontent.com/harrylabsj/kiwi/main/skills/kiwi-buyer/SKILL.md";
  const bundledSkillPath = fileURLToPath(new URL("../skills/kiwi-buyer/SKILL.md", import.meta.url));
  const skillPath = path.join(homedir(), ".hermes", "skills", "kiwi-buyer", "SKILL.md");
  const configured: string[] = [];
  const already: string[] = [];

  // 3. MCP server：已存在则跳过，否则添加（避免 overwrite 交互提示）
  const mcpList = spawnSync("hermes", ["mcp", "list"], { encoding: "utf-8" });
  const mcpExists = (mcpList.stdout ?? "").includes("kiwi-buyer-mcp");
  if (mcpExists) {
    already.push("MCP server kiwi-buyer-mcp");
  } else {
    process.stdout.write("[setup-hermes] 配置 kiwi-buyer-mcp MCP server ...\n");
    const mcp = spawnSync(
      "hermes",
      [
        "mcp",
        "add",
        "kiwi-buyer-mcp",
        "--command",
        "node",
        "--args",
        cliPath,
        "mcp",
        "serve",
        "--db",
        dbPath,
        "--principal",
        `hermes:${username}`,
        "--agent",
        "buyer-agent:hermes",
      ],
      { stdio: "inherit" },
    );
    if (mcp.status !== 0) {
      process.stderr.write(`hermes mcp add 失败（退出码 ${mcp.status ?? "?"}）\n`);
      return EXIT.CONFIG;
    }
    configured.push("MCP server kiwi-buyer-mcp");
  }

  // 4. kiwi-buyer skill：优先使用 npm 包内置版本，避免依赖网络；否则从公共 URL 安装
  if (existsSync(skillPath)) {
    already.push("skill kiwi-buyer");
  } else {
    process.stdout.write("[setup-hermes] 安装 kiwi-buyer skill ...\n");
    if (existsSync(bundledSkillPath)) {
      process.stdout.write("[setup-hermes] 使用 npm 包内置 skill ...\n");
      try {
        mkdirSync(path.dirname(skillPath), { recursive: true, mode: 0o700 });
        copyFileSync(bundledSkillPath, skillPath);
        chmodSync(skillPath, 0o600);
      } catch (err) {
        process.stderr.write(
          `安装 kiwi-buyer skill 失败：${err instanceof Error ? err.message : String(err)}\n`,
        );
        return EXIT.CONFIG;
      }
    } else {
      const skill = spawnSync("hermes", ["skills", "install", skillUrl, "--yes"], {
        stdio: "inherit",
      });
      if (skill.status !== 0 || !existsSync(skillPath)) {
        // 兜底：直接 fetch SKILL.md 写入 ~/.hermes/skills/kiwi-buyer/（Hermes skills 为 local 存储）
        process.stdout.write("[setup-hermes] hermes skills install 不可用，改用直接写入 ...\n");
        try {
          const res = await fetch(skillUrl, { signal: AbortSignal.timeout(15000) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const content = await res.text();
          mkdirSync(path.dirname(skillPath), { recursive: true, mode: 0o700 });
          writeFileSync(skillPath, content, { mode: 0o600 });
        } catch (err) {
          process.stderr.write(
            `安装 kiwi-buyer skill 失败：${err instanceof Error ? err.message : String(err)}\n`,
          );
          return EXIT.CONFIG;
        }
      }
    }
    configured.push("skill kiwi-buyer");
  }

  // 5. 报告
  for (const item of already) process.stdout.write(`  ✓ ${item} 已配置，跳过\n`);
  for (const item of configured) process.stdout.write(`  ✓ ${item} 已配置\n`);
  process.stdout.write(
    "✓ Kiwi 已接入 Hermes。请重启 Hermes（或开新会话），然后直接说出采购需求（如「帮我买 200 个 USB-C 扩展坞，7 天内到」）。\n",
  );
  return EXIT.OK;
}

function notImplementedProduct(name: string, target: string): number {
  process.stderr.write(
    `${name} 尚未实现（产品层完成定义 ${target}，见 docs/kiwi-product-layer-refactor-rev1.1.md §19）。\n`,
  );
  return EXIT.CONFIG;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const hasHelp = argv.includes("--help") || argv.includes("-h");
  const firstArg = argv.find((a) => !a.startsWith("-"));
  // 产品层命令组帮助优先于全局帮助（`kiwi buyer --help` → buyer 帮助）
  if (hasHelp && firstArg === "weixin") {
    process.stdout.write(weixinUsage());
    return EXIT.OK;
  }
  if (hasHelp && (firstArg === "buyer" || firstArg === "merchant" || firstArg === "network")) {
    const help = productHelp(firstArg);
    if (help !== "") {
      process.stdout.write(help);
      return EXIT.OK;
    }
  }
  if (hasHelp) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }
  if (argv.includes("--version")) {
    process.stdout.write(`kiwi ${PRODUCT_VERSION}\n`);
    return EXIT.OK;
  }
  // `kiwi mcp serve <raw flags>`：MCP server 有自己的 flag 集（--db/--principal/
  // --agent/--session/--policy），不经过全局 parseArgs（会拒绝未知参数）。
  if (argv[0] === "mcp" && argv[1] === "serve") {
    return await runMcpServe(argv.slice(2));
  }
  if (argv[0] === "mcp" && argv[1] === "serve-aily") {
    const { runAilySearchServe } = await import("./mcp/aily-search.js");
    return await runAilySearchServe(argv.slice(2));
  }
  // `kiwi buyer-api serve`：同样走独立 flag 集（--port/--host/--marketplace-url 等）。
  if (argv[0] === "buyer-api" && argv[1] === "serve") {
    return await runHttpServe(argv.slice(2));
  }
  // `kiwi merchant gateway serve`：商家连接器远程入口，独立 flag 集
  // （--public-url / --catalog-url / --source / --tls-* 等，见 merchant-gateway/cli.ts）。
  if (argv[0] === "merchant" && argv[1] === "gateway") {
    return await runGatewayServe(argv.slice(2));
  }
  // `kiwi merchant owner <sub>`：A199 本地 owner 会话，独立 flag 集（不经全局 parseArgs）。
  if (argv[0] === "merchant" && argv[1] === "owner") {
    return await cmdMerchantOwner(argv.slice(2));
  }
  // `kiwi locks <sub>`：残留锁盘点/显式恢复（review P1-4/P1-8），独立 flag 集。
  if (argv[0] === "locks") {
    const { runLocksCommand } = await import("./runtime/locks-cli.js");
    return runLocksCommand({ argv: argv.slice(1) });
  }
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT.CONFIG;
  }
  const [cmd, sub] = args.command;
  try {
    // 裸 `kiwi`：直接进入 `kiwi>` 自由对话（默认 deepseek-v4-flash，模型可配置）。
    if (cmd === undefined) return await cmdChat(args);
    // 产品层命令树（product-strategy rev1.1 §10/§19；别名保留旧命令）
    if (cmd === "buyer") return await routeBuyer(sub, args);
    if (cmd === "merchant") return await routeMerchant(sub, args);
    if (cmd === "setup-hermes") return await cmdSetupHermes();
    if (cmd === "network") return await routeNetwork(sub);
    if (cmd === "demo") return await cmdDemo(args);
    if (cmd === "doctor") {
      // 无 --profile → 三组件聚合健康（D0）；有 → 既有 profile doctor
      return args.profile !== undefined ? await cmdDoctor(args) : await cmdProductDoctor();
    }
    if (cmd === "agent" && sub === "run") return await cmdAgentRun(args);
    if (cmd === "agent" && sub === "serve") return await cmdAgentServe(args); // 旧命令别名保留
    if (cmd === "tui") return await cmdTui(args);
    if (cmd === "chat") return await cmdChat(args);
    if (cmd === "weixin") {
      return await cmdWeixin({
        profile: args.profile,
        dataDir: args.dataDir,
        allow: args.weixinAllow,
        relogin: args.relogin,
        // 审查 P2-L：weixin 命令 A2A 节点默认关（headless 控制面收窄攻击面），
        // 仅 --a2a 显式开启（--no-a2a 仍可覆盖）。裸 kiwi/chat 命令的
        // A2A 默认开不受影响（各自按 noA2a 判断）。
        a2a: args.a2aExplicit && !args.noA2a,
        port: args.port,
        qrScale: args.qrScale,
        noQr: args.noQr,
        catalog: args.catalog,
      });
    }
    if (cmd === "init") {
      const result = await runInit({
        dir: requireDir(args),
        ...(args.shoppingCliSrc !== undefined ? { shoppingCliSrc: args.shoppingCliSrc } : {}),
        ...(args.fake ? { fake: true } : {}),
      });
      printJson(result);
      return EXIT.OK;
    }
    if (cmd === "up") {
      printJson(await runUp(requireDir(args)));
      return EXIT.OK;
    }
    if (cmd === "status") {
      const result = await runStatus(requireDir(args));
      printJson(result);
      return result.ok ? EXIT.OK : EXIT.TRANSIENT;
    }
    if (cmd === "logs") {
      const result = runLogs(requireDir(args), parseLogLines(args.lines));
      for (const line of result.lines) process.stdout.write(`${line}\n`);
      if (result.lines.length === 0) {
        process.stderr.write("no log lines (processes not started yet or logs empty)\n");
      }
      return EXIT.OK;
    }
    if (cmd === "mcp") {
      // `kiwi mcp serve` —— kiwi-buyer-mcp stdio server（战略 v2.5 §6.1）。
      if (sub === "serve") return await runMcpServe(args.command.slice(2));
      process.stderr.write(
        "usage: kiwi mcp serve [--db <file>] [--principal <id>] [--agent <id>] [--session <id>] [--policy <file>] [--catalog-url <url>] [--marketplace-url <url>] [--a2a-*]\n",
      );
      return EXIT.CONFIG;
    }
    if (cmd === "buyer-api") {
      // `kiwi buyer-api serve` —— Buyer Core 的 HTTP 包装（§6.3 单核心多包装）。
      if (sub === "serve") return await runHttpServe(args.command.slice(2));
      process.stderr.write(
        "usage: kiwi buyer-api serve [--db <file>] [--port <port>] [--host <host>] [--auth-token <token>] [--merchant-auth-token <token>] [--marketplace-url <url>] [--buyer-bootstrap-token <token>]\n",
      );
      return EXIT.CONFIG;
    }
    if (cmd === "metrics") {
      // v0.7.0 #21：从 buyer agent data dir 的 Ledger 事件计算 KTH 指标。
      const dir = requireDir(args);
      const { HandoffEventStore, computeHandoffMetrics } = await import("./handoff/index.js");
      const ledger = new HandoffEventStore({ dir });
      const byNegotiation = new Map<string, ReturnType<typeof ledger.events>>();
      for (const nid of ledger.listNegotiations()) byNegotiation.set(nid, ledger.events(nid));
      printJson(computeHandoffMetrics(byNegotiation));
      return EXIT.OK;
    }
    if (cmd === "catalog") {
      // `kiwi catalog serve` —— 前台启动独立 kiwi-catalog 服务（CURRENT-DOCS）。
      const sub = args.command[1] ?? "";
      if (sub === "serve") {
        const result = catalogServe({
          db: args.catalogDb,
          host: args.catalogHost,
          port: args.port,
        });
        if (!result.ok) {
          process.stderr.write(`${result.error ?? "kiwi-catalog 启动失败"}\n`);
          return EXIT.CONFIG;
        }
        return EXIT.OK;
      }
      process.stderr.write(
        "usage: kiwi catalog serve [--db <file>] [--host <host>] [--port <port>]\n",
      );
      return EXIT.CONFIG;
    }
    if (cmd === "down") {
      const result = await runDown(requireDir(args));
      printJson(result);
      const failed = result.results.some((r) => r.outcome === "unverified");
      return failed ? EXIT.TRANSIENT : EXIT.OK;
    }
    process.stderr.write(USAGE);
    return EXIT.CONFIG;
  } catch (err) {
    if (err instanceof ProfileError || err instanceof StackConfigError) {
      process.stderr.write(`${err.message}\n`);
      return EXIT.CONFIG;
    }
    if (err instanceof SupervisorError) {
      process.stderr.write(`${err.message}\n`);
      // 审查 K-L18：配置/环境类错误（kind=config）→ EXIT.CONFIG(2)；运行时/
      // 操作类（transient）→ EXIT.TRANSIENT(10)。此前一律 TRANSIENT，退出码
      // 语义混淆（脚本按退出码判断"配置错"会误判为"瞬时故障可重试"）。
      return err.kind === "config" ? EXIT.CONFIG : EXIT.TRANSIENT;
    }
    throw err;
  }
}

// Run only when executed as the CLI entrypoint (importable for tests).
// Robust against npm .bin symlinks: argv[1] is the symlink path while
// import.meta.url is the real file — compare both after realpath.
export function isInvokedAsScript(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined || argv1 === "") return false;
  const selfPath = fileURLToPath(import.meta.url);
  const argvPath = path.resolve(argv1);
  try {
    return realpathSync(selfPath) === realpathSync(argvPath);
  } catch {
    // Missing/deleted argv path (or self): fall back to unresolved compare.
    return selfPath === argvPath;
  }
}
if (isInvokedAsScript()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = EXIT.TRANSIENT;
    });
}
