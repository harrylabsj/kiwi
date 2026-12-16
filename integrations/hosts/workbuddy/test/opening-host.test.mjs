import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { PassThrough } from "node:stream";
import { createOpeningHost, createPlatformInventory } from "../kiwi-merchant-instance-stdio/opening-host.mjs";
import { readAdapterReceipt } from "../kiwi-merchant-instance-stdio/opening-result.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { singleSheetXlsx } from "../../../../dist/fs/office-xml.js";
import {
  openingReadiness,
  installationState,
} from "../kiwi-merchant-instance-stdio/opening-readiness.mjs";
import { waitForOwner, ownerLocation } from "../kiwi-merchant-instance-stdio/opening-owner.mjs";
import { hostFixture } from "../../../../scripts/fixtures/opening-host.mjs";

const scratch = [];
const shop = "临时商家";
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "kiwi-opening-"));
  scratch.push(root);
  return hostFixture(root);
}
afterEach(() => {
  while (scratch.length) rmSync(scratch.pop(), { force: true, recursive: true });
});
async function prepared() {
  const f = await fixture();
  const result = await f.open().prepare(shop);
  assert.equal(result.status, "prepared");
  return { ...f, result };
}
test("same account and reserved application reuse one prepared tree without secrets", async () => {
  const f = await prepared();
  assert.equal(JSON.parse(readFileSync(join(f.result.directory, "cloud.config.json"))).catalog_url,
    "https://catalog.kiwi.harrylabsj.com");
  assert.equal(f.custody.length, 1);
  assert.ok(f.custody[0].reference.every((n) => n === 0));
  assert.equal(existsSync(join(f.source, "admin-bootstrap.json")), false);
  assert.deepEqual(await f.open().prepare(shop), { ...f.result, replay: true });
  assert.equal((await f.open().prepare("另一店")).code, "INSTALLATION_MISMATCH");
  assert.equal(f.custody.length, 1);
  const journal = readFileSync(join(f.privateDir, "opening", "prepared.json"), "utf8");
  assert.doesNotMatch(journal, /bootstrap|password|sharecode|merchant-|xsel_/);
  assert.equal(f.publications.length, 0);
});
test("missing owner custody cannot be bypassed or regenerated on restart", async () => {
  const f = await fixture();
  let attempts = 0;
  f.providers.storeCredential = async () => {
    attempts++;
    return false;
  };
  assert.equal((await f.open().prepare(shop)).code, "OWNER_CUSTODY_REQUIRED");
  assert.equal((await f.open().prepare(shop)).code, "CHECK_ORIGINAL_OPENING");
  assert.equal((await f.open().submitOnce()).status, "blocked");
  assert.equal(attempts, 1);
  assert.deepEqual(f.publications, []);
});
test("unverified host, previous store or modified program cannot enter preparation", async () => {
  for (const change of [
    (f) => {
      delete f.providers.verifiedApplication;
    },
    (f) => {
      f.app.a2a = false;
    },
    (f) => {
      f.app.persistentStorage = false;
    },
    (f) => {
      f.app.newStore = false;
    },
    (f) => {
      f.app.origin = "https://other.example";
    },
    (f) => {
      f.app.appId = "another";
    },
    (f) => writeFileSync(join(f.target, "cloud.config.json"), "{}"),
    (f) => writeFileSync(join(f.source, "prepare.mjs"), 'throw Error("untrusted code")'),
    (f) => writeFileSync(f.marker, "appId: " + f.app.appId + "\nlocalDir: ../package\n"),
    (f) =>
      writeFileSync(
        f.marker,
        "appId: " + f.app.appId + "\nappId: " + f.app.appId + "\nlocalDir: publish\n",
      ),
    (f) => {
      f.release.artifactSha256 = "sha256:" + "0".repeat(64);
    },
    (f) => {
      f.providers.privateDir = f.target;
    },
  ]) {
    const f = await fixture();
    change(f);
    assert.equal((await f.open().prepare(shop)).status, "blocked");
    assert.deepEqual(f.custody, []);
    assert.deepEqual(f.publications, []);
  }
});
test("authorization is bound to the original app, account, directory and deployment bytes", async () => {
  for (const change of [
    () => false,
    (f) => {
      f.app.accountScope = "sha256:" + "2".repeat(64);
      return true;
    },
    (f) => {
      f.app.origin = "https://different.app.workbuddy.host";
      return true;
    },
    (f) => {
      writeFileSync(join(f.result.directory, "index.js"), "changed");
      return true;
    },
    (f) => {
      writeFileSync(join(f.target, "index.js"), "changed");
      return true;
    },
    (f) => {
      symlinkSync(f.source, join(f.result.directory, "unexpected"));
      return true;
    },
  ]) {
    const f = await prepared();
    f.providers.authorizePublication = async () => change(f);
    assert.equal((await f.open().submitOnce()).status, "blocked");
    assert.deepEqual(f.publications, []);
  }
});
test("lost and concurrent responses cannot publish a second copy", async () => {
  const f = await prepared();
  const original = f.providers.publishOriginal;
  f.providers.publishOriginal = async (input) => {
    await original(input);
    throw Error("private data");
  };
  const results = await Promise.all([f.open().submitOnce(), f.open().submitOnce()]);
  assert.equal(f.publications.length, 1);
  assert.ok(results.some((r) => r.code === "CHECK_ORIGINAL_DEPLOYMENT"));
  assert.doesNotMatch(JSON.stringify(results), /private data/);
  assert.deepEqual(await f.open().submitOnce(), { status: "awaiting_deployment", replay: true });
  assert.equal(f.publications.length, 1);
});
test("withhold desktop access on mismatched or incomplete deployment evidence", async () => {
  const f = await prepared();
  let attempts = 0;
  f.providers.startAdapter = () => {
    attempts++;
    throw Error("unexpected");
  };
  assert.equal((await f.open().handoff()).status, "blocked");
  assert.equal((await f.open().submitOnce()).status, "awaiting_deployment");
  const deployment = { ...f.deployed };
  for (const change of [
    { ready: false },
    { reused: false },
    { version: "0.12.43" },
    { appId: "other" },
    { origin: "https://renamed.app.workbuddy.host" },
    { digest: "sha256:" + "0".repeat(64) },
    { accountScope: "sha256:" + "2".repeat(64) },
    { shareLink: "https://wrong.app.workbuddy.host/?sharecode=private" },
    { shareLink: f.app.origin + "/?sharecode=s1&sharecode=s2" },
  ]) {
    f.providers.verifiedDeployment = async () => ({ ...deployment, ...change });
    assert.equal((await f.open().handoff()).status, "blocked");
  }
  f.providers.verifiedDeployment = async () => deployment;
  assert.equal((await f.open().handoff("/file.xlsx")).status, "blocked");
  writeFileSync(join(f.target, "pilot", "merchant.yaml"), "changed");
  assert.equal((await f.open().handoff()).status, "blocked");
  assert.equal(attempts, 0);
});
test("private pipe transports only the original install, scoped access and optional selection", async () => {
  const f = await prepared();
  assert.equal((await f.open().submitOnce()).status, "awaiting_deployment");
  let exited;
  const id = "xsel_" + "7".repeat(48);
  f.providers.startAdapter = () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {Socket} from "node:net";
      const pipe=new Socket({fd:3,readable:true,writable:false});let raw="";
      for await(const chunk of pipe)raw+=chunk;
      const data=JSON.parse(raw);
      if(Object.keys(data).sort().join()!=="excel_selection,opening,share_link"||
          data.excel_selection!=="${id}"||data.opening.store_name!=="${shop}"||
          !data.share_link.includes("isolated-share-access")||/password|bootstrap|privateDir/.test(raw))process.exitCode=2;
    `,
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe"], env: {}, timeout: 5000 },
    );
    exited = once(child, "close");
    return child;
  };
  assert.deepEqual(await f.open().handoff(id), { status: "handed_off" });
  assert.equal((await exited)[0], 0);
});

function exampleWorkbook(f) {
  const workbook = join(f.privateDir, "首批测试.xlsx");
  writeFileSync(
    workbook,
    singleSheetXlsx(
      "商品",
      '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c></row><row r="4"><c r="A4" t="inlineStr"><is><t>测试扳手</t></is></c><c r="B4"><v>37.58</v></c></row></sheetData></worksheet>',
    ),
  );
  return workbook;
}
test("single launch rejects ambiguous intent or invalid workbook before storing any credential", async () => {
  const f = await fixture();
  const workbook = join(f.privateDir, "invalid.xlsx");
  writeFileSync(workbook, "not XLSX");
  for (const input of [
    undefined,
    {},
    { storeName: shop, accountScope: f.app.accountScope },
    { storeName: shop, worksheet: "商品" },
    { storeName: shop, workbook, worksheet: "  " },
    { storeName: shop, workbook, worksheet: ["商品"] },
    { storeName: shop, workbook: "relative.xlsx" },
    { storeName: shop, excelSelection: "xsel_" + "a".repeat(48) },
  ]) {
    assert.equal((await f.open().openStore(input)).code, "INVALID_OPENING_REQUEST");
  }
  assert.equal((await f.open().openStore({ storeName: shop, workbook })).status, "invalid");
  assert.equal((await f.open().resumeStore()).code, "NO_SUBMITTED_OPENING");
  assert.equal((await f.open().resumeStore(workbook)).code, "INVALID_OPENING_REQUEST");
  assert.equal(f.custody.length, 0);
  assert.equal(existsSync(join(f.privateDir, "opening")), false);
  assert.equal(f.publications.length, 0);
});
test("one call rechecks the exact workbook after approval and cannot resume an unsubmitted change", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  let approvals = 0;
  f.providers.authorizePublication = async (r) => {
    approvals++;
    assert.equal(r.publishFirstWorkbook, true);
    assert.equal(r.storeName, shop);
    assert.doesNotMatch(JSON.stringify(r), /首批测试|测试扳手|37\.58|xsel_/);
    writeFileSync(workbook, "changed");
    return true;
  };
  const result = await f.open().openStore({ storeName: shop, workbook });
  assert.deepEqual(result, { status: "blocked", code: "FILE_CHANGED" });
  assert.equal((await f.open().resumeStore()).code, "NO_SUBMITTED_OPENING");
  assert.equal((await f.open().submitOnce()).status, "blocked");
  assert.equal((await f.open().openStore({ storeName: shop })).code, "INSTALLATION_MISMATCH");
  assert.equal(approvals, 1);
  assert.equal(f.publications.length, 0);
});
test("withdraw before deployment, then authorize only the original store without its workbook", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  f.providers.presentOwnerAuthorization = async () => false;
  const decisions = [];
  f.providers.authorizePublication = async (r) => {
    decisions.push(r.publishFirstWorkbook);
    assert.equal((await f.open().cancelFirstWorkbook()).status, "opening_in_progress");
    return decisions.length > 1;
  };
  const prepared = join(f.privateDir, "opening", "prepared.json");
  const selection = join(f.providers.desktopDir, "first-excel.enc");
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook })).code,
    "PUBLICATION_NOT_AUTHORIZED",
  );
  const before = JSON.parse(readFileSync(prepared, "utf8"));
  assert.equal(existsSync(selection), true);
  assert.equal((await f.open().openStore({ storeName: shop })).code, "INSTALLATION_MISMATCH");
  assert.deepEqual(await f.open().cancelFirstWorkbook(), {
    status: "cancelled",
    uploaded: false,
    deployment_submitted: false,
  });
  assert.equal(existsSync(selection), false);
  assert.equal((await f.open().cancelFirstWorkbook()).code, "NO_FIRST_WORKBOOK");
  assert.equal((await f.open().resumeStore()).code, "NO_SUBMITTED_OPENING");
  assert.equal((await f.open().resumeStoreOnly()).code, "NO_SUBMITTED_OPENING");
  assert.deepEqual(decisions, [true]);
  assert.deepEqual(f.publications, []);
  rmSync(workbook);
  f.providers.verifiedDeployment = async () => {
    throw Error("offline");
  };
  assert.equal((await f.open().openStore({ storeName: shop })).code, "CHECK_ORIGINAL_OPENING");
  assert.deepEqual(decisions, [true, false]);
  assert.deepEqual(f.publications, [before.digest]);
  assert.equal(f.custody.length, 1);
  const after = JSON.parse(readFileSync(prepared, "utf8"));
  assert.deepEqual(after, {
    ...before,
    intent: { desktop: before.intent.desktop, source: null, privateOwner: true },
  });
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook })).code,
    "INSTALLATION_MISMATCH",
  );
  assert.equal((await f.open().cancelFirstWorkbook()).code, "NO_FIRST_WORKBOOK");
  assert.equal(f.publications.length, 1);
});
test("withdrawal cannot cross account, desktop, installation, time limit or an unfinished host lock", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  f.providers.presentOwnerAuthorization = async () => false;
  f.providers.authorizePublication = async () => false;
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook })).code,
    "PUBLICATION_NOT_AUTHORIZED",
  );
  const prepared = join(f.privateDir, "opening", "prepared.json");
  const selection = join(f.providers.desktopDir, "first-excel.enc");
  const before = [prepared, selection].map((p) => readFileSync(p));
  const token = join(f.providers.desktopDir, "token.enc");
  writeFileSync(token, "already bound");
  assert.equal((await f.open().cancelFirstWorkbook()).code, "CHECK_ORIGINAL_STORE");
  rmSync(token);
  const account = f.app.accountScope;
  f.app.accountScope = "sha256:" + "a".repeat(64);
  assert.equal((await f.open().cancelFirstWorkbook()).code, "INSTALLATION_MISMATCH");
  f.app.accountScope = account;
  const desktop = f.providers.desktopDir;
  f.providers.desktopDir = (await fixture()).providers.desktopDir;
  assert.equal((await f.open().cancelFirstWorkbook()).code, "INSTALLATION_MISMATCH");
  f.providers.desktopDir = desktop;
  f.app.newStore = false;
  assert.equal((await f.open().cancelFirstWorkbook()).code, "HOST_VERIFICATION_REQUIRED");
  f.app.newStore = true;
  const clock = Date.now;
  try {
    Date.now = () => clock() + 31 * 60000;
    assert.equal((await f.open().cancelFirstWorkbook()).code, "OPENING_EXPIRED");
  } finally {
    Date.now = clock;
  }
  writeFileSync(join(f.target, "index.js"), "changed");
  assert.equal((await f.open().cancelFirstWorkbook()).code, "INSTALLATION_MISMATCH");
  assert.deepEqual(
    [prepared, selection].map((p) => readFileSync(p)),
    before,
  );
  assert.equal(f.publications.length, 0);
});
test("correction uses new bytes, a new selection and fresh consent, preserving the original credential and application", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  f.providers.presentOwnerAuthorization = async () => false;
  let approvals = 0;
  f.providers.authorizePublication = async (r) => {
    approvals++;
    assert.equal(r.publishFirstWorkbook, true);
    if (approvals === 1) writeFileSync(workbook, "changed");
    return approvals === 1;
  };
  assert.equal((await f.open().openStore({ storeName: shop, workbook })).code, "FILE_CHANGED");
  const file = join(f.privateDir, "opening", "prepared.json");
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  const before = read();
  const correction = join(f.privateDir, "corrected.xlsx");
  writeFileSync(correction, "not a spreadsheet");
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook: correction })).code,
    "INSTALLATION_MISMATCH",
  );
  assert.equal((await f.open().cancelFirstWorkbook()).status, "cancelled");
  assert.equal(
    (await f.open().openStore({ storeName: "other", workbook: correction })).code,
    "INSTALLATION_MISMATCH",
  );
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook: correction })).status,
    "invalid",
  );
  assert.equal(read().intent.withdrawn, true);
  assert.equal(approvals, 1);
  writeFileSync(correction, readFileSync(exampleWorkbook(f)));
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook: correction })).code,
    "PUBLICATION_NOT_AUTHORIZED",
  );
  assert.equal(approvals, 2);
  const now = read();
  assert.notEqual(now.intent.selection, before.intent.selection);
  assert.notEqual(now.intent.source, before.intent.source);
  assert.deepEqual({ ...now, intent: before.intent }, before);
  assert.doesNotMatch(JSON.stringify(now), /corrected|首批测试|扳手|37\.58/);
  assert.equal(f.custody.length, 1);
  assert.equal(f.publications.length, 0);
});
test("interrupted withdrawal is not reported as a new cancellation and never grants publication", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  f.providers.presentOwnerAuthorization = async () => false;
  let approvals = 0;
  f.providers.authorizePublication = async () => {
    approvals++;
    return false;
  };
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook })).code,
    "PUBLICATION_NOT_AUTHORIZED",
  );
  const file = join(f.privateDir, "opening", "prepared.json");
  const prior = readFileSync(file);
  const selected = join(f.providers.desktopDir, "first-excel.enc");
  const verify = f.providers.verifiedApplication;
  f.providers.verifiedApplication = async () => {
    if (!existsSync(selected)) throw Error("connection lost after clearing the local selection");
    return verify();
  };
  assert.deepEqual(await f.open().cancelFirstWorkbook(), {
    status: "blocked",
    code: "CHECK_ORIGINAL_OPENING",
  });
  assert.equal(existsSync(selected), false);
  assert.deepEqual(readFileSync(file), prior);
  f.providers.verifiedApplication = verify;
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook })).code,
    "SELECTION_NOT_ACTIVE",
  );
  assert.deepEqual(await f.open().cancelFirstWorkbook(), {
    status: "inactive",
    deployment_submitted: false,
  });
  assert.equal((await f.open().resumeStoreOnly()).code, "NO_SUBMITTED_OPENING");
  assert.equal(approvals, 1);
  assert.equal(f.custody.length, 1);
  assert.deepEqual(f.publications, []);
});
test("refused or unverified applications never publish; resume cannot request approval", async () => {
  const f = await fixture();
  f.app.newStore = false;
  assert.equal((await f.open().openStore({ storeName: shop })).code, "HOST_VERIFICATION_REQUIRED");
  assert.equal(f.custody.length, 0);
  f.app.newStore = true;
  let approvals = 0;
  f.providers.authorizePublication = async () => {
    approvals++;
    return false;
  };
  assert.equal((await f.open().openStore({ storeName: shop })).code, "PUBLICATION_NOT_AUTHORIZED");
  assert.equal((await f.open().resumeStore()).code, "NO_SUBMITTED_OPENING");
  assert.equal(approvals, 1);
  assert.equal(f.publications.length, 0);
});
test("restart requires the exact account, desktop, workbook and deployment record; a lost reply cannot resubmit", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  const publish = f.providers.publishOriginal;
  let approvals = 0,
    launches = 0;
  f.providers.authorizePublication = async () => {
    approvals++;
    return true;
  };
  f.providers.publishOriginal = async (r) => {
    await publish(r);
    f.app.newStore = false;
    throw Error("lost reply");
  };
  const verify = f.providers.verifiedDeployment;
  f.providers.verifiedDeployment = async () => {
    throw Error("unavailable");
  };
  f.providers.startAdapter = () => {
    launches++;
    throw Error("not available");
  };
  assert.equal((await f.open().openStore({ storeName: shop, workbook })).status, "blocked");
  assert.equal(
    (await f.open().openStore({ storeName: "另一店", workbook })).code,
    "INSTALLATION_MISMATCH",
  );
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook: workbook + ".xlsx" })).code,
    "INSTALLATION_MISMATCH",
  );
  f.providers.verifiedDeployment = verify;
  const old = f.app.accountScope;
  f.app.accountScope = "sha256:" + "1".repeat(64);
  assert.equal((await f.open().resumeStore()).code, "INSTALLATION_MISMATCH");
  f.app.accountScope = old;
  const desktop = f.providers.desktopDir;
  f.providers.desktopDir = (await fixture()).providers.desktopDir;
  assert.equal((await f.open().resumeStore()).code, "INSTALLATION_MISMATCH");
  f.providers.desktopDir = desktop;
  f.app.newStore = true;
  assert.equal((await f.open().handoff("xsel_" + "c".repeat(48))).code, "INSTALLATION_MISMATCH");
  const path = join(f.privateDir, "opening", "prepared.json");
  const doc = JSON.parse(readFileSync(path, "utf8"));
  assert.doesNotMatch(JSON.stringify(doc), /首批测试|测试扳手|37\.58|sharecode|bootstrap/);
  doc.intent.selection = "xsel_" + "c".repeat(48);
  writeFileSync(path, JSON.stringify(doc));
  assert.equal((await f.open().resumeStore()).code, "INSTALLATION_MISMATCH");
  assert.equal(launches, 0);
  assert.equal(approvals, 1);
  assert.equal(f.publications.length, 1);
});
test("same pending deployment is polled, while another host cannot prompt or submit twice", async () => {
  const f = await fixture();
  const verify = f.providers.verifiedDeployment;
  let polls = 0,
    approvals = 0;
  f.providers.verifiedDeployment = async () => ({ ...(await verify()), ready: ++polls === 2 });
  f.providers.authorizePublication = async () => {
    approvals++;
    assert.equal((await f.open().openStore({ storeName: shop })).status, "opening_in_progress");
    return true;
  };
  let exited;
  f.providers.startAdapter = ({ desktopDir }) => {
    assert.equal(desktopDir, realpathSync(f.providers.desktopDir));
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import {Socket} from "node:net";
      const pipe=new Socket({fd:3,readable:true,writable:false});let raw="";
      for await(const chunk of pipe)raw+=chunk;
      const data=JSON.parse(raw);
      if(data.excel_selection||data.opening.store_name!=="${shop}")process.exitCode=2;
    `,
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe"], env: {}, timeout: 5000 },
    );
    exited = once(child, "close");
    return child;
  };
  assert.deepEqual(await f.open().openStore({ storeName: shop }), { status: "handed_off" });
  assert.equal((await exited)[0], 0);
  assert.equal(approvals, 1);
  assert.equal(f.publications.length, 1);
  assert.equal(polls, 2);
});

test("private resume and dispatch have distinct identity checks with no transfer of host details", async () => {
  const sent = [];
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send(message) {
      sent.push(message);
    },
  });
  let count = 0;
  const run = waitForOwner(child);
  const nonce = "x".repeat(43);
  child.emit("message", { kind: "kiwi.check", stage: "resume", nonce });
  assert.equal(
    await run({
      firstBatch: true,
      verifyCurrent: async () => {
        count++;
        if (count > 1) throw Error("sensitive deployment or account changed");
      },
    }),
    true,
  );
  assert.deepEqual(sent, [{ kind: "kiwi.checked", stage: "resume", nonce, ok: true }]);
  const next = "n".repeat(43);
  child.emit("message", { kind: "kiwi.check", stage: "dispatch", nonce: next });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.at(-1), {
    kind: "kiwi.checked",
    stage: "dispatch",
    nonce: next,
    ok: false,
  });
  assert.equal(child.listenerCount("message"), 0);
  assert.equal(child.listenerCount("disconnect"), 0);
  assert.equal(count, 2);
});
test("no confirmation for a stale resume event, extra routing fields or overlapping checks", async () => {
  const nonce = "g".repeat(43);
  const resume = { kind: "kiwi.check", stage: "resume", nonce };
  for (const event of [
    { kind: "kiwi.resume" },
    { ...resume, origin: "other" },
    { ...resume, nonce: "bad" },
    { ...resume, stage: "dispatch" },
  ]) {
    const sent = [];
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send(m) {
        sent.push(m);
      },
    });
    const run = waitForOwner(child);
    child.emit("message", event);
    assert.equal(await run({ firstBatch: true, verifyCurrent: async () => assert.fail() }), false);
    assert.deepEqual(sent, [{ kind: "kiwi.abort" }]);
  }
  const sent = [];
  const child = Object.assign(new EventEmitter(), {
    connected: true,
    send(m) {
      sent.push(m);
    },
  });
  let release;
  const verifying = new Promise((resolve) => {
    release = resolve;
  });
  const run = waitForOwner(child);
  child.emit("message", resume);
  const result = run({ firstBatch: true, verifyCurrent: async () => verifying });
  await new Promise((resolve) => setImmediate(resolve));
  child.emit("message", resume);
  release();
  assert.equal(await result, false);
  assert.deepEqual(sent, [{ kind: "kiwi.abort" }]);
});
test("protected browser only receives the exact original OAuth request, scope and loopback callback", () => {
  const token = "v".repeat(43);
  const origin = "https://test.app.workbuddy.host";
  const callback = "http://127.0.0.1:37811/oauth/callback";
  const url = new URL(origin + "/oauth/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: "mcp_client_" + token,
    code_challenge: token,
    code_challenge_method: "S256",
    redirect_uri: callback,
    scope: "merchant:read merchant:excel-publish",
    state: "kw_first_excel_" + token,
  });
  assert.equal(ownerLocation(url.href, origin, callback, true), url.href);
  assert.throws(() => ownerLocation(url.href, origin, callback, false));
  for (const wrong of [
    url.href.replace("test.", "other."),
    url.href.replace("/oauth/authorize", "/admin/login"),
    url.href.replace("https://", "https://attacker@"),
    url.href + "#token",
    url.href + "&sharecode=secret",
    url.href + "&state=" + token,
    url.href + "&scope=merchant:owner",
    url.href + "&next=foreign",
  ]) {
    assert.throws(() => ownerLocation(wrong, origin, callback, true));
  }
  for (const [key, value] of [
    ["scope", "merchant:read merchant:owner"],
    ["redirect_uri", callback.replace("37811", "12345")],
    ["code_challenge_method", "plain"],
    ["response_type", "token"],
    ["client_id", "arbitrary"],
    ["state", "not-first-excel"],
  ]) {
    const copy = new URL(url.href);
    copy.searchParams.set(key, value);
    assert.throws(() => ownerLocation(copy.href, origin, callback, true));
  }
  url.searchParams.set("state", token);
  // 无表开店只接受精确的只读 scope：多出的 excel-publish 即便 state 无上架前缀也拒绝。
  assert.throws(() => ownerLocation(url.href, origin, callback, false));
  url.searchParams.set("scope", "merchant:read");
  assert.equal(ownerLocation(url.href, origin, callback, false), url.href);
  url.searchParams.set("scope", "merchant:read merchant:owner");
  assert.throws(() => ownerLocation(url.href, origin, callback, false));
});
test("private opening cannot downgrade to a public authorization link on resume", async () => {
  const f = await fixture();
  let approvals = 0,
    adapters = 0;
  f.providers.authorizePublication = async () => {
    approvals++;
    return true;
  };
  f.providers.presentOwnerAuthorization = async () => {
    throw Error("unexpected");
  };
  f.providers.startAdapter = () => {
    adapters++;
    throw Error("must not launch");
  };
  f.providers.verifiedDeployment = async () => {
    throw Error("not yet visible");
  };
  const first = await f.open().openStore({ storeName: shop });
  assert.equal(first.code, "CHECK_ORIGINAL_OPENING");
  assert.equal(f.publications.length, 1);
  assert.equal(f.custody[0].identity.accountScope, f.app.accountScope);
  assert.equal(f.custody[0].identity.digest, f.publications[0]);
  assert.equal(f.custody[0].identity.loginPath, "/admin/login");
  assert.ok(f.custody[0].reference.every((byte) => byte === 0));
  delete f.providers.presentOwnerAuthorization;
  f.providers.verifiedDeployment = async () => f.deployed;
  assert.equal((await f.open().resumeStore()).code, "PRIVATE_OWNER_REQUIRED");
  assert.equal((await f.open().openStore({ storeName: shop })).code, "PRIVATE_OWNER_REQUIRED");
  assert.equal(adapters, 0);
  assert.equal(approvals, 1);
});
test("missing IPC never forwards the private opening to an ordinary stdout launcher", async () => {
  const f = await fixture();
  f.providers.presentOwnerAuthorization = async () => {
    throw Error("unexpected");
  };
  let exited;
  f.providers.startAdapter = ({ privateOwner }) => {
    assert.equal(privateOwner, true);
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
     import {Socket} from "node:net";
     const pipe=new Socket({fd:3,readable:true,writable:false});
     for await(const bytes of pipe)if(bytes.length)process.exitCode=1;
   `,
      ],
      { env: {}, timeout: 5000, stdio: ["ignore", "ignore", "ignore", "pipe"] },
    );
    exited = once(child, "close");
    return child;
  };
  assert.equal((await f.open().openStore({ storeName: shop })).code, "PRIVATE_OWNER_REQUIRED");
  assert.equal((await exited)[0], 0);
});

test("withdrawal is bound to the exact submitted store and cannot trigger publication or authorization", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  f.providers.presentOwnerAuthorization = async () => {
    throw Error("unexpected");
  };
  const verify = f.providers.verifiedDeployment;
  f.providers.verifiedDeployment = async () => {
    throw Error("offline");
  };
  const current = () => existsSync(join(f.providers.desktopDir, "first-excel.enc"));
  assert.equal((await f.open().cancelFirstWorkbook()).code, "NO_SUBMITTED_OPENING");
  assert.equal((await f.open().resumeStoreOnly()).code, "NO_SUBMITTED_OPENING");
  assert.equal(
    (await f.open().openStore({ storeName: shop, workbook })).code,
    "CHECK_ORIGINAL_OPENING",
  );
  assert.equal(current(), true);
  f.providers.verifiedDeployment = verify;
  assert.equal((await f.open().resumeStoreOnly()).code, "FIRST_WORKBOOK_PENDING");
  assert.equal((await f.open().cancelFirstWorkbook("other")).code, "INVALID_OPENING_REQUEST");
  assert.equal((await f.open().resumeStoreOnly(workbook)).code, "INVALID_OPENING_REQUEST");
  const original = f.app.accountScope;
  f.app.accountScope = "sha256:" + "1".repeat(64);
  assert.equal((await f.open().cancelFirstWorkbook()).code, "INSTALLATION_MISMATCH");
  f.app.accountScope = original;
  const originalDesktop = f.providers.desktopDir;
  f.providers.desktopDir = (await fixture()).providers.desktopDir;
  assert.equal((await f.open().cancelFirstWorkbook()).code, "INSTALLATION_MISMATCH");
  f.providers.desktopDir = originalDesktop;
  assert.equal(current(), true);
  f.providers.verifiedDeployment = async () => {
    throw Error("offline");
  };
  assert.deepEqual(await f.open().cancelFirstWorkbook(), { status: "cancelled", uploaded: false });
  assert.equal(current(), false);
  assert.equal((await f.open().cancelFirstWorkbook()).code, "SELECTION_NOT_ACTIVE");
  f.providers.verifiedDeployment = verify;
  assert.deepEqual(await f.open().resumeStore(), {
    status: "blocked",
    code: "SELECTION_NOT_ACTIVE",
    next_action: "resume_store_only",
  });
  assert.equal(f.publications.length, 1);
  assert.equal(f.custody.length, 1);
});
test("an expired submitted request cannot mint a fresh installation, authorize or resume the workbook", async () => {
  const f = await fixture(),
    workbook = exampleWorkbook(f);
  f.providers.presentOwnerAuthorization = async () => {
    throw Error("unexpected");
  };
  const verify = f.providers.verifiedDeployment;
  f.providers.verifiedDeployment = async () => {
    throw Error("offline");
  };
  await f.open().openStore({ storeName: shop, workbook });
  f.providers.verifiedDeployment = verify;
  const clock = Date.now;
  let attempts = 0;
  f.providers.startAdapter = () => {
    attempts++;
    throw Error("unexpected");
  };
  try {
    Date.now = () => clock() + 31 * 60000;
    for (const held of [
      await f.open().resumeStoreOnly(),
      await f.open().resumeStore(),
      await f.open().openStore({ storeName: shop, workbook }),
    ])
      assert.deepEqual(held, {
        status: "blocked",
        code: "OPENING_EXPIRED",
        next_action: "check_original_store",
      });
  } finally {
    Date.now = clock;
  }
  assert.equal(attempts, 0);
  assert.equal(f.publications.length, 1);
  assert.equal(f.custody.length, 1);
});

test("installation evidence is distinct from a store with quotable inventory", () => {
  assert.equal(installationState({ installState: "installed" }), "installed");
  assert.equal(installationState({ ready: true }), "installed");
  assert.equal(installationState({ ready: false }), "pending");
  for (const value of [
    {},
    null,
    { installState: "failed" },
    { ready: false, installState: "installed" },
    { ready: true, installState: "pending" },
  ])
    assert.equal(installationState(value), undefined);
});
test("only an empty product table may defer readiness until the first publication", async () => {
  const origin = "https://shop.app.workbuddy.host";
  const report = {
    ready: false,
    checked_at: new Date().toISOString(),
    checks: {
      identity: { ok: true },
      storage: { ok: true },
      policy: { ok: true },
      products: { ok: false, code: "PRODUCTS_NOT_CONFIGURED" },
    },
  };
  const probe = (ready, status = 503, live = Response.json({ ok: true, node: "v22.19.0" })) =>
    openingReadiness(origin, "private", (url, options) => {
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "manual");
      assert.equal(options.credentials, "omit");
      assert.equal(options.headers["x-share-code"], "private");
      if (url === origin + "/livez") return live;
      assert.equal(url, origin + "/readyz");
      return Response.json(ready, { status });
    });
  assert.equal(await probe(report), "empty");
  assert.equal(
    await probe(
      { ...report, ready: true, checks: { ...report.checks, products: { ok: true } } },
      200,
    ),
    "ready",
  );
  assert.equal(await probe(report, 200), "unhealthy");
  for (const key of ["identity", "storage", "policy", "products"]) {
    const checks = { ...report.checks, [key]: { ok: false, code: "UNAVAILABLE" } };
    assert.equal(await probe({ ...report, checks }), "unhealthy");
  }
  assert.equal(await probe({ ...report, checked_at: "2001-01-01T00:00:00.000Z" }), "invalid");
  assert.equal(
    await probe({ ...report, checks: { ...report.checks, unknown: { ok: false } } }),
    "invalid",
  );
  assert.equal(
    await probe(report, 503, Response.json({ ok: true, node: "v22.13.1" })),
    "unsupported",
  );
  assert.equal(await probe(report, 503, new Response(null, { status: 502 })), "starting");
  for (const response of [
    Response.redirect("https://other.invalid"),
    new Response("Pod alive"),
    Response.json({ ok: true, node: process.version, extra: "a".repeat(9000) }),
  ])
    assert.equal(await probe(report, 503, response), "invalid");
});
test("the real first-publish bootstrap cannot authorize a store or trigger a second publication", async () => {
  const { createFirstPublishServer } = await import(
    "../kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/first-publish/index.js"
  );
  const server = createFirstPublishServer();
  const f = await fixture();
  const normal = f.providers.fetchImpl;
  let starts = 0;
  const paths = [];
  f.providers.fetchImpl = async (url, init) => {
    const origin = new URL(url);
    assert.equal(origin.origin, f.app.origin);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "omit");
    paths.push(origin.pathname);
    return new Promise(resolve => {
      server.emit("request", { url: origin.pathname, method: init.method }, {
        writeHead(status, headers) { this.response = { status, headers }; },
        end(body) { resolve(new Response(body, this.response)); },
      });
    });
  };
  let exit;
  f.providers.startAdapter = () => {
    starts++;
    const child = spawn(process.execPath, ["-e", "require('fs').readFileSync(3);"],
      { stdio: ["ignore", "ignore", "ignore", "pipe"], env: {}, timeout: 5000 });
    exit = once(child, "close");
    return child;
  };
  const pending = {status:"blocked",code:"FIRST_PUBLISH_BOOTSTRAP",next_action:"check_original_store"};
  assert.deepEqual(await f.open().openStore({storeName:shop}), pending);
  assert.deepEqual(await f.open().resumeStore(), pending);
  assert.deepEqual(paths, ["/livez", "/readyz", "/livez", "/readyz"]);
  assert.equal(starts, 0);
  assert.equal(f.publications.length, 1);
  assert.equal(f.custody.length, 1);
  f.providers.fetchImpl = normal;
  assert.deepEqual(await f.open().resumeStore(), {status:"handed_off"});
  assert.equal((await exit)[0],0);
  assert.equal(starts, 1);
  assert.equal(f.publications.length, 1);
  assert.equal(f.custody.length, 1);
});

test("plain liveness identifies only the exact bootstrap response and never a ready store", async () => {
  const origin = "https://shop.app.workbuddy.host";
  const marker = {ready:false,reason:"first_publish_bootstrap"};
  const probe = (reply, text = "ok\n") => openingReadiness(origin, undefined, async (url, init) => {
    assert.equal(init.headers["x-share-code"],undefined);
    return url.endsWith("/livez") ? new Response(text) : reply;
  });
  assert.equal(await probe(Response.json(marker, {status:503})), "bootstrap");
  for (const response of [
    Response.json(marker), Response.redirect("https://example.invalid"),
    Response.json({...marker,ready:true},{status:503}),
    Response.json({...marker,extra:"unexpected"},{status:503}),
    new Response("first_publish_bootstrap",{status:503}),
    Response.json({ready:true,checked_at:new Date().toISOString(),checks:Object.fromEntries(
      ["products","identity","storage","policy"].map(key=>[key,{ok:true}]))}),
    Response.json({...marker,extra:"a".repeat(9000)},{status:503}),
  ]) assert.equal(await probe(response), "invalid");
  for (const text of ["OK", "ok\nmore", "a".repeat(9000)])
    assert.equal(await probe(Response.json(marker,{status:503}), text),"invalid");
});

test("bad runtime or changed account cannot expose owner login, republish or accept conflicting evidence", async () => {
  const f = await fixture();
  let prompts = 0,
    starts = 0;
  f.providers.startAdapter = () => {
    starts++;
    throw Error("disabled");
  };
  f.providers.presentOwnerAuthorization = () => {
    prompts++;
    return true;
  };
  const normal = f.providers.fetchImpl;
  f.providers.fetchImpl = async (url, init) =>
    url.endsWith("/livez")
      ? normal(url, init)
      : Response.json(
          {
            ready: false,
            checked_at: new Date().toISOString(),
            checks: {
              identity: { ok: true },
              storage: { ok: false },
              policy: { ok: true },
              products: { ok: false, code: "PRODUCTS_NOT_CONFIGURED" },
            },
          },
          { status: 503 },
        );
  assert.deepEqual(await f.open().openStore({ storeName: shop }), {
    status: "blocked",
    code: "RUNTIME_NOT_READY",
  });
  f.deployed.installState = "installed";
  assert.equal((await f.open().resumeStore()).code, "DEPLOYMENT_NOT_VERIFIED");
  delete f.deployed.ready;
  f.providers.fetchImpl = async (url, init) => {
    if (url.endsWith("/readyz")) f.app.accountScope = "sha256:" + "7".repeat(64);
    return normal(url, init);
  };
  assert.equal((await f.open().resumeStore()).code, "INSTALLATION_MISMATCH");
  assert.equal(f.publications.length, 1);
  assert.equal(prompts + starts, 0);
});

test("a specific worksheet remains pinned after a declined deployment and is not exposed to providers", async () => {
  const f = await fixture(), workbook = exampleWorkbook(f);
  let decisions = 0;
  f.providers.authorizePublication = async (input) => {
    decisions++;
    assert.equal(input.publishFirstWorkbook, true);
    assert.doesNotMatch(JSON.stringify(input), /worksheet|首批测试|测试扳手|37\.58/);
    return false;
  };
  const launch = (worksheet) => f.open().openStore({storeName:shop,workbook,worksheet});
  assert.equal((await launch("其他")).code, "WORKSHEET_SELECTION");
  assert.equal(f.custody.length, 0);
  await launch("商品");
  assert.equal(decisions, 1);
  assert.equal((await launch("改用另一页")).code, "INSTALLATION_MISMATCH");
  assert.equal((await f.open().openStore({storeName:shop,workbook})).code, "INSTALLATION_MISMATCH");
  assert.equal(decisions, 1);
  assert.equal(f.publications.length, 0);
});

test("private result requires the owner channel before preparing or publishing", async () => {
  const f = await fixture();
  f.providers.waitForReceipt = true;
  assert.deepEqual(await f.open().openStore({storeName: shop}), {status:"blocked",code:"PRIVATE_OWNER_REQUIRED"});
  assert.equal(f.custody.length,0);
  assert.equal(f.publications.length,0);
});

test("private result requires one complete bounded JSON line and a consistent exit", async () => {
  const read = async (line, code) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    const reply = readAdapterReceipt(child);
    const bytes = Buffer.from(line);
    child.stdout.write(bytes.subarray(0,3));
    child.stdout.end(bytes.subarray(3));
    child.emit("exit",code);
    return reply;
  };
  const one = '{"status":"connected"}\n';
  assert.deepEqual(await read(one,0),{status:"connected"});
  const blocked = {status:"blocked",code:"AUTHORIZATION_DENIED"};
  assert.deepEqual(await read(JSON.stringify({...blocked,secret:"do-not-echo"})+"\n",2), blocked);
  for(const [text,code] of [[one,2],[one,null],[one+one,0],[one.trim(),0],["log\n"+one,0],
      ['{"status":"blocked","status":"connected"}\n',0],['{"status":"connected","row":"'+"X".repeat(65536)+'"}\n',0],
      ['{"status":"blocked","code":"TOKEN_DO_NOT_ECHO"}\n',2],['{"status":"handed_off"}\n',0]]){
    assert.deepEqual(await read(text,code),{status:"unknown",code:"CHECK_ORIGINAL_RECEIPT"});
  }
  assert.throws(()=>readAdapterReceipt({stdout:null}));
});

test("an empty current task or an incomplete account view cannot open a second store",async()=>{
  const f=await fixture(),workbook=exampleWorkbook(f);
  const base={scope:"account",accountScope:f.app.accountScope,complete:true,existingStores:0};
  let approvals=0;
  f.providers.authorizePublication=async()=>{approvals++;return true};
  for(const [source,code] of [
    [undefined,"ACCOUNT_STORES_UNVERIFIED"],
    [{...base,scope:"task"},"ACCOUNT_STORES_UNVERIFIED"],
    [{...base,complete:false},"ACCOUNT_STORES_UNVERIFIED"],
    [{...base,accountScope:"sha256:"+"b".repeat(64)},"ACCOUNT_STORES_UNVERIFIED"],
    [{...base,existingStores:null},"ACCOUNT_STORES_UNVERIFIED"],
    [{...base,existingStores:1},"EXISTING_STORE"],
    [{...base,existingStores:2},"CHOOSE_ORIGINAL_STORE"],
  ]){
    f.app.storeInventory=source;
    for(const request of [{storeName:shop},{storeName:shop,workbook}]){
      assert.deepEqual(await f.open().openStore(request),{status:"blocked",code});
    }
    assert.equal((await f.open().prepare(shop)).code,code);
    assert.equal(f.custody.length,0);
    assert.equal(f.publications.length,0);
    assert.equal(approvals,0);
    assert.equal(existsSync(join(f.providers.privateDir,"opening")),false);
  }
  assert.equal((await f.open().openStore({storeName:shop,storeInventory:base})).code,"INVALID_OPENING_REQUEST");
});

test("a newly detected existing store during consent holds the original request before dispatch",async()=>{
  const f=await fixture();
  const base={scope:"account",accountScope:f.app.accountScope,complete:true,existingStores:0};
  f.app.storeInventory={...base};
  f.providers.authorizePublication=async()=>{
    f.app.storeInventory={...base,existingStores:1};
    return true;
  };
  const result=await f.open().openStore({storeName:shop});
  assert.deepEqual(result,{status:"blocked",code:"EXISTING_STORE"});
  assert.equal(f.publications.length,0);
  assert.equal(existsSync(join(f.providers.privateDir,"opening","submitted.json")),false);
});

test("pre-allocation lookup only reads the trusted account source, never the model or a task list",async()=>{
  const accountScope="sha256:"+"a".repeat(64);
  const storeInventory={scope:"account",complete:true,accountScope,existingStores:0};
  const check=async info=>createOpeningHost({verifiedAccountStores:async()=>info}).checkAccount();
  assert.deepEqual(await check({accountScope,storeInventory}),{status:"no_existing_store"});
  for(const bad of [null,{}, {accountScope,storeInventory:{...storeInventory,scope:"task"}},
     {accountScope,storeInventory:{...storeInventory,complete:false}}, {storeInventory:{...storeInventory,accountScope:undefined}}])
    assert.deepEqual(await check(bad),{status:"blocked",code:"ACCOUNT_STORES_UNVERIFIED"});
  assert.equal((await check({accountScope,storeInventory:{...storeInventory,existingStores:1}})).code,"EXISTING_STORE");
  assert.equal((await check({accountScope,storeInventory:{...storeInventory,existingStores:2}})).code,"CHOOSE_ORIGINAL_STORE");
  const noAccess=createOpeningHost({verifiedAccountStores:async()=>{throw Error("private account");}});
  assert.deepEqual(await noAccess.checkAccount(),{status:"blocked",code:"ACCOUNT_STORES_UNVERIFIED"});
  assert.equal((await noAccess.checkAccount({accountScope,storeInventory})).code,"INVALID_OPENING_REQUEST");
  assert.equal((await createOpeningHost({}).checkAccount()).code,"ACCOUNT_STORES_UNVERIFIED");
});
test("an unavailable account list prevents a new submission but does not trap a local workbook",async()=>{
 const f=await fixture(),workbook=exampleWorkbook(f);
 f.providers.presentOwnerAuthorization=async()=>false;
 f.providers.authorizePublication=async()=>false;
 assert.equal((await f.open().openStore({storeName:shop,workbook})).code,"PUBLICATION_NOT_AUTHORIZED");
 f.app.storeInventory=undefined;
 assert.equal((await f.open().openStore({storeName:shop,workbook})).code,"ACCOUNT_STORES_UNVERIFIED");
 assert.deepEqual(await f.open().cancelFirstWorkbook(),{status:"cancelled",uploaded:false,deployment_submitted:false});
 assert.deepEqual(f.publications,[]);
});

test("catalog evidence can hold but cannot substitute for full account discovery", async () => {
  const f=await fixture(), accountScope=f.app.accountScope;
  const catalog={accountScope,account:{email_verified:true,merchant_id:"mkt_fixture"},catalog_store_state:"no_catalog_record"};
  const inventory={scope:"account",accountScope,complete:true,existingStores:0,catalog};
  const check=async changes=>createOpeningHost({verifiedAccountStores:async()=>({
    accountScope,storeInventory:{...inventory,...changes},
  })}).checkAccount();
  assert.equal((await check({})).status,"no_existing_store");
  assert.equal((await check({complete:false})).code,"ACCOUNT_STORES_UNVERIFIED");
  assert.equal((await check({catalog:{...catalog,accountScope:"other"}})).code,"ACCOUNT_STORES_UNVERIFIED");
  for (const [state,code] of [
    ["unverified","ACCOUNT_STORES_UNVERIFIED"], ["multiple","CHOOSE_ORIGINAL_STORE"],
    ["pending","CHECK_ORIGINAL_OPENING"], ["intent_only","CHECK_ORIGINAL_OPENING"],
    ["history","ORIGINAL_STORE_HISTORY"], ["recoverable","EXISTING_STORE"],
  ]) {
    f.app.storeInventory={...inventory,catalog:{...catalog,catalog_store_state:state}};
    assert.deepEqual(await check(f.app.storeInventory),{status:"blocked",code});
    assert.deepEqual(await f.open().openStore({storeName:shop}),{status:"blocked",code});
    assert.equal(f.custody.length,0);
    assert.equal(f.publications.length,0);
  }
});
test("a second catalog account, history or missing evidence during consent cannot trigger deployment",async()=>{
  for(const change of ["account","history","lost"]){
    const f=await fixture(),accountScope=f.app.accountScope;
    const catalog={accountScope,account:{email_verified:true,merchant_id:"mkt_original"},catalog_store_state:"no_catalog_record"};
    f.app.storeInventory={scope:"account",accountScope,complete:true,existingStores:0,catalog};
    f.providers.authorizePublication=async()=>{
      if(change==="account")catalog.account.merchant_id="mkt_replacement";
      if(change==="history")catalog.catalog_store_state="history";
      if(change==="lost")delete f.app.storeInventory.catalog;
      return true;
    };
    const result=await f.open().openStore({storeName:shop});
    assert.equal(result.code,change==="history"?"ORIGINAL_STORE_HISTORY":"ACCOUNT_STORES_UNVERIFIED");
    assert.equal(f.publications.length,0);
    assert.equal(existsSync(join(f.privateDir,"opening","submitted.json")),false);
    assert.doesNotMatch(readFileSync(join(f.privateDir,"opening","prepared.json"),"utf8"),/mkt_original|mkt_replacement/);
  }
});

function beforeReservation(f) {
  const {accountScope} = f.app;
  const catalog = {accountScope, account:{email_verified:true,merchant_id:"mkt_previous"},
    catalog_store_state:"no_catalog_record"};
  const storeInventory = {scope:"account",complete:true,accountScope,existingStores:0,catalog};
  f.providers.verifiedAccountStores = async () => ({accountScope,storeInventory});
  f.providers.presentOwnerAuthorization = async () => false;
  f.app.storeInventory = structuredClone(storeInventory);
  return storeInventory;
}

test("preflight discovers the original store before opening the workbook or requesting an app", async () => {
  const f = await fixture(), inventory = beforeReservation(f);
  let requested = 0;
  f.providers.verifiedApplication = () => { requested++; throw Error("not reserved"); };
  const host = f.open(), workbook = exampleWorkbook(f);
  inventory.existingStores = 1;
  assert.equal((await host.preflightStore({storeName:shop,workbook:workbook+".missing"})).code,"EXISTING_STORE");
  inventory.existingStores = 0;
  assert.equal((await host.preflightStore({storeName:shop,workbook:workbook+".missing"})).status,"invalid");
  assert.equal((await host.preflightStore({storeName:shop,workbook,storeInventory:inventory})).code,"INVALID_OPENING_REQUEST");
  const ready = await host.preflightStore({storeName:shop,workbook});
  assert.deepEqual(JSON.parse(JSON.stringify(ready)),{status:"ready_for_reservation",uploaded:false});
  assert.equal(typeof ready.openReservedStore,"function");
  assert.equal(requested,0);
  assert.equal(existsSync(join(f.privateDir,"opening-session.sqlite")),false);
  assert.equal(existsSync(join(f.providers.desktopDir,"first-excel.enc")),false);
  assert.equal(f.custody.length,0);
  assert.equal(f.publications.length,0);
});

test("a reservation must be for the account and catalog checked before allocation", async () => {
  for(const change of ["platform","catalog","dropped","history","new_original","application","later"]){
    const f = await fixture(), inventory = beforeReservation(f);
    const ready = await f.open().preflightStore({storeName:shop,workbook:exampleWorkbook(f)});
    assert.equal(ready.status,"ready_for_reservation");
    const next = "sha256:"+"f".repeat(64);
    if(change==="platform"){
      f.providers.verifiedAccountStores=async()=>({accountScope:next,
        storeInventory:{...inventory,accountScope:next,catalog:{...inventory.catalog,accountScope:next}}});
    }
    if(change==="catalog") inventory.catalog.account.merchant_id="mkt_different";
    if(change==="dropped") delete inventory.catalog;
    if(change==="history") inventory.catalog.catalog_store_state="history";
    if(change==="new_original") inventory.existingStores=1;
    if(change==="application") f.app.storeInventory.catalog.account.merchant_id="mkt_other";
    if(change==="later"){
      const read=f.providers.verifiedApplication;
      let calls=0;
      f.providers.verifiedApplication=async()=>{
        if(++calls===3)delete f.app.storeInventory.catalog;
        return read();
      };
    }
    const result=await ready.openReservedStore();
    assert.equal(result.code,change==="history"?"ORIGINAL_STORE_HISTORY":
      change==="new_original"?"EXISTING_STORE":"ACCOUNT_STORES_UNVERIFIED",change);
    assert.equal(f.custody.length,0);
    assert.equal(f.publications.length,0);
    assert.equal(existsSync(join(f.privateDir,"opening")),false);
  }
});

test("preflight pins the original bytes and one attempt across application allocation",async()=>{
  const f=await fixture();
  beforeReservation(f);
  const workbook=exampleWorkbook(f);
  const input={storeName:shop,workbook};
  const ready=await f.open().preflightStore(input);
  input.workbook=join(f.privateDir,"different.xlsx");
  const first=readFileSync(workbook);
  writeFileSync(input.workbook, first);
  writeFileSync(workbook, singleSheetXlsx("商品",
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>替代表</t></is></c><c r="B2"><v>8</v></c></row></sheetData></worksheet>'));
  assert.equal((await ready.openReservedStore(input)).code,"INVALID_OPENING_REQUEST");
  assert.equal((await ready.openReservedStore()).code,"FILE_CHANGED");
  assert.equal((await ready.openReservedStore()).code,"CHECK_ORIGINAL_OPENING");
  assert.equal(existsSync(join(f.providers.desktopDir,"first-excel.enc")),false);
  assert.equal(f.custody.length,0);
  assert.equal(f.publications.length,0);
});

test("a store-only reservation needs owner consent, is one-shot and must not overwrite a prior attempt", async()=>{
  const f=await fixture();
  beforeReservation(f);
  f.providers.authorizePublication=async()=>false;
  const ready=await f.open().preflightStore({storeName:shop});
  const first=ready.openReservedStore();
  assert.equal((await ready.openReservedStore()).code,"CHECK_ORIGINAL_OPENING");
  assert.equal((await first).code,"PUBLICATION_NOT_AUTHORIZED");
  const again=await f.open().preflightStore({storeName:shop});
  assert.equal((await again.openReservedStore()).code,"CHECK_ORIGINAL_OPENING");
  assert.equal(f.custody.length,1);
  assert.equal(f.publications.length,0);
  assert.doesNotMatch(readFileSync(join(f.privateDir,"opening","prepared.json"),"utf8"), /mkt_previous|openReservedStore/);
});
test("an expired preflight cannot start preparation or fetch application details", async (t) => {
  const f = await fixture();
  beforeReservation(f);
  let reads = 0;
  f.providers.verifiedApplication = () => { reads++; throw Error("unexpected"); };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const ready = await f.open().preflightStore({ storeName: shop });
  t.mock.timers.tick(30 * 60 * 1000);
  assert.equal((await ready.openReservedStore()).code, "OPENING_EXPIRED");
  assert.equal(reads, 0);
  assert.equal(f.custody.length, 0);
});

// Rebuild the synthetic release manifest to distinguish an authentic but
// incompatible package from a corrupted download.
function reissueFixture(f, change) {
  const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
  const json = file => JSON.parse(readFileSync(file, "utf8"));
  const pkg = join(f.source, "package.json");
  const meta = json(pkg);
  const file = join(f.source, "build-manifest.json");
  const manifest = json(file);
  change(meta, manifest);
  writeFileSync(pkg, JSON.stringify(meta));
  const entries = manifest.files.map(item => {
    const bytes = readFileSync(join(f.source, item.path));
    item.size = bytes.length;
    item.sha256 = digest(bytes);
    return item.path + "\0" + item.sha256;
  });
  manifest.artifact_sha256 = digest(entries.sort().join("\n"));
  writeFileSync(file, JSON.stringify(manifest));
  f.release.artifactSha256 = manifest.artifact_sha256;
}

test("an empty required file is not evidence of an opening capability", async () => {
  const f = await fixture();
  beforeReservation(f);
  writeFileSync(join(f.source, "app/cloud/merchant-excel.js"), "");
  reissueFixture(f, () => {});
  const result = await f.open().preflightStore({ storeName: shop });
  assert.deepEqual(result, { status: "blocked", code: "OPENING_RELEASE_UNSUPPORTED" });
  assert.equal(f.custody.length + f.publications.length, 0);
  assert.equal(existsSync(join(f.privateDir, "opening")), false);
});

test("a verified old release or a partial opening build cannot reserve an app or leave an empty journal", async () => {
  for (const alter of [
    pkg => delete pkg.kiwiStoreOpeningProtocol,
    pkg => { pkg.kiwiStoreOpeningProtocol = "unsupported"; },
    pkg => { pkg.kiwiDeviceAuthorityProtocol = "kiwi.owner-device-decision.v1"; },
    pkg => { pkg.kiwiManagedUpgradeProtocol = "kiwi-managed-upgrade/1"; pkg.kiwiManagedUpgradeStorageEpoch = 1; },
    pkg => { pkg.kiwiManagedUpgradeStorageEpoch = 1; },
    (_, manifest) => { manifest.files = manifest.files.filter(item => item.path !== "scripts/merchant-opening-package.mjs"); },
    (_, manifest) => { manifest.files = manifest.files.filter(item => item.path !== "app/cloud/store-opening.js"); },
    (_, manifest) => { manifest.files = manifest.files.filter(item => item.path !== "app/cloud/merchant-excel.js"); },
  ]) {
    const f = await fixture();
    beforeReservation(f);
    reissueFixture(f, alter);
    let attempts = 0;
    const lookup = f.providers.verifiedApplication;
    f.providers.verifiedApplication = () => { attempts++; return lookup(); };
    const input = { storeName: shop, workbook: exampleWorkbook(f) };
    const blocked = { status: "blocked", code: "OPENING_RELEASE_UNSUPPORTED" };
    assert.deepEqual(await f.open().preflightStore(input), blocked);
    assert.equal(attempts, 0);
    assert.deepEqual(await f.open().prepare(shop), blocked);
    assert.deepEqual(await f.open().prepare(shop), blocked);
    assert.equal(existsSync(join(f.privateDir, "opening")), false);
    assert.equal(existsSync(join(f.providers.desktopDir, "first-excel.enc")), false);
    assert.equal(f.custody.length, 0);
    assert.equal(f.publications.length, 0);
  }
});

test("a different valid program with the same version is rejected after reservation", async () => {
  const f = await fixture();
  beforeReservation(f);
  const check = await f.open().preflightStore({storeName: shop, workbook: exampleWorkbook(f)});
  assert.equal(check.status, "ready_for_reservation");
  const version = f.release.version;
  reissueFixture(f, pkg => { pkg.description = "different release"; });
  assert.equal(f.release.version, version);
  assert.deepEqual(await check.openReservedStore(), {status:"blocked",code:"OPENING_RELEASE_CHANGED"});
  assert.equal(existsSync(join(f.privateDir,"opening")),false);
  assert.equal(existsSync(join(f.providers.desktopDir,"first-excel.enc")),false);
  assert.equal(f.custody.length,0);
  assert.equal(f.publications.length,0);
});

test("an unavailable release still permits checking the account and correcting the worksheet", async () => {
  const f = await fixture();
  beforeReservation(f);
  delete f.providers.verifiedRelease;
  const host = f.open();
  assert.deepEqual(await host.checkAccount(), {status:"no_existing_store"});
  assert.equal((await host.preflightStore({storeName:shop,workbook:join(f.privateDir,"missing.xlsx")})).status,"invalid");
  assert.deepEqual(await host.preflightStore({storeName:shop}), {status:"blocked",code:"RELEASE_NOT_VERIFIED"});
  assert.equal(existsSync(join(f.privateDir,"opening")),false);
});

test("only the confirmed original opening can continue while Catalog reports pending", async () => {
  const f = await fixture();
  const { accountScope } = f.app;
  const digest = data => "sha256:" + createHash("sha256").update(data).digest("hex");
  const workbook = exampleWorkbook(f);
  const confirmedOpening = {
    opening_id: "opn_" + "x".repeat(32), merchant_id: "mkt_original", status: "awaiting_deployment",
    intent_digest: digest("consent"), consent_expires_at: Math.floor(Date.now() / 1000) + 300,
    profile: { name: shop }, batch: { digest: digest(readFileSync(workbook)), rows: 1 },
  };
  const catalog = {
    accountScope, account: { email_verified: true, merchant_id: confirmedOpening.merchant_id },
    catalog_store_state: "pending", opening_ref: digest(JSON.stringify([
      "kiwi.opening-resume.v1", confirmedOpening.merchant_id, confirmedOpening.opening_id, confirmedOpening.intent_digest,
    ])),
  };
  f.app.storeInventory = { scope: "account", accountScope, complete: true, existingStores: 0, catalog };
  f.providers.verifiedAccountStores = async () => f.app;
  const preflight = () => f.open().preflightStore({ storeName: shop, workbook });
  for (const change of [{ opening_id: "opn_" + "y".repeat(32) }, { merchant_id: "mkt_other" },
    { status: "issued" }, { intent_digest: digest("other") }, { consent_expires_at: 0 },
    { batch: { digest: digest("other"), rows: 1 } }, { batch: { ...confirmedOpening.batch, rows: 2 } },
    { profile: { name: "其他店" } }]) {
    f.app.confirmedOpening = { ...confirmedOpening, ...change };
    assert.equal((await preflight()).code, "CHECK_ORIGINAL_OPENING");
  }
  f.app.confirmedOpening = confirmedOpening;
  assert.equal((await preflight()).status, "ready_for_reservation");
  assert.equal((await f.open().prepare("其他店")).code, "CHECK_ORIGINAL_OPENING");
  assert.equal((await f.open().prepare(shop)).status, "prepared");
  f.providers.authorizePublication = async () => {
    delete catalog.opening_ref;
    return true;
  };
  assert.equal((await f.open().submitOnce()).code, "CHECK_ORIGINAL_OPENING");
  assert.equal(f.publications.length, 0);
  assert.doesNotMatch(readFileSync(join(f.privateDir, "opening", "prepared.json"), "utf8"), /opn_|mkt_original/);
});

async function catalogReviewFixture() {
  const f = await fixture();
  const { namedWorkbook } = await import("../../../../scripts/fixtures/worksheet-selection.mjs");
  const workbook = join(f.privateDir, "指定工作簿.xlsx");
  writeFileSync(workbook, namedWorkbook("可上架",
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名</t></is></c>' +
    '<c r="B1" t="inlineStr"><is><t>单价</t></is></c></row><row r="4">' +
    '<c r="A4" t="inlineStr"><is><t>测试工具</t></is></c><c r="B4"><v>21</v></c></row></sheetData></worksheet>'));
  const hash = v => "sha256:" + createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const accountScope = f.app.accountScope, merchantId = "mkt_test_original";
  const catalog = { accountScope, account: { merchant_id:merchantId, email_verified:true },
    catalog_store_state:"no_catalog_record" };
  const inventory = { accountScope, scope:"account", complete:true, existingStores:0, catalog };
  const stats = { created:0, reviews:0, reservations:0 };
  const controls = {};
  f.providers.verifiedAccountStores = async () => ({ accountScope, storeInventory: inventory });
  f.app.storeInventory = inventory;
  let view;
  const settings = {
    origin:"https://catalog.example", accountScope, merchantId, requestId:"local-session-request-0001",
    async ownerFetch(url, options) {
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      const base = settings.origin + "/v1/accounts/store-openings";
      if (options.method === "POST") {
        assert.equal(url, base);
        assert.doesNotMatch(options.body, /可上架|私有采购|指定工作簿|测试工具|local-session|\.xlsx/);
        const { profile, batch, request_id } = JSON.parse(options.body);
        assert.equal(++stats.created, 1);
        view = {
          status:"awaiting_consent", opening_id:"opn_" + "j".repeat(32), merchant_id:merchantId,
          profile, batch:batch ?? null, actions:["runtime:bind","card:publish","heartbeat"],
          intent_digest:hash([profile,batch]), request_ref:hash(["kiwi.opening-request.v1",merchantId,request_id]),
        };
        catalog.catalog_store_state = "pending";
        if (controls.loseCreate) throw Error("response lost");
      } else {
        assert.equal(options.method,"GET");
        assert.ok(url === base + "/current" || url === base + "/" + view.opening_id);
      }
      return Response.json(view);
    },
    async presentReview(url) {
      assert.equal(url, settings.origin + "/portal/openings/" + view.opening_id);
      stats.reviews++;
      if (controls.pretend) return true;
      view.status = controls.cancel ? "canceled" : "awaiting_deployment";
      view.consent_expires_at = Math.floor(Date.now()/1000) + 300;
      catalog.opening_ref = hash(["kiwi.opening-resume.v1", merchantId, view.opening_id, view.intent_digest]);
      if (controls.changeFile) writeFileSync(workbook,"changed");
      if (controls.loseConfirm) throw Error("confirmation response lost");
      if (controls.swapOwner) catalog.account.merchant_id = "mkt_replacement";
    },
  };
  f.providers.catalogOpening = settings;
  f.providers.reserveOriginalApplication = async ({ openingRef }) => {
    stats.reservations++;
    assert.equal(openingRef, catalog.opening_ref);
    f.app.openingRef = controls.otherApp ? hash("another request") : openingRef;
    return controls.otherApp === true;
  };
  f.providers.presentOwnerAuthorization = async () => false;
  const input = { storeName:shop, workbook, worksheet:"可上架" };
  return { f, stats, settings, catalog, controls, input, read:()=>view };
}

test("lost Catalog create and consent responses resume only the original visible worksheet", async () => {
  const { f, stats, settings, controls, input, read } = await catalogReviewFixture();
  controls.loseCreate = true;
  assert.equal((await f.open().openCatalogStore(input)).code, "CHECK_ORIGINAL_OPENING");
  assert.equal(read().batch.visible_sheet, 2);
  assert.equal(read().batch.rows, 1);
  controls.loseCreate = false;
  // Same file and same row count, but a different visible tab.
  assert.equal((await f.open().openCatalogStore({...input, worksheet:"私有采购"})).code, "CHECK_ORIGINAL_OPENING");
  const key = settings.requestId;
  settings.requestId = "other-session-request-0001";
  assert.equal((await f.open().openCatalogStore(input)).code, "CHECK_ORIGINAL_OPENING");
  settings.requestId = key;
  assert.deepEqual(stats,{created:1,reviews:0,reservations:0});
  controls.loseConfirm = true;
  assert.equal((await f.open().openCatalogStore(input)).code,"CHECK_ORIGINAL_OPENING");
  controls.loseConfirm = false;
  assert.equal((await f.open().openCatalogStore(input)).code,"CHECK_ORIGINAL_OPENING");
  assert.deepEqual(stats,{created:1,reviews:1,reservations:1});
  assert.equal(f.publications.length, 0);
});

test("no owner decision, mismatched original reservation, withdrawal and file replacement all stop opening", async () => {
  for (const [flag, code] of [["pretend","CHECK_ORIGINAL_OPENING"], ["cancel","OPENING_CANCELED"],
    ["changeFile","CHECK_FILE"], ["swapOwner","CHECK_ORIGINAL_OPENING"], ["otherApp","CHECK_ORIGINAL_OPENING"]]) {
    const {f, stats, controls, input} = await catalogReviewFixture();
    controls[flag] = true;
    const result = await f.open().openCatalogStore(input);
    assert.equal(result.code,code,flag);
    assert.deepEqual(stats,{created:1,reviews:1,reservations:flag === "otherApp" ? 1 : 0});
    assert.deepEqual(f.publications,[]);
    assert.equal(f.custody.length,0);
    assert.doesNotMatch(JSON.stringify(result),/opn_|mkt_|https:|可上架|xlsx|sha256/);
  }
});

for (const [change, code] of [
  ["existing", "EXISTING_STORE"], ["incomplete", "ACCOUNT_STORES_UNVERIFIED"],
  ["account", "ACCOUNT_STORES_UNVERIFIED"], ["file", "CHECK_FILE"],
]) {
  test("Catalog rechecks before creating the intent after release verification: " + change, async () => {
    const { f, stats, input } = await catalogReviewFixture();
    const lookup = f.providers.verifiedAccountStores;
    let changed = false;
    f.providers.verifiedAccountStores = async () => {
      const snapshot = structuredClone(await lookup());
      if (changed && change === "existing") snapshot.storeInventory.existingStores = 1;
      if (changed && change === "incomplete") snapshot.storeInventory.complete = false;
      if (changed && change === "account") snapshot.accountScope = "sha256:" + "7".repeat(64);
      return snapshot;
    };
    const verify = f.providers.verifiedRelease;
    f.providers.verifiedRelease = async () => {
      const release = await verify();
      changed = true;
      if (change === "file") writeFileSync(input.workbook, "replaced before consent");
      return release;
    };
    const result = await f.open().openCatalogStore(input);
    assert.deepEqual(stats, { created: 0, reviews: 0, reservations: 0 });
    assert.deepEqual(result, { status: "blocked", code });
    assert.equal(f.publications.length + f.custody.length, 0);
  });
}

for (const change of ["file", "canceled", "expired"]) {
  test("Catalog rechecks before reserving after the final owner lookup: " + change, async () => {
    const { f, stats, input, settings, read } = await catalogReviewFixture();
    const ownerFetch = settings.ownerFetch;
    let reads = 0;
    settings.ownerFetch = async (url, options) => {
      if (options.method === "GET" && stats.reviews && ++reads === 3) {
        if (change === "file") writeFileSync(input.workbook, "replaced after consent");
        if (change === "canceled") read().status = "canceled";
        if (change === "expired") read().consent_expires_at = Math.floor(Date.now()/1000) - 1;
      }
      return ownerFetch(url, options);
    };
    const result = await f.open().openCatalogStore(input);
    assert.equal(reads, 3);
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 0 });
    assert.deepEqual(result, { status: "blocked", code: change === "file" ? "CHECK_FILE" : "CHECK_ORIGINAL_OPENING" });
    assert.equal(f.publications.length + f.custody.length, 0);
  });
}

test("only the private host accepts a scoped Catalog operation and serializes the same conversation", async () => {
  const {f, stats, input} = await catalogReviewFixture();
  const host = f.open();
  assert.deepEqual(await host.checkAccount(), {status:"no_existing_store"});
  const check = await host.preflightStore(input);
  assert.deepEqual(check, {status:"ready_for_review",uploaded:false});
  assert.equal(check.openReservedStore,undefined);
  assert.equal((await host.preflightStore(input, true)).code,"INVALID_OPENING_REQUEST");
  assert.equal((await host.openCatalogStore({...input, requestId:"other"})).code,"INVALID_OPENING_REQUEST");
  assert.equal((await host.openCatalogStore({storeName:shop,workbook:input.workbook})).code,"WORKSHEET_REQUIRED");
  assert.deepEqual(stats,{created:0,reviews:0,reservations:0});
  const first = host.openCatalogStore(input);
  assert.deepEqual(await host.openCatalogStore(input),{status:"opening_in_progress"});
  assert.equal((await first).code,"CHECK_ORIGINAL_OPENING");
  assert.deepEqual(stats,{created:1,reviews:1,reservations:1});
});

async function reservationFixture() {
  const sample = await catalogReviewFixture();
  const { f, catalog, stats } = sample;
  const { accountScope, appId, origin } = f.app;
  const platform = { row: undefined };
  const provider = {
    currentAccount: async () => accountScope,
    lookupCatalog: async () => catalog,
    originalApplication: async () => f.app.openingRef ? { ...f.app, canManage: true } : null,
    readPage: async () => ({
      scope: "account", accountScope, snapshot: "one", next: null,
      total: platform.row ? 1 : 0, items: platform.row ? [platform.row] : [],
    }),
  };
  Object.assign(f.providers, createPlatformInventory(provider));
  f.providers.reserveOriginalApplication = async ({ openingRef }) => {
    stats.reservations++;
    assert.equal(openingRef, catalog.opening_ref);
    platform.row = { accountScope, appId, origin, openingRef, kind: "reserved", canManage: true };
    f.app.openingRef = openingRef;
    return true;
  };
  f.providers.authorizePublication = async () => false;
  return { ...sample, platform, provider };
}

for (const phase of ["before", "during"]) {
  test("shared WorkBuddy directory stops opening " + phase + " publication review", async () => {
    const { f, input } = await reservationFixture();
    const conflict = () => writeFileSync(join(f.workspace, ".wbapp_second.genie"),
      "appId: wbapp_second\nlocalDir: ./publish\n");
    let reviews = 0;
    if (phase === "before") conflict();
    f.providers.authorizePublication = async () => { reviews++; conflict(); return true; };
    const result = await f.open().openCatalogStore(input);
    assert.equal(f.publications.length, 0);
    assert.equal(existsSync(join(f.privateDir, "opening", "submitted.json")), false);
    assert.equal(f.custody.length, phase === "before" ? 0 : 1);
    assert.equal(reviews, phase === "before" ? 0 : 1);
    assert.deepEqual(result, { status: "blocked", code: "TARGET_DIRECTORY_CONFLICT" });
  });
}

async function loseReservationReply() {
  const sample = await reservationFixture();
  const { f, input, stats } = sample;
  const reserve = f.providers.reserveOriginalApplication;
  f.providers.reserveOriginalApplication = async request => {
    await reserve(request);
    throw Error("provider lost reply after allocation");
  };
  assert.deepEqual(await f.open().openCatalogStore(input), { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
  assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  assert.equal(f.custody.length, 0);
  assert.equal(existsSync(join(f.privateDir, "opening")), false);
  return sample;
}

test("the first verified placeholder remains pinned even without a lost reservation reply", async () => {
  const { f, input, stats, platform } = await reservationFixture();
  const verify = f.providers.verifiedRelease;
  f.providers.verifiedRelease = async () => {
    if (platform.row) platform.row.origin = f.app.origin = "https://switched.app.workbuddy.host";
    return verify();
  };
  const result = await f.open().openCatalogStore(input);
  assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  assert.equal(f.custody.length + f.publications.length, 0);
  assert.deepEqual(result, { status: "blocked", code: "CHECK_ORIGINAL_OPENING" });
});

for (const callback of [true, false]) {
  test("lost reservation reply resumes the verified placeholder without a second reservation, allocator " + callback, async () => {
    const { f, input, stats, provider } = await loseReservationReply();
    if (!callback) delete f.providers.reserveOriginalApplication;
    Object.assign(f.providers, createPlatformInventory(provider));
    const result = await f.open().openCatalogStore(input);
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
    assert.deepEqual(result, { status: "blocked", code: "PUBLICATION_NOT_AUTHORIZED" });
    assert.equal(f.custody.length, 1);
    assert.equal(f.publications.length, 0);
  });
}

for (const change of ["missing", "switched", "unmanaged", "withdrawn"]) {
  test("lost reservation reply stops if original allocation changes before preparation: " + change, async () => {
    const { f, input, stats, platform, read } = await loseReservationReply();
    const verify = f.providers.verifiedRelease;
    f.providers.verifiedRelease = async () => {
      if (change === "missing") platform.row = undefined;
      if (change === "switched") platform.row.appId = f.app.appId = "another_app";
      if (change === "unmanaged") platform.row.canManage = false;
      if (change === "withdrawn") read().status = "canceled";
      return verify();
    };
    const result = await f.open().openCatalogStore(input);
    assert.equal(result.status, "blocked");
    assert.doesNotMatch(JSON.stringify(result), /opn_|sha256|wbapp_|https:|another_app|xlsx/);
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
    assert.equal(f.custody.length + f.publications.length, 0);
    assert.equal(existsSync(join(f.privateDir, "opening")), false);
  });
}

for (const evidence of ["allocated", "unknown"]) {
  test("lost reservation reply cannot be retried using an empty list with " + evidence + " original status", async () => {
    const { f, input, stats, provider, platform } = await loseReservationReply();
    platform.row = undefined;
    if (evidence === "unknown") provider.originalApplication = async () => undefined;
    Object.assign(f.providers, createPlatformInventory(provider));
    assert.deepEqual(await f.open().openCatalogStore(input), { status: "blocked", code: "ACCOUNT_STORES_UNVERIFIED" });
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
    assert.equal(f.custody.length + f.publications.length, 0);
  });
}

test("lost reservation reply rejects a different verified application at preparation", async () => {
  const { f, input, stats } = await loseReservationReply();
  const verify = f.providers.verifiedApplication;
  f.providers.verifiedApplication = async () => ({
    ...await verify(), origin: "https://switched.app.workbuddy.host",
  });
  const result = await f.open().openCatalogStore(input);
  assert.equal(result.status, "blocked");
  assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  assert.equal(f.custody.length + f.publications.length, 0);
});

async function interruptedCustody(withBatch = true) {
  const sample = await reservationFixture();
  const { f, stats } = sample;
  if (!withBatch) sample.input = { storeName: sample.input.storeName };
  const vault = { writes: 0, reads: 0, authorizations: 0 };
  f.providers.storeCredential = async (target, bytes, metadata) => {
    vault.writes++;
    vault.buffer = bytes;
    vault.target = target;
    vault.receipt = { status: "stored", preparationRef: metadata?.preparationRef };
    throw Error("isolated vault reply lost");
  };
  f.providers.readCredentialReceipt = async (...args) => {
    vault.reads++;
    assert.deepEqual(args, []);
    return vault.receipt;
  };
  f.providers.authorizePublication = async () => {
    vault.authorizations++;
    return false;
  };
  const first = await f.open().openCatalogStore(sample.input);
  assert.equal(first.status, "blocked");
  assert.equal(vault.writes, 1);
  assert.ok(vault.buffer.every(n => n === 0));
  assert.equal(vault.authorizations, 0);
  assert.equal(f.publications.length, 0);
  assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  const dir = join(f.privateDir, "opening");
  const pending = join(dir, "custody-pending.json"), prepared = join(dir, "prepared.json");
  assert.equal(existsSync(prepared), false);
  assert.equal(existsSync(pending), true);
  assert.match(vault.receipt.preparationRef, /^sha256:[a-f0-9]{64}$/);
  const bytes = readFileSync(pending, "utf8");
  assert.doesNotMatch(bytes, /password|bootstrap|sharecode|opn_|mkt_|\.xlsx|可上架|请求凭据/);
  assert.ok(!bytes.includes(vault.receipt.preparationRef));
  delete f.providers.reserveOriginalApplication;
  return { ...sample, vault, dir, pending, prepared, bytes };
}

test("vault reply lost: verify the original receipt before asking for platform approval", async () => {
  for (const batch of [true, false]) {
    const { f, input, stats, vault, pending, prepared, bytes } = await interruptedCustody(batch);
    const result = await f.open().openCatalogStore(input);
    assert.deepEqual(result, { status: "blocked", code: "PUBLICATION_NOT_AUTHORIZED" });
    assert.equal(existsSync(pending), false);
    assert.equal(readFileSync(prepared, "utf8"), bytes);
    assert.equal(vault.reads, 1);
    assert.equal(vault.authorizations, 1);
    assert.equal(vault.writes, 1);
    assert.equal(f.publications.length, 0);
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  }
});

test("vault reply lost: unavailable, mismatched or stale proof never grants publication", async () => {
  const { f, vault, input, pending, prepared, bytes, stats } = await interruptedCustody();
  const match = vault.receipt;
  for (const reply of [true, null, {}, { ...match, status: "removed" },
      { ...match, preparationRef: "sha256:" + "2".repeat(64) }, { ...match, other: true }]) {
    vault.receipt = reply;
    assert.deepEqual(await f.open().openCatalogStore(input), { status: "blocked", code: "OWNER_CUSTODY_REQUIRED" });
  }
  f.providers.readCredentialReceipt = async () => { throw Error("private vault unavailable"); };
  assert.deepEqual(await f.open().openCatalogStore(input), { status: "blocked", code: "OWNER_CUSTODY_REQUIRED" });
  delete f.providers.readCredentialReceipt;
  assert.equal((await f.open().openCatalogStore(input)).status, "blocked");
  assert.equal((await f.open().submitOnce()).status, "blocked");
  assert.equal(existsSync(prepared), false);
  assert.equal(readFileSync(pending, "utf8"), bytes);
  assert.equal(vault.authorizations + f.publications.length, 0);
  assert.equal(vault.writes, 1);
  assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
});

for (const change of ["withdrawal", "journal", "file", "program", "workspace", "claim", "other-host"]) {
  test("vault reply lost: hold a concurrent change to " + change, async () => {
    const { f, input, read, vault, pending, prepared, bytes, dir } = await interruptedCustody();
    f.providers.readCredentialReceipt = async () => {
      if (change === "withdrawal") read().status = "canceled";
      if (change === "journal") writeFileSync(pending, bytes + " ");
      if (change === "file") writeFileSync(input.workbook, "changed");
      if (change === "program") writeFileSync(join(dir,"deployment","index.js"), "changed");
      if (change === "workspace") writeFileSync(join(f.target, "index.js"), "changed");
      if (change === "claim") writeFileSync(join(dir, "submitted.json"), "{}");
      if (change === "other-host") writeFileSync(prepared, "do not overwrite");
      return vault.receipt;
    };
    const result = await f.open().openCatalogStore(input);
    assert.equal(result.status, "blocked");
    assert.equal(vault.authorizations + f.publications.length, 0);
    assert.equal(vault.writes, 1);
    if (change === "other-host") assert.equal(readFileSync(prepared, "utf8"), "do not overwrite");
    else assert.equal(existsSync(prepared), false);
    assert.equal(existsSync(pending), true);
  });
}

test("vault reply lost: a renamed pending file is not an independent receipt", async () => {
  const { f, input, vault, pending, prepared } = await interruptedCustody();
  renameSync(pending, prepared);
  vault.receipt = null;
  const result = await f.open().openCatalogStore(input);
  assert.equal(vault.authorizations + f.publications.length, 0);
  assert.equal(vault.writes, 1);
  assert.deepEqual(result, { status: "blocked", code: "OWNER_CUSTODY_REQUIRED" });
});

test("vault reply lost: a later retry still requires the original vault record", async () => {
  const { f, input, vault } = await interruptedCustody();
  assert.equal((await f.open().openCatalogStore(input)).code, "PUBLICATION_NOT_AUTHORIZED");
  vault.receipt = null;
  assert.equal((await f.open().openCatalogStore(input)).code, "OWNER_CUSTODY_REQUIRED");
  assert.equal(vault.authorizations, 1);
  assert.equal(vault.writes, 1);
  assert.equal(f.publications.length, 0);
});

for (const change of ["missing", "removed", "wrong", "unavailable", "management", "withdrawal", "file"]) {
  test("final publication review rechecks the protected opening: " + change, async () => {
    const { f, stats, input, vault, platform, read, prepared, bytes } = await interruptedCustody();
    let allowed = false, attempts = 0;
    const original = f.providers.readCredentialReceipt;
    f.providers.readCredentialReceipt = async () => {
      if (allowed) {
        if (change === "unavailable") throw Error("lost after approval");
        if (change === "management") platform.row.canManage = false;
        if (change === "withdrawal") read().status = "canceled";
      }
      return original();
    };
    const application = f.providers.verifiedApplication;
    f.providers.verifiedApplication = async () => {
      const result = await application();
      if (allowed && change === "file") writeFileSync(input.workbook, "replaced during final check");
      return result;
    };
    f.providers.authorizePublication = async () => {
      allowed = true;
      if (change === "missing") delete f.providers.readCredentialReceipt;
      if (change === "removed") vault.receipt.status = "removed";
      if (change === "wrong") vault.receipt.preparationRef = "sha256:" + "1".repeat(64);
      return true;
    };
    f.providers.publishOriginal = async () => { attempts++; throw Error("unexpected submission"); };
    f.providers.verifiedDeployment = async () => { throw Error("not installed"); };
    const result = await f.open().openCatalogStore(input);
    assert.ok(allowed);
    assert.equal(attempts, 0);
    assert.equal(existsSync(join(f.privateDir, "opening", "submitted.json")), false);
    assert.equal(readFileSync(prepared, "utf8"), bytes);
    assert.equal(vault.writes, 1);
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
    assert.deepEqual(result, { status: "blocked", code: change === "file" ? "FILE_CHANGED"
      : ["management", "withdrawal"].includes(change) ? "CHECK_ORIGINAL_OPENING" : "OWNER_CUSTODY_REQUIRED" });
  });
}

for (const change of ["removed", "journal"]) {
  test("final publication review protects a newly prepared application: " + change, async () => {
    const { f, input, stats } = await reservationFixture();
    const journal = join(f.privateDir, "opening", "prepared.json");
    let receipt, writes = 0, attempts = 0, approvals = 0;
    f.providers.readCredentialReceipt = async () => receipt;
    f.providers.storeCredential = async (_target, _bytes, metadata) => {
      writes++;
      receipt = { status: "stored", preparationRef: metadata.preparationRef };
      return true;
    };
    const verify = f.providers.verifiedApplication;
    f.providers.verifiedApplication = async () => {
      if (change === "journal" && existsSync(journal)) {
        const record = JSON.parse(readFileSync(journal, "utf8"));
        delete record.requireCustodyReceipt;
        writeFileSync(journal, JSON.stringify(record));
      }
      return verify();
    };
    f.providers.authorizePublication = async () => { approvals++; receipt = null; return true; };
    f.providers.publishOriginal = async () => { attempts++; throw Error("unexpected submission"); };
    f.providers.verifiedDeployment = async () => { throw Error("not installed"); };
    const result = await f.open().openCatalogStore(input);
    assert.equal(attempts, 0);
    assert.equal(approvals, change === "journal" ? 0 : 1);
    assert.equal(writes, 1);
    assert.equal(existsSync(join(f.privateDir, "opening", "submitted.json")), false);
    assert.equal(result.status, "blocked");
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  });
}

async function interruptedPreparation(withBatch = true) {
  const sample = await catalogReviewFixture();
  const { f, input, stats, catalog } = sample;
  if (!withBatch) sample.input = { storeName: input.storeName };
  f.providers.reserveOriginalApplication = async ({ openingRef }) => {
    stats.reservations++;
    assert.equal(openingRef, catalog.opening_ref);
    f.app.openingRef = openingRef;
    return true;
  };
  const approvals = [];
  f.providers.authorizePublication = async ({ digest }) => {
    approvals.push(digest);
    return false;
  };
  assert.equal((await f.open().openCatalogStore(sample.input)).code, "PUBLICATION_NOT_AUTHORIZED");
  assert.equal(f.custody.length, 1);
  assert.equal(approvals.length, 1);
  assert.equal(f.publications.length, 0);
  const file = join(f.privateDir, "opening", "prepared.json");
  const saved = readFileSync(file, "utf8");
  f.providers.authorizePublication = async ({ digest }) => {
    approvals.push(digest);
    return true;
  };
  return { ...sample, file, saved, approvals };
}

test("opening prepares the Runtime for the same Catalog that reviewed the original request", async () => {
  const { f, settings, input, stats, saved } = await interruptedPreparation();
  const file = join(f.privateDir, "opening", "deployment", "cloud.config.json");
  const config = JSON.parse(readFileSync(file));
  assert.equal(config.catalog_url, settings.origin);
  assert.equal(config.allow_insecure_catalog === true, false);
  assert.ok(!saved.includes(settings.origin));
  await f.open().openCatalogStore(input);
  assert.equal(f.publications.length, 1);
  assert.equal(JSON.parse(readFileSync(join(f.target, "cloud.config.json"))).catalog_url, settings.origin);
  assert.deepEqual(stats, {created:1, reviews:1, reservations:1});
});

test("changing the Catalog after preparation stops before any owner call, resubmission or deployment", async () => {
  const { f, settings, input, file, saved, approvals } = await interruptedPreparation();
  let calls = 0;
  const original = settings.ownerFetch;
  settings.ownerFetch = (...args) => { calls++; return original(...args); };
  settings.origin = "https://catalog.kiwi.harrylabsj.com";
  assert.deepEqual(await f.open().openCatalogStore(input), {status:"blocked", code:"CHECK_ORIGINAL_OPENING"});
  assert.equal(calls, 0);
  assert.equal(f.publications.length, 0);
  assert.equal(f.custody.length, 1);
  assert.equal(approvals.length, 1);
  assert.equal(readFileSync(file, "utf8"), saved);
});

test("a conversation cannot override the trusted Catalog and an invalid origin never falls back", async () => {
  const { f, input, settings, stats } = await catalogReviewFixture();
  assert.equal((await f.open().openCatalogStore({...input, catalogUrl:"https://other.example"})).code,
    "INVALID_OPENING_REQUEST");
  for (const origin of [undefined, "", "http://catalog.example", "https://catalog.example/path"]) {
    settings.origin = origin;
    assert.equal((await f.open().openCatalogStore(input)).status, "blocked");
  }
  assert.deepEqual(stats, {created:0, reviews:0, reservations:0});
  assert.equal(f.custody.length, 0);
});

test("submitted Catalog readback cannot switch environments or resubmit", async () => {
  const { f, settings, input } = await interruptedPreparation();
  f.providers.verifiedSubmittedApplication = f.providers.verifiedApplication;
  await f.open().openCatalogStore(input);
  assert.equal(f.publications.length, 1);
  let contacts = 0;
  settings.origin = "https://other.example";
  settings.ownerFetch = async () => { contacts++; throw Error("wrong Catalog"); };
  for (const action of ["checkOriginalOpening", "resumeStore", "resumeStoreOnly"]) {
    const result = await f.open()[action]();
    assert.equal(result.status, "blocked");
  }
  assert.equal(contacts, 0);
  assert.equal(f.publications.length, 1);
});

test("legacy journals without an origin are valid only for the original production Catalog", async () => {
  const f = await prepared();
  const file = join(f.privateDir, "opening", "prepared.json");
  const journal = JSON.parse(readFileSync(file));
  delete journal.catalogOriginDigest;
  writeFileSync(file, JSON.stringify(journal));
  assert.deepEqual(await f.open().prepare(shop), { ...f.result, replay: true });
  const alternate = await interruptedPreparation();
  const changed = JSON.parse(alternate.saved);
  delete changed.catalogOriginDigest;
  writeFileSync(alternate.file, JSON.stringify(changed));
  assert.equal((await alternate.f.open().openCatalogStore(alternate.input)).code, "CHECK_ORIGINAL_OPENING");
  assert.equal(alternate.f.publications.length, 0);
});

test("prepared Catalog opening resumes on the original host directories without allocating or preparing twice", async () => {
  for (const batch of [true, false]) {
    const { f, input, stats, file, saved, approvals } = await interruptedPreparation(batch);
    assert.equal((await f.open().resumeStore()).code, "NO_SUBMITTED_OPENING");
    f.providers.presentOwnerAuthorization = async () => false;
    const result = await f.open().openCatalogStore(input);
    assert.equal(f.publications.length, 1, JSON.stringify(result));
    assert.deepEqual(approvals, [f.publications[0], f.publications[0]]);
    assert.equal(readFileSync(file, "utf8"), saved);
    assert.equal((await f.open().openCatalogStore(input)).code, "CHECK_ORIGINAL_OPENING");
    assert.equal(f.publications.length, 1);
    assert.equal(f.custody.length, 1);
    assert.deepEqual(stats, {created:1, reviews:1, reservations:1});
  }
});

test("prepared Catalog continuation requires the same live consent, files, release and original application", async () => {
  const { f, input, stats, file, saved, approvals, read, catalog, settings } = await interruptedPreparation();
  const originalRef = f.app.openingRef;
  const key = settings.requestId;
  const view = read();
  const originalExpiry = view.consent_expires_at;
  const copy = join(f.privateDir, "identical-copy.xlsx");
  writeFileSync(copy, readFileSync(input.workbook));
  const blocked = async (request = input) => {
    const result = await f.open().openCatalogStore(request);
    assert.equal(result.status, "blocked");
    assert.doesNotMatch(JSON.stringify(result), /opn_|mkt_|https:|可上架|xlsx|sha256/);
    assert.equal(approvals.length, 1);
    assert.equal(f.custody.length, 1);
    assert.equal(f.publications.length, 0);
    assert.deepEqual(stats, {created:1, reviews:1, reservations:1});
    assert.equal(existsSync(join(f.privateDir, "opening", "submitted.json")), false);
  };
  await blocked({ ...input, workbook:copy });
  await blocked({ ...input, worksheet:"私有采购" });
  await blocked({ storeName:shop });
  settings.requestId = "different-session-0001";
  await blocked();
  settings.requestId = key;
  for (const state of ["no_catalog_record", "recoverable", "history"]) {
    catalog.catalog_store_state = state;
    await blocked();
  }
  catalog.catalog_store_state = "pending";
  for (const state of ["awaiting_consent", "canceled", "awaiting_device"]) {
    view.status = state;
    await blocked();
  }
  view.status = "awaiting_deployment";
  view.consent_expires_at = Math.floor(Date.now()/1000) - 1;
  await blocked();
  view.consent_expires_at = originalExpiry;
  f.app.openingRef = "sha256:" + "9".repeat(64);
  await blocked();
  f.app.openingRef = originalRef;
  const origin = f.app.origin;
  f.app.origin = "https://another-store.app.workbuddy.host";
  await blocked();
  f.app.origin = origin;
  const account = catalog.account.merchant_id;
  catalog.account.merchant_id = "mkt_another";
  await blocked();
  catalog.account.merchant_id = account;
  const record = JSON.parse(saved);
  for (const patch of [{ catalogAccount:undefined }, { intent:{ ...record.intent, withdrawn:true } },
    { digest:"sha256:" + "1".repeat(64) }, { version:"0.0.0" }]) {
    writeFileSync(file, JSON.stringify({ ...record, ...patch }));
    await blocked();
  }
  writeFileSync(file, saved);
  reissueFixture(f, pkg => { pkg.description = "second approved build"; });
  await blocked();
  assert.equal(readFileSync(file, "utf8"), saved);
});

test("prepared Catalog continuation rechecks after platform approval and serializes across hosts", async () => {
  const { f, input, stats, read, file, saved } = await interruptedPreparation();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  let checks = 0;
  f.providers.authorizePublication = async () => {
    checks++;
    waiting.resolve();
    return release.promise;
  };
  const first = f.open().openCatalogStore(input);
  await Promise.race([waiting.promise, first.then(() => assert.fail("approval did not start"))]);
  try {
    assert.deepEqual(await f.open().openCatalogStore(input), {status:"opening_in_progress"});
    read().status = "canceled";
  } finally {
    release.resolve(true);
  }
  assert.equal((await first).code, "CHECK_ORIGINAL_OPENING");
  assert.equal(checks, 1);
  assert.equal(f.custody.length, 1);
  assert.equal(f.publications.length, 0);
  assert.equal(readFileSync(file, "utf8"), saved);
  assert.deepEqual(stats, {created:1, reviews:1, reservations:1});
});

test("prepared Catalog opening stops after a local withdrawal or missing first batch", async () => {
  for (const withdraw of [true,false]) {
    const { f, input, approvals } = await interruptedPreparation();
    if (withdraw) assert.equal((await f.open().cancelFirstWorkbook()).status, "cancelled");
    else rmSync(join(f.providers.desktopDir,"first-excel.enc"));
    assert.equal((await f.open().openCatalogStore(input)).status, "blocked");
    assert.equal(f.custody.length, 1);
    assert.equal(approvals.length, 1);
    assert.equal(f.publications.length, 0);
  }
});

test("prepared Catalog opening does not submit if files change during the renewed platform decision", async () => {
  for (const change of ["excel","placeholder","program","record","application"]) {
    const { f, input, stats, file, saved } = await interruptedPreparation();
    delete f.providers.reserveOriginalApplication;
    let asked = false;
    f.providers.authorizePublication = async request => {
      asked = true;
      if (change === "excel") writeFileSync(input.workbook, "replaced");
      if (change === "placeholder") writeFileSync(join(f.target,"index.js"), "replaced");
      if (change === "program") writeFileSync(join(request.directory,"index.js"), "replaced");
      if (change === "record") writeFileSync(file, saved + "\n");
      if (change === "application") f.app.openingRef = undefined;
      return true;
    };
    const result = await f.open().openCatalogStore(input);
    assert.equal(asked, true, change);
    assert.equal(result.status, "blocked", change);
    assert.equal(f.publications.length, 0);
    assert.equal(f.custody.length, 1);
    assert.equal(existsSync(join(f.privateDir,"opening","submitted.json")), false);
    assert.deepEqual(stats, {created:1, reviews:1, reservations:1});
  }
});

test("only a sealed submission enables a scoped reread and it stays tied to the original request", async () => {
  const {f,input,catalog,stats} = await interruptedPreparation();
  const full = f.providers.verifiedApplication;
  const file = join(f.privateDir,"opening","submitted.json");
  let scoped=0, pages=0, deployments=0;
  f.providers.verifiedApplication=async()=>{
    pages++;
    return full();
  };
  f.providers.verifiedSubmittedApplication=async()=>{
    assert.equal(existsSync(file),true);
    scoped++;
    return {...f.app,storeInventory:undefined};
  };
  f.providers.verifiedDeployment=async()=>{
    deployments++;
    return {...f.deployed,ready:false,installState:"pending"};
  };
  const publish=f.providers.publishOriginal;
  f.providers.publishOriginal=async request=>{
    assert.ok(pages>0);
    assert.equal(scoped,0);
    await publish(request);
    f.app.newStore=false;
    f.providers.verifiedDeployment=async()=>{ deployments++;throw Error("receipt lost"); };
  };
  const held=await f.open().openCatalogStore(input);
  assert.equal(held.code,"CHECK_ORIGINAL_OPENING");
  const fullBefore=pages;
  const original=readFileSync(file,"utf8");
  const claim=JSON.parse(original);
  assert.match(claim.applicationPin,/^sha256:[a-f0-9]{64}$/);
  assert.ok(!original.includes(catalog.opening_ref));
  assert.equal(deployments,1);
  assert.ok(scoped>0);
  const ref=f.app.openingRef;
  f.app.openingRef="sha256:"+"b".repeat(64);
  assert.equal((await f.open().resumeStore()).code,"INSTALLATION_MISMATCH");
  assert.equal(deployments,1);
  f.app.openingRef=ref;
  const read=f.providers.verifiedSubmittedApplication;
  f.providers.verifiedSubmittedApplication=async()=>{throw Error("no live proof");};
  assert.equal((await f.open().resumeStore()).status,"blocked");
  assert.equal(pages,fullBefore);
  assert.equal(deployments,1);
  f.providers.verifiedSubmittedApplication=async()=>{
    writeFileSync(file,JSON.stringify({...claim,applicationPin:"sha256:"+"3".repeat(64)}));
    return read();
  };
  assert.equal((await f.open().resumeStore()).code,"INSTALLATION_MISMATCH");
  assert.equal(deployments,1);
  writeFileSync(file,original);
  delete f.providers.verifiedSubmittedApplication;
  f.app.openingRef="sha256:"+"a".repeat(64);
  assert.equal((await f.open().resumeStore()).code,"INSTALLATION_MISMATCH");
  assert.ok(pages>fullBefore);
  assert.equal(deployments,1);
  assert.equal(f.publications.length,1);
  assert.equal(f.custody.length,1);
  assert.deepEqual(stats,{created:1,reviews:1,reservations:1});
});

test("a legacy submission without an application pin always uses the complete provider", async () => {
  const {f,input}=await interruptedPreparation(false);
  f.providers.verifiedDeployment=async()=>{throw Error("receipt lost");};
  assert.equal((await f.open().openCatalogStore(input)).status,"blocked");
  const file=join(f.privateDir,"opening","submitted.json");
  const before=readFileSync(file,"utf8");
  assert.equal(JSON.parse(before).applicationPin,undefined);
  const full=f.providers.verifiedApplication;
  let pages=0,scoped=0;
  f.providers.verifiedApplication=async()=>{pages++;return full();};
  f.providers.verifiedSubmittedApplication=async()=>{scoped++;return full();};
  assert.equal((await f.open().resumeStore()).status,"blocked");
  assert.equal(scoped,0);
  assert.ok(pages>0);
  assert.equal(f.publications.length,1);
  assert.equal(readFileSync(file,"utf8"),before);
});

test("the original Catalog deployment comparison requires a fresh owner read for the exact application",async()=>{
  const {catalogSession} = await import("../kiwi-merchant-instance-stdio/opening-catalog.mjs");
  const digest=v=>"sha256:"+createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const {f,settings,catalog,input,read}=await catalogReviewFixture();
  await f.open().openCatalogStore(input);
  const view=read();
  const ref=catalog.opening_ref;
  const proof=digest(["kiwi.opening-deployment.v1",ref,f.app.appId,f.app.origin,"deploy-1",1,1,digest("program")]);
  let calls=0;
  const transport=settings.ownerFetch;
  settings.ownerFetch=async (url,options)=>{
    assert.equal(options.method,"GET");
    assert.ok(url.endsWith("/store-openings/current"));
    calls++;
    return transport(url,options);
  };
  const verify=()=>catalogSession(settings).verifyPublishedDeployment(settings.accountScope,ref,proof);
  await assert.rejects(verify());
  view.status="published";
  await assert.rejects(verify());
  view.deployment_ref=proof;
  await verify();
  for(const change of [{status:"bound"},{status:"canceled"},{status:"needs_review"},
    {merchant_id:"another"},{request_ref:digest("other")},{intent_digest:digest("changed")},
    {opening_id:"opn_"+"x".repeat(32)},{deployment_ref:digest("new instance")}]){
    const old={...view};
    Object.assign(view,change);
    await assert.rejects(verify());
    Object.assign(view,old);
  }
  assert.equal(calls,11);
  await assert.rejects(catalogSession(settings).verifyPublishedDeployment(digest("another account"),ref,proof));
  assert.equal(calls,11);
});

test("a submitted Catalog operation cannot omit live deployment identity or resume without the owner bridge",async()=>{
  const {f,input}=await interruptedPreparation();
  let started=0;
  f.providers.startAdapter=()=>{started++;throw Error("not expected");};
  const result=await f.open().openCatalogStore(input);
  assert.equal(result.code,"DEPLOYMENT_NOT_VERIFIED");
  assert.equal(f.publications.length,1);
  const file=join(f.privateDir,"opening","submitted.json");
  const original=readFileSync(file,"utf8");
  assert.equal(JSON.parse(original).catalogDeployment,true);
  for(const bad of [
    {deploymentId:""},{deploymentId:"invalid/id"},{generation:0},{generation:true},
    {serviceEpoch:-1},{serviceEpoch:1.5},{serviceEpoch:Number.MAX_SAFE_INTEGER+1},
  ]){
    f.providers.verifiedDeployment=async()=>({...f.deployed,deploymentId:"deploy-1",generation:1,serviceEpoch:1,...bad});
    assert.equal((await f.open().resumeStore()).code,"DEPLOYMENT_NOT_VERIFIED");
  }
  delete f.providers.catalogOpening;
  f.providers.verifiedDeployment=async()=>({...f.deployed,deploymentId:"deploy-1",generation:1,serviceEpoch:1});
  assert.equal((await f.open().resumeStore()).code,"CHECK_ORIGINAL_OPENING");
  assert.equal(started,0);
  assert.equal(readFileSync(file,"utf8"),original);
  assert.equal(f.publications.length,1);
});

test("read a withdrawn or pending original without desktop grants, allocation or another owner prompt",async()=>{
  const {f,input,settings,read,stats}=await interruptedPreparation();
  f.providers.verifiedSubmittedApplication=async()=>({...f.app,storeInventory:undefined});
  f.providers.verifiedDeployment=async()=>{throw Error("submission response lost");};
  await f.open().openCatalogStore(input);
  const view=read(), original=structuredClone(view);
  f.app.newStore=false;
  const file=join(f.privateDir,"opening","submitted.json");
  const before=readFileSync(file,"utf8");
  let reads=0,writes=0;
  const ownerFetch=settings.ownerFetch;
  settings.ownerFetch=async(url,opts)=>{
    assert.equal(url,settings.origin+"/v1/accounts/store-openings/"+original.opening_id);
    assert.equal(opts.method,"GET");
    reads++;
    return ownerFetch(url,opts);
  };
  for(const key of ["startAdapter","authorizePublication","publishOriginal","reserveOriginalApplication",
    "storeCredential","presentOwnerAuthorization"]) f.providers[key]=async()=>{writes++;throw Error("unexpected write");};
  const lookup=()=>f.open().checkOriginalOpening();
  assert.equal((await lookup()).status,"blocked");
  assert.equal(reads,0);
  assert.equal((await f.open().checkOriginalOpening({id:original.opening_id})).code,"INVALID_OPENING_REQUEST");
  settings.readOriginalOpeningId=async()=>original.opening_id;
  // Ambiguity precludes a new upload, not observing an already submitted operation.
  writeFileSync(join(f.workspace, ".wbapp_second.genie"), "appId: wbapp_second\nlocalDir: publish\n");
  for(const [status,flag] of [["awaiting_device","signing_pending"],["needs_review","control_review_required"],
    ["canceled"],["expired"],["bound"]]){
    Object.assign(view,original,{status});
    if(flag)view[flag]=true;
    assert.deepEqual(await lookup(),{status:"checked",scope:"catalog_opening",opening_status:status,
      ...(flag?{[flag]:true}:{})});
    if(flag)delete view[flag];
  }
  assert.equal(reads,5);
  for(const patch of [{status:"unknown"},{opening_id:"opn_"+"z".repeat(32)},{merchant_id:"another"},
    {request_ref:"sha256:"+"0".repeat(64)},{intent_digest:"sha256:"+"1".repeat(64)},
    {status:"published"},{status:"canceled",control_review_required:true}]){
    Object.assign(view,original,patch);
    assert.equal((await lookup()).status,"blocked");
  }
  delete view.control_review_required;
  Object.assign(view,original,{status:"canceled"});
  const originalScope=f.app.accountScope;
  settings.ownerFetch=async(...args)=>{
    const r=await ownerFetch(...args);
    f.app.accountScope="sha256:"+"5".repeat(64);
    return r;
  };
  assert.equal((await lookup()).status,"blocked");
  f.app.accountScope=originalScope;
  assert.equal(writes,0);
  assert.equal(readFileSync(file,"utf8"),before);
  assert.equal(f.publications.length,1);
  assert.equal(f.custody.length,1);
  assert.deepEqual(stats,{created:1,reviews:1,reservations:1});
});

for (const drift of ["version", "account", "opening", "permission"]) {
  test("managed handoff stops on " + drift + " drift during the post-readiness deployment read", async () => {
    const { f, input, stats, file, saved } = await interruptedPreparation();
    let started = 0, checks = 0, ready = false, management = true;
    const fetchProbe = f.providers.fetchImpl;
    f.providers.fetchImpl = async (url, init) => {
      const response = await fetchProbe(url, init);
      if (url === f.app.origin + "/readyz") ready = true;
      return response;
    };
    f.providers.startAdapter = () => { started++; throw Error("unexpected desktop handoff"); };
    f.providers.verifiedSubmittedApplication = async () => {
      if (!management) throw Error("application no longer managed");
      return { ...f.app, storeInventory: undefined };
    };
    f.providers.verifiedDeployment = async () => {
      checks++;
      const receipt = { ...f.deployed, deploymentId: "deploy-1", generation: 1, serviceEpoch: 1,
        version: f.release.version };
      if (ready) {
        if (drift === "version") receipt.version = "0.0.1";
        if (drift === "account") f.app.accountScope = "sha256:" + "2".repeat(64);
        if (drift === "opening") f.app.openingRef = "sha256:" + "7".repeat(64);
        if (drift === "permission") management = false;
      }
      return receipt;
    };
    const result = await f.open().openCatalogStore(input);
    assert.ok(ready);
    assert.equal(checks, 2);
    assert.equal(started, 0, "do not pass the share link to the desktop");
    assert.equal(result.status, "blocked");
    if (drift === "version") assert.equal(result.code, "DEPLOYMENT_NOT_VERIFIED");
    assert.equal(readFileSync(file, "utf8"), saved);
    assert.equal(f.publications.length, 1);
    assert.equal(f.custody.length, 1);
    assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
  });
}

test("lost management during readiness stops before requesting another deployment receipt", async () => {
  const { f, input } = await interruptedPreparation(false);
  let management = true, reads = 0, started = 0;
  f.providers.verifiedSubmittedApplication = async () => {
    if (!management) throw Error("cannot manage application");
    return { ...f.app, storeInventory: undefined };
  };
  f.providers.verifiedDeployment = async () => {
    reads++;
    return { ...f.deployed, deploymentId: "deploy-1", generation: 1, serviceEpoch: 1 };
  };
  const fetchProbe = f.providers.fetchImpl;
  f.providers.fetchImpl = async (url, init) => {
    const response = await fetchProbe(url, init);
    if (url === f.app.origin + "/readyz") management = false;
    return response;
  };
  f.providers.startAdapter = () => { started++; throw Error("unexpected desktop handoff"); };
  assert.equal((await f.open().openCatalogStore(input)).status, "blocked");
  assert.equal(management, false);
  assert.equal(reads, 1);
  assert.equal(started, 0);
  assert.equal(f.publications.length, 1);
});

test("a Sites success summary alone is not the verified deployment of the original application", async () => {
  const { f, input, stats } = await interruptedPreparation(false);
  let started = 0, probes = 0;
  f.providers.verifiedDeployment = async () => ({
    shareLink: f.deployed.shareLink, verified: true, deployedAs: "http-service", manageGuidance: "Manage apps",
  });
  f.providers.startAdapter = () => { started++; throw Error("unexpected desktop handoff"); };
  f.providers.fetchImpl = async () => { probes++; throw Error("unexpected probe"); };
  const result = await f.open().openCatalogStore(input);
  assert.equal(result.code, "DEPLOYMENT_NOT_VERIFIED");
  assert.equal((await f.open().resumeStore()).code, "DEPLOYMENT_NOT_VERIFIED");
  assert.equal(started, 0);
  assert.equal(probes, 0);
  assert.equal(f.publications.length, 1);
  assert.equal(f.custody.length, 1);
  assert.deepEqual(stats, { created: 1, reviews: 1, reservations: 1 });
});
