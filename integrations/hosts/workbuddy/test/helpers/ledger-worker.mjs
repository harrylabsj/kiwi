/** Child-process entry for the concurrency tests.
 *
 * argv: [dbPath, jsonConfig] where jsonConfig = { now, clockStep, plan } and
 * plan = [{ method, args }]. The worker opens its own ledger connection,
 * reports `ready`, waits for `go` from the parent so that every worker starts
 * at the same moment, then replays the plan and reports one result per step.
 * It stays alive until the parent disconnects, which guarantees the result is
 * delivered before the process exits.
 */
import { openStoreDeploymentLedger } from "../../kiwi-merchant-buddy/platform/store-deployment-ledger.mjs";

const [dbPath, configJson] = process.argv.slice(2);
const config = JSON.parse(configJson);

let calls = 0;
const now = config.clockStep
  ? () => config.now + calls++ * config.clockStep
  : () => config.now;

try {
  const ledger = openStoreDeploymentLedger({ dbPath, now });
  process.on("message", (message) => {
    if (message?.type !== "go") return;
    const results = config.plan.map((step) => {
      try {
        return { ok: true, record: ledger[step.method](...step.args) };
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
