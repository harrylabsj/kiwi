# 比选结果的解释

- CONFIRMED 汇总本次适用、有效、费用完整且公司硬条件可确认的方案。INCOMPLETE 继续查缺。REFERENCE 包含目录、普通网页、材料与结算快照。
- 按含税商品、另付含税运费及其他必付费用计算，减实际满足条件的折扣。未知费用保留为空。冲突跟踪分项与总价。税率来自材料，开票类型不推断税价口径。
- quote evidence、source_id、offer_digest、comparison revision 联合指向原件。显示快照时同时核对 freshness。商家正式修改报价后刷新比较，旧快照保留。
- 对 Kiwi 商家只问本次事项对该报价缺失的字段。对电商商家草稿含自身商品变体、基准数量、到货、开票和费用疑问。仅说明已确认的发送或回执状态。

用户手里已有两张报价单时，按原件一行一个来源登记。保留同一供应商本项报价的稳定来源编号。商品单价用 components.goods，整单运费单列为 charges 的 freight。包邮显式写 included:true、amount_minor:0。未知运费留作待确认，complete:false。单价含税不代表运费也含税。只有材料明确费用齐全才填 complete:true。把双方明确给出的同款型号同时写入 basis.model 和各自 product.model；缺乏可比规格时先提示补齐。

查看 data.price_summary。submitted_estimate 是基于所交材料的条件试算，confirmed 是通过核验的正式方案。并列列出全部最低方。即使单价已知，只要税费或必付费用缺项就不把小计说成到货总价。用户改运费时，在同一事项重新 attach_sources，同一来源编号保留完整新报价和新材料出处，使用新 request_id，然后用原 comparison_id 和 expected_revision 执行 refresh。若购买数量或交付基准改变，先 revise 事项，按新数量或交付条件重新核实报价适用性再比选。changes 给出前后两版的到货价和最低方。
