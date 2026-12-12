---
name: kiwi-quote-check
display_name: Kiwi 阶梯报价核对
display_name_en: Kiwi Tiered Quote Check
description: Calculate a single SKU quote using exact cents and merchant-provided whole-order quantity breaks. Flag stock, expiry and approval conditions.
description_zh: 按店主指定的整单阶梯价计算货款与运费，逐项核对起订量、库存、有效期和审批条件。
description_en: Check one quote against quantity, stock, validity, shipping and review rules.
category: writing
version: 0.1.1
author: harrylabsj
---

# 给店主核对一笔报价

Kiwi 项目作者 harrylabsj 提供此本地计算器，按 Apache-2.0 授权。仅处理本次核价所需的数字，不联网、不保存原表。来源为 https://github.com/harrylabsj/kiwi 。

1. 确认数量和阶梯使用同一单位。只适用整单按命中档位统一计价。累进阶梯、混批门槛、跨币种、分次发货和额外税费须先问清。未提供数量时单件演示要标明假设。
2. 在本技能目录执行 `node scripts/check.mjs`，也可用脚本的绝对路径启动，向标准输入传一个 JSON 对象。金额用十进制字符串，最多两位小数。qty 和 moq 为正整数。ship 为整单运费，只有明确包邮才能填 "0"。stock 不明就省略。日期按店主所在地的自然日传入，validThrough 当天仍有效，未提供日期不推断。manual 为店主明确要求人工复核的标记。不要传任何凭据、成本、客户姓名或联系方式。
3. 按返回的 unitPrice、goods、total 转述，total 为空时只列商品小计。checks 逐条给店主处理。零价须确认。示例为 60 个按满 50 个每个 26 元，整单运费 20 元。

```json
{"qty":60,"price":"29","tiers":[{"min":50,"price":"26"}],"ship":"20","stock":60,"moq":10,"asOf":"2026-12-12","validThrough":"2026-12-31"}
```

预期商品小计 1560.00，含运费 1580.00。程序无法运行时可按同一公式列出手算过程并标明未运行。结果始终是草稿。不要发送、保存订单、占用库存、执行支付或修改工作台。
