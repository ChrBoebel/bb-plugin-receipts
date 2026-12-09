import { useEffect, useState } from "react";
import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { formatDayShort, formatPercent, formatTokens } from "../../lib/format";
import type { rpcContract } from "../../server";
import type { ThreadUsage } from "../../lib/types";

interface Recap {
  sinceDay: string;
  untilDay: string;
  totalTokens: number;
  previousTokens: number;
  incomplete: boolean;
  threads: ThreadUsage[];
}

export function WeeklyRecap({ timeZone, hostId }: { timeZone: string; hostId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [recap, setRecap] = useState<Recap | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let ignore = false;
    void rpc.call("getWeeklyRecap", { timeZone, ...(hostId ? { hostId } : {}) })
      .then((result) => { if (!ignore) setRecap(result); })
      .catch(() => { if (!ignore) setFailed(true); });
    return () => { ignore = true; };
  }, [rpc, timeZone, hostId]);

  if (!recap) return <p role="status" className="text-sm text-muted-foreground">
    {failed ? "Recap unavailable" : "Loading recap…"}
  </p>;

  const delta = recap.previousTokens > 0 ? (recap.totalTokens - recap.previousTokens) / recap.previousTokens : null;
  return (
    <section aria-label="Weekly recap" className="grid gap-3 rounded-lg border border-border p-3 sm:p-4">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <time dateTime={recap.sinceDay} className="text-sm text-muted-foreground">
          {formatDayShort(recap.sinceDay)} – {formatDayShort(recap.untilDay)}
        </time>
        <span className="text-lg font-semibold tabular-nums">{formatTokens(recap.totalTokens)} tokens</span>
        {recap.incomplete ? <span className="text-xs text-muted-foreground">Partial data</span> :
          <span className="text-xs text-muted-foreground">
            {delta === null ? "No prior usage" :
              `${delta > 0 ? "+" : ""}${formatPercent(delta)} vs prior week`}
          </span>}
      </div>
      {recap.threads.length > 0 && <div>
        <h2 className="text-xs text-muted-foreground">Top threads</h2>
        <ul className="m-0 list-none p-0 text-sm">
          {recap.threads.map((thread) => <li key={thread.id} className="flex justify-between gap-3 py-1">
            <button type="button" className="min-w-0 text-left underline decoration-dotted [overflow-wrap:anywhere]"
              onClick={() => thread.threadId && navigate.toThread(thread.threadId)}>{thread.name}</button>
            <span className="shrink-0 tabular-nums">{formatTokens(thread.totalTokens)}</span>
          </li>)}
        </ul>
      </div>}
    </section>
  );
}
