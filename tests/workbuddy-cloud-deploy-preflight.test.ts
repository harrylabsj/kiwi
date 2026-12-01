import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const scripts = fileURLToPath(new URL(
  "../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.1/skills/kiwi-cloud-deploy/scripts/",
  import.meta.url,
));
const name = "@harrylabsj/kiwi-merchant-cloud";
const version = "0.12.43";
const bytes = Buffer.from("candidate archive test fixture");
const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
const tarball = `https://registry.npmjs.org/${name}/-/kiwi-merchant-cloud-${version}.tgz`;
const pin = { version, integrity };
const lock = { name, ...pin, tarball };
const metadata = { name, version, dist: { integrity, tarball } };
const pythonBinary = execFileSync("which", ["python3"], { encoding: "utf8" }).trim();
const directories: string[] = [];

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(tmpdir(), "kiwi-preflight-test-"));
  directories.push(directory);
  return directory;
}

function legacySession() {
  const sessionDirectory = temporaryDirectory();
  writeFileSync(path.join(sessionDirectory, "verified-download.tgz"), bytes, { mode: 0o600 });
  writeFileSync(path.join(sessionDirectory, "package.json"),
    JSON.stringify({ private: true, dependencies: { [name]: version } }), { mode: 0o600 });
  const packages = { [`node_modules/${name}`]: { version, integrity, resolved: tarball } };
  writeFileSync(path.join(sessionDirectory, "package-lock.json"), JSON.stringify({ packages }));
  return { sessionDirectory, nodeBinary: process.execPath, pythonBinary };
}

// Only replace the external CLI for tests that exercise the transaction lifecycle.
async function stubNpm() {
  const npm = await import(path.join(scripts, "deployment-npm.mjs"));
  vi.spyOn(npm, "withDeploymentNpm").mockImplementation(async (...args: unknown[]) =>
    (args[1] as (cli: string) => Promise<unknown>)("/test/npm-cli.js"));
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("WorkBuddy cloud deployment preflight", () => {
  it("keeps the standalone skill and the expert on the same deploy source", () => {
    const manifestPath = new URL("../integrations/hosts/workbuddy/release-bundle-manifest.json", import.meta.url);
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      assets: { id: string; source: string; source_version: string }[];
    };
    const skill = manifest.assets.find(a => a.id === "os_1ea25f81ce98fea3" && a.source_version === "0.3.8");
    const expert = manifest.assets.find(a => a.id === "oe_eee5ab6349f00203" && a.source_version === "0.2.1");
    expect(skill?.source).toBe(expert?.source + "/skills/kiwi-cloud-deploy");
  });

  it("distinguishes old npm JSON, a real target failure and an unverified target", async () => {
    const { checkVerifiedAudit } = await import(path.join(scripts, "provenance-policy.mjs"));
    const check = (report: object) => checkVerifiedAudit(report, name, version, "a".repeat(128));
    expect(() => check({ invalid: [], missing: [] })).toThrow("AUDIT_ATTESTATIONS_UNAVAILABLE");
    expect(() => check({ invalid: [{ name }], missing: [], verified: [] })).toThrow("AUDIT_NOT_CLEAN");
    expect(() => check({ invalid: [], missing: [], verified: [] })).toThrow("TARGET_NOT_VERIFIED");
    expect(() => check({ error: {} })).toThrow("AUDIT_OUTPUT_INVALID");
  });

  it("resolves an explicit pin only at the exact registry version and checks metadata before download", async () => {
    const { resolveCandidate } = await import(path.join(scripts, "latest-resolver.mjs"));
    const fetch = vi.fn(async (url: string) => url === tarball ? bytes : Buffer.from(JSON.stringify(metadata)));
    await expect(resolveCandidate(name, pin, fetch)).resolves.toEqual({ lock, bytes });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`, tarball,
    ]);
    fetch.mockClear();
    await expect(resolveCandidate(name, { version: "0.12.44", integrity }, fetch)).rejects.toThrow("CANDIDATE_PIN_MISMATCH");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("writes a complete pin before a stage failure and exposes its directory without granting execution", async () => {
    await stubNpm();
    const resolver = await import(path.join(scripts, "latest-resolver.mjs"));
    vi.spyOn(resolver, "resolveCandidate").mockResolvedValue({ lock, bytes });
    const provenance = await import(path.join(scripts, "published-provenance.mjs"));
    vi.spyOn(provenance, "verifyPublishedArtifact").mockRejectedValue(new Error("ATTESTATION_FETCH_FAILED"));
    const { checkCloudCandidate } = await import(path.join(scripts, "cloud-candidate-check.mjs"));
    const error = await checkCloudCandidate({
      stagingParent: temporaryDirectory(), nodeBinary: process.execPath, pythonBinary, previousVersion: "0.12.32",
    }).catch((reason: Error & { sessionDirectory: string }) => reason);
    expect(error.message).toBe("ATTESTATION_FETCH_FAILED");
    expect(JSON.parse(readFileSync(path.join(error.sessionDirectory, "transaction.json"), "utf8"))).toEqual({ format: 1, ...lock });
    expect(error.executionAuthorized).toBeUndefined();
  });

  it("recovers a pre-0.3.8 session with its independent pin and still requires a fresh audit", async () => {
    await stubNpm();
    const opts = legacySession();
    const preflight = await import(path.join(scripts, "preflight.mjs"));
    const archive = vi.spyOn(preflight, "verifyArchiveBeforeInstall").mockResolvedValue({ sourceCommit: "a".repeat(40) });
    const audit = await import(path.join(scripts, "audit-gate.mjs"));
    vi.spyOn(audit, "auditStagedPackage").mockRejectedValue(new Error("AUDIT_ATTESTATIONS_UNAVAILABLE"));
    const { verifyCloudSession } = await import(path.join(scripts, "cloud-session.mjs"));
    await expect(verifyCloudSession(opts)).rejects.toThrow("SESSION_PIN_REQUIRED");
    await expect(verifyCloudSession({ ...opts, pin, previousVersion: "0.12.44" })).rejects.toThrow("VERSION_DOWNGRADE");
    expect(existsSync(path.join(opts.sessionDirectory, "transaction.json"))).toBe(false);
    await expect(verifyCloudSession({ ...opts, pin, previousVersion: "0.12.32" })).rejects.toThrow("AUDIT_ATTESTATIONS_UNAVAILABLE");
    expect(archive).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(path.join(opts.sessionDirectory, "transaction.json"), "utf8"))).toEqual({ format: 1, ...lock });
    await expect(verifyCloudSession({ ...opts, pin: { ...pin, version: "0.12.44" }, previousVersion: "0.12.32" }))
      .rejects.toThrow("CANDIDATE_PIN_MISMATCH");
    expect(archive).toHaveBeenCalledOnce();
  });

  it("rejects changed archives, install pins and corrupt existing transactions without replacing the lock", async () => {
    const { verifyCloudSession } = await import(path.join(scripts, "cloud-session.mjs"));
    const opts = { ...legacySession(), pin, previousVersion: "0.12.32" };
    const target = path.join(opts.sessionDirectory, "transaction.json");
    writeFileSync(path.join(opts.sessionDirectory, "verified-download.tgz"), "other");
    await expect(verifyCloudSession(opts)).rejects.toThrow("INTEGRITY_MISMATCH");
    writeFileSync(path.join(opts.sessionDirectory, "verified-download.tgz"), bytes);
    writeFileSync(path.join(opts.sessionDirectory, "package-lock.json"), '{"packages":{}}');
    await expect(verifyCloudSession(opts)).rejects.toThrow("INSTALLED_LOCK_MISMATCH");
    expect(existsSync(target)).toBe(false);
    writeFileSync(target, "truncated", { mode: 0o600 });
    await expect(verifyCloudSession(opts)).rejects.toThrow("LOCK_INVALID");
    expect(readFileSync(target, "utf8")).toBe("truncated");
    writeFileSync(target, JSON.stringify({ format: 1, ...lock }));
    writeFileSync(path.join(opts.sessionDirectory, "verified-download.tgz"), "other");
    await expect(verifyCloudSession(opts)).rejects.toThrow("INTEGRITY_MISMATCH");
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ format: 1, ...lock });
  });

  it("rejects incomplete pins at the CLI before opening the original session", () => {
    const directory = temporaryDirectory();
    const args = [path.join(scripts, "cloud-session-cli.mjs"), "verify", "--session", directory,
      "--node", process.execPath, "--python", pythonBinary, "--previous", "0.12.32"];
    for (const partial of [["--version", version], ["--integrity", integrity]]) {
      const result = spawnSync(process.execPath, [...args, ...partial], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe("HOLD: CANDIDATE_PIN_REQUIRED");
      expect(existsSync(path.join(directory, "transaction.json"))).toBe(false);
    }
  });

  it("selects a pinned npm in isolation and rejects incorrect bootstrap bytes before extracting anything", async () => {
    const { withDeploymentNpm } = await import(path.join(scripts, "deployment-npm.mjs"));
    const directory = temporaryDirectory();
    // Separate host Node path from the machine's actual adjacent npm.
    const nodeBinary = path.join(directory, "node");
    writeFileSync(nodeBinary, "#!/bin/sh\nprintf 'v22.22.2\\n'\n", { mode: 0o700 });
    const old = path.join(directory, "npm10", "bin", "npm-cli.js");
    mkdirSync(path.dirname(old), { recursive: true });
    writeFileSync(old, "throw Error('npm 10 must not run the audit');");
    writeFileSync(path.join(directory, "npm10", "package.json"), '{"name":"npm","version":"10.9.7"}');
    const download = vi.fn(async () => Buffer.from("not the official npm tarball"));
    const run = vi.fn();
    await expect(withDeploymentNpm({ directory, nodeBinary, npmBinary: old }, run, download)).rejects.toThrow("NPM_TOOLCHAIN_INTEGRITY_MISMATCH");
    expect(download.mock.calls[0]).toContain("https://registry.npmjs.org/npm/-/npm-12.2.2.tgz");
    expect(run).not.toHaveBeenCalled();
    expect(existsSync(path.join(directory, "node_modules"))).toBe(false);
    writeFileSync(nodeBinary, "#!/bin/sh\nprintf 'v22.19.0\\n'\n");
    await expect(withDeploymentNpm({ directory, nodeBinary, npmBinary: old }, run, download)).rejects.toThrow("NPM_NODE_VERSION_UNSUPPORTED");
    expect(download).toHaveBeenCalledOnce();
  });

  it("serializes retries and releases the session lock after failure", async () => {
    const { withPrivateSession } = await import(path.join(scripts, "session-files.mjs"));
    const dir = temporaryDirectory();
    await expect(withPrivateSession(dir, pythonBinary, async () => {
      await expect(withPrivateSession(dir, pythonBinary, async () => true)).rejects.toThrow("SESSION_BUSY");
      throw new Error("test interrupted");
    })).rejects.toThrow("test interrupted");
    await expect(withPrivateSession(dir, pythonBinary, async () => true)).resolves.toBe(true);
  });
});
