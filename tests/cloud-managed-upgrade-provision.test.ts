import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { provisionWorkBuddyUpgrade } from "../src/cloud/managed-upgrade/provision.js";
import { openWorkBuddyUpgradeIdentity } from "../src/cloud/managed-upgrade/workbuddy-identity.js";

describe("WorkBuddy upgrade provisioning", () => {
  let root: string;
  let data: string;
  let codeDirectory: string;
  let target: string;
  let opts: Parameters<typeof provisionWorkBuddyUpgrade>[0];
  const client = {
    clientId: "app_example",
    clientSecret: "example-client-secret",
    scope: "user.profile.readable",
    pkce: "S256",
  };

  beforeEach(() => {
    // Cloud configuration forbids runtime data below the process temp directory.
    root = realpathSync(mkdtempSync(join(process.cwd(), ".test-upgrade-provision-")));
    data = join(root, "data");
    codeDirectory = join(root, "code");
    const artifactRoot = join(root, "package");
    for (const directory of [data, codeDirectory, artifactRoot])
      mkdirSync(directory, { mode: 0o700 });
    target = join(data, "managed-upgrade/workbuddy-oauth.json");
    opts = {
      configFile: join(root, "cloud.config.json"),
      clientFile: join(root, "private-client.json"),
      ownerCodeFile: join(codeDirectory, "owner-code.txt"),
      artifactRoot,
      env: {},
    };
    writeFileSync(
      opts.configFile,
      JSON.stringify({
        data_dir: data,
        public_origin: "https://merchant.example.test",
        catalog_url: "https://catalog.example.test",
        profile: join(root, "merchant.yaml"),
        owned_runtime: "off",
        managed_upgrades: true,
        a2a_auth: { mode: "signature" },
      }),
      { mode: 0o600 },
    );
    writeFileSync(opts.clientFile, JSON.stringify(client), { mode: 0o600 });
  });

  afterEach(() => rmSync(root, { force: true, recursive: true }));

  it("writes a private single-use code and server configuration compatible with the identity service", () => {
    provisionWorkBuddyUpgrade(opts);
    const code = readFileSync(opts.ownerCodeFile, "utf8").trim();
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const contents = readFileSync(target, "utf8");
    expect(JSON.parse(contents)).toEqual({
      ...client,
      bootstrapTokenSha256: createHash("sha256").update(code).digest("hex"),
    });
    expect(contents).not.toContain(code);
    expect(lstatSync(target).mode & 0o777).toBe(0o600);
    expect(lstatSync(opts.ownerCodeFile).mode & 0o777).toBe(0o600);

    const identity = openWorkBuddyUpgradeIdentity({
      directory: join(data, "managed-upgrade/identity"),
      origin: "https://merchant.example.test",
      env: { KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: target },
    })!;
    try {
      const url = identity.begin(
        { merchantId: "merchant", ownerId: "owner", sessionId: "session" },
        {
          bootstrapToken: code,
        },
      );
      expect(new URL(url).searchParams.get("client_id")).toBe(client.clientId);
    } finally {
      identity.close();
    }
    expect(() => provisionWorkBuddyUpgrade({ ...opts, resume: true })).toThrow(
      "WORKBUDDY_CONFIG_EXISTS",
    );
    expect(readFileSync(target, "utf8")).toBe(contents);
    expect(readFileSync(opts.clientFile, "utf8")).toBe(JSON.stringify(client));
  });

  it("resumes from the private output after an interruption before credentials were committed", () => {
    const priorCode = randomBytes(32).toString("base64url");
    writeFileSync(opts.ownerCodeFile, priorCode + "\n", { mode: 0o600 });
    expect(() => provisionWorkBuddyUpgrade(opts)).toThrow("OWNER_CODE_EXISTS");
    expect(existsSync(target)).toBe(false);
    provisionWorkBuddyUpgrade({ ...opts, resume: true });
    expect(readFileSync(opts.ownerCodeFile, "utf8")).toBe(priorCode + "\n");
    expect(JSON.parse(readFileSync(target, "utf8")).bootstrapTokenSha256).toBe(
      createHash("sha256").update(priorCode).digest("hex"),
    );
  });

  it("rejects symlinks, insecure inputs, and owner code inside the packaged program", () => {
    const symlink = join(root, "aliased-config.json");
    symlinkSync(opts.configFile, symlink);
    expect(() => provisionWorkBuddyUpgrade({ ...opts, configFile: symlink })).toThrow(
      "UNSAFE_CONFIG",
    );
    chmodSync(opts.clientFile, 0o644);
    expect(() => provisionWorkBuddyUpgrade(opts)).toThrow("configuration");
    chmodSync(opts.clientFile, 0o600);
    symlinkSync(opts.clientFile, opts.ownerCodeFile);
    expect(() => provisionWorkBuddyUpgrade(opts)).toThrow("OWNER_CODE_EXISTS");
    expect(() => provisionWorkBuddyUpgrade({ ...opts, resume: true })).toThrow();
    expect(() =>
      provisionWorkBuddyUpgrade({
        ...opts,
        ownerCodeFile: join(opts.artifactRoot, "owner-code.txt"),
      }),
    ).toThrow("UNSAFE_OWNER_CODE_PATH");
    expect(existsSync(target)).toBe(false);
  });

  it("leaves existing identity and mounted configuration untouched", () => {
    const identity = join(data, "managed-upgrade/identity");
    mkdirSync(identity, { recursive: true, mode: 0o700 });
    const db = join(identity, "workbuddy-identity.sqlite");
    writeFileSync(db, "existing identity", { mode: 0o600 });
    expect(() => provisionWorkBuddyUpgrade(opts)).toThrow("WORKBUDDY_IDENTITY_EXISTS");
    expect(() =>
      provisionWorkBuddyUpgrade({
        ...opts,
        env: { KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: opts.clientFile },
      }),
    ).toThrow("EXTERNAL_CREDENTIALS_CONFIGURED");
    expect(readFileSync(db, "utf8")).toBe("existing identity");
    expect(existsSync(opts.ownerCodeFile)).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it("rejects both secrets anywhere under persistent data or either artifact root", () => {
    const runtimeArtifact = join(root, "runtime-package");
    const business = join(data, "business");
    for (const folder of [runtimeArtifact, business]) mkdirSync(folder, { mode: 0o700 });
    const env = { KIWI_CLOUD_ARTIFACT_ROOT: runtimeArtifact };
    for (const folder of [business, opts.artifactRoot, runtimeArtifact]) {
      const clientFile = join(folder, "client.json");
      const ownerCodeFile = join(folder, "owner-code.txt");
      writeFileSync(clientFile, "invalid JSON", { mode: 0o600 });
      expect(() => provisionWorkBuddyUpgrade({ ...opts, env, clientFile })).toThrow(
        "UNSAFE_CLIENT_FILE",
      );
      expect(() => provisionWorkBuddyUpgrade({ ...opts, env, ownerCodeFile })).toThrow(
        "UNSAFE_OWNER_CODE_PATH",
      );
      expect(() =>
        provisionWorkBuddyUpgrade({ ...opts, env, ownerCodeFile, resume: true }),
      ).toThrow("UNSAFE_OWNER_CODE_PATH");
      expect(existsSync(ownerCodeFile)).toBe(false);
    }
    expect(existsSync(target)).toBe(false);
  });
});
