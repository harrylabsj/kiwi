/** Disposable local signer for the production worker protocol. The worker
 * receives public verification settings and a private socket path, never a seed. */
import assert from "node:assert/strict";
import {fileURLToPath} from "node:url";
import {spawn, spawnSync} from "node:child_process";
import {sign} from "node:crypto";
import {once} from "node:events";
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {canonicalize} from "../../dist/negotiation/jcs.js";

export function testOpeningWorker({python, catalogRepo, db, issuer, host, release, key, loseSignature = false, restartSigner = false}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "kw-")));
  const socket = join(home, "issuer.sock");
  const env = {
    HOME: home, PATH: process.env.PATH, PYTHONPATH: catalogRepo, PYTHONDONTWRITEBYTECODE: "1",
    KIWI_CATALOG_PUBLIC_BASE_URL: "https://catalog.example",
    KIWI_CATALOG_OPENING_PUBLIC_KEY_HEX: issuer,
    KIWI_CATALOG_OPENING_HOST_PUBLIC_KEY_HEX: host,
    KIWI_CATALOG_OPENING_ARTIFACT_DIGEST: release,
  };
  const records = [];
  let worker, closed, error, signatures = 0, starts = 0;
  let original, reply, requests = 0;
  const signer = createServer(connection => {
    connection.on("error", () => {});
    connection.setTimeout(5000, () => connection.destroy());
    const lines = createInterface({input:connection});
    lines.once("line", line => {
      try {
        const proposal = JSON.parse(line);
        assert.equal(canonicalize(proposal), line);
        assert.equal(proposal.purpose, "kiwi.catalog-opening.v1");
        assert.equal(proposal.approval.purpose, "kiwi.open-new-store.v1");
        assert.equal(proposal.approval.audience, "https://catalog.example");
        assert.deepEqual(proposal.approval.actions, ["runtime:bind","card:publish","heartbeat"]);
        assert.doesNotMatch(line, /device_code|token|password|sharecode|private-local|\.xlsx/);
        requests++;
        if (original === undefined) {
          original = line;
          signatures++;
          reply = sign(null, Buffer.from(line), key).toString("hex") + "\n";
          if (loseSignature) {
            // Simulate a signer which saved the result, but lost the response.
            connection.end();
            return;
          }
        }
        if (line !== original) throw Error("original signing proposal changed");
        connection.end(reply);
      } catch (problem) {
        error = problem;
        connection.destroy();
      }
    });
  });
  async function waitFor(predicate) {
    const deadline = Date.now() + 15000;
    do {
      if (error) throw error;
      if (records.some(predicate)) return;
      assert.ok(worker.exitCode === null && worker.signalCode === null, "worker exited unexpectedly");
      await delay(50);
    } while(Date.now() < deadline);
    throw Error("worker observation timed out");
  }
  async function start() {
    records.length = 0;
    starts++;
    worker = spawn(python, ["-m","kiwi_catalog.scripts.opening_worker","--db",db,
      "--signer-socket",socket,"--interval","0.5","--page-size","1"], {
      env, cwd:catalogRepo, stdio:["ignore","pipe","ignore"], timeout:300000,
    });
    closed = once(worker,"exit");
    createInterface({input:worker.stdout}).on("line", line => {
      try {
        const data = JSON.parse(line);
        assert.doesNotMatch(line,/sha256:|opn_|enr_|mkt_|https:|signature|secret|cookie/);
        records.push(data);
      } catch (problem) { error = problem; }
    });
    await waitFor(data => data.event === "opening_worker_ready");
  }
  async function stop() {
    if (!worker) return;
    worker.kill("SIGTERM");
    const result = await closed;
    worker = undefined;
    assert.deepEqual(result,[0,null]);
  }
  return {
    start,
    async waiting() {
      await waitFor(data => data.awaiting_device === 1);
      assert.equal(signatures,0);
    },
    async recover(checkOwnerState) {
      // An unavailable signer must never trigger fallback to local signing.
      await waitFor(data => data.event === "signer_unavailable");
      assert.equal(signatures,0);
      await checkOwnerState();
      await stop();
      if (restartSigner) {
        const fixture = fileURLToPath(new URL("./restarted-signer.py", import.meta.url));
        const data = Buffer.from(key.export({ format:"jwk" }).d,"base64url");
        let report;
        try {
          const child = spawnSync(python, [fixture, db], { cwd:catalogRepo, env, input:data,
            encoding:"utf8", maxBuffer:4096, timeout:45000 });
          assert.equal(child.status,0,"isolated signer recovery failed");
          report = JSON.parse(child.stdout);
        } finally {
          data.fill(0);
        }
        assert.equal(report.signer_restarted,true);
        assert.equal(report.original_signature_recovered,true);
        assert.equal(report.external_signatures,1);
        await start();
        await delay(750);
        await stop();
        assert.ok(!records.some(record => record.event === "signer_unavailable" || record.issued));
        return { ...report, worker_starts:starts + 2, outage_recovered:true };
      }
      await start();
      await waitFor(data => data.event === "signer_unavailable");
      records.length = 0;
      signer.listen(socket);
      await once(signer,"listening");
      if (loseSignature) {
        await waitFor(data => data.event === "signer_unavailable" && requests === 1);
        await stop();
        assert.equal(signatures,1);
        await checkOwnerState();
        await delay(1100);
        await start();
      }
      await waitFor(data => data.issued === 1);
      await stop();
      // A new process scanning the same DB must find nothing left to issue.
      await start();
      await delay(750);
      await stop();
      assert.equal(signatures,1);
      assert.equal(starts,loseSignature ? 4 : 3);
      assert.equal(requests,loseSignature ? 2 : 1);
      if (error) throw error;
      return { worker_starts:starts, external_signatures:signatures, outage_recovered:true,
        ...(loseSignature ? { signer_requests:requests, original_signature_recovered:true } : {}) };
    },
    async close() {
      try {
        await stop();
      } finally {
        if (signer.listening) {
          signer.close();
          await once(signer,"close");
        }
        rmSync(home,{recursive:true,force:true});
      }
    },
  };
}
