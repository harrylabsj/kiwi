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

function productArgs(from: string, to: string) {
  return ["--products-file", from, "--copy-products-file", to];
}

function withProducts() {
  const current = join(root, "source-extra", "live.json");
  const saved = join(root, "snapshot-extra", "saved.json");
  for (const dir of ["source-extra", "snapshot-extra"]) mkdirSync(join(root, dir), { mode: 0o700 });
  for (const path of [current, saved]) writeFileSync(path, token, { mode: 0o600 });
  return { current, saved, args: productArgs(current, saved) };
}

it("checks the selected product source alongside both external profiles, even with stale default files", () => {
  const { profile, saved: profileCopy } = withProfiles();
  const { current, saved, args } = withProducts();
  const flags = ["--profile", profile, "--copy-profile", profileCopy, ...args];
  const before = stamps();
  const external = [profile, profileCopy, current, saved].map(p => lstatSync(p, { bigint: true }).ctimeNs);
  expect(verify(source, copy, flags)).toEqual({
    status: "matched", files: 9, private_copy: true, profile_matched: true, products_matched: true,
  });
  expect(stamps()).toEqual(before);
  expect([profile, profileCopy, current, saved].map(p => lstatSync(p, { bigint: true }).ctimeNs)).toEqual(external);
  writeFileSync(saved, "outdated");
  expect(verify()).not.toHaveProperty("products_matched");
  expect(verify(source, copy, flags)).toEqual({ status: "hold", reason: "products_changed" });
  unlinkSync(saved);
  expect(verify(source, copy, flags)).toEqual({ status: "hold", reason: "invalid_products" });
});

it("accepts a verified external pair without a default table but still requires all store databases", () => {
  const { args } = withProducts();
  for (const dir of [source, copy]) unlinkSync(join(dir, "products.json"));
  hold("missing_store_data");
  expect(verify(source, copy, args)).toEqual({ status: "matched", files: 8, private_copy: true, products_matched: true });
  for (const dir of [source, copy]) unlinkSync(join(dir, "state.sqlite"));
  expect(verify(source, copy, args)).toEqual({ status: "hold", reason: "missing_store_data" });
});

it("requires matching relative product paths and refuses mixed or reversed layouts", () => {
  const original = join(source, "products.json"), snapshot = join(copy, "products.json");
  const external = withProducts();
  expect(verify(source, copy, productArgs(original, snapshot))).toMatchObject({ status: "matched", products_matched: true });
  for (const [from, to] of [
    [original, join(copy, "merchant-identity.json")], [original, external.saved],
    [external.current, snapshot], [snapshot, original], [external.current, external.current],
  ] as const) {
    expect(verify(source, copy, productArgs(from, to))).toEqual({ status: "hold", reason: "overlap" });
  }
});

it("does not count the same files twice for profile and product coverage", () => {
  const { profile, saved } = withProfiles();
  expect(verify(source, copy, [...productArgs(profile, saved), "--profile", profile, "--copy-profile", saved]))
    .toEqual({ status: "hold", reason: "overlap" });
});

it("rejects unsafe product copies, symbolic links, hard links, empty files and missing sources", () => {
  const { current, saved, args } = withProducts();
  const invalid = { status: "hold", reason: "invalid_products" };
  chmodSync(saved, 0o644);
  expect(verify(source, copy, args)).toEqual({ status: "hold", reason: "permissions" });
  chmodSync(saved, 0o600);
  chmodSync(join(root, "snapshot-extra"), 0o755);
  expect(verify(source, copy, args)).toEqual({ status: "hold", reason: "permissions" });
  chmodSync(join(root, "snapshot-extra"), 0o700);
  writeFileSync(saved, "");
  expect(verify(source, copy, args)).toEqual(invalid);
  unlinkSync(saved);
  symlinkSync(current, saved);
  expect(verify(source, copy, args)).toEqual(invalid);
  unlinkSync(saved);
  linkSync(current, saved);
  expect(verify(source, copy, args)).toEqual(invalid);
  unlinkSync(current);
  expect(verify(source, copy, args)).toEqual(invalid);
  expect(verify(source, copy, productArgs("relative", saved))).toEqual(invalid);
});

it("rejects missing or duplicate product flags without falling back to the default table", () => {
  const { args } = withProducts();
  for (const flags of [args.slice(0, 2), args.slice(2), [...args, ...args], [...args, "--profile", token]]) {
    const out = spawnSync(process.execPath, [script, "--data-dir", source, "--copy-dir", copy, ...flags], { encoding: "utf8" });
    expect(out.status).toBe(2);
    expect(out.stdout).toBe("");
    expect(out.stderr).not.toContain(root);
    expect(out.stderr).not.toContain(token);
  }
});

it("does not accept a core database as the explicit product file", () => {
  for (const dir of [source, copy]) unlinkSync(join(dir, "products.json"));
  const args = productArgs(join(source, "state.sqlite"), join(copy, "state.sqlite"));
  expect(verify(source, copy, args)).toEqual({ status: "hold", reason: "invalid_products" });
});
