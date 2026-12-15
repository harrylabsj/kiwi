// Assemble the merchant app's offline review files only. No platform export,
// account data, private host implementation or deployment receipt is shipped.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildPlatformPack, CONFIG_PATH } from "./build-platform-pack.mjs";
import { merchantHome, homeMarket, homeIcons } from "./merchant-home.mjs";
import { createChatPreview } from "./chat-pilot.mjs";
import { buildMarketCandidate, candidateVersion, lead, roles } from "./chat-experts.mjs";
import { buildChatExperts, validateChatCard, verifyAdvisorContents } from "./package-chat-experts.mjs";

const root = fileURLToPath(new URL("./", import.meta.url));
const read = path => JSON.parse(readFileSync(path, "utf8"));
const delivery = read(join(root, "chat-delivery.json"));
const folder = "kiwi-merchant-buddy-" + delivery.version;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const hash = file => digest(readFileSync(file));
const unzip = (file, entry) => execFileSync("unzip", ["-p", file, entry], { maxBuffer: 16 * 1024 * 1024 });

function expectedPreview() {
  const config = read(CONFIG_PATH);
  const skill = read(join(root, "../../kiwi-merchant-instance-stdio/connector-meta.json"));
  assert.equal(delivery.source_config, config.version, "Buddy source version mismatch");
  assert.equal(delivery.expert_suite, candidateVersion, "Expert suite version mismatch");
  assert.equal(delivery.store_skill, skill.version, "Store skill version mismatch");
  assert.equal(delivery.local_preview, true);
  assert.equal(delivery.platform_import, false);
  const { industryConfig, marketConfig, icons } = buildPlatformPack(config);
  const original = createChatPreview(industryConfig);
  const chat = merchantHome(original);
  const home = chat.ui.nav.items.find(item => item.id === "home").config;
  const market = homeMarket(buildMarketCandidate(marketConfig, original), home.modes.items);
  const application = {
    ...delivery, header: home.header, chatInput: chat.ui.chatInput,
    defaultMode: home.modes.defaultSelected, icons: Object.fromEntries(homeIcons.map(name => [name, icons[name]])),
  };
  return { application, review: { local_preview: true, market, modes: home.modes.items } };
}

function verifyDirectory(dir) {
  const { application, review } = expectedPreview();
  assert(isDeepStrictEqual(read(join(dir, "application.json")), application), "Buddy preview or icons differ from source");
  assert(isDeepStrictEqual(read(join(dir, "review.json")), review), "Buddy routes or market copy differ from source");
  const manifest = read(join(dir, "manifest.json"));
  assert.equal(manifest.platform_skill_linked, false);
  assert.equal(manifest.version, delivery.expert_suite);
  assert.equal(manifest.store_version, delivery.store_skill);
  assert.deepEqual([manifest.modes, manifest.scenes, manifest.templates], [4, 20, 105]);
  const skill = "kiwi-store-" + delivery.store_skill + ".zip";
  const plugins = [...roles, lead].map(role => role.name + "-" + delivery.expert_suite + ".zip");
  assert.deepEqual(manifest.experts.map(item => item.file), plugins, "Unexpected Buddy expert or team");
  const files = ["application.json", "review.json", "manifest.json", "README.md", skill, ...plugins];
  assert.deepEqual(readdirSync(dir).sort(), files.sort(), "Unexpected Buddy preview files");
  assert.equal(hash(join(dir, skill)), manifest.store_sha256, "Store skill digest mismatch");
  // Check the command the user would actually run, not just the package names.
  const merchantBytes = unzip(join(dir, skill), "scripts/merchant.mjs");
  const cli = digest(merchantBytes);
  assert.equal(cli, manifest.cli_sha256, "Store CLI mismatch");
  for (const [index, item] of manifest.experts.entries()) {
    assert.equal(hash(join(dir, item.file)), item.sha256, "Expert archive digest mismatch");
    const archive = join(dir, item.file);
    const card = JSON.parse(unzip(archive, ".codebuddy-plugin/plugin.json"));
    validateChatCard(card);
    const spec = roles[index] ?? lead;
    assert.equal(card.name, spec.name);
    assert.equal(card.version, delivery.expert_suite);
    const skills = spec === lead ? [...new Set([lead, ...roles].flatMap(role => role.skills))] : spec.skills;
    assert.deepEqual(item.skills, skills, "Unexpected expert skills");
    assert.deepEqual(card.skills, skills.map(skill => "./skills/" + skill), "Expert card skills mismatch");
    if (index === 0 || index === roles.length) {
      assert.equal(item.deployment, "host-only");
      const scripts = verifyAdvisorContents(archive, merchantBytes);
      assert.deepEqual(item.scripts, scripts, "Advisor script inventory mismatch");
    } else if (skills.includes("kiwi-store")) {
      assert.equal(digest(unzip(archive, "skills/kiwi-store/scripts/merchant.mjs")), cli,
        "Expert CLI differs from standalone store skill");
    }
  }
  return files;
}

export function verifyChatDelivery(product, releaseDir, allFiles) {
  assert.equal(product.version, delivery.version, "Buddy portfolio version mismatch");
  assert.equal(product.artifact, "release/workbuddy/" + folder + "/*");
  const expected = verifyDirectory(join(releaseDir, "workbuddy", folder));
  const associated = allFiles.filter(file => file.startsWith("workbuddy/kiwi-merchant-buddy-"));
  assert.deepEqual(associated.sort(), expected.map(file => "workbuddy/" + folder + "/" + file).sort(),
    "Stale or extra merchant Buddy files in release");
}

export function packageChatDelivery(workbuddyDir) {
  const parent = resolve(workbuddyDir);
  mkdirSync(parent, { recursive: true });
  const out = join(parent, folder);
  if (existsSync(out)) throw Error("Buddy preview already exists");
  const tmp = mkdtempSync(join(parent, ".buddy-review-"));
  try {
    const dir = join(tmp, "preview");
    buildChatExperts(dir);
    const { application } = expectedPreview();
    writeFileSync(join(dir, "application.json"), JSON.stringify(application, null, 2) + "\n", {flag:"wx"});
    verifyDirectory(dir);
    renameSync(dir, out);
    return out;
  } finally {
    rmSync(tmp, {recursive:true, force:true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === "--check") {
    const count = verifyDirectory(resolve(args[1])).length;
    console.log("Buddy offline preview verified:", delivery.version, count, "files");
  } else if (args.length === 1 && !args[0].startsWith("--")) {
    console.log(packageChatDelivery(args[0]));
  } else {
    throw Error("Expected an output parent or --check <unpacked preview directory>");
  }
}
