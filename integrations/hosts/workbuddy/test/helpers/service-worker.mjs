/** Child-process entry for the service concurrency tests.
 *
 * argv: [dbPath, jsonConfig] where jsonConfig = { now, clockStep, seeds,
 * verifierId, plan } and plan = [{ method, args }]. The worker opens its own
 * ledger connection and builds the full signing stack from the same
 * deterministic role-key seeds as the parent, reports `ready`, waits for `go`
 * so every worker starts at the same moment, then replays the plan against the
 * service and reports one result per step.
 */
import {
  createControlAttestor,
  createDeploymentIssuer,
  createDeploymentService,
  createRuntimeVerifier,
} from "../../kiwi-merchant-buddy/platform/deployment-service.mjs";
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
  const issuer = createDeploymentIssuer(keyPair(config.seeds.issuer));
  const control = createControlAttestor({ ...keyPair(config.seeds.control), now });
  const runtime = createRuntimeVerifier({
    ...keyPair(config.seeds.runtime),
    verifierId: config.verifierId ?? "qa_verifier",
    now,
  });
  const service = createDeploymentService({ ledger, issuer, control, runtime, now });

  process.on("message", (message) => {
    if (message?.type !== "go") return;
    const results = config.plan.map((step) => {
      try {
        return { ok: true, record: service[step.method](...step.args) };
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
