import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateExpertToolReferences } from "../package-embedded-expert.mjs";
import { stageEmbeddedBuyer } from "../stage-embedded-buyer.mjs";
import { verifyFilesAsync } from "../kiwi-procurement-expert/runtime/bundle-verify.mjs";
import { COLLECTION_QR_TOOL, toolNames } from "../kiwi-sourcing/runtime/tool-contract.mjs";

const workbuddyRoot = dirname(dirname(fileURLToPath(import.meta.url)));

test("shopping expert 1.2.10 stages the self-contained buyer and notices outside node_modules", async (t) => {
  const plugin = JSON.parse(readFileSync(join(workbuddyRoot, "haina-ecommerce-expert/.codebuddy-plugin/plugin.json")));
  assert.equal(plugin.version, "1.2.10");
  const stage = mkdtempSync(join(tmpdir(), "kiwi-expert-stage-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const files = await stageEmbeddedBuyer(resolve(workbuddyRoot, "../../.."), stage);
  assert.deepEqual(files.filter(file => file.split("/").includes("node_modules")), []);
  const hashes = new Map(Object.entries(JSON.parse(readFileSync(join(stage, "runtime/buyer-files.json")))));
  assert.ok(hashes.has("vendor/@harrylabsj/kiwi/dist/cli.js"));
  assert.ok(hashes.has("vendor/@harrylabsj/kiwi/package.json"));
  assert.ok(hashes.has("vendor/@harrylabsj/kiwi/contracts/commerce-intent/1.0/schema.json"));
  assert.ok(hashes.has("vendor/ajv/LICENSE"));
  assert.deepEqual(files, [...hashes.keys()].map(file => `runtime/buyer/${file}`).concat("runtime/buyer-files.json"));
  await verifyFilesAsync(join(stage, "runtime/buyer"), hashes);
  assert.equal(hashes.size, 0);
});

test("procurement packaging requires its collection QR tool and rejects unknown references", () => {
  const required = [...toolNames(), COLLECTION_QR_TOOL];
  assert.equal(validateExpertToolReferences(required.join(" ")), 14);
  assert.throws(() => validateExpertToolReferences(toolNames().join(" ")), /Missing workflow for tool: kiwi_request_collection_qr/);
  assert.throws(() => validateExpertToolReferences(`${required.join(" ")} kiwi_unrecognized`), /Unknown tool/);
});

test("haina-ecommerce-expert agent reads bundled SKILL.md directly via Read and never invokes Skill by name first", () => {
  const agentPath = join(workbuddyRoot, "haina-ecommerce-expert/agents/haina-ecommerce-expert.md");
  const agent = readFileSync(agentPath, "utf8");
  assert.match(agent, /直接用 `Read` 读取 `skills\/online-shopping-assistant\/SKILL\.md`/);
  assert.match(agent, /禁止先调用 `Skill` 工具按注册名加载/);
});

test("shopping assistant expert and standalone sync copies enforce core category/model kiwi_search queries without budget", () => {
  const files = [
    "haina-ecommerce-expert/agents/haina-ecommerce-expert.md",
    "haina-ecommerce-expert/skills/online-shopping-assistant/SKILL.md",
    "haina-ecommerce-expert/skills/online-shopping-assistant/references/platform-research.md",
    "haina-ecommerce-expert/skills/online-shopping-assistant/references/kiwi-inquiry-and-negotiation.md",
    "online-shopping-assistant/SKILL.md",
    "online-shopping-assistant/references/platform-research.md",
    "online-shopping-assistant/references/kiwi-inquiry-and-negotiation.md",
  ];
  for (const relative of files) {
    const content = readFileSync(join(workbuddyRoot, relative), "utf8");
    for (const token of ["kiwi_search", "核心品类", "保留型号数字", "不带预算或价格区间", "蓝牙耳机 800元以内", "蓝牙耳机", "后续筛选核价"]) {
      assert.ok(content.includes(token), `${relative} missing token: ${token}`);
    }
  }
  for (const script of ["package-ecommerce-expert.mjs", "package-online-shopping-skill.mjs"]) {
    const check = spawnSync(process.execPath, [join(workbuddyRoot, script), "--check"], { encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr || check.stdout);
  }
});
