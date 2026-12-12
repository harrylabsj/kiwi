import assert from "node:assert/strict";
import test from "node:test";
import { tryProduct } from "../kiwi-merchant-buddy/skills/candidate-archives/kiwi-product-import/0.3.1/scripts/first-product.mjs";

test("试算按分计算，不把未知库存写成零", () => {
  const trial = tryProduct({ title: "纸箱", quantity: 3, price: "0.29" });
  assert.match(trial.reply, /0\.87 元/);
  assert.match(trial.note, /暂按人民币、每件/);
  assert.equal(trial.paste, "商品名\t单价\n纸箱\t0.29");
  assert.equal(trial.simulated, true);
  assert.equal(trial.published, false);
});

test("不接收额外字段、公式、含糊币种或需要舍入的输入", () => {
  for (const item of [
    { title: "=1+1" },
    { cost: "10" },
    { password: "secret" },
    { currency: "USD" },
    { price: "1.234" },
    { price: -1 },
    { quantity: 0 },
    { unit: "支\n元" },
  ]) {
    assert.throws(() => tryProduct({ title: "笔", price: 1, ...item }));
  }
});
