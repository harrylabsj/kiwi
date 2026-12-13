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

export function supportsMerchantOpening(pkg, paths) {
  return pkg.kiwiStoreOpeningProtocol === "kiwi-store-opening/1" &&
    openingModules.every(path => paths.has(path));
}
