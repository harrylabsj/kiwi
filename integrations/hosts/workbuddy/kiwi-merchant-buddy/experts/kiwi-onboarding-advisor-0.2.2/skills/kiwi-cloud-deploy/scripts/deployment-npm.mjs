import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { verifyBytes } from './artifact.mjs';
import { fetchOfficial, TARBALL_TIMEOUT_MS } from './latest-resolver.mjs';
import { readSessionFile, stagingEnvironment } from './session-files.mjs';

const exec = promisify(execFile);
export const NPM_VERSION = '12.2.2';
// dist.integrity of the official npm CLI, independent of runtime candidate metadata.
const integrity = 'sha512-KglgbZyacf7jH+FHuNRqVuCzQi8VhI2a7J87Ix43FsPTuZoGWmIXXGdZtBUOA79vwL+IJREqURVzupA7PsQTcA==';
const archiveName = `npm-${NPM_VERSION}.tgz`;
const archiveUrl = `https://registry.npmjs.org/npm/-/${archiveName}`;
const maxBytes = 8 * 1024 * 1024;

async function installedCli(candidate, nodeBinary, options) {
  if (!candidate) return;
  try {
    const cli = await realpath(candidate);
    if (basename(cli) !== 'npm-cli.js') return;
    const pkg = JSON.parse(await readFile(join(dirname(cli), '..', 'package.json'), 'utf8'));
    if (pkg.name !== 'npm' || pkg.version !== NPM_VERSION) return;
    createRequire(cli).resolve('sigstore');
    const {stdout} = await exec(nodeBinary, [cli, '--version'], options);
    if (stdout.trim() === NPM_VERSION) return cli;
  } catch { /* A missing CLI, shim or incomplete installation needs the pinned distribution. */ }
}

// Extract only bytes matching the baked-in npm digest. Re-check the cached
// tarball on every use and keep the tool separate from the merchant's install.
export async function withDeploymentNpm({directory, nodeBinary, npmBinary}, run, download = fetchOfficial) {
  const work = await mkdtemp(join(directory, '.kiwi-npm-'));
  try {
    const options = {cwd: work, env: stagingEnvironment(work, nodeBinary), timeout: 15_000, maxBuffer: 64 * 1024};
    const {stdout} = await exec(nodeBinary, ['--version'], options)
      .catch(() => { throw new Error('NPM_NODE_VERSION_UNSUPPORTED'); });
    const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(stdout.trim());
    const [major, minor, patch] = match ? match.slice(1).map(Number) : [];
    if (!(major === 22 && (minor > 22 || minor === 22 && patch >= 2) ||
          major === 24 && minor >= 15 || major >= 26)) throw new Error('NPM_NODE_VERSION_UNSUPPORTED');

    const nodeBinDir = dirname(await realpath(nodeBinary));
    const cli = await installedCli(npmBinary, nodeBinary, options) ??
      await installedCli(join(nodeBinDir, 'npm'), nodeBinary, options) ??
      await installedCli(join(nodeBinDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), nodeBinary, options);
    if (cli) return await run(cli);

    const cached = join(directory, archiveName);
    let bytes;
    let downloaded = false;
    try {
      ({bytes} = await readSessionFile(cached, maxBytes));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('NPM_TOOLCHAIN_CACHE_INVALID', {cause:error});
      bytes = await download(archiveUrl, maxBytes, TARBALL_TIMEOUT_MS)
        .catch(() => { throw new Error('NPM_TOOLCHAIN_UNAVAILABLE'); });
      downloaded = true;
    }
    try { verifyBytes({integrity}, bytes); }
    catch { throw new Error('NPM_TOOLCHAIN_INTEGRITY_MISMATCH'); }
    const archive = join(work, archiveName);
    await writeFile(archive, bytes, {flag:'wx', mode:0o600});
    await exec('tar', ['-xzf', archive], {...options, env: {PATH:'/usr/bin:/bin'}, timeout:60_000})
      .catch(() => { throw new Error('NPM_TOOLCHAIN_UNPACK_FAILED'); });
    const pinned = await installedCli(join(work, 'package', 'bin', 'npm-cli.js'), nodeBinary, options);
    if (!pinned) throw new Error('NPM_TOOLCHAIN_INVALID');
    if (downloaded) await rename(archive, cached);
    return await run(pinned);
  } finally {
    await rm(work, {recursive:true, force:true});
  }
}
