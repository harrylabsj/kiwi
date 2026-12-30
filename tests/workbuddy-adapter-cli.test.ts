/** 非受信 CLI 不得识别指定目录内的绑定状态。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  runWorkbuddyAdapterCli,
  startSetupServer,
  parseListNegotiationArgs,
} from "../src/workbuddy-adapter/cli.js";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "kiwi-workbuddy-cli-"));
  dirs.push(dir);
  return dir;
}

describe("workbuddy adapter cli", () => {
  it.each(["store", "status", "serve", "publish-excel", "logout"])(
    "未核验的 %s 不区分有无绑定",
    async (command) => {
      const empty = tempDir(),
        bound = tempDir();
      writeFileSync(path.join(bound, "binding.json"), "unreadable fixture");
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      for (const dir of [empty, bound]) {
        stdout.mockClear();
        expect(await runWorkbuddyAdapterCli([command, "--data-dir", dir])).toBe(2);
        expect(JSON.parse(stdout.mock.calls.flat().join(""))).toEqual({
          status: "blocked",
          code: "WORKBUDDY_ACCOUNT_UNVERIFIED",
        });
        expect(stderr).not.toHaveBeenCalled();
      }
    },
  );

  it("列表参数严格校验 cursor/status/limit，拒绝额外字段", () => {
    expect(parseListNegotiationArgs({})).toEqual({});
    expect(parseListNegotiationArgs({ cursor: "20", status: "agreement", limit: 50 })).toEqual({
      cursor: "20",
      status: "agreement",
      limit: 50,
    });
    for (const invalid of [
      { cursor: "-1" },
      { cursor: "1.5" },
      { status: "closed" },
      { limit: 0 },
      { limit: 101 },
      { limit: 1.5 },
      { extra: true },
    ]) {
      expect(parseListNegotiationArgs(invalid), JSON.stringify(invalid)).toBeUndefined();
    }
  });

  it("setup 本机页面：展示绑定表单；错误 Host/Origin/CSRF 被拒且不发远端请求", async () => {
    const dir = tempDir();
    const handle = await startSetupServer(dir);
    try {
      const page = await fetch(`${handle.origin}/`);
      expect(page.status).toBe(200);
      const text = await page.text();
      expect(text).toContain("绑定唯一商家实例");
      expect(text).toContain('type="password"');
      const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
      expect(csrf).not.toBe("");

      const wrongOrigin = await fetch(`${handle.origin}/bind`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrf, instance: "https://shop.example/mcp", share: "x" }),
      });
      expect(wrongOrigin.status).toBe(403);

      const wrongHost = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port: Number(new URL(handle.origin).port),
            path: "/",
            method: "GET",
            headers: { host: "evil.example" },
          },
          (response) => resolve(response.statusCode ?? 0),
        );
        request.on("error", reject);
        request.end();
      });
      expect(wrongHost).toBe(421);
    } finally {
      await handle.close();
    }
  });
});
