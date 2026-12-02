import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { get } from "node:https";
import type { IncomingMessage, RequestOptions } from "node:http";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cloudPackage = "@harrylabsj/kiwi-merchant-cloud";
const registry = "https://registry.npmjs.org";
const managedUpgradeProtocol = "kiwi-managed-upgrade/1";
const managedUpgradeStorageEpoch = 1;
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sourceCommitPattern = /^[a-f0-9]{40}$/;
const integrityPattern = /^sha512-[A-Za-z0-9+/]{86}==$/;
const handlePattern = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([a-f0-9]{64})$/;
const archiveLimit = 128 * 1024 * 1024;
const installTimeout = 30 * 60 * 1000;
const allowedPath = "/usr/bin:/bin";
const sealedSlotRecord = "kiwi-managed-upgrade-slot.json";

class ArtifactFailure extends Error {}

const verifierFailures = new Map<string, string>([
  ["VERSION_INVALID", "MANAGED_UPGRADE_VERSION_INVALID"],
  ["VERSION_DOWNGRADE", "MANAGED_UPGRADE_DOWNGRADE_REFUSED"],
  ["NPM_NODE_VERSION_UNSUPPORTED", "MANAGED_UPGRADE_NODE_UNSUPPORTED"],
  ["NPM_TOOLCHAIN_UNAVAILABLE", "MANAGED_UPGRADE_NPM_UNAVAILABLE"],
  ["NPM_TOOLCHAIN_INVALID", "MANAGED_UPGRADE_NPM_INVALID"],
  ["NPM_TOOLCHAIN_CACHE_INVALID", "MANAGED_UPGRADE_NPM_INVALID"],
  ["NPM_TOOLCHAIN_INTEGRITY_MISMATCH", "MANAGED_UPGRADE_NPM_INVALID"],
  ["NPM_TOOLCHAIN_UNPACK_FAILED", "MANAGED_UPGRADE_NPM_INVALID"],
  ["REGISTRY_URL_INVALID", "MANAGED_UPGRADE_METADATA_INVALID"],
  ["METADATA_INVALID", "MANAGED_UPGRADE_METADATA_INVALID"],
  ["INTEGRITY_INVALID", "MANAGED_UPGRADE_METADATA_INVALID"],
  ["INTEGRITY_MISMATCH", "MANAGED_UPGRADE_ARCHIVE_INTEGRITY_FAILED"],
  ["ARCHIVE_INSPECTION_FAILED", "MANAGED_UPGRADE_ARCHIVE_INSPECTION_FAILED"],
  ["ATTESTATION_FETCH_FAILED", "MANAGED_UPGRADE_ATTESTATION_UNAVAILABLE"],
  ["ATTESTATION_INVALID", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["PROVENANCE_MISSING", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["PROVENANCE_INVALID", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["SIGNATURE_VERIFIER_UNAVAILABLE", "MANAGED_UPGRADE_NPM_INVALID"],
  ["SIGNER_POLICY_VERIFICATION_FAILED", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["SIGNER_CERTIFICATE_INVALID", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["SIGNER_IDENTITY_MISMATCH", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["CERTIFICATE_POLICY_INVALID", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["SUBJECT_MISMATCH", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["SOURCE_MISMATCH", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["COMMIT_MISSING", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["AUDIT_NOT_CLEAN", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["AUDIT_ATTESTATIONS_UNAVAILABLE", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["TARGET_NOT_VERIFIED", "MANAGED_UPGRADE_SIGNATURE_INVALID"],
  ["LOCK_INVALID", "MANAGED_UPGRADE_DEPENDENCY_LOCK_INVALID"],
  ["SESSION_BUSY", "MANAGED_UPGRADE_STAGE_BUSY"],
  ["SESSION_LOCK_UNAVAILABLE", "MANAGED_UPGRADE_STAGE_LOCK_UNAVAILABLE"],
  ["SESSION_DIRECTORY_INVALID", "MANAGED_UPGRADE_ROOT_INVALID"],
  ["SESSION_FILE_INVALID", "MANAGED_UPGRADE_ARCHIVE_CHANGED"],
  ["SESSION_FILE_CHANGED", "MANAGED_UPGRADE_ARCHIVE_CHANGED"],
  ["EBADENGINE", "MANAGED_UPGRADE_NODE_UNSUPPORTED"],
  ["ENOTFOUND", "MANAGED_UPGRADE_DOWNLOAD_FAILED"],
  ["ETIMEDOUT", "MANAGED_UPGRADE_DOWNLOAD_FAILED"],
  ["EAI_AGAIN", "MANAGED_UPGRADE_DOWNLOAD_FAILED"],
  ["ECONNRESET", "MANAGED_UPGRADE_DOWNLOAD_FAILED"],
  ["ECONNREFUSED", "MANAGED_UPGRADE_DOWNLOAD_FAILED"],
  ["ENETUNREACH", "MANAGED_UPGRADE_DOWNLOAD_FAILED"],
  ["EINTEGRITY", "MANAGED_UPGRADE_ARCHIVE_INTEGRITY_FAILED"],
  ["EUSAGE", "MANAGED_UPGRADE_DEPENDENCY_LOCK_INVALID"],
  ["ENOSPC", "MANAGED_UPGRADE_DISK_FULL"],
  ["EDQUOT", "MANAGED_UPGRADE_DISK_FULL"],
  ["EACCES", "MANAGED_UPGRADE_STORAGE_DENIED"],
  ["EPERM", "MANAGED_UPGRADE_STORAGE_DENIED"],
]);

/** Only fixed codes leave the provider. npm/OS details and cancellation reasons stay private. */
type ArtifactFailureFallback =
  | "MANAGED_UPGRADE_ARCHIVE_UNPACK_FAILED"
  | "MANAGED_UPGRADE_DOWNLOAD_FAILED"
  | "MANAGED_UPGRADE_INSTALL_FAILED"
  | "MANAGED_UPGRADE_METADATA_UNAVAILABLE"
  | "MANAGED_UPGRADE_PREPARATION_FAILED"
  | "MANAGED_UPGRADE_RESTORE_FAILED";

export function managedUpgradeFailure(
  error: unknown,
  fallback: ArtifactFailureFallback,
  signal?: AbortSignal,
): Error {
  if (signal?.aborted) return new ArtifactFailure("MANAGED_UPGRADE_CANCELLED");
  if (error instanceof ArtifactFailure) return error;
  const failure = error as { code?: string; stderr?: string; cause?: unknown } | null;
  const npmError =
    typeof failure?.stderr === "string"
      ? /^npm (?:error|ERR!) code ([A-Z0-9_]+)\r?$/m.exec(failure.stderr)?.[1]
      : undefined;
  const mapped =
    verifierFailures.get(failure?.code ?? "") ??
    verifierFailures.get(npmError ?? "") ??
    verifierFailures.get(error instanceof Error ? error.message : "");
  if (mapped !== undefined) return new ArtifactFailure(mapped);
  if (failure?.cause !== undefined && failure.cause !== error) {
    const cause = failure.cause as { code?: string } | null;
    const mappedCause = verifierFailures.get(cause?.code ?? "");
    if (mappedCause !== undefined) return new ArtifactFailure(mappedCause);
  }
  return new ArtifactFailure(fallback);
}

export interface ManagedUpgradeArtifact {
  version: string;
  integrity: string;
  sourceCommit: string;
  handle: string;
}

export interface ManagedUpgradeArtifactProvider {
  resolveLatest(
    currentVersion: string,
    signal?: AbortSignal,
  ): Promise<ManagedUpgradeArtifact | undefined>;
  restore(
    artifact: ManagedUpgradeArtifact,
    signal?: AbortSignal,
  ): Promise<{ entrypoint: string; directory: string }>;
  discard?(artifact: ManagedUpgradeArtifact): Promise<void>;
}

interface ReleaseLock {
  name: string;
  version: string;
  integrity: string;
  tarball: string;
}

interface Verifier {
  artifact: {
    resolveMetadata(name: string, metadata: unknown): ReleaseLock;
    verifyBytes(lock: ReleaseLock, bytes: Buffer): void;
  };
  latest: {
    fetchOfficial(
      url: string,
      maxBytes: number,
      timeoutMs?: number,
      request?: OfficialRequest,
    ): Promise<Buffer>;
  };
  npm: {
    NPM_VERSION: string;
    withDeploymentNpm<T>(
      options: { directory: string; nodeBinary: string },
      run: (cli: string) => Promise<T>,
      download?: OfficialDownload,
    ): Promise<T>;
  };
  preflight: {
    verifyArchiveBeforeInstall(options: {
      directory: string;
      lock: ReleaseLock;
      bytes: Buffer;
      npmBinary: string;
      nodeBinary: string;
      pythonBinary: string;
    }): Promise<{ sourceCommit: string }>;
  };
  session: {
    stagingEnvironment(directory: string, nodeBinary: string): Record<string, string>;
    withPrivateSession<T>(
      directory: string,
      pythonBinary: string,
      run: () => Promise<T>,
    ): Promise<T>;
    readSessionFile(path: string, maxBytes: number): Promise<{ bytes: Buffer }>;
  };
  transaction: { ensureNoDowngrade(current: string, previous: string): void };
}

type OfficialRequest = (
  url: URL,
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ReturnType<typeof get>;
type OfficialDownload = (url: string, maxBytes: number, timeoutMs?: number) => Promise<Buffer>;

function slotRecord(artifact: ManagedUpgradeArtifact): string {
  return JSON.stringify([
    artifact.version,
    artifact.integrity,
    artifact.sourceCommit,
    artifact.handle,
  ]);
}

function officialDownload(verifier: Verifier, signal?: AbortSignal): OfficialDownload {
  return (url, maxBytes, timeoutMs) => {
    signal?.throwIfAborted();
    return verifier.latest.fetchOfficial(url, maxBytes, timeoutMs, (target, options, notify) =>
      get(target, { ...options, signal }, notify),
    );
  };
}

const verifierDirectory = new URL("./verifier/", import.meta.url);

async function loadVerifier(): Promise<Verifier> {
  const load = (name: string) => import(new URL(name, verifierDirectory).href) as Promise<unknown>;
  try {
    const [artifact, latest, npm, preflight, session, transaction] = await Promise.all([
      load("artifact.mjs"),
      load("latest-resolver.mjs"),
      load("deployment-npm.mjs"),
      load("preflight.mjs"),
      load("session-files.mjs"),
      load("transaction.mjs"),
    ]);
    return { artifact, latest, npm, preflight, session, transaction } as Verifier;
  } catch {
    throw new ArtifactFailure("MANAGED_UPGRADE_VERIFIER_MISSING");
  }
}

async function requirePrivateDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.() ||
    (await realpath(directory)) !== directory
  ) {
    throw new ArtifactFailure("MANAGED_UPGRADE_ROOT_INVALID");
  }
}

async function prepareArtifactRoot(requestedRoot: string): Promise<string> {
  if (
    !isAbsolute(requestedRoot) ||
    resolve(requestedRoot) !== requestedRoot ||
    dirname(requestedRoot) === requestedRoot
  ) {
    throw new ArtifactFailure("MANAGED_UPGRADE_ROOT_INVALID");
  }
  const parent = await realpath(dirname(requestedRoot));
  const root = join(parent, basename(requestedRoot));
  await mkdir(root, { mode: 0o700, recursive: true });
  await requirePrivateDirectory(root);
  return root;
}

async function toolchain(
  signal?: AbortSignal,
): Promise<{ nodeBinary: string; pythonBinary: string }> {
  const nodeBinary = await realpath(process.execPath);
  const [major, minor, patch] = process.versions.node.split(".").map(Number);
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    !(
      (major === 22 && (minor > 22 || (minor === 22 && patch >= 2))) ||
      (major === 24 && minor >= 15) ||
      major >= 26
    )
  ) {
    throw new Error("NPM_NODE_VERSION_UNSUPPORTED");
  }
  for (const binary of [
    "/usr/bin/python3",
    "/bin/python3",
    "/usr/local/bin/python3",
    "/opt/homebrew/bin/python3",
  ]) {
    try {
      const pythonBinary = await realpath(binary);
      await exec(
        pythonBinary,
        ["-I", "-c", "import fcntl, resource, sys; sys.exit(sys.version_info < (3, 9))"],
        { env: { PATH: allowedPath }, timeout: 10_000, signal },
      );
      return { nodeBinary, pythonBinary };
    } catch {
      signal?.throwIfAborted();
      continue;
    }
  }
  throw new ArtifactFailure("MANAGED_UPGRADE_PYTHON_UNAVAILABLE");
}

// The receipt lives in the supervisor's private state. Include identity and relative
// paths, permissions, file contents, and internal npm .bin links in its authenticated seal.
async function executionTreeDigest(
  root: string,
  artifact: Omit<ManagedUpgradeArtifact, "handle">,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  hash.update(JSON.stringify([artifact.version, artifact.integrity, artifact.sourceCommit]));
  const owner = process.getuid?.();
  const visit = async (path: string): Promise<void> => {
    signal?.throwIfAborted();
    const stat = await lstat(path);
    const key = relative(root, path);
    if (stat.uid !== owner || ((stat.mode & 0o7022) !== 0 && !stat.isSymbolicLink())) {
      throw new ArtifactFailure("MANAGED_UPGRADE_TREE_INVALID");
    }
    if (stat.isSymbolicLink()) {
      const target = await readlink(path);
      const absolute = await realpath(path);
      if (
        basename(dirname(path)) !== ".bin" ||
        basename(dirname(dirname(path))) !== "node_modules" ||
        isAbsolute(target) ||
        target.includes("\\") ||
        !absolute.startsWith(dirname(dirname(path)) + sep) ||
        !(await lstat(absolute)).isFile()
      ) {
        throw new ArtifactFailure("MANAGED_UPGRADE_TREE_INVALID");
      }
      hash.update(JSON.stringify([key, "link", target]));
    } else if (stat.isDirectory()) {
      hash.update(JSON.stringify([key, "dir", stat.mode & 0o777]));
      for (const name of (await readdir(path)).sort()) await visit(join(path, name));
    } else if (stat.isFile() && stat.nlink === 1) {
      const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await fd.stat();
        if (
          opened.dev !== stat.dev ||
          opened.ino !== stat.ino ||
          opened.mode !== stat.mode ||
          opened.size !== stat.size ||
          opened.nlink !== 1
        )
          throw new ArtifactFailure("MANAGED_UPGRADE_TREE_INVALID");
        const file = createHash("sha256");
        for await (const chunk of fd.createReadStream({ autoClose: false })) {
          signal?.throwIfAborted();
          file.update(chunk);
        }
        const after = await fd.stat();
        if (
          after.ctimeMs !== opened.ctimeMs ||
          after.mtimeMs !== opened.mtimeMs ||
          after.size !== opened.size
        ) {
          throw new ArtifactFailure("MANAGED_UPGRADE_TREE_INVALID");
        }
        hash.update(
          JSON.stringify([key, "file", stat.mode & 0o777, stat.size, file.digest("hex")]),
        );
      } finally {
        await fd.close();
      }
    } else {
      throw new ArtifactFailure("MANAGED_UPGRADE_TREE_INVALID");
    }
  };
  await visit(root);
  return hash.digest("hex");
}

async function assertManagedPackage(directory: string, version: string): Promise<void> {
  const metadata = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as {
    name?: string;
    version?: string;
    kiwiManagedUpgradeProtocol?: string;
    kiwiManagedUpgradeStorageEpoch?: number;
  };
  if (
    metadata.name !== cloudPackage ||
    metadata.version !== version ||
    metadata.kiwiManagedUpgradeProtocol !== managedUpgradeProtocol
  ) {
    throw new ArtifactFailure("MANAGED_UPGRADE_PROTOCOL_UNSUPPORTED");
  }
  if (metadata.kiwiManagedUpgradeStorageEpoch !== managedUpgradeStorageEpoch) {
    throw new ArtifactFailure("MANAGED_UPGRADE_STORAGE_EPOCH_UNSUPPORTED");
  }
}

async function assertRegistryDeploymentLock(file: string, version: string): Promise<void> {
  const lock = JSON.parse(await readFile(file, "utf8")) as {
    name?: string;
    version?: string;
    lockfileVersion?: number;
    packages?: Record<string, { version?: string; integrity?: string; resolved?: string }>;
  };
  if (
    lock.name !== cloudPackage ||
    lock.version !== version ||
    lock.lockfileVersion !== 3 ||
    lock.packages?.[""]?.version !== version ||
    Object.keys(lock.packages).length <= 1
  ) {
    throw new ArtifactFailure("MANAGED_UPGRADE_DEPENDENCY_LOCK_INVALID");
  }
  for (const [key, value] of Object.entries(lock.packages)) {
    if (key === "") continue;
    if (
      !key.startsWith("node_modules/") ||
      key.includes("\\") ||
      key.split("/").some((part) => part === "" || part === "." || part === "..") ||
      !integrityPattern.test(value.integrity ?? "") ||
      !value.resolved?.startsWith(registry + "/")
    ) {
      throw new ArtifactFailure("MANAGED_UPGRADE_DEPENDENCY_LOCK_INVALID");
    }
  }
}

async function stageOfficialRelease({
  session,
  identity,
  lock,
  bytes,
  verifier,
  nodeBinary,
  pythonBinary,
  signal,
}: {
  session: string;
  identity: string;
  lock: ReleaseLock;
  bytes: Buffer;
  verifier: Verifier;
  nodeBinary: string;
  pythonBinary: string;
  signal?: AbortSignal;
}): Promise<ManagedUpgradeArtifact> {
  const archive = join(session, "verified-download.tgz");
  await writeFile(archive, bytes, { flag: "wx", mode: 0o600 });
  const release = join(session, "release");
  const directory = join(release, "package");
  const options = { timeout: installTimeout, maxBuffer: 4 * 1024 * 1024, signal };
  return verifier.npm.withDeploymentNpm(
    { directory: session, nodeBinary },
    async (npmBinary) => {
      const { sourceCommit } = await verifier.preflight.verifyArchiveBeforeInstall({
        directory: session,
        lock,
        bytes,
        npmBinary,
        nodeBinary,
        pythonBinary,
      });
      signal?.throwIfAborted();
      if (!sourceCommitPattern.test(sourceCommit))
        throw new ArtifactFailure("MANAGED_UPGRADE_SOURCE_INVALID");
      await mkdir(release, { mode: 0o700 });
      await exec("tar", ["-xzf", archive], {
        cwd: release,
        env: { PATH: allowedPath },
        timeout: 120_000,
        signal,
      }).catch((error: unknown) => {
        throw managedUpgradeFailure(error, "MANAGED_UPGRADE_ARCHIVE_UNPACK_FAILED", signal);
      });
      const env = verifier.session.stagingEnvironment(session, nodeBinary);
      const inspector = fileURLToPath(new URL("inspect_cloud_cli.py", verifierDirectory));
      const inspect = async () => {
        const result = await exec(pythonBinary, [inspector, archive, lock.version, directory], {
          ...options,
          cwd: session,
          env,
          timeout: 600_000,
        }).catch(() => {
          signal?.throwIfAborted();
          throw new ArtifactFailure("MANAGED_UPGRADE_INSTALLED_ARCHIVE_INVALID");
        });
        const tree = JSON.parse(result.stdout) as { sourceCommit: string; version: string };
        if (tree.version !== lock.version || tree.sourceCommit !== sourceCommit) {
          throw new ArtifactFailure("MANAGED_UPGRADE_SOURCE_INVALID");
        }
      };
      await inspect();
      await assertManagedPackage(directory, lock.version);
      const deploymentLock = join(directory, "deployment-lock.json");
      await assertRegistryDeploymentLock(deploymentLock, lock.version);
      // npm ci gets the release's signed dependency lock at the same project root
      // as package.json. Its dependencies resolve from the verified runtime below it.
      await copyFile(
        join(directory, "package.json"),
        join(release, "package.json"),
        constants.COPYFILE_EXCL,
      );
      await copyFile(deploymentLock, join(release, "package-lock.json"), constants.COPYFILE_EXCL);
      await exec(
        nodeBinary,
        [
          npmBinary,
          "ci",
          "--ignore-scripts",
          "--omit=dev",
          "--no-audit",
          "--no-fund",
          "--engine-strict",
        ],
        { ...options, cwd: release, env },
      ).catch((error: unknown) => {
        throw managedUpgradeFailure(error, "MANAGED_UPGRADE_INSTALL_FAILED", signal);
      });
      if (
        !(await readFile(join(release, "package-lock.json"))).equals(await readFile(deploymentLock))
      ) {
        throw new ArtifactFailure("MANAGED_UPGRADE_DEPENDENCY_LOCK_CHANGED");
      }
      await inspect();
      const pin = { version: lock.version, integrity: lock.integrity, sourceCommit };
      const seal = await executionTreeDigest(release, pin, signal);
      return { ...pin, handle: `${identity}.${seal}` };
    },
    officialDownload(verifier, signal),
  );
}

export function createOfficialArtifactProvider({
  artifactRoot,
}: {
  artifactRoot: string;
}): ManagedUpgradeArtifactProvider {
  let pinnedRoot: string | undefined;
  const root = async () => {
    pinnedRoot ??= await prepareArtifactRoot(artifactRoot);
    await requirePrivateDirectory(pinnedRoot);
    return pinnedRoot;
  };

  const provider: ManagedUpgradeArtifactProvider = {
    async resolveLatest(currentVersion, signal) {
      try {
        signal?.throwIfAborted();
        if (!stableVersion.test(currentVersion)) throw new Error("VERSION_INVALID");
        const verifier = await loadVerifier();
        const download = officialDownload(verifier, signal);
        const latestUrl = `${registry}/${encodeURIComponent(cloudPackage)}/latest`;
        const metadata = JSON.parse(
          (
            await download(latestUrl, 2 * 1024 * 1024).catch((error: unknown) => {
              throw managedUpgradeFailure(error, "MANAGED_UPGRADE_METADATA_UNAVAILABLE", signal);
            })
          ).toString("utf8"),
        ) as unknown;
        const lock = verifier.artifact.resolveMetadata(cloudPackage, metadata);
        if (lock.version === currentVersion) return undefined;
        verifier.transaction.ensureNoDowngrade(lock.version, currentVersion);
        const { nodeBinary, pythonBinary } = await toolchain(signal);
        const bytes = await download(lock.tarball, archiveLimit, 120_000).catch(
          (error: unknown) => {
            throw managedUpgradeFailure(error, "MANAGED_UPGRADE_DOWNLOAD_FAILED", signal);
          },
        );
        verifier.artifact.verifyBytes(lock, bytes);
        const base = await root();
        const versionRoot = join(base, lock.version);
        await mkdir(versionRoot, { mode: 0o700, recursive: true });
        await requirePrivateDirectory(versionRoot);
        const identity = randomUUID();
        const session = join(versionRoot, identity);
        await mkdir(session, { mode: 0o700 });
        try {
          const staged = await verifier.session.withPrivateSession(session, pythonBinary, () =>
            stageOfficialRelease({
              session,
              identity,
              lock,
              bytes,
              verifier,
              nodeBinary,
              pythonBinary,
              signal,
            }),
          );
          signal?.throwIfAborted();
          // The sealed runtime needs only the downloaded archive and executable tree.
          for (const name of [
            "npm-cache",
            "sigstore-tuf",
            `npm-${verifier.npm.NPM_VERSION}.tgz`,
            ".empty-global-npmrc",
          ]) {
            await rm(join(session, name), { force: true, recursive: true });
          }
          await writeFile(join(session, sealedSlotRecord), slotRecord(staged), {
            flag: "wx",
            mode: 0o600,
          });
          signal?.throwIfAborted();
          return staged;
        } catch (error) {
          await rm(session, { force: true, recursive: true }).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        throw managedUpgradeFailure(error, "MANAGED_UPGRADE_PREPARATION_FAILED", signal);
      }
    },

    async restore(artifact, signal) {
      try {
        signal?.throwIfAborted();
        const match = handlePattern.exec(artifact.handle);
        const identity = match?.[1];
        if (
          !identity ||
          !stableVersion.test(artifact.version) ||
          !integrityPattern.test(artifact.integrity) ||
          !sourceCommitPattern.test(artifact.sourceCommit)
        )
          throw new ArtifactFailure("MANAGED_UPGRADE_PIN_INVALID");
        const base = await root();
        const versionRoot = join(base, artifact.version);
        const session = join(versionRoot, identity);
        const release = join(session, "release");
        await requirePrivateDirectory(versionRoot);
        await requirePrivateDirectory(session);
        await requirePrivateDirectory(release);
        const verifier = await loadVerifier();
        const { bytes } = await verifier.session.readSessionFile(
          join(session, "verified-download.tgz"),
          archiveLimit,
        );
        if (
          `sha512-${createHash("sha512").update(bytes).digest("base64")}` !== artifact.integrity
        ) {
          throw new ArtifactFailure("MANAGED_UPGRADE_ARCHIVE_CHANGED");
        }
        if ((await executionTreeDigest(release, artifact, signal)) !== match[2])
          throw new ArtifactFailure("MANAGED_UPGRADE_TREE_CHANGED");
        const directory = join(release, "package");
        await assertManagedPackage(directory, artifact.version);
        const entrypoint = join(directory, "index.js");
        if (!(await lstat(entrypoint)).isFile() || (await realpath(entrypoint)) !== entrypoint) {
          throw new ArtifactFailure("MANAGED_UPGRADE_ENTRYPOINT_INVALID");
        }
        return { directory, entrypoint };
      } catch (error) {
        throw managedUpgradeFailure(error, "MANAGED_UPGRADE_RESTORE_FAILED", signal);
      }
    },

    async discard(artifact) {
      // The supervisor authorizes retirement. The provider only accepts a complete
      // sealed slot of its own and leaves unfamiliar paths or contents in place.
      try {
        const identity = handlePattern.exec(artifact.handle)?.[1];
        if (identity === undefined || !stableVersion.test(artifact.version)) return;
        const versionRoot = join(await root(), artifact.version);
        const session = join(versionRoot, identity);
        await requirePrivateDirectory(versionRoot);
        await requirePrivateDirectory(session);
        const checked = await lstat(session);
        const { directory } = await provider.restore(artifact);
        if (directory !== join(session, "release", "package")) return;
        const verifier = await loadVerifier();
        const record = await verifier.session.readSessionFile(
          join(session, sealedSlotRecord),
          4096,
        );
        if (record.bytes.toString("utf8") !== slotRecord(artifact)) return;
        const entries = await readdir(session);
        const expected = [sealedSlotRecord, "release", "verified-download.tgz"];
        if (entries.length !== expected.length || !expected.every((name) => entries.includes(name)))
          return;
        await requirePrivateDirectory(versionRoot);
        await requirePrivateDirectory(session);
        const current = await lstat(session);
        if (current.dev !== checked.dev || current.ino !== checked.ino) return;
        await rm(session, { force: true, recursive: true });
      } catch {
        // Recovery and business state are committed before retirement.
      }
    },
  };
  return provider;
}
