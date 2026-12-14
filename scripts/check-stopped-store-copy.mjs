#!/usr/bin/env node
// Read-only. Equality of two directories does not authorize starting a store.
import { checkStoppedStoreCopy } from "./lib/stopped-store-check.mjs";
const args = process.argv.slice(2);
if (args.length !== 4 || args[0] !== "--data-dir" || args[2] !== "--copy-dir") {
  console.error(
    "Usage: node scripts/check-stopped-store-copy.mjs --data-dir <absolute path> --copy-dir <absolute path>",
  );
  process.exitCode = 2;
} else {
  const result = checkStoppedStoreCopy(args[1], args[3]);
  console.log(JSON.stringify(result));
  if (result.status !== "matched") process.exitCode = 1;
}
