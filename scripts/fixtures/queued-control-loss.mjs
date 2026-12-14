// A synthetic opening only. Crash recovery uses the installed private CLI;
// do not start a network service or give the delivery subprocess a signer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createControlLossCapture,
  deliverControlLoss,
} from "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/control-loss-delivery.mjs";

const worker = fileURLToPath(
  new URL(
    "../../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/control-loss-delivery.mjs",
    import.meta.url,
  ),
);

export async function queuedControlLoss({ root, python, db, source, release, issuer }) {
  assert.ok(basename(root).startsWith(".journey-"));
  assert.equal(db, join(root, "catalog.sqlite"));
  assert.equal(source.audience, "https://catalog.example");
  const directory = join(root, "control-delivery");
  mkdirSync(directory, { mode: 0o700 });
  const capture = createControlLossCapture({ ...source, directory });
  assert.deepEqual(await capture(), { status: "queued" });
  console.log("PASS private outbox captured the independently attested control loss");
  const receiver = join(dirname(python), "kiwi-catalog-opening-receipt");
  const env = {
    KIWI_CATALOG_PUBLIC_BASE_URL: source.audience,
    KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX: issuer,
    KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX: Buffer.from(
      source.publicKey.export({ format: "jwk" }).x,
      "base64url",
    ).toString("hex"),
    KIWI_CATALOG_OPENING_ARTIFACT_DIGEST: release,
  };
  let committed = false;
  const before = deliverControlLoss({
    directory,
    audience: source.audience,
    publicKey: source.publicKey,
    send(input) {
      const result = spawnSync(receiver, ["--db", db, "--control-loss-ack"], {
        env,
        cwd: "/",
        input,
        encoding: "utf8",
        timeout: 10000,
        maxBuffer: 4096,
      });
      committed = result.status === 0 && JSON.parse(result.stdout).status === "held";
      throw Error("SIMULATED_LOST_RESPONSE");
    },
  });
  assert.equal(committed, true);
  assert.equal(before.queued, 1);
  assert.equal(before.held, 0);
  console.log("PASS isolated delivery still queued after losing the committed response");
  // Only the on-disk queue, public verifier settings and installed receiver
  // are available to this new process. The platform flag has already changed.
  source.setManagement(true);
  await delay(1100);
  for (const attempts of [1, 0]) {
    const run = spawnSync(
      process.execPath,
      [worker, "--once", "--state-dir", directory, "--receiver", receiver, "--db", db],
      { env, cwd: "/", encoding: "utf8", timeout: 15000, maxBuffer: 4096 },
    );
    assert.equal(run.status, 0);
    const report = JSON.parse(run.stdout);
    assert.equal(report.attempts, attempts);
    assert.equal(report.queued, 0);
    assert.equal(report.held, 1);
    assert.doesNotMatch(run.stdout, /opn_|sha256:|https:|signature|credential/);
  }
  const catalog = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(
      catalog
        .prepare("select count(*) as n from opening_audit where event='installation_control_lost'")
        .get().n,
      1,
    );
  } finally {
    catalog.close();
  }
  console.log(
    "PASS installed receiver committed once, lost acknowledgement recovered by an independent delivery process",
  );
  return { lost_ack: true, recovered_held: true, hold_events: 1, retry_after_ack: 0 };
}
