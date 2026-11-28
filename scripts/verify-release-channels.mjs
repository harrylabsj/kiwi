#!/usr/bin/env node
// Fail closed when a selected release channel did not publish successfully.
//
//   node scripts/verify-release-channels.mjs --channels all|npm,merchant-cloud \
//     --results <json-string-or-file>
//
// Environment fallbacks (used by the workflow): CHANNELS, NEEDS_JSON.
// NEEDS_JSON is the workflow's `toJSON(needs)` object; only each job's
// `result` (success/failure/skipped/cancelled) is used.
//
// Why: the `verify-registry` job used to be skipped whenever any publish job
// was skipped, so a partial-channel publish silently lost its fail-closed
// registry verification. The job now always runs for publish=true and this gate
// fails it when a *selected* channel did not actually publish.

import { readFileSync } from "node:fs";
import { RELEASE_CHANNELS, checkChannelResults, parseReleaseChannels } from "./lib/registry-verify.mjs";

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const args = process.argv.slice(2);
let channels;
try {
  channels = parseReleaseChannels(option(args, "--channels") ?? process.env.CHANNELS ?? "all");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
const rawResults = option(args, "--results") ?? process.env.NEEDS_JSON ?? "{}";
let parsed;
try {
  parsed = rawResults.trim().startsWith("{") ? JSON.parse(rawResults) : JSON.parse(readFileSync(rawResults, "utf8"));
} catch (error) {
  console.error(`CHANNEL_RESULTS_INVALID: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const results = {};
for (const [job, value] of Object.entries(parsed)) {
  results[job] = typeof value === "string" ? value : value?.result;
}

const { ok, problems } = checkChannelResults({ channels, results });
for (const channel of channels) {
  const { job } = RELEASE_CHANNELS[channel];
  const result = results[job] ?? "missing";
  console.log(`${result === "success" ? "ok  " : "FAIL"} ${channel} -> ${job} = ${result}`);
}
if (!ok) {
  for (const problem of problems) console.error(`CHANNEL_NOT_PUBLISHED: ${problem}`);
  process.exit(1);
}
console.log(`release channels verified: ${channels.join(",")}`);
