/** Private launcher integration. Reuse the deployment skill's signature, archive
 * and installed-tree checks. No install, session repair or execution authority. */
import { realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { verifyCloudSession } from "../kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/cloud-session.mjs";
import { NPM_VERSION } from "../kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-npm.mjs";

const name = "@harrylabsj/kiwi-merchant-cloud";
// The two files in kiwi-cloud-deploy/first-publish, independent of the workspace.
const placeholderSha256 = "sha256:6e04e04cee296ba41069be840b745afe2a2fdb941df0883ebc2bb8155cad864c";
const check = condition => {
  if (!condition) throw Error("RELEASE_NOT_VERIFIED");
};

export function publishedRelease(settings) {
  // Copy the approved values before the first asynchronous host operation.
  const { sessionDirectory, pythonBinary, npmBinary, version, integrity, sourceCommit, artifactSha256 } = settings ?? {};
  return async (afterConsent = false) => {
    check([sessionDirectory, pythonBinary].every(v => typeof v === "string" && isAbsolute(v)) &&
      (npmBinary === undefined || (typeof npmBinary === "string" && isAbsolute(npmBinary))) &&
      typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
      typeof integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) &&
      typeof sourceCommit === "string" && /^[a-f0-9]{40}$/.test(sourceCommit) &&
      typeof artifactSha256 === "string" && /^sha256:[a-f0-9]{64}$/.test(artifactSha256));
    const directory = join(sessionDirectory, "node_modules", name);
    check(realpathSync(sessionDirectory) === sessionDirectory && realpathSync(directory) === directory);
    // Do not pass previousVersion: a missing transaction must stop verification,
    // never create a new lock during read-only preflight.
    const result = await verifyCloudSession({
      sessionDirectory, pythonBinary, npmBinary, nodeBinary: process.execPath,
      pin: { version, integrity }, authorized: afterConsent,
    });
    const tree = result?.tree;
    check(result?.name === name && result.version === version && result.integrity === integrity &&
      result.sourceCommit === sourceCommit && result.npmVersion === NPM_VERSION &&
      result.executionAuthorized === afterConsent && !result.recovered && !result.resumed &&
      tree?.version === version && tree.sourceCommit === sourceCommit && tree.aggregate === artifactSha256 &&
      Number.isSafeInteger(tree.files) && tree.files > 0 && tree.installed?.files === tree.files &&
      Number.isSafeInteger(tree.bytes) && tree.bytes > 0 && realpathSync(directory) === directory);
    return { directory, version, artifactSha256, placeholderSha256,
      published: { sourceCommit, count:tree.files, bytes:tree.bytes } };
  };
}
