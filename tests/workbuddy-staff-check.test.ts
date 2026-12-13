import { describe, expect, it, vi } from "vitest";
import { buildMerchantMcpTools } from "../src/mcp/merchant-tools.js";
import { READ_AUDIT_TOOLS, readAuditObjectId } from "../src/mcp/read-audit.js";
import { STAFF_CHECK, staffChecks } from "../src/mcp/staff-check-input.js";
import { runStaffRehearsal } from "../src/workbuddy-adapter/staff-check.js";
import { parseStaffCheck } from "../src/http/merchant-management/staff-check.js";

const request = { sku: "CUP-01", quantity: 10 };
const checked_at = "2026-12-13T05:00:00.000Z";
const states = staffChecks.map((id, i) => ({
  id, status: i === 0 ? "pass" as const : i === 1 ? "attention" as const : "unknown" as const,
}));
const owner = { merchant_id: "shop", principal_id: "owner", scopes: ["merchant:read"] };
const payload = { ...request, checked_at, simulation: true, checks: states };
function local() {
  const staffCheck = vi.fn((v: typeof request) => ({
    ...parseStaffCheck(v), title: "private-title", checked_at,
    checks: states.map(c => ({ ...c, detail: "private-rule" })),
  }));
  const tools = buildMerchantMcpTools({} as never, { fileProducts: {
    merchantId: "shop", ownerPrincipalId: "owner", list: async () => [], staffCheck,
  }});
  return { tools, staffCheck };
}
function desktop(body: Record<string, unknown>, scope = owner.scopes, enabled = true) {
  const callTool = vi.fn(async () => ({ isError: false, text: "private", structuredContent: body }));
  const clientFor = vi.fn(async () => ({ listTools: async () => enabled ? [{ name: STAFF_CHECK }] : [], callTool }));
  return { callTool, clientFor, ensureToken: async () => ({ scope }) };
}
describe("会话店员体检", () => {
  it("只向本店店主返回八项结果，不将后台文案和价格投射到会话", async () => {
    const { tools, staffCheck } = local();
    expect(tools.listTools(owner.scopes).some(t => t.name === STAFF_CHECK)).toBe(true);
    expect(tools.listTools().some(t => t.name === STAFF_CHECK)).toBe(false);
    const response = await tools.call(STAFF_CHECK, request, owner.scopes, owner);
    expect(response.structuredContent).toEqual(payload);
    expect(JSON.stringify(response)).not.toContain("private");
    expect(staffCheck).toHaveBeenCalledOnce();
    expect(READ_AUDIT_TOOLS.has(STAFF_CHECK)).toBe(true);
    expect(readAuditObjectId(STAFF_CHECK, request)).toBeUndefined();
  });
  it("拒绝跨店、非店主、无读取权限以及静态调用", async () => {
    const { tools, staffCheck } = local();
    const attempts = [
      tools.call(STAFF_CHECK, request),
      tools.call(STAFF_CHECK, request, undefined, owner),
      tools.call(STAFF_CHECK, request, [], owner),
      ...[{ merchant_id: "other" }, { principal_id: "other" }, { scopes: [] }].map(change =>
        tools.call(STAFF_CHECK, request, owner.scopes, { ...owner, ...change })),
    ];
    for (const result of await Promise.all(attempts)) expect(result.isError).toBe(true);
    expect(staffCheck).not.toHaveBeenCalled();
  });
  it.each([{ quantity: 0 }, { quantity: 1.5 }, { quantity: 1000001 }, { sku: "a b" },
    { sku: "__proto__" }, { send: true }, { merchant_id: "other" }])("拒绝非法参数 %j", async patch => {
    const v = { ...request, ...patch };
    const { tools, staffCheck } = local();
    expect((await tools.call(STAFF_CHECK, v, owner.scopes, owner)).isError).toBe(true);
    expect(staffCheck).not.toHaveBeenCalled();
    const client = desktop(payload);
    expect((await runStaffRehearsal(client, v)).status).toBe("invalid");
    expect(client.clientFor).not.toHaveBeenCalled();
  });
  it("旧服务和授权不足均不能改用真实询价", async () => {
    for (const client of [desktop(payload, []), desktop(payload, owner.scopes, false)]) {
      expect((await runStaffRehearsal(client, request)).status).toBe("blocked");
      expect(client.callTool).not.toHaveBeenCalled();
    }
  });
  it("桌面只保留枚举，不采信服务返回的额外指令", async () => {
    const client = desktop({ ...payload, title: "private", checks: states.map(c => ({ ...c, detail: "private" })) });
    expect(await runStaffRehearsal(client, request)).toEqual({
      ...payload, status: "verified", inquiry_sent: false, approval_created: false,
    });
    expect(client.callTool).toHaveBeenCalledExactlyOnceWith(STAFF_CHECK, request);
  });
  it.each([{ truncated: true }, { simulation: false }, { sku: "wrong" }, { quantity: 11 },
    { checked_at: "no" }, { checks: states.slice(1) }, { checks: [...states].reverse() },
    { checks: states.map(c => ({ ...c, status: "invalid" })) }])("不确认错配或残缺的结果 %j", async change => {
    expect((await runStaffRehearsal(desktop({ ...payload, ...change }), request)).status).toBe("unverified");
  });
});
