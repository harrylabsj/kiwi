import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { renderMerchantManagementPage } from "../src/http/merchant-management/page.js";

const timestamp = "2026-12-04T17:15:02.123Z";
const beijing = "2026-12-05 01:15:02（北京时间）";

async function mount(responses: Record<string, unknown> = {}) {
  const html = renderMerchantManagementPage({ productAuthority: "file" });
  const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].map((match) => match[1]).join("\n");
  const elements = new Map<string, object>();
  const context = createContext({
    document: {
      querySelectorAll: () => [],
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, {});
        return elements.get(id);
      },
    },
    fetch: async () => new Response(null, { status: 401 }),
  });
  await runInContext(script, context);
  // Exercise the production renderers with API-shaped responses, without any merchant credentials.
  context["call"] = async (_method: string, path: string) => {
    if (!Object.hasOwn(responses, path)) throw new Error(`Unexpected request: ${path}`);
    return responses[path];
  };
  return (source: string): Promise<string> => runInContext(source, context);
}

describe("商家工作台北京时间", () => {
  it("会话列表、详情与时间线转换跨日时间，不把带 +08:00 的时间重复偏移", async () => {
    const negotiation = { negotiation_id: "neg-time", recorded_at: timestamp, phase: "OPEN", buyer_ref: "buyer-fixture" };
    const view = await mount({
      "/negotiations?limit=20&status=all": { items: [negotiation], total: 1 },
      "/negotiations/neg-time": { ...negotiation, timeline: [
        { at: "2026-12-05T00:05:06+08:00", direction: "buyer", action: "inquiry", summary: "询价" },
        { at: "", direction: "merchant", action: "offer", summary: "报价" },
        { at: "<span>invalid timestamp</span>", direction: "merchant", action: "offer", summary: "其他报价" },
      ] },
    });
    const list = await view("views.negotiations()");
    const detail = await view("negotiationDetail('neg-time')");
    expect(list).toContain(beijing);
    expect(detail).toContain(beijing);
    expect(detail).toContain("2026-12-05 00:05:06（北京时间）");
    expect(detail).toContain("<tr><td>—</td>");
    expect(detail).toContain("<tr><td>时间或时区不明</td>");
    expect(list + detail).not.toContain(timestamp);
    expect(detail).not.toContain("invalid timestamp");
    expect(detail).not.toContain("Invalid Date");
  });

  it("运行状态、待审批、经营计划、跟进任务和订单统一时间显示", async () => {
    const view = await mount({
      "/runtime/status": { service_state: "OPERATING", observed_at: timestamp, capabilities: {} },
      "/approvals": { items: [{ expires_at: timestamp }] },
      "/operating-plans": { plans: [{ effective_from: timestamp }] },
      "/opportunities": { opportunities: [{ next_action_due_at: timestamp }] },
      "/followups": { followups: [{ due_at: timestamp }] },
      "/orders": { orders: [{ observed_at: timestamp }] },
    });
    for (const name of ["status", "approvals", "operating", "sales", "outcomes"]) {
      const html = await view(`views.${name}()`);
      expect(html).toContain(beijing);
      expect(html).not.toContain(timestamp);
      if (name === "operating") expect(html).toContain("长期");
      if (name === "sales") expect(html.match(/北京时间/g)).toHaveLength(2);
    }
  });

  it("报告按北京时间展示既有统计窗口，不把 08:00 误写为自然日零点", async () => {
    const view = await mount({ "/reports?period=day": {
      window: { since: "2026-12-04", until_exclusive: "2026-12-05", basis: "UTC" },
      previous_window: { since: "2026-12-03", until_exclusive: "2026-12-04" },
      series: [{ day: "2026-12-04", contact_events: 1 }],
    } });
    const html = await view("views.reports()");
    for (const day of ["03", "04", "05"]) expect(html).toContain(`2026-12-${day} 08:00:00（北京时间）`);
    expect(html).toContain("统计日从北京时间 08:00 起算");
    expect(html).not.toContain("（UTC）");
  });
});
