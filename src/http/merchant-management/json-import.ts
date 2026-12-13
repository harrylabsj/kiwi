import { createHash } from "node:crypto";
import { ManagementError, type OperationReceipt } from "../../merchant/application/service.js";
import { parseLegacyProducts, JsonImportError } from "../../cloud/product-json.js";
import {
  parseProductTable,
  productTableDigest,
  type CloudProductTable,
  type CloudProductRecord,
} from "../../cloud/product-source.js";
import { checkPublicationRollback } from "../../cloud/publication-review.js";
import type { TradePlatformRule } from "../../handoff/trade-platform-rules.js";
import {
  managementRequestDigest as hash,
  type MerchantManagementOperationStore,
} from "./operation-store.js";

export type ProductJsonAccess = {
  owner: string;
  origin: string;
  dataDir: string;
  binding: () => Promise<string | undefined>;
  table: () => CloudProductTable | undefined;
};

function hold(): never {
  throw new ManagementError(
    "precondition_changed",
    "原店、文件、登录或商品记录已变化，请核对原店后重新预览。",
  );
}

const command = "products.json_import";
export function planJsonImport(
  raw: string,
  current: CloudProductTable,
  owner: string,
  rules?: readonly TradePlatformRule[],
) {
  const merged = new Map(current.products.map((item) => [item.sku, item]));
  if (
    !current.merchant_id ||
    current.runtime_owner_id !== owner ||
    current.source !== "merchant_upload" ||
    current.schema_version !== "0.1.2" ||
    merged.size !== current.products.length
  )
    hold();
  const upload = parseLegacyProducts(raw, rules, (sku) => merged.get(sku)?.title);
  // Pre-binding exports may contain only the historical local tenant ID.
  if (
    (upload.runtime_owner_id !== undefined && upload.runtime_owner_id !== owner) ||
    (upload.merchant_id !== undefined &&
      upload.merchant_id !== current.merchant_id &&
      !(upload.runtime_owner_id === undefined && upload.merchant_id === owner))
  )
    hold();
  const normalized = new Map(current.products.map((p) => [p.sku.normalize("NFKC"), p.sku]));
  const changes = upload.products.map((item, i) => {
    const prior = merged.get(item.sku);
    if (
      (!prior && normalized.has(item.sku.normalize("NFKC"))) ||
      item.test ||
      prior?.test ||
      (prior?.status === "paused" && item.status !== "paused")
    )
      throw new JsonImportError("JSON_PROTECTED", i + 1);
    const next: CloudProductRecord = { ...prior, ...item };
    if (
      item.public_details !== undefined &&
      hash(item.public_details) !== hash(prior?.public_details ?? {})
    ) {
      next.public_details_revision = hash({
        sku: item.sku,
        previous_revision: prior?.public_details_revision,
        public_details: item.public_details,
      });
    }
    const fields = Object.keys(next).filter(
      (key) =>
        key !== "public_details_revision" &&
        JSON.stringify(prior?.[key as keyof CloudProductRecord]) !==
          JSON.stringify(next[key as keyof CloudProductRecord]),
    );
    if (prior && fields.length && Date.parse(item.updated_at) <= Date.parse(prior.updated_at))
      throw new JsonImportError("JSON_STALE", i + 1);
    if (!prior || fields.length) merged.set(item.sku, next);
    return {
      row: i + 1,
      sku: item.sku,
      title: item.title,
      currency: item.currency,
      unit: item.unit,
      action: !prior ? "added" : fields.length ? "updated" : "unchanged",
      fields: fields.map((field) => ({
        field,
        before: prior?.[field as keyof CloudProductRecord] ?? null,
        after: next[field as keyof CloudProductRecord] ?? null,
      })),
    };
  });
  const added = changes.filter((r) => r.action === "added").length;
  const updated = changes.filter((r) => r.action === "updated").length;
  const table = { ...current, products: [...merged.values()] };
  if (added + updated)
    table.generated_at = new Date(
      Math.max(
        Date.parse(current.generated_at),
        Date.parse(upload.generated_at),
        ...upload.products.map((p) => Date.parse(p.updated_at)),
      ),
    ).toISOString();
  // Match the canonical field ordering used when the file is read back.
  const normalizedTable = parseProductTable(
    table,
    "origin",
    rules,
    (sku) => current.products.find((p) => p.sku === sku)?.title,
  );
  return {
    table: normalizedTable,
    preview: {
      added,
      updated,
      unchanged: changes.length - added - updated,
      kept: current.products.length - (changes.length - added),
      removed: 0,
      changes,
    },
  };
}

// Only the authenticated owner page uses this path. No JSON or prices are
// stored in the confirmation record, a model context or the operation log.
export function reviewJsonImport(input: {
  body: Record<string, unknown>;
  access: ProductJsonAccess;
  binding: string;
  login: string;
  merchantId: string;
  operations: MerchantManagementOperationStore;
  rules?: readonly TradePlatformRule[];
  commit: (table: CloudProductTable) => { digest: string };
}) {
  const { body, access, binding, login, merchantId, operations } = input;
  if (!binding || binding !== body.binding || !/^bound_[0-9a-f]{64}$/.test(binding)) hold();
  const action = body.action;
  if (action === "inspect" && Object.keys(body).length === 2) {
    const base = access.table();
    if (!base?.merchant_id || base.runtime_owner_id !== merchantId) hold();
    const localCheck = (id: string) =>
      createHash("sha256")
        .update(JSON.stringify(["kiwi-json-target-v1", binding, id]))
        .digest("hex");
    return {
      status: "verified",
      local_owner: localCheck(merchantId),
      catalog_owner: localCheck(base.merchant_id),
    };
  }
  if (
    (action !== "preview" && action !== "save" && action !== "receipt") ||
    typeof body.source !== "string" ||
    Object.keys(body).sort().join() !==
      (action === "preview" ? "action,binding,source" : "action,binding,ref,source")
  )
    throw new ManagementError("invalid_input", "请核对原文件和办理方式。");
  const ref = typeof body.ref === "string" ? body.ref : "";
  if (action !== "preview" && !/^mcf_[A-Za-z0-9_-]{24}$/.test(ref)) hold();
  const subject = { merchantId, actorId: access.owner };
  const source = createHash("sha256").update(body.source).digest("hex");
  const requestDigest = hash({ binding, source });
  const intent = { ...subject, commandType: command, idempotencyKey: ref, requestDigest };
  const receipt = (r: OperationReceipt) => ({
    status: r.status === "succeeded" ? "saved" : "unverified",
    published: false,
    operation_id: r.operation_id,
    replay: true,
  });
  if (action !== "preview") {
    const prior = operations.probe(intent);
    if (prior.kind === "replay") return receipt(prior.receipt);
    if (prior.kind !== "miss" || action === "receipt") hold();
  }
  if (checkPublicationRollback(access.dataDir) !== "clear")
    throw new ManagementError("conflict", "请先在原店核对未办结的商品操作或等待预览过期。");
  const base = access.table();
  if (!base) hold();
  let plan: ReturnType<typeof planJsonImport>;
  try {
    plan = planJsonImport(body.source, base, merchantId, input.rules);
  } catch (error) {
    if (error instanceof ManagementError) throw error;
    return {
      status: "invalid",
      code: error instanceof JsonImportError ? error.code : "JSON_INVALID",
      ...(error instanceof JsonImportError && error.row ? { row: error.row } : {}),
    };
  }
  const target = productTableDigest(plan.table);
  const confirmation = {
    ...subject,
    target: command,
    targetDigest: hash({ requestDigest, login, base: productTableDigest(base), target }),
  };
  if (action === "preview") {
    if (!plan.preview.added && !plan.preview.updated)
      return { status: "unchanged", ...plan.preview };
    return {
      status: "review",
      ...plan.preview,
      ...operations.createConfirmation({ ...confirmation, ttlMs: 300000 }),
    };
  }
  const begun = operations.begin(intent);
  if (begun.kind === "replay") return receipt(begun.receipt);
  if (begun.kind !== "execute") hold();
  if (!operations.consumeConfirmation({ ...confirmation, ref })) {
    operations.release(begun.operationId);
    hold();
  }
  const timestamp = new Date().toISOString();
  const op: OperationReceipt = {
    operation_id: begun.operationId,
    command_type: command,
    status: "unknown",
    created_at: timestamp,
    completed_at: null,
    resource_ref: null,
    result_revision: null,
    support_id: "sup_" + begun.operationId.slice(-8),
  };
  try {
    if (
      input.commit(plan.table).digest === target &&
      productTableDigest(access.table()!) === target
    ) {
      op.status = "succeeded";
      op.completed_at = new Date().toISOString();
      op.resource_ref = "products-table:" + target;
    }
  } catch {
    /* A write may have landed. Never retry a failed readback. */
  }
  operations.complete(begun.operationId, op.status === "succeeded" ? "succeeded" : "unknown", op);
  return { ...receipt(op), replay: false };
}
