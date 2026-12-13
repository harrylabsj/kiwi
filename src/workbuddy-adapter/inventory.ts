import type { FixedInstanceMcpClient } from "./mcp-client.js";
type Data = Record<string, unknown>;
type Client = Pick<FixedInstanceMcpClient, "listTools" | "callTool">;
type Store = {
  ensureToken(): Promise<{ scope: string[]; access_token: string }>;
  clientFor(): Promise<Client>;
  verifiedReference(client: Client): string | undefined;
};
const inventory = "kiwi_merchant_get_inventory";
const detail = "kiwi_merchant_get_product";
const stamp = (value: unknown): value is string =>
  typeof value === "string" &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const label = (s: unknown): s is string =>
  typeof s === "string" &&
  !!s &&
  s.trim() === s &&
  s.length <= 128 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);

/** Compare one recorded quantity only. Never infer a reservation or quote from a file row. */
export async function runInventory(
  store: Store,
  input: Data | undefined,
  current: () => boolean,
  now = Date.now,
): Promise<Data> {
  const sku = input?.sku,
    quantity = input?.quantity;
  if (
    !input ||
    !label(sku) ||
    Object.hasOwn(Object.prototype, sku) ||
    (Object.keys(input).sort().join() !== "sku" &&
      (Object.keys(input).sort().join() !== "quantity,sku" ||
        typeof quantity !== "number" ||
        !Number.isSafeInteger(quantity) ||
        quantity < 1))
  )
    return { status: "invalid", code: "INVALID_INVENTORY_REQUEST" };
  const unknown = { status: "unverified", code: "RECHECK_STORE_INVENTORY" };
  try {
    const first = await store.ensureToken();
    if (!first.access_token || !first.scope.includes("merchant:read") || !current()) return unknown;
    const client = await store.clientFor(),
      ref = store.verifiedReference(client);
    if (!ref || !/^bound_[a-f0-9]{64}$/.test(ref)) return unknown;
    const tools = await client.listTools();
    const properties = tools.find((t) => t.name === inventory)?.inputSchema?.properties as
      Data | undefined;
    if (!properties?.verify_store || !tools.some((t) => t.name === detail))
      return { status: "blocked", code: "INVENTORY_CHECK_UNAVAILABLE" };
    const read = async (name: string, args: Data) => {
      const r = await client.callTool(name, args),
        b = r.structuredContent;
      if (r.isError || b?.source !== "file-product-table" || b.truncated || !current())
        throw Error();
      return b;
    };
    const p = (await read(detail, { sku })).product as Data | undefined;
    if (
      !p ||
      p.sku !== sku ||
      typeof p.revision !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(p.revision)
    )
      return unknown;
    const started = now();
    const result = await read(inventory, { sku, verify_store: true }),
      s = result.snapshot as Data | undefined;
    const latest = await store.ensureToken();
    const completed = now();
    if (
      !current() ||
      latest.access_token !== first.access_token ||
      !latest.scope.includes("merchant:read") ||
      result.binding_ref !== ref ||
      !s ||
      s.sku !== sku ||
      s.revision !== p.revision ||
      !label(s.unit) ||
      p.unit !== s.unit ||
      typeof s.paused !== "boolean" ||
      s.paused !== p.paused ||
      !stamp(s.observed_at) ||
      !stamp(s.updated_at) ||
      !stamp(s.valid_until) ||
      typeof p.valid_until !== "string" ||
      Date.parse(p.valid_until) !== Date.parse(s.valid_until) ||
      completed < started ||
      Date.parse(s.observed_at) < started - 120000 ||
      Date.parse(s.observed_at) > completed + 120000 ||
      Date.parse(s.updated_at) > Date.parse(s.observed_at) + 120000 ||
      (result.source_declaration !== "matches" &&
        result.source_declaration !== "different" &&
        result.source_declaration !== "unspecified")
    )
      return unknown;
    const stock = s.stock;
    if (
      p.stock !== stock ||
      !(stock === null || (typeof stock === "number" && Number.isSafeInteger(stock) && stock >= 0))
    )
      return unknown;
    const expired = Date.parse(s.valid_until) <= Math.max(Date.parse(s.observed_at), completed);
    const comparison =
      s.paused || expired
        ? "inactive"
        : stock === null
          ? "unknown"
          : stock === 0
            ? "empty"
            : typeof quantity !== "number"
              ? "recorded"
              : stock < quantity
                ? "below_requested"
                : "covers_requested";
    return {
      status: "verified",
      source: "file-product-table",
      source_declaration: result.source_declaration,
      sku,
      unit: s.unit,
      recorded_stock: stock,
      record_updated_at: s.updated_at,
      observed_at: s.observed_at,
      valid_until: s.valid_until,
      paused: s.paused,
      expired,
      ...(quantity === undefined ? {} : { quantity }),
      comparison,
    };
  } catch {
    return unknown;
  }
}
