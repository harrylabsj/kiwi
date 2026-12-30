#!/usr/bin/env node
/**
 * WorkBuddy 本机 stdio 适配器入口。
 *
 *   kiwi-workbuddy-adapter setup   本机受控页面绑定唯一实例 + OAuth PKCE
 *   kiwi-workbuddy-adapter serve   WorkBuddy stdio MCP（只读运营 + 只读对话）
 *   kiwi-workbuddy-adapter status  查看绑定状态（不含 token/sharecode）
 *   kiwi-workbuddy-adapter publish-excel --file FILE  本机读取指定工作簿，仅在店主授予独立权限后发布
 *   kiwi-workbuddy-adapter logout  清除本次 token（不撤旧授权时明确说明）
 *
 * 绑定/令牌/密钥只在本机数据目录；分享码只在 setup 表单输入并由加密 token
 * store 保存以支持续期，不进入模型、stdout 或日志。serve 只访问绑定文件里的
 * 固定实例，不接受工具参数指定 URL。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { preserveOwnerFailure, ownerFailureCode, withOpeningSigner, currentOwner, recheckOwner, OwnerError, withStoreOwner, type OwnerReader } from "./store-owner.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "../mcp/server.js";
import { BULK_SCOPES,bulkCeiling,bulkScope,PRICING_SCOPES,pricingCeiling,pricingScope } from "../auth/merchant-scopes.js";
import { STORE_NAME_REVIEW } from "../mcp/store-name-input.js";
import { runObservation } from "./observe.js";
import { runStoreNames } from "./store-names.js";
import { runPromotions } from "./promotions.js";
import { runBuyerTrial } from "./buyer-trial.js";
import { runStaffRehearsal } from "./staff-check.js";
import {runPublicInquiry} from "./public-inquiry.js";
import {runReception} from "./reception.js";
import { EndpointUnverified,readStoreEndpoint,verifySavedEndpoint,type StoreEndpoint } from "./recovery-proof.js";
import {explicitDenial,openLocalPage,openingDecisionPage,ownerOutcome} from "./owner-browser.js";
import {catalogFinding,findStore} from "./find-store.js";
import {createRecoveryFlow,RecoveryError} from "./recovery.js";
import { runChannels } from "./channels.js";
import {OpeningRuntimeMismatch,checkOpeningOwner,waitForActivation,readOpeningPipe,readRecoveryPipe,readOpeningStatus,OPENING_SCOPES,type OpeningLink} from "./opening-link.js";
import { runInventory } from "./inventory.js";
import { runPrivateFloor } from "./private-floor.js";
import { runPlanBatch } from "./plan-batch.js";
import {runManagement} from "./manage-activity.js";
import {runOrder} from "./order.js";
import {runApproval} from "./approval.js";
import {runQuoteReview} from "./quote-review.js";
import {runQuestions} from "./questions.js";
import {runAutoQuote} from "./auto-quote.js";
import {runQuoteTerms} from "./quote-terms.js";
import { runBulkCommand } from "./bulk-command.js";
import { runPricingCommand } from "./pricing-command.js";
import { RECORD_TOOL, parseActivity, InvalidRecord } from "../mcp/store-record-input.js";
import { ACTIVITY_TOOL, activitySchema, sections } from "../mcp/store-activity-schema.js";
import { runListingCommand,runProductCommand,readCommandInput } from "./product-command.js";
import { verifyMigration } from "./verify-migration.js";
import { reviewPublications } from "./publication-review.js";
import { openingId, parseNewStoreRequest } from "../cloud/opening-request.js";
import {checkChatProduct,publishChatProduct} from "./chat-product.js";
import {runSavedProducts} from "./saved-products.js";
import {recentWorkbook} from "./recent-workbook.js";
import {workbookForm,workbookSchema,workbookTool} from "./workbook-form.js";
import { openingExcel } from "./opening-excel.js";
import { checkProductJson } from "./product-json.js";
import { checkSelectedWorkbook,inspectOpeningWorkbook,publishSelectedWorkbook,lookupExcelReceipt } from "./publish-excel.js";
import type { KiwiToolDefinition, McpCallToolResult } from "../mcp/types.js";
import {
  createFixedInstanceBinding,
  type FixedInstanceBinding,
} from "./binding.js";
import {
  createAuthorizationRequest,
  discoverOAuth,
  exchangeAdapterCode,
  refreshAdapterToken,
  registerAdapterClient,
  revokeAdapterToken,
  type AdapterOAuthMetadata,
  type AdapterAuthorizationRequest,
  RenewalRequired,
} from "./oauth.js";
import { withAdapterStateLock } from "./write-lock.js";
import { FixedInstanceMcpClient, InstanceAuthorizationError } from "./mcp-client.js";
import { readSessionWeek, ReportAccessDenied } from "./session-week.js";
import { TokenBoundClientCache } from "./client-cache.js";
import { AdapterTokenStore, type StoredAdapterToken } from "./token-store.js";

const DEFAULT_DATA_DIR = path.join(homedir(), ".kiwi", "workbuddy-adapter");
const BODY_LIMIT = 16 * 1024;
const SERVER_VERSION = "0.2.68";

interface StoredBinding {
  openingId?:string;
  excelSelection?:string;
  version: 1;
  instanceUrl: string;
  issuer: string;
  mcpUrl: string;
  metadata: AdapterOAuthMetadata;
  clientId: string;
  redirectUri: string;
  createdAt: string;
}

interface AdapterPaths {
  dir: string;
  binding: string;
  token: string;
  key: string;
}

function pathsFor(dir: string): AdapterPaths {
  return {
    dir,
    binding: path.join(dir, "binding.json"),
    token: path.join(dir, "token.enc"),
    key: path.join(dir, "adapter-key"),
  };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function atomicJson(file: string, value: unknown): void {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    // chmod before rename; after a successful rename we must not throw and
    // leave the caller believing the commit failed.
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function loadOrCreateSecret(file: string): string {
  ensureDir(path.dirname(file));
  const read = (): string => {
    const value = readFileSync(file, "utf8").trim();
    if (value.length < 32) throw new Error("本机密钥文件损坏");
    return value;
  };
  if (existsSync(file)) return read();
  const secret = randomBytes(32).toString("base64url");
  try {
    // Exclusive create: concurrent status/setup/serve must not overwrite a key
    // another process just generated (that would orphan the encrypted token).
    writeFileSync(file, `${secret}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(file, 0o600);
    return secret;
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return read();
    throw error;
  }
}

function loadBinding(paths: AdapterPaths): StoredBinding | undefined {
  if (!existsSync(paths.binding)) return undefined;
  const value = JSON.parse(readFileSync(paths.binding, "utf8")) as StoredBinding;
  const owner = currentOwner();
  if (owner && (value.instanceUrl !== owner.origin + "/mcp" || value.mcpUrl !== value.instanceUrl ||
      value.issuer !== owner.origin)) throw new OwnerError();
  if (value.version !== 1) throw new Error("绑定文件版本不支持");
  if(value.openingId!==undefined&&(typeof value.openingId!=="string"||!/^(?:install|bound)_[a-f0-9]{64}$/.test(value.openingId)))
    throw Error("Invalid installed store");
  return value;
}

function saveBinding(paths: AdapterPaths, binding: StoredBinding): void {
  ensureDir(paths.dir);
  atomicJson(paths.binding, binding);
}

/** 不含 token/sharecode 的绑定版本指纹，用于跨进程提交前复核。 */
function bindingSignature(binding: StoredBinding | undefined): string {
  if (binding === undefined) return "";
  return createHash("sha256")
    .update(
      [
        binding.instanceUrl,
        binding.issuer,
        binding.clientId,
        binding.openingId ?? "",
        binding.excelSelection ?? "",
        Array.isArray(binding.metadata?.scopes_supported)
          ? binding.metadata.scopes_supported.join(" ")
          : "",
      ].join("\u0000"),
    )
    .digest("hex");
}

function storeFor(paths: AdapterPaths, binding: FixedInstanceBinding): AdapterTokenStore {
  return new AdapterTokenStore({
    file: paths.token,
    binding,
    secret: loadOrCreateSecret(paths.key),
  });
}

function jsonResult(value: Record<string, unknown>, isError = false): McpCallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

function failure(error?:unknown): McpCallToolResult {
  const code=ownerFailureCode(error);
  if(code)return jsonResult({status:"blocked",code},true);
  return {
    content: [{ type: "text", text: "商家实例操作失败（已收敛；请检查绑定、授权或网络）" }],
    isError: true,
  };
}

function tool(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
  handle: (args: Record<string, unknown>) => Promise<McpCallToolResult>,
): KiwiToolDefinition {
  return { name, description, inputSchema, handle:guardedTool(handle) };
}

function guardedTool(handle:(args:Record<string,unknown>)=>Promise<McpCallToolResult>) {
  return AsyncLocalStorage.bind(async (args:Record<string,unknown>)=>{
    try {
      await recheckOwner();
      const result=await handle(args);
      await recheckOwner();
      return result;
    } catch (error) { return failure(error); }
  });
}

function parseArgs(argv: string[]): { command: string; dataDir: string } {
  const command = argv[0] ?? "serve";
  let dataDir = process.env.KIWI_WORKBUDDY_ADAPTER_DIR ?? DEFAULT_DATA_DIR;
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--data-dir" && argv[i + 1] !== undefined) {
      dataDir = argv[i + 1] as string;
      i += 1;
    }
  }
  return { command, dataDir };
}

// New installations can learn this material only inside a private, owner-checked
// launch. An arbitrary store command must never replace a previously pinned key.
async function installedEndpoint(status: Record<string,unknown>, installation: string, origin: string) {
  if (status.runtime_identity === undefined) return;
  if (status.opening_id!==installation || !installation.startsWith("install_") ||
      status.entry_source!=="new_store" || status.entry_mode!=="conversation" ||
      !status.runtime_identity || typeof status.runtime_identity!=="object") throw new EndpointUnverified();
  const pin=readStoreEndpoint({...status.runtime_identity, installation, reference:status.binding_ref, origin});
  await verifySavedEndpoint(pin,installation,origin);
  return pin;
}

class BoundInstance {
  private readonly cache = new TokenBoundClientCache<FixedInstanceMcpClient>();
  private clientInFlight:
    | { token: string; promise: Promise<FixedInstanceMcpClient> }
    | undefined;
  private tokenInFlight: Promise<StoredAdapterToken> | undefined;
  constructor(
    private readonly paths: AdapterPaths,
    private readonly binding: StoredBinding,
    private readonly privateOpening=false,
    justVerified?: { endpoint: StoreEndpoint; at: number },
    private readonly expectedRuntime?: string,
    private readonly expectedArtifact?: string,
  ) {
    if(justVerified && justVerified.endpoint.installation===binding.openingId && justVerified.endpoint.origin===binding.issuer)
      this.lastProof={key:JSON.stringify(justVerified.endpoint),at:justVerified.at};
  }

  // A new CLI command never inherits a previous network check. Bound repeated
  // checks within one call, including long-lived stdio sessions.
  private lastProof?: { key: string; at: number };
  private async checkEndpoint(token:StoredAdapterToken, force=false){
    if(!token.endpoint)return;
    const key=JSON.stringify(token.endpoint);
    const last=this.lastProof;
    const elapsed=last?Date.now()-last.at:Infinity;
    if(!force && last?.key===key && elapsed>=0 && elapsed<10_000)return;
    this.lastProof=undefined;
    await verifySavedEndpoint(token.endpoint,this.binding.openingId,this.binding.issuer);
    this.lastProof={key,at:Date.now()};
  }
  async verifyExcelDestination(){
    try {
      const token=await this.ensureToken();
      if(token.endpoint)await this.checkEndpoint(token,true);
      const fixed=createFixedInstanceBinding({instanceUrl:this.binding.instanceUrl,issuer:this.binding.issuer});
      if(bindingSignature(loadBinding(this.paths))!==bindingSignature(this.binding) ||
         storeFor(this.paths,fixed).load()?.access_token!==token.access_token)return false;
      return true;
    } catch (error) {preserveOwnerFailure(error);return false;}
  }

  async ensureToken(): Promise<StoredAdapterToken> {
    await recheckOwner(this.binding.issuer);
    if (this.tokenInFlight !== undefined) return this.tokenInFlight;
    const run = this.doEnsureToken();
    this.tokenInFlight = run;
    try {
      return await run;
    } finally {
      if (this.tokenInFlight === run) this.tokenInFlight = undefined;
    }
  }

  private validateStoredToken(token: StoredAdapterToken): void {
    if (
      !token.scope.includes("merchant:read") ||
      token.scope.filter(s=>BULK_SCOPES.includes(s)).length>1 ||
      token.scope.filter(s=>PRICING_SCOPES.includes(s)).length>1 ||
      token.scope.some((scope) => bulkCeiling([scope])===undefined && pricingCeiling([scope])===undefined && scope !== "merchant:read" && scope !== "merchant:owner" && scope !== "merchant:excel-publish" && scope !== "merchant:activity-read" && scope !== "merchant:activity-record" && scope !== "merchant:activity-manage" && scope !== "merchant:product-renewal" && scope !== "merchant:product-edit" && scope !== "merchant:listing-manage" && scope !== "merchant:legacy-counter-review" && scope !== "merchant:counter-review" && scope !== "merchant:channels-read" && scope !== "merchant:display-name" && scope !== "merchant:promotion-prepare" && scope !== "merchant:trial-inquiry" && scope !== "merchant:public-inquiry-control" && scope !== "merchant:reception-control" && scope !== "merchant:auto-quote-control" && scope !== "merchant:quote-terms" && scope !== "merchant:questions-read" && scope !== "merchant:questions-manage")
    ) {
      throw new Error("stored token has unsupported scope");
    }
  }

  private async doEnsureToken(): Promise<StoredAdapterToken> {
    return withAdapterStateLock(this.paths.dir, async () => {
      // 锁内读最新 binding/token；运行中的 serve 不得在 setup 重绑定后继续使用旧实例。
      const currentBinding = loadBinding(this.paths);
      if (
        currentBinding === undefined ||
        currentBinding.openingId !== this.binding.openingId ||
        currentBinding.instanceUrl !== this.binding.instanceUrl ||
        currentBinding.issuer !== this.binding.issuer ||
        currentBinding.clientId !== this.binding.clientId
      ) {
        throw new Error("instance binding changed");
      }
      const fixed = createFixedInstanceBinding({
        instanceUrl: this.binding.instanceUrl,
        issuer: this.binding.issuer,
      });
      const store = storeFor(this.paths, fixed);
      const current = store.load();
      if (current === undefined) throw new Error("adapter token missing");
      this.validateStoredToken(current);
      await this.checkEndpoint(current);
      if (current.endpoint && (bindingSignature(loadBinding(this.paths))!==bindingSignature(this.binding) ||
          store.load()?.access_token!==current.access_token)) throw new EndpointUnverified();
      if (!store.isExpired(current)) return current;
      if (current.refresh_token === undefined) {
        throw new RenewalRequired("access token 已过期且无 refresh token，需要重新授权");
      }

      // 锁覆盖“读取/判断过期/一次有界网络刷新/保存”：其他 serve 不会重复
      // 使用 rotating refresh token；setup/logout 会等待本次提交或超时 fail-closed。
      const refreshed = await refreshAdapterToken({
        binding: fixed,
        metadata: this.binding.metadata,
        shareCode: current.share_code ?? "",
        clientId: this.binding.clientId,
        refreshToken: current.refresh_token,
        scopes: current.scope,
      });

      // 防御性复核：即使有绕过锁的外部写入，也不能用旧 refresh 结果覆盖新绑定/token。
      const afterBinding = loadBinding(this.paths);
      if (
        afterBinding === undefined ||
        afterBinding.openingId !== this.binding.openingId ||
        afterBinding.instanceUrl !== this.binding.instanceUrl ||
        afterBinding.issuer !== this.binding.issuer ||
        afterBinding.clientId !== this.binding.clientId
      ) {
        throw new Error("instance binding changed");
      }
      const latest = store.load();
      if (latest === undefined) throw new Error("adapter token missing");
      if (latest.access_token !== current.access_token) {
        this.validateStoredToken(latest);
        if (!store.isExpired(latest)) return latest;
        throw new Error("token changed concurrently; retry");
      }
      if (!store.isExpired(latest)) return latest;
      const merged: StoredAdapterToken = {
        ...refreshed,
        ...(current.endpoint ? { endpoint: current.endpoint } : {}),
        ...(current.share_code !== undefined ? { share_code: current.share_code } : {}),
      };
      this.validateStoredToken(merged);
      await recheckOwner(fixed.instanceOrigin);
      store.save(merged);
      return merged;
    });
  }

  // A new instance per CLI invocation. Reuse the verified response only for the
  // same client during that command, not across a token refresh.
  private readonly observedRefs = new WeakMap<object,string>();
  verifiedReference(client:object){ return this.observedRefs.get(client); }
  private readonly snapshots=new WeakMap<FixedInstanceMcpClient,Awaited<ReturnType<typeof readOpeningStatus>>>();
  async storeSnapshot(){
    const client=await this.clientFor();
    return this.snapshots.get(client)??await readOpeningStatus(client,this.binding.openingId);
  }
  private workbookHistory(kind:"excel"|"product"|"saved"="excel"){
    const {binding,paths}=this;
    return recentWorkbook({dir:paths.dir,installation:binding.openingId??"",issuer:binding.issuer,
      current:()=>existsSync(paths.token)&&bindingSignature(loadBinding(paths))===bindingSignature(binding),
      write:atomicJson,secret:()=>loadOrCreateSecret(paths.key)},kind);
  }
  async rememberExcel(query:import("./publish-excel.js").BatchLookup, signal?:AbortSignal, checkFile?:()=>void){
    if(this.binding.openingId)await this.workbookHistory().rememberExcel(query,signal,checkFile);
    else checkFile?.();
  }
  savedHistory(){return this.workbookHistory("saved");}
  async rememberProduct(query:import("./publish-excel.js").BatchLookup,sku:string){
    await this.workbookHistory("product").remember(query,undefined,sku);
  }
  async lastProduct(visibility:boolean){return this.workbookHistory("product").lookup(this,visibility);}
  async retryProduct(request:Record<string,unknown>){
    if(Object.keys(request).sort().join()!=="operation,retry_ref")return {status:"invalid",code:"INVALID_RETRY"};
    return this.workbookHistory("product").retry(this,{...request,rows:[1]});
  }
  async retryExcel(request:Record<string,unknown>){return this.workbookHistory().retry(this,request);}
  async lastExcel(visibility=false){return this.workbookHistory().lookup(this,visibility);}
  async checkExcelOpening(){
    if(!this.binding.openingId)return;
    const snapshot=await this.storeSnapshot();
    if(snapshot.status!=="ready_for_excel")return snapshot.code??"CHECK_ORIGINAL_STORE";
  }

  async clientFor(): Promise<FixedInstanceMcpClient> {
    // 先检查/续期 token，再决定是否复用正在创建的 client；并发刷新共享一次。
    const token = await this.ensureToken();
    const existing = this.clientInFlight;
    if (existing !== undefined && existing.token === token.access_token) {
      return existing.promise;
    }
    const entry = {
      token: token.access_token,
      promise: this.cache.get(token, async (current) => {
        const fixed = createFixedInstanceBinding({
          instanceUrl: this.binding.instanceUrl,
          issuer: this.binding.issuer,
        });
        const client = new FixedInstanceMcpClient({
          binding: fixed,
          accessToken: current.access_token,
          shareCode: current.share_code ?? "",
        });
        await client.initialize();
        const installation=this.binding.openingId;
        if(installation)this.snapshots.set(client,await readOpeningStatus(client,installation,undefined,async status=>{
          if(typeof status.binding_ref==="string")this.observedRefs.set(client,status.binding_ref);
          if(current.endpoint){
            if(status.binding_ref!==current.endpoint.reference)throw new EndpointUnverified();
            return;
          }
          if(!this.privateOpening)return;
          const endpoint=await installedEndpoint(status,installation,fixed.instanceOrigin);
          if(!endpoint)return;
          await withAdapterStateLock(this.paths.dir,()=>{
            const store=storeFor(this.paths,fixed);
            const latest=store.load();
            if(bindingSignature(loadBinding(this.paths))!==bindingSignature(this.binding) ||
                latest?.access_token!==current.access_token || latest.endpoint)throw new EndpointUnverified();
            store.save({...latest,endpoint});
          });
        },this.expectedRuntime,this.expectedArtifact));
        return client;
      }),
    };
    this.clientInFlight = entry;
    try {
      return await entry.promise;
    } finally {
      if (this.clientInFlight === entry) this.clientInFlight = undefined;
    }
  }

  async call(name: string, args: Record<string, unknown>): Promise<McpCallToolResult> {
    try {
      const client = await this.clientFor();
      const result = await client.callTool(name, args);
      return {
        content: [
          { type: "text", text: result.text || JSON.stringify(result.structuredContent ?? {}) },
        ],
        ...(result.isError ? { isError: true as const } : {}),
      };
    } catch (error) {
      // 不在不确定是否已执行时重试；只读工具也避免重复对话 turn。
      this.cache.clear();
      return failure(error);
    }
  }
}

async function insightsWeek(dataDir: string, refresh: boolean): Promise<number> {
  const paths = pathsFor(dataDir);
  const reportTool = "kiwi_merchant_get_operations_report";
  try {
    const stored = loadBinding(paths);
    if (!stored || !existsSync(paths.token)) throw new ReportAccessDenied();
    const fixed = createFixedInstanceBinding({ instanceUrl: stored.instanceUrl, issuer: stored.issuer });
    const bound = new BoundInstance(paths, stored);
    const currentToken = async () => {
      try { return await bound.ensureToken(); }
      catch (error) { preserveOwnerFailure(error); throw new ReportAccessDenied(); }
    };
    const generation = (token: StoredAdapterToken) => JSON.stringify([
      fixed.mcpUrl, fixed.issuer, stored.clientId, stored.createdAt, token.access_token,
      [...token.scope].sort(), token.share_code ?? "",
    ]);
    const token = await currentToken();
    const authorizedAs = generation(token);
    const credentialKey = createHmac("sha256", loadOrCreateSecret(paths.key))
      .update("kiwi-workbuddy/weekly-report/v1").update(authorizedAs).digest();
    // The same fixed OAuth credential supplies both the authorization check
    // and the report. No credential, share code or alternate URL is accepted
    // from the skill, its shell arguments or the WorkBuddy conversation.
    const client = new FixedInstanceMcpClient({ binding: fixed, accessToken: token.access_token, shareCode: token.share_code ?? "" });
    await client.initialize();
    const result = await readSessionWeek({
      dataDir, credentialKey, source: fixed.instanceOrigin, refresh,
      sessionId: process.env.CODEBUDDY_SESSION_ID,
      async verifyLocalAccess() {
        const current = await currentToken();
        const latest = loadBinding(paths);
        if (!latest || latest.createdAt !== stored.createdAt || latest.clientId !== stored.clientId ||
            latest.instanceUrl !== stored.instanceUrl || latest.issuer !== stored.issuer ||
            generation(current) !== authorizedAs) throw new ReportAccessDenied();
      },
      async verifyRemoteAccess() {
        try { return (await client.listTools()).some(tool => tool.name === reportTool); }
        catch (error) {
          if (error instanceof InstanceAuthorizationError) throw error;
          // A server without a usable scoped listing gets an ordinary authorized
          // tools/call. A transport/list error cannot authorize cached output.
          return false;
        }
      },
      async fetchReport() {
        const answer = await client.callTool(reportTool, { period: "week" });
        if (answer.isError) {
          const remoteError = answer.structuredContent?.error as { code?: string } | undefined;
          if (remoteError?.code === "UNAUTHORIZED") throw new ReportAccessDenied();
          throw new Error("Report unavailable");
        }
        const payload: unknown = answer.structuredContent ?? JSON.parse(answer.text);
        if (!payload || typeof payload !== "object" || !("report" in payload)) throw new Error("Malformed report");
        return payload.report;
      },
    });
    process.stdout.write(JSON.stringify(result) + "\n");
    return 0;
  } catch (error) {
    preserveOwnerFailure(error);
    const denied = error instanceof ReportAccessDenied || error instanceof InstanceAuthorizationError;
    process.stdout.write(JSON.stringify({ status: denied ? "authorization_required" : "unavailable" }) + "\n");
    return 2;
  }
}

export function parseListNegotiationArgs(
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const allowed = new Set(["cursor", "status", "limit"]);
  if (Object.keys(args).some((key) => !allowed.has(key))) return undefined;
  const parsed: Record<string, unknown> = {};
  if (args.cursor !== undefined) {
    if (typeof args.cursor !== "string" || !/^\d+$/.test(args.cursor)) return undefined;
    parsed.cursor = args.cursor;
  }
  if (args.status !== undefined) {
    if (args.status !== "active" && args.status !== "agreement" && args.status !== "all") {
      return undefined;
    }
    parsed.status = args.status;
  }
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isSafeInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > 100
    ) {
      return undefined;
    }
    parsed.limit = args.limit;
  }
  return parsed;
}

async function recordActivity(bound:BoundInstance): Promise<Record<string,unknown>> {
  if(process.stdin.isTTY) return {status:"invalid",code:"JSON_STDIN_REQUIRED"};
  let dispatched=false;
  try {
    const args=await readCommandInput();
    if(!args) return {status:"invalid",code:"INVALID_INPUT"};
    const input=parseActivity(args);
    const {scope}=await bound.ensureToken();
    if (!scope.includes("merchant:activity-record")) {
      return {status:"blocked",code:"RECORD_AUTHORIZATION_REQUIRED"};
    }
    const client=await bound.clientFor();
    if (!(await client.listTools()).some(tool=>tool.name===RECORD_TOOL)) {
      return {status:"blocked",code:"RECORD_NOT_AVAILABLE"};
    }
    dispatched=true;
    const response=await client.callTool(RECORD_TOOL,args);
    const body=response.structuredContent;
    if(!response.isError && body?.status==="recorded" && body.action===input.action &&
        typeof body.replay==="boolean" && typeof body.record_id==="string" &&
        (input.action==="followup"?/^fu_[a-f0-9-]{36}$/:/^ord_[a-f0-9-]{36}$/).test(body.record_id)) {
      const receipt={status:"recorded",action:input.action,replay:body.replay,record_id:body.record_id};
      if(input.action!=="manual_order"||!scope.includes("merchant:activity-read"))return receipt;
      const check=await runOrder(bound,{order_no:input.order_no,evidence_source:"manual_report"});
      if(check.status==="found"&&check.submission_verified===true&&
         (check.item as Record<string,unknown>).record_id===body.record_id)
        return {...receipt,readback:"verified"};
      return {status:"unknown",code:"CHECK_ORIGINAL_RECORD"};
    }
    if(body?.status==="blocked" && typeof body.code==="string" && /^[A-Z_]{1,64}$/.test(body.code)){
      return {status:"blocked",code:body.code};
    }
  } catch(error){
    if (!dispatched) preserveOwnerFailure(error);
    if (!dispatched && error instanceof InvalidRecord) return {status:"invalid",code:error.message};
    if (!dispatched) return {status:"blocked",code:"CHECK_INPUT_OR_AUTHORIZATION"};
  }
  return {status:"unknown",code:"CHECK_ORIGINAL_RECORD"};
}

async function storeActivity(bound: BoundInstance,args: Record<string, unknown>) {
  if (Object.keys(args).some(key=>!Object.hasOwn(activitySchema.properties,key)) ||
      !sections.some(section=>section===args.section) ||
      (args.cursor!==undefined && (typeof args.cursor!=="string" || !/^(0|[1-9][0-9]{0,8})$/.test(args.cursor))) ||
      (args.limit!==undefined && (typeof args.limit!=="number" || !Number.isInteger(args.limit) || args.limit<1 || args.limit>20))) {
    return jsonResult({status:"invalid",code:"INVALID_ACTIVITY_QUERY"},true);
  }
  try {
    if (!(await bound.ensureToken()).scope.includes("merchant:activity-read")) {
      return jsonResult({status:"blocked",code:"ACTIVITY_AUTHORIZATION_REQUIRED"},true);
    }
    const client=await bound.clientFor();
    const response=await client.callTool(ACTIVITY_TOOL,args);
    const result=response.structuredContent;
    if (response.isError || result?.source!=="store-operations" || result.section!==args.section ||
        !Array.isArray(result.items) || typeof result.total!=="number") return failure();
    return jsonResult(result);
  } catch (error) {
    return error instanceof EndpointUnverified
      ? jsonResult({status:"blocked",code:"ORIGINAL_ENDPOINT_UNVERIFIED"},true) : failure(error);
  }
}

// Separate opt-in connector. The read-only server never acquires a file
// interface. Only the host's elicitation response can supply a local path.
async function serveExcel(dataDir:string):Promise<number>{
  const paths=pathsFor(dataDir);
  const server:McpServer=new McpServer({
    serverInfo:{name:"kiwi-merchant-excel",version:SERVER_VERSION},
    cancellableForms:true,
    tools:[{
      name:workbookTool,
      get description(){
        return server.supportsForm?
          "在本机表单指定一份 Excel 或 CSV。check 只检查，publish_new 仅新增，update_existing 按明确要求按 SKU 更新。last_receipt 不读文件，只核对本机上次请求。":
          "只核对本机上次表格上架回执。要检查或发布商品，请由 kiwi-store 技能处理商家本次指定的 .xlsx 或 .csv 文件。";
      },
      get inputSchema(){
        return server.supportsForm?workbookSchema:{...workbookSchema,properties:{action:{type:"string",enum:["last_receipt"]}}};
      },
      handle:guardedTool(async args=>{
      if(!server.supportsForm&&args.action!=="last_receipt")
        return jsonResult({status:"blocked",code:"FORM_UNAVAILABLE"});

      const result=await workbookForm(args,{
        signal:server.requestSignal,
        requestText:(message,title,limit)=>server.requestText(message,title,limit),
        connect:()=>{
          const stored=loadBinding(paths);
          if(!stored?.openingId)return;
          const fixed=createFixedInstanceBinding({instanceUrl:stored.instanceUrl,issuer:stored.issuer});
          const store=new BoundInstance(paths,stored);
          return {origin:fixed.instanceOrigin,store,last:()=>store.lastExcel()};
        }
      });
      return jsonResult(result);
    })}],
  });
  await server.serve();
  return 0;
}
async function serve(dataDir: string): Promise<number> {
  const paths = pathsFor(dataDir);
  const stored = loadBinding(paths);
  if (stored === undefined) {
    process.stderr.write("未绑定实例：请先运行 kiwi-workbuddy-adapter setup\n");
    return 2;
  }
  const fixed = createFixedInstanceBinding({
    instanceUrl: stored.instanceUrl,
    issuer: stored.issuer,
  });
  const store = storeFor(paths, fixed);
  if (store.load() === undefined) {
    process.stderr.write("未授权：请先运行 kiwi-workbuddy-adapter setup\n");
    return 2;
  }
  const bound = new BoundInstance(paths, stored);
  const readStore = async (name: string, args: Record<string, unknown>) => {
    try {
      const client = await bound.clientFor();
      const result = await client.callTool(name, args);
      // Old runtimes can silently report an empty merchant_client catalogue.
      if (result.isError || result.structuredContent?.source !== "file-product-table") {
        return jsonResult({ status: "unverified", message: "无法核实本店商品源，请检查实例版本、授权和商品编号。不能据此判断为空店。" }, true);
      }
      return jsonResult(result.structuredContent);
    } catch (error) {
      return failure(error);
    }
  };
  const tools: KiwiToolDefinition[] = [
    tool(ACTIVITY_TOOL,"只读本店待审批、经营计划、销售机会、跟进和订单状态。",activitySchema,
      (args)=>storeActivity(bound,args)),
    tool(
      "kiwi_merchant_store_status",
      "核对本店营业、名片、商品、名额、待审批及发布授权。缺少回执时不能宣称已上线。",
      { type: "object", properties: {}, additionalProperties: false },
      (args) => readStore("kiwi_merchant_store_status",args),
    ),
    tool(
      "kiwi_merchant_list_products",
      "读取本店接待使用的文件商品表，按页返回。库存未知保持为空。",
      { type: "object", properties: {
        title: {type:"string",maxLength:120},
        expires_within_days:{type:"integer",minimum:0},
        cursor: { type: "string", pattern: "^[0-9]+$" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      }, additionalProperties: false },
      async(args)=>{
        if(!Object.hasOwn(args,"expires_within_days"))return readStore("kiwi_merchant_list_products",args);
        const result=await runProductCommand(bound,"product",args);
        return jsonResult(result,result.status!=="succeeded");
      },
    ),
    ...["kiwi_merchant_get_product", "kiwi_merchant_get_inventory"].map(name => tool(
      name, name.endsWith("_inventory") ? "按 SKU 核对本店库存和读取时间。" : "按 SKU 查看本店商品和计价单位。",
      { type: "object", properties: { sku: { type: "string" } }, required: ["sku"], additionalProperties: false },
      (args) => readStore(name, args),
    )),
    tool(
      "kiwi_merchant_connection_status",
      "读取本机绑定的固定商家实例与授权状态（不含 token/sharecode）。",
      { type: "object", properties: {}, additionalProperties: false },
      async () => {
        try {
          const token = await bound.ensureToken();
          return jsonResult({
            bound: true,
            instance: fixed.instanceOrigin,
            mcp_url: fixed.mcpUrl,
            scope: token.scope,
            expires_at: token.expires_at,
          });
        } catch (error) {
          return failure(error);
        }
      },
    ),
    tool(
      "kiwi_merchant_get_operations_report",
      "读取本商家实例运营报告（只读；固定绑定实例）。",
      {
        type: "object",
        properties: {
          period: { type: "string", enum: ["day", "week", "month"] },
        },
        additionalProperties: false,
      },
      (args) => bound.call("kiwi_merchant_get_operations_report", args),
    ),
    tool(
      "kiwi_merchant_list_a2a_negotiations",
      "列出本商家实例 A2A 磋商（只读；支持 cursor/status/limit）。",
      {
        type: "object",
        properties: {
          cursor: { type: "string", pattern: "^\\d+$" },
          status: { type: "string", enum: ["active", "agreement", "all"] },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
      (args) => {
        const parsed = parseListNegotiationArgs(args);
        if (parsed === undefined) {
          return Promise.resolve({
            content: [{ type: "text" as const, text: "参数无效：cursor/status/limit" }],
            isError: true as const,
          });
        }
        return bound.call("kiwi_merchant_list_a2a_negotiations", parsed);
      },
    ),
    tool(
      "kiwi_merchant_get_a2a_negotiation",
      "按 negotiation_id 读取本商家实例磋商详情（只读）。",
      {
        type: "object",
        properties: { negotiation_id: { type: "string" } },
        required: ["negotiation_id"],
        additionalProperties: false,
      },
      (args) => bound.call("kiwi_merchant_get_a2a_negotiation", args),
    ),
    tool(
      "kiwi_merchant_chat",
      "与本商家实例同一个云端 Kiwi 智能体只读多轮对话；返回 conversation_id。",
      {
        type: "object",
        properties: {
          message: { type: "string" },
          conversation_id: { type: "string" },
        },
        required: ["message"],
        additionalProperties: false,
      },
      (args) => bound.call("kiwi_merchant_chat", args),
    ),
  ];
  const server = new McpServer({
    tools,
    serverInfo: { name: "kiwi-workbuddy-adapter", version: SERVER_VERSION },
  });
  await server.serve();
  return 0;
}

function readBody(request: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("body_too_large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function html(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.6}code{background:#eef3ee;padding:2px 5px;border-radius:4px}.err{color:#b3261e}input{width:100%;padding:10px;margin:6px 0;border:1px solid #ccd}button{padding:9px 18px;border:0;border-radius:999px;background:#1b5e20;color:#fff}</style></head><body>${body}</body></html>`;
}

interface ScopeExtension {
  original:StoredBinding;
  token:StoredAdapterToken;
  scopes:string[];
}

type ExistingWorkbook=Readonly<{file:string; worksheet?:string; digest:string; update:boolean}>;
class OpeningContextChanged extends Error {}
class LocalCallbackUnavailable extends Error {}
export async function startSetupServer(
  dataDir: string,
  opening?:OpeningLink,
  extension?:ScopeExtension,
  recovery?:ReturnType<typeof createRecoveryFlow>,
  workbook?:ExistingWorkbook,
): Promise<{ origin: string; close: () => Promise<void>; entryVisited?:()=>boolean; link?:string; completion?:Promise<Record<string,unknown>> }> {
  const paths = pathsFor(dataDir);
  ensureDir(dataDir);
  // 首次开店未带有效首批选单时只申请 merchant:read 基础读取；带首批选单才同时
  // 申请 merchant:excel-publish。已有店的显式发布、授权扩展和恢复路径不变。
  const requestedScopes=extension?.scopes??
    (!recovery&&opening&&!opening.excelSelection?["merchant:read"]:[...OPENING_SCOPES]);
  if(extension&&(!extension.token.scope.every(scope=>requestedScopes.includes(scope)||
       (BULK_SCOPES.includes(scope)&&bulkCeiling(requestedScopes)!==undefined)||
       (PRICING_SCOPES.includes(scope)&&pricingCeiling(requestedScopes)!==undefined))||
    requestedScopes.some(scope=>!extension.token.scope.includes(scope)&&!Object.hasOwn(extraTools,scope))))
    throw Error("Unexpected authorization change");
  if(recovery&&(extension||opening))throw Error("Ambiguous recovery");
  if(workbook){
    if((!extension&&!recovery)||opening?.excelSelection||opening?.privateOwner||
      !requestedScopes.includes("merchant:excel-publish")||!/^([a-f0-9]{64})$/.test(workbook.digest)||
      typeof workbook.update!=="boolean"||!path.isAbsolute(workbook.file))throw Error("Invalid existing store selection");
    workbook=Object.freeze({...workbook});
  }
  let committed:StoredBinding|undefined;
  const original=recovery?loadBinding(paths):extension?.original;
  const originalSignature=bindingSignature(original);
  const fileState=()=>[paths.binding,paths.token,paths.key].map(file=>
    existsSync(file)?createHash("sha256").update(readFileSync(file)).digest("hex"):"").join(".");
  const initialState=recovery?fileState():"";
  if(recovery&&existsSync(paths.token)&&(!original||!existsSync(paths.key)))throw Error("Incomplete local credentials");
  let displaced:StoredAdapterToken|undefined;
  const sameStore=()=>{
    if(recovery){
      if(fileState()!==initialState)return false;
      if(!opening||!original)return true;
      return original.instanceUrl===opening.binding.mcpUrl&&original.issuer===opening.binding.issuer&&
        (!original.openingId?.startsWith("bound_")||original.openingId===opening.id);
    }
    if(!opening)return true;
    if(!extension)return !existsSync(paths.binding)&&!existsSync(paths.token);
    if(!extension.original.openingId||extension.original.openingId!==opening.id||
       extension.original.instanceUrl!==opening.binding.mcpUrl||extension.original.issuer!==opening.binding.issuer||
       bindingSignature(loadBinding(paths))!==originalSignature||!existsSync(paths.key)||!existsSync(paths.token))return false;
    return storeFor(paths,opening.binding).load()?.access_token===extension.token.access_token;
  };
  if((extension&&!opening)||!sameStore())throw Error("Existing store must be resumed");
  const linkPath="/open/"+randomBytes(32).toString("base64url");
  let started=false,closed=false;
  let finish:(result:Record<string,unknown>)=>void=()=>{};
  const completion=new Promise<Record<string,unknown>>(resolve=>{finish=resolve;});
  const currentOpening=()=>!closed && (!opening || Date.now()<opening.expiresAt)&&(!recovery||Date.now()<recovery.expiresAt);
  const csrf = randomBytes(32).toString("base64url");
  const pending = new Map<string, {
    request: AdapterAuthorizationRequest;
    shareCode: string;
    binding: FixedInstanceBinding;
    metadata: AdapterOAuthMetadata;
    clientId: string;
    scopes: string[];
    generation: number;
    baseBinding: string;
  }>();
  const drafts = new Map<string, {
    binding: FixedInstanceBinding;
    metadata: AdapterOAuthMetadata;
    shareCode: string;
    generation: number;
    baseBinding: string;
  }>();
  let generation = 0;
  let origin = "";
  const authorize=async(draft:NonNullable<ReturnType<typeof drafts.get>>,scopes:string[])=>{
        const redirectUri = `${origin}/oauth/callback`;
        const clientId = await registerAdapterClient(
          draft.binding,
          draft.metadata,
          redirectUri,
          draft.shareCode,
        );
        const auth = createAuthorizationRequest({
          binding: draft.binding,
          metadata: draft.metadata,
          clientId,
          redirectUri,
          // Browser must use its own WorkBuddy session. No access code in a launch URL.
          shareCode: opening ? "" : draft.shareCode,
          firstExcel:!!opening?.excelSelection,
          ...(workbook?{existingExcel:workbook.update?'update' as const:'add' as const}:{}),
          scopes,
        });
        pending.set(auth.state, {
          request: auth,
          shareCode: draft.shareCode,
          binding: draft.binding,
          metadata: draft.metadata,
          clientId,
          scopes,
          generation: draft.generation,
          baseBinding: draft.baseBinding,
        });

    return auth;
  };
  const server = createServer(async (request, response) => {
    let discard: (()=>Promise<unknown>)|undefined;
    try {
      if (String(request.headers.host ?? "") !== origin.replace("http://", "")) {
        response.writeHead(421).end("host invalid");
        return;
      }
      if(opening||recovery){
        response.setHeader("cache-control","no-store");
        response.setHeader("referrer-policy","no-referrer");
        response.setHeader("content-security-policy","default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
        if(!currentOpening()){
          response.once("finish",()=>finish({status:"blocked",code:recovery?"RECOVERY_EXPIRED":"OPENING_EXPIRED"}));
          response.writeHead(410,{"content-type":"text/plain; charset=utf-8"}).end(ownerOutcome(recovery?"RECOVERY_EXPIRED":"OPENING_EXPIRED"));return;
        }
        const initial=request.method==="GET"&&request.url===linkPath&&!started;
        if(initial&&recovery){
          started=true;
          const url=await recovery.begin(origin+"/oauth/callback");
          response.writeHead(303,{location:url}).end();
          return;
        }
        const returning=recovery&&!opening&&request.method==="GET"&&request.url?.startsWith("/oauth/callback?");
        if(returning&&recovery){
          const callback=new URL(request.url!,origin);
          if(!recovery.matches(callback)){response.writeHead(400).end("invalid callback");return;}
          opening=await recovery.accept(callback);
          if(!sameStore())throw new RecoveryError("EXISTING_STORE");
          if(original&&existsSync(paths.token)){
            displaced=storeFor(paths,opening.binding).load();
            opening.shareCode ||= displaced?.share_code??"";
          }
          // A pre-chat local installation must prove its active store rather than
          // relying on a coincidental match of two URLs.
          if(original&&!original.openingId){
            if(!displaced)throw new RecoveryError("EXISTING_STORE");
            const prior=new FixedInstanceMcpClient({binding:opening.binding,accessToken:displaced.access_token,shareCode:opening.shareCode});
            await prior.initialize();
            await readOpeningStatus(prior,opening.id);
          }
        }
        if((initial||returning)&&opening){
          started=true;
          const {binding,shareCode}=opening;
          if(extension?.token.endpoint)await verifySavedEndpoint(extension.token.endpoint,opening.id,binding.instanceOrigin);
          if(!sameStore())throw Error("Binding changed");
          const metadata=await discoverOAuth(binding,shareCode);
          if(!requestedScopes.every(s=>metadata.scopes_supported.includes(s))||
             (workbook&&!metadata.kiwi_existing_excel_consent))throw Error("Unsupported store");
          const auth=await authorize({binding,shareCode,metadata,generation,baseBinding:originalSignature},requestedScopes);
          if(!currentOpening())throw Error("Expired");
          response.writeHead(303,{location:auth.url}).end();
          return;
        }
        if(request.method!=="GET"||!request.url?.startsWith("/oauth/callback?")){
          response.writeHead(404).end("not found");return;
        }
      }
      if (request.method === "GET" && request.url === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(
          html(
            "绑定商家实例",
            `<h1>绑定唯一商家实例</h1>
<p>本页面只在本机 ${origin} 打开。绑定后 WorkBuddy stdio 适配器只访问该固定实例。</p>
<form method="post" action="/bind">
<input type="hidden" name="csrf" value="${csrf}">
<label>实例 MCP HTTPS 地址（必须 /mcp）</label>
<input name="instance" placeholder="https://your-instance.example.com/mcp" required>
<label>分享凭据（仅门禁；不是商家身份）</label>
<input name="share" type="password" autocomplete="off" required>
<button type="submit">开始 OAuth 授权</button>
</form>
<p>分享凭据只保存在本机加密 token store，用于门禁请求与续期；不写入模型/日志。</p>`,
          ),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/bind") {
        if (String(request.headers.origin ?? "") !== origin) {
          response.writeHead(403).end("origin invalid");
          return;
        }
        const form = new URLSearchParams(await readBody(request));
        if (!safeEqual(form.get("csrf") ?? "", csrf)) {
          response.writeHead(403).end("csrf invalid");
          return;
        }
        const instanceUrl = (form.get("instance") ?? "").trim();
        const shareCode = (form.get("share") ?? "").trim();
        if (instanceUrl === "" || shareCode === "") {
          response.writeHead(400).end("missing fields");
          return;
        }
        // 新绑定一开始就使旧 draft/pending 失效；即使本次 discovery 失败，
        // 旧流程也不能回跳覆盖新选择。
        const baseBinding = bindingSignature(loadBinding(paths));
        generation += 1;
        drafts.clear();
        pending.clear();
        const binding = createFixedInstanceBinding({ instanceUrl });
        const metadata = await discoverOAuth(binding, shareCode);
        const draftId = randomBytes(24).toString("base64url");
        drafts.set(draftId, { binding, metadata, shareCode, generation, baseBinding });
        const ownerAvailable = metadata.scopes_supported.includes("merchant:owner");
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(
          html(
            "确认授权范围",
            `<h1>确认授权范围</h1>
<p>实例：<code>${binding.instanceOrigin}</code></p>
<p>默认只申请 <code>merchant:read</code>。${ownerAvailable ? "该实例声明支持店主报价读取，可按需勾选；不勾选则不会申请 owner scope。" : "该实例未声明 merchant:owner，不能申请店主报价读取。"}</p>
<form method="post" action="/authorize">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="draft" value="${draftId}">
${ownerAvailable ? '<label><input type="checkbox" name="owner_scope" value="1" style="width:auto"> 同时申请 merchant:owner（商家本人明确选择；用于读取自己的报价）</label>' : ""}
${metadata.scopes_supported.includes("merchant:excel-publish") ? '<label><input type="checkbox" name="excel_scope" value="1" style="width:auto"> 授权从 Excel 或 CSV 新增商品、按明确指令更新已有编号并发布到本店</label>' : ""}
${metadata.scopes_supported.includes("merchant:activity-read") ? '<label><input type="checkbox" name="activity_scope" value="1" style="width:auto"> 只读审批、经营计划、销售机会、跟进和订单状态，不包含金额或客户信息</label>' : ""}
${metadata.scopes_supported.includes("merchant:activity-manage") && metadata.scopes_supported.includes("merchant:activity-read") ? '<label><input type="checkbox" name="manage_scope" value="1" style="width:auto"> 允许查询本店经营记录，管理商品计划和内部待办。不对外发送消息或报价</label>' : ""}
${metadata.scopes_supported.includes("merchant:activity-record") ? '<label><input type="checkbox" name="record_scope" value="1" style="width:auto"> 允许登记线下订单并创建内部跟进待办，不包含支付、向客户发信和批准报价</label>' : ""}
${metadata.scopes_supported.includes("merchant:product-edit") ? '<label><input type="checkbox" name="edit_scope" value="1" style="width:auto"> 允许修改本店已上架商品的售价和库存，并同步公开名称、类目</label>' : ""}
${metadata.scopes_supported.includes("merchant:listing-manage") ? '<label><input type="checkbox" name="listing_scope" value="1" style="width:auto"> 按指令下架和重新上架本店商品，同步暂停或恢复对应商品的报价</label>' : ""}
${metadata.scopes_supported.some(s=>PRICING_SCOPES.includes(s)) ? '<label>允许设置的最高自动让利百分比，留空只试算<input type="number" min="0" max="100" step="1" name="discount_limit" placeholder="如 8 表示最高让利 8%"></label>' : ""}
${metadata.scopes_supported.includes("merchant:counter-review")?'<label><input type="checkbox" name="quote_scope" value="1" style="width:auto"> 查看签名还价金额与准备单笔审批。每笔决定须本人在可信设备确认</label>':""}
${metadata.scopes_supported.includes("merchant:questions-read")?'<label><input type="checkbox" name="questions_scope" value="1" style="width:auto"> 只读本店买家待确认问题</label>':""}
${metadata.scopes_supported.includes("merchant:questions-manage")&&metadata.scopes_supported.includes("merchant:questions-read")?'<label><input type="checkbox" name="replies_scope" value="1" style="width:auto"> 查询、认领、答复、关闭问题或撤回答复，确认内容供原买家主动查询</label>':""}
${metadata.scopes_supported.includes("merchant:quote-terms")?'<label><input type="checkbox" name="terms_scope" value="1" style="width:auto"> 允许调整全店到货交期和报价有效期，旧报价可能需要重新核对</label>':""}
${metadata.scopes_supported.includes("merchant:channels-read")?'<label><input type="checkbox" name="channels_scope" value="1" style="width:auto"> 只读本店支付宝收款开关和店主微信连接状态</label>':""}
${metadata.scopes_supported.includes("merchant:public-inquiry-control")?'<label><input type="checkbox" name="inquiry_scope" value="1" style="width:auto"> 允许按指令暂停或开启开放询价。开启后 Kiwi 可处理并转发未注册买家的询价</label>':""}
${metadata.scopes_supported.includes("merchant:reception-control")?'<label><input type="checkbox" name="reception_scope" value="1" style="width:auto"> 允许按指令暂停新询价。恢复接待须本人在可信设备确认</label>':""}
<button type="submit">继续 OAuth 授权</button>
</form>`,
          ),
        );
        return;
      }
      if (request.method === "POST" && request.url === "/authorize") {
        if (String(request.headers.origin ?? "") !== origin) {
          response.writeHead(403).end("origin invalid");
          return;
        }
        const form = new URLSearchParams(await readBody(request));
        if (!safeEqual(form.get("csrf") ?? "", csrf)) {
          response.writeHead(403).end("csrf invalid");
          return;
        }
        const draftId = form.get("draft") ?? "";
        const draft = drafts.get(draftId);
        if (draft === undefined || draft.generation !== generation) {
          response.writeHead(400).end("draft invalid or superseded");
          return;
        }
        const ownerRequested = form.get("owner_scope") === "1";
        if (ownerRequested && !draft.metadata.scopes_supported.includes("merchant:owner")) {
          response.writeHead(400).end("owner scope not supported by instance");
          return;
        }
        const scopes = ownerRequested ? ["merchant:read", "merchant:owner"] : ["merchant:read"];
        const discountLimit=form.get("discount_limit")??"";
        if(discountLimit!==""){
          if(!/^(0|[1-9][0-9]?|100)$/.test(discountLimit) || !draft.metadata.scopes_supported.includes(pricingScope(Number(discountLimit)))){
            response.writeHead(400).end("Invalid discount ceiling");return;
          }
          scopes.push(pricingScope(Number(discountLimit)));
        }
        if(form.get("questions_scope")==="1"||form.get("replies_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:questions-read")){
            response.writeHead(400).end("Questions unavailable");return;
          }
          scopes.push("merchant:questions-read");
          if(form.get("replies_scope")==="1"){
            if(!draft.metadata.scopes_supported.includes("merchant:questions-manage")){
              response.writeHead(400).end("Replies unavailable");return;
            }
            scopes.push("merchant:questions-manage");
          }
        }
        if(form.get("terms_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:quote-terms")){
            response.writeHead(400).end("Quote terms unavailable");return;
          }
          scopes.push("merchant:quote-terms");
        }
        if(form.get("channels_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:channels-read")){
            response.writeHead(400).end("Channel status unavailable");return;
          }
          scopes.push("merchant:channels-read");
        }
        if(form.get("inquiry_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:public-inquiry-control")){
            response.writeHead(400).end("Public inquiry control unavailable");return;
          }
          scopes.push("merchant:public-inquiry-control");
        }
        if(form.get("reception_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:reception-control")){
            response.writeHead(400).end("Reception control unavailable");return;
          }
          scopes.push("merchant:reception-control");
        }
        if(form.get("quote_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:counter-review")){
            response.writeHead(400).end("Quote review unavailable");return;
          }
          scopes.push("merchant:counter-review");
        }
        if (form.get("listing_scope") === "1") {
          if (!draft.metadata.scopes_supported.includes("merchant:listing-manage")) {
            response.writeHead(400).end("Listing changes unavailable");
            return;
          }
          scopes.push("merchant:listing-manage");
        }
        if (form.get("edit_scope") === "1") {
          if (!draft.metadata.scopes_supported.includes("merchant:product-edit")) {
            response.writeHead(400).end("Product editing unavailable");
            return;
          }
          scopes.push("merchant:product-edit");
        }
        if (form.get("record_scope") === "1") {
          if (!draft.metadata.scopes_supported.includes("merchant:activity-record")) {
            response.writeHead(400).end("Store records unavailable");
            return;
          }
          scopes.push("merchant:activity-record");
        }
        if(form.get("manage_scope")==="1"){
          if(!draft.metadata.scopes_supported.includes("merchant:activity-manage")){
            response.writeHead(400).end("Store management unavailable");return;
          }
          scopes.push("merchant:activity-manage");
        }
        if (form.get("activity_scope") === "1"||form.get("manage_scope")==="1") {
          if (!draft.metadata.scopes_supported.includes("merchant:activity-read")) {
            response.writeHead(400).end("Store activity unavailable");
            return;
          }
          scopes.push("merchant:activity-read");
        }
        if (form.get("excel_scope") === "1") {
          if (!draft.metadata.scopes_supported.includes("merchant:excel-publish")) {
            response.writeHead(400).end("Excel publication unavailable");
            return;
          }
          scopes.push("merchant:excel-publish");
        }
        drafts.delete(draftId);
        const auth=await authorize(draft,scopes);
        response.writeHead(303, { location: auth.url, "cache-control": "no-store" }).end();
        return;
      }
      if (request.method === "GET" && request.url?.startsWith("/oauth/callback?")) {
        const url = new URL(request.url, origin);
        if(url.searchParams.getAll("state").length!==1 || url.searchParams.getAll("code").length>1){
          response.writeHead(400).end("invalid callback");return;
        }
        const state = url.searchParams.get("state") ?? "";
        const item = pending.get(state);
        if (item === undefined) {
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          response.end(html("绑定失败", "<p class='err'>state 无效或已过期。</p>"));
          return;
        }
        pending.delete(state);
        if (item.generation !== generation) {
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          response.end(html("绑定失败", "<p class='err'>该授权流程已被新的绑定取代，请重新开始。</p>"));
          return;
        }
        const code = url.searchParams.get("code") ?? "";
        if (url.searchParams.get("error") !== null || code === "") {
          if(opening) {
            const reason=explicitDenial(url.searchParams)?"AUTHORIZATION_DENIED":"CHECK_ORIGINAL_STORE";
            response.once("finish",()=>finish({status:"blocked",code:reason}));
            if (reason === "AUTHORIZATION_DENIED" && !recovery && !extension && !workbook && opening.id.startsWith("install_")) {
              // The browser decision is valid. The operation still ends as
              // AUTHORIZATION_DENIED, without saving access or sending a batch.
              response.writeHead(200, {"content-type":"text/html; charset=utf-8"})
                .end(openingDecisionPage("declined", !!opening.excelSelection));
              return;
            }
            response.writeHead(400,{"content-type":"text/plain; charset=utf-8"}).end(ownerOutcome(reason));
            return;
          }
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          response.end(html("绑定失败", "<p class='err'>授权被拒绝或缺少 code，请重新绑定。</p>"));
          return;
        }
        if (recovery) {
          if (!opening || !sameStore()) throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
          await recovery.verify(opening.id);
          if (!currentOpening() || !sameStore()) throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
        }
        if(extension?.token.endpoint){
          await verifySavedEndpoint(extension.token.endpoint,original?.openingId,item.binding.instanceOrigin);
          if(!sameStore()||!currentOpening())throw new EndpointUnverified();
        }
        await recheckOwner(item.binding.instanceOrigin);
        const token = await exchangeAdapterCode({
          binding: item.binding,
          metadata: item.metadata,
          shareCode: item.shareCode,
          clientId: item.clientId,
          redirectUri: `${origin}/oauth/callback`,
          code,
          verifier: item.request.verifier,
          scopes: item.scopes,
        });
        let verified:Awaited<ReturnType<typeof readOpeningStatus>>|undefined;
        let endpoint=extension?.token.endpoint;
        if(opening){
          // These tokens belong only to this new client. Do not leave an unattached grant
          // active if the returned installation is wrong or another setup won the race.
          discard=()=>Promise.all([token.access_token,token.refresh_token].filter((v):v is string=>!!v)
            .map(value=>revokeAdapterToken({binding:item.binding,metadata:item.metadata,shareCode:item.shareCode,token:value})));
          const previous=extension?.token??displaced;
          if(previous && (previous.access_token===token.access_token||
              (token.refresh_token && token.refresh_token===previous.refresh_token))){
            discard=undefined;
            throw Error("Expected a distinct authorization");
          }
          if(!currentOpening()||!requestedScopes.every(s=>token.scope.includes(s)))throw Error("Incomplete authorization");
          const client=new FixedInstanceMcpClient({binding:item.binding,accessToken:token.access_token,shareCode:item.shareCode});
          await client.initialize();
          verified=await readOpeningStatus(client,opening.id,
            recovery&&original?.openingId?.startsWith("install_")?original.openingId:undefined,async status=>{
              if(endpoint && status.binding_ref!==endpoint.reference)throw new EndpointUnverified();
              if(opening?.privateOwner)endpoint=await installedEndpoint(status,opening.id,item.binding.instanceOrigin);
            },opening.expectedRuntime,opening.expectedArtifact);
          if(recovery){
            if(!verified.card_verified||typeof verified.local_products!=="number")throw new RecoveryError("ORIGINAL_STORE_UNVERIFIED");
            await recovery.verify(opening.id,verified.local_products);
            endpoint=recovery.verifiedEndpoint(opening.id).endpoint;
          }
          if(requestedScopes.includes("merchant:excel-publish")&&!verified.excel_authorized)throw Error("Missing Excel access");
          if(extension){
            const tools=new Set((await client.listTools()).map(tool=>tool.name));
            for(const scope of requestedScopes.filter(s=>!extension.token.scope.includes(s))){
              const tool=extraTools[scope];
              if(!tool||!tools.has(tool))throw Error("New permission unavailable");
            }
          }
        }
        // Recheck the pinned host after owner consent and before retaining
        // either token. This cannot replace the store OAuth grant.
        if (opening?.privateOwner && !await checkOpeningOwner("bind")) throw new OpeningContextChanged();
        // 交换期间若商家开始了新绑定，旧流程不得覆盖新实例/新 token。
        if (item.generation !== generation) {
          response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          response.end(html("绑定失败", "<p class='err'>该授权流程已被新的绑定取代，请重新开始。</p>"));
          return;
        }
        await withAdapterStateLock(paths.dir, async () => {
          await recheckOwner(item.binding.instanceOrigin);
          if (item.generation !== generation) {
            throw new Error("binding flow superseded");
          }
          if(opening?.privateOwner && !process.connected)throw new OpeningContextChanged();
          if(opening&&(!currentOpening()||!sameStore()))throw Error("Opening superseded");
          // 跨进程复核：另一个 setup 已提交不同绑定时，本流程不得覆盖。
          if (bindingSignature(loadBinding(paths)) !== item.baseBinding) {
            throw new Error("binding changed by another setup");
          }
          const store = storeFor(paths, item.binding);
          const previousToken = existsSync(paths.token) ? readFileSync(paths.token) : undefined;
          try {
            store.save({ ...token, share_code: item.shareCode, ...(endpoint?{endpoint}:{}) });
            const nextBinding:StoredBinding={
              version: 1,
              ...(opening?{openingId:opening.id}:{}),
              ...(opening?.excelSelection?{excelSelection:opening.excelSelection}:
                extension?.original.excelSelection?{excelSelection:extension.original.excelSelection}:{}),
              instanceUrl: item.binding.mcpUrl,
              issuer: item.binding.issuer,
              mcpUrl: item.binding.mcpUrl,
              metadata: item.metadata,
              clientId: item.clientId,
              redirectUri: `${origin}/oauth/callback`,
              createdAt: new Date().toISOString(),
            };
            saveBinding(paths,nextBinding);
            committed=nextBinding;
          } catch (error) {
            // 绑定写入失败时恢复旧 token，避免新 token 与旧 binding 交叉。
            if (previousToken !== undefined) {
              writeFileSync(paths.token, previousToken, { mode: 0o600 });
              chmodSync(paths.token, 0o600);
            } else {
              rmSync(paths.token, { force: true });
            }
            throw error;
          }
        });
        discard=undefined;
        if(opening&&verified){
          if(expiry)clearTimeout(expiry);
          const result=extension?{status:"authorized",added:extension.scopes.filter(s=>!extension.token.scope.includes(s))}:
            recovery?{...verified,recovered:true}:verified;
          if(extension||displaced){
            // The original token was displaced only after the new grant was verified and saved.
            const previous=extension?.token??displaced!;
            await Promise.all([previous.access_token,previous.refresh_token].filter((t):t is string=>!!t).map(value=>
              revokeAdapterToken({binding:item.binding,metadata:item.metadata,shareCode:item.shareCode,token:value})));
          }
          response.once("finish",()=>finish(result));
          if (!workbook && !recovery && !extension && opening.id.startsWith("install_")) {
            const outcome = verified.code === "OPENING_CANCELED" ? "canceled" :
              verified.activation_pending ? "pending" :
              verified.card_verified === true || result.status === "ready_for_excel" ? "connected" : "unverified";
            response.writeHead(200, {"content-type":"text/html; charset=utf-8"})
              .end(openingDecisionPage(outcome, !!opening.excelSelection));
            return;
          }
          response.writeHead(200,{"content-type":"text/html; charset=utf-8"}).end(html("已授权",
            workbook?"<h1>本店已授权</h1><p>请返回 WorkBuddy 查看本次商品的逐行结果。无需重复提交表格。</p>":
            recovery?"<h1>已恢复原店连接</h1><p>请返回 WorkBuddy 核对商品和接待状态。其它经营权限需要另外授权。</p>":extension?"<h1>本店授权已更新</h1><p>请返回 WorkBuddy 继续。本次授权没有执行经营操作。</p>":result.status==="ready_for_excel"?"<h1>店铺已连接</h1><p>返回 WorkBuddy 查看进度。已指定的商品表无需再次提供。</p>":
            verified.code==="OPENING_CANCELED"?"<h1>开店许可已撤销</h1><p>本次未公开名片。请返回 WorkBuddy 核对原申请，不必重新提交表格。</p>":
            verified.activation_pending&&opening.excelSelection?"<h1>已授权，正在等待新店就绪</h1><p>请返回 WorkBuddy 查看首批商品结果，无需再次提交表格。</p>":
            "<h1>已连接原店</h1><p>开店状态仍需核实。请返回 WorkBuddy 继续检查原店。</p>"));
          return;
        }
        response.writeHead(303, { location: "/done", "cache-control": "no-store" }).end();
        return;
      }
      if (request.method === "GET" && request.url === "/done") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        response.end(
          html(
            "绑定完成",
            `<h1>绑定完成</h1><p>本机已保存固定实例绑定与加密 token。可以关闭本页面。</p>
<p>WorkBuddy 中配置本机 stdio 命令：<code>kiwi-workbuddy-adapter serve</code></p>`,
          ),
        );
        return;
      }
      response.writeHead(404).end("not found");
    } catch(error) {
      if(opening||recovery){
        // A failed live proof means even the revocation endpoint is no longer
        // verified. Never send a newly issued token to that address again.
        if (!(error instanceof EndpointUnverified) && !(recovery && error instanceof RecoveryError && error.code === "ORIGINAL_ENDPOINT_UNVERIFIED"))
          await discard?.();
        const reason=ownerFailureCode(error) ?? (error instanceof OpeningRuntimeMismatch?"OPENING_RUNTIME_MISMATCH":
          error instanceof EndpointUnverified?"ORIGINAL_ENDPOINT_UNVERIFIED":
          error instanceof OpeningContextChanged?"OWNER_CONTEXT_UNVERIFIED":
          error instanceof RecoveryError?error.code:"CHECK_ORIGINAL_STORE");
        response.once("finish",()=>finish({status:"blocked",code:reason}));
        response.writeHead(400,{"content-type":"text/plain; charset=utf-8"}).end(ownerOutcome(reason));
        return;
      }
      response.writeHead(400).end("绑定失败（已收敛）");
    }
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string" || !address.port) throw new LocalCallbackUnavailable();
    origin = `http://127.0.0.1:${address.port}`;
  } catch {
    closed = true;
    server.close();
    server.closeAllConnections();
    await recovery?.close();
    throw new LocalCallbackUnavailable();
  }
  const deadline=recovery?.expiresAt??opening?.expiresAt;
  const expiry=deadline?setTimeout(()=>{closed=true;finish({status:"blocked",code:recovery?"RECOVERY_EXPIRED":"OPENING_EXPIRED"});},Math.max(0,deadline-Date.now())):undefined;
  // Resolve only once, for the exact client just authorized. The workbook
  // path and digest live in this process only. A later login cannot inherit it.
  async function afterConsent(result:Record<string,unknown>){
    if(!workbook || !committed?.openingId || !opening || committed.openingId!==opening.id ||
       !(result.recovered===true || result.status==="authorized"))return result;
    const pinned=committed;
    const id=opening.id;
    const store=new BoundInstance(paths,pinned,false,recovery?.verifiedEndpoint(id));
    const current=()=>currentOpening()&&bindingSignature(loadBinding(paths))===bindingSignature(pinned);
    let endpointLost=false;
    const publication=await publishSelectedWorkbook(workbook,workbook.update,store,false,{
      digest:workbook.digest, existing:true,
      ...(recovery?{verifyOnClaim:true as const}:{}),
      claim:async()=>{
        if(!current())return false;
        if(recovery){
          const snapshot=await store.storeSnapshot();
          if(snapshot.status!=="ready_for_excel"||snapshot.local_products===null)return false;
          try { await recovery.verify(id,snapshot.local_products); }
          catch (error) {
            endpointLost=error instanceof RecoveryError && error.code==="ORIGINAL_ENDPOINT_UNVERIFIED";
            return false;
          }
        }
        return current();
      },
    });
    return {status:"connected",...(result.recovered?{recovered:true}:{}),excel_authorized:true,
      publication:endpointLost?{status:"blocked",code:"ORIGINAL_ENDPOINT_UNVERIFIED"}:publication};
  }
  return {
    origin,
    ...(opening||recovery?{entryVisited:()=>started,link:origin+linkPath,completion:workbook?completion.then(afterConsent):completion}:{}),
    close: async () => {
      await new Promise<void>((resolve) => {
        closed=true;
        if(expiry)clearTimeout(expiry);
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      await recovery?.close();
    },
  };
}

async function setup(dataDir: string): Promise<number> {
  const handle = await startSetupServer(dataDir);
  process.stdout.write(`本机绑定页面：${handle.origin}/\n`);
  process.stdout.write("请在浏览器完成商家授权；不要通过聊天/命令行传递分享凭据。\n");
  return 0;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function status(dataDir: string): Promise<number> {
  const paths = pathsFor(dataDir);
  if (!existsSync(paths.binding)) {
    process.stdout.write(JSON.stringify({ bound: false }) + "\n");
    return Promise.resolve(1);
  }
  return withAdapterStateLock(paths.dir, () => {
    const binding = loadBinding(paths);
    if (binding === undefined) {
      process.stdout.write(JSON.stringify({ bound: false }) + "\n");
      return 1;
    }
    const fixed = createFixedInstanceBinding({
      instanceUrl: binding.instanceUrl,
      issuer: binding.issuer,
    });
    const store = storeFor(paths, fixed);
    const token = store.load();
    const expired = token !== undefined && store.isExpired(token);
    process.stdout.write(
      JSON.stringify({
        bound: true,
        instance: fixed.instanceOrigin,
        mcp_url: fixed.mcpUrl,
        authorized: token !== undefined && !expired,
        expired,
        scope: token?.scope,
        expires_at: token?.expires_at,
      }) + "\n",
    );
    return token === undefined ? 1 : 0;
  });
}

async function logout(dataDir: string): Promise<number> {
  const paths = pathsFor(dataDir);
  if (!existsSync(paths.binding)) return 0;
  const snapshot = await withAdapterStateLock(paths.dir, () => {
    const binding = loadBinding(paths);
    if (binding === undefined) return undefined;
    const fixed = createFixedInstanceBinding({
      instanceUrl: binding.instanceUrl,
      issuer: binding.issuer,
    });
    const store = storeFor(paths, fixed);
    return { binding, fixed, store, token: store.load() };
  });
  if (snapshot === undefined) return 0;
  const { binding, fixed, store, token } = snapshot;
  if (token === undefined) {
    process.stdout.write(JSON.stringify({ cleared: true, revoked: false }) + "\n");
    return 0;
  }
  // 网络撤销不持锁；提交清理前在锁内复核 token 代次。
  const reachable = !token.endpoint || await verifySavedEndpoint(token.endpoint,binding.openingId,fixed.instanceOrigin)
    .then(()=>true,()=>false);
  const revokedAccess = reachable && await revokeAdapterToken({
    binding: fixed,
    metadata: binding.metadata,
    shareCode: token.share_code ?? "",
    token: token.access_token,
  });
  const revokedRefresh =
    !reachable || token.refresh_token === undefined
      ? false
      : await revokeAdapterToken({
          binding: fixed,
          metadata: binding.metadata,
          shareCode: token.share_code ?? "",
          token: token.refresh_token,
        });
  await withAdapterStateLock(paths.dir, () => {
    const current = store.load();
    if (current !== undefined && current.access_token !== token.access_token) {
      throw new Error("token changed concurrently; logout not applied");
    }
    store.clear();
  });
  process.stdout.write(
    JSON.stringify({
      cleared: true,
      access_revoked: revokedAccess,
      refresh_revoked: revokedRefresh,
      ...(!reachable ? {code:"ORIGINAL_ENDPOINT_UNVERIFIED"} : {}),
    }) + "\n",
  );
  return 0;
}

async function checkStore(paths:AdapterPaths,expectedId?:string,privateOpening=false,expectedRuntime?:string,expectedArtifact?:string):Promise<Record<string,unknown>>{
  const stored=loadBinding(paths);
  if(!stored)return {status:"unverified",code:"NO_LOCAL_AUTHORIZATION"};
  if(expectedId && stored.openingId!==expectedId)return {status:"blocked",code:"EXISTING_STORE"};
  const instance=new BoundInstance(paths,stored,privateOpening,undefined,expectedRuntime,expectedArtifact);
  try{return await instance.storeSnapshot();}
  catch(error){if(error instanceof OpeningRuntimeMismatch)return {status:"blocked",code:"OPENING_RUNTIME_MISMATCH"};if(error instanceof EndpointUnverified)return {status:"blocked",code:"ORIGINAL_ENDPOINT_UNVERIFIED"}; throw error;}
}

async function readRuntime(paths:AdapterPaths,stored:StoredBinding,requestPage:boolean):Promise<Record<string,unknown>>{
  // The desktop can observe the original runtime and open a fixed owner page.
  // Never forward a release URL, token, operation ID or upgrade command.
  const current=await new BoundInstance(paths,stored).storeSnapshot();
  if(!current.runtime_version)return {status:"unverified",code:"RUNTIME_VERSION_UNAVAILABLE"};
  const summary={
    runtime_version:current.runtime_version,managed_upgrade_available:current.managed_upgrade_available??null,
    service_state:current.service_state,card_verified:current.card_verified,
    local_products:current.local_products,active_products:current.active_products??null,
  };
  if(!requestPage)return {status:"verified",...summary};
  if(current.managed_upgrade_available!==true)
    return {status:"blocked",code:"MANAGED_UPGRADE_UNAVAILABLE",...summary};
  const binding=createFixedInstanceBinding({instanceUrl:stored.instanceUrl,issuer:stored.issuer});
  return {status:"awaiting_owner",...summary,owner_url:binding.instanceOrigin+"/merchant/trusted/upgrade"};
}

function firstBatch(paths:AdapterPaths){
  return openingExcel({dir:paths.dir,secret:()=>loadOrCreateSecret(paths.key),write:atomicJson,
    binding:()=>loadBinding(paths),hasToken:()=>existsSync(paths.token)});
}
// Loaded only by the local host. No new command or remote tool accepts a
// deployment address, store credential, application ID or adapter directory.
export { inspectOpeningWorkbook };
export function openingDesktop(directory: string) {
  const paths = pathsFor(directory);
  const batch = firstBatch(paths);
  return {
    prepare: batch.prepare, check: batch.checkBeforeDeployment,
    async result(opening:unknown, id:string|undefined, result:Record<string,unknown>) {
      const request=parseNewStoreRequest(opening);
      const installed=openingId(request);
      const current=loadBinding(paths);
      const fixed=createFixedInstanceBinding({instanceUrl:request.origin+"/mcp"});
      const unavailable={status:"unverified",code:"CHECK_ORIGINAL_STORE"};
      if(!current || current.openingId!==installed || current.instanceUrl!==fixed.mcpUrl ||
         current.mcpUrl!==fixed.mcpUrl || current.issuer!==fixed.issuer ||
         (id!==undefined && current.excelSelection!==id) || !existsSync(paths.key))return unavailable;
      const tokenStore=storeFor(paths,fixed);
      const validToken=()=>{
        const token=tokenStore.load();
        return token && !tokenStore.isExpired(token) && token.scope.includes("merchant:read") &&
          bindingSignature(loadBinding(paths))===bindingSignature(current) ? token : undefined;
      };
      const valid=()=>{
        const token=validToken();
        return token && (id===undefined || token.scope.includes("merchant:excel-publish"))
          ? token : undefined;
      };
      const token=valid();
      if(!token)return unavailable;
      if(result.status==="connected" && result.opening_decision==="canceled" && result.code==="OPENING_CANCELED" &&
          result.card_verified===false && result.entry_source==="new_store" && result.activation_pending===undefined &&
          result.publication===undefined)
        return {status:"connected",opening_decision:"canceled",card_verified:false,code:"OPENING_CANCELED"};
      if(result.status==="connected" && result.activation_pending===true && result.code==="CHECK_ACTIVATION" &&
          result.card_verified===false && result.local_products===0 &&
          result.service_state==="OPERATING" && result.publication===undefined)
        return {status:"connected",activation_pending:true,card_verified:false,code:"CHECK_ACTIVATION",
          ...(result.opening_decision==="pending"?{opening_decision:"pending"}:{})};
      // 只读开店：名片核实后未申请上架不算开店失败，如实报告 excel_authorized=false；
      // 旧版无表开店仅在令牌真实持有发布权限时保留 ready_for_excel，不信任超出令牌的权限声明。
      if(result.card_verified!==true)return unavailable;
      if(id===undefined){
        if(result.excel_authorized===true){
          if(!token.scope.includes("merchant:excel-publish"))return unavailable;
        }else if(result.excel_authorized!==false)return unavailable;
      }else if(result.excel_authorized!==true)return unavailable;
      if(id===undefined){
        const count=result.local_products;
        if(result.entry_mode!=="conversation" || result.entry_source!=="new_store" ||
           typeof count!=="number" || !Number.isSafeInteger(count) || count<0 || result.publication!==undefined)return unavailable;
        if(result.status==="ready_for_excel" && result.service_state==="OPERATING" && result.excel_authorized===true)
          return {status:"ready_for_excel",card_verified:true,excel_authorized:true,entry_mode:"conversation",
            entry_source:"new_store",service_state:"OPERATING",local_products:count};
        if(result.status==="connected" && result.code==="EXCEL_AUTHORIZATION_REQUIRED" &&
           result.service_state==="OPERATING" && result.excel_authorized===false)
          return {status:"connected",card_verified:true,excel_authorized:false,entry_mode:"conversation",
            entry_source:"new_store",service_state:"OPERATING",local_products:count};
        return unavailable;
      }
      if(result.status!=="connected" || typeof result.publication!=="object" || !result.publication ||
         Array.isArray(result.publication))return unavailable;
      const raw=result.publication as Record<string,unknown>;
      const publication=raw.status==="blocked" && typeof raw.code==="string" &&
        ["FILE_CHANGED","OWNER_CONTEXT_UNVERIFIED","SELECTION_NOT_ACTIVE","CHECK_EXISTING_PRODUCTS",
          "EXCEL_AUTHORIZATION_REQUIRED","PRIVATE_OWNER_REQUIRED"].includes(raw.code)
        ? {status:"blocked",code:raw.code} : await batch.confirmReceipt(id,current,raw);
      return valid()?{status:"connected",card_verified:true,excel_authorized:true,publication}:unavailable;
    },
    originalSelection: (id:string, opening:unknown, withdraw=false, beforeDeployment=false) =>
      batch.originalSelection(id,openingId(parseNewStoreRequest(opening)),withdraw === true,beforeDeployment===true),
  };
}
async function resumeFirstBatch(paths:AdapterPaths,id:string,privateOwner=false,expectedRuntime?:string,expectedArtifact?:string):Promise<Record<string,unknown>>{
  const binding=loadBinding(paths);
  if(!binding?.openingId||binding.excelSelection!==id)return {status:"blocked",code:"SELECTION_NOT_ACTIVE"};
  return firstBatch(paths).resume(id,binding,new BoundInstance(paths,binding,privateOwner,undefined,expectedRuntime,expectedArtifact),
    privateOwner?()=>checkOpeningOwner("dispatch"):undefined);
}
async function finishOpening(paths:AdapterPaths):Promise<Record<string,unknown>>{
  const opening=await readOpeningPipe();
  const run=()=>finishVerifiedOpening(paths,opening);
  return opening.operationProof ? withOpeningSigner(opening.binding.instanceOrigin,run) : run();
}
async function finishVerifiedOpening(paths:AdapterPaths,opening:OpeningLink):Promise<Record<string,unknown>>{
  if (!opening.privateOwner || !process.connected)
    return {status:"blocked",code:"OWNER_CONTEXT_UNVERIFIED"};
  const id=opening.excelSelection;
  const original=loadBinding(paths);
  if(original&&original.openingId!==opening.id)return {status:"blocked",code:"EXISTING_STORE"};
  if(!original&&existsSync(paths.token))return {status:"blocked",code:"CHECK_ORIGINAL_STORE"};
  if(id&&((original&&original.excelSelection!==id)||!await firstBatch(paths).attach(id,opening.id,opening.privateOwner))){
    return {status:"blocked",code:"SELECTION_NOT_ACTIVE"};
  }
  if (original && !await checkOpeningOwner("resume")) return {status:"blocked",code:"OWNER_CONTEXT_UNVERIFIED"};

  const initial=original?await checkStore(paths,opening.id,opening.privateOwner,opening.expectedRuntime,opening.expectedArtifact):await completeInBrowser(paths,opening);
  const pinned=loadBinding(paths);
  const result=await waitForActivation(initial,async()=>{
    if(!pinned||pinned.openingId!==opening.id||pinned.excelSelection!==(id??original?.excelSelection)||
        bindingSignature(loadBinding(paths))!==bindingSignature(pinned))
      return {status:"blocked",code:"CHECK_ORIGINAL_STORE"};
    return new BoundInstance(paths,pinned,opening.privateOwner,undefined,opening.expectedRuntime,opening.expectedArtifact).storeSnapshot();
  });
  if(!id)return result;
  if(result.code==="AUTHORIZATION_DENIED")await firstBatch(paths).cancel(id);
  if(result.status!=="ready_for_excel")return result;
  const publication=await resumeFirstBatch(paths,id,opening.privateOwner,opening.expectedRuntime,opening.expectedArtifact).catch(()=>({status:"unknown",code:"CHECK_ORIGINAL_RECEIPT"}));
  // The store snapshot predates publication. Never reuse its product count as the final result.
  return {status:"connected",card_verified:true,excel_authorized:true,publication};
}

const extraTools:Record<string,string>={
 "merchant:excel-publish":"kiwi_merchant_publish_excel",
 ...Object.fromEntries(BULK_SCOPES.map(scope=>[scope,"kiwi_merchant_apply_bulk_rule"])),
 ...Object.fromEntries(PRICING_SCOPES.map(scope=>[scope,"kiwi_merchant_apply_discount"])),
 "merchant:activity-read":ACTIVITY_TOOL,"merchant:activity-record":RECORD_TOOL,
 "merchant:activity-manage":"kiwi_merchant_manage_activity",
 "merchant:product-renewal":"kiwi_merchant_renew_product",
 "merchant:product-edit":"kiwi_merchant_edit_product","merchant:listing-manage":"kiwi_merchant_change_listing",
 "merchant:questions-read":"kiwi_merchant_buyer_questions","merchant:questions-manage":"kiwi_merchant_handle_question",
 "merchant:quote-terms":"kiwi_merchant_apply_quote_terms",
 "merchant:auto-quote-control":"kiwi_merchant_set_auto_quote",
 "merchant:display-name":STORE_NAME_REVIEW,
 "merchant:promotion-prepare":"kiwi_merchant_prepare_promotion",
 "merchant:trial-inquiry":"kiwi_merchant_trial_inquiry",
 "merchant:public-inquiry-control":"kiwi_merchant_set_public_inquiry",
 "merchant:channels-read":"kiwi_merchant_channel_status",
 "merchant:legacy-counter-review":"kiwi_merchant_legacy_quote_review",
 "merchant:counter-review":"kiwi_merchant_quote_review","merchant:reception-control":"kiwi_merchant_reception_control",
};
const extraScopes:Record<string,string[]>={
 publish:["merchant:excel-publish"],
 "auto-quote":["merchant:auto-quote-control"],
 name:["merchant:display-name"],
 promotions:["merchant:activity-read","merchant:promotion-prepare"],
 trial:["merchant:trial-inquiry"],
 "manual-quotes":["merchant:auto-quote-control","merchant:questions-read"],
 activity:["merchant:activity-read"],manage:["merchant:activity-read","merchant:activity-manage"],
 record:["merchant:activity-read","merchant:activity-record"],edit:["merchant:product-edit"],renew:["merchant:product-renewal"],
 questions:["merchant:questions-read"],replies:["merchant:questions-read","merchant:questions-manage"],
 "legacy-quotes":["merchant:legacy-counter-review"],inquiry:["merchant:public-inquiry-control"],channels:["merchant:channels-read"],terms:["merchant:quote-terms"],listing:["merchant:listing-manage"],quotes:["merchant:counter-review"],reception:["merchant:reception-control"],
};
async function extendOriginalStore(paths:AdapterPaths,requested:string[],workbook?:ExistingWorkbook){
  const original=loadBinding(paths);
  if(!original?.openingId)return {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
  const instance=new BoundInstance(paths,original);
  const snapshot=await instance.storeSnapshot();
  if(workbook && snapshot.status!=="ready_for_excel" && snapshot.code!=="EXCEL_AUTHORIZATION_REQUIRED")
    return {status:"blocked",code:snapshot.code??"CHECK_ORIGINAL_STORE"};
  const token=await instance.ensureToken();
  const retain=token.scope.filter(s=>(pricingCeiling(requested)===undefined||!PRICING_SCOPES.includes(s))&&
    (bulkCeiling(requested)===undefined||!BULK_SCOPES.includes(s)));
  const scopes=[...new Set([...retain,...requested])];
  if(requested.every(scope=>token.scope.includes(scope))){
    const tools=new Set((await (await instance.clientFor()).listTools()).map(tool=>tool.name));
    if(requested.some(scope=>!tools.has(extraTools[scope]!)))return {status:"blocked",code:"TOOL_UNAVAILABLE"};
    if(workbook)return publishSelectedWorkbook(workbook,workbook.update,instance,false,{
      digest:workbook.digest,existing:true,
      claim:async()=>bindingSignature(loadBinding(paths))===bindingSignature(original),
    });
    return {status:"authorized",added:[]};
  }
  const binding=createFixedInstanceBinding({instanceUrl:original.instanceUrl,issuer:original.issuer});
  return completeInBrowser(paths,{id:original.openingId,binding,shareCode:token.share_code??"",expiresAt:Date.now()+300000},
    {original,token,scopes},workbook);
}
// A protected launch must never fall back to stdout on an IPC failure.
async function sendOpeningEvent(message: {kind:"kiwi.authorize"; link:string}) {
  return new Promise<void>((resolve,reject)=>{
    if(!process.connected||typeof process.send!=="function")return reject(Error("Private owner channel unavailable"));
    process.send(message,(error:Error|null)=>error?reject(error):resolve());
  });
}
async function completeInBrowser(paths:AdapterPaths,opening?:OpeningLink,extension?:ScopeExtension,workbook?:ExistingWorkbook, reportProgress=true):Promise<Record<string,unknown>>{
  const owner=currentOwner();
  const recovery = opening ? undefined : createRecoveryFlow(undefined,
    owner ? await owner.recoveryAccess?.() : await readRecoveryPipe());
  let session;
  try {
    session = await startSetupServer(paths.dir, opening, extension, recovery, workbook);
  } catch (error) {
    if (error instanceof LocalCallbackUnavailable) return {status:"blocked", code:"LOCAL_BROWSER_REQUIRED"};
    throw error;
  }
  try{
    if(!session.completion||!session.link)throw Error("Authorization unavailable");
    if(opening?.privateOwner){
      let abort!:()=>void;
      const detached=new Promise<Record<string,unknown>>(resolve=>{
        abort=()=>resolve({status:"blocked",code:"PRIVATE_OWNER_REQUIRED"});
      });
      // Continuity replies are consumed only by a matching one-time
      // challenge. No inbound event selects a store or supplies consent.
      const cancel=(event:unknown)=>{
        const kind=(event as {kind?:unknown}|null)?.kind;
        if(kind!=="kiwi.checked" && kind!=="kiwi.operation-proof")abort();
      };
      process.once("disconnect",abort);
      process.on("message",cancel);
      try{
        await sendOpeningEvent({kind:"kiwi.authorize",link:session.link});
        return await Promise.race([session.completion,detached]);
      } finally {
        process.off("message",cancel);
        process.off("disconnect",abort);
      }
    }
    // Neither the chat transcript nor an adapter log may receive the one-time
    // entry. The private host above owns its own UI and never falls through.
    try {
      await openLocalPage(session.link, "open");
    } catch {
      if (!session.entryVisited?.()) return {status:"blocked",code:"LOCAL_BROWSER_REQUIRED"};
    }
    if(reportProgress) process.stdout.write(JSON.stringify({status:"awaiting_owner",browser_opened:true})+"\n");
    return await session.completion;
  }finally{await session.close();}
}

// The MCP host owns stdout. Return a minimal receipt and never emit CLI progress.
export async function ownerStoreAction(recover:boolean, read:OwnerReader, directory:(scope:string)=>string) {
  try {
    return await withStoreOwner(read, async owner => {
      const paths = pathsFor(directory(owner.scope));
      const result = recover ? await completeInBrowser(paths,undefined,undefined,undefined,false)
        : await checkStore(paths).catch((error):Record<string,unknown>=>{
          if(error instanceof OwnerError)throw error;
          return {status:"blocked",code:error instanceof InstanceAuthorizationError || error instanceof RenewalRequired ?
            "OWNER_REAUTHORIZATION_REQUIRED":"CHECK_ORIGINAL_STORE"};
        });
      await recheckOwner();
      if (result.status === "connected" || result.status === "ready_for_excel")
        return {status:result.status, recovered:result.recovered === true,
          excel_authorized:result.excel_authorized === true, card_verified:result.card_verified === true};
      const allowed = ["NO_LOCAL_AUTHORIZATION","OWNER_REAUTHORIZATION_REQUIRED","AUTHORIZATION_DENIED","LOCAL_BROWSER_REQUIRED",
        "RECOVERY_EXPIRED","ORIGINAL_ENDPOINT_UNVERIFIED","EXISTING_STORE",
        "CHOOSE_ORIGINAL_STORE","ORIGINAL_STORE_HISTORY","CHECK_ORIGINAL_OPENING","PRODUCT_DATA_UNVERIFIED",
        "WORKBUDDY_ACCOUNT_MISMATCH","WORKBUDDY_ACCOUNT_UNVERIFIED","STORE_NOT_ACTIVE","ACCOUNT_NOT_VERIFIED"];
      return {status:"blocked",code:allowed.includes(String(result.code)) ? result.code : "CHECK_ORIGINAL_STORE"};
    });
  } catch (error) {
    return {status:"blocked",code:ownerFailureCode(error) ?? "WORKBUDDY_ACCOUNT_UNVERIFIED"};
  }
}

function ownerBlocked(error?:unknown) {
  process.stdout.write(JSON.stringify({status:"blocked",code:ownerFailureCode(error) ?? "WORKBUDDY_ACCOUNT_UNVERIFIED"})+"\n");
  return 2;
}

// A directory lookup has no store binding, file access or operating authority.
// Never infer an empty directory from a failed identity check.
export async function runCatalogCheck(
  currentAccount:()=>Promise<string>,
  readDirectory:()=>Promise<{ accountScope:string; view:Parameters<typeof catalogFinding>[0] } | null>,
) {
  try {
    const scope=await currentAccount();
    if(typeof scope!=="string" || !/^sha256:[a-f0-9]{64}$/.test(scope))throw new OwnerError();
    const check=async()=>{if(await currentAccount()!==scope)throw new OwnerError(true);};
    const resolved=await readDirectory();
    await check();
    if(resolved!==null && resolved.accountScope!==scope)throw new OwnerError(true);
    const finding=resolved===null ? await findStore(undefined,check) : catalogFinding(resolved.view);
    await check();
    process.stdout.write(JSON.stringify(finding)+"\n");
    return finding.status==="checked"?0:2;
  } catch(error) { return ownerBlocked(error); }
}

// Only the trusted host imports this function. No account flag, environment
// variable, local binding or browser login is accepted as platform identity.
export async function runOwnerCommand(argv:string[], read:OwnerReader, directory:(scope:string)=>string) {
  const args = [...argv];
  if (!args.length || args.includes("--data-dir") || ["setup","finish-opening"].includes(args[0]!))
    return ownerBlocked();
  try {
    return await withStoreOwner(read, owner => executeCommand(args,directory(owner.scope)));
  } catch (error) { return ownerBlocked(error); }
}

export async function runWorkbuddyAdapterCli(argv: string[]): Promise<number> {
  const {command,dataDir} = parseArgs(argv);
  if (["check-product","check-json","check-excel","finish-opening"].includes(command))
    return executeCommand(argv, dataDir);
  return ownerBlocked();
}

function fallback<T>(result:T) {
  return (error:unknown)=>{ preserveOwnerFailure(error); return result; };
}

async function executeCommand(argv:string[], dataDir:string):Promise<number> {
  // Extract only the selector immediately following the workbook. A sheet name
  // is local data and must never be parsed as a flag or an adapter directory.
  let worksheet:string|undefined;
  if(argv[3]==="--sheet" && ((argv[1]==="--file" &&
    ["check-excel","prepare-opening-excel","publish-excel","excel-receipt"].includes(argv[0]??"")) ||
    (argv[0]==="recover-store" && argv[1]==="--publish-file"))){
    worksheet=argv[4];
    if(!worksheet?.trim() || worksheet.length>128 || worksheet.startsWith("--") || /[\p{Cc}]/u.test(worksheet))return 2;
    argv=[...argv.slice(0,3),...argv.slice(5)];
  }
  const command = argv[0] ?? "serve";
  try {
    if(command==="find-store"){
      if(argv.length!==1)return 2;
      const finding=await findStore();
      process.stdout.write(JSON.stringify(finding)+"\n");
      return finding.status==="checked"?0:2;
    }
    if(command==="authorize"){
      const feature=argv[1];
      const scopes=(feature==="pricing"||feature==="bulk")&&argv.length===3&&/^(0|[1-9][0-9]?|100)$/.test(argv[2]??"")
        ? [(feature==="bulk"?bulkScope:pricingScope)(Number(argv[2]))]
        : argv.length===2&&feature&&Object.hasOwn(extraScopes,feature)?extraScopes[feature]:undefined;
      if(!scopes)return 2;
      const result=await extendOriginalStore(pathsFor(dataDir),scopes).catch(error=>{
        preserveOwnerFailure(error);
        return error instanceof EndpointUnverified ?
          {status:"blocked",code:"ORIGINAL_ENDPOINT_UNVERIFIED"}:{status:"unverified",code:"CHECK_ORIGINAL_STORE"};
      });
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="authorized"?0:2;
    }
    if((command==="recover-store"&&argv[1]==="--publish-file") ||
       (command==="publish-excel"&&argv.slice(3).includes("--authorize-if-needed"))){
      const recover=command==="recover-store";
      const flags=argv.slice(3);
      if(!argv[2] || (!recover&&argv[1]!=="--file") || new Set(flags).size!==flags.length ||
         flags.some(f=>f!=="--update-existing"&&(recover||f!=="--authorize-if-needed")))return 2;
      const {report,digest}=inspectOpeningWorkbook(argv[2],worksheet);
      if(!digest||report.status!=="checked"){
        process.stdout.write(JSON.stringify(report)+"\n");
        return 2;
      }
      const paths=pathsFor(dataDir);
      const workbook:ExistingWorkbook={file:argv[2],worksheet,update:flags.includes("--update-existing"),digest};
      const result:Record<string,unknown>=await (recover?
        completeInBrowser(paths,undefined,undefined,workbook):
        extendOriginalStore(paths,["merchant:excel-publish"],workbook))
        .catch(fallback({status:"unknown",code:"CHECK_ORIGINAL_RECEIPT"}));
      process.stdout.write(JSON.stringify(result)+"\n");
      return (result.publication as Record<string,unknown>|undefined)?.status==="succeeded"||result.status==="succeeded"?0:2;
    }
    if(command==="store"||command==="finish-opening"||command==="recover-store"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir);
      const result=await (command==="store"?checkStore(paths):command==="recover-store"?completeInBrowser(paths):finishOpening(paths))
        .catch(fallback({status:"unverified",code:"CHECK_ORIGINAL_STORE"}));
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="ready_for_excel"||result.status==="connected"?0:2;
    }
    if(command==="device"){
      if(argv.length!==1&&(argv.length!==2||!["register","backup","recover"].includes(argv[1]??"")))return 2;
      const paths=pathsFor(dataDir),stored=loadBinding(paths);
      const info=stored?.openingId?await new BoundInstance(paths,stored).storeSnapshot().catch(fallback(undefined)):undefined;
      const state=info?.device_state;
      const count=info?.backup_available && state==="registered" ? info.credential_count : undefined;
      const page=argv[1]==="register" && state==="available" ? "register" :
        argv[1]==="backup" && count ? "backup" :
        argv[1]==="recover" && info?.recovery_available ? "recover":undefined;
      const result=!state?{status:"unverified",code:"CHECK_ORIGINAL_STORE"}:
        argv[1]==="recover"&&!page?{status:"blocked",code:"RECOVERY_NOT_AVAILABLE",device_state:state}:{
        device_state:state,...(count?{credential_count:count}:{}),
        ...(info?.last_recovery_at?{last_recovery_at:info.last_recovery_at}:{}),
        ...(page==="recover"?{entry_only:true,recovery_started:false,credentials_changed:false,
          recovery_history:info?.last_recovery_at?"latest_receipt_returned":"unverified"}:{}),
        ...(stored && page ? {status:"awaiting_owner",
          owner_url:createFixedInstanceBinding({instanceUrl:stored.instanceUrl,issuer:stored.issuer}).instanceOrigin+"/merchant/trusted/"+page}
          : {status:"verified"}),
      };
      process.stdout.write(JSON.stringify(result)+"\n");
      return state&&result.status!=="blocked"?0:2;
    }
    if(command==="runtime"){
      if(argv.length!==1 && (argv.length!==2||argv[1]!=="upgrade"))return 2;
      const paths=pathsFor(dataDir),stored=loadBinding(paths);
      const result=stored?.openingId?await readRuntime(paths,stored,argv[1]==="upgrade")
        .catch(fallback({status:"unverified",code:"CHECK_ORIGINAL_STORE"})):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="verified"||result.status==="awaiting_owner"?0:2;
    }
    if (command === "observe") {
      if (argv.length !== 1) return 2;
      const paths = pathsFor(dataDir), binding = loadBinding(paths);
      const result = binding?.openingId
        ? await runObservation(new BoundInstance(paths, binding),await readCommandInput(),
            ()=>bindingSignature(loadBinding(paths))===bindingSignature(binding))
        : {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="verified" || result.status==="partial" ? 0 : 2;
    }
    if (command === "store-name") {
      if (argv.length !== 1) return 2;
      const paths = pathsFor(dataDir), binding = loadBinding(paths);
      const result = binding?.openingId
        ? await runStoreNames(new BoundInstance(paths, binding), await readCommandInput(),
            createFixedInstanceBinding({instanceUrl:binding.instanceUrl, issuer:binding.issuer}).instanceOrigin)
        : { status: "blocked", code: "VERIFY_ORIGINAL_INSTALLATION" };
      process.stdout.write(JSON.stringify(result) + "\n");
      return ["verified","unchanged","preview","awaiting_owner","applied"].includes(String(result.status)) ? 0 : 2;
    }
    if (command === "promotions") {
      if (argv.length !== 1) return 2;
      const paths = pathsFor(dataDir), binding = loadBinding(paths);
      const result = binding?.openingId
        ? await runPromotions(new BoundInstance(paths, binding), await readCommandInput())
        : { status: "blocked", code: "VERIFY_ORIGINAL_INSTALLATION" };
      process.stdout.write(JSON.stringify(result) + "\n");
      return ["verified","prepared","preview"].includes(String(result.status)) ? 0 : 2;
    }
    if (command === "buyer-check") {
      if (argv.length !== 1) return 2;
      const paths = pathsFor(dataDir), binding = loadBinding(paths);
      const result = binding?.openingId
        ? await runBuyerTrial(new BoundInstance(paths, binding), await readCommandInput())
        : { status: "blocked", code: "VERIFY_ORIGINAL_INSTALLATION" };
      process.stdout.write(JSON.stringify(result) + "\n");
      return result.status === "verified" ? 0 : 2;
    }
    if(command==="inventory"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runInventory(new BoundInstance(paths,binding),await readCommandInput(),
        ()=>bindingSignature(loadBinding(paths))===bindingSignature(binding)):{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="verified"?0:2;
    }
    if(command==="floor"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runPrivateFloor(new BoundInstance(paths,binding),await readCommandInput(),
        createFixedInstanceBinding({instanceUrl:binding.instanceUrl,issuer:binding.issuer}).instanceOrigin,
        ()=>bindingSignature(loadBinding(paths))===bindingSignature(binding)):{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["awaiting_owner","applied"].includes(String(result.status))?0:2;
    }
    if (command === "staff-check") {
      if (argv.length !== 1) return 2;
      const paths = pathsFor(dataDir), binding = loadBinding(paths);
      const result = binding?.openingId
        ? await runStaffRehearsal(new BoundInstance(paths, binding), await readCommandInput())
        : { status: "blocked", code: "VERIFY_ORIGINAL_INSTALLATION" };
      process.stdout.write(JSON.stringify(result) + "\n");
      return result.status === "verified" ? 0 : 2;
    }
    if(command==="inquiry"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runPublicInquiry(new BoundInstance(paths,binding),await readCommandInput()):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="verified"||result.status==="applied"?0:2;
    }
    if(command==="channels"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runChannels(new BoundInstance(paths,binding),
        createFixedInstanceBinding({instanceUrl:binding.instanceUrl,issuer:binding.issuer}),
        await readCommandInput(),()=>bindingSignature(loadBinding(paths))===bindingSignature(binding)):{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","awaiting_owner"].includes(String(result.status))?0:2;
    }
    if(command==="order"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const store=binding?.openingId?new BoundInstance(paths,binding):undefined;
      const result=binding&&store ? await runOrder(store,await readCommandInput(),{
        origin:createFixedInstanceBinding({instanceUrl:binding.instanceUrl,issuer:binding.issuer}).instanceOrigin,
        current:()=>bindingSignature(loadBinding(paths))===bindingSignature(binding),
        verified:async()=> (await store.storeSnapshot()).card_verified===true,
      }):{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["found","ambiguous","not_found","awaiting_owner","corrected"].includes(String(result.status))?0:2;
    }
    if(command==="approval"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runApproval(new BoundInstance(paths,binding),
        createFixedInstanceBinding({instanceUrl:binding.instanceUrl,issuer:binding.issuer}),
        await readCommandInput()):{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","awaiting_owner","ambiguous","no_pending_match"].includes(String(result.status))?0:2;
    }
    if(command==="legacy-quotes"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runQuoteReview(new BoundInstance(paths,binding),
        createFixedInstanceBinding({instanceUrl:binding.instanceUrl,issuer:binding.issuer}),
        await readCommandInput(),true):{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","awaiting_device"].includes(String(result.status))?0:2;
    }
    if(command==="quotes"||command==="reception"){
      const invoke=command==="quotes"?runQuoteReview:runReception;
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?await invoke(new BoundInstance(paths,binding),
        createFixedInstanceBinding({instanceUrl:binding.instanceUrl,issuer:binding.issuer}),
        await readCommandInput()):{status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","awaiting_device","paused"].includes(String(result.status))?0:2;
    }
    if(command==="auto-quote"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runAutoQuote(new BoundInstance(paths,binding),await readCommandInput()):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="verified"||result.status==="applied"?0:2;
    }
    if(command==="bulk"||command==="pricing"||command==="terms"||command==="questions"){
      const invoke=command==="bulk"?runBulkCommand:command==="questions"?runQuestions:command==="terms"?runQuoteTerms:runPricingCommand;
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir);
      const binding=loadBinding(paths);
      const result=binding?await invoke(new BoundInstance(paths,binding),await readCommandInput()):
        {status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","preview","applied","unchanged"].includes(String(result.status))?0:2;
    }
    if (command==="listing") {
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir);
      const binding=loadBinding(paths);
      const result=binding?await runListingCommand(new BoundInstance(paths,binding),await readCommandInput()):
        {status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","succeeded"].includes(String(result.status))?0:2;
    }
    if (command==="product" || command==="edit-product" || command==="renew-product") {
      if(argv.length!==1) return 2;
      const paths=pathsFor(dataDir);
      const binding=loadBinding(paths);
      const result=command==="renew-product"&&!binding?.openingId?{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"}:
        binding?await runProductCommand(new BoundInstance(paths,binding),command,await readCommandInput()):
        {status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="succeeded"?0:2;
    }
    if (command === "plan-batch") {
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await runPlanBatch(new BoundInstance(paths,binding),await readCommandInput(),
        ()=>bindingSignature(loadBinding(paths))===bindingSignature(binding)):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="applied"||result.status==="preview"?0:2;
    }
    if (command === "manage") {
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir);
      const binding=loadBinding(paths);
      const result=binding?await runManagement(new BoundInstance(paths,binding),await readCommandInput()):
        {status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="applied"?0:2;
    }
    if (command === "record") {
      if (argv.length!==1) return 2;
      const paths=pathsFor(dataDir);
      const binding=loadBinding(paths);
      const result=binding?await recordActivity(new BoundInstance(paths,binding)):{status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="recorded"?0:2;
    }
    if (command === "activity") {
      if (!argv[1] || argv.length > 3 || !sections.some(section=>section===argv[1])) {
        process.stderr.write("请指定 approvals、plans、opportunities、followups 或 orders。\n");
        return 2;
      }
      const paths = pathsFor(dataDir);
      const binding = loadBinding(paths);
      if (!binding) {
        process.stdout.write(JSON.stringify({status:"blocked",code:"STORE_NOT_CONNECTED"})+"\n");
        return 2;
      }
      const result = await storeActivity(new BoundInstance(paths,binding),{
        section:argv[1],...(argv[2] ? {cursor:argv[2]} : {}),
      });
      process.stdout.write(result.content[0]!.text+"\n");
      return result.isError ? 2 : 0;
    }
    if(command==="prepare-opening-excel"||command==="resume-opening-excel"||command==="cancel-opening-excel"){
      const prepare=command==="prepare-opening-excel";
      if(prepare?(argv.length!==3||argv[1]!=="--file"||!argv[2]):
        (argv.length!==2||!/^xsel_[a-f0-9]{48}$/.test(argv[1]??"")))return 2;
      const paths=pathsFor(dataDir);
      const result=await (prepare?firstBatch(paths).prepare(argv[2]!,worksheet):
        command==="cancel-opening-excel"?firstBatch(paths).cancel(argv[1]!):resumeFirstBatch(paths,argv[1]!))
        .catch(fallback({status:"unverified",code:"CHECK_ORIGINAL_SELECTION"}));
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["awaiting_opening","succeeded","cancelled"].includes(String(result.status))?0:2;
    }
    if (command === "check-json") {
      if(argv.length!==3 || argv[1]!=="--file" || !argv[2])return 2;
      const result=checkProductJson(argv[2]);
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="checked"?0:2;
    }
    if (command === "import-json") {
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir), stored=loadBinding(paths);
      const result = await (async()=>{
        if (!stored?.openingId) throw Error();
        const original=new BoundInstance(paths,stored);
        const client=await original.clientFor();
        const snapshot=await original.storeSnapshot();
        const ref=original.verifiedReference(client);
        if(!snapshot.card_verified || !ref || !/^bound_[0-9a-f]{64}$/.test(ref) ||
            bindingSignature(loadBinding(paths))!==bindingSignature(stored))throw Error();
        if(!snapshot.owner_json_import)return {status:"blocked",code:"JSON_IMPORT_UNAVAILABLE"};
        const fixed=createFixedInstanceBinding({instanceUrl:stored.instanceUrl,issuer:stored.issuer});
        return {status:"awaiting_owner",owner_url:fixed.instanceOrigin+"/merchant/trusted/review?products="+ref};
      })().catch(fallback({status:"unverified",code:"CHECK_ORIGINAL_STORE"}));
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="awaiting_owner"?0:2;
    }
    if (command === "check-excel") {
      if (argv.length!==3 || argv[1]!=="--file" || !argv[2])return 2;
      const result=checkSelectedWorkbook(argv[2],worksheet);
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="checked"?0:2;
    }
    if(command==="verify-migration"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?.startsWith("bound_")?
        await new BoundInstance(paths,binding).clientFor().then(client=>verifyMigration(client,binding.openingId!))
          .catch(fallback({status:"unverified",code:"CHECK_ORIGINAL_STORE"})):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="verified"||result.status==="already_connected"?0:2;
    }
    if(command==="review-publications"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),stored=loadBinding(paths);
      const result=stored?.openingId?await reviewPublications(new BoundInstance(paths,stored)):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="clear"||result.status==="pending"?0:2;
    }
    if(command==="saved-products"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const store=binding?.openingId?new BoundInstance(paths,binding):undefined;
      const result=store?await runSavedProducts(await readCommandInput(),store,store.savedHistory()):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return ["verified","succeeded"].includes(String(result.status))?0:2;
    }
    if(command==="check-product"||command==="publish-product"||command==="retry-product"){
      if(argv.length!==1)return 2;
      const input=await readCommandInput();
      const check=command==="retry-product"?undefined:checkChatProduct(input);
      if(check && (command==="check-product"||check.status!=="checked")){
        process.stdout.write(JSON.stringify(check)+"\n");
        return check.status==="checked"?0:2;
      }
      const paths=pathsFor(dataDir),stored=loadBinding(paths);
      const instance=stored?.openingId?new BoundInstance(paths,stored):undefined;
      const result:Record<string,unknown>=!instance?{status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"}:
        command==="retry-product"?await instance.retryProduct(input??{}):await publishChatProduct(input,instance);
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.status==="succeeded"?0:2;
    }
    if(command==="product-receipt"){
      if(argv[1]!=="--last" || !(argv.length===2 || (argv.length===3&&argv[2]==="--visibility")))return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await new BoundInstance(paths,binding).lastProduct(argv.length===3):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.historical===true?0:2;
    }
    if(command==="retry-excel"){
      if(argv.length!==1)return 2;
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const input=await readCommandInput();
      const result=binding?.openingId&&input?await new BoundInstance(paths,binding).retryExcel(input):
        {status:"blocked",code:"CHECK_ORIGINAL_RECEIPT"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return Array.isArray(result.retried_rows)?0:2;
    }
    if(command==="excel-receipt"&&argv[1]==="--last"&&(argv.length===2||(argv.length===3&&argv[2]==="--visibility"))){
      const paths=pathsFor(dataDir),binding=loadBinding(paths);
      const result=binding?.openingId?await new BoundInstance(paths,binding).lastExcel(argv.length===3):
        {status:"blocked",code:"VERIFY_ORIGINAL_INSTALLATION"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.historical===true?0:2;
    }
    if(command==="excel-receipt"){
      const visibility=argv.length>3&&argv.at(-1)==="--visibility";
      const count=argv.length-(visibility?1:0);
      if(argv[1]!=="--file"||!argv[2]||!(count===3||(count===4&&argv[3]==="--update-existing")))return 2;
      const paths=pathsFor(dataDir),stored=loadBinding(paths);
      const result=stored?await lookupExcelReceipt(new BoundInstance(paths,stored),{file:argv[2],worksheet,update:count===4},visibility):
        {status:"blocked",code:"STORE_NOT_CONNECTED"};
      process.stdout.write(JSON.stringify(result)+"\n");
      return result.historical===true?0:2;
    }
    if (command === "publish-excel") {
      // This command intentionally has no --data-dir, URL or shop selector.
      const flags = argv.slice(3);
      if (argv[1] !== "--file" || !argv[2] || flags.some(flag => !["--update-existing","--retry-failed"].includes(flag))
          || new Set(flags).size !== flags.length) {
        process.stderr.write("用法：kiwi-workbuddy-adapter publish-excel --file 文件绝对路径（.xlsx 或 .csv） [--sheet 工作表名] [--update-existing] [--retry-failed | --authorize-if-needed]\n");
        return 2;
      }
      const paths = pathsFor(dataDir);
      const stored = loadBinding(paths);
      const result = !stored ? {status:"blocked",code:"STORE_NOT_CONNECTED"} :
        await publishSelectedWorkbook({file:argv[2],worksheet},flags.includes("--update-existing"), new BoundInstance(paths,stored),
          flags.includes("--retry-failed"));
      process.stdout.write(JSON.stringify(result) + "\n");
      return result.status === "succeeded" ? 0 : 2;
    }
    if (command === "insights-week") {
      const options = argv.slice(1);
      if (options.length === 0 || (options.length === 1 && options[0] === "--refresh")) {
        return await insightsWeek(dataDir, options.length === 1);
      }
      process.stderr.write("用法：kiwi-workbuddy-adapter insights-week [--refresh]\n");
      return 2;
    }
    if(command==="serve-excel")return argv.length===1?serveExcel(dataDir):2;
    if (command === "serve") return await serve(dataDir);
    if (command === "setup") return await setup(dataDir);
    if (command === "status") return await status(dataDir);
    if (command === "logout") return await logout(dataDir);
  } catch (error) {
    if(ownerFailureCode(error))return ownerBlocked(error);
    process.stderr.write("适配器操作失败（已收敛；请检查本机绑定/密钥/网络）\n");
    return 2;
  }
  process.stderr.write("用法：kiwi-workbuddy-adapter setup|serve|status|logout [--data-dir DIR] 或 serve-excel 或 excel-receipt|product-receipt --last [--visibility] 或 runtime [upgrade] 或 device [register|backup|recover] 或 store|find-store|recover-store [--publish-file <xlsx> [--sheet 表名] [--update-existing]]|verify-migration|review-publications 或 authorize <授权项目> 或 insights-week [--refresh] 或 activity <项目> [游标] 或 observe|store-name|promotions|buyer-check|staff-check|inventory|floor|auto-quote|order|approval|saved-products|check-product|publish-product|retry-product|retry-excel|plan-batch|manage|record|product|edit-product|renew-product|listing|pricing|bulk|terms|questions|quotes|legacy-quotes|reception|inquiry|channels（标准输入）或 check-excel|publish-excel|excel-receipt|prepare-opening-excel --file <xlsx> [--sheet 表名] 或 resume-opening-excel|cancel-opening-excel <选择编号>\n");
  return 2;
}

const argv1 = process.argv[1];
if (argv1 !== undefined) {
  let isMain = false;
  try {
    isMain = realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    isMain = false;
  }
  if (isMain) {
    void runWorkbuddyAdapterCli(process.argv.slice(2)).then((code) => {
      if (code !== 0) process.exitCode = code;
    });
  }
}

// 供测试/上层调用；不导出真实 token。
export type { StoredBinding };
