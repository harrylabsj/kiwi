/**
 * 产品层 CLI 骨架测试（product-strategy rev1.1 §19 D0）。
 *
 * 覆盖：
 * - `kiwi buyer / merchant / network --help` 全部可用（命令树帮助）；
 * - 骨架命令（buyer init、merchant init/publish/listings/status、
 *   network *）输出"尚未实现（D-x）"并 fail-closed（EXIT.CONFIG）；
 * - 别名兼容：`kiwi buyer start` → chat、`kiwi merchant start` → agent
 *   serve（dispatch 层验证，不实际启动服务）；
 * - `kiwi doctor`（无 --profile）→ 三组件聚合健康 JSON 结构
 *   （kiwi / shopping_cli / kiwi_catalog；D0 最小版）；
 * - 旧命令保留：`kiwi chat --help` / `kiwi agent serve --help` 仍走全局帮助。
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { readAdminCredentials, verifyAdminPassword } from "../src/auth/merchant-sessions.js";
import { ReceiptOutbox, type OrderReceipt } from "../src/commerce/receipt/receipts.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main, resolveChatProfile } from "../src/cli.js";
import { EXIT } from "../src/exit-codes.js";

const KIWI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MERCHANT_EXAMPLE = path.join(KIWI_ROOT, "examples", "profiles", "merchant.fake.yaml");

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    stdout.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await main(argv);
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

let defaultProfileDir: string | undefined;
let merchantProfile: string;

beforeEach(() => {
  // 隔离默认 profile：`kiwi merchant/buyer init` 的 CLI 路径（run([...])）会写
  // 默认 profile，测试不得污染真实 ~/.kiwi/kiwi.yaml（历史教训）。
  defaultProfileDir = mkdtempSync(path.join(tmpdir(), "kiwi-default-profile-"));
  process.env.KIWI_DEFAULT_PROFILE = path.join(defaultProfileDir, "kiwi.yaml");
  // loadProfile tightens permissions. Never change the example shipped by npm pack.
  merchantProfile = path.join(defaultProfileDir, "merchant.fake.yaml");
  copyFileSync(MERCHANT_EXAMPLE, merchantProfile);
});

afterEach(() => {
  delete process.env.KIWI_DEFAULT_PROFILE;
  if (defaultProfileDir !== undefined) {
    rmSync(defaultProfileDir, { recursive: true, force: true });
  }
});

describe("product CLI command tree (D0)", () => {
  it("buyer start must not inherit a merchant default profile", () => {
    const profile = resolveChatProfile(undefined, "buyer", merchantProfile);
    expect(profile.role).toBe("buyer");
    expect(profile.agent_id).toBe("kiwi-assistant");
  });

  it("buyer start rejects an explicitly supplied merchant profile", () => {
    expect(() => resolveChatProfile(merchantProfile, "buyer", merchantProfile)).toThrow(
      /buyer.*profile.*merchant|role.*merchant/i,
    );
  });

  it("buyer start fails closed before opening a merchant chat", async () => {
    const { code, stderr } = await run(["buyer", "start", "--profile", merchantProfile]);
    expect(code).toBe(EXIT.CONFIG);
    expect(stderr).toMatch(/当前 profile 的 role 是 merchant/);
  });

  it("kiwi buyer --help prints the buyer tree", async () => {
    const { code, stdout } = await run(["buyer", "--help"]);
    expect(code).toBe(EXIT.OK);
    expect(stdout).toContain("kiwi buyer");
    expect(stdout).toContain("buyer start");
    expect(stdout).toContain("D4");
  });

  it("kiwi merchant --help prints the merchant tree", async () => {
    const { code, stdout } = await run(["merchant", "--help"]);
    expect(code).toBe(EXIT.OK);
    expect(stdout).toContain("kiwi merchant");
    expect(stdout).toContain("merchant start");
    expect(stdout).toContain("merchant publish");
  });

  it("inspects an existing merchant outbox across all scopes and requeues blocked receipts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kiwi-outbox-cli-"));
    const dbPath = path.join(dir, "a2a", "commerce-receipt-outbox.sqlite");
    const cmd = ["merchant", "receipt-outbox", "--data-dir", dir];
    const now = () => "2026-11-08T04:00:00.000Z";
    try {
      mkdirSync(path.dirname(dbPath));
      expect((await run([...cmd, "status"])).code).toBe(EXIT.CONFIG);
      expect((await run([...cmd, "retry", "event-a"])).code).toBe(EXIT.CONFIG);
      expect(existsSync(dbPath)).toBe(false);
      const receipt: OrderReceipt = { event_id: "event-a", event_type: "merchant_order_created",
        merchant_id: "merchant-a", occurred_at: now(), order_channel: "fixture", order_ref: "unprinted-fixture-order",
        order_evidence: { checkout_session_ref: "fixture" } };
      for (const [reporterScope, eventId] of [["", "event-a"], ["other", "event-b"]] as const) {
        const outbox = new ReceiptOutbox({ dbPath, now, reporterScope });
        try {
          outbox.enqueue({ ...receipt, event_id: eventId });
          outbox.markBlocked(eventId, "unprinted-fixture-error");
        } finally { outbox.close(); }
      }
      const status = await run([...cmd, "status"]);
      expect(status.code).toBe(EXIT.OK);
      // 巡检覆盖全部 scope：runtime 使用非空 scope 时 CLI 不再误报 pending: 0。
      expect(JSON.parse(status.stdout)).toEqual({ ok: true, pending: 0, blocked: 2, blocked_event_ids: ["event-a", "event-b"] });
      expect((await run([...cmd, "retry", "event-b"])).code).toBe(EXIT.OK);
      expect((await run([...cmd, "retry", "event-a"])).code).toBe(EXIT.OK);
      expect((await run([...cmd, "retry", "event-a"])).code).toBe(EXIT.CONFIG);
      expect(JSON.parse((await run([...cmd, "status"])).stdout)).toEqual({ ok: true, pending: 2, blocked: 0, blocked_event_ids: [] });
      const other = new ReceiptOutbox({ dbPath, now, reporterScope: "other" });
      try { expect(other.blockedEventIds()).toEqual([]); } finally { other.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("kiwi network --help prints the network tree", async () => {
    const { code, stdout } = await run(["network", "--help"]);
    expect(code).toBe(EXIT.OK);
    expect(stdout).toContain("kiwi network");
  });

  it("bare group prints its help too", async () => {
    const buyer = await run(["buyer"]);
    expect(buyer.code).toBe(EXIT.OK);
    expect(buyer.stdout).toContain("kiwi buyer");
    const merchant = await run(["merchant"]);
    expect(merchant.code).toBe(EXIT.OK);
    expect(merchant.stdout).toContain("kiwi merchant");
  });

  it("skeleton commands fail closed with D-target hints", async () => {
    for (const argv of [
      ["merchant", "listings"],
      ["merchant", "status"],
      ["network", "status"],
    ]) {
      const { code, stderr } = await run(argv);
      expect(code).toBe(EXIT.CONFIG);
      expect(stderr).toContain("尚未实现");
    }
  });

  it("merchant publish (D2) validates required config instead of not-implemented", async () => {
    // 缺 --profile：走 profile 校验路径（不是"尚未实现"）
    const { code, stderr } = await run(["merchant", "publish"]);
    expect(code).toBe(EXIT.CONFIG);
    expect(stderr).not.toContain("尚未实现");
    expect(stderr).toContain("--profile");
  });

  it("merchant init (D1) uses defaults when no identity flags are supplied", async () => {
    const originalCwd = process.cwd();
    const isolatedCwd = mkdtempSync(path.join(tmpdir(), "kiwi-init-defaults-"));
    process.chdir(isolatedCwd);
    try {
      const { code, stderr, stdout } = await run(["merchant", "init", "--no-install"]);
      expect(code).toBe(EXIT.OK);
      expect(stdout).toContain("profile_path");
      const generatedId = JSON.parse(stdout).agent_id;
      expect(generatedId).toMatch(/^merchant-[a-f0-9]{24}$/);
      expect(stderr).toContain(`本次自动生成商家号 ${generatedId}`);
      expect(stderr).not.toContain("尚未实现");
    } finally {
      process.chdir(originalCwd);
      rmSync(isolatedCwd, { recursive: true, force: true });
    }
  });

  it("merchant init accepts --merchant-id / --name flags (D1 flag 解析回归)", async () => {
    // 历史教训：help 文案承诺的 flag 从未被 parseArgs 解析，按 help 执行
    // 100% "Unknown argument"。两种形式（空格 / =）都必须真实生成 profile。
    const out1 = path.join(mkdtempSync(path.join(tmpdir(), "kiwi-init-")), "merchant-1.yaml");
    const first = await run([
      "merchant", "init",
      "--merchant-id", "seller-b-flag",
      "--name", "商家B",
      "--output", out1,
    ]);
    expect(first.stderr).not.toContain("Unknown argument");
    expect(first.stderr).not.toContain("尚未实现");
    expect(first.code).toBe(EXIT.OK);
    expect(existsSync(out1)).toBe(true);

    const out2 = path.join(mkdtempSync(path.join(tmpdir(), "kiwi-init-")), "merchant-2.yaml");
    const second = await run([
      "merchant", "init",
      "--merchant-id=seller-c-flag",
      "--name=商家C",
      "--output", out2,
    ]);
    expect(second.stderr).not.toContain("Unknown argument");
    expect(second.code).toBe(EXIT.OK);
    expect(existsSync(out2)).toBe(true);

    // 清理 init 生成的数据目录（.kiwi/agents/<agent_id>，gitignored 但测试不留痕）
    rmSync(path.join(process.cwd(), ".kiwi", "agents", "seller-b-flag"), {
      recursive: true,
      force: true,
    });
    rmSync(path.join(process.cwd(), ".kiwi", "agents", "seller-c-flag"), {
      recursive: true,
      force: true,
    });
  });

  it("legacy commands stay reachable through the global help", async () => {
    const chat = await run(["chat", "--help"]);
    expect(chat.code).toBe(EXIT.OK);
    expect(chat.stdout).toContain("kiwi chat");
    const serve = await run(["agent", "serve", "--help"]);
    expect(serve.code).toBe(EXIT.OK);
    expect(serve.stdout).toContain("agent serve");
  });
});

describe("kiwi merchant admin-passwd", () => {
  it("sets and resets via env password; reset requires --force", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kiwi-admin-passwd-"));
    const previous = process.env.KIWI_MERCHANT_ADMIN_PASSWORD;
    try {
      process.env.KIWI_MERCHANT_ADMIN_PASSWORD = "first-password";
      const first = await run([
        "merchant", "admin-passwd", "--profile", merchantProfile, "--data-dir", dir,
      ]);
      expect(first.code).toBe(EXIT.OK);
      const initial = readAdminCredentials(dir);
      expect(initial).toBeDefined();
      expect(verifyAdminPassword("first-password", initial!.password_hash)).toBe(true);

      // 不带 --force 的重置被拒绝，旧口令仍有效。
      process.env.KIWI_MERCHANT_ADMIN_PASSWORD = "second-password";
      const refused = await run([
        "merchant", "admin-passwd", "--profile", merchantProfile, "--data-dir", dir,
      ]);
      expect(refused.code).toBe(EXIT.CONFIG);
      expect(verifyAdminPassword("first-password", readAdminCredentials(dir)!.password_hash)).toBe(true);

      const reset = await run([
        "merchant", "admin-passwd", "--profile", merchantProfile, "--data-dir", dir, "--force",
      ]);
      expect(reset.code).toBe(EXIT.OK);
      expect(verifyAdminPassword("second-password", readAdminCredentials(dir)!.password_hash)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.KIWI_MERCHANT_ADMIN_PASSWORD;
      else process.env.KIWI_MERCHANT_ADMIN_PASSWORD = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed without env password in a non-interactive run", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kiwi-admin-passwd-"));
    const previous = process.env.KIWI_MERCHANT_ADMIN_PASSWORD;
    try {
      delete process.env.KIWI_MERCHANT_ADMIN_PASSWORD;
      const result = await run([
        "merchant", "admin-passwd", "--profile", merchantProfile, "--data-dir", dir,
      ]);
      expect(result.code).toBe(EXIT.CONFIG);
      expect(result.stderr).toContain("KIWI_MERCHANT_ADMIN_PASSWORD");
    } finally {
      if (previous !== undefined) process.env.KIWI_MERCHANT_ADMIN_PASSWORD = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("kiwi catalog serve (CURRENT-DOCS v0.7.0)", () => {
  it("without subcommand prints usage and fails closed", async () => {
    const { code, stderr } = await run(["catalog"]);
    expect(code).toBe(EXIT.CONFIG);
    expect(stderr).toContain("usage: kiwi catalog serve");
  });

  it("serve without installed kiwi-catalog-api fails closed with install hint", async () => {
    // 测试环境无 kiwi-catalog-api 二进制 → ENOENT → 引导安装提示
    const { code, stderr } = await run(["catalog", "serve", "--db", "/tmp/catalog.sqlite"]);
    expect(code).toBe(EXIT.CONFIG);
    expect(stderr).toContain("kiwi-catalog");
    expect(stderr).toContain("pip install");
  });
});

describe("kiwi doctor aggregate (D0)", () => {
  it("without --profile prints three-component health JSON", async () => {
    const { code, stdout } = await run(["doctor"]);
    expect(stdout).toContain('"kiwi"');
    expect(stdout).toContain('"shopping_cli"');
    expect(stdout).toContain('"kiwi_catalog"');
    expect(stdout).toContain('"ok"');
    // 结构正确即可：本机可能无 shopping / catalog 不可达 → CONFIG 也算通过
    expect([EXIT.OK, EXIT.CONFIG]).toContain(code);
  });

  it("with --profile keeps the profile doctor path", async () => {
    const { stdout } = await run(["doctor", "--profile", "nonexistent.yaml"]);
    // profile doctor 对不存在 profile 报错（走既有路径，不进入聚合）
    expect(stdout).not.toContain('"shopping_cli"');
  });
});
