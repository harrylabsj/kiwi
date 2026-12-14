// Acceptance of complete installed programs on the exact disposable store
// provisioned by verify-store-journey. No deployed application is used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalize } from "../../dist/negotiation/jcs.js";
import { readDevicePin, supportsDeviceAuthority } from "../../dist/cloud/device-continuity.js";
import { deploymentPlan } from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/deployment-files.mjs";
import { developmentProgram, installCloud } from "./installed-cloud.mjs";
import { testDevices } from "./test-devices.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const save = (file, value) =>
  writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: "wx" });
function release(dir, version, damaged) {
  const scratch = join(dir, version),
    source = join(scratch, "src"),
    directory = join(scratch, "program");
  for (const folder of [scratch, source, directory]) mkdirSync(folder, { mode: 0o700 });
  const manifest = developmentProgram(source, { rehearsalVersion: version });
  const plan = deploymentPlan(source, directory, version, manifest.artifact_sha256);
  plan.copyTo(directory);
  const report = installCloud({ root: scratch, artifact: directory });
  plan.verifyInstalled(directory);
  assert.ok(supportsDeviceAuthority(directory, version));
  if (damaged) {
    writeFileSync(
      join(directory, "app/cloud/receive-device-decision.js"),
      "// isolated damaged candidate",
    );
    assert.equal(supportsDeviceAuthority(directory, version), false);
  }
  return { directory, entrypoint: join(directory, "index.js"), report };
}

async function relayServer(transport, key) {
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.headers["x-test-key"], key);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        assert.ok(size <= 2 * 1024 * 1024);
        chunks.push(chunk);
      }
      const { url, ...init } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const reply = await transport(url, init);
      res.end(
        JSON.stringify({
          status: reply.status,
          headers: Object.fromEntries(reply.headers),
          text: await reply.text(),
        }),
      );
    } catch {
      res.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

export async function verifyManagedStore(c) {
  const {
    state,
    artifact,
    ownerCookie,
    opening,
    port,
    local,
    origin,
    base,
    transport,
    ownerAccount,
  } = c;
  const baseProgram = realpathSync(artifact),
    baseVersion = read(join(baseProgram, "package.json")).version;
  assert.equal(read(join(baseProgram, "build-manifest.json")).local_test_only, true);
  assert.ok(supportsDeviceAuthority(baseProgram, baseVersion));
  assert.equal(origin, "https://kiwi-fixture.app.workbuddy.host");
  const work = realpathSync(mkdtempSync(join(tmpdir(), "kiwi-upgrade-")));
  const secretKey = secret(),
    verifier = generateKeyPairSync("ed25519");
  const authority = Buffer.from(
    verifier.publicKey.export({ format: "jwk" }).x,
    "base64url",
  ).toString("hex");
  const bootstrap = secret();
  const credentials = join(work, "upgrade.json"),
    settings = join(work, "fixture.json");
  const starts = join(work, "starts"),
    crash = join(work, "fault");
  const headers = { cookie: ownerCookie, origin, "sec-fetch-site": "same-origin" };
  const api = "/merchant/api/v1/runtime-upgrade";
  let relay,
    child,
    closed,
    phase = "prepare",
    failure = "";
  const epochs = () =>
    readFileSync(starts, "utf8")
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
  const get = async (path) => local(base + path, { headers, signal: AbortSignal.timeout(3000) });
  const post = async (path, value, extra = {}) => {
    const session = await get("/merchant/api/session");
    assert.equal(session.status, 200);
    const { csrf_token } = await session.json();
    assert.ok(csrf_token);
    return local(base + "/merchant/api/v1/" + path, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-csrf-token": csrf_token,
        ...extra,
      },
      body: JSON.stringify(value),
      signal: AbortSignal.timeout(12000),
    });
  };
  const status = async (id) => {
    const reply = await get(api + "/status" + (id ? "?operation_id=" + id : ""));
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const awaitState = async (fn, label) => {
    const end = Date.now() + 35000;
    while (Date.now() < end) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw Error("parent stopped " + failure);
      const value = await fn().catch(() => null);
      if (value) return value;
      await delay(150);
    }
    throw Error("No confirmation: " + label);
  };
  async function authorize(account, first = false) {
    const response = await post(
      "runtime-upgrade/workbuddy/authorize",
      first ? { bootstrapToken: bootstrap } : {},
      { "x-kiwi-upgrade-entry": "conversation" },
    );
    assert.equal(response.status, 200);
    const url = new URL((await response.json()).authorization_url);
    assert.equal(url.origin, "https://www.workbuddy.cn");
    const redirect = new URL(url.searchParams.get("redirect_uri"));
    assert.equal(redirect.origin, origin);
    redirect.searchParams.set("state", url.searchParams.get("state"));
    redirect.searchParams.set("code", account + "." + url.searchParams.get("code_challenge"));
    const result = await get(redirect.pathname + redirect.search);
    assert.equal(result.status, account === "bound" ? 303 : 403);
    if (account === "bound")
      assert.equal(result.headers.get("location"), "/merchant/trusted/upgrade");
  }
  async function startParent() {
    child = spawn(process.execPath, ["index.js"], {
      cwd: baseProgram,
      env: {
        PATH: process.env.PATH,
        HOME: work,
        PORT: String(port),
        KIWI_CLOUD_BIND_HOST: "127.0.0.1",
        KIWI_CLOUD_DATA_DIR: state,
        KIWI_CLOUD_PRODUCTS_FILE: join(state, "products.json"),
        KIWI_CATALOG_URL: "https://catalog.example",
        KIWI_CLOUD_MANAGED_UPGRADES: "1",
        KIWI_WORKBUDDY_OAUTH_CREDENTIALS_FILE: credentials,
        KIWI_WORKBUDDY_DEVICE_AUTHORITY_PUBLIC_KEY_HEX: authority,
        KIWI_CLOUD_ARTIFACT_ROOT: baseProgram,
        KIWI_LOCAL_UPGRADE_FIXTURE: settings,
        NODE_OPTIONS: "--import=" + new URL("./managed-store-transport.mjs", import.meta.url).href,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    closed = once(child, "exit");
    child.stderr.on("data", (bytes) => {
      const code = /（([A-Z0-9_]+)）/.exec(String(bytes));
      if (code) failure = code[1];
    });
    await awaitState(async () => (await get("/livez")).status === 200, "parent startup");
  }
  async function stopParent() {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
      try {
        assert.equal((await closed)[0], 0);
      } finally {
        clearTimeout(timer);
      }
    }
    child = undefined;
  }
  try {
    const candidate = release(work, "9.1.1", false),
      damaged = release(work, "9.1.2", true);
    relay = await relayServer(transport, secretKey);
    save(settings, {
      relay: "http://127.0.0.1:" + relay.address().port,
      secret: secretKey,
      starts,
      crash,
      base: baseVersion,
      releases: { "9.1.1": candidate, "9.1.2": damaged },
    });
    save(credentials, {
      clientId: "app_local_acceptance",
      clientSecret: "test-only",
      pkce: "S256",
      scope: "user.profile.readable",
      bootstrapTokenSha256: sha(bootstrap),
    });
    phase = "boot";
    await startParent();
    const authorityPin = readDevicePin(state, origin);
    assert.match(authorityPin, /^[a-f0-9]{64}$/);
    await c.assertConversationEntry(ownerCookie);
    assert.equal((await status()).runtimeVersion, baseVersion);
    phase = "authorize";
    await authorize("bound", true);
    console.log("PASS real managed parent and installed original conversation store");
    phase = "enroll";
    const { testCredential, signChallenge } = testDevices(origin);
    const initial = await ownerAccount.lookup();
    const binding = initial.card.binding_ref,
      code = secret();
    assert.equal(initial.catalog_store_state, "recoverable");
    const grant = {
      purpose: "kiwi.first-owner-device.v1",
      origin,
      merchant_id: opening.runtime_owner,
      actor_id: "merchant-agent:" + opening.runtime_owner,
      binding_ref: binding,
      code_sha256: sha(code),
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 240000).toISOString(),
    };
    const decision = { purpose: "kiwi.owner-device-decision.v1", action: "authorize", grant };
    const delivery = spawnSync(
      process.execPath,
      [join(baseProgram, "app/cloud/receive-device-decision.js"), "--data-dir", state],
      {
        cwd: work,
        env: { PATH: process.env.PATH, HOME: work },
        encoding: "utf8",
        timeout: 8000,
        input: canonicalize({
          decision,
          signature: sign(null, Buffer.from(canonicalize(decision)), verifier.privateKey).toString(
            "hex",
          ),
        }),
      },
    );
    assert.equal(delivery.status, 0);
    assert.equal(JSON.parse(delivery.stdout).status, "recorded");
    const auth = { "x-registration-authorization": code };
    const begin = await post("webauthn/registrations/options", {}, auth);
    assert.equal(begin.status, 201);
    const options = await begin.json(),
      first = testCredential(options.options);
    assert.equal(
      (
        await post(
          "webauthn/registrations/" + options.registration_id + "/verify",
          first.build(),
          auth,
        )
      ).status,
      201,
    );
    const prepare = async (key, version) => {
      const response = await post("runtime-upgrade/prepare", { idempotency_key: key });
      assert.equal(response.status, 200);
      const id = (await response.json()).operation.id;
      await awaitState(async () => {
        const op = (await status(id)).operation;
        return op.state === "prepared" && op.toVersion === version;
      }, "prepare");
      return id;
    };
    const apply = (id) => post("runtime-upgrade/apply", { operation_id: id });
    const backup = async (device, guardId) => {
      const start = await post("webauthn/backup/options", {});
      assert.equal(start.status, 200);
      const { request_id, options } = await start.json();
      const next = testCredential(options);
      const stage = await post("webauthn/backup/stage", { request_id, response: next.build() });
      assert.equal(stage.status, 200);
      const proof = await stage.json();
      if (guardId) {
        const held = await apply(guardId);
        assert.equal(held.status, 409);
        assert.equal((await held.json()).code, "UPGRADE_APPROVAL_PENDING");
        assert.equal((await status(guardId)).operation.state, "prepared");
      }
      const receipt = await post("webauthn/backup/confirm", {
        request_id,
        assertion: signChallenge(proof, device.device, device.credentialId),
      });
      assert.equal(receipt.status, 201);
      return { ...next, reference: proof.request_ref };
    };
    phase = "hold";
    const id = await prepare("local-compatible", "9.1.1");
    const second = await backup(first, id);
    phase = "business-decision";
    const draft = await post("broadcasts/drafts", {
      action: "publish",
      broadcast: {
        kind: "service_notice",
        title: "临时测试",
        body: "仅拒绝这笔隔离申请",
        audience: "public",
      },
    });
    assert.equal(draft.status, 201);
    const candidateId = (await draft.json()).candidate.candidate_id;
    const decisionRead = (action) =>
      c.desktopRead(["approval"], { candidate_id: candidateId, action });
    const review = await decisionRead("review_broadcast_publish_rejection");
    assert.equal(review.status, "awaiting_owner");
    assert.equal(new URL(review.owner_url).origin, origin);
    const confirm = await post("confirmations", {
      candidate_id: candidateId,
      decision: "reject",
      owner_review: new URL(review.owner_url).searchParams.get("revision"),
    });
    assert.equal(confirm.status, 201);
    const descriptor = await (
      await get("/merchant/api/v1/confirmations/by-ref/" + (await confirm.json()).request_ref)
    ).json();
    assert.equal(descriptor.decision, "reject");
    const challenge = await post(
      "confirmations/" + descriptor.confirmation_id + "/assertion-options",
      {},
    );
    assert.equal(challenge.status, 200);
    const proof = await challenge.json();
    assert.ok(proof.allow_credentials.some((k) => k.id === second.credentialId));
    const signed = await post("approvals/" + candidateId + "/decisions", {
      decision: "reject",
      confirmation_id: descriptor.confirmation_id,
      expected_version: descriptor.expected_version,
      assertion: signChallenge(proof, second.device, second.credentialId),
    });
    assert.equal(signed.status, 202);
    const originalDecision = await awaitState(async () => {
      const outcome = await decisionRead("status");
      return (
        outcome.candidate_status === "rejected" &&
        outcome.operation_status === "succeeded" &&
        outcome
      );
    }, "signed rejection");
    const readBatch = () => c.desktopRead(["excel-receipt", "--last"]);
    const originalBatch = await readBatch();
    assert.equal(originalBatch.historical, true);
    assert.equal(originalBatch.rows.length, 1);
    assert.equal(originalBatch.rows[0].row, 4);
    assert.equal(originalBatch.rows[0].status, "succeeded");
    console.log(
      "PASS independent owner rejection and original Excel receipt from the authorized desktop",
    );
    const deviceRows = () => {
      const db = new DatabaseSync(join(state, "state.sqlite"), { readOnly: true });
      try {
        return db
          .prepare(
            "SELECT credential_id,public_key_pem,sign_count,revoked_at FROM workbench_webauthn_credentials ORDER BY credential_id",
          )
          .all();
      } finally {
        db.close();
      }
    };
    const roster = deviceRows();
    assert.equal(roster.length, 2);
    const files = [
      "products.json",
      "merchant-identity.json",
      "a2a-signing-key.json",
      "workbuddy-chat-install.json",
    ];
    const business = () => files.map((file) => sha(readFileSync(join(state, file))));
    const original = business();
    const verify = async (version) => {
      const actual = await status();
      assert.equal(actual.runtimeVersion, version);
      assert.equal(actual.verified, false);
      assert.deepEqual(business(), original);
      assert.equal(readDevicePin(state, origin), authorityPin);
      assert.deepEqual(deviceRows(), roster);
      const snapshot = await c.desktopRead(["store"]);
      assert.equal(snapshot.runtime_version, version);
      assert.equal(snapshot.managed_upgrade_available, true);
      assert.equal(snapshot.device_state, "registered");
      assert.equal(snapshot.credential_count, 2);
      assert.equal(snapshot.entry_mode, "conversation");
      assert.equal(snapshot.entry_source, "new_store");
      assert.equal(snapshot.local_products, 1);
      assert.equal(snapshot.active_products, 1);
      assert.equal(snapshot.card_verified, true);
      assert.deepEqual(await readBatch(), originalBatch);
      const decisionReceipt = await decisionRead("status");
      assert.deepEqual(decisionReceipt, originalDecision);
      console.log(
        "PASS verified original desktop, batch, signed rejection and credentials on",
        version,
      );
      await c.assertConversationEntry(ownerCookie);
      assert.equal((await get("/readyz")).status, 200);
      const receipt = await post("webauthn/backup/receipt", { request_ref: second.reference });
      assert.equal(receipt.status, 200);
      const result = await receipt.json();
      assert.equal(result.status, "completed");
      assert.equal(result.credential_state, "registered");
      assert.equal((await ownerAccount.lookup()).card.binding_ref, binding);
      assert.deepEqual(c.counts(), { device: 1, binding: 1, card: 1, listing: 1 });
    };
    phase = "upgrade";
    assert.equal((await apply(id)).status, 200);
    await awaitState(async () => (await status(id)).operation.state === "succeeded", "upgrade");
    await verify("9.1.1");
    console.log(
      "PASS pending device signature held upgrade; installed candidate kept original product and receipt",
    );
    phase = "wrong-account";
    await authorize("different");
    assert.equal((await post("runtime-upgrade/prepare", { idempotency_key: "other" })).status, 403);
    await authorize("bound");
    phase = "reject-damaged";
    const invalid = await prepare("bad-receiver", "9.1.2");
    const pid = epochs().at(-1).pid;
    assert.equal((await apply(invalid)).status, 200);
    const refused = await awaitState(async () => {
      const result = await status(invalid);
      return result.operation.state === "failed" && result;
    }, "incompatible target");
    assert.equal(refused.operation.code, "UPGRADE_DEVICE_AUTHORITY_UNSUPPORTED");
    assert.equal(epochs().at(-1).pid, pid);
    assert.ok(!epochs().some((s) => s.version === "9.1.2"));
    phase = "parent-restart";
    await stopParent();
    await startParent();
    await verify("9.1.1");
    assert.equal((await status(id)).operation.state, "succeeded");
    const retryRecorded = () => {
      const journal = new DatabaseSync(join(state, "managed-upgrade", "state.sqlite"), {
        readOnly: true,
      });
      try {
        const used = journal
          .prepare("SELECT selection_digest FROM protected_restart WHERE id=1")
          .get();
        if (!used) return false;
        assert.equal(
          used.selection_digest,
          sha(journal.prepare("SELECT body FROM selected WHERE id=1").get().body),
        );
        return true;
      } finally {
        journal.close();
      }
    };
    assert.equal(retryRecorded(), false);
    phase = "fault";
    for (const version of ["9.1.1", baseVersion]) {
      const before = epochs().at(-1);
      writeFileSync(crash, String(before.pid), { flag: "wx", mode: 0o600 });
      await awaitState(async () => {
        const child = epochs().at(-1);
        return (
          child.pid !== before.pid &&
          child.version === version &&
          (await status()).runtimeVersion === version
        );
      }, "child recovery " + version);
      await verify(version);
      if (version === "9.1.1") {
        assert.equal(retryRecorded(), true);
        await stopParent();
        await startParent();
        await verify(version);
        assert.equal(retryRecorded(), true);
        console.log(
          "PASS original retry record survived a second parent restart between runtime failures",
        );
      }
    }
    phase = "rollback";
    assert.equal(retryRecorded(), false);
    assert.equal((await status(id)).operation.state, "rolled_back");
    await stopParent();
    await startParent();
    await verify(baseVersion);
    assert.equal((await status(id)).operation.state, "rolled_back");
    await backup(second);
    assert.equal(deviceRows().length, 3);
    assert.equal((await ownerAccount.lookup()).card.binding_ref, binding);
    await c.verifyOriginalEndpoint();
    await c.verifyBuyer(c.sku);
    assert.deepEqual(business(), original);
    assert.deepEqual(c.counts(), { device: 1, binding: 1, card: 1, listing: 1 });
    console.log(
      "PASS same-version restart then compatible fallback; original backup credential still signs",
    );
    const db = new DatabaseSync(join(state, "state.sqlite"), { readOnly: true });
    try {
      assert.equal(
        db
          .prepare(
            "SELECT count(*) n FROM workbench_approval_decisions WHERE candidate_id=? AND decision='reject'",
          )
          .get(candidateId).n,
        1,
      );
    } finally {
      db.close();
    }
    return {
      base_version: baseVersion,
      desktop_readback: true,
      original_batch_recovered: true,
      signed_business_decisions: 1,
      business_status: "rejected",
      candidate_version: "9.1.1",
      candidate: candidate.report.program_digest,
      dependencies: candidate.report.installed,
      damaged_candidate_not_started: true,
      account_switch_held: true,
      pending_signature_held: true,
      original_receipt: true,
      original_binding: true,
      unchanged_product: true,
      signed_after_rollback: true,
      entry: "conversation",
      versions: epochs().map((e) => e.version),
      final_version: baseVersion,
      restart_between_failures: true,
      durable_retry_checked: true,
      rollback_after_restart: true,
      buyer_verified: true,
    };
  } catch (error) {
    console.error(
      "MANAGED CHECK",
      phase,
      failure || "none",
      error.name,
      error.stack
        .split("\n")
        .filter((line) => line.includes("managed-store.mjs:"))
        .map((line) => line.match(/mjs:(\d+)/)?.[1]),
      typeof error.actual === "number" ? error.actual : "",
    );
    throw Error("Managed store check failed", { cause: error });
  } finally {
    try {
      await stopParent();
    } finally {
      if (relay) {
        relay.closeAllConnections();
        relay.close();
      }
      rmSync(work, { recursive: true, force: true });
    }
  }
}
