/** Isolated deployment provider for tests only. Uses the real prepare script
 * with a minimal lock and inert application. Never signs ownership or deploys. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, cpSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openingModules } from "../lib/merchant-opening-package.mjs";
import { createOpeningHost } from "../../integrations/hosts/workbuddy/kiwi-merchant-instance-stdio/opening-host.mjs";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const placeholder = join(
  repo,
  "integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/first-publish",
);
const hash = (data) => "sha256:" + createHash("sha256").update(data).digest("hex");
function write(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), {
    mode: 0o600,
  });
}
function inventory(root, paths) {
  const files = paths.map((path) => {
    const bytes = readFileSync(join(root, path));
    return { path, size: bytes.length, sha256: hash(bytes) };
  });
  return {
    files,
    artifact_sha256: hash(
      files
        .map((f) => f.path + "\0" + f.sha256)
        .sort()
        .join("\n"),
    ),
  };
}
export async function openingFactory() {
  return process.env.KIWI_TEST_OPENING_HOST
    ? (await import(pathToFileURL(process.env.KIWI_TEST_OPENING_HOST).href)).createOpeningHost
    : createOpeningHost;
}
export const fixtureScope = hash("temporary-owner");

export async function hostFixture(
  root,
  origin = "https://kiwi-fixture.app.workbuddy.host",
  runtimeProgram,
  providers = {},
) {
  const create = await openingFactory();
  const workspace = join(root, "application"),
    privateDir = join(root, "owner"),
    source = join(root, "package");
  const target = join(workspace, "publish"),
    appId = "isolated-workbuddy-test";
  for (const dir of [privateDir, source, target]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(workspace, ".wbapp_" + appId + ".genie");
  write(marker, "appId: " + appId + "\nlocalDir: publish\n");
  for (const name of ["index.js", "package.json"])
    cpSync(join(placeholder, name), join(target, name));
  const placeholderSha256 = inventory(target, ["index.js", "package.json"]).artifact_sha256;
  const manifest = runtimeProgram ? runtimeProgram(source) : minimalProgram(source);
  const release = {
    directory: source,
    artifactSha256: manifest.artifact_sha256,
    version: manifest.runtime_version,
    placeholderSha256,
  };
  const accountScope = fixtureScope;
  const app = { appId, origin, accountScope, persistentStorage: true, a2a: true, newStore: true };
  const deployed = {
    appId,
    origin,
    accountScope,
    reused: true,
    ready: false,
    shareLink: origin + "/?sharecode=isolated-share-access",
  };
  const custody = [];
  const desktopDir = join(root, "desktop");
  mkdirSync(desktopDir, { recursive: true, mode: 0o700 });
  Object.assign(providers, {
    desktopDir,
    workspace,
    privateDir,
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers["x-share-code"], "isolated-share-access");
      if (url === origin + "/livez") return Response.json({ ok: true, node: process.version });
      assert.equal(url, origin + "/readyz");
      return Response.json(
        {
          ready: false,
          checked_at: new Date().toISOString(),
          checks: {
            identity: { ok: true },
            storage: { ok: true },
            policy: { ok: true },
            products: { ok: false, code: "PRODUCTS_NOT_CONFIGURED" },
          },
        },
        { status: 503 },
      );
    },
    verifiedApplication: async () => ({
      storeInventory: { scope: "account", complete: true, accountScope: app.accountScope,
        existingStores: app.newStore ? 0 : 1 },
      ...app,
    }),
    verifiedRelease: async () => ({ ...release }),
    verifiedDeployment: async () => ({ ...deployed }),
    storeCredential: async (identity, password) => {
      assert.equal(password.length, 43);
      custody.push({ identity, reference: password });
      return true;
    },
    startAdapter: () => {
      throw Error("no adapter");
    },
  });
  const open = () => create(providers);
  function place(prepared) {
    assert.equal(prepared.status, "prepared");
    cpSync(prepared.directory, target, { recursive: true, force: true });
    deployed.digest = prepared.digest;
    deployed.ready = true;
    return JSON.parse(readFileSync(join(target, "cloud.config.json"), "utf8")).workbuddy_opening;
  }
  const publications = [];
  providers.authorizePublication = async (request) =>
    request.appId === appId &&
    request.origin === origin &&
    request.targetDirectory === realpathSync(target);
  providers.publishOriginal = async (request) => {
    publications.push(request.digest);
    place({ ...request, status: "prepared" });
  };
  return {
    open,
    place,
    app,
    deployed,
    providers,
    custody,
    source,
    release,
    marker,
    target,
    workspace,
    privateDir,
    publications,
  };
}

export async function stageIsolatedOpening(root, origin, name, lookup) {
  const sample = await hostFixture(root, origin);
  if (lookup) {
    const original = sample.providers.verifiedApplication;
    sample.providers.verifiedApplication = async () => {
      const app = await original();
      const { catalog, confirmedOpening } = lookup();
      app.storeInventory.catalog = { ...catalog, accountScope: app.accountScope };
      return { ...app, confirmedOpening };
    };
  }
  const prepared = await sample.open().prepare(name);
  assert.equal(prepared.status, "prepared", prepared.code);
  assert.equal(prepared.replay, false);
  const publish = sample.providers.publishOriginal;
  sample.providers.publishOriginal = async (request) => {
    await publish(request);
    throw Error("simulated response loss");
  };
  const sent = await sample.open().submitOnce();
  assert.equal(sent.code, "CHECK_ORIGINAL_DEPLOYMENT");
  assert.deepEqual(await sample.open().submitOnce(), {
    status: "awaiting_deployment",
    replay: true,
  });
  assert.equal(sample.publications.length, 1);
  const opening = JSON.parse(
    readFileSync(join(sample.target, "cloud.config.json"), "utf8"),
  ).workbuddy_opening;
  const resumed = await sample.open().prepare(name);
  assert.deepEqual(resumed, { ...prepared, replay: true });
  assert.equal(sample.custody.length, 1);
  assert.ok(sample.custody[0].reference.every((byte) => byte === 0));
  assert.equal(sample.custody[0].identity.owner, opening.runtime_owner);
  return {
    opening,
    attestation: {
      inventory: (await sample.providers.verifiedApplication()).storeInventory,
      deployment: await sample.providers.verifiedDeployment(),
      release: sample.release.artifactSha256,
      installed: JSON.parse(readFileSync(join(sample.target, "build-manifest.json"), "utf8")).artifact_sha256,
    },
    send: async (child, selection) => {
      sample.providers.startAdapter = () => child;
      const result = await sample.open().handoff(selection);
      assert.deepEqual(result, { status: "handed_off" });
    },
  };
}

function minimalProgram(source) {
  const { name, type, version, kiwiStoreOpeningProtocol } = JSON.parse(
    readFileSync(join(repo, "packages/merchant-cloud/package.json"), "utf8"),
  );
  const pkg = { name, type, version, kiwiStoreOpeningProtocol };
  write(join(source, "package.json"), pkg);
  write(join(source, "deployment-lock.json"), {
    ...pkg,
    lockfileVersion: 3,
    packages: { "": pkg },
  });
  write(join(source, "index.js"), 'import "./app/cloud/main.js";\n');
  write(join(source, "app/cloud/main.js"), "throw Error('not a hosted application');\n");
  cpSync(join(repo, "scripts/lib/merchant-opening-package.mjs"), join(source, "scripts/merchant-opening-package.mjs"));
  for (const file of openingModules)
    cpSync(join(repo, "dist", file.slice(4)), join(source, file));
  cpSync(join(repo, "packages/merchant-cloud/prepare.mjs"), join(source, "prepare.mjs"));
  const manifest = {
    artifact_kind: "kiwi-merchant-cloud-package",
    runtime_version: pkg.version,
    ...inventory(source, [
      ...openingModules,
      "scripts/merchant-opening-package.mjs",
      "app/cloud/main.js",
      "index.js",
      "package.json",
      "deployment-lock.json",
      "prepare.mjs",
    ]),
  };
  write(join(source, "build-manifest.json"), manifest);
  return manifest;
}
