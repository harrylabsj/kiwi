import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/managed-upgrade-flow.mjs", import.meta.url));

it("upgrades the same merchant from isolated B after WorkBuddy verification and recovers a rejected candidate", async () => {
  // The cloud entry rejects temp-root merchant data. Keep this disposable deployment in the
  // workspace and clean it even if a child process or verification assertion fails.
  const repository = await mkdtemp(path.join(root, ".managed-upgrade-flow-"));
  try {
    await Promise.all([
      build({
        absWorkingDir: root,
        entryPoints: ["src/**/*.ts"],
        outbase: "src",
        outdir: path.join(repository, "dist"),
        platform: "node",
        target: "node22",
        format: "esm",
      }),
      writeFile(
        path.join(repository, "package.json"),
        JSON.stringify({ type: "module", version: "9.1.0" }),
      ),
      symlink(path.join(root, "node_modules"), path.join(repository, "node_modules"), "dir"),
    ]);
    const { stdout } = await promisify(execFile)(process.execPath, [fixture, repository], {
      timeout: 33_000,
    });
    expect(JSON.parse(stdout)).toEqual({
      wrongAccountRejected: true,
      rollbackVerified: true,
      receiptsSurvivedRestart: true,
      runtimeVersion: "9.1.1",
    });
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
}, 40_000);
