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
 * 正式制品部署后的线上验收，需核验本次发布的 Veyquo 回执。
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const script = path.join(root, "scripts/verify-release-acceptance.mjs");
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const version = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
const shoppingPin = (
  JSON.parse(readFileSync(path.join(root, "portfolio.lock.json"), "utf8")) as {
    repositories: Record<string, { commit: string }>;
  }
).repositories["shopping-cli"]?.commit;

const GOOD_HANDOFF = {
  destination_type: "external_checkout_url",
  url: "https://item.jd.com/100012043978.html",
};

function receipt(overrides: Record<string, unknown> = {}, chainOverrides: Record<string, unknown> = {}) {
  return {
    schema: "kiwi.release-acceptance/2",
    source_commit: commit,
    deployed_at: new Date(Date.now() - 120_000).toISOString(),
    started_at: new Date(Date.now() - 60_000).toISOString(),
    catalog_url: "https://catalog.kiwi.harrylabsj.com",
    merchant_id: "mkt_veyquo_A0UPvj7XuYk",
    sku: "VQ-001",
    test_marker: "【测试，请勿履约】Veyquo",
    signed_buyer: true,
    recorded_at: new Date().toISOString(),
    kiwi_version: version,
    shopping_cli_commit: shoppingPin,
    chain: {
      search: { ok: true, detail: "hit" },
      quote: { ok: true, detail: "quoted" },
      catalog_card: { ok: true },
      negotiation: { ok: true },
      preaccept: { ok: true },
      agreement_terms: { ok: true },
      agreement: { ok: true, creates_order: false, reserves_inventory: false, authorizes_payment: false },
      handoff: { ok: true, detail: "url", ...GOOD_HANDOFF },
      ...chainOverrides,
    },
    ...overrides,
  };
}

function run(value: unknown): { ok: boolean; output: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "kiwi-acceptance-"));
  try {
    const file = path.join(dir, "receipt.json");
    writeFileSync(file, JSON.stringify(value));
    try {
      const output = execFileSync(process.execPath, [script, "--file", file], { encoding: "utf8", stdio: "pipe" });
      return { ok: true, output };
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string };
      return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("release acceptance gate", () => {
  it("accepts a fresh, complete receipt for the version being released", () => {
    const result = run(receipt());
    expect(result.ok).toBe(true);
    expect(result.output).toContain("release acceptance OK");
  });

  it("rejects a stale receipt", () => {
    const old = Date.now() - 8 * 24 * 3_600_000;
    const result = run(receipt({
      deployed_at: new Date(old - 120_000).toISOString(),
      started_at: new Date(old - 60_000).toISOString(),
      recorded_at: new Date(old).toISOString(),
    }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("回执已过期");
  });

  it("rejects a chain with a failed step", () => {
    const result = run(receipt({}, { quote: { ok: false, detail: "merchant_declined:field_unsupported" } }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("链路阶段 quote 未通过");
  });

  it("rejects a handoff without a trade entry url", () => {
    const result = run(receipt({}, { handoff: { ok: true, destination_type: "external_checkout_url", url: "" } }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("包含 url");
  });

  it("rejects a receipt recorded for another kiwi version", () => {
    const result = run(receipt({ kiwi_version: "0.0.1" }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("与当前仓库");
  });

  it("rejects acceptance started before deployment", () => {
    const result = run(receipt({
      deployed_at: new Date(Date.now() - 30_000).toISOString(),
    }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("已完成的服务器部署之后");
  });

  it("rejects a receipt for another source commit", () => {
    expect(run(receipt({ source_commit: "a".repeat(40) })).output).toContain("发布 commit 不一致");
  });

  it("rejects a receipt for a different merchant fixture", () => {
    expect(run(receipt({ sku: "VQ-002" })).output).toContain("Veyquo VQ-001");
  });

  it("rejects acceptance without proof of a non-binding agreement", () => {
    const result = run(receipt({}, { agreement: { ok: true, authorizes_payment: true } }));
    expect(result.ok).toBe(false);
    expect(result.output).toContain("不授权付款");
  });

  it("rejects a missing receipt", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "kiwi-acceptance-"));
    try {
      const missing = path.join(dir, "nope.json");
      let failed = false;
      try {
        execFileSync(process.execPath, [script, "--file", missing], { encoding: "utf8", stdio: "pipe" });
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
