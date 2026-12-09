import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { environmentIdFromProjectRow } from "./projects";
import { totalTokens, type ProjectTotals, type ThreadUsage, type UsageBucket } from "./types";

export async function resolveThreadUsage(
  bb: BbPluginApi,
  buckets: readonly UsageBucket[],
  project: ProjectTotals,
): Promise<ThreadUsage[]> {
  const paths = new Set(project.paths ?? [project.projectPath]);
  const sessions = new Map<string, { sessionId: string; costUsd: number; totalTokens: number }>();
  for (const bucket of buckets) {
    if (bucket.hostId !== project.hostId || !paths.has(bucket.projectPath)) continue;
    const key = JSON.stringify([bucket.provider, bucket.sessionId]);
    const entry = sessions.get(key) ?? { sessionId: bucket.sessionId, costUsd: 0, totalTokens: 0 };
    entry.costUsd += bucket.costUsd;
    entry.totalTokens += totalTokens(bucket.totals);
    sessions.set(key, entry);
  }
  if (!sessions.size) return [];
  const sessionIds = new Set([...sessions.values()].map(({ sessionId }) => sessionId).filter(Boolean));
  const links = new Map<string, { id: string; name: string } | null>();
  try {
    const environmentIds = new Set([...paths].map((projectPath) =>
      environmentIdFromProjectRow({ projectPath, project: "" })).filter(Boolean));
    const environmentId = environmentIds.size === 1 ? [...environmentIds][0] ?? undefined : undefined;
    if (project.projectId || environmentId) {
      // Cap the SDK fan-out and batch identity lookups. Keep unlinked sessions
      // visible when a project has more history than the candidate window.
      const pages = await Promise.all([false, true].map((archived) =>
        bb.sdk.threads.list({
          limit: 150,
          archived,
          includeHidden: true,
          ...(project.projectId ? { projectId: project.projectId } : { environmentId }),
        })));
      const candidates = [...new Map(pages.flat().map((thread) => [thread.id, thread])).values()];
      for (let offset = 0; offset < candidates.length; offset += 12) {
        await Promise.all(candidates.slice(offset, offset + 12).map(async (thread) => {
          try {
            if (sessionIds.has(thread.id)) links.set(thread.id, {
              id: thread.id, name: thread.title || thread.titleFallback || "Untitled thread",
            });
            const events = await bb.sdk.threads.events.list({
              threadId: thread.id, types: ["thread/identity"], limit: "50",
            });
            for (const event of events) {
              if (event.type !== "thread/identity") continue;
              const id = event.data.providerThreadId;
              if (!sessionIds.has(id)) continue;
              const existing = links.get(id);
              if (existing === undefined) links.set(id, {
                id: thread.id, name: thread.title || thread.titleFallback || "Untitled thread",
              });
              else if (existing?.id !== thread.id) links.set(id, null);
            }
          } catch {
            // Provider logs still give the session total when identity was pruned.
          }
        }));
      }
    }
  } catch {
    // An unavailable project catalog must not hide usage.
  }
  const result = new Map<string, ThreadUsage>();
  for (const [key, usage] of sessions) {
    const link = links.get(usage.sessionId);
    const id = link?.id ?? key;
    const current = result.get(id) ?? {
      id,
      name: link?.name ?? (usage.sessionId ? `Session ${usage.sessionId.slice(0, 8)}` : "Unattributed"),
      threadId: link?.id ?? null,
      costUsd: 0,
      totalTokens: 0,
    };
    current.costUsd += usage.costUsd;
    current.totalTokens += usage.totalTokens;
    result.set(id, current);
  }
  return [...result.values()].sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens);
}
