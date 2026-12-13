import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createChatPilot } from "../kiwi-merchant-buddy/platform/chat-pilot.mjs";

const source = JSON.parse(
  readFileSync(
    new URL("../kiwi-merchant-buddy/platform/out/industry-config.json", import.meta.url),
    "utf8",
  ),
);
const storeId = "os_0000000000000001"; // fixture only
test("开店、发布商品为各自首项，保留原应用授权及场景标识", () => {
  const before = structuredClone(source);
  const draft = createChatPilot(source, storeId);
  const getModes = (c) => c.ui.nav.items[0].config.modes.items;
  const [onboarding, catalog] = getModes(draft);
  assert.equal(onboarding.scenes[0].title, "一键开店");
  assert.equal(catalog.scenes[0].title, "发布商品");
  assert.ok(onboarding.skills.some((s) => s.id === storeId));
  assert.ok(catalog.skills.some((s) => s.id === storeId));
  for (const mode of getModes(draft))
    assert.equal(mode.skills.filter((s) => s.id === storeId).length, 1);
  for (const title of [
    "升级云端接待",
    "当前版本",
    "升级后核对",
    "升级中断",
    "开放询价",
    "原店迁移核对",
    "开店并上架",
    "核对上架结果",
    "收款方式",
    "店主微信",
    "试算还价",
    "全店默认折扣",
    "单品折扣",
    "下架商品",
    "重新上架",
    "修改售价",
    "修改库存",
    "修改名称",
    "调整类目",
    "经营计划",
    "找回原店",
    "待确认问题",
    "答复买家",
    "撤回答复",
    "到货交期",
    "报价有效期",
    "创建计划",
    "跟进改期",
    "订单记录",
    "待审批",
    "暂停新询价",
    "恢复接待",
    "核对还价",
    "确认单笔报价",
    "跟进任务",
    "创建跟进待办",
    "登记线下订单",
  ]) {
    assert.ok(
      getModes(draft).some((m) => m.scenes.some((s) => s.templates.some((t) => t.title === title))),
    );
  }
  assert.doesNotMatch(JSON.stringify(draft.ui), /工作台|配对码|发布名片|workbench|pairing code/i);
  const keys = (c) =>
    getModes(c)
      .flatMap((m) => m.scenes.map((s) => [s.id, s.expertId, s.templates.map((t) => t.id)]))
      .sort();
  assert.deepEqual(keys(draft), keys(before));
  assert.deepEqual(source, before);
  for (const key of ["jointAuth", "authConfig", "models"])
    assert.deepEqual(draft[key], source[key]);
});
test("缺技能或已被其他能力使用的 ID 不能拿来生成候选", () => {
  assert.throws(() => createChatPilot(source, undefined), /技能资产/);
  assert.throws(
    () => createChatPilot(source, source.ui.nav.items[0].config.modes.items[0].skills[0].id),
    /复用/,
  );
});
