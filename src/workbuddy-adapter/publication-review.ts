import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Store = {
  ensureToken(): Promise<{ scope: string[] }>;
  clientFor(): Promise<Pick<FixedInstanceMcpClient, "callTool" | "listTools">>;
};
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 2000000;
function lines(value: unknown, expected: number) {
  if (
    !Array.isArray(value) ||
    value.length !== expected ||
    value.length > 100 ||
    !value.every((n) => Number.isSafeInteger(n) && n > 0 && n <= 1048576)
  )
    throw Error("Invalid row");
  return value as number[];
}
/** Display only bounded counts and workbook row numbers. Never echo catalogue
 * content, a draft or a remote diagnostic to the conversation. */
export async function reviewPublications(store: Store): Promise<Record<string, unknown>> {
  const unknown = { status: "unverified", code: "CHECK_PUBLICATION_HISTORY" };
  try {
    const { scope } = await store.ensureToken();
    if (!scope.includes("merchant:read") || !scope.includes("merchant:excel-publish"))
      return { status: "blocked", code: "EXCEL_AUTHORIZATION_REQUIRED" };
    const client = await store.clientFor();
    const name = "kiwi_merchant_publication_review";
    if (!(await client.listTools()).some((t) => t.name === name)) return unknown;
    const result = await client.callTool(name, {});
    const data = result.structuredContent;
    if (result.isError || !data || data.truncated) return unknown;
    const {
      status,
      pending_batches,
      uncertain_items,
      unsent_items,
      open_previews,
      recovered_items,
    } = data;
    if (
      !count(pending_batches) ||
      !count(uncertain_items) ||
      !count(unsent_items) ||
      !count(open_previews) ||
      !count(recovered_items) ||
      !Array.isArray(data.examples) ||
      data.examples.length !== Math.min(pending_batches, 6) ||
      status !== (pending_batches + open_previews > 0 ? "pending" : "clear") ||
      (pending_batches === 0) !== (uncertain_items + unsent_items === 0) ||
      pending_batches > uncertain_items + unsent_items
    )
      return unknown;
    let checking = 0,
      waiting = 0;
    const examples = data.examples.map(
      ({ kind, ref, uncertain, unsent, uncertain_rows, unsent_rows }) => {
        if (
          !["excel", "edit", "listing", "visibility"].includes(kind) ||
          typeof ref !== "string" ||
          !/^[a-f0-9]{12}$/.test(ref) ||
          !count(uncertain) ||
          !count(unsent) ||
          uncertain + unsent === 0
        )
          throw Error("Bad publication");
        checking += uncertain;
        waiting += unsent;
        const item = { kind, ref, uncertain, unsent };
        if (kind !== "excel") return item;
        const check = lines(uncertain_rows, uncertain),
          saved = lines(unsent_rows, unsent);
        if (new Set([...check, ...saved]).size !== check.length + saved.length)
          throw Error("Duplicate row");
        return { ...item, uncertain_rows: check, unsent_rows: saved };
      },
    );
    if (
      checking > uncertain_items ||
      waiting > unsent_items ||
      (pending_batches === examples.length &&
        (checking !== uncertain_items || waiting !== unsent_items))
    )
      return unknown;
    return {
      status,
      pending_batches,
      uncertain_items,
      unsent_items,
      open_previews,
      recovered_items,
      examples,
    };
  } catch {
    return unknown;
  }
}
