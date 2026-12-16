/** Child-process entry for the opening-evidence-chain concurrency tests.
 *
 * argv: [dbPath, jsonConfig] where jsonConfig = { now, clockStep, seeds,
 * audience, verifierId, plan } and plan = [{ method, args }]. The worker opens
 * its own ledger connection and builds the full six-role chain from the same
 * deterministic role-key seeds as the parent, reports `ready`, waits for `go`
 * so every worker starts at the same moment, then replays the plan against the
 * chain and reports one result per step.
 */
import {
  createControlAttestor,
  createDeploymentIssuer,
  createRuntimeVerifier,
} from "../../kiwi-merchant-buddy/platform/deployment-service.mjs";
import {
  createEntryPublishAttestor,
  createIsolatedEvidenceAttestor,
  createOpeningEvidenceChain,
  createOpeningGrantSigner,
} from "../../kiwi-merchant-buddy/platform/opening-evidence-chain.mjs";
import { openStoreDeploymentLedger } from "../../kiwi-merchant-buddy/platform/store-deployment-ledger.mjs";
import { keyPair } from "./service-test-kit.mjs";

const [dbPath, configJson] = process.argv.slice(2);
const config = JSON.parse(configJson);

let calls = 0;
const now = config.clockStep
  ? () => config.now + calls++ * config.clockStep
  : () => config.now;

try {
  const ledger = openStoreDeploymentLedger({ dbPath, now });
  const seeds = config.seeds;
  const issuer = createDeploymentIssuer(keyPair(seeds.issuer));
  const entryPublish = createEntryPublishAttestor({ ...keyPair(seeds.entryPublish), now });
  const control = createControlAttestor({ ...keyPair(seeds.control), now });
  const runtime = createRuntimeVerifier({
    ...keyPair(seeds.runtime),
    verifierId: config.verifierId ?? "qa_chain_runtime",
    now,
  });
  const evidence = createIsolatedEvidenceAttestor({
    ...keyPair(seeds.evidence),
    audience: config.audience,
  });
  const grant = createOpeningGrantSigner({ ...keyPair(seeds.grant), audience: config.audience });
  const chain = createOpeningEvidenceChain({
    ledger,
    issuer,
    entryPublish,
    control,
    runtime,
    evidence,
    grant,
    audience: config.audience,
    now,
  });

  process.on("message", (message) => {
    if (message?.type !== "go") return;
    const results = config.plan.map((step) => {
      try {
        return { ok: true, record: chain[step.method](...step.args) };
      } catch (error) {
        return {
          ok: false,
          name: error?.name,
          code: error?.code,
          message: String(error?.message ?? error),
        };
      }
    });
    ledger.close();
    process.send({ type: "result", results });
  });
  process.send({ type: "ready" });
} catch (error) {
  process.send({ type: "fatal", message: String(error?.stack ?? error) });
  process.exit(1);
}
