import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ICONS } from "../kiwi-merchant-buddy/platform/build-platform-pack.mjs";
import { platformIcon, verifyIconBindings } from "../kiwi-merchant-buddy/platform/review-icons.mjs";
import { createChatPilot, createChatPreview, merchantEditorConfig, renderPlatformChat } from "../kiwi-merchant-buddy/platform/chat-pilot.mjs";
import { buildChatExperts } from "../kiwi-merchant-buddy/platform/package-chat-experts.mjs";

const root = new URL("../kiwi-merchant-buddy/platform/", import.meta.url);
const json = name => JSON.parse(readFileSync(new URL(name, root)));
const v8 = json("import/industry-config.1.8.3.json");
const source = json("out/industry-config.json");
const modes = config => config.ui.nav.items[0].config.modes.items;

test("all 30 mode and scene icons inherit text color, including embedded details", () => {
  assert.equal(Object.keys(ICONS).length, 30);
  for (const [name, svg] of Object.entries(ICONS)) {
    assert.match(svg, /fill="none" stroke="currentColor"/, name);
    assert.match(svg, /prefers-color-scheme:dark.*svg:root\{color:white\}/, name);
    assert.doesNotMatch(svg, /#|rgb\(|hsl\(|style=/i, name);
    assert.equal(svg.match(/\b(?:stroke|fill)=/g).length, 2, name);
  }
});

test("formal outputs reject stale CDN icons and require an exact per-slot readback", t => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-icons-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "stale");
  assert.throws(() => buildChatExperts(out, {storeSkillId: "os_0000000000000001"}), /V8 彩色图标/);
  const draft = renderPlatformChat(v8, createChatPreview(source));
  assert.throws(() => verifyIconBindings(draft, dir), /V8 彩色图标/);
  const items = modes(draft).flatMap(m => [m, ...m.scenes]);
  for (const [i, item] of items.entries()) {
    const file = "00000000-0000-0000-0000-" + String(i).padStart(12, "0") + ".svg";
    item.icon = new URL(file, item.icon).href;
    const upload = platformIcon(item.iconFileName);
    assert.equal(upload.replace('width="48" height="48"', 'width="16" height="16"'), ICONS[item.iconFileName]);
    writeFileSync(join(dir, file), upload);
  }
  assert.throws(() => verifyIconBindings(draft), /回读目录/);
  assert.equal(verifyIconBindings(draft, dir), 30);
  const firstFile = join(dir, new URL(items[0].icon).pathname.split("/").at(-1));
  writeFileSync(firstFile, ICONS[items[0].iconFileName]);
  assert.throws(() => verifyIconBindings(draft, dir), /内容不匹配/);
  writeFileSync(firstFile, platformIcon(items[0].iconFileName));
  // The positive fixture uses synthetic links and never leaves this temp directory.
  const base = join(dir, "base.json");
  const exportPath = join(dir, "reviewed.json");
  const fixture = structuredClone(v8);
  for (const item of modes(fixture).flatMap(m => [m, ...m.scenes])) {
    item.icon = items.find(i => i.iconFileName === item.iconFileName).icon;
  }
  writeFileSync(base, JSON.stringify(fixture));
  execFileSync(process.execPath, [
    fileURLToPath(new URL("chat-pilot.mjs", root)), base, "os_ae48e2d5c43986ff",
    exportPath, "--icon-dir", dir,
  ]);
  const rendered = JSON.parse(readFileSync(exportPath));
  assert.equal(verifyIconBindings(rendered, dir), 24);
  const store = "skill_2132674445764964352";
  assert.deepEqual(modes(rendered).map(m => m.skills.map(s => s.id)), [
    [store], [store], ["skill_2103028631715672064", store], [store],
  ]);
  for (const key of ["authConfig", "jointAuth", "models", "templateId", "brand"])
    assert.deepEqual(rendered[key], v8[key]);
  const first = items[0].icon;
  items[0].icon = items[1].icon;
  assert.throws(() => verifyIconBindings(draft, dir), /内容不匹配/);
  items[0].icon = first;
  items[1].iconFileName = items[2].iconFileName;
  assert.throws(() => verifyIconBindings(draft, dir), /图标位置/);
  items[1].iconFileName = items[1].id + ".svg";
  items[1].icon = first;
  assert.throws(() => verifyIconBindings(draft, dir), /地址无效或重复/);
  items[1].icon = "https://example.invalid/icon.svg";
  assert.throws(() => verifyIconBindings(draft, dir), /地址无效或重复/);
});

test("editor exports reject unmapped, missing, duplicate and misplaced skills", () => {
  const draft = renderPlatformChat(v8, createChatPilot(source, "os_ae48e2d5c43986ff"));
  const copy = structuredClone(draft);
  merchantEditorConfig(draft);
  assert.deepEqual(draft, copy);
  for (const bad of [
    [], [{id: "os_0000000000000001"}], [...modes(draft)[0].skills, ...modes(draft)[0].skills],
    modes(draft)[2].skills,
  ]) {
    const changed = structuredClone(draft);
    modes(changed)[0].skills = bad;
    assert.throws(() => merchantEditorConfig(changed), /重新核对技能关联/);
  }
  modes(copy)[2].skills = [modes(copy)[0].skills[0], modes(copy)[0].skills[0]];
  assert.throws(() => merchantEditorConfig(copy), /重新核对技能关联/);
});

test("simulation, store settings, reporting and order actions have distinct routes", () => {
  const draft = renderPlatformChat(v8, createChatPreview(source));
  const zh = draft.i18n.source["zh-CN"];
  const scenes = modes(draft).flatMap(m => m.scenes);
  const titles = title => scenes.find(s => zh[s.title] === title).templates.map(t => zh[t.title]);
  assert.deepEqual(titles("试算报价"), ["试一件商品", "按数量试算", "核对单位", "估算运费"]);
  assert.deepEqual(titles("我的店铺"), ["查看店铺", "查看商品", "收款方式", "店主微信"]);
  assert.ok(titles("订单与计划").includes("登记线下订单"));
  assert.deepEqual(titles("经营报告"), ["本周总结", "环比对比", "今日概况", "浏览变化"]);
  for (const m of modes(v8)) for (const old of m.scenes) {
    const current = scenes.find(s => s.id === old.id);
    assert.deepEqual(current.expert, old.expert);
    assert.deepEqual(current.templates.map(t=>t.id), old.templates.map(t=>t.id));
  }
});

test("expert CLI and host builds do not depend on the caller's directory", t => {
  const dir = mkdtempSync(join(tmpdir(), "kiwi-host-cwd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = fileURLToPath(new URL("../../kiwi-merchant-instance-stdio/", root));
  const version = JSON.parse(readFileSync(join(adapter, "connector-meta.json"))).version;
  const output = [adapter, dir].map((cwd, index) => {
    const out = join(dir, String(index));
    execFileSync(process.execPath, [join(adapter, "package-candidate.mjs"), "--out-dir", out], { cwd });
    const tgz = join(out, "harrylabsj-kiwi-workbuddy-adapter-candidate-" + version + ".tgz");
    const extract = name => execFileSync("tar", ["-xOf", tgz, "package/" + name], {maxBuffer: 16 * 1024 * 1024});
    return [extract("cli.mjs"), extract("opening-host.mjs")];
  });
  assert.deepEqual(output[0], output[1]);
});
