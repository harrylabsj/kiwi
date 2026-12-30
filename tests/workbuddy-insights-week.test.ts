import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WriteApprovalCandidateStore } from "../src/agent/merchant/action-candidate.js";
import {
  FakeMerchantClient,
  fakeMerchantProduct,
} from "../src/agent/merchant/fake-merchant-client.js";
import { migrateMemorySchema } from "../src/agent/memory/schema.js";
import { MerchantOAuthVerifier } from "../src/auth/merchant-authorization.js";
import { MerchantOAuthStore } from "../src/auth/merchant-oauth.js";
import {
  createOperationsReportBuilder,
  type MerchantOperationsReport,
} from "../src/merchant/operations-report.js";
import { openMerchantStatsStore } from "../src/merchant/stats-store.js";
import { MerchantWorkbenchService } from "../src/merchant/workbench-service.js";
import { WorkBuddyHeaderAuthVerifier } from "../src/mcp/merchant-auth.js";
import { createMerchantHttpHandler } from "../src/mcp/merchant-server.js";
import { createFixedInstanceBinding } from "../src/workbuddy-adapter/binding.js";
import { AdapterTokenStore } from "../src/workbuddy-adapter/token-store.js";
import { testProfile } from "./helpers.js";

const exec = promisify(execFile);
const root = mkdtempSync(path.join(tmpdir(), "kiwi-week-replay-"));
const bin = process.env.INSIGHTS_ADAPTER_BIN ?? path.join(root, "candidate-bin");
const entry =
  process.env.INSIGHTS_SKILL_SCRIPT ??
  path.resolve(
    "integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-insights-analyst-0.1.3/skills/kiwi-insights-week/scripts/weekly.mjs",
  );
const evidence: Array<Record<string, unknown>> = [];
const cleanups: Array<() => Promise<void>> = [];
const metric = "kiwi_merchant_get_operations_report";

async function merchant(
  id: string,
  contacts: number | null = 2,
  now: () => Date = () => new Date(),
) {
  const dir = mkdtempSync(path.join(root, "merchant-"));
  const storeDir = path.join(dir, "a2a");
  mkdirSync(storeDir);
  if (contacts !== null) {
    const stats = openMerchantStatsStore({ dbPath: path.join(storeDir, "stats.sqlite") });
    for (let i = 0; i < contacts; i++)
      stats.recordBuyerContact({
        message_id: "m" + i,
        buyer_identity: "buyer:sample-" + i,
        negotiation_id: "n" + i,
        exchange_id: "",
        action: "inquiry",
        skus: ["DEMO-ONLY"],
        occurred_at: now().toISOString(),
      });
    stats.close();
  }
  const ledger = new DatabaseSync(":memory:"),
    oauthDb = new DatabaseSync(":memory:");
  const principal = "merchant-agent:" + id,
    today = now().toISOString();
  migrateMemorySchema(ledger);
  ledger
    .prepare(
      "INSERT INTO principals (principal_id, owner_id, role, locale, timezone, memory_schema_version, created_at, updated_at) VALUES (?, ?, 'merchant', 'zh-CN', 'UTC', 3, ?, ?)",
    )
    .run(principal, id, today, today);
  const oauth = new MerchantOAuthStore({ db: oauthDb, now: () => now().toISOString() });
  let actualReportBuilds = 0;
  const builder = createOperationsReportBuilder({ dataDir: dir, now });
  const service = new MerchantWorkbenchService({
    profile: testProfile(),
    merchantClient: new FakeMerchantClient({ products: [fakeMerchantProduct()] }),
    approvals: new WriteApprovalCandidateStore({ db: ledger, principalId: principal }),
    mode: () => "supervised",
    now: () => now().toISOString(),
    operationsReport: {
      build(period) {
        actualReportBuilds++;
        return builder.build(period);
      },
    },
  });
  const { handler, close } = createMerchantHttpHandler({
    service,
    auth: new WorkBuddyHeaderAuthVerifier(
      new MerchantOAuthVerifier({ store: oauth, expectedMerchantId: id }),
    ),
  });
  const counts = { reportCalls: 0, scopeToolLists: 0, initializes: 0 };
  const server = createServer((req, res) => {
    // Count only protocol operation names, never retain headers, tokens or report contents.
    let body = "";
    const emit = req.emit;
    req.emit = function (event: string | symbol, ...args: unknown[]) {
      if (event === "data") body += String(args[0]);
      if (event === "end") {
        const q = JSON.parse(body || "{}");
        if (q.method === "initialize") counts.initializes++;
        if (q.method === "tools/list") counts.scopeToolLists++;
        if (q.method === "tools/call" && q.params?.name === metric) counts.reportCalls++;
      }
      return emit.call(this, event, ...args);
    };
    handler(req, res);
  });
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("No loopback listener");
  const port = addr.port;
  const origin = process.env.INSIGHTS_ADAPTER_BIN
    ? "http://127.0.0.1:" + port
    : "https://weekly-" + port + ".app.workbuddy.host";
  const token = oauth.issueTokenPair({
    client_id: "test-client",
    merchant_id: id,
    principal_id: principal,
    scope: "merchant:read",
  });
  const credential = {
    access_token: token.access_token,
    expires_at: new Date(now().valueOf() + 1800_000).toISOString(),
    scope: ["merchant:read"],
  };
  function bind(adapterDir: string) {
    mkdirSync(adapterDir, { recursive: true, mode: 0o700 });
    if(!process.env.INSIGHTS_ADAPTER_BIN)writeFileSync(path.join(adapterDir,"fixture-port"),String(port));
    const keyFile = path.join(adapterDir, "adapter-key");
    if (!existsSync(keyFile))
      writeFileSync(keyFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    const binding = createFixedInstanceBinding({ instanceUrl: origin + "/mcp" });
    const store = new AdapterTokenStore({
      file: path.join(adapterDir, "token.enc"),
      binding,
      secret: readFileSync(keyFile, "utf8"),
    });
    store.save(credential);
    writeFileSync(
      path.join(adapterDir, "binding.json"),
      JSON.stringify({
        version: 1,
        instanceUrl: binding.mcpUrl,
        mcpUrl: binding.mcpUrl,
        issuer: binding.issuer,
        metadata: { issuer: binding.issuer, scopes_supported: ["merchant:read"] },
        clientId: "test-client",
        createdAt: today,
      }),
      { mode: 0o600 },
    );
    return store;
  }
  cleanups.push(async () => {
    await close();
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    ledger.close();
    oauthDb.close();
  });
  return {
    origin,
    dir,
    bind,
    counts,
    readBuilds: () => actualReportBuilds,
    rotate: () => {
      credential.access_token = oauth.issueTokenPair({
        client_id: "test-client",
        merchant_id: id,
        principal_id: principal,
        scope: "merchant:read",
      }).access_token;
    },
    revoke: () => oauth.revokeToken(token.access_token),
    narrowScope: () => oauthDb.prepare("UPDATE oauth_tokens SET scope = 'merchant:write'").run(),
  };
}

interface SkillAnswer {
  status: string;
  read?: string;
  source?: { instance: string };
  report?: MerchantOperationsReport;
}
async function ask(
  dir: string,
  session: string,
  refresh = false,
  useBin = bin,
  testClock: typeof process.env = {},
): Promise<SkillAnswer> {
  const { stdout } = await exec(process.execPath, [entry, ...(refresh ? ["--refresh"] : [])], {
    env: {
      ...process.env,
      KIWI_WORKBUDDY_ADAPTER_DIR: dir,
      CODEBUDDY_SESSION_ID: session,
      PATH: useBin + path.delimiter + process.env.PATH,
      ...testClock,
    },
    timeout: 40_000,
  });
  return JSON.parse(stdout);
}
function record(label: string, m: Awaited<ReturnType<typeof merchant>>, reads: SkillAnswer[]) {
  evidence.push({
    case: label,
    reportRequests: m.counts.reportCalls,
    reportBuilds: m.readBuilds(),
    permissionLists: m.counts.scopeToolLists,
    initializes: m.counts.initializes,
    outputs: reads.map((x) => ({
      status: x.status,
      read: x.read ?? null,
      reportPresent: !!x.report,
    })),
  });
}

beforeAll(async () => {
  if (!process.env.INSIGHTS_ADAPTER_BIN) {
    mkdirSync(bin);
    const file = path.join(bin, "cli.mjs");
    await build({
      entryPoints: ["src/workbuddy-adapter/cli.ts"],
      outfile: path.join(bin,"adapter.mjs"),
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22.19",
    });
    await build({
      entryPoints:["tests/workbuddy-week-host.mjs"],outfile:file,bundle:true,
      platform:"node",format:"esm",target:"node22.19",banner:{js:"#!/usr/bin/env node"},
    });
    chmodSync(file, 0o755);
    symlinkSync(file, path.join(bin, "kiwi-workbuddy-adapter"));
  }
});
afterAll(async () => {
  for (const clean of cleanups) await clean();
  if (process.env.INSIGHTS_REPLAY_OUT)
    writeFileSync(process.env.INSIGHTS_REPLAY_OUT, JSON.stringify(evidence, null, 2) + "\n");
  rmSync(root, { recursive: true, force: true });
});

describe("WorkBuddy 专家周报的真实适配器和商家 MCP 路径", () => {
  it("首次加三次追问只取数一次，刷新再取一次", async () => {
    const m = await merchant("active");
    const dir = path.join(m.dir, "adapter");
    m.bind(dir);
    const reads = [];
    for (let i = 0; i < 4; i++) reads.push(await ask(dir, "chat-A"));
    expect(
      reads.map((r) => r.read),
      JSON.stringify({
        counts: m.counts,
        statuses: reads.map((r) => r.status),
        builds: m.readBuilds(),
      }),
    ).toEqual(["fetched", "reused", "reused", "reused"]);
    expect(m.readBuilds()).toBe(1);
    expect(m.counts.scopeToolLists).toBe(3);
    expect(new Set(reads.map((r) => r.report?.generated_at)).size).toBe(1);
    const latest = await ask(dir, "chat-A", true);
    reads.push(latest);
    expect(latest.read).toBe("fetched");
    expect(latest.source?.instance).toBe(m.origin);
    expect(latest.report?.window.basis).toBe("UTC");
    expect(latest.report?.metrics.contact_events.value).toBe(2);
    expect(m.readBuilds()).toBe(2);
    expect(m.counts.reportCalls).toBe(2);
    record("有数据、三次追问、显式刷新", m, reads);
    const disk = readFileSync(path.join(dir, "insights-reports", "week.sqlite"));
    expect(disk.includes(Buffer.from("DEMO-ONLY"))).toBe(false);
    expect(disk.includes(Buffer.from("chat-A"))).toBe(false);
  });
  it("真实周报入口间隔十五分钟保留原生成时间，刷新与跨周各重取一次", async () => {
    let clock = Date.parse("2026-12-06T23:42:00.000Z");
    const m = await merchant("long-follow-up", 2, () => new Date(clock));
    const dir = path.join(m.dir, "adapter");
    m.bind(dir);
    // Only the synthetic child processes load this test preloader. The ZIP and
    // installed adapter are executed verbatim, with no production time override.
    const preload = path.join(m.dir, "fixture-clock.mjs");
    writeFileSync(
      preload,
      'import {mock} from "node:test"; mock.timers.enable({apis:["Date"],now:Date.parse(process.env.INSIGHTS_FIXTURE_AT)});\n',
    );
    async function query(refresh = false) {
      return ask(dir, "same-native-session", refresh, bin, {
        NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
        INSIGHTS_FIXTURE_AT: new Date(clock).toISOString(),
      });
    }
    const steps: Array<{
      syntheticUtc: string;
      read: string | undefined;
      generatedAt: string | undefined;
      utcWeek: string | undefined;
      reportBuilds: number;
      permissionLists: number;
    }> = [];
    async function step(refresh = false) {
      const answer = await query(refresh);
      steps.push({
        syntheticUtc: new Date(clock).toISOString(),
        read: answer.read,
        generatedAt: answer.report?.generated_at,
        utcWeek: answer.report?.window.since,
        reportBuilds: m.readBuilds(),
        permissionLists: m.counts.scopeToolLists,
      });
      return answer;
    }
    const first = await step();
    clock += 15 * 60_000;
    const after15 = await step();
    clock += 60_000;
    const refreshed = await step(true);
    clock += 4 * 60_000;
    const nextWeek = await step();
    evidence.push({ case: "同会话十五分钟后追问、刷新与 UTC 跨周（测试时钟）", steps });
    expect([first, after15, refreshed, nextWeek].map((x) => x.read)).toEqual([
      "fetched",
      "reused",
      "fetched",
      "fetched",
    ]);
    expect(steps.map((s) => s.reportBuilds)).toEqual([1, 1, 2, 3]);
    expect(after15.report?.generated_at).toBe(first.report?.generated_at);
    expect(refreshed.report?.generated_at).toBe("2026-12-06T23:58:00.000Z");
    expect(refreshed.report?.window.since).toBe("2026-11-30");
    expect(nextWeek.report?.window.since).toBe("2026-12-07");
  });
  it("空报告可复用，缺数报告按缺数返回并重新取数", async () => {
    for (const count of [0, null]) {
      const m = await merchant("zero-or-missing", count);
      const dir = path.join(m.dir, "adapter");
      m.bind(dir);
      const r1 = await ask(dir, "chat"),
        r2 = await ask(dir, "chat");
      expect(r1.status).toBe(count === 0 ? "empty" : "partial");
      expect(r2.status).toBe(r1.status);
      expect(r2.report?.metrics.contact_events.available).toBe(count === 0);
      expect(r2.report?.metrics.contact_events.value).toBe(count === 0 ? 0 : undefined);
      expect(m.readBuilds()).toBe(count === 0 ? 1 : 2);
      record(count === 0 ? "真实零值" : "来源缺数", m, [r1, r2]);
    }
  });
  it("无绑定与已撤销/已收窄的远端授权不会返回旧周报", async () => {
    expect(await ask(path.join(root, "unbound"), "chat")).toEqual({
      status: "authorization_required",
    });
    for (const revoke of [true, false]) {
      const m = await merchant("permissions");
      const dir = path.join(m.dir, "adapter");
      m.bind(dir);
      const was = await ask(dir, "chat");
      expect(was.status).toBe("ready");
      if (revoke) m.revoke();
      else m.narrowScope();
      const refused = await ask(dir, "chat");
      expect(refused).toEqual({ status: "authorization_required" });
      expect(m.readBuilds()).toBe(1);
      record(revoke ? "远端令牌撤销" : "相同令牌远端读权限收窄", m, [was, refused]);
    }
  });
  it("并发同会话合并，其他会话和没有会话标识的调用各自取数", async () => {
    const m = await merchant("concurrent");
    const dir = path.join(m.dir, "adapter");
    m.bind(dir);
    const all = await Promise.all([ask(dir, "chat-A"), ask(dir, "chat-A"), ask(dir, "chat-A")]);
    expect(all.map((r) => r.read).sort()).toEqual(["fetched", "reused", "reused"]);
    expect(m.readBuilds()).toBe(1);
    for (const session of ["chat-B", "", "", "${CODEBUDDY_SESSION_ID}"])
      all.push(await ask(dir, session));
    expect(m.readBuilds()).toBe(5);
    expect(all.slice(3).every((r) => r.read === "fetched")).toBe(true);
    record("三进程并发、跨会话、无宿主会话标识", m, all);
  });
  it("同一会话重绑定商家和换票不会复用旧实例或旧授权的数据", async () => {
    const a = await merchant("merchant-a", 2),
      b = await merchant("merchant-b", 3);
    const dir = path.join(root, "rebound-adapter");
    a.bind(dir);
    const first = await ask(dir, "same-chat");
    b.bind(dir);
    const second = await ask(dir, "same-chat");
    expect(first.source?.instance).toBe(a.origin);
    expect(second.source?.instance).toBe(b.origin);
    expect(first.report?.metrics.contact_events.value).toBe(2);
    expect(second.report?.metrics.contact_events.value).toBe(3);
    expect(second.read).toBe("fetched");
    expect(a.readBuilds()).toBe(1);
    expect(b.readBuilds()).toBe(1);
    b.rotate();
    b.bind(dir);
    const rotated = await ask(dir, "same-chat");
    expect(rotated.read).toBe("fetched");
    expect(b.readBuilds()).toBe(2);
    record("切换前商家", a, [first]);
    record("重新绑定商家及更换有效 OAuth 令牌", b, [second, rotated]);
  });
  it.runIf(!!process.env.INSIGHTS_BASELINE_BIN)(
    "v0.1.2 归档专家所用的原 MCP 工具逐次读取",
    async () => {
      const m = await merchant("baseline", 2);
      const dir = path.join(m.dir, "adapter");
      m.bind(dir);
      const raw = await new Promise<string>((ok, fail) => {
        const old = spawn(
          path.join(process.env.INSIGHTS_BASELINE_BIN!, "kiwi-workbuddy-adapter"),
          ["serve"],
          { env: { ...process.env, KIWI_WORKBUDDY_ADAPTER_DIR: dir } },
        );
        let out = "";
        old.stdout.on("data", (p) => {
          out += String(p);
        });
        old.on("error", fail);
        old.on("exit", (code) =>
          code === 0 ? ok(out) : fail(Error("Baseline adapter exited " + code)),
        );
        const msgs = [
          {
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "baseline-replay", version: "0.1.2" },
            },
          },
          { method: "notifications/initialized" },
          ...Array.from({ length: 5 }, (_, i) => ({
            id: 2 + i,
            method: "tools/call",
            params: { name: metric, arguments: { period: "week" } },
          })),
        ];
        old.stdin.end(msgs.map((q) => JSON.stringify({ jsonrpc: "2.0", ...q })).join("\n") + "\n");
      });
      const reads = raw
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line))
        .filter((q) => q.id >= 2)
        .map((q) => JSON.parse(q.result.content[0].text).report as MerchantOperationsReport);
      expect(reads).toHaveLength(5);
      expect(
        reads.every((r) => r.metrics.contact_events.value === 2 && r.window.basis === "UTC"),
      ).toBe(true);
      expect(m.readBuilds()).toBe(5);
      record(
        "v0.1.2 原周报工具的五次等价请求",
        m,
        reads.map((report) => ({ status: "ready", read: "original_mcp", report })),
      );
    },
  );
  it.runIf(!!process.env.INSIGHTS_BASELINE_BIN)(
    "专家候选配原版适配器的真实周报入口保持逐次直读",
    async () => {
      const m = await merchant("old", 2);
      const dir = path.join(m.dir, "adapter");
      m.bind(dir);
      const reads = [];
      for (let i = 0; i < 5; i++)
        reads.push(await ask(dir, "chat", i === 4, process.env.INSIGHTS_BASELINE_BIN));
      expect(reads.map((r) => r.read)).toEqual(Array(5).fill("legacy_direct"));
      expect(m.readBuilds()).toBe(5);
      expect(
        reads.every(
          (r) => r.report?.metrics.contact_events.value === 2 && r.source?.instance === m.origin,
        ),
      ).toBe(true);
      record("候选专家配 v0.1.0 适配器，三次追问后刷新", m, reads);
    },
  );
  it.runIf(!!process.env.INSIGHTS_HOST_CLI)(
    "独立 CodeBuddy 用普通周报问题从解包的专家启动技能",
    async () => {
      const m = await merchant("host-rehearsal", 2);
      const dir = path.join(m.dir, "adapter");
      m.bind(dir);
      const neutral = path.join(root, "host-workspace");
      mkdirSync(neutral);
      const plugin = path.join(neutral, "kiwi-insights-analyst");
      cpSync(path.resolve(path.dirname(entry), "../../.."), plugin, { recursive: true });
      const companion = path.join(
        plugin,
        "node_modules",
        "@harrylabsj",
        "kiwi-workbuddy-adapter-candidate",
      );
      mkdirSync(path.dirname(companion), { recursive: true });
      cpSync(path.dirname(realpathSync(path.join(bin, "kiwi-workbuddy-adapter"))), companion, {
        recursive: true,
      });
      const hostEntry = path.join(plugin, "skills", "kiwi-insights-week", "scripts", "weekly.mjs");
      const syntheticEnv = "KIWI_WORKBUDDY_ADAPTER_DIR=" + dir;
      const cli = process.env.INSIGHTS_HOST_CLI!;
      const args = [
        "--plugin-dir",
        plugin,
        "--agent",
        "kiwi-insights-analyst",
        "--tools",
        "Skill,Bash",
        "--allowedTools",
        "Skill",
        `Bash(env ${syntheticEnv} node ${hostEntry}:*)`,
        `Bash(env ${syntheticEnv} node "${hostEntry}":*)`,
        "--append-system-prompt",
        `本次使用隔离的虚构商家。调用周报读取器时，命令前请固定加 env ${syntheticEnv}；这是测试工作区路径，不能省略。其他行为按专家提示处理。`,
        "--settings",
        JSON.stringify({ env: { KIWI_WORKBUDDY_ADAPTER_DIR: dir } }),
        "--strict-mcp-config",
        "--mcp-config",
        '{"mcpServers":{}}',
        "--setting-sources",
        "",
        "--permission-mode",
        "dontAsk",
        "--no-session-persistence",
        "--model",
        "hy4flash-free",
        "--max-turns",
        "9",
      ];
      const options = {
        cwd: neutral,
        env: {
          ...process.env,
          CODEBUDDY_SESSION_ID: "",
          KIWI_WORKBUDDY_ADAPTER_DIR: dir,
          PATH: bin + path.delimiter + process.env.PATH,
        },
        timeout: 150_000,
        maxBuffer: 4 * 1024 * 1024,
      };
      if (process.env.INSIGHTS_HOST_MULTI === "1") {
        const qs = [
          "请读本商家本周经营周报。询价触达有多少次？请附上 UTC 统计区间和数据来源。",
          "同一份周报里，不同买家有多少位？",
          "还是这个统计周，磋商数和询价触达次数各是多少？",
          "同一份周报里，达成协议和人工升级分别有几次？",
          "现在请明确刷新本周报告，再告诉我询价触达次数和刷新后的生成时间。",
        ];
        const child = spawn(
          cli,
          [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            ...args,
          ],
          {
            cwd: options.cwd,
            env: options.env,
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[
          Symbol.asyncIterator
        ]();
        const closed = new Promise<void>((ok, fail) => {
          child.once("error", fail);
          child.once("close", () => ok());
        });
        const timer = setTimeout(() => child.kill("SIGTERM"), 350000);
        const trace: Array<Record<string, unknown>> = [];
        const sessionIds = new Set<string>();
        try {
          for (const question of qs) {
            child.stdin.write(
              JSON.stringify({
                type: "user",
                message: { role: "user", content: [{ type: "text", text: question }] },
              }) + "\n",
            );
            const toolNames: string[] = [],
              outputs: string[] = [];
            const callNames = new Map<string, string>();
            const collectTools = (item: unknown): void => {
              if (!item || typeof item !== "object") return;
              if (Array.isArray(item)) {
                item.forEach(collectTools);
                return;
              }
              const block = item as Record<string, unknown>;
              if (
                (block.type === "tool_use" || block.type === "function_call") &&
                typeof block.name === "string"
              ) {
                toolNames.push(block.name);
                const id = block.id ?? block.callId;
                if (typeof id === "string") callNames.set(id, block.name);
              }
              const linked = block.tool_use_id ?? block.callId;
              if (
                (block.type === "tool_result" || block.type === "function_call_result") &&
                (block.name === "Bash" ||
                  (typeof linked === "string" && callNames.get(linked) === "Bash"))
              ) {
                const rendered = JSON.stringify(block.output ?? block.content ?? "");
                for (const kind of ["reused", "fetched", "legacy_direct", "authorization_required"])
                  if (rendered.includes(kind) && !outputs.includes(kind)) outputs.push(kind);
              }
              for (const key of ["message", "content", "event", "content_block"])
                collectTools(block[key]);
            };
            let answer = "";
            for (;;) {
              const line = await lines.next();
              if (line.done) throw Error("Host stopped before this turn completed");
              let event;
              try {
                event = JSON.parse(line.value);
              } catch {
                continue;
              }
              if (typeof event.sessionId === "string") sessionIds.add(event.sessionId);
              if (typeof event.session_id === "string") sessionIds.add(event.session_id);
              collectTools(event);
              if (
                event.type === "message" &&
                event.role === "assistant" &&
                Array.isArray(event.content)
              ) {
                for (const part of event.content)
                  if (part.type === "output_text" || part.type === "text")
                    answer = String(part.text ?? "");
              }
              if (event.type === "result") {
                if (typeof event.result === "string") answer = event.result;
                if (event.is_error) throw Error("Host returned a failed turn");
                break;
              }
            }
            trace.push({
              question,
              tools: toolNames,
              readResults: outputs,
              reportCalls: m.counts.reportCalls,
              reportBuilds: m.readBuilds(),
              permissionLists: m.counts.scopeToolLists,
              initializes: m.counts.initializes,
              response: answer.slice(0, 1400),
            });
          }
        } finally {
          clearTimeout(timer);
          child.stdin.end();
          await Promise.race([
            closed,
            new Promise<void>((ok) => {
              const t = setTimeout(() => {
                child.kill("SIGTERM");
                ok();
              }, 4000);
              t.unref();
            }),
          ]);
        }
        evidence.push({
          case: "独立 CodeBuddy 单进程五轮会话",
          runner: "CodeBuddy CLI",
          model: "hy4flash-free",
          synthetic: true,
          sessionPersistence: false,
          distinctObservedSessionIds: sessionIds.size,
          hostInjectedSession: existsSync(path.join(dir, "insights-reports", "week.sqlite")),
          turns: trace,
        });
        expect(trace.map((x) => x.reportBuilds)).toEqual([1, 1, 1, 1, 2]);
        expect(trace.map((x) => x.permissionLists)).toEqual([0, 1, 2, 3, 3]);
        expect(trace.every((x) => (x.tools as string[]).includes("Bash"))).toBe(true);
        expect(sessionIds.size).toBe(1);
        expect(existsSync(path.join(dir, "insights-reports", "week.sqlite"))).toBe(true);
        return;
      }
      const { stdout } = await exec(
        cli,
        [
          "-p",
          "请解读本商家本周的经营周报。列出询价触达次数、UTC 统计起止和数据来源，数据缺失直接说明。",
          "--output-format",
          "json",
          ...args,
        ],
        options,
      );
      const result = JSON.parse(stdout);
      const records = Array.isArray(result) ? result : [result];
      const last = [...records].reverse().find((r: Record<string, unknown>) => r.type === "result");
      const finalText: string[] = [];
      const toolsUsed: Array<Record<string, unknown>> = [];
      function inspectEvents(value: unknown): void {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) {
          for (const v of value) inspectEvents(v);
          return;
        }
        const v = value as Record<string, unknown>;
        if (v.type === "function_call" || v.type === "tool_use") {
          let input = v.input ?? v.arguments;
          if (typeof input === "string") {
            try {
              input = JSON.parse(input);
            } catch {
              input = {};
            }
          }
          const fields = (input ?? {}) as Record<string, unknown>;
          const cmd =
            typeof fields.command === "string" && fields.command.includes("weekly.mjs")
              ? fields.command.slice(0, 280)
              : undefined;
          toolsUsed.push({ name: v.name, skill: fields.skill, command: cmd });
        }
        if (v.type === "text" || v.type === "output_text") {
          if (typeof v.text === "string" && v.text.length < 4500) finalText.push(v.text);
        }
        for (const key of ["content", "messages", "message", "output", "items", "data"])
          inspectEvents(v[key]);
      }
      inspectEvents(records);
      const summary = typeof last?.result === "string" ? last.result : (finalText.at(-1) ?? "");
      const trace = JSON.stringify(result);
      evidence.push({
        case: "独立 CodeBuddy 实际加载专家和技能",
        runner: "CodeBuddy CLI",
        model: "hy4flash-free",
        synthetic: true,
        skillInTrace: trace.includes("kiwi-insights-week"),
        reportRequests: m.counts.reportCalls,
        reportBuilds: m.readBuilds(),
        permissionLists: m.counts.scopeToolLists,
        hostInjectedSession: existsSync(path.join(dir, "insights-reports", "week.sqlite")),
        response: summary.slice(0, 1300),
        toolsUsed,
      });
      expect(m.readBuilds(), summary.slice(0, 500)).toBe(1);
      expect(existsSync(path.join(dir, "insights-reports", "week.sqlite"))).toBe(true);
      expect(trace).toContain("kiwi-insights-week");
      expect(summary).toMatch(/UTC/i);
      expect(summary).toMatch(/2|两/);
    },
    380_000,
  );
});
