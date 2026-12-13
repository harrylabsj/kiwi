import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  createChatPilot,
  createChatPreview,
  renderPlatformChat,
  supersededSkills,
} from "../kiwi-merchant-buddy/platform/chat-pilot.mjs";
import { buildMarketCandidate } from "../kiwi-merchant-buddy/platform/chat-experts.mjs";
import { buildChatExperts } from "../kiwi-merchant-buddy/platform/package-chat-experts.mjs";
const root = fileURLToPath(new URL("../kiwi-merchant-buddy/platform/", import.meta.url));
const read = (p) => JSON.parse(readFileSync(p, "utf8"));
const local = read(join(root, "out/industry-config.json"));
const market = read(join(root, "out/market.json"));
const platform = read(join(root, "platform-export/2026-11-24/industry-config.json"));
const modes = (c) => c.ui.nav.items.find((i) => i.id === "home").config.modes.items;
const synthetic = "os_0000000000000001";
const old =
  /工作台|商家后台|配对码|发布名片|workbench|pairing code|kiwi-product-import|kiwi-cloud-deploy|--handoff|first-product\.mjs/i;
const sha = (data) => createHash("sha256").update(data).digest("hex");
test("按真实平台导出结构翻译双语标题和场景，保留原绑定和图标，移除冲突技能", () => {
  const backup = structuredClone(platform);
  const app = createChatPilot(local, synthetic);
  const rendered = renderPlatformChat(platform, app);
  for (const key of ["models", "jointAuth", "authConfig", "templateId", "version"])
    assert.deepEqual(rendered[key], platform[key]);
  for (const mode of modes(rendered)) {
    assert.equal(mode.skills.filter((s) => s.id === synthetic).length, 1);
    assert.ok(!mode.skills.some((s) => supersededSkills.has(s.id)));
    const previous = modes(platform).find((m) => m.modeId === mode.modeId);
    const desired = modes(app).find((m) => m.modeId === mode.modeId);
    assert.equal(mode.icon, previous.icon);
    assert.deepEqual(
      mode.scenes.map((s) => s.id),
      desired.scenes.map((s) => s.id),
    );
    for (const s of mode.scenes) {
      const base = previous.scenes.find((e) => e.id === s.id);
      const source = desired.scenes.find((e) => e.id === s.id);
      assert.deepEqual(s.expert, base.expert);
      assert.equal(s.icon, base.icon);
      assert.equal(rendered.i18n.source["zh-CN"][s.title], source.title);
      for (const template of s.templates) {
        const item = source.templates.find((t) => t.id === template.id);
        assert.equal(rendered.i18n.source["zh-CN"][template.prompt], item.prompt);
        assert.equal(rendered.i18n.source.en[template.prompt], item.promptEn);
      }
    }
  }
  assert.deepEqual(platform, backup);
  assert.doesNotMatch(JSON.stringify(rendered), old);
  const draft = buildMarketCandidate(market, app, synthetic);
  for (const agent of draft.experts) {
    assert.equal(agent.skillIds.includes(synthetic), agent.categoryId !== "cat-service");
    assert.ok(agent.skillIds.every((id) => !supersededSkills.has(id)));
  }
  assert.deepEqual(draft.expertTeams[0].memberExpertIds, market.expertTeams[0].memberExpertIds);
  assert.doesNotMatch(JSON.stringify(draft), old);
});
test("平台变更、技能冲突或专家路由缺失时拒绝生成", () => {
  const app = createChatPreview(local);
  for (const id of supersededSkills) assert.throws(() => createChatPilot(local, id), /复用/);
  const mismatched = structuredClone(platform);
  modes(mismatched)[0].scenes[0].expert = modes(mismatched)[1].scenes[0].expert;
  assert.throws(() => renderPlatformChat(mismatched, app), /原专家关联/);
  assert.throws(
    () => renderPlatformChat({ ...platform, templateId: "other" }, app),
    /非原商家应用/,
  );
  const changed = structuredClone(platform);
  modes(changed)[0].skills.push({ id: "os_2222222222222222" });
  assert.throws(() => renderPlatformChat(changed, app), /未核实/);
  modes(changed)[0].scenes[0].templates.pop();
  assert.throws(() => renderPlatformChat(changed, app), /不匹配/);
  const broken = structuredClone(market);
  broken.experts[0].sceneIds.pop();
  assert.throws(() => buildMarketCandidate(broken, app), /不匹配/);
});
test("六个专家候选独立解压运行，团队共享相同指令和脚本，客服不附带写工具", () => {
  const tmp = mkdtempSync(join(tmpdir(), "kiwi-experts-"));
  try {
    const out = join(tmp, "candidates");
    const summary = buildChatExperts(out);
    assert.equal(summary.platform_skill_linked, false);
    assert.equal(existsSync(join(out, "industry-config.platform-import.json")), false);
    assert.deepEqual(
      [summary.modes, summary.scenes, summary.templates, summary.experts.length],
      [4, 26, 105, 6],
    );
    assert.throws(() => buildChatExperts(out), /覆盖/);
    const prompts = new Map();
    for (const item of summary.experts) {
      const dir = join(tmp, item.file + ".unpacked");
      const archive = join(out, item.file);
      assert.equal(sha(readFileSync(archive)), item.sha256);
      execFileSync("unzip", ["-q", archive, "-d", dir]);
      const manifest = read(join(dir, ".codebuddy-plugin/plugin.json"));
      assert.equal(manifest.version, summary.version);
      assert.equal(manifest.expertType === "team" ? 6 : 1, manifest.agents.length);
      assert.equal(
        manifest.skills.includes("./skills/kiwi-store"),
        manifest.name !== "kiwi-cs-coach",
      );
      assert.ok(existsSync(join(dir, manifest.avatar)));
      for (const path of manifest.agents) {
        const agent = readFileSync(join(dir, path), "utf8");
        assert.doesNotMatch(agent, old);
        const prompt = agent.split("\n---\n")[1].split("\n\n").slice(1).join("\n\n");
        if (prompts.has(path)) assert.equal(prompt, prompts.get(path));
        else prompts.set(path, prompt);
        for (const [, skill] of agent.matchAll(/^ {2}- (kiwi-[a-z-]+)$/gm))
          assert.ok(manifest.skills.includes("./skills/" + skill));
      }
      for (const skill of manifest.skills) {
        const guide = readFileSync(join(dir, skill, "SKILL.md"), "utf8");
        assert.doesNotMatch(guide, old);
        if (skill.endsWith("/kiwi-store")) {
          const cli = join(dir, skill, "scripts/merchant.mjs");
          assert.equal(sha(readFileSync(cli)), summary.cli_sha256);
          execFileSync(process.execPath, ["--check", cli]);
          assert.match(guide, /check-excel/);
          assert.ok(Buffer.byteLength(guide) < 5000);
          assert.ok(guide.indexOf("check-excel") < guide.indexOf("publish-excel"));
          const refs = new Set(
            Array.from(guide.matchAll(/\((references\/[a-z]+\.md)\)/g), (m) => m[1]),
          );
          assert.equal(refs.size, 6);
          for (const reference of refs) {
            const detail = readFileSync(join(dir, skill, reference), "utf8");
            assert.doesNotMatch(detail, old);
            assert.ok(detail.length > 100);
          }
        }
      }
      if (manifest.expertType === "team") {
        for (const member of manifest.members) assert.ok(existsSync(join(dir, member.avatar)));
        for (const name of ["setting.json", "settings.json"])
          assert.equal(read(join(dir, name)).agent, manifest.agentName);
        const receipt = JSON.parse(
          execFileSync(process.execPath, [join(dir, "skills/kiwi-quote-check/scripts/check.mjs")], {
            input: JSON.stringify({
              price: "29",
              qty: 60,
              tiers: [{ min: 50, price: "26" }],
              ship: "20",
            }),
            encoding: "utf8",
          }),
        );
        assert.equal(receipt.total, "1580.00");
      }
    }
    assert.equal(prompts.size, 6);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
