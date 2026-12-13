import type { ReportWindow, ReportPeriod } from "./operations-report.js";

const DAY_MS = 86_400_000;

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function parseDay(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function addDays(day: string, delta: number): string {
  return new Date(parseDay(day).getTime() + delta * DAY_MS).toISOString().slice(0, 10);
}

/**
 * day/week/month 周期窗口（UTC）。
 * - day：今天 00:00Z 起 1 天；
 * - week：本周周一 00:00Z 起 7 天（周日归上一周，ISO 口径）；
 * - month：本月 1 号 00:00Z 起到下月 1 号（1 月的上一周期跨年到上一年 12 月）。
 */
/** UTC 日期窗口 → 北京时间边界（UTC 00:00 = 北京 08:00，固定 +08:00 无夏令时）。 */
export function reportWindowBeijing(
  window: ReportWindow,
): ReportWindow & { timezone: "Asia/Shanghai" } {
  return {
    since: `${window.since}T08:00:00+08:00`,
    until_exclusive: `${window.until_exclusive}T08:00:00+08:00`,
    timezone: "Asia/Shanghai",
  };
}

/** UTC ISO 时间 → 北京时间 ISO（固定 +08:00）。 */
export function beijingIso(utcIso: string): string {
  const ms = Date.parse(utcIso);
  if (!Number.isFinite(ms)) return utcIso;
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().replace(/Z$/, "+08:00");
}

export function reportWindow(
  period: ReportPeriod,
  now: Date,
): { current: ReportWindow; previous: ReportWindow } {
  const today = utcDay(now);
  if (period === "day") {
    return {
      current: { since: today, until_exclusive: addDays(today, 1) },
      previous: { since: addDays(today, -1), until_exclusive: today },
    };
  }
  if (period === "week") {
    const weekday = parseDay(today).getUTCDay(); // 0=周日
    const mondayOffset = weekday === 0 ? -6 : 1 - weekday;
    const monday = addDays(today, mondayOffset);
    return {
      current: { since: monday, until_exclusive: addDays(monday, 7) },
      previous: { since: addDays(monday, -7), until_exclusive: monday },
    };
  }
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const monthFirst = `${String(year).padStart(4, "0")}-${String(month + 1).padStart(2, "0")}-01`;
  const nextMonth =
    month === 11 ? `${year + 1}-01-01` : `${year}-${String(month + 2).padStart(2, "0")}-01`;
  const prevMonthFirst =
    month === 0 ? `${year - 1}-12-01` : `${year}-${String(month).padStart(2, "0")}-01`;
  return {
    current: { since: monthFirst, until_exclusive: nextMonth },
    previous: { since: prevMonthFirst, until_exclusive: monthFirst },
  };
}

export function daysBetween(window: ReportWindow): string[] {
  const days: string[] = [];
  for (let day = window.since; day < window.until_exclusive; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}
