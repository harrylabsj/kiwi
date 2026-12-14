import { createHash } from "node:crypto";

export const VERIFY_MIGRATION = "kiwi_merchant_verify_migration";
// Only these stable local reasons may cross the merchant conversation boundary.
const migrationHolds = new Set([
  "incompatible_runtime",
  "service_not_operating",
  "protected_channel_in_use",
  "pending_approval",
  "pending_reconciliation",
  "approval_recovery_required",
  "device_authority_unverified",
  "approval_in_progress",
  "pending_publication",
  "publication_check_unavailable",
  "desktop_authorization_required",
  "desktop_read_required",
  "binding_not_verified",
  "public_card_unverified",
  "store_not_ready",
  "check_unavailable",
]);
export function isMigrationHold(value: unknown): value is string {
  return typeof value === "string" && migrationHolds.has(value);
}

export const migrationSchema = {
  type: "object",
  additionalProperties: false,
  required: ["binding_ref", "count", "digest", "ticket"],
  properties: {
    binding_ref: { type: "string", pattern: "^bound_[a-f0-9]{64}$" },
    count: { type: "integer", minimum: 1 },
    digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
    ticket: { type: "string", pattern: "^[a-f0-9]{64}$" },
    weixin_ticket: { type: "string", pattern: "^[a-f0-9]{64}$" },
    collection_ticket: { type: "string", pattern: "^[a-f0-9]{64}$" },
  },
};

/** Hash only the existing owner-visible product projection. Normalize missing
 * optionals explicitly and compare the exact sequence returned by pagination. */
export function migrationDigest(ref: string, rows: readonly Record<string, unknown>[]) {
  const hash = createHash("sha256").update(
    JSON.stringify(["kiwi-owner-read-v1", ref, rows.length]),
  );
  const skus = new Set<string>();
  const owner = rows[0]?.merchant_id;
  for (const row of rows) {
    if (
      !owner ||
      typeof owner !== "string" ||
      row.merchant_id !== owner ||
      typeof row.sku !== "string" ||
      !row.sku ||
      skus.has(row.sku) ||
      typeof row.title !== "string" ||
      !row.title ||
      typeof row.price !== "number" ||
      !Number.isFinite(row.price) ||
      typeof row.currency !== "string" ||
      typeof row.unit !== "string" ||
      row.price_unit !== "major" ||
      typeof row.paused !== "boolean" ||
      typeof row.valid_until !== "string" ||
      !(
        row.stock === null ||
        (typeof row.stock === "number" && Number.isSafeInteger(row.stock) && row.stock >= 0)
      ) ||
      !(row.category === undefined || typeof row.category === "string")
    )
      throw Error("Invalid product projection");
    skus.add(row.sku);
    hash
      .update("\n")
      .update(
        JSON.stringify([
          owner,
          row.sku,
          row.title,
          row.price,
          row.currency,
          row.unit,
          row.price_unit,
          row.stock,
          row.paused,
          row.valid_until,
          row.category ?? null,
        ]),
      );
  }
  return hash.digest("hex");
}
