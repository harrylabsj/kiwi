import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Single source for the WorkBuddy cloud-deploy 0.3.9 authenticity policy.
const verifierSource =
  "integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts";
const verifierFiles = [
  "artifact.mjs",
  "audit-gate.mjs",
  "cloud_manifest.py",
  "deployment-npm.mjs",
  "inspect_cloud_cli.py",
  "install-diagnostics.mjs",
  "installed_cloud.py",
  "latest-resolver.mjs",
  "preflight.mjs",
  "provenance-policy.mjs",
  "published-provenance.mjs",
  "resource_guard.py",
  "session-files.mjs",
  "sigstore-gate.mjs",
  "transaction.mjs",
];

export function copyManagedUpgradeVerifier(root, packageRoot) {
  const destination = join(packageRoot, "app", "cloud", "managed-upgrade", "verifier");
  mkdirSync(destination, { recursive: true });
  for (const name of verifierFiles)
    cpSync(join(root, verifierSource, name), join(destination, name));
}
