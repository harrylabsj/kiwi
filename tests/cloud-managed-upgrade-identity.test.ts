import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  openWorkBuddyUpgradeIdentity,
  WORKBUDDY_UPGRADE_CALLBACK_PATH,
} from "../src/cloud/managed-upgrade/workbuddy-identity.js";
import type { WorkBuddyUpgradeIdentity } from "../src/cloud/managed-upgrade/workbuddy-identity.js";

const origin = "https://merchant.example.test";
const bootstrapToken = Buffer.alloc(32, 99).toString("base64url");
const contextA = { merchantId: "store-a", ownerId: "owner-a", sessionId: "session-a" };
const contextB = { ...contextA, sessionId: "session-b" };

describe("managed upgrade WorkBuddy identity", () => {
  let temp: string;
  let directory: string;
  let credentialsFile: string;
  let clock: number;
  let account: string;
  let credentials: Record<string, string>;
  let fetchToken: ReturnType<typeof vi.fn<typeof fetch>>;
  let instances: WorkBuddyUpgradeIdentity[];

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "kiwi-wb-identity-"));
    directory = join(temp, "identity");
    credentialsFile = join(temp, "oauth.json");
    clock = 1_000_000;
    account = "op_example_a";
    credentials = {
      clientId: "app_example",
      clientSecret: "example-only-client-secret",
      scope: "user.profile.readable",
      pkce: "S256",
      bootstrapTokenSha256: createHash("sha256").update(bootstrapToken).digest("hex"),
    };
    fetchToken = vi.fn<typeof fetch>(async () =>
      Response.json({
        access_token: "example-only-access-token",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "example-only-refresh-token",
        scope: credentials.scope,
        open_id: account,
      }),
    );
    instances = [];
  });

  afterEach(() => {
    for (const instance of instances) instance.close();
    rmSync(temp, { recursive: true, force: true });
  });

  function open() {
    writeFileSync(credentialsFile, JSON.stringify(credentials), { mode: 0o600 });
    const identity = openWorkBuddyUpgradeIdentity({
      directory,
      origin,
      env: { KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: credentialsFile },
      fetch: fetchToken,
      now: () => clock,
    });
    expect(identity).toBeDefined();
    instances.push(identity!);
    return identity!;
  }

  function stateOf(url: string) {
    return new URL(url).searchParams.get("state")!;
  }

  async function bind(identity: WorkBuddyUpgradeIdentity) {
    const url = identity.begin(contextA, { bootstrapToken });
    await identity.finish(contextA, { state: stateOf(url), code: "bind_code" });
    return url;
  }

  it("defaults to disabled and rejects unsafe configuration", () => {
    expect(openWorkBuddyUpgradeIdentity({ directory, origin, env: {} })).toBeUndefined();
    credentials.pkce = "";
    expect(open).toThrow("configuration");
    credentials.pkce = "S256";
    chmodSync(credentialsFile, 0o644);
    expect(open).toThrow("configuration");
  });

  it("requires a deployment bootstrap and trusts only a same-client Open ID from the token endpoint", async () => {
    const identity = open();
    expect(identity.needsBootstrap(contextA)).toBe(true);
    expect(() => identity.begin(contextA)).toThrow("bootstrap_required");
    expect(() => identity.begin(contextA, { bootstrapToken: "guessed" })).toThrow(
      "bootstrap_required",
    );

    const url = new URL(await bind(identity));
    expect(url.origin + url.pathname).toBe("https://www.workbuddy.cn/openapi/v2/authorize");
    expect(url.searchParams.get("client_id")).toBe(credentials.clientId);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(credentials.scope);
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(origin + WORKBUDDY_UPGRADE_CALLBACK_PATH);
    expect(url.href).not.toContain(bootstrapToken);
    expect(url.href).not.toContain(credentials.clientSecret!);

    const [endpoint, request] = fetchToken.mock.calls[0]!;
    expect(endpoint).toBe("https://www.workbuddy.cn/openapi/v2/token");
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    });
    const form = request!.body as URLSearchParams;
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: "authorization_code",
      code: "bind_code",
      redirect_uri: origin + WORKBUDDY_UPGRADE_CALLBACK_PATH,
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
    });
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(
      url.searchParams.get("code_challenge"),
    );

    expect(identity.verified(contextA)).toBe(true);
    expect(identity.verified(contextB)).toBe(false);
    const restarted = open();
    expect(restarted.needsBootstrap(contextB)).toBe(false);
    expect(restarted.verified(contextA)).toBe(false);
    const pendingB = restarted.begin(contextB);
    await restarted.finish(contextB, { state: stateOf(pendingB), code: "verify_code" });
    expect(restarted.verified(contextB)).toBe(true);

    const bytes = readFileSync(join(directory, "workbuddy-identity.sqlite"));
    for (const privateValue of [
      bootstrapToken,
      credentials.clientSecret!,
      "example-only-access-token",
      "example-only-refresh-token",
      account,
    ]) {
      expect(bytes.includes(privateValue)).toBe(false);
    }
  });

  it("rejects a different account and refuses to replace the binding with a reused bootstrap token", async () => {
    const identity = open();
    await bind(identity);
    account = "op_example_b";
    const url = identity.begin(contextB, { bootstrapToken });
    await expect(
      identity.finish(contextB, { state: stateOf(url), code: "different" }),
    ).rejects.toThrow("account_mismatch");
    expect(identity.verified(contextB)).toBe(false);
    expect(() => identity.begin({ ...contextB, ownerId: "other" }, { bootstrapToken })).toThrow(
      "binding_mismatch",
    );
    credentials.clientId = "app_different";
    expect(() => open().begin(contextB, { bootstrapToken })).toThrow("binding_mismatch");
  });

  it("rejects a wrong session or state, denial, and replay", async () => {
    const identity = open();
    const url = identity.begin(contextA, { bootstrapToken });
    const state = stateOf(url);
    await expect(identity.finish(contextB, { state, code: "code" })).rejects.toThrow(
      "invalid_state",
    );
    await expect(
      identity.finish(contextA, { state: bootstrapToken, code: "code" }),
    ).rejects.toThrow("invalid_state");
    await expect(identity.finish(contextA, { state, error: "access_denied" })).rejects.toThrow(
      "authorization_denied",
    );
    await expect(identity.finish(contextA, { state, code: "code" })).rejects.toThrow(
      "invalid_state",
    );
    expect(fetchToken).not.toHaveBeenCalled();
    expect(identity.needsBootstrap(contextA)).toBe(true);
    await bind(identity);
    expect(identity.verified(contextA)).toBe(true);
  });

  it("expires states and approvals and disables a revoked in-flight authorization", async () => {
    const identity = open();
    const old = identity.begin(contextA, { bootstrapToken });
    clock += 5 * 60_000;
    await expect(identity.finish(contextA, { state: stateOf(old), code: "code" })).rejects.toThrow(
      "invalid_state",
    );
    const url = await bind(identity);
    await expect(identity.finish(contextA, { state: stateOf(url), code: "code" })).rejects.toThrow(
      "invalid_state",
    );
    clock += 10 * 60_000;
    expect(identity.verified(contextA)).toBe(false);

    const resumed = identity.begin(contextA);
    const finish = identity.finish(contextA, { state: stateOf(resumed), code: "code" });
    identity.revoke(contextA);
    await expect(finish).rejects.toThrow("invalid_state");
    expect(identity.verified(contextA)).toBe(false);
  });

  it("does not grant approval when the token endpoint fails or rejects the verifier", async () => {
    const identity = open();
    fetchToken.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    const url = identity.begin(contextA, { bootstrapToken });
    await expect(
      identity.finish(contextA, { state: stateOf(url), code: "invalid" }),
    ).rejects.toThrow("exchange_failed");
    expect(identity.needsBootstrap(contextA)).toBe(true);
    expect(identity.verified(contextA)).toBe(false);
  });

  it("permits only one binding across concurrent exchanges", async () => {
    const first = open();
    const second = open();
    const stateA = stateOf(first.begin(contextA, { bootstrapToken }));
    const stateB = stateOf(second.begin(contextB, { bootstrapToken }));
    const results = await Promise.allSettled([
      first.finish(contextA, { state: stateA, code: "first" }),
      second.finish(contextB, { state: stateB, code: "second" }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(Number(first.verified(contextA)) + Number(second.verified(contextB))).toBe(1);
  });
});
