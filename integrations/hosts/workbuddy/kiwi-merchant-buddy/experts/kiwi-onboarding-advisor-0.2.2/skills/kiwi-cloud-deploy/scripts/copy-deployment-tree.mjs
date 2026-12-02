import { chmodSync, constants, copyFileSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, utimesSync } from "node:fs";
import path from "node:path";

// Copy to a new path. A private umask must protect the containing backup without changing the published files' modes.
export function copyDeploymentTree(source, dest) {
  const stat = lstatSync(source);
  if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(source), dest);
    lutimesSync(dest, stat.atime, stat.mtime);
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(dest, { mode: 0o700 });
    for (const child of readdirSync(source)) copyDeploymentTree(path.join(source, child), path.join(dest, child));
  } else if (stat.isFile()) {
    copyFileSync(source, dest, constants.COPYFILE_EXCL);
  } else throw new Error("UNSUPPORTED_SOURCE_ENTRY");
  utimesSync(dest, stat.atime, stat.mtime);
  chmodSync(dest, stat.mode & 0o777);
}
