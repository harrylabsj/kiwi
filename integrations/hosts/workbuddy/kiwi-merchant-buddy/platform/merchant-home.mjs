/** Map the verified original routes onto five merchant-facing
 * tasks per mode. The original export stays intact for later reconciliation. */
import assert from "node:assert/strict";

const sections = {
  onboarding: ["店铺", "Store", [
    ["cloud", "开店或找店", "Open or recover"],
    ["connect", "店铺设置", "Store settings", "email"],
    ["golive", "接待开关", "Reception"],
    ["register", "试算报价", "Try a quote"],
    ["upgrade", "版本更新", "Updates"],
  ]],
  catalog: ["商品", "Products", [
    ["products", "检查表格", "Check sheet"],
    ["import", "表格上架", "Publish sheet"],
    ["copy", "编辑商品", "Edit products", "search"],
    ["slots", "上下架", "Availability"],
    ["rules", "报价规则", "Pricing rules"],
  ]],
  insights: ["经营", "Operations", [
    ["overview", "订单与计划", "Orders and plans"],
    ["reports", "经营简报", "Reports", "followers"],
    ["hot-questions", "买家问询", "Buyer questions", "inquiries"],
    ["scripts", "客服草稿", "Draft replies", "faq"],
    ["mock", "模拟接待", "Practice replies"],
  ]],
  negotiation: ["洽谈", "Negotiations", [
    ["approvals", "待我审批", "Approvals"],
    ["observe", "洽谈跟进", "Follow-ups"],
    ["discount", "还价与条款", "Offers and terms", "rule-tuning"],
    ["agreement", "核对共识", "Review terms"],
    ["escalate", "转人工", "Handoff"],
  ]],
};
export const homeIcons = Object.entries(sections).flatMap(([id, [, , entries]]) =>
  ["mode-" + id + ".svg", ...entries.map(([scene]) => "cap-" + scene + ".svg")]);

const hints = {
  cloud: "已有店铺时先核对原店。开店不等于同意上架，只有明确要求并完成本人确认才发布。",
  products: "只检查指定表格，按原行号报告，不登录、不上传、不上架。不得因检查通过自动发布。",
  import: "只在店主明确要求发布或更新时操作。核对原店、文件和授权，结果不明只查原回执。",
  scripts: "只起草答复或整理常见问答。不访问店铺，不向买家发送，资料不足标明待核实。",
  "hot-questions": "查询实际买家问题和询价记录。只在店主确认单条回复后，才可供原买家查询。",
  approvals: "先列待办和时限。只查询不批准。每项决定须经店主本人签名并核对回执。",
  agreement: "核对双方确认的条件和未决项。洽谈共识不等于订单、付款或库存预留。",
};

function owner(scene) {
  return scene.expert?.id ?? scene.expertId;
}

export function merchantHome(config) {
  const result = structuredClone(config);
  const home = result.ui.nav.items.find(x => x.id === "home").config;
  const translations = result.i18n?.source;
  function label(item, field, zh, en) {
    if (translations?.["zh-CN"]) {
      const key = item[field];
      assert.ok(translations["zh-CN"][key] && translations.en[key], "缺少双语字段 " + key);
      translations["zh-CN"][key] = zh;
      translations.en[key] = en;
    } else {
      item[field] = zh;
      item[field + "En"] = en;
    }
  }
  label(home.header, "title", "Kiwi商家智能体 · 对话管店", "Kiwi Merchant Agent · Manage your store");
  label(result.ui.chatInput, "placeholder", "说说你想做什么，例如“只检查这份表”或“今天有哪些待办？”", "Try “Check this sheet only” or “What needs my attention today?”");
  const ids = new Set();
  assert.deepEqual(home.modes.items.map(m => m.modeId).sort(), Object.keys(sections).sort());
  for (const mode of home.modes.items) {
    const [zh, en, entries] = sections[mode.modeId];
    label(mode, "title", zh, en);
    const remaining = new Map(mode.scenes.map(s => [s.id, s]));
    assert.equal(remaining.size, mode.scenes.length);
    const take = id => {
      const scene = remaining.get("cap-" + id);
      assert.ok(scene && owner(scene), "缺少原场景或专家 " + id);
      remaining.delete(scene.id);
      return scene;
    };
    mode.scenes = entries.map(([id, title, titleEn, extra]) => {
      const scene = take(id);
      label(scene, "title", title, titleEn);
      if (extra) {
        const other = take(extra);
        assert.equal(owner(scene), owner(other), "禁止跨专家合并场景");
        if (translations?.["zh-CN"]) {
          // The editor derives localization keys from the surviving scene ID.
          for (const language of [translations["zh-CN"], translations.en]) delete language[other.title];
          for (const template of other.templates) {
            for (const field of ["title", "prompt"]) {
              const key = template[field];
              const target = "home.scenes." + scene.id + ".templates." + template.id + "." + field;
              for (const language of [translations["zh-CN"], translations.en]) {
                assert.ok(language[key] && !Object.hasOwn(language, target), "示例翻译缺失或冲突 " + key);
                language[target] = language[key];
                delete language[key];
              }
              template[field] = target;
            }
          }
        }
        scene.templates.push(...other.templates);
        if (other.systemPromptAppend && other.systemPromptAppend !== scene.systemPromptAppend)
          scene.systemPromptAppend += " " + other.systemPromptAppend;
      }
      if (hints[id]) scene.systemPromptAppend = hints[id] + " " + scene.systemPromptAppend;
      assert.ok(scene.templates.length >= 4 && scene.templates.length <= 10);
      for (const t of scene.templates) {
        assert.ok(t.id && !ids.has(t.id), "示例重复");
        ids.add(t.id);
      }
      return scene;
    });
    assert.equal(remaining.size, 0, "仍有未分配的原场景");
  }
  assert.equal(ids.size, 105);
  return result;
}

// The market lists original scene IDs, so derive its remaining routes from
// the already checked expert assignments, never from matching titles.
export function homeMarket(market, modes) {
  const result = structuredClone(market);
  const scenes = modes.flatMap(m => m.scenes);
  for (const expert of result.experts) {
    const links = scenes.filter(scene => owner(scene) === expert.id).map(scene => scene.id);
    assert.ok(links.length && links.every(id => expert.sceneIds.includes(id)));
    expert.sceneIds = links;
  }
  return result;
}
