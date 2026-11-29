import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MANIFEST_SCHEMA,
  RELEASE_CHANNELS,
  checkChannelResults,
  downloadBuffer,
  isFreshPublish,
  loadManifest,
  npmRegistryMetadata,
  parseNpmTarballFilename,
  parsePyPiFilename,
  parseReleaseChannels,
  selectedProducts,
  sha256Hex,
  sha512Base64,
  verifyNpmDownload,
  verifyPyPiFile,
  withPropagationRetry,
} from "../scripts/lib/registry-verify.mjs";

// npmRegistryMetadata 通过 execFileSync("npm", …) 查询 registry；本文件
// 用可控行为替换 child_process，走真实解析/规范化/重试包装代码路径，不触网。
const execFileSyncMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFileSync: execFileSyncMock }));

describe("registry-verify pure helpers", () => {
  it("computes sha256 and sha512 digests", () => {
    const buffer = Buffer.from("kiwi");
    expect(sha256Hex(buffer)).toBe(
      "1a5afeda973d776e31d1d7266f184468f84d99bed311d88d3dcb67015934f9f9",
    );
    expect(sha512Base64(buffer)).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it("parses PyPI wheel filenames", () => {
    expect(parsePyPiFilename("kiwi_catalog-0.1.0-py3-none-any.whl")).toEqual({
      name: "kiwi-catalog",
      version: "0.1.0",
      kind: "wheel",
    });
    expect(parsePyPiFilename("shopping_cli-3.0.1-py3-none-any.whl")).toEqual({
      name: "shopping-cli",
      version: "3.0.1",
      kind: "wheel",
    });
  });

  it("parses PyPI sdist filenames", () => {
    expect(parsePyPiFilename("kiwi_catalog-0.1.0.tar.gz")).toEqual({
      name: "kiwi-catalog",
      version: "0.1.0",
      kind: "sdist",
    });
    expect(parsePyPiFilename("shopping_cli-3.0.1.tar.gz")).toEqual({
      name: "shopping-cli",
      version: "3.0.1",
      kind: "sdist",
    });
  });

  it("rejects malformed PyPI filenames", () => {
    expect(() => parsePyPiFilename("not-a-wheel.whl")).toThrow();
    expect(() => parsePyPiFilename("no-version.tar.gz")).toThrow();
    expect(() => parsePyPiFilename("random.txt")).toThrow();
  });

  it("parses npm tarball filenames (scoped and unscoped)", () => {
    expect(parseNpmTarballFilename("harrylabsj-kiwi-0.6.1.tgz")).toEqual({
      name: "@harrylabsj/kiwi",
      version: "0.6.1",
    });
    expect(parseNpmTarballFilename("lodash-4.17.21.tgz")).toEqual({
      name: "lodash",
      version: "4.17.21",
    });
  });

  it("rejects malformed npm tarball filenames", () => {
    expect(() => parseNpmTarballFilename("not-a-tarball.zip")).toThrow();
    expect(() => parseNpmTarballFilename("onlyname.tgz")).toThrow();
  });

  it("verifyNpmDownload fails closed on integrity mismatch", () => {
    const buffer = Buffer.from("bytes");
    expect(() =>
      verifyNpmDownload(buffer, {
        identity: { name: "@harrylabsj/kiwi", version: "0.6.1" },
        integrity: "sha512-Zm9hZGF9X0GvYpL4U1fZ1G0a==",
        sha256: sha256Hex(buffer),
      }),
    ).toThrow(/integrity mismatch/);
  });

  it("verifyNpmDownload fails closed on manifest sha256 mismatch", () => {
    const buffer = Buffer.from("bytes");
    expect(() =>
      verifyNpmDownload(buffer, {
        identity: { name: "@harrylabsj/kiwi", version: "0.6.1" },
        integrity: `sha512-${sha512Base64(buffer)}`,
        sha256: "0".repeat(64),
      }),
    ).toThrow(/sha256 mismatch vs release manifest/);
  });

  it("verifyNpmDownload accepts matching digests", () => {
    const buffer = Buffer.from("bytes");
    expect(() =>
      verifyNpmDownload(buffer, {
        identity: { name: "@harrylabsj/kiwi", version: "0.6.1" },
        integrity: `sha512-${sha512Base64(buffer)}`,
        sha256: sha256Hex(buffer),
      }),
    ).not.toThrow();
  });

  it("verifyPyPiFile fails closed on PyPI digest mismatch", () => {
    const buffer = Buffer.from("bytes");
    expect(() =>
      verifyPyPiFile(buffer, {
        identity: {
          name: "kiwi-catalog",
          version: "0.1.0",
          filename: "kiwi_catalog-0.1.0-py3-none-any.whl",
        },
        pypiSha256: "0".repeat(64),
        manifestSha256: sha256Hex(buffer),
      }),
    ).toThrow(/sha256 mismatch vs PyPI JSON/);
  });

  it("verifyPyPiFile fails closed on manifest sha256 mismatch", () => {
    const buffer = Buffer.from("bytes");
    expect(() =>
      verifyPyPiFile(buffer, {
        identity: {
          name: "kiwi-catalog",
          version: "0.1.0",
          filename: "kiwi_catalog-0.1.0-py3-none-any.whl",
        },
        pypiSha256: sha256Hex(buffer),
        manifestSha256: "0".repeat(64),
      }),
    ).toThrow(/sha256 mismatch vs release manifest/);
  });

  it("verifyPyPiFile accepts matching digests", () => {
    const buffer = Buffer.from("bytes");
    expect(() =>
      verifyPyPiFile(buffer, {
        identity: {
          name: "kiwi-catalog",
          version: "0.1.0",
          filename: "kiwi_catalog-0.1.0-py3-none-any.whl",
        },
        pypiSha256: sha256Hex(buffer),
        manifestSha256: sha256Hex(buffer),
      }),
    ).not.toThrow();
  });

  it("loadManifest accepts the portfolio schema and rejects others", async () => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "kiwi-registry-test-"));
    await writeFile(
      join(dir, "release-manifest.json"),
      JSON.stringify({
        schema: MANIFEST_SCHEMA,
        contract_source_commit: "0".repeat(40),
        files: [],
      }),
    );
    await expect(loadManifest(dir)).resolves.toMatchObject({ schema: MANIFEST_SCHEMA, files: [] });

    await writeFile(
      join(dir, "release-manifest.json"),
      JSON.stringify({ schema: "other", files: [] }),
    );
    await expect(loadManifest(dir)).rejects.toThrow(/unsupported release manifest/);
  });
});

describe("withPropagationRetry（发布传播延迟重试）", () => {
  const isE404 = (error: unknown) => String((error as Error)?.message ?? "").includes("E404");

  it("可重试错误在长退避后成功（版本传播可见）", async () => {
    let calls = 0;
    const result = await withPropagationRetry(
      () => {
        calls += 1;
        if (calls < 3) return Promise.reject(new Error("npm error code E404"));
        return Promise.resolve("ok");
      },
      { isRetryable: isE404, delays: [1, 1, 1], label: "test" },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("不可重试错误（如摘要 mismatch）立即 fail-closed，不重试", async () => {
    let calls = 0;
    await expect(
      withPropagationRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("sha256 mismatch vs release manifest"));
        },
        { isRetryable: isE404, delays: [1, 1, 1], label: "test" },
      ),
    ).rejects.toThrow(/sha256 mismatch/);
    expect(calls).toBe(1);
  });

  it("重试耗尽后抛出最后一次错误", async () => {
    let calls = 0;
    await expect(
      withPropagationRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error(`E404 attempt ${calls}`));
        },
        { isRetryable: isE404, delays: [1, 1], label: "test" },
      ),
    ).rejects.toThrow(/E404 attempt 3/);
    expect(calls).toBe(3); // 首次 + 2 次延迟重试
  });
});

describe("downloadBuffer（制品传播延迟）", () => {
  it("制品 URL 传播期 404 会进入长退避重试，随后成功", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls < 3) return { ok: false, status: 404 } as unknown as Response;
      return {
        ok: true,
        arrayBuffer: async () => new TextEncoder().encode("tarball-bytes").buffer,
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const buffer = await downloadBuffer(
        "https://registry.npmjs.org/@harrylabsj/kiwi/-/kiwi-1.0.0.tgz",
        { retries: 1, delays: [1, 1, 1] },
      );
      expect(buffer.toString()).toBe("tarball-bytes");
      expect(calls).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("非 404 的制品错误不进入传播重试（fail-closed）", async () => {
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return { ok: false, status: 403 } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        downloadBuffer("https://registry.npmjs.org/@harrylabsj/kiwi/-/kiwi-1.0.0.tgz", {
          retries: 1,
          delays: [1, 1, 1],
        }),
      ).rejects.toThrow(/HTTP 403/);
      expect(calls).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("isFreshPublish（幂等跳过版本的 manifest 对比豁免）", () => {
  it("仅显式 false 豁免 manifest 字节对比，其余一律 strict", () => {
    expect(isFreshPublish("false")).toBe(false); // publish job 幂等跳过
    expect(isFreshPublish("true")).toBe(true); // 本 run 真实发布
    expect(isFreshPublish(undefined)).toBe(true); // env 缺失默认 strict
    expect(isFreshPublish("")).toBe(true);
  });

  it("跳过 manifest 对比时（manifestSha256 undefined）registry 摘要仍强制校验", () => {
    const buffer = Buffer.from("bytes");
    // registry digest 匹配 + manifest 不检查 → 通过
    expect(() =>
      verifyPyPiFile(buffer, {
        identity: {
          name: "kiwi-catalog",
          version: "0.2.0",
          filename: "kiwi_catalog-0.2.0-py3-none-any.whl",
        },
        pypiSha256: sha256Hex(buffer),
        manifestSha256: undefined,
      }),
    ).not.toThrow();
    // registry digest 不匹配（防替换边界）→ 仍 fail-closed
    expect(() =>
      verifyPyPiFile(buffer, {
        identity: {
          name: "kiwi-catalog",
          version: "0.2.0",
          filename: "kiwi_catalog-0.2.0-py3-none-any.whl",
        },
        pypiSha256: "0".repeat(64),
        manifestSha256: undefined,
      }),
    ).toThrow(/sha256 mismatch vs PyPI JSON/);
  });
});

describe("npmRegistryMetadata（npm 12 元数据响应规范化）", () => {
  // 官方 npm12 对多字段精确版本查询可能返回的单元素数组原样 stdout
  // （单元素、扁平点键）；规范化必须接受它并精确保留 version/SRI/tarball。
  const NPM12_ARRAY_STDOUT = `[
  {
    "dist.tarball": "https://registry.npmjs.org/@harrylabsj/kiwi/-/kiwi-0.12.4.tgz",
    "dist.integrity": "sha512-6hC0chyepcTOdHM740UBXOa+wCGWmXV/c0NvFphl5Pu2MvjkqVV8Jbxhb/GXE/suVJEKlTcc65ErL8cB2ZRHkA==",
    "version": "0.12.4"
  }
]`;
  const EXPECTED = {
    tarball: "https://registry.npmjs.org/@harrylabsj/kiwi/-/kiwi-0.12.4.tgz",
    integrity:
      "sha512-6hC0chyepcTOdHM740UBXOa+wCGWmXV/c0NvFphl5Pu2MvjkqVV8Jbxhb/GXE/suVJEKlTcc65ErL8cB2ZRHkA==",
    version: "0.12.4",
  };

  // 显式隔离：每个用例后重置 mock 调用记录与返回值，不依赖任何全局
  // clearMocks/restoreMocks 配置（vitest.config.ts 未设置）。
  afterEach(() => {
    execFileSyncMock.mockReset();
  });

  it("npm12 单元素数组（扁平点键）→ 精确保留 version/SRI/tarball 身份", async () => {
    execFileSyncMock.mockReturnValue(NPM12_ARRAY_STDOUT);
    await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).resolves.toEqual(EXPECTED);
  });

  it("兼容旧对象形状：扁平点键与嵌套 dist 等价", async () => {
    execFileSyncMock.mockReturnValue(
      JSON.stringify({
        "dist.tarball": EXPECTED.tarball,
        "dist.integrity": EXPECTED.integrity,
        version: "0.12.4",
      }),
    );
    await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).resolves.toEqual(EXPECTED);
    execFileSyncMock.mockReturnValue(
      JSON.stringify({
        dist: { tarball: EXPECTED.tarball, integrity: EXPECTED.integrity },
        version: "0.12.4",
      }),
    );
    await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).resolves.toEqual(EXPECTED);
  });

  it("空数组 / 多元素数组 → 拒绝（expected exactly one）", async () => {
    execFileSyncMock.mockReturnValue("[]");
    await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).rejects.toThrow(
      /expected exactly one/,
    );
    execFileSyncMock.mockReturnValue(
      JSON.stringify([
        {
          "dist.tarball": EXPECTED.tarball,
          "dist.integrity": EXPECTED.integrity,
          version: "0.12.4",
        },
        {
          "dist.tarball": EXPECTED.tarball,
          "dist.integrity": EXPECTED.integrity,
          version: "0.12.4",
        },
      ]),
    );
    await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).rejects.toThrow(
      /2 metadata records/,
    );
  });

  it("标量 / null / 嵌套数组 → 拒绝（malformed）", async () => {
    for (const payload of ['"scalar"', "42", "null", '[[{"version": "0.12.4"}]]']) {
      execFileSyncMock.mockReturnValue(payload);
      await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).rejects.toThrow(
        /malformed metadata record/,
      );
    }
  });

  it("缺任一必需字段（tarball/integrity/version）→ 原 incomplete metadata fail-closed", async () => {
    for (const drop of ["dist.tarball", "dist.integrity", "version"]) {
      const record: Record<string, string> = {
        "dist.tarball": EXPECTED.tarball,
        "dist.integrity": EXPECTED.integrity,
        version: "0.12.4",
      };
      delete record[drop];
      execFileSyncMock.mockReturnValue(JSON.stringify([record]));
      await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).rejects.toThrow(
        /incomplete metadata for @harrylabsj\/kiwi@0\.12\.4/,
      );
    }
  });

  it("解析发布渠道：all / 子集 / 未知渠道拒绝", () => {
    expect(parseReleaseChannels("all")).toEqual(Object.keys(RELEASE_CHANNELS));
    expect(parseReleaseChannels("")).toEqual(Object.keys(RELEASE_CHANNELS));
    expect(parseReleaseChannels("npm,merchant-cloud")).toEqual(["npm", "merchant-cloud"]);
    expect(parseReleaseChannels("npm, npm")).toEqual(["npm"]);
    expect(() => parseReleaseChannels("npm,bogus")).toThrow(/CHANNELS_INVALID/);
  });

  it("选定渠道映射到需要回读的 registry 产品", () => {
    expect([...selectedProducts(parseReleaseChannels("npm,merchant-cloud"))].sort()).toEqual([
      "@harrylabsj/kiwi",
      "@harrylabsj/kiwi-merchant-cloud",
    ]);
    expect([...selectedProducts(["kiwi-catalog"])]).toEqual(["kiwi-catalog"]);
  });

  it("部分发布时选定渠道未成功即 fail-closed，未选渠道忽略", () => {
    const ok = checkChannelResults({
      channels: ["npm", "merchant-cloud"],
      results: {
        "publish-npm": "success",
        "publish-kiwi-merchant-cloud": "success",
        "publish-dsh-plugin": "skipped",
      },
    });
    expect(ok).toEqual({ ok: true, problems: [] });

    const bad = checkChannelResults({
      channels: ["npm", "merchant-cloud"],
      results: { "publish-npm": "success", "publish-kiwi-merchant-cloud": "skipped" },
    });
    expect(bad.ok).toBe(false);
    expect(bad.problems.join("\n")).toMatch(/merchant-cloud: selected but publish-kiwi-merchant-cloud is skipped/);
  });

  it("元数据不完整不进入传播重试（立即 fail-closed，单次查询）", async () => {
    execFileSyncMock.mockReturnValue(JSON.stringify([{ version: "0.12.4" }]));
    await expect(npmRegistryMetadata("@harrylabsj/kiwi", "0.12.4")).rejects.toThrow(
      /incomplete metadata/,
    );
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
  });
});
