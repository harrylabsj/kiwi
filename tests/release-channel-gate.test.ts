/**
 * verify-registry 的渠道闸门：部分渠道发布时，选定渠道必须真的发布成功。
 * 修复的是「只要有 publish job 被 skip，verify-registry 整体被 skip」的缺陷。
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(root, "scripts/verify-release-channels.mjs");

function run(env: Record<string, string>): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [script], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { code: failure.status ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

describe("release channel gate", () => {
  it("选定的渠道全部发布成功则通过，未选渠道被 skip 不影响", () => {
    const result = run({
      CHANNELS: "npm,merchant-cloud",
      NEEDS_JSON: JSON.stringify({
        "publish-npm": { result: "success" },
        "publish-kiwi-merchant-cloud": { result: "success" },
        "publish-kiwi-catalog": { result: "skipped" },
        "publish-shopping-cli": { result: "skipped" },
      }),
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("release channels verified: npm,merchant-cloud");
  });

  it("选定渠道被 skip（例如上游失败）时 fail-closed", () => {
    const result = run({
      CHANNELS: "npm,merchant-cloud",
      NEEDS_JSON: JSON.stringify({
        "publish-npm": { result: "success" },
        "publish-kiwi-merchant-cloud": { result: "skipped" },
      }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("CHANNEL_NOT_PUBLISHED");
    expect(result.stderr).toContain("publish-kiwi-merchant-cloud is skipped");
  });

  it("全渠道发布时任一渠道失败即失败", () => {
    const result = run({
      CHANNELS: "all",
      NEEDS_JSON: JSON.stringify({
        "publish-npm": { result: "success" },
        "publish-dsh-plugin": { result: "success" },
        "publish-kiwi-merchant-cloud": { result: "success" },
        "publish-kiwi-catalog": { result: "failure" },
        "publish-shopping-cli": { result: "success" },
      }),
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("kiwi-catalog");
  });

  it("未知渠道名拒绝执行", () => {
    const result = run({ CHANNELS: "npm,nope", NEEDS_JSON: "{}" });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("CHANNELS_INVALID");
  });
});
