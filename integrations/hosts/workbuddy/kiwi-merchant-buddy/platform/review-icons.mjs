import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homeIcons } from "./merchant-home.mjs";
import { ICONS } from "./build-platform-pack.mjs";

// The editor requires a 48px upload. The app displays the same paths and
// stroke at 16px. Keep the 48-unit viewBox and change only the outer size.
export function platformIcon(name) {
  const svg = ICONS[name];
  const size = 'width="16" height="16" viewBox="0 0 48 48"';
  if (!svg?.includes(size)) throw Error("图标尺寸不符合预览约定 " + name);
  return svg.replace(size, 'width="48" height="48" viewBox="0 0 48 48"');
}

function slots(config) {
  const modes = config.ui.nav.items.find(i => i.id === "home").config.modes.items;
  return modes.flatMap(m => [
    { id: "mode-" + m.modeId, item: m },
    ...m.scenes.map(item => ({ id: item.id, item })),
  ]);
}

// Platform exports carry URLs. Local SVG names alone cannot establish what the
// client loads. Compare each saved public CDN response with the generated SVG.
const legacy = JSON.parse(readFileSync(new URL("./import/industry-config.1.8.3.json", import.meta.url)));
const rejected = new Set(slots(legacy).map(({ item }) => item.icon));
const cdn = "https://codebuddy-platform-1258344699.cos.accelerate.myqcloud.com/public/common/buddy_menu_config/";
export function verifyIconBindings(config, iconDir) {
  const remaining = new Set(slots(config).length === homeIcons.length ? homeIcons : Object.keys(ICONS));
  const seen = new Set();
  for (const { id, item } of slots(config)) {
    const name = id + ".svg";
    if (item.iconFileName !== name || !remaining.delete(name))
      throw Error("图标位置不匹配或重复 " + name);
    const url = item.icon;
    if (rejected.has(url)) throw Error("仍引用 V8 彩色图标 " + name);
    const path = typeof url === "string" && url.startsWith(cdn) ? url.slice(cdn.length) : "";
    const file = /^[a-f0-9-]{36}\/([a-f0-9-]{36}\.svg)$/.exec(path)?.[1];
    if (!file || seen.has(file)) throw Error("图标地址无效或重复 " + name);
    seen.add(file);
    if (!iconDir) throw Error("缺少平台图标回读目录 --icon-dir");
    const actual = readFileSync(join(iconDir, file), "utf8");
    if (actual.trim() !== platformIcon(name)) throw Error("平台图标内容不匹配 " + name);
  }
  if (remaining.size) throw Error("缺少平台图标 " + [...remaining].join(", "));
  return seen.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , option, dir] = process.argv;
  if (option !== "--write-upload-icons" || !dir || process.argv.length !== 4)
    throw Error("需要 --write-upload-icons <新目录>");
  mkdirSync(dir, {mode:0o700});
  for (const name of Object.keys(ICONS)) {
    writeFileSync(join(dir, name), platformIcon(name) + "\n", {flag:"wx"});
  }
}
