/** Parent-side runner for `service-worker.mjs` (service-level concurrency).
 *
 * Forks one child per config, waits until all of them are connected, releases
 * them together, and returns each worker's step results in worker order.
 * Mirrors `ledger-workers.mjs` but drives the deployment service and accepts
 * both service- and ledger-sourced error names.
 */
import { strict as assert } from "node:assert";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const WORKER_PATH = fileURLToPath(new URL("./service-worker.mjs", import.meta.url));
const WORKER_FORK_OPTIONS = {
  execArgv: ["--disable-warning=ExperimentalWarning"],
  stdio: ["ignore", "pipe", "pipe", "ipc"],
};
export const SQLITE_LOCK_PATTERN = /database is locked|database table is locked|SQLITE_BUSY/i;

function nextMessage(state) {
  const { child } = state;
  return new Promise((resolve, reject) => {
    const detach = () => {
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onMessage = (message) => {
      detach();
      resolve(message);
    };
    const onExit = () => {
      // `close` fires once the stderr pipe is drained, so diagnostics are complete.
      child.once("close", () => {
        detach();
        reject(
          new Error(
            `${state.label} 在回传结果前退出 (code=${child.exitCode}, signal=${child.signalCode})\n${state.stderr}`,
          ),
        );
      });
    };
    const onError = (error) => {
      detach();
      reject(error);
    };
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

export async function runServiceWorkers(
  dbPath,
  configs,
  { timeoutMs = 30_000, workerPath = WORKER_PATH } = {},
) {
  const states = configs.map((config, index) => {
    const child = fork(workerPath, [dbPath, JSON.stringify(config)], WORKER_FORK_OPTIONS);
    const state = { child, index, label: `worker ${index}`, stderr: "" };
    child.stdout.resume();
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      state.stderr += chunk;
    });
    return state;
  });
  const exited = states.map(
    (state) =>
      new Promise((resolve) => {
        state.child.once("exit", resolve);
      }),
  );
  const timer = setTimeout(() => {
    for (const state of states) state.child.kill("SIGKILL");
  }, timeoutMs);

  try {
    const ready = await Promise.all(states.map(nextMessage));
    ready.forEach((message, index) =>
      assert.equal(message?.type, "ready", `worker ${index} 未能就绪：${message?.message ?? ""}`),
    );
    for (const state of states) state.child.send({ type: "go" });
    const done = await Promise.all(states.map(nextMessage));
    done.forEach((message, index) =>
      assert.equal(
        message?.type,
        "result",
        `worker ${index} 未返回结果：${message?.message ?? ""}\n${states[index].stderr}`,
      ),
    );
    for (const state of states) state.child.disconnect();
    await Promise.all(exited);
    for (const state of states) {
      assert.equal(state.child.exitCode, 0, `${state.label} 异常退出\n${state.stderr}`);
      assert.doesNotMatch(state.stderr, SQLITE_LOCK_PATTERN, `${state.label} stderr 出现 SQLite 锁错误`);
    }
    return done.map((message) => message.results);
  } finally {
    clearTimeout(timer);
    for (const state of states) {
      if (state.child.exitCode === null && state.child.signalCode === null) {
        state.child.kill("SIGKILL");
      }
    }
  }
}

/**
 * Flattens worker output into one list of { worker, step, ok, ... }.
 * Every step must either succeed or fail with one of `failureCodes` (empty
 * by default, i.e. every step must succeed); any other error, including a
 * SQLite lock error, fails the test.
 */
export function flattenServiceOutcomes(outputs, failureCodes = []) {
  return outputs.flatMap((results, worker) =>
    results.map((result, step) => {
      if (result.ok) return { worker, step, ok: true, record: result.record };
      assert.ok(
        result.name === "DeploymentServiceError" || result.name === "StoreDeploymentError",
        `worker ${worker} step ${step} 抛出非预期错误：${result.name} ${result.message}`,
      );
      assert.ok(
        SQLITE_LOCK_PATTERN.test(String(result.message)) === false,
        `worker ${worker} step ${step} 出现 SQLite 锁错误：${result.message}`,
      );
      assert.ok(
        failureCodes.includes(result.code),
        `worker ${worker} step ${step} 错误码 ${result.code} 不在 ${failureCodes} 内`,
      );
      return { worker, step, ok: false, code: result.code };
    }),
  );
}
