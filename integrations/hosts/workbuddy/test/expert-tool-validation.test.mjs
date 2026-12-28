import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateExpertToolReferences } from "../package-embedded-expert.mjs";
import { COLLECTION_QR_TOOL, toolNames } from "../kiwi-sourcing/runtime/tool-contract.mjs";

const workbuddyRoot = dirname(dirname(fileURLToPath(import.meta.url)));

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
