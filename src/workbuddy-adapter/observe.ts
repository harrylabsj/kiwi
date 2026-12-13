import { OBSERVE, validObservation, projectReport, projectPage } from "../mcp/observation.js";
import type { MerchantOperationsReport } from "../merchant/operations-report.js";
import type { FixedInstanceMcpClient } from "./mcp-client.js";

type Data = Record<string, unknown>;
type Client = Pick<FixedInstanceMcpClient, "callTool" | "listTools">;
type Store = {
  ensureToken(): Promise<{ scope: string[]; access_token: string }>;
  clientFor(): Promise<Client>;
  verifiedReference(client: Client): string | undefined;
};
// Construct the comparison rows from the validated values, not free-form model text.
export function reportSummary(result: ReturnType<typeof projectReport>) {
  const { period, window_beijing, generated_at_beijing, metrics, top_skus } = result.report;
  const count = (name: string) => {
    const value = metrics[name] as { available: boolean; value?: number };
    return value.available ? String(value.value) : "不可得";
  };
  const title = { day: "日报", week: "周报", month: "月报" }[period];
  const leading =
    top_skus === null
      ? "不可得"
      : top_skus.length
        ? String(top_skus[0]!.contact_events)
        : "无商品记录";
  return [
    title + "（UTC 自然周期）",
    "北京时间 " + window_beijing.since + " 至 " + window_beijing.until_exclusive + "（不含）",
    "统计截至 " + generated_at_beijing,
    "询价次数 " + count("inquiry_events"),
    "询价买家数 " + count("inquiry_buyers"),
    "磋商数 " + count("negotiations"),
    "非绑定协议数 " + count("agreements_reached"),
    "最热商品触达次数 " + leading,
  ].join("，");
}

export async function runObservation(
  store: Store,
  input: Data | undefined,
  current: () => boolean,
): Promise<Data> {
  const unknown = { status: "unverified", code: "CHECK_ORIGINAL_STORE" };
  if (!input || !validObservation(input)) return { status: "invalid", code: "INVALID_OBSERVATION" };
  try {
    const token = await store.ensureToken();
    if (!token.scope.includes("merchant:read") || !current()) return unknown;
    const client = await store.clientFor();
    const ref = store.verifiedReference(client);
    if (!ref || !/^bound_[a-f0-9]{64}$/.test(ref)) return unknown;
    if (!(await client.listTools()).some((t) => t.name === OBSERVE))
      return { status: "blocked", code: "OBSERVATION_UNAVAILABLE" };
    const response = await client.callTool(OBSERVE, input);
    const b = response.structuredContent;
    if (
      response.isError ||
      !b ||
      b.truncated ||
      b.binding_ref !== ref ||
      b.source !== "store-observation" ||
      (await store.ensureToken()).access_token !== token.access_token ||
      !current()
    )
      return unknown;
    if (
      b.status === "blocked" &&
      (b.code === "OBSERVATION_CHANGED" || b.code === "OBSERVATION_TOO_LARGE")
    )
      return { status: "blocked", code: b.code };
    if (input.action === "report") {
      const report = projectReport(b.report as MerchantOperationsReport, input.period, Date.now());
      return b.status === report.status && b.action === "report"
        ? { ...report, summary: reportSummary(report) }
        : unknown;
    }
    const page = projectPage(input, b);
    if (Math.abs(Date.parse(page.observed_at) - Date.now()) > 300000) return unknown;
    return page;
  } catch {
    return unknown;
  }
}
