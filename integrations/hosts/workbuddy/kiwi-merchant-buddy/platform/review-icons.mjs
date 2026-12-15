import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ICONS } from "./build-platform-pack.mjs";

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
  const remaining = new Set(Object.keys(ICONS));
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
    if (actual.trim() !== ICONS[name]) throw Error("平台图标内容不匹配 " + name);
  }
  if (remaining.size) throw Error("缺少平台图标 " + [...remaining].join(", "));
  return seen.size;
}
