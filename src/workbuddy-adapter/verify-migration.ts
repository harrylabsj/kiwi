import { VERIFY_MIGRATION, isMigrationHold, migrationDigest } from "../mcp/migration-input.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Client = Pick<FixedInstanceMcpClient, "callTool" | "listTools">;
type Result = Record<string, unknown>;
const unavailable = { status: "unverified", code: "CHECK_ORIGINAL_STORE" };

/** A migration check cannot create a new store, publish a product, authorize
 * anything or change entry mode. No file names, item values or proofs in stdout. */
export async function verifyMigration(client: Client, expected: string): Promise<Result> {
  try {
    if (!/^bound_[a-f0-9]{64}$/.test(expected))
      return { status: "blocked", code: "VERIFY_ORIGINAL_INSTALLATION" };
    const tools = new Set((await client.listTools()).map((t) => t.name));
    if (!tools.has("kiwi_merchant_store_status")) return unavailable;
    const summary = await client.callTool("kiwi_merchant_store_status", {});
    const s = summary.structuredContent;
    if (
      summary.isError ||
      !s ||
      s.truncated ||
      s.binding_ref !== expected ||
      s.source !== "file-product-table" ||
      s.service_state !== "OPERATING" ||
      s.card_published !== true ||
      s.connection !== "published"
    )
      return unavailable;
    if (s.entry_mode === "conversation")
      return { status: "already_connected", entry_mode: "conversation" };
    if (
      s.excel_authorized !== true ||
      !tools.has("kiwi_merchant_publish_excel") ||
      !tools.has("kiwi_merchant_list_products")
    )
      return { status: "blocked", code: "DESKTOP_PERMISSION_REQUIRED" };
    if (s.entry_mode !== "legacy" || !tools.has(VERIFY_MIGRATION))
      return { status: "blocked", code: "MIGRATION_NOT_REQUESTED" };
    const collection = s.migration_collection_required === true;
    const weixin = s.migration_weixin_required === true;
    const channel = "kiwi_merchant_channel_status";
    if (
      collection &&
      (!tools.has(channel) || !s.channel_pages || (s.channel_pages as Result).alipay !== true)
    )
      return { status: "blocked", code: "COLLECTION_READ_REQUIRED" };
    if (
      weixin &&
      (!tools.has(channel) || !s.channel_pages || (s.channel_pages as Result).weixin !== true)
    )
      return { status: "blocked", code: "WEIXIN_READ_REQUIRED" };
    const total = s.local_products;
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 1 || total > 999999999)
      return unavailable;
    const deadline = Date.now() + 5 * 60000;
    const rows: Result[] = [];
    let limit = 20;
    let ticket: string | undefined;
    while (rows.length < total) {
      if (Date.now() >= deadline) return unavailable;
      const response = await client.callTool("kiwi_merchant_list_products", {
        migration: true,
        cursor: String(rows.length),
        limit,
      });
      const page = response.structuredContent;
      if (response.isError || !page) return unavailable;
      if (page.truncated === true && limit > 1) {
        rows.length = 0;
        limit = Math.floor(limit / 2);
        continue;
      }
      if (
        page.truncated ||
        page.source !== "file-product-table" ||
        page.total !== total ||
        !Array.isArray(page.items) ||
        page.count !== page.items.length ||
        !page.items.length ||
        page.items.length > limit ||
        rows.length + page.items.length > total
      )
        return unavailable;
      rows.push(...page.items);
      if (rows.length === total) {
        if (
          typeof page.migration_ticket !== "string" ||
          !/^[a-f0-9]{64}$/.test(page.migration_ticket)
        )
          return unavailable;
        ticket = page.migration_ticket;
      } else if (page.migration_ticket !== undefined) return unavailable;
      if (page.next_cursor !== (rows.length === total ? null : String(rows.length)))
        return unavailable;
    }
    if (!ticket || Date.now() >= deadline) return unavailable;
    const digest = migrationDigest(expected, rows);
    let extra: Result = {};
    if (collection) {
      const check = await client.callTool(channel, { channel: "alipay", migration_ticket: ticket });
      const status = check.structuredContent;
      if (
        check.isError ||
        !status ||
        Object.keys(status).sort().join() !== "channel,collection_ticket,state" ||
        status.channel !== "alipay" ||
        status.state !== "enabled" ||
        typeof status.collection_ticket !== "string" ||
        !/^[a-f0-9]{64}$/.test(status.collection_ticket) ||
        Date.now() >= deadline
      )
        return { status: "unverified", code: "CHECK_COLLECTION_STATUS" };
      extra = { collection_ticket: status.collection_ticket };
    }
    if (weixin) {
      const check = await client.callTool(channel, { channel: "weixin", migration_ticket: ticket });
      const status = check.structuredContent;
      if (
        check.isError ||
        !status ||
        Object.keys(status).sort().join() !== "channel,state,weixin_ticket" ||
        status.channel !== "weixin" ||
        status.state !== "connected" ||
        typeof status.weixin_ticket !== "string" ||
        !/^[a-f0-9]{64}$/.test(status.weixin_ticket) ||
        Date.now() >= deadline
      )
        return { status: "unverified", code: "CHECK_WEIXIN_STATUS" };
      extra.weixin_ticket = status.weixin_ticket;
    }
    const reply = await client.callTool(VERIFY_MIGRATION, {
      ...extra,
      binding_ref: expected,
      count: total,
      ticket,
      digest,
    });
    const result = reply.structuredContent;
    if (!reply.isError && result && !result.truncated && result.status === "blocked" &&
        result.code === "CUTOVER_HELD" && result.entry_mode === "legacy" && isMigrationHold(result.reason)) {
      return { status: "blocked", code: "CUTOVER_HELD", entry_mode: "legacy", reason: result.reason };
    }
    if(!reply.isError && result && !result.truncated &&
      ((result.status==="unverified" && result.code==="CHECK_PUBLIC_CARD") ||
       (result.status==="verified" && result.public_card_checked!==true)))
      return {status:"unverified",code:"CHECK_PUBLIC_CARD"};
    if (
      reply.isError ||
      !result ||
      result.truncated ||
      result.status !== "verified" ||
      (result.cutover_check !== undefined && result.cutover_check !== "restart_required") ||
      result.count !== total ||
      result.entry_mode !== "legacy" ||
      result.digest !== digest ||
      (collection && result.collection_checked !== true) ||
      (weixin && result.weixin_checked !== true) ||
      result.binding_ref !== expected
    )
      return unavailable;
    return {
      status: "verified",
      entry_mode: "legacy",
      products_checked: total,
      ...(result.cutover_check === "restart_required" ? { cutover_check: "restart_required" } : {}),
      public_card_checked: true,
      ...(collection ? { collection_checked: true } : {}),
      ...(weixin ? { weixin_checked: true } : {}),
      excel_authorized: true,
    };
  } catch {
    return unavailable;
  }
}
