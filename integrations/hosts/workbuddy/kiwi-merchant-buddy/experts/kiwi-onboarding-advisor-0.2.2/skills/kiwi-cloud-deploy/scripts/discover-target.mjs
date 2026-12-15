#!/usr/bin/env node
import { discoverUpgradeTarget, checkCatalogInstallation, targetGuidance } from "./resolve-upgrade-target.mjs";

const args = process.argv.slice(2);
try {
  let catalogFile;
  const flag = args.indexOf("--catalog-installation");
  if (flag >= 0) {
    catalogFile = args[flag + 1];
    args.splice(flag, 2);
    if (!catalogFile) throw new Error("CATALOG_INSTALLATION_INVALID");
  }
  if (args.length !== 2 && args.length !== 3) throw new Error("WORKSPACE_AND_VERIFIED_APP_ID_AND_ORIGIN_REQUIRED");
  const [appId, origin] = args.slice(-2);
  const workspace = args.length === 3 ? args[0] : process.cwd();
  const target = discoverUpgradeTarget({ workspace, appId, origin });
  checkCatalogInstallation(catalogFile, target);
  console.log(JSON.stringify({ ...target, status: target.local_program === "absent" ? "config_restored" : "local_binding_matched" }));
} catch (error) {
  console.error(JSON.stringify({ status: "binding_required", code: error.message, next: targetGuidance(error.message) }));
  process.exitCode = 1;
}
