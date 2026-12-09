import { dayInTimeZone, shiftDay } from "./format";
import type { ThreadUsage } from "./types";

export function recapWindows(now: Date, timeZone: string) {
  const today = dayInTimeZone(now.getTime(), timeZone);
  const daysSinceMonday = (new Date(today).getUTCDay() + 6) % 7;
  const monday = shiftDay(today, -daysSinceMonday);
  return {
    week: { sinceDay: shiftDay(monday, -7), untilDay: shiftDay(monday, -1), timeZone },
    previous: { sinceDay: shiftDay(monday, -14), untilDay: shiftDay(monday, -8), timeZone },
  };
}

export function topRecapThreads(groups: readonly ThreadUsage[][]): ThreadUsage[] {
  const byThread = new Map<string, ThreadUsage>();
  for (const group of groups) {
    for (const row of group) {
      if (!row.threadId) continue;
      const previous = byThread.get(row.threadId);
      byThread.set(row.threadId, previous ? {
        ...previous,
        costUsd: previous.costUsd + row.costUsd,
        totalTokens: previous.totalTokens + row.totalTokens,
      } : row);
    }
  }
  return [...byThread.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || a.id.localeCompare(b.id))
    .slice(0, 3);
}
