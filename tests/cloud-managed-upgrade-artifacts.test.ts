import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { managedUpgradeFailure } from "../src/cloud/managed-upgrade/artifacts.js";

// Use the production packaging helper in the temporary npm bundle.
const repository = fileURLToPath(new URL("../", import.meta.url));
const copyHelper = new URL("../scripts/copy-managed-upgrade-verifier.mjs", import.meta.url);

function fixtureReceipt(root: string, epoch?: number, slot = "1") {
  const version = "0.12.44";
  const sourceCommit = "a".repeat(40);
  const archive = "test archive bytes for the offline seal check";
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const identity = `00000000-0000-0000-0000-00000000000${slot}`;
  const session = join(root, version, identity);
  const release = join(session, "release");
  const entrypoint = join(release, "package/index.js");
  mkdirSync(join(release, "package"), { mode: 0o700, recursive: true });
  writeFileSync(join(session, "verified-download.tgz"), archive, { mode: 0o600 });
  const files = [
    ["package/index.js", "export {};\n"],
    [
      "package/package.json",
      JSON.stringify({
        name: "@harrylabsj/kiwi-merchant-cloud",
        version,
        kiwiManagedUpgradeProtocol: "kiwi-managed-upgrade/1",
        kiwiManagedUpgradeStorageEpoch: epoch,
      }),
    ],
  ] as const;
  const seal = createHash("sha256").update(JSON.stringify([version, integrity, sourceCommit]));
  for (const directory of ["", "package"]) {
    chmodSync(join(release, directory), 0o700);
    seal.update(JSON.stringify([directory, "dir", 0o700]));
  }
  for (const [file, bytes] of files) {
    writeFileSync(join(release, file), bytes, { mode: 0o600 });
    seal.update(
      JSON.stringify([
        file,
        "file",
        0o600,
        Buffer.byteLength(bytes),
        createHash("sha256").update(bytes).digest("hex"),
      ]),
    );
  }
  return {
    artifact: { version, sourceCommit, integrity, handle: `${identity}.${seal.digest("hex")}` },
    entrypoint,
    session,
  };
}

it("imports the real packaged provider and rechecks the fixed receipt and execution tree across restarts", () => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-upgrade-package-test-")));
  try {
    const bundle = join(temp, "bundle");
    const modulePath = join(bundle, "app/cloud/managed-upgrade/artifacts.js");
    mkdirSync(join(bundle, "app/cloud/managed-upgrade"), { recursive: true });
    const source = readFileSync(join(repository, "src/cloud/managed-upgrade/artifacts.ts"), "utf8");
    writeFileSync(
      modulePath,
      ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText,
    );
    writeFileSync(
      join(bundle, "package.json"),
      JSON.stringify({
        name: "test-kiwi-upgrade-provider",
        version: "1.0.0",
        type: "module",
        files: ["app"],
      }),
    );
    const copy = `import { copyManagedUpgradeVerifier } from ${JSON.stringify(copyHelper.href)};
      copyManagedUpgradeVerifier(...process.argv.slice(1));`;
    execFileSync(process.execPath, ["--input-type=module", "-e", copy, repository, bundle]);
    execFileSync(
      "npm",
      ["pack", "--ignore-scripts", "--json", "--cache", join(temp, "npm-cache")],
      {
        cwd: bundle,
        encoding: "utf8",
      },
    );
    const unpacked = join(temp, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", [
      "-xzf",
      join(bundle, "test-kiwi-upgrade-provider-1.0.0.tgz"),
      "-C",
      unpacked,
    ]);

    const root = join(temp, "artifacts");
    const receipt = fixtureReceipt(root, 1);
    const retired = fixtureReceipt(root, 1, "2");
    const marker = join(retired.session, "kiwi-managed-upgrade-slot.json");
    writeFileSync(
      marker,
      JSON.stringify([
        retired.artifact.version,
        retired.artifact.integrity,
        retired.artifact.sourceCommit,
        retired.artifact.handle,
      ]),
      { mode: 0o600 },
    );
    const missingEpochRoot = join(temp, "missing-epoch");
    const wrongEpochRoot = join(temp, "wrong-epoch");
    const rejectedEpochs = [
      [missingEpochRoot, fixtureReceipt(missingEpochRoot).artifact],
      [wrongEpochRoot, fixtureReceipt(wrongEpochRoot, 2).artifact],
    ];
    const installed = pathToFileURL(
      join(unpacked, "package/app/cloud/managed-upgrade/artifacts.js"),
    ).href;
    const invoke = `import { createOfficialArtifactProvider } from ${JSON.stringify(installed)};
      import assert from "node:assert/strict";
      import { lstat, writeFile, rename, rm, symlink } from "node:fs/promises";
      const [artifactRoot, raw, rejectedEpochs, retiredRaw] = process.argv.slice(1);
      const { artifact, entrypoint, session } = JSON.parse(raw);
      const provider = () => createOfficialArtifactProvider({ artifactRoot });
      for (const [epochRoot, receipt] of JSON.parse(rejectedEpochs)) {
        await assert.rejects(() => createOfficialArtifactProvider({ artifactRoot: epochRoot }).restore(receipt), /MANAGED_UPGRADE_STORAGE_EPOCH_UNSUPPORTED/);
      }
      const aborted = AbortSignal.abort(new Error("canceled"));
      await assert.rejects(() => provider().resolveLatest("0.12.43", aborted), /MANAGED_UPGRADE_CANCELLED/);
      await assert.rejects(() => provider().restore(artifact, aborted), /MANAGED_UPGRADE_CANCELLED/);
      await assert.rejects(() => provider().restore({ ...artifact, handle: "../outside" }), /MANAGED_UPGRADE_PIN_INVALID/);
      await assert.rejects(() => provider().restore({ ...artifact, sourceCommit: "b".repeat(40) }), /MANAGED_UPGRADE_TREE_CHANGED/);
      await rename(artifactRoot + "/0.12.44", artifactRoot + "/0.12.45");
      await assert.rejects(() => provider().restore({ ...artifact, version: "0.12.45" }), /MANAGED_UPGRADE_TREE_CHANGED/);
      await rename(artifactRoot + "/0.12.45", artifactRoot + "/0.12.44");
      assert.equal((await provider().restore(artifact)).entrypoint, entrypoint);
      assert.equal((await provider().restore(artifact)).entrypoint, entrypoint);
      await writeFile(session + "/verified-download.tgz", "changed archive");
      await assert.rejects(() => provider().restore(artifact), /MANAGED_UPGRADE_ARCHIVE_CHANGED/);
      await writeFile(session + "/verified-download.tgz", "test archive bytes for the offline seal check");
      await writeFile(entrypoint, "export const modified = true;");
      await assert.rejects(() => provider().restore(artifact), /MANAGED_UPGRADE_TREE_CHANGED/);
      await rename(session + "/release", session + "/other");
      await symlink(session + "/other", session + "/release");
      await assert.rejects(() => provider().restore(artifact), /MANAGED_UPGRADE_ROOT_INVALID/);
      const retired = JSON.parse(retiredRaw);
      await provider().discard(artifact);
      assert.equal((await lstat(session + "/release")).isSymbolicLink(), true);
      const unpublished = retired.session + "/unknown";
      await symlink(entrypoint, unpublished);
      await provider().discard(retired.artifact);
      assert.equal((await lstat(unpublished)).isSymbolicLink(), true);
      await rm(unpublished);
      await provider().discard({ ...retired.artifact, handle: retired.artifact.handle.replace(/[^.]+$/, "0".repeat(64)) });
      assert.equal((await lstat(retired.entrypoint)).isFile(), true);
      await provider().discard(retired.artifact);
      await assert.rejects(() => lstat(retired.session), { code: "ENOENT" });
      assert.equal((await lstat(session)).isDirectory(), true);
      await provider().discard(retired.artifact);`;
    execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      invoke,
      root,
      JSON.stringify(receipt),
      JSON.stringify(rejectedEpochs),
      JSON.stringify(retired),
    ]);
    expect(receipt.artifact.version).toBe("0.12.44");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 30_000);

it("maps verifier, npm and filesystem failures without exposing command output", () => {
  const fallback = "MANAGED_UPGRADE_PREPARATION_FAILED";
  const known = [
    ["NPM_NODE_VERSION_UNSUPPORTED", "NODE_UNSUPPORTED"],
    ["NPM_TOOLCHAIN_UNAVAILABLE", "NPM_UNAVAILABLE"],
    ["SIGNER_POLICY_VERIFICATION_FAILED", "SIGNATURE_INVALID"],
    ["ATTESTATION_FETCH_FAILED", "ATTESTATION_UNAVAILABLE"],
    ["VERSION_DOWNGRADE", "DOWNGRADE_REFUSED"],
    ["SESSION_LOCK_UNAVAILABLE", "STAGE_LOCK_UNAVAILABLE"],
  ];
  for (const [source, target] of known) {
    expect(managedUpgradeFailure(new Error(source), fallback).message).toBe(
      `MANAGED_UPGRADE_${target}`,
    );
  }
  const privateMessage = "private token and /home/merchant path";
  const npmFailure = Object.assign(new Error(privateMessage), {
    stderr: `npm error code ENOSPC
${privateMessage}`,
  });
  expect(managedUpgradeFailure(npmFailure, fallback).message).toBe("MANAGED_UPGRADE_DISK_FULL");
  expect(managedUpgradeFailure({ cause: { code: "ENOTFOUND" } }, fallback).message).toBe(
    "MANAGED_UPGRADE_DOWNLOAD_FAILED",
  );
  expect(managedUpgradeFailure(new Error("MANAGED_UPGRADE_PRIVATE_DETAIL"), fallback).message).toBe(
    fallback,
  );
  expect(
    managedUpgradeFailure(npmFailure, fallback, AbortSignal.abort(privateMessage)).message,
  ).toBe("MANAGED_UPGRADE_CANCELLED");
});
