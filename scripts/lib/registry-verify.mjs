#!/usr/bin/env node
// Shared registry download verification for the protected portfolio release
// workflow.
//
// The release pipeline never trusts registry metadata alone. Every npm / PyPI
// artifact recorded in release-manifest.json is re-downloaded from the public
// registry and its bytes are compared against:
//   1. the registry's own integrity digest (npm dist.integrity / PyPI
//      digests.sha256), which guards against a swapped registry response, and
//   2. the SHA256 recorded in the just-built release manifest, which proves the
//      registry serves exactly the bytes that were built and signed locally.
// Any mismatch is fail-closed (thrown) so the workflow stops before promotion.
//
// The pure helpers are exported so unit tests can cover path/identity parsing
// and digest verification without touching the network.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const MANIFEST_SCHEMA = "kiwi.portfolio.release-manifest.v1";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Hex-encoded SHA-256 of a Buffer. */
export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** Base64-encoded SHA-512 of a Buffer (npm SRI body without the sha512- prefix). */
export function sha512Base64(buffer) {
  return createHash("sha512").update(buffer).digest("base64");
}

/** Load and structurally validate a release-manifest.json from a release dir. */
export async function loadManifest(releaseDir) {
  const manifestPath = join(releaseDir, "release-manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.files)) {
    throw new Error(`unsupported release manifest at ${manifestPath}`);
  }
  return manifest;
}

/**
 * Parse a PyPI wheel/sdist filename into the PEP 503 normalized project name,
 * version, and artifact kind.
 *
 *   kiwi_catalog-0.1.0-py3-none-any.whl  -> { name: "kiwi-catalog", version: "0.1.0", kind: "wheel" }
 *   shopping_cli-3.0.1.tar.gz            -> { name: "shopping-cli", version: "3.0.1", kind: "sdist" }
 */
const PEP440_VERSION = /^[0-9][A-Za-z0-9.+-]*$/;

export function parsePyPiFilename(filename) {
  if (filename.endsWith(".whl")) {
    const base = filename.slice(0, -".whl".length);
    const parts = base.split("-");
    // Wheel filename layout: {distribution}-{version}(-{build})?-{python}-{abi}-{platform}.whl
    if (parts.length < 5) throw new Error(`unrecognized wheel filename: ${filename}`);
    const name = parts
      .slice(0, parts.length - 4)
      .join("-")
      .replace(/_/g, "-");
    const version = parts[parts.length - 4];
    if (!PEP440_VERSION.test(version)) throw new Error(`unrecognized wheel version in ${filename}`);
    return { name, version, kind: "wheel" };
  }
  if (filename.endsWith(".tar.gz")) {
    const base = filename.slice(0, -".tar.gz".length);
    const idx = base.lastIndexOf("-");
    if (idx <= 0) throw new Error(`unrecognized sdist filename: ${filename}`);
    const name = base.slice(0, idx).replace(/_/g, "-");
    const version = base.slice(idx + 1);
    if (!PEP440_VERSION.test(version)) throw new Error(`unrecognized sdist version in ${filename}`);
    return { name, version, kind: "sdist" };
  }
  throw new Error(`unrecognized PyPI artifact filename: ${filename}`);
}

/**
 * Parse an npm pack tarball filename into package identity. Scoped packages
 * pack as `scope-name-version.tgz`; unscoped pack as `name-version.tgz`.
 *
 *   harrylabsj-kiwi-0.6.1.tgz -> { name: "@harrylabsj/kiwi", version: "0.6.1" }
 *   lodash-4.17.21.tgz        -> { name: "lodash", version: "4.17.21" }
 */
export function parseNpmTarballFilename(filename) {
  if (!filename.endsWith(".tgz")) throw new Error(`unrecognized npm tarball filename: ${filename}`);
  const base = filename.slice(0, -".tgz".length);
  const idx = base.lastIndexOf("-");
  if (idx <= 0) throw new Error(`unrecognized npm tarball filename: ${filename}`);
  const version = base.slice(idx + 1);
  if (!/^[0-9][0-9A-Za-z.+~-]*$/.test(version)) {
    throw new Error(`unrecognized npm tarball version in ${filename}`);
  }
  const namePart = base.slice(0, idx);
  const name = namePart.includes("-") ? `@${namePart.replace("-", "/")}` : namePart;
  return { name, version };
}

/** Verify a downloaded npm tarball against registry integrity and the manifest. */
export function verifyNpmDownload(buffer, expected) {
  const { name, version } = expected.identity;
  const actualSha512 = `sha512-${sha512Base64(buffer)}`;
  if (expected.integrity && actualSha512 !== expected.integrity) {
    throw new Error(
      `npm ${name}@${version} integrity mismatch: got ${actualSha512}, expected ${expected.integrity}`,
    );
  }
  const actualSha256 = sha256Hex(buffer);
  if (expected.sha256 && actualSha256 !== expected.sha256) {
    throw new Error(
      `npm ${name}@${version} sha256 mismatch vs release manifest: got ${actualSha256}, expected ${expected.sha256}`,
    );
  }
}

/** Verify a downloaded PyPI file against PyPI JSON digest and the manifest. */
export function verifyPyPiFile(buffer, expected) {
  const { name, version, filename } = expected.identity;
  const actualSha256 = sha256Hex(buffer);
  if (expected.pypiSha256 && actualSha256 !== expected.pypiSha256) {
    throw new Error(
      `PyPI ${name}@${version} ${filename} sha256 mismatch vs PyPI JSON: got ${actualSha256}, expected ${expected.pypiSha256}`,
    );
  }
  if (expected.manifestSha256 && actualSha256 !== expected.manifestSha256) {
    throw new Error(
      `PyPI ${name}@${version} ${filename} sha256 mismatch vs release manifest: got ${actualSha256}, expected ${expected.manifestSha256}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Network / registry helpers (bounded retries, fail-closed)
// ---------------------------------------------------------------------------

const DEFAULT_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 30000;

// 发布传播延迟：registry 元数据/CDN 在 publish 后需要数秒到数分钟才可见
// （2026-08-12 v0.7.0 发布实测：verify-registry 在 npm publish 后数秒查询
// 踩 E404 假失败）。仅对「版本尚未出现」类错误做长退避重试；摘要/内容
// 不匹配是真实校验失败，必须立即 fail-closed，绝不靠重试等待。
// npm 发布后可能进入「Your package is being processed」窗口（自动化扫描/隔离），
// 期间版本查询返回 E404，实测 merchant-cloud 0.12.10 用了约 25 分钟才可见。
// 原先只等 4 分钟，导致发布后的 fail-closed 校验误报红。这里给到 ~20 分钟；
// 真正的摘要不匹配仍然立即失败（isRetryable 只认 E404 类错误）。
const PROPAGATION_DELAYS_MS = [30_000, 60_000, 60_000, 120_000, 120_000, 180_000, 300_000, 300_000];

/**
 * 对「尚未传播可见」类错误做长退避重试。isRetryable 返回 false 的错误
 * （如摘要 mismatch）立即抛出。每次尝试内部仍可用短重试处理瞬时网络错误。
 */
export async function withPropagationRetry(
  fn,
  { isRetryable, delays = PROPAGATION_DELAYS_MS, label = "registry query" } = {},
) {
  let lastError;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === delays.length) break;
      const waitMs = delays[attempt];
      console.error(
        `${label} not yet propagated (attempt ${attempt + 1}/${delays.length + 1}); retrying in ${waitMs / 1000}s`,
      );
      await sleep(waitMs);
    }
  }
  throw lastError ?? new Error(`${label} failed`);
}

/** npm publish 后版本尚未传播（E404）→ 可重试；其余错误 fail-closed。 */
function isNpmNotYetPublishedError(error) {
  const text = String(error?.stderr ?? "") + String(error?.message ?? "");
  return (
    text.includes("E404") ||
    text.includes("No match found") ||
    text.includes("is not in this registry")
  );
}

/** PyPI release JSON 在 publish 后短暂 404 → 可重试；其余错误 fail-closed。 */
function isPyPiNotYetPublishedError(error) {
  return String(error?.message ?? "").startsWith("HTTP 404");
}

/**
 * 本 run 是否真实发布了该包的新版本（publish job 的 published 输出）。
 * 只有真实发布才允许用本 run 新构建 manifest 对比 registry 字节；幂等跳过
 * 的版本（"false"）registry 上是历史 run 构建——wheel/sdist 含打包时间戳，
 * 重建不保证逐字节一致（2026-08-12 v0.7.1 发布实测：跳过的 kiwi-catalog
 * 0.2.0 重建 wheel 与昨日已发布 wheel 字节不同，manifest 对比假失败）。
 * env 缺失/其他值默认 true（strict，本地/旧流程行为不变）。
 */
export function isFreshPublish(envValue) {
  return envValue !== "false";
}

async function fetchWithRetry(url, { retries = DEFAULT_RETRIES } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} for ${url}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt === retries) break;
      await sleep(1000 * attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error(`fetch failed for ${url}`);
}

/**
 * 制品 URL（npm tarball / PyPI 文件）在传播窗口内同样会 404。
 * 2026-11-30 0.12.43 发布实测：版本元数据已可查，tarball 仍 404 数分钟；
 * 旧实现只对 fetch 做 3 次短重试（约 3 秒）就 fail-closed，发布校验误红。
 * 制品 404 一律走与元数据相同的长退避；摘要/内容不匹配仍然立即失败。
 */
const ARTIFACT_PROPAGATION_404 = /^HTTP 404 for https:\/\//;

function isArtifactNotYetPublishedError(error) {
  return ARTIFACT_PROPAGATION_404.test(String(error?.message ?? ""));
}

/** Download a URL into a Buffer with bounded short retries plus propagation backoff. */
export async function downloadBuffer(
  url,
  { retries = DEFAULT_RETRIES, delays = PROPAGATION_DELAYS_MS } = {},
) {
  const response = await withPropagationRetry(
    () => fetchWithRetry(url, { retries }),
    { isRetryable: isArtifactNotYetPublishedError, delays, label: `artifact ${url}` },
  );
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Query the npm registry for a package version's dist metadata using `npm view`.
 * Returns { tarball, integrity, version }. The metadata is cross-checked against
 * the release manifest by the caller; it is never trusted alone.
 *
 * 版本尚未传播（E404）时长退避重试（发布 CDN 传播延迟）；元数据不完整等
 * 真实错误立即 fail-closed。
 */
export async function npmRegistryMetadata(name, version) {
  return withPropagationRetry(
    () => {
      const stdout = execFileSync(
        "npm",
        ["view", `${name}@${version}`, "dist.tarball", "dist.integrity", "version", "--json"],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
      );
      const data = JSON.parse(stdout);
      // 官方 npm 对多字段精确版本查询可能返回【单元素数组】，字段为
      // 扁平点键；旧形状为【对象】（扁平点键或嵌套 dist）。规范化只接受：
      // 对象，或恰好一个对象元素的数组；空/多元素/标量/嵌套数组一律拒绝；
      // 缺失必需字段维持原 fail-closed 报文与立即失败语义（不含 E404，
      // 不进入传播重试）。
      let record = data;
      if (Array.isArray(data)) {
        if (data.length !== 1) {
          throw new Error(
            `npm view returned ${data.length} metadata records for ${name}@${version}; expected exactly one`,
          );
        }
        record = data[0];
      }
      if (record === null || typeof record !== "object" || Array.isArray(record)) {
        throw new Error(`npm view returned malformed metadata record for ${name}@${version}`);
      }
      const tarball = record["dist.tarball"] ?? record.dist?.tarball;
      const integrity = record["dist.integrity"] ?? record.dist?.integrity;
      const resolvedVersion = record.version;
      if (!tarball || !integrity || !resolvedVersion) {
        throw new Error(`npm view returned incomplete metadata for ${name}@${version}`);
      }
      return { tarball, integrity, version: resolvedVersion };
    },
    { isRetryable: isNpmNotYetPublishedError, label: `npm ${name}@${version}` },
  );
}

/** Fetch a PyPI project release JSON（404 传播延迟长退避重试；其余短重试兜底）。 */
export async function pypiMetadata(name, version) {
  const url = `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`;
  return withPropagationRetry(
    async () => {
      const response = await fetchWithRetry(url);
      const data = await response.json();
      if (!data.info || !Array.isArray(data.urls)) {
        throw new Error(`unexpected PyPI JSON for ${name}@${version}`);
      }
      return data;
    },
    { isRetryable: isPyPiNotYetPublishedError, label: `PyPI ${name}@${version}` },
  );
}

// ---------------------------------------------------------------------------
// Release channel selection (partial publishes)
// ---------------------------------------------------------------------------
// The protected workflow can publish a subset of channels. The post-publish
// verifier must then verify exactly that subset: verifying an unselected
// channel would compare this run's freshly built manifest against a registry
// version published by an older run and fail for the wrong reason.
export const RELEASE_CHANNELS = Object.freeze({
  npm: Object.freeze({ job: "publish-npm", product: "@harrylabsj/kiwi" }),
  "dsh-plugin": Object.freeze({ job: "publish-dsh-plugin", product: "@harrylabsj/kiwi-dsh-plugin" }),
  "merchant-cloud": Object.freeze({ job: "publish-kiwi-merchant-cloud", product: "@harrylabsj/kiwi-merchant-cloud" }),
  "kiwi-catalog": Object.freeze({ job: "publish-kiwi-catalog", product: "kiwi-catalog" }),
  "shopping-cli": Object.freeze({ job: "publish-shopping-cli", product: "shopping-cli" }),
});

/** Parse the workflow's `channels` input ("all" or a comma-separated list). */
export function parseReleaseChannels(input) {
  const raw = String(input ?? "").trim();
  if (raw === "" || raw === "all") return Object.keys(RELEASE_CHANNELS);
  const parts = raw.split(",").map((part) => part.trim()).filter((part) => part !== "");
  if (parts.length === 0) throw new Error(`CHANNELS_INVALID: ${raw}`);
  const unknown = parts.filter((part) => !Object.hasOwn(RELEASE_CHANNELS, part));
  if (unknown.length > 0) throw new Error(`CHANNELS_INVALID: unknown channel(s) ${unknown.join(", ")}`);
  return [...new Set(parts)];
}

/** Products whose registry downloads must be verified for the given channels. */
export function selectedProducts(channels) {
  return new Set(channels.map((channel) => RELEASE_CHANNELS[channel].product));
}

/**
 * Fail closed when a *selected* channel did not publish successfully.
 * `results` maps job id to the job's `result` (success/failure/skipped/cancelled).
 * Unselected channels are ignored on purpose: they are expected to be skipped.
 */
export function checkChannelResults({ channels, results }) {
  const problems = [];
  for (const channel of channels) {
    const { job } = RELEASE_CHANNELS[channel];
    const result = results?.[job];
    if (result !== "success") {
      problems.push(`${channel}: selected but ${job} is ${result ?? "missing"} (expected success)`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Read the package/package.json inside an npm tarball. */
export function npmTarballPackageJson(tarballPath) {
  const stdout = execFileSync("tar", ["-xOf", tarballPath, "package/package.json"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const pkg = JSON.parse(stdout);
  if (!pkg.name || !pkg.version) {
    throw new Error(`invalid package.json in ${basename(tarballPath)}`);
  }
  return { name: pkg.name, version: pkg.version };
}
