// Isolated, stopped-store rehearsals only. No CLI or live-store selection.
// Recursive cp can create directories with 0755 even when the source is 0700.
// Make each private directory before writing its first entry, including empty ones.
import assert from "node:assert/strict";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { aggregate, inventory } from "../lib/npm-shipping.mjs";

export function copyStoppedStore(source, destination) {
  const from = realpathSync(source);
  const to = resolve(destination);
  assert.equal(from, resolve(source));
  assert.equal(realpathSync(dirname(to)), dirname(to));
  assert.ok(to !== from && !to.startsWith(from + sep));
  function copy(src, dst) {
    const info = lstatSync(src);
    assert.ok(info.isDirectory());
    mkdirSync(dst, { mode: 0o700 });
    assert.equal(lstatSync(dst).mode & 0o777, 0o700);
    for (const name of readdirSync(src)) {
      const original = join(src, name),
        target = join(dst, name);
      const stat = lstatSync(original);
      if (stat.isDirectory()) {
        copy(original, target);
        continue;
      }
      assert.ok(stat.isFile() && stat.nlink === 1);
      const fd = openSync(
        original,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const opened = fstatSync(fd);
        assert.ok(
          opened.isFile() &&
            opened.nlink === 1 &&
            opened.dev === stat.dev &&
            opened.ino === stat.ino,
        );
        writeFileSync(target, readFileSync(fd), { flag: "wx", mode: 0o600 });
        assert.equal(lstatSync(target).mode & 0o777, 0o600);
      } finally {
        closeSync(fd);
      }
    }
  }
  const before = inventory(from);
  assert.ok(before.every((row) => !row.symlink_target));
  const digest = aggregate(before);
  copy(from, to);
  assert.equal(aggregate(inventory(to)), digest);
  assert.equal(aggregate(inventory(from)), digest);
  return { files: before.length, digest };
}
