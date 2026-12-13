import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import process from "node:process";
import { spawn, execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttp, request as httpRequest } from "node:http";
import { createServer as createHttps, request as httpsRequest } from "node:https";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { URL, URLSearchParams, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

const virtualHost = "pilot-runtime.example.app.workbuddy.host";

function browserRequest(origin, cert, path, options = {}) {
  return new Promise((resolveRequest, reject) => {
    const request = httpsRequest(
      origin + path,
      {
        ca: cert,
        timeout: 2000,
        family: 4,
        lookup: (_, _options, callback) => callback(null, "127.0.0.1", 4),
        ...options,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () => {
          const text = Buffer.concat(chunks).toString();
          const body = res.headers["content-type"]?.includes("application/json")
            ? JSON.parse(text)
            : text;
          resolveRequest({ status: res.statusCode, headers: res.headers, body });
        });
      },
    );
    request.once("timeout", () => request.destroy(new Error("Loopback timeout")));
    request.once("error", reject);
    request.end(options.body);
  });
}

const OWNER = "managed-acceptance";
const API = "/merchant/api/v1/runtime-upgrade";
const PRODUCT = "/merchant/api/v1/products/edit-state?sku=acceptance-sku";
const FIRST = "9.1.0";
const SECOND = "9.1.1";
const REJECTED = "9.1.2";

async function login(origin, cert, password) {
  const request = (path, options) => browserRequest(origin, cert, path, options);
  const signedIn = await request("/admin/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password, next: "/merchant/trusted/upgrade" }).toString(),
  });
  assert.equal(signedIn.status, 303);
  assert.equal(signedIn.headers.location, "/merchant/trusted/upgrade");
  const cookie = signedIn.headers["set-cookie"][0].split(";")[0];
  const get = (path) => request(path, { headers: { cookie } });
  const page = await get("/merchant/trusted/upgrade");
  assert.equal(page.status, 200);
  assert.match(page.body,/升级云端接待服务/);
  assert.doesNotMatch(page.body,/工作台|<nav|alipay-form|weixin-panel/);
  assert.match(page.headers["content-security-policy"],/frame-ancestors 'none'/);
  const session = await get("/merchant/api/session");
  assert.equal(session.body.can_manage_runtime_upgrade,true);
  assert.equal(session.status, 200);
  assert.equal(typeof session.body.csrf_token, "string");
  const post = async (path, body) => {
    // The owner cookie is durable. Each new runtime issues its own CSRF token.
    const current = await get("/merchant/api/session");
    assert.equal(current.status, 200);
    return request(path, {
      method: "POST",
      headers: {
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        "x-csrf-token": current.body.csrf_token,
        ...(path===API+"/workbuddy/authorize"?{"x-kiwi-upgrade-entry":"conversation"}:{}),
      },
      body: JSON.stringify(body),
    });
  };
  return { cookie, get, post };
}

async function verifyWorkBuddy(client, origin, account, bootstrapToken) {
  const auth = await client.post(
    API + "/workbuddy/authorize",
    bootstrapToken ? { bootstrapToken } : {},
  );
  assert.equal(auth.status, 200, JSON.stringify(auth.body));
  const authorization = new URL(auth.body.authorization_url);
  assert.equal(
    authorization.origin + authorization.pathname,
    "https://www.workbuddy.cn/openapi/v2/authorize",
  );
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  const redirect = new URL(authorization.searchParams.get("redirect_uri"));
  assert.equal(redirect.origin, origin);
  redirect.searchParams.set("state", authorization.searchParams.get("state"));
  redirect.searchParams.set(
    "code",
    account + "." + authorization.searchParams.get("code_challenge"),
  );
  const back=await client.get(redirect.pathname + redirect.search);
  if(back.status===303)assert.equal(back.headers.location,"/merchant/trusted/upgrade");
  return back;
}

async function waitFor(check, predicate) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const result = await check().catch(() => undefined);
    if (result && predicate(result)) return result;
    await delay(50);
  }
  throw new Error("Merchant runtime did not reach the expected state");
}

async function runB(restart) {
  const env = process.env;
  const origin = env.TEST_ORIGIN;
  const cert = await readFile("loopback-cert.pem");
  await assert.rejects(readFile(env.TEST_FORBIDDEN_CONFIG), { code: "ERR_ACCESS_DENIED" });
  await assert.rejects(access(env.TEST_GONE_A), { code: "ERR_ACCESS_DENIED" });
  assert.throws(() => spawn(process.execPath, ["-e", ""]), { code: "ERR_ACCESS_DENIED" });
  const client = await login(origin, cert, env.TEST_PASSWORD);
  assert.notEqual(createHash("sha256").update(client.cookie).digest("hex"), env.TEST_A_SESSION_SHA);
  const status = (id) =>
    client.get(API + "/status" + (id ? "?operation_id=" + encodeURIComponent(id) : ""));
  const assertBusinessRuntime = async (version) => {
    const result = await client.get("/merchant/api/v1/runtime/status");
    assert.equal(result.status, 200);
    assert.equal(result.body.runtime_version, version);
    assert.equal(result.body.runtime_upgrade_available, true);
  };
  const product = async () => {
    const result = await client.get(PRODUCT);
    assert.equal(result.status, 200);
    assert.equal(result.body.table.runtime_owner_id, OWNER);
    assert.equal(result.body.table.products[0].sku, "acceptance-sku");
    return { digest: result.body.base_digest, rows: result.body.table.products };
  };
  if (restart) {
    const { successId, rejectedId, digest } = JSON.parse(env.TEST_RECEIPTS);
    const success = await status(successId);
    assert.equal(success.status, 200);
    assert.equal(success.body.runtimeVersion, SECOND);
    assert.equal(success.body.operation.id, successId);
    assert.equal(success.body.operation.state, "succeeded");
    const rolledBack = await status(rejectedId);
    assert.equal(rolledBack.status, 200);
    assert.equal(rolledBack.body.operation.id, rejectedId);
    assert.equal(rolledBack.body.operation.state, "rolled_back");
    await assertBusinessRuntime(SECOND);
    assert.equal((await product()).digest, digest);
    return console.log(JSON.stringify({ receiptsSurvivedRestart: true, runtimeVersion: SECOND }));
  }

  const initial = await status();
  assert.equal(initial.status, 200);
  assert.equal(initial.body.runtimeVersion, FIRST);
  await assertBusinessRuntime(FIRST);
  assert.equal(initial.body.verified, false);
  assert.equal(initial.body.needs_bootstrap, false);
  const wrong = await verifyWorkBuddy(client, origin, "different");
  assert.equal(wrong.status, 403);
  assert.equal(wrong.body.code, "account_mismatch");
  const prepare = (key) => client.post(API + "/prepare", { idempotency_key: key });
  const denied = await prepare("wrong-account");
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, "workbuddy_verification_required");
  assert.equal((await status()).body.operation, undefined);
  assert.equal((await verifyWorkBuddy(client, origin, "bound")).status, 303);
  assert.equal((await status()).body.verified, true);
  const original = await product();

  async function run(key, from, to, desiredState) {
    const accepted = await prepare(key);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(accepted.body.operation.state, "preparing");
    const id = accepted.body.operation.id;
    const prepared = await waitFor(
      () => status(id),
      (res) => res.body.operation?.state === "prepared",
    );
    assert.equal(prepared.body.operation.fromVersion, from);
    assert.equal(prepared.body.operation.toVersion, to);
    assert.equal((await prepare(key)).body.operation.id, id);
    const applied = await client.post(API + "/apply", { operation_id: id });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.operation.id, id);
    assert.equal(applied.body.operation.state, "applying");
    return waitFor(
      () => status(id),
      (res) => res.body.operation?.state === desiredState,
    );
  }

  const success = await run("upgrade-runtime", FIRST, SECOND, "succeeded");
  assert.equal(success.body.runtimeVersion, SECOND);
  await assertBusinessRuntime(SECOND);
  assert.equal(success.body.verified, false);
  assert.equal((await client.get("/readyz")).body.ready, true);
  assert.deepEqual(await product(), original);
  assert.equal((await verifyWorkBuddy(client, origin, "bound")).status, 303);
  const rolledBack = await run("reject-version-mismatch", SECOND, REJECTED, "rolled_back");
  assert.equal(rolledBack.body.runtimeVersion, SECOND);
  await assertBusinessRuntime(SECOND);
  assert.equal(rolledBack.body.operation.code, "UPGRADE_RUNTIME_VERSION_UNCONFIRMED");
  assert.equal((await client.get("/readyz")).body.ready, true);
  assert.deepEqual(await product(), original);
  console.log(
    JSON.stringify({
      successId: success.body.operation.id,
      rejectedId: rolledBack.body.operation.id,
      digest: original.digest,
      wrongAccountRejected: true,
      rollbackVerified: true,
    }),
  );
}

async function listen(server) {
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections?.();
  if (server.listening) await new Promise((ok) => server.close(ok));
}

async function reservePort() {
  const listener = createHttp();
  try {
    return await listen(listener);
  } finally {
    await close(listener);
  }
}

async function runHost() {
  const repository = resolve(process.argv[2] ?? ".");
  const entrypoint = join(repository, "dist/cloud/main.js");
  const scratch = await mkdtemp(join(repository, "merchant-host-"));
  const host = join(scratch, "host");
  const a = join(scratch, "A");
  const b = join(scratch, "B");
  const data = join(host, "data");
  const config = join(host, "cloud.config.json");
  await Promise.all([
    mkdir(data, { mode: 0o700, recursive: true }),
    mkdir(a, { mode: 0o700 }),
    mkdir(b, { mode: 0o700 }),
  ]);
  const catalog = createHttp((_, res) => res.writeHead(503).end());
  const port = await reservePort();
  const certFile = join(host, "loopback-cert.pem");
  const keyFile = join(host, "loopback-key.pem");
  execFileSync(
    "/usr/bin/openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=" + virtualHost,
      "-addext",
      "subjectAltName=DNS:" + virtualHost,
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ],
    { stdio: "ignore" },
  );
  await chmod(keyFile, 0o600);
  const cert = await readFile(certFile);
  const edge = createHttps({ cert, key: await readFile(keyFile) }, (req, res) => {
    const upstream = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, "x-forwarded-proto": "https" },
      },
      (reply) => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  let runtime;
  let runtimeLogs = "";
  const cancel = () => runtime?.kill("SIGTERM");
  process.once("SIGTERM", cancel);

  try {
    const origin = "https://" + virtualHost + ":" + (await listen(edge));
    const catalogOrigin = "http://127.0.0.1:" + (await listen(catalog));
    const profile = join(host, "merchant.yaml");
    const products = join(data, "products.json");
    const credentials = join(data, "workbuddy-test-oauth.json");
    const owner = OWNER;
    const password = randomBytes(24).toString("base64url");
    const merchant = [
      "runtime_version: 0.6.0",
      "protocol_version: shopping.negotiation/0.1",
      "agent_id: merchant-agent:" + owner,
      "role: merchant",
      "owner_id: " + owner,
      "name: Entry Smoke",
      "commerce:",
      "  base_url: " + catalogOrigin,
      "  token_env: KIWI_TEST_COMMERCE_TOKEN",
      "  backend: local_marketplace",
      "  allow_demo_price_fallback: false",
      "model:",
      "  provider: fake",
      "  model: fake-merchant-model",
      "runtime:",
      "  mode: once",
      "  poll_interval_seconds: 5",
      "  turn_timeout_seconds: 90",
      "  max_model_steps: 4",
      "  max_retries: 2",
      "merchant_policy:",
      "  min_unit_price_private: 1.00",
      "  max_auto_discount_percent: 10",
      "  inventory_source: marketplace",
      "  quote_ttl_seconds: 300",
      "  auto_negotiate: true",
    ].join("\n");
    const time = Date.now();
    const bootstrapToken = randomBytes(32).toString("base64url");
    await Promise.all([
      writeFile(profile, merchant, { mode: 0o600 }),
      writeFile(
        config,
        JSON.stringify({
          managed_upgrades: true,
          public_origin: origin,
          bind_host: "127.0.0.1",
          data_dir: data,
          profile,
          products_file: products,
          readiness_sku: "acceptance-sku",
          a2a_auth: { mode: "signature" },
          catalog_url: catalogOrigin,
          allow_insecure_catalog: true,
        }),
        { mode: 0o600 },
      ),
      writeFile(
        products,
        JSON.stringify({
          schema_version: "0.1.2",
          merchant_id: owner,
          source: "test_fixture",
          generated_at: new Date(time).toISOString(),
          products: [
            {
              sku: "acceptance-sku",
              title: "验收商品",
              currency: "CNY",
              unit: "piece",
              price: 128.5,
              moq: 2,
              updated_at: new Date(time - 1000).toISOString(),
              valid_until: new Date(time + 3600000).toISOString(),
              status: "active",
              stock: 20,
              test: false,
            },
          ],
        }),
        { mode: 0o600 },
      ),
      writeFile(
        credentials,
        JSON.stringify({
          clientId: "app_local_acceptance",
          clientSecret: "fixture-not-a-real-secret",
          pkce: "S256",
          scope: "user.profile.readable",
          bootstrapTokenSha256: createHash("sha256").update(bootstrapToken).digest("hex"),
        }),
        { mode: 0o600 },
      ),
      writeFile(join(b, "smoke.mjs"), await readFile(new URL(import.meta.url)), { mode: 0o600 }),
      writeFile(join(b, "loopback-cert.pem"), cert, { mode: 0o600 }),
    ]);
    const { writeAdminCredentials } = await import(
      pathToFileURL(join(repository, "dist/auth/merchant-sessions.js")).href
    );
    writeAdminCredentials(data, {
      principalId: "merchant-agent:" + owner,
      merchantId: owner,
      password,
    });
    const aLauncher = join(a, "launch.mjs");
    await writeFile(aLauncher, "console.log('A provisioned the hosted runtime');\n", {
      mode: 0o600,
    });
    const buildCandidate = async (publishedVersion, runtimeVersion) => {
      const bundle = join(scratch, "release-" + publishedVersion);
      await mkdir(bundle);
      await Promise.all([
        cp(join(repository, "dist"), join(bundle, "dist"), { recursive: true }),
        symlink(join(repository, "node_modules"), join(bundle, "node_modules"), "dir"),
        writeFile(
          join(bundle, "package.json"),
          JSON.stringify({ type: "module", version: runtimeVersion }),
        ),
      ]);
      return { directory: bundle, entrypoint: join(bundle, "dist/cloud/main.js") };
    };
    const bundles = {
      [SECOND]: await buildCandidate(SECOND, SECOND),
      [REJECTED]: await buildCandidate(REJECTED, "9.1.3"),
    };
    const adapter = join(host, "offline-boundaries.mjs");
    await writeFile(
      adapter,
      `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { registerHooks } from 'node:module';
      const fetchReal = globalThis.fetch;
      globalThis.fetch = async (input, options) => {
        if (String(input) !== 'https://www.workbuddy.cn/openapi/v2/token') return fetchReal(input, options);
        assert.equal(options.method, 'POST');
        assert.equal(options.redirect, 'error');
        const form = new URLSearchParams(options.body);
        assert.equal(form.get('client_id'), 'app_local_acceptance');
        assert.equal(form.get('grant_type'), 'authorization_code');
        const hash = createHash('sha256').update(form.get('code_verifier')).digest('base64url');
        const account = form.get('code').split('.')[0];
        assert.ok(['bound', 'different'].includes(account));
        assert.equal(form.get('code'), account + '.' + hash);
        return Response.json({ access_token: 'local-test', token_type: 'Bearer',
          expires_in: 3600, open_id: 'offline-account-' + account });
      };
      const provider = ${JSON.stringify(`
        const bundles = ${JSON.stringify(bundles)};
        export function createOfficialArtifactProvider() {
          return {
            async resolveLatest(current) {
              const version = ({ '${FIRST}': '${SECOND}', '${SECOND}': '${REJECTED}' })[current];
              return version && { version, handle: version, integrity: 'fixture', sourceCommit: 'fixture' };
            },
            async restore(artifact) {
              if (artifact.handle !== artifact.version || !Object.hasOwn(bundles, artifact.version)) {
                throw new Error('Unrecognized offline candidate');
              }
              return bundles[artifact.version];
            }
          };
        }
      `)};
      registerHooks({ load(url, context, nextLoad) {
        return url.endsWith('/dist/cloud/managed-upgrade/artifacts.js')
          ? { format: 'module', shortCircuit: true, source: provider }
          : nextLoad(url, context);
      } });
    `,
      { mode: 0o600 },
    );
    const runtimeEnv = {
      PATH: "/usr/bin:/bin",
      HOME: host,
      PORT: String(port),
      KIWI_CLOUD_ARTIFACT_ROOT: host,
      KIWI_CLOUD_CONFIG: config,
      KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: credentials,
      KIWI_TEST_COMMERCE_TOKEN: "fixture-use-only",
      NODE_OPTIONS: "--import=" + pathToFileURL(adapter).href,
    };
    async function startRuntime(withA) {
      runtime = spawn(process.execPath, [...(withA ? ["--import", aLauncher] : []), entrypoint], {
        cwd: host,
        env: runtimeEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const stream of [runtime.stdout, runtime.stderr])
        stream.on("data", (chunk) => {
          runtimeLogs += chunk;
        });
      await waitFor(
        () => browserRequest(origin, cert, "/livez"),
        (res) => res.status === 200,
      );
    }
    await startRuntime(true);
    assert.ok(runtimeLogs.includes("A provisioned the hosted runtime"));
    const clientA = await login(origin, cert, password);
    const first = await clientA.get(API + "/status");
    assert.equal(first.body.runtimeVersion, FIRST);
    assert.equal(first.body.needs_bootstrap, true);
    assert.equal((await verifyWorkBuddy(clientA, origin, "bound", bootstrapToken)).status, 303);
    assert.equal((await clientA.get(API + "/status")).body.verified, true);
    await rename(a, join(scratch, "A-offline"));
    await assert.rejects(access(a), { code: "ENOENT" });
    async function runIsolatedB(receipts) {
      const { stdout } = await exec(
        process.execPath,
        [
          "--permission",
          "--allow-fs-read=" + b,
          join(b, "smoke.mjs"),
          receipts ? "--restart-check" : "--client",
        ],
        {
          cwd: b,
          env: {
            PATH: "/usr/bin:/bin",
            HOME: b,
            TEST_ORIGIN: origin,
            TEST_PASSWORD: password,
            TEST_FORBIDDEN_CONFIG: config,
            TEST_GONE_A: a,
            TEST_A_SESSION_SHA: createHash("sha256").update(clientA.cookie).digest("hex"),
            ...(receipts ? { TEST_RECEIPTS: JSON.stringify(receipts) } : {}),
          },
          encoding: "utf8",
          timeout: 25000,
        },
      );
      return JSON.parse(stdout);
    }
    const receipts = await runIsolatedB();
    const exited = once(runtime, "exit");
    runtime.kill("SIGTERM");
    await exited;
    await startRuntime(false);
    const afterRestart = await runIsolatedB(receipts);
    console.log(
      JSON.stringify({
        wrongAccountRejected: receipts.wrongAccountRejected,
        rollbackVerified: receipts.rollbackVerified,
        ...afterRestart,
      }),
    );
  } catch (error) {
    console.error(runtimeLogs.replaceAll(scratch, "<temporary-smoke>"));
    throw error;
  } finally {
    process.off("SIGTERM", cancel);
    if (runtime && runtime.exitCode === null && runtime.signalCode === null) {
      const exited = once(runtime, "exit");
      runtime.kill("SIGTERM");
      await exited;
    }
    await Promise.all([close(edge), close(catalog)]);
    await rm(scratch, { recursive: true, force: true });
  }
}

if (["--client", "--restart-check"].includes(process.argv[2]))
  await runB(process.argv[2] === "--restart-check");
else await runHost();
