#!/usr/bin/env node
/**
 * 买方技能副本一致性校验（双来源搜索 工作包 B5）。
 *
 * 背景：买方采购规则在多个宿主包里各有一份副本（主仓 `skills/kiwi-buyer/`、
 * Hermes 插件仓、WorkBuddy 专家包），**没有任何自动同步**（设计文档 §16.1 已指出）。
 * 双来源搜索引入了一批必须两端一致的语义（来源分区、`network_search` 状态映射、
 * 价格类型词表、外部候选边界），一旦只改其中一份就会静默分叉。
 *
 * 本校验做双向断言：
 *   1) 已支持双来源的副本必须含共享语义标记（按语言分别断言）；
 *   2) 尚未支持的副本必须显式标注「尚未支持双来源搜索」，且不得使用新词表；
 *   3) 未登记的买方技能副本（新增文件忘了纳入）直接失败。
 *
 * 跨仓副本（Hermes 插件仓）在本机存在时一并校验，缺席时跳过并提示——CI 的干净
 * 检出只覆盖仓内副本。telemetry 最小化：本校验不联网、不上报。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const failures = [];
const fail = (message) => {
  failures.push(message);
  console.error(`buyer-skill FAIL: ${message}`);
};

/** 双来源共享语义标记（语言中立部分：状态与价格类型词表必须逐字一致）。 */
const SHARED_TOKENS = [
  "Kiwi Network",
  "network_search",
  "completed",
  "no_match",
  "merchant_listed_price",
  "page_reference",
  "merchant_quoted",
  "to_be_quoted",
];

/** 已支持双来源的副本：来源分区 + 状态映射 + 价格类型词表。 */
const DUAL_SOURCE_FILES = [
  { path: "skills/kiwi-buyer/SKILL.md", lang: "zh" },
  { path: "integrations/hosts/workbuddy/kiwi-company-procurement-expert/agents/kiwi-company-procurement.md", lang: "zh" },
  { path: "integrations/hosts/workbuddy/kiwi-company-procurement-expert/skills/kiwi-company-source-and-quote/SKILL.md", lang: "zh" },
  {
    path: "integrations/hosts/workbuddy/kiwi-procurement-expert/agents/kiwi-procurement.md",
    lang: "zh",
  },
  {
    path: "integrations/hosts/workbuddy/kiwi-procurement-expert/skills/kiwi-source-and-quote/SKILL.md",
    lang: "zh",
  },
  {
    path: "integrations/hosts/workbuddy/online-shopping-assistant/SKILL.md",
    lang: "zh",
  },
  {
    path: "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/SKILL.md",
    lang: "zh",
  },
  { path: "integrations/hosts/openclaw/kiwi-buyer-openclaw/skills/kiwi-buyer/SKILL.md", lang: "zh" },
  // 跨仓（本机存在时校验；Hermes 插件仓与本仓同目录层级）。
  { path: "../hermes-plugin-kiwi/skills/kiwi-buyer/SKILL.md", lang: "en", optional: true },
  { path: "../hermes-plugin-kiwi/skills/kiwi-buyer/SKILL.zh-CN.md", lang: "zh", optional: true },
];

/** 已登记的专用技能：只承担边界规则，或按宿主设计只使用 Kiwi Network。 */
const BOUNDARY_FILES = [
  {
    path: "skills/kiwi-aily-sourcing/SKILL.md",
    require: ["kiwi_search", "Kiwi Network", "network_search", "completed", "no_match", "merchant_listed_price", "to_be_quoted", "不使用网页搜索"],
    forbid: ["kiwi_request_quotes", "kiwi_handoff", "page_reference", "merchant_quoted"],
  },
  {
    path: "integrations/hosts/workbuddy/kiwi-company-procurement-expert/skills/kiwi-company-compare-and-clarify/SKILL.md",
    require: ["kiwi_compare_quotes", "expected_offer_digest", "kiwi_negotiate"],
  },
  {
    path: "integrations/hosts/workbuddy/kiwi-company-procurement-expert/skills/kiwi-company-decision-and-handoff/SKILL.md",
    require: ["record_external_decision", "kiwi_get_procurement", "kiwi_handoff"],
  },
  {
    path: "integrations/hosts/workbuddy/kiwi-procurement-expert/skills/kiwi-compare-and-negotiate/SKILL.md",
    require: ["merchant_listed_price", "page_reference", "to_be_quoted", "kiwi_negotiate"],
  },
  {
    path: "integrations/hosts/workbuddy/kiwi-procurement-expert/skills/kiwi-agreement-handoff/SKILL.md",
    require: ["互联网电商", "Kiwi 商家身份"],
  },
];

/** 尚未支持双来源的副本：必须显式标注，且不得使用新词表。 */
const PENDING_FILES = [
  "integrations/hosts/deepseek-harness/SKILL.md",
  "integrations/plugins/kiwi-dsh-plugin/skills/kiwi-buyer/SKILL.md",
];

/**
 * 严格顺序副本：先完成并展示 Kiwi Network，再检索其他平台。
 *
 * 该顺序只保留给独立 WorkBuddy 技能 `online-shopping-assistant`（走随包 CLI
 * `scripts/kiwi-tool.mjs`）；网购助手专家 `haina-ecommerce-expert` 走内置
 * `kiwi-shopping-buyer` MCP，改为「后台并行、不阻塞首答」，单独在下方的
 * `PARALLEL_NONBLOCKING_FILES` 中做双向断言。
 */
const SEQUENTIAL_ORDER_FILES = [
  "integrations/hosts/workbuddy/online-shopping-assistant/SKILL.md",
];

/** 顺序标记与并行措辞；独立技能副本必须命中前者、不得命中后者。 */
const SEQUENTIAL_ORDER_MARKERS = {
  require: ["先 Kiwi，后其他平台"],
  forbid: ["或同轮并行"],
};

/**
 * 网购助手专家（haina-ecommerce-expert）的并行与不阻塞首轮断言：
 * - 开放选购改为 Kiwi 后台与其他平台并行；
 * - 准备中（PREPARATION_IN_PROGRESS）、慢、超时不等不轮询阻塞首答；
 * - 命中时单独列 Kiwi 栏并标注来源状态；
 * - 批量/本地/定制/议价任一场景主动推荐 Kiwi 询价，且绝不自动发送；
 * - 禁止回退到旧的阻塞式「先 Kiwi，后其他平台」口径。
 */
const PARALLEL_NONBLOCKING_FILES = [
  {
    path: "integrations/hosts/workbuddy/haina-ecommerce-expert/agents/haina-ecommerce-expert.md",
    require: [
      "直接用 `Read` 读取 `skills/online-shopping-assistant/SKILL.md`",
      "禁止先调用 `Skill` 工具按注册名加载",
      "kiwi-shopping-buyer",
      "并行",
      "PREPARATION_IN_PROGRESS",
      "不要等待、不要轮询重试、不要阻塞首轮答复",
      "单独列出 Kiwi Network 栏",
      "批量",
      "本地",
      "定制",
      "议价",
      "绝不自动发送",
    ],
    forbid: ["先 Kiwi，后其他平台", "展示 Kiwi 结果后再", "单品和批量都先用"],
  },
  {
    path: "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/SKILL.md",
    require: [
      "后台并行",
      "PREPARATION_IN_PROGRESS",
      "不阻塞首答",
      "单独列",
      "批量",
      "本地",
      "定制",
      "议价",
      "绝不自动发送",
    ],
    forbid: ["先 Kiwi，后其他平台", "展示 Kiwi 结果后再", "展示 Kiwi Network 结果后再", "不在 Kiwi 之前给出平台结论"],
  },
  {
    path: "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/references/output-format.md",
    require: [
      "单独列",
      "PREPARATION_IN_PROGRESS",
      "批量",
      "本地",
      "定制",
      "议价",
      "不自动发送",
    ],
    forbid: ["顺序固定为 Kiwi Network 在前、互联网电商在后"],
  },
  {
    path: "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/references/platform-research.md",
    require: [
      "并行检索",
      "PREPARATION_IN_PROGRESS",
      "KIWI_SEARCH_TIMEOUT",
      "不等待、不轮询阻塞首轮答复",
    ],
    forbid: ["先 Kiwi，后其他平台"],
  },
];

/**
 * 询价 reference 的入口必须与所在包的实际形态一致：
 * - 独立技能随包 `scripts/kiwi-tool.mjs`；
 * - 专家内嵌副本没有 scripts/，只能走内置 `kiwi-shopping-buyer` MCP。
 * 两份文件内容相近，但入口口径不能互换。
 */
const REFERENCE_ENTRY_FILES = [
  {
    path: "integrations/hosts/workbuddy/online-shopping-assistant/references/kiwi-inquiry-and-negotiation.md",
    require: ["scripts/kiwi-tool.mjs"],
    forbid: [],
  },
  {
    path: "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/references/kiwi-inquiry-and-negotiation.md",
    require: ["kiwi-shopping-buyer"],
    forbid: ["scripts/kiwi-tool.mjs"],
  },
];

/**
 * 网购助手（专家 prompt、内嵌技能/references 与独立技能同步副本）共享的
 * `kiwi_search` 查询词规范：只传核心品类/型号，保留型号数字，不带预算或价格区间，
 * 预算用于后续筛选核价。
 */
const SHOPPING_SEARCH_QUERY_FILES = [
  "integrations/hosts/workbuddy/haina-ecommerce-expert/agents/haina-ecommerce-expert.md",
  "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/SKILL.md",
  "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/references/platform-research.md",
  "integrations/hosts/workbuddy/haina-ecommerce-expert/skills/online-shopping-assistant/references/kiwi-inquiry-and-negotiation.md",
  "integrations/hosts/workbuddy/online-shopping-assistant/SKILL.md",
  "integrations/hosts/workbuddy/online-shopping-assistant/references/platform-research.md",
  "integrations/hosts/workbuddy/online-shopping-assistant/references/kiwi-inquiry-and-negotiation.md",
];

const SHOPPING_SEARCH_QUERY_TOKENS = [
  "kiwi_search",
  "核心品类",
  "保留型号数字",
  "不带预算或价格区间",
  "蓝牙耳机 800元以内",
  "蓝牙耳机",
  "后续筛选核价",
];

const REFERENCE_SHARED_TOKENS = [
  '保留型号数字，不带预算或价格区间',
  '`constraints.budget` 与 `constraints.target_unit_price` 都用 money 对象',
  '{"currency":"CNY","amount_minor":20000}',
  '裸数字会被冻结契约拒绝',
  '`attributes` / `constraints.mandatory_requirements` 当前**不会**发送给商家，也不能作为候选合格依据',
  '只发送非空、由搜索返回且已授权的 `merchant_ids`',
];

/** 语言相关的措辞标记（展示名称与外部来源表述）。 */
const LANGUAGE_TOKENS = {
  zh: ["互联网电商", "网络内商家"],
  en: ["Internet e-commerce", "internet"],
};

const PENDING_MARKER = "尚未支持双来源搜索";

const read = (relative) => readFileSync(path.join(root, relative), "utf8");

const descriptionOf = (entry) => (typeof entry === "string" ? entry : entry.path);

for (const entry of DUAL_SOURCE_FILES) {
  const relative = descriptionOf(entry);
  if (!existsSync(path.join(root, relative))) {
    if (entry.optional === true) {
      console.log(`buyer-skill SKIP: ${relative}（本机不存在，跳过跨仓副本）`);
      continue;
    }
    fail(`${relative} 不存在`);
    continue;
  }
  const text = read(relative);
  for (const token of [...SHARED_TOKENS, ...(LANGUAGE_TOKENS[entry.lang] ?? [])]) {
    if (!text.includes(token)) fail(`${relative} 缺少双来源语义标记：${token}`);
  }
}

for (const entry of BOUNDARY_FILES) {
  if (!existsSync(path.join(root, entry.path))) {
    fail(`${entry.path} 不存在`);
    continue;
  }
  const text = read(entry.path);
  for (const token of entry.require) {
    if (!text.includes(token)) fail(`${entry.path} 缺少边界规则标记：${token}`);
  }
  for (const token of entry.forbid ?? []) {
    if (text.includes(token)) fail(`${entry.path} 使用了此技能不支持的标记：${token}`);
  }
}

for (const relative of PENDING_FILES) {
  if (!existsSync(path.join(root, relative))) {
    fail(`${relative} 不存在`);
    continue;
  }
  const text = read(relative);
  if (!text.includes(PENDING_MARKER)) {
    fail(`${relative} 未标注「${PENDING_MARKER}」——更新它或显式标注为未支持`);
  }
  for (const token of ["network_search", "merchant_listed_price"]) {
    if (text.includes(token)) {
      fail(`${relative} 标为未支持双来源，却已使用新词表：${token}`);
    }
  }
}

for (const relative of SEQUENTIAL_ORDER_FILES) {
  if (!existsSync(path.join(root, relative))) {
    fail(`${relative} 不存在`);
    continue;
  }
  const text = read(relative);
  for (const token of SEQUENTIAL_ORDER_MARKERS.require) {
    if (!text.includes(token)) fail(`${relative} 缺少严格顺序标记：${token}`);
  }
  for (const token of SEQUENTIAL_ORDER_MARKERS.forbid) {
    if (text.includes(token)) fail(`${relative} 仍允许并行，与严格顺序规则冲突：${token}`);
  }
}

for (const entry of PARALLEL_NONBLOCKING_FILES) {
  if (!existsSync(path.join(root, entry.path))) {
    fail(`${entry.path} 不存在`);
    continue;
  }
  const text = read(entry.path);
  for (const token of entry.require) {
    if (!text.includes(token)) fail(`${entry.path} 缺少并行/不阻塞语义标记：${token}`);
  }
  for (const token of entry.forbid) {
    if (text.includes(token)) fail(`${entry.path} 残留旧阻塞顺序表述：${token}`);
  }
}

for (const relative of SHOPPING_SEARCH_QUERY_FILES) {
  if (!existsSync(path.join(root, relative))) {
    fail(`${relative} 不存在`);
    continue;
  }
  const text = read(relative);
  for (const token of SHOPPING_SEARCH_QUERY_TOKENS) {
    if (!text.includes(token)) fail(`${relative} 缺少 kiwi_search 查询词规范标记：${token}`);
  }
}

for (const entry of REFERENCE_ENTRY_FILES) {
  if (!existsSync(path.join(root, entry.path))) {
    fail(`${entry.path} 不存在`);
    continue;
  }
  const text = read(entry.path);
  for (const token of entry.require) {
    if (!text.includes(token)) fail(`${entry.path} 缺少入口标记：${token}`);
  }
  for (const token of entry.forbid) {
    if (text.includes(token)) fail(`${entry.path} 引用了本包不存在的入口：${token}`);
  }
  for (const token of REFERENCE_SHARED_TOKENS) {
    if (!text.includes(token)) fail(`${entry.path} 缺少共享询价约束：${token}`);
  }
}

// Host entry points that configure tools but delegate search semantics to the registered skills.
const hostOnlyFiles = [
  "integrations/hosts/workbuddy/haina-ecommerce-expert/agents/haina-ecommerce-expert.md",
  "integrations/hosts/workbuddy/kiwi-sourcing/skills/kiwi-sourcing/SKILL.md",
];
const registered = new Set([
  ...DUAL_SOURCE_FILES.map(descriptionOf),
  ...BOUNDARY_FILES.map(descriptionOf),
  ...PENDING_FILES,
  ...hostOnlyFiles,
]);
const excludedDirectories = new Set(["node_modules", "dist", "candidate-source-archives", "out"]);

function scanBuyerSkills(directory) {
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith(".") && !excludedDirectories.has(entry.name)) {
      scanBuyerSkills(relative);
    } else if (entry.isFile() && !registered.has(relative) &&
               /(?:\/SKILL(?:\.[^/]+)?\.md|\/agents\/[^/]+\.md)$/i.test(relative)) {
      const content = read(relative);
      if (/^name:\s*(?:kiwi-buyer|kiwi-source-and-quote|online-shopping-assistant|kiwi-procurement)\s*$/m.test(content) ||
          /\b(?:kiwi_(?:buyer_)?(?:search|request_quotes)|kiwi-shopping-buyer|merchant_listed_price|network_search)\b/.test(content)) {
        fail(`${relative} 是未登记的买方技能副本或入口`);
      }
    }
  }
}

for (const directory of ["skills", "integrations"]) scanBuyerSkills(directory);

if (failures.length > 0) {
  console.error(`buyer-skill consistency FAILED: ${failures.length} 项`);
  process.exit(1);
}
console.log(
  `buyer-skill consistency OK: ${DUAL_SOURCE_FILES.length} 个双来源副本 + ` +
    `${BOUNDARY_FILES.length} 个边界副本 + ${PENDING_FILES.length} 个未支持副本 + ` +
    `${SEQUENTIAL_ORDER_FILES.length} 个严格顺序副本 + ` +
    `${PARALLEL_NONBLOCKING_FILES.length} 个专家并行不阻塞文件 + ` +
    `${SHOPPING_SEARCH_QUERY_FILES.length} 个网购查询词规范文件 + ` +
    `${REFERENCE_ENTRY_FILES.length} 个 reference 入口`,
);
