import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { invoke } from '../scripts/kiwi-tool.mjs';

function temporaryDirectory(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'wb-shopping-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function launcherFixture(root, onCall, duplicateInit = false) {
  const path = join(root, 'fixture.mjs');
  writeFileSync(path, `
    import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    function reply(id, result) { console.log(JSON.stringify({ jsonrpc: '2.0', id, result })); }
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialize') {
        reply(id, { protocolVersion: '2025-06-18' });
        if (${duplicateInit}) reply(id, { protocolVersion: '2025-06-18' });
      }
      if (method === 'tools/call') { ${onCall} }
    }
  `);
  return path;
}

test('only ordinary search has a 15-second budget; explicit waiting and task readback keep the full budget', async t => {
  const root = temporaryDirectory(t);
  const launcher = launcherFixture(root, "reply(id, { structuredContent: { tool: params.name, status: 'completed' } });");
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const quickSearch = invoke({ tool: 'kiwi_search', args: { query: 'fixture' }, launcher });
  const checkQuickSearch = assert.rejects(quickSearch, { message: 'KIWI_SEARCH_TIMEOUT' });
  const waiting = invoke({ tool: 'kiwi_search', args: { query: 'fixture' }, launcher, waitForReady: true });
  const readback = invoke({ tool: 'kiwi_get_task', args: { task_id: 'fixture' }, launcher });
  t.mock.timers.tick(15_000);
  await checkQuickSearch;
  assert.deepEqual((await waiting).structuredContent, { tool: 'kiwi_search', status: 'completed' });
  assert.deepEqual((await readback).structuredContent, { tool: 'kiwi_get_task', status: 'completed' });
});

test('background search has a separate two-minute budget and never applies to writes', async t => {
  const root = temporaryDirectory(t);
  const launcher = launcherFixture(root, "reply(id, { structuredContent: {} });");
  const options = { args: {}, launcher, backgroundSearch: true };
  await assert.rejects(invoke({ ...options, tool: 'kiwi_request_quotes' }), /INVALID_TOOL_REQUEST/);
  await assert.rejects(invoke({ ...options, tool: 'kiwi_search', waitForReady: true }), /INVALID_TOOL_REQUEST/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const outcome = assert.rejects(invoke({ ...options, tool: 'kiwi_search' }), /KIWI_SEARCH_TIMEOUT/)
    .then(() => { settled = true; });
  t.mock.timers.tick(119_999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await outcome;
});

test('an interrupted negotiation has an unknown outcome and is sent only once', async t => {
  const root = temporaryDirectory(t);
  const calls = join(root, 'calls');
  const launcher = launcherFixture(root, `
    appendFileSync(${JSON.stringify(calls)}, params.name + '\\n');
    setTimeout(() => process.exit(1), 50);
  `, true);
  const result = await invoke({ tool: 'kiwi_negotiate', args: { task_id: 'fixture' }, launcher });
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent, { code: 'OUTCOME_UNKNOWN', causeCode: 'KIWI_RUNTIME_STOPPED' });
  assert.equal(readFileSync(calls, 'utf8'), 'kiwi_negotiate\n');
  await assert.rejects(invoke({ tool: 'kiwi_negotiate', args: {}, launcher, waitForReady: true }), /INVALID_TOOL_REQUEST/);
});

test('stderr prose containing a code is not a launcher hold', async t => {
  const root = temporaryDirectory(t);
  const launcher = join(root, 'stop.mjs');
  writeFileSync(launcher, "process.stderr.write('optional npm message: NPM_12_UNAVAILABLE\\n');");
  await assert.rejects(invoke({ tool: 'kiwi_search', args: {}, launcher }), { message: 'KIWI_RUNTIME_STOPPED' });
});

test('the packaged CLI identifies missing Python, missing npm 12 and an unsupported host', {
  skip: !['darwin', 'linux'].includes(process.platform),
}, t => {
  const root = temporaryDirectory(t);
  const archive = join(root, 'skill.zip');
  const packager = fileURLToPath(new URL('../../package-online-shopping-skill.mjs', import.meta.url));
  execFileSync(process.execPath, [packager, '--out', archive]);
  execFileSync('unzip', ['-q', archive, '-d', root]);
  const cli = join(root, 'online-shopping-assistant', 'scripts', 'kiwi-tool.mjs');
  const bin = join(root, 'bin');
  const home = join(root, 'test-home');
  for (const directory of [bin, home]) mkdirSync(directory, { mode: 0o700 });
  const node = join(bin, 'node');
  // The launcher looks beside process.execPath as well as on PATH.
  copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
  function run(name, nodeArgs = []) {
    const workspace = join(root, name);
    mkdirSync(workspace, { mode: 0o700 });
    return spawnSync(node, [...nodeArgs, cli, '--workspace', workspace], {
      cwd: workspace, env: { HOME: home, PATH: bin, TMPDIR: root },
      input: JSON.stringify({ tool: 'kiwi_search', arguments: { query: 'fixture' } }),
      encoding: 'utf8', timeout: 8000,
    });
  }
  const pythonMissing = run('without-python');
  assert.equal(pythonMissing.status, 1);
  assert.equal(pythonMissing.stderr, 'KIWI_SKILL_HOLD:RUNTIME_DEPENDENCY_MISSING\n');
  assert.equal(pythonMissing.stdout, '');

  const python = join(bin, 'python3');
  writeFileSync(python, '#!/bin/sh\nexit 1\n');
  chmodSync(python, 0o700);
  const npmMissing = run('without-npm');
  assert.equal(npmMissing.status, 1, npmMissing.stderr);
  const npmError = JSON.parse(npmMissing.stdout);
  assert.equal(npmError.isError, true);
  assert.equal(npmError.structuredContent.requestSent, false);
  assert.match(npmError.content[0].text, /NPM_12_UNAVAILABLE/);

  const simulatedWindows = run('unsupported-host', ['--import', "data:text/javascript,Object.defineProperty(process,'platform',{value:'win32'})"]);
  assert.equal(simulatedWindows.status, 1);
  assert.equal(simulatedWindows.stderr, 'KIWI_SKILL_HOLD:PLATFORM_UNSUPPORTED\n');
  assert.equal(existsSync(join(root, 'unsupported-host', '.kiwi-workbuddy-buyer-v1')), false);
});
