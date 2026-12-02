#!/usr/bin/env node
import { resolveUpgradeTarget, targetGuidance } from "./resolve-upgrade-target.mjs";

const args = process.argv.slice(2);
try {
  if (args.length !== 2 && args.length !== 3) throw new Error("WORKSPACE_AND_VERIFIED_APP_ID_AND_ORIGIN_REQUIRED");
  const [appId, origin] = args.slice(-2);
  const workspace = args.length === 3 ? args[0] : process.cwd();
  const target = resolveUpgradeTarget({ workspace, appId, origin });
  console.log(JSON.stringify({ ...target, status: "local_binding_matched" }));
} catch (error) {
  console.error(JSON.stringify({ status: "binding_required", code: error.message, next: targetGuidance(error.message) }));
  process.exitCode = 1;
}
