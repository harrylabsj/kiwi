/** Build local WorkBuddy candidates separately from released plugins and platform exports. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { merchantHome, homeMarket } from "./merchant-home.mjs";
import { verifyIconBindings } from "./review-icons.mjs";
import { createChatPreview, createChatPilot, merchantEditorConfig, renderPlatformChat } from "./chat-pilot.mjs";
import { roles, lead, candidateVersion, buildMarketCandidate, teamCoordinator } from "./chat-experts.mjs";

const root = fileURLToPath(new URL("./", import.meta.url));
const adapter = resolve(root, "../../kiwi-merchant-instance-stdio");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const source = (role) => resolve(root, "../experts", role.name + "-" + role.version);
const oldGuide =
  /工作台|商家后台|手动配对|配对码|发布名片|kiwi-cloud-deploy|kiwi-product-import|workbench|pairing code|merchant dashboard|first-product\.mjs|--handoff/i;
function add(dir, path, content) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  if (typeof content === "string" && oldGuide.test(content)) throw Error("仍含旧版指引 " + path);
  writeFileSync(file, content, { flag: "wx" });
}
const put = (dir, path, obj) => add(dir, path, JSON.stringify(obj, null, 2) + "\n");
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const bundle = (dir, file) => execFileSync("zip", ["-q", "-X", "-r", file, "."], { cwd: dir });
function addSkills(dir, skills, store) {
  if (skills.has("kiwi-store")) {
    const refs = ["opening", "excel", "products", "reception", "activity", "account"].map(
      (name) => "references/" + name + ".md",
    );
    for (const file of ["SKILL.md", "scripts/merchant.mjs", "LICENSE", ...refs]) {
      const contents = readFileSync(join(store, file), file.endsWith(".md") ? "utf8" : null);
      add(dir, "skills/kiwi-store/" + file, contents);
    }
  }
  if (skills.has("kiwi-quote-check")) {
    const src = join(source(roles[1]), "skills/kiwi-quote-check");
    const guide = readFileSync(join(src, "SKILL.md"), "utf8").replace("或修改工作台", "或修改店铺");
    add(dir, "skills/kiwi-quote-check/SKILL.md", guide);
    add(
      dir,
      "skills/kiwi-quote-check/scripts/check.mjs",
      readFileSync(join(src, "scripts/check.mjs")),
    );
  }
}
// Market fields follow the WorkBuddy expert and expert-team formats.
// Keep the existing platform export, released plugins and auth settings intact.
const artwork = new Map([
  ["kiwi-launch-team", "merchant-catalog-preflight"],
  ["kiwi-launch-team-lead", "merchant-trade-link-check"],
  ["kiwi-onboarding-advisor", "kiwi-cloud-deploy"],
  ["kiwi-catalog-assistant", "kiwi-product-import"],
  ["kiwi-insights-analyst", "merchant-operations-insights"],
  ["kiwi-cs-coach", "kiwi-merchant-cs-prep"],
  ["kiwi-negotiation-officer", "merchant-approval-brief"],
]);

export function validateChatCard(manifest) {
  const bilingual = (value) => ["zh", "en"].every(
    (key) => typeof value?.[key] === "string" && value[key].trim().length > 0,
  );
  if (manifest.plugin !== manifest.name ||
      ![manifest.displayName, manifest.profession, manifest.displayDescription].every(bilingual))
    throw Error("专家卡片缺少名称或双语资料");
  const length = Array.from(manifest.displayDescription.zh).length;
  if (length < 40 || length > 50) throw Error("专家中文简介应为 40 至 50 字");
  for (const key of ["tags", "quickPrompts"]) {
    const values = manifest[key];
    if (!Array.isArray(values) || values.length !== 3 || !values.every(bilingual) ||
        ["zh", "en"].some(lang => new Set(values.map(value => value[lang].trim())).size !== 3))
      throw Error(key + " 需要三个不同的双语条目");
  }
  for (const lang of ["zh", "en"]) {
    if (manifest.defaultInitPrompt?.[lang] !== manifest.quickPrompts[0][lang])
      throw Error("首次提示与第一条快捷提示不一致");
    if (manifest.expertType === "team" && manifest.profession[lang] !== manifest.displayName[lang])
      throw Error("专家团名称和职称不一致");
  }
  const store = manifest.skills?.includes("./skills/kiwi-store");
  const expected = store ? { connectors: ["kiwi-merchant"] } : undefined;
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify(expected))
    throw Error("专家的目录连接器声明与经营能力不一致");
}

function chatAvatar(id) {
  const name = artwork.get(id);
  if (!name) throw Error("缺少角色头像");
  const bytes = readFileSync(join(root, "../avatars/skills", name + ".png"));
  if (bytes.length < 24 || bytes.length > 500_000 ||
      bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      bytes.toString("ascii", 12, 16) !== "IHDR" ||
      bytes.readUInt32BE(16) !== 512 || bytes.readUInt32BE(20) !== 512)
    throw Error("专家头像应为 512×512 的 PNG，大小不超过 500 KB");
  return bytes;
}

// The archived advisor shared its entire deployment skill with a separate
// asset. In chat the host owns deployment. Check the actual ZIP, not just
// the list of skills requested by the candidate builder.
export function verifyAdvisorArchive(archive, store) {
  return verifyAdvisorContents(archive, readFileSync(join(store, "scripts/merchant.mjs")));
}

// The release index only has the final standalone skill ZIP, not the build directory.
export function verifyAdvisorContents(archive, merchantBytes) {
  const read = name => execFileSync("unzip", ["-p", archive, name], { maxBuffer: 16 * 1024 * 1024 });
  const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
    .trimEnd().split("\n").filter(name => !name.endsWith("/"));
  const card = JSON.parse(read(".codebuddy-plugin/plugin.json"));
  const team = card.name === "kiwi-launch-team";
  const required = ["kiwi-store", "kiwi-quote-check"];
  validateChatCard(card);
  const paths = required.map(name => "./skills/" + name).sort();
  if ((!team && card.name !== "kiwi-onboarding-advisor") ||
      JSON.stringify([...card.skills].sort()) !== JSON.stringify(paths) ||
      new Set(entries).size !== entries.length ||
      entries.some(name => name.includes("kiwi-cloud-deploy") ||
        (name.startsWith("skills/") && !required.includes(name.split("/")[1]))))
    throw Error("开通顾问技能清单或归档内容不匹配");
  const scripts = new Map([
    ["skills/kiwi-store/scripts/merchant.mjs", merchantBytes],
    ["skills/kiwi-quote-check/scripts/check.mjs", readFileSync(join(source(roles[1]), "skills/kiwi-quote-check/scripts/check.mjs"))],
  ]);
  if (entries.some(name => (name.includes("/scripts/") || /\.(?:[cm]?js|py|sh)$/i.test(name)) && !scripts.has(name)))
    throw Error("专家包含未登记的脚本");
  for (const [name, bytes] of scripts) {
    if (!entries.includes(name) || !read(name).equals(bytes)) throw Error("技能脚本不匹配 " + name);
  }
  return Object.fromEntries([...scripts].map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")]));
}

function buildPlugin(spec, stage, out, store) {
  const team = spec === lead;
  const dir = join(stage, spec.name);
  const base = source(spec);
  const manifest = json(join(base, ".codebuddy-plugin/plugin.json"));
  if (manifest.name !== spec.name || manifest.version !== spec.version)
    throw Error("专家版本不一致");
  const specs = team ? [lead, ...roles] : [spec];
  const skills = new Set(specs.flatMap((s) => s.skills));
  const agents = specs.map((s) => (s === lead ? "kiwi-launch-team-lead" : s.name));
  if (
    manifest.agentName !== agents[0] ||
    (team && JSON.stringify(manifest.teamInfo.memberAgents) !== JSON.stringify(agents.slice(1)))
  )
    throw Error("团队角色不一致");
  manifest.version = candidateVersion;
  manifest.description = spec.en;
  manifest.displayDescription = { zh: spec.description, en: spec.en };
  manifest.defaultInitPrompt = spec.prompts[0];
  manifest.quickPrompts = spec.prompts;
  manifest.tags = spec.tags;
  // Declare the existing source in the platform-supported connection card.
  // The connector grants directory access only. Store permissions remain separate.
  const catalog = { connectors: ["kiwi-merchant"] };
  if (manifest.dependencies !== undefined && JSON.stringify(manifest.dependencies) !== JSON.stringify(catalog))
    throw Error("原专家连接器依赖已变更，请核对");
  manifest.skills = [...skills].map((s) => "./skills/" + s);
  if (skills.has("kiwi-store")) manifest.dependencies = catalog;
  else delete manifest.dependencies;
  validateChatCard(manifest);
  manifest.agents = agents.map((name) => "./agents/" + name + ".md");
  const avatars = new Map([[manifest.avatar, spec.name]]);
  for (const [index, role] of specs.entries()) {
    const id = agents[index];
    const member = team ? manifest.members.find((m) => m.id === id) : null;
    if (team && !member) throw Error("缺少团队成员");
    const avatar = member?.avatar ?? manifest.avatar;
    if (avatars.has(avatar) && avatars.get(avatar) !== id) throw Error("专家头像路径冲突");
    avatars.set(avatar, id);
    const header = [
      "---",
      "name: " + id,
      "description: " + JSON.stringify(role.en),
      "maxTurns: 50",
      "displayName: " + JSON.stringify(member?.name ?? manifest.displayName),
      "profession: " + JSON.stringify(member?.profession ?? manifest.profession),
      "avatar: " + avatar,
      ...(role === lead || !role.skills.length ? [] : ["skills:", ...role.skills.map((skill) => "  - " + skill)]),
      "---",
    ];
    const name = member?.name.zh ?? manifest.displayName.zh;
    const prompt = role === lead ? teamCoordinator(manifest) : role.prompt;
    add(dir, "agents/" + id + ".md", [...header, "", "# " + name, "", prompt, ""].join("\n"));
  }
  for (const [image, id] of avatars) {
    if (!/^avatars\/[\w-]+\.png$/.test(image)) throw Error("头像引用不合法");
    add(dir, image, chatAvatar(id));
  }
  if (team)
    for (const name of ["settings.json", "setting.json"])
      put(dir, name, { agent: manifest.agentName });
  put(dir, ".codebuddy-plugin/plugin.json", manifest);
  addSkills(dir, skills, store);
  add(
    dir,
    "README.md",
    "# " +
      manifest.displayName.zh +
      "\n\n" +
      spec.description +
      "\n\n项目来源 https://github.com/harrylabsj/kiwi · Apache-2.0。" +
      "\n\n" +
      (skills.has("kiwi-store")
        ? "需 Node.js 22.19 或更新版本。离线检查不读取店铺凭据，云端操作仅限原店已授权范围。开店依赖宿主提供可信部署和私有交接能力。"
        : "只根据商家提供的材料起草答复。") +
      "\n",
  );
  const filename = spec.name + "-" + candidateVersion + ".zip";
  const archive = join(out, filename);
  bundle(dir, archive);
  const scripts = team || spec === roles[0] ? verifyAdvisorArchive(archive, store) : undefined;
  return {
    name: manifest.displayName.zh,
    file: filename,
    sha256: hash(archive),
    ...(scripts && { scripts, deployment: "host-only" }),
    skills: [...skills],
  };
}

export function buildChatExperts(
  outDir,
  {
    // Local preview uses the 1.8.3 file matched to the Dec 12 round-trip.
    // CLI imports still require the actual target export and skill asset.
    platformBase = join(root, "import/industry-config.1.8.3.json"),
    storeSkillId,
    iconDir,
  } = {},
) {
  const out = resolve(outDir);
  if (existsSync(out)) throw Error("请使用新的候选目录，防止覆盖已有文件");
  const sourceConfig = json(join(root, "out/industry-config.json"));
  const industry =
    storeSkillId === undefined
      ? createChatPreview(sourceConfig)
      : createChatPilot(sourceConfig, storeSkillId);
  const translated = renderPlatformChat(json(platformBase), industry);
  if (storeSkillId) verifyIconBindings(translated, iconDir);
  const editorConfig = storeSkillId && merchantEditorConfig(translated);
  const market = buildMarketCandidate(json(join(root, "out/market.json")), industry, storeSkillId);
  const modes = industry.ui.nav.items.find((i) => i.id === "home").config.modes.items;
  const scenes = modes.flatMap((m) => m.scenes);
  if (
    scenes.length !== 26 ||
    new Set(scenes.map((s) => s.id)).size !== 26 ||
    scenes.some(
      (s) => !market.experts.some((e) => e.id === s.expertId && e.sceneIds.includes(s.id)),
    )
  )
    throw Error("未覆盖原场景");
  const visible = merchantHome(industry).ui.nav.items.find(i => i.id === "home").config.modes.items;
  mkdirSync(dirname(out), { recursive: true });
  const stage = mkdtempSync(join(dirname(out), ".kiwi-chat-"));
  try {
    const dest = join(stage, "candidate");
    mkdirSync(dest);
    const version = json(join(adapter, "connector-meta.json")).version;
    const skill = "kiwi-store-" + version + ".zip";
    const store = join(stage, "store");
    execFileSync(process.execPath, [
      join(adapter, "package-candidate.mjs"),
      "--out-dir",
      join(stage, "bundle"),
    ]);
    const archive = join(stage, "bundle", skill);
    execFileSync("unzip", ["-q", archive, "-d", store]);
    if (!readFileSync(join(store, "SKILL.md"), "utf8").includes("version: " + version + "\n"))
      throw Error("技能版本不一致");
    copyFileSync(archive, join(dest, skill), constants.COPYFILE_EXCL);
    const experts = [...roles, lead].map((role) => buildPlugin(role, stage, dest, store));
    const summary = {
      version: candidateVersion,
      store_version: version,
      store_sha256: hash(archive),
      cli_sha256: hash(join(store, "scripts/merchant.mjs")),
      platform_skill_linked: !!storeSkillId,
      modes: modes.length,
      scenes: visible.flatMap(m => m.scenes).length,
      templates: scenes.flatMap((s) => s.templates).length,
      experts,
    };
    put(dest, "manifest.json", summary);
    put(dest, "review.json", { local_preview: true, market: homeMarket(market, visible), modes: visible });
    if (editorConfig) put(dest, "industry-config.platform-import.json", editorConfig);
    add(
      dest,
      "README.md",
      [
        "# Kiwi 商家会话版 · 本地候选",
        "",
        "整包用于开发验收，不能直接作为单个插件导入。kiwi-launch-team 包含协调者和五位专家。也可单独测试五个角色包。专家与团队已内置各自使用的技能，无需重复安装。",
        "",
        "四位经营专家与团队使用 WorkBuddy 的 kiwi-merchant 连接器。客服教练只读商家提供的材料，不内嵌原客服技能。目录身份与原店权限分别核对。",
        "",
        "## 建议验收顺序",
        "",
        "1. 先说“只检查这份商品表”。核对原行号、重复项及空白库存，确认没有上传。",
        "2. 再说“帮我一键上云开店”。检查已有账号和应用识别。宿主未接通时应明确说明，不能新建重复店铺。",
        "3. 店主授权且原店已激活后，指定一个本地 .xlsx 或 UTF-8 .csv 发布，核对逐行结果、商品数和买家搜索。",
        "4. 始终区分试算、提交和最终回执。接待恢复和还价决定需店主设备签名。",
        "",
        "## 适用范围",
        "",
        "需要 Node.js 22.19 或更新版本及宿主允许的本地执行、文件访问权限。目录账号与实例授权各自核验。本地插件不会自行发起平台部署、收费或正式发布。",
        "review.json 是本地文案和路由预览。manifest.json 记录版本与校验值。正式发布前仍须核实平台技能、专家实例和应用归属，使用最新实际导出进行映射并在隔离店实测。",
        "",
      ].join("\n"),
    );
    renameSync(dest, out);
    return summary;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, ...flags] = process.argv.slice(2);
  if (
    !dir ||
    !(
      flags.length === 0 ||
      (flags.length === 6 &&
        flags[0] === "--platform-base" &&
        flags[2] === "--store-id" &&
        flags[3] && flags[4] === "--icon-dir" && flags[5])
    )
  )
    throw Error("需新目录，平台转换时另传 --platform-base 文件 --store-id 已核实资产 --icon-dir 图标回读目录");
  console.log(
    JSON.stringify(buildChatExperts(dir, { platformBase: flags[1], storeSkillId: flags[3], iconDir: flags[5] })),
  );
}
