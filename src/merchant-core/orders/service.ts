/**
 * Copyright 2026 harrylabsj
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * 订单事实服务（v0.2 §11–§13 / FR19–FR27）。
 *
 * 人工/CSV 申报只生成 `manual_report`/`csv_import`；只有受信来源返回有效
 * 事实后才升级为 `external_verified`。归因、退款与贡献分别独立记录。
 */

import { calculateContribution } from "../contribution/calculate.js";
import type { ContributionRepository } from "../contribution/repository.js";
import type { ContributionInput } from "../contribution/types.js";
import {
  OrderFactError,
  refundTotalMinor,
  type AttributionInput,
  type ExternalOrderIdentity,
  type OrderStreamContract,
  type RefundFact,
  validateOrderLineFacts,
} from "./model.js";
import type { OrderRecordV2, OrderRepository } from "./repository.js";
import { parseOrderCsv } from "./csv.js";

export interface OrderSourceContract {
  source_namespace: string;
  source_account_id: string;
  ordering: "monotonic" | "unorderable";
  version_scope: string;
  event_id_scope: string;
  supports_watermark: boolean;
}

export function validateOrderSourceContract(contract: OrderSourceContract): void {
  for (const [name, value] of Object.entries(contract)) {
    if (typeof value === "string" && value.trim() === "") {
      throw new OrderFactError("validation", `source contract ${name} 不能为空`);
    }
  }
  if (contract.ordering !== "monotonic" && contract.ordering !== "unorderable") {
    throw new OrderFactError("validation", "source contract ordering 非法");
  }
  if (typeof contract.supports_watermark !== "boolean") {
    throw new OrderFactError("validation", "source contract supports_watermark 必须是布尔值");
  }
}

export interface ManualOrderReportInput {
  identity: ExternalOrderIdentity;
  lines: unknown;
  currency?: string;
  total_minor?: number;
  payment_status?: string;
  fulfillment_status?: string;
  observed_at: string;
  reported_by: string;
  evidence_ref?: string;
}

export interface MerchantOrderServiceOptions {
  orders: OrderRepository;
  contributions: ContributionRepository;
}

export class MerchantOrderService {
  private readonly orders: OrderRepository;
  private readonly contributions: ContributionRepository;

  constructor(options: MerchantOrderServiceOptions) {
    this.orders = options.orders;
    this.contributions = options.contributions;
  }

  /** 人工/CSV 申报：只记申报事实，绝不升级为外部已核实。 */
  recordManualReport(input: ManualOrderReportInput): OrderRecordV2 {
    const lines = validateOrderLineFacts(input.lines);
    if (input.reported_by.trim() === "") {
      throw new OrderFactError("validation", "reported_by 不能为空");
    }
    if (!Number.isFinite(Date.parse(input.observed_at))) {
      throw new OrderFactError("validation", "observed_at 必须是可解析时间");
    }
    return this.orders.createOrder({
      identity: input.identity,
      evidenceSource: "manual_report",
      ...(input.payment_status !== undefined ? { paymentStatus: input.payment_status } : {}),
      ...(input.fulfillment_status !== undefined
        ? { fulfillmentStatus: input.fulfillment_status }
        : {}),
      ...(input.currency !== undefined ? { currency: input.currency } : {}),
      ...(input.total_minor !== undefined ? { totalMinor: input.total_minor } : {}),
      observedAt: input.observed_at,
      lines,
    }).order;
  }

  listOrders(merchantId: string): OrderRecordV2[] {
    return this.orders.listOrders(merchantId);
  }

  getOrder(merchantId: string, recordId: string): OrderRecordV2 | undefined {
    return this.orders.getOrder(merchantId, recordId);
  }

  /** CSV 申报：整批解析后逐单写入 csv_import 证据；坏行整批拒绝。 */
  recordCsvReport(input: {
    merchantId: string;
    csv: string;
    reportedBy: string;
    observedAtFallback: string;
  }): OrderRecordV2[] {
    if (input.reportedBy.trim() === "") {
      throw new OrderFactError("validation", "reportedBy 不能为空");
    }
    const reports = parseOrderCsv(input.csv);
    if (!Number.isFinite(Date.parse(input.observedAtFallback))) {
      throw new OrderFactError("validation", "observedAtFallback 必须是可解析时间");
    }
    return this.orders.transaction(() =>
      reports.map(
        (report) =>
          this.orders.createOrder({
          identity: { ...report.identity, merchant_id: input.merchantId },
          evidenceSource: "csv_import",
          ...(report.payment_status !== undefined ? { paymentStatus: report.payment_status } : {}),
          ...(report.fulfillment_status !== undefined
            ? { fulfillmentStatus: report.fulfillment_status }
            : {}),
          ...(report.currency !== undefined ? { currency: report.currency } : {}),
          ...(report.total_minor !== undefined ? { totalMinor: report.total_minor } : {}),
            observedAt: report.observed_at || input.observedAtFallback,
            lines: report.lines,
          }).order,
      ),
    );
  }

  appendSourceEvent(input: {
    merchantId: string;
    recordId: string;
    event: Parameters<OrderRepository["appendEvent"]>[0]["incoming"];
    contract: OrderStreamContract;
  }): { inserted: boolean; status: string } {
    return this.orders.appendEvent({
      merchantId: input.merchantId,
      recordId: input.recordId,
      incoming: input.event,
      contract: input.contract,
    });
  }

  attribute(merchantId: string, recordId: string, allocations: AttributionInput[]): ReturnType<OrderRepository["replaceAttributions"]> {
    return this.orders.replaceAttributions(merchantId, recordId, allocations);
  }

  recordRefund(input: {
    merchantId: string;
    recordId: string;
    refund: RefundFact;
  }): { status: string; totalMinor: number } {
    return this.orders.mergeRefund(input.merchantId, input.recordId, input.refund);
  }

  /** 读取当前退款总额并计算贡献；成本快照可由调用方先行保存。 */
  assessContribution(input: {
    merchantId: string;
    recordId: string;
    contribution: ContributionInput;
    costSnapshotId?: string;
  }): ReturnType<ContributionRepository["saveAssessment"]> {
    return this.orders.transaction(() => {
      const order = this.orders.getOrder(input.merchantId, input.recordId);
      if (!order) throw new OrderFactError("not_found", "order not found");
      if (input.costSnapshotId !== undefined) {
        const snapshot = this.contributions.getCostSnapshot(input.merchantId, input.costSnapshotId);
        if (!snapshot || snapshot.ref_kind !== "order" || snapshot.ref_id !== input.recordId) {
          throw new OrderFactError("validation", "成本快照不属于当前订单");
        }
      }
      let basis = input.contribution;
      if (basis.kind === "ACTUAL") {
        if (basis.net_revenue_minor !== undefined && (basis.gross_revenue_minor !== undefined || basis.refund_minor !== undefined)) {
          throw new OrderFactError("validation", "净收入与原始收入/退款只能选择一种口径");
        }
        const refund = refundTotalMinor(this.orders.listRefunds(input.merchantId, input.recordId));
        const gross = order.total_minor ?? this.orders.listLines(input.recordId)
          .reduce((total, line) => total + line.amount_minor, 0);
        if (refund > gross) {
          throw new OrderFactError("validation", "退款总额超过订单原始金额，请先核对退款记录");
        }
        if ((basis.net_revenue_minor !== undefined && basis.net_revenue_minor !== gross - refund) ||
            (basis.gross_revenue_minor !== undefined && basis.gross_revenue_minor !== gross) ||
            (basis.refund_minor !== undefined && basis.refund_minor !== refund)) {
          throw new OrderFactError("validation", "实际收入口径与订单金额或已记录退款不符");
        }
        basis = { ...basis, gross_revenue_minor: gross, refund_minor: refund };
        delete basis.net_revenue_minor;
      }
      return this.contributions.saveAssessment({
        merchantId: input.merchantId,
        refKind: "order",
        refId: input.recordId,
        assessment: calculateContribution(basis),
        ...(input.costSnapshotId !== undefined ? { costSnapshotId: input.costSnapshotId } : {}),
      });
    });
  }
}
