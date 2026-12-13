// Local integration fixture only. All keys and stores live in the temporary
// cross-repository test directory. WorkBuddy UI and real accounts are not used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createChatReception } from "../../dist/merchant/chat-reception.js";
import { MutableServiceState } from "../../dist/http/merchant-management/service-state.js";
import { MerchantManagementOperationStore } from "../../dist/http/merchant-management/operation-store.js";
import { createCounterReview } from "../../dist/merchant/counter-review.js";
import { NegotiationApprovalStore } from "../../dist/a2a/server/negotiation-approvals.js";
import { openingId } from "../../dist/cloud/opening-request.js";
import { verifyOpeningAuthorization } from "./opening-authorization.mjs";
import { MerchantOAuthServer, MerchantOAuthStore } from "../../dist/auth/merchant-oauth.js";
import { MerchantOAuthVerifier } from "../../dist/auth/merchant-authorization.js";
import { WorkBuddyHeaderAuthVerifier } from "../../dist/mcp/merchant-auth.js";
import { startMerchantMcpServer } from "../../dist/mcp/merchant-server.js";
import { createFixedInstanceBinding } from "../../dist/workbuddy-adapter/binding.js";
import { openMerchantOperationsFacade } from "../../dist/merchant-core/ops/facade.js";
import { MerchantPolicyRuntime } from "../../dist/merchant-core/policy-runtime.js";
import { BuyerFollowups } from "../../dist/merchant-core/support/buyer-followups.js";
import { createStoreQuestions } from "../../dist/mcp/store-questions.js";
import { createStoreQuoteTerms } from "../../dist/cloud/store-quote-terms.js";
import { createMerchantHandler } from "../../dist/a2a/server/merchant-handler.js";
import { finalizeEnvelope } from "../../dist/negotiation/domain/envelope.js";
import { LedgerStore } from "../../dist/negotiation/ledger/index.js";
import { createStorePricing } from "../../dist/cloud/store-pricing.js";
import { createActivityManager } from "../../dist/mcp/manage-activity.js";
import { createStoreRecorder, createOrderReceiptCheck } from "../../dist/mcp/store-records.js";
import { AdapterTokenStore } from "../../dist/workbuddy-adapter/token-store.js";

export async function verifyExcelLoopback({
  root,
  workbook,
  owner,
  opening,
  sendOpening,
  verifiedPublicCard,
  verifyRecovery,
  source,
  publishExcel,
  excelReceipt,
  reviewPublications,
  editProduct,
  visibility,
  cli,
}) {
  const dir = join(root, "isolated-adapter");
  mkdirSync(dir, { mode: 0o700 });
  const db = new DatabaseSync(":memory:");
  const store = new MerchantOAuthStore({ db });
  const actor = "merchant-agent:" + owner;
  const clientId = "desktop-fixture";
  const auth = new WorkBuddyHeaderAuthVerifier(
    new MerchantOAuthVerifier({ store, expectedMerchantId: owner }),
  );
  const operations = openMerchantOperationsFacade({ db, merchantId: owner });
  operations.scheduleFollowUp({
    opportunity_id: "op-1",
    trigger_event: "quote_not_answered",
    action_type: "merchant_todo",
    max_attempts: 3,
    payload: { note: "do-not-show-this" },
  });
  const policyRuntime = new MerchantPolicyRuntime({
    file: join(dir, "policy-overrides.json"),
    basePolicy: { max_auto_discount_percent: 2, min_unit_price_private: 21.81 },
    now: () => new Date().toISOString(),
  });
  const serviceState = new MutableServiceState("OPERATING");
  serviceState.attachPersistence(db, owner);
  const queue = NegotiationApprovalStore.forDataDir(dir);
  queue.reviewSignedCounter({
    sku: "local-sku",
    quantity: 2,
    currency: "CNY",
    buyer_offer_minor: 7600,
    floor_minor: 7900,
    signed_counter: { buyer: "fixture-buyer-hash", basis: "fixture-basis" },
    negotiation_id: "local-negotiation",
  });
  const questions = new BuyerFollowups(join(dir, "case-queue"), owner, () =>
    new Date().toISOString(),
  );
  const originalQuestion = questions.create({
    buyer: "buyer:original-private",
    negotiation: "neg_isolated",
    message: "msg_qa",
    sku: "fixture-cup",
    topic: "customization",
    quantity: 80,
    index: 0,
    wireDigest: "fixture-digest",
  });
  const oauth = new MerchantOAuthServer({
    store,
    issuer: opening.origin,
    resource: opening.origin + "/mcp",
    connectorSource: "kiwi-merchant",
    merchantId: owner,
    merchantName: opening.store_name,
    scopes: [
      "merchant:read",
      "merchant:excel-publish",
      "merchant:activity-read",
      "merchant:activity-manage",
      "merchant:discount-limit-8",
      "merchant:discount-limit-5",
      "merchant:channels-read",
      "merchant:quote-terms",
      "merchant:questions-read",
      "merchant:questions-manage",
    ],
  });
  const handle = await startMerchantMcpServer({
    oauth,
    storeActivity: {
      merchantId: owner,
      ownerPrincipalId: actor,
      operations,
      pending: () => [],
      orderReceipt: createOrderReceiptCheck(db, owner, actor),
      manage: createActivityManager({
        db,
        operations,
        ownerPrincipalId: actor,
        governance: { featureEnabled: false },
        product: (sku) => source.list().find((row) => row.sku === sku),
      }),
      record: createStoreRecorder({
        db,
        operations,
        ownerPrincipalId: actor,
        governance: { featureEnabled: false },
      }),
    },
    host: "127.0.0.1",
    port: 0,
    auth,
    service: {},
    fileProducts: {
      merchantId: owner,
      ownerPrincipalId: actor,
      list: async () => source.list(),
      channelState: (channel) => channel === "alipay" ? "disabled" : "disconnected",
      status: async () => {
        const published = verifiedPublicCard();
        return {
          channel_pages: { alipay: true, weixin: true },
          runtime_version: "9.1.0",
          managed_upgrade_available: true,
          owner_url: "https://not-the-owner.invalid/",
          active_products: source.list().length,
          opening_id: openingId(opening),
          service_state: serviceState.state,
          store_name: opening.store_name,
          connection: published ? "published" : "unknown",
          card_published: published,
          local_products: source.list().length,
        };
      },
      receptionControl: createChatReception({
        owner: actor,
        merchantId: owner,
        state: serviceState,
        operations: new MerchantManagementOperationStore({ db }),
        core: {},
        confirmations: { hasUsableCredential: () => false },
        readiness: async () => ({ ready: false, checks: {} }),
      }),
      // Read-only fixture. Device signing is tested against real challenge handlers separately.
      counterReview: createCounterReview({
        queue,
        owner: actor,
        merchantId: owner,
        product: (sku) => source.list().find((row) => row.sku === sku),
        operating: () => true,
        policy: () => policyRuntime.effective(),
        core: {},
        confirmations: { hasUsableCredential: () => false },
      }),
      questions: createStoreQuestions({
        queue: questions,
        merchantId: owner,
        ownerPrincipalId: actor,
      }),
      quoteTerms: createStoreQuoteTerms({
        runtime: policyRuntime,
        merchantId: owner,
        ownerPrincipalId: actor,
      }),
      pricing: createStorePricing({
        runtime: policyRuntime,
        merchantId: owner,
        ownerPrincipalId: actor,
        products: () => source.list(),
      }),
      publishExcel,
      excelReceipt,
      reviewPublications,
      editProduct,
      visibility,
    },
  });
  try {
    const url = "http://127.0.0.1:" + handle.port + "/mcp";
    const binding = createFixedInstanceBinding({ instanceUrl: url });
    const scopes = [
      "merchant:read",
      "merchant:excel-publish",
      "merchant:product-edit",
      "merchant:listing-manage",
      "merchant:discount-limit-8",
      "merchant:counter-review",
      "merchant:reception-control",
      "merchant:activity-read",
      "merchant:activity-record",
      "merchant:activity-manage",
    ];
    const issued = store.issueTokenPair({
      client_id: clientId,
      merchant_id: owner,
      principal_id: actor,
      scope: scopes.join(" "),
    });
    const secret = randomBytes(32).toString("base64url");
    writeFileSync(join(dir, "adapter-key"), secret, { mode: 0o600 });
    writeFileSync(
      join(dir, "binding.json"),
      JSON.stringify({
        version: 1,
        instanceUrl: url,
        issuer: binding.issuer,
        mcpUrl: url,
        metadata: { scopes_supported: scopes },
        clientId,
        createdAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
    new AdapterTokenStore({ file: join(dir, "token.enc"), binding, secret }).save({
      access_token: issued.access_token,
      scope: scopes,
      expires_at: new Date(Date.now() + 300_000).toISOString(),
    });
    async function send(args = ["publish-excel", "--file", workbook]) {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          cli ?? fileURLToPath(new URL("../../dist/workbuddy-adapter/cli.js", import.meta.url)),
          ...args,
        ],
        { env: { PATH: process.env.PATH, KIWI_WORKBUDDY_ADAPTER_DIR: dir }, timeout: 60_000 },
      );
      assert.ok(!stdout.includes(issued.access_token) && !stdout.includes(workbook));
      return JSON.parse(stdout);
    }
    const followups = await send(["activity", "followups"]);
    assert.equal(followups.total, 1);
    assert.equal(followups.items[0].action_type, "merchant_todo");
    assert.ok(!JSON.stringify(followups).includes("do-not-show-this"));
    console.log("PASS local skill reads store follow-ups without disclosing the private payload");
    const record = (request, command = "record") =>
      new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [
            cli ?? fileURLToPath(new URL("../../dist/workbuddy-adapter/cli.js", import.meta.url)),
            command,
          ],
          { env: { PATH: process.env.PATH, KIWI_WORKBUDDY_ADAPTER_DIR: dir }, timeout: 30000 },
          (error, stdout) => {
            if (error) return reject(new Error("activity record command failed"));
            try {
              assert.ok(
                !stdout.includes(issued.access_token) && !stdout.includes("private-test-order"),
              );
              resolve(JSON.parse(stdout));
            } catch (e) {
              reject(e);
            }
          },
        );
        child.stdin.end(
          JSON.stringify(
            request ?? {
              action: "manual_order",
              order_no: "private-test-order",
              currency: "CNY",
              observed_at: "2025-01-01T01:00:00Z",
              lines: [{ sku: "local-sku", quantity: 2, line_total: "76.90" }],
            },
          ),
        );
      });
    const counters = await record({ action: "list" }, "quotes");
    assert.equal(counters.total, 1);
    assert.equal(counters.items[0].buyer_offer_minor, 7600);
    const status = await record(
      { action: "status", approval_id: counters.items[0].approval_id },
      "quotes",
    );
    assert.deepEqual(status.item, counters.items[0]);
    assert.doesNotMatch(JSON.stringify(status), /fixture-buyer|floor_minor|signed_counter/);
    assert.equal(queue.list("pending").length, 1);
    console.log(
      "PASS isolated counter list and status via packaged skill without executing a decision",
    );
    const inquiry = operations.ingestSource({
      source_namespace: "manual-rfq",
      source_account_id: owner,
      external_inquiry_id: "inquiry-1",
      external_event_id: "event-1",
      event_kind: "message",
      raw_excerpt: "private-inquiry",
      received_at: new Date().toISOString(),
      operator: actor,
      parse_version: "v1",
    });
    operations.createOpportunity({
      source_id: inquiry.source.source_id,
      owner: actor,
      operator: actor,
      next_action: "confirm size",
      required_fields: ["quantity"],
      requirement_fields: [{ field: "quantity", value: 10, status: "UNKNOWN" }],
      basis: "manual",
    });
    const opportunities = await send(["activity", "opportunities"]);
    assert.equal(opportunities.total, 1);
    const target = opportunities.items[0];
    const task = {
      action: "followup",
      opportunity_id: target.opportunity_id,
      expected_revision: target.revision,
      due_at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const todo = await record(task);
    assert.equal(todo.status, "recorded");
    const retryTodo = await record(task);
    assert.equal(retryTodo.replay, true);
    assert.equal(retryTodo.record_id, todo.record_id);
    assert.equal(
      operations.listFollowUps().filter((item) => item.opportunity_id === target.opportunity_id)
        .length,
      1,
    );
    assert.equal(
      operations.listFollowUps().some((item) => item.external_call_started),
      false,
    );
    console.log(
      "PASS packaged skill schedules a single internal follow-up without outbound delivery",
    );
    const manage = (args) => record(args, "manage");
    const followup = async (id) =>
      (await send(["activity", "followups"])).items.find((t) => t.task_id === id);
    const originalTodo = await followup(todo.record_id);
    const move = {
      action: "followup_reschedule",
      task_id: originalTodo.task_id,
      expected_version: originalTodo.version,
      due_at: new Date(Date.now() + 7200000).toISOString(),
    };
    const moved = await manage(move);
    assert.equal(moved.previous_id, originalTodo.task_id);
    assert.equal((await followup(originalTodo.task_id)).status, "CANCELLED");
    assert.equal((await manage(move)).record_id, moved.record_id);
    const pending = await followup(moved.record_id);
    assert.equal(pending.due_at, move.due_at);
    const done = await manage({
      action: "followup_complete",
      task_id: pending.task_id,
      expected_version: pending.version,
    });
    assert.equal(done.state, "SUCCEEDED");
    assert.equal((await followup(moved.record_id)).status, "SUCCEEDED");
    assert.equal((await manage(move)).changed_since, true);
    console.log(
      "PASS packaged skill moves and completes an internal task without external delivery",
    );
    const entered = await record();
    assert.equal(entered.status, "recorded");
    assert.equal(entered.readback, "verified");
    const repeated = await record();
    assert.equal(repeated.record_id, entered.record_id);
    assert.equal(repeated.readback, "verified");
    assert.equal(repeated.replay, true);
    const orders = await send(["activity", "orders"]);
    assert.equal(orders.total, 1);
    assert.equal(orders.items[0].evidence_source, "manual_report");
    assert.equal(orders.items[0].payment_status, null);
    console.log(
      "PASS isolated manual order reported once by packaged skill without payment claims",
    );
    // First upload must use the newly authorized desktop, not the other fixture's pre-issued token.
    const first = await verifyOpeningAuthorization({
      verifyAnswer: (expected) => {
        const reader = new BuyerFollowups(join(dir, "case-queue"), owner, () =>
          new Date().toISOString(),
        );
        const ref = originalQuestion.case_ref;
        assert.equal(reader.readBuyer("buyer:wrong", "neg_isolated", ref), undefined);
        assert.equal(reader.readBuyer("buyer:original-private", "wrong", ref), undefined);
        const result = reader.readBuyer("buyer:original-private", "neg_isolated", ref);
        assert.equal(result.status, expected);
        assert.equal(result.answer, expected === "answered" ? "支持单色丝印" : undefined);
      },
      root,
      opening,
      sendOpening,
      local: url,
      oauth,
      actor,
      workbook,
      cli,
    });
    assert.equal(first.status, "succeeded");
    assert.equal(first.ignored_columns, 1);
    assert.equal(first.buyer_search?.state, "found");
    assert.equal(first.buyer_search?.row, 2);
    const replay = await send();
    assert.equal(replay.replay, true);
    assert.equal(replay.operation, first.operation);
    const sku = source.list()[0].sku;
    const beforeRecovery=source.list();
    const recovered=await verifyRecovery();
    assert.ok(recovered.id.startsWith("bound_"));
    assert.deepEqual(source.list(),beforeRecovery);
    const issuedAt = new Date().toISOString();
    const handler = createMerchantHandler({
      productSource: source.source,
      ledger: new LedgerStore({ dir: join(dir, "quote-terms"), now: () => issuedAt }),
      sender: actor,
      counterparty: "buyer:*",
      now: () => issuedAt,
      usePolicyQuoteTtl: true,
      merchantPolicy: () => policyRuntime.effective(),
    });
    const envelope = finalizeEnvelope({
      capability: "com.harrylabsj.kiwi.shopping.negotiation",
      protocol_version: "1.0",
      negotiation_id: "neg_automatic_time",
      exchange_id: "ex_automatic_time",
      message_id: "msg_automatic_time",
      actor: "buyer",
      action: "rfq",
      created_at: issuedAt,
      payload: {
        type: "rfq",
        items: [{ sku, quantity: { value: 1, unit: source.list()[0].unit } }],
      },
    });
    const result = await handler.handle({
      envelope,
      message: { role: "user", parts: [], messageId: envelope.message_id },
      taskId: "task_time",
      senderIdentity: "buyer:local-fixture",
    });
    const offer = result.message?.parts[0]?.data.knp_envelope.payload.terms;
    assert.equal(
      offer?.fulfillment_terms.delivery_before,
      new Date(Date.parse(issuedAt) + 3 * 86400000).toISOString(),
    );
    assert.equal(offer.valid_until, new Date(Date.parse(issuedAt) + 1800000).toISOString());
    assert.equal(offer.items[0].unit_price.amount_minor, 3990);
    console.log("PASS local A2A quote for the Excel SKU uses 3 days and 1800 seconds at CNY 39.90");
    const pricing = (args) => record(args, "pricing");
    const original = await pricing({ action: "read", sku });
    assert.equal(original.rule.global_discount_percent, 2);
    const outside = await pricing({ action: "preview", sku, discount_percent: 12 });
    assert.equal(outside.can_apply, false);
    assert.equal(outside.review_id, undefined);
    const trial = await pricing({ action: "preview", sku, discount_percent: 8 });
    assert.equal(trial.after.public_counter_bound_minor, 3671);
    assert.ok(!JSON.stringify(trial).includes("21.81"));
    const change = { action: "apply", review_id: trial.review_id };
    assert.equal((await pricing(change)).status, "applied");
    assert.equal((await pricing(change)).replay, true);
    assert.equal((await pricing({ action: "read", sku })).rule.sku_discount_percent, 8);
    assert.equal(policyRuntime.current().version, 2);
    assert.equal(policyRuntime.effective().min_unit_price_private, 21.81);
    console.log("PASS owner-bounded price preview, apply, readback and replay via packaged skill");
    const detail = await record({ title: "跨仓螺丝刀套装" }, "product");
    assert.equal(detail.product.sku, sku);
    assert.equal(detail.product.price, 39.9);
    const schedule = {
      action: "plan_create",
      sku,
      product_revision: detail.product.revision,
      effective_from: "now",
      quantity_min: 2,
    };
    const created = await manage(schedule);
    assert.equal(created.state, "ACTIVE");
    const planTarget = { sku, plan_id: created.record_id };
    const stop = await manage({ ...planTarget, action: "plan_pause", expected_revision: 1 });
    assert.equal(stop.state, "PAUSED");
    assert.equal((await manage(schedule)).changed_since, true);
    const resumed = await manage({ ...planTarget, action: "plan_resume", expected_revision: 2 });
    assert.equal(resumed.state, "ACTIVE");
    const plans = await send(["activity", "plans"]);
    assert.equal(plans.total, 1);
    assert.equal(plans.items[0].revision, 3);
    assert.equal(plans.items[0].quantity_min, 2);
    assert.equal((await source.source.getProduct(sku)).price, 39.9);
    console.log(
      "PASS packaged skill creates, pauses and resumes the original plan without changing product facts",
    );
    const update = {
      sku,
      expected_revision: detail.product.revision,
      changes: { price: "36.50", currency: "CNY", unit: "件", stock: 8 },
    };
    const edited = await record(update, "edit-product");
    assert.equal(edited.catalog_sync, "not_needed");
    assert.equal(edited.product.price, 36.5);
    assert.equal(edited.product.stock, 8);
    assert.equal((await record(update, "edit-product")).replay, true);
    const renamed = await record(
      {
        sku,
        expected_revision: edited.product.revision,
        changes: { title: "跨仓五金套装", category: "五金工具" },
      },
      "edit-product",
    );
    assert.equal(renamed.catalog_sync, "published");
    assert.equal(renamed.buyer_search.state, "found");
    assert.equal(renamed.product.stock, 8);
    const quoted = await source.source.getProduct(sku);
    assert.equal(quoted.price, 36.5);
    assert.equal(quoted.stock, 8);
    const state = await record({ action: "status", sku }, "listing");
    assert.equal(state.publication_state, "ACTIVE");
    const withdraw = { action: "withdraw", sku, expected_revision: state.revision };
    const off = await record(withdraw, "listing");
    assert.equal(off.publication_state, "WITHDRAWN");
    assert.equal(off.slots.used, state.slots.used - 1);
    assert.equal(source.describeSku(sku).available, false);
    assert.equal((await record(withdraw, "listing")).replay, true);
    const restore = { action: "restore", sku, expected_revision: off.revision };
    const on = await record(restore, "listing");
    assert.equal(on.publication_state, "ACTIVE");
    assert.equal(on.slots.used, state.slots.used);
    assert.equal((await record(restore, "listing")).replay, true);
    assert.equal((await source.source.getProduct(sku)).price, 36.5);
    const reception = (request) => record(request, "reception");
    const service = await reception({ action: "status" });
    assert.equal(service.service_state, "OPERATING");
    const pause = { action: "pause", review_id: service.review_id };
    const paused = await reception(pause);
    assert.equal(paused.status, "paused");
    assert.equal(serviceState.gateCheck().accepting, false);
    assert.deepEqual(await reception(pause), { ...paused, replayed: true });
    assert.equal((await reception({ action: "status" })).next_action, "resume");
    assert.equal((await source.source.getProduct(sku)).price, 36.5);
    console.log(
      "PASS packaged skill pauses incoming inquiries once and reads the original receipt",
    );
    console.log(
      "PASS packaged skill withdraws and restores the same SKU; quota, quoting and replay verified",
    );
    console.log(
      "PASS private price and stock edit, replay and verified public rename via packaged skill",
    );
  } finally {
    await handle.close();
    db.close();
  }
}
