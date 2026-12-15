#!/usr/bin/env node
// Read-only. Equality of two directories does not authorize starting a store.
import { checkStoppedStoreCopy } from "./lib/stopped-store-check.mjs";
const args = process.argv.slice(2);
const pairs = new Map([
  ["--profile", ["--copy-profile", "profile", "copyProfile"]],
  ["--products-file", ["--copy-products-file", "productsFile", "copyProductsFile"]],
]);
const options = {};
let valid = args.length >= 4 && args[0] === "--data-dir" && args[2] === "--copy-dir";
for (let i = 4; valid && i < args.length; i += 4) {
  const pair = pairs.get(args[i]);
  if (!pair || i + 3 >= args.length || args[i + 2] !== pair[0] || Object.hasOwn(options, pair[1])) {
    valid = false;
    break;
  }
  options[pair[1]] = args[i + 1];
  options[pair[2]] = args[i + 3];
}
if (!valid) {
  console.error(
    "Usage: node scripts/check-stopped-store-copy.mjs --data-dir <absolute path> --copy-dir <absolute path> [--profile <absolute path> --copy-profile <absolute path>] [--products-file <absolute path> --copy-products-file <absolute path>]",
  );
  process.exitCode = 2;
} else {
  const result = checkStoppedStoreCopy(args[1], args[3], args.length === 4 ? undefined : options);
  console.log(JSON.stringify(result));
  if (result.status !== "matched") process.exitCode = 1;
}
