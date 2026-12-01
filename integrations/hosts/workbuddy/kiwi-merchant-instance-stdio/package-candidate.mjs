import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  constants,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const args = process.argv.slice(2);
assert(
  args.length === 2 && args[0] === "--out-dir",
  "Usage: node package-candidate.mjs --out-dir DIRECTORY",
);
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const stage = mkdtempSync(join(tmpdir(), "kiwi-adapter-pack-"));
try {
  const out = resolve(args[1]);
  mkdirSync(out, { recursive: true });
  const meta = {
    name: "@harrylabsj/kiwi-workbuddy-adapter-candidate",
    version: "0.1.1",
    private: true,
    type: "module",
    license: "Apache-2.0",
    bin: { "kiwi-workbuddy-adapter": "cli.mjs" },
    engines: { node: ">=22.19.0" },
    files: ["cli.mjs", "README.md", "LICENSE"],
  };
  writeFileSync(join(stage, "package.json"), JSON.stringify(meta, null, 2) + "\n");
  copyFileSync(join(repo, "LICENSE"), join(stage, "LICENSE"));
  copyFileSync(fileURLToPath(new URL("README.md", import.meta.url)), join(stage, "README.md"));
  await build({
    entryPoints: [join(repo, "src/workbuddy-adapter/cli.ts")],
    outfile: join(stage, "cli.mjs"),
    bundle: true,
    platform: "node",
    target: "node22.19",
    format: "esm",
    legalComments: "inline",
  });
  chmodSync(join(stage, "cli.mjs"), 0o755);
  execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json"], {
    cwd: stage,
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: join(stage, ".npm-cache") },
  });
  const filename = `harrylabsj-kiwi-workbuddy-adapter-candidate-${meta.version}.tgz`;
  copyFileSync(join(stage, filename), join(out, filename), constants.COPYFILE_EXCL);
  console.log(join(out, filename));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
