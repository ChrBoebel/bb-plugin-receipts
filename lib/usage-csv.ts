import { enumerateDays } from "./format";
import type { MergedUsage } from "./types";

function csvCell(value: string | number): string {
  if (typeof value === "number") return String(value);
  // Project labels can come from filenames or thread titles.
  const text = /^[\s]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function usageCsv(usage: MergedUsage): string {
  const { costQuality, pricing } = usage;
  const byDay = new Map(usage.daily.map((day) => [day.day, day]));
  const rows: Array<Array<string | number>> = [
    ["Scope", "Name", "Provider", "USD", "Tokens", "From", "To", "Time zone", "Rate source", "Rates fetched"],
    ["Total", "", "", usage.costUsd, usage.totalTokens],
    ["Cost", "Reported", "", costQuality.reportedUsd, ""],
    ["Cost", "Estimated", "", costQuality.estimatedUsd, ""],
    ["Cost", "Unpriced", "", "", costQuality.unpricedTokens],
    ...usage.providers.filter((row) => row.records > 0).map((row) =>
      ["Provider", row.provider, row.provider, row.costUsd, row.totalTokens]),
    ...usage.models.map((row) => ["Model", row.model, row.provider, row.costUsd, row.totalTokens]),
    ...usage.projects.map((row) => ["Project", row.project, "", row.costUsd, row.totalTokens]),
    ...enumerateDays(usage.sinceDay, usage.untilDay).map((day) =>
      ["Day", day, "", byDay.get(day)?.costUsd ?? 0, byDay.get(day)?.totalTokens ?? 0]),
  ];
  return rows.map((row, index) => {
    const cells = index === 0 ? row : [
      ...row, usage.sinceDay, usage.untilDay, usage.timeZone, pricing.source, pricing.fetchedAt ?? "",
    ];
    return cells.map(csvCell).join(",");
  }).join("\r\n") + "\r\n";
}
