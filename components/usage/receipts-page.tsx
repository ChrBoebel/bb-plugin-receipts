import { useEffect, useMemo, useRef, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { ReloadIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { rpcContract } from "../../server";
import type { MergedUsage, ProjectTotals, ThreadUsage, UsageChartMetric, UsageProviderKind } from "../../lib/types";
import { totalInputTokens } from "../../lib/types";
import {
  enumerateDays, formatCount, formatDayShort, formatPercent, formatTokens,
  formatUsd, inclusiveDayCount, isValidDay, makeWindow, shiftDay,
} from "../../lib/format";
import { usageCsv } from "../../lib/usage-csv";
import { PROVIDER_LABEL, ProviderMark } from "./providers";
import { UsageChartLegend, UsageProviderChart } from "./usage-chart";
import { WeeklyRecap } from "./weekly-recap";

type UsageWindow = ReturnType<typeof makeWindow>;
type Breakdown = "model" | "project" | "day";
type Refresh = { id: number; mode: "refresh" | "rebuild" };

const WINDOWS = [7, 30, 90] as const;
const BREAKDOWNS: Record<Breakdown, string> = { model: "Models", project: "Projects", day: "Days" };

function sameWindow(data: MergedUsage | null, window: UsageWindow): data is MergedUsage {
  return data !== null && data.sinceDay === window.sinceDay &&
    data.untilDay === window.untilDay && data.timeZone === window.timeZone;
}

function downloadCsv(data: MergedUsage) {
  const url = URL.createObjectURL(new Blob([usageCsv(data)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `receipts-${data.sinceDay}-${data.untilDay}.csv`;
  link.click();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ReceiptsPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [hostId, setHostId] = useState("");
  const [dataHost, setDataHost] = useState("");
  const [windowDays, setWindowDays] = useState<7 | 30 | 90>(30);
  const [todayVersion, setTodayVersion] = useState(0);
  const [custom, setCustom] = useState<UsageWindow | null>(null);
  const [metric, setMetric] = useState<UsageChartMetric>("cost");
  const [breakdown, setBreakdown] = useState<Breakdown>("model");
  const [day, setDay] = useState("");
  const [provider, setProvider] = useState<UsageProviderKind | "">("");
  const [compare, setCompare] = useState(false);
  const [recap, setRecap] = useState(false);
  const [refresh, setRefresh] = useState<Refresh>({ id: 0, mode: "refresh" });
  const handledRefresh = useRef(0);

  const [data, setData] = useState<MergedUsage | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState(false);
  const [comparison, setComparison] = useState<MergedUsage | null>(null);
  const [comparisonError, setComparisonError] = useState(false);
  const [detail, setDetail] = useState<{ key: string; data: MergedUsage | null } | null>(null);
  const preset = useMemo(() => makeWindow(windowDays), [windowDays, todayVersion]);
  const window = custom ?? preset;
  const { sinceDay, untilDay, timeZone } = window;

  useEffect(() => {
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const timer = globalThis.setTimeout(() => setTodayVersion((version) => version + 1),
      Math.max(1, midnight.getTime() - Date.now()));
    return () => globalThis.clearTimeout(timer);
  }, [preset.untilDay, todayVersion]);

  useEffect(() => {
    let ignore = false;
    const mode = refresh.id === handledRefresh.current ? null : refresh.mode;
    handledRefresh.current = refresh.id;
    setPending(true);
    setError(false);
    void rpc.call("getUsage", {
      sinceDay, untilDay, timeZone,
      ...(hostId ? { hostId } : {}),
      force: mode === "rebuild",
      refresh: mode === "refresh",
    }).then((result) => {
      if (!ignore) { setData(result); setDataHost(hostId); }
    }).catch(() => {
      if (!ignore) setError(true);
    }).finally(() => {
      if (!ignore) setPending(false);
    });
    return () => { ignore = true; };
  }, [rpc, sinceDay, untilDay, timeZone, refresh, hostId]);

  const current = dataHost === hostId && sameWindow(data, window) ? data : null;
  const previousWindow = useMemo(() => ({
    sinceDay: shiftDay(sinceDay, -inclusiveDayCount(sinceDay, untilDay)),
    untilDay: shiftDay(sinceDay, -1),
    timeZone,
  }), [sinceDay, untilDay, timeZone]);

  useEffect(() => {
    if (!compare || !current) return;
    let ignore = false;
    setComparisonError(false);
    void rpc.call("getUsage", { ...previousWindow, ...(hostId ? { hostId } : {}) }).then((result) => {
      if (!ignore) setComparison(result);
    }).catch(() => {
      if (!ignore) setComparisonError(true);
    });
    return () => { ignore = true; };
  }, [rpc, compare, current, previousWindow, hostId]);

  const selectedDay = day >= sinceDay && day <= untilDay ? day : "";
  const scope = JSON.stringify([sinceDay, untilDay, timeZone, selectedDay, provider, hostId, current?.readAt]);
  useEffect(() => {
    if (!current || (breakdown === "day") || (!selectedDay && !provider)) return;
    let ignore = false;
    void rpc.call("getUsage", {
      sinceDay: selectedDay || sinceDay,
      untilDay: selectedDay || untilDay,
      timeZone,
      ...(provider ? { provider } : {}),
      ...(hostId ? { hostId } : {}),
    }).then((result) => {
      if (!ignore) setDetail({ key: scope, data: result });
    }).catch(() => {
      if (!ignore) setDetail({ key: scope, data: null });
    });
    return () => { ignore = true; };
  }, [rpc, current, breakdown, selectedDay, provider, sinceDay, untilDay, timeZone, scope, hostId]);

  const days = useMemo(() => enumerateDays(sinceDay, untilDay), [sinceDay, untilDay]);
  const scoped = !selectedDay && !provider ? current : detail?.key === scope ? detail.data : null;
  const detailError = detail?.key === scope && detail.data === null;
  const visibleProviders = useMemo(() => data?.providers.filter((entry) => entry.records > 0)
    .map((entry) => entry.provider) ?? [], [data]);
  const hostNames = useMemo(() => new Map(data?.hosts?.map((host) => [host.id, host.name])), [data]);
  const incomplete = data?.hosts?.some((host) => (!hostId || hostId === host.id) && host.status !== "available") ||
    data?.pricing.status === "unavailable" || data?.sources.some((source) =>
    source.status === "failed" || source.status === "partial" ||
    (source.provider === "cursor" && source.path !== "(disabled)" && source.status === "missing"));
  const previous = current && sameWindow(comparison, previousWindow) ? comparison : null;
  const [project, setProject] = useState<ProjectTotals | null>(null);
  const [threads, setThreads] = useState<{ key: string; rows: ThreadUsage[] | null } | null>(null);
  const projectScope = JSON.stringify([scope, project?.hostId, project?.projectPath]);
  useEffect(() => {
    if (!project?.hostId || !current || breakdown !== "project") return;
    let ignore = false;
    void rpc.call("getThreads", {
      sinceDay: selectedDay || sinceDay,
      untilDay: selectedDay || untilDay,
      timeZone,
      projectHostId: project.hostId,
      projectPath: project.projectPath,
      ...(provider ? { provider } : {}),
    }).then((rows) => {
      if (!ignore) setThreads({ key: projectScope, rows });
    }).catch(() => {
      if (!ignore) setThreads({ key: projectScope, rows: null });
    });
    return () => { ignore = true; };
  }, [rpc, project, projectScope, current, breakdown, provider, selectedDay, sinceDay, untilDay, timeZone]);
  const refreshUsage = (mode: Refresh["mode"]) =>
    setRefresh((request) => ({ id: request.id + 1, mode }));
  const chooseDay = (next: string) => {
    setDay(next);
    setProject(null);
    if (next && breakdown === "day") setBreakdown("model");
  };
  const resetFilters = () => { setDay(""); setProvider(""); setProject(null); };

  return (
    <div className="receipts-page h-full min-h-0 overflow-auto bg-background text-foreground">
      <main className="mx-auto flex max-w-6xl flex-col gap-6 px-3 py-5 sm:px-6">
        <header className="relative flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {WINDOWS.map((size) => (
              <button key={size} type="button" className="receipt-control"
                aria-pressed={custom === null && windowDays === size}
                onClick={() => { setCustom(null); setWindowDays(size); resetFilters(); }}>
                {size} days
              </button>
            ))}
            {(data?.hosts?.length ?? 0) > 1 && (
              <select className="receipt-control receipt-host" aria-label="Filter by machine" value={hostId}
                onChange={(event) => {
                  setHostId(event.target.value);
                  setComparison(null);
                  resetFilters();
                }}>
                <option value="">All machines</option>
                {data?.hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.name}{host.status !== "available" ? ` (${host.status})` : ""}
                  </option>
                ))}
              </select>
            )}
            <DateRange window={window} latestDay={preset.untilDay}
              apply={(range) => { setCustom(range); resetFilters(); }} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="receipt-control" aria-expanded={recap} aria-controls="receipts-weekly"
              onClick={() => setRecap(!recap)}>Weekly recap</button>
            <button type="button" className="receipt-control" aria-pressed={compare}
              onClick={() => { setComparison(null); setCompare(!compare); }}>
              Compare
            </button>
            <button type="button" className="receipt-control" onClick={() => current && downloadCsv(current)}
              disabled={!current}>CSV</button>
            <button type="button" aria-label="Refresh usage" title="Refresh usage"
              className="receipt-control px-2.5" disabled={pending}
              onClick={() => refreshUsage("refresh")}>
              <HugeiconsIcon icon={ReloadIcon} size={16} aria-hidden />
            </button>
          </div>
        </header>
        <div id="receipts-weekly" hidden={!recap}>
          {recap && <WeeklyRecap key={JSON.stringify([timeZone, hostId, todayVersion, refresh.id])}
            timeZone={timeZone} hostId={hostId} />}
        </div>

        {error && <p role="status" className="text-sm text-destructive">Refresh failed. <button
          type="button" className="underline" onClick={() => refreshUsage("refresh")}>Retry</button></p>}
        {!data && <div role="status" className="min-h-64 text-sm text-muted-foreground">
          {pending ? "Loading usage…" : null}
        </div>}
        {data && (
          <div aria-busy={pending} className="flex flex-col gap-6">
            <section className="grid min-w-0 gap-4 md:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)]">
              <div className="min-w-0">
                <div className="mb-1 text-sm text-muted-foreground">{windowLabel(data)}</div>
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <div className="text-3xl font-semibold tracking-tight tabular-nums">
                    {metric === "cost" ? formatUsd(data.costUsd) : formatTokens(data.totalTokens)}
                  </div>
                  <span className="text-xs text-muted-foreground">{metric === "cost" ? "Token cost" : "Tokens"}</span>
                </div>
                <div className="mt-1 min-h-5 text-xs text-muted-foreground" aria-live="polite">
                  {!current ? "Updating…" : compare && (
                    comparisonError ? "Comparison unavailable" : previous ?
                      <Comparison current={current} previous={previous} metric={metric} /> : "Comparing…"
                  )}
                </div>
                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {data.providers.filter((entry) => entry.records > 0).map((entry) => (
                    <span key={entry.provider} className="flex items-center gap-1.5">
                      <ProviderMark provider={entry.provider} className="size-3.5 shrink-0" />
                      <span>{PROVIDER_LABEL[entry.provider]}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {metric === "cost" ? formatUsd(entry.costUsd) : formatTokens(entry.totalTokens)}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <UsageChartLegend providers={visibleProviders} />
                  <div className="flex gap-1" aria-label="Chart metric" role="group">
                    <button className="receipt-control" type="button" aria-pressed={metric === "cost"}
                      onClick={() => setMetric("cost")}>Cost</button>
                    <button className="receipt-control" type="button" aria-pressed={metric === "tokens"}
                      onClick={() => setMetric("tokens")}>Tokens</button>
                  </div>
                </div>
                <UsageProviderChart days={current ? days : enumerateDays(data.sinceDay, data.untilDay)}
                  daily={data.daily} metric={metric} providers={visibleProviders}
                  selectedDay={selectedDay} onSelect={current ? chooseDay : undefined} />
              </div>
            </section>

            <div className="grid grid-cols-2 gap-3 border-y border-border py-3 sm:grid-cols-5">
              <Metric label="Reported" value={formatUsd(data.costQuality.reportedUsd)} />
              <Metric label="Estimated" value={formatUsd(data.costQuality.estimatedUsd)} />
              <Metric label="Unpriced" value={`${formatTokens(data.costQuality.unpricedTokens)} tokens`} />
              <Metric label="Cache savings" value={formatUsd(data.costQuality.cacheSavingsUsd)} />
              <Metric label="Cache reads" value={totalInputTokens(data) === 0 ? "—" :
                formatPercent(data.cachedInputTokens / totalInputTokens(data))} />
            </div>

            <section className="min-w-0">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1" role="group" aria-label="Breakdown">
                  {(Object.keys(BREAKDOWNS) as Breakdown[]).map((key) => (
                    <button key={key} type="button" className="receipt-control" aria-pressed={breakdown === key}
                      onClick={() => { setBreakdown(key); setProject(null); }}>{BREAKDOWNS[key]}</button>
                  ))}
                </div>
                {breakdown !== "day" && (
                  <div className="flex flex-wrap gap-1">
                    <select className="receipt-control" aria-label="Filter by day" value={selectedDay}
                      onChange={(event) => chooseDay(event.target.value)}>
                      <option value="">All days</option>
                      {days.map((value) => <option key={value} value={value}>{formatDayShort(value)}</option>)}
                    </select>
                    <select className="receipt-control" aria-label="Filter by provider" value={provider}
                      onChange={(event) => { setProvider(event.target.value as UsageProviderKind | ""); setProject(null); }}>
                      <option value="">All providers</option>
                      {visibleProviders.map((value) => <option key={value} value={value}>{PROVIDER_LABEL[value]}</option>)}
                    </select>
                  </div>
                )}
              </div>
              {breakdown === "day" && current ? (
                <DayTable data={current} days={days} metric={metric} onSelect={chooseDay} />
              ) : breakdown !== "day" && scoped ? (
                project && breakdown === "project" ? (
                  <ThreadTable project={project} metric={metric}
                    result={threads?.key === projectScope ? threads : null} onBack={() => setProject(null)} />
                ) : (
                  <BreakdownTable data={scoped} breakdown={breakdown} metric={metric}
                    onProject={(row) => { setThreads(null); setProject(row); }}
                    hostNames={hostId ? undefined : hostNames} />
                )
              ) : (
                <p className="min-h-24 py-3 text-sm text-muted-foreground" role="status">
                  {detailError ? "Breakdown unavailable" : "Loading…"}
                </p>
              )}
            </section>

            <details className="border-t border-border pt-3">
              <summary className="receipt-disclosure text-sm">
                Sources{incomplete ? " · Incomplete" : ""}
              </summary>
              <div className="grid gap-1.5 py-3 text-sm">
                {data.sources.filter((source) => source.path !== "(disabled)").map((source) => (
                  <div key={JSON.stringify([source.hostId, source.provider])} className="flex flex-wrap justify-between gap-x-3">
                    <span>{PROVIDER_LABEL[source.provider]}
                      {!hostId && (data.hosts?.length ?? 0) > 1 && source.hostId && (
                        <span className="ml-1.5 text-muted-foreground">{hostNames.get(source.hostId)}</span>
                      )}
                    </span>
                    <span className="text-muted-foreground">{sourceStatus(source, data)}</span>
                  </div>
                ))}
                {data.hosts?.filter((host) => host.status !== "available" && (!hostId || host.id === hostId)).map((host) => (
                  <div key={host.id} className="flex flex-wrap justify-between gap-x-3">
                    <span>{host.name}</span><span className="text-muted-foreground">{host.status}</span>
                  </div>
                ))}
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span>Checked</span>
                  <time className="text-muted-foreground" dateTime={data.readAt}>
                    {new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" }).format(new Date(data.readAt))}
                  </time>
                </div>
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span>Rates</span>
                  <span className="text-muted-foreground">{data.pricing.status === "unavailable" ? "Unavailable" :
                    `LiteLLM · ${data.pricing.fetchedAt?.slice(0, 10) ?? "Unknown date"}`}</span>
                </div>
              </div>
              <button type="button" className="receipt-control" disabled={pending} onClick={() => refreshUsage("rebuild")}>
                Rebuild cache
              </button>
            </details>
          </div>
        )}
      </main>
    </div>
  );
}

function windowLabel({ sinceDay, untilDay }: UsageWindow): string {
  const label = (day: string) => `${formatDayShort(day)}, ${day.slice(0, 4)}`;
  if (sinceDay === untilDay) return label(untilDay);
  return `${sinceDay.slice(0, 4) === untilDay.slice(0, 4) ? formatDayShort(sinceDay) : label(sinceDay)} – ${label(untilDay)}`;
}

function DateRange({ window, latestDay, apply }: {
  window: UsageWindow;
  latestDay: string;
  apply: (window: UsageWindow) => void;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  const [start, setStart] = useState(window.sinceDay);
  const [end, setEnd] = useState(window.untilDay);
  const valid = isValidDay(start) && isValidDay(end) && start <= end &&
    end <= latestDay && inclusiveDayCount(start, end) <= 90;
  return (
    <details ref={details} className="receipt-date-picker" onBlur={(event) => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
    }} onKeyDown={(event) => {
      if (event.key === "Escape" && details.current?.open) {
        details.current.open = false;
        details.current.querySelector("summary")?.focus();
      }
    }}>
      <summary className="receipt-control receipt-disclosure" onClick={() => {
        if (!details.current?.open) { setStart(window.sinceDay); setEnd(window.untilDay); }
      }}>Dates</summary>
      <form className="receipt-dates absolute left-0 top-full z-10 mt-1 grid w-64 max-w-full gap-2 rounded-lg border border-border bg-background p-3 shadow-md"
        onSubmit={(event) => {
          event.preventDefault();
          if (!valid) return;
          apply({ sinceDay: start, untilDay: end, timeZone: window.timeZone });
          if (details.current) {
            details.current.open = false;
            details.current.querySelector("summary")?.focus();
          }
        }}>
        <label className="grid gap-1 text-xs">From <input type="date" className="receipt-control"
          required max={end || latestDay} value={start} onChange={(event) => setStart(event.target.value)} /></label>
        <label className="grid gap-1 text-xs">To <input type="date" className="receipt-control"
          required min={start} max={latestDay} value={end} onChange={(event) => setEnd(event.target.value)} /></label>
        <span className="text-xs text-muted-foreground">Up to 90 days</span>
        <button type="submit" className="receipt-control" disabled={!valid}>Apply</button>
      </form>
    </details>
  );
}

function Comparison({ current, previous, metric }: {
  current: MergedUsage; previous: MergedUsage; metric: UsageChartMetric;
}) {
  const cost = metric === "cost";
  const before = cost ? previous.costUsd : previous.totalTokens;
  const delta = (cost ? current.costUsd : current.totalTokens) - before;
  const formatted = before === 0 ? (cost ? formatUsd(delta) : formatTokens(delta)) : formatPercent(delta / before);
  return <span title={windowLabel(previous)}>{delta > 0 ? "+" : ""}{formatted} vs previous period</span>;
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0"><div className="text-xs text-muted-foreground">{label}</div>
    <div className="text-base tabular-nums sm:text-lg">{value}</div></div>;
}

function sourceStatus(source: MergedUsage["sources"][number], data: MergedUsage): string {
  if (source.status === "failed") return source.message ?? "Unavailable";
  if (source.status === "partial") return source.message ?? "Incomplete";
  if (source.status === "missing") return source.message ?? "No data";
  if (!data.providers.some((entry) => entry.provider === source.provider && entry.records > 0)) return "No activity";
  return source.message ?? "Available";
}

function DayTable({ data, days, metric, onSelect }: {
  data: MergedUsage; days: readonly string[]; metric: UsageChartMetric; onSelect: (day: string) => void;
}) {
  const counts = new Map(data.daily.map((entry) => [entry.day, entry]));
  return <table className="receipt-table"><thead><tr><th>Day</th>
    <th>{metric === "cost" ? "USD" : "Tokens"}</th></tr></thead><tbody>
    {[...days].reverse().map((day) => {
      const row = counts.get(day);
      return <tr key={day}><td><button className="receipt-control" type="button" onClick={() => onSelect(day)}>
        {formatDayShort(day)}</button></td>
        <td>{metric === "cost" ? formatUsd(row?.costUsd ?? 0) : formatCount(row?.totalTokens ?? 0)}</td></tr>;
    })}
  </tbody></table>;
}

function BreakdownTable({ data, breakdown, metric, onProject, hostNames }: {
  data: MergedUsage;
  breakdown: "model" | "project";
  metric: UsageChartMetric;
  onProject: (project: ProjectTotals) => void;
  hostNames?: Map<string, string>;
}) {
  const rows = breakdown === "model" ? data.models.map((row) => ({
    ...row, id: `${row.provider}:${row.model}`, name: row.model, path: "", projectRow: null,
  })) : data.projects.map((row) => ({
    ...row, id: JSON.stringify([row.hostId, row.projectPath]), name: row.project,
    provider: null, path: row.projectPath, projectRow: row,
  }));
  rows.sort((a, b) => metric === "cost" ? b.costUsd - a.costUsd : b.totalTokens - a.totalTokens);
  if (!rows.length) return <p className="py-4 text-sm text-muted-foreground">No activity</p>;
  return <table className="receipt-table"><thead><tr>
    <th>{breakdown === "model" ? "Model" : "Project"}</th>
    <th>{metric === "cost" ? "USD" : "Tokens"}</th>
  </tr></thead><tbody>
    {rows.map((row) => (
      <tr key={row.id}>
        <td>
          <div className="flex items-start gap-1.5 [overflow-wrap:anywhere]" title={row.path || row.name}>
            {row.provider && <ProviderMark provider={row.provider} className="mt-0.5 size-3.5 shrink-0" />}
            {row.projectRow?.hostId ? (
              <button className="text-left underline decoration-dotted" type="button"
                onClick={() => row.projectRow && onProject(row.projectRow)}>{row.name}</button>
            ) : row.name}
            {row.projectRow?.hostId && (hostNames?.size ?? 0) > 1 && (
              <span className="text-xs text-muted-foreground">{hostNames?.get(row.projectRow.hostId)}</span>
            )}
          </div>
        </td>
        <td>{metric === "cost" ? formatUsd(row.costUsd) : formatCount(row.totalTokens)}</td>
      </tr>
    ))}
  </tbody></table>;
}

function ThreadTable({ project, metric, result, onBack }: {
  project: ProjectTotals;
  metric: UsageChartMetric;
  result: { rows: ThreadUsage[] | null } | null;
  onBack: () => void;
}) {
  const navigate = useBbNavigate();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => { back.current?.focus(); }, [project]);
  const rows = [...(result?.rows ?? [])].sort((a, b) =>
    metric === "cost" ? b.costUsd - a.costUsd : b.totalTokens - a.totalTokens);
  return (
    <div>
      <div className="mb-1 flex items-center gap-2 [overflow-wrap:anywhere]">
        <button ref={back} type="button" className="receipt-control" onClick={onBack} aria-label="Back to projects">←</button>
        <span className="min-w-0 text-sm font-medium">{project.project}</span>
      </div>
      {rows.length ? <table className="receipt-table"><thead><tr><th>Thread</th>
        <th>{metric === "cost" ? "USD" : "Tokens"}</th></tr></thead><tbody>
        {rows.map((row) => (
          <tr key={row.id}><td className="[overflow-wrap:anywhere]">
            {row.threadId ? <button className="text-left underline decoration-dotted" type="button"
              onClick={() => row.threadId && navigate.toThread(row.threadId)}>{row.name}</button> : row.name}
          </td><td>{metric === "cost" ? formatUsd(row.costUsd) : formatCount(row.totalTokens)}</td></tr>
        ))}
      </tbody></table> : (
        <p className="py-3 text-sm text-muted-foreground" role="status">
          {!result ? "Loading…" : result.rows ? "No thread data" : "Threads unavailable"}
        </p>
      )}
    </div>
  );
}
