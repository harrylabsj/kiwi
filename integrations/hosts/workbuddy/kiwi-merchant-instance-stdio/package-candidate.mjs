import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parse } from "yaml";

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
  // cloud-session.mjs resolves its Python inspector relative to the bundled host.
  const inspectors = ["inspect_cloud_cli.py", "cloud_manifest.py", "installed_cloud.py", "resource_guard.py"];
  const deployment = new URL("../kiwi-merchant-buddy/experts/kiwi-onboarding-advisor-0.2.2/skills/kiwi-cloud-deploy/scripts/", import.meta.url);
  for (const file of inspectors) copyFileSync(new URL(file, deployment), join(stage, file));
  const meta = {
    name: "@harrylabsj/kiwi-workbuddy-adapter-candidate",
    version: "0.2.112",
    private: true,
    type: "module",
    license: "Apache-2.0",
    bin: { "kiwi-workbuddy-adapter": "cli.mjs" },
    engines: { node: ">=22.19.0" },
    exports: {"./opening-host":"./opening-host.mjs", "./opening-mcp":"./opening-mcp.mjs"},
    files: ["cli.mjs", "opening-host.mjs", "opening-mcp.mjs", ...inspectors, "mcp-excel.json", "README.md", "LICENSE"],
  };
  const guide = readFileSync(new URL("skills/kiwi-store/SKILL.md", import.meta.url), "utf8");
  const header = guide.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert(header, "Missing kiwi-store frontmatter");
  const fields = parse(header[1]);
  assert.equal(fields.name, "kiwi-store");
  assert.equal(fields.version, meta.version);
  for (const field of ["display_name", "display_name_en", "description", "description_zh", "description_en", "author"]) {
    assert(typeof fields[field] === "string" && fields[field].trim(), "Missing kiwi-store field " + field);
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(meta, null, 2) + "\n");
  copyFileSync(join(repo, "LICENSE"), join(stage, "LICENSE"));
  copyFileSync(fileURLToPath(new URL("mcp-excel.json", import.meta.url)), join(stage, "mcp-excel.json"));
  copyFileSync(fileURLToPath(new URL("README.md", import.meta.url)), join(stage, "README.md"));
  // Resolve source comments from the checkout, independent of the caller’s directory.
  await build({
    absWorkingDir: repo,
    entryPoints: [join(repo, "src/workbuddy-adapter/cli.ts")],
    outfile: join(stage, "cli.mjs"),
    bundle: true,
    platform: "node",
    target: "node22.19",
    format: "esm",
    legalComments: "inline",
  });
  // The private host module belongs only in the adapter distribution, never
  // the model-visible skill or expert. It has no shell command or auto-run path.
  await build({
    absWorkingDir: repo,
    entryPoints:[fileURLToPath(new URL("opening-host.mjs",import.meta.url))],
    outfile:join(stage,"opening-host.mjs"), bundle:true,platform:"node",target:"node22.19",format:"esm",
  });
  await build({
    absWorkingDir: repo,
    entryPoints: [fileURLToPath(new URL("opening-mcp.mjs", import.meta.url))],
    outfile: join(stage, "opening-mcp.mjs"), bundle: true, platform: "node", target: "node22.19", format: "esm",
    banner: { js: 'import { createRequire as createMcpRequire } from "node:module"; const require = createMcpRequire(import.meta.url);' },
  });
  // A stand-alone skill must start without the checkout or global npm modules.
  execFileSync(process.execPath, [
    "--no-global-search-paths", "--input-type=module", "--eval",
    'await import("./cli.mjs"); await import("./opening-mcp.mjs"); const h = await import("./opening-host.mjs"); if(typeof h.createWorkBuddyStoreHost !== "function") throw Error("Missing store entry");',
  ], { cwd: stage, env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" } });
  chmodSync(join(stage, "cli.mjs"), 0o755);
  execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json"], {
    cwd: stage,
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: join(stage, ".npm-cache") },
  });
  const filename = `harrylabsj-kiwi-workbuddy-adapter-candidate-${meta.version}.tgz`;
  copyFileSync(join(stage, filename), join(out, filename), constants.COPYFILE_EXCL);
  console.log(join(out, filename));
  const skill = join(stage, "kiwi-store");
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), guide);
  mkdirSync(join(skill,"references"));
  for(const name of ["opening","excel","products","reception","activity","account"]){
    const relative="references/"+name+".md";
    copyFileSync(fileURLToPath(new URL("skills/kiwi-store/"+relative,import.meta.url)),join(skill,relative));
  }
  // The model-visible script executes the guarded CLI only. Do not export
  // private host factories or allow the skill to supply an identity reader.
  await build({
    stdin:{contents:'import "./src/workbuddy-adapter/cli.ts";',resolveDir:repo},
    outfile:join(skill,"scripts/merchant.mjs"),bundle:true,platform:"node",target:"node22.19",format:"esm",
    legalComments:"inline",
  });
  copyFileSync(join(repo, "LICENSE"), join(skill, "LICENSE"));
  const archive = "kiwi-store-" + meta.version + ".zip";
  execFileSync("zip", ["-q", "-X", "-r", join(stage, archive), "SKILL.md", "scripts", "references", "LICENSE"], { cwd: skill });
  copyFileSync(join(stage, archive), join(out, archive), constants.COPYFILE_EXCL);
  console.log(join(out, archive));
} finally {
  rmSync(stage, { recursive: true, force: true });
}
