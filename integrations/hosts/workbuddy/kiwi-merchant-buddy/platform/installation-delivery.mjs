// Trusted provisioner entry only. The signed installation receipt is generated
// here from a trusted-config-injected adapter and handed to the companion
// Catalog receiver over local stdin. Keep this module, the provider module and
// the store directory out of expert assets, model-facing CLIs and public
// Catalog endpoints. No network listener, no credential or raw signed document
// in output, no second issuer, no simulator.
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalize, contentDigest } from "../../../../../dist/negotiation/jcs.js";
import { createInstallationAttestor } from "./installation-receipt.mjs";
import { servePublicationControl } from "./publication-control.mjs";

const now = () => Math.floor(Date.now() / 1000);
const STORE = "installation-outbox.sqlite";
// Matches store_opening.MAX_TTL on the Catalog side; a longer window would
// only produce receipts the receiver must reject.
const MAX_TTL = 300;
const STATUSES = ["queued", "recorded", "conflict", "rejected"];
const TERMINAL = ["recorded", "conflict", "rejected"];
const digest = value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const origin = value => typeof value === "string" &&
  /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.app\.workbuddy\.host$/.test(value);
const check = ok => { if (!ok) throw Error("INSTALLATION_DELIVERY_UNVERIFIED"); };
const exact = (object, names) => object && Object.keys(object).sort().join(" ") === names;
const keyId = key => key.export({ format: "pem", type: "spki" });

// Independent validation of the attested document. Mirrors the receiver's own
// checks so a document we queue is one the receiver can accept.
function validate(document, audience, publicKey, artifact) {
  check(exact(document, "receipt signature"));
  const { receipt, signature } = document;
  // v2 = v1 body plus exactly one extra field, account_scope; an undeclared
  // pre-reserved account keeps the historical v1 shape. The two purposes are
  // never mixed.
  const v2 = receipt?.purpose === "kiwi.workbuddy-installation.v2";
  const fields = "app_id artifact_digest audience card_digest control_verified deployment_id "
    + "expires_at generation installed inventory_complete inventory_scope issued_at key_thumbprint "
    + "merchant_id opening_ref prior_stores purpose running_digest runtime_origin service_epoch";
  // exact() sorts keys, so the expected string must be alphabetical too:
  // account_scope sorts before app_id; appending it at the end would reject
  // every v2 receipt.
  check(exact(receipt, v2 ? "account_scope " + fields : fields));
  check(
    (v2 ? digest(receipt.account_scope) : receipt.account_scope === undefined) &&
      (v2 || receipt.purpose === "kiwi.workbuddy-installation.v1") &&
      receipt.audience === audience &&
      receipt.inventory_scope === "account" && receipt.inventory_complete === true &&
      receipt.prior_stores === 0 && receipt.control_verified === true && receipt.installed === true &&
      receipt.artifact_digest === artifact && receipt.running_digest === artifact &&
      id(receipt.merchant_id) && id(receipt.app_id) && id(receipt.deployment_id) &&
      digest(receipt.opening_ref) && digest(receipt.key_thumbprint) && digest(receipt.card_digest) &&
      Number.isSafeInteger(receipt.generation) && receipt.generation >= 1 &&
      Number.isSafeInteger(receipt.service_epoch) && receipt.service_epoch >= 1 &&
      Number.isSafeInteger(receipt.issued_at) && Number.isSafeInteger(receipt.expires_at) &&
      receipt.issued_at < receipt.expires_at &&
      receipt.expires_at <= receipt.issued_at + MAX_TTL &&
      origin(receipt.runtime_origin) &&
      receipt.issued_at <= now() && now() < receipt.expires_at,
  );
  check(
    typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature) &&
      verify(null, Buffer.from(canonicalize(receipt)), publicKey, Buffer.from(signature, "hex")),
  );
}

function privateStore(directory, create) {
  check(isAbsolute(directory) && realpathSync(directory) === directory);
  const dir = lstatSync(directory);
  check(dir.isDirectory() && dir.uid === process.geteuid() && !(dir.mode & 0o077));
  const path = join(directory, STORE);
  const fd = openSync(
    path,
    constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK | (create ? constants.O_CREAT : 0),
    0o600,
  );
  try {
    const file = fstatSync(fd);
    check(file.isFile() && file.nlink === 1 && file.uid === process.geteuid() && !(file.mode & 0o077));
  } finally {
    closeSync(fd);
  }
  return new DatabaseSync(path);
}

function outbox({ directory, audience, publicKey, artifact }, create) {
  check(
    publicKey?.type === "public" && publicKey.asymmetricKeyType === "ed25519" &&
      typeof audience === "string" && audience.startsWith("https://") &&
      new URL(audience).origin === audience && digest(artifact),
  );
  const db = privateStore(directory, create);
  try {
    db.exec(
      "pragma trusted_schema=off; pragma busy_timeout=2000; pragma synchronous=full; pragma secure_delete=on",
    );
    const scope = contentDigest(["kiwi.installation-outbox.v1", audience, keyId(publicKey), artifact]);
    if (create) {
      db.exec(`create table if not exists identity (id integer primary key check(id=1),scope text not null);
        create table if not exists installations (
          opening_ref text primary key, digest text not null unique, body text not null,
          expires integer not null, status text not null, attempts integer not null, due integer not null,
          control integer not null default 0, control_at integer);
        create index if not exists deliver_at on installations(status,due);`);
      db.prepare("insert or ignore into identity values(1,?)").run(scope);
    }
    check(db.prepare("select scope from identity where id=1").get()?.scope === scope);
    migrateInstallations(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// DEF-2: the Catalog control challenge addresses the original installation by
// the digest of the receipt BODY alone (canonical_digest(receipt), without the
// signature), while `installations.digest` stays the whole-package digest used
// for tamper checks and consistency dedup. The receipt-body digest lives in a
// separate column, backfilled on demand for existing private queues from each
// row's own body. One corrupt row only leaves its own receipt_digest unset
// (that row is already refuse-paused by deliverInstallations' independent
// checks); it never blocks or pollutes other rows.
function receiptDigestOf(body) {
  const document = JSON.parse(body);
  check(exact(document, "receipt signature"));
  return contentDigest(document.receipt);
}

function migrateInstallations(db) {
  const columns = new Set(db.prepare("pragma table_info(installations)").all().map(column => column.name));
  if (columns.size === 0 || columns.has("receipt_digest")) return;
  db.exec("alter table installations add column receipt_digest text");
  for (const row of db.prepare("select rowid,body from installations where receipt_digest is null").all()) {
    let value = null;
    try {
      value = receiptDigestOf(row.body);
      check(digest(value));
    } catch { value = null; }
    db.prepare("update installations set receipt_digest=? where rowid=?").run(value, row.rowid);
  }
}

function latestRow(source) {
  const db = outbox(source, false);
  try {
    return db.prepare("select * from installations order by rowid desc limit 1").get() ?? null;
  } finally {
    db.close();
  }
}

// One opening's own row. A --once result must never be read from another
// application's row, so callers address the row by opening_ref.
function rowFor(source, openingRef) {
  const db = outbox(source, false);
  try {
    return db.prepare("select * from installations where opening_ref=?").get(openingRef) ?? null;
  } finally {
    db.close();
  }
}

function statusCounts(source) {
  const db = outbox(source, false);
  try {
    const counts = { attempts: 0, stale: 0, queued: 0, recorded: 0, conflict: 0, rejected: 0 };
    const time = now();
    for (const row of db.prepare("select status,expires,attempts from installations").all()) {
      check(STATUSES.includes(row.status) && Number.isSafeInteger(row.attempts));
      if (row.status === "queued" && row.expires <= time) counts.stale++;
      else counts[row.status]++;
      counts.attempts += row.attempts;
    }
    return counts;
  } finally {
    db.close();
  }
}

// Attest once and queue the document. Only a stale queued document may be
// replaced by a newly attested one; recorded or refused documents are never
// overwritten, so a redeployment cannot silently re-target an opening.
export function captureInstallation({ directory, audience, publicKey, artifact, attest }) {
  check(typeof attest === "function");
  return attest().then(document => {
    validate(document, audience, publicKey, artifact);
    const body = canonicalize(document);
    check(Buffer.byteLength(body) <= 16384);
    const rowDigest = contentDigest(document);
    const receiptDigest = contentDigest(document.receipt);
    const openingRef = document.receipt.opening_ref;
    // The first capture bootstraps its own private outbox so a single --once
    // run works on a fresh state dir without a prior --watch. --status never
    // creates a store: it only reads an existing one.
    const db = outbox({ directory, audience, publicKey, artifact }, true);
    try {
      const time = now();
      db.prepare(
        `insert into installations(opening_ref,digest,receipt_digest,body,expires,status,attempts,due,control,control_at)
        values(?,?,?,?,?, 'queued',0,?,0,null)
        on conflict(opening_ref) do update set
          digest=excluded.digest, receipt_digest=excluded.receipt_digest, body=excluded.body,
          expires=excluded.expires,
          status='queued', attempts=0, due=excluded.due, control=0, control_at=null
        where installations.status='queued' and installations.expires<=?
          and installations.digest<>excluded.digest`,
      ).run(openingRef, rowDigest, receiptDigest, body, document.receipt.expires_at, time, time);
      const row = db.prepare("select * from installations where opening_ref=?").get(openingRef);
      return { opening_ref: openingRef, status: row.status, changed: row.digest !== rowDigest };
    } finally {
      db.close();
    }
  });
}

// Each send owns a short lease. A crash after the receiver commits resends the
// exact same document; the receiver answers "recorded" again and the row
// settles. Refusals are terminal: a different document for the same opening is
// never retried from here.
export function deliverInstallations({ directory, audience, publicKey, artifact, send, limit = 25 }) {
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100 && typeof send === "function");
  const source = { directory, audience, publicKey, artifact };
  const db = outbox(source, false);
  try {
    const time = now();
    const rows = db.prepare(
      "select * from installations where status='queued' and due<=? and expires>? order by due,rowid limit ?",
    ).all(time, time, limit);
    let attempts = 0;
    for (const row of rows) {
      const started = now();
      if (!db.prepare(
        "update installations set attempts=attempts+1,due=? where digest=? and status='queued' and attempts=? and due<=?",
      ).run(started + 30, row.digest, row.attempts, started).changes) continue;
      attempts += row.attempts + 1;
      let document;
      try {
        document = JSON.parse(row.body);
        check(
          row.body === canonicalize(document) && Buffer.byteLength(row.body) <= 16384 &&
            contentDigest(document) === row.digest &&
            digest(row.receipt_digest) && contentDigest(document.receipt) === row.receipt_digest &&
            validate(document, audience, publicKey, artifact) === undefined &&
            document.receipt.opening_ref === row.opening_ref && document.receipt.expires_at === row.expires,
        );
      } catch {
        db.prepare(
          "update installations set status='rejected',due=? where digest=? and attempts=? and status='queued'",
        ).run(started, row.digest, row.attempts + 1);
        continue;
      }
      let outcome;
      try {
        outcome = send(row.body, row);
        check(TERMINAL.includes(outcome) || outcome === "unavailable");
      } catch {
        outcome = "unavailable";
      }
      if (outcome === "unavailable") {
        db.prepare(
          "update installations set due=? where digest=? and attempts=? and status='queued'",
        ).run(now() + Math.min(30, 2 ** Math.min(5, row.attempts)), row.digest, row.attempts + 1);
        continue;
      }
      db.prepare(
        "update installations set status=?,due=? where digest=? and attempts=? and status='queued'",
      ).run(outcome, started, row.digest, row.attempts + 1);
    }
    // attempts is this pass's lease number per attempted row (0 when nothing
    // was sent); statusCounts' store-wide historical sum must not shadow it.
    return { ...statusCounts(source), attempts };
  } finally {
    db.close();
  }
}

// The Catalog receiver is the sole transport. No network fallback, shell,
// default database or path outside the verified absolute executable.
function receiverSend(receiver, db, env, input) {
  const reply = spawnSync(receiver, ["--db", db], {
    input, cwd: "/", env, encoding: "utf8", timeout: 10000, killSignal: "SIGKILL", maxBuffer: 4096,
  });
  if (reply.error) return "unavailable";
  let parsed;
  try {
    parsed = JSON.parse(reply.stdout);
  } catch {
    return "unavailable";
  }
  if (!exact(parsed, "status")) return "unavailable";
  // Receiver contract: exit 0 recorded, exit 2 rejected/conflict, exit 1
  // unavailable. A refusal is only honored when the exit code agrees.
  if (parsed.status === "recorded" && reply.status === 0) return "recorded";
  if ((parsed.status === "conflict" || parsed.status === "rejected") && reply.status === 2) {
    return parsed.status;
  }
  return "unavailable";
}

// First-publication control: the original signed installation is read back
// from this store, never from caller input; the live platform records are
// re-read independently by the existing responder on every request.
export async function serveDeliveryControl({ directory, audience, publicKey, artifact, provider }) {
  const functions = ["currentAccount", "originalReservation", "currentDeployment", "readApplication"];
  for (const name of functions) check(typeof provider?.[name] === "function");
  const source = { directory, audience, publicKey, artifact };
  // Digests whose stored receipt and live records a responder just verified,
  // with the read instant. Attribution of the advisory counter is derived from
  // the exact bytes being signed, never from shared mutable state, so two
  // concurrent challenges on different openings cannot credit each other.
  const verified = new Map();
  // The challenge's receipt_digest is the receipt BODY digest (the Catalog
  // records canonical_digest(receipt)); the whole-package digest stays a
  // tamper-check key only and is never accepted as a fallback lookup.
  const sourceForReceipt = async (receiptDigest, signal) => {
    const db = outbox(source, false);
    let rows;
    try {
      rows = db.prepare("select * from installations where receipt_digest=?").all(receiptDigest);
    } finally {
      db.close();
    }
    // Exactly one recorded row must match; zero or an ambiguous pair pauses.
    check(rows.length === 1);
    const row = rows[0];
    check(row.status === "recorded" && typeof row.body === "string" && row.body.length > 0);
    const document = JSON.parse(row.body);
    validate(document, audience, publicKey, artifact);
    check(contentDigest(document) === row.digest && contentDigest(document.receipt) === receiptDigest &&
      document.receipt.opening_ref === row.opening_ref);
    signal?.throwIfAborted();
    const time = now();
    for (const [seen, at] of verified) if (time - at >= MAX_TTL) verified.delete(seen);
    verified.set(receiptDigest, time);
    return {
      ...Object.fromEntries(functions.map(name => [name, provider[name]])),
      originalInstallation: async () => structuredClone(document),
    };
  };
  const sign = async bytes => {
    let request;
    try {
      request = JSON.parse(bytes.toString("utf8"));
    } catch { request = null; }
    check(request !== null && typeof request === "object" &&
      request.purpose === "kiwi.workbuddy-first-publication.v1" && request.audience === audience &&
      digest(request.receipt_digest) && verified.has(request.receipt_digest));
    const seal = Buffer.from(await provider.sign(bytes));
    check(seal.length === 64 && verify(null, bytes, publicKey, seal));
    verified.delete(request.receipt_digest);
    const db = outbox(source, false);
    try {
      // Advisory counter only; the Catalog audit event is authoritative.
      db.prepare("update installations set control=control+1,control_at=? where receipt_digest=? and status='recorded'")
        .run(now(), request.receipt_digest);
    } finally {
      db.close();
    }
    return seal;
  };
  return servePublicationControl({ directory, audience, publicKey, sourceForReceipt, sign });
}

async function loadProvider(path) {
  const module = await import(pathToFileURL(path).href);
  check(typeof module.createInstallationProvider === "function");
  const provider = await module.createInstallationProvider();
  for (const name of ["currentAccount", "originalReservation", "readPage", "currentDeployment",
    "readApplication", "observeRuntime", "sign"]) {
    check(typeof provider?.[name] === "function");
  }
  return provider;
}

function emit(state, event, fields) {
  const next = JSON.stringify({ event, ...fields });
  if (next !== state.last) {
    state.last = next;
    console.log(next);
  }
  return next;
}

// An operator-provisioned local Catalog executable is the sole transport. The
// real platform adapter comes only from the trusted provider module given by
// the deployer; nothing is accepted from model input or caller arguments.
async function main(args) {
  const modes = ["--once", "--watch", "--status"];
  check(args.length >= 7 && modes.includes(args[0]) && args.length % 2 === 1);
  const flags = {};
  for (let index = 1; index < args.length; index += 2) {
    const [name, value] = [args[index], args[index + 1]];
    check(["--state-dir", "--receiver", "--db", "--status-cmd", "--provider"].includes(name) && !(name in flags));
    flags[name] = value;
  }
  check(typeof flags["--state-dir"] === "string" && typeof flags["--receiver"] === "string" &&
    typeof flags["--db"] === "string");
  const directory = flags["--state-dir"];
  const dirInfo = lstatSync(directory);
  check(isAbsolute(directory) && realpathSync(directory) === directory && dirInfo.isDirectory() &&
    dirInfo.uid === process.geteuid() && !(dirInfo.mode & 0o077));
  for (const path of ["--receiver", "--db", "--status-cmd", "--provider"]) {
    if (flags[path] === undefined) {
      check(path === "--status-cmd" || path === "--provider");
      continue;
    }
    check(isAbsolute(flags[path]) && realpathSync(flags[path]) === flags[path] &&
      lstatSync(flags[path]).isFile());
  }
  check(basename(flags["--receiver"]) === "kiwi-catalog-opening-receipt");
  check(flags["--status-cmd"] === undefined || basename(flags["--status-cmd"]) === "kiwi-catalog-opening-status");
  check(flags["--provider"] === undefined || /^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/.test(basename(flags["--provider"])));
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
  check(audience.startsWith("https://") && new URL(audience).origin === audience);
  const host = env.KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX;
  const artifact = env.KIWI_CATALOG_OPENING_ARTIFACT_DIGEST;
  check(/^[a-f0-9]{64}$/.test(host) && digest(artifact));
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(host, "hex").toString("base64url") },
  });
  const source = { directory, audience, publicKey, artifact };
  const mode = args[0];

  if (mode === "--status") {
    let exists = false;
    try { exists = lstatSync(join(directory, STORE)).isFile(); } catch { exists = false; }
    const row = exists ? latestRow(source) : null;
    const delivery = row ? {
      status: row.status, attempts: row.attempts, digest: row.digest, expires: row.expires,
      control_challenges: row.control, control_at: row.control_at,
    } : "absent";
    let store = "unchecked";
    if (row && flags["--status-cmd"]) {
      const reply = spawnSync(flags["--status-cmd"], ["--db", flags["--db"]], {
        input: canonicalize({ opening_ref: row.opening_ref }), cwd: "/", env,
        encoding: "utf8", timeout: 10000, killSignal: "SIGKILL", maxBuffer: 4096,
      });
      if (reply.status === 0 && !reply.error) {
        try {
          const parsed = JSON.parse(reply.stdout);
          check(exact(parsed, "opening_ref status") && parsed.opening_ref === row.opening_ref &&
            typeof parsed.status === "object" && parsed.status !== null &&
            typeof parsed.status.state === "string");
          store = parsed.status;
        } catch { store = "unchecked"; }
      } else store = "unchecked";
    }
    // None of these states grant or imply a merchant authorization grant.
    console.log(JSON.stringify({ delivery, store, grants: "none" }));
    return 0;
  }

  const provider = await loadProvider(flags["--provider"]);
  const attest = createInstallationAttestor({
    audience, artifactDigest: artifact, publicKey,
    currentAccount: provider.currentAccount, originalReservation: provider.originalReservation,
    readPage: provider.readPage, currentDeployment: provider.currentDeployment,
    observeRuntime: provider.observeRuntime, sign: provider.sign,
  });
  const send = input => receiverSend(flags["--receiver"], flags["--db"], env, input);

  if (mode === "--once") {
    let capture;
    try {
      capture = await captureInstallation({ ...source, attest });
    } catch {
      console.log(JSON.stringify({ event: "attestation_unavailable" }));
      return 1;
    }
    if (capture.changed) {
      // A live or terminal record refuses a different document: report it and
      // stop without rewriting or redelivering anything.
      const row = rowFor(source, capture.opening_ref);
      const status = row?.status ?? capture.status;
      console.log(JSON.stringify({ event: "installation_changed", status }));
      console.log(JSON.stringify({
        event: "installation_delivery", status, ...statusCounts(source), attempts: 0,
      }));
      return 2;
    }
    const counts = deliverInstallations({ ...source, send, limit: 25 });
    const settled = rowFor(source, capture.opening_ref);
    const status = settled?.status ?? capture.status;
    console.log(JSON.stringify({ event: "installation_delivery", status, ...counts }));
    return status === "recorded" ? 0 : TERMINAL.includes(status) ? 2 : 1;
  }

  // --watch: deliver queued documents and host the first-publication control
  // socket for the Catalog publication worker. Catalog points
  // KIWI_CATALOG_OPENING_CONTROL_SOCKET at <state-dir>/publish.sock.
  outbox(source, true).close();
  const control = await serveDeliveryControl({ ...source, provider });
  const state = { last: "" };
  let stopping = false, streak = 0;
  const stop = () => { stopping = true; };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    while (!stopping) {
      const row = latestRow(source);
      if (!row || (row.status === "queued" && row.expires <= now())) {
        try {
          const capture = await captureInstallation({ ...source, attest });
          streak = 0;
          if (capture.changed) emit(state, "installation_changed", { status: capture.status });
        } catch {
          streak = Math.min(streak + 1, 6);
          emit(state, "attestation_unavailable", { retry_after: Math.min(60, 2 ** streak) });
        }
      }
      const counts = deliverInstallations({ ...source, send, limit: 1 });
      if (counts.attempts) {
        const rowAfter = latestRow(source);
        emit(state, "installation_delivery", {
          status: rowAfter?.status ?? "queued", attempts: counts.attempts,
        });
      } else emit(state, "delivery_state", counts);
      await delay(500);
    }
  } finally {
    await control.close();
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then(code => { process.exitCode = code; })
    .catch(() => {
      console.error("INSTALLATION_DELIVERY_UNAVAILABLE");
      process.exitCode = 1;
    });
}
