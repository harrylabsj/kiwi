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
import { isAbsolute, join, resolve, sep } from "node:path";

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
function measure(dir, privateCopy, buffer) {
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
      entries.set(relative, hash.digest("hex"));
      files++;
    } finally {
      closeSync(fd);
    }
  }
  for (const name of [
    "merchant-identity.json",
    "admin-credentials.json",
    "a2a-signing-key.json",
    "state.sqlite",
    "oauth.sqlite",
    "products.json",
    "merchant-enrollments.json",
  ]) {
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

export function checkStoppedStoreCopy(source, copy) {
  const buffer = Buffer.alloc(128 * 1024);
  try {
    const a = root(source),
      b = root(copy);
    check(a !== b && !a.startsWith(b + sep) && !b.startsWith(a + sep), "overlap");
    const first = lstatSync(a, { bigint: true }),
      second = lstatSync(b, { bigint: true });
    check(first.dev !== second.dev || first.ino !== second.ino, "overlap");
    const original = measure(a, false, buffer);
    const backup = measure(b, true, buffer);
    original.stable();
    backup.stable();
    check(original.entries.size === backup.entries.size, "file_set_changed");
    for (const [name, digest] of original.entries) {
      check(backup.entries.has(name), "file_set_changed");
      check(backup.entries.get(name) === digest, "contents_changed");
    }
    return { status: "matched", files: original.files, private_copy: true };
  } catch (error) {
    const reasons = [
      "invalid_directory",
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
