import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { __isPathInsideOrEqual, loadCloudConfig } from "../config.js";
import { loadWorkBuddyUpgradeCredentials, openPrivateWorkBuddyFile } from "./workbuddy-identity.js";

class ProvisionError extends Error {}

function statIfPresent(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
}

function canonical(path: string): boolean {
  return isAbsolute(path) && resolve(path) === path && realpathSync(path) === path;
}

function safeAncestors(path: string): void {
  const uid = process.getuid?.();
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    const ancestor = lstatSync(parent);
    if (
      !ancestor.isDirectory() ||
      (ancestor.uid !== uid && ancestor.uid !== 0) ||
      ((ancestor.mode & 0o022) !== 0 && (ancestor.mode & 0o1000) === 0)
    ) {
      throw new ProvisionError("UNSAFE_DIRECTORY");
    }
  }
}

function safeDirectory(path: string, privateDirectory: boolean): void {
  const uid = process.getuid?.();
  const stat = lstatSync(path);
  if (
    !canonical(path) ||
    !stat.isDirectory() ||
    uid === undefined ||
    stat.uid !== uid ||
    (stat.mode & (privateDirectory ? 0o077 : 0o022)) !== 0
  ) {
    throw new ProvisionError("UNSAFE_DIRECTORY");
  }
  safeAncestors(path);
}

function existingConfig(path: string): void {
  const stat = lstatSync(path);
  if (
    !canonical(path) ||
    !stat.isFile() ||
    (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
    (stat.mode & 0o022) !== 0
  ) {
    throw new ProvisionError("UNSAFE_CONFIG");
  }
  safeAncestors(path);
}

function assertAbsent(path: string, code: string): void {
  if (statIfPresent(path) !== undefined) throw new ProvisionError(code);
}

function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The directory is private. A durable, exclusive link publishes only a complete file. */
function publish(path: string, content: string): void {
  const directory = dirname(path);
  const temporary = join(directory, `.workbuddy-provision-${randomUUID()}`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temporary, path);
  } finally {
    unlinkSync(temporary);
  }
  syncDirectory(directory);
}

function readOwnerCode(path: string): string {
  const fd = openPrivateWorkBuddyFile(path, constants.O_RDONLY);
  try {
    const stat = fstatSync(fd);
    if (stat.size !== 44) throw new ProvisionError("OWNER_CODE_INVALID");
    const content = readFileSync(fd, "utf8");
    if (!/^[A-Za-z0-9_-]{43}\n$/.test(content)) throw new ProvisionError("OWNER_CODE_INVALID");
    return content.slice(0, -1);
  } finally {
    closeSync(fd);
  }
}

/** Run only on the original, operator-controlled service host. */
export function provisionWorkBuddyUpgrade(options: {
  configFile: string;
  clientFile: string;
  ownerCodeFile: string;
  resume?: boolean;
  artifactRoot: string;
  env?: typeof process.env;
}): void {
  const { configFile, clientFile, ownerCodeFile, artifactRoot, resume } = options;
  const env = options.env ?? process.env;
  if (env.KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE !== undefined) {
    throw new ProvisionError("EXTERNAL_CREDENTIALS_CONFIGURED");
  }

  existingConfig(configFile);
  // Provisioning loads the runtime's state paths without opening a listener.
  const runtime = loadCloudConfig(
    { ...env, KIWI_CLOUD_PORT: "1" },
    {
      configFile,
      artifactRoot: env.KIWI_CLOUD_ARTIFACT_ROOT ?? artifactRoot,
    },
  );
  if (!runtime.managedUpgrades) throw new ProvisionError("MANAGED_UPGRADES_DISABLED");
  safeDirectory(runtime.dataDir, false);
  const protectedRoots = [artifactRoot, runtime.artifactRoot, runtime.dataDir].map((root) =>
    realpathSync(root),
  );
  const inProtectedRoot = (file: string) =>
    protectedRoots.some((root) => __isPathInsideOrEqual(file, root));
  if (!canonical(clientFile) || inProtectedRoot(clientFile)) {
    throw new ProvisionError("UNSAFE_CLIENT_FILE");
  }
  safeAncestors(clientFile);
  const directory = join(runtime.dataDir, "managed-upgrade");
  const codeDirectory = dirname(ownerCodeFile);
  if (
    !isAbsolute(ownerCodeFile) ||
    resolve(ownerCodeFile) !== ownerCodeFile ||
    inProtectedRoot(ownerCodeFile)
  ) {
    throw new ProvisionError("UNSAFE_OWNER_CODE_PATH");
  }
  safeDirectory(codeDirectory, true);
  if (!resume) assertAbsent(ownerCodeFile, "OWNER_CODE_EXISTS");

  const credentials = loadWorkBuddyUpgradeCredentials(clientFile);
  if (credentials.bootstrapTokenSha256 !== undefined) {
    throw new ProvisionError("CLIENT_ALREADY_PROVISIONED");
  }

  if (statIfPresent(directory) === undefined) {
    try {
      mkdirSync(directory, { mode: 0o700 });
      syncDirectory(runtime.dataDir);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
  }
  safeDirectory(directory, true);
  const identityDirectory = join(directory, "identity");
  const target = join(directory, "workbuddy-oauth.json");
  assertAbsent(target, "WORKBUDDY_CONFIG_EXISTS");
  if (statIfPresent(identityDirectory) !== undefined) {
    safeDirectory(identityDirectory, true);
    assertAbsent(join(identityDirectory, "workbuddy-identity.sqlite"), "WORKBUDDY_IDENTITY_EXISTS");
  }

  const code = resume ? readOwnerCode(ownerCodeFile) : randomBytes(32).toString("base64url");
  if (resume) syncDirectory(codeDirectory);
  else publish(ownerCodeFile, code + "\n");
  publish(
    target,
    JSON.stringify({
      ...credentials,
      bootstrapTokenSha256: createHash("sha256").update(code).digest("hex"),
    }) + "\n",
  );
}

function main(): void {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        config: { type: "string" },
        "client-file": { type: "string" },
        "owner-code-file": { type: "string" },
        resume: { type: "boolean" },
      },
    });
    if (!values.config || !values["client-file"] || !values["owner-code-file"]) {
      throw new ProvisionError("USAGE");
    }
    provisionWorkBuddyUpgrade({
      configFile: values.config,
      clientFile: values["client-file"],
      ownerCodeFile: values["owner-code-file"],
      resume: values.resume,
      artifactRoot: realpathSync(fileURLToPath(new URL("../../..", import.meta.url))),
    });
    process.stdout.write("WorkBuddy upgrade provisioning complete.\n");
  } catch (error) {
    const code = error instanceof ProvisionError ? error.message : "PROVISIONING_FAILED";
    process.stderr.write(`WorkBuddy upgrade provisioning failed (${code}).\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
