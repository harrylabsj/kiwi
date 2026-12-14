// Check only packaging compatibility, after the caller authenticates the release.
// Version numbers alone cannot distinguish a release from a development build.
export const openingModules = Object.freeze([
  "app/cloud/bootstrap.js",
  "app/cloud/conversation-install.js",
  "app/cloud/opening-artifact.js",
  "app/cloud/opening-request.js",
  "app/cloud/store-opening.js",
  "app/cloud/merchant-excel.js",
]);

export const verifierFiles = Object.freeze([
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
]);

const devices = [
  "app/cloud/first-device.js",
  "app/cloud/device-authority.js",
  "app/cloud/receive-device-decision.js",
  "app/cloud/device-continuity.js",
  "app/cloud/managed-upgrade/ipc.js",
];
const managed = [
  ...["approval-check", "artifacts", "ipc", "provision", "supervisor", "workbuddy-identity"]
    .map(name => "app/cloud/managed-upgrade/" + name + ".js"),
  ...verifierFiles.map(name => "app/cloud/managed-upgrade/verifier/" + name),
];

// A package must deliver every capability it advertises. Legacy packages
// without the optional protocols are not required to contain those resources.
export function supportsMerchantOpening(pkg, paths) {
  if (pkg.kiwiStoreOpeningProtocol !== "kiwi-store-opening/1" ||
      !paths.has("app/cloud/main.js") || !paths.has("scripts/merchant-opening-package.mjs") ||
      !openingModules.every(name => paths.has(name))) return false;
  if (Object.hasOwn(pkg, "kiwiDeviceAuthorityProtocol") &&
      (pkg.kiwiDeviceAuthorityProtocol !== "kiwi.owner-device-decision.v1" ||
       !devices.every(name => paths.has(name)))) return false;
  if (Object.hasOwn(pkg, "kiwiManagedUpgradeProtocol") || Object.hasOwn(pkg, "kiwiManagedUpgradeStorageEpoch")) {
    return pkg.kiwiManagedUpgradeProtocol === "kiwi-managed-upgrade/1" &&
      pkg.kiwiManagedUpgradeStorageEpoch === 1 && managed.every(name => paths.has(name));
  }
  return true;
}
