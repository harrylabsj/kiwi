---
name: kiwi-company-decision-and-handoff
description: Deliver the procurement decision brief, record a sourced external decision, and handle separately authorized Kiwi follow-up.
---

# 采购建议与交接

先调用 `kiwi_get_comparison`，指定 comparison_id、revision 和 export_files:true，把返回的 xlsx_path、brief_path 作为 Excel 比价表和一页 Word 报审稿交付。宿主支持时复制到当前任务的交付目录并提供链接。返回失败时仍可展示快照自带的 Markdown 和 CSV。写明需求基准、两路覆盖、候选与证据、金额及有效期、推荐或不推荐原因、待澄清项和下一步。缺足够信息时报告缺项及负责人。预计差额与成交节省分开。历史快照可读，发现过期仅提示复核。多行逐项汇报，整单运费或折扣未确定时保持总额未知。

用户回传领导意见、邮件或审批单时，用 `kiwi_prepare_procurement` 的 record_external_decision，带原件位置、比选版本、选定来源与事项版本。标明外部决定及其出处。通过 `kiwi_get_procurement` 检查复核提示。事项在用户明确结束后 set_state，关闭需交付引用及结果类型；取消停止新外发，继续归档已发请求的真实回执。

只有用户明确要求时才按原生 Kiwi 授权使用 `kiwi_accept_agreement`、`kiwi_get_agreement`、`kiwi_handoff`。外部决定不能用于协议审批。区分非约束协议、后续交接、订单和支付。电商入口为可供用户办理的来源或链接。订阅只在用户明确要求时使用 `kiwi_follow_merchant`、`kiwi_unfollow_merchant`、`kiwi_list_follows` 或 `kiwi_get_follow_updates`。

买家在协议达成后询问怎么付款或索取收款码时，先调用 `kiwi_request_collection_qr(agreement_id)`。若返回 `available`，优先提供查看链接，由买家自行核对和付款。

导出与办结见 `references/delivery.md`。
