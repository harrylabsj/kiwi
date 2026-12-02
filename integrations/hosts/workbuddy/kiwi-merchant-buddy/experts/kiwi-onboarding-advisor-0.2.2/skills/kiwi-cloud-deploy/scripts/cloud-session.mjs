import { execFile } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { verifyBytes } from './artifact.mjs';
import { auditStagedPackage, checkInstalledLock } from './audit-gate.mjs';
import { NPM_VERSION, withDeploymentNpm } from './deployment-npm.mjs';
import { lockFromPin } from './latest-resolver.mjs';
import { installStaged, verifyArchiveBeforeInstall } from './preflight.mjs';
import { readSessionFile, stagingEnvironment, withPrivateSession } from './session-files.mjs';
import { createTransaction, ensureNoDowngrade, resumeTransaction } from './transaction.mjs';

const exec = promisify(execFile);
const cloudPackage = '@harrylabsj/kiwi-merchant-cloud';
const archiveLimit = 128 * 1024 * 1024;

export async function assertCloudTreeStable(first, inspectAgain) {
  let second;
  try { second = await inspectAgain(); } catch { throw new Error('CLOUD_TREE_CHANGED'); }
  if (!first || !second || JSON.stringify(first) !== JSON.stringify(second)) throw new Error('CLOUD_TREE_CHANGED');
}

function sessionPin(path, bytes, pin, previousVersion) {
  let lock;
  try {
    lock = resumeTransaction(path, bytes);
  } catch (error) {
    if (!error.code) throw error;
    if (error.code !== 'ENOENT') throw new Error('LOCK_INVALID', {cause:error});
    if (!pin) throw new Error('SESSION_PIN_REQUIRED', {cause:error});
    if (!previousVersion) throw new Error('PREVIOUS_VERSION_REQUIRED', {cause:error});
  }
  const recovered = !lock;
  if (recovered) lock = lockFromPin(cloudPackage, pin);
  if (lock.name !== cloudPackage) throw new Error('PACKAGE_INVALID');
  if (pin && (lock.version !== pin.version || lock.integrity !== pin.integrity)) throw new Error('CANDIDATE_PIN_MISMATCH');
  if (previousVersion && previousVersion !== 'initial') ensureNoDowngrade(lock.version, previousVersion);
  verifyBytes(lock, bytes);
  return {lock, recovered};
}

async function checkProject(directory, lock) {
  let project;
  try { project = JSON.parse((await readSessionFile(join(directory, 'package.json'), 1024 * 1024, 0o022)).bytes); }
  catch { throw new Error('SESSION_INCOMPLETE'); }
  if (project?.private !== true || Object.keys(project.dependencies ?? {}).length !== 1 ||
      project.dependencies?.[lock.name] !== lock.version) throw new Error('SESSION_DRIFT');
}

async function verifyInstallation({directory, npmBinary, nodeBinary, pythonBinary, lock, bytes, stat, sourceCommit}) {
  const env = stagingEnvironment(directory, nodeBinary);
  const audit = () => auditStagedPackage({directory, npmBinary, nodeBinary, lock, tarball:bytes, env});
  let verified;
  try { verified = await audit(); }
  catch (error) {
    if (!['AUDIT_NOT_CLEAN', 'TARGET_NOT_VERIFIED', 'AUDIT_FAILED'].includes(error.message)) throw error;
    await new Promise(resolve => setTimeout(resolve, 2000));
    verified = await audit();
  }
  if (verified.sourceCommit !== sourceCommit) throw new Error('SOURCE_COMMIT_MISMATCH');
  const archive = join(directory, 'verified-download.tgz');
  const inspect = async () => {
    const cli = fileURLToPath(new URL('./inspect_cloud_cli.py', import.meta.url));
    const installed = join(directory, 'node_modules', lock.name);
    const {stdout} = await exec(pythonBinary, [cli, archive, lock.version, installed],
      {cwd:directory, env, timeout:600_000, maxBuffer:1024 * 1024});
    const tree = JSON.parse(stdout);
    if (tree.version !== lock.version || tree.sourceCommit !== sourceCommit || !Number.isInteger(tree.files) ||
        tree.files < 1 || tree.installed?.files !== tree.files) throw new Error('CLOUD_OUTPUT_INVALID');
    return tree;
  };
  const tree = await inspect().catch(() => { throw new Error('CLOUD_INSPECTION_FAILED'); });
  try {
    const after = await readSessionFile(archive, archiveLimit);
    if (after.stat.dev !== stat.dev || after.stat.ino !== stat.ino) throw new Error('ARCHIVE_CHANGED');
    verifyBytes(lock, after.bytes);
  } catch { throw new Error('ARCHIVE_CHANGED'); }
  await assertCloudTreeStable(tree, inspect);
  return tree;
}

async function runStoredSession(options, reinstall) {
  const {sessionDirectory:directory, nodeBinary, pythonBinary, npmBinary, pin, previousVersion, authorized, timeoutMs} = options;
  if (![directory, nodeBinary, pythonBinary].every(p => typeof p === 'string' && isAbsolute(p)) ||
      (npmBinary !== undefined && !isAbsolute(npmBinary))) throw new Error('ABSOLUTE_PATH_REQUIRED');
  return withPrivateSession(directory, pythonBinary, async () => {
    const {bytes, stat} = await readSessionFile(join(directory, 'verified-download.tgz'), archiveLimit)
      .catch(error => { throw new Error(error.code === 'ENOENT' ? 'SESSION_INCOMPLETE' : 'ARCHIVE_INVALID'); });
    const path = join(directory, 'transaction.json');
    const {lock, recovered} = sessionPin(path, bytes, pin, previousVersion);
    await checkProject(directory, lock);
    await checkInstalledLock(directory, lock, reinstall);
    return withDeploymentNpm({directory, npmBinary, nodeBinary}, async cli => {
      const published = await verifyArchiveBeforeInstall({directory, lock, bytes, npmBinary:cli, nodeBinary, pythonBinary});
      if (recovered) {
        createTransaction(path, lock.name, {
          name:lock.name, version:lock.version, dist:{integrity:lock.integrity, tarball:lock.tarball},
        }, bytes, previousVersion === 'initial' ? undefined : previousVersion);
      }
      if (reinstall) await installStaged({directory, nodeBinary, npmBinary:cli, timeoutMs});
      const tree = await verifyInstallation({
        directory, npmBinary:cli, nodeBinary, pythonBinary, lock, bytes, stat, sourceCommit:published.sourceCommit,
      });
      return {name:lock.name, version:lock.version, integrity:lock.integrity, sourceCommit:published.sourceCommit, tree,
        npmVersion:NPM_VERSION, executionAuthorized:authorized === true,
        ...(recovered ? {recovered:true} : {}), ...(reinstall ? {resumed:true} : {})};
    });
  });
}

export function verifyCloudSession(options) {
  return runStoredSession(options, false);
}

export function resumeCloudSession(options) {
  return runStoredSession(options, true);
}
