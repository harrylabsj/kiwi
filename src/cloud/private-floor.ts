import { createHmac, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { MerchantPolicyRuntime } from "../merchant-core/policy-runtime.js";
import type { GovernanceRuntime } from "../merchant-core/ownership/runtime.js";
import type { MerchantPromotionStore } from "../merchant/promotion-store.js";
import type { ClockSafetyStore } from "../merchant/clock-safety.js";
import { FollowUpRepository } from "../merchant-core/followup/repository.js";
import { inImmediateTransaction } from "../merchant-core/storage/transaction.js";
import { contentDigest } from "../negotiation/jcs.js";
import { decimalMajorToMinor } from "../merchant/application/money.js";
import { toMinorUnits } from "../protocol/legacy-shopping-negotiation/money.js";
import type { CloudProductRecord } from "./product-source.js";
import { productRevision } from "./product-edit.js";
import { isFloorRef, validFloorRequest } from "../mcp/private-floor-input.js";
import { ManagementError } from "../merchant/application/service.js";

type Data = Record<string, unknown>;
type Options = {
  db: DatabaseSync;
  merchant: string;
  actor: string;
  origin: string;
  runtime: Pick<
    MerchantPolicyRuntime,
    "reviewedSnapshot" | "applyReviewed" | "matchesFloorReceipt"
  >;
  products: () => readonly CloudProductRecord[];
  governance: Pick<GovernanceRuntime, "featureEnabled" | "writeUnderOwnership">;
  promotions: Pick<MerchantPromotionStore, "listPromotions">;
  clock: Pick<ClockSafetyStore, "assertTimeSensitiveWritesAllowed">;
  counters: () => ReadonlyArray<{ sku: string; status: string }>;
  binding: () => Promise<string | undefined>;
  now?: () => number;
};
type Target = { binding: string; sku?: string; expires: number; initial: string };
function stop(message = "原店、商品或规则已变化，请回会话重新核对。"): never {
  throw new ManagementError("conflict", message);
}
function exact(value: unknown) {
  if (typeof value !== "string" || !/^([1-9]\d{0,12}|0)(\.\d{1,2})?$/.test(value))
    return stop("请填写人民币单价，最多两位小数。");
  const minor = Number(decimalMajorToMinor("CNY", value).amount_minor);
  const major = minor / 100;
  const roundtrip = toMinorUnits(major, 2);
  if (
    !Number.isSafeInteger(minor) ||
    minor <= 0 ||
    !roundtrip.lossless ||
    roundtrip.amount_minor !== minor
  )
    return stop("请填写可精确到分的正数。如需取消请选择清除。");
  return major;
}

export function createPrivateFloor(ctx: Options) {
  const { db, merchant, actor, runtime } = ctx,
    time = ctx.now ?? Date.now;
  const pending = new Map<string, Target>();
  const journal = new FollowUpRepository({ db, now: () => new Date(time()).toISOString() });
  const operation = "workbuddy.private-floor";
  const unknown = { status: "unverified", code: "CHECK_PRIVATE_RULE" };
  const identify = (id: string, binding: string) => {
    const request = { merchant, actor, binding, id };
    const digest = contentDigest({ operation, request });
    return { request, digest, key: "floor-v1:" + digest };
  };
  function readReceipt(id: string, binding: string): Data | undefined {
    const { digest, key } = identify(id, binding);
    const receipt = journal.readIdempotent(merchant, key);
    if (receipt && (receipt.operation !== operation || receipt.requestDigest !== digest))
      return unknown;
    const current = runtime.reviewedSnapshot();
    const matching = runtime.matchesFloorReceipt(digest);
    // The file marker and price are installed by one rename. A crash before
    // the SQLite commit must not require a second write of the private value.
    if (!receipt && !matching) return;
    const revision = receipt ? JSON.parse(receipt.result).revision : current.version;
    if (
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      revision > current.version ||
      (revision === current.version && !matching)
    )
      return unknown;
    return { status: "applied", request_id: id, changed_since: current.version !== revision };
  }

  function context(sku?: string) {
    const { policy, version, digest } = runtime.reviewedSnapshot();
    const floors = policy?.price_floors ?? {};
    const rows = ctx.products().filter((p) => !p.test && (sku === undefined || p.sku === sku));
    if (
      (sku !== undefined && rows.length !== 1) ||
      new Set(rows.map((r) => r.sku)).size !== rows.length
    )
      return stop();
    const selected = rows.filter((p) => sku !== undefined || !Object.hasOwn(floors, p.sku));
    const stamp = contentDigest([
      digest,
      version,
      rows.map((p) => productRevision(merchant, p)).sort(),
    ]);
    return {
      policy,
      version,
      digest,
      stamp,
      selected,
      view: {
        scope: sku === undefined ? "store" : "product",
        ...(sku ? { sku, title: rows[0]!.title } : {}),
        configured:
          sku === undefined
            ? policy?.min_unit_price_private !== undefined
            : Object.hasOwn(floors, sku),
        default_configured: policy?.min_unit_price_private !== undefined,
        affected: selected.length,
        overrides: rows.length - selected.length,
      },
    };
  }
  function checkRules(selected: readonly CloudProductRecord[], proposed: number | undefined) {
    const changing = new Set(selected.map((p) => p.sku));
    if (
      ctx
        .counters()
        .some(
          (row) => changing.has(row.sku) && (row.status === "approved" || row.status === "pending"),
        )
    )
      return stop("有相关还价仍待审批或已批准待使用，请先核对原申请。");
    if (proposed === undefined) return;
    const floor = toMinorUnits(proposed, 2);
    if (!floor.lossless || !Number.isSafeInteger(floor.amount_minor)) return stop();

    for (const p of selected) {
      const amount = toMinorUnits(p.price, 2);
      if (
        p.currency !== "CNY" ||
        !amount.lossless ||
        !Number.isSafeInteger(amount.amount_minor) ||
        floor.amount_minor > amount.amount_minor
      )
        return stop("请先核对适用商品的币种和标价，本次未更改。");
    }
    let cursor: string | undefined;
    do {
      const page = ctx.promotions.listPromotions(merchant, { cursor, limit: 100 });
      for (const row of page.items) {
        if (row.status !== "published" || !row.sku_refs.some((v) => changing.has(v))) continue;
        const prices =
          row.rule.kind === "limited_price"
            ? [row.rule.unit_price]
            : row.rule.tiers.map((t) => t.unit_price);
        if (
          !prices.length ||
          prices.some(
            (v) =>
              v.currency !== "CNY" ||
              !Number.isSafeInteger(Number(v.amount_minor)) ||
              Number(v.amount_minor) < floor.amount_minor,
          )
        ) {
          try {
            ctx.clock.assertTimeSensitiveWritesAllowed(merchant);
          } catch {
            return stop("暂时无法核实相关促销是否结束，本次未更改。");
          }
          if (!(Date.parse(row.ends_at) <= time()))
            return stop("有已发布或排期中的促销与本次设置冲突，请先核对活动。");
        }
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
  }
  function chat(input: Data, principal: string, shop: string, binding: string): Data {
    if (
      !actor ||
      !merchant ||
      principal !== actor ||
      shop !== merchant ||
      !/^bound_[a-f0-9]{64}$/.test(binding) ||
      !validFloorRequest(input)
    )
      return unknown;
    try {
      if (input.action === "receipt") return readReceipt(input.request_id, binding) ?? unknown;
      for (const [key, t] of pending) if (t.expires <= time()) pending.delete(key);
      if (pending.size >= 128) return unknown;
      const sku = input.scope === "product" ? input.sku : undefined;
      const initial = context(sku).stamp;
      const id = "fl_" + randomBytes(24).toString("hex"),
        expires = time() + 300000;
      pending.set(id, { sku, binding, expires, initial });
      return {
        status: "awaiting_owner",
        request_id: id,
        expires_at: new Date(expires).toISOString(),
      };
    } catch {
      return unknown;
    }
  }
  function review(body: Data, binding: string, login: string, current: () => boolean): Data {
    const { action, request_id: id, mode } = body;
    if (!isFloorRef(id) || !login || !current()) return stop();
    const target = pending.get(id);
    if (!target || target.binding !== binding || target.expires <= time())
      return stop("核对请求已失效，请返回原会话查回执。");
    const keys = Object.keys(body).sort().join();
    if (
      action === "inspect"
        ? keys !== "action,request_id"
        : (action !== "preview" && action !== "confirm") ||
          !(mode === "set"
            ? keys === "action,amount,mode,request_id,snapshot"
            : mode === "clear" && keys === "action,mode,request_id,snapshot")
    )
      return stop();
    const run = () => {
      if (!current() || target.expires <= time() || readReceipt(id, binding)) return stop();
      const { sku } = target;
      const previous = context(sku);
      if (previous.stamp !== target.initial) return stop();
      const tag = (value?: unknown) =>
        createHmac("sha256", login)
          .update(JSON.stringify([id, target, value ?? null]))
          .digest("base64url");
      if (action === "inspect")
        return {
          status: "review",
          ...previous.view,
          snapshot: tag(),
          expires_at: new Date(target.expires).toISOString(),
        };
      const amount = mode === "set" ? exact(body.amount) : null;
      if (mode === "clear" && !previous.view.configured)
        return stop("当前范围未设置独立底价，无需清除。");
      const floors = { ...previous.policy?.price_floors };
      if (sku) {
        if (amount === null) delete floors[sku];
        else floors[sku] = amount;
      }
      const patch = sku ? { price_floors: floors } : { min_unit_price_private: amount };
      const next = amount ?? (sku ? previous.policy?.min_unit_price_private : undefined);
      const confirmed = tag([mode, amount]);
      if (body.snapshot !== (action === "preview" ? tag() : confirmed)) return stop();
      checkRules(previous.selected, next);
      if (action === "preview")
        return { status: "preview", ...previous.view, mode, snapshot: confirmed };
      if (!current() || target.expires <= time()) return stop();
      const { key, request, digest } = identify(id, binding);
      const applied = runtime.applyReviewed(patch, previous, digest);
      const fresh = runtime.reviewedSnapshot();
      const saved = sku ? fresh.policy?.price_floors?.[sku] : fresh.policy?.min_unit_price_private;
      if (
        fresh.version !== applied.version ||
        applied.version !== previous.version + 1 ||
        fresh.digest !== applied.digest ||
        !runtime.matchesFloorReceipt(digest) ||
        saved !== (amount ?? undefined)
      )
        return stop();
      journal.saveIdempotent({
        merchantId: merchant,
        key,
        request,
        operation,
        result: { revision: applied.version },
      });
      pending.delete(id);
      return { status: "applied" };
    };
    try {
      return action !== "confirm"
        ? run()
        : ctx.governance.featureEnabled
          ? ctx.governance.writeUnderOwnership(run)
          : inImmediateTransaction(db, run);
    } catch (e) {
      if (e instanceof ManagementError) throw e;
      return stop("未能核实保存结果。请先回原会话查本次回执，不要重复提交。");
    }
  }
  return { chat, review, binding: ctx.binding, origin: ctx.origin, owner: actor };
}
