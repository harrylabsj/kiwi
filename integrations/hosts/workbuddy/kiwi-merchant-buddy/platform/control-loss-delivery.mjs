// Private provisioner only. The capture side uses the attestor; the independent
// delivery loop only gets a verification key and an existing private outbox.
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonicalize, contentDigest } from "../../../../../dist/negotiation/jcs.js";
import { createControlLossAttestor } from "./installation-receipt.mjs";

const now = () => Math.floor(Date.now() / 1000);
const outcomes = ["held", "already_held", "owner_canceled", "published", "recheck_required"];
const check = (ok) => {
  if (!ok) throw Error("CONTROL_DELIVERY_UNVERIFIED");
};
const exact = (object, names) => object && Object.keys(object).sort().join(" ") === names;
const keyId = (key) => key.export({ format: "pem", type: "spki" });
const digest = (value) =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);

function validate(document, audience, publicKey) {
  check(exact(document, "control_loss installation signature"));
  const { control_loss: loss, installation } = document;
  check(
    exact(loss, "audience expires_at issued_at purpose receipt_digest") &&
      exact(installation, "receipt signature"),
  );
  const { receipt } = installation;
  // The loss notice wraps either receipt generation; a v2 receipt must carry a
  // well-formed account_scope and a v1 receipt must not carry one, so the two
  // generations are never mixed inside one signed document.
  check(
    (receipt?.purpose === "kiwi.workbuddy-installation.v1" ||
      receipt?.purpose === "kiwi.workbuddy-installation.v2") &&
      (receipt.purpose === "kiwi.workbuddy-installation.v2"
        ? digest(receipt.account_scope)
        : receipt.account_scope === undefined) &&
      loss.purpose === "kiwi.workbuddy-installation-control-lost.v1" &&
      loss.audience === audience &&
      receipt.audience === audience &&
      loss.receipt_digest === contentDigest(receipt) &&
      Number.isSafeInteger(loss.issued_at) &&
      Number.isSafeInteger(loss.expires_at) &&
      receipt.issued_at <= loss.issued_at &&
      loss.issued_at < loss.expires_at &&
      loss.expires_at <= loss.issued_at + 300,
  );
  for (const [body, signature] of [
    [receipt, installation.signature],
    [loss, document.signature],
  ]) {
    check(
      typeof signature === "string" &&
        /^[0-9a-f]{128}$/.test(signature) &&
        verify(null, Buffer.from(canonicalize(body)), publicKey, Buffer.from(signature, "hex")),
    );
  }
}

function privateStore(directory, create) {
  check(isAbsolute(directory) && realpathSync(directory) === directory);
  const dir = lstatSync(directory);
  check(dir.isDirectory() && dir.uid === process.geteuid() && !(dir.mode & 0o077));
  const path = join(directory, "opening-control.sqlite");
  const fd = openSync(
    path,
    constants.O_NOFOLLOW |
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (create ? constants.O_CREAT : 0),
    0o600,
  );
  try {
    const file = fstatSync(fd);
    check(
      file.isFile() && file.nlink === 1 && file.uid === process.geteuid() && !(file.mode & 0o077),
    );
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path);
}

function openQueue({ directory, audience, publicKey }, create) {
  check(
    publicKey?.type === "public" &&
      publicKey.asymmetricKeyType === "ed25519" &&
      new URL(audience).origin === audience &&
      audience.startsWith("https://"),
  );
  const db = privateStore(directory, create);
  try {
    db.exec(
      "pragma trusted_schema=off; pragma busy_timeout=2000; pragma synchronous=full; pragma secure_delete=on",
    );
    const scope = contentDigest(["kiwi.control-outbox.v1", audience, keyId(publicKey)]);
    if (create) {
      db.exec(`create table if not exists identity (id integer primary key check(id=1),scope text not null);
        create table if not exists deliveries (
          receipt text primary key, digest text not null unique, body text, expires integer not null,
          status text not null, attempts integer not null, due integer not null);
        create index if not exists deliver_at on deliveries(status,due);`);
      db.prepare("insert or ignore into identity values(1,?)").run(scope);
    }
    check(db.prepare("select scope from identity where id=1").get()?.scope === scope);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Upstream may confirm its event only after capture returns. No installation,
// identifiers, signed documents or target paths are accepted from the caller.
export function createControlLossCapture({ directory, ...source }) {
  const attest = createControlLossAttestor(source);
  // Initialize before registering for platform events so that --watch can
  // start on an empty queue. A missing store during capture must be visible.
  openQueue({ directory, ...source }, true).close();
  return async function capture(...args) {
    check(args.length === 0);
    const document = await attest();
    validate(document, source.audience, source.publicKey);
    const body = canonicalize(document),
      loss = document.control_loss;
    check(Buffer.byteLength(body) <= 16384);
    const db = openQueue({ directory, ...source }, false);
    try {
      const time = now();
      check(loss.issued_at <= time && time < loss.expires_at);
      // Keep the first live observation. A stale or unresolved one may only
      // be replaced by a newly attested denial, never by extending its TTL.
      db.prepare(
        `insert into deliveries values(?,?,?,?,'queued',0,?)
        on conflict(receipt) do update set digest=excluded.digest,body=excluded.body,
        expires=excluded.expires,status='queued',attempts=0,due=excluded.due
        where deliveries.status in ('queued','recheck_required') and deliveries.expires<=?
        and deliveries.digest<>excluded.digest`,
      ).run(loss.receipt_digest, contentDigest(document), body, loss.expires_at, time, time);
      return {
        status: db.prepare("select status from deliveries where receipt=?").get(loss.receipt_digest)
          .status,
      };
    } finally {
      db.close();
    }
  };
}

// Each send owns a short lease. A crash after remote commit will resend the
// exact same document. Old completions cannot settle a newer observation.
export function deliverControlLoss({ directory, audience, publicKey, send, limit = 25 }) {
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 && typeof send === "function");
  const db = openQueue({ directory, audience, publicKey }, false);
  try {
    const rows = db
      .prepare(
        `select * from deliveries where status='queued' and due<=?
      order by due,rowid limit ?`,
      )
      .all(now(), limit);
    let attempts = 0;
    for (const row of rows) {
      const started = now();
      if (
        !db
          .prepare(
            `update deliveries set attempts=attempts+1,due=?
          where digest=? and status='queued' and attempts=? and due<=?`,
          )
          .run(started + 30, row.digest, row.attempts, started).changes
      )
        continue;
      attempts++;
      const finish = db.prepare(
        `update deliveries set status=?,body=null where digest=? and attempts=? and status='queued'`,
      );
      try {
        const doc = JSON.parse(row.body);
        check(
          row.body === canonicalize(doc) &&
            Buffer.byteLength(row.body) <= 16384 &&
            contentDigest(doc) === row.digest,
        );
        validate(doc, audience, publicKey);
        check(
          doc.control_loss.receipt_digest === row.receipt &&
            doc.control_loss.expires_at === row.expires,
        );
      } catch {
        db.prepare(
          "update deliveries set status='invalid' where digest=? and attempts=? and status='queued'",
        ).run(row.digest, row.attempts + 1);
        continue;
      }
      let ack;
      try {
        ack = send(row.body);
        check(
          exact(ack, "delivery_digest status") &&
            ack.delivery_digest === row.digest &&
            outcomes.includes(ack.status),
        );
      } catch {
        db.prepare(
          "update deliveries set due=? where digest=? and attempts=? and status='queued'",
        ).run(now() + Math.min(30, 2 ** Math.min(5, row.attempts)), row.digest, row.attempts + 1);
        continue;
      }
      finish.run(ack.status, row.digest, row.attempts + 1);
    }
    const counts = {
      attempts,
      queued: 0,
      invalid: 0,
      held: 0,
      already_held: 0,
      owner_canceled: 0,
      published: 0,
      recheck_required: 0,
    };
    for (const row of db
      .prepare("select status,count(*) as n from deliveries group by status")
      .all()) {
      check(["queued", "invalid", ...outcomes].includes(row.status));
      counts[row.status] = row.n;
    }
    return counts;
  } finally {
    db.close();
  }
}

// An operator-provisioned local Catalog executable is the sole transport.
// Do not fall back to a network listener, shell, default DB or the old CLI.
async function main(args) {
  const [mode, dirFlag, directory, receiverFlag, receiver, dbFlag, db] = args;
  check(
    args.length === 7 &&
      ["--once", "--watch"].includes(mode) &&
      dirFlag === "--state-dir" &&
      receiverFlag === "--receiver" &&
      dbFlag === "--db",
  );
  for (const path of [receiver, db])
    check(isAbsolute(path) && realpathSync(path) === path && lstatSync(path).isFile());
  check(basename(receiver) === "kiwi-catalog-opening-receipt");
  const env = {};
  for (const name of [
    "KIWI_CATALOG_PUBLIC_BASE_URL",
    "KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX",
    "KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX",
    "KIWI_CATALOG_OPENING_ARTIFACT_DIGEST",
  ]) {
    check(process.env[name]);
    env[name] = process.env[name];
  }
  const audience = env.KIWI_CATALOG_PUBLIC_BASE_URL.replace(/\/+$/, "");
  const host = env.KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX;
  check(/^[a-f0-9]{64}$/.test(host));
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(host, "hex").toString("base64url") },
  });
  function send(input) {
    const reply = spawnSync(receiver, ["--db", db, "--control-loss-ack"], {
      input,
      cwd: "/",
      env,
      encoding: "utf8",
      timeout: 10000,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    });
    check(reply.status === 0 && !reply.error);
    return JSON.parse(reply.stdout);
  }
  let stopping = false,
    last;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  do {
    const result = deliverControlLoss({
      directory,
      audience,
      publicKey,
      send,
      limit: mode === "--watch" ? 1 : 25,
    });
    const line = JSON.stringify(result);
    if (line !== last || result.attempts) console.log(line);
    last = line;
    if (mode === "--once")
      return result.invalid || result.recheck_required || result.published
        ? 2
        : result.queued
          ? 1
          : 0;
    await delay(500);
  } while (!stopping);
  return 0;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(() => {
      console.error("CONTROL_DELIVERY_UNAVAILABLE");
      process.exitCode = 1;
    });
}
