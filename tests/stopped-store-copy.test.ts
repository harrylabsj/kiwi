import { spawnSync } from "node:child_process";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string, source: string, copy: string;
const required = [
  "merchant-identity.json",
  "admin-credentials.json",
  "a2a-signing-key.json",
  "state.sqlite",
  "oauth.sqlite",
  "products.json",
  "merchant-enrollments.json",
];
const receipt = "excel-publications/receipts/test-private.json";
const token = "fixture-only-content";
const script = "scripts/check-stopped-store-copy.mjs";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "store-copies-")));
  source = join(root, "source");
  copy = join(root, "snapshot");
  mkdirSync(join(source, "excel-publications/receipts"), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, "empty"), { mode: 0o700 });
  for (const name of [...required, receipt])
    writeFileSync(join(source, name), token, { mode: 0o600 });
  writeFileSync(join(source, "state.sqlite-wal"), Buffer.alloc(150000, 1), { mode: 0o600 });
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      'import { copyStoppedStore } from "./scripts/fixtures/stopped-store-copy.mjs";copyStoppedStore(...process.argv.slice(1));',
      source,
      copy,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function verify(from = source, to = copy, extra: string[] = []) {
  const result = spawnSync(process.execPath, [script, "--data-dir", from, "--copy-dir", to, ...extra], {
    encoding: "utf8",
  });
  expect(result.stderr).toBe("");
  const report = JSON.parse(result.stdout);
  expect(result.status).toBe(report.status === "matched" ? 0 : 1);
  expect(result.stdout).not.toContain(root);
  expect(result.stdout).not.toContain(token);
  expect(result.stdout).not.toMatch(/[0-9a-f]{64}/);
  return report;
}
function hold(reason: string, from = source, to = copy) {
  expect(verify(from, to)).toEqual({ status: "hold", reason });
}
function stamps() {
  return [source, copy].flatMap((dir) =>
    ["", ...readdirSync(dir, { recursive: true, encoding: "utf8" })].sort().map((name) => {
      const s = lstatSync(join(dir, name), { bigint: true });
      return [name, s.ino, s.mode, s.size, s.ctimeNs, s.mtimeNs];
    }),
  );
}
it("checks an independent copy without opening SQLite or modifying files", () => {
  const before = stamps();
  expect(verify()).toEqual({ status: "matched", files: 9, private_copy: true });
  expect(stamps()).toEqual(before);
  expect(lstatSync(join(copy, "empty")).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(copy, receipt)).mode & 0o777).toBe(0o600);
});
it.each([
  ["", 0o755],
  ["excel-publications/receipts", 0o755],
  [receipt, 0o644],
] as const)("holds a non-private copy at %s", (path, mode) => {
  chmodSync(join(copy, path), mode);
  const before = stamps();
  hold("permissions");
  expect(stamps()).toEqual(before);
});
it("holds a non-private source root", () => {
  chmodSync(source, 0o755);
  hold("permissions");
});
it("compares every block of the stopped WAL", () => {
  const bytes = Buffer.alloc(150000, 1);
  bytes[149999] = 2;
  writeFileSync(join(copy, "state.sqlite-wal"), bytes);
  hold("contents_changed");
});
it("checks receipt names, missing empty directories and extra files", () => {
  const path = join(copy, receipt);
  renameSync(path, path + ".old");
  hold("file_set_changed");
  renameSync(path + ".old", path);
  writeFileSync(join(copy, "extra"), token, { mode: 0o600 });
  hold("file_set_changed");
  unlinkSync(join(copy, "extra"));
  rmSync(join(copy, "empty"), { recursive: true });
  hold("file_set_changed");
});
it("rejects matching incomplete stores", () => {
  for (const dir of [source, copy]) unlinkSync(join(dir, "oauth.sqlite"));
  hold("missing_store_data");
});
it("rejects empty core files even on both sides", () => {
  for (const dir of [source, copy]) writeFileSync(join(dir, "state.sqlite"), "");
  hold("missing_store_data");
});
it("refuses links and aliases", () => {
  const linked = join(root, "linked");
  symlinkSync(copy, linked);
  hold("invalid_directory", source, linked);
  unlinkSync(join(copy, receipt));
  symlinkSync(join(source, receipt), join(copy, receipt));
  hold("unsupported_entry");
  unlinkSync(join(copy, receipt));
  linkSync(join(source, receipt), join(copy, receipt));
  hold("unsupported_entry");
});
it("requires independent existing absolute directories", () => {
  hold("invalid_directory", "relative");
  hold("overlap", source, source);
  hold("overlap", source, join(source, "empty"));
  hold("overlap", join(copy, "empty"), copy);
  hold("unverified", source, join(root, "absent"));
});
it("rejects extra flags without echoing their values", () => {
  const result = spawnSync(
    process.execPath,
    [script, "--data-dir", source, "--copy-dir", copy, "--write", token],
    { encoding: "utf8" },
  );
  expect(result.status).toBe(2);
  expect(result.stderr).not.toContain(token);
  expect(result.stdout).toBe("");
});

function withProfiles() {
  const profile = join(root, "original.yaml");
  const saved = join(root, "backup.yaml");
  for (const path of [profile, saved]) writeFileSync(path, token, { mode: 0o600 });
  return {
    profile,
    saved,
    check: (from = profile, to = saved) =>
      verify(source, copy, ["--profile", from, "--copy-profile", to]),
  };
}
it("includes both external profiles without mutating them or reporting file digests", () => {
  const { profile, saved, check } = withProfiles();
  const files = () => [profile, saved].map(path => lstatSync(path, { bigint: true }).ctimeNs);
  const before = files();
  expect(check()).toEqual({ status: "matched", files: 9, private_copy: true, profile_matched: true });
  expect(files()).toEqual(before);
  writeFileSync(saved, "different fixture");
  expect(verify().status).toBe("matched");
  expect(check()).toEqual({ status: "hold", reason: "profile_changed" });
  writeFileSync(saved, token);
  writeFileSync(join(copy, "state.sqlite-wal"), "changed");
  expect(check()).toEqual({ status: "hold", reason: "contents_changed" });
});
it("refuses missing, relative, empty and non-independent profile files", () => {
  const { profile, saved, check } = withProfiles();
  const invalid = { status: "hold", reason: "invalid_profile" };
  expect(check("relative")).toEqual(invalid);
  expect(check(profile, profile)).toEqual({ status: "hold", reason: "overlap" });
  expect(check(profile, join(source, "products.json"))).toEqual({ status: "hold", reason: "overlap" });
  expect(check(join(copy, "products.json"))).toEqual({ status: "hold", reason: "overlap" });
  writeFileSync(saved, "");
  expect(check()).toEqual(invalid);
  unlinkSync(saved);
  expect(check()).toEqual(invalid);
  symlinkSync(profile, saved);
  expect(check()).toEqual(invalid);
  unlinkSync(saved);
  linkSync(profile, saved);
  expect(check()).toEqual(invalid);
});
it("holds a readable backup profile or non-private profile directory", () => {
  const { saved, check } = withProfiles();
  chmodSync(saved, 0o644);
  expect(check()).toEqual({ status: "hold", reason: "permissions" });
  chmodSync(saved, 0o600);
  chmodSync(root, 0o755);
  expect(check()).toEqual({ status: "hold", reason: "permissions" });
});
it("requires a pair of profile flags and never silently downgrades to state-only mode", () => {
  for (const flags of [["--profile", token], ["--copy-profile", token], ["--profile", token, "--profile", token]]) {
    const out = spawnSync(process.execPath,
      [script, "--data-dir", source, "--copy-dir", copy, ...flags], { encoding: "utf8" });
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).not.toContain(token);
  }
});
