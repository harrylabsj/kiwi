import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runtimeFiles } from './kiwi-sourcing/scripts/package-manifest.mjs';
import { verifyFiles } from './kiwi-procurement-expert/runtime/bundle-verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, 'online-shopping-assistant');
const runtime = join(here, 'kiwi-sourcing/runtime');
const expert = join(here, 'kiwi-procurement-expert/runtime');
const local = [
  'SKILL.md',
  'scripts/kiwi-tool.mjs',
  'scripts/price.mjs',
  ...['comparison-rules.md', 'kiwi-inquiry-and-negotiation.md', 'output-format.md', 'platform-research.md']
    .map(file => `references/${file}`),
];

function safe(base, file) {
  const target = resolve(base, file);
  assert(target.startsWith(base + sep));
  assert(lstatSync(target).isFile());
  assert(realpathSync(target).startsWith(realpathSync(base) + sep));
  return target;
}

const runtimeSources = new Map(runtimeFiles.map(file => [file, safe(runtime, file)]));
runtimeSources.set('expert-data.mjs', safe(expert, 'expert-data.mjs'));

const sources = new Map(local.map(file => [file, safe(root, file)]));
sources.set('scripts/bundle-verify.mjs', safe(expert, 'bundle-verify.mjs'));
for (const [file, source] of runtimeSources) {
  const relative = `scripts/${file}`;
  assert(!sources.has(relative), `Duplicate skill file: ${relative}`);
  sources.set(relative, source);
}
// WorkBuddy accepts at most one resource directory beneath the skill root.
const manifest = 'references/runtime-files.json';
for (const file of [...sources.keys(), manifest]) {
  assert(/^[^/]+(?:\/[^/]+)?$/.test(file), `Skill package path is too deep: ${file}`);
}

const skill = readFileSync(sources.get('SKILL.md'), 'utf8');
assert.match(skill, /^name: online-shopping-assistant$/m);
const version = '1.4.0';
assert.match(skill, /^display_name: 网购比价助手$/m);
assert.equal(/^version: ([^\s]+)$/m.exec(skill)?.[1], version);
assert(skill.includes('scripts/kiwi-tool.mjs'));
assert(skill.includes('保留型号数字'));
assert(skill.includes('不带预算或价格区间'));
assert(skill.includes('后续筛选核价'));
assert(!skill.includes('`kiwi-sourcing` 连接器'));
const reference = readFileSync(sources.get('references/kiwi-inquiry-and-negotiation.md'), 'utf8');
assert(reference.includes('scripts/kiwi-tool.mjs'));
console.log(`Validated 网购比价助手 ${version} with bundled Kiwi runtime (${runtimeSources.size} files).`);

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--check') process.exit(0);
assert(args.length === 2 && args[0] === '--out', 'Usage: node package-online-shopping-skill.mjs --check | --out /path/package.zip');
const output = resolve(args[1]);
assert(output.endsWith('.zip') && !existsSync(output), 'Choose a new ZIP path');
mkdirSync(dirname(output), { recursive: true });
const stage = mkdtempSync(join(tmpdir(), 'kiwi-skill-'));

try {
  const name = 'online-shopping-assistant';
  const dir = join(stage, name);
  const entries = [];
  function stageFile(relative, source) {
    const destination = join(dir, relative);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(source, destination);
    entries.push(`${name}/${relative}`);
    return destination;
  }

  const hashes = new Map();
  for (const [relative, source] of sources) {
    const destination = stageFile(relative, source);
    // The standalone npm buyer (0.12.51) advertises bounded follow acknowledgments.
    // Pin the exact schema in both packaged locales without changing other hosts.
    if (/^scripts\/mcp-tools-0\.12\.12(?:-zh)?\.json$/.test(relative)) {
      const tools = JSON.parse(readFileSync(destination, 'utf8'));
      const updates = tools.find(tool => tool.name === 'kiwi_get_follow_updates');
      assert.deepEqual(updates.inputSchema.properties, {});
      updates.inputSchema.properties.watermarks = {
        type: 'object', maxProperties: 500, additionalProperties: { type: 'string' },
      };
      writeFileSync(destination, JSON.stringify(tools, null, 2) + '\n');
    }
    if (relative.startsWith('scripts/')) {
      hashes.set(relative.slice('scripts/'.length), createHash('sha256').update(readFileSync(destination)).digest('hex'));
    }
  }
  const expected = new Map(hashes);
  verifyFiles(join(dir, 'scripts'), expected);
  assert.equal(expected.size, 0, 'Missing runtime files in the staged skill');
  writeFileSync(join(dir, manifest), JSON.stringify(Object.fromEntries(hashes)) + '\n');
  entries.push(`${name}/${manifest}`);

  const archive = join(stage, 'skill.zip');
  const zip = spawnSync('zip', ['-X', archive, ...entries], { cwd: stage, encoding: 'utf8' });
  assert.equal(zip.status, 0, zip.error?.message ?? zip.stderr);
  const list = spawnSync('unzip', ['-Z1', archive], { encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.stdout.trim().split('\n').sort(), entries.sort());
  const check = spawnSync('unzip', ['-t', archive], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stdout + check.stderr);
  cpSync(archive, output, { force: false, errorOnExist: true });
  console.log(`Created ${output}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
