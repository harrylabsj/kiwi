import { cpSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { verifierFiles } from "./lib/merchant-opening-package.mjs";

// Single source for the WorkBuddy cloud-deploy 0.3.9 authenticity policy.
const verifierSource =
  "integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts";

export function copyManagedUpgradeVerifier(root, packageRoot) {
  const destination = join(packageRoot, "app", "cloud", "managed-upgrade", "verifier");
  mkdirSync(destination, { recursive: true });
  for (const name of verifierFiles)
    cpSync(join(root, verifierSource, name), join(destination, name));
}
