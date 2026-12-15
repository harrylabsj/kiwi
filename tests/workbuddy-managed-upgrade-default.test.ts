/**
 * 升级不依赖原发布目录的文档口径回归钉（设计：docs/workbuddy-upgrade-without-publish-directory.md）。
 *
 * 背景：助手在新会话升级时翻找旧会话目录里的 appId、绑定标记和升级记录，
 * 找不到就停止。0.4.0 起活跃技能源把受管升级设为默认路径，并明确身份
 * 元信息的权威来源（平台应用管理 + 原店工作台 + Catalog），本文件钉住
 * 该口径，防止文档回退成"从原发布目录取身份"。
 *
 * 范围：只校验当前活跃开发源 `experts/kiwi-onboarding-advisor-0.2.2/`；
 * 历史候选归档与 canonical 历史线（0.2.6）不在本测试范围。
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const buddyRoot = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../integrations/hosts/workbuddy/kiwi-merchant-buddy",
);
const skillDir = path.join(
  buddyRoot,
  "experts",
  "kiwi-onboarding-advisor-0.2.2",
  "skills",
  "kiwi-cloud-deploy",
);

describe("升级不依赖原发布目录（kiwi-cloud-deploy 0.4.0 活跃源）", () => {
  const skill = readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
  const fallback = readFileSync(path.join(skillDir, "references", "fallback-prompt.md"), "utf8");

  it("版本线为 0.4.0，描述声明受管升级为默认路径", () => {
    expect(skill).toMatch(/^version: 0\.4\.0$/m);
    expect(skill).toContain("升级默认走本店工作台的受管升级，不依赖原发布目录");
  });

  it("升级章节：受管升级是默认路径，平台渠道是兜底", () => {
    expect(skill).toContain("默认路径（0.4.0）");
    expect(skill).toContain("### 原发布渠道维护或首次接管（兜底路径）");
  });

  it("身份元信息权威来源是平台、工作台与 Catalog，不是旧会话目录", () => {
    expect(skill).toContain("身份信息不从旧会话目录获取");
    expect(skill).toContain("不得在当前或旧会话目录里翻找 appId、绑定标记、升级记录或配置文件作为身份来源");
  });

  it("平台渠道缺少原配置时不得拼凑，保持待恢复绑定", () => {
    expect(skill).toContain("不得从旧会话目录、聊天记录或不明备份中拼凑");
  });

  it(".kiwi-upgrades/ 只是本机操作投影，权威记录在云实例与平台", () => {
    expect(skill).toContain("它只是本机操作投影，权威记录以云实例持久状态与平台发布记录为准");
  });

  it("常见错误清单包含翻旧会话目录的反例", () => {
    expect(skill).toContain("14. 升级时在旧会话目录里翻找 appId、绑定标记、升级记录或原配置");
  });

  it("接续指引同步默认路径与身份来源口径", () => {
    expect(fallback).toContain("**这是默认路径**");
    expect(fallback).toContain("身份信息不要从旧会话目录获取");
  });
});
