import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { readSessionFile } from './session-files.mjs';
import { createHash } from 'node:crypto';
import { checkVerifiedAudit } from './provenance-policy.mjs';
import { verifyBytes } from './artifact.mjs';
import { verifyTrustedBundle } from './sigstore-gate.mjs';

const exec = promisify(execFile);

export async function checkInstalledLock(directory, lock, optional = false) {
  let packageLock;
  try {
    const {bytes} = await readSessionFile(join(directory, 'package-lock.json'), 16 * 1024 * 1024, 0o022);
    packageLock = JSON.parse(bytes);
  } catch (error) {
    if (optional && error.code === 'ENOENT') return;
    throw new Error('PACKAGE_LOCK_INVALID', {cause:error});
  }
  const entry = packageLock.packages?.[`node_modules/${lock.name}`];
  if (!entry || entry.version !== lock.version || entry.integrity !== lock.integrity || entry.resolved !== lock.tarball) {
    throw new Error('INSTALLED_LOCK_MISMATCH');
  }
}

// Preflight only: caller must create a private staging directory, install with
// scripts disabled, and separately secure installed execution bytes and archive
// paths. This does not make npm install or executing the package safe.
export async function auditStagedPackage({directory, npmBinary, nodeBinary = process.execPath, lock, tarball, env}) {
  verifyBytes(lock, tarball);
  await checkInstalledLock(directory, lock);
  let stdout;
  try {
    ({stdout} = await exec(nodeBinary, [npmBinary,'audit','signatures','--json','--include-attestations'], {
      cwd: directory, env, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    }));
  } catch (error) {
    // npm exits nonzero when any dependency lacks an attestation; the JSON
    // report is still usable and the target package may be verified.
    stdout = error?.stdout;
    if (typeof stdout !== 'string' || stdout.trim() === '') throw new Error('AUDIT_FAILED', { cause: error });
  }
  let report;
  try { report = JSON.parse(stdout); } catch { throw new Error('AUDIT_OUTPUT_INVALID'); }
  if (report?.error) throw new Error('AUDIT_FAILED');
  const result=checkVerifiedAudit(report, lock.name, lock.version, createHash('sha512').update(tarball).digest('hex'));
  await verifyTrustedBundle({report,name:lock.name,version:lock.version,sourceCommit:result.sourceCommit,npmBinary,stagingDirectory:directory});
  return result;
}
