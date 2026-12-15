#!/usr/bin/env node
/**
 * 把本仓生成器输出转换为 WorkBuddy 平台「导入 industry-config.json」可接受的格式。
 *
 * 平台导出格式与本仓生成器格式不同：平台用 i18n key、品牌字段、平台图标 URL、
 * 专家实例 ID；本仓用直接文本和 oe_/os_ 资产 ID。直接上传本仓 industry-config.json
 * 会被平台静默忽略。本脚本以平台导出为模板，只替换可对齐的文本字段，保留平台
 * 专属字段（templateId/version/brand.logo/icons/expert 关联）。
 *
 * 用法：
 *   node scripts/export-workbuddy-config.mjs \
 *     --base <fresh-platform-export.json> --icon-dir <downloaded-icons> \
 *     --local platform/out/industry-config.json \
 *     --out platform/out/industry-config.platform-import.json --onboarding-refresh
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_BASE = path.join(
  repoRoot,
  "integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/platform-export/2026-11-24/industry-config.json",
);
export const DEFAULT_LOCAL = path.join(
  repoRoot,
  "integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/out/industry-config.json",
);

const clone = (value) => JSON.parse(JSON.stringify(value));
const homeItem = (config) =>
  (config?.ui?.nav?.items ?? []).find((item) => item.id === "home") ?? config?.ui?.nav?.items?.[0];

function setI18n(industry, key, zh, en) {
  const source = industry.i18n?.source ?? {};
  source["zh-CN"] ??= {};
  source.en ??= {};
  if (zh !== undefined) source["zh-CN"][key] = zh;
  if (en !== undefined) source.en[key] = en;
}

function requireField(value, label) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`缺少 ${label}`);
  return value;
}

// Scenes covered by the SKU import and draft guidance in the onboarding refresh.
const QUOTE_REFRESH_SCENES = new Set(["cap-products", "cap-import", "cap-copy"]);

// Reorder shared scene IDs at their current slots so platform-only scenes stay in place.
function orderSharedScenes(baseScenes, localScenes) {
  const baseById = new Map(baseScenes.map((scene) => [scene.id, scene]));
  const ordered = localScenes.map((scene) => baseById.get(scene.id)).filter(Boolean);
  let index = 0;
  return baseScenes.map((scene) => localScenes.some((local) => local.id === scene.id)
    ? ordered[index++]
    : scene);
}

export function convertToPlatformImport(base, local, { onSkip, onboardingRefresh = false } = {}) {
  // base 独有（本地已删除）的模式/胶囊/模板会被跳过：导入包保留平台旧文案。
  // 这是合法操作，但必须让调用方看见，不能静默——否则「发布物里带已删除内容」
  // 没有任何提示。
  const skip = (label) => {
    onSkip?.(label);
  };
  const output = clone(base);
  const baseHome = homeItem(output);
  const localHome = homeItem(local);
  if (!baseHome || !localHome) throw new Error("配置缺少 home item");

  if (!onboardingRefresh) {
    const localHeader = localHome.config?.header ?? {};
    const headerTitle = requireField(localHeader.title, "local header.title");
    const headerTitleEn = requireField(localHeader.titleEn, "local header.titleEn");
    const brandZh = headerTitle.split(/[·|]/)[0]?.trim() || headerTitle;
    const brandEn = headerTitleEn.split(/[·|]/)[0]?.trim() || headerTitleEn;
    setI18n(output, "home.header.title", headerTitle, headerTitleEn);
    setI18n(output, "brand.title", brandZh, brandEn);
    if (baseHome.config.header) baseHome.config.header.title = "home.header.title";
    if (output.brand) output.brand.title = "brand.title";

    const localChat = local.ui?.chatInput?.placeholder;
    if (typeof localChat === "string" && localChat.trim()) {
      // zh 写了而 en 不写，导入包的英文占位符会停留在平台旧文案（zh/en 不一致
      // 随包发布）。英文占位符是必填源字段，缺失直接报错而不是悄悄保留旧值。
      const localChatEn = local.ui?.chatInput?.placeholderEn;
      if (typeof localChatEn !== "string" || localChatEn.trim() === "") {
        throw new Error("缺少 local ui.chatInput.placeholderEn（英文输入框占位符）");
      }
      setI18n(output, "home.chatInput.placeholder", localChat, localChatEn);
    }

    if (output.authConfig && local.authConfig?.capabilityDescription !== undefined) {
      output.authConfig.capabilityDescription = local.authConfig.capabilityDescription;
    }
  }

  const localModes = new Map(
    (localHome.config?.modes?.items ?? []).map((mode) => [mode.modeId, mode]),
  );
  for (const baseMode of baseHome.config?.modes?.items ?? []) {
    const isOnboarding = baseMode.modeId === "onboarding";
    if (onboardingRefresh && !isOnboarding && baseMode.modeId !== "catalog") continue;
    const localMode = localModes.get(baseMode.modeId);
    if (!localMode) {
      skip(`modes.${baseMode.modeId}`);
      continue;
    }
    baseMode.systemPromptAppend = localMode.systemPromptAppend ?? "";
    if (onboardingRefresh && isOnboarding) {
      // Reuse the already attached catalog skill. Preserve all platform-only bindings.
      const productSkillId = "os_32c612d72d2c3bcd";
      const source = baseHome.config.modes.items.find(mode => mode.modeId === "catalog");
      const alreadyAttached = source?.skills?.some(skill => skill.id === productSkillId);
      const requested = localMode.skills?.some(skill => skill.id === productSkillId);
      if (requested && !baseMode.skills?.some(skill => skill.id === productSkillId)) {
        if (!alreadyAttached) throw new Error("请先核对商品报价模式的导入技能绑定。");
        baseMode.skills = [...(baseMode.skills ?? []), {id: productSkillId}];
      }
    }
    if (!onboardingRefresh) {
      if (Array.isArray(localMode.skills) && localMode.skills.length > 0) {
        baseMode.skills = localMode.skills.map((skill) => ({ id: skill.id }));
      } else {
        delete baseMode.skills;
      }
      setI18n(output, baseMode.title, localMode.title, localMode.titleEn);
    }
    if (!onboardingRefresh || isOnboarding) {
      baseMode.scenes = orderSharedScenes(baseMode.scenes ?? [], localMode.scenes ?? []);
    }

    const localScenes = new Map((localMode.scenes ?? []).map((scene) => [scene.id, scene]));
    for (const baseScene of baseMode.scenes ?? []) {
      if (onboardingRefresh && !isOnboarding && !QUOTE_REFRESH_SCENES.has(baseScene.id)) continue;
      const localScene = localScenes.get(baseScene.id);
      if (!localScene) {
        skip(`modes.${baseMode.modeId}.scenes.${baseScene.id}`);
        continue;
      }
      if (!onboardingRefresh || localScene.systemPromptAppend !== undefined) {
        baseScene.systemPromptAppend = localScene.systemPromptAppend ?? "";
      }
      setI18n(output, baseScene.title, localScene.title, localScene.titleEn);

      const localTemplates = new Map(
        (localScene.templates ?? []).map((template) => [template.id, template]),
      );
      for (const baseTemplate of baseScene.templates ?? []) {
        const localTemplate = localTemplates.get(baseTemplate.id);
        if (!localTemplate) {
          skip(`modes.${baseMode.modeId}.scenes.${baseScene.id}.templates.${baseTemplate.id}`);
          continue;
        }
        setI18n(
          output,
          baseTemplate.title,
          localTemplate.title,
          localTemplate.titleEn,
        );
        setI18n(
          output,
          baseTemplate.prompt,
          localTemplate.prompt,
          localTemplate.promptEn,
        );
      }
    }
  }

  return output;
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => {
    const index = args.indexOf(name);
    const next = index >= 0 ? args[index + 1] : undefined;
    // 下一个参数以 -- 开头说明少传了值，宁可报用法错误。
    return next !== undefined && !next.startsWith("--") ? next : undefined;
  };
  const basePath = value("--base") ?? DEFAULT_BASE;
  const localPath = value("--local") ?? DEFAULT_LOCAL;
  const outPath = value("--out");
  if (!outPath) {
    console.error(
      "用法：node scripts/export-workbuddy-config.mjs --base <平台导出 industry-config.json> --local <本仓生成 industry-config.json> --out <输出文件> --icon-dir <平台图标回读目录>",
    );
    process.exit(2);
  }
  const converted = convertToPlatformImport(
    JSON.parse(readFileSync(basePath, "utf8")),
    JSON.parse(readFileSync(localPath, "utf8")),
    { onboardingRefresh: args.includes("--onboarding-refresh"), onSkip: (label) => console.warn(`警告：平台侧存在但本地已删除，导入包保留平台旧文案：${label}`) },
  );
  const { verifyIconBindings } = await import(
    "../integrations/hosts/workbuddy/kiwi-merchant-buddy/platform/review-icons.mjs"
  );
  verifyIconBindings(converted, value("--icon-dir"));
  writeFileSync(outPath, `${JSON.stringify(converted, null, 2)}\n`);
  console.log(`已生成平台导入格式：${outPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
