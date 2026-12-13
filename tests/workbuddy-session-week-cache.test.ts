import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { reportWindow } from "../src/merchant/operations-report.js";
import { readSessionWeek, type WeekRead } from "../src/workbuddy-adapter/session-week.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture(start: string) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "kiwi-scope-test-"));
  dirs.push(dataDir);
  let clock = Date.parse(start),
    reads = 0;
  const input: WeekRead = {
    dataDir,
    sessionId: "real-host-test-id",
    source: "https://merchant.invalid",
    credentialKey: randomBytes(32),
    refresh: false,
    now: () => clock,
    verifyLocalAccess: async () => {},
    verifyRemoteAccess: async () => true,
    fetchReport: async () => {
      reads++;
      const at = new Date(clock),
        window = reportWindow("week", at);
      return {
        period: "week",
        window: { ...window.current, basis: "UTC" },
        previous_window: window.previous,
        generated_at: at.toISOString(),
        metrics: Object.fromEntries(
          [
            "distinct_buyers",
            "contact_events",
            "negotiations",
            "agreements_reached",
            "human_escalations",
          ].map((k) => [k, { available: true, value: 0 }]),
        ),
      };
    },
  };
  return {
    input,
    advance: (ms: number) => {
      clock += ms;
    },
    reads: () => reads,
  };
}
it("同一周的追问保留原生成时间，明确刷新和 UTC 周一切换各触发取数", async () => {
  const session = fixture("2026-12-01T12:00:00Z");
  const initial = await readSessionWeek(session.input);
  session.advance(15 * 60_000);
  const followup = await readSessionWeek(session.input);
  expect(followup.read).toBe("reused");
  expect(followup.report.generated_at).toBe(initial.report.generated_at);
  session.advance(2 * 86_400_000);
  expect((await readSessionWeek(session.input)).read).toBe("reused");
  expect(session.reads()).toBe(1);
  const refreshed = await readSessionWeek({ ...session.input, refresh: true });
  expect(refreshed.read).toBe("fetched");
  expect(refreshed.report.generated_at).not.toBe(initial.report.generated_at);
  expect(session.reads()).toBe(2);
  const week = fixture("2026-11-29T23:59:59Z");
  const before = await readSessionWeek(week.input);
  week.advance(1_001);
  const after = await readSessionWeek(week.input);
  expect(before.report.window.since).toBe("2026-11-23");
  expect(after.report.window.since).toBe("2026-11-30");
  expect(week.reads()).toBe(2);
});
it("清理过期记录有界且不会逐出其他本周有效会话", async () => {
  const f = fixture("2026-12-01T12:00:00Z");
  const first = await readSessionWeek(f.input);
  const db = new DatabaseSync(path.join(f.input.dataDir, "insights-reports", "week.sqlite"));
  try {
    const insert = db.prepare("INSERT INTO week_reports (id,expires,payload) VALUES (?,?,?)");
    const end = Date.parse("2026-12-07T00:00:00Z");
    for (let i = 0; i < 132; i++) {
      insert.run("expired-" + i, 1, new Uint8Array(0));
      insert.run("live-" + i, end, new Uint8Array(0));
    }
    const another = await readSessionWeek({ ...f.input, sessionId: "another-session" });
    expect(another.read).toBe("fetched");
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM week_reports WHERE expires=1").get()?.count,
    ).toBe(4);
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM week_reports WHERE expires=?").get(end)?.count,
    ).toBe(134);
    const original = await readSessionWeek(f.input);
    expect(original.read).toBe("reused");
    expect(original.report.generated_at).toBe(first.report.generated_at);
  } finally {
    db.close();
  }
});
it("远端无法证明权限时重新直读，明确刷新失败后不会恢复旧快照", async () => {
  const f = fixture("2026-12-01T12:00:00Z");
  await readSessionWeek(f.input);
  expect((await readSessionWeek({ ...f.input, verifyRemoteAccess: async () => false })).read).toBe(
    "fetched",
  );
  await expect(
    readSessionWeek({
      ...f.input,
      refresh: true,
      fetchReport: async () => {
        throw Error("unavailable");
      },
    }),
  ).rejects.toThrow();
  expect((await readSessionWeek(f.input)).read).toBe("fetched");
  expect(f.reads()).toBe(3);
});
it("窗口错配和畸形报表不入缓存", async () => {
  const f = fixture("2026-12-01T12:00:00Z");
  await expect(
    readSessionWeek({
      ...f.input,
      fetchReport: async () => ({
        period: "week",
        window: { basis: "UTC", since: "2026-11-23", until_exclusive: "2026-11-30" },
      }),
    }),
  ).rejects.toThrow();
  await expect(readSessionWeek({ ...f.input, fetchReport: async () => ({}) })).rejects.toThrow();
  expect((await readSessionWeek(f.input)).read).toBe("fetched");
  expect(f.reads()).toBe(1);
});

it("周报不能把询价缺失或仅有询价的记录说成全部为零",async()=>{
  const {input}=fixture("2026-12-01T12:00:00Z");
  for(const [metric,status] of [[{available:false},"partial"],[{available:true,value:1},"ready"]] as const){
    const result=await readSessionWeek({...input,refresh:true,fetchReport:async()=>{
      const report=await input.fetchReport() as {metrics:Record<string,unknown>};
      report.metrics.inquiry_events=metric;
      return report;
    }});
    expect(result.status).toBe(status);
  }
});
