// Compare a stopped file-backed store with a private, independent copy.
// Do not open SQLite (even a read-only connection can change shared-memory
// files), write a manifest, log paths, or return any file or key fingerprints.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}
function root(path) {
  check(typeof path === "string" && isAbsolute(path), "invalid_directory");
  const directory = resolve(path);
  check(realpathSync(directory) === directory && directory !== sep, "invalid_directory");
  const info = lstatSync(directory, { bigint: true });
  check(info.isDirectory(), "invalid_directory");
  check(info.uid === BigInt(process.geteuid()), "wrong_owner");
  check(!(info.mode & 0o077n), "permissions");
  return directory;
}
function identity(stat) {
  return [
    stat.dev,
    stat.ino,
    stat.size,
    stat.nlink,
    stat.mode,
    stat.uid,
    stat.ctimeNs,
    stat.mtimeNs,
  ].join("/");
}
function fileDigest(path, info, buffer) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    check(before.isFile() && identity(before) === identity(info), "changed_during_check");
    const hash = createHash("sha256");
    let size = 0n;
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      size += BigInt(count);
      check(size <= before.size, "changed_during_check");
      hash.update(buffer.subarray(0, count));
    }
    check(
      size === before.size && identity(fstatSync(fd, { bigint: true })) === identity(info),
      "changed_during_check",
    );
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

const requiredState = [
  "merchant-identity.json",
  "admin-credentials.json",
  "a2a-signing-key.json",
  "state.sqlite",
  "oauth.sqlite",
  "merchant-enrollments.json",
];

// Only compare paths chosen by the operator from the effective deployment.
// The profile normally lives outside state. Products can also be external.
function selectedFile(path, privateCopy, invalid) {
  check(typeof path === "string" && isAbsolute(path) && resolve(path) === path, invalid);
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  check(info?.isFile() && info.size > 0n && info.nlink === 1n &&
    realpathSync(path) === path, invalid);
  check(info.uid === BigInt(process.geteuid()), "wrong_owner");
  if (privateCopy) {
    root(dirname(path));
    check(!(info.mode & 0o077n), "permissions");
  }
  return info;
}

function comparePair(from, to, kind, source, copy, seen, buffer) {
  const invalid = "invalid_" + kind;
  const a = selectedFile(from, false, invalid);
  const b = selectedFile(to, true, invalid);
  for (const item of [a, b]) {
    const key = item.dev + "/" + item.ino;
    check(!seen.has(key), "overlap");
    seen.add(key);
  }
  check(!from.startsWith(copy + sep) && !to.startsWith(source + sep), "overlap");
  if (from.startsWith(source + sep) || to.startsWith(copy + sep)) {
    check(kind === "products" && from.startsWith(source + sep) &&
      to === copy + from.slice(source.length), "overlap");
    check(!requiredState.includes(from.slice(source.length + 1)), "invalid_products");
  }
  check(fileDigest(from, a, buffer) === fileDigest(to, b, buffer), kind + "_changed");
  return () => {
    check(identity(a) === identity(selectedFile(from, false, invalid)) &&
      identity(b) === identity(selectedFile(to, true, invalid)), "changed_during_check");
  };
}
function measure(dir, privateCopy, buffer, productsSelected) {
  const entries = new Map();
  const stats = new Map();
  let files = 0;
  function visit(relative) {
    const path = join(dir, relative);
    const info = lstatSync(path, { bigint: true });
    check(info.uid === BigInt(process.geteuid()), "wrong_owner");
    check(info.isDirectory() || (info.isFile() && info.nlink === 1n), "unsupported_entry");
    if (!relative || privateCopy) check(!(info.mode & 0o077n), "permissions");
    stats.set(path, identity(info));
    if (info.isDirectory()) {
      entries.set(relative, "directory");
      for (const name of readdirSync(path)) visit(join(relative, name));
      return;
    }
    entries.set(relative, fileDigest(path, info, buffer));
    files++;
  }
  for (const name of productsSelected ? requiredState : [...requiredState, "products.json"]) {
    const info = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
    check(info?.isFile() && info.size > 0n, "missing_store_data");
  }
  visit("");
  return {
    entries,
    files,
    stable() {
      for (const [path, stamp] of stats)
        check(identity(lstatSync(path, { bigint: true })) === stamp, "changed_during_check");
    },
  };
}

export function checkStoppedStoreCopy(source, copy, options) {
  const buffer = Buffer.alloc(128 * 1024);
  try {
    const a = root(source),
      b = root(copy);
    check(a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep), "overlap");
    const first = lstatSync(a, { bigint: true }),
      second = lstatSync(b, { bigint: true });
    check(first.dev !== second.dev || first.ino !== second.ino, "overlap");
    const seen = new Set();
    const selected = options === undefined ? {} : options;
    const profile = Object.hasOwn(selected, "profile") || Object.hasOwn(selected, "copyProfile");
    const products = Object.hasOwn(selected, "productsFile") || Object.hasOwn(selected, "copyProductsFile");
    check(options === undefined || ((profile || products) && Object.keys(selected).every(
      key => ["profile", "copyProfile", "productsFile", "copyProductsFile"].includes(key),
    )), "invalid_selection");
    const stableProfile = profile && comparePair(selected.profile, selected.copyProfile, "profile", a, b, seen, buffer);
    const stableProducts = products && comparePair(selected.productsFile, selected.copyProductsFile, "products", a, b, seen, buffer);
    const original = measure(a, false, buffer, products);
    const backup = measure(b, true, buffer, products);
    original.stable();
    backup.stable();
    if (profile) stableProfile();
    if (products) stableProducts();
    check(original.entries.size === backup.entries.size, "file_set_changed");
    for (const [name, digest] of original.entries) {
      check(backup.entries.has(name), "file_set_changed");
      check(backup.entries.get(name) === digest, "contents_changed");
    }
    return { status: "matched", files: original.files, private_copy: true,
      ...(profile ? { profile_matched: true } : {}),
      ...(products ? { products_matched: true } : {}) };
  } catch (error) {
    const reasons = [
      "invalid_directory",
      "invalid_profile",
      "invalid_products",
      "invalid_selection",
      "products_changed",
      "profile_changed",
      "overlap",
      "wrong_owner",
      "unsupported_entry",
      "permissions",
      "missing_store_data",
      "changed_during_check",
      "file_set_changed",
      "contents_changed",
    ];
    return {
      status: "hold",
      reason: reasons.includes(error?.message) ? error.message : "unverified",
    };
  } finally {
    buffer.fill(0);
  }
}
