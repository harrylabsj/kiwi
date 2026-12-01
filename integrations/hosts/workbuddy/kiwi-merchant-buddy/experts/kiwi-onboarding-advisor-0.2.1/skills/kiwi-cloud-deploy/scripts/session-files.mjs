import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

export function stagingEnvironment(directory, nodeBinary) {
  return {
    HOME: directory, TMPDIR: directory, PYTHONDONTWRITEBYTECODE: '1', PATH: [dirname(nodeBinary), '/usr/bin', '/bin'].join(delimiter),
    NPM_CONFIG_USERCONFIG: '/dev/null', NPM_CONFIG_GLOBALCONFIG: join(directory, '.empty-global-npmrc'),
    NPM_CONFIG_CACHE: join(directory, 'npm-cache'), NPM_CONFIG_REGISTRY: 'https://registry.npmjs.org/',
    NPM_CONFIG_IGNORE_SCRIPTS: 'true', NPM_CONFIG_AUDIT: 'false', NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_PREFER_OFFLINE: 'true', NPM_CONFIG_UPDATE_NOTIFIER: 'false',
  };
}

export async function readSessionFile(path, maxBytes, forbiddenMode = 0o077) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || (stat.mode & forbiddenMode) ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('SESSION_FILE_INVALID');
    const bytes = await file.readFile();
    if (bytes.length !== stat.size) throw new Error('SESSION_FILE_CHANGED');
    return {bytes, stat};
  } finally {
    await file.close();
  }
}

// The Python helper locks the inherited open file description. Keeping the
// directory fd open in Node holds the POSIX lock until this operation exits,
// including after the helper exits. No stale PID or lock file needs removal.
export async function withPrivateSession(directory, pythonBinary, run) {
  const fd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    .catch(() => { throw new Error('SESSION_DIRECTORY_INVALID'); });
  try {
    const stat = await fd.stat();
    if ((stat.mode & 0o077) || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
      throw new Error('SESSION_DIRECTORY_INVALID');
    }
    const lock = spawnSync(pythonBinary, ['-I', '-c',
      'import fcntl, sys\ntry: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(75)'],
    {stdio: ['ignore', 'ignore', 'ignore', fd.fd], env: {PATH: '/usr/bin:/bin'}, timeout: 10_000});
    if (lock.status === 75) throw new Error('SESSION_BUSY');
    if (lock.status !== 0) throw new Error('SESSION_LOCK_UNAVAILABLE');
    return await run();
  } finally {
    await fd.close();
  }
}
