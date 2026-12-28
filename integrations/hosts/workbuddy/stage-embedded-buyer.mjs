import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, posix, relative } from 'node:path';
import { build } from 'esbuild';
import { embeddedBuyerPackage as kiwi } from './kiwi-sourcing/runtime/backend-client.mjs';

const runtimePrefix = 'runtime/buyer';
const notices = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'NOTICE', 'NOTICE.md', 'COPYING'];
const SCHEMA_LOADER_PATTERN =
  /dist\/(?:contracts\/(?:northbound-schema|negotiation-schema|schemas|cloud-contracts)|discovery\/catalog-source\/(?:kiwi-schema|schema)|mcp\/procurement-tools)\.js$/;

function createEmbeddedBuyerPlugin(stats) {
  return {
    name: 'kiwi-embedded-buyer-bundle',
    setup(pluginBuild) {
      pluginBuild.onLoad({ filter: SCHEMA_LOADER_PATTERN }, (args) => {
        let code = readFileSync(args.path, 'utf8');
        let prefix = '';
        if (code.includes('require("ajv/dist/2020.js")')) {
          prefix += 'import __kiwiAjv2020 from "ajv/dist/2020.js";\n';
          code = code.replaceAll('require("ajv/dist/2020.js")', '(__kiwiAjv2020.default ?? __kiwiAjv2020)');
          stats.ajvRewrites += 1;
        }
        if (code.includes('require("ajv-formats")')) {
          prefix += 'import __kiwiAjvFormats from "ajv-formats";\n';
          code = code.replaceAll('require("ajv-formats")', '(__kiwiAjvFormats.default ?? __kiwiAjvFormats)');
          stats.ajvRewrites += 1;
        }
        if (code.includes('require("ajv")')) {
          prefix += 'import __kiwiAjv from "ajv";\n';
          code = code.replaceAll('require("ajv")', '(__kiwiAjv.default ?? __kiwiAjv)');
          stats.ajvRewrites += 1;
        }
        if (code.includes('function packageRoot()')) {
          prefix += 'import { existsSync as __kiwiExistsSync } from "node:fs";\n';
          const replaced = code.replace(
            /function packageRoot\(\)\s*\{[\s\S]*?\n\}/,
            `function packageRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (__kiwiExistsSync(path.join(dir, "contracts"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}`,
          );
          assert.notEqual(replaced, code, `Failed to rewrite packageRoot() in ${args.path}`);
          code = replaced;
          stats.packageRootRewrites += 1;
        }
        return { contents: prefix + code, loader: 'js' };
      });
    },
  };
}

export async function stageEmbeddedBuyer(root, stage) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const files = new Map();
  const npmPackages = new Set();

  function add(source, destination = source) {
    const file = join(root, source);
    assert(lstatSync(file).isFile(), `Expected a regular runtime file: ${source}`);
    files.set(destination, readFileSync(file));
  }

  function addDirectory(directory) {
    for (const item of readdirSync(join(root, directory), { withFileTypes: true })) {
      const file = posix.join(directory, item.name);
      if (item.isDirectory()) addDirectory(file);
      else add(file, `${kiwi}/${file}`);
    }
  }

  // Bundle the embedded buyer runtime into a compact set of ESM chunks while
  // preserving the contracts JSON tree, third-party license notices, and the
  // entry points exercised by both production MCP launch and offline audits.
  // Every emitted byte is still hashed into runtime/buyer-files.json and
  // verified before launch.
  const outRoot = join(root, 'embedded-buyer-dist');
  const rewriteStats = { ajvRewrites: 0, packageRootRewrites: 0 };
  const { metafile, outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: {
      'mcp/cli': 'dist/mcp/cli.js',
      'buyer-core/a2a-negotiator': 'dist/buyer-core/a2a-negotiator.js',
      'buyer-core/service': 'dist/buyer-core/service.js',
      'buyer-core/store': 'dist/buyer-core/store.js',
      'mcp/tools': 'dist/mcp/tools.js',
    },
    outdir: outRoot,
    bundle: true,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
    platform: 'node',
    target: 'node22',
    format: 'esm',
    packages: 'bundle',
    external: ['node:*'],
    banner: {
      js: 'import { createRequire as __kiwiBannerCreateRequire } from "node:module"; const require = __kiwiBannerCreateRequire(import.meta.url);',
    },
    preserveSymlinks: true,
    write: false,
    metafile: true,
    plugins: [createEmbeddedBuyerPlugin(rewriteStats)],
  });
  assert(rewriteStats.ajvRewrites >= 3, 'Expected AJV loaders to be bundled');
  assert(rewriteStats.packageRootRewrites >= 3, 'Expected schema packageRoot() helpers to be rewritten');

  for (const output of Object.values(metafile.outputs)) {
    for (const dependency of output.imports) {
      assert(!dependency.external || isBuiltin(dependency.path), `Unbundled buyer dependency: ${dependency.path}`);
    }
  }

  for (const input of Object.keys(metafile.inputs)) {
    assert.equal(posix.normalize(input), input);
    if (input === 'package.json' || input.startsWith('dist/')) continue;
    const match = /^((?:node_modules\/(?:@[^/]+\/)?[^/]+\/)*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    assert(match && lock.packages[match[1]], `Unexpected runtime dependency: ${input}`);
    npmPackages.add(match[1]);
  }

  for (const emitted of outputFiles) {
    const rel = relative(outRoot, emitted.path).split('\\').join('/');
    assert(!rel.startsWith('..') && rel.length > 0, `Unexpected emitted file: ${emitted.path}`);
    files.set(`${kiwi}/dist/${rel}`, Buffer.from(emitted.contents));
  }

  for (const directory of npmPackages) {
    const meta = `${directory}/package.json`;
    const installed = JSON.parse(readFileSync(join(root, meta), 'utf8'));
    assert.equal(installed.version, lock.packages[directory].version, `Run npm ci for ${directory}`);
    for (const notice of notices) {
      const source = `${directory}/${notice}`;
      // Keep nested versions' notices distinct without shipping npm directory names.
      if (existsSync(join(root, source))) add(source, source.replaceAll('node_modules/', 'vendor/'));
    }
  }
  addDirectory('contracts');
  add('LICENSE', `${kiwi}/LICENSE`);
  files.set(`${kiwi}/package.json`, JSON.stringify({
    name: pkg.name,
    version: pkg.version,
    type: pkg.type,
    license: pkg.license,
  }) + '\n');
  files.set(`${kiwi}/dist/cli.js`, [
    "import { runMcpServe } from './mcp/cli.js';",
    "if (process.argv[2] !== 'mcp' || process.argv[3] !== 'serve') process.exit(2);",
    'process.exitCode = await runMcpServe(process.argv.slice(4), { targetedNegotiation: true });',
    '',
  ].join('\n'));

  const digests = {};
  const staged = [];
  for (const file of [...files.keys()].sort()) {
    const content = files.get(file);
    const relativePath = `${runtimePrefix}/${file}`;
    const destination = join(stage, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
    digests[file] = createHash('sha256').update(content).digest('hex');
    staged.push(relativePath);
  }
  const manifest = 'runtime/buyer-files.json';
  writeFileSync(join(stage, manifest), JSON.stringify(digests) + '\n');
  return [...staged, manifest];
}
