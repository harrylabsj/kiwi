import { createHash } from "node:crypto";

/** Versioned reference for the active Catalog binding. Never use a shop name,
 * mutable card revision, short-lived JWS or user-supplied address as identity. */
export function storeBindingReference(facts: {
  merchantId: string;
  agentId: string;
  bindingId: string;
  bindingVersion: number;
  keyThumbprint: string;
  runtimeOrigin: string;
  a2aEndpoint: string;
}) {
  const fields = [
    facts.merchantId,
    facts.agentId,
    facts.bindingId,
    facts.keyThumbprint,
    facts.runtimeOrigin,
    facts.a2aEndpoint,
  ];
  if (
    !fields.every((field) => typeof field === "string" && field.length > 0) ||
    !Number.isSafeInteger(facts.bindingVersion) ||
    facts.bindingVersion < 1
  )
    throw Error("Incomplete binding");
  return (
    "bound_" +
    createHash("sha256")
      .update(JSON.stringify(["kiwi-store/v1", ...fields, facts.bindingVersion]))
      .digest("hex")
  );
}
