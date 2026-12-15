import { afterAll, afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// @ts-expect-error This checked-in JavaScript release helper is intentionally tested as an ESM module.
const { buildPortfolioReleaseIndex } = await import("../scripts/build-portfolio-release-index.mjs") as {
  buildPortfolioReleaseIndex(args: { catalog: Catalog; releaseDir: string }): Promise<ReleaseIndex>;
};
const root = fileURLToPath(new URL("..", import.meta.url));
const verifier = join(root, "scripts/verify-release-manifest.mjs");
const catalog = JSON.parse(readFileSync(join(root, "portfolio-products.json"), "utf8")) as Catalog;
const tempDirs: string[] = [];

interface Product {
  id: string;
  name: string;
  version: string;
  channel: string;
  state: string;
  artifact: string | null;
  [key: string]: unknown;
}
interface Catalog {
  schema: string;
  snapshot_date: string;
  products: Product[];
}
interface ReleaseIndex {
  schema: string;
  product_count: number;
  products: Array<{ id: string; delivery: string; artifacts: Array<{ path: string; sha256: string }> }>;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-portfolio-index-"));
  tempDirs.push(dir);
  return dir;
}

function sha(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

// Build once per suite, then exercise each failure against a fresh copy.
let previewDir: string | undefined;
function fixtureArtifacts(dir: string): void {
  for (const product of catalog.products) {
    if (product.artifact === null) continue;
    if (product.id === "workbuddy-merchant-app") {
      if (!previewDir) {
        previewDir = mkdtempSync(join(tmpdir(), "kiwi-chat-delivery-"));
        const script = join(root, "integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/portfolio-chat.mjs");
        const build = spawnSync(process.execPath, [script, previewDir], {encoding: "utf8"});
        expect(build.status, build.stderr).toBe(0);
      }
      cpSync(previewDir, join(dir, "workbuddy"), {recursive:true});
      continue;
    }
    const pattern = product.artifact.slice("release/".length);
    if (product.id === "workbuddy-merchant-connector") {
      const script = join(root, "integrations/hosts/workbuddy/package-gateway-connector.mjs");
      const build = spawnSync(process.execPath, [script, "--out", join(dir, pattern)], {encoding:"utf8"});
      expect(build.status, build.stderr).toBe(0);
      continue;
    }
    const paths = pattern.endsWith("*")
      ? product.id === "kiwi-catalog" || product.id === "shopping-cli"
        ? [pattern.slice(0, -1) + "package.whl", pattern.slice(0, -1) + "package.tar.gz"]
        : [pattern.replaceAll("*", "candidate.tgz")]
      : [pattern];
    for (const artifact of paths) {
      const file = join(dir, artifact);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${product.id}:${artifact}`);
    }
  }
}

afterAll(() => {
  if (previewDir) rmSync(previewDir, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("portfolio release index", () => {
  it("indexes all eleven forms, binds available artifacts, and validates the signed file manifest", async () => {
    const release = tempDir();
    fixtureArtifacts(release);
    const index = await buildPortfolioReleaseIndex({ catalog, releaseDir: release });
    expect(index.product_count).toBe(11);
    const buddy = index.products.find(item => item.id === "workbuddy-merchant-app")!;
    expect(buddy.artifacts).toHaveLength(11);
    expect(buddy.artifacts.some(a => a.path.endsWith("/application.json"))).toBe(true);
    expect(buddy.artifacts.filter(a => a.path.endsWith(".zip"))).toHaveLength(7);
    expect(index.products.filter((product) => product.delivery === "artifact-in-bundle")).toHaveLength(9);
    expect(index.products.filter((product) => product.delivery === "external-reference-only").map((product) => product.id).sort())
      .toEqual(["kiwi-catalog-admin", "workbuddy-kiwi-sourcing-connector"]);

    const indexText = `${JSON.stringify(index, null, 2)}\n`;
    writeFileSync(join(release, "portfolio-release-index.json"), indexText);
    const files = index.products.flatMap((product) => product.artifacts.map((artifact) => artifact.path));
    files.push("portfolio-release-index.json");
    const manifestFiles = files.sort().map((path) => {
      const content = readFileSync(join(release, path));
      return { path, sha256: sha(content) };
    });
    writeFileSync(join(release, "SHA256SUMS"), `${manifestFiles.map((file) => `${file.sha256}  ${file.path}`).join("\n")}\n`);
    writeFileSync(join(release, "release-manifest.json"), `${JSON.stringify({
      schema: "kiwi.portfolio.release-manifest.v1",
      product_index: "portfolio-release-index.json",
      files: manifestFiles,
    })}\n`);
    const result = spawnSync(process.execPath, [verifier, release], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("release manifest verified:");

    const tamperedIndex = JSON.parse(readFileSync(join(release, "portfolio-release-index.json"), "utf8")) as ReleaseIndex;
    const kiwiArtifact = tamperedIndex.products.find((product) => product.id === "kiwi")!.artifacts[0]!;
    kiwiArtifact.sha256 = "0".repeat(64);
    const tamperedText = `${JSON.stringify(tamperedIndex, null, 2)}\n`;
    writeFileSync(join(release, "portfolio-release-index.json"), tamperedText);
    const tamperedFiles = manifestFiles.map((file) => file.path === "portfolio-release-index.json"
      ? { path: file.path, sha256: sha(tamperedText) }
      : file);
    writeFileSync(join(release, "SHA256SUMS"), `${tamperedFiles.map((file) => `${file.sha256}  ${file.path}`).join("\n")}\n`);
    writeFileSync(join(release, "release-manifest.json"), `${JSON.stringify({
      schema: "kiwi.portfolio.release-manifest.v1",
      product_index: "portfolio-release-index.json",
      files: tamperedFiles,
    })}\n`);
    const tampered = spawnSync(process.execPath, [verifier, release], { encoding: "utf8" });
    expect(tampered.status).toBe(1);
    expect(tampered.stderr).toContain(`kiwi: artifact ${kiwiArtifact.path} is missing or has a different digest`);
  });

  it("rechecks the final advisor and team ZIPs even when their recorded hashes match", async () => {
    const release = tempDir();
    fixtureArtifacts(release);
    const app = catalog.products.find(p => p.id === "workbuddy-merchant-app")!;
    const folder = join(release, dirname(app.artifact!.slice("release/".length)));
    const file = join(folder, "manifest.json");
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    const index = () => buildPortfolioReleaseIndex({ catalog, releaseDir: release });
    for (const [role, entry, error] of [
      ["kiwi-onboarding-advisor", "skills/kiwi-cloud-deploy/SKILL.md", "归档内容不匹配"],
      ["kiwi-launch-team", "skills/kiwi-quote-check/scripts/check.mjs", "技能脚本不匹配"],
    ] as const) {
      const item = manifest.experts.find((x: {file: string}) => x.file.startsWith(role + "-"));
      const archive = join(folder, item.file);
      const original = readFileSync(archive);
      const scratch = tempDir();
      mkdirSync(dirname(join(scratch, entry)), {recursive:true});
      writeFileSync(join(scratch, entry), "fixture");
      const zip = spawnSync("zip", ["-q", archive, entry], {cwd:scratch, encoding:"utf8"});
      expect(zip.status, zip.stderr).toBe(0);
      item.sha256 = sha(readFileSync(archive));
      writeFileSync(file, JSON.stringify(manifest));
      await expect(index()).rejects.toThrow(error);
      writeFileSync(archive, original);
      item.sha256 = sha(original);
    }
    manifest.experts[0].scripts["skills/kiwi-quote-check/scripts/check.mjs"] = "0".repeat(64);
    writeFileSync(file, JSON.stringify(manifest));
    await expect(index()).rejects.toThrow("Advisor script inventory mismatch");
  });

  it("rejects stale Buddy drafts and mismatched app, skill and expert contents", async () => {
    const release = tempDir();
    fixtureArtifacts(release);
    const app = catalog.products.find(p => p.id === "workbuddy-merchant-app")!;
    const folder = join(release, dirname(app.artifact!.slice("release/".length)));
    const legacy = join(release, "workbuddy/kiwi-merchant-buddy-config-1.8.3.json");
    const index = () => buildPortfolioReleaseIndex({ catalog, releaseDir: release });
    writeFileSync(legacy, "{}");
    await expect(index()).rejects.toThrow("Stale or extra");
    rmSync(legacy);
    const metadata = JSON.parse(readFileSync(join(folder, "application.json"), "utf8"));
    expect(metadata.local_preview).toBe(true);
    expect(metadata.platform_import).toBe(false);
    expect(Object.keys(metadata.icons)).toHaveLength(30);
    const changes = [
      ["application.json", "Buddy preview or icons"],
      ["review.json", "Buddy routes"],
      [`kiwi-store-${metadata.store_skill}.zip`, "Store skill digest"],
      [`kiwi-onboarding-advisor-${metadata.expert_suite}.zip`, "Expert archive digest"],
    ] as const;
    for (const [file, message] of changes) {
      const path = join(folder, file);
      const bytes = readFileSync(path);
      writeFileSync(path, "{}");
      await expect(index()).rejects.toThrow(message);
      writeFileSync(path, bytes);
    }
    const manifestPath = join(folder, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.cli_sha256 = "0".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await expect(index()).rejects.toThrow("Store CLI mismatch");
    writeFileSync(join(folder, "industry-config.platform-import.json"), "{}");
    await expect(index()).rejects.toThrow("Unexpected Buddy preview files");
  });

  it("rejects an archived connector alongside the candidate or renamed as the candidate", async () => {
    const release = tempDir();
    fixtureArtifacts(release);
    const connector = catalog.products.find(product => product.id === "workbuddy-merchant-connector")!;
    const archive = join(release, connector.artifact!.slice("release/".length));
    const index = () => buildPortfolioReleaseIndex({ catalog, releaseDir: release });
    const stale = join(dirname(archive), "kiwi-merchant-gateway-connector-1.3.1.zip");
    cpSync(archive, stale);
    await expect(index()).rejects.toThrow("Stale merchant connector archive");
    rmSync(stale);
    const source = join(root, "integrations/hosts/workbuddy/kiwi-merchant-gateway-connector");
    const replacement = tempDir();
    for (const name of ["connector-meta.json", "icon.svg", "mcp.json"])
      cpSync(join(source, name), join(replacement, name));
    const mcp = JSON.parse(readFileSync(join(replacement, "mcp.json"), "utf8"));
    mcp.tools.find((tool: { name: string }) => tool.name === "kiwi_catalog_request_publish").description =
      "请到原实例工作台发布商品";
    writeFileSync(join(replacement, "mcp.json"), JSON.stringify(mcp));
    rmSync(archive);
    const pack = spawnSync("zip", ["-q", archive, "connector-meta.json", "icon.svg", "mcp.json"], { cwd: replacement });
    expect(pack.status).toBe(0);
    await expect(index()).rejects.toThrow("Merchant connector archive differs from source: mcp.json");
  });

  it("fails closed if any product declares an artifact but the bundle is missing it", async () => {
    const release = tempDir();
    fixtureArtifacts(release);
    const connector = catalog.products.find((product) => product.id === "workbuddy-merchant-connector")!;
    const artifact = connector.artifact!.slice("release/".length);
    rmSync(join(release, artifact));
    await expect(buildPortfolioReleaseIndex({ catalog, releaseDir: release }))
      .rejects.toThrow("workbuddy-merchant-connector: artifact pattern matched no files");
  });
});
