import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  createChatPilot,
  createChatPreview,
  renderPlatformChat,
  supersededSkills,
} from "../kiwi-merchant-buddy/platform/chat-pilot.mjs";
import { buildMarketCandidate, teamCoordinator } from "../kiwi-merchant-buddy/platform/chat-experts.mjs";
import { singleSheetXlsx } from "../../../../dist/fs/office-xml.js";
import { buildChatExperts, validateChatCard, verifyAdvisorArchive } from "../kiwi-merchant-buddy/platform/package-chat-experts.mjs";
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
test("会话专家打包前拒绝不完整的市场资料、旧连接前置条件与冲突的团队名称", () => {
  const bilingual = (text) => ({zh:text,en:"EN " + text});
  const valid = {
    name:"test-agent",plugin:"test-agent",expertType:"team",
    displayName:bilingual("开通"),profession:bilingual("开通"),
    displayDescription:bilingual("测".repeat(40)),
    tags:["开店","查询","核价"].map(bilingual),
    quickPrompts:["查店","试算","查表"].map(bilingual),defaultInitPrompt:bilingual("查店"),
  };
  for (const n of [40,50]) validateChatCard({...valid,displayDescription:bilingual("测".repeat(n))});
  for (const change of [
    {tags:[bilingual("开店")]},
    {tags:[...valid.tags.slice(0,2), valid.tags[0]]},
    {quickPrompts:[...valid.quickPrompts,bilingual("第四条")]},
    {defaultInitPrompt:valid.quickPrompts[2]},
    {profession:bilingual("另一团队")},
    {displayDescription:bilingual("测".repeat(39))},
    {displayDescription:bilingual("测".repeat(51))},
    {dependencies:{connectors:["kiwi-merchant"]}},
  ]) assert.throws(()=>validateChatCard({...valid,...change}));
});

function offlineCheck(cli,dir) {
  const file=join(dir,"本地商品表.xlsx");
  const data=singleSheetXlsx("商品", '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>商品名</t></is></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c><c r="C1" t="inlineStr"><is><t>成本</t></is></c></row><row r="7"><c r="A7" t="inlineStr"><is><t>隐私商品名</t></is></c><c r="B7"><v>31.61</v></c><c r="C7"><v>12.73</v></c></row></sheetData></worksheet>');
  writeFileSync(file,data);
  const adapterDir=join(dir,"no-merchant-credentials");
  const run=(args,status)=>{
    const result=spawnSync(process.execPath,["--no-global-search-paths",cli,...args],{
      cwd:dir,env:{HOME:dir,PATH:process.env.PATH,KIWI_WORKBUDDY_ADAPTER_DIR:adapterDir},encoding:"utf8",timeout:10000
    });
    assert.equal(result.status,status);
    assert.doesNotMatch(result.stdout,/隐私商品名|本地商品表|12\.73|31\.61/);
    return JSON.parse(result.stdout);
  };
  const report=run(["check-excel","--file",file],0);
  assert.equal(report.status,"checked");
  assert.equal(report.local_only,true);
  assert.equal(report.store_checked,false);
  assert.equal(report.uploaded,false);
  assert.equal(report.ignored_columns,1);
  assert.deepEqual(report.rows,[{row:7,stock:"unspecified",errors:[]}]);
  assert.equal(existsSync(adapterDir),false);
  assert.deepEqual(run(["store"],2),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  assert.deepEqual(run(["publish-excel","--file",file],2),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  assert.deepEqual(run(["recover-store"],2),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  assert.deepEqual(run(["authorize","owner"],2),{status:"blocked",code:"WORKBUDDY_ACCOUNT_UNVERIFIED"});
  assert.equal(existsSync(adapterDir),false);
  assert.deepEqual(readFileSync(file),Buffer.from(data));
}

test("六个专家候选独立解压运行，团队共享相同指令和脚本，客服不附带写工具", () => {
  const tmp = mkdtempSync(join(tmpdir(), "kiwi-experts-"));
  try {
    const out = join(tmp, "candidates");
    const summary = buildChatExperts(out);
    assert.equal(summary.platform_skill_linked, false);
    assert.equal(existsSync(join(out, "industry-config.platform-import.json")), false);
    assert.deepEqual(
      [summary.modes, summary.scenes, summary.templates, summary.experts.length],
      [4, 20, 105, 6],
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
      if (["kiwi-onboarding-advisor", "kiwi-launch-team"].includes(manifest.name)) {
        assert.equal(item.deployment, "host-only");
        assert.equal(item.scripts["skills/kiwi-store/scripts/merchant.mjs"], summary.cli_sha256);
        assert.ok(!existsSync(join(dir, "skills/kiwi-cloud-deploy")));
        const modified = join(tmp, "unexpected-" + item.file);
        writeFileSync(join(dir, "unexpected.mjs"), "// test");
        execFileSync("zip", ["-q", "-r", modified, "."], { cwd: dir });
        assert.throws(() => verifyAdvisorArchive(modified, join(dir, "skills/kiwi-store")), /未登记的脚本/);
        rmSync(join(dir, "unexpected.mjs"));
      }
      validateChatCard(manifest);
      assert.deepEqual(manifest.dependencies, manifest.name === "kiwi-cs-coach" ? undefined : { connectors: ["kiwi-merchant"] });
      assert.ok(!existsSync(join(dir,"skills/kiwi-merchant-cs-prep")));
      if (manifest.name !== "kiwi-cs-coach") {
        const missing = structuredClone(manifest);
        delete missing.dependencies;
        assert.throws(()=>validateChatCard(missing), /连接器声明/);
      }
      assert.equal(existsSync(join(dir,".mcp.json")),false);
      assert.deepEqual(manifest.defaultInitPrompt,manifest.quickPrompts[0]);
      for (const img of [manifest.avatar,...(manifest.members??[]).map(m=>m.avatar)]) {
        const bytes=readFileSync(join(dir,img));
        assert.equal(bytes.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
        assert.equal(bytes.readUInt32BE(16),512);
        assert.equal(bytes.readUInt32BE(20),512);
        assert.ok(bytes.length<=500_000);
      }
      assert.equal(manifest.expertType === "team" ? 6 : 1, manifest.agents.length);
      assert.equal(
        manifest.skills.includes("./skills/kiwi-store"),
        manifest.name !== "kiwi-cs-coach",
      );
      assert.ok(existsSync(join(dir, manifest.avatar)));
      for (const path of manifest.agents) {
        const agent = readFileSync(join(dir, path), "utf8");
        assert.doesNotMatch(agent, old);
        assert.doesNotMatch(agent,/^tools:/m);
        if (path.endsWith("/kiwi-cs-coach.md")) assert.doesNotMatch(agent,/kiwi-store|device recover|find_pending/);
        else assert.match(agent,/kiwi-merchant 连接器/);
        const prompt = agent.split("\n---\n")[1].split("\n\n").slice(1).join("\n\n");
        if (path.endsWith("/kiwi-insights-analyst.md")) {
          if (manifest.expertType !== "team") {
            assert.match(manifest.displayDescription.zh, /查原店或登记订单需授权/);
            assert.deepEqual(manifest.quickPrompts.map(item => item.zh.match(/我提供的(周报|待办|洽谈记录)/)?.[1]),
              ["周报", "待办", "洽谈记录"]);
          }
          assert.match(prompt, /只读指定材料，不运行 store，不连接店铺/);
          assert.match(prompt, /重叠周期不相加.*缺值不算零/);
          assert.match(prompt, /重复订单只计一次.*未登记不计入已登记合计/);
          assert.match(prompt, /按原单查回执，不重复登记/);
          assert.match(prompt, /停止受阻的查询或登记.*不交空模板.*不用样例或旧数代替/);
        }
        // Standalone ZIPs must never require a teammate they do not ship.
        if (manifest.expertType !== "team") {
          assert.doesNotMatch(prompt, /开通顾问|报价助理|运营分析师|客服教练|洽谈审批官|TeamCreate|SendMessage/);
          if (manifest.name !== "kiwi-cs-coach") {
            for (const command of ["plan-batch", "observe", "device"]) assert.ok(prompt.includes(command));
          }
        }
        if (prompts.has(path)) assert.equal(prompt, prompts.get(path));
        else prompts.set(path, prompt);
        for (const [, skill] of agent.matchAll(/^ {2}- (kiwi-[a-z-]+)$/gm))
          assert.ok(manifest.skills.includes("./skills/" + skill));
      }
      for (const skill of manifest.skills) {
        const guide = readFileSync(join(dir, skill, "SKILL.md"), "utf8");
        assert.doesNotMatch(guide, old);
        if (skill.endsWith("/kiwi-store")) {
          const header = guide.split("\n---\n")[0];
          for (const field of ["display_name", "display_name_en", "description_zh", "description_en"]) {
            assert.match(header, new RegExp("^" + field + ":[ \t]+\\S", "m"));
          }
          const cli = join(dir, skill, "scripts/merchant.mjs");
          assert.equal(sha(readFileSync(cli)), summary.cli_sha256);
          offlineCheck(cli,dir);
          assert.match(guide, /check-excel/);
          assert.match(guide, /本人同意.*find-store/);
          const openingGuide = readFileSync(join(dir, skill, "references/opening.md"), "utf8");
          assert.match(openingGuide, /find-store/);
          assert.match(openingGuide, /数据管理.*应用管理/);
          assert.match(openingGuide, /temporary_access_revoked/);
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
        const leadPath = "./agents/" + manifest.teamInfo.leadAgent + ".md";
        const coordinator = readFileSync(join(dir, leadPath), "utf8");
        assert.doesNotMatch(coordinator, /^skills:|scripts\/merchant|publish-excel/m);
        assert.match(coordinator, /TeamCreate.*subagent_type.*SendMessage/);
        assert.match(coordinator, /最终回复和文件.*成员编号/);
        assert.match(coordinator, /STORE_NOT_CONNECTED.*停止.*不探测端口/);
        assert.match(coordinator, /local_only.*本地检查/);
        assert.match(coordinator, /旧版未签名还价.*笔数与合计未知/);
        assert.match(coordinator, /\.\/output\/开店核对\.md.*全部受阻.*完整结论/);
        assert.match(readFileSync(join(dir, "skills/kiwi-store/SKILL.md"), "utf8"), /blocked.*停止.*交付文件/);
        assert.match(coordinator, /开店加上架只交开通顾问/);
        assert.match(coordinator, /单独查表只交报价助理/);
        for (const id of manifest.teamInfo.memberAgents) {
          assert.equal(coordinator.split("- " + id + "（").length, 2);
          assert.ok(manifest.agents.includes("./agents/" + id + ".md"));
        }
        const wrong = structuredClone(manifest);
        wrong.members.find(m => m.role === "member").role = "lead";
        assert.throws(() => teamCoordinator(wrong), /不匹配/);
        const missing = structuredClone(manifest);
        missing.teamInfo.memberAgents[0] = "unknown-agent";
        assert.throws(() => teamCoordinator(missing), /不匹配/);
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

test("经营模式的 12 个客服模板只生成草稿，5 个经营场景保留原店核对", () => {
  const pilot = createChatPilot(local, synthetic);
  const support = ["cap-faq", "cap-scripts", "cap-mock"];
  const forbidden = /kiwi-store|plan-batch|questions|\bmanage\b|\border\b|\bdevice\b|\bobserve\b|登记线下订单/;
  for (const config of [createChatPreview(local), pilot, renderPlatformChat(platform, pilot)]) {
    const mode = modes(config).find(m => m.modeId === "insights");
    assert.doesNotMatch(mode.systemPromptAppend, forbidden);
    const drafts = mode.scenes.filter(s => support.includes(s.id));
    assert.equal(drafts.length, 3);
    assert.equal(drafts.flatMap(s => s.templates).length, 12);
    for (const scene of drafts) {
      const text = scene.systemPromptAppend;
      assert.doesNotMatch(text, forbidden);
      assert.match(text, /kiwi-merchant-cs-prep/);
      assert.match(text, /不查店、不写入店铺、不对外发送/);
      if (scene.id === "cap-mock") assert.match(text, /模拟买家追问/);
      if (scene.id === "cap-scripts") assert.match(text, /审阅回复/);
    }
    const operations = mode.scenes.filter(s => !support.includes(s.id));
    assert.equal(operations.length, 5);
    for (const s of operations) {
      assert.match(s.systemPromptAppend, /核对店主身份/);
      assert.match(s.systemPromptAppend, /kiwi-store/);
      assert.doesNotMatch(s.systemPromptAppend, /kiwi-merchant-cs-prep/);
    }
  }
  const supportExpert = buildMarketCandidate(market, pilot, synthetic).experts.find(e => e.categoryId === "cat-service");
  assert.match(supportExpert.systemPrompt, /不查店、不写入店铺、不对外发送/);
  assert.doesNotMatch(supportExpert.systemPrompt, forbidden);
});

test("客服场景错绑、缺失或混入经营技能时，停止生成平台候选", () => {
  const mixed = config => modes(config).find(m => m.modeId === "insights");
  const localChange = structuredClone(local);
  const source = mixed(localChange);
  source.scenes.find(s => s.id === "cap-faq").expertId = source.scenes.find(s => s.id === "cap-overview").expertId;
  assert.throws(() => createChatPreview(localChange), /客服场景关联/);
  const missing = structuredClone(platform);
  mixed(missing).skills = [];
  assert.throws(() => renderPlatformChat(missing, createChatPreview(local)), /客服技能关联/);
  const conflicting = createChatPilot(local, synthetic);
  mixed(conflicting).scenes.find(s => s.id === "cap-mock").systemPromptAppend += " kiwi-store";
  assert.throws(() => renderPlatformChat(platform, conflicting), /客服场景混入/);
  const drifted = structuredClone(market);
  drifted.experts.find(e => e.categoryId === "cat-service").skillIds.push("os_1234567890abcdef");
  assert.throws(() => buildMarketCandidate(drifted, createChatPreview(local)), /客服教练技能/);
});

test("提交 V8 前回读的 1.8.3 与旧版映射到同一会话配置，保留全部专家、图标和授权", () => {
  const v8Path = join(root, "import/industry-config.1.8.3.json");
  assert.equal(sha(readFileSync(v8Path)), "ccdf6b6d93e451583e8046651ff5c7d573f6cf4c549f9fe153c2e6a90d2f345f");
  const v8 = read(v8Path);
  const before = structuredClone(v8);
  for (const candidate of [createChatPreview(local), createChatPilot(local, synthetic)]) {
    const output = renderPlatformChat(v8, candidate);
    assert.deepEqual(output, renderPlatformChat(platform, candidate));
    for (const key of ["templateId", "version", "brand", "models", "jointAuth", "authConfig"])
      assert.deepEqual(output[key], before[key]);
    let total = 0;
    for (const mode of modes(output)) {
      const original = modes(before).find(m => m.modeId === mode.modeId);
      assert.equal(mode.icon, original.icon);
      for (const scene of mode.scenes) {
        const src = original.scenes.find(s => s.id === scene.id);
        assert.deepEqual(scene.expert, src.expert);
        assert.equal(scene.icon, src.icon);
        assert.deepEqual(scene.templates.map(t => t.id), src.templates.map(t => t.id));
        total += scene.templates.length;
      }
    }
    assert.equal(total, 105);
  }
  assert.deepEqual(v8, before);
});
