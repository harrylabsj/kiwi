import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { dirname, join, isAbsolute } from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SEARCH_TIMEOUT_MS = 15_000;
const BACKGROUND_SEARCH_MS = 120_000;
const FULL_TIMEOUT_MS = 600_000;
const allowedTools = new Set(['kiwi_search', 'kiwi_request_quotes', 'kiwi_get_task', 'kiwi_negotiate']);
const launcherHoldCodes = new Set([
  'PLATFORM_UNSUPPORTED', 'NODE_VERSION_UNSUPPORTED', 'NODE_RUNTIME_UNVERIFIED',
  'RUNTIME_DEPENDENCY_MISSING', 'NPM_12_UNAVAILABLE', 'PLUGIN_DATA_UNAVAILABLE',
  'PLUGIN_DATA_INVALID', 'INSTANCE_DATA_UNAVAILABLE', 'INSTANCE_DATA_NOT_PRIVATE',
  'INSTANCE_STATE_INCOMPLETE', 'INSTANCE_STATE_CORRUPT', 'INSTANCE_STATE_CONFLICT',
  'TOOL_BASELINE_INVALID',
]);

export async function invoke({
  tool, args, launcher, node = process.execPath, dataDirectory, waitForReady = false, backgroundSearch = false,
  timeoutMs = backgroundSearch ? BACKGROUND_SEARCH_MS :
    tool === 'kiwi_search' && !waitForReady ? SEARCH_TIMEOUT_MS : FULL_TIMEOUT_MS,
}) {
  if (!allowedTools.has(tool) || !args || typeof args !== 'object' || Array.isArray(args) ||
      (waitForReady && backgroundSearch) || ((waitForReady || backgroundSearch) && tool !== 'kiwi_search')) throw new Error('INVALID_TOOL_REQUEST');
  const writesToMerchant = tool === 'kiwi_request_quotes' || tool === 'kiwi_negotiate';
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    if (dataDirectory) Object.assign(env, { CODEBUDDY_PLUGIN_DATA: dataDirectory, KIWI_EXPERT_DEFER_PREPARE: '1' });
    // Fixed WorkBuddy asset ID; never read attribution from tool arguments.
    const child = spawn(node, [launcher, 'os_b8010c654e343791'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let stderrTail = '';
    let settled = false;
    let nextId = 1;
    let pendingId = 1;
    let retryTimer;
    const deadline = setTimeout(() => {
      fail(tool === 'kiwi_search' ? 'KIWI_SEARCH_TIMEOUT' : 'KIWI_STARTUP_TIMEOUT');
    }, timeoutMs);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(retryTimer);
      reader.close();
      child.stdin.end();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        // Give the launcher time to cancel its preparation subprocess and release its lock.
        const reap = setTimeout(() => child.kill('SIGKILL'), 3_500);
        reap.unref();
        child.once('close', () => clearTimeout(reap));
      }
      if (error) reject(error);
      else resolve(result);
    }

    function fail(code) {
      if (writesToMerchant && pendingId > 1) {
        return finish(null, {
          isError: true,
          structuredContent: { code: 'OUTCOME_UNKNOWN', causeCode: code },
          content: [{ type: 'text', text: '发送结果未知。使用已有任务编号回读。没有编号时保留原请求，不自动重发。' }],
        });
      }
      finish(new Error(code));
    }

    function send(message) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    }
    function callTool() {
      pendingId = ++nextId;
      send({ id: pendingId, method: 'tools/call', params: { name: tool, arguments: args } });
    }

    // A closed pipe may precede the launcher's diagnostic. 'close' runs after stderr is drained.
    child.stdin.on('error', () => {});
    child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-2048); });
    child.once('error', () => fail('KIWI_STARTUP_FAILED'));
    child.once('close', () => {
      const code = /^KIWI_LAUNCHER_HOLD:([A-Z0-9_]+)\r?$/m.exec(stderrTail)?.[1];
      fail(launcherHoldCodes.has(code) ? code : 'KIWI_RUNTIME_STOPPED');
    });
    reader.on('line', line => {
      if (settled) return;
      let message;
      try { message = JSON.parse(line); } catch { return fail('KIWI_PROTOCOL_ERROR'); }
      if (pendingId === null || message?.id !== pendingId || message.method) return;
      if (!message.error && (!message.result || typeof message.result !== 'object')) return fail('KIWI_PROTOCOL_ERROR');
      const initialized = pendingId === 1;
      pendingId = null;
      if (initialized) {
        if (message.error) return fail('KIWI_INITIALIZATION_FAILED');
        send({ method: 'notifications/initialized' });
        return callTool();
      }
      if (message.error) return finish(null, { isError: true, error: message.error });
      const result = message.result;
      if (result.isError && result.structuredContent?.code === 'PREPARATION_IN_PROGRESS' &&
          result.structuredContent.requestSent === false) {
        retryTimer = setTimeout(callTool, 1000);
        return;
      }
      finish(null, result);
    });
    send({ id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'workbuddy-shopping-skill', version: '1.0.0' },
    } });
  });
}

async function verifyBundledRuntime(runtime) {
  try {
    const { verifyFiles } = await import('./bundle-verify.mjs');
    const manifest = JSON.parse(readFileSync(new URL('../references/runtime-files.json', import.meta.url), 'utf8'));
    const expected = new Map(Object.entries(manifest));
    if (!expected.has('production-launcher.mjs') || !expected.has('expert-data.mjs') ||
        !lstatSync(runtime).isDirectory()) {
      throw new Error('BUNDLED_RUNTIME_INVALID');
    }
    verifyFiles(runtime, expected);
    if (expected.size > 0) throw new Error('BUNDLED_RUNTIME_INVALID');
  } catch {
    throw new Error('BUNDLED_RUNTIME_INVALID');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [flag, path, option, ...extra] = process.argv.slice(2);
    if (flag !== '--workspace' || !path || !isAbsolute(path)) throw new Error('KIWI_WORKSPACE_REQUIRED');
    if (extra.length || ![undefined, '--wait-for-ready', '--background-search'].includes(option)) throw new Error('INVALID_REQUEST');
    if (!['darwin', 'linux'].includes(process.platform)) throw new Error('PLATFORM_UNSUPPORTED');
    const workspace = realpathSync(path);
    if (realpathSync(process.cwd()) !== workspace) throw new Error('KIWI_WORKSPACE_MISMATCH');
    let input = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      input += chunk;
      if (Buffer.byteLength(input) > 256 * 1024) throw new Error('INPUT_TOO_LARGE');
    }
    const { tool, arguments: args } = JSON.parse(input);
    const runtime = dirname(fileURLToPath(import.meta.url));
    await verifyBundledRuntime(runtime);
    const { expertDataDirectory } = await import(new URL('./expert-data.mjs', import.meta.url));
    const result = await invoke({
      tool, args: args ?? {}, waitForReady: option === '--wait-for-ready', backgroundSearch: option === '--background-search',
      dataDirectory: expertDataDirectory(workspace), launcher: join(runtime, 'production-launcher.mjs'),
    });
    process.stdout.write(JSON.stringify(result) + '\n');
    if (result.isError) process.exitCode = 1;
  } catch (error) {
    const reason = /^[A-Z0-9_]+$/.test(error?.message ?? '') ? error.message : 'INVALID_REQUEST';
    process.stderr.write(`KIWI_SKILL_HOLD:${reason}\n`);
    process.exitCode = 1;
  }
}
